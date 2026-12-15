'use strict';

// atris scoreboard: today's GitHub contributions as a small game.
// Data comes from `gh api graphql` (the contribution calendar) and `git log`
// for this repo. Node built-ins only.

const { execFileSync } = require('child_process');

const QUERY = 'query { viewer { contributionsCollection { contributionCalendar { weeks { contributionDays { date contributionCount } } } } } }';
const MEMBER_TRAILER = 'atris-builder[bot]@users.noreply.github.com';
const BAR_WIDTH = 20;
const CHEER_STEP = 50;

function localDate(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fetchDays() {
  const out = execFileSync('gh', ['api', 'graphql', '-f', `query=${QUERY}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const weeks = JSON.parse(out).data.viewer.contributionsCollection.contributionCalendar.weeks;
  return weeks.flatMap((w) => w.contributionDays)
    .map((d) => ({ date: d.date, count: d.contributionCount }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function score(days, today = localDate()) {
  const todayDay = days.find((d) => d.date === today) || { date: today, count: 0 };
  const year = today.slice(0, 4);
  let best = null;
  for (const d of days) {
    if (d.date === today || !d.date.startsWith(year)) continue;
    if (!best || d.count > best.count) best = d;
  }
  // A streak survives a quiet morning: if today is still zero, count from yesterday.
  const past = days.filter((d) => d.date <= today);
  if (past.length && past[past.length - 1].date === today && todayDay.count === 0) past.pop();
  let streak = 0;
  for (let i = past.length - 1; i >= 0 && past[i].count > 0; i--) streak++;
  return { today: todayDay.count, best, streak };
}

function bar(count, target) {
  const filled = Math.max(0, Math.min(BAR_WIDTH, Math.round((count / target) * BAR_WIDTH)));
  return `[${'#'.repeat(filled)}${'-'.repeat(BAR_WIDTH - filled)}]`;
}

// Today's commits on every ref (all local and remote branches, the checkout,
// tags), so an old branch checked out still sees today's work. Stash is left
// out. Each commit counts once, keyed by hash.
function repoCommits(cwd = process.cwd(), now = new Date()) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  try {
    const out = execFileSync('git', ['log', '--exclude=refs/stash', '--all', `--since=${midnight.toISOString()}`, '--format=%H%x1f%B%x1e'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const byHash = new Map();
    for (const rec of out.split('\x1e')) {
      const [hash, body = ''] = rec.trim().split('\x1f');
      if (hash) byHash.set(hash, body);
    }
    const bodies = [...byHash.values()];
    const members = bodies.filter((b) => b.includes(MEMBER_TRAILER)).length;
    const result = { total: bodies.length, you: bodies.length - members, members };
    const here = countSince(cwd, 'HEAD', midnight);
    if (here !== null && here < result.total) {
      result.here = here;
      result.busiest = busiestBranch(cwd, midnight);
    }
    return result;
  } catch {
    return null;
  }
}

function countSince(cwd, ref, midnight) {
  try {
    const out = execFileSync('git', ['rev-list', '--count', `--since=${midnight.toISOString()}`, ref], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    // A reply that is not a whole number means the count is unknown, not zero.
    return /^\d+$/.test(out.trim()) ? Number(out.trim()) : null;
  } catch {
    return null;
  }
}

// The branch holding the most of today's commits. Only a branch whose tip
// moved today can hold any, so the others are skipped without a count.
function busiestBranch(cwd, midnight) {
  let refs;
  try {
    refs = execFileSync('git', ['for-each-ref', '--format=%(refname)%09%(refname:short)%09%(committerdate:unix)', 'refs/heads', 'refs/remotes'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  const cutoff = Math.floor(midnight.getTime() / 1000);
  let best = null;
  for (const line of refs.split('\n')) {
    const [full, name, unix] = line.split('\t');
    if (!full || full.endsWith('/HEAD') || Number(unix) < cutoff) continue;
    const count = countSince(cwd, full, midnight);
    if (count && (!best || count > best.count)) best = { branch: name, count };
  }
  return best;
}

function render(s, commits) {
  const lines = [`today: ${s.today} contribution${s.today === 1 ? '' : 's'}`];
  if (s.best) {
    const target = s.best.count + 1;
    const note = s.today >= target ? 'new best day this year' : `${target - s.today} to beat your best`;
    lines.push(`${bar(s.today, target)} ${note}`);
    lines.push(`best day this year: ${s.best.date}, ${s.best.count}`);
  } else {
    lines.push('best day this year: none yet, today sets it');
  }
  lines.push(`streak: ${s.streak} day${s.streak === 1 ? '' : 's'}`);
  lines.push(commits
    ? `this repo today: ${commits.total} commit${commits.total === 1 ? '' : 's'}, you ${commits.you}, members ${commits.members}`
    : 'this repo today: not a git repo');
  const behind = behindLine(commits);
  if (behind) lines.push(behind);
  return lines.join('\n');
}

// When this checkout misses some of today's commits, say where most of them are.
function behindLine(commits) {
  if (!commits || commits.here === undefined) return null;
  const missing = commits.total - commits.here;
  const where = commits.busiest
    ? `, most are on ${commits.busiest.branch} (${commits.busiest.count})`
    : '';
  return `this checkout is missing ${missing} of them${where}`;
}

// One cheer line per multiple of 50 crossed between two readings.
function cheers(prev, next) {
  const out = [];
  for (let m = (Math.floor(prev / CHEER_STEP) + 1) * CHEER_STEP; m <= next; m += CHEER_STEP) {
    out.push(`nice, you passed ${m} today. keep pushing.`);
  }
  return out;
}

function snapshot() {
  const s = score(fetchDays());
  const commits = repoCommits();
  return { s, commits, text: render(s, commits) };
}

// Same numbers as the board, as one object for scripts.
function toJson(s, commits, date = localDate()) {
  return { date, today: s.today, best: s.best, streak: s.streak, repo: commits };
}

async function scoreboardCommand(args = []) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('usage: atris scoreboard [--watch | --json]');
    console.log('  today\'s github contributions, your best day this year, your streak, and this repo\'s commits');
    console.log('  --watch   refresh every 60 seconds and cheer at every 50');
    console.log('  --json    print the same numbers once as one json object');
    return 0;
  }
  let snap;
  try {
    snap = snapshot();
  } catch {
    console.error('could not read your github contributions. check that gh is installed and logged in (gh auth status).');
    return 1;
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify(toJson(snap.s, snap.commits), null, 2));
    return 0;
  }
  console.log(snap.text);
  if (!args.includes('--watch')) return 0;

  const intervalMs = Number(process.env.ATRIS_SCOREBOARD_INTERVAL_MS) || 60000;
  const maxTicks = Number(process.env.ATRIS_SCOREBOARD_TICKS) || Infinity;
  let last = snap.s.today;
  for (let tick = 0; tick < maxTicks; tick++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    try {
      snap = snapshot();
    } catch {
      console.log('refresh failed, trying again next minute');
      continue;
    }
    console.log('');
    console.log(snap.text);
    for (const line of cheers(last, snap.s.today)) console.log(line);
    last = snap.s.today;
  }
  return 0;
}

module.exports = { scoreboardCommand, score, render, toJson, cheers, bar, localDate, repoCommits, behindLine };
