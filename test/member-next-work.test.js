'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pickMemberNextWork } = require('../lib/member-next-work');
const { campaignDbPath, createSqliteStore } = require('../lib/campaign-store');
const taskDb = require('../lib/task-db');
const { scrubAgentEnv } = require('./helpers/agent-env');

const cli = path.resolve(__dirname, '../bin/atris.js');
const member = 'navigator';
const team = 'atris/team/navigator';
const now = new Date('2026-12-02T18:00:00Z');
const today = '2026-12-02';
const mapCheck = 'node --test test/maps.test.js';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'member-next-work-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(relative, data) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  }
  write(`${team}/MEMBER.md`, '---\nrole: Project mapper\ndescription: Checks links and repairs maps.\n---\n');
  write(`${team}/MISSION.md`, '## North Star\nEveryone can follow the project map.\n');
  return {
    root, write,
    tasks: (tasks) => write('.atris/state/tasks.projection.json', { tasks }),
    pick: (at = now) => pickMemberNextWork({ root, member, now: at }),
    run: (args, cwd = root) => {
      const run = spawnSync(process.execPath, [cli, 'member', ...args], {
        cwd, encoding: 'utf8', timeout: 20000, env: { ...scrubAgentEnv(),
          ATRIS_TASKS_DB: path.join(root, 'tasks.db'), ATRIS_SKIP_UPDATE_CHECK: '1', HOME: path.join(root, 'home') },
      });
      assert.equal(run.status, 0, run.error?.message || run.stderr || run.stdout);
      return run.stdout.trim();
    },
  };
}

function row(id, title, extra = {}) {
  return { id: String(id), created_at: id, title, status: 'open', ...extra };
}

test('own claims come before assignments and fitting work, oldest within each group', (t) => {
  const f = fixture(t);
  const tasks = [
    row(1, 'Repair maps and links'), row(2, 'Pay a supplier', { assigned_to: member, tags: ['needs-human'] }),
    row(3, 'Assigned long ago', { metadata: { requested_owner: member } }),
    row(4, 'Assigned yesterday', { metadata: { mission_owner: member } }),
    row(5, 'Already being handled', { claimed_by: 'other', metadata: { assigned_to: member } }),
    row(7, 'Second claim', { claimed_by: member }), row(6, 'First claim', { status: 'in_progress', claimed_by: member }),
  ];
  const excluded = ['review', 'in_review', 'waiting_review', 'done', 'archived', 'canceled'];
  f.tasks([...excluded.map((status, i) => row(-i, status, { status, claimed_by: member })), ...tasks]);
  const result = f.pick();
  assert.equal(result.source, 'owned_task');
  assert.equal(result.pick.title, 'First claim');
  assert.equal(result.review_count, 3);
  f.tasks(tasks.slice(0, 5));
  assert.equal(f.pick().pick.title, 'Assigned long ago');
});

test('scope requires a member tag or two distinct stemmed role words, and respects other owners', (t) => {
  const f = fixture(t);
  f.tasks([
    row(1, 'Link links'), row(2, 'Repair a link', { claimed_by: 'other' }),
    row(3, 'Mapping the room', { tag: member, metadata: { assigned_to: 'other' } }),
    row(4, 'Repair a link', { status: 'ready' }), row(5, 'Tidy the index', { tags: [member] }),
  ]);
  assert.equal(f.pick().source, 'scope_task');
  assert.equal(f.pick().pick.task_id, '4');
  for (const status of ['open', 'todo', 'ready', 'backlog', 'claimed', 'in_progress', 'active']) {
    f.tasks([row(1, 'Update the index', { assigned_to: member, status })]);
    assert.equal(f.pick().source, 'owned_task', status);
  }
  f.tasks([row(1, 'Repair a link', { status: 'claimed' })]);
  assert.equal(f.pick().source, 'mission');
});

test('review and spark cap apply only to ideation and include held self-filed tasks', (t) => {
  const f = fixture(t);
  const spark = [
    row(1, 'First idea', { metadata: { assigned_to: member, source: 'spark', tags: ['needs-human'] } }),
    row(2, 'Second idea', { assigned_to: member, tag: 'needs-human', tags: ['spark-idea'] }),
  ];
  const review = row(0, 'Awaiting review', { status: 'waiting_review', metadata: { mission_owner: member } });
  f.tasks([review, ...spark]);
  const held = f.pick();
  assert.deepEqual([held.action, held.source, held.review_count, held.open_spark_count, held.pick],
    ['hold_review_full', 'review_gate', 1, 2, null]);
  f.tasks(spark);
  assert.deepEqual([f.pick().action, f.pick().source], ['hold_spark_cap', 'spark_cap']);
  f.tasks([...spark, review, row(3, 'Refresh the directory', { tag: member })]);
  assert.equal(f.pick().source, 'scope_task');
  f.tasks([spark[0], { ...spark[1], tag: 'spark-idea' }]);
  assert.equal(f.pick().source, 'owned_task');
});

test('spending limit uses today’s UTC ledger, honors active holds and leaves existing tasks available', (t) => {
  const f = fixture(t);
  const policy = (fields) => f.write('.atris/state/member-loops.json', { members: { [member]: fields } });
  policy({ dailyCapUsd: 2 });
  const ledger = (estCost) => f.write(`.atris/state/member-loops/${member}.spend.json`, { date: today, estCost });
  ledger(1_999_999);
  assert.equal(f.pick().source, 'mission');
  ledger(2_000_000);
  assert.equal(f.pick().action, 'hold_budget');
  assert.equal(f.pick(new Date('2026-12-03T00:00:00Z')).source, 'mission');
  policy({ budgetHold: { hold: true, until: '2026-12-02T19:00:00Z' } });
  assert.equal(f.pick().source, 'budget_cap');
  assert.equal(f.pick(new Date('2026-12-02T19:00:00Z')).source, 'mission');
  ledger(0);
  policy({ dailyCapUsd: 2, spentTodayUsd: 3, spendDate: today });
  assert.equal(f.pick().action, 'hold_budget');
  f.tasks([row(3, 'Update directory', { tag: member })]);
  assert.equal(f.pick().source, 'scope_task');
});

test('a matching open campaign takes priority over logs and carries its real judge', (t) => {
  const f = fixture(t);
  const brief = `# Redirect checks\nLead: navigator\n## Judge\n\n\`\`\`sh\n${mapCheck}\n\`\`\`\n`;
  f.write('atris/campaigns/cmp-maps/BRIEF.md', brief);
  f.write(`${team}/logs/${today}.md`, 'Next: Repair the closing bracket');
  const first = f.pick();
  assert.equal(first.source, 'spark_campaign');
  assert.equal(first.pick.campaign_id, 'cmp-maps');
  assert.equal(first.pick.verifier, mapCheck);

  const store = createSqliteStore(campaignDbPath(f.root));
  try {
    store.append({ campaign_id: 'cmp-maps', type: 'campaign_started', actor: 'owner',
      data: { title: 'Redirect checks', lead: member, judge: mapCheck, budget: 5, standing: true } });
    store.append({ campaign_id: 'cmp-maps', type: 'judge_ran', actor: 'judge', data: { passed: true } });
    assert.equal(f.pick().source, 'spark_log', 'saved pass wins over the brief, even for a standing campaign');
    store.append({ campaign_id: 'cmp-maps', type: 'judge_ran', actor: 'judge', data: { passed: false } });
    assert.equal(f.pick().source, 'spark_campaign');
    store.append({ campaign_id: 'cmp-maps', type: 'paused', actor: 'owner', data: {} });
    assert.equal(f.pick().source, 'spark_log');
  } finally { store.close(); }

  f.write('atris/campaigns/cmp-links/BRIEF.md', '# Link health\nLead: navigator\n');
  f.write('atris/campaigns/cmp-links/judge.sh', 'test -s index.md\n');
  const script = f.pick().pick;
  assert.equal(script.campaign_id, 'cmp-links');
  assert.match(script.verifier, /^sh .*cmp-links\/judge\.sh/);
});

test('deduplicates member and project log ideas against open, review and recently closed work', (t) => {
  const f = fixture(t);
  f.tasks([
    row(1, 'Fix blank directory labels', { claimed_by: 'other' }),
    row(2, 'Repair duplicate address entries', { status: 'done', done_at: today }),
    row(3, 'Lost route on refresh', { status: 'review', claimed_by: 'other' }),
    row(4, 'Fix truncated map footer', { status: 'archived', updated_at: '2025-01-01' }),
  ]);
  f.write(`${team}/logs/${today}.md`, [
    'Next: FIX blank directory labels.', 'Next step: Repair the duplicate address entries', 'Failure: Lost route on refresh',
    'Next: Fix truncated map footer', `Verifier: ${mapCheck}`,
  ].join('\n'));
  const result = f.pick();
  assert.equal(result.source, 'spark_log');
  assert.equal(result.pick.title, 'Fix truncated map footer');
  assert.equal(result.pick.verifier, mapCheck);
  f.write(`${team}/logs/${today}.md`, 'Next: Fix blank directory labels');
  f.write('atris/logs/2026/2026-12-01.md', `## Navigator\nFailure: Clicking the index opens an empty page\nCheck: ${mapCheck}`);
  f.write('atris/logs/2025/2025-01-01.md', 'Next: Repair a link to an obsolete page');
  const shared = f.pick();
  assert.match(shared.pick.evidence, /atris\/logs\/2026/);
  assert.match(shared.pick.title, /empty page/);
  assert.equal(shared.pick.verifier, mapCheck);
});

test('unrelated projects, old logs and finished entries do not supply ideas', (t) => {
  const f = fixture(t);
  f.write(`${team}/logs/2025-01-01.md`, 'Next: Restore yesterday’s footer');
  f.write('atris/logs/2026/2026-12-02.md', '## Music\nFailure: Playback starts late');
  f.write(`${team}/logs/${today}.md`, '## Completed\n- Fixed failed index lookups');
  assert.equal(f.pick().source, 'mission');
  f.write(`${team}/logs/${today}.md`, '## Next steps\n- Restore the alphabetical index; Check: open the index and confirm the first entry is A');
  const idea = f.pick().pick;
  assert.equal(idea.title, 'Restore the alphabetical index');
  assert.equal(idea.verifier, 'open the index and confirm the first entry is A');
});

test('recorded chat and previous run summaries are not unfinished work', (t) => {
  const f = fixture(t);
  const chat = [
    '## 01:27 · Why is my map broken?',
    '- team: navigator',
    '- ask: Is the map still broken?',
    '- result: **The project is paused. Nothing is broken.**',
    '- status: done',
    '- thread: desk_project_team_navigator',
    '- 02:17 Waited: Missing access. Why: The previous check failed. Proof: atris/runs/example.json',
    '- [ ] result: link failed yesterday',
    '- [ ] Any updates on MAP-42?',
  ];
  f.write(`${team}/logs/${today}.md`, chat.join('\n'));
  assert.equal(f.pick().source, 'mission');
  f.write(`${team}/logs/${today}.md`, [
    '## Open issues', '- Map search drops the last result', 'Check: search by name',
    ...chat, '## 02:20 · Conversation', '- result: Items were missing yesterday.',
  ].join('\n'));
  assert.equal(f.pick().pick.title, 'Map search drops the last result');
  assert.equal(f.pick().pick.verifier, 'search by name');
  f.write(`${team}/logs/${today}.md`, '## 02:22 · Another report\n- Nothing is broken.\n- No missing items.');
  assert.equal(f.pick().source, 'mission');
  f.write(`${team}/logs/${today}.md`, '## 02:23 · Report\n- Map search fails on empty text.');
  assert.equal(f.pick().pick.title, 'Map search fails on empty text.');
  f.write(`${team}/logs/${today}.md`, '## 02:24 · Map search drops the last entry');
  assert.equal(f.pick().pick.title, 'Map search drops the last entry');
});

test('room questions stay in chat while requests about the status button reach wake', (t) => {
  const f = fixture(t);
  f.run(['goal-from-mission', member, '--json']);
  const wake = (messages) => {
    f.write('.obelisk/threads/project/room.json', {
      id: 'room-one', updatedAt: Date.now(), atrisContext: { teamMember: member, linkedTasks: [] },
      messages: messages.map(text => ({ role: 'user', text })),
    });
    return JSON.parse(f.run(['wake', member, '--plan', '--json']));
  };
  const question = wake(['status?', 'Any update?', 'Can you give me an update?']);
  assert.equal(question.checks.has_member_room_evidence, false, question.evidence.member_room.nearest?.title);
  const request = wake(['Fix the status button', 'Any update?']);
  assert.equal(request.evidence.member_room.nearest?.title, 'Fix the status button');
  const mixed = wake(['Status? Then fix the broken search filter']);
  assert.equal(mixed.evidence.member_room.nearest?.title, 'Status? Then fix the broken search filter');
});

test('next-work skips captured chat when run from the CLI', (t) => {
  const f = fixture(t);
  const date = new Date().toISOString().slice(0, 10);
  f.write(`${team}/logs/${date}.md`, [
    'Next: Repair the broken map legend',
    '## 01:27 · Checking in', '- team: navigator', '- ask: status?',
    '- result: **Nothing is broken.**', '- status: done', '- thread: desk_project_team_navigator',
  ].join('\n'));
  const response = JSON.parse(f.run(['next-work', member, '--json']));
  assert.equal(response.pick.title, 'Repair the broken map legend');
  assert.equal(response.pick.source, 'spark_log');
});

test('recent failed operate receipts produce checked ideas and successful or older receipts are skipped', (t) => {
  const f = fixture(t);
  function receipt(date, status, title) {
    f.write(`atris/runs/member-operate-navigator-${date}.json`, {
      member, status, selected_target: title, proof_target: mapCheck,
    });
  }
  receipt(today, 'operated', 'Already fixed');
  receipt(today + 'T01-05-00', 'failed', 'result: Map search was broken');
  receipt(today + 'T01-08-00', 'failed', 'Any updates on MAP-42?');
  receipt('2026-12-01', 'failed', 'Restore the missing map legend');
  receipt('2025-12-01', 'failed', 'Replace retired map symbols');
  const result = f.pick();
  assert.equal(result.source, 'spark_log');
  assert.equal(result.pick.title, 'Restore the missing map legend');
  assert.equal(result.pick.verifier, mapCheck);
});

test('a mission suggests one checkable step and an empty mission leaves no pick', (t) => {
  const f = fixture(t);
  assert.match(f.pick().pick.verifier, /project map/);
  f.write(`${team}/MISSION.md`, `## North Star\nReaders can reach the index.\n## Check\n\`${mapCheck}\`\n`);
  assert.equal(f.pick().pick.verifier, mapCheck);
  f.write(`${team}/MISSION.md`, '# Mission\n');
  assert.equal(f.pick().pick, null);
});

test('marks money, outbound messages, deleting data and releases for human authority', (t) => {
  const f = fixture(t);
  for (const title of ['Wire funds to the vendor', 'Wire $500 to a bank', 'Wire Astra 6.3 into the model registry and deploy', 'Wire Astra 6.3 into the model picker then wire money', 'Pay the hosting invoice', 'Email customers the updated hours', 'Send the update to Alice', 'Wipe archived data', 'Deploy the billing change', 'Release the new app']) {
    f.tasks([row(1, title, { claimed_by: member })]);
    const result = f.pick();
    assert.equal(result.pick.needsPerson, true, title);
    assert.match(result.line, /approval/);
  }
  for (const title of ['Wire Astra 6.3 into Atris computer lanes and rate table', 'Wire GPT-5.4 into the model picker', 'Check links in a local map', 'Repair the payload parser', 'Check the payment form', 'Read the email from customers']) {
    f.tasks([row(1, title, { claimed_by: member })]);
    assert.equal(f.pick().pick.needsPerson, false, title);
  }
});

test('CLI reads a durable claim over a stale projection and keeps the readable line free of commands and IDs', (t) => {
  const f = fixture(t);
  const file = path.join(f.root, 'tasks.db');
  const db = taskDb.open(file, { shortWait: true });
  let id;
  try {
    ({ id } = taskDb.addTask(db, { workspaceRoot: f.root, title: 'MAP-42: Restore index links — after refresh (verify: atris task list)',
      status: 'claimed', claimedBy: member }));
  } finally { db.close(); }
  f.tasks([row(1, 'Stale title', { id, status: 'done' })]);
  const subdir = path.join(f.root, 'src');
  fs.mkdirSync(subdir);
  const json = JSON.parse(f.run(['next-work', member, '--json'], subdir));
  assert.equal(json.pick.task_id, id);
  assert.equal(json.source, 'owned_task');
  assert.match(json.line, /Restore index links/);
  assert.doesNotMatch(json.line, /MAP-42|atris task|verify|—/);
  assert.equal(f.run(['next-work', member]), json.line);
  assert.match(f.run(['--help']), /next-work <member> \[--json\]/);
});

test('goal-from-mission and wake expose terminal status from the ledger or the pinned page', (t) => {
  const f = fixture(t);
  const id = 'mission-2026-12-02-map';
  const goal = { id: 'goal-map', title: 'Check index links', status: 'active', mission_id: id, source: 'mission', experiments: [] };
  f.write(`${team}/goals.json`, { goals: [goal] });
  for (const status of ['complete', 'completed', 'finished', 'failed', 'stopped']) {
    const ledgerOnly = status === 'failed';
    f.write(`${team}/now.md`, `## Check index links\n- id: ${id}\n- status: ${ledgerOnly ? 'running' : status}\n`);
    f.write('.atris/state/missions.jsonl', ledgerOnly ? JSON.stringify({ id, owner: member, status, objective: goal.title }) + '\n' : '');
    for (const args of [['goal-from-mission'], ['wake', '--plan']]) {
      const payload = JSON.parse(f.run([args[0], member, ...args.slice(1), '--json']));
      assert.equal(payload.mission_ended, true, `${args[0]} ${status}`);
      assert.equal(payload.mission_status, status);
      assert.equal(payload.needs_user, true);
      if (args[0] === 'wake') assert.equal(payload.reason, `goal_mission_terminal:${status}`);
      else assert.equal(payload.action, 'needs_user');
    }
  }
  f.write(`${team}/now.md`, `## Check index links\n- id: ${id}\n- status: blocked\n`);
  assert.equal(JSON.parse(f.run(['goal-from-mission', member, '--json'])).mission_ended, undefined);

  f.write(`${team}/goals.json`, { goals: [{ ...goal, experiments: [{ id: 'example', status: 'blocked' }] }] });
  f.write(`${team}/now.md`, `## Check index links\n- id: ${id}\n- status: finished\n`);
  const waiting = JSON.parse(f.run(['wake', member, '--plan', '--json']));
  assert.equal(waiting.reason, 'blocked_experiment');
  assert.equal(waiting.mission_ended, true);
  assert.equal(waiting.mission_status, 'finished');
});

test('campaigns with a lowercase brief and node judge scripts are found', (t) => {
  const f = fixture(t);
  f.write('atris/campaigns/cmp-index/brief.md', '# Index coverage\nLead: navigator\n');
  f.write('atris/campaigns/cmp-index/judge.mjs', 'process.exit(1)\n');
  const mjs = f.pick().pick;
  assert.equal(mjs.source, 'spark_campaign');
  assert.match(mjs.title, /Index coverage/);
  assert.match(mjs.verifier, /^node .*cmp-index\/judge\.mjs/);
  fs.rmSync(path.join(f.root, 'atris/campaigns/cmp-index/judge.mjs'));
  f.write('atris/campaigns/cmp-index/judge.cjs', 'process.exit(1)\n');
  assert.match(f.pick().pick.verifier, /^node .*cmp-index\/judge\.cjs/);
});

test('a campaign with only a judge script is found when it fits the member scope', (t) => {
  const f = fixture(t);
  f.write('atris/campaigns/cmp-broken-links/judge.sh', '#!/bin/sh\n# Repair broken map links\ntest -s map.md\n');
  const idea = f.pick().pick;
  assert.equal(idea.source, 'spark_campaign');
  assert.equal(idea.title, 'Run one check for Repair broken map links');
  assert.match(idea.verifier, /^sh .*cmp-broken-links\/judge\.sh/);
  f.write('atris/campaigns/cmp-music/judge.sh', '#!/bin/sh\n# Tune playback start\nexit 1\n');
  fs.rmSync(path.join(f.root, 'atris/campaigns/cmp-broken-links'), { recursive: true });
  assert.equal(f.pick().source, 'mission');
});

test('mission focus items rotate past recent work before the north star', (t) => {
  const f = fixture(t);
  f.write(`${team}/MISSION.md`, [
    '## North Star', 'Everyone can follow the project map.', '## Focus', '- Read MEMBER.md first',
    '- Add alt text to every map image', '## Jobs', '- Sort the glossary entries alphabetically', '- Leave a short note',
  ].join('\n'));
  assert.equal(f.pick().pick.title, 'Add alt text to every map image');
  f.tasks([row(1, 'Add alt text to every map image', { status: 'done', done_at: today })]);
  const second = f.pick().pick;
  assert.equal(second.source, 'mission');
  assert.equal(second.title, 'Sort the glossary entries alphabetically');
  assert.match(second.verifier, /expected outcome/);
  f.tasks([row(1, 'Add alt text to every map image', { status: 'done', done_at: today }),
    row(2, 'Sort the glossary entries alphabetically', { status: 'done', done_at: today })]);
  assert.match(f.pick().pick.title, /^Check one example against the goal/);
});

test('member proof standard supplies the verifier for a mission idea', (t) => {
  const f = fixture(t);
  f.write(`${team}/MEMBER.md`, `---\nrole: Project mapper\ndescription: Checks links and repairs maps.\n---\n## Proof Standard\nRun \`${mapCheck}\` and read the result.\n`);
  f.write(`${team}/MISSION.md`, '## North Star\nEveryone can follow the project map.\n## Priorities\n- Add alt text to every map image\n');
  const idea = f.pick().pick;
  assert.equal(idea.title, 'Add alt text to every map image');
  assert.equal(idea.verifier, mapCheck);
});
