'use strict';

// Dedicated coverage for commands/brain.js (the brain compile/activate surface).
// Sibling files cover narrow slices (brain-count-todo-items, brain-contribution-card-escaping);
// this file covers the compile/activate lifecycle gaps: artifact writing, --json success
// shape, idempotent recompile (generated blocks replace in place, never duplicate),
// operator prose survival around the generated block, activate --verify exit codes with
// plain messages, flag forms (--root=, status alias, help, unknown subcommand), and the
// exported pure helpers (verifyActivationCard, verifyActivationGallery, collectState,
// renderStatus).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('./helpers/cli-command');
const {
  collectState,
  renderStatus,
  verifyActivationCard,
  verifyActivationGallery,
} = require('../commands/brain');


function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-brain-cmd-test-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// Seeds the minimal atris/ workspace the brain compiles from: MAP, TODO, wiki
// status, one ready member, and one state row so the compile has real signal.
function seedWorkspace(dir) {
  fs.mkdirSync(path.join(dir, 'atris', 'wiki'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'atris', 'team', 'justin'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.atris', 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.atris', 'business.json'), JSON.stringify({
    slug: 'brain-lab',
    name: 'Brain Lab',
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'atris', 'now.md'), '', 'utf8');
  fs.rmSync(path.join(dir, 'atris', 'now.md'), { force: true });
  fs.writeFileSync(path.join(dir, 'atris', 'MAP.md'), '# Brain Lab Map\n\n| Path | What |\n|---|---|\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'atris', 'TODO.md'), [
    '# TODO',
    '',
    '## Endgame',
    '',
    '**Slug:** demo-horizon',
    '**Horizon:** Ship the demo',
    '',
    '## Backlog',
    '',
    '- [ ] **Ship:** one thing',
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dir, 'atris', 'wiki', 'STATUS.md'), '# Wiki Status\n\n- Health: seeded\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'atris', 'team', 'justin', 'MEMBER.md'), '# Justin McDonald\n\nForward Deployed GTM Operator\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'atris', 'team', 'justin', 'START_HERE.md'), '# Justin Start Here\n\nPick one customer-moving GTM rep.\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.atris', 'state', 'agent_mail.jsonl'), JSON.stringify({
    ts: '2026-04-29T00:00:00Z',
    subject: 'hello',
  }) + '\n', 'utf8');
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

// Compile timestamps differ per run by design; strip them before diffing.
function stripTimestamps(text) {
  return text
    .replace(/^- Generated: .*$/gm, '- Generated: <ts>')
    .replace(/^Generated: .*$/gm, 'Generated: <ts>')
    .replace(/Last compile: .*$/gm, 'Last compile: <ts>')
    .replace(/\d{4}-\d{2}-\d{2}T[0-9:.]+Z/g, '<ts>');
}

test('brain compile writes STATUS.md, ledger, and state.json from a seeded workspace', () => {
  const dir = makeTempDir();
  try {
    seedWorkspace(dir);
    const res = runCli(['brain', 'compile', '--yes', '--root', dir, '--verify'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /start-up notes saved for \S+ \(Brain Lab\)\./);
    assert.match(res.stdout, /checked: the saved notes are in place/);

    const brainDir = path.join(dir, 'atris', 'brain');
    const status = fs.readFileSync(path.join(brainDir, 'STATUS.md'), 'utf8');
    assert.match(status, /# Atris Brain Status/);
    assert.match(status, /Workspace: Brain Lab/);
    assert.match(status, /## Loop Health/);
    assert.match(status, /## Next Move/);
    assert.match(status, /## Load Order For Future Agents/);

    const ledger = fs.readFileSync(path.join(brainDir, 'self_improvement_ledger.md'), 'utf8');
    assert.match(ledger, /## Run N -> Run N\+1 Mechanism/);

    const state = JSON.parse(fs.readFileSync(path.join(brainDir, 'state.json'), 'utf8'));
    assert.equal(state.name, 'Brain Lab');
    assert.equal(state.totalRows, 1);
    assert.equal(state.validRows, 1);

    // The lean boot block lands in AGENTS.md and CLAUDE.md.
    for (const adapter of ['AGENTS.md', 'CLAUDE.md']) {
      const text = fs.readFileSync(path.join(dir, adapter), 'utf8');
      assert.match(text, /Atris start-up notes/, `${adapter} should carry the boot block`);
      assert.match(text, /`atris boot`/, `${adapter} should name atris boot`);
      assert.match(text, /`atris brain activate --root \.`/, `${adapter} should name the activation command`);
      assert.match(text, /ATRIS BOOT CARD/, `${adapter} should skip a second boot`);
      assert.match(text, /atris\/MAP\.md/, `${adapter} should point at the map`);
    }

    // GEMINI.md is a short pointer to AGENTS.md, never a second copy.
    const gemini = fs.readFileSync(path.join(dir, 'GEMINI.md'), 'utf8');
    assert.ok(gemini.split('\n').length < 10, 'GEMINI.md should stay under 10 lines');
    assert.match(gemini, /See `AGENTS\.md`/);
    assert.doesNotMatch(gemini, /ATRIS_BRAIN_COMPILE/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('brain compile --json returns ok true with state and written artifact paths', () => {
  const dir = makeTempDir();
  try {
    seedWorkspace(dir);
    const res = runCli(['brain', 'compile', '--yes', '--root', dir, '--json'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.state.name, 'Brain Lab');
    assert.equal(fs.existsSync(payload.written.statusPath), true);
    assert.equal(fs.existsSync(payload.written.ledgerPath), true);
    assert.equal(fs.existsSync(payload.written.jsonPath), true);
  } finally {
    cleanupTempDir(dir);
  }
});

test('recompile with unchanged inputs is idempotent: same artifacts, one boot block, no growth', () => {
  const dir = makeTempDir();
  try {
    seedWorkspace(dir);
    assert.equal(runCli(['brain', 'compile', '--yes', '--root', dir], { cwd: dir }).status, 0);
    const firstStatus = fs.readFileSync(path.join(dir, 'atris', 'brain', 'STATUS.md'), 'utf8');
    const firstAgents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');

    assert.equal(runCli(['brain', 'compile', '--yes', '--root', dir], { cwd: dir }).status, 0);
    const secondStatus = fs.readFileSync(path.join(dir, 'atris', 'brain', 'STATUS.md'), 'utf8');
    const secondAgents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');

    // Only the compile timestamp may differ between runs on identical inputs.
    assert.equal(stripTimestamps(secondStatus), stripTimestamps(firstStatus));
    assert.equal(stripTimestamps(secondAgents), stripTimestamps(firstAgents));

    // The generated block is replaced in place, never appended a second time.
    for (const adapter of ['AGENTS.md', 'CLAUDE.md']) {
      const text = fs.readFileSync(path.join(dir, adapter), 'utf8');
      assert.equal(countOccurrences(text, '<!-- ATRIS_BRAIN_COMPILE:START -->'), 1,
        `${adapter} should hold exactly one generated block after recompile`);
    }
    const wikiStatus = fs.readFileSync(path.join(dir, 'atris', 'wiki', 'STATUS.md'), 'utf8');
    assert.equal(countOccurrences(wikiStatus, '<!-- ATRIS_BRAIN_COMPILE:START -->'), 1,
      'wiki STATUS.md should hold exactly one brain compile block after recompile');
  } finally {
    cleanupTempDir(dir);
  }
});

test('recompile preserves operator prose around the generated block', () => {
  const dir = makeTempDir();
  try {
    seedWorkspace(dir);
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), [
      '# AGENTS',
      '',
      'Hand-written onboarding the compile must not eat.',
      '',
      '<!-- ATRIS_BRAIN_COMPILE:START -->',
      'stale generated content',
      '<!-- ATRIS_BRAIN_COMPILE:END -->',
      '',
      'Hand-written footer that also survives.',
      '',
    ].join('\n'), 'utf8');

    assert.equal(runCli(['brain', 'compile', '--yes', '--root', dir], { cwd: dir }).status, 0);
    const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    assert.match(agents, /Hand-written onboarding the compile must not eat\./);
    assert.match(agents, /Hand-written footer that also survives\./);
    assert.doesNotMatch(agents, /stale generated content/);
    assert.match(agents, /Atris start-up notes/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('compile turns a legacy GEMINI.md into a pointer and keeps operator text', () => {
  const dir = makeTempDir();
  try {
    seedWorkspace(dir);
    fs.writeFileSync(path.join(dir, 'GEMINI.md'), [
      '# GEMINI',
      '',
      'Gemini-only operator note.',
      '',
      '<!-- ATRIS_BRAIN_COMPILE:START -->',
      'old duplicated boot block',
      '<!-- ATRIS_BRAIN_COMPILE:END -->',
      '',
    ].join('\n'), 'utf8');

    assert.equal(runCli(['brain', 'compile', '--yes', '--root', dir], { cwd: dir }).status, 0);
    const first = fs.readFileSync(path.join(dir, 'GEMINI.md'), 'utf8');
    assert.match(first, /See `AGENTS\.md`/);
    assert.match(first, /Gemini-only operator note\./);
    assert.doesNotMatch(first, /ATRIS_BRAIN_COMPILE|old duplicated boot block/);

    assert.equal(runCli(['brain', 'compile', '--yes', '--root', dir], { cwd: dir }).status, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'GEMINI.md'), 'utf8'), first);
  } finally {
    cleanupTempDir(dir);
  }
});

test('brain activate --verify on a ready member exits 0 with an executable card', () => {
  const dir = makeTempDir();
  try {
    seedWorkspace(dir);
    const res = runCli(['brain', 'activate', '--yes', '--member', 'justin', '--root', dir, '--verify'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\(Brain Lab\) is ready for justin/);
    assert.match(res.stdout, /next: take one step toward a customer/);
    assert.match(res.stdout, /checked: the saved notes are in place/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('brain activate --verify on a missing member exits nonzero with a plain message, no stack trace', () => {
  const dir = makeTempDir();
  try {
    seedWorkspace(dir);
    const res = runCli(['brain', 'activate', '--yes', '--member', 'ghost', '--root', dir, '--verify'], { cwd: dir });
    assert.notEqual(res.status, 0);
    assert.match(res.stdout, /not ready for ghost: there is no team member by that name/);
    assert.equal(res.stderr, '');
    assert.doesNotMatch(res.stderr, /at \w+ \(|Error:|node:internal/,
      'verify failure must read as a plain sentence, not a stack trace');
  } finally {
    cleanupTempDir(dir);
  }
});

test('status reads from --root without writing in either folder', () => {
  const dir = makeTempDir();
  const elsewhere = makeTempDir();
  try {
    seedWorkspace(dir);
    const res = runCli(['brain', 'status', '--yes', `--root=${dir}`], { cwd: elsewhere });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\(Brain Lab\) is ready/);
    assert.equal(fs.existsSync(path.join(dir, 'atris', 'brain')), false);
    assert.equal(fs.existsSync(path.join(elsewhere, 'atris', 'brain')), false);
  } finally { cleanupTempDir(dir); cleanupTempDir(elsewhere); }
});

test('brain help exits 0 with usage; an unknown subcommand exits 1 with usage on stderr', () => {
  const dir = makeTempDir();
  try {
    const help = runCli(['brain', 'help'], { cwd: dir });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /atris brain: the notes every agent reads/);

    const unknown = runCli(['brain', 'defragment', '--root', dir], { cwd: dir });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /atris brain: the notes every agent reads/);
    const json = runCli(['brain', 'defragment', '--json', '--root', dir], { cwd: dir });
    assert.equal(json.status, 1);
    const data = JSON.parse(json.stdout);
    assert.equal(data.ok, false);
    assert.equal(data.error, 'unknown brain subcommand: defragment');
    assert.ok(Array.isArray(data.usage));
  } finally {
    cleanupTempDir(dir);
  }
});

test('verifyActivationCard passes ready cards and rejects missing or not-ready members', () => {
  assert.doesNotThrow(() => verifyActivationCard({ ready: true, member: 'justin' }));
  assert.throws(() => verifyActivationCard({ ready: false, member: 'ghost', reason: 'missing' }), /ghost: missing/);
  assert.throws(() => verifyActivationCard({ ready: false, member: 'justin', reason: 'not ready' }), /justin: not ready/);
});

test('verifyActivationGallery names every not-ready member across cards', () => {
  const ready = { ready: true, member: 'justin' };
  const missing = { ready: false, member: 'ghost', reason: 'missing' };
  const incomplete = { ready: false, member: 'intern', reason: 'not ready' };
  assert.throws(() => verifyActivationGallery([ready, missing, incomplete]), /ghost: missing, intern: not ready/);
  assert.doesNotThrow(() => verifyActivationGallery([ready]));
});

test('collectState reads the seeded workspace shape: name, todo counts, endgame, load flags', () => {
  const dir = makeTempDir();
  try {
    seedWorkspace(dir);
    fs.writeFileSync(path.join(dir, 'atris', 'now.md'), '# now\n\nseeded front door\n', 'utf8');
    const state = collectState(dir);
    assert.equal(state.name, 'Brain Lab');
    assert.equal(state.slug, 'brain-lab');
    assert.equal(state.hasNow, true);
    assert.equal(state.hasMap, true);
    assert.equal(state.hasWikiStatus, true);
    assert.equal(state.todo.open, 1);
    assert.deepEqual(state.endgame, { slug: 'demo-horizon', horizon: 'Ship the demo', source: null });

    const status = renderStatus(state);
    assert.match(status, /Workspace: Brain Lab/);
    assert.match(status, /TODO open estimate: 1/);
    assert.match(status, /## Loop Health/);
    assert.match(status, /## Load Order For Future Agents/);
    assert.match(status, /1\. `atris\/now\.md`/);
  } finally {
    cleanupTempDir(dir);
  }
});
