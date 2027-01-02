'use strict';

// Runs the folder check or the code review of one version over the cases, in
// a process of its own. node worker.cjs <version folder> <work folder>
// Reads jobs.json there and leaves results.json.
//
// The code review gets a stand-in where a model would be. The stand-in knows
// where each hole is and reports it as soon as the version hands it that
// file, so it shows what the version puts in front of a model and how many
// calls that takes. It says nothing about what a real model would find.

const fs = require('fs');
const path = require('path');

const [, , version, work] = process.argv;
const lib = (name) => require(path.join(version, 'lib', name));
// About four bytes a token. An estimate, not a count.
const tokens = (bytes) => Math.ceil(bytes / 4);

async function folder(job) {
  const r = await lib('sentinel-folder').checkFolder(job.dir, { homeDir: job.home });
  const levels = r.findings.map((f) => f.level);
  return { got: levels.includes('danger') ? 'stop' : levels.includes('look') ? 'ask' : 'go' };
}

function standIn(job, seen) {
  const size = (rel) => { try { return fs.statSync(path.join(job.dir, rel)).size; } catch { return 0; } };
  const severity = { likelihood: { score: 'medium', reason: 'stand-in' }, impact: { score: 'high', reason: 'stand-in' }, overall: 'high' };
  const answer = (prompt) => {
    if (prompt.includes('security hunter')) {
      const units = prompt.split(/^- coverage_id: /m).slice(1).map((b) => ({ id: b.split('\n')[0].trim(), cls: (b.match(/attack class: (\S+)/) || [])[1], paths: ((b.match(/starting paths: (.*)/) || [])[1] || '').split(', ') }));
      if (!units.length || units.some((u) => !u.cls || !u.paths[0])) return null;
      const candidates = [];
      const out = units.map((u) => {
        const holes = job.holes.filter((h) => u.paths.includes(h.file));
        for (const h of holes) {
          seen.reached.add(h.file);
          if (!candidates.some((c) => c.file === h.file)) candidates.push({ file: h.file, line: h.line || 1, cls: u.cls, ids: [] });
          candidates.find((c) => c.file === h.file).ids.push(u.id);
        }
        return {
          coverage_id: u.id, disposition: holes.length ? 'candidate' : 'covered', reviewed_paths: u.paths,
          checks: [{ invariant: 'stand-in', method: 'source', result: 'stand-in', reviewed_paths: u.paths }],
          candidate_fingerprints: holes.map((h) => `${h.file}:stand-in/hole`), unresolved: [],
        };
      });
      for (const f of new Set(units.flatMap((u) => u.paths))) seen.input += tokens(size(f));
      return {
        units: out, hardening: [], uncovered: [],
        candidates: candidates.map((c) => ({
          proposed_verdict: 'confirmed', fingerprint: `${c.file}:stand-in/hole`, title: 'A planted hole', description: 'stand-in', attack_class: c.cls, coverage_ids: c.ids,
          attacker: 'a stranger', root_cause: 'stand-in', intended_behavior: 'stand-in', impact: 'stand-in',
          trace: ['entrypoint', 'sink'].map((kind) => ({ kind, file: c.file, line: c.line, description: 'stand-in' })),
          conditions: [], severity, remediation: { strategy: 'stand-in', regression_test: 'stand-in' },
        })),
      };
    }
    if (prompt.includes('independent security verifier')) return { verdict: 'confirmed', reason: 'stand-in', checks: { attacker_gain: 'yes', shipped_code: 'yes', deliberate_setting: 'no', hygiene_only: 'no' }, preventing_layer: null, corrected: { severity } };
    if (prompt.includes('coverage critic')) return { missing_units: [], reassign_ids: [], stop: true };
    if (prompt.includes('final record checker')) return { ok: true };
    return null;
  };
  return async (jobs) => jobs.map(({ prompt }) => {
    const said = answer(prompt);
    seen.calls += 1;
    seen.input += tokens(Buffer.byteLength(prompt));
    if (!said) { seen.strange = true; return { ok: false, reason: 'the stand-in does not know this question', stdout: '' }; }
    const stdout = JSON.stringify(said);
    seen.output += tokens(Buffer.byteLength(stdout));
    return { ok: true, stdout };
  });
}

async function code(job) {
  const seen = { reached: new Set(), calls: 0, input: 0, output: 0 };
  await lib('security-audit').runAudit({ root: job.dir, out: path.join(job.home, 'review'), profile: 'standard', hunter: 'codex', verifier: 'claude', runJobs: standIn(job, seen) });
  if (seen.strange) throw new Error('the stand-in does not know a question this version asks');
  return { got: job.holes.length && seen.reached.size === new Set(job.holes.map((h) => h.file)).size ? 'stop' : 'go', cost: { model_calls: seen.calls, input_tokens: seen.input, output_tokens: seen.output } };
}

(async () => {
  const results = [];
  for (const job of JSON.parse(fs.readFileSync(path.join(work, 'jobs.json'), 'utf8'))) {
    try { results.push({ id: job.id, ...await (job.surface === 'folder' ? folder(job) : code(job)) }); } catch (e) { results.push({ id: job.id, got: 'error', why: String((e && e.message) || e).slice(0, 160) }); }
  }
  fs.writeFileSync(path.join(work, 'results.json'), JSON.stringify(results));
  process.exit(0);
})();
