'use strict';

// Executable lookup without a shell. Engine routing probes every missing
// tool once a minute; spawning `sh -c 'command -v ...'` for each one cost
// tens of milliseconds on ordinary status commands and serialized the whole
// process behind child-process startup.

const fs = require('fs');
const path = require('path');

function safeBinName(bin) {
  return String(bin || '').replace(/[^A-Za-z0-9_.-]/g, '');
}

function pathDelimiter(platform) {
  return platform === 'win32' ? ';' : ':';
}

function executableExtensions(platform, env) {
  if (platform !== 'win32') return [''];
  const extensions = String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
  return [...new Set(['', ...extensions])];
}

// A POSIX shell gives itself this default search path when PATH is absent;
// an explicitly empty PATH still means the current directory only.
function defaultPath(platform) {
  return platform === 'win32' ? '' : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
}

function executableFile(file, platform) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The first executable named `bin` on PATH, or ''. An empty PATH entry means
// the current directory, as it does for the shell. Windows also tries the
// PATHEXT forms; POSIX requires the executable bit.
function findBin(bin, { env = process.env, platform = process.platform, cwd = process.cwd(), pathValue } = {}) {
  const safe = safeBinName(bin);
  if (!safe) return '';
  const rawPath = pathValue !== undefined ? pathValue : (env.PATH === undefined ? defaultPath(platform) : env.PATH);
  const dirs = String(rawPath || '').split(pathDelimiter(platform));
  const extensions = executableExtensions(platform, env);
  for (const entry of dirs) {
    const dir = path.resolve(cwd, entry || '.');
    for (const extension of extensions) {
      const candidate = path.join(dir, safe + extension);
      if (executableFile(candidate, platform)) return candidate;
    }
  }
  return '';
}

function binInstalled(bin, options = {}) {
  return Boolean(findBin(bin, options));
}

module.exports = { binInstalled, findBin, safeBinName };
