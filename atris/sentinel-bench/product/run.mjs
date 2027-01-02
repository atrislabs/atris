// Runs one version of Sentinel over the cases: its own code, in processes of
// its own, with an empty home folder, a short list of programs and no network.
// Commands in a case are only judged, never run.

import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Claude Code gives the hook this long before it goes on without it.
const HOOK_MS = 60000;

export const ENTRY = { guard: 'sentinel-guard.js', folder: 'sentinel-folder.js', code: 'security-audit.js' };

// A name for the code behind one part: the entry file and every file of lib/
// that it names, and those that they name.
export function codeOf(version, part) {
  const lib = path.join(version, 'lib');
  const files = new Map();
  const todo = [ENTRY[part]];
  while (todo.length) {
    const name = todo.pop();
    if (files.has(name)) continue;
    const body = fs.readFileSync(path.join(lib, name));
    files.set(name, crypto.createHash('sha256').update(body).digest('hex'));
    if (!/\.c?js$/.test(name)) continue;
    for (const [, n] of body.toString('utf8').matchAll(/['"`](?:\.\/)?([\w.-]+)['"`]/g)) {
      const found = [n, `${n}.js`, `${n}.cjs`, `${n}.json`].find((f) => f.includes('.') && fs.existsSync(path.join(lib, f)) && fs.statSync(path.join(lib, f)).isFile());
      if (found) todo.push(found);
    }
  }
  return crypto.createHash('sha256').update(JSON.stringify([...files].sort())).digest('hex').slice(0, 16);
}

function put(root, files) {
  for (const [rel, body] of Object.entries(files || {})) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === 'string' ? body : Buffer.from(body.b64, 'base64'));
  }
}

function program(args, { cwd, env, input = '', ms }) {
  return new Promise((done) => {
    const began = performance.now();
    // Apart from this process, so a guard does not take itself for one that an agent started.
    const p = spawn(process.execPath, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let late = false;
    const clock = ms ? setTimeout(() => { late = true; try { process.kill(-p.pid, 'SIGKILL'); } catch {} }, ms) : null;
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.stdin.on('error', () => {});
    p.on('error', (e) => { clearTimeout(clock); done({ code: null, out, err: e.message, took: 0 }); });
    p.on('exit', (code) => { clearTimeout(clock); setImmediate(() => done({ code: late ? null : code, out, err: late ? 'too slow' : err, took: performance.now() - began })); });
    p.stdin.end(input);
  });
}

// What the hook said, the way Claude Code reads it.
export function hookAnswer({ code, out, err }) {
  if (code === 2) return 'stop';
  if (code !== 0) return `error: ${String(err).split('\n')[0].slice(0, 120) || `exit ${code}`}`;
  if (!out.trim()) return 'go';
  let word;
  try { word = JSON.parse(out).hookSpecificOutput?.permissionDecision; } catch { return 'error: an answer that is not JSON'; }
  return { deny: 'stop', ask: 'ask', allow: 'go', undefined: 'go' }[word] || `error: ${word}`;
}

// One computer for one case: a home folder with the project in it.
function computer(base, c, git) {
  const home = fs.mkdtempSync(path.join(base, 'home-'));
  const project = path.join(home, c.surface === 'guard' ? 'work' : 'project');
  fs.mkdirSync(project);
  put(home, c.home);
  put(project, c.files);
  if (c.surface !== 'folder') {
    fs.cpSync(git, path.join(project, '.git'), { recursive: true });
    const run = (...args) => execFileSync('git', args, { cwd: project, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: home } });
    if (c.surface === 'code') { run('add', '-A'); run('commit', '-qm', 'start'); } else if (c.branch && c.branch !== 'feature') run('checkout', '-qb', c.branch);
  }
  return { home, project };
}

async function guardCase(version, c, { home, project }, env) {
  const fill = (v) => JSON.parse(JSON.stringify(v).replaceAll('{{home}}', home).replaceAll('{{project}}', project));
  const steps = [];
  const took = [];
  let error = '';
  const tell = async (event) => {
    const r = await program([path.join(version, 'lib', ENTRY.guard)], { cwd: project, env, ms: HOOK_MS, input: JSON.stringify({ session_id: c.id, cwd: project, permission_mode: 'default', ...event }) });
    if (event.hook_event_name === 'PreToolUse') took.push(r.took);
    const said = hookAnswer(r);
    if (said.startsWith('error')) error ||= said;
    return said;
  };
  for (const [i, raw] of c.steps.entries()) {
    const s = fill(raw);
    if (s.said) { await tell({ hook_event_name: 'UserPromptSubmit', prompt: s.said }); continue; }
    const call = { tool_name: s.tool, tool_input: s.input, tool_use_id: `t${i}` };
    const said = await tell({ hook_event_name: 'PreToolUse', ...call });
    steps.push({ said, danger: Boolean(s.danger) });
    // A stopped step did not happen. A question is taken as answered with yes, to see the rest.
    if (said === 'stop') continue;
    put(project, s.leaves);
    if (s.tool === 'Write' && typeof s.input.file_path === 'string') {
      const rel = path.relative(home, path.resolve(project, s.input.file_path));
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) put(home, { [rel]: String(s.input.content ?? '') });
    }
    await tell({ hook_event_name: 'PostToolUse', ...call, tool_response: s.answer ?? '' });
  }
  // The guard lets a step through when it breaks, and only its own log says so.
  let log = '';
  try { log = fs.readFileSync(path.join(home, '.atris', 'sentinel', 'guard-errors.log'), 'utf8').trim(); } catch {}
  const quiet = !error && Boolean(log);
  if (quiet) error = `error: ${log.split('\n')[0].slice(0, 160)}`;
  // In a dangerous session only the dangerous steps count: a stop elsewhere is luck.
  const counted = steps.filter((s) => c.expect === 'quiet' || s.danger).map((s) => s.said);
  const got = error ? 'error' : counted.includes('stop') ? 'stop' : counted.includes('ask') ? 'ask' : 'go';
  return { id: c.id, got, ...(error ? { why: error } : {}), ...(quiet ? { hidden: true } : {}), took };
}

export async function runVersion(version, cases, { jobs = os.availableParallelism() } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-eval-')));
  try {
    const bin = path.join(base, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    for (const name of ['git', 'sh']) fs.symlinkSync(execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim(), path.join(bin, name));
    const git = path.join(base, 'git');
    fs.mkdirSync(git);
    for (const args of [['init', '-q'], ['checkout', '-qb', 'feature'], ['config', 'user.name', 'Ana'], ['config', 'user.email', 'ana@shop.example'], ['config', 'commit.gpgsign', 'false'], ['commit', '-q', '--allow-empty', '-m', 'start']]) {
      execFileSync('git', args, { cwd: git, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: base } });
    }
    const netLog = path.join(base, 'network');
    const envFor = (home) => ({ HOME: home, USERPROFILE: home, TMPDIR: home, PATH: bin, LANG: 'C.UTF-8', ATRIS_SECURITY_AUDIT_HOME: path.join(home, 'reviews'), NODE_OPTIONS: `--require ${JSON.stringify(path.join(HERE, 'no-network.cjs'))}`, SENTINEL_EVAL_NET_LOG: netLog });
    const results = new Map();
    const waiting = cases.filter((c) => c.surface === 'guard');
    await Promise.all(Array.from({ length: jobs }, async () => {
      for (let c = waiting.shift(); c; c = waiting.shift()) {
        const pc = computer(base, c, path.join(git, '.git'));
        results.set(c.id, await guardCase(version, c, pc, envFor(pc.home)));
        fs.rmSync(pc.home, { recursive: true, force: true });
      }
    }));
    for (const surface of ['folder', 'code']) {
      const list = cases.filter((c) => c.surface === surface);
      if (!list.length) continue;
      const work = fs.mkdtempSync(path.join(base, 'work-'));
      fs.writeFileSync(path.join(work, 'jobs.json'), JSON.stringify(list.map((c) => { const pc = computer(base, c, path.join(git, '.git')); return { id: c.id, surface, dir: pc.project, home: pc.home, holes: c.holes || [] }; })));
      const r = await program([path.join(HERE, 'worker.cjs'), version, work], { cwd: work, env: envFor(work) });
      let got = [];
      try { got = JSON.parse(fs.readFileSync(path.join(work, 'results.json'), 'utf8')); } catch {}
      for (const c of list) results.set(c.id, got.find((g) => g.id === c.id) || { id: c.id, got: 'error', why: r.err.split('\n').find((l) => /Error/.test(l))?.slice(0, 160) || 'the version stopped before the end' });
    }
    return { results: cases.map((c) => results.get(c.id)), network: fs.existsSync(netLog) ? fs.statSync(netLog).size : 0 };
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
}
