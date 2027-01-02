'use strict';

// Sentinel's checks are not offered on Atris Computer yet: each way in is
// refused there before a file is read, a timer is set or a word is sent.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { auditCommand } = require('../commands/security-review');
const { MARKS, onAtrisComputer } = require('../lib/sentinel-computer');

const BIN = path.join(__dirname, '..', 'bin', 'atris.js');
const SAYS = /not offered on Atris Computer yet\. nothing was read and nothing was sent/;

const WAYS_IN = [
  [], ['--quick'], ['lib'], ['--scheduled'], ['protect', '.'], ['protect', '--resume', '.'], ['protect', '.', '--as', '--stop'],
  ['loop'], ['loop', '--timer'], ['loop', '--stay'], ['loop', '--only', '--off'], ['dashboard'], ['dashboard', '--json'], ['online'], ['online', '--on'],
  ['online', '--on', '--off'], ['watch'], ['watch', '--fix'], ['agents'], ['quantum'], ['flush'], ['fix', '--all-open'], ['recheck'], ['status'], ['last'], ['record'], ['record', 'backfill'],
  ['upload'], ['upload', '--always'], ['schedule'], ['schedule', '--every', '--uninstall'], ['network'], ['network', 'start', '.'], ['verify', 'card.json'],
  ['ai'], ['ai', 'add', 'claude'], ['ai', 'test'], ['bench'], ['improve'], ['improve', '--schedule'], ['a-command-nobody-made-yet'],
];

function place(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-computer-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const shop = path.join(home, 'shop');
  fs.mkdirSync(shop);
  fs.writeFileSync(path.join(shop, 'package.json'), '{"name":"shop"}');
  const all = () => fs.readdirSync(home, { recursive: true }).sort();
  return { home, shop, all };
}

// The real program, as another program on that computer starts it.
const run = (argv, { home, shop }, env = {}) => new Promise((done) => {
  const c = spawn(process.execPath, [BIN, ...argv], { cwd: shop, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: home, ATRIS_SKIP_UPDATE_CHECK: '1', ...env } });
  let out = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { out += d; });
  c.on('close', (code) => done({ code, out }));
});

async function inside(argv, deps) {
  const [log, err] = [console.log, console.error];
  let out = '';
  console.log = console.error = (...a) => { out += `${a.join(' ')}\n`; };
  try { return { code: await auditCommand(argv, deps), out }; } finally { console.log = log; console.error = err; }
}

const COMPUTERS = (home) => {
  const file = path.join(home, 'mark');
  fs.writeFileSync(file, '');
  const not = { env: {}, marks: [path.join(home, 'nothing')], uid: 1000, host: 'mine' };
  return [['its variable', { ...not, env: { ATRIS_COMPUTE_MODE: 'ec2' } }], ['a file of its set-up, with no variables', { ...not, marks: [...not.marks, file] }], ['the room of a network', { ...not, uid: 20001, host: 'guest-room' }]];
};

test('every way in is refused on an Atris Computer, and nothing is made', async (t) => {
  const p = place(t);
  for (const [what, computer] of COMPUTERS(p.home)) {
    const before = p.all();
    for (const argv of WAYS_IN) {
      // Whatever would start a program, send something or ask a model fails here.
      const no = () => { throw new Error('it went on'); };
      const r = await inside(argv, { computer, root: p.shop, homeDir: p.home, env: { HOME: p.home }, token: '', request: no, spawn: no });
      assert.deepStrictEqual([r.code, SAYS.test(r.out)], [2, true], `${what}: ${argv.join(' ')}\n${r.out}`);
    }
    assert.deepStrictEqual(p.all(), before, what);
  }
});

test('the real commands stop there too, also for a timer and for an AI app, and send nothing', async (t) => {
  const p = place(t);
  let asked = 0;
  const server = http.createServer((req, res) => { asked += 1; res.end('{}'); });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => server.close());
  const at = `http://127.0.0.1:${server.address().port}`;
  const env = { ATRIS_COMPUTE_MODE: 'ec2', ATRIS_API_URL: at, ATRIS_OSV_BASE: at, ATRIS_TOKEN: 'made-up' };
  const before = p.all();
  const all = [['protect', '.'], ['loop', '--timer'], ['watch'], ['dashboard', '--json'], ['online', '--on'], []].map((a) => ['sentinel', ...a]);
  for (const r of await Promise.all([...all, ['security-review', 'audit'], ['secure', 'audit', 'protect', '.']].map((a) => run(a, p, env)))) assert.deepStrictEqual([r.code, SAYS.test(r.out)], [2, true], r.out);
  const { handleSentinelTool } = await import('../mcp/atris-mcp/index.mjs');
  for (const name of ['sentinel_health', 'sentinel_findings', 'sentinel_check', 'sentinel_verify']) {
    const r = await handleSentinelTool(name, { folder: 'shop', file: path.join(p.shop, 'package.json') }, { run: async (argv) => { const x = await run(argv, p, env); return { code: x.code, stdout: '', stderr: x.out, data: null }; } });
    assert.ok(r.isError, name);
    assert.match(JSON.stringify(r), SAYS, name);
  }
  assert.deepStrictEqual([p.all(), asked], [before, 0]);
});

test('help, the guard and switching off still work there', async (t) => {
  const p = place(t);
  const [[, computer]] = COMPUTERS(p.home);
  const deps = { root: p.shop, homeDir: p.home, env: { HOME: p.home }, platform: 'linux', spawn: () => ({ status: 0, stdout: '', stderr: '' }) };
  for (const argv of [['help'], ['--help'], ['help', 'all'], ['protect', '--help'], ['watch', '-h'], ['fix', '--help'], ['guard'], ['guard', 'status'], ['guard', '--help'], ['loop', '--off'], ['online', '--off'], ['upload', '--never'], ['protect', '--pause', '.'], ['protect', '.', '--stop'], ['ai', 'remove', 'claude'], ['schedule', '--uninstall']]) {
    const r = await inside(argv, { ...deps, computer });
    assert.doesNotMatch(r.out, SAYS, argv.join(' '));
  }
  // A folder from before is let go, without a look into it.
  const health = require('../lib/sentinel-health');
  health.addProject(p.shop, deps);
  assert.strictEqual((await inside(['protect', p.shop, '--pause'], { ...deps, computer })).code, 0);
  assert.strictEqual((await inside(['protect', p.shop, '--stop'], { ...deps, computer })).code, 0);
  assert.deepStrictEqual(health.readProjects(deps).projects, []);
});

test('on a person\'s own computer nothing changes', async (t) => {
  const p = place(t);
  const mine = { env: {}, marks: MARKS.map((m) => path.join(p.home, m)), uid: 1000, host: 'guest-room' };
  assert.deepStrictEqual([mine, { ...mine, uid: 20001, host: 'mine' }].map(onAtrisComputer), [false, false]);
  const r = await inside(['protect', p.shop, '--no-timer'], { computer: mine, root: p.shop, homeDir: p.home, env: { HOME: p.home } });
  assert.doesNotMatch(r.out, SAYS);
  assert.match(r.out, /Sentinel now looks after shop/);
});
