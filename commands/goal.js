'use strict';

const fs = require('fs');
const path = require('path');

const SCOREBOARD_FILE = path.join('.atris', 'state', 'scoreboard.json');
const TASK_PROJECTION_FILE = path.join('.atris', 'state', 'tasks.projection.json');

function normalizeText(value) {
  return String(value || '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// The goal as the person typed it, for showing. The lowercased goal stays the
// value everything matches on; the typed text is kept beside it only while it
// still normalizes to that same goal, so an old or hand-edited file falls back.
function displayText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function goalTextFor(goal, typed) {
  const text = displayText(typed);
  return goal && text && normalizeText(text) === goal ? text : (goal || null);
}

function scoreboardPath(root = process.cwd()) {
  return path.join(root, SCOREBOARD_FILE);
}

function emptyScoreboard() {
  return { goal: null, goal_text: null, metrics: [], updated_at: null };
}

function readScoreboard(root = process.cwd()) {
  const file = scoreboardPath(root);
  if (!fs.existsSync(file)) return emptyScoreboard();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const goal = normalizeText(parsed?.goal) || null;
    return {
      goal,
      goal_text: goalTextFor(goal, parsed?.goal_text),
      metrics: Array.isArray(parsed?.metrics)
        ? parsed.metrics
          .map((metric) => ({
            name: normalizeText(metric?.name),
            value: normalizeText(metric?.value),
          }))
          .filter((metric) => metric.name && metric.value)
        : [],
      updated_at: parsed?.updated_at || null,
    };
  } catch {
    return emptyScoreboard();
  }
}

function writeScoreboard(scoreboard, root = process.cwd()) {
  const file = scoreboardPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const goal = normalizeText(scoreboard.goal);
  const next = {
    goal,
    ...(goal ? { goal_text: goalTextFor(goal, scoreboard.goal_text || scoreboard.goal) } : {}),
    metrics: Array.isArray(scoreboard.metrics) ? scoreboard.metrics : [],
    updated_at: new Date().toISOString(),
  };
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next)}\n`, 'utf8');
  fs.renameSync(temp, file);
  return next;
}

// Dated goals: one goal per local day and one per local week (keyed by that
// week's Monday). They sit beside the overarching goal as planning context and
// never replace it. Each period is its own key, so setting today never touches
// yesterday or next week; there is no rollover.
const PERIOD_GOALS_FILE = path.join('.atris', 'state', 'period-goals.json');
const PERIODS = { day: 'daily', week: 'weekly' };

function periodGoalsPath(root = process.cwd()) {
  return path.join(root, PERIOD_GOALS_FILE);
}

// A strict YYYY-MM-DD that names a real calendar day, as a local Date.
function parseDateKey(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

function dateKeyOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function periodKey(period, date) {
  if (period !== 'week') return dateKeyOf(date);
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return dateKeyOf(monday);
}

function cleanPeriodMap(map, period) {
  const out = {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
  for (const [key, entry] of Object.entries(map)) {
    const text = displayText(entry?.text);
    const date = parseDateKey(key);
    if (date && text && periodKey(period, date) === key) out[key] = { text, set_at: entry?.set_at || null };
  }
  return out;
}

function readPeriodGoals(root = process.cwd()) {
  const file = periodGoalsPath(root);
  if (!fs.existsSync(file)) return { daily: {}, weekly: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { daily: cleanPeriodMap(parsed?.daily, 'day'), weekly: cleanPeriodMap(parsed?.weekly, 'week') };
  } catch {
    return { daily: {}, weekly: {} };
  }
}

function writePeriodGoals(goals, root = process.cwd()) {
  const file = periodGoalsPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = { schema: 'atris.period_goals.v1', daily: goals.daily, weekly: goals.weekly };
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}

function currentPeriodGoals(root = process.cwd(), now = new Date()) {
  const goals = readPeriodGoals(root);
  const day = periodKey('day', now);
  const week = periodKey('week', now);
  return {
    daily_goal: goals.daily[day] ? { date: day, ...goals.daily[day] } : null,
    weekly_goal: goals.weekly[week] ? { week_of: week, ...goals.weekly[week] } : null,
  };
}

function runPeriodGoal(period, args, root, now) {
  const words = [];
  let dateArg = null;
  let clear = false;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--date' || arg === '--week') {
      dateArg = args[i + 1] === undefined ? '' : args[i + 1];
      i += 1;
    } else if (arg.startsWith('--date=') || arg.startsWith('--week=')) {
      dateArg = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '--clear') clear = true;
    else if (arg === '--json') json = true;
    else words.push(arg);
  }
  let date = now;
  if (dateArg !== null) {
    date = parseDateKey(dateArg);
    if (!date) {
      console.error(`error: date must be a real day written YYYY-MM-DD, got: ${displayText(dateArg) || '(empty)'}`);
      return 2;
    }
  }
  const sentence = displayText(words.join(' '));
  if (clear && sentence) {
    console.error('error: pass a sentence or --clear, not both');
    return 2;
  }
  const key = periodKey(period, date);
  const field = PERIODS[period];
  const keyName = period === 'week' ? 'week_of' : 'date';
  const goals = readPeriodGoals(root);
  if (clear) {
    const had = Boolean(goals[field][key]);
    delete goals[field][key];
    if (had) writePeriodGoals(goals, root);
    if (json) console.log(JSON.stringify({ period, [keyName]: key, cleared: had }, null, 2));
    else console.log(had ? `${period} goal for ${key} cleared.` : `no ${period} goal for ${key}.`);
    return 0;
  }
  if (sentence) {
    goals[field][key] = { text: sentence, set_at: new Date().toISOString() };
    writePeriodGoals(goals, root);
  }
  const entry = goals[field][key] || null;
  if (json) console.log(JSON.stringify({ period, [keyName]: key, goal: entry }, null, 2));
  else if (sentence) console.log(`${period} goal for ${key} set.`);
  else console.log(entry ? `${period} of ${key}: ${entry.text}` : `no ${period} goal for ${key}. set it: atris goal ${period} "<sentence>"`);
  return 0;
}

function timestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function localDateKey(value) {
  const ms = timestampMs(value);
  if (ms === null) return null;
  const date = new Date(ms);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function taskDoneTime(task) {
  if (task?.done_at) return task.done_at;
  const events = Array.isArray(task?.events) ? task.events : [];
  const done = [...events].reverse().find((event) => ['completed', 'done', 'accepted'].includes(
    normalizeText(event?.event_type),
  ));
  return done?.created_at || null;
}

function readTaskMovement(root = process.cwd(), now = new Date()) {
  const file = path.join(root, TASK_PROJECTION_FILE);
  if (!fs.existsSync(file)) return { available: false, landed: 0, review: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed?.tasks)) return { available: false, landed: 0, review: 0 };
    const today = localDateKey(now);
    return {
      available: true,
      landed: parsed.tasks.filter((task) => (
        normalizeText(task?.status) === 'done'
        && localDateKey(taskDoneTime(task)) === today
      )).length,
      review: parsed.tasks.filter((task) => normalizeText(task?.status) === 'review').length,
    };
  } catch {
    return { available: false, landed: 0, review: 0 };
  }
}

function readMissionMovement(root = process.cwd(), now = new Date()) {
  const file = path.join(root, '.atris', 'state', 'missions.jsonl');
  if (!fs.existsSync(file)) return { available: false, completed: 0 };
  try {
    const { listMissions } = require('./mission');
    const today = localDateKey(now);
    const completed = listMissions(root).filter((mission) => (
      ['complete', 'completed'].includes(normalizeText(mission?.status))
      && localDateKey(mission?.completed_at || mission?.updated_at) === today
    )).length;
    return { available: true, completed };
  } catch {
    return { available: false, completed: 0 };
  }
}

function plural(count, singular) {
  return `${count} ${singular}${count === 1 ? '' : 's'}`;
}

function todayText(tasks, missions) {
  const parts = [];
  if (tasks.available) {
    parts.push(`${plural(tasks.landed, 'task')} landed`);
    parts.push(`${tasks.review} waiting for your ok`);
  }
  if (missions.available) parts.push(`${plural(missions.completed, 'mission')} completed`);
  return parts.length ? parts.join(', ') : 'no movement recorded today';
}

function buildGoalView(root = process.cwd(), now = new Date()) {
  const scoreboard = readScoreboard(root);
  const tasks = readTaskMovement(root, now);
  const missions = readMissionMovement(root, now);
  const today = todayText(tasks, missions);
  const next = tasks.review > 0
    ? 'atris task reviews'
    : scoreboard.goal
      ? 'atris task day'
      : 'atris goal set "<sentence>"';
  return {
    goal: scoreboard.goal,
    goal_text: scoreboard.goal_text,
    metrics: scoreboard.metrics,
    ...currentPeriodGoals(root, now),
    today,
    next,
  };
}

function row(label, value) {
  return `  ${label.padEnd(10)}${value}`;
}

function renderGoalView(view) {
  const goal = view.goal_text || view.goal || 'goal not set. set it: atris goal set "<sentence>"';
  const lines = [row('goal', goal)];
  if (view.weekly_goal) lines.push(row('this week', view.weekly_goal.text));
  if (view.daily_goal) lines.push(row('for today', view.daily_goal.text));
  if (view.metrics.length > 0) {
    lines.push(row('distance', view.metrics.map((metric) => `${metric.name}: ${metric.value}`).join(' | ')));
  }
  lines.push(row('today', view.today));
  lines.push(row('next', view.next));
  return lines.join('\n');
}

// A goal that never becomes a mission run is a wish. `goal set` therefore also
// files the sentence through the normal wish capture path (capture only: no
// mission, no driver), so the goal -> wish -> mission -> run chain starts here.
// Wish capture is best-effort: it must never fail or undo the goal itself.
function wishNextStep(wish, goal) {
  return wish.status === 'needs_input'
    ? 'atris wish answer "your words"'
    : `atris wish again ${wish.id} "${goal}"`;
}

function captureGoalWish(sentence, root) {
  const goal = String(sentence || '').replace(/\s+/g, ' ').trim();
  const { isFreshWorkspace } = require('../lib/first-minute');
  if (isFreshWorkspace(root)) {
    console.error('note: wish not filed, no atris/ workspace here. run: atris init');
    return null;
  }
  const previous = process.cwd();
  let wish = null;
  try {
    if (previous !== root) process.chdir(root);
    // Re-setting the same goal must not stack duplicate wishes.
    const { readWishes } = require('../lib/wish-store');
    const open = readWishes(root).find((w) => (
      normalizeText(w.text) === normalizeText(goal)
      && ['captured', 'captured_no_mission', 'needs_input'].includes(w.status)
    ));
    if (open) {
      console.log(`wish already filed: ${open.id}`);
      console.log(`next      ${wishNextStep(open, goal)}`);
      return open;
    }
    const { runCapturedWish } = require('../lib/wish-delegate');
    runCapturedWish(goal, root, {
      noMission: true,
      afterCapture: (captured) => { wish = captured; },
    });
  } catch (error) {
    console.error(`warning: goal set, but wish capture failed: ${normalizeText(error?.message || error)}`);
    return null;
  } finally {
    if (process.cwd() !== previous) process.chdir(previous);
  }
  if (!wish) return null;
  let latest = wish;
  try {
    const { readWishes } = require('../lib/wish-store');
    latest = readWishes(root).find((w) => w.id === wish.id) || wish;
  } catch {
    latest = wish;
  }
  console.log(`wish id   ${wish.id}`);
  console.log(`next      ${wishNextStep(latest, goal)}`);
  return latest;
}

function printHelp() {
  console.log('usage: atris goal [--json]');
  console.log('       atris goal set "<sentence>" [--no-wish]');
  console.log('       atris goal metric <name> <value>');
  console.log('       atris goal metric <name> --rm');
  console.log('       atris goal day ["<sentence>"] [--date YYYY-MM-DD] [--clear] [--json]');
  console.log('       atris goal week ["<sentence>"] [--week YYYY-MM-DD] [--clear] [--json]');
  console.log('       a week is named by its local monday; any day in it picks that week');
}

function run(args = [], context = {}) {
  const root = context.cwd || process.cwd();
  const now = context.now || new Date();
  const command = args[0];

  try {
    if (args.includes('--help') || args.includes('-h') || command === 'help') {
      printHelp();
      return 0;
    }

    if (command === 'set') {
      const noWish = args.includes('--no-wish');
      const sentence = args.slice(1).filter((arg) => arg !== '--no-wish').join(' ');
      const goal = normalizeText(sentence);
      if (!goal) {
        console.error('error: goal sentence is required');
        return 2;
      }
      const scoreboard = readScoreboard(root);
      writeScoreboard({ ...scoreboard, goal, goal_text: sentence }, root);
      console.log('goal set.');
      if (!noWish) captureGoalWish(sentence, root);
      return 0;
    }

    if (command === 'day' || command === 'week') {
      return runPeriodGoal(command, args.slice(1), root, now);
    }

    if (command === 'metric') {
      const name = normalizeText(args[1]);
      if (!name) {
        console.error('error: metric name is required');
        return 2;
      }
      const scoreboard = readScoreboard(root);
      const metrics = scoreboard.metrics.filter((metric) => metric.name !== name);
      if (args.includes('--rm')) {
        writeScoreboard({ ...scoreboard, metrics }, root);
        console.log(`metric ${name} removed.`);
        return 0;
      }
      const value = normalizeText(args.slice(2).join(' '));
      if (!value) {
        console.error('error: metric value is required');
        return 2;
      }
      metrics.push({ name, value });
      writeScoreboard({ ...scoreboard, metrics }, root);
      console.log(`metric ${name} set.`);
      return 0;
    }

    if (command && command !== '--json') {
      console.error(`error: unknown goal command: ${normalizeText(command)}`);
      return 2;
    }

    const view = buildGoalView(root, now);
    console.log(args.includes('--json') ? JSON.stringify(view, null, 2) : renderGoalView(view));
    return 0;
  } catch (error) {
    console.error(`error: ${normalizeText(error?.message || error)}`);
    return 2;
  }
}

module.exports = {
  currentPeriodGoals,
  readScoreboard,
  run,
  writeScoreboard,
};
