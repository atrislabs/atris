/**
 * Feedback command for Atris CLI
 *
 * Usage:
 *   atris feedback "message here"              Submit feedback
 *   atris feedback submit "message here"       Submit feedback
 *   atris feedback                              List feedback
 *   atris feedback list                         List feedback
 *   atris feedback triage <id> [--dispatch]     Build or dispatch a reproduction brief
 *   atris feedback resolve <id> "<resolution>"  Mark resolved (admin)
 *   atris feedback close <id>                   Close as wontfix (admin)
 *   atris feedback delete <id>                  Delete feedback (admin)
 *
 * IDs may be the first 8 chars of the UUID. the CLI resolves the prefix
 * against the live list before making the write request.
 */

const fs = require('fs');
const path = require('path');
const { stateHome } = require('../lib/state-home');
const { loadCredentials } = require('../utils/auth');
const { apiRequestJson } = require('../utils/api');
const {
  planFeedbackTriage,
  renderFeedbackTriageBrief,
  dispatchFeedbackTriage,
  recordFeedbackTriageVerdict,
} = require('../lib/feedback-triage');

const KNOWN_FEEDBACK_COMMANDS = new Set([
  'list',
  'submit',
  'triage',
  'resolve',
  'close',
  'delete',
  'help',
  '--help',
  '-h',
]);

function getAuth() {
  const creds = loadCredentials();
  if (!creds || !creds.token) {
    console.error('Not logged in. Run: atris login');
    process.exit(1);
  }
  return { token: creds.token, email: creds.email || 'unknown' };
}

function rejectMissingFeedbackMessage() {
  console.error('Error: feedback message is required.');
  printHelp(console.error);
  process.exit(1);
}

async function submitFeedback(message, opts = {}) {
  if (!message || !String(message).trim()) {
    rejectMissingFeedbackMessage();
  }

  const { token } = getAuth();
  // Only attach business_id when the user explicitly asked for it via --business.
  // Auto-scoping to "first business in businesses.json" silently hid feedback
  // from every other workspace the user belongs to.
  const businessId = opts.businessId || null;

  const body = {
    message,
    source: 'cli',
  };
  if (businessId) {
    body.business_id = businessId;
  }

  const result = await apiRequestJson('/feedback', {
    method: 'POST',
    token,
    body,
  });

  if (!result.ok || !result.data?.feedback_id) {
    const parts = [];
    if (result.error) parts.push(result.error);
    if (result.data && typeof result.data === 'object') {
      const serverMsg = result.data.detail || result.data.error || result.data.message;
      if (serverMsg && serverMsg !== result.error) parts.push(String(serverMsg));
    }
    if (result.text && !result.data) parts.push(result.text.trim());
    if (!parts.length) parts.push('Failed to submit feedback (no feedback_id returned)');
    console.error(`Error: ${parts.join(', ')}`);
    process.exit(1);
  }

  console.log(`Feedback submitted. ID: ${result.data.feedback_id}`);
}

async function fetchFeedbackItems({ token, businessId, limit = 100, status = null } = {}) {
  let url = `/feedback?limit=${limit}`;
  if (businessId) url += `&business_id=${businessId}`;
  if (status) url += `&status=${encodeURIComponent(status)}`;

  const result = await apiRequestJson(url, { method: 'GET', token });
  if (!result.ok) {
    console.error(`Error: ${result.error || 'Failed to fetch feedback'}`);
    process.exit(1);
  }
  return result.data?.feedback || [];
}

async function listFeedback() {
  const { token } = getAuth();
  // Do NOT auto-scope by business: admins expect to see the full queue.
  // The API already scopes non-admins to their own businesses server-side.
  const items = await fetchFeedbackItems({ token, limit: 20 });

  if (items.length === 0) {
    console.log('No feedback found.');
    return;
  }

  console.log(`Feedback Queue (${items.length} item${items.length !== 1 ? 's' : ''})\n`);

  items.forEach((item, idx) => {
    const status = (item.status || 'open').toUpperCase();
    const shortId = (item.id || '').substring(0, 8);
    const msg = item.message || '';
    const preview = msg.length > 120 ? msg.substring(0, 120) + '...' : msg;
    const date = item.created_at
      ? new Date(item.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : '';
    const fromEmail = item.context?.user_email || item.user_id || '';

    console.log(`${idx + 1}. [${status}] id:${shortId}${date ? '  ' + date : ''}`);
    console.log(`   "${preview}"`);
    if (fromEmail) console.log(`   from: ${fromEmail}`);
    if (item.resolution) console.log(`   resolution: ${item.resolution}`);
    console.log('');
  });
}

/**
 * Resolve a short ID prefix (or full UUID) to the full UUID by scanning
 * the list endpoint. Returns null if no unique match found.
 */
async function resolveIdPrefix(prefix, { token, businessId }) {
  if (!prefix) return { error: 'ID required' };
  // If it looks like a full UUID, trust it
  if (prefix.length >= 32) return { id: prefix };

  const items = await fetchFeedbackItems({ token, businessId, limit: 200 });
  const matches = items.filter(it => (it.id || '').startsWith(prefix));

  if (matches.length === 0) return { error: `No feedback matches id prefix "${prefix}"` };
  if (matches.length > 1) {
    return {
      error: `Ambiguous id "${prefix}", matches ${matches.length} items. Use a longer prefix.`,
    };
  }
  return { id: matches[0].id, item: matches[0] };
}

function findFeedbackItem(prefix, items) {
  const requested = String(prefix || '').trim();
  if (!requested) return { error: 'feedback id is required' };
  const matches = (items || []).filter((item) => String(item && item.id || '').startsWith(requested));
  if (matches.length === 0) return { error: `No feedback matches id prefix "${requested}"` };
  if (matches.length > 1) return { error: `Ambiguous id "${requested}"; matches ${matches.length} items. Use a longer prefix.` };
  return { item: matches[0] };
}

async function triageFeedback(idPrefix, options = {}) {
  const workspace = path.resolve(options.workspace || process.cwd());
  const token = options.token || getAuth().token;
  const fetchItems = options.fetchFeedbackItems || fetchFeedbackItems;
  const items = await fetchItems({ token, businessId: options.businessId, limit: 200 });
  const lookup = findFeedbackItem(idPrefix, items);
  if (lookup.error) throw new Error(lookup.error);

  const brief = planFeedbackTriage(lookup.item, workspace);
  const write = options.write || console.log;
  write(renderFeedbackTriageBrief(brief));
  if (!options.dispatch) return { brief, dispatch: null, verdict: null };

  const dispatchBrief = options.dispatchFeedbackTriage || dispatchFeedbackTriage;
  const dispatched = await dispatchBrief(brief, workspace, options.dispatchDeps || {});
  const recordVerdict = options.recordFeedbackTriageVerdict || recordFeedbackTriageVerdict;
  const recorded = recordVerdict(lookup.item, workspace, {
    verdict: dispatched.verdict,
    evidence: dispatched.evidence,
    verify_command: brief.verify_command,
    engine: dispatched.engine,
  });
  write('');
  write(`verdict: ${recorded.record.verdict}`);
  write(`${recorded.appended ? 'recorded' : 'already recorded'}: ${path.relative(workspace, recorded.path)}`);
  return { brief, dispatch: dispatched, verdict: recorded };
}

async function resolveFeedback(idPrefix, resolution) {
  if (!idPrefix || !resolution) {
    console.error('Usage: atris feedback resolve <id> "<resolution>"');
    process.exit(1);
  }
  const { token } = getAuth();

  const lookup = await resolveIdPrefix(idPrefix, { token });
  if (lookup.error) {
    console.error(`Error: ${lookup.error}`);
    process.exit(1);
  }

  const result = await apiRequestJson(`/feedback/${lookup.id}`, {
    method: 'PATCH',
    token,
    body: { status: 'resolved', resolution },
  });

  if (!result.ok) {
    console.error(`Error: ${result.error || 'Failed to resolve feedback'}`);
    process.exit(1);
  }
  console.log(`Resolved ${lookup.id.substring(0, 8)}: ${resolution}`);
}

async function closeFeedback(idPrefix) {
  if (!idPrefix) {
    console.error('Usage: atris feedback close <id>');
    process.exit(1);
  }
  const { token } = getAuth();

  const lookup = await resolveIdPrefix(idPrefix, { token });
  if (lookup.error) {
    console.error(`Error: ${lookup.error}`);
    process.exit(1);
  }

  const result = await apiRequestJson(`/feedback/${lookup.id}`, {
    method: 'PATCH',
    token,
    body: { status: 'closed' },
  });

  if (!result.ok) {
    console.error(`Error: ${result.error || 'Failed to close feedback'}`);
    process.exit(1);
  }
  console.log(`Closed ${lookup.id.substring(0, 8)}`);
}

async function deleteFeedback(idPrefix) {
  if (!idPrefix) {
    console.error('Usage: atris feedback delete <id>');
    process.exit(1);
  }
  const { token } = getAuth();

  const lookup = await resolveIdPrefix(idPrefix, { token });
  if (lookup.error) {
    console.error(`Error: ${lookup.error}`);
    process.exit(1);
  }

  const result = await apiRequestJson(`/feedback/${lookup.id}`, {
    method: 'DELETE',
    token,
  });

  if (!result.ok) {
    console.error(`Error: ${result.error || 'Failed to delete feedback'}`);
    process.exit(1);
  }
  console.log(`Deleted ${lookup.id.substring(0, 8)}`);
}

function printHelp(write = console.log) {
  write('');
  write('Usage:');
  write('  atris feedback "message" --account     Submit account-wide feedback');
  write('  atris feedback submit "message" --account');
  write('  atris feedback submit "msg" --business <slug>');
  write('  atris feedback --account               List account-wide feedback');
  write('  atris feedback list --account          List account-wide feedback');
  write('  atris feedback triage <id>             Print a reproduction brief');
  write('  atris feedback triage <id> --dispatch  Run triage and record its verdict');
  write('  atris feedback resolve <id> "<note>"   Mark resolved (admin)');
  write('  atris feedback close <id>              Close as wontfix (admin)');
  write('  atris feedback delete <id>             Delete feedback (admin)');
  write('');
  write('IDs may be the first 8 chars of the UUID.');
  write('Use --account for account-wide feedback outside a bound workspace.');
  write('Use --business <slug> to submit feedback for a business.');
  write('Business slugs come from ~/.atris/businesses.json.');
  write('');
}

function resolveBusinessArg(value) {
  if (!value) return null;
  // Full UUID, trust it
  if (/^[0-9a-f-]{32,}$/i.test(value)) return value;
  // Otherwise treat as slug and look up in ~/.atris/businesses.json
  const file = path.join(stateHome(), '.atris', 'businesses.json');
  if (!fs.existsSync(file)) return null;
  try {
    const map = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hit = map[value] || Object.values(map).find(b => b.slug === value);
    return hit ? hit.business_id : null;
  } catch {
    return null;
  }
}

function extractFlag(args, ...names) {
  // Returns [value, remainingArgs]. Supports "--flag val" and "--flag=val".
  const remaining = [];
  let value = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(0, eq) : a;
    if (names.includes(key)) {
      value = eq >= 0 ? a.slice(eq + 1) : args[++i];
    } else {
      remaining.push(a);
    }
  }
  return [value, remaining];
}

function directFeedbackMessage(args) {
  if (args.length !== 1) return null;
  const message = String(args[0] || '').trim();
  if (!message || KNOWN_FEEDBACK_COMMANDS.has(message)) return null;
  // The direct form is intentionally only for quoted prose. Otherwise tokens
  // like "show <id>" or "bogus-subcommand" look like commands and must fail.
  return /\s/.test(message) ? message : null;
}

function rejectUnknownFeedbackCommand(subcommand) {
  fs.writeSync(2, `Unknown feedback command: ${subcommand || '(empty)'}\n`);
  printHelp(console.error);
  process.exit(1);
}

async function feedbackCommand() {
  const rawArgs = process.argv.slice(3);
  const dispatchRequested = rawArgs.includes('--dispatch');
  const [businessArg, args] = extractFlag(rawArgs[0] === 'triage' ? rawArgs.filter((arg) => arg !== '--dispatch') : rawArgs, '--business', '-b');
  const businessId = resolveBusinessArg(businessArg);
  if (businessArg && !businessId) {
    console.error(`Error: unknown business "${businessArg}". Check ~/.atris/businesses.json`);
    process.exit(1);
  }

  if (args.length === 0) {
    await listFeedback();
    return;
  }

  const subcommand = args[0];

  if (['resolve', 'close', 'delete', 'list'].includes(subcommand)) {
    const unknown = args.slice(1).find(arg => String(arg).startsWith('-'));
    if (unknown) {
      console.error(`Unknown flag: ${unknown}. Usage: atris feedback ${subcommand}${subcommand === 'list' ? '' : ' <id>'}${subcommand === 'resolve' ? ' "<resolution>"' : ''}`);
      process.exit(1);
    }
  }

  if (subcommand === 'list') {
    await listFeedback();
    return;
  }

  if (subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    printHelp();
    return;
  }

  if (subcommand === 'submit') {
    const message = args.slice(1).join(' ').trim();
    if (!message) {
      rejectMissingFeedbackMessage();
    }
    await submitFeedback(message, { businessId });
    return;
  }

  if (subcommand === 'triage') {
    if (!args[1] || args.length !== 2) {
      throw new Error('usage: atris feedback triage <id> [--dispatch]');
    }
    await triageFeedback(args[1], { businessId, dispatch: dispatchRequested });
    return;
  }

  if (subcommand === 'resolve') {
    const id = args[1];
    const resolution = args.slice(2).join(' ');
    await resolveFeedback(id, resolution);
    return;
  }

  if (subcommand === 'close') {
    await closeFeedback(args[1]);
    return;
  }

  if (subcommand === 'delete') {
    await deleteFeedback(args[1]);
    return;
  }

  if (args.length === 1 && !String(args[0]).trim()) {
    rejectMissingFeedbackMessage();
  }

  const message = directFeedbackMessage(args);
  if (message) {
    await submitFeedback(message, { businessId });
    return;
  }

  rejectUnknownFeedbackCommand(subcommand);
}

module.exports = {
  feedbackCommand,
  triageFeedback,
  extractFlag,
};
