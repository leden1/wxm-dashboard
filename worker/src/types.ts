export interface Env {
  DB: D1Database;
  /** Static assets binding (typed structurally: workers-types has no name for it). */
  ASSETS: { fetch(request: Request): Promise<Response> };
  WXM_API_KEY: string;
  /** Pro API deviceId (UUID v1) of the station — from GET /api/stations. */
  WXM_STATION_ID: string;
  /** Friendly name, used only for display and logs. */
  WXM_STATION_NAME?: string;
  /** Broad location for display (e.g. a country or region), never an address. */
  WXM_STATION_LOCATION?: string;
  /** Station offset from UTC in minutes, for local-midnight bucketing. */
  WXM_TZ_OFFSET?: string;
  /**
   * IANA timezone for the station (e.g. `Europe/Belgrade`). When set, bucket
   * boundaries and labels follow local time across DST; `WXM_TZ_OFFSET` is only
   * the fallback.
   */
  WXM_TZ?: string;
  /**
   * Station lat/lon as text, needed to model clear-sky irradiance for the
   * derived cloud cover. Values from `GET /api/stations` (`lat`, `lon`).
   */
  WXM_STATION_LAT?: string;
  WXM_STATION_LON?: string;
  /** Override for tests/mocks. */
  WXM_API_BASE?: string;
  /** Secret bearer token for /api/admin/*. */
  ADMIN_TOKEN?: string;
  /**
   * Public hostname the site is served from. Requests that arrive on the
   * `workers.dev` hostname or on `www.<host>` are permanently redirected here.
   */
  WXM_CANONICAL_HOST?: string;
  /**
   * H3 cell index of the station's public WeatherXM explorer cell. Used only
   * for the on-demand `/api/live` snapshot; keep it a secret so the repository
   * has no location hint beyond the country.
   */
  WXM_CELL_INDEX?: string;
}

/** Must match `schema.sql` exactly — the INSERT list is derived from it. */
export interface ObsRow {
  ts: string;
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
  created_at?: string;
}
