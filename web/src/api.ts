export type Range = 'day' | 'week' | 'month' | 'year';

export interface SeriesPoint {
  /** True UTC instant of the bucket start. */
  ts: number;
  label: string;
  [metric: string]: number | string | null | undefined;
}

export interface SeriesResult {
  range: Range;
  bucketMinutes: number;
  /** True UTC instant at which the requested window starts. */
  periodStart: number;
  /** Offset (minutes) in effect now; fallback when `timeZone` is null. */
  tzOffset: number;
  /** IANA zone for station wall-clock labels across DST, or null. */
  timeZone: string | null;
  points: SeriesPoint[];
}

export interface RawObs {
  ts: string;
  tsEpoch: number;
  temp: number | null;
  feels_like: number | null;
  dew_point: number | null;
  humidity: number | null;
  precip_rate: number | null;
  precip_mm: number | null;
  precip_accum: number | null;
  wind_speed: number | null;
  wind_gust: number | null;
  wind_dir: number | null;
  wind_avg: number | null;
  pressure: number | null;
  uv_index: number | null;
  solar_irradiance: number | null;
  cloud_cover: number | null;
  condition: string | null;
  qod: number | null;
}

export interface LatestResult {
  latest: RawObs | null;
  /**
   * Modelled by the Worker from the newest observation's solar irradiance; null
   * at night. `latest.cloud_cover` itself is always null because the WeatherXM
   * Pro API does not report cloud cover.
   */
  cloudCoverDerived: number | null;
  firstTs: string | null;
  lastIngest: string | null;
  lastRowWritten?: string | null;
  count: number;
  tzOffset: number;
  /** IANA zone for station wall-clock labels across DST, or null. */
  timeZone: string | null;
  /** Friendly station name from config. */
  station: string | null;
  /** Broad, non-identifying location from config. */
  location: string | null;
}

export interface LiveWeather {
  /** Observation time as reported by WeatherXM (ISO 8601 with offset). */
  ts: string;
  tsEpoch: number | null;
  temp: number | null;
  feels_like: number | null;
  dew_point: number | null;
  humidity: number | null;
  wind_speed: number | null;
  wind_gust: number | null;
  wind_dir: number | null;
  pressure: number | null;
  uv_index: number | null;
  solar_irradiance: number | null;
  precip_rate: number | null;
  /** Rainfall accumulated so far today, mm. */
  rain_today: number | null;
  condition: string | null;
}

export interface LiveResult {
  ok: boolean;
  /** True when the upstream feed failed and the last cached snapshot is shown. */
  stale?: boolean;
  weather: LiveWeather | null;
}

export async function fetchSeries(range: Range): Promise<SeriesResult> {
  const res = await fetch(`/api/series?range=${range}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`series ${range}: HTTP ${res.status}`);
  return res.json();
}

export async function fetchLatest(): Promise<LatestResult> {
  const res = await fetch('/api/latest', { cache: 'no-store' });
  if (!res.ok) throw new Error(`latest: HTTP ${res.status}`);
  return res.json();
}

export async function fetchLive(): Promise<LiveResult> {
  const res = await fetch('/api/live', { cache: 'no-store' });
  if (!res.ok) throw new Error(`live: HTTP ${res.status}`);
  return res.json();
}
