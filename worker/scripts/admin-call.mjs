#!/usr/bin/env node
// Calls the deployed worker's admin endpoints. Reads ADMIN_TOKEN (and optional
// WORKER_URL) from the environment, falling back to worker/.dev.vars.
//
//   node scripts/admin-call.mjs ingest
//   node scripts/admin-call.mjs backfill 7
//   npm run backfill -- 7
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const workerUrl = process.env.WORKER_URL ?? 'https://wxm-worker.wxm-worker.workers.dev';

function token() {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN;
  try {
    const vars = readFileSync(join(here, '..', '.dev.vars'), 'utf8');
    for (const raw of vars.split('\n')) {
      const line = raw.trim().replace(/^export\s+/, '');
      if (line.startsWith('#') || !line.includes('=')) continue;
      const i = line.indexOf('=');
      if (line.slice(0, i).trim() !== 'ADMIN_TOKEN') continue;
      return line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const action = process.argv[2];
if (action !== 'ingest' && action !== 'backfill') {
  console.error('usage: node scripts/admin-call.mjs <ingest|backfill> [days]');
  process.exit(2);
}
const auth = token();
if (!auth) {
  console.error('ADMIN_TOKEN is not set (env or worker/.dev.vars) - the worker answers 401 without a valid token.');
  process.exit(2);
}

const days = process.argv[3];
const url = `${workerUrl}/api/admin/${action}${action === 'backfill' && days ? `?days=${encodeURIComponent(days)}` : ''}`;
const res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${auth}` } });
const body = await res.text();
console.log(`${res.status} ${url}`);
try {
  console.log(JSON.stringify(JSON.parse(body), null, 2));
} catch {
  console.log(body);
}
process.exit(res.ok ? 0 : 1);
