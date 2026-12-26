const fs = require('fs');
const path = require('path');
const { parseTodo } = require('./todo');
const { localDay } = require('./local-day');

const PRIVATE_MEMORY_ROOT = '.atris/presidio';

/**
 * Ensure the private memory directory exists.
 * @param {string} atrisDir - Path to the atris directory
 * @returns {string} Path to the private memory directory
 */
function ensurePrivateMemoryDir(atrisDir) {
  const privateDir = path.join(path.dirname(atrisDir), PRIVATE_MEMORY_ROOT);
  fs.mkdirSync(privateDir, { recursive: true });
  return privateDir;
}

/**
 * Get the path to the scorecards file.
 * @param {string} atrisDir - Path to the atris directory
 * @returns {string} Path to scorecards.md
 */
function getScorecardsPath(atrisDir) {
  return path.join(ensurePrivateMemoryDir(atrisDir), 'scorecards.md');
}

/**
 * Parse a "picked at" timestamp from scorecard data.
 * @param {string} value - Timestamp string in YYYY-MM-DD [HH:MM] format
 * @returns {Date|null} Parsed date or null if invalid
 */
function parsePickedAt(value) {
  if (!value) return null;
  const match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?/);
  if (!match) return null;

  const [, datePart, timePart = '00:00'] = match;
  const parsed = new Date(`${datePart}T${timePart}:00`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Parse a tick timestamp combining date and time label.
 * @param {string} dateStr - Date in YYYY-MM-DD format
 * @param {string} timeLabel - Time label like "2:30 PM"
 * @returns {Date|null} Parsed date or null if invalid
 */
function parseTickDate(dateStr, timeLabel) {
  const match = String(timeLabel || '').trim().toLowerCase().match(/^(\d{1,2}):(\d{2})(?:\s*(am|pm))?$/);
  if (!match) return null;

  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const meridiem = match[3] || null;

  if (meridiem === 'pm' && hours !== 12) hours += 12;
  if (meridiem === 'am' && hours === 12) hours = 0;

  const parsed = new Date(`${dateStr}T00:00:00`);
  parsed.setHours(hours, minutes, 0, 0);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * List journal log files within a date range.
 * @param {string} atrisDir - Path to the atris directory
 * @param {Date} startDate - Start of date range
 * @param {Date} [endDate] - End of date range (defaults to today)
 * @returns {Array} Array of log file paths
 */
function listLogFiles(atrisDir, startDate, endDate = new Date()) {
  const logsDir = path.join(atrisDir, 'logs');
  if (!fs.existsSync(logsDir)) return [];

  const startKey = localDay(startDate);
  const endKey = localDay(endDate);
  const files = [];

  for (const year of fs.readdirSync(logsDir)) {
    const yearDir = path.join(logsDir, year);
    let stat;
    try {
      stat = fs.statSync(yearDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;

    for (const entry of fs.readdirSync(yearDir)) {
      if (!entry.endsWith('.md')) continue;
      const dateKey = entry.replace(/\.md$/, '');
      if (dateKey < startKey || dateKey > endKey) continue;
      files.push({ dateKey, file: path.join(yearDir, entry) });
    }
  }

  files.sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  return files;
}

function readNotesSection(content) {
  const match = String(content || '').replace(/\r\n/g, '\n').match(/## Notes\n([\s\S]*?)(?=\n##\s|$)/);
  return match ? match[1] : '';
}

function collectRewardStats(atrisDir, pickedAt) {
  const startAt = parsePickedAt(pickedAt);
  if (!startAt) {
    return { totalReward: 0, totalTicks: 0, haltedTicks: 0 };
  }

  let totalReward = 0;
  let totalTicks = 0;
  let haltedTicks = 0;

  for (const { dateKey, file } of listLogFiles(atrisDir, startAt)) {
    const notes = readNotesSection(fs.readFileSync(file, 'utf8'));
    if (!notes) continue;

    const lines = notes.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const headerMatch = lines[i].match(/^- (\d{1,2}:\d{2}(?:\s*[ap]m)?)$/i);
      if (!headerMatch) continue;

      const tickAt = parseTickDate(dateKey, headerMatch[1]);
      if (!tickAt || tickAt < startAt) continue;

      let reward = null;
      let halted = false;
      let j = i + 1;
      for (; j < lines.length; j++) {
        const current = lines[j];
        if (j > i + 1 && /^- (\d{1,2}:\d{2}(?:\s*[ap]m)?)$/i.test(current)) break;
        if (current && !current.startsWith('  ')) break;

        const trimmed = current.trim();
        if (!trimmed) continue;
        if (/^Reward:\s*-?\d+$/i.test(trimmed)) {
          reward = parseInt(trimmed.replace(/^Reward:\s*/i, ''), 10);
        }
        if (/review flagged issues|verify failed|hit an error|stopped for a manual check/i.test(trimmed)) {
          halted = true;
        }
      }

      if (reward !== null) {
        totalReward += reward;
        totalTicks += 1;
        if (halted) haltedTicks += 1;
      }

      i = j - 1;
    }
  }

  return { totalReward, totalTicks, haltedTicks };
}

function countLessonsGenerated(atrisDir, pickedAt) {
  const startAt = parsePickedAt(pickedAt);
  if (!startAt) return 0;

  const lessonsPath = path.join(atrisDir, 'lessons.md');
  if (!fs.existsSync(lessonsPath)) return 0;

  const startDateKey = localDay(startAt);
  return fs.readFileSync(lessonsPath, 'utf8')
    .split('\n')
    .reduce((count, line) => {
      const match = line.match(/^- \*\*\[(\d{4}-\d{2}-\d{2})\]/);
      return match && match[1] >= startDateKey ? count + 1 : count;
    }, 0);
}

function endgameProgress(todoPath) {
  const todo = parseTodo(todoPath, { separateBlocked: true });
  const tagged = row => row.tag === 'endgame';
  const key = row => row.id ? 'id:' + row.id : 'title:' + row.title;
  const pending = [...todo.backlog, ...todo.inProgress, ...todo.review, ...todo.blocked].filter(tagged).map(key);
  const shipped = todo.completed.filter(tagged).map(key);
  return { remaining: pending.length, completed: shipped.length, pending, shipped };
}

function buildScorecardData(atrisDir, { slug, pickedAt } = {}) {
  if (!slug) {
    throw new Error('Scorecard: slug is required');
  }

  const todoPath = path.join(atrisDir, 'TODO.md');
  const progress = endgameProgress(todoPath);
  const startAt = parsePickedAt(pickedAt) || new Date();
  const rewardStats = collectRewardStats(atrisDir, pickedAt);
  const { completed: completedFromTodo, remaining: activeEndgame } = progress;
  // Fall back to reward tick count if TODO completions were already pruned
  const shipped = completedFromTodo > 0 || activeEndgame > 0 ? completedFromTodo : rewardStats.totalTicks - rewardStats.haltedTicks;
  const attempted = shipped + activeEndgame + rewardStats.haltedTicks;

  return {
    slug,
    startDate: localDay(startAt),
    endDate: localDay(),
    tasksShipped: Math.max(shipped, 0),
    tasksAttempted: Math.max(attempted, shipped),
    wallClockHours: Math.max(0, (Date.now() - startAt.getTime()) / (1000 * 60 * 60)),
    haltRatio: rewardStats.totalTicks > 0 ? rewardStats.haltedTicks / rewardStats.totalTicks : 0,
    totalReward: rewardStats.totalReward,
    lessonsGenerated: countLessonsGenerated(atrisDir, pickedAt),
  };
}

/**
 * Write a scorecard when an endgame closes.
 *
 * @param {string} atrisDir - Path to atris/ directory
 * @param {object} data - Scorecard data
 *   - slug: endgame slug (e.g., "loop-self-seeds-horizons")
 *   - startDate: ISO date when endgame started
 *   - endDate: ISO date when endgame ended (default: today)
 *   - tasksShipped: number of tasks completed
 *   - tasksAttempted: number of tasks started
 *   - wallClockHours: total hours (float)
 *   - haltRatio: fraction of ticks that halted (e.g., 0.1)
 *   - totalReward: sum of per-tick reward scores
 *   - lessonsGenerated: number of lessons appended to lessons.md
 */
function writeScorecard(atrisDir, data) {
  const {
    slug,
    endDate = localDay(),
    tasksShipped = 0,
    tasksAttempted = 0,
    wallClockHours = 0,
    haltRatio = 0,
    totalReward = 0,
    lessonsGenerated = 0,
  } = data;

  // Validate required fields
  if (!slug) {
    throw new Error('Scorecard: slug is required');
  }

  const scorecardsPath = getScorecardsPath(atrisDir);

  // Dedupe guard: don't write the same slug twice
  const content = readScorecardText(atrisDir);
  const existing = parseScorecards(content);
  if (existing.some(sc => sc.slug === slug)) {
    return; // already written
  }

  // Ensure scorecards.md exists
  if (!fs.existsSync(scorecardsPath)) {
    const template = `# scorecards.md: Endgame Results\n\n> Append-only. One line per closed endgame. Records outcome metrics from the horizon.\n\n---\n\n`;
    fs.writeFileSync(scorecardsPath, template, 'utf8');
  }

  // Format: - **[date] slug** - shipped: X/Y - wall-clock: Nh - halt: Z% - reward: total - lessons: N
  const haltPercent = Math.round(haltRatio * 100);
  const wallClockStr = wallClockHours < 1 ? `${Math.round(wallClockHours * 60)}m` : `${wallClockHours.toFixed(1)}h`;
  const line = `- **[${endDate}] ${slug}** - shipped: ${tasksShipped}/${tasksAttempted} - wall-clock: ${wallClockStr} - halt: ${haltPercent}% - reward: ${totalReward} - lessons: ${lessonsGenerated}\n`;

  // Append to file
  // Editors can strip the last newline. Keep each result on its own line.
  const separator = content && !content.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(scorecardsPath, separator + line, 'utf8');
}

/**
 * Detect if the current endgame in TODO.md is complete (all endgame tasks in Completed).
 * Returns { complete: boolean, endgameSlug: string | null }
 */
function detectEndgameCompletion(atrisDir, start) {
  const todoPath = path.join(atrisDir, 'TODO.md');
  if (!fs.existsSync(todoPath)) {
    return { complete: false, endgameSlug: null };
  }

  const progress = endgameProgress(todoPath);

  // Find the current endgame section
  const endgameSectionMatch = fs.readFileSync(todoPath, 'utf8')
    .match(/## Endgame\r?\n\r?\n\*\*Slug:\*\*\s*(\S+)/);

  if (!endgameSectionMatch) {
    return { complete: false, endgameSlug: null };
  }

  const slug = endgameSectionMatch[1];

  // A deleted task, a different completed task or an old entry with the
  // same title must not retire a goal. Consume each completion at most once.
  const counts = new Map();
  for (const key of progress.shipped) counts.set(key, (counts.get(key) || 0) + 1);
  for (const key of start?.shipped || []) counts.set(key, (counts.get(key) || 0) - 1);
  const accounted = start?.pending ? start.pending.every(key => {
    const available = counts.get(key) || 0;
    counts.set(key, available - 1);
    return available > 0;
  }) : !start || progress.completed >= start.remaining + (start.completed || 0);
  return {
    complete: progress.remaining === 0 && accounted,
    endgameSlug: slug,
  };
}

/**
 * Parse scorecards.md and return array of scorecard objects.
 */
function readScorecards(atrisDir) {
  return parseScorecards(readScorecardText(atrisDir));
}

function readScorecardText(atrisDir) {
  // Suggestion readers must not create private state on a fresh checkout.
  const scorecardsPath = path.join(path.dirname(atrisDir), PRIVATE_MEMORY_ROOT, 'scorecards.md');
  try { return fs.readFileSync(scorecardsPath, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function parseScorecards(content) {
  const scorecards = [];

  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^- \*\*\[(.+?)\]\s+(.+?)\*\*\s*[-\u2014]\s*shipped:\s*(\d+)\/(\d+)\s*[-\u2014]\s*wall-clock:\s*(.+?)\s*[-\u2014]\s*halt:\s*(\d+)%\s*[-\u2014]\s*reward:\s*(-?\d+)\s*[-\u2014]\s*lessons:\s*(\d+)$/);
    if (!match) continue;

    const [, endDate, slug, shipped, attempted, wallClockStr, haltPercent, reward, lessons] = match;

    // Parse wall-clock back to hours
    let wallClockHours = 0;
    if (wallClockStr.endsWith('h')) {
      wallClockHours = parseFloat(wallClockStr);
    } else if (wallClockStr.endsWith('m')) {
      wallClockHours = parseInt(wallClockStr) / 60;
    }

    scorecards.push({
      endDate,
      slug,
      tasksShipped: parseInt(shipped),
      tasksAttempted: parseInt(attempted),
      wallClockHours,
      haltRatio: parseInt(haltPercent) / 100,
      totalReward: parseInt(reward),
      lessonsGenerated: parseInt(lessons),
    });
  }

  return scorecards;
}

module.exports = {
  getScorecardsPath,
  endgameProgress,
  buildScorecardData,
  writeScorecard,
  readScorecards,
  detectEndgameCompletion,
};
