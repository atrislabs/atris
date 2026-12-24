// atris campaign: long-running goals with a judge, a budget, and members in
// seats. Every verb appends events to the workspace campaign store; every
// screen is a fold of those events. Spec: atris/features/campaign/idea.md,
// contract: test/fixtures/campaign/README.md.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { readFlag } = require('../lib/arg-parser');
const { lostAmount } = require('../lib/feed-plain-words');
const { CAMPAIGN_ID, isHumanActor, validateCampaign } = require('../lib/campaign-schema');
const { parseCampaignSelector } = require('../lib/dashboard-links');
const { decide, paysDollars } = require('../lib/campaign-core');
const { campaignDbPath, getCampaign, listCampaigns, newCampaignId, openCampaignStore } = require('../lib/campaign-store');
const { findHoldout, moveHoldoutBack, moveHoldoutIn, scrub } = require('../lib/campaign-holdout');
const { confirmedReading, judgeRanData, judgeReading, outputTail } = require('../lib/campaign-reading');
const { CLOUD_FEATURES, CLOUD_MAX_BUDGET, cloudLink, cloudRunStatus, runInCloud, sendPersonAction, syncCampaign, takeCampaignToken } = require('../lib/campaign-sync');
const { campaignHome, changedProtected, checkoutTop, headCommit, planProtect, readProtect, saveProtect } = require('../lib/campaign-protect');
const schedules = require('../lib/campaign-schedule');

const JUDGE_TIMEOUT_SECONDS = 15 * 60;
// Who pays for a campaign's engines (atris/features/campaign/api.md, Credits).
const BASES = ['own_engines', 'atris_cloud'];
const STATE_ORDER = ['needs_you', 'running', 'queued', 'paused', 'resting', 'out_of_budget', 'done'];

function printHelp() {
  console.log('Usage:');
  console.log('  atris campaign "<goal as a sentence>" --judge "<cmd>"   begin a campaign from one sentence; every flag below works here too');
  console.log('  atris campaign                         every campaign: state, money, and the next move');
  console.log('  atris campaign "<goal>"                draft a judge that fails today, start on a yes; same as campaign new');
  console.log('  atris campaign new "<goal>" [--budget 20] [--lead <member>] [--owner <member>] [--yes] [--run]   --run keeps going after the start');
  console.log('  atris member chat <member> "start a campaign to <goal>"   in chat: that member drafts the judge, starts the campaign and leads it');
  console.log('  atris campaign start "<title>" --judge "<cmd>" [--budget <dollars>]   no --budget means no limit; --cloud needs one');
  console.log('        [--holdout <file>]   move held-out data out of the repo; the judge reads it from $ATRIS_CAMPAIGN_HOLDOUT');
  console.log('        [--lead <member>]   the member who manages it for you; it plans the work unless --owner names someone else');
  console.log('        [--owner <member>] [--seat <member>[:<role>]]... [--bet "<bet>" [--wrong-if "<what proves it wrong>"]]');
  console.log('        [--standing] [--parent <id>] [--id cmp-<name>] [--cloud [--basis atris_cloud]] [--protect <path>]... [--brief <file>] [--run]');
  console.log('        --protect saves paths agents must not touch, and the commit they start from');
  console.log('        --basis atris_cloud: Atris runs it on your Atris computer and bills its engines; the default is your own engines');
  console.log('  atris campaign show <id or dashboard link>   read a local campaign, its progress and next move');
  console.log('  atris campaign judge <id> [--timeout <seconds>]   run the judge now and record the reading');
  console.log('  atris campaign guard <id>              exits 1 naming any protected path changed since start');
  console.log('  atris campaign set-judge <id> "<cmd>"   change the judge (owner or a person; must fail first)');
  console.log('  atris campaign seat <id> <member> [--role <role>]');
  console.log('  atris campaign lead <id> [<member>]    name the member who manages it, or see who does');
  console.log('  atris campaign bet <id> "<bet>" [--wrong-if "<what proves it wrong>"]');
  console.log('  atris campaign budget <id> --add <dollars>');
  console.log('  atris campaign ask <id> "<question>" [--mission <id>]   stop before anything that cannot be undone');
  console.log('  atris campaign answer <id> <ask-id> "<answer>"     a person answers; agents cannot');
  console.log('  atris campaign pause|resume|stop <id>');
  console.log('  atris campaign event <id> <type> [--data \'<json>\']   append any event by hand');
  console.log('  atris campaign run <id> [--parallel 3] [--max-steps 20] [--max-ticks 3] [--mission-minutes 40] [--runner auto]');
  console.log('        --runner names the engine every mission runs on: agy, codex, fable, "claude fable", or any engine on your roster;');
  console.log('        left out, each member runs on its own engine. Either way each mission shows which engine ran it');
  console.log('        the campaign runs itself: proposes missions, runs them at once, judges, repeats until done, broke, or needing you');
  console.log('        add --work 50m --break 10m [--rounds N] to work in rounds; each break judges and writes lessons the next round plans from');
  console.log('  atris campaign step <id>               one step of that loop');
  console.log('  atris campaign tick [--max-steps 4] [--parallel 1]   push the next campaign here that has work, one mission at a time (the overnight heartbeat runs this)');
  console.log('  atris campaign wake                    one step for every due campaign; a wait not yet due is skipped');
  console.log('  atris campaign keep --install|--remove [--dry-run]   a one-minute timer that runs wake (launchd or cron)');
  console.log('  atris campaign schedule <id> --every "weekdays 09:00" [--steps 4]   a person says yes once; wake and tick');
  console.log('        start the campaign at those times until its budget is spent. --every also takes "daily 18:30",');
  console.log('        "mon,thu 07:00", or "30m". atris campaign schedule <id> --off removes it; no id lists every schedule');
  console.log('  atris campaign propose <id> [--count 3]   ask the owner\'s engine for the next missions');
  console.log('  atris campaign export <id> --trace [--out <file.jsonl>] [--full]   one row per mission for learning; redacted unless --full');
  console.log('  atris campaign rsi [id] [--no-write]   distill trace rewards and lessons across campaigns');
  console.log('        --loop [--rounds N] runs one real campaign step per cycle, rotating through open campaigns');
  console.log('        --dry-run previews the cycles without running campaign work');
  console.log('  atris campaign sync <id>               trade events with the Atris cloud so web and iOS show it');
  console.log('        start --cloud syncs at once; run syncs before and after every step of a synced campaign;');
  console.log('        on a computer that has never seen <id>, sync pulls the whole campaign from the cloud');
  console.log('  atris campaign cloud-run <id> [--work 50m --break 10m --rounds N]   run an atris_cloud campaign on your');
  console.log('        Atris computer, so it keeps going while this one sleeps; --status says how that run is going');
  console.log('  atris campaign features [--json]        what this CLI can do for an Atris cloud computer (the backend checks it)');
  console.log('');
  console.log('Every verb takes --json. Writes are recorded as you (human:<login>); agents pass --as <member>.');
  console.log('A new campaign runs its judge first and is refused if it already passes: write a judge that fails first.');
}

function clip(text, max = 80) {
  const value = String(text);
  return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

function money(value) {
  return `$${Number(value).toFixed(2)}`;
}

// A local start may leave out --budget. The schema still wants a positive
// number, so the campaign gets a ceiling nothing real reaches, and show and
// list leave its money lines out.
const NO_LIMIT_BUDGET = 1e9;
// The cloud holds a no-limit campaign at its own top (lib/campaign-sync.js), so
// a copy pulled from there reads as no limit here too.
const noLimit = (view) => view.budget.total >= CLOUD_MAX_BUDGET;

// The flags this command understands, so positional words are what is left.
const VALUE_FLAGS = ['--mission-minutes', '--basis', '--work', '--break', '--rounds', '--mission', '--parallel', '--max-steps', '--max-ticks', '--runner', '--count', '--judge', '--budget', '--owner', '--lead', '--seat', '--bet', '--wrong-if', '--parent', '--id', '--role', '--add', '--data', '--timeout', '--as', '--holdout', '--protect', '--brief', '--every', '--steps'];

function positionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (VALUE_FLAGS.includes(arg)) { i++; continue; }
    if (arg.startsWith('--')) continue;
    out.push(arg);
  }
  return out;
}

// The person's own words after the ids, quoted or not.
const wordsFrom = (words, from) => words.slice(from).join(' ');

function readAll(args, name) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] !== undefined) values.push(String(args[++i]));
    else if (String(args[i]).startsWith(`${name}=`)) values.push(String(args[i]).slice(name.length + 1));
  }
  return values;
}

// Agents run in shells that say so; their writes are never recorded as a
// person. ATRIS_HUMAN=1 is how a person typing inside an agent session says
// it is really them.
const AGENT_ENV = [
  'ATRIS_AGENT_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CURSOR_AGENT',
  'ATRIS_AGENT_PROOF_ONLY', 'ATRIS_DISPATCH_DEPTH', 'ATRIS_MISSION_DRIVER_DETACHED',
  'ATRIS_MISSION_DRIVER_PARENT_PID', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID',
  'DEVIN_SESSION_ID', 'OPENCODE_SESSION_ID',
];

function hasAgentEnv(env) {
  return AGENT_ENV.some((name) => {
    const value = String(env[name] || '').trim();
    if (!value) return false;
    if (name === 'ATRIS_AGENT_PROOF_ONLY') return value === '1';
    return true;
  });
}

function defaultActor(env = process.env) {
  if (env.ATRIS_HUMAN !== '1' && hasAgentEnv(env)) {
    const id = String(env.ATRIS_AGENT_ID || '').trim();
    return id && !isHumanActor(id) && !/^human:/i.test(id) ? id : 'agent';
  }
  try {
    return `human:${os.userInfo().username}`;
  } catch {
    return 'human:unknown';
  }
}

// The campaign store and the judge belong to the nearest checkout.
function moveToCheckoutRoot(asJson) {
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
  if (dir !== process.cwd()) {
    if (!asJson) console.error(`campaign: working in ${dir}`);
    process.chdir(dir);
  }
}

function nextMove(view) {
  const move = decide(view);
  switch (move.action) {
    case 'run_judge': return { move, text: `run the judge: atris campaign judge ${view.id}` };
    case 'start_mission': return { move, text: `start mission ${move.mission_id}: atris campaign run ${view.id}` };
    case 'wait': return { move, text: move.reason === 'open asks' ? `answer ${move.asks.length} open ask${move.asks.length === 1 ? '' : 's'}: atris campaign answer ${view.id} ${move.asks[0]} "<answer>"` : `wait: ${move.reason} (atris campaign show ${view.id})` };
    case 'propose': return { move, text: `plan and run the next missions: atris campaign run ${view.id}` };
    default: return { move, text: `nothing to do: ${move.reason}` };
  }
}

const JUDGE_OUTPUT_LIMIT = 256 * 1024;

// The summary is the line that says how it went: pass and fail counts when the
// output has them, else the last line with real words in it.
function judgeSummary(output) {
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean);
  const counts = lines.filter((line) => /^(ℹ|#)\s*(pass|fail)\s+\d+$/i.test(line)).map((line) => line.replace(/^(ℹ|#)\s*/, ''));
  if (counts.length) return counts.slice(-2).join(', ');
  const tally = lines.filter((line) => /\d+\s+(passed|failed|passing|failing)\b|\b(passed|failed|passing|failing)\b.*\d+/i.test(line));
  if (tally.length) return tally[tally.length - 1].slice(0, 200);
  const telling = lines.filter((line) => /[a-z0-9]{2,}/i.test(line));
  return telling.length ? telling[telling.length - 1].slice(0, 200) : '';
}

// Runs in its own process group so a timeout stops everything it started;
// keeps only the last part of a huge output instead of failing on it.
function runJudgeCommand(command, cwd, timeoutSeconds, env = process.env) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    const keep = (chunk) => {
      output += chunk;
      if (output.length > JUDGE_OUTPUT_LIMIT * 2) output = output.slice(-JUDGE_OUTPUT_LIMIT);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }, timeoutSeconds * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ passed: false, exit: null, summary: error.message.slice(0, 200), seconds: Math.round((Date.now() - started) / 1000) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const seconds = Math.round((Date.now() - started) / 1000);
      if (timedOut) return resolve({ passed: false, exit: null, summary: `timed out after ${timeoutSeconds}s`, seconds });
      resolve({ passed: code === 0, exit: code, summary: judgeSummary(output), seconds, reading: judgeReading(output), output_tail: outputTail(output) });
    });
  });
}

function shellQuote(text) {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

// A judge that is just one script file outside this checkout is copied into
// the campaign's own folder, so deleting or editing the original never changes
// what the campaign checks. Returns the copy as a command, or null to keep it.
function keepJudgeScript(judge, folder) {
  const named = judge.trim().replace(/^(['"])(.*)\1$/, '$2');
  let file;
  try {
    file = fs.realpathSync(path.resolve(named));
    if (!fs.statSync(file).isFile()) return null;
  } catch {
    return null;
  }
  const inside = path.relative(fs.realpathSync(process.cwd()), file);
  if (inside && !inside.startsWith('..') && !path.isAbsolute(inside)) return null;
  fs.mkdirSync(folder, { recursive: true });
  const copy = path.join(folder, path.basename(file));
  fs.copyFileSync(file, copy);
  fs.chmodSync(copy, fs.statSync(file).mode & 0o777);
  return { from: file, judge: shellQuote(copy) };
}

// The commit saved on a campaign's start, or null when it started outside git.
function savedStartCommit(store, campaignId) {
  if (!campaignId) return null;
  const start = store.read(campaignId).find((event) => event.type === 'campaign_started');
  return (start && start.data && start.data.start_commit) || null;
}

function makeContext(args, deps) {
  const asJson = args.includes('--json');
  const store = deps.store || openCampaignStore(process.cwd());
  const env = deps.env || process.env;
  const asFlag = readFlag(args, '--as', '');
  const actor = asFlag || deps.actor || defaultActor(env);
  const humanActor = isHumanActor(actor) || /^human:/i.test(actor);
  const forgedHuman = isHumanActor(asFlag) || /^human:/i.test(asFlag)
    || (env.ATRIS_HUMAN !== '1' && hasAgentEnv(env) && humanActor && (!deps.actor || Boolean(deps.env)));
  const runJudge = deps.runJudge || ((command, timeout, env) => runJudgeCommand(command, process.cwd(), timeout, env));
  // Held-out files live beside the campaign store, outside every checkout.
  const holdoutRoot = deps.holdoutRoot || path.dirname(store.path || campaignDbPath());
  // A campaign with a held-out file hands its path to the judge, and nothing
  // the judge prints from it reaches the store. A campaign started in a git
  // checkout hands the judge the commit it started from. Start passes its
  // commit in, since nothing is saved yet.
  const judge = async (command, timeout, campaignId, startCommit = savedStartCommit(store, campaignId)) => {
    const holdout = campaignId ? findHoldout(holdoutRoot, campaignId) : null;
    const env = { ...process.env };
    if (holdout) env.ATRIS_CAMPAIGN_HOLDOUT = holdout;
    if (startCommit) env.ATRIS_CAMPAIGN_START_COMMIT = startCommit;
    const reading = await runJudge(command, timeout, env);
    if (!holdout) return reading;
    return { ...reading, summary: scrub(reading.summary, holdout), output_tail: scrub(reading.output_tail, holdout) };
  };
  const out = (human, json) => {
    if (asJson) console.log(JSON.stringify(json));
    else console.log(human);
  };
  const fail = (message, code = 2) => {
    if (asJson) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(message);
    return code;
  };
  const append = (campaignId, type, data, as = actor) => store.append({ campaign_id: campaignId, type, actor: as, data });
  // A campaign's own files (its judge copy, held-out data) live beside the store, outside the repo.
  const folder = deps.campaignFolder || ((id) => path.join(holdoutRoot, 'campaigns', id));
  return { asJson, store, actor, judge, holdoutRoot, out, fail, append, forgedHuman, folder, loopDeps: deps.loopDeps, keepDeps: deps.keep, cloud: deps.cloud || {} };
}

// Share the selected history between validation and ratings in this report.
// Other campaigns stream through the store. A later command reads afresh.
function reportReader(store, id) {
  const events = store.read(id);
  return {
    campaignIds: () => store.campaignIds(),
    read: key => key === id ? events : store.read(key),
  };
}

function requireCampaign(ctx, id, reader = ctx.store) {
  if (!id) return { error: ctx.fail('name the campaign: atris campaign <verb> <id>') };
  const view = getCampaign(reader, id);
  if (!view) return { error: ctx.fail(`no campaign ${id}. See them all with: atris campaign`, 1) };
  if (view.error) return { error: ctx.fail(`campaign ${id} cannot be read: ${view.error}`, 1) };
  return { view };
}

// On a subscription the budget is still a cap, measured at API prices, so the
// person sees how much of it is used without a dollar figure they never paid.
function spentText(view, paid) {
  if (paid) return `${money(view.budget.spent)} spent of ${money(view.budget.total)}`;
  const used = view.budget.total > 0 ? Math.round((view.budget.spent / view.budget.total) * 100) : 0;
  return `on your subscription, nothing spent · ${used}% of the budget used`;
}

function renderList(views) {
  if (!views.length) {
    return 'No campaigns yet. Start one:\n  atris campaign "<goal as a sentence>" --judge "<command that fails today>"';
  }
  const sorted = views.slice().sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state));
  const lines = [];
  for (const view of sorted) {
    const running = view.missions.filter((m) => m.status === 'running').length;
    lines.push(`${clip(view.title)}  (${view.id})`);
    const spend = noLimit(view) ? '' : ` · ${spentText(view, paysDollars(view))}`;
    lines.push(`  ${view.state.replace(/_/g, ' ')}${spend} · ${running} mission${running === 1 ? '' : 's'} running · answer ${view.answer.confidence}`);
    lines.push(`  next: ${nextMove(view).text}`);
  }
  return lines.join('\n');
}

function renderShow(view, reader) {
  const next = nextMove(view).text;
  const lines = [`${clip(view.title)}  (${view.id})`, ''];
  const row = (label, value) => lines.push(`${label.padEnd(9)} ${value}`);
  row('state', `${view.state.replace(/_/g, ' ')}${view.stop_reason ? ` (${view.stop_reason.replace(/_/g, ' ')})` : ''} · next: ${next}`);
  const last = view.last_judge;
  row('judge', `${view.judge}${last ? ` · last run ${last.passed ? 'passed' : 'failed'} at ${last.at}` : ' · never run'}${view.judge_due && last ? ' · due again' : ''}`);
  row('answer', `${view.answer.confidence}${view.answer.text ? `: ${view.answer.text}` : ''}`);
  if (!noLimit(view)) {
    const paid = paysDollars(view);
    row('budget', paid ? `${spentText(view, paid)} · ${money(view.budget.reserved)} reserved · ${money(view.budget.available)} left` : spentText(view, paid));
  }
  row('owner', view.owner + (view.standing ? ' · standing (a passing judge means healthy, not done)' : ''));
  if (view.lead) row('lead', view.lead);
  if (view.bet) row('bet', `${view.bet.text}${view.bet.wrong_if ? ` · wrong if ${view.bet.wrong_if}` : ''}`);
  if (view.parent) row('parent', view.parent);
  const ovrByMember = new Map();
  // Ratings read the full campaign history. Only seated views display them.
  if (view.seats.length) {
    try {
      const { summarizeStoreRsi } = require('../lib/campaign-rsi');
      const summary = summarizeStoreRsi(reader || openCampaignStore(process.cwd()));
      for (const m of summary.members || []) {
        if (m && m.member && typeof m.overall === 'number') ovrByMember.set(m.member, m.overall);
      }
    } catch {}
  }
  const formatSeat = (s) => {
    const ovr = ovrByMember.has(s.member) ? `${ovrByMember.get(s.member)} ovr` : '';
    const detail = [s.role, ovr].filter(Boolean).join(' · ');
    return detail ? `${s.member} (${detail})` : s.member;
  };
  row('seats', view.seats.length ? view.seats.map(formatSeat).join(', ') : 'none');
  row('missions', view.missions.length ? '' : 'none');
  for (const m of view.missions) {
    const cost = m.cost_usd === null || !paysDollars(view) ? '' : ` · ${money(m.cost_usd)}`;
    const engine = m.engine ? ` · ran on ${m.engine}${m.model ? ` ${m.model}` : ''}` : '';
    lines.push(`  ${m.id.padEnd(22)} ${m.status.padEnd(8)} ${m.member || '-'}${engine}${m.outcome ? ` · ${m.outcome}` : ''}${cost}`);
  }
  row('asks', view.asks.length ? '' : 'none');
  for (const ask of view.asks) lines.push(`  ${ask.id}: ${ask.question}`);
  if (view.warnings.length) {
    row('warnings', '');
    for (const w of view.warnings) lines.push(`  ${w.code.replace(/_/g, ' ')} (${w.event_id})`);
  }
  return lines.join('\n');
}

async function cmdStart(args, ctx) {
  const title = positionals(args)[1];
  const judge = readFlag(args, '--judge', '');
  const budgetText = readFlag(args, '--budget', '');
  if (!budgetText && args.some((arg) => /^--budget(=|$)/.test(arg))) return ctx.fail('--budget needs dollars above 0; leave it out for no limit');
  if (!budgetText && args.includes('--cloud')) return ctx.fail('a cloud campaign needs --budget <dollars>, so the cloud knows what it may spend');
  const budget = budgetText ? Number(budgetText) : NO_LIMIT_BUDGET;
  const bet = readFlag(args, '--bet', '');
  const wrongIf = readFlag(args, '--wrong-if', '');
  const parent = readFlag(args, '--parent', '');
  const standing = args.includes('--standing');
  const lead = readFlag(args, '--lead', '').trim();
  // The lead plans the work unless someone else is named as owner.
  const owner = readFlag(args, '--owner', '') || lead;
  const seats = readAll(args, '--seat').map((seat) => {
    const [member, role] = seat.split(':');
    return role ? { member, role } : member;
  });
  const record = { title, judge, budget };
  if (owner) record.owner = owner;
  if (seats.length) record.seats = seats;
  if (bet) record.bet = bet;
  if (standing) record.standing = true;
  if (parent) record.parent = parent;
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];

  const lookup = (id) => {
    const view = getCampaign(ctx.store, id);
    return view && !view.error ? { parent: view.parent } : null;
  };
  const check = validateCampaign(record, { lookup });
  if (!check.ok) {
    const words = {
      missing_title: 'a title in quotes', missing_judge: '--judge "<command>"', bad_budget: '--budget <dollars above 0>',
      nested_parent: 'a parent with no parent of its own (one level only)', unknown_parent: 'a --parent that exists', bad_seat: '--seat <member>[:<role>]',
    };
    return ctx.fail(`a campaign needs ${check.errors.map((e) => words[e] || e).join(', ')}`);
  }
  if (wrongIf && !bet) return ctx.fail('--wrong-if goes with --bet');
  const basis = readFlag(args, '--basis', '');
  if (basis && !BASES.includes(basis)) return ctx.fail(`--basis is ${BASES.join(' or ')}`);
  if (basis === 'atris_cloud' && !args.includes('--cloud')) {
    return ctx.fail('--basis atris_cloud runs on your Atris computer, so it needs --cloud too');
  }

  const id = readFlag(args, '--id', '') || newCampaignId(title);
  if (!CAMPAIGN_ID.test(id)) return ctx.fail(`--id must look like cmp-<lowercase-words>, for example cmp-ship-billing`);
  if (getCampaign(ctx.store, id)) return ctx.fail(`campaign ${id} already exists`, 1);
  const protect = readAll(args, '--protect');
  const protectPlan = protect.length ? planProtect(process.cwd(), protect) : null;
  if (protectPlan && protectPlan.error) return ctx.fail(protectPlan.error);

  const briefFlag = readFlag(args, '--brief', '');
  let briefText = null;
  if (briefFlag) {
    const from = path.resolve(briefFlag);
    if (!fs.existsSync(from) || !fs.statSync(from).isFile()) return ctx.fail(`--brief ${briefFlag} is not a file`);
    briefText = fs.readFileSync(from, 'utf8');
  }

  const holdoutFlag = readFlag(args, '--holdout', '');
  let held = null;
  if (holdoutFlag) {
    held = moveHoldoutIn(ctx.holdoutRoot, id, holdoutFlag);
    if (held.error) return ctx.fail(held.error);
    if (!ctx.asJson) console.error(`moved the held-out file out of the repo; the judge reads it from ATRIS_CAMPAIGN_HOLDOUT`);
  }

  const timeout = Number(readFlag(args, '--timeout', '')) || JUDGE_TIMEOUT_SECONDS;
  if (!ctx.asJson) console.error(`running the judge first: ${judge}`);
  const startCommit = headCommit(process.cwd());
  const reading = await ctx.judge(judge, timeout, id, startCommit);
  if (reading.passed && !standing) {
    moveHoldoutBack(held);
    return ctx.fail(`already done: the judge passes before any work (${reading.summary || 'exit 0'}). Write a judge that fails first.`, 1);
  }

  let kept = null;
  try {
    kept = keepJudgeScript(judge, ctx.folder(id));
  } catch (error) {
    if (!ctx.asJson) console.error(`could not copy the judge script, keeping the original: ${error.message}`);
  }
  if (kept && !ctx.asJson) console.error(`copied the judge script from ${kept.from} into the campaign: ${kept.judge}`);

  const startData = { title, judge: kept ? kept.judge : judge, budget, owner: owner || 'mission-lead', created_from: `atris campaign start by ${ctx.actor}` };
  if (lead) startData.lead = lead;
  if (seats.length) startData.seats = seats;
  if (bet && !wrongIf) startData.bet = bet;
  if (standing) startData.standing = true;
  if (basis) startData.basis = basis;
  if (startCommit) startData.start_commit = startCommit;
  ctx.append(id, 'campaign_started', startData);
  if (bet && wrongIf) ctx.append(id, 'bet_set', { bet, wrong_if: wrongIf });
  if (parent) ctx.append(id, 'attached', { parent_id: parent });
  ctx.append(id, 'judge_ran', judgeRanData(reading), 'judge');
  if (protectPlan) saveProtect(ctx.campaignHome, id, protectPlan);
  if (briefText !== null) {
    const { briefPath } = require('../lib/campaign-loop');
    const target = briefPath(process.cwd(), id);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, briefText);
  }

  let cloud = null;
  if (args.includes('--cloud')) {
    cloud = await syncCampaign(ctx.store, id, ctx.cloud);
    if (!cloud.ok && !ctx.asJson) console.error(`started here, not yet in the cloud: ${cloud.error}. Try again with: atris campaign sync ${id}`);
  }
  const view = getCampaign(ctx.store, id);
  const synced = cloud && cloud.ok ? `\nin the cloud: ${cloud.pushed} event${cloud.pushed === 1 ? '' : 's'} sent` : '';
  ctx.out(`started ${view.title} (${id})${synced}\n${renderShow(view)}`, { ok: true, action: 'campaign_started', campaign: view, next: decide(view), ...(cloud ? { cloud } : {}) });
  // --run keeps going: plan and run missions until the judge passes or a stop.
  if (args.includes('--run')) return cmdLoop(['run', id, ...args.slice(2)], ctx, 'run');
  return 0;
}

function describeSync(result) {
  const parts = [`sent ${result.pushed}`, `received ${result.pulled}`];
  if (result.duplicates) parts.push(`${result.duplicates} already there`);
  if (result.held) parts.push(`${result.held} kept here (only a person's screen sends answers, budget, and done)`);
  const first = result.first_pull ? `pulled ${result.campaign_id} from the cloud, new on this computer. ` : '';
  return `${first}synced with the cloud: ${parts.join(', ')}`;
}

async function cmdSync(args, ctx) {
  const id = positionals(args)[1];
  // A computer that has never seen the campaign pulls it whole from the cloud.
  const here = id && getCampaign(ctx.store, id);
  if (id && !here && !CAMPAIGN_ID.test(id)) return ctx.fail(`campaign ids look like cmp-<lowercase-words>, not ${id}`);
  const { view, error } = here || !id ? requireCampaign(ctx, id) : { view: { id } };
  if (error !== undefined) return error;
  const result = await syncCampaign(ctx.store, view.id, ctx.cloud);
  if (!result.ok) {
    if (ctx.asJson) console.log(JSON.stringify(result));
    else console.error(`sync failed: ${result.error}`);
    return 1;
  }
  const after = getCampaign(ctx.store, view.id);
  ctx.out(`${describeSync(result)}\n${renderShow(after)}`, { ...result, campaign: after, next: decide(after) });
  return 0;
}

// Run an atris_cloud campaign on the person's Atris computer, or say how that
// run is going (--status). A campaign that lives here is synced first so the
// computer pulls everything this machine knows.
async function cmdCloudRun(args, ctx) {
  const id = positionals(args)[1];
  if (!id) return ctx.fail('name the campaign: atris campaign cloud-run <id> [--work 50m --break 10m --rounds N]');
  if (!CAMPAIGN_ID.test(id)) return ctx.fail(`campaign ids look like cmp-<lowercase-words>, not ${id}`);
  if (args.includes('--status')) {
    const status = await cloudRunStatus(id, ctx.cloud);
    if (!status.ok) return ctx.fail(`cloud run status failed: ${status.error}`, 1);
    ctx.out(describeCloudRun(status.data), status.data);
    return 0;
  }
  const body = {};
  const work = readFlag(args, '--work', '');
  const pause = readFlag(args, '--break', '');
  const rounds = readFlag(args, '--rounds', '');
  const { parseDuration } = require('../lib/campaign-cadence');
  try {
    if (work) { parseDuration(work, 0); body.work = work; }
    if (pause) { parseDuration(pause, 0); body.break = pause; }
  } catch (err) {
    return ctx.fail(err.message);
  }
  if (rounds) {
    if (!/^[1-9][0-9]*$/.test(rounds)) return ctx.fail('--rounds is a whole number of rounds, 1 or more');
    body.max_rounds = Number(rounds);
  }
  let synced = null;
  const local = getCampaign(ctx.store, id);
  if (local && !local.error) {
    synced = await syncCampaign(ctx.store, id, ctx.cloud);
    if (!synced.ok) return ctx.fail(`not started: the cloud needs this campaign first, and sync failed: ${synced.error}`, 1);
  }
  const started = await runInCloud(id, body, ctx.cloud);
  if (!started.ok) return ctx.fail(`not started in the cloud: ${started.error}`, 1);
  const run = started.data;
  const lines = [
    `running ${id} on your Atris computer (${run.computer}), run ${run.run_id}`,
    `work ${run.work} · break ${run.break} · ${run.max_rounds ? `${run.max_rounds} round${run.max_rounds === 1 ? '' : 's'}` : 'until done, out of money, or needing you'} · stops by ${run.deadline}`,
  ];
  if (run.woke) lines.push('your computer was asleep; it is awake now and starts in about two minutes');
  if (run.recorded === false) lines.push('note: the run started, but the campaign did not record its new home; atris campaign sync will still show its progress');
  lines.push(`check on it: atris campaign cloud-run ${id} --status`);
  ctx.out(lines.join('\n'), { ...run, ...(synced ? { sync: synced } : {}) });
  return 0;
}

function describeCloudRun(data) {
  const run = data.run;
  const lines = [`${data.campaign_id}  ${String(data.state || '').replace(/_/g, ' ')} · home ${data.home || 'unknown'}`, data.summary || ''];
  if (run) {
    lines.push(`run ${run.run_id} on ${run.computer}: ${run.status}${run.exit_code === null || run.exit_code === undefined ? '' : ` (exit ${run.exit_code})`}${run.timed_out ? ', stopped at its deadline' : ''}`);
    if (run.output_tail) lines.push('', 'last output:', run.output_tail.trimEnd());
  }
  return lines.filter((line, i) => line || i > 1).join('\n');
}

function cmdShow(args, ctx) {
  const id = parseCampaignSelector(positionals(args)[1]);
  if (!id) return ctx.fail('use atris campaign show with a campaign id or dashboard link');
  const reader = ctx.asJson ? ctx.store : reportReader(ctx.store, id);
  const { view, error } = requireCampaign(ctx, id, reader);
  if (error !== undefined) return error;
  const schedule = schedules.readSchedule(ctx.campaignHome, view.id);
  const text = ctx.asJson ? '' : renderShow(view, reader) + (schedule ? `\nschedule  ${schedules.describe(schedule)}` : '');
  ctx.out(text, { ok: true, campaign: view, next: decide(view), schedule });
  return 0;
}

// Change the judge. Like a new campaign, the new judge must fail first
// (unless the campaign is standing), so nobody swaps in a judge that passes.
async function cmdSetJudge(args, ctx) {
  const words = positionals(args);
  const { view, error } = requireCampaign(ctx, words[1]);
  if (error !== undefined) return error;
  const judge = words[2];
  if (!judge) return ctx.fail('name the new judge: atris campaign set-judge <id> "<command that fails today>"');
  if (ctx.actor !== view.owner && !String(ctx.actor).startsWith('human:')) {
    return ctx.fail(`only the owner (${view.owner}) or a person can change the judge`);
  }
  const timeout = Number(readFlag(args, '--timeout', '')) || JUDGE_TIMEOUT_SECONDS;
  if (!ctx.asJson) console.error(`running the new judge first: ${judge}`);
  const reading = await ctx.judge(judge, timeout, view.id);
  if (reading.passed && !view.standing) {
    return ctx.fail(`the new judge already passes (${reading.summary || 'exit 0'}). Write a judge that fails first.`, 1);
  }
  ctx.append(view.id, 'judge_set', { judge, from: view.judge });
  ctx.append(view.id, 'judge_ran', judgeRanData(reading), 'judge');
  const after = getCampaign(ctx.store, view.id);
  ctx.out(`judge changed to: ${judge}\n${renderShow(after)}`, { ok: true, action: 'judge_set', campaign: after, next: decide(after) });
  return 0;
}

async function cmdJudge(args, ctx) {
  const { view, error } = requireCampaign(ctx, positionals(args)[1]);
  if (error !== undefined) return error;
  const timeout = Number(readFlag(args, '--timeout', '')) || JUDGE_TIMEOUT_SECONDS;
  if (!ctx.asJson) console.error(`running the judge: ${view.judge}`);
  // A pass that would finish the campaign must pass a second, fresh run first.
  const run = () => ctx.judge(view.judge, timeout, view.id);
  const reading = view.standing ? await run() : await confirmedReading(run);
  ctx.append(view.id, 'judge_ran', judgeRanData(reading), 'judge');
  const after = getCampaign(ctx.store, view.id);
  const verdict = reading.passed ? 'passed' : 'failed';
  ctx.out(`judge ${verdict} in ${reading.seconds}s: ${reading.summary || `exit ${reading.exit}`}\n${renderShow(after)}`,
    { ok: true, action: 'judge_ran', passed: reading.passed, reading, campaign: after, next: decide(after) });
  return reading.passed ? 0 : 1;
}

async function cmdRsi(args, ctx) {
  const id = positionals(args)[1] || null;
  const reader = id && args.includes('--no-write') && !args.includes('--loop') ? reportReader(ctx.store, id) : ctx.store;
  if (id) {
    const { error } = requireCampaign(ctx, id, reader);
    if (error !== undefined) return error;
  }
  const {
    formatNextCampaigns,
    formatOvernightRsi,
    formatRsiReport,
    runOvernightRsi,
    selectNextCampaigns,
    summarizeStoreRsi,
    writeRsiSnapshot,
  } = require('../lib/campaign-rsi');
  if (args.includes('--loop')) {
    const rounds = Number(readFlag(args, '--rounds', '1'));
    if (!Number.isSafeInteger(rounds) || rounds < 1) return ctx.fail('--rounds must be a positive whole number');
    const res = await runOvernightRsi(process.cwd(), {
      store: ctx.store,
      rounds,
      campaignId: id,
      dryRun: args.includes('--dry-run'),
      stepCampaign: async (campaignId, selected, prepare) => {
        let step = null;
        const code = await cmdLoop(['step', campaignId, ...args.slice(1)], {
          ...ctx,
          out: (text, data) => { step = data; },
          fail: (error, code = 2) => { step = { ok: false, error }; return code; },
        }, 'step', prepare);
        // Keep receipts small: campaign state is captured by the after reading.
        const { campaign, next, ...result } = step || {};
        return { ...result, ok: code === 0 && result.ok !== false };
      },
    });
    ctx.out(formatOvernightRsi(res), { ok: true, action: 'campaign_rsi_loop', ...res });
    return res.ok ? 0 : 1;
  }
  const rsi = args.includes('--no-write')
    ? summarizeStoreRsi(reader, id)
    : writeRsiSnapshot(process.cwd(), ctx.store, id);
  if (args.includes('--next')) {
    const nextList = selectNextCampaigns(ctx.store, rsi);
    ctx.out(formatNextCampaigns(nextList), { ok: true, action: 'campaign_rsi_next', next_campaigns: nextList, rsi });
    return 0;
  }
  ctx.out(formatRsiReport(rsi), { ok: true, action: 'campaign_rsi', rsi });
  return 0;
}

// Exit 1 when a protected path changed since start, naming each one.
function cmdGuard(args, ctx) {
  const { view, error } = requireCampaign(ctx, positionals(args)[1]);
  if (error !== undefined) return error;
  const saved = readProtect(ctx.campaignHome, view.id);
  if (!saved) {
    ctx.out(`${view.id} protects nothing`, { ok: true, campaign_id: view.id, paths: [], changed: [] });
    return 0;
  }
  const root = checkoutTop(process.cwd());
  if (!root) return ctx.fail('guard needs the git checkout the campaign started in');
  const result = changedProtected(root, saved);
  if (result.error) return ctx.fail(result.error);
  const body = { ok: result.changed.length === 0, campaign_id: view.id, base_commit: saved.base_commit, paths: saved.paths, changed: result.changed };
  const since = String(saved.base_commit).slice(0, 12);
  if (result.changed.length) {
    if (ctx.asJson) console.log(JSON.stringify(body));
    else console.error(`protected path${result.changed.length === 1 ? '' : 's'} changed since ${since}:\n${result.changed.map((p) => `  ${p}`).join('\n')}`);
    return 1;
  }
  ctx.out(`no protected path changed since ${since} (${saved.paths.join(', ')})`, body);
  return 0;
}

// toCloud(data) names the cloud person route for events only a person's
// screen may send (api.md): on a synced campaign a person's answer or budget
// goes there and comes back by pull. Offline, it is recorded here instead.
function simpleEvent(type, buildData, describe, toCloud = null) {
  return async (args, ctx) => {
    const words = positionals(args);
    const { view, error } = requireCampaign(ctx, words[1]);
    if (error !== undefined) return error;
    const built = buildData(args, words, view, ctx);
    if (built.error) return ctx.fail(built.error);
    let via = 'local';
    if (toCloud && isHumanActor(ctx.actor) && cloudLink(ctx.store, view.id)) {
      const sent = await sendPersonAction(ctx.store, view.id, toCloud(built.data), ctx.cloud);
      if (sent.ok) via = 'cloud';
      else if (!ctx.asJson) console.error(`recorded here only; the cloud did not take it: ${sent.error}`);
    }
    if (via === 'local') ctx.append(view.id, type, built.data);
    const after = getCampaign(ctx.store, view.id);
    ctx.out(`${describe(built.data, after)}\n${renderShow(after)}`, { ok: true, action: type, via, campaign: after, next: decide(after) });
    return 0;
  };
}

function seatRole(member) {
  const { autoJobForMember } = require('../lib/member-engine');
  return autoJobForMember(member);
}

const cmdSeat = simpleEvent('seat_filled', (args, words) => {
  const member = words[2];
  if (!member) return { error: 'name the member: atris campaign seat <id> <member> [--role <role>]' };
  return { data: { member, role: readFlag(args, '--role', '') || seatRole(member) } };
}, (d) => `seated ${d.member} as ${d.role}`);

// The lead is a seat with the role "lead"; the newest one manages the campaign.
const cmdLead = async (args, ctx) => {
  const words = positionals(args);
  const { view, error } = requireCampaign(ctx, words[1]);
  if (error !== undefined) return error;
  const member = (words[2] || '').trim();
  if (!member) {
    ctx.out(view.lead ? `${view.id} is led by ${view.lead}` : `${view.id} has no lead yet. Name one: atris campaign lead ${view.id} <member>`, { ok: true, campaign_id: view.id, lead: view.lead || null });
    return 0;
  }
  if (![view.owner, view.lead].includes(ctx.actor) && !isHumanActor(ctx.actor)) {
    return ctx.fail(`only the owner (${view.owner}), the lead, or a person can name the lead`);
  }
  ctx.append(view.id, 'seat_filled', { member, role: 'lead' });
  const after = getCampaign(ctx.store, view.id);
  ctx.out(`${member} now leads ${view.id}\n${renderShow(after)}`, { ok: true, action: 'lead_set', campaign: after, next: decide(after) });
  return 0;
};

const cmdBet = simpleEvent('bet_set', (args, words) => {
  const bet = wordsFrom(words, 2);
  if (!bet) return { error: 'write the bet: atris campaign bet <id> "<bet>" [--wrong-if "..."]' };
  const wrongIf = readFlag(args, '--wrong-if', '');
  return { data: wrongIf ? { bet, wrong_if: wrongIf } : { bet } };
}, (d) => `bet set: ${d.bet}`);

function lostAmountError(hole) {
  return `the question looks like the shell ate a dollar amount ("${hole}"). wrap the question in single quotes ('...') or spell out the amount (e.g. 85 dollars).`;
}

const cmdBudget = simpleEvent('budget_added', (args, words, view, ctx) => {
  if (!isHumanActor(ctx.actor)) return { error: 'only a person can add budget' };
  const amount = Number(readFlag(args, '--add', ''));
  if (!(amount > 0)) return { error: 'say how much to add: atris campaign budget <id> --add <dollars>' };
  return { data: { amount_usd: amount } };
}, (d, view) => `added ${money(d.amount_usd)}; budget is now ${money(view.budget.total)}`, (d) => ({ action: 'add_budget', amount_usd: d.amount_usd }));

// The no-reload line: anything that cannot be undone waits here for a person.
const cmdAsk = simpleEvent('ask_opened', (args, words) => {
  const question = wordsFrom(words, 2);
  if (!question) return { error: 'write the question: atris campaign ask <id> "<question>" [--mission <mission-id>]' };
  const hole = lostAmount(question);
  if (hole) return { error: lostAmountError(hole) };
  const askId = `a-${require('crypto').randomBytes(3).toString('hex')}`;
  const mission = readFlag(args, '--mission', '');
  return { data: mission ? { ask_id: askId, question, mission_id: mission } : { ask_id: askId, question } };
}, (d) => `asked ${d.ask_id}: ${d.question}`);

async function cmdAnswer(args, ctx) {
  const words = positionals(args);
  const { view, error } = requireCampaign(ctx, words[1]);
  if (error !== undefined) return error;
  const askId = words[2];
  const answer = wordsFrom(words, 3);
  if (!askId || !answer) return ctx.fail('answer an ask: atris campaign answer <id> <ask-id> "<answer>"');
  if (!isHumanActor(ctx.actor)) {
    const message = `not closed: only a person can answer a campaign question (${askId})`;
    ctx.out(message, { ok: false, error: message, action: 'ask_answered', campaign: view, next: decide(view) });
    return 2;
  }
  if (!view.asks.some((a) => a.id === askId)) {
    return ctx.fail(`no open ask ${askId} on ${view.id}`);
  }
  let via = 'local';
  if (cloudLink(ctx.store, view.id)) {
    const sent = await sendPersonAction(ctx.store, view.id, { ask_id: askId, answer }, ctx.cloud);
    if (sent.ok) via = 'cloud';
    else if (!ctx.asJson) console.error(`recorded here only; the cloud did not take it: ${sent.error}`);
  }
  if (via === 'local') ctx.append(view.id, 'ask_answered', { ask_id: askId, answer });
  const after = getCampaign(ctx.store, view.id);
  ctx.out(`answered ${askId}: ${answer}\n${renderShow(after)}`, { ok: true, action: 'ask_answered', via, campaign: after, next: decide(after) });
  return 0;
}

const cmdPause = simpleEvent('paused', () => ({ data: {} }), () => 'paused');
const cmdResume = simpleEvent('resumed', (args, words, view) => (view.state === 'done'
  ? { error: `${view.id} is finished (${view.stop_reason.replace(/_/g, ' ')}), so it cannot be resumed. Start a new one: atris campaign "<goal>"` }
  : { data: {} }), () => 'resumed');
const cmdStop = simpleEvent('stopped', () => ({ data: {} }), () => 'stopped');

const cmdEvent = (args, ctx) => {
  const words = positionals(args);
  const { view, error } = requireCampaign(ctx, words[1]);
  if (error !== undefined) return error;
  const type = words[2];
  if (!type) return ctx.fail('name the event type: atris campaign event <id> <type> [--data \'<json>\']');
  // Events that only the judge or a person may write have their own verbs.
  const guarded = {
    judge_ran: 'atris campaign judge',
    judge_set: 'atris campaign set-judge',
    ask_answered: 'atris campaign answer',
    done: 'atris campaign stop, or a passing judge',
    budget_added: 'atris campaign budget --add',
    campaign_started: 'atris campaign start',
  };
  if (guarded[type]) return ctx.fail(`${type} cannot be written by hand; use ${guarded[type]}`);
  let data;
  try {
    data = JSON.parse(readFlag(args, '--data', '') || '{}');
  } catch {
    return ctx.fail('--data must be JSON, for example --data \'{"mission_id":"m1"}\'');
  }
  if (type === 'ask_opened' && data && typeof data.question === 'string') {
    const hole = lostAmount(data.question);
    if (hole) return ctx.fail(lostAmountError(hole));
  }
  try {
    ctx.append(view.id, type, data);
  } catch (err) {
    if (err.code === 'invalid_event' || err.code === 'mission_in_other_campaign') return ctx.fail(err.message);
    throw err;
  }
  const after = getCampaign(ctx.store, view.id);
  ctx.out(`recorded ${type}\n${renderShow(after)}`, { ok: true, action: type, campaign: after, next: decide(after) });
  return 0;
};

async function cmdLoop(args, ctx, verb, prepare = null) {
  const { view, error } = requireCampaign(ctx, positionals(args)[1]);
  if (error !== undefined) return error;
  // One driver per campaign: a second loop would plan and start missions
  // against the same budget and files (lib/campaign-run-lock.js).
  let lock = null;
  if (ctx.store.path && ctx.campaignHome) {
    lock = require('../lib/campaign-run-lock').acquireRunLock(ctx.campaignHome, view.id);
    if (!lock.ok) {
      const holder = lock.holder || {};
      return ctx.fail(`another run is driving ${view.id} (pid ${holder.pid || '?'} in ${holder.cwd || '?'} since ${holder.started_at || '?'}); wait for it to stop or stop that process`, 1);
    }
    process.once('exit', lock.release);
  }
  try {
    if (prepare) prepare();
    return await driveLoop(args, ctx, verb, view);
  } finally {
    if (lock) {
      process.removeListener('exit', lock.release);
      lock.release();
    }
  }
}

async function driveLoop(args, ctx, verb, view) {
  const { makeLoop } = require('../lib/campaign-loop');
  // A synced campaign trades events around every step. Failures warn and the
  // loop runs on offline; a refusal (403, 409) stops syncing for this run
  // instead of asking again every step.
  const syncWarnings = [];
  let refused = false;
  let failing = false;
  const sync = cloudLink(ctx.store, view.id) ? async (id) => {
    if (refused) return 0;
    const result = await syncCampaign(ctx.store, id, ctx.cloud);
    if (result.ok) {
      failing = false;
      return result.pulled;
    }
    if (result.status === 403 || result.status === 409) refused = true;
    // One warning per stretch of failures, not one per step.
    if (!failing || refused) {
      const warning = `sync: ${result.error}${refused ? '; not syncing again this run' : '; running on offline'}`;
      syncWarnings.push(warning);
      if (!ctx.asJson) console.error(warning);
    }
    failing = true;
    return 0;
  } : undefined;
  const loop = makeLoop(process.cwd(), {
    parallel: readFlag(args, '--parallel', '') || readFlag(args, '--count', ''),
    maxTicks: readFlag(args, '--max-ticks', ''),
    missionMinutes: readFlag(args, '--mission-minutes', ''),
    runner: readFlag(args, '--runner', ''),
    actor: ctx.actor,
  }, {
    store: ctx.store,
    log: ctx.asJson ? () => {} : (line) => console.log(line),
    judge: (command) => ctx.judge(command, JUDGE_TIMEOUT_SECONDS, view.id),
    // Lessons from earlier rounds, then what the person said on the campaign's feed card.
    lessons: (id) => [require('../lib/campaign-cadence').readLessons(process.cwd(), id), require('../lib/campaign-feed').wordsForPlanning(ctx.store, id)].filter(Boolean).join('\n'),
    brief: (id) => require('../lib/campaign-loop').readBrief(process.cwd(), id),
    ...(sync ? { sync } : {}),
    ...(ctx.loopDeps || {}),
  });
  if (verb === 'propose') {
    const proposals = await loop.propose(view.id);
    const after = getCampaign(ctx.store, view.id);
    const stall = proposals.length ? null : loop.lastStall();
    const empty = stall ? `nothing usable was proposed: ${stall.line}` : 'nothing usable was proposed';
    ctx.out(proposals.length ? `${proposals.length} proposed and claimed\n${renderShow(after)}` : empty, { ok: proposals.length > 0, proposals, campaign: after, next: decide(after), ...(stall ? { engine: stall.engine, cause: stall.kind, next_step: stall.next } : {}) });
    return proposals.length ? 0 : 1;
  }
  if (verb === 'step') {
    const result = await loop.step(view.id);
    const after = getCampaign(ctx.store, view.id);
    ctx.out(`${result.stop ? `stopped: ${result.reason}` : `did: ${result.did}`}\n${renderShow(after)}`, { ok: true, ...result, campaign: after, next: decide(after), sync_warnings: syncWarnings });
    return result.ok === false ? 1 : 0;
  }
  const work = readFlag(args, '--work', '');
  const pause = readFlag(args, '--break', '');
  const rounds = readFlag(args, '--rounds', '');
  if (work || pause || rounds) {
    const { makeCadence } = require('../lib/campaign-cadence');
    const { askOwner } = require('../lib/campaign-loop');
    let cadence;
    try {
      cadence = makeCadence(process.cwd(), loop, { work, break: pause, rounds }, { store: ctx.store, log: ctx.asJson ? () => {} : (line) => console.log(line), ask: (ctx.loopDeps && ctx.loopDeps.ask) || askOwner });
    } catch (err) {
      return ctx.fail(err.message);
    }
    const result = await cadence.run(view.id);
    ctx.out(`stopped after ${result.rounds} round${result.rounds === 1 ? '' : 's'}: ${result.reason}\n${renderShow(result.campaign)}`, { ok: true, ...result, next: decide(result.campaign) });
    return result.ok === false ? 1 : 0;
  }
  const maxSteps = Number(readFlag(args, '--max-steps', '')) || 20;
  const result = await loop.run(view.id, maxSteps);
  ctx.out(`stopped after ${result.steps} step${result.steps === 1 ? '' : 's'}: ${result.reason}\n${renderShow(result.campaign)}`, { ok: true, ...result, next: decide(result.campaign), sync_warnings: syncWarnings });
  return result.ok === false ? 1 : 0;
}

// atris campaign tick: one bounded push on the next campaign in this workspace that has
// work to do. The overnight heartbeat (atris pulse tick) calls it, so campaigns stacked
// before bed keep moving all night: when one finishes, the next tick picks the next.
// Skipped: done, paused, out of money, waiting on a person, or driven by another run.
// When `atris campaign tick` last pushed each campaign, kept beside the store.
function tickTurnsFile(home) {
  return home ? path.join(home, 'tick-turns.json') : null;
}

function readTickTurns(home) {
  const file = tickTurnsFile(home);
  try { return file ? JSON.parse(fs.readFileSync(file, 'utf8')) || {} : {}; } catch { return {}; }
}

function writeTickTurn(home, id, at) {
  const file = tickTurnsFile(home);
  if (!file) return;
  try {
    const turns = readTickTurns(home);
    turns[id] = at;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(turns, null, 2)}\n`);
  } catch {}
}

async function cmdTick(args, ctx) {
  const { listCampaigns } = require('../lib/campaign-store');
  const { liveHolder } = require('../lib/campaign-run-lock');
  const now = (ctx.loopDeps && ctx.loopDeps.now) || Date.now;
  let maxSteps = Math.max(1, Number(readFlag(args, '--max-steps', '')) || 4);
  const skipped = [];
  const ready = [];
  let pick = null;
  for (const view of listCampaigns(ctx.store)) {
    if (view.error) { skipped.push({ id: view.id, why: `unreadable: ${view.error}` }); continue; }
    const move = decide(view);
    if (move.action === 'none') continue;
    // A scheduled campaign moves only when its time comes (lib/campaign-schedule.js).
    const schedule = schedules.readSchedule(ctx.campaignHome, view.id);
    if (schedule && !schedules.isDue(schedule, now())) { skipped.push({ id: view.id, why: `scheduled: next run ${schedules.whenText(schedule.next_at)}` }); continue; }
    if (move.action === 'wait' && move.reason === 'open asks') { skipped.push({ id: view.id, why: `needs you: ${move.asks.length} open ask${move.asks.length === 1 ? '' : 's'}` }); continue; }
    if (move.action === 'wait' && move.reason === 'budget') { skipped.push({ id: view.id, why: 'waiting for budget' }); continue; }
    // A campaign sleeping until its next check is skipped, so the next one with work gets the push.
    if (view.next_move && view.next_move.action === 'wait' && Date.now() < view.next_move.wake_at) { skipped.push({ id: view.id, why: `next check at ${new Date(view.next_move.wake_at).toISOString()}` }); continue; }
    const holder = ctx.campaignHome ? liveHolder(ctx.campaignHome, view.id) : null;
    if (holder) { skipped.push({ id: view.id, why: `another run drives it (pid ${holder.pid})` }); continue; }
    ready.push({ view, schedule });
  }
  // Take turns: the ready campaign pushed longest ago goes first, so one campaign with
  // endless work cannot starve the rest. Never-pushed ones keep list order.
  const turns = readTickTurns(ctx.campaignHome);
  ready.sort((a, b) => (turns[a.view.id] || 0) - (turns[b.view.id] || 0));
  if (ready.length) {
    const { view, schedule } = ready[0];
    if (schedule) {
      schedules.markFired(ctx.campaignHome, view.id, schedule, now());
      if (!readFlag(args, '--max-steps', '')) maxSteps = schedule.steps;
    }
    writeTickTurn(ctx.campaignHome, view.id, now());
    pick = view;
  }
  if (!pick) {
    const why = skipped.length ? skipped.map((s) => `${s.id}: ${s.why}`).join('; ') : 'every campaign here is done, paused, or out of money';
    ctx.out(`nothing to advance: ${why}`, { ok: true, picked: null, skipped });
    return 0;
  }
  if (!ctx.asJson) console.log(`advancing ${pick.id} (up to ${maxSteps} steps)${skipped.length ? `; skipped ${skipped.map((s) => s.id).join(', ')}` : ''}`);
  // One mission at a time unless asked: nobody is watching overnight, and missions
  // in one folder can write the same files.
  const passthrough = ['--parallel', readFlag(args, '--parallel', '') || '1'];
  for (const flag of ['--runner', '--max-ticks', '--mission-minutes']) {
    const value = readFlag(args, flag, '');
    if (value) passthrough.push(flag, value);
  }
  return cmdLoop(['run', pick.id, '--max-steps', String(maxSteps), ...passthrough, ...(ctx.asJson ? ['--json'] : [])], ctx, 'run');
}

// One step for every due campaign: a saved wait whose time has come, or work
// with no wait saved. Finished, paused, and broke campaigns are skipped, and so
// is a wait not yet due. Exits 0 when a step fails, so a timer keeps firing;
// each campaign's result is in the summary.
async function cmdWake(args, ctx) {
  const now = (ctx.loopDeps && ctx.loopDeps.now) || Date.now;
  const flags = args.slice(args.indexOf('wake') + 1);
  const woke = [];
  const skipped = [];
  for (const view of listCampaigns(ctx.store)) {
    if (view.error) { skipped.push({ campaign_id: view.id, reason: `cannot be read: ${view.error}` }); continue; }
    const move = decide(view);
    if (move.action === 'none') { skipped.push({ campaign_id: view.id, reason: move.reason }); continue; }
    // A scheduled campaign waits for its time, then gets a whole bounded run,
    // one mission at a time, instead of one step a minute.
    const schedule = schedules.readSchedule(ctx.campaignHome, view.id);
    if (schedule && !schedules.isDue(schedule, now())) {
      skipped.push({ campaign_id: view.id, reason: `scheduled: next run ${schedules.whenText(schedule.next_at)}` });
      continue;
    }
    const saved = view.next_move;
    if (!schedule && saved && saved.action === 'wait' && now() < saved.wake_at) {
      skipped.push({ campaign_id: view.id, reason: `next check at ${new Date(saved.wake_at).toISOString()}` });
      continue;
    }
    // A slot is not used up by a wake that cannot run: it fires when the other run ends.
    const holder = require('../lib/campaign-run-lock').liveHolder(ctx.campaignHome, view.id);
    if (holder) {
      skipped.push({ campaign_id: view.id, reason: `another run drives it (pid ${holder.pid})` });
      continue;
    }
    if (schedule) schedules.markFired(ctx.campaignHome, view.id, schedule, now());
    const loopArgs = schedule
      ? ['run', view.id, '--max-steps', String(schedule.steps), '--parallel', '1', ...flags]
      : ['step', view.id, ...flags];
    let step = null;
    let code;
    try {
      code = await cmdLoop(loopArgs, {
        ...ctx,
        out: (text, data) => { step = data; },
        fail: (error, failCode = 2) => { step = { ok: false, error }; return failCode; },
      }, schedule ? 'run' : 'step');
    } catch (err) {
      code = 1;
      step = { ok: false, error: err.message };
    }
    const { campaign, next, ...result } = step || {};
    woke.push({ campaign_id: view.id, ...result, ...(schedule ? { scheduled: true } : {}), ok: code === 0 && result.ok !== false });
  }
  const said = (w) => {
    if (!w.ok) return `failed: ${w.error || w.reason}`;
    if (w.scheduled) return `ran on schedule, ${w.steps} step${w.steps === 1 ? '' : 's'}: ${w.reason}`;
    return w.stop ? `stopped: ${w.reason}` : `did: ${w.did}`;
  };
  const lines = [
    ...woke.map((w) => `${w.campaign_id}  ${said(w)}`),
    ...skipped.map((s) => `${s.campaign_id}  skipped: ${s.reason}`),
  ];
  const head = `woke ${woke.length} campaign${woke.length === 1 ? '' : 's'}, skipped ${skipped.length}`;
  ctx.out([head, ...lines].join('\n'), { ok: true, action: 'campaign_wake', at: new Date(now()).toISOString(), woke, skipped });
  return 0;
}

// A person's standing yes: the campaign starts on its own at set times until
// its budget is spent. Agents may remove a schedule but never set one.
function cmdSchedule(args, ctx) {
  const now = (ctx.loopDeps && ctx.loopDeps.now) || Date.now;
  const id = positionals(args)[1];
  if (!id) {
    const rows = listCampaigns(ctx.store).filter((view) => !view.error)
      .map((view) => ({ view, schedule: schedules.readSchedule(ctx.campaignHome, view.id) }))
      .filter((row) => row.schedule);
    const text = rows.length ? rows.map((row) => `${row.view.id}  ${schedules.describe(row.schedule)}`).join('\n') : 'no campaign here has a schedule';
    ctx.out(text, { ok: true, schedules: rows.map((row) => row.schedule) });
    return 0;
  }
  const { view, error } = requireCampaign(ctx, id);
  if (error !== undefined) return error;
  if (args.includes('--off')) {
    const removed = schedules.removeSchedule(ctx.campaignHome, view.id);
    ctx.out(removed ? `${view.id} no longer runs on a schedule` : `${view.id} had no schedule`, { ok: true, removed });
    return 0;
  }
  const every = readFlag(args, '--every', '');
  if (!every) {
    const schedule = schedules.readSchedule(ctx.campaignHome, view.id);
    ctx.out(schedule ? `${view.id}  ${schedules.describe(schedule)}` : `${view.id} has no schedule. Set one: atris campaign schedule ${view.id} --every "weekdays 09:00"`, { ok: true, schedule });
    return 0;
  }
  if (!isHumanActor(ctx.actor)) return ctx.fail('a schedule starts work with nobody watching, so only a person can set one. Ask them: atris campaign ask <id> "Run this every ...?"');
  if (view.state === 'done') return ctx.fail(`${view.id} is done; a schedule would never run`);
  if (noLimit(view)) return ctx.fail(`${view.id} has no budget, and a schedule runs with nobody watching. Start it with --budget, then schedule it`);
  const parsed = schedules.parseEvery(every);
  if (parsed.error) return ctx.fail(parsed.error);
  const stepsFlag = readFlag(args, '--steps', '');
  const steps = stepsFlag ? Math.floor(Number(stepsFlag)) : schedules.DEFAULT_STEPS;
  if (!(steps >= 1)) return ctx.fail('--steps must be a whole number, 1 or more');
  const schedule = schedules.saveSchedule(ctx.campaignHome, view.id, { every: parsed.every, rule: parsed.rule, steps, by: ctx.actor, now: now() });
  const left = `stops on its own when the ${money(view.budget.available)} left is spent`;
  const fires = 'atris campaign keep --install starts it on time here; the overnight heartbeat (atris pulse) also fires it';
  ctx.out(`${view.id} runs ${schedules.describe(schedule)}. It ${left}.\n${fires}`, { ok: true, schedule });
  return 0;
}

// A one-minute timer that runs `atris campaign wake` for this checkout.
function cmdKeep(args, ctx) {
  const { installKeep, planKeep, removeKeep } = require('../lib/campaign-keep');
  const install = args.includes('--install');
  if (install === args.includes('--remove')) return ctx.fail('say which: atris campaign keep --install|--remove [--dry-run]');
  const keepDeps = ctx.keepDeps || {};
  const plan = planKeep({ root: process.cwd(), home: ctx.campaignHome, atrisBin: path.resolve(__dirname, '..', 'bin', 'atris.js'), ...(keepDeps.plan || {}) });
  const action = install ? 'keep_install' : 'keep_remove';
  const where = plan.kind === 'launchd' ? plan.file : 'your crontab';
  const describe = `a ${plan.kind} timer that runs every minute:\n  ${plan.command}\n  in ${plan.root}\n  at ${where}\n  log ${plan.log_path}`;
  if (args.includes('--dry-run')) {
    ctx.out(`would ${install ? 'install' : 'remove'} ${describe}`, { ok: true, action, dry_run: true, plan });
    return 0;
  }
  const result = (install ? installKeep : removeKeep)(plan, keepDeps);
  if (!result.ok) return ctx.fail(result.error, 1);
  const done = install ? `installed ${describe}` : (result.removed ? `removed the timer at ${where}` : 'no timer was installed for this checkout');
  ctx.out(done, { ok: true, action, ...result, plan });
  return 0;
}

const VERBS = {
  wake: cmdWake, keep: cmdKeep, schedule: cmdSchedule,
  start: cmdStart, show: cmdShow, judge: cmdJudge, guard: cmdGuard, seat: cmdSeat, lead: cmdLead, bet: cmdBet, budget: cmdBudget,
  pause: cmdPause, resume: cmdResume, stop: cmdStop, event: cmdEvent,
  ask: cmdAsk, answer: cmdAnswer, 'set-judge': cmdSetJudge, sync: cmdSync, 'cloud-run': cmdCloudRun,
  rsi: cmdRsi, learn: cmdRsi,
  run: (args, ctx) => cmdLoop(args, ctx, 'run'),
  tick: cmdTick,
  step: (args, ctx) => cmdLoop(args, ctx, 'step'),
  propose: (args, ctx) => cmdLoop(args, ctx, 'propose'),
  // atris campaign new "<goal>": the owner's engine drafts a judge that fails today (lib/campaign-new.js).
  new: (args, ctx) => require('../lib/campaign-new').draftAndStart(args, ctx, { start: cmdStart, goal: positionals(args)[1], ask: ctx.loopDeps && ctx.loopDeps.ask, confirm: ctx.loopDeps && ctx.loopDeps.confirm }),
  export: (args, ctx) => require('../lib/campaign-trace').exportTrace(args, ctx),
  features: (args, ctx) => {
    ctx.out(`this atris CLI can: ${CLOUD_FEATURES.join(', ')}`, { ok: true, features: CLOUD_FEATURES });
    return 0;
  },
};

function campaignCommand(args = [], deps = {}) {
  // Taken out of the environment before anything else runs (lib/campaign-sync.js).
  const campaignToken = takeCampaignToken(deps.env || process.env);
  if (campaignToken) deps = { ...deps, cloud: { ...(deps.cloud || {}), campaignToken } };
  if (!deps.store) moveToCheckoutRoot(args.includes('--json'));
  const verb = positionals(args)[0];
  if (verb === 'help' || args.includes('--help') || args.includes('-h')) {
    printHelp();
    return 0;
  }
  const ctx = makeContext(args, deps);
  ctx.campaignHome = deps.campaignHome || campaignHome(ctx.store);
  if (ctx.forgedHuman) return ctx.fail('--as cannot name a person; a person runs atris in their own terminal (or sets ATRIS_HUMAN=1)');
  if (!verb || verb === 'list') {
    const all = listCampaigns(ctx.store);
    const views = all.filter((view) => !view.error);
    const unreadable = all.filter((view) => view.error);
    const notes = unreadable.map((view) => `${view.id}  cannot be read (${view.error})`);
    ctx.out([renderList(views), ...notes].filter(Boolean).join('\n'), { ok: true, campaigns: views.map((view) => ({ ...view, next: decide(view) })), unreadable });
    return 0;
  }
  const handler = VERBS[verb];
  if (handler) return handler(args, ctx);
  // A sentence where the verb goes is a title: it starts a campaign with the
  // same flags as start. One word is more likely a mistyped verb, so it is not.
  // With no --judge, the owner's engine drafts one first, as campaign new does.
  if (/\s/.test(verb.trim())) return args.includes('--judge') ? cmdStart(['start', ...args], ctx) : VERBS.new(['new', ...args], ctx);
  return ctx.fail(`unknown verb ${verb}. Verbs: ${Object.keys(VERBS).join(', ')}. To start a campaign, write the goal as a sentence: atris campaign "<goal>" [--judge "<cmd>"]`);
}

// A goal sentence said to a member in chat: "start a campaign to <goal>",
// "run a campaign for <goal>", "campaign: <goal>". Returns the goal, or ''
// when the words ask for no campaign.
const CHAT_GOAL = /^\s*(?:please\s+|can\s+you\s+|could\s+you\s+)?(?:(?:start|run|begin|open|lead|set\s+up|kick\s+off)\s+(?:me\s+)?a\s+(?:new\s+)?campaign|(?:new\s+)?campaign)\s*(?:[:,-]\s*|\s+(?:to|for|on|that|so\s+that|until)\s+)(\S[\s\S]*)$/i;

function goalFromChat(words) {
  const match = CHAT_GOAL.exec(String(words || '').replace(/\s+/g, ' '));
  return match ? match[1].trim().replace(/[.!?]+$/, '') : '';
}

// The member takes the goal, drafts a judge that fails today on its own
// engine, and starts the campaign with itself as lead. Nothing runs yet: the
// campaign waits on the feed for the person to watch, talk to or run.
// Returns null when the words ask for no campaign, else { goal, id, code }.
async function campaignFromChat(member, words, deps = {}) {
  const goal = goalFromChat(words);
  if (!goal) return null;
  let store = deps.store;
  if (!store) {
    moveToCheckoutRoot(false);
    store = openCampaignStore(process.cwd());
  }
  const before = new Set(store.campaignIds());
  const code = await campaignCommand(['new', goal, '--lead', member, '--as', member, '--yes'], { ...deps, store });
  const id = store.campaignIds().find((known) => !before.has(known)) || null;
  if (code === 0 && id) {
    console.log(`\n${member} leads it. Watch it: atris feed cards`);
    console.log(`Talk to ${member} about it: atris feed talk campaign:${id} "<your words>"`);
    console.log(`Start the work: atris campaign run ${id}`);
  }
  return { goal, id, code };
}

module.exports = { campaignCommand, campaignFromChat, goalFromChat, renderShow, runJudgeCommand };
