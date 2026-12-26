'use strict';

// Time decisions only. A due slot never authorizes sending or accepting work.
// The next occurrence follows the original phase even after missed intervals.
const { localDay } = require('./local-day');

function cadence({ at, everyMs, holdUntil, expiresAt, eligible = true, strict = false,
  escalatedDays }, now) {
  const valid = ms => Number.isFinite(ms) && Number.isFinite(new Date(ms).getTime());
  if (!valid(at) || !valid(now) || (holdUntil !== undefined && !valid(holdUntil)) ||
      (everyMs !== undefined && (!Number.isSafeInteger(everyMs) || everyMs <= 0)) ||
      (expiresAt !== undefined && !valid(expiresAt))) {
    return { status: 'invalid', due: false };
  }
  const dueAt = Math.max(at, holdUntil ?? at);
  const expired = expiresAt !== undefined && now >= expiresAt;
  const due = !expired && eligible === true && (strict ? now > dueAt : now >= dueAt);
  const nextAt = due && everyMs ? at + (Math.floor((now - at) / everyMs) + 1) * everyMs : dueAt;
  if (!valid(nextAt)) return { status: 'invalid', due: false };
  const status = expired ? 'expired' : eligible !== true ? 'paused' : due ? 'due' : 'waiting';
  const day = localDay(now);
  return {
    status, due, dueAt,
    nextAt: expired || (due && !everyMs) || (expiresAt !== undefined && nextAt >= expiresAt) ? null : nextAt,
    escalate: due && Array.isArray(escalatedDays) && !escalatedDays.includes(day),
  };
}

// Team story dates belong to the business calendar, not the agent's timezone.
function businessDay(team, day) {
  if (typeof team !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(team) ||
      typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? team + '/' + day : null;
}

module.exports = { cadence, businessDay };
