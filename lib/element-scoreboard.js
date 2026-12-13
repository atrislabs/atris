'use strict';

// Read-only replay. Each outcome has one owner and one cumulative ceiling.
// Supply history through the requested day to carry credit across midnight.
const fs = require('node:fs');
const points = new Map(Object.entries({
  reviewed: 0, accepted: 5, approved: 10, declined: 10,
  completed: 25, shipped: 50, activated: 50, paid: 100,
}));
const text = x => typeof x === 'string' ? x.trim() : '';

function normalize(row) {
  if (!row || typeof row !== 'object') return null;
  const id = text(row.outcome_id) || text(row.task_key) || text(row.card_id);
  const at = text(row.at) || text(row.created_at);
  if (!id || !/(Z|[+-]\d\d:\d\d)$/i.test(at) || !Number.isFinite(Date.parse(at))) return null;
  const owner = (text(row.owner) || text(row.member_name)).replace(/ \(via [^)]+\)$/, '');
  let stage = text(row.stage);
  let proof = text(row.proof);
  if (row.receipt) {
    const r = row.receipt;
    if (r.card_id !== row.card_id || !r.complete || r.state !== 'accepted' ||
        !r.steps?.checked || !r.steps?.result || !text(r.proof) || r.owner !== owner) return null;
    stage = 'completed';
    proof = text(r.proof);
  } else if (row.post_id && row.task_key) {
    // Claim rows can inherit a later block. Only the report explains it.
    if (row.kind === 'claim') stage = 'started';
    else if (row.status === 'blocked') stage = 'blocked';
    else return null;
  } else if (!points.has(stage)) return null;
  if (points.get(stage) > 0 && (!owner || !proof || (!row.receipt && row.verified !== true))) return null;
  return { id, at: Date.parse(at), owner, stage, proof,
    next: text(row.next_action) || text(row.content) || 'request a recovery step' };
}

function scoreboard(rows, day, zone = 'UTC') {
  if (!Array.isArray(rows)) throw new Error('expected a json array of receipts');
  const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short' });
  const date = ms => fmt.format(ms);
  day = day || date(Date.now());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day) throw new Error('expected a calendar day YYYY-MM-DD');
  const events = rows.map(normalize).filter(Boolean).sort((a, b) => a.at - b.at);
  const counts = Object.fromEntries([...points.keys(), 'started'].map(k => [k, 0]));
  const seen = new Set(), high = new Map(), members = new Map(), blocked = new Map();
  const credits = [];
  let xp = 0;
  for (const event of events) {
    const { id, owner, stage, proof, next } = event;
    const when = date(event.at);
    if (when > day) continue;
    if (stage === 'blocked') {
      blocked.set(id, { id, owner: owner || 'unassigned', next });
      continue;
    }
    const key = JSON.stringify([id, stage]);
    if (seen.has(key)) continue;
    seen.add(key);
    const score = points.get(stage) || 0;
    if (score >= 25) blocked.delete(id);
    const delta = Math.max(0, score - (high.get(id) || 0));
    if (delta) high.set(id, score);
    if (when !== day) continue;
    counts[stage]++;
    if (!delta) continue;
    xp += delta;
    members.set(owner, (members.get(owner) || 0) + delta);
    credits.push({ id, owner, stage, xp: delta, proof });
  }
  return { day, zone, counts, xp, members: Object.fromEntries(members), credits,
    blockers: [...blocked.values()], ignored: rows.length - events.length };
}

function replay(file, day, zone) {
  if (!file) throw new Error('provide --file with a json array of receipts');
  return scoreboard(JSON.parse(fs.readFileSync(file, 'utf8')), day, zone);
}
module.exports = { replay, scoreboard };
if (require.main === module) console.log(JSON.stringify(replay(...process.argv.slice(2)), null, 2));
