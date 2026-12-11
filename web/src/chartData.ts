import type { SeriesPoint } from './api';

export const MINUTE_MS = 60_000;

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Axis values are station wall-clock time encoded as UTC (see `stationX`).
 * Combined with ECharts' `useUTC`, the UTC getters below produce station-local
 * labels without depending on the viewer's own timezone.
 */
export function fmtAxis(value: number, bucketMinutes: number): string {
  const d = new Date(value);
  const md = `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  if (bucketMinutes >= 1440) return md;
  if (bucketMinutes >= 60) return `${md} ${hm}`;
  return hm;
}

/**
 * `p.ts` is the true UTC instant of the bucket; adding the station offset gives
 * its wall-clock time encoded as UTC, which `useUTC` then renders verbatim. This
 * also keeps ticks on local hour/day boundaries.
 */
export function stationX(p: SeriesPoint, tzOffset: number): number {
  return p.ts + tzOffset * MINUTE_MS;
}

/**
 * Build ECharts `[x, value]` pairs for one series. A missing bucket would
 * otherwise be joined by a straight line, hiding an outage, so an explicit null
 * is inserted a step after the previous point to break the line at the gap.
 */
export function seriesData(
  points: SeriesPoint[],
  key: string,
  bucketMinutes: number,
  tzOffset: number,
): [number, number | null][] {
  const step = bucketMinutes * MINUTE_MS;
  const data: [number, number | null][] = [];
  let prevX: number | null = null;
  for (const p of points) {
    const x = stationX(p, tzOffset);
    if (prevX !== null && x - prevX > step * 1.5) data.push([prevX + step, null]);
    const v = p[key];
    data.push([x, typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : null]);
    prevX = x;
  }
  return data;
}
