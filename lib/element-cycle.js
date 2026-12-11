'use strict';

const fs = require('node:fs');
const path = require('node:path');

const formatters = new Map();
function formatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
    }));
  }
  return formatters.get(timeZone);
}

function readCycleConfig(root) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'atris', 'element-feed-cycle.json'), 'utf8'));
    if (config?.cycle !== 'day-and-night' || !config.timeZone || typeof config.timeZone !== 'string') return null;
    formatter(config.timeZone);
    return { cycle: config.cycle, timeZone: config.timeZone };
  } catch {
    return null;
  }
}

function halfDayKey(timestampMs, timeZone) {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(timestampMs).map(p => [p.type, p.value]));
  const hour = Number(parts.hour);
  let date = `${parts.year}-${parts.month}-${parts.day}`;
  if (hour < 6) {
    // Subtract a calendar date, independent of the length of this local night.
    const previous = new Date(date + 'T00:00:00Z');
    previous.setUTCDate(previous.getUTCDate() - 1);
    date = previous.toISOString().slice(0, 10);
  }
  return date + (hour >= 6 && hour < 18 ? ':day' : ':night');
}

// Search epoch time for the first millisecond with a different local key.
// Even an offset change during the night needs no special conversion rule.
function nextBoundaryMs(nowMs, timeZone) {
  const key = halfDayKey(nowMs, timeZone);
  let low = nowMs;
  let high = nowMs + 36 * 3600000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (halfDayKey(middle, timeZone) === key) low = middle;
    else high = middle;
  }
  return high;
}

function filterCycleCards(root, cards, nowMs, config = readCycleConfig(root)) {
  if (!config) return { kept: cards, filteredCount: 0, cycleKey: null, nextBoundary: null };
  const { timeZone } = config;
  const cycleKey = halfDayKey(nowMs, timeZone);
  const kept = [];
  for (const card of cards) {
    const at = Date.parse(card.created_at);
    if (!Number.isFinite(at) || at > nowMs) continue;
    if (halfDayKey(at, timeZone) === cycleKey) kept.push(card);
    else if (card.needs_decision === true) kept.push({ ...card, carried_over: true });
  }
  return { kept, filteredCount: cards.length - kept.length, cycleKey, nextBoundary: nextBoundaryMs(nowMs, timeZone) };
}

module.exports = { readCycleConfig, halfDayKey, nextBoundaryMs, filterCycleCards };
