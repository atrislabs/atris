#!/usr/bin/env node
'use strict';

// One round of self-improvement for `atris guide`: score the current matcher,
// score a candidate on requests nobody tuned on, keep the candidate only when
// the gain is larger than chance. Rules: atris/benchmarks/guide-v1/README.md.
// It never commits, pushes or publishes.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TARGET = 'lib/intents.js';
const PACK = 'atris/benchmarks/guide-v1';
const LOCKED = ['scripts/guide-loop.js', PACK, 'test/guide.test.js', 'test/guide-command.test.js'];
const CHANCE = 0.05;

// Runs in a process that can read only the matcher's own folder. It gets the
// requests without the answers, so a candidate cannot look them up.
const ASK = `
const { INTENTS, matchIntent } = require(process.argv[1]);
const says = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const answers = says.map((say) => { const r = matchIntent(say); return r && r.intent ? r.intent.id : null; });
const actions = INTENTS.map(({ id, do: run, plain, confirm, offer, file }) => ({ id, run, plain, confirm: !!confirm, offer, file: !!file }));
process.stdout.write(JSON.stringify({ answers, actions }));`;

function git(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

function parseTasks(text, name) {
  const tasks = text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  if (!tasks.length) throw new Error(`${name} has no requests`);
  for (const t of tasks) {
    if (typeof t.say !== 'string' || !Array.isArray(t.accept)) throw new Error(`${name}: each line needs say and accept`);
  }
  return tasks;
}

function ask(source, tasks) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guide-loop-')));
  try {
    const file = path.join(dir, 'intents.js');
    fs.writeFileSync(file, source);
    const r = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${dir}`, '-e', ASK, file], {
      cwd: dir, env: {}, encoding: 'utf8', input: JSON.stringify(tasks.map((t) => t.say)), timeout: 60000,
    });
    if (r.status !== 0) throw new Error(`matcher did not run: ${(r.stderr || String(r.error)).trim().slice(0, 600)}`);
    const out = JSON.parse(r.stdout);
    if (out.answers.length !== tasks.length) throw new Error('matcher skipped requests');
    return out;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Right is 1, "not sure" is 0, a wrong command is -1. Saying "not sure" to a
// request no action answers is right.
function grade(task, answer) {
  if (answer === null) return task.accept.length ? 0 : 1;
  return task.accept.includes(answer) ? 1 : -1;
}

function summarize(points) {
  const count = (n) => points.filter((p) => p === n).length;
  const right = count(1);
  const wrong = count(-1);
  return { requests: points.length, right, unsure: count(0), wrong, score: Number((100 * (right - wrong) / points.length).toFixed(1)) };
}

function score(source, tasks) {
  const { answers, actions } = ask(source, tasks);
  const points = tasks.map((t, i) => grade(t, answers[i]));
  return { ...summarize(points), points, answers, actions };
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

function compare(beforeSource, afterSource, tasks) {
  const before = score(beforeSource, tasks);
  const after = score(afterSource, tasks);
  if (JSON.stringify(before.actions) !== JSON.stringify(after.actions)) {
    throw new Error('the candidate changed an action or its "asks first" flag. Only the matching may change');
  }
  const diffs = after.points.map((p, i) => p - before.points[i]);
  return {
    before: { ...summarize(before.points), range: range(before.points) },
    after: { ...summarize(after.points), range: range(after.points) },
    gain: { points: Number((after.score - before.score).toFixed(1)), range: range(diffs), chance: chanceOfGain(diffs) },
  };
}

function practiceFiles(root) {
  const dir = path.join(root, PACK, 'practice');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => path.join(dir, f));
}

function practice(root) {
  return practiceFiles(root).flatMap((f) => parseTasks(fs.readFileSync(f, 'utf8'), f));
}

function weakest(root) {
  const tasks = practice(root);
  const result = score(fs.readFileSync(path.join(root, TARGET), 'utf8'), tasks);
  const misses = new Map();
  tasks.forEach((t, i) => {
    if (result.points[i] === 1) return;
    const wanted = t.accept[0] || '(no action)';
    if (!misses.has(wanted)) misses.set(wanted, []);
    misses.get(wanted).push({ say: t.say, got: result.answers[i] || 'not sure' });
  });
  return { ...summarize(result.points), misses: [...misses].sort((a, b) => b[1].length - a[1].length) };
}

function tryCandidate(root, ref, unseenFile) {
  const text = fs.readFileSync(unseenFile, 'utf8');
  const tasks = parseTasks(text, unseenFile);
  if (git(root, ['status', '--porcelain', '--', TARGET, ...LOCKED]).trim()) {
    throw new Error('commit or undo changes to the matcher, the tests and the scoring first');
  }
  const base = git(root, ['merge-base', 'HEAD', ref]).trim();
  if (base !== git(root, ['rev-parse', 'HEAD']).trim()) throw new Error('the candidate must start from the current commit');
  const changed = git(root, ['diff', '--name-only', base, ref]).split('\n').filter(Boolean);
  if (changed.length !== 1 || changed[0] !== TARGET) {
    throw new Error(`a candidate may change only ${TARGET}. This one changed: ${changed.join(', ') || 'nothing'}`);
  }
  const seen = new Set(practice(root).map((t) => t.say.trim().toLowerCase()));
  const repeats = tasks.filter((t) => seen.has(t.say.trim().toLowerCase())).length;
  if (repeats) throw new Error(`${repeats} requests are already in practice. Write a fresh batch`);

  const beforeSource = git(root, ['show', `${base}:${TARGET}`]);
  const afterSource = git(root, ['show', `${ref}:${TARGET}`]);
  const onPractice = compare(beforeSource, afterSource, practice(root));
  const unseen = compare(beforeSource, afterSource, tasks);
  let reason = 'the gain on unseen requests is larger than chance';
  let kept = unseen.gain.points > 0 && unseen.gain.chance < CHANCE;
  if (!kept) reason = 'the gain on unseen requests could be chance';

  if (kept) {
    fs.writeFileSync(path.join(root, TARGET), afterSource);
    const run = spawnSync(process.execPath, ['--test', 'test/guide.test.js', 'test/guide-command.test.js'], { cwd: root, encoding: 'utf8' });
    if (run.status !== 0) {
      kept = false;
      reason = 'the guide tests fail';
      fs.writeFileSync(path.join(root, TARGET), beforeSource);
    }
  }

  // A batch decides once. After that it is practice.
  const batch = crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
  fs.writeFileSync(path.join(root, PACK, 'practice', `${batch}.jsonl`), text);
  const row = {
    at: new Date().toISOString(), base, candidate: git(root, ['rev-parse', ref]).trim(), batch, kept, reason, unseen, practice: onPractice,
  };
  fs.appendFileSync(path.join(root, PACK, 'rounds.jsonl'), `${JSON.stringify(row)}\n`);
  return row;
}

function main(args) {
  const root = path.resolve(__dirname, '..');
  const [command, ref] = args;
  const at = args.indexOf('--unseen');
  if (command === 'weakest') {
    const { misses, ...totals } = weakest(root);
    console.log(JSON.stringify(totals));
    for (const [id, list] of misses) {
      console.log(`\n${id}: ${list.length} missed`);
      list.forEach((m) => console.log(`  ${m.say}  (got: ${m.got})`));
    }
    return 0;
  }
  if (command === 'try' && ref && at > 0 && args[at + 1]) {
    const row = tryCandidate(root, ref, args[at + 1]);
    console.log(JSON.stringify(row, null, 2));
    console.log(row.kept ? 'kept' : `dropped: ${row.reason}`);
    return row.kept ? 0 : 1;
  }
  console.log('Usage: node scripts/guide-loop.js weakest\n       node scripts/guide-loop.js try <candidate-ref> --unseen <file.jsonl>');
  return 2;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

module.exports = { chanceOfGain, compare, grade, tryCandidate };
