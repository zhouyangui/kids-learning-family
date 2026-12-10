import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBiliUrl, dedupeBiliItems, videoIdForBvid, embedUrlForBvid, aggregateStats } from '../worker/src/family.js';

test('解析 B 站收藏夹 / 合集 / UP主 / 单视频链接', () => {
  assert.deepEqual(
    parseBiliUrl('https://space.bilibili.com/12345/favlist?fid=67890').kind,
    'favorite',
  );
  assert.equal(parseBiliUrl('https://space.bilibili.com/12345/favlist?fid=67890').externalId, '67890');
  assert.equal(parseBiliUrl('https://www.bilibili.com/medialist/detail/ml123?sid=456').kind, 'collection');
  assert.equal(parseBiliUrl('https://space.bilibili.com/999/video').kind, 'series');
  assert.equal(parseBiliUrl('https://www.bilibili.com/video/BV1xx411c7mD').bvid, 'BV1xx411c7mD');
  assert.equal(parseBiliUrl('随便文本').kind, 'unknown');
});

test('按 bvid + 分P 去重，并保留信息更完整的记录', () => {
  const { items, duplicates } = dedupeBiliItems([
    { bvid: 'BV1xx411c7mD', title: 'BV1xx411c7mD', page: 1 },
    { bvid: 'BV1xx411c7mD', title: '第一课', page: 1, cover: 'https://x/c.jpg', duration: 600 },
    { bvid: 'BV1xx411c7mD', title: '第二课', page: 2 },
  ]);
  assert.equal(items.length, 2);
  assert.equal(duplicates, 1);
  assert.equal(items[0].title, '第一课');
  assert.equal(items[0].cover, 'https://x/c.jpg');
  assert.equal(items[1].page, 2);
});

test('bvid 生成稳定 ID，iframe 关闭弹幕', () => {
  assert.equal(videoIdForBvid('BV1xx411c7mD', 1), 'b1xx411c7md');
  assert.equal(videoIdForBvid('BV1xx411c7mD', 2), 'b1xx411c7md-p2');
  assert.match(embedUrlForBvid('BV1xx411c7mD', 1), /danmaku=0/);
});

test('统计按天 / 分类 / 视频聚合', () => {
  const videos = [
    { id: 'v1', title: '恐龙科普', category: '科学' },
    { id: 'v2', title: '英语启蒙', category: '英语' },
  ];
  const events = [
    { video_id: 'v1', day: '2026-12-09', delta_sec: 120 },
    { video_id: 'v1', day: '2026-12-10', delta_sec: 60 },
    { video_id: 'v2', day: '2026-12-10', delta_sec: 180 },
  ];
  const s = aggregateStats(events, videos);
  assert.equal(s.totalSec, 360);
  assert.equal(s.eventCount, 3);
  assert.equal(s.days['2026-12-10'], 240);
  assert.equal(s.categories['科学'], 180);
  assert.equal(s.videos.v1.title, '恐龙科普');
});
