'use strict';

// What is open after a review that read only a part of the code. The reviews,
// the rechecks and the checks are real. Only the AI is a stand-in.

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assets = require('../lib/sentinel-assets');
const audit = require('../lib/security-audit');
const health = require('../lib/sentinel-health');
const page = require('../lib/sentinel-dashboard');
const fix = require('../lib/sentinel-fix');
const places = require('../lib/sentinel-places');

const { RUNS, standIn } = require('./helpers/review-stand-in');

async function setup(t) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-open-')));
  const was = process.env.ATRIS_SECURITY_AUDIT_HOME;
  process.env.ATRIS_SECURITY_AUDIT_HOME = path.join(homeDir, 'audit');
  t.after(() => { fs.rmSync(homeDir, { recursive: true, force: true }); if (was === undefined) delete process.env.ATRIS_SECURITY_AUDIT_HOME; else process.env.ATRIS_SECURITY_AUDIT_HOME = was; });
  const root = path.join(homeDir, 'store');
  const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd: root, encoding: 'utf8' });
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'next'); };
  write('lib/run.js', RUNS('run'));
  write('web/pay.js', RUNS('pay'));
  write('web/login.js', RUNS('login'));
  git('init', '-q');
  commit();
  const deps = { homeDir, request: async () => ({ status: 200, json: { results: [] } }) };
  const project = health.addProject(root, deps).project;
  const review = (o = {}) => { const { hole, says, ...opts } = o; return audit.runAudit({ root, hunter: 'codex', verifier: 'claude', runJobs: standIn({ hole, says }), ...opts }); };
  const recheck = (says) => audit.runRecheck({ root, verifier: 'claude', runJobs: standIn({ says }) });
  // This folder and another one in one review, where every path starts with the folder's name.
  const both = async (o = {}) => {
    const other = path.join(homeDir, 'other');
    if (!fs.existsSync(other)) { fs.mkdirSync(path.join(other, 'src'), { recursive: true }); fs.writeFileSync(path.join(other, 'src/go.js'), RUNS('go')); for (const argv of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'one']]) execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...argv], { cwd: other }); }
    const system = places.buildSystem(places.resolvePlaces(root, ['.', '../other']), { log() {} });
    try { return await review({ ...o, root: system.root }); } finally { system.cleanup(); }
  };
  // The next check: what is open, what is called gone, and the result that the account gets.
  const check = async () => {
    const h = await health.checkProject(project, deps, { second: false });
    const mine = (l) => l.filter((x) => (x.id || x)[0] === 'c').length;
    const r = assets.outcomeOf(h, { checks: ['files', 'code'], hours: 24 }).results[1];
    const row = page.state(deps).projects[0];
    return { open: mine(h.findings), gone: mine(h.gone), code: [r.outcome, r.covered, r.total], needs: row.fix_now.length, missing: row.not_checked.find((x) => x.startsWith('The code itself')) || '' };
  };
  return { root, deps, write, git, commit, review, recheck, both, check };
}
const OPEN = { open: 1, gone: 0, needs: 1 };
const but = ({ code, missing, ...r }) => r;

test('a review of one folder is a part of the code and never the whole', async (t) => {
  const s = await setup(t);
  await s.review({ scope: ['lib'] });
  const one = await s.check();
  assert.deepStrictEqual(one.code, ['partial', 1, 3]);
  assert.match(one.missing, /an AI read only 1 of 3 parts/);
  await s.review();
  assert.deepStrictEqual((await s.check()).code, ['done', 3, 3]);
});

test('a problem stays open when the next review did not look at it, and the account is told so too', async (t) => {
  const s = await setup(t);
  await s.review({ hole: 'web/pay.js' });
  assert.deepStrictEqual(but(await s.check()), OPEN);
  for (const o of [{ scope: ['lib'] }, { scope: ['lib'] }]) {
    await s.review(o);
    const r = await s.check();
    assert.deepStrictEqual([but(r), r.code], [OPEN, ['partial', 1, 3]]);
  }
  assert.deepStrictEqual(fix.confirmedFindings(s.root).records.map((r) => r.fingerprint), ['web/pay.js:pay/shell-from-title'], 'and it can be fixed');
  s.write('web/pay.js', `${RUNS('pay')}// more\n`);
  s.commit();
  await s.review({ budget: 2 });
  const r = await s.check();
  assert.deepStrictEqual([but(r), r.code[0]], [OPEN, 'partial'], 'no budget for it');
  // The file has another name now, and a review of lib says nothing about it.
  s.git('mv', 'web/pay.js', 'web/pay2.js');
  s.commit();
  await s.review({ scope: ['lib'] });
  assert.deepStrictEqual(but(await s.check()), OPEN, 'moved is not gone');
});

test('a problem is over when a whole review finds its code gone, and a later part of a review does not bring it back', async (t) => {
  const s = await setup(t);
  await s.review({ hole: 'web/pay.js' });
  await s.check();
  s.write('web/pay.js', 'module.exports = 1;\n');
  s.commit();
  await s.recheck(); // no clear answer
  assert.deepStrictEqual(but(await s.check()), OPEN);
  await s.review();
  assert.deepStrictEqual(but(await s.check()), { open: 0, gone: 1, needs: 0 });
  await s.review({ scope: ['lib'] });
  assert.deepStrictEqual(but(await s.check()), { open: 0, gone: 0, needs: 0 });
  await s.recheck();
  assert.deepStrictEqual(but(await s.check()), { open: 0, gone: 0, needs: 0 });
});

test('a recheck after a review of one folder asks about the problem outside it, and only its answer closes it', async (t) => {
  const s = await setup(t);
  await s.review({ hole: 'web/pay.js' });
  await s.review({ scope: ['lib'] });
  s.write('web/pay.js', `// reworded\n${RUNS('pay')}`);
  s.commit();
  await s.recheck({ status: 'open', reason: 'another way still works' });
  assert.deepStrictEqual(but(await s.check()), OPEN);
  s.write('web/pay.js', "const { execFileSync } = require('child_process');\nfunction pay(t) {\n  return execFileSync('echo', [t.title]);\n}\nmodule.exports = { pay };\n");
  s.commit();
  await s.recheck({ status: 'fixed', reason: 'no shell any more', closing_line: { file: 'web/pay.js', line: 3, code: "return execFileSync('echo', [t.title]);" } });
  const r = await s.check();
  assert.deepStrictEqual([but(r), r.code[0]], [{ open: 0, gone: 1, needs: 0 }, 'partial'], 'the rest of the code is as unread as before');
});

test('a review of two folders together and one of this folder alone never close what only the other one found', async (t) => {
  const s = await setup(t);
  await s.review({ hole: 'web/pay.js' });
  assert.deepStrictEqual(but(await s.check()), OPEN);
  await s.both();
  assert.deepStrictEqual(but(await s.check()), OPEN, 'the review of both says nothing about it');
  await s.both({ hole: 'store/web/pay.js' });
  assert.deepStrictEqual(but(await s.check()), OPEN, 'found by both kinds of review is one problem');
  s.write('web/pay.js', 'module.exports = 1;\n');
  s.commit();
  await s.review();
  assert.deepStrictEqual(but(await s.check()), { open: 0, gone: 1, needs: 0 }, 'its code is gone, so it is over in both');
});

test('what only the review of two folders found stays open after a whole review of this one, also when no check ran between', async (t) => {
  const s = await setup(t);
  await s.both({ hole: 'store/web/pay.js' });
  await s.review();
  assert.deepStrictEqual(but(await s.check()), OPEN);
  await s.review({ scope: ['lib'] });
  assert.deepStrictEqual(but(await s.check()), OPEN);
  s.git('rm', '-q', 'web/pay.js');
  s.commit();
  assert.deepStrictEqual(but(await s.check()), OPEN, 'nobody looked yet');
  await s.review();
  assert.deepStrictEqual(but(await s.check()), { open: 0, gone: 1, needs: 0 });
});

test('a fix that a recheck confirmed is over, also when two more reviews ran before the next check', async (t) => {
  const s = await setup(t);
  await s.review({ hole: 'web/pay.js' });
  await s.check();
  s.write('web/pay.js', "const { execFileSync } = require('child_process');\nfunction pay(t) {\n  return execFileSync('echo', [t.title]);\n}\nmodule.exports = { pay };\n");
  s.commit();
  await s.recheck({ status: 'fixed', reason: 'no shell any more', closing_line: { file: 'web/pay.js', line: 3, code: "return execFileSync('echo', [t.title]);" } });
  await s.review();
  await s.both();
  assert.deepStrictEqual(but(await s.check()), { open: 0, gone: 1, needs: 0 });
});

test('a problem that a review of two folders found is told only under the folder it is in, and so is what was read', async (t) => {
  const s = await setup(t);
  await s.both({ hole: 'other/src/go.js' });
  const here = await s.check();
  assert.deepStrictEqual([but(here), here.code.slice(1)], [{ open: 0, gone: 0, needs: 0 }, [3, 3]], 'the part of the other folder does not count here');
  await s.review();
  assert.deepStrictEqual(but(await s.check()), { open: 0, gone: 0, needs: 0 });
  const other = health.addProject(path.join(path.dirname(s.root), 'other'), s.deps).project;
  const h = await health.checkProject(other, s.deps, { second: false });
  assert.deepStrictEqual(h.findings.filter((f) => f.rule === 'code:review').map((f) => f.file), ['src/go.js'], 'told there');
});

test('a folder inside a larger repository is told nothing from outside of it', async (t) => {
  const s = await setup(t);
  const web = health.addProject(path.join(s.root, 'web'), s.deps).project;
  const at = async () => { const h = await health.checkProject(web, s.deps, { second: false }); return [h.findings.filter((f) => f.rule === 'code:review').map((f) => f.file), h.gone]; };
  await s.both({ hole: 'store/lib/run.js' });
  assert.deepStrictEqual(await at(), [[], []]);
  s.write('web/pay.js', `${RUNS('pay')}// more\n`);
  s.commit();
  await s.both({ hole: 'store/web/pay.js' });
  assert.deepStrictEqual(await at(), [['pay.js'], []]);
});
