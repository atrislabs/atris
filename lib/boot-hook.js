'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { installGlobalAntigravityHook, checkHarnessHooks } = require('./harness-hooks');

function doctorReport(report, root, cwd) {
  const status = installed => installed ? 'installed' : 'missing';
  const receipts = report.recentReceipts.slice(-3).map(entry => entry.harness || 'unknown');
  const lines = [
    'claude hook: ' + status(report.claude),
    'codex hook: ' + status(report.codex) + ' (' + report.codexTrust + ')',
    'antigravity repo hook: ' + status(report.antigravityRepo),
    'antigravity global hook: ' + status(report.antigravityGlobal),
    'recent boot receipts: ' + (receipts.join(', ') || 'none'),
  ];
  const fixes = [];
  if (!report.claude || !report.codex || !report.antigravityRepo) fixes.push('atris sync --yes');
  if (!report.antigravityGlobal) fixes.push('atris boot --install-global');
  if (report.codexTrust !== 'trusted') {
    lines.push('in codex, open /hooks and approve the project session start hook.');
    fixes.push('codex');
  }
  if (fixes.length) {
    if (root !== cwd) fixes.unshift("cd '" + root.replaceAll("'", "'\"'\"'") + "'");
    lines.push('run: ' + fixes.join(' && '));
  }
  return lines.join('\n') + '\n';
}

function findAncestor(candidates, marker, directory = false) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    let dir = path.resolve(candidate);
    while (true) {
      const stat = fs.statSync(path.join(dir, 'atris', marker), { throwIfNoEntry: false });
      if (directory ? stat?.isDirectory() : stat?.isFile()) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

function resolveWorkspaceRoot(payload = {}, cwd = process.cwd()) {
  const candidates = [payload.cwd, Array.isArray(payload.workspacePaths) && payload.workspacePaths[0], cwd];
  return findAncestor(candidates, 'atris.md') || findAncestor(candidates, 'MAP.md');
}

function readHookStdin(stream, timeoutMs = 250) {
  if (!stream || stream.isTTY) return Promise.resolve({});
  return new Promise(resolve => {
    const chunks = [];
    function onData(chunk) { chunks.push(Buffer.from(chunk)); }
    function finish(payload = {}) {
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
      stream.pause();
      resolve(payload);
    }
    function onError() { finish(); }
    function onEnd() {
      try { finish(JSON.parse(Buffer.concat(chunks).toString()) || {}); }
      catch { finish(); }
    }
    const timer = setTimeout(onError, Math.min(timeoutMs, 250));
    stream.once('error', onError);
    stream.once('end', onEnd);
    stream.on('data', onData);
  });
}

function claimSessionMarker(harness, sessionKey, { tmpdir = os.tmpdir(), now = Date.now() } = {}) {
  if (!sessionKey) return true;
  const dir = path.join(tmpdir, 'atris-boot');
  fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, createHash('sha1').update(harness + ':' + sessionKey).digest('hex'));
  let fd;
  try { fd = fs.openSync(marker, 'wx'); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (now - fs.statSync(marker).mtimeMs < 60000) return false;
    // A second claimant may have refreshed the expired marker while we waited.
    const lock = marker + '.refresh';
    try { fd = fs.openSync(lock, 'wx'); }
    catch (err) { if (err.code === 'EEXIST') return false; throw err; }
    try {
      if (now - fs.statSync(marker).mtimeMs < 60000) return false;
      fs.writeFileSync(marker, String(now));
      return true;
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  }
  try { fs.writeFileSync(fd, String(now)); }
  finally { fs.closeSync(fd); }
  return true;
}

function collectLiveBootData(root, { env = process.env, includeVoice = false } = {}) {
  const data = { root, projectName: path.basename(root), ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    branch: 'n/a', behind: 'n/a', horizon: '', glance: {} };
  try {
    data.branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: root, timeout: 250, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env, ATRIS_IN_HOOK: '1' },
    }).trim();
  } catch {}
  try { data.behind = require('./checkout-sync').checkoutBehind(root)?.count || 0; } catch {}
  try { data.glance = require('./state-detection').getTaskGlance(path.join(root, 'atris')) || {}; } catch {}
  try {
    const state = require('../commands/autopilot').readEndgameState(root);
    if (state.slug !== 'unset') data.horizon = state.horizon || state.slug;
  } catch {}
  if (includeVoice) {
    try { data.voiceCard = require('./voice-card').voiceCardForRoot(root).split('\n')[0].slice(0, 240); } catch {}
  }
  return data;
}

const singleLine = value => String(value).replace(/[\r\n]+/g, ' ');
function renderBootCard(data, { isSubagent = false } = {}) {
  const { projectName, root, branch, behind, glance, ts } = data;
  const workspace = 'Workspace: ' + singleLine(projectName + ' (' + root + ') | branch ' + branch);
  const north = 'North Star: ' + singleLine(data.horizon || 'unset');
  const map = 'MAPFIRST: read atris/MAP.md before searching or grepping';
  if (isSubagent) return ['ATRIS BOOT CARD (subagent) · live ' + ts, workspace, map, north].join('\n');
  const lines = ['ATRIS BOOT CARD · live ' + ts, workspace,
    `Behind: ${behind} | Active: ${glance.active ?? 'n/a'} | Waiting review: ${glance.review ?? 'n/a'} | Backlog: ${glance.backlog ?? 'n/a'}`,
    north, map, 'Commands: atris status | atris task list | atris timestone | atris sync',
    'Rules: never edit atris/TODO.md by hand; use atris task; work in clean worktrees'];
  if (data.voiceCard) lines.push('Voice: ' + singleLine(data.voiceCard));
  return lines.join('\n');
}

function isChild(payload) {
  return Boolean(payload.conversationId && payload.rootConversationId && payload.conversationId !== payload.rootConversationId);
}

function formatHookEnvelope(harness, payload, card) {
  if (!card) return harness === 'antigravity' ? '{"injectSteps":[]}\n' : '';
  if (harness !== 'antigravity') return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: card } }) + '\n';
  // Antigravity SessionStart drops injectSteps if unknown metadata fields are attached.
  return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: card } }] }) + '\n';
}

function appendBootReceipt(root, entry) {
  try {
    const dir = path.join(root, '.atris');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'boot-receipts.jsonl'), JSON.stringify(entry) + '\n');
  } catch {}
}

async function runBootCommand(args = [], deps = {}) {
  const { cwd = process.cwd(), env = process.env, stdin = process.stdin, stdout = process.stdout } = deps;
  const homeDir = deps.homeDir || os.homedir();
  if (args.some(arg => ['--help', '-h', 'help'].includes(arg))) {
    stdout.write('Usage: atris boot [--doctor] [--install-global] [--dry-run]\n\nShow the start card your coding agent reads when it opens this folder.\n\n  --doctor          Check that your coding tools show it\n  --install-global  Turn it on for Antigravity in every folder\n');
    return 0;
  }
  if (args.includes('--install-global')) {
    const dryRun = args.includes('--dry-run');
    const { filePath, action } = installGlobalAntigravityHook(homeDir, { dryRun });
    stdout.write((dryRun ? 'dry run: ' : '') + action + ' ' + filePath + '\n');
    stdout.write('with .agents/hooks.json, both hooks share an atomic session marker so only one card fires per session start.\n');
    return 0;
  }
  if (args.includes('--doctor')) {
    const root = resolveWorkspaceRoot({}, cwd) || cwd;
    const report = checkHarnessHooks(root, { homeDir });
    stdout.write(args.includes('--json') ? JSON.stringify(report) + '\n' : doctorReport(report, root, cwd));
    return 0;
  }
  const index = args.findIndex(arg => arg === '--hook' || arg.startsWith('--hook='));
  const harness = index < 0 ? '' : args[index] === '--hook' ? args[index + 1] : args[index].slice(7);
  const empty = () => { stdout.write(formatHookEnvelope(harness, {}, '')); return 0; };
  try {
    if (index >= 0 && (env.ATRIS_NO_BOOT === '1' || env.ATRIS_IN_HOOK === '1' ||
      !['claude', 'codex', 'antigravity'].includes(harness))) return empty();
    const payload = harness ? await readHookStdin(stdin) : {};
    const root = resolveWorkspaceRoot(payload, cwd) || (!harness && findAncestor([cwd], '', true));
    if (!root && !harness) {
      stdout.write('No atris folder here. Run atris init to set one up.\n');
      return 0;
    }
    if (!root) return empty();
    const sessionKey = payload.conversationId || payload.session_id || '';
    if (harness && !claimSessionMarker(harness, sessionKey)) return empty();
    const subagent = (harness === 'antigravity' && isChild(payload)) || env.ATRIS_BOOT_COMPACT === '1';
    const data = collectLiveBootData(root, { env, includeVoice: harness === 'antigravity' && !subagent });
    let card = renderBootCard(data, { isSubagent: subagent });
    if (!subagent && !args.includes('--dry-run')) {
      const note = require('./project-guide').refreshInstalledGuide(root, { automatic: true, env });
      if (note) card += '\n' + note;
    }
    const { glance, behind } = data;
    stdout.write(harness ? formatHookEnvelope(harness, payload, card) : card + '\n');
    appendBootReceipt(root, { ts: data.ts, harness: harness || 'cli', session_id: sessionKey, subagent, root, behind, active: glance.active ?? 'n/a' });
    return 0;
  } catch (error) {
    if (index >= 0) return empty();
    throw error;
  }
}

module.exports = { runBootCommand, resolveWorkspaceRoot, readHookStdin, claimSessionMarker,
  collectLiveBootData, renderBootCard, formatHookEnvelope, appendBootReceipt };
