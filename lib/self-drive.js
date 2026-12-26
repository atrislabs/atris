'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./json-file');
const { openHumanAsks } = require('./mission-human-asks');

const HUMAN_BLOCKING_REASONS = new Set(['auth-required', 'model-unavailable', 'rate-limit-exceeded-wall']);
const OPEN_TASK_STATUSES = new Set(['open', 'claimed', 'review']);

// A mission held in a protected lane (security, money, deploys, a diff that
// needs review) waits for a person by design. Filing an agent task to "get it
// moving again" asks an agent to undo a hold only a human may lift.
function isHumanBlockingReason(reason) {
  return HUMAN_BLOCKING_REASONS.has(reason) || /^protected-lane-/.test(String(reason || ''));
}

const SWARLO_HUB = process.env.SWARLO_HUB_URL || process.env.SWARLO_HUB || 'http://localhost:8090';
const SWARLO_HUB_ID = process.env.SWARLO_HUB_ID || 'atris';
const SWARLO_FLEET_TIMEOUT_MS = 3000;
const SWARLO_ESCALATIONS_CHANNEL = 'escalations';

// A token out of one swarlo identity file (SWARLO_CONFIG target or a
// per-member identity config.json). Both field names are accepted.
function tokenFromIdentityFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const token = parsed && (parsed.token || parsed.api_key);
    return typeof token === 'string' && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
}

// The shared ~/.swarlo/config.json only counts as a member's identity when
// it names that member; any other member's key must not be borrowed.
function sharedConfigTokenForMember(member) {
  const file = path.join(require('os').homedir(), '.swarlo', 'config.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && String(parsed.member_id || '') === member) {
      const token = parsed.api_key || parsed.token;
      if (typeof token === 'string' && token.trim()) return token.trim();
    }
  } catch {}
  return null;
}

// Explicit per-member identity first: SWARLO_TOKEN/SWARLO_API_KEY, then
// SWARLO_CONFIG, then the member's own ~/.swarlo/identities dir (the layout
// `atris fleet up` writes, shared through lib/swarlo-members.js). When a
// specific member is named — the mission owner or SWARLO_MEMBER_ID — the
// shared newest-key fallback is never used: posting as the wrong member is
// worse than not posting. With no member named, the old newest .key scan
// still applies.
function loadSwarloApiKey(member) {
  const explicit = process.env.SWARLO_TOKEN || process.env.SWARLO_API_KEY;
  if (explicit) return explicit;
  const named = String(member || process.env.SWARLO_MEMBER_ID || '').trim();
  const configFile = process.env.SWARLO_CONFIG;
  if (configFile) {
    const token = tokenFromIdentityFile(configFile);
    if (token) return token;
    // An unreadable SWARLO_CONFIG does not block the member's own identity
    // dir below; it only loses to a working explicit file.
  }
  if (named) {
    try {
      const found = require('./swarlo-members').findMemberToken(named, {
        server: process.env.SWARLO_HUB_URL || process.env.SWARLO_HUB || SWARLO_HUB,
        hub: process.env.SWARLO_HUB_ID || SWARLO_HUB_ID,
      });
      if (found) return found;
    } catch {}
    return sharedConfigTokenForMember(named);
  }
  const keyDir = path.join(require('os').homedir(), '.swarlo');
  let files;
  try {
    // Newest key first: the hub DB rotates and old keys 401, so mtime beats
    // lexicographic order (live repro 2026-07-10: first-sorted key was dead,
    // the most recently minted one was valid).
    files = fs.readdirSync(keyDir)
      .filter((name) => name.endsWith('.key'))
      .map((name) => {
        const full = path.join(keyDir, name);
        let mtime = 0;
        try { mtime = fs.statSync(full).mtimeMs; } catch (error) { /* skip */ }
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch (error) {
    return null;
  }
  if (!files.length) return null;
  const key = fs.readFileSync(files[0].full, 'utf8').trim();
  return key || null;
}

// Default synchronous HTTP transport: shells out to curl so this stays
// callable from handleMissionBlocker without turning it into an async fn
// (existing callers in commands/mission.js read the return value inline).
function curlPost(url, { headers, body, timeoutMs }) {
  const { spawnSync } = require('child_process');
  // Headers go through stdin: other users of the machine can read a command line.
  const args = ['-sS', '-o', '-', '-w', '\n%{http_code}', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-X', 'POST', '-H', '@-'];
  const input = Object.entries(headers || {}).map(([key, value]) => `${key}: ${value}\n`).join('');
  args.push('-d', body, url);
  const result = spawnSync('curl', args, { encoding: 'utf8', input });
  if (result.error || result.status !== 0) {
    return { ok: false, status: 0, body: '' };
  }
  const output = result.stdout || '';
  const lastNewline = output.lastIndexOf('\n');
  const statusCode = Number(output.slice(lastNewline + 1).trim());
  const responseBody = lastNewline >= 0 ? output.slice(0, lastNewline) : '';
  return { ok: statusCode >= 200 && statusCode < 300, status: statusCode, body: responseBody };
}

function postBlockerToFleet({ task, blockerClass, stopReason, mission }, injected = {}) {
  const loadKey = injected.loadSwarloApiKey || loadSwarloApiKey;
  const httpPost = injected.httpPost || curlPost;
  const channel = SWARLO_ESCALATIONS_CHANNEL;
  try {
    const owner = mission && typeof mission.owner === 'string' ? mission.owner.trim() : '';
    const apiKey = loadKey(owner || undefined);
    if (!apiKey) return { posted: false, channel };
    const ref = taskRef(task);
    const content = `Mission blocker filed with no local engine ready: ${ref}: ${String(stopReason || blockerClass).trim()}. Mission: ${String(mission?.objective || mission?.id || '').trim()}.`;
    const response = httpPost(`${SWARLO_HUB}/api/${SWARLO_HUB_ID}/channels/${channel}/posts`, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ content, kind: 'alert', task_key: ref }),
      timeoutMs: SWARLO_FLEET_TIMEOUT_MS,
    });
    if (!response || !response.ok) return { posted: false, channel };
    return { posted: true, channel };
  } catch (error) {
    return { posted: false, channel };
  }
}

function reasonClass(value) {
  const reason = String(value || 'blocked').trim().toLowerCase();
  return reason.replace(/\s+/g, '-').slice(0, 120) || 'blocked';
}

function clipPlainClause(value, max) {
  const plain = String(value || '')
    .replace(/["'“”‘’]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '');
  if (plain.length <= max) return plain;
  const clipped = plain.slice(0, max + 1);
  const boundary = clipped.lastIndexOf(' ');
  return clipped.slice(0, boundary > 0 ? boundary : max).trim();
}

function shortObjectiveClause(value) {
  const plain = String(value || '')
    .replace(/["'“”‘’]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const boundary = plain.search(/:|[.!?](?=\s|$)/);
  const clause = boundary > 0 ? plain.slice(0, boundary) : plain;
  return clause.charAt(0).toLowerCase() + clause.slice(1);
}

function plainStopReason(value) {
  const raw = String(value || 'blocked').trim().toLowerCase();
  const repeated = /^repeated[-_ ]+error\s*[:/ -]*/.test(raw);
  const plain = raw
    .replace(/^repeated[-_ ]+error\s*[:/ -]*/, '')
    .replace(/["'“”‘’]/g, '')
    .replace(/[_:/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'blocked';
  return repeated ? `${plain} repeatedly` : plain;
}

function missionBlockerTitle(objective, stopReason) {
  const max = 80;
  const fixedLength = 'get '.length + ' moving again: '.length;
  const objectiveClause = shortObjectiveClause(objective) || 'mission';
  const reasonClause = plainStopReason(stopReason);
  const shortObjective = clipPlainClause(objectiveClause, max - fixedLength - 16);
  const shortReason = clipPlainClause(reasonClause, max - fixedLength - shortObjective.length);
  return `get ${shortObjective} moving again: ${shortReason}`;
}

function taskRef(task) {
  return task?.display_id || task?.legacy_ref || task?.id || null;
}

function defaultDependencies() {
  const taskDb = require('./task-db');
  return {
    taskDb,
    resolveEngineForRole: require('./engine-registry').resolveEngineForRole,
    dispatchToEngine: require('./fleet').dispatchToEngine,
    recordDispatchOutcome: require('./fleet').recordDispatchOutcome,
    clock: Date.now,
    createAgentWorktree: require('../commands/worktree').createAgentWorktree,
  };
}

function projectTasks(taskDb, db, workspaceRoot) {
  if (typeof taskDb.taskProjection !== 'function') return;
  const file = path.join(workspaceRoot, '.atris', 'state', 'tasks.projection.json');
  writeFileAtomic(file, `${JSON.stringify(taskDb.taskProjection(db, { workspaceRoot, limit: null }), null, 2)}\n`);
}

function handleMissionBlocker({ mission, stopReason, workspaceRoot, appendEvent }, injected = {}) {
  if (!mission || !mission.id) return { taskId: null, dispatched: false, engine: null, reason: 'missing mission' };
  const blockerClass = reasonClass(stopReason || mission.stop_reason || mission.last_tick_reason);
  if (isHumanBlockingReason(blockerClass) || openHumanAsks(mission.human_asks).length) {
    return { taskId: null, dispatched: false, engine: null, reason: 'human-blocking' };
  }
  if (['ready', 'complete', 'stopped'].includes(String(mission.status || '').toLowerCase())) {
    return { taskId: null, dispatched: false, engine: null, reason: 'stop condition met' };
  }

  const deps = { ...defaultDependencies(), ...injected };
  const root = path.resolve(workspaceRoot || process.cwd());
  const db = deps.taskDb.open();
  const scopedRoot = deps.taskDb.workspaceRoot ? deps.taskDb.workspaceRoot(root) : root;
  const rows = deps.taskDb.withTaskDisplayRefs(deps.taskDb.listTasks(db, { workspaceRoot: scopedRoot }));
  const matching = rows.filter((row) => row.metadata?.mission_id === mission.id
    && row.metadata?.mission_blocker_class === blockerClass);
  const existing = matching.find((row) => OPEN_TASK_STATUSES.has(row.status));
  let task = existing;

  if (task) {
    return { taskId: taskRef(task), dispatched: false, engine: null, reason: 'existing blocker task' };
  }

  const evidence = String(mission.receipt_path || mission.last_tick_reason || stopReason || blockerClass).trim();
  const objective = String(mission.objective || mission.id).trim();
  const fullStopReason = String(stopReason || blockerClass).trim();
  const blockerMetadata = {
    mission_id: mission.id,
    mission_objective: objective,
    mission_blocker_class: blockerClass,
    stop_reason: fullStopReason,
    evidence,
  };
  const latestClosed = matching
    .filter(row => !OPEN_TASK_STATUSES.has(row.status))
    .sort((a, b) => Number(b.updated_at || b.created_at || 0) - Number(a.updated_at || a.created_at || 0))[0];
  if (latestClosed && typeof deps.taskDb.reopenTask === 'function') {
    const reopened = deps.taskDb.reopenTask(db, {
      id: latestClosed.id,
      actor: 'self-drive',
      reason: `mission blocker fired again: ${blockerClass}`,
      metadata: blockerMetadata,
    });
    if (reopened.reopened) {
      const refreshed = deps.taskDb.withTaskDisplayRefs(deps.taskDb.listTasks(db, { workspaceRoot: scopedRoot }));
      task = refreshed.find(row => row.id === latestClosed.id) || reopened.row;
      if (task && typeof deps.taskDb.noteTask === 'function') {
        deps.taskDb.noteTask(db, {
          id: task.id,
          actor: 'self-drive',
          content: `Mission blocker reopened.\nMission objective: ${objective}\nStop reason: ${fullStopReason}\nEvidence: ${evidence}`,
        });
      }
      projectTasks(deps.taskDb, db, scopedRoot);
      appendEvent?.('mission_blocker_task_reopened', {
        task_id: taskRef(task),
        stop_reason: fullStopReason,
        blocker_class: blockerClass,
      });
    }
  }

  if (!task) {
    const title = missionBlockerTitle(objective, fullStopReason);
    const created = deps.taskDb.addTask(db, {
      title,
      tag: 'mission-blocker',
      workspaceRoot: scopedRoot,
      sourceKey: `mission-blocker:${mission.id}:${blockerClass}`,
      metadata: blockerMetadata,
    });
    const refreshed = deps.taskDb.withTaskDisplayRefs(deps.taskDb.listTasks(db, { workspaceRoot: scopedRoot }));
    task = refreshed.find((row) => row.id === created.id) || deps.taskDb.getTask(db, created.id);
    if (created.inserted !== false && task && typeof deps.taskDb.noteTask === 'function') {
      deps.taskDb.noteTask(db, {
        id: task.id,
        actor: 'self-drive',
        content: `Mission objective: ${objective}\nStop reason: ${fullStopReason}\nEvidence: ${evidence}`,
      });
    }
    projectTasks(deps.taskDb, db, scopedRoot);
    if (created.inserted === false) {
      return { taskId: taskRef(task), dispatched: false, engine: null, reason: 'existing blocker task' };
    }
    if (created.inserted !== false) {
      appendEvent?.('mission_blocker_task_filed', {
        task_id: taskRef(task),
        stop_reason: String(stopReason || blockerClass),
        blocker_class: blockerClass,
      });
    }
  }

  const ref = taskRef(task);
  const engine = deps.resolveEngineForRole('executor', scopedRoot);
  if (!engine) {
    const fleet = postBlockerToFleet({ task, blockerClass, stopReason, mission }, injected);
    if (fleet.posted) {
      appendEvent?.('mission_blocker_fleet_escalated', {
        task_id: ref,
        blocker_class: blockerClass,
        channel: fleet.channel,
      });
      return { taskId: ref, dispatched: false, engine: null, fleet_posted: true, reason: 'no ready executor engine; escalated to fleet' };
    }
    return { taskId: ref, dispatched: false, engine: null, fleet_posted: false, reason: 'no ready executor engine' };
  }

  try {
    if (task.status === 'open' && typeof deps.taskDb.claimTask === 'function') {
      const claim = deps.taskDb.claimTask(db, { id: task.id, claimedBy: `fleet-${engine.id}` });
      if (!claim.claimed) return { taskId: ref, dispatched: false, engine: null, reason: 'existing blocker task' };
      task = { ...task, ...claim.row };
    }
    const worktree = deps.createAgentWorktree({
      root: scopedRoot,
      agent: engine.id,
      task: `mission-blocker-${String(ref).toLowerCase()}`,
    });
    const pin = {
      model: engine.roster_model || '',
      effort: engine.roster_effort || '',
      maxSeconds: Number(engine.roster_max_seconds) || 0,
    };
    const startedMs = deps.clock();
    const dispatched = deps.dispatchToEngine({
      task,
      engine: engine.id,
      worktreePath: worktree.path,
      root: scopedRoot,
      ...(engine.roster_model ? { model: engine.roster_model } : {}),
      ...(engine.roster_effort ? { effort: engine.roster_effort } : {}),
      ...(engine.roster_max_seconds ? { maxSeconds: engine.roster_max_seconds } : {}),
    });
    // How the engine did goes through the same health and run-record calls
    // as every other dispatch, so a stalled blocker build benches it.
    const run = dispatched && typeof dispatched === 'object' && typeof dispatched.then !== 'function'
      ? deps.recordDispatchOutcome(scopedRoot, {
        engine: engine.id,
        pin,
        startedMs,
        endedMs: deps.clock(),
        result: dispatched,
        job: 'build',
        task: ref,
        source: 'mission blocker',
        member: mission.owner || '',
      })
      : null;
    projectTasks(deps.taskDb, db, scopedRoot);
    appendEvent?.('mission_blocker_dispatched', {
      task_id: ref,
      engine: engine.id,
      blocker_class: blockerClass,
      worktree_path: worktree.path,
      ...(run ? { outcome: run.outcome } : {}),
    });
    return { taskId: ref, dispatched: true, engine: engine.id, reason: 'dispatched', ...(run ? { outcome: run.outcome, ...(run.detail ? { detail: run.detail } : {}) } : {}) };
  } catch (error) {
    return { taskId: ref, dispatched: false, engine: engine.id, reason: error.message || String(error) };
  }
}

module.exports = { handleMissionBlocker, reasonClass, HUMAN_BLOCKING_REASONS, isHumanBlockingReason, loadSwarloApiKey, postBlockerToFleet };
