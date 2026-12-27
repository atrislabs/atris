'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { collectShippedBrief, renderShippedBrief } = require('../lib/shipped-brief');
const { stateSnapshot, renderHtml } = require('../lib/element-inspect');
const { suggestionCommand } = require('../commands/orb');
const cli = path.resolve(__dirname, '../bin/atris.js');
function run(root, args) { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function command(root, ...args) { return spawnSync(process.execPath, [cli, 'element', ...args], { cwd: root, encoding: 'utf8', timeout: 20000, env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1' } }); }
test('brief cleans private identifiers and shows held items', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipped-'));
  try {
    fs.mkdirSync(path.join(root, '.atris/state'), { recursive: true });
    fs.writeFileSync(path.join(root, '.atris/state/tasks.projection.json'), JSON.stringify({ tasks: [{ status: 'review', title: 'WEB-123 review access', updated_at: new Date().toISOString() }] }));
    const brief = collectShippedBrief(root, { gitLog: [{ sha: 'a'.repeat(40), when: new Date().toISOString(), title: 'CLI-456 update abcdef123 — token=secretvalue' }] });
    const text = renderShippedBrief(brief);
    assert.doesNotMatch(text, /CLI-456|WEB-123|abcdef123|—|secretvalue/);
    assert.match(text, /redacted/); assert.equal(brief.held.length, 1);
    assert.match(renderHtml(), /Recent local activity/); assert.match(renderHtml(), /\/api\/undo/);
    assert.ok(stateSnapshot(root).shipped); assert.equal(suggestionCommand({ kind: 'shipped' }, 1), 'atris element shipped');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('cli reports and safely reverts a real change', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipped-git-'));
  try {
    run(root, ['init']); run(root, ['config', 'user.email', 'test@example.com']); run(root, ['config', 'user.name', 'test']);
    fs.mkdirSync(path.join(root, 'atris')); fs.writeFileSync(path.join(root, 'atris', 'atris.md'), 'fixture');
    fs.writeFileSync(path.join(root, 'file'), 'before\n'); run(root, ['add', 'file', 'atris/atris.md']); run(root, ['commit', '-m', 'start']);
    fs.writeFileSync(path.join(root, 'file'), 'after\n'); run(root, ['commit', '-am', 'improve the file']);
    let result = command(root, 'shipped'); assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /improve the file/);
    result = command(root, 'shipped', '--json'); assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).landed[0].title, 'improve the file');
    result = command(root, 'shipped', '--check-receipts', '--json');
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stdout).receipt_check, { items: [], matched: 0 });
    assert.equal(command(root, 'shipped', '--check-receipts=false').status, 1);
    result = command(root, 'undo', '1', '--dry-run', '--json'); assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).dry_run, true);
    fs.writeFileSync(path.join(root, 'file'), 'dirty\n'); result = command(root, 'undo', '1'); assert.equal(result.status, 1); assert.match(result.stderr, /uncommitted changes/);
    fs.writeFileSync(path.join(root, 'file'), 'after\n'); result = command(root, 'undo', '1'); assert.equal(result.status, 0, result.stderr); assert.equal(fs.readFileSync(path.join(root, 'file'), 'utf8'), 'before\n'); assert.match(run(root, ['log', '-1', '--format=%s']), /^Revert /);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('local activity names its sources and holds unapproved or unmerged tasks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const task = { status: 'done', done_at: now - 1000 };
  fs.mkdirSync(path.join(root, '.atris/state'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/state/tasks.projection.json'), JSON.stringify({ tasks: [
    { ...task, title: 'Complete', metadata: { approval_status: 'accepted', pull_request: { state: 'merged' } } },
    { ...task, title: 'Revise', metadata: { approval_status: 'revise' } },
    { ...task, title: 'Unmerged', metadata: { pull_request: { state: 'closed' } } },
    { ...task, title: 'Old', done_at: now - 90000000, updated_at: now },
    { ...task, title: 'Future', done_at: now + 1 },
  ] }));
  const brief = collectShippedBrief(root, { now, gitLog: [{ title: 'Local edit', when: new Date(now).toISOString() }] });
  assert.deepEqual(brief.landed.map(row => row.title), ['Local edit', 'Complete']);
  assert.deepEqual(brief.held.map(row => row.reason), ['approval outstanding', 'merge unconfirmed']);
  const text = renderShippedBrief(brief);
  assert.match(text, /Commit · Local edit/);
  assert.match(text, /Task · Complete/);
  assert.doesNotMatch(text, /on their own|changes landed|undo any change/i);
});

test('the local activity window follows merge times even when reports arrive late', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipped-window-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.parse('2026-01-07T04:00:00Z');
  const hour = 3600000;
  const iso = age => new Date(now - age * hour).toISOString();
  const merged = (title, age, recorded) => ({
    title, status: 'done', done_at: now - recorded * hour, updated_at: iso(recorded),
    metadata: { approval_status: 'accepted', pull_request: { state: 'merged', merged_at: iso(age) } },
  });
  fs.mkdirSync(path.join(root, '.atris/state'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/state/tasks.projection.json'), JSON.stringify({ tasks: [
    merged('Earlier night', 10, 1), merged('Awaited merge', 2, 11),
    merged('Start of night', 8, 4), merged('Future', -1, 3),
    ...['unknown', '2026-02-30T03:00:00Z'].map(merged_at => ({
      title: 'No confirmation', status: 'done', done_at: now, metadata: { pull_request: { state: 'open', merged_at } },
    })),
  ] }));
  const options = { now, hours: 8, gitLog: [] };
  const brief = collectShippedBrief(root, options);
  assert.deepEqual(brief.landed.map(r => [r.title, r.when]), [['Awaited merge', iso(2)], ['Start of night', iso(8)]]);
  assert.deepEqual(brief.held.map(r => r.reason), ['merge unconfirmed', 'merge unconfirmed']);
  // Preserve the timestamp and selection used by existing external recaps.
  const publication = collectShippedBrief(root, { ...options, forPublication: true });
  assert.deepEqual(publication.landed.map(r => [r.title, r.when]),
    [['Earlier night', iso(1)], ['Future', iso(3)], ['Start of night', iso(4)]]);
});
