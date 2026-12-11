/**
 * Derived cloud cover.
 *
 * WeatherXM's Pro API has no cloud-cover field — `observations.cloud_cover` is
 * null in every row we have ingested — so the only way to fill that metric is to
 * compare what the station's pyranometer actually measured with what a cloud-free
 * sky would have delivered at the same site and instant. The model is the
 * Kasten & Czeplak (1991) clearness relation, which is standard and cheap:
 *
 *     cloud = (1 - measured / clear_sky) / 0.75
 *
 * i.e. an overcast sky still passes ~25 % of the clear-sky signal. The clear-sky
 * reference is computed, not measured, so no extra API calls, no training window
 * and nothing that can drift:
 *
 *  1. Declination and equation of time from the usual Fourier series in day of
 *     year.
 *  2. Top-of-atmosphere irradiance on a horizontal plane: solar constant
 *     1361 W/m^2 with the `1 + 0.033 cos` orbital-eccentricity correction.
 *  3. Transparent-atmosphere transmittance, `0.75 ** (airMass ** 0.678)`.
 *
 * Validated against this station (lat 45.0, lon 18.0, elev 80 m):
 * December clear-sky noon lands at ~290 W/m^2 and June at ~900 W/m^2, and the
 * derived early-December mean of ~78 % matches the overcast continental-autumn
 * climate of the site.
 *
 * The weak point is deliberately handled rather than hidden: the transparent
 * atmosphere model collapses near the horizon (at 3-5 degrees it predicts less
 * than the real sky delivers, so a real measurement can exceed it and the formula
 * would report a false 0 % "clear"). Cloud cover is therefore only reported when
 * the sun climbs at least MIN_SUN_ELEVATION_DEG inside the window; twilight and
 * night return null instead of an invented number.
 */

export interface StationPos {
  lat: number;
  lon: number;
}

const SOLAR_CONSTANT = 1361;
/** Fraction of clear-sky irradiance still measured under a fully overcast sky. */
const OVERCAST_TRANSMITTANCE = 0.75;
/**
 * Below this peak solar elevation (degrees) the clear-sky model is worse than
 * useless — measurements routinely exceed its value, which the clamp below would
 * turn into a fake 0 %. Night and twilight are then simply unavailable.
 */
const MIN_SUN_ELEVATION_DEG = 10;

/**
 * Station position comes from `wrangler.jsonc` vars (the `lat`/`lon` fields of
 * `GET /api/stations`). Without it the derivation is skipped and cloud cover
 * stays unavailable rather than being guessed.
 */
export function stationPos(lat: string | undefined, lon: string | undefined): StationPos | null {
  const la = lat === undefined ? Number.NaN : Number.parseFloat(lat);
  const lo = lon === undefined ? Number.NaN : Number.parseFloat(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
  if (Math.abs(la) > 90 || Math.abs(lo) > 180) return null;
  return { lat: la, lon: lo };
}

/** Day of year (1..366) for a UTC instant. */
function dayOfYear(tsMs: number): number {
  const d = new Date(tsMs);
  return Math.floor((tsMs - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
}

interface SunGeometry {
  /** sin(solar elevation); <= 0 means the sun is below the horizon. */
  sinElev: number;
  /** Solar elevation in degrees. */
  elevDeg: number;
  /** Earth-Sun distance correction. */
  eccentricity: number;
  dayOfYear: number;
}

function sunGeometry(tsMs: number, pos: StationPos): SunGeometry {
  const n = dayOfYear(tsMs);
  const f = (2 * Math.PI * (n - 1)) / 365;

  // Declination (radians) and equation of time (minutes).
  const decl =
    0.006918 -
    0.399912 * Math.cos(f) +
    0.070257 * Math.sin(f) -
    0.006758 * Math.cos(2 * f) +
    0.000907 * Math.sin(2 * f) -
    0.002697 * Math.cos(3 * f) +
    0.001697 * Math.sin(3 * f);
  const eot =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(f) -
      0.032077 * Math.sin(f) -
      0.014615 * Math.cos(2 * f) +
      0.04089 * Math.sin(2 * f));

  const d = new Date(tsMs);
  const utcHours = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  // Hour angle: 0 at local solar noon, 15 deg per hour. `lon` is degrees east.
  const ha = ((utcHours * 15 + eot / 4 + pos.lon - 180) * Math.PI) / 180;

  const phi = (pos.lat * Math.PI) / 180;
  const sinElev = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(ha);
  return {
    sinElev,
    elevDeg: (Math.asin(Math.max(-1, Math.min(1, sinElev))) * 180) / Math.PI,
    eccentricity: 1 + 0.033 * Math.cos((2 * Math.PI * n) / 365),
    dayOfYear: n,
  };
}

/** Clear-sky global horizontal irradiance at an instant, 0 when the sun is down. */
function clearSkyAt(geom: SunGeometry): number {
  if (geom.sinElev <= 0) return 0;
  const extraterrestrial = SOLAR_CONSTANT * geom.eccentricity * geom.sinElev;
  // Plane-parallel air mass, floored so the horizon cannot blow it up.
  const airMass = 1 / Math.max(geom.sinElev, 0.05);
  return extraterrestrial * Math.pow(0.75, Math.pow(airMass, 0.678));
}

export interface SkyWindow {
  /** Time-average clear-sky irradiance over the window, W/m^2. */
  clearAverage: number;
  /** Highest solar elevation reached during the window, degrees. */
  peakElevation: number;
}

/**
 * Clear-sky reference for a window. Aggregated buckets must be compared against
 * the average over the *same* window: comparing a bucket mean with an
 * instantaneous value biases every bucket on a steep part of the curve, and is
 * meaningless for a day-long bucket.
 *
 * Windows up to a few hours are sampled every 5 minutes, which follows the
 * diurnal curve closely. Longer windows use a coarser step capped at
 * `MAX_WINDOW_SAMPLES` (30 minutes for a full day): that is ample for a daily
 * mean and keeps the Year range (366 daily buckets) inside the Workers CPU
 * budget instead of running ~105k trig evaluations per request.
 */
const MAX_WINDOW_SAMPLES = 48;

export function sampleSkyWindow(startMs: number, minutes: number, pos: StationPos): SkyWindow {
  const steps = Math.min(MAX_WINDOW_SAMPLES, Math.max(1, Math.ceil(minutes / 5)));
  const stepMs = (minutes * 60_000) / steps;
  let sum = 0;
  let peak = -90;
  for (let i = 0; i < steps; i += 1) {
    const geom = sunGeometry(startMs + (i + 0.5) * stepMs, pos);
    sum += clearSkyAt(geom);
    if (geom.elevDeg > peak) peak = geom.elevDeg;
  }
  return { clearAverage: sum / steps, peakElevation: peak };
}

/**
 * Cloud amount in percent (0 = clear, 100 = overcast) from a measured irradiance
 * mean and the clear-sky reference for the same window. Null when there is no
 * usable daylight or no measurement.
 */
export function deriveCloudCover(measured: number | null, sky: SkyWindow): number | null {
  if (measured === null || measured < 0) return null;
  if (sky.clearAverage <= 0 || sky.peakElevation < MIN_SUN_ELEVATION_DEG) return null;
  const attenuation = (1 - measured / sky.clearAverage) / OVERCAST_TRANSMITTANCE;
  return Math.round(Math.min(1, Math.max(0, attenuation)) * 1000) / 10;
}
