// atris card, one line of text -> a beautiful, on-brand image (your theme).
//
//   atris card "Ship faster" --kind statement --theme brand --size og
//   atris card "It just works" --kind quote --by "a happy user"
//   atris card --kind stat --number "10x" --label "faster reviews"
//
// Writes an .html (always) and a .png (when headless Chrome is available).

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('node:url');
const { execFileSync, spawnSync } = require('child_process');
const { buildCard, SIZES, KINDS } = require('../lib/card');
const { makeProfileDir, removeProfileDir, headlessArgs } = require('../lib/headless-chrome');

const valueFlags = new Set(['kind', 'theme', 'size', 'sub', 'kicker', 'by', 'number', 'label', 'brand', 'version', 'out']);

function parseFlags(argv) {
  const flags = {}; const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (!arg.startsWith('--')) { pos.push(arg); continue; }
    if (arg === '--html-only') { flags.htmlOnly = true; continue; }
    if (arg === '--help') { flags.help = true; continue; }

    const equal = arg.indexOf('=');
    const key = arg.slice(2, equal < 0 ? undefined : equal);
    if (!valueFlags.has(key)) {
      const label = /^[a-z][a-z0-9-]{0,39}$/i.test(key) ? ' --' + key : '';
      return { error: 'unknown card option' + label + '. run atris help card for the available options.' };
    }
    const value = equal < 0 ? argv[++i] : arg.slice(equal + 1);
    if (!value?.trim() || (equal < 0 && value.startsWith('--'))) {
      const example = key === 'out' ? ' --out market' : key === 'brand' ? ' --brand "Maple Bakery"' : '';
      return { error: 'give --' + key + ' a value.' + (example ? ' try' + example : ' run atris help card for examples.') };
    }
    flags[key] = value;
  }
  return { flags, pos };
}

// find an installed Chrome/Chromium without adding a dependency
function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const macApps = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ];
  for (const p of macApps) if (fs.existsSync(p)) return p;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) {
    const r = spawnSync('command', ['-v', name], { shell: true, encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

// Check before starting and again after rendering. A rename can replace
// a link or read-only file even when opening it for writing would fail.
function destination(file) {
  const previous = fs.lstatSync(file, { throwIfNoEntry: false });
  if (previous) {
    if (!previous.isFile() || !(previous.mode & 0o222)) throw new Error('choose a writable file');
    fs.accessSync(file, fs.constants.W_OK);
  }
  return previous;
}

function replaceCard(staged, file) {
  const previous = destination(file);
  if (previous) fs.chmodSync(staged, previous.mode & 0o777);
  fs.renameSync(staged, file);
}

// Finish the new file beside its destination before replacing a prior
// announcement. An interrupted write must not truncate the previous copy.
function saveHtml(file, html) {
  const folder = path.dirname(file);
  if (!destination(file)) fs.mkdirSync(folder, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(folder, '.atris-card-'));
  try {
    const staged = path.join(tmp, 'card.html');
    fs.writeFileSync(staged, html, { flag: 'wx', flush: true });
    replaceCard(staged, file);
  } finally {
    removeProfileDir(tmp);
  }
}

function renderPng(chrome, html, width, height, outPng) {
  destination(outPng);
  // Keep partial output beside the destination for an atomic rename, even across mounts.
  const tmp = fs.mkdtempSync(path.join(path.dirname(outPng), '.atris-card-'));
  let profile;
  try {
    profile = makeProfileDir('atris-card-chrome-');
    const screenshot = path.join(tmp, 'card.png');
    const htmlFile = path.join(tmp, 'card.html');
    fs.writeFileSync(htmlFile, html);
    const args = headlessArgs(profile, [
      '--disable-gpu', '--hide-scrollbars',
      '--force-device-scale-factor=2',
      `--window-size=${width},${height}`,
      '--virtual-time-budget=4000',
      `--screenshot=${screenshot}`,
      pathToFileURL(htmlFile).href,
    ]);
    execFileSync(chrome, args, { stdio: 'ignore', timeout: 60000 });
    if (!fs.existsSync(screenshot) || !fs.lstatSync(screenshot).isFile()) {
      throw new Error('Chrome did not write an image');
    }
    const bytes = fs.readFileSync(screenshot);
    if (bytes.length < 57 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
        bytes.toString('ascii', 12, 16) !== 'IHDR' || bytes.subarray(-12).toString('hex') !== '0000000049454e44ae426082') {
      throw new Error('Chrome did not finish the PNG');
    }
    replaceCard(screenshot, outPng);
  } finally {
    if (profile) removeProfileDir(profile);
    removeProfileDir(tmp);
  }
}

function run(argv) {
  const { flags, pos, error } = parseFlags(argv);
  if (error) { console.error('  ' + error); return 2; }

  if (pos[0] === 'help' || flags.help) {
    console.log(`\n  atris card, one line of text into an on-brand image\n
  atris card "Your headline" [--kind statement|quote|stat] [--theme <name>] [--size og|wide|square|story]
  flags: --sub --kicker --by --number --label --brand --version --out <file.png> or --html-only --out <file.html>\n
  Make a local announcement in an empty folder. No sign-in or project setup needed.
    atris card "Saturday market" --brand "Maple Bakery" --sub "Fresh bread at 9 AM" --html-only --out market
  Open market.html in your browser to check the bakery name, event and time.
  Use --out events/market to save in a new folder. A failed HTML save keeps the previous card.

  examples:
    atris card "Design that builds itself" --kicker "Atris v3.23.0" --theme brand
    atris card "It just works." --kind quote --by "a founder" --size square
    atris card --kind stat --number "1260" --label "tests, all green"\n`);
    return 0;
  }

  if (flags.out && (flags.out.endsWith('/') || flags.out.endsWith(path.sep))) {
    console.error('  give --out a file name, for example --out market.');
    return 2;
  }
  const text = pos.join(' ').trim();
  const kind = flags.kind || 'statement';
  if (!KINDS.includes(kind)) { console.error(`  unknown kind "${kind}". try: ${KINDS.join(', ')}`); return 2; }
  if (flags.size && !Object.hasOwn(SIZES, flags.size)) { console.error(`  unknown size "${flags.size}". try --size with ${Object.keys(SIZES).join(', ')}`); return 2; }
  if (kind === 'stat' && !flags.number && !text) { console.error('  stat cards need --number (e.g. --number "10x")'); return 2; }
  if (kind !== 'stat' && !text) { console.error('  give the card some text: atris card "Your headline"'); return 2; }

  const spec = {
    kind, text, headline: text,
    theme: flags.theme, size: flags.size,
    sub: flags.sub, kicker: flags.kicker, by: flags.by,
    number: flags.number, label: flags.label,
    brand: flags.brand, version: flags.version,
  };

  let card;
  try { card = buildCard(spec); }
  catch (e) { console.error(`  could not build card: ${e.message}`); return 1; }

  const base = (flags.out ? String(flags.out).replace(/\.png$/i, '') : `card-${kind}-${card.theme}-${card.size}`);
  const outPng = path.resolve(`${base}.png`);
  const explicitHtml = flags.htmlOnly && flags.out && /\.html$/i.test(flags.out);
  const outHtml = path.resolve(explicitHtml ? flags.out : `${base}.html`);
  try {
    saveHtml(outHtml, card.html);
  } catch (err) {
    const next = ['ENOSPC', 'EDQUOT'].includes(err.code)
      ? 'free up some space and try again.'
      : 'choose a writable file with --out, for example --out market.';
    console.error('  could not save the announcement. ' + next);
    return 1;
  }

  if (flags.htmlOnly) {
    console.log(`\n  ✓ ${card.kind} card (${card.width}x${card.height}, theme ${card.theme})\n    html: ${outHtml}\n    open it, or render a png with Chrome installed.\n`);
    return 0;
  }

  const chrome = findChrome();
  if (!chrome) {
    console.log(`\n  ✓ wrote html: ${outHtml}\n    no Chrome found for png. open the html, or set CHROME_PATH and re-run.\n`);
    return 0;
  }
  try {
    renderPng(chrome, card.html, card.width, card.height, outPng);
    console.log(`\n  ✓ ${card.kind} card, ${card.width}x${card.height}, theme ${card.theme}\n    ${outPng}\n`);
    return 0;
  } catch (e) {
    console.log(`\n  ! png render failed (${e.message.split('\n')[0]})\n    html is ready: ${outHtml}\n`);
    return 0;
  }
}

module.exports = { run };
