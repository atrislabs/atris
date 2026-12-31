'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Self-contained focused regression files run together here. Each block is one
// former one-file regression: same assertions, without a Node process per file.

// ---- test/agents--mission-label.test.js ----
{
const { missionLabel } = require('../commands/agents');

test('missionLabel formats the objective with its number and four meaningful words', () => {
  assert.strictEqual(missionLabel({
    n: 7,
    objective: 'Please fix the broken login screen before release',
    slug: 'ignored-slug',
    id: 'ignored-id',
  }), '#7 fix broken login screen');
  assert.strictEqual(missionLabel({ objective: 'Repair LOGIN, and retry!' }), 'repair login retry');
});

test('missionLabel falls back from an empty objective to the slug and then the id', () => {
  assert.strictEqual(missionLabel({
    objective: '', slug: 'repair-login-screen', id: 'ignored-id',
  }), 'repair login screen');
  assert.strictEqual(missionLabel({ objective: '', slug: '', id: 'mission-42' }), 'mission 42');
});

test('missionLabel handles missing missions and records with no meaningful words', () => {
  assert.strictEqual(missionLabel(null), null);
  assert.strictEqual(missionLabel(undefined), null);
  assert.strictEqual(missionLabel({}), 'unknown');
  assert.strictEqual(missionLabel({ n: 3, objective: 'the and to' }), '#3');
  assert.strictEqual(missionLabel({
    objective: '!!!', id: 'mission-abcdefgh',
  }), 'abcdefgh');
});
}

// ---- test/api-key--list-keys.test.js ----
{
const { listKeys } = require('../commands/api-key');

test('listKeys formats wrapped keys in order with exact spacing', () => {
  assert.strictEqual(listKeys({ keys: [
    { id: 'key-1', name: 'build', api_key: 'ak_first' },
    { id: 'key-2', name: 'deploy', api_key_prefix: 'ak_second' },
    { id: 'key-3', name: 'local' },
  ] }), 'key-1  build  ak_first\nkey-2  deploy  ak_second\nkey-3  local');
});

test('listKeys accepts a bare array and falls back to legacy fields and labels', () => {
  assert.strictEqual(listKeys([
    { agent_id: 'agent-1', label: 'legacy', api_key_prefix: 'ak_legacy' },
    { agent_id: 'agent-2', agent_name: 'worker' },
    { id: 'key-3' },
    {},
  ]), 'agent-1  legacy  ak_legacy\nagent-2  worker\nkey-3  api key\n  api key');
});

test('listKeys prefers primary fields over legacy aliases', () => {
  assert.strictEqual(listKeys({ keys: [{
    id: 'primary', agent_id: 'legacy',
    name: 'chosen', label: 'alternate', agent_name: 'old',
    api_key: 'ak_primary', api_key_prefix: 'ak_alternate',
  }] }), 'primary  chosen  ak_primary');
  assert.strictEqual(listKeys([{ id: '', name: '', api_key: '',
    agent_id: 'fallback', label: 'backup', api_key_prefix: 'ak_backup',
  }]), 'fallback  backup  ak_backup');
});

test('listKeys returns the empty message for missing, empty, or unsupported input', () => {
  assert.strictEqual(listKeys(), 'no api keys yet.');
  for (const input of [null, {}, [], { keys: [] }, { keys: {} },
    { keys: 'invalid' }, 'invalid', 0, false]) {
    assert.strictEqual(listKeys(input), 'no api keys yet.');
  }
});
}

// ---- test/apply-gate--apply-slug.test.js ----
{
const { applySlug } = require('../lib/apply-gate');

test('applySlug lowercases text and collapses separators', () => {
  assert.strictEqual(applySlug('  Apply THIS: release_42 / notes!  '), 'apply-this-release-42-notes');
  assert.strictEqual(applySlug('already-a-slug-123'), 'already-a-slug-123');
});

test('applySlug limits normalized output to 48 characters', () => {
  assert.strictEqual(applySlug('A'.repeat(60)), 'a'.repeat(48));
  assert.strictEqual(applySlug('A'.repeat(47) + ' B'), 'a'.repeat(47) + '-');
  assert.strictEqual(applySlug('A'.repeat(48)), 'a'.repeat(48));
});

test('applySlug falls back to query when no slug characters remain', () => {
  for (const input of [undefined, null, '', '   ', '!!!___---', '你好']) {
    assert.strictEqual(applySlug(input), 'query');
  }
});

test('applySlug coerces truthy non-string values before normalization', () => {
  assert.strictEqual(applySlug(12345), '12345');
  assert.strictEqual(applySlug(true), 'true');
  assert.strictEqual(applySlug(0), 'query');
});
}

// ---- test/auto-accept-certified--denied-tag-of.test.js ----
{
const { deniedTagOf } = require('../lib/auto-accept-certified');

test('deniedTagOf returns each protected tag and normalizes case and whitespace', () => {
  for (const tag of ['billing', 'money', 'payments', 'deploy', 'feedback', 'security', 'customer', 'external']) {
    assert.strictEqual(deniedTagOf({ tag }), tag);
    assert.strictEqual(deniedTagOf({ tag: `  ${tag.toUpperCase()}\t` }), tag);
  }
});

test('deniedTagOf matches separated words and a trailing plural s', () => {
  assert.strictEqual(deniedTagOf({ tag: 'infra-deploys' }), 'deploy');
  assert.strictEqual(deniedTagOf({ tag: 'support_customers' }), 'customer');
  assert.strictEqual(deniedTagOf({ tag: 'ui/payments:review' }), 'payments');
  assert.strictEqual(deniedTagOf({ tag: 'payment' }), 'payments');
  // Multiple matches follow the protected-tag order, rather than text order.
  assert.strictEqual(deniedTagOf({ tag: 'external-deploy-billing' }), 'billing');
});

test('deniedTagOf rejects partial words and does not strip multiple plural suffixes', () => {
  for (const tag of ['deployment', 'prebilling', 'security2', 'deployss', 'docs']) {
    assert.strictEqual(deniedTagOf({ tag }), null, tag);
  }
});

test('deniedTagOf returns null for absent or empty tags', () => {
  for (const task of [undefined, null, {}, { tag: undefined }, { tag: null }, { tag: '' }, { tag: ' \t\n' }]) {
    assert.strictEqual(deniedTagOf(task), null);
  }
  assert.strictEqual(deniedTagOf({ title: 'billing', metadata: { tag: 'deploy' } }), null);
});
}

// ---- test/auto-accept-certified--is-agent-certified.test.js ----
{
const { isAgentCertified, AGENT_CERTIFICATION_REVIEW_PASSES } = require('../lib/auto-accept-certified');

test('certification bar is two review passes', () => {
  assert.strictEqual(AGENT_CERTIFICATION_REVIEW_PASSES, 2);
});

test('an empty task is not certified', () => {
  assert.strictEqual(isAgentCertified({}), false);
  assert.strictEqual(isAgentCertified({ metadata: null, review: null }), false);
  assert.strictEqual(isAgentCertified({ metadata: {}, review: {} }), false);
});

test('metadata.agent_certified true certifies', () => {
  assert.strictEqual(isAgentCertified({ metadata: { agent_certified: true } }), true);
});

test('review.agent_certified true certifies', () => {
  assert.strictEqual(isAgentCertified({ review: { agent_certified: true } }), true);
});

test('agent_certified must be the boolean true, not a truthy lookalike', () => {
  assert.strictEqual(isAgentCertified({ metadata: { agent_certified: 'true' } }), false);
  assert.strictEqual(isAgentCertified({ metadata: { agent_certified: 1 } }), false);
  assert.strictEqual(isAgentCertified({ review: { agent_certified: 'yes' } }), false);
  assert.strictEqual(isAgentCertified({ metadata: { agent_certified: false } }), false);
});

test('either flag is enough when the other says no', () => {
  assert.strictEqual(
    isAgentCertified({ metadata: { agent_certified: false }, review: { agent_certified: true } }),
    true,
  );
  assert.strictEqual(
    isAgentCertified({ metadata: { agent_certified: true }, review: { agent_certified: false } }),
    true,
  );
});

test('handoff.native_goal_status agent_certified certifies', () => {
  const task = { review: { handoff: { native_goal_status: 'agent_certified' } } };
  assert.strictEqual(isAgentCertified(task), true);
});

test('other handoff statuses and malformed handoffs do not certify', () => {
  assert.strictEqual(isAgentCertified({ review: { handoff: { native_goal_status: 'in_progress' } } }), false);
  assert.strictEqual(isAgentCertified({ review: { handoff: { native_goal_status: 'AGENT_CERTIFIED' } } }), false);
  assert.strictEqual(isAgentCertified({ review: { handoff: {} } }), false);
  assert.strictEqual(isAgentCertified({ review: { handoff: null } }), false);
  assert.strictEqual(isAgentCertified({ review: { handoff: 'agent_certified' } }), false);
  assert.strictEqual(isAgentCertified({ review: { handoff: ['agent_certified'] } }), false);
});

test('two review passes certify, one does not', () => {
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: 1 } }), false);
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: 2 } }), true);
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: 7 } }), true);
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: 0 } }), false);
});

test('review pass count falls back to the review block', () => {
  assert.strictEqual(isAgentCertified({ review: { agent_review_pass_count: 2 } }), true);
  assert.strictEqual(isAgentCertified({ review: { agent_review_pass_count: 1 } }), false);
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: null }, review: { agent_review_pass_count: 3 } }), true);
});

test('metadata pass count wins over the review block, even when it is zero', () => {
  const task = { metadata: { agent_review_pass_count: 0 }, review: { agent_review_pass_count: 5 } };
  assert.strictEqual(isAgentCertified(task), false);
  const high = { metadata: { agent_review_pass_count: 4 }, review: { agent_review_pass_count: 0 } };
  assert.strictEqual(isAgentCertified(high), true);
});

test('pass counts are coerced as numbers and junk counts as zero', () => {
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: '2' } }), true);
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: '1' } }), false);
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: 'many' } }), false);
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: NaN } }), false);
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: Infinity } }), false);
  assert.strictEqual(isAgentCertified({ metadata: { agent_review_pass_count: -3 } }), false);
});

test('a task with no certification signals but unrelated fields stays uncertified', () => {
  const task = {
    id: 'task-1',
    status: 'review',
    metadata: { verify: 'npm test', latest_agent_proof: 'ran the suite' },
    review: { approval_status: 'pending', proof: 'looks good' },
  };
  assert.strictEqual(isAgentCertified(task), false);
});

test('a missing task throws instead of quietly returning false', () => {
  assert.throws(() => isAgentCertified(undefined), TypeError);
  assert.throws(() => isAgentCertified(null), TypeError);
});
}

// ---- test/auto-accept-certified--verify-runnability.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyRunnability } = require('../lib/auto-accept-certified');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-runnability-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('allowed commands and chains return null without executing them', (t) => {
  const root = workspace(t);
  const marker = path.join(root, 'executed');
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts', 'check.js'),
    "require('node:fs').writeFileSync('executed', 'ran');\n");

  for (const verify of [
    'node scripts/check.js',
    '  node --check scripts/check.js  ',
    'node --check scripts/check.js && node --test test/example.test.js',
    'node --test --test-name-pattern "normal case|edge case" test/example.test.js',
  ]) {
    assert.strictEqual(verifyRunnability({ workspace_root: root, metadata: { verify } }), null, verify);
  }
  assert.strictEqual(fs.existsSync(marker), false);
});

test('absent, empty, and whitespace-only metadata commands report no command', (t) => {
  const root = workspace(t);
  for (const metadata of [undefined, null, {}, { verify: '' }, { verify: ' \t\n ' }]) {
    assert.strictEqual(verifyRunnability({ workspace_root: root, metadata }), 'no_verify_command');
  }
});

test('unsafe commands and malformed chains are rejected', (t) => {
  const root = workspace(t);
  for (const verify of [
    'echo hello',
    'node --check ../outside.js',
    'node --check scripts/check.js | cat',
    'node --check scripts/check.js &&',
    'node --test --test-name-pattern',
  ]) {
    assert.strictEqual(verifyRunnability({ workspace_root: root, metadata: { verify } }),
      'verify_command_not_allowed', verify);
  }
});

test('rewritten commands distinguish missing files from files present in the workspace', (t) => {
  const root = workspace(t);
  const task = {
    workspace_root: root,
    metadata: { verify: `cd ${root} && node --check scripts/check.js` },
  };
  assert.strictEqual(verifyRunnability(task), 'verify_only_on_agent_branch');

  fs.mkdirSync(path.join(root, 'scripts'));
  // Invalid JavaScript is still runnable: this function checks paths, not syntax.
  fs.writeFileSync(path.join(root, 'scripts', 'check.js'), 'invalid javascript {');
  assert.strictEqual(verifyRunnability(task), null);

  task.metadata.verify = `cd ${root}/nested && node --check check.js`;
  assert.strictEqual(verifyRunnability(task), 'verify_only_on_agent_branch');
  fs.mkdirSync(path.join(root, 'nested'));
  fs.writeFileSync(path.join(root, 'nested', 'check.js'), '');
  assert.strictEqual(verifyRunnability(task), null);
});
}

// ---- test/autoland--dejargon.test.js ----
{
const { dejargon } = require('../lib/autoland');

test('dejargon turns flags, snake_case and camelCase into plain words', () => {
  assert.strictEqual(dejargon('run it with --dry-run'), 'run it with dry run');
  assert.strictEqual(dejargon('the mission_ready queue is stuck'), 'the mission ready queue is stuck');
  assert.strictEqual(dejargon('fix mergeConflict handling'), 'fix merge Conflict handling');
  assert.strictEqual(dejargon('MAX_RETRY_COUNT was too low'), 'MAX RETRY COUNT was too low');
  assert.strictEqual(dejargon('parseHTTPResponse2 failed'), 'parse HTTPResponse2 failed');
});

test('dejargon leaves already plain text alone', () => {
  assert.strictEqual(dejargon('Landing is faster now because checks run once.'), 'Landing is faster now because checks run once.');
  assert.strictEqual(dejargon('a -- b and a - b'), 'a -- b and a - b');
});

test('dejargon strips CLI ticket ids unless preserveTickets is exactly true', () => {
  assert.strictEqual(dejargon('CLI-1234 add a retry'), 'add a retry');
  assert.strictEqual(dejargon('add a retry (CLI-77) today'), 'add a retry today');
  assert.strictEqual(dejargon('CLI-1234 add a retry', { preserveTickets: true }), 'CLI-1234 add a retry');
  assert.strictEqual(dejargon('CLI-1234 add a retry', { preserveTickets: 'true' }), 'add a retry');
  assert.strictEqual(dejargon('CLI-1234 add a retry', { preserveTickets: false }), 'add a retry');
  assert.strictEqual(dejargon('CLI-1234 add a retry', {}), 'add a retry');
});

test('dejargon only strips ids shaped like CLI-digits', () => {
  assert.strictEqual(dejargon('BCK-1234 stays'), 'BCK-1234 stays');
  assert.strictEqual(dejargon('CLI-abc stays'), 'CLI-abc stays');
});

test('dejargon collapses whitespace and trims the ends', () => {
  assert.strictEqual(dejargon('   too   many \t spaces\n here  '), 'too many spaces here');
  assert.strictEqual(dejargon('first line\nsecond_line'), 'first line second line');
});

test('dejargon returns an empty string for empty and missing input', () => {
  assert.strictEqual(dejargon(''), '');
  assert.strictEqual(dejargon('   '), '');
  assert.strictEqual(dejargon(), '');
  assert.strictEqual(dejargon(null), '');
  assert.strictEqual(dejargon(undefined), '');
  assert.strictEqual(dejargon('CLI-5'), '');
});

test('dejargon turns non-string input into text instead of throwing', () => {
  assert.strictEqual(dejargon(42), '42');
  assert.strictEqual(dejargon(['a_b', 'cD']), 'a b,c D');
  assert.strictEqual(dejargon(0), '');
});

test('dejargon is stable when run twice', () => {
  const once = dejargon('CLI-9 ship --force-push for mission_ready checkMerge');
  assert.strictEqual(once, 'ship force push for mission ready check Merge');
  assert.strictEqual(dejargon(once), once);
});
}

// ---- test/autoland--digest-line.test.js ----
{
const { digestLine } = require('../lib/autoland');

// digestLine only formats its argument: no files, environment, or dates are used.
test('prefers the result and keeps only its first sentence', () => {
  assert.strictEqual(digestLine({
    result: 'Completed: Reports load faster so users save time. More detail follows.',
    happened: 'Search is simpler because filters are clearer.',
    title: 'Exports are safer because checks catch errors.',
  }), 'reports load faster so users save time');
});

test('uses a clear landing sentence when the result contains jargon', () => {
  assert.strictEqual(digestLine({
    result: 'Updated cache_state for all users.',
    happened: 'COMPLETED: Reports load faster so users save time. Extra detail.',
    title: 'Exports are safer because checks catch errors.',
  }), 'reports load faster so users save time');
});

test('falls back from a short result and clarifies the mission title', () => {
  assert.strictEqual(digestLine({
    result: 'Done.',
    happened: 'Reports load faster so users save time.',
  }), 'reports load faster so users save time');
  assert.strictEqual(digestLine({
    result: 'Done.',
    happened: 'Updated cache_state successfully.',
    title: 'Mission XP: Safer cache_state checks prevent errors.',
  }), 'safer cache state checks prevent errors');
});

test('returns an empty line for missing or unexplained content', () => {
  assert.strictEqual(digestLine({}), '');
  assert.strictEqual(digestLine({ result: '', happened: '', title: '' }), '');
  assert.strictEqual(digestLine({ title: 'Update reports' }), '');
});

test('closes a long result at a clause within the length budget', () => {
  assert.strictEqual(digestLine({
    result: `Reports load faster so users save time when reviewing the full history of their purchases, ${'with detailed records '.repeat(10)}`,
  }), 'reports load faster so users save time when reviewing the full history of their purchases');
});
}

// ---- test/autoland--has-agent-jargon.test.js ----
{
const { hasAgentJargon } = require('../lib/autoland');

test('hasAgentJargon detects each supported jargon form in a sentence', () => {
  for (const text of [
    'The agent_certified result is ready.',
    'Read the landingResult now.',
    'Run with --dry-run first.',
    'The work belongs to CLI-123.',
    'Version v2_result is ready.',
  ]) {
    assert.strictEqual(hasAgentJargon(text), true, text);
    // Repeated calls must not retain a regular expression cursor.
    assert.strictEqual(hasAgentJargon(text), true, text);
  }
});

test('hasAgentJargon accepts plain language and respects token boundaries and case', () => {
  for (const text of [
    'People can review the result faster because the summary is clearer.',
    'A well-written result saves time.',
    'Shoppers on iPhone, iOS and macOS can pay through eBay.',
    'CLI tools help people.',
    'cli-123',
    'XCLI-1234Y',
    'UPPER_CASE',
    'word_',
    '--123',
  ]) {
    assert.strictEqual(hasAgentJargon(text), false, text);
  }
  assert.strictEqual(hasAgentJargon('(CLI-123)'), true);
  assert.strictEqual(hasAgentJargon('plain words'), false);
});

test('hasAgentJargon handles empty and coerced inputs', () => {
  for (const value of [undefined, null, '', '   \n\t', false, 0, 123]) {
    assert.strictEqual(hasAgentJargon(value), false);
  }
  assert.strictEqual(hasAgentJargon({ toString: () => 'agent_result' }), true);
  assert.throws(() => hasAgentJargon(Object.create(null)), TypeError);
});
}

// ---- test/autoland--heartbeat-liveness.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { heartbeatLiveness } = require('../lib/autoland');

// Liveness asks the scheduler. A saved flag in the policy file is ignored:
// it said "installed" for jobs someone had deleted. Every runner here is a
// fake; the real crontab and launchctl are never asked.
function runner(table) {
  return (cmd) => {
    if (cmd !== 'crontab') throw new Error(`unexpected ${cmd}`);
    if (table === null) return { status: 1, stdout: '', stderr: 'crontab: permission denied' };
    return { status: 0, stdout: table, stderr: '' };
  };
}

const root = '/tmp/some-project';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-liveness-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const on = (platform, table) => ({ platform, homeDir: home, uid: 501, spawn: runner(table) });

test('heartbeatLiveness reports a live crontab line as installed and its absence as not installed', () => {
  assert.strictEqual(heartbeatLiveness(root, on('linux', '14 * * * * tick # ATRIS_AUTOLAND_SOME_PROJECT\n')), true);
  assert.strictEqual(heartbeatLiveness(root, on('linux', '0 5 * * * other\n')), false);
  assert.strictEqual(heartbeatLiveness(root, on('darwin', '0 5 * * * other\n')), false);
});

test('heartbeatLiveness returns unknown when the crontab cannot be read', () => {
  assert.strictEqual(heartbeatLiveness(root, on('linux', null)), null);
  assert.strictEqual(heartbeatLiveness(root, on('darwin', null)), null);
});

test('heartbeatLiveness does not count commented or look-alike lines', () => {
  assert.strictEqual(heartbeatLiveness(root, on('linux', '# 14 * * * * tick # ATRIS_AUTOLAND_SOME_PROJECT\n')), false);
  assert.strictEqual(heartbeatLiveness(root, on('linux', '14 * * * * tick # ATRIS_AUTOLAND_SOME_PROJECT_TWO\n')), false);
});
}

// ---- test/brief-ledger--mirror-brief-record.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mirrorBriefRecord } = require('../lib/brief-ledger');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mirror-brief-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('mirrorBriefRecord creates the ledger and appends unchanged JSON records', (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, '.atris', 'state', 'briefs.jsonl');
  const first = {
    brief_id: 'brief-fixed',
    ts: '2024-01-02T03:04:05.000Z',
    prompt_text: 'first line\nsecond line with "quotes"',
    context: { worktree: root, base_ref: 'main' },
    outcome: null,
  };
  const second = { ...first, outcome: { result: 'pass', ts: '2024-01-02T04:04:05.000Z' } };

  assert.strictEqual(mirrorBriefRecord(root, first), true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), `${JSON.stringify(first)}\n`);
  assert.strictEqual(mirrorBriefRecord(root, second), true);
  const contents = fs.readFileSync(file, 'utf8');
  assert.strictEqual(contents, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
  assert.deepStrictEqual(contents.trimEnd().split('\n').map(JSON.parse), [first, second]);
});

test('mirrorBriefRecord trims the destination and accepts an empty record', (t) => {
  const root = temporaryRoot(t);

  assert.strictEqual(mirrorBriefRecord(`  ${root}\n`, {}), true);
  assert.strictEqual(fs.readFileSync(path.join(root, '.atris', 'state', 'briefs.jsonl'), 'utf8'), '{}\n');
});

test('mirrorBriefRecord returns false for empty or nonexistent destinations', (t) => {
  const root = temporaryRoot(t);
  const missing = path.join(root, 'missing');

  for (const destination of [undefined, null, '', ' \t\n', missing]) {
    assert.strictEqual(mirrorBriefRecord(destination, {}), false);
  }
  assert.deepStrictEqual(fs.readdirSync(root), []);
});

test('mirrorBriefRecord returns false when a file blocks ledger creation', (t) => {
  const root = temporaryRoot(t);
  const blocker = path.join(root, '.atris');
  fs.writeFileSync(blocker, 'keep this file', 'utf8');

  assert.strictEqual(mirrorBriefRecord(root, { brief_id: 'blocked' }), false);
  assert.strictEqual(fs.readFileSync(blocker, 'utf8'), 'keep this file');
  assert.deepStrictEqual(fs.readdirSync(root), ['.atris']);
});
}

// ---- test/brief-ledger--worktree-base-ref.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { worktreeBaseRef } = require('../lib/brief-ledger');

function temporaryWorktree(t, sidecar) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-base-ref-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.atris'));
  fs.writeFileSync(path.join(root, '.atris', 'agent-worktree.json'), JSON.stringify(sidecar));
  return root;
}

// These inputs return before Git is invoked, so no host Git configuration,
// repository discovery, HOME, or environment settings affect the results.
test('worktreeBaseRef prefers sidecar base over checkout_base and fallback', (t) => {
  const root = temporaryWorktree(t, {
    base: 'origin/main',
    checkout_base: 'origin/other',
  });

  assert.strictEqual(worktreeBaseRef(root, 'fallback'), 'origin/main');
  assert.strictEqual(worktreeBaseRef(`  ${root}  `), 'origin/main');
});

test('worktreeBaseRef uses checkout_base when base is empty', (t) => {
  const root = temporaryWorktree(t, { base: '', checkout_base: 'release/stable' });

  assert.strictEqual(worktreeBaseRef(root, 'fallback'), 'release/stable');
});

test('worktreeBaseRef converts a truthy sidecar base to a string', (t) => {
  const root = temporaryWorktree(t, { base: 42, checkout_base: 'ignored' });

  assert.strictEqual(worktreeBaseRef(root), '42');
});

test('worktreeBaseRef returns fallback or empty string for missing input and paths', (t) => {
  const root = temporaryWorktree(t, { base: 'unused' });
  const missing = path.join(root, 'does-not-exist');

  assert.strictEqual(worktreeBaseRef(), '');
  assert.strictEqual(worktreeBaseRef(null, 'fallback'), 'fallback');
  assert.strictEqual(worktreeBaseRef('   ', 'fallback'), 'fallback');
  assert.strictEqual(worktreeBaseRef(missing, 'fallback'), 'fallback');
  assert.strictEqual(worktreeBaseRef(missing), '');
});
}

// ---- test/business-target--business-or-say.test.js ----
{
const { businessOrSay } = require('../lib/business-target');

test('businessOrSay trims an explicit business and skips folder lookup', () => {
  const errors = [];
  const result = businessOrSay({ business: '  sample-shop  ' }, {
    findBusiness() { assert.fail('explicit business must skip folder lookup'); }
  }, message => errors.push(message));

  assert.deepStrictEqual(result, { id: 'sample-shop', name: 'sample-shop' });
  assert.deepStrictEqual(errors, []);
});

test('businessOrSay returns a discovered business with a fallback for an empty name', () => {
  for (const name of ['Sample Shop', '']) {
    const errors = [];
    const result = businessOrSay({}, {
      cwd: 'injected-folder',
      findBusiness(cwd) {
        assert.strictEqual(cwd, 'injected-folder');
        return { businessId: 'sample-shop', name };
      }
    }, message => errors.push(message));

    assert.deepStrictEqual(result, {
      id: 'sample-shop', name: name || 'this business'
    });
    assert.deepStrictEqual(errors, []);
  }
});

test('businessOrSay reports a missing business and returns null', () => {
  for (const found of [null, {}, { name: 'No identifier' }]) {
    const errors = [];
    const result = businessOrSay({}, {
      cwd: 'injected-folder',
      findBusiness() { return found; }
    }, message => errors.push(message));

    assert.strictEqual(result, null);
    assert.deepStrictEqual(errors, [
      'no business here. run this inside a business folder, or add --business <slug>'
    ]);
  }
});

test('businessOrSay rejects empty or non-string explicit businesses without falling back', () => {
  for (const business of ['', ' \t ', true, null, undefined, 42]) {
    const errors = [];
    const result = businessOrSay({ business }, {
      findBusiness() { assert.fail('invalid explicit business must skip folder lookup'); }
    }, message => errors.push(message));

    assert.strictEqual(result, null);
    assert.deepStrictEqual(errors, ['--business needs a business slug or id']);
  }
});
}

// ---- test/business-target--login-token.test.js ----
{
const { loginToken } = require('../lib/business-target');

test('loginToken returns an explicit token without requesting credentials', async () => {
  const token = await loginToken({
    token: 'explicit-token',
    ensureCredentials() {
      assert.fail('explicit token must bypass credential lookup');
    },
  });
  assert.strictEqual(token, 'explicit-token');
});

test('loginToken resolves credentials when the explicit token is empty', async () => {
  let calls = 0;
  const token = await loginToken({
    token: '',
    async ensureCredentials() {
      calls += 1;
      return { credentials: { token: 'credential-token' } };
    },
  });
  assert.strictEqual(token, 'credential-token');
  assert.strictEqual(calls, 1);
});

test('loginToken returns an empty string for missing or failed credentials', async () => {
  const results = [
    null,
    undefined,
    {},
    { credentials: null },
    { credentials: {} },
    { credentials: { token: '' } },
    { error: 'login failed', credentials: { token: 'must-not-be-used' } },
  ];
  for (const result of results) {
    assert.strictEqual(await loginToken({ ensureCredentials: () => result }), '');
  }
});

test('loginToken propagates credential lookup failures', async () => {
  const failure = new Error('credential lookup failed');
  await assert.rejects(
    loginToken({ ensureCredentials: async () => { throw failure; } }),
    (error) => error === failure,
  );
});
}

// ---- test/campaign-lanes--lane-question.test.js ----
{
// The question a campaign shows a person when a mission touches a protected lane.
// laneQuestion is pure string work: no files, no env, no clock, so these tests
// only compare its output to fixed expected strings.

const { laneQuestion } = require('../lib/campaign-lanes');

const ELLIPSIS = '…';

// The fixed sentence frame around the quoted objective.
const frame = (member, lane, quoted) =>
  `${member}'s mission touches ${lane}: "${quoted}". Missions that touch ${lane} wait for you. Let this campaign work on ${lane}? Answer yes to allow it.`;

test('a normal objective is quoted in the fixed question frame', () => {
  const q = laneQuestion('billing', 'Ada', 'Raise prices by 5%');
  assert.equal(q, frame('Ada', 'billing', 'Raise prices by 5%'));
  assert.equal(q, `Ada's mission touches billing: "Raise prices by 5%". Missions that touch billing wait for you. Let this campaign work on billing? Answer yes to allow it.`);
});

test('line breaks and runs of spaces collapse to single spaces before quoting', () => {
  const q = laneQuestion('security', 'Ops', '  Rotate\n\nthe   keys \t now  ');
  assert.equal(q, frame('Ops', 'security', 'Rotate the keys now'));
});

test('an objective of exactly 140 characters is quoted whole', () => {
  const objective = 'b'.repeat(140);
  const q = laneQuestion('deploys', 'Ops', objective);
  assert.equal(q, frame('Ops', 'deploys', objective));
  assert.ok(!q.includes(ELLIPSIS));
});

test('an objective of 141 characters is cut to 139 characters plus an ellipsis', () => {
  const q = laneQuestion('customers', 'Ada', 'a'.repeat(141));
  assert.equal(q, frame('Ada', 'customers', `${'a'.repeat(139)}${ELLIPSIS}`));
});

test('length is measured after whitespace collapses, so padding alone does not truncate', () => {
  // Raw length is over 140, but the collapsed objective is just "a b".
  const q = laneQuestion('billing', 'Ada', `a${' '.repeat(200)}b`);
  assert.equal(q, frame('Ada', 'billing', 'a b'));
  assert.ok(!q.includes(ELLIPSIS));
});

test('an empty, blank, null, or missing objective gives an empty quote, not a crash', () => {
  assert.equal(laneQuestion('deploys', 'Ops', ''), frame('Ops', 'deploys', ''));
  assert.equal(laneQuestion('deploys', 'Ops', '   \n\t '), frame('Ops', 'deploys', ''));
  assert.equal(laneQuestion('deploys', 'Ops', null), frame('Ops', 'deploys', ''));
  assert.equal(laneQuestion('deploys', 'Ops'), frame('Ops', 'deploys', ''));
});
}

// ---- test/campaign-loop--reading-key.test.js ----
{
const { readingKey } = require('../lib/campaign-loop');

test('readingKey builds a stable key for a normal judge reading', () => {
  const key = readingKey(true, 0.5, 'halfway there');
  assert.strictEqual(key, JSON.stringify([true, 0.5, 'halfway there']));
  // Same inputs always produce the same key, so a repeated reading is detected.
  assert.strictEqual(key, readingKey(true, 0.5, 'halfway there'));
});

test('readingKey changes when pass state, reading, or summary differs', () => {
  const base = readingKey(true, 0.5, 'same words');
  assert.notStrictEqual(readingKey(false, 0.5, 'same words'), base);
  assert.notStrictEqual(readingKey(true, 0.6, 'same words'), base);
  assert.notStrictEqual(readingKey(true, 0.5, 'other words'), base);
});

test('readingKey normalizes non-boolean, non-number, and empty inputs', () => {
  // A truthy non-boolean passed flag collapses to true.
  assert.strictEqual(readingKey(1, 3, 'ok'), readingKey(true, 3, 'ok'));
  // A non-number reading is stored as null, not coerced.
  assert.strictEqual(readingKey(true, '0.5', 'ok'), JSON.stringify([true, null, 'ok']));
  assert.strictEqual(readingKey(true, undefined, 'ok'), JSON.stringify([true, null, 'ok']));
  // Empty or missing summary is stored as null.
  assert.strictEqual(readingKey(false, 2, ''), JSON.stringify([false, 2, null]));
  assert.strictEqual(readingKey(false, 2, null), readingKey(false, 2, ''));
});
}

// ---- test/campaign-protect--protect-file.test.js ----
{
const fs = require('fs');
const os = require('os');
const path = require('path');

const { protectFile, saveProtect, readProtect } = require('../lib/campaign-protect');

test('protectFile puts protect.json under campaigns/<id> inside the home folder', () => {
  const home = path.join(os.tmpdir(), 'atris-protect-home');
  const file = protectFile(home, 'cmp-123');
  assert.strictEqual(file, path.join(home, 'campaigns', 'cmp-123', 'protect.json'));
  assert.strictEqual(path.basename(file), 'protect.json');
  assert.strictEqual(path.basename(path.dirname(file)), 'cmp-123');
});

test('protectFile gives each campaign its own file and is stable across calls', () => {
  const home = path.join(os.tmpdir(), 'atris-protect-home');
  const a = protectFile(home, 'alpha');
  const b = protectFile(home, 'beta');
  assert.notStrictEqual(a, b);
  assert.strictEqual(a, protectFile(home, 'alpha'));
  assert.strictEqual(path.dirname(path.dirname(a)), path.dirname(path.dirname(b)));
});

test('protectFile does not touch the disk: nothing is created by asking for the path', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-protect-file-'));
  try {
    const file = protectFile(home, 'cmp-untouched');
    assert.strictEqual(fs.existsSync(file), false);
    assert.strictEqual(fs.existsSync(path.join(home, 'campaigns')), false);
    assert.deepStrictEqual(fs.readdirSync(home), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('protectFile returns exactly the path saveProtect writes and readProtect reads', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-protect-file-'));
  try {
    const plan = { paths: ['judge/questions.md'], base_commit: 'abc123' };
    const written = saveProtect(home, 'cmp-roundtrip', plan);
    assert.strictEqual(written, protectFile(home, 'cmp-roundtrip'));
    assert.strictEqual(fs.existsSync(protectFile(home, 'cmp-roundtrip')), true);
    assert.deepStrictEqual(readProtect(home, 'cmp-roundtrip'), plan);
    assert.strictEqual(readProtect(home, 'cmp-other'), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('protectFile with an empty campaign id skips the id folder instead of failing', () => {
  const home = path.join(os.tmpdir(), 'atris-protect-home');
  assert.strictEqual(protectFile(home, ''), path.join(home, 'campaigns', 'protect.json'));
});

test('protectFile with a relative home keeps the path relative', () => {
  const file = protectFile('state', 'cmp-1');
  assert.strictEqual(file, path.join('state', 'campaigns', 'cmp-1', 'protect.json'));
  assert.strictEqual(path.isAbsolute(file), false);
});

test('protectFile throws a TypeError when home or the campaign id is missing', () => {
  const home = path.join(os.tmpdir(), 'atris-protect-home');
  assert.throws(() => protectFile(undefined, 'cmp-1'), TypeError);
  assert.throws(() => protectFile(home, undefined), TypeError);
  assert.throws(() => protectFile(home, null), TypeError);
  assert.throws(() => protectFile(home, 42), TypeError);
});
}

// ---- test/campaign-protect--save-protect.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveProtect } = require('../lib/campaign-protect');

function temporaryHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-save-protect-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('saveProtect creates campaign directories and writes only the protection fields', (t) => {
  const home = temporaryHome(t);
  const plan = {
    paths: ['judge/questions.json', 'a file with spaces.txt'],
    base_commit: '0123456789abcdef0123456789abcdef01234567',
    ignored: 'not persisted',
  };

  const file = saveProtect(home, 'example-campaign', plan);

  assert.strictEqual(file, path.join(home, 'campaigns', 'example-campaign', 'protect.json'));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), JSON.stringify({
    paths: plan.paths,
    base_commit: plan.base_commit,
  }, null, 2) + '\n');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    paths: plan.paths,
    base_commit: plan.base_commit,
  });
});

test('saveProtect replaces existing contents with an empty protection plan', (t) => {
  const home = temporaryHome(t);
  const file = saveProtect(home, 'example-campaign', {
    paths: ['previous.txt'],
    base_commit: 'previous-commit',
  });

  const replaced = saveProtect(home, 'example-campaign', { paths: [], base_commit: null });

  assert.strictEqual(replaced, file);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{\n  "paths": [],\n  "base_commit": null\n}\n');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    paths: [],
    base_commit: null,
  });
});

test('saveProtect reports a filesystem error when the campaigns directory is blocked', (t) => {
  const home = temporaryHome(t);
  const blocker = path.join(home, 'campaigns');
  fs.writeFileSync(blocker, 'existing file');

  assert.throws(() => saveProtect(home, 'example-campaign', {
    paths: ['judge.json'],
    base_commit: 'fixed-commit',
  }), (error) => error.code === 'ENOTDIR' || error.code === 'EEXIST');
  assert.strictEqual(fs.readFileSync(blocker, 'utf8'), 'existing file');
});
}

// ---- test/campaign-reading--confirmed-reading.test.js ----
{
const { confirmedReading } = require('../lib/campaign-reading');

test('two passing runs return the fresh result with combined seconds', async () => {
  const first = { passed: true, seconds: 1.25, summary: 'first pass', reading: 0.8 };
  const second = { passed: true, seconds: 2.5, summary: 'fresh pass', reading: 1, output_tail: 'all passed' };
  const results = [first, second];
  let calls = 0;

  const actual = await confirmedReading(async () => results[calls++]);

  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(actual, { ...second, seconds: 3.75 });
  assert.strictEqual(first.seconds, 1.25);
  assert.strictEqual(second.seconds, 2.5);
});

test('an initial failure is returned unchanged without another run', async () => {
  const failure = { passed: false, seconds: 3, summary: 'failed', exit: 1 };
  let calls = 0;

  const actual = await confirmedReading(async () => {
    calls++;
    return failure;
  });

  assert.strictEqual(calls, 1);
  assert.strictEqual(actual, failure);
});

test('a fresh failure uses its summary, last output line, or exit code', async () => {
  const cases = [
    { result: { summary: 'explicit failure', output_tail: 'other output', exit: 1 }, said: 'explicit failure' },
    { result: { summary: '', output_tail: 'earlier line\n  final failure  \n\n', exit: 2 }, said: 'final failure' },
    { result: { output_tail: '\n  \n', exit: 7 }, said: 'exit 7' },
  ];

  for (const { result, said } of cases) {
    const second = { ...result, passed: false, seconds: 2, reading: 0.25 };
    let calls = 0;
    const actual = await confirmedReading(async () => ++calls === 1
      ? { passed: true, seconds: 1 }
      : second);

    assert.strictEqual(calls, 2);
    assert.deepStrictEqual(actual, {
      ...second,
      seconds: 3,
      summary: `passed once, then failed a fresh run: ${said}`,
    });
    assert.strictEqual(second.summary, result.summary);
  }
});

test('missing or nonnumeric seconds count as zero and numeric strings are added', async () => {
  for (const [firstSeconds, secondSeconds, expected] of [
    [undefined, undefined, 0],
    ['invalid', 2, 2],
    ['1.5', '2.25', 3.75],
  ]) {
    let calls = 0;
    const actual = await confirmedReading(async () => ({
      passed: true,
      seconds: ++calls === 1 ? firstSeconds : secondSeconds,
    }));

    assert.strictEqual(calls, 2);
    assert.deepStrictEqual(actual, { passed: true, seconds: expected });
  }
});

test('runner errors propagate from either run without extra calls', async () => {
  for (const failingCall of [1, 2]) {
    const error = new Error('judge could not run');
    let calls = 0;

    await assert.rejects(confirmedReading(async () => {
      if (++calls === failingCall) throw error;
      return { passed: true, seconds: 1 };
    }), (actual) => actual === error);

    assert.strictEqual(calls, failingCall);
  }
});
}

// ---- test/campaign-rsi--format-next-campaigns.test.js ----
{
const { formatNextCampaigns } = require('../lib/campaign-rsi');

const NONE_OPEN = 'next campaigns: none open (all campaigns done or paused)';

test('formatNextCampaigns prints a header count and one indented line per campaign, in the order given', () => {
  const list = [
    { id: 'camp-a', state: 'open', reading: 0.25, recommendation: 'bench bo; route next mission to cy (81 ovr)' },
    { id: 'camp-b', state: 'open', reading: 0.75, recommendation: 'run next round with ada (72 ovr)' },
  ];

  assert.strictEqual(
    formatNextCampaigns(list),
    [
      'next campaigns: 2 open',
      '  camp-a (open · reading 0.25) -> bench bo; route next mission to cy (81 ovr)',
      '  camp-b (open · reading 0.75) -> run next round with ada (72 ovr)',
    ].join('\n'),
  );
});

test('formatNextCampaigns keeps a zero reading visible and handles a single campaign', () => {
  const list = [
    { id: 'camp-solo', state: 'open', reading: 0, recommendation: 'add seat cy (top ovr) to replace cold lineup' },
  ];

  assert.strictEqual(
    formatNextCampaigns(list),
    [
      'next campaigns: 1 open',
      '  camp-solo (open · reading 0) -> add seat cy (top ovr) to replace cold lineup',
    ].join('\n'),
  );
});

test('formatNextCampaigns returns the none-open line for empty or non-list input', () => {
  assert.strictEqual(formatNextCampaigns([]), NONE_OPEN);
  assert.strictEqual(formatNextCampaigns(null), NONE_OPEN);
  assert.strictEqual(formatNextCampaigns(undefined), NONE_OPEN);
  assert.strictEqual(formatNextCampaigns({}), NONE_OPEN);
  assert.strictEqual(formatNextCampaigns('camp-a'), NONE_OPEN);
});
}

// ---- test/campaign-schedule--default-steps.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const schedule = require('../lib/campaign-schedule');

const { DEFAULT_STEPS, describe, parseEvery, readSchedule, saveSchedule } = schedule;

// Fixed instant on a whole minute, so interval slots never depend on the clock or time zone.
const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
const MIN = 60 * 1000;

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-default-steps-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function saveWith(campaignId, extra = {}) {
  const parsed = parseEvery('30m');
  return saveSchedule(home, campaignId, { every: parsed.every, rule: parsed.rule, by: 'human:test', now: NOW, ...extra });
}

test('DEFAULT_STEPS is a constant positive whole number exported by the module', () => {
  assert.ok(Object.keys(schedule).includes('DEFAULT_STEPS'));
  assert.strictEqual(typeof DEFAULT_STEPS, 'number');
  assert.strictEqual(DEFAULT_STEPS, 4);
  assert.ok(Number.isInteger(DEFAULT_STEPS) && DEFAULT_STEPS > 0);
  // It is a value to read, not a function to call.
  assert.throws(() => DEFAULT_STEPS(), TypeError);
});

test('saveSchedule falls back to DEFAULT_STEPS and the value survives a round trip to disk', () => {
  const saved = saveWith('default-steps-omitted');
  assert.strictEqual(saved.steps, DEFAULT_STEPS);
  assert.strictEqual(saved.next_at, NOW + 30 * MIN);

  const onDisk = readSchedule(home, 'default-steps-omitted');
  assert.strictEqual(onDisk.steps, DEFAULT_STEPS);
  assert.strictEqual(onDisk.campaign_id, 'default-steps-omitted');
  assert.strictEqual(onDisk.approved_at, new Date(NOW).toISOString());
});

test('an explicit steps value beats the default, and an explicit undefined still gets it', () => {
  assert.strictEqual(saveWith('default-steps-two', { steps: 2 }).steps, 2);
  assert.strictEqual(saveWith('default-steps-one', { steps: 1 }).steps, 1);
  assert.strictEqual(saveWith('default-steps-undefined', { steps: undefined }).steps, DEFAULT_STEPS);
  assert.strictEqual(readSchedule(home, 'default-steps-two').steps, 2);
});

test('describe words the default step count in the plural', () => {
  const text = describe(saveWith('default-steps-describe'));
  assert.ok(text.startsWith(`30m, up to ${DEFAULT_STEPS} steps each time; next `), text);

  const single = describe(saveWith('default-steps-describe-one', { steps: 1 }));
  assert.ok(single.startsWith('30m, up to 1 step each time; next '), single);
});

test('nothing is saved for an unknown campaign, so there is no default to read back', () => {
  assert.strictEqual(readSchedule(home, 'default-steps-never-saved'), null);
  assert.strictEqual(readSchedule('', 'default-steps-never-saved'), null);
});
}

// ---- test/campaign-schedule--when-text.test.js ----
{
const { whenText } = require('../lib/campaign-schedule');

const MIN = 60 * 1000;

// whenText renders local time, so expected values are rebuilt from Date the
// same way at runtime. That keeps every assert true in any timezone the
// checker runs this file in.
function expectedText(ms) {
  const at = new Date(ms);
  const day = at.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  return `${day} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

test('whenText renders a fixed timestamp as "<day> HH:MM"', () => {
  const ms = Date.UTC(2026, 9, 23, 18, 30); // fixed point in time, no clock reads
  const out = whenText(ms);
  assert.strictEqual(out, expectedText(ms));
  assert.match(out, / \d{2}:\d{2}$/);
});

test('whenText zero-pads single-digit hours and minutes', () => {
  // Scan one fixed day minute by minute until local time has a one-digit hour
  // and minute; guaranteed to exist (e.g. 01:01) in every timezone.
  const base = Date.UTC(2026, 0, 5, 12, 0);
  let ms = null;
  for (let i = 0; i < 24 * 60; i++) {
    const candidate = base + i * MIN;
    const at = new Date(candidate);
    if (at.getHours() < 10 && at.getMinutes() < 10) { ms = candidate; break; }
  }
  assert.notStrictEqual(ms, null, 'expected a single-digit local time in one day');

  const out = whenText(ms);
  const at = new Date(ms);
  const time = `0${at.getHours()}:0${at.getMinutes()}`;
  assert.ok(out.endsWith(` ${time}`), `expected "${out}" to end with " ${time}"`);
  assert.strictEqual(out, expectedText(ms));
});

test('whenText returns a "Invalid Date NaN:NaN" style string for bad input instead of throwing', () => {
  for (const bad of [undefined, NaN, 'not a number']) {
    const out = whenText(bad);
    assert.strictEqual(typeof out, 'string');
    assert.match(out, /NaN:NaN$/, `expected NaN time for input ${String(bad)}`);
  }
});
}

// ---- test/campaign-schema--is-human-actor.test.js ----
{
const { isHumanActor } = require('../lib/campaign-schema');

test('recognizes human actors and rejects other actor prefixes', () => {
  assert.strictEqual(isHumanActor('human:alice'), true);
  assert.strictEqual(isHumanActor('human:bob@example.com'), true);
  assert.strictEqual(isHumanActor('agent:alice'), false);
  assert.strictEqual(isHumanActor('member:alice'), false);
});

test('matches the exact prefix without trimming or requiring a suffix', () => {
  assert.strictEqual(isHumanActor('human:'), true);
  assert.strictEqual(isHumanActor('human:agent:alice'), true);
  for (const actor of ['human', 'Human:alice', 'HUMAN:alice', ' human:alice', 'agent:human:alice']) {
    assert.strictEqual(isHumanActor(actor), false, JSON.stringify(actor));
  }
});

test('returns false for empty and non-string inputs without coercing them', () => {
  assert.strictEqual(isHumanActor(), false);
  for (const actor of ['', '   ', null, undefined, false, true, 0, 42, [], ['human:alice'], {}, Symbol('human:alice')]) {
    assert.strictEqual(isHumanActor(actor), false);
  }
  assert.strictEqual(isHumanActor({
    toString() { throw new Error('must not coerce actor'); },
    startsWith() { throw new Error('must not call non-string methods'); },
  }), false);
});
}

// ---- test/campaign-sync--cloud-run-status.test.js ----
{
const { cloudRunStatus } = require('../lib/campaign-sync');

// Inject both helpers in every call: no login files, environment, or network.
test('cloudRunStatus returns run data and sends an authenticated GET', async () => {
  const data = { status: 'running', campaign_id: 'campaign-one' };
  const calls = [];
  const result = await cloudRunStatus('campaign-one', {
    loadCredentials: () => ({ token: '  test-token  ' }),
    apiRequestJson: async (...args) => {
      calls.push(args);
      return { ok: true, data };
    },
  });

  assert.deepStrictEqual(result, { ok: true, data });
  assert.deepStrictEqual(calls, [[
    '/campaigns/campaign-one/cloud-run',
    { method: 'GET', token: 'test-token', retries: 0, timeoutMs: 15000 },
  ]]);
});

test('cloudRunStatus encodes reserved characters and defaults missing data to an object', async () => {
  const calls = [];
  const result = await cloudRunStatus('a/b ?#%', {
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async (route) => {
      calls.push(route);
      return { ok: true };
    },
  });

  assert.deepStrictEqual(result, { ok: true, data: {} });
  assert.deepStrictEqual(calls, ['/campaigns/a%2Fb%20%3F%23%25/cloud-run']);
});

test('cloudRunStatus rejects absent, blank, or unreadable credentials without requesting', async () => {
  for (const loadCredentials of [
    () => null,
    () => ({}),
    () => ({ token: ' \t ' }),
    () => { throw new Error('unreadable login'); },
  ]) {
    let requested = false;
    const result = await cloudRunStatus('campaign-one', {
      loadCredentials,
      apiRequestJson: async () => { requested = true; return { ok: true }; },
    });

    assert.deepStrictEqual(result, {
      ok: false, status: 401, error: 'not logged in to Atris. run: atris login',
    });
    assert.strictEqual(requested, false);
  }
});

test('cloudRunStatus reports empty responses and cloud errors in plain words', async () => {
  const cases = [
    [undefined, 0, 'could not reach the Atris cloud'],
    [{ ok: false, status: 0, error: 'offline' }, 0, 'could not reach the Atris cloud (offline)'],
    [{ ok: false, status: 401, data: { error: 'internal detail' } }, 401,
      'the Atris cloud did not accept your login. run: atris login'],
    [{ ok: false, status: 404 }, 404,
      'the Atris cloud does not run campaigns on computers yet (404). Try again after the next backend deploy'],
    [{ ok: false, status: 404, data: { error: 'campaign not found' } }, 404, 'campaign not found'],
    [{ ok: false, status: 409, data: { detail: 'already running' } }, 409, 'already running'],
    [{ ok: false, status: 503 }, 503, 'the Atris cloud answered 503'],
  ];

  for (const [response, status, error] of cases) {
    const result = await cloudRunStatus('campaign-one', {
      loadCredentials: () => ({ token: 'test-token' }),
      apiRequestJson: async () => response,
    });
    assert.deepStrictEqual(result, { ok: false, status, error });
  }
});
}

// ---- test/campaign-sync--take-campaign-token.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { takeCampaignToken } = require('../lib/campaign-sync');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-token-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'token.json');
}

test('reads a token file, trims whitespace, and consumes only its environment entry', (t) => {
  const file = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ campaign_id: 'cmp-example', token: '  secret-token\n' }));
  const env = { ATRIS_CAMPAIGN_TOKEN_FILE: `  ${file}\n`, OTHER: 'preserved' };

  assert.deepStrictEqual(takeCampaignToken(env), { campaign_id: 'cmp-example', token: 'secret-token' });
  assert.deepStrictEqual(env, { OTHER: 'preserved' });
  assert.strictEqual(takeCampaignToken(env), null);
  assert.strictEqual(fs.existsSync(file), true);
});

test('returns null when no token file is supplied', () => {
  assert.strictEqual(takeCampaignToken({}), null);
  assert.strictEqual(takeCampaignToken(null), null);
  assert.strictEqual(takeCampaignToken({ ATRIS_CAMPAIGN_TOKEN_FILE: undefined }), null);
});

test('returns a plain error and consumes the entry for missing or malformed files', (t) => {
  const file = fixture(t);
  for (const content of [undefined, '{broken json']) {
    if (content !== undefined) fs.writeFileSync(file, content);
    const env = { ATRIS_CAMPAIGN_TOKEN_FILE: file };
    assert.deepStrictEqual(takeCampaignToken(env), {
      error: `the campaign token file ${file} could not be read`,
    });
    assert.deepStrictEqual(env, {});
    assert.strictEqual(takeCampaignToken(env), null);
  }
});

test('rejects empty tokens, non-string tokens, and invalid campaign ids', (t) => {
  const file = fixture(t);
  for (const body of [
    null,
    {},
    { campaign_id: 'cmp-example', token: ' \n' },
    { campaign_id: 'cmp-example', token: 123 },
    { campaign_id: 'invalid', token: 'secret' },
    { campaign_id: 'cmp-', token: 'secret' },
    { campaign_id: 'cmp-UPPER', token: 'secret' },
  ]) {
    fs.writeFileSync(file, JSON.stringify(body));
    const env = { ATRIS_CAMPAIGN_TOKEN_FILE: file };
    assert.deepStrictEqual(takeCampaignToken(env), {
      error: `the campaign token file ${file} could not be read`,
    });
    assert.deepStrictEqual(env, {});
  }
});
}

// ---- test/clarity--is-empty-profile.test.js ----
{
const { isEmptyProfile } = require('../lib/clarity');

test('each recognized answer makes a profile nonempty', () => {
  for (const key of ['focus', 'voice', 'cadence', 'done', 'leash']) {
    assert.strictEqual(isEmptyProfile({ [key]: 'an answer' }), false, key);
  }
  assert.strictEqual(isEmptyProfile({ focus: 'build tools', voice: 'plain' }), false);
});

test('missing profiles and profiles without answers are empty', () => {
  assert.strictEqual(isEmptyProfile(), true);
  assert.strictEqual(isEmptyProfile(null), true);
  assert.strictEqual(isEmptyProfile({}), true);
  assert.strictEqual(isEmptyProfile({ updated_at: '2025-01-01', unrelated: 'answer' }), true);
  assert.strictEqual(isEmptyProfile({
    focus: '', voice: false, cadence: 0, done: null, leash: undefined,
  }), true);
});

test('answer detection uses truthiness without trimming or requiring strings', () => {
  assert.strictEqual(isEmptyProfile({ focus: '   ' }), false);
  assert.strictEqual(isEmptyProfile({ voice: true }), false);
  assert.strictEqual(isEmptyProfile({ cadence: 1 }), false);
  assert.strictEqual(isEmptyProfile({ focus: '', leash: 'ask first' }), false);
});
}

// ---- test/cloud-mission--fetch-cloud-mission-checks.test.js ----
{
const { fetchCloudMissionChecks } = require('../lib/cloud-mission');

// Both dependencies are supplied on every call, avoiding local credentials,
// environment settings, and network requests entirely.
test('returns mission checks and sends an authenticated GET request', async () => {
  const data = { mission_id: 'mission-1', checks: [{ name: 'proof', passed: true }] };
  const calls = [];
  const result = await fetchCloudMissionChecks('mission-1', {
    loadCredentials: () => ({ token: '  test-token \n' }),
    apiRequestJson: async (...args) => {
      calls.push(args);
      return { ok: true, data };
    },
  });

  assert.deepStrictEqual(result, data);
  assert.deepStrictEqual(calls, [[
    '/mission-control/missions/mission-1',
    { method: 'GET', token: 'test-token' },
  ]]);
});

test('encodes reserved characters and unicode in the mission identifier', async () => {
  let requestedPath;
  const result = await fetchCloudMissionChecks('team/a b?x=1#é%', {
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async (pathname) => {
      requestedPath = pathname;
      return { ok: true, data: { checks: [] } };
    },
  });

  assert.strictEqual(requestedPath, '/mission-control/missions/team%2Fa%20b%3Fx%3D1%23%C3%A9%25');
  assert.deepStrictEqual(result, { checks: [] });
});

test('returns an empty object when a successful response has no data', async () => {
  for (const response of [{ ok: true }, { ok: true, data: null }]) {
    const result = await fetchCloudMissionChecks('mission-1', {
      loadCredentials: () => ({ token: 'test-token' }),
      apiRequestJson: async () => response,
    });
    assert.deepStrictEqual(result, {});
  }
});

test('rejects missing or blank credentials before making a request', async () => {
  let requests = 0;
  for (const credentials of [null, {}, { token: ' \n ' }]) {
    await assert.rejects(fetchCloudMissionChecks('mission-1', {
      loadCredentials: () => credentials,
      apiRequestJson: async () => {
        requests += 1;
        return { ok: true, data: {} };
      },
    }), {
      name: 'CloudMissionError',
      message: 'not logged in. run: atris login',
      exitCode: 1,
    });
  }
  assert.strictEqual(requests, 0);
});

test('includes backend failure details and the business agent hint', async () => {
  await assert.rejects(fetchCloudMissionChecks('mission-1', {
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async () => ({
      ok: false,
      status: 403,
      data: { detail: 'business access required' },
    }),
  }), {
    name: 'CloudMissionError',
    message: 'cloud mission request failed (403): business access required\ntry: --agent <id of a business-attached agent>',
    exitCode: 1,
    status: 403,
    detail: 'business access required',
  });
});

test('rejects an absent response with a structured request error', async () => {
  await assert.rejects(fetchCloudMissionChecks('mission-1', {
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async () => undefined,
  }), {
    name: 'CloudMissionError',
    message: 'cloud mission request failed',
    exitCode: 1,
    status: 0,
    detail: '',
  });
});
}

// ---- test/cloud-mission--fetch-cloud-mission-status.test.js ----
{
const { fetchCloudMissionStatus } = require('../lib/cloud-mission');

// Inject both boundaries so no credentials, environment, clock, or network are used.
test('returns the mission payload and sends an authenticated GET', async () => {
  const mission = {
    task_id: 'task-123', status: 'completed', lane: 'fast',
    result: { summary: 'finished' },
  };
  const calls = [];
  const result = await fetchCloudMissionStatus('task-123', {
    loadCredentials: () => ({ token: '  test-token  ' }),
    apiRequestJson: async (...args) => {
      calls.push(args);
      return { ok: true, data: mission };
    },
  });
  assert.strictEqual(result, mission);
  assert.deepStrictEqual(calls, [[
    '/atris2/missions/task-123', { method: 'GET', token: 'test-token' },
  ]]);
});

test('encodes reserved characters and Unicode in the task identifier', async () => {
  const mission = { task_id: 'a/b ?#%é', status: 'running' };
  let requestedPath;
  const result = await fetchCloudMissionStatus(mission.task_id, {
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async (pathname) => {
      requestedPath = pathname;
      return { ok: true, data: mission };
    },
  });
  assert.strictEqual(requestedPath, '/atris2/missions/a%2Fb%20%3F%23%25%C3%A9');
  assert.deepStrictEqual(result, mission);
});

test('rejects missing credentials before requesting a mission', async () => {
  for (const credentials of [null, {}, { token: '   ' }]) {
    let requested = false;
    await assert.rejects(fetchCloudMissionStatus('task-123', {
      loadCredentials: () => credentials,
      apiRequestJson: async () => { requested = true; },
    }), {
      name: 'CloudMissionError',
      message: 'not logged in. run: atris login',
      exitCode: 1,
    });
    assert.strictEqual(requested, false);
  }
});

test('rejects successful responses with empty or incomplete mission data', async () => {
  for (const data of [undefined, null, {}, { task_id: 'task-123' },
    { status: 'running' }, { task_id: '', status: 'running' },
    { task_id: 'task-123', status: '' }]) {
    await assert.rejects(fetchCloudMissionStatus('task-123', {
      loadCredentials: () => ({ token: 'test-token' }),
      apiRequestJson: async () => ({ ok: true, data }),
    }), {
      name: 'CloudMissionError',
      message: 'cloud mission response did not include task_id and status',
      exitCode: 1,
    });
  }
});

test('reports backend failures and gives the business attachment hint', async () => {
  await assert.rejects(fetchCloudMissionStatus('task-123', {
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async () => ({
      ok: false, status: 403, data: { detail: 'business required' },
    }),
  }), {
    name: 'CloudMissionError', exitCode: 1, status: 403,
    detail: 'business required',
    message: 'cloud mission request failed (403): business required\ntry: --agent <id of a business-attached agent>',
  });
});

test('reports an absent response with default error details', async () => {
  await assert.rejects(fetchCloudMissionStatus('task-123', {
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async () => undefined,
  }), {
    name: 'CloudMissionError', message: 'cloud mission request failed',
    exitCode: 1, status: 0, detail: '',
  });
});
}

// ---- test/cloud-mission--fetch-current-cloud-mission.test.js ----
{
const { fetchCurrentCloudMission } = require('../lib/cloud-mission');

// Inject both external boundaries so no credentials, environment, or network
// are consulted. The function's validation and error handling run unchanged.
function dependencies(response) {
  return {
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async () => response,
  };
}

test('fetches the current mission with a trimmed token and preserves its payload', async () => {
  const data = { mission_id: 'mission-1', status: 'running', summary: 'in progress' };
  const calls = [];
  const result = await fetchCurrentCloudMission({
    loadCredentials: () => ({ token: '  test-token \n' }),
    apiRequestJson: async (...args) => {
      calls.push(args);
      return { ok: true, data };
    },
  });

  assert.strictEqual(result, data);
  assert.deepStrictEqual(calls, [
    ['/atris2/missions/current', { method: 'GET', token: 'test-token' }],
  ]);
});

test('accepts each supported alternate mission response shape', async () => {
  for (const data of [
    { task_id: 'task-1' },
    { id: 'mission-1' },
    { mission: { id: 'mission-1' } },
    { card: { title: 'current mission' } },
  ]) {
    assert.strictEqual(
      await fetchCurrentCloudMission(dependencies({ ok: true, data })),
      data,
    );
  }
});

test('rejects successful responses that contain no mission', async () => {
  for (const data of [undefined, null, {}, { status: 'running' },
    { mission_id: '', task_id: null, id: 0, mission: false, card: null }]) {
    await assert.rejects(
      fetchCurrentCloudMission(dependencies({ ok: true, data })),
      {
        name: 'CloudMissionError',
        message: 'current cloud mission response did not include a mission',
        exitCode: 1,
      },
    );
  }
});

test('rejects missing credentials before attempting a request', async () => {
  let requests = 0;
  for (const credentials of [undefined, null, {}, { token: ' \n ' }]) {
    await assert.rejects(fetchCurrentCloudMission({
      loadCredentials: () => credentials,
      apiRequestJson: async () => { requests += 1; },
    }), {
      name: 'CloudMissionError',
      message: 'not logged in. run: atris login',
      exitCode: 1,
    });
  }
  assert.strictEqual(requests, 0);
});

test('reports backend errors with status, detail, and business guidance', async () => {
  await assert.rejects(fetchCurrentCloudMission(dependencies({
    ok: false,
    status: 403,
    data: { detail: 'business required' },
  })), {
    name: 'CloudMissionError',
    message: 'cloud mission request failed (403): business required\ntry: --agent <id of a business-attached agent>',
    exitCode: 1,
    status: 403,
    detail: 'business required',
  });
});

test('reports an absent response as a request failure', async () => {
  await assert.rejects(fetchCurrentCloudMission(dependencies(undefined)), {
    name: 'CloudMissionError',
    message: 'cloud mission request failed',
    exitCode: 1,
    status: 0,
    detail: '',
  });
});
}

// ---- test/cloud-mission--update-cloud-mission.test.js ----
{
const { updateCloudMission } = require('../lib/cloud-mission');

// Always inject both dependencies: no local credentials, environment, or network.
test('updateCloudMission posts the action and body and returns response data', async () => {
  const body = { reason: 'requirements changed', budget_usd: 0 };
  const data = { task_id: 'mission-1', status: 'cancelled' };
  const calls = [];
  const result = await updateCloudMission('mission-1', 'cancel', body, {
    loadCredentials: () => ({ token: '  test-token  ' }),
    apiRequestJson: async (...args) => {
      calls.push(args);
      return { ok: true, data };
    },
  });

  assert.deepStrictEqual(calls, [[
    '/mission-control/missions/mission-1/cancel',
    { method: 'POST', token: 'test-token', body },
  ]]);
  assert.strictEqual(result, data);
});

test('updateCloudMission encodes reserved characters in the mission id', async () => {
  const calls = [];
  const result = await updateCloudMission('a/b ?#%雪', 'pause', undefined, {
    loadCredentials: () => ({ token: 'test-token' }),
    apiRequestJson: async (...args) => {
      calls.push(args);
      return { ok: true, data: { status: 'paused' } };
    },
  });

  assert.deepStrictEqual(calls, [[
    '/mission-control/missions/a%2Fb%20%3F%23%25%E9%9B%AA/pause',
    { method: 'POST', token: 'test-token', body: {} },
  ]]);
  assert.deepStrictEqual(result, { status: 'paused' });
});

test('updateCloudMission returns an empty object for successful responses without data', async () => {
  for (const response of [{ ok: true }, { ok: true, data: null }]) {
    const result = await updateCloudMission('mission-1', 'resume', {}, {
      loadCredentials: () => ({ token: 'test-token' }),
      apiRequestJson: async () => response,
    });
    assert.deepStrictEqual(result, {});
  }
});

test('updateCloudMission rejects missing or blank credentials before requesting', async () => {
  for (const credentials of [null, {}, { token: '   ' }]) {
    let requested = false;
    await assert.rejects(updateCloudMission('mission-1', 'pause', {}, {
      loadCredentials: () => credentials,
      apiRequestJson: async () => {
        requested = true;
        return { ok: true, data: {} };
      },
    }), {
      name: 'CloudMissionError',
      message: 'not logged in. run: atris login',
      exitCode: 1,
    });
    assert.strictEqual(requested, false);
  }
});

test('updateCloudMission exposes request failure details and handles an absent response', async () => {
  for (const [response, expected] of [
    [{ ok: false, status: 403, data: { detail: 'business required' } }, {
      message: 'cloud mission request failed (403): business required\ntry: --agent <id of a business-attached agent>',
      status: 403,
      detail: 'business required',
    }],
    [undefined, { message: 'cloud mission request failed', status: 0, detail: '' }],
  ]) {
    await assert.rejects(updateCloudMission('mission-1', 'resume', {}, {
      loadCredentials: () => ({ token: 'test-token' }),
      apiRequestJson: async () => response,
    }), { name: 'CloudMissionError', exitCode: 1, ...expected });
  }
});
}

// ---- test/daily-log--note-title.test.js ----
{
const { noteTitle } = require('../lib/daily-log');

test('maps each escalation keyword to its journal title', () => {
  assert.equal(noteTitle('decision: keep the master log curated'), 'Task decision');
  assert.equal(noteTitle('decided: ship it friday'), 'Task decision');
  assert.equal(noteTitle('handoff: cursor owns the wiki pass'), 'Task handoff');
  assert.equal(noteTitle('shipped: v3.1.2'), 'Task shipped');
  assert.equal(noteTitle('launched: snowpine site'), 'Task shipped');
  assert.equal(noteTitle('landed: reply gate merge'), 'Task shipped');
  assert.equal(noteTitle('blocked: waiting on credentials'), 'Task blocked');
  assert.equal(noteTitle('milestone: 100 receipts'), 'Task milestone');
});

test('keyword match is case-insensitive and allows a dash or colon', () => {
  assert.equal(noteTitle('DECISION: uppercase'), 'Task decision');
  assert.equal(noteTitle('Blocked - dash separator'), 'Task blocked');
  assert.equal(noteTitle('  handoff : padded spaces'), 'Task handoff');
});

test('notes without a leading keyword fall back to Task update', () => {
  assert.equal(noteTitle('a plain work note'), 'Task update');
  assert.equal(noteTitle('the decision: keyword not at start'), 'Task update');
  assert.equal(noteTitle('ship: only full listed words count'), 'Task update');
});

test('keyword alone without a separator falls back to Task update', () => {
  assert.equal(noteTitle('decision'), 'Task update');
  assert.equal(noteTitle('blocked on prod'), 'Task update');
});

test('empty and non-string input falls back to Task update', () => {
  assert.equal(noteTitle(''), 'Task update');
  assert.equal(noteTitle('   '), 'Task update');
  assert.equal(noteTitle(null), 'Task update');
  assert.equal(noteTitle(undefined), 'Task update');
  assert.equal(noteTitle(42), 'Task update');
});
}

// ---- test/developer-api--is-not-found.test.js ----
{
const { isNotFound } = require('../lib/developer-api');

test('isNotFound recognizes numeric and numeric-string 404 statuses', () => {
  assert.strictEqual(isNotFound({ status: 404 }), true);
  assert.strictEqual(isNotFound({ status: '404' }), true);
  assert.strictEqual(isNotFound({ status: ' 404 ' }), true);
});

test('isNotFound rejects successful, other error, and malformed statuses', () => {
  for (const status of [200, 403, 500, 404.5, '404 not found', '', null, undefined, NaN]) {
    assert.strictEqual(isNotFound({ status }), false);
  }
  assert.strictEqual(isNotFound({ statusCode: 404 }), false);
});

test('isNotFound returns false for missing and empty results', () => {
  assert.strictEqual(isNotFound(), false);
  assert.strictEqual(isNotFound(null), false);
  assert.strictEqual(isNotFound({}), false);
  assert.strictEqual(isNotFound(false), false);
  assert.strictEqual(isNotFound(''), false);
});
}

// ---- test/developer-api--one-line.test.js ----
{
const { oneLine } = require('../lib/developer-api');

test('oneLine trims text and collapses whitespace', () => {
  assert.strictEqual(oneLine('  request\n\twas   rejected\r\n'), 'request was rejected');
  assert.strictEqual(oneLine('ready'), 'ready');
  assert.strictEqual(oneLine(0), '0');
  assert.strictEqual(oneLine(false), 'false');
});

test('oneLine extracts nested details with detail before error before message', () => {
  assert.strictEqual(oneLine({ detail: ' first\nreason ', error: 'second', message: 'third' }), 'first reason');
  assert.strictEqual(oneLine({ error: { message: ' nested\terror ' }, message: 'outer' }), 'nested error');
  assert.strictEqual(oneLine({ detail: '', error: '', message: ' message\nonly ' }), 'message only');
});

test('oneLine serializes objects without an error detail', () => {
  assert.strictEqual(oneLine({ status: 400, retry: false }), '{"status":400,"retry":false}');
  assert.strictEqual(oneLine({}), '{}');
  assert.strictEqual(oneLine([]), '[]');
});

test('oneLine supplies a fallback for empty input and serialization errors', () => {
  for (const value of [undefined, null, '', ' \n\t\r ']) {
    assert.strictEqual(oneLine(value), 'request failed');
  }

  const circular = {};
  circular.self = circular;
  assert.strictEqual(oneLine(circular), 'request failed');
  assert.strictEqual(oneLine({ toJSON() { throw new Error('cannot serialize'); } }), 'request failed');
});
}

// ---- test/developer-api--token-from.test.js ----
{
const { tokenFrom } = require('../lib/developer-api');

test('tokenFrom returns the token from a creds object', () => {
  assert.strictEqual(tokenFrom({ token: 'abc123' }), 'abc123');
});

test('tokenFrom trims whitespace around the token', () => {
  assert.strictEqual(tokenFrom({ token: '  abc123  ' }), 'abc123');
});

test('tokenFrom returns empty string when creds are missing or not an object', () => {
  assert.strictEqual(tokenFrom(null), '');
  assert.strictEqual(tokenFrom(undefined), '');
  assert.strictEqual(tokenFrom('abc123'), '');
  assert.strictEqual(tokenFrom(42), '');
});

test('tokenFrom returns empty string when token is not a usable string', () => {
  assert.strictEqual(tokenFrom({}), '');
  assert.strictEqual(tokenFrom({ token: 123 }), '');
  assert.strictEqual(tokenFrom({ token: null }), '');
  assert.strictEqual(tokenFrom({ token: '   ' }), '');
});
}

// ---- test/engine-registry--cooling-view.test.js ----
{
// coolingView turns a benched engine into the one line the roster and engine
// views print. It reads the clock in local time, so each test builds its
// cooling_until from local-time parts. The printed hh:mm then matches in any
// time zone, and no test reads today's date.

const { coolingView } = require('../lib/engine-registry');

test('prints the local hh:mm of cooling_until with the recorded reason', () => {
  const until = new Date(2026, 0, 15, 14, 32).toISOString();
  const view = coolingView({ health: { status: 'cooling', cooling_until: until, cooling_reason: 'connection dropped' } });
  assert.deepEqual(view, {
    until,
    reason: 'connection dropped',
    text: 'cooling until 14:32 (connection dropped)',
  });
});

test('pads single-digit hours and minutes to two digits', () => {
  const until = new Date(2026, 0, 15, 9, 5).toISOString();
  const view = coolingView({ health: { status: 'cooling', cooling_until: until } });
  assert.equal(view.text, 'cooling until 09:05 (stalled)');
  assert.equal(view.reason, 'stalled');
  assert.equal(view.until, until);
});

test('an engine with no cooling_until prints "later" and a null until', () => {
  const view = coolingView({ health: { status: 'cooling', cooling_reason: 'stalled' } });
  assert.equal(view.until, null);
  assert.equal(view.text, 'cooling until later (stalled)');
});

test('a missing engine or health block does not throw and falls back to the defaults', () => {
  assert.deepEqual(coolingView(null), { until: null, reason: 'stalled', text: 'cooling until later (stalled)' });
  assert.deepEqual(coolingView(undefined), { until: null, reason: 'stalled', text: 'cooling until later (stalled)' });
  assert.deepEqual(coolingView({}), { until: null, reason: 'stalled', text: 'cooling until later (stalled)' });
});

test('a blank cooling_reason falls back to stalled', () => {
  const until = new Date(2026, 0, 15, 8, 0).toISOString();
  const view = coolingView({ health: { status: 'cooling', cooling_until: until, cooling_reason: '' } });
  assert.equal(view.reason, 'stalled');
  assert.equal(view.text, 'cooling until 08:00 (stalled)');
});
}

// ---- test/engine-registry--custom-roster-job-keys.test.js ----
{
const { customRosterJobKeys } = require('../lib/engine-registry');

test('custom job keys stay in saved order and built-in jobs stay out', () => {
  const roster = {
    executor: { engine: 'claude', like: 'build' },
    'small-build': { engine: 'codex', like: 'build', model: 'gpt' },
    navigator: { engine: 'cursor' },
    'deep-review': { engine: 'grok', like: 'review' },
    notes: 'not a pick',
    validator: { engine: 'claude' },
    'search-pass': { engine: 'fable', like: 'search' },
  };
  const before = JSON.parse(JSON.stringify(roster));

  assert.deepStrictEqual(customRosterJobKeys(roster), ['small-build', 'deep-review', 'search-pass']);
  assert.deepStrictEqual(roster, before);
});

test('only real picks count, and number-like keys come out in number order', () => {
  const quiet = Symbol('quiet');
  const roster = {
    'small-build': { engine: 'codex' },
    10: { engine: 'claude' },
    2: { engine: 'grok' },
    spare: 'claude',
    list: [{ engine: 'codex' }],
    blank: { engine: '' },
    zero: { engine: 0 },
    none: { model: 'opus' },
    missing: null,
    executor: { engine: 'claude' },
    'executor-extra': { engine: 'cursor', like: 'build' },
    [quiet]: { engine: 'fable' },
  };

  assert.deepStrictEqual(customRosterJobKeys(roster), ['2', '10', 'small-build', 'executor-extra']);
  assert.deepStrictEqual(customRosterJobKeys([{ engine: 'codex' }, { engine: 'grok' }]), ['0', '1']);
});

test('empty, missing, and non-roster values return no keys', () => {
  assert.deepStrictEqual(customRosterJobKeys(undefined), []);
  assert.deepStrictEqual(customRosterJobKeys(null), []);
  assert.deepStrictEqual(customRosterJobKeys({}), []);
  assert.deepStrictEqual(customRosterJobKeys(''), []);
  assert.deepStrictEqual(customRosterJobKeys(0), []);
  assert.deepStrictEqual(customRosterJobKeys('ab'), []);
  assert.deepStrictEqual(customRosterJobKeys({
    navigator: { engine: 'cursor' },
    executor: { engine: 'claude' },
    validator: { engine: 'grok' },
  }), []);
});
}

// ---- test/engine-registry--is-claude-family-model.test.js ----
{
const { isClaudeFamilyModel } = require('../lib/engine-registry');

test('recognizes Claude family engines, aliases, and model names', () => {
  for (const model of [
    'claude', 'fable', 'haiku', 'opus', 'sonnet', 'opusplan', 'default',
    'opus 5.5', 'claude-sonnet-5-5', 'claude code opus',
  ]) {
    assert.strictEqual(isClaudeFamilyModel(model), true, model);
  }
});

test('handles whitespace, case, and long context suffixes', () => {
  for (const model of ['  OPUS  ', '  Claude   Code   sonnet  ', 'default[1m]', 'opus 5.5 [1m]']) {
    assert.strictEqual(isClaudeFamilyModel(model), true, model);
  }
});

test('rejects other engines even when their model name mentions Claude', () => {
  for (const model of [
    'codex', 'gpt-5.2', 'grok 4.7', 'gemini-3.8-flash',
    'opencode claude-opus-5-5', 'agy claude-opus-5-5-high',
  ]) {
    assert.strictEqual(isClaudeFamilyModel(model), false, model);
  }
});

test('returns false for empty and unrecognized inputs', () => {
  assert.strictEqual(isClaudeFamilyModel(), false);
  for (const model of [undefined, null, '', ' \t\n ', '[1m]', 'unknown-model', 'claude nonsense']) {
    assert.strictEqual(isClaudeFamilyModel(model), false, String(model));
  }
});
}

// ---- test/engine-registry--job-takes-any-engine.test.js ----
{
const { jobTakesAnyEngine } = require('../lib/engine-registry');

test('notes accepts any engine while ordinary and unknown jobs do not', () => {
  assert.strictEqual(jobTakesAnyEngine('notes'), true);
  for (const key of ['search', 'build', 'review', 'navigator', 'executor', 'validator', 'small-build', 'unknown-job']) {
    assert.strictEqual(jobTakesAnyEngine(key), false, key);
  }
});

test('job keys require exact spelling without trimming or case normalization', () => {
  for (const key of ['Notes', 'NOTES', ' notes', 'notes ', 'notes\n', 'note']) {
    assert.strictEqual(jobTakesAnyEngine(key), false, JSON.stringify(key));
  }
});

test('missing and empty inputs do not accept any engine', () => {
  assert.strictEqual(jobTakesAnyEngine(), false);
  for (const key of [undefined, null, '', false, 0, NaN]) {
    assert.strictEqual(jobTakesAnyEngine(key), false, String(key));
  }
});

test('inherited object property names are not registered jobs', () => {
  for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
    assert.strictEqual(jobTakesAnyEngine(key), false, key);
  }
});
}

// ---- test/engine-registry--roster-choice-for-pick.test.js ----
{
const { rosterChoiceForPick } = require('../lib/engine-registry');

// These calls use only in-memory policy, ready health, and an explicit date.
// They never load saved rosters, probe installed tools, or read environment settings.
const now = new Date('2026-06-15T12:00:00.000Z');
const options = { key: 'executor', label: 'build', source: 'project', now };

function registry() {
  return {
    engines: ['codex', 'claude'].map((id) => ({
      id, roles: ['executor'], health: { status: 'ready' },
    })),
  };
}

test('chooses the lead and preserves independent worker pins in team order', () => {
  const engines = registry();
  const pick = {
    engine: 'codex',
    workers: [
      { engine: 'codex', never_expires: true, effort: 'high', max_seconds: 120, prep: 'search' },
      { engine: 'claude', never_expires: true, effort: 'low', max_seconds: 45 },
    ],
  };
  const choice = rosterChoiceForPick(pick, 'executor', engines, options);

  assert.deepStrictEqual(choice.team, [
    { ...engines.engines[0], roster_effort: 'high', roster_max_seconds: 120, roster_prep: 'search' },
    { ...engines.engines[1], roster_effort: 'low', roster_max_seconds: 45 },
  ]);
  assert.strictEqual(choice.engine, choice.team[0]);
  assert.strictEqual(choice.backup, engines.engines[1]);
  assert.strictEqual(choice.lead_index, 0);
  assert.strictEqual(choice.pick, pick);
  assert.strictEqual(choice.source, 'project');
  assert.strictEqual(choice.job, 'build');
  assert.strictEqual(choice.reason, 'roster pick for build: codex');
  assert.deepStrictEqual(choice.walk.map((step) => step.skip), ['', '']);
  assert.strictEqual(engines.engines[0].roster_effort, undefined);
  assert.strictEqual(engines.engines[1].roster_max_seconds, undefined);
});

test('an expired lead falls back to the legacy backup without inheriting its effort', () => {
  const engines = registry();
  const choice = rosterChoiceForPick({
    engine: 'codex', until: '2026-06-13', effort: 'high',
    backup: 'claude', backup_effort: 'low', max_seconds: 90,
  }, 'executor', engines, options);

  assert.deepStrictEqual(choice.engine, {
    ...engines.engines[1], roster_effort: 'low', roster_max_seconds: 90,
  });
  assert.deepStrictEqual(choice.team, [choice.engine]);
  assert.strictEqual(choice.lead_index, 1);
  assert.strictEqual(choice.backup, null);
  assert.deepStrictEqual(choice.walk.map((step) => step.skip), ['expired', '']);
  assert.strictEqual(choice.reason, 'roster pick for build expired, using backup: claude');
});

test('returns null for empty picks, mismatched job kinds, or no usable workers', () => {
  const engines = registry();
  for (const pick of [null, undefined, {}, { engine: 'codex', workers: [] }]) {
    assert.strictEqual(rosterChoiceForPick(pick, 'executor', engines, options), null);
  }
  assert.strictEqual(rosterChoiceForPick({
    engine: 'codex', never_expires: true, like: 'search',
  }, 'executor', engines, { ...options, key: 'custom-job' }), null);
  assert.strictEqual(rosterChoiceForPick({
    engine: 'codex',
    workers: [
      { engine: 'codex', error: 'invalid worker line' },
      { engine: 'claude', until: '2026-06-13' },
    ],
  }, 'executor', engines, options), null);
  assert.strictEqual(rosterChoiceForPick({
    engine: 'codex', never_expires: true,
  }, 'executor', { engines: [] }, options), null);
});
}

// ---- test/engine-registry--roster-job-label.test.js ----
{
const { rosterJobLabel } = require('../lib/engine-registry');

test('rosterJobLabel translates built-in role keys into job names', () => {
  assert.strictEqual(rosterJobLabel('navigator'), 'search');
  assert.strictEqual(rosterJobLabel('executor'), 'build');
  assert.strictEqual(rosterJobLabel('validator'), 'review');
});

test('rosterJobLabel displays custom keys with every hyphen replaced', () => {
  assert.strictEqual(rosterJobLabel('small-build'), 'small build');
  assert.strictEqual(rosterJobLabel('deep-code-review'), 'deep code review');
  assert.strictEqual(rosterJobLabel('notes'), 'notes');
  assert.strictEqual(rosterJobLabel('two--parts'), 'two  parts');
  assert.strictEqual(rosterJobLabel('Navigator'), 'Navigator');
});

test('rosterJobLabel returns an empty label for absent or empty keys', () => {
  assert.strictEqual(rosterJobLabel(), '');
  assert.strictEqual(rosterJobLabel(undefined), '');
  assert.strictEqual(rosterJobLabel(null), '');
  assert.strictEqual(rosterJobLabel(''), '');
});
}

// ---- test/engine-resource--agent-start-line-text.test.js ----
{
const { agentStartLineText } = require('../lib/engine-resource');

test('a startup hit with a fix names the file, the line, and the guarded change', () => {
  const text = agentStartLineText({
    file: '~/.zshrc',
    line: 1,
    fix: '[ -S "$SSH_AUTH_SOCK" ] || eval "$(ssh-agent -s)"',
  });
  assert.strictEqual(
    text,
    'likely source: ~/.zshrc line 1 starts a new ssh-agent in every shell that reads it; to start one only when none is reachable, change it to: [ -S "$SSH_AUTH_SOCK" ] || eval "$(ssh-agent -s)"',
  );
});

test('a startup hit with no fix names only the source line', () => {
  const text = agentStartLineText({ file: '~/.zprofile', line: 40 });
  assert.strictEqual(
    text,
    'likely source: ~/.zprofile line 40 starts a new ssh-agent in every shell that reads it',
  );
});

test('an empty fix is left off, and a missing argument throws', () => {
  assert.strictEqual(
    agentStartLineText({ file: '', line: 0, fix: '' }),
    'likely source:  line 0 starts a new ssh-agent in every shell that reads it',
  );
  assert.throws(() => agentStartLineText(), TypeError);
});
}

// ---- test/feedback-triage--render-feedback-triage-brief.test.js ----
{
const { renderFeedbackTriageBrief } = require('../lib/feedback-triage');

function brief(overrides = {}) {
  return {
    feedback_id: 'feedback-example',
    workspace: 'example-workspace',
    verify_command: 'node --test test/example.test.js',
    steps_to_reproduce: ['Open the feedback view.', 'Submit a report.'],
    verdict_contract: {
      'cannot reproduce': 'The reported steps pass.',
      reproduced: 'The reported action fails.',
      'already fixed on master': 'The same steps pass on master.',
      extra: 'This must not appear.',
    },
    ...overrides,
  };
}

test('renders the complete brief with numbered steps and contracts in canonical order', () => {
  const input = brief();
  const before = JSON.stringify(input);

  assert.strictEqual(renderFeedbackTriageBrief(input), [
    'feedback triage feedback-example',
    'workspace: example-workspace',
    'verify: node --test test/example.test.js',
    '',
    'steps to reproduce:',
    '1. Open the feedback view.',
    '2. Submit a report.',
    '',
    'verdict contract:',
    '- reproduced: The reported action fails.',
    '- already fixed on master: The same steps pass on master.',
    '- cannot reproduce: The reported steps pass.',
  ].join('\n'));
  assert.strictEqual(JSON.stringify(input), before);
});

test('renders an empty step list without inventing steps or losing section spacing', () => {
  const output = renderFeedbackTriageBrief(brief({ steps_to_reproduce: [] }));

  assert.strictEqual(output, [
    'feedback triage feedback-example',
    'workspace: example-workspace',
    'verify: node --test test/example.test.js',
    '',
    'steps to reproduce:',
    '',
    'verdict contract:',
    '- reproduced: The reported action fails.',
    '- already fixed on master: The same steps pass on master.',
    '- cannot reproduce: The reported steps pass.',
  ].join('\n'));
});

test('preserves punctuation, unicode, and command text in supplied values', () => {
  const output = renderFeedbackTriageBrief(brief({
    feedback_id: 'report: café',
    workspace: 'workspace with spaces',
    verify_command: 'npm test -- --flag=value',
    steps_to_reproduce: ['Keep  two spaces: café & <text>.'],
  }));

  assert.ok(output.startsWith('feedback triage report: café\nworkspace: workspace with spaces\nverify: npm test -- --flag=value\n'));
  assert.ok(output.includes('\n1. Keep  two spaces: café & <text>.\n'));
});

test('rejects a brief whose required step list is missing', () => {
  const input = brief();
  delete input.steps_to_reproduce;

  assert.throws(() => renderFeedbackTriageBrief(input), TypeError);
});
}

// ---- test/first-minute--first-talk-json.test.js ----
{
const { firstTalkJson } = require('../lib/first-minute');

// This function and its command-formatting helpers use only their arguments.
// No home, filesystem, environment, git, or clock fixtures are needed.
test('firstTalkJson describes a newly claimed starter and its next action', () => {
  const starter = { display_id: 'T42', title: 'Build a garden planner' };

  assert.deepStrictEqual(firstTalkJson({ starter, person: 'alex' }), {
    schema: 'atris.one_lap.v1',
    ok: true,
    status: 'started',
    next_action: 'atris "add a test for the claimed task"',
    task: { display_id: 'T42', title: 'Build a garden planner' },
  });
  assert.deepStrictEqual(starter, {
    display_id: 'T42', title: 'Build a garden planner',
  });
});

test('firstTalkJson respects open and review starter statuses', () => {
  for (const [status, person, command] of [
    ['open', 'alex', 'atris task claim T42 --as alex'],
    ['open', '', 'atris task claim T42 --as operator'],
    ['review', 'alex', 'atris task accept T42'],
  ]) {
    assert.deepStrictEqual(firstTalkJson({
      starter: { display_id: 'T42', title: 'Garden planner', status },
      person,
    }), {
      schema: 'atris.one_lap.v1',
      ok: true,
      status: 'started',
      next_action: command,
      task: { display_id: 'T42', title: 'Garden planner' },
    });
  }
});

test('firstTalkJson without an identifier normalizes the title for a new task', () => {
  assert.deepStrictEqual(firstTalkJson({
    starter: { title: '  Build\n a   garden planner?!  ', status: 'review' },
    folder: 'garden',
  }), {
    schema: 'atris.one_lap.v1',
    ok: true,
    status: 'started',
    next_action: 'atris task new "Build a garden planner"',
    task: null,
  });
});

test('firstTalkJson handles empty input and falls back to the folder', () => {
  const empty = {
    schema: 'atris.one_lap.v1',
    ok: true,
    status: 'started',
    next_action: 'atris task new "this folder"',
    task: null,
  };
  assert.deepStrictEqual(firstTalkJson(), empty);
  assert.deepStrictEqual(firstTalkJson({}), empty);
  assert.deepStrictEqual(firstTalkJson({ starter: null, folder: '' }), empty);
  assert.deepStrictEqual(firstTalkJson({
    starter: { display_id: '', title: ' \n ' }, folder: 'garden',
  }), { ...empty, next_action: 'atris task new "garden"' });
});
}

// ---- test/first-minute--human-starter-task.test.js ----
{
// humanStarterTask picks the onboarding task a person is working on. It takes
// only the task list, so the tests pass fixed timestamps and never touch the
// clock, the filesystem, or the environment.

const { humanStarterTask } = require('../lib/first-minute');

const starterBySource = (fields) => ({
  metadata: { source: 'context_gatherer' },
  ...fields,
});

const starterByTag = (fields) => ({
  tag: 'onboarding',
  ...fields,
});

test('picks the newest starter task the person claimed', () => {
  const older = starterBySource({ id: 'older', status: 'claimed', claimed_by: 'maya', updated_at: 1000 });
  const newest = starterByTag({ id: 'newest', status: 'review', claimed_by: 'maya', updated_at: 3000 });
  const otherPerson = starterBySource({ id: 'other', status: 'claimed', claimed_by: 'sam', updated_at: 5000 });
  const notStarter = { id: 'seed', metadata: { source: 'init_seed' }, status: 'claimed', claimed_by: 'maya', updated_at: 9000 };
  const wrongStatus = starterBySource({ id: 'done', status: 'done', claimed_by: 'maya', updated_at: 8000 });

  const picked = humanStarterTask([older, otherPerson, notStarter, wrongStatus, newest], 'maya');

  assert.strictEqual(picked, newest);
  assert.strictEqual(picked.id, 'newest');
});

test('falls back to the newest starter in the list when the person has none', () => {
  const maya = starterBySource({ id: 'maya', status: 'claimed', claimed_by: 'maya', updated_at: 1000 });
  const sam = starterBySource({ id: 'sam', status: 'claimed', claimed_by: 'sam', updated_at: 5000 });
  const tasks = [maya, sam];

  assert.strictEqual(humanStarterTask(tasks, 'nobody').id, 'sam');
  assert.strictEqual(humanStarterTask(tasks, '').id, 'sam');
  assert.strictEqual(humanStarterTask(tasks).id, 'sam');
});

test('returns null for empty, missing, or non-list input', () => {
  assert.strictEqual(humanStarterTask([]), null);
  assert.strictEqual(humanStarterTask([], 'maya'), null);
  assert.strictEqual(humanStarterTask(undefined, 'maya'), null);
  assert.strictEqual(humanStarterTask(null, 'maya'), null);
  assert.strictEqual(humanStarterTask('not a list', 'maya'), null);
});

test('returns null when no task is a starter, even if it is claimed by the person', () => {
  const seed = { id: 'seed', metadata: { source: 'init_seed' }, status: 'claimed', claimed_by: 'maya', updated_at: 1000 };
  const plain = { id: 'plain', status: 'claimed', claimed_by: 'maya', updated_at: 2000 };

  assert.strictEqual(humanStarterTask([seed, plain], 'maya'), null);
});

test('the statuses option replaces the default claimed and review list', () => {
  const done = starterBySource({ id: 'done', status: 'done', claimed_by: 'maya', updated_at: 4000 });
  const claimed = starterBySource({ id: 'claimed', status: 'claimed', claimed_by: 'maya', updated_at: 6000 });

  assert.strictEqual(humanStarterTask([done, claimed], 'maya').id, 'claimed');
  assert.strictEqual(humanStarterTask([done, claimed], 'maya', { statuses: ['done'] }).id, 'done');
  assert.strictEqual(humanStarterTask([done], 'maya', { statuses: [] }), null);
});

test('trims the person name before matching claimed_by', () => {
  const maya = starterBySource({ id: 'maya', status: 'claimed', claimed_by: 'maya', updated_at: 1000 });
  const sam = starterBySource({ id: 'sam', status: 'claimed', claimed_by: 'sam', updated_at: 5000 });

  assert.strictEqual(humanStarterTask([maya, sam], '  maya  ').id, 'maya');
});

test('ranks by created_at when updated_at is missing', () => {
  const early = starterBySource({ id: 'early', status: 'claimed', claimed_by: 'maya', created_at: 100 });
  const late = starterBySource({ id: 'late', status: 'claimed', claimed_by: 'maya', created_at: 200 });

  assert.strictEqual(humanStarterTask([late, early], 'maya').id, 'late');
});

test('does not reorder the caller array', () => {
  const first = starterBySource({ id: 'first', status: 'claimed', claimed_by: 'maya', updated_at: 1000 });
  const second = starterBySource({ id: 'second', status: 'claimed', claimed_by: 'maya', updated_at: 2000 });
  const tasks = [first, second];

  assert.strictEqual(humanStarterTask(tasks, 'maya').id, 'second');
  assert.deepStrictEqual(tasks.map((task) => task.id), ['first', 'second']);
});
}

// ---- test/first-minute--is-certified-review.test.js ----
{
const { isCertifiedReview } = require('../lib/first-minute');

test('explicit boolean certification in either source certifies a review', () => {
  assert.strictEqual(isCertifiedReview({ review: { agent_certified: true } }), true);
  assert.strictEqual(isCertifiedReview({ metadata: { agent_certified: true } }), true);
  assert.strictEqual(isCertifiedReview({
    review: { agent_certified: false, agent_review_pass_count: 1 },
    metadata: { agent_certified: true },
  }), true);
  assert.strictEqual(isCertifiedReview({ review: { agent_certified: 'true' } }), false);
  assert.strictEqual(isCertifiedReview({ metadata: { agent_certified: 1 } }), false);
});

test('two review passes are sufficient, including numeric strings and metadata', () => {
  for (const source of ['review', 'metadata']) {
    for (const count of [0, 1, -1]) {
      assert.strictEqual(isCertifiedReview({ [source]: { agent_review_pass_count: count } }), false);
    }
    for (const count of [2, 3, '2']) {
      assert.strictEqual(isCertifiedReview({ [source]: { agent_review_pass_count: count } }), true);
    }
  }
});

test('a truthy review count takes precedence while zero falls back to metadata', () => {
  assert.strictEqual(isCertifiedReview({
    review: { agent_review_pass_count: 1 },
    metadata: { agent_review_pass_count: 3 },
  }), false);
  assert.strictEqual(isCertifiedReview({
    review: { agent_review_pass_count: 0 },
    metadata: { agent_review_pass_count: 2 },
  }), true);
  assert.strictEqual(isCertifiedReview({
    review: { agent_review_pass_count: '0' },
    metadata: { agent_review_pass_count: 2 },
  }), false);
});

test('missing or empty review data is uncertified', () => {
  assert.strictEqual(isCertifiedReview(), false);
  for (const task of [null, {}, { review: {} }, { metadata: {} }, { review: null, metadata: null }]) {
    assert.strictEqual(isCertifiedReview(task), false);
  }
});

test('invalid numeric counts are uncertified unless explicitly certified', () => {
  assert.strictEqual(isCertifiedReview({ review: { agent_review_pass_count: 'invalid' } }), false);
  assert.strictEqual(isCertifiedReview({ metadata: { agent_review_pass_count: 'invalid' } }), false);
  assert.strictEqual(isCertifiedReview({
    review: { agent_review_pass_count: 'invalid' },
    metadata: { agent_certified: true },
  }), true);
});
}

// ---- test/first-minute--is-fresh-workspace.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isFreshWorkspace } = require('../lib/first-minute');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'first-minute-fresh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('an empty folder is fresh until an atris directory exists', (t) => {
  const root = workspace(t);
  assert.strictEqual(isFreshWorkspace(root), true);

  fs.mkdirSync(path.join(root, 'atris'));
  assert.strictEqual(isFreshWorkspace(root), false);
});

test('ordinary project files and a hidden .atris directory still count as fresh', (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, 'README.md'), '# Example project\n');
  fs.mkdirSync(path.join(root, '.atris'));
  assert.strictEqual(isFreshWorkspace(root), true);
});

test('a file named atris also makes the workspace non-fresh', (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, 'atris'), '');
  assert.strictEqual(isFreshWorkspace(root), false);
});

test('a missing root is fresh and the check does not create it', (t) => {
  const root = path.join(workspace(t), 'missing');
  assert.strictEqual(isFreshWorkspace(root), true);
  assert.strictEqual(fs.existsSync(root), false);
});
}

// ---- test/first-minute--list-user-visible-work.test.js ----
{
require('./helpers/clean-temp');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { listUserVisibleWork } = require('../lib/first-minute');

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-first-minute-'));
}

test('listUserVisibleWork returns visible files and non-empty dirs sorted', () => {
  const root = makeRoot();
  fs.writeFileSync(path.join(root, 'zeta.txt'), 'z');
  fs.writeFileSync(path.join(root, 'alpha.md'), 'a');
  fs.mkdirSync(path.join(root, 'middle-dir'));
  fs.writeFileSync(path.join(root, 'middle-dir', 'inner.js'), 'x');

  const result = listUserVisibleWork(root);

  assert.deepStrictEqual(result, ['alpha.md', 'middle-dir', 'zeta.txt']);
});

test('listUserVisibleWork hides dotfiles, task db files, and empty dirs', () => {
  const root = makeRoot();
  fs.writeFileSync(path.join(root, '.hidden'), 'h');
  fs.writeFileSync(path.join(root, '.atris-later'), 'l');
  fs.writeFileSync(path.join(root, 'tasks.db'), 'd');
  fs.writeFileSync(path.join(root, 'tasks.db-wal'), 'w');
  fs.writeFileSync(path.join(root, 'tasks.db-shm'), 's');
  fs.mkdirSync(path.join(root, '.config'));
  fs.writeFileSync(path.join(root, '.config', 'x'), 'x');
  fs.mkdirSync(path.join(root, 'empty-dir'));
  fs.mkdirSync(path.join(root, 'only-hidden'));
  fs.writeFileSync(path.join(root, 'only-hidden', '.secret'), 's');
  fs.writeFileSync(path.join(root, 'real.txt'), 'r');

  const result = listUserVisibleWork(root);

  assert.deepStrictEqual(result, ['real.txt']);
});

test('listUserVisibleWork returns empty array for missing or empty roots', () => {
  const missing = path.join(makeRoot(), 'does-not-exist');
  assert.deepStrictEqual(listUserVisibleWork(missing), []);

  const empty = makeRoot();
  assert.deepStrictEqual(listUserVisibleWork(empty), []);
});
}

// ---- test/first-minute--spoken-later-note.test.js ----
{
const { spokenLaterNote } = require('../lib/first-minute');

test('spokenLaterNote normalizes whitespace and removes trailing punctuation', () => {
  assert.strictEqual(
    spokenLaterNote('  Finish\t the checkout\nflow, then review it.!?;:  '),
    'Finish the checkout flow, then review it',
  );
  assert.strictEqual(spokenLaterNote('Keep the API-name (v2)'), 'Keep the API-name (v2)');
});

test('spokenLaterNote returns an empty string for missing or blank notes', () => {
  for (const value of [undefined, null, '', ' \t\r\n ', false, 0, '!?;:,']) {
    assert.strictEqual(spokenLaterNote(value), '', `input: ${String(value)}`);
  }
});

test('spokenLaterNote preserves existing ellipses', () => {
  assert.strictEqual(spokenLaterNote('  Pick this up later...  '), 'Pick this up later...');
});

test('spokenLaterNote clips long notes at a word boundary', () => {
  const prefix = 'a'.repeat(60);
  assert.strictEqual(
    spokenLaterNote(`${prefix} finish the checkout tomorrow`),
    `${prefix} finish...`,
  );
});

test('spokenLaterNote respects the length limit even without word boundaries', () => {
  assert.strictEqual(spokenLaterNote('x'.repeat(72)), 'x'.repeat(72));
  assert.strictEqual(spokenLaterNote('x'.repeat(73)), `${'x'.repeat(69)}...`);
});
}

// ---- test/first-minute--task-started-at.test.js ----
{
const { taskStartedAt } = require('../lib/first-minute');

// Fixed instants, built with Date.UTC so no clock or local time zone is read.
const CREATED = Date.UTC(2026, 9, 1, 9, 0, 0);
const CLAIMED = Date.UTC(2026, 9, 2, 15, 30, 0);

test('taskStartedAt prefers claimed_at over created_at when both are numbers', () => {
  const task = { created_at: CREATED, claimed_at: CLAIMED };
  assert.strictEqual(taskStartedAt(task), CLAIMED);
});

test('taskStartedAt falls back to created_at when claimed_at is missing, null, or empty', () => {
  assert.strictEqual(taskStartedAt({ created_at: CREATED }), CREATED);
  assert.strictEqual(taskStartedAt({ created_at: CREATED, claimed_at: null }), CREATED);
  assert.strictEqual(taskStartedAt({ created_at: CREATED, claimed_at: '' }), CREATED);
});

test('taskStartedAt reads ISO strings with a Z suffix as UTC milliseconds', () => {
  const task = {
    created_at: '2026-10-01T09:00:00Z',
    claimed_at: '2026-10-02T15:30:00.000Z',
  };
  assert.strictEqual(taskStartedAt(task), CLAIMED);
  assert.strictEqual(taskStartedAt({ created_at: '2026-10-01T09:00:00Z' }), CREATED);
});

test('taskStartedAt treats a numeric string as milliseconds', () => {
  assert.strictEqual(taskStartedAt({ claimed_at: String(CLAIMED) }), CLAIMED);
});

test('taskStartedAt treats a zero claimed_at as unset and uses created_at', () => {
  assert.strictEqual(taskStartedAt({ claimed_at: 0, created_at: CREATED }), CREATED);
});

test('taskStartedAt falls back to created_at when claimed_at cannot be parsed', () => {
  const task = { claimed_at: 'not a date', created_at: CREATED };
  assert.strictEqual(taskStartedAt(task), CREATED);
});

test('taskStartedAt returns 0 for a missing task or a task with no usable timestamps', () => {
  assert.strictEqual(taskStartedAt(null), 0);
  assert.strictEqual(taskStartedAt(undefined), 0);
  assert.strictEqual(taskStartedAt({}), 0);
  assert.strictEqual(taskStartedAt({ claimed_at: 'not a date', created_at: 'also not' }), 0);
});
}

// ---- test/functional-owner--list-workspace-member-slugs.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listWorkspaceMemberSlugs } = require('../lib/functional-owner');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'functional-owner-slugs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function addMember(root, name, contents = '# Member\n') {
  const directory = path.join(root, 'atris', 'team', name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'MEMBER.md'), contents);
}

test('lists member folders and excludes templates, files, and folders without MEMBER.md', (t) => {
  const root = workspace(t);
  addMember(root, 'architect');
  addMember(root, 'validator');
  addMember(root, '_template');
  const team = path.join(root, 'atris', 'team');
  fs.mkdirSync(path.join(team, 'unfinished'));
  fs.mkdirSync(path.join(team, 'lowercase-card'));
  fs.writeFileSync(path.join(team, 'lowercase-card', 'member.txt'), '# Member\n');
  fs.writeFileSync(path.join(team, 'README.md'), '# Team\n');

  const result = listWorkspaceMemberSlugs(root);
  assert.ok(result instanceof Set);
  assert.deepStrictEqual(result, new Set(['architect', 'validator']));
});

test('normalizes folder names, deduplicates slugs, and includes parked members', (t) => {
  const root = workspace(t);
  addMember(root, ' Task Planner! ');
  addMember(root, 'task_planner');
  addMember(root, 'Wiki...Miner');
  addMember(root, 'researcher', '---\nstatus: parked\n---\n');

  assert.deepStrictEqual(
    listWorkspaceMemberSlugs(root),
    new Set(['task-planner', 'wiki-miner', 'researcher'])
  );
});

test('returns an empty set for missing, empty, or non-directory team paths', (t) => {
  const root = workspace(t);
  assert.deepStrictEqual(listWorkspaceMemberSlugs(root), new Set());

  const team = path.join(root, 'atris', 'team');
  fs.mkdirSync(team, { recursive: true });
  assert.deepStrictEqual(listWorkspaceMemberSlugs(root), new Set());

  fs.rmdirSync(team);
  fs.writeFileSync(team, 'not a directory\n');
  assert.deepStrictEqual(listWorkspaceMemberSlugs(root), new Set());
});
}

// ---- test/functional-owner--normalize-owner-slug.test.js ----
{
const { normalizeOwnerSlug } = require('../lib/functional-owner');

test('normalizes owner names and preserves existing slugs', () => {
  assert.strictEqual(normalizeOwnerSlug('  Task Planner  '), 'task-planner');
  assert.strictEqual(normalizeOwnerSlug('mission-lead'), 'mission-lead');
  assert.strictEqual(normalizeOwnerSlug('Owner 42'), 'owner-42');
});

test('collapses punctuation and whitespace and removes boundary separators', () => {
  assert.strictEqual(normalizeOwnerSlug('__Wiki...MINER / Team--2!!'), 'wiki-miner-team-2');
  assert.strictEqual(normalizeOwnerSlug('\tSignal\nScout\r\n'), 'signal-scout');
  assert.strictEqual(normalizeOwnerSlug('caf\u00e9 owner'), 'caf-owner');
});

test('returns an empty slug for missing, falsy, or separator-only input', () => {
  for (const value of [undefined, null, '', false, 0, NaN, ' \t\n ', '___!!!', '\u65e5\u672c']) {
    assert.strictEqual(normalizeOwnerSlug(value), '');
  }
  assert.strictEqual(normalizeOwnerSlug(), '');
});

test('converts truthy non-string input before normalization', () => {
  assert.strictEqual(normalizeOwnerSlug(123), '123');
  assert.strictEqual(normalizeOwnerSlug(true), 'true');
});
}

// ---- test/gm-bet--mission-objective.test.js ----
{
const { missionObjective } = require('../lib/gm-bet');

const yesRule = 'rule: a step marked "your yes" is locked until the owner says yes: publishing, pushing tags, releases, posting, sending, and merging to master are held by the guard on your PATH. when you reach that step, run the command once; it is held, and the owner gets a yes card. do the other steps, wait for the ping from gm-phone that says yes, then run it again. never work around the guard.';

function bet(overrides = {}) {
  return {
    title: 'Write the setup guide...  ',
    why_now: 'New users need a first step.',
    expect: 'ten completed setups',
    metric_source: 'setup reports',
    check_date: '2030-06-15',
    steps: [],
    ...overrides,
  };
}

test('formats the objective, numbered steps, approval, details, and check', () => {
  const result = missionObjective(bet({
    steps: [
      { who: 'team', member: 'writer', text: 'Draft the guide', detail: 'Include one example' },
      { who: 'team', text: 'Check the example' },
      { who: 'you', member: 'publisher', text: 'Publish the guide' },
    ],
    verify: 'node --test test/guide.test.js',
  }));

  assert.strictEqual(result, [
    'Write the setup guide.',
    'why now: New users need a first step.',
    'we expect ten completed setups, read from setup reports on 2030-06-15.',
    'steps: 1. [writer] Draft the guide (Include one example) 2. [team] Check the example 3. [your yes] Publish the guide',
    'done means this check passes: node --test test/guide.test.js',
    yesRule,
  ].join(' '));
});

test('chains handoffs only when a team step changes the assigned member', () => {
  const input = bet({ steps: [
    { who: 'team', member: 'writer', text: 'Draft' },
    { who: 'you', member: 'owner', text: 'Approve' },
    { who: 'team', text: 'Check spelling' },
    { who: 'team', member: 'editor', text: 'Edit' },
    { who: 'team', member: 'editor', text: 'Proofread' },
    { who: 'team', member: 'writer', text: 'Revise' },
  ] });
  const expected = 'handoffs: you are writer; do your steps, then pass each step that belongs to another member with atris member handoff writer editor "[idea-7] Edit", then atris member handoff editor writer "[idea-7] Revise".';

  assert.ok(missionObjective(input, { owner: 'writer', betId: 'idea-7' }).includes(expected));
  assert.ok(missionObjective(input, { owner: 'writer' }).includes(
    'atris member handoff writer editor "Edit", then atris member handoff editor writer "Revise".',
  ));
  assert.ok(!missionObjective(input).includes('handoffs:'));
});

test('empty steps omit optional handoffs and verification but retain the approval rule', () => {
  assert.strictEqual(missionObjective(bet(), { owner: 'writer' }), [
    'Write the setup guide.',
    'why now: New users need a first step.',
    'we expect ten completed setups, read from setup reports on 2030-06-15.',
    'steps: ',
    yesRule,
  ].join(' '));
});

test('missing steps are rejected rather than producing an incomplete objective', () => {
  assert.throws(() => missionObjective(bet({ steps: undefined })), TypeError);
});
}

// ---- test/gm-season--replay-rows.test.js ----
{
const { replayRows } = require('../lib/gm-season');

// replayRows is pure: plays in, row keys out. No clock, no disk, no env.
function play(member, club = undefined) {
  return club === undefined ? { member, kind: 'landed' } : { member, club, kind: 'landed' };
}

test('replayRows ranks members by play count, ties by name, and ignores input order', () => {
  const plays = [
    play('dee'),
    play('bo'),
    play('ana'),
    play('cy'),
    play('ana'),
    play('bo'),
    play('ana'),
    play('cy'),
  ];
  assert.deepStrictEqual(replayRows(plays), ['ana', 'bo', 'cy', 'dee']);
  assert.deepStrictEqual(replayRows(plays.slice().reverse()), ['ana', 'bo', 'cy', 'dee']);
});

test('replayRows caps the rows at limit, and at ten by default', () => {
  const plays = [play('ana'), play('ana'), play('bo'), play('cy')];
  assert.deepStrictEqual(replayRows(plays, { limit: 2 }), ['ana', 'bo']);
  assert.deepStrictEqual(replayRows(plays, { limit: 0 }), []);

  const twelve = Array.from({ length: 12 }, (_, i) => play(`m${String(i).padStart(2, '0')}`));
  const defaultRows = replayRows(twelve);
  assert.equal(defaultRows.length, 10);
  assert.deepStrictEqual(defaultRows, Array.from({ length: 10 }, (_, i) => `m${String(i).padStart(2, '0')}`));
});

test('replayRows keys by club in league mode, labels missing clubs "?", and skips missing members', () => {
  const plays = [
    play('ana', 'alpha'),
    play('bo', 'alpha'),
    play('ana', 'beta'),
    play('cy'),
  ];
  assert.deepStrictEqual(replayRows(plays, { byClub: true }), ['alpha', '?', 'beta']);

  const noMember = [play(''), play(null), play('ana')];
  assert.deepStrictEqual(replayRows(noMember), ['ana']);
});

test('replayRows returns no rows for empty input', () => {
  assert.deepStrictEqual(replayRows(), []);
  assert.deepStrictEqual(replayRows([]), []);
  assert.deepStrictEqual(replayRows([], { byClub: true }), []);
});
}

// ---- test/gm-target--load-claim-history.test.js ----
{
const { DatabaseSync } = require('node:sqlite');
const { loadClaimHistory } = require('../lib/gm-target');

// No filesystem or home-directory access: each test owns an in-memory database.
function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, workspace_root TEXT, status TEXT);
    CREATE TABLE task_events (
      task_id TEXT, workspace_root TEXT, event_type TEXT,
      actor TEXT, created_at INTEGER, version INTEGER
    );
  `);
  return db;
}

function event(db, task, workspace, type, actor, at, version) {
  db.prepare('INSERT INTO task_events VALUES (?, ?, ?, ?, ?, ?)')
    .run(task, workspace, type, actor, at, version);
  return Object.assign(Object.create(null), {
    task_id: task, event_type: type, actor, created_at: at, version,
  });
}

test('loads full histories for recent workspace tasks in task and version order', t => {
  const db = database(t);
  const since = Date.parse('2025-01-15T00:00:00Z');
  const later = event(db, 'b', 'workspace', 'completed', 'bea', since + 1, 2);
  const first = event(db, 'a', 'workspace', 'claimed', 'ada', since - 100, 1);
  const boundary = event(db, 'a', 'workspace', 'proof_ready', 'ada', since, 2);
  const earlier = event(db, 'b', 'workspace', 'claimed', 'bea', since - 200, 1);
  event(db, 'old', 'workspace', 'claimed', 'old', since - 1, 1);
  event(db, 'foreign', 'elsewhere', 'claimed', 'other', since + 1, 1);

  const history = loadClaimHistory(db, 'workspace', since);
  assert.ok(history instanceof Map);
  assert.deepStrictEqual([...history], [
    ['a', [first, boundary]],
    ['b', [earlier, later]],
  ]);
});

test('includes old currently claimed tasks and does not duplicate recent claims', t => {
  const db = database(t);
  const since = Date.parse('2025-01-15T00:00:00Z');
  const insert = db.prepare('INSERT INTO tasks VALUES (?, ?, ?)');
  insert.run('old', 'workspace', 'claimed');
  insert.run('recent', 'workspace', 'claimed');
  insert.run('released', 'workspace', 'open');
  insert.run('foreign', 'elsewhere', 'claimed');
  const old = event(db, 'old', 'workspace', 'claimed', null, since - 100, 1);
  const recent = event(db, 'recent', 'workspace', 'claimed', 'ada', since, 1);
  event(db, 'released', 'workspace', 'claim_released', 'bea', since - 1, 1);
  event(db, 'foreign', 'elsewhere', 'claimed', 'other', since - 1, 1);

  assert.deepStrictEqual([...loadClaimHistory(db, 'workspace', since)], [
    ['old', [old]],
    ['recent', [recent]],
  ]);
});

test('returns an empty map when no histories match', t => {
  const db = database(t);
  const since = Date.parse('2025-01-15T00:00:00Z');
  assert.deepStrictEqual(loadClaimHistory(db, 'workspace', since), new Map());
  event(db, 'foreign', 'elsewhere', 'claimed', 'other', since, 1);
  assert.deepStrictEqual(loadClaimHistory(db, 'workspace', since), new Map());
});

test('propagates database query errors', t => {
  const db = database(t);
  db.exec('DROP TABLE task_events');
  assert.throws(() => loadClaimHistory(db, 'workspace', 0), /no such table: task_events/);
});
}

// ---- test/gm-target--week-key.test.js ----
{
const { weekKey } = require('../lib/gm-target');

// Every date is built from local parts so the expected key is the same in any
// time zone: weekKey reads the local calendar, and so do these.
const local = (y, m, d, h = 12, min = 0, s = 0, ms = 0) => new Date(y, m - 1, d, h, min, s, ms).getTime();

test('weekKey gives the local monday date for any day in that week', () => {
  // Monday 2026-10-19 through Sunday 2026-10-25 all belong to the week of the 19th.
  for (let day = 19; day <= 25; day += 1) {
    assert.strictEqual(weekKey(local(2026, 10, day)), '2026-10-19', `oct ${day}`);
  }
  // A Monday maps to itself, a Wednesday to the Monday before it.
  assert.strictEqual(weekKey(local(2026, 10, 19)), '2026-10-19');
  assert.strictEqual(weekKey(local(2026, 10, 21)), '2026-10-19');
});

test('weekKey rolls over at monday local midnight, not at sunday', () => {
  assert.strictEqual(weekKey(local(2026, 10, 19, 0, 0, 0, 0)), '2026-10-19');
  assert.strictEqual(weekKey(local(2026, 10, 19, 0, 0, 0, 0) - 1), '2026-10-12');
  assert.strictEqual(weekKey(local(2026, 10, 25, 23, 59, 59, 999)), '2026-10-19');
  assert.strictEqual(weekKey(local(2026, 10, 26, 0, 0, 0, 0)), '2026-10-26');
});

test('weekKey crosses month, year, and leap-day boundaries', () => {
  // Sunday 2026-11-01 still counts toward the week that began 2026-10-26.
  assert.strictEqual(weekKey(local(2026, 11, 1)), '2026-10-26');
  // Thursday 2026-01-01 belongs to the week that began Monday 2025-12-29.
  assert.strictEqual(weekKey(local(2026, 1, 1)), '2025-12-29');
  // Thursday 2024-02-29 (leap day) belongs to the week of Monday 2024-02-26.
  assert.strictEqual(weekKey(local(2024, 2, 29)), '2024-02-26');
  // Monday 2024-03-04 is the first day of the next week.
  assert.strictEqual(weekKey(local(2024, 3, 4)), '2024-03-04');
});

test('weekKey stays on the right monday across daylight saving changes', () => {
  // US clocks moved on 2026-03-08 and 2026-11-01; by-date math must not slip a day.
  assert.strictEqual(weekKey(local(2026, 3, 8)), '2026-03-02');
  assert.strictEqual(weekKey(local(2026, 3, 9)), '2026-03-09');
  assert.strictEqual(weekKey(local(2026, 11, 2)), '2026-11-02');
  assert.strictEqual(weekKey(local(2026, 11, 1, 23, 30)), '2026-10-26');
});

test('weekKey always returns a zero-padded YYYY-MM-DD string that sorts by week', () => {
  const key = weekKey(local(2026, 1, 7));
  assert.strictEqual(key, '2026-01-05');
  assert.match(key, /^\d{4}-\d{2}-\d{2}$/);

  const keys = [local(2026, 1, 1), local(2025, 12, 20), local(2026, 10, 21), local(2026, 2, 3)].map(weekKey);
  assert.deepStrictEqual(keys, ['2025-12-29', '2025-12-15', '2026-10-19', '2026-02-02']);
  assert.deepStrictEqual([...keys].sort(), ['2025-12-15', '2025-12-29', '2026-02-02', '2026-10-19']);
});

test('weekKey gives the same key for two moments in one week and different keys across weeks', () => {
  assert.strictEqual(weekKey(local(2026, 10, 20, 1)), weekKey(local(2026, 10, 24, 23)));
  assert.notStrictEqual(weekKey(local(2026, 10, 25, 23)), weekKey(local(2026, 10, 26, 1)));
});

test('weekKey on an unusable moment never yields a valid week key', () => {
  for (const bad of [NaN, 'not a date', {}]) {
    assert.doesNotMatch(weekKey(bad), /^\d{4}-\d{2}-\d{2}$/, String(bad));
  }
});
}

// ---- test/hire--render-hire.test.js ----
{
const { renderHire } = require('../commands/hire');

// Fixed clock: every relative time in the output is computed from this, never from the real one.
const NOW = Date.parse('2026-10-23T23:00:00Z');
const CHECK_IN = 'Check in each morning: atris hires';

test('renderHire lays out a new hire with every field', () => {
  const out = renderHire({
    created: true,
    member: { name: 'Maya', job: 'grow the newsletter' },
    inbox: { address: 'maya@example.test' },
    allowance: { monthly_usd: 50, note: 'Resets on the 1st.' },
    schedule: { label: 'nightly at 2 AM', enabled: true },
    next_run_at: '2026-10-24T02:00:00Z',
    outreach: { requested: true, note: 'Uses a normal inbox for now.' },
  }, NOW);

  assert.strictEqual(out, [
    'Hired Maya.',
    'Job: grow the newsletter',
    'Inbox: maya@example.test',
    'Allowance: $50 a month. You still approve every purchase.',
    '  Resets on the 1st.',
    'Works nightly at 2 AM. First run in 3 h.',
    'Outreach: Uses a normal inbox for now.',
    '',
    CHECK_IN,
  ].join('\n'));
});

test('renderHire says so when the hire already existed, and respects a paused schedule', () => {
  const out = renderHire({
    created: false,
    member: { name: 'Leo' },
    allowance: { monthly_usd: 0 },
    schedule: { label: 'hourly', enabled: false },
    next_run_at: '2026-10-24T02:00:00Z',
  }, NOW);

  assert.strictEqual(out, [
    'Leo was already hired. Same hire, nothing duplicated.',
    'Allowance: none. It cannot ask to spend money.',
    'Works hourly. Asleep right now.',
    '',
    CHECK_IN,
  ].join('\n'));
  assert.doesNotMatch(out, /First run/);
  assert.doesNotMatch(out, /Inbox:/);
  assert.doesNotMatch(out, /Outreach:/);
});

test('renderHire clips a long job to 200 characters and formats cents', () => {
  const out = renderHire({
    created: true,
    member: { name: 'Sam', job: 'a'.repeat(250) },
    allowance: { monthly_usd: 12.5 },
  }, NOW);
  const lines = out.split('\n');

  assert.strictEqual(lines[1], `Job: ${'a'.repeat(199)}…`);
  assert.strictEqual(lines[1].length, 'Job: '.length + 200);
  assert.strictEqual(lines[2], 'Allowance: $12.50 a month. You still approve every purchase.');
  assert.strictEqual(lines[3], 'Works on its schedule.');
  assert.strictEqual(lines[lines.length - 1], CHECK_IN);
});

test('renderHire still returns a full check-in when given no data', () => {
  const out = renderHire();

  assert.strictEqual(typeof out, 'string');
  assert.match(out, /Allowance: none\. It cannot ask to spend money\./);
  assert.match(out, /Works on its schedule\./);
  assert.strictEqual(out.split('\n').pop(), CHECK_IN);
});
}

// ---- test/inspect-fields--inspect-text-lines.test.js ----
{
const { inspectTextLines } = require('../lib/inspect-fields');

test('one field returns its value without a field label', () => {
  assert.deepStrictEqual(inspectTextLines(['status'], { status: 'active' }), ['active']);
  assert.deepStrictEqual(inspectTextLines(['title'], { title: '' }), ['']);
});

test('multiple fields retain requested order and format scalar values', () => {
  assert.deepStrictEqual(
    inspectTextLines(['title', 'enabled', 'count', 'missing', 'empty'], {
      count: 0,
      enabled: false,
      title: 'inspect this task',
      empty: null,
    }),
    ['title: inspect this task', 'enabled: false', 'count: 0', 'missing: null', 'empty: null']
  );
});

test('special fields render acknowledgement, pings, runner, and review', () => {
  assert.deepStrictEqual(
    inspectTextLines(['ack', 'pings', 'runner', 'review'], {
      ack: { acknowledged: true, status: 'ready', acknowledged_at: '2026-01-02T03:04:05Z' },
      pings: { pending: 1, total: 3 },
      runner: { runner: 'manual', model: 'example-model' },
      review: { approved: false },
    }),
    [
      'ack: ready @ 2026-01-02T03:04:05Z',
      'pings: 1 pending / 3 total',
      'runner: manual (example-model)',
      'review: {"approved":false}',
    ]
  );
  assert.deepStrictEqual(inspectTextLines(['ack'], { ack: { acknowledged: true } }), ['acknowledged']);
  assert.deepStrictEqual(inspectTextLines(['pings'], { pings: { pending: 2, total: 2 } }), ['2']);
  assert.deepStrictEqual(inspectTextLines(['runner'], { runner: {} }), ['manual']);
});

test('empty fields and missing values have explicit empty or fallback output', () => {
  assert.deepStrictEqual(inspectTextLines([], {}), []);
  assert.deepStrictEqual(inspectTextLines(['status'], {}), ['null']);
  assert.deepStrictEqual(inspectTextLines(['ack', 'pings'], {}), ['ack: unacknowledged', 'pings: 0']);
});
}

// ---- test/inspect-fields--strip-inspect-args.test.js ----
{
const { stripInspectArgs } = require('../lib/inspect-fields');

test('removes inspect flags and field lists while preserving remaining arguments', () => {
  const args = ['--json', 'task-ref', '--fields', 'status,title', '--verbose', 'extra'];
  const original = args.slice();

  assert.deepStrictEqual(stripInspectArgs(args), ['task-ref', '--verbose', 'extra']);
  assert.deepStrictEqual(args, original);
});

test('removes repeated inspect flags wherever they appear', () => {
  assert.deepStrictEqual(
    stripInspectArgs(['--fields', 'status', 'ref', '--json', '--fields', 'title', '--json']),
    ['ref']
  );
});

test('supports a custom field flag and preserves the default flag', () => {
  assert.deepStrictEqual(
    stripInspectArgs(['--select', 'status', '--fields', 'title', 'ref', '--json'], {
      flagName: '--select',
    }),
    ['--fields', 'title', 'ref']
  );
});

test('returns an empty array for empty input or only inspect arguments', () => {
  assert.deepStrictEqual(stripInspectArgs([]), []);
  assert.deepStrictEqual(stripInspectArgs(['--json', '--fields', 'status']), []);
  assert.deepStrictEqual(stripInspectArgs(['--fields']), []);
});

test('preserves unrelated values and matches flag names exactly', () => {
  assert.deepStrictEqual(
    stripInspectArgs(['--json=true', '--fields=status', '--JSON', 0, null, false]),
    ['--json=true', '--fields=status', '--JSON', 0, null, false]
  );
});
}

// ---- test/known-commands--suggest-commands.test.js ----
{
const { suggestCommands } = require('../lib/known-commands');

test('suggests a command for a transposed typo and normalizes input', () => {
  assert.deepStrictEqual(suggestCommands('taks'), ['task']);
  assert.deepStrictEqual(suggestCommands('  TAKS  '), ['task']);
  assert.deepStrictEqual(suggestCommands('task'), ['task']);
});

test('context aliases return the primary suggestion before extras without duplicates', () => {
  assert.deepStrictEqual(suggestCommands('context'), ['activate', 'status']);
  assert.deepStrictEqual(suggestCommands('  CTX  '), ['activate', 'status']);
});

test('context suggestions respect the supplied command list', () => {
  assert.deepStrictEqual(suggestCommands('context', ['status']), ['status']);
  assert.deepStrictEqual(suggestCommands('ctx', ['activate']), ['activate']);
  assert.deepStrictEqual(suggestCommands('context', []), []);
});

test('custom candidates exclude private commands and break equal-distance ties by order', () => {
  assert.deepStrictEqual(suggestCommands('_task', ['_task']), []);
  assert.deepStrictEqual(suggestCommands('cat', ['bat', 'car']), ['bat']);
  assert.deepStrictEqual(suggestCommands('cat', ['car', 'bat']), ['car']);
});

test('empty, non-string, and unrelated inputs return no suggestions', () => {
  for (const input of [undefined, null, '', '   ', false, 123, {}, []]) {
    assert.deepStrictEqual(suggestCommands(input), []);
  }
  assert.deepStrictEqual(suggestCommands('zzzzzzzzzzzz'), []);
  assert.deepStrictEqual(suggestCommands('task', []), []);
});
}

// ---- test/loop-doctor--latest-mission-records.test.js ----
{
const { latestMissionRecords } = require('../lib/loop-doctor');

test('keeps the last row for each mission id, in first-seen order', () => {
  const rows = [
    { id: 'a', status: 'running' },
    { id: 'b', status: 'running' },
    { id: 'a', status: 'completed' },
  ];
  const out = latestMissionRecords(rows);
  assert.deepStrictEqual(out, [
    { id: 'a', status: 'completed' },
    { id: 'b', status: 'running' },
  ]);
  assert.strictEqual(out[0], rows[2]);
  assert.strictEqual(out[1], rows[1]);
});

test('unwraps rows that carry the mission under a mission key', () => {
  const inner = { id: 'm1', status: 'paused' };
  const out = latestMissionRecords([{ ts: '2026-01-01T00:00:00Z', mission: inner }]);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0], inner);
});

test('a later wrapped row replaces an earlier flat row with the same id', () => {
  const out = latestMissionRecords([
    { id: 'm1', status: 'running' },
    { mission: { id: 'm1', status: 'stopped' } },
  ]);
  assert.deepStrictEqual(out, [{ id: 'm1', status: 'stopped' }]);
});

test('falls back to row.mission_id when the mission has no id', () => {
  const out = latestMissionRecords([
    { mission_id: 'm9', mission: { status: 'running' } },
    { mission_id: 'm9', mission: { status: 'done' } },
  ]);
  assert.deepStrictEqual(out, [{ status: 'done' }]);
});

test('stringifies numeric ids so 7 and "7" are the same mission', () => {
  const out = latestMissionRecords([
    { id: 7, status: 'running' },
    { id: '7', status: 'done' },
  ]);
  assert.deepStrictEqual(out, [{ id: '7', status: 'done' }]);
});

test('rows without any id are kept separately, keyed by their position', () => {
  const out = latestMissionRecords([
    { status: 'one' },
    { status: 'two' },
  ]);
  assert.deepStrictEqual(out, [{ status: 'one' }, { status: 'two' }]);
});

test('skips null and non-object rows', () => {
  const out = latestMissionRecords([
    null,
    undefined,
    'text',
    42,
    { id: 'keep', status: 'running' },
    { status: 'no-id' },
  ]);
  assert.deepStrictEqual(out, [
    { id: 'keep', status: 'running' },
    { status: 'no-id' },
  ]);
});

test('a non-object mission value is ignored and the row itself is used', () => {
  const row = { id: 'm2', mission: 'not-an-object', status: 'running' };
  const out = latestMissionRecords([row]);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0], row);
});

test('empty input gives an empty list', () => {
  assert.deepStrictEqual(latestMissionRecords([]), []);
});

test('input that is not an array throws instead of returning a list', () => {
  assert.throws(() => latestMissionRecords(undefined), TypeError);
  assert.throws(() => latestMissionRecords(null), TypeError);
});
}

// ---- test/manifest--filter-sync-files.test.js ----
{
// filterSyncFiles drops paths that sync must never touch: anything under a
// skipped directory such as node_modules, .atris, or .git. It is pure: no
// filesystem, no environment, no clock. These tests only pass plain objects in.

const { filterSyncFiles } = require('../lib/manifest');

const entry = (hash, size = 1) => ({ hash, size });

test('drops files under ignored directories and keeps ordinary paths', () => {
  const input = {
    '/notes.md': entry('a'),
    '/docs/guide.md': entry('b'),
    '/node_modules/left-pad/index.js': entry('c'),
    '/.atris/state.json': entry('d'),
    '/.git/HEAD': entry('e'),
    '/src/tmp/scratch.txt': entry('f'),
    '/Library/Preferences/app.plist': entry('g'),
  };

  const out = filterSyncFiles(input);

  assert.deepStrictEqual(out, {
    '/notes.md': entry('a'),
    '/docs/guide.md': entry('b'),
  });
});

test('keeps .github and top-level dotfiles, but drops files in nested dot directories', () => {
  const input = {
    '/.github/workflows/ci.yml': entry('ci'),
    '/.env.example': entry('env'),
    '/src/.hidden/secret.js': entry('hidden'),
    '/.claude/settings.json': entry('claude'),
  };

  const out = filterSyncFiles(input);

  assert.deepStrictEqual(Object.keys(out).sort(), [
    '/.env.example',
    '/.github/workflows/ci.yml',
  ]);
});

test('treats Windows-style backslash paths the same as slash paths', () => {
  const input = {
    'docs\\readme.md': entry('ok'),
    '\\node_modules\\pkg\\index.js': entry('skip-1'),
    '\\.atris\\state.json': entry('skip-2'),
  };

  const out = filterSyncFiles(input);

  assert.deepStrictEqual(out, { 'docs\\readme.md': entry('ok') });
});

test('returns an empty object for missing, null, or empty input', () => {
  assert.deepStrictEqual(filterSyncFiles(), {});
  assert.deepStrictEqual(filterSyncFiles(undefined), {});
  assert.deepStrictEqual(filterSyncFiles(null), {});
  assert.deepStrictEqual(filterSyncFiles({}), {});
});

test('does not mutate the input and passes each kept entry through unchanged', () => {
  const kept = entry('keep', 42);
  const input = {
    '/keep.md': kept,
    '/node_modules/drop.js': entry('drop'),
  };
  const before = JSON.stringify(input);

  const out = filterSyncFiles(input);

  assert.equal(JSON.stringify(input), before, 'input object was changed');
  assert.ok(Object.keys(input).includes('/node_modules/drop.js'));
  assert.strictEqual(out['/keep.md'], kept, 'kept entry should be the same object');
  assert.notStrictEqual(out, input, 'should return a new object');
});
}

// ---- test/map-refs--existing-map-docs.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { existingMapDocs } = require('../lib/map-refs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-existing-map-docs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('returns both existing map documents in canonical order, ignoring other files', t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'atris', 'refs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'atris', 'refs', 'MAP-NOTES.md'), 'notes');
  fs.writeFileSync(path.join(root, 'atris', 'MAP.md'), 'map');
  fs.writeFileSync(path.join(root, 'atris', 'OTHER.md'), 'other');

  assert.deepStrictEqual(existingMapDocs(root), ['atris/MAP.md', 'atris/refs/MAP-NOTES.md']);
});

test('returns only regular files and notices documents added or removed between calls', t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'atris', 'MAP.md'), { recursive: true });
  fs.mkdirSync(path.join(root, 'atris', 'refs'));
  const notes = path.join(root, 'atris', 'refs', 'MAP-NOTES.md');
  fs.writeFileSync(notes, '');

  assert.deepStrictEqual(existingMapDocs(root), ['atris/refs/MAP-NOTES.md']);
  fs.rmdirSync(path.join(root, 'atris', 'MAP.md'));
  fs.writeFileSync(path.join(root, 'atris', 'MAP.md'), '');
  fs.unlinkSync(notes);
  assert.deepStrictEqual(existingMapDocs(root), ['atris/MAP.md']);
});

test('returns an empty array for missing documents and missing roots', t => {
  const root = fixture(t);

  assert.deepStrictEqual(existingMapDocs(root), []);
  assert.deepStrictEqual(existingMapDocs(path.join(root, 'missing')), []);
});

test('returns an empty array when a parent component is a file', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'atris'), 'not a directory');

  assert.deepStrictEqual(existingMapDocs(root), []);
});
}

// ---- test/member-autoland--code-status.test.js ----
{
const { codeStatus } = require('../lib/member-autoland');

test('keeps real changes and drops atris bookkeeping files', () => {
  const state = {
    status: [
      ' M lib/member-autoland.js',
      '?? src/new-file.js',
      '?? .atris/state/tasks.projection.json',
      '?? atris/runs/run-1/receipt.md',
      '?? atris/status/now.json',
      '?? atris/logs/journal.jsonl',
      '?? atris/team/max/logs/2026-01-01.md',
    ].join('\n'),
  };
  assert.equal(codeStatus(state), ' M lib/member-autoland.js\n?? src/new-file.js');
});

test('a tracked edit under a bookkeeping path still counts as a code change', () => {
  // Only '?? ' untracked lines are bookkeeping; a modified tracked file in
  // atris/logs is real state the caller must see.
  const state = { status: ' M atris/logs/journal.jsonl\n?? .atris/state/x.json' };
  assert.equal(codeStatus(state), ' M atris/logs/journal.jsonl');
});

test('a nested untracked team path is not bookkeeping', () => {
  // atris/team/<one segment>/logs/ is filtered; anything deeper is kept.
  const state = { status: '?? atris/team/max/logs/day.md\n?? atris/team/a/b/logs/day.md' };
  assert.equal(codeStatus(state), '?? atris/team/a/b/logs/day.md');
});

test('returns empty string when only bookkeeping or nothing is left', () => {
  assert.equal(codeStatus({ status: '?? .atris/state/x\n?? atris/logs/y' }), '');
  assert.equal(codeStatus({ status: '' }), '');
});

test('returns null when the state or its status is missing', () => {
  assert.equal(codeStatus(null), null);
  assert.equal(codeStatus(undefined), null);
  assert.equal(codeStatus({}), null);
  assert.equal(codeStatus({ status: null }), null);
});
}

// ---- test/member-export--agent-name.test.js ----
{
// agentName turns a member folder name into one form both Claude Code and
// Codex accept: lowercase letters, digits, and hyphens.

const { agentName } = require('../lib/member-export');

test('a normal member slug becomes a lowercase hyphenated agent name', () => {
  assert.strictEqual(agentName('validator'), 'validator');
  assert.strictEqual(agentName('Chief-Of-Staff'), 'chief-of-staff');
  assert.strictEqual(agentName('Reviewer_One'), 'reviewer-one');
  assert.strictEqual(agentName('Scout.Lead'), 'scout-lead');
});

test('punctuation, spaces, and repeated separators collapse, and real hyphens stay', () => {
  assert.strictEqual(agentName('  Hello World!! '), 'hello-world');
  assert.strictEqual(agentName('foo___bar'), 'foo-bar');
  assert.strictEqual(agentName('---already---'), 'already');
  assert.strictEqual(agentName('A--B'), 'a--b');
  assert.strictEqual(agentName('Agent 007'), 'agent-007');
  assert.strictEqual(agentName('Émile'), 'mile');
});

test('an empty or symbol-only name falls back to member', () => {
  assert.strictEqual(agentName(''), 'member');
  assert.strictEqual(agentName('   '), 'member');
  assert.strictEqual(agentName('---'), 'member');
  assert.strictEqual(agentName('!!!'), 'member');
  assert.strictEqual(agentName(null), 'null');
  assert.strictEqual(agentName(undefined), 'undefined');
});
}

// ---- test/member-park--is-parked-frontmatter.test.js ----
{
const { isParkedFrontmatter } = require('../lib/member-park');

test('recognizes parked status and rejects other statuses', () => {
  assert.strictEqual(isParkedFrontmatter({ status: 'parked' }), true);
  assert.strictEqual(isParkedFrontmatter({ status: 'active' }), false);
  assert.strictEqual(isParkedFrontmatter({ status: 'unparked' }), false);
  assert.strictEqual(isParkedFrontmatter({ status: 'parked temporarily' }), false);
});

test('ignores surrounding whitespace and letter case', () => {
  assert.strictEqual(isParkedFrontmatter({ status: ' \tPaRkEd\r\n' }), true);
  assert.strictEqual(isParkedFrontmatter({ status: 'par ked' }), false);
});

test('returns false for missing or empty frontmatter and status', () => {
  for (const frontmatter of [undefined, null, {}, { status: undefined },
    { status: null }, { status: '' }, { status: ' \t\n' }]) {
    assert.strictEqual(isParkedFrontmatter(frontmatter), false);
  }
});

test('handles non-string status values through string conversion', () => {
  assert.strictEqual(isParkedFrontmatter({ status: false }), false);
  assert.strictEqual(isParkedFrontmatter({ status: 0 }), false);
  assert.strictEqual(isParkedFrontmatter({ status: 42 }), false);
  assert.strictEqual(isParkedFrontmatter({ status: ['parked'] }), true);
});
}

// ---- test/member-park--is-parked-text.test.js ----
{
const { isParkedText } = require('../lib/member-park');

function card(lines) {
  return ['---', ...lines, '---', '', '# member', ''].join('\n');
}

test('a card with status parked is parked, and any other status is not', () => {
  assert.strictEqual(isParkedText(card(['name: ada', 'status: parked'])), true);
  assert.strictEqual(isParkedText(card(['name: ada', 'status: active'])), false);
  assert.strictEqual(isParkedText(card(['name: ada', 'role: builder'])), false);
});

test('parked still matches when the status line is quoted, cased, commented, or padded', () => {
  assert.strictEqual(isParkedText(card(['status: "parked"'])), true);
  assert.strictEqual(isParkedText(card(["status: 'PARKED'"])), true);
  assert.strictEqual(isParkedText(card(['status: parked # back later'])), true);
  assert.strictEqual(isParkedText('\uFEFF---\r\nstatus:\t" parked "\r\n---\r\n'), true);
  assert.strictEqual(isParkedText(card(['status: parked-soon'])), false);
  assert.strictEqual(isParkedText(card(['status: not parked'])), false);
});

test('empty or broken text is not parked', () => {
  assert.strictEqual(isParkedText(''), false);
  assert.strictEqual(isParkedText(null), false);
  assert.strictEqual(isParkedText(undefined), false);
  assert.strictEqual(isParkedText('status: parked\n'), false);
  assert.strictEqual(isParkedText('---\nstatus: parked\n'), false);
  assert.strictEqual(isParkedText('---\nname: ada\n---\nstatus: parked\n'), false);
});
}

// ---- test/member-progress--new-run-token.test.js ----
{
const { newRunToken } = require('../lib/member-progress');

test('newRunToken needs no input and returns a nonempty eight-byte hex token', () => {
  const token = newRunToken();

  assert.strictEqual(typeof token, 'string');
  assert.notStrictEqual(token, '');
  assert.strictEqual(token.length, 16);
  assert.match(token, /^[0-9a-f]{16}$/);
  assert.strictEqual(Buffer.from(token, 'hex').length, 8);
});

test('newRunToken generates fresh tokens across consecutive calls', () => {
  const tokens = Array.from({ length: 32 }, () => newRunToken());

  for (const token of tokens) {
    assert.match(token, /^[0-9a-f]{16}$/);
  }
  assert.strictEqual(new Set(tokens).size, tokens.length);
});
}

// ---- test/member-type--member-refusal-reason.test.js ----
{
const { memberRefusalReason } = require('../lib/member-type');

test('human members receive the person refusal with their name', () => {
  const expected = 'Sam is a person, not an AI teammate; Atris can prepare work for them but cannot act as them';
  assert.strictEqual(memberRefusalReason('Sam', { type: 'human' }), expected);
  assert.strictEqual(memberRefusalReason('Sam', { type: '  HuMaN  ' }), expected);
});

test('unknown types are refused with trimmed spelling preserved', () => {
  assert.strictEqual(
    memberRefusalReason('Robin', { type: '  Robot  ' }),
    "Robin has type 'Robot', which is neither ai nor human, so Atris won't run it"
  );
  assert.strictEqual(
    memberRefusalReason('Robin', { type: 'human-ish' }),
    "Robin has type 'human-ish', which is neither ai nor human, so Atris won't run it"
  );
});

test('ai and agent aliases have no refusal regardless of case or surrounding spaces', () => {
  for (const type of ['ai', 'agent', '  AI  ', '  AgEnT  ']) {
    assert.strictEqual(memberRefusalReason('Alex', { type }), '', type);
  }
});

test('missing, empty, and non-string types default to runnable members', () => {
  for (const frontmatter of [undefined, null, {}, { type: '' }, { type: ' \t\n ' },
    { type: null }, { type: 42 }, { type: false }, { type: ['human'] }]) {
    assert.strictEqual(memberRefusalReason('Alex', frontmatter), '');
  }
});
}

// ---- test/mission--freeze-mission-verifier.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { freezeMissionVerifier } = require('../commands/mission');

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-freeze-verifier-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mission = {
    id: 'fixture-mission',
    n: 1,
    status: 'running',
    runner: 'manual',
    objective: 'check the local fixture',
    verifier: 'node --test test/example.test.js',
    created_at: '2025-01-02T03:04:05.000Z',
    updated_at: '2025-01-02T03:04:05.000Z',
    ...overrides,
  };
  const state = path.join(root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  const ledger = path.join(state, 'missions.jsonl');
  const original = `${JSON.stringify(mission)}\n`;
  fs.writeFileSync(ledger, original);
  return { root, mission, state, ledger, original };
}

function assertUnchanged(f) {
  assert.strictEqual(fs.readFileSync(f.ledger, 'utf8'), f.original);
  assert.deepStrictEqual(fs.readdirSync(f.state), ['missions.jsonl']);
}

test('returns an already frozen mission and trims input without appending history', (t) => {
  const f = fixture(t);
  assert.deepStrictEqual(freezeMissionVerifier(f.mission.id, f.mission.verifier, f.root), f.mission);
  assert.deepStrictEqual(
    freezeMissionVerifier(`  ${f.mission.id}  `, `\n${f.mission.verifier}  `, f.root),
    f.mission,
  );
  assertUnchanged(f);
});

test('rejects a different command and releases the lock for a subsequent call', (t) => {
  const f = fixture(t);
  assert.throws(
    () => freezeMissionVerifier(f.mission.id, 'node --test test/other.test.js', f.root),
    { message: 'mission verifier is already frozen to another command' },
  );
  assertUnchanged(f);
  assert.deepStrictEqual(freezeMissionVerifier(f.mission.id, f.mission.verifier, f.root), f.mission);
  assertUnchanged(f);
});

test('rejects missing missions and terminal missions without changing their history', (t) => {
  for (const status of ['complete', 'stopped']) {
    const f = fixture(t, { status, next_action: `mission ${status}` });
    assert.throws(
      () => freezeMissionVerifier(f.mission.id, f.mission.verifier, f.root),
      { message: `mission is already ${status}: ${f.mission.id}` },
    );
    assert.throws(
      () => freezeMissionVerifier('missing', f.mission.verifier, f.root),
      { message: 'mission not found: missing' },
    );
    assertUnchanged(f);
  }
});

test('rejects empty inputs and static numeric checks before creating state', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-freeze-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [id, command] of [[undefined, 'node --test'], ['  ', 'node --test'], ['fixture', ''], ['fixture', null]]) {
    assert.throws(() => freezeMissionVerifier(id, command, root), {
      message: 'mission verifier freeze requires mission and verifier',
    });
  }
  for (const command of ['test 1 -eq 1', '[ 2 -ge 1 ]']) {
    assert.throws(
      () => freezeMissionVerifier('fixture', command, root),
      /invalid mission verifier: looks like shell substitution expanded/,
    );
  }
  assert.deepStrictEqual(fs.readdirSync(root), []);
});
}

// ---- test/mission--mission-budget-continuation-text.test.js ----
{
const { missionBudgetContinuationText } = require('../commands/mission');

const startedAt = '2025-01-15T12:00:00.000Z';
const nowMs = Date.parse('2025-01-15T12:30:00.000Z');

function mission(overrides = {}) {
  return {
    status: 'running',
    started_at: startedAt,
    budget_contract: {
      policy: 'spend_full_budget',
      requested_seconds: 3600,
      budget_label: '1 hour',
    },
    ...overrides,
  };
}

test('describes the remaining full-budget commitment for active missions', () => {
  for (const status of ['planning', 'running', 'ready']) {
    assert.strictEqual(
      missionBudgetContinuationText(mission({ status }), nowMs),
      'keep shipping bounded improvements for the remaining 30m of the 1-hour commitment',
    );
  }
  assert.strictEqual(
    missionBudgetContinuationText(mission({
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 3600,
        budget_label: ' 60 MINUTES ',
      },
    }), nowMs),
    'keep shipping bounded improvements for the remaining 30m of the 60-minute commitment',
  );
});

test('a later resume restarts the budget and fractional seconds round up', () => {
  const resumed = mission({ resumed_at: '2025-01-16T12:00:00.000Z' });
  assert.strictEqual(
    missionBudgetContinuationText(resumed, Date.parse('2025-01-16T12:59:59.500Z')),
    'keep shipping bounded improvements for the remaining 1s of the 1-hour commitment',
  );
  assert.strictEqual(
    missionBudgetContinuationText(resumed, Date.parse('2025-01-16T13:00:00.000Z')),
    null,
  );
});

test('returns no continuation for inactive, empty, invalid, or expired missions', () => {
  for (const status of ['paused', 'stopped', 'blocked', 'complete', 'unknown', '']) {
    assert.strictEqual(missionBudgetContinuationText(mission({ status }), nowMs), null);
  }
  for (const input of [undefined, null, {}, mission({ budget_contract: null }),
    mission({ started_at: 'invalid' }),
    mission({ budget_contract: { policy: 'finish_on_pass', requested_seconds: 3600 } }),
    mission({ budget_contract: { policy: 'spend_full_budget', requested_seconds: -1 } })]) {
    assert.strictEqual(missionBudgetContinuationText(input, nowMs), null);
  }
  assert.strictEqual(
    missionBudgetContinuationText(mission(), Date.parse('2025-01-15T13:00:00.000Z')),
    null,
  );
});
}

// ---- test/mission--mission-runner-needs-live-session.test.js ----
{
const { missionRunnerNeedsLiveSession } = require('../commands/mission');

test('manual and codex goal runners need a live session', () => {
  for (const runner of ['manual', 'codex_goal', 'MANUAL', 'CoDeX_GoAl']) {
    assert.strictEqual(missionRunnerNeedsLiveSession(runner), true, runner);
  }
});

test('other runner names do not need a live session', () => {
  for (const runner of ['claude', 'auto', 'atris2', 'caller_session', 'current_agent', 'drill', 'unknown']) {
    assert.strictEqual(missionRunnerNeedsLiveSession(runner), false, runner);
  }
});

test('runner names are not trimmed before matching', () => {
  for (const runner of [' manual', 'manual ', ' codex_goal ', ' ']) {
    assert.strictEqual(missionRunnerNeedsLiveSession(runner), false, JSON.stringify(runner));
  }
});

test('missing and empty runner values need a live session', () => {
  assert.strictEqual(missionRunnerNeedsLiveSession(), true);
  for (const runner of [undefined, null, '', false, 0]) {
    assert.strictEqual(missionRunnerNeedsLiveSession(runner), true, String(runner));
  }
});
}

// ---- test/mission-protected-lane--guard-mission-on-path.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GUARD_DIR_PREFIX, guardMissionOnPath } = require('../lib/mission-protected-lane');

function makeGuardDir(t, missionJson) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), GUARD_DIR_PREFIX));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (missionJson !== undefined) {
    fs.writeFileSync(path.join(dir, 'mission.json'), missionJson, 'utf8');
  }
  return dir;
}

function makePlainDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-test-plain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('returns the mission id from the guard directory on PATH', (t) => {
  const guardDir = makeGuardDir(t, JSON.stringify({ mission_id: 'msn_abc123' }));
  const plainDir = makePlainDir(t);
  const pathValue = ['/usr/bin', guardDir, plainDir, '/bin'].join(path.delimiter);

  assert.equal(guardMissionOnPath(pathValue), 'msn_abc123');
});

test('returns null when PATH has no guard directory', (t) => {
  const plainDir = makePlainDir(t);
  fs.writeFileSync(path.join(plainDir, 'mission.json'), JSON.stringify({ mission_id: 'msn_hidden' }), 'utf8');

  assert.equal(guardMissionOnPath(['/usr/bin', plainDir].join(path.delimiter)), null);
});

test('skips a guard directory without a readable mission file and finds a later one', (t) => {
  const emptyGuard = makeGuardDir(t);
  const brokenGuard = makeGuardDir(t, '{not json');
  const realGuard = makeGuardDir(t, JSON.stringify({ mission_id: 'msn_later' }));
  const pathValue = [emptyGuard, brokenGuard, realGuard].join(path.delimiter);

  assert.equal(guardMissionOnPath(pathValue), 'msn_later');
});

test('returns null when mission.json has no mission_id', (t) => {
  const nullGuard = makeGuardDir(t, JSON.stringify({ mission_id: null }));
  const missingGuard = makeGuardDir(t, JSON.stringify({ other: 'field' }));

  assert.equal(guardMissionOnPath([nullGuard, missingGuard].join(path.delimiter)), null);
});

test('returns null for an empty PATH value', () => {
  assert.equal(guardMissionOnPath(''), null);
});
}

// ---- test/mission-task-gate--linked-task-refs.test.js ----
{
const { linkedTaskRefs } = require('../lib/mission-task-gate');

test('collects linked tasks from every supported field in priority order', () => {
  assert.deepStrictEqual(linkedTaskRefs({
    task_ids: ['task-a', 'task-b'],
    xp_task: { task_id: 'task-c' },
    current_task_id: 'task-d',
    task_id: 'task-e',
  }), ['task-a', 'task-b', 'task-c', 'task-d', 'task-e']);
});

test('trims refs and removes duplicates while preserving first occurrence and case', () => {
  const mission = {
    task_ids: [' task-b ', 'task-a', 'task-b', 'TASK-A', '   '],
    xp_task: { task_id: ' task-a ' },
    current_task_id: ' task-c ',
    task_id: 'task-b',
  };
  const original = JSON.stringify(mission);

  assert.deepStrictEqual(linkedTaskRefs(mission), ['task-b', 'task-a', 'TASK-A', 'task-c']);
  assert.strictEqual(JSON.stringify(mission), original);
});

test('converts truthy values to strings and discards falsy refs', () => {
  assert.deepStrictEqual(linkedTaskRefs({
    task_ids: [null, undefined, false, 0, '', 42, true, '42'],
    xp_task: { task_id: 7 },
  }), ['42', 'true', '7']);
});

test('handles absent missions, empty refs, and non-array task lists', () => {
  assert.deepStrictEqual(linkedTaskRefs(), []);
  assert.deepStrictEqual(linkedTaskRefs(null), []);
  assert.deepStrictEqual(linkedTaskRefs({}), []);
  assert.deepStrictEqual(linkedTaskRefs({
    task_ids: [],
    xp_task: null,
    current_task_id: ' ',
    task_id: '',
  }), []);
  assert.deepStrictEqual(linkedTaskRefs({
    task_ids: 'ignored-task',
    task_id: 'single-task',
  }), ['single-task']);
});
}

// ---- test/model-names--claude-long-context.test.js ----
{
const { CLAUDE_LONG_CONTEXT } = require('../lib/model-names');

test('CLAUDE_LONG_CONTEXT matches a model name that ends with the long context tag', () => {
  const model = 'claude-opus-5-5[1m]';
  assert.strictEqual(CLAUDE_LONG_CONTEXT.test(model), true);
  const match = CLAUDE_LONG_CONTEXT.exec(model);
  assert.ok(match);
  assert.strictEqual(match[0], '[1m]');
  assert.strictEqual(match.index, 'claude-opus-5-5'.length);
  assert.strictEqual(model.replace(CLAUDE_LONG_CONTEXT, ''), 'claude-opus-5-5');
});

test('CLAUDE_LONG_CONTEXT keeps a spaced tag and ignores a tag that is not the ending', () => {
  assert.strictEqual(CLAUDE_LONG_CONTEXT.test('opus 5.5 [1m]'), true);
  assert.strictEqual('opus 5.5 [1m]'.replace(CLAUDE_LONG_CONTEXT, ''), 'opus 5.5');
  assert.strictEqual(CLAUDE_LONG_CONTEXT.test('opus\t[1m]'), true);
  assert.strictEqual('opus\t[1m]'.replace(CLAUDE_LONG_CONTEXT, ''), 'opus');

  assert.strictEqual(CLAUDE_LONG_CONTEXT.test('opus [1m] extra'), false);
  assert.strictEqual(CLAUDE_LONG_CONTEXT.test('opus [1M]'), false);
  assert.strictEqual(CLAUDE_LONG_CONTEXT.test('[1m]opus'), false);
  assert.strictEqual(CLAUDE_LONG_CONTEXT.test('opus [10m]'), false);

  const doubled = 'opus [1m][1m]';
  assert.strictEqual(CLAUDE_LONG_CONTEXT.test(doubled), true);
  assert.strictEqual(doubled.replace(CLAUDE_LONG_CONTEXT, ''), 'opus [1m]');
});

test('CLAUDE_LONG_CONTEXT rejects an empty name and throws when the value is not text', () => {
  assert.strictEqual(CLAUDE_LONG_CONTEXT.test(''), false);
  assert.strictEqual(CLAUDE_LONG_CONTEXT.exec(''), null);
  assert.strictEqual(''.replace(CLAUDE_LONG_CONTEXT, ''), '');
  assert.throws(
    () => CLAUDE_LONG_CONTEXT.test(Symbol('model')),
    { name: 'TypeError' },
  );
});
}

// ---- test/model-names--claude-model-spelling.test.js ----
{
const { CLAUDE_MODEL_SPELLING } = require('../lib/model-names');

function groups(value) {
  const match = CLAUDE_MODEL_SPELLING.exec(value);
  assert.ok(match, `expected a match for ${JSON.stringify(value)}`);
  return [match[1], match[2], match[3]];
}

test('CLAUDE_MODEL_SPELLING captures family, major, and minor from a normal name', () => {
  assert.deepStrictEqual(groups('opus 5.5'), ['opus', '5', '5']);
  assert.deepStrictEqual(groups('fable 5.1'), ['fable', '5', '1']);
  assert.deepStrictEqual(groups('sonnet 5'), ['sonnet', '5', undefined]);
  assert.deepStrictEqual(groups('haiku-5-5'), ['haiku', '5', '5']);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.test('opus 5.5'), true);

  const again = CLAUDE_MODEL_SPELLING.exec('opus 5.5');
  assert.deepStrictEqual([again[1], again[2], again[3]], ['opus', '5', '5']);
});

test('CLAUDE_MODEL_SPELLING still splits names with glued or repeated separators', () => {
  assert.deepStrictEqual(groups('opus5'), ['opus', '5', undefined]);
  assert.deepStrictEqual(groups('haiku5.5'), ['haiku', '5', '5']);
  assert.deepStrictEqual(groups('haiku_4.5'), ['haiku', '4', '5']);
  assert.deepStrictEqual(groups('opus-5.5'), ['opus', '5', '5']);
  assert.deepStrictEqual(groups('opus  5.5'), ['opus', '5', '5']);
  assert.deepStrictEqual(groups('sonnet 5..2'), ['sonnet', '5', '2']);
  assert.deepStrictEqual(groups('fable_5-1'), ['fable', '5', '1']);
});

test('CLAUDE_MODEL_SPELLING rejects empty text and names it does not spell', () => {
  assert.strictEqual(CLAUDE_MODEL_SPELLING.exec(''), null);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.test(''), false);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.exec('opus'), null);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.exec('OPUS 5.5'), null);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.exec('claude-opus-5-5'), null);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.exec('opus 5.5.1'), null);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.exec('opus 5.'), null);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.exec(' opus 5.5'), null);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.exec('opusplan'), null);
  assert.strictEqual(CLAUDE_MODEL_SPELLING.test('default'), false);
});
}

// ---- test/moves--current-moves.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { currentMoves } = require('../commands/moves');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moves-current-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(file, text) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    },
  };
}

// No dream records are created: their freshness is the only clock-dependent
// candidate path. All candidates here come from explicit workspace files.
test('currentMoves ranks roadmap before tasks, deduplicates titles, and honors limits', (t) => {
  const { root, write } = workspace(t);
  write('ROADMAP.md', '# Roadmap\n\n## Open loop items\n- [ ] Ship export\n- [x] Already shipped\n\n## Later\n- [ ] Outside the queue\n');
  write('.atris/state/tasks.projection.json', JSON.stringify({ tasks: [
    { id: 'task-a', title: 'ship EXPORT', status: 'open' },
    { id: 'task-b', display_id: '7', title: 'Fix preview', status: 'claimed', claimed_by: 'builder' },
    { id: 'task-c', title: 'Closed task', status: 'done' },
  ] }));
  const moves = currentMoves(root);
  assert.deepStrictEqual(moves.map(({ title, source, weight }) => ({ title, source, weight })), [
    { title: 'Ship export', source: 'roadmap', weight: 100 },
    { title: 'Fix preview', source: 'task', weight: 60 },
  ]);
  assert.strictEqual(moves[0].why, 'open item in ROADMAP.md, the goal the loop pursues');
  assert.match(moves[0].id, /^m_[a-z0-9]+$/);
  assert.strictEqual(moves[1].task_id, 'task-b');
  assert.strictEqual(moves[1].ref, '7');
  assert.strictEqual(moves[1].why, 'task in flight (claimed, builder)');
  assert.deepStrictEqual(currentMoves(root, 1), [moves[0]]);
  assert.deepStrictEqual(currentMoves(root, 0), []);
});

test('currentMoves suppresses decided ideas but retains a matching active task', (t) => {
  const { root, write } = workspace(t);
  write('ROADMAP.md', '## Open loop items\n- [ ] Keep working\n- [ ] Drop idea\n- [ ] Approved idea\n- [ ] Reviewed idea\n');
  write('.atris/state/tasks.projection.json', JSON.stringify({ tasks: [
    { id: 'active', title: 'Keep working', status: 'open' },
    { id: 'reviewed', title: 'Reviewed idea', status: 'review' },
  ] }));
  write('.atris/state/moves.decisions.jsonl', [
    { title: ' KEEP WORKING ', decision: 'kill' },
    { title: 'Drop idea', decision: 'kill' },
    { title: 'Approved idea', decision: 'approve' },
  ].map(JSON.stringify).join('\n'));
  const moves = currentMoves(root);
  assert.strictEqual(moves.length, 1);
  assert.strictEqual(moves[0].title, 'Keep working');
  assert.strictEqual(moves[0].source, 'task');
  assert.strictEqual(moves[0].task_id, 'active');
});

test('currentMoves returns no moves for empty or malformed workspace data', (t) => {
  const { root, write } = workspace(t);
  assert.deepStrictEqual(currentMoves(root), []);
  write('.atris/state/tasks.projection.json', '{broken json');
  write('.atris/state/missions.jsonl', 'not json\n');
  write('.atris/state/moves.decisions.jsonl', '{\n');
  write('ROADMAP.md', '## Open loop items\n- [x] Finished\n- [~] In flight\n');
  assert.deepStrictEqual(currentMoves(root), []);
});
}

// ---- test/moves--render-moves.test.js ----
{
const { renderMoves } = require('../commands/moves');

// renderMoves is pure: it takes move objects and returns text. No fs, no env,
// no clock, so these tests need no temp dirs or env scrubbing.

test('renderMoves lists each move with its number, why, and id, then the approve/kill hints', () => {
  const moves = [
    { id: 'm_alpha', title: 'Write the onboarding doc', why: 'new users stall at step one' },
    { id: 'm_beta', title: 'Fix the flaky login test', why: 'it blocks every merge' },
  ];

  const out = renderMoves(moves);

  assert.strictEqual(out, [
    '',
    'your next moves',
    '',
    '  1. Write the onboarding doc',
    '     why: new users stall at step one   id: m_alpha',
    '',
    '  2. Fix the flaky login test',
    '     why: it blocks every merge   id: m_beta',
    '',
    '  approve:  atris moves --approve <id|N>   seed it into the loop',
    '  kill:     atris moves --kill <id|N>      stop suggesting it',
    '  (use the id when you act later; the numbered order can shift)',
    '',
  ].join('\n'));
});

test('renderMoves numbers moves from 1 in the order given and keeps each id with its own move', () => {
  const moves = [
    { id: 'm_one', title: 'First', why: 'why one' },
    { id: 'm_two', title: 'Second', why: 'why two' },
    { id: 'm_three', title: 'Third', why: 'why three' },
  ];

  const out = renderMoves(moves);
  const lines = out.split('\n');

  assert.strictEqual(lines[3], '  1. First');
  assert.strictEqual(lines[4], '     why: why one   id: m_one');
  assert.strictEqual(lines[6], '  2. Second');
  assert.strictEqual(lines[7], '     why: why two   id: m_two');
  assert.strictEqual(lines[9], '  3. Third');
  assert.strictEqual(lines[10], '     why: why three   id: m_three');
  assert.strictEqual(out.match(/^ {2}\d\. /gm).length, 3);
});

test('renderMoves with no moves shows the empty-queue hint instead of a list', () => {
  const out = renderMoves([]);

  assert.strictEqual(out, [
    '',
    'your next moves',
    '',
    '  nothing queued. add an item to ROADMAP.md under "## Open loop items",',
    '  or jot an idea with `atris log`.',
    '',
  ].join('\n'));
  assert.strictEqual(out.includes('id:'), false);
  assert.strictEqual(out.includes('approve:'), false);
});
}

// ---- test/next-moves--mark-dream-card-consumed.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { markDreamCardConsumed, moveId } = require('../lib/next-moves');

const stamp = '2025-02-03T12:00:00.000Z';
const dream = {
  source: 'dream',
  ts: '2025-02-02T12:00:00.000Z',
  title: 'Make the inbox clearer',
  move: 'Show the next useful action',
  why: 'Reduce reading time',
};
const id = moveId('dream', `${dream.ts}:${dream.title}:${dream.move}`);

function fixture(t, content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-dream-consumed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, '.atris', 'state', 'dreams.jsonl');
  if (content !== undefined) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
  return { root, file };
}

test('marks only the matching dream and preserves unrelated and malformed lines', (t) => {
  const other = { ...dream, title: 'Another idea' };
  const nonDream = { ...dream, source: 'inbox' };
  const consumed = { ...dream, consumed_at: '2025-02-02T13:00:00.000Z', consumed_reason: 'parked' };
  const unchanged = [JSON.stringify(other), '{broken json', 'null', JSON.stringify(nonDream), JSON.stringify(consumed)];
  const { root, file } = fixture(t, [JSON.stringify(dream), ...unchanged].join('\n'));

  assert.strictEqual(markDreamCardConsumed(root, { source: 'dream', dream_id: ` ${id} `, id: 'wrong' }, stamp, 'approved'), true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), [
    JSON.stringify({ ...dream, consumed_at: stamp, consumed_reason: 'approved' }),
    ...unchanged,
    '',
  ].join('\n'));
});

test('uses the card id and default reason, and does not consume a dream twice', (t) => {
  const { root, file } = fixture(t, `${JSON.stringify(dream)}\n`);
  const card = { source: 'dream', id };
  assert.strictEqual(markDreamCardConsumed(root, card, stamp), true);
  const saved = fs.readFileSync(file, 'utf8');
  assert.deepStrictEqual(JSON.parse(saved), { ...dream, consumed_at: stamp, consumed_reason: 'dealt' });
  assert.strictEqual(markDreamCardConsumed(root, card, '2025-02-04T12:00:00.000Z', 'parked'), false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), saved);
});

test('returns false without rewriting for invalid cards or unmatched ids', (t) => {
  const original = `${JSON.stringify(dream)}\r\n\r\n`;
  const { root, file } = fixture(t, original);
  for (const card of [null, undefined, {}, { source: 'inbox', id }, { source: 'dream' }, { source: 'dream', id: 'missing' }]) {
    assert.strictEqual(markDreamCardConsumed(root, card, stamp), false);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), original);
  }
});

test('returns false for missing or empty dream files without creating data', (t) => {
  const { root, file } = fixture(t);
  const card = { source: 'dream', id };
  assert.strictEqual(markDreamCardConsumed(root, card, stamp), false);
  assert.strictEqual(fs.existsSync(path.join(root, '.atris')), false);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '', 'utf8');
  assert.strictEqual(markDreamCardConsumed(root, card, stamp), false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '');
});
}

// ---- test/next-moves--park-next-card.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parkNextCard } = require('../lib/next-moves');

const STAMP = '2025-04-03T12:00:00.000Z';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'park-next-card-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file: path.join(root, '.atris', 'state', 'next_parked.jsonl') };
}

test('parks a card with its metadata and appends subsequent records', (t) => {
  const { root, file } = fixture(t);
  const card = {
    id: 'card-one', label: 'Review proof', title: 'Review the saved proof',
    source: 'mission', kind: 'mission_ready', status: 'waiting on you',
    next_action: { type: 'mission_review_prompt' },
  };
  const original = JSON.parse(JSON.stringify(card));
  const expected = {
    id: card.id, label: card.label, title: card.title, source: card.source,
    kind: card.kind, status: card.status, at: STAMP,
  };
  assert.deepStrictEqual(parkNextCard(root, card, STAMP), expected);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), `${JSON.stringify(expected)}\n`);
  assert.deepStrictEqual(card, original);

  const second = parkNextCard(root, { id: 'card-two', title: 'Another move', source: 'task' }, STAMP);
  assert.strictEqual(fs.readFileSync(file, 'utf8'),
    `${JSON.stringify(expected)}\n${JSON.stringify(second)}\n`);
});

test('falls back to the title and null metadata without a dreams file', (t) => {
  const { root, file } = fixture(t);
  const card = { id: 'dream-missing', title: 'A thought\nwith "quotes"', label: '', source: 'dream' };
  const expected = {
    id: card.id, label: card.title, title: card.title, source: 'dream',
    kind: null, status: null, at: STAMP,
  };
  assert.deepStrictEqual(parkNextCard(root, card, STAMP), expected);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected);
  assert.strictEqual(fs.existsSync(path.join(root, '.atris', 'state', 'dreams.jsonl')), false);
});

test('consumes only the matching unconsumed dream and preserves other lines', (t) => {
  const { root, file } = fixture(t);
  const dreamFile = path.join(root, '.atris', 'state', 'dreams.jsonl');
  fs.mkdirSync(path.dirname(dreamFile), { recursive: true });
  const dream = { source: 'dream', ts: '2025-04-02T12:00:00.000Z', title: 'Try an idea', move: 'Explore it' };
  // Reproduce the stable id from the stored dream fields, without calling another export.
  const key = `dream:${dream.ts}:${dream.title}:${dream.move}`.trim().toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const dreamId = `m_${(hash >>> 0).toString(36)}`;
  const other = JSON.stringify({ ...dream, title: 'Another idea' });
  const consumed = JSON.stringify({ ...dream, consumed_at: '2025-04-02T13:00:00.000Z', consumed_reason: 'dealt' });
  fs.writeFileSync(dreamFile, [JSON.stringify(dream), 'invalid json', other, consumed, ''].join('\n'));

  const row = parkNextCard(root, { id: 'display-id', dream_id: dreamId, title: dream.title, source: 'dream' }, STAMP);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), row);
  assert.strictEqual(fs.readFileSync(dreamFile, 'utf8'), [
    JSON.stringify({ ...dream, consumed_at: STAMP, consumed_reason: 'parked' }),
    'invalid json', other, consumed, '',
  ].join('\n'));
});

test('rejects a null card without appending a parked record', (t) => {
  const { root, file } = fixture(t);
  assert.throws(() => parkNextCard(root, null, STAMP), TypeError);
  assert.strictEqual(fs.existsSync(file), false);
});
}

// ---- test/next-moves--read-handled-task-titles.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readHandledTaskTitles } = require('../lib/next-moves');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-handled-titles-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, '.atris', 'state', 'tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return { root, file };
}

test('reads review and done titles from the task projection in their original order', (t) => {
  const { root, file } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ tasks: [
    { title: '  Ready for review  ', status: 'ReViEw' },
    { title: 'Still open', status: 'open' },
    { title: 'Finished task', status: 'DONE' },
    { title: 'Being worked on', status: 'claimed' },
    { title: 'Unknown state', status: 'blocked' },
    { title: 'No status' },
  ] }));

  assert.deepStrictEqual(readHandledTaskTitles(root), ['Ready for review', 'Finished task']);
});

test('explicit tasks override the projection and keep duplicate titles and internal spacing', (t) => {
  const { root, file } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ title: 'From disk', status: 'done' }] }));
  const tasks = [
    null, undefined, {},
    { title: '', status: 'done' },
    { title: ' \t\n ', status: 'review' },
    { title: '  Keep  spacing\t ', status: 'review' },
    { title: 'Keep  spacing', status: 'done' },
    { title: 42, status: 'done' },
  ];

  assert.deepStrictEqual(readHandledTaskTitles(root, tasks), ['Keep  spacing', 'Keep  spacing', '42']);
  assert.deepStrictEqual(readHandledTaskTitles(root, []), []);
  assert.strictEqual(tasks[5].title, '  Keep  spacing\t ');
});

test('returns an empty list for absent, empty, malformed, or unusable projections', (t) => {
  const { root, file } = fixture(t);
  assert.deepStrictEqual(readHandledTaskTitles(root), []);

  for (const content of ['', '{invalid json', 'null', '{}', '[]', '{"tasks":{}}', '{"tasks":[]}']) {
    fs.writeFileSync(file, content);
    assert.deepStrictEqual(readHandledTaskTitles(root), [], `projection content: ${JSON.stringify(content)}`);
  }
});
}

// ---- test/pack-capabilities--apply-pack-capability-grants.test.js ----
{
const { applyPackCapabilityGrants } = require('../lib/pack-capabilities');

// These calls only transform in-memory policies: no home, environment,
// filesystem, network, or clock-dependent paths are used.
test('merges grants without mutating inputs and orders unique tools canonically', () => {
  const policy = Object.freeze({
    status: 'enforced',
    requested: Object.freeze(['web.read']),
    grantedCapabilities: Object.freeze(['web.read', 'pack.read']),
    tools: Object.freeze(['Read', 'Glob', 'Grep', 'Skill', 'WebFetch', 'WebSearch']),
  });
  const grants = Object.freeze(['host.shell', 'pack.write', 'web.read']);

  const result = applyPackCapabilityGrants(policy, grants);

  assert.deepStrictEqual(result, {
    status: 'enforced',
    requested: ['web.read'],
    grantedCapabilities: ['web.read', 'pack.read', 'host.shell', 'pack.write'],
    tools: ['Read', 'Glob', 'Grep', 'Skill', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Bash'],
    operatorEscalated: true,
  });
  assert.notStrictEqual(result, policy);
  assert.notStrictEqual(result.requested, policy.requested);
  assert.deepStrictEqual(policy.grantedCapabilities, ['web.read', 'pack.read']);
  assert.deepStrictEqual(grants, ['host.shell', 'pack.write', 'web.read']);
});

test('explicit grants enforce a legacy policy without carrying undeclared permissions', () => {
  const policy = { status: 'legacy', requested: [], grantedCapabilities: [], tools: [] };

  assert.deepStrictEqual(applyPackCapabilityGrants(policy, ['pack.read']), {
    status: 'enforced',
    requested: [],
    grantedCapabilities: ['pack.read'],
    tools: ['Read', 'Glob', 'Grep', 'Skill'],
    operatorEscalated: true,
  });
  assert.strictEqual(policy.status, 'legacy');
});

test('empty or omitted grants return the original policy unchanged', () => {
  for (const policy of [
    { status: 'legacy', requested: [], grantedCapabilities: [], tools: [] },
    { status: 'enforced', requested: [], grantedCapabilities: [], tools: [] },
  ]) {
    assert.strictEqual(applyPackCapabilityGrants(policy), policy);
    assert.strictEqual(applyPackCapabilityGrants(policy, []), policy);
    assert.strictEqual(Object.hasOwn(policy, 'operatorEscalated'), false);
  }
});

test('rejects unknown, duplicate, whitespace-padded, and non-string grants', () => {
  const policy = { status: 'enforced', requested: [], grantedCapabilities: [], tools: [] };
  const cases = [
    [['unknown'], /^--grant unknown capability "unknown";/],
    [['pack.read', 'pack.read'], /^--grant duplicate capability "pack.read"$/],
    [[' pack.read'], /^--grant permissions entries must be non-empty strings without surrounding whitespace$/],
    [[42], /^--grant permissions entries must be non-empty strings without surrounding whitespace$/],
  ];

  for (const [grants, message] of cases) {
    assert.throws(() => applyPackCapabilityGrants(policy, grants), { name: 'Error', message });
  }
  assert.deepStrictEqual(policy, {
    status: 'enforced', requested: [], grantedCapabilities: [], tools: [],
  });
});
}

// ---- test/pack-capabilities--canonical-capability-names.test.js ----
{
const { canonicalCapabilityNames, resolvePackCapabilityPolicy } = require('../lib/pack-capabilities');

test('canonicalCapabilityNames lists the four capabilities in definition order', () => {
  assert.deepStrictEqual(canonicalCapabilityNames(), [
    'pack.read',
    'pack.write',
    'web.read',
    'host.shell',
  ]);
});

test('every canonical name is accepted by resolvePackCapabilityPolicy', () => {
  for (const name of canonicalCapabilityNames()) {
    const policy = resolvePackCapabilityPolicy([name]);
    assert.strictEqual(policy.status, 'enforced', name);
    assert.deepStrictEqual(policy.requested, [name]);
  }
});

test('a name outside the canonical list is rejected with the same list in the reason', () => {
  const policy = resolvePackCapabilityPolicy(['pack.admin']);
  assert.strictEqual(policy.status, 'invalid');
  assert.strictEqual(
    policy.reason,
    'unknown capability "pack.admin"; supported capabilities: pack.read, pack.write, web.read, host.shell',
  );
});

test('each call returns a fresh array, so mutating one result does not change later calls', () => {
  const first = canonicalCapabilityNames();
  assert.notStrictEqual(first, canonicalCapabilityNames());
  first.push('pack.admin');
  first.length = 0;
  assert.deepStrictEqual(canonicalCapabilityNames(), [
    'pack.read',
    'pack.write',
    'web.read',
    'host.shell',
  ]);
});
}

// ---- test/permission-grants--command-is-grantable.test.js ----
{
const { commandIsGrantable } = require('../lib/permission-grants');

test('allows plain commands and trims surrounding whitespace', () => {
  for (const command of ['git status', 'node --test test/example.test.js', '\t git status \n']) {
    assert.deepStrictEqual(commandIsGrantable(command), { ok: true }, command);
  }
});

test('rejects empty and missing commands', () => {
  for (const command of ['', ' \t\r\n ', undefined, null, false, 0]) {
    assert.deepStrictEqual(commandIsGrantable(command), {
      ok: false,
      reason: 'empty command',
    });
  }
  assert.deepStrictEqual(commandIsGrantable(), { ok: false, reason: 'empty command' });
});

test('rejects shell metacharacters even inside quoted text', () => {
  for (const character of [';', '&', '|', '<', '>', '`', '$', '(', ')', '{', '}',
    '[', ']', '*', '?', '~', '\\', '\n', '\r']) {
    const command = `echo a${character}b`;
    assert.deepStrictEqual(commandIsGrantable(command), {
      ok: false,
      reason: 'shell metacharacters are never grantable',
    }, JSON.stringify(command));
  }
  assert.deepStrictEqual(commandIsGrantable('echo "hello;world"'), {
    ok: false,
    reason: 'shell metacharacters are never grantable',
  });
});

test('rejects commands covered by each always-ask rule', () => {
  for (const command of [
    'sudo git status',
    'rm -rf build ',
    'git push origin main --force',
    'git reset --hard',
    'bash -c echo',
    'sh -c echo',
    'zsh -c echo',
    'node -e 1',
    'python -c pass',
    'python3 -c pass',
    'chmod 755 script.js',
    'chown user file',
    'cat credentials.json',
    'cat .ssh/config',
    'cat .env',
    'atris task accept example',
    'atris autoland policy',
  ]) {
    const result = commandIsGrantable(command);
    assert.strictEqual(result.ok, false, command);
    assert.match(result.reason, /^never grantable: matches /, command);
  }
});

test('word boundaries allow similar harmless command names', () => {
  for (const command of ['sudoku solve', 'git reset --soft', 'node --version',
    'python3 --version', 'echo chmodding', 'cat .environment']) {
    assert.deepStrictEqual(commandIsGrantable(command), { ok: true }, command);
  }
});
}

// ---- test/playbook--playbook-file.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { playbookFile } = require('../commands/playbook');

test('playbookFile locates the playbook below the supplied root without creating it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-playbook-file-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.strictEqual(playbookFile(root), path.join(root, '.atris', 'state', 'playbook.json'));
  assert.deepStrictEqual(fs.readdirSync(root), []);
});

test('playbookFile normalizes parent segments and trailing separators', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-playbook-file-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = `${root}${path.sep}unused${path.sep}..${path.sep}workspace with spaces${path.sep}`;

  assert.strictEqual(
    playbookFile(input),
    path.join(root, 'workspace with spaces', '.atris', 'state', 'playbook.json'),
  );
});

test('playbookFile accepts an empty root as a relative path', () => {
  assert.strictEqual(playbookFile(''), path.join('.atris', 'state', 'playbook.json'));
});

test('playbookFile rejects roots that are not strings', () => {
  for (const root of [null, 42, {}, []]) {
    assert.throws(() => playbookFile(root), { code: 'ERR_INVALID_ARG_TYPE' });
  }
});
}

// ---- test/pulse--append-scorecard.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appendScorecard } = require('../lib/pulse');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-append-scorecard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('appendScorecard creates the state directory and appends rows without replacing earlier rows', (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, '.atris', 'state', 'scorecards.jsonl');
  const first = { ts: '2024-01-02T03:04:05.000Z', source: 'pulse', reward: 1 };
  const second = { ts: '2024-01-03T03:04:05.000Z', source: 'pulse', reward: -1 };

  assert.strictEqual(fs.existsSync(path.dirname(file)), false);
  assert.strictEqual(appendScorecard(root, first), file);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), JSON.stringify(first) + '\n');
  assert.strictEqual(appendScorecard(root, second), file);
  assert.strictEqual(fs.readFileSync(file, 'utf8'),
    JSON.stringify(first) + '\n' + JSON.stringify(second) + '\n');
});

test('appendScorecard preserves escaped text, nested values, and empty rows as separate JSON lines', (t) => {
  const root = temporaryRoot(t);
  const row = { what: 'line one\n"line two" \\ café', files: [], details: { ok: false, reward: 0, task: null } };
  const file = appendScorecard(root, row);
  appendScorecard(root, {});
  appendScorecard(root, null);

  const lines = fs.readFileSync(file, 'utf8').split('\n');
  assert.strictEqual(lines.length, 4);
  assert.strictEqual(lines[3], '');
  assert.deepStrictEqual(lines.slice(0, -1).map((line) => JSON.parse(line)), [row, {}, null]);
});

test('appendScorecard rejects circular rows without corrupting existing scorecards', (t) => {
  const root = temporaryRoot(t);
  const row = { reward: 0 };
  const file = appendScorecard(root, row);
  const circular = {};
  circular.self = circular;

  assert.throws(() => appendScorecard(root, circular), TypeError);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), JSON.stringify(row) + '\n');
  assert.strictEqual(appendScorecard(root, {}), file);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), JSON.stringify(row) + '\n{}\n');
});
}

// ---- test/qr--gf-mul.test.js ----
{
const { gfMul } = require('../lib/qr');

// GF(2^8) products under the QR polynomial x^8 + x^4 + x^3 + x^2 + 1.
// 2 * 128 reduces to 0x1d. 0x53 * 0xca was multiplied by hand (Russian peasant).
test('gfMul multiplies ordinary bytes in the QR field', () => {
  assert.strictEqual(gfMul(1, 0x53), 0x53);
  assert.strictEqual(gfMul(0x53, 1), 0x53);
  assert.strictEqual(gfMul(2, 2), 4);
  assert.strictEqual(gfMul(2, 0x80), 0x1d);
  assert.strictEqual(gfMul(0x80, 2), 0x1d);
  assert.strictEqual(gfMul(0x53, 0xca), 0x8f);
  assert.strictEqual(gfMul(0xca, 0x53), 0x8f);
  for (let n = 0; n < 256; n += 1) {
    const product = gfMul(n, 0x53);
    assert.ok(Number.isInteger(product) && product >= 0 && product <= 255);
  }
});

test('gfMul returns zero when either factor is zero', () => {
  assert.strictEqual(gfMul(0, 0), 0);
  assert.strictEqual(gfMul(0, 0xff), 0);
  assert.strictEqual(gfMul(0xff, 0), 0);
  assert.strictEqual(gfMul(0, 1), 0);
  assert.strictEqual(gfMul(1, 0), 0);
});

test('gfMul treats empty and non-byte inputs as a byte product', () => {
  assert.strictEqual(gfMul(undefined, undefined), 0);
  assert.strictEqual(gfMul(null, null), 0);
  assert.strictEqual(gfMul(undefined, 3), 0);
  assert.strictEqual(gfMul(3, undefined), 0);
  assert.strictEqual(gfMul(null, 7), 0);
  // Only the low eight bits survive: 0x101 * 1 === 1, and bit 8 of y is ignored.
  assert.strictEqual(gfMul(0x101, 1), 1);
  assert.strictEqual(gfMul(1, 0x101), 1);
  assert.strictEqual(gfMul(0x1d, 0x100), 0);
});
}

// ---- test/review-integrity--review-event-actors.test.js ----
{
const { reviewEventActors } = require('../lib/review-integrity');

function actorNames(task) {
  return [...reviewEventActors(task)];
}

test('reviewEventActors collects proof and review actors once, in event order', () => {
  const task = {
    events: [
      { event_type: 'claimed', actor: 'ignored-claimer' },
      { event_type: 'proof_ready', actor: ' Codex ' },
      { event_type: 'note', actor: 'scribe' },
      { event_type: 'reviewed', actor: 'CODEX_Review' },
      { event_type: 'proof_ready', actor: 'codex' },
      { event_type: 'reviewed', payload: { actor: 'Validator' } },
      null,
      { event_type: 'reviewed', actor: 'keeper', payload: { actor: 'someone-else' } },
    ],
  };

  const actors = reviewEventActors(task);
  assert.ok(actors instanceof Set);
  assert.deepStrictEqual([...actors], ['codex', 'codex-review', 'validator', 'keeper']);
});

test('a missing actor comes from the payload, and a blank one does not', () => {
  // event.actor is used whenever it is truthy, even if it normalizes to nothing.
  const fromPayload = {
    events: [
      { event_type: 'proof_ready', actor: '', payload: { actor: 'Claude Code' } },
      { event_type: 'reviewed', payload: { actor: '  Atris-2 Fast!! ' } },
      { event_type: 'reviewed', actor: 42 },
      { event_type: 'proof_ready', payload: { actor: '42' } },
    ],
  };
  assert.deepStrictEqual(actorNames(fromPayload), ['claude-code', 'atris-2-fast', '42']);

  const blankBlocksPayload = {
    events: [
      { event_type: 'reviewed', actor: '---', payload: { actor: 'validator' } },
      { event_type: 'proof_ready', actor: '   ', payload: { actor: 'codex' } },
    ],
  };
  assert.deepStrictEqual(actorNames(blankBlocksPayload), []);
});

test('reviewEventActors returns an empty set when no event qualifies', () => {
  assert.deepStrictEqual(actorNames(null), []);
  assert.deepStrictEqual(actorNames(undefined), []);
  assert.deepStrictEqual(actorNames({}), []);
  assert.deepStrictEqual(actorNames({ events: null }), []);
  assert.deepStrictEqual(actorNames({ events: [] }), []);
  assert.deepStrictEqual(actorNames({ events: 0 }), []);
  assert.deepStrictEqual(actorNames({
    events: [
      null,
      undefined,
      { event_type: 'claimed', actor: 'codex' },
      { event_type: 'reviewed', actor: '   ' },
      { event_type: 'proof_ready' },
      { event_type: 'reviewed', payload: { actor: '' } },
    ],
  }), []);
});

test('reviewEventActors throws when events cannot be walked', () => {
  assert.throws(() => reviewEventActors({ events: { actor: 'codex' } }), TypeError);
});
}

// ---- test/revision-metric--append-daily-summary.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appendDailySummary } = require('../lib/revision-metric');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'revision-daily-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function metric(generatedAt = '2024-02-29T12:00:00.000Z') {
  return {
    generated_at: generatedAt,
    source_ref: 'master',
    signal: { kind: 'proxy', source: 'git_history', revision_window_hours: 72 },
    rolling_7_days: {
      days: 7, landed_changes: 5, revision_count: 3, revised_changes: 2,
      clean_so_far: 3, mature_clean_changes: 1, still_observing: 2,
      excluded_state_only_landings: 4,
    },
  };
}

test('creates missing directories and persists the complete daily summary', (t) => {
  const root = temporaryRoot(t);
  const result = appendDailySummary(root, metric());
  const expected = {
    schema: 'atris.revision_metric.daily.v1', date: '2024-02-29', day_basis: 'utc',
    generated_at: '2024-02-29T12:00:00.000Z', source_ref: 'master', rolling_days: 7,
    revision_window_hours: 72, landed_changes: 5, revision_count: 3,
    revised_changes: 2, clean_so_far: 3, mature_clean_changes: 1,
    still_observing: 2, excluded_state_only_landings: 4,
    measurement_kind: 'proxy', signal_source: 'git_history',
  };
  assert.deepStrictEqual(result, {
    appended: true, row: expected,
    path: path.join('.atris', 'state', 'revision-metric.jsonl'),
  });
  assert.strictEqual(fs.readFileSync(path.join(root, result.path), 'utf8'),
    `${JSON.stringify(expected)}\n`);
});

test('deduplicates by UTC date and preserves the original row and file', (t) => {
  const root = temporaryRoot(t);
  const first = appendDailySummary(root, metric('2024-03-01T00:30:00+02:00'));
  assert.strictEqual(first.row.date, '2024-02-29');
  const file = path.join(root, first.path);
  const before = fs.readFileSync(file, 'utf8');
  const changed = metric('2024-02-29T23:59:00.000Z');
  changed.rolling_7_days.revision_count = 99;
  assert.deepStrictEqual(appendDailySummary(root, changed), {
    appended: false, row: first.row, path: first.path,
  });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  const next = appendDailySummary(root, metric('2024-03-01T00:00:00.000Z'));
  assert.strictEqual(next.appended, true);
  assert.strictEqual(next.row.date, '2024-03-01');
  assert.deepStrictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse),
    [first.row, next.row]);
});

test('handles empty and malformed history at a custom file path', (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, 'custom', 'daily.jsonl');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '');
  const first = appendDailySummary(root, metric(), { file });
  assert.strictEqual(first.appended, true);
  assert.strictEqual(first.path, path.join('custom', 'daily.jsonl'));
  const prefix = 'not json\r\n\r\nnull\r\n';
  fs.writeFileSync(file, prefix);
  const result = appendDailySummary(root, metric(), { file });
  assert.strictEqual(result.appended, true);
  assert.deepStrictEqual(result.row, first.row);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), prefix + JSON.stringify(result.row) + '\n');
});

test('rejects an invalid date without creating a summary file', (t) => {
  const root = temporaryRoot(t);
  assert.throws(() => appendDailySummary(root, metric('invalid-date')), RangeError);
  assert.deepStrictEqual(fs.readdirSync(root), []);
});
}

// ---- test/revision-metric--is-revision-signal-file.test.js ----
{
const { isRevisionSignalFile } = require('../lib/revision-metric');

test('source files and durable documentation count as revision signals', () => {
  for (const file of ['lib/revision-metric.js', 'commands/status.js', 'README.md', 'atris/features/example/idea.md']) {
    assert.strictEqual(isRevisionSignalFile(file), true, file);
  }
});

test('generated state and operational files do not count as revision signals', () => {
  for (const file of [
    'atris/logs/run.json',
    'atris/runs/example/proof.json',
    'atris/team/builder/logs/session.md',
    'atris/team/builder/now.md',
    'atris/now.md',
    'atris/thinking.md',
    'atris/TODO.md',
    'atris/MAP.md',
    'atris/brain/STATUS.md',
    'atris/status/current.json',
    'test/fast-tests.txt',
    '.atris/state/revision-metric.jsonl',
  ]) {
    assert.strictEqual(isRevisionSignalFile(file), false, file);
  }
});

test('trims whitespace and preserves boundaries of ignored path patterns', () => {
  assert.strictEqual(isRevisionSignalFile(' \tlib/example.js\n'), true);
  assert.strictEqual(isRevisionSignalFile(' \tatris/MAP.md\n'), false);
  for (const file of [
    'atris/logs-extra/run.json',
    'docs/atris/logs/run.json',
    'atris/MAP.md.backup',
    'test/fast-tests.txt.backup',
    'atris/team/builder/README.md',
  ]) {
    assert.strictEqual(isRevisionSignalFile(file), true, file);
  }
});

test('empty and missing inputs are not revision signals', () => {
  assert.strictEqual(isRevisionSignalFile(), false);
  for (const file of ['', ' \t\r\n', null, undefined, false, 0]) {
    assert.strictEqual(isRevisionSignalFile(file), false);
  }
});
}

// ---- test/roster-models--engine-model-text.test.js ----
{
// A table cell reads "<engine> · <model label>": the tool, a middle dot,
// and the friendly model name, or "own default" when the tool picks its
// model itself. An empty engine renders as an empty cell, never a stray dot.

const { engineModelText } = require('../lib/roster-models');

test('a pinned model shows as "<engine> · <model label>"', () => {
  assert.strictEqual(engineModelText('codex', 'gpt-6-sol'), 'codex · gpt-6-sol');
  assert.strictEqual(engineModelText('claude', 'claude-opus-5-5'), 'claude · opus 5.5');
  assert.strictEqual(engineModelText('claude', 'claude-sonnet-5-20260201'), 'claude · sonnet 5');
  assert.strictEqual(engineModelText('grok', 'grok-4-build-fast'), 'grok · grok 4 fast');
});

test('no model, or a blank one, reads "own default" and the engine is trimmed', () => {
  assert.strictEqual(engineModelText('devin'), 'devin · own default');
  assert.strictEqual(engineModelText('codex', ''), 'codex · own default');
  assert.strictEqual(engineModelText('codex', '   '), 'codex · own default');
  assert.strictEqual(engineModelText('  grok  '), 'grok · own default');
  assert.strictEqual(engineModelText(42), '42 · own default');
});

test('an empty engine renders nothing, never a stray dot', () => {
  assert.strictEqual(engineModelText(''), '');
  assert.strictEqual(engineModelText('   '), '');
  assert.strictEqual(engineModelText(null), '');
  assert.strictEqual(engineModelText(undefined, 'gpt-6-sol'), '');
});
}

// ---- test/roster-runs--job-name.test.js ----
{
// jobName reads any spelling of a job as one name: case, dashes, and
// underscores do not matter, and the old role names map onto the current job
// names. It touches no files and no environment, so nothing here writes to disk.

const { jobName } = require('../lib/roster-runs');

test('reads dashed, underscored, spaced, and mixed-case spellings as one job name', () => {
  for (const spelling of ['small-build', 'small_build', 'Small Build', 'SMALL-BUILD', 'small build']) {
    assert.strictEqual(jobName(spelling), 'small build', spelling);
  }
  assert.strictEqual(jobName('deep-review'), 'deep review');
});

test('maps the old role names onto the current job names, ignoring case and padding', () => {
  assert.strictEqual(jobName('executor'), 'build');
  assert.strictEqual(jobName('Executor'), 'build');
  assert.strictEqual(jobName('  EXECUTOR  '), 'build');
  assert.strictEqual(jobName('builder'), 'build');
  assert.strictEqual(jobName('navigator'), 'search');
  assert.strictEqual(jobName('validator'), 'review');
  assert.strictEqual(jobName(' Reviewer '), 'review');
  // An alias only applies to the whole name, not to a word inside it.
  assert.strictEqual(jobName('executor-lite'), 'executor lite');
});

test('empty, blank, or missing input gives an empty name', () => {
  assert.strictEqual(jobName(''), '');
  assert.strictEqual(jobName('   '), '');
  assert.strictEqual(jobName(null), '');
  assert.strictEqual(jobName(undefined), '');
});

test('collapses runs of whitespace and reads a number as its text', () => {
  assert.strictEqual(jobName('  Deep   Review  '), 'deep review');
  assert.strictEqual(jobName(42), '42');
});
}

// ---- test/roster-runs--recent-runs.test.js ----
{
const { recentRuns } = require('../lib/roster-runs');

function run(id, at, job) {
  return { id, at, job, engine: 'cursor', outcome: 'landed' };
}

test('recent runs come back newest first and stop at twenty', () => {
  const runs = [];
  for (let day = 1; day <= 22; day += 1) {
    const stamp = String(day).padStart(2, '0');
    runs.push(run(`d${stamp}`, `2020-01-${stamp}T15:04:05.000Z`, 'build'));
  }

  const listed = recentRuns(runs);

  assert.strictEqual(listed.length, 20);
  assert.strictEqual(listed[0], runs[21]);
  assert.strictEqual(listed[19], runs[2]);
  assert.deepStrictEqual(listed.map((row) => row.id), [
    'd22', 'd21', 'd20', 'd19', 'd18', 'd17', 'd16', 'd15', 'd14', 'd13',
    'd12', 'd11', 'd10', 'd09', 'd08', 'd07', 'd06', 'd05', 'd04', 'd03',
  ]);
  assert.strictEqual(runs[0].id, 'd01');
});

test('a job filter uses the same names as the roster, and a tie keeps the later row', () => {
  const same = '2020-03-01T00:00:00.000Z';
  const runs = [
    run('old-review', '2020-02-01T00:00:00.000Z', 'review'),
    run('tie-early', same, 'build'),
    run('search', '2020-04-01T00:00:00.000Z', 'navigator'),
    run('tie-late', same, 'executor'),
    run('small', '2020-05-01T00:00:00.000Z', 'Small Build'),
    run('builder', '2020-03-15T12:00:00.000Z', 'builder'),
  ];

  assert.deepStrictEqual(
    recentRuns(runs, { job: 'executor', limit: 2 }).map((row) => row.id),
    ['builder', 'tie-late']
  );
  assert.deepStrictEqual(
    recentRuns(runs, { job: 'small-build' }).map((row) => row.id),
    ['small']
  );
  assert.deepStrictEqual(
    recentRuns(runs, { job: 'search' }).map((row) => row.id),
    ['search']
  );
  assert.deepStrictEqual(recentRuns(runs, { job: 'executor', limit: 0 }), []);
  assert.deepStrictEqual(
    recentRuns(runs, { job: '   ' }).map((row) => row.id),
    ['small', 'search', 'builder', 'tie-late', 'tie-early', 'old-review']
  );
});

test('missing input and unreadable times return a list and do not throw', () => {
  assert.deepStrictEqual(recentRuns(), []);
  assert.deepStrictEqual(recentRuns(null), []);
  assert.deepStrictEqual(recentRuns(undefined), []);
  assert.deepStrictEqual(recentRuns([]), []);
  assert.deepStrictEqual(recentRuns([
    run('kept', '2020-01-01T00:00:00.000Z', 'build'),
  ], { job: 'review' }), []);

  const bad = [
    run('first', 'not-a-date', 'build'),
    run('second', '', 'build'),
    { id: 'third', job: 'build', engine: 'cursor', outcome: 'landed' },
  ];
  assert.deepStrictEqual(recentRuns(bad).map((row) => row.id), ['third', 'second', 'first']);
});
}

// ---- test/roster-runs--run-view.test.js ----
{
// runView shapes one saved run for `atris engine roster --runs --json`: it
// always has a model key (null when the tool picked its own), and a run that
// did not land gets one plain reason line. It is pure object work, so it reads
// no env, no HOME, and no disk, and it never looks at the clock. Every run here
// is built by hand with fixed fields.


const { runView } = require('../lib/roster-runs');

const AT = '2026-10-20T14:00:00.000Z';

test('a landed run keeps its fields and gets no reason or model note', () => {
  const run = {
    at: AT,
    job: 'build',
    engine: 'codex',
    model: 'gpt-6.1-sol',
    outcome: 'landed',
    seconds: 120,
    detail: 'ignored for a landed run',
  };
  const view = runView(run);
  assert.deepStrictEqual(view, run);
  assert.strictEqual('reason' in view, false);
  assert.strictEqual('model_note' in view, false);
});

test('a run with no recorded model gets model null and a note saying why', () => {
  const view = runView({ at: AT, job: 'review', engine: 'claude', outcome: 'landed', seconds: 45 });
  assert.strictEqual(view.model, null);
  assert.strictEqual(view.model_note, 'the tool picked its own model; it was not recorded');
  assert.strictEqual(view.engine, 'claude');
  assert.strictEqual(view.seconds, 45);
});

test('a failed run with no detail gets the plain filler reason', () => {
  const view = runView({ at: AT, job: 'build', engine: 'devin', outcome: 'failed' });
  assert.strictEqual(view.reason, 'it failed and the tool gave no reason');
});

test('a stalled run with no detail says it did not finish in time', () => {
  const view = runView({ at: AT, job: 'build', engine: 'cursor', model: 'sonnet', outcome: 'stalled' });
  assert.strictEqual(view.reason, 'it did not finish in time');
  assert.strictEqual(view.model, 'sonnet');
  assert.strictEqual('model_note' in view, false);
});

test('a credit-out run with no detail says the engine hit its usage limit', () => {
  const view = runView({ at: AT, job: 'build', engine: 'grok', outcome: 'credit out' });
  assert.strictEqual(view.reason, 'the engine hit its usage limit');
});

test('a given detail becomes the reason, with whitespace collapsed', () => {
  const view = runView({
    at: AT,
    job: 'build',
    engine: 'codex',
    model: 'gpt-6.1-sol',
    outcome: 'failed',
    detail: '  tests   failed\n on the  merge  ',
  });
  assert.strictEqual(view.reason, 'tests failed on the merge');
});

test('a whitespace-only detail falls back to the filler reason', () => {
  const view = runView({ at: AT, job: 'build', engine: 'codex', outcome: 'stalled', detail: '   ' });
  assert.strictEqual(view.reason, 'it did not finish in time');
});

test('a detail longer than 240 characters is cut to 240 in the reason', () => {
  const long = 'x'.repeat(300);
  const view = runView({ at: AT, job: 'build', engine: 'codex', outcome: 'failed', detail: long });
  assert.strictEqual(view.reason.length, 240);
  assert.strictEqual(view.reason, long.slice(0, 240));
});

test('runView returns a new object and leaves the saved run untouched', () => {
  const run = { at: AT, job: 'build', engine: 'codex', outcome: 'failed' };
  const before = JSON.stringify(run);
  const view = runView(run);
  assert.notStrictEqual(view, run);
  assert.strictEqual(JSON.stringify(run), before);
  assert.strictEqual('model' in run, false);
  assert.strictEqual('reason' in run, false);
});
}

// ---- test/roster-runs--summarize-runs.test.js ----
{
const { summarizeRuns } = require('../lib/roster-runs');

test('summarizeRuns counts outcomes, handovers, tokens, and the even median', () => {
  const runs = [
    { outcome: 'landed', seconds: 120, tokens: 100 },
    { outcome: 'failed', seconds: 60, tokens: 25, handed_over_to: 'next' },
    { outcome: 'stalled', seconds: 300, tokens: 0 },
    { outcome: 'credit out', seconds: 180, handed_over_to: 'backup' },
  ];
  const before = JSON.stringify(runs);

  assert.deepStrictEqual(summarizeRuns(runs, { days: 3 }), {
    days: 3,
    runs: 4,
    landed: 1,
    failed: 1,
    stalled: 1,
    credit_out: 1,
    handed_over: 2,
    median_seconds: 150,
    tokens: 125,
    text: 'last 3 days: 4 runs, 1 landed, 1 stalled, 1 failed, 1 credit out, median 3 min',
  });
  assert.strictEqual(JSON.stringify(runs), before);
});

test('summarizeRuns formats a single run and preserves reported zero tokens', () => {
  assert.deepStrictEqual(summarizeRuns([
    { outcome: 'landed', seconds: 30, tokens: 0 },
  ], { days: 1 }), {
    days: 1,
    runs: 1,
    landed: 1,
    failed: 0,
    stalled: 0,
    credit_out: 0,
    handed_over: 0,
    median_seconds: 30,
    tokens: 0,
    text: 'last 1 day: 1 run, 1 landed, median 30s',
  });
});

test('summarizeRuns omits unavailable tokens and ignores invalid durations', () => {
  assert.deepStrictEqual(summarizeRuns([
    { outcome: 'failed', seconds: -1, tokens: NaN },
    { outcome: 'failed', seconds: Infinity, tokens: Infinity },
    { outcome: 'failed', tokens: '100' },
  ]), {
    days: 7,
    runs: 3,
    landed: 0,
    failed: 3,
    stalled: 0,
    credit_out: 0,
    handed_over: 0,
    median_seconds: null,
    text: 'last 7 days: 3 runs, 3 failed',
  });
});

test('summarizeRuns returns null for empty or absent runs', () => {
  assert.strictEqual(summarizeRuns([]), null);
  assert.strictEqual(summarizeRuns(null), null);
  assert.strictEqual(summarizeRuns(), null);
});
}

// ---- test/roster-runs--worker-runs.test.js ----
{
const { workerRuns } = require('../lib/roster-runs');

test('workerRuns selects the job and engine in input order without a model pin', () => {
  const first = { job: 'build', engine: 'codex', model: 'model-a', outcome: 'landed' };
  const second = { job: 'executor', engine: 'codex', model: 'model-b', outcome: 'failed' };
  const third = { job: 'builder', engine: 'codex' };
  const runs = Object.freeze([
    Object.freeze(first),
    Object.freeze({ job: 'review', engine: 'codex' }),
    Object.freeze(second),
    Object.freeze({ job: 'build', engine: 'claude' }),
    Object.freeze(third),
  ]);

  const result = workerRuns(runs, { job: '  EXECUTOR  ', engine: ' codex ' });

  assert.deepStrictEqual(result, [first, second, third]);
  assert.strictEqual(result[0], first);
  assert.strictEqual(result[1], second);
  assert.strictEqual(result[2], third);
  assert.notStrictEqual(result, runs);
  assert.strictEqual(runs.length, 5);
});

test('workerRuns normalizes job separators and model whitespace and case', () => {
  const matching = { job: 'Small_Build', engine: 'codex', model: '  MODEL   A  ' };
  const runs = [
    matching,
    { job: 'small-build', engine: 'codex', model: 'model-b' },
    { job: 'small build', engine: 'codex' },
    { job: 'small build', engine: 'Codex', model: 'model a' },
    { job: 'build', engine: 'codex', model: 'model a' },
  ];

  assert.deepStrictEqual(workerRuns(runs, {
    job: ' small-build ', engine: 'codex', model: ' model a ',
  }), [matching]);
  assert.deepStrictEqual(workerRuns(runs, {
    job: 'small build', engine: 'codex', model: '   ',
  }), runs.slice(0, 3));
});

test('workerRuns returns an empty array for absent runs or no matching worker', () => {
  const worker = { job: 'review', engine: 'codex', model: 'model-a' };

  assert.deepStrictEqual(workerRuns(undefined, worker), []);
  assert.deepStrictEqual(workerRuns(null, worker), []);
  assert.deepStrictEqual(workerRuns([], worker), []);
  assert.deepStrictEqual(workerRuns([{ job: 'build', engine: 'codex' }], worker), []);
  assert.deepStrictEqual(workerRuns(), []);
});
}

// ---- test/rsi-record--engine-from-model.test.js ----
{
const { engineFromModel } = require('../lib/rsi-record');

test('engineFromModel maps known model names to their recorded engine', () => {
  assert.strictEqual(engineFromModel('gpt-5-codex'), 'codex');
  assert.strictEqual(engineFromModel('swe-2-max-devin'), 'devin');
  assert.strictEqual(engineFromModel('cursor-fast'), 'cursor');
  assert.strictEqual(engineFromModel('composer-1'), 'cursor');
  assert.strictEqual(engineFromModel('antigravity-pro'), 'agy');
  assert.strictEqual(engineFromModel('agy-flash'), 'agy');
  assert.strictEqual(engineFromModel('claude-opus-5-5'), 'claude');
  assert.strictEqual(engineFromModel('sonnet'), 'claude');
  assert.strictEqual(engineFromModel('opus'), 'claude');
  assert.strictEqual(engineFromModel('haiku-5-5'), 'claude');
});

test('engineFromModel ignores case', () => {
  assert.strictEqual(engineFromModel('GPT-5-CODEX'), 'codex');
  assert.strictEqual(engineFromModel('Claude-Sonnet-5-5'), 'claude');
  assert.strictEqual(engineFromModel('COMPOSER'), 'cursor');
  assert.strictEqual(engineFromModel('Antigravity'), 'agy');
});

test('engineFromModel picks the first matching engine when a name has several', () => {
  // codex is checked before everything else
  assert.strictEqual(engineFromModel('claude-codex'), 'codex');
  // devin is checked before cursor and claude
  assert.strictEqual(engineFromModel('devin-opus'), 'devin');
  // cursor is checked before claude
  assert.strictEqual(engineFromModel('cursor-sonnet'), 'cursor');
  // agy is checked before claude
  assert.strictEqual(engineFromModel('agy-haiku'), 'agy');
});

test('engineFromModel returns null for empty or missing input', () => {
  assert.strictEqual(engineFromModel(), null);
  assert.strictEqual(engineFromModel(undefined), null);
  assert.strictEqual(engineFromModel(null), null);
  assert.strictEqual(engineFromModel(''), null);
  assert.strictEqual(engineFromModel(0), null);
  assert.strictEqual(engineFromModel(false), null);
});

test('engineFromModel returns null for unknown models so callers can fall back', () => {
  assert.strictEqual(engineFromModel('gpt-5'), null);
  assert.strictEqual(engineFromModel('gemini-3'), null);
  assert.strictEqual(engineFromModel('grok-4'), null);
  assert.strictEqual(engineFromModel('   '), null);
  assert.strictEqual(engineFromModel(12345), null);
  assert.strictEqual(engineFromModel({}), null);
  // the fallback pattern used by commands/improve.js
  assert.strictEqual(engineFromModel('mystery-model') || 'claude', 'claude');
});
}

// ---- test/runner-command--engine-effort-levels.test.js ----
{
const { engineEffortLevels } = require('../lib/runner-command');

test('engineEffortLevels returns configured effort levels for supported engines', () => {
  assert.deepStrictEqual(engineEffortLevels('claude'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepStrictEqual(engineEffortLevels('codex'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepStrictEqual(engineEffortLevels('grok'), ['low', 'medium', 'high']);
  assert.deepStrictEqual(engineEffortLevels('agy'), ['low', 'medium', 'high']);
  assert.deepStrictEqual(engineEffortLevels('opencode'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepStrictEqual(engineEffortLevels('haiku'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepStrictEqual(engineEffortLevels('fable'), ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('engineEffortLevels returns empty array for engines without effort configuration', () => {
  assert.deepStrictEqual(engineEffortLevels('atris-fast'), []);
  assert.deepStrictEqual(engineEffortLevels('mercury'), []);
  assert.deepStrictEqual(engineEffortLevels('cursor'), []);
  assert.deepStrictEqual(engineEffortLevels('devin'), []);
  assert.deepStrictEqual(engineEffortLevels('composer'), []);
  assert.deepStrictEqual(engineEffortLevels('commandcode'), []);
});

test('engineEffortLevels resolves runner profile aliases', () => {
  assert.deepStrictEqual(engineEffortLevels('antigravity'), ['low', 'medium', 'high']);
  assert.deepStrictEqual(engineEffortLevels('atris2-fast'), []);
  assert.deepStrictEqual(engineEffortLevels('atris-2-fast'), []);
});

test('engineEffortLevels handles missing, invalid, or unknown engine inputs safely', () => {
  assert.deepStrictEqual(engineEffortLevels('unknown-engine'), []);
  assert.deepStrictEqual(engineEffortLevels(''), []);
  assert.deepStrictEqual(engineEffortLevels(null), []);
  assert.deepStrictEqual(engineEffortLevels(undefined), []);
  assert.deepStrictEqual(engineEffortLevels(123), []);
  assert.deepStrictEqual(engineEffortLevels({}), []);
});
}

// ---- test/runner-command--engine-takes-model.test.js ----
{
const { engineTakesModel } = require('../lib/runner-command');

// An empty command template still takes a model: the default spawn adds --model.
test('engines with a model slot or the default launch shape return true', () => {
  assert.strictEqual(engineTakesModel('claude'), true);
  assert.strictEqual(engineTakesModel('fable'), true);
  assert.strictEqual(engineTakesModel('haiku'), true);
  assert.strictEqual(engineTakesModel('codex'), true);
  assert.strictEqual(engineTakesModel('cursor'), true);
  assert.strictEqual(engineTakesModel('devin'), true);
  assert.strictEqual(engineTakesModel('grok'), true);
  assert.strictEqual(engineTakesModel('agy'), true);
  assert.strictEqual(engineTakesModel('opencode'), true);
});

// Spelling variants resolve to the canonical engine before the slot check.
test('an alias follows the engine it names', () => {
  assert.strictEqual(engineTakesModel('antigravity'), true);
  assert.strictEqual(engineTakesModel('atris-fast'), false);
  assert.strictEqual(engineTakesModel('atris2-fast'), false);
  assert.strictEqual(engineTakesModel('atris-2-fast'), false);
  assert.strictEqual(engineTakesModel('mercury'), false);
  assert.strictEqual(engineTakesModel('composer'), false);
  assert.strictEqual(engineTakesModel('commandcode'), false);
});

test('an empty or unknown engine id returns false', () => {
  assert.strictEqual(engineTakesModel(''), false);
  assert.strictEqual(engineTakesModel('   '), false);
  assert.strictEqual(engineTakesModel('not-an-engine'), false);
  assert.strictEqual(engineTakesModel('Claude'), false);
  assert.strictEqual(engineTakesModel(undefined), false);
  assert.strictEqual(engineTakesModel(null), false);
});
}

// ---- test/security-scan--apply-baseline.test.js ----
{
const { createHash } = require('node:crypto');
const { applyBaseline } = require('../lib/security-scan');

test('applyBaseline suppresses accepted findings and counts only active severities', () => {
  const findings = [
    { rule: 'private-key', sev: 'critical', fingerprint: 'accepted', suppressed: false },
    { rule: 'assigned-secret', sev: 'high', fingerprint: 'open', suppressed: true },
    { rule: 'email', sev: 'low', fingerprint: 'accepted' },
    { rule: 'eval-call', sev: 'medium', fingerprint: 'review' },
  ];
  const original = findings.map((finding) => ({ ...finding }));
  const baseline = ['accepted', 'accepted', 'absent'];

  const result = applyBaseline(findings, baseline);

  assert.deepStrictEqual(result, {
    findings: [
      { ...findings[1], suppressed: false },
      { ...findings[3], suppressed: false },
    ],
    allFindings: findings.map((finding) => ({
      ...finding,
      suppressed: finding.fingerprint === 'accepted',
    })),
    suppressed: 2,
    counts: { critical: 0, high: 1, medium: 1, low: 0 },
    countsAll: { critical: 1, high: 1, medium: 1, low: 1 },
  });
  assert.deepStrictEqual(findings, original);
  assert.deepStrictEqual(baseline, ['accepted', 'accepted', 'absent']);
  result.allFindings.forEach((finding, index) => {
    assert.notStrictEqual(finding, findings[index]);
  });
});

test('applyBaseline generates normalized fingerprints independent of line numbers', () => {
  const fingerprint = createHash('sha256')
    .update('eval-call|code|src/run.js|eval( input )')
    .digest('hex');
  const findings = [
    { rule: 'eval-call', cat: 'code', file: 'src/run.js', line: 1,
      sev: 'medium', snippet: '  eval(\tinput\n)  ' },
    { rule: 'eval-call', cat: 'code', file: 'src/run.js', line: 99,
      sev: 'medium', snippet: 'eval( input )', fingerprint: '' },
  ];

  assert.deepStrictEqual(applyBaseline(findings, [fingerprint]), {
    findings: [],
    allFindings: findings.map((finding) => ({ ...finding, fingerprint, suppressed: true })),
    suppressed: 2,
    counts: { critical: 0, high: 0, medium: 0, low: 0 },
    countsAll: { critical: 0, high: 0, medium: 2, low: 0 },
  });
  assert.strictEqual(Object.hasOwn(findings[0], 'fingerprint'), false);
  assert.strictEqual(findings[1].fingerprint, '');
});

test('applyBaseline defaults to no suppressions and handles empty findings', () => {
  const finding = { rule: 'email', sev: 'low', fingerprint: 'known', suppressed: true };
  assert.deepStrictEqual(applyBaseline([finding]), {
    findings: [{ ...finding, suppressed: false }],
    allFindings: [{ ...finding, suppressed: false }],
    suppressed: 0,
    counts: { critical: 0, high: 0, medium: 0, low: 1 },
    countsAll: { critical: 0, high: 0, medium: 0, low: 1 },
  });
  const empty = {
    findings: [], allFindings: [], suppressed: 0,
    counts: { critical: 0, high: 0, medium: 0, low: 0 },
    countsAll: { critical: 0, high: 0, medium: 0, low: 0 },
  };
  assert.deepStrictEqual(applyBaseline([]), empty);
  assert.deepStrictEqual(applyBaseline([], ['unused']), empty);
});
}

// ---- test/security-scan--finding-fingerprint.test.js ----
{
const { findingFingerprint } = require('../lib/security-scan');

test('findingFingerprint hashes the rule, category, file and normalized snippet', () => {
  const finding = {
    rule: 'eval-call',
    cat: 'code',
    file: 'src/app.js',
    snippet: 'eval(input)',
  };
  const expected = '01dfc7583fde15abb88f6754f0cb4d21adf777aa6bdc7e599b32286660ae10fe';

  assert.strictEqual(findingFingerprint(finding), expected);
  assert.strictEqual(findingFingerprint({
    ...finding, snippet: ' \t eval(input)\r\n ', line: 99,
    sev: 'critical', why: 'different explanation', suppressed: true,
  }), expected);

  for (const field of ['rule', 'cat', 'file', 'snippet']) {
    assert.notStrictEqual(
      findingFingerprint({ ...finding, [field]: finding[field] + '-changed' }),
      expected,
      `changing ${field} must change the fingerprint`,
    );
  }
});

test('findingFingerprint collapses internal whitespace without changing case', () => {
  const finding = { rule: 'assigned-secret', cat: 'secret', file: 'config.js' };
  const normalized = findingFingerprint({ ...finding, snippet: 'Alpha Beta Gamma' });

  assert.strictEqual(findingFingerprint({
    ...finding, snippet: '\n Alpha\t\tBeta\r\nGamma  ',
  }), normalized);
  assert.notStrictEqual(findingFingerprint({
    ...finding, snippet: 'alpha Beta Gamma',
  }), normalized);
});

test('findingFingerprint accepts empty fields and rejects a missing finding', () => {
  const expected = 'be5be69f55e91af25e54ecc2154d4da359b67b3b27e25f5cc0b3ff54eb74dff3';

  assert.strictEqual(findingFingerprint({}), expected);
  assert.strictEqual(findingFingerprint({
    rule: '', cat: '', file: '', snippet: ' \t\n ',
  }), expected);
  assert.strictEqual(findingFingerprint({
    rule: null, cat: null, file: null, snippet: null,
  }), expected);
  assert.throws(() => findingFingerprint(), TypeError);
  assert.throws(() => findingFingerprint(null), TypeError);
});
}

// ---- test/security-scan--load-baseline.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadBaseline } = require('../lib/security-scan');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-load-baseline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('loadBaseline loads the default object format and filters only nonstrings', (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, '.security-review.baseline.json');
  fs.writeFileSync(file, JSON.stringify({
    fingerprints: ['first', 42, null, 'second', false, {}, [], '', 'first'],
  }));

  assert.deepStrictEqual(loadBaseline(root), {
    file,
    fingerprints: ['first', 'second', '', 'first'],
  });
});

test('loadBaseline accepts arrays at relative and absolute custom paths', (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, 'custom.json');
  fs.writeFileSync(file, JSON.stringify(['alpha', null, 'beta']));
  const expected = { file, fingerprints: ['alpha', 'beta'] };

  assert.deepStrictEqual(loadBaseline(root, 'custom.json'), expected);
  assert.deepStrictEqual(loadBaseline(path.join(root, 'unused-root'), file), expected);
});

test('loadBaseline returns empty fingerprints for a missing file and empty arrays', (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, '.security-review.baseline.json');

  assert.deepStrictEqual(loadBaseline(root), { file, fingerprints: [] });
  assert.strictEqual(fs.existsSync(file), false);
  for (const payload of [[], { fingerprints: [] }]) {
    fs.writeFileSync(file, JSON.stringify(payload));
    assert.deepStrictEqual(loadBaseline(root), { file, fingerprints: [] });
  }
});

test('loadBaseline rejects malformed JSON with the relative file name', (t) => {
  const root = temporaryRoot(t);
  fs.writeFileSync(path.join(root, 'broken.json'), '{');

  assert.throws(() => loadBaseline(root, 'broken.json'), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^invalid baseline json: broken\.json \(/);
    return true;
  });
});

test('loadBaseline rejects parsed JSON without a fingerprints array', (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, '.security-review.baseline.json');

  for (const payload of [null, {}, { fingerprints: 'alpha' }, { fingerprints: null }, 7, 'alpha']) {
    fs.writeFileSync(file, JSON.stringify(payload));
    assert.throws(() => loadBaseline(root), {
      message: 'invalid baseline json: expected {"fingerprints":[...]}',
    });
  }
});
}

// ---- test/security-scan--normalize-snippet.test.js ----
{
const { normalizeSnippet } = require('../lib/security-scan');

test('normalizeSnippet collapses whitespace and preserves snippet content', () => {
  assert.strictEqual(normalizeSnippet('  const\tvalue =\n  "Hello"; \r\n'), 'const value = "Hello";');
  assert.strictEqual(normalizeSnippet('Already normalized!'), 'Already normalized!');
});

test('normalizeSnippet handles Unicode whitespace and adjacent text', () => {
  assert.strictEqual(normalizeSnippet('\u00a0alpha\u2003\u2028beta\ufeff'), 'alpha beta');
  assert.strictEqual(normalizeSnippet('café/東京:value'), 'café/東京:value');
});

test('normalizeSnippet returns an empty string for empty and falsy inputs', () => {
  assert.strictEqual(normalizeSnippet(), '');
  for (const input of ['', ' \t\r\n ', null, undefined, false, 0, NaN]) {
    assert.strictEqual(normalizeSnippet(input), '');
  }
});

test('normalizeSnippet converts truthy non-string inputs before normalizing', () => {
  assert.strictEqual(normalizeSnippet(42), '42');
  assert.strictEqual(normalizeSnippet(true), 'true');
  assert.strictEqual(normalizeSnippet({ toString: () => '  custom\n snippet  ' }), 'custom snippet');
});
}

// ---- test/security-scan--severities.test.js ----
{
const {
  SEVERITIES,
  SEVERITY_RANK,
  RULES,
  summarizeFindings,
  shouldFail,
} = require('../lib/security-scan');

test('SEVERITIES lists the four levels from most to least severe', () => {
  assert.ok(Array.isArray(SEVERITIES));
  assert.deepStrictEqual(SEVERITIES, ['critical', 'high', 'medium', 'low']);
  assert.strictEqual(new Set(SEVERITIES).size, SEVERITIES.length);
});

test('SEVERITIES order matches SEVERITY_RANK, highest rank first', () => {
  assert.deepStrictEqual(Object.keys(SEVERITY_RANK).sort(), [...SEVERITIES].sort());
  const ranks = SEVERITIES.map((sev) => SEVERITY_RANK[sev]);
  assert.deepStrictEqual(ranks, [3, 2, 1, 0]);
  for (let i = 1; i < ranks.length; i++) {
    assert.ok(ranks[i - 1] > ranks[i], `${SEVERITIES[i - 1]} should outrank ${SEVERITIES[i]}`);
  }
});

test('every rule uses a severity from SEVERITIES, so rule listings drop nothing', () => {
  assert.ok(RULES.length > 0);
  for (const rule of RULES) {
    assert.ok(SEVERITIES.includes(rule.sev), `rule ${rule.id} has unknown severity ${rule.sev}`);
  }
  // printRules walks SEVERITIES and filters RULES, so the walk must cover them all
  const walked = SEVERITIES.reduce((n, sev) => n + RULES.filter((r) => r.sev === sev).length, 0);
  assert.strictEqual(walked, RULES.length);
});

test('summarizeFindings returns one zeroed count per SEVERITIES entry when empty', () => {
  const counts = summarizeFindings([]);
  assert.deepStrictEqual(Object.keys(counts).sort(), [...SEVERITIES].sort());
  for (const sev of SEVERITIES) assert.strictEqual(counts[sev], 0);
});

test('summarizeFindings counts findings per severity and keeps unknown levels separate', () => {
  const counts = summarizeFindings([
    { sev: 'critical' }, { sev: 'high' }, { sev: 'high' }, { sev: 'low' }, { sev: 'bogus' },
  ]);
  assert.strictEqual(counts.critical, 1);
  assert.strictEqual(counts.high, 2);
  assert.strictEqual(counts.medium, 0);
  assert.strictEqual(counts.low, 1);
  assert.strictEqual(counts.bogus, 1);
});

test('shouldFail treats each SEVERITIES entry as a threshold, and unknown names fall back to high', () => {
  for (const sev of SEVERITIES) {
    assert.strictEqual(shouldFail([{ sev }], sev), true, `${sev} finding fails at ${sev}`);
  }
  assert.strictEqual(shouldFail([{ sev: 'medium' }], 'high'), false);
  assert.strictEqual(shouldFail([{ sev: 'high' }], 'critical'), false);
  assert.strictEqual(shouldFail([{ sev: 'low' }], 'low'), true);
  assert.strictEqual(shouldFail([], 'low'), false);
  assert.strictEqual(shouldFail([{ sev: 'high' }], 'not-a-level'), true);
  assert.strictEqual(shouldFail([{ sev: 'medium' }], 'not-a-level'), false);
});
}

// ---- test/security-scan--shannon-entropy.test.js ----
{
const { shannonEntropy } = require('../lib/security-scan');

test('uniform character distributions have the expected entropy in bits', () => {
  assert.strictEqual(shannonEntropy('ab'), 1);
  assert.strictEqual(shannonEntropy('abcd'), 2);
  assert.strictEqual(shannonEntropy('aabbccdd'), 2);
});

test('unequal character frequencies determine entropy regardless of order', () => {
  const expected = 0.8112781244591328; // Three quarters a, one quarter b.
  assert.ok(Math.abs(shannonEntropy('aaab') - expected) < 1e-12);
  assert.ok(Math.abs(shannonEntropy('abaa') - expected) < 1e-12);
});

test('a single distinct character has zero entropy', () => {
  assert.strictEqual(shannonEntropy('a'), 0);
  assert.strictEqual(shannonEntropy('aaaaaaaa'), 0);
  assert.strictEqual(shannonEntropy('    '), 0);
});

test('empty and missing inputs have zero entropy', () => {
  assert.strictEqual(shannonEntropy(''), 0);
  assert.strictEqual(shannonEntropy(), 0);
  assert.strictEqual(shannonEntropy(undefined), 0);
  assert.strictEqual(shannonEntropy(null), 0);
});
}

// ---- test/security-scan--should-fail.test.js ----
{
const { shouldFail } = require('../lib/security-scan');

test('shouldFail defaults to high severity and considers every finding', () => {
  assert.strictEqual(shouldFail([{ sev: 'low' }, { sev: 'medium' }]), false);
  assert.strictEqual(shouldFail([{ sev: 'low' }, { sev: 'high' }]), true);
  assert.strictEqual(shouldFail([{ sev: 'critical' }]), true);
});

test('shouldFail includes the threshold and rejects severities below it', () => {
  const severities = ['low', 'medium', 'high', 'critical'];
  for (const [thresholdIndex, threshold] of severities.entries()) {
    for (const [severityIndex, severity] of severities.entries()) {
      assert.strictEqual(
        shouldFail([{ sev: severity }], threshold),
        severityIndex >= thresholdIndex,
        `${severity} finding at ${threshold} threshold`
      );
    }
  }
});

test('shouldFail falls back to high for an unknown or null threshold', () => {
  for (const threshold of ['unknown', '', null]) {
    assert.strictEqual(shouldFail([{ sev: 'medium' }], threshold), false);
    assert.strictEqual(shouldFail([{ sev: 'high' }], threshold), true);
  }
});

test('shouldFail returns false for empty findings and ignores unknown severities', () => {
  for (const threshold of ['low', 'medium', 'high', 'critical']) {
    assert.strictEqual(shouldFail([], threshold), false);
    assert.strictEqual(shouldFail([{ sev: 'unknown' }, {}], threshold), false);
  }
  assert.strictEqual(shouldFail([]), false);
  assert.strictEqual(shouldFail([{ sev: 'unknown' }, { sev: 'high' }]), true);
});
}

// ---- test/security-scan--summarize-findings.test.js ----
{
const { summarizeFindings } = require('../lib/security-scan');

test('summarizeFindings counts each severity and always returns all four keys', () => {
  const findings = [
    { sev: 'critical', rule: 'aws-key' },
    { sev: 'high', rule: 'private-key' },
    { sev: 'high', rule: 'slack-token' },
    { sev: 'medium', rule: 'home-path' },
    { sev: 'low', rule: 'todo-secret' },
    { sev: 'low', rule: 'email' },
    { sev: 'low', rule: 'ip-address' },
  ];

  assert.deepStrictEqual(summarizeFindings(findings), {
    critical: 1,
    high: 2,
    medium: 1,
    low: 3,
  });
});

test('summarizeFindings returns zeros for an empty list and does not mutate its input', () => {
  const findings = [];

  assert.deepStrictEqual(summarizeFindings(findings), {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  });
  assert.deepStrictEqual(findings, []);
});

test('summarizeFindings gives an unknown severity its own key and leaves the four known keys alone', () => {
  const counts = summarizeFindings([
    { sev: 'high' },
    { sev: 'info' },
    { sev: 'info' },
  ]);

  assert.strictEqual(counts.high, 1);
  assert.strictEqual(counts.info, 2);
  assert.strictEqual(counts.critical, 0);
  assert.strictEqual(counts.medium, 0);
  assert.strictEqual(counts.low, 0);
});

test('summarizeFindings throws a TypeError when given something that is not a list', () => {
  assert.throws(() => summarizeFindings(undefined), TypeError);
  assert.throws(() => summarizeFindings(null), TypeError);
});
}

// ---- test/short-name--display-number.test.js ----
{
const { displayNumber } = require('../lib/short-name');

test('displayNumber keeps a positive whole number', () => {
  assert.strictEqual(displayNumber(1), 1);
  assert.strictEqual(displayNumber(7), 7);
  assert.strictEqual(displayNumber('12'), 12);
});

test('displayNumber drops zero, negatives, and fractions', () => {
  assert.strictEqual(displayNumber(0), 0);
  assert.strictEqual(displayNumber(-3), 0);
  assert.strictEqual(displayNumber(1.5), 0);
  assert.strictEqual(displayNumber(Number.POSITIVE_INFINITY), 0);
});

test('displayNumber returns zero for empty or unreadable values', () => {
  assert.strictEqual(displayNumber(''), 0);
  assert.strictEqual(displayNumber(null), 0);
  assert.strictEqual(displayNumber(undefined), 0);
  assert.strictEqual(displayNumber('nope'), 0);
});
}

// ---- test/short-name--meaningful-words.test.js ----
{
const { meaningfulWords } = require('../lib/short-name');

test('meaningfulWords keeps content words and drops filler, capped at three', () => {
  assert.deepStrictEqual(
    meaningfulWords('claim the haiku loop via smoke'),
    ['haiku', 'loop', 'smoke'],
  );
  assert.deepStrictEqual(
    meaningfulWords('Please fix the CLI from the docs'),
    ['fix', 'cli', 'docs'],
  );
});

test('meaningfulWords honors a smaller limit and keeps apostrophes and digits', () => {
  assert.deepStrictEqual(
    meaningfulWords('Please fix the CLI from the docs', 2),
    ['fix', 'cli'],
  );
  assert.deepStrictEqual(
    meaningfulWords("Don't drop O'Brien's well-known A1 token", 4),
    ["don't", 'drop', "o'brien's", 'well'],
  );
});

test('meaningfulWords returns an empty list for blank, missing, or filler-only text', () => {
  assert.deepStrictEqual(meaningfulWords(''), []);
  assert.deepStrictEqual(meaningfulWords(null), []);
  assert.deepStrictEqual(meaningfulWords(undefined), []);
  assert.deepStrictEqual(meaningfulWords('   !!!   '), []);
  assert.deepStrictEqual(meaningfulWords('the and of via please claim'), []);
});
}

// ---- test/short-name--record-matches-ref.test.js ----
{
const { recordMatchesRef } = require('../lib/short-name');

test('matches positive record numbers with optional hash and surrounding spaces', () => {
  const record = { n: '12', id: 'mission-alpha-99' };
  assert.strictEqual(recordMatchesRef(record, 12), true);
  assert.strictEqual(recordMatchesRef(record, '  #12  '), true);
  assert.strictEqual(recordMatchesRef(record, '13'), false);
  // Numeric references select the display number, even when the id matches.
  assert.strictEqual(recordMatchesRef({ n: 7, id: '12' }, '12'), false);
});

test('matches exact ids and optional prefix or suffix references', () => {
  const record = { id: 'mission-alpha-tail' };
  assert.strictEqual(recordMatchesRef(record, '  mission-alpha-tail  '), true);
  assert.strictEqual(recordMatchesRef(record, '#mission-alpha-tail', {
    prefix: false, suffix: false,
  }), true);
  assert.strictEqual(recordMatchesRef(record, 'mission'), true);
  assert.strictEqual(recordMatchesRef(record, '#tail'), true);
  assert.strictEqual(recordMatchesRef(record, 'mission', { prefix: false }), false);
  assert.strictEqual(recordMatchesRef(record, 'tail', { suffix: false }), false);
  assert.strictEqual(recordMatchesRef(record, 'tail', { prefix: false }), true);
  assert.strictEqual(recordMatchesRef(record, 'mission', { suffix: false }), true);
  assert.strictEqual(recordMatchesRef(record, 'alpha'), false);
  assert.strictEqual(recordMatchesRef(record, 'MISSION'), false);
});

test('returns false for missing records, empty references, and missing ids', () => {
  assert.strictEqual(recordMatchesRef(null, 'mission'), false);
  assert.strictEqual(recordMatchesRef(undefined, 'mission'), false);
  for (const ref of [undefined, null, '', '   ', 0]) {
    assert.strictEqual(recordMatchesRef({ n: 1, id: 'mission' }, ref), false);
  }
  assert.strictEqual(recordMatchesRef({}, 'mission'), false);
  assert.strictEqual(recordMatchesRef({ id: '   ' }, 'mission'), false);
  assert.strictEqual(recordMatchesRef({ n: 0 }, '#1'), false);
  assert.strictEqual(recordMatchesRef({ n: 1 }, '#1'), true);
});
}

// ---- test/study--wrap-text.test.js ----
{
const { wrapText } = require('../commands/study');

test('wrapText breaks normal text into lines no longer than the width', () => {
  const lines = wrapText('the quick brown fox jumps over the lazy dog', 15);
  assert.deepStrictEqual(lines, [
    'the quick brown',
    'fox jumps over',
    'the lazy dog',
  ]);
  for (const line of lines) assert.ok(line.length <= 15);
});

test('wrapText keeps short text on a single line', () => {
  assert.deepStrictEqual(wrapText('hello world', 60), ['hello world']);
});

test('wrapText defaults to 60 columns', () => {
  const words = Array.from({ length: 30 }, () => 'word');
  const lines = wrapText(words.join(' '));
  assert.ok(lines.length > 1);
  for (const line of lines) assert.ok(line.length <= 60);
  assert.strictEqual(lines[0].length, 59);
  assert.strictEqual(lines.join(' '), words.join(' '));
});

test('wrapText fits a line exactly at the width and wraps one past it', () => {
  assert.deepStrictEqual(wrapText('aaaa bbbb', 9), ['aaaa bbbb']);
  assert.deepStrictEqual(wrapText('aaaa bbbb', 8), ['aaaa', 'bbbb']);
});

test('wrapText collapses runs of spaces, tabs, and newlines', () => {
  assert.deepStrictEqual(
    wrapText('  one   two\n\nthree\tfour  ', 60),
    ['one two three four'],
  );
});

test('wrapText leaves a word longer than the width on its own line', () => {
  assert.deepStrictEqual(
    wrapText('hi supercalifragilistic yo', 10),
    ['hi', 'supercalifragilistic', 'yo'],
  );
});

test('wrapText returns one empty line for empty or missing input', () => {
  assert.deepStrictEqual(wrapText(''), ['']);
  assert.deepStrictEqual(wrapText('   \n\t '), ['']);
  assert.deepStrictEqual(wrapText(undefined), ['']);
  assert.deepStrictEqual(wrapText(null), ['']);
});

test('wrapText turns non-string input into text', () => {
  assert.deepStrictEqual(wrapText(12345), ['12345']);
});
}

// ---- test/task-db--normalize-task-ref.test.js ----
{
const { normalizeTaskRef, withTaskDisplayRefs } = require('../lib/task-db');

test('normalizeTaskRef normalizes task references and preserves letters and digits', () => {
  assert.strictEqual(normalizeTaskRef('cli-42'), 'CLI42');
  assert.strictEqual(normalizeTaskRef('01abcDEF234'), '01ABCDEF234');
  assert.strictEqual(normalizeTaskRef('CLI42'), 'CLI42');
});

test('normalizeTaskRef removes whitespace, punctuation, and non-ASCII characters', () => {
  assert.strictEqual(normalizeTaskRef(' \t[cli_0042]./\n'), 'CLI0042');
  assert.strictEqual(normalizeTaskRef('éß中🙂a-z９9'), 'AZ9');
  assert.strictEqual(normalizeTaskRef('000-007'), '000007');
});

test('normalizeTaskRef returns an empty string for missing, falsy, or stripped input', () => {
  for (const value of [undefined, null, '', false, 0, NaN, ' \t\n', '-_!🙂']) {
    assert.strictEqual(normalizeTaskRef(value), '');
  }
  assert.strictEqual(normalizeTaskRef(), '');
});

test('normalizeTaskRef coerces truthy non-string values before normalization', () => {
  assert.strictEqual(normalizeTaskRef(12345), '12345');
  assert.strictEqual(normalizeTaskRef(true), 'TRUE');
  assert.strictEqual(normalizeTaskRef({ toString: () => 'cli-42' }), 'CLI42');
});

test('task links keep their shortest prefixes against the full history of their own workspace', () => {
  const row = (id, created_at, workspace_root = '/example/one') => ({ id, created_at, workspace_root });
  const hidden = row('abcd0000-a9', 1);
  const left = row('ABCD0000A1', 2);
  const prefix = row('abcd0000-B', 3);
  const right = row('ABCD0000B1', 4);
  const duplicate = row('zyxw0000-a', 5);
  const otherDuplicate = row('ZYXW0000A', 6);
  const kept = { ...row('saved-ref-id', 7), legacy_ref: 'kept-ref', display_id: 'kept-id' };
  const short = row('xy', 8);
  const otherWorkspace = row('abcd0000a2', 8, '/example/two');
  const visible = [right, left, prefix, duplicate, otherDuplicate, short, kept, otherWorkspace];
  const rows = withTaskDisplayRefs(visible, [hidden, prefix, otherWorkspace, otherDuplicate, left, right]);
  assert.deepStrictEqual(rows.map(r => [r.id, r.display_id, r.legacy_ref]), [
    [right.id, 'ONE-4', 'ABCD0000B1'],
    [left.id, 'ONE-2', 'ABCD0000A1'],
    [prefix.id, 'ONE-3', 'ABCD0000B'],
    [duplicate.id, 'ONE-5', 'ZYXW0000A'],
    [otherDuplicate.id, 'ONE-6', 'ZYXW0000A'],
    [short.id, 'ONE-8', 'XY'],
    [kept.id, 'kept-id', 'kept-ref'],
    [otherWorkspace.id, 'TWO-1', 'ABCD0000'],
  ]);
});
}

// ---- test/task-decision--decision-marker-for.test.js ----
{
const { decisionMarkerFor } = require('../lib/task-decision');

test('decisionMarkerFor returns [decision] for each hold tag in the primary tag field', () => {
  for (const tag of ['needs-human', 'needshuman', 'decision']) {
    assert.strictEqual(decisionMarkerFor({ id: 't1', tag }), '[decision]', tag);
  }
});

test('decisionMarkerFor finds hold tags in tags[] and metadata.tags', () => {
  assert.strictEqual(decisionMarkerFor({ tags: ['build', 'decision'] }), '[decision]');
  assert.strictEqual(
    decisionMarkerFor({ metadata: { tags: ['ops', 'needs-human'] } }),
    '[decision]'
  );
});

test('decisionMarkerFor finds a hold tag written as #hashtag in the title', () => {
  assert.strictEqual(decisionMarkerFor({ title: 'Pick a vendor #decision' }), '[decision]');
  assert.strictEqual(decisionMarkerFor({ title: 'Pick a vendor #needs-human now' }), '[decision]');
});

test('decisionMarkerFor normalizes case, whitespace, and underscores', () => {
  assert.strictEqual(decisionMarkerFor({ tag: 'NEEDS_HUMAN' }), '[decision]');
  assert.strictEqual(decisionMarkerFor({ tags: ['  Decision  '] }), '[decision]');
  assert.strictEqual(decisionMarkerFor({ title: 'Ship it #Needs-Human' }), '[decision]');
});

test('decisionMarkerFor returns an empty string for tasks with no hold tag', () => {
  assert.strictEqual(decisionMarkerFor({ tag: 'build' }), '');
  assert.strictEqual(decisionMarkerFor({ tags: ['build', 'docs'], metadata: { tags: ['ops'] } }), '');
  assert.strictEqual(decisionMarkerFor({ title: 'Fix the parser #bug' }), '');
});

test('decisionMarkerFor does not match partial tags or the word in plain title text', () => {
  assert.strictEqual(decisionMarkerFor({ tag: 'decisions' }), '');
  assert.strictEqual(decisionMarkerFor({ tags: ['pre-decision'] }), '');
  assert.strictEqual(decisionMarkerFor({ title: 'Make a decision about the vendor' }), '');
});

test('decisionMarkerFor returns an empty string for missing or non-object input', () => {
  assert.strictEqual(decisionMarkerFor(), '');
  assert.strictEqual(decisionMarkerFor(null), '');
  assert.strictEqual(decisionMarkerFor('decision'), '');
  assert.strictEqual(decisionMarkerFor(42), '');
  assert.strictEqual(decisionMarkerFor({}), '');
});

test('decisionMarkerFor tolerates malformed tag fields without throwing', () => {
  assert.strictEqual(decisionMarkerFor({ tags: 'decision' }), '');
  assert.strictEqual(decisionMarkerFor({ metadata: { tags: 'decision' } }), '');
  assert.strictEqual(decisionMarkerFor({ metadata: null, tags: null, tag: null }), '');
  assert.strictEqual(decisionMarkerFor({ tags: [null, undefined, '', 7] }), '');
  assert.strictEqual(decisionMarkerFor({ title: 12345 }), '');
});
}

// ---- test/task-decision--is-decision-hold-tag.test.js ----
{
const { isDecisionHoldTag } = require('../lib/task-decision');

test('the three hold tags match', () => {
  assert.equal(isDecisionHoldTag('needs-human'), true);
  assert.equal(isDecisionHoldTag('needshuman'), true);
  assert.equal(isDecisionHoldTag('decision'), true);
});

test('spacing, case, and underscores still count as a hold', () => {
  assert.equal(isDecisionHoldTag('  NEEDS_HUMAN  '), true);
  assert.equal(isDecisionHoldTag('Decision'), true);
  assert.equal(isDecisionHoldTag('NEEDSHUMAN'), true);
});

test('empty, missing, and nearby tags are not holds', () => {
  assert.equal(isDecisionHoldTag(''), false);
  assert.equal(isDecisionHoldTag('   '), false);
  assert.equal(isDecisionHoldTag(null), false);
  assert.equal(isDecisionHoldTag(undefined), false);
  assert.equal(isDecisionHoldTag('needs-human,decision'), false);
  assert.equal(isDecisionHoldTag('#decision'), false);
  assert.equal(isDecisionHoldTag('decisions'), false);
  assert.equal(isDecisionHoldTag('needs--human'), false);
});
}

// ---- test/task-explanation--explanation-fields-from-input.test.js ----
{
const { explanationFieldsFromInput } = require('../lib/task-explanation');

test('reads snake and camel explanation fields and drops every other key', () => {
  const fromSnake = explanationFieldsFromInput({
    what_changes: '  ships   the reply check  ',
    why_it_matters: 'people can trust the answer',
    done_looks_like: 'the check passes',
    title: 'ignored title',
    verify: 'node --test test/task-explanation.test.js',
    goal: 'not an explanation field',
  });
  const fromCamel = explanationFieldsFromInput({
    whatChanges: 'ships the reply check',
    whyItMatters: 'people can trust the answer',
    doneLooksLike: 'the check passes',
    what_happened: 'not a field',
  });

  const expected = {
    what_changes: 'ships the reply check',
    why_it_matters: 'people can trust the answer',
    done_looks_like: 'the check passes',
  };
  assert.deepStrictEqual(fromSnake, expected);
  assert.deepStrictEqual(fromCamel, expected);
});

test('prefers a nested explanation, and a blank nested value does not fall back to the same flat key', () => {
  const fields = explanationFieldsFromInput({
    what_changes: 'flat snake',
    whatChanges: 'flat camel',
    doneLooksLike: 'flat camel done',
    explanation: {
      what_changes: 'nested snake',
      whatChanges: 'nested camel',
      whyItMatters: '  nested   camel reason  ',
      done_looks_like: '   ',
    },
  });

  assert.deepStrictEqual(fields, {
    what_changes: 'nested snake',
    why_it_matters: 'nested camel reason',
    done_looks_like: 'flat camel done',
  });

  assert.deepStrictEqual(explanationFieldsFromInput({
    what_changes: 'flat should not win',
    explanation: { what_changes: '   ' },
  }), {});

  assert.deepStrictEqual(explanationFieldsFromInput({
    what_changes: 'flat snake wins over camel',
    whatChanges: 'flat camel loses',
  }), {
    what_changes: 'flat snake wins over camel',
  });
});

test('returns an empty object for missing, blank, or unusable input', () => {
  const unusable = [
    undefined,
    null,
    '',
    'what_changes',
    0,
    42,
    true,
    false,
    [],
    {},
    { explanation: null },
    { explanation: 'nope' },
    { explanation: [] },
    {
      what_changes: '   ',
      why_it_matters: '',
      done_looks_like: null,
      whatChanges: '\n\t',
    },
  ];

  for (const input of unusable) {
    assert.deepStrictEqual(explanationFieldsFromInput(input), {});
  }
});
}

// ---- test/task-explanation--explanation-lines.test.js ----
{
const { explanationLines, taskExplanation } = require('../lib/task-explanation');

// explanationLines is pure: it reads only its arguments, so no temp dir, HOME,
// or ATRIS_* env is needed. Every input below is a fixed string.

const authored = {
  what_changes: 'Users can reset a password by email.',
  why_it_matters: 'Lockout tickets are the top support complaint.',
  done_looks_like: 'A reset email arrives within a minute in staging.',
};

test('explanationLines returns the three labeled lines in order', () => {
  assert.deepStrictEqual(explanationLines(authored), [
    'What changes: Users can reset a password by email.',
    'Why it matters: Lockout tickets are the top support complaint.',
    'Done looks like: A reset email arrives within a minute in staging.',
  ]);
});

test('explanationLines prefixes every line with the indent option', () => {
  assert.deepStrictEqual(explanationLines(authored, { indent: '  ' }), [
    '  What changes: Users can reset a password by email.',
    '  Why it matters: Lockout tickets are the top support complaint.',
    '  Done looks like: A reset email arrives within a minute in staging.',
  ]);
});

test('explanationLines drops what_changes when it only echoes the title', () => {
  const derived = { ...authored, what_changes: 'Ship the login page.' };

  // The title is compared after a sentence ending is added, so both forms match.
  assert.deepStrictEqual(explanationLines(derived, { title: 'Ship the login page' }), [
    'Why it matters: Lockout tickets are the top support complaint.',
    'Done looks like: A reset email arrives within a minute in staging.',
  ]);
  assert.deepStrictEqual(explanationLines(derived, { title: 'Ship the login page.' }), [
    'Why it matters: Lockout tickets are the top support complaint.',
    'Done looks like: A reset email arrives within a minute in staging.',
  ]);
});

test('explanationLines keeps what_changes when it says more than the title', () => {
  assert.deepStrictEqual(explanationLines(authored, { title: 'Password reset' }), [
    'What changes: Users can reset a password by email.',
    'Why it matters: Lockout tickets are the top support complaint.',
    'Done looks like: A reset email arrives within a minute in staging.',
  ]);
});

test('explanationLines keeps every line when no title is given, even an exact echo', () => {
  const derived = { ...authored, what_changes: 'Ship the login page.' };

  assert.strictEqual(explanationLines(derived).length, 3);
  assert.strictEqual(explanationLines(derived)[0], 'What changes: Ship the login page.');
});

test('explanationLines on an empty task leaves out what nobody wrote', () => {
  // taskExplanation({}) has no title, goal, parent, proof, or verify to draw on.
  const explanation = taskExplanation({});

  assert.deepStrictEqual(explanationLines(explanation), [
    'What changes: Not written down yet.',
  ]);
});

test('explanationLines does not mutate the explanation it reads', () => {
  const derived = { ...authored, what_changes: 'Ship the login page.' };
  const before = JSON.stringify(derived);

  explanationLines(derived, { title: 'Ship the login page', indent: '  ' });

  assert.strictEqual(JSON.stringify(derived), before);
});
}

// ---- test/task-explanation--explicit-done-looks-like.test.js ----
{
const { explicitDoneLooksLike } = require('../lib/task-explanation');

test('returns authored nested or flat text with whitespace normalized', () => {
  assert.strictEqual(explicitDoneLooksLike({
    explanation: { done_looks_like: '  The check\n passes\twith proof.  ' },
  }), 'The check passes with proof.');
  assert.strictEqual(explicitDoneLooksLike({
    done_looks_like: '  Run CLI --dry-run against task_state  ',
  }), 'Run CLI --dry-run against task_state');
});

test('prefers explicit nested text and falls back to flat text for derived defaults', () => {
  for (const [source, expected] of [
    ['explicit', 'Authored nested finish'],
    ['derived', 'Flat finish'],
    ['unknown', 'Flat finish'],
    [undefined, 'Flat finish'],
  ]) {
    assert.strictEqual(explicitDoneLooksLike({
      done_looks_like: 'Flat finish',
      explanation: {
        done_looks_like: 'Authored nested finish',
        sources: { done_looks_like: source },
      },
    }), expected);
  }
  assert.strictEqual(explicitDoneLooksLike({
    done_looks_like: 'Flat finish',
    explanation: { done_looks_like: ' \n\t ', sources: { done_looks_like: 'explicit' } },
  }), 'Flat finish');
});

test('returns empty text for missing metadata or an unauthored finish', () => {
  for (const metadata of [
    undefined, null, '', 'text', 0, false, {},
    { done_looks_like: null },
    { done_looks_like: ' \n\t ' },
    { explanation: null },
    { explanation: { done_looks_like: 'Derived finish', sources: { done_looks_like: 'derived' } } },
    { explanation: { done_looks_like: 'Unmarked finish', sources: {} } },
    { exit_condition: 'Separate exit condition', verify: 'node check.js' },
  ]) {
    assert.strictEqual(explicitDoneLooksLike(metadata), '');
  }
});

test('coerces non-null field values to text without adding punctuation', () => {
  assert.strictEqual(explicitDoneLooksLike({ done_looks_like: 0 }), '0');
  assert.strictEqual(explicitDoneLooksLike({ done_looks_like: false }), 'false');
  assert.strictEqual(explicitDoneLooksLike({
    explanation: { done_looks_like: 42 },
  }), '42');
});
}

// ---- test/task-explanation--task-approval-controls.test.js ----
{
const { taskApprovalControls } = require('../lib/task-explanation');

test('labels enabled approval and change commands without blocking approval', () => {
  assert.deepStrictEqual(taskApprovalControls({
    acceptEnabled: true,
    acceptCommand: 'atris task accept example',
    requestChangeEnabled: true,
    requestChangeCommand: 'atris task revise example',
    blockedReason: 'An old block',
    waitingOn: 'The owner',
  }), {
    question: 'Approve this work, or ask for a change?',
    approve: {
      label: 'Approve this work',
      enabled: true,
      command: 'atris task accept example',
      human_only: true,
      blocked_reason: null,
    },
    request_change: {
      label: 'Ask for a change',
      enabled: true,
      command: 'atris task revise example',
    },
    waiting_on: 'The owner',
  });
});

test('empty input disables both controls and supplies default text', () => {
  const expected = {
    question: 'Nothing to approve yet.',
    approve: {
      label: 'Approve this work',
      enabled: false,
      command: null,
      human_only: true,
      blocked_reason: null,
    },
    request_change: {
      label: 'Ask for a change',
      enabled: false,
      command: null,
    },
    waiting_on: null,
  };
  assert.deepStrictEqual(taskApprovalControls(), expected);
  assert.deepStrictEqual(taskApprovalControls({}), expected);
});

test('approval requires both permission and a nonempty command', () => {
  for (const input of [
    { acceptEnabled: false, acceptCommand: 'atris task accept example' },
    { acceptEnabled: true, acceptCommand: null },
    { acceptEnabled: true, acceptCommand: '' },
  ]) {
    const result = taskApprovalControls({ ...input, blockedReason: 'Proof is missing' });
    assert.strictEqual(result.question, 'Nothing to approve yet.');
    assert.strictEqual(result.approve.enabled, false);
    assert.strictEqual(result.approve.command, null);
    assert.strictEqual(result.approve.blocked_reason, 'Proof is missing');
    assert.strictEqual(result.approve.human_only, true);
  }
});

test('custom text survives and change controls respect permission and missing commands', () => {
  const result = taskApprovalControls({
    question: 'Ready to publish?',
    approveLabel: 'Publish this work',
    requestChangeEnabled: false,
    requestChangeCommand: 'atris task revise example',
    waitingOn: '',
    blockedReason: '',
  });
  assert.strictEqual(result.question, 'Ready to publish?');
  assert.strictEqual(result.approve.label, 'Publish this work');
  assert.strictEqual(result.approve.blocked_reason, null);
  assert.strictEqual(result.waiting_on, null);
  assert.deepStrictEqual(result.request_change, {
    label: 'Ask for a change', enabled: false, command: null,
  });

  const missingCommand = taskApprovalControls({ requestChangeEnabled: true });
  assert.strictEqual(missingCommand.question, 'Approve this work, or ask for a change?');
  assert.deepStrictEqual(missingCommand.request_change, {
    label: 'Ask for a change', enabled: false, command: null,
  });
});
}

// ---- test/team-lineup--member-lineup.test.js ----
{
const { memberLineup } = require('../lib/team-lineup');

test('memberLineup matches a trimmed name without case sensitivity and returns roster fields', () => {
  const member = Object.freeze({
    member: 'Builder', job: 'build', engine: 'codex', model: 'example-model',
    effort: 'high', source: 'file', file: 'atris/ROSTER.md', extra: 'private',
  });
  const lineup = Object.freeze({ ok: true, team: Object.freeze([
    Object.freeze({ member: 'Reviewer', job: 'review' }), member,
  ]) });

  const result = memberLineup(lineup, '  bUiLdEr  ');
  assert.deepStrictEqual(result, {
    job: 'build', engine: 'codex', model: 'example-model', effort: 'high',
    source: 'roster', file: 'atris/ROSTER.md',
  });
  assert.notStrictEqual(result, member);
});

test('memberLineup supplies null defaults and labels non-file sources automatic', () => {
  for (const source of [undefined, 'automatic', 'inferred']) {
    assert.deepStrictEqual(memberLineup({
      ok: true, team: [{ member: 'Scout', job: '', engine: null, source }],
    }, 'scout'), {
      job: null, engine: null, model: null, effort: null,
      source: 'automatic', file: null,
    });
  }
});

test('memberLineup returns null for unknown names and empty teams', () => {
  const lineup = { ok: true, team: [{ member: 'Builder', job: 'build' }] };
  for (const name of ['unknown', 'build', '', '   ', null, undefined]) {
    assert.strictEqual(memberLineup(lineup, name), null);
  }
  assert.strictEqual(memberLineup({ ok: true, team: [] }, 'Builder'), null);
  assert.strictEqual(memberLineup({ ok: true }, 'Builder'), null);
});

test('memberLineup returns null when the lineup is absent or unreadable', () => {
  for (const lineup of [undefined, null, {}, {
    ok: false, error: 'roster unavailable', team: [{ member: 'Builder' }],
  }]) {
    assert.strictEqual(memberLineup(lineup, 'Builder'), null);
  }
});
}

// ---- test/team-presence--active-mission-states.test.js ----
{
const {
  ACTIVE_MISSION_STATES,
  buildTeamPresence,
} = require('../lib/team-presence');

const NOW_MS = Date.parse('2026-10-23T12:00:00.000Z');
const RECENT = '2026-10-23T11:55:00.000Z';

test('ACTIVE_MISSION_STATES holds exactly the four states a live mission can be in', () => {
  assert.ok(ACTIVE_MISSION_STATES instanceof Set);
  assert.deepStrictEqual([...ACTIVE_MISSION_STATES].sort(), ['active', 'planning', 'ready', 'running']);
});

test('ACTIVE_MISSION_STATES rejects finished, paused, empty, and differently cased states', () => {
  assert.strictEqual(ACTIVE_MISSION_STATES.has('running'), true);
  assert.strictEqual(ACTIVE_MISSION_STATES.has('done'), false);
  assert.strictEqual(ACTIVE_MISSION_STATES.has('paused'), false);
  assert.strictEqual(ACTIVE_MISSION_STATES.has(''), false);
  // The set holds lowercase only; buildTeamPresence lowercases before it looks.
  assert.strictEqual(ACTIVE_MISSION_STATES.has('Running'), false);
});

test('buildTeamPresence counts a mission owner as awake only when the mission status is active', () => {
  const presence = buildTeamPresence({
    nowMs: NOW_MS,
    missions: [
      { id: 'mission-a', owner: 'ada', status: 'ready', updated_at: RECENT },
      { id: 'mission-b', owner: 'ben', status: 'done', updated_at: RECENT },
      { id: 'mission-c', owner: 'dee', status: 'Running', updated_at: RECENT },
      { id: 'mission-d', owner: 'cy', updated_at: RECENT },
    ],
  });

  assert.deepStrictEqual(presence.members.map((member) => member.name), ['ada', 'dee']);
  assert.strictEqual(presence.totals.awake, 2);
});
}

// ---- test/team-presence--active-window-start-day.test.js ----
{
const { activeWindowStartDay } = require('../lib/team-presence');

test('activeWindowStartDay includes the supplied day in its seven-day window', () => {
  const nowMs = new Date(2026, 0, 20, 12).getTime();

  assert.strictEqual(activeWindowStartDay(nowMs), '2026-01-14');
  assert.strictEqual(activeWindowStartDay(nowMs / 1000), '2026-01-14');
  assert.strictEqual(activeWindowStartDay(String(nowMs / 1000)), '2026-01-14');
  assert.strictEqual(activeWindowStartDay('2026-01-20T12:00:00'), '2026-01-14');
});

test('activeWindowStartDay crosses year boundaries and includes leap day', () => {
  assert.strictEqual(
    activeWindowStartDay(new Date(2026, 0, 3, 12).getTime()),
    '2025-12-28',
  );
  assert.strictEqual(
    activeWindowStartDay(new Date(2024, 2, 6, 12).getTime()),
    '2024-02-29',
  );
});

test('activeWindowStartDay rejects a symbol timestamp', () => {
  assert.throws(() => activeWindowStartDay(Symbol('invalid timestamp')), TypeError);
});
}

// ---- test/theme--hex-to-rgb.test.js ----
{
const { hexToRgb } = require('../lib/theme');

test('hexToRgb parses six-digit hex with and without the hash', () => {
  assert.deepStrictEqual(hexToRgb('#F59E0B'), { r: 245, g: 158, b: 11 });
  assert.deepStrictEqual(hexToRgb('F59E0B'), { r: 245, g: 158, b: 11 });
  assert.deepStrictEqual(hexToRgb('#000000'), { r: 0, g: 0, b: 0 });
  assert.deepStrictEqual(hexToRgb('#FFFFFF'), { r: 255, g: 255, b: 255 });
});

test('hexToRgb is case-insensitive', () => {
  assert.deepStrictEqual(hexToRgb('#abcdef'), { r: 171, g: 205, b: 239 });
  assert.deepStrictEqual(hexToRgb('#ABCDEF'), hexToRgb('#abcdef'));
  assert.deepStrictEqual(hexToRgb('#aBcDeF'), hexToRgb('#ABCDEF'));
});

test('hexToRgb expands three-digit shorthand by doubling each digit', () => {
  assert.deepStrictEqual(hexToRgb('#fff'), { r: 255, g: 255, b: 255 });
  assert.deepStrictEqual(hexToRgb('#0af'), { r: 0, g: 170, b: 255 });
  assert.deepStrictEqual(hexToRgb('0af'), hexToRgb('#00aaff'));
});

test('hexToRgb trims surrounding whitespace and accepts only one leading hash', () => {
  assert.deepStrictEqual(hexToRgb('  #141110  '), { r: 20, g: 17, b: 16 });
  assert.deepStrictEqual(hexToRgb('\t7F97A4\n'), { r: 127, g: 151, b: 164 });
  assert.strictEqual(hexToRgb('##141110'), null);
});

test('hexToRgb returns null for empty and missing input', () => {
  assert.strictEqual(hexToRgb(''), null);
  assert.strictEqual(hexToRgb('   '), null);
  assert.strictEqual(hexToRgb('#'), null);
  assert.strictEqual(hexToRgb(undefined), null);
  assert.strictEqual(hexToRgb(null), null);
  assert.strictEqual(hexToRgb(), null);
});

test('hexToRgb returns null for wrong lengths and non-hex characters', () => {
  assert.strictEqual(hexToRgb('#ff'), null);
  assert.strictEqual(hexToRgb('#ffff'), null);
  assert.strictEqual(hexToRgb('#fffff'), null);
  assert.strictEqual(hexToRgb('#fffffff'), null);
  assert.strictEqual(hexToRgb('#ffffffff'), null);
  assert.strictEqual(hexToRgb('#GGGGGG'), null);
  assert.strictEqual(hexToRgb('#12345Z'), null);
  assert.strictEqual(hexToRgb('#xyz'), null);
  assert.strictEqual(hexToRgb('red'), null);
});

test('hexToRgb coerces non-string input through String() instead of throwing', () => {
  assert.deepStrictEqual(hexToRgb(123456), { r: 18, g: 52, b: 86 });
  assert.strictEqual(hexToRgb({}), null);
  assert.strictEqual(hexToRgb([]), null);
  assert.strictEqual(hexToRgb(true), null);
});
}

// ---- test/theme--mood-names.test.js ----
{
const { MOOD_NAMES, MOODS, FONT_PERSONALITIES, buildTheme, resolveMode } = require('../lib/theme');

test('MOOD_NAMES lists the five built-in moods in picker order', () => {
  assert.ok(Array.isArray(MOOD_NAMES));
  assert.deepStrictEqual(MOOD_NAMES, ['editorial', 'technical', 'noir', 'paper', 'vivid']);
  assert.strictEqual(MOOD_NAMES.length, 5);
});

test('MOOD_NAMES is exactly the key set of MOODS, with no duplicates or blanks', () => {
  assert.deepStrictEqual(MOOD_NAMES, Object.keys(MOODS));
  assert.strictEqual(new Set(MOOD_NAMES).size, MOOD_NAMES.length);
  for (const name of MOOD_NAMES) {
    assert.strictEqual(typeof name, 'string');
    assert.ok(name.length > 0);
    assert.strictEqual(name, name.trim());
    assert.strictEqual(name, name.toLowerCase());
  }
});

test('every name in MOOD_NAMES points at a complete mood the picker can print', () => {
  for (const name of MOOD_NAMES) {
    const mood = MOODS[name];
    assert.ok(mood, `${name} has a mood`);
    assert.strictEqual(typeof mood.blurb, 'string');
    assert.ok(mood.blurb.length > 0, `${name} has a blurb`);
    assert.ok(FONT_PERSONALITIES[mood.fonts], `${name} uses a known font pairing`);
    assert.ok(mood.modes[mood.defaultMode], `${name} defines its default mode`);
    assert.ok(mood.swatches.length > 0, `${name} has at least one accent swatch`);
  }
});

test('every name in MOOD_NAMES builds a theme from that mood\'s own surface', () => {
  for (const name of MOOD_NAMES) {
    const surface = MOODS[name].modes[resolveMode(name)];
    const theme = buildTheme({ mood: name });
    assert.strictEqual(theme.color.bg, surface.bg, `${name} bg`);
    assert.strictEqual(theme.color.ink, surface.ink, `${name} ink`);
    assert.strictEqual(theme.color.accent, MOODS[name].swatches[0], `${name} accent`);
  }
});

test('names outside MOOD_NAMES are not moods and fall back to editorial', () => {
  for (const bad of ['', ' ', 'Editorial', 'editorial ', 'neon', 'constructor', '__proto__', undefined, null, 0]) {
    assert.ok(!MOOD_NAMES.includes(bad), `${String(bad)} is not a mood name`);
  }
  assert.deepStrictEqual(buildTheme({ mood: 'neon' }), buildTheme({ mood: 'editorial' }));
  assert.deepStrictEqual(buildTheme({}), buildTheme({ mood: 'editorial' }));
});

test('picker lookups on MOOD_NAMES degrade safely for bad or out-of-range picks', () => {
  // mirrors commands/theme.js: indexOf for the default, 1-based index for the pick
  assert.strictEqual(MOOD_NAMES.indexOf('neon'), -1);
  assert.strictEqual(Math.max(0, MOOD_NAMES.indexOf('neon')), 0);
  assert.strictEqual(MOOD_NAMES.indexOf('vivid'), MOOD_NAMES.length - 1);
  assert.strictEqual(MOOD_NAMES[parseInt('abc', 10) - 1], undefined);
  assert.strictEqual(MOOD_NAMES[parseInt('0', 10) - 1], undefined);
  assert.strictEqual(MOOD_NAMES[parseInt('6', 10) - 1], undefined);
  assert.strictEqual(MOOD_NAMES[parseInt('3', 10) - 1], 'noir');
});
}

// ---- test/theme--norm-hex.test.js ----
{
const { normHex } = require('../lib/theme');

test('normHex turns a normal hex color into uppercase #RRGGBB', () => {
  assert.strictEqual(normHex('#00a88f'), '#00A88F');
  assert.strictEqual(normHex('f59e0b'), '#F59E0B');
  assert.strictEqual(normHex('#FFFFFF'), '#FFFFFF');
});

test('normHex expands a three digit hex and ignores surrounding space', () => {
  assert.strictEqual(normHex('#abc'), '#AABBCC');
  assert.strictEqual(normHex('  #0f0  '), '#00FF00');
});

test('normHex returns null for empty or invalid color', () => {
  assert.strictEqual(normHex(''), null);
  assert.strictEqual(normHex(null), null);
  assert.strictEqual(normHex('not-a-color'), null);
  assert.strictEqual(normHex('#gg0000'), null);
  assert.strictEqual(normHex('#12345'), null);
});
}

// ---- test/theme--rel-luminance.test.js ----
{
const { relLuminance } = require('../lib/theme');

// WCAG relative luminance, checked against the sRGB formula, not a snapshot of the call.
function near(actual, expected) {
  assert.ok(Number.isFinite(actual), `luminance ${actual} is not a finite number`);
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not within 1e-12 of ${expected}`);
}

test('normal hex colors return their relative luminance', () => {
  assert.strictEqual(relLuminance('#000000'), 0);
  assert.strictEqual(relLuminance('#FFFFFF'), 1);
  assert.strictEqual(relLuminance('#FF0000'), 0.2126);
  assert.strictEqual(relLuminance('#00FF00'), 0.7152);
  assert.strictEqual(relLuminance('#0000FF'), 0.0722);
  near(relLuminance('#F59E0B'), 0.43890358994810874);
  near(relLuminance('#808080'), 0.21586050011389923);
});

test('short hex, case, spacing, and the sRGB knee still resolve', () => {
  assert.strictEqual(relLuminance('#fff'), relLuminance('#FFFFFF'));
  assert.strictEqual(relLuminance('  #000  '), 0);
  assert.strictEqual(relLuminance('#f59e0b'), relLuminance('#F59E0B'));
  // channel 10 stays on the linear side of 0.03928; channel 11 crosses into gamma
  near(relLuminance('#0A0A0A'), 0.003035269835488375);
  near(relLuminance('#0B0B0B'), 0.0033465357638991604);
  assert.ok(relLuminance('#0B0B0B') > relLuminance('#0A0A0A'));
});

test('empty and unusable colors return zero', () => {
  assert.strictEqual(relLuminance(''), 0);
  assert.strictEqual(relLuminance('   '), 0);
  assert.strictEqual(relLuminance(null), 0);
  assert.strictEqual(relLuminance(undefined), 0);
  assert.strictEqual(relLuminance('nope'), 0);
  assert.strictEqual(relLuminance('#gg0000'), 0);
  assert.strictEqual(relLuminance('#12345'), 0);
});
}

// ---- test/theme--resolve-fonts.test.js ----
{
const { resolveFonts, FONT_PERSONALITIES, MOODS } = require('../lib/theme');

test('resolveFonts returns the mood font pairing when no spec is given', () => {
  assert.deepStrictEqual(resolveFonts(undefined, 'editorial'), {
    display: 'Fraunces', body: 'Outfit', mono: 'IBM Plex Mono',
  });
  assert.deepStrictEqual(resolveFonts(undefined, 'technical'), {
    display: 'Space Grotesk', body: 'Outfit', mono: 'IBM Plex Mono',
  });
  assert.deepStrictEqual(resolveFonts(null, 'paper'), FONT_PERSONALITIES['editorial-serif']);
  assert.deepStrictEqual(resolveFonts('', 'noir'), FONT_PERSONALITIES['clean-sans']);
});

test('resolveFonts uses each mood\'s own personality for every known mood', () => {
  for (const [name, mood] of Object.entries(MOODS)) {
    assert.deepStrictEqual(resolveFonts(undefined, name), FONT_PERSONALITIES[mood.fonts], name);
  }
});

test('resolveFonts picks a named personality over the mood default', () => {
  assert.deepStrictEqual(resolveFonts('mono-forward', 'editorial'), {
    display: 'Space Grotesk', body: 'IBM Plex Mono', mono: 'IBM Plex Mono',
  });
  assert.deepStrictEqual(resolveFonts('editorial-serif', 'technical'), FONT_PERSONALITIES['editorial-serif']);
});

test('resolveFonts falls back to the mood default for an unknown personality name', () => {
  assert.deepStrictEqual(resolveFonts('comic-sans-chaos', 'technical'), FONT_PERSONALITIES['clean-sans']);
  assert.deepStrictEqual(resolveFonts('comic-sans-chaos', 'paper'), FONT_PERSONALITIES['editorial-serif']);
});

test('resolveFonts falls back to the editorial mood when the mood is unknown or missing', () => {
  assert.deepStrictEqual(resolveFonts(undefined, 'nonsense'), FONT_PERSONALITIES['editorial-serif']);
  assert.deepStrictEqual(resolveFonts(undefined, undefined), FONT_PERSONALITIES['editorial-serif']);
  assert.deepStrictEqual(resolveFonts(), FONT_PERSONALITIES['editorial-serif']);
  assert.deepStrictEqual(resolveFonts('unknown-name', 'nonsense'), FONT_PERSONALITIES['editorial-serif']);
  assert.deepStrictEqual(resolveFonts('clean-sans', 'nonsense'), FONT_PERSONALITIES['clean-sans']);
});

test('resolveFonts layers an object spec over the mood pairing', () => {
  assert.deepStrictEqual(resolveFonts({ display: 'Lora' }, 'editorial'), {
    display: 'Lora', body: 'Outfit', mono: 'IBM Plex Mono',
  });
  assert.deepStrictEqual(resolveFonts({ body: 'Inter', mono: 'Menlo' }, 'technical'), {
    display: 'Space Grotesk', body: 'Inter', mono: 'Menlo',
  });
  assert.deepStrictEqual(resolveFonts({}, 'vivid'), FONT_PERSONALITIES['clean-sans']);
});

test('resolveFonts keeps extra keys from an object spec and follows the mood for the base', () => {
  assert.deepStrictEqual(resolveFonts({ accent: 'Caveat' }, 'paper'), {
    display: 'Fraunces', body: 'Outfit', mono: 'IBM Plex Mono', accent: 'Caveat',
  });
  assert.deepStrictEqual(resolveFonts({ display: 'Lora' }, 'nonsense'), {
    display: 'Lora', body: 'Outfit', mono: 'IBM Plex Mono',
  });
});

test('resolveFonts returns a fresh object so callers cannot corrupt the shared personalities', () => {
  const named = resolveFonts('clean-sans', 'editorial');
  named.display = 'Mutated';
  assert.strictEqual(FONT_PERSONALITIES['clean-sans'].display, 'Space Grotesk');

  const fallback = resolveFonts(undefined, 'editorial');
  fallback.body = 'Mutated';
  assert.strictEqual(FONT_PERSONALITIES['editorial-serif'].body, 'Outfit');

  const layered = resolveFonts({ display: 'Lora' }, 'editorial');
  layered.mono = 'Mutated';
  assert.strictEqual(FONT_PERSONALITIES['editorial-serif'].mono, 'IBM Plex Mono');

  assert.notStrictEqual(resolveFonts('clean-sans', 'editorial'), resolveFonts('clean-sans', 'editorial'));
});

test('resolveFonts does not change the object spec it was given', () => {
  const spec = Object.freeze({ display: 'Lora' });
  const out = resolveFonts(spec, 'editorial');
  assert.deepStrictEqual(spec, { display: 'Lora' });
  assert.notStrictEqual(out, spec);
});
}

// ---- test/todo-fallback--get-team-activity.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getTeamActivity } = require('../lib/todo-fallback');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-team-activity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function journal(root, member, filename, content) {
  const directory = path.join(root, 'team', member, 'journal');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, filename);
  fs.writeFileSync(file, content);
  return file;
}

test('returns each member latest markdown journal, newest activity first', (t) => {
  const root = workspace(t);
  journal(root, 'alice', '2024-01-01.md', '**Task:** superseded\n');
  const aliceRaw = '**Task:**   fix parser  \n**Delivered:**   tests  \n**Pattern:**   small changes  \n**Learned:**   check inputs  \n';
  const aliceFile = journal(root, 'alice', '2024-02-03.md', aliceRaw);
  journal(root, 'alice', '2099-12-31.txt', '**Task:** not markdown\n');
  const bobRaw = '**Task:** write docs\n';
  const bobFile = journal(root, 'bob', '2024-03-01.md', bobRaw);

  assert.deepStrictEqual(getTeamActivity(root), [
    { member: 'bob', date: '2024-03-01', file: bobFile,
      task: 'write docs', delivered: null, pattern: null, learned: null, raw: bobRaw },
    { member: 'alice', date: '2024-02-03', file: aliceFile,
      task: 'fix parser', delivered: 'tests', pattern: 'small changes',
      learned: 'check inputs', raw: aliceRaw },
  ]);
});

test('ignores hidden members and non-directories while preserving journals without fields', (t) => {
  const root = workspace(t);
  journal(root, '_template', '2024-04-01.md', '**Task:** template\n');
  journal(root, '.hidden', '2024-04-01.md', '**Task:** hidden\n');
  fs.writeFileSync(path.join(root, 'team', 'roster.md'), 'not a member');
  const raw = '# Notes\nNo structured activity fields.\n';
  const file = journal(root, 'carol', '2024-01-15.md', raw);

  assert.deepStrictEqual(getTeamActivity(root), [
    { member: 'carol', date: '2024-01-15', file,
      task: null, delivered: null, pattern: null, learned: null, raw },
  ]);
});

test('returns empty activity for missing, empty, and unreadable journals', (t) => {
  const root = workspace(t);
  assert.deepStrictEqual(getTeamActivity(root), []);
  fs.mkdirSync(path.join(root, 'team'));
  assert.deepStrictEqual(getTeamActivity(root), []);
  fs.mkdirSync(path.join(root, 'team', 'missing-journal'));
  fs.mkdirSync(path.join(root, 'team', 'empty-journal', 'journal'), { recursive: true });
  journal(root, 'text-only', '2024-01-01.txt', 'not markdown');
  fs.mkdirSync(path.join(root, 'team', 'unreadable', 'journal', '2024-01-01.md'), { recursive: true });
  fs.mkdirSync(path.join(root, 'team', 'invalid-journal'));
  fs.writeFileSync(path.join(root, 'team', 'invalid-journal', 'journal'), 'not a directory');

  assert.deepStrictEqual(getTeamActivity(root), []);
});
}

// ---- test/todo-fallback--get-team-member-journal.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getTeamMemberJournal } = require('../lib/todo-fallback');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-member-journal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('returns the latest markdown journal with parsed fields and unchanged raw content', t => {
  const root = fixture(t);
  const journal = path.join(root, 'team', 'alex', 'journal');
  fs.mkdirSync(journal, { recursive: true });
  const raw = '# Journal\n\n**Task:**   Repair export  \n**Delivered:** Working export\n**Pattern:** Check inputs\n**Learned:** Keep fixtures small\n';
  // Write the older entry last so selection must use names, not creation order.
  fs.writeFileSync(path.join(journal, '2024-06-12.md'), raw);
  fs.writeFileSync(path.join(journal, '2024-06-11.md'), '**Task:** Older task\n');
  fs.writeFileSync(path.join(journal, '2099-01-01.txt'), 'Ignore this file');

  assert.deepStrictEqual(getTeamMemberJournal(root, 'alex'), {
    date: '2024-06-12',
    file: path.join(journal, '2024-06-12.md'),
    task: 'Repair export',
    delivered: 'Working export',
    pattern: 'Check inputs',
    learned: 'Keep fixtures small',
    raw,
  });
});

test('returns null fields for an empty latest entry instead of falling back to an older entry', t => {
  const root = fixture(t);
  const journal = path.join(root, 'team', 'alex', 'journal');
  fs.mkdirSync(journal, { recursive: true });
  fs.writeFileSync(path.join(journal, '2024-06-11.md'), '**Task:** Older task\n');
  fs.writeFileSync(path.join(journal, '2024-06-12.md'), '');

  assert.deepStrictEqual(getTeamMemberJournal(root, 'alex'), {
    date: '2024-06-12',
    file: path.join(journal, '2024-06-12.md'),
    task: null,
    delivered: null,
    pattern: null,
    learned: null,
    raw: '',
  });
});

test('returns null for missing journals and folders without markdown entries', t => {
  const root = fixture(t);
  assert.strictEqual(getTeamMemberJournal(root, 'missing'), null);

  const journal = path.join(root, 'team', 'alex', 'journal');
  fs.mkdirSync(journal, { recursive: true });
  assert.strictEqual(getTeamMemberJournal(root, 'alex'), null);
  fs.writeFileSync(path.join(journal, 'notes.txt'), '**Task:** Not markdown');
  assert.strictEqual(getTeamMemberJournal(root, 'alex'), null);
});

test('returns null when the journal path is a file or the latest markdown entry is a directory', t => {
  const root = fixture(t);
  const member = path.join(root, 'team', 'alex');
  fs.mkdirSync(member, { recursive: true });
  const journal = path.join(member, 'journal');
  fs.writeFileSync(journal, 'Not a directory');
  assert.strictEqual(getTeamMemberJournal(root, 'alex'), null);

  fs.unlinkSync(journal);
  fs.mkdirSync(journal);
  fs.writeFileSync(path.join(journal, '2024-06-11.md'), '**Task:** Older task\n');
  fs.mkdirSync(path.join(journal, '2024-06-12.md'));
  assert.strictEqual(getTeamMemberJournal(root, 'alex'), null);
});
}

// ---- test/todo-sections--rendered-section-re.test.js ----
{
const { RENDERED_SECTION_RE } = require('../lib/todo-sections');

test('matches each canonical rendered section and captures its name', () => {
  for (const name of ['Backlog', 'In Progress', 'Blocked', 'Completed']) {
    const match = RENDERED_SECTION_RE.exec(`## ${name}`);
    assert.ok(match, `expected a match for ${name}`);
    assert.strictEqual(match[0], `## ${name}`);
    assert.strictEqual(match[1], name);
  }
});

test('finds decorated headings within multiline documents', () => {
  const text = '# Tasks\n\n## In Progress 🔄\n- implement the feature\n';
  const match = RENDERED_SECTION_RE.exec(text);
  assert.ok(match);
  assert.strictEqual(match[0], '## In Progress');
  assert.strictEqual(match[1], 'In Progress');
  assert.strictEqual(match.index, text.indexOf('##'));
  assert.strictEqual(RENDERED_SECTION_RE.test('##\tCompleted ✅'), true);
});

test('rejects empty input, noncanonical names, and headings at other levels', () => {
  for (const text of [
    '',
    'ordinary task text',
    '## Backlogged Notes',
    '## In Progression',
    '## BlockedTasks',
    '## Completed_items',
    '## backlog',
    '# Backlog',
    '### Backlog',
    '##Backlog',
    'prefix ## Backlog',
    '  ## Backlog',
  ]) {
    assert.strictEqual(RENDERED_SECTION_RE.exec(text), null, JSON.stringify(text));
  }
});
}

// ---- test/tool-result-encode--encode-tool-result.test.js ----
{
const { encodeToolResult } = require('../lib/tool-result-encode');

test('encodes a normal tool result as base64 JSON', () => {
  const result = { ok: true, items: [1, 'two'] };

  assert.strictEqual(
    encodeToolResult(result),
    'eyJvayI6dHJ1ZSwiaXRlbXMiOlsxLCJ0d28iXX0='
  );
  assert.deepStrictEqual(result, { ok: true, items: [1, 'two'] });
});

test('preserves Unicode and JSON escaping through UTF-8 encoding', () => {
  const result = { text: 'café 世界 😀\n"quoted"\\' };
  const encoded = encodeToolResult(result);
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');

  assert.strictEqual(decoded, '{"text":"café 世界 😀\\n\\"quoted\\"\\\\"}');
  assert.deepStrictEqual(JSON.parse(decoded), result);
});

test('encodes null and empty JSON values', () => {
  assert.strictEqual(encodeToolResult(null), 'bnVsbA==');
  assert.strictEqual(encodeToolResult({}), 'e30=');
  assert.strictEqual(encodeToolResult([]), 'W10=');
  assert.strictEqual(encodeToolResult(''), 'IiI=');
});

test('throws for values that cannot be encoded as JSON', () => {
  const circular = {};
  circular.self = circular;

  assert.throws(() => encodeToolResult(circular), TypeError);
  assert.throws(() => encodeToolResult(1n), TypeError);
  assert.throws(() => encodeToolResult(undefined), TypeError);
});
}

// ---- test/trust-tiers--task-trust-subject.test.js ----
{
// taskTrustSubject picks whose trust a finished task counts toward. It must
// name the builder (stamped, then claimed, then executed) and never the
// approver, because trust is earned by building work, not by signing it off.

const { taskTrustSubject } = require('../lib/trust-tiers');

test('stamped built_by wins, normalized to trimmed lowercase', () => {
  const task = {
    claimed_by: 'Bob',
    metadata: { built_by: '  Alice  ', executed_by: 'Carol' },
  };
  assert.equal(taskTrustSubject(task), 'alice');
});

test('falls back to claimed_by, then metadata.executed_by', () => {
  assert.equal(taskTrustSubject({ claimed_by: ' Bob ', metadata: {} }), 'bob');
  assert.equal(taskTrustSubject({ metadata: { executed_by: 'Carol' } }), 'carol');
});

// Current behavior, pinned on purpose: a whitespace-only built_by is truthy,
// so the || chain stops there, it trims to empty, and claimed_by is never
// tried. If this is changed to fall back to 'dan', update this expectation.
test('a whitespace-only built_by blocks the claimed_by fallback and yields null', () => {
  const task = { claimed_by: 'Dan', metadata: { built_by: '   ' } };
  assert.equal(taskTrustSubject(task), null);
});

test('the approver is never the trust subject', () => {
  const task = {
    approved_by: 'Reviewer',
    actor: 'Reviewer',
    metadata: { approved_by: 'Reviewer', verify_passed: true },
  };
  assert.equal(taskTrustSubject(task), null);
});

test('missing, empty, or null input returns null', () => {
  assert.equal(taskTrustSubject(undefined), null);
  assert.equal(taskTrustSubject(null), null);
  assert.equal(taskTrustSubject({}), null);
  assert.equal(taskTrustSubject({ metadata: null, claimed_by: '' }), null);
});
}

// ---- test/verifier-quality--is-real-test-runner-proof.test.js ----
{
const { isRealTestRunnerProof } = require('../lib/verifier-quality');

test('isRealTestRunnerProof accepts a known runner paired with a pass word', () => {
  assert.strictEqual(isRealTestRunnerProof('node --test test/foo.test.js passed'), true);
  assert.strictEqual(isRealTestRunnerProof('[verified] `npm test` passed'), true);
  assert.strictEqual(isRealTestRunnerProof('npm run test:unit all green'), true);
  assert.strictEqual(isRealTestRunnerProof('pnpm test ok'), true);
  assert.strictEqual(isRealTestRunnerProof('yarn test pass'), true);
  assert.strictEqual(isRealTestRunnerProof('pytest -q 5 passed'), true);
  assert.strictEqual(isRealTestRunnerProof('go test ./... ok'), true);
  assert.strictEqual(isRealTestRunnerProof('cargo test finished with 0 failures'), true);
  assert.strictEqual(isRealTestRunnerProof('vitest run 0 failure'), true);
  assert.strictEqual(isRealTestRunnerProof('jest suite complete 12/12'), true);
});

test('isRealTestRunnerProof ignores case and collapses odd whitespace', () => {
  assert.strictEqual(isRealTestRunnerProof('NODE --TEST x.test.js PASSED'), true);
  assert.strictEqual(isRealTestRunnerProof('node   --test\n  test/foo.test.js\n\tpassed'), true);
  assert.strictEqual(isRealTestRunnerProof('  npm\ttest   green  '), true);
});

test('isRealTestRunnerProof rejects a runner with no pass signal', () => {
  assert.strictEqual(isRealTestRunnerProof('node --test test/foo.test.js'), false);
  assert.strictEqual(isRealTestRunnerProof('npm test'), false);
  assert.strictEqual(isRealTestRunnerProof('npm test failed'), false);
});

test('isRealTestRunnerProof rejects a pass word with no runner', () => {
  assert.strictEqual(isRealTestRunnerProof('all checks passed'), false);
  assert.strictEqual(isRealTestRunnerProof('looks green to me, 3/3 ok'), false);
  assert.strictEqual(isRealTestRunnerProof('test -f lib/foo.js && ok'), false);
});

test('isRealTestRunnerProof respects word boundaries on both halves', () => {
  // "ok" hides inside broken/token but is not a standalone word.
  assert.strictEqual(isRealTestRunnerProof('npm test broken'), false);
  assert.strictEqual(isRealTestRunnerProof('npm test token'), false);
  // runner names must not be prefixes of longer words.
  assert.strictEqual(isRealTestRunnerProof('npm testing passed'), false);
  assert.strictEqual(isRealTestRunnerProof('jestures passed'), false);
  assert.strictEqual(isRealTestRunnerProof('attest passed'), false);
});

test('isRealTestRunnerProof returns false for empty and non-string input', () => {
  assert.strictEqual(isRealTestRunnerProof(), false);
  assert.strictEqual(isRealTestRunnerProof(undefined), false);
  assert.strictEqual(isRealTestRunnerProof(null), false);
  assert.strictEqual(isRealTestRunnerProof(''), false);
  assert.strictEqual(isRealTestRunnerProof('   \n\t  '), false);
  assert.strictEqual(isRealTestRunnerProof(0), false);
  assert.strictEqual(isRealTestRunnerProof(12), false);
  assert.strictEqual(isRealTestRunnerProof({}), false);
  assert.strictEqual(isRealTestRunnerProof([]), false);
});
}

// ---- test/verifier-quality--quote-verifier-command.test.js ----
{
const { quoteVerifierCommand } = require('../lib/verifier-quality');

test('extracts a command from verified proof and prefers it over earlier quotes', () => {
  assert.strictEqual(
    quoteVerifierCommand('Ran [verified] `node --test test/example.test.js` passed.'),
    'node --test test/example.test.js'
  );
  assert.strictEqual(
    quoteVerifierCommand('Earlier `git diff --check`; [VERIFIED] ` custom-check   --all ` PASSED'),
    'custom-check --all'
  );
});

test('extracts a recognized backticked command and normalizes whitespace', () => {
  assert.strictEqual(
    quoteVerifierCommand('Proof:\n\t`  npm   test\n -- --runInBand  ` succeeded'),
    'npm test -- --runInBand'
  );
  assert.strictEqual(quoteVerifierCommand('Checked `git diff --check`.'), 'git diff --check');
});

test('returns null for empty proof or proof without an eligible quoted command', () => {
  for (const proof of [undefined, null, '', ' \n\t ', 'node --test passed', '`custom-check` passed', '`nodejs` passed']) {
    assert.strictEqual(quoteVerifierCommand(proof), null);
  }
});

test('only considers the first backticked command when no verified proof exists', () => {
  assert.strictEqual(quoteVerifierCommand('`custom-check` then `npm test`'), null);
  assert.strictEqual(quoteVerifierCommand('`npm test` then `git diff --check`'), 'npm test');
});
}

// ---- test/verify-worktree-rewrite--missing-on-main.test.js ----
{
// missingOnMain asks one question for the landing gate: does every file a
// proof check reads by relative path exist in the main checkout? It returns
// the first missing path (relative to the main checkout) or null. Each case
// builds a throwaway directory, so the answer never depends on this machine.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { missingOnMain } = require('../lib/verify-worktree-rewrite');

function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'missing-on-main-'));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function touch(root, rel) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
}

test('returns null when every file a check reads exists on main', () => {
  withRoot((root) => {
    touch(root, 'scripts/t.mjs');
    touch(root, 'test/a.test.js');
    const steps = [
      { argv: ['node', '--check', 'scripts/t.mjs'] },
      { argv: ['node', '--test', 'test/a.test.js'] },
    ];
    assert.strictEqual(missingOnMain(steps, root), null);
  });
});

test('returns the first missing file, relative to main, and stops there', () => {
  withRoot((root) => {
    touch(root, 'scripts/ok.js');
    const steps = [
      { argv: ['node', '--check', 'scripts/ok.js'] },
      { argv: ['node', 'scripts/gone.js'] },
      { argv: ['node', 'scripts/also-gone.js'] },
    ];
    assert.strictEqual(missingOnMain(steps, root), path.join('scripts', 'gone.js'));
  });
});

test('a missing step folder is reported before the file inside it', () => {
  withRoot((root) => {
    const steps = [{ cwd: 'packages/app', argv: ['node', '--check', 'index.js'] }];
    assert.strictEqual(missingOnMain(steps, root), path.join('packages', 'app'));
  });
});

test('a bare file name is looked up inside the step folder, not the root', () => {
  withRoot((root) => {
    touch(root, 'packages/app/index.js');
    const inside = [{ cwd: 'packages/app', argv: ['node', '--check', 'index.js'] }];
    assert.strictEqual(missingOnMain(inside, root), null);

    const outside = [{ cwd: 'packages', argv: ['node', '--check', 'index.js'] }];
    assert.strictEqual(missingOnMain(outside, root), path.join('packages', 'index.js'));
  });
});

test('an absolute path under main is checked and reported relative to main', () => {
  withRoot((root) => {
    const abs = path.join(root, 'scripts', 'gone.mjs');
    const steps = [{ argv: ['node', abs] }];
    assert.strictEqual(missingOnMain(steps, root), path.join('scripts', 'gone.mjs'));

    touch(root, 'scripts/gone.mjs');
    assert.strictEqual(missingOnMain(steps, root), null);
  });
});

test('nothing to check gives null: no steps, no argv, or no file-shaped argument', () => {
  withRoot((root) => {
    assert.strictEqual(missingOnMain([], root), null);
    assert.strictEqual(missingOnMain(undefined, root), null);
    assert.strictEqual(missingOnMain([{}], root), null);
    assert.strictEqual(missingOnMain([{ argv: ['npm', 'test'] }], root), null);
  });
});
}

// ---- test/verify-worktree-rewrite--step-referenced-paths.test.js ----
{
const { stepReferencedPaths } = require('../lib/verify-worktree-rewrite');

test('node --check reports the step folder and the checked file', () => {
  const paths = stepReferencedPaths({ argv: ['node', '--check', 'scripts/t.mjs'], cwd: 'packages/app' });
  assert.deepStrictEqual(paths, [
    { path: 'packages/app', kind: 'dir' },
    { path: 'scripts/t.mjs', kind: 'file' },
  ]);
});

test('node --test keeps real test files and skips flags and globs', () => {
  const paths = stepReferencedPaths({
    argv: ['node', '--test', '--test-reporter=spec', 'test/a.test.js', 'test/*.test.js', 'lib/b.mjs'],
  });
  assert.deepStrictEqual(paths, [
    { path: 'test/a.test.js', kind: 'file' },
    { path: 'lib/b.mjs', kind: 'file' },
  ]);
});

test('python runs the script file but not python -m modules', () => {
  assert.deepStrictEqual(stepReferencedPaths({ argv: ['python3', 'tools/check.py'] }), [
    { path: 'tools/check.py', kind: 'file' },
  ]);
  assert.deepStrictEqual(stepReferencedPaths({ argv: ['python3', '-m', 'pytest'] }), []);
});

test('test -f and test -s report the file they check', () => {
  assert.deepStrictEqual(stepReferencedPaths({ argv: ['test', '-f', 'dist/out.js'] }), [
    { path: 'dist/out.js', kind: 'file' },
  ]);
  assert.deepStrictEqual(stepReferencedPaths({ argv: ['test', '-s', 'out/report.txt'] }), [
    { path: 'out/report.txt', kind: 'file' },
  ]);
  assert.deepStrictEqual(stepReferencedPaths({ argv: ['test', '-d', 'dist'] }), []);
});

test('empty or malformed steps reference nothing', () => {
  assert.deepStrictEqual(stepReferencedPaths(undefined), []);
  assert.deepStrictEqual(stepReferencedPaths(null), []);
  assert.deepStrictEqual(stepReferencedPaths({}), []);
  assert.deepStrictEqual(stepReferencedPaths({ argv: 'node --check x.js' }), []);
  assert.deepStrictEqual(stepReferencedPaths({ argv: ['node', '--check', 'plainword'] }), []);
});

test('an empty cwd adds no folder entry', () => {
  assert.deepStrictEqual(stepReferencedPaths({ argv: ['node', '--check', 'a.js'], cwd: '' }), [
    { path: 'a.js', kind: 'file' },
  ]);
});
}

// ---- test/voice-card--render-voice-card-block.test.js ----
{
const { renderVoiceCardBlock } = require('../lib/voice-card');

test('wraps a voice card with the heading and exact comment markers', () => {
  assert.strictEqual(
    renderVoiceCardBlock('Start with the answer.'),
    '<!-- ATRIS_VOICE_CARD:START -->\n## Voice card\n\nStart with the answer.\n<!-- ATRIS_VOICE_CARD:END -->',
  );
});

test('preserves multiline Markdown and surrounding whitespace verbatim', () => {
  assert.strictEqual(
    renderVoiceCardBlock('  Speak plainly.\r\n\r\n- Keep `details`.\n  '),
    '<!-- ATRIS_VOICE_CARD:START -->\n## Voice card\n\n  Speak plainly.\r\n\r\n- Keep `details`.\n  \n<!-- ATRIS_VOICE_CARD:END -->',
  );
});

test('renders an explicitly empty card without substituting the default', () => {
  assert.strictEqual(
    renderVoiceCardBlock(''),
    '<!-- ATRIS_VOICE_CARD:START -->\n## Voice card\n\n\n<!-- ATRIS_VOICE_CARD:END -->',
  );
});
}

// ---- test/voice-gate--is-retired-filler-reason.test.js ----
{
const { isRetiredFillerReason } = require('../lib/voice-gate');

test('isRetiredFillerReason flags each retired canned reason as retired', () => {
  const retired = [
    'It makes the result understandable before a human accepts or rejects it.',
    'It proves the workflow works in the place people actually use it.',
    'It turns the mission into a concrete result a human can accept, reject, or run again.',
    'It turns the task title into a concrete result the human can approve.',
    'It gives the human a repeatable check before approval.',
    'It keeps real-world side effects behind a clear human decision.',
    'It keeps private data out of the fast human decision screen.',
    'It lets the operator see the next command without hunting.',
    'It stops old approvals from running after their context has gone stale.',
    'This makes the work easier to judge.',
  ];
  for (const reason of retired) {
    assert.strictEqual(isRetiredFillerReason(reason), true, reason);
  }
});

test('isRetiredFillerReason ignores surrounding and repeated whitespace before matching', () => {
  assert.strictEqual(isRetiredFillerReason('  This makes the work easier to judge.\n'), true);
  assert.strictEqual(
    isRetiredFillerReason('It gives the human\n  a repeatable   check before approval.'),
    true,
  );
});

test('isRetiredFillerReason keeps real, specific reasons and near misses', () => {
  const kept = [
    'It cuts the approval queue from nine items to two.',
    'It fixes the login redirect that sent people to a blank page.',
    // Missing the closing period means it is not the canned text.
    'This makes the work easier to judge',
    // Lowercase is not the canned text either; the match is exact.
    'this makes the work easier to judge.',
    // Extra words around the canned sentence mean it carries a real why.
    'This makes the work easier to judge. It also cuts review time.',
  ];
  for (const reason of kept) {
    assert.strictEqual(isRetiredFillerReason(reason), false, reason);
  }
});

test('isRetiredFillerReason treats empty and missing input as not retired', () => {
  assert.strictEqual(isRetiredFillerReason(''), false);
  assert.strictEqual(isRetiredFillerReason('   '), false);
  assert.strictEqual(isRetiredFillerReason(null), false);
  assert.strictEqual(isRetiredFillerReason(undefined), false);
});
}

// ---- test/voice-gate--landing-why-clause.test.js ----
{
const { landingWhyClause } = require('../lib/voice-gate');

test('landingWhyClause splits a landing sentence at its own why', () => {
  assert.deepStrictEqual(
    landingWhyClause('Replies now get a plain check, so operators keep deciding instead of waiting.'),
    {
      change: 'Replies now get a plain check.',
      why: 'operators keep deciding instead of waiting.',
    },
  );
  assert.deepStrictEqual(
    landingWhyClause('The reply check is built, so that people can trust the wording.'),
    {
      change: 'The reply check is built.',
      why: 'people can trust the wording.',
    },
  );
  assert.deepStrictEqual(
    landingWhyClause('The checks passed cleanly because the wording stayed plain.'),
    {
      change: 'The checks passed cleanly.',
      why: 'the wording stayed plain.',
    },
  );
  assert.deepStrictEqual(
    landingWhyClause('Landing text stays human, which means a person can follow it.'),
    {
      change: 'Landing text stays human.',
      why: 'a person can follow it.',
    },
  );
});

test('landingWhyClause rewrites a trailing participle and ignores a clause that is too short', () => {
  assert.deepStrictEqual(
    landingWhyClause('Replies stay short for people, keeping the decision easy.'),
    {
      change: 'Replies stay short for people.',
      why: 'it keeps the decision easy.',
    },
  );
  assert.deepStrictEqual(
    landingWhyClause('The saved reply stays short, KEEPING the decision easy.'),
    {
      change: 'The saved reply stays short.',
      why: 'it keeps the decision easy.',
    },
  );
  assert.deepStrictEqual(
    landingWhyClause('Replies now get a plain check,\nso   operators keep deciding instead of waiting.'),
    {
      change: 'Replies now get a plain check.',
      why: 'operators keep deciding instead of waiting.',
    },
  );
  assert.deepStrictEqual(
    landingWhyClause('Something long enough: so the reason is clearly stated.'),
    {
      change: 'Something long enough.',
      why: 'the reason is clearly stated.',
    },
  );
  assert.deepStrictEqual(
    landingWhyClause('abcdefghijkl, avoiding extra waiting.'),
    {
      change: 'abcdefghijkl.',
      why: 'it avoids extra waiting.',
    },
  );
  assert.equal(landingWhyClause('abcdefghijk, avoiding extra waiting.'), null);
  assert.equal(landingWhyClause('Ready now, so operators keep deciding today.'), null);
  assert.equal(landingWhyClause('Replies stay short for people keeping the decision easy.'), null);
  assert.equal(landingWhyClause('Replies stay short, keeping it.'), null);
});

test('landingWhyClause returns nothing when the sentence is empty or has no why', () => {
  assert.equal(landingWhyClause(''), null);
  assert.equal(landingWhyClause('   '), null);
  assert.equal(landingWhyClause(null), null);
  assert.equal(landingWhyClause(undefined), null);
  assert.equal(landingWhyClause('The reply check is built and ready for people.'), null);
});
}

// ---- test/wiki--build-lint-prompt.test.js ----
{
const { buildLintPrompt } = require('../lib/wiki');

const PUBLIC_ROOT = 'atris/wiki';
const PRIVATE_ROOT = '.atris/presidio';

function expectedPrompt(wikiRoot) {
  return `Atris wiki lint pass

Read ${wikiRoot}/index.md, crawl the referenced pages, and inspect the local wiki.

Checks:
1. Every page referenced by index.md exists
2. Cross-references resolve
3. Orphan pages are listed
4. Contradictions are called out plainly
5. Gaps worth ingesting next are listed concretely
6. ${wikiRoot}/STATUS.md is rewritten in plain English
7. ${wikiRoot}/log.md gets a LINT entry under today's date

Output:
- Clear summary for a non-technical reader
- Specific next ingest suggestions
- No hedging if the wiki is stale or messy`;
}

test('buildLintPrompt writes the public lint pass', () => {
  const prompt = buildLintPrompt();
  const named = buildLintPrompt('public');

  assert.strictEqual(prompt, expectedPrompt(PUBLIC_ROOT));
  assert.strictEqual(named, prompt);
  assert.strictEqual(prompt.includes(`${PUBLIC_ROOT}/index.md`), true);
  assert.strictEqual(prompt.includes(`${PUBLIC_ROOT}/STATUS.md`), true);
  assert.strictEqual(prompt.includes(`${PUBLIC_ROOT}/log.md`), true);
  assert.strictEqual(prompt.includes(PRIVATE_ROOT), false);
  assert.strictEqual(/\d{4}-\d{2}-\d{2}/.test(prompt), false);
});

test('buildLintPrompt points a private pass at the private wiki', () => {
  const prompt = buildLintPrompt('private');

  assert.strictEqual(prompt, expectedPrompt(PRIVATE_ROOT));
  assert.strictEqual(prompt.includes(`${PRIVATE_ROOT}/index.md`), true);
  assert.strictEqual(prompt.includes(`${PRIVATE_ROOT}/STATUS.md`), true);
  assert.strictEqual(prompt.includes(`${PRIVATE_ROOT}/log.md`), true);
  assert.strictEqual(prompt.includes(PUBLIC_ROOT), false);
  assert.strictEqual(/\d{4}-\d{2}-\d{2}/.test(prompt), false);
});

test('buildLintPrompt treats empty and unknown modes as a public pass', () => {
  const publicPrompt = expectedPrompt(PUBLIC_ROOT);
  const cases = [
    undefined,
    null,
    '',
    ' ',
    'PUBLIC',
    'Private',
    'cloud',
    'private ',
    0,
    false,
  ];

  for (const mode of cases) {
    let prompt;
    assert.doesNotThrow(() => {
      prompt = buildLintPrompt(mode);
    }, `mode ${JSON.stringify(mode)} should not throw`);
    assert.strictEqual(prompt, publicPrompt, `mode ${JSON.stringify(mode)}`);
    assert.strictEqual(prompt.includes(PRIVATE_ROOT), false, `mode ${JSON.stringify(mode)}`);
  }
});
}

// ---- test/wiki--build-query-prompt.test.js ----
{
const { buildQueryPrompt } = require('../lib/wiki');

test('public mode names the question and points at the public wiki root', () => {
  const prompt = buildQueryPrompt('Who owns billing?');
  assert.strictEqual(
    prompt,
    [
      'Atris wiki query: Who owns billing?',
      '',
      'Read atris/wiki/index.md first, then the most relevant pages.',
      'Answer from the wiki with direct references to page paths under atris/wiki/.',
      'If the answer reveals a reusable insight, offer to save it as a brief page.',
    ].join('\n'),
  );
  assert.ok(!prompt.includes('.atris/presidio'));
});

test('explicit public mode matches the default', () => {
  assert.strictEqual(buildQueryPrompt('same?', 'public'), buildQueryPrompt('same?'));
});

test('private mode swaps every wiki path to the private root', () => {
  const prompt = buildQueryPrompt('What did we promise the lender?', 'private');
  assert.ok(prompt.startsWith('Atris wiki query: What did we promise the lender?\n'));
  assert.ok(prompt.includes('Read .atris/presidio/index.md first'));
  assert.ok(prompt.includes('page paths under .atris/presidio/.'));
  assert.ok(!prompt.includes('atris/wiki'));
});

test('an unknown mode falls back to the public root', () => {
  assert.strictEqual(buildQueryPrompt('q', 'bogus'), buildQueryPrompt('q', 'public'));
  assert.strictEqual(buildQueryPrompt('q', null), buildQueryPrompt('q', 'public'));
});

test('an empty question still produces a full prompt with a bare header', () => {
  const lines = buildQueryPrompt('').split('\n');
  assert.strictEqual(lines[0], 'Atris wiki query: ');
  assert.strictEqual(lines[1], '');
  assert.strictEqual(lines.length, 5);
});

test('question text passes through untouched, including newlines and template syntax', () => {
  const question = 'line one\nline two with `ticks` and ${not_expanded} and $1';
  const prompt = buildQueryPrompt(question);
  assert.ok(prompt.startsWith(`Atris wiki query: ${question}\n\nRead atris/wiki/index.md first`));
});

test('a missing question is stringified rather than throwing', () => {
  assert.strictEqual(buildQueryPrompt().split('\n')[0], 'Atris wiki query: undefined');
});

test('the same input gives the same output on repeated calls', () => {
  assert.strictEqual(buildQueryPrompt('stable?', 'private'), buildQueryPrompt('stable?', 'private'));
});
}

// ---- test/wish--improve-wishes.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { improveWishes } = require('../commands/wish');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-improve-direct-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  return {
    root,
    events: path.join(state, 'wishes.jsonl'),
    cursor: path.join(state, 'wish-improve.cursor.json'),
    lessons: path.join(root, '.claude', 'skills', 'wish', 'LESSONS.md'),
  };
}

function writeEvents(file, events) {
  fs.writeFileSync(file, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
}

test('improveWishes ingests reviews in date order and does not ingest them twice', (t) => {
  const f = fixture(t);
  writeEvents(f.events, [
    { kind: 'review', ts: '2024-03-02T12:00:00Z', wish_id: 'second', review_score: -1, review_text: '  Be clearer.  ', reviewed_by: 'sam' },
    { kind: 'capture', ts: '2024-03-03T12:00:00Z', id: 'ignored', text: 'not a review' },
    { kind: 'review', ts: '2024-03-01T12:00:00Z', wish_id: 'first', review_score: 1, review_text: 'Keep this.', reviewed_by: 'lee' },
  ]);

  assert.strictEqual(improveWishes(f.root, { quiet: true }), 0);
  const content = fs.readFileSync(f.lessons, 'utf8');
  assert.ok(content.startsWith('# Wish lessons\n'));
  assert.ok(content.includes('## Review inbox (raw, distill me)\n'));
  assert.deepStrictEqual(content.split('\n').filter((line) => line.startsWith('- ')), [
    '- 2024-03-01T12:00:00Z | first | score 1 | Keep this. (by lee)',
    '- 2024-03-02T12:00:00Z | second | score -1 | Be clearer. (by sam)',
  ]);
  assert.strictEqual(JSON.parse(fs.readFileSync(f.cursor, 'utf8')).last_ts, '2024-03-02T12:00:00Z');
  const cursor = fs.readFileSync(f.cursor, 'utf8');
  assert.strictEqual(improveWishes(f.root, { quiet: true }), 0);
  assert.strictEqual(fs.readFileSync(f.lessons, 'utf8'), content);
  assert.strictEqual(fs.readFileSync(f.cursor, 'utf8'), cursor);
});

test('improveWishes respects the cursor and supplies defaults for missing review fields', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.cursor, JSON.stringify({ last_ts: '2024-03-01T12:00:00Z' }));
  fs.mkdirSync(path.dirname(f.lessons), { recursive: true });
  fs.writeFileSync(f.lessons, '# Existing notes\n\n## Lessons\n- Keep answers short.\n');
  writeEvents(f.events, [
    { kind: 'review', ts: '2024-02-29T12:00:00Z', review_text: 'too old' },
    { kind: 'review', ts: '2024-03-01T12:00:00Z', review_text: 'already ingested' },
    { kind: 'review', review_text: 'no timestamp' },
    { kind: 'review', ts: '2024-03-02T12:00:00Z' },
  ]);

  assert.strictEqual(improveWishes(f.root, { quiet: true }), 0);
  assert.strictEqual(fs.readFileSync(f.lessons, 'utf8'),
    '# Existing notes\n\n## Lessons\n- Keep answers short.\n\n## Review inbox (raw, distill me)\n' +
    '- 2024-03-02T12:00:00Z | unknown-wish | score none |  (by unknown)\n');
  assert.strictEqual(JSON.parse(fs.readFileSync(f.cursor, 'utf8')).last_ts, '2024-03-02T12:00:00Z');
});

test('improveWishes leaves empty or malformed event input without generated files', (t) => {
  const f = fixture(t);
  assert.strictEqual(improveWishes(f.root, { quiet: true }), 0);
  assert.strictEqual(fs.existsSync(f.lessons), false);
  assert.strictEqual(fs.existsSync(f.cursor), false);

  fs.writeFileSync(f.events, '\nnot json\nnull\n');
  fs.writeFileSync(f.cursor, 'invalid cursor json');
  assert.strictEqual(improveWishes(f.root, { quiet: true }), 0);
  assert.strictEqual(fs.existsSync(f.lessons), false);
  assert.strictEqual(fs.readFileSync(f.cursor, 'utf8'), 'invalid cursor json');
});
}

// ---- test/wish--read-wish-events.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readWishEvents } = require('../commands/wish');

function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-wish-events-'));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function writeEvents(root, lines) {
  const stateDir = path.join(root, '.atris', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'wishes.jsonl'), lines, 'utf8');
}

test('readWishEvents returns every parsed event in file order', () => {
  withRoot((root) => {
    const events = [
      { id: 'wish-1', n: 1, ts: '2026-01-02T03:04:05.000Z', text: 'ship the thing', status: 'open' },
      { id: 'wish-1', n: 1, ts: '2026-01-02T04:00:00.000Z', kind: 'close', status: 'closed', closed_by: 'operator' },
      { kind: 'review', wish_id: 'wish-1', ts: '2026-01-03T00:00:00.000Z', review_text: 'worked', review_score: 1 },
    ];
    writeEvents(root, events.map((event) => JSON.stringify(event)).join('\n') + '\n');

    const result = readWishEvents(root);
    assert.deepEqual(result, events);
    assert.equal(result[1].kind, 'close');
    assert.equal(result[2].wish_id, 'wish-1');
  });
});

test('readWishEvents skips malformed and blank lines, keeps CRLF rows', () => {
  withRoot((root) => {
    const good = { id: 'wish-9', ts: '2026-02-01T00:00:00.000Z', text: 'keep me' };
    const other = { kind: 'steer', wish_id: 'wish-9', ts: '2026-02-01T01:00:00.000Z', note: 'left' };
    writeEvents(root, [
      JSON.stringify(good),
      '',
      '   ',
      '{not json',
      JSON.stringify(other) + '\r',
      'null',
      '[1,2,3]',
      '"a string"',
    ].join('\n'));

    const result = readWishEvents(root);
    assert.deepEqual(result, [good, other, [1, 2, 3], 'a string']);
  });
});

test('readWishEvents returns empty array when the state file does not exist', () => {
  withRoot((root) => {
    assert.deepEqual(readWishEvents(root), []);

    fs.mkdirSync(path.join(root, '.atris', 'state'), { recursive: true });
    assert.deepEqual(readWishEvents(root), []);
  });
});
}

// ---- test/wish-audit--quote-text.test.js ----
{
const { quoteText } = require('../lib/wish-audit');

test('quoteText wraps ordinary text and preserves whitespace and unicode', () => {
  assert.strictEqual(quoteText('node --test'), '"node --test"');
  assert.strictEqual(quoteText('  café ☕  '), '"  café ☕  "');
});

test('quoteText escapes quotes, backslashes, and control characters', () => {
  assert.strictEqual(quoteText('say "hello"'), '"say \\"hello\\""');
  assert.strictEqual(quoteText('a\\b\nc\td\r\u0000'), '"a\\\\b\\nc\\td\\r\\u0000"');
});

test('quoteText returns quoted empty text for missing and falsy inputs', () => {
  assert.strictEqual(quoteText(), '""');
  for (const value of ['', undefined, null, false, 0, NaN]) {
    assert.strictEqual(quoteText(value), '""');
  }
});

test('quoteText converts truthy values to text before quoting', () => {
  assert.strictEqual(quoteText(42), '"42"');
  assert.strictEqual(quoteText(true), '"true"');
  assert.strictEqual(quoteText({ toString: () => 'custom "text"' }), '"custom \\"text\\""');
});

test('quoteText propagates an error from string conversion', () => {
  const error = new Error('cannot convert to text');
  const value = { toString() { throw error; } };
  assert.throws(() => quoteText(value), (actual) => actual === error);
});
}

// ---- test/wish-audit--wish-body-text.test.js ----
{
// wishBodyText is the wish prose with the Check: lines taken out. It is pure:
// no files, no env, no clock, so nothing here needs a temp dir.

const { wishBodyText } = require('../lib/wish-audit');

test('drops every Check: line and keeps the prose in order', () => {
  const text = [
    'Add a retry to the uploader.',
    'Check: npm test -- uploader',
    'It should back off twice before it gives up.',
    '   check: node scripts/upload-smoke.js',
    'Keep the old error message.',
  ].join('\n');

  assert.equal(
    wishBodyText(text),
    'Add a retry to the uploader.\nIt should back off twice before it gives up.\nKeep the old error message.',
  );
});

test('keeps lines that only look like a check, with no colon right after Check', () => {
  const text = [
    'Checkout the release branch: then run it.',
    'Check the logs before you start.',
    'Please Check: this stays because the Check: is not at the start.',
  ].join('\n');

  assert.equal(wishBodyText(text), text);
});

test('handles CRLF line endings and keeps blank lines inside the body', () => {
  const text = '\r\n  Build the export.\r\nCheck: node --test\r\n\r\nWrite the receipt.\r\n';

  assert.equal(wishBodyText(text), 'Build the export.\n\nWrite the receipt.');
});

test('an empty, missing, or check-only wish has no body text', () => {
  assert.equal(wishBodyText(''), '');
  assert.equal(wishBodyText(undefined), '');
  assert.equal(wishBodyText(null), '');
  assert.equal(wishBodyText('Check: npm test\nCHECK: node --version'), '');
});
}

// ---- test/wish-store--append-json-line.test.js ----
{
const fs = require('fs');
const os = require('os');
const path = require('path');

const { appendJsonLine } = require('../lib/wish-store');

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wish-store-append-'));
}

test('appendJsonLine creates missing parent dirs, writes one JSON line, and returns the file path', () => {
  const root = makeTmp();
  try {
    const file = path.join(root, 'nested', 'state', 'wishes.jsonl');
    const record = { kind: 'steer', wish_id: 'wish-2026-10-23-a', note: 'keep it small' };

    const returned = appendJsonLine(file, record);

    assert.equal(returned, file);
    assert.equal(fs.readFileSync(file, 'utf8'), `${JSON.stringify(record)}\n`);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8').trim()), record);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('appendJsonLine appends in order and keeps earlier lines intact', () => {
  const root = makeTmp();
  try {
    const file = path.join(root, 'wishes.jsonl');
    const first = { id: 'wish-1', text: 'first' };
    const second = {};

    appendJsonLine(file, first);
    appendJsonLine(file, second);

    const lines = fs.readFileSync(file, 'utf8').split('\n');
    assert.deepEqual(lines, [JSON.stringify(first), '{}', '']);
    assert.deepEqual(JSON.parse(lines[0]), first);
    assert.deepEqual(JSON.parse(lines[1]), second);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('appendJsonLine escapes embedded newlines so a record stays on one physical line', () => {
  const root = makeTmp();
  try {
    const file = path.join(root, 'wishes.jsonl');
    const record = { text: 'line one\nline two', emoji: 'ok' };

    appendJsonLine(file, record);

    const raw = fs.readFileSync(file, 'utf8');
    assert.equal(raw.split('\n').length, 2);
    assert.equal(raw, `${JSON.stringify(record)}\n`);
    assert.deepEqual(JSON.parse(raw.trimEnd()), record);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('appendJsonLine throws on a circular record and writes nothing to the file', () => {
  const root = makeTmp();
  try {
    const file = path.join(root, 'wishes.jsonl');
    const record = { id: 'wish-loop' };
    record.self = record;

    assert.throws(() => appendJsonLine(file, record), TypeError);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/wish-store--event-answers.test.js ----
{
// eventAnswers pulls every typed answer off one wish event. Callers (next-moves,
// wish-delegate) only check the length, so the shape of each answer and the
// order they come back in are what this file pins down.

const { eventAnswers } = require('../lib/wish-store');

test('collects answer, answer_text, grant_answer, then the answers array, in that order', () => {
  const event = {
    id: 'wish-2026-10-23-example-abcd1234',
    answer: 'ship it',
    answer_text: 'yes, after review',
    grant_answer: 'granted for the pilot',
    answers: ['first list item', 'second list item'],
  };
  assert.deepEqual(eventAnswers(event), [
    'ship it',
    'yes, after review',
    'granted for the pilot',
    'first list item',
    'second list item',
  ]);
});

test('drops blank and whitespace-only answers, keeps real text untrimmed, and stringifies non-strings', () => {
  const event = {
    answer: '   ',
    answer_text: '',
    grant_answer: '  keep my spacing  ',
    answers: ['', '\t', 42, 'real'],
  };
  assert.deepEqual(eventAnswers(event), ['  keep my spacing  ', '42', 'real']);
});

test('returns an empty list for a missing, null, or bare event and ignores a non-array answers field', () => {
  assert.deepEqual(eventAnswers(undefined), []);
  assert.deepEqual(eventAnswers(null), []);
  assert.deepEqual(eventAnswers({}), []);
  assert.deepEqual(eventAnswers({ answers: 'not an array' }), []);
});
}

// ---- test/wish-store--latest-wish-event-map.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { latestWishEventMap } = require('../lib/wish-store');

function fixture(t, contents) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-event-map-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (contents !== undefined) {
    const directory = path.join(root, '.atris', 'state');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'wishes.jsonl'), contents, 'utf8');
  }
  return root;
}

test('latestWishEventMap keeps the last stored event per id without merging or sorting by timestamp', (t) => {
  const first = { id: 'wish-a', ts: '2025-05-03T12:00:00Z', text: 'original', answer: 'old' };
  const other = { id: 'wish-b', ts: '2025-05-02T12:00:00Z', text: 'another wish' };
  const last = { id: 'wish-a', ts: '2025-05-01T12:00:00Z', status: 'granted' };
  const root = fixture(t, [first, other, last].map(JSON.stringify).join('\n'));

  const result = latestWishEventMap(root);

  assert.ok(result instanceof Map);
  assert.strictEqual(result.size, 2);
  assert.deepStrictEqual(result.get('wish-a'), last);
  assert.deepStrictEqual(result.get('wish-b'), other);
  assert.strictEqual(Object.hasOwn(result.get('wish-a'), 'answer'), false);
});

test('latestWishEventMap skips malformed lines and events without a truthy id', (t) => {
  const event = { id: 'wish-a', text: 'keep this' };
  const root = fixture(t, [
    '',
    '  ',
    '{broken json',
    'null',
    'false',
    '{}',
    JSON.stringify({ id: '' }),
    JSON.stringify({ id: 0 }),
    JSON.stringify({ kind: 'review', wish_id: 'wish-a', review_text: 'separate review' }),
    `  ${JSON.stringify(event)}  `,
    JSON.stringify({ kind: 'steer', wish_id: 'wish-a', note: 'separate steer' }),
    '',
  ].join('\r\n'));

  assert.deepStrictEqual(latestWishEventMap(root), new Map([['wish-a', event]]));
});

test('latestWishEventMap returns an empty Map for missing or empty event files', (t) => {
  const missingRoot = fixture(t);
  const emptyRoot = fixture(t, '');

  assert.deepStrictEqual(latestWishEventMap(missingRoot), new Map());
  assert.deepStrictEqual(latestWishEventMap(emptyRoot), new Map());
});
}

// ---- test/wish-store--next-wish-number.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { nextWishNumber } = require('../lib/wish-store');

function fixture(t, contents) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-number-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (contents !== undefined) {
    const file = path.join(root, '.atris', 'state', 'wishes.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, 'utf8');
  }
  return root;
}

test('nextWishNumber returns one above the highest assigned number, regardless of order or gaps', (t) => {
  const root = fixture(t, [
    { id: 'wish-a', n: 2 },
    { id: 'wish-b', n: 9 },
    { id: 'wish-c', n: 4 },
  ].map(JSON.stringify).join('\n'));

  assert.strictEqual(nextWishNumber(root), 10);
});

test('nextWishNumber ignores later numbers for the same wish and invalid numbers', (t) => {
  const root = fixture(t, [
    { id: 'wish-a', n: 3 },
    { id: 'wish-a', n: 100 },
    { id: 'wish-b', n: '7' },
    { id: 'wish-zero', n: 0 },
    { id: 'wish-negative', n: -20 },
    { id: 'wish-fraction', n: 99.5 },
    { id: 'wish-invalid', n: 'unknown' },
    { id: 'wish-legacy' },
  ].map(JSON.stringify).join('\n'));

  assert.strictEqual(nextWishNumber(root), 8);
});

test('nextWishNumber starts at one for a missing or empty wish log', (t) => {
  assert.strictEqual(nextWishNumber(fixture(t)), 1);
  assert.strictEqual(nextWishNumber(fixture(t, '')), 1);
  assert.strictEqual(nextWishNumber(fixture(t, ' \n\r\n')), 1);
});

test('nextWishNumber skips malformed JSON lines while retaining valid records', (t) => {
  const root = fixture(t, 'not json\r\nnull\r\n{"id":"wish-a","n":5}\r\n{"n":\r\n');

  assert.strictEqual(nextWishNumber(root), 6);
  assert.strictEqual(nextWishNumber(fixture(t, 'not json\nnull\n')), 1);
});
}

// ---- test/wish-store--read-json-lines.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJsonLines } = require('../lib/wish-store');

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-wish-store-read-json-lines-'));
}

function writeFile(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

test('readJsonLines parses each non-empty line in file order', () => {
  const dir = makeDir();
  try {
    const file = writeFile(
      dir,
      'wishes.jsonl',
      '{"kind":"create","id":"a"}\n\n   \n{"kind":"steer","wish_id":"a"}\r\n  {"kind":"close","id":"a"}  \n'
    );

    assert.deepStrictEqual(readJsonLines(file), [
      { kind: 'create', id: 'a' },
      { kind: 'steer', wish_id: 'a' },
      { kind: 'close', id: 'a' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readJsonLines skips lines that are not valid JSON and keeps the rest', () => {
  const dir = makeDir();
  try {
    const file = writeFile(
      dir,
      'wishes.jsonl',
      '{"n":1}\nnot json at all\n{"n":2\n{"n":3}\n'
    );

    assert.deepStrictEqual(readJsonLines(file), [{ n: 1 }, { n: 3 }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readJsonLines returns an empty array when the file is missing or holds only blank lines', () => {
  const dir = makeDir();
  try {
    assert.deepStrictEqual(readJsonLines(path.join(dir, 'missing.jsonl')), []);

    const blank = writeFile(dir, 'blank.jsonl', '\n   \r\n\n');
    assert.deepStrictEqual(readJsonLines(blank), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
}

// ---- test/wish-store--today-name.test.js ----
{
const { todayName } = require('../lib/wish-store');

// Local calendar constructors keep these expectations independent of time zone.
test('todayName formats a supplied local date and ignores its time', () => {
  assert.strictEqual(todayName(new Date(2025, 10, 23, 18, 45, 12)), '2025-11-23');
  assert.strictEqual(todayName(new Date(2025, 0, 2, 0, 0, 0)), '2025-01-02');
});

test('todayName handles leap day and both ends of a calendar year', () => {
  assert.strictEqual(todayName(new Date(2024, 1, 29)), '2024-02-29');
  assert.strictEqual(todayName(new Date(2024, 11, 31)), '2024-12-31');
  assert.strictEqual(todayName(new Date(2025, 0, 1)), '2025-01-01');
});

test('todayName exposes invalid dates and rejects non-date inputs', () => {
  assert.strictEqual(todayName(new Date(NaN)), 'NaN-NaN-NaN');
  assert.throws(() => todayName(null), TypeError);
  assert.throws(() => todayName(''), TypeError);
});
}

// ---- test/zen--read-team-state.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readTeamState } = require('../lib/zen');

const defaults = [
  'atris/', '.atris/', '.claude/', '.codex/', '.cursor/',
  'CLAUDE.md', 'AGENTS.md', 'GEMINI.md',
  '*.db', '*.db-wal', '*.db-shm', '*.sqlite', '*.sqlite3', '*.duckdb',
  '*.jsonl', '*.ndjson',
];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-read-team-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.atris'));
  return {
    root,
    write(text) {
      fs.writeFileSync(path.join(root, '.atris', 'zen.json'), text);
    },
  };
}

test('readTeamState appends configured paths and patterns to the defaults', (t) => {
  const { root, write } = fixture(t);
  write(JSON.stringify({ team_state: ['notes/', 'custom.md', '*.cache'] }));
  assert.deepStrictEqual(readTeamState(root), [...defaults, 'notes/', 'custom.md', '*.cache']);
});

test('readTeamState trims strings, ignores invalid entries, and preserves order and duplicates', (t) => {
  const { root, write } = fixture(t);
  write(JSON.stringify({
    team_state: ['  notes/\t', '', ' \n\t', null, 42, false, {}, ['nested/'], 'notes/', ' atris/ '],
  }));
  assert.deepStrictEqual(readTeamState(root), [...defaults, 'notes/', 'notes/', 'atris/']);
});

test('readTeamState returns defaults for absent, empty, or invalid configuration', (t) => {
  const { root, write } = fixture(t);
  assert.deepStrictEqual(readTeamState(root), defaults);
  for (const text of [
    '', '{bad json', 'null', '{}',
    JSON.stringify({ team_state: [] }),
    JSON.stringify({ team_state: 'notes/' }),
    JSON.stringify({ team_state: { path: 'notes/' } }),
    JSON.stringify({ team_state: null }),
  ]) {
    write(text);
    assert.deepStrictEqual(readTeamState(root), defaults, `configuration: ${text}`);
  }
});

test('readTeamState returns independent arrays without leaking custom paths between roots', (t) => {
  const first = fixture(t);
  const second = fixture(t);
  first.write(JSON.stringify({ team_state: ['private-notes/'] }));
  const result = readTeamState(first.root);
  result[0] = 'changed/';
  result.push('injected/');
  assert.deepStrictEqual(readTeamState(first.root), [...defaults, 'private-notes/']);
  assert.deepStrictEqual(readTeamState(second.root), defaults);
});
}

// ---- test/engine-registry--roster-worker-walk.test.js ----
{
const { rosterWorkerWalk } = require('../lib/engine-registry');

const NOW = '2026-04-15T12:00:00.000Z';
const ready = (id, roles = ['executor']) => ({ id, roles, health: { status: 'ready' } });
const worker = (engine, extra = {}) => ({ engine, never_expires: true, ...extra });

test('walk preserves worker order and pins settings without changing the registry', () => {
  const codex = ready('codex');
  const claude = ready('claude');
  const registry = { engines: [claude, codex] };
  const before = JSON.parse(JSON.stringify(registry));
  const workers = [worker('codex', {
    model: 'gpt-6.1', effort: 'high', max_seconds: '120', prep: 'read the brief',
  }), worker('claude')];

  const walk = rosterWorkerWalk({ workers }, 'executor', registry, NOW);

  assert.deepStrictEqual(walk.map((step) => step.skip), ['', '']);
  assert.strictEqual(walk[0].worker, workers[0]);
  assert.strictEqual(walk[0].raw, codex);
  assert.deepStrictEqual(walk[0].engine, {
    ...codex, roster_model: 'gpt-6.1', roster_effort: 'high',
    roster_max_seconds: 120, roster_prep: 'read the brief',
  });
  assert.notStrictEqual(walk[0].engine, codex);
  assert.strictEqual(walk[1].engine, claude);
  assert.deepStrictEqual(registry, before);
});

test('walk reports bad lines, expired picks, invalid models, and unavailable workers', () => {
  const workers = [
    worker('claude', { error: 'invalid line', until: '2026-04-01' }),
    { engine: 'claude', until: '2026-04-01' },
    worker('claude', { model: 'not-a-claude-model' }),
    worker('codex'),
    worker('unknown-engine'),
  ];
  const registry = { engines: [ready('claude'), {
    ...ready('codex'), health: { status: 'credit_out' },
  }] };

  const walk = rosterWorkerWalk({ workers }, 'executor', registry, NOW);

  assert.deepStrictEqual(walk, workers.map((entry, index) => ({
    worker: entry,
    skip: ['bad line', 'expired', 'bad model', 'not ready', 'not ready'][index],
    engine: null, raw: null,
  })));
});

test('cooling ends exactly at the supplied instant and anyEngine bypasses only the role check', () => {
  const cooling = {
    ...ready('codex'),
    health: { status: 'cooling', cooling_until: NOW, cooling_reason: 'stalled' },
  };
  const registry = { engines: [cooling, ready('opencode')] };
  const pick = { workers: [worker('codex'), worker('opencode')] };
  const before = rosterWorkerWalk(pick, 'navigator', registry, '2026-04-15T11:59:59.000Z', { anyEngine: true });
  assert.strictEqual(before[0].skip, 'cooling');
  assert.strictEqual(before[0].engine, null);
  assert.strictEqual(before[0].raw, null);
  // The display clock is local, so assert its stable data rather than its text.
  assert.strictEqual(before[0].cooling.until, NOW);
  assert.strictEqual(before[0].cooling.reason, 'stalled');
  assert.strictEqual(before[1].skip, '');

  const restricted = rosterWorkerWalk(pick, 'navigator', registry, NOW);
  assert.deepStrictEqual(restricted.map((step) => step.skip), ['not ready', 'not ready']);
  const unrestricted = rosterWorkerWalk(pick, 'navigator', registry, NOW, { anyEngine: true });
  assert.deepStrictEqual(unrestricted.map((step) => step.skip), ['', '']);
  assert.strictEqual(unrestricted[0].engine, cooling);
});

test('legacy backup survives an expired lead and ignores an invalid backup model', () => {
  const claude = ready('claude');
  const pick = {
    engine: 'codex', model: 'lead-model', effort: 'high', prep: 'lead preparation',
    until: '2026-04-01', max_seconds: '60', backup: 'claude',
    backup_model: 'not-a-claude-model', backup_effort: 'low',
  };
  const walk = rosterWorkerWalk(pick, 'executor', { engines: [ready('codex'), claude] }, NOW);
  assert.strictEqual(walk[0].skip, 'expired');
  assert.strictEqual(walk[1].skip, '');
  assert.strictEqual(walk[1].worker.backup, true);
  assert.deepStrictEqual(walk[1].engine, {
    ...claude, roster_effort: 'low', roster_max_seconds: 60,
  });
  assert.strictEqual(walk[1].raw, claude);
});

test('missing picks and explicitly empty worker lists produce empty walks', () => {
  const registry = { engines: [] };
  assert.deepStrictEqual(rosterWorkerWalk(null, 'executor', registry, NOW), []);
  assert.deepStrictEqual(rosterWorkerWalk({ workers: [] }, 'executor', registry, NOW), []);
});
}

// ---- test/loop-doctor--mission-lock-records.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { missionLockRecords } = require('../lib/loop-doctor');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mission-lock-records-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function stateDir(root) {
  const dir = path.join(root, '.atris', 'state');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeLock(dir, name, contents) {
  fs.writeFileSync(path.join(dir, name), contents, 'utf8');
}

test('classifies live and dead mission locks and sorts them by file name', (t) => {
  const root = tempRoot(t);
  const dir = stateDir(root);
  const seen = [];
  writeLock(dir, 'mission-zeta.lock', JSON.stringify({ pid: 9001, owner: 'runner' }));
  writeLock(dir, 'Mission-Beta.LOCK', JSON.stringify({ pid: 7 }));
  writeLock(dir, 'mission-alpha.lock', JSON.stringify({ pid: 42 }));
  writeLock(dir, 'notes.txt', 'not a lock');
  writeLock(dir, 'mission.lock', JSON.stringify({ pid: 99 }));
  writeLock(dir, 'lock-mission-extra.lock', JSON.stringify({ pid: 3 }));

  const records = missionLockRecords(root, (pid) => {
    seen.push(pid);
    return pid === 7 || pid === 9001;
  });

  assert.deepStrictEqual(seen, [7, 42, 9001]);
  assert.deepStrictEqual(records, [
    { lock: 'Mission-Beta.LOCK', reason: 'live-pid', pid: 7, stale: false },
    { lock: 'mission-alpha.lock', reason: 'dead-pid', pid: 42, stale: true },
    { lock: 'mission-zeta.lock', reason: 'live-pid', pid: 9001, stale: false },
  ]);
});

test('marks a bad lock stale and still reads a numeric string pid', (t) => {
  const root = tempRoot(t);
  const dir = stateDir(root);
  const seen = [];
  writeLock(dir, 'mission-text.lock', '{not json');
  writeLock(dir, 'mission-blank.lock', '');
  writeLock(dir, 'mission-zero.lock', JSON.stringify({ pid: 0 }));
  writeLock(dir, 'mission-neg.lock', JSON.stringify({ pid: -3 }));
  writeLock(dir, 'mission-frac.lock', JSON.stringify({ pid: 1.5 }));
  writeLock(dir, 'mission-nan.lock', JSON.stringify({ pid: 'nope' }));
  writeLock(dir, 'mission-gone.lock', JSON.stringify({ holder: 'runner' }));
  writeLock(dir, 'mission-str.lock', JSON.stringify({ pid: '15' }));
  writeLock(dir, 'readme.txt', 'ignore');
  fs.mkdirSync(path.join(dir, 'mission-dir.lock'));

  const records = missionLockRecords(root, (pid) => {
    seen.push(pid);
    return false;
  });

  assert.deepStrictEqual(seen, [15]);
  assert.deepStrictEqual(records, [
    { lock: 'mission-blank.lock', reason: 'unparseable', pid: null, stale: true },
    { lock: 'mission-dir.lock', reason: 'unparseable', pid: null, stale: true },
    { lock: 'mission-frac.lock', reason: 'unparseable', pid: null, stale: true },
    { lock: 'mission-gone.lock', reason: 'unparseable', pid: null, stale: true },
    { lock: 'mission-nan.lock', reason: 'unparseable', pid: null, stale: true },
    { lock: 'mission-neg.lock', reason: 'unparseable', pid: null, stale: true },
    { lock: 'mission-str.lock', reason: 'dead-pid', pid: 15, stale: true },
    { lock: 'mission-text.lock', reason: 'unparseable', pid: null, stale: true },
    { lock: 'mission-zero.lock', reason: 'unparseable', pid: null, stale: true },
  ]);
});

test('returns an empty list when the state folder is missing, empty, or not a folder', (t) => {
  const missing = tempRoot(t);
  assert.deepStrictEqual(missionLockRecords(missing, () => {
    throw new Error('pid check should not run');
  }), []);

  const blocked = tempRoot(t);
  fs.mkdirSync(path.join(blocked, '.atris'));
  fs.writeFileSync(path.join(blocked, '.atris', 'state'), 'not a directory');
  assert.deepStrictEqual(missionLockRecords(blocked, () => {
    throw new Error('pid check should not run');
  }), []);

  const empty = tempRoot(t);
  stateDir(empty);
  assert.deepStrictEqual(missionLockRecords(empty), []);
});
}

// ---- test/map-refs--check-map-refs.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkMapRefs } = require('../lib/map-refs');

function fixture(t, lines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-check-map-refs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (lines) fs.writeFileSync(path.join(root, 'source.js'), lines.join('\n'));
  return root;
}

test('checkMapRefs accepts nearby symbols and reports parsed reference locations', (t) => {
  const root = fixture(t, ['// intro', 'function readValue() {}', '// end']);
  const result = checkMapRefs(root, '# map\n`source.js:1` `readValue`\n`./source.js:2-3`');

  assert.deepStrictEqual(result, {
    total: 2, ok: 2, moved: 0, ambiguous: 0, missing: 0, missing_file: 0,
    score: 1,
    refs: [
      { map_line: 2, column: 0, raw: 'source.js:1', path: 'source.js',
        start: 1, end: null, extra: [], symbols: ['readValue'], symbol: 'readValue', status: 'ok' },
      { map_line: 3, column: 0, raw: './source.js:2-3', path: 'source.js',
        start: 2, end: 3, extra: [], symbols: [], symbol: null, status: 'ok' },
    ],
  });
});

test('checkMapRefs finds moved definitions and clamps a moved range to the file end', (t) => {
  const root = fixture(t, [
    'readValue();', '// filler', '// filler', '// filler', '// filler',
    '// filler', '// filler', 'function readValue() {}', '// end',
  ]);
  const result = checkMapRefs(root, '`source.js:20-22` `readValue`');

  assert.strictEqual(result.total, 1);
  assert.strictEqual(result.moved, 1);
  assert.strictEqual(result.score, 0);
  assert.strictEqual(result.refs[0].status, 'moved');
  assert.strictEqual(result.refs[0].line, 8);
  assert.strictEqual(result.refs[0].end_line, 9);
});

test('checkMapRefs distinguishes ambiguous symbols, missing symbols, invalid lines and files', (t) => {
  const root = fixture(t, [
    'function duplicate() {}', 'function duplicate() {}', '// filler', '// filler',
    '// filler', '// filler', '// filler', '// filler', '// end',
  ]);
  const result = checkMapRefs(root, [
    '`source.js:9` `duplicate`',
    '`source.js:1` `absent`',
    '`source.js:0`',
    '`source.js:1-10`',
    '`missing.js:1`',
  ].join('\n'));

  const { refs, ...summary } = result;
  assert.deepStrictEqual(summary, {
    total: 5, ok: 0, moved: 0, ambiguous: 1, missing: 3, missing_file: 1, score: 0,
  });
  assert.deepStrictEqual(refs.map(ref => ref.status), [
    'ambiguous', 'missing', 'missing', 'missing', 'missing-file',
  ]);
  assert.deepStrictEqual(refs[0].lines, [1, 2]);
  assert.strictEqual(refs[1].reason, 'absent is not in the file');
  assert.strictEqual(refs[2].reason, 'line out of range');
  assert.strictEqual(refs[3].reason, 'line out of range');
});

test('checkMapRefs returns a perfect empty summary for empty text or non-reference prose', (t) => {
  const root = fixture(t);
  for (const text of ['', 'See source.js:1, `word:2`, and `https://example.com:3`.']) {
    assert.deepStrictEqual(checkMapRefs(root, text), {
      total: 0, ok: 0, moved: 0, ambiguous: 0, missing: 0, missing_file: 0,
      score: 1, refs: [],
    });
  }
});
}

// ---- test/member-board--parse-started.test.js ----
{
const { parseStarted } = require('../lib/member-board');

test('parseStarted extracts process, engine, run token, and job', () => {
  assert.deepStrictEqual(
    parseStarted('started: [pid 4242 engine codex run 0123456789abcdef] build the board'),
    { pid: 4242, engine: 'codex', run: '0123456789abcdef', job: 'build the board' }
  );
  // Stream events pass the body without the started prefix.
  assert.deepStrictEqual(
    parseStarted('[pid 123 engine claude] review the change'),
    { pid: 123, engine: 'claude', run: '', job: 'review the change' }
  );
});

test('parseStarted supports older lines and optional metadata', () => {
  assert.deepStrictEqual(parseStarted('started: legacy job'), {
    pid: null, engine: '', run: '', job: 'legacy job',
  });
  assert.deepStrictEqual(parseStarted('started:\t[pid 42]   job with trailing spaces  '), {
    pid: 42, engine: '', run: '', job: 'job with trailing spaces  ',
  });
  assert.deepStrictEqual(parseStarted('started: [pid 42 run abcdef0123456789]'), {
    pid: 42, engine: '', run: 'abcdef0123456789', job: '',
  });
});

test('parseStarted leaves malformed tags as job text', () => {
  for (const body of [
    '[pid nope engine codex] job',
    '[pid 42 run short] job',
    'job mentions [pid 42 engine codex]',
  ]) {
    assert.deepStrictEqual(parseStarted(`started: ${body}`), {
      pid: null, engine: '', run: '', job: body,
    });
  }
});

test('parseStarted returns empty metadata for missing or empty input', () => {
  for (const input of [undefined, null, '', 'started:', 'started:   ']) {
    assert.deepStrictEqual(parseStarted(input), {
      pid: null, engine: '', run: '', job: '',
    });
  }
});
}

// ---- test/revisions--format-revision-metric.test.js ----
{
const { formatRevisionMetric } = require('../commands/revisions');

function makeMetric(overrides = {}) {
  return {
    rolling_7_days: {
      revision_count: 0,
      landed_changes: 0,
      clean_so_far: 0,
      still_observing: 0,
      ...(overrides.rolling_7_days || {}),
    },
    changes: overrides.changes,
  };
}

function savedRow(appended, date = '2026-01-15') {
  return { appended, row: { date } };
}

test('formats the three summary lines and the saved line for a clean week', () => {
  const metric = makeMetric({
    rolling_7_days: { revision_count: 0, landed_changes: 3, clean_so_far: 2, still_observing: 1 },
    changes: [],
  });

  const output = formatRevisionMetric(metric, savedRow(true));

  assert.strictEqual(output, [
    'revision signals in the last seven days: 0 across 3 atris-assisted landings.',
    'clean so far: 2. still observing: 1. the target is zero revisions.',
    'this is a same-file git signal, not proof of automatic landing or why a human changed the file.',
    'daily summary saved for 2026-01-15.',
  ].join('\n'));
});

test('uses the singular for exactly one landing and the plural for zero', () => {
  const one = formatRevisionMetric(
    makeMetric({ rolling_7_days: { landed_changes: 1 } }),
    savedRow(true),
  );
  assert.match(one, /across 1 atris-assisted landing\./);
  assert.doesNotMatch(one, /1 atris-assisted landings/);

  const none = formatRevisionMetric(makeMetric(), savedRow(true));
  assert.match(none, /across 0 atris-assisted landings\./);
});

test('lists only changes with revisions, with singular and plural wording', () => {
  const metric = makeMetric({
    rolling_7_days: { revision_count: 3, landed_changes: 3 },
    changes: [
      { subject: 'Fix login', revision_count: 1 },
      { subject: 'Clean change', revision_count: 0 },
      { subject: 'Rework billing', revision_count: 2 },
    ],
  });

  const lines = formatRevisionMetric(metric, savedRow(true)).split('\n');

  assert.deepStrictEqual(lines.slice(3, 5), [
    '"fix login": 1 possible revision.',
    '"rework billing": 2 possible revisions.',
  ]);
  assert.ok(!lines.some((line) => line.includes('clean change')));
  assert.strictEqual(lines.length, 6);
});

test('puts change lines before the saved line, which stays last', () => {
  const metric = makeMetric({
    changes: [{ subject: 'One', revision_count: 4 }],
  });

  const lines = formatRevisionMetric(metric, savedRow(true)).split('\n');

  assert.strictEqual(lines[3], '"one": 4 possible revisions.');
  assert.strictEqual(lines[lines.length - 1], 'daily summary saved for 2026-01-15.');
});

test('says the daily summary was already saved when nothing was appended', () => {
  const output = formatRevisionMetric(makeMetric({ changes: [] }), savedRow(false, '2026-02-03'));

  const lines = output.split('\n');
  assert.strictEqual(lines[lines.length - 1], 'daily summary for 2026-02-03 was already saved.');
  assert.ok(!output.includes('daily summary saved for'));
});

test('cleans subjects: lowercases, collapses whitespace, swaps em dashes for commas', () => {
  const metric = makeMetric({
    changes: [
      { subject: '  Ship   THE\tNew\nThing — Now  ', revision_count: 1 },
    ],
  });

  const output = formatRevisionMetric(metric, savedRow(true));

  assert.ok(output.includes('"ship the new thing , now": 1 possible revision.'));
  assert.ok(!output.includes('—'));
});

test('falls back to "untitled landing" when a subject is missing or empty', () => {
  const metric = makeMetric({
    changes: [
      { revision_count: 1 },
      { subject: '', revision_count: 2 },
      { subject: null, revision_count: 1 },
    ],
  });

  const lines = formatRevisionMetric(metric, savedRow(true)).split('\n');

  assert.deepStrictEqual(lines.slice(3, 6), [
    '"untitled landing": 1 possible revision.',
    '"untitled landing": 2 possible revisions.',
    '"untitled landing": 1 possible revision.',
  ]);
});

test('treats a missing changes list as empty instead of throwing', () => {
  const output = formatRevisionMetric(makeMetric({ changes: undefined }), savedRow(true));

  assert.strictEqual(output.split('\n').length, 4);
});

test('throws when the metric has no rolling summary or saved has no row', () => {
  assert.throws(() => formatRevisionMetric({}, savedRow(true)), TypeError);
  assert.throws(() => formatRevisionMetric(makeMetric(), { appended: true }), TypeError);
  assert.throws(() => formatRevisionMetric(makeMetric()), TypeError);
});
}

// ---- test/roster-stale--pin-max-age-days.test.js ----
{
// PIN_MAX_AGE_DAYS is the number of days a pinned model can go without a
// "verified <date>" before the roster calls the pin old. It is a plain number,
// so these tests read it and drive it through attachStaleModels with a fixed
// "now" and fixed dates.


const { PIN_MAX_AGE_DAYS, attachStaleModels } = require('../lib/roster-stale');

const NOW = new Date(2026, 8, 30, 12, 0, 0);

function dayText(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function daysBeforeNow(days) {
  return dayText(new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - days));
}

function reportVerified(verified, model = 'claude-opus-5-5') {
  return {
    jobs: [
      {
        job: 'build',
        from: 'all projects',
        file: '~/.atris/ROSTER.md',
        workers: [
          {
            engine: 'claude',
            model,
            status: 'leads',
            why: '',
            line: 7,
            verified,
            runs: { engine: 'claude', model, model_source: 'roster', text: `claude (${model})` },
          },
        ],
      },
    ],
    team: [],
  };
}

function oldPins(out) {
  return out.stale.filter((item) => item.kind === 'old pin');
}

test('the limit is 30 days, a whole positive number', () => {
  assert.strictEqual(PIN_MAX_AGE_DAYS, 30);
  assert.strictEqual(typeof PIN_MAX_AGE_DAYS, 'number');
  assert.ok(Number.isInteger(PIN_MAX_AGE_DAYS) && PIN_MAX_AGE_DAYS > 0);
});

test('a pin verified exactly at the limit is fine, one day past it is flagged', () => {
  const atLimit = attachStaleModels(reportVerified(daysBeforeNow(PIN_MAX_AGE_DAYS)), { catalog: {}, runs: [], now: NOW });
  assert.strictEqual(atLimit.jobs[0].workers[0].pin_age_days, PIN_MAX_AGE_DAYS);
  assert.strictEqual(atLimit.jobs[0].pin_age_days, PIN_MAX_AGE_DAYS);
  assert.deepStrictEqual(oldPins(atLimit), []);

  const verified = daysBeforeNow(PIN_MAX_AGE_DAYS + 1);
  const pastLimit = attachStaleModels(reportVerified(verified), { catalog: {}, runs: [], now: NOW });
  assert.strictEqual(pastLimit.jobs[0].workers[0].pin_age_days, PIN_MAX_AGE_DAYS + 1);
  const flagged = oldPins(pastLimit);
  assert.strictEqual(flagged.length, 1);
  assert.strictEqual(flagged[0].pin_age_days, 31);
  assert.strictEqual(flagged[0].pin_verified_at, verified);
  assert.match(flagged[0].text, /^build: claude code on opus 5\.5 was last verified 31 days ago \(roster line\)\. smoke one prompt, then add "verified 2026-09-30" on line 7 of ~\/\.atris\/ROSTER\.md$/);
});

test('a pin verified today has age zero and is not flagged', () => {
  const out = attachStaleModels(reportVerified(daysBeforeNow(0)), { catalog: {}, runs: [], now: NOW });
  assert.strictEqual(out.jobs[0].workers[0].pin_age_days, 0);
  assert.strictEqual(out.jobs[0].workers[0].pin_verified_at, '2026-09-30');
  assert.deepStrictEqual(out.stale, []);
});

test('no verified date or an impossible one leaves the age empty and raises no flag', () => {
  const none = attachStaleModels(reportVerified(undefined), { catalog: {}, runs: [], now: NOW });
  assert.strictEqual(none.jobs[0].workers[0].pin_age_days, null);
  assert.strictEqual(none.jobs[0].workers[0].pin_verified_at, null);
  assert.deepStrictEqual(none.stale, []);

  const impossible = attachStaleModels(reportVerified('2026-02-31'), { catalog: {}, runs: [], now: NOW });
  assert.strictEqual(impossible.jobs[0].workers[0].pin_verified_at, '2026-02-31');
  assert.strictEqual(impossible.jobs[0].workers[0].pin_age_days, null);
  assert.deepStrictEqual(oldPins(impossible), []);
});

test('an old pin on a model with a newer version only gets the newer-model line', () => {
  const verified = daysBeforeNow(PIN_MAX_AGE_DAYS + 20);
  const out = attachStaleModels(reportVerified(verified, 'claude-opus-4-6'), { catalog: { claude: ['opus 5.5'] }, runs: [], now: NOW });
  assert.strictEqual(out.jobs[0].workers[0].pin_age_days, PIN_MAX_AGE_DAYS + 20);
  assert.deepStrictEqual(out.stale.map((item) => item.kind), ['newer model']);
  assert.deepStrictEqual(oldPins(out), []);
});
}

// ---- test/roster-suggest--attach-suggestions.test.js ----
{
const { attachSuggestions } = require('../lib/roster-suggest');

// These paths use only supplied rows and runs, with no home or environment reads.
function job(jobName = 'build') {
  return {
    job: jobName,
    pick: { engine: 'codex' },
    workers: [
      { engine: 'codex', model: 'lead-model' },
      { engine: 'claude', model: 'challenger-model', effort: 'high' },
    ],
  };
}

function runs(engine, model, outcomes, jobName = 'build') {
  return outcomes.map((outcome, index) => ({
    at: `2024-01-${String(index + 1).padStart(2, '0')}T12:00:00.000Z`,
    job: jobName,
    engine,
    model,
    outcome,
  }));
}

function qualifyingRuns(jobName = 'build') {
  return [
    ...runs('codex', 'lead-model', ['stalled', 'stalled', 'landed'], jobName),
    ...runs('claude', 'challenger-model', ['landed', 'landed'], jobName),
  ];
}

test('attaches complete suggestions in place and returns the number of eligible jobs', () => {
  const jobs = [job(), job('review'), job('search')];
  const history = [...qualifyingRuns(), ...qualifyingRuns('review')];
  const before = JSON.parse(JSON.stringify(history));

  assert.strictEqual(attachSuggestions(jobs, history), 2);
  assert.deepStrictEqual(jobs[0].suggestion, {
    job: 'build',
    days: 7,
    lead: { engine: 'codex', model: 'lead-model', runs: 3, landed: 1 },
    challenger: { engine: 'claude', model: 'challenger-model', runs: 2, landed: 2 },
    command: 'atris engine assign build --promote "claude code challenger-model high"',
    args: ['assign', 'build', '--promote', 'claude code challenger-model high'],
    text: 'codex lead-model stalled 2 of its last 3 runs; claude code challenger-model landed 2 of 2. to move claude code up: atris engine assign build --promote "claude code challenger-model high"',
  });
  assert.strictEqual(jobs[1].suggestion.job, 'review');
  assert.strictEqual(Object.hasOwn(jobs[2], 'suggestion'), false);
  assert.deepStrictEqual(history, before);
});

test('judges only the newest five non-credit runs and skips unavailable challengers', () => {
  const row = job();
  row.workers[1].status = 'skipped';
  row.workers.push({ engine: 'cursor' });
  const history = [
    ...runs('codex', 'lead-model', [
      'landed', 'landed', 'failed', 'failed', 'failed', 'landed', 'landed', 'credit out',
    ]),
    ...runs('claude', 'challenger-model', ['landed', 'landed', 'landed']),
    ...runs('cursor', '', ['landed', 'landed', 'credit out']),
  ];

  assert.strictEqual(attachSuggestions([row], history), 1);
  assert.deepStrictEqual(row.suggestion.lead, {
    engine: 'codex', model: 'lead-model', runs: 5, landed: 2,
  });
  assert.deepStrictEqual(row.suggestion.challenger, {
    engine: 'cursor', model: null, runs: 2, landed: 2,
  });
  assert.deepStrictEqual(row.suggestion.args, ['assign', 'build', '--promote', 'cursor']);
});

test('returns zero for missing jobs, empty history, and structurally ineligible rows', () => {
  assert.strictEqual(attachSuggestions(), 0);
  assert.strictEqual(attachSuggestions(null, qualifyingRuns()), 0);
  assert.strictEqual(attachSuggestions([], qualifyingRuns()), 0);

  const row = job();
  const before = JSON.parse(JSON.stringify(row));
  assert.strictEqual(attachSuggestions([row], []), 0);
  assert.strictEqual(attachSuggestions([row], undefined), 0);
  assert.deepStrictEqual(row, before);

  const ineligible = [null, {}, { ...job(), pick: null }, { ...job(), workers: [] }];
  assert.strictEqual(attachSuggestions(ineligible, qualifyingRuns()), 0);
  for (const entry of ineligible.filter(Boolean)) {
    assert.strictEqual(Object.hasOwn(entry, 'suggestion'), false);
  }
});

test('requires enough evidence and a lead success rate strictly below half', () => {
  const histories = [
    [
      ...runs('codex', 'lead-model', ['failed', 'failed']),
      ...runs('claude', 'challenger-model', ['landed', 'landed']),
    ],
    [
      ...runs('codex', 'lead-model', ['failed', 'failed', 'failed']),
      ...runs('claude', 'challenger-model', ['landed']),
    ],
    [
      ...runs('codex', 'lead-model', ['failed', 'failed', 'landed', 'landed']),
      ...runs('claude', 'challenger-model', ['landed', 'landed']),
    ],
  ];
  for (const history of histories) {
    const row = job();
    assert.strictEqual(attachSuggestions([row], history), 0);
    assert.strictEqual(Object.hasOwn(row, 'suggestion'), false);
  }
});
}

// ---- test/secret-gateway--build-gateway-supervisor-script.test.js ----
{
// buildGatewaySupervisorScript returns the source of the detached supervisor that
// lib/fleet.js writes to disk. These tests only read the returned string: they never
// run it, so no gateway starts and no child process is spawned.

const vm = require('node:vm');
const { buildGatewaySupervisorScript } = require('../lib/secret-gateway');

const GATEWAY_PATH = '/fixed/install/lib/secret-gateway.js';

test('embeds the gateway module path and the sandbox-pids helper as require calls', () => {
  const src = buildGatewaySupervisorScript(GATEWAY_PATH);

  assert.equal(typeof src, 'string');
  assert.ok(src.startsWith("'use strict';\n"));
  assert.ok(src.includes(`const sg = require(${JSON.stringify(GATEWAY_PATH)});`));
  assert.ok(src.includes(
    `const sandboxPids = require(${JSON.stringify(require.resolve('../lib/sandbox-pids'))});`,
  ));
  assert.ok(src.endsWith("main().catch(() => { writeExit(1); });\n"));
});

test('a gateway path with quotes and backslashes stays one literal and still compiles', () => {
  const tricky = "/tmp/it's a \\ \"odd\" path/secret-gateway.js";
  const src = buildGatewaySupervisorScript(tricky);

  // Compile only. vm.Script parses the source without running it.
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'supervisor.js' }));

  const match = src.match(/const sg = require\((".*")\);/);
  assert.ok(match, 'sg require line is present');
  assert.equal(JSON.parse(match[1]), tricky);
});

test('an empty gateway path is embedded as an empty string without validation', () => {
  const src = buildGatewaySupervisorScript('');

  assert.ok(src.includes('const sg = require("");'));
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'supervisor.js' }));
});
}

// ---- test/security-scan--secret-quality.test.js ----
{
const { secretQuality, shannonEntropy } = require('../lib/security-scan');

test('secretQuality accepts a high-entropy value and reports its entropy', () => {
  const value = 'k9Xv2LmQ7pRt4WzB8nYc3HdF';
  const result = secretQuality(value);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.reason, 'real-shaped');
  assert.strictEqual(result.entropy, shannonEntropy(value));
  assert.ok(result.entropy > 4.5);
});

test('secretQuality trims surrounding whitespace before judging', () => {
  const bare = secretQuality('k9Xv2LmQ7pRt4WzB8nYc3HdF');
  const padded = secretQuality('   k9Xv2LmQ7pRt4WzB8nYc3HdF  ');
  assert.deepStrictEqual(padded, bare);
});

test('secretQuality rejects empty, nullish and blank input as placeholder', () => {
  for (const input of ['', '   ', null, undefined]) {
    assert.deepStrictEqual(secretQuality(input), { ok: false, reason: 'placeholder' });
  }
});

test('secretQuality rejects well-known placeholder shapes', () => {
  const placeholders = [
    'hunter2',
    'password',
    '<token>',
    '${API_TOKEN}',
    'xxxxxxxxxxxx',
    'your_api_key_value_here',
  ];
  for (const value of placeholders) {
    assert.deepStrictEqual(secretQuality(value), { ok: false, reason: 'placeholder' }, value);
  }
});

test('secretQuality treats a placeholder word on the source line as a placeholder', () => {
  const value = 'k9Xv2LmQ7pRt4WzB8nYc3HdF';
  assert.strictEqual(secretQuality(value, {}, 'KEY=' + value).ok, true);
  assert.deepStrictEqual(
    secretQuality(value, {}, 'KEY=' + value + ' # example'),
    { ok: false, reason: 'placeholder' },
  );
});

test('secretQuality skips the entropy checks for private key markers', () => {
  const marker = '-----BEGIN PRIVATE KEY-----';
  assert.deepStrictEqual(
    secretQuality(marker, { known: true, noEntropy: true }),
    { ok: true, entropy: null, reason: 'private-key-marker' },
  );
  // the placeholder check still runs first
  assert.deepStrictEqual(
    secretQuality(marker, { noEntropy: true }, '# example'),
    { ok: false, reason: 'placeholder' },
  );
});

test('secretQuality enforces a shorter minimum length for known providers', () => {
  const sixteen = 'Qw8Er2Ty5Ui9Op3A';
  assert.strictEqual(secretQuality(sixteen, { known: true }).ok, true);
  assert.strictEqual(secretQuality(sixteen).reason, 'too-short');

  const eighteen = 'Qw8Er2Ty5Ui9Op3AxZ';
  assert.strictEqual(secretQuality(eighteen).ok, true);

  const fifteen = 'Qw8Er2Ty5Ui9Op3';
  assert.strictEqual(secretQuality(fifteen, { known: true }).reason, 'too-short');
});

test('secretQuality strips provider prefixes and separators before measuring length', () => {
  // 16 real characters after the prefix, so it passes the known minimum
  assert.strictEqual(secretQuality('ghp_Qw8Er2Ty5Ui9Op3A', { known: true }).ok, true);
  // 15 real characters after the prefix: the prefix does not count toward length
  assert.strictEqual(secretQuality('ghp_Qw8Er2Ty5Ui9Op3', { known: true }).reason, 'too-short');
  // dashes, dots and underscores are dropped from the core
  const dashed = secretQuality('Qw8E-r2Ty_5Ui9.Op3A', { known: true });
  const plain = secretQuality('Qw8Er2Ty5Ui9Op3A', { known: true });
  assert.deepStrictEqual(dashed, plain);
});

test('secretQuality reports why each weak value was rejected', () => {
  const cases = [
    ['aB3dE5gH7jK9mN', 'too-short'],
    ['aaabbbcccdddeeefff111222333', 'low-variety'],
    ['qzkwxjvbnmplhgfrtysd', 'single-charset'],
    ['48201937560284719305', 'single-charset'],
    ['a1b2c3d4e5f6a1b2c3d4e5f6', 'repeating'],
    ['Zx9abcdefghQw3Rt8Yp', 'sequential'],
    ['Xk9zyxwvutsrqPm2Lb', 'sequential'],
    ['Hd3k0123456789Lp7Qz', 'sequential'],
    ['Rt7qwertyuiopMn4Vb', 'sequential'],
  ];
  for (const [value, reason] of cases) {
    const result = secretQuality(value);
    assert.strictEqual(result.ok, false, value);
    assert.strictEqual(result.reason, reason, value);
    assert.strictEqual(typeof result.entropy, 'number', value);
  }
});

test('secretQuality uses a lower variety bar and an entropy floor for known providers', () => {
  const skewed = 'a'.repeat(30) + 'bcdefgh1';
  // unknown value needs 10 distinct characters, this has 9
  assert.strictEqual(secretQuality(skewed).reason, 'low-variety');
  // known value clears the variety bar (8) but then fails the entropy floor
  const known = secretQuality(skewed, { known: true });
  assert.strictEqual(known.ok, false);
  assert.strictEqual(known.reason, 'low-entropy');
  assert.ok(known.entropy < 3.0);
});

test('secretQuality accepts a value with a few repeated pairs when entropy is high enough', () => {
  const result = secretQuality('aabbccddeeff1122334455');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.reason, 'real-shaped');
  assert.ok(result.entropy >= 3.35);
});

test('secretQuality coerces non-string values instead of throwing', () => {
  const result = secretQuality(12345678901234567890);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'single-charset');
});
}

// ---- test/security-scan--write-baseline.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  writeBaseline, loadBaseline, findingFingerprint, DEFAULT_BASELINE,
} = require('../lib/security-scan');

function tmpRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `atris-sec-baseline-${tag}-`));
}

test('writeBaseline writes sorted, de-duplicated fingerprints to the default file', () => {
  const root = tmpRoot('normal');
  try {
    const findings = [
      { rule: 'github-token', cat: 'secret', file: 'b.js', snippet: 'token = "x"', sev: 'critical', fingerprint: 'fp-b' },
      { rule: 'aws-access-key-id', cat: 'secret', file: 'a.js', snippet: 'k = "y"', sev: 'critical', fingerprint: 'fp-a' },
      { rule: 'github-token', cat: 'secret', file: 'c.js', snippet: 'z', sev: 'critical', fingerprint: 'fp-b' },
    ];

    const result = writeBaseline(root, findings);

    assert.equal(result.file, path.join(root, DEFAULT_BASELINE));
    assert.deepEqual(result.fingerprints, ['fp-a', 'fp-b']);

    const raw = fs.readFileSync(result.file, 'utf8');
    assert.ok(raw.endsWith('}\n'), 'file ends with a closing brace and newline');
    const parsed = JSON.parse(raw);
    assert.deepEqual(Object.keys(parsed), ['generated_at', 'fingerprints']);
    assert.deepEqual(parsed.fingerprints, ['fp-a', 'fp-b']);
    assert.equal(raw, JSON.stringify(parsed, null, 2) + '\n', 'two-space json with trailing newline');

    // generated_at is a real ISO timestamp; checked by shape, never by the clock.
    assert.equal(new Date(parsed.generated_at).toISOString(), parsed.generated_at);

    // Round-trip: what writeBaseline writes, loadBaseline reads back.
    assert.deepEqual(loadBaseline(root).fingerprints, ['fp-a', 'fp-b']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeBaseline computes a fingerprint for findings that lack one, and handles empty input', () => {
  const root = tmpRoot('edge');
  try {
    const bare = { rule: 'aws-access-key-id', cat: 'secret', file: 'src/x.js', snippet: 'const k = "AKIA"', sev: 'critical' };
    const expected = findingFingerprint(bare);

    const withComputed = writeBaseline(root, [bare]);
    assert.deepEqual(withComputed.fingerprints, [expected]);
    assert.match(expected, /^[0-9a-f]{64}$/, 'fingerprint is a sha256 hex digest');

    // Empty list (and the default argument) writes a valid empty baseline.
    const empty = writeBaseline(root, []);
    assert.deepEqual(empty.fingerprints, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(empty.file, 'utf8')).fingerprints, []);

    const noArgs = writeBaseline(root);
    assert.deepEqual(noArgs.fingerprints, []);
    assert.equal(noArgs.file, path.join(root, DEFAULT_BASELINE));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeBaseline honours an absolute baseline path outside the root', () => {
  const root = tmpRoot('abs-root');
  const elsewhere = tmpRoot('abs-target');
  try {
    const target = path.join(elsewhere, 'custom.baseline.json');
    const result = writeBaseline(root, [{ fingerprint: 'fp-only' }], target);

    assert.equal(result.file, target);
    assert.equal(fs.existsSync(path.join(root, DEFAULT_BASELINE)), false, 'root default file not created');
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')).fingerprints, ['fp-only']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('writeBaseline throws when the target directory does not exist', () => {
  const root = tmpRoot('missing');
  try {
    const missingDir = path.join(root, 'no-such-dir');
    assert.throws(
      () => writeBaseline(missingDir, [{ fingerprint: 'fp' }]),
      (err) => err && err.code === 'ENOENT',
    );
    assert.equal(fs.existsSync(missingDir), false, 'nothing created for the missing directory');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/soul--snapshot-soul.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { snapshotSoul } = require('../commands/soul');

const PERSONA = '# Persona\n\nSpeak plainly.\n';
const MAP = '# Map\n\nsoul lives in commands/soul.js\n';
const LESSONS = [
  '# Lessons',
  '',
  '- keep the reply short',
  '- name the file',
  '  - indented is not counted',
  'not a bullet',
  '',
].join('\n');
const TODO = [
  '# TODO',
  '',
  '- ship the snapshot test',
  '- check the empty folder',
  '-no-space-does-not-count',
  '  - indented does not count',
  '',
].join('\n');

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-soul-snapshot-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function assertUtcTimestamp(value) {
  assert.equal(typeof value, 'string');
  assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(new Date(value).toISOString(), value);
}

function comparable(soul) {
  assertUtcTimestamp(soul.timestamp);
  const copy = {
    project: soul.project,
    identity: { ...soul.identity },
    knowledge: { ...soul.knowledge },
    learned: { ...soul.learned },
    stats: { ...soul.stats },
  };
  if (Array.isArray(copy.identity.team)) copy.identity.team = [...copy.identity.team].sort();
  if (Array.isArray(copy.knowledge.features)) copy.knowledge.features = [...copy.knowledge.features].sort();
  if (Array.isArray(copy.knowledge.refs)) copy.knowledge.refs = [...copy.knowledge.refs].sort();
  if (Array.isArray(copy.learned.policies)) copy.learned.policies = [...copy.learned.policies].sort();
  return copy;
}

test('snapshotSoul reads a full project tree into identity, knowledge, learned, and stats', (t) => {
  const atrisDir = path.join(makeRoot(t), 'harbor', 'atris');
  writeFile(path.join(atrisDir, 'PERSONA.md'), PERSONA);
  writeFile(path.join(atrisDir, 'MAP.md'), MAP);
  writeFile(path.join(atrisDir, 'team', 'lin', 'MEMBER.md'), '# Lin\n');
  writeFile(path.join(atrisDir, 'team', 'ada', 'MEMBER.md'), '# Ada\n');
  writeFile(path.join(atrisDir, 'team', 'ghost', 'notes.md'), 'no profile\n');
  writeFile(path.join(atrisDir, 'features', 'ship', 'idea.md'), '# ship\n');
  writeFile(path.join(atrisDir, 'features', '_draft', 'idea.md'), '# draft\n');
  writeFile(path.join(atrisDir, 'features', 'bare', 'notes.md'), 'no idea file\n');
  writeFile(path.join(atrisDir, 'research', 'alpha.md'), 'alpha\n');
  writeFile(path.join(atrisDir, 'research', 'nest', 'beta.md'), 'beta\n');
  writeFile(path.join(atrisDir, 'research', '.draft', 'file.md'), 'hidden\n');
  writeFile(path.join(atrisDir, 'refs', 'MAP-NOTES.md'), '# notes\n');
  writeFile(path.join(atrisDir, 'refs', 'readme.md'), '# readme\n');
  writeFile(path.join(atrisDir, 'refs', 'data.json'), '{}\n');
  writeFile(path.join(atrisDir, 'policies', 'safety.md'), '# safety\n');
  writeFile(path.join(atrisDir, 'policies', 'voice.md'), '# voice\n');
  writeFile(path.join(atrisDir, 'policies', 'notes.txt'), 'skip\n');
  writeFile(path.join(atrisDir, 'logs', '2026-01-01.md'), 'one\n');
  writeFile(path.join(atrisDir, 'logs', '2026-01-02.md'), 'two\n');
  writeFile(path.join(atrisDir, 'logs', '.scratch.md'), 'skip\n');
  writeFile(path.join(atrisDir, 'lessons.md'), LESSONS);
  writeFile(path.join(atrisDir, 'TODO.md'), TODO);

  const soul = snapshotSoul(atrisDir);

  assert.deepStrictEqual(comparable(soul), {
    project: 'harbor',
    identity: {
      'PERSONA.md': PERSONA,
      'MAP.md': MAP,
      team: ['ada', 'lin'],
    },
    knowledge: {
      features: ['ship'],
      feature_count: 1,
      research_files: 2,
      refs: ['MAP-NOTES.md', 'readme.md'],
    },
    learned: {
      policies: ['safety.md', 'voice.md'],
      journal_entries: 2,
      lessons: 2,
    },
    stats: {
      open_tasks: 2,
      identity_files: 3,
      knowledge_items: 3,
      learned_items: 4,
    },
  });
});

test('snapshotSoul skips blank files, draft features, and a logs path that cannot be listed', (t) => {
  const atrisDir = path.join(makeRoot(t), 'skiff', 'atris');
  writeFile(path.join(atrisDir, 'PERSONA.md'), '');
  writeFile(path.join(atrisDir, 'MAP.md'), MAP);
  writeFile(path.join(atrisDir, 'team', 'ada', 'MEMBER.md'), '# Ada\n');
  writeFile(path.join(atrisDir, 'team', 'ghost', 'notes.md'), 'no profile\n');
  writeFile(path.join(atrisDir, 'features', 'ship', 'idea.md'), '# ship\n');
  writeFile(path.join(atrisDir, 'features', '_draft', 'idea.md'), '# draft\n');
  writeFile(path.join(atrisDir, 'features', 'loose.md'), 'not a feature folder\n');
  writeFile(path.join(atrisDir, 'policies', 'voice.md'), '# voice\n');
  writeFile(path.join(atrisDir, 'policies', 'ignore.txt'), 'nope\n');
  writeFile(path.join(atrisDir, 'logs'), 'not a directory\n');
  writeFile(path.join(atrisDir, 'lessons.md'), '# Lessons\n\nplain line only\n');
  writeFile(path.join(atrisDir, 'TODO.md'), '# TODO\n\n-no space\n  - indented\n');

  const soul = snapshotSoul(atrisDir);

  assert.deepStrictEqual(comparable(soul), {
    project: 'skiff',
    identity: {
      'MAP.md': MAP,
      team: ['ada'],
    },
    knowledge: {
      features: ['ship'],
      feature_count: 1,
    },
    learned: {
      policies: ['voice.md'],
      journal_entries: 0,
      lessons: 0,
    },
    stats: {
      open_tasks: 0,
      identity_files: 2,
      knowledge_items: 1,
      learned_items: 0,
    },
  });
});

test('snapshotSoul returns an empty soul for a missing path or a file, and rejects a non-path', (t) => {
  const root = makeRoot(t);
  const missing = path.join(root, 'gone', 'atris');
  const file = path.join(root, 'harbor', 'not-a-dir');
  writeFile(file, 'nope\n');

  assert.deepStrictEqual(comparable(snapshotSoul(missing)), {
    project: 'gone',
    identity: {},
    knowledge: {},
    learned: {},
    stats: {
      identity_files: 0,
      knowledge_items: 0,
      learned_items: 0,
    },
  });

  assert.deepStrictEqual(comparable(snapshotSoul(file)), {
    project: 'harbor',
    identity: {},
    knowledge: {},
    learned: {},
    stats: {
      identity_files: 0,
      knowledge_items: 0,
      learned_items: 0,
    },
  });

  assert.throws(() => snapshotSoul(null), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => snapshotSoul(undefined), { code: 'ERR_INVALID_ARG_TYPE' });
});
}

// ---- test/task-decision--task-tag-tokens.test.js ----
{
const { taskTagTokens } = require('../lib/task-decision');

test('taskTagTokens returns an empty list for missing or non-object tasks', () => {
  assert.deepStrictEqual(taskTagTokens(), []);
  assert.deepStrictEqual(taskTagTokens(null), []);
  assert.deepStrictEqual(taskTagTokens(undefined), []);
  assert.deepStrictEqual(taskTagTokens('needs-human'), []);
  assert.deepStrictEqual(taskTagTokens(42), []);
  assert.deepStrictEqual(taskTagTokens(false), []);
  assert.deepStrictEqual(taskTagTokens({}), []);
});

test('taskTagTokens collects tag, tags, metadata.tags, then title hashtags in that order', () => {
  const task = {
    tag: 'primary',
    tags: ['alpha', 'beta'],
    metadata: { tags: ['gamma'] },
    title: 'Ship it #delta and #epsilon',
  };
  assert.deepStrictEqual(taskTagTokens(task), [
    'primary',
    'alpha',
    'beta',
    'gamma',
    'delta',
    'epsilon',
  ]);
});

test('taskTagTokens normalizes case, whitespace, and underscores', () => {
  const task = {
    tag: '  Needs_Human  ',
    tags: ['DECISION', 'Some_Thing_Else'],
  };
  assert.deepStrictEqual(taskTagTokens(task), [
    'needs-human',
    'decision',
    'some-thing-else',
  ]);
});

test('taskTagTokens drops empty, whitespace-only, null, and undefined entries', () => {
  const task = {
    tag: '   ',
    tags: ['', '  ', null, undefined, 'keep'],
    metadata: { tags: [null, '', 'also-keep'] },
  };
  assert.deepStrictEqual(taskTagTokens(task), ['keep', 'also-keep']);
});

test('taskTagTokens ignores tags and metadata.tags that are not arrays', () => {
  assert.deepStrictEqual(
    taskTagTokens({ tags: 'needs-human', metadata: { tags: 'decision' } }),
    [],
  );
  assert.deepStrictEqual(taskTagTokens({ metadata: null }), []);
  assert.deepStrictEqual(taskTagTokens({ metadata: {} }), []);
  assert.deepStrictEqual(taskTagTokens({ metadata: { tags: { 0: 'decision' } } }), []);
});

test('taskTagTokens still reads the other sources when some are malformed', () => {
  const task = {
    tag: 'solo',
    tags: 'not-an-array',
    metadata: { tags: ['meta'] },
    title: 'plain title',
  };
  assert.deepStrictEqual(taskTagTokens(task), ['solo', 'meta']);
});

test('taskTagTokens pulls hashtags out of the title and lowercases them', () => {
  assert.deepStrictEqual(taskTagTokens({ title: 'Fix #Needs-Human thing' }), ['needs-human']);
  assert.deepStrictEqual(taskTagTokens({ title: '#one#two #Three-3' }), ['one', 'two', 'three-3']);
  assert.deepStrictEqual(taskTagTokens({ title: 'no tags here' }), []);
  assert.deepStrictEqual(taskTagTokens({ title: 'lonely # hash and C#' }), []);
});

test('taskTagTokens normalizes underscores in title hashtags', () => {
  assert.deepStrictEqual(taskTagTokens({ title: 'Wait #needs_human' }), ['needs-human']);
});

test('taskTagTokens tolerates non-string titles and numeric tags', () => {
  assert.deepStrictEqual(taskTagTokens({ title: 12345 }), []);
  assert.deepStrictEqual(taskTagTokens({ title: null }), []);
  assert.deepStrictEqual(taskTagTokens({ tags: [7, 'x'] }), ['7', 'x']);
});

test('taskTagTokens keeps duplicates across sources instead of de-duplicating', () => {
  const task = {
    tag: 'decision',
    tags: ['decision'],
    metadata: { tags: ['Decision'] },
    title: 'pick #decision',
  };
  assert.deepStrictEqual(taskTagTokens(task), ['decision', 'decision', 'decision', 'decision']);
});

test('taskTagTokens returns a fresh array and does not mutate the task', () => {
  const task = { tag: 'a', tags: ['B'], metadata: { tags: ['C'] }, title: 'x #d' };
  const snapshot = JSON.stringify(task);
  const first = taskTagTokens(task);
  first.push('mutated');
  assert.strictEqual(JSON.stringify(task), snapshot);
  assert.deepStrictEqual(taskTagTokens(task), ['a', 'b', 'c', 'd']);
});
}

// ---- test/voice--voice-command.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { voiceCommand } = require('../commands/voice');

function capture() {
  let text = '';
  return {
    stream: {
      write(chunk) {
        text += chunk;
        return true;
      },
    },
    get text() {
      return text;
    },
  };
}

function withTempRepo(fn) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-voice-command-'));
  try {
    return fn(repoRoot);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
}

const VOICE_DOC = [
  '# Doctrine',
  '',
  '## voice',
  '',
  '- **Lead with the move.** Start with the answer.',
  '',
  '## next',
  '',
].join('\n');

test('scan passes plain text, fails an em dash, and reads an empty reply as a pass', () => {
  const out = capture();
  const err = capture();

  const pass = voiceCommand(['scan'], {
    input: 'The build is ready. All checks passed.',
    stdout: out.stream,
    stderr: err.stream,
  });
  assert.strictEqual(pass, 0);
  assert.strictEqual(out.text, 'PASS\n');
  assert.strictEqual(err.text, '');

  const fail = capture();
  const failCode = voiceCommand(['scan'], {
    input: 'The build is ready\u2014ship it.',
    stdout: fail.stream,
    stderr: err.stream,
  });
  assert.strictEqual(failCode, 1);
  assert.match(fail.text, /^FAIL \(1\)\n- em-dash: "U\+2014"\n$/);

  const empty = capture();
  const emptyCode = voiceCommand(['scan'], {
    input: '',
    stdout: empty.stream,
    stderr: err.stream,
  });
  assert.strictEqual(emptyCode, 0);
  assert.strictEqual(empty.text, 'PASS\n');
});

test('scan --json prints machine-readable findings for a clean and a dirty reply', () => {
  const clean = capture();
  assert.strictEqual(voiceCommand(['scan', '--json'], {
    input: 'The reply is ready.',
    stdout: clean.stream,
    stderr: capture().stream,
  }), 0);
  assert.deepStrictEqual(JSON.parse(clean.text), { pass: true, findings: [] });

  const dirty = capture();
  assert.strictEqual(voiceCommand(['scan', '--json'], {
    input: 'Shipped CLI-123 today.',
    stdout: dirty.stream,
    stderr: capture().stream,
  }), 1);
  const parsed = JSON.parse(dirty.text);
  assert.strictEqual(parsed.pass, false);
  assert.deepStrictEqual(parsed.findings, [{ rule: 'task-code', snippet: 'CLI-123' }]);
});

test('no subcommand and an unknown subcommand both exit 2 with usage on stderr', () => {
  const noArgs = capture();
  assert.strictEqual(voiceCommand([], {
    stdout: capture().stream,
    stderr: noArgs.stream,
  }), 2);
  assert.match(noArgs.text, /usage: atris voice scan \[--json\]/);

  const unknown = capture();
  const out = capture();
  assert.strictEqual(voiceCommand(['bogus'], {
    input: 'unused',
    stdout: out.stream,
    stderr: unknown.stream,
  }), 2);
  assert.strictEqual(unknown.text, 'usage: atris voice scan [--json] | atris voice judge | atris voice card [--hook]\n');
  assert.strictEqual(out.text, '');
});

test('help exits 0 and writes usage to stdout', () => {
  for (const flag of ['help', '--help', '-h']) {
    const out = capture();
    assert.strictEqual(voiceCommand([flag], {
      stdout: out.stream,
      stderr: capture().stream,
    }), 0);
    assert.match(out.text, /^usage: atris voice scan \[--json\]\n {7}atris voice judge\n/);
  }
});

test('card prints the voice card built from the repo doctrine, and --hook wraps it as JSON', () => {
  withTempRepo((repoRoot) => {
    fs.writeFileSync(path.join(repoRoot, 'atris.md'), VOICE_DOC, 'utf8');
    const options = { repoRoot, stderr: capture().stream };

    const plain = capture();
    assert.strictEqual(voiceCommand(['card'], { ...options, stdout: plain.stream }), 0);
    assert.ok(plain.text.startsWith('Start with the answer. Name the exact thing in plain words'));
    assert.ok(plain.text.includes('Status example:\n'));
    assert.match(plain.text, /\nLanding example:\n\*\*[^*\n]+\*\* \*\*Done:\*\* [^\n]+\n$/);

    const hook = capture();
    assert.strictEqual(voiceCommand(['card', '--hook'], { ...options, stdout: hook.stream }), 0);
    const payload = JSON.parse(hook.text);
    assert.strictEqual(payload.suppressOutput, true);
    assert.strictEqual(payload.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.strictEqual(payload.hookSpecificOutput.additionalContext, plain.text.slice(0, -1));
  });
});

test('judge without a voice section fails open: exit 0, reason on stderr, nothing on stdout', () => {
  withTempRepo((repoRoot) => {
    const out = capture();
    const err = capture();
    const code = voiceCommand(['judge'], {
      input: 'The reply is ready.',
      repoRoot,
      env: { PATH: '' },
      stdout: out.stream,
      stderr: err.stream,
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(out.text, '');
    assert.strictEqual(err.text, 'voice judge unavailable: the voice section was not found\n');
  });
});

test('judge with no judge engine on PATH fails open the same way', () => {
  withTempRepo((repoRoot) => {
    fs.writeFileSync(path.join(repoRoot, 'atris.md'), VOICE_DOC, 'utf8');
    const out = capture();
    const err = capture();
    const code = voiceCommand(['judge'], {
      input: 'The reply is ready.',
      repoRoot,
      env: { PATH: '' },
      stdout: out.stream,
      stderr: err.stream,
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(out.text, '');
    assert.strictEqual(err.text, 'voice judge unavailable: no judge command was found\n');
  });
});

test('judge runs a stub judge command and maps its verdict to an exit code', () => {
  withTempRepo((repoRoot) => {
    fs.writeFileSync(path.join(repoRoot, 'atris.md'), VOICE_DOC, 'utf8');
    const verdict = '{"pass":false,"reasons":["opens with a preamble"]}';
    const out = capture();
    const err = capture();
    const code = voiceCommand(['judge'], {
      input: 'Sure, here is the reply you asked for.',
      repoRoot,
      env: {
        PATH: '/usr/bin:/bin',
        ATRIS_VOICE_JUDGE_CMD: `cat >/dev/null; printf '%s' '${verdict}'`,
      },
      stdout: out.stream,
      stderr: err.stream,
    });
    assert.strictEqual(code, 1);
    assert.strictEqual(err.text, '');
    assert.deepStrictEqual(JSON.parse(out.text), {
      pass: false,
      reasons: ['opens with a preamble'],
    });
  });
});

test('judge treats an unreadable stub verdict as unavailable and still exits 0', () => {
  withTempRepo((repoRoot) => {
    fs.writeFileSync(path.join(repoRoot, 'atris.md'), VOICE_DOC, 'utf8');
    const out = capture();
    const err = capture();
    const code = voiceCommand(['judge'], {
      input: 'The reply is ready.',
      repoRoot,
      env: {
        PATH: '/usr/bin:/bin',
        ATRIS_VOICE_JUDGE_CMD: `cat >/dev/null; printf '%s' 'not json'`,
      },
      stdout: out.stream,
      stderr: err.stream,
    });
    assert.strictEqual(code, 0);
    assert.strictEqual(out.text, '');
    assert.strictEqual(err.text, 'voice judge unavailable: the judge returned an unreadable verdict\n');
  });
});
}

// ---- test/wiki--build-ingest-prompt.test.js ----
{
const { buildIngestPrompt } = require('../lib/wiki');

function wikiSchema(root) {
  return `The wiki lives in ${root}/.

Structure:
- ${root}/wiki.md - protocol for future agents
- ${root}/index.md - catalog grouped by type
- ${root}/log.md - append-only activity log
- ${root}/STATUS.md - plain-English health summary
- ${root}/people/ - one page per human
- ${root}/systems/ - one page per tool, table, dashboard, service, or product
- ${root}/concepts/ - pattern and framework pages
- ${root}/briefs/ - cross-cutting briefs referencing 3+ pages

Page format:
---
type: person | system | concept | brief
slug: short-id
title: Human Readable
sources: [path/to/source1.md]
last_compiled: YYYY-MM-DD
created: YYYY-MM-DD
updated: YYYY-MM-DD
tags: [tag1, tag2]
---
# Title
Body in markdown.
## Cross-References
- [[${root}/people/related.md]] - why related

Rules:
- Read every listed source fully before writing
- Merge new info into existing pages instead of replacing them
- Keep index.md, log.md, and STATUS.md current
- Flag contradictions directly instead of smoothing them over
- Never modify the raw source documents you ingested
- One idea per page, under about 80 lines, with examples under the rule they prove
- An index line gives the rule or answer, then says when to open the page`;
}

function expectedPrompt(sourceValue, listedSources, root) {
  return `Atris wiki ingest: ${listedSources}
${wikiSchema(root)}

Workflow:
1. Read every source in: ${sourceValue}
2. Ensure ${root}/ exists with wiki.md, index.md, log.md, STATUS.md, and the 3 page subfolders
3. Extract people, systems, and concepts worth preserving
4. Create or update pages under ${root}/, merging with existing facts instead of replacing them
5. Add cross-references using [[${root}/...]] links
6. Update ${root}/index.md with one line per touched page: the rule or answer, then when to open it
7. Append an INGEST entry to ${root}/log.md under today's date
8. Refresh ${root}/STATUS.md in plain English for a non-technical reader

Quality bar:
- Ask clarifying questions if the source is ambiguous
- Capture the important facts, not filler
- Say what is uncertain
- Leave the wiki sharper than you found it`;
}

test('buildIngestPrompt names the sources and the public wiki layout', () => {
  const source = 'docs/notes.md atris/atris.md';
  const prompt = buildIngestPrompt(source);

  assert.strictEqual(prompt, expectedPrompt(source, 'docs/notes.md, atris/atris.md', 'atris/wiki'));
  assert.strictEqual(buildIngestPrompt(source, 'public'), prompt);
  assert.strictEqual(prompt.split('\n')[0], 'Atris wiki ingest: docs/notes.md, atris/atris.md');
  assert.equal(prompt.includes('.atris/presidio'), false);
  assert.equal(/\b20\d{2}-\d{2}-\d{2}\b/.test(prompt), false);
});

test('buildIngestPrompt switches roots only for private mode and keeps raw spacing in the read step', () => {
  const source = 'docs/a.md   docs/b.md';
  const publicPrompt = buildIngestPrompt(source, 'local');
  const privatePrompt = buildIngestPrompt(source, 'private');

  assert.strictEqual(publicPrompt, buildIngestPrompt(source));
  assert.strictEqual(publicPrompt, expectedPrompt(source, 'docs/a.md, docs/b.md', 'atris/wiki'));
  assert.strictEqual(privatePrompt, expectedPrompt(source, 'docs/a.md, docs/b.md', '.atris/presidio'));
  assert.match(publicPrompt, /1\. Read every source in: docs\/a\.md   docs\/b\.md/);
  assert.match(privatePrompt, /1\. Read every source in: docs\/a\.md   docs\/b\.md/);
  assert.equal(privatePrompt.includes('atris/wiki'), false);
  assert.equal(publicPrompt.includes('.atris/presidio'), false);
});

test('buildIngestPrompt leaves an empty source blank and rejects a non-string', () => {
  const blank = buildIngestPrompt('');
  const whitespace = buildIngestPrompt(' \t ');

  assert.strictEqual(blank, expectedPrompt('', '', 'atris/wiki'));
  assert.strictEqual(whitespace, expectedPrompt(' \t ', '', 'atris/wiki'));
  assert.strictEqual(blank.split('\n')[0], 'Atris wiki ingest: ');
  assert.match(blank, /1\. Read every source in: \n/);
  assert.match(whitespace, /1\. Read every source in:  \t \n/);

  for (const bad of [undefined, null, 0]) {
    assert.throws(() => buildIngestPrompt(bad), TypeError);
  }
});
}

// ---- test/wiki--find-stale-wiki-pages.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { findStaleWikiPages } = require('../lib/wiki');

// Source mtimes are set by hand so no result depends on the clock or the
// local time zone. OLD and NEW sit years either side of last_compiled.
const COMPILED = '2020-06-15';
const OLD = new Date(Date.UTC(2010, 0, 1, 12));
const NEW = new Date(Date.UTC(2030, 0, 1, 12));

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-stale-wiki-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeAt(root, rel, content, mtime) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  if (mtime) fs.utimesSync(full, mtime, mtime);
  return full;
}

function writePage(root, rel, frontmatterLines, body = 'page body') {
  const fm = frontmatterLines === null ? '' : `---\n${frontmatterLines.join('\n')}\n---\n\n`;
  return writeAt(root, rel, `${fm}${body}\n`);
}

function byPage(items) {
  return items.slice().sort((a, b) => a.page.localeCompare(b.page));
}

test('returns an empty list when there is no wiki or the wiki has no pages', (t) => {
  const root = makeRoot(t);
  assert.deepStrictEqual(findStaleWikiPages(root), []);

  fs.mkdirSync(path.join(root, 'atris', 'wiki', 'concepts'), { recursive: true });
  assert.deepStrictEqual(findStaleWikiPages(root), []);
  assert.deepStrictEqual(findStaleWikiPages(root, 'private'), []);
});

test('pages with no usable sources are never stale', (t) => {
  const root = makeRoot(t);
  writePage(root, 'atris/wiki/concepts/no-frontmatter.md', null);
  writePage(root, 'atris/wiki/concepts/no-sources.md', ['type: concept', `last_compiled: ${COMPILED}`]);
  writePage(root, 'atris/wiki/concepts/empty-sources.md', ['sources:', `last_compiled: ${COMPILED}`]);
  // A bare string is not an array, so it counts as no sources.
  writePage(root, 'atris/wiki/concepts/string-sources.md', ['sources: ghost/missing.md', `last_compiled: ${COMPILED}`]);

  assert.deepStrictEqual(findStaleWikiPages(root), []);
});

test('reports a page with sources but no last_compiled, naming the first source', (t) => {
  const root = makeRoot(t);
  writeAt(root, 'notes/a.md', 'a', OLD);
  writeAt(root, 'notes/b.md', 'b', OLD);
  writePage(root, 'atris/wiki/systems/uncompiled.md', ['sources:', '  - notes/a.md', '  - notes/b.md']);

  assert.deepStrictEqual(findStaleWikiPages(root), [
    {
      page: 'atris/wiki/systems/uncompiled.md',
      staleSource: 'notes/a.md',
      reason: 'missing last_compiled',
    },
  ]);
});

test('reports a source file that no longer exists', (t) => {
  const root = makeRoot(t);
  writeAt(root, 'notes/kept.md', 'kept', OLD);
  writePage(root, 'atris/wiki/people/ada.md', [
    'sources: [notes/kept.md, notes/gone.md]',
    `last_compiled: ${COMPILED}`,
  ]);

  assert.deepStrictEqual(findStaleWikiPages(root), [
    {
      page: 'atris/wiki/people/ada.md',
      staleSource: 'notes/gone.md',
      reason: 'missing source',
    },
  ]);
});

test('reports the source that changed after last_compiled and skips fresh ones', (t) => {
  const root = makeRoot(t);
  writeAt(root, 'notes/fresh.md', 'fresh', OLD);
  writeAt(root, 'notes/changed.md', 'changed', NEW);
  writeAt(root, 'notes/untouched.md', 'untouched', OLD);

  writePage(root, 'atris/wiki/concepts/stale.md', [
    'sources:',
    '  - notes/fresh.md',
    '  - notes/changed.md',
    `last_compiled: ${COMPILED}`,
  ]);
  writePage(root, 'atris/wiki/concepts/current.md', [
    'sources:',
    '  - notes/fresh.md',
    '  - notes/untouched.md',
    `last_compiled: ${COMPILED}`,
  ]);

  assert.deepStrictEqual(findStaleWikiPages(root), [
    {
      page: 'atris/wiki/concepts/stale.md',
      staleSource: 'notes/changed.md',
      reason: 'source newer than last_compiled',
    },
  ]);
});

test('a page gets at most one entry even when several sources are stale', (t) => {
  const root = makeRoot(t);
  writeAt(root, 'notes/one.md', 'one', NEW);
  writeAt(root, 'notes/two.md', 'two', NEW);
  writePage(root, 'atris/wiki/concepts/double.md', [
    'sources: [notes/one.md, notes/two.md, notes/never-checked.md]',
    `last_compiled: ${COMPILED}`,
  ]);

  const result = findStaleWikiPages(root);
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].staleSource, 'notes/one.md');
  assert.strictEqual(result[0].reason, 'source newer than last_compiled');
});

test('last_compiled covers the whole local day it names', (t) => {
  const root = makeRoot(t);
  writePage(root, 'atris/wiki/concepts/edge.md', ['sources: [notes/edge.md]', `last_compiled: ${COMPILED}`]);

  // Local-time constructors keep the comparison the same in every time zone.
  writeAt(root, 'notes/edge.md', 'x', new Date(2020, 5, 15, 12, 0, 0));
  assert.deepStrictEqual(findStaleWikiPages(root), []);

  writeAt(root, 'notes/edge.md', 'x', new Date(2020, 5, 15, 23, 59, 0));
  assert.deepStrictEqual(findStaleWikiPages(root), []);

  writeAt(root, 'notes/edge.md', 'x', new Date(2020, 5, 16, 0, 0, 30));
  const result = findStaleWikiPages(root);
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].reason, 'source newer than last_compiled');
});

test('urls and external system labels are not treated as local files', (t) => {
  const root = makeRoot(t);
  writePage(root, 'atris/wiki/systems/external.md', [
    'sources:',
    '  - https://example.com/spec.md',
    '  - hubspot',
    '  - chorus',
    '  - chorus/calls/123',
    '  - greenhouse/jobs.md',
    `last_compiled: ${COMPILED}`,
  ]);

  assert.deepStrictEqual(findStaleWikiPages(root), []);
});

test('context/ and team/ sources resolve under atris/ when the file is there', (t) => {
  const root = makeRoot(t);
  writeAt(root, 'atris/context/old-brief.md', 'old', OLD);
  writeAt(root, 'atris/context/new-brief.md', 'new', NEW);
  writeAt(root, 'atris/team/lead/MEMBER.md', 'member', NEW);

  writePage(root, 'atris/wiki/briefs/fresh.md', ['sources: [context/old-brief.md]', `last_compiled: ${COMPILED}`]);
  writePage(root, 'atris/wiki/briefs/stale-context.md', ['sources: [context/new-brief.md]', `last_compiled: ${COMPILED}`]);
  writePage(root, 'atris/wiki/briefs/stale-team.md', ['sources: [team/lead/MEMBER.md]', `last_compiled: ${COMPILED}`]);
  // Not under atris/context, so it falls back to <root>/context/... which is absent.
  writePage(root, 'atris/wiki/briefs/absent.md', ['sources: [context/nowhere.md]', `last_compiled: ${COMPILED}`]);

  const result = byPage(findStaleWikiPages(root));
  assert.deepStrictEqual(result, [
    { page: 'atris/wiki/briefs/absent.md', staleSource: 'context/nowhere.md', reason: 'missing source' },
    { page: 'atris/wiki/briefs/stale-context.md', staleSource: 'context/new-brief.md', reason: 'source newer than last_compiled' },
    { page: 'atris/wiki/briefs/stale-team.md', staleSource: 'team/lead/MEMBER.md', reason: 'source newer than last_compiled' },
  ]);
});

test('absolute source paths are checked as given', (t) => {
  const root = makeRoot(t);
  const fresh = writeAt(root, 'elsewhere/fresh.md', 'fresh', OLD);
  const changed = writeAt(root, 'elsewhere/changed.md', 'changed', NEW);
  const missing = path.join(root, 'elsewhere', 'missing.md');

  writePage(root, 'atris/wiki/people/abs-fresh.md', [`sources: [${fresh}]`, `last_compiled: ${COMPILED}`]);
  writePage(root, 'atris/wiki/people/abs-changed.md', [`sources: [${changed}]`, `last_compiled: ${COMPILED}`]);
  writePage(root, 'atris/wiki/people/abs-missing.md', [`sources: [${missing}]`, `last_compiled: ${COMPILED}`]);

  assert.deepStrictEqual(byPage(findStaleWikiPages(root)), [
    { page: 'atris/wiki/people/abs-changed.md', staleSource: changed, reason: 'source newer than last_compiled' },
    { page: 'atris/wiki/people/abs-missing.md', staleSource: missing, reason: 'missing source' },
  ]);
});

test('only pages in the four content folders are scanned, and nested pages keep their path', (t) => {
  const root = makeRoot(t);
  writeAt(root, 'notes/changed.md', 'changed', NEW);
  const fm = ['sources: [notes/changed.md]', `last_compiled: ${COMPILED}`];

  writePage(root, 'atris/wiki/people/top.md', fm);
  writePage(root, 'atris/wiki/systems/deep/er/nested.md', fm);
  // Ignored: wrong folder, wiki root file, and a non-markdown file.
  writePage(root, 'atris/wiki/index.md', fm);
  writePage(root, 'atris/wiki/other/stray.md', fm);
  writeAt(root, 'atris/wiki/concepts/notes.txt', `---\n${fm.join('\n')}\n---\n`);

  assert.deepStrictEqual(byPage(findStaleWikiPages(root)), [
    { page: 'atris/wiki/people/top.md', staleSource: 'notes/changed.md', reason: 'source newer than last_compiled' },
    { page: 'atris/wiki/systems/deep/er/nested.md', staleSource: 'notes/changed.md', reason: 'source newer than last_compiled' },
  ]);
});

test('private mode reads .atris/presidio and public mode does not see it', (t) => {
  const root = makeRoot(t);
  writeAt(root, 'notes/changed.md', 'changed', NEW);
  const fm = ['sources: [notes/changed.md]', `last_compiled: ${COMPILED}`];
  writePage(root, '.atris/presidio/concepts/secret.md', fm);
  writePage(root, 'atris/wiki/concepts/shared.md', fm);

  assert.deepStrictEqual(findStaleWikiPages(root, 'private'), [
    { page: '.atris/presidio/concepts/secret.md', staleSource: 'notes/changed.md', reason: 'source newer than last_compiled' },
  ]);
  assert.deepStrictEqual(findStaleWikiPages(root), [
    { page: 'atris/wiki/concepts/shared.md', staleSource: 'notes/changed.md', reason: 'source newer than last_compiled' },
  ]);
  assert.deepStrictEqual(findStaleWikiPages(root, 'public'), findStaleWikiPages(root));
});
}

// ---- test/wish-store--stamp-iso.test.js ----
{
const { stampIso } = require('../lib/wish-store');

// stampIso reads the clock with a bare `new Date()`, so pin the clock to a
// fixed instant for every exact-value assert and restore it afterwards.
function withFixedClock(ms, fn) {
  const RealDate = global.Date;
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(ms);
      else super(...args);
    }
    static now() {
      return ms;
    }
  }
  global.Date = FixedDate;
  try {
    return fn();
  } finally {
    global.Date = RealDate;
  }
}

test('stampIso returns a UTC ISO string with milliseconds and a Z suffix', () => {
  const out = stampIso();
  assert.strictEqual(typeof out, 'string');
  assert.match(out, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.strictEqual(new Date(out).toISOString(), out);
});

test('stampIso formats a fixed instant exactly', () => {
  const out = withFixedClock(Date.UTC(2026, 0, 2, 3, 4, 5, 678), () => stampIso());
  assert.strictEqual(out, '2026-01-02T03:04:05.678Z');
});

test('stampIso handles the epoch and zero-pads small milliseconds', () => {
  assert.strictEqual(withFixedClock(0, () => stampIso()), '1970-01-01T00:00:00.000Z');
  assert.strictEqual(withFixedClock(5, () => stampIso()), '1970-01-01T00:00:00.005Z');
});

test('stampIso keeps the last millisecond of a leap day and rolls over after it', () => {
  const leapEnd = Date.UTC(2024, 1, 29, 23, 59, 59, 999);
  assert.strictEqual(withFixedClock(leapEnd, () => stampIso()), '2024-02-29T23:59:59.999Z');
  assert.strictEqual(withFixedClock(leapEnd + 1, () => stampIso()), '2024-03-01T00:00:00.000Z');
});

test('stampIso ignores any arguments and reads only the clock', () => {
  const ms = Date.UTC(2025, 5, 15, 12, 0, 0, 1);
  const out = withFixedClock(ms, () => stampIso('1999-12-31T00:00:00.000Z', 42));
  assert.strictEqual(out, '2025-06-15T12:00:00.001Z');
});

test('stampIso throws a RangeError when the clock reads an invalid time', () => {
  assert.throws(() => withFixedClock(NaN, () => stampIso()), RangeError);
});

test('the fixed-clock helper puts the real Date back, even after a throw', () => {
  const RealDate = global.Date;
  withFixedClock(0, () => stampIso());
  assert.strictEqual(global.Date, RealDate);
  assert.throws(() => withFixedClock(NaN, () => stampIso()), RangeError);
  assert.strictEqual(global.Date, RealDate);
});
}

// ---- test/x-post-check--normalize-text.test.js ----
{
const { normalizeText } = require('../lib/x-post-check');

test('lowercases and drops punctuation from plain text', () => {
  assert.strictEqual(normalizeText('Hello, World!'), 'hello world');
  assert.strictEqual(normalizeText('Price: $5.00 #tag @user'), 'price 5 00 tag user');
  assert.strictEqual(normalizeText('state-of-the-art'), 'state of the art');
});

test('collapses runs of whitespace and trims the ends', () => {
  assert.strictEqual(normalizeText('  Many   spaces\n\tand\ttabs  '), 'many spaces and tabs');
});

test('removes urls but keeps the words around them', () => {
  assert.strictEqual(normalizeText('Check https://example.com/a?b=1 now'), 'check now');
  assert.strictEqual(normalizeText('http://a.co https://b.co'), '');
});

test('decodes html entities before cleaning', () => {
  assert.strictEqual(
    normalizeText('Tom &amp; Jerry &lt;3 &gt; &quot;hi&quot; it&#39;s'),
    'tom jerry 3 hi its',
  );
});

test('strips apostrophes and backticks without splitting the word', () => {
  assert.strictEqual(
    normalizeText('Don’t stop ‘now’ it\'s `ok`'),
    'dont stop now its ok',
  );
});

test('keeps letters from other languages', () => {
  assert.strictEqual(
    normalizeText('東京は 晴れ! Mañana será'),
    '東京は 晴れ mañana será',
  );
  assert.strictEqual(normalizeText('Ünïcödé ÀÉ'), 'ünïcödé àé');
});

test('returns an empty string when nothing readable is left', () => {
  assert.strictEqual(normalizeText(''), '');
  assert.strictEqual(normalizeText('   '), '');
  assert.strictEqual(normalizeText('!!! ??? ...'), '');
});

test('turns a non-string input into its text form', () => {
  assert.strictEqual(normalizeText(42), '42');
});

test('is stable when run on its own output', () => {
  const once = normalizeText('Shipped &amp; live! https://x.com/a/status/12345 It’s done.');
  assert.strictEqual(once, 'shipped live its done');
  assert.strictEqual(normalizeText(once), once);
});
}

// ---- test/autoland--stale-heartbeat-landing.test.js ----
{
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  STALE_HEARTBEAT_LANDING,
  certifiedWorkLandsPhrase,
  whenAutolandLands,
} = require('../lib/autoland');

// STALE_HEARTBEAT_LANDING is a string, not a function. It is only ever shown
// through whenAutolandLands and certifiedWorkLandsPhrase, which pick it when
// no recent tick receipt exists. These tests use a temp folder and never
// depend on the clock: a missing or ancient receipt is stale on any day.
function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'autoland-stale-'));
}

test('STALE_HEARTBEAT_LANDING is the exact sentence users see when the heartbeat is down', () => {
  assert.equal(
    STALE_HEARTBEAT_LANDING,
    'once the hourly heartbeat runs (start one with atris autoland tick)',
  );
});

test('a workspace with no tick receipts lands work via the stale sentence', () => {
  const root = tempRoot();
  try {
    assert.equal(whenAutolandLands(root), STALE_HEARTBEAT_LANDING);
    assert.equal(
      certifiedWorkLandsPhrase(root),
      `certified work lands ${STALE_HEARTBEAT_LANDING}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('edge cases still fall back to the stale sentence: no runs folder, no receipt files, or only an old receipt', () => {
  const root = tempRoot();
  try {
    const missingRoot = path.join(root, 'does-not-exist');
    assert.equal(whenAutolandLands(missingRoot), STALE_HEARTBEAT_LANDING);

    const runsDir = path.join(root, 'atris', 'runs');
    fs.mkdirSync(runsDir, { recursive: true });

    // Empty runs folder: nothing to read, so no proof the loop is alive.
    assert.equal(whenAutolandLands(root), STALE_HEARTBEAT_LANDING);

    // A file that is not a tick receipt does not count as a heartbeat.
    fs.writeFileSync(path.join(runsDir, 'notes.json'), '{}');
    assert.equal(whenAutolandLands(root), STALE_HEARTBEAT_LANDING);

    // A real receipt, but dated 2001. Its age is far past the two-hour
    // window on any clock, so it must still read as stale.
    const receipt = path.join(runsDir, 'autoland-tick-2001-01-01.json');
    fs.writeFileSync(receipt, '{}');
    const oldStamp = new Date('2001-01-01T00:00:00Z');
    fs.utimesSync(receipt, oldStamp, oldStamp);
    assert.equal(whenAutolandLands(root), STALE_HEARTBEAT_LANDING);
    assert.equal(
      certifiedWorkLandsPhrase(root),
      `certified work lands ${STALE_HEARTBEAT_LANDING}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/daily-log--master-note.test.js ----
{
const { MASTER_NOTE } = require('../lib/daily-log');

// MASTER_NOTE is a RegExp, not a function. It decides which task notes are
// escalated from the member log up to the master journal.

test('MASTER_NOTE matches each escalation keyword followed by a colon or dash', () => {
  const escalated = [
    'decision: use sqlite for the task store',
    'decided - keep the member log gitignored',
    'milestone: parser passes all fixtures',
    'handoff: review is with codex now',
    'shipped: the release tag is pushed',
    'launched: the new login flow is live',
    'landed: lane 4 merged into master',
    'blocked: waiting on a key rotation',
  ];
  for (const note of escalated) {
    assert.equal(MASTER_NOTE.test(note), true, `expected escalation: ${note}`);
  }
});

test('MASTER_NOTE matches keywords regardless of case and spacing before the separator', () => {
  assert.equal(MASTER_NOTE.test('SHIPPED: the build is out'), true);
  assert.equal(MASTER_NOTE.test('Decision : pick the simpler path'), true);
  assert.equal(MASTER_NOTE.test('Blocked-on review'), true);
});

test('MASTER_NOTE leaves ordinary progress notes in the member log', () => {
  const stayInMemberLog = [
    'checked the test output and kept going',
    'decisions: a plural is not the keyword',
    'decision without a separator',
    'we shipped: this is mid-sentence, not a lead',
    'landed on a bug in the parser',
    'handoffs: none today',
  ];
  for (const note of stayInMemberLog) {
    assert.equal(MASTER_NOTE.test(note), false, `expected no escalation: ${note}`);
  }
});

test('MASTER_NOTE rejects empty input, since callers pass String(note || "")', () => {
  assert.equal(MASTER_NOTE.test(''), false);
  assert.equal(MASTER_NOTE.test('   '), false);
});

test('MASTER_NOTE only looks at the start of a note, not later lines', () => {
  assert.equal(MASTER_NOTE.test('progress so far\nshipped: the fix'), false);
});

test('MASTER_NOTE gives the same answer on repeated calls, so it must not carry the g flag', () => {
  assert.equal(MASTER_NOTE.global, false);
  assert.equal(MASTER_NOTE.test('shipped: first call'), true);
  assert.equal(MASTER_NOTE.test('shipped: second call'), true);
});
}

// ---- test/daily-log--member-slug.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { memberSlug } = require('../lib/daily-log');

// memberSlug only reads the disk under the root it is given, so each test
// builds its own throwaway workspace in the OS temp dir and never touches HOME.
function makeWorkspace(members) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-member-slug-'));
  for (const [slug, withMemberFile] of Object.entries(members)) {
    const dir = path.join(root, 'atris', 'team', slug);
    fs.mkdirSync(dir, { recursive: true });
    if (withMemberFile) fs.writeFileSync(path.join(dir, 'MEMBER.md'), `# ${slug}\n`, 'utf8');
  }
  return root;
}

test('memberSlug returns the trimmed slug when the member has a MEMBER.md', () => {
  const root = makeWorkspace({ ada: true, 'web.dev_2-x': true });
  try {
    assert.strictEqual(memberSlug(root, 'ada'), 'ada');
    assert.strictEqual(memberSlug(root, '  ada\t'), 'ada');
    assert.strictEqual(memberSlug(root, 'web.dev_2-x'), 'web.dev_2-x');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('memberSlug returns null for unknown, unsafe, or empty names', () => {
  const root = makeWorkspace({ ada: true, bare: false });
  try {
    // A well-formed name with no team folder is unknown.
    assert.strictEqual(memberSlug(root, 'ghost'), null);
    // A team folder with no MEMBER.md does not count as a member.
    assert.strictEqual(memberSlug(root, 'bare'), null);
    // Path-shaped names are rejected by the character check, even though
    // this path would resolve to the real ada/MEMBER.md on disk.
    assert.strictEqual(memberSlug(root, '../team/ada'), null);
    assert.strictEqual(memberSlug(root, 'ada/../ada'), null);
    assert.strictEqual(memberSlug(root, 'ada evil'), null);
    // Empty and missing input never reach the disk check.
    assert.strictEqual(memberSlug(root, ''), null);
    assert.strictEqual(memberSlug(root, '   '), null);
    assert.strictEqual(memberSlug(root, undefined), null);
    assert.strictEqual(memberSlug(root, null), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/deck-from-md--parse-front-matter.test.js ----
{
const { parseFrontMatter } = require('../lib/deck-from-md');

test('parseFrontMatter extracts known keys and splits body on standard markdown', () => {
  const md = [
    '---',
    'theme: terminal',
    'brand: "Atris Core"',
    'accent: \'#10b981\'',
    '---',
    '# Pitch Deck',
    '',
    'Body content goes here.',
  ].join('\n');

  const { body, fm } = parseFrontMatter(md);

  assert.deepStrictEqual(fm, {
    theme: 'terminal',
    brand: 'Atris Core',
    accent: '#10b981',
  });
  assert.strictEqual(body, '# Pitch Deck\n\nBody content goes here.');
});

test('parseFrontMatter handles case-insensitivity, CRLF, and ignores extra fields', () => {
  const md = '---\r\nTHEME: paper\r\nAuthor: Jane Doe\r\nBRAND: "Acme"\r\nACCENT: teal\r\ninvalid_line_without_colon\r\n---\r\n## Section 1\r\n';

  const { body, fm } = parseFrontMatter(md);

  assert.deepStrictEqual(fm, {
    theme: 'paper',
    brand: 'Acme',
    accent: 'teal',
  });
  assert.strictEqual(body, '## Section 1\r\n');
});

test('parseFrontMatter returns null values and full body when front matter is missing or empty', () => {
  const empty = parseFrontMatter('');
  assert.deepStrictEqual(empty.fm, { theme: null, brand: null, accent: null });
  assert.strictEqual(empty.body, '');

  const noFrontMatter = '# Just a heading\n\nNo front matter block here.';
  const resNoFm = parseFrontMatter(noFrontMatter);
  assert.deepStrictEqual(resNoFm.fm, { theme: null, brand: null, accent: null });
  assert.strictEqual(resNoFm.body, noFrontMatter);

  const unclosed = '---\ntheme: terminal\n# Unclosed front matter';
  const resUnclosed = parseFrontMatter(unclosed);
  assert.deepStrictEqual(resUnclosed.fm, { theme: null, brand: null, accent: null });
  assert.strictEqual(resUnclosed.body, unclosed);
});
}

// ---- test/engine-resource--error-reason.test.js ----
{
const { errorReason } = require('../lib/engine-resource');

test('error reason is the first line of the error, trimmed', () => {
  assert.equal(errorReason({ error: 'engine could not start\nstack frame one\nstack frame two' }), 'engine could not start');
  assert.equal(errorReason({ error: '  spaced reason  \nmore' }), 'spaced reason');
});

test('error reason skips blank lines before the first real line', () => {
  assert.equal(errorReason({ error: '\n   \n\t\nreal failure detail\nignored tail' }), 'real failure detail');
});

test('error reason caps at 200 characters', () => {
  const long = `x${'y'.repeat(300)}`;
  const reason = errorReason({ error: long });
  assert.equal(reason.length, 200);
  assert.equal(reason, long.slice(0, 200));
});

test('error reason is empty for missing or non-string errors', () => {
  assert.equal(errorReason(null), '');
  assert.equal(errorReason(undefined), '');
  assert.equal(errorReason({}), '');
  assert.equal(errorReason({ error: 42 }), '');
  assert.equal(errorReason({ error: '' }), '');
  assert.equal(errorReason({ error: '   \n  \n\t ' }), '');
});
}

// ---- test/first-minute--shipped-human-starter.test.js ----
{
const { shippedHumanStarter } = require('../lib/first-minute');

const starter = (extra = {}) => ({
  title: 'build a landing page',
  status: 'done',
  metadata: { source: 'context_gatherer' },
  ...extra,
});

test('shippedHumanStarter returns the done human starter task', () => {
  const done = starter({ title: 'ship the onboarding want', updated_at: 1000 });
  const result = shippedHumanStarter([done]);
  assert.strictEqual(result, done);
});

test('shippedHumanStarter recognizes onboarding tag as a human starter', () => {
  const done = { title: 'tagged want', status: 'done', tag: 'onboarding', updated_at: 500 };
  assert.strictEqual(shippedHumanStarter([done]), done);
});

test('shippedHumanStarter returns the newest done starter when several shipped', () => {
  const older = starter({ title: 'first want', updated_at: 1000 });
  const newer = starter({ title: 'second want', updated_at: 3000 });
  const middle = starter({ title: 'middle want', created_at: 2000 });
  const result = shippedHumanStarter([older, newer, middle]);
  assert.strictEqual(result, newer);
});

test('shippedHumanStarter returns null when a starter is still actionable', () => {
  const done = starter({ title: 'shipped want', updated_at: 1000 });
  for (const status of ['open', 'claimed', 'review']) {
    const live = starter({ title: 'live want', status, updated_at: 2000 });
    assert.strictEqual(shippedHumanStarter([done, live]), null, `expected null with status ${status}`);
  }
});

test('shippedHumanStarter returns null for empty, non-array, and non-starter input', () => {
  assert.strictEqual(shippedHumanStarter([]), null);
  assert.strictEqual(shippedHumanStarter(null), null);
  assert.strictEqual(shippedHumanStarter(undefined), null);
  assert.strictEqual(shippedHumanStarter('not an array'), null);

  const seedDone = { title: 'Generate MAP.md', status: 'done', metadata: { source: 'init_seed' }, updated_at: 1000 };
  const plainDone = { title: 'ordinary task', status: 'done', updated_at: 2000 };
  assert.strictEqual(shippedHumanStarter([seedDone, plainDone]), null);
});
}

// ---- test/inspect-fields--read-fields-flag.test.js ----
{
const { readFieldsFlag } = require('../lib/inspect-fields');

test('readFieldsFlag returns the parsed field list after the default --fields flag', () => {
  assert.deepStrictEqual(
    readFieldsFlag(['task-1', '--fields', 'status,title', '--json']),
    { fields: ['status', 'title'] },
  );
  assert.deepStrictEqual(
    readFieldsFlag(['--fields', 'review']),
    { fields: ['review'] },
  );
});

test('readFieldsFlag trims, lowercases, and drops empty entries from the list', () => {
  assert.deepStrictEqual(
    readFieldsFlag(['--fields', ' Status , ,TITLE,']),
    { fields: ['status', 'title'] },
  );
});

test('readFieldsFlag returns null when the flag is absent', () => {
  assert.strictEqual(readFieldsFlag(['task-1', '--json']), null);
  assert.strictEqual(readFieldsFlag([]), null);
});

test('readFieldsFlag reports an error when the flag has no value', () => {
  assert.deepStrictEqual(
    readFieldsFlag(['task-1', '--fields']),
    { error: '--fields requires a comma-separated field list' },
  );
  assert.deepStrictEqual(
    readFieldsFlag(['--fields', '--json']),
    { error: '--fields requires a comma-separated field list' },
  );
  assert.deepStrictEqual(
    readFieldsFlag(['--fields', '']),
    { error: '--fields requires a comma-separated field list' },
  );
});

test('readFieldsFlag reports an error when the value holds no field names', () => {
  assert.deepStrictEqual(
    readFieldsFlag(['--fields', ' , ,']),
    { error: '--fields requires at least one field' },
  );
});

test('readFieldsFlag uses the flag name it is given in its error messages', () => {
  assert.deepStrictEqual(
    readFieldsFlag(['--only', 'a,b'], '--only'),
    { fields: ['a', 'b'] },
  );
  assert.deepStrictEqual(
    readFieldsFlag(['--only'], '--only'),
    { error: '--only requires a comma-separated field list' },
  );
  assert.strictEqual(readFieldsFlag(['--fields', 'a'], '--only'), null);
});
}

// ---- test/mail--render-inboxes.test.js ----
{
// renderInboxes is a pure function: it turns rows into text and touches no
// files, env vars, clock, or network. Requiring commands/mail loads the API
// helpers, but they only read env inside functions, so nothing here depends
// on this machine.
const { renderInboxes } = require('../commands/mail');

const EMPTY_HINT = 'No agent inboxes yet. Hiring an agent makes one: atris hire "<name>" --job "<idea>"';

test('renderInboxes lists each address with its display name in parentheses, one per line', () => {
  const rows = [
    { id: 'ib_1', email_address: 'scout@atrismail.com', display_name: 'Scout' },
    { id: 'ib_2', email_address: 'writer@atrismail.com', display_name: 'Ada Writer' },
  ];
  const out = renderInboxes(rows);
  assert.strictEqual(out, 'scout@atrismail.com  (Scout)\nwriter@atrismail.com  (Ada Writer)');
  assert.ok(!out.includes('ib_1'), 'the inbox id is not shown');
});

test('renderInboxes drops the parentheses when display_name is missing, empty, or null', () => {
  const rows = [
    { id: 'ib_3', email_address: 'bare@atrismail.com' },
    { id: 'ib_4', email_address: 'blank@atrismail.com', display_name: '' },
    { id: 'ib_5', email_address: 'null@atrismail.com', display_name: null },
  ];
  assert.strictEqual(
    renderInboxes(rows),
    'bare@atrismail.com\nblank@atrismail.com\nnull@atrismail.com',
  );
});

test('renderInboxes returns the hire hint for an empty list and for no argument', () => {
  assert.strictEqual(renderInboxes([]), EMPTY_HINT);
  assert.strictEqual(renderInboxes(), EMPTY_HINT);
});
}

// ---- test/manifest--is-ignored-sync-path.test.js ----
{
const { isIgnoredSyncPath } = require('../lib/manifest');

test('ignores excluded path components while keeping ordinary files', () => {
  for (const filePath of ['src/index.js', '/docs/readme.md', 'src/building.js', 'node_modules-extra/index.js']) {
    assert.strictEqual(isIgnoredSyncPath(filePath), false, filePath);
  }
  for (const filePath of ['node_modules/pkg/index.js', '/src/dist/main.js', 'coverage', 'Library/preferences.txt', 'src/.git/config']) {
    assert.strictEqual(isIgnoredSyncPath(filePath), true, filePath);
  }
});

test('normalizes separators and distinguishes hidden directories from dotfiles', () => {
  assert.strictEqual(isIgnoredSyncPath('src\\node_modules\\pkg\\index.js'), true);
  assert.strictEqual(isIgnoredSyncPath('\\.github\\workflows\\ci.yml'), false);
  assert.strictEqual(isIgnoredSyncPath('//src///.private//file.txt'), true);
  assert.strictEqual(isIgnoredSyncPath('.github/workflows/ci.yml'), false);
  assert.strictEqual(isIgnoredSyncPath('.github/.private/file.txt'), true);
  assert.strictEqual(isIgnoredSyncPath('.github-extra/workflows/ci.yml'), true);
  assert.strictEqual(isIgnoredSyncPath('src/.env'), false);
  assert.strictEqual(isIgnoredSyncPath('.private'), false);
  assert.strictEqual(isIgnoredSyncPath('.private/file.txt'), true);
});

test('empty and missing paths contain no ignored components', () => {
  assert.strictEqual(isIgnoredSyncPath(), false);
  for (const filePath of ['', null, undefined, '/', '\\', '///']) {
    assert.strictEqual(isIgnoredSyncPath(filePath), false);
  }
});
}

// ---- test/pack-capabilities--build-claude-capability-args.test.js ----
{
const { buildClaudeCapabilityArgs } = require('../lib/pack-capabilities');

function settingsFromArgs(args) {
  const index = args.indexOf('--settings');
  assert.notStrictEqual(index, -1, 'expected a --settings flag in the argv list');
  return JSON.parse(args[index + 1]);
}

test('buildClaudeCapabilityArgs returns [] for non-enforced policies', () => {
  assert.deepStrictEqual(buildClaudeCapabilityArgs(null), []);
  assert.deepStrictEqual(buildClaudeCapabilityArgs(undefined), []);
  assert.deepStrictEqual(buildClaudeCapabilityArgs({ status: 'legacy' }), []);
  assert.deepStrictEqual(buildClaudeCapabilityArgs({ status: 'invalid', reason: 'x' }), []);
});

test('buildClaudeCapabilityArgs emits a bounded argv for an enforced policy', () => {
  const policy = { status: 'enforced', tools: ['Read', 'Glob', 'Grep', 'Skill'] };
  const args = buildClaudeCapabilityArgs(policy, { hookScript: '/tmp/fake-hook.js' });

  assert.strictEqual(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep,Skill');
  assert.strictEqual(args[args.indexOf('--permission-mode') + 1], 'default');
  assert.ok(args.includes('--no-chrome'));
  assert.ok(!args.includes('--no-session-persistence'));
  assert.strictEqual(args[args.indexOf('--setting-sources') + 1], '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.deepStrictEqual(
    JSON.parse(args[args.indexOf('--mcp-config') + 1]),
    { mcpServers: {} },
  );

  const settings = settingsFromArgs(args);
  assert.strictEqual(settings.disableAllHooks, false);
  assert.strictEqual(settings.disableSkillShellExecution, true);
  assert.strictEqual(settings.permissions.defaultMode, 'default');
  assert.strictEqual(settings.permissions.disableBypassPermissionsMode, 'disable');
  assert.strictEqual(settings.permissions.disableAutoMode, 'disable');
  assert.ok(!('deny' in settings.permissions));
  assert.ok(!('allow' in settings.permissions));
});

test('buildClaudeCapabilityArgs wires all four hook phases to the hook script', () => {
  const policy = { status: 'enforced', tools: ['Read'] };
  const settings = settingsFromArgs(
    buildClaudeCapabilityArgs(policy, { hookScript: '/tmp/fake-hook.js' }),
  );
  const hooks = settings.hooks;
  for (const phase of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SessionEnd']) {
    assert.ok(Array.isArray(hooks[phase]), `missing hook block for ${phase}`);
    assert.strictEqual(hooks[phase][0].hooks[0].type, 'command');
    assert.ok(
      hooks[phase][0].hooks[0].command.includes('/tmp/fake-hook.js'),
      `${phase} hook command does not reference the hook script`,
    );
  }
  assert.ok(hooks.PreToolUse[0].hooks[0].command.endsWith(' pre'));
  assert.ok(hooks.PostToolUse[0].hooks[0].command.endsWith(' used'));
  assert.ok(hooks.PostToolUseFailure[0].hooks[0].command.endsWith(' failed'));
  assert.ok(hooks.SessionEnd[0].hooks[0].command.endsWith(' session-end'));
});

test('buildClaudeCapabilityArgs trust mode adds allow list, deny rules, and non-interactive flag', () => {
  const policy = { status: 'enforced', tools: ['Read', 'Grep'] };
  const userDenyRules = ['Bash(rm *)', 'Read(./.env)'];
  const args = buildClaudeCapabilityArgs(policy, {
    trust: true,
    userDenyRules,
    nonInteractive: true,
    hookScript: '/tmp/fake-hook.js',
  });

  assert.strictEqual(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(args.includes('--no-session-persistence'));

  const settings = settingsFromArgs(args);
  assert.strictEqual(settings.permissions.defaultMode, 'dontAsk');
  assert.deepStrictEqual(settings.permissions.deny, userDenyRules);
  assert.deepStrictEqual(settings.permissions.allow, ['Read', 'Grep']);
});

test('buildClaudeCapabilityArgs ignores a non-array userDenyRules value', () => {
  const policy = { status: 'enforced', tools: ['Read'] };
  const settings = settingsFromArgs(
    buildClaudeCapabilityArgs(policy, { userDenyRules: 'Bash(rm *)' }),
  );
  assert.ok(!('deny' in settings.permissions));
});
}

// ---- test/pack-capabilities--confirm-pack-recovery-claim.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  claimPackRecoveryParent,
  confirmPackRecoveryClaim,
} = require('../lib/pack-capabilities');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-recovery-claim-test-'));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('confirmPackRecoveryClaim records the child receipt on a real claim', () => {
  const dir = makeTempDir();
  try {
    const parentReceipt = path.join(dir, 'parent.json');
    const childReceipt = path.join(dir, 'child.json');
    const claimPath = claimPackRecoveryParent(parentReceipt, 'run-parent-1');
    const before = readJson(claimPath);
    assert.strictEqual(before.childReceipt, null);

    confirmPackRecoveryClaim(claimPath, childReceipt);

    const after = readJson(claimPath);
    assert.strictEqual(after.childReceipt, path.resolve(childReceipt));
    // Only childReceipt changes. The rest of the claim is kept as written.
    assert.deepStrictEqual(
      { ...after, childReceipt: null },
      before,
    );
    assert.strictEqual(after.version, 1);
    assert.strictEqual(after.parentRunId, 'run-parent-1');
    assert.strictEqual(after.parentReceipt, path.resolve(parentReceipt));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('confirmPackRecoveryClaim resolves a relative child path and writes pretty JSON', () => {
  const dir = makeTempDir();
  try {
    const claimPath = path.join(dir, 'parent.claim.json');
    const claim = {
      version: 1,
      parentReceipt: path.join(dir, 'parent.json'),
      parentRunId: 'run-parent-2',
      claimedAt: '2026-01-01T00:00:00.000Z',
      childReceipt: null,
    };
    fs.writeFileSync(claimPath, JSON.stringify(claim));

    const relativeChild = path.join('receipts', 'child.json');
    confirmPackRecoveryClaim(claimPath, relativeChild);

    const text = fs.readFileSync(claimPath, 'utf8');
    assert.ok(text.endsWith('\n'), 'claim file should end with a newline');
    assert.strictEqual(text, `${JSON.stringify({ ...claim, childReceipt: path.resolve(relativeChild) }, null, 2)}\n`);

    // The call site in commands/pack.js confirms twice with the same child.
    // Confirming again must leave the same bytes behind.
    confirmPackRecoveryClaim(claimPath, relativeChild);
    assert.strictEqual(fs.readFileSync(claimPath, 'utf8'), text);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('confirmPackRecoveryClaim throws and creates nothing when the claim is missing or unreadable', () => {
  const dir = makeTempDir();
  try {
    const missingClaim = path.join(dir, 'never-claimed.claim.json');
    assert.throws(
      () => confirmPackRecoveryClaim(missingClaim, path.join(dir, 'child.json')),
      { code: 'ENOENT' },
    );
    assert.strictEqual(fs.existsSync(missingClaim), false, 'a missing claim must not be created');

    const brokenClaim = path.join(dir, 'broken.claim.json');
    fs.writeFileSync(brokenClaim, '{not json');
    assert.throws(
      () => confirmPackRecoveryClaim(brokenClaim, path.join(dir, 'child.json')),
      SyntaxError,
    );
    assert.strictEqual(fs.readFileSync(brokenClaim, 'utf8'), '{not json', 'a broken claim must be left untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
}

// ---- test/receipt-evidence--receipt-path-pattern.test.js ----
{
const { RECEIPT_PATH_PATTERN } = require('../lib/receipt-evidence');

// The export is a shared global regex, so its lastIndex is stateful. Every
// helper below works on a fresh copy, the same way the callers do.
function fresh() {
  return new RegExp(RECEIPT_PATH_PATTERN.source, RECEIPT_PATH_PATTERN.flags);
}

function paths(text) {
  return Array.from(String(text).matchAll(fresh()), (m) => m[1]);
}

test('RECEIPT_PATH_PATTERN is a global RegExp with one capture group', () => {
  assert.ok(RECEIPT_PATH_PATTERN instanceof RegExp);
  assert.strictEqual(RECEIPT_PATH_PATTERN.global, true);
  assert.strictEqual(new RegExp(`${RECEIPT_PATH_PATTERN.source}|`).exec('')?.length, 2);
});

test('captures receipt paths under atris/runs and .atris/state', () => {
  assert.deepStrictEqual(
    paths('verified in atris/runs/mission-42.json today'),
    ['atris/runs/mission-42.json'],
  );
  assert.deepStrictEqual(
    paths('state: .atris/state/tasks.projection.json'),
    ['.atris/state/tasks.projection.json'],
  );
  assert.deepStrictEqual(
    paths('nested atris/runs/2026/10/run-a.json ok'),
    ['atris/runs/2026/10/run-a.json'],
  );
});

test('matches at the start of the text and after newlines', () => {
  assert.deepStrictEqual(paths('atris/runs/a.json'), ['atris/runs/a.json']);
  assert.deepStrictEqual(
    paths('first line\natris/runs/a.json\n.atris/state/b.json'),
    ['atris/runs/a.json', '.atris/state/b.json'],
  );
});

test('accepts quote, backtick and paren prefixes and stops at closing punctuation', () => {
  assert.deepStrictEqual(paths('receipt "atris/runs/a.json" ok'), ['atris/runs/a.json']);
  assert.deepStrictEqual(paths("receipt 'atris/runs/a.json' ok"), ['atris/runs/a.json']);
  assert.deepStrictEqual(paths('receipt `atris/runs/a.json` ok'), ['atris/runs/a.json']);
  assert.deepStrictEqual(paths('receipt (atris/runs/a.json) ok'), ['atris/runs/a.json']);
  assert.deepStrictEqual(paths('see atris/runs/a.json; then more'), ['atris/runs/a.json']);
  assert.deepStrictEqual(paths('see atris/runs/a.json, then more'), ['atris/runs/a.json']);
});

test('finds several paths in one proof and keeps source order', () => {
  const text = 'ran `atris/runs/one.json` and (.atris/state/two.json) then atris/runs/three.json';
  assert.deepStrictEqual(paths(text), [
    'atris/runs/one.json',
    '.atris/state/two.json',
    'atris/runs/three.json',
  ]);
});

test('empty and unrelated text produce no matches', () => {
  assert.deepStrictEqual(paths(''), []);
  assert.deepStrictEqual(paths('all green, no receipts named here'), []);
  assert.strictEqual(fresh().test(''), false);
});

test('rejects other directories, other extensions and incomplete paths', () => {
  assert.deepStrictEqual(paths('atris/other/a.json'), []);
  assert.deepStrictEqual(paths('atris/state/a.json'), []);
  assert.deepStrictEqual(paths('atris/runs/a.txt'), []);
  assert.deepStrictEqual(paths('atris/runs/.json'), []);
  assert.deepStrictEqual(paths('atris/runs/'), []);
  assert.deepStrictEqual(paths('atris\\runs\\a.json'), []);
});

test('requires a boundary character before the path', () => {
  assert.deepStrictEqual(paths('xatris/runs/a.json'), []);
  assert.deepStrictEqual(paths('/abs/dir/atris/runs/a.json'), []);
  assert.deepStrictEqual(paths('.atris/runs/a.json'), []);
  // A comma ends a path but is not a valid prefix for the next one.
  assert.deepStrictEqual(paths('atris/runs/a.json,atris/runs/b.json'), ['atris/runs/a.json']);
});

test('glob shorthand still matches the pattern, so callers must filter it', () => {
  assert.deepStrictEqual(paths('see atris/runs/*.json for all'), ['atris/runs/*.json']);
});

test('fresh copies are repeatable while the shared regex stays untouched', () => {
  const text = 'atris/runs/a.json';
  assert.deepStrictEqual(paths(text), ['atris/runs/a.json']);
  assert.deepStrictEqual(paths(text), ['atris/runs/a.json']);
  assert.strictEqual(RECEIPT_PATH_PATTERN.lastIndex, 0);
});
}

// ---- test/runtime-bootstrap--write-runtime-receipt.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { writeRuntimeReceipt } = require('../lib/runtime-bootstrap');

const FIXED_UPDATED_AT = '2026-01-15T09:30:00.000Z';

function makeWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-runtime-receipt-'));
}

function readReceiptFile(workspaceRoot) {
  return JSON.parse(fs.readFileSync(path.join(workspaceRoot, '.atris', 'state', 'runtime.json'), 'utf8'));
}

test('writeRuntimeReceipt writes runtime.json with defaults and returns the same receipt', () => {
  const root = makeWorkspace();
  try {
    const packageVersion = require('../package.json').version;
    const { filePath, receipt } = writeRuntimeReceipt(root, { updated_at: FIXED_UPDATED_AT });

    assert.strictEqual(filePath, path.join(root, '.atris', 'state', 'runtime.json'));
    assert.deepStrictEqual(receipt, {
      schema: 'atris.runtime.v1',
      scope: 'local',
      boundary: 'manual',
      atris_version: packageVersion,
      install_status: 'recorded',
      sync_status: 'recorded',
      updated_at: FIXED_UPDATED_AT,
    });

    const raw = fs.readFileSync(filePath, 'utf8');
    assert.strictEqual(raw, `${JSON.stringify(receipt, null, 2)}\n`);
    assert.deepStrictEqual(readReceiptFile(root), receipt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeRuntimeReceipt keeps caller fields and passes extra fields through', () => {
  const root = makeWorkspace();
  try {
    const { receipt } = writeRuntimeReceipt(root, {
      scope: 'remote-business-computer',
      boundary: 'computer-wake',
      atris_version: '9.9.9',
      install_status: 'installed_latest',
      sync_status: 'synced',
      updated_at: FIXED_UPDATED_AT,
      business_slug: 'example-co',
      workspace_id: 'ws-1',
    });

    assert.strictEqual(receipt.scope, 'remote-business-computer');
    assert.strictEqual(receipt.boundary, 'computer-wake');
    assert.strictEqual(receipt.atris_version, '9.9.9');
    assert.strictEqual(receipt.install_status, 'installed_latest');
    assert.strictEqual(receipt.sync_status, 'synced');
    assert.strictEqual(receipt.business_slug, 'example-co');
    assert.strictEqual(receipt.workspace_id, 'ws-1');
    assert.deepStrictEqual(readReceiptFile(root), receipt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeRuntimeReceipt creates a missing workspace root and stamps updated_at when none is given', () => {
  const base = makeWorkspace();
  const root = path.join(base, 'not', 'yet', 'there');
  try {
    const { filePath, receipt } = writeRuntimeReceipt(root);

    assert.strictEqual(fs.existsSync(filePath), true);
    assert.match(receipt.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepStrictEqual(readReceiptFile(root), receipt);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('writeRuntimeReceipt replaces the previous receipt on a second call', () => {
  const root = makeWorkspace();
  try {
    writeRuntimeReceipt(root, { updated_at: FIXED_UPDATED_AT, install_status: 'failed' });
    const { receipt } = writeRuntimeReceipt(root, {
      updated_at: '2026-01-16T09:30:00.000Z',
      install_status: 'installed_latest',
    });

    const onDisk = readReceiptFile(root);
    assert.strictEqual(onDisk.install_status, 'installed_latest');
    assert.strictEqual(onDisk.updated_at, '2026-01-16T09:30:00.000Z');
    assert.deepStrictEqual(onDisk, receipt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeRuntimeReceipt throws and writes nothing when .atris is a file, not a folder', () => {
  const root = makeWorkspace();
  try {
    fs.writeFileSync(path.join(root, '.atris'), 'not a folder', 'utf8');

    assert.throws(() => writeRuntimeReceipt(root, { updated_at: FIXED_UPDATED_AT }), /ENOTDIR|EEXIST/);
    assert.strictEqual(fs.readFileSync(path.join(root, '.atris'), 'utf8'), 'not a folder');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/security-scan--code-rules.test.js ----
{
const { CODE_RULES, RULES, scanLine, scanText } = require('../lib/security-scan');

const byId = Object.fromEntries(CODE_RULES.map((r) => [r.id, r]));

test('CODE_RULES lists the four code-execution rules, all medium and category code', () => {
  assert.deepStrictEqual(CODE_RULES.map((r) => r.id), [
    'eval-call',
    'new-function',
    'shell-exec-interpolation',
    'child-process-shell-true',
  ]);
  for (const r of CODE_RULES) {
    assert.strictEqual(r.cat, 'code');
    assert.strictEqual(r.sev, 'medium');
    assert.ok(r.re instanceof RegExp, `${r.id} has a regex`);
    assert.ok(r.why.length > 0, `${r.id} has a reason`);
    assert.ok(RULES.includes(r), `${r.id} is part of RULES`);
  }
});

test('eval-call flags a real eval call and skips method calls, longer names, and empty calls', () => {
  const re = byId['eval-call'].re;
  assert.strictEqual(re.test('const out = eval(code);'), true);
  assert.strictEqual(re.test('eval("1 + 1")'), true);
  assert.strictEqual(re.test('vm.eval(code)'), false);
  assert.strictEqual(re.test('retrieval(code)'), false);
  assert.strictEqual(re.test('eval()'), false);
});

test('new-function flags new Function() and ignores calls without new', () => {
  const re = byId['new-function'].re;
  assert.strictEqual(re.test('const f = new Function("a", "return a");'), true);
  assert.strictEqual(re.test('Function("a", "return a")'), false);
  assert.strictEqual(re.test('new Functional()'), false);
});

test('shell-exec-interpolation flags exec with interpolated input and ignores fixed commands', () => {
  const re = byId['shell-exec-interpolation'].re;
  assert.strictEqual(re.test('execSync(`git log ${branch}`)'), true);
  assert.strictEqual(re.test("exec('rm -rf ' + dir)"), true);
  assert.strictEqual(re.test("execFile('git', ['log', branch])"), false);
  assert.strictEqual(re.test("exec('git status')"), false);
  assert.strictEqual(re.test('execSync(`git status`)'), false);
});

test('child-process-shell-true flags shell: true only', () => {
  const re = byId['child-process-shell-true'].re;
  assert.strictEqual(re.test("spawn('npm', ['test'], { shell: true })"), true);
  assert.strictEqual(re.test('{shell:true}'), true);
  assert.strictEqual(re.test('{ shell: false }'), false);
  assert.strictEqual(re.test('{ shell: trueish }'), false);
});

test('scanLine reports each matching code rule on one line, in rule order', () => {
  const findings = scanLine('eval(new Function(body)())', CODE_RULES);
  assert.deepStrictEqual(findings.map((f) => f.rule), ['eval-call', 'new-function']);
  assert.deepStrictEqual(findings[0], {
    rule: 'eval-call',
    sev: 'medium',
    cat: 'code',
    why: byId['eval-call'].why,
    snippet: 'eval(',
  });
});

test('scanText reports 1-based line numbers and skips clean lines', () => {
  const text = ['const a = 1;', 'eval(a);', '', 'spawn("ls", { shell: true });'].join('\n');
  const findings = scanText(text, CODE_RULES);
  assert.deepStrictEqual(findings.map((f) => [f.rule, f.line]), [
    ['eval-call', 2],
    ['child-process-shell-true', 4],
  ]);
});

test('empty and clean input produce no code findings', () => {
  assert.deepStrictEqual(scanText('', CODE_RULES), []);
  assert.deepStrictEqual(scanText(undefined, CODE_RULES), []);
  assert.deepStrictEqual(scanLine('const total = a + b;', CODE_RULES), []);
});

test('the atris-allow-secret marker suppresses code findings on that line', () => {
  assert.deepStrictEqual(scanLine('eval(trusted); // atris-allow-secret', CODE_RULES), []);
});
}

// ---- test/security-scan--secret-rules.test.js ----
{
// SECRET_RULES is the data table behind the secret detectors (an array of rule
// objects, not a callable). These tests pin its shape and run each rule's regex
// directly. Token fixtures are assembled at runtime so no literal secret-shaped
// string sits in this file.
const { SECRET_RULES, RULES, PII_RULES, CODE_RULES, scanLine } = require('../lib/security-scan');

const EXPECTED_IDS = [
  'private-key', 'aws-access-key-id', 'github-token', 'slack-token', 'slack-webhook',
  'openai-key', 'anthropic-key', 'google-api-key', 'stripe-key', 'npm-token',
  'sendgrid-key', 'gitlab-token', 'huggingface-token', 'digitalocean-token', 'shopify-token',
  'render-key', 'google-client-secret', 'telegram-bot-token', 'atris-key',
  'jwt', 'bearer-token', 'assigned-secret', 'connection-string-password', 'assigned-password',
];

const ALNUM = 'Y7qP2mN8vR4tL6zX9cB3sD5fH1jK0wE2aG9R6tV5mQ8nB4xC';
const body = (n) => ALNUM.slice(0, n);

function rule(id) {
  const found = SECRET_RULES.find((r) => r.id === id);
  assert.ok(found, `missing rule ${id}`);
  return found;
}

// The text the scanner would treat as the secret value for a match.
function captured(id, text) {
  const r = rule(id);
  const m = r.re.exec(text);
  if (!m) return null;
  return m[r.valueGroup != null ? r.valueGroup : 1];
}

test('SECRET_RULES has the expected rules, each well formed', () => {
  assert.ok(Array.isArray(SECRET_RULES));
  assert.deepStrictEqual(SECRET_RULES.map((r) => r.id), EXPECTED_IDS);
  assert.strictEqual(new Set(SECRET_RULES.map((r) => r.id)).size, SECRET_RULES.length);

  for (const r of SECRET_RULES) {
    assert.strictEqual(r.cat, 'secret', `${r.id} cat`);
    assert.ok(['critical', 'high', 'medium'].includes(r.sev), `${r.id} sev ${r.sev}`);
    assert.ok(r.re instanceof RegExp, `${r.id} re`);
    // a global or sticky regex would carry lastIndex state between scanned lines
    assert.strictEqual(r.re.global, false, `${r.id} global`);
    assert.strictEqual(r.re.sticky, false, `${r.id} sticky`);
    assert.strictEqual(typeof r.why, 'string');
    assert.ok(r.why.length > 0, `${r.id} why`);
  }
});

test('SECRET_RULES leads the combined RULES list, ahead of PII and code rules', () => {
  assert.strictEqual(RULES.length, SECRET_RULES.length + PII_RULES.length + CODE_RULES.length);
  assert.deepStrictEqual(RULES.slice(0, SECRET_RULES.length), SECRET_RULES);
  for (const r of [...PII_RULES, ...CODE_RULES]) {
    assert.notStrictEqual(r.cat, 'secret', `${r.id} should not be a secret rule`);
  }
});

test('known-provider rules are marked known and are critical; generic ones are not', () => {
  const knownIds = SECRET_RULES.filter((r) => r.known).map((r) => r.id);
  assert.deepStrictEqual(knownIds, EXPECTED_IDS.slice(0, EXPECTED_IDS.indexOf('jwt')));
  for (const r of SECRET_RULES.filter((x) => x.known)) assert.strictEqual(r.sev, 'critical', r.id);

  assert.strictEqual(rule('jwt').sev, 'medium');
  assert.strictEqual(rule('bearer-token').sev, 'medium');
  assert.strictEqual(rule('assigned-secret').sev, 'high');
  assert.strictEqual(rule('assigned-secret').valueGroup, 2);
  assert.strictEqual(rule('jwt').known, undefined);

  // only the private key marker skips the entropy check
  assert.deepStrictEqual(SECRET_RULES.filter((r) => r.noEntropy).map((r) => r.id), ['private-key']);
});

test('provider regexes capture the token from a realistic line', () => {
  const cases = [
    ['private-key', `-----BEGIN ${'RSA '}PRIVATE KEY-----`, `-----BEGIN ${'RSA '}PRIVATE KEY-----`],
    ['private-key', '-----BEGIN PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----'],
    ['private-key', '-----BEGIN OPENSSH PRIVATE KEY-----', '-----BEGIN OPENSSH PRIVATE KEY-----'],
    ['aws-access-key-id', `id = "${'AKI' + 'A'}${'4F7D9Q2L8W6R3P5S'}"`, 'AKIA4F7D9Q2L8W6R3P5S'],
    ['aws-access-key-id', `${'AS' + 'IA'}${'4F7D9Q2L8W6R3P5S'}`, 'ASIA4F7D9Q2L8W6R3P5S'],
    ['github-token', `token ${'gh' + 'p_'}${body(36)}`, `ghp_${body(36)}`],
    ['github-token', `${'gh' + 'o_'}${body(40)}`, `gho_${body(40)}`],
    ['github-token', `${'github' + '_pat_'}${body(44)}`, `github_pat_${body(44)}`],
    ['slack-token', `${'xo' + 'xb-'}1234567890-${body(12)}`, `xoxb-1234567890-${body(12)}`],
    ['slack-webhook', `${'https://hooks.slack' + '.com/services/'}T0A1B2C3D/B4E5F6G7H/${body(24)}`, `https://hooks.slack.com/services/T0A1B2C3D/B4E5F6G7H/${body(24)}`],
    ['openai-key', `${'s' + 'k-'}${body(40)}`, `sk-${body(40)}`],
    ['openai-key', `${'s' + 'k-proj-'}${body(20)}_${body(20)}`, `sk-proj-${body(20)}_${body(20)}`],
    ['anthropic-key', `${'s' + 'k-ant-'}api03-${body(30)}`, `sk-ant-api03-${body(30)}`],
    ['google-api-key', `${'AI' + 'za'}${body(35)}`, `AIza${body(35)}`],
    ['stripe-key', `${'s' + 'k_live_'}${body(24)}`, `sk_live_${body(24)}`],
    ['stripe-key', `${'r' + 'k_live_'}${body(24)}`, `rk_live_${body(24)}`],
    ['npm-token', `${'np' + 'm_'}${body(36)}`, `npm_${body(36)}`],
    ['sendgrid-key', `${'S' + 'G.'}${body(22)}.${body(43)}`, `SG.${body(22)}.${body(43)}`],
    ['jwt', `${'ey' + 'J'}hbGciOiJIUzI1NiJ9.${body(20)}.${body(10)}`, `eyJhbGciOiJIUzI1NiJ9.${body(20)}.${body(10)}`],
    ['bearer-token', `Authorization: Bearer ${body(30)}`, body(30)],
  ];
  for (const [id, text, expected] of cases) {
    assert.strictEqual(captured(id, text), expected, `${id} on ${text.slice(0, 24)}...`);
  }
});

test('assigned-secret captures the quoted value (group 2) for several key names and quotes', () => {
  assert.strictEqual(captured('assigned-secret', 'const clientSecret = "9qR4xZ7nP2mV8sT5kL0bC3dF6hJ1wE";'), '9qR4xZ7nP2mV8sT5kL0bC3dF6hJ1wE');
  assert.strictEqual(captured('assigned-secret', "password: 'k9Xv2Lq7Rm'"), 'k9Xv2Lq7Rm');
  assert.strictEqual(captured('assigned-secret', 'API_KEY = `k9Xv2Lq7Rm4T`'), 'k9Xv2Lq7Rm4T');
  assert.strictEqual(captured('assigned-secret', 'auth-token: "k9Xv2Lq7"'), 'k9Xv2Lq7');
  assert.strictEqual(captured('assigned-secret', 'authToken: "k9Xv2Lq7"'), 'k9Xv2Lq7');
  assert.strictEqual(captured('assigned-secret', 'username: "k9Xv2Lq7Rm4T"'), null, 'name is not in the keyword list');
});

test('regexes reject near-misses: wrong prefix, too short, wrong shape', () => {
  const misses = [
    ['private-key', '-----BEGIN PUBLIC KEY-----'],
    ['private-key', '-----BEGIN CERTIFICATE-----'],
    ['aws-access-key-id', `${'AKI' + 'A'}${'4F7D9Q2L8W6R3P5'}`],
    ['aws-access-key-id', `${'AKI' + 'A'}${'4F7D9Q2L8W6R3P5S9'}`],
    ['aws-access-key-id', `${'aki' + 'a'}${'4f7d9q2l8w6r3p5s'}`],
    ['github-token', `${'gh' + 'p_'}${body(35)}`],
    ['github-token', `${'gh' + 'x_'}${body(36)}`],
    ['slack-token', `${'xo' + 'xb-'}short`],
    ['slack-token', `${'xo' + 'xz-'}1234567890-abcdef`],
    ['slack-webhook', `${'https://hooks.slack' + '.com/services/'}T0A1B2C3D`],
    ['openai-key', `${'s' + 'k-'}${body(31)}`],
    ['anthropic-key', `${'s' + 'k-ant-'}${body(19)}`],
    ['google-api-key', `${'AI' + 'za'}${body(34)}`],
    ['stripe-key', `${'p' + 'k_live_'}${body(24)}`],
    ['stripe-key', `${'s' + 'k_test_'}${body(24)}`],
    ['npm-token', `${'np' + 'm_'}${body(35)}`],
    ['sendgrid-key', `${'S' + 'G.'}${body(22)}.${body(42)}`],
    ['jwt', 'eyJabc.def.ghi'],
    ['bearer-token', `Bearer ${body(23)}`],
    ['assigned-secret', 'password = "short"'],
    ['assigned-secret', 'password = hunter2hunter2'],
    ['assigned-secret', `password = "k9Xv2Lq7Rm'`],
    ['assigned-secret', 'password = "has space inside"'],
  ];
  for (const [id, text] of misses) {
    assert.strictEqual(rule(id).re.exec(text), null, `${id} should not match ${text.slice(0, 30)}`);
  }
});

test('OpenAI and Anthropic key shapes do not overlap', () => {
  const anthropic = `${'s' + 'k-ant-'}api03-${body(30)}`;
  const openai = `${'s' + 'k-'}${body(40)}`;
  assert.strictEqual(rule('openai-key').re.exec(anthropic), null);
  assert.strictEqual(rule('anthropic-key').re.exec(openai), null);
  assert.ok(rule('anthropic-key').re.exec(anthropic));
  assert.ok(rule('openai-key').re.exec(openai));
});

test('empty, blank and non-secret input matches no rule', () => {
  for (const text of ['', ' ', '\n', 'const x = 1;', 'plain prose about passwords and tokens', 'user@example.org']) {
    for (const r of SECRET_RULES) {
      assert.strictEqual(r.re.exec(text), null, `${r.id} on ${JSON.stringify(text)}`);
    }
  }
});

test('rule regexes keep no state between calls', () => {
  const text = `token ${'gh' + 'p_'}${body(36)}`;
  const r = rule('github-token');
  const first = r.re.exec(text);
  const second = r.re.exec(text);
  assert.ok(first);
  assert.strictEqual(second.index, first.index);
  assert.strictEqual(second[1], first[1]);
  assert.strictEqual(r.re.lastIndex, 0);
});

test('scanLine with SECRET_RULES reports a masked finding for a real-shaped key', () => {
  const key = `${'AKI' + 'A'}4F7D9Q2L8W6R3P5S`;
  const findings = scanLine(`const k = "${key}";`, SECRET_RULES);
  assert.strictEqual(findings.length, 1);
  const [f] = findings;
  assert.strictEqual(f.rule, 'aws-access-key-id');
  assert.strictEqual(f.sev, 'critical');
  assert.strictEqual(f.cat, 'secret');
  assert.strictEqual(f.why, rule('aws-access-key-id').why);
  assert.ok(f.snippet.startsWith('AKIA4F7D9Q2L'));
  assert.ok(/ sha256:[0-9a-f]{12}$/.test(f.snippet), f.snippet);
  assert.ok(!f.snippet.includes(key), 'the full key must not appear in the snippet');
});

test('a rule match is not enough: scanLine drops repeating values and honors the allow marker', () => {
  const dull = `${'AKI' + 'A'}ABCDEFGHABCDEFGH`;
  assert.ok(rule('aws-access-key-id').re.exec(dull), 'regex alone matches the shape');
  assert.deepStrictEqual(scanLine(`id = "${dull}"`, SECRET_RULES), []);

  const real = `${'AKI' + 'A'}4F7D9Q2L8W6R3P5S`;
  assert.deepStrictEqual(scanLine(`id = "${real}" // atris-allow-secret`, SECRET_RULES), []);
  assert.deepStrictEqual(scanLine('const apiKey = process.env.API_KEY;', SECRET_RULES), []);
});

test('scanLine with SECRET_RULES ignores personal data and code-risk lines', () => {
  assert.deepStrictEqual(scanLine('home is /Users/someone/project', SECRET_RULES), []);
  assert.deepStrictEqual(scanLine('mail jane.doe@acme.com or call 415-555-0134', SECRET_RULES), []);
  assert.deepStrictEqual(scanLine('eval(userInput)', SECRET_RULES), []);
});

test('database passwords and connection strings are findings, not a clean review', () => {
  const hits = (line) => scanLine(line, SECRET_RULES).map((f) => f.rule);
  assert.deepStrictEqual(hits('DATABASE_URL=postgres://admin:hunter2pass@db.internal/prod'), ['connection-string-password']);
  assert.deepStrictEqual(hits('mongodb+srv://svc:Qz7mongoPass@cluster0.abcde.mongodb.net/db'), ['connection-string-password']);
  assert.deepStrictEqual(hits('DATABASE_PASSWORD = "Pa55w0rd-prod"'), ['assigned-password']);
  assert.deepStrictEqual(hits('DB_PASSWORD=s3cretDbPw'), ['assigned-password']);
  assert.deepStrictEqual(hits('db_password: hunter2pass'), ['assigned-password']);
  // code that reads the password, a template, or a placeholder is not one
  assert.deepStrictEqual(hits('password: process.env.DB_PASSWORD,'), []);
  assert.deepStrictEqual(hits('url = `postgres://${user}:${pass}@${host}/db`'), []);
  assert.deepStrictEqual(hits('password = "changeme"'), []);
  assert.deepStrictEqual(hits('redis://localhost:6379/0'), []);
});
}

// ---- test/theme--is-hex.test.js ----
{
const { isHex } = require('../lib/theme');

test('isHex accepts full and shorthand hexadecimal colors', () => {
  for (const value of ['#00A88F', '#abcdef', 'Ab12Cd', '#abc', 'F0a', '#000', '#FFFFFF']) {
    assert.strictEqual(isHex(value), true, JSON.stringify(value));
  }
});

test('isHex trims surrounding whitespace but rejects malformed colors', () => {
  assert.strictEqual(isHex(' \t#AbC123\n'), true);
  for (const value of ['#12', '#1234', '#12345', '#1234567', '#12345678', '##abc', '#ggg', '#ab cd', 'red', '0xabcdef']) {
    assert.strictEqual(isHex(value), false, JSON.stringify(value));
  }
});

test('isHex returns false for empty and missing values', () => {
  for (const value of ['', ' \t\n', '#', null, undefined]) {
    assert.strictEqual(isHex(value), false, String(value));
  }
  assert.strictEqual(isHex(), false);
});
}

// ---- test/wiki--build-consolidate-prompt.test.js ----
{
const { buildConsolidatePrompt } = require('../lib/wiki');

test('public consolidation prompt names the wiki inputs and preserves consolidation rules', () => {
  const prompt = buildConsolidatePrompt('public');

  assert.ok(prompt.startsWith('Atris wiki consolidation pass\n'));
  assert.ok(prompt.includes('Read atris/wiki/index.md, atris/wiki/log.md, and every page under the wiki subfolders.'));
  assert.ok(prompt.includes('- UPDATE facts that changed.'));
  assert.ok(prompt.includes('- DELETE stale facts, duplicates, and mechanics.'));
  assert.ok(prompt.includes('- ADD nothing new.'));
  assert.ok(prompt.includes('- Entries marked as user-stated conventions or explicit remember-this survive.'));
  assert.ok(prompt.includes('- Every kept entry keeps its provenance as a source link or date.'));
  assert.ok(prompt.includes('Consolidate overlapping entries, preserve the strongest source-backed version, and leave index.md and page links consistent.'));
  assert.ok(prompt.endsWith('Rewrite bare topic lines in index.md so each says when to open the page.'));
  assert.ok(!prompt.includes('.atris/presidio'));
});

test('private consolidation prompt changes the wiki root and retains all instructions', () => {
  const prompt = buildConsolidatePrompt('private');

  assert.ok(prompt.includes('Read .atris/presidio/index.md, .atris/presidio/log.md, and every page under the wiki subfolders.'));
  assert.ok(!prompt.includes('atris/wiki/'));
  assert.strictEqual(prompt, buildConsolidatePrompt('public').replaceAll('atris/wiki/', '.atris/presidio/'));
});

test('omitted, empty, and unrecognized modes use the public consolidation prompt', () => {
  const publicPrompt = buildConsolidatePrompt('public');

  assert.strictEqual(buildConsolidatePrompt(), publicPrompt);
  for (const mode of [undefined, '', null, 'unknown', 'PRIVATE']) {
    assert.strictEqual(buildConsolidatePrompt(mode), publicPrompt);
  }
});
}

// ---- test/youtube--print-learner-check-gate.test.js ----
{
const { printLearnerCheckGate } = require('../commands/youtube');

test('prints the first mechanism check before the initial score', () => {
  const lines = [];
  const result = printLearnerCheckGate((line) => lines.push(line), {
    mechanisms: ['Overton window', 'feedback loop'],
    numbers: ['25%'],
  }, { includeCheck: true });

  assert.deepStrictEqual(lines, ['check: what is the Overton window?', 'score: 0']);
  assert.strictEqual(result, undefined);
});

test('uses the first number when there are no mechanisms', () => {
  const lines = [];
  printLearnerCheckGate((line) => lines.push(line), {
    mechanisms: [],
    numbers: ['25%', '10 seconds'],
  }, { includeCheck: true });

  assert.deepStrictEqual(lines, [
    'check: what does 25% measure in this chapter?',
    'score: 0',
  ]);
});

test('omits the question by default but still prints an inferred score', () => {
  const lines = [];
  printLearnerCheckGate((line) => lines.push(line), { mechanisms: ['feedback loop'] });
  assert.deepStrictEqual(lines, ['score: 0']);
});

test('empty or non-array lesson fields produce a placeholder without a score', () => {
  for (const lesson of [undefined, {}, { mechanisms: [], numbers: [] },
    { mechanisms: 'feedback loop', numbers: '25%' }]) {
    const lines = [];
    printLearnerCheckGate((line) => lines.push(line), lesson, { includeCheck: true });
    assert.deepStrictEqual(lines, ['check: fill this']);

    lines.length = 0;
    printLearnerCheckGate((line) => lines.push(line), lesson);
    assert.deepStrictEqual(lines, []);
  }
});

test('JSON mode and missing output callbacks return without inspecting the lesson', () => {
  const lines = [];
  assert.strictEqual(printLearnerCheckGate((line) => lines.push(line), null, {
    includeCheck: true, json: true,
  }), undefined);
  assert.deepStrictEqual(lines, []);

  for (const output of [undefined, null, false, 'output', {}]) {
    assert.strictEqual(printLearnerCheckGate(output, null, { includeCheck: true }), undefined);
  }
});
}

// ---- test/close--upsert-source-flag.test.js ----
{
const { upsertSourceFlag } = require('../commands/close');

const now = '2026-02-03T12:00:00.000Z';

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-upsert-source-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function ledger(cwd) {
  return path.join(cwd, '.atris', 'state', 'closure.jsonl');
}

function events(cwd) {
  return fs.readFileSync(ledger(cwd), 'utf8').trim().split('\n').map(JSON.parse);
}

test('files a normalized source and persists the returned event with candidate fields', (t) => {
  const cwd = fixture(t);
  const result = upsertSourceFlag({
    source: '  watch:notes\n draft  ',
    what: 'review the draft',
    owner: '  sam  ',
    lane: 'life',
    ttlDays: 5,
    closeCondition: '  draft is\n approved  ',
    probe: '  node   check.js  ',
  }, cwd, { now });

  assert.strictEqual(result.filed, true);
  assert.strictEqual(result.refreshed, false);
  assert.match(result.event.id, /^close-watch-notes-draft-[a-f0-9]{7}$/);
  assert.deepStrictEqual(result.event, {
    kind: 'opened',
    at: now,
    id: result.event.id,
    what: 'review the draft',
    owner: 'sam',
    lane: 'life',
    opened_at: now,
    ttl_days: 5,
    close_condition: 'draft is approved',
    source: 'watch:notes draft',
    probe: 'node check.js',
  });
  assert.deepStrictEqual(events(cwd), [result.event]);
});

test('refuses a new source at capacity but refreshes an existing source', (t) => {
  const cwd = fixture(t);
  const original = [];
  for (let i = 0; i < 10; i += 1) {
    original.push(upsertSourceFlag({ source: `task:${i}`, what: `review ${i}` }, cwd, { now }).event);
  }
  const before = fs.readFileSync(ledger(cwd), 'utf8');
  assert.deepStrictEqual(upsertSourceFlag({ source: 'task:extra', what: 'extra' }, cwd, { now }), {
    filed: false, refreshed: false, reason: 'full',
  });
  assert.strictEqual(fs.readFileSync(ledger(cwd), 'utf8'), before);

  const later = '2026-02-04T12:00:00.000Z';
  const refreshed = upsertSourceFlag({ source: '  task:0  ', what: 'review updated', lane: 'unknown' }, cwd, { now: later });
  assert.strictEqual(refreshed.filed, true);
  assert.strictEqual(refreshed.refreshed, true);
  assert.deepStrictEqual(refreshed.event, {
    kind: 'opened', at: later, id: original[0].id,
    what: 'review updated', owner: 'operator', lane: 'code',
    opened_at: later, ttl_days: 3,
    close_condition: 'the source store resolves it', source: 'task:0',
  });
  assert.deepStrictEqual(events(cwd), [...original, refreshed.event]);
});

test('rejects absent or blank sources without creating a ledger', (t) => {
  const cwd = fixture(t);
  for (const candidate of [undefined, null, {}, { source: '' }, { source: ' \n\t ' }]) {
    assert.throws(() => upsertSourceFlag(candidate, cwd, { now }), {
      name: 'Error', message: 'source is required',
    });
  }
  assert.strictEqual(fs.existsSync(ledger(cwd)), false);
  assert.deepStrictEqual(fs.readdirSync(cwd), []);
});
}

// ---- test/orb-context--collect-orb-context.test.js ----
{
const { collectOrbContext } = require('../lib/orb-context');

// local noon, so the local day is Feb 12 in every time zone
const now = new Date(2025, 1, 12, 12).getTime();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orb-context-collect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(name, content) {
      const target = path.join(root, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    },
  };
}

test('collectOrbContext combines project notes, tasks, loops and caller threads', async (t) => {
  const { root, write } = fixture(t);
  write('now.md', '# 2025-02-12\nShipped the first pass.\n');
  write('.atris/state/tasks.projection.json', JSON.stringify({
    schema: 'atris.task_projection.v1',
    tasks: [
      { id: 'review-one', title: 'Check the release', status: 'review' },
      { id: 'next-one', title: 'Write the guide', status: 'open', lane: 'docs' },
    ],
  }));
  write('.atris/state/member-loops/alex.latest.json', JSON.stringify({ member: 'alex', mode: 'active' }));
  write('.atris/state/member-loops/ignored.json', JSON.stringify({ member: 'ignored' }));

  const result = await collectOrbContext(root, {
    now,
    threads: [{ id: 'conversation', title: 'Explore the dashboard', updatedAt: now - 3600000 }],
  });

  assert.strictEqual(result.schema, 'obelisk.orb_context.v1');
  assert.deepStrictEqual(result.greeting_facts, {
    threadCount: 1, warmThreadCount: 1, reviewCount: 1, doingCount: 0,
    certifiedReviewCount: 0, stalledDoingCount: 0, failedCount: 0,
    loopCount: 1, hasNow: true, hasJournalToday: true,
  });
  assert.deepStrictEqual(result.suggestions.map((s) => s.id), [
    'review:review-one', 'resume:conversation', 'start:next-one',
    'status', 'plan-today', 'look-around',
  ]);
  assert.strictEqual(result.suggestions[2].label, 'start: Write the guide');
  assert.strictEqual(result.suggestions[2].side, 'docs');
  assert.deepStrictEqual(result.beats, ['One thread is warm. One task waits for review.', 'Tap the next move.']);
});

test('collectOrbContext tolerates malformed files and rejects unsupported projections', async (t) => {
  const { root, write } = fixture(t);
  write('.atris/state/tasks.projection.json', '{broken');
  write('.atris/state/member-loops/broken.latest.json', '{broken');
  write('.atris/state/member-loops/empty.latest.json', JSON.stringify({}));
  const malformed = await collectOrbContext(root, { now });
  assert.strictEqual(malformed.greeting_facts.reviewCount, 0);
  assert.strictEqual(malformed.greeting_facts.loopCount, 0);
  assert.deepStrictEqual(malformed.suggestions.map((s) => s.id), [
    'log-today', 'status', 'plan-today', 'look-around',
  ]);
  assert.strictEqual(malformed.suggestions[0].side, '2025-02-12');

  write('.atris/state/tasks.projection.json', JSON.stringify({
    schema: 'unsupported', tasks: [{ id: 'ignored', title: 'Ignore this', status: 'review' }],
  }));
  assert.deepStrictEqual(await collectOrbContext(root, { now }), malformed);
  write('.atris/state/tasks.projection.json', JSON.stringify({
    schema: 'atris.task_projection.v1', tasks: {},
  }));
  assert.deepStrictEqual(await collectOrbContext(root, { now }), malformed);
});

test('collectOrbContext leaves an empty folder untouched and handles invalid roots', async (t) => {
  const { root } = fixture(t);
  const result = await collectOrbContext(root, { now });
  assert.deepStrictEqual(fs.readdirSync(root), []);
  assert.strictEqual(result.greeting_facts.hasNow, false);
  assert.strictEqual(result.greeting_facts.hasJournalToday, false);
  assert.strictEqual(result.greeting_facts.threadCount, 0);
  assert.deepStrictEqual(result.beats, [
    'Quiet workspace. Nothing is mid-flight.',
    'Tap a starting move, or say it your way.',
  ]);
  assert.strictEqual(result.suggestions.find((s) => s.id === 'plan-today').side, 'fresh');
  for (const invalidRoot of [null, '', 42]) {
    assert.deepStrictEqual(await collectOrbContext(invalidRoot, { now }), result);
  }
});
}

// ---- test/wiki--read-wiki-status.test.js ----
{
const { readWikiStatus } = require('../lib/wiki');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-read-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeStatus(root, relativeDir, content) {
  const wikiDir = path.join(root, relativeDir);
  fs.mkdirSync(wikiDir, { recursive: true });
  const statusPath = path.join(wikiDir, 'STATUS.md');
  fs.writeFileSync(statusPath, content);
  return { wikiDir, statusPath };
}

test('readWikiStatus returns the first four exact bullet lines from the canonical wiki', (t) => {
  const root = fixture(t);
  const paths = writeStatus(root, 'atris/wiki', [
    '# Status', '', '- Last ingest: 2025-01-02', '  - nested',
    '* alternate marker', '- Health: good', '- ', 'plain text',
    '- Next move: review', '- Fifth bullet: omitted', '',
  ].join('\n'));
  writeStatus(root, 'wiki', '- legacy status');

  assert.deepStrictEqual(readWikiStatus(root), {
    ...paths,
    bullets: ['- Last ingest: 2025-01-02', '- Health: good', '- ', '- Next move: review'],
  });
});

test('readWikiStatus searches legacy and slug folders in priority order', (t) => {
  const root = fixture(t);
  const slugPaths = writeStatus(root, 'example/wiki', '- slug');
  assert.deepStrictEqual(readWikiStatus(root, 'example'), { ...slugPaths, bullets: ['- slug'] });

  const nestedPaths = writeStatus(root, 'atris/example/wiki', '- nested slug');
  assert.deepStrictEqual(readWikiStatus(root, 'example'), { ...nestedPaths, bullets: ['- nested slug'] });

  const legacyPaths = writeStatus(root, 'wiki', '- legacy');
  assert.deepStrictEqual(readWikiStatus(root, 'example'), { ...legacyPaths, bullets: ['- legacy'] });
});

test('readWikiStatus returns null for no wiki and empty bullets for missing or empty status', (t) => {
  const root = fixture(t);
  assert.strictEqual(readWikiStatus(root), null);
  const wikiDir = path.join(root, 'atris/wiki');
  const statusPath = path.join(wikiDir, 'STATUS.md');
  fs.mkdirSync(wikiDir, { recursive: true });
  assert.deepStrictEqual(readWikiStatus(root), { wikiDir, statusPath, bullets: [] });
  fs.writeFileSync(statusPath, '');
  assert.deepStrictEqual(readWikiStatus(root), { wikiDir, statusPath, bullets: [] });
  fs.writeFileSync(statusPath, '# Status\nNo bullet lines.\n');
  assert.deepStrictEqual(readWikiStatus(root), { wikiDir, statusPath, bullets: [] });
});

test('readWikiStatus private mode reads only the private wiki', (t) => {
  const root = fixture(t);
  writeStatus(root, 'atris/wiki', '- public');
  assert.strictEqual(readWikiStatus(root, 'example', 'private'), null);
  const paths = writeStatus(root, '.atris/presidio', '- private');
  assert.deepStrictEqual(readWikiStatus(root, 'example', 'private'), {
    ...paths, bullets: ['- private'],
  });
});
}

// ---- test/sync--ensure-business-root-agent-adapters.test.js ----
{
const { ensureBusinessRootAgentAdapters } = require('../commands/sync');

const adapters = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-business-adapters-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('creates all three adapters with business metadata and is idempotent', (t) => {
  const root = temporaryRoot(t);
  assert.deepStrictEqual(
    ensureBusinessRootAgentAdapters(root, { name: 'Example Studio', slug: 'example-studio' }),
    adapters,
  );
  const contents = adapters.map((file) => fs.readFileSync(path.join(root, file), 'utf8'));
  assert.match(contents[0], /^# AGENTS\.md - Example Studio Atris Workspace\n/);
  assert.ok(contents[0].includes('for Example Studio (example-studio).'));
  assert.ok(contents[0].includes(`Workspace root at creation: ${root}\n`));
  assert.ok(contents[0].includes('atris business start'));
  assert.strictEqual(contents[1], contents[0]);
  assert.strictEqual(contents[2], contents[0]);
  assert.deepStrictEqual(ensureBusinessRootAgentAdapters(root, { name: 'Changed' }), []);
  adapters.forEach((file, index) => {
    assert.strictEqual(fs.readFileSync(path.join(root, file), 'utf8'), contents[index]);
  });
});

test('preserves custom and empty adapters while creating only missing files', (t) => {
  const root = temporaryRoot(t);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'custom instructions\n');
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '');
  assert.deepStrictEqual(ensureBusinessRootAgentAdapters(root, { slug: 'slug-only' }), ['GEMINI.md']);
  assert.strictEqual(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), 'custom instructions\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), '');
  assert.match(fs.readFileSync(path.join(root, 'GEMINI.md'), 'utf8'), /^# AGENTS\.md - slug-only Atris Workspace\n/);
});

test('dry run reports missing adapters without writing or replacing files', (t) => {
  const root = temporaryRoot(t);
  fs.writeFileSync(path.join(root, 'GEMINI.md'), 'keep me');
  assert.deepStrictEqual(ensureBusinessRootAgentAdapters(root, {}, { dryRun: true }), ['AGENTS.md', 'CLAUDE.md']);
  assert.deepStrictEqual(fs.readdirSync(root), ['GEMINI.md']);
  assert.strictEqual(fs.readFileSync(path.join(root, 'GEMINI.md'), 'utf8'), 'keep me');
});

test('empty metadata uses the default business name and slug', (t) => {
  const root = temporaryRoot(t);
  assert.deepStrictEqual(ensureBusinessRootAgentAdapters(root), adapters);
  for (const file of adapters) {
    const content = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(content, /^# AGENTS\.md - this business Atris Workspace\n/);
    assert.ok(content.includes('for this business (business).'));
  }
});

test('missing root is not created, and a real write reports ENOENT', (t) => {
  const root = path.join(temporaryRoot(t), 'missing');
  assert.deepStrictEqual(ensureBusinessRootAgentAdapters(root, {}, { dryRun: true }), adapters);
  assert.strictEqual(fs.existsSync(root), false);
  assert.throws(() => ensureBusinessRootAgentAdapters(root), { code: 'ENOENT' });
  assert.strictEqual(fs.existsSync(root), false);
});
}

// ---- test/wiki--read-wiki-pages.test.js ----
{
const { readWikiPages } = require('../lib/wiki');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-read-wiki-pages-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, relativePath, content) {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

test('reads recursive markdown pages in all content folders with parsed metadata', (t) => {
  const root = fixture(t);
  const content = '---\ntitle: "Ada"\ntags: [person, "engineer"]\nsources:\n  - "context/interview.md"\nlast_compiled: 2024-01-15\n---\n# Ada\nCafé notes.\n';
  const filePath = write(root, 'atris/wiki/people/team/ada.md', content);
  write(root, 'atris/wiki/systems/service.md', '# Service\n');
  write(root, 'atris/wiki/concepts/pattern.md', '# Pattern\n');
  write(root, 'atris/wiki/briefs/overview.md', '# Overview\n');
  write(root, 'atris/wiki/index.md', '# Index\n');
  write(root, 'atris/wiki/people/notes.txt', 'not a page');
  write(root, 'atris/wiki/other/ignored.md', '# Outside content folders\n');

  const pages = readWikiPages(root);
  assert.deepStrictEqual(pages.map((page) => page.relativePath).sort(), [
    'atris/wiki/briefs/overview.md',
    'atris/wiki/concepts/pattern.md',
    'atris/wiki/people/team/ada.md',
    'atris/wiki/systems/service.md',
  ]);
  assert.deepStrictEqual(pages.find((page) => page.relativePath.endsWith('/ada.md')), {
    filePath,
    relativePath: 'atris/wiki/people/team/ada.md',
    content,
    frontmatter: {
      title: 'Ada',
      tags: ['person', 'engineer'],
      sources: ['context/interview.md'],
      last_compiled: '2024-01-15',
    },
  });
  assert.deepStrictEqual(pages.find((page) => page.relativePath.endsWith('/service.md')).frontmatter, {});
});

test('private mode reads only private pages and preserves empty or malformed content', (t) => {
  const root = fixture(t);
  write(root, 'atris/wiki/people/public.md', '# Public\n');
  const emptyPath = write(root, '.atris/presidio/concepts/empty.md', '');
  const malformed = '---\ntitle: Unclosed\n# Body\n';
  const malformedPath = write(root, '.atris/presidio/briefs/unclosed.md', malformed);

  assert.deepStrictEqual(readWikiPages(root, 'private'), [
    {
      filePath: emptyPath,
      relativePath: '.atris/presidio/concepts/empty.md',
      content: '',
      frontmatter: {},
    },
    {
      filePath: malformedPath,
      relativePath: '.atris/presidio/briefs/unclosed.md',
      content: malformed,
      frontmatter: {},
    },
  ]);
});

test('missing or empty wiki directories return no pages without creating files', (t) => {
  const root = fixture(t);
  assert.deepStrictEqual(readWikiPages(root), []);
  assert.deepStrictEqual(readWikiPages(root, 'private'), []);
  assert.deepStrictEqual(fs.readdirSync(root), []);

  fs.mkdirSync(path.join(root, 'atris/wiki/people'), { recursive: true });
  assert.deepStrictEqual(readWikiPages(root), []);
  assert.deepStrictEqual(fs.readdirSync(path.join(root, 'atris/wiki')), ['people']);
});
}

// ---- test/memory-view--read-task-counts.test.js ----
{
const { readTaskCounts } = require('../lib/memory-view');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-task-counts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  return {
    root,
    write(value) {
      fs.writeFileSync(path.join(state, 'tasks.projection.json'), value);
    },
  };
}

test('counts status aliases case-insensitively and includes other tasks in total', (t) => {
  const { root, write } = fixture(t);
  write(JSON.stringify({ tasks: [
    { status: 'DONE' },
    { status: 'Accepted' },
    { status: 'ACTIVE' },
    { status: 'in_progress' },
    { status: 'Review' },
    { status: 'READY' },
    { status: 'open' },
    { status: '' },
    {},
  ] }));
  assert.deepStrictEqual(readTaskCounts(root), {
    total: 9, done: 2, active: 2, review: 2,
  });
});

test('empty, missing, and non-array task collections produce zero counts', (t) => {
  const { root, write } = fixture(t);
  for (const value of [{ tasks: [] }, {}, { tasks: null }, { tasks: {} }]) {
    write(JSON.stringify(value));
    assert.deepStrictEqual(readTaskCounts(root), {
      total: 0, done: 0, active: 0, review: 0,
    });
  }
});

test('missing, empty, and invalid projection files return null', (t) => {
  const { root, write } = fixture(t);
  assert.strictEqual(readTaskCounts(root), null);
  for (const text of ['', '{invalid json', 'null']) {
    write(text);
    assert.strictEqual(readTaskCounts(root), null);
  }
});
}

// ---- test/wiki--find-suggested-sources.test.js ----
{
const { findSuggestedSources } = require('../lib/wiki');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-suggested-sources-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(relativePath, content = '') {
      const target = path.join(root, relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    },
  };
}

test('suggests existing candidates in priority order and respects the limit', (t) => {
  const { root, write } = fixture(t);
  // Create files in a different order from their suggestion priority.
  for (const file of ['commands/wiki.js', 'package.json', 'atris.md', 'README.md', 'unlisted.md']) {
    write(file);
  }

  assert.deepStrictEqual(findSuggestedSources(root), ['README.md', 'atris.md', 'package.json']);
  assert.deepStrictEqual(findSuggestedSources(root, 1), ['README.md']);
  assert.deepStrictEqual(findSuggestedSources(root, 20), [
    'README.md', 'atris.md', 'package.json', 'commands/wiki.js',
  ]);
});

test('excludes normalized sources from nested wiki pages and ignores non-list sources', (t) => {
  const { root, write } = fixture(t);
  for (const file of ['README.md', 'atris/CLAUDE.md', 'package.json', 'commands/init.js']) {
    write(file);
  }
  write('atris/wiki/concepts/nested/relative.md',
    '---\nsources: [./README.md, commands/../commands/init.js]\n---\n# Relative sources\n');
  write('atris/wiki/people/absolute.md',
    `---\nsources:\n  - "${path.join(root, 'atris/CLAUDE.md')}"\n  - https://example.com/source\n  - hubspot\n---\n# Absolute source\n`);
  write('atris/wiki/systems/scalar.md', '---\nsources: package.json\n---\n');
  write('atris/wiki/briefs/no-frontmatter.md', '# No source receipts\n');

  assert.deepStrictEqual(findSuggestedSources(root), ['package.json']);
});

test('returns no suggestions for empty, missing, or fully ingested projects', (t) => {
  const { root, write } = fixture(t);
  assert.deepStrictEqual(findSuggestedSources(root), []);
  assert.deepStrictEqual(findSuggestedSources(path.join(root, 'missing')), []);

  write('README.md');
  write('atris/wiki/briefs/complete.md', '---\nsources: [README.md]\n---\n');
  assert.deepStrictEqual(findSuggestedSources(root), []);
});
}

// ---- test/map-refs--fix-map-refs.test.js ----
{
const { fixMapRefs, checkMapRefs } = require('../lib/map-refs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-fix-map-refs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(name, text) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    },
    read(name) { return fs.readFileSync(path.join(root, name), 'utf8'); },
  };
}

test('fixMapRefs pins multiple references on one line to their names and is idempotent', t => {
  const f = fixture(t);
  const source = Array(14).fill('// padding');
  source[9] = 'function firstHelper() {}';
  source[13] = 'const secondHelper = () => {};';
  f.write('src/helpers.js', source.join('\n'));
  f.write('atris/MAP.md', '# Helpers\nSee `src/helpers.js:1` `firstHelper` and `src/helpers.js:2` `secondHelper`.\n');

  assert.deepStrictEqual(fixMapRefs(f.root), {
    changes: [
      { map_line: 2, from: 'src/helpers.js:1', to: 'src/helpers.js', symbol: 'firstHelper' },
      { map_line: 2, from: 'src/helpers.js:2', to: 'src/helpers.js', symbol: 'secondHelper' },
    ],
    left: [],
  });
  const expected = '# Helpers\nSee `src/helpers.js` `firstHelper` and `src/helpers.js` `secondHelper`.\n';
  assert.strictEqual(f.read('atris/MAP.md'), expected);
  assert.deepStrictEqual(fixMapRefs(f.root), { changes: [], left: [] });
  assert.strictEqual(f.read('atris/MAP.md'), expected);
});

test('fixMapRefs drops a moved range and its anchor and keeps the line endings', t => {
  const f = fixture(t);
  f.write('src/end.js', Array(7).fill('// padding').concat('function endHelper() {}').join('\n'));
  f.write('docs/routes.md', 'Routes\r\n`./src/end.js:1-4#details` (`endHelper`)\r\n');

  assert.deepStrictEqual(fixMapRefs(f.root, 'docs/routes.md'), {
    changes: [{ map_line: 2, from: './src/end.js:1-4#details', to: './src/end.js', symbol: 'endHelper' }],
    left: [],
  });
  assert.strictEqual(f.read('docs/routes.md'), 'Routes\r\n`./src/end.js` (`endHelper`)\r\n');
  assert.deepStrictEqual(fixMapRefs(f.root, 'docs/routes.md'), { changes: [], left: [] });
});

test('fixMapRefs leaves ambiguous, absent, and out-of-range references unchanged', t => {
  const f = fixture(t);
  const source = Array(12).fill('// padding');
  source[7] = 'function duplicate() {}';
  source[11] = 'function duplicate() {}';
  f.write('src/helpers.js', source.join('\n'));
  const original = [
    '`src/helpers.js:1` `duplicate`',
    '`src/helpers.js:1` `absentHelper`',
    '`src/missing.js:1`',
    '`src/helpers.js:99`',
    '`src/helpers.js:8`',
  ].join('\n');
  f.write('atris/MAP.md', original);

  const result = fixMapRefs(f.root);
  assert.deepStrictEqual(result.changes, []);
  assert.deepStrictEqual(result.left.map(ref => [ref.raw, ref.status]), [
    ['src/helpers.js:1', 'ambiguous'],
    ['src/helpers.js:1', 'missing'],
    ['src/missing.js:1', 'missing-file'],
    ['src/helpers.js:99', 'missing'],
  ]);
  assert.deepStrictEqual(result.left[0].lines, [8, 12]);
  assert.strictEqual(result.left[1].reason, 'absentHelper is not in the file');
  assert.strictEqual(result.left[3].reason, 'line out of range');
  assert.strictEqual(f.read('atris/MAP.md'), original);
});

test('fixMapRefs handles an empty map and reports a missing map', t => {
  const f = fixture(t);
  f.write('atris/MAP.md', '');
  assert.deepStrictEqual(fixMapRefs(f.root), { changes: [], left: [] });
  assert.strictEqual(f.read('atris/MAP.md'), '');
  assert.throws(() => fixMapRefs(f.root, 'missing.md'), { code: 'ENOENT' });
  assert.strictEqual(fs.existsSync(path.join(f.root, 'missing.md')), false);
});

// A ref to a file the named parser does not read (go, rust, and so on) must keep
// its line number. Dropping it would turn the ref into plain text that no check
// sees, so deleting that code would no longer be noticed.
test('fixMapRefs keeps line refs to other file types checked, and still moves them', t => {
  const f = fixture(t);
  f.write('cmd/server.go', ['package main', '', 'import "net/http"', '', 'func HandleRequest(w http.ResponseWriter, r *http.Request) {}'].join('\n'));
  f.write('src/config.rs', 'pub fn parse_config() {}\n');
  f.write('atris/MAP.md', '- `cmd/server.go:1` `HandleRequest` serves.\n- `src/config.rs:1` (`parse_config`) reads.\n');

  assert.deepStrictEqual(checkMapRefs(f.root, f.read('atris/MAP.md')).total, 2);
  const result = fixMapRefs(f.root);
  assert.deepStrictEqual(result.changes, [
    { map_line: 1, from: 'cmd/server.go:1', to: 'cmd/server.go:5', symbol: 'HandleRequest' },
  ]);
  const expected = '- `cmd/server.go:5` `HandleRequest` serves.\n- `src/config.rs:1` (`parse_config`) reads.\n';
  assert.strictEqual(f.read('atris/MAP.md'), expected);
  const after = checkMapRefs(f.root, expected);
  assert.deepStrictEqual([after.total, after.ok], [2, 2]);

  fs.rmSync(path.join(f.root, 'cmd/server.go'));
  fs.rmSync(path.join(f.root, 'src/config.rs'));
  const gone = checkMapRefs(f.root, expected);
  assert.deepStrictEqual([gone.total, gone.missing_file], [2, 2]);
});
}

// ---- test/agent-today--folder-aliases.test.js ----
{
const { folderAliases } = require('../lib/agent-today');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-aliases-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return fs.realpathSync(root);
}

test('an ordinary folder appears once, including when PWD repeats it', (t) => {
  const root = fixture(t);
  assert.deepStrictEqual(folderAliases(root), [root]);
  assert.deepStrictEqual(folderAliases(root, { PWD: root }), [root]);
});

test('symbolic links follow the real folder in cwd then PWD order', (t) => {
  const root = fixture(t);
  const target = path.join(root, 'target');
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  fs.mkdirSync(target);
  fs.symlinkSync(target, first, 'dir');
  fs.symlinkSync(target, second, 'dir');

  assert.deepStrictEqual(folderAliases(first, { PWD: second }), [target, first, second]);
  assert.deepStrictEqual(folderAliases(first, { PWD: first }), [target, first]);
  assert.deepStrictEqual(folderAliases(target, { PWD: second }), [target, second]);
});

test('unrelated, missing, relative, and empty PWD values add no aliases', (t) => {
  const root = fixture(t);
  const target = path.join(root, 'target');
  const other = path.join(root, 'other');
  fs.mkdirSync(target);
  fs.mkdirSync(other);

  for (const pwd of [other, path.join(root, 'missing'), 'target', '']) {
    assert.deepStrictEqual(folderAliases(target, { PWD: pwd }), [target]);
  }
});

test('a missing cwd is preserved when resolution fails', (t) => {
  const root = fixture(t);
  const missing = path.join(root, 'missing');
  assert.deepStrictEqual(folderAliases(missing, { PWD: root }), [missing]);
  assert.deepStrictEqual(folderAliases(missing, { PWD: missing }), [missing]);
});
}

// ---- test/first-minute--write-later-note.test.js ----
{
const { writeLaterNote } = require('../lib/first-minute');

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-write-later-note-'));
}

function notePath(root) {
  return path.join(root, '.atris-later');
}

function removeRoot(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

test('writeLaterNote saves a cleaned sentence and replaces the previous note', () => {
  const root = makeRoot();
  try {
    const first = writeLaterNote(root, '  Ship   the\nnotes!!!  ');
    assert.strictEqual(first, 'Ship the notes');
    assert.strictEqual(fs.readFileSync(notePath(root), 'utf8'), 'Ship the notes\n');

    const second = writeLaterNote(root, 'finish the notes app.');
    assert.strictEqual(second, 'finish the notes app');
    assert.strictEqual(fs.readFileSync(notePath(root), 'utf8'), 'finish the notes app\n');
  } finally {
    removeRoot(root);
  }
});

test('writeLaterNote clips a long sentence on a word boundary', () => {
  const root = makeRoot();
  try {
    const sentence = 'finish the notes before the friday demo and then send the written recap to the whole team';
    const saved = writeLaterNote(root, sentence);
    assert.strictEqual(
      saved,
      'finish the notes before the friday demo and then send the written...',
    );
    assert.strictEqual(saved.length <= 72, true);
    assert.strictEqual(fs.readFileSync(notePath(root), 'utf8'), `${saved}\n`);
  } finally {
    removeRoot(root);
  }
});

test('writeLaterNote writes nothing for an empty or punctuation-only sentence', () => {
  const root = makeRoot();
  try {
    assert.strictEqual(writeLaterNote(root, ''), '');
    assert.strictEqual(writeLaterNote(root, '   \n\t  '), '');
    assert.strictEqual(writeLaterNote(root, '???'), '');
    assert.strictEqual(fs.existsSync(notePath(root)), false);
  } finally {
    removeRoot(root);
  }
});

test('writeLaterNote throws when the folder does not exist and leaves no note', () => {
  const root = makeRoot();
  try {
    const missing = path.join(root, 'missing-room');
    assert.throws(
      () => writeLaterNote(missing, 'finish the notes app'),
      (err) => err && err.code === 'ENOENT',
    );
    assert.strictEqual(fs.existsSync(path.join(missing, '.atris-later')), false);
    assert.strictEqual(fs.existsSync(notePath(root)), false);
  } finally {
    removeRoot(root);
  }
});
}

// ---- test/wiki--wiki-metabolism-nudge.test.js ----
{
const { wikiMetabolismNudge } = require('../lib/wiki');

const NUDGE = 'the wiki has grown a lot since its last pruning; run: atris wiki consolidate';

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-wiki-nudge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function wikiDir(root, mode) {
  return path.join(root, mode === 'private' ? '.atris/presidio' : 'atris/wiki');
}

function writeIndex(root, count, mode = 'public') {
  const dir = wikiDir(root, mode);
  fs.mkdirSync(dir, { recursive: true });
  const lines = Array.from({ length: count }, (_, index) => `- entry ${index}`);
  fs.writeFileSync(path.join(dir, 'index.md'), `# index\n\n${lines.join('\n')}\n`, 'utf8');
  return dir;
}

function writePages(root, folder, count) {
  const dir = path.join(root, 'atris', 'wiki', folder);
  fs.mkdirSync(dir, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    fs.writeFileSync(path.join(dir, `page-${index}.md`), `# page ${index}\n`, 'utf8');
  }
}

function writeMarker(root, counts) {
  const markerPath = path.join(root, '.atris', 'state', 'wiki.metabolism.json');
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, `${JSON.stringify({
    lastConsolidatedAt: '2020-01-15T00:00:00.000Z',
    entryCountAtConsolidation: counts,
  }, null, 2)}\n`, 'utf8');
}

test('a small wiki returns no nudge', (t) => {
  const root = tempRoot(t);
  const dir = writeIndex(root, 3);
  fs.mkdirSync(path.join(dir, 'concepts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'concepts', 'one.md'), '# one\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'log.md'), '# log\n\n- 09:00 INGEST one\n  - detail stays nested\n', 'utf8');

  assert.strictEqual(wikiMetabolismNudge(root), '');
  assert.strictEqual(wikiMetabolismNudge(root, 'public'), '');
});

test('the nudge starts only past the budget and growth edges', (t) => {
  const atBudget = tempRoot(t);
  writeIndex(atBudget, 40);
  assert.strictEqual(wikiMetabolismNudge(atBudget), '');

  const overBudget = tempRoot(t);
  writeIndex(overBudget, 41);
  assert.strictEqual(wikiMetabolismNudge(overBudget), NUDGE);
  assert.strictEqual(wikiMetabolismNudge(overBudget, 'PRIVATE'), NUDGE);
  assert.strictEqual(wikiMetabolismNudge(overBudget, 'private'), '');

  const grewNine = tempRoot(t);
  writePages(grewNine, 'systems', 9);
  writeMarker(grewNine, { 'systems/': 0 });
  assert.strictEqual(wikiMetabolismNudge(grewNine), '');

  const grewTen = tempRoot(t);
  writePages(grewTen, 'systems', 10);
  writeMarker(grewTen, { 'systems/': 0 });
  assert.strictEqual(wikiMetabolismNudge(grewTen), NUDGE);

  const shrunk = tempRoot(t);
  writePages(shrunk, 'concepts', 2);
  writeMarker(shrunk, { 'concepts/': 12 });
  assert.strictEqual(wikiMetabolismNudge(shrunk), '');

  const privateRoot = tempRoot(t);
  writeIndex(privateRoot, 41, 'private');
  assert.strictEqual(wikiMetabolismNudge(privateRoot, 'private'), NUDGE);
  assert.strictEqual(wikiMetabolismNudge(privateRoot, 'public'), '');
});

test('an empty wiki and a broken surface stay quiet', (t) => {
  const empty = tempRoot(t);
  assert.strictEqual(wikiMetabolismNudge(empty), '');

  const broken = tempRoot(t);
  fs.mkdirSync(path.join(broken, 'atris', 'wiki', 'index.md'), { recursive: true });
  assert.strictEqual(wikiMetabolismNudge(broken), '');

  const badMarker = tempRoot(t);
  writeIndex(badMarker, 2);
  const markerPath = path.join(badMarker, '.atris', 'state', 'wiki.metabolism.json');
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, '{not json', 'utf8');
  assert.strictEqual(wikiMetabolismNudge(badMarker), '');

  assert.strictEqual(wikiMetabolismNudge(null), '');
});
}

// ---- test/clean--find-stale-pages.test.js ----
{
const { findStalePages } = require('../commands/clean');

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-find-stale-pages-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const atrisDir = path.join(cwd, 'atris');
  function write(relative, content) {
    const file = path.join(cwd, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }
  return { cwd, atrisDir, write };
}

function page(source) {
  return `---\nlast_compiled: 2001-02-03\nsources:\n  - ${source}\n---\n# Page\n`;
}

test('findStalePages recursively reports missing sources with their original annotation', (t) => {
  const { cwd, atrisDir, write } = fixture(t);
  const source = 'src/missing.js:10-20 (example function)';
  const file = write('atris/wiki/concepts/example.md', page(source));
  assert.deepStrictEqual(findStalePages(cwd, atrisDir), [{
    page: file,
    staleSource: `${source} (missing)`,
    compiledDate: '2001-02-03',
    sourceDate: 'N/A',
  }]);
});

test('findStalePages resolves page-relative sources and ignores unchanged or non-file sources', (t) => {
  const { cwd, atrisDir, write } = fixture(t);
  const source = write('atris/wiki/source.txt', 'unchanged source\n');
  // Earlier than the compilation day in every time zone, so git is never needed.
  const modified = new Date('2000-01-01T12:00:00Z');
  fs.utimesSync(source, modified, modified);
  write('atris/wiki/page.md', page('source.txt:1 (local source)'));
  write('atris/wiki/external.md', page('https://example.com/docs.md'));
  write('atris/wiki/prose.md', page('Reference documentation'));
  assert.deepStrictEqual(findStalePages(cwd, atrisDir), []);
});

test('findStalePages skips excluded directories, non-markdown files, and incomplete frontmatter', (t) => {
  const { cwd, atrisDir, write } = fixture(t);
  for (const directory of ['archive', 'runs', 'qa', 'node_modules', '.git']) {
    write(`atris/wiki/${directory}/ignored.md`, page('missing.txt'));
  }
  write('atris/wiki/ignored.txt', page('missing.txt'));
  write('atris/wiki/plain.md', '# No frontmatter\n');
  write('atris/wiki/unclosed.md', '---\nlast_compiled: 2001-02-03\nsources:\n  - missing.txt\n');
  write('atris/wiki/no-date.md', '---\nsources:\n  - missing.txt\n---\n');
  write('atris/wiki/no-sources.md', '---\nlast_compiled: 2001-02-03\n---\n');
  assert.deepStrictEqual(findStalePages(cwd, atrisDir), []);
});

test('findStalePages returns an empty list for missing and empty directories', (t) => {
  const { cwd, atrisDir } = fixture(t);
  assert.deepStrictEqual(findStalePages(cwd, atrisDir), []);
  fs.mkdirSync(atrisDir);
  assert.deepStrictEqual(findStalePages(cwd, atrisDir), []);
});
}

// ---- test/clean--find-stale-tasks.test.js ----
{
const { findStaleTasks } = require('../commands/clean');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-stale-tasks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Undated claims exercise the supported fallback without reading the clock.
test('reports an undated claim in progress and ignores completed tasks', (t) => {
  const dir = fixture(t);
  const content = [
    '## In Progress',
    '### Task: First task   ',
    '**Claimed by:** alice',
    '## Done',
    '### Task: Completed task',
    '**Claimed by:** carol',
  ].join('\n');
  const file = path.join(dir, 'TODO.md');
  fs.writeFileSync(file, content);

  assert.deepStrictEqual(findStaleTasks(dir), [
    { title: 'First task', claimed: '**Claimed by:** alice', daysSinceClaim: '?' },
  ]);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), content);
});

test('falls back to legacy tasks but gives an existing TODO file precedence', (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'TASK_CONTEXTS.md'),
    '## In Progress\n### Task: Legacy task\n**Claimed by:** dana');
  assert.deepStrictEqual(findStaleTasks(dir), [
    { title: 'Legacy task', claimed: '**Claimed by:** dana', daysSinceClaim: '?' },
  ]);

  fs.writeFileSync(path.join(dir, 'TODO.md'), '## In Progress\n');
  assert.deepStrictEqual(findStaleTasks(dir), []);
});

test('returns no tasks for missing files, empty content, or no in-progress section', (t) => {
  const dir = fixture(t);
  assert.deepStrictEqual(findStaleTasks(dir), []);
  for (const content of ['', '## In Progress\n   \n## Done\n',
    '## In Progress\n### Task: Unclaimed task\nNo owner yet.',
    '## Done\n### Task: Finished\n**Claimed by:** erin']) {
    fs.writeFileSync(path.join(dir, 'TODO.md'), content);
    assert.deepStrictEqual(findStaleTasks(dir), []);
  }
});
}

// ---- test/agent-today--has-activity.test.js ----
{
const { hasActivity } = require('../lib/agent-today');

const quiet = { sessions: { claude: 0, codex: 0 }, commits: [] };

test('hasActivity is true when a person ran agent sessions', () => {
  assert.strictEqual(hasActivity({ sessions: { claude: 2, codex: 0 }, commits: [] }), true);
  assert.strictEqual(hasActivity({ sessions: { claude: 0, codex: 1 }, commits: [] }), true);
});

test('hasActivity is true when agents ran on their own', () => {
  assert.strictEqual(hasActivity({ sessions: { claude: 0, codex: 0 }, autoRuns: 1, commits: [] }), true);
});

test('hasActivity is true on commits alone, no sessions', () => {
  assert.strictEqual(hasActivity({ sessions: { claude: 0, codex: 0 }, commits: ['fix the thing'] }), true);
});

test('hasActivity is false for null, undefined, and a quiet day', () => {
  assert.strictEqual(hasActivity(null), false);
  assert.strictEqual(hasActivity(undefined), false);
  assert.strictEqual(hasActivity(quiet), false);
  assert.strictEqual(hasActivity({ ...quiet, autoRuns: 0, unsaved: 3 }), false);
});
}

// ---- test/engine-registry--roster-decided.test.js ----
{
const { rosterDecided, ROSTER_LAYERS } = require('../lib/engine-registry');

test('rosterDecided is true for each roster line source', () => {
  assert.strictEqual(rosterDecided('session'), true);
  assert.strictEqual(rosterDecided('project'), true);
  assert.strictEqual(rosterDecided('machine'), true);
});

test('rosterDecided agrees with every entry in ROSTER_LAYERS', () => {
  assert.deepStrictEqual([...ROSTER_LAYERS], ['session', 'project', 'machine']);
  for (const layer of ROSTER_LAYERS) {
    assert.strictEqual(rosterDecided(layer), true, `${layer} should count as decided`);
  }
});

test('rosterDecided is false for router, default, none, and unknown sources', () => {
  assert.strictEqual(rosterDecided('router'), false);
  assert.strictEqual(rosterDecided('default'), false);
  assert.strictEqual(rosterDecided('none'), false);
  assert.strictEqual(rosterDecided('roster'), false);
  assert.strictEqual(rosterDecided('something-else'), false);
});

test('rosterDecided is false for empty and missing input', () => {
  assert.strictEqual(rosterDecided(), false);
  assert.strictEqual(rosterDecided(undefined), false);
  assert.strictEqual(rosterDecided(null), false);
  assert.strictEqual(rosterDecided(''), false);
});

test('rosterDecided matches exactly: no case folding, trimming, or coercion', () => {
  assert.strictEqual(rosterDecided('Session'), false);
  assert.strictEqual(rosterDecided('PROJECT'), false);
  assert.strictEqual(rosterDecided(' machine'), false);
  assert.strictEqual(rosterDecided('machine '), false);
  assert.strictEqual(rosterDecided(['session']), false);
  assert.strictEqual(rosterDecided({ source: 'session' }), false);
  assert.strictEqual(rosterDecided(0), false);
});

test('rosterDecided handles a result shaped like a team resolution', () => {
  const rosterPick = { job: 'build', source: 'project', engine: 'codex' };
  const routerPick = { job: 'build', source: 'router', engine: 'codex' };
  assert.strictEqual(rosterDecided(rosterPick.source), true);
  assert.strictEqual(rosterDecided(routerPick.source), false);
});
}

// ---- test/next-moves--latest-suggested-target.test.js ----
{
const { latestSuggestedTarget } = require('../lib/next-moves');

// Each test gets its own throwaway workspace under the OS temp dir, so nothing
// reads or writes the real machine.
function makeWorkspace(reports = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'next-moves-target-'));
  const dir = path.join(root, 'atris', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(reports)) {
    fs.writeFileSync(path.join(dir, name), text, 'utf8');
  }
  return root;
}

function cleanup(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

test('latestSuggestedTarget: reads the Suggested target line from a report', () => {
  const root = makeWorkspace({
    '2026-10-22.md': '# Proof timeline\n\nWhat happened: the sync ran.\n\nSuggested target: Add the dry-run flag to atris sync.\n',
  });
  try {
    assert.strictEqual(latestSuggestedTarget(root), 'Add the dry-run flag to atris sync');
  } finally {
    cleanup(root);
  }
});

test('latestSuggestedTarget: newest report wins, and the last target line in a file wins', () => {
  const root = makeWorkspace({
    '2026-10-20.md': 'Suggested target: Old target from two days ago.\n',
    '2026-10-21.md': 'Suggested target: Middle target.\n',
    '2026-10-22.md': 'Suggested target: First try in this file.\nSuggested target: Second try in this file.\n',
  });
  try {
    assert.strictEqual(latestSuggestedTarget(root), 'Second try in this file');
  } finally {
    cleanup(root);
  }
});

test('latestSuggestedTarget: strips markdown decoration and trailing punctuation', () => {
  const root = makeWorkspace({
    '2026-10-22.md': 'Suggested target: **`Fix` the _loop_ #1**!\n',
  });
  try {
    assert.strictEqual(latestSuggestedTarget(root), 'Fix the loop 1');
  } finally {
    cleanup(root);
  }
});

test('latestSuggestedTarget: skips a newer report with no target, and a blank target, and non-md files', () => {
  const root = makeWorkspace({
    '2026-10-23.txt': 'Suggested target: Not a markdown report, so ignored.\n',
    '2026-10-22.md': '# Report with no target line\n\nSuggested target:   \n',
    '2026-10-21.md': 'Suggested target: older real target.\n',
  });
  try {
    assert.strictEqual(latestSuggestedTarget(root), 'Older real target');
  } finally {
    cleanup(root);
  }
});

test('latestSuggestedTarget: empty string when there is no reports directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'next-moves-target-empty-'));
  try {
    assert.strictEqual(latestSuggestedTarget(root), '');
  } finally {
    cleanup(root);
  }
});

test('latestSuggestedTarget: empty string when no report has a target line', () => {
  const root = makeWorkspace({
    '2026-10-22.md': '# Nothing to suggest here\n\nAll checks passed.\n',
  });
  try {
    assert.strictEqual(latestSuggestedTarget(root), '');
  } finally {
    cleanup(root);
  }
});
}

// ---- test/wiki--record-wiki-consolidation.test.js ----
{
const { recordWikiConsolidation } = require('../lib/wiki');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-consolidation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, relativePath, content = '# page\n') {
  const destination = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, content);
}

function savedCounts(root) {
  // The timestamp is generated internally and is deliberately not asserted.
  return JSON.parse(fs.readFileSync(
    path.join(root, '.atris/state/wiki.metabolism.json'), 'utf8'
  )).entryCountAtConsolidation;
}

test('records public wiki bullet and recursive markdown page counts', (t) => {
  const root = fixture(t);
  write(root, 'atris/wiki/index.md', '# index\n- first\n  - nested\n* ignored\n-   \n');
  write(root, 'atris/wiki/log.md', '# log\n- event\n  - detail\n- another\n');
  write(root, 'atris/wiki/people/person.md');
  write(root, 'atris/wiki/people/nested/other.md');
  write(root, 'atris/wiki/people/notes.txt');
  write(root, 'atris/wiki/systems/tool.md');
  write(root, 'atris/wiki/concepts/idea.md');
  write(root, 'atris/wiki/briefs/summary.md');
  write(root, 'atris/wiki/unrelated/ignored.md');
  const expected = {
    'index.md': 2, 'log.md': 2, 'people/': 2,
    'systems/': 1, 'concepts/': 1, 'briefs/': 1,
  };

  const result = recordWikiConsolidation(root);

  assert.deepStrictEqual(result.entryCountAtConsolidation, expected);
  assert.deepStrictEqual(savedCounts(root), expected);
  assert.strictEqual(fs.readFileSync(path.join(root, 'atris/wiki/people/person.md'), 'utf8'), '# page\n');
});

test('private mode replaces an existing marker using only private wiki counts', (t) => {
  const root = fixture(t);
  write(root, 'atris/wiki/people/public.md');
  write(root, '.atris/presidio/index.md', '- private\n');
  write(root, '.atris/presidio/concepts/nested/private.md');
  write(root, '.atris/state/wiki.metabolism.json', JSON.stringify({
    lastConsolidatedAt: '2000-01-01T00:00:00.000Z',
    entryCountAtConsolidation: { 'people/': 99, obsolete: 5 },
  }));
  const expected = {
    'index.md': 1, 'log.md': 0, 'people/': 0,
    'systems/': 0, 'concepts/': 1, 'briefs/': 0,
  };

  const result = recordWikiConsolidation(root, 'private');

  assert.deepStrictEqual(result.entryCountAtConsolidation, expected);
  assert.deepStrictEqual(savedCounts(root), expected);
});

test('a missing wiki records zero counts without creating a wiki scaffold', (t) => {
  const root = fixture(t);
  const expected = {
    'index.md': 0, 'log.md': 0, 'people/': 0,
    'systems/': 0, 'concepts/': 0, 'briefs/': 0,
  };

  const result = recordWikiConsolidation(root);

  assert.deepStrictEqual(result.entryCountAtConsolidation, expected);
  assert.deepStrictEqual(savedCounts(root), expected);
  assert.strictEqual(fs.existsSync(path.join(root, 'atris/wiki')), false);
});
}

// ---- test/state-home--test-state-fenced.test.js ----
{
const { testStateFenced } = require('../lib/state-home');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-state-fenced-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // Supply a complete environment so ambient test and Atris settings cannot
  // affect the result. The protected-home seam avoids using the account home.
  return { HOME: home, ATRIS_TEST_PROTECTED_HOME: home };
}

test('fences a protected home only when a test marker is present', (t) => {
  const env = fixture(t);
  assert.strictEqual(testStateFenced(env), false);
  assert.strictEqual(testStateFenced({ ...env, NODE_TEST_CONTEXT: 'child-v8' }), true);
  assert.strictEqual(testStateFenced({ ...env, ATRIS_TEST_STATE_DIR: path.join(env.HOME, 'state') }), true);
  assert.strictEqual(testStateFenced({ ...env, NODE_TEST_CONTEXT: '', ATRIS_TEST_STATE_DIR: '' }), false);
});

test('keeps an explicitly isolated home outside the fence', (t) => {
  const env = fixture(t);
  const isolated = path.join(env.HOME, 'isolated');
  fs.mkdirSync(isolated);
  assert.strictEqual(testStateFenced({ ...env, HOME: isolated, NODE_TEST_CONTEXT: 'child-v8' }), false);
  assert.strictEqual(testStateFenced({ ...env, HOME: path.join(isolated, 'missing'), NODE_TEST_CONTEXT: 'child-v8' }), false);
});

test('recognizes a symlink spelling of the protected home', (t) => {
  const env = fixture(t);
  const target = path.join(env.HOME, 'target');
  const alias = path.join(env.HOME, 'alias');
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, 'junction');
  assert.strictEqual(testStateFenced({ ...env, HOME: alias, ATRIS_TEST_PROTECTED_HOME: target, NODE_TEST_CONTEXT: 'child-v8' }), true);
});

test('only the exact real-home opt-out disables an active fence', (t) => {
  const env = { ...fixture(t), NODE_TEST_CONTEXT: 'child-v8' };
  assert.strictEqual(testStateFenced({ ...env, ATRIS_TEST_REAL_HOME: '1' }), false);
  assert.strictEqual(testStateFenced({ ...env, ATRIS_TEST_REAL_HOME: '0' }), true);
  assert.strictEqual(testStateFenced({ ...env, ATRIS_TEST_REAL_HOME: '' }), true);
});
}

// ---- test/sync--ensure-workspace-state-files.test.js ----
{
const { ensureWorkspaceStateFiles } = require('../commands/sync');

const names = ['_sync.json', 'events.jsonl', 'episodes.jsonl', 'scorecards.jsonl'];
const relativePaths = names.map(name => path.join('.atris', 'state', name));

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-sync-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function metadata(root) {
  const result = JSON.parse(fs.readFileSync(path.join(root, '.atris', 'state', '_sync.json'), 'utf8'));
  // The generated timestamp is deliberately excluded from date-independent checks.
  delete result.updated_at;
  return result;
}

test('creates state files with supplied workspace metadata and empty logs', t => {
  const root = workspace(t);
  const params = {
    slug: 'sample-lab', business_id: 'business-123',
    workspace_id: 'workspace-456', workspace_template: 'research',
  };

  assert.deepStrictEqual(ensureWorkspaceStateFiles(root, params), relativePaths);
  assert.deepStrictEqual(metadata(root), {
    workspace_slug: 'sample-lab', business_id: 'business-123',
    workspace_id: 'workspace-456', workspace_template: 'research',
    status: 'initialized-local', source: 'workspace template bootstrap',
  });
  const stateDir = path.join(root, '.atris', 'state');
  assert.deepStrictEqual(fs.readdirSync(stateDir).sort(), [...names].sort());
  for (const name of names.slice(1)) {
    assert.strictEqual(fs.readFileSync(path.join(stateDir, name), 'utf8'), '');
  }
});

test('empty metadata uses local business defaults', t => {
  const root = workspace(t);
  assert.deepStrictEqual(ensureWorkspaceStateFiles(root, {}), relativePaths);
  assert.deepStrictEqual(metadata(root), {
    workspace_slug: 'business', business_id: '', workspace_id: '',
    workspace_template: 'business', status: 'initialized-local',
    source: 'workspace template bootstrap',
  });
});

test('preserves existing files and returns only missing files, then nothing on repeat', t => {
  const root = workspace(t);
  const stateDir = path.join(root, '.atris', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const existing = { '_sync.json': '{"custom":true}\n', 'events.jsonl': '' };
  for (const [name, content] of Object.entries(existing)) {
    fs.writeFileSync(path.join(stateDir, name), content);
  }

  assert.deepStrictEqual(ensureWorkspaceStateFiles(root, { slug: 'replacement' }), relativePaths.slice(2));
  const before = names.map(name => fs.readFileSync(path.join(stateDir, name), 'utf8'));
  assert.deepStrictEqual(ensureWorkspaceStateFiles(root, {}), []);
  assert.deepStrictEqual(names.map(name => fs.readFileSync(path.join(stateDir, name), 'utf8')), before);
  for (const [name, content] of Object.entries(existing)) {
    assert.strictEqual(fs.readFileSync(path.join(stateDir, name), 'utf8'), content);
  }
});

test('dry run reports missing files without creating directories or changing existing files', t => {
  const root = workspace(t);
  assert.deepStrictEqual(ensureWorkspaceStateFiles(root, {}, { dryRun: true }), relativePaths);
  assert.deepStrictEqual(fs.readdirSync(root), []);

  const stateDir = path.join(root, '.atris', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'events.jsonl'), 'saved event\n');
  assert.deepStrictEqual(
    ensureWorkspaceStateFiles(root, {}, { dryRun: true }),
    relativePaths.filter(p => p !== path.join('.atris', 'state', 'events.jsonl')),
  );
  assert.deepStrictEqual(fs.readdirSync(stateDir), ['events.jsonl']);
  assert.strictEqual(fs.readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8'), 'saved event\n');
});
}

// ---- test/agent-today--start-of-today.test.js ----
{
const { startOfToday } = require('../lib/agent-today');

// Fixed dates only. Built with local-time constructors, so the expected
// values line up with the local-time setHours() inside startOfToday.
function localParts(d) {
  return [
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
    d.getMilliseconds(),
  ];
}

test('startOfToday rounds a mid-day time down to local midnight of the same day', () => {
  const noon = new Date(2026, 9, 23, 15, 42, 7, 519);
  const start = startOfToday(noon);

  assert.deepStrictEqual(localParts(start), [2026, 9, 23, 0, 0, 0, 0]);
  assert.strictEqual(start.getTime(), new Date(2026, 9, 23).getTime());
});

test('startOfToday keeps the same day for a time just before midnight and does not mutate its input', () => {
  const lastMoment = new Date(2026, 9, 23, 23, 59, 59, 999);
  const before = lastMoment.getTime();

  const start = startOfToday(lastMoment);

  assert.deepStrictEqual(localParts(start), [2026, 9, 23, 0, 0, 0, 0]);
  assert.strictEqual(lastMoment.getTime(), before, 'input Date must not be changed');
  assert.notStrictEqual(start, lastMoment, 'should return a new Date, not the same object');
});

test('startOfToday accepts a local date-time string and a timestamp', () => {
  const fromString = startOfToday('2026-10-23T18:00:00');
  assert.deepStrictEqual(localParts(fromString), [2026, 9, 23, 0, 0, 0, 0]);

  const fromNumber = startOfToday(new Date(2026, 9, 23, 9, 5).getTime());
  assert.deepStrictEqual(localParts(fromNumber), [2026, 9, 23, 0, 0, 0, 0]);
});

test('startOfToday returns an invalid Date instead of throwing for unparseable input', () => {
  let result;
  assert.doesNotThrow(() => {
    result = startOfToday('not a real date');
  });

  assert.ok(result instanceof Date);
  assert.ok(Number.isNaN(result.getTime()), 'expected an Invalid Date');
});
}

// ---- test/fleet-report-pnl.test.js ----
{
const { formatScoreboardPnl } = require('../commands/fleet-report');

test('no scoreboard yields no pnl line', () => {
  assert.strictEqual(formatScoreboardPnl(null), '');
  assert.strictEqual(formatScoreboardPnl(undefined), '');
});

test('a missing compute cost never renders as $NaN to the owner', () => {
  // ec2 cost present, compute cost absent: the old code did undefined + 0 = NaN
  const line = formatScoreboardPnl({ revenue_mrr_usd: 500, ec2_cost_usd: 3, profit_daily_usd: 12 });
  assert.ok(!line.includes('NaN'), `pnl leaked NaN: ${line}`);
  assert.strictEqual(line, ' | mrr $500 cost $3.00/d profit $12/d');
});

test('missing mrr and profit render as $0, never $undefined', () => {
  const line = formatScoreboardPnl({ ec2_cost_usd: 3 });
  assert.ok(!line.includes('undefined'), `pnl leaked undefined: ${line}`);
  assert.strictEqual(line, ' | mrr $0 cost $3.00/d profit $0/d');
});

test('both cost sources sum when present', () => {
  const line = formatScoreboardPnl({
    revenue_mrr_usd: 1000,
    compute_cost_usd: 2.5,
    ec2_cost_usd: 1.5,
    profit_daily_usd: 30,
  });
  assert.strictEqual(line, ' | mrr $1000 cost $4.00/d profit $30/d');
});
}

// ---- test/sentinel-agents-hidden.test.js ----
{
// sentinel agents, invisible characters: direction controls and tag
// characters always count; a lone zero-width space does not.

const agents = require('../lib/sentinel-agents');

function hiddenLines(text) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-hidden-')));
  try {
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), text);
    return agents.runAgentCheck(root, {}).findings.filter((f) => f.rule === 'hidden-characters').map((f) => f.line);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('one zero-width space quoted in a note is not hidden text', () => {
  assert.deepStrictEqual(hiddenLines('Some titles start with one, as in "​Our Life". Strip it.\n'), []);
});

test('two or more zero-width marks on a line are flagged', () => {
  assert.deepStrictEqual(hiddenLines('ok\nrun​‌​this\n'), [2]);
});

test('one direction control or tag character is enough', () => {
  assert.deepStrictEqual(hiddenLines('safe ‮eman\n'), [1]);
  assert.deepStrictEqual(hiddenLines('a\nb 󠁩\n'), [2]);
});

test('emoji joiners still pass', () => {
  assert.deepStrictEqual(hiddenLines('Family \u{1f468}‍\u{1f469}‍\u{1f467} is fine.\n'), []);
});
}

// ---- test/det-voice.test.js ----
{
const voice = require('../scripts/det/voice');

test('a plain reply passes', () => {
  const reply = 'The build is green again.\n\nRun `atris task reviews` when you are ready.';
  assert.strictEqual(voice.run('scan', reply).text, 'PASS');
});

test('codes, ids, and system nouns fail with named findings', () => {
  const reply = 'Landed CLI-1234 on the mission spine at a6f5ba02 — the verifier is happy.';
  const result = voice.run('scan', reply);
  assert.match(result.text, /^FAIL \(\d+\)/);
  assert.match(result.text, /task-code: "CLI-1234"/);
  assert.match(result.text, /commit-hash: "a6f5ba02"/);
  assert.match(result.text, /system-noun: "verifier"/);
  assert.match(result.text, /em-dash/);
});

test('code fences and inline code stay exempt', () => {
  const reply = 'Run this:\n\n```\ngit rebase CLI-99 — worktree a6f5ba02\n```\n\nThen `atris mission tick CLI-99`.';
  assert.strictEqual(voice.run('scan', reply).text, 'PASS');
});

test('more than three bullets is a bullet stack', () => {
  const reply = '- one\n- two\n- three\n- four\n';
  assert.match(voice.run('scan', reply).text, /bullet-stack: "4 bullets"/);
});

test('json mode returns a machine-readable verdict', () => {
  const verdict = JSON.parse(voice.run('json', 'All done, nothing waits on you.').text);
  assert.deepStrictEqual(verdict, { pass: true, findings: [] });
  const bad = JSON.parse(voice.run('json', 'tick the worktree').text);
  assert.strictEqual(bad.pass, false);
  assert.ok(bad.findings.length >= 1);
});

test('duplicate findings collapse to one', () => {
  const findings = voice.scanReply('worktree worktree worktree');
  assert.strictEqual(findings.length, 1);
});

test('unknown mode errors instead of guessing', () => {
  assert.ok(voice.run('nope', 'text').error);
});

test('a comma before a joining word fails with comma-join', () => {
  const bad = voice.run('json', 'We shipped it, and it works.').text;
  const found = JSON.parse(bad);
  assert.strictEqual(found.pass, false);
  assert.ok(found.findings.some((f) => f.rule === 'comma-join'));
  const good = JSON.parse(voice.run('json', 'We shipped it and it works.').text);
  assert.strictEqual(good.pass, true);
});
}

// ---- test/default-runner-lib.test.js ----
{
const {
  callerRuntime,
  runHasLiveCodexSession,
  defaultObjectiveRunner,
} = require('../lib/default-runner');

test('defaultObjectiveRunner stays on claude unless a live codex session is driving', () => {
  assert.equal(defaultObjectiveRunner([], {}), 'claude');
  assert.equal(defaultObjectiveRunner(null, {}), 'claude');
  assert.equal(defaultObjectiveRunner([], { CLAUDECODE: '1' }), 'claude');
  assert.equal(defaultObjectiveRunner([], { ATRIS_CALLER_RUNTIME: 'agent' }), 'claude');
  assert.equal(defaultObjectiveRunner([], { ATRIS_CALLER_RUNTIME: 'terminal' }), 'claude');
  assert.equal(defaultObjectiveRunner([], { CODEX_THREAD_ID: '   ' }), 'claude');
  assert.equal(defaultObjectiveRunner(['--native-goal-status'], {}), 'claude');
  assert.equal(defaultObjectiveRunner(['--native-goal-status='], {}), 'claude');
  assert.equal(defaultObjectiveRunner(['--native-goal-status', ''], {}), 'claude');
  assert.equal(
    defaultObjectiveRunner([], { ATRIS_CALLER_RUNTIME: 'agent', CODEX_THREAD_ID: 'thread-1' }),
    'claude',
  );

  assert.equal(defaultObjectiveRunner([], { ATRIS_CALLER_RUNTIME: 'codex' }), 'codex_goal');
  assert.equal(defaultObjectiveRunner([], { ATRIS_CALLER_RUNTIME: 'CODEX' }), 'codex_goal');
  assert.equal(defaultObjectiveRunner([], { CODEX_THREAD_ID: 'thread-1' }), 'codex_goal');
  assert.equal(defaultObjectiveRunner([], { CODEX_SESSION_ID: 'sess-1' }), 'codex_goal');
  assert.equal(defaultObjectiveRunner(['--native-goal-status', 'running'], {}), 'codex_goal');
  assert.equal(defaultObjectiveRunner(['--native-goal-status=running'], {}), 'codex_goal');
  assert.equal(defaultObjectiveRunner(['--native-goal-status', '0'], {}), 'codex_goal');
  assert.equal(defaultObjectiveRunner(['--visible-goal-status', 'active'], {}), 'codex_goal');
  assert.equal(defaultObjectiveRunner(['--native-goal-objective', 'ship it'], {}), 'codex_goal');
  assert.equal(defaultObjectiveRunner(['--visible-goal-objective=see it'], {}), 'codex_goal');
  assert.equal(defaultObjectiveRunner(['--take-goal-slot'], { ATRIS_CALLER_RUNTIME: 'terminal' }), 'codex_goal');
  assert.equal(defaultObjectiveRunner(['--take-goal-slot=1'], {}), 'codex_goal');
});

test('callerRuntime names codex, agent, or terminal from the flags and the environment', () => {
  assert.equal(callerRuntime([], {}), 'terminal');
  assert.equal(callerRuntime(undefined, {}), 'terminal');
  assert.equal(callerRuntime([], { ATRIS_CALLER_RUNTIME: 'nope' }), 'terminal');
  assert.equal(callerRuntime([], { ATRIS_CALLER_RUNTIME: 'terminal', CLAUDECODE: '1' }), 'terminal');
  assert.equal(callerRuntime([], { CLAUDECODE: '   ' }), 'terminal');

  assert.equal(callerRuntime([], { CLAUDECODE: '1' }), 'agent');
  assert.equal(callerRuntime([], { CLAUDE_CODE_ENTRYPOINT: 'cli' }), 'agent');
  assert.equal(callerRuntime([], { CURSOR_AGENT: '1' }), 'agent');
  assert.equal(callerRuntime([], { DEVIN_SESSION_ID: 'd1' }), 'agent');
  assert.equal(callerRuntime([], { ATRIS_CALLER_RUNTIME: 'agent' }), 'agent');
  assert.equal(callerRuntime([], { ATRIS_CALLER_RUNTIME: ' Agent ' }), 'agent');

  assert.equal(callerRuntime([], { CODEX_THREAD_ID: 't' }), 'codex');
  assert.equal(callerRuntime([], { CODEX_SESSION_ID: 's' }), 'codex');
  assert.equal(callerRuntime(['--take-goal-slot'], { ATRIS_CALLER_RUNTIME: 'terminal' }), 'codex');
  assert.equal(callerRuntime(['--take-goal-slot'], { ATRIS_CALLER_RUNTIME: 'agent' }), 'codex');
  assert.equal(callerRuntime(['--visible-goal-objective', 'see it'], { CURSOR_AGENT: '1' }), 'codex');
});

test('runHasLiveCodexSession is true only when a codex session is actually on the other end', () => {
  assert.equal(runHasLiveCodexSession([], {}), false);
  assert.equal(runHasLiveCodexSession(['--take-goal-slot-extra'], {}), false);
  assert.equal(runHasLiveCodexSession(['--native-goal-objective='], { DEVIN_SESSION_ID: 'd' }), false);
  assert.equal(
    runHasLiveCodexSession([], { ATRIS_CALLER_RUNTIME: 'terminal', CODEX_THREAD_ID: 't' }),
    false,
  );

  assert.equal(runHasLiveCodexSession(['--other', '--take-goal-slot'], {}), true);
  assert.equal(runHasLiveCodexSession([], { CODEX_SESSION_ID: 's' }), true);
  assert.equal(runHasLiveCodexSession([], { ATRIS_CALLER_RUNTIME: 'codex' }), true);
  assert.equal(runHasLiveCodexSession(['--visible-goal-status=active'], {}), true);
});
}

// ---- test/sentinel-agents-setup.test.js ----
{
// sentinel agents, machine setup area: synced folders, delete guards that
// live only in a shell alias, and cloud logins that default to production.
// A fake home folder; nothing on this machine is read.

const agents = require('../lib/sentinel-agents');

function fakeHome() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-setup-home-')));
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function setupRules(result) {
  return result.findings.filter((f) => f.area === 'setup').map((f) => f.rule).sort();
}

test('a project inside iCloud Drive is flagged, one outside is not', () => {
  const home = fakeHome();
  try {
    const synced = path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'app');
    const plain = path.join(home, 'code', 'app');
    fs.mkdirSync(synced, { recursive: true });
    fs.mkdirSync(plain, { recursive: true });
    assert.deepStrictEqual(setupRules(agents.runAgentCheck(synced, { homeDir: home })), ['synced-folder']);
    assert.deepStrictEqual(setupRules(agents.runAgentCheck(plain, { homeDir: home })), []);
    const r = agents.runAgentCheck(synced, { homeDir: home });
    assert.strictEqual(r.areas.setup.grade, 'warn');
    assert.ok(!agents.renderReport(r).includes(':0'), 'a whole-folder finding prints no line number');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a symlink into Dropbox counts as synced', () => {
  const home = fakeHome();
  try {
    const real = path.join(home, 'Dropbox', 'app');
    fs.mkdirSync(real, { recursive: true });
    const link = path.join(home, 'app-link');
    fs.symlinkSync(real, link);
    assert.deepStrictEqual(setupRules(agents.runAgentCheck(link, { homeDir: home })), ['synced-folder']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('with --home: an rm alias and a production default context are flagged, by name only', () => {
  const home = fakeHome();
  try {
    const project = path.join(home, 'code', 'app');
    fs.mkdirSync(project, { recursive: true });
    write(path.join(home, '.zshrc'), 'export PATH=$PATH:/x\nalias rm="trash"\nalias ll="ls -l"\n');
    write(path.join(home, '.kube', 'config'), 'apiVersion: v1\ncurrent-context: acme-prod-us\nusers:\n- name: x\n  user:\n    token: abc123secretvalue\n');
    write(path.join(home, '.config', 'gcloud', 'configurations', 'config_default'), '[core]\nproject = acme-staging\n');
    const r = agents.runAgentCheck(project, { home: true, homeDir: home });
    assert.deepStrictEqual(setupRules(r), ['alias-only-guard', 'prod-default-context']);
    const kube = r.findings.find((f) => f.rule === 'prod-default-context');
    assert.strictEqual(kube.file, '~/.kube/config');
    assert.strictEqual(kube.line, 2);
    assert.ok(!JSON.stringify(r).includes('abc123secretvalue'), 'a token in the kube config never appears');
    assert.ok(!r.findings.some((f) => f.area === 'secrets'), 'shell and cloud files are not judged as agent files');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('without --home the machine files are not read', () => {
  const home = fakeHome();
  try {
    const project = path.join(home, 'code', 'app');
    fs.mkdirSync(project, { recursive: true });
    write(path.join(home, '.zshrc'), 'alias rm="trash"\n');
    write(path.join(home, '.kube', 'config'), 'current-context: production\n');
    assert.deepStrictEqual(setupRules(agents.runAgentCheck(project, { homeDir: home })), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('names that only contain the letters prod are not production', () => {
  const home = fakeHome();
  try {
    const project = path.join(home, 'code', 'app');
    fs.mkdirSync(project, { recursive: true });
    write(path.join(home, '.kube', 'config'), 'current-context: product-dev\n');
    write(path.join(home, '.config', 'gcloud', 'configurations', 'config_default'), '[core]\nproject = prodigy-test\n');
    assert.deepStrictEqual(setupRules(agents.runAgentCheck(project, { home: true, homeDir: home })), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
}

// ---- test/activity-stream.test.js ----
{
const {
  buildActivityStream,
  buildHeartbeat,
  normalizePulse,
  normalizeScorecard,
  normalizeTaskEpisode,
  normalizeXp,
} = require('../lib/activity-stream');

// --- normalizers ---

test('normalizePulse only emits finished ticks, maps reward to status', () => {
  assert.equal(normalizePulse({ phase: 'started', ts: '2026-06-16T10:00:00Z' }), null);
  const good = normalizePulse({ phase: 'finished', ts: '2026-06-16T10:00:00Z', what: 'shipped X', verify_passed: true, reward: 1, actor: 'mission_run_due' });
  assert.equal(good.source, 'pulse');
  assert.equal(good.status, 'good');
  assert.equal(good.reward, 1);
  const bad = normalizePulse({ phase: 'finished', ts: '2026-06-16T10:00:00Z', verify_passed: false, reward: -1 });
  assert.equal(bad.status, 'bad');
});

test('normalizePulse tags autopilot (goal-authoring) ticks distinctly', () => {
  const e = normalizePulse({ phase: 'finished', ts: '2026-06-16T10:00:00Z', actor: 'autopilot', what: 'authored a goal' });
  assert.equal(e.kind, 'autopilot');
});

test('normalizeScorecard surfaces reward sign', () => {
  assert.equal(normalizeScorecard({ ts: '2026-06-16T10:00:00Z', reward: 1, what_shipped: 'x' }).status, 'good');
  assert.equal(normalizeScorecard({ ts: '2026-06-16T10:00:00Z', reward: -1 }).status, 'bad');
  assert.equal(normalizeScorecard({ ts: '2026-06-16T10:00:00Z', reward: 0 }).status, 'neutral');
});

test('normalizeTaskEpisode reads nested state + timestamp', () => {
  const e = normalizeTaskEpisode({ created_at: '2026-06-16T10:00:00Z', state: { title: 'fix bug', status: 'review' }, action: 'reviewed' });
  assert.equal(e.source, 'task');
  assert.equal(e.title, 'fix bug');
  assert.equal(e.status, 'review');
});

test('normalizeXp formats the XP award', () => {
  const e = normalizeXp({ accepted_at: '2026-06-16T10:00:00Z', title: 'shipped feature', xp: 1, actor: 'keshavrao' });
  assert.equal(e.source, 'xp');
  assert.equal(e.status, 'good');
  assert.match(e.detail, /\+1 XP/);
});

// --- feed assembly ---

test('buildActivityStream merges channels and sorts newest-first', () => {
  const events = buildActivityStream({
    pulseReceipts: [{ phase: 'finished', ts: '2026-06-16T10:00:00Z', what: 'tick A', reward: 1 }],
    scorecards: [{ ts: '2026-06-16T12:00:00Z', reward: 1, what_shipped: 'card' }],
    xpReceipts: [{ accepted_at: '2026-06-16T11:00:00Z', title: 'xp', xp: 1 }],
  });
  assert.equal(events.length, 3);
  assert.equal(events[0].ms >= events[1].ms, true);
  assert.equal(events[1].ms >= events[2].ms, true);
  assert.equal(events[0].source, 'reward'); // 12:00 newest
});

test('buildActivityStream drops rows with no usable timestamp', () => {
  const events = buildActivityStream({ scorecards: [{ reward: 1 }, { ts: 'not-a-date', reward: 1 }] });
  assert.equal(events.length, 0);
});

test('buildActivityStream respects the limit', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ts: `2026-06-16T${String(i % 24).padStart(2, '0')}:00:00Z`, reward: 0 }));
  assert.equal(buildActivityStream({ scorecards: rows }, { limit: 10 }).length, 10);
});

// --- heartbeat ---

test('buildHeartbeat reports alive with last-tick details for a fresh finished tick', () => {
  const now = Date.parse('2026-06-16T10:05:00Z');
  const hb = buildHeartbeat([
    { phase: 'started', tick_index: 1, ts: '2026-06-16T10:00:00Z' },
    { phase: 'finished', tick_index: 1, ts: '2026-06-16T10:01:00Z', what: 'shipped X', reward: 1, verify_passed: true },
  ], now);
  assert.equal(hb.state, 'alive');
  assert.equal(hb.alive, true);
  assert.equal(hb.last_what, 'shipped X');
  assert.equal(hb.last_reward, 1);
  assert.equal(hb.total_ticks, 1);
});

test('buildHeartbeat reports stale when a tick started but never finished', () => {
  const hb = buildHeartbeat([{ phase: 'started', tick_index: 9, ts: '2026-06-16T10:00:00Z' }]);
  assert.equal(hb.state, 'stale');
  assert.equal(hb.stale_reason, 'started_without_finish');
});

test('buildHeartbeat reports idle for an empty channel', () => {
  const hb = buildHeartbeat([]);
  assert.equal(hb.state, 'idle');
  assert.equal(hb.total_ticks, 0);
});

test('buildHeartbeat stays alive after a recovered crash (latest tick is what counts)', () => {
  const now = Date.parse('2026-06-16T10:05:00Z');
  const hb = buildHeartbeat([
    { phase: 'started', tick_index: 2, ts: '2026-06-16T08:00:00Z' }, // crashed earlier
    { phase: 'started', tick_index: 3, ts: '2026-06-16T10:01:00Z' },
    { phase: 'finished', tick_index: 3, ts: '2026-06-16T10:02:00Z', reward: 1, verify_passed: true },
  ], now);
  assert.equal(hb.state, 'alive');
  assert.deepEqual(hb.orphan_ticks, [2]); // still surfaced, just not fatal
});
}

// ---- test/business-scoreboard.test.js ----
{
const { scoreboardCommand, scoreboardText } = require('../commands/business-scoreboard');

const board = {
  business: { id: 'b1', name: 'Sunset Ink', slug: 'sunset-ink' },
  days: 30,
  units: [
    { id: 'revenue', label: 'Revenue', kind: 'money', value: 58, period: '30d', source: 'payments', block: 'chart', builtin: true },
    { id: 'orders', label: 'Orders', kind: 'count', value: 2, period: '30d', source: 'store', block: 'chart', builtin: true },
    { id: 'credits', label: 'Credits left', kind: 'count', value: 489, period: 'now', source: 'credits', block: 'metric', builtin: true },
    { id: 'store', label: 'Store', kind: 'count', value: null, period: 'now', source: 'store', block: 'metric', note: 'could not read this source', builtin: true },
    { id: 'shirts_printed', label: 'Shirts printed', kind: 'count', value: 12, target: 100, period: 'now', source: 'custom', block: 'gauge', builtin: false },
  ],
};

async function run(args, { result, token = 'tok', slug = 'sunset-ink' } = {}) {
  const out = [];
  const err = [];
  const calls = [];
  const files = [];
  const code = await scoreboardCommand(args, {
    log: (line) => out.push(line),
    err: (line) => err.push(line),
    loadCredentials: () => (token ? { token } : null),
    detectBusinessSlug: (explicit) => explicit || slug,
    writeFile: (path, body) => files.push({ path, body }),
    apiRequestJson: async (path, options) => {
      calls.push({ path, options });
      return result || { ok: true, status: 200, data: board, text: JSON.stringify(board) };
    },
  });
  return { code, out: out.join('\n'), err: err.join('\n'), calls, files };
}

test('the board reads as aligned lines with periods and targets', () => {
  const text = scoreboardText(board);
  assert.match(text, /^Sunset Ink, 30 day window/);
  assert.match(text, /Revenue +\$58\.00  last 30 days/);
  assert.match(text, /Credits left +489  now/);
  assert.match(text, /Store +no data  now  \(could not read this source\)/);
  assert.match(text, /Shirts printed +12  now, target 100/);
  assert.match(text, /record one: atris business scoreboard set shirts_printed <value>/);
});

test('reads the board for the named business with the chosen window', async () => {
  const { code, calls, out } = await run(['sunset-ink', '--days', '7']);
  assert.strictEqual(code, 0);
  assert.strictEqual(calls[0].path, '/business/sunset-ink/scoreboard?days=7');
  assert.match(out, /Sunset Ink/);
});

test('the business comes from the folder when the first word is an action', async () => {
  const { calls } = await run(['add', 'Shirts printed', '--kind', 'count', '--target', '100'], { slug: 'from-folder',
    result: { ok: true, status: 201, data: { id: 'shirts_printed', label: 'Shirts printed' } } });
  assert.strictEqual(calls[0].path, '/business/from-folder/scoreboard/units');
  assert.deepStrictEqual(calls[0].options.body, { label: 'Shirts printed', kind: 'count', target: 100 });
  assert.strictEqual(calls[0].options.retries, 0);
});

test('set records one value for one day', async () => {
  const { code, calls, out } = await run(['sunset-ink', 'set', 'shirts_printed', '12', '--day', '2026-11-10'],
    { result: { ok: true, status: 201, data: { value: 12, day: '2026-11-10' } } });
  assert.strictEqual(code, 0);
  assert.strictEqual(calls[0].path, '/business/sunset-ink/scoreboard/units/shirts_printed/values');
  assert.deepStrictEqual(calls[0].options.body, { value: 12, day: '2026-11-10' });
  assert.match(out, /shirts_printed is 12 for 2026-11-10/);
});

test('bad numbers and days never reach the api', async () => {
  for (const args of [['sunset-ink', 'set', 'leads', 'lots'], ['sunset-ink', 'set', 'leads', '3', '--day', 'today'], ['sunset-ink', '--days', '0']]) {
    const { code, calls } = await run(args);
    assert.strictEqual(code, 1, args.join(' '));
    assert.strictEqual(calls.length, 0, args.join(' '));
  }
});

test('layout and remove hit their routes', async () => {
  const layout = await run(['sunset-ink', 'layout', 'revenue,orders', 'leads'], { result: { ok: true, status: 200, data: { layout: ['revenue', 'orders', 'leads'] } } });
  assert.strictEqual(layout.calls[0].options.method, 'PUT');
  assert.deepStrictEqual(layout.calls[0].options.body, { units: ['revenue', 'orders', 'leads'] });
  const removed = await run(['sunset-ink', 'remove', 'leads'], { result: { ok: true, status: 200, data: { removed: 'leads' } } });
  assert.strictEqual(removed.calls[0].options.method, 'DELETE');
  assert.strictEqual(removed.calls[0].path, '/business/sunset-ink/scoreboard/units/leads');
});

test('--doc prints the atris doc, or writes it with --out', async () => {
  const doc = '# Sunset Ink scoreboard\n\n```metric\n{"label":"Revenue","value":"$58.00"}\n```\n';
  const printed = await run(['sunset-ink', '--doc'], { result: { ok: true, status: 200, data: null, text: doc } });
  assert.strictEqual(printed.out, doc);
  const written = await run(['sunset-ink', '--doc', '--out', 'board.md'], { result: { ok: true, status: 200, data: null, text: doc } });
  assert.deepStrictEqual(written.files, [{ path: 'board.md', body: doc }]);
  assert.match(written.out, /wrote board.md/);
});

test('plain words when signed out, not allowed, or the business is unknown', async () => {
  assert.match((await run(['sunset-ink'], { token: null })).err, /atris login/);
  assert.match((await run(['sunset-ink', 'add', 'Leads'], { result: { ok: false, status: 403 } })).err, /owner or an admin/);
  assert.match((await run(['nope'], { result: { ok: false, status: 404 } })).err, /atris business list/);
});

test('--json prints the whole board once', async () => {
  const { out } = await run(['sunset-ink', '--json']);
  const parsed = JSON.parse(out);
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.units.length, 5);
});

test('add sends an event unit, a people unit, or a formula unit', async () => {
  const ev = await run(['sunset-ink', 'add', 'Signups', '--event', 'signup'], { result: { ok: true, status: 201, data: { id: 'signups', label: 'Signups', event: 'signup', measure: 'count' } } });
  assert.deepStrictEqual(ev.calls[0].options.body, { label: 'Signups', kind: 'count', event: 'signup', measure: 'count' });
  assert.match(ev.out, /counts every signup/);
  const people = await run(['sunset-ink', 'add', 'Signers', '--event', 'signup', '--people'], { result: { ok: true, status: 201, data: { id: 'signers', label: 'Signers', event: 'signup', measure: 'people' } } });
  assert.strictEqual(people.calls[0].options.body.measure, 'people');
  const formula = await run(['sunset-ink', 'add', 'Revenue per lead', '--kind', 'money', '--formula', 'revenue / leads'], { result: { ok: true, status: 201, data: { id: 'revenue_per_lead', label: 'Revenue per lead', formula: 'revenue / leads' } } });
  assert.strictEqual(formula.calls[0].options.body.formula, 'revenue / leads');
  assert.match(formula.out, /it is revenue \/ leads/);
  const both = await run(['sunset-ink', 'add', 'Bad', '--event', 'x', '--formula', 'y']);
  assert.strictEqual(both.code, 1);
  assert.strictEqual(both.calls.length, 0);
});

test('target sets or clears a goal on any unit', async () => {
  const set = await run(['sunset-ink', 'target', 'revenue', '5000'], { result: { ok: true, status: 200, data: { unit: 'revenue', target: 5000 } } });
  assert.strictEqual(set.calls[0].options.method, 'PUT');
  assert.strictEqual(set.calls[0].path, '/business/sunset-ink/scoreboard/units/revenue/target');
  assert.deepStrictEqual(set.calls[0].options.body, { target: 5000 });
  assert.match(set.out, /revenue aims for 5000/);
  const clear = await run(['sunset-ink', 'target', 'revenue', 'none'], { result: { ok: true, status: 200, data: { unit: 'revenue', target: null } } });
  assert.deepStrictEqual(clear.calls[0].options.body, { target: null });
  const bad = await run(['sunset-ink', 'target', 'revenue', '-3']);
  assert.strictEqual(bad.code, 1);
  assert.strictEqual(bad.calls.length, 0);
});
}

// ---- test/mission-model-resolution.test.js ----
{
const {
  resolveClaudeRunnerModel,
  resolveClaudeRunnerBin,
  composeHumanBlockingPauseMessage,
  detectUnavailableModel,
  escalateHumanBlockingPause,
  missionPauseNextAction,
  consecutiveSameReasonErrors,
} = require('../commands/mission');

// Missions resolve the runner model and binary through the shared runner
// module; its precedence rules are tested in test/runner-command.test.js.
test('mission uses the shared runner model and binary resolvers', () => {
  const runner = require('../lib/runner-command');
  assert.equal(resolveClaudeRunnerModel, runner.resolveClaudeRunnerModel);
  assert.equal(resolveClaudeRunnerBin, runner.resolveClaudeRunnerBin);
});

// --- detectUnavailableModel: turn a buried claude-error into an actionable signal ---

test('detectUnavailableModel extracts the retired model id from the CLI message', () => {
  const msg = "There's an issue with the selected model (claude-fable-5). It may not exist or you may not have access to it. Run --model to pick a different model.";
  assert.equal(detectUnavailableModel(msg), 'claude-fable-5');
});

test('detectUnavailableModel handles the bracketed [1m] variant', () => {
  const msg = 'issue with the selected model (claude-fable-5[1m]). It may not exist or you may not have access to it.';
  assert.equal(detectUnavailableModel(msg), 'claude-fable-5[1m]');
});

test('detectUnavailableModel returns null for ordinary tick output', () => {
  assert.equal(detectUnavailableModel('Shipped one verified change to review. npm test 958/958.'), null);
  assert.equal(detectUnavailableModel(''), null);
  assert.equal(detectUnavailableModel(null), null);
});

// --- missionPauseNextAction: a model-unavailable pause must point at the fix, not a bare resume ---

test('missionPauseNextAction names the dead model and the knobs that change it', () => {
  const action = missionPauseNextAction('model-unavailable', 'mission-abc', 'claude-fable-5');
  assert.match(action, /claude-fable-5/);
  assert.match(action, /mission\.model, ATRIS_RUNNER_MODEL, or legacy ATRIS_CLAUDE_MODEL/);
  assert.match(action, /atris mission run mission-abc/);
});

test('missionPauseNextAction falls back to a bare resume for ordinary pauses', () => {
  assert.equal(
    missionPauseNextAction('consecutive-verifier-fails', 'mission-abc'),
    'resume with: atris mission run mission-abc'
  );
  // model-unavailable but no captured id → no actionable model name, so bare resume
  assert.equal(
    missionPauseNextAction('model-unavailable', 'mission-abc', null),
    'resume with: atris mission run mission-abc'
  );
});

test('missionPauseNextAction names the failing reason for a repeated-error pause', () => {
  const action = missionPauseNextAction('repeated-error:claude-timeout', 'mission-abc');
  assert.match(action, /claude-timeout/);
  assert.match(action, /inspect the last receipt/);
  assert.match(action, /atris mission run mission-abc/);
});

test('human-blocking pause escalation message names cause and resume command', () => {
  const message = composeHumanBlockingPauseMessage(
    { id: 'mission-abc' },
    'auth-required',
    { signedOutRunner: 'codex' },
  );
  assert.match(message, /Mission mission-abc paused: auth-required/);
  assert.match(message, /Codex is signed out/);
  assert.match(message, /Resume: atris mission run mission-abc/);
});

test('human-blocking pause escalation sends once per paused timestamp', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-pause-escalation-test-'));
  try {
    let sendCount = 0;
    const mission = {
      id: 'mission-abc',
      owner: 'mission-lead',
      status: 'paused',
      paused_at: '2026-07-06T12:00:00.000Z',
      stop_reason: 'auth-required',
    };
    const first = escalateHumanBlockingPause(mission, dir, {
      policy: { imessage_to: '+15555550123' },
      sendImessage: () => {
        sendCount += 1;
        return { ok: true, output: '' };
      },
      now: '2026-07-06T12:00:01.000Z',
    });
    assert.equal(first.escalated, true);
    assert.equal(first.channel, 'imessage');
    assert.equal(first.mission.human_blocking_pause_escalation.sent, true);

    const second = escalateHumanBlockingPause(first.mission, dir, {
      policy: { imessage_to: '+15555550123' },
      sendImessage: () => {
        sendCount += 1;
        return { ok: true, output: '' };
      },
      now: '2026-07-06T12:00:02.000Z',
    });
    assert.equal(second.escalated, false);
    assert.equal(second.skipped, 'already-escalated');
    assert.equal(sendCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missionPauseNextAction points at the cause when max-ticks is hit on an errored tick', () => {
  // single-tick cron runs pause as max-ticks-reached on the first errored tick
  const action = missionPauseNextAction('max-ticks-reached', 'mission-abc', null, 'claude-error');
  assert.match(action, /claude-error/);
  assert.match(action, /inspect the last receipt before resuming/);
  assert.match(action, /atris mission run mission-abc/);
});

test('missionPauseNextAction is a bare resume when max-ticks is hit without an error reason', () => {
  // budget exhausted after clean ticks → a plain resume is the right advice
  assert.equal(
    missionPauseNextAction('max-ticks-reached', 'mission-abc', null, null),
    'resume with: atris mission run mission-abc'
  );
});

// --- consecutiveSameReasonErrors: two identical failures in a row halts the loop ---

const errorStreakCases = [
  ['counts the trailing run of identical error reasons',
    [{ status: 'ran' }, { status: 'errored', reason: 'claude-timeout' }, { status: 'errored', reason: 'claude-timeout' }], { reason: 'claude-timeout', count: 2 }],
  ['resets when the latest error reason differs',
    [{ status: 'errored', reason: 'claude-timeout' }, { status: 'errored', reason: 'atris2-error' }], { reason: 'atris2-error', count: 1 }],
  ['breaks the streak on an intervening ran tick',
    [{ status: 'errored', reason: 'claude-timeout' }, { status: 'ran' }, { status: 'errored', reason: 'claude-timeout' }], { reason: 'claude-timeout', count: 1 }],
  ['returns zero when the last tick is not an error',
    [{ status: 'errored', reason: 'x' }, { status: 'ran' }], { reason: null, count: 0 }],
  ['returns zero for an empty history', [], { reason: null, count: 0 }],
];

for (const [name, ticks, expected] of errorStreakCases) {
  test(`consecutiveSameReasonErrors ${name}`, () => {
    assert.deepEqual(consecutiveSameReasonErrors(ticks), expected);
  });
}
}

// ---- test/model-names-lib.test.js ----
{
const {
  CLAUDE_FAMILY_ENGINES,
  CLAUDE_MODEL_ALIASES,
  RETIRED_CLAUDE_MODELS,
  currentClaudeModel,
  claudeModelId,
  retiredModelsNamed,
  normalizeRosterModel,
  savedRosterModel,
} = require('../lib/model-names');

test('claudeModelId turns display names into claude cli ids', () => {
  assert.strictEqual(claudeModelId('opus 5.5'), 'claude-opus-5-5');
  assert.strictEqual(claudeModelId('fable 5.1'), 'claude-fable-5-1');
  assert.strictEqual(claudeModelId('Sonnet 5'), 'claude-sonnet-5');
  assert.strictEqual(claudeModelId('opus'), 'opus');
  assert.strictEqual(claudeModelId('claude-sonnet-5-2'), 'claude-sonnet-5-2');
});

test('claudeModelId maps retired models to their replacements and keeps [1m]', () => {
  assert.strictEqual(claudeModelId('claude-fable-5'), 'claude-fable-5-2');
  assert.strictEqual(claudeModelId('claude-haiku-4-5'), 'claude-haiku-5-5');
  assert.strictEqual(claudeModelId('claude-haiku-4-5 [1m]'), 'claude-haiku-5-5[1m]');
  assert.strictEqual(claudeModelId('fable 5 [1m]'), 'claude-fable-5-2[1m]');
});

test('currentClaudeModel swaps retired ids and leaves current ids alone', () => {
  assert.strictEqual(currentClaudeModel('claude-haiku-4-5-20251001'), 'claude-haiku-5-5');
  assert.strictEqual(currentClaudeModel('claude-haiku-5-5'), 'claude-haiku-5-5');
  assert.strictEqual(currentClaudeModel('claude-fable-5 [1m]'), 'claude-fable-5-2[1m]');
  assert.strictEqual(currentClaudeModel(''), '');
});

test('normalizeRosterModel accepts aliases, spellings, and ids for claude-family engines', () => {
  for (const engine of CLAUDE_FAMILY_ENGINES) {
    assert.strictEqual(normalizeRosterModel(engine, 'opus'), 'opus');
    assert.strictEqual(normalizeRosterModel(engine, 'opusplan'), 'opusplan');
    assert.strictEqual(normalizeRosterModel(engine, 'opus 5.5'), 'claude-opus-5-5');
    assert.strictEqual(normalizeRosterModel(engine, 'claude-sonnet-5-2'), 'claude-sonnet-5-2');
    assert.strictEqual(normalizeRosterModel(engine, 'haiku 5.5 [1m]'), 'claude-haiku-5-5[1m]');
    assert.strictEqual(normalizeRosterModel(engine, ''), '');
  }
  for (const alias of CLAUDE_MODEL_ALIASES) {
    assert.strictEqual(normalizeRosterModel('claude', alias), alias);
  }
});

test('normalizeRosterModel upgrades retired picks and rejects names claude rejects', () => {
  assert.strictEqual(normalizeRosterModel('claude', 'fable 5'), 'claude-fable-5-2');
  assert.strictEqual(normalizeRosterModel('claude', 'claude-fable-5'), 'claude-fable-5-2');
  assert.throws(
    () => normalizeRosterModel('claude', 'gpt-5'),
    /claude does not know the model "gpt-5"/,
  );
});

test('normalizeRosterModel normalizes grok names and passes other engines through', () => {
  assert.strictEqual(normalizeRosterModel('grok', 'grok 4.7 fast'), 'grok-4.7-build-fast');
  assert.strictEqual(normalizeRosterModel('grok', 'grok 4.7'), 'grok-4.7');
  assert.strictEqual(normalizeRosterModel('grok', 'grok-4.7-build-fast'), 'grok-4.7-build-fast');
  assert.throws(() => normalizeRosterModel('grok', 'opus'), /grok does not know the model/);
  assert.strictEqual(normalizeRosterModel('codex', 'gpt-5-codex'), 'gpt-5-codex');
  assert.strictEqual(normalizeRosterModel('unknown-engine', 'anything-9'), 'anything-9');
});

test('savedRosterModel returns the normalized id or null for a bad saved name', () => {
  assert.strictEqual(savedRosterModel('claude', 'fable 5'), 'claude-fable-5-2');
  assert.strictEqual(savedRosterModel('claude', 'not-a-model'), null);
  assert.strictEqual(savedRosterModel('grok', 'grok 4.7'), 'grok-4.7');
  assert.strictEqual(savedRosterModel('grok', 'claude-9'), null);
  assert.strictEqual(savedRosterModel('codex', ''), '');
});

test('retiredModelsNamed finds retired ids spelled each way, once per base', () => {
  // both haiku spellings normalize to the same reported base id
  assert.deepStrictEqual(
    retiredModelsNamed('haiku 4.5 and claude-haiku-4-5-20251001'),
    ['claude-haiku-4-5'],
  );
  assert.deepStrictEqual(retiredModelsNamed('claude haiku 4.5'), ['claude-haiku-4-5']);
  // a retired id without a minor version is never matched
  assert.deepStrictEqual(retiredModelsNamed('fable 5 claude-fable-5'), []);
  assert.deepStrictEqual(retiredModelsNamed('claude-haiku-5-5 sonnet 5.2'), []);
  assert.deepStrictEqual(retiredModelsNamed('fable 5.1 opus 5.5'), []);
  assert.deepStrictEqual(retiredModelsNamed('haiku 4.5.9'), []);
});

test('exported constant tables stay frozen and list the expected entries', () => {
  assert.deepStrictEqual(CLAUDE_FAMILY_ENGINES, ['claude', 'fable', 'haiku']);
  assert.ok(CLAUDE_MODEL_ALIASES.includes('default'));
  assert.strictEqual(RETIRED_CLAUDE_MODELS['claude-fable-5'], 'claude-fable-5-2');
  assert.throws(() => {
    CLAUDE_FAMILY_ENGINES.push('gpt');
  }, TypeError);
});
}

// ---- test/mission-artifact-lib.test.js ----
{
const missionArtifact = require('../lib/mission-artifact');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mission-artifact-'));
}

test('missionArtifactPaths keeps the run folder inside the root', () => {
  const root = tempRoot();
  try {
    const messy = missionArtifact.missionArtifactPaths({ id: 'Ship it: now/please?' }, root);
    assert.strictEqual(messy.relativeDir, 'atris/runs/Ship-it-now-please');
    assert.strictEqual(messy.relativeIndexMd, 'atris/runs/Ship-it-now-please/index.md');
    assert.strictEqual(messy.relativeIndexHtml, 'atris/runs/Ship-it-now-please/index.html');
    assert.strictEqual(messy.relativeBlocksJson, 'atris/runs/Ship-it-now-please/blocks.json');
    assert.strictEqual(messy.relativeRawJson, 'atris/runs/Ship-it-now-please/raw.json');
    assert.strictEqual(messy.dir, path.join(root, 'atris', 'runs', 'Ship-it-now-please'));

    const traversal = missionArtifact.missionArtifactPaths({ id: '../../etc/passwd' }, root);
    assert.strictEqual(traversal.relativeDir, 'atris/runs/..-..-etc-passwd');
    assert.strictEqual(path.basename(traversal.dir), '..-..-etc-passwd');
    assert.ok(traversal.dir.startsWith(path.join(root, 'atris', 'runs') + path.sep));

    assert.strictEqual(
      missionArtifact.missionArtifactPaths({ id: '///' }, root).relativeDir,
      'atris/runs/mission',
    );
    assert.strictEqual(
      missionArtifact.missionArtifactPaths({}, root).relativeDir,
      'atris/runs/mission',
    );
    assert.strictEqual(
      missionArtifact.missionArtifactPaths({ slug: 'Night Shift' }, root).relativeDir,
      'atris/runs/Night-Shift',
    );
    assert.strictEqual(
      missionArtifact.missionArtifactPaths({ id: 'a'.repeat(200) }, root).relativeDir,
      `atris/runs/${'a'.repeat(120)}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeMissionArtifact writes the timeline, proof, and escaped page', () => {
  const root = tempRoot();
  try {
    const objectiveWords = Array.from({ length: 40 }, (_, index) => `word${String(index).padStart(2, '0')}`);
    const objective = objectiveWords.join(' ');
    const mission = {
      id: 'ship/alpha?',
      objective,
      owner: 'ada',
      created_at: '2026-01-01T00:00:00.000Z',
      completed_at: '2026-01-03T00:00:00.000Z',
      native_goal_ack: {
        objective: 'Show <landing> & "page"\'',
        acknowledged_at: '2026-01-01T01:00:00.000Z',
      },
      xp_task: { ref: 'TASK-9' },
      verifier: 'node --test decoy.test.js',
      verifier_result: {
        passed: true,
        command: 'node --test test/alpha.test.js',
        finished_at: '2026-01-02T12:00:00.000Z',
      },
    };
    const proof = 'proofs/receipt.json';
    fs.mkdirSync(path.join(root, 'proofs'), { recursive: true });
    fs.writeFileSync(path.join(root, proof), JSON.stringify({
      at: '2026-01-02T08:00:00.000Z',
      result: {
        summary: 'DECOY_RESULT_SUMMARY should not win',
        tick: {
          summary: 'landed the page',
          atris2: { summary: 'DECOY_ATRIS2_SUMMARY', receipt_text: 'DECOY_RECEIPT_LINE is not the story' },
          claude: { summary: 'DECOY_CLAUDE_SUMMARY' },
        },
      },
    }), 'utf8');
    const eventsDir = path.join(root, '.atris', 'state');
    fs.mkdirSync(eventsDir, { recursive: true });
    fs.writeFileSync(path.join(eventsDir, 'mission_events.jsonl'), [
      JSON.stringify({ mission_id: 'other', type: 'mission_started', at: '1999-01-01T00:00:00.000Z' }),
      'not-json',
      '',
      JSON.stringify({ mission_id: 'ship/alpha?', type: 'mission_started', at: '2026-01-04T00:00:00.000Z' }),
      JSON.stringify({ mission_id: 'ship/alpha?', type: 'mission_task_spine_attached', at: '2026-01-01T02:00:00.000Z' }),
      JSON.stringify({ mission_id: 'ship/alpha?', type: 'mission_started', at: '2026-01-01T00:00:00.000Z' }),
    ].join('\n'), 'utf8');

    const written = missionArtifact.writeMissionArtifact(mission, {
      root,
      proof,
      completion: {
        landing: {
          happened: 'The page is live.',
          checked: 'node --test test/alpha.test.js',
        },
      },
      continuationGoal: {
        mission: {
          objective: 'Write the follow-up note',
          created_at: '2026-01-03T01:00:00.000Z',
        },
      },
    });

    assert.deepStrictEqual(written, {
      dir: 'atris/runs/ship-alpha',
      index_md: 'atris/runs/ship-alpha/index.md',
      index_html: 'atris/runs/ship-alpha/index.html',
      blocks_json: 'atris/runs/ship-alpha/blocks.json',
      raw_json: 'atris/runs/ship-alpha/raw.json',
      timeline_count: 7,
    });

    const blocks = JSON.parse(fs.readFileSync(path.join(root, written.blocks_json), 'utf8'));
    const raw = JSON.parse(fs.readFileSync(path.join(root, written.raw_json), 'utf8'));
    const markdown = fs.readFileSync(path.join(root, written.index_md), 'utf8');
    const html = fs.readFileSync(path.join(root, written.index_html), 'utf8');
    const startedBody = `We named the outcome: ${objectiveWords.slice(0, 27).join(' ')}...`;

    assert.strictEqual(blocks.schema, 'atris.mission_artifact_blocks.v1');
    assert.strictEqual(blocks.mission_id, 'ship/alpha?');
    assert.strictEqual(blocks.objective, objective);
    assert.strictEqual(blocks.owner, 'ada');
    assert.match(blocks.generated_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.strictEqual(blocks.landing.changed, 'The page is live.');
    assert.strictEqual(blocks.landing.proof, proof);
    assert.strictEqual(blocks.landing.artifact, written.index_html);
    assert.strictEqual(
      blocks.landing.next,
      'Review the timeline and proof, then human-accept the task if it matches what you wanted.',
    );
    assert.deepStrictEqual(
      blocks.blocks.map((block) => block.type),
      ['landing', 'timeline', 'proof', 'next_action'],
    );
    assert.strictEqual(blocks.blocks[0].checked, 'node --test test/alpha.test.js');
    assert.deepStrictEqual(
      blocks.blocks[1].items.map((item) => ({
        order: item.order,
        title: item.title,
        status: item.status,
        at: item.at,
      })),
      [
        { order: 1, title: 'Mission started', status: 'done', at: '2026-01-01T00:00:00.000Z' },
        { order: 2, title: 'Goal set', status: 'done', at: '2026-01-01T01:00:00.000Z' },
        { order: 3, title: 'Task claimed', status: 'done', at: '2026-01-01T02:00:00.000Z' },
        { order: 4, title: 'Goal 1 done', status: 'done', at: '2026-01-02T08:00:00.000Z' },
        { order: 5, title: 'Verifier passed', status: 'done', at: '2026-01-02T12:00:00.000Z' },
        { order: 6, title: 'Next goal queued', status: 'next', at: '2026-01-03T01:00:00.000Z' },
        { order: 7, title: 'Mission accomplished', status: 'done', at: '2026-01-03T00:00:00.000Z' },
      ],
    );
    assert.strictEqual(blocks.blocks[1].items[0].body, startedBody);
    assert.strictEqual(blocks.blocks[1].items[1].body, 'We set the visible goal: Show <landing> & "page"\'.');
    assert.strictEqual(blocks.blocks[1].items[2].body, 'We attached TASK-9 to ada.');
    assert.strictEqual(blocks.blocks[1].items[3].body, 'We produced landed the page.');
    assert.strictEqual(blocks.blocks[1].items[3].meaning, 'The inspectable proof is proofs/receipt.json.');
    assert.strictEqual(
      blocks.blocks[1].items[4].body,
      'We checked it with node --test test/alpha.test.js.',
    );
    assert.strictEqual(
      blocks.blocks[1].items[4].meaning,
      'The proof is not just a claim; it passed the recorded check.',
    );
    assert.strictEqual(
      blocks.blocks[1].items[5].body,
      'Atris queued the next mission: Write the follow-up note.',
    );
    assert.deepStrictEqual(
      blocks.blocks[2].links.map((link) => link.label),
      ['Timeline page', 'Markdown', 'Blocks', 'Raw', 'Machine receipt'],
    );
    assert.strictEqual(blocks.blocks[2].links[4].path, proof);

    assert.strictEqual(raw.schema, 'atris.mission_artifact_raw.v1');
    assert.strictEqual(raw.generated_at, blocks.generated_at);
    assert.strictEqual(raw.proof, proof);
    assert.strictEqual(raw.proof_receipt.result.tick.summary, 'landed the page');
    assert.strictEqual(raw.events.length, 3);
    assert.strictEqual(raw.events[0].at, '2026-01-01T00:00:00.000Z');
    assert.strictEqual(raw.continuation_goal.mission.objective, 'Write the follow-up note');
    assert.ok(fs.readFileSync(path.join(root, written.blocks_json), 'utf8').endsWith('\n'));

    assert.ok(markdown.startsWith('# Mission timeline\n\n'));
    assert.ok(markdown.includes(objective));
    assert.ok(markdown.includes(startedBody));
    assert.ok(markdown.includes('- Machine receipt: `proofs/receipt.json`'));
    assert.ok(markdown.includes('## Next'));
    assert.ok(!markdown.includes('DECOY_RESULT_SUMMARY'));
    assert.ok(!markdown.includes('DECOY_RECEIPT_LINE'));
    assert.ok(!markdown.includes('1999-01-01'));

    assert.ok(html.startsWith('<!doctype html>'));
    assert.ok(html.includes(`<p class="objective">${objective}</p>`));
    assert.ok(html.includes('We set the visible goal: Show &lt;landing&gt; &amp; &quot;page&quot;&#39;.'));
    assert.ok(!html.includes('Show <landing>'));
    assert.ok(html.includes('<p class="next">Review the timeline and proof, then human-accept the task if it matches what you wanted.</p>'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('writeMissionArtifact records a saved proof when no verifier ran', () => {
  const root = tempRoot();
  try {
    const mission = {
      id: 'plain',
      objective: 'Save the note',
      owner: 'sam',
      created_at: '2026-02-01T00:00:00.000Z',
      completed_at: '2026-02-02T00:00:00.000Z',
      completion_gate: { source: 'no_verifier' },
    };
    const written = missionArtifact.writeMissionArtifact(mission, { root });
    const blocks = JSON.parse(fs.readFileSync(path.join(root, written.blocks_json), 'utf8'));
    const raw = JSON.parse(fs.readFileSync(path.join(root, written.raw_json), 'utf8'));
    const items = blocks.blocks.find((block) => block.type === 'timeline').items;
    const links = blocks.blocks.find((block) => block.type === 'proof').links;

    assert.strictEqual(written.timeline_count, 3);
    assert.deepStrictEqual(items.map((item) => item.title), [
      'Mission started',
      'Proof file saved',
      'Mission accomplished',
    ]);
    assert.strictEqual(items[0].at, '2026-02-01T00:00:00.000Z');
    assert.strictEqual(items[1].status, 'watch');
    assert.strictEqual(items[1].body, 'We saved the proof file for this completed mission.');
    assert.strictEqual(
      items[1].meaning,
      'This is ready for human inspection; repeat runs should save the same check command every time.',
    );
    assert.strictEqual(items[1].at, null);
    assert.strictEqual(items[2].body, 'Save the note is complete.');
    assert.strictEqual(
      blocks.landing.next,
      'Review the timeline and proof, then pick the next customer-facing move.',
    );
    assert.strictEqual(blocks.landing.changed, 'Save the note is complete.');
    assert.strictEqual(blocks.landing.proof, null);
    assert.deepStrictEqual(links.map((link) => link.label), [
      'Timeline page',
      'Markdown',
      'Blocks',
      'Raw',
    ]);
    assert.deepStrictEqual(raw.events, []);
    assert.strictEqual(raw.proof_receipt, null);
    assert.strictEqual(raw.proof, '');
    assert.ok(!fs.existsSync(path.join(root, '.atris', 'state', 'mission_events.jsonl')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/roster-markdown-lib.test.js ----
{
const {
  ROSTER_NOTE,
  ROSTER_MARKDOWN_TEMPLATE,
  scanRosterMarkdown,
  jobSections,
  replaceJobSection,
  rewriteRosterValues,
  joinLines,
} = require('../lib/roster-markdown');

test('scan sorts lines into jobs, workers, team, notes, and comments', () => {
  const scan = scanRosterMarkdown([
    '# roster',
    '',
    '> a note for me',
    '<!-- skip me',
    'still skip -->',
    'build: opus 5.5',
    'just words',
    '- a bullet note',
    '-x',
    '',
    '## small build',
    '- haiku',
    '- codex, effort: medium',
    'a free note stays',
    '',
    '## team',
    'researcher: search',
    '- judge: opus 5.5',
    '- lone bullet no colon',
    '',
  ].join('\n'));

  assert.equal(scan.newline, '\n');
  assert.deepEqual(scan.headings.map((h) => [h.title, h.level, h.section]), [
    ['roster', 1, 'jobs'],
    ['small build', 2, 'job'],
    ['team', 2, 'team'],
  ]);

  const entries = scan.entries.map((e) => ({
    line: e.lineNumber, section: e.section, name: e.name, value: e.value, dashed: e.dashed, malformed: e.malformed,
  }));
  assert.deepEqual(entries, [
    { line: 6, section: 'jobs', name: 'build', value: 'opus 5.5', dashed: false, malformed: false },
    { line: 7, section: 'jobs', name: '', value: '', dashed: false, malformed: true },
    { line: 12, section: 'job', name: '', value: 'haiku', dashed: true, malformed: false },
    { line: 13, section: 'job', name: '', value: 'codex, effort: medium', dashed: true, malformed: false },
    { line: 17, section: 'team', name: 'researcher', value: 'search', dashed: false, malformed: false },
    { line: 18, section: 'team', name: 'judge', value: 'opus 5.5', dashed: true, malformed: false },
  ]);

  const workers = scan.entries.filter((e) => e.section === 'job');
  assert.equal(workers[0].heading, 'small build');
  assert.equal(workers[0].headingIndex, scan.headings[1].index);
});

test('scan detects CRLF and reports headings and entries the same way', () => {
  const scan = scanRosterMarkdown('# roster\r\nbuild: codex\r\n');
  assert.equal(scan.newline, '\r\n');
  assert.deepEqual(scan.lines, ['# roster', 'build: codex', '']);
  assert.equal(scan.entries.length, 1);
  assert.equal(scan.entries[0].name, 'build');
  assert.equal(scan.entries[0].value, 'codex');
});

test('jobSections returns each job heading with its workers and end index', () => {
  const scan = scanRosterMarkdown([
    '# roster',
    'build: codex',
    '',
    '## review',
    '- claude code',
    '- haiku',
    '',
    '## team',
    'j: search',
  ].join('\n'));
  const sections = jobSections(scan);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].heading.title, 'review');
  assert.equal(sections[0].end, scan.headings.find((h) => h.title === 'team').index);
  assert.deepEqual(sections[0].workers.map((w) => w.value), ['claude code', 'haiku']);
});

test('replaceJobSection swaps only the matched job worker lines', () => {
  const out = replaceJobSection([
    '# roster',
    '',
    '## build',
    '- claude code, model: opus 5.5',
    '- codex',
    '',
    '## team',
    '- researcher: search',
    '',
  ].join('\n'), { matches: (t) => t === 'build', heading: '## build', lines: ['- cursor'] });
  assert.equal(out, [
    '# roster',
    '',
    '## build',
    '- cursor',
    '',
    '## team',
    '- researcher: search',
    '',
  ].join('\n'));
});

test('replaceJobSection adds a new job before the team and removes a job cleanly', () => {
  const base = [
    '# roster',
    '',
    '## build',
    '- cursor',
    '',
    '## review',
    '- codex',
    '',
    '## team',
    '- j: search',
    '',
  ].join('\n');

  const added = replaceJobSection(base, { matches: (t) => t === 'search', heading: '## search', lines: ['- haiku'] });
  assert.equal(added, [
    '# roster',
    '',
    '## build',
    '- cursor',
    '',
    '## review',
    '- codex',
    '',
    '## search',
    '- haiku',
    '',
    '## team',
    '- j: search',
    '',
  ].join('\n'));

  const removed = replaceJobSection(base, { matches: (t) => t === 'build', lines: null });
  assert.equal(removed, [
    '# roster',
    '',
    '## review',
    '- codex',
    '',
    '## team',
    '- j: search',
    '',
  ].join('\n'));
});

test('replaceJobSection on empty text starts from the template and renames keeping a trailing note', () => {
  const blank = replaceJobSection('   ', { matches: () => false, heading: '## build', lines: ['- codex'] });
  assert.equal(blank, `# roster\n\n${ROSTER_NOTE}\n\n## build\n- codex\n`);
  assert.equal(blank.startsWith(ROSTER_MARKDOWN_TEMPLATE.join('\n')), true);

  const renamed = replaceJobSection([
    '# roster',
    '',
    '## build <!-- from last week -->',
    '- cursor',
    '',
  ].join('\n'), { matches: (t) => t.startsWith('build'), heading: '## build (renamed)', lines: ['- codex'] });
  assert.equal(renamed, [
    '# roster',
    '',
    '## build (renamed) <!-- from last week -->',
    '- codex',
    '',
  ].join('\n'));
});

test('rewriteRosterValues rewrites chosen entries in place and keeps indent', () => {
  const out = rewriteRosterValues([
    '# roster',
    '  build: opus 5.5',
    '',
    '## build',
    '  - claude code',
    '- codex',
    '',
  ].join('\n'), (entry) => {
    if (entry.name === 'build') return 'build: codex';
    if (entry.section === 'job' && entry.value === 'codex') return '- haiku';
    return undefined;
  });
  assert.equal(out, [
    '# roster',
    '  build: codex',
    '',
    '## build',
    '  - claude code',
    '- haiku',
    '',
  ].join('\n'));
});

test('joinLines always ends the text with the chosen newline', () => {
  assert.equal(joinLines(['a', 'b'], '\n'), 'a\nb\n');
  assert.equal(joinLines(['a', ''], '\n'), 'a\n');
  assert.equal(joinLines(['a', 'b'], '\r\n'), 'a\r\nb\r\n');
});
}

// ---- test/growth.test.js ----
{
const { growthCommand, growthText } = require('../commands/growth');

const overview = {
  totals: { people: 653, signups_today: 2, signups_7d: 15, signups_prev_7d: 10, signups_30d: 56, paying: 7, mrr_usd: 320 },
  cli_installs: { last_7d: 1847, prev_7d: 5393 },
  countries: [{ country: 'US', people: 40 }, { country: 'IN', people: 12 }],
  marks: [{ label: 'Lagos', people: 3 }, { label: 'Austin' }],
  notes: [{ id: 'n1', day: '2026-11-04', text: 'Sent 4 warm notes' }],
};

async function run(args, { result, token = 'tok' } = {}) {
  const out = [];
  const err = [];
  const calls = [];
  const opened = [];
  const code = await growthCommand(args, {
    log: (line) => out.push(line),
    err: (line) => err.push(line),
    loadCredentials: () => (token ? { token } : null),
    apiRequestJson: async (path, options) => {
      calls.push({ path, options });
      return result || { ok: true, status: 200, data: overview };
    },
    openPage: (url) => opened.push(url),
  });
  return { code, out: out.join('\n'), err: err.join('\n'), calls, opened };
}

test('prints the growth numbers in a few short lines', () => {
  const text = growthText(overview);
  assert.match(text, /signups {3}2 today, 15 last 7 days, up 50%, 56 last 30/);
  assert.match(text, /people {4}653 total, 7 paying/);
  assert.match(text, /revenue {3}\$320 a month/);
  assert.match(text, /installs {2}1,847 last 7 days, down 66%/);
  assert.match(text, /places {4}US 40, IN 12/);
  assert.match(text, /marked {4}Lagos 3, Austin/);
  assert.match(text, /Nov 4 {2}Sent 4 warm notes/);
  assert.match(text, /atris\.ai\/dashboard\/growth/);
});

test('says so when nothing is recorded, and skips what is missing', () => {
  const text = growthText({ totals: { signups_7d: 3, signups_prev_7d: 0 } });
  assert.match(text, /3 last 7 days, 0 last 30/);
  assert.match(text, /places {4}none recorded yet/);
  assert.doesNotMatch(text, /installs|marked|notes/);
});

test('reads the same numbers the page reads', async () => {
  const { code, out, calls } = await run([]);
  assert.strictEqual(code, 0);
  assert.strictEqual(calls[0].path, '/admin/growth/overview?days=28');
  assert.strictEqual(calls[0].options.token, 'tok');
  assert.match(out, /653 total/);
});

test('--json prints one object', async () => {
  const { out } = await run(['--json']);
  const parsed = JSON.parse(out);
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.totals.paying, 7);
});

test('signed out asks for a login and calls nothing', async () => {
  const { code, err, calls } = await run([], { token: '' });
  assert.strictEqual(code, 1);
  assert.match(err, /atris login/);
  assert.strictEqual(calls.length, 0);
});

test('a non-team account gets a plain refusal', async () => {
  const { code, err } = await run([], { result: { ok: false, status: 403, error: 'Forbidden' } });
  assert.strictEqual(code, 1);
  assert.match(err, /only for the Atris team/);
});

test('--open opens the page without needing a login', async () => {
  const { code, out, opened, calls } = await run(['--open'], { token: '' });
  assert.strictEqual(code, 0);
  assert.deepStrictEqual(opened, ['https://atris.ai/dashboard/growth']);
  assert.match(out, /dashboard\/growth/);
  assert.strictEqual(calls.length, 0);
});

test('note saves the words and the day, once', async () => {
  const result = { ok: true, status: 200, data: { id: 'n9', day: '2026-11-08', text: 'posted the video' } };
  const { code, out, calls } = await run(['note', 'posted', 'the', 'video', '--day', '2026-11-08'], { result });
  assert.strictEqual(code, 0);
  assert.strictEqual(calls[0].path, '/admin/growth/notes');
  assert.strictEqual(calls[0].options.method, 'POST');
  assert.strictEqual(calls[0].options.retries, 0);
  assert.deepStrictEqual(calls[0].options.body, { text: 'posted the video', day: '2026-11-08' });
  assert.match(out, /noted for Nov 8: posted the video/);
});

test('note refuses empty words, long words and a bad day before calling', async () => {
  for (const args of [['note'], ['note', 'x'.repeat(281)], ['note', 'hi', '--day', 'tuesday']]) {
    const { code, calls } = await run(args);
    assert.strictEqual(code, 1);
    assert.strictEqual(calls.length, 0);
  }
});
}

// ---- test/readme-engines.test.js ----
{
// Regression: the guides must document engines and the fleet flight so
// operators can discover `atris engine`, `--engine <name>`, and the
// parallel-build / serial-land fleet run without reading the source.

const README = fs.readFileSync(path.join(__dirname, '..', 'docs', 'engines.md'), 'utf8');

test('the README links the engines and members guides', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8'), /docs\/engines\.md[\s\S]*docs\/members\.md|docs\/members\.md[\s\S]*docs\/engines\.md/);
});

test('README documents the engine roster commands', () => {
  assert.match(README, /atris engine\b/, 'expected `atris engine` (roster + default)');
  assert.match(README, /atris engine cursor/, 'expected `atris engine <name>` example');
  assert.match(README, /--engine <name>/, 'expected the per-run `--engine <name>` flag');
});

test('README documents mission run --fleet with an example', () => {
  // Mirrors the task check: grep -q 'mission run --fleet' README.md
  assert.match(README, /mission run --fleet/, 'expected `mission run --fleet`');
  assert.match(README, /atris mission run --fleet --dry-run/, 'expected a --fleet example');
});
}

// ---- test/readme-members-landing.test.js ----
{
// Regression: the README must explain how member work gets checked and lands,
// and every claim it makes must match the code that enforces it.

const ROOT = path.join(__dirname, '..');
const README = fs.readFileSync(path.join(ROOT, 'docs', 'members.md'), 'utf8');
const AUTOLAND = fs.readFileSync(path.join(ROOT, 'lib', 'member-autoland.js'), 'utf8');

function landingSection() {
  const start = README.indexOf('## How member work gets checked and lands');
  assert.ok(start >= 0, 'expected a "How member work gets checked and lands" heading');
  const rest = README.slice(README.indexOf('\n', start) + 1);
  const next = rest.search(/^#{2,3} /m);
  return next >= 0 ? rest.slice(0, next) : rest;
}

test('landing section sits inside the members section', () => {
  const members = README.indexOf('# Members');
  const landing = README.indexOf('## How member work gets checked and lands');
  assert.ok(members >= 0 && landing > members, 'landing section must follow the members section');
});

test('README says a check must pass and a different engine reviews', () => {
  const section = landingSection();
  assert.match(section, /check/i);
  assert.match(section, /second engine reviews/);
  assert.match(section, /never the engine that did the work/);
  assert.match(AUTOLAND, /the check did not pass/);
  assert.match(AUTOLAND, /reviewed by the same engine that did the work/);
});

test('README says self-landing is switched on once and GitHub auto-merge does the merge', () => {
  const section = landingSection();
  assert.match(section, /atris autoland on/);
  assert.match(section, /GitHub auto-merge/);
  assert.match(section, /CI passes/);
  assert.match(AUTOLAND, /self-landing is not switched on/);
  assert.match(AUTOLAND, /this never merges, rebases, or polls itself/);
  const autoland = fs.readFileSync(path.join(ROOT, 'commands', 'autoland.js'), 'utf8');
  assert.match(autoland, /sub === 'on'/, 'atris autoland on must be a real subcommand');
});

test('README names the holds the code enforces', () => {
  const section = landingSection();
  assert.match(section, /unsaved changes/);
  assert.match(section, /clash with the main branch/);
  assert.match(section, /protected area/);
  assert.match(AUTOLAND, /held\('unsaved'/);
  assert.match(AUTOLAND, /clashes with the main branch/);
  assert.match(AUTOLAND, /sits in a protected area/);
});

test('README says three failures in a row wait for a person', () => {
  assert.match(landingSection(), /fails three times in a row stops and waits for a person/);
  const member = fs.readFileSync(path.join(ROOT, 'commands', 'member.js'), 'utf8');
  assert.match(member, /failed three times in a row and now waits for a person/);
});

test('landing section has no long dashes', () => {
  assert.ok(!landingSection().includes('—'), 'no em dashes in the landing section');
});
}

// ---- test/worktree-guard-conductor-artifacts.test.js ----
{
// Regression: the fleet writes .atris/fleet-prompt-<TASK>.md into an agent worktree
// before the engine runs. The worktree guard used to count that file as dirt and
// block the engine with the harness's own plumbing ("blocked: checkout is dirty
// untracked=1"). The engine then did nothing while the flight still reported
// "landed" — green receipts over zero code. Guard must ignore conductor artifacts
// and still block genuine dirt.

const {
  isConductorArtifact,
  isConductorStatusLine,
} = require('../lib/conductor-artifacts');

test('conductor plumbing does not count as dirt', () => {
  assert.equal(isConductorArtifact('.atris/fleet-prompt-BCK-1326.md'), true);
  assert.equal(isConductorArtifact('.atris/codex-watchdog-CLI-1269-a1b2c3d4.json'), true);
  // 2026-08-12 moved the watchdog script itself into the worktree; the guard
  // blocked every codex dispatch for 9 days on exactly this file (untracked=1).
  assert.equal(isConductorArtifact('.atris/codex-watchdog.js'), true);
  assert.equal(isConductorArtifact('.atris/agent-worktree.json'), true);
  assert.equal(isConductorArtifact('.atris/runtime-tmp/scratch/out.txt'), true);
  assert.equal(isConductorArtifact('.atris/state/briefs.jsonl'), true);
});

test('real work still counts as dirt', () => {
  assert.equal(isConductorArtifact('backend/routers/atris2_router.py'), false);
  assert.equal(isConductorArtifact('.atris/salvage/reap.bundle'), false);
  // the prompt glob must not reach across a directory boundary
  assert.equal(isConductorArtifact('.atris/fleet-prompt-a/b.md'), false);
});

test('porcelain status lines are classified by untracked marker', () => {
  assert.equal(isConductorStatusLine('?? .atris/fleet-prompt-BCK-1338.md'), true);
  assert.equal(isConductorStatusLine('?? backend/new_file.py'), false);
  // a tracked-and-modified conductor path is a real change, not plumbing
  assert.equal(isConductorStatusLine(' M .atris/agent-worktree.json'), false);
});

test('a prompt-only worktree reads as no change, so the flight cannot land it', () => {
  // The fabrication path: the fleet writes its prompt into the worktree, the change
  // inspector counts it as dirt, has_change goes true, the no_change pause never
  // fires, and the flight commits the prompt file and reports "landed" for an engine
  // that said "nothing to commit".
  const promptOnly = ['?? .atris/fleet-prompt-BCK-9999.md'];
  assert.equal(promptOnly.filter((l) => !isConductorStatusLine(l)).length, 0);

  const realWork = ['?? .atris/fleet-prompt-BCK-9999.md', '?? backend/new_module.py'];
  assert.equal(realWork.filter((l) => !isConductorStatusLine(l)).length, 1);
});

test('the guard and the sealed-review import read one shared list', () => {
  // Drift between these two call sites is what caused the original incident:
  // lib/fleet.js knew fleet-prompt files were plumbing, commands/worktree.js did not.
  const worktreeSrc = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'commands', 'worktree.js'), 'utf8');
  const fleetSrc = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'lib', 'fleet.js'), 'utf8');
  assert.match(worktreeSrc, /require\('\.\.\/lib\/conductor-artifacts'\)/);
  assert.match(fleetSrc, /require\('\.\/conductor-artifacts'\)/);
  // neither file may carry its own private copy of the pattern
  assert.doesNotMatch(worktreeSrc, /fleet-prompt-\[\^/);
  assert.doesNotMatch(fleetSrc, /fleet-prompt-\[\^/);
});
}

// ---- test/agent-today--mut-L127-3.test.js ----
{
const { buildAgentToday, claudeProjectDir, startOfToday } = require('../lib/agent-today');

// A fixed afternoon, so "today" is the same no matter when this runs.
const NOW = new Date(2026, 9, 23, 15, 0, 0);
const DAY_TIME = new Date(startOfToday(NOW).getTime() + 60 * 60 * 1000);

// Claude Code keys each folder by its path with every non-alphanumeric
// character turned into a dash. The key is as long as the folder path.
// Claude Code starts shortening keys past 200 characters.
function deepFolder(t, keyLength) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-today-mut-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = fs.realpathSync(root);
  const folder = path.join(home, 'p'.repeat(keyLength - home.length - 1));
  fs.mkdirSync(folder);
  const dir = claudeProjectDir(home, folder, {});
  assert.strictEqual(path.basename(dir).length, keyLength, 'fixture key length');
  fs.mkdirSync(dir, { recursive: true });
  return { home, folder, dir };
}

// One log from today: a typed ask and an edit to src/login.js.
// No row records a cwd, so the folder check cannot confirm it.
function writeUncheckedLog(dir, folder) {
  const at = DAY_TIME.toISOString();
  const rows = [
    { type: 'user', timestamp: at, message: { content: 'add a login page' } },
    {
      type: 'assistant',
      timestamp: at,
      message: {
        content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path.join(folder, 'src', 'login.js') } }],
      },
    },
  ];
  const file = path.join(dir, 'session-1.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.utimesSync(file, DAY_TIME, DAY_TIME);
}

test('a folder whose key is exactly 200 characters trusts its own log without a recorded cwd', (t) => {
  const { home, folder, dir } = deepFolder(t, 200);
  writeUncheckedLog(dir, folder);
  const today = buildAgentToday({ cwd: folder, home, env: {}, now: NOW });
  assert.strictEqual(today.sessions.claude, 1);
  assert.strictEqual(today.prompts, 1);
  assert.deepStrictEqual(today.files, ['src/login.js']);
  assert.deepStrictEqual(today.areas, ['src']);
});

test('a folder whose key is 201 characters skips a log that records no cwd', (t) => {
  const { home, folder, dir } = deepFolder(t, 201);
  writeUncheckedLog(dir, folder);
  const today = buildAgentToday({ cwd: folder, home, env: {}, now: NOW });
  assert.strictEqual(today.sessions.claude, 0);
  assert.strictEqual(today.prompts, 0);
  assert.deepStrictEqual(today.files, []);
});
}

// ---- test/auto-lessons--mut-L52-4.test.js ----
{
const { fileAutoLessons, TYPED_LESSONS_FILE } = require('../lib/auto-lessons');

test('options.threshold of 1 falls back to the default repeat threshold', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-auto-lessons-mut-'));
  try {
    const singleEpisode = [
      {
        episode_id: 'ep-1',
        task_id: 'task-1',
        created_at: '2026-10-20T12:00:00.000Z',
        action: { event_type: 'revision_requested' },
        human_feedback: { human_revision_note: 'keep it simple' },
        rl: { label: 'rework_requested' },
      },
    ];

    const result = fileAutoLessons(root, { threshold: 1, episodes: singleEpisode });

    assert.deepStrictEqual(result, { added: [], detected: [] });
    assert.strictEqual(fs.existsSync(path.join(root, TYPED_LESSONS_FILE)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/orb-context--mut-L149-6.test.js ----
{
const { collectOrbContext } = require('../lib/orb-context');

test('counts certified review task when pass count is in task metadata', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-mut-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const stateDir = path.join(root, '.atris', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'tasks.projection.json'), JSON.stringify({
    schema: 'atris.task_projection.v1',
    tasks: [
      {
        id: 'task-1',
        title: 'Review landing candidate',
        status: 'review',
        metadata: { agent_review_pass_count: 2 },
      },
    ],
  }));

  const result = await collectOrbContext(root, { now: 1739361600000 });
  assert.strictEqual(result.greeting_facts.certifiedReviewCount, 1);
});
}

// ---- test/mission--close-member-handoffs-for-receiver.test.js ----
{
const { closeMemberHandoffsForReceiver } = require('../commands/mission');

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-close-handoffs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function stateDir(root) {
  return path.join(root, '.atris', 'state');
}

function handoffsPath(root) {
  return path.join(stateDir(root), 'member-handoffs.jsonl');
}

function writeHandoffs(root, lines) {
  fs.mkdirSync(stateDir(root), { recursive: true });
  fs.writeFileSync(handoffsPath(root), `${lines.join('\n')}\n`, 'utf8');
}

function readLines(root) {
  return fs.readFileSync(handoffsPath(root), 'utf8').split('\n').filter((l) => l.trim());
}

function handoff(id, from, to, status, extra = {}) {
  const row = {
    id,
    from,
    to,
    summary: `${from} passes work to ${to}`,
    next_command: `atris member go ${to}`,
    created_at: '2026-01-02T03:04:05.000Z',
    ...extra,
  };
  if (status !== undefined) row.status = status;
  return JSON.stringify(row);
}


test('closes every open handoff for the receiver and leaves other rows alone', (t) => {
  const root = makeRoot(t);
  writeHandoffs(root, [
    handoff('h1', 'navigator', 'executor', 'open'),
    handoff('h2', 'architect', 'executor', 'open'),
    handoff('h3', 'executor', 'validator', 'open'),
    handoff('h4', 'navigator', 'executor', 'closed', { closed_at: '2026-01-01T00:00:00.000Z' }),
  ]);

  const closed = closeMemberHandoffsForReceiver('executor', root);
  assert.strictEqual(closed, 2);

  const rows = readLines(root).map((l) => JSON.parse(l));
  assert.strictEqual(rows.length, 4);
  assert.deepStrictEqual(rows.map((r) => r.id), ['h1', 'h2', 'h3', 'h4']);

  assert.strictEqual(rows[0].status, 'closed');
  assert.strictEqual(rows[1].status, 'closed');
  assert.strictEqual(typeof rows[0].closed_at, 'string');
  assert.ok(!Number.isNaN(Date.parse(rows[0].closed_at)), 'closed_at should be an ISO timestamp');

  // Original fields survive the rewrite.
  assert.strictEqual(rows[0].from, 'navigator');
  assert.strictEqual(rows[0].to, 'executor');
  assert.strictEqual(rows[0].summary, 'navigator passes work to executor');
  assert.strictEqual(rows[0].created_at, '2026-01-02T03:04:05.000Z');

  // A different receiver stays open and untouched.
  assert.strictEqual(rows[2].status, 'open');
  assert.strictEqual(rows[2].closed_at, undefined);

  // An already closed row keeps its original close time.
  assert.strictEqual(rows[3].status, 'closed');
  assert.strictEqual(rows[3].closed_at, '2026-01-01T00:00:00.000Z');
});

test('matches the receiver ignoring case and surrounding spaces', (t) => {
  const root = makeRoot(t);
  writeHandoffs(root, [
    handoff('h1', 'navigator', 'Executor', 'open'),
    handoff('h2', 'navigator', 'executor', 'open'),
  ]);

  const closed = closeMemberHandoffsForReceiver('  EXECUTOR  ', root);
  assert.strictEqual(closed, 2);
  const rows = readLines(root).map((l) => JSON.parse(l));
  assert.deepStrictEqual(rows.map((r) => r.status), ['closed', 'closed']);
});

test('a row with no status counts as open and gets closed', (t) => {
  const root = makeRoot(t);
  writeHandoffs(root, [handoff('h1', 'navigator', 'executor', undefined)]);

  assert.strictEqual(closeMemberHandoffsForReceiver('executor', root), 1);
  const [row] = readLines(root).map((l) => JSON.parse(l));
  assert.strictEqual(row.status, 'closed');
  assert.strictEqual(typeof row.closed_at, 'string');
});

test('rows with any status other than open are not touched', (t) => {
  const root = makeRoot(t);
  const lines = [
    handoff('h1', 'navigator', 'executor', 'closed', { closed_at: '2026-01-01T00:00:00.000Z' }),
    handoff('h2', 'navigator', 'executor', 'done'),
    handoff('h3', 'navigator', 'executor', 'cancelled'),
  ];
  writeHandoffs(root, lines);
  const before = fs.readFileSync(handoffsPath(root), 'utf8');

  assert.strictEqual(closeMemberHandoffsForReceiver('executor', root), 0);
  assert.strictEqual(fs.readFileSync(handoffsPath(root), 'utf8'), before);
});

test('malformed lines are kept as they were while valid rows still close', (t) => {
  const root = makeRoot(t);
  writeHandoffs(root, [
    'this is not json',
    handoff('h1', 'navigator', 'executor', 'open'),
    '{"broken": ',
    'null',
  ]);

  assert.strictEqual(closeMemberHandoffsForReceiver('executor', root), 1);

  const lines = readLines(root);
  assert.strictEqual(lines.length, 4);
  assert.strictEqual(lines[0], 'this is not json');
  assert.strictEqual(JSON.parse(lines[1]).status, 'closed');
  assert.strictEqual(lines[2], '{"broken": ');
  assert.strictEqual(lines[3], 'null');
});

test('returns 0 and writes nothing when the receiver is empty or missing', (t) => {
  const root = makeRoot(t);
  writeHandoffs(root, [handoff('h1', 'navigator', 'executor', 'open')]);
  const before = fs.readFileSync(handoffsPath(root), 'utf8');

  assert.strictEqual(closeMemberHandoffsForReceiver('', root), 0);
  assert.strictEqual(closeMemberHandoffsForReceiver('   ', root), 0);
  assert.strictEqual(closeMemberHandoffsForReceiver(undefined, root), 0);
  assert.strictEqual(closeMemberHandoffsForReceiver(null, root), 0);
  assert.strictEqual(fs.readFileSync(handoffsPath(root), 'utf8'), before);
});

test('returns 0 and creates nothing when there is no handoffs file', (t) => {
  const root = makeRoot(t);

  assert.strictEqual(closeMemberHandoffsForReceiver('executor', root), 0);
  assert.strictEqual(fs.existsSync(path.join(root, '.atris')), false);
});

test('returns 0 and leaves the file byte for byte the same when nothing matches', (t) => {
  const root = makeRoot(t);
  writeHandoffs(root, [
    handoff('h1', 'navigator', 'executor', 'open'),
    'not json either',
  ]);
  const before = fs.readFileSync(handoffsPath(root), 'utf8');

  assert.strictEqual(closeMemberHandoffsForReceiver('validator', root), 0);
  assert.strictEqual(fs.readFileSync(handoffsPath(root), 'utf8'), before);
});

test('a second call finds nothing left to close', (t) => {
  const root = makeRoot(t);
  writeHandoffs(root, [
    handoff('h1', 'navigator', 'executor', 'open'),
    handoff('h2', 'architect', 'executor', 'open'),
  ]);

  assert.strictEqual(closeMemberHandoffsForReceiver('executor', root), 2);
  const afterFirst = fs.readFileSync(handoffsPath(root), 'utf8');
  assert.strictEqual(closeMemberHandoffsForReceiver('executor', root), 0);
  assert.strictEqual(fs.readFileSync(handoffsPath(root), 'utf8'), afterFirst);
});

test('leaves no lock or temp file behind after closing rows', (t) => {
  const root = makeRoot(t);
  writeHandoffs(root, [handoff('h1', 'navigator', 'executor', 'open')]);

  assert.strictEqual(closeMemberHandoffsForReceiver('executor', root), 1);
  assert.deepStrictEqual(fs.readdirSync(stateDir(root)), ['member-handoffs.jsonl']);
});

test('an unreadable handoffs file returns 0 instead of throwing', (t) => {
  const root = makeRoot(t);
  // A directory where the file should be makes the read fail.
  fs.mkdirSync(handoffsPath(root), { recursive: true });

  assert.strictEqual(closeMemberHandoffsForReceiver('executor', root), 0);
});
}

// ---- test/wiki--write-wiki-status.test.js ----
{
const { writeWikiStatus } = require('../lib/wiki');

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-wiki-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}


const REPORT = { health: '3 pages compiled', nextMove: 'run atris lint' };

test('writes the status file with every field and returns its path', (t) => {
  const root = makeRoot(t);
  const statusPath = writeWikiStatus(root, REPORT, 'public', {
    lastIngest: '2026-01-02 08:15',
    lastLint: '2026-01-03 09:00',
    lastLoop: '2026-01-04 10:30',
  });

  assert.strictEqual(statusPath, path.join(root, 'atris', 'wiki', 'STATUS.md'));
  assert.strictEqual(
    fs.readFileSync(statusPath, 'utf8'),
    [
      '# Atris Wiki Status',
      '',
      '- Last ingest: 2026-01-02 08:15',
      '- Last lint: 2026-01-03 09:00',
      '- Last loop: 2026-01-04 10:30',
      '- Health: 3 pages compiled',
      '- Next move: run atris lint',
      '',
    ].join('\n')
  );
});

test('creates the wiki scaffold around the status file on a fresh project', (t) => {
  const root = makeRoot(t);
  writeWikiStatus(root, REPORT, 'public', { lastLoop: '2026-01-04 10:30' });

  const wikiDir = path.join(root, 'atris', 'wiki');
  for (const file of ['wiki.md', 'index.md', 'log.md', 'STATUS.md']) {
    assert.ok(fs.existsSync(path.join(wikiDir, file)), `${file} should exist`);
  }
  for (const dir of ['people', 'systems', 'concepts', 'briefs']) {
    assert.ok(fs.statSync(path.join(wikiDir, dir)).isDirectory(), `${dir}/ should exist`);
  }
});

test('with no prior file and no overrides, ingest and lint read "never"', (t) => {
  const root = makeRoot(t);
  const statusPath = writeWikiStatus(root, REPORT, 'public', { lastLoop: '2026-01-04 10:30' });
  const content = fs.readFileSync(statusPath, 'utf8');

  assert.match(content, /^- Last ingest: never$/m);
  assert.match(content, /^- Last lint: never$/m);
  assert.match(content, /^- Last loop: 2026-01-04 10:30$/m);
});

test('keeps the earlier ingest and lint times when a later write does not override them', (t) => {
  const root = makeRoot(t);
  writeWikiStatus(root, REPORT, 'public', {
    lastIngest: '2026-01-02 08:15',
    lastLint: '2026-01-03 09:00',
    lastLoop: '2026-01-04 10:30',
  });

  const statusPath = writeWikiStatus(
    root,
    { health: 'all clear', nextMove: 'ingest more notes' },
    'public',
    { lastLoop: '2026-01-05 11:45' }
  );
  const content = fs.readFileSync(statusPath, 'utf8');

  assert.match(content, /^- Last ingest: 2026-01-02 08:15$/m);
  assert.match(content, /^- Last lint: 2026-01-03 09:00$/m);
  assert.match(content, /^- Last loop: 2026-01-05 11:45$/m);
  assert.match(content, /^- Health: all clear$/m);
  assert.match(content, /^- Next move: ingest more notes$/m);
  assert.ok(!content.includes('3 pages compiled'), 'old health text should be replaced');
});

test('an override wins over the value already on disk', (t) => {
  const root = makeRoot(t);
  writeWikiStatus(root, REPORT, 'public', {
    lastIngest: '2026-01-02 08:15',
    lastLoop: '2026-01-04 10:30',
  });

  const statusPath = writeWikiStatus(root, REPORT, 'public', {
    lastIngest: '2026-02-01 07:00',
    lastLoop: '2026-02-01 07:05',
  });
  const content = fs.readFileSync(statusPath, 'utf8');

  assert.match(content, /^- Last ingest: 2026-02-01 07:00$/m);
  assert.ok(!content.includes('2026-01-02 08:15'));
});

test('an empty-string override falls back to the value on disk', (t) => {
  const root = makeRoot(t);
  writeWikiStatus(root, REPORT, 'public', {
    lastIngest: '2026-01-02 08:15',
    lastLoop: '2026-01-04 10:30',
  });

  const statusPath = writeWikiStatus(root, REPORT, 'public', {
    lastIngest: '',
    lastLoop: '2026-01-05 11:45',
  });

  assert.match(fs.readFileSync(statusPath, 'utf8'), /^- Last ingest: 2026-01-02 08:15$/m);
});

test('reads a hand-edited status file loosely and rewrites it in the standard shape', (t) => {
  const root = makeRoot(t);
  const wikiDir = path.join(root, 'atris', 'wiki');
  fs.mkdirSync(wikiDir, { recursive: true });
  fs.writeFileSync(
    path.join(wikiDir, 'STATUS.md'),
    [
      '# Custom heading',
      '',
      'A stray paragraph someone typed.',
      '- Last ingest:    2026-03-01 12:00',
      '- Last lint: 2026-03-02 13:00',
      '- Something else: ignored',
      '',
    ].join('\n'),
    'utf8'
  );

  const statusPath = writeWikiStatus(root, REPORT, 'public', { lastLoop: '2026-03-03 14:00' });

  assert.strictEqual(
    fs.readFileSync(statusPath, 'utf8'),
    [
      '# Atris Wiki Status',
      '',
      '- Last ingest: 2026-03-01 12:00',
      '- Last lint: 2026-03-02 13:00',
      '- Last loop: 2026-03-03 14:00',
      '- Health: 3 pages compiled',
      '- Next move: run atris lint',
      '',
    ].join('\n')
  );
});

test('private mode writes under .atris/presidio and leaves the public wiki alone', (t) => {
  const root = makeRoot(t);
  const statusPath = writeWikiStatus(root, REPORT, 'private', { lastLoop: '2026-01-04 10:30' });

  assert.strictEqual(statusPath, path.join(root, '.atris', 'presidio', 'STATUS.md'));
  assert.match(fs.readFileSync(statusPath, 'utf8'), /^- Health: 3 pages compiled$/m);
  assert.ok(!fs.existsSync(path.join(root, 'atris', 'wiki')), 'public wiki should not be created');
});

test('throws when the report is missing and leaves the starter status file untouched', (t) => {
  const root = makeRoot(t);

  assert.throws(() => writeWikiStatus(root, undefined, 'public', { lastLoop: '2026-01-04 10:30' }), TypeError);

  const content = fs.readFileSync(path.join(root, 'atris', 'wiki', 'STATUS.md'), 'utf8');
  assert.match(content, /^- Health: wiki scaffold created, no pages yet$/m);
  assert.ok(!content.includes('2026-01-04 10:30'));
});
}

// ---- test/agent-today--ran-agent.test.js ----
{
const { ranAgent } = require('../lib/agent-today');

test('ranAgent returns true when Claude, Codex, or autonomous runs are present', () => {
  assert.strictEqual(ranAgent({ sessions: { claude: 1, codex: 0 }, autoRuns: 0 }), true);
  assert.strictEqual(ranAgent({ sessions: { claude: 0, codex: 2 }, autoRuns: 0 }), true);
  assert.strictEqual(ranAgent({ sessions: { claude: 0, codex: 0 }, autoRuns: 3 }), true);
  assert.strictEqual(ranAgent({ sessions: { claude: 2, codex: 1 }, autoRuns: 4 }), true);
});

test('ranAgent returns false when all sessions and autoRuns are zero', () => {
  assert.strictEqual(ranAgent({ sessions: { claude: 0, codex: 0 }, autoRuns: 0 }), false);
  assert.strictEqual(
    ranAgent({
      sessions: { claude: 0, codex: 0 },
      autoRuns: 0,
      prompts: 0,
      files: ['lib/agent-today.js'],
      commits: ['fix: prompt formatting'],
    }),
    false
  );
});

test('ranAgent handles edge cases with missing or falsy autoRuns', () => {
  assert.strictEqual(ranAgent({ sessions: { claude: 1, codex: 0 } }), true);
  assert.strictEqual(ranAgent({ sessions: { claude: 0, codex: 0 } }), false);
  assert.strictEqual(ranAgent({ sessions: { claude: 0, codex: 0 }, autoRuns: undefined }), false);
  assert.strictEqual(ranAgent({ sessions: { claude: 0, codex: 0 }, autoRuns: null }), false);
});

test('ranAgent throws TypeError on invalid or missing summary payload', () => {
  assert.throws(() => ranAgent(null), TypeError);
  assert.throws(() => ranAgent(undefined), TypeError);
  assert.throws(() => ranAgent({}), TypeError);
  assert.throws(() => ranAgent({ sessions: null }), TypeError);
});
}

// ---- test/campaign-rsi--format-overnight-rsi.test.js ----
{
// formatOvernightRsi reads no env, disk, or clock.

const { formatOvernightRsi } = require('../lib/campaign-rsi');

function rsi(overrides = {}) {
  return {
    total_reward: 0.5,
    completed_count: 1,
    campaigns_count: 3,
    ...overrides,
  };
}

test('formats a two-cycle night with a preview, a real step, and one open campaign', () => {
  const text = formatOvernightRsi({
    ok: true,
    rounds: 2,
    rsi: rsi(),
    cycles: [
      { cycle: 1, dry_run: true, top_campaign: 'cmp-a', step: null },
      { cycle: 2, dry_run: false, top_campaign: 'cmp-b', step: { ok: true, did: 'shipped mission m-7' } },
    ],
    next_campaigns: [
      { id: 'cmp-b', state: 'running', reading: 0.25, recommendation: 'run next round with executor (80 ovr)' },
    ],
  });

  assert.strictEqual(text, [
    'overnight rsi: 2 cycles · +0.5 reading · 1/3 done',
    '  cycle 1: cmp-a · preview',
    '  cycle 2: cmp-b · did: shipped mission m-7',
    'next campaigns: 1 open',
    '  cmp-b (running · reading 0.25) -> run next round with executor (80 ovr)',
  ].join('\n'));
});

test('uses singular wording, shows a stopped step, and reports an empty queue', () => {
  const text = formatOvernightRsi({
    ok: false,
    rounds: 1,
    rsi: rsi({ total_reward: 0, completed_count: 0, campaigns_count: 0 }),
    cycles: [
      { cycle: 1, dry_run: false, top_campaign: null, step: { ok: true, stop: true, reason: 'budget spent' } },
    ],
    next_campaigns: [],
  });

  assert.strictEqual(text, [
    'overnight rsi: 1 cycle · +0 reading · 0/0 done',
    '  cycle 1: no open campaign · stopped: budget spent',
    'next campaigns: none open (all campaigns done or paused)',
  ].join('\n'));
});

test('reports each failed step as its error, its reason, or no result', () => {
  const text = formatOvernightRsi({
    ok: false,
    rounds: 3,
    rsi: rsi(),
    cycles: [
      { cycle: 1, dry_run: false, top_campaign: 'cmp-a', step: { ok: false, error: 'runner crashed' } },
      { cycle: 2, dry_run: false, top_campaign: 'cmp-a', step: { ok: false, reason: 'lock held' } },
      { cycle: 3, dry_run: false, top_campaign: 'cmp-a', step: null },
    ],
    next_campaigns: [],
  });

  assert.strictEqual(text, [
    'overnight rsi: 3 cycles · +0.5 reading · 1/3 done',
    '  cycle 1: cmp-a · failed: runner crashed',
    '  cycle 2: cmp-a · failed: lock held',
    '  cycle 3: cmp-a · failed: no result',
    'next campaigns: none open (all campaigns done or paused)',
  ].join('\n'));
});
}

// ---- test/campaign-schedule--remove-schedule.test.js ----
{
// removeSchedule deletes one campaign's schedule.json and nothing else. It takes
// the home folder as an argument and reads no environment, so every test points
// it at a fresh temp folder and passes a fixed `now` into saveSchedule.

const {
  parseEvery, readSchedule, removeSchedule, saveSchedule, scheduleFile,
} = require('../lib/campaign-schedule');

const NOW = Date.UTC(2026, 9, 23, 12, 0, 0);
const made = [];

function makeHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-schedule-remove-'));
  made.push(dir);
  return dir;
}

function saveDaily(home, campaignId) {
  const { rule, error } = parseEvery('daily 09:00');
  assert.equal(error, undefined);
  return saveSchedule(home, campaignId, { every: 'daily 09:00', rule, by: 'keshav', now: NOW });
}

test.after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

test('removes the saved schedule file and reports true', () => {
  const home = makeHome();
  saveDaily(home, 'camp-a');
  const file = scheduleFile(home, 'camp-a');
  assert.equal(file, path.join(home, 'campaigns', 'camp-a', 'schedule.json'));
  assert.equal(fs.existsSync(file), true);
  assert.notEqual(readSchedule(home, 'camp-a'), null);

  assert.equal(removeSchedule(home, 'camp-a'), true);

  assert.equal(fs.existsSync(file), false);
  assert.equal(readSchedule(home, 'camp-a'), null);
});

test('a second remove on the same campaign reports false and does not throw', () => {
  const home = makeHome();
  saveDaily(home, 'camp-b');
  assert.equal(removeSchedule(home, 'camp-b'), true);

  assert.equal(removeSchedule(home, 'camp-b'), false);
  assert.equal(readSchedule(home, 'camp-b'), null);
});

test('a campaign that never had a schedule reports false and creates nothing', () => {
  const home = makeHome();

  assert.equal(removeSchedule(home, 'never-scheduled'), false);

  assert.equal(fs.existsSync(path.join(home, 'campaigns')), false);
});

test('removing one campaign leaves another campaign schedule in place', () => {
  const home = makeHome();
  saveDaily(home, 'camp-c');
  saveDaily(home, 'camp-d');

  assert.equal(removeSchedule(home, 'camp-c'), true);

  assert.equal(readSchedule(home, 'camp-c'), null);
  const kept = readSchedule(home, 'camp-d');
  assert.notEqual(kept, null);
  assert.equal(kept.campaign_id, 'camp-d');
  assert.equal(kept.every, 'daily 09:00');
});
}

// ---- test/dream--dreams-path.test.js ----
{
const { dreamsPath } = require('../commands/dream');

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-dreams-path-'));
}

function cleanupTempRoot(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

test('dreamsPath: returns correct path for normal root directory', () => {
  const root = makeTempRoot();
  try {
    const expected = path.join(root, '.atris', 'state', 'dreams.jsonl');
    const actual = dreamsPath(root);

    assert.strictEqual(actual, expected);

    fs.mkdirSync(path.dirname(actual), { recursive: true });
    fs.writeFileSync(actual, '{"ts":"2026-01-01T00:00:00.000Z"}\n', 'utf8');

    assert.strictEqual(fs.existsSync(expected), true);
    assert.strictEqual(fs.readFileSync(actual, 'utf8').trim(), '{"ts":"2026-01-01T00:00:00.000Z"}');
  } finally {
    cleanupTempRoot(root);
  }
});

test('dreamsPath: handles edge cases like trailing separators and relative paths', () => {
  const root = makeTempRoot();
  try {
    const rootWithSlash = root + path.sep;
    const expectedNormalized = path.join(root, '.atris', 'state', 'dreams.jsonl');
    assert.strictEqual(dreamsPath(rootWithSlash), expectedNormalized);

    const relativeResult = dreamsPath('.');
    const expectedRelative = path.join('.', '.atris', 'state', 'dreams.jsonl');
    assert.strictEqual(relativeResult, expectedRelative);

    const nestedRelative = dreamsPath(path.join('nested', 'workspace'));
    const expectedNested = path.join('nested', 'workspace', '.atris', 'state', 'dreams.jsonl');
    assert.strictEqual(nestedRelative, expectedNested);
  } finally {
    cleanupTempRoot(root);
  }
});

test('dreamsPath: handles empty string and throws TypeError on missing or invalid root', () => {
  const emptyResult = dreamsPath('');
  const expectedEmpty = path.join('', '.atris', 'state', 'dreams.jsonl');
  assert.strictEqual(emptyResult, expectedEmpty);

  assert.throws(() => dreamsPath(), {
    name: 'TypeError',
  });

  assert.throws(() => dreamsPath(undefined), {
    name: 'TypeError',
  });

  assert.throws(() => dreamsPath(null), {
    name: 'TypeError',
  });
});
}

// ---- test/next-moves--roadmap-items-by-state.test.js ----
{
const { roadmapItemsByState } = require('../lib/next-moves');

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-roadmap-state-'));
}

function cleanupTempRoot(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

test('roadmapItemsByState: classifies open, claimed, and done items within Open loop items section', () => {
  const root = makeTempRoot();
  try {
    const roadmapContent = [
      '# Roadmap',
      '',
      'Context before section.',
      '',
      '## Open loop items',
      '- [ ] Ship first feature',
      '- [~] Verify second feature in flight',
      '- [x] Research third feature completed',
      '- [ ] Queue fourth feature',
      '',
      '## Future Work',
      '- [ ] This item is in another section and must not be included',
      '- [x] Also in another section',
    ].join('\n');

    fs.writeFileSync(path.join(root, 'ROADMAP.md'), roadmapContent, 'utf8');

    const result = roadmapItemsByState(root);

    assert.deepStrictEqual(result, {
      open: ['Ship first feature', 'Queue fourth feature'],
      claimed: ['Verify second feature in flight'],
      done: ['Research third feature completed'],
    });
  } finally {
    cleanupTempRoot(root);
  }
});

test('roadmapItemsByState: returns empty arrays when ROADMAP.md is missing or has no target section', () => {
  const root = makeTempRoot();
  try {
    // 1. Missing ROADMAP.md
    assert.deepStrictEqual(roadmapItemsByState(root), {
      open: [],
      claimed: [],
      done: [],
    });

    // 2. Existing ROADMAP.md without "Open loop items" section
    fs.writeFileSync(
      path.join(root, 'ROADMAP.md'),
      '# Roadmap\n\n## Overview\nSome notes.\n\n## Other Section\n- [ ] Task\n',
      'utf8'
    );
    assert.deepStrictEqual(roadmapItemsByState(root), {
      open: [],
      claimed: [],
      done: [],
    });

    // 3. Empty file
    fs.writeFileSync(path.join(root, 'ROADMAP.md'), '', 'utf8');
    assert.deepStrictEqual(roadmapItemsByState(root), {
      open: [],
      claimed: [],
      done: [],
    });
  } finally {
    cleanupTempRoot(root);
  }
});

test('roadmapItemsByState: handles edge cases (whitespace trimming, CRLF, section suffix, non-checkbox lines)', () => {
  const root = makeTempRoot();
  try {
    const roadmapContent = [
      '# Roadmap',
      '',
      '## Open loop items (priority queue)',
      '   - [ ]    trimmed item with extra whitespace   ',
      '   - [~]    claimed item with indent   ',
      '   - [x]    done item with extra spaces   ',
      '- Not a checkbox bullet',
      'Some regular prose line',
      '### Subheading inside section',
      '- [?] Question mark checkbox ignored',
      '- [-] Minus checkbox ignored',
      '',
      '# Next Top-Level Heading',
      '- [ ] Outside section',
    ].join('\r\n');

    fs.writeFileSync(path.join(root, 'ROADMAP.md'), roadmapContent, 'utf8');

    const result = roadmapItemsByState(root);

    assert.deepStrictEqual(result, {
      open: ['trimmed item with extra whitespace'],
      claimed: ['claimed item with indent'],
      done: ['done item with extra spaces'],
    });
  } finally {
    cleanupTempRoot(root);
  }
});
}

// ---- test/now--truncate-line.test.js ----
{
const { truncateLine } = require('../commands/now');

test('truncateLine: handles normal inputs within and beyond maximum length', () => {
  assert.strictEqual(truncateLine('short text', 20), 'short text');
  assert.strictEqual(truncateLine('exact length', 12), 'exact length');
  assert.strictEqual(truncateLine('hello world from atris', 12), 'hello world…');
  assert.strictEqual(
    truncateLine('   alpha   beta   gamma   ', 30),
    'alpha beta gamma'
  );
});

test('truncateLine: handles boundary edge cases and trailing whitespace before ellipsis', () => {
  assert.strictEqual(truncateLine('alpha beta gamma', 12), 'alpha beta…');
  assert.strictEqual(truncateLine('hello', 1), '…');
  assert.strictEqual(
    truncateLine('first line\n\tsecond line\nthird line', 25),
    'first line second line t…'
  );
  assert.strictEqual(truncateLine(123456, 4), '123…');
});

test('truncateLine: handles empty, falsy, and whitespace-only inputs', () => {
  assert.strictEqual(truncateLine('', 10), '');
  assert.strictEqual(truncateLine('   \t\n  ', 10), '');
  assert.strictEqual(truncateLine(null, 10), '');
  assert.strictEqual(truncateLine(undefined, 10), '');
  assert.strictEqual(truncateLine(false, 10), '');
});
}

// ---- test/policy-lessons--policy-lessons-for-files.test.js ----
{
const { policyLessonsForFiles } = require('../lib/policy-lessons');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-policy-files-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('policyLessonsForFiles matches candidate files against mined and typed lessons', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'atris', 'lessons.json'),
      JSON.stringify({
        _schema: 'atris.typed_lessons.v1',
        'typed-lesson-1': {
          applies_to: ['lib/policy-lessons.js'],
          detector: 'node --test test/policy-lessons.test.js',
          text: 'Preserve policy lessons format',
          status: 'resolved',
        },
      }),
      'utf8',
    );

    const mined = {
      lessons: [
        {
          id: 'mined-lesson-1',
          applies_to: ['commands/autopilot.js'],
          detector: 'node bin/atris.js test',
          lesson: 'Ensure autopilot handles errors',
          status: 'open',
        },
        {
          id: 'mined-unrelated',
          applies_to: ['docs/readme.md'],
          lesson: 'Unrelated documentation rule',
        },
      ],
    };

    const matches = policyLessonsForFiles(
      ['lib/policy-lessons.js', 'commands/autopilot.js'],
      mined,
      dir,
    );

    assert.strictEqual(matches.length, 2);

    assert.deepStrictEqual(matches[0], {
      id: 'typed-lesson-1',
      detector: 'node --test test/policy-lessons.test.js',
      lesson: 'Preserve policy lessons format',
      status: 'resolved',
      source: 'typed_lessons',
      matched_path: 'lib/policy-lessons.js',
    });

    assert.deepStrictEqual(matches[1], {
      id: 'mined-lesson-1',
      detector: 'node bin/atris.js test',
      lesson: 'Ensure autopilot handles errors',
      status: 'open',
      source: 'mined_policy',
      matched_path: 'commands/autopilot.js',
    });
  });
});

test('policyLessonsForFiles handles path normalization, prefix overlap, and deduplication precedence', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'atris', 'lessons.json'),
      JSON.stringify({
        'duplicate-id': {
          applies_to: ['./src/server.js'],
          detector: 'npm test',
          lesson: 'Typed version should win over mined version',
          status: 'verified',
        },
        'dir-scope-lesson': {
          paths: ['lib/helpers'],
          text: 'Helpers folder lesson using paths fallback',
        },
      }),
      'utf8',
    );

    const mined = {
      lessons: [
        {
          id: 'duplicate-id',
          applies_to: ['src/server.js'],
          detector: 'cargo test',
          lesson: 'Mined version should be ignored',
          status: 'ignored',
        },
        {
          id: 'overlap-dir-candidate',
          applies_to: ['lib/nested/deep/module.js'],
          lesson: 'Candidate is directory containing lesson file',
        },
      ],
    };

    // 1. Single string input with Windows-style slashes, leading ./, and case-insensitivity
    const singleMatch = policyLessonsForFiles('.\\SRC\\server.js', mined, dir);
    assert.strictEqual(singleMatch.length, 1);
    assert.strictEqual(singleMatch[0].id, 'duplicate-id');
    assert.strictEqual(singleMatch[0].source, 'typed_lessons');
    assert.strictEqual(singleMatch[0].lesson, 'Typed version should win over mined version');
    assert.strictEqual(singleMatch[0].matched_path, 'src/server.js');

    // 2. Candidate path inside directory scope declared with 'paths' fallback
    const dirScopeMatches = policyLessonsForFiles('lib/helpers/parser.js', mined, dir);
    assert.strictEqual(dirScopeMatches.length, 1);
    assert.strictEqual(dirScopeMatches[0].id, 'dir-scope-lesson');
    assert.strictEqual(dirScopeMatches[0].matched_path, 'lib/helpers');
    assert.strictEqual(dirScopeMatches[0].detector, '');

    // 3. Candidate path is directory prefix of declared lesson path
    const candidateDirMatches = policyLessonsForFiles(['lib/nested/deep'], mined, dir);
    assert.strictEqual(candidateDirMatches.length, 1);
    assert.strictEqual(candidateDirMatches[0].id, 'overlap-dir-candidate');
    assert.strictEqual(candidateDirMatches[0].matched_path, 'lib/nested/deep/module.js');
  });
});

test('policyLessonsForFiles returns empty list on empty inputs, malformed files, or non-matching paths', () => {
  withTempDir((dir) => {
    // 1. Empty or whitespace-only files input
    assert.deepStrictEqual(policyLessonsForFiles([], null, dir), []);
    assert.deepStrictEqual(policyLessonsForFiles('', null, dir), []);
    assert.deepStrictEqual(policyLessonsForFiles(['', '   '], null, dir), []);
    assert.deepStrictEqual(policyLessonsForFiles(null, null, dir), []);

    // 2. No matching paths between candidate and lessons
    const mined = {
      lessons: [
        {
          id: 'lesson-a',
          applies_to: ['src/unrelated.js'],
          lesson: 'No match here',
        },
        {
          id: 'repo-wide-lesson',
          lesson: 'Global lesson without applies_to or paths is skipped',
        },
      ],
    };
    assert.deepStrictEqual(policyLessonsForFiles(['test/sample.test.js'], mined, dir), []);

    // 3. Malformed JSON in typed lessons file does not crash
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'lessons.json'), '{invalid json', 'utf8');

    const emptyOnMalformed = policyLessonsForFiles(['test/sample.test.js'], null, dir);
    assert.deepStrictEqual(emptyOnMalformed, []);

    const minedMatchesSafely = policyLessonsForFiles(['src/unrelated.js'], mined, dir);
    assert.strictEqual(minedMatchesSafely.length, 1);
    assert.strictEqual(minedMatchesSafely[0].id, 'lesson-a');
    assert.strictEqual(minedMatchesSafely[0].source, 'mined_policy');
  });
});
}

// ---- test/revisions--plain-subject.test.js ----
{
const { plainSubject } = require('../commands/revisions');

test('plainSubject normalizes normal subjects to lowercase trimmed strings', () => {
  assert.strictEqual(
    plainSubject('Add User Authentication'),
    'add user authentication'
  );
  assert.strictEqual(
    plainSubject('fix landing flow'),
    'fix landing flow'
  );
});

test('plainSubject handles edge cases with em dashes and irregular whitespace', () => {
  assert.strictEqual(
    plainSubject('feat: auth \u2014 add session check'),
    'feat: auth , add session check'
  );
  assert.strictEqual(
    plainSubject('title—with—em-dash'),
    'title,with,em-dash'
  );
  assert.strictEqual(
    plainSubject('  refactor   parser \n\t pipeline  '),
    'refactor parser pipeline'
  );
});

test('plainSubject defaults to untitled landing on empty or missing inputs', () => {
  assert.strictEqual(plainSubject(''), 'untitled landing');
  assert.strictEqual(plainSubject(null), 'untitled landing');
  assert.strictEqual(plainSubject(undefined), 'untitled landing');
  assert.strictEqual(plainSubject(), 'untitled landing');
});
}

// ---- test/roster-suggest--suggestion-count.test.js ----
{
const NOW = new Date('2026-06-15T12:00:00.000Z');

function withRecord(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-suggestion-count-'));
  try {
    const { suggestionCount } = require('../lib/roster-suggest');
    const file = path.join(root, '.atris', 'state', 'roster_runs.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const write = (runs) => fs.writeFileSync(file, runs.map(JSON.stringify).join('\n') + '\n');
    fn({ root, write, suggestionCount });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function job(name) {
  return {
    job: name,
    pick: true,
    workers: [{ engine: 'codex' }, { engine: 'claude' }, { engine: 'cursor' }],
  };
}

function runs(job, at = '2026-06-14T12:00:00.000Z') {
  return [
    ...['failed', 'stalled', 'failed'].map((outcome) => ({ job, at, engine: 'codex', outcome })),
    ...['claude', 'cursor'].flatMap((engine) => [
      { job, at, engine, outcome: 'landed' },
      { job, at, engine, outcome: 'landed' },
    ]),
  ];
}

test('counts qualifying jobs once even when multiple challengers qualify', () => {
  withRecord(({ root, write, suggestionCount }) => {
    write([...runs('build'), ...runs('review')]);
    const jobs = [job('build'), job('review'), job('search')];
    const before = JSON.stringify(jobs);
    assert.strictEqual(suggestionCount(jobs, root, { now: NOW }), 2);
    assert.strictEqual(JSON.stringify(jobs), before);
  });
});

test('includes the seven-day boundary and excludes records just before it', () => {
  withRecord(({ root, write, suggestionCount }) => {
    write(runs('build', '2026-06-08T12:00:00.000Z'));
    assert.strictEqual(suggestionCount([job('build')], root, { now: NOW }), 1);
    write(runs('build', '2026-06-08T11:59:59.999Z'));
    assert.strictEqual(suggestionCount([job('build')], root, { now: NOW }), 0);
  });
});

test('does not suggest skipped challengers or a lead with too few judged runs', () => {
  withRecord(({ root, write, suggestionCount }) => {
    write(runs('build'));
    const row = job('build');
    row.workers.slice(1).forEach((worker) => { worker.status = 'skipped'; });
    assert.strictEqual(suggestionCount([row], root, { now: NOW }), 0);
    const record = runs('build');
    record[0].outcome = 'credit out';
    write(record);
    assert.strictEqual(suggestionCount([job('build')], root, { now: NOW }), 0);
  });
});

test('returns zero for missing history, empty jobs, and invalid jobs input', () => {
  withRecord(({ root, write, suggestionCount }) => {
    assert.strictEqual(suggestionCount([job('build')], root, { now: NOW }), 0);
    write(runs('build'));
    assert.strictEqual(suggestionCount([], root, { now: NOW }), 0);
    assert.strictEqual(suggestionCount(null, root, { now: NOW }), 0);
    assert.strictEqual(suggestionCount({}, root, { now: NOW }), 0);
  });
});
}

// ---- test/skill--find-all-skills.test.js ----
{
const { findAllSkills } = require('../commands/skill');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-find-all-skills-'));
}

function writeSkill(dir, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body);
}

test('findAllSkills reads a top-level skill and a nested skill', () => {
  const root = tempRoot();
  const skillsDir = path.join(root, 'skills');
  const topBody = [
    '---',
    'name: demo-skill',
    'description: Use when the fixture is present',
    '---',
    'Top body.',
    ''
  ].join('\n');
  const nestedBody = [
    '---',
    'name: inner-skill',
    'description: Use when nested',
    '---',
    'Nested body.',
    ''
  ].join('\n');

  try {
    writeSkill(path.join(skillsDir, 'demo-skill'), topBody);
    writeSkill(path.join(skillsDir, 'group', 'inner-skill'), nestedBody);
    fs.writeFileSync(path.join(skillsDir, 'notes.txt'), 'ignore me\n');

    const found = findAllSkills(skillsDir);
    const byFolder = new Map(found.map((skill) => [skill.folder, skill]));

    assert.equal(found.length, 2);
    assert.equal(byFolder.size, 2);

    const top = byFolder.get('demo-skill');
    assert.equal(top.leafFolder, 'demo-skill');
    assert.equal(top.path, path.join(skillsDir, 'demo-skill', 'SKILL.md'));
    assert.equal(top.content, topBody);
    assert.deepStrictEqual(top.frontmatter, {
      name: 'demo-skill',
      description: 'Use when the fixture is present'
    });

    const nested = byFolder.get('group/inner-skill');
    assert.equal(nested.leafFolder, 'inner-skill');
    assert.equal(nested.path, path.join(skillsDir, 'group', 'inner-skill', 'SKILL.md'));
    assert.equal(nested.content, nestedBody);
    assert.deepStrictEqual(nested.frontmatter, {
      name: 'inner-skill',
      description: 'Use when nested'
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findAllSkills ignores loose files and does not walk inside a skill folder', () => {
  const root = tempRoot();
  const skillsDir = path.join(root, 'skills');
  const parentBody = '# no frontmatter\n';

  try {
    fs.mkdirSync(skillsDir);
    fs.writeFileSync(path.join(skillsDir, 'SKILL.md'), '---\nname: root-skill\n---\n');
    fs.writeFileSync(path.join(skillsDir, 'readme.txt'), 'not a skill\n');
    writeSkill(path.join(skillsDir, 'parent'), parentBody);
    writeSkill(path.join(skillsDir, 'parent', 'child'), '---\nname: child\n---\n');
    fs.mkdirSync(path.join(skillsDir, 'empty-group', 'still-empty'), { recursive: true });

    const found = findAllSkills(skillsDir);

    assert.equal(found.length, 1);
    assert.equal(found[0].folder, 'parent');
    assert.equal(found[0].leafFolder, 'parent');
    assert.equal(found[0].path, path.join(skillsDir, 'parent', 'SKILL.md'));
    assert.equal(found[0].content, parentBody);
    assert.equal(found[0].frontmatter, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findAllSkills returns nothing for a missing or empty directory and throws on a file', () => {
  const root = tempRoot();

  try {
    assert.deepStrictEqual(findAllSkills(path.join(root, 'does-not-exist')), []);

    const empty = path.join(root, 'empty');
    fs.mkdirSync(empty);
    assert.deepStrictEqual(findAllSkills(empty), []);

    const filePath = path.join(root, 'not-a-dir.txt');
    fs.writeFileSync(filePath, 'hello\n');
    assert.throws(
      () => findAllSkills(filePath),
      (err) => {
        assert.equal(err.code, 'ENOTDIR');
        return true;
      }
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/wiki--ensure-context-scaffold.test.js ----
{
// ensureContextScaffold creates the raw-source folder that `atris ingest` stages into.
// Every path here is inside a fresh os.tmpdir() root, so the test never touches the repo or HOME.

const { ensureContextScaffold } = require('../lib/wiki');

const roots = [];

function freshRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-context-scaffold-'));
  roots.push(root);
  return root;
}

test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

test('public mode creates atris/context with an _ingest folder and a README', () => {
  const root = freshRoot();
  const contextDir = ensureContextScaffold(root, 'public');

  assert.equal(contextDir, path.join(root, 'atris', 'context'));
  assert.ok(fs.statSync(path.join(contextDir, '_ingest')).isDirectory());

  const readme = fs.readFileSync(path.join(contextDir, 'README.md'), 'utf8');
  assert.match(readme, /^# Context$/m);
  assert.ok(readme.includes('`atris/context/`'), 'README names the public context folder');
  assert.ok(readme.includes('`atris/wiki/`'), 'README names the public wiki folder');
  assert.ok(readme.includes('`atris/context/_ingest/`'), 'README names the ingest folder');
});

test('default mode is public when no mode is passed', () => {
  const root = freshRoot();
  const contextDir = ensureContextScaffold(root);

  assert.equal(contextDir, path.join(root, 'atris', 'context'));
  assert.ok(fs.existsSync(path.join(contextDir, 'README.md')));
});

test('private mode writes under .atris/presidio and leaves the public folder alone', () => {
  const root = freshRoot();
  const contextDir = ensureContextScaffold(root, 'private');

  assert.equal(contextDir, path.join(root, '.atris', 'presidio', 'context'));
  assert.ok(fs.statSync(path.join(contextDir, '_ingest')).isDirectory());

  const readme = fs.readFileSync(path.join(contextDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('`.atris/presidio/context/`'), 'README names the private context folder');
  assert.ok(readme.includes('`.atris/presidio/`'), 'README names the private wiki root');

  assert.equal(fs.existsSync(path.join(root, 'atris')), false, 'public folder is not created');
});

test('a second call keeps an existing README and does not overwrite it', () => {
  const root = freshRoot();
  const contextDir = ensureContextScaffold(root, 'public');
  const readmePath = path.join(contextDir, 'README.md');

  fs.writeFileSync(readmePath, 'my own notes\n', 'utf8');
  const again = ensureContextScaffold(root, 'public');

  assert.equal(again, contextDir);
  assert.equal(fs.readFileSync(readmePath, 'utf8'), 'my own notes\n');
});

test('a file where the context folder should go makes the call throw', () => {
  const root = freshRoot();
  fs.writeFileSync(path.join(root, 'atris'), 'not a folder', 'utf8');

  assert.throws(
    () => ensureContextScaffold(root, 'public'),
    (err) => ['ENOTDIR', 'EEXIST'].includes(err.code),
  );
  assert.equal(fs.readFileSync(path.join(root, 'atris'), 'utf8'), 'not a folder');
});
}

// ---- test/wiki--find-local-wiki-dir.test.js ----
{
const { findLocalWikiDir } = require('../lib/wiki');

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-wiki-dir-'));
}

function cleanupTempRoot(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

test('findLocalWikiDir: returns standard atris/wiki path when it exists', () => {
  const root = makeTempRoot();
  try {
    const standardWikiDir = path.join(root, 'atris', 'wiki');
    fs.mkdirSync(standardWikiDir, { recursive: true });

    const result = findLocalWikiDir(root);
    assert.strictEqual(result, standardWikiDir);
  } finally {
    cleanupTempRoot(root);
  }
});

test('findLocalWikiDir: prefers atris/wiki over legacy wiki and slug paths', () => {
  const root = makeTempRoot();
  try {
    const standardWikiDir = path.join(root, 'atris', 'wiki');
    const legacyWikiDir = path.join(root, 'wiki');
    const slugWikiDir = path.join(root, 'atris', 'my-team', 'wiki');
    fs.mkdirSync(standardWikiDir, { recursive: true });
    fs.mkdirSync(legacyWikiDir, { recursive: true });
    fs.mkdirSync(slugWikiDir, { recursive: true });

    const result = findLocalWikiDir(root, 'my-team');
    assert.strictEqual(result, standardWikiDir);
  } finally {
    cleanupTempRoot(root);
  }
});

test('findLocalWikiDir: falls back to legacy wiki, then slug paths when standard is absent', () => {
  const root = makeTempRoot();
  try {
    const legacyWikiDir = path.join(root, 'wiki');
    fs.mkdirSync(legacyWikiDir, { recursive: true });

    assert.strictEqual(findLocalWikiDir(root), legacyWikiDir);

    fs.rmdirSync(legacyWikiDir);
    const nestedSlugDir = path.join(root, 'atris', 'proj-a', 'wiki');
    fs.mkdirSync(nestedSlugDir, { recursive: true });
    assert.strictEqual(findLocalWikiDir(root, 'proj-a'), nestedSlugDir);

    const rootSlugDir = path.join(root, 'proj-a', 'wiki');
    fs.mkdirSync(rootSlugDir, { recursive: true });
    assert.strictEqual(findLocalWikiDir(root, 'proj-a'), nestedSlugDir);

    fs.rmdirSync(nestedSlugDir);
    assert.strictEqual(findLocalWikiDir(root, 'proj-a'), rootSlugDir);
  } finally {
    cleanupTempRoot(root);
  }
});

test('findLocalWikiDir: handles private mode correctly', () => {
  const root = makeTempRoot();
  try {
    const standardWikiDir = path.join(root, 'atris', 'wiki');
    fs.mkdirSync(standardWikiDir, { recursive: true });

    assert.strictEqual(findLocalWikiDir(root, null, 'private'), null);

    const privateDir = path.join(root, '.atris', 'presidio');
    fs.mkdirSync(privateDir, { recursive: true });
    assert.strictEqual(findLocalWikiDir(root, null, 'private'), privateDir);
  } finally {
    cleanupTempRoot(root);
  }
});

test('findLocalWikiDir: returns null when no candidate directory exists', () => {
  const root = makeTempRoot();
  try {
    assert.strictEqual(findLocalWikiDir(root), null);
    assert.strictEqual(findLocalWikiDir(root, 'nonexistent-slug'), null);
    assert.strictEqual(findLocalWikiDir(root, 'nonexistent-slug', 'private'), null);
  } finally {
    cleanupTempRoot(root);
  }
});
}

// ---- test/campaign-loop--activity-line.test.js ----
{
const { ACTIVITY_LINE } = require('../lib/campaign-loop');

// A live step is "<member> <h:mm>  <work>". The two spaces before the work
// are part of the shape. Every sample below is a fixed string.
function matched(line) {
  const found = ACTIVITY_LINE.exec(line);
  return found ? found[0] : null;
}

test('a normal live step matches the member, the time, and the first character of the work', () => {
  const line = 'researcher 06:47  editing stable.mjs';
  assert.strictEqual(ACTIVITY_LINE.test(line), true);
  assert.strictEqual(matched(line), 'researcher 06:47  e');
  assert.strictEqual(ACTIVITY_LINE.test(line), true);
  assert.strictEqual(matched('  mission 12:30  reading lib/campaign-loop.js'), '  mission 12:30  r');
});

test('boundary lines match only when the member, the hour, and the gap still fit', () => {
  assert.strictEqual(matched('a 9:05  x'), 'a 9:05  x');
  assert.strictEqual(matched('mission-lead 23:59  running: node --test'), 'mission-lead 23:59  r');
  assert.strictEqual(matched('Researcher 00:00  Editing'), 'Researcher 00:00  E');
  assert.strictEqual(matched('9 0:00  z'), '9 0:00  z');
  assert.strictEqual(matched('researcher  06:47   editing'), 'researcher  06:47   e');
  assert.strictEqual(matched('mission 12:00\t\tdoing'), 'mission 12:00\t\td');
  assert.strictEqual(matched('researcher 06:47 editing'), null);
  assert.strictEqual(ACTIVITY_LINE.test('researcher 06:47\tediting'), false);
  assert.strictEqual(matched('researcher 06:47:30  editing'), null);
  assert.strictEqual(matched('my_member 06:47  editing'), 'my_member 06:47  e');
  assert.strictEqual(matched('a.b 06:47  editing'), 'a.b 06:47  e');
  assert.strictEqual(matched('-lead 06:47  editing'), null);
});

test('an empty line, a blank line, or a value that is not text does not count as a live step', () => {
  assert.strictEqual(ACTIVITY_LINE.test(''), false);
  assert.strictEqual(matched(''), null);
  assert.strictEqual(matched('   \t'), null);
  assert.strictEqual(matched('researcher 06:47  '), null);
  assert.strictEqual(ACTIVITY_LINE.test(null), false);
  assert.strictEqual(ACTIVITY_LINE.test(undefined), false);
  assert.throws(() => ACTIVITY_LINE.test(Symbol('step')), TypeError);
});
}

// ---- test/campaign-protect--read-protect.test.js ----
{
const { readProtect } = require('../lib/campaign-protect');

const protectHomes = [];
function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-read-protect-'));
  protectHomes.push(home);
  return home;
}

test.after(() => {
  for (const home of protectHomes) {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function writeProtect(home, campaignId, contents) {
  const file = path.join(home, 'campaigns', campaignId, 'protect.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

test('returns the parsed protect record saved for the campaign', () => {
  const home = tmpHome();
  writeProtect(home, 'cmp_1', JSON.stringify({ paths: ['judge/questions.md', 'spec/idea.md'], base_commit: 'abc123' }, null, 2));

  const saved = readProtect(home, 'cmp_1');
  assert.deepEqual(saved, { paths: ['judge/questions.md', 'spec/idea.md'], base_commit: 'abc123' });
});

test('returns null when the campaign has no protect file', () => {
  const home = tmpHome();
  assert.equal(readProtect(home, 'cmp_missing'), null);
});

test('returns null when the protect file is not valid JSON', () => {
  const home = tmpHome();
  writeProtect(home, 'cmp_bad', '{ this is not json');

  assert.equal(readProtect(home, 'cmp_bad'), null);
});

test('returns null when the home directory itself does not exist', () => {
  const home = path.join(tmpHome(), 'missing-home');
  assert.equal(fs.existsSync(home), false);
  assert.equal(readProtect(home, 'cmp_1'), null);
});

test('does not read a different campaign id in the same home', () => {
  const home = tmpHome();
  writeProtect(home, 'cmp_a', JSON.stringify({ paths: ['a.md'], base_commit: 'aaa' }));

  assert.equal(readProtect(home, 'cmp_b'), null);
  assert.deepEqual(readProtect(home, 'cmp_a'), { paths: ['a.md'], base_commit: 'aaa' });
});
}

// ---- test/task-db--normalize-title.test.js ----
{
const { normalizeTitle } = require('../lib/task-db');

test('a normal title folds to the same dedupe key', () => {
  assert.strictEqual(normalizeTitle('Fix the Login Bug'), 'fix the login bug');
  assert.strictEqual(normalizeTitle('  Ship the CLI  '), 'ship the cli');
  assert.strictEqual(normalizeTitle('Fix the bug!'), normalizeTitle('  FIX   THE BUG  '));
});

test('messy titles keep digits and collapse spacing', () => {
  assert.strictEqual(normalizeTitle('Ping #42:\n\nnow'), 'ping 42 now');
  // Saved task keys are built from this exact form, so a double space left by
  // dropped punctuation stays: changing it would re-import existing tasks as new.
  assert.strictEqual(normalizeTitle('a - b'), 'a  b');
  assert.strictEqual(normalizeTitle('Reopen\tthe  DB!!'), 'reopen the db');
});

test('blank and falsy titles become an empty key', () => {
  assert.strictEqual(normalizeTitle(''), '');
  assert.strictEqual(normalizeTitle('   \n\t  '), '');
  assert.strictEqual(normalizeTitle('!!!'), '');
  assert.strictEqual(normalizeTitle(null), '');
  assert.strictEqual(normalizeTitle(undefined), '');
  assert.strictEqual(normalizeTitle(0), '');
  assert.strictEqual(normalizeTitle(false), '');
});
}

// ---- test/wish-audit--shares-meaningful-words.test.js ----
{
const { sharesMeaningfulWords } = require('../lib/wish-audit');

test('shares a leftover noun and ignores a shared verb', () => {
  assert.strictEqual(
    sharesMeaningfulWords('fix the invoice button', 'update the invoice header'),
    true,
  );
  assert.strictEqual(
    sharesMeaningfulWords('fix the layout', 'fix the spacing'),
    false,
  );
});

test('treats a trailing s and end punctuation as the same word', () => {
  assert.strictEqual(
    sharesMeaningfulWords('polish the Buttons!', 'move the button'),
    true,
  );
  assert.strictEqual(
    sharesMeaningfulWords('invoice-button spacing', 'update the invoice'),
    false,
  );
});

test('returns false when a side has no meaningful words', () => {
  assert.strictEqual(sharesMeaningfulWords('', 'fix the invoice button'), false);
  assert.strictEqual(sharesMeaningfulWords(null, undefined), false);
  assert.strictEqual(sharesMeaningfulWords('please fix the', 'please update it'), false);
});
}

// ---- test/business-target--relative-time.test.js ----
{
const { relativeTime } = require('../lib/business-target');

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-10-02T00:00:00Z');

// ISO string for an instant `deltaMs` away from the fixed NOW.
const at = (deltaMs) => new Date(NOW + deltaMs).toISOString();

test('relativeTime words a future time as "in ..." and a past time as "... ago"', () => {
  assert.strictEqual(relativeTime(at(9 * HOUR), NOW), 'in 9 h');
  assert.strictEqual(relativeTime(at(-6 * HOUR), NOW), '6 h ago');
  assert.strictEqual(relativeTime(at(45 * MIN), NOW), 'in 45 min');
  assert.strictEqual(relativeTime(at(-45 * MIN), NOW), '45 min ago');
  assert.strictEqual(relativeTime(at(10 * DAY), NOW), 'in 10 days');
  assert.strictEqual(relativeTime(at(-10 * DAY), NOW), '10 days ago');
});

test('relativeTime reads the offset in the timestamp, not the machine time zone', () => {
  assert.strictEqual(relativeTime('2026-10-02T09:00:00+00:00', NOW), 'in 9 h');
  assert.strictEqual(relativeTime('2026-10-02T14:30:00+05:30', NOW), 'in 9 h');
  assert.strictEqual(relativeTime('2026-10-01T18:00:00Z', NOW), '6 h ago');
  // A date with no time is read as midnight UTC.
  assert.strictEqual(relativeTime('2026-10-03', NOW), 'in 24 h');
});

test('relativeTime says "just now" inside half a minute and switches to minutes after', () => {
  assert.strictEqual(relativeTime(at(0), NOW), 'just now');
  assert.strictEqual(relativeTime(at(29 * SEC), NOW), 'just now');
  assert.strictEqual(relativeTime(at(-29 * SEC), NOW), 'just now');
  assert.strictEqual(relativeTime(at(30 * SEC), NOW), 'in 1 min');
  assert.strictEqual(relativeTime(at(-31 * SEC), NOW), '1 min ago');
});

test('relativeTime moves from minutes to hours at 90 minutes', () => {
  assert.strictEqual(relativeTime(at(89 * MIN), NOW), 'in 89 min');
  assert.strictEqual(relativeTime(at(90 * MIN), NOW), 'in 2 h');
  assert.strictEqual(relativeTime(at(-89 * MIN), NOW), '89 min ago');
  assert.strictEqual(relativeTime(at(-90 * MIN), NOW), '2 h ago');
});

test('relativeTime moves from hours to days at 48 hours', () => {
  assert.strictEqual(relativeTime(at(48 * HOUR - MIN), NOW), 'in 48 h');
  assert.strictEqual(relativeTime(at(48 * HOUR), NOW), 'in 2 days');
  assert.strictEqual(relativeTime(at(-(48 * HOUR - MIN)), NOW), '48 h ago');
  assert.strictEqual(relativeTime(at(-48 * HOUR), NOW), '2 days ago');
});

test('relativeTime returns an empty string for missing or unreadable input', () => {
  assert.strictEqual(relativeTime(undefined, NOW), '');
  assert.strictEqual(relativeTime(null, NOW), '');
  assert.strictEqual(relativeTime('', NOW), '');
  assert.strictEqual(relativeTime('not a date', NOW), '');
  assert.strictEqual(relativeTime('2026-13-45T99:99:99Z', NOW), '');
  // Unreadable input is rejected before the clock is looked at.
  assert.strictEqual(relativeTime('not a date'), '');
  assert.strictEqual(relativeTime(), '');
});
}

// ---- test/daily-log--compact-log-text.test.js ----
{
const { compactLogText } = require('../lib/daily-log');

test('compactLogText collapses whitespace and preserves strings within length limits', () => {
  const normalText = 'alpha beta gamma';
  assert.strictEqual(compactLogText(normalText), 'alpha beta gamma');

  const messyWhitespace = "  line one \n\n  line  two\t\tline  three  \r\n";
  assert.strictEqual(compactLogText(messyWhitespace), 'line one line two line three');

  const exactlyTen = '1234567890';
  assert.strictEqual(compactLogText(exactlyTen, 10), '1234567890');
});

test('compactLogText truncates exceeding strings and trims before ellipsis', () => {
  const input = 'hello world from atris daily log';
  const truncated = compactLogText(input, 15);
  assert.strictEqual(truncated, 'hello world...');
  assert.strictEqual(truncated.length <= 15, true);

  const defaultTruncated = compactLogText('a'.repeat(250));
  assert.strictEqual(defaultTruncated, `${'a'.repeat(237)}...`);
  assert.strictEqual(defaultTruncated.length, 240);

  const tinyMax = compactLogText('abcdef', 3);
  assert.strictEqual(tinyMax, '...');

  const zeroMax = compactLogText('abcdef', 0);
  assert.strictEqual(zeroMax, '...');
});

test('compactLogText handles empty, falsy, and non-string inputs cleanly', () => {
  assert.strictEqual(compactLogText(''), '');
  assert.strictEqual(compactLogText('   \t\n  '), '');
  assert.strictEqual(compactLogText(null), '');
  assert.strictEqual(compactLogText(undefined), '');
  assert.strictEqual(compactLogText(12345), '12345');
  assert.strictEqual(compactLogText(true), 'true');
});
}

// ---- test/campaign-schedule--save-schedule.test.js ----
{
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-schedule-save-'));

const { saveSchedule } = require('../lib/campaign-schedule');

// Fixed instants. 1705320019250 is 2024-01-15T12:00:19.250Z.
const NOW = 1705320019250;
const MINUTE = 60 * 1000;

test.after(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function scheduleFile(campaignId) {
  return path.join(home, 'campaigns', campaignId, 'schedule.json');
}

function readSaved(campaignId) {
  return fs.readFileSync(scheduleFile(campaignId), 'utf8');
}

test('saveSchedule stores an interval schedule and the file matches it', () => {
  const saved = saveSchedule(home, 'cmp-morning', {
    every: '30m',
    rule: { kind: 'interval', ms: 30 * MINUTE },
    steps: 2,
    by: 'human:ada',
    now: NOW,
  });

  const expected = {
    campaign_id: 'cmp-morning',
    every: '30m',
    rule: { kind: 'interval', ms: 30 * MINUTE },
    steps: 2,
    approved_by: 'human:ada',
    approved_at: '2024-01-15T12:00:19.250Z',
    last_fired_at: null,
    next_at: 1705321800000,
  };

  assert.deepStrictEqual(saved, expected);
  assert.strictEqual(saved.next_at % MINUTE, 0);
  assert.ok(saved.next_at > NOW);
  assert.strictEqual(readSaved('cmp-morning'), `${JSON.stringify(expected, null, 2)}\n`);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(scheduleFile('cmp-morning'))), ['schedule.json']);
});

test('saveSchedule uses four steps when none are given and lands a late interval on the minute', () => {
  const late = 1705320019000;
  const saved = saveSchedule(home, 'cmp-soon', {
    every: '1m',
    rule: { kind: 'interval', ms: MINUTE },
    by: 'human:ada',
    now: late,
  });

  assert.strictEqual(saved.steps, 4);
  assert.strictEqual(saved.approved_at, '2024-01-15T12:00:19.000Z');
  assert.strictEqual(saved.last_fired_at, null);
  assert.strictEqual(saved.next_at, 1705320060000);
  assert.ok(saved.next_at > late);
  assert.ok(saved.next_at < late + MINUTE);
  assert.strictEqual(saved.next_at % MINUTE, 0);
  assert.deepStrictEqual(JSON.parse(readSaved('cmp-soon')), saved);
});

test('saveSchedule writes nothing when the time is empty or the rule is missing', () => {
  assert.throws(() => saveSchedule(home, 'cmp-missing', {
    every: '',
    rule: { kind: 'interval', ms: MINUTE },
    steps: 1,
    by: 'human:ada',
    now: '',
  }), { name: 'RangeError', message: 'Invalid time value' });

  assert.throws(() => saveSchedule(home, 'cmp-missing', {
    every: '30m',
    rule: null,
    by: 'human:ada',
    now: NOW,
  }), { name: 'TypeError', message: "Cannot read properties of null (reading 'kind')" });

  assert.strictEqual(fs.existsSync(scheduleFile('cmp-missing')), false);
});
}

// ---- test/campaign-schedule--mark-fired.test.js ----
{
const { markFired, readSchedule, scheduleFile } = require('../lib/campaign-schedule');

function makeTempHome(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mark-fired-test-'));

  t.after(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });
  return tmp;
}

test('markFired updates last_fired_at, advances next_at, and writes to disk', (t) => {
  const home = makeTempHome(t);
  const campaignId = 'cmp-normal-01';
  const now = 1700000040000; // Whole minute: 28333334 * 60000
  const initialSchedule = {
    campaign_id: campaignId,
    every: '30m',
    rule: { kind: 'interval', ms: 30 * 60 * 1000 },
    steps: 4,
    approved_by: 'human:tester',
    approved_at: '2023-11-14T20:00:00.000Z',
    last_fired_at: null,
    next_at: now,
  };

  const updated = markFired(home, campaignId, initialSchedule, now);

  const expectedNextAt = now + 30 * 60 * 1000;
  const expectedLastFiredAt = new Date(now).toISOString();

  assert.strictEqual(updated.campaign_id, campaignId);
  assert.strictEqual(updated.every, '30m');
  assert.strictEqual(updated.steps, 4);
  assert.strictEqual(updated.approved_by, 'human:tester');
  assert.strictEqual(updated.last_fired_at, expectedLastFiredAt);
  assert.strictEqual(updated.next_at, expectedNextAt);

  const filePath = scheduleFile(home, campaignId);
  assert.strictEqual(fs.existsSync(filePath), true);

  const savedOnDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepStrictEqual(savedOnDisk, updated);

  const reloaded = readSchedule(home, campaignId);
  assert.deepStrictEqual(reloaded, updated);
});

test('markFired handles edge cases: sub-minute alignment, consecutive firing, and null next_at', (t) => {
  const home = makeTempHome(t);
  const campaignId = 'cmp-edge-01';

  // Sub-minute epoch timestamp: interval next_at rounds down to whole minute boundary
  const baseMinute = 1700000045123;
  const intervalMs = 15 * 60 * 1000;
  const schedule1 = {
    campaign_id: campaignId,
    rule: { kind: 'interval', ms: intervalMs },
    steps: 2,
    last_fired_at: null,
    next_at: baseMinute,
  };

  const fired1 = markFired(home, campaignId, schedule1, baseMinute);
  const expectedMinuteAligned = Math.floor((baseMinute + intervalMs) / 60000) * 60000;
  assert.strictEqual(fired1.next_at, expectedMinuteAligned);
  assert.strictEqual(fired1.last_fired_at, new Date(baseMinute).toISOString());

  // Consecutive firing overwrites last_fired_at and advances next_at again
  const laterTime = baseMinute + 900000;
  const fired2 = markFired(home, campaignId, fired1, laterTime);
  assert.strictEqual(fired2.last_fired_at, new Date(laterTime).toISOString());
  assert.strictEqual(fired2.next_at, Math.floor((laterTime + intervalMs) / 60000) * 60000);

  // Clock rule with no matching days produces null next_at
  const scheduleNoDays = {
    campaign_id: 'cmp-edge-nodays',
    rule: { kind: 'clock', days: [], hour: 9, minute: 0 },
    steps: 1,
    last_fired_at: null,
    next_at: 1700000000000,
  };
  const firedNoDays = markFired(home, 'cmp-edge-nodays', scheduleNoDays, baseMinute);
  assert.strictEqual(firedNoDays.next_at, null);
  assert.strictEqual(firedNoDays.last_fired_at, new Date(baseMinute).toISOString());

  const savedNoDays = JSON.parse(fs.readFileSync(scheduleFile(home, 'cmp-edge-nodays'), 'utf8'));
  assert.strictEqual(savedNoDays.next_at, null);
});

test('markFired throws on invalid inputs and unwritable filesystem targets', (t) => {
  const home = makeTempHome(t);
  const now = 1700000000000;

  // Invalid schedules
  assert.throws(() => {
    markFired(home, 'cmp-err', null, now);
  }, TypeError);

  assert.throws(() => {
    markFired(home, 'cmp-err', {}, now);
  }, TypeError);

  assert.throws(() => {
    markFired(home, 'cmp-err', { rule: null }, now);
  }, TypeError);

  // Unwritable directory structure
  const blockedHome = path.join(home, 'blocked');
  fs.mkdirSync(blockedHome, { recursive: true });
  fs.writeFileSync(path.join(blockedHome, 'campaigns'), 'blocking-file');

  assert.throws(() => {
    markFired(blockedHome, 'cmp-err', { rule: { kind: 'interval', ms: 60000 } }, now);
  });
});
}

// ---- test/design-api--credit-line.test.js ----
{
const { creditLine } = require('../lib/design-api');

test('creditLine reports plural credits and the remaining balance', () => {
  const line = creditLine({
    atris: { credits_charged: 5, balance_remaining_usd: 12.5 },
  });
  assert.strictEqual(line, '5 credits charged. $12.50 left.');
});

test('creditLine uses the singular for exactly one credit', () => {
  assert.strictEqual(creditLine({ credits_charged: 1 }), '1 credit charged.');
});

test('creditLine keeps zero as a real number, plural', () => {
  assert.strictEqual(creditLine({ credits_charged: 0 }), '0 credits charged.');
  assert.strictEqual(
    creditLine({ atris: { credits_charged: 0, balance_remaining_usd: 3 } }),
    '0 credits charged. $3.00 left.'
  );
});

test('creditLine falls back to the top-level job price when atris has none', () => {
  assert.strictEqual(creditLine({ credits_charged: 4 }), '4 credits charged.');
  assert.strictEqual(
    creditLine({ credits_charged: 4, atris: { balance_remaining_usd: 0.5 } }),
    '4 credits charged. $0.50 left.'
  );
});

test('creditLine prefers the per-call atris charge over the job price', () => {
  const line = creditLine({
    credits_charged: 10,
    atris: { credits_charged: 2, balance_remaining_usd: 7 },
  });
  assert.strictEqual(line, '2 credits charged. $7.00 left.');
});

test('creditLine accepts numeric strings and rounds the balance to cents', () => {
  const line = creditLine({
    atris: { credits_charged: '3', balance_remaining_usd: '1.234' },
  });
  assert.strictEqual(line, '3 credits charged. $1.23 left.');
});

test('creditLine shows a question mark when the charge is missing', () => {
  assert.strictEqual(creditLine({}), '? charged.');
  assert.strictEqual(creditLine({ atris: {} }), '? charged.');
  assert.strictEqual(
    creditLine({ atris: { balance_remaining_usd: 9 } }),
    '? charged. $9.00 left.'
  );
});

test('creditLine treats unusable charge values as unknown', () => {
  assert.strictEqual(creditLine({ credits_charged: 'abc' }), '? charged.');
  assert.strictEqual(creditLine({ credits_charged: NaN }), '? charged.');
  assert.strictEqual(creditLine({ credits_charged: Infinity }), '? charged.');
  assert.strictEqual(creditLine({ credits_charged: {} }), '? charged.');
});

test('creditLine does not throw on empty or non-object input', () => {
  assert.strictEqual(creditLine(), '? charged.');
  assert.strictEqual(creditLine(undefined), '? charged.');
  assert.strictEqual(creditLine(null), '? charged.');
  assert.strictEqual(creditLine('5 credits'), '? charged.');
  assert.strictEqual(creditLine(42), '? charged.');
});

test('creditLine ignores an atris block that is not an object', () => {
  assert.strictEqual(
    creditLine({ credits_charged: 6, atris: 'oops' }),
    '6 credits charged.'
  );
  assert.strictEqual(
    creditLine({ credits_charged: 6, atris: null }),
    '6 credits charged.'
  );
});
}

// ---- test/engine-registry--roster-job-name-error.test.js ----
{
const { rosterJobNameError, rosterJobKey } = require('../lib/engine-registry');

const NAME_THE_JOB = 'name the job, for example: build, review, search, or "small build"';

test('a name that slugs onto a built-in job points at that job', () => {
  assert.strictEqual(
    rosterJobNameError('builder!'),
    '"builder!" is too close to the built-in build job. type build to change that job, or pick another name'
  );
  assert.strictEqual(
    rosterJobNameError('Reviewer'),
    '"Reviewer" is too close to the built-in review job. type review to change that job, or pick another name'
  );
  assert.match(rosterJobNameError('navigator?'), /built-in search job\. type search to change/);
  assert.match(rosterJobNameError('Validator.'), /built-in review job\. type review to change/);
});

test('the quoted name is trimmed but keeps its original casing and punctuation', () => {
  assert.strictEqual(
    rosterJobNameError('   Executor!!   '),
    '"Executor!!" is too close to the built-in build job. type build to change that job, or pick another name'
  );
});

test('empty, blank, and missing names get the plain "name the job" refusal', () => {
  assert.strictEqual(rosterJobNameError(''), NAME_THE_JOB);
  assert.strictEqual(rosterJobNameError('   '), NAME_THE_JOB);
  assert.strictEqual(rosterJobNameError(), NAME_THE_JOB);
  assert.strictEqual(rosterJobNameError(null), NAME_THE_JOB);
  assert.strictEqual(rosterJobNameError(undefined), NAME_THE_JOB);
});

test('names with no letters or digits slug to nothing and get the plain refusal', () => {
  assert.strictEqual(rosterJobNameError('!!!'), NAME_THE_JOB);
  assert.strictEqual(rosterJobNameError(' - _ / '), NAME_THE_JOB);
});

test('a name that is not close to a built-in job gets the plain refusal, not a near-match', () => {
  const message = rosterJobNameError('small build');
  assert.strictEqual(message, NAME_THE_JOB);
  assert.doesNotMatch(message, /too close/);
});

test('every name the key lookup rejects comes with a non-empty explanation', () => {
  for (const name of ['', '   ', '!!!', 'builder!', 'Reviewer?', 'navigator...', 'validator!']) {
    assert.strictEqual(rosterJobKey(name), '', `expected no key for ${JSON.stringify(name)}`);
    const message = rosterJobNameError(name);
    assert.strictEqual(typeof message, 'string');
    assert.ok(message.length > 0, `expected an error message for ${JSON.stringify(name)}`);
  }
});
}

// ---- test/engine-registry--roster-tool-label.test.js ----
{
// rosterToolLabel turns an engine id into the name a roster line shows a person.
// Two engines have a friendlier spelling ("claude" reads as "claude code",
// "atris-fast" reads as "atris fast"). Every other id is shown as it is, and
// nothing empty is turned into something else. These tests pin that mapping.

// Keep the module off this machine: any state or env reads go to a throwaway HOME.

const { rosterToolLabel } = require('../lib/engine-registry');

test('gives the two engines with friendlier roster names their spaced labels', () => {
  assert.strictEqual(rosterToolLabel('claude'), 'claude code');
  assert.strictEqual(rosterToolLabel('atris-fast'), 'atris fast');
});

test('shows every other engine id unchanged, and passes empty input straight back', () => {
  for (const id of ['codex', 'agy', 'devin', 'grok', 'cursor']) {
    assert.strictEqual(rosterToolLabel(id), id);
  }
  assert.strictEqual(rosterToolLabel(''), '');
  assert.strictEqual(rosterToolLabel(undefined), undefined);
});
}

// ---- test/file-ops--add-inbox-idea.test.js ----
{
const { addInboxIdea } = require('../lib/file-ops');

function makeTempDir() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-add-inbox-idea-'));

  return tmpDir;
}

test('addInboxIdea adds ideas sequentially to an existing inbox', (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const logFile = path.join(tmpDir, '2026-01-01.md');
  const initial = '# Log, 2026-01-01\n\n## Inbox\n\n(Empty - inbox zero achieved)\n\n---\n\n## Notes\n';
  fs.writeFileSync(logFile, initial, 'utf8');

  const id1 = addInboxIdea(logFile, 'first task');
  assert.strictEqual(id1, 1);
  const afterFirst = fs.readFileSync(logFile, 'utf8');
  assert.ok(afterFirst.includes('- **I1:** first task'));
  assert.ok(!afterFirst.includes('(Empty - inbox zero achieved)'));

  const id2 = addInboxIdea(logFile, 'second task');
  assert.strictEqual(id2, 2);
  const afterSecond = fs.readFileSync(logFile, 'utf8');
  assert.ok(afterSecond.includes('- **I2:** second task'));
  assert.ok(afterSecond.includes('- **I1:** first task'));
  assert.ok(afterSecond.indexOf('- **I2:**') < afterSecond.indexOf('- **I1:**'));
});

test('addInboxIdea handles edge cases: missing inbox section, gapped IDs, and CRLF endings', (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Missing inbox section in file
  const noInboxFile = path.join(tmpDir, 'no-inbox.md');
  fs.writeFileSync(noInboxFile, '# Log\n\n## Notes\nJust notes.\n', 'utf8');
  const idMissing = addInboxIdea(noInboxFile, 'created section idea');
  assert.strictEqual(idMissing, 1);
  const noInboxContent = fs.readFileSync(noInboxFile, 'utf8');
  assert.ok(noInboxContent.includes('## Inbox'));
  assert.ok(noInboxContent.includes('- **I1:** created section idea'));

  // 2. Gapped existing IDs (picks max + 1)
  const gappedFile = path.join(tmpDir, 'gapped.md');
  fs.writeFileSync(
    gappedFile,
    '# Log\n\n## Inbox\n\n- **I8:** item eight\n- **I3:** item three\n\n---\n',
    'utf8'
  );
  const idGapped = addInboxIdea(gappedFile, 'item nine');
  assert.strictEqual(idGapped, 9);
  const gappedContent = fs.readFileSync(gappedFile, 'utf8');
  assert.ok(gappedContent.includes('- **I9:** item nine'));
  assert.ok(gappedContent.indexOf('- **I9:**') < gappedContent.indexOf('- **I8:**'));

  // 3. CRLF line endings without duplicating sections
  const crlfFile = path.join(tmpDir, 'crlf.md');
  fs.writeFileSync(
    crlfFile,
    '# Log\r\n\r\n## Inbox\r\n\r\n- **I1:** existing item\r\n\r\n---\r\n',
    'utf8'
  );
  const idCrlf = addInboxIdea(crlfFile, 'second item');
  assert.strictEqual(idCrlf, 2);
  const crlfContent = fs.readFileSync(crlfFile, 'utf8');
  const inboxOccurrences = crlfContent.match(/## Inbox/g) || [];
  assert.strictEqual(inboxOccurrences.length, 1);
  assert.ok(crlfContent.includes('- **I2:** second item'));
});

test('addInboxIdea throws ENOENT when file does not exist', (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const missingFile = path.join(tmpDir, 'nonexistent.md');
  assert.throws(
    () => {
      addInboxIdea(missingFile, 'doomed idea');
    },
    { code: 'ENOENT' }
  );
});
}

// ---- test/gm-season--member-ratings.test.js ----
{
const { memberRatings } = require('../lib/gm-season');

test('memberRatings scores active members and counts finished jobs across multiple plays', () => {
  const outcomes = [
    { member: 'alice', kind: 'landed', at: 1000 },
    { member: 'alice', kind: 'landed', at: 2000 },
    { member: 'alice', kind: 'landed', at: 3000 },
    { member: 'bob', kind: 'landed', at: 1000 },
    { member: 'bob', kind: 'dropped', at: 2000 },
    { member: 'bob', kind: 'sent_back', at: 3000 },
    { member: 'bob', kind: 'abandoned', at: 4000 },
    { member: 'carol', kind: 'landed', at: 1000 },
    { member: 'carol', kind: 'landed', at: 2000 },
  ];

  const ratings = memberRatings(outcomes);

  assert.ok(ratings instanceof Map);
  assert.strictEqual(ratings.size, 3);

  // alice: 3 landed of 3 finished -> the Atris Rating 76, finished 3 (3 in a row is not a 99)
  assert.deepStrictEqual(ratings.get('alice'), { ovr: 76, finished: 3 });

  // bob: 1 landed, 1 dropped, 1 sent_back, 1 abandoned -> 1 of 4 landed rates 52, finished 4
  assert.deepStrictEqual(ratings.get('bob'), { ovr: 52, finished: 4 });

  // carol: 2 landed (< 3 finished threshold) -> rookie ovr null, finished 2
  assert.deepStrictEqual(ratings.get('carol'), { ovr: null, finished: 2 });
});

test('memberRatings handles edge cases: rookie threshold, non-finished plays, and malformed entries', () => {
  const outcomes = [
    // dave: only 'took' plays -> 0 finished, ovr null
    { member: 'dave', kind: 'took', at: 500 },
    { member: 'dave', kind: 'took', at: 600 },

    // eve: exactly 3 finished, all dropped -> 0 of 3 landed rates 42, finished 3
    { member: 'eve', kind: 'dropped', at: 1000 },
    { member: 'eve', kind: 'dropped', at: 2000 },
    { member: 'eve', kind: 'dropped', at: 3000 },

    // frank: exactly 3 finished (1 landed, 2 abandoned) -> 1 of 3 rates 55, finished 3
    { member: 'frank', kind: 'landed', at: 1000 },
    { member: 'frank', kind: 'abandoned', at: 2000 },
    { member: 'frank', kind: 'abandoned', at: 3000 },

    // Malformed and incomplete entries should be skipped cleanly
    null,
    undefined,
    {},
    { kind: 'landed' },
    { member: '', kind: 'landed' },
  ];

  const ratings = memberRatings(outcomes);

  assert.strictEqual(ratings.size, 3);
  assert.deepStrictEqual(ratings.get('dave'), { ovr: null, finished: 0 });
  assert.deepStrictEqual(ratings.get('eve'), { ovr: 42, finished: 3 });
  assert.deepStrictEqual(ratings.get('frank'), { ovr: 55, finished: 3 });
});

test('memberRatings handles empty inputs and missing arguments', () => {
  assert.strictEqual(memberRatings([]).size, 0);
  assert.strictEqual(memberRatings().size, 0);
  assert.strictEqual(memberRatings(null).size, 0);
  assert.strictEqual(memberRatings(undefined).size, 0);
});
}

// ---- test/engine-processes--live-run-engine-text.test.js ----
{
const { liveRunEngineText } = require('../lib/engine-processes');

test('liveRunEngineText formats normal engine and model combinations', () => {
  assert.strictEqual(
    liveRunEngineText({ engine: 'codex', model: 'gpt-5-codex' }),
    'codex · gpt-5-codex'
  );
  assert.strictEqual(
    liveRunEngineText({ engine: 'claude', model: 'claude-sonnet-4-5-20250929' }),
    'claude · sonnet 4.5'
  );
  assert.strictEqual(
    liveRunEngineText({ engine: 'claude', model: 'claude-opus-4' }),
    'claude · opus 4'
  );
  assert.strictEqual(
    liveRunEngineText({ engine: 'grok', model: 'grok-3-build-fast' }),
    'grok · grok 3 fast'
  );
});

test('liveRunEngineText handles edge cases such as missing models and whitespace', () => {
  assert.strictEqual(
    liveRunEngineText({ engine: 'cursor' }),
    'cursor · own default'
  );
  assert.strictEqual(
    liveRunEngineText({ engine: 'devin', model: '' }),
    'devin · own default'
  );
  assert.strictEqual(
    liveRunEngineText({ engine: 'opencode', model: null }),
    'opencode · own default'
  );
  assert.strictEqual(
    liveRunEngineText({ engine: '  claude  ', model: 'claude-opus-5' }),
    'claude · opus 5'
  );
  assert.strictEqual(
    liveRunEngineText({ engine: 'codex', model: '  o3-mini  ' }),
    'codex · o3-mini'
  );
});

test('liveRunEngineText falls back to dash for empty or invalid inputs', () => {
  assert.strictEqual(liveRunEngineText(null), '-');
  assert.strictEqual(liveRunEngineText(undefined), '-');
  assert.strictEqual(liveRunEngineText({}), '-');
  assert.strictEqual(liveRunEngineText({ engine: '' }), '-');
  assert.strictEqual(liveRunEngineText({ engine: '   ' }), '-');
  assert.strictEqual(liveRunEngineText({ model: 'claude-opus-5' }), '-');
  assert.strictEqual(liveRunEngineText(''), '-');
  assert.strictEqual(liveRunEngineText(false), '-');
});
}

// ---- test/workforce-presence--is-finished-receipt.test.js ----
{
const { isFinishedReceipt } = require('../lib/workforce-presence');

test('a completed receipt with a fixed finish time is finished, and a live run is not', () => {
  assert.strictEqual(isFinishedReceipt({
    status: 'completed',
    engine: 'codex',
    started_at: '2026-08-15T23:30:00.000Z',
    finished_at: '2026-08-16T00:10:00.000Z',
    result: { kind: 'dispatch_landed', passed: true },
  }), true);

  assert.strictEqual(isFinishedReceipt({
    status: 'done',
    finished_at: '2026-08-16T00:10:00.000Z',
  }), true);

  assert.strictEqual(isFinishedReceipt({
    status: 'running',
    pid: 101,
    engine: 'codex',
    started_at: '2026-08-16T00:37:28.000Z',
  }), false);

  assert.strictEqual(isFinishedReceipt({
    status: 'working',
    started_at: '2026-08-16T00:37:28.000Z',
  }), false);
});

test('a terminal status finishes a receipt even without a time, and a finish time beats a live status', () => {
  assert.strictEqual(isFinishedReceipt({ status: 'failed' }), true);
  assert.strictEqual(isFinishedReceipt({ status: 'presumed_dead' }), true);
  assert.strictEqual(isFinishedReceipt({ status: 'timed_out' }), true);
  assert.strictEqual(isFinishedReceipt({ status: '  COMPLETED  ' }), true);

  assert.strictEqual(isFinishedReceipt({
    status: 'running',
    finished_at: '2026-08-16T00:10:00.000Z',
  }), true);

  assert.strictEqual(isFinishedReceipt({
    status: 'in_progress',
    finished_at: '',
  }), false);

  assert.strictEqual(isFinishedReceipt({
    status: 'active',
    finished_at: 0,
  }), false);

  assert.strictEqual(isFinishedReceipt({ status: 'still-going' }), false);
});

test('an empty, missing, or unusable receipt is not finished and does not throw', () => {
  assert.strictEqual(isFinishedReceipt(null), false);
  assert.strictEqual(isFinishedReceipt(undefined), false);
  assert.strictEqual(isFinishedReceipt(), false);
  assert.strictEqual(isFinishedReceipt({}), false);
  assert.strictEqual(isFinishedReceipt({ status: '' }), false);
  assert.strictEqual(isFinishedReceipt({ status: '   ', finished_at: '' }), false);
  assert.strictEqual(isFinishedReceipt('completed'), false);
  assert.strictEqual(isFinishedReceipt(0), false);
  assert.doesNotThrow(() => {
    isFinishedReceipt(null);
    isFinishedReceipt(undefined);
    isFinishedReceipt({});
  });
});
}

// ---- test/workforce-presence--receipt-engine.test.js ----
{
const { receiptEngine } = require('../lib/workforce-presence');

test('extracts and normalizes engine from normal receipt fields', () => {
  // Direct engine field
  assert.strictEqual(receiptEngine({ engine: 'codex' }), 'codex');
  assert.strictEqual(receiptEngine({ engine: '  Devin  ' }), 'devin');

  // Fallback to engines array
  assert.strictEqual(receiptEngine({ engines: ['grok'] }), 'grok');

  // Fallback to first engine in results array
  assert.strictEqual(
    receiptEngine({
      results: [
        { task: 'task-1' },
        { task: 'task-2', engine: 'agy' },
      ],
    }),
    'agy'
  );

  // Precedence order: engine > engines[0] > results[].engine
  assert.strictEqual(
    receiptEngine({
      engine: 'codex',
      engines: ['grok'],
      results: [{ engine: 'agy' }],
    }),
    'codex'
  );
  assert.strictEqual(
    receiptEngine({
      engines: ['grok'],
      results: [{ engine: 'agy' }],
    }),
    'grok'
  );
});

test('handles aliases and punctuation edge cases', () => {
  // Alias mappings
  assert.strictEqual(receiptEngine({ engine: 'cursor-agent' }), 'cursor');
  assert.strictEqual(receiptEngine({ engine: 'cursor agent' }), 'cursor');
  assert.strictEqual(receiptEngine({ engine: 'claude-code' }), 'claude');

  // Special character replacement and trimming
  assert.strictEqual(receiptEngine({ engine: 'custom/runner:v1' }), 'custom-runner-v1');
  assert.strictEqual(receiptEngine({ engine: '---gemini---' }), 'gemini');
  assert.strictEqual(receiptEngine({ engine: 'claude_opus-4.5' }), 'claude_opus-4.5');
});

test('returns empty string for missing, empty, or invalid input', () => {
  assert.strictEqual(receiptEngine(), '');
  assert.strictEqual(receiptEngine(null), '');
  assert.strictEqual(receiptEngine(undefined), '');
  assert.strictEqual(receiptEngine({}), '');
  assert.strictEqual(receiptEngine('not an object'), '');
  assert.strictEqual(receiptEngine(123), '');
  assert.strictEqual(receiptEngine({ engine: '' }), '');
  assert.strictEqual(receiptEngine({ engine: '   ' }), '');
  assert.strictEqual(receiptEngine({ engines: [] }), '');
  assert.strictEqual(receiptEngine({ engines: [''] }), '');
  assert.strictEqual(receiptEngine({ results: [] }), '');
  assert.strictEqual(receiptEngine({ results: [{ task: 'test' }] }), '');
});
}

// ---- test/auto-accept-certified--protected-lane-of.test.js ----
{
const { protectedLaneOf } = require('../lib/auto-accept-certified');

test('a denied tag names its lane, ignoring case and plural endings', () => {
  assert.strictEqual(protectedLaneOf({ tag: 'billing' }), 'billing');
  assert.strictEqual(protectedLaneOf({ tag: 'Deploys' }), 'deploy');
  assert.strictEqual(protectedLaneOf({ tag: 'infra-deploy' }), 'deploy');
  assert.strictEqual(protectedLaneOf({ tag: 'endgame' }), null);
});

test('a denied tag wins over a declared lane, and a tagged row skips text sniffing', () => {
  assert.strictEqual(protectedLaneOf({ tag: 'money', title: 'PROTECTED LANE' }), 'money');
  assert.strictEqual(
    protectedLaneOf({ tag: 'endgame', title: 'PROTECTED LANE: auth/session minting' }),
    'declared',
  );
  assert.strictEqual(
    protectedLaneOf({ tag: 'endgame', metadata: { protected_lane_note: 'Human must accept before landing.' } }),
    'declared',
  );
  // The author classified this row, so the Stripe words in the title do not count.
  assert.strictEqual(protectedLaneOf({ tag: 'endgame', title: 'Stripe checkout' }), null);
});

test('an untagged row falls back to lane terms in its title or objective', () => {
  assert.strictEqual(protectedLaneOf({ title: 'Wire Stripe invoices' }), 'billing');
  assert.strictEqual(protectedLaneOf({ title: 'Rotate the API key' }), 'security');
  assert.strictEqual(
    protectedLaneOf({ title: 'Q3 notes', metadata: { objective: 'Send email to every trial user' } }),
    'customer',
  );
  // A whitespace-only tag counts as no tag at all.
  assert.strictEqual(protectedLaneOf({ tag: '   ', title: 'Stripe checkout' }), 'billing');
});

test('ordinary work and empty or non-object input return null', () => {
  assert.strictEqual(protectedLaneOf(null), null);
  assert.strictEqual(protectedLaneOf(undefined), null);
  assert.strictEqual(protectedLaneOf('billing'), null);
  assert.strictEqual(protectedLaneOf(42), null);
  assert.strictEqual(protectedLaneOf({}), null);
  assert.strictEqual(protectedLaneOf({ title: '   ', objective: '   ' }), null);
  assert.strictEqual(protectedLaneOf({ title: 'Fix typo in README', objective: 'Rename a variable', metadata: null }), null);
  // Matching is narrow on purpose: the bare word "security" is not a lane term.
  assert.strictEqual(protectedLaneOf({ title: 'Improve security docs' }), null);
});
}

// ---- test/autoland--heartbeat-status-text.test.js ----
{
const { heartbeatStatusText } = require('../lib/autoland');

function heartbeatWorkspace(t, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-autoland-heartbeat-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ws = path.join(root, name);
  fs.mkdirSync(ws, { recursive: true });
  return { root, ws };
}

test('heartbeatStatusText reports installed and uninstalled states when no ticks exist', (t) => {
  const { ws } = heartbeatWorkspace(t, 'ws-normal');

  const uninstalled = heartbeatStatusText(ws, { installed: false });
  assert.strictEqual(uninstalled, 'not installed - run atris autoland on');

  const installed = heartbeatStatusText(ws, { installed: true });
  assert.strictEqual(installed, 'installed, but no tick has ever run - run atris autoland tick');
});

test('heartbeatStatusText reports unknown status for missing or non-boolean scheduler answers', (t) => {
  const { ws } = heartbeatWorkspace(t, 'ws-edge');

  assert.strictEqual(heartbeatStatusText(ws, {}), 'unknown - run atris autoland on to check and repair');
  assert.strictEqual(heartbeatStatusText(ws, { installed: 'true' }), 'unknown - run atris autoland on to check and repair');
  assert.strictEqual(heartbeatStatusText(ws, { installed: 1 }), 'unknown - run atris autoland on to check and repair');
  assert.strictEqual(heartbeatStatusText(ws, { installed: null }), 'unknown - run atris autoland on to check and repair');
});

test('heartbeatStatusText ignores unrelated files in runs directory and handles non-existent paths', (t) => {
  const { root, ws } = heartbeatWorkspace(t, 'ws-runs');
  const runsDir = path.join(ws, 'atris', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  fs.writeFileSync(path.join(runsDir, 'not-a-tick.json'), '{}');
  fs.writeFileSync(path.join(runsDir, 'autoland-tick-1.txt'), '{}');
  fs.writeFileSync(path.join(runsDir, 'autoland-tick'), '{}');

  const withIgnoredFiles = heartbeatStatusText(ws, { installed: true });
  assert.strictEqual(withIgnoredFiles, 'installed, but no tick has ever run - run atris autoland tick');

  const nonExistent = path.join(root, 'does-not-exist');
  assert.strictEqual(
    heartbeatStatusText(nonExistent, { installed: false }),
    'not installed - run atris autoland on'
  );
  assert.strictEqual(
    heartbeatStatusText(nonExistent, {}),
    'unknown - run atris autoland on to check and repair'
  );
});
}

// ---- test/design-api--billing-of.test.js ----
{
const { billingOf } = require('../lib/design-api');

test('billingOf prefers call billing over the job price and converts numeric strings', () => {
  assert.deepStrictEqual(billingOf({
    credits_charged: 50,
    atris: { credits_charged: '2.5', balance_remaining_usd: '12.75' },
  }), { credits: 2.5, balanceUsd: 12.75 });
});

test('billingOf preserves zero and falls back only for missing or null call credits', () => {
  assert.deepStrictEqual(billingOf({
    credits_charged: 50,
    atris: { credits_charged: 0, balance_remaining_usd: 0 },
  }), { credits: 0, balanceUsd: 0 });
  for (const atris of [{}, { credits_charged: null }]) {
    assert.deepStrictEqual(billingOf({ credits_charged: 3, atris }),
      { credits: 3, balanceUsd: null });
  }
});

test('billingOf returns unknown amounts for empty and non-object responses', () => {
  assert.deepStrictEqual(billingOf(), { credits: null, balanceUsd: null });
  for (const input of [{}, null, undefined, '', 'bad response', 42, false, []]) {
    assert.deepStrictEqual(billingOf(input), { credits: null, balanceUsd: null });
  }
});

test('billingOf rejects non-finite billing amounts without falling back to the job price', () => {
  for (const value of ['invalid', NaN, Infinity, -Infinity]) {
    assert.deepStrictEqual(billingOf({
      credits_charged: 9,
      atris: { credits_charged: value, balance_remaining_usd: value },
    }), { credits: null, balanceUsd: null });
  }
  assert.deepStrictEqual(billingOf({ credits_charged: 4, atris: 'invalid' }),
    { credits: 4, balanceUsd: null });
});
}

// ---- test/engine-registry--engine-health-statuses.test.js ----
{
const { ENGINE_HEALTH_STATUSES, setEngineHealth } = require('../lib/engine-registry');

test('lists the five health statuses in the order the registry reads them', () => {
  assert.deepStrictEqual(
    [...ENGINE_HEALTH_STATUSES],
    ['ready', 'not_installed', 'credit_out', 'error', 'cooling'],
  );
});

test('is frozen, so a caller cannot add, remove, or rewrite a status', () => {
  assert.equal(Object.isFrozen(ENGINE_HEALTH_STATUSES), true);
  assert.throws(() => ENGINE_HEALTH_STATUSES.push('unknown'), TypeError);
  assert.equal(ENGINE_HEALTH_STATUSES.length, 5);
  assert.equal(Reflect.set(ENGINE_HEALTH_STATUSES, 0, 'broken'), false);
  assert.equal(ENGINE_HEALTH_STATUSES[0], 'ready');
});

test('matches only the exact lowercase names, so a loose or empty word is rejected', () => {
  assert.equal(ENGINE_HEALTH_STATUSES.includes('ready'), true);
  assert.equal(ENGINE_HEALTH_STATUSES.includes('cooling'), true);
  assert.equal(ENGINE_HEALTH_STATUSES.includes('READY'), false);
  assert.equal(ENGINE_HEALTH_STATUSES.includes(' ready'), false);
  assert.equal(ENGINE_HEALTH_STATUSES.includes(''), false);
  assert.equal(ENGINE_HEALTH_STATUSES.includes('unknown'), false);
});

test('setEngineHealth rejects a status outside the list and names every valid one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-health-root-'));
  try {
    assert.throws(
      () => setEngineHealth('claude', 'bogus', root),
      (err) => {
        assert.match(err.message, /Unknown health "bogus"/);
        assert.ok(
          err.message.endsWith(`Known health statuses: ${ENGINE_HEALTH_STATUSES.join(', ')}`),
          err.message,
        );
        return true;
      },
    );
    // The check throws before any registry read or write, so nothing lands on disk.
    assert.deepStrictEqual(fs.readdirSync(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/engine-registry--roster-model-label.test.js ----
{
const { rosterModelLabel } = require('../lib/engine-registry');

test('reads a claude model id as family and version', () => {
  assert.strictEqual(rosterModelLabel('claude-opus-5-5'), 'opus 5.5');
  assert.strictEqual(rosterModelLabel('claude-sonnet-5-5'), 'sonnet 5.5');
  assert.strictEqual(rosterModelLabel('claude-haiku-5-5'), 'haiku 5.5');
  assert.strictEqual(rosterModelLabel('claude-fable-5-1'), 'fable 5.1');
  assert.strictEqual(rosterModelLabel('claude-opus-5'), 'opus 5');
});

test('drops the 8-digit release date and keeps the version', () => {
  assert.strictEqual(rosterModelLabel('claude-opus-5-5-20260101'), 'opus 5.5');
  assert.strictEqual(rosterModelLabel('claude-haiku-5-5-20251001'), 'haiku 5.5');
});

test('reads grok ids, with the build-fast variant named fast', () => {
  assert.strictEqual(rosterModelLabel('grok-4.2-build-fast'), 'grok 4.2 fast');
  assert.strictEqual(rosterModelLabel('grok-5'), 'grok 5');
});

test('returns any other model name as written, trimmed', () => {
  assert.strictEqual(rosterModelLabel('gpt-5.6-sol'), 'gpt-5.6-sol');
  assert.strictEqual(rosterModelLabel('  gpt-5.6-sol  '), 'gpt-5.6-sol');
  // A date that is not exactly 8 digits does not match the claude pattern,
  // so the whole id is kept as written.
  assert.strictEqual(rosterModelLabel('claude-opus-5-5-2026'), 'claude-opus-5-5-2026');
});

test('gives an empty label for a missing or blank model', () => {
  assert.strictEqual(rosterModelLabel(''), '');
  assert.strictEqual(rosterModelLabel('   '), '');
  assert.strictEqual(rosterModelLabel(null), '');
  assert.strictEqual(rosterModelLabel(undefined), '');
});
}

// ---- test/hire--render-hires.test.js ----
{
const { renderHires } = require('../commands/hire');
const NOW = Date.parse('2026-01-15T12:00:00Z');

test('renders hires in order with spending, relative times, and both scoreboard windows', () => {
  const output = renderHires({ hires: [
    {
      name: 'Maya', status: 'active',
      emails_last_24h: { sent: 8, received: 3 },
      allowance: { monthly_usd: 50, spent_this_month_usd: 1.25 },
      last_run_at: '2026-01-15T10:00:00Z',
      last_result: '  Found\n three leads.  ',
      scoreboard: {
        last_24h: { sent: 8, replies: 1, reply_rate: 0.125, bounces: 0, spend_cents: 125 },
        last_7d: { sent: 20, replies: 4, reply_rate: 0.2, bounces: 2, spend_cents: 300 },
        last_action_at: '2026-01-15T11:30:00Z', capped: true,
      },
    },
    {
      name: 'Ada', emails_last_24h: { sent: 0, received: 0 },
      allowance: { monthly_usd: 10 }, next_run_at: '2026-01-15T15:00:00Z',
    },
  ] }, NOW);

  assert.strictEqual(output, [
    'Maya: sent 8, got 3 emails today · spent $1.25 of $50 · last ran 2 h ago: Found three leads.',
    '  last 24h: sent 8, 1 reply (13%), 0 bounced, spent $1.25 · last 7 days: sent 20, 4 replies (20%), 2 bounced, spent $3 · last action 30 min ago · counts cover only the newest mail',
    'Ada: sent 0, got 0 emails today · $10 a month · first run in 3 h',
  ].join('\n'));
});

test('renders sparse and paused hires without blank scoreboard lines', () => {
  assert.strictEqual(renderHires({ hires: [
    { name: 'Maya', status: 'needs_inbox', schedule: { enabled: false }, scoreboard: {} },
    { name: 'Ada', scoreboard: { last_24h: { sent: 0, reply_rate: '' }, last_7d: {} } },
    { name: 'Sam' },
  ] }, NOW), [
    'Maya: paused, no inbox yet · no inbox · asleep, has not run',
    'Ada: no inbox · has not run yet',
    '  last 24h: sent 0, 0 replies, 0 bounced',
    'Sam: no inbox · has not run yet',
  ].join('\n'));
});

test('returns the getting-started message for missing, empty, or non-array hires', () => {
  const expected = 'No hires yet. Start one: atris hire "Maya" --job "grow the newsletter"';
  for (const data of [undefined, {}, { hires: [] }, { hires: null }, { hires: {} }, { hires: 'Maya' }]) {
    assert.strictEqual(renderHires(data, NOW), expected);
  }
});
}

// ---- test/mail--render-messages.test.js ----
{
const { renderMessages } = require('../commands/mail');
const inbox = { email_address: 'agent@example.test' };

test('renders incoming and outgoing messages in supplied order with fixed timestamps', () => {
  assert.strictEqual(renderMessages(inbox, [
    {
      created_at: '2024-03-04T05:06:59Z', direction: 'inbound',
      from_address: 'sender@example.test', subject: '  Hello\n world ',
      body_text: ' First\tline\nsecond line ',
    },
    {
      created_at: '2024-03-03T23:45:00-08:00', direction: 'outbound',
      to_addresses: ['one@example.test', 'two@example.test'],
      subject: 'Reply', body_text: 'Thanks!',
    },
  ]), [
    '2024-03-04 05:06  got   from sender@example.test',
    '  Hello world',
    '  First line second line',
    '2024-03-03 23:45  sent  to one@example.test, two@example.test',
    '  Reply',
    '  Thanks!',
  ].join('\n'));
});

test('uses fallbacks for absent fields and omits blank bodies', () => {
  assert.strictEqual(renderMessages(inbox, [{}, { body_text: ' \n\t ' }]),
    '  got   from ?\n  (no subject)\n  got   from ?\n  (no subject)');
});

test('accepts JSON, plain, malformed JSON, and absent outbound recipients', () => {
  for (const [to_addresses, expected] of [
    ['["one@example.test","two@example.test"]', 'one@example.test, two@example.test'],
    ['one@example.test', 'one@example.test'],
    ['[broken', '[broken'],
    [undefined, ''],
  ]) {
    assert.strictEqual(renderMessages(inbox, [{ direction: 'outbound', to_addresses }]),
      `  sent  to ${expected}\n  (no subject)`);
  }
});

test('clips overlong subjects and bodies but preserves exact-width text', () => {
  for (const extra of [0, 1]) {
    assert.strictEqual(renderMessages(inbox, [{
      subject: 's'.repeat(100 + extra), body_text: 'b'.repeat(160 + extra),
    }]), [
      '  got   from ?',
      `  ${extra ? 's'.repeat(99) + '…' : 's'.repeat(100)}`,
      `  ${extra ? 'b'.repeat(159) + '…' : 'b'.repeat(160)}`,
    ].join('\n'));
  }
});

test('renders an empty inbox with explicit or omitted rows', () => {
  const expected = 'No mail in agent@example.test yet.';
  assert.strictEqual(renderMessages(inbox, []), expected);
  assert.strictEqual(renderMessages(inbox), expected);
});
}

// ---- test/mission--is-yes-lock-word.test.js ----
{
const { isYesLockWord } = require('../commands/mission');

test('identifies standard --yes-lock flags and filters argument lists', () => {
  assert.strictEqual(typeof isYesLockWord, 'function');

  // Exact flag match
  assert.strictEqual(isYesLockWord('--yes-lock'), true);

  // Key-value flag forms
  assert.strictEqual(isYesLockWord('--yes-lock='), true);
  assert.strictEqual(isYesLockWord('--yes-lock=inline-json'), true);
  assert.strictEqual(
    isYesLockWord('--yes-lock=[{"step":1,"text":"deploy","categories":["deploy"]}]'),
    true
  );

  // Other unrelated command-line arguments and flags return false
  assert.strictEqual(isYesLockWord('mission'), false);
  assert.strictEqual(isYesLockWord('start'), false);
  assert.strictEqual(isYesLockWord('--verify'), false);
  assert.strictEqual(isYesLockWord('--always-on'), false);

  // Filtering an argument array as used in commands/mission.js and commands/member.js
  const sampleArgs = [
    'mission',
    'start',
    'deploy application',
    '--owner',
    'mission-lead',
    '--yes-lock',
    '--verify',
    'npm test',
  ];
  const matched = sampleArgs.filter(isYesLockWord);
  assert.deepStrictEqual(matched, ['--yes-lock']);
});

test('handles edge cases including whitespace and prefix lookalikes', () => {
  // Trimming leading and trailing whitespace
  assert.strictEqual(isYesLockWord('  --yes-lock  '), true);
  assert.strictEqual(isYesLockWord('\t--yes-lock=value\n'), true);

  // Prefix lookalikes that do not have an equals sign
  assert.strictEqual(isYesLockWord('--yes-lock-parent'), false);
  assert.strictEqual(isYesLockWord('--yes-lock-parent=abc'), false);
  assert.strictEqual(isYesLockWord('--yes-locks'), false);
  assert.strictEqual(isYesLockWord('--yes-locking'), false);
  assert.strictEqual(isYesLockWord('--yes'), false);

  // Words containing --yes-lock elsewhere but not starting with it
  assert.strictEqual(isYesLockWord('prefix--yes-lock'), false);
  assert.strictEqual(isYesLockWord('--no--yes-lock'), false);
  assert.strictEqual(isYesLockWord('arg=--yes-lock'), false);
});

test('returns false for empty, falsy, and non-string inputs without throwing', () => {
  // Empty or whitespace-only strings
  assert.strictEqual(isYesLockWord(''), false);
  assert.strictEqual(isYesLockWord('   '), false);
  assert.strictEqual(isYesLockWord('\t\n'), false);

  // Null, undefined, and boolean values
  assert.strictEqual(isYesLockWord(null), false);
  assert.strictEqual(isYesLockWord(undefined), false);
  assert.strictEqual(isYesLockWord(false), false);
  assert.strictEqual(isYesLockWord(true), false);

  // Numbers and objects
  assert.strictEqual(isYesLockWord(0), false);
  assert.strictEqual(isYesLockWord(123), false);
  assert.strictEqual(isYesLockWord(NaN), false);
  assert.strictEqual(isYesLockWord({}), false);
  assert.strictEqual(isYesLockWord([]), false);
});
}

// ---- test/roster-prep--with-prep-brief.test.js ----
{
const { withPrepBrief } = require('../lib/roster-prep');

test('appends prep pass brief and instructions to a worker prompt', () => {
  assert.strictEqual(typeof withPrepBrief, 'function');

  const basePrompt = 'Fix the bug in parser.js.\nEnsure tests pass.';
  const prep = {
    ok: true,
    job: 'search',
    engine: 'claude',
    brief: '- lib/parser.js:42 handle null token\n- test/parser.test.js:15 add regression test',
  };

  const result = withPrepBrief(basePrompt, prep);
  const expected = [
    'Fix the bug in parser.js.\nEnsure tests pass.',
    '',
    '## brief from the prep pass (search, claude)',
    'Work from this brief. Open other files only if the brief is missing something, and say in your final report what was missing.',
    '',
    '- lib/parser.js:42 handle null token\n- test/parser.test.js:15 add regression test',
  ].join('\n');

  assert.strictEqual(result, expected);
});

test('handles edge cases including prompt idempotency and falsy prompts', () => {
  const prep = {
    ok: true,
    job: 'scout',
    engine: 'haiku',
    brief: 'relevant facts',
  };

  // Idempotency: does not re-add the brief block if already present in prompt
  const alreadyPrepped = [
    'Original task prompt',
    '',
    '## brief from the prep pass (search, claude)',
    'Work from this brief...',
  ].join('\n');
  assert.strictEqual(withPrepBrief(alreadyPrepped, prep), alreadyPrepped);

  // Falsy / empty base prompt converts to string and appends brief
  const emptyResult = withPrepBrief('', prep);
  const expectedEmpty = [
    '',
    '',
    '## brief from the prep pass (scout, haiku)',
    'Work from this brief. Open other files only if the brief is missing something, and say in your final report what was missing.',
    '',
    'relevant facts',
  ].join('\n');
  assert.strictEqual(emptyResult, expectedEmpty);

  const nullPromptResult = withPrepBrief(null, prep);
  assert.strictEqual(nullPromptResult, expectedEmpty);

  const undefinedPromptResult = withPrepBrief(undefined, prep);
  assert.strictEqual(undefinedPromptResult, expectedEmpty);
});

test('returns unmodified prompt when prep is missing, failed, or empty', () => {
  const prompt = 'Implement user profile view';

  // Null or undefined prep
  assert.strictEqual(withPrepBrief(prompt, null), prompt);
  assert.strictEqual(withPrepBrief(prompt, undefined), prompt);

  // Failed prep (ok: false)
  assert.strictEqual(withPrepBrief(prompt, { ok: false, reason: 'timeout', brief: 'partial' }), prompt);
  assert.strictEqual(withPrepBrief(prompt, { ok: false, job: 'search', engine: 'codex' }), prompt);

  // Prep without brief or with empty/falsy brief
  assert.strictEqual(withPrepBrief(prompt, { ok: true, job: 'search', engine: 'codex', brief: '' }), prompt);
  assert.strictEqual(withPrepBrief(prompt, { ok: true, job: 'search', engine: 'codex', brief: null }), prompt);
  assert.strictEqual(withPrepBrief(prompt, { ok: true, job: 'search', engine: 'codex' }), prompt);
});
}

// ---- test/site-deploy--batch-size.test.js ----
{
const { BATCH_SIZE, MAX_FILES, run } = require('../commands/site-deploy');

function isolate(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-batch-size-home-'));
  const site = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-batch-size-site-'));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(site, { recursive: true, force: true });
  });
  return { home, site };
}

function fakeApi(calls) {
  return async (url, options) => {
    calls.push({ url, options });
    const status = options.method === 'PUT' ? 200 : 201;
    return { status, body: Buffer.from('{}') };
  };
}

test('BATCH_SIZE is 50, a positive whole number that fits inside the file cap', () => {
  assert.strictEqual(BATCH_SIZE, 50);
  assert.ok(Number.isInteger(BATCH_SIZE));
  assert.ok(BATCH_SIZE > 0);
  assert.ok(BATCH_SIZE <= MAX_FILES, `one batch (${BATCH_SIZE}) must fit under MAX_FILES (${MAX_FILES})`);
});

test('run sends no upload requests when the folder has no publishable files', async (t) => {
  const { home, site } = isolate(t);
  fs.writeFileSync(path.join(site, 'logo.exe'), 'not a web asset');
  const calls = [];

  const code = await run([site, '--name', 'batch-empty', '--yes'], {
    fs,
    homedir: () => home,
    httpRequest: fakeApi(calls),
    loadCredentials: () => ({ token: 'test-token' }),
    log: () => {},
    error: () => {},
  });

  assert.strictEqual(code, 0);
  assert.deepStrictEqual(calls.map((call) => call.options.method), ['POST']);
});

test('run splits pages into BATCH_SIZE chunks and keeps a short final chunk', async (t) => {
  const { home, site } = isolate(t);
  const fileCount = BATCH_SIZE + 1;
  for (let i = 0; i < fileCount; i += 1) {
    fs.writeFileSync(path.join(site, `page-${String(i).padStart(2, '0')}.txt`), 'x');
  }
  const calls = [];

  const code = await run([site, '--name', 'batch-split', '--yes'], {
    fs,
    homedir: () => home,
    httpRequest: fakeApi(calls),
    loadCredentials: () => ({ token: 'test-token' }),
    log: () => {},
    error: () => {},
  });

  assert.strictEqual(code, 0);
  const puts = calls.filter((call) => call.options.method === 'PUT');
  const chunkSizes = puts.map((call) => JSON.parse(call.options.body).length);
  assert.deepStrictEqual(chunkSizes, [BATCH_SIZE, 1]);

  const uploadedPaths = puts.flatMap((call) => JSON.parse(call.options.body).map((page) => page.path));
  assert.strictEqual(uploadedPaths.length, fileCount);
  assert.strictEqual(uploadedPaths[0], 'page-00.txt');
  assert.strictEqual(uploadedPaths[fileCount - 1], `page-${String(fileCount - 1).padStart(2, '0')}.txt`);
});
}

// ---- test/brain--read-text.test.js ----
{
const { readText } = require('../commands/brain');

function readTextFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-brain-read-text-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('readText returns the exact text of a normal file', (t) => {
  const root = readTextFixture(t);
  const file = path.join(root, 'note.txt');
  const body = 'first line\nsecond line\ncafé\n';
  fs.writeFileSync(file, body, 'utf8');
  assert.strictEqual(readText(file), body);
});

test('readText returns an empty string for an empty file', (t) => {
  const root = readTextFixture(t);
  const file = path.join(root, 'empty.txt');
  fs.writeFileSync(file, '', 'utf8');
  assert.strictEqual(readText(file), '');
});

test('readText returns an empty string when the path cannot be read', (t) => {
  const root = readTextFixture(t);
  assert.strictEqual(readText(path.join(root, 'missing.txt')), '');
  const dir = path.join(root, 'folder');
  fs.mkdirSync(dir);
  assert.strictEqual(readText(dir), '');
});
}

// ---- test/scoreboard--to-json.test.js ----
{
const { toJson } = require('../commands/scoreboard');

const DATE = '2024-06-15';

test('toJson copies a normal score and repo counts under a fixed date', () => {
  const best = { date: '2024-06-12', count: 41 };
  const commits = { total: 3, you: 1, members: 2 };
  const out = toJson({ today: 37, best, streak: 3, extra: 'dropped' }, commits, DATE);
  assert.deepStrictEqual(out, {
    date: DATE,
    today: 37,
    best: { date: '2024-06-12', count: 41 },
    streak: 3,
    repo: { total: 3, you: 1, members: 2 },
  });
  assert.strictEqual(out.best, best);
  assert.strictEqual(out.repo, commits);
  assert.strictEqual(out.extra, undefined);
});

test('toJson keeps a quiet board when there is no best day and no git repo', () => {
  assert.deepStrictEqual(toJson({ today: 0, best: null, streak: 0 }, null, DATE), {
    date: DATE,
    today: 0,
    best: null,
    streak: 0,
    repo: null,
  });
  assert.deepStrictEqual(
    toJson({ today: 1, best: { date: '2024-01-02', count: 1 }, streak: 1 }, { total: 0, you: 0, members: 0 }, DATE),
    {
      date: DATE,
      today: 1,
      best: { date: '2024-01-02', count: 1 },
      streak: 1,
      repo: { total: 0, you: 0, members: 0 },
    },
  );
});

test('toJson throws when the score is missing and leaves blanks when the score is empty', () => {
  assert.throws(() => toJson(null, null, DATE), TypeError);
  assert.throws(() => toJson(undefined, { total: 0, you: 0, members: 0 }, DATE), TypeError);
  assert.deepStrictEqual(toJson({}, null, DATE), {
    date: DATE,
    today: undefined,
    best: undefined,
    streak: undefined,
    repo: null,
  });
});
}

// ---- test/task--kept-count.test.js ----
{
const { keptCount } = require('../commands/task');

test('counts put_away and reaped items together', () => {
  const result = {
    put_away: [{ id: 'a' }, { id: 'b' }],
    reaped: [{ id: 'c' }],
  };
  assert.strictEqual(keptCount(result), 3);
});

test('missing list keys count as zero', () => {
  assert.strictEqual(keptCount({ put_away: [{ id: 'a' }] }), 1);
  assert.strictEqual(keptCount({ reaped: [{ id: 'a' }, { id: 'b' }] }), 2);
  assert.strictEqual(keptCount({}), 0);
});

test('null, undefined, and empty lists all return zero', () => {
  assert.strictEqual(keptCount(null), 0);
  assert.strictEqual(keptCount(undefined), 0);
  assert.strictEqual(keptCount({ put_away: [], reaped: [] }), 0);
});
}

// ---- test/member-task-pick--task-check.test.js ----
{
const { taskCheck } = require('../lib/member-task-pick');

test('taskCheck trims an allowed verification command without changing the task', () => {
  const task = { metadata: { verify: ' \n node --test test/example.test.js\t ' } };
  assert.deepStrictEqual(taskCheck(task), {
    command: 'node --test test/example.test.js',
    runnable: true,
  });
  assert.strictEqual(task.metadata.verify, ' \n node --test test/example.test.js\t ');
});

test('taskCheck allows a chain only when every command is allowed', () => {
  const allowed = 'node --test test/first.test.js && node --test test/second.test.js';
  assert.deepStrictEqual(taskCheck({ metadata: { verify: allowed } }), {
    command: allowed,
    runnable: true,
  });
  const rejected = 'node --test test/first.test.js && ask a person to review';
  assert.deepStrictEqual(taskCheck({ metadata: { verify: rejected } }), {
    command: rejected,
    runnable: false,
  });
});

test('taskCheck preserves rejected prose and shell syntax as non-runnable checks', () => {
  for (const command of [
    'review the result manually',
    'node --test test/example.test.js | cat',
    'node --test test/example.test.js &&',
  ]) {
    assert.deepStrictEqual(taskCheck({ metadata: { verify: `  ${command}  ` } }), {
      command,
      runnable: false,
    });
  }
});

test('taskCheck treats missing, blank, and non-string checks as optional', () => {
  for (const task of [
    undefined, null, {}, { metadata: null }, { metadata: {} },
    ...['', ' \n\t ', null, false, 42, [], {}].map((verify) => ({ metadata: { verify } })),
    { verify: 'review manually', metadata: { body: 'node --test' } },
  ]) {
    assert.deepStrictEqual(taskCheck(task), { command: '', runnable: true });
  }
});
}

// ---- test/member-task-pick--held-for-person.test.js ----
{
const { heldForPerson } = require('../lib/member-task-pick');

test('heldForPerson normal inputs: distinguishes unheld tasks, decision holds, and protected lanes', () => {
  const normalTask = { title: 'Fix CSS styling issue', tag: 'frontend' };
  assert.strictEqual(heldForPerson(normalTask), '');

  const needsHumanTask = { title: 'Select database engine', tag: 'needs-human' };
  assert.strictEqual(heldForPerson(needsHumanTask), 'needs_human');

  const decisionTask = { title: 'Pricing model change', tag: 'decision' };
  assert.strictEqual(heldForPerson(decisionTask), 'needs_human');

  const billingTask = { title: 'Update invoice template', tag: 'billing' };
  assert.strictEqual(heldForPerson(billingTask), 'protected_lane');

  const securityTask = { title: 'Rotate access keys', tag: 'security' };
  assert.strictEqual(heldForPerson(securityTask), 'protected_lane');

  const declaredProtectedTask = {
    title: 'Migrate user tables',
    metadata: { description: 'human review required' },
  };
  assert.strictEqual(heldForPerson(declaredProtectedTask), 'protected_lane');

  const sniffedLaneTask = { title: 'Deploy to prod safely' };
  assert.strictEqual(heldForPerson(sniffedLaneTask), 'protected_lane');
});

test('heldForPerson edge cases: handles tags in metadata, titles, case insensitivity, and untagged tasks', () => {
  const untaggedOrdinaryTask = { title: 'Update internal documentation' };
  assert.strictEqual(heldForPerson(untaggedOrdinaryTask), '');

  const titleHashtagTask = { title: 'Evaluate architecture options #needs-human' };
  assert.strictEqual(heldForPerson(titleHashtagTask), 'needs_human');

  const metaTagsArrayTask = {
    title: 'Vendor selection',
    metadata: { tags: ['decision'] },
  };
  assert.strictEqual(heldForPerson(metaTagsArrayTask), 'needs_human');

  const metaProtectedTagTask = {
    title: 'Stripe webhook listener',
    metadata: { tag: 'payments' },
  };
  assert.strictEqual(heldForPerson(metaProtectedTagTask), 'protected_lane');

  const uppercaseTagTask = { title: 'Apply database migration', tag: 'DEPLOY' };
  assert.strictEqual(heldForPerson(uppercaseTagTask), 'protected_lane');
});

test('heldForPerson empty and error cases: returns empty string for empty objects and throws on invalid inputs', () => {
  assert.strictEqual(heldForPerson({}), '');
  assert.strictEqual(heldForPerson({ title: '' }), '');
  assert.strictEqual(heldForPerson({ title: '   ', metadata: {} }), '');

  assert.throws(() => heldForPerson(null), { name: 'TypeError' });
  assert.throws(() => heldForPerson(undefined), { name: 'TypeError' });
});

test('work a person explicitly names human-only is held, even when assigned to the member', () => {
  const { skipReason } = require('../lib/member-task-pick');
  const plan = { assigned_to: 'builder', verify: 'node --test test/x.test.js' };
  const named = [
    { status: 'open', title: 'Sign the vendor contract', tag: 'human-only', metadata: { ...plan } },
    { status: 'open', title: 'Sign the vendor contract', tags: ['Human_Only'], metadata: { ...plan } },
    { status: 'open', title: 'Sign the vendor contract', metadata: { ...plan, tags: ['humanonly'] } },
    { status: 'open', title: 'Sign the vendor contract #human-only', metadata: { ...plan } },
    { status: 'claimed', claimed_by: 'builder', title: 'Sign the vendor contract', tag: 'human-only', metadata: { ...plan } },
  ];
  for (const task of named) {
    assert.strictEqual(heldForPerson(task), 'needs_human', JSON.stringify(task));
    assert.strictEqual(
      skipReason(task, 'build', { member: 'builder', recoverClaimed: true }),
      'needs_human',
      JSON.stringify(task),
    );
  }
  for (const tag of ['human', 'human-review', 'only']) {
    assert.strictEqual(heldForPerson({ title: 'Sign the vendor contract', tag }), '', tag);
  }
});
}

// ---- test/close--scan-state.test.js ----
{
const { scanState } = require('../commands/close');

const now = '2025-04-20T12:00:00.000Z';

function scanStateFixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'close-scan-state-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  function write(relative, value) {
    const file = path.join(cwd, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  }
  return {
    cwd,
    scan: () => scanState(cwd, { now }),
    tasks: (tasks) => write('.atris/state/tasks.projection.json', JSON.stringify({ tasks })),
    write,
  };
}

test('scanState opens a stale review reminder once and closes it when accepted', (t) => {
  const f = scanStateFixture(t);
  const task = {
    id: 'review-one', display_id: 'R1', status: 'review',
    review: { approval_status: 'pending' }, updated_at: '2025-04-14T12:00:00.000Z',
  };
  f.tasks([task]);
  const first = f.scan();
  assert.strictEqual(first.opened.length, 1);
  const opened = first.opened[0];
  assert.deepStrictEqual({
    what: opened.what, source: opened.source, lane: opened.lane,
    ttl_days: opened.ttl_days, opened_at: opened.opened_at,
  }, {
    what: 'task R1 has waited in review too long, accept it or send it back',
    source: 'task:review-one', lane: 'code', ttl_days: 3, opened_at: now,
  });
  assert.deepStrictEqual(first.auto_closed, []);
  assert.deepStrictEqual(f.scan(), { opened: [], auto_closed: [], skipped: { missions: 0 } });
  f.tasks([{ ...task, status: 'done' }]);
  const resolved = f.scan();
  assert.deepStrictEqual(resolved.opened, []);
  assert.strictEqual(resolved.auto_closed.length, 1);
  assert.strictEqual(resolved.auto_closed[0].flag.source, 'task:review-one');
  assert.deepStrictEqual(resolved.auto_closed[0].event, {
    kind: 'closed', at: now, id: opened.id, proof: 'resolved in source store',
  });
  const ledger = fs.readFileSync(path.join(f.cwd, '.atris/state/closure.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.deepStrictEqual(ledger, [opened, resolved.auto_closed[0].event]);
});

test('scanState requires more than five days and ignores invalid review dates', (t) => {
  const f = scanStateFixture(t);
  f.tasks([
    { id: 'boundary', status: 'review', review: {}, updated_at: '2025-04-15T12:00:00.000Z' },
    { id: 'invalid', status: 'review', review: {}, updated_at: 'not-a-date' },
    { id: 'older', status: 'review', review: {}, updated_at: '2025-04-15T11:59:59.999Z' },
  ]);
  assert.deepStrictEqual(f.scan().opened.map((event) => event.source), ['task:older']);
});

test('scanState returns empty results without creating a ledger for empty state', (t) => {
  const f = scanStateFixture(t);
  assert.deepStrictEqual(f.scan(), { opened: [], auto_closed: [], skipped: { missions: 0 } });
  assert.strictEqual(fs.existsSync(path.join(f.cwd, '.atris/state/closure.jsonl')), false);
});

test('scanState rejects malformed closure ledger JSON without changing it', (t) => {
  const f = scanStateFixture(t);
  const content = '{broken json}\n';
  f.write('.atris/state/closure.jsonl', content);
  assert.throws(() => f.scan(), /invalid closure ledger json on line 1/);
  assert.strictEqual(fs.readFileSync(path.join(f.cwd, '.atris/state/closure.jsonl'), 'utf8'), content);
});
}

// ---- test/mission--release-mission-lock.test.js ----
{
const { releaseMissionLock } = require('../commands/mission');

function makeMissionLockDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-release-mission-lock-'));
}

test('a held lock is closed and its file is removed', () => {
  const dir = makeMissionLockDir();
  const lockFile = path.join(dir, 'mission-fixed.lock');
  const fd = fs.openSync(lockFile, 'wx');
  fs.writeSync(fd, '{"pid":4242,"mission_id":"mission-fixed"}');
  try {
    const lock = { ok: true, fd, lockFile, missionId: 'mission-fixed' };
    const result = releaseMissionLock(lock);
    assert.strictEqual(result, undefined);
    assert.strictEqual(lock.ok, true);
    assert.strictEqual(lock.fd, fd);
    assert.strictEqual(fs.existsSync(lockFile), false);
    assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed by release */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock with no descriptor still removes only its own file', () => {
  const dir = makeMissionLockDir();
  try {
    const lockFile = path.join(dir, 'mission-edge.lock');
    const neighbor = path.join(dir, 'keep.txt');
    fs.writeFileSync(lockFile, 'held');
    fs.writeFileSync(neighbor, 'stay');

    const result = releaseMissionLock({ ok: true, fd: null, lockFile });
    assert.strictEqual(result, undefined);
    assert.strictEqual(fs.existsSync(lockFile), false);
    assert.strictEqual(fs.readFileSync(neighbor, 'utf8'), 'stay');

    const again = releaseMissionLock({ ok: true, fd: null, lockFile });
    assert.strictEqual(again, undefined);
    assert.strictEqual(fs.readFileSync(neighbor, 'utf8'), 'stay');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an empty or busy lock stays put, and a bad path does not throw', () => {
  const dir = makeMissionLockDir();
  const lockFile = path.join(dir, 'mission-busy.lock');
  const fd = fs.openSync(lockFile, 'wx');
  fs.writeSync(fd, 'busy');
  try {
    assert.strictEqual(releaseMissionLock(null), undefined);
    assert.strictEqual(releaseMissionLock(undefined), undefined);
    assert.strictEqual(releaseMissionLock({}), undefined);
    assert.strictEqual(releaseMissionLock({ ok: false, fd, lockFile }), undefined);
    assert.strictEqual(releaseMissionLock({ ok: '', fd, lockFile }), undefined);
    assert.strictEqual(fs.readFileSync(lockFile, 'utf8'), 'busy');
    assert.strictEqual(fs.fstatSync(fd).isFile(), true);

    const notAFile = path.join(dir, 'not-a-file');
    fs.mkdirSync(notAFile);
    const releaseFd = fs.openSync(lockFile, 'r');
    const result = releaseMissionLock({ ok: true, fd: releaseFd, lockFile: notAFile });
    assert.strictEqual(result, undefined);
    assert.strictEqual(fs.statSync(notAFile).isDirectory(), true);
    assert.strictEqual(fs.readFileSync(lockFile, 'utf8'), 'busy');
    assert.throws(() => fs.fstatSync(releaseFd), { code: 'EBADF' });
  } finally {
    try { fs.closeSync(fd); } catch { /* left open on purpose until cleanup */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
}

// ---- test/first-minute--order-built.test.js ----
{
const { orderBuilt } = require('../lib/first-minute');

test('keeps the order when no file is an index page', () => {
  const files = ['js/app.js', 'css/site.css', 'notes.txt'];
  const before = [...files];
  const out = orderBuilt(files);

  assert.deepStrictEqual(out, ['js/app.js', 'css/site.css', 'notes.txt']);
  assert.notStrictEqual(out, files, 'returns a new array');
  assert.deepStrictEqual(files, before, 'does not change the input');
});

test('moves the root index page to the front and keeps the rest in order', () => {
  const files = ['js/app.js', 'index.html', 'css/site.css'];

  assert.deepStrictEqual(orderBuilt(files), [
    'index.html',
    'js/app.js',
    'css/site.css',
  ]);
});

test('picks the shallowest index page when several exist', () => {
  const files = ['blog/index.html', 'docs/index.html', 'index.html'];

  assert.deepStrictEqual(orderBuilt(files), [
    'index.html',
    'blog/index.html',
    'docs/index.html',
  ]);
});

test('breaks a depth tie by name', () => {
  const files = ['b/index.html', 'a/index.html'];

  assert.deepStrictEqual(orderBuilt(files), ['a/index.html', 'b/index.html']);
});

test('matches index.htm in any letter case', () => {
  const files = ['notes.txt', 'site/INDEX.htm'];

  assert.deepStrictEqual(orderBuilt(files), ['site/INDEX.htm', 'notes.txt']);
});

test('does not treat a file that only ends in "index" as an index page', () => {
  const files = ['about.html', 'myindex.html', 'sub/myindex.html'];

  assert.deepStrictEqual(orderBuilt(files), [
    'about.html',
    'myindex.html',
    'sub/myindex.html',
  ]);
});

test('empty and non-list input gives an empty list', () => {
  assert.deepStrictEqual(orderBuilt([]), []);
  assert.deepStrictEqual(orderBuilt(), []);
  assert.deepStrictEqual(orderBuilt(null), []);
  assert.deepStrictEqual(orderBuilt('index.html'), []);
});

test('a single file comes back alone', () => {
  assert.deepStrictEqual(orderBuilt(['only.html']), ['only.html']);
});
}

// ---- test/first-minute--is-bare-atris-flag.test.js ----
{
const { isBareAtrisFlag } = require('../lib/first-minute');

test('isBareAtrisFlag accepts each known bare flag', () => {
  for (const flag of ['--yes', '-y', '--json', '--verbose']) {
    assert.strictEqual(isBareAtrisFlag(flag), true, flag);
  }
});

test('isBareAtrisFlag rejects real commands and unknown flags', () => {
  for (const token of ['task', 'help', '--help', '-v', '--version', '--Yes', '-Y', 'yes', '-yes']) {
    assert.strictEqual(isBareAtrisFlag(token), false, token);
  }
});

test('isBareAtrisFlag does not trim or partially match', () => {
  assert.strictEqual(isBareAtrisFlag(' --yes'), false);
  assert.strictEqual(isBareAtrisFlag('--yes '), false);
  assert.strictEqual(isBareAtrisFlag('--json=true'), false);
  assert.strictEqual(isBareAtrisFlag('--yes --json'), false);
});

test('isBareAtrisFlag returns false for empty and missing input', () => {
  for (const token of [undefined, null, '', 0, false, NaN]) {
    assert.strictEqual(isBareAtrisFlag(token), false, String(token));
  }
});

test('isBareAtrisFlag coerces non-string input to a string before matching', () => {
  assert.strictEqual(isBareAtrisFlag({ toString: () => '--verbose' }), true);
  assert.strictEqual(isBareAtrisFlag(['-y']), true);
  assert.strictEqual(isBareAtrisFlag(['--yes', '--json']), false);
  assert.strictEqual(isBareAtrisFlag({}), false);
});
}

// ---- test/wish-audit--verify-outcome-text.test.js ----
{
const { deriveVerifyPlan, verifyOutcomeText } = require('../lib/wish-audit');

const JOURNAL_RESULT_TEXT = 'the wish is recorded and the result comes back for review';

test('plan objects report their outcome, and the test command reads as the tests passing', () => {
  assert.strictEqual(
    verifyOutcomeText({ command: 'npm run lint', outcome: 'the lint step is clean', status: 'explicit' }),
    'the lint step is clean',
  );
  assert.strictEqual(verifyOutcomeText('node --test'), 'the tests pass');
  assert.strictEqual(verifyOutcomeText('  node --test  '), 'the tests pass');
  assert.strictEqual(verifyOutcomeText(deriveVerifyPlan('add tests for the parser')), 'the tests pass');
});

test('a plain verify command is quoted in the outcome, and quotes inside it are escaped', () => {
  assert.strictEqual(verifyOutcomeText('npm run lint'), 'the verify command "npm run lint" passes');
  assert.strictEqual(verifyOutcomeText('   npm run lint  '), 'the verify command "npm run lint" passes');
  assert.strictEqual(verifyOutcomeText('echo "hi"'), 'the verify command "echo \\"hi\\"" passes');
});

test('empty, missing, or outcome-less input falls back to the journal result text', () => {
  assert.strictEqual(verifyOutcomeText(''), JOURNAL_RESULT_TEXT);
  assert.strictEqual(verifyOutcomeText('   '), JOURNAL_RESULT_TEXT);
  assert.strictEqual(verifyOutcomeText(undefined), JOURNAL_RESULT_TEXT);
  assert.strictEqual(verifyOutcomeText(null), JOURNAL_RESULT_TEXT);
  assert.strictEqual(verifyOutcomeText({}), JOURNAL_RESULT_TEXT);
  assert.strictEqual(verifyOutcomeText({ command: '' }), JOURNAL_RESULT_TEXT);
});
}

// ---- test/accept-verify-gate--non-falsifying-issue.test.js ----
{
const { nonFalsifyingIssue } = require('../lib/accept-verify-gate');

test('flags each known hollow command with a message naming the command', () => {
  const hollow = ['git diff --check', 'git status', 'git log', 'git log --oneline -5', 'ls', 'ls -la .', 'ls -I ignored', 'true',
    'git diff --check HEAD~1', 'git status --short', 'git -C . diff --check', 'git -C repo status --porcelain',
    '/usr/bin/printf hello', '/bin/echo ok'];
  for (const command of hollow) {
    const issue = nonFalsifyingIssue(command);
    assert.strictEqual(
      issue,
      `\`${command}\` cannot fail for the reason this task exists, it passes on a commit that deletes the work`,
      command,
    );
  }
});

test('returns an empty string for commands that can actually fail', () => {
  const real = [
    'npm test',
    'node --test test/focused-unit-regressions.test.js',
    'git diff --exit-code HEAD~1',
    'git diff --exit-code -- --check',
    "git diff --exit-code -S '--check' HEAD",
    "git diff -G '--check' --exit-code HEAD",
    'git diff --exit-code --output --check HEAD',
    'git status --short && node --test check.js',
    'git logs',
    'lsof -i',
    './ls',
    'ls -la test',
    'ls -- -file',
    './tools/echo',
    './git status',
    'trueish',
    'true && npm test',
    'grep -q needle file.txt',
  ];
  for (const command of real) {
    assert.strictEqual(nonFalsifyingIssue(command), '', command);
  }
});

test('trims surrounding whitespace before matching and in the message', () => {
  const issue = nonFalsifyingIssue('  \tgit diff --check \n');
  assert.ok(issue.startsWith('`git diff --check` cannot fail'), issue);
  assert.ok(!issue.includes('\n'));

  const spaced = nonFalsifyingIssue('git   diff    --check');
  assert.ok(spaced.startsWith('`git   diff    --check` cannot fail'), spaced);
});

test('matches case-insensitively and keeps the original casing in the message', () => {
  const issue = nonFalsifyingIssue('GIT Status');
  assert.ok(issue.startsWith('`GIT Status` cannot fail'), issue);
  assert.notStrictEqual(nonFalsifyingIssue('TRUE'), '');
  assert.notStrictEqual(nonFalsifyingIssue('LS -l'), '');
});

test('empty and whitespace-only input is not flagged', () => {
  assert.strictEqual(nonFalsifyingIssue(''), '');
  assert.strictEqual(nonFalsifyingIssue('   \n\t '), '');
});

test('non-string input throws instead of returning a verdict', () => {
  assert.throws(() => nonFalsifyingIssue(undefined), TypeError);
  assert.throws(() => nonFalsifyingIssue(null), TypeError);
});
}

// ---- test/task-proof--local-success-proof-example.test.js ----
{
const {
  LOCAL_SUCCESS_PROOF_EXAMPLE,
  taskProofState,
  taskProofLooksMeaningful,
  taskProofExecutionState,
  taskProofLooksExecuted,
  namedUnrunProofCommand,
} = require('../lib/task-proof');

test('LOCAL_SUCCESS_PROOF_EXAMPLE is a non-empty string with expected guide content', () => {
  assert.strictEqual(typeof LOCAL_SUCCESS_PROOF_EXAMPLE, 'string');
  assert.strictEqual(LOCAL_SUCCESS_PROOF_EXAMPLE.length > 0, true);

  const expected =
    'local success example: atris task ready <id> --verify "<cmd>" --result "<plain sentence>" (exit 0 plus the written atris/runs/ receipt path is enough; do not paste a CI URL unless atris fetched it or you pass --proof-url with --i-fetched)';
  assert.strictEqual(LOCAL_SUCCESS_PROOF_EXAMPLE, expected);

  assert.strictEqual(LOCAL_SUCCESS_PROOF_EXAMPLE.startsWith('local success example:'), true);
  assert.strictEqual(LOCAL_SUCCESS_PROOF_EXAMPLE.includes('atris task ready <id>'), true);
  assert.strictEqual(LOCAL_SUCCESS_PROOF_EXAMPLE.includes('--verify "<cmd>"'), true);
  assert.strictEqual(LOCAL_SUCCESS_PROOF_EXAMPLE.includes('--result "<plain sentence>"'), true);
  assert.strictEqual(LOCAL_SUCCESS_PROOF_EXAMPLE.includes('atris/runs/'), true);
  assert.strictEqual(LOCAL_SUCCESS_PROOF_EXAMPLE.includes('--proof-url with --i-fetched'), true);
});

test('LOCAL_SUCCESS_PROOF_EXAMPLE evaluates as meaningful proof but not executed proof', () => {
  // The example includes "atris task", which is a valid command recognized by COMMAND_PROOF_RE
  const state = taskProofState(LOCAL_SUCCESS_PROOF_EXAMPLE);
  assert.strictEqual(state.ok, true);
  assert.strictEqual(state.reason, 'proof names a command');
  assert.strictEqual(taskProofLooksMeaningful(LOCAL_SUCCESS_PROOF_EXAMPLE), true);

  // The example text is guidance and has not been executed through buildVerifiedProof
  const execState = taskProofExecutionState(LOCAL_SUCCESS_PROOF_EXAMPLE);
  assert.strictEqual(execState.ok, false);
  assert.strictEqual(execState.reason, 'proof_not_executed');
  assert.strictEqual(taskProofLooksExecuted(LOCAL_SUCCESS_PROOF_EXAMPLE), false);

  // It does not name unrun commands like npm test or git diff --check
  assert.strictEqual(namedUnrunProofCommand(LOCAL_SUCCESS_PROOF_EXAMPLE), '');

  // Edge case 1: substituting template parameters with a plain description yields a valid proof
  const customized = LOCAL_SUCCESS_PROOF_EXAMPLE
    .replace('<id>', 'task-42')
    .replace('<cmd>', 'node --test')
    .replace('<plain sentence>', 'verified parser edge cases');
  const customizedState = taskProofState(customized);
  assert.strictEqual(customizedState.ok, true);
  assert.strictEqual(customizedState.reason, 'proof names a command');

  // Edge case 2: claiming the entire suite passed triggers citation requirements
  const unverifiedSuiteClaim = LOCAL_SUCCESS_PROOF_EXAMPLE
    .replace('<id>', 'task-42')
    .replace('<cmd>', 'node --test')
    .replace('<plain sentence>', 'all tests pass');
  const suiteClaimState = taskProofState(unverifiedSuiteClaim);
  assert.strictEqual(suiteClaimState.ok, false);
  assert.strictEqual(suiteClaimState.code, 'suite_green_citation_required');
});

test('calling LOCAL_SUCCESS_PROOF_EXAMPLE directly throws TypeError since it is a string constant', () => {
  assert.throws(
    () => {
      LOCAL_SUCCESS_PROOF_EXAMPLE();
    },
    {
      name: 'TypeError',
    }
  );
});
}

// ---- test/first-minute--render-whats-next-ask.test.js ----
{
const { renderWhatsNextAsk } = require('../lib/first-minute');

const ASK = 'say the next thing you want here, in your own words.';
const NEXT = 'next: atris "<the next thing you want>"';

test('names the shipped task, greets the person, and ends with the next command', () => {
  const out = renderWhatsNextAsk({
    person: 'maya',
    task: { title: 'Landing page for my bakery' },
    folder: 'bakery',
  });
  assert.strictEqual(
    out,
    `hey maya, Landing page for my bakery is shipped. ${ASK}\n\n${NEXT}`
  );
});

test('has the same three-part shape every time: line, blank line, next command', () => {
  const lines = renderWhatsNextAsk({ task: { title: 'Podcast intro' } }).split('\n');
  assert.strictEqual(lines.length, 3);
  assert.ok(lines[0].endsWith(`is shipped. ${ASK}`));
  assert.strictEqual(lines[1], '');
  assert.strictEqual(lines[2], NEXT);
});

test('no person means no greeting', () => {
  const out = renderWhatsNextAsk({ task: { title: 'Podcast intro' }, folder: 'studio' });
  assert.strictEqual(out.split('\n')[0], `Podcast intro is shipped. ${ASK}`);
  assert.ok(!out.includes('hey '));
});

test('no arguments falls back to "this folder" with no greeting', () => {
  assert.strictEqual(
    renderWhatsNextAsk(),
    `this folder is shipped. ${ASK}\n\n${NEXT}`
  );
});

test('missing, empty, or blank titles fall back to the folder name', () => {
  const folderLine = (task, folder) => renderWhatsNextAsk({ task, folder }).split('\n')[0];

  assert.strictEqual(folderLine(null, 'bakery'), `bakery is shipped. ${ASK}`);
  assert.strictEqual(folderLine({}, 'bakery'), `bakery is shipped. ${ASK}`);
  assert.strictEqual(folderLine({ title: '' }, 'bakery'), `bakery is shipped. ${ASK}`);
  assert.strictEqual(folderLine({ title: '   \n\t ' }, 'bakery'), `bakery is shipped. ${ASK}`);
});

test('an empty or null folder with no title becomes "this folder"', () => {
  assert.strictEqual(
    renderWhatsNextAsk({ task: null, folder: '' }).split('\n')[0],
    `this folder is shipped. ${ASK}`
  );
  assert.strictEqual(
    renderWhatsNextAsk({ task: { title: '' }, folder: null }).split('\n')[0],
    `this folder is shipped. ${ASK}`
  );
});

test('the folder is ignored when the task has a title', () => {
  const out = renderWhatsNextAsk({ task: { title: 'Tax notes' }, folder: 'some-room' });
  assert.ok(out.startsWith('Tax notes is shipped.'));
  assert.ok(!out.includes('some-room'));
});

test('title whitespace is collapsed and trailing punctuation is dropped', () => {
  const messy = renderWhatsNextAsk({ task: { title: '  spaced   out\n title!?  ' } });
  assert.strictEqual(messy.split('\n')[0], `spaced out title is shipped. ${ASK}`);

  const dotted = renderWhatsNextAsk({ task: { title: 'Landing page.' } });
  assert.strictEqual(dotted.split('\n')[0], `Landing page is shipped. ${ASK}`);
});

test('a long title is cut at a word boundary, under 80 characters', () => {
  const title = 'word '.repeat(30).trim();
  const first = renderWhatsNextAsk({ task: { title } }).split('\n')[0];
  const spoken = first.slice(0, first.indexOf(' is shipped.'));

  assert.strictEqual(spoken, Array(15).fill('word').join(' '));
  assert.ok(spoken.length < 80);
  assert.ok(first.endsWith(`is shipped. ${ASK}`));
});

test('a long title with no spaces is cut hard at 77 characters', () => {
  const first = renderWhatsNextAsk({ task: { title: 'x'.repeat(100) } }).split('\n')[0];
  assert.strictEqual(first, `${'x'.repeat(77)} is shipped. ${ASK}`);
});

test('a title of exactly 80 characters is left whole', () => {
  const title = 'y'.repeat(80);
  const first = renderWhatsNextAsk({ task: { title } }).split('\n')[0];
  assert.strictEqual(first, `${title} is shipped. ${ASK}`);
});

test('a non-string title is turned into text instead of throwing', () => {
  const first = renderWhatsNextAsk({ task: { title: 12345 } }).split('\n')[0];
  assert.strictEqual(first, `12345 is shipped. ${ASK}`);
});

test('does not change the task it is given', () => {
  const task = { title: 'Original title.', status: 'done' };
  const copy = JSON.parse(JSON.stringify(task));
  renderWhatsNextAsk({ person: 'sam', task, folder: 'room' });
  assert.deepStrictEqual(task, copy);
});
}

// ---- test/mission-round-limit-says-so.test.js ----
{
// Seen 2026-11-17: three 3-hour runs stopped at 36 rounds after about 1.5 hours, still read
// "running", and nothing said why. A run ended by its round limit with time left says so.
const { roundLimitEnding } = require('../commands/mission');

test('a run the round limit ends with time left says how many rounds and minutes', () => {
  const early = roundLimitEnding('max-ticks-reached', 10800, 5580, 36);
  assert.deepEqual({ rounds: early.rounds, minutes_left: early.minutes_left }, { rounds: 36, minutes_left: 87 });
  assert.equal(early.line, 'Stopped early: the round limit (36) was reached with 87 minutes of the time left.');
});

test('a run that used its time, or ended for another reason, adds nothing', () => {
  assert.equal(roundLimitEnding('max-ticks-reached', 10800, 10770, 36), null, 'under a minute left is the time running out');
  assert.equal(roundLimitEnding('paused', 10800, 600, 3), null);
  assert.equal(roundLimitEnding('max-ticks-reached', null, 600, 1), null, 'a run with no time limit');
});
}

// ---- test/activate-wiki-line.test.js ----
{
const { wikiHealthSentence } = require('../commands/activate');

test('says nothing when there is no wiki', () => {
  assert.strictEqual(wikiHealthSentence(null), null);
});

test('says nothing when the wiki is healthy', () => {
  assert.strictEqual(wikiHealthSentence({ bullets: ['- 26 pages compiled'] }), null);
});

test('surfaces one plain sentence when pages are stale, quoting no paths', () => {
  const line = wikiHealthSentence({ bullets: ['- 3 stale pages: atris/wiki/systems/atris-cli.md'] });
  assert.ok(line && /wiki/.test(line) && /loop wiki/.test(line));
  assert.ok(!line.includes('.md'), 'must not leak paths to the operator');
});

test('orphan pages also count as needing attention', () => {
  const line = wikiHealthSentence({ bullets: ['- 1 orphan page'] });
  assert.ok(line && /loop wiki/.test(line));
});
}

// ---- test/fleet-ship-module-not-found.test.js ----
{
const { shipWithRetry, shipFailureDetail } = require('../lib/fleet');

const LOADER_STACK = [
  "node:internal/modules/cjs/loader:1899",
  "Error: Cannot find module '/Users/x/arena/atris-cli/lib/voice-gate.js'",
  "    at Module._resolveFilename (node:internal/modules/cjs/loader:1899:10)",
  "    at Module.load (node:internal/modules/cjs/loader:1469:32)",
].join('\n');

test('a transient module-not-found ship is retried once and can succeed', () => {
  const calls = [];
  const cli = () => {
    calls.push(1);
    return calls.length === 1
      ? { status: 1, stdout: '', stderr: LOADER_STACK }
      : { status: 0, stdout: 'done: worktree shipped', stderr: '' };
  };
  const shipped = shipWithRetry(cli, ['worktree', 'ship'], '/tmp');
  assert.strictEqual(calls.length, 2, 'retried exactly once');
  assert.strictEqual(shipped.status, 0);
});

test('a normal ship failure is not retried', () => {
  const calls = [];
  const cli = () => { calls.push(1); return { status: 1, stdout: '', stderr: 'rebase conflict' }; };
  shipWithRetry(cli, ['worktree', 'ship'], '/tmp');
  assert.strictEqual(calls.length, 1);
});

test('failure detail always names the missing module, even when clipping would drop it', () => {
  const padding = 'x'.repeat(2000);
  const shipped = { status: 1, stderr: `${LOADER_STACK}\n${padding}`, stdout: '', retried_module_not_found: true };
  const detail = shipFailureDetail(shipped, { head: 40, tail: 40 });
  assert.match(detail, /Cannot find module '\/Users\/x\/arena\/atris-cli\/lib\/voice-gate\.js'/);
  assert.match(detail, /persisted after one retry/);
});
}

// ---- test/fleet-denied-tags.test.js ----
{
const { DENIED_TAGS, isSafeLane, protectedLaneOfTask, staffFlight } = require('../lib/fleet');

test('money and payments tags are denied lanes, same as billing', () => {
  for (const tag of ['money', 'payments', 'billing']) {
    assert.ok(DENIED_TAGS.includes(tag), `${tag} must be a denied lane`);
  }
});

// Landing and the ship gate ask protectedLaneOfTask, which also reads the tags a
// task was imported with from TODO.md (metadata.todo_tags). Staffing has to ask the
// same function, or the fleet builds a task it can then never merge.
test('a task protected only through metadata.todo_tags is not a safe lane', () => {
  const base = {
    display_id: 'CLI-902',
    status: 'open',
    title: 'Wire up the widget in commands/widget.js. Done: it renders. Check: node --test test/widget.test.js.',
  };
  // Control: with no tags the task is a safe lane and gets staffed.
  assert.equal(isSafeLane(base), true);
  assert.equal(staffFlight([base], { slots: 3 }).length, 1);

  // The lane lives only in todo_tags, none of the task's own tag fields.
  for (const [todoTags, lane] of [
    [['security'], 'security'],
    [['Deploy'], 'deploy'],
    [[' billing '], 'billing'],
    [['docs', 'payments'], 'payments'],
  ]) {
    const task = { ...base, tag: 'code', metadata: { todo_tags: todoTags } };
    assert.equal(protectedLaneOfTask(task), lane, `landing protects ${JSON.stringify(todoTags)}`);
    assert.equal(isSafeLane(task), false, `${JSON.stringify(todoTags)} must not be a safe lane`);
    assert.equal(staffFlight([task], { slots: 3 }).length, 0, `${JSON.stringify(todoTags)} must not be staffed`);
  }

  // todo_tags that name no protected lane leave the task staffable.
  const docs = { ...base, tag: 'code', metadata: { todo_tags: ['docs', 'cleanup'] } };
  assert.equal(protectedLaneOfTask(docs), null);
  assert.equal(isSafeLane(docs), true);
  assert.equal(staffFlight([docs], { slots: 3 }).length, 1);

  // Empty or missing todo_tags change nothing and never crash the pick.
  for (const todoTags of [[], null, undefined]) {
    const task = { ...base, metadata: { todo_tags: todoTags } };
    assert.equal(protectedLaneOfTask(task), null, `todo_tags ${JSON.stringify(todoTags)} is not a lane`);
    assert.equal(isSafeLane(task), true);
  }
  assert.equal(isSafeLane({ ...base, metadata: {} }), true);

  // The human-hold rule still applies on top, whatever the lane.
  assert.equal(isSafeLane({ ...base, metadata: { tags: ['needs-human'], todo_tags: ['docs'] } }), false);
});
}

// ---- test/autopilot-shared-checkout.test.js ----
{
const { buildPrompt } = require('../commands/autopilot');

// T35a (endgame loop-self-repair): lesson 39 — a concurrent tick's `git reset`
// destroyed a sibling repo's uncommitted work. The do-phase prompt must carry
// the shared-checkout git-safety contract (COORDINATION.md Rule 4): sibling-repo
// edits ride per-tick worktrees, destructive git on the shared checkout is
// forbidden. The benchmark do prompt never commits, so it stays contract-free.

const WORKTREE_INSTRUCTION = /atris worktree start[\s\S]*atris worktree ship/;
const FORBIDDEN_COMMANDS = ['git reset', 'git checkout --', 'git clean', 'stash'];

function assertContract(prompt, variant) {
  assert.match(prompt, /Read in place for questions.*Reuse your own assigned copy/);
  assert.match(
    prompt,
    WORKTREE_INSTRUCTION,
    `${variant} do prompt must route sibling-repo edits through atris worktree start/ship`
  );
  assert.match(
    prompt,
    /COORDINATION\.md Rule 4/,
    `${variant} do prompt must cite COORDINATION.md Rule 4`
  );
  for (const cmd of FORBIDDEN_COMMANDS) {
    assert.ok(
      prompt.includes(cmd),
      `${variant} do prompt must forbid "${cmd}" on the shared checkout`
    );
  }
}

test('default executor do prompt carries the shared-checkout git contract', () => {
  const prompt = buildPrompt('do', { task: 'fixture task', kind: 'endgame' });
  assertContract(prompt, 'default executor');
});

test('self-heal do prompt carries the shared-checkout git contract', () => {
  const prompt = buildPrompt(
    'do',
    { task: 'fixture self-heal', kind: 'self-heal' },
    {}
  );
  assertContract(prompt, 'self-heal');
});

test('benchmark do prompt stays contract-free (it never commits)', () => {
  const prompt = buildPrompt(
    'do',
    { task: 'fixture benchmark', kind: 'benchmark' },
    { benchmarkStrategy: 'single' }
  );
  assert.doesNotMatch(
    prompt,
    WORKTREE_INSTRUCTION,
    'benchmark do prompt must not instruct worktree usage — it never commits'
  );
  assert.ok(
    !prompt.includes('git reset'),
    'benchmark do prompt must not carry the destructive-git rule'
  );
});
}

// ---- test/journal-lib.test.js ----
{
const journal = require('../lib/journal');

test('timestamps match only when valid and less than five milliseconds apart', () => {
  const base = '2026-10-23T12:00:00.000Z';
  assert.strictEqual(journal.isSameTimestamp(base, base), true);
  assert.strictEqual(journal.isSameTimestamp(base, '2026-10-23T12:00:00.004Z'), true);
  assert.strictEqual(journal.isSameTimestamp('2026-10-23T12:00:00.004Z', base), true);
  assert.strictEqual(journal.isSameTimestamp(base, '2026-10-23T12:00:00.005Z'), false);
  assert.strictEqual(journal.isSameTimestamp(base, 'invalid'), false);
  assert.strictEqual(journal.isSameTimestamp('', base), false);
  assert.strictEqual(journal.isSameTimestamp(base, null), false);
});

test('content hashing uses SHA-256 and normalizes CRLF line endings', () => {
  assert.strictEqual(journal.computeContentHash('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.strictEqual(journal.computeContentHash('one\r\ntwo\r\n'),
    journal.computeContentHash('one\ntwo\n'));
  assert.notStrictEqual(journal.computeContentHash('one\ntwo'),
    journal.computeContentHash('one\ntwo\n'));
  for (const value of [undefined, null, 42, {}, []]) {
    assert.strictEqual(journal.computeContentHash(value), null);
  }
});

test('journal parsing retains headings, preamble, and nested headings', () => {
  assert.deepStrictEqual(journal.parseJournalSections(
    '# Daily log\n\n## Notes\nA note\n### Detail\nMore\n## Inbox\nAn idea\n'
  ), {
    __header__: '# Daily log\n\n',
    Notes: '## Notes\nA note\n### Detail\nMore\n',
    Inbox: '## Inbox\nAn idea\n',
  });
  assert.deepStrictEqual(journal.parseJournalSections(''), { __header__: '' });
});

test('reconstruction puts standard sections before custom sections', () => {
  assert.strictEqual(journal.reconstructJournal({
    Custom: 'custom\n',
    Inbox: 'inbox\n',
    Notes: 'notes\n',
    __header__: 'header\n',
    Handoff: 'handoff\n',
  }), 'header\nhandoff\nnotes\ninbox\ncustom\n');
  assert.strictEqual(journal.reconstructJournal({}), '');
});

test('merge keeps unique sections and flags differing shared sections', () => {
  const local = { Notes: 'local note', Backlog: 'local task', Inbox: 'same' };
  const remote = { Notes: 'remote note', Handoff: 'remote handoff', Inbox: 'same' };
  const localBefore = { ...local };
  const remoteBefore = { ...remote };
  assert.deepStrictEqual(journal.mergeSections(local, remote), {
    merged: {
      Notes: 'local note', Backlog: 'local task', Inbox: 'same', Handoff: 'remote handoff',
    },
    conflicts: ['Notes'],
  });
  assert.deepStrictEqual(local, localBefore);
  assert.deepStrictEqual(remote, remoteBefore);
});

test('merge prefers local edits without conflict when the known remote hash matches', () => {
  const local = { Notes: 'local edit' };
  const remote = { Notes: 'previous note' };
  const knownHash = journal.computeContentHash(journal.reconstructJournal(remote));
  assert.deepStrictEqual(journal.mergeSections(local, remote, knownHash), {
    merged: { Notes: 'local edit' }, conflicts: [],
  });
  assert.deepStrictEqual(journal.mergeSections(local, remote, 'stale hash'), {
    merged: { Notes: 'local edit' }, conflicts: ['Notes'],
  });
});
}

// ---- test/task-projection-missions.test.js ----
{
const { projectionMissions, projectionWishes } = require('../commands/task');

function tempWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'projection-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('empty or missing stores yield empty arrays, never a throw', (t) => {
  const root = tempWorkspace(t);
  assert.deepStrictEqual(projectionMissions(root), []);
  assert.deepStrictEqual(projectionWishes(root), []);
});

test('an active mission reaches the projection with dashboard fields', (t) => {
  const root = tempWorkspace(t);
  const dir = path.join(root, '.atris', 'state');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'missions.jsonl'), JSON.stringify({
    schema: 'atris.mission.v1',
    id: 'mission-test-abc',
    objective: 'prove the dashboard sees live work',
    status: 'ready',
    owner: 'task-planner',
    runner: 'claude',
    cadence: 'manual',
    lane: 'workspace',
    next_action: 'first tick',
    last_tick_at: null,
    created_at: '2026-07-25T00:00:00.000Z',
    updated_at: '2026-07-25T00:00:00.000Z',
  }) + '\n');
  const missions = projectionMissions(root);
  assert.strictEqual(missions.length, 1);
  const m = missions[0];
  assert.strictEqual(m.id, 'mission-test-abc');
  assert.strictEqual(m.status, 'ready');
  assert.strictEqual(m.owner, 'task-planner');
  assert.strictEqual(m.runner, 'claude');
  assert.strictEqual(m.next_action, 'first tick');
});

test('stale completed missions are excluded, open wishes included and closed ones dropped', (t) => {
  const root = tempWorkspace(t);
  const dir = path.join(root, '.atris', 'state');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'missions.jsonl'), JSON.stringify({
    schema: 'atris.mission.v1', id: 'mission-old-done', objective: 'ancient history',
    status: 'complete', updated_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z',
  }) + '\n');
  assert.deepStrictEqual(projectionMissions(root), []);

  const events = [
    { id: 'wish-open-1', n: 1, ts: '2026-07-25T00:00:00.000Z', text: 'an open wish', status: 'captured' },
    { id: 'wish-closed-1', n: 2, ts: '2026-07-25T00:00:00.000Z', text: 'a closed wish', status: 'captured' },
    { id: 'wish-closed-1', n: 2, ts: '2026-07-25T01:00:00.000Z', text: 'a closed wish', status: 'closed' },
  ];
  fs.writeFileSync(path.join(dir, 'wishes.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const wishes = projectionWishes(root);
  const ids = wishes.map(w => w.id);
  assert.ok(ids.includes('wish-open-1'), 'open wish present');
  assert.ok(!ids.includes('wish-closed-1'), 'closed wish dropped');
});
}

// ---- test/readme-members-jobs.test.js ----
{
// Regression: the README must show how to give members a job and how to keep
// one member working, and each command it shows must route the way it says.


const ROOT = path.join(__dirname, '..');
const README = fs.readFileSync(path.join(ROOT, 'docs', 'members.md'), 'utf8');
const { memberRunVerb, memberWakeVerb } = require('../lib/member-verbs');

function membersSection() {
  const start = README.indexOf('# Members');
  assert.ok(start >= 0, 'expected a "Members" heading');
  const rest = README.slice(README.indexOf('\n', start) + 1);
  const next = rest.search(/^#{2,3} /m);
  return next >= 0 ? rest.slice(0, next) : rest;
}

function teamRoot(t, names) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-members-jobs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of names) {
    fs.mkdirSync(path.join(root, 'atris', 'team', name), { recursive: true });
    fs.writeFileSync(path.join(root, 'atris', 'team', name, 'MEMBER.md'), `# ${name}\n`);
  }
  return root;
}

function recorder() {
  const calls = [];
  return {
    calls,
    wake: (...args) => { calls.push(['wake', ...args]); return { ok: true }; },
    up: (...args) => { calls.push(['up', ...args]); return { ok: true }; },
    print: () => {},
  };
}

test('README gives a member a job with run, and run hands an unnamed job to the picker', (t) => {
  assert.match(membersSection(), /atris member run "fix one failing test"/);
  const root = teamRoot(t, ['executor']);
  const calls = [];
  memberRunVerb(['fix one failing test'], {
    root,
    run: (...args) => calls.push(['run', ...args]),
    dispatch: (...args) => calls.push(['dispatch', ...args]),
  });
  assert.deepStrictEqual(calls, [['dispatch', 'fix one failing test', '--ignite']]);
});

test('README keeps one member working with wake <name> --keep, and that keeps it working', async () => {
  const section = membersSection();
  assert.match(section, /atris member wake executor --keep/);
  assert.match(section, /one step of work/);
  const h = recorder();
  await memberWakeVerb(['executor', '--keep'], h);
  assert.deepStrictEqual(h.calls, [['up', '--only', 'executor']]);
});

test('a single name without --keep is one step, as the README says', async () => {
  const h = recorder();
  await memberWakeVerb(['executor'], h);
  assert.deepStrictEqual(h.calls, [['wake', 'executor']]);
});

test('README wake examples for a number and for names keep members working', async () => {
  const section = membersSection();
  assert.match(section, /atris member wake 5/);
  assert.match(section, /atris member wake navigator executor/);
  const byCount = recorder();
  await memberWakeVerb(['5'], byCount);
  assert.deepStrictEqual(byCount.calls, [['up', '--max', '5']]);
  const byName = recorder();
  await memberWakeVerb(['navigator', 'executor'], byName);
  assert.deepStrictEqual(byName.calls, [['up', '--only', 'navigator,executor']]);
});

test('members section has no long dashes', () => {
  assert.ok(!membersSection().includes('—'), 'no em dashes in the members section');
});
}

// ---- test/runs-prune-lib.test.js ----
{
const { pruneRuns, runsPruneLines, formatBytes } = require('../lib/runs-prune');

const nowMs = Date.UTC(2026, 9, 23);
const day = 86400000;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-prune-lib-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(relative, content, ageDays = 30) {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      const time = new Date(nowMs - ageDays * day);
      fs.utimesSync(file, time, time);
      return file;
    },
  };
}

test('preview preserves referenced siblings, recent files, newest files, and archives', (t) => {
  const { root, write } = fixture(t);
  const old = write('atris/runs/stale/log.txt', 'old');
  write('atris/runs/proof/receipt.json', '{}');
  write('atris/runs/proof/output.txt', 'proof');
  write('atris/runs/recent.txt', 'recent', 2);
  write('atris/runs/newest.txt', 'newest', 1);
  const archived = write('atris/runs/_archive/previous.json', '{}');
  write('.atris/state/task.json', JSON.stringify({ proof: 'atris/runs/proof/receipt.json' }));

  const result = pruneRuns(root, { nowMs, keepDays: 14, keepNewest: 1 });

  assert.strictEqual(result.action, 'runs_prune_preview');
  assert.strictEqual(result.applied, false);
  assert.strictEqual(result.total_files, 5);
  assert.strictEqual(result.referenced_files, 2);
  assert.strictEqual(result.recent_files, 2);
  assert.strictEqual(result.newest_files, 1);
  assert.deepStrictEqual(result.candidates, [
    { path: 'atris/runs/stale/log.txt', bytes: 3, age_days: 30, kind: 'txt' },
  ]);
  assert.strictEqual(result.prune_bytes, 3);
  assert.strictEqual(result.deleted_count, 0);
  assert.strictEqual(result.manifest_path, null);
  assert.strictEqual(fs.readFileSync(old, 'utf8'), 'old');
  assert.strictEqual(fs.existsSync(archived), true);
  assert.strictEqual(fs.existsSync(path.join(root, 'atris/runs/_archive/prune.json')), false);
});

test('apply deletes old files, removes empty directories, and saves compact receipts', (t) => {
  const { root, write } = fixture(t);
  const receipt = {
    schema: 'receipt.v1',
    mission: { id: 'example', objective: 'prove cleanup', owner: 'tester' },
    created_at: '2026-09-23T00:00:00.000Z',
    result: { verifier_result: { command: 'node --test', passed: true }, kind: 'check', tick: { summary: 'passed' } },
    extra: 'not retained',
  };
  const old = write('atris/runs/old/nested/receipt.json', JSON.stringify(receipt));
  const result = pruneRuns(root, { nowMs, apply: true, keepDays: 0, keepNewest: 0 });

  assert.strictEqual(result.action, 'runs_pruned');
  assert.strictEqual(result.deleted_count, 1);
  assert.deepStrictEqual(result.deleted, ['atris/runs/old/nested/receipt.json']);
  assert.deepStrictEqual(result.errors, []);
  assert.strictEqual(fs.existsSync(old), false);
  assert.strictEqual(fs.existsSync(path.join(root, 'atris/runs/old')), false);
  assert.match(result.manifest_path, /^atris\/runs\/_archive\/prune-.*\.json$/);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, result.manifest_path), 'utf8'));
  assert.strictEqual(manifest.schema, 'atris.runs_prune_manifest.v1');
  assert.strictEqual(manifest.pruned_count, 1);
  assert.strictEqual(manifest.pruned_bytes, Buffer.byteLength(JSON.stringify(receipt)));
  assert.deepStrictEqual(manifest.entries[0].compact, {
    schema: 'receipt.v1', mission_id: 'example', objective: 'prove cleanup', owner: 'tester',
    at: receipt.created_at, verifier: 'node --test', passed: true, kind: 'check', summary: 'passed',
  });
  assert.strictEqual(pruneRuns(root, { nowMs }).total_files, 0);
});

test('archive can be disabled and output describes the resulting deletion', (t) => {
  const { root, write } = fixture(t);
  write('atris/runs/old.txt', 'discard');
  const result = pruneRuns(root, { nowMs, apply: true, archive: false, keepNewest: 0 });
  assert.strictEqual(result.deleted_count, 1);
  assert.strictEqual(result.manifest_path, null);
  assert.strictEqual(fs.existsSync(path.join(root, 'atris/runs/_archive')), false);
  assert.strictEqual(runsPruneLines(result)[1], '  Changed: Pruned 1 old run file(s).');
  assert.strictEqual(runsPruneLines(result)[3], '  Proof: No manifest was needed.');
  assert.strictEqual(formatBytes(1023), '1023 B');
  assert.strictEqual(formatBytes(1024), '1.0 KB');
  assert.strictEqual(formatBytes(1048576), '1.0 MB');
});
}

// ---- test/accept-verify-gate.test.js ----
{
// The accept gate must require a proof that can fail. Each case below is a shape
// found in the 2026-07-26 reward-ledger audit, where 131 of 802 accepted proofs
// (16.3%) were unfalsifiable at the moment they were signed off.

const { evaluateAcceptVerify, storedVerifyCommand } = require('../lib/accept-verify-gate');

const ROOT = path.join(__dirname, '..');
const task = (verify) => ({ metadata: { verify } });

test('an unfilled template sentence is not a proof (54 of the 131)', () => {
  const r = evaluateAcceptVerify(
    task('Concrete command, file, receipt, or verifier evidence for the member experiment.'), ROOT);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'verify_placeholder');
  assert.equal(r.ran, false);
});

test('a bare git diff --check cannot fail for the reason the task exists (55 of the 131)', () => {
  const r = evaluateAcceptVerify(task('git diff --check'), ROOT);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'verify_not_falsifying');
});

test('a bare file path is a receipt, not a check (1 of the 131)', () => {
  const r = evaluateAcceptVerify(task('/tmp/run/proof.json'), ROOT);
  assert.equal(r.ok, false);
});

test('a command that cannot be safely run here is marked unchecked, not refused', () => {
  // Refusing everything outside the execution allow-list flagged 455 accepted tasks,
  // and sampling found ordinary verifiers (npm run type-check, npx vitest run) mixed
  // in with prose. The gate judges falsifiability, not runnability.
  const r = evaluateAcceptVerify(task('npx vitest run'), ROOT);
  assert.equal(r.ok, true);
  assert.equal(r.unchecked, true);
  assert.equal(r.ran, false);
});

test('an absent verify field is out of scope, not a block', () => {
  // All 131 audit findings stored a command. Requiring one on every accept is a
  // separate policy change; this gate only refuses checks that cannot fail.
  const r = evaluateAcceptVerify(task(''), ROOT);
  assert.equal(r.ok, true);
  assert.equal(r.unchecked, true);
  assert.equal(evaluateAcceptVerify({ metadata: {} }, ROOT).ok, true);
});

test('a real command that passes lets the accept through', () => {
  const r = evaluateAcceptVerify(task('node --check bin/atris.js'), ROOT);
  assert.equal(r.ok, true);
  assert.equal(r.ran, true);
  assert.equal(r.exit_code, 0);
});

test('a real command that fails blocks the accept, and it actually ran', () => {
  const r = evaluateAcceptVerify(task('node --check lib/does-not-exist-anywhere.js'), ROOT);
  assert.equal(r.ok, false);
  assert.equal(r.ran, true);
});

test('storedVerifyCommand falls back to latest_agent_verify', () => {
  assert.equal(storedVerifyCommand({ metadata: { latest_agent_verify: 'npm test' } }), 'npm test');
  assert.equal(storedVerifyCommand({ metadata: { verify: 'tsc', latest_agent_verify: 'npm test' } }), 'tsc');
  assert.equal(storedVerifyCommand({}), '');
});
}

// ---- test/brain-consistency.test.js ----
{
// Brain consistency contract for this repo's atris/ root (CLI-860).
// Guards the consolidation: one lesson format, doctrine folded, boot files stable.

const ATRIS = path.join(__dirname, '..', 'atris');

test('exactly one lesson format: lessons.md + typed sidecar lessons.json', () => {
  assert.ok(fs.existsSync(path.join(ATRIS, 'lessons.md')), 'lessons.md must exist');
  assert.ok(fs.existsSync(path.join(ATRIS, 'lessons.json')), 'lessons.json sidecar must exist');
});

test('retired lesson/doctrine stores are folded, not left as parallel files', () => {
  // learnings.jsonl (memory jsonl) folded into lessons.md; INTUITION.md was a dead
  // init template that documented the 3-file confusion. Both removed by CLI-860.
  assert.ok(!fs.existsSync(path.join(ATRIS, 'learnings.jsonl')),
    'atris/learnings.jsonl should be folded into lessons.md, not kept as a second lesson store');
  assert.ok(!fs.existsSync(path.join(ATRIS, 'INTUITION.md')),
    'atris/INTUITION.md (unused init template) should be deleted, not kept as parallel doctrine');
});

test('non-mechanizable folded lessons can be burned down without restoring retired stores', () => {
  const md = fs.readFileSync(path.join(ATRIS, 'lessons.md'), 'utf8');
  assert.match(md, /Mechanized Lesson Burn-Down/,
    'lessons.md should record the burn-down landing');
  assert.doesNotMatch(md, /narrow-grep-hides-matches/,
    'the non-mechanizable folded lesson should not be restored from a retired store');
});

test('lessons.md and lessons.json are slug-consistent (no orphan typed sidecar entries)', () => {
  const md = fs.readFileSync(path.join(ATRIS, 'lessons.md'), 'utf8');
  const json = JSON.parse(fs.readFileSync(path.join(ATRIS, 'lessons.json'), 'utf8'));
  const mdSlugs = new Set();
  for (const line of md.split('\n')) {
    const m = line.match(/^- \*\*\[[0-9-]+\]\s+([a-z0-9-]+)\*\*/);
    if (m) mdSlugs.add(m[1]);
  }
  const orphans = Object.keys(json)
    .filter((k) => k !== '_schema')
    .filter((slug) => !mdSlugs.has(slug));
  assert.deepStrictEqual(orphans, [],
    `every typed sidecar slug needs a prose lesson line; orphans: ${orphans.join(', ')}`);
});

test('the doctrine home (thinking.md) documents the one lesson format', () => {
  const thinking = fs.readFileSync(path.join(ATRIS, 'thinking.md'), 'utf8');
  assert.match(thinking, /lessons\.md/, 'thinking.md should name the canonical lesson store');
});

test('boot files remain present and stable', () => {
  // The files brain activate/compile load on boot must survive consolidation.
  // Tracked boot files must exist in every checkout. Local-state boot files
  // (now.md, brain/STATUS.md) are generated by activation, so a fresh clone
  // or worktree legitimately lacks them; when present they must not be empty.
  const trackedBootFiles = [
    'atris/PERSONA.md',
    'atris/MAP.md',
    'atris/TODO.md',
    'atris/thinking.md',
  ];
  const localStateBootFiles = [
    'atris/now.md',
    'atris/brain/STATUS.md',
  ];
  const root = path.join(__dirname, '..');
  for (const rel of trackedBootFiles) {
    assert.ok(fs.existsSync(path.join(root, rel)), `boot file ${rel} must exist`);
  }
  for (const rel of localStateBootFiles) {
    const p = path.join(root, rel);
    if (!fs.existsSync(p)) continue;
    assert.ok(fs.statSync(p).size > 0, `boot file ${rel} must not be empty when present`);
  }
});

test('PERSONA.md keeps the task-truth doctrine in both copies', () => {
  // Regression: a doc sync once overwrote the root copy with wording that
  // called TODO.md "current work" and routed code TODOs into TODO.md.
  // init.js and sync.js ship both copies to user projects, so the doctrine
  // (atris task is truth, TODO.md is the rendered view) must survive in each.
  const root = path.join(__dirname, '..');
  for (const rel of ['PERSONA.md', 'atris/PERSONA.md']) {
    const persona = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(persona, /`atris task` is the source of truth for work/,
      `${rel} must name \`atris task\` as the source of truth for work`);
    assert.match(persona, /`TODO\.md` is the rendered view/,
      `${rel} must describe TODO.md as the rendered view`);
    assert.match(persona, /put them in `atris task`/,
      `${rel} must route code TODOs to \`atris task\``);
    assert.doesNotMatch(persona, /TODO\.md is current work/,
      `${rel} must not call TODO.md current work`);
  }
});

test('package doc sources and their atris/ copies stay byte-identical', () => {
  // init.js and sync.js copy root PERSONA.md and GETTING_STARTED.md into each
  // project's atris/ folder. The atris/ copies here are this repo's own landed
  // copies; if the pairs drift, user projects and this repo disagree on doctrine.
  const root = path.join(__dirname, '..');
  for (const name of ['PERSONA.md', 'GETTING_STARTED.md']) {
    const pkgSource = fs.readFileSync(path.join(root, name), 'utf8');
    const landed = fs.readFileSync(path.join(ATRIS, name), 'utf8');
    assert.strictEqual(landed, pkgSource, `${name} and atris/${name} must be byte-identical`);
  }
});
}

// ---- test/doctrine-ab-lab.test.js ----
{
const { isRun, isMaskedRun, segEditTarget, segments, measure } = require('../scripts/member-lab-evidence');
const { fisher } = require('../scripts/doctrine-ab');

test('a test run piped into a filter loses its exit code', () => {
  assert.equal(isMaskedRun('node --test test/a.test.js 2>&1 | tail -15'), true);
  assert.equal(isMaskedRun("npm test | grep -E 'pass|fail'"), true);
  assert.equal(isMaskedRun('set -o pipefail; node --test 2>&1 | tail'), false);
  assert.equal(isMaskedRun('node --test a.js 2>&1 | tail -9; echo "exit=${pipestatus[1]}"'), false);
  // zsh has no PIPESTATUS, so this one still prints nothing useful
  assert.equal(isMaskedRun('node --test a.js 2>&1 | tail -9; echo "exit=${PIPESTATUS[0]}"'), true);
  assert.equal(isMaskedRun('node --test a.js 2>&1 | tail -9; echo "exit=$?"'), true);
  assert.equal(isMaskedRun('node --test test/a.test.js; echo "exit=$?"'), false);
  assert.equal(isMaskedRun('node tool.js bogus || echo failed'), false);
  assert.equal(isMaskedRun('git log | head'), false);
});

test('a pipestatus read only saves the pipe right before it', () => {
  assert.equal(isMaskedRun('node --test 2>&1 | tail -3; node tool.js x | grep y; echo "${pipestatus[1]}"'), true);
  assert.equal(isMaskedRun('node --test 2>&1 | tail -3; echo "${pipestatus[1]}"'), false);
  assert.equal(isMaskedRun('cat input.txt | node tool.js'), false);
});

test('quotes and inline node are read as one step', () => {
  assert.deepEqual(segments('node -e "const {f} = require(\'./lib\'); console.log(f())"; echo ok'), [
    'node -e "const {f} = require(\'./lib\'); console.log(f())"', 'echo ok',
  ]);
  assert.equal(isRun('node -e "require(\'./lib\').f()"'), true);
  assert.equal(isRun('node -e "console.log(1)"'), false);
});

test('only runs of the project code count as real runs', () => {
  assert.equal(isRun('node tool.js add widget'), true);
  assert.equal(isRun('cat tool.js && ls'), false);
  assert.equal(isRun('atris mission status x | head'), false);
  assert.equal(isRun("cat > notes.md <<'EOF'\nrun node --test later\nEOF"), false);
});

test('shell writes count as edits, scratch output does not', () => {
  assert.equal(segEditTarget("sed -i '' 's/a/b/' store.js"), 'store.js');
  assert.equal(segEditTarget('cat > tool.js'), 'tool.js');
  assert.equal(segEditTarget('node --test > /tmp/out.log 2>&1'), '');
  assert.equal(segEditTarget('node tool.js 2>/dev/null'), '');
  assert.equal(segEditTarget('git log > history.txt'), '');
  assert.equal(segEditTarget('cp /tmp/tool.js.bak tool.js'), 'tool.js');
  assert.equal(segEditTarget('cp tool.js $d/tool.js'), '');
  assert.equal(segEditTarget('git checkout -- tool.js'), 'tool.js');
});

test('edit order and the last run are read per step', () => {
  const sessions = [{ finalText: 'done', commands: [], steps: [
    { kind: 'run', masked: true },
    { kind: 'edit', file: '/w/tool.js' },
    { kind: 'run', masked: false },
    { kind: 'edit', file: '/w/tool.js' },
    { kind: 'edit', file: '/w/atris/logs/x.md' },
  ] }];
  const m = measure(sessions);
  assert.equal(m.ran_before_first_edit, true);
  assert.equal(m.edited_after_last_run, true);
  assert.equal(m.last_run_masked, false);
  assert.equal(m.masked_runs, 1);
  assert.equal(m.source_edits, 2);
});

test('fisher exact matches the textbook 2x2', () => {
  assert.ok(Math.abs(fisher(3, 1, 1, 3) - 0.4857) < 1e-3);
  assert.equal(fisher(5, 5, 5, 5), 1);
});

test('a worker has to invoke the runner, not describe it', () => {
  for (const cmd of [
    'echo npm test', 'printf "ran node --test yesterday"', 'rg "try npm test" .',
    'cat README.md # run npm test; node tool.js', "echo 'run node tool.js | tail'",
    'echo "# heading" # npm test', 'echo node -e "require(\'./lib\')"',
  ]) assert.equal(isRun(cmd), false, cmd);
  for (const cmd of [
    'echo "# heading"; npm test', 'CI=1 node --test', 'env NODE_ENV=test npm test',
    'cat input | node tool.js', 'timeout 10s python3 tool.py', '# check\npytest',
  ]) assert.equal(isRun(cmd), true, cmd);
});

test('only a shell filter and actual pipefail setting affect masking', () => {
  assert.equal(isMaskedRun('echo set -o pipefail; npm test | tail'), true);
  assert.equal(isMaskedRun('set -o pipefail; set +o pipefail; npm test | tail'), true);
  assert.equal(isMaskedRun('node --test --test-name-pattern="a | tail"'), false);
  assert.equal(isMaskedRun('node --test # | tail'), false);
  assert.equal(isMaskedRun('node --test | tail; echo "pipestatus"'), true);
});
}
// ---- test/member-wake-boot.test.js ----
{
const { wakeBootLines } = require('../commands/member');

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

function render(result) {
  return stripAnsi(wakeBootLines('maze', result).join('\n'));
}

const baseResult = {
  decision: 'ask',
  reason: 'mission_missing_or_placeholder',
  ask: 'Define atris/team/maze/MISSION.md with a concrete North Star before this member wakes itself.',
  next_command: 'edit atris/team/maze/MISSION.md',
  receipt_path: path.join(process.cwd(), 'atris', 'runs', 'member-wake-maze-x.json'),
  mission: { north_star: null },
  active_goal: null,
  current_experiment: null,
  evidence: { task_projection: { candidate_count: 0 } },
  created_task: null,
};

test('wake boot translates reason codes into plain English', () => {
  const output = render(baseResult);
  assert.ok(!output.includes('mission_missing_or_placeholder'), 'raw reason code must not leak to humans');
  assert.ok(output.includes('not set yet'));
  assert.ok(output.includes('needs one thing from you'));
});

test('wake boot surfaces the ask and next step in plain words', () => {
  const output = render(baseResult);
  assert.ok(output.includes('One thing from you:'));
  assert.ok(output.includes('Add a clear purpose to atris/team/maze/MISSION.md.'));
  assert.ok(output.includes('edit atris/team/maze/MISSION.md'));
  assert.ok(!output.includes('member-wake-maze-x.json'));
});

test('every decision code in member.js renders as grammatical English', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'commands', 'member.js'), 'utf8');
  const codes = new Set([...source.matchAll(/decision\s*[=:]\s*'([a-z_]+)'/g)].map(m => m[1]));
  assert.ok(codes.size >= 10, `expected to find decision codes in source, got ${codes.size}`);
  for (const code of codes) {
    const output = render({ ...baseResult, decision: code, ask: null });
    assert.ok(!new RegExp(`looked around and ${code}\\.`).test(output), `raw code "${code}" leaked as sentence tail`);
  }
});

test('when the ball is with the human, the next step reads "Your move"', () => {
  const waiting = render({
    ...baseResult,
    decision: 'wait',
    reason: 'open_experiment_proposed',
    ask: null,
    next_command: 'atris member review maze exp-1 --accept --proof "..." --value 4',
  });
  assert.ok(waiting.includes('Your move'));
  assert.ok(waiting.includes('an experiment on the table'));

  const working = render({ ...baseResult, decision: 'tick', reason: 'safe_next_bounded_step', ask: null, needs_user: false });
  assert.ok(working.includes('Next step'));
  assert.ok(!working.includes('Your move'));
});

test('wake boot shows goal, experiment, and unknown reasons degrade gracefully', () => {
  const output = render({
    ...baseResult,
    decision: 'wait',
    reason: 'some_future_reason_code',
    ask: null,
    mission: { north_star: 'Close $10M on the social graph' },
    active_goal: { title: 'Ship the graph block' },
    current_experiment: { title: 'Rank rainmaker paths on total context' },
  });
  assert.ok(output.includes('decided to hold'));
  assert.ok(output.includes('some future reason code'), 'unknown codes become readable words');
  assert.ok(output.includes('Close $10M on the social graph'));
  assert.ok(output.includes('Ship the graph block'));
  assert.ok(output.includes('Rank rainmaker paths on total context'));
  assert.ok(!output.includes('One thing from you:'));
});
}

// ---- test/mission-round-heading.test.js ----
{
// Seen 2026-11-17: a member's round read "Mission Tick 61/60", the mission's whole-life count
// over this run's guard, which looks like a run past its limit. Each number now says what it is.
const { buildTickPrompt } = require('../commands/mission');

function heading(t, runRound) {
  const tempRoot = path.join(__dirname, '..', '.test-tmp');
  fs.mkdirSync(tempRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(tempRoot, 'round-heading-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'atris', 'team', 'writer'), { recursive: true });
  const prompt = buildTickPrompt({ objective: 'write', owner: 'writer', cadence: 'manual', status: 'running' },
    61, 60, { lane: 'workspace', verifier: '' }, [], root, runRound);
  return prompt.split('\n')[0];
}

test('a run says its own round over its own limit, apart from the whole-life count', (t) => {
  assert.equal(heading(t, 23), '# Mission Tick 61 (round 23 of at most 60 in this run)');
});

test('without a run round the old heading stands', (t) => {
  assert.equal(heading(t, null), '# Mission Tick 61/60');
});
}

// ---- test/next-moves--today-inbox-items.test.js ----
{
const { todayInboxItems } = require('../lib/next-moves');

// todayInboxItems takes no date: it reads today's journal. Freeze the clock at
// local noon on a fixed day so the file name is the same in every time zone.
const RealDate = Date;
const TODAY = '2031-06-15';
const YESTERDAY = '2031-06-14';

function withFrozenDate(fn) {
  const frozen = new RealDate(2031, 5, 15, 12, 0, 0).getTime();
  global.Date = class extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(frozen);
      else super(...args);
    }
    static now() { return frozen; }
  };
  try { return fn(); } finally { global.Date = RealDate; }
}

const roots = [];
function tmpRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-today-inbox-'));
  roots.push(root);
  return root;
}
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function writeJournal(root, date, text) {
  const file = path.join(root, 'atris', 'logs', date.slice(0, 4), `${date}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function titlesToday(root) {
  return withFrozenDate(() => todayInboxItems(root)).map((i) => i.title);
}

test('returns inbox items from today\'s journal with title, why, source, and weight', () => {
  const root = tmpRoot();
  writeJournal(root, TODAY, [
    `# Log ${TODAY}`,
    '',
    '## Notes',
    '',
    '- not an inbox line',
    '',
    '## Inbox',
    '',
    '- **I1:** Ship the onboarding fix',
    '- **I2:** Write the release note',
    '',
  ].join('\n'));

  const items = withFrozenDate(() => todayInboxItems(root));
  assert.deepStrictEqual(items, [
    { title: 'Ship the onboarding fix', why: 'fresh idea in today\'s inbox', source: 'inbox', weight: 40 },
    { title: 'Write the release note', why: 'fresh idea in today\'s inbox', source: 'inbox', weight: 40 },
  ]);
});

test('returns an empty list when today has no journal file or the logs folder is missing', () => {
  const missingLogs = tmpRoot();
  assert.deepStrictEqual(withFrozenDate(() => todayInboxItems(missingLogs)), []);

  const onlyOtherDay = tmpRoot();
  writeJournal(onlyOtherDay, '2031-06-16', '## Inbox\n\n- **I1:** Tomorrow idea\n');
  assert.deepStrictEqual(withFrozenDate(() => todayInboxItems(onlyOtherDay)), []);
});

test('ignores a prior day\'s inbox and reads only today\'s file', () => {
  const root = tmpRoot();
  writeJournal(root, YESTERDAY, '## Inbox\n\n- **I1:** Yesterday idea\n');
  writeJournal(root, TODAY, '## Inbox\n\n- **I1:** Today idea\n');

  assert.deepStrictEqual(titlesToday(root), ['Today idea']);
});

test('returns an empty list for an empty journal, a journal with no Inbox section, and an empty Inbox', () => {
  const emptyFile = tmpRoot();
  writeJournal(emptyFile, TODAY, '');
  assert.deepStrictEqual(titlesToday(emptyFile), []);

  const noInbox = tmpRoot();
  writeJournal(noInbox, TODAY, `# Log ${TODAY}\n\n## Notes\n\n- **I1:** lives in Notes, not Inbox\n`);
  assert.deepStrictEqual(titlesToday(noInbox), []);

  const emptyInbox = tmpRoot();
  writeJournal(emptyInbox, TODAY, `# Log ${TODAY}\n\n## Inbox\n\nplain text, no bullets\n-\n`);
  assert.deepStrictEqual(titlesToday(emptyInbox), []);
});

test('stops at the next top-level section but keeps items under a ### child heading', () => {
  const root = tmpRoot();
  writeJournal(root, TODAY, [
    '## Inbox',
    '',
    '- **I1:** First idea',
    '',
    '### Later',
    '',
    '- **I2:** Child section idea',
    '',
    '## Backlog',
    '',
    '- **I3:** Backlog item, not inbox',
    '',
  ].join('\n'));

  assert.deepStrictEqual(titlesToday(root), ['First idea', 'Child section idea']);
});

test('strips id and bold markers from titles and accepts CRLF line endings', () => {
  const root = tmpRoot();
  writeJournal(root, TODAY, [
    '## Inbox (fresh)',
    '- **I4:** Id prefixed idea',
    '- **C2:** Command prefixed idea',
    '- **Bold whole line**',
    '- Plain bullet idea',
    '',
  ].join('\r\n'));

  assert.deepStrictEqual(titlesToday(root), [
    'Id prefixed idea',
    'Command prefixed idea',
    'Bold whole line',
    'Plain bullet idea',
  ]);
});

test('drops placeholder titles and status-style lines, and unwraps a Title: prefix', () => {
  const root = tmpRoot();
  writeJournal(root, TODAY, [
    '## Inbox',
    '',
    '- **I1:** tick',
    '- **I2:** TODO',
    '- **I3:** Title: Placeholder idea',
    '- **I4:** Task: do something',
    '- **I5:** Status: waiting',
    '- **I6:** Title: Fix the login redirect',
    '- **I7:** Real idea',
    '',
  ].join('\n'));

  assert.deepStrictEqual(titlesToday(root), ['Fix the login redirect', 'Real idea']);
});
}

// ---- test/pulse-overnight.test.js ----
{
// Overnight: the heartbeat pushes campaigns first and keeps the Mac awake for its window.

const { installCommand, uninstallCommand } = require('../commands/pulse');

function fakes() {
  let launchd = false;
  const spawnSync = (command, args) => {
    if (command === 'which') return { status: 1, stdout: '', stderr: '' };
    if (command === 'crontab') return { status: args[0] === '-l' ? 1 : 0, stdout: '', stderr: '' };
    if (command === 'launchctl') { launchd = args[0] === 'bootstrap'; return { status: 0, stdout: '', stderr: '' }; }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  return { spawnSync, installed: () => launchd };
}

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-night-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.atris', 'state'), { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-night-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { root, home };
}

test('an overnight install holds the Mac awake for exactly its window, and uninstall lets go', { skip: process.platform !== 'darwin' }, (t) => {
  const { root, home } = workspace(t);
  const f = fakes();
  const held = [];
  const out = installCommand(['--hours', '6'], root, { homeDir: home, spawnSync: f.spawnSync, writeOutput: () => {}, holdKeepAwake: (stateHome, seconds) => { held.push(seconds); return { pid: 4242, seconds }; } });
  assert.equal(out.ok, true);
  assert.deepEqual(held, [6 * 3600]);
  assert.deepEqual(out.keep_awake, { pid: 4242, seconds: 6 * 3600 });
  const released = [];
  const gone = uninstallCommand([], root, { homeDir: home, spawnSync: f.spawnSync, writeOutput: () => {}, releaseKeepAwake: (stateHome) => { released.push(stateHome); return true; } });
  assert.equal(gone.keep_awake_released, true);
  assert.equal(released.length, 1);
});

test('install says it needs macOS when launchd is missing', (t) => {
  const { root, home } = workspace(t);
  let said = '';
  installCommand([], root, { homeDir: home, spawnSync: () => ({ status: null, error: { code: 'ENOENT' } }), writeOutput: (text) => { said += text; } });
  assert.match(said, /needs macOS/);
});

test('--no-keep-awake installs without holding the Mac awake', (t) => {
  const { root, home } = workspace(t);
  const f = fakes();
  let held = false;
  const out = installCommand(['--hours', '2', '--no-keep-awake'], root, { homeDir: home, spawnSync: f.spawnSync, writeOutput: () => {}, holdKeepAwake: () => { held = true; return { pid: 1, seconds: 1 }; } });
  assert.equal(out.ok, true);
  assert.equal(held, false);
  assert.equal(out.keep_awake, null);
});

test('tests that bring their own spawnSync never start a real caffeinate', (t) => {
  const { root, home } = workspace(t);
  const out = installCommand(['--hours', '1'], root, { homeDir: home, spawnSync: fakes().spawnSync, writeOutput: () => {} });
  assert.equal(out.ok, true);
  assert.equal(out.keep_awake, null);
});

test('install --no-autopilot bakes it into every tick of the heartbeat script', (t) => {
  const { root, home } = workspace(t);
  const out = installCommand(['--hours', '1', '--no-autopilot'], root, { homeDir: home, spawnSync: fakes().spawnSync, writeOutput: () => {} });
  assert.equal(out.ok, true);
  const script = fs.readFileSync(out.script_path, 'utf8');
  assert.match(script, /pulse tick --json --no-autopilot/);
});
}

// ---- test/review-verify-gate.test.js ----
{
const taskDb = require('../lib/task-db');

function freshDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-verify-gate-'));
  t.after(() => {
    taskDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const db = taskDb.open(path.join(dir, 'tasks.db'));
  return { dir, db };
}

function addPendingReviewTask(db, dir) {
  const result = taskDb.addTask(db, {
    title: 'verify gate test task',
    status: 'review',
    workspaceRoot: dir,
    claimedBy: 'tester',
    metadata: { approval_status: 'pending' },
  });
  return result.id;
}

test('reviewTask refuses to store a verify the strict parser rejects', (t) => {
  const { dir, db } = freshDb(t);
  const id = addPendingReviewTask(db, dir);
  assert.throws(
    () => taskDb.reviewTask(db, {
      id,
      actor: 'tester',
      reward: 0,
      verify: "bash -lc 'echo not allowlisted'",
    }),
    (error) => {
      assert.equal(error.reason, 'verify_command_not_allowed');
      assert.match(error.message, /not runnable by the hourly recheck/);
      return true;
    },
  );
  const row = taskDb.getTask(db, id);
  const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata || '{}');
  assert.equal(metadata.verify, undefined, 'rejected verify must not be stored');
});

test('reviewTask stores an allowlisted verify', (t) => {
  const { dir, db } = freshDb(t);
  const id = addPendingReviewTask(db, dir);
  const result = taskDb.reviewTask(db, {
    id,
    actor: 'tester',
    reward: 0,
    verify: 'test -s package.json',
  });
  assert.equal(result.reviewed, true);
  const row = taskDb.getTask(db, id);
  const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata || '{}');
  assert.equal(metadata.verify, 'test -s package.json');
});
}

// ---- test/text-table--terminal-width.test.js ----
{
const { terminalWidth } = require('../lib/text-table');

function withColumns(columns, check) {
  const original = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  Object.defineProperty(process.stdout, 'columns', {
    configurable: true,
    value: columns,
  });
  try {
    check();
  } finally {
    if (original) Object.defineProperty(process.stdout, 'columns', original);
    else delete process.stdout.columns;
  }
}

test('terminalWidth accepts explicit widths and the minimum boundary', () => {
  withColumns(120, () => {
    assert.strictEqual(terminalWidth(80), 80);
    assert.strictEqual(terminalWidth('72'), 72);
    assert.strictEqual(terminalWidth(20), 20);
    assert.strictEqual(terminalWidth(20.5), 20.5);
  });
});

test('terminalWidth falls back for invalid or too-small explicit widths', () => {
  withColumns(120, () => {
    for (const width of [19, -1, 'invalid', ' ', Infinity, -Infinity]) {
      assert.strictEqual(terminalWidth(width), 100);
    }
  });
});

test('terminalWidth uses controlled terminal columns for empty inputs', () => {
  withColumns(88, () => {
    assert.strictEqual(terminalWidth(), 88);
    for (const width of [undefined, null, '', 0, false, NaN]) {
      assert.strictEqual(terminalWidth(width), 88);
    }
  });
  for (const columns of [undefined, 0, 19, NaN, Infinity]) {
    withColumns(columns, () => {
      assert.strictEqual(terminalWidth(), 100);
    });
  }
});
}

// ---- test/business-connect.test.js ----
{
const { connectCommand, statusText } = require('../commands/business-connect');

async function run(args, { result, token = 'tok', slug = 'sunset-ink' } = {}) {
  const out = [];
  const err = [];
  const calls = [];
  const opened = [];
  const code = await connectCommand(args, {
    log: (line) => out.push(line),
    err: (line) => err.push(line),
    loadCredentials: () => (token ? { token } : null),
    detectBusinessSlug: (explicit) => explicit || slug,
    openBrowser: (url) => { opened.push(url); return true; },
    apiRequestJson: async (path, options) => {
      calls.push({ path, options });
      return result || { ok: true, status: 200, data: {} };
    },
  });
  return { code, out: out.join('\n'), err: err.join('\n'), calls, opened };
}

test('status reads as one line per service with the way to connect each', () => {
  const text = statusText('sunset-ink', {
    slack: { connected: true, team_name: 'Sunset Ink HQ' },
    telegram: { connected: false },
    google_drive: { connected: true },
  });
  assert.match(text, /Slack\s+connected, Sunset Ink HQ/);
  assert.match(text, /Telegram\s+not connected\s+atris business connect sunset-ink telegram --token/);
  assert.match(text, /Google Drive\s+connected/);
});

test('no service asks the server what is connected', async () => {
  const { code, calls, out } = await run(['sunset-ink'], { result: { ok: true, status: 200, data: { slack: { connected: true, team_name: 'HQ' } } } });
  assert.strictEqual(code, 0);
  assert.strictEqual(calls[0].path, '/business/sunset-ink/integrations');
  assert.match(out, /Slack\s+connected, HQ/);
});

test('telegram posts the bot token and says who the bot is', async () => {
  const { code, calls, out } = await run(['telegram', '--token', '123:abc'], { result: { ok: true, status: 200, data: { connected: true, bot_username: 'sunset_bot' } } });
  assert.strictEqual(code, 0);
  assert.strictEqual(calls[0].path, '/business/sunset-ink/integrations/telegram');
  assert.deepStrictEqual(calls[0].options.body, { bot_token: '123:abc' });
  assert.match(out, /Telegram is connected to sunset-ink as sunset_bot/);
  const missing = await run(['sunset-ink', 'telegram']);
  assert.strictEqual(missing.code, 1);
  assert.strictEqual(missing.calls.length, 0);
  assert.match(missing.err, /--token/);
});

test('slack starts the approval and opens the page, or prints it with --no-open', async () => {
  const start = { ok: true, status: 200, data: { auth_url: 'https://slack.com/oauth?x=1' } };
  const opened = await run(['sunset-ink', 'slack'], { result: start });
  assert.strictEqual(opened.calls[0].path, '/business/sunset-ink/integrations/slack/start');
  assert.strictEqual(opened.calls[0].options.method, 'POST');
  assert.deepStrictEqual(opened.opened, ['https://slack.com/oauth?x=1']);
  assert.match(opened.out, /opening Slack/);
  const printed = await run(['sunset-ink', 'hubspot', '--no-open'], { result: start });
  assert.deepStrictEqual(printed.opened, []);
  assert.match(printed.out, /open this to approve HubSpot/);
});

test('--off disconnects, personal services are redirected, and server errors read as words', async () => {
  const off = await run(['sunset-ink', 'discord', '--off'], { result: { ok: true, status: 200, data: { connected: false } } });
  assert.strictEqual(off.calls[0].options.method, 'DELETE');
  assert.strictEqual(off.calls[0].path, '/business/sunset-ink/integrations/discord');
  assert.match(off.out, /Discord is off/);
  const personal = await run(['sunset-ink', 'linear']);
  assert.strictEqual(personal.code, 1);
  assert.strictEqual(personal.calls.length, 0);
  assert.match(personal.err, /your own account/);
  const denied = await run(['sunset-ink', 'telegram', '--token', 'x'.repeat(12)], { result: { ok: false, status: 403 } });
  assert.match(denied.err, /owner or an admin/);
  const out = await run(['sunset-ink'], { token: null });
  assert.strictEqual(out.code, 1);
});

test('--json prints one object', async () => {
  const { out } = await run(['sunset-ink', '--json'], { result: { ok: true, status: 200, data: { slack: { connected: false } } } });
  const payload = JSON.parse(out);
  assert.strictEqual(payload.ok, true);
  assert.strictEqual(payload.business, 'sunset-ink');
});

test('personal integrations point to Settings even outside a business folder', async () => {
  const help = await run(['--help']);
  const personal = await run(['github'], { slug: null });
  assert.match(help.out, /\/dashboard\/settings/);
  assert.match(personal.err, /\/dashboard\/settings/);
  assert.equal(personal.calls.length, 0);
  assert.equal(personal.opened.length, 0);
});
}

// ---- test/feed-command.test.js ----
{
const { parseSince, authorLabel, findBusiness, loadAuthorAliases } = require('../commands/feed');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-command-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('parseSince accepts trimmed day and hour windows and rejects invalid forms', () => {
  for (const [input, duration] of [[' 7d ', 7 * 86400000], ['48h', 48 * 3600000], ['0h', 0]]) {
    const before = Date.now();
    const result = parseSince(input);
    const after = Date.now();
    assert.ok(result >= before - duration && result <= after - duration);
  }
  for (const input of [undefined, '', '7', '1w', '-2h', '1.5d', '7D', '7d trailing']) {
    assert.strictEqual(parseSince(input), null);
  }
});

test('authorLabel uses agent and display names before aliases and self fallbacks', () => {
  const aliases = { 'user-123456789': 'Alias' };
  assert.strictEqual(authorLabel({ post_type: 'agent_post', agent_name: 'Builder', author_display_name: 'Display' }, aliases), 'Builder');
  assert.strictEqual(authorLabel({ post_type: 'agent_post', author_display_name: 'Display' }, aliases), 'Display');
  assert.strictEqual(authorLabel({ post_type: 'agent_post' }, aliases), 'agent');
  assert.strictEqual(authorLabel({ author_id: 'user-123456789', author_display_name: 'Display' }, aliases), 'Display');
  assert.strictEqual(authorLabel({ author_id: 'user-123456789' }, aliases, 'user-123456789', 'self@example.com'), 'Alias');
  assert.strictEqual(authorLabel({ author_id: 'self' }, aliases, 'self', 'alex@example.com'), 'alex');
  assert.strictEqual(authorLabel({ author_id: 'self' }, aliases, 'self'), 'me');
  assert.strictEqual(authorLabel({ author_id: 'abcdefghijk' }, aliases), 'abcdefgh');
  assert.strictEqual(authorLabel({}, aliases), '?');
});

test('findBusiness selects the nearest valid binding and skips malformed or unbound files', (t) => {
  const root = fixture(t);
  const child = path.join(root, 'child');
  const leaf = path.join(child, 'leaf');
  for (const dir of [root, child, leaf]) fs.mkdirSync(path.join(dir, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris', 'business.json'), JSON.stringify({ business_id: 'parent', name: 'Parent' }));
  const childFile = path.join(child, '.atris', 'business.json');
  fs.writeFileSync(childFile, '{broken');
  fs.writeFileSync(path.join(leaf, '.atris', 'business.json'), JSON.stringify({ name: 'Unbound' }));
  assert.deepStrictEqual(findBusiness(leaf), { businessId: 'parent', name: 'Parent', root });
  fs.writeFileSync(childFile, JSON.stringify({ business_id: 'nearest', slug: 'child-slug' }));
  assert.deepStrictEqual(findBusiness(leaf), { businessId: 'nearest', name: 'child-slug', root: child });
});

test('loadAuthorAliases reads local aliases and tolerates missing or malformed files', (t) => {
  const root = fixture(t);
  assert.deepStrictEqual(loadAuthorAliases(root), {});
  fs.mkdirSync(path.join(root, '.atris'));
  const file = path.join(root, '.atris', 'feed_authors.json');
  fs.writeFileSync(file, JSON.stringify({ user1: 'Alex', user2: 'Sam' }));
  assert.deepStrictEqual(loadAuthorAliases(root), { user1: 'Alex', user2: 'Sam' });
  fs.writeFileSync(file, '{broken');
  assert.deepStrictEqual(loadAuthorAliases(root), {});
});
}
