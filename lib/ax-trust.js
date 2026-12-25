'use strict';

// A project folder can carry settings that start programs or skip approval:
// hooks, MCP servers and permission allow rules. ax uses them only after the
// person at this computer trusts that folder. A later change to those settings
// asks again. Settings in the person's own home folder always apply.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { stateHome } = require('./state-home');

const PARTS = {
  '.mcp.json': (data) => data.mcpServers || data.servers,
  '.atris/mcp.json': (data) => data.mcpServers || data.servers,
  '.atris/hooks.json': (data) => data.hooks || data,
  '.atris/settings.json': (data) => data.permissions && data.permissions.allow,
  '.claude/settings.json': (data) => data.permissions && data.permissions.allow,
};

function realOr(target) {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

function storePath() {
  return path.join(stateHome(), '.atris', 'ax-trusted-folders.json');
}

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

// The settings in one file that need trust, or null when it has none.
function guardedPart(root, rel) {
  const data = readJson(path.join(root, rel));
  const part = data && PARTS[rel](data);
  return part && typeof part === 'object' && Object.keys(part).length ? part : null;
}

function digest(part) {
  return crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex');
}

function isTrusted(cwd, rel) {
  const root = realOr(cwd);
  if (root === realOr(stateHome())) return true;
  const part = guardedPart(root, rel);
  if (!part) return true;
  const saved = (readJson(storePath()) || {})[root];
  return Boolean(saved && saved[rel] === digest(part));
}

function untrustedFiles(cwd) {
  return Object.keys(PARTS).filter((rel) => !isTrusted(cwd, rel));
}

function trustFolder(cwd, rels = Object.keys(PARTS)) {
  const root = realOr(cwd);
  const file = storePath();
  const store = readJson(file) || {};
  const saved = { ...store[root] };
  const trusted = [];
  for (const rel of rels) {
    const part = guardedPart(root, rel);
    if (!part) continue;
    saved[rel] = digest(part);
    trusted.push({ file: rel, settings: part });
  }
  if (!trusted.length) return trusted;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...store, [root]: saved }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return trusted;
}

module.exports = { isTrusted, untrustedFiles, trustFolder };
