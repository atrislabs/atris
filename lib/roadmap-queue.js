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
  for (const match of text.matchAll(/[^\n]+\n?|\n/g)) {
    const line = match[0].trim();
    if (fence) {
      if (line.length >= fence.length && line[0] === fence[0] && /^(`+|~+)$/.test(line)) fence = '';
      continue;
    }
    fence = line.match(/^(`{3,}|~{3,})/)?.[1] || '';
    if (!fence) lines.push({ line, offset: match.index, length: match[0].length });
  }
  return { lines, unclosed: !!fence };
}

// Keep offsets into the original Markdown so claiming one row changes just
// its checkbox. Examples in fenced blocks are never work instructions.
function read(root) {
  const file = path.join(root, 'ROADMAP.md');
  const rows = [];
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (err) {
    return { file, rows, source: err.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  let start = null, active = false, incomplete = false;
  const prose = proseLines(text);
  for (const { line, offset, length } of prose.lines) {
    if (/^##[ \t]+Open loop items\b/i.test(line)) {
      if (start !== null) return { file, rows: [], source: 'ambiguous' };
      active = true;
      start = offset + length;
      continue;
    }
    if (/^(?:##(?!#)|#(?:\s|$))/.test(line)) active = false;
    if (!active) continue;
    const item = line.match(/^- \[([ x~])\]\s*(.+)$/);
    if (item) {
      const state = { ' ': 'open', '~': 'claimed', x: 'done' }[item[1]];
      rows.push({ state, title: item[2], offset: text.indexOf('[', offset) + 1 });
    } else if (/^(?:[-*+]|\d+[.)])\s*\[[^\]]?\]/.test(line)) incomplete = true;
  }
  if (prose.unclosed && (active || start === null)) incomplete = true;
  const source = incomplete ? 'incomplete' : start === null ? 'unrecognized' : rows.length ? 'ready' : 'empty';
  return { file, text, start, rows, source };
}

const messages = {
  missing: 'No ROADMAP.md in this project.',
  unreadable: 'Could not read ROADMAP.md.',
  unrecognized: 'ROADMAP.md has no Open loop items section.',
  empty: 'The Open loop items section has no tasks.',
  ambiguous: 'ROADMAP.md has more than one Open loop items section.',
  incomplete: 'Check the Markdown in ROADMAP.md. Some tasks may be missing.',
};

function progress(root) {
  const { source, rows } = read(root);
  const roadmap = { open: [], claimed: [], done: [] };
  for (const row of rows) roadmap[row.state].push(row.title);
  const remaining = source === 'ready' ? roadmap.open.length + roadmap.claimed.length : null;
  const summary = remaining == null ? 'Count unavailable' :
    remaining === 0 ? rows.length + ' marked done · proof not checked here' :
    remaining + ' left of ' + rows.length;
  return { roadmap, roadmap_source: source, roadmap_notice: messages[source] || null,
    remaining, roadmap_summary: summary };
}

module.exports = { read, progress, proseLines, openSuggestion };
