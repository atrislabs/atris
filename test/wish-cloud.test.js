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
        cloud_scope: {},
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

test('answer and grant cannot dispatch or decline the same wish while cloud acceptance is pending', async t => {
  const { deps, wish, calls } = await cloudAsk(t, 'which ones?');
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const first = wishCommand(['answer', '#1', 'yes'], {
    ...deps, apiRequestJson: async () => pending,
  });
  try {
    assert.equal(await wishCommand(['grant', '1', 'yes'], deps), 2);
    assert.equal(await wishCommand(['answer', '#1', 'no'], deps), 2);
    assert.equal(calls.length, 0);
    assert.equal(wish().status, 'needs_input');
  } finally {
    finish({ ok: true, status: 200, data: { task_id: 'first', status: 'pending', lane: 'pro' } });
    assert.equal(await first, 0);
  }
  assert.equal(wish().task_id, 'first');
  assert.deepEqual(wish().answers.filter(a => a === 'yes'), ['yes']);
});

test('a pending cloud answer leaves other wishes free and releases its claim on refusal', async t => {
  const { deps, wish, calls } = await cloudAsk(t, 'which ones?');
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const first = wishCommand(['grant', '1', 'yes'], {
    ...deps, apiRequestJson: async () => pending,
  });
  try {
    await wishCommand(['delete all customer records from production', '--cloud', '--agent', 'agent-99'], deps);
    assert.equal(await wishCommand(['answer', '#2', 'yes'], deps), 0);
    assert.equal(calls[0].agent_id, 'agent-99');
    assert.equal(await wishCommand(['answer', '#1', 'yes'], deps), 2);
  } finally {
    finish({ ok: false, status: 503, error: 'down' });
    assert.equal(await first, 1);
  }
  assert.equal(wish().status, 'needs_input');
  assert.equal(await wishCommand(['answer', '#1', 'no'], deps), 0);
  assert.equal(wish().status, 'closed');
  assert.equal(calls.length, 1);
});

test('a sweep leaves an answered wish alone while a grant is writing its receipt', async t => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = require('../lib/wish-store');
  const { grantWish, sweepWishes } = require('../lib/wish-delegate');
  store.appendWishRecord(root, {
    id: 'wish-refund', n: 1, ts: new Date().toISOString(), status: 'needs_input',
    text: 'refund the last three orders from the shop, customers complained about the cracked mugs',
    questions: [require('../lib/wish-confirm').confirmQuestion('refund the last three orders from the shop')],
  });
  let complete;
  const pending = new Promise(resolve => { complete = resolve; });
  const response = grantWish(['grant', '1', 'yes'], root, { cloudDispatch: () => pending });
  try {
    const snapshot = store.readWishEvents(root);
    const sweep = sweepWishes(root, { dbPath: path.join(root, 'tasks.db') });
    assert.equal(sweep.scanned, 1);
    assert.deepEqual(sweep.results, []);
    assert.deepEqual(store.readWishEvents(root), snapshot);
  } finally {
    complete(1);
    await response;
  }
});

test('a refused cloud grant on a local wish cannot turn into a local dispatch on the next sweep', async t => {
  const root = tempDir();
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); });
  process.chdir(root);
  fs.mkdirSync('atris');
  fs.writeFileSync('atris/atris.md', '# project\n');
  const store = require('../lib/wish-store');
  const text = 'refund the last three orders from the shop, customers complained about the cracked mugs';
  store.appendWishRecord(root, {
    id: 'wish-local', n: 1, text, ts: new Date().toISOString(), status: 'needs_input',
    questions: [require('../lib/wish-confirm').confirmQuestion(text)],
  });
  let requests = 0;
  const code = await wishCommand(['grant','1','yes','--cloud','--agent','agent-42'], {
    loadCredentials: () => ({ token: 'test-token' }), error: () => {},
    apiRequestJson: async () => { requests++; return { ok: false, status: 503, error: 'offline' }; },
  });
  assert.equal(code, 1);
  assert.equal(requests, 1);
  const [row] = store.readWishes(root);
  assert.equal(row.cloud, true);
  assert.equal(row.agent_id, 'agent-42');
  assert.equal(row.status, 'needs_input');
  assert.equal(require('../lib/wish-delegate').sweepWishes(root, { dbPath: path.join(root, 'tasks.db') }).scanned, 0);
});

test('a lost cloud receipt retries the same approved wish without creating a second mission', async t => {
  const { deps, wish } = await cloudAsk(t, 'which ones?');
  const tasks = new Map();
  const requests = [];
  deps.apiRequestJson = async (_, { body }) => {
    requests.push(body);
    const key = body.idempotency_key || 'unkeyed-' + requests.length;
    const created = !tasks.has(key);
    if (created) tasks.set(key, 'task-' + tasks.size);
    if (requests.length === 1) throw Error('receipt lost after acceptance');
    return { ok: true, data: { task_id: tasks.get(key), status: 'pending', lane: 'pro', created } };
  };
  assert.equal(await wishCommand(['answer','#1','yes'], deps), 1);
  assert.equal(wish().status, 'needs_input');
  assert.equal(await wishCommand(['answer','#1','go ahead'], deps), 0);
  assert.equal(tasks.size, 1);
  assert.equal(wish().task_id, 'task-0');
  assert.equal(requests[0].idempotency_key, requests[1].idempotency_key);
  assert.match(requests[0].idempotency_key, /^wish-[a-f0-9]{64}$/);
  assert.equal(await wishCommand(['refund the last three orders from the shop', '--cloud', '--lane', 'pro', '--agent', 'agent-42'], deps), 1);
  assert.equal(await wishCommand(['answer','#2','yes'], deps), 0);
  assert.notEqual(requests[0].idempotency_key, requests[2].idempotency_key);
  assert.equal(tasks.size, 2);
});

test('grant --cloud retains the original agent and lane after a lost receipt', async t => {
  const { calls, deps, wish } = await cloudAsk(t, 'yes', { ok: false, status: 504 });
  assert.equal(wish().status, 'needs_input');
  assert.equal(await wishCommand(['grant', '1', 'yes', '--cloud'], deps), 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].agent_id, 'agent-42');
  assert.equal(calls[1].lane, 'pro');
  assert.equal(calls[1].idempotency_key, calls[0].idempotency_key);
});

test('grant cannot redirect an existing cloud approval or record a conflicting yes', async t => {
  const { calls, deps, wish } = await cloudAsk(t, 'maybe');
  const before = wish();
  for (const flag of ['--agent=agent-99', '--lane=max']) {
    assert.equal(await wishCommand(['grant', '1', 'yes', '--cloud', flag], deps), 2);
    assert.deepEqual(wish(), before);
    assert.equal(calls.length, 0);
  }
  assert.equal(await wishCommand(['grant', '1', 'yes', '--cloud', '--agent=agent-42', '--lane=pro'], deps), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent_id, 'agent-42');
});

function cloudProject(t) {
  const root = tempDir();
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); });
  process.chdir(root);
  fs.mkdirSync('atris');
  fs.writeFileSync('atris/atris.md', '# project\n');
  fs.mkdirSync('.atris');
  const file = path.join(root, '.atris', 'business.json');
  const bind = (business_id, workspace_id = 'shop') =>
    fs.writeFileSync(file, JSON.stringify({ business_id, workspace_id }));
  const calls = [];
  const deps = {
    log() {}, error() {}, loadCredentials: () => ({ token: 'fixture' }),
    apiRequestJson: async (route, { body }) => {
      if (route === '/agents') return { ok: true, data: { agents: [
        { id: 'wrong', team: { id: 'cafe' } }, { id: 'baker', team: { id: 'bakery' } },
      ], count: 2 } };
      assert.equal(route, '/atris2/missions');
      calls.push(body);
      return { ok: true, data: { task_id: 'cloud-job', status: 'pending' } };
    },
  };
  const snapshot = () => require('../lib/element-cloud-loops').snapshot(root, [], text => text);
  return { root, file, bind, calls, deps, snapshot };
}

test('a cloud approval stays with the business and workspace that asked', async t => {
  const { root, file, bind, calls, deps, snapshot } = cloudProject(t);
  const store = require('../lib/wish-store');
  bind('bakery');
  assert.equal(await wishCommand(['refund the last three orders', '--cloud'], deps), 1);
  assert.equal(snapshot().cloud_wishes.length, 1);
  for (const switchAway of [() => bind('cafe'), () => bind('bakery', 'office'), () => fs.unlinkSync(file)]) {
    switchAway();
    assert.equal(await wishCommand(['answer', '#1', 'yes'], deps), 2);
    assert.equal(await wishCommand(['grant', '1', 'yes', '--cloud'], deps), 2);
    assert.equal(calls.length, 0);
    assert.deepEqual(store.readWishes(root), []);
    assert.deepEqual(snapshot().cloud_wishes, []);
  }
  bind('bakery');
  assert.equal(store.readWishes(root)[0].answers.length, 0);
  assert.equal(await wishCommand(['answer', '#1', 'yes'], deps), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].business_id, 'bakery');
  assert.equal(calls[0].agent_id, 'baker');
  assert.equal(snapshot().cloud_unchecked, 1);
  bind('cafe');
  assert.equal(snapshot().cloud_unchecked, 0);
  assert.deepEqual(store.readWishes(root), []);
});

test('a cloud receipt arriving during a switch belongs to the original business', async t => {
  const { root, bind, calls, deps, snapshot } = cloudProject(t);
  bind('bakery');
  const output = [];
  deps.log = line => output.push(line);
  const send = deps.apiRequestJson;
  deps.apiRequestJson = (...args) => { if (args[0] === '/atris2/missions') bind('cafe'); return send(...args); };
  assert.equal(await wishCommand(['count last week orders', '--cloud'], deps), 0);
  assert.match(output.join(' '), /original business/);
  assert.doesNotMatch(output.join(' '), /orders|cloud-job/);
  assert.equal(calls[0].business_id, 'bakery');
  assert.equal(calls[0].agent_id, 'baker');
  assert.equal(snapshot().cloud_unchecked, 0);
  assert.deepEqual(require('../lib/wish-store').readWishes(root), []);
  bind('bakery');
  assert.equal(snapshot().cloud_unchecked, 1);
});

test('a damaged business link stops a cloud wish before any request', async t => {
  const { file, calls, deps } = cloudProject(t);
  fs.writeFileSync(file, '{');
  assert.equal(await wishCommand(['count orders', '--cloud'], deps), 2);
  assert.equal(await wishCommand(['refund the last three orders', '--cloud'], deps), 2);
  assert.equal(calls.length, 0);
});

test('cloud wishes refuse a different team, ambiguity and a switch during agent lookup', async t => {
  const { bind, calls, deps } = cloudProject(t);
  bind('bakery');
  const args = ['count orders', '--cloud'];
  assert.equal(await wishCommand([...args, '--agent', 'wrong'], deps), 2);
  const send = deps.apiRequestJson;
  const agents = ['first', 'second'].map(id => ({ id, team: { id: 'bakery' } }));
  deps.apiRequestJson = async (route, options) => {
    if (route !== '/agents') return send(route, options);
    assert.equal(options.method, 'GET');
    assert.equal(options.body, undefined);
    return { ok: true, data: { agents, count: 2 } };
  };
  assert.equal(await wishCommand(args, deps), 2);
  deps.apiRequestJson = (...params) => { bind('cafe'); return send(...params); };
  assert.equal(await wishCommand(args, deps), 2);
  assert.deepEqual(calls, []);
});

test('a retry cannot silently change the agent chosen from the business directory', async t => {
  const { bind, calls, deps } = cloudProject(t);
  bind('bakery');
  const send = deps.apiRequestJson;
  let agent = 'original';
  deps.apiRequestJson = async (route, options) => {
    if (route === '/agents') return { ok: true, data: { agents: [{ id: agent, team: { id: 'bakery' } }], count: 1 } };
    await send(route, options);
    throw Error('lost response');
  };
  assert.equal(await wishCommand(['refund the last three orders', '--cloud'], deps), 1);
  assert.equal(await wishCommand(['answer', '#1', 'yes'], deps), 1);
  agent = 'replacement';
  assert.equal(await wishCommand(['answer', '#1', 'yes'], deps), 2);
  assert.deepEqual(calls.map(c => c.agent_id), ['original']);
});

test('linking a business cannot inherit a cloud approval from an unlinked folder', async t => {
  const { bind, deps, calls, snapshot } = cloudProject(t);
  assert.equal(await wishCommand(['refund the last three orders', '--cloud'], deps), 1);
  bind('bakery');
  assert.deepEqual(snapshot().cloud_wishes, []);
  assert.equal(await wishCommand(['answer', '#1', 'yes'], deps), 2);
  assert.deepEqual(calls, []);
});

test('cloud wishes stop if the agent directory is incomplete or the login changes', async t => {
  const { bind, calls, deps } = cloudProject(t);
  bind('bakery');
  const send = deps.apiRequestJson;
  let token = 'first';
  deps.loadCredentials = () => ({ token });
  deps.apiRequestJson = async (...args) => {
    const result = await send(...args);
    if (args[0] === '/agents') result.data.count++;
    return result;
  };
  assert.equal(await wishCommand(['count orders', '--cloud'], deps), 1);
  deps.apiRequestJson = (...args) => { token = 'second'; return send(...args); };
  assert.equal(await wishCommand(['count orders', '--cloud'], deps), 2);
  assert.deepEqual(calls, []);
});

function oldApproval(root, overrides = {}) {
  const text = 'refund the last three orders from the original shop';
  require('../lib/wish-store').appendWishRecord(root, {
    id: 'wish-older', n: 1, text, ts: new Date().toISOString(),
    status: 'needs_input', questions: [require('../lib/wish-confirm').confirmQuestion(text)],
    cloud: true, ...overrides,
  });
}

test('an older cloud approval with no origin cannot be adopted by a linked business', async t => {
  const { root, bind, calls, deps, snapshot } = cloudProject(t);
  oldApproval(root);
  bind('bakery');
  const store = require('../lib/wish-store');
  const before = fs.readFileSync(store.stateFile(root), 'utf8');
  assert.equal(await wishCommand(['answer', '#1', 'yes'], deps), 2);
  assert.equal(await wishCommand(['grant', '1', 'yes', '--cloud'], deps), 2);
  assert.deepEqual(store.readWishes(root), []);
  const [pending] = snapshot().cloud_wishes;
  assert.match(pending.title, /original workspace/i);
  assert.doesNotMatch(JSON.stringify(pending), /original shop|wish-older/);
  assert.deepEqual(calls, []);
  assert.equal(fs.readFileSync(store.stateFile(root), 'utf8'), before);
});

test('an old unbound cloud question can still be declined without dispatch', async t => {
  const { root, calls, deps } = cloudProject(t);
  oldApproval(root);
  assert.equal(await wishCommand(['answer', '#1', 'yes'], deps), 2);
  assert.equal(await wishCommand(['answer', '#1', 'no'], deps), 0);
  assert.deepEqual(calls, []);
  assert.equal(require('../lib/wish-store').readWishes(root)[0].status, 'closed');
});

test('a bare yes after switching teams cannot authorize a different request', async t => {
  const { bind, deps, calls } = cloudProject(t);
  bind('cafe');
  assert.equal(await wishCommand(['refund the last three orders from the cafe', '--cloud'], deps), 1);
  bind('bakery');
  assert.equal(await wishCommand(['refund the last three orders from the bakery', '--cloud'], deps), 1);
  const lines = [];
  const log = t.mock.method(console, 'log', line => lines.push(line));
  assert.equal(await wishCommand(['answer', 'yes', '--json'], deps), 2);
  log.mock.restore();
  const response = JSON.parse(lines.join('\n'));
  assert.deepEqual(response.choices.map(c => c.ref), ['#2']);
  assert.doesNotMatch(JSON.stringify(response), /cafe/);
  assert.equal(calls.length, 0);
  assert.equal(await wishCommand(['answer', '#2', 'yes'], deps), 0);
  assert.equal(calls[0].agent_id, 'baker');
});

test('a number reused across workspaces still needs the full visible wish ID', async t => {
  const { root, bind, deps, calls } = cloudProject(t);
  bind('bakery');
  oldApproval(root, { cloud_scope: { business_id: 'cafe', workspace_id: 'shop' } });
  oldApproval(root, { id: 'wish-bakery', cloud_scope: { business_id: 'bakery', workspace_id: 'shop' } });
  assert.equal(await wishCommand(['answer', '#1', 'yes'], deps), 2);
  assert.equal(await wishCommand(['grant', '1', 'yes'], deps), 2);
  assert.deepEqual(calls, []);
  assert.equal(await wishCommand(['answer', 'wish-bakery', 'yes'], deps), 0);
  assert.equal(calls.length, 1);
});

test('a closed foreign question no longer blocks a single visible approval', async t => {
  const { root, bind, deps, calls } = cloudProject(t);
  bind('bakery');
  oldApproval(root, { cloud_scope: { business_id: 'cafe', workspace_id: 'shop' } });
  require('../lib/wish-store').appendWishRecord(root, { id: 'wish-older', status: 'closed' });
  assert.equal(await wishCommand(['refund the last three orders from the bakery', '--cloud'], deps), 1);
  assert.equal(await wishCommand(['answer', 'yes'], deps), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent_id, 'baker');
});
