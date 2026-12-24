// atris slop, deterministic frontend-slop detector (no LLM).
//
// Steal-from-Impeccable, the Atris way: makes "looks AI-generated" concrete and
// CHECKABLE. A failure is a fact (file:line + rule), not a taste opinion, so it
// drops straight into the autopilot/review verification gate and CI. Each finding
// is the seed of a typed lesson; the ruleset is meant to GROW from lessons.md
// rather than be hand-curated forever.
//
// Zero external deps (Node built-ins only), repo contract.
//
// Usage:
//   atris slop detect [path...]      # scan one or more files or dirs (default: .)
//   atris slop detect src/ --json   # machine output for CI / the loop
//   atris slop detect src/ --quiet  # only print the summary line
//
//   atris slop detect --kind email draft.txt   # precise rules by kind (lib/slop-kinds.js)
//
// Exit code: 0 = clean, 1 = slop found, 2 = bad usage. CI/PR gates read this.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const escapeRegExp = require('../lib/escape-regexp');
const { KINDS, rulesForKind, scanText, walkKind } = require('../lib/slop-kinds');

const SCAN_EXTS = new Set(['.css', '.scss', '.sass', '.less', '.tsx', '.jsx', '.ts', '.js', '.mjs', '.html', '.vue', '.svelte', '.astro',
  '.md', '.mdx', '.txt']); // prose too: the voice doctrine (em-dash, hype-copy) is enforceable, not just advice
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.astro', 'coverage', '.cache', 'out', 'vendor']);

// Each rule is deterministic: a regex + a one-line why. severity drives the icon.
// Kept high-precision on purpose, a noisy gate gets muted, and a muted gate is dead.
const RULES = [
  { id: 'ai-gradient-text', sev: 'error',
    re: /(text-transparent[^"'`]{0,40}bg-clip-text|bg-clip-text[^"'`]{0,40}text-transparent|-webkit-text-fill-color:\s*transparent|background-clip:\s*text)/i,
    why: 'gradient-filled text headline: the #1 generated-look tell' },
  { id: 'ai-purple-gradient', sev: 'error',
    re: /((from|via|to)-(purple|violet|indigo|fuchsia)-\d{2,3}\b|linear-gradient\([^)]*(#6366f1|#8b5cf6|#a855f7|#7c3aed|#4f46e5|\bpurple\b|\bviolet\b|\bindigo\b))/i,
    why: 'purple/indigo gradient: default "AI startup" palette' },
  { id: 'rainbow-gradient', sev: 'warn',
    re: /\bfrom-([a-z]+)-(?:[3-6]00)\b[^"'`]{0,60}\bto-(?!\1-)([a-z]+)-(?:[3-6]00)\b/i,
    why: 'saturated two-color gradient fill across different hues (pink to orange, blue to cyan): the rainbow CTA reflex; use one solid brand color' },
  { id: 'ai-indigo-brand', sev: 'warn',
    re: /(#6366f1|#4f46e5|#4338ca|(?:bg|text|border|from|to|ring)-indigo-(?:500|600|700)\b)/i,
    why: 'canonical AI indigo used as brand color' },
  { id: 'glassmorphism', sev: 'warn',
    re: /(backdrop-blur(?:-\w+)?\b|backdrop-filter:\s*blur)/i,
    why: 'glassmorphism (frosted blur): overused default' },
  { id: 'over-rounding', sev: 'warn',
    re: /(rounded-(?:3xl|\[(?:[2-9]\d?|1\d\d)(?:px|rem)\])|border-radius:\s*(?:2[4-9]|[3-9]\d|\d{3})px|border-radius:\s*(?:[2-9](?:\.\d+)?)rem)/i,
    why: 'over-rounded corners (>=24px / rounded-3xl)' },
  { id: 'mega-shadow', sev: 'warn',
    re: /(shadow-2xl\b|box-shadow:\s*0\s+\d{2,}px)/i,
    why: 'oversized generic drop shadow (depth-by-blur)' },
  { id: 'colored-glow-shadow', sev: 'warn',
    re: /\bshadow-(?:indigo|violet|purple|fuchsia|blue|sky|cyan|pink|rose|emerald|green|teal)-(?:400|500|600)(?:\/\d{1,3})?\b/i,
    why: 'colored glowing drop shadow under a button (shadow-<hue>-500): the neon-glow AI reflex; keep shadows soft and neutral' },
  { id: 'side-stripe-card', sev: 'warn',
    re: /border-(?:left|l)-(?:4|8|\[\d+px\])\b|border-left:\s*[3-9]px\s+solid/i,
    why: 'accent side-stripe on a card: generated layout reflex' },
  { id: 'transition-all', sev: 'warn',
    re: /\btransition-all\b|transition:\s*all\b/i,
    why: 'transition-all: animate-everything laziness, not intent' },
  { id: 'pulse-animation', sev: 'warn',
    re: /animation:[^;]*\binfinite\b|@keyframes\s+(pulse|ping|blink|glow|throb)\b|\banimate-(pulse|ping|bounce)\b/i,
    why: 'looping pulse/ping/glow animation: distracting live-status reflex' },
  { id: 'hover-lift', sev: 'warn',
    re: /\bhover:(?:-translate-y-(?:0\.5|[1-9]\d?)|scale-1(?:1[0-9]|[2-9]\d))\b/,
    why: 'card lifts/over-grows on hover (translate-y shift or scale past 1.05): the generated-card reflex; keep hover scale subtle and never shift content' },
  { id: 'decorative-blur-blob', sev: 'warn',
    re: /\bblur-3xl\b|filter:\s*blur\(\s*(?:6[4-9]|[7-9]\d|\d{3,})px\)/i,
    why: 'giant blurred gradient orb behind the hero (blur-3xl / 64px+ blur): the AI aurora-blob background reflex' },
  { id: 'noise-grain-overlay', sev: 'warn',
    re: /\bfeTurbulence\b|\bfractalNoise\b/i,
    why: 'svg turbulence-noise used as a decorative grain/film texture overlay: the generated-look grain reflex' },
  { id: 'dark-hero-gradient', sev: 'warn',
    re: /\b(?:from|via)-(?:slate|gray|zinc|neutral|stone)-9(?:00|50)\b[^"'`]{0,80}\bto-(?:black|(?:slate|gray|zinc|neutral|stone)-950)\b/i,
    why: 'near-black slate/gray hero gradient fading to black: the dark premium SaaS template look' },
  { id: 'eyebrow-caps', sev: 'warn',
    re: /text-transform:\s*uppercase\b|\buppercase\b[^"'`]{0,30}tracking-|tracking-[^"'`]{0,30}\buppercase\b/i,
    why: 'tracked all-caps eyebrow/label: dated reflex; use sentence case' },
  { id: 'decorative-emoji', sev: 'warn',
    re: /[✨\u{1F680}\u{1F4A1}\u{1F525}\u{1F389}⚡\u{1F31F}\u{1FA84}\u{1F4AB}\u{1F44B}]/u,
    why: 'decorative emoji in UI copy' },
  { id: 'em-dash', sev: 'warn',
    re: /\u2014/,
    fix: (s) => s.replace(/\s*\u2014\s*/g, ', '), // safe deterministic repair (prose)
    why: 'em dash: a top AI-writing tell; use a comma, colon, or period' },
  { id: 'hype-copy', sev: 'error',
    re: /\b(boost your productivity|supercharge|unleash|game[- ]?chang(?:er|ing)|seamlessly|effortlessly|revolutioniz(?:e|ing)|take your .{1,30} to the next level|elevate your|cutting[- ]edge|powered by ai|next[- ]generation)\b/i,
    why: 'hype/marketing slop phrase: say the specific thing instead' },
  { id: 'kicker-dot-caps', sev: 'error',
    re: /[●◉]\s*[A-Z][A-Z0-9]+(?:\s+[A-Z0-9]+)*\b/,
    notFiles: /\.(md|mdx|txt)$/i, // prose/wireframe docs use ● as radio buttons and transport glyphs
    why: 'dot char + all-caps label: the status-dot eyebrow kicker, the #1 banned hero pattern' },
  { id: 'comma-join', sev: 'warn',
    re: /,\s+(?:and|but|so)\b/i,
    onlyFiles: /\.(md|mdx|txt)$/i,
    skipCode: true, // prose only: fenced blocks and inline `code` can keep their commas
    fix: (s) => s.replace(/,(\s+)(and|but|so)\b/gi, '$1$2'),
    why: 'comma before a joining word: drop the comma or start a new sentence' },
];

// Pair rules: two regexes that must BOTH hit within a small line window. Catches
// composites that span JSX lines (a dot element on one line, its label on the next).
const PAIR_RULES = [
  { id: 'hero-kicker', sev: 'error', span: 4,
    a: /rounded-full[^"'`]{0,80}\b[wh]-(?:1(?:\.5)?|2(?:\.5)?|3)\b|\b[wh]-(?:1(?:\.5)?|2(?:\.5)?|3)\b[^"'`]{0,80}rounded-full/i,
    b: /font-mono|tracking-(?:wide(?:r|st)?|\[)|text-\[?1[01]px|letter-spacing:\s*0?\.\d/i,
    why: 'tiny status dot next to a small mono/tracked kicker label: banned hero-kicker composite' },
  { id: 'pastel-icon-tile', sev: 'warn', span: 2,
    a: /\bbg-(?:indigo|violet|purple|fuchsia|blue|sky|cyan|teal|emerald|green|lime|amber|orange|rose|pink|red)-(?:50|100)\b/i,
    b: /\brounded(?:-(?:sm|md|lg|xl|2xl))?\b[^"'`]{0,80}\b(?:size-|[wh]-)(?:8|9|10|11|12|14|16)\b|\b(?:size-|[wh]-)(?:8|9|10|11|12|14|16)\b[^"'`]{0,80}\brounded(?:-(?:sm|md|lg|xl|2xl))?\b/i,
    why: 'pastel-tinted rounded icon tile (small light-100 square holding an icon): the generated feature-card reflex' },
];

const ICON = { error: '✗', warn: '⚠' }; // ✗  ⚠

const PROJECT_RULES_FILE = path.join('.atris', 'slop.rules.json');

// A rules file people edit by hand. One that is there and does not parse stops
// the command: it is never read as "no rules" and never written over.
function readRulesFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { return JSON.parse(text); } catch (e) {
    throw new Error(`${path.relative(process.cwd(), file)} is not valid JSON, so nothing was checked or changed. fix it first (${e.message.split('\n')[0]})`);
  }
}

// Compounding: projects grow their own anti-slop ruleset in .atris/slop.rules.json.
// Each entry: { id, pattern, flags?, why?, sev? }. Loaded on top of the built-ins.
function loadProjectRules(root = process.cwd()) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, PROJECT_RULES_FILE), 'utf8'));
    const arr = Array.isArray(raw) ? raw : (raw.rules || []);
    return arr.map((r) => {
      if (!r || !r.id || !r.pattern || r.kind) return null; // a rule with a kind runs only under --kind
      let re; try { re = new RegExp(r.pattern, r.flags || 'i'); } catch { return null; }
      return { id: r.id, sev: r.sev === 'error' ? 'error' : 'warn', re, why: r.why || r.id, project: true };
    }).filter(Boolean);
  } catch { return []; }
}

function addProjectRule(rule, root = process.cwd()) {
  const file = path.join(root, PROJECT_RULES_FILE);
  const raw = readRulesFile(file) || [];
  let arr = Array.isArray(raw) ? raw : (raw.rules || []);
  arr = arr.filter((r) => r.id !== rule.id);
  arr.push(rule);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(arr, null, 2) + '\n');
  return file;
}

// Map<absFile, Set<changedLineNumber>> from the working-tree (or --cached) git diff.
function gitChangedLines(staged, cwd = process.cwd(), range = null, env = process.env) {
  const map = new Map();
  let out;
  let up;
  try {
    // Names in a diff start at the top of the repo, also in a subfolder.
    up = execFileSync('git', ['rev-parse', '--show-cdup'], { encoding: 'utf8', cwd, env, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    // The person's own diff settings and tools would change the shape read below.
    out = execFileSync('git', ['-c', 'core.quotepath=off', 'diff', '--no-ext-diff', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', ...(staged ? ['--cached'] : []), ...(range ? [range] : [])], { encoding: 'utf8', cwd, env, maxBuffer: Infinity });
  }
  catch { return map; }
  let cur = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) { cur = null; continue; }
    const f = line.match(/^\+\+\+ b\/(.+?)\t?$/); // git ends a name that holds a space with a tab
    if (f) { cur = path.resolve(cwd, up, f[1]); map.set(cur, map.get(cur) || new Set()); continue; }
    const h = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (h && cur) { const start = +h[1], count = h[2] != null ? +h[2] : 1; for (let i = 0; i < count; i++) map.get(cur).add(start + i); }
  }
  return map;
}

// What the commit will hold. The file on disk can already differ from it.
function stagedText(file) {
  try {
    return execFileSync('git', ['show', `:./${path.relative(process.cwd(), file).split(path.sep).join('/')}`], { encoding: 'utf8', maxBuffer: Infinity, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
}

// Install a pre-commit hook that gates staged changes through `atris slop detect --staged`.
// Idempotent and non-destructive: appends a marked block, skips gracefully if atris is absent.
function installHook(root = process.cwd()) {
  if (!fs.existsSync(path.join(root, '.git'))) throw new Error('not a git repo (no .git here)');
  const hookDir = path.join(root, '.git', 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  const hookPath = path.join(hookDir, 'pre-commit');
  const marker = '# atris slop gate';
  let content = '';
  try { content = fs.readFileSync(hookPath, 'utf8'); } catch {}
  if (content.includes(marker)) return { hookPath, already: true };
  if (!content) content = '#!/bin/sh\n';
  if (!content.endsWith('\n')) content += '\n';
  content += `\n${marker}\nif command -v atris >/dev/null 2>&1; then atris slop detect --staged --quiet || exit 1; fi\n`;
  fs.writeFileSync(hookPath, content);
  fs.chmodSync(hookPath, 0o755);
  return { hookPath, already: false };
}

// Apply every fixable rule's safe transform in place. Returns { fixedCount, fixedFiles }.
function applyFixes(files, rules) {
  const fixable = rules.filter((r) => typeof r.fix === 'function');
  let fixedCount = 0; const fixedFiles = [];
  for (const file of files) {
    let text; try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const lines = text.split('\n');
    let touched = false;
    const fenced = fixable.some((r) => r.skipCode) ? fencedLines(lines) : null;
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      for (const r of fixable) {
        if (!ruleApplies(r, file)) continue;
        if (r.skipCode && fenced[i]) continue;
        const target = r.skipCode ? line.replace(/`[^`]*`/g, 'code') : line;
        if (r.re.test(target)) {
          const nl = r.skipCode
            ? line.split(/(`[^`]*`)/).map((seg, k) => (k % 2 ? seg : r.fix(seg))).join('')
            : r.fix(line);
          if (nl !== line) { line = nl; fixedCount++; }
        }
      }
      if (line !== lines[i]) { lines[i] = line; touched = true; }
    }
    if (touched) { fs.writeFileSync(file, lines.join('\n')); fixedFiles.push(file); }
  }
  return { fixedCount, fixedFiles };
}

function walk(target, out) {
  let stat;
  try { stat = fs.statSync(target); } catch { return out; }
  if (stat.isFile()) {
    if (SCAN_EXTS.has(path.extname(target))) out.push(target);
    return out;
  }
  if (stat.isDirectory()) {
    if (SKIP_DIRS.has(path.basename(target))) return out;
    for (const name of fs.readdirSync(target)) {
      if (name.startsWith('.') && name !== '.') continue;
      walk(path.join(target, name), out);
    }
  }
  return out;
}

function fencedLines(lines) {
  let inside = false;
  return lines.map((line) => {
    if (line.trimStart().startsWith('```')) { inside = !inside; return true; }
    return inside;
  });
}

// Rule gate shared by scanFile and applyFixes: file-type scoping (notFiles,
// onlyFiles) and, for rules marked skipCode, fenced blocks and inline code.
function ruleApplies(rule, file) {
  if (rule.notFiles && rule.notFiles.test(file)) return false;
  if (rule.onlyFiles && !rule.onlyFiles.test(file)) return false;
  return true;
}

function scanFile(file, rules = RULES, pairRules = PAIR_RULES, text = null) {
  const findings = [];
  if (text === null) try { text = fs.readFileSync(file, 'utf8'); } catch { return findings; }
  const lines = text.split('\n');
  const fenced = rules.some((r) => r.skipCode) ? fencedLines(lines) : null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of rules) {
      if (!ruleApplies(rule, file)) continue;
      if (rule.skipCode && fenced[i]) continue;
      const target = rule.skipCode ? line.replace(/`[^`]*`/g, 'code') : line;
      const m = rule.re.exec(target);
      if (m) {
        findings.push({
          file, line: i + 1, rule: rule.id, sev: rule.sev, why: rule.why,
          snippet: m[0].trim().slice(0, 48),
        });
      }
    }
  }
  for (const pr of pairRules) {
    for (let i = 0; i < lines.length; i++) {
      if (!pr.a.test(lines[i])) continue;
      const lo = Math.max(0, i - pr.span), hi = Math.min(lines.length - 1, i + pr.span);
      for (let j = lo; j <= hi; j++) {
        if (pr.b.test(lines[j])) {
          findings.push({
            file, line: i + 1, rule: pr.id, sev: pr.sev, why: pr.why,
            snippet: lines[i].trim().slice(0, 48),
          });
          break;
        }
      }
    }
  }
  return findings;
}

// Programmatic scanner for landing gates. Callers provide the exact candidate
// paths, so this never widens into a repo scan. An optional changed-lines map
// keeps branch-diff gates on the lines the candidate actually added or edited.
function scanPaths(targets, options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const rules = options.rules || RULES.concat(loadProjectRules(root));
  const pairRules = options.pairRules || PAIR_RULES;
  const changedLines = options.changedLines instanceof Map ? options.changedLines : null;
  const seen = new Set();
  const files = [];
  for (const target of Array.isArray(targets) ? targets : [targets]) {
    if (!target) continue;
    for (const file of walk(path.resolve(root, target), [])) {
      const absolute = path.resolve(file);
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      files.push(absolute);
    }
  }
  let findings = files.flatMap((file) => scanFile(file, rules, pairRules));
  if (changedLines) {
    findings = findings.filter((finding) => {
      const lines = changedLines.get(path.resolve(finding.file));
      return lines && lines.has(finding.line);
    });
  }
  return { root, files, findings };
}

// Value of a flag that takes one argument (`--kind email`), or null.
function flagValue(argv, name) {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1] != null ? argv[i + 1] : '';
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : null;
}

// Positional words, leaving out the values of flags that take one.
function positionalArgs(argv, valueFlags = ['--kind', '--subject', '--sev', '--said']) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (valueFlags.includes(argv[i])) { i++; continue; }
    if (argv[i] === '-' || !argv[i].startsWith('-')) out.push(argv[i]);
  }
  return out;
}

// `atris slop detect --kind customer-copy|email|screen <paths|->`: precise rules for
// words customers read, first emails and screens. Errors exit 1, warnings do not.
function detectKind(argv, kind) {
  const json = argv.includes('--json');
  const quiet = argv.includes('--quiet');
  if (!KINDS.includes(kind)) {
    console.error(`  --kind is one of ${KINDS.join(', ')}`);
    return 2;
  }
  const subject = flagValue(argv, '--subject');
  const targets = positionalArgs(argv);
  if (!targets.length) {
    console.error(`  usage: atris slop detect --kind ${kind} <file|dir|-> [--json]`);
    return 2;
  }
  const docs = [];
  for (const target of targets) {
    if (target === '-') {
      let text = '';
      try { text = fs.readFileSync(0, 'utf8'); } catch {}
      docs.push({ label: '-', text });
      continue;
    }
    const files = walkKind(path.resolve(target), kind, []);
    if (!files.length && !fs.existsSync(target)) { console.error(`  not found: ${target}`); return 2; }
    for (const file of files) {
      let text; try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      docs.push({ label: path.relative(process.cwd(), file) || file, text });
    }
  }
  const findings = [];
  const components = {};
  for (const doc of docs) {
    const res = scanText(doc.text, doc.label, kind, { subject });
    findings.push(...res.findings);
    if (res.components) components[doc.label] = res.components;
  }
  const errors = findings.filter((f) => f.level === 'error').length;
  const warnings = findings.length - errors;
  const code = errors ? 1 : 0;
  if (json) {
    console.log(JSON.stringify({
      ok: errors === 0, kind, scanned: docs.length, errors, warnings, findings,
      ...(kind === 'screen' ? { components } : {}),
    }, null, 2));
    return code;
  }
  if (!quiet && findings.length) {
    console.log('');
    const w = Math.max(...findings.map((f) => `${f.file}:${f.line}`.length));
    for (const f of findings) {
      console.log(`  ${ICON[f.level]} ${`${f.file}:${f.line}`.padEnd(w)}  ${f.rule.padEnd(24)} ${f.why}: "${f.text}"`);
    }
  }
  if (errors) console.log(`\n  ${errors} error${errors === 1 ? '' : 's'}${warnings ? `, ${warnings} warning${warnings === 1 ? '' : 's'}` : ''} as ${kind} · exit 1\n`);
  else console.log(`\n  ✓ ${kind}: no errors in ${docs.length} file${docs.length === 1 ? '' : 's'}${warnings ? ` (${warnings} warning${warnings === 1 ? '' : 's'})` : ''} · exit 0\n`);
  return code;
}

function detect(argv) {
  const kind = flagValue(argv, '--kind');
  if (kind !== null) return detectKind(argv, kind);
  const json = argv.includes('--json');
  const quiet = argv.includes('--quiet');
  const doFix = argv.includes('--fix');
  const staged = argv.includes('--staged');
  const diffMode = staged || argv.includes('--diff');
  const rules = RULES.concat(loadProjectRules());

  // pick the file set: a git diff (changed files) or a path walk
  let files, changed = null;
  if (diffMode) {
    changed = gitChangedLines(staged);
    files = [...changed.keys()].filter((f) => SCAN_EXTS.has(path.extname(f)) && (staged || fs.existsSync(f)));
  } else {
    let targets = argv.filter((a) => !a.startsWith('-'));
    if (!targets.length) targets = ['.'];
    const missing = targets.find((target) => !fs.existsSync(target));
    if (missing !== undefined) { console.error(`  not found: ${missing}`); return 2; }
    const seen = new Set();
    files = [];
    for (const target of targets) {
      for (const f of walk(path.resolve(target), [])) {
        if (!seen.has(f)) { seen.add(f); files.push(f); }
      }
    }
  }

  let fixed = null;
  if (doFix) {
    fixed = applyFixes(files, rules);
    if (!json && fixed.fixedCount) {
      console.log(`\n  ✎ fixed ${fixed.fixedCount} tell${fixed.fixedCount === 1 ? '' : 's'} in ${fixed.fixedFiles.length} file${fixed.fixedFiles.length === 1 ? '' : 's'}`);
    }
  }

  let findings = files.flatMap((f) => scanFile(f, rules, PAIR_RULES, staged && !doFix ? stagedText(f) : null));
  if (diffMode && changed) findings = findings.filter((f) => changed.get(f.file) && changed.get(f.file).has(f.line));
  const errors = findings.filter((f) => f.sev === 'error').length;

  if (json) {
    console.log(JSON.stringify({
      ok: findings.length === 0, scanned: files.length,
      mode: diffMode ? (staged ? 'staged' : 'diff') : 'path',
      fixed: fixed ? fixed.fixedCount : 0,
      slop: findings.length, errors,
      findings: findings.map((f) => ({ ...f, file: path.relative(process.cwd(), f.file) })),
    }, null, 2));
    return findings.length ? 1 : 0;
  }

  const rel = (f) => path.relative(process.cwd(), f);
  if (!quiet) {
    if (!findings.length) {
      console.log(`\n  ✓ clean, no slop tells in ${files.length} file${files.length === 1 ? '' : 's'}`);
    } else {
      console.log('');
      const w = Math.max(...findings.map((f) => `${rel(f.file)}:${f.line}`.length));
      for (const f of findings) {
        const loc = `${rel(f.file)}:${f.line}`.padEnd(w);
        console.log(`  ${ICON[f.sev]} ${loc}  ${f.rule.padEnd(20)} ${f.why}`);
      }
    }
  }
  if (findings.length) {
    console.log(`\n  ${findings.length} slop tell${findings.length === 1 ? '' : 's'} (${errors} error) · exit 1\n`);
  } else if (quiet) {
    console.log(`  ✓ clean · exit 0`);
  }
  return findings.length ? 1 : 0;
}

// --- dead-code detector: `atris slop dead` ------------------------------------
// Dead code is slop too. Deterministic require-graph reachability: BFS from the
// package entrypoints (package.json bin/scripts, bin/, scripts/) over static
// require()/import edges. A JS file nothing reaches AND nothing names is dead.
// Safety net for dynamic dispatch: any file whose basename appears as a string
// literal anywhere in the repo is treated as referenced (protects --legacy
// loops, docs-driven loading, and require(path.join(...)) patterns).

const REQUIRE_RE = /require\(\s*['"]([^'"]+)['"]\s*\)|(?:^|\n)\s*(?:import|export)\s[^'"\n]*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function listJsFiles(dir, out = []) {
  let names; try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
    const p = path.join(dir, name);
    let st; try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory()) listJsFiles(p, out);
    else if (/\.(js|mjs|cjs)$/.test(name)) out.push(p);
    else if (!name.includes('.') && st.isFile() && isNodeScript(p)) out.push(p); // extensionless node scripts (bin entries, `ax`) consume exports too
  }
  return out;
}

function isNodeScript(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(80);
    const n = fs.readSync(fd, buf, 0, 80, 0);
    fs.closeSync(fd);
    const head = buf.toString('utf8', 0, n);
    return head.startsWith('#!') && head.includes('node');
  } catch { return false; }
}

// Resolve a relative specifier from `fromFile` to an absolute file path, or null.
function resolveSpec(spec, fromFile) {
  if (!spec || !spec.startsWith('.')) return null; // bare specifiers = node builtins/deps
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const cand of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, 'index.js')]) {
    try { if (fs.statSync(cand).isFile()) return cand; } catch {}
  }
  return null;
}

function requireEdges(file) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const edges = [];
  let m;
  REQUIRE_RE.lastIndex = 0;
  while ((m = REQUIRE_RE.exec(text))) {
    const resolved = resolveSpec(m[1] || m[2] || m[3], file);
    if (resolved) edges.push(resolved);
  }
  return edges;
}

// Entrypoints: package.json bin values, node-invoking scripts, bin/, scripts/.
function deadEntrypoints(root) {
  const entries = new Set();
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const bins = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin || {});
    for (const b of bins) { const p = path.resolve(root, b); if (fs.existsSync(p)) entries.add(p); }
    for (const cmd of Object.values(pkg.scripts || {})) {
      for (const ref of String(cmd).match(/[\w./-]+\.(?:js|mjs|cjs)\b/g) || []) {
        const p = path.resolve(root, ref); if (fs.existsSync(p)) entries.add(p);
      }
    }
  } catch {}
  for (const dir of ['bin', 'scripts']) listJsFiles(path.join(root, dir)).forEach((f) => entries.add(f));
  return entries;
}

function findDeadCode(root = process.cwd(), opts = {}) {
  root = path.resolve(root);
  const scanDirs = (opts.dirs || ['commands', 'lib']).map((d) => path.join(root, d));
  const candidates = scanDirs.flatMap((d) => listJsFiles(d));
  if (!candidates.length) return { root, candidates: 0, dead: [], testOnly: [] };

  // 1) reachability BFS from entrypoints over static edges. A file that runs
  //    itself when started directly (`node lib/x.js`, guarded by
  //    `require.main === module`) is an entrypoint too, even if only a test
  //    imports it.
  const reached = new Set();
  const runsItself = (f) => {
    try { return /\brequire\.main\s*===\s*module\b/.test(fs.readFileSync(f, 'utf8')); } catch { return false; }
  };
  const queue = [...deadEntrypoints(root), ...candidates.filter(runsItself)];
  while (queue.length) {
    const f = queue.pop();
    if (reached.has(f)) continue;
    reached.add(f);
    queue.push(...requireEdges(f));
  }

  // 2) test reachability (a file only tests import = suspicious, not proven dead)
  const testReached = new Set();
  const tq = listJsFiles(path.join(root, 'test'));
  while (tq.length) {
    const f = tq.pop();
    if (testReached.has(f)) continue;
    testReached.add(f);
    tq.push(...requireEdges(f));
  }

  // 3) string-mention safety net: basename (sans ext) named as a string literal
  //    outside itself. Split by scope: a mention in a NON-test file (prod code, a
  //    bin entry like `ax`) means the file is dynamically dispatched, e.g.
  //    require(path.join(__dirname, 'lib', 'permission-grants.js')), and is
  //    genuinely reachable even though the static edge parser and the test BFS
  //    can't see the edge. That must outrank the test-only classification, or a
  //    live feature imported by both `ax` and a test reads as "feature gone".
  const testDir = path.join(root, 'test');
  const isTestFile = (f) => f === testDir || f.startsWith(testDir + path.sep);
  const allRepoJs = [...new Set([...listJsFiles(root)])];
  const mentionedBy = (file, predicate) => {
    const stem = path.basename(file).replace(/\.(js|mjs|cjs)$/, '');
    const re = new RegExp(`['"\`/]${escapeRegExp(stem)}(?:\\.js)?['"\`]`);
    return allRepoJs.some((f) => {
      if (f === file || !predicate(f)) return false;
      try { return re.test(fs.readFileSync(f, 'utf8')); } catch { return false; }
    });
  };
  const mentionedInProd = (file) => mentionedBy(file, (f) => !isTestFile(f));
  const mentioned = (file) => mentionedBy(file, () => true);

  const dead = [], testOnly = [];
  for (const c of candidates) {
    if (reached.has(c)) continue;
    if (mentionedInProd(c)) continue; // dynamically dispatched from prod (e.g. the `ax` bin), reachable
    if (testReached.has(c)) { testOnly.push(c); continue; }
    if (mentioned(c)) continue; // docs-driven / other dynamic dispatch, not provably dead
    dead.push(c);
  }
  return { root, candidates: candidates.length, dead: dead.sort(), testOnly: testOnly.sort() };
}

// Orphaned exports: names a module exports that no other file ever mentions.
// Word-boundary search across every other JS file keeps this high-precision:
// a name used anywhere (import, dynamic access, test, doc string) never flags.
function exportedNames(file) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const names = new Set();
  // module.exports = { a, b: c, ... }, shorthand entries and keys
  const block = text.match(/module\.exports\s*=\s*\{([\s\S]*?)\n\}/);
  if (block) {
    for (const line of block[1].split('\n')) {
      const m = line.match(/^\s*([A-Za-z_$][\w$]*)\s*[,:]?\s*(?:\/\/.*)?$/) || line.match(/^\s*([A-Za-z_$][\w$]*)\s*:/);
      if (m) names.add(m[1]);
    }
  }
  // exports.foo = / module.exports.foo =
  for (const m of text.matchAll(/(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) names.add(m[1]);
  return [...names];
}

function findOrphanedExports(root, files, allRepoJs) {
  const texts = new Map();
  const readText = (f) => {
    if (!texts.has(f)) { try { texts.set(f, fs.readFileSync(f, 'utf8')); } catch { texts.set(f, ''); } }
    return texts.get(f);
  };
  // Token index instead of a per-name regex pass over every file: one read +
  // tokenize per file, then O(1) name lookups. The regex version took nearly a
  // minute on this repo, which kept this detector out of the landing gate.
  // Identifiers split on `$` so `foo` still matches inside `foo$bar`, matching
  // the old \b semantics; the rare `$`-carrying name falls back to the regex.
  const tokens = new Map();
  const tokensOf = (f) => {
    if (!tokens.has(f)) tokens.set(f, new Set(readText(f).match(/[A-Za-z0-9_]+/g) || []));
    return tokens.get(f);
  };
  const orphans = [];
  for (const file of files) {
    for (const name of exportedNames(file)) {
      if (name.length < 4) continue; // generic short names drown in noise either way
      const usesRegex = name.includes('$');
      const re = usesRegex ? new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\b`) : null;
      const used = allRepoJs.some((f) => f !== file
        && (usesRegex ? re.test(readText(f)) : tokensOf(f).has(name)));
      if (!used) orphans.push({ file, name });
    }
  }
  return orphans;
}

function deadCommand(argv) {
  const json = argv.includes('--json');
  const withExports = argv.includes('--exports');
  const root = argv.find((a) => !a.startsWith('-')) || '.';
  const res = findDeadCode(root);
  const rel = (f) => path.relative(res.root, f);

  let orphans = null;
  if (withExports && res.candidates) {
    const scanDirs = ['commands', 'lib'].map((d) => path.join(res.root, d));
    const files = scanDirs.flatMap((d) => listJsFiles(d));
    orphans = findOrphanedExports(res.root, files, listJsFiles(res.root));
  }

  const bad = res.dead.length + (orphans ? orphans.length : 0);
  if (json) {
    console.log(JSON.stringify({
      ok: bad === 0, candidates: res.candidates,
      dead: res.dead.map(rel), test_only: res.testOnly.map(rel),
      ...(orphans ? { orphaned_exports: orphans.map((o) => ({ file: rel(o.file), name: o.name })) } : {}),
    }, null, 2));
    return bad ? 1 : 0;
  }
  if (!bad && !res.testOnly.length) {
    console.log(`\n  ✓ no dead code, all ${res.candidates} files reachable from the entrypoints\n`);
    return 0;
  }
  console.log('');
  for (const f of res.dead) console.log(`  ✗ ${rel(f).padEnd(40)} unreachable and unreferenced, delete it`);
  for (const f of res.testOnly) console.log(`  ⚠ ${rel(f).padEnd(40)} only tests import it, feature gone, test lingers?`);
  if (orphans) for (const o of orphans) console.log(`  ⚠ ${`${rel(o.file)} → ${o.name}`.padEnd(40)} exported but nothing anywhere names it, drop the export entry`);
  const parts = [`${res.dead.length} dead`, `${res.testOnly.length} test-only`];
  if (orphans) parts.push(`${orphans.length} orphaned export${orphans.length === 1 ? '' : 's'}`);
  console.log(`\n  ${parts.join(', ')} of ${res.candidates} files · exit ${bad ? 1 : 0}\n`);
  return bad ? 1 : 0;
}

function slopCommand(argv) {
  let sub = argv[0];
  if (sub === 'dead') return deadCommand(argv.slice(1));
  if (sub === '-h' || sub === '--help') sub = 'help';
  if (!['help', 'hook', 'install-hook'].includes(sub)) {
    try { readRulesFile(path.join(process.cwd(), PROJECT_RULES_FILE)); } catch (e) { console.error(`  ${e.message}`); return 2; }
  }
  if (!sub || sub === 'detect' || sub.startsWith('-') || !['detect', 'rules', 'help', 'hook', 'install-hook'].includes(sub)) {
    // default + `detect`: scan. Bare `atris slop` scans cwd too.
    const rest = sub === 'detect' ? argv.slice(1) : argv;
    return detect(rest);
  }
  if (sub === 'hook' || sub === 'install-hook') {
    try {
      const { hookPath, already } = installHook();
      console.log(already
        ? `\n  already installed: ${path.relative(process.cwd(), hookPath)}\n`
        : `\n  ✓ slop pre-commit gate installed: ${path.relative(process.cwd(), hookPath)}\n    every commit now runs: atris slop detect --staged\n`);
      return 0;
    } catch (e) { console.error(`  ${e.message}`); return 2; }
  }

  if (sub === 'rules') {
    const kind = flagValue(argv, '--kind');
    if (kind !== null && !KINDS.includes(kind)) { console.error(`  --kind is one of ${KINDS.join(', ')}`); return 2; }
    if (argv.includes('--add')) {
      const rest = positionalArgs(argv.slice(argv.indexOf('--add') + 1));
      const [id, pattern, ...whyParts] = rest;
      if (!id || !pattern) { console.error('  usage: atris slop rules --add <id> <regex-pattern> <why...> [--sev error|warn] [--kind <kind>] [--said "<words, date>"]'); return 2; }
      let valid = true; try { new RegExp(pattern, 'i'); } catch { valid = false; }
      if (!valid) { console.error(`  invalid regex: ${pattern}`); return 2; }
      const sevFlag = flagValue(argv, '--sev');
      // A rule with a kind is a precise rule the owner stated, so it fails by default.
      const sev = sevFlag ? (sevFlag === 'error' ? 'error' : 'warn') : (kind ? 'error' : 'warn');
      const rule = { id, pattern, why: whyParts.join(' ') || id, sev };
      if (kind) rule.kind = kind;
      const said = flagValue(argv, '--said');
      if (said) rule.said = said;
      const file = addProjectRule(rule);
      console.log(`  ✓ added project rule "${id}"${kind ? ` for ${kind}` : ''} to ${path.relative(process.cwd(), file)}`);
      return 0;
    }
    if (kind) {
      const list = rulesForKind(kind);
      console.log(`\n  atris slop, rules for --kind ${kind}:\n`);
      for (const r of list) console.log(`  ${ICON[r.level]} ${r.id.padEnd(26)} ${r.why}${r.project ? '  (project)' : ''}`);
      console.log(`\n  ${list.length} rule${list.length === 1 ? '' : 's'}; each says where it came from with --json on detect\n`);
      return 0;
    }
    const project = loadProjectRules();
    console.log('\n  atris slop, deterministic rules:\n');
    for (const r of RULES) console.log(`  ${ICON[r.sev]} ${r.id.padEnd(20)} ${r.why}`);
    for (const r of project) console.log(`  ${ICON[r.sev]} ${r.id.padEnd(20)} ${r.why}  (project)`);
    console.log(`\n  ${RULES.length} built-in${project.length ? ` + ${project.length} project` : ''} rule${RULES.length + project.length === 1 ? '' : 's'}\n`);
    return 0;
  }
  // help
  console.log(`
  atris slop, deterministic slop detector + repairer (no LLM)

    atris slop detect [path...]   scan one or more files or dirs (default: .)
    atris slop detect --diff      scan only changed lines (commit/PR gate)
    atris slop detect --staged    scan only staged changes (pre-commit hook)
    atris slop detect --fix       auto-repair the safe tells (em dashes), report the rest
    atris slop detect [path...] --json   machine output for CI / the loop
    atris slop rules              list active rules (built-in + project)
    atris slop rules --add <id> <pattern> <why>   grow the project ruleset
    atris slop hook               install a pre-commit gate (runs --staged)
    atris slop dead [root]        find dead JS (unreachable + unreferenced files)

  Kinds: precise rules for what customers read
    atris slop detect --kind customer-copy <paths|->   no AI, agent or automate, no em dash, no hype
    atris slop detect --kind email <file|-> [--subject "..."]   Hey <Name>, one question, 75 words, no sign-off
    atris slop detect --kind screen <paths>   no subtitle or explanatory text, no all caps, no left bars
    atris slop rules --kind <kind>            list a kind's rules
    atris slop rules --add <id> <pattern> <why> --kind <kind> [--said "<his words, date>"]
  An email file starts with "Subject: ..." then the body. Errors exit 1, warnings do not.

  Project rules live in .atris/slop.rules.json and compound over time.
  exit 0 = clean, 1 = slop found. Wire into PR checks and the autopilot gate.
`);
  return 0;
}

module.exports = { slopCommand, detect, readRulesFile, scanFile, scanPaths, RULES, PAIR_RULES, loadProjectRules, addProjectRule, gitChangedLines, stagedText, applyFixes, installHook, findDeadCode, findOrphanedExports, listJsFiles };
