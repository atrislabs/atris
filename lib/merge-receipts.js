'use strict';

// Compare local files with the records made at landing. This does not
// authenticate the reviewer or establish that the work stayed landed.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

// The task log needs neither a private mission name nor an absolute path.
function receiptLocation(root, name) {
  try {
    return { worktree_hash: digest(fs.realpathSync(root)), filename_hash: digest(name) };
  } catch {
    return {};
  }
}

function git(root, args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function registeredCopies(root) {
  const copies = new Map();
  const records = git(root, ['worktree', 'list', '--porcelain', '-z']).split('\0\0');
  for (const record of records) {
    const first = record.split('\0', 1)[0];
    if (!first.startsWith('worktree ')) continue;
    const dir = first.slice('worktree '.length);
    if (path.isAbsolute(dir)) copies.set(digest(dir), dir);
  }
  return copies;
}

function compare(root, review, copies) {
  const copy = copies.get(review.worktree_hash);
  if (!copy || !review.filename_hash) return 'unavailable';
  try {
    // A pruned checkout can be replaced by a different project at the
    // same address. Never follow a saved path or a linked runs folder.
    const common = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
    if (fs.realpathSync(copy) !== copy || git(copy, common) !== git(root, common)) return 'unavailable';
    const dir = path.join(copy, 'atris', 'runs');
    if (fs.realpathSync(dir) !== dir) return 'unavailable';
    const name = fs.readdirSync(dir).find(n => n.startsWith('mission-') && n.endsWith('.json') && digest(n) === review.filename_hash);
    if (!name) return 'unavailable';
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) return 'unavailable';
    const text = require('./receipt-evidence').readReceiptText(copy, file);
    if (digest(text) !== review.receipt_sha256) return 'changed';
    const receipt = JSON.parse(text);
    if (receipt.git_tree !== review.tree || Date.parse(receipt.at) !== Date.parse(review.reviewed_at)
        || git(root, ['rev-parse', '--verify', review.head + '^{commit}^{tree}']).trim() !== review.tree) return 'changed';
    return 'matched';
  } catch {
    return 'unavailable';
  }
}

function checkMergeReceipts(root, records) {
  // One PR can close several jobs. A job along for closure carries no
  // review of its own. Conflicting reviews must not mask a missing file.
  const heads = new Map();
  for (const { number, head, review } of records) {
    const key = number + '/' + head;
    if (!heads.has(key)) heads.set(key, { number, head, reviews: new Map() });
    if (review) heads.get(key).reviews.set(JSON.stringify(review), review);
  }
  let copies;
  const items = [];
  for (const { number, head, reviews } of heads.values()) {
    let status = 'unavailable';
    if (reviews.size) {
      if (!copies) {
        try { copies = registeredCopies(root); } catch { copies = new Map(); }
      }
      const states = Array.from(reviews.values(), r => compare(root, r, copies));
      status = states.find(s => s !== 'matched') || 'matched';
    }
    items.push({ number, head, status });
  }
  return { items, matched: items.filter(i => i.status === 'matched').length };
}

module.exports = { receiptLocation, checkMergeReceipts };
