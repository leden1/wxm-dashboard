import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalRedirect } from '../worker/src/index';
import type { Env } from '../worker/src/types';

const env = { WXM_CANONICAL_HOST: '396004.xyz' } as unknown as Env;

test('canonical host is served directly', () => {
  assert.equal(canonicalRedirect(new URL('https://396004.xyz/api/latest'), env), null);
});

test('www host redirects to the apex with path and query intact', () => {
  const res = canonicalRedirect(new URL('https://www.396004.xyz/charts?range=week'), env);
  assert.ok(res);
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), 'https://396004.xyz/charts?range=week');
});

test('workers.dev host redirects to the custom domain', () => {
  const res = canonicalRedirect(new URL('https://wxm-worker.wxm-worker.workers.dev/api/health'), env);
  assert.ok(res);
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), 'https://396004.xyz/api/health');
});

test('unrelated hosts and an unset canonical host are left alone', () => {
  assert.equal(canonicalRedirect(new URL('https://example.test/'), env), null);
  assert.equal(
    canonicalRedirect(new URL('https://www.396004.xyz/'), {} as unknown as Env),
    null,
  );
});
