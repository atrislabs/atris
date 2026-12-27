'use strict';

// atris element: headless single-focus swarm interface.
// Combines single-card focus (Superhuman style), composable agent board primitives
// (post --id/--id-only, wait, tail, leased claim/complete), and performance loss curves.
// Shares 100% of lib/feed-core.js and commands/decision-feed.js state.

const feed = require('../lib/feed-core');
const ops = require('../lib/element-ops');
const cmds = require('../lib/element-commands');
const sched = require('../lib/element-schedules');
const inspect = require('../lib/element-inspect');
const swarm = require('../lib/element-swarm');
const decisionFeed = require('./decision-feed');

const ELEMENT_ACTIONS = new Set([
  'check', 'business', 'approve', 'result', 'publish', 'walk', 'listen', 'review',
  'shipped', 'undo', 'mirror', 'next', 'yes', 'no', 'pass', 'talk', 'post', 'wait', 'tail', 'connect', 'task', 'claim', 'ask', 'redirect', 'progress', 'complete', 'receipt', 'curve', 'cmd', 'run', 'schedule', 'inspect', 'loops', 'help',
]);

const VALUE_FLAGS = new Set([
  '--project', '--worker', '--finished-at', '--key', '--decision', '--evidence', '--evidence-file',
  '--commit', '--run', '--test', '--payload-b64', '--person', '--heard', '--summary', '--input', '--take', '--angle',
  '--channel', '--filter', '--note', '--limit', '--cursor', '--since', '--as', '--member', '--engine',
  '--id', '--after', '--timeout', '--interval', '--lease', '--wait', '--proof', '--file', '--window',
  '--hours', '--description', '--every', '--ttl', '--to', '--now', '--port', '--why', '--detail', '--lane', '--lesson', '--verify', '--claim-id',
]);

const HELP = [
  'usage: atris element [--filter all|needs_decision|working|parked|done] [--json]',
  '       atris element review [1|3] [--filter ...] [--cursor ...] [--json]',
  '          yes approves, no dismisses, pass skips. Use yes 2 to pick card two, next to turn the page or done to exit.',
  '          Pipes and --json only read cards. Use the returned card ID for each decision.',
  '       atris element next [--filter ...] [--json]                  show the one card needing focus right now',
  '       atris element loops [--cloud] [--json]                             active missions, members, blockers and last changes',
  '       atris element check ci <owner/repo> | roadmap-ci | roadmap-prs | first-use [--compare <file.html>] | networks | test <file.test.js> [--json]   measure a project outcome',
  '       atris element business [team] [--propose <member>] [--watch] [--json]   today’s work, networks and groups. propose a private draft in a linked folder',
  '       atris element approve [card] [--seen <stamp>]   start the named proposal or the next waiting decision',
  '       atris element yes [<card>] [--note "<text>"]                approve the top decision card (or <card>) and start work',
  '       atris element no [<card>] [--note "<text>"]                 dismiss the top card (or <card>)',
  '       atris element pass [<card>]                                 scroll past the top card (or <card>)',
  '       atris element talk [<card>] "<words>" [--stream]            talk with the top card\'s team member',
  '       atris element post "<words>" [--as <member>] [--id <key>] [--id-only] [--ask]',
  '                                                                   idempotent post; --id-only prints only the card id',
  '       atris element wait [<card>] [--after <reply-id>] [--timeout 5m]',
  '                                                                   block until a new reply or state change lands (race-free)',
  '       atris element tail [--limit 20] [--since <iso>] [--follow] [--timeout 30s] [--json]',
  '                                                                   stream Element events as lines or NDJSON',
  '       atris element connect --as <name> [--engine codex|claude|devin|grok|muse|atris|other] [--json]',
  '                                                                   a helper from outside takes a seat and reads where the project stands',
  '       atris element task "<what to do>" [--as <member>] [--to <teammate>] [--why "<why>"] [--detail "<technical text>"] [--id <key>]',
  '                                                                   post a task; tag who does it, or it goes to the best fit',
  '       atris element claim [<card>] --as <member> [--lease 30m] [--wait 30s] [--json]',
  '                                                                   become the owner of a task and get its handoff (no double-claim)',
  '       atris element ask <card> --as <member> "<question>" [--answer] [--json]',
  '       atris element redirect <card> --to <teammate> [--as <member>] [--note "<why>"] [--json]',
  '       atris element progress <card> --as <member> "<one plain line>"',
  '                                                                   say where the work is, on the same card',
  '       atris element complete <card> --as <member> [--claim-id <id from handoff>] --proof "<what passed>" [--verify "<check>"] [--lesson "<kept>"] ["<summary>"]',
  '                                                                   hand in a checked result, save the lesson, release the card',
  '       atris element receipt <card> [--json]                       the saved chain: who asked, who took it, the result, proof and lesson',
  '       atris element curve [--file <path>] [--limit 100] [--window 10] [--json]',
  '                                                                   loss curve, spend, p95 speed and slowest bottleneck',
  '       atris element cmd add <name> "<shell>" [--description "..."] | list | remove <name>',
  '                                                                   register deterministic /workflows (built-ins: /curve, /doctor)',
  '       atris element run /<name> [<card>] [--as <member>] [--json] run a registered workflow and post its receipt into the thread',
  '       atris element schedule add --every 1h [--ttl 24h] --to <member> "<msg>" | list | remove <id> | tick [--dry-run]',
  '                                                                   repeating board messages (cron as a message to an agent)',
  '       atris element mirror on --channel <channel> | off | status | tick [--dry] [--limit 20]',
  '                                                                   mirror feed activity to one channel, only when a person turns it on',
  '       atris element shipped [--hours 24] [--check-receipts] [--json]  see local activity and compare review files',
  '       atris element result "<summary>" --project <name> [--worker <name>] [--as <author>] [--why <words>] [--finished-at <iso>]',
  '                            [--key <key>] [--decision <question>] [--evidence <json> | --evidence-file <path>] [--commit <sha>] [--run <ref>] [--test <ref>] [--json]',
  '       atris element result --payload-b64 <encoded-result> [--json]',
  '       add --input <observation> --take <opinion> [--angle opinion|contrarian|ambition|connection] to a result or a single publish',
  '       atris element publish --to <business> [--from-shipped | --summary <text>] [--hours <n>] [--limit <n>] [result options] [--dry-run] [--json]',
  '       atris element listen [--person NAME] [--json]   give your voice agent one fresh card. After playback use listen --heard <id> to advance.',
  '       atris element walk [start] [--heard <last-card-id>] [--generate] [--json]   fresh cards only, confirm after playback',
  '       atris element walk prefetch [--limit <n>] [--fresh] | next [--heard <id>] [--no-bg] | heard <id>',
  '       use next to include older decisions, or start --generate to request new takes from eligible local teammates when low',
  '       atris element walk dig-in [n] | back [n] | comment [n] <words> [--as <speaker>] | status',
  '                          add --person <name> to choose a listener and --json for the saved cards and evidence',
  '       atris element undo <n|ref> [--dry-run] [--hours 24] [--json] undo a change',
  '       atris element inspect [--port 4100] [--no-open]             open the local Element web viewer on 127.0.0.1',
  '       atris element say | more | members | doctor | setup | theme all decision-feed commands work here too',
  '',
  'Element runs headlessly in any terminal, pipe or agent chat. Review one or three cards at a time.',
];

function isCardId(token) {
  return /^(task|post|ask|session|card|note|proposal|idea|result|work):/i.test(String(token || '').trim());
}

function splitArgs(args = []) {
  const positional = [];
  const flags = {};
  let json = false;
  let help = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i]);
    if (token === '--json') { json = true; continue; }
    if (token === '--help' || token === '-h') { help = true; continue; }
    if (token === '--') { positional.push(...args.slice(i + 1).map(String)); break; }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else if (VALUE_FLAGS.has(token)) {
        flags[token.slice(2)] = args[i + 1] !== undefined ? String(args[i + 1]) : '';
        i += 1;
      } else {
        flags[token.slice(2)] = true;
      }
      continue;
    }
    positional.push(token);
  }
  return { positional, flags, json, help };
}

// A chat that stopped and waits on the person is answered in its own window: yes, no and pass cannot act on it,
// so it never takes the one-card focus (it would hold it forever). It shows as its own line instead.
const isChat = (card) => Boolean(card && card.source && card.source.type === 'session');

function pickFocusCard(cards = [], { preferDecision = true } = {}) {
  if (!Array.isArray(cards)) return null;
  cards = cards.filter((c) => c && !isChat(c));
  if (!cards.length) return null;
  if (preferDecision) {
    const decide = cards.find((c) => c && c.needs_decision);
    if (decide) return decide;
  }
  return cards[0];
}

function focusPayload(root, { filter = 'all', env = process.env, preferDecision = true } = {}) {
  const listed = feed.listCards(root, { filter, limit: 25, env });
  const chats = listed.cards.filter(isChat).map((c) => ({ id: c.id, title: c.title, ask: c.body }));
  const cards = listed.cards.filter((c) => !isChat(c));
  const focus = pickFocusCard(cards, { preferDecision });
  const remaining = Math.max(0, cards.length - (focus ? 1 : 0));
  const actions = !focus
    ? ['atris element more', 'atris element post "<note>"']
    : focus.needs_decision
      ? ['atris element yes', 'atris element no', 'atris element pass', 'atris element talk "<words>"']
      : ['atris element pass', 'atris element talk "<words>"', 'atris element no'];
  return {
    version: feed.FEED_VERSION,
    goal: listed.theme ? listed.theme.text : '',
    counts: listed.counts,
    chats,
    focus,
    remaining,
    actions,
  };
}

function printFocus(out) {
  const goal = out.goal ? `goal: ${out.goal}` : 'goal: not set (set with: atris element theme set "<sentence>")';
  console.log(goal);
  const c = out.counts || {};
  console.log(`${c.needs_decision || 0} waiting, ${c.working || 0} working, ${c.new_results || 0} new results, ${c.done_today || 0} done today`);
  const chats = out.chats || [];
  if (chats.length) {
    console.log(`\n${chats.length === 1 ? 'A chat is' : `${chats.length} chats are`} waiting on you in ${chats.length === 1 ? 'its own window' : 'their own windows'}:`);
    for (const chat of chats.slice(0, 3)) console.log(`  ${chat.title}`);
  }
  if (!out.focus) {
    console.log(chats.length ? '\nnothing else waiting for you right now.' : '\nclear. nothing waiting for you right now.');
    console.log('next: atris element more  |  atris element post "<note>"');
    return;
  }
  console.log(`\n${decisionFeed.textCard(out.focus)}`);
  if (out.remaining > 0) console.log(`\n${out.remaining} more in queue`);
  console.log(`next: ${out.actions.join('  |  ')}`);
}

function printCurve(out) {
  const s = out.summary || {};
  if (!s.total_episodes) {
    console.log('no episodes recorded yet.');
    return;
  }
  const lossStr = s.latest_rolling_loss !== null ? s.latest_rolling_loss.toFixed(2) : 'n/a';
  console.log(`loss curve (${s.total_episodes} episodes, window ${out.window}): ${out.sparkline || '(flat)'}`);
  console.log(`latest rolling loss: ${lossStr}  trend: ${s.trend}  spend: $${Number(s.total_spend_usd || 0).toFixed(2)}`);
  console.log(`p95 latency: ${s.p95_total_ms}ms  bottleneck: ${s.top_bottleneck || 'none'}  dispatched: ${s.dispatched_count}  failed: ${s.failed_count}`);
}

function printEventLine(ev) {
  const stamp = ev.at ? String(ev.at).slice(11, 19) : '--------';
  console.log(`${stamp}  ${String(ev.type || 'event').padEnd(10)} ${ev.member || '?'}  ${ev.card_id || ''}  ${ev.text || ''}`.trimEnd());
}

function fail(caught, json) {
  const error = feed.asFeedError(caught);
  if (!error) throw caught;
  if (json) console.log(JSON.stringify({ version: feed.FEED_VERSION, ok: false, error: error.toJSON() }, null, 2));
  else console.error(`error: ${error.message}`);
  return 1;
}

async function run(args = [], { cwd = process.cwd(), env = process.env, deps = {} } = {}) {
  const { positional, flags, json, help } = splitArgs(args);
  const sub = positional[0] || 'next';

  if ((sub === 'business' || sub === 'approve' || sub === 'check') && args[0] !== sub) {
    return fail(new feed.FeedError(400, 'put the action before its options'), json);
  }
  if (sub === 'business') {
    try {
      return await require('../lib/element-business').business(args.slice(1), { cwd, env, deps });
    } catch (caught) {
      return fail(caught, json);
    }
  }
  if (sub === 'approve') {
    const { parseArgs } = require('../lib/business-target');
    const parsed = parseArgs(args.slice(1), { values: ['seen', 'note'] });
    const { seen, note } = parsed.flags;
    if (help) { console.log(HELP.join('\n')); return 0; }
    if (parsed.error || parsed.pos.length > 1 || parsed.flags.business || (seen && !parsed.pos.length)
      || (parsed.pos.length && !parsed.pos[0].trim())) {
      return fail(new feed.FeedError(400, parsed.error || 'usage: atris element approve [card] [--seen <stamp>]'), json);
    }
    const extras = [...(note ? ['--note', note] : []), ...(json ? ['--json'] : [])];
    if (!parsed.pos.length) return run(['yes', ...extras], { cwd, env, deps });
    return decisionFeed.run(['decide', parsed.pos[0], 'approve', ...(seen ? ['--seen', seen] : []), ...extras], { cwd, env, deps });
  }
  if (help && (!positional.length || ['help', 'check', 'next', 'result', 'publish', 'walk', 'listen', 'review'].includes(sub))) {
    console.log(HELP.join('\n'));
    return 0;
  }
  if (sub === 'help') {
    console.log(HELP.join('\n'));
    return 0;
  }

  // Forward every full decision-feed command directly so Element and Feed never diverge.
  if (!ELEMENT_ACTIONS.has(sub)) {
    return decisionFeed.run(args, { cwd, env, deps });
  }

  let root;
  try {
    root = feed.projectRoot(cwd);
  } catch (caught) {
    return fail(caught, json);
  }

  try {
    if (sub === 'loops') {
      if (positional.length !== 1 || Object.keys(flags).some(k => k !== 'cloud' || flags[k] !== true)) throw new feed.FeedError(400, 'usage: atris element loops [--cloud] [--json]');
      const { loopSnapshot, loopLines } = require('../lib/element-loops');
      if (flags.cloud) await require('../lib/element-cloud-loops').refresh(root, deps);
      const snapshot = loopSnapshot(root, env);
      console.log(json ? JSON.stringify(snapshot) : loopLines(snapshot).join('\n'));
      return flags.cloud && (snapshot.cloud_unchecked || snapshot.cloud_journal_incomplete) ? 1 : 0;
    }
    if (sub === 'check') return await require('../lib/element-check').check(args.slice(1), { root, cwd, deps });
    if (sub === 'result' || sub === 'publish') {
      if (flags['evidence-file']) flags['evidence-file'] = require('node:path').resolve(cwd, flags['evidence-file']);
      const publisher = require('../lib/element-publish');
      const out = sub === 'result' ? publisher.result(root, positional.slice(1).join(' '), flags, env)
        : await publisher.publish(root, flags, { env, deps });
      if (json || out.dry_run) console.log(JSON.stringify(out, null, 2));
      else if (sub === 'result') console.log(out.replayed ? 'already published.' : 'result published.');
      else console.log(`${out.published} sent.`);
      return 0;
    }
    if (sub === 'listen') {
      const out = require('../lib/element-listen').listen(root, flags, { env, deps });
      console.log(json ? JSON.stringify(out, null, 2) : out.card?.spoken || 'Nothing new this cycle.');
      return 0;
    }
    if (sub === 'walk') {
      const walk = require('../lib/element-walk');
      const action = positional[1] || 'start';
      const out = walk.walk(root, action, positional.slice(2), flags, { env, deps });
      console.log(json ? JSON.stringify(out, null, 2) : walk.render(action, out));
      return 0;
    }
    if (sub === 'shipped' || sub === 'undo') {
      const shipped = require('../lib/shipped-brief');
      const hours = flags.hours === undefined ? 24 : Number(flags.hours);
      if (!Number.isFinite(hours) || hours <= 0) { console.error('error: hours must be a positive number.'); return 1; }
      if ('check-receipts' in flags && (sub !== 'shipped' || flags['check-receipts'] !== true || positional.length !== 1)) {
        throw new feed.FeedError(400, 'usage: atris element shipped --check-receipts [--hours 24] [--json]');
      }
      const out = sub === 'shipped'
        ? shipped.collectShippedBrief(root, { env, hours, checkReceipts: flags['check-receipts'] === true })
        : shipped.undoShippedItem(root, positional[1], { env, hours, dryRun: flags['dry-run'] === true });
      if (json) console.log(JSON.stringify(out, null, 2));
      else if (sub === 'shipped') console.log(shipped.renderShippedBrief(out));
      else if (!out.ok) console.error(out.error);
      else console.log(out.dry_run ? `ready to undo ${out.title}.` : `undid ${out.undone}.`);
      return out.ok === false ? 1 : 0;
    }
    if (sub === 'mirror') {
      const mirror = require('../lib/element-mirror');
      const action = positional[1] || 'status';
      let out;
      if (action === 'on') out = mirror.on(root, flags.channel, env);
      else if (action === 'off') out = mirror.off(root);
      else if (action === 'status') out = mirror.status(root);
      else if (action === 'tick') out = await mirror.tick(root, { dry: flags.dry === true, limit: flags.limit === undefined ? 20 : flags.limit, deps });
      else throw new feed.FeedError(400, 'usage: atris element mirror on --channel <channel> | off | status | tick');
      if (json) console.log(JSON.stringify(out, null, 2));
      else if (action === 'tick') {
        for (const line of out.lines) console.log(line);
        if (out.error) console.log(out.error);
        else if (!out.on && !out.dry) console.log('the mirror is off.');
        else console.log(`${out.left} lines waiting. ${out.held_back} held back.`);
      } else console.log(`mirror ${out.on ? 'on' : 'off'}${out.channel ? ` for ${out.channel}` : ''}${action === 'status' ? `, ${out.waiting} lines waiting, last sent ${out.last_sent_at || 'never'}` : ''}.`);
      return out.ok === false ? 1 : 0;
    }

    if (sub === 'review') {
      return await require('../lib/element-review').review(root, positional.slice(1), flags, json, { cwd, env, deps });
    }
    if (sub === 'next') {
      const out = focusPayload(root, { filter: flags.filter || 'all', env });
      if (json) console.log(JSON.stringify(out, null, 2));
      else printFocus(out);
      return 0;
    }

    if (sub === 'post') {
      const text = positional.slice(1).join(' ').trim();
      const out = ops.postIdempotent(root, {
        text,
        as: flags.as || null,
        ask: flags.ask === true,
        idKey: flags.id || null,
        env,
        deps,
      });
      if (flags['id-only']) console.log(out.card_id || '');
      else if (json) console.log(JSON.stringify(out, null, 2));
      else console.log(`${out.replayed ? 'existing' : 'posted'} ${out.card_id}`);
      return 0;
    }

    if (sub === 'wait') {
      let cardId = positional[1];
      if (!cardId) {
        const current = focusPayload(root, { filter: 'all', env, preferDecision: true });
        if (!current.focus) throw new feed.FeedError(404, 'no active card to wait on.');
        cardId = current.focus.id;
      }
      const timeoutMs = ops.parseDuration(flags.timeout, 300000);
      const intervalMs = ops.parseDuration(flags.interval, 200);
      const out = await ops.waitCard(root, cardId, { after: flags.after || null, timeoutMs, intervalMs, env });
      if (json) console.log(JSON.stringify(out, null, 2));
      else if (out.waited && out.reply) console.log(`${out.reply.author ? out.reply.author.name : 'reply'}: ${out.reply.text}`);
      else if (out.waited) console.log(`updated ${cardId} (${out.card ? out.card.state : out.reason})`);
      else console.error(`timed out waiting on ${cardId}`);
      return out.waited ? 0 : 1;
    }

    if (sub === 'tail') {
      const limit = Number.parseInt(flags.limit, 10) || 20;
      const follow = flags.follow === true;
      const timeoutMs = ops.parseDuration(flags.timeout, 30000);
      const intervalMs = ops.parseDuration(flags.interval, 250);
      await ops.tailEvents(root, {
        limit,
        since: flags.since || null,
        follow,
        timeoutMs,
        intervalMs,
        onEvent: (ev) => {
          if (json) console.log(JSON.stringify(ev));
          else printEventLine(ev);
        },
      });
      return 0;
    }

    if (sub === 'connect') {
      const out = swarm.connect(root, { as: flags.as || positional[1], engine: flags.engine, env });
      if (json) console.log(JSON.stringify(out, null, 2));
      else {
        console.log(`${out.member} is connected${out.on ? '' : ' but switched off'}.${out.context.goal ? ` Goal: ${out.context.goal}` : ''}`);
        if (out.why_off) console.log(out.why_off);
        if (out.context.read_first.length) console.log(`Read first: ${out.context.read_first.join(', ')}`);
        for (const line of out.context.yours) console.log(`yours  ${line.card}  ${line.title}  (${line.state})`);
        for (const line of out.context.open_to_claim) console.log(`open   ${line.card}  ${line.title}`);
        console.log(`Take work with: ${out.commands.claim}`);
      }
      return out.on ? 0 : 1;
    }

    if (sub === 'task') {
      const out = swarm.postTask(root, {
        text: positional.slice(1).join(' ').trim(),
        as: flags.as || null,
        to: flags.to || null,
        why: flags.why || null,
        detail: flags.detail || null,
        lane: flags.lane || null,
        idKey: flags.id || null,
        env,
        deps,
      });
      if (flags['id-only']) console.log(out.card_id || '');
      else if (json) console.log(JSON.stringify(out, null, 2));
      else console.log(`${out.replayed ? 'existing' : 'posted'} ${out.card_id}  for ${out.owner}`);
      return 0;
    }

    if (sub === 'claim') {
      const leaseMs = ops.parseDuration(flags.lease, 30 * 60 * 1000);
      const waitMs = ops.parseDuration(flags.wait, 0);
      const intervalMs = ops.parseDuration(flags.interval, 200);
      const out = await swarm.claim(root, { as: flags.as, card: positional[1] || null, leaseMs, waitMs, intervalMs, env });
      if (json) console.log(JSON.stringify(out, null, 2));
      else if (out.claimed) console.log(`${out.card.id}  yours (${out.lease.holder}) until ${out.lease.expires_at}  ${out.card.title}`);
      else console.log('no claimable card right now.');
      return out.claimed ? 0 : 1;
    }

    if (sub === 'ask') {
      const out = swarm.ask(root, positional[1], { as: flags.as, text: positional.slice(2).join(' '), answer: flags.answer === true, env, deps });
      if (json) console.log(JSON.stringify(out, null, 2));
      else console.log(out.ask ? `${out.ask.text}${out.ask.answer ? `\nanswer: ${out.ask.answer}` : ''}` : 'no question yet.');
      return 0;
    }

    if (sub === 'redirect') {
      const out = swarm.redirect(root, positional[1], { as: flags.as, to: flags.to, note: flags.note, env, deps });
      if (json) console.log(JSON.stringify(out, null, 2));
      else console.log(`passed to ${out.redirect.to}.`);
      return 0;
    }

    if (sub === 'progress') {
      const out = swarm.progress(root, positional[1], { as: flags.as, text: positional.slice(2).join(' ').trim(), env, deps });
      if (json) console.log(JSON.stringify(out, null, 2));
      else console.log(`noted on ${out.card_id}`);
      return 0;
    }

    if (sub === 'complete') {
      const cardId = positional[1];
      const text = positional.slice(2).join(' ').trim();
      const out = swarm.complete(root, cardId, { as: flags.as, claimId: flags['claim-id'], proof: flags.proof, text, lesson: flags.lesson || '', verify: flags.verify || '', env, deps });
      if (json) console.log(JSON.stringify(out, null, 2));
      else if (out.replayed) console.log(`the result was already saved on ${cardId}.`);
      else console.log(`completed ${cardId}. ${out.next}`);
      return 0;
    }

    if (sub === 'receipt') {
      const out = swarm.receipt(root, positional[1]);
      if (json) console.log(JSON.stringify(out, null, 2));
      else {
        console.log(`${out.title}  (${out.state})`);
        if (out.completion_status === 'uncertain') console.log('the check was interrupted. review its outcome before starting another claim.');
        console.log(`asked by ${out.posted_by || 'nobody on record'}, done by ${out.owner || 'nobody yet'}`);
        for (const [name, ok] of Object.entries(out.steps)) console.log(`${ok ? 'yes' : 'no '}  ${name}`);
      }
      return out.complete ? 0 : 1;
    }

    if (sub === 'curve') {
      const out = ops.loadCurve(root, { file: flags.file || null, limit: flags.limit, window: flags.window });
      if (json) console.log(JSON.stringify(out, null, 2));
      else printCurve(out);
      return 0;
    }

    if (sub === 'cmd') {
      const action = positional[1] || 'list';
      if (action === 'list') {
        const out = cmds.listCommands(root);
        if (json) console.log(JSON.stringify(out, null, 2));
        else for (const c of out.commands) console.log(`/${c.name.padEnd(14)} ${c.builtin ? '[builtin]' : '[custom] '} ${c.description || c.command || ''}`.trimEnd());
        return 0;
      }
      if (action === 'add') {
        const name = positional[2];
        const shell = positional.slice(3).join(' ').trim();
        const timeoutMs = ops.parseDuration(flags.timeout, 60000);
        const out = cmds.addCommand(root, { name, command: shell, description: flags.description || '', timeoutMs });
        if (json) console.log(JSON.stringify(out, null, 2));
        else console.log(`registered /${out.command.name}`);
        return 0;
      }
      if (action === 'remove' || action === 'rm') {
        const out = cmds.removeCommand(root, positional[2]);
        if (json) console.log(JSON.stringify(out, null, 2));
        else console.log(out.removed ? `removed /${out.name}` : `not found: /${out.name}`);
        return 0;
      }
      throw new feed.FeedError(400, 'usage: atris element cmd add <name> "<shell>" | list | remove <name>');
    }

    if (sub === 'run') {
      const name = positional[1];
      if (!name) throw new feed.FeedError(400, 'usage: atris element run /<name> [<card>] [--as <member>] [--json]');
      const cardId = positional[2] || null;
      const out = await cmds.runSlashCommand(root, name, { cardId, as: flags.as || null, env, deps });
      if (json) console.log(JSON.stringify(out, null, 2));
      else console.log(out.room_changed ? out.receipt : `${out.receipt} (${out.card_id})`);
      return out.passed ? 0 : 1;
    }

    if (sub === 'schedule') {
      const action = positional[1] || 'list';
      const dryRun = args.includes('--dry-run');
      if ((dryRun || Object.hasOwn(flags, 'dry-run')) && (action !== 'tick' || flags['dry-run'] !== true)) {
        throw new feed.FeedError(400, 'use element schedule tick --dry-run to preview scheduled posts');
      }
      if (flags.ttl !== undefined && action !== 'add') {
        throw new feed.FeedError(400, 'set --ttl when adding a schedule');
      }
      const nowMs = flags.now ? Date.parse(flags.now) : Date.now();
      if (Number.isNaN(nowMs)) throw new feed.FeedError(400, `invalid --now timestamp: ${flags.now}`);
      if (action === 'list') {
        const out = sched.listSchedules(root, nowMs);
        if (json) console.log(JSON.stringify(out, null, 2));
        else if (!out.schedules.length && !out.notice) console.log('no schedules set.');
        else for (const s of out.schedules) {
          const next = s.status === 'waiting' ? 'next ' + s.next_run_at : s.status;
          const expiry = s.expires_at ? '  expires ' + s.expires_at : '';
          console.log(`${s.id.padEnd(20)} every ${s.every.padEnd(6)} @${s.to}  ${next}${expiry}  "${s.message}"`);
        }
        if (!json && out.notice) console.log(out.notice);
        return 0;
      }
      if (action === 'add') {
        const message = positional.slice(2).join(' ').trim();
        const out = sched.addSchedule(root, { id: flags.id || null, every: flags.every, ttl: flags.ttl, to: flags.to, message, nowMs });
        if (json) console.log(JSON.stringify(out, null, 2));
        else console.log(`scheduled ${out.schedule.id} every ${out.schedule.every} -> @${out.schedule.to} (next ${out.schedule.next_run_at})`);
        return 0;
      }
      if (action === 'remove' || action === 'rm') {
        const out = sched.removeSchedule(root, positional[2]);
        if (json) console.log(JSON.stringify(out, null, 2));
        else console.log(out.removed ? `removed schedule ${out.id}` : `not found: ${out.id}`);
        return 0;
      }
      if (action === 'tick') {
        const out = sched.tickSchedules(root, { nowMs, env, deps, dryRun });
        if (json) console.log(JSON.stringify(out, null, 2));
        else if (!out.count && !out.notice) console.log('no schedules due.');
        else if (dryRun) for (const f of out.planned) console.log(`would post ${f.id} to @${f.to} · ${f.next_run_at || 'last run'}`);
        else for (const f of out.fired) console.log(`fired ${f.id} -> @${f.to} (${f.card_id})`);
        if (!json && out.notice) console.log(out.notice);
        return 0;
      }
      throw new feed.FeedError(400, 'usage: atris element schedule add --every 1h [--ttl 24h] --to <member> "<msg>" | list | remove <id> | tick [--dry-run]');
    }

    if (sub === 'inspect') {
      const port = flags.port !== undefined ? Number.parseInt(flags.port, 10) : 4100;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new feed.FeedError(400, `invalid port: ${flags.port}`);
      }
      const instance = await inspect.startInspector(root, { port, host: '127.0.0.1', env, deps });
      if (json) console.log(JSON.stringify({ version: feed.FEED_VERSION, url: instance.url, port: instance.port }));
      else console.log(`element inspector running at ${instance.url} (ctrl+c to stop)`);
      if (flags['no-open'] !== true && process.platform === 'darwin' && !deps.skipOpen) {
        try { require('child_process').spawn('open', [instance.url], { detached: true, stdio: 'ignore' }).unref(); } catch { /* ignore */ }
      }
      if (deps.returnAfterStart) return 0;
      await new Promise((resolve) => {
        const stop = () => instance.close().then(resolve);
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }

    const forwardedFlags = [];
    if (json) forwardedFlags.push('--json');
    if (flags.note) forwardedFlags.push('--note', flags.note);
    if (flags.stream) forwardedFlags.push('--stream');
    if (flags.as) forwardedFlags.push('--as', flags.as);

    if (sub === 'yes') {
      let cardId = positional[1];
      if (!cardId) {
        const out = focusPayload(root, { filter: 'needs_decision', env, preferDecision: true });
        if (!out.focus) {
          if (json) console.log(JSON.stringify({ version: feed.FEED_VERSION, ok: false, error: { code: 'empty', message: 'no card waiting for a decision.' } }, null, 2));
          else console.log('nothing waiting for approval right now.');
          return 0;
        }
        cardId = out.focus.id;
      }
      return decisionFeed.run(['decide', cardId, 'approve', ...forwardedFlags], { cwd, env, deps });
    }

    if (sub === 'no') {
      let cardId = positional[1];
      if (!cardId) {
        const out = focusPayload(root, { filter: 'all', env, preferDecision: true });
        if (!out.focus) {
          if (json) console.log(JSON.stringify({ version: feed.FEED_VERSION, ok: false, error: { code: 'empty', message: 'no card to dismiss.' } }, null, 2));
          else console.log('nothing to dismiss right now.');
          return 0;
        }
        cardId = out.focus.id;
      }
      return decisionFeed.run(['dismiss', cardId, ...forwardedFlags], { cwd, env, deps });
    }

    if (sub === 'pass') {
      let cardId = positional[1];
      if (!cardId) {
        const out = focusPayload(root, { filter: 'all', env, preferDecision: true });
        if (!out.focus) {
          if (json) console.log(JSON.stringify({ version: feed.FEED_VERSION, ok: false, error: { code: 'empty', message: 'no card to pass.' } }, null, 2));
          else console.log('nothing to pass right now.');
          return 0;
        }
        cardId = out.focus.id;
      }
      return decisionFeed.run(['pass', cardId, ...forwardedFlags], { cwd, env, deps });
    }

    if (sub === 'talk') {
      let cardId = positional[1];
      let message = positional.slice(2).join(' ').trim();
      if (!isCardId(cardId)) {
        message = positional.slice(1).join(' ').trim();
        const out = focusPayload(root, { filter: 'all', env, preferDecision: true });
        if (!out.focus) throw new feed.FeedError(404, 'no active card to talk on.');
        cardId = out.focus.id;
      }
      if (!message) throw new feed.FeedError(400, 'usage: atris element talk [<card>] "<words>"');
      if (!flags.as && !feed.viewerOf(env).agent && cardId.startsWith('task:')) {
        const k = feed._internal;
        const { row } = k.cardAndTask(root, k.openWrite(), cardId);
        const ask = k.obj(k.feedOf(row.metadata).ask);
        if (ask.text && !ask.answered_at) {
          const out = require('../lib/feed-room').reply(root, cardId, message, { env, deps });
          if (json) console.log(JSON.stringify(out, null, 2));
          else console.log('answer saved.');
          return 0;
        }
      }
      return decisionFeed.run(['talk', cardId, message, ...forwardedFlags], { cwd, env, deps });
    }

    return decisionFeed.run(args, { cwd, env, deps });
  } catch (caught) {
    return fail(caught, json);
  }
}

function runFromCli(args) {
  Promise.resolve().then(() => run(args)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`error: ${String(error && error.message || error).split('\n')[0]}`);
    process.exitCode = 1;
  });
}

module.exports = { focusPayload, pickFocusCard, run, runFromCli };
