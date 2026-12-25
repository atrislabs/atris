'use strict';

// What a person does in the Atris app, proven by the Atris server.
//
// A business computer runs every command with agent markers set, so the feed's
// "only a person" guards refuse the app's taps. Environment variables cannot
// prove a person: anything on the computer can set or clear them. The proof is
// a grant the Atris server mints only for a signed-in person (never an agent or
// member key), good for two minutes and once. The server sends it with the
// command; this module trades it back to the same server, which burns it and
// says who it was for. A grant is bound to one of two things:
// - one card and one action, for a yes or no on a card (redeem)
// - the exact words of one command, for everything else a person does (actAs)
//
// The address is fixed here on purpose, and so is the way there (postRedeem). An
// agent on the computer can set ATRIS_API_URL, a proxy, extra certificates or the
// switch that stops checking them, so none of them may lead the check to a server
// that says yes to anything. That is all it protects against. Code that already
// runs on this computer as the same user can change this file, load itself into
// this process or write the feed's own files, and needs no grant for any of it. So
// "via person_grant" in a saved record says how it was made and is never proof to
// rely on later: the server's own log is. Tests pass deps.redeemGrant.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REDEEM_URL = 'https://api.atris.ai/api/element/decision-grants/redeem';
const REDEEM_TIMEOUT_MS = 10 * 1000;
// The answer is a few ids and a digest, well under a thousand characters.
const REDEEM_ANSWER_MAX = 16 * 1024;
// "<code>~<proof>", both url-safe base64 (backend services/element_decision_grant.py).
const GRANT_RE = /^[A-Za-z0-9_-]{20,128}~[A-Za-z0-9_-]{20,128}$/;
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ACTIONS = new Set(['approve', 'dismiss']);

const REFUSED = 'This approval could not be checked, so nothing changed. Try again from the Atris app.';
const UNREACHABLE = 'Could not reach Atris to check this approval, so nothing changed. Try again.';
const OWN_COMPUTER = 'This folder is set up for a business, so an approval from the Element of your own computer does not work here. '
  + 'Nothing changed. Open that business in the Atris app and do it there.';

// Only proofs this module made count: an object of the same shape built anywhere
// else in the process is not a person.
const proofs = new WeakSet();
// The environment object each checked command was handed, and its proof.
const speaking = new WeakMap();

function feedError(status, message) {
  const { FeedError } = require('./feed-core');
  return new FeedError(status, message, { code: 'person_grant' });
}

function readWorkspaceBusinessId(root) {
  if (!root) return null;
  try {
    const file = path.join(root, '.atris', 'business.json');
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const id = typeof raw?.business_id === 'string' ? raw.business_id.trim()
      : typeof raw?.id === 'string' ? raw.id.trim() : '';
    return id || null;
  } catch {
    return null;
  }
}

// One question to the one address. Its own connection, so no proxy from the environment; the certificates that come with
// Node and no others, always checked; no redirect followed; ten seconds for all of it and a small answer.
function postRedeem(body) {
  const https = require('https');
  return new Promise((resolve, reject) => {
    const request = https.request(REDEEM_URL, {
      method: 'POST',
      agent: new https.Agent({ ca: require('tls').rootCertificates, rejectUnauthorized: true }),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS),
    }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('error', reject).on('data', (piece) => {
        text += piece;
        if (text.length > REDEEM_ANSWER_MAX) request.destroy(new Error('redeem answered too much'));
      }).on('end', () => {
        if (response.statusCode >= 500) reject(new Error(`redeem answered ${response.statusCode}`));
        let answer = { ok: false };
        try { if (response.statusCode === 200) answer = JSON.parse(text); } catch {}
        resolve(answer); // nothing after a reject
      });
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

// Trades a grant for the person it was minted for, or throws a FeedError.
// Everything asked about has to come back the same. The grant is used up by the
// server whether the rest of the command goes through or not.
async function trade(grant, wanted, { root = null, expectedBusinessId = null, deps = {} } = {}) {
  const raw = String(grant || '').trim();
  if (!GRANT_RE.test(raw)) throw feedError(403, REFUSED);
  const localBusinessId = expectedBusinessId || readWorkspaceBusinessId(root);
  let answer;
  try {
    answer = await (deps.redeemGrant || postRedeem)({ grant: raw, ...wanted });
  } catch {
    throw feedError(503, UNREACHABLE);
  }
  const userId = String(answer?.user_id || '');
  const grantBusinessId = typeof answer?.business_id === 'string' ? answer.business_id.trim() : '';
  if (!answer || answer.ok !== true || !USER_ID_RE.test(userId) || Object.keys(wanted).some((key) => answer[key] !== wanted[key])) {
    throw feedError(403, REFUSED);
  }
  if (localBusinessId && grantBusinessId !== localBusinessId) {
    throw feedError(403, grantBusinessId ? REFUSED : OWN_COMPUTER);
  }
  return Object.freeze({
    person: `user:${userId}`,
    user_id: userId,
    business_id: grantBusinessId || null,
    // What people call them, once the server says it: one short line of characters that can be seen.
    name: typeof answer.name === 'string' ? [...answer.name.replace(/[\s\p{C}]+/gu, ' ').trim()].slice(0, 80).join('') : '',
    ...wanted,
    // Enough to match the server's log line, never the grant itself.
    grant_ref: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12),
  });
}

// The checked person for this card and action, or a FeedError.
async function redeem(grant, { cardId, action, ...options } = {}) {
  const card = String(cardId || '').trim();
  if (!card || !ACTIONS.has(action)) throw feedError(403, REFUSED);
  const proof = await trade(grant, { card_id: card, action }, options);
  proofs.add(proof);
  return proof;
}

function isProof(proof, { cardId, action }) {
  return Boolean(proof) && proofs.has(proof) && proof.card_id === cardId && proof.action === action;
}

// The environment for the one command these words are, with the checked person
// behind it, or a FeedError. The proof hangs on this new object and nowhere
// else: process.env, a copy of the object, a child process and the work a
// teammate does here are all still the agent they were (checkedPerson). The
// words are joined by a NUL byte, which no command line can carry, so moving a
// space or a flag makes other words.
async function actAs(grant, words, { env = process.env, ...options } = {}) {
  const digest = crypto.createHash('sha256').update(words.join('\0'), 'utf8').digest('hex');
  const proof = await trade(grant, { card_id: '', action: 'act', digest }, options);
  const own = { ...env };
  speaking.set(own, proof);
  return own;
}

function checkedPerson(env) {
  return speaking.get(env) || null;
}

module.exports = { redeem, isProof, actAs, checkedPerson };
