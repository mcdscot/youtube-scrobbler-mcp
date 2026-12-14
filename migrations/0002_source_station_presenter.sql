-- Add derived source, canonical radio station, and presenter-link flag
-- while preserving raw release_name / media_player / music_service columns.

ALTER TABLE listens ADD COLUMN source TEXT;
ALTER TABLE listens ADD COLUMN station TEXT;
ALTER TABLE listens ADD COLUMN is_presenter_link INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_listens_source
  ON listens (source);

CREATE INDEX IF NOT EXISTS idx_listens_station
  ON listens (station);

ALTER TABLE now_playing ADD COLUMN source TEXT;
ALTER TABLE now_playing ADD COLUMN station TEXT;
ALTER TABLE now_playing ADD COLUMN is_presenter_link INTEGER NOT NULL DEFAULT 0;
