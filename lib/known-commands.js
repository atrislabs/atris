'use strict';

const knownCommands = ['init', 'guide', 'doctor', 'doc-health', 'install', 'workspace', 'log', 'logs', 'later', 'idea', 'done', 'wish', 'ask', 'approve', 'stop', 'ready', 'check', 'drill', 'dream', 'now', '99', 'goal', 'wtf', 'founder', 'orb', 'radar', 'who', 'stream', 'ctop', 'launchpad', 'status', 'analytics', 'perf', 'revisions', 'visualize', 'brain', 'brainstorm', 'autopilot', 'run', 'plan', 'do', 'review', 'release',
                       'boot', 'activate', '_activate', 'agent', 'team', 'chat', 'fast', 'ax', 'console', 'serve', 'login', 'logout', 'whoami', 'switch', 'use', 'accounts', '_resolve', '_profile-email', '_switch-session', 'shell-init', 'update', 'upgrade', 'version', 'help', 'next', 'atris',
                       'clean', 'restore', 'close', 'harvest', 'verify', 'recover', 'search', 'scout', 'skill', 'member', 'codex-goal', 'app', 'apps', 'learn', 'lesson', 'taste', 'teach', 'plugin', 'experiments', 'bench', 'router', 'tree', 'receipt', 'proof', 'openclaw', 'pull', 'push', 'watch', 'cloud', 'live', 'align', 'terminal', 'computer', 'diff', 'business', 'sync', 'youtube', 'x-search',
                       'ingest', 'query', 'lint', 'loop', 'pulse', 'task', 'mission', 'decide', 'campaign', 'agents', 'probe', 'worktree', 'heavy', 'land', 'caretaker', 'autoland', 'drive', 'aeo', 'slop', 'voice', 'strings', 'write', 'security-review', 'secure', 'sentinel', 'deck', 'site', 'theme', 'card', 'reel', 'improve', 'study', 'rainmaker', 'xp', 'play', 'gm', 'game', 'script', 'x', 'recap', 'report', 'signup', 'alignment', 'treasury', 'fund', 'clarity', 'interview', 'meet', 'moves', 'unknowns', 'avail', 'scoreboard', 'growth', 'scorecard', 'rating', 'popshare', 'sync-checkout', 'zen',
                       'ci', 'github', 'vercel', 'supabase', 'linear', 'stripe', 'memory', 'nexus', 'balance', 'film', 'usage', 'spend', 'api-key', 'agent-client', 'topup', 'buy', 'transactions', 'hire', 'hires', 'mail', 'channel', 'tell', 'listen', 'design', 'mcp', 'gmail', 'google', 'calendar', 'twitter', 'slack', 'imessage', 'integrations', 'setup', 'clean-workspace', 'cw',
                       'fork', 'browse', 'publish', 'pack', 'sleep', 'wake', 'feedback', 'errors', 'wiki', 'code-review', 'cr', 'soul', 'fleet', 'fleet-report', 'swarm', 'loops', 'self-improve', 'compile', 'spaceship', 'truth', 'sign', 'engine', 'engines', 'link', 'playbook', 'feed', 'element', 'brief', 'social', 'host', 'people', 'follow', 'unfollow', 'friends', 'msg', 'inbox', 'invite', 'join', 'night', 'morning', 'rsi', 'pay', 'trust', 'town', 'timestone', 'sandbox', 'environments', 'network'];

// Damerau-Levenshtein edit distance between two short strings. Counts an
// adjacent transposition (e.g. "taks" -> "task") as a single edit, since
// transpositions are the most common command typo.
function editDistance(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  // Full matrix so we can look back two rows for the transposition case.
  const d = [];
  for (let i = 0; i <= m; i++) d.push([i, ...new Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}

// Given a mistyped command, return the closest known command if it's a near
// miss (small edit distance or clear prefix), else null. Helps a new person who
// typos `atris taks` get pointed at `task` instead of a confusing fallthrough.
function suggestCommand(input, commands = knownCommands) {
  if (!input || typeof input !== 'string') return null;
  const word = input.toLowerCase().trim();
  if (!word) return null;
  // Semantic near-misses that edit distance will not catch (context ≠ activate).
  const ALIASES = {
    context: 'activate',
    ctx: 'activate',
    info: 'status',
    state: 'status',
    whereami: 'status',
  };
  if (ALIASES[word] && commands.includes(ALIASES[word])) return ALIASES[word];
  // Ignore internal/private commands (leading underscore) as suggestions.
  const candidates = commands.filter((c) => !c.startsWith('_'));
  let best = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    const d = editDistance(word, c);
    // Threshold scales gently with length: allow 1 edit for short words, 2 for longer.
    const maxEdits = word.length <= 4 ? 1 : 2;
    if (d <= maxEdits && d < bestScore) {
      best = c;
      bestScore = d;
    }
  }
  return best;
}

function suggestCommands(input, commands = knownCommands) {
  const primary = suggestCommand(input, commands);
  const word = String(input || '').toLowerCase().trim();
  const extras = [];
  if (word === 'context' || word === 'ctx') {
    for (const name of ['activate', 'status']) {
      if (commands.includes(name) && name !== primary) extras.push(name);
    }
  }
  const out = [];
  if (primary) out.push(primary);
  for (const name of extras) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

// These commands have one help page and their subcommands read "--help" as
// input: `atris app init --help` made a folder named "--help", `atris sign off
// --help` removed the git hook. Asking for help shows the page and does nothing.
const ONE_HELP_PAGE = new Set(['app', 'apps', 'autopilot', 'browse', 'calendar', 'code-review', 'codex-goal', 'compile', 'cr', 'element', 'errors', 'experiments', 'feedback', 'fleet', 'fork', 'gmail', 'imessage', 'lesson', 'log', 'logs', 'router', 'search', 'sign', 'slack', 'slop', 'spend', 'strings', 'taste', 'theme', 'timestone', 'tree', 'twitter', 'voice', 'wish', 'write']);

// One spelling for every way of asking: `help task`, `task -h` and `task --help`
// all reach the command as `task --help`. Anything else comes back unchanged.
function normalizeHelpArgs(args) {
  const [first, second] = args;
  if (first === 'help' && second && second !== 'all' && !second.startsWith('-')
    && (args.length === 2 || knownCommands.includes(second))) {
    return second === 'help' ? ['help'] : normalizeHelpArgs([...args.slice(1), '--help']);
  }
  const last = args[args.length - 1];
  if (args.length > 1 && (last === '--help' || last === '-h') && (args.length === 2 || (ONE_HELP_PAGE.has(first) && !second.startsWith('-')))) {
    return [first, '--help'];
  }
  return args;
}

module.exports = { knownCommands, suggestCommand, suggestCommands, normalizeHelpArgs, editDistance };
