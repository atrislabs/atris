'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const history = require('./guide-history.json').slice().sort((a, b) => b[0] - a[0]);

const packageRoot = path.join(__dirname, '..');
const clean = text => text.replace(/\r\n/g, '\n').trimEnd();
const digest = text => createHash('sha256').update(text).digest('hex');

// A familiar first line is not proof that the rest of a guide belongs to us.
// Match the longest complete shipped text. Keep everything appended after it.
function revisedGuide(current, template) {
  const source = clean(template);
  const text = current.replace(/\r\n/g, '\n');
  if (!source) throw new Error('empty package guide');
  // The legacy two-line starter is safe only when it has no project body.
  if (!text.trim() || text.trimEnd() === '# atris.md\n\n> Drop this file anywhere. AI agent team activates.') return template;
  if (text.trimEnd() === source) return current;
  for (const [length, hash] of history) {
    if (text.length < length || (text[length] && text[length] !== '\n')) continue;
    if (digest(text.slice(0, length)) !== hash) continue;
    if (length === source.length && text.startsWith(source)) return current;
    const crlf = current.slice(0, length).includes('\r\n');
    const original = crlf ? text.slice(0, length).replace(/\n/g, '\r\n') : text.slice(0, length);
    if (!current.startsWith(original)) return null;
    return (crlf ? source.replace(/\n/g, '\r\n') : source) + current.slice(original.length);
  }
  return text.startsWith(source + '\n') ? current : null;
}

function installExclusive(source, file) {
  try {
    fs.linkSync(source, file);
  } catch (error) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS'].includes(error.code)) throw error;
    fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
  }
}

// Move the old file aside before comparing. Installing via an exclusive link
// leaves a concurrent save in place. Keep both copies if both were edited.
function installGuide(file, stat, current, next) {
  const temp = file + '.' + randomUUID();
  const saved = temp + '.previous';
  fs.writeFileSync(temp, next, { flag: 'wx', mode: stat?.mode });
  try {
    if (stat) fs.renameSync(file, saved);
    try {
      const changed = stat && (!fs.lstatSync(saved).isFile() || fs.readFileSync(saved, 'utf8') !== current);
      installExclusive(changed ? saved : temp, file);
      if (stat) fs.unlinkSync(saved);
      return changed ? 'custom' : 'updated';
    } catch (error) {
      if (stat) {
        try { installExclusive(saved, file); fs.unlinkSync(saved); }
        catch { throw new Error('another write interrupted the update. previous guide saved at ' + saved); }
      }
      throw error;
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function syncGuide(root, { pkgRoot = packageRoot, dryRun = false, create = false } = {}) {
  const folder = path.join(root, 'atris');
  const file = path.join(folder, 'atris.md');
  if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return 'missing';
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat && !create) return 'missing';
  if (stat && (!stat.isFile() || stat.nlink > 1)) return 'custom';
  const current = stat ? fs.readFileSync(file, 'utf8') : '';
  if (current.includes('\uFFFD')) return 'custom';
  if (!create && !current.trim()) return 'custom';
  const next = revisedGuide(current, fs.readFileSync(path.join(pkgRoot, 'atris.md'), 'utf8'));
  if (next === null) return 'custom';
  if (next === current) return 'unchanged';
  return dryRun ? 'updated' : installGuide(file, stat, current, next);
}

// A previous CLI or a direct npm install cannot run the new updater. Catch
// those projects on their next packaged boot, without running a full sync.
function refreshInstalledGuide(root, { pkgRoot = packageRoot, automatic = false, env = process.env } = {}) {
  try {
    if (fs.existsSync(path.join(pkgRoot, '.git')) || !fs.existsSync(path.join(pkgRoot, 'atris.md')) ||
        fs.existsSync(path.join(root, '.atris', 'business.json')) || root.split(path.sep).includes('atris-business')) return '';
    if (automatic && (env.CI || /^(0|off|false|no|notify)$/i.test(env.ATRIS_AUTO_UPDATE || '') ||
        fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false })?.isFile())) return '';
    const action = syncGuide(root, { pkgRoot });
    if (action === 'updated') return 'updated atris/atris.md';
    if (action === 'custom' && !automatic) return 'kept your custom atris/atris.md. review the installed guide for changes.';
  } catch (error) {
    return 'could not refresh atris/atris.md. ' + error.message;
  }
  return '';
}

module.exports = { syncGuide, refreshInstalledGuide };
