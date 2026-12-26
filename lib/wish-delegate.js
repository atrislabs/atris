'use strict';

const fs = require('fs');
const { createHash } = require('crypto');
const { isDeepStrictEqual } = require('util');
const { acquireFileLock } = require('./file-lock');
const path = require('path');
const { BACKEND_ROOT_HINT, resolveBackendRoot } = require('../utils/backend-root');
const { getLogPath, ensureLogDirectory, createLogFile, addInboxIdea } = require('./file-ops');
const { resolveFunctionalOwner } = require('./functional-owner');
const { buildMissionRoom, writeMissionRoomReceipt } = require('./mission-room');
const {
  resolveDefaultVerifier,
  verifierBudgetWarning,
} = require('./default-verifier');
const { detectDesignContext, isFrontendWish } = require('./wish-design');
const { delegateTask } = require('../commands/task');
const {
  startMission,
  spawnMissionDriver,
  missionRunnerNeedsLiveSession,
  listMissions,
  listWorktreeRollupMissions,
  pingMission,
  findActiveTwinMission,
  TWIN_ACTIVE_STATUSES,
} = require('../commands/mission');
const {
  appendWishRecord,
  eventAnswers,
  improveWishes,
  latestWishEventMap,
  nextWishNumber,
  readJsonLines,
  readWishEvents,
  wishHistory,
  readWishes,
  stampIso,
  wishId,
  wishLessonsBrief,
} = require('./wish-store');
const {
  recordMatchesRef,
  shortRecordLabel,
  shortRecordRef,
} = require('./short-name');
const {
  WAITING_INPUT_STATUSES,
  WISH_MISSION_RUNNER,
  WISH_SWEEP_LIMIT,
  analyzeWishParts,
  auditWish,
  deriveVerifyPlan,
  inferBudgetTier,
  quoteText,
  sharesMeaningfulWords,
  validateEngineOverride,
  verifyOutcomeText,
  wishBodyText,
} = require('./wish-audit');
const { isConfirmQuestion, readConfirmAnswer } = require('./wish-confirm');

const METRIC_OPS = { '>=': '--gte', '<=': '--lte', '==': '--eq', '>': '--gt', '<': '--lt' };
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const IMPLICIT_ANSWER_STALE_MS = HOUR_MS;
const WISH_LIST_RECENT_DAYS = 7;
const REVIEW_WORD_SCORES = new Map([
  ['great', 5],
  ['love it', 5],
  ['perfect', 5],
  ['good', 4],
  ['nice', 4],
  ['fine', 3],
  ['ok', 3],
  ['meh', 3],
  ['weak', 2],
  ['bad', 1],
  ['wrong', 1],
]);
const LABEL_SUPERLATIVE_WORDS = new Set([
  'amazing',
  'awesome',
  'best',
  'better',
  'clearest',
  'easiest',
  'fastest',
  'friendliest',
  'good',
  'great',
  'greatest',
  'nicest',
  'perfect',
  'smartest',
]);
const LABEL_SUPERLATIVE_PATTERN = Array.from(LABEL_SUPERLATIVE_WORDS).join('|');
const MAKE_ME_SUPERLATIVE_RE = new RegExp(`\\bmake\\s+me\\s+(?=(?:the\\s+)?(?:${LABEL_SUPERLATIVE_PATTERN})\\b)`, 'ig');

// "stripe.active_subs>=10" -> { metric, op, target, flag, expression }.
function parseMetricExpression(text) {
  const raw = String(text || '').trim();
  const match = raw.match(/^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*(>=|<=|==|>|<)\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) {
    return { ok: false, message: `Invalid --metric "${raw}": expected <metric><op><number> with op one of >=, >, <=, <, == (example: stripe.active_subs>=10).` };
  }
  const [, metric, op, target] = match;
  return { ok: true, expression: `${metric}${op}${target}`, metric, op, target, flag: METRIC_OPS[op] };
}

// Wire to backend/scripts/metric_verify.py: exits 0 when the metric meets
// target and prints a JSON line with value + proof_uri.
function metricVerifierCommand(parsed, workspace) {
  const backend = resolveBackendRoot(workspace);
  if (!backend) throw new Error(BACKEND_ROOT_HINT);
  const quoted = `'${backend.replace(/'/g, `'\\''`)}'`;
  return `cd ${quoted} && venv/bin/python backend/scripts/metric_verify.py ${parsed.metric} ${parsed.flag} ${parsed.target}`;
}

const MISSION_TERMINAL_STATUSES = new Set(['complete', 'stopped']);
const WISH_CLOSED_FOR_STEER = new Set(['complete', 'completed', 'captured_no_mission']);
const DESIGN_BRIEF_INSTRUCTIONS = [
  'read these before writing any ui code',
  'follow the design skill rules and the theme',
  'run the design gate before claiming done',
];

function withRoot(root, fn) {
  const previous = process.cwd();
  if (root && previous !== root) process.chdir(root);
  try {
    return fn();
  } finally {
    if (process.cwd() !== previous) process.chdir(previous);
  }
}

function captureWishToJournal(text, root = process.cwd()) {
  if (!fs.existsSync(path.join(root, 'atris'))) {
    fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  }
  ensureLogDirectory();
  const { logFile, dateFormatted } = getLogPath();
  if (!fs.existsSync(logFile)) createLogFile(logFile, dateFormatted);
  const inboxId = addInboxIdea(logFile, text);
  return { logFile, inbox_id: inboxId };
}

function machineRecord(wish, status, audit, extra = {}) {
  const record = {
    wish_id: wish.id,
    status,
    task_id: extra.task_id || null,
    mission_id: extra.mission_id || null,
    engine: extra.engine || (audit && audit.executor ? audit.executor.id : null),
    budget: audit ? audit.budget : (extra.budget || null),
    questions: audit ? audit.questions : (extra.questions || []),
  };
  const requestedEngine = extra.requested_engine || (audit && audit.requested_engine);
  const engineFallbackReason = extra.engine_fallback_reason || (audit && audit.engine_fallback_reason);
  if (requestedEngine) record.requested_engine = requestedEngine;
  if (engineFallbackReason) record.engine_fallback_reason = engineFallbackReason;
  if (Array.isArray(extra.warnings) && extra.warnings.length) record.warnings = extra.warnings;
  return record;
}

function engineAuditFields(audit) {
  const fields = {};
  if (audit && audit.requested_engine) fields.requested_engine = audit.requested_engine;
  if (audit && audit.engine_fallback_reason) fields.engine_fallback_reason = audit.engine_fallback_reason;
  return fields;
}

function wishDelegationEngine(audit, options = {}) {
  if (options.engine) return String(options.engine);
  if (audit && audit.requested_engine && audit.executor && audit.executor.id) return audit.executor.id;
  return WISH_MISSION_RUNNER;
}

function buildDesignBrief(designContext) {
  if (!designContext || !designContext.hasDesign) return null;
  const paths = Array.isArray(designContext.briefPaths)
    ? designContext.briefPaths.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  if (!paths.length) return null;
  return {
    title: 'design brief',
    paths,
    audit_command: designContext.auditCommand || null,
    instructions: DESIGN_BRIEF_INSTRUCTIONS,
    lines: [
      'design brief',
      ...paths.map((briefPath) => `- ${briefPath}`),
      ...DESIGN_BRIEF_INSTRUCTIONS.map((instruction) => `- ${instruction}`),
      ...(designContext.auditCommand ? [`- design gate: ${designContext.auditCommand}`] : []),
    ],
  };
}

function appendDesignBriefNote(note, designBrief) {
  if (!designBrief) return;
  note.push('', 'design brief:');
  for (const briefPath of designBrief.paths) note.push(`- ${briefPath}`);
  for (const instruction of designBrief.instructions) note.push(`- ${instruction}`);
  if (designBrief.audit_command) note.push(`- design gate: ${designBrief.audit_command}`);
}

function designVerifyPlan(designContext) {
  return {
    command: designContext.auditCommand,
    outcome: 'the design gate passes',
    status: 'design',
  };
}

// "#8 haiku loop" -> "#8: haiku loop" so replies read like a person naming the wish.
function wishTitle(wish) {
  return wishLabel(wish).replace(/^(#\d+)\s+/, '$1: ');
}

// One question at a time, always ending with how to answer it.
function printQuestion(wish, question) {
  console.log(`Got it: ${quoteText(wish.text || '')}.`);
  console.log(String(question || 'What should be different when this wish comes true?'));
  if (isConfirmQuestion(question) && Number.isSafeInteger(wish.n)) {
    console.log(`Answer with: atris wish answer '#${wish.n}' "your answer"`);
  } else console.log('Answer with: atris wish answer "your words"');
}

function printGranted(text, audit, options = {}) {
  const verifyPlan = options.verifyPlan || deriveVerifyPlan(text);
  const subject = String(text || '').trim().replace(/[.!?]+/g, '').replace(/\s+/g, ' ').toLowerCase();
  const change = options.attachedToExistingFlight
    ? `i attached ${quoteText(subject)} to work already in flight`
    : `i started work on ${quoteText(subject)}`;
  const proof = verifyPlan.status === 'needs-review'
    ? 'after you judge the result i show you'
    : `when ${String(verifyOutcomeText(verifyPlan)).trim().replace(/[.!?]+$/, '').toLowerCase()}`;
  console.log(`${change}, and we will know it worked ${proof}.`);
}

function findActiveWishFlight(wish, objective, owner, root) {
  const wishId = String(wish && wish.id || '').trim();
  const wishFlight = wishId && [
    ...listMissions(root),
    ...listWorktreeRollupMissions(root),
  ].find((mission) => (
    TWIN_ACTIVE_STATUSES.has(mission.status)
    && (mission.wish_id === wishId || mission.metadata?.wish_id === wishId)
  ));
  return wishFlight || findActiveTwinMission(objective, owner, root);
}

function latestMissionStatus(root, missionId) {
  if (!missionId) return '';
  try {
    const mission = listMissions(root).find((row) => row.id === missionId);
    return mission ? String(mission.status || '') : '';
  } catch {
    return '';
  }
}

// Everything the operator sees maps to five plain words:
// working / done / stuck / waiting on you / new. Storage values stay unchanged.
function operatorStatus(wish, root = process.cwd()) {
  const status = String(wish.status || '');
  if (WAITING_INPUT_STATUSES.has(status)) return 'waiting on you';
  if (status === 'builder') return 'waiting on you';
  if (status === 'complete' || status === 'completed') return 'done';
  if (status === 'delegated' || status === 'decomposed') {
    const missionStatus = latestMissionStatus(root, wish.mission_id);
    if (missionStatus === 'complete') return 'done';
    if (missionStatus === 'stopped' || missionStatus === 'blocked') return 'stuck';
    if (missionStatus === 'paused' || missionStatus === 'ready') return 'waiting on you';
    if (missionStatus) return 'working';
    if (Array.isArray(wish.out_of_scope_parts) && wish.out_of_scope_parts.length) return 'stuck';
    return 'working';
  }
  return 'new';
}

function reviewedMarker(wish) {
  return wish && (wish.reviewed || (Array.isArray(wish.reviews) && wish.reviews.length)) ? ' [reviewed]' : '';
}

function wishHasReview(wish) {
  return !!(wish && (wish.reviewed || (Array.isArray(wish.reviews) && wish.reviews.length)));
}

function wishLabel(wish, options = {}) {
  const text = wishLabelText(wish);
  const wordLimit = options.wordLimit || wishLabelWordLimit(text);
  return shortRecordLabel(wish, text, { wordLimit });
}

function wishLabelText(wish) {
  return String(wish && (wish.text || wish.task_text || wish.id) || '')
    .replace(MAKE_ME_SUPERLATIVE_RE, 'make ')
    .replace(/\bever\b/ig, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function wishLabelWordLimit(text) {
  const words = String(text || '')
    .toLowerCase()
    .match(/[a-z0-9][a-z0-9']*/g) || [];
  const index = words.findIndex((word) => LABEL_SUPERLATIVE_WORDS.has(word));
  if (index < 0) return 3;
  const after = words.slice(index + 1).filter((word) => !['a', 'an', 'the'].includes(word));
  return after.length >= 2 ? 4 : 3;
}

function wishRef(wish) {
  return shortRecordRef(wish);
}

function wishMatchesRef(wish, ref) {
  return recordMatchesRef(wish, ref);
}

function answerWishMatchesRef(wish, ref) {
  if (wishMatchesRef(wish, ref)) return true;
  return !!(wish && wish._answer_parent && wishMatchesRef(wish._answer_parent, ref));
}

function openWishes(root = process.cwd()) {
  return readWishes(root).filter((wish) => ['needs_input', 'waiting_input', 'delegated', 'decomposed', 'complete', 'builder', 'captured', 'captured_no_mission'].includes(String(wish.status || '')));
}

function parseWishTime(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : null;
}

function latestWishMoveTime(wish) {
  const times = [
    wish && wish.updated_at,
    wish && wish.completed_at,
    wish && wish.verified_at,
    wish && wish.dispatched_at,
    wish && wish.ts,
    wish && wish.first_ts,
    wish && wish.latest_review && wish.latest_review.ts,
    wish && wish.latest_steer && wish.latest_steer.ts,
  ].map(parseWishTime).filter((time) => time !== null);
  return times.length ? Math.max(...times) : null;
}

function shippedWish(wish, root = process.cwd()) {
  if (!wish || !wish.id) return false;
  const status = String(wish.status || '').trim();
  const verifyStatus = String(wish.verify_status || '').trim();
  if (status === 'complete' || status === 'completed') return true;
  if (['verified', 'passed', 'success'].includes(verifyStatus)) return true;
  return status === 'delegated' && latestMissionStatus(root, wish.mission_id) === 'complete';
}

function shippedWishTime(wish) {
  const status = String(wish && wish.status || '').trim();
  const verifyStatus = String(wish && wish.verify_status || '').trim();
  const fields = status === 'complete' || status === 'completed'
    ? ['completed_at', 'updated_at', 'ts', 'verified_at', 'dispatched_at', 'first_ts']
    : (['verified', 'passed', 'success'].includes(verifyStatus)
      ? ['verified_at', 'updated_at', 'ts', 'completed_at', 'dispatched_at', 'first_ts']
      : ['completed_at', 'verified_at', 'updated_at', 'ts', 'dispatched_at', 'first_ts']);
  return fields.map((field) => parseWishTime(wish && wish[field])).find((time) => time !== null) ?? null;
}

function staleUnreviewedShippedWish(wish, root = process.cwd(), now = Date.now()) {
  if (!shippedWish(wish, root) || wishHasReview(wish)) return false;
  const shippedAt = shippedWishTime(wish);
  return shippedAt !== null && now - shippedAt >= DAY_MS;
}

function listStatus(wish, root = process.cwd(), now = Date.now()) {
  if (staleUnreviewedShippedWish(wish, root, now)) return 'done, needs your review';
  return operatorStatus(wish, root);
}

function listedWishes(root = process.cwd(), options = {}) {
  const all = options.all === true;
  const wishes = openWishes(root);
  if (all) return { visible: wishes, resting: [] };
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const cutoff = now - (WISH_LIST_RECENT_DAYS * DAY_MS);
  const visible = [];
  const resting = [];
  wishes.forEach((wish) => {
    const status = operatorStatus(wish, root);
    const movedAt = latestWishMoveTime(wish);
    if (status === 'working' || status === 'waiting on you' || (movedAt !== null && movedAt >= cutoff)) {
      visible.push(wish);
    } else {
      resting.push(wish);
    }
  });
  return { visible, resting };
}

function printList(root = process.cwd(), options = {}) {
  const { visible, resting } = listedWishes(root, options);
  const total = visible.length + resting.length;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (!total) {
    console.log('No open wishes.');
    return 0;
  }
  visible.forEach((wish, index) => {
    // The list is a human catch-up surface: give the label enough words to
    // carry the wish's meaning (the 3-word handle stays for say/close refs).
    console.log(`${index + 1}. ${wishLabel(wish, { wordLimit: 12 })} - ${listStatus(wish, root, now)}${reviewedMarker(wish)}`);
  });
  if (resting.length) {
    console.log(`${resting.length} older ${resting.length === 1 ? 'wish is' : 'wishes are'} resting. See ${resting.length === 1 ? 'it' : 'them'} with atris wish list --all`);
  }
  return 0;
}

function actorName() {
  return process.env.ATRIS_AGENT_ID || process.env.USER || 'operator';
}

function shortText(value, width = 52) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= width) return text;
  return text.slice(0, Math.max(0, width - 3)).trimEnd() + '...';
}

function renderAlignedTable(headers, rows) {
  const widths = headers.map((header, index) => {
    const rowWidth = rows.reduce((max, row) => Math.max(max, String(row[index] || '').length), 0);
    return Math.max(String(header).length, rowWidth);
  });
  const renderRow = (row) => row.map((cell, index) => String(cell || '').padEnd(widths[index])).join('  ').trimEnd();
  const separator = widths.map((width) => '-'.repeat(width)).join('  ');
  return [renderRow(headers), separator, ...rows.map(renderRow)].join('\n');
}

function latestReview(wish) {
  if (wish && wish.latest_review) return wish.latest_review;
  const reviews = Array.isArray(wish && wish.reviews) ? wish.reviews : [];
  return reviews.length ? reviews[reviews.length - 1] : null;
}

function reviewColumn(wish) {
  const review = latestReview(wish);
  if (!review) return '-';
  const score = review.review_score === undefined || review.review_score === null ? 'n/a' : String(review.review_score);
  return `reviewed/${score}`;
}

function printBoard(root = process.cwd()) {
  const wishes = readWishes(root);
  if (!wishes.length) {
    console.log('No wishes.');
    return 0;
  }
  const rows = wishes.map((wish) => [
    wishLabel(wish),
    shortText(wish.text || wish.task_text || ''),
    operatorStatus(wish, root),
    wish.engine || wish.requested_engine || '-',
    wish.verify_status || '-',
    reviewColumn(wish),
  ]);
  console.log(renderAlignedTable(['wish', 'text', 'status', 'engine', 'verify_status', 'review'], rows));
  return 0;
}

function reviewNudgeWishes(root = process.cwd()) {
  return readWishes(root).filter((wish) => {
    if (!wish || !wish.id) return false;
    if (wishHasReview(wish)) return false;
    if (!shippedWish(wish, root)) return false;
    return !staleUnreviewedShippedWish(wish, root);
  });
}

function printReviewNudges(root = process.cwd()) {
  const wishes = reviewNudgeWishes(root);
  if (!wishes.length) return 0;
  console.log('Wishes ready for review:');
  wishes.forEach((wish) => {
    console.log(`- ${wishLabel(wish)}: atris wish review ${wishRef(wish)} "<one sentence>"`);
  });
  return 0;
}

function scorecardText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function readWishReviewRewardRows(root = process.cwd()) {
  const backend = resolveBackendRoot(root);
  if (!backend) return [];
  const file = path.join(backend, '.atris', 'state', 'scorecards.jsonl');
  return readJsonLines(file).filter((row) => {
    const haystack = `${scorecardText(row.source)} ${scorecardText(row.feedback)}`;
    return /wish_review/i.test(haystack);
  });
}

function averageReviewScore(reviews) {
  const scores = reviews
    .filter((review) => review.review_score !== undefined && review.review_score !== null && String(review.review_score).trim() !== '')
    .map((review) => Number(review.review_score))
    .filter((score) => Number.isFinite(score));
  if (!scores.length) return 'n/a';
  const value = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function reviewLine(review) {
  const score = review.review_score === undefined || review.review_score === null ? 'n/a' : String(review.review_score);
  const day = String(review.ts || '').slice(0, 10) || 'unknown-date';
  return `${day} score=${score} ${review.wish_id || 'unknown'} ${shortText(review.review_text || '', 80)}`.trim();
}

function printRewards(root = process.cwd()) {
  const reviews = readWishEvents(root).filter((event) => event && event.kind === 'review');
  if (!resolveBackendRoot(root)) console.error(BACKEND_ROOT_HINT);
  const rewardRows = readWishReviewRewardRows(root);
  console.log(`reviews count: ${reviews.length}`);
  console.log(`avg score: ${averageReviewScore(reviews)}`);
  console.log('last 5 review lines:');
  const lastFive = reviews.slice(-5);
  if (!lastFive.length) console.log('- none');
  else lastFive.forEach((review) => console.log(`- ${reviewLine(review)}`));
  console.log(`reward rows found: ${rewardRows.length}`);
  return 0;
}

function reviewableWish(wish) {
  const status = String(wish && wish.status || '').trim();
  // decomposed = split into delegated part-missions; work is in flight or
  // landed, so it is as reviewable as a directly delegated wish.
  return status === 'delegated' || status === 'decomposed' || status === 'complete' || status === 'completed';
}

function wishReviewTime(wish, fallback) {
  const parsed = Date.parse(wish.completed_at || wish.dispatched_at || wish.ts || wish.first_ts || '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

function latestReviewableWish(wishes) {
  let latest = null;
  let latestTime = -Infinity;
  wishes.forEach((wish, index) => {
    if (!reviewableWish(wish)) return;
    const time = wishReviewTime(wish, index);
    if (time >= latestTime) {
      latest = wish;
      latestTime = time;
    }
  });
  return latest;
}

function looksLikeWishId(value) {
  return /^wish[-_]/i.test(String(value || '').trim());
}

function reviewWordKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[.!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function reviewWordScore(value) {
  const key = reviewWordKey(value);
  return REVIEW_WORD_SCORES.has(key) ? REVIEW_WORD_SCORES.get(key) : null;
}

function resolveReviewTarget(root, ref) {
  const wishes = readWishes(root);
  if (!wishes.length) {
    return { ok: false, message: 'No wishes to review yet.' };
  }
  if (!ref || ref === 'latest') {
    const latest = latestReviewableWish(wishes);
    if (!latest) return { ok: false, message: 'No delegated or completed wishes to review.' };
    return { ok: true, wish: latest };
  }
  const wish = wishes.find((row) => wishMatchesRef(row, ref));
  if (!wish) return { ok: false, message: `No wish found with id ${ref}.` };
  return { ok: true, wish };
}

function wishSteerTime(wish, fallback) {
  const parsed = Date.parse(
    wish.updated_at
      || (wish.latest_steer && wish.latest_steer.ts)
      || wish.dispatched_at
      || wish.ts
      || wish.first_ts
      || '',
  );
  return Number.isFinite(parsed) ? parsed : fallback;
}

function steerableWish(wish, root = process.cwd()) {
  if (!wish || !wish.id) return false;
  const status = String(wish.status || '').trim();
  if (WISH_CLOSED_FOR_STEER.has(status)) return false;
  const missionStatus = latestMissionStatus(root, wish.mission_id);
  return !MISSION_TERMINAL_STATUSES.has(missionStatus);
}

function latestSteerableWish(wishes, root = process.cwd()) {
  let latest = null;
  let latestTime = -Infinity;
  wishes.forEach((wish, index) => {
    if (!steerableWish(wish, root)) return;
    const time = wishSteerTime(wish, index);
    if (time >= latestTime) {
      latest = wish;
      latestTime = time;
    }
  });
  return latest;
}

function resolveSteerTarget(root, ref) {
  const wishes = readWishes(root);
  if (!wishes.length) {
    return { ok: false, message: 'No wishes to steer yet.' };
  }
  if (!ref || ref === 'latest') {
    const latest = latestSteerableWish(wishes, root);
    if (!latest) return { ok: false, message: 'No open wishes to steer.' };
    return { ok: true, wish: latest };
  }
  const wish = wishes.find((row) => wishMatchesRef(row, ref));
  if (!wish) return { ok: false, message: `No wish found with id ${ref}.` };
  return { ok: true, wish };
}

function liveLinkedMission(root, missionId) {
  if (!missionId) return null;
  try {
    const mission = listMissions(root).find((row) => row.id === missionId);
    if (!mission || MISSION_TERMINAL_STATUSES.has(String(mission.status || ''))) return null;
    return mission;
  } catch {
    return null;
  }
}

function deliverSteerToMission(wish, note, root, from) {
  const mission = liveLinkedMission(root, wish.mission_id);
  if (!mission) return null;
  return withRoot(root, () => pingMission([mission.id, note, '--from', from], { silent: true }));
}

function sayWish(positionals, root = process.cwd()) {
  const parts = positionals.slice(1).map(String).filter((value) => value.trim());
  if (!parts.length) {
    console.error('wish say needs a note.');
    return 2;
  }
  const wishes = readWishes(root);
  const isKnownRef = (value) => value === 'latest' || wishes.some((wish) => wishMatchesRef(wish, value)) || looksLikeWishId(value);
  let targetRef = 'latest';
  let noteParts = parts;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (parts.length > 1 && isKnownRef(last)) {
    targetRef = last;
    noteParts = parts.slice(0, -1);
  } else if (parts.length > 1 && isKnownRef(first)) {
    targetRef = first;
    noteParts = parts.slice(1);
  }
  const note = noteParts.join(' ').trim();
  if (!note) {
    console.error('wish say needs a note.');
    return 2;
  }
  const target = resolveSteerTarget(root, targetRef);
  if (!target.ok) {
    console.error(target.message);
    return 2;
  }
  const from = actorName();
  appendWishRecord(root, {
    kind: 'steer',
    wish_id: target.wish.id,
    ts: stampIso(),
    note,
    steered_by: from,
    mission_id: target.wish.mission_id || null,
  });
  const mission = deliverSteerToMission(target.wish, note, root, from);
  const suffix = mission ? ` and sent to ${mission.id}` : '';
  console.log(`Steering captured for ${quoteText(target.wish.text || target.wish.id)}${suffix}.`);
  return 0;
}

function reviewWish(positionals, root = process.cwd(), options = {}) {
  const score = { ok: true, value: options.reviewScore === undefined ? null : options.reviewScore };
  const parts = positionals.slice(1).map(String).filter((value) => value.trim());
  if (!parts.length) {
    console.error('wish review needs one sentence of feedback.');
    return 2;
  }
  let targetRef = 'latest';
  let reviewParts = parts;
  const first = parts[0];
  const wishes = readWishes(root);
  if (first === 'latest' || /^\#?\d+$/.test(first) || looksLikeWishId(first) || wishes.some((wish) => wishMatchesRef(wish, first))) {
    targetRef = first;
    reviewParts = parts.slice(1);
  }
  const reviewText = reviewParts.join(' ').trim();
  if (!reviewText) {
    console.error('wish review needs one sentence of feedback.');
    return 2;
  }
  const target = resolveReviewTarget(root, targetRef);
  if (!target.ok) {
    console.error(target.message);
    return 2;
  }
  appendWishRecord(root, {
    kind: 'review',
    wish_id: target.wish.id,
    ts: stampIso(),
    review_text: reviewText,
    review_score: score.value === null ? reviewWordScore(reviewText) : score.value,
    reviewed_by: actorName(),
  });
  console.log(`Review saved for ${quoteText(target.wish.text || target.wish.id)}. It shapes future runs once distilled into lessons.`);
  return 0;
}

function startWishDelegation(wish, audit, root, options = {}) {
  try {
    improveWishes(root, { quiet: true });
  } catch {
    // best-effort: lessons ingest must never block a wish run
  }
  const taskText = String(options.taskText || wish.text);
  const recordText = String(options.recordText || wish.text);
  const metricOption = options.metric && options.metric.ok
    ? options.metric
    : (wish.metric ? parseMetricExpression(wish.metric) : null);
  const metricPlan = metricOption && metricOption.ok ? metricOption : null;
  const frontendWish = isFrontendWish(taskText);
  const designContext = frontendWish ? detectDesignContext(root) : { hasDesign: false, briefPaths: [], auditCommand: null };
  const designBrief = frontendWish && designContext.hasDesign ? buildDesignBrief(designContext) : null;
  const suppliedVerifyPlan = options.verifyPlan || null;
  const suppliedVerifyHasCommand = !!(suppliedVerifyPlan && suppliedVerifyPlan.command);
  const userVerifyProvided = options.userVerifyProvided === true || options.verifyPlanExplicit === true;
  let verifyPlan = metricPlan
    ? { command: metricVerifierCommand(metricPlan, root), outcome: `metric ${metricPlan.expression} is met`, status: 'metric' }
    : (suppliedVerifyPlan || deriveVerifyPlan(taskText));
  if (!metricPlan && frontendWish && designContext.auditCommand && !userVerifyProvided && !suppliedVerifyHasCommand && !(verifyPlan && verifyPlan.command)) {
    verifyPlan = designVerifyPlan(designContext);
  }
  const missionVerifier = verifyPlan.command || resolveDefaultVerifier(root);
  const verifyWarning = verifierBudgetWarning(missionVerifier);
  const engine = wishDelegationEngine(audit, options);
  // The build roster can pin a model for this engine; carry it onto the
  // mission so the runner does not fall back to the engine default.
  // Its effort and time cap ride along the same way.
  const rosterPicked = Boolean(audit.executor && audit.executor.id === engine);
  const rosterModel = audit.executor && audit.executor.id === engine && audit.executor.roster_model
    ? audit.executor.roster_model
    : '';
  const now = stampIso();
  const ownerResolution = resolveFunctionalOwner({
    requestedOwner: audit.executor.id,
    title: taskText,
    tag: 'wish',
    goal: taskText,
    root,
    fallbackOwners: ['mission-lead', 'task-planner', 'architect', 'validator'],
  });
  const baseRoom = buildMissionRoom(taskText, {
    owner: ownerResolution.owner,
    root,
    ownerResolution,
    trustedRun: true,
    verifier: verifyPlan.command || '',
  });
  const routeOwner = baseRoom.member_route?.suggested_member
    || baseRoom.owner
    || ownerResolution.owner
    || 'mission-lead';
  const existingFlight = findActiveWishFlight(wish, taskText, routeOwner, root);
  if (existingFlight) {
    const flightVerifyWarning = verifierBudgetWarning(existingFlight.verifier || missionVerifier);
    const taskId = existingFlight.current_task_id || existingFlight.task_ids?.[0] || null;
    const record = {
      id: wish.id,
      ts: now,
      text: recordText,
      status: 'delegated',
      parent_id: wish.parent_id || undefined,
      dispatched_at: now,
      task_id: taskId,
      mission_id: existingFlight.id,
      engine: existingFlight.runner || engine,
      validator: audit.validator.id,
      budget: audit.budget,
      ...(metricPlan ? { metric: metricPlan.expression } : {}),
      verify: verifyPlan.command,
      verify_status: verifyPlan.status,
      verify_outcome: verifyPlan.outcome,
      ...(flightVerifyWarning ? { verify_warning: flightVerifyWarning } : {}),
      task_text: taskText,
      mission_room_receipt_path: existingFlight.mission_room_receipt_path || null,
      mission_room_name: existingFlight.mission_room_name || null,
      mission_owner: existingFlight.owner || routeOwner,
      attached_to_existing_flight: true,
      ...(designBrief ? {
        design_brief_paths: designBrief.paths,
        design_audit_command: designBrief.audit_command,
      } : {}),
      ...engineAuditFields(audit),
    };
    return {
      record,
      taskPayload: { task_id: taskId, action: 'flight_attached' },
      mission: existingFlight,
      verifyPlan,
    };
  }
  const room = {
    ...baseRoom,
    wish_id: wish.id,
    wish: {
      id: wish.id,
      text: recordText,
      task_text: taskText,
      parent_id: wish.parent_id || null,
    },
    source: {
      ...(baseRoom.source || {}),
      wish_id: wish.id,
      wish_text: recordText,
      wish_parent_id: wish.parent_id || null,
    },
    ...(designBrief ? { design_brief: designBrief } : {}),
  };
  const writtenRoom = writeMissionRoomReceipt(room, { root });
  const note = [
    `Wish: ${taskText}`,
    `Wish label: ${wishLabel(wish)}`,
    `Mission Room: ${writtenRoom.relativePath}`,
    verifyPlan.command
      ? `Verify: ${verifyPlan.command} (${verifyOutcomeText(verifyPlan)})`
      : `Verify: needs human review (${verifyPlan.outcome})`,
    `Budget: ${audit.budget}`,
  ];
  if (verifyWarning) note.push(`Verifier warning: ${verifyWarning.message.replace(/^warning:\s*/i, '')}`);
  appendDesignBriefNote(note, designBrief);
  let lessonsBlock = '';
  try {
    lessonsBlock = wishLessonsBrief(root);
  } catch {
    lessonsBlock = '';
  }
  if (lessonsBlock) note.push('', lessonsBlock);
  const noteText = note.join('\n');
  let taskPayload = null;
  const missionPayload = withRoot(root, () => {
    const missionArgs = [
      taskText,
      '--owner',
      routeOwner,
      '--runner',
      engine,
      '--budget',
      audit.budget,
      '--json',
    ];
    missionArgs.push('--verify', missionVerifier);
    return startMission(missionArgs, {
      silent: true,
      beforeMissionSave: (mission) => {
        taskPayload = delegateTask([
          taskText,
          '--to',
          routeOwner,
          '--executed-by',
          engine,
          '--tag',
          'wish',
          '--goal-objective',
          taskText,
          '--note',
          noteText,
        ], { warnOperatorTitle: false });
        return {
          ...mission,
          task_ids: Array.from(new Set([...(mission.task_ids || []), taskPayload.task_id])),
        };
      },
      missionPatch: {
          wish_id: wish.id,
          wish_text: recordText,
          mission_room_receipt_path: writtenRoom.relativePath,
          mission_room_name: writtenRoom.room?.name || null,
          source: 'wish',
          ...(rosterModel ? { model: rosterModel } : {}),
          ...(rosterPicked && audit.executor.roster_effort ? { roster_effort: audit.executor.roster_effort } : {}),
          ...(rosterPicked && audit.executor.roster_max_seconds ? { roster_max_seconds: audit.executor.roster_max_seconds } : {}),
          ...(verifyWarning ? { verifier_budget_warning: verifyWarning } : {}),
          ...(designBrief ? {
            design_brief_paths: designBrief.paths,
            design_audit_command: designBrief.audit_command,
          } : {}),
          ...(metricPlan ? { stop_condition: 'verifier green (metric target hit)' } : {}),
          metadata: {
            wish_id: wish.id,
            wish_text: recordText,
            ...(metricPlan ? { metric: metricPlan.expression } : {}),
            mission_room_receipt_path: writtenRoom.relativePath,
            mission_room_name: writtenRoom.room?.name || null,
            mission_room_owner: routeOwner,
            ...(verifyWarning ? { verifier_budget_warning: verifyWarning } : {}),
            ...(designBrief ? {
              design_brief_paths: designBrief.paths,
              design_audit_command: designBrief.audit_command,
            } : {}),
          },
        },
      });
  });
  const mission = missionPayload && missionPayload.mission ? missionPayload.mission : null;
  const reused = missionPayload && missionPayload.action === 'mission_reused';
  // A delegated wish must have a live worker, not just a filed mission. Start
  // the detached driver for any runner that can work headlessly; runners that
  // need a live session keep an honest not-started marker instead. A one-lap
  // intake is the exception: the calling lap dispatches in-process through the
  // sealed review sandbox, so a detached driver would race it with a second,
  // ungated dispatch of the same ask.
  let driver = null;
  const lapOwnsDispatch = options.oneLap === true;
  if (mission && !lapOwnsDispatch && !missionRunnerNeedsLiveSession(mission.runner) && process.env.ATRIS_WISH_NO_DRIVER !== '1') {
    driver = spawnMissionDriver(mission, root);
  }
  const workerStarted = Boolean(driver && driver.ok && (driver.pid || driver.already_running));
  const taskId = reused
    ? (mission?.current_task_id || mission?.task_ids?.[0] || null)
    : taskPayload?.task_id || null;
  const record = {
    id: wish.id,
    ts: now,
    text: recordText,
    status: 'delegated',
    parent_id: wish.parent_id || undefined,
    dispatched_at: now,
    task_id: taskId,
    mission_id: mission ? mission.id : null,
    worker_started: workerStarted,
    ...(driver && driver.pid ? { driver_pid: driver.pid } : {}),
    ...(mission && !workerStarted ? {
      worker_note: lapOwnsDispatch
        ? 'the one-lap dispatches this in-process'
        : missionRunnerNeedsLiveSession(mission.runner)
          ? `waiting for a live ${mission.runner || 'session'} to pick this up`
          : `worker did not start; run: atris mission run ${mission.id}`,
    } : {}),
    engine: reused ? (mission?.runner || engine) : engine,
    validator: audit.validator.id,
    budget: audit.budget,
    ...(metricPlan ? { metric: metricPlan.expression } : {}),
    verify: verifyPlan.command,
    verify_status: verifyPlan.status,
    verify_outcome: verifyPlan.outcome,
    ...(verifyWarning ? { verify_warning: verifyWarning } : {}),
    task_text: taskText,
    mission_room_receipt_path: reused
      ? (mission?.mission_room_receipt_path || null)
      : writtenRoom.relativePath,
    mission_room_name: reused
      ? (mission?.mission_room_name || null)
      : (writtenRoom.room?.name || null),
    mission_owner: reused ? (mission?.owner || routeOwner) : routeOwner,
    ...(reused ? { attached_to_existing_flight: true } : {}),
    ...(designBrief ? {
      design_brief_paths: designBrief.paths,
      design_audit_command: designBrief.audit_command,
    } : {}),
    ...engineAuditFields(audit),
  };
  return { record, taskPayload, mission, verifyPlan };
}

function appendDelegatedWishRecord(wish, audit, root, options = {}) {
  const { record, verifyPlan } = startWishDelegation(wish, audit, root, options);
  appendWishRecord(root, record);
  return { record, verifyPlan };
}

function delegateWish(wish, audit, root, asJson, options = {}) {
  const { record, verifyPlan } = appendDelegatedWishRecord(wish, audit, root, options);
  const payload = machineRecord(wish, 'delegated', audit, {
    task_id: record.task_id,
    mission_id: record.mission_id,
    engine: record.engine,
    ...(record.verify_warning ? { warnings: [record.verify_warning] } : {}),
  });
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else {
    printGranted(options.taskText || wish.text, audit, {
      ...options,
      verifyPlan,
      engine: record.engine,
      wish,
      attachedToExistingFlight: record.attached_to_existing_flight === true,
    });
    if (record.verify_warning) console.log(record.verify_warning.message);
  }
  return 0;
}

function captureOnlyWish(wish, audit, root, asJson) {
  const now = stampIso();
  appendWishRecord(root, {
    id: wish.id,
    ts: now,
    text: wish.text,
    status: 'captured_no_mission',
    no_mission: true,
    parent_id: wish.parent_id || undefined,
    budget: audit ? audit.budget : inferBudgetTier(wish.text),
    questions: audit ? audit.questions : [],
    ...engineAuditFields(audit),
  });
  const payload = machineRecord(wish, 'captured', audit, {
    engine: null,
    budget: audit ? audit.budget : inferBudgetTier(wish.text),
  });
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(`Got it, wish ${wishTitle(wish)}.`);
    console.log('Saved it. I will not start work until you say so.');
  }
  return 0;
}

function builderBlockingQuestions(audit) {
  return (Array.isArray(audit && audit.questions) ? audit.questions : [])
    .filter((question) => !/^Which working (builder|reviewer) should /i.test(String(question || '').trim()));
}

function builderSlice(text, audit, verifyPlan) {
  const exitCriteria = verifyPlan.status === 'derived'
    ? verifyOutcomeText(verifyPlan)
    : 'caller confirms the outcome is done';
  return {
    outcome: String(text || '').trim(),
    exit_criteria: exitCriteria,
    verify: verifyPlan.command || '<add verify command>',
    budget: audit ? audit.budget : inferBudgetTier(text),
  };
}

function printBuilderSlice(wish, slice) {
  console.log(`Builder wish: ${quoteText(wish.text)}`);
  console.log(`Outcome: ${slice.outcome}`);
  console.log(`Exit criteria: ${slice.exit_criteria}.`);
  console.log(`Verify: ${slice.verify}`);
}

function builderWish(wish, audit, root, asJson) {
  const questions = builderBlockingQuestions(audit);
  if (questions.length) return askForInput(wish, { ...audit, questions }, root, asJson, { mode: 'builder' });
  const verifyPlan = deriveVerifyPlan(wish.text);
  const slice = builderSlice(wish.text, audit, verifyPlan);
  appendWishRecord(root, {
    id: wish.id,
    ts: stampIso(),
    text: wish.text,
    status: 'builder',
    mode: 'builder',
    parent_id: wish.parent_id || undefined,
    engine: null,
    validator: audit && audit.validator ? audit.validator.id : null,
    budget: slice.budget,
    verify: verifyPlan.command,
    verify_status: verifyPlan.status,
    verify_outcome: verifyPlan.outcome,
    builder_slice: slice,
    questions: audit ? audit.questions : [],
    ...engineAuditFields(audit),
  });
  if (asJson) {
    console.log(JSON.stringify({
      wish_id: wish.id,
      status: 'builder',
      mode: 'builder',
      task_id: null,
      mission_id: null,
      engine: null,
      budget: slice.budget,
      questions: [],
      verify: verifyPlan.command,
      verify_status: verifyPlan.status,
      slice,
    }, null, 2));
  } else {
    printBuilderSlice(wish, slice);
  }
  return 0;
}

// Plain per-part reply: what started, what lives elsewhere, and one question per unclear part.
function printDecomposed(wish, parts, delegatedParts, waitingParts) {
  console.log(`Got it: ${quoteText(wish.text || '')}. It has ${parts.length} parts.`);
  delegatedParts.forEach((part) => {
    if (part.attached_to_existing_flight) {
      printGranted(part.text, null, {
        verifyPlan: {
          command: part.verify,
          outcome: part.verify_outcome,
          status: part.verify_status,
        },
        attachedToExistingFlight: true,
      });
    } else {
      console.log(`Starting now: ${part.text}.`);
    }
  });
  const ownHome = waitingParts.filter((part) => part.reason && /not in this checkout/.test(part.reason));
  const unclear = waitingParts.filter((part) => !ownHome.includes(part));
  ownHome.forEach((part) => {
    console.log(`This part lives somewhere else, so I cannot do it from here: ${part.text}.`);
  });
  unclear.forEach((part) => {
    const question = (Array.isArray(part.questions) && part.questions[0])
      || part.reason
      || 'What should be different when this part comes true?';
    console.log(`One question about "${part.text}": ${question}`);
  });
}

function decomposeWish(wish, parts, root, asJson, options = {}) {
  const delegatedParts = [];
  const waitingParts = [];
  let firstAudit = null;
  for (const part of parts) {
    if (part.waiting_reason) {
      waitingParts.push({
        part: part.part,
        text: part.text,
        status: 'waiting',
        reason: part.waiting_reason,
      });
      continue;
    }
    const audit = auditWish(part.text, root, options);
    if (!audit.ok) {
      waitingParts.push({
        part: part.part,
        text: part.text,
        status: 'waiting',
        reason: audit.questions[0] || 'needs a clearer scope',
        questions: audit.questions,
      });
      continue;
    }
    if (!firstAudit) firstAudit = audit;
    const { record, verifyPlan } = startWishDelegation(wish, audit, root, {
      taskText: part.text,
      recordText: wish.text,
      verifyPlan: options.verifyPlan || deriveVerifyPlan(part.text),
      userVerifyProvided: options.verifyPlan && options.verifyPlan.status === 'explicit',
    });
    const delegated = {
      part: part.part,
      text: part.text,
      status: 'delegated',
      task_id: record.task_id,
      mission_id: record.mission_id,
      dispatched_at: record.dispatched_at,
      budget: record.budget,
      engine: record.engine,
      verify: record.verify,
      verify_status: record.verify_status,
      verify_outcome: record.verify_outcome,
      attached_to_existing_flight: record.attached_to_existing_flight === true,
      ...engineAuditFields(audit),
    };
    delegatedParts.push(delegated);
    appendWishRecord(root, {
      ...record,
      decomposed_part: part.part,
      parts_total: parts.length,
      verify_status: verifyPlan.status,
    });
  }
  const statusParts = parts.map((part) => {
    const delegated = delegatedParts.find((item) => item.part === part.part);
    if (delegated) return { part: part.part, text: part.text, status: 'delegated' };
    const waiting = waitingParts.find((item) => item.part === part.part);
    return {
      part: part.part,
      text: part.text,
      status: 'waiting',
      reason: waiting ? waiting.reason : 'needs its own home',
    };
  });
  const firstDelegated = delegatedParts[0] || null;
  const record = {
    id: wish.id,
    ts: stampIso(),
    text: wish.text,
    status: 'decomposed',
    parent_id: wish.parent_id || undefined,
    task_id: firstDelegated ? firstDelegated.task_id : null,
    mission_id: firstDelegated ? firstDelegated.mission_id : null,
    engine: firstAudit && firstAudit.executor ? firstAudit.executor.id : null,
    validator: firstAudit && firstAudit.validator ? firstAudit.validator.id : null,
    budget: firstAudit ? firstAudit.budget : inferBudgetTier(wish.text),
    parts: statusParts,
    delegated_parts: delegatedParts,
    ...engineAuditFields(firstAudit),
    out_of_scope_parts: waitingParts
      .filter((part) => part.reason && /not in this checkout/.test(part.reason))
      .map((part) => ({ ...part, status: 'waiting' })),
    waiting_parts: waitingParts,
    ...(options.verifyPlan ? {
      verify: options.verifyPlan.command,
      verify_status: options.verifyPlan.status,
      verify_outcome: options.verifyPlan.outcome,
    } : {}),
  };
  appendWishRecord(root, record);
  const payload = {
    ...machineRecord(wish, 'decomposed', firstAudit, {
      task_id: record.task_id,
      mission_id: record.mission_id,
      engine: record.engine,
      budget: record.budget,
      questions: [],
    }),
    parts: statusParts,
    delegated_parts: delegatedParts,
    out_of_scope_parts: record.out_of_scope_parts,
  };
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else printDecomposed(wish, parts, delegatedParts, waitingParts);
  return delegatedParts.length ? 0 : 1;
}

function askForInput(wish, audit, root, asJson, extra = {}) {
  appendNeedsInputRecord(wish, audit, root, extra);
  const payload = machineRecord(wish, 'needs_input', audit);
  if (extra.mode) payload.mode = extra.mode;
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else printQuestion(wish, audit.questions[0]);
  return 1;
}

function appendNeedsInputRecord(wish, audit, root, extra = {}) {
  appendWishRecord(root, {
    id: wish.id,
    ts: stampIso(),
    text: wish.text,
    status: 'needs_input',
    parent_id: wish.parent_id || undefined,
    questions: audit.questions,
    vague: !!audit.vague,
    missing_slots: audit.missing_slots || [],
    ...extra,
    ...engineAuditFields(audit),
  });
}

function intakeQuestionSubject(question) {
  const normalized = String(question || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!normalized) return '';
  if (normalized.startsWith('which workspace, repo, file, or team member did you mean by ')) {
    return 'named-input';
  }
  const interpretationMarker = ' could mean ';
  const interpretationIndex = normalized.indexOf(interpretationMarker);
  if (interpretationIndex > 0) return `interpretation:${normalized.slice(0, interpretationIndex)}`;
  const grounded = normalized.match(/^what should be different about (.+?) when this is done\?$/);
  if (grounded) return `interpretation:${grounded[1]}`;
  if (normalized === 'what should be different when this is done?') return 'interpretation:this';
  return `question:${normalized}`;
}

function bestGuessAfterRepeatedQuestion(wish, audit, root) {
  if (!audit || audit.ok || audit.confirm || !audit.executor || !audit.validator) return audit;
  const currentQuestion = Array.isArray(audit.questions) ? audit.questions[0] : '';
  const currentSubject = intakeQuestionSubject(currentQuestion);
  if (!currentSubject) return audit;
  const priorSubjects = new Set(readWishEvents(root)
    .filter((row) => row
      && row.id === wish.id
      && WAITING_INPUT_STATUSES.has(String(row.status || ''))
      && Array.isArray(row.questions)
      && row.questions.length)
    .map((row) => intakeQuestionSubject(row.questions[0]))
    .filter(Boolean));
  if (!priorSubjects.has(currentSubject)) return audit;
  return { ...audit, ok: true, questions: [] };
}

function latestStatusFor(wish, latestEvent) {
  return String((latestEvent && latestEvent.status) || wish.status || '').trim();
}

function latestEventHasGrantAnswer(latestEvent) {
  return eventAnswers(latestEvent).length > 0;
}

function dispatchableWishReason(wish, latestEvent) {
  if (!wish || !wish.id || wish.cloud === true || wish.dispatched_at || wish.no_mission || (latestEvent && latestEvent.no_mission)) return '';
  const status = latestStatusFor(wish, latestEvent);
  if (status === 'captured') return 'captured';
  if (WAITING_INPUT_STATUSES.has(status) && latestEventHasGrantAnswer(latestEvent)) return 'answered';
  return '';
}

function waitingWishNeed(questions = []) {
  const first = (Array.isArray(questions) ? questions : [])
    .map((question) => String(question || '').trim())
    .find(Boolean) || 'Answer the open question and I will start the work.';
  if (/working builder/i.test(first)) return 'needs a working builder before it can start';
  if (/working reviewer/i.test(first)) return 'needs a working reviewer before it can start';
  if (/file or folder/i.test(first)) return 'needs the file or folder location before it can start';
  if (/workspace, repo, file, or team member/i.test(first)) return first.replace(/^Which /, 'needs the ');
  return first;
}

function waitingPartQuestion(part) {
  const questions = Array.isArray(part && part.questions) ? part.questions : [];
  return questions
    .map((question) => String(question || '').trim())
    .find(Boolean)
    || String((part && (part.question || part.reason)) || '').trim();
}

function waitingPartQuestionTs(parent, part) {
  return String((part && (part.question_ts || part.asked_at || part.ts))
    || (parent && (parent.question_ts || parent.asked_at || parent.ts))
    || '').trim();
}

function firstAnswerableWaitingPart(wish) {
  if (!wish || String(wish.status || '') !== 'decomposed') return null;
  const waitingParts = Array.isArray(wish.waiting_parts) ? wish.waiting_parts : [];
  return waitingParts.find((part) => part
    && String(part.text || '').trim()
    && waitingPartQuestion(part));
}

function decomposedPartWishId(parent, part) {
  const explicit = String((part && (part.wish_id || part.id || part.child_wish_id)) || '').trim();
  if (explicit) return explicit;
  const parentId = String((parent && parent.id) || 'wish').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  const partNumber = Number(part && part.part);
  const suffix = Number.isInteger(partNumber) && partNumber > 0 ? String(partNumber) : 'waiting';
  return `${parentId || 'wish'}-part-${suffix}`;
}

function decomposedAnswerTarget(wish, root) {
  const part = firstAnswerableWaitingPart(wish);
  if (!part) return null;
  const text = String(part.text || '').trim();
  const id = decomposedPartWishId(wish, part);
  const existing = readWishes(root).find((row) => row && row.id === id);
  const question = waitingPartQuestion(part);
  return {
    id,
    n: existing && existing.n ? existing.n : nextWishNumber(root),
    ts: waitingPartQuestionTs(wish, part) || wish.ts,
    text,
    status: 'needs_input',
    parent_id: wish.id,
    decomposed_part: part.part,
    questions: [question],
    answers: existing && Array.isArray(existing.answers) ? existing.answers : [],
    _answer_parent: wish,
    _answer_waiting_part: part,
    _answer_question_ts: waitingPartQuestionTs(wish, part) || wish.ts,
  };
}

function answerQuestionTs(wish) {
  return String((wish && wish._answer_question_ts) || (wish && wish.question_ts) || (wish && wish.asked_at) || (wish && wish.ts) || '').trim();
}

function answerQuestionAgeMs(wish, now = Date.now()) {
  const parsed = Date.parse(answerQuestionTs(wish));
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, now - parsed);
}

function answerStaleNotice(wish, now = Date.now()) {
  const ageMs = answerQuestionAgeMs(wish, now);
  if (ageMs <= IMPLICIT_ANSWER_STALE_MS) return '';
  const displayWish = (wish && wish._answer_parent) || wish;
  const number = Number(displayWish && displayWish.n);
  const ref = Number.isInteger(number) && number > 0 ? `#${number}` : wishRef(displayWish);
  const label = wishLabel(displayWish).replace(/^#\d+\s*/, '').trim();
  const hours = Math.max(1, Math.floor(ageMs / HOUR_MS));
  return `The wish waiting on you is ${ref}${label ? ` ${label}` : ''}, asked ${hours} hours ago. If you mean that one, say: atris wish answer ${ref} "your words"`;
}

function waitingOperatorWishes(root = process.cwd()) {
  const latest = latestWishEventMap(root);
  return readWishes(root)
    .filter((wish) => {
      const latestEvent = latest.get(wish.id) || wish;
      const status = latestStatusFor(wish, latestEvent);
      return WAITING_INPUT_STATUSES.has(status) && !latestEventHasGrantAnswer(latestEvent) && !wish.dispatched_at;
    })
    .map((wish) => {
      const latestEvent = latest.get(wish.id) || wish;
      const questions = Array.isArray(latestEvent.questions) ? latestEvent.questions : (wish.questions || []);
      return {
        id: wish.id,
        text: String(wish.text || '').trim(),
        questions,
        need: waitingWishNeed(questions),
        first_ts: wish.first_ts || wish.ts || latestEvent.ts || null,
      };
    });
}

// A grant can be awaiting cloud acceptance while a second CLI or the
// background sweep sees the answer in the journal. Hold only this wish,
// including the receipt write. Keep local callers synchronous.
function withWishClaim(root, wish, action) {
  const { _answer_question_ts, ...expected } = wish._answer_parent || wish;
  const key = createHash('sha256').update(String(expected.id)).digest('hex');
  const lock = acquireFileLock(path.join(root, '.atris', 'state', 'wish-' + key + '.lock'));
  if (!lock.ok) return null;
  let deferred = false;
  try {
    const current = readWishes(root).find(row => row.id === expected.id);
    if (!isDeepStrictEqual(current, expected)) return null;
    const result = action();
    if (result && typeof result.then === 'function') {
      const pending = Promise.resolve(result).finally(() => lock.release());
      deferred = true;
      return pending;
    }
    return result;
  } finally {
    if (!deferred) lock.release();
  }
}

function dispatchWishHeadlessly(wish, root, reason) {
  const auditText = reason === 'answered'
    ? [wish.text, ...(wish.answers || [])].join(' ')
    : wish.text;
  const audited = auditWish(auditText, root, { originalText: wish.text, confirmed: wish.confirmed === true });
  const audit = reason === 'answered'
    ? bestGuessAfterRepeatedQuestion(wish, audited, root)
    : audited;
  if (!audit.ok) {
    appendNeedsInputRecord(wish, audit, root);
    return {
      id: wish.id,
      status: 'waiting_on_operator',
      no_executor: !audit.executor,
      no_validator: !audit.validator,
      questions: audit.questions,
    };
  }
  // Preserve one-lap ownership through sweep/headless grant: without this,
  // a later atris wish sweep would spawn the detached mission driver and race
  // the lap's sealed in-process dispatch (CLI-1170).
  const { record } = appendDelegatedWishRecord(wish, audit, root, {
    oneLap: wish.one_lap === true,
  });
  return {
    id: wish.id,
    status: 'delegated',
    dispatched: true,
    task_id: record.task_id,
    mission_id: record.mission_id,
    engine: record.engine,
    dispatched_at: record.dispatched_at,
  };
}

function fulfillLandedWishes(root = process.cwd(), options = {}) {
  const fulfilled = [];
  try {
    const taskDb = require('./task-db');
    const db = taskDb.open(options.dbPath);
    const moves = require('./next-moves');
    const { missionLinkedTaskGate, linkedScope } = require('./mission-task-gate');
    const scope = require('./element-loop-scope').loopScope(root);
    let incomplete = false;
    const events = moves.readWishRecords(root, () => { incomplete = true; });
    if (incomplete) return [];
    let missions;
    const excluded = new Set();
    const latest = new Map();
    const terminal = new Set();
    for (const event of events) {
      const id = String(event && (event.id || event.wish_id) || '').trim();
      if (!id) continue;
      // A later partial update must not turn a remote task ID into local proof.
      if (event.cloud || event.cloud_scope !== undefined || !scope.visible(event)) excluded.add(id);
      latest.set(id, { ...event, mission_id: event.mission_id || latest.get(id)?.mission_id });
      const status = String(event.status || '').toLowerCase();
      const kind = String(event.kind || '').toLowerCase();
      if (['fulfilled', 'closed', 'complete', 'completed'].includes(status)
          || ['fulfilled', 'closed'].includes(kind)) {
        terminal.add(id);
      }
    }
    for (const [id, event] of latest) {
      if (excluded.has(id) || terminal.has(id) || event.status !== 'delegated' || typeof event.task_id !== 'string' || !event.task_id.trim()) continue;
      const task = taskDb.getTask(db, event.task_id);
      if (!task || task.status !== 'done' || !scope.visible(task)) continue;
      // A wish naming a mission has to match its current links. Never
      // substitute an older primary task for a missing or changed mission.
      let link = event;
      if (event.mission_id) {
        if (!missions) {
          const rows = moves.readMissionRecords(root, () => { incomplete = true; });
          missions = moves.latestMissionRecords(root, rows);
        }
        link = missions.get(event.mission_id);
        if (incomplete || !link || link.cloud || !scope.visible(link)) continue;
      }
      const gate = missionLinkedTaskGate(link, root, { db });
      if (!gate.ok || !gate.tasks.some(row => row.task_id === task.id && row.state === 'accepted')) continue;
      const linked = gate.tasks.map(row => taskDb.getTask(db, row.task_id));
      if (!linked.every(scope.visible) || !linkedScope([event, link, ...linked])) continue;
      const reviewAsk = `atris wish review ${id} "<your line>" [--score]`;
      const record = {
        id,
        kind: 'fulfilled',
        status: 'fulfilled',
        wish_id: id,
        task_id: event.task_id,
        mission_id: event.mission_id || null,
        ts: stampIso(),
        task_status: task.status,
        review_ask: reviewAsk,
      };
      appendWishRecord(root, record);
      terminal.add(id);
      fulfilled.push(record);
    }
  } catch {
    return [];
  }
  return fulfilled;
}

function sweepWishes(root = process.cwd(), options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : WISH_SWEEP_LIMIT;
  const fulfilledResults = fulfillLandedWishes(root, options);
  const latest = latestWishEventMap(root);
  const summary = {
    scanned: 0,
    dispatched: 0,
    fulfilled: fulfilledResults.length,
    fulfilled_results: fulfilledResults,
    capped: 0,
    waiting_on_operator: 0,
    skipped_no_executor: 0,
    results: [],
  };
  for (const wish of readWishes(root)) {
    const latestEvent = latest.get(wish.id) || wish;
    const reason = dispatchableWishReason(wish, latestEvent);
    if (!reason) continue;
    summary.scanned += 1;
    if (summary.dispatched >= limit) {
      summary.capped += 1;
      continue;
    }
    const result = withWishClaim(root, wish, () => {
      const current = latestWishEventMap(root).get(wish.id);
      if (!current || dispatchableWishReason(wish, current) !== reason) return null;
      return dispatchWishHeadlessly(wish, root, reason);
    });
    if (!result) continue;
    summary.results.push(result);
    if (result.dispatched) summary.dispatched += 1;
    if (result.no_executor) summary.skipped_no_executor += 1;
  }
  summary.waiting_on_operator = waitingOperatorWishes(root).length;
  return summary;
}

function runCapturedWish(text, root = process.cwd(), options = {}) {
  const asJson = !!options.asJson;
  const noMission = !!options.noMission;
  const builderMode = String(options.asMode || '').trim() === 'builder';
  if (options.metric?.ok && !resolveBackendRoot(root)) {
    console.error(BACKEND_ROOT_HINT);
    return 2;
  }
  let engineOverride = '';
  try {
    engineOverride = validateEngineOverride(options.engineOverride, root);
  } catch (error) {
    console.error(error.message || String(error));
    return 2;
  }
  const ts = options.ts || stampIso();
  const wish = {
    id: options.wishId || wishId(text, ts),
    n: nextWishNumber(root),
    ts,
    text,
    status: 'captured',
  };
  if (options.parentId) wish.parent_id = String(options.parentId);
  // One-lap provenance lives on the record so a later `wish answer` also
  // skips the detached driver: the lap owns dispatch in-process (80de4ae1).
  if (options.singleTask === true) wish.one_lap = true;
  if (engineOverride) wish.requested_engine = engineOverride;
  if (options.metric && options.metric.ok) wish.metric = options.metric.expression;
  captureWishToJournal(text, root);
  appendWishRecord(root, wish);
  if (typeof options.afterCapture === 'function') options.afterCapture(wish);
  const taskText = wishBodyText(text);
  const verifyPlan = options.verifyPlan || deriveVerifyPlan(text);
  const decompositionVerifyPlan = options.verifyPlan || (verifyPlan.status === 'explicit' ? verifyPlan : null);
  // A one-lap intake owns dispatch and validation policy in-process, so its
  // route must stay deterministic across machines: never interview about the
  // reviewer just because no validator binary is installed here.
  const audit = auditWish(taskText, root, { engineOverride, assumeValidator: options.singleTask === true });
  if (builderMode) return builderWish(wish, audit, root, asJson);
  const parts = options.singleTask ? null : analyzeWishParts(text, root);
  if (parts && noMission) return captureOnlyWish(wish, null, root, asJson);
  if (parts) return decomposeWish(wish, parts, root, asJson, {
    engineOverride,
    ...(decompositionVerifyPlan ? { verifyPlan: decompositionVerifyPlan } : {}),
  });
  if (!audit.ok) return askForInput(wish, audit, root, asJson);
  if (noMission) return captureOnlyWish(wish, audit, root, asJson);
  return delegateWish(wish, audit, root, asJson, {
    taskText,
    recordText: wish.text,
    oneLap: options.singleTask === true,
    ...(options.metric ? { metric: options.metric } : {}),
    verifyPlan,
    userVerifyProvided: options.userVerifyProvided === true || verifyPlan.status === 'explicit',
  });
}

function inheritedEngineOverride(parent, explicitEngineOverride = '') {
  const explicit = String(explicitEngineOverride || '').trim();
  if (explicit) return explicit;
  return String(parent && (parent.requested_engine || parent.engine_override) || '').trim();
}

function runAgainWish(positionals, root = process.cwd(), options = {}) {
  const parentId = String(positionals[1] || '').trim();
  const text = positionals.slice(2).join(' ').trim();
  if (!parentId || !text) {
    console.error('wish again needs a parent id and tweak text.');
    return 2;
  }
  const parent = readWishes(root).find((wish) => wishMatchesRef(wish, parentId));
  if (!parent) {
    console.error(`No wish found with id ${parentId}.`);
    return 2;
  }
  const ts = stampIso();
  const nextId = wishId(text, ts);
  const engineOverride = inheritedEngineOverride(parent, options.engineOverride);
  const afterCapture = options.asJson
    ? null
    : () => console.log(`Following up on wish ${wishTitle(parent)}.`);
  return runCapturedWish(text, root, {
    ...options,
    ts,
    wishId: nextId,
    parentId: parent.id,
    engineOverride,
    afterCapture,
  });
}

// The person said no to a step that spends, publishes or deletes: close the wish.
function declineWish(wish, answer, root, asJson) {
  appendWishRecord(root, {
    id: wish.id,
    n: wish.n || undefined,
    ts: stampIso(),
    text: wish.text,
    kind: 'close',
    status: 'closed',
    parent_id: wish.parent_id || undefined,
    decomposed_part: wish.decomposed_part || undefined,
    answer,
    closed_by: 'operator',
  });
  if (asJson) console.log(JSON.stringify({ wish_id: wish.id, status: 'closed' }, null, 2));
  else console.log('Okay, I did not start it.');
  return 0;
}

// A confirmation authorizes the existing wish only. A reply starting with
// "yes" can still impose a condition or describe a different action.
function standaloneApproval(answer) {
  const words = String(answer).trim().toLowerCase().replace(/[.!]+$/, '').replace(/[,\s]+/g, ' ');
  return /^(?:y|yes|yep|yeah|yup|sure|ok|okay|go ahead|go for it|do it|please do|proceed|confirmed|approved?)(?: please| go ahead| please do| proceed)?$/.test(words);
}

// Record the answer against the wish, then dispatch it or ask the next single question.
function applyAnswer(wish, answer, root, options = {}) {
  const asJson = !!options.asJson;
  const noMission = !!options.noMission;
  if (wish.metric && !resolveBackendRoot(root)) {
    console.error(BACKEND_ROOT_HINT);
    return 2;
  }
  let engineOverride = '';
  try {
    engineOverride = validateEngineOverride(options.engineOverride, root);
  } catch (error) {
    console.error(error.message || String(error));
    return 2;
  }
  const confirmReply = isConfirmQuestion((wish.questions || [])[0]) ? readConfirmAnswer(answer) : '';
  if (confirmReply === 'no') return declineWish(wish, answer, root, asJson);
  if (wish.cloud === true && !wish.cloud_scope) {
    const notice = 'The original workspace is unknown. Check cloud tasks before filing a new wish.';
    if (asJson) console.log(JSON.stringify({ ok: false, action: 'wish_origin_unknown', notice }));
    else console.error(notice);
    return 2;
  }
  if (confirmReply && (confirmReply !== 'yes' || !standaloneApproval(answer))) {
    // Do not add a rejected reply to the brief a later yes would dispatch.
    const notice = 'nothing started. say yes to the original request or no to cancel and change it.';
    if (asJson) {
      const payload = machineRecord(wish, 'needs_input', { questions: wish.questions, budget: wish.budget || null });
      console.log(JSON.stringify({ ...payload, notice }, null, 2));
    } else {
      console.log(notice);
      printQuestion(wish, wish.questions[0]);
    }
    return 1;
  }
  // The backend deduplicates per agent. A repeated --cloud flag must
  // preserve the destination even if the first response was lost.
  if (wish.cloud === true && options.cloud && options.sendToCloud) {
    if ((options.agentId && options.agentId !== wish.agent_id)
        || (options.laneExplicit && options.lane !== (wish.lane || 'fast'))) {
      const notice = 'This wish already has a cloud destination. Check existing tasks before retrying without --agent or --lane.';
      if (asJson) console.log(JSON.stringify({ ok: false, action: 'wish_destination_changed', notice }));
      else console.error(notice);
      return 2;
    }
    options = { ...options, cloudDispatch: options.sendToCloud };
  }
  const confirmed = wish.confirmed === true || confirmReply === 'yes';
  appendWishRecord(root, {
    id: wish.id,
    n: wish.n || undefined,
    ts: stampIso(),
    text: wish.text,
    status: 'needs_input',
    parent_id: wish.parent_id || undefined,
    decomposed_part: wish.decomposed_part || undefined,
    answer,
    ...(confirmed ? { confirmed: true } : {}),
  });
  const answeredWish = {
    ...wish,
    answers: [...(wish.answers || []), answer],
  };
  const auditText = [wish.text, ...(answeredWish.answers || [])].join(' ');
  // A cloud grant runs on the backend, so it never needs a local builder or
  // reviewer; only clarity questions still apply.
  // A wish that was headed for the cloud when it asked goes there once answered.
  const cloudDispatch = options.cloudDispatch || (wish.cloud === true ? options.sendToCloud : null);
  const cloudRun = typeof cloudDispatch === 'function';
  // A cloud wish is only held for the go-ahead, so a yes sends it as it stands.
  if (cloudRun && wish.cloud === true) {
    if (confirmed) return cloudDispatch(answeredWish, auditText, root);
    return askForInput(answeredWish, { questions: wish.questions }, root, asJson);
  }
  const audited = auditWish(auditText, root, {
    engineOverride, originalText: wish.text, cloudRun, confirmed,
  });
  const audit = bestGuessAfterRepeatedQuestion(answeredWish, audited, root);
  if (!audit.ok) return askForInput(answeredWish, audit, root, asJson);
  // --cloud grants hand the answered wish to the backend instead of a local
  // engine. The caller supplies the dispatcher so this file stays free of the
  // cloud client.
  if (cloudRun) {
    return cloudDispatch(answeredWish, auditText, root);
  }
  if (noMission) return captureOnlyWish(answeredWish, audit, root, asJson);
  return delegateWish(answeredWish, audit, root, asJson, { oneLap: wish.one_lap === true });
}

function sameWaitingPart(left, right) {
  if (!left || !right) return false;
  const leftPart = Number(left.part);
  const rightPart = Number(right.part);
  if (Number.isInteger(leftPart) && Number.isInteger(rightPart) && leftPart === rightPart) return true;
  return String(left.text || '').trim() === String(right.text || '').trim();
}

function markDecomposedPartAnswered(parent, part, child, root) {
  const now = stampIso();
  const questionTs = waitingPartQuestionTs(parent, part);
  const waitingParts = Array.isArray(parent.waiting_parts) ? parent.waiting_parts : [];
  const remainingWaitingParts = waitingParts
    .filter((waitingPart) => !sameWaitingPart(waitingPart, part))
    .map((waitingPart) => {
      const ts = waitingPartQuestionTs(parent, waitingPart);
      return ts ? { ...waitingPart, question_ts: ts } : waitingPart;
    });
  const answeredPart = {
    ...part,
    status: 'answered',
    child_wish_id: child.id,
    answered_at: now,
    ...(questionTs ? { question_ts: questionTs } : {}),
  };
  const parts = Array.isArray(parent.parts)
    ? parent.parts.map((row) => (sameWaitingPart(row, part)
      ? { ...row, status: 'answered', child_wish_id: child.id }
      : row))
    : undefined;
  appendWishRecord(root, {
    id: parent.id,
    n: parent.n || undefined,
    ts: now,
    text: parent.text,
    status: 'decomposed',
    parent_id: parent.parent_id || undefined,
    task_id: parent.task_id || null,
    mission_id: parent.mission_id || null,
    engine: parent.engine || null,
    validator: parent.validator || null,
    budget: parent.budget || inferBudgetTier(parent.text),
    ...(parts ? { parts } : {}),
    delegated_parts: Array.isArray(parent.delegated_parts) ? parent.delegated_parts : [],
    out_of_scope_parts: Array.isArray(parent.out_of_scope_parts) ? parent.out_of_scope_parts : [],
    waiting_parts: remainingWaitingParts,
    answered_parts: [...(Array.isArray(parent.answered_parts) ? parent.answered_parts : []), answeredPart],
  });
}

function applySelectedAnswer(wish, answer, root, options = {}) {
  const result = withWishClaim(root, wish, () => applyClaimedAnswer(wish, answer, root, options));
  if (result !== null) return result;
  const notice = 'this wish changed or is already being answered. check atris wish list before trying again.';
  if (options.asJson) console.log(JSON.stringify({ ok: false, action: 'wish_changed', wish_id: wish.id, notice }));
  else console.error(notice);
  return 2;
}

function applyClaimedAnswer(wish, answer, root, options) {
  if (wish && wish._answer_parent && wish._answer_waiting_part) {
    const child = {
      id: wish.id,
      n: wish.n,
      ts: stampIso(),
      text: wish.text,
      status: 'needs_input',
      parent_id: wish._answer_parent.id,
      decomposed_part: wish._answer_waiting_part.part,
      questions: wish.questions,
      answers: wish.answers,
    };
    const code = applyAnswer(child, answer, root, options);
    if (code !== 2) markDecomposedPartAnswered(wish._answer_parent, wish._answer_waiting_part, child, root);
    return code;
  }
  return applyAnswer(wish, answer, root, options);
}

function waitingAnswerWishes(root = process.cwd()) {
  const waiting = [];
  for (const wish of readWishes(root)) {
    if (!wish || !wish.id) continue;
    if (WAITING_INPUT_STATUSES.has(String(wish.status || '')) && !wish.dispatched_at) {
      waiting.push({
        ...wish,
        _answer_question_ts: answerQuestionTs(wish),
      });
      continue;
    }
    const decomposed = decomposedAnswerTarget(wish, root);
    if (decomposed) waiting.push(decomposed);
  }
  return waiting;
}

// Only #n and wish ids count as explicit targets here. Bare numbers stay part of
// the answer text so "3 login screens" never lands on the wrong wish.
function explicitAnswerRef(value) {
  const text = String(value || '').trim();
  return /^#\d+$/.test(text) || looksLikeWishId(text);
}

function asksApproval(wish) {
  return isConfirmQuestion(wish.questions?.[0]);
}

// List positions move when a wish closes. Quote the permanent number so a
// shell cannot treat it as a comment. Resolve duplicate numbers by full ID.
function answerRefs(root) {
  const { reserved, visible } = wishHistory(root);
  const numbers = new Map();
  for (const row of visible) {
    const n = row?.n;
    const id = row?.id || row?.wish_id;
    if (!id || !Number.isSafeInteger(n) || n <= 0) continue;
    numbers.set(n, numbers.has(n) && numbers.get(n) !== id ? null : id);
  }
  return wish => {
    const target = wish._answer_parent || wish;
    return !reserved.has(target.n) && numbers.get(target.n) === target.id ? '#' + target.n : target.id;
  };
}

function chooseWish(root, waiting, asJson) {
  const reference = answerRefs(root);
  const choices = waiting.map(wish => {
    const ref = reference(wish);
    return { wish_id: wish.id, ref, text: wish.text, question: wish.questions?.[0] };
  });
  const notice = 'choose the wish to answer. nothing changed.';
  if (asJson) console.log(JSON.stringify({ ok: false, action: 'choose_wish', notice, choices }));
  else {
    console.error(notice);
    for (const choice of choices) {
      console.error(choice.text);
      if (/^(?:#\d+|wish[-_][\w.-]+)$/.test(choice.ref)) {
        console.error(`  atris wish answer '${choice.ref}' "your answer"`);
      }
    }
  }
  return 2;
}

// atris wish answer "your words", answers the pending question of the wish
// that is waiting on you, no list numbers involved.
function answerWish(positionals, root = process.cwd(), options = {}) {
  const parts = positionals.slice(1).map(String).filter((value) => value.trim());
  if (!parts.length) {
    console.error('wish answer needs your answer in plain words.');
    return 2;
  }
  const waiting = waitingAnswerWishes(root);
  if (!waiting.length) {
    console.error('No wish is waiting on an answer.');
    return 2;
  }
  let wish = null;
  let answerParts = parts;
  let hasExplicitRef = false;
  if (parts.length > 1 && explicitAnswerRef(parts[0])) {
    hasExplicitRef = true;
    const matches = waiting.filter(row => answerWishMatchesRef(row, parts[0]));
    const exact = matches.find(row => row.id === parts[0] || row._answer_parent?.id === parts[0]);
    wish = exact || matches[0];
    if (!exact && matches.some(asksApproval) &&
        (matches.length !== 1 || answerRefs(root)(wish) !== parts[0])) {
      return chooseWish(root, waiting, options.asJson);
    }
    if (!wish) {
      console.error(`No wish waiting on an answer matches ${parts[0]}.`);
      return 2;
    }
    answerParts = parts.slice(1);
  }
  if (!wish) {
    wish = waiting.reduce((latest, row) => (String(answerQuestionTs(row)) >= String(answerQuestionTs(latest)) ? row : latest), waiting[0]);
  }
  const answer = answerParts.join(' ').trim();
  if (!answer) {
    console.error('wish answer needs your answer in plain words.');
    return 2;
  }
  if (!hasExplicitRef) {
    if ((waiting.length > 1 || wishHistory(root).hiddenPending) && (asksApproval(wish) ||
        (waiting.some(asksApproval) && readConfirmAnswer(answer) !== 'unclear'))) {
      return chooseWish(root, waiting, options.asJson);
    }
    const notice = answerStaleNotice(wish);
    if (notice) {
      console.error(notice);
      return 2;
    }
  }
  return applySelectedAnswer(wish, answer, root, options);
}

function grantWish(positionals, root = process.cwd(), options = {}) {
  const asJson = !!options.asJson;
  const number = Number(positionals[1]);
  const answer = positionals.slice(2).join(' ').trim();
  if (!Number.isInteger(number) || number <= 0 || !answer) {
    console.error('wish grant needs a list number and an answer.');
    return 2;
  }
  const waiting = listedWishes(root).visible;
  const wish = waiting[number - 1];
  if (!wish) {
    console.error('No wish is waiting at that number.');
    return 2;
  }
  if (!WAITING_INPUT_STATUSES.has(String(wish.status || ''))) {
    console.error('That wish is not waiting on an answer.');
    return 2;
  }
  if (asksApproval(wish)) {
    const pending = waitingAnswerWishes(root);
    if (pending.length !== 1 || pending[0].id !== wish.id || answerRefs(root)(wish) !== '#' + number) return chooseWish(root, pending, asJson);
  }
  const vagueFlagged = wish.vague === true
    || (Array.isArray(wish.missing_slots) && wish.missing_slots.length > 0)
    || (Array.isArray(wish.questions) && wish.questions.some((question) => /\b(different|outcome|Who is|What part)\b/i.test(String(question))));
  if (vagueFlagged && !sharesMeaningfulWords(wish.text, answer)) {
    const notice = 'This answer may be for a different wish, so I did not start it.';
    if (asJson) {
      const payload = machineRecord(wish, 'needs_input', {
        executor: null,
        budget: wish.budget || inferBudgetTier(wish.text),
        questions: wish.questions || [],
      }, {
        engine: wish.engine || null,
      });
      console.log(JSON.stringify({
        ...payload,
        mismatch: true,
        notice,
        wish_text: wish.text,
      }, null, 2));
    } else {
      console.log(`That answer sounds like a different wish, so I did not start wish ${wishTitle(wish)}.`);
      printList(root);
    }
    return 1;
  }
  return applySelectedAnswer(wish, answer, root, options);
}

module.exports = {
  REVIEW_WORD_SCORES,
  answerWish,
  captureWishToJournal,
  grantWish,
  parseMetricExpression,
  printBoard,
  printList,
  printReviewNudges,
  printRewards,
  reviewWish,
  runAgainWish,
  runCapturedWish,
  sayWish,
  startWishDelegation,
  sweepWishes,
  waitingOperatorWishes,
};
