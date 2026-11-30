'use strict';

// Team pods live at atris/pods/<slug>.json and never inside atris/team/.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const pods = require('../lib/team-pods');
const { teamCommand } = require('../commands/team');

const MEMBERS = ['interface-dev', 'frontend-dev', 'security-owner', 'navigator', 'backend-dev'];

function withRoom(fn, members = MEMBERS) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-pods-'));
  try {
    for (const name of members) {
      fs.mkdirSync(path.join(root, 'atris', 'team', name), { recursive: true });
      fs.writeFileSync(path.join(root, 'atris', 'team', name, 'MEMBER.md'), `---\nname: ${name}\nrole: builder\n---\n\n# ${name}\n`);
    }
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function run(root, args) {
  let stdout = '';
  let stderr = '';
  const code = teamCommand(args, { root, write: (s) => { stdout += s; }, error: (s) => { stderr += s; } });
  return { code, stdout, stderr };
}

function runJson(root, args) {
  const r = run(root, [...args, '--json']);
  return { ...r, body: JSON.parse(r.stdout) };
}

function writeRaw(root, slug, body) {
  fs.mkdirSync(path.join(root, 'atris', 'pods'), { recursive: true });
  fs.writeFileSync(path.join(root, 'atris', 'pods', `${slug}.json`), typeof body === 'string' ? body : JSON.stringify(body));
}

function rawPod(slug, extra = {}) {
  return { version: 1, slug, name: slug, parent: null, lead: 'interface-dev', members: ['interface-dev'], verifier: null, human: null, owns: [], can_do_alone: [], hands_off_to: [], ...extra };
}

function seedTree(root) {
  assert.equal(run(root, ['pod', 'set', 'engineering', '--lead', 'navigator']).code, 0);
  const r = run(root, ['pod', 'set', 'desktop', '--parent', 'engineering', '--lead', 'interface-dev', '--members', 'frontend-dev',
    '--verifier', 'security-owner', '--human', 'keshav', '--owns', 'atris/features/markdown-editor', '--can-do-alone', 'ship verified UI fixes', '--hands-off-to', 'release']);
  assert.equal(r.code, 0, r.stderr);
}

test('zero pods: empty list, everyone unassigned, no warnings', () => withRoom((root) => {
  const state = pods.loadPods(root);
  assert.deepEqual(state, { pods: [], unassigned: [...MEMBERS].sort(), warnings: [] });
  const org = run(root, ['org']);
  assert.equal(org.code, 0);
  assert.match(org.stdout, /no pods yet/);
  assert.match(org.stdout, /Unassigned: backend-dev, frontend-dev/);
}));

test('department with a nested pod shows as a tree in json and text', () => withRoom((root) => {
  seedTree(root);
  const desktop = JSON.parse(fs.readFileSync(path.join(root, 'atris', 'pods', 'desktop.json'), 'utf8'));
  assert.deepEqual(desktop, {
    version: 1, slug: 'desktop', name: 'Desktop', parent: 'engineering', lead: 'interface-dev',
    members: ['interface-dev', 'frontend-dev'], verifier: 'security-owner', human: 'keshav',
    owns: ['atris/features/markdown-editor'], can_do_alone: ['ship verified UI fixes'], hands_off_to: ['release'],
  });
  const { code, body } = runJson(root, ['org']);
  assert.equal(code, 0);
  assert.equal(body.tree.length, 1);
  assert.equal(body.tree[0].slug, 'engineering');
  assert.equal(body.tree[0].children[0].slug, 'desktop');
  assert.deepEqual(body.unassigned, ['backend-dev', 'security-owner']);
  assert.ok(body.warnings.some((w) => w.code === 'missing_handoff' && w.pod === 'desktop'));
  const text = run(root, ['org']).stdout;
  assert.match(text, /^Engineering \(engineering\): lead navigator, 1 member, no checker/m);
  assert.match(text, /^ {2}Desktop \(desktop\): lead interface-dev, 2 members, checked by security-owner, owns atris\/features\/markdown-editor/m);
  assert.match(text, /Unassigned: backend-dev, security-owner/);
  assert.match(text, /Warnings:/);
  const shown = runJson(root, ['pod', 'show', 'engineering']).body;
  assert.deepEqual(shown.children, ['desktop']);
}));

test('verifier conflicts are refused on set and assign', () => withRoom((root) => {
  let r = runJson(root, ['pod', 'set', 'a', '--lead', 'interface-dev', '--verifier', 'interface-dev']);
  assert.equal(r.code, 1);
  assert.equal(r.body.error.code, 'verifier_conflict');
  r = runJson(root, ['pod', 'set', 'a', '--lead', 'interface-dev', '--members', 'frontend-dev', '--verifier', 'frontend-dev']);
  assert.equal(r.body.error.code, 'verifier_conflict');
  assert.equal(run(root, ['pod', 'set', 'a', '--lead', 'interface-dev', '--verifier', 'security-owner']).code, 0);
  r = runJson(root, ['pod', 'assign', 'a', 'security-owner']);
  assert.equal(r.code, 1);
  assert.equal(r.body.error.code, 'verifier_conflict');
}));

test('parent loops are refused on write and repaired on read', () => withRoom((root) => {
  let r = runJson(root, ['pod', 'set', 'a', '--lead', 'interface-dev', '--parent', 'a']);
  assert.equal(r.body.error.code, 'parent_cycle');
  assert.equal(run(root, ['pod', 'set', 'a', '--lead', 'interface-dev']).code, 0);
  assert.equal(run(root, ['pod', 'set', 'b', '--lead', 'interface-dev', '--parent', 'a']).code, 0);
  assert.equal(run(root, ['pod', 'set', 'c', '--lead', 'interface-dev', '--parent', 'b']).code, 0);
  r = runJson(root, ['pod', 'set', 'a', '--parent', 'b']);
  assert.equal(r.body.error.code, 'parent_cycle');
  r = runJson(root, ['pod', 'set', 'a', '--parent', 'c']);
  assert.equal(r.body.error.code, 'parent_cycle');

  // Tampered files: a <-> b, and a self parent.
  writeRaw(root, 'a', rawPod('a', { parent: 'b' }));
  writeRaw(root, 'self', rawPod('self', { parent: 'self' }));
  const org = pods.buildOrgTree(root);
  assert.ok(org.warnings.some((w) => w.code === 'parent_cycle'));
  assert.ok(org.warnings.some((w) => w.pod === 'self'));
  assert.ok(org.pods.some((p) => p.slug === 'a'));
  assert.ok(org.tree.length >= 1);
  assert.equal(run(root, ['org']).code, 0);
}));

test('bad names are refused; links and broken files are skipped while siblings load', () => withRoom((root) => {
  for (const bad of ['../evil', 'a/b', 'a\\b', 'Upper', 'x'.repeat(65), '..']) {
    const r = runJson(root, ['pod', 'set', bad, '--lead', 'interface-dev']);
    assert.equal(r.code, 1, bad);
    assert.equal(r.body.error.code, 'invalid_slug', bad);
  }
  assert.equal(fs.existsSync(path.join(root, 'atris', 'evil.json')), false);
  assert.throws(() => pods.savePod(root, { ...rawPod('ok'), extra: 1 }), /unknown field/);
  assert.equal(run(root, ['pod', 'set', 'good', '--lead', 'interface-dev']).code, 0);
  writeRaw(root, 'broken', '{nope');
  writeRaw(root, 'renamed', rawPod('other'));
  writeRaw(root, 'badver', rawPod('badver', { version: 2 }));
  const outside = path.join(root, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify(rawPod('linked')));
  fs.symlinkSync(outside, path.join(root, 'atris', 'pods', 'linked.json'));
  const state = pods.loadPods(root);
  assert.deepEqual(state.pods.map((p) => p.slug), ['good']);
  const codes = state.warnings.map((w) => `${w.code}:${w.pod}`).sort();
  assert.deepEqual(codes, ['invalid_version:badver', 'malformed_json:broken', 'slug_mismatch:renamed', 'symlink:linked']);
}));

test('a member that left the team stays visible with a warning', () => withRoom((root) => {
  writeRaw(root, 'old', rawPod('old', { members: ['interface-dev', 'ghost'] }));
  const { pod, warnings } = pods.showPod(root, 'old');
  assert.deepEqual(pod.missingMembers, ['ghost']);
  assert.ok(warnings.some((w) => w.code === 'missing_member' && w.member === 'ghost'));
  assert.equal(run(root, ['org']).code, 0);
  // Removing the ghost works even though it is not on the team.
  assert.equal(run(root, ['pod', 'unassign', 'old', 'ghost']).code, 0);
}));

test('assign, unassign and rm follow the rules', () => withRoom((root) => {
  seedTree(root);
  let r = runJson(root, ['pod', 'assign', 'desktop', 'backend-dev']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.body.pod.members, ['interface-dev', 'frontend-dev', 'backend-dev']);
  r = runJson(root, ['pod', 'assign', 'desktop', 'nobody']);
  assert.equal(r.body.error.code, 'unknown_member');
  r = runJson(root, ['pod', 'unassign', 'desktop', 'interface-dev']);
  assert.equal(r.code, 1);
  assert.equal(r.body.error.code, 'lead_required');
  r = runJson(root, ['pod', 'unassign', 'desktop', 'backend-dev']);
  assert.deepEqual(r.body.pod.members, ['interface-dev', 'frontend-dev']);
  r = runJson(root, ['pod', 'rm', 'engineering']);
  assert.equal(r.body.error.code, 'has_children');
  r = runJson(root, ['pod', 'rm', 'engineering', '--force']);
  assert.deepEqual(r.body, { removed: 'engineering' });
  assert.equal(pods.showPod(root, 'desktop').pod.parent, null);
  r = runJson(root, ['pod', 'show', 'engineering']);
  assert.equal(r.body.error.code, 'not_found');
}));

test('120 pods with overlapping members load fast', () => withRoom((root) => {
  for (let i = 0; i < 120; i += 1) {
    writeRaw(root, `p${i}`, rawPod(`p${i}`, { parent: i ? `p${Math.floor(i / 2)}` : null, members: ['interface-dev', MEMBERS[i % 4 + 1] === 'security-owner' ? 'navigator' : MEMBERS[i % 4 + 1]] }));
  }
  const started = process.hrtime.bigint();
  const org = pods.buildOrgTree(root);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(org.pods.length, 120);
  assert.equal(org.tree.length, 1);
  assert.deepEqual(org.warnings, []);
  assert.ok(ms < 200, `took ${ms}ms`);
}));

test('the team roster never treats atris/pods as a member', () => withRoom((root) => {
  seedTree(root);
  const { findAllMembers } = require('../commands/member');
  const names = findAllMembers(path.join(root, 'atris', 'team')).map((m) => m.name);
  assert.ok(!names.includes('pods'));
  assert.equal(fs.existsSync(path.join(root, 'atris', 'team', 'pods')), false);
  assert.deepEqual(pods.loadPods(root).unassigned, ['backend-dev', 'security-owner']);
}));

test('symlinked atris/pods directory is rejected on read, write and remove', () => withRoom((root) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-pods-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'escape.json'), JSON.stringify(rawPod('escape')));
    fs.symlinkSync(outside, path.join(root, 'atris', 'pods'));
    const loaded = pods.loadPods(root);
    assert.deepEqual(loaded.pods, []);
    assert.ok(loaded.warnings.some((w) => w.code === 'symlink'));
    assert.throws(() => pods.savePod(root, rawPod('fresh')), (e) => e.code === 'symlink');
    assert.throws(() => pods.removePod(root, 'escape'), (e) => e.code === 'symlink');
    assert.equal(fs.existsSync(path.join(outside, 'fresh.json')), false);
    assert.equal(fs.existsSync(path.join(outside, 'escape.json')), true);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
}));
