'use strict';

const fs = require('fs');
const path = require('path');
const { existingMapDocs } = require('../lib/map-refs');

const MEMORY_LAYERS = [
  { key: 'features', dir: path.join('atris', 'features') },
  { key: 'team', dir: path.join('atris', 'team') },
  { key: 'wiki', dir: path.join('atris', 'wiki') },
  { key: 'logs', dir: path.join('atris', 'logs') },
];

// Folders under atris/ that have their own layer, or hold how-to text for agents.
const NOT_DOCS = new Set(['features', 'team', 'wiki', 'logs', 'skills']);

const SOURCE_DIRS = ['bin', 'commands', 'lib', 'utils', 'scripts'];
const SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.sh', '.md']);

const STOPWORDS = new Set(`a about after all an and any are as at be before but by can code did do does each file for from
  get gets has have how i if in into is it its make me my new no not of on one or our out own part
  so that the their them then there they thing this to up us use used was we what when where which
  while who why will with without work works you your`.split(/\s+/));

// How much a word counts by where it is found, and how much of the question a
// file must cover before it is worth showing.
const WEIGHT = { path: 6, map: 3, head: 3, body: 0.5 };
const RELEVANT = { source: 0.38, notes: 0.62, map: 0.62 };
const SOURCE_SHOWN = 5;
// How much it counts that the words sit close together, and how close, in characters.
const TOGETHER = 0.1;
const NEARBY = 400;
const HEAD_CHARS = 1200;

function showSearchHelp() {
  console.log('Usage: atris search <keyword> [--raw] [--memory-only]');
  console.log('Example: atris search auth');
  console.log('  --raw          Print the full file:line dump instead of the compact answer');
  console.log('  --memory-only  Search atris/features, team, wiki, logs only (skip source + MAP)');
}

function normalizeText(value) {
  return String(value || '').toLowerCase().trim();
}

function toRelative(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join('/');
}

function queryTerms(query) {
  const terms = new Set();
  const normalized = normalizeText(query);
  if (normalized) terms.add(normalized);

  const tokens = normalized
    .split(/[^a-z0-9._/-]+/)
    .map(token => token.trim())
    .filter(token => token && !STOPWORDS.has(token));

  for (const token of tokens) {
    terms.add(token);
    if (token.endsWith('s') && token.length > 3) {
      terms.add(token.slice(0, -1));
    } else if (token.length > 3) {
      terms.add(`${token}s`);
    }
  }

  return Array.from(terms)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
}

// The distinct words that carry the question, cut to a simple stem.
function queryWords(query) {
  const words = normalizeText(query).replace(/['\u2019]s\b/g, '').split(/[^a-z0-9]+/)
    .filter(word => word.length > 1 && !STOPWORDS.has(word))
    .map(stem);
  return [...new Set(words)];
}

function stem(word) {
  if (word.length < 5) return word.length === 4 ? word.replace(/([^s])s$/, '$1') : word;
  const cut = word.replace(/ies$/, 'y').replace(/([^su])s$/, '$1').replace(/(?:ing|ed|er|ation)$/, '');
  const base = cut.length < 3 ? word : cut;
  return base.replace(/([^aeiouls])\1$/, '$1').replace(/(..)[ey]$/, '$1');
}

const ENDING = /^(?:.?(?:e|y|s|es|ies|ied|ed|er|ers|ing|ings|ation|ations|or|ors))?$/;

// Counts a word at the start of a word or of a camelCase part, with any simple ending.
// Fills places, when given, with where each one is.
function countWord(text, lower, word, places) {
  let count = 0;
  for (let at = lower.indexOf(word); at >= 0; at = lower.indexOf(word, at + word.length)) {
    if (/[a-z]/i.test(text[at - 1] || '') && !(/[A-Z]/.test(text[at]) && /[a-z]/.test(text[at - 1]))) continue;
    const rest = text.slice(at + word.length, at + word.length + 12).match(/^[a-z]*/)[0];
    if (!ENDING.test(rest)) continue;
    count += 1;
    if (places) places.push(at);
  }
  return count;
}

const countWords = (text, words, places = [], lower = text.toLowerCase()) => {
  return words.map((word, i) => countWord(text, lower, word, places[i]));
};

function hasTerm(value, terms) {
  const text = normalizeText(value);
  return terms.some(term => text.includes(term));
}

function listMarkdownFiles(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const files = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries
      .sort((a, b) => a.name.localeCompare(b.name))
      .forEach((entry) => {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
          return;
        }
        if (!entry.isFile()) return;
        if (/\.md$/i.test(entry.name)) files.push(fullPath);
      });
  }

  walk(rootDir);
  return files;
}

// A script with no extension, such as a git hook, says so in its first two characters.
function isScript(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const start = Buffer.alloc(2);
    fs.readSync(fd, start, 0, 2, 0);
    return start.toString() === '#!';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function listSourceFiles(root, dirs = SOURCE_DIRS) {
  const files = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries
      .sort((a, b) => a.name.localeCompare(b.name))
      .forEach((entry) => {
        if (entry.name === 'node_modules' || entry.name === '.git') return;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
          return;
        }
        if (!entry.isFile()) return;
        const ext = path.extname(entry.name).toLowerCase();
        if (ext ? SOURCE_EXTS.has(ext) : isScript(fullPath)) files.push(fullPath);
      });
  }

  for (const rel of dirs) {
    const abs = path.join(root, rel);
    if (fs.existsSync(abs)) walk(abs);
  }
  return files;
}

function recencyMs(relativePath, stat) {
  const match = relativePath.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (Number.isFinite(ms)) return ms;
  }
  return Number(stat && stat.mtimeMs) || 0;
}

function emptyLayerResult(key, dir) {
  return {
    key,
    dir,
    exists: false,
    total: 0,
    ranked: [],
    fileHits: [],
    lineHits: [],
  };
}

function scanFiles(root, key, dirLabel, files, terms, words) {
  const result = {
    key,
    dir: dirLabel,
    exists: files.length > 0,
    total: 0,
    ranked: [],
    fileHits: [],
    lineHits: [],
  };

  for (const filePath of files) {
    let stat;
    let content;
    try {
      stat = fs.statSync(filePath);
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }

    const relativePath = toRelative(root, filePath);
    const fileRecency = recencyMs(relativePath, stat);
    const pathMatched = hasTerm(relativePath, terms);
    const fileLineHits = [];
    const lower = content.toLowerCase();
    const places = words.map(() => []);
    const body = countWords(content, words, places, lower);
    const named = countWords(relativePath, words);
    if (body.some(Boolean) || named.some(Boolean)) {
      const top = /\.md$/i.test(relativePath) ? (content.match(/^(?:#|name:|description:).*$/gm) || []).join('\n') : content.slice(0, HEAD_CHARS);
      result.ranked.push({ file: relativePath, recencyMs: fileRecency, length: content.length, body, places, path: named, head: countWords(top, words), lines: fileLineHits });
    }
    result.total += 1;

    if (terms.some(term => lower.includes(term))) content.split(/\r?\n/).forEach((line, index) => {
      if (!hasTerm(line, terms)) return;
      const hit = {
        layer: key,
        file: relativePath,
        line: index + 1,
        content: line.trim(),
        recencyMs: fileRecency,
        pathOnly: false,
      };
      fileLineHits.push(hit);
      result.lineHits.push(hit);
    });

    if (pathMatched || fileLineHits.length > 0) {
      result.fileHits.push({
        layer: key,
        file: relativePath,
        pathMatched,
        lineHits: fileLineHits,
        recencyMs: fileRecency,
      });
    }
  }

  return result;
}

function scanLayer(root, layer, terms, words) {
  const dir = path.join(root, layer.dir);
  if (!fs.existsSync(dir)) {
    return emptyLayerResult(layer.key, layer.dir.split(path.sep).join('/'));
  }
  return scanFiles(root, layer.key, layer.dir.split(path.sep).join('/'), listMarkdownFiles(dir), terms, words);
}

// The map layer covers the boot map and the notes file that holds its deep refs.
function scanMap(root, terms, words) {
  const files = existingMapDocs(root).map((doc) => path.join(root, doc));
  if (!files.length) return emptyLayerResult('map', 'atris/MAP.md');
  return scanFiles(root, 'map', 'atris/MAP.md', files, terms, words);
}

// Everything else written under atris/, such as policies.
function scanDocs(root, terms, words) {
  const base = path.join(root, 'atris');
  const maps = new Set(existingMapDocs(root));
  let dirs = [];
  try {
    dirs = fs.readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory() && !NOT_DOCS.has(e.name));
  } catch { /* no atris folder */ }
  const files = dirs.flatMap(e => listMarkdownFiles(path.join(base, e.name)))
    .filter(file => !maps.has(toRelative(root, file)));
  return scanFiles(root, 'docs', 'atris', files, terms, words);
}

function scanSource(root, terms, words) {
  const files = listSourceFiles(root);
  if (!files.length) return emptyLayerResult('source', 'bin,commands,lib,utils,scripts');
  return scanFiles(root, 'source', 'bin,commands,lib,utils,scripts', files, terms, words);
}

function compareByRecency(a, b) {
  return (b.recencyMs || 0) - (a.recencyMs || 0)
    || a.file.localeCompare(b.file)
    || (a.line || 0) - (b.line || 0);
}

function sortedFileHits(layerResult) {
  return [...(layerResult.fileHits || [])].sort(compareByRecency);
}

function layerKeys(results) {
  return Object.keys(results.layers || {});
}

// Scores every file by how much of the question it covers. Rare words count
// more, and so do words in the path, the map rows that name the file and the
// top of the file. A score of 1 means every word is a strong match.
function rankLayers(layers, words) {
  const all = Object.values(layers);
  const total = all.reduce((sum, layer) => sum + layer.total, 0);
  const rare = words.map((_, i) => {
    const found = all.reduce((sum, layer) => sum + layer.ranked.filter(f => f.body[i] || f.path[i]).length, 0);
    return Math.log(1 + (total - found + 0.5) / (found + 0.5));
  });
  const whole = rare.reduce((a, b) => a + b, 0) || 1;
  const cover = (strength) => rare.reduce((sum, r, i) => sum + r * strength(i), 0) / whole;

  // The most of the question that any one short stretch of a file covers.
  const nearby = (places) => {
    const found = places.flatMap((list, i) => list.map(at => [at, i])).sort((a, b) => a[0] - b[0]);
    const seen = words.map(() => 0);
    let first = 0;
    let sum = 0;
    let best = 0;
    for (const [at, i] of found) {
      if (seen[i]++ === 0) sum += rare[i];
      for (; at - found[first][0] > NEARBY; first += 1) {
        const gone = found[first][1];
        if (--seen[gone] === 0) sum -= rare[gone];
      }
      best = Math.max(best, sum);
    }
    return best / whole;
  };

  // A map row covers what it says, and lends its words to the files it names.
  const rows = [];
  const lent = new Map();
  for (const hit of layers.map ? layers.map.lineHits : []) {
    const counts = countWords(hit.content, words);
    const files = [...new Set((hit.content.match(/[\w.@-]+(?:\/[\w.@-]+)+/g) || []))];
    const spread = 1 / (1 + hit.content.length / 1500);
    rows.push({ ...hit, files, score: cover(i => (counts[i] ? 1 : 0)) * spread });
    files.forEach((file, at) => {
      const sum = lent.get(file) || words.map(() => 0);
      lent.set(file, sum.map((n, i) => Math.max(n, counts[i] ? spread / (1 + at / 2) : 0)));
    });
  }
  for (const layer of all) {
    const mean = layer.ranked.reduce((sum, f) => sum + f.length, 0) / (layer.ranked.length || 1);
    for (const f of layer.ranked) {
      const map = lent.get(f.file) || [];
      const long = 0.15 + 0.85 * f.length / mean;
      f.score = cover((i) => {
        const n = WEIGHT.path * Math.min(1, f.path[i]) + WEIGHT.map * (map[i] || 0)
          + WEIGHT.head * Math.min(2, f.head[i]) + WEIGHT.body * f.body[i] / long;
        return n / (n + 3);
      }) * (1 - TOGETHER) + nearby(f.places) * TOGETHER;
    }
    layer.ranked.sort((a, b) => b.score - a.score || compareByRecency(a, b));
  }
  if (layers.map) layers.map.rows = rows.sort((a, b) => b.score - a.score || compareByRecency(a, b));
}

// Files worth showing for a layer, best first. One word is covered or it is not.
function relevant(results, key, need = RELEVANT.notes) {
  const layer = results.layers[key];
  if (!layer) return [];
  return layer.ranked.filter(f => f.score >= (results.words.length > 1 ? need : 0.01));
}

function collectSearchResults(root, query, options = {}) {
  const terms = queryTerms(query);
  const words = queryWords(query);
  const layers = {};
  for (const layer of MEMORY_LAYERS) {
    layers[layer.key] = scanLayer(root, layer, terms, words);
  }
  if (!options.memoryOnly) {
    layers.map = scanMap(root, terms, words);
    layers.docs = scanDocs(root, terms, words);
    layers.source = scanSource(root, terms, words);
  }
  rankLayers(layers, words);
  return { query, terms, words, layers, memoryOnly: Boolean(options.memoryOnly) };
}

function featurePath(file) {
  const parts = file.split('/');
  const index = parts.indexOf('features');
  const slug = index >= 0 ? parts[index + 1] : null;
  if (slug && slug !== 'README.md') return `atris/features/${slug}/`;
  return file;
}

function ownerPath(root, file) {
  const parts = file.split('/');
  const index = parts.indexOf('team');
  const member = index >= 0 && parts[index + 1]
    ? `atris/team/${parts[index + 1]}/MEMBER.md`
    : null;
  if (member && fs.existsSync(path.join(root, member))) return member;
  return path.basename(file) === 'MEMBER.md' ? file : null;
}

function selectedFeature(results) {
  const hit = relevant(results, 'features')[0];
  return hit ? featurePath(hit.file) : 'none';
}

function selectedOwner(root, results) {
  for (const hit of relevant(results, 'team')) {
    const member = ownerPath(root, hit.file);
    if (member) return member;
  }
  return 'none';
}

function selectedWiki(results) {
  const hit = relevant(results, 'wiki')[0] || relevant(results, 'docs')[0];
  return hit ? hit.file : 'gap - not indexed yet';
}

function selectedMap(root, results) {
  const row = results.layers.map.rows[0];
  if (!row || row.score < (results.words.length > 1 ? RELEVANT.map : 0.01)) return 'none';
  const file = row.files.find(name => !name.includes('..') && fs.existsSync(path.join(root, name)));
  return `${row.file}:${row.line}${file ? ` -> ${file}` : ''}`;
}

// The line in a file that says the most about the question.
function bestLine(file, words) {
  let best = null;
  let most = 0;
  for (const hit of file.lines) {
    const count = countWords(hit.content, words).filter(Boolean).length;
    if (count > most) [best, most] = [hit, count];
  }
  return best ? `${file.file}:${best.line}` : file.file;
}

function selectedSource(results) {
  const files = relevant(results, 'source', RELEVANT.source).slice(0, SOURCE_SHOWN);
  return files.map(file => bestLine(file, results.words)).join(', ') || 'none';
}

function hitCount(layerResult) {
  return (layerResult.fileHits || []).reduce((total, fileHit) => {
    if (fileHit.lineHits.length > 0) return total + fileHit.lineHits.length;
    return total + (fileHit.pathMatched ? 1 : 0);
  }, 0);
}

function totalHitCount(results) {
  return layerKeys(results).reduce((total, key) => total + hitCount(results.layers[key]), 0);
}

function truncateLine(value, max = 140) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3))}...`;
}

function renderCompactSearch(root, results) {
  const lines = [
    `Feature: ${selectedFeature(results)}`,
    `Owner: ${selectedOwner(root, results)}`,
    `Wiki: ${selectedWiki(results)}`,
  ];
  if (results.layers.map) lines.push(`Map: ${selectedMap(root, results)}`);
  if (results.layers.source) lines.push(`Source: ${selectedSource(results)}`);

  const journalHits = relevant(results, 'logs').flatMap(file => file.lines);
  if (journalHits.length === 0 && lines.every(line => /: (none|gap - not indexed yet)$/.test(line))) {
    lines.push('No matches found.');
  }
  if (journalHits.length === 0) {
    lines.push('Journal: none');
    return lines.join('\n');
  }

  const total = totalHitCount(results);
  const limit = total > 5 ? 3 : 5;
  lines.push(`Found ${journalHits.length} match${journalHits.length === 1 ? '' : 'es'}.`);
  lines.push('Journal:');
  for (const hit of journalHits.slice(0, limit)) {
    lines.push(`- ${hit.file}:${hit.line}: ${truncateLine(hit.content)}`);
  }
  if (journalHits.length > limit) {
    lines.push(`(${journalHits.length - limit} more journal hits; use --raw for full dump)`);
  }
  return lines.join('\n');
}

function rawHits(results) {
  const hits = [];
  for (const key of layerKeys(results)) {
    for (const fileHit of sortedFileHits(results.layers[key])) {
      if (fileHit.lineHits.length > 0) {
        hits.push(...fileHit.lineHits.sort((a, b) => (a.line || 0) - (b.line || 0)));
      } else if (fileHit.pathMatched) {
        hits.push({
          layer: key,
          file: fileHit.file,
          line: 1,
          content: `(path match) ${fileHit.file}`,
          recencyMs: fileHit.recencyMs,
          pathOnly: true,
        });
      }
    }
  }
  return hits;
}

function renderRawSearch(results) {
  const scope = results.memoryOnly
    ? 'atris/features, atris/team, atris/wiki, atris/logs'
    : 'source, atris/MAP.md, atris/features, atris/team, atris/wiki, atris/logs, other atris docs';
  const hits = rawHits(results);
  const lines = [
    `Searching for "${results.query}" in ${scope}...`,
    '',
  ];

  if (hits.length === 0) {
    lines.push('No matches found.');
    return lines.join('\n');
  }

  lines.push(`Found ${hits.length} match${hits.length === 1 ? '' : 'es'}:`);
  lines.push('');
  for (const hit of hits) {
    lines.push(`${hit.file}:${hit.line}`);
    lines.push(`  ${truncateLine(hit.content, 100)}`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

function parseSearchArgs(args) {
  const argv = Array.isArray(args) ? args : [];
  const helpIndex = argv.findIndex(arg => arg === '--help' || arg === '-h');
  const raw = argv.includes('--raw');
  const memoryOnly = argv.includes('--memory-only');
  const query = argv
    .filter(arg => arg !== '--raw' && arg !== '--help' && arg !== '-h' && arg !== '--memory-only')
    .join(' ')
    .trim();
  return { helpIndex, raw, memoryOnly, query, argCount: argv.length };
}

function searchCommand(args = [], options = {}) {
  const { helpIndex, raw, memoryOnly, query, argCount } = parseSearchArgs(args);

  if (helpIndex >= 0) {
    showSearchHelp();
    return argCount === 1 ? 0 : 1;
  }

  if (!query) {
    showSearchHelp();
    return 1;
  }

  const root = options.root || process.cwd();
  const results = collectSearchResults(root, query, { memoryOnly });
  if (totalHitCount(results) === 0 && !fs.existsSync(path.join(root, 'atris'))) {
    console.log('No atris folder here. Run atris init to set one up.');
    return 0;
  }
  console.log(raw ? renderRawSearch(results) : renderCompactSearch(root, results));
  return 0;
}

module.exports = {
  searchCommand,
  collectSearchResults,
};
