-- 设备：孩子的每台设备一行，由家长用 PIN 激活后写入
CREATE TABLE IF NOT EXISTS devices (
  id          TEXT PRIMARY KEY,        -- uuid
  token_hash  TEXT NOT NULL UNIQUE,    -- 设备令牌的 sha256（明文只在激活时返回一次）
  name        TEXT,                    -- 设备名（如"客厅iPad"）
  created_at  INTEGER NOT NULL,
  -- 家长控制规则（null = 不限制）
  daily_limit_min  INTEGER,            -- 每日观看上限（分钟）
  allowed_start    INTEGER,            -- 允许时段起（当天分钟数，如 16*60=960）
  allowed_end      INTEGER             -- 允许时段止
);
CREATE INDEX IF NOT EXISTS idx_devices_token ON devices(token_hash);

-- 播放进度：断点续播
CREATE TABLE IF NOT EXISTS watch_progress (
  device_id    TEXT NOT NULL,
  video_id     TEXT NOT NULL,
  position_sec INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (device_id, video_id)
);

-- 每日观看时长累计（防沉迷）：按设备按天累加秒数
CREATE TABLE IF NOT EXISTS watch_daily (
  device_id  TEXT NOT NULL,
  day        TEXT NOT NULL,            -- YYYY-MM-DD（设备本地日期由客户端上报）
  watched_sec INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, day)
);

-- 激活失败限流（issue #16）：按来源 IP 记失败次数与锁定窗口，防 PIN 在线暴力破解。
-- 连续失败达阈值后锁定一段时间，期间 /api/activate 一律返回 429；成功或窗口过期后重置。
CREATE TABLE IF NOT EXISTS activation_attempts (
  ip           TEXT PRIMARY KEY,
  fails        INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,  -- epoch ms；> now 表示锁定中
  updated_at   INTEGER NOT NULL
);

-- 方案 A 扩展表（新部署直接建好；旧部署执行 migrations/0002_family.sql）
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT,
  daily_limit_min INTEGER, allowed_start INTEGER, allowed_end INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS device_profiles (
  device_id TEXT NOT NULL, profile_id TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 0, bound_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, profile_id)
);
CREATE TABLE IF NOT EXISTS assignments (
  profile_id TEXT NOT NULL, video_id TEXT NOT NULL, assigned_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, video_id)
);
CREATE TABLE IF NOT EXISTS profile_progress (
  profile_id TEXT NOT NULL, video_id TEXT NOT NULL,
  position_sec INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (profile_id, video_id)
);
CREATE TABLE IF NOT EXISTS playback_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL, profile_id TEXT NOT NULL, video_id TEXT NOT NULL,
  day TEXT NOT NULL, delta_sec INTEGER NOT NULL DEFAULT 0,
  position_sec INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_playback_events_profile_day ON playback_events(profile_id, day);
CREATE TABLE IF NOT EXISTS bili_sources (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, url TEXT NOT NULL,
  external_id TEXT, owner_mid TEXT, title TEXT,
  last_synced_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bili_items (
  source_id TEXT NOT NULL, bvid TEXT NOT NULL, page INTEGER NOT NULL DEFAULT 1,
  video_id TEXT NOT NULL, title TEXT NOT NULL, cover TEXT,
  duration_sec INTEGER NOT NULL DEFAULT 0, owner TEXT, owner_mid TEXT, source_url TEXT,
  dead INTEGER NOT NULL DEFAULT 0, approved INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, bvid, page)
);
