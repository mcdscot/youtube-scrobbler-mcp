CREATE TABLE IF NOT EXISTS listens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listened_at INTEGER NOT NULL,
  artist_name TEXT NOT NULL,
  track_name TEXT NOT NULL,
  release_name TEXT,
  duration_ms INTEGER,
  media_player TEXT,
  music_service TEXT,
  music_service_name TEXT,
  submission_client TEXT,
  origin_url TEXT,
  recording_mbid TEXT,
  release_mbid TEXT,
  artist_mbids TEXT,
  additional_info TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_listens_dedup
  ON listens (listened_at, artist_name, track_name);

CREATE INDEX IF NOT EXISTS idx_listens_time
  ON listens (listened_at DESC);

CREATE INDEX IF NOT EXISTS idx_listens_artist_track
  ON listens (artist_name COLLATE NOCASE, track_name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS now_playing (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  updated_at INTEGER NOT NULL,
  artist_name TEXT NOT NULL,
  track_name TEXT NOT NULL,
  release_name TEXT,
  duration_ms INTEGER,
  media_player TEXT,
  music_service TEXT,
  music_service_name TEXT
);
