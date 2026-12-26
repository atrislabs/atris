'use strict';

const { repo } = require('./roadmap-ci');
const source = 'https://github.com/' + repo + '/pulls';
const week = 7 * 86400000;

function validate(data) {
  const { rows } = data;
  if (data.source !== source || !Array.isArray(rows) || rows.length > 500 ||
      new Set(rows.map(r => r.number)).size !== rows.length ||
      rows.some(r => !Number.isSafeInteger(r.number) || r.number <= 0 ||
        typeof r.created_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(r.created_at) ||
        !Number.isFinite(Date.parse(r.created_at)) || Date.parse(r.created_at) > Date.now())) {
    throw Error('invalid open pull requests');
  }
}

function read(run) {
  const rows = [];
  for (let page = 1; page <= 6; page++) {
    const url = 'repos/' + repo + '/pulls?state=open&sort=created&direction=asc&per_page=100&page=' + page;
    const res = run('gh', ['api', '--hostname', 'github.com', url], { encoding:'utf8', timeout:20000, maxBuffer:10000000 });
    if (res.status !== 0 || res.error || res.signal) throw Error('GitHub unavailable');
    const pulls = JSON.parse(res.stdout);
    if (!Array.isArray(pulls) || pulls.length > 100) throw Error('invalid page');
    for (const pr of pulls) {
      if (pr.state !== 'open' || pr.base?.repo?.full_name !== repo) throw Error('wrong pull request');
      rows.push({ number: pr.number, created_at: pr.created_at });
    }
    if (pulls.length < 100) return rows;
  }
  throw Error('incomplete queue');
}

function inspect(run) {
  const rows = read(run);
  validate({ source, rows });
  if (!require('node:util').isDeepStrictEqual(rows, read(run))) throw Error('queue changed during check');
  return { source, rows };
}

function overdue(data, now = Date.parse(data.observed_at)) {
  if (!Number.isFinite(now)) throw Error('missing observation time');
  return data.rows.filter(row => Date.parse(row.created_at) + week < now).map(row => row.number);
}

function expiry(rows, measured, expires) {
  for (const row of rows) {
    const boundary = Date.parse(row?.created_at) + week + 1;
    if (boundary > measured) expires = Math.min(expires, boundary);
  }
  return expires;
}

module.exports = { inspect, validate, overdue, expiry };
