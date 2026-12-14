-- Add inferred radio show column and per-station active show lookup table.

ALTER TABLE listens ADD COLUMN show TEXT;
ALTER TABLE now_playing ADD COLUMN show TEXT;

CREATE TABLE IF NOT EXISTS station_shows (
  station TEXT PRIMARY KEY,
  show TEXT NOT NULL,
  presenter TEXT NOT NULL,
  slot TEXT NOT NULL,
  start_minutes INTEGER NOT NULL,
  end_minutes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
