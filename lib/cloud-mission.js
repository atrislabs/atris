'use strict';

const fs = require('fs');
const path = require('path');
const { apiRequestJson } = require('../utils/api');
const { loadCredentials } = require('../utils/auth');

const VALID_CLOUD_LANES = new Set(['fast', 'pro', 'max']);
const TERMINAL_CLOUD_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_MAX_WATCH_MS = 30 * 60 * 1_000;

class CloudMissionError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CloudMissionError';
    this.exitCode = exitCode;
  }
}

function valueFlag(args, name) {
  const prefix = `${name}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg.startsWith(prefix)) return { present: true, value: arg.slice(prefix.length), index: i };
    if (arg === name) {
      const next = args[i + 1];
      return {
        present: true,
        value: next && !String(next).startsWith('--') ? String(next) : '',
        index: i,
      };
    }
  }
  return { present: false, value: '', index: -1 };
}

function parseCloudRunArgs(args) {
  const laneFlag = valueFlag(args, '--lane');
  const agentFlag = valueFlag(args, '--agent');
  if (laneFlag.present && !laneFlag.value) {
    throw new CloudMissionError('--lane requires one of: fast, pro, max', 2);
  }
  if (agentFlag.present && !agentFlag.value) {
    throw new CloudMissionError('--agent requires an agent id', 2);
  }
  const lane = laneFlag.value || 'fast';
  if (!VALID_CLOUD_LANES.has(lane)) {
    throw new CloudMissionError(`invalid --lane "${lane}". expected fast, pro, or max`, 2);
  }

  const textParts = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--cloud' || arg === '--json') continue;
    if (arg === '--lane') {
      i += 1;
      continue;
    }
    if (arg.startsWith('--lane=')) continue;
    if (arg === '--agent') {
      i += 1;
      continue;
    }
    if (arg.startsWith('--agent=')) continue;
    if (arg.startsWith('--')) {
      throw new CloudMissionError(`unsupported cloud mission flag: ${arg}`, 2);
    }
    textParts.push(arg);
  }
  const text = textParts.join(' ').trim();
  if (!text) {
    throw new CloudMissionError('usage: atris mission run "<intent>" --cloud [--lane fast|pro|max]', 2);
  }
  const parsed = { text, lane, asJson: args.includes('--json') };
  if (agentFlag.present) parsed.agentId = agentFlag.value;
  return parsed;
}

function parseCloudStatusArgs(args) {
  const cloudFlag = valueFlag(args, '--cloud');
  if (!cloudFlag.present || !cloudFlag.value) {
    throw new CloudMissionError('usage: atris mission status --cloud <task_id> [--watch]', 2);
  }
  return {
    taskId: cloudFlag.value,
    watch: args.includes('--watch'),
    asJson: args.includes('--json'),
  };
}

function credentialsToken(load = loadCredentials) {
  const credentials = load();
  const token = credentials && String(credentials.token || '').trim();
  if (!token) throw new CloudMissionError('not logged in. run: atris login', 1);
  return token;
}

function requestError(result) {
  const status = result && result.status ? ` (${result.status})` : '';
  const backendDetail = result && result.data && result.data.detail;
  const errorDetail = result && (result.error || backendDetail);
  const detail = errorDetail ? `: ${errorDetail}` : '';
  const hint = /business/i.test(String(backendDetail || errorDetail || ''))
    ? '\ntry: --agent <id of a business-attached agent>'
    : '';
  const error = new CloudMissionError(`cloud mission request failed${status}${detail}${hint}`, 1);
  error.status = result && result.status ? result.status : 0;
  error.detail = errorDetail ? String(errorDetail) : '';
  return error;
}

// Every cloud mission carries the receipt voice contract: the wish text is the
// operator's words, but how the cloud reports back is ours. Without this, the
// cloud invents its own receipt style (emoji, em dashes, made-up timestamps).
const RECEIPT_VOICE_CONTRACT = 'When you finish, report back in plain sentences: say what you did and how you know it worked. No emoji, no em dashes, no headings, and never invent timestamps or ids; only state times and identifiers you were actually given.';

function withReceiptVoice(text) {
  const body = String(text || '').trim();
  if (!body || body.includes(RECEIPT_VOICE_CONTRACT)) return body;
  return `${body}\n\n${RECEIPT_VOICE_CONTRACT}`;
}

async function enqueueCloudMission({
  text,
  lane = 'fast',
  agentId,
  businessId,
  idempotencyKey,
  budgetUsd,
}, deps = {}) {
  if (!VALID_CLOUD_LANES.has(lane)) {
    throw new CloudMissionError(`invalid --lane "${lane}". expected fast, pro, or max`, 2);
  }
  const token = credentialsToken(deps.loadCredentials || loadCredentials);
  const request = deps.apiRequestJson || apiRequestJson;
  const body = { text: withReceiptVoice(text), lane };
  if (agentId) body.agent_id = agentId;
  if (businessId) body.business_id = businessId;
  if (idempotencyKey !== undefined) body.idempotency_key = idempotencyKey;
  if (budgetUsd !== undefined) body.budget_usd = budgetUsd;
  const response = await request('/atris2/missions', {
    method: 'POST',
    token,
    body,
  });
  if (!response || !response.ok) throw requestError(response);
  if (!response.data || !response.data.task_id) {
    throw new CloudMissionError('cloud mission response did not include task_id', 1);
  }
  return response.data;
}

function disputedCheck(row) {
  const { failedCheck, failedEvidence } = require('./receipt-evidence');
  return (row.ok !== undefined && row.ok !== true)
    || (row.passed !== undefined && row.passed !== true)
    || (row.exit != null && row.exit !== 0)
    || failedCheck(row) || failedCheck(row.referee) || failedEvidence(row);
}

function proofCheckPassed(check) {
  if (!check || typeof check !== 'object' || disputedCheck(check)) return false;
  const states = [check.status, check.state].filter(value => value != null);
  return (check.passed === true || states.length > 0) && states.every(value =>
    typeof value === 'string' && ['passed', 'pass', 'ok', 'done'].includes(value.toLowerCase()));
}

// A cached result does not turn a failed or unfinished execution into proof.
function canShowProof(row) {
  return [row?.status, row?.state].every(value =>
    value == null || (typeof value === 'string' && ['done', 'completed', 'complete', 'passed', 'success'].includes(value.toLowerCase())));
}

// A public card and a legacy result may coexist. Inspect both, including
// their parent decisions. An absent check is never a positive verdict.
function cloudEvidence(source) {
  const records = [source, source.card, source.mission].filter(Boolean);
  const evidence = records.flatMap(row => [row, row.result, row.proof, row.result?.proof]).filter(Boolean);
  const groups = evidence.flatMap(row => [row.checks, row.check_results]).filter(rows => rows != null);
  const failed = groups.find(rows => Array.isArray(rows) && rows.some(row => !proofCheckPassed(row)));
  const checks = failed || groups.find(rows => Array.isArray(rows) && rows.length) || [];
  const complete = evidence.every(canShowProof);
  const disputed = evidence.some(disputedCheck) || Boolean(failed)
    || groups.some(rows => !Array.isArray(rows) || rows.length === 0);
  return { complete, disputed, checks, passed: complete && !disputed && checks.length > 0 };
}

// The task endpoint and the public mission card use different names for
// the same ID. Do not borrow a nested card's proof or approval target.
function requireMissionIdentity(payload, expected) {
  const records = [payload, payload?.mission, payload?.card].filter(Boolean);
  const ids = records.flatMap(row => [row.mission_id, row.task_id, row.id])
    .filter(id => id != null);
  if (!ids.length && payload?.run_id != null) ids.push(payload.run_id);
  const bound = ids.length > 0;
  const wanted = expected ?? ids[0];
  for (const row of records) {
    for (const proof of [row.proof, row.result?.proof]) {
      if (proof?.mission_id != null) ids.push(proof.mission_id);
      if (proof?.task_id != null) ids.push(proof.task_id);
    }
  }
  if (!bound || typeof wanted !== 'string' || !wanted.trim() || ids.some(id => id !== wanted)) {
    const error = new CloudMissionError('Could not confirm which cloud mission this response belongs to.', 1);
    error.code = 'MISSION_IDENTITY';
    throw error;
  }
  return payload;
}

async function fetchCloudMissionStatus(taskId, deps = {}) {
  const token = credentialsToken(deps.loadCredentials || loadCredentials);
  const request = deps.apiRequestJson || apiRequestJson;
  const response = await request(`/atris2/missions/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    token,
  });
  if (!response || !response.ok) throw requestError(response);
  if (!response.data || !response.data.task_id || !response.data.status) {
    throw new CloudMissionError('cloud mission response did not include task_id and status', 1);
  }
  return requireMissionIdentity(response.data, taskId);
}

async function fetchCurrentCloudMission(deps = {}) {
  const token = credentialsToken(deps.loadCredentials || loadCredentials);
  const request = deps.apiRequestJson || apiRequestJson;
  // This route is owned by the mission-core backend. Keep the client call here
  // while that backend change lands; the human command layer translates a 404.
  const response = await request('/atris2/missions/current', {
    method: 'GET',
    token,
  });
  if (!response || !response.ok) throw requestError(response);
  if (!response.data || !(response.data.mission_id || response.data.task_id || response.data.id || response.data.mission || response.data.card)) {
    throw new CloudMissionError('current cloud mission response did not include a mission', 1);
  }
  return response.data;
}

async function updateCloudMission(taskId, action, body = {}, deps = {}) {
  const token = credentialsToken(deps.loadCredentials || loadCredentials);
  const request = deps.apiRequestJson || apiRequestJson;
  const response = await request(`/mission-control/missions/${encodeURIComponent(taskId)}/${action}`, {
    method: 'POST',
    token,
    body,
  });
  if (!response || !response.ok) throw requestError(response);
  return response.data || {};
}

async function fetchCloudMissionChecks(taskId, deps = {}) {
  const token = credentialsToken(deps.loadCredentials || loadCredentials);
  const request = deps.apiRequestJson || apiRequestJson;
  const response = await request(`/mission-control/missions/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    token,
  });
  if (!response || !response.ok) throw requestError(response);
  return response.data || {};
}

function appendCloudMissionReceipt(root, receipt) {
  const stateDir = path.join(root, '.atris', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, 'missions.jsonl');
  fs.appendFileSync(file, `${JSON.stringify(receipt)}\n`, 'utf8');
  return file;
}

function cloudMissionSummary(mission) {
  if (mission && mission.result && typeof mission.result === 'object' && mission.result.summary) {
    return String(mission.result.summary);
  }
  if (mission && typeof mission.result === 'string' && mission.result.trim()) return mission.result.trim();
  if (mission && mission.summary) return String(mission.summary);
  return 'not available yet';
}

function cloudStatusLines(mission) {
  return [
    `cloud mission: ${mission.task_id}`,
    `  status: ${mission.status}`,
    `  lane: ${mission.lane || 'unknown'}`,
    `  summary: ${cloudMissionSummary(mission)}`,
  ];
}

function printCloudStatus(mission, asJson, log) {
  if (asJson) {
    log(JSON.stringify(mission, null, 2));
    return;
  }
  for (const line of cloudStatusLines(mission)) log(line);
}

async function runCloudMissionCommand(args, options = {}) {
  const log = options.log || console.log;
  const error = options.error || console.error;
  try {
    const parsed = parseCloudRunArgs(args);
    const mission = await enqueueCloudMission(parsed, options);
    const receipt = {
      cloud: true,
      task_id: mission.task_id,
      lane: mission.lane || parsed.lane,
      text: parsed.text,
    };
    appendCloudMissionReceipt(options.root || process.cwd(), receipt);
    if (parsed.asJson) {
      log(JSON.stringify({ ok: true, action: 'cloud_mission_enqueued', mission, receipt }, null, 2));
    } else {
      log(`cloud mission queued: ${mission.task_id}`);
      log(`lane: ${receipt.lane}`);
      log(`next: atris mission status --cloud ${mission.task_id}`);
    }
    return { exitCode: 0, mission, receipt };
  } catch (caught) {
    error(caught.message || String(caught));
    return { exitCode: caught.exitCode || 1, error: caught };
  }
}

async function statusCloudMissionCommand(args, options = {}) {
  const log = options.log || console.log;
  const error = options.error || console.error;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now || Date.now;
  const pollIntervalMs = options.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;
  const maxWatchMs = options.maxWatchMs || DEFAULT_MAX_WATCH_MS;
  try {
    const parsed = parseCloudStatusArgs(args);
    const startedAt = now();
    while (true) {
      const mission = await fetchCloudMissionStatus(parsed.taskId, options);
      printCloudStatus(mission, parsed.asJson, log);
      const terminal = TERMINAL_CLOUD_STATUSES.has(mission.status);
      if (!parsed.watch) return { exitCode: 0, mission };
      if (terminal) return { exitCode: mission.status === 'completed' ? 0 : 1, mission };
      const elapsed = now() - startedAt;
      if (elapsed >= maxWatchMs) {
        error(`cloud mission watch timed out after ${Math.round(maxWatchMs / 60_000)} minutes`);
        return { exitCode: 1, mission, timedOut: true };
      }
      await sleep(Math.min(pollIntervalMs, maxWatchMs - elapsed));
    }
  } catch (caught) {
    error(caught.message || String(caught));
    return { exitCode: caught.exitCode || 1, error: caught };
  }
}

module.exports = {
  proofCheckPassed,
  cloudEvidence,
  canShowProof,
  VALID_CLOUD_LANES,
  RECEIPT_VOICE_CONTRACT,
  withReceiptVoice,
  parseCloudRunArgs,
  enqueueCloudMission,
  fetchCloudMissionStatus,
  requireMissionIdentity,
  fetchCurrentCloudMission,
  updateCloudMission,
  fetchCloudMissionChecks,
  appendCloudMissionReceipt,
  runCloudMissionCommand,
  statusCloudMissionCommand,
};
