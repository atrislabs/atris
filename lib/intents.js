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

// Groups of everyday words shared by several cues below.
const G = {
  WORK: 'job|work|task|project|piece|part|one|it|this|that|thing|stuff|ticket',
  CHANGE: 'change|changes|edit|edits|fix|update|commit|branch|code|version|work|patch|feature|page|screen|it|this|that|them|everything',
  SOMEONE: 'someone|somebody|anyone|anybody|another person|other people|others|other person',
  ROLE: 'designer|developer|dev|writer|reviewer|tester|marketer|researcher|engineer|editor|analyst|support person|teammate|team member|member|coworker|colleague|\\w+ (?:guy|girl|person|lead|agent)',
  HELPER: 'teammate|member|team member|helper|agent|assistant|role|person|specialist|designer|writer|reviewer|tester|marketer|researcher',
  AI: 'codex|claude|cursor|devin|grok|gemini|gpt|opus|sonnet|haiku|composer|opencode|fable|another ai|another model|different ai|different model',
  AIWORD: 'ai|ais|model|models|engine|engines|tool|llm|bot',
  JOB: 'building|build|builder|coding|code|codes|writing|writes|review|reviews|reviewing|reviewer|checking|checks|search|searching|planning|plans|testing',
  JUNK: 'no longer needed|not needed|outdated|old drafts|temp files|junk|clutter|leftover|leftovers|unused|stale|dead code|dead files|duplicates|duplicate|old files|old stuff|old versions|old copies|not used|nobody uses|dont use|dont need|no longer need|never use|garbage|cruft',
  PLACE: 'folder|repo|directory|project|codebase|files|workspace|code|place|here',
  EVERY: 'every|each',
  WHEN: 'day|morning|night|evening|afternoon|week|weekday|weekend|month|hour|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\\d+ (?:minutes|mins|hours|days)|few hours|other day|couple of hours',
  LIST: 'todo|todos|to do|to dos|to do list|todo list|task list|tasks|backlog|list',
  AWAY: 'im gone|im away|im out|im asleep|i sleep|im sleeping|im offline|i am away|i am gone|im at|im in|im on|im busy|im not here|until i get back|till i get back|until im back|till im back|while i',
  COST: 'credits|credit|tokens|money|cost|costs|spend|spending|usage|bill',
};

// What people say when they mean each action. "a|b" is any of those, "a > b" is
// a then b within a few words, "a & b" is both in any order. A cue in `sure` is
// rare enough to decide alone, `likely` needs support, `hint` only tips a tie.
const CUES = {
  next_work: {
    sure: ['what > should|do|can > tackle|do|start|work on > now|next', 'whats next', 'what is next', 'whats up next', 'what now', 'now what', 'next thing|next step|next task > go|start|begin|do it|please', 'pick|choose|grab|find > something|anything|whatever|one > go|start|begin|do|get going|run with', 'get going|get started|get to work|crack on|start > on > whatever|something|anything|next', 'whatever > matters most|makes sense|is most useful|you think|needs doing|comes next', 'do > something useful|the next thing|whatever is next', 'start|do|take|pick up|grab > next one|next thing|next task|next item|next job|next step', 'you pick|you choose|your call|you decide|surprise me > start|go|do'],
    likely: ['whats left', 'pick something', 'dont care what|dont mind what', 'move on to|onto the next'],
  },
  prioritize_work: {
    sure: ['if you could only|if we could only|if i could only|if you had to > fix|do|pick|choose|finish|one', 'better to > or', 'out of|of all > which|what|matters', 'which|what > matters|counts > most', 'where should|where do i|where do we > energy|time|effort|focus|attention', 'what|which > worth > doing|my time|fixing|building', 'or > first|more important|more urgent|matter more', 'most important|matters most|highest priority|top priority|biggest priority|most urgent|biggest impact|best use of > work|thing|today|week|month|now|first|right|time|priority', 'what|which|tell me|help me > most important|matters most|most urgent|biggest impact|top priority|highest priority', 'which|what > tackle|do|work on|start with|focus on|prioritize|fix|build|finish|come|go|comes|goes > first', 'should i|should we > or > first', 'what would you|what do you think we should|where would you > work on|do|focus|start|tackle|prioritize', 'what should > focus on|prioritize|work on', 'help me > prioritize|decide what|choose what|pick what|figure out what', 'what order|in what order|rank'],
    likely: ['prioritize', 'before you|dont start > tell me|just tell me', 'do first|worth doing', 'where should > focus|start'],
  },
  keep_going: {
    sure: ['calling it a night|calling it a day|done for the day|going to bed|heading out|good night|goodnight & keep|continue|carry on|dont stop', 'dont wait|no need to wait > for me', 'keep > making progress|moving|pushing > and|while|until|till|all', 'continue|keep > through|all|over > weekend|night|day|afternoon|evening', 'keep at it|keep working|keep going|keep on|carry on|continue|dont stop|stay on > until i|till i|while im|when im|while i', 'keep|carry on|continue|dont stop|keep on|work|stay on it|plug away > overnight|all night|all day|all afternoon|all weekend|through the night|until morning|till morning|without me|for a few hours|for the next few hours|for hours|by yourself|on your own', 'keep going|keep working|keep building|carry on|continue|dont stop|keep at it|keep plugging|work|keep it going > ${AWAY}', 'going to bed|heading to bed|off to bed|going to sleep|heading out|stepping out|stepping away|logging off|signing off|going out|be away|be offline|leaving & keep|carry on|continue|dont stop|work on|working|finish'],
    likely: ['keep going|keep working|dont stop|carry on|keep building', 'overnight|while i sleep'],
    hint: ['text me|ping me|send me updates|progress updates'],
  },
  improve_one_thing: {
    sure: ['small|little|easy|simple|one > way|ways|thing|spot|place > better|nicer|improve|easier|smoother', 'speed > up', 'loads slowly|loading slowly|is slow|too slow|feels slow|so slow|sluggish > $|make|fix|can|speed|help|please|and', 'find|pick|choose|fix|improve|polish|do|make > one|something|a thing|anything > small|little|useful|better|nicer|improve|polish|rough|annoying|smoother|cleaner|faster', 'one|a|some > small|little|quick|tiny > improvement|win|upgrade|polish|tweak', 'polish > something|a bit|up|one thing', 'make > something|one thing|one part|this|it > better|nicer|faster|smoother|quicker|cleaner', 'quick win'],
    likely: ['improve > app|site|website|project|this|something|it', 'make > better|nicer|faster|smoother', 'surprise me|your choice'],
  },
  clean_up: {
    sure: ['throw away|toss|ditch|bin|trash|wipe|archive > ${JUNK}', '${JUNK} > sort it|sort them|sort this|get rid|remove|delete|clear|clean|tidy', 'clean|clean up|tidy|tidy up|declutter|sort out|organize|organise|clear out|straighten > ${PLACE}|mess|loose ends|${JUNK}', 'get rid of|delete|remove|clear|clear out|throw out|bin|sweep|purge > ${JUNK}', '${PLACE} > mess|messy|disaster|cluttered|chaos|a tip|full of|all over the place|disorganized'],
    likely: ['tidy up|tidy|clean up|cleanup|declutter', '${JUNK} > everywhere|files|around|lying around', 'messy|a mess'],
  },
  find_or_explain: {
    sure: ['which|what > part|bit|piece|section|script|function > of the code|sends|handles|does|makes|controls|decides|runs', 'how > everything|this project|this app|all this|the project|the code|it all > put together|works|fits|organized|laid out|structured|set up', 'what does|whats|what is|explain > \\w+ (?:py|js|ts|json|css|html|csv|md|sh|swift|yml|yaml|txt|php|rb|go|sql)', 'which|what > file|files|folder|part of the code > is|has|have|do i|does|handles|controls|holds|contains|should i|sets|in', 'where > live|lives|stored|kept|defined|located|set|saved|come from|comes from|handled|configured|in the code|in the project|in here', 'where is|wheres|where are|where do i|where can i > code|file|files|page|setting|settings|text|function|logic|change|edit|find|config|screen', 'how does|how do > work|works|fit together|talk to|get calculated|connected', 'walk me through|explain|help me understand|talk me through > code|file|files|part|parts|works|work|project|app|site|page|folder|this|function|system', 'what is|whats|what does > for|do & file|script|folder|function|js|py|csv|json|ts|css|html|module', 'what uses|whats using|who calls'],
    likely: ['where is|wheres|where are|where does|where do', 'how does', 'explain', 'laid out|put together'],
  },
  remember_this: {
    sure: ['^remember|please remember|you should remember|keep in mind|bear in mind|idea for later|thought for later|save for later', 'remember > our|my|your|her|his|their|its|it|when|not', 'note to self|jot this|jot that|jot it|jot down|write this down|write that down|make a note|take a note|note this|note that down|save this thought|save this idea|park this|park that|for future reference', 'dont|do not|never > forget|lose > this|that|about|it|to|the', 'dont let me|so i dont|so we dont|in case i|before i > forget|lose', 'keep|save|hold onto|hold on to|store|stash|remember|park|put > for later|somewhere|in mind|for another day|for next time', 'remember > that|this|to|we|i|the'],
    likely: ['not now|not yet|some day|someday|one day|at some point|eventually|maybe later', 'random thought|quick thought|reminder', 'for later'],
  },
  schedule_work: {
    sure: ['${EVERY} > ${WHEN} & check|run|update|send|do|make|look|fix|review|build|test|post|pull|refresh|clean|back up|backup|write|scan|summarize|report|go|sync|generate|give|tell|please|want', 'daily|nightly|weekly|hourly|monthly|on weekdays|once a day|once a week|twice a day|once a month|at midnight & run|check|update|send|do|make|clean|refresh|build|test|scan|schedule|report', 'schedule|set up|automate > daily|nightly|weekly|recurring|repeat|regular|run|check|job', 'on a schedule|on repeat|on a timer|at regular intervals', 'mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays > run|check|update|do|send'],
    likely: ['${EVERY} > ${WHEN}', 'automatically|without me asking|by itself|regularly'],
  },
  build_an_idea: {
    sure: ['page|site|website|app|form|button|menu|screen|link|links > not showing|isnt showing|not loading|isnt loading|not opening|wont open', 'i want|id like|i would like|i need|we need|want > a|an > app|page|site|website|tool|feature|button|form|screen|dashboard|way|thing|widget|calculator|game|bot|report|script|section|mode', 'can we|could we|can you|could you|lets > have|add|put|make > on|to|for|in > site|website|app|page|checkout|homepage|form|menu', 'add|put > dark mode|to the app|to the site|to the page', 'make|build|create|add|design|code|whip up|put together > me|us|a|an > app|page|site|website|tool|feature|button|form|screen|dashboard|widget|calculator|game|bot|script|section|mode|landing|quiz|gallery|chart|filter|export|search', 'have an idea|had an idea|got an idea|heres an idea|here is an idea|idea for|what if we|what if the|what if it|thinking of building', 'i wish|wish|would be cool|would be nice|would be great|itd be nice|itd be cool|itd be great > could|had|if|would|let|there was', 'can you|could you|can we|could we > build|make it|make that happen|add', 'fix > bug|broken|crash|error|issue', 'customers|users|people|visitors|clients > should be able to|to be able to|can > see|pick|choose|upload|share|book|pay|order|save|sign|send'],
    likely: ['build it|build this|build me|make that happen|make it happen|turn > into', 'broken|crashes|keeps crashing|doesnt work|isnt working|stopped working'],
  },
  run_a_campaign: {
    sure: ['no matter how|however > many|long', 'get|bring|push|raise|cut|reduce > to|under|below|above|over > \\d+ & prove|keep|budget|attempts|tries|whatever it takes|until', 'keep|dont stop|work on|work at|stay on|try|trying > until|till|til > its|it|you|passes|prove|we|there|hits|reaches|under|works|done|every|all|the', 'however > long|many > takes|tries|days|it', 'no matter how > long|many', 'big goal|long goal|long term goal|big one|campaign & budget|limit|prove|proof|measure|keep|until|till|til|days|weeks|run|start', 'measure|measurable|prove|proof & keep|until|till|til|limit|budget'],
    likely: ['budget|spending limit|spend limit|cap', 'under|below|above|over|at least|down to|up to > second|seconds|percent|ms|\\d+', 'prove'],
  },
  catch_up: {
    sure: ['what have|what has|what did > been|get > up to|doing|done', 'anything|whats|what is > new > since|today|lately|with|here|$', 'where did we > leave off|get to|end up|stop', 'while i was > away|out|gone|off|asleep', 'what did you|what have you|what did we|what did the team > done|finished|finish|do|did|get|built|change', 'any|whats > news|new|updates > on|with|since|today|$|from', 'what|anything > did i miss|have i missed|i missed|happened|changed|got done|been done|been happening|been going on|got finished|landed|got shipped', 'catch me up|bring me up to speed|get me up to speed|fill me in|up to speed|status update|quick recap|recap|give me the rundown', 'where > things|we|everything > at|stand|are|up to', 'hows > going|coming along|looking|project|progress', 'how is|how are|how did > going|coming along|things|everything|go last', 'summary|summarize|short version|quick version|rundown|update|overview > today|yesterday|week|done|where|happened|progress|changed|changes|things|weekend|night', 'what have you|what did you|what did the > done|do|get done|finish|been doing|been up to|team|agent', 'show me|any|whats the > progress|latest'],
    likely: ['been away|was away|been offline|was offline|just got back|im back|been gone|was off', 'needs me|need me|waiting on me|stuck on me|needs my attention'],
  },
  check_the_work: {
    sure: ['check|recheck|verify|confirm > your|my|the > work|answer|numbers|page|code|draft', 'did you > actually|really|properly', 'before > boss|client|clients|customers|team|manager > see|sees|show|look|looks', 'look over|double check|doublecheck|go over|look through|sanity check|proofread|inspect|review|second look|once over|second pair of eyes|check over > this|it|what|the|my|that|these|work|code|changes', 'is|are|was|does > ready|good to go|safe|done|finished|correct|solid|secure|ok to|okay to|right > to|or|yet|for|now|$', 'is > actually|really|fully > ready|done|finished|safe|working|fixed', 'can i trust|dont trust|not sure i trust|make sure > this|it|that|is|works|nothing|right|correct', 'anything|something > wrong with|risky|off about|blow up|dodgy|look wrong|i should worry', 'any > problems|mistakes|risks|bugs|red flags|holes > with|in|before'],
    likely: ['before > customers|users|people|anyone|it goes|i send|we send|launch|i show', 'nervous|worried', 'good to go|double check|look over'],
  },
  land_change: {
    sure: ['ship it|merge it|push it|deploy it|publish it|land it|make it live|take it live', 'looks good|looks great|looks lovely|looks fine|looks right|lgtm|im happy with|happy with|all good|love it|approved|good to go|perfect & push|ship|merge|publish|deploy|put it live|send it|send them|go live|release|go ahead|put them live', 'push|merge|ship|land|deploy|publish|release > ${CHANGE}|master|main|live|production|in', 'put|make|take|get|set > live|into production|in production|on the live', 'go live|go ahead and > with|push|publish|send|ship|merge'],
    likely: ['if|as long as|once|when > passes|pass|green|nothing is broken|nothings broken|nothing breaks|checks out'],
  },
  test_change: {
    sure: ['check|see|confirm|make sure > my|the|this > change|changes|edit|edits > still|works|ok|okay|safe', 'still > work|works|pass|passes|passing > after|since|with|now|$', 'make sure|check|see|confirm|verify > didnt|doesnt|did not|wont|havent|hasnt|if > break|broke|broken|mess|messed', 'run|do|try|just > tests|test|checks|test suite|relevant tests', 'did|does|will|would|could|has > break|broke|broken|mess up|messed up|screw up|affect > anything|something|everything|the|any|other', 'test > my|this|the|what|just|only > change|changes|edit|edits|changed|fix|update|part|bit', 'which|what > tests', 'quick test'],
    likely: ['what i|i just|i only|my > changed|edited|touched|edit|change', 'not the whole|not everything|only the > suite|tests|ones|lot'],
  },
  who_else_is_changing_it: {
    sure: ['${SOMEONE}|who|who else|whos > working on|touching|editing|changing|messing with|messing|already on|in the middle of|got open|has open|have open|edited|open on', 'open|any|which > pr|prs|pull request|pull requests > on|touch|touches|touching|for|with|messing|that|the|already|against', 'conflict|conflicts|step on|stepping on|clash|clashing|collide|same file & anyone|anybody|someone|somebody|who|else|check|see if'],
    likely: ['merge conflicts|same file|same files|stepping on each other|step on each others|before i start|before i touch'],
  },
  start_own_copy: {
    sure: ['keep|do|make > your|this|my|the > work|changes|stuff|edits > separate|apart|away from', 'separate|seperate|own|isolated|different|fresh|clean|private|new > copy|checkout|branch|worktree|sandbox|work copy', 'work|do|build|try > off to the side|on the side|separately|seperately|in isolation|somewhere else|in a copy|on a copy|in a branch|on a branch', 'make|start|create|spin up|give me|open|use|cut > branch|worktree|work copy|copy of the project|copy of this|copy to work', 'without|so it doesnt|so you dont|dont want you|so we dont > touching my|messing up|mess up|mix|clash|step on|stepping on|interfering|affecting'],
    likely: ['half finished|in progress > stuff|work|changes|open'],
  },
  use_fewer_credits: {
    sure: ['spend|spending|cost|use > less|too much|too high|down', '${COST} > too high|too much|down|lower|adding up|out of control', 'run|work|running > cheaper|cheap|less expensive', 'cheaper|cheap|less money > please|$', 'go easy|be careful|easy > ${COST}', 'burn|burning|eating|eat|using|use|waste|wasting|spending|spend|blowing|chewing|going|running|run|save|saving|cut|reduce|lower|fewer|less|low on|out of > ${COST}', 'switch|use|go|change|move|swap > cheap|cheaper|cheapest|free|included|less expensive|low cost|lower cost > one|model|ai|option|version|engine|mode|$|for', 'costing|cost|costs|too expensive|pricey > too much|a lot|fortune|cheaper|less|fast|bomb', 'cheaper|cheapest|free > model|ai|engine'],
    likely: ['cheaper|cheap', 'credits'],
  },
  hand_off_work: {
    sure: ['pass|hand|give > to > somebody who|someone who|anyone who|whoever|the team', 'give|pass|hand|assign|send|delegate|handoff|hand off|move > to|over to|off to > ${SOMEONE}|whoever|whichever|teammate|the team|team|best person|right person|${ROLE}', 'delegate|hand this off|hand it off|hand that off|hand off|palm this off', 'someone else|somebody else|another teammate|anyone else > do|handle|take|finish|deal with|pick|take over|to', 'get|have|let|ask|find > someone|somebody|whoever|teammate|another teammate|someone else > do|handle|take|finish|deal with|pick|on'],
    likely: ['whoever|whichever > best|good|free|available', 'dont want to do|dont wanna do|dont have time|off my plate|sick of doing'],
  },
  tell_one_member: {
    sure: ['tell|message|ping|remind|notify > ${ROLE} > that', 'tell|message|msg|ping|let|remind|notify|send|drop|shoot|give|leave|write > the|our|my|one > ${ROLE} > a|an|quick|short|that|know|about|to|not > note|message|heads up|word|nudge|know', 'tell|message|msg|ping|let|remind|notify|dm|inform|ask|update > the|our|my|one > ${ROLE} & that|know|to|about|note|message|we|is|are|not|if|has|have', 'send|pass|leave|drop|give|get|relay > message|note|word|msg|heads up > to|for', 'pass > along|on > to'],
    likely: ['see|saw|seen|read|got > it|the message|my message', 'tell me if|let me know if|let me know when'],
  },
  show_or_set_up_team: {
    sure: ['anyone|anybody|someone|is there > responsible|in charge|looking after|covering|handling', 'put|get|bring|pull > team|crew > together', 'who|whos|whose > in charge|responsible|owns|looks after|takes care of|handles|on my team|on the team|works here|covering|accountable', 'set up|build|make|create|put together|start|show me|show|see|need|want > team|crew|staff', 'who do i have|who is on|whos on|who have i got|who works|do we have > anyone|somebody|someone|team|for me|working|here', 'nobody|no one|noone > is on|covering|owns|responsible|in charge|looking after|handling', 'fill > gaps|roles|missing'],
    likely: ['my team|the team|roles', 'in charge of'],
  },
  coordinate_swarm: {
    sure: ['swarm|fleet', 'bunch of|several|multiple|lots of|many|a few|ten|five|a load of|a team of|group of|more|extra|\\d+ > agents|workers|bots|helpers|ais|people on', 'everyone|everybody|all hands|whole team|whole gang|whole crew|entire team|all the agents|all of them|all my agents > on|at once|working|together|same time|on this', 'in parallel|at the same time|split it up|splitting it|split the work|divide it up & agents|workers|team|everyone|lead|between|helpers|bots', 'one > in charge|running the show|leading|lead|coordinating|calling the shots > rest|others|and|everyone'],
    likely: ['at once|at the same time|in parallel', 'scale up'],
  },
  show_roster: {
    sure: ['which|what > ${AIWORD} > ${JOB}|does what|doing what|using|use|does|for|handles', 'who|whats|what > ${JOB} & ai|model|engine|codex|claude', 'show|see|list|whats > roster|lineup|line up|models|engines'],
    likely: ['what model|which model|which ai|what ai|what engine|which engine'],
  },
  change_roster: {
    sure: ['use|have|make|let|want|switch|rather & ${AI} & from now on|instead|going forward', 'use|have|make|let|put|get|want|rather|prefer|switch|move|swap|give > ${AI} > ${JOB}|do|doing|did|handle|instead|from now on', '${AI} > should|to|do|does|take over|handle > ${JOB} & now on|instead|switch|let|have|should|take over', 'switch|change|swap|move|replace|give > ${JOB} > to|over to|with|from|for > ${AI}', 'change|switch|swap|replace > builder|reviewer|who builds|who reviews|which model|which ai|what model'],
  },
  speak_plainly: {
    sure: ['like|im > not a > programmer|developer|coder|techie|tech person|engineer|computer person', 'not|isnt|dont > techy|technical|speak tech|tech person', 'technical|fancy|big|complicated|geeky|long > words|terms|language|talk', 'shorter|simpler|clearer|plainer|briefer > answers|answer|replies|reply|words|messages|please|explanations', 'in english|get to the point|stop rambling|be brief|be concise|keep it brief|keep it short', 'jargon|plain english|plain words|laymans terms|simple terms|simple words|normal words|everyday words|like im five|like im 5|normal person|dumb it down|less technical|too technical|tech speak|techy|non technical|nerdy', 'answers|replies|messages|explanations|responses > too long|shorter|simpler|short|simple|confusing|long|plain', 'dont|cant|barely > understand|follow|get > you|you say|youre saying|words|what you|half', 'talk|speak|explain|write|reply|answer|keep > simple|simpler|simply|plain|plainly|shorter|short|normal|plainer|briefly|brief'],
    likely: ['from now on', 'too long|too wordy|wordy|waffle|rambling'],
  },
  set_goal: {
    sure: ['want to|trying to|need to|plan to|hoping to|have to > double|triple|grow|hit|reach|halve|increase|raise > by|this|next|before|within|\\d+', 'everything|everyone|all > should|has to|needs to|must > toward|towards|serve|support', 'goal|target|aim|objective|north star|mission > is|are|this|for|should|\\d+|to|now', 'aiming|trying|shooting|pushing|gunning > for|to > \\d+|get|reach|be|have|hit|grow|double|reduce|cut|is|launch|sell', 'we want to|i want to|need to|want > hit|reach|get to|grow to > \\d+|by', 'keep|make sure|stay|get > everyone|everything|everybody|all|focused|work > focused|pointed|aimed|working toward|working towards|aligned|on track|on that|at that'],
    likely: ['by > end of|january|february|march|april|may|june|july|august|september|october|november|december|summer|spring|winter|fall|christmas|easter|next year'],
  },
  show_capabilities: {
    sure: ['what > can|do|could|else can|else could > you|atris|this|i > do|help|ask|handle|good for|good at|offer', 'what are you|what can you|what is this|what is atris|what does atris|what does this thing > good|able|capable|for|do|help', 'how > can|could|do|does > you|this|atris > help', 'what > things|kind|sort|kinds|stuff > ask|do|help|use', 'give me|show me|any > examples|ideas|options > ask|do|can|for|of', 'what am i supposed to|what should i|not sure what to|dont know what to > ask|say|type'],
    likely: ['new here|just installed|just got this|first time|told me to|told me about|never used'],
  },
  set_up_folder: {
    sure: ['new|empty|this|fresh|blank > folder|directory|project|repo > set up|ready|get it|get you|start|started|so you can', 'set up|get|prepare|prep|initialize|initialise|init|start|install > this folder|this project|this repo|new project|new folder|folder|atris here|atris in|ready to work|ready so you can|ready for you|here', 'get|getting > started|set up'],
    likely: ['so you can work', 'from scratch|new project'],
  },
  add_a_member: {
    sure: ['add|need|want|hire|bring|get > another|new|extra|more|someone|somebody > person|people|pair of hands|on the team|to the team|to do|to handle|who can', 'add|create|hire|need|want|like|make|get|bring on|bring in|set up|recruit > new|a|an|another|someone|somebody > ${HELPER} > for|called|named|to|who|whose|that|call|name|on|just|in charge|focused|$', 'new|another|extra > ${HELPER} > call|called|named|name|for|who|on the team', 'add|bring > someone|somebody|${HELPER} > team|to handle|to do|to look after', 'hire > someone|somebody|a|an'],
    hint: ['call it|call him|call her|call them|name it|name her|name him'],
  },
  create_a_task: {
    sure: ['on|to|in > ${LIST} & add|put|stick|write|throw|chuck', 'add|put|stick|pop|write|throw|log|chuck|include|create|get|enter > ${LIST} & to|on|new|task', 'create|make|open|log|file|new|add > task|ticket|todo|to do > to|for|about|that|called|saying|fix|$'],
    likely: ['on|to > the|my|our > list|backlog|todo|to do'],
  },
  list_tasks: {
    sure: ['who|whos > which|what > tasks|task', 'show|list|see|give me|whats|what is|what|read me|pull up|view|which > ${LIST}|open tasks|still to do|left to do|outstanding', 'who > doing|has|working on|got > what|which & list|task|tasks|todo|everything', 'open|outstanding|unfinished|remaining|pending|all > tasks|todos|to dos|items|jobs > are|do|we|i|there|left|$'],
    likely: ['whats|what > outstanding|unfinished|pending'],
  },
  sign_in: {
    sure: ['log|logged|sign|signed|get|let > in|back in|into|out|me in|me back in > account|atris|me|back|in|again|my|$ & log|logged|sign|signed|account|login', 'connect|link|hook up|access|get into > account|atris account', 'login|sign in|log in|log me in|log me back in|sign me in|logged out|signed out|logged me out|signed me out'],
  },
  update_atris: {
    sure: ['atris > up to date', 'bring|get > atris > up to date|current', 'update|upgrade|newest|latest|new|newer|old|outdated|out of date|current > atris|version of atris|version of this', 'atris > update|upgrade|newest|latest|old|new version|newer|outdated|out of date|up to date|behind', 'update|upgrade > yourself|this tool|the cli', 'get|install|am i on|have|want > latest|newest|newer|new > version'],
  },
  check_setup: {
    sure: ['installed|set up|setup|configured|install|working > right|properly|correctly|ok|okay|wrong|missing', 'atris > acting|weird|broken|not working|isnt working|doesnt work|wont|not right|misbehaving|wont start|error|errors|slow', 'my|this|the > computer|laptop|machine|mac|pc|setup > right|ready|set up|missing|properly|ok|installed|need|check|see', 'check|test|diagnose|look at > my setup|my install|installation|my computer|my laptop|my machine|this computer|this laptop', 'everything|anything|all > installed|missing from my|configured'],
    likely: ['something is wrong|somethings wrong|somethings not right|acting up'],
  },
  list_commands: {
    sure: ['list|all|every|full|what|which|show > command|commands', 'command|commands & all|every|list|full|show|what|which|available|see|complete|cheat sheet|print', 'everything|all > i can type|can type'],
  },
};

const POINTS = { sure: 3, likely: 1.5, hint: 0.75 };
const NEEDED = 3;
const LEAD = 0.6;
const LEAD_WHEN_ASKING = 1;

// Everyday errands atris does not do, and general questions. These cancel a cue.
const ELSEWHERE = cue([
  'my|the|an|unread|new > inbox|emails|email|mail|unread|gmail|newsletter subscriptions', 'inbox|my calendar|voicemail|whatsapp',
  'weather|forecast|rain|raining|temperature|umbrella', 'flight|flights|hotel|restaurant|dentist|doctor|uber|taxi|airbnb',
  'my|with|call|text|email|tell > mum|mom|dad|wife|husband|son|daughter|kids|landlord|boss|accountant|sister|brother',
  'capital of|population of|how many|how old is|how tall|who won|who invented|who is the|what year|translate|convert|meaning of|tell me a joke|joke|score of|stock price|exchange rate',
  'recipe for|how do i cook|how long do|how long does|how to cook|spray|laundry|kitchen|garage|bedroom|car|dog|cat|garden|gym|workout|movie|song|music|playlist|alarm|timer for|lightbulb',
  'grocery|groceries|shopping list|haircut|plumber|airport|sandwich|pills|medicine|prescription|insurance|mortgage|loan|lease|rent|lawyer|notary|passport|visa application',
  'netflix|spotify|youtube|amazon|facebook|instagram|tiktok|linkedin|twitter|iphone|ipad|printer|wifi|tv|zoom|excel|powerpoint|pdf|pdfs|word doc',
  'my > desk|house|room|closet|car|phone|bank|package|hair|back|head|knee|neighbor|friend|brother',
  'to eat|eat > raw|dinner|lunch|breakfast|tonight|near|healthy|safe', 'lunch|dinner|coffee > with|for|order|at', 'the news|president|election|stocks|bitcoin|tesla|lottery',
  'can i|should i|do i need|is it safe|is it ok|is it legal|is it bad > eat|drink|drive|tax|taxes|permit|license|charge|wear|take|sue',
  'nearest|near me|nearby|store hours|open today|directions to|ride to',
  'reply|respond > to > review|customer|client|message|comment|text|letter', 'post > on|to > instagram|facebook|twitter|linkedin|social media',
  'meeting|appointment|birthday|invoice|taxes|tax return > with|at|for|due|reminder|today|tomorrow|this',
]);

// Words for the project itself. A "booking page for haircuts" is still a page.
const ABOUT_PROJECT = cue(['app|site|website|page|pages|homepage|form|button|screen|code|repo|folder|project|atris|agent|agents|feature|todo|to do list|task|tasks|backlog|checkout|login|file|files|dashboard|widget|teammate|model|credits|tests|branch|pull request', 'designer|developer|reviewer|writer|researcher', 'build|building|bug|deploy|database']);

// "dont publish it yet" is the opposite of a request to publish.
const HELD_BACK = cue(['dont|do not|not|before you|before i|before we|without > push|pushing|merge|publish|ship|deploy|release|put it live|go live|send']);

const TEXT_SPEAK = { u: 'you', ur: 'your', r: 'are', w: 'with', pls: 'please', plz: 'please', rn: 'right now', gimme: 'give me', wanna: 'want to', gonna: 'going to', til: 'till', ppl: 'people', somthing: 'something', thru: 'through', cuz: 'because', bc: 'because', anybody: 'anyone' };

// A plain request to make, add or mend something. Used only when no action has
// real evidence, because "make a ..." also starts tasks, teams and copies.
const MAKE_SOMETHING = cue([
  '(?:^|please|can you|could you|can we|could we|lets|we should|you should|i want you to|need you to|and) > build|make|create|add|design > me|us|a|an|some|in|the|dark|support',
  'id love|i want|^i need|^we need|id like|would love|would like > a|an|some > where|that|so|for|to|with|which',
  'form|page|button|site|app|link|menu|screen|checkout|search|login|website > broken|crashes|crashing|doesnt work|isnt working|stopped working|wont load|wont open|not working',
  'fix > form|page|button|site|app|link|menu|screen|checkout|search|website|typo|layout|header|footer|bug',
]);

function plainWords(text) {
  const words = String(text || '').toLowerCase().replace(/[\u2018\u2019']/g, '').match(/[a-z0-9]+/g) || [];
  return words.map((word) => (Object.hasOwn(TEXT_SPEAK, word) ? TEXT_SPEAK[word] : word)).join(' ');
}

// Turn cue lines into tests on plain words. A "$" choice means end of request.
function cue(lines) {
  const any = (choices) => `(?:${choices.trim().replace(/\$\{(\w+)\}/g, (_, name) => G[name])})`;
  return lines.map((line) => line.split(' & ').map((side) => {
    const steps = side.split(' > ').map((step) => `${any(step)}(?!\\w)`);
    return new RegExp(`\\b${steps.join('(?: \\w+){0,5}? ?\\b')}`);
  }));
}

const hits = (cues, words) => cues.filter((sides) => sides.every((side) => side.test(words))).length;

const COMPILED = new Map(Object.entries(CUES).map(([id, tiers]) => [
  id, Object.entries(tiers).map(([tier, lines]) => ({ points: POINTS[tier], cues: cue(lines) })),
]));

// More cues of one kind add less each time, so a long request cannot pile up
// weak evidence into a wrong command.
function cueScore(id, words) {
  return COMPILED.get(id).reduce((sum, { points, cues }) => sum + points * (2 - 2 ** (1 - hits(cues, words))), 0);
}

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
  const words = plainWords(text);
  // "what does" alone says nothing about the subject, so ask for a closer copy.
  const needed = /^(?:what|who|how|where|which) /.test(words) ? 0.6 : 0.46;
  const elsewhere = hits(ELSEWHERE, words) > hits(ABOUT_PROJECT, words);
  const heldBack = hits(HELD_BACK, words) > 0;
  const ranked = INTENTS
    .map((intent, index) => {
      const overlap = bestOverlap(tokens, intent);
      // About half of the meaningful words must be shared with a listed phrase
      // before the phrase counts, and a near copy of it beats any cue.
      const phrase = overlap.strong && overlap.score >= needed ? 2.1 + 5 * overlap.score ** 2 : 0;
      let points = phrase + cueScore(intent.id, words);
      if (elsewhere) points -= 3 * NEEDED;
      if (heldBack && intent.id === 'land_change') points -= NEEDED;
      return { intent, points, overlap, index };
    })
    .sort((a, b) => b.points - a.points || closer(a.overlap, b.overlap) || a.index - b.index);

  if (ranked[0].points < NEEDED && !elsewhere && hits(MAKE_SOMETHING, words)) {
    const idea = ranked.find((item) => item.intent.id === 'build_an_idea');
    idea.points = Math.max(idea.points, NEEDED + LEAD);
    ranked.sort((a, b) => b.points - a.points);
  }
  const [first, second] = ranked;
  // A wrong command costs more than "not sure", most of all one that asks first.
  const lead = first.intent.confirm ? LEAD_WHEN_ASKING : LEAD;
  if (first.points < NEEDED || first.points - second.points < lead) {
    return { intent: null, alternatives: ranked.slice(0, 3).map((item) => item.intent) };
  }
  return {
    intent: first.intent,
    score: Number(first.points.toFixed(3)),
    alternatives: ranked.slice(1, 3).map((item) => item.intent),
  };
}

module.exports = { INTENTS, matchIntent };
