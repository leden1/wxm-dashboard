import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapHistory, historyBackoffActive, HISTORY_RETRY_BACKOFF_MS } from '../worker/src/ingest';

test('history mapping accepts the snake_case payload used from 2026-12-06', () => {
  const row = mapHistory(
    {
      timestamp: '2026-12-11T00:00:00.000Z',
      temperature: 3.4,
      dew_point: 2.53,
      humidity: 94,
      wind_speed: 0.43,
      wind_gust: 0.51,
      wind_direction: 236,
      uv_index: 0,
      pressure: 994.44,
      solar_irradiance: 12,
      feels_like: 3.4,
      precipitation_accumulated: 2882.65,
      precipitation_rate: 3.6,
    },
    null,
    null,
  );

  assert.equal(row.ts, '2026-12-11 00:00:00');
  assert.equal(row.temp, 3.4);
  assert.equal(row.dew_point, 2.53);
  assert.equal(row.wind_dir, 236);
  assert.equal(row.wind_speed, 0.43);
  assert.equal(row.uv_index, 0);
  assert.equal(row.solar_irradiance, 12);
  assert.equal(row.precip_accum, 2882.65);
  assert.equal(row.precip_rate, 3.6);
  assert.equal(Number(row.precip_mm?.toFixed(3)), 0.06);
});

test('history mapping still accepts the older camelCase payload', () => {
  const row = mapHistory(
    {
      timestamp: '2026-12-05 12:00',
      utcOffset: 3600,
      temperature: 5,
      feelsLike: 4.2,
      dewPoint: 1.1,
      windDirection: 90,
      rainRate: 6,
      rainAccumulation: 100.5,
    },
    null,
    null,
  );

  assert.equal(row.ts, '2026-12-05 11:00:00');
  assert.equal(row.feels_like, 4.2);
  assert.equal(row.dew_point, 1.1);
  assert.equal(row.wind_dir, 90);
  assert.equal(row.precip_rate, 6);
  assert.equal(row.precip_accum, 100.5);
  assert.equal(Number(row.precip_mm?.toFixed(3)), 0.1);
});

test('history retry backoff only delays cron runs until the recorded time', () => {
  const now = Date.parse('2026-12-13T00:00:00Z');
  const later = new Date(now + HISTORY_RETRY_BACKOFF_MS).toISOString();

  assert.equal(historyBackoffActive('cron', later, now), true);
  assert.equal(historyBackoffActive('cron', later, now + HISTORY_RETRY_BACKOFF_MS), false);
  // A manual backfill must always be able to try immediately.
  assert.equal(historyBackoffActive('manual', later, now), false);
  // Missing or unparseable hints never block.
  assert.equal(historyBackoffActive('cron', null, now), false);
  assert.equal(historyBackoffActive('cron', '', now), false);
  assert.equal(historyBackoffActive('cron', 'not-a-date', now), false);
});
