'use strict';

// Tells a file Atris shipped from one the person has changed, so an update can
// refresh the first and never replace the second. shipped-files-history.json
// holds every version published up to 3.102.5. Later versions add their own
// texts to .atris/shipped-files.json in each project (and in the home folder
// for global skills), so the history file never needs another edit.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const history = require('./shipped-files-history.json');

const PACKAGE_ROOT = path.join(__dirname, '..');
const RECORD = path.join('.atris', 'shipped-files.json');
const digest = text => createHash('sha256').update(text.replace(/\r\n/g, '\n').trimEnd()).digest('hex').slice(0, 16);

function readRecord(root) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(root, RECORD), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// Returns a check: is this text something other than what Atris shipped?
function editedCheck(root) {
  const known = new Set([...history, ...readRecord(root)]);
  return text => text.trim() !== '' && !known.has(digest(text));
}

function packageTexts(files, pkgRoot) {
  const found = files.map(file => path.join(pkgRoot, file)).filter(file => fs.existsSync(file));
  const skills = path.join(pkgRoot, 'atris', 'skills');
  if (fs.existsSync(skills)) {
    for (const entry of fs.readdirSync(skills, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) found.push(path.join(entry.parentPath, entry.name));
    }
  }
  return found.map(file => fs.readFileSync(file, 'utf8'));
}

// Remember this version's texts. Writes nothing when all are already known.
function recordShipped(root, files, pkgRoot = PACKAGE_ROOT) {
  const known = new Set([...history, ...readRecord(root)]);
  const fresh = new Set(packageTexts(files, pkgRoot).map(digest).filter(hash => !known.has(hash)));
  if (fresh.size === 0) return;
  const file = path.join(root, RECORD);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify([...readRecord(root), ...fresh].sort(), null, 2) + '\n');
}

module.exports = { editedCheck, recordShipped };
