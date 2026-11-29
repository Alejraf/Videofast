-- StarVibe Schema v1.9.2 (Postgres)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer',
  status TEXT NOT NULL DEFAULT 'active',
  coins_balance INTEGER NOT NULL DEFAULT 500,
  earned_coins INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS coins_balance INTEGER NOT NULL DEFAULT 500;
ALTER TABLE users ADD COLUMN IF NOT EXISTS earned_coins INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS live_rooms (
  id TEXT PRIMARY KEY,
  host_user_id TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  stream_type TEXT NOT NULL DEFAULT 'camera',
  game_name TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT 'global',
  status TEXT NOT NULL DEFAULT 'live',
  peak_viewers INTEGER NOT NULL DEFAULT 0,
  total_likes INTEGER NOT NULL DEFAULT 0,
  total_gift_coins INTEGER NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

ALTER TABLE live_rooms ADD COLUMN IF NOT EXISTS stream_type TEXT NOT NULL DEFAULT 'camera';
ALTER TABLE live_rooms ADD COLUMN IF NOT EXISTS game_name TEXT NOT NULL DEFAULT '';
ALTER TABLE live_rooms ADD COLUMN IF NOT EXISTS region TEXT NOT NULL DEFAULT 'global';
ALTER TABLE live_rooms ADD COLUMN IF NOT EXISTS total_gift_coins INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS room_bans (
  id BIGSERIAL PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES live_rooms(id) ON DELETE CASCADE,
  target_user_id TEXT NOT NULL REFERENCES users(id),
  banned_by_user_id TEXT NOT NULL REFERENCES users(id),
  reason TEXT DEFAULT 'Expulsado por el anfitrion',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (room_id, target_user_id)
);

CREATE TABLE IF NOT EXISTS moderation_reports (
  id BIGSERIAL PRIMARY KEY,
  room_id TEXT REFERENCES live_rooms(id) ON DELETE SET NULL,
  reporter_user_id TEXT NOT NULL REFERENCES users(id),
  reported_user_id TEXT NOT NULL REFERENCES users(id),
  category TEXT NOT NULL,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS gift_transactions (
  id BIGSERIAL PRIMARY KEY,
  room_id TEXT REFERENCES live_rooms(id) ON DELETE SET NULL,
  sender_user_id TEXT NOT NULL REFERENCES users(id),
  recipient_user_id TEXT NOT NULL REFERENCES users(id),
  gift_id TEXT NOT NULL,
  gift_name TEXT NOT NULL,
  coins_cost INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_live_rooms_status ON live_rooms(status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_room_bans_room_target ON room_bans(room_id, target_user_id);
CREATE INDEX IF NOT EXISTS idx_gift_tx_room ON gift_transactions(room_id, created_at DESC);
