'use strict';

const { businessDay } = require('./cadence-block');

// A team's own computer is the bridge to networks. A shared computer is
// never evidence that this account belongs to its business.
const { parseArgs, resolveBusiness } = require('./business-target');
const { withApi, Refusal, list, line, quote, named, only, piece, isPiece, STATUS } = require('./network-api');
const feed = require('./feed-core');
const { workspaceRoot } = require('./workspace-root');
const { feedScopeKey } = require('./feed-digest');

const usage = 'atris element business [team] [--propose <member>] [--watch] [--json]';
const validKey = key => typeof key === 'string' && isPiece(key);

const { connections } = require('./business-networks');

function printBrief(api, brief) {
  const { business, purpose, move, networks, proposal } = brief;
  api.out(line(business.name) + ' · team computer ' + (STATUS[business.status] || 'status unknown'));
  api.out(purpose ? 'what we do\n' + quote(purpose) : 'set a business goal on the dashboard.');
  if (move) {
    api.out('next\n' + quote(move.title));
    if (move.why) api.out('why\n' + quote(move.why));
    if (move.done_when) api.out('done when\n' + quote(move.done_when));
  }
  if (brief.waiting_for === 'inbox_space') api.out('review pending ideas to make room. checking again in an hour.');
  if (brief.waiting_for === 'plan_revision') api.out('shorten the plan or use plain words. checking again in an hour.');
  if (brief.draft_paused) api.out('today’s draft is paused until the original plan returns.');
  if (brief.idle) api.out('no priority yet. checking again in an hour.');
  if (brief.decisions.length) {
    api.out('waiting for you');
    for (const title of brief.decisions) api.out(quote(title));
  }
  if (!networks) api.out('network membership unavailable.');
  else if (!networks.length) {
    api.out('this computer has no network. choose one with atris network.');
    api.out('for visibility only, use atris network add <network> ' + business.id + ' --everyone see');
  } else {
    api.out('your business computer connects to networks. groups show your own membership.');
    for (const n of networks) {
      const state = n.state === 'in' ? 'connected' : n.state === 'waiting' ? 'awaiting approval' : n.state === 'paused' ? 'paused' : 'unknown';
      api.out(quote(n.name + ' · ' + state));
      if (n.state !== 'in') continue;
      if (!n.groups) api.out('    groups unavailable');
      else if (!n.groups.length) api.out('    no visible groups');
      else for (const g of n.groups) api.out(quote(g.name + (g.joined ? ' · you joined' : ' · not a member'), '    '));
    }
  }
  if (proposal) {
    api.out(proposal.created ? 'review the new proposal in element.' : 'today’s proposal · ' + line(proposal.state));
    api.out(quote(proposal.title));
    api.out(quote(proposal.body));
    if (proposal.approval_warning) api.out(proposal.approval_warning);
    if (proposal.owner_mismatch) api.out(proposal.owner
      ? 'already assigned to @' + line(proposal.owner) + '. no new assignment was made.'
      : 'the earlier proposal has no available teammate. review the card in element.');
    if (proposal.changed && !brief.draft_paused) api.out('the brief or proposal changed. review the current card in element.');
    if (proposal.result) {
      api.out(proposal.result.waiting ? 'ready for review' : 'result · ' + proposal.result.state);
      api.out(quote(proposal.result.summary));
      api.out(proposal.result.verified ? 'checks passed' : 'no passing evidence confirmed');
    }
    if (!proposal.changed && proposal.waiting && proposal.stamp) api.out('after review, run atris element approve ' + proposal.id + ' --seen ' + proposal.stamp);
  }
}

async function business(args, { cwd, env, deps, expectedPlan, expectedRoom, store }) {
  const { pos, flags, error } = parseArgs(args, { values: ['propose'], switches: ['watch'] });
  if (flags.propose) store ||= feed._internal.taskStoreGuard(env);
  // A named, read-only lookup can run outside a linked project. Every draft
  // and folder-based read belongs to the workspace where the command began.
  const explicit = pos[0] ?? flags.business;
  const folder = (flags.propose || explicit == null) && !flags.help ? workspaceRoot(cwd) : null;
  const initialRoom = expectedRoom ?? (folder && feedScopeKey(folder));
  let changed = false;
  function checkWorkspace() {
    if (folder && (changed || initialRoom === null || workspaceRoot(cwd) !== folder || feedScopeKey(folder) !== initialRoom)) {
      // Optional network lookups can catch a refusal. Stop the whole watch even if the link returns.
      changed = true;
      throw new Refusal('the business or workspace changed. reopen the original folder and start again.', { status: 409 });
    }
  }
  let pinnedId, viewer;
  // A watch can span token renewals. Pin the account between passes and
  // require the exact credential throughout each individual read.
  function verifySession(token) {
    checkWorkspace();
    const auth = require('../utils/auth');
    const active = deps.token || deps.ensureCredentials
      ? { token: deps.token || token } : auth.readActiveCredentials();
    const account = auth.accountOf(active);
    const identity = account ? 'account:' + account : 'token:' + token;
    if (active?.token !== token || (viewer && viewer !== identity)) {
      throw new Refusal('your sign-in changed. reopen the business brief.', { status: 401, error: 'session_changed' });
    }
    viewer = identity;
  }
  let outcome;
  const check = async api => {
    if (flags.help) { api.out(usage); return 0; }
    if (error || pos.length > 1 || (pos.length && flags.business)) throw new Refusal(error || usage);
    checkWorkspace();
    const local = resolveBusiness({}, { ...deps, cwd });
    // A saved link identifies one team. Only a person naming a team can
    // select it by name or slug.
    const target = explicit == null ? local?.id : line(explicit);
    if (!target) throw new Refusal('name your business or run this in its folder.', { next: usage });
    const teams = list((await api.call('GET', '/computers')).computers).filter(c => c.kind === 'team' && validKey(c.id));
    const team = teams.find(c => c.id === target) || (explicit != null && only(target, named(target, teams, ['name', 'slug']), {
      show: c => line(c.name) + ' (' + c.id + ')', next: 'use the team id',
    }));
    if (!team) throw new Refusal('no matching team computer.', { next: 'atris computer list' });
    if (teams.filter(c => c.id === team.id).length !== 1) {
      throw new Refusal('more than one team has this id. refresh the computer list.', { status: 409 });
    }
    if (pinnedId && team.id !== pinnedId) throw new Refusal('the linked business changed. restart the watch.');
    pinnedId = team.id;
    const root = flags.propose && feed.projectRoot(cwd);
    if (root && local?.id !== team.id) {
      throw new Refusal('open this team’s linked project before proposing work.');
    }
    function checkLink() {
      api.checkSession();
      if (!root && explicit != null) return;
      const matches = dir => resolveBusiness({}, { ...deps, cwd: dir })?.id === team.id;
      if (!matches(cwd) || (root && (feed.projectRoot(cwd) !== root || !matches(root)))) {
        throw new Refusal('the linked business changed. reload the brief in the correct folder.', { status: 409 });
      }
    }
    checkLink();
    const [story, networks] = await Promise.all([
      api.call('GET', '/business/' + piece(team.id, 'business') + '/story'),
      connections(api, team),
    ]);
    checkLink();
    const first = list(story.moves)[0];
    const move = first && line(first.title) ? {
      title: line(first.title), why: line(first.why), done_when: line(first.done_when),
    } : null;
    // The same words can refer to a different task or goal. Include the
    // server's references in both plan keys, without adding them to instructions.
    if (move) {
      for (const field of ['kind', 'task_id', 'goal_id']) {
        const value = first[field];
        if (value == null) continue;
        if (!(typeof value === 'string' && value.trim()) && !Number.isSafeInteger(value)) {
          throw new Refusal('the business plan has an invalid reference. refresh the brief.', { status: 409 });
        }
        move[field] = value;
      }
    }
    const brief = {
      business: { id: team.id, name: line(team.name), status: team.status },
      day: story.day, purpose: line(story.purpose), move, networks,
      decisions: list(story.decisions).map(d => line(d.title)).filter(Boolean),
    };
    if (expectedPlan !== undefined && expectedPlan !== planKey(brief)) {
      throw new Refusal('the business plan changed. refresh the brief before proposing.', { status: 409 });
    }
    function updateProposal(write) {
      return feed._internal.withQueueLock(root, () => {
        checkLink();
        store.check();
        const saved = write();
        store.expected();
        return saved;
      }, { lockName: 'business-proposal.lock' });
    }
    if (root && flags.watch && !move) {
      brief.idle = true;
      // An omitted or malformed list is not evidence that a move was withdrawn.
      const slot = businessDay(team.id, story.day);
      if (slot && Array.isArray(story.moves) && !story.moves.length && store.expected()) {
        brief.draft_paused = updateProposal(() => feed._internal.pauseBusinessDraft(root, slot));
      }
    } else if (root) {
      const slot = businessDay(team.id, story.day);
      if (!move || !slot) throw new Refusal('no dated move to propose today.');
      // Keep network content out of task instructions. A review is local,
      // separate from permission to send, spend, publish or share anything.
      const title = 'Private draft · ' + move.title.slice(0, 170);
      const propose = () => feed.proposeCard(root, {
        as: flags.propose, env, businessDay: slot, businessPlan: planKey({ business: brief.business, move }),
        title,
        why: 'Use local records to prepare a draft and show where to check it.',
        body: feed._internal.privateDraftBody([move.title, move.why, move.done_when && 'Done when ' + move.done_when].filter(Boolean).join('\n')),
      });
      const result = updateProposal(() => {
        try {
          return propose();
        } catch (err) {
          // A replacement can fail validation before it reaches the old draft.
          // Pause that draft under the same lock without saving truncated text.
          if (!flags.watch || !(err instanceof feed.FeedError)) throw err;
          if (err.status === 429) brief.waiting_for = 'inbox_space';
          else if (err.status === 400 && ['title', 'body'].includes(err.field)) {
            brief.waiting_for = 'plan_revision';
            if (store.expected()) brief.draft_paused = feed._internal.pauseBusinessDraft(root, slot);
          } else throw err;
        }
      });
      if (result?.draftPaused) brief.draft_paused = true;
      const card = result?.card;
      const requested = feed._internal.slugOf(flags.propose).trim();
      const owner = result?.created ? requested : result?.owner;
      const mismatch = requested !== owner;
      const changed = Boolean(result?.planChanged) || (card && line(card.title) !== title);
      if (card) brief.proposal = {
        owner, owner_mismatch: mismatch,
        ...(card.approval_warning ? { approval_warning: card.approval_warning } : {}),
        created: result.created, id: card.id, title: line(card.title), body: line(card.body),
        state: result.draftPaused ? 'paused' : result.result?.needs_decision ? 'in review' : card.decision?.choice === 'dismiss' ? 'dismissed'
          : card.run?.status === 'queued' ? 'queued' : card.state,
        stamp: mismatch || changed ? null : card.stamp, waiting: card.needs_decision, changed,
        result: result.result ? {
          id: result.result.id, state: result.result.state, waiting: result.result.needs_decision,
          summary: line(result.result.body || result.result.title),
          verified: result.result.proof?.status === 'verified',
        } : null,
      };
    }
    if (brief.draft_paused) {
      outcome = brief.idle ? 'draft_paused' : brief.waiting_for === 'plan_revision' ? 'draft_revision' : 'draft_changed';
    } else {
      outcome = brief.waiting_for || (brief.idle ? 'idle' : brief.proposal?.created ? 'proposed' : 'watching');
    }
    if (api.json) api.out(JSON.stringify(brief));
    else printBrief(api, brief);
    return 0;
  };
  // Foreground only. Retry temporary read failures, never a refused write.
  const wait = deps.waitForBusinessCheck || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const watch = flags.watch && folder && initialRoom
    ? require('./element-watch').startWatch(folder, initialRoom, flags.propose, env) : null;
  try {
    let failures = 0;
    for (;;) {
      watch?.update('checking');
      let retry = false;
      const code = await withApi(deps, flags.json, async api => {
        try { return await check(api); }
        catch (err) {
          retry = err instanceof Refusal && (err.error === 'no_answer' || err.status === 429 || err.status >= 500);
          throw err;
        }
      }, verifySession);
      if (!flags.watch || flags.help || (code && !retry)) return code;
      failures = retry ? failures + 1 : 0;
      const minutes = retry ? Math.min(15, 2 ** (failures - 1)) : 60;
      watch?.update(retry ? 'retry' : outcome, minutes * 60000);
      if (await wait(minutes * 60000) === false) return code;
    }
  } finally {
    watch?.close();
  }
}

function planKey({ business, day, move }) {
  return require('node:crypto').createHash('sha256')
    .update(JSON.stringify([business.id, day, move])).digest('hex');
}

module.exports = { business, planKey };
