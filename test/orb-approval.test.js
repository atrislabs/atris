'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { project } = require('./helpers/feed-project');
const { collectOrbContext } = require('../lib/orb-context');

function savedContext(t, { tasks, threads, now }) {
  const { root, env } = project(t);
  const file = path.join(root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schema: 'atris.task_projection.v1', tasks }));
  return collectOrbContext(root, { env, threads, now });
}

test('Orb keeps decisions off the work menu even through a matching thread or duplicate task', async t => {
  const now = Date.now();
  const tasks = [
    { id: 'draft', title: 'Prepare the draft', status: 'open', metadata: { feed: { gate: 'before_start' } } },
    { id: 'price', title: 'Choose a price', status: 'open', tags: ['needs-human'] },
    { id: 'plan', title: 'Approve expansion', status: 'open', metadata: { stage: 'plan' } },
    { id: 'duplicate', title: 'Choose a price', status: 'open' },
    { id: 'job', title: 'Count cups', status: 'open' },
  ];
  const threads = [{ id: 'thread', title: 'Prepare the draft', updatedAt: now }];
  const view = await savedContext(t, { now, tasks, threads });
  assert.equal(view.greeting_facts.warmThreadCount, 1);
  assert.doesNotMatch(JSON.stringify(view.suggestions), /Prepare the draft|Choose a price|Approve expansion/);
  assert.ok(view.suggestions.some(s => s.id === 'start:job'));
});

test('a held assignment cannot be resumed or unblocked by Orb and review remains visible', async t => {
  const metadata = { feed: { gate: 'before_start' } };
  for (const status of ['claimed', 'stalled', 'blocked', 'failed']) {
    const tasks = [
      { id: 'held', title: 'Private proposal', status, metadata, updatedAt: 1 },
      { id: 'normal', title: 'Sort boxes', status: 'claimed', updatedAt: Date.now() },
      { id: 'review', title: 'Check order', status: 'review', metadata },
    ];
    const { suggestions } = await savedContext(t, { tasks });
    assert.doesNotMatch(JSON.stringify(suggestions), /Private proposal|unblock:failed-tasks/);
    assert.ok(suggestions.some(s => s.id === 'continue:normal'));
    assert.ok(suggestions.some(s => s.id === 'review:review'));
  }
});

test('a decision added after Orb opened stops the old pick before logging or launching it', async t => {
  const { root, env } = project(t);
  const file = path.join(root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schema: 'atris.task_projection.v1',
    tasks: [{ id: 'job', title: 'Count cups', status: 'open' }] }));
  const script = `
    const fs = require('node:fs');
    const terminal = new (require('node:events').EventEmitter)();
    const messages = [];
    console.log = text => messages.push(String(text));
    process.stdin.isTTY = process.stdout.isTTY = true;
    require('node:child_process').spawn = () => { throw Error('unexpected launch'); };
    require('node:readline').createInterface = () => terminal;
    terminal.setPrompt = terminal.pause = terminal.resume = () => {};
    terminal.close = () => terminal.emit('close');
    let picked = false;
    terminal.prompt = () => queueMicrotask(() => {
      if (picked) return terminal.emit('line', 'q');
      const choice = messages.find(line => line.includes('start: Count cups'));
      if (!choice) throw Error('missing initial choice');
      const file = '.atris/state/tasks.projection.json';
      const saved = JSON.parse(fs.readFileSync(file));
      saved.tasks[0].metadata = { feed: { gate: 'before_start' } };
      fs.writeFileSync(file, JSON.stringify(saved));
      picked = true;
      terminal.emit('line', choice.split('.')[0]);
    });
    require(process.argv[1]).runOrb([]).then(() => process.stdout.write(JSON.stringify(messages)));
  `;
  const result = require('node:child_process').spawnSync(process.execPath,
    ['-e', script, require.resolve('../commands/orb')], { cwd: root, env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /choice changed/);
  assert.equal(fs.existsSync(path.join(root, '.atris/state/orb-runs')), false);
  assert.equal(fs.existsSync(path.join(root, 'atris/now.md')), false);
});
