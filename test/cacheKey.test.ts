import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalCacheKey } from '../worker/src/cacheKey';

test('series cache key keeps only the range parameter', () => {
  assert.equal(
    canonicalCacheKey('https://example.test/api/series?cb=123&range=year&utm=x'),
    'https://example.test/api/series?range=year',
  );
  assert.equal(
    canonicalCacheKey('https://example.test/api/series'),
    'https://example.test/api/series',
  );
});

test('cache keys for other routes drop every query parameter', () => {
  assert.equal(
    canonicalCacheKey('https://example.test/api/latest?cb=1'),
    'https://example.test/api/latest',
  );
  assert.equal(
    canonicalCacheKey('https://example.test/'),
    'https://example.test/',
  );
});
