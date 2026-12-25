'use strict';

// Checks the `path:N` line refs in a map document against the code they point at.
// A ref may carry a symbol: an identifier written right after it (`path:N` `name`,
// `path:N` (`name`), or a bare camelCase name) or right before it (`name` (`path:N`)).
// A name elsewhere in the sentence never binds: map sentences often name a helper
// the ref does not point at, and binding it would move the ref to the wrong place.
//
// A named ref is a file and a name with no line number: `path` (`name`). It never
// drifts, so no change has to rewrite it when code moves. That matters because
// every rewrite of a shared map line is a merge conflict waiting for the next
// branch. The fix drops the line number from every line ref that has a name
// instead of writing a new number. Two branches that both run the fix then write
// the same text, and git merges that cleanly.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ignoredCache = require('./ignored-cache');

const WINDOW = 3;
const IDENT = /^[A-Za-z_$][\w$]*$/;
const REF = /^(?:\.\/)?([^\s:`<>*|]+):(\d+)(?:-(\d+))?((?:,\d+(?:-\d+)?)*)(?:#\S*)?$/;
// A named ref points at a code or doc file, never a folder or a data file.
const NAMED = /^(?:\.\/)?((?:[^\s:`<>*|]+\/)?[^\s:`<>*|/]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|md|swift))$/;

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function definitionPatterns(symbol) {
  const s = escape(symbol);
  return [
    new RegExp(`\\bfunction\\s*\\*?\\s*${s}\\s*\\(`),
    new RegExp(`\\b(?:const|let|var)\\s+${s}\\b`),
    new RegExp(`\\bclass\\s+${s}\\b`),
    new RegExp(`\\bdef\\s+${s}\\b`),
    new RegExp(`^\\s*(?:async\\s+)?(?:static\\s+)?(?:get\\s+|set\\s+)?\\*?${s}\\s*\\([^)]*\\)\\s*\\{`),
    new RegExp(`^\\s*['"]?${s}['"]?\\s*:(?!:)`),
    new RegExp(`\\bcase\\s+['"\`]?${s}['"\`]?\\s*:`),
    new RegExp(`\\bexports\\.${s}\\s*=`),
  ];
}

function tokenPattern(symbol, flags = '') {
  return new RegExp(`(?<![\\w$])${escape(symbol)}(?![\\w$])`, flags);
}

function isPathLike(file) {
  return !file.includes('://') && (file.includes('/') || /\.[a-z0-9]+$/i.test(file));
}

// Find every ref in the map, with its map line, column, and optional symbol.
// Code fences are scanned too: the map keeps prose notes inside its search block.
function parseRefs(mapText) {
  const refs = [];
  mapText.split(/\r?\n/).forEach((line, index) => {
    const spans = [...line.matchAll(/`([^`\r\n]+)`/g)].map(match => ({
      text: match[1], start: match.index, end: match.index + match[0].length,
    }));
    spans.forEach((span, i) => {
      const named = span.text.trim().match(NAMED);
      if (named && !span.text.trim().includes('://')) {
        const symbols = symbolsFor(line, spans, i);
        if (symbols.length) {
          refs.push({
            map_line: index + 1, column: span.start, raw: span.text, path: named[1],
            start: null, end: null, extra: [], named: true, symbols, symbol: symbols[0],
          });
        }
        return;
      }
      const match = span.text.trim().match(REF);
      if (!match || !isPathLike(match[1])) return;
      const ref = {
        map_line: index + 1, column: span.start, raw: span.text, path: match[1],
        start: Number(match[2]), end: match[3] ? Number(match[3]) : null,
        extra: match[4] ? match[4].slice(1).split(',').map(part => part.split('-').map(Number)) : [],
        symbols: [],
      };
      if (!ref.extra.length) ref.symbols = symbolsFor(line, spans, i);
      ref.symbol = ref.symbols[0] || null;
      refs.push(ref);
    });
  });
  return refs;
}

// Symbols bind only when written right next to the ref, so a backticked word
// later in the sentence never passes for the thing the ref points at.
function symbolsFor(line, spans, i) {
  const clean = text => text.trim().replace(/\(\)$/, '');
  const found = [];
  const after = spans[i + 1];
  if (after && /^\s*\(?\s*$/.test(line.slice(spans[i].end, after.start)) && IDENT.test(clean(after.text))) {
    found.push(clean(after.text));
  }
  // An unquoted name counts only when it is shaped like code (camelCase or snake_case).
  const bare = line.slice(spans[i].end).match(/^ ([A-Za-z_$][\w$]*)(?:\(\))?(?=[\s),;:.]|$)/);
  if (bare && /[a-z][A-Z]|_/.test(bare[1])) found.push(bare[1]);
  const before = spans[i - 1];
  if (before && /^\s*\(\s*$/.test(line.slice(before.end, spans[i].start)) && IDENT.test(clean(before.text))) {
    found.push(clean(before.text));
  }
  return [...new Set(found)];
}

// Line numbers (1-based) of every line holding the symbol, found in one pass over the text.
function lineNumbersOf(file, symbol) {
  const found = [];
  for (const match of file.text.matchAll(tokenPattern(symbol, 'g'))) {
    let low = 0;
    let high = file.starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (file.starts[mid] <= match.index) low = mid; else high = mid - 1;
    }
    if (found[found.length - 1] !== low + 1) found.push(low + 1);
  }
  return found;
}

function classify(ref, file) {
  const { lines } = file;
  if (ref.named) {
    const symbol = ref.symbols.find(name => tokenPattern(name).test(file.text));
    return symbol ? { status: 'ok', symbol } : { status: 'missing', reason: `${ref.symbol} is not in the file` };
  }
  const last = ref.end || ref.start;
  const numbers = [ref.start, last, ...ref.extra.flat()];
  const inBounds = numbers.every(n => n >= 1 && n <= lines.length);
  if (!ref.symbol) return inBounds ? { status: 'ok' } : { status: 'missing', reason: 'line out of range' };
  const low = Math.max(1, ref.start - WINDOW);
  const high = Math.min(lines.length, last + WINDOW);
  // A range that runs past the end of the file is wrong even when its start is right.
  if (inBounds) for (const symbol of ref.symbols) {
    const near = tokenPattern(symbol);
    for (let n = low; n <= high; n++) if (near.test(lines[n - 1])) return { status: 'ok', symbol };
  }
  const uses = lineNumbersOf(file, ref.symbol);
  const patterns = definitionPatterns(ref.symbol);
  const defs = uses.filter(n => patterns.some(pattern => pattern.test(lines[n - 1])));
  const candidates = defs.length ? defs : uses;
  if (!candidates.length) return { status: 'missing', reason: `${ref.symbol} is not in the file` };
  if (candidates.length > 1) return { status: 'ambiguous', lines: candidates.slice(0, 5) };
  const line = candidates[0];
  // Keep the range width but never write an end past the last line.
  return { status: 'moved', line, ...(ref.end ? { end_line: Math.min(lines.length, line + ref.end - ref.start) } : {}) };
}

function checkMapRefs(root, mapText) {
  const parsed = parseRefs(mapText);
  const results = classifyRefs(root, parsed);
  return summarize(parsed.map((ref, i) => ({ ...ref, ...results[i] })));
}

// What the code says about each parsed ref: its status, plus the line it moved
// to or why it is missing. Each file a ref points at is read once.
function classifyRefs(root, parsed) {
  const cache = new Map();
  const linesOf = file => {
    if (!cache.has(file)) {
      const full = path.resolve(root, file);
      let text = null;
      try {
        if (fs.statSync(full).isFile()) text = fs.readFileSync(full, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
      if (text === null) cache.set(file, null);
      else {
        const raw = text.split('\n');
        const starts = [0];
        for (let i = 0; i < raw.length - 1; i++) starts.push(starts[i] + raw[i].length + 1);
        const lines = raw.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
        cache.set(file, { text, lines, starts });
      }
    }
    return cache.get(file);
  };
  return parsed.map(ref => {
    const file = linesOf(ref.path);
    return file ? classify(ref, file) : { status: 'missing-file' };
  });
}

function summarize(refs) {
  const count = status => refs.filter(ref => ref.status === status).length;
  const summary = {
    total: refs.length, ok: count('ok'), moved: count('moved'), ambiguous: count('ambiguous'),
    missing: count('missing'), missing_file: count('missing-file'),
  };
  return { ...summary, score: refs.length ? summary.ok / refs.length : 1, refs };
}

// The ref with its line number taken out, so it names the file and the symbol
// written next to it. The text depends only on the ref, never on where the code
// sits today, so every branch that pins the same ref writes the same bytes.
function namedRefText(ref) {
  return ref.raw.replace(/:\d+(?:-\d+)?(?:#\S*)?(\s*)$/, '$1');
}

// A line ref that carries a name the code still has in one place can be pinned.
// Every such ref is pinned, not only the moved ones: a branch that moved one
// function and a branch that moved another would otherwise each change a
// different line of the same note, and git calls changes on touching lines a
// conflict. Pinning all of them makes both branches write the same note.
// Only a ref whose pinned text the named parser reads back is pinned. Any other
// file type keeps its line number, or the ref would drop out of every check.
function pinnable(ref) {
  if (ref.named || !ref.symbol || (ref.status !== 'moved' && ref.status !== 'ok')) return false;
  return NAMED.test(namedRefText(ref).trim());
}

// A moved ref that cannot be pinned gets its new line number, as before.
function movedRefText(ref) {
  const lineText = ref.end ? `${ref.line}-${ref.end_line}` : `${ref.line}`;
  return ref.raw.replace(`:${ref.start}${ref.end ? `-${ref.end}` : ''}`, `:${lineText}`);
}

function replacementFor(ref) {
  if (pinnable(ref)) return namedRefText(ref);
  if (!ref.named && ref.status === 'moved') return movedRefText(ref);
  return null;
}

// Pin line refs that carry a name: the line number goes, the name stays, so the
// map stops carrying numbers that drift. Refs with no name, or to a file type the
// named parser does not read, keep their line, moved to the new one if needed.
function fixMapRefs(root, mapFile = 'atris/MAP.md') {
  const file = path.resolve(root, mapFile);
  const text = fs.readFileSync(file, 'utf8');
  const result = checkMapRefs(root, text);
  const moved = result.refs.filter(ref => replacementFor(ref) !== null);
  const lines = text.split('\n');
  const changes = [];
  for (const ref of [...moved].sort((a, b) => b.map_line - a.map_line || b.column - a.column)) {
    const replacement = replacementFor(ref);
    const line = lines[ref.map_line - 1];
    lines[ref.map_line - 1] = line.slice(0, ref.column + 1) + replacement + line.slice(ref.column + 1 + ref.raw.length);
    changes.unshift({ map_line: ref.map_line, from: ref.raw, to: replacement, symbol: ref.symbol });
  }
  if (changes.length) fs.writeFileSync(file, lines.join('\n'));
  const left = result.refs.filter(ref => ref.status !== 'ok' && ref.status !== 'moved');
  return { changes, left };
}

// The short routing map loads at boot; exact line refs live in the notes file.
// A workspace may split the notes into one file per area under atris/refs/map/,
// with MAP-NOTES.md left as their index. Every one is checked and fixed, so
// moving a ref out of the boot map or into an area note never hides it.
const MAP_REF_DOCS = ['atris/MAP.md', 'atris/refs/MAP-NOTES.md'];
const MAP_NOTES_DIR = 'atris/refs/map';

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function areaNoteDocs(root) {
  let names;
  try { names = fs.readdirSync(path.resolve(root, MAP_NOTES_DIR)); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  return names.filter(name => name.endsWith('.md')).sort()
    .map(name => `${MAP_NOTES_DIR}/${name}`)
    .filter(doc => isFile(path.resolve(root, doc)));
}

function existingMapDocs(root) {
  return [...MAP_REF_DOCS.filter(doc => isFile(path.resolve(root, doc))), ...areaNoteDocs(root)];
}

// Boot scores the docs every session, and checking every ref means reading
// every file the map points at (megabytes on this repo). The result for each
// map file is saved in the ignored .atris/cache and reused only while the map
// text and the stat stamp of every file it points at are unchanged.
const REFS_CACHE_NAME = 'map-refs.json';
// Version 2 also checks named refs, so results saved by version 1 are stale.
const REFS_CACHE_VERSION = 2;

// Keep normal files on the cheap stat path. A restored modification time
// can hide a same-size edit when both writes share one filesystem clock tick.
function fileStamp(full) {
  try {
    const stat = fs.statSync(full);
    const stamp = `${stat.isFile() ? 'f' : 'o'}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
    if (!stat.isFile() || stat.mtimeMs === stat.ctimeMs) return stamp;

    // Include only this file's contents in the key, so its unchanged
    // neighbours still need no reads on a cache hit.
    const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    return `${stamp}:${digest}`;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function refsCacheKey(root, text, parsed) {
  const files = [...new Set(parsed.map(ref => ref.path))];
  const stamps = files.map(file => [file, fileStamp(path.resolve(root, file))]);
  return crypto.createHash('sha1').update(JSON.stringify([text, stamps])).digest('hex');
}

function loadRefsCache(root) {
  const cache = { root, docs: {}, dirty: false, writable: ignoredCache.cacheEnabled(root) };
  if (!cache.writable) return cache;
  const parsed = ignoredCache.readCacheJson(root, REFS_CACHE_NAME);
  if (parsed && parsed.version === REFS_CACHE_VERSION && parsed.docs && typeof parsed.docs === 'object') cache.docs = parsed.docs;
  return cache;
}

function saveRefsCache(cache) {
  if (!cache.writable || !cache.dirty) return;
  ignoredCache.writeCacheJson(cache.root, REFS_CACHE_NAME, { version: REFS_CACHE_VERSION, docs: cache.docs });
}

function cachedMapRefs(root, doc, text, cache) {
  const parsed = parseRefs(text);
  const key = cache.writable ? refsCacheKey(root, text, parsed) : '';
  const hit = key && cache.docs[doc];
  let results;
  if (hit && hit.key === key && Array.isArray(hit.results) && hit.results.length === parsed.length) {
    results = hit.results;
  } else {
    results = classifyRefs(root, parsed);
    if (key) {
      cache.docs[doc] = { key, results };
      cache.dirty = true;
    }
  }
  return parsed.map((ref, i) => ({ ...ref, ...results[i] }));
}

// mapText is the already-read atris/MAP.md, so boot does not read it twice.
function checkMapDocs(root, mapText) {
  const cache = loadRefsCache(root);
  const refs = existingMapDocs(root).flatMap(doc => {
    const text = doc === MAP_REF_DOCS[0] && typeof mapText === 'string'
      ? mapText : fs.readFileSync(path.resolve(root, doc), 'utf8');
    return cachedMapRefs(root, doc, text, cache).map(ref => ({ doc, ...ref }));
  });
  saveRefsCache(cache);
  return summarize(refs);
}

function fixMapDocs(root) {
  const changes = [];
  const left = [];
  for (const doc of existingMapDocs(root)) {
    const result = fixMapRefs(root, doc);
    changes.push(...result.changes.map(change => ({ doc, ...change })));
    left.push(...result.left.map(ref => ({ doc, ...ref })));
  }
  return { changes, left };
}

// Lines from the deep map notes that share words with a query, for prompts that
// cannot open files themselves. With area notes, the index only describes them,
// so the notes are read instead. Notes are ranked by how many query words they
// match, and the budget fills from the best note first, its best lines first.
function mapNotesExcerpt(root, query, maxChars) {
  const words = [...new Set(String(query || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4))];
  if (!words.length || !(maxChars > 0)) return '';
  // The notes file is read too while it still holds real notes, so a project
  // that has moved only some of them into area notes keeps the rest.
  const notes = existingMapDocs(root).filter(doc => doc !== MAP_REF_DOCS[0])
    .filter(doc => doc !== MAP_REF_DOCS[1] || !areaNoteDocs(root).length || holdsRealNotes(fs.readFileSync(path.resolve(root, doc), 'utf8')));
  const ranked = notes.map((doc, order) => {
    const lines = fs.readFileSync(path.resolve(root, doc), 'utf8').split(/\r?\n/)
      .map((line, index) => ({ line, index, hits: words.filter(w => line.toLowerCase().includes(w)).length }))
      .filter(row => row.hits > 0)
      .sort((a, b) => b.hits - a.hits || a.index - b.index);
    const matched = new Set(words.filter(w => lines.some(row => row.line.toLowerCase().includes(w))));
    return { doc, order, lines, matched: matched.size, total: lines.reduce((sum, row) => sum + row.hits, 0) };
  }).filter(note => note.lines.length)
    .sort((a, b) => b.matched - a.matched || b.total - a.total || a.order - b.order);
  const out = [];
  let used = 0;
  for (const note of ranked) {
    for (const row of note.lines) {
      // Lines are joined by one newline, so only lines after the first pay for it.
      const room = maxChars - used - (out.length ? 1 : 0);
      if (room <= 0) return out.join('\n');
      if (row.line.length > room) {
        out.push(row.line.slice(0, room));
        return out.join('\n');
      }
      out.push(row.line);
      used += row.line.length + (out.length > 1 ? 1 : 0);
    }
  }
  return out.join('\n');
}

// An index line links into atris/refs/map/; a real note names code or a search.
function holdsRealNotes(text) {
  return text.split(/\r?\n/).some(line => !line.includes('](map/')
    && (/`[\w./-]+\.(?:js|mjs|cjs|ts|py|sh|json)(?::\d+(?:-\d+)?)?`/.test(line) || /^\s*rg "/.test(line)));
}

// Repo-relative path of the notes file when this workspace has one, else null.
function mapNotesPath(root) {
  return existingMapDocs(root).includes(MAP_REF_DOCS[1]) ? MAP_REF_DOCS[1] : null;
}

module.exports = { MAP_REF_DOCS, MAP_NOTES_DIR, existingMapDocs, mapNotesPath, mapNotesExcerpt, checkMapRefs, checkMapDocs, fixMapRefs, fixMapDocs };
// timing probe
