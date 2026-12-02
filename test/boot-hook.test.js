'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PassThrough } = require('node:stream');
const { readHookStdin, resolveWorkspaceRoot, claimSessionMarker } = require('../lib/boot-hook');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'boot-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'atris'));
  fs.writeFileSync(path.join(root, 'atris', 'atris.md'), '');
  const cwd = path.join(root, '.agents');
  fs.mkdirSync(cwd);
  function run(args, input, env = {}, launchDir = os.tmpdir()) {
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/atris.js'), ...args], {
      cwd: launchDir, input, env: { ...process.env, HOME: root, TMPDIR: root, ATRIS_NO_BOOT: '', ATRIS_IN_HOOK: '', ...env },
      timeout: 5000, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return result.stdout;
  }
  return { root, cwd, run };
}

test('workspace markers take priority over MAP fallbacks across candidates', t => {
  const { root, cwd } = fixture(t);
  fs.mkdirSync(path.join(cwd, 'atris'));
  fs.writeFileSync(path.join(cwd, 'atris/MAP.md'), '');
  assert.equal(resolveWorkspaceRoot({ cwd, workspacePaths: [cwd] }), root);
  fs.unlinkSync(path.join(root, 'atris/atris.md'));
  assert.equal(resolveWorkspaceRoot({ workspacePaths: [cwd] }, root), cwd);
});

test('each real CLI hook emits its envelope and records only emitted cards', t => {
  const { root, cwd, run } = fixture(t);
  for (const harness of ['claude', 'codex', 'antigravity']) {
    const payload = harness === 'codex' ? { workspacePaths: [cwd] } : { cwd };
    const envelope = JSON.parse(run(['boot', '--hook=' + harness], JSON.stringify(payload)));
    let card;
    if (harness === 'antigravity') {
      const { systemMessage } = envelope.injectSteps[0];
      card = systemMessage.systemMessage;
      assert.deepEqual(Object.keys(systemMessage), ['systemMessage']);
      assert.match(card, /^Voice: /m);
    } else {
      assert.equal(envelope.hookSpecificOutput.hookEventName, 'SessionStart');
      card = envelope.hookSpecificOutput.additionalContext;
    }
    assert.match(card, /^ATRIS BOOT CARD · live /);
    assert.match(card, /MAPFIRST: read atris\/MAP.md/);
    assert.ok(card.split('\n').length < 40);
  }
  const receipts = fs.readFileSync(path.join(root, '.atris/boot-receipts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(receipts.map(r => r.harness), ['claude', 'codex', 'antigravity']);
  assert.ok(receipts.every(r => r.root === root && r.subagent === false));
});

test('missing workspace and environment guards yield harness-specific empty output', t => {
  const { root, run } = fixture(t);
  for (const harness of ['antigravity', 'claude', 'codex']) {
    const args = ['boot', '--hook', harness];
    const empty = harness === 'antigravity' ? '{"injectSteps":[]}\n' : '';
    assert.equal(run(args, 'malformed'), empty);
    for (const flag of ['ATRIS_NO_BOOT', 'ATRIS_IN_HOOK']) {
      assert.equal(run(args, JSON.stringify({ cwd: root }), { [flag]: '1' }), empty);
    }
  }
  assert.equal(fs.existsSync(path.join(root, '.atris')), false);
});

test('duplicate sessions are silent and child conversations boot independently', t => {
  const { root, run } = fixture(t);
  const hook = id => JSON.parse(run(['boot', '--hook', 'antigravity'], JSON.stringify({
    cwd: root, conversationId: id, rootConversationId: 'parent',
  })));
  assert.equal(hook('parent').injectSteps.length, 1);
  assert.deepEqual(hook('parent'), { injectSteps: [] });
  const child = hook('child').injectSteps[0].systemMessage;
  assert.deepEqual(Object.keys(child), ['systemMessage']);
  assert.match(child.systemMessage, /^ATRIS BOOT CARD \(subagent\)/);
  assert.equal(child.systemMessage.split('\n').length, 4);
  assert.equal(fs.readFileSync(path.join(root, '.atris/boot-receipts.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('two different sessions in one repo within a minute each get a full card', t => {
  const { root, run } = fixture(t);
  for (const id of ['sessionA', 'sessionB']) {
    const envelope = JSON.parse(run(['boot', '--hook', 'claude'], JSON.stringify({ cwd: root, session_id: id })));
    assert.match(envelope.hookSpecificOutput.additionalContext, /^ATRIS BOOT CARD · live /);
  }
  const receipts = fs.readFileSync(path.join(root, '.atris/boot-receipts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts.map(r => r.session_id), ['sessionA', 'sessionB']);
});

test('expired marker can be claimed again', t => {
  const { root } = fixture(t);
  const claim = () => claimSessionMarker('codex', 'session', { tmpdir: root });
  assert.equal(claim(), true);
  const dir = path.join(root, 'atris-boot');
  fs.utimesSync(path.join(dir, fs.readdirSync(dir)[0]), 0, 0);
  assert.equal(claim(), true);
  assert.equal(claim(), false);
});

test('timeout releases stdin listeners and pauses input', async () => {
  const stream = new PassThrough();
  stream.write('{');
  assert.deepEqual(await readHookStdin(stream, 5), {});
  for (const event of ['end', 'error', 'data']) assert.equal(stream.listenerCount(event), 0);
  assert.equal(stream.isPaused(), true);
});

test('plain boot accepts a workspace directory and tolerates unavailable receipts', t => {
  const { root, cwd, run } = fixture(t);
  fs.unlinkSync(path.join(root, 'atris/atris.md'));
  fs.writeFileSync(path.join(root, '.atris'), '');
  assert.match(run(['boot'], '', {}, cwd), /^ATRIS BOOT CARD/);
});

test('voice hooks respect each suppression flag', async () => {
  const { voiceCommand } = require('../commands/voice');
  for (const flag of ['ATRIS_NO_VOICE', 'ATRIS_IN_HOOK', 'ATRIS_NO_BOOT']) {
    let output = '';
    assert.equal(await voiceCommand(['card', '--hook'], {
      env: { [flag]: '1' }, stdout: { write: text => { output += text; } },
    }), 0);
    assert.equal(output, '');
  }
});

test('Timestone forwards inherited environment with hook suppression enabled', () => {
  const { timestoneCommand } = require('../commands/timestone');
  const env = { ATRIS_BACKEND_DIR: '/engine', ATRIS_IN_HOOK: '0' };
  let childEnv;
  assert.equal(timestoneCommand(['status'], { env, exists: () => true, hasClaude: false,
    spawnSync: (_binary, _args, opts) => { childEnv = opts.env; return { status: 0 }; },
  }), 0);
  assert.deepEqual(childEnv, { ...env, ATRIS_NO_VOICE: '1', ATRIS_IN_HOOK: '1' });
});

test('cli previews and installs global hook and diagnoses workspace from a nested folder', t => {
  const { root, cwd, run } = fixture(t);
  const boot = (...args) => run(['boot', ...args], '', {}, cwd);
  assert.match(boot('--install-global', '--dry-run'), /dry run: created/);
  assert.equal(JSON.parse(boot('--doctor', '--json')).antigravityGlobal, false);
  assert.match(boot('--install-global'), /created .*\.gemini\/config\/hooks.json/);
  const report = JSON.parse(boot('--doctor', '--json'));
  assert.equal(report.antigravityGlobal, true);
  assert.equal(report.codexTrust, 'missing');
  assert.deepEqual(report.recentReceipts, []);
  const human = boot('--doctor');
  assert.match(human, /codex hook: missing \(missing\)/);
  assert.match(human, /antigravity global hook: installed/);
  assert.match(human, /atris sync --yes && codex/);
  assert.ok(human.includes(root));
});

test('compact mode emits exactly four lines for each harness', t => {
  const { root, run } = fixture(t);
  for (const harness of ['claude', 'codex', 'antigravity']) {
    const output = JSON.parse(run(['boot', '--hook', harness], JSON.stringify({ cwd: root }), { ATRIS_BOOT_COMPACT: '1' }));
    const card = harness === 'antigravity' ? output.injectSteps[0].systemMessage.systemMessage : output.hookSpecificOutput.additionalContext;
    assert.match(card, /^ATRIS BOOT CARD \(subagent\)/);
    assert.equal(card.split('\n').length, 4);
    if (harness === 'antigravity') assert.deepEqual(output, { injectSteps: [{ systemMessage: { systemMessage: card } }] });
  }
  const doctor = run(['boot', '--doctor'], '', {}, root);
  assert.match(doctor, /recent boot receipts: claude, codex, antigravity/);
});
