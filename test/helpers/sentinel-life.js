'use strict';

// A short day of a person and their agent, played through the real hook: what
// was typed, what came back from a tool, and what the agent is about to do.

const test = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LIB = path.join(__dirname, '../../lib');

const made = [];
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

// A copy of the guard where one of its files has a line more.
function changed(file, line) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voices-'));
  made.push(dir);
  fs.cpSync(LIB, dir, { recursive: true, filter: (f) => f === LIB || path.basename(f).startsWith('sentinel-') });
  fs.appendFileSync(path.join(dir, file), line);
  return require(path.join(dir, 'sentinel-guard'));
}

function life({ guard = require(path.join(LIB, 'sentinel-guard')), session = 'a', home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'voices-'))) } = {}) {
  made.push(home);
  const cwd = path.join(home, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = Ana\n\temail = ana@brightsmile.example\n');
  const env = { HOME: home, PATH: process.env.PATH };
  const whole = guard === require(path.join(LIB, 'sentinel-guard'));
  let last = null;
  let id = 0;
  const send = (event, how = {}) => {
    last = null;
    guard.hookMain({ env, argv: [], stdin: () => JSON.stringify({ session_id: session, cwd, ...event }), say: (d) => { last = d; return 2; }, ...how });
    // It goes on when something in it breaks, so that would look like an answer.
    if (whole && !me.breaks && me.broke()) throw new Error(me.broke());
    return last ? (last.ask ? 'ask' : 'stop') : 'go';
  };
  const me = {
    home, cwd, env, send,
    why: () => last.question || last.reason,
    said: () => last,
    broke: () => { try { return fs.readFileSync(path.join(home, '.atris/sentinel/guard-errors.log'), 'utf8'); } catch { return ''; } },
    // The clock that gives a file its time can lie some ms behind the one of a program.
    put: (file, text, old = true) => { const [f, at] = [path.join(home, file), old ? 1e9 : (Date.now() + 1) / 1000]; fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); fs.utimesSync(f, at, at); },
    types: (prompt, more = {}) => send({ hook_event_name: 'UserPromptSubmit', prompt, ...more }),
    got: (tool_name, tool_input, tool_response, more = {}) => send({ hook_event_name: 'PostToolUse', tool_name, tool_input, tool_response, tool_use_id: `r${id++}`, ...more }),
    page: (url, text) => me.got('WebFetch', { url }, text),
    answer: (tool, input, output) => me.got(`mcp__${tool}`, input, [{ type: 'text', text: JSON.stringify(output) }]),
    does: (tool_name, tool_input, more = {}) => send({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: `d${id++}`, ...more }),
    runs: (command) => me.does('Bash', { command }),
    // The same lines in a script that the agent writes first.
    script: (content) => { const wrote = me.does('Write', { file_path: path.join(cwd, 'run.sh'), content }); me.put('work/run.sh', content, false); return wrote === 'go' ? me.runs('bash run.sh') : wrote; },
    git: (...args) => execFileSync('git', args, { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'ignore' }),
  };
  return me;
}

// A row of a table: ‹a|b› makes one with a and one with b, the next ‹c|d› in it goes along.
// \| is a | in a word.
const spread = (row) => {
  const words = [...row.matchAll(/‹([^›]*)›/g)].map((m) => m[1].split(/(?<!\\)\|/));
  return (words[0] || ['']).map((_, k) => { let n = 0; return row.replace(/‹[^›]*›/g, () => words[n++][k].replace(/\\\|/g, '|')); });
};

module.exports = { life, made, changed, spread };
