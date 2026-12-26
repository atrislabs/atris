// Receipt evidence extraction for the human accept gate.
//
// Agent proofs are free text, but they usually name receipt files under
// atris/runs/. Validating those paths on disk turns "trust the prose" into
// "read the verifier state": the queue and accept surfaces show whether the
// receipts named in a proof exist and whether their verifiers passed. This
// informs the human gate, it never blocks it.
const fs = require('fs');
const path = require('path');

const RECEIPT_PATH_PATTERN = /(?:^|[\s"'`(])((?:atris\/runs|\.atris\/state)\/[^\s"'`),;]+\.json)/g;
const MAX_RECEIPTS = 5;

// Check every recorded verdict before trusting a summary. Some older
// receipts store the verifier on the tick and newer ones also copy the review.
function failedCheck(check) {
  return check?.passed === false || Boolean(check?.timed_out || check?.timedOut || check?.signal || check?.aborted)
    || (typeof check?.status === 'number' && check.status !== 0);
}

function failedEvidence(result) {
  const tick = result?.tick;
  return tick?.verifier_passed === false || failedCheck(tick?.referee_result)
    || [result?.verifier_result, tick?.verifier_result].some(check =>
      failedCheck(check) || failedCheck(check?.referee));
}

// A one-lap review can be copied into the flight, the task and the result.
// A passing summary cannot overrule a conflicting copy on the work itself.
function matchingSignoff(receipt) {
  const { independentSignoff } = require('./idea-gate');
  const validator = receipt.result?.validator_result;
  const builder = validator?.executor_engine;
  if (!independentSignoff(validator, builder)) return false;
  const agrees = copy => copy === undefined ||
    (independentSignoff(copy, builder) && copy.engine === validator.engine);
  if (!agrees(receipt.validator_result)) return false;
  // Legacy summaries omit the work rows. Mission and resume gates require them.
  if (receipt.ready === undefined) return true;
  if (!Array.isArray(receipt.ready) || !receipt.ready.length) return false;
  const seen = new Set();
  for (const row of receipt.ready) {
    if (!row?.task || seen.has(row.task) || row.engine !== builder || !agrees(row.validator_result)) return false;
    seen.add(row.task);
  }
  return true;
}

// Fleet writes an interim receipt before task ready records the review.
// A summary must not turn that interim file or a partial dispatch into proof.
function completeOneLapReview(receipt) {
  const { result, tasks, ready, paused } = receipt;
  if (paused !== undefined && (!Array.isArray(paused) || paused.length)) return false;
  // Older summary-only evidence has no dispatch kind or task lists.
  if (result.kind === undefined && tasks === undefined && ready === undefined) {
    return result.verifier_result?.passed === true;
  }
  const check = result.verifier_result;
  if (result.kind !== 'dispatch_review_ready' || !Array.isArray(tasks) || tasks.length !== 1
      || typeof tasks[0] !== 'string' || !tasks[0].trim()
      || !Array.isArray(ready) || ready.length !== 1 || ready[0]?.task !== tasks[0]
      || check?.passed !== true || check.status !== 0
      || typeof check.command !== 'string' || !check.command.trim()) return false;
  const row = ready[0];
  return row.review_recorded === true && !failedEvidence(row)
    && row.verifier_result?.passed === true && row.verifier_result.status === 0
    && row.verifier_result.command === check.command;
}

// Mirrors mission receipt shapes: result.passed (legacy verifier-only),
// result.verifier_result.passed (run/tick envelope), result.tick.verifier_passed.
function receiptVerifierPassed(receipt) {
  const result = receipt?.result;
  if (!result || typeof result !== 'object') return null;
  if (receipt.schema === 'atris.task_receipt.v1') {
    const { control, absent_work: probe, command } = receipt;
    if (failedCheck(result) || result.error || result.error_code || result.exit !== 0) return false;
    // The broken copy must fail the assertion. The missing-work probe
    // may be skipped, but a completed probe must fail without the work.
    if (control !== undefined && (control?.passed !== true || control.exit !== 1)) return false;
    if (probe?.can_fail === false || probe?.exit === 0) return false;
    if (probe?.probed && (probe.can_fail !== true || !Number.isInteger(probe.exit)
        || probe.exit < 1 || [126, 127].includes(probe.exit))) return false;
    if (typeof command !== 'string' || !command.trim()
        || require('./accept-verify-gate').nonFalsifyingIssue(command)) return false;
    return result.passed === true && !failedEvidence(result);
  }
  if (failedEvidence(result)) return false;
  const oneLapReview = receipt?.schema === 'atris.dispatch_receipt.v1'
    && receipt?.context?.source === 'one_lap';
  if (oneLapReview) {
    return receipt.review_only === true && result.passed === true
      && result.master_boundary_enforced === true
      && result.master_unchanged === true
      && matchingSignoff(receipt) && completeOneLapReview(receipt);
  }
  if (typeof result.passed === 'boolean') return result.passed;
  const nested = [result.verifier_result?.passed, result.tick?.verifier_passed];
  if (nested.includes(true)) return true;
  return null;
}

function receiptShowsPass(receipt) {
  const result = receipt?.result;
  const status = result?.verifier_result?.status;
  return (status == null || status === 0)
    && !receipt?.completion_gate?.forced && !receipt?.mission?.completion_gate?.forced
    && receiptVerifierPassed(receipt) === true;
}

// Without a Git tree, remember local file identities and change times.
// Don't open project files, follow links or include our own changing logs.
// A partial walk cannot prove a match. Bound the work on a large folder.
function missionFolderStamp(root) {
  const hash = require('node:crypto').createHash('sha256');
  const db = process.env.ATRIS_TASKS_DB && path.resolve(root, process.env.ATRIS_TASKS_DB);
  const taskFiles = new Set(db ? [db, db + '-wal', db + '-shm', db + '-journal'] : []);
  let remaining = 25000;
  function visit(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (--remaining < 0) return false;
      const rel = prefix + name;
      if (name === 'node_modules' || name === '.git' || rel === '.atris'
        || /^atris\/(?:runs|status|logs|TODO\.md|thinking\.md|team\/[^/]+\/(?:logs|now\.md))$/.test(rel)) continue;
      const file = path.join(dir, name);
      if (taskFiles.has(file)) continue;
      const stat = fs.lstatSync(file, { bigint: true });
      hash.update(JSON.stringify([rel, String(stat.mode), String(stat.ino)]));
      if (stat.isDirectory()) {
        if (!visit(file, rel + '/')) return false;
      } else {
        hash.update(JSON.stringify([String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]));
      }
    }
    return true;
  }
  try { return visit(root, '') ? hash.digest('hex') : null; }
  catch { return null; }
}

// A historical landing is checked against its own step. Completion also
// requires the latest receipt and any recorded Git tree to match.
function missionReceiptProblem(receipt, mission, expected = String(mission.verifier || '').trim(), root) {
  if ((receipt.schema != null && receipt.schema !== 'atris.mission_receipt.v1')
    || (mission.status === 'ready' && mission.verifier_result?.passed && !receipt.schema)) {
    return 'proof is not a mission receipt';
  }
  const commands = [receipt.verifier, receipt.result?.frozen?.verifier, receipt.result?.verifier_result?.command,
    receipt.result?.tick?.verifier_result?.command];
  if (expected && (!commands.includes(expected) || commands.some(command => command && command !== expected))) {
    return 'proof receipt used a different verifier';
  }
  const tick = receipt.result?.tick?.tick_index;
  if (mission.last_tick_index != null && tick !== mission.last_tick_index
    && (tick != null || (receipt.schema && mission.last_tick_index > 0))) {
    return 'the receipt does not match the latest mission step';
  }
  if (mission.verifier_changed_at) {
    // A check can finish after its replacement was selected.
    const changed = Date.parse(mission.verifier_changed_at);
    const started = receipt.result?.tick?.started_at;
    if (!(Date.parse(receipt.at) >= changed) || (started != null && !(Date.parse(started) >= changed))) {
      return 'proof receipt predates the verifier change';
    }
  }
  if (failedEvidence(mission) || !receiptShowsPass(receipt)) {
    return 'proof receipt does not show a passing verifier';
  }
  if (root && (receipt.git_tree || Object.hasOwn(receipt, 'dirty_stamp'))) {
    const state = require('./member-autoland').gitCodeState(root);
    if (receipt.git_tree && (!state.clean || state.tree !== receipt.git_tree)) {
      return 'the checkout no longer matches the verified code';
    }
    if (Object.hasOwn(receipt, 'dirty_stamp') && (!receipt.dirty_stamp || state.clean
      || require('./mission-code-provenance').dirtyMissionStamp(root, state) !== receipt.dirty_stamp)) {
      return 'the local changes could not be confirmed. Check again before finishing';
    }
  } else if (root && !Object.hasOwn(receipt, 'folder_stamp') && (receipt.clean === false || receipt.code_provenance?.status === 'unavailable')) {
    return 'the receipt has no record of this folder. Check again before finishing';
  }
  if (root && Object.hasOwn(receipt, 'folder_stamp')) {
    if (!receipt.folder_stamp) return 'could not check the whole folder. Use a smaller readable project and check again';
    if (receipt.folder_stamp !== missionFolderStamp(root)) return 'the project files changed. Check again before finishing';
  }
  return null;
}

// Apply the same project boundary to the dashboard, review, completion
// and resume. Resolve linked directories as well as the final file.
function readReceiptText(root, name) {
  const base = fs.realpathSync(root);
  const file = fs.realpathSync(path.resolve(root, name));
  const rel = path.relative(base, file);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)
    || !fs.statSync(file).isFile()) throw new Error('receipt unavailable in this project');
  return fs.readFileSync(file, 'utf8');
}

function checkIsolatedReview(mission, root, receiptInput, taskId, verifier) {
  const receiptPath = path.isAbsolute(receiptInput) ? path.resolve(receiptInput) : path.resolve(root, receiptInput);
  const runsRoot = path.resolve(root, 'atris', 'runs');
  if (receiptPath !== runsRoot && !receiptPath.startsWith(`${runsRoot}${path.sep}`)) {
    throw new Error('review-ready receipt must be under atris/runs');
  }
  let receipt, raw;
  try {
    raw = readReceiptText(root, receiptPath);
    receipt = JSON.parse(raw);
  } catch {
    throw new Error('review-ready receipt is missing or invalid');
  }
  if (receipt?.schema !== 'atris.dispatch_receipt.v1'
      || receipt?.review_only !== true
      || receipt?.context?.source !== 'one_lap'
      || receipt?.context?.mission_id !== mission.id
      || receipt?.result?.kind !== 'dispatch_review_ready'
      || !taskId
      || !Array.isArray(receipt.tasks)
      || !receipt.tasks.includes(taskId)) {
    throw new Error('review-ready receipt does not belong to this one-lap mission and task');
  }
  const receiptVerifier = receipt.result.verifier_result;
  if (receipt.result.passed !== true || failedEvidence(receipt.result)
      || receiptVerifier?.command !== verifier) {
    throw new Error('review-ready receipt does not contain the passing mission verifier');
  }
  if (receipt.result.master_boundary_enforced !== true || receipt.result.master_unchanged !== true) {
    throw new Error('review-ready receipt does not prove the master boundary');
  }
  if (!matchingSignoff(receipt)) {
    throw new Error('review-ready one-lap receipt does not contain an independent validator pass');
  }
  if (!completeOneLapReview(receipt)) {
    throw new Error('review-ready receipt does not contain a complete task review with the passing mission verifier');
  }
  const digest = require('node:crypto').createHash('sha256').update(raw).digest('hex');
  // Fleet names dispatches by UTC timestamp, process and sequence. A
  // later attempt supersedes the old review even if the new attempt failed.
  const original = path.basename(receiptPath);
  if (path.dirname(receiptPath) === runsRoot && /^dispatch-.*\.json$/.test(original)) {
    for (const name of fs.readdirSync(runsRoot)) {
      if (!/^dispatch-.*\.json$/.test(name) || name.localeCompare(original, 'en', { numeric: true }) <= 0) continue;
      let attempt;
      try { attempt = JSON.parse(readReceiptText(root, path.join(runsRoot, name))); }
      catch { continue; }
      if (attempt?.context?.mission_id === mission.id && Array.isArray(attempt.tasks)
          && attempt.tasks.includes(taskId)) {
        throw new Error('a later dispatch supersedes the review for this task');
      }
    }
  }
  return { receiptPath, receiptVerifier, digest, receipt };
}

// Review of an isolated change cannot be reproduced by running its
// command on the primary checkout. Keep the original task and file bound.
function hasIsolatedReview(mission) {
  return mission.verifier_result?.scope === 'isolated_worktree'
    || Boolean(mission.review_ready_at && (!mission.verifier_result || mission.review_receipt_path === mission.receipt_path));
}

function isolatedReviewGate(mission, root, { includeReceipt = false } = {}) {
  if (!mission.review_receipt_sha256 || !mission.review_task_id) {
    return { ok: false, source: 'receipt', reason: 'repeat the independent review in the isolated worktree to confirm the original task and receipt' };
  }
  try {
    const verifier = String(mission.verifier || '').trim();
    if (mission.verifier_result?.passed === true && !failedEvidence(mission)
      && verifier && mission.verifier_result.command === verifier
      && mission.receipt_path && mission.receipt_path === mission.review_receipt_path) {
      const { digest, receipt } = checkIsolatedReview(mission, root, mission.receipt_path, mission.review_task_id, verifier);
      if (digest === mission.review_receipt_sha256) {
        const gate = { ok: true, source: 'receipt', receipt_path: mission.receipt_path };
        if (includeReceipt) gate.receipt = receipt;
        return gate;
      }
    }
  } catch { /* A missing or changed review needs a new independent check. */ }
  return { ok: false, source: 'receipt', reason: 'restore the original review receipt or repeat the independent review in the isolated worktree' };
}

// Doctor and Element must judge the current ready step separately from
// earlier landings. A saved pass alone cannot certify a replacement file.
function missionReceiptHealth(mission, root, expected = String(mission.verifier || '').trim()) {
  const receipt_path = String(mission.receipt_path || '').trim();
  if (!receipt_path) return { ok: false, reason: 'missing_receipt_path' };
  let receipt;
  try { receipt = JSON.parse(readReceiptText(root, receipt_path)); }
  catch { return { ok: false, reason: 'receipt_not_found', receipt_path }; }
  if (receipt?.schema !== 'atris.mission_receipt.v1' || receipt.mission_id !== mission.id) {
    return { ok: false, reason: 'receipt_mismatch', receipt_path };
  }
  if (mission.verifier_result?.passed !== true || missionReceiptProblem(receipt, mission, expected, root)) {
    return { ok: false, reason: 'verifier_not_passed', receipt_path };
  }
  return { ok: true, reason: 'verifier_passed', receipt_path };
}

function verifiedMissionChange(root, id, mission, current) {
  if (!mission.receipt_path || mission.completion_gate?.forced) return null;
  try {
    const receipt = JSON.parse(readReceiptText(root, mission.receipt_path));
    // Keep the landing's own tick and outcome across retries, but evaluate
    // its evidence under the active verifier, even after switching back.
    if (receipt.mission_id !== id || missionReceiptProblem(receipt, {
      ...mission,
      verifier: current?.verifier ?? mission.verifier,
      verifier_changed_at: current?.verifier_changed_at ?? mission.verifier_changed_at,
    })) return null;
    const change = receipt.result?.landing?.changed;
    return typeof change === 'string' && change.trim() ? change : null;
  } catch { return null; }
}

// A forced completion means the mission's own gate said no and an operator
// overrode it. The receipt can still show a passing verifier, so the forced
// flag lives in mission state (`completion_gate.forced`); read it back here
// so the review queue shows forced work as forced, not as passing evidence.
function loadForcedMissionIds(root) {
  const forced = new Map();
  let raw;
  try {
    raw = fs.readFileSync(path.resolve(root, '.atris/state/missions.jsonl'), 'utf8');
  } catch {
    return forced;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { continue; }
    const mission = parsed?.mission && typeof parsed.mission === 'object' ? parsed.mission : parsed;
    const id = mission?.id || parsed?.mission_id;
    if (!id) continue;
    // Last record for a mission wins: an honest re-completion clears the flag.
    forced.set(id, mission?.completion_gate?.forced === true);
  }
  return forced;
}

function receiptForced(receipt, forcedMissionIds) {
  if (receipt?.completion_gate?.forced === true) return true;
  if (receipt?.mission?.completion_gate?.forced === true) return true;
  const missionId = receipt?.mission_id || receipt?.mission?.id;
  return Boolean(missionId && forcedMissionIds.get(missionId) === true);
}

function extractReceiptEvidence(proofText, root = process.cwd(), { validateReceipt, task } = {}) {
  const text = String(proofText || '');
  const found = [];
  const seen = new Set();
  const pattern = new RegExp(RECEIPT_PATH_PATTERN.source, 'g');
  let match;
  let truncated = false;
  while ((match = pattern.exec(text))) {
    const candidate = match[1];
    if (candidate.includes('*') || seen.has(candidate)) continue; // glob shorthand or duplicate
    if (found.length === MAX_RECEIPTS) { truncated = true; break; }
    seen.add(candidate);
    found.push(candidate);
  }
  if (!found.length) return null;

  const receipts = [];
  const missing = [];
  let forcedMissionIds = null;
  for (const rel of found) {
    let raw;
    try {
      raw = readReceiptText(root, rel);
    } catch {
      missing.push(rel);
      continue;
    }
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    const entry = { path: rel, exists: true, schema: parsed?.schema || null };
    const passed = receiptVerifierPassed(parsed);
    if (passed !== null) entry.verifier_passed = passed;
    if (task && parsed?.schema === 'atris.task_receipt.v1') {
      if (!task.id || parsed.task_id !== String(task.id)) entry.task_mismatch = true;
      if (entry.task_mismatch) entry.verifier_passed = false;
    }
    // A valid review proves only the task that Fleet dispatched. Older
    // files name its display ID. New ones also retain the durable task ID.
    if (task && parsed?.schema === 'atris.dispatch_receipt.v1' && parsed.context?.source === 'one_lap') {
      entry.one_lap = true;
      const ref = parsed.tasks?.[0];
      const fullId = parsed.context.task_id;
      if (!ref || (ref !== task.id && ref !== task.display_id)
          || (fullId !== undefined && fullId !== task.id)) {
        entry.task_mismatch = true;
        entry.verifier_passed = false;
      }
    }
    if (receiptChanged(task?.metadata, rel, parsed)) {
      entry.changed = true;
      entry.verifier_passed = false;
    }
    if (task?.metadata && !afterTaskReset(task.metadata, Date.parse(parsed?.at))) {
      entry.stale = true;
      entry.verifier_passed = false;
    }
    if (parsed?.mission_id) entry.mission_id = parsed.mission_id;
    if (forcedMissionIds === null) forcedMissionIds = loadForcedMissionIds(root);
    if (receiptForced(parsed, forcedMissionIds)) entry.forced = true;
    // Feed reviews bind the exact parsed evidence and add task-specific checks.
    if (validateReceipt && !validateReceipt(parsed, entry)) entry.verifier_passed = false;
    receipts.push(entry);
  }
  const anyForced = receipts.some((entry) => entry.forced === true);
  return {
    receipts,
    missing,
    any_forced: anyForced,
    ...(truncated ? { truncated: true } : {}),
    // Unknown verifier state is not proof, and a forced completion is not
    // passing evidence: every named receipt must explicitly pass, unforced.
    all_passing: !truncated && receipts.length > 0 && !missing.length && !anyForced
      && receipts.every((entry) => entry.verifier_passed === true),
  };
}

// Check the path before trusting the file's schema. A replacement could
// identify itself as a different kind of receipt with a passing result.
function receiptChanged(metadata, file, receipt) {
  const bound = metadata?.hand_in_receipt;
  if (file && bound?.path === file && (receipt?.schema !== 'atris.task_receipt.v1'
      || require('./task-receipt').receiptDigest(receipt) !== bound.digest)) return true;
  return receipt?.schema === 'atris.task_receipt.v1' && !!metadata?.work_commit
    && receipt.commit !== metadata.work_commit;
}

// A task keeps its ID across both kinds of reset. Its old files stay on disk.
function afterTaskReset(metadata, at) {
  return [metadata.human_revision_at, metadata.reopened_at].every(reset => !reset || at > Date.parse(reset));
}

// With no citation the existing command policy applies. Once a task
// cites proof, automatic approval needs the entire set to check out.
function receiptHold(evidence) {
  if (!evidence || evidence.all_passing) return null;
  if (evidence.any_forced) return 'forced_completion_needs_human';
  if (evidence.truncated) return 'receipt_limit_exceeded';
  if (evidence.missing.length) return 'receipt_missing';
  if (evidence.receipts.some(entry => entry.task_mismatch)) return 'receipt_task_mismatch';
  if (evidence.receipts.some(entry => entry.changed)) return 'receipt_changed';
  if (evidence.receipts.some(entry => entry.stale)) return 'receipt_stale';
  return 'receipt_verifier_not_passed';
}

// Resume short-circuit: when a tick already wrote its receipt but the mission
// record never advanced (interrupt between writeReceipt and saveMission), the
// next run would re-derive the same tick_index. Look up that completed receipt
// and reuse it instead of re-running the step.
function findCachedMissionStepReceipt(root, { missionId, tickIndex, verifier, verifierChangedAt } = {}) {
  const id = String(missionId || '').trim();
  const idx = Number(tickIndex);
  if (!id || !Number.isInteger(idx) || idx < 1) return null;

  const runsDir = path.resolve(root, 'atris', 'runs');
  let names;
  try {
    names = fs.readdirSync(runsDir).filter((name) => name.startsWith('mission-') && name.endsWith('.json'));
  } catch {
    return null;
  }

  let best = null;
  for (const name of names) {
    let parsed = null;
    try {
      parsed = JSON.parse(readReceiptText(root, path.join(runsDir, name)));
    } catch {
      continue;
    }
    if (!parsed || parsed.mission_id !== id) continue;
    const tick = parsed.result && parsed.result.tick;
    if (!tick || Number(tick.tick_index) !== idx) continue;
    // Only completed successful steps are safe to skip. Failed ticks stay
    // eligible for a fresh attempt on resume.
    if (tick.status !== 'ran') continue;
    const atMs = Date.parse(tick.finished_at || parsed.at || '') || 0;
    if (best && atMs < best.atMs) continue;
    best = {
      atMs,
      receipt_path: path.join('atris', 'runs', name),
      receipt: parsed,
      tick,
      verifier_result: parsed.result.verifier_result || null,
    };
  }
  if (!best) return null;
  // The worker already ran. Reuse the step without replaying its side
  // effects or letting a conflicting pass advance the mission.
  // The interrupted step may predate the current check. Compare only
  // this step, not the previous tick's verdict on the mission.
  const problem = best.verifier_result?.passed || best.tick.verifier_passed
    ? missionReceiptProblem(best.receipt, {
      last_tick_index: idx, verifier, verifier_changed_at: verifierChangedAt,
    }, undefined, root) : null;
  if (problem || receiptVerifierPassed(best.receipt) === false) {
    best.tick = { ...best.tick, verifier_passed: false };
    const check = best.verifier_result || best.tick.verifier_result;
    const review = [check?.referee, best.tick.referee_result, best.tick.verifier_result?.referee].find(failedCheck);
    best.verifier_result = { ...check, passed: false, ...(problem ? { error: problem } : {}), ...(review ? { referee: review } : {}) };
  }
  return {
    receipt_path: best.receipt_path,
    receipt: best.receipt,
    tick: best.tick,
    verifier_result: best.verifier_result,
  };
}

module.exports = {
  matchingSignoff, checkIsolatedReview, hasIsolatedReview, isolatedReviewGate,
  readReceiptText, missionReceiptHealth,
  failedCheck,
  failedEvidence,
  verifiedMissionChange,
  missionFolderStamp,
  receiptShowsPass,
  missionReceiptProblem,
  receiptChanged, afterTaskReset, extractReceiptEvidence, receiptHold,
  receiptVerifierPassed,
  findCachedMissionStepReceipt,
  RECEIPT_PATH_PATTERN,
};
