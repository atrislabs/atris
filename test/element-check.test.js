'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { project } = require('./helpers/feed-project');
const { check, latest } = require('../lib/element-check');
const { evaluate, reread } = require('../lib/verifier-block');
const cli = path.resolve(__dirname, '../bin/atris.js');

test('an observation must match its unit, query and freshness window', () => {
  const spec = { kind:'adapter', adapter:'github', query:{repo:'a/b'}, predicate:{op:'gte',value:2},
    currency:'runs', max_age_seconds:60 };
  const now = Date.now();
  const data = { observed_at:new Date(now).toISOString(), currency:'runs', value:2, source:'actions' };
  const proof = evaluate(spec, data, now);
  assert.ok(proof.passed);
  assert.equal(reread(spec, proof, now + 59999).passed, true);
  assert.equal(reread(spec, proof, now + 60000).verdict, 'stale');
  assert.equal(reread({...spec, query:{repo:'other/repo'}}, proof, now), null);
  assert.equal(reread(spec, {...proof, passed:true, observation:{...data,value:1}}, now).passed, false);
  for (const fields of [{value:'2'}, {value:Infinity}, {currency:'dollars'}, {observed_at:'bad'}, {source:''}]) {
    assert.equal(evaluate(spec, {...data,...fields}, now).verdict,'unknown');
  }
  assert.equal(evaluate(spec, data, now - 1).verdict, 'unknown');
  assert.throws(() => evaluate({...spec, max_age_seconds:0},data,now));
});

test('CI counts only consecutive first attempts and forgets a green result after source failure', async t => {
  const { root } = project(t);
  const runs = Array.from({length:20}, (_, i) => ({id:50-i,run_attempt:1,conclusion:'success',
    status:'completed', repository:{full_name:'org/app'}}));
  let reply, offline = false;
  const deps = { log: s => { reply = JSON.parse(s); }, runCheck(bin, args) {
    assert.equal(bin,'gh');
    assert.deepEqual(args,['api','--hostname','github.com','repos/org/app/actions/workflows/ci.yml/runs?per_page=20']);
    return offline ? {status:1,stderr:'private'} : {status:0,stdout:JSON.stringify({workflow_runs:runs,total_count:20})};
  }};
  const run = () => check(['ci','org/app','--json'],{root,deps});
  assert.equal(await run(),0);
  assert.equal(latest(root)[0].verdict,'passed');
  assert.equal(latest(root,Date.parse(reply.expires_at))[0].verdict,'stale');
  runs[3].run_attempt=2;
  assert.equal(await run(),1);
  assert.equal(reply.observation.value,3);
  reply.observation.value = 20;
  reply.passed = true;
  fs.writeFileSync(path.join(root,'.atris','state','element-check-ci.json'),JSON.stringify(reply));
  assert.deepEqual(latest(root),[]);
  runs[0].status='in_progress';
  assert.equal(await run(),1);
  assert.equal(reply.observation.value,0);
  runs[0].id=runs[1].id;
  assert.equal(await run(),2);
  offline=true;
  assert.equal(await run(),2);
  assert.equal(latest(root)[0].verdict,'unknown');
  assert.doesNotMatch(JSON.stringify(reply),/private/);
});

test('network membership uses only the linked team, active networks and groups joined by the viewer', async t => {
  const { root } = project(t);
  fs.mkdirSync(path.join(root,'.atris'),{recursive:true});
  const link = path.join(root,'.atris','business.json');
  fs.writeFileSync(link, JSON.stringify({business_id:'pine'}));
  const active = { slug:'founders', state:'in' };
  const team = {kind:'team',id:'pine',networks:[active,{slug:'private',state:'in',paused:true}]};
  const seen=[];
  let reply, groups = [{you:{member:true}},{you:{member:true}}];
  const deps = { token:'private-test-token', log:s=>{reply=JSON.parse(s);}, apiRequestJson:async(route, opts)=>{
    seen.push([route,opts.method]);
    if(route==='/computers') return {ok:true,data:{computers:[{kind:'shared',id:'pine'},team]}};
    return groups ? {ok:true,data:{groups}} : {ok:false,status:403};
  }};
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: deps.token }));
  const run = () => check(['networks','--json'],{root,deps});
  assert.equal(await run(),0);
  assert.equal(reply.observation.value,1);
  assert.deepEqual(seen,[['/computers','GET'],['/networks/founders/groups','GET']]);
  assert.equal(latest(root)[0].verdict,'passed');
  groups=[{you:{member:false}}];
  assert.equal(await run(),1);
  groups=null;
  assert.equal(await run(),2);
  assert.equal(reply.verdict,'unknown');
  assert.doesNotMatch(JSON.stringify(reply),/private-test-token/);
  fs.writeFileSync(link,JSON.stringify({business_id:'other'}));
  assert.deepEqual(latest(root),[]);
});

test('real Element CLI runs a focused check, reports failed and skipped suites and refuses path escapes', t => {
  const {root,env} = project(t);
  const run = name => spawnSync(process.execPath,[cli,'element','check','test',name,'--json'],{cwd:root,env,encoding:'utf8'});
  const file = path.join(root,'case.test.js');
  for (const [method,body,status] of [['test','',0],['test',"throw Error('private')",1],['test.skip','',1]]) {
    fs.writeFileSync(file, "const test=require('node:test');"+method+"('example',()=>{"+body+"})");
    const result = run('case.test.js');
    assert.equal(result.status,status,result.stdout+result.stderr);
    const proof=JSON.parse(result.stdout);
    assert.equal(proof.spec.kind,'command');
    assert.equal(proof.passed,status===0);
    assert.doesNotMatch(result.stdout,/private/);
    if (!status) {
      assert.equal(latest(root)[0].verdict, 'passed');
      fs.appendFileSync(file, '\n// changed');
      assert.equal(latest(root)[0].verdict, 'stale');
    }
  }
  fs.writeFileSync(file, '// no tests');
  assert.equal(run('case.test.js').status,1);
  const outside=path.join(root,'..','outside.test.js');
  fs.writeFileSync(outside,"require('node:fs').writeFileSync('escaped','bad')");
  fs.symlinkSync(outside,path.join(root,'link.test.js'));
  for(const bad of ['../outside.test.js','link.test.js','--eval','missing.test.js']) assert.equal(run(bad).status,2);
  assert.equal(fs.existsSync(path.join(root,'escaped')),false);
});

test('a business folder never reuses another sign-in’s group count', async t => {
  const { root, env } = project(t);
  fs.mkdirSync(path.join(root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'pine' }));
  const team = { kind: 'team', id: 'pine', networks: [{ slug: 'founders', state: 'in' }] };
  const first = 'first-test-session', second = 'second-test-session';
  const run = token => check(['networks', '--json'], { root, deps: {
    token, log: text => assert.doesNotMatch(text, /test-session|viewer/),
    apiRequestJson: async (route, opts) => {
      assert.equal(opts.token, token);
      return { ok: true, data: route === '/computers' ? { computers: [team] }
        : { groups: [{ you: { member: token === first } }] } };
    },
  } });
  function read(token) {
    const result = spawnSync(process.execPath, [cli, 'element', 'loops', '--json'], {
      cwd: root, env: { ...env, ATRIS_TOKEN: token }, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    const check = JSON.parse(result.stdout).checks.find(c => c.name === 'networks');
    return [check.verdict, check.value];
  }
  assert.equal(await run(first), 0);
  const file = path.join(root, '.atris/state/element-check-networks.json');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /test-session/);
  assert.deepEqual(read(first), ['passed', 1]);
  assert.deepEqual(read(second), ['unknown', null]);
  assert.deepEqual(read(''), ['unknown', null]);
  assert.equal(await run(second), 1);
  assert.deepEqual(read(second), ['failed', 0]);
  assert.deepEqual(read(first), ['unknown', null]);
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.viewer;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.deepEqual(read(second), ['unknown', null]);
});

test('switching accounts or signing out during membership checks discards private rows', async t => {
  const { root } = project(t);
  const saved = path.join(root, '.atris/state/element-check-networks.json');
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'pine' }));
  let active;
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => active);
  const groups = '/networks/founders/groups';
  for (const switchAt of ['/computers', groups, null]) {
    active = { token: 'fixture', source: 'env' };
    const calls = [];
    let output;
    const status = await check(['networks', '--json'], { root, deps: {
      log: text => { output = JSON.parse(text); },
      apiRequestJson: async route => {
        calls.push(route);
        if (route === switchAt) {
          active = route === groups ? null : { token: 'second', source: 'env' };
          fs.writeFileSync(saved, 'new result');
        }
        const computers = [{ kind: 'team', id: 'pine', networks: [{ slug: 'founders', state: 'in' }] }];
        return { ok: true, data: route === '/computers' ? { computers } : { groups: [{ you: { member: true } }] } };
      }
    } });
    assert.equal(status, switchAt ? 2 : 0);
    assert.deepEqual(calls, switchAt === '/computers' ? ['/computers'] : ['/computers', groups]);
    assert.equal(output.verdict, switchAt ? 'unknown' : 'passed');
    if (switchAt) {
      assert.equal(output.observation, null);
      assert.equal(fs.readFileSync(saved, 'utf8'), 'new result');
    }
  }
});

test('a slower membership check cannot restore an older result for the same business and viewer', async t => {
  const { root } = project(t);
  fs.mkdirSync(path.join(root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'pine' }));
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: 'fixture', source: 'env' }));
  let release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const team = { kind: 'team', id: 'pine', networks: [{ slug: 'founders', state: 'in' }] };
  const run = async slow => {
    let result;
    const exit = await check(['networks', '--json'], { root, deps: {
      log: line => { result = JSON.parse(line); },
      apiRequestJson: async route => {
        if (route === '/computers') return { ok: true, data: { computers: [team] } };
        if (slow) { entered(); await gate; }
        return { ok: true, data: { groups: [{ you: { member: slow } }] } };
      },
    } });
    return { exit, result };
  };
  const older = run(true);
  await waiting;
  try {
    assert.equal((await run(false)).exit, 1);
    assert.equal(latest(root)[0].value, 0);
  } finally { release(); }
  const old = await older;
  assert.equal(latest(root)[0].value, 0);
  assert.equal(old.exit, 2);
  assert.equal(old.result.observation, null);
});

test('a later unavailable CI check takes priority over an overlapping pass', async t => {
  const { root } = project(t);
  let later;
  const run = fn => check(['ci','org/app','--json'], { root, deps: { log() {}, runCheck: fn } });
  const older = run(() => {
    later = run(() => ({ status: 1 }));
    const runs = Array.from({length:20}, (_,i) => ({ id: 30-i, run_attempt:1, conclusion:'success',
      status:'completed', repository:{full_name:'org/app'} }));
    return { status: 0, stdout: JSON.stringify({workflow_runs:runs,total_count:20}) };
  });
  assert.equal(await later, 2);
  assert.equal(await older, 2);
  assert.equal(latest(root)[0].verdict, 'unknown');
});

test('network check separates the business connections from groups the viewer joined', async t => {
  const { root } = project(t);
  fs.mkdirSync(path.join(root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'bakery' }));
  let token = 'example-token';
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => token ? { token } : null);
  let networks = ['orders', 'retail', 'vendors'].map(slug => ({ slug, state: 'in' }));
  let output;
  const deps = {
    token, log: line => { output = line; },
    apiRequestJson: async route => route === '/computers'
      ? { ok: true, data: { computers: [{ kind: 'team', id: 'bakery', networks }] } }
      : { ok: true, data: { groups: route.includes('vendors') ? [] :
        [{ you: { member: true } }, { you: { member: route.includes('orders') } }] } },
  };
  const run = () => check(['networks'], { root, deps });
  assert.equal(await run(), 0);
  assert.match(output, /3 groups across 2 of 3 active networks/);
  assert.doesNotMatch(output, /orders|vendors|2 of 1/);
  assert.match(latest(root)[0].detail, /3 groups across 2 of 3 active networks/);
  const { loopSnapshot, loopLines } = require("../lib/element-loops");
  const text = loopLines({ ...loopSnapshot(root), checks: latest(root) }).join("\n");
  assert.match(text, /3 groups across 2 of 3 active networks/);
  assert.doesNotMatch(text, /2 of 1/);
  networks = [{ slug: 'vendors', state: 'in' }];
  assert.equal(await run(), 1);
  assert.match(output, /join a group/);
  networks = [];
  assert.equal(await run(), 1);
  assert.match(output, /no active networks/);
  token = '';
  const signedOut = { log: deps.log, ensureCredentials: () => ({ error: 'not_logged_in' }) };
  assert.equal(await check(['networks'], { root, deps: signedOut }), 2);
  assert.match(output, /atris login/);
  assert.equal(await check(['networks', '--json'], { root, deps: signedOut }), 2);
  assert.equal(JSON.parse(output).next_action, 'atris login');
  assert.equal(latest(root)[0].value, null);
  assert.doesNotMatch(JSON.stringify(latest(root)), /3 groups|example-token/);
});

test('network guidance distinguishes waiting, paused and empty networks without changing the goal', async t => {
  const { root } = project(t);
  fs.mkdirSync(path.join(root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'bakery' }));
  const token = 'test-viewer';
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token }));
  const networks = [{ slug: 'first', state: 'waiting' }, { slug: 'second', state: 'in', paused: true }];
  const groups = [];
  const requests = [];
  let output;
  async function inspect(code) {
    const result = await check(['networks'], { root, deps: {
      token, log: text => { output = text; },
      apiRequestJson: async route => {
        requests.push(route);
        return { ok: true, data: route === '/computers' ? { computers: [{ kind: 'team', id: 'bakery', networks }] } : { groups } };
      },
    } });
    assert.equal(result, code);
    assert.equal(latest(root)[0].detail, output);
    assert.doesNotMatch(output, /first|second|private/);
    return output;
  }
  assert.match(await inspect(1), /1 awaiting approval.*1 paused/);
  assert.deepEqual(requests, ['/computers']);
  networks[0].state = 'in';
  assert.match(await inspect(1), /no visible groups/);
  groups.push({ name: 'private', you: { member: false } });
  assert.match(await inspect(1), /join a group there/);
  groups[0].you.member = true;
  assert.match(await inspect(0), /1 group across 1 of 1 active network/);
  assert.equal(requests.filter(r => r === '/networks/first/groups').length, 3);
});
