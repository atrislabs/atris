'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MEASURE = path.join(__dirname, '..', 'atris', 'skills', 'extract-taste', 'measure.mjs');
const CHROME_PATH_MODULE = path.join(__dirname, '..', 'atris', 'skills', 'extract-taste', 'chrome-path.mjs');

function writeExecutable(file, mode = 0o755) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode });
}

function readChrome(env) {
  const script = [
    'import { pathToFileURL } from "node:url";',
    'const chromePaths = await import(pathToFileURL(process.env.CHROME_PATH_MODULE).href);',
    'console.log(JSON.stringify({ path: chromePaths.chromeOnPath(), chrome: chromePaths.pickChrome([process.env.CHROME_PATH], []) }));',
  ].join('\n');
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    env: { ...process.env, ...env, CHROME_PATH_MODULE },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('the taste measure chrome picker uses an executable chrome on PATH', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-chrome-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directoryDir = path.join(root, 'directory-bin');
  const plainDir = path.join(root, 'plain-bin');
  const pathDir = path.join(root, 'path-bin');
  const envDir = path.join(root, 'env-bin');
  fs.mkdirSync(path.join(directoryDir, 'google-chrome'), { recursive: true });
  writeExecutable(path.join(plainDir, 'google-chrome'), 0o644);
  const pathChrome = path.join(pathDir, 'chromium');
  const envChrome = path.join(envDir, 'google-chrome');
  writeExecutable(pathChrome);
  writeExecutable(envChrome);
  const env = { PATH: [directoryDir, plainDir, pathDir].join(path.delimiter), CHROME_PATH: envChrome };
  const read = (overrides = {}) => readChrome({ ...env, ...overrides });

  assert.deepEqual(read(), { path: pathChrome, chrome: envChrome });
  assert.deepEqual(read({ CHROME_PATH: path.join(root, 'missing-chrome') }), { path: pathChrome, chrome: pathChrome });
  assert.deepEqual(read({ PATH: [directoryDir, plainDir].join(path.delimiter), CHROME_PATH: '' }), { path: null, chrome: null });
});

test('the taste measure still prints its usage when run directly', () => {
  const run = spawnSync(process.execPath, [MEASURE], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^node measure\.mjs site <url> <dir>/);
});
