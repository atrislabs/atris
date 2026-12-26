'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { wishCommand } = require('../commands/wish');
const { withReceiptVoice, RECEIPT_VOICE_CONTRACT } = require('../lib/cloud-mission');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-wish-cloud-test-'));
}

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
}

test('wish cloud enqueues the text and records the cloud receipt', async () => {
  const root = tempDir();
  const previousCwd = process.cwd();
  const calls = [];
  const stdout = [];
  try {
    process.chdir(root);
    const code = await wishCommand([
      'make cloud wishes real',
      '--cloud',
      '--lane',
      'pro',
      '--agent',
      'agent-42',
    ], {
      ts: '2026-07-11T12:00:00.000Z',
      wishId: 'wish-cloud-1',
      log: (line) => stdout.push(String(line)),
      loadCredentials: () => ({ token: 'test-token' }),
      apiRequestJson: async (pathname, options) => {
        calls.push({ pathname, options });
        return {
          ok: true,
          status: 200,
          data: { task_id: 'task-cloud-wish-1', status: 'pending', lane: 'pro' },
        };
      },
    });

    assert.equal(code, 0);
    assert.deepEqual(calls, [{
      pathname: '/atris2/missions',
      options: {
        method: 'POST',
        token: 'test-token',
        body: { text: withReceiptVoice('make cloud wishes real'), lane: 'pro', agent_id: 'agent-42' },
      },
    }]);
    assert.deepEqual(
      readJsonl(path.join(root, '.atris', 'state', 'wishes.jsonl')),
      [{
        id: 'wish-cloud-1',
        n: 1,
        ts: '2026-07-11T12:00:00.000Z',
        text: 'make cloud wishes real',
        status: 'delegated',
        dispatched_at: '2026-07-11T12:00:00.000Z',
        cloud: true,
        task_id: 'task-cloud-wish-1',
        lane: 'pro',
      }],
    );
    assert.deepEqual(stdout, [
      'i sent "make cloud wishes real" to cloud work, and we know it is queued because the cloud accepted it.',
      'task_id: task-cloud-wish-1',
      'watch: atris mission status --cloud task-cloud-wish-1 --watch',
    ]);
  } finally {
    process.chdir(previousCwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('wish cloud rejects an invalid lane before making a request or writing state', async () => {
  const root = tempDir();
  const previousCwd = process.cwd();
  const stderr = [];
  let requested = false;
  try {
    process.chdir(root);
    const code = await wishCommand(['do cloud work', '--cloud', '--lane', 'turbo'], {
      error: (line) => stderr.push(String(line)),
      loadCredentials: () => ({ token: 'unused' }),
      apiRequestJson: async () => {
        requested = true;
        return { ok: true, data: {} };
      },
    });

    assert.equal(code, 2);
    assert.equal(requested, false);
    assert.deepEqual(stderr, ['invalid --lane "turbo". expected fast, pro, or max']);
    assert.equal(fs.existsSync(path.join(root, '.atris')), false);
  } finally {
    process.chdir(previousCwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('withReceiptVoice adds the contract once and skips empty text', () => {
  const once = withReceiptVoice('do the thing');
  assert.match(once, /report back in plain sentences/);
  assert.equal(withReceiptVoice(once), once);
  assert.equal(withReceiptVoice(''), '');
  assert.ok(once.includes(RECEIPT_VOICE_CONTRACT));
});

async function cloudAsk(t, reply, api) {
  const root = tempDir();
  const previousCwd = process.cwd();
  t.after(() => {
    process.chdir(previousCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'atris'));
  fs.writeFileSync(path.join(root, 'atris', 'atris.md'), '# project\n');
  process.chdir(root);
  const calls = [];
  const deps = {
    log: () => {},
    error: () => {},
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async (pathname, options) => {
      calls.push(options.body);
      return api || { ok: true, status: 200, data: { task_id: 'task-refund', status: 'pending', lane: 'pro' } };
    },
  };
  const asked = await wishCommand([
    'refund the last three orders from the shop', '--cloud', '--lane', 'pro', '--agent', 'agent-42',
  ], deps);
  assert.equal(asked, 1);
  assert.equal(calls.length, 0, 'nothing is sent before the answer');
  await wishCommand(['answer', reply], deps);
  return { root, calls, deps, wish: () => require('../lib/wish-store').readWishes(root)[0] };
}

test('a cloud wish that spends money is sent only after a yes, to the same lane and agent', async (t) => {
  const { calls, wish } = await cloudAsk(t, 'yes');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].lane, 'pro');
  assert.equal(calls[0].agent_id, 'agent-42');
  assert.equal(wish().status, 'delegated');
  assert.equal(wish().task_id, 'task-refund');
});

test('a cloud wish answered no is closed and never sent', async (t) => {
  const { calls, wish } = await cloudAsk(t, 'no');
  assert.equal(calls.length, 0);
  assert.equal(wish().status, 'closed');
});

test('an unclear answer to a cloud wish is asked again', async (t) => {
  const { calls, wish } = await cloudAsk(t, 'which ones?');
  assert.equal(calls.length, 0);
  assert.equal(wish().status, 'needs_input');
  assert.match(wish().questions[0], /Should I go ahead/);
  assert.equal(wish().cloud, true);
});

test('a cloud wish the server refuses never falls back to this computer', async (t) => {
  const { root, calls, wish } = await cloudAsk(t, 'yes', { ok: false, status: 500, error: 'down' });
  assert.equal(calls.length, 1);
  assert.equal(require('../lib/wish-delegate').sweepWishes(root).dispatched, 0);
  assert.equal(wish().status, 'needs_input');
  assert.ok(!wish().mission_id);
});

test('cloud approval cannot forward a condition or added action into a later dispatch', async t => {
  const { calls, wish, deps } = await cloudAsk(t, 'yes if the owner agrees');
  assert.equal(calls.length, 0);
  assert.equal(wish().status, 'needs_input');
  await wishCommand(['answer', 'also publish the receipts'], deps);
  assert.equal(calls.length, 0);
  assert.deepEqual(wish().answers || [], []);
  await wishCommand(['answer', 'yes please'], deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent_id, 'agent-42');
  assert.doesNotMatch(JSON.stringify(calls[0]), /owner agrees|publish the receipts/);
});

test('a cloud approval goes to the selected wish even when another agent asks later', async t => {
  const { calls, wish, deps, root } = await cloudAsk(t, 'which ones?');
  const original = wish().id;
  await wishCommand(['delete all customer records from production', '--cloud', '--agent', 'agent-99'], deps);
  assert.equal(await wishCommand(['answer', 'yes'], deps), 2);
  assert.equal(calls.length, 0);
  await wishCommand(['answer', original, 'yes'], deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent_id, 'agent-42');
  assert.equal(require('../lib/wish-store').readWishes(root)[1].status, 'needs_input');
});
