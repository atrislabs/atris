'use strict';

// A person's yes or no from the Atris app, proven by the Atris server.
//
// A business computer runs every command with agent markers set, so the feed's
// "only a person decides" guard refuses the app's taps. Environment variables
// cannot prove a person: anything on the computer can set or clear them. The
// proof is a grant the Atris server mints only for a signed-in person (never an
// agent or member key), bound to one card and one action, good for two minutes
// and once. The server sends it with the command; this module trades it back to
// the same server, which burns it and says who it was for.
//
// The address is fixed here on purpose. ATRIS_API_URL and every other variable
// can be changed by an agent on the computer, so none of them may point the
// check at a server that says yes to anything. Tests pass deps.redeemGrant.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REDEEM_URL = 'https://api.atris.ai/api/element/decision-grants/redeem';
const REDEEM_TIMEOUT_MS = 10 * 1000;
// "<code>~<proof>", both url-safe base64 (backend services/element_decision_grant.py).
const GRANT_RE = /^[A-Za-z0-9_-]{20,128}~[A-Za-z0-9_-]{20,128}$/;
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ACTIONS = new Set(['approve', 'dismiss']);

const REFUSED = 'This approval could not be checked, so nothing changed. Try again from the Atris app.';
const UNREACHABLE = 'Could not reach Atris to check this approval, so nothing changed. Try again.';

// Only proofs this module made count: an object of the same shape built anywhere
// else in the process is not a person.
const proofs = new WeakSet();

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

async function postRedeem(body) {
  const response = await fetch(REDEEM_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS),
    redirect: 'error',
  });
  if (response.status >= 500) throw new Error(`redeem answered ${response.status}`);
  if (!response.ok) return { ok: false };
  return response.json().catch(() => ({ ok: false }));
}

// The checked person for this card and action, or a FeedError. The grant is
// used up by the server whether the rest of the decision goes through or not.
async function redeem(grant, { cardId, action, root = null, expectedBusinessId = null, deps = {} } = {}) {
  const raw = String(grant || '').trim();
  const card = String(cardId || '').trim();
  if (!GRANT_RE.test(raw) || !card || !ACTIONS.has(action)) throw feedError(403, REFUSED);
  const localBusinessId = expectedBusinessId || readWorkspaceBusinessId(root);
  let answer;
  try {
    answer = await (deps.redeemGrant || postRedeem)({ grant: raw, card_id: card, action });
  } catch {
    throw feedError(503, UNREACHABLE);
  }
  const userId = String(answer?.user_id || '');
  const grantBusinessId = typeof answer?.business_id === 'string' ? answer.business_id.trim() : '';
  if (!answer || answer.ok !== true || answer.card_id !== card || answer.action !== action || !USER_ID_RE.test(userId)) {
    throw feedError(403, REFUSED);
  }
  if (localBusinessId && grantBusinessId !== localBusinessId) {
    throw feedError(403, REFUSED);
  }
  const proof = Object.freeze({
    person: `user:${userId}`,
    user_id: userId,
    business_id: grantBusinessId || null,
    card_id: card,
    action,
    // Enough to match the server's log line, never the grant itself.
    grant_ref: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12),
  });
  proofs.add(proof);
  return proof;
}

function isProof(proof, { cardId, action }) {
  return Boolean(proof) && proofs.has(proof) && proof.card_id === cardId && proof.action === action;
}

module.exports = { REDEEM_URL, redeem, isProof };
