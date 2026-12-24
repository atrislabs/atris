'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');

const auto = require('../lib/team-pods-auto');
const { teamCommand } = require('../commands/team');

const BIN = path.join(__dirname, '..', 'bin', 'atris.js');

function room(members) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-pods-auto-'));
  for (const [name, role] of Object.entries(members)) {
    fs.mkdirSync(path.join(root, 'atris', 'team', name), { recursive: true });
    fs.writeFileSync(path.join(root, 'atris', 'team', name, 'MEMBER.md'), `---\nname: ${name}\nrole: ${role || 'builder'}\n---\n`);
  }
  return root;
}
function withRoom(members, fn) {
  const root = room(members);
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function writePodFile(root, slug, extra) {
  fs.mkdirSync(path.join(root, 'atris', 'pods'), { recursive: true });
  const pod = { version: 1, slug, name: slug, parent: null, lead: 'a', members: ['a'], verifier: null, human: null, owns: [], can_do_alone: [], hands_off_to: [], ...extra };
  fs.writeFileSync(path.join(root, 'atris', 'pods', `${slug}.json`), JSON.stringify(pod));
}
function readPod(root, slug) {
  return JSON.parse(fs.readFileSync(path.join(root, 'atris', 'pods', `${slug}.json`), 'utf8'));
}
function snapshot(root) {
  const dir = path.join(root, 'atris', 'pods');
  return fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]);
}
function archive(root, name) {
  fs.renameSync(path.join(root, 'atris', 'team', name), path.join(root, 'atris', 'team', `_${name}`));
}

test('no pods: healthy and empty', () => withRoom({ a: '' }, (root) => {
  assert.deepEqual(auto.analyzePodsHealth(root), { ok: true, safeTidyCount: 0, proposals: [] });
}));

test('dry run leaves disk untouched', () => withRoom({ lead: '', gone: '', checker: 'reviewer' }, (root) => {
  writePodFile(root, 'web', { lead: 'lead', members: ['lead', 'gone'], verifier: 'checker', hands_off_to: ['nowhere'] });
  archive(root, 'gone');
  const before = snapshot(root);
  const r = auto.tidyPods(root);
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.applied, []);
  assert.equal(r.safeTidyCount, 2);
  assert.deepEqual(snapshot(root), before);
}));

test('safe tidy prunes archived non-leads and dead handoffs, keeps lead and verifier', () => withRoom({ lead: '', gone: '', checker: 'reviewer', solo: '' }, (root) => {
  writePodFile(root, 'web', { lead: 'lead', members: ['lead', 'gone'], verifier: 'checker', hands_off_to: ['nowhere'] });
  writePodFile(root, 'ops', { lead: 'solo', members: ['solo', 'gone'], verifier: 'left-too' });
  archive(root, 'gone');
  archive(root, 'solo');
  const r = auto.tidyPods(root, { apply: true });
  assert.equal(r.dryRun, false);
  assert.deepEqual(r.applied.map((a) => a.kind).sort(), ['prune_missing_handoff', 'prune_missing_member', 'prune_missing_member']);
  const web = readPod(root, 'web');
  assert.deepEqual(web.members, ['lead']);
  assert.deepEqual(web.hands_off_to, []);
  assert.equal(web.verifier, 'checker');
  const ops = readPod(root, 'ops');
  assert.equal(ops.lead, 'solo');
  assert.ok(fs.existsSync(path.join(root, 'atris', 'pods', 'ops.json')));
  assert.equal(r.safeTidyCount, 0);
  assert.ok(r.proposals.some((p) => p.id === 'replace_missing_lead:ops:solo'));
}));

test('apply single proposals: lead, verifier, assign, feature', () => withRoom({ 'old-lead': '', 'web-dev': '', 'web-designer': 'web design', 'web-reviewer': 'reviewer' }, (root) => {
  writePodFile(root, 'web', { lead: 'old-lead', members: ['old-lead', 'web-dev'], verifier: null });
  fs.mkdirSync(path.join(root, 'atris', 'features', 'web-editor'), { recursive: true });
  fs.mkdirSync(path.join(root, 'atris', 'features', '_old'), { recursive: true });
  archive(root, 'old-lead');
  const ids = auto.analyzePodsHealth(root).proposals.map((p) => p.id);
  for (const id of ['replace_missing_lead:web:old-lead', 'fix_verifier:web', 'assign_unassigned:web:web-designer', 'cover_unowned_feature:web:web-editor']) {
    assert.ok(ids.includes(id), `${id} in ${ids}`);
  }
  auto.tidyPods(root, { apply: true, proposalId: 'replace_missing_lead:web:old-lead' });
  assert.equal(readPod(root, 'web').lead, 'web-dev');
  auto.tidyPods(root, { apply: true, proposalId: 'fix_verifier:web' });
  assert.equal(readPod(root, 'web').verifier, 'web-reviewer');
  auto.tidyPods(root, { apply: true, proposalId: 'assign_unassigned:web:web-designer' });
  assert.ok(readPod(root, 'web').members.includes('web-designer'));
  const r = auto.tidyPods(root, { apply: true, proposalId: 'cover_unowned_feature:web:web-editor' });
  assert.deepEqual(readPod(root, 'web').owns, ['atris/features/web-editor']);
  assert.deepEqual(r.proposals, []);
  assert.throws(() => auto.tidyPods(root, { apply: true, proposalId: 'fix_verifier:web' }), /no current proposal/);
}));

test('oversized pod gets a split proposal that cannot be blindly applied', () => {
  const members = {};
  for (let i = 0; i < 10; i += 1) members[`m${i}`] = '';
  members.checker = 'reviewer';
  withRoom(members, (root) => {
    const list = Object.keys(members).filter((m) => m !== 'checker');
    writePodFile(root, 'big', { lead: 'm0', members: list, verifier: 'checker' });
    const p = auto.analyzePodsHealth(root).proposals.find((x) => x.kind === 'split_oversized_pod');
    assert.ok(p);
    const before = snapshot(root);
    assert.throws(() => auto.tidyPods(root, { apply: true, proposalId: p.id }), /needs a person/);
    assert.deepEqual(snapshot(root), before);
  });
});

test('symlinked atris, atris/pods or atris/team is refused', () => {
  for (const which of ['atris', 'atris/pods', 'atris/team']) {
    const real = room({ a: '' });
    writePodFile(real, 'web', {});
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-pods-auto-link-'));
    try {
      if (which === 'atris') {
        fs.symlinkSync(path.join(real, 'atris'), path.join(root, 'atris'));
      } else {
        fs.mkdirSync(path.join(root, 'atris'));
        const other = which === 'atris/pods' ? 'team' : 'pods';
        fs.cpSync(path.join(real, 'atris', other), path.join(root, 'atris', other), { recursive: true });
        fs.symlinkSync(path.join(real, which), path.join(root, which));
      }
      assert.throws(() => auto.tidyPods(root, { apply: true }), /symlinked/, which);
      assert.throws(() => auto.analyzePodsHealth(root), /symlinked/, which);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(real, { recursive: true, force: true });
    }
  }
});

test('in-process command: tidy without --apply and bad flags', () => withRoom({ a: '', b: '' }, (root) => {
  writePodFile(root, 'web', { members: ['a', 'b'], verifier: null });
  let out = '';
  assert.equal(teamCommand(['pod', 'check'], { root, write: (s) => { out += s; }, error: () => {} }), 0);
  assert.match(out, /needs your yes/);
  assert.equal(teamCommand(['pod', 'tidy', '--proposal', 'x'], { root, write: () => {}, error: () => {} }), 2);
  assert.equal(teamCommand(['pod', 'tidy', '--bogus'], { root, write: () => {}, error: () => {} }), 2);
}));

test('cli end to end: check --json and tidy --apply --json', () => withRoom({ lead: '', gone: '', checker: 'reviewer' }, (root) => {
  execFileSync('git', ['init', '-q'], { cwd: root });
  writePodFile(root, 'web', { lead: 'lead', members: ['lead', 'gone'], verifier: 'checker' });
  archive(root, 'gone');
  const env = { ...process.env, ATRIS_NO_UPDATE_CHECK: '1' };
  const check = spawnSync(process.execPath, [BIN, 'team', 'pod', 'check', '--json'], { cwd: root, env, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const body = JSON.parse(check.stdout);
  assert.equal(body.safeTidyCount, 1);
  const tidy = spawnSync(process.execPath, [BIN, 'team', 'pod', 'tidy', '--apply', '--json'], { cwd: root, env, encoding: 'utf8' });
  assert.equal(tidy.status, 0, tidy.stderr);
  const t = JSON.parse(tidy.stdout);
  assert.equal(t.dryRun, false);
  assert.equal(t.applied.length, 1);
  assert.deepEqual(readPod(root, 'web').members, ['lead']);
}));

test('empty --proposal= is rejected and missing atris/team fails closed', () => withRoom({ lead: '', dev: '', checker: 'reviewer' }, (root) => {
  writePodFile(root, 'web', { lead: 'lead', members: ['lead', 'dev'], verifier: 'checker' });
  assert.equal(teamCommand(['pod', 'tidy', '--apply', '--proposal='], { root, write: () => {}, error: () => {} }), 2);
  assert.throws(() => auto.tidyPods(root, { apply: true, proposalId: '' }), /proposal id cannot be empty/);
  assert.deepEqual(readPod(root, 'web').members, ['lead', 'dev']);

  fs.rmSync(path.join(root, 'atris', 'team'), { recursive: true, force: true });
  assert.throws(() => auto.analyzePodsHealth(root), /atris\/team is missing/);
  assert.throws(() => auto.tidyPods(root, { apply: true }), /atris\/team is missing/);
  assert.deepEqual(readPod(root, 'web').members, ['lead', 'dev']);
}));
