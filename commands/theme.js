// atris theme, brand themes for the whole design system. Define your colors and
// fonts once in .atris/theme.json; every deck, HTML page, and site uses them.
//
//   atris theme create        guided interview -> your own theme (alias: new)
//   atris theme edit <name>   re-run the interview to tweak an existing theme
//   atris theme init          scaffold a starter .atris/theme.json
//   atris theme list          list built-in + project themes
//   atris theme show <name>   print a resolved theme

const { collect } = require('../lib/intake-block');
const {
  mergedThemes, writeStarterTheme, loadProjectThemes, loadThemeRecipe, PROJECT_THEME_FILE,
  MOODS, MOOD_NAMES, FONT_PERSONALITIES, buildTheme, themeWarnings, upsertProjectTheme,
  resolveMode, isHex, normHex, hexToRgb,
} = require('../lib/theme');
const { THEMES: HTML_THEMES } = require('../lib/html-render');

// ---------- small terminal helpers ----------
function parseFlags(argv) {
  const flags = {}; const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-y' || a === '--yes') { flags.yes = true; continue; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith('--')) { flags[key] = next; i++; }
      else flags[key] = true;
      continue;
    }
    pos.push(a);
  }
  return { flags, pos };
}

// a colored block when we're on a real terminal, two blank cells otherwise (clean pipes)
function sw(hex) {
  const c = hexToRgb(hex);
  if (!c || !process.stdout.isTTY) return '  ';
  return `\x1b[48;2;${c.r};${c.g};${c.b}m  \x1b[0m`;
}

function printPreview(name, answers, theme) {
  const c = theme.color;
  const mode = resolveMode(answers.mood || 'editorial', answers.mode);
  console.log(`\n  ${name}  ·  ${answers.mood || 'editorial'} ${mode}`);
  const row = (label, hex) => console.log(`   ${sw(hex)} ${label.padEnd(8)} ${hex}`);
  row('bg', c.bg);
  row('ink', c.ink);
  row('accent', c.accent);
  row('accent2', c.accent2);
  console.log(`      ${theme.fonts.display} display, ${theme.fonts.body} body`);
}

// ---------- the guided interview (tasteful vocabulary) ----------
// Choices are resolved when reached, since the mood controls the mode,
// swatches and default fonts.
function themeField({ key, question }, answers, defaults) {
  const mood = MOODS[answers.mood];
  const menu = (choices, label, fallback, custom = '') => ({
    choices, fallback,
    note: ['\n' + question, ...choices.map((k, i) => '     ' + (i + 1) + '. ' + label(k))].join('\n'),
    question: '     pick 1-' + choices.length + custom + ' [' +
      (custom ? fallback : choices.indexOf(fallback) + 1) + ']: ',
  });
  if (key === 'name') {
    const fallback = defaults.name || 'brand';
    return { question: question + ' [' + fallback + ']: ', fallback };
  }
  if (key === 'mood') {
    const pick = defaults.mood || 'editorial';
    return menu(MOOD_NAMES, k => k.padEnd(10) + ' ' + MOODS[k].blurb,
      MOOD_NAMES.includes(pick) ? pick : MOOD_NAMES[0]);
  }
  if (key === 'mode') {
    if (mood.forceMode) return { fixed: mood.forceMode, note: '     (' + answers.mood + ' is ' + mood.forceMode + '-only)' };
    const fallback = defaults.mode || mood.defaultMode;
    return { question: '\n' + question + ' [' + fallback[0] + ']: ', fallback,
      parse: s => /^l/i.test(s) ? 'light' : /^d/i.test(s) ? 'dark' : '' };
  }
  if (key === 'accent') {
    const fallback = normHex(defaults.accent) || mood.swatches[0];
    return { ...menu(mood.swatches, s => sw(s) + ' ' + s, fallback, ', or paste a hex'),
      parse: s => {
        if (s && isHex(s)) return normHex(s);
        if (s) console.log("     '" + s + "' is not 1-" + mood.swatches.length + " or a hex, keeping " + fallback);
        return fallback;
      } };
  }
  const keys = Object.keys(FONT_PERSONALITIES);
  const pick = typeof defaults.fonts === 'string' ? defaults.fonts : mood.fonts;
  return menu(keys, k => k.padEnd(15) + ' ' + FONT_PERSONALITIES[k].display + ' / ' + FONT_PERSONALITIES[k].body,
    keys.includes(pick) ? pick : keys[0]);
}

async function interview(defaults = {}) {
  console.log("\n  let's make your theme. five quick choices, all changeable later.\n");
  const result = await collect(require('../lib/intake-packs.json').theme, {
    describe: (field, answers) => themeField(field, answers, defaults),
  });
  return result.ok ? result.answers : null;
}

async function confirmSave() {
  const result = await collect([{ key: 'save', question: '\n  save this theme? [enter = yes, n = cancel] ' }],
    { describe: field => ({ ...field, fallback: 'yes' }) });
  return result.ok && /^(yes|y)$/i.test(result.answers.save);
}

// shared create/edit flow. defaults seed an edit; flags override anything; interactive
// only when there's a TTY and no defining flags.
async function createFlow({ name, defaults = {}, flags }) {
  const answers = { ...defaults };
  if (flags.mood) answers.mood = flags.mood;
  if (flags.mode) answers.mode = flags.mode;
  if (flags.accent) answers.accent = flags.accent;
  if (flags.accent2) answers.accent2 = flags.accent2;
  if (flags.fonts) answers.fonts = flags.fonts;
  let themeName = name || flags.name || defaults.name || 'brand';

  const hasDefiningFlag = Boolean(flags.mood || flags.mode || flags.accent || flags.accent2 || flags.fonts || flags.name);
  const interactive = Boolean(process.stdin.isTTY) && !flags.yes && !hasDefiningFlag;

  if (interactive) {
    const r = await interview({ name: themeName, ...answers });
    if (!r) { console.log('  cancelled, nothing written.'); return 0; }
    Object.assign(answers, r);
    themeName = r.name || themeName;
  }
  themeName = String(themeName).trim() || 'brand';

  if (answers.mood && !MOODS[answers.mood]) { console.error(`  unknown mood "${answers.mood}". try: ${MOOD_NAMES.join(', ')}`); return 2; }
  if (answers.accent && !isHex(answers.accent)) { console.error(`  not a hex color: ${answers.accent}`); return 2; }
  if (answers.accent2 && !isHex(answers.accent2)) { console.error(`  not a hex color: ${answers.accent2}`); return 2; }
  if (answers.fonts && typeof answers.fonts === 'string' && !FONT_PERSONALITIES[answers.fonts]) {
    console.error(`  unknown font personality "${answers.fonts}". try: ${Object.keys(FONT_PERSONALITIES).join(', ')}`); return 2;
  }

  const theme = buildTheme(answers);
  printPreview(themeName, answers, theme);
  const warns = themeWarnings(theme);
  if (warns.length) { console.log('\n  heads up:'); warns.forEach((w) => console.log(`   ! ${w}`)); }

  if (interactive) {
    const ok = await confirmSave();
    if (!ok) { console.log('  cancelled, nothing written.\n'); return 0; }
  }

  const recipe = {
    mood: answers.mood || 'editorial',
    mode: resolveMode(answers.mood || 'editorial', answers.mode),
    accent: theme.color.accent,
    accent2: theme.color.accent2,
    fonts: typeof answers.fonts === 'string' ? answers.fonts : (MOODS[answers.mood || 'editorial'].fonts),
  };

  let res;
  try { res = upsertProjectTheme(themeName, theme, process.cwd(), recipe); }
  catch (e) { console.error(`  ${e.message}`); return 1; }

  console.log(`\n  ✓ ${res.action} theme "${res.name}" in ${PROJECT_THEME_FILE}  (${res.count} theme${res.count === 1 ? '' : 's'})`);
  console.log('    use it anywhere:');
  console.log(`      atris deck from doc.md --html --theme ${res.name}`);
  console.log(`      atris site ./docs --theme ${res.name}`);
  console.log(`    tweak it later:  atris theme edit ${res.name}\n`);
  return 0;
}

async function run(argv) {
  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === 'create' || sub === 'new') {
    const { flags, pos } = parseFlags(rest);
    return createFlow({ name: pos[0], flags });
  }

  if (sub === 'edit') {
    const { flags, pos } = parseFlags(rest);
    const name = pos[0] || flags.name;
    if (!name) { console.error('  usage: atris theme edit <name>'); return 2; }
    const existing = loadProjectThemes()[name];
    if (!existing) { console.error(`  no project theme "${name}". make one with: atris theme create ${name}`); return 2; }
    // prefer the saved recipe; otherwise seed from the resolved colors/fonts
    const recipe = loadThemeRecipe(name);
    const defaults = recipe || { accent: existing.color.accent, accent2: existing.color.accent2, fonts: existing.fonts };
    defaults.name = name;
    return createFlow({ name, defaults, flags });
  }

  if (sub === 'init') {
    const { file, already } = writeStarterTheme();
    console.log(already
      ? `\n  already exists: ${file}\n  customize it with: atris theme edit brand\n`
      : `\n  ✓ brand theme scaffolded: ${file}\n    or build one by feel:  atris theme create\n`);
    return 0;
  }

  if (sub === 'show') {
    const name = rest[0];
    const t = mergedThemes(HTML_THEMES)[name];
    if (!t) { console.error(`  unknown theme "${name}"`); return 2; }
    console.log(JSON.stringify(t, null, 2));
    return 0;
  }

  // list (default)
  const project = loadProjectThemes();
  const all = mergedThemes(HTML_THEMES);
  console.log('\n  atris themes:\n');
  for (const name of Object.keys(all)) {
    const tag = project[name] ? 'project' : 'built-in';
    console.log(`  ${sw(all[name].color.accent)} ${name.padEnd(12)} accent ${all[name].color.accent}  bg ${all[name].color.bg}  (${tag})`);
  }
  console.log(`\n  make your own by feel:  atris theme create`);
  console.log(`  themes live in ${PROJECT_THEME_FILE}. Used by deck, html, and site.\n`);
  return 0;
}

module.exports = { run };
