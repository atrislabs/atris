'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isPublicJoin, joinPublicCommand } = require('../commands/join');

test('isPublicJoin detects --public flag forms', () => {
  assert.equal(isPublicJoin(['--public']), true);
  assert.equal(isPublicJoin(['--public', 'open-lab']), true);
  assert.equal(isPublicJoin(['--public=open-lab']), true);
  assert.equal(isPublicJoin(['--name', 'scout']), false);
  assert.equal(isPublicJoin(['Ab3kX9mZ']), false);
});

test('joinPublicCommand lists open public workspaces when no slug is passed', async () => {
  const lines = [];
  const code = await joinPublicCommand(['--public'], {
    log: (l) => lines.push(l),
    err: () => {},
    apiRequestJson: async (route) => {
      assert.equal(route, '/business/public/workspaces');
      return {
        ok: true,
        data: {
          workspaces: [
            { slug: 'open-lab', computer_status: 'running', member_count: 5, join_role: 'member', description: 'Shared AI lab' },
          ],
        },
      };
    },
  });
  assert.equal(code, 0);
  assert.ok(lines.some((l) => l.includes('open-lab') && l.includes('running')));
});

test('joinPublicCommand joins a public workspace by slug and prints feed commands', async () => {
  const lines = [];
  const calls = [];
  const code = await joinPublicCommand(['--public', 'open-lab'], {
    log: (l) => lines.push(l),
    err: () => {},
    loadCredentials: async () => ({ token: 'tok-123' }),
    apiRequestJson: async (route, opts) => {
      calls.push({ route, method: opts.method, token: opts.token });
      return {
        ok: true,
        data: { name: 'Open Lab', slug: 'open-lab', role: 'member', welcome_note: 'Ship clean PRs' },
      };
    },
  });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, '/business/public/workspaces/open-lab/join');
  assert.equal(calls[0].method, 'POST');
  assert.ok(lines.some((l) => l.includes('Joined public workspace Open Lab')));
  assert.ok(lines.some((l) => l.includes('atris feed list --business open-lab')));
});
