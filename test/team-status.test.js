'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { teamCommand } = require('../commands/team');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '.atris/state/member-loops');
  const save = (file, data) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
  };
  const calls = [];
  const replies = {
    '/business/workspace-picker': [{ slug: 'lab', id: 'b', agent_id: 'a', computer_status: 'running' }],
    '/business/b/ai-computer/always-on': { enabled: true, credits_per_hour: 6 },
    '/business/b/work/tasks?state=blocked': [
      { state: 'blocked', needs_approval: true, description: 'private context' },
      { state: 'blocked', needs_approval: false },
    ],
    '/agent/a/always-on?days=1': { on: false, watch: 'private goal', today: { credits: 0 }, bill: { acted: 0 } },
  };
  async function run(...args) {
    let out = '';
    const code = await teamCommand(['status', ...args], {
      root, now: () => new Date('2026-12-11T15:00Z'), token: 'private token',
      write: s => { out += s; }, error: s => { out += s; },
      apiRequestJson: async (url, opts) => {
        calls.push([url, opts.method]);
        if (!replies[url]) throw Error('private token');
        return { ok: true, data: replies[url] };
      },
    });
    return { code, out };
  }
  return { root, dir, save, run, calls, replies };
}

test('local status reads last results and background checks without network or writes', async t => {
  const { run, calls, save, root } = fixture(t);
  assert.match((await run()).out, /no local/i);
  assert.deepEqual(fs.readdirSync(root), []);
  save('../member-loops.json', { members: {
    scout: { on: true, lastTickAt: '2026-12-11T10:00Z', lastBackgroundTickAt: '2026-12-11T14:59Z' },
    off: { on: false }, late: { on: true, intervalMinutes: 15, lastTickAt: '2026-12-11T13:00Z' },
    writer: { on: true }, builder: { on: true },
  } });
  save('scout.latest.json', { status: 'operated', finished_at: '2026-12-11T14:58Z', composed_prompt: 'private goal' });
  save('writer.latest.json', { status: 'needs_user', ask: 'Review the change' });
  save('builder.latest.json', { status: 'failed', reason: 'worktree_isolation_failed:worktree_not_owned' });
  const { code, out } = await run('--json');
  assert.equal(code, 0);
  assert.doesNotMatch(out, /private/);
  const rows = JSON.parse(out).local.members;
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.member, r.status])), { scout: 'operated', late: 'overdue', writer: 'needs_user', builder: 'failed' });
  assert.match((await run()).out, /Review the change/);
  assert.deepEqual(calls, []);
});

test('a running computer with an off agent is reported separately from approvals', async t => {
  const { run, calls } = fixture(t);
  const { code, out } = await run('--business', 'lab');
  assert.equal(code, 0);
  assert.match(out, /computer.*running/i);
  assert.match(out, /agent.*off/i);
  assert.match(out, /2 blocked.*1.*approval/i);
  assert.match(out, /6 credits/i);
  assert.doesNotMatch(out, /private/);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(([, method]) => method === 'GET'));
});

test('partial cloud results keep the other signals and never report a failed read as off', async t => {
  const { run, replies } = fixture(t);
  delete replies['/agent/a/always-on?days=1'];
  const { code, out } = await run('--business=lab', '--json');
  assert.equal(code, 1);
  assert.doesNotMatch(out, /private/);
  const report = JSON.parse(out);
  assert.equal(report.cloud.agent, null);
  assert.equal(report.cloud.blocked.count, 2);
  assert.ok(report.errors.length);
});

test('bad flags and unknown businesses never fall back to a different team', async t => {
  const { run, calls } = fixture(t);
  for (const args of [['--business'], ['--yes'], ['off'], ['--business='], ['--business','a','--business','b']]) {
    assert.equal((await run(...args)).code, 2);
  }
  assert.equal(calls.length, 0);
  assert.equal((await run('--business','other')).code, 1);
  assert.equal(calls.length, 1);
});

test('newer results supersede old holds, and a started run has its own time', async t => {
  const { run, save } = fixture(t);
  save('../member-loops.json', { members: { old: { on: true, keepWorking: { lastOutcomeAt: '2026-12-11T12:00Z', pausedReason: 'old hold' } }, live: { on: true } } });
  save('old.latest.json', { status: 'waiting', reason: 'previous_task_unfinished', finished_at: '2026-12-11T14:57Z' });
  save('live.lock.json', { started_at: '2026-12-11T14:59Z', expires_at_ms: Date.parse('2026-12-11T16:00Z') });
  const { out } = await run();
  assert.match(out, /unfinished edits/);
  assert.doesNotMatch(out, /old hold/);
  assert.match(out, /run started · 1 min ago/);
});

test('invalid local state is unavailable, not an empty roster', async t => {
  const { run, save } = fixture(t);
  save('../member-loops.json', { members: [] });
  const { code, out } = await run();
  assert.equal(code, 1);
  assert.match(out, /unavailable/);
  assert.doesNotMatch(out, /no local/);
});

test('reports an agent paused by its own daily cap independently of computer settings', async t => {
  const { run, replies } = fixture(t);
  replies['/agent/a/always-on?days=1'] = { on: true, today: { paused_by_cap: true, credits: 40, cap_credits: 40 }, bill: { acted: 2, failed: 1 } };
  const { out } = await run('--business', 'lab');
  assert.match(out, /paused at daily limit/);
  assert.match(out, /40 of 40 credits/);
  assert.match(out, /2 check-ins did work · 1 failed/);
});
