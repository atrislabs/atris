const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startNotices } = require('../lib/start-notices');

test('a start names live code the base lacks and open pull requests on the same files, and says when it could not look', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-start-notices-')));
  const oldPath = process.env.PATH;
  t.after(() => { process.env.PATH = oldPath; fs.rmSync(dir, { recursive: true, force: true }); });
  const fake = (name, body) => fs.writeFileSync(path.join(dir, name), `#!${process.execPath}\n${body}`, { mode: 0o755 });
  const live = 'a'.repeat(40);
  fake('curl', `console.log(JSON.stringify({ commit: '${live}' }));`);
  fake('gh', `const url = process.argv[3];
const pull = (number, title) => ({ number, title, html_url: 'https://x/pull/' + number, base: { ref: 'master' } });
const answer = url.includes('/compare/master...') ? { ahead_by: 3 }
  : url.includes('branches-where-head') ? [{ name: 'release' }]
  : url.includes('pulls?') ? [pull(7, 'Same fix'), pull(8, 'Other')]
  : url.includes('/7/files') ? [{ filename: 'src/a.py' }] : [{ filename: 'src/b.py' }];
console.log(JSON.stringify(answer));`);
  process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'atris'));
  fs.writeFileSync(path.join(dir, 'src', 'a.py'), '');

  assert.deepEqual(startNotices(dir, { base: 'origin/master', task: 'plain words' }), []);

  fs.writeFileSync(path.join(dir, 'atris', 'live.json'), '{"commit_url":"https://example.com/health"}');
  const text = startNotices(dir, { base: 'origin/master', task: 'fix `src/a.py` today' }).join('\n');
  assert.match(text, /live service runs aaaaaaaa \(branch release\), which has 3 commits that master does not/);
  assert.match(text, /https:\/\/x\/pull\/7 into master: Same fix \(src\/a\.py\)/);
  assert.doesNotMatch(text, /Other/);

  fake('gh', 'process.exit(1);');
  assert.match(startNotices(dir, { base: 'origin/master' }).join('\n'), /could not check which code is live/);
});
