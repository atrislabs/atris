'use strict';

// Proves the loop reads ROADMAP.md and ADVANCES, without a live runner. ROADMAP
// state is the single source of truth: the loop claims an item with `- [~]` in
// the Open loop items section, and the work gate (hasWork via pickRoadmapSeed)
// and the seed picker both read that state through one shared, section-scoped,
// today's-file extractor, so they can never disagree and the loop can't spin.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const nm = require('../lib/next-moves');
const {
  pickRoadmapSeed, seedInboxFromMove, latestInboxItems, recordDecision,
  moveId, claimRoadmapItem, todayLogFile, readRoadmapOpenItems,
} = nm;
const run = require('../commands/run');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-run-roadmap-'));
}
function writeRoadmap(root, items) {
  fs.writeFileSync(path.join(root, 'ROADMAP.md'), `# R\n\n## Open loop items\n\n${items.join('\n')}\n\n## Other\n\ntext\n`, 'utf8');
}
function clearInbox(root) {
  const { file } = todayLogFile(root);
  fs.writeFileSync(file, '# x\n\n## Inbox\n\n## Notes\n', 'utf8');
}

test('roadmapOpenCount counts open ROADMAP items (raw utility)', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['- [ ] alpha', '- [x] done', '- [ ] beta']);
    fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
    assert.equal(run.roadmapOpenCount(path.join(root, 'atris')), 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the real cwd-bound idle seed lands where the loop gate reads (hasWork flips true)', () => {
  const root = tmp();
  const cwd = process.cwd();
  try {
    writeRoadmap(root, ['- [ ] only item']);
    fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
    process.chdir(root);
    const atrisDir = path.join(process.cwd(), 'atris');
    assert.equal(run.hasInboxOrBacklogWork(atrisDir), false);
    assert.equal(run.hasWork(atrisDir), true, 'a seedable roadmap item is work');
    const pick = pickRoadmapSeed(process.cwd());
    seedInboxFromMove(process.cwd(), { title: pick.title, source: 'roadmap' });
    claimRoadmapItem(process.cwd(), pick.title);
    assert.equal(run.hasInboxOrBacklogWork(atrisDir), true, 'seed must land where the gate reads');
  } finally {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the loop ADVANCES: a claimed item is marked [~] and not re-pulled', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['- [ ] ship the thing', '- [ ] second thing']);
    const p1 = pickRoadmapSeed(root);
    assert.equal(p1.title, 'ship the thing');
    seedInboxFromMove(root, { title: p1.title, source: 'roadmap' });
    claimRoadmapItem(root, p1.title);
    assert.match(fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8'), /- \[~\] ship the thing/);
    clearInbox(root);
    assert.equal(latestInboxItems(root).length, 0);
    const p2 = pickRoadmapSeed(root);
    assert.equal(p2.title, 'second thing', 'must advance via [~], not re-pull');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hasWork stops the loop once every roadmap item is handled (no empty-inbox spin)', () => {
  const root = tmp();
  const cwd = process.cwd();
  try {
    writeRoadmap(root, ['- [ ] only item']);
    fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
    process.chdir(root);
    const atrisDir = path.join(process.cwd(), 'atris');
    assert.equal(run.hasWork(atrisDir), true);
    claimRoadmapItem(process.cwd(), 'only item');
    assert.equal(run.hasWork(atrisDir), false, 'all handled -> the loop breaks deterministically');
  } finally {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a killed roadmap item does not keep the loop awake', () => {
  const root = tmp();
  const cwd = process.cwd();
  try {
    writeRoadmap(root, ['- [ ] kill this']);
    fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
    recordDecision(root, { id: moveId('roadmap', 'kill this'), title: 'kill this', source: 'roadmap' }, 'kill', 's');
    process.chdir(root);
    assert.equal(run.hasWork(path.join(process.cwd(), 'atris')), false, 'killed item is not seedable');
  } finally {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an approved roadmap item is not re-seeded by the idle loop', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['- [ ] approve me', '- [ ] next one']);
    recordDecision(root, { id: moveId('roadmap', 'approve me'), title: 'approve me', source: 'roadmap' }, 'approve', 's');
    assert.equal(pickRoadmapSeed(root).title, 'next one', 'approved item is skipped');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('seedInboxFromMove inserts a $-laden title literally (no replacement injection)', () => {
  const root = tmp();
  try {
    const r = seedInboxFromMove(root, { title: 'cost is $1 and $$ and $& done', source: 'roadmap' });
    assert.match(fs.readFileSync(r.file, 'utf8'), /- \*\*I1:\*\* cost is \$1 and \$\$ and \$& done/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claimRoadmapItem only flips the in-section line; a same-title line elsewhere is untouched', () => {
  const root = tmp();
  try {
    fs.writeFileSync(path.join(root, 'ROADMAP.md'),
      '# R\n\n## Big jobs\n\n- [ ] alpha\n\n## Open loop items\n\n- [ ] alpha\n\n## Other\n\nx\n', 'utf8');
    const p1 = pickRoadmapSeed(root);
    assert.equal(p1.title, 'alpha');
    claimRoadmapItem(root, p1.title);
    const text = fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8');
    // the Big jobs copy stays [ ]; the Open loop items copy is claimed [~]
    assert.match(text, /## Big jobs\n\n- \[ \] alpha/);
    assert.match(text, /## Open loop items\n\n- \[~\] alpha/);
    // and the loop advances (no re-seed of the same item)
    assert.equal(pickRoadmapSeed(root), null, 'the only open-loop item is now claimed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pickRoadmapSeed ignores a PRIOR-day inbox duplicate (no premature stop)', () => {
  const root = tmp();
  const cwd = process.cwd();
  try {
    writeRoadmap(root, ['- [ ] only item']);
    fs.mkdirSync(path.join(root, 'atris', 'logs', '2020'), { recursive: true });
    // an old journal lists it; today's file does not exist (date-independent)
    fs.writeFileSync(path.join(root, 'atris', 'logs', '2020', '2020-01-01.md'),
      '# x\n\n## Inbox\n\n- **I1:** only item\n\n## Notes\n', 'utf8');
    assert.equal(pickRoadmapSeed(root).title, 'only item', 'a prior-day inbox copy must not suppress today');
    process.chdir(root);
    assert.equal(run.hasWork(path.join(process.cwd(), 'atris')), true);
  } finally {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the work gate sees an inbox item under a ### subheading (gate matches the picker boundary)', () => {
  const root = tmp();
  const cwd = process.cwd();
  try {
    fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
    const { file } = todayLogFile(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# x\n\n## Inbox\n\n### sub\n\n- **I1:** item under sub\n\n## Notes\n', 'utf8');
    process.chdir(root);
    assert.equal(run.hasInboxOrBacklogWork(path.join(process.cwd(), 'atris')), true);
  } finally {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('seedInboxFromMove is idempotent by title (no duplicate inbox line)', () => {
  const root = tmp();
  try {
    const r1 = seedInboxFromMove(root, { title: 'do the thing', source: 'roadmap' });
    assert.equal(r1.nextId, 1);
    const r2 = seedInboxFromMove(root, { title: 'DO the thing', source: 'roadmap' });
    assert.equal(r2.alreadyPresent, true, 'a case-variant duplicate is not appended');
    const lines = fs.readFileSync(r1.file, 'utf8').split('\n').filter((l) => /do the thing/i.test(l));
    assert.equal(lines.length, 1, 'exactly one inbox line');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readRoadmapOpenItems keeps items under a ### subheading inside the section', () => {
  const root = tmp();
  try {
    fs.writeFileSync(path.join(root, 'ROADMAP.md'),
      '# R\n\n## Open loop items\n\n- [ ] alpha\n\n### sub\n\n- [ ] beta\n\n## Big jobs\n\n- [ ] not this\n', 'utf8');
    assert.deepEqual(readRoadmapOpenItems(root).map((i) => i.title), ['alpha', 'beta']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a seed into a "## Inbox (raw ideas)" header is still seen by the work gate', () => {
  const root = tmp();
  const cwd = process.cwd();
  try {
    fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
    const { file } = todayLogFile(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# x\n\n## Inbox (raw ideas)\n\n## Notes\n', 'utf8');
    seedInboxFromMove(root, { title: 'seeded item', source: 'roadmap' });
    process.chdir(root);
    assert.equal(run.hasInboxOrBacklogWork(path.join(process.cwd(), 'atris')), true);
  } finally {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('addRoadmapItem creates ROADMAP + section, inserts top-first, dedups, rejects empty', () => {
  const root = tmp();
  try {
    assert.equal(nm.addRoadmapItem(root, 'first task').added, true);
    assert.equal(nm.addRoadmapItem(root, 'second task').added, true);
    // newest at the top, so the loop pulls it next
    assert.deepEqual(readRoadmapOpenItems(root).map((i) => i.title), ['second task', 'first task']);
    assert.equal(pickRoadmapSeed(root).title, 'second task');
    // case-insensitive dedup against open items
    assert.equal(nm.addRoadmapItem(root, 'First Task').added, false);
    // empty text is rejected
    assert.equal(nm.addRoadmapItem(root, '   ').added, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('addRoadmapItem sanitizes a multi-line or pre-marked title into one clean line', () => {
  const root = tmp();
  try {
    assert.equal(nm.addRoadmapItem(root, '  - [ ] paste\nwith newline  ').title, 'paste with newline');
    const text = fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8');
    assert.match(text, /- \[ \] paste with newline/);
    assert.doesNotMatch(text, /- \[ \] - \[ \]/, 'no doubled checkbox');
    // a $-laden title is written literally (no replacement injection)
    nm.addRoadmapItem(root, 'cost $1 and $&');
    assert.match(fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8'), /- \[ \] cost \$1 and \$&/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pickRoadmapSeed returns null when ROADMAP has no open items', () => {
  const root = tmp();
  try {
    fs.writeFileSync(path.join(root, 'ROADMAP.md'), '# R\n\n## Open loop items\n\n- [x] all done\n', 'utf8');
    assert.equal(pickRoadmapSeed(root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pickRoadmapSeed is case-insensitive against the inbox (no case-variant duplicate)', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['- [ ] Ship The Thing', '- [ ] second thing']);
    seedInboxFromMove(root, { title: 'ship the thing', source: 'roadmap' });
    assert.equal(pickRoadmapSeed(root).title, 'second thing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('work gate reads the root supplied, prefers task state and skips review duplicates', () => {
  const root = tmp();
  try {
    const dir = path.join(root, 'atris');
    const state = path.join(root, '.atris', 'state');
    fs.mkdirSync(dir);
    fs.mkdirSync(state, {recursive:true});
    const save = tasks => fs.writeFileSync(path.join(state, 'tasks.projection.json'), JSON.stringify({tasks}));
    writeRoadmap(root, ['- [ ] Check welcome', '- [ ] Try offline']);
    save([{id:'one', title:'Check welcome', status:'claimed'}]);
    assert.equal(run.hasInboxOrBacklogWork(dir), true);
    fs.writeFileSync(path.join(dir, 'TODO.md'), '## Backlog\n\n- **T1:** Stale work [execute]\n');
    save([{id:'one', title:'Check welcome', status:'review'}]);
    assert.equal(run.hasInboxOrBacklogWork(dir), false);
    assert.equal(pickRoadmapSeed(root).title, 'Try offline');
    seedInboxFromMove(root, {title:'Try offline',source:'roadmap'});
    assert.equal(run.hasInboxOrBacklogWork(dir), true);
  } finally { fs.rmSync(root, {recursive:true, force:true}); }
});

test('the validator preserves review records and never grades a worker report alone', () => {
  const review = run.buildRunPrompt('review', {});
  assert.match(review, /Independently run/);
  assert.match(review, /atris task ready/);
  assert.doesNotMatch(review, /Delete the task|atris task accept/);
});

test('a review needs the built task, explicit approval marker, and newer hand-in with proof', t => {
  const claimed = {id:'abc', display_id:'T-1', status:'claimed', current_version:1};
  const built = run.builtTask('built\n[DO_COMPLETE] T-1', [claimed]);
  assert.equal(built, claimed);
  assert.equal(run.builtTask('', [claimed]), null);
  const root = tmp();
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  fs.mkdirSync(path.join(root,'atris/runs'), {recursive:true});
  const command = 'node --test test/example.test.js';
  const ready = {...claimed, status:'review', current_version:2, metadata:{verify:command, latest_agent_proof:'Receipt: atris/runs/check.json'}};
  const startedAt = Date.now();
  const save = patch => fs.writeFileSync(path.join(root,'atris/runs/check.json'), JSON.stringify({
    schema:'atris.task_receipt.v1',absent_work:{probed:true,can_fail:true,exit:1},task_id:'abc',at:new Date().toISOString(),command,result:{passed:true,exit:0}, ...patch
  }));
  const verdict = (output, task = ready) => run.reviewVerdict(output, built, [task], startedAt, root);
  for (const output of ['', 'looks good', '[REVIEW_COMPLETE] another', '[REVIEW_FAILED]\n[REVIEW_COMPLETE] abc']) {
    assert.equal(verdict(output), 'fail');
  }
  const ok = '[REVIEW_COMPLETE] abc';
  assert.equal(verdict(ok), 'fail');
  for (const patch of [{completion_gate:{forced:true}}, {mission:{completion_gate:{forced:true}}}, {absent_work:null}, {absent_work:{probed:false}}, {at:new Date(0).toISOString()}, {task_id:'other'}, {command:'true'}, {result:{passed:false,exit:1}}, {result:{passed:true,exit:0,signal:'SIGTERM'}}, {result:{passed:true,exit:0,error_code:'CONTROL_FAILED'}}]) {
    save(patch);
    assert.equal(verdict(ok), 'fail');
  }
  save({});
  assert.equal(verdict(ok, {...ready, current_version:1}), 'fail');
  assert.equal(verdict(ok, {...ready, metadata:{}}), 'fail');
  assert.equal(verdict(ok, {...ready, id:'other'}), 'fail');
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'atris/runs/check.json')));
  const digest = require('../lib/task-receipt').receiptDigest(receipt);
  const bound = file => ({...ready, metadata:{...ready.metadata, hand_in_receipt:{path:file, digest}}});
  assert.equal(verdict(ok, bound('atris/runs/different.json')), 'fail');
  assert.equal(verdict(ok, bound('atris/runs/check.json')), 'pass');
  assert.equal(verdict(ok), 'pass');
});

test('seeding a journal that ends in a bare Inbox heading preserves the work', () => {
  const root = tmp();
  try {
    const {file} = todayLogFile(root);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, '# Notes\n\n## Inbox');
    seedInboxFromMove(root, {title:'Try the first task', source:'roadmap'});
    assert.equal(run.hasInboxOrBacklogWork(path.join(root, 'atris')), true);
    assert.match(fs.readFileSync(file, 'utf8'), /Try the first task/);
  } finally { fs.rmSync(root, {recursive:true, force:true}); }
});

test('verified work must still match the tested commit and checkout before it can land', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const git = (...args) => require('node:child_process').execFileSync('git', args, {cwd: root, encoding:'utf8'}).trim();
  git('init','-q');
  const commit = () => {
    git('add','result.js');
    git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture');
  };
  fs.writeFileSync(path.join(root, 'result.js'), 'module.exports = 42;');
  commit();
  const before = {id:'abc', status:'claimed', current_version:1};
  const command = 'node --check result.js';
  const start = Date.now();
  const out = require('../lib/task-receipt').writeTaskReceipt({taskId:'abc', root, command, checkCanFail:true});
  assert.equal(out.passed,true);
  const ready = {...before, status:'review', current_version:2, metadata:{
    verify:command, work_commit:git('rev-parse','HEAD'), latest_agent_proof:'Receipt: '+out.receiptPath,
  }};
  const verdict = () => run.reviewVerdict('[REVIEW_COMPLETE] abc', before, [ready], start, root);
  assert.equal(verdict(), 'pass');
  fs.writeFileSync(path.join(root, 'result.js'), 'module.exports = ;');
  assert.equal(verdict(), 'fail', 'uncommitted edits invalidate the review');
  commit();
  assert.equal(verdict(), 'fail', 'a newer commit must get its own review');
});

test('an old TODO cannot keep a roadmap workspace busy without tasks or inbox work', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'atris');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'TODO.md'), '## Backlog\n\n- **T1:** Stale work [execute]\n');
  assert.equal(run.hasInboxOrBacklogWork(dir), true, 'legacy project with only TODO');
  writeRoadmap(root, ['- [ ] Fix receipts']);
  assert.equal(run.hasInboxOrBacklogWork(dir), false);
  assert.equal(run.hasWork(dir), true);
  assert.equal(pickRoadmapSeed(root).title, 'Fix receipts');
  claimRoadmapItem(root, 'Fix receipts');
  assert.equal(run.hasWork(dir), false, 'no empty spin on a stale TODO');
});

test('the loop follows the live task list through a claim and review with stale files', t => {
  const { root, db } = require('./helpers/feed-project').project(t);
  const store = require('../lib/task-db');
  const state = path.join(root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  const save = tasks => fs.writeFileSync(path.join(state, 'tasks.projection.json'), JSON.stringify({ tasks }));
  const dir = path.join(root, 'atris');
  writeRoadmap(root, ['- [ ] Check welcome', '- [ ] Try offline']);
  const task = store.addTask(db, { workspaceRoot: root, title: 'Check welcome',
    status: 'claimed', claimedBy: 'scout' });
  save([]);
  assert.equal(run.hasInboxOrBacklogWork(dir), true);
  const skipped = require('../commands/loop-front').createNextLoopTask([], root, { print: false });
  assert.equal(skipped.reason, 'active_task');
  assert.equal(skipped.move.task_id, task.id);
  save([task]);
  store.readyTask(db, { id: task.id, actor: 'scout', proof: 'Compared the welcome page against the checklist.' });
  assert.equal(run.hasInboxOrBacklogWork(dir), false);
  assert.equal(pickRoadmapSeed(root).title, 'Try offline');
  assert.equal(nm.nextMoves(root, 1)[0].title, 'Try offline');
});

test('the build and review read live scoped task versions even if the saved board disagrees', t => {
  const { root, db } = require('./helpers/feed-project').project(t);
  const store = require('../lib/task-db');
  const task = store.addTask(db, { workspaceRoot: root, title: 'Check order totals',
    status: 'claimed', claimedBy: 'scout' });
  const other = store.addTask(db, { workspaceRoot: path.join(root, 'other'), title: 'Other business',
    status: 'claimed', claimedBy: 'scout' });
  const state = path.join(root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  const save = tasks => fs.writeFileSync(path.join(state, 'tasks.projection.json'), JSON.stringify({ tasks }));
  save([{ ...task, status: 'review', current_version: 500 }, other]);
  const built = ref => run.builtTask('[DO_COMPLETE] ' + ref, undefined, root);
  assert.equal(built(other.id), null);
  const before = built(task.id);
  assert.ok(before?.current_version > 0 && before.current_version < 500);
  assert.equal(built(before.display_id).id, task.id);
  assert.equal(run.liveReviewTask(root, task.id).status, 'claimed');
  save([before]);
  store.readyTask(db, { id: task.id, actor: 'scout', proof: 'Compared the totals with the order list.' });
  assert.equal(built(task.id), null);
  const after = run.liveReviewTask(root, task.id);
  assert.equal(after.status, 'review');
  assert.ok(after.current_version > before.current_version);
  assert.equal(run.reviewVerdict('[REVIEW_COMPLETE] ' + task.id, before, [after], 0, root), 'fail',
    'a real change of state still requires a receipt');
  const env = { ...process.env, ATRIS_TASKS_DB: path.join(root, 'missing.db') };
  assert.equal(run.liveReviewTask(root, task.id, env), null, 'no borrowing a saved claim when offline');
});

test('create-next waits for today’s inbox before taking a different roadmap item', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeRoadmap(root, ['- [ ] Later work']);
  seedInboxFromMove(root, { title: 'Process a return' });
  const skipped = require('../commands/loop-front').createNextLoopTask([], root, { print: false });
  assert.equal(skipped.reason, 'inbox_pending');
  assert.equal(skipped.move.title, 'Process a return');
  assert.deepEqual(readRoadmapOpenItems(root).map(row => row.title), ['Later work']);
});

test('an idle local run and a direct delegation share one choice', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'atris');
  fs.mkdirSync(dir);
  writeRoadmap(root, ['- [ ] First goal', '- [ ] Second goal']);
  const take = () => require('../commands/loop-front').createNextLoopTask([], root, { print: false });
  const lock = nm.acquireLoopSelection(root);
  try {
    assert.equal(run.seedIdleRoadmap(dir).busy, true);
    assert.equal(take().reason, 'selection_in_progress');
    assert.deepEqual(nm.todayInboxItems(root), []);
  } finally { lock.release(); }
  assert.equal(run.seedIdleRoadmap(dir).claimed, true);
  assert.equal(take().reason, 'inbox_pending');
  assert.deepEqual(run.seedIdleRoadmap(dir), {});
  assert.deepEqual(nm.todayInboxItems(root).map(row => row.title), ['First goal']);
  assert.deepEqual(readRoadmapOpenItems(root).map(row => row.title), ['Second goal']);
});

for (const problem of ['saved tasks', 'live tasks', 'journal', 'linked journal', 'linked decisions', 'damaged decisions']) {
  test('idle selection pauses on unreadable inputs: ' + problem, t => {
    const root = tmp();
    // Its own task store: another test file creating the shared one at the same
    // moment makes it half built, and this then reads as tasks_unavailable.
    const old = process.env.ATRIS_TASKS_DB;
    process.env.ATRIS_TASKS_DB = path.join(root, 'tasks.db');
    t.after(() => {
      if (old == null) delete process.env.ATRIS_TASKS_DB;
      else process.env.ATRIS_TASKS_DB = old;
      fs.rmSync(root, { recursive: true, force: true });
    });
    const dir = path.join(root, 'atris');
    const state = path.join(root, '.atris', 'state');
    const { file } = todayLogFile(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    writeRoadmap(root, ['- [ ] Check orders']);
    const other = path.join(root, 'other.md');
    fs.writeFileSync(other, 'Keep these notes');
    const broken = path.join(state, 'tasks.projection.json');
    if (problem === 'saved tasks') fs.writeFileSync(broken, '{"tasks":');
    if (problem === 'live tasks') t.mock.method(require('../lib/feed-core')._internal, 'openReadOnly', () => {
      throw Error('private database details');
    });
    if (problem === 'journal') fs.mkdirSync(file);
    if (problem === 'linked journal') fs.symlinkSync(other, file);
    const history = path.join(state, 'moves.decisions.jsonl');
    if (problem === 'linked decisions') fs.symlinkSync(other, history);
    if (problem === 'damaged decisions') fs.writeFileSync(history, '{');
    const reason = problem.includes('decisions') ? 'decisions_unavailable' : problem.includes('journal') ? 'inbox_unavailable' : 'tasks_unavailable';
    const take = () => require('../commands/loop-front').createNextLoopTask([], root, { print: false });
    assert.equal(take().reason, reason);
    assert.equal(run.seedIdleRoadmap(dir).reason, reason);
    assert.equal(pickRoadmapSeed(root), null);
    assert.equal(run.hasWork(dir), false);
    assert.equal(fs.readFileSync(other, 'utf8'), 'Keep these notes');
    assert.deepEqual(readRoadmapOpenItems(root).map(row => row.title), ['Check orders']);
    if (problem === 'live tasks') t.mock.restoreAll();
    if (problem === 'saved tasks') fs.unlinkSync(broken);
    if (problem === 'journal') fs.rmdirSync(file);
    if (problem === 'linked journal') fs.unlinkSync(file);
    if (problem.includes('decisions')) fs.unlinkSync(history);
    assert.equal(run.seedIdleRoadmap(dir).claimed, true);
  });
}

test('a partial task database cannot authorize roadmap work through an empty saved list', t => {
  const root = tmp();
  const old = process.env.ATRIS_TASKS_DB;
  t.after(() => {
    if (old == null) delete process.env.ATRIS_TASKS_DB;
    else process.env.ATRIS_TASKS_DB = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = process.env.ATRIS_TASKS_DB = path.join(root, 'tasks.db');
  const state = path.join(root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'tasks.projection.json'), '{"tasks":[]}');
  writeRoadmap(root, ['- [ ] Check orders']);
  assert.equal(pickRoadmapSeed(root).title, 'Check orders');
  const db = new (require('node:sqlite').DatabaseSync)(file);
  db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT)');
  db.close();
  const before = fs.readFileSync(file);
  assert.equal(pickRoadmapSeed(root), null);
  assert.equal(run.seedIdleRoadmap(path.join(root, 'atris')).reason, 'tasks_unavailable');
  assert.equal(require('../commands/loop-front').createNextLoopTask([], root, { print: false }).reason, 'tasks_unavailable');
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(require('../lib/element-inspect').stateSnapshot(root).counts, null);
});

test('a missing task store with SQLite side files or a dangling link stays unavailable', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'missing.db');
  const env = { ATRIS_TASKS_DB: file };
  const read = () => nm.workspaceTaskList(root, env).source;
  assert.equal(read(), 'empty');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    fs.writeFileSync(file + suffix, 'incomplete');
    assert.equal(read(), 'unreadable');
    assert.equal(fs.existsSync(file), false);
    fs.unlinkSync(file + suffix);
  }
  fs.symlinkSync(file + '.old', file);
  assert.equal(read(), 'unreadable');
  assert.equal(fs.existsSync(file + '.old'), false);
});

for (const problem of ['symlink', 'hard link', 'invalid text', 'missing row', 'missing status', 'missing title', 'unknown status']) {
  test('automatic and suggested work pause on a damaged saved task list: ' + problem, t => {
    const root = tmp();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const state = path.join(root, '.atris', 'state');
    const dir = path.join(root, 'atris');
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(dir);
    writeRoadmap(root, ['- [ ] Check orders']);
    const file = path.join(state, 'tasks.projection.json');
    const other = path.join(root, 'other.json');
    fs.writeFileSync(other, '{"tasks":[]}');
    if (problem === 'symlink') fs.symlinkSync(other, file);
    if (problem === 'hard link') fs.linkSync(other, file);
    if (problem === 'invalid text') fs.writeFileSync(file, Buffer.from('{"tasks":[{"title":"Check ordÿrs","status":"review"}]}', 'latin1'));
    if (problem === 'missing row') fs.writeFileSync(file, '{"tasks":[null]}');
    if (problem === 'missing status') fs.writeFileSync(file, '{"tasks":[{"title":"Check orders"}]}');
    if (problem === 'missing title') fs.writeFileSync(file, '{"tasks":[{"status":"review"}]}');
    if (problem === 'unknown status') {
      fs.writeFileSync(file, '{"tasks":[{"title":"Check orders","status":"reveiw"},{"title":"Keep this","status":"review"}]}');
      assert.deepEqual(nm.readHandledTaskTitles(root), ['Keep this']);
    }
    assert.equal(nm.workspaceTaskList(root).source, 'unreadable');
    assert.deepEqual(nm.nextMoves(root), []);
    assert.equal(run.seedIdleRoadmap(dir).reason, 'tasks_unavailable');
    assert.equal(pickRoadmapSeed(root), null);
    assert.equal(fs.existsSync(todayLogFile(root).file), false);
    assert.equal(fs.readFileSync(other, 'utf8'), '{"tasks":[]}');
    fs.unlinkSync(file);
    fs.writeFileSync(file, '{"tasks":[]}');
    assert.equal(run.seedIdleRoadmap(dir).claimed, true);
  });
}
