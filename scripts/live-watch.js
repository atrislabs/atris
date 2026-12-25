#!/usr/bin/env node
'use strict';

// Checks the live website, server and connector from outside, and opens one
// GitHub issue per problem. The open issue is the memory: while it is open the
// problem is not reported again, and it is closed when the problem is gone.
//
//   node scripts/live-watch.js           print what is wrong
//   node scripts/live-watch.js --json    the same, for other tools
//   node scripts/live-watch.js --alert   also open and close the issues (GITHUB_TOKEN)
//
// Reads public pages only and never signs in. Runs from
// .github/workflows/live-watch.yml, away from the servers it watches.

const WEB = 'https://atris.ai';
const SERVER = 'https://api.atris.ai';
const GITHUB = 'https://api.github.com';
const BACKEND_REPO = 'atrislabs/atrisos-backend';

const TIMEOUT_MS = 20000; // a person has given up on a page by then
const SLOW_MS = 5000; // these pages normally answer in under half a second
const TRIES = 3; // a restart or a lost packet is not an outage
const PAUSE_MS = 20000;

const PROBLEMS = {
  'website-down': ['The Atris website is down', 'Everyone who opens atris.ai.', 'Open the atrisos-web project in Vercel. If a release just went out, press Instant Rollback on the last good one.'],
  'website-slow': ['The Atris website is very slow', 'Everyone who opens atris.ai.', 'Look at the atrisos-web project in Vercel for errors or a release at the time this started.'],
  'sign-in-down': ['The sign-in page is not loading', 'Anyone who is signed out, and every new person. People already signed in may not notice.', 'If a website release just went out, roll it back in Vercel. Then open atris.ai/login in a private window to check.'],
  'website-cut-off': ['The website cannot reach the server', 'Everyone using the website: pages open but nothing loads or saves.', 'The server answers from outside, so check the NEXT_PUBLIC_API_URL setting of atrisos-web in Vercel and any recent change to who the server lets in.'],
  'server-down': ['The Atris server is down', 'Everyone: the website, the phone apps and connected AIs all depend on it.', 'Open atrisos-backend in Render and read the log. If a deploy just went out, roll back to the one before. Otherwise restart it.'],
  'server-slow': ['The Atris server is very slow', 'Everyone: the website, the phone apps and connected AIs.', 'Open atrisos-backend in Render and look at memory and CPU. A restart usually buys time.'],
  'database-down': ['The server has lost its database', 'Everyone: sign-in, saved work and chat will fail.', 'Check the project in Supabase is running and not paused or out of connections. Then restart atrisos-backend in Render.'],
  'connector-down': ['The Atris connector is down', 'People who use Atris from Claude, ChatGPT or another AI. The website and apps still work.', 'The rest of the server is fine, so look for errors about /mcp in the atrisos-backend log in Render.'],
  'version-unexpected': ['The server is running code that is not on the main branch', 'Nobody may notice yet, but recent fixes could be missing.', 'Ask whoever deployed last whether this was on purpose. If not, deploy the latest master of atrisos-backend in Render.'],
};

async function get(url, headers = {}) {
  const started = Date.now();
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'atris-live-watch', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    // The host asked us to prove we are a person. That says nothing about the site.
    const refused = [res.headers.get('cf-mitigated'), res.headers.get('x-vercel-mitigated')].includes('challenge');
    return { status: res.status, text, refused, ms: Date.now() - started, says: `answered with status ${res.status}` };
  } catch (err) {
    const says = err.name === 'TimeoutError' ? `gave no answer in ${TIMEOUT_MS / 1000} seconds` : 'could not be reached';
    return { status: 0, text: '', refused: false, ms: Date.now() - started, says };
  }
}

function json(answer) {
  try { return JSON.parse(answer.text); } catch { return null; }
}

// Every problem name ends up as a string (what was seen), 'ok' or null (not checked).
async function look({ get: read = get, token = process.env.BACKEND_READ_TOKEN } = {}) {
  const found = Object.fromEntries(Object.keys(PROBLEMS).map((key) => [key, null]));
  const [home, login, health, connector] = await Promise.all([
    read(`${WEB}/`), read(`${WEB}/login`), read(`${SERVER}/api/health`), read(`${SERVER}/mcp`),
  ]);
  const slow = (answer) => (answer.ms > SLOW_MS ? `took ${(answer.ms / 1000).toFixed(1)} seconds to answer` : 'ok');

  if (!home.refused) {
    found['website-down'] = home.status === 200 ? 'ok' : `${WEB} ${home.says}`;
    if (home.status === 200) found['website-slow'] = slow(home);
  }
  if (home.status === 200 && !login.refused) {
    // The page is drawn by its scripts, so a page whose script is missing is blank.
    const script = login.text.match(/<script[^>]+src="(\/_next\/[^"]+)"/);
    if (login.status !== 200) found['sign-in-down'] = `${WEB}/login ${login.says}`;
    else if (!script) found['sign-in-down'] = `${WEB}/login came back without its scripts`;
    else {
      const loaded = await read(WEB + script[1].replaceAll('&amp;', '&'));
      if (!loaded.refused) found['sign-in-down'] = loaded.status === 200 ? 'ok' : `a script the page needs ${loaded.says}`;
    }
  }

  const state = json(health);
  if (!health.refused) {
    found['server-down'] = health.status === 200 && state ? 'ok' : `${SERVER}/api/health ${health.says}`;
  }
  if (found['server-down'] === 'ok') {
    found['server-slow'] = slow(health);
    found['database-down'] = state.database === 'connected' ? 'ok' : 'the server says its database check failed';
    // Signed out, a working connector asks for a sign-in: 401.
    if (!connector.refused) found['connector-down'] = connector.status === 401 ? 'ok' : `${SERVER}/mcp ${connector.says}, expected 401`;
    if (home.status === 200) {
      const seen = json(await read(`${WEB}/api/health`));
      if (seen?.backend) found['website-cut-off'] = seen.backend === 'ok' ? 'ok' : 'the website reports the server as unreachable';
    }
    if (token && /^[0-9a-f]{40}$/.test(state.commit)) {
      const compared = await read(`${GITHUB}/repos/${BACKEND_REPO}/compare/master...${state.commit}`, { authorization: `Bearer ${token}` });
      const place = json(compared)?.status;
      if (place) found['version-unexpected'] = ['behind', 'identical'].includes(place) ? 'ok' : `live is ${state.commit.slice(0, 8)}, which master does not have`;
    }
  }
  return found;
}

// A problem counts only when every try sees it, so one good answer clears it.
async function confirm(options = {}) {
  const wait = options.wait || ((ms) => new Promise((done) => setTimeout(done, ms)));
  const isBad = (seen) => Boolean(seen) && seen !== 'ok';
  const looks = [await look(options)];
  while (looks.length < TRIES && Object.values(looks.at(-1)).some(isBad)) {
    await wait(PAUSE_MS);
    looks.push(await look(options));
  }
  const last = looks.at(-1);
  // Seen now but not every time: unsure, so leave it for the next run.
  return Object.fromEntries(Object.keys(last).map((key) => [
    key, isBad(last[key]) && !looks.every((one) => isBad(one[key])) ? null : last[key],
  ]));
}

function report(found) {
  const problems = Object.keys(found).filter((key) => found[key] && found[key] !== 'ok').map((key) => {
    const [title, affects, todo] = PROBLEMS[key];
    return { key, title, seen: found[key], affects, todo };
  });
  const named = (value) => Object.keys(found).filter((key) => found[key] === value);
  return { problems, ok: named('ok'), not_checked: named(null) };
}

const mark = (key) => `<!-- live-watch:${key} -->`;

function github(repo, token) {
  return async (method, path, body) => {
    const res = await fetch(`${GITHUB}/repos/${repo}/${path}`, {
      method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'atris-live-watch' },
    });
    if (!res.ok) throw new Error(`GitHub refused ${method} ${path.split('?')[0]}: ${res.status}`);
    return res.json();
  };
}

// Opens an issue for a new problem, closes it when the check passes again, and
// leaves it alone when the check could not run.
async function alert(found, api, { assignee } = {}) {
  const open = (await api('GET', 'issues?state=open&creator=github-actions%5Bbot%5D&per_page=100'))
    .filter((issue) => issue.user.login === 'github-actions[bot]' && !issue.pull_request);
  const issueFor = (key) => open.find((issue) => issue.body?.includes(mark(key)));
  const done = [];
  for (const problem of report(found).problems) {
    if (issueFor(problem.key)) continue;
    await api('POST', 'issues', {
      title: problem.title,
      assignees: assignee ? [assignee] : [],
      body: [
        `**What is broken:** ${problem.title}. ${problem.seen[0].toUpperCase()}${problem.seen.slice(1)}, ${TRIES} times in a row.`,
        `**Who it affects:** ${problem.affects}`,
        `**What to do:** ${problem.todo}`,
        'This closes by itself when it is fixed. There will be no more messages about it until then.',
        mark(problem.key),
      ].join('\n\n'),
    });
    done.push(`opened: ${problem.title}`);
  }
  for (const key of report(found).ok) {
    const issue = issueFor(key);
    if (!issue) continue;
    const minutes = Math.max(1, Math.round((Date.now() - Date.parse(issue.created_at)) / 60000));
    await api('POST', `issues/${issue.number}/comments`, { body: `Fixed. This is working again, about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} after the alert.` });
    await api('PATCH', `issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    done.push(`closed: ${PROBLEMS[key][0]}`);
  }
  return done;
}

async function main(args) {
  const found = await confirm();
  const result = report(found);
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    for (const problem of result.problems) console.log(`BROKEN  ${problem.title}\n  seen: ${problem.seen}\n  affects: ${problem.affects}\n  do: ${problem.todo}`);
    if (!result.problems.length) console.log('Nothing is broken in what was checked.');
    console.log(`fine: ${result.ok.join(', ') || 'none'}`);
    if (result.not_checked.length) console.log(`not checked: ${result.not_checked.join(', ')}`);
  }
  if (!args.includes('--alert')) return result.problems.length ? 1 : 0;
  const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token, ALERT_ASSIGNEE: assignee } = process.env;
  if (!repo || !token) throw new Error('--alert needs GITHUB_REPOSITORY and GITHUB_TOKEN');
  for (const line of await alert(found, github(repo, token), { assignee })) console.log(line);
  return 0; // the issue is the alert; a red run would send a second one
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(err.message);
    process.exitCode = 2;
  });
}

module.exports = { look, confirm, report, alert, PROBLEMS };
