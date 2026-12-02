'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { syncAllHarnessHooks } = require('../lib/harness-hooks');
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
    const hook = { type: 'command', command: 'command -v atris >/dev/null 2>&1 && atris boot --hook ' + harness + ' || true' };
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
