// child-video API —— 儿童视频流媒体后端
// 路由：
//   POST /api/activate         家长用 PIN 激活一台设备，返回设备令牌
//   GET  /api/library          返回播放列表（读 R2 的 manifest.json）
//   GET  /media/:id/video.mp4  媒体网关，校验令牌后从 R2 流式返回（支持 Range）
//   GET  /media/:id/poster.jpg 封面图
//   GET  /api/progress         返回本设备所有播放进度 + 今日已看时长
//   POST /api/progress         上报某视频播放进度 + 累加今日时长
//   POST /api/admin/watch-stats 看完状态聚合查询（家长 PIN 保护，非设备令牌；供 cpv gc）
// 所有 /api/* 与 /media/* （除 activate / health / admin/watch-stats）都需 Authorization: Bearer <设备令牌>

import { AwsClient } from 'aws4fetch';
import {
  dedupeBiliItems,
  embedUrlForBvid,
  parseBiliUrl,
  videoIdForBvid,
  aggregateStats,
} from './family.js';

const MANIFEST_KEY = 'manifest.json';

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',   // Web/Tauri 客户端跨域 fetch（数据仍需令牌）
      ...extra,
    },
  });

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ===== 方案 A：多孩子 / B站来源 / 统计 公共助手 =====
async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}

async function readManifest(env) {
  const obj = await env.BUCKET.get(MANIFEST_KEY);
  if (!obj) return { version: 1, updatedAt: null, videos: [], audiobooks: [] };
  return JSON.parse(await obj.text());
}

async function writeManifest(env, manifest) {
  await env.BUCKET.put(MANIFEST_KEY, JSON.stringify(manifest, null, 2), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
  });
}

async function boundProfiles(env, deviceId) {
  const { results } = await env.DB.prepare(
    `SELECT p.*, dp.is_active FROM device_profiles dp
       JOIN profiles p ON p.id = dp.profile_id
      WHERE dp.device_id = ? ORDER BY p.created_at ASC`,
  )
    .bind(deviceId)
    .all();
  return (results || []).map((p) => ({ ...p, isActive: !!p.is_active }));
}

async function activeProfile(env, deviceId) {
  const rows = await boundProfiles(env, deviceId);
  // 绑定但没标记当前孩子时，默认第一个，避免退回“看全库”的旧逻辑
  return rows.find((p) => p.isActive) || rows[0] || null;
}

// 孩子档案自己的规则优先；未配置则沿用设备规则（兼容老设备）
function effectiveRules(profile, device) {
  return {
    dailyLimitMin: profile?.daily_limit_min ?? device.daily_limit_min ?? null,
    allowedStart: profile?.allowed_start ?? device.allowed_start ?? null,
    allowedEnd: profile?.allowed_end ?? device.allowed_end ?? null,
  };
}

// 资源封面：B 站条目用远端封面，本地视频走鉴权网关
function posterUrlOf(v) {
  if (/^https?:\/\//i.test(v.poster || '')) return v.poster;
  return v.poster ? `/media/${v.id}/poster.jpg` : null;
}

// 取设备令牌：优先 Authorization 头（Apple 端），否则 ?t= query（供 HTML <video> 流播，
// 因为 video 元素无法设置自定义请求头）。未通过返回 null。
async function authDevice(request, env) {
  let token = null;
  const m = (request.headers.get('Authorization') || '').match(/^Bearer\s+([0-9a-f]{64})$/i);
  if (m) {
    token = m[1];
  } else {
    const t = new URL(request.url).searchParams.get('t');
    if (t && /^[0-9a-f]{64}$/i.test(t)) token = t;
  }
  if (!token) return null;
  const hash = await sha256Hex(token);
  return env.DB.prepare('SELECT * FROM devices WHERE token_hash = ?').bind(hash).first();
}

// 校验家长控制规则，允许播放返回 null，否则返回拦截原因
function checkRules(device, body) {
  // 允许时段
  if (device.allowed_start != null && device.allowed_end != null && typeof body?.minuteOfDay === 'number') {
    const m = body.minuteOfDay;
    const inWindow =
      device.allowed_start <= device.allowed_end
        ? m >= device.allowed_start && m < device.allowed_end
        : m >= device.allowed_start || m < device.allowed_end; // 跨午夜
    if (!inWindow) return 'outside_allowed_hours';
  }
  return null;
}

async function handleActivate(request, env) {
  // 激活密钥与家长 PIN 分离（#17）：激活优先用 ACTIVATION_KEY（长随机串）；
  // 未设则回退 PARENT_PIN 兼容老部署。PARENT_PIN 仍用于「家长门」改规则（见 handleSaveRules）。
  const activationSecret = env.ACTIVATION_KEY || env.PARENT_PIN;
  if (!activationSecret) return json({ error: 'server_not_configured' }, 500);
  if (!env.ACTIVATION_KEY && env.PARENT_PIN) {
    console.warn('ACTIVATION_KEY 未设置，激活回退使用 PARENT_PIN；建议设置长随机 ACTIVATION_KEY 以分离激活密钥与家长 PIN');
  }

  // 激活限流（防 PIN 暴力破解）：同一来源 IP 连续失败 maxFails 次后锁定 lockMs，
  // 期间一律 429。计数持久化在 D1（实例漂移不绕过）；成功或锁定窗口过期后重置。
  const maxFails = Number(env.MAX_ACTIVATION_FAILS ?? 5);
  const lockMs = Number(env.ACTIVATION_LOCK_MIN ?? 15) * 60 * 1000;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();

  const att = await env.DB.prepare(
    'SELECT fails, locked_until FROM activation_attempts WHERE ip = ?',
  )
    .bind(ip)
    .first();

  if (att && att.locked_until > now) {
    const retryAfterSec = Math.ceil((att.locked_until - now) / 1000);
    return json({ error: 'too_many_attempts', retryAfterSec }, 429, { 'retry-after': String(retryAfterSec) });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_json' }, 400);
  }

  const presented = body?.key ?? body?.pin; // 兼容旧客户端的 pin 字段
  if (!presented || String(presented) !== String(activationSecret)) {
    // 记一次失败（上一次锁定已过期则从头计）
    let fails = att && att.locked_until > 0 ? 0 : att?.fails || 0;
    fails += 1;
    let lockedUntil = 0;
    const locked = fails >= maxFails;
    if (locked) {
      lockedUntil = now + lockMs;
      fails = 0; // 锁定后重置计数，解锁即重新开始
    }
    await env.DB.prepare(
      `INSERT INTO activation_attempts (ip, fails, locked_until, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(ip) DO UPDATE SET fails = excluded.fails, locked_until = excluded.locked_until, updated_at = excluded.updated_at`,
    )
      .bind(ip, fails, lockedUntil, now)
      .run();
    if (locked) {
      const retryAfterSec = Math.ceil(lockMs / 1000);
      return json({ error: 'too_many_attempts', retryAfterSec }, 429, { 'retry-after': String(retryAfterSec) });
    }
    return json({ error: 'invalid_pin', remainingAttempts: maxFails - fails }, 403);
  }

  // 成功：清除该 IP 失败记录
  await env.DB.prepare('DELETE FROM activation_attempts WHERE ip = ?').bind(ip).run();

  const token = randomToken();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO devices (id, token_hash, name, created_at) VALUES (?, ?, ?, ?)',
  )
    .bind(id, await sha256Hex(token), body.name || null, Date.now())
    .run();
  return json({ ok: true, deviceId: id, token });
}

async function handleLibrary(env, device) {
  const manifest = await readManifest(env);
  const profile = await activeProfile(env, device.id);
  const profiles = await boundProfiles(env, device.id);

  // 未绑定孩子的设备维持旧行为（看到全库）；绑定后只看家长推送给当前孩子的内容
  let allowed = null;
  if (profile) {
    const { results } = await env.DB.prepare(
      'SELECT video_id FROM assignments WHERE profile_id = ?',
    )
      .bind(profile.id)
      .all();
    allowed = new Set((results || []).map((r) => r.video_id));
  }

  const videos = (manifest.videos || [])
    .filter((v) => !allowed || allowed.has(v.id))
    .map((v) => {
      const bili = v.source && typeof v.source === 'object' && v.source.type === 'bilibili'
        ? v.source
        : null;
      return {
        ...v,
        videoUrl: bili ? null : `/media/${v.id}/video.mp4`,
        posterUrl: posterUrlOf(v),
        embedUrl: bili ? embedUrlForBvid(bili.bvid, bili.page || 1) : null,
      };
    });

  // 听书：章节音频与封面也走同一鉴权+缓存网关（media URL 直接映射 R2 key）
  const audiobooks = (manifest.audiobooks || []).map((a) => ({
    ...a,
    coverUrl: a.cover ? `/media/${a.cover}` : null,
    chapters: (a.chapters || []).map((c) => ({ ...c, audioUrl: `/media/${c.audio}` })),
  }));
  return json({
    version: manifest.version || 1,
    updatedAt: manifest.updatedAt,
    videos,
    audiobooks,
    profile,
    profiles,
  });
}

function contentTypeOf(key) {
  if (key.endsWith('.mp4')) return 'video/mp4';
  if (key.endsWith('.mp3')) return 'audio/mpeg';
  if (key.endsWith('.png')) return 'image/png';
  return 'image/jpeg';
}

// 媒体网关：支持 HTTP Range + Cloudflare 边缘缓存（免费）。
// 令牌校验已在上层完成；缓存键只用 path（不含令牌），所有已授权设备共享同一份边缘缓存。
async function handleMedia(env, ctx, key, request) {
  const range = request.headers.get('Range');
  const cache = caches.default;

  // 取当前版本(etag)：HEAD 很便宜(无出口流量)，把 etag 放进缓存键，
  // 这样同 id 覆盖视频后 etag 变化→缓存键变化→自动用新内容，旧缓存自然过期。
  const head = await env.BUCKET.head(key);
  if (!head) return json({ error: 'not_found' }, 404);
  const ver = head.etag;

  // 规范化缓存键（用 path + ?v=etag，保留 Range 让 match 自动切片）
  const cacheUrl = new URL(request.url);
  cacheUrl.search = '';
  cacheUrl.searchParams.set('v', ver);
  const matchReq = new Request(cacheUrl.toString(), {
    method: 'GET',
    headers: range ? { Range: range } : {},
  });

  // 1) 先查边缘缓存：命中时 match 会按 Range 自动返回 206 / 全量 200
  const cached = await cache.match(matchReq);
  if (cached) {
    const h = new Headers(cached.headers);
    h.set('x-edge-cache', 'HIT');
    h.set('access-control-allow-origin', '*');
    return new Response(cached.body, { status: cached.status, headers: h });
  }

  // 2) 未命中：后台把"全量 200"写入缓存（下次即命中），本次仍立即回源 R2
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  ctx.waitUntil(populateEdgeCache(env, cache, cacheKey, key));

  // 3) 本次请求按 Range（或全量）从 R2 取回，不等缓存写入
  let r2Range;
  if (range) {
    const m = range.match(/bytes=(\d*)-(\d*)/);
    if (m) {
      const start = m[1] === '' ? undefined : parseInt(m[1], 10);
      const end = m[2] === '' ? undefined : parseInt(m[2], 10);
      if (start !== undefined && end !== undefined) r2Range = { offset: start, length: end - start + 1 };
      else if (start !== undefined) r2Range = { offset: start };
      else if (end !== undefined) r2Range = { suffix: end };
    }
  }
  const obj = await env.BUCKET.get(key, r2Range ? { range: r2Range } : undefined);
  if (!obj) return json({ error: 'not_found' }, 404);

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('accept-ranges', 'bytes');
  headers.set('cache-control', 'public, max-age=86400, immutable'); // 内容按 id 寻址，永不变
  headers.set('x-edge-cache', 'MISS');
  headers.set('access-control-allow-origin', '*');
  if (!headers.has('content-type')) {
    headers.set('content-type', contentTypeOf(key));
  }

  if (obj.range && range) {
    const total = obj.size;
    const start = obj.range.offset || 0;
    const len = obj.range.length ?? total - start;
    const end = start + len - 1;
    headers.set('content-range', `bytes ${start}-${end}/${total}`);
    headers.set('content-length', String(len));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('content-length', String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

// 把整段视频写入 Cloudflare 边缘缓存（流式，不全量驻留内存）。
// 超 512MB 等不可缓存情况会抛错，吞掉即可——照常回源不影响播放。
async function populateEdgeCache(env, cache, cacheKey, key) {
  try {
    if (await cache.match(cacheKey)) return; // 已有人写过，避免重复回源
    const full = await env.BUCKET.get(key);
    if (!full) return;
    const headers = new Headers();
    full.writeHttpMetadata(headers);
    headers.set('content-type', headers.get('content-type') || contentTypeOf(key));
    headers.set('content-length', String(full.size));
    headers.set('accept-ranges', 'bytes');
    headers.set('etag', full.httpEtag);
    headers.set('cache-control', 'public, max-age=86400, immutable');
    await cache.put(cacheKey, new Response(full.body, { status: 200, headers }));
  } catch (e) {
    // 不可缓存：忽略
  }
}

async function handleGetProgress(env, device, url) {
  const profile = await activeProfile(env, device.id);
  const profiles = await boundProfiles(env, device.id);
  const sourceTable = profile ? 'profile_progress' : 'watch_progress';
  const sourceKey = profile ? 'profile_id' : 'device_id';
  const { results } = await env.DB.prepare(
    `SELECT video_id, position_sec FROM ${sourceTable} WHERE ${sourceKey} = ?`,
  )
    .bind(profile ? profile.id : device.id)
    .all();
  const progress = {};
  for (const r of results) progress[r.video_id] = r.position_sec;

  // 当日 / 近 7 天已观看时长（客户端按本地日期传 ?day=YYYY-MM-DD）
  let watchedSec = 0;
  let weekSec = 0;
  const day = url.searchParams.get('day');
  if (day) {
    const today = await env.DB.prepare(
      'SELECT watched_sec FROM watch_daily WHERE device_id = ? AND day = ?',
    )
      .bind(device.id, day)
      .first();
    watchedSec = today?.watched_sec || 0;

    // 近 7 天（含今天）：day 为 YYYY-MM-DD，字典序与时间序一致，可直接区间求和
    const start = new Date(Date.parse(day) - 6 * 86400000).toISOString().slice(0, 10);
    const week = await env.DB.prepare(
      'SELECT COALESCE(SUM(watched_sec), 0) AS s FROM watch_daily WHERE device_id = ? AND day >= ? AND day <= ?',
    )
      .bind(device.id, start, day)
      .first();
    weekSec = week?.s || 0;
  }
  return json({
    ok: true,
    deviceId: device.id,
    progress,
    rules: effectiveRules(profile, device),
    profile,
    profiles,
    watchedSec,
    weekSec,
  });
}

// 家长改本设备规则（需 PIN，防孩子用设备令牌绕过限制）
async function handleSaveRules(request, env, device) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_json' }, 400);
  }
  if (!env.PARENT_PIN || String(body?.pin) !== String(env.PARENT_PIN)) {
    return json({ error: 'invalid_pin' }, 403);
  }
  const norm = (v) => (v === null || v === undefined ? null : Number(v));
  const profile = await activeProfile(env, device.id);
  if (profile) {
    await env.DB.prepare(
      'UPDATE profiles SET daily_limit_min = ?, allowed_start = ?, allowed_end = ? WHERE id = ?',
    )
      .bind(norm(body.dailyLimitMin), norm(body.allowedStart), norm(body.allowedEnd), profile.id)
      .run();
  } else {
    await env.DB.prepare(
      'UPDATE devices SET daily_limit_min = ?, allowed_start = ?, allowed_end = ? WHERE id = ?',
    )
      .bind(norm(body.dailyLimitMin), norm(body.allowedStart), norm(body.allowedEnd), device.id)
      .run();
  }
  return json({ ok: true });
}

// ===== 开发者模式：家长自助上传（需家长 PIN）。R2 密钥仅在 Worker，App 走预签名直传 =====
function parentPinOk(env, pin) {
  return !!env.PARENT_PIN && String(pin) === String(env.PARENT_PIN);
}

// 生成 R2(S3 兼容) 的短时效预签名 PUT URL。App 拿到后原生 PUT 直传，App 内不存任何密钥。
async function presignPut(env, key, expiresSec = 900) {
  const aws = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: 's3',
    region: 'auto',
  });
  const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET}/${key}`);
  url.searchParams.set('X-Amz-Expires', String(expiresSec));
  const signed = await aws.sign(url.toString(), { method: 'PUT', aws: { signQuery: true } });
  return signed.url;
}

// 家长申请上传：返回新 id + 视频/海报的预签名 PUT URL。
async function handleAdminUploadUrl(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  if (!env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY || !env.R2_ACCOUNT_ID || !env.R2_BUCKET) {
    return json({ error: 'r2_not_configured' }, 500);
  }
  const id = 'u' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  const videoKey = `videos/${id}/video.mp4`;
  const posterKey = `videos/${id}/poster.jpg`;
  const [videoPut, posterPut] = await Promise.all([presignPut(env, videoKey), presignPut(env, posterKey)]);
  return json({ ok: true, id, videoKey, posterKey, videoPut, posterPut });
}

// 家长把已直传到 R2 的视频写入 manifest（结构与 cpv 一致）。
async function handleAdminManifestAdd(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const id = String(body?.id || '').trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return json({ error: 'bad_id' }, 400);

  const obj = await env.BUCKET.get(MANIFEST_KEY);
  const manifest = obj ? JSON.parse(await obj.text()) : { version: 1, updatedAt: null, videos: [] };
  if (!Array.isArray(manifest.videos)) manifest.videos = [];

  const entry = {
    id,
    title: String(body.title || id).slice(0, 200),
    series: body.series ? String(body.series).slice(0, 200) : null,
    category: body.category ? String(body.category).slice(0, 100) : null,
    video: `videos/${id}/video.mp4`,
    poster: `videos/${id}/poster.jpg`,
    durationSec: Number(body.durationSec) || 0,
    width: Number(body.width) || null,
    height: Number(body.height) || null,
    sizeBytes: Number(body.sizeBytes) || null,
    source: body.source ? String(body.source).slice(0, 500) : null,
    createdAt: new Date().toISOString(),
  };
  const i = manifest.videos.findIndex((v) => v.id === id);
  if (i >= 0) { entry.createdAt = manifest.videos[i].createdAt || entry.createdAt; manifest.videos[i] = entry; }
  else manifest.videos.push(entry);
  manifest.updatedAt = new Date().toISOString();

  await env.BUCKET.put(MANIFEST_KEY, JSON.stringify(manifest, null, 2), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
  });
  return json({ ok: true, id, videos: manifest.videos.length });
}

// 看完状态查询（受 PARENT_PIN 保护，非设备令牌）：给 cpv gc 决定哪些视频可删。
// 读 manifest 各视频 duration + 聚合 D1 watch_progress，每 videoId 回 {watched, lastWatchedAt}。
// 只回聚合（任一设备看到结尾即 watched），不泄露 device_id 等设备明细。
async function handleAdminWatchStats(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);

  // manifest 的视频时长（判定看完用）
  const obj = await env.BUCKET.get(MANIFEST_KEY);
  const manifest = obj ? JSON.parse(await obj.text()) : { videos: [] };
  const durations = {};
  for (const v of manifest.videos || []) durations[v.id] = Number(v.durationSec) || 0;

  // 跨设备聚合：每个 video 取最大进度与最近观看时间（updated_at 为 epoch ms）
  const { results } = await env.DB.prepare(
    `SELECT video_id, MAX(position_sec) AS max_pos, MAX(updated_at) AS last_at
       FROM watch_progress GROUP BY video_id`,
  ).all();

  const eps = Number(env.WATCH_DONE_EPS_SEC ?? 15); // 距结尾 ≤eps 秒即算看完（片尾/误差容忍）
  const stats = {};
  for (const r of results || []) {
    const dur = durations[r.video_id] || 0;
    stats[r.video_id] = {
      watched: dur > 0 ? r.max_pos >= dur - eps : false,
      lastWatchedAt: r.last_at || null,
      positionSec: r.max_pos,
    };
  }
  return json({ ok: true, stats });
}

function ruleSummary(device) {
  return {
    dailyLimitMin: device.daily_limit_min,
    allowedStart: device.allowed_start,
    allowedEnd: device.allowed_end,
  };
}

async function handlePostProgress(request, env, device) {
  const body = await readJson(request);
  if (!body?.videoId || typeof body.positionSec !== 'number') {
    return json({ error: 'missing_fields' }, 400);
  }

  const profile = await activeProfile(env, device.id);
  const rules = effectiveRules(profile, device);
  const blocked = checkRules(
    { allowed_start: rules.allowedStart, allowed_end: rules.allowedEnd },
    body,
  );

  // 断点进度：绑定孩子后写 profile_progress，孩子之间互不干扰；老设备仍写 watch_progress
  if (profile) {
    await env.DB.prepare(
      `INSERT INTO profile_progress (profile_id, video_id, position_sec, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(profile_id, video_id) DO UPDATE SET position_sec = excluded.position_sec, updated_at = excluded.updated_at`,
    )
      .bind(profile.id, body.videoId, Math.floor(body.positionSec), Date.now())
      .run();
  } else {
    await env.DB.prepare(
      `INSERT INTO watch_progress (device_id, video_id, position_sec, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(device_id, video_id) DO UPDATE SET position_sec = excluded.position_sec, updated_at = excluded.updated_at`,
    )
      .bind(device.id, body.videoId, Math.floor(body.positionSec), Date.now())
      .run();
  }

  // 今日时长累加（客户端按心跳上报 deltaSec）
  let watchedSec = 0;
  const delta = Math.max(0, Math.floor(Number(body.deltaSec) || 0));
  if (body.day && delta > 0) {
    await env.DB.prepare(
      `INSERT INTO watch_daily (device_id, day, watched_sec)
       VALUES (?, ?, ?)
       ON CONFLICT(device_id, day) DO UPDATE SET watched_sec = watched_sec + excluded.watched_sec`,
    )
      .bind(device.id, body.day, delta)
      .run();
    const row = await env.DB.prepare(
      'SELECT watched_sec FROM watch_daily WHERE device_id = ? AND day = ?',
    )
      .bind(device.id, body.day)
      .first();
    watchedSec = row?.watched_sec || 0;

    // 统计事件：始终按 profileId 落账，未绑定设备记为 legacy
    await env.DB.prepare(
      `INSERT INTO playback_events
         (device_id, profile_id, video_id, day, delta_sec, position_sec, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(device.id, profile?.id || 'legacy', body.videoId, body.day, delta,
        Math.floor(body.positionSec), Date.now())
      .run();
  }

  // 是否已超每日上限
  let limitReached = false;
  if (rules.dailyLimitMin != null && watchedSec > 0) {
    limitReached = watchedSec >= rules.dailyLimitMin * 60;
  }

  return json({
    ok: true,
    blocked: blocked || (limitReached ? 'daily_limit_reached' : null),
    watchedSec,
    profileId: profile?.id || null,
  });
}

// ===== 方案 A：家长端 —— 多孩子档案 / 推送 / B站整包导入 / 学习统计 =====

// 家长端需要看到全库（儿童端只看到推送给自己的内容）
async function handleAdminLibrary(request, env) {
  const body = await readJson(request);
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const manifest = await readManifest(env);
  const videos = (manifest.videos || []).map((v) => {
    const bili = v.source && typeof v.source === 'object' && v.source.type === 'bilibili' ? v.source : null;
    return {
      ...v,
      videoUrl: bili ? null : `/media/${v.id}/video.mp4`,
      posterUrl: posterUrlOf(v),
      embedUrl: bili ? embedUrlForBvid(bili.bvid, bili.page || 1) : null,
    };
  });
  return json({ ok: true, videos, audiobooks: manifest.audiobooks || [] });
}

async function handleAdminProfiles(request, env) {
  const body = await readJson(request);
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const action = body.action || 'list';
  const now = Date.now();

  if (action === 'create') {
    const name = String(body.name || '').trim().slice(0, 40);
    if (!name) return json({ error: 'missing_name' }, 400);
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO profiles (id, name, avatar, daily_limit_min, allowed_start, allowed_end, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, name, body.avatar ? String(body.avatar).slice(0, 200) : null,
        body.dailyLimitMin == null ? null : Number(body.dailyLimitMin),
        body.allowedStart == null ? null : Number(body.allowedStart),
        body.allowedEnd == null ? null : Number(body.allowedEnd), now)
      .run();
    return json({ ok: true, id, profiles: await allProfiles(env) });
  }

  if (action === 'update') {
    const id = String(body.id || '');
    if (!id) return json({ error: 'missing_id' }, 400);
    const p = await env.DB.prepare('SELECT * FROM profiles WHERE id = ?').bind(id).first();
    if (!p) return json({ error: 'not_found' }, 404);
    await env.DB.prepare(
      `UPDATE profiles SET name = ?, avatar = ?, daily_limit_min = ?, allowed_start = ?, allowed_end = ? WHERE id = ?`,
    )
      .bind(String(body.name || '').trim().slice(0, 40) || p.name,
        body.avatar === undefined ? p.avatar || null : String(body.avatar).slice(0, 200),
        body.dailyLimitMin === undefined ? p.daily_limit_min : (body.dailyLimitMin == null ? null : Number(body.dailyLimitMin)),
        body.allowedStart === undefined ? p.allowed_start : (body.allowedStart == null ? null : Number(body.allowedStart)),
        body.allowedEnd === undefined ? p.allowed_end : (body.allowedEnd == null ? null : Number(body.allowedEnd)),
        id)
      .run();
    return json({ ok: true, profiles: await allProfiles(env) });
  }

  if (action === 'delete') {
    const id = String(body.id || '');
    await env.DB.prepare('DELETE FROM device_profiles WHERE profile_id = ?').bind(id).run();
    await env.DB.prepare('DELETE FROM assignments WHERE profile_id = ?').bind(id).run();
    await env.DB.prepare('DELETE FROM profile_progress WHERE profile_id = ?').bind(id).run();
    await env.DB.prepare('DELETE FROM profiles WHERE id = ?').bind(id).run();
    return json({ ok: true, profiles: await allProfiles(env) });
  }

  if (action === 'bind' || action === 'switch') {
    const deviceId = String(body.deviceId || '');
    const profileId = String(body.profileId || '');
    if (!deviceId || !profileId) return json({ error: 'missing_fields' }, 400);
    const p = await env.DB.prepare('SELECT id FROM profiles WHERE id = ?').bind(profileId).first();
    const d = await env.DB.prepare('SELECT id FROM devices WHERE id = ?').bind(deviceId).first();
    if (!p || !d) return json({ error: 'not_found' }, 404);
    const active = action === 'switch' || body.active !== false ? 1 : 0;
    if (active) {
      await env.DB.prepare('UPDATE device_profiles SET is_active = 0 WHERE device_id = ?').bind(deviceId).run();
    }
    await env.DB.prepare(
      `INSERT INTO device_profiles (device_id, profile_id, is_active, bound_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(device_id, profile_id) DO UPDATE SET is_active = excluded.is_active`,
    )
      .bind(deviceId, profileId, active, now)
      .run();
    return json({ ok: true, bindings: await allBindings(env) });
  }

  return json({ ok: true, profiles: await allProfiles(env), bindings: await allBindings(env) });
}

async function allProfiles(env) {
  const { results } = await env.DB.prepare('SELECT * FROM profiles ORDER BY created_at ASC').all();
  return results || [];
}

async function allBindings(env) {
  const { results } = await env.DB.prepare(
    `SELECT dp.device_id, dp.profile_id, dp.is_active, d.name AS device_name, p.name AS profile_name
       FROM device_profiles dp
       LEFT JOIN devices d ON d.id = dp.device_id
       LEFT JOIN profiles p ON p.id = dp.profile_id`,
  ).all();
  return results || [];
}

// 孩子在自己设备上切换，只能切到家长已绑定的档案，无需家长 PIN
async function handleSwitchProfile(request, env, device) {
  const body = await readJson(request);
  const profileId = String(body?.profileId || '');
  if (!profileId) return json({ error: 'missing_profileId' }, 400);
  const bound = await env.DB.prepare(
    'SELECT profile_id FROM device_profiles WHERE device_id = ? AND profile_id = ?',
  )
    .bind(device.id, profileId)
    .first();
  if (!bound) return json({ error: 'not_bound' }, 403);
  await env.DB.prepare('UPDATE device_profiles SET is_active = 0 WHERE device_id = ?').bind(device.id).run();
  await env.DB.prepare(
    'UPDATE device_profiles SET is_active = 1 WHERE device_id = ? AND profile_id = ?',
  )
    .bind(device.id, profileId)
    .run();
  return json({ ok: true, profile: await activeProfile(env, device.id), profiles: await boundProfiles(env, device.id) });
}

// 家长推送：把资源分配给某个孩子（或 * 表示全部孩子）
async function handleAdminAssign(request, env) {
  const body = await readJson(request);
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const videoIds = Array.isArray(body.videoIds) ? body.videoIds.map(String).slice(0, 500) : [];
  if (!videoIds.length) return json({ error: 'empty' }, 400);
  const targets = body.profileId === '*'
    ? (await allProfiles(env)).map((p) => p.id)
    : [String(body.profileId || '')].filter(Boolean);
  if (!targets.length) return json({ error: 'missing_profileId' }, 400);
  const now = Date.now();
  for (const pid of targets) {
    for (const vid of videoIds) {
      if (body.assign === false) {
        await env.DB.prepare('DELETE FROM assignments WHERE profile_id = ? AND video_id = ?').bind(pid, vid).run();
      } else {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO assignments (profile_id, video_id, assigned_at) VALUES (?, ?, ?)`,
        )
          .bind(pid, vid, now)
          .run();
      }
    }
  }
  return json({ ok: true, targets, affected: videoIds.length * targets.length, assigned: body.assign !== false });
}

async function handleAdminAssignments(request, env) {
  const body = await readJson(request);
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const { results } = await env.DB.prepare('SELECT profile_id, video_id FROM assignments').all();
  return json({ ok: true, assignments: results || [] });
}

// B 站整包导入：CLI/桌面端用 yt-dlp 展开成条目后提交，Worker 负责去重与审核状态
async function handleAdminBiliIngest(request, env) {
  const body = await readJson(request);
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const meta = parseBiliUrl(body.source?.url || body.url);
  if (!meta || meta.kind === 'unknown') return json({ error: 'unsupported_url' }, 400);

  const sourceId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO bili_sources (id, kind, url, external_id, owner_mid, title, last_synced_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(sourceId, meta.kind, meta.url, meta.externalId, meta.ownerMid,
      String(body.source?.title || '').slice(0, 200) || null, Date.now(), Date.now())
    .run();

  const { items, duplicates } = dedupeBiliItems(body.items);
  for (const item of items) {
    await env.DB.prepare(
      `INSERT INTO bili_items
         (source_id, bvid, page, video_id, title, cover, duration_sec, owner, owner_mid, source_url, dead, approved, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
       ON CONFLICT(source_id, bvid, page) DO UPDATE SET
         title = excluded.title, cover = excluded.cover, duration_sec = excluded.duration_sec,
         owner = excluded.owner, owner_mid = excluded.owner_mid, source_url = excluded.source_url, dead = 0`,
    )
      .bind(sourceId, item.bvid, item.page, videoIdForBvid(item.bvid, item.page), item.title,
        item.cover, item.durationSec, item.owner, item.ownerMid, item.sourceUrl, Date.now())
      .run();
  }
  return json({ ok: true, sourceId, kind: meta.kind, externalId: meta.externalId,
    imported: items.length, duplicates });
}

async function handleAdminBiliList(request, env) {
  const body = await readJson(request);
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const sourceId = body.sourceId ? String(body.sourceId) : null;
  const sql = sourceId
    ? `SELECT i.*, s.kind, s.title AS source_title, s.url AS source_url FROM bili_items i
         JOIN bili_sources s ON s.id = i.source_id WHERE i.source_id = ? ORDER BY i.created_at DESC LIMIT 1000`
    : `SELECT i.*, s.kind, s.title AS source_title, s.url AS source_url FROM bili_items i
         JOIN bili_sources s ON s.id = i.source_id ORDER BY i.created_at DESC LIMIT 1000`;
  const { results } = await env.DB.prepare(sql).bind(...(sourceId ? [sourceId] : [])).all();
  const { results: sources } = await env.DB.prepare(
    'SELECT * FROM bili_sources ORDER BY created_at DESC LIMIT 200',
  ).all();
  return json({ ok: true, items: results || [], sources: sources || [] });
}

// 家长审核放行：写入 manifest（不下载视频，播放走 B站官方 iframe）
async function handleAdminBiliApprove(request, env) {
  const body = await readJson(request);
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const keys = Array.isArray(body.keys) ? body.keys : [];
  if (!keys.length) return json({ error: 'empty' }, 400);

  const manifest = await readManifest(env);
  manifest.videos = Array.isArray(manifest.videos) ? manifest.videos : [];
  const now = new Date().toISOString();
  const added = [];

  for (const key of keys) {
    const row = await env.DB.prepare(
      'SELECT * FROM bili_items WHERE source_id = ? AND bvid = ? AND page = ?',
    )
      .bind(String(key.sourceId || ''), String(key.bvid || ''), Number(key.page) || 1)
      .first();
    if (!row || row.dead) continue;
    const src = await env.DB.prepare('SELECT * FROM bili_sources WHERE id = ?').bind(row.source_id).first();
    const id = row.video_id || videoIdForBvid(row.bvid, row.page);
    const entry = {
      id,
      title: row.title,
      series: src?.title || `B站合集 ${row.bvid}`,
      category: body.category || 'B站',
      video: null,
      poster: row.cover || null,
      durationSec: row.duration_sec || 0,
      createdAt: now,
      updatedAt: now,
      source: {
        type: 'bilibili', bvid: row.bvid, page: row.page || 1,
        owner: row.owner || null, sourceUrl: row.source_url || null,
      },
    };
    const idx = manifest.videos.findIndex((v) => v.id === id);
    if (idx >= 0) manifest.videos[idx] = { ...entry, createdAt: manifest.videos[idx].createdAt || now };
    else manifest.videos.push(entry);
    await env.DB.prepare('UPDATE bili_items SET approved = 1 WHERE source_id = ? AND bvid = ? AND page = ?')
      .bind(row.source_id, row.bvid, row.page || 1)
      .run();
    added.push(id);
  }

  await writeManifest(env, manifest);

  // 放行后可直接推送给指定孩子
  if (added.length && Array.isArray(body.assignTo) && body.assignTo.length) {
    for (const pid of body.assignTo) {
      for (const vid of added) {
        await env.DB.prepare(
          'INSERT OR IGNORE INTO assignments (profile_id, video_id, assigned_at) VALUES (?, ?, ?)',
        )
          .bind(String(pid), vid, Date.now())
          .run();
      }
    }
  }
  return json({ ok: true, added, manifestVideos: manifest.videos.length });
}

// 批量探活：B站公开 view 接口，不取播放流、不带 cookie
async function handleAdminBiliRefresh(request, env) {
  const body = await readJson(request);
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const sourceId = body.sourceId ? String(body.sourceId) : null;
  const { results } = await env.DB.prepare(
    sourceId
      ? 'SELECT * FROM bili_items WHERE source_id = ? ORDER BY created_at DESC LIMIT 30'
      : 'SELECT * FROM bili_items ORDER BY created_at DESC LIMIT 30',
  )
    .bind(...(sourceId ? [sourceId] : []))
    .all();
  let checked = 0;
  let dead = 0;
  for (const item of results || []) {
    let alive = false;
    try {
      const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(item.bvid)}`, {
        headers: { referer: 'https://www.bilibili.com/', 'user-agent': 'Mozilla/5.0' },
      });
      const j = await r.json();
      alive = j?.code === 0 && !!j?.data?.bvid;
    } catch { /* 网络异常按失效处理 */ }
    await env.DB.prepare('UPDATE bili_items SET dead = ? WHERE source_id = ? AND bvid = ? AND page = ?')
      .bind(alive ? 0 : 1, item.source_id, item.bvid, item.page || 1)
      .run();
    checked += 1;
    if (!alive) dead += 1;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return json({ ok: true, checked, dead });
}

async function handleAdminStats(request, env) {
  const body = await readJson(request);
  if (!parentPinOk(env, body?.pin)) return json({ error: 'invalid_pin' }, 403);
  const to = String(body.to || new Date().toISOString().slice(0, 10));
  const from = String(body.from || new Date(Date.parse(to) - 6 * 86400000).toISOString().slice(0, 10));
  const profileId = body.profileId ? String(body.profileId) : null;
  const sql = profileId
    ? `SELECT profile_id, video_id, day, delta_sec FROM playback_events
        WHERE day >= ? AND day <= ? AND profile_id = ? ORDER BY day ASC`
    : `SELECT profile_id, video_id, day, delta_sec FROM playback_events
        WHERE day >= ? AND day <= ? ORDER BY day ASC`;
  const { results } = await env.DB.prepare(sql)
    .bind(...(profileId ? [from, to, profileId] : [from, to]))
    .all();
  const manifest = await readManifest(env);
  const summary = aggregateStats(results || [], manifest.videos || []);
  const profiles = await allProfiles(env);
  const names = Object.fromEntries(profiles.map((p) => [p.id, p.name]));
  const perProfile = {};
  for (const r of results || []) {
    const key = r.profile_id || 'legacy';
    perProfile[key] = (perProfile[key] || 0) + Math.max(0, Number(r.delta_sec) || 0);
  }
  return json({ ok: true, from, to, profileId, summary,
    perProfile: Object.entries(perProfile).map(([id, sec]) => ({ id, name: names[id] || id, sec })) });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS 预检（开发期网页客户端可能需要）
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'Authorization, Content-Type, Range',
        },
      });
    }

    try {
      if (path === '/api/activate' && request.method === 'POST') {
        return await handleActivate(request, env);
      }

      // 健康检查（无需鉴权，不泄露内容）
      if (path === '/api/health') return json({ ok: true });

      // 看完状态查询（家长 PIN 保护，非设备令牌）：供 cpv gc 调用，故置于设备门之前
      if (path === '/api/admin/watch-stats' && request.method === 'POST') {
        return await handleAdminWatchStats(request, env);
      }

      // 方案 A：家长端管理接口（均用 PARENT_PIN，置于设备门之前）
      const adminRoutes = {
        '/api/admin/library': handleAdminLibrary,
        '/api/admin/profiles': handleAdminProfiles,
        '/api/admin/assign': handleAdminAssign,
        '/api/admin/assignments': handleAdminAssignments,
        '/api/admin/bili/ingest': handleAdminBiliIngest,
        '/api/admin/bili/list': handleAdminBiliList,
        '/api/admin/bili/approve': handleAdminBiliApprove,
        '/api/admin/bili/refresh': handleAdminBiliRefresh,
        '/api/admin/stats': handleAdminStats,
      };
      if (adminRoutes[path] && request.method === 'POST') {
        return await adminRoutes[path](request, env);
      }

      // 以下全部需要设备令牌
      const device = await authDevice(request, env);
      if (!device) return json({ error: 'unauthorized' }, 401);

      if (path === '/api/library' && request.method === 'GET') {
        return await handleLibrary(env, device);
      }

      if (path === '/api/profile/switch' && request.method === 'POST') {
        return await handleSwitchProfile(request, env, device);
      }

      const media = path.match(/^\/media\/([A-Za-z0-9_-]+)\/(video\.mp4|poster\.jpg)$/);
      if (media && request.method === 'GET') {
        return await handleMedia(env, ctx, `videos/${media[1]}/${media[2]}`, request);
      }
      // 听书媒体：章节音频 ch-N.mp3 与封面 cover.jpg/png（同一鉴权+边缘缓存网关）
      const audioMedia = path.match(/^\/media\/audiobooks\/([A-Za-z0-9_-]+)\/(ch-\d+\.mp3|cover\.(?:jpg|png))$/);
      if (audioMedia && request.method === 'GET') {
        return await handleMedia(env, ctx, `audiobooks/${audioMedia[1]}/${audioMedia[2]}`, request);
      }

      if (path === '/api/progress' && request.method === 'GET') {
        return await handleGetProgress(env, device, url);
      }
      if (path === '/api/progress' && request.method === 'POST') {
        return await handlePostProgress(request, env, device);
      }
      if (path === '/api/rules' && request.method === 'POST') {
        return await handleSaveRules(request, env, device);
      }

      // 开发者模式（家长 PIN）：自助上传
      if (path === '/api/admin/upload-url' && request.method === 'POST') {
        return await handleAdminUploadUrl(request, env);
      }
      if (path === '/api/admin/manifest-add' && request.method === 'POST') {
        return await handleAdminManifestAdd(request, env);
      }

      return json({ error: 'not_found' }, 404);
    } catch (err) {
      return json({ error: 'internal', message: err.message }, 500);
    }
  },
};
