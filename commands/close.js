const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { knownCommands } = require('../lib/known-commands');
const { readUsage, usagePath } = require('../lib/usage');
const pulse = require('../lib/pulse');
const { isOwner } = require('../utils/owner-identity');
const { parseLessons } = require('./autopilot');
const { readJson: readJsonFile } = require('../lib/json-file');

const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_LANES = new Set(['business', 'life', 'code']);
const LEDGER_RELATIVE_PATH = path.join('.atris', 'state', 'closure.jsonl');
const TASK_PROJECTION_RELATIVE_PATH = path.join('.atris', 'state', 'tasks.projection.json');
const MISSIONS_RELATIVE_PATH = path.join('.atris', 'state', 'missions.jsonl');
const WATCH_CONFIG_RELATIVE_PATH = path.join('.atris', 'close-watch.json');
const EXPERIMENTS_RELATIVE_PATH = path.join('.atris', 'state', 'experiments.jsonl');
const EXPERIMENTS_DIR_RELATIVE_PATH = path.join('atris', 'experiments');
const RESOLVED_IN_SOURCE_PROOF = 'resolved in source store';
const FAILED_TASK_BATCH_PREFIX = 'tasks:failed:';
// Live-probe incidents: a diagnosis may only be recorded alongside a command
// that fails right now, and may only close after that command passes twice
// with a real gap between runs (catches the bug that comes back hours later).
const PROBE_TIMEOUT_MS = 60 * 1000;
const PROBE_HOLD_GAP_MS = 60 * 60 * 1000;
const PROBE_STOP_AFTER_FAILED_CHECKS = 2;
const MAX_OPEN_FLAGS = 10;

function ledgerPath(cwd = process.cwd()) {
  return path.join(cwd, LEDGER_RELATIVE_PATH);
}

function ensureLedgerDir(cwd = process.cwd()) {
  fs.mkdirSync(path.dirname(ledgerPath(cwd)), { recursive: true });
}

function normalizeSpaces(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function canonicalWhat(text) {
  return normalizeSpaces(text).toLowerCase();
}

function slugPart(text) {
  const slug = canonicalWhat(text)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || 'loop';
}

function closeIdForWhat(what) {
  const canonical = canonicalWhat(what);
  const hash = crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 7);
  return `close-${slugPart(canonical)}-${hash}`;
}

function closeIdForSource(source) {
  const canonical = canonicalWhat(source);
  const hash = crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 7);
  return `close-${slugPart(canonical)}-${hash}`;
}

function readEvents(cwd = process.cwd()) {
  const file = ledgerPath(cwd);
  if (!fs.existsSync(file)) return [];
  const content = fs.readFileSync(file, 'utf8');
  const lines = content.split(/\n/).filter((line) => line.trim());
  return lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error(`invalid closure ledger json on line ${index + 1}`);
    }
  });
}

function appendEvent(event, cwd = process.cwd()) {
  ensureLedgerDir(cwd);
  fs.appendFileSync(ledgerPath(cwd), `${JSON.stringify(event)}\n`);
}

// Local calendar day (YYYY-MM-DD). toISOString() is the UTC day, which is
// already tomorrow in the evening anywhere west of Greenwich.
function localDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseDate(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const numeric = Number(value.trim());
    if (Number.isFinite(numeric)) return numeric;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function eventTime(event) {
  return event.at || event.opened_at || null;
}

function foldEvents(events, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const flags = new Map();

  for (const event of events) {
    if (!event || !event.kind || !event.id) continue;

    if (event.kind === 'opened') {
      flags.set(event.id, {
        id: event.id,
        what: normalizeSpaces(event.what),
        owner: normalizeSpaces(event.owner || 'operator').toLowerCase(),
        lane: VALID_LANES.has(event.lane) ? event.lane : 'business',
        opened_at: event.opened_at || event.at,
        ttl_days: Number(event.ttl_days) || 7,
        close_condition: normalizeSpaces(event.close_condition || 'the loop is resolved'),
        source: normalizeSpaces(event.source || 'manual'),
        probe: normalizeSpaces(event.probe || '') || null,
        probe_runs: [],
        status: 'open',
        closed_at: null,
        dissolved_at: null,
        snoozed_until: null,
        escalated_days: [],
        events: [event],
      });
      continue;
    }

    const flag = flags.get(event.id);
    if (!flag) continue;
    flag.events.push(event);

    if (event.kind === 'closed') {
      flag.status = 'closed';
      flag.closed_at = eventTime(event);
      flag.proof = event.proof || '';
    } else if (event.kind === 'dissolved') {
      flag.status = 'dissolved';
      flag.dissolved_at = eventTime(event);
      flag.why = event.why || '';
    } else if (event.kind === 'snoozed') {
      flag.snoozed_until = event.until || null;
    } else if (event.kind === 'parked') {
      flag.status = 'parked';
      flag.parked_at = event.parked_at || eventTime(event);
      flag.why = normalizeSpaces(event.why || 'parked by request');
    } else if (event.kind === 'reopened') {
      flag.status = 'open';
      flag.reopened_at = eventTime(event);
      delete flag.parked_at;
      delete flag.why;
    } else if (event.kind === 'escalated') {
      const at = event.at ? new Date(event.at) : null;
      const day = event.day || (at && Number.isFinite(at.getTime()) ? localDay(at) : null);
      if (day && !flag.escalated_days.includes(day)) flag.escalated_days.push(day);
    } else if (event.kind === 'probed') {
      flag.probe_runs.push({
        at: eventTime(event),
        pass: !!event.pass,
        exit_code: Number.isFinite(event.exit_code) ? event.exit_code : null,
      });
    }
  }

  return Array.from(flags.values()).map((flag) => withComputedState(flag, now));
}

function withComputedState(flag, now = new Date()) {
  const openedMs = parseDate(flag.opened_at) || now.getTime();
  const ttlDueMs = openedMs + (Number(flag.ttl_days) || 7) * DAY_MS;
  const snoozedMs = flag.snoozed_until ? parseDate(flag.snoozed_until) : null;
  const dueMs = Math.max(ttlDueMs, snoozedMs || 0);
  const nowMs = now.getTime();
  const isOpen = flag.status === 'open';
  const overdue = isOpen && nowMs >= dueMs;
  const daysOld = Math.max(0, Math.floor((nowMs - openedMs) / DAY_MS));
  const daysPastTtl = overdue ? Math.max(0, Math.floor((nowMs - dueMs) / DAY_MS)) : 0;

  return {
    ...flag,
    due_at: new Date(dueMs).toISOString(),
    days_old: daysOld,
    days_past_ttl: daysPastTtl,
    overdue,
    ...probeState(flag),
  };
}

// Probe state from recorded runs. 'failing' until a check passes, 'passed
// once' until a second pass lands PROBE_HOLD_GAP_MS later, then 'holding'
// (eligible to close). failed_checks counts re-checks that still failed:
// each one is a fix attempt that did not move reality.
function probeState(flag) {
  if (!flag.probe) {
    return { probe_status: null, failed_checks: 0, probe_holding: false };
  }
  const runs = flag.probe_runs || [];
  const failedChecks = runs.filter((run) => !run.pass).length;

  const trailing = [];
  for (let index = runs.length - 1; index >= 0 && runs[index].pass; index -= 1) {
    trailing.unshift(runs[index]);
  }

  let status = 'failing';
  let holding = false;
  if (trailing.length >= 1) {
    const firstMs = parseDate(trailing[0].at) || 0;
    const lastMs = parseDate(trailing[trailing.length - 1].at) || 0;
    holding = trailing.length >= 2 && lastMs - firstMs >= PROBE_HOLD_GAP_MS;
    status = holding ? 'holding' : 'passed once';
  }
  return { probe_status: status, failed_checks: failedChecks, probe_holding: holding };
}

function runProbe(command, context = {}) {
  const result = spawnSync(command, {
    shell: true,
    cwd: context.cwd || process.cwd(),
    timeout: PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  const exitCode = typeof result.status === 'number' ? result.status : 1;
  return { pass: exitCode === 0, exit_code: exitCode };
}

function openFlags(cwd = process.cwd(), options = {}) {
  return foldEvents(readEvents(cwd), options).filter((flag) => flag.status === 'open');
}

function parkedFlags(cwd = process.cwd(), options = {}) {
  return foldEvents(readEvents(cwd), options)
    .filter((flag) => flag.status === 'parked')
    .sort((a, b) => (parseDate(b.parked_at) || 0) - (parseDate(a.parked_at) || 0));
}

function ownerWaitRank(flag) {
  return isOwner(flag.owner) ? 0 : 1;
}

function compareOpenFlags(a, b) {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  if (a.overdue && b.overdue && b.days_past_ttl !== a.days_past_ttl) {
    return b.days_past_ttl - a.days_past_ttl;
  }
  const aDue = parseDate(a.due_at) || 0;
  const bDue = parseDate(b.due_at) || 0;
  if (aDue !== bDue) return aDue - bDue;
  return a.what.localeCompare(b.what);
}

function compareSweepFlags(a, b) {
  const ownerRank = ownerWaitRank(a) - ownerWaitRank(b);
  if (ownerRank !== 0) return ownerRank;
  return compareOpenFlags(a, b);
}

function formatDays(count) {
  return `${count} ${count === 1 ? 'day' : 'days'}`;
}

function trimSentenceEnd(text) {
  return String(text || '').replace(/[.?!]+$/g, '');
}

function listLine(flag) {
  const parts = [
    flag.what.toLowerCase(),
    `${formatDays(flag.days_old)} old`,
  ];
  if (flag.probe) parts.push(`probe ${flag.probe_status}`);
  if (flag.overdue) {
    parts.push(`${formatDays(flag.days_past_ttl)} past ttl`);
  }
  return parts.join(', ');
}

function parkedLine(flag) {
  const what = trimSentenceEnd(flag.what.toLowerCase());
  const day = flag.parked_at ? String(flag.parked_at).slice(0, 10) : 'unknown date';
  return `${what}, parked ${day}, ${trimSentenceEnd(flag.why || 'parked by request').toLowerCase()}`;
}

function migratedParkLine(flag) {
  return `parked ${trimSentenceEnd(flag.what).toLowerCase()}: ${trimSentenceEnd(flag.why).toLowerCase()}.`;
}

function sweepLine(flag) {
  const what = trimSentenceEnd(flag.what.toLowerCase());
  const closeCondition = trimSentenceEnd(flag.close_condition.toLowerCase());
  const late = `${formatDays(flag.days_past_ttl)} late`;
  if (ownerWaitRank(flag) === 0) {
    return `${what} is waiting on you, ${late}, close it when ${closeCondition}.`;
  }
  return `${flag.owner} owns ${what}, ${late}, close it when ${closeCondition}.`;
}

function parseArgs(args) {
  const options = {};
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }

    const equalsIndex = arg.indexOf('=');
    const key = equalsIndex >= 0 ? arg.slice(2, equalsIndex) : arg.slice(2);
    if (key === 'json' || key === 'help') {
      options[key] = true;
      continue;
    }

    if (equalsIndex >= 0) {
      options[key] = arg.slice(equalsIndex + 1);
      continue;
    }

    const next = args[index + 1];
    if (next === undefined || next.startsWith('--')) {
      options[key] = true;
      continue;
    }
    options[key] = next;
    index += 1;
  }
  return { positional, options };
}

function positiveNumber(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return number;
}

function printJson(payload) {
  console.log(JSON.stringify(payload, null, 2));
}

function publicFlag(flag) {
  const { events, ...rest } = flag;
  return rest;
}

function printHelp() {
  console.log('usage: atris close <add|list|park|parked|reopen|done|dissolve|snooze|sweep|scan|check>');
  console.log('add "<what>" [--owner x] [--lane life|business|code] [--ttl 7] [--when "<condition>"] [--source y] [--probe "<cmd that fails now>"] [--replace <id>]');
  console.log('list [--json] [--lane x]');
  console.log('park <id> [--why "..."]');
  console.log('parked [--json]');
  console.log('reopen <id> [--replace <id>]');
  console.log('done <id> [--proof "..."]  (a probed incident closes only after its probe holds)');
  console.log('check [id] [--json]  (run live probes; failing probe = old theory still live)');
  console.log('dissolve <id> --why "..."');
  console.log('snooze <id> --days n');
  console.log('sweep [--json] [--dry-run]');
  console.log('scan [--json]');
}

function appendParkedEvent(flag, cwd, now, why, options = {}) {
  const at = now.toISOString();
  const event = {
    kind: 'parked',
    at,
    id: flag.id,
    parked_at: at,
    why: normalizeSpaces(why || 'parked by request'),
  };
  if (options.automatic) event.automatic = true;
  if (!options.preview) appendEvent(event, cwd);
  return {
    id: flag.id,
    what: flag.what,
    parked_at: at,
    why: event.why,
  };
}

function slotCapError(flags) {
  const fullest = flags
    .slice()
    .sort(compareOpenFlags)
    .slice(0, 3)
    .map((flag) => trimSentenceEnd(flag.what).toLowerCase())
    .join(', ');
  const names = fullest ? ` the fullest loops are ${fullest}.` : '';
  return new Error(`ten open loops is the cap.${names} park one first or use --replace <id>`);
}

function makeRoomForOpenFlag(cwd, now, replaceId, incomingWhat) {
  const flags = openFlags(cwd, { now });
  const hasReplacement = replaceId !== undefined;
  if (hasReplacement && (replaceId === true || !normalizeSpaces(replaceId))) {
    throw new Error('--replace needs an id');
  }
  if (!hasReplacement) {
    if (flags.length >= MAX_OPEN_FLAGS) throw slotCapError(flags);
    return null;
  }
  if (flags.length > MAX_OPEN_FLAGS) throw slotCapError(flags);

  const replacement = flags.find((flag) => flag.id === replaceId);
  if (!replacement) throw new Error(`${replaceId} is not open`);
  return appendParkedEvent(
    replacement,
    cwd,
    now,
    `replaced to make room for ${trimSentenceEnd(incomingWhat).toLowerCase()}`
  );
}

function commandAdd(args, context = {}) {
  const { positional, options } = parseArgs(args);
  const what = normalizeSpaces(positional.join(' '));
  if (!what) throw new Error('what is required');

  const lane = String(options.lane || 'business').toLowerCase();
  if (!VALID_LANES.has(lane)) throw new Error('lane must be business, life, or code');

  const ttlDays = options.ttl === undefined ? 7 : positiveNumber(options.ttl, 'ttl');
  const now = context.now ? new Date(context.now) : new Date();
  const existing = openFlags(context.cwd, { now }).find((flag) => canonicalWhat(flag.what) === canonicalWhat(what));
  if (existing) {
    console.log(`already open: ${existing.id}`);
    return 0;
  }

  // A probe turns the flag into a live incident: the claim in `what` is only
  // recordable while the probe command fails. A passing probe means there is
  // nothing to diagnose, so refuse instead of storing a story.
  if (options.probe === true) throw new Error('--probe needs a command');
  const probe = normalizeSpaces(options.probe || '');
  let probeExit = null;
  if (probe) {
    const result = (context.runProbe || runProbe)(probe, context);
    if (result.pass) {
      throw new Error('probe passes right now; an incident needs a command that currently fails. fix the probe or drop --probe');
    }
    probeExit = result.exit_code;
  }

  makeRoomForOpenFlag(context.cwd, now, options.replace, what);

  const openedAt = now.toISOString();
  const event = {
    kind: 'opened',
    at: openedAt,
    id: closeIdForWhat(what),
    what,
    owner: normalizeSpaces(options.owner || 'operator').toLowerCase(),
    lane,
    opened_at: openedAt,
    ttl_days: ttlDays,
    close_condition: normalizeSpaces(options.when || 'the loop is resolved'),
    source: normalizeSpaces(options.source || 'manual'),
  };
  if (probe) event.probe = probe;
  appendEvent(event, context.cwd);
  if (probe) {
    console.log(`opened ${event.id}, probe failing as required (exit ${probeExit})`);
  } else {
    console.log(`opened ${event.id}`);
  }
  return 0;
}

// atris close check [id]: run the live probes on open incidents. This is the
// first move for any session entering an area: if a probe still fails, the
// recorded theory is still live; do not diagnose fresh. After
// PROBE_STOP_AFTER_FAILED_CHECKS failing re-checks the verdict is automatic:
// stop and tell the human.
function commandCheck(args, context = {}) {
  const { positional, options } = parseArgs(args);
  const id = positional[0] || null;
  const now = context.now ? new Date(context.now) : new Date();

  let flags = openFlags(context.cwd, { now }).filter((flag) => flag.probe);
  if (id) {
    flags = flags.filter((flag) => flag.id === id);
    if (flags.length === 0) throw new Error(`${id} is not an open incident with a probe`);
  }
  if (flags.length === 0) {
    console.log('no open incidents with probes.');
    return 0;
  }

  const results = [];
  for (const flag of flags) {
    const run = (context.runProbe || runProbe)(flag.probe, context);
    appendEvent({
      kind: 'probed',
      at: now.toISOString(),
      id: flag.id,
      pass: run.pass,
      exit_code: run.exit_code,
    }, context.cwd);
    results.push({ id: flag.id, what: flag.what, ...run });
  }

  const after = new Map(
    openFlags(context.cwd, { now }).map((flag) => [flag.id, flag])
  );

  if (options.json) {
    printJson({
      checked: results.map((result) => {
        const flag = after.get(result.id);
        return {
          ...result,
          probe_status: flag ? flag.probe_status : null,
          failed_checks: flag ? flag.failed_checks : null,
        };
      }),
    });
    return 0;
  }

  let anyFailing = false;
  for (const result of results) {
    const flag = after.get(result.id);
    if (result.pass) {
      if (flag && flag.probe_holding) {
        console.log(`${result.id}: probe held. close it: atris close done ${result.id}`);
      } else {
        console.log(`${result.id}: probe passed once. re-check in an hour to confirm it holds.`);
      }
      continue;
    }
    anyFailing = true;
    const failedChecks = flag ? flag.failed_checks : 0;
    console.log(`${result.id}: probe still failing (exit ${result.exit_code}). the recorded theory is still live.`);
    if (failedChecks >= PROBE_STOP_AFTER_FAILED_CHECKS) {
      console.log(`${result.id}: ${failedChecks} fix attempts have not moved the probe. stop and tell the human.`);
    }
  }
  return anyFailing ? 1 : 0;
}

function hasRunnableNextAction(flag) {
  if (flag.probe) return true;
  return /\b(accept|add|approve|book|build|call|check|choose|close|confirm|deploy|dissolve|email|fix|merge|pay|publish|reply|resolve|retry|review|run|send|ship|sign|test|update|verify|write)\b/.test(canonicalWhat(flag.what));
}

function hasMachineCheckableClose(flag) {
  if (flag.probe) return true;
  if (canonicalWhat(flag.close_condition).includes('source store resolves')) return true;
  return /^(experiment|lesson|mission|pulse|task|usage|watch):/.test(canonicalWhat(flag.source));
}

function migrationReason(flag, duplicateIds) {
  if (ownerWaitRank(flag) === 0) return 'waiting on a human';
  if (!hasRunnableNextAction(flag)) return 'no runnable next action';
  if (!hasMachineCheckableClose(flag)) return 'no machine-checkable close condition';
  if (duplicateIds.has(flag.id)) return 'duplicates another open loop';
  return '';
}

function compareOldestFlags(a, b) {
  const aOpened = parseDate(a.opened_at) || 0;
  const bOpened = parseDate(b.opened_at) || 0;
  if (aOpened !== bOpened) return aOpened - bOpened;
  return a.id.localeCompare(b.id);
}

function migrateOpenSlots(cwd, now, flags, preview) {
  const excess = flags.length - MAX_OPEN_FLAGS;
  if (excess <= 0) return [];

  const byWhat = new Map();
  for (const flag of flags) {
    const key = canonicalWhat(flag.what);
    if (!byWhat.has(key)) byWhat.set(key, []);
    byWhat.get(key).push(flag);
  }
  const duplicateIds = new Set(
    Array.from(byWhat.values())
      .filter((group) => group.length > 1)
      .flat()
      .map((flag) => flag.id)
  );

  const preferred = [];
  const fallback = [];
  for (const flag of flags.slice().sort(compareOldestFlags)) {
    const why = migrationReason(flag, duplicateIds);
    if (why) preferred.push({ flag, why });
    else fallback.push({ flag, why: 'oldest loop above the active slot cap' });
  }

  return preferred.concat(fallback).slice(0, excess).map(({ flag, why }) => (
    appendParkedEvent(flag, cwd, now, why, { automatic: true, preview })
  ));
}

// Plan the same sequence in memory for previews. A resolved reminder frees
// its slot before overflow is parked and neither should be escalated.
function reconcileFlags(cwd = process.cwd(), now, preview) {
  const autoClosed = autoCloseResolvedTaskReviewFlags(cwd, now, preview);
  const closed = new Set(autoClosed.map(item => item.flag.id));
  const active = openFlags(cwd, { now }).filter(flag => !closed.has(flag.id));
  const autoParked = migrateOpenSlots(cwd, now, active, preview);
  const parked = new Set(autoParked.map(item => item.id));
  return { autoClosed, autoParked, flags: active.filter(flag => !parked.has(flag.id)) };
}

function commandList(args, context = {}) {
  const { options } = parseArgs(args);
  const lane = options.lane ? String(options.lane).toLowerCase() : null;
  if (lane && !VALID_LANES.has(lane)) throw new Error('lane must be business, life, or code');

  const now = context.now ? new Date(context.now) : new Date();
  const { autoClosed, autoParked, flags: active } = reconcileFlags(context.cwd, now, false);
  let flags = active;
  if (lane) flags = flags.filter((flag) => flag.lane === lane);
  flags.sort(compareOpenFlags);

  if (options.json) {
    const payload = { open: flags.map(publicFlag) };
    if (autoClosed.length > 0) payload.auto_closed = autoClosed.map(publicTaskReviewClosed);
    if (autoParked.length > 0) payload.auto_parked = autoParked;
    printJson(payload);
    return 0;
  }

  autoClosed.forEach((item) => console.log(taskReviewClosedLine(item)));
  autoParked.forEach((flag) => console.log(migratedParkLine(flag)));
  if (flags.length === 0) {
    if (autoClosed.length > 0) return 0;
    console.log('nothing open.');
    return 0;
  }

  flags.forEach((flag) => console.log(listLine(flag)));
  return 0;
}

function commandPark(args, context = {}) {
  const { positional, options } = parseArgs(args);
  const id = positional[0];
  if (!id) throw new Error('id is required');
  const flag = requireOpenFlag(id, context);
  const now = context.now ? new Date(context.now) : new Date();
  const why = options.why === true ? undefined : options.why;
  appendParkedEvent(flag, context.cwd, now, why);
  console.log(`parked ${id}`);
  return 0;
}

function commandParked(args, context = {}) {
  const { options } = parseArgs(args);
  const flags = parkedFlags(context.cwd, { now: context.now });
  if (options.json) {
    printJson({ parked: flags.map(publicFlag) });
    return 0;
  }
  if (flags.length === 0) {
    console.log('nothing parked.');
    return 0;
  }
  flags.forEach((flag) => console.log(parkedLine(flag)));
  return 0;
}

function commandReopen(args, context = {}) {
  const { positional, options } = parseArgs(args);
  const id = positional[0];
  if (!id) throw new Error('id is required');
  const flag = parkedFlags(context.cwd, { now: context.now }).find((item) => item.id === id);
  if (!flag) throw new Error(`${id} is not parked`);
  const now = context.now ? new Date(context.now) : new Date();
  makeRoomForOpenFlag(context.cwd, now, options.replace, flag.what);
  appendEvent({
    kind: 'reopened',
    at: now.toISOString(),
    id,
  }, context.cwd);
  console.log(`reopened ${id}`);
  return 0;
}

function requireOpenFlag(id, context = {}) {
  const flag = openFlags(context.cwd, { now: context.now }).find((item) => item.id === id);
  if (!flag) throw new Error(`${id} is not open`);
  return flag;
}

function commandDone(args, context = {}) {
  const { positional, options } = parseArgs(args);
  const id = positional[0];
  if (!id) throw new Error('id is required');
  const flag = requireOpenFlag(id, context);

  // An incident with a live probe closes on held evidence, not on a claim:
  // the probe must pass twice, an hour apart, so the storm that returns
  // hours later cannot be marked solved in the same breath as the fix.
  if (flag.probe && !flag.probe_holding) {
    if (flag.probe_status === 'failing') {
      throw new Error(`probe still fails; run the fix, then: atris close check ${id}`);
    }
    throw new Error(`probe passed once; confirm it holds with atris close check ${id} at least an hour after the first pass`);
  }

  const at = (context.now ? new Date(context.now) : new Date()).toISOString();
  const defaultProof = flag.probe ? `probe held: ${flag.probe}` : '';
  appendEvent({
    kind: 'closed',
    at,
    id,
    proof: normalizeSpaces(options.proof || defaultProof),
  }, context.cwd);
  console.log(`closed ${id}`);
  return 0;
}

function commandDissolve(args, context = {}) {
  const { positional, options } = parseArgs(args);
  const id = positional[0];
  if (!id) throw new Error('id is required');
  const why = normalizeSpaces(options.why || '');
  if (!why) throw new Error('why is required');
  requireOpenFlag(id, context);
  const at = (context.now ? new Date(context.now) : new Date()).toISOString();
  appendEvent({
    kind: 'dissolved',
    at,
    id,
    why,
  }, context.cwd);
  console.log(`dissolved ${id}`);
  return 0;
}

function commandSnooze(args, context = {}) {
  const { positional, options } = parseArgs(args);
  const id = positional[0];
  if (!id) throw new Error('id is required');
  const days = positiveNumber(options.days, 'days');
  requireOpenFlag(id, context);
  const now = context.now ? new Date(context.now) : new Date();
  const until = new Date(now.getTime() + days * DAY_MS).toISOString();
  appendEvent({
    kind: 'snoozed',
    at: now.toISOString(),
    id,
    days,
    until,
  }, context.cwd);
  console.log(`snoozed ${id} for ${formatDays(days)}`);
  return 0;
}

// Escalation core shared by the CLI verb and the hourly pulse tick: append
// one escalated event per overdue flag per day, return the resulting state.
function sweepState(cwd = process.cwd(), now = new Date(), options = {}) {
  const today = localDay(now);
  const preview = options.dryRun === true || options.write === false || options.readOnly === true;
  const { autoClosed, autoParked, flags } = reconcileFlags(cwd, now, preview);
  const overdue = flags.filter((flag) => flag.overdue).sort(compareSweepFlags);
  const escalatedToday = [];

  for (const flag of overdue) {
    if (flag.escalated_days.includes(today)) continue;
    if (!preview) {
      appendEvent({
        kind: 'escalated',
        at: now.toISOString(),
        id: flag.id,
        day: today,
      }, cwd);
    }
    escalatedToday.push(flag.id);
  }

  if (preview) return { dry_run: true, open: flags.length, overdue, would_escalate: escalatedToday,
    would_close: autoClosed.map(publicTaskReviewClosed), would_park: autoParked };
  const result = { open: flags.length, overdue, escalated_today: escalatedToday };
  if (autoClosed.length > 0) result.auto_closed = autoClosed;
  if (autoParked.length > 0) result.auto_parked = autoParked;
  return result;
}

function commandSweep(args, context = {}) {
  const { options } = parseArgs(args);
  if (args.includes('--dry-run')) {
    const plan = sweepState(context.cwd, context.now ? new Date(context.now) : new Date(), { dryRun: true });
    if (options.json) printJson({ ...plan, overdue: plan.overdue.length });
    else {
      console.log('preview only. nothing written.');
      plan.would_close.forEach(item => console.log('would close review reminder for ' + item.task_ref));
      plan.would_park.forEach(item => console.log('would park ' + item.what));
      plan.would_escalate.forEach(id => console.log('would escalate ' + id));
    }
    return 0;
  }
  const now = context.now ? new Date(context.now) : new Date();
  const {
    open,
    overdue,
    escalated_today: escalatedToday,
    auto_closed: autoClosed = [],
    auto_parked: autoParked = [],
  } = sweepState(context.cwd, now);

  if (options.json) {
    const payload = {
      open,
      overdue: overdue.length,
      escalated_today: escalatedToday,
    };
    if (autoClosed.length > 0) payload.auto_closed = autoClosed.map(publicTaskReviewClosed);
    if (autoParked.length > 0) payload.auto_parked = autoParked;
    printJson(payload);
    return 0;
  }

  autoClosed.forEach((item) => console.log(taskReviewClosedLine(item)));
  autoParked.forEach((flag) => console.log(migratedParkLine(flag)));
  if (overdue.length === 0) {
    if (autoClosed.length > 0) return 0;
    console.log('nothing is overdue.');
    return 0;
  }

  overdue.forEach((flag) => console.log(sweepLine(flag)));
  return 0;
}

function readJsonlFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    return fs.readFileSync(filePath, 'utf8')
      .split(/\n/)
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readTaskProjection(cwd) {
  const payload = readJsonFile(path.join(cwd, TASK_PROJECTION_RELATIVE_PATH));
  return payload && Array.isArray(payload.tasks) ? payload.tasks : [];
}

function readMissions(cwd) {
  return readJsonlFile(path.join(cwd, MISSIONS_RELATIVE_PATH));
}

function usageHistoryReady(cwd, now) {
  if (!fs.existsSync(usagePath(cwd))) return false;
  let earliest = null;
  for (const entry of readUsage(cwd)) {
    const at = parseDate(entry.at);
    if (at === null) continue;
    if (earliest === null || at < earliest) earliest = at;
  }
  return earliest !== null && now.getTime() - earliest >= 30 * DAY_MS;
}

function usedCommandsSince(cwd, now, days) {
  return new Set(readUsage(cwd, { sinceDays: days, now }).map((entry) => entry.cmd));
}

function pulseLivenessState(cwd, now) {
  const receipts = pulse.readJsonl(pulse.pulseReceiptsPath(cwd));
  let newest = null;
  for (const receipt of receipts) {
    if (!receipt || receipt.phase !== 'finished') continue;
    const at = parseDate(receipt.ts || receipt.at);
    if (at === null) continue;
    if (newest === null || at > newest) newest = at;
  }
  if (newest === null) return { healthy: false, unhealthy: false };
  const ageMs = now.getTime() - newest;
  return {
    healthy: ageMs <= DAY_MS,
    unhealthy: ageMs > DAY_MS,
  };
}

// Degradation sensor: the loop can be alive (ticking) yet losing ground. The
// pulse liveness check only sees silence; this sees a run of negative reward.
// Sums reward over the last N finished ticks; unhealthy when the trend is net
// negative, healthy once it climbs back to zero or better.
//
// Recency guard: this sensor only speaks to a *live* run of ticks. A
// decommissioned or intermittent loop leaves stale receipts frozen; without a
// guard the last N finished ticks stay net-negative forever and the flag can
// never clear (no fresh positive receipt arrives). It also must not treat a
// scattered set, e.g. one tick today plus five from days ago, as a "run":
// summing rewards across a multi-day gap is meaningless. So we only consider
// finished ticks from the last few days and require a full window of them; a
// silent or sparse loop is the pulse-liveness sensor's concern, and here it
// reports healthy so any open reward flag auto-closes.
const REWARD_REGRESSION_WINDOW = 6;
const REWARD_REGRESSION_RECENCY_MS = 2 * DAY_MS;

function rewardRegressionState(cwd, now) {
  const receipts = pulse.readJsonl(pulse.pulseReceiptsPath(cwd));
  const finished = receipts
    .filter((r) => r && r.phase === 'finished' && parseDate(r.ts || r.at) !== null)
    .filter((r) => now.getTime() - parseDate(r.ts || r.at) <= REWARD_REGRESSION_RECENCY_MS)
    .sort((a, b) => parseDate(a.ts || a.at) - parseDate(b.ts || b.at));
  // Not enough recent signal to call a degradation run: leave it to pulse liveness.
  if (finished.length < REWARD_REGRESSION_WINDOW) return { healthy: true, unhealthy: false, sparse: true };
  const window = finished.slice(-REWARD_REGRESSION_WINDOW);
  const sum = window.reduce((acc, r) => acc + (Number(r.reward) || 0), 0);
  return { healthy: sum >= 0, unhealthy: sum < 0, sum };
}

function newestExperimentTimestamp(row) {
  const fields = ['ts', 'at', 'updated_at', 'finished_at', 'started_at', 'reviewed_at', 'created_at'];
  for (const field of fields) {
    const at = parseDate(row && row[field]);
    if (at !== null) return at;
  }
  return null;
}

function newestFileMtime(dir) {
  let newest = null;
  const visit = (target) => {
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      return;
    }
    if (stat.isFile()) {
      newest = newest === null ? stat.mtimeMs : Math.max(newest, stat.mtimeMs);
      return;
    }
    if (!stat.isDirectory()) return;
    let entries;
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.length === 0) {
      newest = newest === null ? stat.mtimeMs : Math.max(newest, stat.mtimeMs);
      return;
    }
    for (const entry of entries) {
      visit(path.join(target, entry.name));
    }
  };
  visit(dir);
  return newest;
}

function experimentLivenessState(cwd, now) {
  const stateFile = path.join(cwd, EXPERIMENTS_RELATIVE_PATH);
  const experimentsDir = path.join(cwd, EXPERIMENTS_DIR_RELATIVE_PATH);
  const exists = fs.existsSync(stateFile) || fs.existsSync(experimentsDir);
  if (!exists) return { healthy: false, unhealthy: false };

  let newest = null;
  if (fs.existsSync(stateFile)) {
    for (const row of readJsonlFile(stateFile)) {
      const at = newestExperimentTimestamp(row);
      if (at !== null) newest = newest === null ? at : Math.max(newest, at);
    }
    if (newest === null) {
      try {
        newest = fs.statSync(stateFile).mtimeMs;
      } catch {}
    }
  }

  if (fs.existsSync(experimentsDir)) {
    const mtime = newestFileMtime(experimentsDir);
    if (mtime !== null) newest = newest === null ? mtime : Math.max(newest, mtime);
  }

  if (newest === null) return { healthy: false, unhealthy: false };
  const ageMs = now.getTime() - newest;
  return {
    healthy: ageMs <= 3 * DAY_MS,
    unhealthy: ageMs > 3 * DAY_MS,
  };
}

function latestById(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const id = normalizeSpaces(row && row.id);
    if (!id) continue;
    map.set(id, row);
  }
  return map;
}

function isOlderThan(value, days, now) {
  const ms = parseDate(value);
  return ms !== null && now.getTime() - ms > days * DAY_MS;
}

function lessonFlagsState(cwd, now) {
  const candidates = [];
  const candidateSources = new Set();

  for (const lesson of parseLessons(cwd)) {
    const source = `lesson:${lesson.id}`;
    const status = normalizeSpaces(lesson.meta && lesson.meta.status).toLowerCase();
    const detector = normalizeSpaces(lesson.meta && lesson.meta.detector);
    const needsDetector = lesson.verdict === 'fail'
      && !lesson.resolvedTag
      && status !== 'resolved'
      && !detector
      && isOlderThan(lesson.date, 7, now);
    if (!needsDetector) continue;

    candidateSources.add(source);
    candidates.push({
      what: `lesson ${lesson.id} has no detector, type one so it can self-heal`,
      owner: normalizeSpaces(lesson.meta && lesson.meta.scope) || 'operator',
      lane: 'code',
      ttlDays: 7,
      source,
    });
  }

  return { candidates, candidateSources };
}

function taskRef(task) {
  return normalizeSpaces(task && (task.display_id || task.id));
}

function taskSource(task) {
  const id = normalizeSpaces(task && task.id);
  return id ? `task:${id}` : '';
}

function taskResolved(task) {
  const status = normalizeSpaces(task && task.status).toLowerCase();
  const review = reviewObject(task);
  const metadata = task && task.metadata && typeof task.metadata === 'object' ? task.metadata : {};
  const approval = normalizeSpaces(review.approval_status || metadata.approval_status).toLowerCase();
  return ['done', 'accepted', 'closed'].includes(status)
    || ['accepted', 'approved', 'done', 'closed'].includes(approval);
}

function reviewObject(task) {
  const review = task && task.review;
  return review && typeof review === 'object' && !Array.isArray(review) ? review : {};
}

function taskWaitingOnHumanAccept(task) {
  if (!task || taskResolved(task)) return false;
  const status = normalizeSpaces(task.status).toLowerCase();
  const review = task.review;
  if (!review) return false;

  const reviewData = reviewObject(task);
  const metadata = task.metadata && typeof task.metadata === 'object' ? task.metadata : {};
  const approval = normalizeSpaces(reviewData.approval_status || metadata.approval_status).toLowerCase();
  if (['accepted', 'approved', 'done', 'closed'].includes(approval)) return false;
  if (status === 'review') return true;
  if (['pending', 'waiting', 'needs_accept', 'needs_acceptance', 'needs-human', 'needs_human'].includes(approval)) return true;
  if (reviewData.agent_certified === true || metadata.agent_certified === true) return true;

  const text = normalizeSpaces([
    typeof review === 'string' ? review : '',
    reviewData.status,
    reviewData.waiting_on,
    reviewData.next_action,
    reviewData.summary,
  ].join(' ')).toLowerCase();
  return /\bhuman\b/.test(text) && /\baccept|approval\b/.test(text);
}

function failedTaskNeedsAttention(task, now) {
  // Recency window: a failure nobody touched in 30 days is archaeology, not an
  // open loop. Flag only failures old enough to be ignored but fresh enough to
  // still matter.
  return normalizeSpaces(task && task.status).toLowerCase() === 'failed'
    && isOlderThan(task.updated_at, 2, now)
    && !isOlderThan(task.updated_at, 30, now);
}

function failedTaskBatchSource(tasks) {
  const ids = tasks.map((task) => normalizeSpaces(task && task.id)).filter(Boolean).sort();
  if (ids.length === 0) return '';
  const hash = crypto.createHash('sha1').update(ids.join('\n')).digest('hex').slice(0, 12);
  return `${FAILED_TASK_BATCH_PREFIX}${hash}`;
}

function failedTaskBatchWhat(tasks) {
  const refs = tasks.map(taskRef).filter(Boolean).sort();
  const shown = refs.slice(0, 5).map((ref) => ref.toLowerCase());
  const more = refs.length > shown.length ? ` and ${refs.length - shown.length} more` : '';
  const subject = refs.length === 1 ? '1 failed task needs' : `${refs.length} failed tasks need`;
  const targets = refs.length === 1 ? shown[0] : `${shown.join(', ')}${more}`;
  const action = refs.length === 1 ? `retry ${targets} or dissolve it` : `retry the useful ones or dissolve the rest (${targets})`;
  return `${subject} one decision: ${action}`;
}

function resolveWatchPath(cwd, watchPath) {
  return path.isAbsolute(watchPath) ? watchPath : path.join(cwd, watchPath);
}

function readWatchConfig(cwd) {
  const payload = readJsonFile(path.join(cwd, WATCH_CONFIG_RELATIVE_PATH));
  if (!Array.isArray(payload)) return [];
  return payload.map((entry) => {
    const watchPath = normalizeSpaces(entry && entry.path);
    const what = normalizeSpaces(entry && entry.what);
    const pattern = entry && entry.pattern !== undefined ? String(entry.pattern) : '';
    if (!watchPath || !what || !pattern) return null;
    let regex;
    try {
      regex = new RegExp(pattern);
    } catch {
      return null;
    }
    const lane = normalizeSpaces(entry.lane || 'code').toLowerCase();
    const ttlDays = Number(entry.ttl_days) > 0 ? Number(entry.ttl_days) : 3;
    return {
      path: watchPath,
      file_path: resolveWatchPath(cwd, watchPath),
      source: `watch:${watchPath}`,
      regex,
      lane: VALID_LANES.has(lane) ? lane : 'code',
      ttl_days: ttlDays,
      what,
    };
  }).filter(Boolean);
}

function watchMatch(entry) {
  try {
    if (!fs.existsSync(entry.file_path)) return { readable: false, matches: false };
    const content = fs.readFileSync(entry.file_path, 'utf8');
    entry.regex.lastIndex = 0;
    return { readable: true, matches: entry.regex.test(content) };
  } catch {
    return { readable: false, matches: false };
  }
}

function shortText(text, maxLength = 70) {
  const value = normalizeSpaces(text);
  if (value.length <= maxLength) return value;
  const clipped = value.slice(0, maxLength).replace(/\s+\S*$/g, '').trim();
  return clipped || value.slice(0, maxLength).trim();
}

function appendOpenedFromSource({
  what,
  owner = 'operator',
  lane = 'code',
  ttlDays = 3,
  source,
  probe,
  closeCondition = 'the source store resolves it',
}, cwd, now) {
  const event = {
    kind: 'opened',
    at: now.toISOString(),
    id: closeIdForSource(source),
    what,
    owner: normalizeSpaces(owner) || 'operator',
    lane: VALID_LANES.has(lane) ? lane : 'code',
    opened_at: now.toISOString(),
    ttl_days: Number(ttlDays) || 3,
    close_condition: normalizeSpaces(closeCondition) || 'the source store resolves it',
    source,
  };
  const normalizedProbe = normalizeSpaces(probe || '');
  if (normalizedProbe) event.probe = normalizedProbe;
  appendEvent(event, cwd);
  return event;
}

function upsertSourceFlag(candidate, cwd = process.cwd(), options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const source = normalizeSpaces(candidate && candidate.source);
  if (!source) throw new Error('source is required');

  const flags = openFlags(cwd, { now });
  const existing = flags.find((flag) => flag.source === source);
  if (!existing && flags.length >= MAX_OPEN_FLAGS) {
    return { filed: false, refreshed: false, reason: 'full' };
  }

  const event = appendOpenedFromSource({ ...candidate, source }, cwd, now);
  return { filed: true, refreshed: Boolean(existing), event };
}

function appendClosedFromSource(flag, cwd, now, note, proof = RESOLVED_IN_SOURCE_PROOF, preview = false) {
  const event = {
    kind: 'closed',
    at: now.toISOString(),
    id: flag.id,
    proof,
  };
  if (note) event.note = note;
  if (!preview) appendEvent(event, cwd);
  return event;
}

function taskReviewFlag(flag) {
  return flag && flag.source && flag.source.startsWith('task:')
    && canonicalWhat(flag.what).includes('has waited in review too long');
}

function autoCloseResolvedTaskReviewFlags(cwd, now, preview) {
  const tasksById = latestById(readTaskProjection(cwd));
  if (tasksById.size === 0) return [];

  const closed = [];
  const flags = foldEvents(readEvents(cwd), { now })
    .filter((flag) => flag.status === 'open' || flag.status === 'parked')
    .filter(taskReviewFlag);
  for (const flag of flags) {
    const watchedTaskId = flag.source.slice('task:'.length);
    const task = tasksById.get(watchedTaskId);
    if (!task || !taskResolved(task)) continue;
    const ref = taskRef(task) || watchedTaskId;
    const proof = `task ${ref.toLowerCase()} is closed in task projection`;
    const event = appendClosedFromSource(flag, cwd, now, null, proof, preview);
    closed.push({ flag, event, task_ref: ref });
  }
  return closed;
}

function taskReviewClosedLine(item) {
  return `auto-closed review reminder for task ${item.task_ref.toLowerCase()}.`;
}

function publicTaskReviewClosed(item) {
  return {
    id: item.event.id,
    task_ref: item.task_ref,
    proof: item.event.proof,
  };
}

function scanState(cwd = process.cwd(), options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const tasks = readTaskProjection(cwd);
  const tasksById = latestById(tasks);
  const missions = Array.from(latestById(readMissions(cwd)).values());
  const missionsById = latestById(missions);
  const watchEntries = readWatchConfig(cwd);
  const watchBySource = new Map(watchEntries.map((entry) => [entry.source, entry]));
  const usedCommands = usedCommandsSince(cwd, now, 30);
  const usageReady = usageHistoryReady(cwd, now);
  const pulseLiveness = pulseLivenessState(cwd, now);
  const experimentLiveness = experimentLivenessState(cwd, now);
  const rewardRegression = rewardRegressionState(cwd, now);
  const lessonFlags = lessonFlagsState(cwd, now);
  const openBySource = new Map();
  const dissolvedSources = new Set();
  const recentlyClosedSources = new Set();
  const autoClosed = [];

  // Dissolve is a durable verdict: a source the operator declared dead on
  // purpose must never re-open on a later scan. Recent closes get a 30-day
  // quiet period so a resolved source cannot immediately breed a new flag.
  for (const flag of foldEvents(readEvents(cwd), { now })) {
    if (flag.status === 'dissolved' && flag.source) dissolvedSources.add(flag.source);
    const closedAt = parseDate(flag.closed_at);
    const closedAge = closedAt === null ? null : now.getTime() - closedAt;
    if (flag.status === 'closed' && flag.source && closedAge !== null
      && closedAge >= 0 && closedAge <= 30 * DAY_MS) {
      recentlyClosedSources.add(flag.source);
    }
  }

  const failedTasks = Array.from(tasksById.values())
    .filter((task) => failedTaskNeedsAttention(task, now))
    .filter((task) => !dissolvedSources.has(taskSource(task)))
    .sort((a, b) => taskRef(a).localeCompare(taskRef(b)));
  const failedBatchSource = failedTaskBatchSource(failedTasks);

  for (const flag of openFlags(cwd, { now })) {
    if (flag.source) openBySource.set(flag.source, flag);
  }

  const closeFlag = (flag, note) => {
    const event = appendClosedFromSource(flag, cwd, now, note);
    autoClosed.push({ flag, event });
    openBySource.delete(flag.source);
    recentlyClosedSources.add(flag.source);
  };

  for (const flag of Array.from(openBySource.values())) {
    if (flag.source.startsWith('task:')) {
      const task = tasksById.get(flag.source.slice('task:'.length));
      const status = normalizeSpaces(task && task.status).toLowerCase();
      if (!task) {
        closeFlag(flag, 'task no longer in projection (done/archived)');
      } else if (!taskWaitingOnHumanAccept(task) || taskResolved(task) || status === 'failed') {
        closeFlag(flag);
      }
      continue;
    }
    if (flag.source.startsWith(FAILED_TASK_BATCH_PREFIX)) {
      if (flag.source !== failedBatchSource) closeFlag(flag);
      continue;
    }
    if (flag.source.startsWith('mission:')) {
      const mission = missionsById.get(flag.source.slice('mission:'.length));
      const status = normalizeSpaces(mission && mission.status).toLowerCase();
      if (status === 'complete' || status === 'completed' || status === 'stopped') closeFlag(flag);
      continue;
    }
    if (flag.source.startsWith('watch:')) {
      const entry = watchBySource.get(flag.source);
      if (!entry) continue;
      const matched = watchMatch(entry);
      if (matched.readable && !matched.matches) closeFlag(flag);
      continue;
    }
    if (flag.source.startsWith('usage:')) {
      const commandName = flag.source.slice('usage:'.length);
      if (usedCommands.has(commandName)) closeFlag(flag);
      continue;
    }
    if (flag.source.startsWith('lesson:')) {
      if (!lessonFlags.candidateSources.has(flag.source)) closeFlag(flag);
      continue;
    }
    if (flag.source === 'liveness:pulse') {
      if (pulseLiveness.healthy) closeFlag(flag);
      continue;
    }
    if (flag.source === 'liveness:experiments') {
      if (experimentLiveness.healthy) closeFlag(flag);
      continue;
    }
    if (flag.source === 'liveness:reward') {
      if (rewardRegression.healthy) closeFlag(flag);
    }
  }

  const opened = [];
  const openCandidate = (candidate) => {
    if (!candidate.source || openBySource.has(candidate.source)
      || dissolvedSources.has(candidate.source) || recentlyClosedSources.has(candidate.source)) return null;
    const event = appendOpenedFromSource(candidate, cwd, now);
    opened.push(event);
    openBySource.set(candidate.source, { ...event, status: 'open' });
    return event;
  };

  for (const task of tasks) {
    const currentTask = tasksById.get(normalizeSpaces(task && task.id));
    const source = taskSource(currentTask);
    const ref = taskRef(currentTask);
    if (!source || !ref) continue;
    if (taskWaitingOnHumanAccept(currentTask) && isOlderThan(currentTask.updated_at, 5, now)) {
      openCandidate({
        what: `task ${ref} has waited in review too long, accept it or send it back`,
        lane: 'code',
        ttlDays: 3,
        source,
      });
      continue;
    }
  }

  if (failedTasks.length > 0) {
    openCandidate({
      what: failedTaskBatchWhat(failedTasks),
      lane: 'code',
      ttlDays: 3,
      source: failedBatchSource,
    });
  }

  for (const candidate of lessonFlags.candidates) {
    openCandidate(candidate);
  }

  const staleMissions = missions
    .filter((mission) => ['running', 'planning'].includes(normalizeSpaces(mission.status).toLowerCase()))
    .filter((mission) => isOlderThan(mission.updated_at, 5, now))
    .sort((a, b) => (parseDate(a.updated_at) || 0) - (parseDate(b.updated_at) || 0));
  const missionCap = 10;
  const missionSkipped = Math.max(0, staleMissions.length - missionCap);
  for (const mission of staleMissions.slice(0, missionCap)) {
    const id = normalizeSpaces(mission.id);
    if (!id) continue;
    openCandidate({
      what: `mission ${shortText(mission.objective || id)} has not moved in days, resume it or stop it`,
      lane: 'code',
      ttlDays: 3,
      source: `mission:${id}`,
    });
  }

  for (const entry of watchEntries) {
    const matched = watchMatch(entry);
    if (!matched.readable || !matched.matches) continue;
    openCandidate({
      what: entry.what,
      lane: entry.lane,
      ttlDays: entry.ttl_days,
      source: entry.source,
    });
  }

  if (usageReady) {
    for (const commandName of knownCommands) {
      if (usedCommands.has(commandName)) continue;
      openCandidate({
        what: `command ${commandName} has zero uses in 30 days, kill it or defend it`,
        lane: 'code',
        ttlDays: 7,
        source: `usage:${commandName}`,
      });
    }
  }

  if (pulseLiveness.unhealthy) {
    openCandidate({
      what: 'the heartbeat has not ticked green in a day, the loop may be dead',
      lane: 'code',
      ttlDays: 1,
      source: 'liveness:pulse',
    });
  }

  if (experimentLiveness.unhealthy) {
    openCandidate({
      what: 'no experiment has run in three days, evolution is coasting',
      lane: 'code',
      ttlDays: 2,
      source: 'liveness:experiments',
    });
  }

  if (rewardRegression.unhealthy) {
    openCandidate({
      what: 'the last several heartbeats lost more than they gained, find what is failing and fix the loop',
      lane: 'code',
      ttlDays: 1,
      source: 'liveness:reward',
    });
  }

  return {
    opened,
    auto_closed: autoClosed,
    skipped: {
      missions: missionSkipped,
    },
  };
}

function publicScanOpened(event) {
  return {
    id: event.id,
    what: event.what,
    source: event.source,
    lane: event.lane,
    ttl_days: event.ttl_days,
  };
}

function publicScanClosed(item) {
  return {
    id: item.event.id,
    what: item.flag.what,
    source: item.flag.source,
    proof: item.event.proof,
  };
}

function commandScan(args, context = {}) {
  const { options } = parseArgs(args);
  const result = scanState(context.cwd, { now: context.now });

  if (options.json) {
    printJson({
      opened: result.opened.map(publicScanOpened),
      auto_closed: result.auto_closed.map(publicScanClosed),
      skipped: result.skipped,
      counts: {
        opened: result.opened.length,
        auto_closed: result.auto_closed.length,
      },
    });
    return 0;
  }

  const lines = [];
  for (const event of result.opened) {
    lines.push(`opened ${trimSentenceEnd(event.what).toLowerCase()}.`);
  }
  for (const item of result.auto_closed) {
    lines.push(`auto-closed ${trimSentenceEnd(item.flag.what).toLowerCase()}.`);
  }
  if (result.skipped.missions > 0) {
    lines.push(`skipped ${result.skipped.missions} stale missions due to cap.`);
  }
  if (lines.length === 0) {
    console.log('nothing new to open, nothing resolved.');
    return 0;
  }
  lines.forEach((line) => console.log(line));
  return 0;
}

function run(args = [], context = {}) {
  const subcommand = args[0];
  const rest = args.slice(1);
  try {
    if (!subcommand) {
      printHelp();
      return 2;
    }
    if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
      printHelp();
      return 0;
    }
    // `close <sub> --help` is a help request, not a run, sweep and scan mutate
    // the ledger (escalations, auto-closes), so never execute a subcommand just
    // to show usage.
    if (rest.includes('--help') || rest.includes('-h')) {
      printHelp();
      return 0;
    }
    if (rest.some(arg => arg.startsWith('--dry-run=') || (arg === '--dry-run' && subcommand !== 'sweep'))) {
      throw Error('use atris close sweep --dry-run to preview changes');
    }
    if (subcommand === 'add') return commandAdd(rest, context);
    if (subcommand === 'list') return commandList(rest, context);
    if (subcommand === 'park') return commandPark(rest, context);
    if (subcommand === 'parked') return commandParked(rest, context);
    if (subcommand === 'reopen') return commandReopen(rest, context);
    if (subcommand === 'done') return commandDone(rest, context);
    if (subcommand === 'dissolve') return commandDissolve(rest, context);
    if (subcommand === 'snooze') return commandSnooze(rest, context);
    if (subcommand === 'sweep') return commandSweep(rest, context);
    if (subcommand === 'scan') return commandScan(rest, context);
    if (subcommand === 'check') return commandCheck(rest, context);
    console.error(`unknown close command: ${subcommand}`);
    return 2;
  } catch (error) {
    console.error(`error: ${error.message || error}`);
    return 2;
  }
}

module.exports = {
  run,
  sweepState,
  scanState,
  closeIdForWhat,
  foldEvents,
  openFlags,
  parkedFlags,
  upsertSourceFlag,
  ledgerPath,
  readEvents,
  sweepLine,
};
