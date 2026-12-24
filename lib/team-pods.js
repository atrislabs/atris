'use strict';

// Team pods: small named groups of members (a department or a sub team).
// Stored one file per pod at atris/pods/<slug>.json, never under atris/team/,
// so older CLIs that list atris/team/ never see a fake "pods" member.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const POD_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG = 64;
const ALLOWED_KEYS = ['version', 'slug', 'name', 'parent', 'lead', 'members', 'verifier', 'human', 'owns', 'can_do_alone', 'hands_off_to'];
const LIST_KEYS = ['owns', 'can_do_alone', 'hands_off_to'];

class PodError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function podsDir(root) {
  return path.join(root, 'atris', 'pods');
}

function assertSafePodsDir(root) {
  const atrisDir = path.join(root, 'atris');
  const dir = podsDir(root);
  for (const [candidate, label] of [[atrisDir, 'atris'], [dir, 'atris/pods']]) {
    let stat;
    try { stat = fs.lstatSync(candidate); } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new PodError('symlink', `refusing to follow symlinked directory ${label}`);
    }
    if (!stat.isDirectory()) {
      throw new PodError('not_directory', `${label} is not a directory`);
    }
  }
  return dir;
}

function isValidSlug(slug) {
  return typeof slug === 'string' && slug.length > 0 && slug.length <= MAX_SLUG && POD_SLUG_RE.test(slug);
}

function assertSlug(slug, what = 'pod') {
  if (!isValidSlug(slug)) {
    throw new PodError('invalid_slug', `${what} name "${slug}" is not allowed: use lowercase letters, numbers and single dashes, at most ${MAX_SLUG} characters`);
  }
}

function titleCase(slug) {
  return String(slug).split('-').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}

// Active members: folders in atris/team/ with a MEMBER.md, skipping _ folders.
function readRosterSlugs(root) {
  const dir = path.join(root, 'atris', 'team');
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
      .map((e) => e.name)
      .filter((name) => fs.existsSync(path.join(dir, name, 'MEMBER.md')))
      .sort();
  } catch {
    return [];
  }
}

function rosterOf(root, rosterSlugs) {
  return Array.isArray(rosterSlugs) ? rosterSlugs.slice() : readRosterSlugs(root);
}

function uniqueStrings(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new PodError('invalid_field', `${field} must be a list`);
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) throw new PodError('invalid_field', `${field} entries must be non-blank text`);
    const v = item.trim();
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

// Shape checks shared by read and write. Roster checks happen on write only.
function normalizePod(input, expectedSlug) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PodError('invalid_pod', 'pod must be an object');
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.includes(key)) throw new PodError('unknown_key', `unknown field "${key}"`);
  }
  if (input.version !== 1) throw new PodError('invalid_version', 'version must be 1');
  assertSlug(input.slug);
  if (expectedSlug !== undefined && input.slug !== expectedSlug) {
    throw new PodError('slug_mismatch', `file name "${expectedSlug}" does not match slug "${input.slug}"`);
  }
  if (typeof input.name !== 'string' || !input.name.trim()) throw new PodError('invalid_field', 'name must be non-blank text');
  const parent = input.parent === undefined ? null : input.parent;
  if (parent !== null) assertSlug(parent, 'parent');
  if (parent === input.slug) throw new PodError('parent_cycle', `pod "${input.slug}" cannot be its own parent`);
  assertSlug(input.lead, 'lead');
  const members = uniqueStrings(input.members, 'members');
  for (const m of members) assertSlug(m, 'member');
  if (!members.includes(input.lead)) members.unshift(input.lead);
  const verifier = input.verifier === undefined ? null : input.verifier;
  if (verifier !== null) {
    assertSlug(verifier, 'verifier');
    if (verifier === input.lead || members.includes(verifier)) {
      throw new PodError('verifier_conflict', `verifier "${verifier}" is also an author in this pod; the checker is never the author`);
    }
  }
  const human = input.human === undefined ? null : input.human;
  if (human !== null && (typeof human !== 'string' || !human.trim())) throw new PodError('invalid_field', 'human must be non-blank text or none');
  const pod = {
    version: 1,
    slug: input.slug,
    name: input.name.trim(),
    parent,
    lead: input.lead,
    members,
    verifier,
    human: human === null ? null : human.trim(),
  };
  for (const key of LIST_KEYS) pod[key] = uniqueStrings(input[key], key);
  for (const target of pod.hands_off_to) assertSlug(target, 'hands_off_to target');
  return pod;
}

function readPodFiles(root) {
  const dir = podsDir(root);
  const warnings = [];
  const pods = new Map();
  try {
    assertSafePodsDir(root);
  } catch (err) {
    if (err instanceof PodError) {
      warnings.push({ code: err.code, pod: null, message: err.message });
      return { pods, warnings };
    }
    throw err;
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { pods, warnings };
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const stem = entry.name.slice(0, -'.json'.length);
    const file = path.join(dir, entry.name);
    let stat;
    try { stat = fs.lstatSync(file); } catch { continue; }
    if (stat.isSymbolicLink()) {
      warnings.push({ code: 'symlink', pod: stem, message: `skipped ${entry.name}: links are not read` });
      continue;
    }
    if (!stat.isFile()) continue;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      warnings.push({ code: 'malformed_json', pod: stem, message: `skipped ${entry.name}: not valid JSON` });
      continue;
    }
    try {
      pods.set(stem, normalizePod(raw, stem));
    } catch (err) {
      warnings.push({ code: err.code || 'invalid_pod', pod: stem, message: `skipped ${entry.name}: ${err.message}` });
    }
  }
  return { pods, warnings };
}

// Detach parent links that point nowhere or loop back.
function repairParents(pods, warnings) {
  for (const pod of pods.values()) {
    if (pod.parent && !pods.has(pod.parent)) {
      warnings.push({ code: 'missing_parent', pod: pod.slug, message: `parent "${pod.parent}" does not exist; shown at the top` });
      pod.parent = null;
    }
  }
  for (const start of [...pods.keys()].sort()) {
    const seen = new Set([start]);
    let cur = pods.get(start);
    while (cur && cur.parent) {
      if (seen.has(cur.parent)) {
        warnings.push({ code: 'parent_cycle', pod: cur.slug, message: `parent link "${cur.slug}" -> "${cur.parent}" makes a loop; link ignored` });
        cur.parent = null;
        break;
      }
      seen.add(cur.parent);
      cur = pods.get(cur.parent);
    }
  }
}

function loadPods(root, rosterSlugs) {
  const roster = rosterOf(root, rosterSlugs);
  const rosterSet = new Set(roster);
  const { pods, warnings } = readPodFiles(root);
  repairParents(pods, warnings);
  const assigned = new Set();
  const list = [...pods.values()].sort((a, b) => a.slug.localeCompare(b.slug)).map((pod) => {
    const missingMembers = [];
    for (const m of pod.members) {
      assigned.add(m);
      if (!rosterSet.has(m)) {
        missingMembers.push(m);
        warnings.push({ code: 'missing_member', pod: pod.slug, member: m, message: `"${m}" in pod "${pod.slug}" is not an active member` });
      }
    }
    if (pod.verifier && !rosterSet.has(pod.verifier)) {
      warnings.push({ code: 'missing_member', pod: pod.slug, member: pod.verifier, message: `verifier "${pod.verifier}" in pod "${pod.slug}" is not an active member` });
    }
    for (const target of pod.hands_off_to) {
      if (!pods.has(target)) warnings.push({ code: 'missing_handoff', pod: pod.slug, message: `pod "${pod.slug}" hands off to "${target}", which does not exist` });
    }
    return { ...pod, missingMembers };
  });
  const unassigned = roster.filter((m) => !assigned.has(m)).sort();
  return { pods: list, unassigned, warnings };
}

function childrenOf(pods, slug) {
  return pods.filter((p) => p.parent === slug).map((p) => p.slug);
}

function showPod(root, slug, rosterSlugs) {
  assertSlug(slug);
  const state = loadPods(root, rosterSlugs);
  const pod = state.pods.find((p) => p.slug === slug);
  if (!pod) throw new PodError('not_found', `no pod named "${slug}"`);
  return { pod, children: childrenOf(state.pods, slug), warnings: state.warnings.filter((w) => w.pod === slug) };
}

function writeAtomic(root, pod) {
  const dir = assertSafePodsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  assertSafePodsDir(root);
  const target = path.join(dir, `${pod.slug}.json`);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new PodError('symlink', `refusing to write over link ${pod.slug}.json`);
  } catch (err) {
    if (err instanceof PodError) throw err;
  }
  const tmp = path.join(dir, `.tmp-${pod.slug}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(pod, null, 2)}\n`, { flag: 'wx' });
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function validateForWrite(root, input, rosterSlugs) {
  const pod = normalizePod(input);
  const roster = new Set(rosterOf(root, rosterSlugs));
  for (const m of pod.members) {
    if (!roster.has(m)) throw new PodError('unknown_member', `"${m}" is not an active member in atris/team/`);
  }
  if (pod.verifier && !roster.has(pod.verifier)) throw new PodError('unknown_member', `verifier "${pod.verifier}" is not an active member in atris/team/`);
  const { pods } = readPodFiles(root);
  pods.set(pod.slug, pod);
  if (pod.parent) {
    if (!pods.has(pod.parent)) throw new PodError('unknown_parent', `parent pod "${pod.parent}" does not exist`);
    const seen = new Set([pod.slug]);
    let cur = pods.get(pod.parent);
    while (cur) {
      if (seen.has(cur.slug)) throw new PodError('parent_cycle', `parent "${pod.parent}" would make a loop back to "${pod.slug}"`);
      seen.add(cur.slug);
      cur = cur.parent ? pods.get(cur.parent) : null;
    }
  }
  return pod;
}

function savePod(root, podInput, rosterSlugs) {
  const pod = validateForWrite(root, podInput, rosterSlugs);
  writeAtomic(root, pod);
  return { pod, warnings: loadPods(root, rosterSlugs).warnings.filter((w) => w.pod === pod.slug) };
}

function readOnePod(root, slug) {
  assertSlug(slug);
  const { pods } = readPodFiles(root);
  const pod = pods.get(slug);
  if (!pod) throw new PodError('not_found', `no pod named "${slug}"`);
  return pod;
}

function assignPodMember(root, podSlug, memberSlug, rosterSlugs) {
  assertSlug(memberSlug, 'member');
  const pod = readOnePod(root, podSlug);
  if (memberSlug === pod.verifier) {
    throw new PodError('verifier_conflict', `"${memberSlug}" is this pod's verifier; the checker is never the author`);
  }
  if (!pod.members.includes(memberSlug)) pod.members.push(memberSlug);
  return savePod(root, pod, rosterSlugs);
}

function unassignPodMember(root, podSlug, memberSlug, rosterSlugs) {
  const pod = readOnePod(root, podSlug);
  if (memberSlug === pod.lead) {
    throw new PodError('lead_required', `"${memberSlug}" leads "${podSlug}"; pick a new lead first`);
  }
  if (!pod.members.includes(memberSlug)) throw new PodError('not_member', `"${memberSlug}" is not in "${podSlug}"`);
  pod.members = pod.members.filter((m) => m !== memberSlug);
  // Unassigning may drop a member who left the roster, so check only who stays.
  const roster = rosterOf(root, rosterSlugs);
  return savePod(root, pod, [...new Set([...roster, ...pod.members, pod.verifier])]);
}

function removePod(root, podSlug, opts = {}) {
  const dir = assertSafePodsDir(root);
  readOnePod(root, podSlug);
  const { pods } = readPodFiles(root);
  const children = [...pods.values()].filter((p) => p.parent === podSlug);
  if (children.length && !opts.force) {
    throw new PodError('has_children', `"${podSlug}" still has sub pods: ${children.map((c) => c.slug).join(', ')}; move them or use --force`);
  }
  for (const child of children) writeAtomic(root, { ...child, parent: null });
  const target = path.join(dir, `${podSlug}.json`);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new PodError('symlink', `refusing to remove link ${podSlug}.json`);
  } catch (err) {
    if (err instanceof PodError) throw err;
  }
  fs.rmSync(target, { force: true });
  return { removed: podSlug, reparented: children.map((c) => c.slug) };
}

function buildOrgTree(root, rosterSlugs) {
  const state = loadPods(root, rosterSlugs);
  const bySlug = new Map(state.pods.map((p) => [p.slug, p]));
  const node = (pod) => ({
    slug: pod.slug,
    name: pod.name,
    lead: pod.lead,
    members: pod.members,
    verifier: pod.verifier,
    owns: pod.owns,
    children: state.pods.filter((p) => p.parent === pod.slug).map(node),
  });
  const tree = state.pods.filter((p) => !p.parent || !bySlug.has(p.parent)).map(node);
  return { pods: state.pods, tree, unassigned: state.unassigned, warnings: state.warnings };
}

function renderOrg(org) {
  const lines = [];
  if (!org.pods.length) {
    lines.push('no pods yet. make one with: atris team pod set <name> --lead <member>');
  } else {
    const walk = (n, depth) => {
      const pad = '  '.repeat(depth);
      const bits = [`lead ${n.lead}`, `${n.members.length} member${n.members.length === 1 ? '' : 's'}`];
      bits.push(n.verifier ? `checked by ${n.verifier}` : 'no checker');
      if (n.owns.length) bits.push(`owns ${n.owns.join(', ')}`);
      lines.push(`${pad}${n.name} (${n.slug}): ${bits.join(', ')}`);
      for (const c of n.children) walk(c, depth + 1);
    };
    for (const n of org.tree) walk(n, 0);
  }
  lines.push('', `Unassigned: ${org.unassigned.length ? org.unassigned.join(', ') : 'none'}`);
  if (org.warnings.length) {
    lines.push('', 'Warnings:');
    for (const w of org.warnings) lines.push(`  ${w.message}`);
  }
  return lines.join('\n');
}

module.exports = {
  PodError,
  loadPods,
  showPod,
  savePod,
  assignPodMember,
  unassignPodMember,
  removePod,
  buildOrgTree,
  renderOrg,
  titleCase,
  assertSafePodsDir,
  isValidSlug,
  readOnePod,
};
