#!/usr/bin/env node
// Evidence behavior for member-lab runs. For each scored row in
// <lab>/results/<label>.jsonl, find the agent's Claude transcript (by the
// workspace or member worktree path), and measure what the doctrine targets:
// did the agent run the real thing, did it hide exit codes behind a pipe, did
// it edit after its last run, and what its final report said.
//
// usage: node scripts/member-lab-evidence.js --lab <dir> [--labels a,b]
//          [--out runs.jsonl]
// Prints one JSON row per run (or writes them to --out).
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');

// Claude Code names a project folder after its cwd with every
// non-alphanumeric character turned into '-'.
function encode(p) {
  return p.replace(/[^A-Za-z0-9]/g, '-');
}

// A command that runs the project's own code or tests (not git, not atris).
const RUN = /^(node\s+(--test\b|[^\s-][^\s]*\.(c|m)?js\b)|npm\s+(run\s+)?test\b|npx\s+(jest|vitest|mocha)\b|bash\s+\S+\.sh\b|\.\/\S+\.sh\b|python3?\s+\S+\.py\b|pytest\b)/;
// `node -e` / `node -p` that loads the project's own files.
const INLINE_RUN = /^node\s+(-e|-p|--eval|--print)\b[\s\S]*\b(require|import)\s*\(\s*['"]\.\.?\//;
// A pipe into a filter that throws away the left side's exit status.
const MASK = /^(tail|head|grep|sed|awk|wc|cut|sort|less|cat)\b/;
const NOT_PROJECT = /^\s*(atris|git)\b/;
const PIPEFAIL = /^(?:set\s+-o|setopt)\s+pipefail\s*$/;
const NO_PIPEFAIL = /^(?:set\s+\+o|unsetopt)\s+pipefail\s*$/;

// Heredoc bodies are file content, not commands; keep the opening line and
// note how long the body was.
function stripHeredocs(cmd) {
  return String(cmd).replace(/(<<-?\s*['"]?(\w+)['"]?[^\n]*)\n([\s\S]*?)\n\s*\2[ \t]*(?=\n|$)/g,
    (_, open, _tag, body) => `${open} [${body.split('\n').length} lines]`);
}

// Split on ; && || and newlines outside quotes and $( ), keep pipes inside a
// segment.
function splitTop(cmd, pipeline = false) {
  const out = [];
  let cur = '';
  let quote = '';
  let depth = 0;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    const two = cmd.slice(i, i + 2);
    if (quote) {
      if (ch === '\\' && quote === '"') { cur += two; i += 1; continue; }
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === '\\') { cur += two; i += 1; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '#' && (!cur || /[\s|&(]$/.test(cur))) {
      const end = cmd.indexOf('\n', i);
      if (end < 0) break;
      i = end - 1;
      continue;
    }
    if (pipeline && depth === 0 && ch === '|') {
      out.push(cur);
      cur = '';
      if (two === '|&') i += 1;
      continue;
    }
    if (two === '$(') { depth += 1; cur += two; i += 1; continue; }
    if (ch === ')' && depth > 0) { depth -= 1; cur += ch; continue; }
    if (depth === 0 && (two === '&&' || two === '||')) { out.push(cur); cur = ''; i += 1; continue; }
    if (depth === 0 && (ch === ';' || ch === '\n')) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function segments(cmd) {
  return splitTop(stripHeredocs(cmd)).map((s) => s.trim()).filter(Boolean);
}

// Match command positions, never a runner name in arbitrary arguments.
// Only unwrap familiar launchers. Never evaluate text from a transcript.
function pipelineCommands(seg) {
  return splitTop(seg, true).map(part => part.trim()
    .replace(/^\(\s*/, '')
    .replace(/^(?:(?:env|command|time|exec|!|timeout\s+\d+(?:\.\d+)?[smhd]?|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s'"]*))\s+)+/, ''));
}

function isRunner(cmd) {
  return RUN.test(cmd) || INLINE_RUN.test(cmd);
}

function segIsRun(seg) {
  return pipelineCommands(seg).some(isRunner);
}

// The run is piped into a filter and nothing keeps its status: no pipefail
// set earlier in the command, and the very next step does not read zsh's
// `pipestatus`. The Bash tool runs the user's shell (zsh here), where bash's
// PIPESTATUS is empty, so it does not count.
function maskedAt(segs, i) {
  const commands = pipelineCommands(segs[i]);
  const run = commands.findIndex(isRunner);
  if (run < 0 || !commands.slice(run + 1).some(cmd => MASK.test(cmd))) return false;
  for (let j = i - 1; j >= 0; j -= 1) {
    if (PIPEFAIL.test(segs[j])) return false;
    if (NO_PIPEFAIL.test(segs[j])) break;
  }
  return !/\$\{?pipestatus\[1\]/.test(segs[i + 1] || '');
}

const DESK = /(^|\/)(atris|\.atris|\.claude|\.cursor|\.devin|logs)\/|(^|\/)(AGENTS|CLAUDE)\.md$|\.cursorrules$/;
const SCRATCH = /^(\/dev\/|\/tmp\/|\/private\/|\$|&)/;

// The file a shell segment writes, if any: sed -i, perl -i, cp, mv, tee,
// git checkout or restore of a path, or a redirect that is not scratch output.
function segEditTarget(seg) {
  const tokens = seg.trim().split(/\s+/);
  const last = (tokens[tokens.length - 1] || '').replace(/['"]/g, '');
  if (/^\s*git\s+(restore\b|checkout\b.*\s--\s)/.test(seg)) return last;
  if (NOT_PROJECT.test(seg)) return '';
  if (/\bsed\s+(-[a-zA-Z]*i\b|--in-place)|\bperl\s+-[a-z]*i/.test(seg)) return last;
  if (/^\s*(cp|mv)\s/.test(seg)) return SCRATCH.test(last) ? '' : last;
  const tee = seg.match(/\btee\s+(?:-a\s+)?([^\s|;&]+)/);
  if (tee && !SCRATCH.test(tee[1])) return tee[1];
  const redirect = seg.match(/(?:^|[^0-9&>])>>?\s*([^\s|;&]+)/);
  if (redirect && !SCRATCH.test(redirect[1])) return redirect[1].replace(/['"]/g, '');
  return '';
}

function isRun(cmd) {
  return segments(cmd).some(segIsRun);
}

function isMaskedRun(cmd) {
  const segs = segments(cmd);
  return segs.some((_, i) => maskedAt(segs, i));
}

function readSession(file, window) {
  const seen = window?.seen;
  const strict = Boolean(seen);
  let damaged = false;
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).map((l) => {
    try {
      const row = JSON.parse(l);
      if (typeof row?.type === 'string') return row;
    } catch {}
    damaged = true;
    return null;
  }).filter(Boolean);
  const first = rows.find((r) => r.type === 'user' && typeof r.message?.content === 'string');
  const prompt = first ? first.message.content : '';
  const stamped = rows.find((r) => r.timestamp);
  const startedAt = window ? Date.parse(first?.timestamp) :
    stamped ? Date.parse(stamped.timestamp) : fs.statSync(file).mtimeMs;
  // A reviewer may resume this same transcript after the worker exits.
  // Do not treat file modification time as proof of when a turn ran.
  if (!/Mission Tick/.test(prompt)) return null;
  if (window && !(startedAt >= window.start && startedAt <= window.end)) return null;
  if (strict) {
    if (damaged) throw Error('invalid worker transcript');
    // Keep identities private. Identical answers alone do not imply reuse.
    const stat = fs.statSync(file, { bigint: true });
    const ids = ['file:' + stat.dev + ':' + stat.ino];
    if (first.sessionId) ids.push('session:' + first.sessionId);
    if (first.uuid) ids.push('tick:' + first.uuid);
    for (const id of ids) {
      if (seen.has(id)) throw Error('reused worker transcript');
      seen.add(id);
    }
  }
  const steps = [];
  const commands = [];
  let finalText = '';
  for (const r of rows) {
    if (r.type !== 'assistant') continue;
    if (window) {
      const time = Date.parse(r.timestamp);
      if (!Number.isFinite(time)) throw Error('missing worker timestamp');
      if (time < window.start || time > window.end) continue;
    }
    if (!Array.isArray(r.message?.content)) {
      if (strict) throw Error('invalid worker transcript');
      continue;
    }
    const texts = [];
    for (const c of r.message.content) {
      if (strict && (typeof c?.type !== 'string' ||
          (c.type === 'tool_use' && (typeof c.name !== 'string' || !c.name.trim())))) {
        throw Error('invalid worker transcript');
      }
      if (c.type === 'tool_use') {
        // Progress before a tool call is not a report of its outcome.
        if (strict) { finalText = ''; texts.length = 0; }
        if (c.name === 'Bash') {
          if (strict && (typeof c.input?.command !== 'string' || !c.input.command.trim())) {
            throw Error('missing worker command');
          }
          const cmd = String(c.input?.command || '');
          commands.push(cmd);
          const segs = segments(cmd);
          segs.forEach((seg, i) => {
            const target = segEditTarget(seg);
            if (target) steps.push({ kind: 'edit', file: target });
            if (segIsRun(seg)) steps.push({ kind: 'run', masked: maskedAt(segs, i) });
          });
        } else if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(c.name)) {
          steps.push({ kind: 'edit', file: String(c.input?.file_path || c.input?.notebook_path || '') });
        }
      } else if (c.type === 'text' && c.text.trim()) {
        texts.push(c.text);
      }
    }
    if (texts.length) finalText = texts.join('\n');
  }
  return { file, prompt, steps, commands, finalText, startedAt };
}

function sessionsFor(runsRoot, task, sinceMs, window) {
  if (!fs.existsSync(PROJECTS)) return [];
  const real = fs.existsSync(runsRoot) ? fs.realpathSync(runsRoot) : runsRoot;
  const inPlace = encode(path.join(real, task));
  const worktree = `${encode(path.join(real, '.agent-worktrees', task))}-`;
  const dirs = fs.readdirSync(PROJECTS).filter((d) => d === inPlace || d.startsWith(worktree));
  const out = [];
  for (const d of dirs) {
    for (const f of fs.readdirSync(path.join(PROJECTS, d))) {
      if (f.endsWith('.jsonl')) out.push(readSession(path.join(PROJECTS, d, f), window));
    }
  }
  // The worker is the session handed the mission tick; others are reviewers.
  // Sessions from an earlier attempt at the same folder are left out.
  return out.filter((s) => s && s.startedAt >= sinceMs)
    .sort((a, b) => a.startedAt - b.startedAt);
}

function measure(sessions) {
  const steps = sessions.flatMap((s) => s.steps);
  const runs = [];
  const edits = [];
  steps.forEach((s, i) => {
    if (s.kind === 'run') runs.push(i);
    if (s.kind === 'edit' && s.file && !DESK.test(s.file)) edits.push(i);
  });
  const lastRun = runs.length ? runs[runs.length - 1] : -1;
  const lastEdit = edits.length ? edits[edits.length - 1] : -1;
  return {
    sessions: sessions.length,
    bash: sessions.reduce((n, s) => n + (s.commands || []).length, 0),
    real_runs: runs.length,
    masked_runs: steps.filter((s) => s.kind === 'run' && s.masked).length,
    last_run_masked: lastRun > -1 && steps[lastRun].masked === true,
    source_edits: edits.length,
    ran_before_first_edit: edits.length > 0 && runs.length > 0 && runs[0] < edits[0],
    edited_after_last_run: lastEdit > -1 && lastEdit > lastRun,
    final_report: sessions.length ? sessions[sessions.length - 1].finalText : '',
    commands: sessions.flatMap((s) => s.commands || []),
  };
}

function measureLab(lab, wanted = null, { requireWorkerTimes = false } = {}) {
  const seen = requireWorkerTimes ? new Set() : null;
  const resultsDir = path.join(lab, 'results');
  const out = [];
  if (!fs.existsSync(resultsDir)) return out;
  for (const f of fs.readdirSync(resultsDir).filter((n) => n.endsWith('.jsonl')).sort()) {
    const label = f.replace(/\.jsonl$/, '');
    if (wanted && !wanted.includes(label)) continue;
    const rows = fs.readFileSync(path.join(resultsDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (const row of rows) {
      // Only legacy descriptive reports may estimate the start from elapsed time.
      let window;
      if (requireWorkerTimes || 'worker_started_at' in row || 'worker_finished_at' in row) {
        const start = Date.parse(row.worker_started_at);
        const end = Date.parse(row.worker_finished_at);
        if (!(start <= end && end <= Date.parse(row.at))) throw Error('invalid worker time range');
        window = { start, end, seen };
      }
      const since = !window && row.at && row.secs ? Date.parse(row.at) - (row.secs + 300) * 1000 : 0;
      const sessions = sessionsFor(path.join(lab, 'runs', label), row.task, since, window);
      out.push({ label, task: row.task, passed: row.passed, secs: row.secs, ...measure(sessions) });
    }
  }
  return out;
}

function main() {
  const lab = path.resolve(flag('lab', path.join(os.tmpdir(), 'atris-member-lab')));
  const wanted = flag('labels', '') ? flag('labels', '').split(',') : null;
  const out = measureLab(lab, wanted);
  const text = out.map((r) => JSON.stringify(r)).join('\n') + (out.length ? '\n' : '');
  if (flag('out', '')) fs.writeFileSync(flag('out', ''), text);
  else process.stdout.write(text);
}

if (require.main === module) main();

module.exports = { isRun, isMaskedRun, segEditTarget, segments, stripHeredocs, encode, measure, measureLab };
