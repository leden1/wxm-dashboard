import type { Env } from './types';

export interface StationTime {
  /** IANA zone (e.g. `Europe/Belgrade`), or null when only a fixed offset is set. */
  timeZone: string | null;
  /** Fixed UTC offset in minutes, used when `timeZone` is null. */
  fixedOffset: number;
}

// Building an Intl formatter is relatively expensive, and the day query asks for
// the offset of every 1-minute row, so keep one formatter per zone.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(zone, f);
  }
  return f;
}

/** Returns the zone if the runtime accepts it, otherwise null. */
export function validTimeZone(zone: string | null | undefined): string | null {
  if (!zone) return null;
  try {
    formatterFor(zone);
    return zone;
  } catch {
    return null;
  }
}

/** UTC offset of `zone` at `utcMs`, in minutes (positive east of UTC). */
export function zoneOffsetMinutes(zone: string, utcMs: number): number {
  const parts = formatterFor(zone).formatToParts(new Date(utcMs));
  const get = (type: string): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value ?? '', 10);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  // formatToParts drops milliseconds, so compare against the truncated instant.
  const wholeSeconds = Math.floor(utcMs / 1000) * 1000;
  return Math.round((asUtc - wholeSeconds) / 60_000);
}

export function offsetMinutesAt(station: StationTime, utcMs: number): number {
  if (!station.timeZone) return station.fixedOffset;
  const offset = zoneOffsetMinutes(station.timeZone, utcMs);
  return Number.isFinite(offset) ? offset : station.fixedOffset;
}

export function resolveStationTime(env: Env, fixedOffset: number): StationTime {
  // Prefer the IANA zone so DST is handled; fall back to the fixed offset for
  // deployments that only configure WXM_TZ_OFFSET.
  return { timeZone: validTimeZone(env.WXM_TZ), fixedOffset };
}
