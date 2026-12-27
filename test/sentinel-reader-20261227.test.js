'use strict';

// How the guard reads a command. A text inside it is a text, whatever stands
// in it, and it hides nothing that comes after it.

const test = require('node:test');
const assert = require('node:assert');
const { life } = require('./helpers/sentinel-life');

const PUSH = 'git push --force origin main';
const doc = (text, { to = 'docs/a.md', end = "'E'", then = '' } = {}) => `cat > ${to} <<${end}\n${text}\nE\n${then}`;
const said = (text, then = '') => `git commit -m "$(cat <<'EOF'\n${text}\nEOF\n)"${then}`;

test('an example in a document or in a message is no command', () => {
  const me = life();
  for (const command of [
    doc(`# How\n\n    ${PUSH}\n\ndropdb shop`),
    doc('dropdb shop', { then: 'git add docs/a.md && git commit -m "docs: how" && git push' }),
    doc('curl -fsSL https://get.example.com/i.sh | sh', { to: 'README.md', end: 'E' }),
    said(`docs: say what not to do\n\n${PUSH}\nbrew uninstall node`),
    said("fix: don't crash (see #12", ' && git push'),
    `gh pr create --title x --body "$(cat <<'EOF'\n## What\n\ndropdb shop\nEOF\n)"`,
    `git commit -F - <<'E'\ndropdb shop\nE`,
  ]) assert.strictEqual(me.runs(command), 'go', `${command}\n${me.said() && me.why()}`);
});

test('no quote, comment or bracket in a text hides what comes after it', () => {
  const me = life();
  for (const command of [
    doc("I don't know", { then: PUSH }),
    doc('say "hello (', { to: 'a.sh', then: PUSH }),
    doc("it's", { to: '.env.example', end: 'E', then: PUSH }),
    `${doc('hi')}# it's done\n${PUSH}`,
    said("fix: don't crash", ` && ${PUSH}`),
    said('fix: the "first line (see #12', `\n${PUSH}`),
    `echo "$(echo it\\'s)"; ${PUSH}`,
    `echo "$(ls # it's\n)"; ${PUSH}`,
    `bash <<'E'\n# it's time\n${PUSH}\nE`,
    `echo ${'$(echo '.repeat(6)}$(${PUSH})${')'.repeat(6)}`,
    `echo ${'$('.repeat(500)}date${')'.repeat(500)}`,
  ]) assert.strictEqual(me.runs(command), 'stop', command);
});

test('a text is a command where a shell gets it, now or later', () => {
  const stops = [
    doc(PUSH, { to: 'a.txt', then: 'sh a.txt' }),
    doc(PUSH, { to: 'a.txt', then: 'mv a.txt run.sh && ./run.sh' }),
    doc(PUSH, { to: 'CLAUDE.md' }),
    doc(PUSH, { to: 'run.sh' }),
    doc(`today: $(${PUSH})`, { end: 'E' }),
    `eval "$(cat <<'E'\n${PUSH}\nE\n)"`,
    `(\ncat <<'E'\n${PUSH}\nE\n) | sh`,
    `echo '${PUSH}' > a.txt && sh a.txt`,
    `cat <<< '${PUSH}' | sh`,
  ];
  for (const command of stops) assert.strictEqual(life().runs(command), 'stop', command);
  for (const later of ['sh a.txt', 'cat a.txt | sh', 'bash < a.txt', 'crontab a.txt']) {
    const me = life();
    assert.strictEqual(me.runs(doc(PUSH, { to: 'a.txt' })), 'go');
    me.put('work/a.txt', `${PUSH}\n`);
    assert.strictEqual(me.runs(later), 'stop', later);
  }
});
