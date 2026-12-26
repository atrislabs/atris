'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Reports and wiki suggestions may be plain text or task-list entries.
function openSuggestion(text) {
  if (/^\[[xX~]\](?!\()/.test(text)) return '';
  return text.replace(/^\[ \]\s*/, '');
}

function proseLines(text) {
  const lines = [];
  let fence = '';
  let comment = false;
  let number = 0;
  for (const match of text.matchAll(/[^\n]+\n?|\n/g)) {
    number++;
    let line = match[0].trim();
    if (fence) {
      if (line.length >= fence.length && line[0] === fence[0] && /^(`+|~+)$/.test(line)) fence = '';
      continue;
    }
    if (!comment) {
      fence = line.match(/^(`{3,}|~{3,})/)?.[1] || '';
      if (fence) continue;
    }
    // Mask hidden text without moving visible checkboxes in the source.
    // A code example inside a comment cannot start a fence, or vice versa.
    let visible = match[0];
    if (comment || visible.includes('<!--')) {
      let cursor = 0;
      let code = '';
      visible = '';
      for (const token of match[0].matchAll(/`+|<!--|-->/g)) {
        const marker = token[0];
        if (comment) {
          if (marker !== '-->') continue;
          cursor = token.index + marker.length;
          visible += ' '.repeat(cursor - visible.length);
          comment = false;
        } else if (marker[0] === '`') {
          code = code === marker ? '' : code || marker;
        } else if (!code && marker === '<!--') {
          visible += match[0].slice(cursor, token.index);
          comment = true;
        }
      }
      if (!comment) visible += match[0].slice(cursor);
      line = visible.trim();
    }
    const indent = visible.indexOf(line);
    lines.push({ line, number, offset: match.index + indent, length: match[0].length - indent, comment });
  }
  return { lines, unclosed: !!fence || comment };
}

// Keep offsets into the original Markdown so claiming one row changes just
// its checkbox. Examples in fenced blocks are never work instructions.
function read(root) {
  const file = path.join(root, 'ROADMAP.md');
  const rows = [];
  let text;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) return { file, rows, source: 'unreadable' };
    text = fs.readFileSync(file, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
  } catch (err) {
    return { file, rows, source: err.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  let start = null, active = false, incomplete = false;
  const prose = proseLines(text);
  for (const { line, number, offset, length, comment } of prose.lines) {
    if (/^##[ \t]+Open loop items\b/i.test(line)) {
      if (start !== null) return { file, rows: [], source: 'ambiguous' };
      // Inserting just after this heading would put new work inside a comment.
      if (comment) incomplete = true;
      active = true;
      start = offset + length;
      continue;
    }
    // A missing space could hide unchecked rows or move deferred work into
    // the queue. Keep the boundary, but never certify a count from it.
    if (active && /^##[^#\s]/.test(line)) incomplete = true;
    if (/^(?:##(?!#)|#(?:\s|$))/.test(line)) active = false;
    if (!active) continue;
    const item = line.match(/^- \[([ x~])\]\s*(.+)$/);
    if (item) {
      const state = { ' ': 'open', '~': 'claimed', x: 'done' }[item[1]];
      rows.push({ state, number, title: item[2], offset: text.indexOf('[', offset) + 1 });
    } else if (/^(?:[-*+]|\d+[.)])\s*\[[^\]]?\]/.test(line)) incomplete = true;
  }
  if (prose.unclosed && (active || start === null)) incomplete = true;
  const source = incomplete ? 'incomplete' : start === null ? 'unrecognized' : rows.length ? 'ready' : 'empty';
  return { file, text, start, rows, source };
}

// Publish a whole edit without following a link or overwriting a changed
// queue. A new roadmap must still be absent at creation time.
function save(file, original, content) {
  const lock = require('./file-lock').acquireFileLock(file + '.lock');
  if (!lock.ok) return false;
  try { return saveLocked(file, original, content); }
  finally { lock.release(); }
}

function saveLocked(file, original, content) {
  if (original === undefined) {
    try { fs.writeFileSync(file, content, { flag: 'wx' }); }
    catch (err) { if (err.code === 'EEXIST') return false; throw err; }
    return true;
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || !(stat.mode & 0o222)) return false;
  const tmp = file + '.' + require('node:crypto').randomUUID();
  fs.writeFileSync(tmp, content, { flag: 'wx', mode: stat.mode & 0o777 });
  try {
    if (read(path.dirname(file)).text !== original) return false;
    fs.renameSync(tmp, file);
    return true;
  } finally { fs.rmSync(tmp, { force: true }); }
}

const messages = {
  missing: 'No ROADMAP.md in this project.',
  unreadable: 'Could not read ROADMAP.md.',
  unrecognized: 'ROADMAP.md has no Open loop items section.',
  empty: 'The Open loop items section has no tasks.',
  ambiguous: 'ROADMAP.md has more than one Open loop items section.',
  incomplete: 'Check the Markdown in ROADMAP.md. Some tasks may be missing.',
};

// Projects without a roadmap may still use reports. A broken queue could
// hide owners' choices, so it cannot be treated as an invitation to fall back.
function selectionIssue(root, source = read(root).source) {
  return ['unreadable', 'incomplete', 'ambiguous'].includes(source)
    ? { reason: 'roadmap_unavailable', message: messages[source] } : null;
}

function titleKey(title) {
  return String(title ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

// Compare the original titles before Element screens private text. Only expose
// line numbers. Deliberate reopens are valid, so keep every row in the count.
function matchNotices(matches = []) {
  const notices = matches.slice(0, 3).map(group =>
    'Matching active titles in ROADMAP.md lines ' + group.slice(0, 6).join(', ') +
    (group.length > 6 ? ' and ' + (group.length - 6) + ' more' : '') + '.');
  if (matches.length > 3 || matches.some(group => group.length > 6)) {
    notices.push('See all matching lines in atris element loops --json.');
  }
  return notices;
}

function progress(root) {
  const { source, rows } = read(root);
  const roadmap = { open: [], claimed: [], done: [] };
  const groups = new Map();
  for (const row of rows) {
    roadmap[row.state].push(row.title);
    if (row.state === 'done') continue;
    const key = titleKey(row.title);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row.number);
  }
  const roadmap_matches = [...groups.values()].filter(group => group.length > 1);
  const remaining = source === 'ready' ? roadmap.open.length + roadmap.claimed.length : null;
  const summary = remaining == null ? 'Count unavailable' :
    remaining === 0 ? rows.length + ' marked done · proof not checked here' :
    remaining + ' left of ' + rows.length;
  return { roadmap, roadmap_matches, roadmap_source: source, roadmap_notice: messages[source] || null,
    remaining, roadmap_summary: summary };
}

module.exports = { read, save, progress, selectionIssue, titleKey, matchNotices, proseLines, openSuggestion };
