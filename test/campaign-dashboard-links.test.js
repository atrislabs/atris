'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');

const cli = path.resolve(__dirname, '..', 'bin', 'atris.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-campaign-link-'));
const id = 'cmp-check-links';
const route = '/dashboard/campaigns/' + id;
const app = 'http://localhost:3456';

function run(args, host = app) {
  const result = spawnSync(process.execPath, [cli, 'campaign', ...args, '--as', 'cli-campaign'], {
    cwd: home,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env, HOME: home, ATRIS_SKIP_UPDATE_CHECK: '1', ATRIS_APP_URL: host,
      ATRIS_CAMPAIGN_DB: path.join(home, 'test.db'),
    },
  });
  if (result.error) throw result.error;
  return result;
}

before(() => {
  const started = run(['start', 'Check campaign links', '--id', id, '--judge', 'exit 1', '--json']);
  assert.equal(started.status, 0, started.stderr || started.stdout);
});
after(() => fs.rmSync(home, { recursive: true, force: true }));

test('show by ID stays local and keeps the campaign view and next action', () => {
  const result = run(['show', id, '--json']);
  assert.equal(result.status, 0);
  const body = JSON.parse(result.stdout);
  assert.equal(body.campaign.id, id);
  assert.equal(body.next.action, 'propose');
});

test('a full link on the configured host shows exactly the same local view as an ID', () => {
  const shown = run(['show', app + route + '/?view=progress#judge', '--json'], app + '/');
  assert.equal(shown.status, 0, shown.stderr || shown.stdout);
  assert.deepEqual(JSON.parse(shown.stdout), JSON.parse(run(['show', id, '--json']).stdout));
});

test('a relative campaign link accepts a single encoded ID in plain output', () => {
  const shown = run(['show', '/dashboard/campaigns/cmp-check%2Dlinks?view=work#next']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, run(['show', id]).stdout);
});

test('a valid link to an absent local campaign reports just its ID', () => {
  const missing = run(['show', 'https://atris.ai/dashboard/campaigns/cmp-missing?key=private', '--json'], '');
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).error, 'no campaign cmp-missing. See them all with: atris campaign');
});

test('unrelated links and malformed detail paths are rejected without echoing the URL', () => {
  for (const link of [
    'https://elsewhere.test' + route,
    '/dashboard/settings',
    route + '/events',
    route + '%2Fother',
    route + '%',
    '/dashboard/other/../campaigns/' + id,
  ]) {
    const shown = run(['show', link + '?key=private', '--json']);
    assert.equal(shown.status, 2, link);
    assert.match(JSON.parse(shown.stdout).error, /dashboard link/);
    assert.doesNotMatch(shown.stdout + shown.stderr, /private/);
  }
});

test('a link never selects a campaign for a write', () => {
  const before = JSON.parse(run(['show', id, '--json']).stdout);
  assert.notEqual(run(['pause', route, '--json']).status, 0);
  assert.deepEqual(JSON.parse(run(['show', id, '--json']).stdout), before);
});
