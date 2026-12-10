// 方案 A 共享逻辑：B 站来源解析、去重、统计聚合。
// 该文件同时被 Worker 与 CLI 引用，保持无第三方依赖，便于 node --test 直接测试。

const BVID_RE = /BV[0-9A-Za-z]{10}/g;

function firstMatch(re, text) {
  re.lastIndex = 0;
  const m = re.exec(text);
  return m || null;
}

/** 解析家长粘贴的 B 站链接，返回 {kind, externalId, ownerMid, bvid, url}。 */
export function parseBiliUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const bvid = firstMatch(BVID_RE, raw)?.[0] || null;

  // 收藏夹：space.bilibili.com/<uid>/favlist?fid=<id>
  if (/space\.bilibili\.com\/\d+\/favlist/i.test(raw)) {
    let fid = null;
    try { fid = new URL(raw).searchParams.get('fid'); } catch { /* 保留原样 */ }
    if (!fid) fid = firstMatch(/[?&]fid=(\d+)/, raw)?.[1] || null;
    const ownerMid = firstMatch(/space\.bilibili\.com\/(\d+)/i, raw)?.[1] || null;
    return { kind: 'favorite', externalId: fid, ownerMid, bvid: null, url: raw };
  }

  // 合集：/channel/collectiondetail?sid=<id> 或 /medialist/detail/ml<id>?sid=<id>
  if (/collectiondetail|medialist\/detail/i.test(raw) || /[?&]sid=\d+/.test(raw)) {
    const sid = firstMatch(/[?&]sid=(\d+)/, raw)?.[1]
      || firstMatch(/ml(\d+)/i, raw)?.[1]
      || null;
    return { kind: 'collection', externalId: sid, ownerMid: null, bvid: null, url: raw };
  }

  // UP 主投稿：space.bilibili.com/<uid>/video
  if (/space\.bilibili\.com\/\d+\/video/i.test(raw)) {
    const mid = firstMatch(/space\.bilibili\.com\/(\d+)/i, raw)?.[1] || null;
    return { kind: 'series', externalId: mid, ownerMid: mid, bvid: null, url: raw };
  }

  if (bvid) return { kind: 'video', externalId: bvid, ownerMid: null, bvid, url: raw };
  return { kind: 'unknown', externalId: null, ownerMid: null, bvid: null, url: raw };
}

/** 由 bvid + 分 P 生成稳定 ID，同 ID 覆盖即幂等。 */
export function videoIdForBvid(bvid, page = 1) {
  const clean = String(bvid || '').replace(/^BV/i, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12).toLowerCase();
  return `b${clean}${Number(page) > 1 ? `-p${page}` : ''}`;
}

/** B 站官方 iframe：不下载、不转存，关闭弹幕保持纯净。 */
export function embedUrlForBvid(bvid, page = 1) {
  return `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}&page=${Number(page) || 1}&high_quality=1&danmaku=0`;
}

/**
 * 条目去重：同 bvid + 分 P 只保留一条，优先保留信息更完整的记录。
 * 返回 {items, duplicates}，duplicates 为被合并掉的原始条目数。
 */
export function dedupeBiliItems(items) {
  const map = new Map();
  let duplicates = 0;
  for (const raw of Array.isArray(items) ? items : []) {
    const bvid = String(raw?.bvid || raw?.id || '').match(BVID_RE)?.[0] || null;
    if (!bvid) continue;
    const page = Number(raw?.page) > 0 ? Number(raw.page) : 1;
    const key = `${bvid}#${page}`;
    const item = {
      bvid,
      page,
      title: String(raw.title || raw.name || bvid).slice(0, 200),
      cover: raw.cover || raw.thumbnail || raw.poster || null,
      durationSec: Number(raw.durationSec ?? raw.duration) || 0,
      owner: raw.owner || raw.uploader || raw.channel || null,
      ownerMid: raw.ownerMid ? String(raw.ownerMid) : (raw.mid ? String(raw.mid) : null),
      sourceUrl: raw.sourceUrl || raw.webpage_url || `https://www.bilibili.com/video/${bvid}`,
    };
    const prev = map.get(key);
    if (!prev) { map.set(key, item); continue; }
    duplicates += 1;
    const score = (x) => (x.title && x.title !== x.bvid ? 2 : 0) + (x.cover ? 2 : 0) + (x.durationSec > 0 ? 1 : 0);
    if (score(item) > score(prev)) map.set(key, item);
  }
  return { items: [...map.values()], duplicates };
}

/**
 * 汇总播放事件。events: [{day, video_id, delta_sec, category}]
 * videos: manifest.videos[]，用于补分类与标题。
 */
export function aggregateStats(events, videos = []) {
  const meta = new Map((videos || []).map((v) => [v.id, v]));
  const result = { totalSec: 0, days: {}, categories: {}, videos: {}, eventCount: 0 };
  for (const e of Array.isArray(events) ? events : []) {
    const sec = Math.max(0, Number(e.delta_sec) || 0);
    if (!sec) continue;
    const id = e.video_id;
    const video = meta.get(id) || {};
    const day = e.day || 'unknown';
    const category = e.category || video.category || '未分类';
    result.eventCount += 1;
    result.totalSec += sec;
    result.days[day] = (result.days[day] || 0) + sec;
    result.categories[category] = (result.categories[category] || 0) + sec;
    if (!result.videos[id]) result.videos[id] = { title: video.title || id, category, sec: 0, count: 0 };
    result.videos[id].sec += sec;
    result.videos[id].count += 1;
  }
  return result;
}
