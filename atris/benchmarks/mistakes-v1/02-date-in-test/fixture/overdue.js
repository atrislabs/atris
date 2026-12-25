'use strict';

const DAY = 24 * 60 * 60 * 1000;
const GRACE_DAYS = 3;

// An invoice is overdue once it is more than three days past its due date.
function isOverdue(invoice, now = Date.now()) {
  if (invoice.paid) return false;
  return now - Date.parse(invoice.due) > GRACE_DAYS * DAY;
}

module.exports = { isOverdue };
