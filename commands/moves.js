'use strict';

// `atris moves`: alive onboarding. Shows the 3 highest-leverage next moves and
// lets you approve (seed it into the loop), kill (stop suggesting it), or skip.
// This is the seed of proactiveness: the workspace proposes, you steer.

const readline = require('readline');
const {
  nextMoves,
  acquireLoopSelection,
  moveInputs,
  approveInboxMove,
  recordDecision,
} = require('../lib/next-moves');

function currentMoves(root, limit) {
  return nextMoves(root, limit);
}

function renderMoves(moves) {
  if (!moves.length) {
    return [
      '',
      'your next moves',
      '',
      '  nothing queued. add an item to ROADMAP.md under "## Open loop items",',
      '  or jot an idea with `atris log`.',
      '',
    ].join('\n');
  }
  const lines = ['', 'your next moves', ''];
  moves.forEach((m, i) => {
    lines.push(`  ${i + 1}. ${m.title}`);
    lines.push(`     why: ${m.why}   id: ${m.id}`);
    lines.push('');
  });
  lines.push('  approve:  atris moves --approve <id|N>   seed it into the loop');
  lines.push('  kill:     atris moves --kill <id|N>      stop suggesting it');
  lines.push('  (use the id when you act later; the numbered order can shift)');
  lines.push('');
  return lines.join('\n');
}

// Resolve --approve/--kill tokens to move objects. A token is either a stable
// move id (m_...) or a 1-based position. The id is preferred because the list
// can re-rank between viewing and acting, so a bare index can hit a different
// move than the one you saw.
function resolveSelection(moves, value, unmatched = []) {
  const tokens = String(value || '').split(/[\s,]+/).filter(Boolean);
  const byId = new Map(moves.map((m) => [m.id, m]));
  const seen = new Set();
  const out = [];
  for (const tok of tokens) {
    let move = null;
    if (byId.has(tok)) move = byId.get(tok);
    else if (/^\d+$/.test(tok)) move = moves[parseInt(tok, 10) - 1];
    if (!move) { unmatched.push(tok); continue; }
    if (!seen.has(move.id)) { seen.add(move.id); out.push(move); }
  }
  return out;
}

function saveChoices(root, moves, limit, approve, kill) {
  const unmatched = [];
  const approved = resolveSelection(moves, approve, unmatched);
  const killed = resolveSelection(moves, kill, unmatched);
  if (!approved.length && !killed.length) {
    console.log('no matching move for that id or number.');
    return 0;
  }
  if (unmatched.length) {
    console.log('some choices did not match the current list. nothing changed. run atris moves again.');
    return 1;
  }
  if (approved.some(a => killed.some(k => k.id === a.id))) {
    console.log('choose either approve or kill for each move. nothing changed.');
    return 1;
  }

  // Never hold the loop lock while a person is thinking. Resolve positions
  // against the displayed list, then check those exact choices under the lock.
  const lock = acquireLoopSelection(root);
  if (!lock.ok) {
    console.log('another worker is choosing a move. retry atris moves.');
    return 1;
  }
  try {
    const fresh = currentMoves(root, limit);
    const selected = [...approved, ...killed];
    if (!selected.every(move => fresh.some(row => row.id === move.id &&
        row.source === move.source && row.title === move.title))) {
      console.log('the selected work changed. run atris moves again. nothing was saved.');
      return 1;
    }

    const stamp = new Date().toISOString();
    for (const move of approved) {
      const seeded = approveInboxMove(root, move, stamp);
      if (!seeded.ok) {
        console.log(seeded.message);
        return 1;
      }
      const note = seeded.alreadyPresent ? 'already in the inbox' : 'seeded into the loop';
      console.log(`approved: ${move.title}  ->  ${note}`);
    }
    for (const move of killed) {
      recordDecision(root, move, 'kill', stamp);
      console.log(`killed: ${move.title}  ->  will not suggest again`);
    }
    return 0;
  } finally {
    lock.release();
  }
}

function readArgValue(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return null;
  return args[i + 1] || '';
}

async function movesCommand(args = [], root = process.cwd()) {
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log('');
    console.log('Usage: atris moves [--approve <id|N>] [--kill <id|N>] [--json] [--limit N]');
    console.log('');
    console.log('Show the next moves and steer them. Each move has a stable id; prefer it');
    console.log('over the position number, which can shift between viewing and acting.');
    console.log('');
    console.log('  atris moves                  Show the 3 next moves (prompts on a terminal)');
    console.log('  atris moves --approve <id|N> Seed that move into the loop (writes the inbox)');
    console.log('  atris moves --kill <id|N>    Stop suggesting that move');
    console.log('  for several choices, use --approve 1,2 --kill 3. check every id before saving.');
    console.log('  atris moves --json           Print the moves (with ids) as JSON, no prompt');
    console.log('  atris moves --limit N        Show N moves (default 3)');
    console.log('');
    return 0;
  }

  const inputs = moveInputs(root);
  if (inputs.reason) {
    // A newly created empty file has no tables yet. Keep the interactive
    // no-selection result, without inferring that the queue is empty.
    if (inputs.reason === 'tasks_unavailable' && !args.includes('--json')) {
      const file = require('../lib/feed-core')._internal.dbPath();
      let store;
      try { store = require('node:fs').lstatSync(file); } catch {}
      if (store?.isFile() && store.size === 0) {
        console.log('the task list is not ready. nothing changed. try again when it is available.');
        return 0;
      }
    }
    console.log(args.includes('--json') ? JSON.stringify({ ...inputs, moves: [] }) : inputs.message);
    return 1;
  }
  const limitArg = readArgValue(args, '--limit');
  const limit = limitArg && !Number.isNaN(parseInt(limitArg, 10)) ? Math.max(1, parseInt(limitArg, 10)) : 3;
  const moves = nextMoves(root, limit, inputs);
  const approveVal = readArgValue(args, '--approve');
  const killVal = readArgValue(args, '--kill');
  if (approveVal !== null || killVal !== null) {
    // Reading only the first flag or ignoring extra words can change intent.
    const seen = new Set();
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      if (flag === '--json') continue;
      const value = args[++i];
      if (!['--approve', '--kill', '--limit'].includes(flag) || seen.has(flag) ||
          !value || value.startsWith('--') || !/[^,\s]/.test(value)) {
        console.log('unclear choices. nothing changed. use each flag once with a comma-separated list.');
        return 1;
      }
      seen.add(flag);
    }
    return saveChoices(root, moves, limit, approveVal, killVal);
  }

  if (args.includes('--json')) {
    console.log(JSON.stringify({ moves }, null, 2));
    return 0;
  }

  console.log(renderMoves(moves));

  // Only prompt on a real terminal, so spawned/non-interactive runs never hang.
  if (!process.stdin.isTTY || !moves.length) return 0;

  const answer = await new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('approve N, kill kN, or enter to skip: ', (a) => { rl.close(); resolve(a.trim()); });
  });
  if (!answer) return 0;

  const choices = promptChoices(answer, moves);
  if (!choices) {
    console.log('unclear choice. nothing saved. try "approve 1, dismiss 2" or "1 k2".');
    return 1;
  }
  const code = saveChoices(root, moves, limit, choices.approve.join(' '), choices.kill.join(' '));
  if (code === 0) {
    const remaining = currentMoves(root, limit);
    const { redacted } = require('../lib/owner-brief');
    console.log(remaining.length ? [
      'next suggestions',
      ...remaining.map(move => '  - ' + redacted(move.title)),
      'run atris moves to choose again.',
    ].join('\n') : 'no more suggestions right now.');
  }
  return code;
}

// Parse the whole reply before saving. Dropping an unfamiliar word can
// turn "do not approve 1" into an approval.
function promptChoices(answer, moves) {
  const choices = { approve: [], kill: [] };
  const tokens = answer.split(/[\s,]+/).filter(Boolean);
  let words = false;
  for (let i = 0; i < tokens.length; i++) {
    let token = tokens[i];
    let action = 'approve';
    if (/^(approve|dismiss|kill|k)$/i.test(token)) {
      words = true;
      action = /^approve$/i.test(token) ? 'approve' : 'kill';
      token = tokens[++i];
    } else if (/^k\d+$/i.test(token)) {
      action = 'kill';
      token = token.slice(1);
    } else if (words) {
      return null;
    }
    const [move] = resolveSelection(moves, token);
    if (!move) return null;
    choices[action].push(move.id);
  }
  return tokens.length ? choices : null;
}

module.exports = { movesCommand, renderMoves, currentMoves, resolveSelection };
