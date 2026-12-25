'use strict';

const INTENTS = Object.freeze([
  Object.freeze({
    id: 'next_work',
    say: Object.freeze(['what should i do next', 'what is next', 'pick the next thing', 'what do we do now', 'what is left to do']),
    do: 'atris next',
    plain: 'your agent picks the most useful next step and starts it.',
    offer: 'boot_empty',
  }),
  Object.freeze({
    id: 'prioritize_work',
    say: Object.freeze(['whats the most important work to work on', 'what should we work on next', 'what is the highest priority work', 'help me choose what to work on']),
    do: 'atris task next --json',
    plain: 'your agent reads the current goal, existing parts and recent evidence before recommending the next work.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'keep_going',
    say: Object.freeze(['keep going while i\'m away', 'run overnight', 'finish this', 'keep working without me']),
    do: 'atris spaceship',
    plain: 'your agent keeps working for a few hours and sends updates.',
    offer: 'boot_empty',
    confirm: true,
  }),
  Object.freeze({
    id: 'improve_one_thing',
    say: Object.freeze(['make it better', 'make it faster', 'ship one thing', 'improve this', 'find one useful improvement']),
    do: 'atris improve tick',
    plain: 'your agent finds one useful improvement, makes it, and checks the result.',
    offer: 'after_landing',
  }),
  Object.freeze({
    id: 'clean_up',
    say: Object.freeze(['clean this up', 'it is messy', 'organize this project', 'tidy the loose ends']),
    do: 'atris clean',
    plain: 'your agent finds stale or messy project files and cleans up the safe ones.',
    offer: 'after_landing',
  }),
  Object.freeze({
    id: 'find_or_explain',
    say: Object.freeze(['where is x', 'how does x work', 'where does this live', 'show me where this lives', 'explain this code']),
    do: 'read atris/MAP.md',
    plain: 'your agent reads the project map and points you to the exact files.',
    offer: 'always',
    file: true,
  }),
  Object.freeze({
    id: 'remember_this',
    say: Object.freeze(['remember this', 'save this', 'do not lose this', 'keep this for later']),
    do: 'atris later "<their words>"',
    plain: 'your agent saves this as a note for later.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'schedule_work',
    say: Object.freeze(['every day', 'every morning', 'on a schedule', 'run this regularly']),
    do: 'atris loop',
    plain: 'your agent sets up repeated work on the schedule you describe.',
    offer: 'always',
    confirm: true,
  }),
  Object.freeze({
    id: 'build_an_idea',
    say: Object.freeze(['i want to build x', 'here is an idea', 'can we make x', 'turn this idea into something', 'fix this bug']),
    do: 'atris wish "<their words>"',
    plain: 'your agent turns the idea into a clear job and starts once any gaps are answered.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'run_a_campaign',
    say: Object.freeze(['run a campaign', 'long goal', 'work on this until the check passes', 'big goal with a budget']),
    do: 'atris campaign new "<their words>"',
    plain: 'your agent writes a check that fails today, shows it to you, then works the goal under a budget until the check passes.',
    offer: 'always',
    confirm: true,
  }),
  Object.freeze({
    id: 'catch_up',
    say: Object.freeze(['catch me up', 'what happened', 'what landed', 'show me recent progress', 'what did my agent do today']),
    do: 'atris recap',
    plain: 'your agent summarizes what changed and what still needs attention.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'check_the_work',
    say: Object.freeze(['is this done', 'is it safe', 'check it', 'review this work', 'can i trust this', 'review my code']),
    do: 'atris review',
    plain: 'your agent checks the work, names any risks, and reports whether it is ready.',
    offer: 'after_landing',
  }),
  Object.freeze({
    id: 'land_change',
    say: Object.freeze(['land my change', 'merge this change', 'push this to master', 'ship this change']),
    do: 'atris check --push',
    plain: 'your agent runs the checks this change needs, then pushes it, or holds it for review when it is risky.',
    offer: 'after_landing',
    confirm: true,
  }),
  Object.freeze({
    id: 'test_change',
    say: Object.freeze(['run the tests', 'test my change', 'which tests do i need', 'will this change break anything']),
    do: 'atris check',
    plain: 'your agent runs only the tests this change can affect and saves the result.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'who_else_is_changing_it',
    say: Object.freeze(['who else is changing this file', 'which pull request touches this file', 'which pr touches this', 'is anyone else working on this file']),
    do: 'atris worktree status --files <path>',
    plain: 'your agent lists the open pull requests that already change those files.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'start_own_copy',
    say: Object.freeze(['start a work copy', 'make a separate copy', 'start a new branch', 'work without clashing']),
    do: 'atris worktree start --agent <name> --task "<their words>"',
    plain: 'your agent gets its own copy of the project so nobody else\'s edits get in the way.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'use_fewer_credits',
    say: Object.freeze(['use a free model', 'use a cheaper model', 'do not burn credits', 'save credits', 'switch to the fast model']),
    do: 'atris engine atris-fast',
    plain: 'your agent switches this project to the included fast model to spend fewer credits.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'hand_off_work',
    say: Object.freeze(['hand this off', 'have someone else do it', 'delegate this', 'give this to a teammate']),
    do: 'atris task delegate "<their words>" --to <member>',
    plain: 'your agent gives the work to the best available teammate and keeps the handoff visible.',
    offer: 'always',
    confirm: true,
  }),
  Object.freeze({
    id: 'tell_one_member',
    say: Object.freeze(['tell a team member something', 'send a note to one member', 'message one teammate', 'ping a team member']),
    do: 'atris tell <member> "<their words>"',
    plain: 'your agent sends the note to that one member and shows whether it arrived, was seen, or got done.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'show_or_set_up_team',
    say: Object.freeze(['who owns this', 'set up a team', 'who is responsible', 'show me the team']),
    do: 'atris team',
    plain: 'your agent shows who is responsible and helps fill any missing role.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'coordinate_swarm',
    say: Object.freeze(['spin up a swarm', 'run a swarm', 'expand the fleet', 'scale up workers', 'freeze this module']),
    do: 'atris swarm start "<their words>"',
    plain: 'your agent wakes one lead and multiple workers from your team over swarlo and git.',
    offer: 'always',
    confirm: true,
  }),
  Object.freeze({
    id: 'show_roster',
    say: Object.freeze(['who does what', 'show me the roster', 'which model builds', 'what model does review', 'show the lineup']),
    do: 'atris engine roster',
    plain: 'your agent shows which tool and model does each job, like building, review, and search.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'change_roster',
    say: Object.freeze(['use x for y', 'change the builder', 'switch the reviewer', 'make codex review']),
    do: 'atris engine assign <job> <tool> --model <model>',
    plain: 'your agent changes which tool and model does a job in the roster file, then shows the new lineup.',
    offer: 'always',
    confirm: true,
  }),
  Object.freeze({
    id: 'speak_plainly',
    say: Object.freeze(['talk plainer', 'too much jargon', 'use plain english', 'keep it simple']),
    do: 'atris clarity --set voice=plain',
    plain: 'your agent saves your preference for short, plain replies.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'set_goal',
    say: Object.freeze(['our goal is x', 'we are trying to x', 'set the goal', 'keep everyone focused on x']),
    do: 'atris goal set "<their words>"',
    plain: 'your agent saves the goal so future work stays pointed at it.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'show_capabilities',
    say: Object.freeze(['what can you do', 'how can you help', 'show me my options', 'what should i ask for']),
    do: 'atris guide',
    plain: 'your agent shows the things it can handle in words you already use.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'set_up_folder',
    say: Object.freeze(['get started', 'set up this project', 'set up atris here', 'start a new project']),
    do: 'atris init',
    plain: 'atris sets up this folder so your agent knows how to work in it.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'add_a_member',
    say: Object.freeze(['add a team member', 'create a new member', 'add someone to the team']),
    do: 'atris member create <name>',
    plain: 'your agent adds a new member to your team.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'create_a_task',
    say: Object.freeze(['create a task', 'add a new task', 'put this on the task list']),
    do: 'atris task new "<their words>"',
    plain: 'your agent saves this as a task to work on.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'list_tasks',
    say: Object.freeze(['show all my tasks', 'list the tasks', 'what is on the task list']),
    do: 'atris task list',
    plain: 'your agent lists every task and who has it.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'sign_in',
    say: Object.freeze(['sign in', 'log in to my account', 'connect my account']),
    do: 'atris login',
    plain: 'atris opens the sign in page.',
    offer: 'always',
    confirm: true,
  }),
  Object.freeze({
    id: 'update_atris',
    say: Object.freeze(['update atris', 'upgrade atris', 'get the latest version']),
    do: 'atris upgrade',
    plain: 'atris installs its newest version.',
    offer: 'always',
    confirm: true,
  }),
  Object.freeze({
    id: 'check_setup',
    say: Object.freeze(['is my computer set up right', 'check my setup', 'is everything installed']),
    do: 'atris doctor',
    plain: 'atris checks this computer and folder and says what to fix.',
    offer: 'always',
  }),
  Object.freeze({
    id: 'list_commands',
    say: Object.freeze(['show all commands', 'list every command', 'what commands are there']),
    do: 'atris help --all',
    plain: 'atris lists every command.',
    offer: 'always',
  }),
]);

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'can', 'could', 'for', 'i', 'im', 'is', 'it', 'me', 'my',
  'of', 'on', 'please', 'the', 'this', 'to', 'we', 'you', 'your',
]);

function normalizedTokens(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, '')
    .match(/[a-z0-9]+/g) || [];
  return new Set(words.filter((word) => !STOP_WORDS.has(word)));
}

function tokenOverlap(left, right) {
  let overlap = 0;
  for (const token of left) {
    if (right.has(token)) overlap += 1;
  }
  if (!overlap) return { score: 0, strong: false };
  return {
    score: (2 * overlap) / (left.size + right.size),
    // "land my change" shares only "change" with "change the builder". One
    // shared word is a match only when it is all that one side says.
    strong: overlap > 1 || Math.min(left.size, right.size) === 1,
  };
}

const closer = (a, b) => Number(b.strong) - Number(a.strong) || b.score - a.score;

function bestOverlap(tokens, intent) {
  return intent.say.map((phrase) => tokenOverlap(tokens, normalizedTokens(phrase))).sort(closer)[0];
}

function matchIntent(text) {
  const tokens = normalizedTokens(text);
  const ranked = INTENTS
    .map((intent, index) => ({ intent, ...bestOverlap(tokens, intent), index }))
    .sort((left, right) => closer(left, right) || left.index - right.index);

  // A 0.46 F1 threshold needs about half of the meaningful words to overlap.
  // It catches natural additions such as "please make this faster" while
  // refusing requests that share only one generic word with a phrase.
  const threshold = 0.46;
  if (!ranked.length || !ranked[0].strong || ranked[0].score < threshold) {
    return { intent: null, alternatives: ranked.slice(0, 3).map((item) => item.intent) };
  }

  return {
    intent: ranked[0].intent,
    score: Number(ranked[0].score.toFixed(3)),
    alternatives: ranked.slice(1, 3).map((item) => item.intent),
  };
}

module.exports = { INTENTS, matchIntent };
