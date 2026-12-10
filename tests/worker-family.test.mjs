import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';

const root = new URL('..', import.meta.url);
const schema = await readFile(new URL('worker/schema.sql', root), 'utf8');
const migration = await readFile(new URL('worker/migrations/0002_family.sql', root), 'utf8');

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  db.exec(migration);
  return db;
}

function makeEnv(db) {
  let manifest = { version: 1, updatedAt: null, videos: [], audiobooks: [] };
  return {
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        let params = [];
        return {
          bind(...p) { params = p; return this; },
          async all() { return { results: stmt.all(...params) }; },
          async first() { return stmt.get(...params) || null; },
          async run() { stmt.run(...params); return { success: true }; },
        };
      },
    },
    BUCKET: {
      async get(key) {
        return key === 'manifest.json' ? { text: async () => JSON.stringify(manifest) } : null;
      },
      async put(key, value) {
        if (key === 'manifest.json') manifest = JSON.parse(value);
      },
    },
    PARENT_PIN: '1234',
    ACTIVATION_KEY: 'activate-secret',
  };
}

// 以 data URL 加载 worker，桩掉 aws4fetch，避免安装 wrangler 依赖即可跑测试
const workerSource = await readFile(new URL('worker/src/index.js', root), 'utf8');
const familySource = await readFile(new URL('worker/src/family.js', root), 'utf8');
const bundled = familySource.replace(/^export /gm, '') + '\n' +
  workerSource.replace("import {\n  dedupeBiliItems,\n  embedUrlForBvid,\n  parseBiliUrl,\n  videoIdForBvid,\n  aggregateStats,\n} from './family.js';", '') +
  '\nexport default workerDefault;';
// 把 worker 的 `export default {` 改成变量名
const finalSource = bundled.replace('export default {', 'const workerDefault = {')
  .replace("import { AwsClient } from 'aws4fetch';", 'class AwsClient { constructor(){} async sign(u){ return {url:u}; } }');
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(finalSource).toString('base64')}`);

async function call(env, path, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const url = `https://worker.test${path}`;
  const res = await worker.fetch(new Request(url, {
    method: 'POST', headers, body: body ? JSON.stringify(body) : '{}',
  }), env, {});
  return { status: res.status, json: await res.json() };
}
async function get(env, path, token) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = await worker.fetch(new Request(`https://worker.test${path}`, { headers }), env, {});
  return { status: res.status, json: await res.json() };
}

test('多孩子档案 → B站导入审核 → 按孩子推送 → 统计隔离', async () => {
  const env = makeEnv(makeDb());

  // 1. 创建两个孩子
  const p1 = await call(env, '/api/admin/profiles', { pin: '1234', action: 'create', name: '哥哥' });
  const p2 = await call(env, '/api/admin/profiles', { pin: '1234', action: 'create', name: '妹妹' });
  assert.equal(p1.status, 200);
  const id1 = p1.json.id, id2 = p2.json.id;

  // 2. 激活设备并绑定两个孩子，当前为哥哥
  const act = await call(env, '/api/activate', { key: 'activate-secret', name: '客厅平板' });
  assert.equal(act.status, 200);
  const { token, deviceId } = act.json;
  await call(env, '/api/admin/profiles', { pin: '1234', action: 'bind', deviceId, profileId: id1, active: true });
  await call(env, '/api/admin/profiles', { pin: '1234', action: 'bind', deviceId, profileId: id2, active: false });

  // 3. 家长 PIN 拉全库为空；设备拉库只见当前孩子（空）
  assert.equal((await call(env, '/api/admin/library', { pin: '1234' })).json.videos.length, 0);
  const lib0 = await get(env, '/api/library', token);
  assert.equal(lib0.json.profile.name, '哥哥');
  assert.equal(lib0.json.videos.length, 0);

  // 4. B站整包导入 → 审核队列
  const ing = await call(env, '/api/admin/bili/ingest', {
    pin: '1234',
    source: { url: 'https://space.bilibili.com/12345/favlist?fid=67890', title: '恐龙科普' },
    items: [
      { bvid: 'BV1xx411c7mD', title: '恐龙来了', cover: 'https://img.example/1.jpg', durationSec: 600 },
      { bvid: 'BV1xx411c7mD', title: '重复条目', durationSec: 600 },
    ],
  });
  assert.equal(ing.json.imported, 1);
  assert.equal(ing.json.duplicates, 1);
  assert.equal(ing.json.kind, 'favorite');

  const pending = await call(env, '/api/admin/bili/list', { pin: '1234' });
  assert.equal(pending.json.items.length, 1);
  assert.equal(pending.json.items[0].approved, 0);

  // 5. 放行并推送给哥哥
  const ap = await call(env, '/api/admin/bili/approve', {
    pin: '1234',
    keys: [{ sourceId: ing.json.sourceId, bvid: 'BV1xx411c7mD', page: 1 }],
    assignTo: [id1],
    category: '科学',
  });
  assert.equal(ap.json.added.length, 1);
  const videoId = ap.json.added[0];

  const lib1 = await get(env, '/api/library', token);
  assert.equal(lib1.json.videos.length, 1);
  assert.match(lib1.json.videos[0].embedUrl, /player\.bilibili\.com/);
  assert.equal(lib1.json.videos[0].posterUrl, 'https://img.example/1.jpg');

  // 6. 上报观看：写 profile_progress 与 playback_events
  const prog = await call(env, '/api/progress', {
    videoId, positionSec: 120, day: '2026-12-10', deltaSec: 120, minuteOfDay: 600,
  }, token);
  assert.equal(prog.json.profileId, id1);
  assert.equal((await get(env, `/api/progress?day=2026-12-10`, token)).json.progress[videoId], 120);

  // 7. 切到妹妹：她的库为空、进度为空，哥哥数据不受影响
  const sw = await call(env, '/api/profile/switch', { profileId: id2 }, token);
  assert.equal(sw.status, 200);
  const lib2 = await get(env, '/api/library', token);
  assert.equal(lib2.json.profile.name, '妹妹');
  assert.equal(lib2.json.videos.length, 0);
  assert.equal((await get(env, `/api/progress?day=2026-12-10`, token)).json.progress[videoId], undefined);

  // 8. 统计数据按孩子隔离
  const statsAll = await call(env, '/api/admin/stats', { pin: '1234', from: '2026-12-10', to: '2026-12-10' });
  assert.equal(statsAll.json.summary.totalSec, 120);
  assert.equal(statsAll.json.perProfile.find((p) => p.id === id1).sec, 120);
  const stats2 = await call(env, '/api/admin/stats', { pin: '1234', from: '2026-12-10', to: '2026-12-10', profileId: id2 });
  assert.equal(stats2.json.summary.totalSec, 0);

  // 9. 切换回哥哥，进度恢复
  await call(env, '/api/profile/switch', { profileId: id1 }, token);
  assert.equal((await get(env, `/api/progress?day=2026-12-10`, token)).json.progress[videoId], 120);
});
