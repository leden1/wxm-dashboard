#!/usr/bin/env node
// Bundles the TypeScript tests with the esbuild already installed in worker/,
// then runs them with Node's built-in test runner. No extra dependencies.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const binary = process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild';
const esbuild = join(root, 'worker', 'node_modules', '.bin', binary);
const outfile = join(tmpdir(), `wxm-tests-${process.pid}.mjs`);

const build = spawnSync(
  esbuild,
  [
    join(root, 'test', 'all.test.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    `--outfile=${outfile}`,
    '--log-level=warning',
  ],
  { stdio: 'inherit' },
);
if (build.status !== 0) process.exit(build.status ?? 1);

const run = spawnSync(process.execPath, ['--test', outfile], { stdio: 'inherit' });
rmSync(outfile, { force: true });
process.exit(run.status ?? 1);
