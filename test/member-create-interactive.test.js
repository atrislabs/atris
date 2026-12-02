'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { runInteractiveMemberCreate } = require('../lib/member-create-interactive');

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'member-create-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'atris', 'team', 'scout'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'atris', 'MAP.md'), '# Project Atlas\n\nWe help teams learn.\n');
  fs.writeFileSync(path.join(cwd, 'atris', 'team', 'scout', 'MEMBER.md'), '---\nname: scout\nrole: Researcher\n---\n\n# Scout\n\nResearch carefully.\n');
  fs.writeFileSync(path.join(cwd, 'atris', 'team', 'scout', 'lessons.md'), '# Lessons\n\nCheck sources.\n');
  return cwd;
}
function driver(answers) {
  const prompts = [];
  let text = '';
  return { prompts, output: { write(s) { text += s; } }, promptFn: async q => { prompts.push(q); assert.ok(answers.length, `unexpected prompt: ${q}`); return answers.shift(); }, text: () => text };
}
function cli(cwd, ...args) { return spawnSync(process.execPath, [path.resolve(__dirname, '../bin/atris.js'), 'member', 'create', ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }); }

test('design together uses workspace and teammate context in a complete bundle', async t => {
  const cwd = fixture(t), io = driver(['1', 'Maya Chen', '2', '', '1', 'Show sources', '']);
  const result = await runInteractiveMemberCreate({ cwd, ...io });
  assert.equal(result.slug, 'maya-chen');
  assert.match(io.text(), /Project Atlas/);
  const dir = result.path;
  assert.match(fs.readFileSync(path.join(dir, 'MEMBER.md'), 'utf8'), /## Teammate Context[\s\S]*Research carefully[\s\S]*Check sources/);
  assert.match(fs.readFileSync(path.join(dir, 'lessons.md'), 'utf8'), /Check sources/);
  assert.match(fs.readFileSync(path.join(dir, 'MISSION.md'), 'utf8'), /## North Star[\s\S]*Challenge my thinking and help me raise my bar/);
  const goals = JSON.parse(fs.readFileSync(path.join(dir, 'goals.json')));
  assert.equal(goals.schema, 'atris.member_goals.v1');
  assert.equal(goals.goals[0].status, 'active');
  assert.deepEqual(goals.goals[0].acceptance, ['Show sources']);
  assert.ok(fs.statSync(path.join(dir, 'logs')).isDirectory());
});

test('quick selection asks only name and job after mode choice', async t => {
  const cwd = fixture(t), io = driver(['2', 'Maya', 'Watch Stripe']);
  const result = await runInteractiveMemberCreate({ cwd, ...io });
  assert.equal(io.prompts.length, 3);
  assert.equal(result.mode, 'quick');
  assert.equal(result.role, 'Finance Monitor');
});

test('quick flags create offline with JSON and selected context', t => {
  const cwd = fixture(t);
  const result = cli(cwd, '--quick', '--name', 'Maya', '--job', 'Watch Stripe', '--learn-from', 'scout', '--json');
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.learn_from, ['scout']);
  assert.equal(data.mission, 'Watch Stripe');
  assert.match(fs.readFileSync(path.join(data.path, 'lessons.md'), 'utf8'), /Check sources/);
});

test('legacy creation still works without prompts', t => {
  const cwd = fixture(t), result = cli(cwd, 'sdr', '--role=Sales Development Rep');
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(path.join(cwd, 'atris/team/sdr/MEMBER.md'), 'utf8'), /role: Sales Development Rep/);
});

test('duplicate slugs are rejected without modifying the existing member', async t => {
  const cwd = fixture(t), before = fs.readFileSync(path.join(cwd, 'atris/team/scout/MEMBER.md'), 'utf8');
  await assert.rejects(runInteractiveMemberCreate({ cwd, options: { interactive: false, quick: true, name: 'Scout', job: 'Research' } }), /already exists/);
  assert.equal(fs.readFileSync(path.join(cwd, 'atris/team/scout/MEMBER.md'), 'utf8'), before);
});
