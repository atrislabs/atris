'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { businessDashboardUrl, accountSettingsUrl, modelSettingsUrl, businessFromDashboard } = require('../lib/dashboard-links');

test('dashboard links follow the configured app and encode one project segment', (t) => {
  const original = process.env.ATRIS_APP_URL;
  t.after(() => {
    if (original === undefined) delete process.env.ATRIS_APP_URL;
    else process.env.ATRIS_APP_URL = original;
  });
  delete process.env.ATRIS_APP_URL;
  assert.equal(businessDashboardUrl('biz-42'), 'https://atris.ai/dashboard/biz-42');
  assert.equal(accountSettingsUrl(), 'https://atris.ai/dashboard/settings');
  assert.equal(modelSettingsUrl(), 'https://atris.ai/dashboard/settings?focus=models');
  process.env.ATRIS_APP_URL = 'http://localhost:3456/';
  assert.equal(businessDashboardUrl('a/b + c'), 'http://localhost:3456/dashboard/a%2Fb%20%2B%20c');
  assert.equal(accountSettingsUrl(), 'http://localhost:3456/dashboard/settings');
  assert.equal(modelSettingsUrl('a/b + c'), 'http://localhost:3456/dashboard/settings?focus=models&computer=a%2Fb%20%2B%20c');
  assert.equal(businessDashboardUrl(null), 'http://localhost:3456/dashboard');
});

test('the CLI routes connect help and quickstart to the same personal settings page', () => {
  const { execFileSync } = require('node:child_process');
  const cli = require.resolve('../bin/atris.js');
  for (const args of [['connect', '--help'], ['quickstart']]) {
    const output = execFileSync(process.execPath, [cli, 'business', ...args], {
      encoding: 'utf8',
      env: { ...process.env, ATRIS_APP_URL: 'http://app.local/', ATRIS_SKIP_UPDATE_CHECK: '1' },
    });
    assert.match(output, /http:\/\/app\.local\/dashboard\/settings/);
    assert.doesNotMatch(output, /business connect github/);
    if (args[0] === 'connect') assert.match(output, /usage: atris business connect/);
  }
});

test('dashboard selectors keep the business and discard member, view and query', () => {
  assert.equal(businessFromDashboard(businessDashboardUrl('biz-42')), 'biz-42');
  assert.equal(businessFromDashboard('/dashboard/preview-lab/maya?view=element#work'), 'preview-lab');
  assert.equal(businessFromDashboard('/dashboard/a%20b/scout'), 'a b');
  assert.equal(businessFromDashboard('/dashboard/code/acme'), 'acme');
  assert.equal(businessFromDashboard('/dashboard/gm/acme'), 'acme');
  assert.equal(businessFromDashboard('/dashboard/99/scout'), '99');
  for (const link of ['/dashboard', '/dashboard/99', '/dashboard/%73ettings', '/dashboard/apps/shop',
    '/dashboard/nexus/1234', '/dashboard/personal', '/dashboard/acme/scout/more', '/dashboard/bad%']) {
    assert.equal(businessFromDashboard(link), null, link);
  }
});
