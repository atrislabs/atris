'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { syncAllHarnessHooks, bootCommand } = require('../lib/harness-hooks');
const { enforceConfigGuard } = require('../lib/config-guard');

test('install previews, upgrades managed commands and preserves neighboring hooks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preview = syncAllHarnessHooks(root, { dryRun: true });
  assert.ok(Object.values(preview).every(r => r.action === 'created'));
  assert.deepEqual(fs.readdirSync(root), []);
  const custom = { type: 'command', command: 'my-script' };
  const files = { claude: '.claude/settings.json', codex: '.codex/hooks.json', antigravity: '.agents/hooks.json' };
  for (const [harness, file] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target));
    const settings = harness === 'antigravity' ? { other: { SessionStart: [custom] } } : {
      hooks: {
        SessionStart: [{ hooks: [custom, { type: 'command', command: '[ -d atris ] && atris atris.md || true' }] }],
        UserPromptSubmit: [{ hooks: [custom] }], Stop: [{ hooks: [custom] }],
      },
    };
    fs.writeFileSync(target, JSON.stringify(settings));
  }
  const result = syncAllHarnessHooks(root);
  for (const [harness, file] of Object.entries(files)) {
    assert.equal(result[harness].action, 'updated');
    const settings = JSON.parse(fs.readFileSync(path.join(root, file)));
    const hook = { type: 'command', command: bootCommand(harness) };
    if (harness === 'antigravity') {
      assert.deepEqual(settings, { other: { SessionStart: [custom] }, 'atris-boot': { SessionStart: [{ ...hook, timeout: 10 }] } });
    } else {
      assert.deepEqual(settings.hooks.SessionStart, [{ hooks: [custom, hook] }]);
      for (const key of ['Stop', 'UserPromptSubmit']) assert.deepEqual(settings.hooks[key], [{ hooks: [custom] }]);
    }
  }
  assert.ok(Object.values(syncAllHarnessHooks(root)).every(r => r.action === 'unchanged'));
  assert.equal(enforceConfigGuard({ tool_name: 'Write', tool_input: {
    file_path: files.claude, contents: result.claude.content,
  } }, { cwd: root }).allowed, false);
});

test('previous plain boot command upgrades to the fail-open one without a duplicate', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = { claude: '.claude/settings.json', codex: '.codex/hooks.json', antigravity: '.agents/hooks.json' };
  for (const [harness, file] of Object.entries(files)) {
    const old = { type: 'command', command: 'command -v atris >/dev/null 2>&1 && atris boot --hook ' + harness + ' || true' };
    const settings = harness === 'antigravity' ? { 'atris-boot': { SessionStart: [{ ...old, timeout: 10 }] } } : { hooks: { SessionStart: [{ hooks: [old] }] } };
    fs.mkdirSync(path.dirname(path.join(root, file)));
    fs.writeFileSync(path.join(root, file), JSON.stringify(settings));
  }
  const result = syncAllHarnessHooks(root);
  for (const [harness, file] of Object.entries(files)) {
    assert.equal(result[harness].action, 'updated');
    const settings = JSON.parse(fs.readFileSync(path.join(root, file)));
    const hook = { type: 'command', command: bootCommand(harness) };
    if (harness === 'antigravity') assert.deepEqual(settings, { 'atris-boot': { SessionStart: [{ ...hook, timeout: 10 }] } });
    else assert.deepEqual(settings.hooks.SessionStart, [{ hooks: [hook] }]);
  }
  assert.ok(Object.values(syncAllHarnessHooks(root)).every(r => r.action === 'unchanged'));
});

test('generated hook command exits clean when atris is missing or fails', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const empty = path.join(root, 'empty');
  const broken = path.join(root, 'broken');
  fs.mkdirSync(empty);
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'atris'), '#!/bin/sh\necho "unknown option --hook" >&2\nexit 1\n', { mode: 0o755 });
  // /bin and /usr/bin keep sh builtins and printf reachable. The command adds
  // the Homebrew dirs itself, so the missing case points those at an empty dir
  // to stay true on machines where atris is installed there.
  const scenarios = [
    ['broken', broken + ':/usr/bin:/bin', cmd => cmd],
    ['missing', empty + ':/usr/bin:/bin', cmd => cmd.split('/opt/homebrew/bin:/usr/local/bin').join(empty)],
  ];
  for (const [name, PATH, adjust] of scenarios) {
    for (const harness of ['claude', 'codex', 'antigravity']) {
      const result = spawnSync('/bin/sh', ['-c', adjust(bootCommand(harness))], { env: { PATH, HOME: root }, input: '{}', encoding: 'utf8' });
      assert.equal(result.status, 0, name + ' ' + harness);
      assert.equal(result.stderr, '', name + ' ' + harness);
      assert.equal(result.stdout, harness === 'antigravity' ? '{"injectSteps":[]}\n' : '', name + ' ' + harness);
    }
  }
});

test('global install previews, creates, leaves unchanged and preserves sibling hooks', t => {
  const { installGlobalAntigravityHook } = require('../lib/harness-hooks');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'global-boot-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const preview = installGlobalAntigravityHook(home, { dryRun: true });
  assert.equal(preview.filePath, path.join(home, '.gemini/config/hooks.json'));
  assert.equal(fs.existsSync(preview.filePath), false);
  assert.deepEqual(installGlobalAntigravityHook(home), preview);
  assert.equal(preview.action, 'created');
  assert.equal(installGlobalAntigravityHook(home).action, 'unchanged');
  const sibling = { SessionStart: [{ type: 'command', command: 'other' }] };
  fs.writeFileSync(preview.filePath, JSON.stringify({ sibling }));
  const update = installGlobalAntigravityHook(home);
  assert.equal(update.action, 'updated');
  assert.deepEqual(JSON.parse(fs.readFileSync(update.filePath)), { sibling, ...JSON.parse(preview.content) });
});

test('doctor scopes trust to the project section and keeps the last five valid receipts', t => {
  const { checkHarnessHooks, checkCodexHookTrust } = require('../lib/harness-hooks');
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const root = path.join(homeDir, 'repo');
  const alias = path.join(homeDir, 'alias');
  const trust = () => checkCodexHookTrust(alias, { homeDir });
  assert.equal(trust(), 'missing');
  syncAllHarnessHooks(root);
  fs.symlinkSync(root, alias);
  assert.equal(trust(), 'untrusted');
  fs.mkdirSync(path.join(homeDir, '.codex'));
  const config = path.join(homeDir, '.codex/config.toml');
  const section = dir => '[hooks.state."' + dir + '/.codex/hooks.json:session_start:0"]';
  fs.writeFileSync(config, section(alias) + '\n' + section(homeDir) + '\ntrusted_hash = "other"');
  assert.equal(trust(), 'untrusted');
  for (const dir of [alias, fs.realpathSync(root)]) {
    fs.writeFileSync(config, section(dir) + '\ntrusted_hash = "abc"');
    assert.equal(trust(), 'trusted');
  }
  fs.mkdirSync(path.join(root, '.atris'));
  const entries = Array.from({ length: 7 }, (_, i) => ({ i }));
  fs.writeFileSync(path.join(root, '.atris/boot-receipts.jsonl'), entries.map(e => JSON.stringify(e)).join('\nbad\n'));
  assert.deepEqual(checkHarnessHooks(alias, { homeDir }), {
    claude: true, codex: true, codexTrust: 'trusted', antigravityRepo: true, antigravityGlobal: false,
    recentReceipts: entries.slice(-5),
  });
});
