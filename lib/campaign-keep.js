// atris campaign keep: a one-minute timer that runs `atris campaign wake`,
// so a campaign's promise to check again holds while no terminal is open
// (atris/features/campaign/promise.md). launchd on macOS, cron elsewhere.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MARKER = 'ATRIS_CAMPAIGN_WAKE';

function xml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

// The job a timer runs. Campaign wake is the default; `atris idea on` passes
// its own (idea tick every ten minutes).
const CAMPAIGN_WAKE_JOB = Object.freeze({
  name: 'campaign-wake',
  args: ['campaign', 'wake', '--json'],
  every_seconds: 60,
  marker: MARKER,
});

// The minute field only counts within one hour: */180 would fire hourly.
function cronSchedule(seconds) {
  const minutes = Math.max(1, Math.round(Number(seconds || 60) / 60));
  if (minutes === 1) return '* * * * *';
  if (minutes < 60) return `*/${minutes} * * * *`;
  const hours = Math.round(minutes / 60);
  if (hours >= 168) return '0 0 * * 0';
  return hours >= 24 ? '0 0 * * *' : `0 */${hours} * * *`;
}

// One timer per checkout: the label and marker carry a short hash of its root.
function planKeep({ root, home, platform = process.platform, homeDir = os.homedir(), nodeBin = 'node', atrisBin, envPath = process.env.PATH || '', job = CAMPAIGN_WAKE_JOB }) {
  const slot = crypto.createHash('sha256').update(root).digest('hex').slice(0, 8);
  const every = Number(job.every_seconds) || 60;
  // node by name on the saved PATH, so upgrading node does not break the timer.
  const command = ['/usr/bin/env', nodeBin, atrisBin, ...job.args];
  const logPath = path.join(home, job.log || `${job.name}.log`);
  const base = { root, slot, log_path: logPath, command: command.join(' '), every_seconds: every };
  if (platform === 'darwin') {
    const label = `ai.atris.${job.name}.${slot}`;
    const file = path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
    const contents = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>${command.map((part) => `<string>${xml(part)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(envPath)}</string><key>ATRIS_SKIP_UPDATE_CHECK</key><string>1</string></dict>
  <key>StartInterval</key><integer>${every}</integer>${job.at_once ? '\n  <key>RunAtLoad</key><true/>' : ''}
  <key>StandardOutPath</key><string>${xml(logPath)}</string>
  <key>StandardErrorPath</key><string>${xml(logPath)}</string>
</dict>
</plist>
`;
    return { ...base, kind: 'launchd', label, file, contents };
  }
  const marker = `${job.marker || MARKER}_${slot}`;
  const line = `${cronSchedule(every)} cd ${shellQuote(root)} && PATH=${shellQuote(envPath)} ATRIS_SKIP_UPDATE_CHECK=1 ${command.map(shellQuote).join(' ')} >> ${shellQuote(logPath)} 2>&1 # ${marker}`;
  return { ...base, kind: 'cron', marker, crontab_line: line };
}

// Bytes in and bytes out: latin1 carries any crontab there and back unchanged.
const CRON = { encoding: 'latin1', timeout: 10000 };
const LAUNCHD = { encoding: 'utf8', timeout: 10000 };
const said = (r) => String((r.error && r.error.message) || r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n')[0];

// The person's own jobs are in this text, and whatever is written back is made
// from it. So a crontab that could not be read is an error, never an empty one.
// cron exits with 1 both for "none yet" and for "not allowed", so here only its
// words tell the two apart. Any words not known to mean "none" are an error.
function readCrontab(spawn) {
  const r = spawn('crontab', ['-l'], CRON);
  if (r.status === 0) return { text: String(r.stdout || '') };
  const none = /^(?:crontab: )?(?:no crontab for \S|can't open '[^'/]+': No such file or directory)/m.test(String(r.stderr || ''));
  if (r.status === 1 && none) return { text: '' };
  if (r.error && r.error.code === 'ENOENT') return { missing: true, error: 'this computer has no crontab program, so there is no timer to use' };
  return { error: `could not read your crontab, so it was left alone: ${said(r)}` };
}

// Every line but ours, byte for byte. Ours ends with our marker.
const lines = (text) => text.split(/(?<=\n)/);
const isOurs = (line, marker) => line.trimEnd().endsWith(`# ${marker}`);
const withoutMarker = (text, marker) => lines(text).filter((l) => !isOurs(l, marker)).join('');
const cronLine = (plan) => Buffer.from(plan.crontab_line, 'utf8').toString('latin1');

function writeCrontab(spawn, text) {
  const r = spawn('crontab', ['-'], { ...CRON, input: text });
  return r.status === 0 ? { ok: true } : { ok: false, error: `crontab failed: ${said(r)}` };
}

// Replaces any timer this checkout already has. Returns { ok, error? }.
function installKeep(plan, { spawn = spawnSync, uid = process.getuid && process.getuid() } = {}) {
  fs.mkdirSync(path.dirname(plan.log_path), { recursive: true });
  if (plan.kind === 'launchd') {
    fs.mkdirSync(path.dirname(plan.file), { recursive: true });
    fs.writeFileSync(plan.file, plan.contents, 'utf8');
    spawn('launchctl', ['bootout', `gui/${uid}/${plan.label}`], LAUNCHD);
    const r = spawn('launchctl', ['bootstrap', `gui/${uid}`, plan.file], LAUNCHD);
    if (r.status === 0) return { ok: true };
    // Left behind, this file would start the timer at the next login, after we said it is off.
    fs.rmSync(plan.file, { force: true });
    return { ok: false, error: `launchctl bootstrap failed: ${said(r)}` };
  }
  const had = readCrontab(spawn);
  if (had.error) return { ok: false, error: had.error };
  const rest = withoutMarker(had.text, plan.marker);
  return writeCrontab(spawn, `${rest}${rest && !rest.endsWith('\n') ? '\n' : ''}${cronLine(plan)}\n`);
}

function removeKeep(plan, { spawn = spawnSync, uid = process.getuid && process.getuid() } = {}) {
  if (plan.kind === 'launchd') {
    spawn('launchctl', ['bootout', `gui/${uid}/${plan.label}`], LAUNCHD);
    const had = fs.existsSync(plan.file);
    if (had) fs.unlinkSync(plan.file);
    return { ok: true, removed: had };
  }
  const had = readCrontab(spawn);
  if (had.missing) return { ok: true, removed: false }; // without cron there is no timer
  if (had.error) return { ok: false, error: had.error };
  const rest = withoutMarker(had.text, plan.marker);
  if (rest === had.text) return { ok: true, removed: false };
  const r = writeCrontab(spawn, rest);
  return r.ok ? { ok: true, removed: true } : r;
}

// What is set right now, asked from the computer and not from our own notes:
// { on, same } or { error }. same: it is this plan to the letter, so it does
// not point at an older place.
function readKeep(plan, { spawn = spawnSync, uid = process.getuid && process.getuid() } = {}) {
  if (plan.kind === 'launchd') {
    let text = '';
    try { text = fs.readFileSync(plan.file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return { error: e.message }; }
    const on = Boolean(text) && spawn('launchctl', ['print', `gui/${uid}/${plan.label}`], LAUNCHD).status === 0;
    return { on, same: on && text === plan.contents };
  }
  const had = readCrontab(spawn);
  if (had.missing) return { on: false, same: false };
  if (had.error) return { error: had.error };
  const ours = lines(had.text).filter((l) => isOurs(l, plan.marker) && !l.trimStart().startsWith('#')).map((l) => l.trimEnd());
  return { on: ours.length > 0, same: ours.length === 1 && ours[0] === cronLine(plan) };
}

module.exports = { MARKER, installKeep, planKeep, readKeep, removeKeep };
