'use strict';

// Two facts an agent needs before it edits, both read from GitHub:
//   live:  the project's live service runs code the starting branch does not
//          have, so a fix made from that branch would not reach live by itself.
//   files: open pull requests that already change the files about to be edited.
// Both are notices. They never stop a start, and a failed look is said out loud.
//
// The live check runs only in a project with atris/live.json:
//   { "commit_url": "https://api.example.com/health" }  -> JSON with a "commit".
// GitHub answers instead of git because cloud copies are shallow and hold too
// little history to tell.

const fs = require('fs');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

const TOTAL_MS = 20000;
const SHA = /^[0-9a-f]{40}$/i;

function gh(root, args) {
  return new Promise((resolve, reject) => {
    execFile('gh', ['api', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(String(stderr || error.message).trim().split('\n')[0]));
      try { return resolve(JSON.parse(stdout)); } catch { return reject(new Error('GitHub gave an unreadable answer')); }
    });
  });
}

async function allPages(root, url) {
  const rows = [];
  for (let page = 1; ; page += 1) {
    const got = await gh(root, [`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`]);
    rows.push(...got);
    if (got.length < 100) return rows;
  }
}

function liveUrl(root) {
  const file = path.join(root, 'atris', 'live.json');
  if (!fs.existsSync(file)) return '';
  const url = String(JSON.parse(fs.readFileSync(file, 'utf8')).commit_url || '');
  if (!url.startsWith('https://')) throw new Error('atris/live.json needs a commit_url that starts with https://');
  return url;
}

async function liveNotice(root, base) {
  const url = liveUrl(root);
  if (!url) return [];
  const asked = await new Promise((resolve, reject) => {
    execFile('curl', ['-fsS', '--proto', '=https', '--max-time', '5', '--', url], { encoding: 'utf8' },
      (error, stdout, stderr) => (error ? reject(new Error(String(stderr || error.message).trim().split('\n')[0])) : resolve(stdout)));
  });
  const live = String(JSON.parse(asked).commit || '');
  if (!SHA.test(live)) throw new Error(`${url} did not name a full commit`);
  const compared = await gh(root, [`repos/{owner}/{repo}/compare/${encodeURIComponent(base)}...${live}`]);
  const missing = Number(compared.ahead_by);
  if (!missing) return [];
  const branches = await gh(root, [`repos/{owner}/{repo}/commits/${live}/branches-where-head`]).catch(() => []);
  const names = branches.map((b) => b.name);
  return [
    `live: the live service runs ${live.slice(0, 8)}${names.length ? ` (branch ${names.join(', ')})` : ''}, which has ${missing} ${missing === 1 ? 'commit' : 'commits'} that ${base} does not. A fix made only on ${base} may not reach live.`,
  ];
}

async function openPullNotice(root, files) {
  if (!files.length) return [];
  const wanted = new Set(files);
  const pulls = await allPages(root, 'repos/{owner}/{repo}/pulls?state=open');
  const hits = [];
  let next = 0;
  const worker = async () => {
    while (next < pulls.length) {
      const pull = pulls[next];
      next += 1;
      const changed = await allPages(root, `repos/{owner}/{repo}/pulls/${pull.number}/files`);
      const same = changed.map((f) => f.filename).filter((f) => wanted.has(f));
      if (same.length) hits.push({ pull, same });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (!hits.length) return [`open pull requests: none of the ${pulls.length} open ones change ${files.join(', ')}`];
  hits.sort((a, b) => b.same.length - a.same.length || b.pull.number - a.pull.number);
  return [
    'open pull requests that already change these files. Read them before you start:',
    ...hits.map(({ pull, same }) => `  ${pull.html_url} into ${pull.base.ref}: ${pull.title} (${same.join(', ')})`),
  ];
}

// Files the caller named, plus any word of the task that is a file here.
function namedFiles(root, { files = '', task = '' }) {
  const listed = String(files).split(',').map((f) => f.trim()).filter(Boolean);
  const inTask = String(task).split(/[\s`'"(),]+/).filter((word) => {
    const full = path.resolve(root, word);
    return word && full.startsWith(root + path.sep) && fs.existsSync(full) && fs.statSync(full).isFile();
  });
  return [...new Set([...listed, ...inTask].map((f) => path.relative(root, path.resolve(root, f)).split(path.sep).join('/')))];
}

// The start command is synchronous, so the lookups run side by side in a child.
function startNotices(root, { base, files = '', task = '' }) {
  const named = namedFiles(root, { files, task });
  if (!named.length && !fs.existsSync(path.join(root, 'atris', 'live.json'))) return [];
  const ran = spawnSync(process.execPath, [__filename, root, String(base).replace(/^origin\//, ''), ...named], {
    encoding: 'utf8', timeout: TOTAL_MS, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (ran.error || ran.status !== 0) return ['note: could not check live or the open pull requests in time'];
  return ran.stdout.split('\n').filter(Boolean);
}

if (require.main === module) {
  const [root, base, ...files] = process.argv.slice(2);
  const say = (what) => (error) => [`note: could not check ${what} (${error.message})`];
  Promise.all([
    liveNotice(root, base).catch(say('which code is live')),
    openPullNotice(root, files).catch(say('open pull requests')),
  ]).then((lines) => console.log(lines.flat().join('\n')));
}

module.exports = { startNotices };
