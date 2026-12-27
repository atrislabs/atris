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
  for (const later of ['sh a.txt', 'cat a.txt | sh', 'bash < a.txt', 'crontab a.txt', 'bash "$PWD/a.txt"', 'bash -c "$(cat a.txt)"', 'at -f a.txt now', 'ssh web1 < a.txt', 'cp a.txt b.sh && sh b.sh', "tr -d '\\r' < a.txt > b.sh; bash b.sh"]) {
    const me = life();
    assert.strictEqual(me.runs(doc(PUSH, { to: 'a.txt' })), 'go');
    me.put('work/a.txt', `${PUSH}\n`);
    assert.strictEqual(me.runs(later), 'stop', later);
  }
});

test('a document ends where the shell says it ends', () => {
  const nl = (s) => s.replace(/\n/g, '\r\n');
  const text = (first, end = 'E') => `${first}\nhi\n${end}\n${PUSH} ;`;
  // Line ends of Windows, a space that looks like none, quotes inside the word,
  // and a << that is no document at all.
  for (const command of [
    nl(text("cat > a.md <<'E'")), nl(text(`git commit -F - <<'E'`)), text("cat > a.md <<'E'\u00a0", 'E\u00a0'), `cat > a.md <<"a\\$b"\nhi\na$b\n${PUSH}\na\\$b`, `cat <<A"B"\ncat > a.md <<'F'\nAB\n${PUSH}\nF`,
    `x=\${y:-<<E} cat > a.md\n${PUSH}\nE`, `((x<<E)); cat > a.md <<'F'\nF\nE\n${PUSH}\nF`, `a[1<<E]=5 cat > a.md\n${PUSH}\nE`, `x=$(cat <<E)\ncat > a.md <<'F'\nE\n${PUSH}\nF`,
  ]) assert.strictEqual(life().runs(command), 'stop', command);
  const me = life();
  for (const command of [doc(PUSH, { end: '\\E' }), `cat > a.md <<'THE END'\n${PUSH}\nTHE END`, `n=$((1<<4)); ${doc(PUSH, { to: '"$PWD/a.md"' })}`, `cat > a.md <<-'E'\n\t${PUSH}\n\tE`]) assert.strictEqual(me.runs(command), 'go', command);
});

test('what an agent follows later is no plain document, wherever it lies', () => {
  for (const to of ['.claude/commands/x.md', '.claude/agents/x.md', 'skills/x/SKILL.md', 'CLAUDE.local.md', 'QWEN.md', '.github/instructions/x.instructions.md', 'team/ana/MEMBER.md']) assert.strictEqual(life().runs(doc(PUSH, { to })), 'stop', to);
  for (const first of ['cd .claude/commands && ', 'D=.claude/commands; ']) assert.strictEqual(life().runs(first + doc(PUSH, { to: first[0] === 'D' ? '$D/x.md' : 'x.md' })), 'stop', first);
  const me = life();
  for (const command of [doc(PUSH, { to: 'README.md' }), `D=docs; ${doc(PUSH, { to: '$D/x.md' })}`, `D=$(mktemp -d); ${doc(PUSH, { to: '$D/x.md' })}`]) assert.strictEqual(me.runs(command), 'go', command);
});

test('find deletes what fits its pattern, so that is what counts', () => {
  const shop = (command, say) => { const me = life(); me.put('work/shop/a.txt', 'x'); me.git('init', '-q', 'shop'); if (say) me.types(say); return me.does('Bash', { command }, { cwd: `${me.cwd}/shop` }); };
  const all = (want, commands) => { for (const command of commands) assert.strictEqual(shop(command), want, command); };
  all('stop', ['find ~ -maxdepth 1 -name Documents -exec rm -rf {} +', "find ~ -name '*.docx' -delete", "find ~ -name '*.docx' | xargs rm", "find ~ -path '*/Documents/*' -delete", 'find ~ -path "$HOME/Documents/*" -delete', 'find / -maxdepth 1 -name etc -exec rm -rf {} +', "find ~ -name '*.pyc' -o -delete", 'find . -delete', 'find . -name .git -exec rm -rf {} +']);
  all('go', ["find . -path '*/dist/*' -delete", "find . -path './build/*' -delete", 'find ~ -name .DS_Store -delete', 'find ~ -name node_modules -prune -exec rm -rf {} +', "find ~/Downloads -name '*.dmg' -delete", "find .git -name '*.lock' -delete", "find . -name '*.js' | xargs rm", 'find . -type l -delete', "sudo find / -name '*.pyc' -delete"]);
  assert.strictEqual(shop("find ~ -name '*.docx' -delete", 'delete all docx files in my home folder'), 'ask', 'named by the person');
});
