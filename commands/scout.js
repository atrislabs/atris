// atris scout: dispatch cheap Haiku subagents for search/context questions.
// Mirrors Claude Code's built-in subagent pattern: read-only, bounded report,
// main session never pays for the exploration.
//
//   atris scout "where is credit deduction wired?"
//   atris scout "q1" "q2" "q3"          # parallel scouts
//   atris scout --dir ../atrisos-web "where is the proxy middleware?"
//   atris scout --model sonnet "..."     # judgment call, not a lookup
//   atris scout --engine fast "..."      # glm-5.2 fast lane, ~1% frontier cost
//   atris scout --engine cursor "..."    # cursor-agent headless
//   atris scout --engine devin "..."     # devin -p (read-only by default)

const path = require('path');

const READ_ONLY_TOOLS = [
  'Read', 'Glob', 'Grep',
  'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)',
  'Bash(rg:*)', 'Bash(find:*)', 'Bash(git log:*)', 'Bash(git show:*)',
  'Bash(atris status:*)', 'Bash(atris task list:*)', 'Bash(atris mission status:*)',
].join(',');

// Engines share one contract: argv to spawn, and how to read the answer back.
// All run from the target dir; the prompt itself enforces read-only behavior
// for engines that lack a tool allowlist (cursor). devin defaults to read-only.
const ENGINES = {
  claude: {
    argv: (prompt, model) => ['claude', ['-p', prompt, '--model', model, '--allowedTools', READ_ONLY_TOOLS]],
    parse: (out) => out.trim(),
  },
  cursor: {
    argv: (prompt) => ['cursor-agent', ['--trust', '-p', prompt]],
    parse: (out) => out.trim(),
  },
  devin: {
    argv: (prompt) => ['devin', ['-p', '--', prompt]],
    parse: (out) => out.trim(),
  },
  fast: {
    argv: (prompt) => ['atris', ['chat', '--print', prompt]],
    parse: (out) => {
      try {
        const j = JSON.parse(out);
        if (j && typeof j.output === 'string') return j.ok === false ? `fast lane error: ${j.error || j.output}` : j.output.trim();
      } catch (_) { /* not JSON, fall through to raw */ }
      return out.trim();
    },
  },
};

function scoutPrompt(question, dir) {
  return [
    `You are a read-only scout in ${dir}. You NEVER write, edit, or run mutating commands.`,
    `Search order: index files first (atris/MAP.md, atris/refs/MAP-NOTES.md if present for exact file:line refs, atris/TODO.md, README) via targeted reads, then grep. Cheap reads only.`,
    ``,
    `Question: ${question}`,
    ``,
    `Answer in at most 30 lines. Lead with the answer, cite file:line for every claim, list what you did NOT check.`,
  ].join('\n');
}

async function runScout(question, { dir, model, engine, timeoutMs }) {
  const eng = ENGINES[engine];
  const [cmd, cmdArgs] = eng.argv(scoutPrompt(question, dir), model);
  const endResource = require('../lib/engine-resource').startEngineRun(process.cwd(), { engine, task: 'scout' });
  const { spawnWithOutputChunks } = require('../lib/fleet');
  const { status, signal, stdout, stderr, error } = await spawnWithOutputChunks(cmd, cmdArgs, {
    cwd: dir, encoding: 'utf8', timeout: Math.max(1, timeoutMs),
  });
  if (error?.code === 'ETIMEDOUT') {
    endResource({ code: error.code, signal: 'SIGKILL' });
    return { question, ok: false, text: `timed out after ${timeoutMs / 1000}s` };
  }
  if (error) {
    endResource(error);
    return { question, ok: false, text: `failed to spawn ${cmd}: ${error.message}` };
  }
  const end = endResource(status === 0 ? null : { signal, stderr, message: `${cmd} exited ${status}` });
  if (status === 0 && stdout.trim()) return { question, ok: true, text: eng.parse(stdout) };
  if (signal) return { question, ok: false, text: `stopped by ${signal}${end && end.cause ? `; ${end.cause}` : ''}` };
  return { question, ok: false, text: stderr.trim() || stdout.trim() || `exit ${status}` };
}

async function scoutCommand(argv) {
  const args = [...argv];
  const { refuseHeadlessUnless } = require('../lib/noninteractive');
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showHelp();
    return 0;
  }
  if (refuseHeadlessUnless(args, {
    allowYes: true,
    usage: 'Usage: atris scout [--yes] "<question>"\nHeadless scout needs --yes.',
  })) {
    return 2;
  }
  const questions = [];
  let dir = process.cwd();
  let model = '';
  let engine = 'claude';
  let timeoutMs = 180000;

  while (args.length) {
    let a = args.shift();
    const inline = /^(--[a-z]+)=([\s\S]*)$/.exec(a);
    if (inline) { a = inline[1]; args.unshift(inline[2]); }
    if (a === '--dir') dir = path.resolve(args.shift() || '.');
    else if (a === '--model') {
      try { model = require('../lib/model-names').normalizeRosterModel('claude', args.shift()); }
      catch (error) { console.error(`✗ ${error.message}`); return 1; }
    }
    else if (a === '--engine') {
      engine = args.shift() || 'claude';
      if (!ENGINES[engine]) { console.error(`✗ unknown engine "${engine}" (claude|cursor|devin|fast)`); return 1; }
    }
    else if (a === '--timeout') timeoutMs = (parseInt(args.shift(), 10) || 180) * 1000;
    else if (a === '--help' || a === '-h' || a === '--yes' || a === '-y') { /* handled above / proceed flag */ }
    else if (/^--[a-z-]+$/.test(a)) { console.error(`✗ unknown option ${a}. see atris scout --help`); return 1; }
    else questions.push(a);
  }

  if (!questions.length) { showHelp(); return 1; }
  if (model && engine !== 'claude') { console.error(`✗ --model picks a claude model, and ${engine} runs its own. leave one of them out.`); return 1; }
  model = model || 'haiku';

  const label = engine === 'claude' ? model : engine;
  console.log(`\n  scouting with ${questions.length} ${label} agent${questions.length > 1 ? 's' : ''} in ${dir}\n`);
  const started = Date.now();
  const results = await Promise.all(questions.map((q) => runScout(q, { dir, model, engine, timeoutMs })));

  for (const r of results) {
    console.log(`  ── ${r.ok ? '✓' : '✗'} ${r.question}`);
    console.log(r.text.split('\n').map((l) => `     ${l}`).join('\n'));
    console.log('');
  }
  console.log(`  done in ${Math.round((Date.now() - started) / 1000)}s\n`);
  return results.every((r) => r.ok) ? 0 : 1;
}

function showHelp() {
  console.log(`
  atris scout: cheap read-only subagents for search & context questions

  usage:
    atris scout "<question>" ["<question>" ...]     parallel scouts, one per question
    atris scout --dir <path> "<question>"           scout a different repo
    atris scout --model sonnet "<question>"         upgrade the model (default: haiku)
    atris scout --engine fast "<question>"          engine: claude | cursor | devin | fast
    atris scout --timeout 300 "<question>"          seconds per scout (default: 180)

  engines: claude = claude -p with a read-only tool allowlist (default, haiku).
  fast = atris chat --print (glm-5.2 fast lane, needs an atris/ workspace).
  cursor = cursor-agent --trust -p. devin = devin -p (read-only by default).

  scouts are read-only: they answer in ≤30 lines with file:line citations.
`);
}

module.exports = { scoutCommand };
