CREATE TABLE IF NOT EXISTS observations (
  ts TEXT PRIMARY KEY,
  temp REAL,
  feels_like REAL,
  dew_point REAL,
  humidity REAL,
  precip_rate REAL,
  precip_mm REAL,
  precip_accum REAL,
  wind_speed REAL,
  wind_gust REAL,
  wind_dir REAL,
  wind_avg REAL,
  pressure REAL,
  uv_index REAL,
  solar_irradiance REAL,
  cloud_cover REAL,
  condition TEXT,
  qod REAL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Idempotent cleanup of the duplicate index created by earlier versions of this
-- schema. ts is already the PRIMARY KEY.
DROP INDEX IF EXISTS idx_obs_ts;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Keep an exact row count in `settings` so /api/latest and /api/health do not
-- have to run COUNT(*) over the whole table every few minutes. The counter is
-- seeded from the current table size (first apply only) and maintained by the
-- triggers below; an upsert conflict is an UPDATE, so it correctly does not
-- increment the count.
INSERT OR IGNORE INTO settings (key, value)
  SELECT 'obs_rows', CAST(COUNT(*) AS TEXT) FROM observations;

-- Seed the debug timestamp from existing rows; runIngest keeps it current.
INSERT OR IGNORE INTO settings (key, value)
  SELECT 'last_row_written', MAX(created_at) FROM observations WHERE created_at IS NOT NULL;

DROP TRIGGER IF EXISTS observations_count_ins;
CREATE TRIGGER observations_count_ins
AFTER INSERT ON observations
BEGIN
  INSERT INTO settings (key, value) VALUES ('obs_rows', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
END;

DROP TRIGGER IF EXISTS observations_count_del;
CREATE TRIGGER observations_count_del
AFTER DELETE ON observations
BEGIN
  UPDATE settings SET value = CAST(MAX(0, CAST(value AS INTEGER) - 1) AS TEXT)
    WHERE key = 'obs_rows';
END;
