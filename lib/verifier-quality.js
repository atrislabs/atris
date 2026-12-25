'use strict';

// Ready/recap need a stronger bar than "command can fail in an empty dir".
// A bare `test -f` clears the empty-dir probe and still never exercises the
// change. Allowlist checks that actually run tests, read a symbol, or do a
// real diff/syntax check.

function classifyVerifier(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return { kind: 'empty', ok: false, reason: 'no verifier command' };

  if (/\b(node\s+--test|npm\s+(?:test|run\s+test(?:\S*)?)|pnpm\s+test|yarn\s+test|pytest\b|go\s+test|cargo\s+test|vitest\b|jest\b)\b/i.test(cmd)) {
    return { kind: 'test_runner', ok: true, reason: 'test runner' };
  }
  if (/\b(git\s+diff\s+--(?:check|exit-code|quiet)|node\s+--check)\b/i.test(cmd)) {
    return { kind: 'diff_check', ok: true, reason: 'diff or syntax check' };
  }
  if (/\b(?:rg|grep)\b/i.test(cmd) && /\S{2,}/.test(cmd.replace(/^(?:rg|grep)\b/i, ''))) {
    return { kind: 'symbol_read', ok: true, reason: 'symbol or content read' };
  }
  if (/\batris\s+(?:verify|drill|slop)\b/i.test(cmd)) {
    return { kind: 'atris_check', ok: true, reason: 'atris check command' };
  }

  // Bare file/directory existence: passes when the file is there, says nothing
  // about whether the change works.
  if (/^(?:test\s+-[efsdL]\s+\S+|\[\s+-[efsdL]\s+\S+\s*\])(?:\s*(?:&&|\|\|)\s*(?:test\s+-[efsdL]\s+\S+|\[\s+-[efsdL]\s+\S+\s*\]))*$/i.test(cmd)
    || /^test\s+-[efsdL]\s+\S+$/i.test(cmd)
    || /^\[\s+-[efsdL]\s+\S+\s*\]$/i.test(cmd)) {
    return {
      kind: 'file_exists',
      ok: false,
      reason: 'file-exists check does not exercise the change; use a test runner, git diff --check, node --check, or rg/grep for a new symbol',
    };
  }

  // Unknown commands still need the empty-dir falsifier; allow them through
  // that probe. Only bare file-exists is rejected here as not exercising work.
  return {
    kind: 'unknown',
    ok: true,
    reason: 'custom verifier; empty-dir falsifier still applies',
  };
}

// `|| true` and the like at the end: the command reports success whatever happened before it, so
// `task ready` sees it pass with none of the work there and refuses it.
const ALWAYS_PASSES = /\s*(?:\|\||;)\s*(?:true|:|exit\s+0|echo(?:\s+(?:[\w.,!-]+|"[^"$`]*"|'[^']*'))*)\s*;?\s*$/;

function withoutAlwaysPasses(command) {
  let left = command.trim();
  while (ALWAYS_PASSES.test(left)) left = left.replace(ALWAYS_PASSES, '').trim();
  // These can stop the command before its last part, or make that part a comment. It may still fail, so leave it.
  return /(?:^|[;&|({]|\b(?:then|do|else))\s*(?:exit|set|exec|kill)\b|\$\{|#/.test(left) ? command.trim() : left;
}

// What to run instead of a saved check that `task ready` is going to refuse, or null when it takes the
// check. One that hides its own failure loses the part that hides it. One that only looks for one file
// becomes one that reads it, with the words left for the agent to fill in: left as they are, it fails.
function strongerCheck(command) {
  if (typeof command !== 'string' || !command.trim()) return null;
  const left = withoutAlwaysPasses(command);
  if (left !== command.trim()) {
    // Ready also refuses several commands joined with ; and commands that check nothing.
    const usable = !left.includes(';') && !require('./accept-verify-gate').nonFalsifyingIssue(left);
    return usable ? strongerCheck(left) || left : '<a check that reads or runs the work>';
  }
  if (classifyVerifier(command).ok) return null;
  const file = String(command).trim().match(/^(?:test\s+-[fs]\s+(\S+)|\[\s+-[fs]\s+(\S+)\s*\])$/i);
  return file ? `grep -q '<words the finished work must contain>' ${file[1] || file[2]}`
    : '<a check that reads or runs the work>';
}

function weakCheckNotice(command) {
  const better = strongerCheck(command);
  if (!better) return better;
  const why = withoutAlwaysPasses(command) === command.trim() ? 'only sees that a file is there' : 'passes even when the work is missing';
  return `the check saved on this task, ${command.trim()}, ${why}, so it will be refused at hand-in. use one that reads or runs the work, such as: ${better}`;
}

// The check as one shell argument, so quotes, $ and backticks in it reach `task ready` untouched.
function quoteCheck(command) {
  const text = String(command);
  return /["$`\\!]/.test(text) ? `'${text.replace(/'/g, "'\\''")}'` : `"${text}"`;
}

function isRealTestRunnerProof(proof) {
  const flat = String(proof || '').replace(/\s+/g, ' ').trim();
  if (!flat) return false;
  return /\b(node\s+--test|npm\s+(?:test|run\s+test(?:\S*)?)|pnpm\s+test|yarn\s+test|pytest\b|go\s+test|cargo\s+test|vitest\b|jest\b)\b/i.test(flat)
    && /\b(pass|passed|green|ok|0 failures?|\d+\/\d+)\b/i.test(flat);
}

function quoteVerifierCommand(proof) {
  const flat = String(proof || '').replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const verified = flat.match(/\[verified\]\s*`([^`]+)`\s*passed/i);
  if (verified) return verified[1].trim();
  const backticked = flat.match(/`([^`]+)`/);
  if (backticked && /\b(test|npm|node|git|rg|grep|pytest|vitest|jest)\b/i.test(backticked[1])) {
    return backticked[1].trim();
  }
  return null;
}

module.exports = {
  classifyVerifier,
  strongerCheck,
  weakCheckNotice,
  quoteCheck,
  isRealTestRunnerProof,
  quoteVerifierCommand,
};
