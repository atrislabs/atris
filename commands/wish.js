'use strict';

const { createHash } = require('crypto');
const { unquote } = require('../lib/arg-parser');
const { isFreshWorkspace, speakFirstMinute } = require('../lib/first-minute');
const {
  analyzeWishParts,
  auditWish,
  deriveVerifyPlan,
  inferBudgetTier,
  missingNamedInputs,
  sharesMeaningfulWords,
  verifyOutcomeText,
  withWishAnswerAuditContext,
} = require('../lib/wish-audit');
const { checkoutScope, sameCheckoutScope } = require('../lib/workspace-root');
const {
  appendWishRecord,
  improveWishes,
  nextWishNumber,
  readWishEvents,
  readWishes,
  stampIso,
  stateFile,
  wishLessonsSummary,
  wishId,
} = require('../lib/wish-store');
const {
  answerWish,
  captureWishToJournal,
  grantWish,
  printBoard,
  printList,
  printReviewNudges,
  printRewards,
  reviewWish,
  runAgainWish,
  parseMetricExpression,
  runCapturedWish,
  sayWish,
  sweepWishes,
  waitingOperatorWishes,
  REVIEW_WORD_SCORES,
} = require('../lib/wish-delegate');
const { enqueueCloudMission, VALID_CLOUD_LANES } = require('../lib/cloud-mission');
const { printWishStats } = require('../lib/wish-stats');
const { confirmQuestion } = require('../lib/wish-confirm');
const { parseVerifyCommand } = require('../lib/auto-accept-certified');

const WISH_DESK_VERBS = new Set([
  'show', 'close', 'status', 'get', 'list', 'ls', 'board',
  'rewards', 'stats', 'improve', 'lessons', 'again',
  'answer', 'grant', 'review', 'say',
]);

function printWishReceptionist(root = process.cwd()) {
  const fresh = isFreshWorkspace(root);
  const code = speakFirstMinute({ root, fresh });
  if (!fresh) printReviewNudges(root);
  return code;
}

function isWishDeskVerb(token) {
  return WISH_DESK_VERBS.has(String(token || '').trim());
}

function showHelp() {
  console.log('');
  console.log('Usage: atris wish "<plain sentence>" [--engine <id>] [--verify "<cmd>"] [--as builder] [--metric "<name><op><target>"] [--json] [--no-mission]');
  console.log('       atris wish "<plain sentence>" --cloud [--lane fast|pro|max] [--agent <id>]');
  console.log('         --metric example: --metric "stripe.active_subs>=10" (ops: >=, >, <=, <, ==)');
  console.log('       atris wish drill "<idea>" [--json]   clarify a draft without starting work');
  console.log('       atris wish list [--all]');
  console.log('       atris wish show <n|id>');
  console.log('       atris wish board');
  console.log('       atris wish answer "<your answer>" [--engine <id>] [--json] [--no-mission]');
  console.log('       atris wish grant <n> "<answer>" [--engine <id>] [--json] [--no-mission]');
  console.log('       atris wish grant <n> "<answer>" --cloud [--lane fast|pro|max] [--agent <id>]');
  console.log('       atris wish say "<note>" [wish-id]');
  console.log('       atris wish close <n|id> [<n|id> ...]');
  console.log('       atris wish again <id> "<tweak text>" [--engine <id>]');
  console.log('       atris wish review [<id>|latest] "<one sentence>" [--score <-1|0|1 or 1-5>]');
  console.log('       atris wish rewards');
  console.log('       atris wish stats [--write]');
  console.log('       atris wish improve');
  console.log('       atris wish lessons');
  console.log('');
}

function cleanWishShowRef(value) {
  return String(value || '').trim().replace(/^#/, '');
}

function wishShowHint(value) {
  const suffix = cleanWishShowRef(value);
  return suffix && /^\d+$/.test(suffix)
    ? `Use: atris wish show ${suffix}`
    : 'Usage: atris wish show <n|id>';
}

function wishHistoryRows(root, wish) {
  return readWishEvents(root).filter((event) => {
    if (!event) return false;
    if (event.id && event.id === wish.id) return true;
    return event.wish_id && event.wish_id === wish.id;
  });
}

function printWishShow(root, rawRef) {
  const ref = cleanWishShowRef(rawRef);
  if (!ref) {
    console.error(wishShowHint(rawRef));
    return 2;
  }
  const number = Number(ref);
  const wishes = readWishes(root);
  const wish = Number.isInteger(number) && number > 0
    ? wishes.find((row) => Number(row.n) === number)
    : wishes.find((row) => String(row.id || '') === ref);
  if (!wish) {
    console.error(`No wish found for ${rawRef}. Try: atris wish list --all`);
    return 1;
  }
  const questions = Array.isArray(wish.questions) ? wish.questions.filter(Boolean) : [];
  console.log(`Wish #${wish.n || '?'} ${wish.id}`);
  console.log(`ID: ${wish.id}`);
  console.log(`Status: ${wish.status || 'unknown'}`);
  console.log(`Text: ${wish.text || ''}`);
  console.log('Questions:');
  if (questions.length) questions.forEach((question) => console.log(`- ${question}`));
  else console.log('- none');
  console.log('Rows:');
  const history = wishHistoryRows(root, wish);
  if (!history.length) console.log('- none');
  history.forEach((event, index) => {
    const parts = [event.ts || 'unknown-time', event.kind || event.status || 'event'];
    if (event.answer) parts.push(`answer: ${event.answer}`);
    if (event.review_text) parts.push(`review: ${event.review_text}`);
    if (event.note) parts.push(`note: ${event.note}`);
    if (Array.isArray(event.filled_slots) && event.filled_slots.length) {
      parts.push(`filled: ${event.filled_slots.map((slot) => slot.value).join(', ')}`);
    }
    console.log(`- row ${index + 1}: ${parts.join(' | ')}`);
    console.log(`  text: ${event.text || wish.text || ''}`);
    console.log(`  status: ${event.status || event.kind || 'event'}`);
    const rowQuestions = Array.isArray(event.questions) ? event.questions.filter(Boolean) : [];
    console.log(`  questions: ${rowQuestions.length ? rowQuestions.join(' | ') : 'none'}`);
    console.log(`  history: ${parts.slice(2).join(' | ') || 'none'}`);
  });
  return 0;
}

function closeWishes(root, refs) {
  const cleaned = refs.map(cleanWishShowRef).filter(Boolean);
  if (!cleaned.length) {
    console.error('Usage: atris wish close <n|id> [<n|id> ...]');
    return 2;
  }
  const wishes = readWishes(root);
  const closedBy = process.env.ATRIS_AGENT_ID || process.env.USER || 'operator';
  let missing = 0;
  for (const ref of cleaned) {
    const number = Number(ref);
    const wish = Number.isInteger(number) && number > 0
      ? wishes.find((row) => Number(row.n) === number)
      : wishes.find((row) => String(row.id || '') === ref);
    if (!wish) {
      console.error(`No wish found for ${ref}. Try: atris wish list --all`);
      missing += 1;
      continue;
    }
    if (String(wish.status || '') === 'closed') {
      console.log(`Wish #${wish.n || '?'} is already closed.`);
      continue;
    }
    appendWishRecord(root, {
      id: wish.id,
      n: wish.n || undefined,
      ts: stampIso(),
      text: wish.text || undefined,
      kind: 'close',
      status: 'closed',
      closed_by: closedBy,
    });
    console.log(`Closed wish #${wish.n || '?'}: ${String(wish.text || '').slice(0, 60)}`);
  }
  return missing ? 1 : 0;
}

function appendFilledAnswerSlot(root, context) {
  if (!context || !context.filled_slot || !context.wish_id) return;
  appendWishRecord(root, {
    id: context.wish_id,
    n: context.n || undefined,
    ts: stampIso(),
    text: context.text || undefined,
    kind: 'slot',
    filled_slots: [context.filled_slot],
  });
}

function parseFlagArgs(args, valueFlagNames = []) {
  const valueFlags = new Set(valueFlagNames);
  const values = {};
  const positionals = [];
  const missingValueFlags = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] || '');
    if (arg.startsWith('--')) {
      const flagName = arg.split('=')[0];
      if (valueFlags.has(flagName)) {
        const prefix = flagName + '=';
        if (arg.startsWith(prefix)) {
          values[flagName] = unquote(arg.slice(prefix.length));
          if (!String(values[flagName]).trim()) missingValueFlags.push(flagName);
        }
        else if (args[i + 1] && !String(args[i + 1]).startsWith('--')) {
          values[flagName] = unquote(args[i + 1]);
          i += 1;
        } else missingValueFlags.push(flagName);
      }
      continue;
    }
    positionals.push(args[i]);
  }
  return { positionals, values, missingValueFlags };
}

function wishOptions(args) {
  const cloud = args.includes('--cloud');
  const parsed = parseFlagArgs(args, cloud
    ? ['--engine', '--as', '--metric', '--verify', '--lane', '--agent']
    : ['--engine', '--as', '--metric', '--verify']);
  return {
    asJson: args.includes('--json'),
    cloud,
    noMission: args.includes('--no-mission'),
    singleTask: args.includes('--one-lap'),
    asMode: String(parsed.values['--as'] || '').trim(),
    agentId: String(parsed.values['--agent'] || '').trim(),
    engineOverride: String(parsed.values['--engine'] || '').trim(),
    lane: String(parsed.values['--lane'] || '').trim() || 'fast',
    metricRaw: String(parsed.values['--metric'] || '').trim(),
    verifyRaw: String(parsed.values['--verify'] || '').trim(),
    verifyMissing: parsed.missingValueFlags.includes('--verify'),
    positionals: parsed.positionals,
  };
}

function cloudWishOptionError(args, options) {
  if (args.some((arg) => String(arg) === '--lane=')) {
    return '--lane requires one of: fast, pro, max';
  }
  const laneIndex = args.findIndex((arg) => String(arg) === '--lane');
  if (laneIndex >= 0 && (!args[laneIndex + 1] || String(args[laneIndex + 1]).startsWith('--'))) {
    return '--lane requires one of: fast, pro, max';
  }
  const agentIndex = args.findIndex((arg) => String(arg) === '--agent');
  if (args.some((arg) => String(arg) === '--agent=')) return '--agent requires an agent id';
  if (agentIndex >= 0 && (!args[agentIndex + 1] || String(args[agentIndex + 1]).startsWith('--'))) {
    return '--agent requires an agent id';
  }
  if (!VALID_CLOUD_LANES.has(options.lane)) {
    return `invalid --lane "${options.lane}". expected fast, pro, or max`;
  }
  return '';
}

// A cloud wish that spends, publishes or deletes waits here for a yes. The row
// remembers where it was headed, so the answer sends it to the cloud.
function askBeforeCloudWish(question, text, root, options, scope, deps = {}) {
  const ts = deps.ts || stampIso();
  const record = {
    id: deps.wishId || wishId(text, ts),
    n: nextWishNumber(root),
    ts,
    text,
    status: 'needs_input',
    questions: [question],
    cloud: true,
    cloud_scope: scope,
    lane: options.lane,
    ...(options.agentId ? { agent_id: options.agentId } : {}),
  };
  captureWishToJournal(text, root);
  appendWishRecord(root, record);
  const log = deps.log || console.log;
  if (options.asJson) {
    log(JSON.stringify({ wish_id: record.id, status: 'needs_input', questions: record.questions }, null, 2));
  } else {
    log(question);
    log(`Answer with: atris wish answer '#${record.n}' "your answer"`);
  }
  return 1;
}

function cloudDestination(root, wish) {
  const scope = checkoutScope(root);
  if (!scope || ((scope.workspace_id || scope.slug) && !scope.business_id)
      || (scope.business_id && scope.business_id.trim() !== scope.business_id)
      || (wish && !require('../lib/element-loop-scope').loopScope(root, scope).visible(wish))) {
    throw Object.assign(new Error('Check the project business link before sending this wish.'), { exitCode: 2 });
  }
  return scope;
}

// The mission service routes by agent, even when given a business ID.
// Look up the team without sending the wish. Never guess between agents.
async function enqueueWish(root, scope, request, deps, wish) {
  if (!scope.business_id) return enqueueCloudMission(request, deps);
  const load = deps.loadCredentials || require('../utils/auth').loadCredentials;
  const token = load()?.token?.trim();
  if (!token) throw new Error('not logged in. run: atris login');
  const api = deps.apiRequestJson || require('../utils/api').apiRequestJson;
  const response = await api('/agents', { method: 'GET', token });
  const agents = response?.data?.agents;
  if (!response?.ok || !Array.isArray(agents) || agents.length !== response.data.count) {
    throw new Error('Could not verify the cloud agent for this business. Check your login.');
  }
  const matches = agents.filter(row => row?.team?.id === scope.business_id
    && typeof row.id === 'string' && row.id.trim() && row.id === row.id.trim()
    && (!request.agentId || row.id === request.agentId));
  if (matches.length !== 1 || agents.filter(row => row?.id === matches[0].id).length !== 1) {
    throw Object.assign(new Error('Choose one agent from this business with --agent when filing the wish.'), { exitCode: 2 });
  }
  if (!sameCheckoutScope(scope, checkoutScope(root)) || load()?.token?.trim() !== token) {
    throw Object.assign(new Error('The business or login changed. Nothing was sent.'), { exitCode: 2 });
  }
  const agentId = matches[0].id;
  // The backend deduplicates per agent. Save the choice before a response
  // can be lost so a later retry cannot move to a new default.
  if (wish && !wish.agent_id) {
    appendWishRecord(root, { id: wish.id, ts: stampIso(), status: 'needs_input',
      cloud: true, cloud_scope: scope, agent_id: agentId });
  }
  return enqueueCloudMission({ ...request, agentId }, { ...deps, loadCredentials: () => ({ token }) });
}

function receiptAfterSwitch(log, asJson) {
  const notice = 'The cloud accepted this wish. Open the original business to see its receipt.';
  log(asJson ? JSON.stringify({ ok: true, action: 'wish_workspace_changed', notice }) : notice);
  return 0;
}

async function runCloudWish(text, root, options, deps = {}) {
  try {
    const scope = cloudDestination(root);
    const question = confirmQuestion(text);
    if (question) return askBeforeCloudWish(question, text, root, options, scope, deps);
    const mission = await enqueueWish(root, scope, {
      text,
      businessId: scope.business_id,
      lane: options.lane,
      ...(options.agentId ? { agentId: options.agentId } : {}),
    }, deps);
    const ts = deps.ts || stampIso();
    const record = {
      id: deps.wishId || wishId(text, ts),
      n: nextWishNumber(root),
      ts,
      text,
      status: 'delegated',
      dispatched_at: ts,
      cloud: true,
      cloud_scope: scope,
      task_id: mission.task_id,
      lane: mission.lane || options.lane,
    };
    appendWishRecord(root, record);
    const log = deps.log || console.log;
    if (!sameCheckoutScope(scope, checkoutScope(root))) return receiptAfterSwitch(log, options.asJson);
    captureWishToJournal(text, root);
    const subject = String(text || '').trim().replace(/[.!?]+/g, '').replace(/\s+/g, ' ').toLowerCase();
    log(`i sent ${JSON.stringify(subject)} to cloud work, and we know it is queued because the cloud accepted it.`);
    log(`task_id: ${record.task_id}`);
    log(`watch: atris mission status --cloud ${record.task_id} --watch`);
    return 0;
  } catch (error) {
    (deps.error || console.error)(error.message || String(error));
    return error.exitCode || 1;
  }
}

// A granted wish already has a number and an id, so the cloud receipt updates
// that row instead of opening a second one.
async function runCloudWishGrant(wish, text, root, options, deps = {}) {
  try {
    const scope = cloudDestination(root, wish);
    // A local question may be granted with --cloud. Record that choice
    // before the request so a timeout cannot send it to a local worker.
    if (wish.cloud !== true) {
      appendWishRecord(root, {
        id: wish.id, ts: stampIso(), status: 'needs_input', cloud: true, cloud_scope: scope,
        lane: options.lane, agent_id: options.agentId || null,
      });
    }
    // The backend scopes this key to the agent. A retry can use different
    // approval words, but a newly captured wish gets a different identity.
    const identity = JSON.stringify([wish.id, wish.first_ts || '', wish.text]);
    const idempotencyKey = 'wish-' + createHash('sha256').update(identity).digest('hex');
    const mission = await enqueueWish(root, scope, {
      text,
      businessId: scope.business_id,
      idempotencyKey,
      lane: options.lane,
      ...(options.agentId ? { agentId: options.agentId } : {}),
    }, deps, wish);
    const ts = deps.ts || stampIso();
    const record = {
      id: wish.id,
      n: wish.n || undefined,
      ts,
      text: wish.text,
      status: 'delegated',
      dispatched_at: ts,
      cloud: true,
      cloud_scope: scope,
      task_id: mission.task_id,
      lane: mission.lane || options.lane,
      // The answer event already contains the reply. Do not append it twice.
      parent_id: wish.parent_id || undefined,
      decomposed_part: wish.decomposed_part || undefined,
    };
    appendWishRecord(root, record);
    const log = deps.log || console.log;
    if (!sameCheckoutScope(scope, checkoutScope(root))) return receiptAfterSwitch(log, options.asJson);
    if (options.asJson) {
      log(JSON.stringify({ ok: true, action: 'cloud_wish_granted', mission, wish: { ...record, answers: wish.answers } }, null, 2));
      return 0;
    }
    if (mission.created === false) log('the cloud already has this wish. here is the original task.');
    else log('i answered the question and sent the wish to cloud work, and we know it is queued because the cloud accepted it.');
    log(`task_id: ${record.task_id}`);
    log(`watch: atris mission status --cloud ${record.task_id} --watch`);
    return 0;
  } catch (error) {
    (deps.error || console.error)(error.message || String(error));
    return error.exitCode || 1;
  }
}

function resolveVerifyOption(options) {
  if (options.verifyMissing) return 'wish --verify needs a command.';
  if (!options.verifyRaw) return null;
  const parsed = parseVerifyCommand(options.verifyRaw);
  if (!parsed.ok) return `wish --verify is not allowed (${parsed.reason}).`;
  options.verifyPlan = {
    command: options.verifyRaw,
    outcome: 'the supplied verifier passes',
    status: 'explicit',
  };
  options.userVerifyProvided = true;
  return null;
}

// Parses --metric into options.metric; returns an error message on malformed input.
function resolveMetricOption(options) {
  if (!options.metricRaw) return null;
  const parsed = parseMetricExpression(options.metricRaw);
  if (!parsed.ok) return parsed.message;
  options.metric = parsed;
  return null;
}

function parseReviewScore(args) {
  const hasScore = args.some((arg) => {
    const text = String(arg || '');
    return text === '--score' || text.startsWith('--score=');
  });
  if (!hasScore) return { ok: true, value: null };
  const parsed = parseFlagArgs(args, ['--score']);
  const raw = String(parsed.values['--score'] || '').trim();
  const allowed = new Set([-1, 0, 1, 2, 3, 4, 5]);
  const value = Number(raw);
  if (!raw || !Number.isInteger(value) || !allowed.has(value)) {
    return {
      ok: false,
      message: 'wish review --score needs one of -1, 0, 1, 2, 3, 4, or 5.',
    };
  }
  return { ok: true, value };
}

function reviewOptions(args) {
  const parsed = parseFlagArgs(args, ['--score']);
  return {
    score: parseReviewScore(args),
    positionals: parsed.positionals,
  };
}

function printLessons(root) {
  const summary = wishLessonsSummary(root);
  console.log('');
  console.log(`Wish lessons: ${summary.reviews} scored reviews, average ${summary.avg_all === null ? 'none yet' : summary.avg_all} (last 5: ${summary.avg_last5 === null ? 'none yet' : summary.avg_last5})`);
  console.log('');
  console.log(summary.lessons.length ? 'Alive:' : 'Alive: none yet. Review a wish and the next run distills your review into a lesson.');
  for (const line of summary.lessons) console.log(`  ${line}`);
  if (summary.pruned.length) {
    console.log('');
    console.log('Pruned (did not move the score):');
    for (const line of summary.pruned) console.log(`  ${line}`);
  }
  if (summary.inbox) {
    console.log('');
    console.log(`Inbox: ${summary.inbox} raw review${summary.inbox === 1 ? '' : 's'} waiting to be distilled on the next wish.`);
  }
  console.log('');
  return 0;
}

function wishCommand(args = [], deps = {}) {
  const first = String(args[0] || '').trim();
  if (first === '--help' || first === '-h' || first === 'help') {
    showHelp();
    return 0;
  }
  const root = process.cwd();
  const verb = args.findIndex(a => !a.startsWith('--'));
  if (args[verb] === 'drill') {
    return require('../lib/wish-drill').drill(args.filter((_, i) => i !== verb), root, parseFlagArgs, deps);
  }
  // Empty folder talks like bare atris. A leftover sentence is not a
  // wish desk. After init, a plain sentence still files. A cloud wish
  // runs remotely and needs no local workspace, so it skips the gate.
  const wantsCloud = args.includes('--cloud');
  if (!first || (isFreshWorkspace(root) && !isWishDeskVerb(first) && !wantsCloud)) {
    return printWishReceptionist(root);
  }
  if (first === 'show') {
    return printWishShow(process.cwd(), args[1]);
  }
  if (first === 'close') {
    return closeWishes(process.cwd(), args.slice(1));
  }
  if ((first === 'status' || first === 'get') && /^\#?\d+$/.test(String(args[1] || '').trim())) {
    console.error(wishShowHint(args[1]));
    return 2;
  }
  if (first === 'get') {
    console.error(wishShowHint(args[1]));
    return 2;
  }
  if (first === 'list' || first === 'ls' || first === 'status') {
    return printList(process.cwd(), { all: args.includes('--all') });
  }
  if (first === 'board') {
    return printBoard(process.cwd());
  }
  if (first === 'rewards') {
    return printRewards(process.cwd());
  }
  if (first === 'stats') {
    return printWishStats(process.cwd(), { write: args.includes('--write') });
  }
  if (first === 'improve') {
    return improveWishes(process.cwd());
  }
  if (first === 'lessons') {
    return printLessons(process.cwd());
  }
  if (first === 'again') {
    const options = wishOptions(args);
    if (options.asMode && options.asMode !== 'builder') {
      console.error('wish --as only supports builder.');
      return 2;
    }
    return runAgainWish(options.positionals, process.cwd(), options);
  }
  if (first === 'answer') {
    const options = wishOptions(args);
    const root = process.cwd();
    const context = {
      root,
      answer: options.positionals.slice(1).join(' ').trim(),
    };
    options.sendToCloud = (answeredWish, auditText) => runCloudWishGrant(
      answeredWish, auditText, root,
      { ...options, lane: answeredWish.lane || options.lane, agentId: answeredWish.agent_id }, deps,
    );
    const code = withWishAnswerAuditContext(context, () => answerWish(options.positionals, root, options));
    if (code !== 2) appendFilledAnswerSlot(root, context);
    return code;
  }
  if (first === 'grant') {
    const options = wishOptions(args);
    options.sendToCloud = (answeredWish, auditText, root) => runCloudWishGrant(
      answeredWish, auditText, root,
      { ...options, lane: answeredWish.lane || options.lane, agentId: answeredWish.agent_id }, deps,
    );
    if (options.cloud) {
      try { cloudDestination(process.cwd()); } catch (error) {
        (deps.error || console.error)(error.message);
        return 2;
      }
      const optionError = cloudWishOptionError(args, options);
      if (optionError) {
        (deps.error || console.error)(optionError);
        return 2;
      }
      options.laneExplicit = args.some(arg => arg === '--lane' || arg.startsWith('--lane='));
      options.cloudDispatch = (answeredWish, auditText, root) =>
        runCloudWishGrant(answeredWish, auditText, root, options, deps);
    }
    return grantWish(options.positionals, process.cwd(), options);
  }
  if (first === 'review') {
    const options = reviewOptions(args);
    if (!options.score.ok) {
      console.error(options.score.message);
      return 2;
    }
    const reviewResult = reviewWish(options.positionals, process.cwd(), { reviewScore: options.score.value });
    if (reviewResult === 0) {
      try {
        improveWishes(process.cwd(), { quiet: true });
      } catch {
        // best-effort: lessons ingest must never fail a review
      }
    }
    return reviewResult;
  }
  if (first === 'say') {
    return sayWish(args, process.cwd());
  }
  const options = wishOptions(args);
  if (options.cloud) {
    const optionError = cloudWishOptionError(args, options);
    if (optionError) {
      (deps.error || console.error)(optionError);
      return 2;
    }
  }
  if (options.asMode && options.asMode !== 'builder') {
    console.error('wish --as only supports builder.');
    return 2;
  }
  const metricError = resolveMetricOption(options);
  if (metricError) {
    console.error(metricError);
    return 2;
  }
  const verifyError = resolveVerifyOption(options);
  if (verifyError) {
    console.error(verifyError);
    return 2;
  }
  // "atris wish claim <text>" is command confusion; the word claim is not part of the wish.
  const positionals = first === 'claim' && options.positionals.length > 1
    ? options.positionals.slice(1)
    : options.positionals;
  const text = positionals.join(' ').trim();
  if (!text) {
    showHelp();
    return 2;
  }
  if (options.cloud) return runCloudWish(text, process.cwd(), options, deps);
  return runCapturedWish(text, process.cwd(), options);
}

module.exports = {
  wishCommand,
  analyzeWishParts,
  auditWish,
  captureWishToJournal,
  deriveVerifyPlan,
  improveWishes,
  inferBudgetTier,
  missingNamedInputs,
  printBoard,
  printReviewNudges,
  printRewards,
  readWishEvents,
  readWishes,
  runAgainWish,
  sayWish,
  sharesMeaningfulWords,
  stateFile,
  sweepWishes,
  verifyOutcomeText,
  withWishAnswerAuditContext,
  waitingOperatorWishes,
  REVIEW_WORD_SCORES,
};
