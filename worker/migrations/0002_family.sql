-- 方案 A：多孩子档案 / 按孩子推送 / B 站来源 / 学习统计
-- 用法：wrangler d1 execute <DB> --remote --file=worker/migrations/0002_family.sql
-- 幂等：全部 CREATE TABLE IF NOT EXISTS，可在旧库上直接执行。

-- 孩子档案（一个家庭多个孩子，规则与进度互不干扰）
CREATE TABLE IF NOT EXISTS profiles (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  avatar          TEXT,
  daily_limit_min INTEGER,
  allowed_start   INTEGER,
  allowed_end     INTEGER,
  created_at      INTEGER NOT NULL
);

-- 设备绑定：一台设备可绑多个孩子，active=1 的那个是当前使用者
CREATE TABLE IF NOT EXISTS device_profiles (
  device_id  TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  is_active  INTEGER NOT NULL DEFAULT 0,
  bound_at   INTEGER NOT NULL,
  PRIMARY KEY (device_id, profile_id)
);
CREATE INDEX IF NOT EXISTS idx_device_profiles_active ON device_profiles(device_id, is_active);

-- 家长推送：资源按孩子分配
CREATE TABLE IF NOT EXISTS assignments (
  profile_id  TEXT NOT NULL,
  video_id    TEXT NOT NULL,
  assigned_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, video_id)
);

-- 按孩子的断点进度（与旧 watch_progress 并存，孩子之间不串）
CREATE TABLE IF NOT EXISTS profile_progress (
  profile_id  TEXT NOT NULL,
  video_id    TEXT NOT NULL,
  position_sec INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (profile_id, video_id)
);

-- 播放事件：统计的唯一事实源
CREATE TABLE IF NOT EXISTS playback_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id   TEXT NOT NULL,
  profile_id  TEXT NOT NULL,
  video_id    TEXT NOT NULL,
  day         TEXT NOT NULL,
  delta_sec   INTEGER NOT NULL DEFAULT 0,
  position_sec INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_playback_events_profile_day ON playback_events(profile_id, day);
CREATE INDEX IF NOT EXISTS idx_playback_events_video ON playback_events(video_id);

-- B 站来源：收藏夹 / 合集 / UP 主系列 / 单视频
CREATE TABLE IF NOT EXISTS bili_sources (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,       -- favorite | collection | series | video | unknown
  url           TEXT NOT NULL,
  external_id   TEXT,
  owner_mid     TEXT,
  title         TEXT,
  last_synced_at INTEGER,
  created_at    INTEGER NOT NULL
);

-- B 站条目：审核后写入 manifest，approved=1 表示家长已放行
CREATE TABLE IF NOT EXISTS bili_items (
  source_id   TEXT NOT NULL,
  bvid        TEXT NOT NULL,
  page        INTEGER NOT NULL DEFAULT 1,
  video_id    TEXT NOT NULL,
  title       TEXT NOT NULL,
  cover       TEXT,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  owner       TEXT,
  owner_mid   TEXT,
  source_url  TEXT,
  dead        INTEGER NOT NULL DEFAULT 0,
  approved    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (source_id, bvid, page)
);
CREATE INDEX IF NOT EXISTS idx_bili_items_source ON bili_items(source_id);
CREATE INDEX IF NOT EXISTS idx_bili_items_video ON bili_items(video_id);
