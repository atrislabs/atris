'use strict';

// The person's own calendar day as YYYY-MM-DD. toISOString() gives the UTC
// day, which is already tomorrow in the evening west of Greenwich.
function localDay(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// The person's own calendar day a saved moment fell on. A plain day, or the exact UTC
// midnight one is stored as, has no time in it and stays the day it says.
function dayOf(at) {
  const said = String(at || '').trim();
  const moment = /^\d{4}-\d{2}-\d{2}[T ]\d/.test(said) && !/[T ]00:00(:00(\.0+)?)?(Z|[+-]00:?00)$/.test(said) ? new Date(said) : null;
  return moment && !Number.isNaN(moment.getTime()) ? localDay(moment) : said.slice(0, 10);
}

// A saved moment on this computer's clock, the way a mail app shows it.
function timeOf(at) {
  const d = new Date(at || NaN);
  return Number.isNaN(d.getTime()) ? String(at || '').slice(0, 16).replace('T', ' ')
    : `${localDay(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

module.exports = { localDay, dayOf, timeOf };
