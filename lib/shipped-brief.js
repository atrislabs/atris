'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { redacted } = require('./owner-brief');

function clean(value) {
  return redacted(String(value || '')).replace(/\b[A-Z][A-Z0-9]+-\d+\b/g, '').replace(/\b[0-9a-f]{7,40}\b/gi, '').replace(/—/g, ',').replace(/\s+/g, ' ').replace(/^[\s,:;.-]+|[\s,:;.-]+$/g, '').trim();
}
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function collectShippedBrief(root, { hours = 24, now = Date.now(), gitLog = null, distinctRefs = false } = {}) {
  hours = Number(hours);
  if (!Number.isFinite(hours) || hours <= 0) hours = 24;
  const cutoff = Number(now) - hours * 3600000;
  let tasks = [];
  try { const p = JSON.parse(fs.readFileSync(path.join(root, '.atris/state/tasks.projection.json'), 'utf8')); tasks = Array.isArray(p.tasks) ? p.tasks : []; } catch {}
  let commits = gitLog;
  if (!Array.isArray(commits)) {
    try { commits = git(root, ['log', '--no-merges', `--since=${new Date(cutoff).toISOString()}`, '--format=%H%x00%cI%x00%s']).split('\n').filter(Boolean).map(line => { const [sha, when, title] = line.split('\0'); return { sha, when, title }; }); } catch { commits = []; }
  }
  const landed = [];
  const seen = new Set();
  function add(item) {
    const key = distinctRefs && item.undo_ref ? item.source + ':' + item.undo_ref : item.title.toLowerCase();
    if (!item.title || seen.has(key)) return;
    seen.add(key); landed.push(item);
  }
  for (const c of commits) {
    const when = c.when || c.date || c.committed_at;
    const time = Date.parse(when);
    if (!Number.isFinite(time) || time < cutoff || time > Number(now)) continue;
    const ref = String(c.sha || c.hash || c.commit || '');
    add({ title: clean(c.title || c.subject || c.message), summary: clean(c.summary), when, source: 'git', reversible: /^[a-f0-9]{40}$/i.test(ref), undo_ref: ref });
  }
  const held = [];
  for (const t of tasks) {
    const status = String(t.status || '').toLowerCase();
    // The saved job list keeps its times as numbers, which Date.parse does not read.
    const at = new Date(t.completed_at || t.landed_at || t.done_at || t.updated_at || t.updatedAt || NaN);
    const when = Number.isNaN(at.getTime()) ? null : at.toISOString();
    const title = clean(t.title || t.summary);
    if (['done', 'landed'].includes(status) && Date.parse(when) >= cutoff && Date.parse(when) <= Number(now)) {
      add({ title, summary: clean(t.summary || t.description), when, source: 'task', reversible: false, undo_ref: String(t.id || t.display_id || '') });
    } else if (['review', 'needs-human', 'needs_human', 'protected'].includes(status) || (t.protected && !['done', 'landed'].includes(status))) {
      held.push({ title: title || 'an item needs your review', reason: clean(t.reason || t.review_reason || 'waiting for your review'), when });
    }
  }
  landed.sort((a, b) => Date.parse(b.when) - Date.parse(a.when));
  landed.forEach((item, i) => { item.index = i + 1; });
  const summary_line = `${landed.length} ${landed.length === 1 ? 'change landed' : 'changes landed'} on their own in the last ${hours}h.${held.length ? ` ${held.length} sensitive ${held.length === 1 ? 'item waited' : 'items waited'} for you.` : ''}`;
  return { hours, generated_at: new Date(now).toISOString(), landed, held, summary_line };
}
function renderShippedBrief(brief) {
  const lines = [brief.summary_line, '', 'landed on their own:'];
  if (!brief.landed.length) lines.push('  nothing landed in this window.');
  for (const item of brief.landed) lines.push(`${item.index}. ${item.title}${item.summary && item.summary !== item.title ? `: ${item.summary}` : ''}`);
  if (brief.held.length) { lines.push('', 'waiting for your tap:'); for (const item of brief.held) lines.push(`  ${item.title}: ${item.reason}`); }
  lines.push('', 'undo any change: atris element undo <n>  |  visual view: atris element inspect');
  return lines.join('\n');
}
// The numbers a person was shown. A change that lands later, or an undo, moves every
// number in a new count, so undo <n> reads the list as it was on their screen.
const SHOWN_LIST = '.atris/state/feed/shipped-shown.json';
function rememberShown(root, brief) {
  const file = path.join(root, SHOWN_LIST);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(brief.landed.map(item => (item.reversible ? item.undo_ref : 'not a commit'))));
  } catch {}
}
function shownRef(root, number) {
  const file = path.join(root, SHOWN_LIST);
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > 86400000) return null; // a list from another day is not on the screen now
    return JSON.parse(fs.readFileSync(file, 'utf8'))[number - 1] || 'not a commit';
  } catch { return null; }
}
function undoShippedItem(root, target, { dryRun = false, hours = 24, now = Date.now() } = {}) {
  const brief = collectShippedBrief(root, { hours, now });
  let input = String(target || '');
  if (/^[1-9]\d{0,5}$/.test(input)) input = shownRef(root, Number(input)) || input;
  let item = /^[1-9]\d{0,5}$/.test(input) ? brief.landed[Number(input) - 1] : brief.landed.find(x => x.source === 'git' && x.undo_ref.startsWith(input) && /^[a-f0-9]{7,40}$/i.test(input));
  if (!item && /^[a-f0-9]{7,40}$/i.test(input)) {
    try {
      const commit = git(root, ['rev-parse', '--verify', `${input}^{commit}`]);
      item = { undo_ref: commit, reversible: true, title: clean(git(root, ['show', '-s', '--format=%s', commit])) || 'the change' };
    } catch {}
  }
  if (!item || !item.reversible || !/^[a-f0-9]{40}$/i.test(item.undo_ref)) return { ok: false, error: 'no reversible change found.' };
  const commit = item.undo_ref;
  try {
    git(root, ['merge-base', '--is-ancestor', commit, 'HEAD']);
    if (git(root, ['rev-list', '--parents', '-n', '1', commit]).split(/\s+/).length !== 2) return { ok: false, error: 'no reversible change found.' };
    const gitPath = git(root, ['rev-parse', '--git-path', 'REVERT_HEAD']);
    if (fs.existsSync(path.resolve(root, gitPath))) return { ok: false, error: 'another revert is already in progress.' };
    // The feed's own notes live in .atris and are not the person's unsaved work.
    if (git(root, ['status', '--porcelain', '--', ':(top)', ':(exclude).atris'])) return { ok: false, error: 'working copy has uncommitted changes; stash or commit first before undoing.' };
  } catch { return { ok: false, error: 'could not verify the change safely.' }; }
  if (dryRun) return { ok: true, dry_run: true, title: item.title, commit, command: `git revert --no-edit ${commit}` };
  try { git(root, ['revert', '--no-edit', commit]); } catch {
    let already = false;
    try { already = !git(root, ['diff', '--name-only', 'HEAD', '--', ':(top)', ':(exclude).atris']); } catch {}
    try { git(root, ['revert', '--abort']); } catch {}
    if (already) return { ok: false, error: 'nothing to undo: that change is already undone.' };
    return { ok: false, error: 'revert had conflicts and was aborted cleanly.' };
  }
  const headSha = git(root, ['rev-parse', 'HEAD']);
  try { require('./element-ops').postIdempotent(root, { text: `undid ${item.title}.` }); } catch {}
  return { ok: true, undone: item.title, revert_commit: headSha };
}
module.exports = { collectShippedBrief, renderShippedBrief, rememberShown, undoShippedItem };
