'use strict';

// Read the desktop's own evidence and the existing cloud status endpoints.
// An awake business computer, a timed agent and a completed task are separate facts.
const fs = require('node:fs');
const path = require('node:path');
const { apiRequestJson } = require('../utils/api');
const { loginToken, parseArgs, relativeTime, clip } = require('../lib/business-target');
const { mainCheckoutRoot } = require('../lib/engine-registry');
const { businessDashboardUrl, parseBusinessSelector } = require('../lib/dashboard-links');

const usage = 'atris team status [--business <slug>] [--json]';
const plain = text => clip(String(text || '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' '), 130);
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const time = value => Date.parse(value || '') || 0;

// Match the three visible decisions on project home. Older task titles can
// contain runner instructions. Keep their count, never fall back to the body.
function blockedSummary(tasks) {
  const waiting = tasks.filter(task => task.needs_approval === true);
  const approvalTitles = [];
  for (const { title } of waiting) {
    if (typeof title !== 'string' || /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(title)) continue;
    const clean = title.replace(/\s+/g, ' ').trim();
    if (/you are working as|first read (?:\/|atris\/)|\[redacted_path\]|\batris\/team\/|\b(?:member|mission|soul)\.md\b/i.test(clean)) continue;
    const label = plain(require('../lib/owner-brief').redacted(clean));
    if (label) approvalTitles.push(label);
    if (approvalTitles.length === 3) break;
  }
  return { count: tasks.length, approvals: waiting.length, approvalTitles };
}

function read(file, errors) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (object(data)) return data;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
  }
  errors.push('could not read ' + path.basename(file));
  return null;
}

function localStatus(root, now, errors) {
  const project = mainCheckoutRoot(root) || root;
  const dir = path.join(project, '.atris', 'state');
  const state = read(path.join(dir, 'member-loops.json'), errors);
  if (state && !object(state.members)) errors.push('invalid local team settings');
  if (errors.length) return { project: plain(path.basename(project)), members: [], unavailable: true };
  const members = [];
  for (const [member, settings] of Object.entries(state?.members || {})) {
    if (settings?.on !== true) continue;
    if (!/^[a-z0-9_-]+$/i.test(member)) { errors.push('invalid local member name'); continue; }
    const file = path.join(dir, 'member-loops', member);
    const last = read(file + '.latest.json', errors);
    const lock = read(file + '.lock.json', errors);
    const finished = time(last?.finished_at);
    const checked = Math.max(finished, time(settings.lastTickAt), time(settings.lastBackgroundTickAt));
    const interval = Number(settings.intervalMinutes) || 15;
    // Allow one missed interval and one minute of timer jitter.
    const overdue = Boolean(checked && now - checked > (interval * 2 + 1) * 60000);
    const started = time(lock?.started_at);
    const leased = lock?.expires_at_ms > now && started > finished && started <= now;
    const hold = settings.keepWorking?.pausedReason ? settings.keepWorking : settings;
    const paused = hold.pausedReason && (!finished || !hold.lastOutcomeAt || time(hold.lastOutcomeAt) >= finished);
    let status = last?.status || (checked ? 'checked' : 'no_report');
    let detail = '';
    if (leased) status = 'run_started';
    else if (settings.lastError || status === 'failed') {
      status = 'failed';
      detail = settings.lastError || last?.reason;
    } else if (last?.needs_user || status === 'needs_user') {
      status = 'needs_user';
      detail = last.ask || last.reason;
    } else if (paused) {
      status = 'paused';
      detail = hold.pausedReason;
    } else if (status === 'waiting' || status === 'blocked') {
      detail = last.reason;
    } else if (overdue) status = 'overdue';
    members.push({ member, status: plain(status), detail: plain(detail), lastCheck: checked ? new Date(checked).toISOString() : null,
      startedAt: leased ? new Date(started).toISOString() : null, overdue: overdue && !leased, lastResult: plain(last?.status) || null });
  }
  const rank = r => r.status === 'needs_user' ? 0 : r.status === 'failed' ? 1 : r.overdue || ['waiting', 'blocked', 'paused'].includes(r.status) ? 2 : 3;
  members.sort((a, b) => rank(a) - rank(b) || a.member.localeCompare(b.member));
  return { project: plain(path.basename(project)), members };
}

async function cloudStatus(slug, deps, errors) {
  const selector = parseBusinessSelector(slug);
  if (!selector) { errors.push('use a business slug, id or project dashboard link'); return null; }
  const token = await loginToken(deps).catch(() => '');
  if (!token) { errors.push('sign in with atris login to check cloud work'); return null; }
  const request = deps.apiRequestJson || apiRequestJson;
  async function get(url, label, valid) {
    try {
      const res = await request(url, { method: 'GET', token, timeoutMs: 8000 });
      if (res?.ok && valid(res.data)) return res.data;
    } catch { /* Do not print raw server responses or request credentials. */ }
    errors.push('could not read ' + label);
    return null;
  }
  const businesses = await get('/business/workspace-picker', 'businesses', Array.isArray);
  if (!businesses) return null;
  const matches = businesses.filter(b => b?.id && (b.slug === selector.key || b.id === selector.key));
  if (matches.length !== 1) { errors.push('check the business slug with atris business list'); return null; }
  const b = matches[0];
  const base = '/business/' + encodeURIComponent(b.id);
  const [machine, tasks, agent] = await Promise.all([
    get(base + '/ai-computer/always-on', 'computer settings', x => typeof x?.enabled === 'boolean'),
    get(base + '/work/tasks?state=blocked', 'blocked tasks', x => Array.isArray(x) && x.every(t => t?.state === 'blocked')),
    b.agent_id ? get('/agent/' + encodeURIComponent(b.agent_id) + '/always-on?days=1', 'agent check-ins', x => typeof x?.on === 'boolean') : null,
  ]);
  return {
    business: plain(b.name || b.slug || selector.key),
    dashboardUrl: businessDashboardUrl(b.id),
    computer: plain(b.computer_status) || 'unknown',
    keptAwake: machine?.enabled ?? null,
    hourlyCredits: machine?.credits_per_hour ?? null,
    hasAgent: Boolean(b.agent_id),
    agent: agent && {
      on: agent.on, minutes: agent.every_minutes ?? null, last: agent.last_check_in || null,
      next: agent.next_check_in || null, pausedByCap: agent.today?.paused_by_cap === true,
      credits: agent.today?.credits ?? null, cap: agent.today?.cap_credits ?? null,
      acted: agent.bill?.acted ?? null, failed: agent.bill?.failed ?? null,
    },
    blocked: tasks && blockedSummary(tasks),
  };
}

function render({ local, cloud, errors }, now) {
  const count = local.members.length;
  const summary = count ? count + ' local teammate' + (count === 1 ? '' : 's') + ' enabled' : 'no local teammates on';
  const lines = [local.project + ' · ' + (local.unavailable ? 'local status unavailable' : summary)];
  for (const row of local.members.slice(0, 8)) {
    const state = row.status.replace(/_/g, ' ');
    const detail = {
      previous_task_unfinished: 'unfinished edits from the previous task',
      'worktree_isolation_failed:worktree_not_owned': 'the project copy belongs to another run',
    }[row.detail];
    lines.push([row.member, state, typeof detail === 'string' ? detail : row.detail.replace(/_/g, ' '), relativeTime(row.startedAt || row.lastCheck, now), row.overdue && state !== 'overdue' && 'overdue'].filter(Boolean).join(' · '));
  }
  if (local.members.length > 8) lines.push('see all with --json');
  if (cloud) {
    const { agent, blocked, keptAwake, hourlyCredits } = cloud;
    lines.push('', cloud.business + ' · cloud');
    lines.push('computer ' + cloud.computer + (keptAwake == null ? '' : keptAwake
      ? ' · kept awake' + (hourlyCredits == null ? '' : ' · ' + hourlyCredits + ' credits per hour') : ' · can sleep'));
    if (!agent) lines.push(cloud.hasAgent ? 'agent check-ins unavailable' : 'no agent linked');
    else {
      const parts = ['agent check-ins ' + (agent.on ? 'on' : 'off')];
      if (agent.on && agent.minutes) parts.push('every ' + agent.minutes + ' min');
      if (agent.pausedByCap) parts.push('paused at daily limit');
      if (agent.last) parts.push('last ' + relativeTime(agent.last, now));
      if (agent.on && time(agent.next) && !agent.pausedByCap) parts.push((time(agent.next) < now ? 'due ' : 'next ') + relativeTime(agent.next, now));
      lines.push(parts.join(' · '));
      if (agent.credits != null && (agent.on || agent.credits || agent.acted || agent.failed)) lines.push('agent today (UTC) · ' + agent.credits + (agent.cap == null ? '' : ' of ' + agent.cap)
        + ' credits used' + (agent.acted == null ? '' : ' · ' + agent.acted + ' check-ins did work') + (agent.failed ? ' · ' + agent.failed + ' failed' : ''));
    }
    if (blocked) lines.push(blocked.count + ' blocked' + (blocked.count ? ' · ' + blocked.approvals + ' flagged for approval' : ''));
    if (blocked?.approvals) {
      for (const title of blocked.approvalTitles) lines.push('  · ' + title);
      lines.push('review in project · ' + cloud.dashboardUrl);
    }
  }
  return [...lines, ...errors].join('\n');
}

async function teamStatus(args, deps) {
  const write = deps.write || process.stdout.write.bind(process.stdout);
  const { flags, pos, error } = parseArgs(args, {});
  if (flags.help) {
    write(usage + '\nreads this project. use --business with a slug, id or dashboard link for costs, timers and approvals. starts nothing.\n');
    return 0;
  }
  if (error || pos.length) {
    (deps.error || process.stderr.write.bind(process.stderr))((error ? error + '\n' : '') + usage + '\n');
    return 2;
  }
  const now = typeof deps.now === 'function' ? +deps.now() : +(deps.now ?? Date.now());
  const errors = [];
  const local = localStatus(deps.root || deps.repoRoot(deps.cwd || process.cwd()), now, errors);
  const cloud = flags.business ? await cloudStatus(flags.business.trim(), deps, errors) : null;
  const report = { local, cloud, errors };
  write((flags.json ? JSON.stringify(report, null, 2) : render(report, now)) + '\n');
  return errors.length ? 1 : 0;
}
module.exports = { teamStatus };
