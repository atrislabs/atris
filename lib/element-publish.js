'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const feed = require('./feed-core');
const room = require('./feed-room');
const { stateFile, writeJsonAtomic } = require('./element-ops');
const { collectShippedBrief } = require('./shipped-brief');
const { acquireFileLock } = require('./file-lock');

function invalid(message) { throw new feed.FeedError(400, message); }

function parseJson(text) {
  try { return JSON.parse(text); } catch { invalid('use valid json for the result and its evidence.'); }
}

function commitEvidence(root, sha) {
  if (!/^[0-9a-f]{4,64}$/i.test(sha)) invalid('use a commit hash for the evidence.');
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 });
  let excerpt = '';
  let inRepo = false;
  try { git(['rev-parse', '--git-dir']); inRepo = true; } catch {}
  if (inRepo) {
    try { excerpt = git(['show', '--no-ext-diff', '--no-textconv', '--stat', '--format=%s%n%b', sha + '^{commit}', '--']).trim(); }
    catch { invalid('could not read that commit.'); }
  }
  return { type: 'commit', ref: sha, label: excerpt.split('\n')[0].slice(0, 160) || 'commit', excerpt };
}

function payloadFromFlags(root, text, flags, evidence = []) {
  let perspective;
  if (['input', 'take', 'angle'].some(name => flags[name] !== undefined)) {
    if (flags['from-shipped']) invalid('publish one take at a time, separate from a shipped sweep.');
    perspective = { input: flags.input, take: flags.take, angle: flags.angle };
  }
  for (const name of ['evidence', 'evidence-file']) {
    if (flags[name] === undefined) continue;
    let value = flags[name];
    if (name === 'evidence-file') {
      try { value = fs.readFileSync(path.resolve(root, value), 'utf8'); }
      catch { invalid('could not read the evidence file.'); }
    }
    const items = parseJson(value);
    if (!Array.isArray(items) || items.length > 5) invalid('use a list of up to five evidence items.');
    evidence.push(...items);
  }
  if (flags.commit !== undefined) evidence.push(commitEvidence(root, flags.commit));
  for (const type of ['run', 'test']) {
    if (flags[type] !== undefined) evidence.push({ type, ref: flags[type], label: type, excerpt: '' });
  }
  return room.prepareResult({ text, as: flags.as, result: {
    v: 1, project: flags.project, worker: flags.worker, finished_at: flags['finished-at'],
    perspective,
    key: flags.key, why: flags.why, decision_needed: flags.decision !== undefined ? { question: flags.decision } : null, evidence,
  } });
}

function result(root, text, flags, env = process.env) {
  let payload;
  if (flags['payload-b64'] !== undefined) {
    const encoded = flags['payload-b64'];
    const bytes = Buffer.from(encoded, 'base64');
    if (!encoded || bytes.toString('base64') !== encoded) invalid('use a base64 encoded result.');
    const decoded = parseJson(bytes.toString('utf8'));
    if (!decoded || !decoded.result) invalid('include a structured result.');
    // Only these data fields can cross the wire. Environment, files and flags stay local.
    payload = { text: decoded.text, as: decoded.as, by: decoded.by, result: decoded.result };
  } else {
    payload = payloadFromFlags(root, text, flags);
  }
  const { replayed, card } = room.addResult(root, { ...payload, env });
  return { ok: true, replayed, card_id: card.id, card: feed._internal.withViewer(card, feed.viewerOf(env)) };
}

async function runRemote(business, command, { root, env }) {
  const bin = path.join(__dirname, '..', 'bin', 'atris.js');
  const { stdout } = await promisify(execFile)(process.execPath,
    [bin, 'computer', 'run', '--business', business, command], { cwd: root, env, timeout: 120000 });
  // A sleeping computer prints its wake progress before the remote JSON.
  const start = stdout.lastIndexOf('\n{');
  return JSON.parse(stdout.slice(start + 1).trim());
}

function readCursor(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.values(data).every(Array.isArray)) return data;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
  }
  invalid('could not read the saved publishing cursor.');
}

async function publish(root, flags, { env = process.env, deps = {} } = {}) {
  const business = flags.to;
  if (typeof business !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(business)) invalid('choose a business with --to.');
  const project = flags.project ?? path.basename(root);
  const dry = flags['dry-run'] === true;
  const shipped = flags['from-shipped'] === true;
  const limit = Number(flags.limit ?? 20);
  const hours = Number(flags.hours ?? 24);
  if (!Number.isInteger(limit) || limit < 1 || !Number.isFinite(hours) || hours <= 0) invalid('use positive hours and a whole number for the limit.');
  const file = stateFile(root, 'publish-cursor.json');
  const lock = shipped && !dry ? acquireFileLock(stateFile(root, 'publish.lock')) : null;
  if (lock && !lock.ok) throw new feed.FeedError(409, 'another publish is in progress.');
  try {
    const cursor = shipped ? readCursor(file) : {};
    const sent = new Set(Object.hasOwn(cursor, business) ? cursor[business] : []);
    const jobs = [];
    const skipped = [];
    if (shipped) {
      const { landed } = collectShippedBrief(root, { env, hours, distinctRefs: true, forPublication: true });
      for (const item of landed.slice().reverse()) {
        const id = item.undo_ref || createHash('sha256').update(JSON.stringify([item.when, item.title])).digest('hex');
        const ref = item.source + ':' + id;
        if (sent.has(ref)) continue;
        const key = (flags.key || project) + ':' + ref;
        const options = { ...flags, project, key, 'finished-at': item.when };
        if (item.source === 'git') options.commit = item.undo_ref;
        const subject = item.title.replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, '').replace(/\s*\(#\d+\)$/, '').trim();
        // Keep technical commit subjects in the evidence when they cannot be spoken as a note.
        const readable = subject && subject.length <= 280 && feed._internal.isPlainWords(subject) && !/[.!?]\s+.+[.!?]\s+/.test(subject);
        const summary = flags.summary || (readable ? subject : 'a project change was recorded.');
        const evidence = item.source === 'task'
          ? [{ type: 'note', ref: item.undo_ref || item.when, label: item.title, excerpt: item.summary || item.title }] : [];
        let payload;
        try {
          payload = payloadFromFlags(root, summary, options, evidence);
        } catch (error) {
          skipped.push({ ref, reason: error?.message || 'skipped invalid item.' });
          if (!dry) {
            sent.add(ref);
            cursor[business] = [...sent];
            writeJsonAtomic(file, cursor);
          }
          continue;
        }
        jobs.push({ ref, payload });
        if (jobs.length === limit) break;
      }
    } else {
      jobs.push({ payload: payloadFromFlags(root, flags.summary, { ...flags, project }) });
    }
    // Preserve who published at the source, even when the remote login or roster differs.
    const by = room.recapAuthor(root, flags.as, env);
    for (const { payload } of jobs) payload.by = by;
    if (dry) return { ok: true, dry_run: true, payloads: jobs.map(job => job.payload), ...(skipped.length ? { skipped } : {}) };
    const results = [];
    for (const { ref, payload } of jobs) {
      const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
      const command = `atris element result --payload-b64 ${encoded} --json`;
      let ack;
      try { ack = await (deps.runRemote || runRemote)(business, command, { root, env }); } catch {}
      if (ack?.ok !== true || !ack.card_id) throw new feed.FeedError(502, 'the business computer did not confirm the result.');
      results.push({ card_id: ack.card_id, replayed: ack.replayed === true });
      if (shipped) {
        sent.add(ref);
        cursor[business] = [...sent];
        writeJsonAtomic(file, cursor);
      }
    }
    return { ok: true, published: results.length, results, ...(skipped.length ? { skipped } : {}) };
  } finally { lock?.release(); }
}

module.exports = { result, publish };
