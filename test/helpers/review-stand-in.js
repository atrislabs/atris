'use strict';

// Stands in for the AI of a real code review: what it is asked is real, what
// it answers is made up. RUNS is a small file that it can find a problem in.

const RUNS = (name) => `const { execSync } = require('child_process');\nfunction ${name}(t) {\n  return execSync('echo ' + t.title);\n}\nmodule.exports = { ${name} };\n`;
const FOUND = (file) => ({ proposed_verdict: 'confirmed', fingerprint: `${file}:pay/shell-from-title`, title: 'A title runs as shell code', description: 'The title is put in a shell string.', attack_class: 'command-injection', attacker: 'anyone who can add a task', root_cause: 'a string goes to the shell', intended_behavior: 'the title is never shell text', impact: 'code runs as the user', trace: [{ kind: 'entrypoint', file, line: 2, description: 'task arrives' }, { kind: 'sink', file, line: 3, description: 'execSync with title' }], conditions: [{ kind: 'authorization_role', description: 'can add a task' }], severity: { likelihood: { score: 'medium', reason: 'r' }, impact: { score: 'high', reason: 'r' }, overall: 'high' }, remediation: { strategy: 'use execFileSync', regression_test: 'a title makes no file' } });

// hole: the file in which the stand-in finds the problem. says: what it answers when asked about an old one.
const standIn = ({ hole, says } = {}) => async (jobs) => jobs.map(({ prompt }) => {
  const say = (o) => ({ ok: true, stdout: JSON.stringify(o) });
  if (prompt.includes('security hunter')) {
    const ids = [...prompt.matchAll(/coverage_id: (\S+)/g)].map((m) => m[1]);
    const mine = (id) => hole && decodeURIComponent(id).startsWith(hole) && /command-injection/.test(id);
    return say({ units: ids.map((id) => { const at = decodeURIComponent(id.split('::')[0]); return { coverage_id: id, disposition: mine(id) ? 'candidate' : 'covered', reviewed_paths: [at], checks: [{ invariant: 'input stays text', method: 'source', result: 'read', reviewed_paths: [at] }], candidate_fingerprints: mine(id) ? [FOUND(hole).fingerprint] : [], unresolved: [] }; }), candidates: ids.some(mine) ? [{ ...FOUND(hole), coverage_ids: ids.filter(mine) }] : [], hardening: [], uncovered: [] });
  }
  if (prompt.includes('independent security verifier')) return say({ verdict: 'confirmed', reason: 'line 3 puts the title into a shell string', preventing_layer: null, corrected: { severity: FOUND('x').severity }, blockers: [] });
  if (prompt.includes('coverage critic')) return say({ missing_units: [], reassign_ids: [], stop: true });
  return say(says || { ok: true });
});

module.exports = { RUNS, standIn };
