const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { skillCommand, parseFrontmatter, findAllSkills } = require('../commands/skill');

// These synchronous tests restore process globals before the next test runs.
function inSandbox(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-skill-command-'));
  const previousCwd = process.cwd();
  const previousHome = process.env.HOME;
  const previousLog = console.log;
  const output = [];
  try {
    process.chdir(root);
    process.env.HOME = root;
    console.log = (...args) => output.push(args.join(' '));
    // commands/skill.js reads no ATRIS_* environment variables.
    run(process.cwd(), output);
  } finally {
    console.log = previousLog;
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('create writes a standard local skill with its supplied description', () => {
  inSandbox((root, output) => {
    skillCommand('create', 'daily-note', '--local', '--description=Use when x=y needs a note.');

    const skillPath = path.join(root, 'atris', 'skills', 'daily-note', 'SKILL.md');
    const content = fs.readFileSync(skillPath, 'utf8');
    assert.match(content, /^---\nname: daily-note\ndescription: "Use when x=y needs a note\."\nversion: 1\.0\.0\n/);
    assert.match(content, /tags:\n  - daily-note\n---/);
    assert.match(content, /1\. Step one\n2\. Step two\n3\. Step three/);
    assert.ok(output.includes('✓ Created atris/skills/daily-note/SKILL.md'));
    assert.ok(output.includes('  Template: standard (workflows + rules)'));
    assert.ok(output.includes(`  Edit: ${skillPath}`));
    for (const tool of ['.claude', '.codex', '.cursor']) {
      assert.strictEqual(fs.existsSync(path.join(root, tool)), false);
    }
  });
});

test('new alias creates a customer integration skill with a default description', () => {
  inSandbox((root, output) => {
    skillCommand('new', 'example-co/inbox-reader', '--integration', '--local');
    skillCommand('new', 'x', '--integration', '--local', '--description=Inbox: read "new" mail');
    assert.match(fs.readFileSync(path.join(root, 'atris/skills/x/SKILL.md'), 'utf8'), /description: "Inbox: read \\"new\\" mail"\n/);

    const skillPath = path.join(root, 'atris', 'customers', 'example-co', 'skills', 'inbox-reader', 'SKILL.md');
    const content = fs.readFileSync(skillPath, 'utf8');
    assert.match(content, /^---\nname: inbox-reader\n/);
    assert.match(content, /description: Integration skill for inbox-reader\. Use when user asks about inbox-reader-related tasks\./);
    assert.match(content, /  - inbox-reader\n  - integration\n/);
    assert.match(content, /## Bootstrap \(ALWAYS Run First\)/);
    assert.match(content, /## API Reference/);
    assert.match(content, /## Error Handling/);
    assert.ok(output.includes('✓ Created atris/customers/example-co/skills/inbox-reader/SKILL.md'));
    assert.ok(output.includes('  Template: integration (bootstrap + API reference + error handling)'));
    assert.strictEqual(fs.existsSync(path.join(root, 'atris', 'skills', 'inbox-reader')), false);
  });
});

test('fix with no name reports an empty local skills folder and exits with an error', () => {
  inSandbox((root, output) => {
    const skillsDir = path.join(root, 'atris', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });

    const previousExit = process.exit;
    const previousError = console.error;
    const errors = [];
    const exitSignal = new Error('intercepted process exit');
    let exitCode;
    try {
      console.error = (...args) => errors.push(args.join(' '));
      process.exit = (code) => { exitCode = code; throw exitSignal; };
      assert.throws(() => skillCommand('fix'), (error) => error === exitSignal);
    } finally {
      process.exit = previousExit;
      console.error = previousError;
    }
    assert.strictEqual(exitCode, 1);
    assert.deepStrictEqual(errors, [
      'No skills found in atris/skills/.'
    ]);
    assert.deepStrictEqual(output, []);
    assert.deepStrictEqual(fs.readdirSync(skillsDir), []);
    assert.deepStrictEqual(fs.readdirSync(root), ['atris']);
  });
});

test('a description written over several lines is read whole', () => {
  for (const mark of ['>\n  ', '>-\n  ', '|\n  ', '']) {
    const fm = parseFrontmatter(`---\nname: a\ndescription: ${mark}Write it.\n  Use when asked: weekly.\ntags: [x]\n---\n`);
    assert.deepStrictEqual([fm.description.split(/\s/).join(' '), fm.tags], ['Write it. Use when asked: weekly.', ['x']]);
  }
  assert.deepStrictEqual(parseFrontmatter('---\ndescription:\nversion:\ntags:\n- x\n---\n'), { tags: ['x'] });
});

test('fix keeps every line of the description it edits around', () => {
  for (const triggers of ['', 'triggers:\n  - weekly\n']) inSandbox((root) => {
    const file = path.join(root, 'atris', 'skills', 'a', 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: a\ndescription: >\n  Report: write it.\n  Use when asked.\n${triggers}---\n1. <b>go</b> \`<i>x</i>\`\n\n\`\`\`html\n<p>42</p>\n\`\`\`\n`);
    skillCommand('fix', 'a');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(parseFrontmatter(text).description, /^Report: write it\. Use when asked\./);
    assert.match(text, triggers ? /\ndescription: "Report.*\nversion: 1\.0\.0\n/ : /asked\.\nversion: 1\.0\.0\n/);
    assert.match(text, /1\. \[go\] `<i>x<\/i>`\n\n```html\n<p>42<\/p>\n```\n$/);
    fs.writeFileSync(file, text.replace(/\n/g, '\r\n')); // a Windows checkout
    assert.strictEqual(findAllSkills(path.dirname(path.dirname(file)))[0].frontmatter.name, 'a');
  });
});

test('delete leaves a home skill that only shares the name', () => {
  inSandbox((root, output) => {
    skillCommand('create', 'notes', '--local');
    fs.mkdirSync(path.join(root, '.claude/skills/notes'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude/skills/notes/SKILL.md'), 'my own');
    const cwd = fs.mkdirSync(path.join(root, 'p/atris'), { recursive: true }) && path.join(root, 'p');
    fs.renameSync(path.join(root, 'atris/skills'), path.join(cwd, 'atris/skills'));
    process.chdir(cwd);
    skillCommand('delete', 'notes');
    assert.strictEqual(fs.readFileSync(path.join(root, '.claude/skills/notes/SKILL.md'), 'utf8'), 'my own');
    assert.match(output.join('\n'), /Kept ~\/\.claude\/skills\/notes[^]*Removed atris\/skills\/notes/);
  });
});
