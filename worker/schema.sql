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
