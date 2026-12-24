const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { wikiCommand } = require('../commands/wiki');

test('cloud flag is excluded from related entity arguments', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-mode-args-')));
  const previousCwd = process.cwd();
  const previousHome = process.env.HOME;
  const previousLog = console.log;
  const lines = [];

  try {
    process.env.HOME = root;
    process.chdir(root);
    console.log = (...args) => lines.push(args.join(' '));

    fs.mkdirSync('atris/wiki', { recursive: true });
    fs.writeFileSync('atris/wiki/.graph.json', JSON.stringify({ relationships: Array(6).fill({ from: 'Ada Lovelace', to: 'x' }) }));
    await wikiCommand('related', '--cloud', 'Ada', 'Lovelace', '--json');

    const output = JSON.parse(lines.join('\n'));
    assert.strictEqual(output.entity, 'Ada Lovelace');
    assert.strictEqual(output.relationships.length, 6);
  } finally {
    console.log = previousLog;
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
