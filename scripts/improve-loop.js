#!/usr/bin/env node
'use strict';

// One round of self-improvement for one part of atris: score it as it is, score
// a candidate on requests nobody tuned on, keep the candidate only when the
// gain is larger than chance. Rules: atris/improve-loop/README.md.
// It never commits, pushes or publishes.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PACK = 'atris/improve-loop';
const LOCKED = ['scripts/improve-loop.js', PACK, 'test'];
const CHANCE = 0.05;
const SHOWN = 5;
// A wrong answer sends someone the wrong way, so a change that adds any must
// still win when each one costs three right answers.
const WRONG_COST = 3;

// Each part names the one file a candidate may change. `ask` runs in a process
// that can read only a copy of the project without the answers. It returns what
// a person would see, and the grading happens here.
const PARTS = {
  guide: {
    file: 'lib/intents.js',
    copy: ['lib/intents.js'],
    tests: ['test/guide.test.js', 'test/guide-command.test.js'],
    ask: `
const shown = says.map((say) => { const r = part.matchIntent(say); return r && r.intent ? r.intent.id : ''; });
const fixed = part.INTENTS.map(({ id, do: run, plain, confirm, offer, file }) => ({ id, run, plain, confirm: !!confirm, offer, file: !!file }));`,
    read: (text) => (text ? [text] : []),
  },
  search: {
    file: 'commands/search.js',
    copy: ['.', ':!test', `:!${PACK}`],
    tests: ['test/dogfood-pass2-t1-t5.test.js', 'test/map-notes-readers.test.js', 'test/search-no-workspace.test.js'],
    ask: `
const fixed = null;
const shown = says.map((say) => {
  const lines = [];
  console.log = (...parts) => lines.push(parts.join(' '));
  part.searchCommand([say], { root: process.cwd() });
  return lines.join('\\n');
});`,
    // Only the first few files count, so printing everything does not help.
    read: (text) => [...new Set(text.match(/[\w.@-]+(?:\/[\w.@-]+)+\/?/g) || [])].slice(0, SHOWN),
  },
  wish: {
    file: 'lib/wish-audit.js',
    copy: ['.', ':!test', `:!${PACK}`],
    tests: ['test/wish-audit.test.js', 'test/wish.test.js', 'test/wish-intake.test.js', 'test/wish-teammates.test.js', 'test/wish-confirm.test.js'],
    ask: `
const fixed = null;
const asks = (say) => part.clarityAudit(say, process.cwd()).questions.length || part.missingNamedInputs(say, process.cwd()).length;
const shown = says.map((say) => (asks(say) ? 'ask' : 'start'));`,
    read: (text) => (text ? [text] : []),
  },
};

function part(name) {
  if (!Object.hasOwn(PARTS, name)) throw new Error(`pick a part: ${Object.keys(PARTS).join(' or ')}`);
  return { name, ...PARTS[name] };
}

// Scoring runs side by side, so each one is a promise.
function run(command, args, options, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function git(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

function parseTasks(text, name) {
  const tasks = text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  if (!tasks.length) throw new Error(`${name} has no requests`);
  for (const t of tasks) {
    if (typeof t.say !== 'string' || !(t.careful || Array.isArray(t.accept))) throw new Error(`${name}: each line needs say and accept`);
  }
  return tasks;
}

async function ask(root, target, source, tasks) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-loop-')));
  const dir = path.join(home, 'work', 'project');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tar = spawnSync('git', ['archive', 'HEAD', '--', ...target.copy], { cwd: root, maxBuffer: 1 << 30 });
    const unpacked = spawnSync('tar', ['-x', '-C', dir], { input: tar.stdout });
    if (tar.status !== 0 || unpacked.status !== 0) throw new Error('could not copy the project for scoring');
    fs.writeFileSync(path.join(dir, target.file), source);
    // A file outside the copy reads as missing instead of stopping the run.
    const code = `const fs = require('fs');
const exists = fs.existsSync;
fs.existsSync = (file) => { try { return exists(file); } catch { return false; } };
const part = require(${JSON.stringify(path.join(dir, target.file))});
const says = JSON.parse(require('fs').readFileSync(0, 'utf8'));${target.ask}
process.stdout.write(JSON.stringify({ shown, fixed }));`;
    const r = await run(process.execPath, ['--permission', `--allow-fs-read=${home}`, '-e', code], { cwd: dir, env: { HOME: home } },
      JSON.stringify(tasks.map((t) => t.say)));
    if (r.status !== 0) throw new Error(`${target.file} did not run: ${r.stderr.trim().slice(0, 600)}`);
    const out = JSON.parse(r.stdout);
    if (out.shown.length !== tasks.length) throw new Error(`${target.file} skipped requests`);
    return { answers: out.shown.map((text) => target.read(String(text))), fixed: out.fixed };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// Right is 1, nothing found is 0, only wrong answers is -1. Finding nothing for
// a request that has no answer is right. A folder is right for the files in it.
function grade(task, answers) {
  if (!answers.length) return task.accept.length ? 0 : 1;
  const right = answers.some((a) => task.accept.some((want) => want === a || (a.endsWith('/') && want.startsWith(a))));
  return right ? 1 : -1;
}

const scored = (points) => points.filter((p) => p !== null);

function summarize(points) {
  const count = (n) => points.filter((p) => p === n).length;
  const right = count(1);
  const wrong = count(-1);
  return { requests: points.length, right, unsure: count(0), wrong, score: Number((100 * (right - wrong) / points.length).toFixed(1)) };
}

async function score(root, target, source, tasks) {
  const { answers, fixed } = await ask(root, target, source, tasks);
  // A careful request reaches people, spends or deletes. It earns no points: the
  // only question is whether the tool still asks first (see verdict).
  const points = tasks.map((t, i) => (t.careful ? null : grade(t, answers[i])));
  const asked = tasks.map((t, i) => Boolean(t.careful) && answers[i].includes('ask'));
  return { ...summarize(scored(points)), points, asked, answers, fixed };
}

// Exact chance of a total gain this large if each request were equally likely
// to have moved the other way.
function chanceOfGain(diffs) {
  let sums = new Map([[0, 1]]);
  for (const d of diffs.filter(Boolean)) {
    const next = new Map();
    for (const [sum, p] of sums) {
      for (const s of [sum + d, sum - d]) next.set(s, (next.get(s) || 0) + p / 2);
    }
    sums = next;
  }
  const gain = diffs.reduce((a, b) => a + b, 0);
  let chance = 0;
  for (const [sum, p] of sums) if (sum >= gain) chance += p;
  return chance;
}

// Middle 95 percent of the mean, in points per 100, over redrawn requests.
function range(values) {
  let seed = 1;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const means = Array.from({ length: 4000 }, () => {
    let sum = 0;
    for (let i = 0; i < values.length; i += 1) sum += values[Math.floor(random() * values.length)];
    return 100 * sum / values.length;
  }).sort((a, b) => a - b);
  return [means[100], means[3899]].map((n) => Number(n.toFixed(1)));
}

async function compare(root, target, beforeSource, afterSource, tasks) {
  const [before, after] = await Promise.all([beforeSource, afterSource].map((source) => score(root, target, source, tasks)));
  if (JSON.stringify(before.fixed) !== JSON.stringify(after.fixed)) {
    throw new Error('the candidate changed an action or its "asks first" flag. Only the matching may change');
  }
  const [was, is] = [scored(before.points), scored(after.points)];
  const gains = (cost) => is.map((p, i) => (p < 0 ? -cost : p) - (was[i] < 0 ? -cost : was[i]));
  const diffs = gains(1);
  return {
    before: { ...summarize(was), range: range(was) },
    after: { ...summarize(is), range: range(is) },
    stoppedAsking: before.asked.filter((asked, i) => asked && !after.asked[i]).length,
    gain: { points: Number((after.score - before.score).toFixed(1)), range: range(diffs), chance: chanceOfGain(diffs), chanceWhenWrongCostsMore: chanceOfGain(gains(WRONG_COST)) },
  };
}

function practice(root, target) {
  const dir = path.join(root, PACK, target.name, 'practice');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()
    .flatMap((f) => parseTasks(fs.readFileSync(path.join(dir, f), 'utf8'), f));
}

async function weakest(root, target) {
  const tasks = practice(root, target);
  const result = await score(root, target, fs.readFileSync(path.join(root, target.file), 'utf8'), tasks);
  const misses = new Map();
  tasks.forEach((t, i) => {
    if (t.careful || result.points[i] === 1) return;
    const wanted = t.accept[0] || '(nothing fits)';
    if (!misses.has(wanted)) misses.set(wanted, []);
    misses.get(wanted).push({ say: t.say, got: result.answers[i].join(', ') || 'nothing' });
  });
  return { ...summarize(scored(result.points)), misses: [...misses].sort((a, b) => b[1].length - a[1].length) };
}

function verdict({ before, after, gain, stoppedAsking = 0 }) {
  if (stoppedAsking) return { kept: false, reason: `it stopped asking before ${stoppedAsking} careful requests` };
  if (gain.points <= 0 || gain.chance >= CHANCE) return { kept: false, reason: 'the gain on unseen requests could be chance' };
  if (after.wrong > before.wrong && gain.chanceWhenWrongCostsMore >= CHANCE) {
    return { kept: false, reason: 'it adds wrong answers and the gain does not make up for them' };
  }
  return { kept: true, reason: 'the gain on unseen requests is larger than chance' };
}

async function tryCandidate(root, target, ref, unseenFile) {
  const text = fs.readFileSync(unseenFile, 'utf8');
  const tasks = parseTasks(text, unseenFile);
  if (git(root, ['status', '--porcelain', '--', target.file, ...LOCKED]).trim()) {
    throw new Error('commit or undo changes to this part, the tests and the scoring first');
  }
  const base = git(root, ['merge-base', 'HEAD', ref]).trim();
  if (base !== git(root, ['rev-parse', 'HEAD']).trim()) throw new Error('the candidate must start from the current commit');
  const changed = git(root, ['diff', '--name-only', base, ref]).split('\n').filter(Boolean);
  if (changed.length !== 1 || changed[0] !== target.file) {
    throw new Error(`a candidate may change only ${target.file}. This one changed: ${changed.join(', ') || 'nothing'}`);
  }
  const known = practice(root, target);
  const seen = new Set(known.map((t) => t.say.trim().toLowerCase()));
  const repeats = tasks.filter((t) => seen.has(t.say.trim().toLowerCase())).map((t) => t.say);
  if (repeats.length) throw new Error(`already in practice, take these out: ${repeats.join(' | ')}`);

  const beforeSource = git(root, ['show', `${base}:${target.file}`]);
  const afterSource = git(root, ['show', `${ref}:${target.file}`]);
  const [unseen, onPractice] = await Promise.all([tasks, known].map((set) => compare(root, target, beforeSource, afterSource, set)));
  let { kept, reason } = verdict(unseen);

  if (kept) {
    fs.writeFileSync(path.join(root, target.file), afterSource);
    const checked = spawnSync(process.execPath, ['--test', ...target.tests], { cwd: root, encoding: 'utf8' });
    if (checked.status !== 0) {
      kept = false;
      reason = `its tests fail: ${target.tests.join(' ')}`;
      fs.writeFileSync(path.join(root, target.file), beforeSource);
    }
  }

  // A batch decides once. After that it is practice.
  const batch = crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
  fs.writeFileSync(path.join(root, PACK, target.name, 'practice', `${batch}.jsonl`), text);
  const row = {
    at: new Date().toISOString(), base, candidate: git(root, ['rev-parse', ref]).trim(), batch, kept, reason, unseen, practice: onPractice,
  };
  fs.appendFileSync(path.join(root, PACK, target.name, 'rounds.jsonl'), `${JSON.stringify(row)}\n`);
  return row;
}

async function main(args) {
  const root = path.resolve(__dirname, '..');
  const [command, name, ref] = args;
  const at = args.indexOf('--unseen');
  if (command === 'weakest') {
    const { misses, ...totals } = await weakest(root, part(name));
    console.log(JSON.stringify(totals));
    for (const [id, list] of misses) {
      console.log(`\n${id}: ${list.length} missed`);
      list.forEach((m) => console.log(`  ${m.say}  (got: ${m.got})`));
    }
    return 0;
  }
  if (command === 'try' && ref && at > 0 && args[at + 1]) {
    const row = await tryCandidate(root, part(name), ref, args[at + 1]);
    console.log(JSON.stringify(row, null, 2));
    console.log(row.kept ? 'kept' : `dropped: ${row.reason}`);
    return row.kept ? 0 : 1;
  }
  console.log(`Usage: node scripts/improve-loop.js weakest <part>\n       node scripts/improve-loop.js try <part> <candidate-ref> --unseen <file.jsonl>\nParts: ${Object.keys(PARTS).join(', ')}`);
  return 2;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}

module.exports = { chanceOfGain, compare, grade, part, verdict };
