'use strict';

// The task can be completed before a PR merges or recorded by a later
// sweep. Only a usable merge timestamp can date the change on its own.
function mergeTime(task) {
  return isoTime(task.metadata?.pull_request?.merged_at);
}

function isoTime(stamp) {
  // Date.parse accepts placeholders like "0" as calendar dates.
  if (typeof stamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(stamp)) return null;
  // Reject impossible dates that JavaScript rolls into the next month.
  const day = stamp.slice(0, 10);
  const midnight = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(day)) return null;
  const time = Date.parse(stamp);
  return Number.isFinite(time) ? time : null;
}

function pendingMerge(task) {
  const pr = task.metadata?.pull_request;
  if (!pr || typeof pr !== 'object' || pr.state === 'merged') return false;
  const commit = typeof pr.merge_commit === 'string' && /^[a-f0-9]{7,64}$/i.test(pr.merge_commit);
  return !commit && mergeTime(task) === null;
}

function taskTime(value) {
  if (typeof value === 'string' && !/^\d+$/.test(value)) return isoTime(value);
  if (!['number', 'string'].includes(typeof value)) return null;
  const time = Number(value);
  return Number.isSafeInteger(time) && time > 0 ? time : null;
}

module.exports = { pendingMerge, mergeTime, taskTime };
