'use strict';

const feed = require('./feed-core');
const decisions = require('../commands/decision-feed');

// Fill the page without losing actionable cards behind chat-only requests.
function page(root, filter, size, cursor, env) {
  const cards = [];
  let limited = false;
  let held = 0;
  let chats = 0;
  do {
    const batch = feed.listCards(root, { filter, limit: size - cards.length, cursor, env });
    cards.push(...batch.cards.filter(card => card.source.type !== 'session'));
    held = batch.held_decisions || 0;
    chats += batch.cards.filter(card => card.source.type === 'session').length;
    limited = batch.cursor_limited === true;
    cursor = batch.next_cursor;
  } while (cursor && cards.length < size);
  return { version: feed.FEED_VERSION, cards, next_cursor: cursor,
    ...(held ? { held_decisions: held } : {}),
    ...(chats ? { waiting_chats: chats } : {}),
    ...(limited ? { cursor_limited: true } : {}) };
}

function terminal() {
  const rl = require('node:readline').createInterface({ input: process.stdin, output: process.stdout });
  return {
    ask(prompt) {
      return new Promise(resolve => {
        const end = () => resolve('done');
        rl.once('close', end);
        rl.question(prompt, answer => {
          rl.off('close', end);
          resolve(answer);
        });
      });
    },
    close() { rl.close(); },
  };
}

// One card can come back with the same title after another attempt or a change of owner.
function reviewKey(card) {
  const fields = ['id', 'stamp', 'title', 'body', 'why', 'state', 'needs_decision', 'can_decide', 'revised_at',
    'last_message_at', 'author', 'last_failure', 'attempt', 'guarded_lane', 'dismissed', 'approval_warning', 'proof_version'];
  return require('node:crypto').createHash('sha256').update(JSON.stringify(fields.map(key => card[key]))).digest('hex');
}

function isReviewResult(card) {
  return card.source?.type === 'task' && card.kind === 'question'
    && card.id === feed._internal.cardId(card.source.id, 'accept');
}

function requestChanges(root, id, key, note, env = process.env) {
  const viewer = feed.viewerOf(env);
  if (viewer.agent) throw new feed.FeedError(403, 'Only a person can request changes.');
  const text = typeof note === 'string' ? note.trim() : '';
  if (!text || text.length > 1000) throw new feed.FeedError(400, 'Describe what needs to change in 1 to 1000 characters.');
  if (!key) throw new feed.FeedError(409, 'Read the result before requesting changes.');
  const tasks = require('./task-db');
  const db = tasks.open(feed._internal.dbPath(env));
  return tasks.inWriteTransaction(db, () => {
    // Hold the write lock while re-reading the scoped card and its proof.
    const card = feed.readCard(root, id, { env });
    if (!isReviewResult(card) || !card.needs_decision || !card.can_decide || key !== reviewKey(card)) {
      throw new feed.FeedError(409, 'Read the current result before requesting changes.');
    }
    feed._internal.refusePendingAcceptance(db, root, id);
    const result = tasks.reviseTask(db, { id: card.source.id, actor: viewer.actor || viewer.person, note: text });
    if (!result.revised) throw new feed.FeedError(409, 'This result is no longer waiting for review.');
    return { outcome: { revised: true, status: result.row.status } };
  });
}

async function review(root, args, flags, json, opts) {
  const { env, deps } = opts;
  const size = args[0] ?? flags.limit ?? '1';
  if (!['1', '3'].includes(size) || args.length > 1 || (args.length && flags.limit !== undefined)
      || Object.keys(flags).some(key => !['limit', 'cursor', 'filter'].includes(key))) {
    throw new feed.FeedError(400, 'Use atris element review 1 or atris element review 3 with an optional --filter.');
  }
  let cursor = flags.cursor || null;
  const readOnly = Boolean(feed.viewerOf(env).agent);
  const interactive = !json && (deps.reviewAsk || (process.stdin.isTTY && process.stdout.isTTY));
  let reader;
  try {
    do {
      const out = page(root, flags.filter || 'all', Number(size), cursor, env);
      if (json) { console.log(JSON.stringify(out, null, 2)); return 0; }
      if (out.cursor_limited) console.log('More cards remain beyond the 600-card limit. Try a narrower filter.');
      if (out.held_decisions) console.log(out.held_decisions + (out.held_decisions === 1 ? ' decision' : ' decisions') + ' set aside for later.');
      if (out.waiting_chats) console.log(out.waiting_chats + (out.waiting_chats === 1 ? ' chat waiting in its own window.' : ' chats waiting in their own windows.'));
      if (!out.cards.length) {
        if (!out.cursor_limited && !out.held_decisions && !out.waiting_chats) console.log('No more cards to review.');
        return 0;
      }
      const pending = new Map();
      out.cards.forEach((card, index) => {
        pending.set(index + 1, card);
        console.log(`\n${index + 1}. ${decisions.textCard(card)}`);
      });
      if (!interactive) {
        const actions = out.cards.some(card => card.can_decide) ? 'yes, no or pass' : 'no or pass';
        if (!readOnly) console.log(`Use atris element ${actions} followed by the card ID.`);
        if (out.next_cursor) console.log(`Next page: atris element review ${size} --filter ${flags.filter || 'all'} --cursor ${out.next_cursor}`);
        return 0;
      }
      reader ??= deps.reviewAsk ? { ask: deps.reviewAsk, close() {} } : terminal();
      while (pending.size) {
        const first = pending.keys().next().value;
        const current = pending.get(first);
        const yes = !current.can_decide ? '' : current.last_failure?.saved === true ? 'yes retries, ' : 'yes approves, ';
        const revise = [...pending.values()].some(c => c.can_decide && isReviewResult(c)) ? 'revise requests changes, ' : '';
        const answer = await reader.ask(readOnly ? 'Read only · next page · done > ' : `Card ${first} · ${yes}${revise}no dismisses, pass skips · add a number to choose · next page · done > `);
        const text = answer.trim().toLowerCase();
        if (['done', 'quit', 'q'].includes(text)) return 0;
        if (text === 'next') break;
        if (readOnly) {
          console.log('Only a person can decide. Type next or done.');
          continue;
        }
        const match = /^(yes|approve|y|revise|no|n|pass|p)(?:\s+([1-3]))?$/.exec(text);
        const number = match?.[2] ? Number(match[2]) : first;
        const card = pending.get(number);
        if (!match || !card) { console.log('Choose a remaining card or type done.'); continue; }
        const action = match[1];
        if (action === 'revise') {
          if (!card.can_decide || !isReviewResult(card)) {
            console.log(card.cannot_decide_reason || 'Choose a result waiting for review.');
            continue;
          }
          const note = (await reader.ask('What needs to change? Leave blank to cancel > ')).trim();
          if (note.toLowerCase() === 'done') return 0;
          if (!note) continue;
          requestChanges(root, card.id, reviewKey(card), note, env);
          console.log('Changes requested. The task is open for another attempt.');
          pending.delete(number);
          continue;
        }
        const approve = ['yes', 'y', 'approve'].includes(action);
        if (approve && !card.can_decide) {
          console.log(card.cannot_decide_reason || 'This card has no decision to approve.'); continue;
        }
        const fresh = feed.readCard(root, card.id, { env });
        if (!fresh || reviewKey(fresh) !== reviewKey(card)) {
          console.log('The card changed. Start a fresh review.'); return 1;
        }
        const command = approve ? ['decide', card.id, 'approve', '--seen', card.stamp]
          : [action.startsWith('n') ? 'dismiss' : 'pass', card.id];
        const code = await decisions.run(command, { ...opts, seenProof: card.proof_version });
        if (code) return code;
        pending.delete(number);
      }
      if (out.cursor_limited) return 0;
      cursor = out.next_cursor;
    } while (cursor);
    console.log('End of this list.');
    return 0;
  } finally { reader?.close(); }
}

module.exports = { review, reviewKey, isReviewResult, requestChanges };
