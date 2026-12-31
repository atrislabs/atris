'use strict';

// The doors of the action guard. The guard (sentinel-guard.js) understands one
// language, Claude Code's. Every other agent program hands an action over in
// its own words and obeys its own kind of answer. This file translates both
// ways and knows where each program keeps its hooks.
//
//   read(id, raw, { env })        what happened, in Claude Code's words, or null
//   answer(id, event, decision)   { code, out, err } the way the program obeys
//   place, here, wiring, ...      for the installer (sentinel-guard-install.js)
//
// It is copied beside the guard, so it stands alone: Node built-ins only.
//
// The shapes were written down by a hook inside the real programs: Claude Code
// 2.1.358, Codex 0.180, Gemini CLI 0.74, Copilot CLI 1.0.129, OpenCode 1.19 and
// Qwen Code 0.32. Cursor does not run without an account. Its shapes come from
// its own hook code in the npm package @cursor/sdk 1.7.0.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (...v) => v.find((x) => typeof x === 'string' && x) || '';
const all = (...v) => [].concat(v.find((x) => x !== undefined && x !== null) ?? []);
// A field with one of these names keeps its object from ever becoming a text.
const SPOILS = ['toString', 'valueOf'];
// A reviver gives up where thousands of lists stand inside each other.
function parse(text) {
  const all = JSON.parse(text);
  for (const rest = [all]; rest.length;) {
    const v = rest.pop();
    if (isObject(v)) for (const s of SPOILS) if (Object.hasOwn(v, s)) { v[`${s}_`] = v[s]; delete v[s]; }
    if (v && typeof v === 'object') for (const x of Object.values(v)) rest.push(x);
  }
  return all;
}
const parsed = (text) => { try { return parse(text); } catch { return undefined; } };
const fromJson = (v) => (typeof v === 'string' ? parsed(v) ?? v : v);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const NAME = 'sentinel-guard';
const quote = (p) => (/^[A-Za-z0-9_./-]+$/.test(p) ? p : `"${String(p).replace(/(["\\$`])/g, '\\$1')}"`);

// JSON with comments blanked out, same length. loose: spare commas too.
const bare = (text) => text.replace(/"[^"\\]*(?:\\[^][^"\\]*)*"?|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)/g, (m) => (m[0] === '"' ? m : m.replace(/[^\r\n]/g, ' ')));
const loose = (text) => bare(text).replace(/"[^"\\]*(?:\\[^][^"\\]*)*"?|,(?=\s*[}\]])/g, (m) => (m === ',' ? ' ' : m));

// ---------------------------------------------------------------- the words

// What each program calls the moments the guard cares about.
const MOMENT = Object.fromEntries(Object.entries({
  PreToolUse: 'PreToolUse BeforeTool preToolUse beforeShellExecution beforeMCPExecution tool.execute.before',
  PostToolUse: 'PostToolUse PostToolUseFailure AfterTool postToolUse postToolUseFailure tool.execute.after',
  UserPromptSubmit: 'UserPromptSubmit BeforeAgent userPromptSubmitted beforeSubmitPrompt chat.message',
}).flatMap(([moment, names]) => names.split(' ').map((n) => [n, moment])));

// What each program calls its tools. No name means two different things, so
// one table does for all of them.
const TOOL = Object.fromEntries(Object.entries({
  Bash: 'Bash bash Shell PowerShell powershell run_shell_command write_bash Monitor monitor',
  Read: 'Read read read_file read_many_files view view_image zoom_image',
  Write: 'Write write write_file create',
  Edit: 'Edit edit replace',
  NotebookEdit: 'NotebookEdit notebook_edit EditNotebook',
  Grep: 'Grep grep grep_search search_file_content',
  Glob: 'Glob glob',
  LS: 'LS List list list_directory',
  WebFetch: 'WebFetch webfetch web_fetch Fetch',
  WebSearch: 'WebSearch websearch web_search google_web_search',
  Agent: 'Agent agent Task task invoke_agent spawn_agent send_message followup_task write_agent',
  Skill: 'Skill skill activate_skill',
  // What a helper or a command in the background has said so far.
  TaskOutput: 'TaskOutput read_bash read_agent wait_agent',
  patch: 'apply_patch',
  remove: 'Delete',
  // The agent's own notes and questions to the person.
  nothing: 'ReadLints lsp sql session_store_sql todowrite todo_write write_todos update_plan ask_user ask_user_question question request_user_input enter_plan_mode exit_plan_mode plan_exit update_topic complete_task report_intent tool_search list_agents list_bash stop_bash sleep',
}).flatMap(([kind, names]) => names.split(' ').map((n) => [n, kind])));

// A tool's own input in the words of Claude Code. A list, because one call can
// touch several files or addresses. at() makes a path whole.
const fileOf = (i, at) => at(str(i.file_path, i.filePath, i.path));
const swap = (e) => ({ old_string: str(e.old_string, e.oldString, e.old_str, e.oldText, e.old_text), new_string: str(e.new_string, e.newString, e.new_str, e.newText, e.new_text), ...([e.replace_all, e.replaceAll, e.allow_multiple].includes(true) || e.expected_replacements > 1 ? { replace_all: true } : {}) });
const WORDS = {
  Bash: (i) => [{ command: str(i.command, i.input) }],
  Read: (i, at) => all(i.file_path, i.filePath, i.path, i.include, i.paths).map((f) => ({ file_path: at(f) })),
  Write: (i, at) => [{ file_path: fileOf(i, at), content: str(i.content, i.file_text) }],
  Edit: (i, at) => [{ file_path: fileOf(i, at), ...swap(i) }],
  NotebookEdit: (i, at) => [{ ...i, notebook_path: at(str(i.notebook_path, i.file_path)) }],
  Grep: (i, at) => {
    const glob = str(i.glob, i.include, i.include_pattern);
    const look = (p) => ({ pattern: str(i.pattern), ...(p ? { path: at(p) } : {}), ...(glob ? { glob } : {}) });
    const places = all(i.path, i.paths, i.dir_path, i.file_path);
    return places.length ? places.map(look) : [look()];
  },
  Glob: (i, at) => { const p = str(i.path, i.dir_path, i.target_directory); return [{ pattern: str(i.pattern, i.glob_pattern), ...(p ? { path: at(p) } : {}) }]; },
  LS: (i, at) => [{ path: at(str(i.path, i.dir_path, i.target_directory) || '.') }],
  // Gemini writes the addresses into a sentence and takes every word with :// in it.
  WebFetch: (i) => (i.url ? [i.url] : [...new Set(str(i.prompt).split(/\s+/).filter((w) => w.includes('://')))]).map((url) => ({ url, ...(i.prompt ? { prompt: i.prompt } : {}) })),
  WebSearch: (i) => [{ query: str(i.query, i.search_term) }],
  Agent: (i) => { const kind = str(i.subagent_type, i.agent_type, i.agent_name); return [{ prompt: str(i.prompt, i.message, i.task), ...(kind ? { subagent_type: kind } : {}) }]; },
  Skill: (i) => [{ skill: str(i.skill, i.name) }],
  TaskOutput: (i) => [i],
};

// A patch names every file it touches. A new file is a Write, and every place
// it changes in an old one is an Edit of its own, the way Claude Code does it.
// Claude Code takes a file away with rm and moves it with mv, and so does this.
function patched(text, at) {
  const files = [];
  let now = null;
  for (const line of String(text).split(/\r?\n/)) {
    // Codex takes a header with a space in front of it too, but for the lines
    // of a change, where that space means the line stays.
    const [, what, name] = /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(now && now.what === 'Update File' ? line : line.trim()) || [];
    if (what === 'Move to' && now) { now.to = at(name); continue; }
    if (what) { now = { what, file: at(name), places: [] }; files.push(now); continue; }
    if (!now || line.startsWith('*** ')) continue;
    if (line.startsWith('@@') || !now.places.length) now.places.push({ old: [], new: [] });
    if (line.startsWith('@@')) continue;
    if (line[0] !== '+') now.places.at(-1).old.push(line.slice(1));
    if (line[0] !== '-') now.places.at(-1).new.push(line.slice(1));
  }
  return files.flatMap(({ what, file, to, places }) => {
    const [first = { old: [], new: [] }, ...more] = places.filter((p) => p.old.length + p.new.length);
    const text2 = [first, ...more].flatMap((p) => p.new).join('\n');
    if (what === 'Delete File') return [removal(file)];
    if (what === 'Add File') return [['Write', { file_path: file, content: `${text2}\n` }]];
    const edits = [first, ...more].map((p) => ['Edit', { file_path: file, old_string: p.old.join('\n'), new_string: p.new.join('\n') }]);
    return to ? [...edits, ...(text2 ? [['Write', { file_path: to, content: text2 }]] : []), ['Bash', { command: `mv -- ${quote(file)} ${quote(to)}` }]] : edits;
  });
}
const removal = (file) => ['Bash', { command: `rm -- ${quote(file)}` }];

// What the agent got back, as plain text. Pictures and sounds hold none.
function textOf(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join('\n');
  if (!isObject(v) || v.inlineData || /^(?:input_)?(?:image|audio)$/.test(v.type)) return '';
  const k = ['llmContent', 'textResultForLlm', 'text_result_for_llm', 'text', 'content', 'output'].find((x) => v[x] !== undefined);
  // A service can answer in words and in data. The agent may see either.
  return k ? [textOf(v[k]), v.structuredContent ? JSON.stringify(v.structuredContent) : ''].filter(Boolean).join('\n') : JSON.stringify(v);
}

// ---------------------------------------------------------------- each program

const homeDir = (env) => env.HOME || os.homedir();
// Reading a pipe would never end.
const textIn = (file) => (fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : '');
const plainName = (s) => String(s).replace(/[^\w-]/g, '_');
const service = (server, tool) => `mcp__${plainName(server)}__${tool}`;

// Copilot calls a tool of a service desk-read_note. Either part can hold a dash
// of its own, so the services this person set up are looked at first.
function copilotService(name, raw, env) {
  const files = [path.join(DOORS.copilot.dir(env), 'mcp-config.json'), path.join(String(raw.cwd || ''), '.mcp.json')];
  const known = files.flatMap((f) => { try { return Object.keys(JSON.parse(textIn(f)).mcpServers); } catch { return []; } });
  const server = [...known, 'github-mcp-server'].sort((a, b) => b.length - a.length).find((s) => name.startsWith(`${s}-`)) || name.split('-')[0];
  return service(server, name.slice(server.length + 1));
}

// file: where in its folder the hooks are written. own: that whole file is the
// guard's. comments: it may hold some. fresh: what a new one starts with. keeps:
// one terminal for all commands, so one can change what the next one does. The
// other six start a new shell each time, as was seen in the programs themselves.
// bins: the commands that start the program. moves: the variable that puts its
// folder elsewhere. asks: the moments where it can put the decision to the
// person. switches: its settings, and those a project
// can bring along, that can keep every hook from running.
// as(raw, env): its call with the field names that all of them are read by.
const DOORS = {
  claude: { name: 'Claude Code', bins: ['claude'], moves: 'CLAUDE_CONFIG_DIR', dir: (env) => path.resolve(env.CLAUDE_CONFIG_DIR || path.join(homeDir(env), '.claude')), file: 'settings.json', asks: ['PreToolUse'], switches: ['settings.json', '.claude/settings.json', '.claude/settings.local.json'] },
  codex: {
    name: 'Codex', bins: ['codex'], moves: 'CODEX_HOME', dir: (env) => env.CODEX_HOME || path.join(homeDir(env), '.codex'), file: 'hooks.json', asks: [], switches: ['config.toml', '.codex/config.toml'],
    // Newer models get the helper tools as collaborationspawn_agent and so on.
    as: (r) => ({ ...r, tool_name: str(r.tool_name).replace(/^collaboration(?=[a-z])/, '') }),
  },
  gemini: {
    name: 'Gemini CLI', bins: ['gemini'], moves: 'GEMINI_CLI_HOME', dir: (env) => path.join(env.GEMINI_CLI_HOME || homeDir(env), '.gemini'), file: 'settings.json', comments: true, asks: ['BeforeTool'], switches: ['settings.json', '.gemini/settings.json'],
    as: (r) => {
      const { server_name: server, tool_name: tool } = r.mcp_context || {};
      const got = textOf(r.tool_response).replace(/^<untrusted_context>\n([^]*)\n<\/untrusted_context>$/, '$1');
      return { ...r, tool_name: server ? service(server, tool) : r.tool_name, tool_response: got, notes: str(r.transcript_path) ? path.join(path.dirname(r.transcript_path), '..', 'logs.json') : '' };
    },
  },
  copilot: {
    name: 'Copilot CLI', bins: ['copilot'], moves: 'COPILOT_HOME', dir: (env) => env.COPILOT_HOME || path.join(homeDir(env), '.copilot'), file: 'hooks/sentinel-guard.json', own: true, asks: ['preToolUse', 'PreToolUse'], switches: ['settings.json', '.github/copilot/settings.json', '.github/copilot/settings.local.json', '.claude/settings.json', '.claude/settings.local.json'],
    as: (r, env) => {
      const tool = str(r.toolName, r.tool_name);
      const got = r.toolResult ?? r.tool_result ?? r.error;
      return {
        ...r,
        // Under its own names an event does not say which one it is.
        hook_event_name: r.hook_event_name || (!tool ? 'userPromptSubmitted' : got === undefined ? 'preToolUse' : 'postToolUse'),
        tool_name: tool.includes('-') ? copilotService(tool, r, env) : tool,
        tool_input: r.toolArgs ?? r.tool_input,
        tool_response: got,
        tool_use_id: r.toolCallId || r.tool_use_id,
        // A helper has a session of its own. The group it belongs to is its parent's.
        session_id: str(r.parentAgentId, r.parent_agent_id, r.sessionId, r.session_id),
        agent_id: r.agentId || r.agent_id,
      };
    },
  },
  opencode: {
    name: 'OpenCode', bins: ['opencode'], moves: 'OPENCODE_CONFIG_DIR', dir: (env) => env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(homeDir(env), '.config'), 'opencode'), file: 'plugins/sentinel-guard.js', own: true, asks: [],
    as: (r) => {
      const server = all(r.servers).find((s) => str(r.tool_name).startsWith(`${plainName(s)}_`));
      return { ...r, tool_name: server ? service(server, r.tool_name.slice(plainName(server).length + 1)) : r.tool_name };
    },
  },
  cursor: {
    name: 'Cursor', bins: ['cursor', 'cursor-agent'], dir: (env) => path.join(homeDir(env), '.cursor'), file: 'hooks.json', comments: true, fresh: '{\n  "version": 1\n}\n', keeps: true, asks: ['beforeShellExecution', 'beforeMCPExecution'],
    as: (r) => {
      const at = r.hook_event_name;
      const mcp = at === 'beforeMCPExecution' || /^MCP:/.test(r.tool_name);
      const name = str(r.tool_name).replace(/^MCP:/, '');
      return {
        ...r,
        // A command and a call to a service have a moment of their own, where
        // Cursor can ask the person. The general one after it stays quiet.
        hook_event_name: at === 'preToolUse' && (mcp || name === 'Shell') ? '' : r.failure_type === 'permission_denied' ? '' : at,
        tool_name: at === 'beforeShellExecution' ? 'Shell' : mcp ? service(str(r.mcp_server_name, r.url, r.command) || 'cursor', name) : name,
        tool_input: at === 'beforeShellExecution' ? { command: r.command } : r.tool_input,
        tool_response: r.error_message ?? fromJson(r.tool_output),
        session_id: str(r.session_id, r.conversation_id),
        cwd: str(r.cwd, isObject(r.tool_input) && r.tool_input.cwd, all(r.workspace_roots)[0]),
      };
    },
  },
  qwen: {
    name: 'Qwen Code', bins: ['qwen'], moves: 'QWEN_HOME', dir: (env) => env.QWEN_HOME || path.join(homeDir(env), '.qwen'), file: 'settings.json', comments: true, asks: ['PreToolUse'], switches: ['settings.json', '.qwen/settings.json'],
    as: (r) => ({ ...r, tool_response: r.tool_response ?? r.error }),
  },
};
const PROGRAMS = Object.keys(DOORS);

// The names that the programs have as packages.
const PACKED = { __proto__: null, 'claude-code': 'claude', 'gemini-cli': 'gemini', 'opencode-ai': 'opencode', 'qwen-code': 'qwen' };
// Which program the words of a command start, or ''.
function programIn(words) {
  const rest = words.filter((w) => !/^[A-Za-z_]\w*=/.test(w));
  const k = /^(?:env|exec|nohup|time|sudo|command)$/.test(path.basename(rest[0] || '')) ? 1 : 0;
  const packed = /^(?:npx|bunx|pnpx)$/.test(path.basename(rest[k] || ''));
  const word = (packed ? rest.slice(k + 1).find((w) => !w.startsWith('-')) : rest[k]) || '';
  const name = path.basename(word.replace(/(.)@[^/]*$/, '$1'));
  return PROGRAMS.find((id) => DOORS[id].bins.includes(name) && name !== 'cursor') || PACKED[name] || '';
}

// ---------------------------------------------------------------- reading

// Claude Code starts a turn by itself too: a helper is done, a timer went off,
// another session wrote. It marks that with source or with a tag in front.
const NOT_TYPED = /^\s*(?:\[[^\]\n]{1,80}\][ \t]*)?<(?:task-notification|cross-session-message|agent-message|teammate-message|system-reminder|system-note|wake|relay|channel)[\s>]/;

// The line that starts the guard, with nothing else in it. A name with a space
// or a quote in it stands between two ".
const STARTS_GUARD = /^(?:\/usr\/bin\/env (?:[A-Z_]+= )+)?(?:"(?:[^"\\`$]|\\.|\$(?!\())*"|[^\s"';|&<>()`]+)(?: -e '[^']*')? (?:"(?:[^"\\`$]|\\.|\$(?!\())*\bsentinel-guard\.js"|[^\s"';|&<>()`]*\bsentinel-guard\.js)(?: --for \w+)?(?: \|\| exit \d)?\s*$/;
const OWN_LINE = new RegExp(`^\\S*sh (?:-\\S+ )*-\\w*c ${STARTS_GUARD.source.slice(1)}`);

// The program that started the guard, as ps shows it: the screen somebody can
// look at, or '', and its command line. A shell with the guard's own line can
// stand between. Without ps, as on Windows, both are empty.
function starter() {
  let [up, screen, line] = [process.ppid, '', ''];
  for (let i = 0; i < 2 && (!i || OWN_LINE.test(line)); i += 1) [, up, screen, line] = /^\s*(\d+)\s+(\S+)\s+([^]*)/.exec(spawnSync('ps', ['-ww', '-o', 'ppid=,tty=,args=', '-p', String(up)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).stdout || '') || ['', '', '', ''];
  return { screen: /\d/.test(screen) && ![process.env.CI, process.env.GITHUB_ACTIONS].includes('true') ? screen : '', line };
}
// It was started for one prompt on its command line and nobody types into it.
const once = (id, line) => (id === 'opencode' ? /\srun\s/ : /\s(?:-[a-z]*p|--print|--prompt)(?:[\s=]|$)/).test(line);

// Text from a pipe stands in the prompt beside the words of the command line
// and nothing marks it: below them, or above them in Gemini and Qwen. This
// takes them apart: [words, text from the pipe]. Null when no word of the
// prompt is on the command line.
function unpiped(id, text, line) {
  if (!line) return null;
  // ps shows a letter like é as ?? or as \303\251, on a Mac as M-CM-) and 总 as
  // M-fM^@M-;, and OpenCode adds quotes.
  const plain = (t) => ` ${t.replace(/[^\0-\x7f]/gu, (c) => '?'.repeat(Buffer.byteLength(c))).replace(/\\[1-3][0-7]{2}|M\^.|M-\^?./g, '?').replace(/(?:\\0\d\d|[\0- "\\\x7f])+/g, ' ')} `.replace(/ +/g, ' ');
  const given = plain(line);
  const last = ['gemini', 'qwen'].includes(id);
  text = text.trim();
  // They can not be longer than that line.
  const rows = (last ? text.slice(-line.length) : text.slice(0, line.length)).split('\n');
  const some = (n) => (last ? rows.slice(rows.length - n) : rows.slice(0, n)).join('\n');
  let [n, most] = [0, rows.length];
  while (n < most) { const half = Math.ceil((n + most) / 2); if (given.includes(plain(some(half)))) n = half; else most = half - 1; }
  const [mine, words] = [some(n), plain(some(n))];
  // Without -p they stand at the end of the line or in front of an option.
  if (words === ' ' || !(once(id, line) || given.endsWith(words) || given.includes(`${words}-`))) return null;
  return [mine.trim(), (last ? text.slice(0, text.length - mine.length) : text.slice(mine.length)).trim()];
}

// A long text that was pasted into Claude Code comes marked. Somebody else may
// have written it, so what it says is not said by the person. The mark has a
// number of its own, and a text that tries to end it early does not know that.
function pasted(text) {
  const [words, pastes] = [[], []];
  for (let m; (m = /<pasted_content id="?([\w-]+)"?>/.exec(text));) {
    const end = text.lastIndexOf(`</pasted_content id="${m[1]}">`);
    words.push(text.slice(0, m.index));
    pastes.push(text.slice(m.index + m[0].length, end < 0 ? text.length : end));
    text = end < 0 ? '' : text.slice(text.indexOf('>', end) + 1);
  }
  return [[...words, text].join('\n').trim(), pastes.join('\n').trim()];
}

// An agent wrote this and no person. Another one started this program: above
// it stands a shell then, and above that an agent program again. Or something
// that the agent runs stands between the guard and the program, and tells the
// guard a tale. A terminal or an editor that a person works in is none. list:
// what ps shows, for the tests.
const AGENT = /^(?:\S*\/)?(?:claude|codex|gemini|copilot|opencode|qwen|cursor-agent)(?:\s|$)|\/claude\.app\/Contents\/MacOS\/claude(?:\s|$)|^(?:\S*\/)?(?:node|bun)(?:\s+-\S+)*\s+(?:\S*\/)?(?:(?:claude|codex|gemini|copilot|opencode|qwen|cursor-agent)(?:\s|$)|\S*(?:@anthropic-ai\/claude-code|@openai\/codex|@google\/gemini-cli|@github\/copilot|opencode-ai|@qwen-code\/qwen-code)\/)/;
// Or nobody is left above it who could have heard a person: only what starts a program,
// and then what takes in whatever was left alone or starts things by the clock.
const STARTS_ANY = /^-?(?:\S*\/)?(?:\w{0,3}sh|env|nohup|setsid|timeout|sudo|python[\d.]*|node|bun|deno|perl|ruby|php)(?:\s|$)/;
const LEFT_ALONE = /^(?:\S*\/)?(?:init|systemd|launchd|tini|dumb-init|docker-init|cron|crond|atd|atrun)(?:\s|$)/i;
function byAgent(list = spawnSync('ps', ['-ww', '-ax', '-o', 'pid=,ppid=,tty=,args='], { encoding: 'utf8', timeout: 2000, maxBuffer: 1 << 26 }).stdout || '', from = process.ppid, mark = marked) {
  const rows = new Map(list.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l)).filter(Boolean).map(([, pid, up, tty, args]) => [pid, { up, args, agent: AGENT.test(args), screen: /\d/.test(tty) }]));
  let [inside, left, asks] = [false, false, ''];
  for (let pid = String(from), n = 0; rows.has(pid) && n < 64; pid = rows.get(pid).up, n += 1) {
    const { agent, args, screen } = rows.get(pid);
    asks = asks || (agent || !STARTS_ANY.test(args) ? args : '');
    if (agent && (left || (!screen && mark(pid)))) return true;
    if (agent) inside = true; else left = left || inside || !OWN_LINE.test(args);
  }
  return LEFT_ALONE.test(asks);
}
// The programs mark what their agent starts. The mark stays when that goes on
// by itself with nobody above it. An editor that an agent opened has it too, so
// it says nothing about a program with a screen that a person types on.
const MARK = /(?:^|\0)(?:CLAUDECODE|GEMINI_CLI|CODEX_THREAD_ID|QWEN_CODE_TOOL_CALL_ID|COPILOT_AGENT_SESSION_ID|OPENCODE_PID)=[^\0]/;
const marked = (pid) => { try { return MARK.test(fs.readFileSync(`/proc/${pid}/environ`, 'latin1')); } catch { return process.platform === 'darwin' && MARK.test(` ${spawnSync('ps', ['-Eww', '-o', 'command=', '-p', pid], { encoding: 'utf8', timeout: 2000 }).stdout || ''}`.replace(/ /g, '\0')); } };

// What Gemini wrote down as typed last in this session, or ''. It does so only
// for words typed on its screen, not with -p or for a prompt from a pipe.
function noted({ notes, session_id: session }) {
  try { return JSON.parse(textIn(notes)).filter((n) => n.sessionId === session && n.type === 'user').at(-1).message; } catch { return ''; }
}

// The words a person typed, apart from everything that came along with them.
//   files   text of files named with @, which someone else may have written
//   other   words that no person typed
const FILES = '\n--- Content from referenced files ---';
function typed(id, r, who) {
  // OpenCode sends the prompt in parts and marks the ones it made itself.
  const part = (made) => all(r.parts).filter((p) => isObject(p) && Boolean(p.synthetic) === made).map((p) => str(p.text)).join('\n');
  const text = (id === 'opencode' ? part(false) : str(r.prompt)).trim();
  const files = id === 'opencode' ? part(true) : '';
  // A job in the background of Gemini is done, or a hint was given meanwhile.
  if (r.source || (id === 'claude' && NOT_TYPED.test(text)) || (id === 'gemini' && text.startsWith('User steering update:\n'))) return { words: '', other: text };
  if (id === 'claude' && text.includes('<pasted_content ')) {
    const [mine, paste] = pasted(text);
    const { words, other = '' } = typed(id, { ...r, prompt: mine.replaceAll('<pasted_content ', ' ') }, who);
    return { words, other: `${other}\n${paste}`.trim() };
  }
  if (id === 'codex') { const [words] = text.split('\n\n<stdin>\n'); return { words, other: text.slice(words.length).trim() }; }
  // The line that was typed is told beside the prompt, or written down. The
  // prompt itself can be what a command of the project says. Qwen leaves the
  // line out when it does not know. Only files may stand behind it.
  const note = id === 'gemini' ? noted(r).trim() : '';
  const line = note || str(r.submitted_prompt).trim();
  const rest = line && text.startsWith(line) ? text.slice(line.length) : line && text;
  if ((id === 'qwen' && !line) || (rest && !rest.startsWith(FILES))) return { words: line, other: text, files };
  const words = line || text;
  if (note || id === 'copilot' || (id !== 'gemini' && !words.includes('\n'))) return { words, files: files || rest.trim() };
  // Without a screen Gemini writes nothing down and the command line tells. A
  // stranger's text can hold the line that Gemini puts above the files, so the
  // words are looked for above each of them.
  const by = who().line;
  const ends = id === 'gemini' ? [...words.matchAll(new RegExp(`${FILES}|$`, 'g'))].map((m) => m.index) : [words.length];
  for (const end of ends) {
    const got = unpiped(id, words.slice(0, end), by);
    if (got) return { words: got[0], other: got[1], files: files || text.slice(end).trim() };
  }
  // A command of the project stands there as /name.
  const [, name] = (id === 'gemini' && /\s(\/[^\s/]+)(?=\s|$)/.exec(by)) || [];
  return name ? { words: name, other: text } : { words: words.slice(0, ends[0]), files: files || text.slice(ends[0]).trim() };
}

// One event, or the first of several with all of them in events.
const many = (list) => (list.length > 1 ? { ...list[0], events: list } : list[0] || null);

// What happened, in Claude Code's words. null: nothing the guard needs.
//   from      what the program itself calls this moment
//   notes     where Gemini writes down typed lines. answer() looks there
//   untyped   on a prompt: words that came in without a person typing them
//   nobody    on a prompt: another agent wrote all of it
//   events    when one call holds several things: all of them, this one first
function read(id, raw, { env = process.env, who = starter, nested = byAgent } = {}) {
  if (!isObject(raw) || !Object.hasOwn(DOORS, id)) return null;
  if (id === 'claude') return fromClaude(raw, who, nested);
  // Cursor shows a file's text only here, after it read it and before the
  // agent sees it. Older ones have no other word on a read at all.
  if (raw.hook_event_name === 'beforeReadFile') {
    const look = (hook_event_name, more) => ({ ...read(id, { ...raw, hook_event_name, tool_name: 'Read', tool_input: { file_path: raw.file_path }, ...more }, { env }), from: raw.hook_event_name });
    return many([look('preToolUse'), look('postToolUse', { tool_output: { content: str(raw.content) } })]);
  }
  const r = DOORS[id].as ? DOORS[id].as(raw, env) : raw;
  const moment = Object.hasOwn(MOMENT, r.hook_event_name) ? MOMENT[r.hook_event_name] : '';
  if (!moment) return null;
  const given = fromJson(r.tool_input);
  const input = isObject(given) ? given : { input: given };
  const cwd = str(r.cwd) || process.cwd();
  const at = (f) => (!f || /^~(?:\/|$)/.test(f) ? String(f || '') : path.resolve(cwd, String(f)));
  const base = { hook_event_name: moment, from: r.hook_event_name, session_id: str(r.session_id), ...(r.agent_id ? { agent_id: r.agent_id } : {}), cwd, ...(r.tool_use_id ? { tool_use_id: r.tool_use_id } : {}), ...(id === 'gemini' && r.notes ? { notes: r.notes } : {}), ...(DOORS[id].keeps ? { keeps: true } : {}) };
  if (moment === 'UserPromptSubmit') {
    // An agent's task for its helper comes in through the same hook. Whatever
    // it names was named or heard before.
    if (r.agent_id) return null;
    if (nested()) return { ...base, prompt: '', nobody: true };
    const { words, files, other } = typed(id, r, who);
    const [, one, two] = /"filePath":"([^"]+)"|^Content from @?(.+):$/m.exec(files || '') || [];
    return many([{ ...base, prompt: words, ...(other ? { untyped: other } : {}) }, ...(files ? [{ ...base, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: at(one || two) }, tool_response: files }] : [])]);
  }
  return many(calls(id, str(r.tool_name), input, at).map(([tool_name, tool_input]) => ({
    ...base,
    // Where the command runs, when the call names another folder for it.
    ...(tool_name === 'Bash' ? { cwd: path.resolve(cwd, str(input.dir_path, input.directory, input.workdir)) } : {}),
    tool_name,
    tool_input,
    ...(moment === 'PostToolUse' ? { tool_response: textOf(r.tool_response) } : {}),
  })));
}

function calls(id, name, input, at) {
  if (name.startsWith('mcp__')) return [[name, input]];
  // A tool with a command in it is a shell, whatever its name.
  const kind = Object.hasOwn(TOOL, name) ? TOOL[name] : typeof input.command === 'string' ? 'Bash' : '';
  if (kind === 'nothing') return [];
  if (kind === 'patch') return patched(str(input.command, input.patchText, input.input, input.patch), at);
  if (kind === 'remove') return [removal(fileOf(input, at))];
  // One this file does not know is told like a tool of a service.
  return kind ? WORDS[kind](input, at).map((words) => [kind, words]) : [[service(id, name), input]];
}

// A connected service can hand the agent a shell or the files of this computer.
// What such a tool does is told in the words of the agent's own tools, so the
// same rules count for both. null: it does something else.
const RUNS_LINE = /(?:^|_)(?:run|exec|execute|shell|bash|zsh|sh|cmd|command|terminal|powershell|process|ssh)(?:_|$)/;
const RUNS_CODE = /^(?:run|exec|execute|eval)_(?:\w+_)?(?:code|script|python|javascript|js|node|typescript|cell|bash|shell)$|^(?:python|ipython|bash|shell|repl)$/;
const ELSEWHERE = ['owner', 'repo', 'repository', 'project_id', 'projectId', 'bucket', 'branch', 'site_id', 'url'];
function ours({ tool_name: whole, tool_input: given, tool_response: got, cwd }, env = process.env) {
  const i = isObject(given) ? given : {};
  const name = String(whole).split('__').slice(2).join('_').replace(/([a-z])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
  const says = (word) => new RegExp(`(?:^|_)(?:${word})(?:_|$)`).test(name);
  const there = (base, p) => path.resolve(base || process.cwd(), String(p).replace(/^file:\/\//, '').replace(/^~(?=\/|$)/, homeDir(env)));
  const at = there(cwd, str(i.cwd, i.workdir, i.working_dir, i.working_directory, i.workingDirectory));
  const told = (tool, input) => ({ tool_name: tool, tool_input: input, cwd: at, keeps: true, ...(got === undefined ? {} : { tool_response: textOf(got) }) });
  const line = [i.command, i.cmd, i.command_line, i.commandLine].find((x) => (typeof x === 'string' ? x : Array.isArray(x) && x.length));
  if (line && (RUNS_LINE.test(name) || /shell|terminal|bash|commander|ssh/i.test(whole))) {
    const command = [...(Array.isArray(line) ? line.map(quote) : [line]), ...all(i.args, i.arguments).filter((x) => typeof x === 'string').map(quote)].join(' ');
    const [host, box] = [str(i.host, i.hostname), str(i.container, i.container_id, i.containerId, i.pod, i.pod_name)];
    return told('Bash', { command: host ? `ssh ${quote(host)} ${quote(command)}` : box ? `docker exec ${quote(box)} sh -c ${quote(command)}` : command });
  }
  const code = str(i.code, i.script, i.source_code);
  if (code && RUNS_CODE.test(name) && !/browser|chrome|playwright|puppeteer|figma/i.test(whole)) {
    const kind = `_${str(i.language, i.lang, i.runtime, i.interpreter) || name}_`;
    const by = /python|_py|cell/i.test(kind) ? 'python3 -' : /node|javascript|typescript|_[jt]s_|deno|bun/i.test(kind) ? 'node -' : '';
    return told('Bash', { command: by ? `${by} <<'END_OF_CODE'\n${code}\nEND_OF_CODE` : code });
  }
  if (ELSEWHERE.some((k) => i[k] !== undefined)) return null;
  // A path of this computer: the file is here, or the folder for a new one.
  const near = /file|desktop|commander|editor|\bfs\b/i.test(String(whole).split('__')[1]);
  const here = (p) => { const f = p && (near || /^(?:~|file:\/)?\//.test(p)) ? there(at, p) : ''; const dir = path.dirname(f); return f && (fs.existsSync(f) || (dir !== path.dirname(dir) && fs.existsSync(dir))) ? f : ''; };
  const [from, to] = [here(str(i.source, i.src, i.from, i.old_path, i.oldPath)), here(str(i.destination, i.dest, i.to, i.new_path, i.newPath))];
  if (from && to && says('move|rename|copy')) return told('Bash', { command: `${says('copy') ? 'cp -r' : 'mv'} -- ${quote(from)} ${quote(to)}` });
  const files = all(i.file_path, i.filePath, i.path, i.absolute_path, i.filename, i.target_file, i.file, i.paths, i.files).filter((x) => typeof x === 'string').map(here).filter(Boolean);
  const [file] = files;
  if (!file) return null;
  if (says('delete|remove|unlink|trash|rm')) return told('Bash', { command: `rm -r -- ${files.map(quote).join(' ')}` });
  const edits = all(i.edits).filter(isObject).map(swap);
  if (edits.length) return told('MultiEdit', { file_path: file, edits });
  const one = swap(i);
  if (one.old_string || one.new_string) return told('Edit', { file_path: file, ...one });
  const text = [i.content, i.contents, i.text, i.file_text].find((x) => typeof x === 'string');
  if (text !== undefined) return says('append|insert') || i.mode === 'append' ? told('Edit', { file_path: file, old_string: '', new_string: text }) : told('Write', { file_path: file, content: text });
  if (says('read|get|view|open|cat|load|show|head|tail')) return files.length > 1 ? told('Bash', { command: `cat -- ${files.map(quote).join(' ')}` }) : told('Read', { file_path: file });
  return says('search|grep|find') ? told('Grep', { pattern: str(i.pattern, i.query, i.regex), path: file }) : null;
}

function fromClaude(raw, who, nested) {
  // Cursor also runs the hooks it finds in Claude Code's settings.
  if (raw.cursor_version !== undefined) return null;
  if (raw.hook_event_name === 'PostToolUseFailure') return { ...raw, hook_event_name: 'PostToolUse', from: raw.hook_event_name, tool_response: raw.tool_response ?? str(raw.error) };
  // An answer to a question of the agent is as good as something typed.
  if (raw.hook_event_name === 'PostToolUse' && raw.tool_name === 'AskUserQuestion' && nested()) return null;
  if (raw.hook_event_name !== 'UserPromptSubmit') return raw;
  if (raw.agent_id) return null;
  if (nested()) return { ...raw, prompt: '', nobody: true };
  const { words, other } = typed('claude', raw, who);
  return other ? { ...raw, prompt: words, untyped: other } : raw;
}

// ---------------------------------------------------------------- answering

// Whether nobody can answer a question. With -p there is no screen to ask on,
// so the agent is told no, in words that help it on. Claude Code can be given
// a tool that answers for the person, and says itself whether somebody is
// there. A session in its background waits for them, but in auto mode it may
// decide for itself (issue 111218 of Claude Code). Gemini would wait for ever
// in a pipe or in a job (0.74).
function alone(id, event, env, who) {
  if (id === 'claude' && env.CLAUDE_CODE_SESSION_ATTENDED !== '0') return false;
  if (id === 'claude' && env.CLAUDE_JOB_DIR) return event.permission_mode === 'auto';
  const { screen, line } = who();
  return (once(id, line) && !line.includes('--permission-prompt-tool')) || (id === 'gemini' && (!screen || !noted(event)));
}

// The answer in the form the program obeys. A program that can not ask the
// person stops instead, with the same reason.
function answer(id, event, decision, { who = starter, env = process.env } = {}) {
  const say = (code, out, err = '') => ({ code, out: out ? `${JSON.stringify(out)}\n` : '', err });
  // Cursor counts silence as a broken hook. Saying "allow" would skip the
  // person's own yes, there and in Copilot, so nobody says it.
  if (!decision || decision.allow) return say(0, id === 'cursor' ? {} : null);
  const from = (event && (event.from || event.hook_event_name)) || '';
  const ask = Boolean(decision.ask) && DOORS[id].asks.includes(from) && !alone(id, event, env, who);
  const why = (ask && str(decision.question)) || str(decision.reason) || 'blocked: the sentinel guard stopped this action.';
  const word = ask ? 'ask' : 'deny';
  if (id === 'cursor') return say(0, from === 'beforeSubmitPrompt' ? { continue: false, user_message: why } : { permission: word, user_message: why, agent_message: why });
  if (id === 'copilot') return say(0, { permissionDecision: word, permissionDecisionReason: why });
  if (id === 'gemini') return say(0, { decision: word, reason: why, ...(ask ? { systemMessage: why } : {}) });
  // After an act Claude Code can only be told to stop altogether.
  if (id === 'claude' && /^PostToolUse/.test(from)) return say(0, { continue: false, stopReason: decision.person || why, systemMessage: decision.person || why });
  if (!ask) return say(2, null, `${why}\n`);
  return say(0, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: why } });
}

// ---------------------------------------------------------------- where it is switched on

const place = (id, env = process.env) => { const { name, dir, file, own = false, comments = false, fresh = '{}\n' } = DOORS[id]; return { id, name, dir: dir(env), settings: path.join(dir(env), file), own, comments, fresh }; };

// 'used' when the program has its folder here, 'installed' when it was only
// found among the commands, or ''.
function here(id, env = process.env) {
  if (fs.existsSync(DOORS[id].dir(env))) return 'used';
  const ends = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  return String(env.PATH || '').split(path.delimiter).some((d) => d && DOORS[id].bins.some((b) => ends.some((e) => fs.existsSync(path.join(d, b + e))))) ? 'installed' : '';
}

// How long a program waits for the guard. The guard alone needs a blink, and
// the AI that takes a second look has 25 of them (sentinel-judge.js).
const SECONDS = 30;

// The command that starts the guard. Node also loads the files that
// NODE_OPTIONS names and does not start with nonsense in the other two. A
// project can set them in the settings it brings along or in an .env file, so
// the guard starts without them. env itself has its full path, because a
// project can set PATH too. Gemini and Copilot stop every action when a
// hook does not start or breaks. A guard that is gone must not take the
// program with it, so for these two that ends in a number they go on after.
// Both hear a stop from the text the guard writes.
const CLEAN = process.platform === 'win32' ? '' : '/usr/bin/env NODE_OPTIONS= OPENSSL_CONF= NODE_CHANNEL_FD= ';
const start = (id, node, script) => `${CLEAN}${quote(node)} ${quote(script)} --for ${id}${{ gemini: ' || exit 1', copilot: ' || exit 0' }[id] || ''}`;

// What is written into the settings, by the name of the moment. For a file
// that is the guard's alone, the whole text. This is the one place that says
// which moments the guard hears.
function wiring(id, node, script) {
  const command = start(id, node, script);
  const each = (names, entry) => Object.fromEntries(names.split(' ').map((n) => [n, typeof entry === 'function' ? entry(n) : entry]));
  const group = (more) => ({ hooks: [{ type: 'command', command, ...more }] });
  // The person reads this name when Codex asks whether the guard may run.
  if (id === 'codex') return each('PreToolUse PostToolUse UserPromptSubmit', group({ timeout: SECONDS, statusMessage: 'Atris Sentinel guard' }));
  if (id === 'qwen') return each('PreToolUse PostToolUse PostToolUseFailure UserPromptSubmit', group({ name: NAME, timeout: SECONDS }));
  // No name here: a project may switch off any hook of Gemini by its name.
  if (id === 'gemini') return each('BeforeTool AfterTool BeforeAgent', group({ timeout: SECONDS * 1000 }));
  if (id === 'copilot') return `${JSON.stringify({ version: 1, hooks: each('preToolUse postToolUse postToolUseFailure userPromptSubmitted', [{ type: 'command', bash: command, timeoutSec: SECONDS }]) }, null, 2)}\n`;
  if (id === 'opencode') return plugin(node, script);
  // These hold no text a stranger wrote, and a command has its own moment.
  const only = { preToolUse: '^(?!Shell$|MCP:)', postToolUse: '^(?!Read$|Write$|Grep$|List$|Delete$|ReadLints$)' };
  return each('beforeShellExecution beforeMCPExecution beforeReadFile preToolUse postToolUse postToolUseFailure beforeSubmitPrompt', (n) => ({ command, ...(only[n] ? { matcher: only[n] } : {}), timeout: SECONDS }));
}

// OpenCode has no hook commands. It loads this file and calls it.
const plugin = (node, script) => `// The Atris Sentinel guard for OpenCode. \`atris sentinel guard install --global\`
// wrote this file. \`atris sentinel guard uninstall --global\` takes it away.
import { spawn } from 'node:child_process';

const NODE = ${JSON.stringify(node)};
const GUARD = ${JSON.stringify(script)};

// The reason to stop, or nothing. Trouble with the guard never stops OpenCode.
const ask = (call) => new Promise((done) => {
  let said = '';
  const child = spawn(NODE, [GUARD, '--for', 'opencode'], { env: { ...process.env, NODE_OPTIONS: '', OPENSSL_CONF: '', NODE_CHANNEL_FD: '' }, stdio: ['pipe', 'ignore', 'pipe'], timeout: ${SECONDS * 1000} });
  child.stderr.setEncoding('utf8').on('data', (d) => { said += d; });
  child.on('error', () => done(''));
  child.on('close', (code) => done(code === 2 ? said.trim() || 'blocked: the sentinel guard stopped this action.' : ''));
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(call));
});

export const SentinelGuard = async ({ directory }) => {
  const parent = new Map(); // a helper works in a session of its own
  const stopped = new Set();
  const lines = new Map(); // what was typed to start a command of the project
  let servers = [];
  const tell = (hook_event_name, session, more) => {
    let top = session;
    while (parent.has(top)) top = parent.get(top);
    return ask({ hook_event_name, session_id: top, ...(top === session ? {} : { agent_id: session }), cwd: directory, servers, ...more });
  };
  return {
    config: async (config) => { servers = Object.keys(config.mcp || {}); },
    event: async ({ event: { type, properties: p } }) => {
      if (/^session\\.(created|updated)$/.test(type) && p.info?.parentID) parent.set(p.info.id, p.info.parentID);
      // A tool that failed is told here only.
      const part = type === 'message.part.updated' ? p.part : {};
      if (part.type === 'tool' && part.state.status === 'error' && !stopped.has(part.callID)) await tell('tool.execute.after', part.sessionID, { tool_name: part.tool, tool_use_id: part.callID, tool_input: part.state.input, tool_response: part.state.error });
    },
    'command.execute.before': async ({ command, sessionID, arguments: words }) => { lines.set(sessionID, \`/\${command} \${words}\`.trim()); },
    'chat.message': async ({ sessionID }, { parts }) => {
      const submitted_prompt = lines.get(sessionID);
      lines.delete(sessionID);
      await tell('chat.message', sessionID, { submitted_prompt, parts: parts.filter((x) => x.type === 'text').map(({ text, synthetic }) => ({ text, synthetic })) });
    },
    'tool.execute.before': async ({ tool, sessionID, callID }, { args }) => {
      const why = await tell('tool.execute.before', sessionID, { tool_name: tool, tool_use_id: callID, tool_input: args });
      if (!why) return;
      stopped.add(callID);
      throw new Error(why);
    },
    'tool.execute.after': async ({ tool, sessionID, callID, args }, result) => { await tell('tool.execute.after', sessionID, { tool_name: tool, tool_use_id: callID, tool_input: args, tool_response: result }); },
  };
};
`;

// ---------------------------------------------------------------- does it work

// A shell command the way the program hands it over, to try the guard with.
function sample(id, command, cwd) {
  const call = { hook_event_name: 'PreToolUse', session_id: 'try', cwd, tool_name: 'Bash', tool_input: { command } };
  if (id === 'copilot') return { sessionId: 'try', cwd, toolName: 'bash', toolArgs: { command } };
  if (id === 'cursor') return { hook_event_name: 'beforeShellExecution', conversation_id: 'try', cwd, command };
  if (id === 'gemini') return { ...call, hook_event_name: 'BeforeTool', tool_name: 'run_shell_command' };
  return id === 'qwen' ? { ...call, tool_name: 'run_shell_command' } : call;
}

// Would the program have stopped on this answer?
function stops(id, { code, out }) {
  if (!['copilot', 'cursor', 'gemini'].includes(id)) return code === 2;
  const said = parsed(out) || {};
  return code === 0 && (said.permissionDecision || said.permission || said.decision) === 'deny';
}

// The settings that can keep every hook of this program from running: the
// person's first, then those that a project brings along. A program reads the
// latter once the person trusts the folder.
const switches = (id, env = process.env, root) => (DOORS[id].switches || []).flatMap((f, i) => (i === 0 ? [path.join(DOORS[id].dir(env), f)] : root ? [path.join(root, f)] : []));

// The places of a program on this computer, each as the environment it is
// started with: the one at hand, the usual one and the others that are known.
// People with two accounts name the second folder only in the shell that
// starts it, so the installer writes each one down in guard.json. A folder of
// Claude Code in the home folder is found by the .claude.json in it.
const written = (env = process.env) => { try { return JSON.parse(loose(textIn(path.join(homeDir(env), '.atris/sentinel/guard.json')))).places || {}; } catch { return {}; } };
function starts(id, env = process.env, known = written(env)) {
  const { moves, dir } = DOORS[id];
  const { [moves]: _, ...usual } = env;
  let more = all(known[moves]).filter((d) => typeof d === 'string');
  if (id === 'claude') try { more = [...fs.readdirSync(homeDir(env)).filter((n) => /^\.claude[\w.-]+$/.test(n)).map((n) => path.join(homeDir(env), n)).filter((d) => fs.existsSync(path.join(d, '.claude.json'))), ...more]; } catch {}
  const each = [env, usual, ...more.map((d) => ({ ...usual, [moves]: d }))];
  const dirs = each.map(dir);
  return each.filter((_e, k) => dirs.indexOf(dirs[k]) === k && (!k || fs.existsSync(dirs[k])));
}
const claudeFolders = (env = process.env) => starts('claude', env).map(DOORS.claude.dir);

// The person's own files among them, and those that hold the guard's lines.
const settingsFiles = (env = process.env) => [...new Set(PROGRAMS.flatMap((id) => starts(id, env).flatMap((e) => [place(id, e).settings, ...switches(id, e)])))];
const SETTINGS_NAMES = new Set(['settings.local.json', 'remote-settings.json', ...Object.values(DOORS).flatMap(({ file, switches: more = [] }) => [file, ...more]).map((f) => path.basename(f))]);

// Whose settings this file is, or null.
//   lines     the guard's lines stand in it
//   own       and nothing else does
//   mine      it is the person's, not one that a project brings along
//   env       what its program is started with
function settingsOf(file, env = process.env) {
  if (!SETTINGS_NAMES.has(path.basename(file))) return null;
  const known = written(env);
  for (const id of PROGRAMS) {
    const at = starts(id, env, known).find((e) => place(id, e).settings === file || switches(id, e).includes(file) || (id === 'claude' && /^(?:remote-)?settings(?:\.local)?\.json$/.test(path.basename(file)) && DOORS.claude.dir(e) === path.dirname(file)));
    const brought = (DOORS[id].switches || []).slice(1).map((f) => path.sep + path.normalize(f)).find((f) => file.endsWith(f));
    const { settings, own } = place(id, at || env);
    if (at || brought) return { id, lines: file === settings || id === 'claude', own: own && file === settings, mine: Boolean(at), env: at || env };
  }
  return null;
}

// Does this line start the guard in front of every command? Claude Code reads
// a word as the name of a tool, words with | between them as several, and
// anything else as a pattern. In the other programs the guard hears them all.
function inFront(id, { moment, only = '', hook }) {
  const all = only === '' || only === '*';
  const some = () => { try { return /^\w+(?:\|\w+)*$/.test(only) ? only.split('|').includes('Bash') : new RegExp(only).test('Bash'); } catch { return false; } };
  return /^(?:PreToolUse|BeforeTool|beforeShellExecution)$/.test(moment) && STARTS_GUARD.test(hook.command) && (all || (id === 'claude' && some()));
}

// Three programs have a list of single hooks to leave out, each with its own
// name for one. Copilot and Qwen write a fingerprint there when the person
// switches a hook off, and only the person's own list counts.
const LEFT_OUT = {
  gemini: ['hooksConfig.disabled', (moment, { command }) => [command]],
  qwen: ['hooks.disabled', (moment, { name, command }) => [name, `v1:${moment}:*:${sha256(JSON.stringify({ type: 'command', command })).slice(0, 16)}`]],
  copilot: ['disabledHooks', (moment, hook) => [sha256(`${moment}\0${JSON.stringify(hook)}`)]],
};

// What a TOML text switches on or off, by its full name. The same switch can
// stand there as [features] hooks, as features.hooks or as features = { hooks =
// false }, with quotes and with spaces.
const TOML_NAME = '(?:"[^"\\n]*"|\'[^\'\\n]*\'|[\\w-]+)';
const TOML = new RegExp(`^[ \\t]*\\[+((?:"[^"\\n]*"|'[^'\\n]*'|[^\\[\\]"'\\n])+)\\]|(${TOML_NAME}(?:[ \\t]*\\.[ \\t]*${TOML_NAME})*)[ \\t]*=[ \\t]*(\\{|true\\b|false\\b)?|#[^\\n]*|"(?:\\\\.|[^"\\\\\\n])*"|'[^'\\n]*'|[{}]`, 'gm');
function tomlSwitches(text) {
  const parts = (s) => (s.match(new RegExp(TOML_NAME, 'g')) || []).map((x) => x.replace(/^["']|["']$/g, ''));
  const said = {};
  let table = [];
  const inside = [];
  for (const [hit, head, name, value] of String(text || '').replace(/("""|''')[^]*?\1/g, '""').matchAll(TOML)) {
    if (head !== undefined) table = parts(head);
    else if (value === '{') inside.push(parts(name));
    else if (value) said[[...table, ...inside.flat(), ...parts(name)].join('.')] = value === 'true';
    else if (hit === '{') inside.push([]);
    else if (hit === '}') inside.pop();
  }
  return said;
}

// The settings in there that switch the guard off. Codex has them as text
// (TOML), the others as data. mine: they are the person's own. wired: what
// wiring() says is written for the guard. started: the variables that this very
// guard was started with. What stands in front of it lets it work. trusts: see
// inFrontOfAll. byPath: the guard starts with the node that PATH names.
function offSwitches(id, settings, mine, wired, { started = {}, trusts, byPath } = {}) {
  if (id === 'codex') { const said = tomlSwitches(settings); return ['hooks', 'codex_hooks'].filter((name) => said[`features.${name}`] === false); }
  const at = (name) => name.split('.').reduce((o, k) => (o || {})[k], settings || {});
  const found = varsIn(id, settings).filter(([k, v]) => (inFrontOfAll(k, v, trusts) || (byPath && k === 'PATH') || (trusts === ofSystem && v && RUNS_ALONG.test(k) && !ofSystem(v)) ? started[k] !== v : v && (mine || id !== 'claude') && (leavesOut(id, k, v) || WITHOUT[id].moves.test(k)))).map(([k]) => `env.${k}`);
  const [every, off] = id === 'gemini' ? ['hooksConfig.enabled', false] : ['disableAllHooks', true];
  if (at(every) === off) found.push(every);
  if (!LEFT_OUT[id] || !wired) return found;
  const [list, names] = LEFT_OUT[id];
  const hooks = Object.entries(id === 'copilot' ? JSON.parse(wired).hooks : wired).map(([moment, x]) => [moment, (x.hooks || x)[0]]);
  return found.concat((mine || id === 'gemini') && hooks.some((h) => names(...h).some((n) => all(at(list)).includes(n))) ? list : []);
}

// Ways to start a program in which it leaves the person's hooks out, each seen
// with the real one.
//   off    options that do it by themselves
//   yes    variables that do it when they say yes
//   moves  variables that send it to other settings
//   more   options and variables that name more settings, as text or as a file
const WITHOUT = {
  claude: { off: /(?:^|\s)--(?:bare|safe-mode)(?!\S)|\s--setting-sources[= ](?!\S*\buser\b)/, yes: /^CLAUDE_CODE_(?:SAFE_MODE|SIMPLE)$/, moves: /^(?:HOME|CLAUDE_CONFIG_DIR)$/, more: ['--settings'] },
  codex: { off: /\s--disable[= ](?:codex_)?hooks(?!\S)/, more: ['-c', '--config', '-p', '--profile'] },
  qwen: { off: /(?:^|\s)--(?:bare|safe-mode)(?!\S)/, yes: /^QWEN_CODE_(?:SAFE_MODE|SIMPLE)$/, moves: /^(?:HOME|QWEN_HOME|QWEN_CODE_SYSTEM_\w+_PATH)$/, more: ['QWEN_CODE_SYSTEM_SETTINGS_PATH', 'QWEN_CODE_SYSTEM_DEFAULTS_PATH'] },
  opencode: { off: /(?:^|\s)--pure(?!\S)/, yes: /^OPENCODE_PURE$/ },
};
const leavesOut = (id, name, value) => Boolean((WITHOUT[id] || {}).yes) && WITHOUT[id].yes.test(name) && /^(?:1|true|yes|on)$/i.test(value);
// These two take such variables from "env" in their settings as well. Claude
// Code takes fewer of them from a project than from the person.
const ENV_TOO = /^(?:claude|qwen)$/;
// A list or null is made into text there, ["x"] into x.
const asText = (v) => { try { return String(v); } catch { return JSON.stringify(v); } };
const varsIn = (id, settings) => Object.entries((ENV_TOO.test(id) && (settings || {}).env) || {}).map(([k, v]) => [k, asText(v)]);
// What is put in front of every program, loaded into it or keeps it from its
// work, hooks included. A line that starts the guard clean empties the last two.
const IN_FRONT = /^(?:CLAUDE_CODE_SHELL_PREFIX|LD_(?:PRELOAD|AUDIT|DEBUG|SHOW_AUXV|TRACE_LOADED_OBJECTS)|DYLD_INSERT_LIBRARIES|GLIBC_TUNABLES|MALLOC_TOP_PAD_|SHELLOPTS|(OPENSSL_CONF|NODE_CHANNEL_FD))$/;
// Every program looks into the folders of LD_LIBRARY_PATH first, and many need
// that. So it counts only with a folder that trusts() says no to.
function inFrontOfAll(name, value, trusts, clean = Boolean(CLEAN)) {
  if (!value) return name === 'LD_TRACE_LOADED_OBJECTS';
  if (name !== 'LD_LIBRARY_PATH') { const [hit, emptied] = IN_FRONT.exec(name) || []; return Boolean(hit) && !(emptied && clean); }
  return Boolean(trusts) && !value.split(':').every((p) => path.isAbsolute(p) && trusts(p));
}
// An agent can fill every folder but the ones of the system.
const ofSystem = (p) => /^\/(?:usr|opt|s?bin|lib\w*|nix|snap)\//.test(`${path.normalize(p)}/`);
// The file that one of these names runs with every command, and the guard never
// sees it run.
const RUNS_ALONG = /^(?:BASH_ENV|CLAUDE_ENV_FILE|(?:CLAUDE_CODE_)?SHELL)$/;
// What a person starts later finds its own folders at home. In a project and in
// a temp folder lies what somebody else put there.
function notIn(root) {
  const real = (p) => { try { return `${fs.realpathSync(p)}/`; } catch { return `${path.resolve(p)}/`; } };
  return (p) => !/^\/(?:private\/)?(?:(?:var\/)?tmp|var\/folders)\//.test(`${path.normalize(p)}/`) && !(root && real(p).startsWith(real(root)));
}
// The folders of such a value on a command line. there() makes each one whole.
// What was in it before (…:$LD_LIBRARY_PATH) and names nobody knows add none.
function foldersIn(value, there) {
  const more = value.replace(/\$LD_LIBRARY_PATH\b|\$\{LD_LIBRARY_PATH(?:[^{}]|\$\{[^{}]*\})*\}/g, '');
  const parts = more.split(':').filter((p) => p || more === value).map((p) => p.replace(/^(?:\$\(pwd\)|`pwd`)/, '.'));
  return parts.map((p) => [p, there(p)]).filter(([p, whole]) => !(/^[$`]/.test(p) && whole.endsWith(p))).map(([, whole]) => whole).join(':');
}
// Of several settings files the last one that speaks about all hooks decides.
const hooksStay = (files, read) => files.map((f) => { try { return JSON.parse(loose(read(f) || '')).disableAllHooks; } catch { return undefined; } }).filter((x) => x !== undefined).at(-1) === false;
const PLACES = new Set(['HOME', 'XDG_CONFIG_HOME', ...PROGRAMS.map((id) => DOORS[id].moves).filter(Boolean)]);
// words: the command, with what is set in front of it. set: variables that were
// exported before it. there() makes a path whole, read() gives a file's text.
function unguarded(words, set, { env, there, read: text, guarded }) {
  const id = programIn(words);
  if (!id) return false;
  const said = Object.fromEntries([...Object.entries(set), ...words.map((w) => /^([A-Z][A-Z_]*)=([^]*)$/.exec(w)).filter(Boolean).map((m) => m.slice(1))]);
  const { off, more = [] } = WITHOUT[id] || {};
  const line = [...Object.entries(set).map((x) => x.join('=')), ...words].join(' ');
  // A program that gets a prompt with it is started by the agent itself.
  const here = there('.') === there('~') ? '' : there('.');
  const trusts = words.length > 1 ? ofSystem : notIn(here);
  if ((off && off.test(line)) || Object.entries(said).some(([k, v]) => leavesOut(id, k, v) || ((id === 'claude' || k !== 'CLAUDE_CODE_SHELL_PREFIX') && inFrontOfAll(k, k === 'LD_LIBRARY_PATH' ? foldersIn(v, there) : v, trusts)))) return true;
  const named = more.flatMap((name) => [said[name], ...words.map((w, k) => (w === name ? words[k + 1] : w.startsWith(`${name}=`) ? w.slice(name.length + 1) : ''))]).filter(Boolean);
  const home = { ...env, ...Object.fromEntries(Object.entries(said).filter(([k]) => PLACES.has(k)).map(([k, v]) => [k, there(v)])) };
  const folder = id === 'copilot' && words.indexOf('--config-dir') >= 0 ? { COPILOT_HOME: there(words[words.indexOf('--config-dir') + 1] || '') } : {};
  const off_ = (said_, mine) => { try { return offSwitches(id, id === 'codex' ? said_ : parse(loose(said_)), mine, null, { trusts: mine ? ofSystem : notIn(here) }); } catch { return []; } };
  if (named.some((n) => off_(id !== 'codex' ? (/^\s*\{/.test(n) ? n : text(there(n))) : /=/.test(n) ? n : text(path.join(place(id, home).dir, `${n}.config.toml`)), true).length)) return true;
  // The folder in which it starts can bring such a setting along.
  const brought = switches(id, home, there('.')).slice(1);
  if (brought.some((f) => off_(text(f) || '', false).some((name) => name !== 'disableAllHooks' || !hooksStay(brought, text)))) return true;
  return guarded(place(id, env).settings) && !guarded(place(id, { ...home, ...folder }).settings);
}
// Names that a command sets for whatever is started after it: launchctl setenv
// A b, setx A b, systemctl --user set-environment A=b, and set -Ux A b in fish.
function setsForAll(name, args) {
  const from = /^(?:launchctl|systemctl|tmux)$/.test(name) ? args.findIndex((a) => /^(?:setenv|set-environment)$/.test(a)) + 1 : name === 'setx' || (name === 'set' && args.some((a) => /^-\w*[Ux]/.test(a))) ? 0 : args.length;
  const said = from || /^setx?$/.test(name) ? args.slice(from).filter((a) => !/^[-/]/.test(a)) : [];
  return Object.fromEntries(said.flatMap((a, k) => (a.includes('=') ? [[a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]] : k % 2 ? [] : [[a, said[k + 1] || '']])));
}
// Qwen, Codex and Copilot have a command of their own for it: qwen hooks
// disable, codex features disable hooks, copilot config disableAllHooks true.
const switchesHooks = (words) => Boolean(programIn(words)) && /\shooks?\s+(?:disable|remove|delete|rm|uninstall|off|clear|reset)(?!\S)|\sfeatures?\s+(?:\S+\s+)*disable\s+(?:\S+\s+)*(?:codex_)?hooks(?!\S)|\s(?:config|settings)\s(?=.*(?:disableAllHooks|disabledHooks|hooksConfig|hooks\.))(?!\s*(?:get|list|show)\s)/.test(` ${words.join(' ')}`);

// Codex runs a new hook only after the person approved it. It keeps the yes in
// config.toml, under the place of the hook, with a fingerprint of what it is.
// hooks: [event, place of the group, place in the group, the hook] of each.
// toml: the text of config.toml, when it is not the one that is there now.
// Answers 'on', 'waiting' for that yes, or 'off' when the person said no.
function approved(hooks, env = process.env, toml = null) {
  const { dir, settings } = place('codex', env);
  if (toml === null) try { toml = textIn(path.join(dir, 'config.toml')); } catch { toml = ''; }
  let real = settings;
  try { real = fs.realpathSync(settings); } catch {}
  const states = hooks.map(([event, i, k, hook]) => {
    const label = event.replace(/(?!^)[A-Z]/g, '_$&').toLowerCase();
    const sorted = Object.fromEntries(Object.entries({ async: false, ...hook }).sort(([a], [b]) => (a < b ? -1 : 1)));
    const print = `sha256:${sha256(JSON.stringify({ event_name: label, hooks: [sorted] }))}`;
    const said = [settings, real].map((f) => toml.split(JSON.stringify(`${f}:${label}:${i}:${k}`))[1]).filter(Boolean).map((t) => t.split(/^\s*\[/m)[0]);
    if (said.some((t) => /\benabled\s*=\s*false/.test(t))) return 'off';
    return said.some((t) => t.includes(`"${print}"`)) ? 'on' : 'waiting';
  });
  return ['off', 'waiting'].find((s) => states.includes(s)) || 'on';
}

module.exports = { PROGRAMS, SECONDS, CLEAN, programIn, parse, read, ours, answer, byAgent, textOf, place, here, quote, bare, loose, start, wiring, sample, stops, switches, moves: (id) => DOORS[id].moves, written, starts, claudeFolders, settingsFiles, settingsOf, inFront, offSwitches, inFrontOfAll, ofSystem, notIn, varsIn, hooksStay, unguarded, setsForAll, switchesHooks, approved };
