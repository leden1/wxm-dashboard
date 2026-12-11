/**
 * Metrics that are averaged per chart bucket. The ingest rollup writer and the
 * query reader both derive their column lists from this array, so the two stay
 * in sync.
 */
export const AVG_METRICS = [
  'temp',
  'feels_like',
  'dew_point',
  'humidity',
  'wind_speed',
  'wind_gust',
  'wind_avg',
  'pressure',
  'uv_index',
  'solar_irradiance',
  'cloud_cover',
] as const;
