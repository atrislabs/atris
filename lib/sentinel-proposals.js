'use strict';

// A fix made by `atris sentinel fix`, put in front of a person in their Atris
// account. Their answer is a record. Nothing here merges, switches a branch or
// changes a file. After a yes the person gets the command to merge it, and only
// while the code is still what the fix was made for and what they said yes to.
//
// The lines a fix changes leave this computer only when the person switched
// that on, and never when they show a key or can not be read in full.
//
//   ~/.atris/sentinel/proposals.json   for each account and folder: what was
//                                      sent, what was answered, what came of it

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const health = require('./sentinel-health');
const consent = require('./sentinel-consent');
const cloud = require('./sentinel-cloud');
const record = require('./sentinel-record');
const { recordsOf } = require('./sentinel-open-findings');
const fix = require('./sentinel-fix');
const audit = require('./security-audit');
const { serverPlain } = require('./sentinel-server-plain');
const { cleanName } = require('./sentinel-folder-text');

const assets = () => require('./sentinel-assets');
const answer = (deps) => consent.readSettings({ homeDir: health.homeOf(deps) }).folders_online || {};
const file = (deps) => path.join(health.base(deps), 'proposals.json');
const readAll = (deps) => { try { return health.readJson(file(deps), {}) || {}; } catch { return {}; } };
// Only of what it is there now. Removed and added again it is a new one, and nothing of the old one is left there.
function notesOf(account, folder, deps) {
  const { asset } = assets().linkOf(folder, deps) || {};
  return Object.fromEntries(Object.entries((readAll(deps)[account] || {})[folder] || {}).filter(([, n]) => n.asset === asset));
}
function save(account, folder, notes, deps) {
  const all = readAll(deps);
  health.writeJson(file(deps), { ...all, [account]: { ...all[account], [folder]: notes } });
}

const MOST_BYTES = 64 * 1024; // what the server takes
const WAY = ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'core.quotePath=true'];
const git = (root, ...args) => fix.git(root, [...WAY, ...args], { allowFail: true });
const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=none', '--submodule=short', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/'];
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const isIn = (root, commit, other) => git(root, 'merge-base', '--is-ancestor', commit, other) !== null;
// The person's own branches. A fix branch is none of them.
const branches = (root, ...which) => (git(root, 'for-each-ref', '--format=%(refname:short)', ...which, 'refs/heads') || '').split('\n').filter((b) => b && !b.startsWith(fix.BRANCH_PREFIX));

const shown = (root, branch) => git(root, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);

// The branches of the person that hold this fix. home: the one it was made for,
// and then only that one counts, so a branch somebody put on the fix is not the
// code. Without one, the fix is in the code once no branch ends at its base.
function inCode(root, commit, base, home) {
  const at = branches(root, '--contains', commit);
  if (home && shown(root, home)) return at.filter((b) => b === home);
  return branches(root, '--points-at', base).length ? [] : at;
}

// What no person could see on a page: control characters and letters without a
// shape can hide what a line does.
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\uFFFD]|[^\P{Cc}\t\n]/u;
// The same look as at everything that leaves for an AI. Each line is read
// without the sign in front of it, which would hide a password from the rules.
function showsSecret(diff) {
  let inFile = false;
  const lines = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) inFile = false; else if (line.startsWith('@@ ')) inFile = true;
    if (!inFile) { if (cloud.strictSecretHit(line)) return true; } else lines.push(line.startsWith('@@ ') ? line.replace(/^@@ .*? @@ ?/, '') : line.slice(1));
  }
  return cloud.redactOutgoing(lines.join('\n')).hidden > 0;
}

// A fix branch as it is now. had: what was sent of it. stay: why its lines may
// not leave this computer.
function fixNow(p, rec, had, deps) {
  const root = p.path;
  const branch = fix.branchFor(rec);
  const commit = shown(root, branch);
  if (!commit) return null;
  const [, ...parents] = (git(root, 'rev-list', '--parents', '-n', '1', commit) || '').split(' ');
  const [base] = parents;
  if (!base) return null;
  const same = Boolean(had) && had.commit === commit && had.base === base;
  const home = same && had.home && shown(root, had.home) ? had.home : '';
  const inside = inCode(root, commit, base, home);
  if (inside.length) return { branch, commit, base, merged: inside };
  const diff = git(root, ...DIFF, base, commit, '--');
  if (!diff) return null;
  // One change on top of the person's code. With more on the branch a page would
  // show the last one, and a merge would bring them all.
  // A base that is on no branch of theirs any more is fine when git noted that
  // this branch began there: then only their code moved on.
  const single = parents.length === 1 && (branches(root, '--contains', base).length > 0 || reflog(root, branch).at(-1) === base);
  let stay = '';
  if (!single) stay = 'its branch holds more than the one change Sentinel made';
  else if (/^-\t-\t/m.test(git(root, ...DIFF, '--numstat', base, commit, '--') || '') || UNSEEN.test(diff.replace(/\r$/gm, ''))) stay = 'part of it can not be shown as text';
  else if (showsSecret(diff)) stay = 'a line in it looks like a password or a key';
  else if (Buffer.byteLength(diff) > MOST_BYTES) stay = 'it is too long to read on a page';
  const ends = branches(root, '--points-at', base);
  const here = git(root, 'symbolic-ref', '--short', '-q', 'HEAD');
  const current = home ? ends.filter((b) => b === home) : ends.includes(here) ? [here] : ends;
  return { branch, commit, base, diff, sha: sha256(diff), stay, single, current, here, tested: current.length > 0 && ((same && had.tested) || wasProven(root, rec, { branch, commit, base }, deps)) };
}

const reflog = (root, branch) => (git(root, 'reflog', 'show', '--format=%H', `refs/heads/${branch}`, '--') || '').split('\n');
// `atris sentinel fix` runs the new test without and with the change, and only
// then commits. So what it tested is the one commit its branch ever had, which
// git notes for each branch, and it wrote down after that commit that the fix of
// this finding is ready. A commit changed later is another one. No note, no proof.
function wasProven(root, rec, { branch, commit, base }, deps) {
  if (reflog(root, branch).join() !== `${commit},${base}`) return false;
  try {
    const made = Number(git(root, 'show', '-s', '--format=%ct', commit)) * 1000;
    const entries = record.readEntries(record.recordPath(root, { recordHome: deps.recordHome, homeDir: deps.homeDir }));
    const last = entries.filter((e) => e.kind === 'fix' && (e.findings || []).some((f) => f.id === idOf(rec) && f.status === 'fix_prepared')).at(-1);
    return Boolean(last) && Date.parse(last.at) >= made;
  } catch { return false; }
}

// The same id the reviews in the account have.
const idOf = ({ fingerprint }) => health.findingId(fingerprint);

// Plain sentences only. Words an AI wrote go along when they hold no code and no secret.
function plain(text, other, max = 300) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s && cloud.plain(s, max) === s && serverPlain(s) ? s : other;
}
const sentence = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);

function proposalOf(asset, rec, now) {
  const does = plain((rec.remediation || {}).summary, '');
  return {
    asset_id: asset,
    fingerprint: idOf(rec),
    severity: ['critical', 'high', 'medium', 'low'].find((s) => s === (rec.severity || {}).overall) || ((rec.severity || {}).overall ? 'low' : 'medium'),
    found_by: 'code',
    title: plain(rec.title, 'A problem that the last AI review confirmed'),
    evidence: `${sentence(plain(rec.description || rec.summary, 'An AI review found this problem and a second look confirmed it', 1000))} ${now.tested ? 'A new test failed on the old code and passes with this change.' : 'This change was not tested on the code as it is now.'}`,
    impact: sentence(plain(rec.impact, 'The review on the computer says what can come of it', 1000)),
    why: sentence(does || 'The change takes away what the problem needs. Read the lines to see how'),
    branch: now.branch, commit: now.commit, base_commit: now.base, diff: now.diff, tests: now.tested ? 'passed' : 'not_run',
  };
}

// The newest review of this folder alone, or null.
function reviewOf(p) {
  const last = fs.existsSync(path.join(p.path, '.git')) ? audit.latestReview(p.path) : null;
  return last && !last.system && last.meta && !audit.sourceWarning(last.meta) ? { ...last, records: recordsOf(last) } : null;
}
// Only a repository that is the protected folder itself, so no line from
// outside of it is read or sent.
function isWhole(p) {
  const top = fs.existsSync(path.join(p.path, '.git')) && git(p.path, 'rev-parse', '--show-toplevel');
  try { return Boolean(top) && fs.realpathSync(top) === fs.realpathSync(p.path); } catch { return false; }
}

const waits = (n) => Boolean(n) && n.status === 'approved' && (n.verified || {}).outcome !== 'closed';

// Every fix of a folder that may be read: { p, rec, now, had }.
function fixesOf(p, account, deps) {
  if (assets().held(p.id, deps) || !isWhole(p)) return [];
  const last = reviewOf(p);
  const notes = notesOf(account, p.id, deps);
  return ((last && last.records) || []).filter((r) => r && (r.verdict === 'confirmed' || waits(notes[idOf(r)]))).flatMap((rec) => { const had = notes[idOf(rec)]; const now = fixNow(p, rec, had, deps); return now ? [{ p, rec, now, had }] : []; });
}
const keyOf = (now) => sha256([now.commit, now.base, now.sha, now.tested].join(' '));
const isNews = ({ rec, now, had }) => rec.verdict === 'confirmed' && !now.merged && !now.stay && !(had && (had.key === keyOf(now) || had.refused === keyOf(now) || (had.status === 'rejected' && had.sha === now.sha)));
const linked = (account, deps) => health.readProjects(deps).projects.filter((p) => assets().linkOf(p.id, deps));
const sent = (account, deps) => linked(account, deps).flatMap((p) => Object.entries(notesOf(account, p.id, deps)).map(([finding, n]) => ({ p, finding, n })));

// Whether there is anything to ask or to send.
function wanted(deps) {
  const { account, fixes } = answer(deps);
  if (!account) return false;
  return sent(account, deps).some(({ n }) => n.status === 'waiting' || waits(n)) || (Boolean(fixes) && linked(account, deps).some((p) => fixesOf(p, account, deps).some(isNews)));
}

async function sync(account, call, deps) {
  let problem = '';
  const put = (folder, finding, n) => save(account, folder, { ...notesOf(account, folder, deps), [finding]: n }, deps);
  if (sent(account, deps).some(({ n }) => n.status === 'waiting')) {
    const r = await call('GET', 'proposals');
    if (!r.ok || !Array.isArray(r.json.proposals)) return r.no || 'the answer of Atris could not be read';
    for (const { p, finding, n } of sent(account, deps)) {
      const now = r.json.proposals.find((x) => x && String(x.id) === n.id);
      if (!now || n.status !== 'waiting' || !['approved', 'rejected'].includes(now.status)) continue;
      // A yes is for exactly what was sent from here.
      const same = now.commit === n.commit && now.diff_sha256 === n.sha && now.base_commit === n.base;
      put(p.id, finding, { ...n, status: now.status === 'approved' && !same ? 'mismatch' : now.status, reviewer: cleanName(now.reviewer, 80), note: cleanName(now.note, 300) });
    }
  }
  if (answer(deps).fixes) {
    for (const p of linked(account, deps)) for (const one of fixesOf(p, account, deps).filter(isNews)) {
      const { rec, now } = one;
      if (!answer(deps).fixes || assets().held(p.id, deps)) break; // switched off or paused while the last one left
      const r = await call('POST', 'proposals', proposalOf(assets().linkOf(p.id, deps).asset, rec, now));
      const what = { asset: assets().linkOf(p.id, deps).asset, title: cleanName(rec.title, 200), fingerprint: rec.fingerprint, commit: now.commit, base: now.base, sha: now.sha, branch: now.branch, home: now.current[0] || '', tested: now.tested, looks: looksAt(rec) };
      if (r.ok && r.json.id && (!r.json.diff_sha256 || r.json.diff_sha256 === now.sha)) put(p.id, idOf(rec), { ...what, id: String(r.json.id), key: keyOf(now), status: 'waiting' });
      else if (r.status === 413 || r.status === 422) put(p.id, idOf(rec), { ...what, refused: keyOf(now), status: 'stays' });
      else { problem = r.no || 'Atris saved a fix other than the one that was sent'; if (!r.status || r.status >= 500) return problem; }
    }
  }
  for (const { p, finding, n } of sent(account, deps).filter((x) => x.n.status === 'approved')) {
    if (assets().held(p.id, deps) || !isWhole(p)) continue;
    if (!inCode(p.path, n.commit, n.base, n.home).length) { // not in the code yet, so looks from before it count for nothing
      const rec = ((reviewOf(p) || {}).records || []).find((r) => r && r.fingerprint === n.fingerprint);
      if (rec && looksAt(rec) !== n.looks) put(p.id, finding, { ...n, looks: looksAt(rec) });
      continue;
    }
    if (!n.merged) {
      const r = await call('POST', `proposals/${encodeURIComponent(n.id)}/merged`);
      if (!r.ok) { problem = r.no; continue; }
      n.merged = true;
      put(p.id, finding, n);
    }
    const v = verdictOf(p, n);
    // The review speaks through the check that told of it, and only through one that Atris has.
    const { last } = assets().linkOf(p.id, deps);
    if (!v || v.checked_at === (n.verified || {}).checked_at || !last || last.started_at < v.checked_at || last.check_id === n.refusedCheck) continue;
    const r = await call('POST', `proposals/${encodeURIComponent(n.id)}/verification`, { outcome: v.outcome, commit: v.commit, check_id: last.check_id, reviewed_at: v.checked_at });
    if (r.ok) put(p.id, finding, { ...n, verified: v }); else if (r.status === 409) put(p.id, finding, { ...n, refusedCheck: last.check_id }); else problem = r.no; // 409: from before the yes, so it proves nothing. the next check may
  }
  return problem;
}

// How often somebody looked at this finding again. A review that only carried it along adds none.
const looksAt = (rec) => (rec.verified_by || []).length;

// Merged is not fixed. Only a review that read the person's code with this fix
// in it and looked at this problem again can say. Anything less says nothing.
function verdictOf(p, n) {
  if (!isWhole(p)) return null;
  const last = reviewOf(p);
  const ref = (last && last.meta.source_ref) || {};
  if (!ref.commit || ref.dirty !== false || last.meta.run_status !== 'complete' || !isIn(p.path, n.commit, ref.commit) || !inCode(p.path, n.commit, n.base, n.home).some((b) => isIn(p.path, ref.commit, `refs/heads/${b}`))) return null;
  const rec = last.records.find((r) => r && r.fingerprint === n.fingerprint);
  const outcome = rec && (rec.verdict === 'fixed' ? 'closed' : rec.verdict === 'confirmed' && looksAt(rec) > n.looks ? 'still_open' : '');
  return outcome ? { outcome, commit: ref.commit, checked_at: last.meta.finished_at } : null;
}

// What the person should know or do about the fixes, as lines for a terminal.
function lines(deps) {
  const { account, fixes } = answer(deps);
  const L = [];
  for (const p of health.readProjects(deps).projects) {
    const at = `git -C ${assets().quote(p.path)}`;
    const notes = account ? notesOf(account, p.id, deps) : {};
    const all = fixesOf(p, account, deps);
    for (const { rec, now, had } of all) {
      const name = `the fix for "${cleanName(rec.title, 120)}" in ${cleanName(p.name)}`;
      const look = `look at it here: ${at} diff ${now.base}..${now.commit}`;
      const again = `make it again: ${at} branch -D ${now.branch}, then atris sentinel fix ${fix.shortId(rec.fingerprint)} ${assets().quote(p.path)}`;
      const yes = had && had.status === 'approved' && had.commit === now.commit;
      if (now.merged) {
        const v = verdictOf(p, yes ? had : { commit: now.commit, base: now.base, fingerprint: rec.fingerprint, looks: looksAt(rec) });
        if (!v) L.push(`  ${name} is in your code (${now.merged[0]}). nobody checked yet if that closed it. this does, with your own AI: atris sentinel recheck ${assets().quote(p.path)}`);
        else if (v.outcome === 'closed' && yes) L.push(`  ${name} is in your code (${now.merged[0]}), and the last review calls it closed. your Atris account says so after the next check that arrives there`);
        else if (v.outcome === 'still_open') L.push(`  ${name} is in your code, and the last review still found the problem.`);
      } else if (had && had.status === 'rejected' && had.sha === now.sha) L.push(`  ${name} was turned down${had.reviewer ? ` by ${had.reviewer}` : ''}. to delete it: ${at} branch -D ${now.branch}`);
      else if (had && had.status === 'mismatch' && had.key === keyOf(now)) L.push(`  ${name}: the yes in your account is for another change, so it does not count. ${look}`);
      else if (!now.single) L.push(`  ${name} stays on this computer, because ${now.stay}. ${again}`);
      else if (!now.current.length) L.push(`  ${name} was made for an older version of your code, so nothing should be merged. ${again}`);
      else if (now.stay || (had && had.refused === keyOf(now))) { if (account) L.push(`  ${name} stays on this computer, because ${now.stay || 'Atris did not take it'}. ${look}`); } else if (yes && had.sha === now.sha && had.base === now.base && now.tested) {
        L.push(`  ${had.reviewer || 'somebody'} said yes to ${name}. nothing was merged. to take it${now.here === now.current[0] ? '' : `, go to ${now.current[0]} first`}:`, `    ${at} merge --ff-only ${now.commit}`);
      } else if (yes) L.push(`  ${name} is not what was said yes to any more. ${again}`);
      else if (had && had.status === 'waiting' && had.key === keyOf(now)) L.push(now.tested ? `  ${name} waits for your answer: ${assets().pageUrl()}` : `  ${name} was changed after its tests ran, so nobody can say yes to it. ${again}`);
      else if (account && !fixes) L.push(`  ${name} was not sent, because you did not switch that on. ${look}`);
    }
    for (const [finding, n] of Object.entries(notes)) {
      if (n.status === 'approved' && (n.verified || {}).outcome === 'closed' && !n.said && !all.some((x) => idOf(x.rec) === finding)) {
        L.push(`  the fix for "${n.title}" in ${cleanName(p.name)} is in your code, and a review after that found the problem closed.`);
        save(account, p.id, { ...notesOf(account, p.id, deps), [finding]: { ...n, said: true } }, deps);
      }
    }
  }
  return L;
}

module.exports = { lines, sync, wanted };
