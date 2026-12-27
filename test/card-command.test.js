const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-card-command-'));
const originalHome = process.env.HOME;
const originalCwd = process.cwd();

// set before the module loads so nothing in it can reach the real home or repo
process.env.HOME = tmp;
process.chdir(tmp);

const { run } = require('../commands/card');

after(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// run the command with console captured; returns { code, out, err }
function runCard(argv) {
  const logs = []; const errs = [];
  const realLog = console.log; const realErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errs.push(a.join(' '));
  let code;
  try { code = run(argv); }
  finally { console.log = realLog; console.error = realErr; }
  return { code, out: logs.join('\n'), err: errs.join('\n') };
}

const outBase = (name) => path.join(tmp, name);
const readHtml = (name) => fs.readFileSync(`${outBase(name)}.html`, 'utf8');

test('help prints usage for the help word and the --help flag', () => {
  for (const argv of [['help'], ['--help']]) {
    const r = runCard(argv);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /atris card, one line of text into an on-brand image/);
    assert.match(r.out, /--kind statement\|quote\|stat/);
    assert.match(r.out, /--size og\|wide\|square\|story/);
    assert.match(r.out, /--html-only/);
    assert.strictEqual(r.err, '');
  }
  assert.deepStrictEqual(fs.readdirSync(tmp), [], 'help must not write any files');
});

test('rejects an unknown kind with exit 2 and lists the real kinds', () => {
  const r = runCard(['hello', '--kind', 'poster']);
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /unknown kind "poster"/);
  assert.match(r.err, /statement, quote, stat/);
});

test('rejects an unknown size with exit 2 and lists the real sizes', () => {
  const r = runCard(['hello', '--size', 'huge']);
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /unknown size "huge"/);
  assert.match(r.err, /og, wide, square, story/);
});

test('asks for text on statement and quote cards, and for a number on stat cards', () => {
  const noText = runCard([]);
  assert.strictEqual(noText.code, 2);
  assert.match(noText.err, /give the card some text/);

  const noQuote = runCard(['--kind', 'quote', '--by', 'someone']);
  assert.strictEqual(noQuote.code, 2);
  assert.match(noQuote.err, /give the card some text/);

  const noNumber = runCard(['--kind', 'stat', '--label', 'faster']);
  assert.strictEqual(noNumber.code, 2);
  assert.match(noNumber.err, /stat cards need --number/);

  assert.deepStrictEqual(fs.readdirSync(tmp), [], 'rejected runs must not write any files');
});

test('--html-only writes a statement card with the headline, kicker, and default og size', () => {
  const r = runCard(['Ship', 'faster', '--kicker', 'Atris launch', '--sub', 'Less waiting', '--html-only', '--out', outBase('statement')]);
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /statement card \(1200x630, theme atris\)/);
  assert.ok(r.out.includes(`${outBase('statement')}.html`));

  const html = readHtml('statement');
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<h1 class="headline">Ship faster<\/h1>/);
  assert.match(html, /<div class="kicker">Atris launch<\/div>/);
  assert.match(html, /<p class="sub">Less waiting<\/p>/);
  assert.match(html, /html,body\{width:1200px;height:630px/);
  assert.ok(!fs.existsSync(`${outBase('statement')}.png`), 'html-only must not render a png');
});

test('--size changes the card dimensions in both the message and the html', () => {
  const expected = { og: [1200, 630], wide: [1920, 1080], square: [1080, 1080], story: [1080, 1920] };
  for (const [size, [w, h]] of Object.entries(expected)) {
    const name = `size-${size}`;
    const r = runCard(['Sized', '--size', size, '--html-only', '--out', outBase(name)]);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, new RegExp(`\\(${w}x${h}, theme atris\\)`));
    assert.ok(readHtml(name).includes(`width:${w}px;height:${h}px`), `${size} html should be ${w}x${h}`);
  }
});

test('quote cards show the quote and who said it', () => {
  const r = runCard(['It just works.', '--kind', 'quote', '--by', 'a founder', '--html-only', '--out', outBase('quote')]);
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /quote card/);
  const html = readHtml('quote');
  assert.match(html, /<blockquote class="qtext">It just works\.<\/blockquote>/);
  assert.match(html, /<div class="by">a founder<\/div>/);
});

test('stat cards take the number and label from flags with no positional text', () => {
  const r = runCard(['--kind', 'stat', '--number', '10x', '--label', 'faster reviews', '--html-only', '--out', outBase('stat')]);
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /stat card/);
  const html = readHtml('stat');
  assert.match(html, /<div class="big">10x<\/div>/);
  assert.match(html, /<div class="statlabel">faster reviews<\/div>/);
});

test('--out drops a .png suffix and writes the html beside it; brand and version reach the footer', () => {
  const r = runCard(['Branded', '--brand', 'Acme & Co', '--version', 'v9.9.9', '--html-only', '--out', `${outBase('named')}.png`]);
  assert.strictEqual(r.code, 0);
  assert.ok(fs.existsSync(`${outBase('named')}.html`));
  const html = readHtml('named');
  assert.match(html, /<span class="mark">Acme &amp; Co<\/span>/);
  assert.match(html, /<span class="ver">v9\.9\.9<\/span>/);
});

test('an unknown theme falls back to the default theme instead of crashing', () => {
  const r = runCard(['Fallback', '--theme', 'no-such-theme', '--html-only', '--out', outBase('fallback')]);
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /theme atris/);
  assert.match(readHtml('fallback'), /<h1 class="headline">Fallback<\/h1>/);
});

test('HTML-only output preserves the exact extension even in a folder with spaces', () => {
  const dir = path.join(tmp, 'First task');
  fs.mkdirSync(dir);
  const target = path.join(dir, 'Saturday Market.HTML');
  const result = runCard(['Market', '--html-only', '--out', target]);
  assert.strictEqual(result.code, 0);
  assert.ok(result.out.includes(target));
  assert.deepStrictEqual(fs.readdirSync(dir), ['Saturday Market.HTML']);
  assert.ok(fs.readFileSync(target, 'utf8').includes('Market'));
});

test('a missing or incomplete screenshot cannot replace an older card or claim an export', { skip: process.platform === 'win32' }, t => {
  const previous = process.env.CHROME_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.CHROME_PATH;
    else process.env.CHROME_PATH = previous;
  });
  const file = outBase('browser');
  const base = outBase('Friday #2');
  const png = base + '.png';
  const sample = Buffer.from(require('../lib/gm-phone-icon').touchIconPng().split(',')[1], 'base64');
  process.env.CHROME_PATH = file;
  function render(body) {
    fs.writeFileSync(file, [
      '#!/usr/bin/env node',
      "const out = process.argv.find(a => a.startsWith('--screenshot=')).slice(13);",
      body,
    ].join('\n'), { mode: 0o755 });
    return runCard(['Friday', '--out', base]);
  }
  fs.writeFileSync(png, 'previous export');
  for (const code of ['', "require('fs').writeFileSync(out, 'partial')",
    "require('fs').writeFileSync(out, 'partial'); process.exit(1)"]) {
    const r = render(code);
    assert.equal(r.code, 0);
    assert.match(r.out, /png render failed/);
    assert.match(r.out, /html is ready/);
    assert.equal(fs.readFileSync(png, 'utf8'), 'previous export');
    assert.match(fs.readFileSync(base + '.html', 'utf8'), /Friday/);
  }
  const complete = "require('fs').writeFileSync(out, Buffer.from('" + sample.toString('base64') + "', 'base64')); require('fs').chmodSync(out, 0o644)";
  fs.chmodSync(png, 0o600);
  const result = render(complete);
  assert.ok(result.out.includes(png));
  assert.deepStrictEqual(fs.readFileSync(png), sample);
  assert.equal(fs.statSync(png).mode & 0o777, 0o600);

  // The destination can change while Chrome is drawing the new card.
  fs.writeFileSync(png, 'keep this version');
  const lock = "require('fs').chmodSync(" + JSON.stringify(png) + ", 0o400);";
  assert.match(render(lock + complete).out, /png render failed/);
  assert.equal(fs.readFileSync(png, 'utf8'), 'keep this version');
  assert.match(render(complete).out, /png render failed/);
  assert.equal(fs.statSync(png).mode & 0o777, 0o400);
  fs.unlinkSync(png);
  const target = outBase('private notes');
  fs.writeFileSync(target, 'keep this');
  fs.symlinkSync(target, png);
  assert.match(render(complete).out, /png render failed/);
  assert.equal(fs.readlinkSync(png), target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep this');
  assert.match(fs.readFileSync(base + '.html', 'utf8'), /Friday/);
  assert.deepStrictEqual(fs.readdirSync(tmp).filter(f => f.startsWith('.atris-card-')), []);
});

test('an incomplete or mistyped card option cannot overwrite a finished announcement', () => {
  const file = outBase('market.html');
  fs.writeFileSync(file, 'previous announcement');
  const before = fs.readdirSync(tmp);
  for (const [args, option] of [
    [['--brand', '--out', file], '--brand'],
    [['--sub', '   ', '--out', file], '--sub'],
    [['--out'], '--out'],
    [['--out='], '--out'],
    [['--brnad', 'Maple Bakery', '--out', file], '--brnad'],
    [['--html-only=false', '--out', file], '--html-only'],
    [['--size', 'constructor', '--out', file], '--size'],
  ]) {
    const result = runCard(['Saturday market', '--html-only', ...args]);
    assert.strictEqual(result.code, 2, option);
    assert.ok(result.err.includes(option), result.err);
    assert.strictEqual(result.out, '');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'previous announcement');
    assert.deepStrictEqual(fs.readdirSync(tmp), before);
  }
});

test('equals options preserve spaces, punctuation and the requested HTML filename', () => {
  const file = outBase('Maple = Bakery.html');
  const result = runCard(['Saturday market', '--html-only', '--brand=Maple Bakery', '--sub=Fresh bread = 9 AM', '--out=' + file]);
  assert.strictEqual(result.code, 0);
  assert.ok(result.out.includes(file));
  const html = fs.readFileSync(file, 'utf8');
  assert.match(html, /Maple Bakery/);
  assert.match(html, /Fresh bread = 9 AM/);
});

test('a partial HTML write leaves the previous announcement and PNG intact', t => {
  const file = outBase('previous.html');
  const png = outBase('previous.png');
  fs.writeFileSync(file, 'original HTML');
  fs.writeFileSync(png, 'original PNG');
  const before = fs.readdirSync(tmp);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, data, ...args) => {
    if (!String(data).includes('Updated market')) return write(target, data, ...args);
    write(target, 'partial HTML');
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  let result;
  try {
    result = runCard(['Updated market', '--out', png]);
  } finally {
    assert.equal(fs.readFileSync(file, 'utf8'), 'original HTML');
    assert.equal(fs.readFileSync(png, 'utf8'), 'original PNG');
    assert.deepEqual(fs.readdirSync(tmp), before);
  }
  assert.equal(result.code, 1);
  assert.equal(result.out, '');
  assert.match(result.err, /space/i);
});

test('a first card can be saved in a new folder and updated without widening permissions', () => {
  const file = outBase('weekend announcements/market.html');
  const args = ['--html-only', '--out', file];
  assert.equal(runCard(['Saturday market', ...args]).code, 0);
  assert.match(fs.readFileSync(file, 'utf8'), /Saturday market/);
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
  assert.equal(runCard(['Sunday market', ...args]).code, 0);
  assert.match(fs.readFileSync(file, 'utf8'), /Sunday market/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('an output directory cannot be replaced by a card', () => {
  const dir = outBase('folder.html');
  fs.mkdirSync(dir);
  const result = runCard(['Saturday market', '--html-only', '--out', dir]);
  assert.equal(result.code, 1);
  assert.equal(result.out, '');
  assert.match(result.err, /--out/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a folder without an output name cannot create a hidden announcement', () => {
  const folder = outBase('no-name') + path.sep;
  const result = runCard(['Saturday market', '--html-only', '--out', folder]);
  assert.equal(result.code, 2);
  assert.match(result.err, /file name/);
  assert.equal(fs.existsSync(folder), false);
});

test('saving HTML leaves a symbolic link and its target alone', { skip: process.platform === 'win32' }, () => {
  const target = outBase('notes.txt');
  const link = outBase('announcement-link.html');
  fs.writeFileSync(target, 'keep these notes');
  fs.symlinkSync(target, link);
  const result = runCard(['Saturday market', '--html-only', '--out', link]);
  assert.equal(result.code, 1);
  assert.equal(fs.readlinkSync(link), target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep these notes');
});
