import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getSeries } from '../worker/src/queries';

function utc(iso: string): number {
  return Date.parse(`${iso}Z`);
}

/**
 * Minimal D1 stub for the two raw queries `range=day` runs. It records binds and
 * answers settings lookups, the accumulator baseline and raw observations.
 */
function fakeEnv(rows: Record<string, unknown>[]) {
  const queries: { sql: string; args: unknown[] }[] = [];
  const DB = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...next: unknown[]) {
          args = next;
          return stmt;
        },
        async first() {
          queries.push({ sql, args });
          if (sql.includes("FROM settings WHERE key = 'tz_offset'")) return null;
          if (sql.includes('FROM observations WHERE ts <')) {
            const cutoff = String(args[0]);
            const eligible = rows
              .filter((r) => String(r.ts) < cutoff && r.precip_accum !== null && r.precip_accum !== undefined)
              .sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
            return eligible[0] ?? null;
          }
          throw new Error(`unexpected first(): ${sql}`);
        },
        async all() {
          queries.push({ sql, args });
          if (sql.includes('FROM observations WHERE ts >=')) {
            const cutoff = String(args[0]);
            return {
              results: rows
                .filter((r) => String(r.ts) >= cutoff)
                .sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
                .map((r) => ({ ...r })),
            };
          }
          throw new Error(`unexpected all(): ${sql}`);
        },
      };
      return stmt;
    },
  };
  return {
    env: { DB, WXM_TZ: 'Europe/Zagreb', WXM_TZ_OFFSET: '60' } as never,
    queries,
  };
}

test('range=day starts at station-local midnight, not 24 hours ago', async () => {
  const originalNow = Date.now;
  // 19:56 local on 2026-12-16 (CET, UTC+1); local midnight is 23:00Z Dec 15.
  Date.now = () => utc('2026-12-16T18:56:00');
  try {
    const rows = [
      // Local 2026-12-15 23:59 (trailing-24h would include it; Today must not).
      { ts: '2026-12-15 22:59:00', temp: 1, precip_accum: 10 },
      // Local 2026-12-16 00:00-00:59 archive slice.
      { ts: '2026-12-15 23:00:00', temp: 2, precip_accum: 10 },
      { ts: '2026-12-15 23:59:00', temp: 3, precip_accum: 10.4 },
      // Local 01:00 hourly /latest row.
      { ts: '2026-12-16 00:00:00', temp: 4, precip_accum: 10.4 },
      // Local 19:00 hourly /latest row.
      { ts: '2026-12-16 18:00:00', temp: 5, precip_accum: 11 },
    ];
    const { env, queries } = fakeEnv(rows);
    const series = await getSeries(env, 'day');

    assert.equal(series.periodStart, utc('2026-12-15T23:00:00'));
    assert.deepEqual(
      series.points.map((p) => p.label),
      ['12-16 00:00', '12-16 01:00', '12-16 19:00'],
    );
    assert.ok(series.points.every((p) => p.ts >= utc('2026-12-15T23:00:00')));
    assert.equal(series.points[0].precip_mm, 0.4);

    const obsQuery = queries.find((q) => q.sql.includes('FROM observations WHERE ts >='));
    assert.equal(obsQuery?.args[0], '2026-12-15 23:00:00');
    const baselineQuery = queries.find((q) => q.sql.includes('FROM observations WHERE ts <'));
    assert.equal(baselineQuery?.args[0], '2026-12-15 23:00:00');
  } finally {
    Date.now = originalNow;
  }
});

test('range=day excludes the previous local day at the midnight boundary', async () => {
  const originalNow = Date.now;
  // 00:10 local on 2026-12-17 (23:10Z Dec 16); no rows after local midnight.
  Date.now = () => utc('2026-12-16T23:10:00');
  try {
    const rows = [
      { ts: '2026-12-16 18:00:00', temp: 5, precip_accum: 11 },
      { ts: '2026-12-16 23:00:00', temp: 4, precip_accum: 11.2 },
      { ts: '2026-12-16 22:59:00', temp: 4, precip_accum: 11.1 },
    ];
    const { env } = fakeEnv(rows);
    const series = await getSeries(env, 'day');

    assert.equal(series.periodStart, utc('2026-12-16T23:00:00'));
    // 23:00Z is local 00:00 on Dec 17, so it belongs to today.
    assert.deepEqual(series.points.map((p) => p.label), ['12-17 00:00']);
  } finally {
    Date.now = originalNow;
  }
});
