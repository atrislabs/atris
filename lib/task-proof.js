'use strict';

const GENERIC_COMPLETION_PROOF_RE = /^(?:done|done now|complete|completed|finished|fixed|handled|ship|shipped|ok|okay|yes|yep|looks good|looks good to me|all set|should be good|works now|approved|approve|lgtm|failed)$/i;

const COMMAND_PROOF_RE = /\b(?:npm\s+run|npm\s+test|node\s+--test|node\s+scripts\/|node\s+bin\/atris[.]js\s+clean\s+--dry-run\s+--json|pnpm\b|yarn\b|npx\b|pytest\b|python\s+-m|tsc\b|vite\s+build|git\s+diff\s+--(?:check|exit-code|quiet)|grep\s+-[A-Za-z]*q[A-Za-z]*|rg\s+(?:-\S+\s+)*(?:"[^"]+"|'[^']+'|\S+)\s+(?:\.{0,2}\/|~\/|\/|[\w.-]+\/|[\w.-]+\.[A-Za-z0-9]|\b(?:atris|bin|commands|lib|scripts|src|test)\b)|diff\s+(?:-u|--brief)|cmp\s+-s|curl\b|atris\s+task|\.\/ax\b|ax\s+--|test\s+-s)\b/i;
const FILE_PROOF_RE = /(?:^|[\s'"`])(?:\.{0,2}\/|~\/|\/Users\/|src\/|scripts\/|atris\/|backend\/|public\/|resources\/|package[.]json|main[.]js|preload[.]js|AGENTXP_PROOF[.]md)[^\s'"`,;)]*/i;
const PATH_ONLY_PROOF_RE = /(?:^|[\s'"`])(?:\.{0,2}\/|~\/|\/Users\/|\/private\/|\/var\/|atris\/runs\/|\.atris\/state\/)[^\s'"`,;)]+(?:[.](?:json|jsonl|md|log|txt|png|jpg|jpeg|pdf))?/i;
const RECEIPT_OR_ARTIFACT_RE = /\b(?:receipt|artifact|screenshot|log|trace|path=|file=|bytes=|model=|opened=|https?:\/\/)\b/i;
const RESULT_PAIR_RE = /\b(?:typecheck|build|smoke|test|pytest|verifier|validation|validated|verified|render|diff|sync|lineage|projection)\b.{0,80}\b(?:pass|passed|failed|green|ok|exit\s*0|reviewed)\b|\b(?:pass|passed|failed|green|ok|exit\s*0|reviewed)\b.{0,80}\b(?:typecheck|build|smoke|test|pytest|verifier|validation|validated|verified|render|diff|sync|lineage|projection)\b/i;
const SUITE_GREEN_CLAIM_RE = /\b(?:tests|test\s+suite|suite)\s+(?:is|are|was|were)?\s*(?:all\s+)?(?:green|pass(?:es|ed)?|ok)\b|\b(?:all|full|whole|entire)\s+(?:tests?|test\s+suite|suite)\s+(?:is|are|was|were)?\s*(?:green|pass(?:es|ed)?|ok)\b|\ball\s+green\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b\x60?(?:\s+(?:\d+\s*\/\s*\d+|all|suite))?\s+(?:is\s+)?(?:green|pass(?:es|ed)?|ok)\b/i;
const CI_RUN_URL_RE = /https?:\/\/github[.]com\/[^/\s]+\/[^/\s]+\/actions\/runs\/\d+\b/i;
const CI_RUN_ID_RE = /\brun_id\s*=\s*\d+\b|\brun(?:\s+id)?\s*(?:=|:)?\s*\d+\b/i;
const COMMIT_PINNED_LOCAL_VERIFY_RE = /\bcommit\s+[0-9a-f]{7,40}\b/i;
const EXIT_ZERO_RE = /\bexit(?:ed)?(?:\s+code)?\s*0\b/i;
const SUITE_GREEN_CITATION_REASON = 'cite a fetched CI run URL (--proof-url with --i-fetched), a run id, or a commit-pinned verify command with exit 0 before claiming the suite is green';
const LOCAL_SUCCESS_PROOF_EXAMPLE = 'local success example: atris task ready <id> --verify "<cmd>" --result "<plain sentence>" (exit 0 plus the written atris/runs/ receipt path is enough; do not paste a CI URL unless atris fetched it or you pass --proof-url with --i-fetched)';
const FETCHED_PROOF_URL_RE = /\[(?:fetched|i-fetched)\]\s*https?:\/\/github[.]com\/[^/\s]+\/[^/\s]+\/actions\/runs\/\d+\b/i;
const HUMAN_PROOF_RE = /\b(?:team human approved|human approved|human approval|approved by|accepted by|reviewed by|customer replied|customer approved|customer accepted|replied)\b/i;
const FILE_ACTION_RE = /\b(?:changed|updated|edited|created|deleted|saved|wrote|patched|reviewed|verified|validated|opened|read)\b/i;
const VERIFIED_PROOF_RE = /^\[verified\]\s+`[^`]+`\s+passed\s+\(exit 0\)(?:[\s,]|$)/im;
const LOCAL_RECEIPT_PATH_RE = /(?:^|[\s])(?:Receipt:\s*)?(?:atris\/runs\/|\.atris\/state\/)[^\s'"`,;)]+\.json\b/i;
const SECOND_ACTOR_EXECUTED_PROOF_RE = /^Second-actor check:\s+`[^`]+`\s+re-run by [^,]+,\s+exited 0(?:[.\s]|$)/i;
// Ready/receipt prose may name these. If this process did not run the named
// command, that sentence is a lie. Keep the list tight: these are the claims
// that already pass the meaningful-proof floor without executing anything.
const NAMED_READY_COMMAND_RE = /\b(?:npm test|node --test|git diff --check)\b/i;
const PROOF_COMMAND_NOT_RUN = 'proof_command_not_run';

function compactWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function namedUnrunProofCommand(proof, ranCommand = '') {
  const text = String(proof || '');
  const match = text.match(NAMED_READY_COMMAND_RE);
  if (!match) return '';
  const named = compactWhitespace(match[0]);
  const ran = compactWhitespace(ranCommand);
  if (ran && new RegExp(`\\b${escapeRegExp(named)}\\b`, 'i').test(ran)) return '';
  return named;
}

function unrunNamedProofCommandIssue(proof, ranCommand = '') {
  const named = namedUnrunProofCommand(proof, ranCommand);
  if (!named) return null;
  return {
    reason: PROOF_COMMAND_NOT_RUN,
    detail: `proof names \`${named}\`, but this process did not run it\nuse --verify "${named}" so the named command actually executes`,
  };
}

function hasFetchedCiCitation(text) {
  return FETCHED_PROOF_URL_RE.test(text);
}

function hasSuiteGreenCitation(text) {
  // A pasted actions URL is not proof unless atris fetched it (marked
  // [fetched]/[i-fetched]) or the caller attested with --i-fetched.
  if (hasFetchedCiCitation(text)) return true;
  if (CI_RUN_URL_RE.test(text)) return false;
  if (CI_RUN_ID_RE.test(text)) return true;
  return COMMIT_PINNED_LOCAL_VERIFY_RE.test(text)
    && COMMAND_PROOF_RE.test(text)
    && EXIT_ZERO_RE.test(text);
}

function hasLocalVerifiedReceipt(text) {
  return VERIFIED_PROOF_RE.test(text) && LOCAL_RECEIPT_PATH_RE.test(text);
}

function taskProofState(proof) {
  const text = compactWhitespace(proof);
  if (!text) return { ok: false, reason: 'proof required' };
  if (GENERIC_COMPLETION_PROOF_RE.test(text)) {
    return { ok: false, reason: 'proof must name what was verified, changed, approved, or produced' };
  }
  // An executed --verify that exited 0 and wrote an atris/runs receipt is
  // meaningful proof on its own. Suite-green URL rules apply only to claims.
  if (hasLocalVerifiedReceipt(text)) {
    return { ok: true, reason: 'proof is a local verified command with receipt path' };
  }
  if (CI_RUN_URL_RE.test(text) && !hasFetchedCiCitation(text) && !SUITE_GREEN_CLAIM_RE.test(text)) {
    return {
      ok: false,
      code: 'unfetched_proof_url',
      reason: 'CI run URLs only count after atris fetches them, or with --proof-url and --i-fetched',
    };
  }
  if (SUITE_GREEN_CLAIM_RE.test(text)) {
    if (!hasSuiteGreenCitation(text)) {
      return {
        ok: false,
        code: 'suite_green_citation_required',
        reason: SUITE_GREEN_CITATION_REASON,
      };
    }
    return { ok: true, reason: 'proof cites a fetched CI run or commit-pinned local verify' };
  }
  if (COMMAND_PROOF_RE.test(text)) return { ok: true, reason: 'proof names a command' };
  if (HUMAN_PROOF_RE.test(text)) return { ok: true, reason: 'proof names human/customer approval' };
  if (RESULT_PAIR_RE.test(text)) return { ok: true, reason: 'proof names a verifier result' };
  if (PATH_ONLY_PROOF_RE.test(text)) return { ok: true, reason: 'proof names a receipt or artifact path' };
  if (RECEIPT_OR_ARTIFACT_RE.test(text) && (FILE_PROOF_RE.test(text) || RESULT_PAIR_RE.test(text))) {
    return { ok: true, reason: 'proof names a receipt or artifact' };
  }
  if (FILE_PROOF_RE.test(text) && FILE_ACTION_RE.test(text) && RESULT_PAIR_RE.test(text)) {
    return { ok: true, reason: 'proof names changed files and validation' };
  }
  return { ok: false, reason: 'proof needs concrete evidence: command, verifier result, receipt/artifact path, changed file plus validation, or explicit human/customer approval' };
}

function taskProofLooksMeaningful(proof) {
  return taskProofState(proof).ok;
}

function taskProofExecutionState(proof) {
  const text = compactWhitespace(proof);
  if (!text) return { ok: false, reason: 'proof_not_executed', detail: 'executed proof required' };
  if (VERIFIED_PROOF_RE.test(text)) return { ok: true, reason: 'verified_proof' };
  if (SECOND_ACTOR_EXECUTED_PROOF_RE.test(text)) return { ok: true, reason: 'second_actor_executed_proof' };
  return {
    ok: false,
    reason: 'proof_not_executed',
    detail: 'proof must come from an executed verifier, not a free-text claim that tests passed',
  };
}

function taskProofLooksExecuted(proof) {
  return taskProofExecutionState(proof).ok;
}

// Use the same test names as the landing report. Node's default reporter
// lists each miss twice and puts its explanation only in the final block.
function testFailure(text) {
  const { failingLines } = require('./land-green');
  const clean = require('node:util').stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const lines = clean.split('\n').map(line => line.trim());
  const start = lines.indexOf('✖ failing tests:') + 1;
  for (let i = start; i < lines.length; i++) {
    const [name] = failingLines(lines[i], 1);
    if (!name) continue;
    // Keep the error next to this test. Never borrow one from another test.
    const next = lines[i + 1];
    let detail = '';
    if (next === '---' && lines[i].startsWith('not ok ')) {
      for (let j = i + 2; j < lines.length && lines[j] !== '...'; j++) {
        if (/^(?:not )?ok \d/.test(lines[j])) break;
        if (!lines[j].startsWith('error:')) continue;
        const value = lines[j].slice('error:'.length).trim();
        detail = /^[|>][-+]?$/.test(value) ? lines[j + 1] : value;
        break;
      }
    } else if (/^\w*Error(?: \[[\w_]+\])?:/.test(next)) {
      detail = next;
    }
    const place = lines[i - 1]?.startsWith('test at ') && lines[i - 1];
    return require('./computer-pr').redactSecrets(['✖ ' + name, detail, place].filter(Boolean).join('\n'));
  }
  return '';
}

function tailText(text, max = 400, failed = false) {
  const trimmed = String(text || '').trim();
  if (trimmed.length <= max) return trimmed;
  // Keep the opening setup errors and final diagnostics. On a failed run
  // reserve up to half the same budget for a test buried between them.
  const separator = '\n...\n';
  const space = Math.floor(max / 2) - separator.length;
  const failure = failed && space > 0 && testFailure(trimmed).slice(0, space);
  const middle = failure ? separator + failure : '';
  const head = Math.floor((max - middle.length) / 2);
  const tail = max - middle.length - head;
  return trimmed.slice(0, head) + middle + separator + trimmed.slice(-tail);
}

// The immediate answer and the receipt on disk should quote the same output.
function verifierOutput({ stdout, stderr, status }, diagnostic = '') {
  return tailText((stdout || '') + (stderr || '') + diagnostic, undefined, status !== 0);
}

// Exit code and line a check prints when it skipped itself because it opens
// the app (project-obelisk scripts/lib/launches-app.cjs APP_LAUNCH_SKIPPED_EXIT,
// SKIP_PHRASE). Both must match, so an unrelated exit 75 stays a failure.
const SKIPPED_HERE_EXIT = 75;
const SKIPPED_HERE_LINE = 'skipped on this Mac: opens the app; runs in the no-screen lane';
// `atris check` exits 3 with its own fixed line when some picked checks need a
// lane this machine cannot run (lib/check-receipt.js). Same rule: code and line
// together, so a stray exit 3 from another command stays a failure.
const CHECK_NEEDS_LANE_EXIT = 3;
const { CHECK_NEEDS_LANE_LINE } = require('./check-receipt');
function checkSkippedHere(result) {
  if (!result) return false;
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  if (result.status === SKIPPED_HERE_EXIT && output.includes(SKIPPED_HERE_LINE)) return true;
  return result.status === CHECK_NEEDS_LANE_EXIT && output.includes(CHECK_NEEDS_LANE_LINE);
}

// Parse enough shell quoting to recover direct argv without ever invoking a
// shell. Operators are rejected outside quotes; quoted test-name regexes are
// passed as one literal argument to spawnSync({ shell: false }).
function verifySteps(command, shell = false) {
  const steps = [];
  const piped = new Set();
  const source = String(command || '');
  const documents = [];
  let comment = false;
  let redirect = false;
  let tokens = [];
  let direct = true;
  let conditional = false;
  let sequence = false;
  let current = '';
  let quote = null;
  let started = false;
  const flush = () => {
    if (!started) return;
    if (!redirect) tokens.push(current);
    redirect = false;
    current = '';
    started = false;
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (comment && char !== '\n') continue;
    comment = false;
    if (quote) {
      if (char === quote) quote = null;
      else if (char === '\n' || char === '\r') direct = false;
      else current += char;
      started = true;
      continue;
    }
    if (shell && char === '#' && !started) {
      comment = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === '<' || char === '>' || (shell && char === '&' && source[i + 1] === '>')) {
      direct = false;
      // A file descriptor immediately touching a redirect belongs to
      // the redirect. Its operand is never the executable or an argument.
      if (shell && /^\d+$/.test(current)) { current = ''; started = false; }
      flush();
      // A here-document is data for the command, not a list of extra
      // verifiers. Leave here-strings and quoted operators alone.
      if (shell && char === '<' && source[i - 1] !== '<' && source[i + 1] === '<') {
        const doc = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s<>&;|()]+))/.exec(source.slice(i));
        if (doc) {
          documents.push({ end: doc[2] ?? doc[3] ?? doc[4], tabs: Boolean(doc[1]) });
          i += doc[0].length - 1;
          continue;
        }
      }
      if (shell) {
        const op = /^(?:<<<|&>>?|>>|>&|<&|<>|>\||[<>])/.exec(source.slice(i));
        i += op[0].length - 1;
        redirect = true;
      }
      continue;
    }
    if (/[();&|`\r\n]/.test(char)) {
      direct = false;
      // A normal && chain stops at a failure. Also check for explicit
      // control transfers below, which can stop even a successful chain.
      if (char === '&' && source[i + 1] === '&') i++;
      else if (char === '|' && source[i + 1] !== '|') piped.add(tokens);
      else {
        if (char === '|') i++;
        if (char === ';' || char === '\n' || char === '\r') sequence = true;
        else conditional = true;
      }
      flush();
      if (tokens.length) steps.push(tokens);
      tokens = [];
      if (char === '\n') for (const doc of documents.splice(0)) {
        while (i < source.length) {
          const next = source.indexOf('\n', i + 1);
          const line = source.slice(i + 1, next < 0 ? source.length : next);
          i = next < 0 ? source.length : next;
          if ((doc.tabs ? line.replace(/^\t+/, '') : line) === doc.end) break;
        }
      }
      continue;
    }
    if (char === '$' || char === '\\') direct = false;
    if (/\s/.test(char)) {
      flush();
      continue;
    }
    current += char;
    started = true;
  }
  flush();
  if (tokens.length) steps.push(tokens);
  return { direct: direct && !quote, steps, conditional, sequence, piped };
}

function tokenizeVerifyCommand(command) {
  const { direct, steps } = verifySteps(command);
  if (!direct) return { ok: false, reason: 'verify_command_not_allowed' };
  return { ok: true, tokens: steps[0] || [] };
}

// Only the wrapper itself determines which options consume a value.
// Attached values (-n2, --format=%e) already occupy one argument.
const wrapperValues = {
  env: ['-u', '--unset', '-C', '--chdir', '-a', '--argv0', '-P'],
  exec: ['-a'], command: [], time: ['-f', '--format', '-o', '--output'],
  nice: ['-n', '--adjustment'], timeout: ['-s', '--signal', '-k', '--kill-after'],
  nohup: [], setsid: [], stdbuf: ['-e', '--error', '-i', '--input', '-o', '--output'],
  caffeinate: ['-t', '-w'],
  xargs: ['-a', '--arg-file', '-E', '-d', '--delimiter', '-I', '-J', '-L', '--max-lines',
    '-n', '--max-args', '-P', '--max-procs', '-R', '-S', '-s', '--max-chars', '--process-slot-var'],
};

// Identify potential selections in direct commands and shell wrappers.
function testSelectionPlan(command, pipefail = false) {
  const { direct, steps, conditional, sequence, piped } = Array.isArray(command) ? { direct: true, steps: [command] }
    : verifySteps(command.replace(/\\\r?\n/g, ''), true);
  const { invocationKey, packageManager, nodeCheck, launcher } = require('./node-test-selection.cjs');
  const declared = new Set();
  const candidates = [];
  const commands = [];
  // Only our own bash has pipefail. npm and nested shells can report
  // the consumer's success even after its producer failed.
  const masked = new Set();
  let needsEvidence = Boolean(conditional);
  const assignments = new Map();
  for (const step of steps) {
    const args = step.slice();
    if (args.every(arg => /^[A-Za-z_]\w*=/.test(arg))) {
      for (const arg of args) assignments.set(arg.slice(0,arg.indexOf('=')),arg.slice(arg.indexOf('=')+1));
      continue;
    }
    let program = 0;
    let maySkip = false;
    while (program < args.length) {
      const token = args[program];
      // A leading ! inverts the exit code of the command or pipeline.
      if (token === '!') { maySkip = true; program++; continue; }
      if (['if', 'then', 'elif', 'else', 'while', 'until', 'do', '{'].includes(token)) { program++; continue; }
      if (/^[A-Za-z_]\w*=/.test(token)) { program++; continue; }
      const name = token.replace(/^\/(?:usr\/)?bin\//, '');
      if (name === 'exec' && steps.length > 1) needsEvidence = true;
      if (name === 'cross-env' || name === 'cross-env-shell') { program++; continue; }
      const wrapper = name === 'gxargs' ? 'xargs' : name;
      if (!Object.hasOwn(wrapperValues, wrapper)) break;
      // xargs may legitimately run zero commands. Its exit status alone
      // says nothing about the program after the options.
      if (wrapper === 'xargs') maySkip = true;
      const wrapperIndex = program;
      let lookup = false;
      program++;
      while (args[program]?.startsWith('-')) {
        const option = args[program++];
        if (option === '--') break;
        // A wrapper may print its own information without executing
        // the following program. This is not a test invocation.
        if (option === '--version' || option === '--help') { lookup = true; break; }
        if (wrapper === 'command' && /^-[pVv]*[Vv][pVv]*$/.test(option)) lookup = true;
        if (wrapper === 'env' && (option === '-S' || option === '--split-string' || option.startsWith('--split-string='))) {
          const split = option.startsWith('--split-string=') ? option.slice(15) : args[program++];
          if (split) args.splice(program, 0, ...verifySteps(split).steps.flat());
          break;
        }
        if (wrapperValues[wrapper].includes(option)) program++;
      }
      // command -v and -V look up an executable without invoking it.
      if (lookup) { program = wrapperIndex; break; }
      if (name === 'timeout') program++;
    }
    if (program >= args.length) continue;
    const variable = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/.exec(args[program]);
    const name = variable && (variable[1] || variable[2]);
    const resolved = name && (assignments.get(name) ?? process.env[name]);
    const entry = resolved || args[program];
    const bin = launcher(entry);
    // Once a command can change this shell's options, the initial
    // pipefail setting no longer proves that every producer succeeded.
    if (['set', 'source', '.', 'eval'].includes(bin)) pipefail = false;
    if (bin === 'exit' || bin === 'return') needsEvidence = true;
    const argv = args.slice(program + 1);
    const add = (tokens, hidden = false) => {
      commands.push(tokens);
      if (hidden || maySkip || (!pipefail && piped?.has(step))) masked.add(tokens);
    };
    if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(bin)) {
      let inline = false;
      for (let i = 0; i < argv.length && argv[i].startsWith('-') && argv[i] !== '--'; i++) {
        if (['-o', '-O', '--rcfile', '--init-file'].includes(argv[i])) { i++; continue; }
        if (!/^-[a-zA-Z]*c[a-zA-Z]*$/.test(argv[i])) continue;
        const child = testSelectionPlan(argv[i + 1] || '');
        candidates.push(...child.candidates.map(({ key }) => ({ key })));
        for (const script of child.delegates) declared.add(script);
        for (const tokens of child.commands) add(tokens, child.masked.has(tokens));
        if (child.needsEvidence) needsEvidence = true;
        inline = true;
        break;
      }
      if (!inline) add([entry, ...argv]);
      continue;
    }
    add([entry, ...argv]);
    // Let the preload identify expanded commands that actually run.
    // Conditional commands still need independent completion evidence.
    if (bin === 'node' || bin === 'nodejs') {
      const candidate = nodeCheck(argv, needsEvidence, declared);
      if (candidate) candidates.push(candidate);
      continue;
    }
    // Ask the actual package manager which command it ran. A workspace
    // can be named "test" and manager-specific flags may take values.
    const manager = packageManager(bin, argv);
    if (manager) candidates.push({ key: invocationKey(manager.bin, manager.args) });
  }
  // A newline after a single command or an initial variable assignment
  // does not mask its status. Backgrounding or || can skip even that one.
  if (sequence && commands.length > 1) needsEvidence = true;
  return { direct, steps, candidates, commands, needsEvidence, masked, delegates:[...declared] };
}

// Each child reports independently so a successful check cannot cover
// another runner's skipped file. Report missing files without recording
// the user's test patterns or shell script.
function selectionStatus(candidates, observed, directNode) {
  const pending = candidates.map(({ key, glob }) => ({ key, glob }));
  const seen = [];
  const results = new Map();
  const runners = [];
  for (const line of observed) {
    const [kind, id, value, options] = line.split(' ');
    if (kind === 'expect') pending.push({ key: id, glob: value });
    else if (kind === 'saw') seen.push({ key: id });
    else if (kind === 'result') results.set(id, value);
    else if (kind === 'runner') {
      seen.push({ key: value, options });
      runners.push(id);
    } else return 'unknown';
  }
  // An observed miss is conclusive even through a wrapper or redirect.
  // Success still needs a matching launch for each requested invocation.
  const partial = [...results.values()].find(status => status.startsWith('partial:'));
  if (partial) return partial;
  if (runners.some(id => results.get(id) === 'missed')) {
    return runners.some(id => results.get(id) === 'passed') ? 'incomplete' : 'missed';
  }
  // A shell may expand a file glob for a single direct invocation. For
  // wrappers each command must have its own evidence.
  if (directNode && runners.length === 1 && pending.length === 1) return results.get(runners[0]);
  // Exact launches claim their evidence first. What is left can only match
  // an expanded file glob started with the same options.
  const globs = [];
  for (const item of pending) {
    const index = seen.findIndex(({ key }) => key === item.key);
    if (index >= 0) seen.splice(index, 1);
    else if (item.glob) globs.push(item.glob);
    else return 'unknown';
  }
  for (const glob of globs) {
    const index = seen.findIndex(({ options }) => options === glob);
    if (index < 0) return 'unknown';
    seen.splice(index, 1);
  }
  return runners.every(id => results.get(id) === 'passed') ? 'passed' : 'unknown';
}

const unconfirmed = message => ({
  message, reason: 'verifier_selection_unconfirmed', verifyReason: 'verify_selection_unconfirmed', code: 'TEST_SELECTION_UNCONFIRMED',
});

// Node can count a file with no matching cases as a pass. Collect a second
// reporter's structured answer from the same run. Never infer a test count
// from filenames, titles, terminal output or a zero exit code.
function runWithTestSelection(command, run, env = require('./git-spawn').checkoutEnvironment(), checkout) {
  const plan = testSelectionPlan(command, true);
  const { direct, candidates } = plan;
  const args = candidates[0]?.options;
  const report = direct && Boolean(args);
  const fs = require('node:fs');
  const path = require('node:path');
  const probe = require.resolve('./node-test-selection.cjs');
  const reporter = require('node:url').pathToFileURL(probe).href;
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'atris-selection-'));
  const file = path.join(dir, 'result');
  try {
    const flags = ['--require=' + JSON.stringify(probe), '--test-reporter=' + reporter, '--test-reporter-destination=stdout'];
    // Keep the caller's reporter and destination, including Node's defaults.
    const options = [...verifySteps(env.NODE_OPTIONS).steps.flat(), ...require('./node-test-selection.cjs').nodeOptions(args || [])];
    const defaultReporter = options.some(a => /^--test-reporter(?:=|$)/.test(a)) ? undefined
      : '--test-reporter=' + (Number(process.versions.node.split('.')[0]) >= 23 ? 'spec' : 'tap');
    if (defaultReporter) flags.push(defaultReporter);
    if (!options.some(a => /^--test-reporter-destination(?:=|$)/.test(a))) flags.push('--test-reporter-destination=stdout');
    const child = { ...env, NODE_OPTIONS: [...flags, env.NODE_OPTIONS].filter(Boolean).join(' '),
      ATRIS_NODE_TEST_SELECTION: JSON.stringify({ file, original: env.NODE_OPTIONS, defaultReporter, declared:plan.delegates,
        scope: checkout?.top ? { top:checkout.top, head:checkout.head } : undefined }) };
    // Nested node --test can otherwise report success without starting.
    delete child.NODE_TEST_CONTEXT;
    const executed = run(child);
    // A package script may forward the option to an ordinary program. The
    // preload observes the actual executable after wrappers and shell syntax.
    let observed = [];
    try { observed = fs.readFileSync(file + '.runners', 'utf8').trim().split('\n'); } catch {}
    // A failure or an empty selection from another worktree is just as
    // unrelated to this commit as a passing test from that worktree.
    const result = observed.includes('outside') ? { ...executed, outsideCheckout:true }
      : observed.includes('unsupported') ? { ...executed, unsupportedCheckout:true } : executed;
    if (result.status !== 0 || result.error) return result;
    if (plan.needsEvidence || plan.masked.size) {
      observed.push(...require('./node-test-selection.cjs').scriptEvidence(plan));
    }
    if (observed.includes('uncertain') || observed.includes('empty')) {
      return { ...result, selectionIssue: unconfirmed('could not confirm that a check ran. run the check directly or join the checks with &&.') };
    }
    const selection = selectionStatus(candidates, observed.filter(event => !['outside','unsupported'].includes(event)), report ? args : null);
    if (selection === 'passed') return result;
    if (selection?.startsWith('partial:')) {
      const missing = decodeURIComponent(selection.slice('partial:'.length));
      return { ...result, selectionIssue: unconfirmed('some tests passed. no case passed in ' + missing) };
    }
    if (selection === 'incomplete') return { ...result, selectionIssue: unconfirmed('one test command passed but another ran no passing tests.') };
    const selectionIssue = selection === 'missed' ? {
      message: 'no matching test passed. check the test name and the folder containing the change.',
      reason: 'verifier_no_tests', verifyReason: 'verify_no_tests', code: 'NO_MATCHING_TESTS',
    } : unconfirmed('could not confirm a matching test passed. put test options before the files and run node --test directly. use -- before literal script arguments.');
    return { ...result, selectionIssue };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Both forms of proof use bash. The last consumer of a pipeline may
// succeed even when the check that feeds it fails.
function verifierScript(cmd) {
  return `${require('./spawn-env').shellGuardLine()}set -o pipefail\n${cmd}`;
}

// spawnSync can report an error after the command has already started.
function verifierErrorReason(error) {
  if (error.code === 'ETIMEDOUT') return 'verifier_timed_out';
  if (error.code === 'ENOBUFS') return 'verifier_output_limit';
  return 'verifier_spawn_failed';
}

// Run a verifier command and turn its real result into proof. This is the
// difference between a CLAIMED proof ("npm test passed", which taskProofState
// happily pattern-matches even if nothing ran) and a VERIFIED proof: the command
// actually executed and exited 0. On failure it returns ok:false so the caller
// can refuse to mark the task ready. The returned proof string is prefixed
// It names the command and exit; suite-green claims still need a citation.
function buildVerifiedProof(verifyCmd, baseProof = '', runner, options = {}) {
  const cmd = String(verifyCmd || '').trim();
  if (!cmd) return { ok: false, reason: 'verify_command_required' };
  const run = runner || require('child_process').spawnSync;
  // Use the caller's tools. A login profile can replace Git during the check.
  const result = runWithTestSelection(cmd, env => run('bash', ['-c', verifierScript(cmd)], {
    env, cwd: options.cwd || process.cwd(),
    encoding: 'utf8',
    timeout: options.timeoutMs || 120000,
  }));
  if (result.error) {
    return { ok: false, reason: verifierErrorReason(result.error), error: result.error.message, cmd };
  }
  const output = verifierOutput(result);
  // A check that opens the app skipped itself here (exit 75 and its skip line):
  // it proved nothing on this machine, so it cannot make the task ready.
  if (checkSkippedHere(result)) {
    return { ok: false, reason: 'verifier_skipped_here', exit: result.status, signal: null, output, cmd };
  }
  if (result.status !== 0) {
    return { ok: false, reason: 'verifier_failed', exit: result.status, signal: result.signal || null, output, cmd };
  }
  const issue = result.selectionIssue;
  if (issue) return { ok: false, reason: issue.reason, exit: result.status, output: issue.message, cmd };
  const base = compactWhitespace(baseProof);
  // Phrase so the result also satisfies taskProofState ("verified ... passed").
  const proof = `[verified] \`${cmd}\` passed (exit 0)${base ? `, ${base}` : ''}${output ? `\n${output}` : ''}`;
  return { ok: true, exit: 0, output, cmd, proof };
}

module.exports = {
  tailText,
  verifierOutput,
  taskProofLooksMeaningful,
  taskProofLooksExecuted,
  taskProofState,
  taskProofExecutionState,
  namedUnrunProofCommand,
  unrunNamedProofCommandIssue,
  buildVerifiedProof,
  checkSkippedHere,
  runWithTestSelection,
  verifierErrorReason,
  verifierScript,
  testSelectionPlan,
  tokenizeVerifyCommand,
  SKIPPED_HERE_EXIT,
  SKIPPED_HERE_LINE,
  LOCAL_SUCCESS_PROOF_EXAMPLE,
  PROOF_COMMAND_NOT_RUN,
};
