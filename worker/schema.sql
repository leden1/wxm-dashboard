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

-- ---------------------------------------------------------------------------
-- Hourly rollups
--
-- `/api/series?range=week|month|year` used to aggregate the raw 1-minute rows
-- on every cache miss (up to ~525k rows for a year). These rollups are written
-- by runIngest after rows land and hold, per UTC hour: row count, SUM + non-null
-- COUNT for each averaged metric (so hours can be recombined into day buckets
-- with the correct weight), wind sin/cos sums (vector mean), and precipitation
-- sums/maxima. UTC-hour granularity is exact for whole-hour UTC offsets; the
-- query falls back to raw rows for offsets that are not a whole hour.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hourly_rollups (
  hour TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  temp_sum REAL, temp_n INTEGER,
  feels_like_sum REAL, feels_like_n INTEGER,
  dew_point_sum REAL, dew_point_n INTEGER,
  humidity_sum REAL, humidity_n INTEGER,
  wind_speed_sum REAL, wind_speed_n INTEGER,
  wind_gust_sum REAL, wind_gust_n INTEGER,
  wind_avg_sum REAL, wind_avg_n INTEGER,
  pressure_sum REAL, pressure_n INTEGER,
  uv_index_sum REAL, uv_index_n INTEGER,
  solar_irradiance_sum REAL, solar_irradiance_n INTEGER,
  cloud_cover_sum REAL, cloud_cover_n INTEGER,
  wind_sin_sum REAL,
  wind_cos_sum REAL,
  precip_mm_sum REAL,
  precip_rate_sum REAL,
  precip_rate_n INTEGER,
  precip_rate_max REAL,
  precip_accum_max REAL
);

-- Seed from existing rows once (on the first apply after this table was added).
-- Subsequent applies are a no-op because the table is no longer empty; runIngest
-- keeps it current from then on.
INSERT INTO hourly_rollups (
  hour, n,
  temp_sum, temp_n,
  feels_like_sum, feels_like_n,
  dew_point_sum, dew_point_n,
  humidity_sum, humidity_n,
  wind_speed_sum, wind_speed_n,
  wind_gust_sum, wind_gust_n,
  wind_avg_sum, wind_avg_n,
  pressure_sum, pressure_n,
  uv_index_sum, uv_index_n,
  solar_irradiance_sum, solar_irradiance_n,
  cloud_cover_sum, cloud_cover_n,
  wind_sin_sum, wind_cos_sum,
  precip_mm_sum, precip_rate_sum, precip_rate_n, precip_rate_max, precip_accum_max
)
SELECT
  strftime('%Y-%m-%d %H:00:00', ts), COUNT(*),
  SUM(temp), COUNT(temp),
  SUM(feels_like), COUNT(feels_like),
  SUM(dew_point), COUNT(dew_point),
  SUM(humidity), COUNT(humidity),
  SUM(wind_speed), COUNT(wind_speed),
  SUM(wind_gust), COUNT(wind_gust),
  SUM(wind_avg), COUNT(wind_avg),
  SUM(pressure), COUNT(pressure),
  SUM(uv_index), COUNT(uv_index),
  SUM(solar_irradiance), COUNT(solar_irradiance),
  SUM(cloud_cover), COUNT(cloud_cover),
  SUM(sin(radians(wind_dir))), SUM(cos(radians(wind_dir))),
  SUM(precip_mm), SUM(precip_rate), COUNT(precip_rate), MAX(precip_rate), MAX(precip_accum)
FROM observations
WHERE NOT EXISTS (SELECT 1 FROM hourly_rollups)
GROUP BY strftime('%Y-%m-%d %H:00:00', ts);
