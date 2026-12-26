'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { taskReviewVerificationFocus } = require('../commands/task/review-evidence/review-evidence');

const longFiles = Array.from({ length: 10 }, (_, index) => `test/long-${index}.test.js`).join(' ');
const longCommand = `node --check ${longFiles}`;
assert.ok(longCommand.length > 180);

const cases = [
  [
    'comma proof commands',
    'Installed Atris review-chat command extraction changed. Verification passed: node --check commands/task.js, verified node --check test/commands.test.js 295/295, scoped git status --porcelain -- commands/task.js test/commands.test.js clean, live ATRIS_SKIP_UPDATE_CHECK=1 atris task status --json returned ok',
    [
      'node --check commands/task.js',
      'node --check test/commands.test.js',
      'git status --porcelain -- commands/task.js test/commands.test.js',
      'ATRIS_SKIP_UPDATE_CHECK=1 atris task status --json',
    ],
  ],
  [
    'narrated cli proof commands',
    'Validation passed: node /Users/owner/arena/atris-cli/bin/atris.js business check printed Ready: yes; node /Users/owner/arena/atris-cli/bin/atris.js business share --write wrote atris/reports/share.md; node /Users/owner/arena/atris-cli/bin/atris.js app list reported agentgrads-match-room runtime=local',
    [
      'node /Users/owner/arena/atris-cli/bin/atris.js business check',
      'node /Users/owner/arena/atris-cli/bin/atris.js business share --write',
      'node /Users/owner/arena/atris-cli/bin/atris.js app list',
    ],
  ],
  [
    'path then passed proof commands',
    'Inspected commands/workflow.js, bin/atris.js, and atris/MAP.md. Passed: node --check commands/workflow.js; node --check test/apps.test.js (11/11); git status --porcelain -- commands/workflow.js bin/atris.js atris/MAP.md clean',
    [
      'node --check commands/workflow.js',
      'node --check test/apps.test.js',
      'git status --porcelain -- commands/workflow.js bin/atris.js atris/MAP.md',
    ],
  ],
  [
    'chained proof commands',
    'Verified node --check commands/task.js && node --check lib/task-db.js; node --check test/auto-accept-certified.test.js 6/6; typecheck passed; installed Atris review-chat command extraction changed; installed atris temp review-chat smoke confirmed specificity; installed atris smoke confirmed review-chat specificity',
    [
      'node --check commands/task.js',
      'node --check lib/task-db.js',
      'node --check test/auto-accept-certified.test.js',
    ],
  ],
  [
    'fenced proof commands',
    '```bash\nnode --check commands/task.js\nnode --check test/json-output.test.js passed\n```',
    [
      'node --check commands/task.js',
      'node --check test/json-output.test.js',
    ],
  ],
  [
    'trim status details',
    'Full `node --check test/commands.test.js` passed: 299 tests, 0 failures.',
    [
      'node --check test/commands.test.js',
    ],
  ],
  [
    'trim status punctuation',
    'node --check test/commands.test.js passed.',
    [
      'node --check test/commands.test.js',
    ],
  ],
  [
    'reject prose pseudo command',
    'validation passed: node command tests passed; run_id=123456789',
    [],
  ],
  [
    'reject npm prose pseudo command',
    'validation passed: npm command tests passed; run_id=123456789',
    [],
  ],
  [
    'reject plural prose pseudo commands',
    'validation passed: typechecks passed, git checks passed; run_id=123456789',
    [],
  ],
  [
    'semicolon prose segment',
    'Receipt saved at atris/runs/proof.json. node --check commands/task.js; focused three-test command; git status --porcelain -- commands/task.js test/commands.test.js',
    [
      'node --check commands/task.js',
      'git status --porcelain -- commands/task.js test/commands.test.js',
    ],
  ],
  [
    'then joined commands',
    'node --check commands/task.js then node --check test/commands.test.js passed',
    [
      'node --check commands/task.js',
      'node --check test/commands.test.js',
    ],
  ],
  [
    'preserve pipeline command',
    'curl -fsS http://127.0.0.1:8000/api/health | rg ok passed',
    [
      'curl -fsS http://127.0.0.1:8000/api/health | rg ok',
    ],
  ],
  [
    'trim parenthesized status',
    'node --check test/commands.test.js (passed)',
    [
      'node --check test/commands.test.js',
    ],
  ],
  [
    'trim exit status annotation',
    'node --check test/commands.test.js passed (exit 0)',
    [
      'node --check test/commands.test.js',
    ],
  ],
  [
    'trim status sentence',
    'validation passed: node --check commands/task.js passed. Output clean.',
    [
      'node --check commands/task.js',
    ],
  ],
  [
    'trim pass count suffix',
    'full node --check test/commands.test.js passed 299/299',
    [
      'node --check test/commands.test.js',
    ],
  ],
  [
    'trim pass count explanation',
    "node --check test/mission-status.test.js passed 51/51, including the new regression 'mission tick keeps task-backed always-on caller-session missions runnable without verifier'. Live proof: atris mission tick mission-abc.",
    [
      'node --check test/mission-status.test.js',
    ],
  ],
  [
    'trim changed files tail',
    'node --check test/mission-status.test.js passed 46/46. Changed files: lib/mission-room.js adds business-move naming.',
    [
      'node --check test/mission-status.test.js',
    ],
  ],
  [
    'trim passed with tail',
    'node scripts/verify-mission-room.js passed with member=mission-lead. node --check test/mission-status.test.js passed.',
    [
      'node scripts/verify-mission-room.js',
      'node --check test/mission-status.test.js',
    ],
  ],
  [
    'ignore example command subject',
    'Product proof: review packets no longer ask humans to rerun result text like node scripts/verify-mission-room.js passed with member=mission-lead. Checks: node -c commands/task.js; git status --porcelain.',
    [
      'node -c commands/task.js',
      'git status --porcelain',
    ],
  ],
  [
    'trim comma result prose',
    'Receipt saved at atris/runs/proof.json. node --check commands/mission.js passed, live run proved stderr_empty=true. Checks: git status --porcelain.',
    [
      'node --check commands/mission.js',
      'git status --porcelain',
    ],
  ],
  [
    'split focused suite verifier',
    'node scripts/verify-mission-room.js. Focused suite also passed separately: node --check test/mission-status.test.js.',
    [
      'node scripts/verify-mission-room.js',
      'node --check test/mission-status.test.js',
    ],
  ],
  [
    'trim comma prose command list',
    'Verified commands/task.js with node -c commands/task.js passed, command suite, clean dry-run, brain compile.',
    [
      'node -c commands/task.js',
    ],
  ],
  [
    'ignore described command subject',
    'Receipt saved at atris/runs/proof.json. Product proof: parser extracts only node --check test/mission-status.test.js. Checks: node -c commands/task.js; git status --porcelain.',
    [
      'node -c commands/task.js',
      'git status --porcelain',
    ],
  ],
  [
    'quoted product command example',
    "Product proof: live Mission Report plain text now ends with 'Next: atris mission run mission-2026-06-30-work-overnight-and-see-where-1858e505' instead of 'Next: next move: run ...'. JSON still keeps operator_next raw for machines. Checks: node -c commands/mission.js; node --check test/mission-status.test.js --test-name-pattern 'mission report' (60 pass); git status --porcelain.",
    [
      'node -c commands/mission.js',
      "node --check test/mission-status.test.js --test-name-pattern 'mission report'",
      'git status --porcelain',
    ],
  ],
  [
    'trim human gate tail',
    'Receipt saved at atris/runs/proof.json. node --check test/commands.test.js. Reward remains 0; no human accept or XP.',
    [
      'node --check test/commands.test.js',
    ],
  ],
  [
    'reject human accept proof prose',
    'node --check commands/task.js passed. Do not run atris task accept OBL-1; no human accept or XP.',
    [
      'node --check commands/task.js',
    ],
  ],
  [
    'preserve long verifier command',
    `${longCommand} passed`,
    [
      longCommand,
    ],
  ],
  [
    'json named verifier file',
    '`node --check test/json-output.test.js` passed',
    [
      'node --check test/json-output.test.js',
    ],
  ],
];

for (const [name, proof, commands] of cases) {
  test(`review proof command parsing: ${name}`, () => {
    const focus = taskReviewVerificationFocus({ review: { proof } });
    assert.deepEqual(focus.commands_to_verify, commands);
  });
}

test('task show keeps prior evidence in history only after reopening and claiming again', t => {
  const { db, env, root } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { id } = tasks.addTask(db, { title: 'Check orders', status: 'claimed', claimedBy: 'scout', workspaceRoot: root });
  function show() {
    return JSON.parse(require('node:child_process').execFileSync(process.execPath, [
      require.resolve('../bin/atris.js'), 'task', 'show', id, '--json',
    ], { cwd: root, env, timeout: 15000, encoding: 'utf8' }));
  }
  const accept = proof => assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof }).updated);
  accept('Monday receipt');
  assert.equal(show().review.proof, 'Monday receipt');
  assert.ok(tasks.reopenTask(db, { id, actor: 'owner', reason: 'Count again' }).reopened);
  assert.ok(!show().review?.proof);
  assert.ok(tasks.claimTask(db, { id, claimedBy: 'writer' }).claimed);
  const claimed = show();
  assert.ok(!claimed.review?.proof);
  assert.ok(claimed.events.some(e => e.payload?.proof === 'Monday receipt'));
  accept('Tuesday receipt');
  assert.equal(show().review.proof, 'Tuesday receipt');
});

test('a new review cannot borrow an old proof message or verifier from before a reset', () => {
  const { taskReviewEventProof } = require('../commands/task/review-evidence/review-evidence');
  for (const event_type of ['claimed','claim_released','claim_expired','reopened','revision_requested']) {
    const task = { events: [{ event_type: 'reviewed', payload: { proof: 'Monday receipt' }, version: 1 },
      { event_type, version: 2 }], messages: [{ content: 'Verified on Monday' }] };
    assert.equal(taskReviewEventProof(task), null);
    task.events.unshift({ event_type: 'message', version: 3, payload: { content: 'Verified on Tuesday' } });
    assert.equal(taskReviewEventProof(task), 'Verified on Tuesday');
  }
});

test('revised work cannot publish the previous result under the new proof', t => {
  const { db, root } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { id } = tasks.addTask(db, { title: 'Count orders', status: 'claimed', claimedBy: 'scout', workspaceRoot: root });
  const first = { result: 'Monday sold out', reason: 'Monday rush', landing: {
    happened: 'Monday deliveries', checked: 'Monday receipts', tested: 'Monday checks', decision: 'Approve Monday',
  } };
  const ready = data => tasks.readyTask(db, { id, actor: 'scout', ...data });
  assert.ok(ready({ ...first, proof: 'Monday totals' }).ready);
  const revision = tasks.reviseTask(db, { id, actor: 'owner', note: 'Check Tuesday' });
  assert.equal(revision.episode.review_landing.happened, first.landing.happened);
  assert.ok(ready({ proof: 'Tuesday totals' }).ready);
  const events = tasks.listTaskEvents(db, { taskId: id });
  assert.equal(events.find(e => e.event_type === 'proof_ready').payload.result, first.result);
  assert.doesNotMatch(JSON.stringify(events.at(-1).payload), /Monday/);
  assert.doesNotMatch(JSON.stringify(tasks.getTask(db, id).metadata), /Monday/);
});

test('a builder cannot certify a revision by submitting twice after an earlier independent pass', t => {
  const { db, root } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { id } = tasks.addTask(db, { title: 'Check orders', status: 'claimed', claimedBy: 'scout', workspaceRoot: root });
  function pass(actor) {
    const out = tasks.readyTask(db, { id, actor, proof: 'Checked orders with node --test.' });
    assert.ok(out.ready, out.reason);
    return tasks.getTask(db, id).metadata;
  }
  pass('scout');
  assert.equal(pass('validator').agent_certified, true);
  assert.ok(tasks.reviseTask(db, { id, actor: 'owner', note: 'Also count returns' }).revised);
  pass('scout');
  const repeated = pass('scout');
  assert.ok(!repeated.agent_certified);
  assert.ok(!repeated.independent_review_by);
  assert.deepEqual(repeated.agent_review_actors, ['scout']);
  assert.equal(pass('validator').agent_certified, true);
});

test('a negative review never certifies work and can withdraw a previous pass', t => {
  const { db, root } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { id } = tasks.addTask(db, { title: 'Check returns', status: 'claimed', claimedBy: 'scout', workspaceRoot: root });
  assert.ok(tasks.readyTask(db, { id, actor: 'scout', proof: 'Checked orders with node --test.' }).ready);
  function grade(actor, reward) {
    const out = tasks.reviewTask(db, { id, actor, reward });
    assert.ok(out.reviewed);
    assert.equal(out.event.payload.reward, reward);
    return tasks.getTask(db, id).metadata;
  }
  const first = grade('validator', -1);
  assert.equal(first.agent_review_pass_count, 1);
  assert.ok(!first.agent_certified);
  assert.equal(grade('validator', 0).agent_certified, true);
  assert.equal(grade('observer', -1).independent_review_by, 'validator');
  const withdrawn = grade(' Validator ', -1);
  assert.ok(!withdrawn.agent_certified);
  assert.ok(!withdrawn.independent_review_by);
  assert.deepEqual(withdrawn.agent_review_actors, ['scout']);
  assert.equal(withdrawn.agent_review_pass_count, 1);
  assert.equal(grade('observer', 0).independent_review_by, 'observer');
});

test('task review refuses a mistyped or missing explicit score before storing a pass', t => {
  const { db, env, root } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { id } = tasks.addTask(db, { title: 'Check returns', status: 'claimed', claimedBy: 'scout', workspaceRoot: root });
  assert.ok(tasks.readyTask(db, { id, actor: 'scout', proof: 'Checked returns with node --test.' }).ready);
  const before = tasks.listTaskEvents(db, { taskId: id });
  for (const args of [['oops'], [], ['']]) {
    const result = require('node:child_process').spawnSync(process.execPath, [
      require.resolve('../bin/atris.js'), 'task', 'review', id, '--as', 'validator', '--reward', ...args,
    ], { cwd: root, env, timeout: 15000, encoding: 'utf8' });
    assert.notEqual(result.status, 0, JSON.stringify(args));
    assert.match(result.stderr + result.stdout, /score must be a number/);
  }
  assert.equal(tasks.reviewTask(db, { id, actor: 'validator', reward: NaN }).reason, 'invalid_reward');
  assert.deepEqual(tasks.listTaskEvents(db, { taskId: id }), before);
  assert.equal(tasks.getTask(db, id).metadata.agent_review_pass_count, 1);
});

test('a clock correction cannot push a revision out of the task card or the CLI history', t => {
  const { root, db, env } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { id } = tasks.addTask(db, { workspaceRoot: root, title: 'Check totals', status: 'claimed', claimedBy: 'scout' });
  assert.ok(tasks.readyTask(db, { id, actor: 'scout', proof: 'Original receipt' }).ready);
  assert.ok(tasks.readyTask(db, { id, actor: 'validator', proof: 'Original review' }).ready);
  db.prepare('UPDATE task_events SET created_at = created_at + 60000 WHERE task_id = ?').run(id);
  assert.ok(tasks.reviseTask(db, { id, actor: 'owner', note: 'Include returns' }).revised);
  const compact = tasks.taskProjection(db, { workspaceRoot: root, eventLimit: 1 }).tasks.find(row => row.id === id);
  assert.deepEqual(compact.events.map(e => e.event_type), ['revision_requested']);
  const shown = JSON.parse(require('node:child_process').execFileSync(process.execPath, [
    require.resolve('../bin/atris.js'), 'task', 'show', id, '--json',
  ], { cwd: root, env, timeout: 15000, encoding: 'utf8' }));
  assert.equal(shown.latest_event_type, 'revision_requested');
  assert.equal(shown.current_version, Math.max(...shown.events.map(e => e.version)));
  assert.equal(shown.events.at(-1).version, shown.current_version);
  assert.equal(shown.review.agent_certified, false);
  assert.equal(shown.review.human_revision_note, 'Include returns');
});

test('task show derives its review from the full task history even after the compact window fills', t => {
  const { root, db, env } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { id } = tasks.addTask(db, { workspaceRoot: root, title: 'Compare orders', status: 'claimed', claimedBy: 'scout' });
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 2, proof: 'Checked every order' }).updated);
  for (let i = 0; i < 12; i++) tasks.appendTaskEvent(db, {
    taskId: id, workspaceRoot: root, eventType: 'note', actor: 'owner', payload: { content: 'Update ' + i },
  });
  const shown = JSON.parse(require('node:child_process').execFileSync(process.execPath, [
    require.resolve('../bin/atris.js'), 'task', 'show', id, '--json',
  ], { cwd: root, env, timeout: 15000, encoding: 'utf8' }));
  assert.ok(shown.events.some(e => e.payload?.proof === 'Checked every order'));
  assert.equal(shown.review.proof, 'Checked every order');
  assert.equal(shown.review.reward, 2);
});
