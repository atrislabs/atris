'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function withWorkspace(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-moves-command-'));
  const savedHome = process.env.HOME;
  const savedAtris = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.startsWith('ATRIS_')));
  const savedLog = console.log;
  const output = [];
  try {
    process.env.HOME = root;
    for (const key of Object.keys(savedAtris)) delete process.env[key];
    console.log = (...args) => output.push(args.join(' '));
    const { movesCommand } = require('../commands/moves');
    await run({ root, output, movesCommand });
  } finally {
    console.log = savedLog;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('ATRIS_')) delete process.env[key];
    }
    Object.assign(process.env, savedAtris);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function writeRoadmap(root) {
  fs.writeFileSync(path.join(root, 'ROADMAP.md'), [
    '# Roadmap', '', '## Open loop items', '',
    '- [ ] Fix search', '- [x] Already shipped', '- [~] In progress',
    '- [ ] Improve export', '- [ ] Add shortcuts', '- [ ] Update help',
    '', '## Later', '- [ ] Outside the queue', '',
  ].join('\n'));
}

// No dreams or approval fixtures: those paths use the current date.
test('movesCommand prints the default three open roadmap moves as JSON', async () => {
  await withWorkspace(async ({ root, output, movesCommand }) => {
    writeRoadmap(root);
    assert.strictEqual(await movesCommand(['--json'], root), 0);
    assert.strictEqual(output.length, 1);
    const { moves } = JSON.parse(output[0]);
    assert.deepStrictEqual(moves.map((move) => move.title), [
      'Fix search', 'Improve export', 'Add shortcuts',
    ]);
    for (const move of moves) {
      assert.strictEqual(move.source, 'roadmap');
      assert.strictEqual(move.weight, 100);
      assert.strictEqual(move.why, 'open item in ROADMAP.md, the goal the loop pursues');
      assert.match(move.id, /^m_[a-z0-9]+$/);
    }
    assert.strictEqual(new Set(moves.map((move) => move.id)).size, 3);
  });
});

test('movesCommand clamps a zero limit and falls back for an invalid limit', async () => {
  await withWorkspace(async ({ root, output, movesCommand }) => {
    writeRoadmap(root);
    assert.strictEqual(await movesCommand(['--json', '--limit', '0'], root), 0);
    const first = JSON.parse(output.pop()).moves;
    assert.deepStrictEqual(first.map((move) => move.title), ['Fix search']);
    assert.strictEqual(await movesCommand(['--json', '--limit', 'invalid'], root), 0);
    const fallback = JSON.parse(output.pop()).moves;
    assert.strictEqual(fallback.length, 3);
    assert.deepStrictEqual(fallback[0], first[0]);
  });
});

test('movesCommand reports an empty workspace without prompting or writing files', async () => {
  await withWorkspace(async ({ root, output, movesCommand }) => {
    assert.strictEqual(await movesCommand(['--json'], root), 0);
    assert.deepStrictEqual(JSON.parse(output.pop()), { moves: [] });
    assert.strictEqual(await movesCommand([], root), 0);
    assert.strictEqual(output.pop(), [
      '', 'your next moves', '',
      '  nothing queued. add an item to ROADMAP.md under "## Open loop items",',
      '  or jot an idea with `atris log`.', '',
    ].join('\n'));
    assert.deepStrictEqual(fs.readdirSync(root), []);
  });
});

test('movesCommand reports unmatched selections without recording a decision', async () => {
  await withWorkspace(async ({ root, output, movesCommand }) => {
    writeRoadmap(root);
    const original = fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8');
    assert.strictEqual(await movesCommand(['--kill', '0,999,m_missing,bogus'], root), 0);
    assert.deepStrictEqual(output, ['no matching move for that id or number.']);
    assert.strictEqual(fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8'), original);
    assert.deepStrictEqual(fs.readdirSync(root), ['ROADMAP.md']);
  });
});

async function answerPrompt(t, movesCommand, root, respond) {
  const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  const mock = t.mock.method(require('node:readline'), 'createInterface', () => ({
    question(_message, done) { done(respond()); }, close() {},
  }));
  try { return await movesCommand([], root); }
  finally {
    mock.mock.restore();
    if (original) Object.defineProperty(process.stdin, 'isTTY', original);
    else delete process.stdin.isTTY;
  }
}

test('a business switch while deciding cancels the whole prompt without writing either decision', async t => {
  await withWorkspace(async ({ root, output, movesCommand }) => {
    writeRoadmap(root);
    fs.mkdirSync(path.join(root, '.atris'));
    const bind = business_id => fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id }));
    bind('bakery');
    const code = await answerPrompt(t, movesCommand, root, () => {
      bind('cafe');
      return '1 k2';
    });
    assert.equal(code, 1);
    assert.match(output.at(-1), /changed.*atris moves/i);
    assert.equal(fs.existsSync(path.join(root, 'atris/logs')), false);
    assert.equal(fs.existsSync(path.join(root, '.atris/state/moves.decisions.jsonl')), false);
    assert.match(fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8'), /\[ \] Fix search/);
  });
});

test('a reordered prompt still selects the displayed move while it remains available', async t => {
  await withWorkspace(async ({ root, movesCommand }) => {
    writeRoadmap(root);
    const file = path.join(root, 'ROADMAP.md');
    const code = await answerPrompt(t, movesCommand, root, () => {
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('- [ ] Fix search', '- [ ] Count orders\n- [ ] Fix search'));
      return '1';
    });
    assert.equal(code, 0);
    assert.match(fs.readFileSync(file, 'utf8'), /\[ \] Count orders\n- \[~\] Fix search/);
  });
});

test('conflicting choices or a busy selector cannot record a move', async () => {
  await withWorkspace(async ({ root, movesCommand }) => {
    writeRoadmap(root);
    const moves = require('../lib/next-moves');
    const id = moves.nextMoves(root)[0].id;
    assert.equal(await movesCommand(['--approve', id, '--kill', '1'], root), 1);
    const lock = moves.acquireLoopSelection(root);
    assert.ok(lock.ok);
    try { assert.equal(await movesCommand(['--approve', '1'], root), 1); }
    finally { lock.release(); }
    assert.deepEqual(moves.readDecisions(root).approvedIds, []);
    assert.deepEqual(moves.readDecisions(root).killedIds, []);
    assert.equal(fs.existsSync(moves.todayLogFile(root).file), false);
    assert.equal(await movesCommand(['--approve', '1'], root), 0);
  });
});

test('a failed inbox write leaves the move available for retry', async () => {
  await withWorkspace(async ({ root, movesCommand }) => {
    writeRoadmap(root);
    const moves = require('../lib/next-moves');
    const file = moves.todayLogFile(root).file;
    fs.mkdirSync(file, { recursive: true });
    await assert.rejects(movesCommand(['--approve', '1'], root), /journal file/);
    assert.deepEqual(moves.readDecisions(root).approvedIds, []);
    assert.equal(moves.nextMoves(root)[0].title, 'Fix search');
    fs.rmdirSync(file);
    assert.equal(await movesCommand(['--approve', '1'], root), 0);
    assert.equal(moves.todayInboxItems(root)[0].title, 'Fix search');
  });
});

test('a delayed roadmap claim reports the inbox entry and a retry does not seed it twice', async () => {
  await withWorkspace(async ({ root, output, movesCommand }) => {
    writeRoadmap(root);
    const moves = require('../lib/next-moves');
    const id = moves.nextMoves(root)[0].id;
    const lock = require('../lib/file-lock').acquireFileLock(path.join(root, 'ROADMAP.md.lock'));
    assert.ok(lock.ok);
    try { assert.equal(await movesCommand(['--approve', id], root), 1); }
    finally { lock.release(); }
    assert.match(output.at(-1), /inbox.*claim failed/);
    assert.deepEqual(moves.readDecisions(root).approvedIds, []);
    assert.equal(await movesCommand(['--approve', id], root), 0);
    assert.deepEqual(moves.todayInboxItems(root).map(row => row.title), ['Fix search']);
    assert.deepEqual(moves.readDecisions(root).approvedIds, [id]);
  });
});

test('spelling out kill never approves the numbered move and shows fresh suggestions', async t => {
  await withWorkspace(async ({ root, output, movesCommand }) => {
    writeRoadmap(root);
    const moves = require('../lib/next-moves');
    const first = moves.nextMoves(root)[0];
    assert.equal(await answerPrompt(t, movesCommand, root, () => 'kill 1'), 0);
    assert.deepEqual(moves.readDecisions(root).approvedIds, []);
    assert.deepEqual(moves.readDecisions(root).killedIds, [first.id]);
    assert.deepEqual(moves.todayInboxItems(root), []);
    assert.match(output.at(-1), /Improve export[\s\S]+Add shortcuts[\s\S]+Update help/);
    assert.doesNotMatch(output.at(-1), /Fix search/);
  });
});

test('the prompt refuses unclear instructions without applying a partial approval', async t => {
  await withWorkspace(async ({ root, movesCommand }) => {
    writeRoadmap(root);
    const moves = require('../lib/next-moves');
    for (const answer of ['do not approve 1', 'skip 2', '1 k999', '1 and maybe 2', 'kill 1 2', 'dismiss 1, 2']) {
      assert.equal(await answerPrompt(t, movesCommand, root, () => answer), 1, answer);
      assert.deepEqual(moves.readDecisions(root).approvedIds, []);
      assert.deepEqual(moves.readDecisions(root).killedIds, []);
      assert.deepEqual(moves.todayInboxItems(root), []);
    }
    assert.equal(await answerPrompt(t, movesCommand, root, () => 'approve 1, dismiss 2'), 0);
    assert.deepEqual(moves.todayInboxItems(root).map(row => row.title), ['Fix search']);
    assert.equal(moves.readDecisions(root).killedIds.length, 1);
  });
});
