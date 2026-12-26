'use strict';

const resets = new Set(['reopened', 'revision_requested', 'claim_released', 'claim_expired', 'claimed']);

// Projections supply chronological history, the database gate requests newest
// first. Prefer the per-task sequence whenever it exists. Never reorder the
// original audit log or let a prior submission supply proof to this one.
function currentAttempt(events, { newestFirst = false } = {}) {
  const rows = Array.isArray(events) ? events.slice() : [];
  if (rows.every(event => Number.isSafeInteger(event?.version))) {
    rows.sort((a, b) => b.version - a.version);
  } else if (!newestFirst) rows.reverse();
  const index = rows.findIndex(event => resets.has(event?.event_type || event?.eventType));
  return index < 0 ? { events: rows, reset: null } : { events: rows.slice(0, index), reset: rows[index] };
}

module.exports = { currentAttempt };
