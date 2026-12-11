'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isPublicJoin,
  joinPublicCommand,
  alignmentCommand,
  treasuryCommand,
  fundCommand,
} = require('../commands/join');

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

test('joinPublicCommand surfaces Atris Alignment and DAO treasury commands', async () => {
  const lines = [];
  const code = await joinPublicCommand(['--public', 'open-lab'], {
    log: (l) => lines.push(l),
    err: () => {},
    loadCredentials: async () => ({ token: 'tok-123' }),
    apiRequestJson: async () => ({
      ok: true,
      data: {
        name: 'Open Lab',
        slug: 'open-lab',
        role: 'member',
        funding_mode: 'dao',
        alignment: {
          mission: 'Atris is the product for the universe. We are working for the universe.',
          north_star: 'Seek truth, expand horizons, explore curiosity, ascend dimensions, create utopia.',
        },
      },
    }),
  });
  assert.equal(code, 0);
  assert.ok(lines.some((l) => l.includes('Atris is the product for the universe')));
  assert.ok(lines.some((l) => l.includes('atris fund open-lab')));
});

test('alignmentCommand reads global and workspace alignment charters', async () => {
  const lines = [];
  const routes = [];
  const code = await alignmentCommand([], {
    log: (l) => lines.push(l),
    err: () => {},
    apiRequestJson: async (route) => {
      routes.push(route);
      return {
        ok: true,
        data: {
          title: 'Atris Alignment',
          mission: 'Atris is the product for the universe. We are working for the universe.',
          north_star: 'Seek truth, expand horizons, explore curiosity, ascend dimensions, create utopia.',
          pillars: ['Seek truth'],
        },
      };
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(routes, ['/business/alignment']);
  assert.ok(lines.some((l) => l.includes('Atris is the product for the universe')));
});

test('treasuryCommand displays funding mode, balance and contributors', async () => {
  const lines = [];
  const code = await treasuryCommand(['open-lab'], {
    log: (l) => lines.push(l),
    err: () => {},
    apiRequestJson: async (route) => {
      assert.equal(route, '/business/public/workspaces/open-lab/treasury');
      return {
        ok: true,
        data: {
          name: 'Open Lab',
          slug: 'open-lab',
          funding_mode: 'dao',
          balance_credits: 350,
          daily_spend_cap_credits: 500,
          min_contribution_credits: 25,
          top_contributors: [{ label: '@alice', credits: 350, share_pct: 100 }],
        },
      };
    },
  });
  assert.equal(code, 0);
  assert.ok(lines.some((l) => l.includes('Funding mode: dao')));
  assert.ok(lines.some((l) => l.includes('Balance: 350 credits')));
  assert.ok(lines.some((l) => l.includes('@alice: 350 credits')));
});

test('fundCommand pools credits with automatic or explicit request_id and rejects invalid amounts', async () => {
  const errors = [];
  const badCode = await fundCommand(['open-lab', '0'], { log: () => {}, err: (e) => errors.push(e) });
  assert.equal(badCode, 1);

  const lines = [];
  const sent = [];
  const code = await fundCommand(['open-lab', '50', '--request-id', 'req-cli-1'], {
    log: (l) => lines.push(l),
    err: () => {},
    loadCredentials: async () => ({ token: 'tok-pay' }),
    apiRequestJson: async (route, opts) => {
      sent.push({ route, method: opts.method, body: opts.body, token: opts.token });
      return {
        ok: true,
        data: {
          funded: true,
          slug: 'open-lab',
          funding_mode: 'dao',
          contributed_credits: 50,
          treasury_balance: 400,
          daily_spend_cap_credits: 500,
          request_id: 'req-cli-1',
          alignment: { mission: 'Atris is the product for the universe. We are working for the universe.' },
        },
      };
    },
  });
  assert.equal(code, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].route, '/business/public/workspaces/open-lab/fund');
  assert.equal(sent[0].method, 'POST');
  assert.deepEqual(sent[0].body, { amount_credits: 50, request_id: 'req-cli-1' });
  assert.ok(lines.some((l) => l.includes('Funded open-lab with 50 credits (dao mode)')));
  assert.ok(lines.some((l) => l.includes('Treasury balance: 400 credits')));
});
