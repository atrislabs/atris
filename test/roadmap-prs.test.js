'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { project } = require('./helpers/feed-project');
const { check, latest } = require('../lib/element-check');
const { ask } = require('../lib/adapter-block');
const repo = 'atrislabs/atris';
const question = { adapter: 'github', query: { repo, audit: 'open-pulls' } };
const week = 7 * 86400000;
function pull(number, age = week + 60000) {
  return { number, state: 'open', created_at: new Date(Date.now() - age).toISOString(),
    title: 'private text', base: { repo: { full_name: repo } } };
}
function source(...pages) {
  let i = 0;
  return (cmd, args) => {
    assert.equal(cmd, 'gh');
    assert.deepEqual(args, ['api', '--hostname', 'github.com',
      'repos/' + repo + '/pulls?state=open&sort=created&direction=asc&per_page=100&page=' + (i % pages.length + 1)]);
    return { status: 0, stdout: JSON.stringify(pages[i++ % pages.length]) };
  };
}

test('Element lists each overdue pull once, includes drafts and expires as a new PR crosses seven days', async t => {
  const { root } = project(t);
  const first = Array.from({length:100}, (_, i) => pull(i+1));
  first[0].draft = true;
  const runCheck = source(first,[pull(101, week-60000)]);
  let text;
  const deps = { runCheck, log: s => { text = s; } };
  assert.equal(await check(['roadmap-prs','--json'], {root,deps}),1);
  assert.doesNotMatch(text,/private text/);
  assert.equal(JSON.parse(text).observation.value,100);
  assert.equal(latest(root)[0].verdict,'failed');
  assert.equal(latest(root, Date.now()+61000)[0].verdict,'stale');
  deps.runCheck = source([pull(7),pull(9,1000)]);
  assert.equal(await check(['roadmap-prs'], {root,deps}),1);
  assert.equal(latest(root)[0].detail, '#7');
  assert.match(text,/#7/);
  assert.doesNotMatch(text,/#9/);
  deps.runCheck = source([]);
  assert.equal(await check(['roadmap-prs'], {root,deps}),0);
  assert.equal(latest(root)[0].value,0);
  assert.equal(await check(['roadmap-prs','other/repo'], {root,deps}),2);
});

test('incomplete, inconsistent or unavailable queues cannot pass', async t => {
  const {root} = project(t);
  for (const list of [[pull(1),pull(1)], [pull(2,-60000)], [{...pull(3),state:'closed'}],
    [{...pull(1),base:null}], [{...pull(1),created_at:'yesterday'}], {}]) {
    await assert.rejects(ask(question,{runCheck: source(list)}));
  }
  let i = 0;
  await assert.rejects(ask(question,{runCheck: () => ({status:0,stdout:JSON.stringify(i++ ? [pull(2)] : [])})}));
  await assert.rejects(ask({...question,query:{...question.query,repo:'other/repo'}},{runCheck:source([])}));
  const deps = { runCheck: () => ({status:1,stdout:'[]'}),log:()=>{} };
  assert.equal(await check(['roadmap-prs'],{root,deps}),2);
  assert.equal(latest(root)[0].verdict,'unknown');
});

test('the exact seven-day boundary is still current and changes one millisecond later', () => {
  const { overdue, expiry } = require('../lib/roadmap-prs');
  const rows = [{ number: 42, created_at: '2026-12-01T12:00:00Z' }];
  const now = Date.parse('2026-12-08T12:00:00Z');
  assert.deepEqual(overdue({ rows }, now), []);
  assert.equal(expiry(rows, now, now+900000),now+1);
  assert.deepEqual(overdue({ rows }, now+1), [42]);
});

test('an oversized queue never reports an empty backlog', async () => {
  const pages = Array.from({length:6}, (_,page) =>
    Array.from({length:100}, (_,i) => pull(page*100+i+1)));
  await assert.rejects(ask(question,{runCheck: source(...pages)}), /incomplete queue/);
});
