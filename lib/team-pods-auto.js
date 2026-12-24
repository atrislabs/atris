'use strict';

// Auto pod management: read-only health check plus a careful tidy.
// Safe auto-tidy only drops dead references (archived non-lead members and
// hand-offs to pods that no longer exist). Leads, verifiers, new members and
// pod deletion always wait for a person to approve one proposal by id.

const fs = require('fs');
const path = require('path');
const pods = require('./team-pods');

const PRIORITY = { high: 0, medium: 1, low: 2 };
const HELPERS = new Set(['atris', 'claude', 'codex', 'home']);
const MAX_POD_SIZE = 8;
const MAX_FEATURE_PROPOSALS = 5;
const MAX_READ = 4096;
const CHECKER_WORDS = ['review', 'reviewer', 'verifier', 'verify', 'check', 'checker', 'qa', 'security', 'validator', 'audit', 'judge'];
const STOP = new Set(['the', 'and', 'for', 'with', 'atris', 'features', 'dev', 'team', 'member', 'builder', 'role', 'name', 'pod']);

function isRealDir(p) {
  try { const s = fs.lstatSync(p); return !s.isSymbolicLink() && s.isDirectory(); } catch { return false; }
}

function readHead(file) {
  let fd;
  try {
    const s = fs.lstatSync(file);
    if (s.isSymbolicLink() || !s.isFile()) return null;
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(MAX_READ);
    const n = fs.readSync(fd, buf, 0, MAX_READ, 0);
    return buf.slice(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function words(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !STOP.has(w));
}

// Active teammates from atris/team/*/MEMBER.md, never following links.
// Fail closed if atris/team is missing or unreadable so tidy never mass-prunes.
function scanTeam(root) {
  const atrisDir = path.join(root, 'atris');
  const teamDir = path.join(atrisDir, 'team');
  if (!isRealDir(atrisDir) || !isRealDir(teamDir)) {
    throw new pods.PodError('unreadable_team', 'atris/team is missing or not a directory; refusing to judge active members');
  }
  let entries;
  try { entries = fs.readdirSync(teamDir); } catch {
    throw new pods.PodError('unreadable_team', 'atris/team could not be read; refusing to judge active members');
  }
  const out = [];
  for (const name of entries.sort()) {
    if (name.startsWith('_') || name.startsWith('.') || !pods.isValidSlug(name)) continue;
    const dir = path.join(teamDir, name);
    if (!isRealDir(dir)) continue;
    const text = readHead(path.join(dir, 'MEMBER.md'));
    if (text === null) continue;
    const front = (text.match(/^---\n([\s\S]*?)\n---/) || [])[1] || '';
    const meta = front.split('\n').filter((l) => /^(role|description|title|owns)\s*:/i.test(l)).join(' ');
    out.push({ slug: name, keywords: new Set([...words(name), ...words(meta)]) });
  }
  return out;
}

function scanFeatures(root) {
  const dir = path.join(root, 'atris', 'features');
  if (!isRealDir(path.join(root, 'atris')) || !isRealDir(dir)) return [];
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return []; }
  return entries.sort().filter((n) => !n.startsWith('_') && !n.startsWith('.') && isRealDir(path.join(dir, n)));
}

function podKeywords(pod) {
  return new Set([...words(pod.slug), ...words(pod.name), ...pod.owns.flatMap(words), ...pod.can_do_alone.flatMap(words)]);
}

function overlap(a, b) {
  let n = 0;
  for (const w of a) if (b.has(w)) n += 1;
  return n;
}

function bestPod(keywords, podList) {
  let best = null;
  for (const pod of podList) {
    const score = overlap(keywords, podKeywords(pod));
    if (score > 0 && (!best || score > best.score)) best = { pod, score };
  }
  return best;
}

function pickChecker(pod, team) {
  const candidates = team.filter((m) => !pod.members.includes(m.slug) && m.slug !== pod.lead && !HELPERS.has(m.slug));
  if (!candidates.length) return null;
  const scored = candidates.map((m) => ({ m, s: CHECKER_WORDS.filter((w) => m.keywords.has(w)).length }));
  scored.sort((a, b) => b.s - a.s || a.m.slug.localeCompare(b.m.slug));
  return scored[0].m.slug;
}

function assertSafeTree(root) {
  pods.assertSafePodsDir(root);
  const teamDir = path.join(root, 'atris', 'team');
  try {
    if (fs.lstatSync(teamDir).isSymbolicLink()) throw new pods.PodError('symlink', 'refusing to follow symlinked directory atris/team');
  } catch (err) {
    if (err instanceof pods.PodError) throw err;
  }
}

function analyzePodsHealth(root) {
  assertSafeTree(root);
  const team = scanTeam(root);
  const active = new Set(team.map((m) => m.slug));
  const state = pods.loadPods(root, [...active]);
  if (state.pods.length === 0) return { ok: true, safeTidyCount: 0, proposals: [] };
  const podSlugs = new Set(state.pods.map((p) => p.slug));
  const proposals = [];
  const add = (p) => proposals.push(p);

  for (const pod of state.pods) {
    const leadActive = active.has(pod.lead);
    for (const m of pod.members) {
      if (m === pod.lead || active.has(m)) continue;
      add({ id: `prune_missing_member:${pod.slug}:${m}`, kind: 'prune_missing_member', priority: 'high', safeAuto: true, pod: pod.slug, member: m,
        summary: `remove ${m} from ${pod.slug}; they are no longer on the team` });
    }
    for (const t of pod.hands_off_to) {
      if (podSlugs.has(t)) continue;
      add({ id: `prune_missing_handoff:${pod.slug}:${t}`, kind: 'prune_missing_handoff', priority: 'medium', safeAuto: true, pod: pod.slug, target: t,
        summary: `stop ${pod.slug} handing off to ${t}; that pod does not exist` });
    }
    if (!leadActive) {
      const next = pod.members.find((m) => m !== pod.lead && active.has(m));
      add({ id: `replace_missing_lead:${pod.slug}:${pod.lead}`, kind: 'replace_missing_lead', priority: 'high', safeAuto: false, pod: pod.slug, member: pod.lead, target: next || null,
        summary: next ? `${pod.lead} left; make ${next} the lead of ${pod.slug}` : `${pod.lead} left and ${pod.slug} has nobody active to lead it` });
    }
    const badVerifier = !pod.verifier || !active.has(pod.verifier) || pod.members.includes(pod.verifier);
    if (badVerifier) {
      const pick = pickChecker(pod, team);
      add({ id: `fix_verifier:${pod.slug}`, kind: 'fix_verifier', priority: 'high', safeAuto: false, pod: pod.slug, member: pod.verifier, target: pick,
        summary: pick ? `${pod.slug} needs an independent checker; suggest ${pick}` : `${pod.slug} needs an independent checker and nobody outside the pod is free` });
    }
    const activeCount = pod.members.filter((m) => active.has(m)).length;
    if (activeCount > MAX_POD_SIZE) {
      add({ id: `split_oversized_pod:${pod.slug}`, kind: 'split_oversized_pod', priority: 'medium', safeAuto: false, pod: pod.slug, target: `${pod.slug}-2`.slice(0, 64),
        summary: `${pod.slug} has ${activeCount} members; split part of it into a sub pod` });
    }
  }

  for (const slug of state.unassigned) {
    if (HELPERS.has(slug)) continue;
    const m = team.find((t) => t.slug === slug);
    // a pod's checker can never join it, so do not suggest that pod
    const best = m && bestPod(m.keywords, state.pods.filter((p) => p.verifier !== slug));
    if (!best) continue;
    add({ id: `assign_unassigned:${best.pod.slug}:${slug}`, kind: 'assign_unassigned', priority: 'medium', safeAuto: false, pod: best.pod.slug, member: slug,
      summary: `${slug} is in no pod; ${best.pod.slug} looks like the closest fit` });
  }

  const owned = new Set(state.pods.flatMap((p) => p.owns.flatMap((o) => [o.replace(/\/+$/, ''), path.basename(o.replace(/\/+$/, ''))])));
  let featureCount = 0;
  for (const dir of scanFeatures(root)) {
    if (featureCount >= MAX_FEATURE_PROPOSALS) break;
    const rel = `atris/features/${dir}`;
    if (owned.has(rel) || owned.has(dir)) continue;
    const best = bestPod(new Set(words(dir)), state.pods);
    if (!best) continue;
    featureCount += 1;
    add({ id: `cover_unowned_feature:${best.pod.slug}:${dir}`, kind: 'cover_unowned_feature', priority: 'low', safeAuto: false, pod: best.pod.slug, target: rel,
      summary: `nobody owns ${rel}; ${best.pod.slug} looks like the closest fit` });
  }

  proposals.sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority] || a.id.localeCompare(b.id));
  return { ok: true, safeTidyCount: proposals.filter((p) => p.safeAuto).length, proposals };
}

function applyOne(root, proposal) {
  const active = scanTeam(root).map((m) => m.slug);
  const pod = { ...pods.readOnePod(root, proposal.pod) };
  pod.members = pod.members.slice();
  switch (proposal.kind) {
    case 'prune_missing_member':
      if (proposal.member === pod.lead) throw new pods.PodError('lead_required', `"${proposal.member}" leads ${pod.slug}; auto-tidy never removes a lead`);
      pod.members = pod.members.filter((m) => m !== proposal.member);
      break;
    case 'prune_missing_handoff':
      pod.hands_off_to = pod.hands_off_to.filter((t) => t !== proposal.target);
      break;
    case 'replace_missing_lead':
      if (!proposal.target) throw new pods.PodError('no_candidate', `${pod.slug} has no active member to promote`);
      pod.members = pod.members.filter((m) => m !== proposal.member);
      pod.lead = proposal.target;
      break;
    case 'fix_verifier':
      if (!proposal.target) throw new pods.PodError('no_candidate', `no independent checker is free for ${pod.slug}`);
      pod.verifier = proposal.target;
      break;
    case 'assign_unassigned':
      if (!pod.members.includes(proposal.member)) pod.members.push(proposal.member);
      break;
    case 'cover_unowned_feature':
      if (!pod.owns.includes(proposal.target)) pod.owns = [...pod.owns, proposal.target];
      break;
    case 'split_oversized_pod':
      throw new pods.PodError('needs_person', `splitting ${pod.slug} needs a person to choose who moves; use atris team pod set`);
    default:
      throw new pods.PodError('unknown_proposal', `unknown proposal kind ${proposal.kind}`);
  }
  // Members already in the pod, its checker too, may have left; only new picks must be active.
  pods.savePod(root, pod, [...new Set([...active, ...[...pod.members, pod.verifier].filter((m) => m !== proposal.target)])]);
  return { id: proposal.id, kind: proposal.kind, pod: proposal.pod };
}

function tidyPods(root, { apply = false, proposalId = null } = {}) {
  assertSafeTree(root);
  const hasProposal = proposalId !== null && proposalId !== undefined;
  if (hasProposal && !String(proposalId).trim()) {
    throw new pods.PodError('usage', 'proposal id cannot be empty');
  }
  const before = analyzePodsHealth(root);
  if (!apply) return { ok: true, dryRun: true, applied: [], safeTidyCount: before.safeTidyCount, proposals: before.proposals };
  const applied = [];
  if (hasProposal) {
    const proposal = before.proposals.find((p) => p.id === proposalId);
    if (!proposal) throw new pods.PodError('stale_proposal', `no current proposal "${proposalId}"; run atris team pod check again`);
    if (proposal.kind === 'split_oversized_pod') {
      throw new pods.PodError('needs_person', `splitting ${proposal.pod} needs a person to choose who moves; use atris team pod set`);
    }
    pods.assertSafePodsDir(root);
    applied.push(applyOne(root, proposal));
  } else {
    for (const proposal of before.proposals.filter((p) => p.safeAuto)) {
      pods.assertSafePodsDir(root);
      applied.push(applyOne(root, proposal));
    }
  }
  const after = analyzePodsHealth(root);
  return { ok: true, dryRun: false, applied, safeTidyCount: after.safeTidyCount, proposals: after.proposals };
}

function renderHealth(report, heading) {
  const lines = [heading];
  if (!report.proposals.length) {
    lines.push('all pods look healthy.');
    return lines.join('\n');
  }
  if (report.applied && report.applied.length) {
    lines.push(`applied ${report.applied.length}:`);
    for (const a of report.applied) lines.push(`  ${a.id}`);
  }
  const safe = report.proposals.filter((p) => p.safeAuto);
  const ask = report.proposals.filter((p) => !p.safeAuto);
  lines.push(`safe to tidy now: ${safe.length}${safe.length ? ' (atris team pod tidy --apply)' : ''}`);
  for (const p of safe) lines.push(`  ${p.summary}`);
  if (ask.length) {
    lines.push(`needs your yes: ${ask.length} (atris team pod tidy --apply --proposal <id>)`);
    for (const p of ask) lines.push(`  [${p.priority}] ${p.summary}\n    id: ${p.id}`);
  }
  return lines.join('\n');
}

module.exports = { analyzePodsHealth, tidyPods, renderHealth, scanTeam, MAX_POD_SIZE };
