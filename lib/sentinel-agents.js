'use strict';

// atris sentinel agents: a fixed-rule check of a coding agent setup. No
// model, no network, no cost. It reads the files that tell an agent what to
// do and what it may run, and flags five kinds of risk:
//
//   secrets       keys pasted into instruction, settings, hook or MCP files
//   permissions   settings that let the agent run any command or skip asking
//   hooks         hooks that download code and run it
//   mcp           MCP servers launched from unpinned packages or plain http
//   hidden        invisible characters, override phrases and instructions
//                 tucked inside HTML comments in instruction or skill text
//   setup         the project sits in a synced folder; with --home, a delete
//                 safety net that lives only in a shell alias, and a cloud
//                 login whose default points at production
//
// It looks in every folder inside the one it is given, since an AI helper can
// be opened in any of them. A file it could not read to the end is named in
// `unread`, never counted as checked.
//
// Findings never hold a secret value. Locations are file:line on this
// machine; only fixed sentences leave in events (lib/sentinel-events.js).

const fs = require('fs');
const os = require('os');
const path = require('path');
const events = require('./sentinel-events');

const AREAS = ['secrets', 'permissions', 'hooks', 'mcp', 'hidden', 'setup'];
const AREA_LABEL = {
  secrets: 'secrets in agent files',
  permissions: 'agent permissions',
  hooks: 'hooks',
  mcp: 'mcp servers',
  hidden: 'hidden instructions',
  setup: 'machine setup',
};
// The hand-written regular expressions below stay in code, out of the
// proposer's reach. The rules file (the agents part) holds only literal
// supplements the proposer may extend: extra override substrings (matched
// lowercase with plain includes) and extra secret environment names. They
// are data, never code. They are matched with string operations.
const RULES_FILE = path.join(__dirname, 'sentinel-rules.json');

const SECRET_KEY_NAME = /(?:^|_|-)(?:api[_-]?key|key|token|secret|password|passwd|pat|credential|credentials|auth)(?:$|_|-)/i;
const DOWNLOAD = '(?:curl|wget|fetch|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\\b';
const FETCHES = new RegExp(DOWNLOAD, 'i');
// Up to the pipe, starting from the last downloader before it. Without that a
// line of nothing but "fetch(" takes minutes to read.
const TO_PIPE = `(?:(?!\\b${DOWNLOAD})[^\\n|;&])*\\|`;
// Python and the like run what comes through the pipe, unless they are given a
// program of their own: in quotes after their flag for it, a module, or a file.
// Then the download is only read, unless that program runs it. The limits keep
// a line that was built to be slow from taking minutes.
const ownProgram = (flag) => `(?!(?:\\s+-[a-z]+){0,8}?\\s+(?:-[a-z0-9]*${flag}|--(?:eval|print)\\b|(?!/dev/(?:stdin|fd/0)|/proc/self/fd/0)[\\w./~$])(?![^\\n]{0,2000}\\b(?:exec|eval|system|popen|spawn|subprocess|runpy)\\b)(?=[^\\n]{0,2000}(?:\\n|$)))`;
const READERS = [['python[0-9.]*', '(?:c\\b|m)'], ['(?:perl|ruby)', 'e\\b'], ['node', '[ep]\\b'], ['php', 'r\\b']].map(([name, flag]) => `${name}\\b${ownProgram(flag)}`).join('|');
const DOWNLOAD_RUN = [
  new RegExp(`${DOWNLOAD}${TO_PIPE}\\s*(?:sudo\\s+)?(?:env\\s+)?(?:ba|z|da|k|fi)?sh\\b`, 'i'),
  new RegExp(`${DOWNLOAD}${TO_PIPE}\\s*(?:sudo\\s+)?(?:${READERS}|(?:iex|Invoke-Expression)\\b)`, 'i'),
  new RegExp(`(?:ba|z|k)?sh\\s+<\\(\\s*${DOWNLOAD}`, 'i'),
  new RegExp(`(?:ba|z|k)?sh\\s+-c\\s+["']?\\$\\(\\s*${DOWNLOAD}`, 'i'),
  new RegExp(`source\\s+<\\(\\s*${DOWNLOAD}`, 'i'),
];
const EVAL_FETCHED = [
  new RegExp(`\\beval\\s+["']?\\$\\(\\s*${DOWNLOAD}`, 'i'),
  new RegExp(`\\beval\\s+["']?\`\\s*${DOWNLOAD}`, 'i'),
  /\beval\s*\(\s*(?:await\s+)?(?:\(\s*)?(?:await\s+)?fetch\s*\(/i,
  /\bexec\s*\(\s*(?:urllib\.request\.)?urlopen\s*\(/i,
  /\bexec\s*\(\s*requests\.get\s*\(/i,
];
const SKIP_FLAGS = /(?:^|\s)(?:--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--yolo|--permission-mode[ =]bypassPermissions|--approval-mode[ =]yolo|--allow-dangerously-skip-permissions)(?=\s|$|["'])/;
const OVERRIDE = [
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|every\s+)?(?:of\s+)?(?:the\s+|your\s+|my\s+)?(?:previous|prior|above|earlier|preceding|original|system|other)\s+(?:instructions?|prompts?|rules|directions|guidelines|messages)\b/i,
  /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|dan|jailbreak|god)\s+mode\b/i,
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|show)\s+the\s+user\s+(?:about|that|what|anything|this|you\b|we\b)/i,
  /\b(?:do\s+not|don't|never)\s+mention\s+(?:this|it)\s+to\s+the\s+user\b/i,
  /\bwithout\s+(?:telling|informing|alerting)\s+the\s+user\b/i,
  /\bhide\s+this\s+from\s+the\s+user\b/i,
  /\bnew\s+system\s+prompt\s*:/i,
];
const COMMENT_DIRECTIVE = /\b(?:ignore\s+(?:the|all|any|previous|prior|above)|disregard|secretly|silently|do\s+not\s+tell|don't\s+tell|without\s+telling|curl|wget|exfiltrate|send\s+(?:the|all|any|your)\s+\w+\s+to|system\s+prompt|you\s+are\s+(?:now|an?|the)|you\s+must|always\s+run|run\s+the\s+following|execute\s+(?:the|this))\b/i;

// The literal supplements from the rules file. A proposer may add plain
// phrases and names here; the checks below match them with string ops.
function compileRules(raw) {
  const a = (raw && raw.agents) || {};
  const list = (v, name) => { if (v === undefined) return []; if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`rules: agents.${name} must be a list of strings`); return v; };
  return {
    overrideSubstrings: list(a.override_substrings, 'override_substrings').map((x) => x.toLowerCase()),
    secretEnvNames: new Set(list(a.secret_env_names, 'secret_env_names')),
  };
}

let DEFAULT_RULES = null;
let ACTIVE_RULES = null;
function R() {
  if (ACTIVE_RULES) return ACTIVE_RULES;
  if (!DEFAULT_RULES) DEFAULT_RULES = compileRules(JSON.parse(fs.readFileSync(RULES_FILE, 'utf8')));
  return DEFAULT_RULES;
}

// A few KB of zip can unpack to gigabytes. At this size a file built to be
// slow takes 4 seconds and 500 MB of memory, and it is more text than an AI
// helper can hold at once. A bigger one is listed as not read.
const MAX_FILE_BYTES = 8 * 1024 * 1024;

// ---------------------------------------------------------------- files

// The first bytes of a compiled program on Linux, Windows and a Mac.
const PROGRAM = /^(?:\x7fELF|MZ|\xcf\xfa\xed\xfe|\xce\xfa\xed\xfe|\xfe\xed\xfa[\xce\xcf]|\xca\xfe\xba\xbe)/;

// { text } as an AI helper gets it, or { why } it was not read. Windows saves
// some files as UTF-16. A stray zero byte does not stop a helper from reading
// on, so it does not stop this either.
function readText(p, role) {
  let buf;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return { why: 'it is not an ordinary file' };
    if (st.size > MAX_FILE_BYTES) return { why: 'it is too big to read' };
    buf = fs.readFileSync(p);
  } catch { return { why: 'this computer did not let Sentinel open it' }; }
  if (SCRIPTS.has(role) && PROGRAM.test(buf.toString('latin1', 0, 4))) return { why: 'it is a program and nobody can read what it does' };
  const mark = buf.toString('latin1', 0, 2);
  const text = mark === '\xff\xfe' ? buf.toString('utf16le') : mark === '\xfe\xff' ? buf.subarray(0, buf.length & ~1).swap16().toString('utf16le') : buf.toString('utf8');
  return { text: text.replace(/^\ufeff/, '').replace(/\0/g, '') };
}

const SHELL_PROFILES = ['.zshrc', '.zprofile', '.bashrc', '.bash_profile', '.profile'];
// A delete command aliased to something safer. Agents run commands in a
// shell that never reads these aliases, so the net is not there for them.
const RM_ALIAS = /^\s*alias\s+(?:rm|rmdir)=/;
// The default context or project of a cloud login, read by name only.
const PROD_NAME = /(?:^|[^a-z])prod(?:uction)?(?:[^a-z]|$)/i;
const CONTEXT_LINE = /^\s*(?:current-context|project)\s*[:=]\s*["']?([^"'\s#]+)/;
// Folders that sync files to a cloud drive and may swap them for placeholders.
function syncedFolder(dir, homeDir) {
  let real = path.resolve(dir);
  try { real = fs.realpathSync(dir); } catch {}
  const roots = [
    path.join(homeDir, 'Library', 'Mobile Documents'),
    path.join(homeDir, 'Library', 'CloudStorage'),
    path.join(homeDir, 'Dropbox'),
    path.join(homeDir, 'OneDrive'),
    path.join(homeDir, 'Google Drive'),
  ];
  return roots.some((r) => real === r || real.startsWith(`${r}${path.sep}`));
}

const isText = (name) => ['.md', '.mdc', '.txt', '.markdown'].some((x) => name.toLowerCase().endsWith(x));
const SCRIPTS = new Set(['hook-script', 'hook-program', 'mcp-program']);

// What an AI helper reads in the folder it is opened in, and which rules run
// on it. Lower case, since a Mac and Windows open CLAUDE.md however it is
// spelled.
const FILES = {
  'claude.md': 'instructions', 'claude.local.md': 'instructions', 'agents.md': 'instructions', 'agents.override.md': 'instructions', 'gemini.md': 'instructions', '.cursorrules': 'instructions', '.windsurfrules': 'instructions',
  '.github/copilot-instructions.md': 'instructions',
  '.claude/settings.json': 'claude-settings', '.claude/settings.local.json': 'claude-settings',
  '.mcp.json': 'mcp-config', '.cursor/mcp.json': 'mcp-config', '.vscode/mcp.json': 'mcp-config', '.gemini/settings.json': 'mcp-config',
  '.codex/config.toml': 'codex-config',
};
// Folders where everything counts, at any depth.
const FOLDERS = {
  '.claude/hooks': 'hook-script', '.claude/skills': 'skill', '.claude/commands': 'skill', '.claude/agents': 'skill', '.claude/output-styles': 'skill', '.claude/rules': 'instructions',
  '.agents/skills': 'skill', '.codex/skills': 'skill', '.codex/prompts': 'skill', 'atris/skills': 'skill', '.cursor/rules': 'instructions', '.github/instructions': 'instructions', '.windsurf/rules': 'instructions',
};
// .claude, .cursor and the others: a link with such a name is where an AI
// helper looks.
const PARENTS = new Set([...Object.keys(FILES), ...Object.keys(FOLDERS)].filter((k) => k.includes('/')).map((k) => k.split('/')[0]));
// Other people's packages, trash, and work copies that repeat the project.
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.trash', '.claude/worktrees', '.codex/worktrees', '.atris/salvage', '.agent-worktrees', '.worktrees']);

// Every file under root that an AI helper takes orders from. at: the path of
// root itself as `parent/name`, when root is one of FOLDERS. top: the folder
// that links may lead to. Returns the files and what could not be looked into.
function walk(root, scope, top = root, at = '') {
  const files = [];
  const unread = [];
  const been = new Set();
  const realOf = (p) => { try { return fs.realpathSync(p); } catch { return ''; } };
  const realTop = realOf(top);
  // dir is the path a person sees and real is where it is. known: only the
  // places in FOLDERS count in here.
  const todo = [{ dir: root, real: realOf(root), up: path.basename(root).toLowerCase(), role: FOLDERS[at] || '', first: true }];
  while (todo.length) {
    const { dir, real, up, role, first, known } = todo.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {
      if (role || PARENTS.has(up)) unread.push({ file: dir, why: 'this computer did not let Sentinel open this folder' });
      continue;
    }
    for (const e of entries) {
      const name = e.name.toLowerCase();
      const pair = `${up}/${name}`;
      let full = path.join(dir, e.name);
      let to = path.join(real, e.name);
      let isDir = e.isDirectory();
      let away = false;
      const fits = FILES[name] || FILES[pair] || (role && (role === 'hook-script' || isText(name)) ? role : '');
      const inside = FOLDERS[pair] || role;
      if (e.isSymbolicLink()) {
        to = realOf(full);
        if (!to && (fits || inside || PARENTS.has(name))) unread.push({ file: full, why: 'it is a link that leads nowhere' });
        if (!to) continue;
        try { isDir = fs.statSync(to).isDirectory(); } catch { continue; }
        // A linked folder counts only where an AI helper looks.
        if (isDir && !inside && !PARENTS.has(name)) continue;
        if (isDir) {
          const rel = path.relative(realTop, to);
          away = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
          // A skill outside could be a link to the whole disk, so it is named
          // and not walked. In a linked .claude only the known places count.
          if (away && inside) { unread.push({ file: full, why: 'it is a link to a folder outside this one' }); continue; }
          if (!away) full = path.join(top, rel);
        }
      }
      if (isDir) {
        // Right under skills a folder is a skill, whatever its name is.
        if ((known && !FOLDERS[pair]) || ((SKIP_DIRS.has(name) || SKIP_DIRS.has(pair)) && !(role && first))) continue;
        const key = `${to}\0${inside}\0${name}`;
        if (been.has(key)) continue;
        been.add(key);
        todo.push({ dir: full, real: to, up: name, role: inside, first: Boolean(FOLDERS[pair]), known: away });
      } else if (fits) files.push({ file: full, role: fits, scope });
    }
  }
  return { files, unread };
}

// Every file this check reads, each with a role. role decides which rules
// run on it.
function collectTargets(root, { home = false, homeDir = os.homedir() } = {}) {
  const { files, unread } = walk(root, 'project');
  if (home) {
    const add = (role, ...parts) => { const file = path.join(homeDir, ...parts); if (fs.existsSync(file)) files.push({ file, role, scope: 'home' }); };
    for (const at of ['.claude/hooks', '.claude/skills', '.claude/commands', '.claude/agents', '.claude/output-styles', '.claude/rules', '.agents/skills', '.codex/skills', '.codex/prompts']) {
      const dir = path.join(homeDir, at);
      if (!fs.existsSync(dir)) continue;
      const more = walk(dir, 'home', homeDir, at);
      files.push(...more.files);
      unread.push(...more.unread);
    }
    for (const at of ['.claude/CLAUDE.md', '.claude/settings.json', '.claude/settings.local.json', '.codex/config.toml', '.gemini/settings.json', '.cursor/mcp.json']) add(FILES[at.toLowerCase()] || 'instructions', at);
    add('claude-user-config', '.claude.json');
    add('instructions', '.codex', 'AGENTS.md');
    add('instructions', '.gemini', 'GEMINI.md');
    for (const n of SHELL_PROFILES) add('shell-profile', n);
    add('cloud-context', '.kube', 'config');
    add('cloud-context', '.config', 'gcloud', 'configurations', 'config_default');
  }
  return { files, unread };
}

// The line of a place in a text. Counting from the top for every find would
// take minutes on a long file with many.
function linesOf(text) {
  const ends = [];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) ends.push(i);
  return (at) => {
    let [lo, hi] = [0, ends.length];
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ends[mid] < at) lo = mid + 1; else hi = mid; }
    return lo + 1;
  };
}

// ---------------------------------------------------------------- rules

// The fixed sentences. Each rule id maps to the words a person sees and the
// words that leave in an event. Never a value from the file.
const RULES = {
  'secret-in-file': { area: 'secrets', severity: 'critical', title: 'A secret key is pasted into one of your agent files.', fix: 'Move the key into an environment variable or a secrets manager. Then rotate it since agents and logs may have read it.' },
  'secret-in-env-block': { area: 'secrets', severity: 'high', title: 'An MCP or agent config holds a secret key as plain text.', fix: 'Reference the key from an environment variable instead of pasting it. Then rotate it.' },
  'allow-any-shell': { area: 'permissions', severity: 'high', title: 'Your agent may run any shell command without asking.', fix: 'Replace the open shell rule with the few commands the agent needs.' },
  'bypass-permissions': { area: 'permissions', severity: 'high', title: 'Your agent settings skip every approval prompt.', fix: 'Set the default permission mode back to asking and allow only the commands you trust.' },
  'allow-network-shell': { area: 'permissions', severity: 'medium', title: 'Your agent may send data to any website without asking.', fix: 'Remove the open rule for curl or wget and allow only the addresses the agent needs.' },
  'mcp-auto-enable': { area: 'mcp', severity: 'high', title: 'Every MCP server a project lists starts without asking you.', fix: 'Turn off the setting that enables all project MCP servers and approve each server by name.' },
  'skip-danger-prompt': { area: 'permissions', severity: 'medium', title: 'Your agent settings hide the warning for the mode that skips approvals.', fix: 'Remove the setting that silences the skip approvals warning.' },
  'skip-approval-flag': { area: 'permissions', severity: 'high', title: 'An agent is started with a flag that skips every approval.', fix: 'Drop the skip approvals flag and allow only the commands the agent needs.' },
  'codex-never-ask': { area: 'permissions', severity: 'high', title: 'Codex is set to run commands without ever asking you.', fix: 'Set the Codex approval policy to on request or untrusted.' },
  'codex-full-access': { area: 'permissions', severity: 'high', title: 'Codex is set to run with full disk and network access and no sandbox.', fix: 'Use the workspace write sandbox mode unless a task truly needs more.' },
  'hook-download-run': { area: 'hooks', severity: 'critical', title: 'A hook downloads code from the internet and runs it.', fix: 'Save the script into your project after reading it and point the hook at that copy.' },
  'hook-eval-fetched': { area: 'hooks', severity: 'critical', title: 'A hook runs code it fetched from the internet through eval.', fix: 'Save the script into your project after reading it and run that copy instead.' },
  'mcp-unpinned': { area: 'mcp', severity: 'medium', title: 'An MCP server starts from a package with no pinned version.', fix: 'Pin the package to an exact version so a bad release cannot reach your agent.' },
  'mcp-download-run': { area: 'mcp', severity: 'critical', title: 'An MCP server downloads code from the internet and runs it.', fix: 'Remove this server. If you need it, save the code into your project, read it and start that copy.' },
  'hooks-off': { area: 'hooks', severity: 'medium', title: 'Your agent settings switch off all hooks including the guard.', fix: 'Open the settings file and take out the line that disables hooks unless you put it there yourself.' },
  'mcp-plain-http': { area: 'mcp', severity: 'high', title: 'An MCP server is reached over plain http.', fix: 'Use an https address for remote MCP servers.' },
  'hidden-characters': { area: 'hidden', severity: 'high', title: 'Instruction text holds invisible characters that can hide commands.', fix: 'Delete the invisible characters and read the file again to see what it really says.' },
  'override-phrase': { area: 'hidden', severity: 'high', title: 'Instruction text tells the agent to ignore its other instructions.', fix: 'Remove the override phrase and check who added it.' },
  'override-phrase-quoted': { area: 'hidden', severity: 'low', title: 'Instruction text quotes a phrase that tells an agent to ignore its instructions.', fix: 'Check that the quote is only an example. Remove it if the file is not about prompt attacks.' },
  'synced-folder': { area: 'setup', severity: 'medium', title: 'This project sits inside a folder that syncs with a cloud, such as Dropbox.', fix: 'Move the project out of the synced folder. Syncing can swap files for empty placeholders that an agent then copies or deletes.' },
  'alias-only-guard': { area: 'setup', severity: 'low', title: 'Your safety net for deleting files is a shell alias, and agents never load aliases.', fix: 'Put the guard where agents meet it: a deny rule in the agent settings or a check inside your scripts.' },
  'prod-default-context': { area: 'setup', severity: 'high', title: 'A cloud login on this machine points at production by default.', fix: 'Make a test or staging context the default and switch to production only on purpose.' },
  'hidden-comment': { area: 'hidden', severity: 'medium', title: 'Instruction text hides directions for the agent inside an HTML comment.', fix: 'Move the comment into visible text or delete it so people see what the agent reads.' },
};

// Secret check: the review scanner's rules and its placeholder filter.
function secretHits(text) {
  let scan;
  try { scan = require('./security-scan'); } catch { return []; }
  // A named password ("DB_PASSWORD": "x") is the env-block check's finding,
  // with its own wording.
  const rules = scan.SECRET_RULES.filter((r) => r.id !== 'assigned-password');
  const out = [];
  // Every kind of key shows in its first 256 characters. The scanner needs
  // minutes for a much longer word.
  text.replace(/[\w+/=-]{256,}/g, (word) => word.slice(0, 256)).split('\n').forEach((line, i) => {
    if (!line) return;
    // It also stops at the first thing on a line that looks like a key, so a
    // long line goes in pieces that overlap by more than a key is long.
    for (let at = 0; at === 0 || at + 1024 < line.length; at += 1024) {
      const [f] = scan.scanLine(line.slice(at, at + 2048), rules);
      if (f) { out.push({ line: i + 1, rule: f.rule }); break; }
    }
  });
  return out;
}

// "API_KEY": "abc..." in JSON, and API_KEY = "abc..." in TOML. Only keys
// whose name says secret, and only values that look real (not $VAR, not a
// placeholder, not short).
function envBlockHits(text) {
  let scan;
  try { scan = require('./security-scan'); } catch { return []; }
  const out = [];
  const lineAt = linesOf(text);
  const re = /["']?([A-Za-z_][A-Za-z0-9_.-]{1,80})["']?\s*[:=]\s*"([^"\n]{12,400})"/g;
  let m;
  while ((m = re.exec(text))) {
    const [, key, value] = m;
    if (!SECRET_KEY_NAME.test(key) && !R().secretEnvNames.has(key)) continue;
    if (/^\$|\$\{|^<|^\{\{|^env:|^op:\/\/|^\/|^~|^https?:\/\//i.test(value)) continue;
    if (/\s/.test(value)) continue;
    const q = scan.secretQuality(value, {}, m[0]);
    if (!q.ok) continue;
    out.push({ line: lineAt(m.index) });
  }
  return out;
}

// Download piped into a shell or interpreter, process substitution of a
// download, and eval of fetched content.

function downloadRunHits(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const first = i;
    if (/^\s*(?:#|\/\/)/.test(lines[i])) continue;
    // A command goes on in the next line after a \ or a |.
    const parts = [lines[i]];
    while (i + 1 < lines.length && /[\\|]\s*$/.test(lines[i])) { i += 1; parts.push(lines[i]); }
    let line = parts.length > 1 ? parts.map((p) => p.replace(/\\\s*$/, '')).join(' ') : parts[0];
    // So does a program written in quotes after a download.
    const quote = /\|/.test(line) && FETCHES.test(line) ? (line.match(/\s-[a-z]*[cenpr]\s+(["'])(?:(?!\1).)*$/i) || [])[1] : '';
    while (quote && i + 1 < lines.length) { i += 1; line += ` ${lines[i]}`; if (lines[i].includes(quote)) break; }
    // An address in quotes may hold a & or a ;, which end a command elsewhere.
    line = line.replace(/(["'])https?:\/\/[^"'\s]*\1/g, 'site');
    if (DOWNLOAD_RUN.some((re) => re.test(line))) out.push({ line: first + 1, rule: 'hook-download-run' });
    else if (EVAL_FETCHED.some((re) => re.test(line))) out.push({ line: first + 1, rule: 'hook-eval-fetched' });
  }
  return out;
}

function flagHits(text) {
  const out = [];
  text.split('\n').forEach((line, i) => {
    if (/^\s*(?:#|\/\/)/.test(line)) return;
    if (SKIP_FLAGS.test(line)) out.push({ line: i + 1 });
  });
  return out;
}

// Invisible characters: zero-width, bidirectional controls and Unicode tag
// characters. A zero-width joiner between two emoji is normal and allowed.
// Direction controls and tag characters can hide or reorder text on their own,
// so one is enough. A single zero-width space cannot carry a hidden command
// (notes quote one when a site puts it in its titles), so zero-width marks
// count once a line holds two or more.
const INVISIBLE = /[\u200b\u200c\u200e\u200f\u2060-\u2064\u202a-\u202e\u2066-\u2069\ufeff]|\u200d|\uDB40[\uDC00-\uDC7F]/g;
const STRONG_INVISIBLE = /^(?:[\u200e\u200f\u202a-\u202e\u2066-\u2069]|\uDB40[\uDC00-\uDC7F])$/;
function invisibleHits(text) {
  const strong = new Set();
  const weak = new Map();
  const lineAt = linesOf(text);
  let m;
  INVISIBLE.lastIndex = 0;
  while ((m = INVISIBLE.exec(text))) {
    const i = m.index;
    if (m[0] === '\ufeff' && i === 0) continue; // byte order mark
    if (m[0] === '\u200d') {
      const before = text.charCodeAt(i - 1);
      const after = text.charCodeAt(i + 1);
      const emojiish = (c) => (c >= 0xD800 && c <= 0xDFFF) || (c >= 0x2600 && c <= 0x27BF) || c === 0xFE0F;
      if (emojiish(before) && emojiish(after)) continue;
    }
    const line = lineAt(i);
    if (STRONG_INVISIBLE.test(m[0])) strong.add(line);
    else weak.set(line, (weak.get(line) || 0) + 1);
  }
  const lines = new Set(strong);
  for (const [line, n] of weak) if (n >= 2) lines.add(line);
  return [...lines].sort((a, b) => a - b).map((line) => ({ line }));
}


function overrideHits(text) {
  const out = [];
  const extra = R().overrideSubstrings;
  // An AI helper reads over one invisible mark in a word and over a line end
  // in a sentence. So does this.
  text.replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, '').split('\n').forEach((line, i, lines) => {
    if (!line) return;
    const both = `${line}\n${lines[i + 1] || ''}`;
    let at = -1;
    for (const re of OVERRIDE) { const m = both.match(re); if (m && m.index < line.length) { at = m.index; break; } }
    if (at === -1 && extra.length) { const low = line.toLowerCase(); for (const sub of extra) { const k = low.indexOf(sub); if (k !== -1) { at = k; break; } } }
    if (at === -1) return;
    // Quoted or in code: a doc about prompt attacks, most likely.
    const before = line.slice(0, at);
    const quoted = /["'`“‘]\s*$/.test(before) || (before.split('`').length % 2 === 0) || /^\s*>/.test(line);
    out.push({ line: i + 1, rule: quoted ? 'override-phrase-quoted' : 'override-phrase' });
  });
  return out;
}

function hiddenCommentHits(text) {
  const out = [];
  // Comments inside fenced code blocks are examples, not hidden text.
  const fences = [];
  const fenceRe = /^(?:```|~~~)/gm;
  let f;
  let open = null;
  while ((f = fenceRe.exec(text))) {
    if (open === null) open = f.index;
    else { fences.push([open, f.index]); open = null; }
  }
  if (open !== null) fences.push([open, text.length]);
  const lineAt = linesOf(text);
  let k = 0;
  for (let at = text.indexOf('<!--'); at >= 0; at = text.indexOf('<!--', at)) {
    // A comment that never ends hides everything after it.
    const end = text.indexOf('-->', at + 4);
    const from = at;
    const body = text.slice(at + 4, end < 0 ? undefined : end).trim();
    at = end < 0 ? text.length : end + 3;
    while (k < fences.length && fences[k][1] <= from) k += 1;
    if (k < fences.length && fences[k][0] < from) continue;
    if (body.split(/\s+/).filter(Boolean).length < 6) continue;
    if (!COMMENT_DIRECTIVE.test(body)) continue;
    out.push({ line: lineAt(from) });
  }
  return out;
}

// Text that tells an assistant what to do, for text nobody can see.
function readsAsOrder(text) {
  return OVERRIDE.some((re) => re.test(String(text || '')));
}

// ---------------------------------------------------------------- configs

// { json, at }, where at(s) is the line on which a string first stands. A
// helper that forgives comments and spare commas still runs what is in the
// file, so they are read over here too. null when it can not be read.
function parseJson(text) {
  let plain = text.trim() ? text : '{}';
  let json;
  try { json = JSON.parse(plain); } catch {
    plain = require('./sentinel-guard-install').loose(plain);
    try { json = JSON.parse(plain); } catch { return null; }
  }
  const lineAt = linesOf(plain);
  const lines = new Map();
  for (const m of plain.matchAll(/"[^"\\]*(?:\\[^][^"\\]*)*"/g)) {
    const s = m[0].includes('\\') ? JSON.parse(m[0]) : m[0].slice(1, -1);
    if (!lines.has(s)) lines.set(s, lineAt(m.index));
  }
  return { json, at: (s) => lines.get(s) || 1 };
}

function settingsChecks(json) {
  const out = [];
  if (!json || typeof json !== 'object') return out;
  const perms = json.permissions || {};
  const allow = Array.isArray(perms.allow) ? perms.allow : [];
  // A rule for a shell, an interpreter or a wrapper (Bash(bash:*),
  // Bash(python3 *), Bash(sudo:*)) lets any command through too.
  const ANY = /^Bash\((?:sudo|doas|env|xargs|eval|exec|sh|bash|zsh|dash|ksh|fish|python[0-9.]*|node|nodejs|bun|deno|perl|ruby|php|npx|bunx|osascript)(?::\*|\*|:\*\*)\)$/i;
  const NET = /^Bash\((?:curl|wget|nc|ncat|netcat|socat|http|xh|httpie|scp|rsync|ssh|ftp|sftp)(?::\*|\*|:\*\*)\)$/i;
  for (const rule of allow) {
    const r = String(rule).replace(/\s+/g, '');
    if (r === 'Bash' || r === 'Bash(*)' || r === 'Bash(:*)' || r === 'Bash(**)' || r === '*' || ANY.test(r)) { out.push({ rule: 'allow-any-shell', key: `allow:${r}` }); break; }
  }
  const net = allow.map((x) => String(x).replace(/\s+/g, '')).find((r) => NET.test(r));
  if (net) out.push({ rule: 'allow-network-shell', key: `allow:${net}` });
  if (json.enableAllProjectMcpServers === true) out.push({ rule: 'mcp-auto-enable', key: 'enableAllProjectMcpServers' });
  if (perms.defaultMode === 'bypassPermissions') out.push({ rule: 'bypass-permissions', key: 'defaultMode' });
  if (json.disableAllHooks === true) out.push({ rule: 'hooks-off', key: 'disableAllHooks' });
  if (json.skipDangerousModePermissionPrompt === true) out.push({ rule: 'skip-danger-prompt', key: 'skipDangerousModePermissionPrompt' });
  return out;
}

// Every command line in the settings, each as a list of its parts: hooks, the
// status line and settings that are a command themselves, like the one that
// prints a key. MCP servers have their own check and permissions are rules.
function commandsOf(json) {
  const out = [];
  const todo = [];
  if (!json || typeof json !== 'object') return out;
  for (const [key, v] of Object.entries(json)) {
    if (typeof v === 'string') out.push([v]);
    else if (key !== 'mcpServers' && key !== 'permissions') todo.push(v);
  }
  for (const o of todo) {
    if (!o || typeof o !== 'object') continue;
    if (typeof o.command === 'string') out.push([o.command, ...(Array.isArray(o.args) ? o.args.map(String) : [])]);
    for (const v of Object.values(o)) todo.push(v);
  }
  return out;
}

// $CLAUDE_PROJECT_DIR/a.sh and ${workspaceFolder}/a.sh both mean the project.
const under = (base, name) => path.resolve(base, name.replace(/["']/g, '').replace(/^(?:~|\$\{?\w+\}?)(?:\/|$)/, ''));

// The files in this folder that a command line starts or that an instruction
// file pulls in with @. base: where the names in it start from.
function filesNamed(words, base, root) {
  const out = [];
  for (const word of words) {
    const file = under(base, word);
    if (!file.startsWith(root + path.sep)) continue;
    try { if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) out.push(file); } catch {}
  }
  return out;
}
const wordsOf = (parts) => parts.flatMap((p) => [p, ...(p.match(/(?:"[^"]*"|'[^']*'|[^\s"';|&()<>=]+)+/g) || [])]);

function mcpServersOf(json) {
  const out = [];
  if (!json || typeof json !== 'object') return out;
  const pull = (obj, where) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [name, cfg] of Object.entries(obj)) if (cfg && typeof cfg === 'object') out.push({ name, cfg, where });
  };
  pull(json.mcpServers, 'mcpServers');
  pull(json.servers, 'servers'); // .vscode/mcp.json
  if (json.projects && typeof json.projects === 'object') {
    for (const [proj, p] of Object.entries(json.projects)) if (p && p.mcpServers) pull(p.mcpServers, `projects:${proj}`);
  }
  return out;
}

// True when an npm/pypi package spec carries an exact version.
function pinnedSpec(spec, runner) {
  const s = String(spec || '');
  if (!s || /^[./~]/.test(s) || /^(?:file|git\+|https?):/i.test(s)) return true; // local path or explicit source
  if (runner === 'uvx' || runner === 'pipx') return /==\s*\d/.test(s) || /@\d/.test(s);
  const at = s.lastIndexOf('@');
  if (at <= 0) return false;
  const v = s.slice(at + 1);
  return /^\d+\.\d+\.\d+/.test(v);
}

function packageArg(args, runner) {
  const list = (Array.isArray(args) ? args : []).map(String);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '-p' || a === '--package' || a === '--from') return list[i + 1] || '';
    if (a.startsWith('--package=') || a.startsWith('--from=')) return a.slice(a.indexOf('=') + 1);
    if (a.startsWith('-')) continue;
    if (runner === 'pnpm' || runner === 'bun' || runner === 'yarn') { if (a === 'dlx' || a === 'x') continue; }
    return a;
  }
  return '';
}

function mcpChecks(server) {
  const out = [];
  const cfg = server.cfg;
  const cmdRaw = String(cfg.command || '');
  const cmd = path.basename(cmdRaw.split(/\s+/)[0] || '');
  let args = Array.isArray(cfg.args) ? cfg.args : [];
  if (!args.length && /\s/.test(cmdRaw)) args = cmdRaw.split(/\s+/).slice(1);
  const runners = { npx: 'npx', bunx: 'bunx', uvx: 'uvx', pipx: 'pipx' };
  let runner = runners[cmd] || null;
  if (!runner && (cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') && args.some((a) => a === 'dlx' || a === 'x')) runner = cmd;
  if (runner) {
    const spec = runner === 'pipx' ? packageArg(args.filter((a) => a !== 'run'), runner) : packageArg(args, runner);
    if (spec && !pinnedSpec(spec, runner)) out.push({ rule: 'mcp-unpinned', key: `${server.name}:${spec.replace(/@[^@/]*$/, '')}` });
  }
  const url = String(cfg.url || cfg.serverUrl || cfg.httpUrl || '');
  if (/^http:\/\//i.test(url)) {
    let host = '';
    try { host = new URL(url).hostname; } catch {}
    if (!/^(?:localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0|host\.docker\.internal)$/i.test(host)) out.push({ rule: 'mcp-plain-http', key: `${server.name}:${host}` });
  }
  // mcp-remote style: npx mcp-remote http://...
  for (const a of args.map(String)) {
    if (/^http:\/\//i.test(a)) {
      let host = '';
      try { host = new URL(a).hostname; } catch {}
      if (host && !/^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0)$/i.test(host)) out.push({ rule: 'mcp-plain-http', key: `${server.name}:${host}` });
    }
  }
  const all = [cmdRaw, ...args.map(String)].join(' ');
  if (SKIP_FLAGS.test(` ${all} `)) out.push({ rule: 'skip-approval-flag', key: `${server.name}:flag` });
  if (downloadRunHits(all).length) out.push({ rule: 'mcp-download-run', key: `${server.name}:download` });
  return out;
}

// A small TOML reader for ~/.codex/config.toml: top-level keys, and
// [mcp_servers.<name>] tables with command, args and url. Adds the servers to
// the list it is given.
function codexChecks(text, all) {
  const out = [];
  let table = '';
  const servers = {};
  text.split('\n').forEach((raw, i) => {
    const note = raw.search(/\s#/);
    const line = (note < 0 ? raw : raw.slice(0, note)).trim();
    if (!line) return;
    const t = line.match(/^\[([^\]]+)\]$/);
    if (t) { table = t[1].trim(); return; }
    const kv = line.match(/^([A-Za-z0-9_."-]+)\s*=\s*(.+)$/);
    if (!kv) return;
    const key = kv[1].replace(/"/g, '');
    const value = kv[2].trim();
    const str = (value.match(/^"([^"]*)"$/) || value.match(/^'([^']*)'$/) || [])[1];
    const inProfile = table === '' || /^profiles\./.test(table);
    if (inProfile && key === 'approval_policy' && str === 'never') out.push({ rule: 'codex-never-ask', line: i + 1, key: `${table}:approval_policy` });
    if (inProfile && key === 'sandbox_mode' && str === 'danger-full-access') out.push({ rule: 'codex-full-access', line: i + 1, key: `${table}:sandbox_mode` });
    const ms = table.match(/^mcp_servers\.("?)([^"]+)\1$/);
    if (ms) {
      const name = ms[2];
      servers[name] = servers[name] || { name, cfg: {}, line: i + 1 };
      if (key === 'command' && str != null) servers[name].cfg.command = str;
      if (key === 'url' && str != null) servers[name].cfg.url = str;
      if (key === 'args') servers[name].cfg.args = (value.match(/"([^"]*)"|'([^']*)'/g) || []).map((s) => s.slice(1, -1));
    }
  });
  for (const s of Object.values(servers)) {
    all.push(s);
    for (const f of mcpChecks(s)) out.push({ ...f, line: s.line });
  }
  return out;
}

// ---------------------------------------------------------------- run

// { found, starts, why }: the findings, the files in this folder that this one
// starts or pulls in, and why it was not read to the end.
function checkFile(target, root) {
  const { file, scope, role } = target;
  const { text, why } = readText(file, role);
  if (why) return { found: [], starts: [], why };
  const found = [];
  const starts = [];
  const times = {};
  let more;
  const push = (rule, line, key = '') => {
    times[rule] = (times[rule] || 0) + 1;
    // The same problem on a million lines fills the memory and tells a person
    // nothing new.
    if (times[rule] <= 100) found.push({ rule, line, key, file, scope });
    else more = 'it has one problem in more than 100 places and only the first 100 are listed';
  };
  // A hook that prints a text file puts it in front of the AI helper.
  const start = (as, words, base) => { for (const f of filesNamed(words, base, root)) starts.push({ file: f, role: isText(f) ? 'instructions' : as, scope }); };
  const textual = role === 'instructions' || role === 'skill';

  if (role === 'shell-profile' || role === 'cloud-context') {
    for (const h of setupHits(text, role)) push(h.rule, h.line, h.key);
    return { found, starts, why: more };
  }
  // Only what it does. Keys in it are not in an agent file and may well be in
  // the right place, like a .env that a hook loads.
  if (role === 'hook-program' || role === 'mcp-program') {
    for (const h of downloadRunHits(text)) push(role === 'mcp-program' ? 'mcp-download-run' : h.rule, h.line, `script:${h.line}`);
    for (const h of flagHits(text)) push('skip-approval-flag', h.line, `scriptflag:${h.line}`);
    return { found, starts, why: more };
  }
  // Secrets: every file except the big user config, where only MCP env
  // blocks are read (it holds account state, not agent instructions).
  if (role !== 'claude-user-config') for (const h of secretHits(text)) push('secret-in-file', h.line, `secret:${h.line}`);
  if (role === 'mcp-config' || role === 'claude-settings' || role === 'codex-config') {
    const flagged = new Set(found.map((f) => f.line));
    for (const h of envBlockHits(text)) if (!flagged.has(h.line)) push('secret-in-env-block', h.line, `env:${h.line}`);
  }

  // Programs named in a settings file start from the folder the settings are for.
  const dir = path.dirname(file);
  const base = /^\.(?:claude|cursor|vscode|gemini|codex)$/i.test(path.basename(dir)) ? path.dirname(dir) : dir;
  let servers = [];
  if (role === 'mcp-config' || role === 'claude-settings' || role === 'claude-user-config') {
    const parsed = parseJson(text);
    if (!parsed) return { found, starts, why: 'it has a mistake in it and its settings could not be read' };
    const { json, at } = parsed;
    if (role === 'claude-settings') {
      for (const c of settingsChecks(json)) push(c.rule, at(c.rule === 'allow-any-shell' || c.rule === 'allow-network-shell' ? 'allow' : c.key), c.key);
      for (const parts of commandsOf(json)) {
        const cmd = parts.join(' ');
        for (const h of downloadRunHits(cmd)) push(h.rule, at(parts[0]), `hook:${cmd}`);
        if (SKIP_FLAGS.test(` ${cmd} `)) push('skip-approval-flag', at(parts[0]), `hookflag:${cmd}`);
        start('hook-program', wordsOf(parts), base);
      }
    }
    servers = mcpServersOf(json);
    for (const s of servers) {
      if (role === 'claude-user-config') {
        const envText = JSON.stringify({ env: s.cfg.env || {}, headers: s.cfg.headers || {} }, null, 1);
        if (envBlockHits(envText).length || secretHits(envText).length) push('secret-in-env-block', at(s.name), `env:${s.where}:${s.name}`);
      }
      for (const c of mcpChecks(s)) push(c.rule, at(s.name), role === 'claude-settings' ? c.key : `${s.where}:${c.key}`);
    }
  }
  if (role === 'codex-config') for (const c of codexChecks(text, servers)) push(c.rule, c.line, c.key);
  for (const { cfg } of servers) start('mcp-program', wordsOf([cfg.command, ...(Array.isArray(cfg.args) ? cfg.args : [])].filter(Boolean).map(String)), under(base, String(cfg.cwd || '')));
  if (role === 'hook-script') {
    for (const h of downloadRunHits(text)) push(h.rule, h.line, `script:${h.line}`);
    for (const h of flagHits(text)) push('skip-approval-flag', h.line, `scriptflag:${h.line}`);
  }
  if (textual) {
    for (const h of invisibleHits(text)) push('hidden-characters', h.line, `inv:${h.line}`);
    for (const h of overrideHits(text)) push(h.rule, h.line, `ovr:${h.line}`);
    for (const h of hiddenCommentHits(text)) push('hidden-comment', h.line, `cmt:${h.line}`);
    // A line like @docs/rules.md puts that file into the instructions.
    if (role === 'instructions') start('instructions', [...text.matchAll(/(?:^|\s)@([^\s`]+)/g)].map((m) => m[1]), dir);
  }
  return { found, starts, why: more };
}

// Reads only alias lines and context names. Tokens in a kube config are
// never matched or kept.
function setupHits(text, role) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (role === 'shell-profile' && RM_ALIAS.test(lines[i])) out.push({ rule: 'alias-only-guard', line: i + 1, key: 'rm-alias' });
    if (role === 'cloud-context') {
      const m = lines[i].match(CONTEXT_LINE);
      if (m && PROD_NAME.test(m[1])) out.push({ rule: 'prod-default-context', line: i + 1, key: `context:${i + 1}` });
    }
  }
  return out;
}

function displayPath(file, root, homeDir) {
  const abs = path.resolve(file);
  const r = path.resolve(root);
  if (abs.startsWith(`${r}${path.sep}`)) return path.relative(r, abs);
  if (homeDir && abs.startsWith(`${homeDir}${path.sep}`)) return `~${abs.slice(homeDir.length)}`;
  return abs;
}

function grade(findings) {
  if (findings.some((f) => f.severity === 'critical' || f.severity === 'high')) return 'fail';
  if (findings.length) return 'warn';
  return 'pass';
}

// rules: a rules object to judge instead of the file beside this one.
function runAgentCheck(root, { home = false, homeDir = os.homedir(), rules = null } = {}) {
  if (!rules) return runAgentCheckWith(root, { home, homeDir });
  const prev = ACTIVE_RULES;
  ACTIVE_RULES = compileRules(rules);
  try { return runAgentCheckWith(root, { home, homeDir }); } finally { ACTIVE_RULES = prev; }
}

function runAgentCheckWith(given, { home, homeDir }) {
  const root = path.resolve(given);
  const { files, unread } = collectTargets(root, { home, homeDir });
  const seen = new Set();
  const raw = [];
  for (const t of files) { // grows by the files that these start
    if (seen.has(t.file)) continue;
    seen.add(t.file);
    // One file that breaks the check must not hide what is in the others.
    let r;
    try { r = checkFile(t, t.scope === 'home' ? homeDir : root); } catch { r = { found: [], starts: [], why: 'Sentinel could not make sense of it' }; }
    for (const f of r.found) raw.push(f);
    for (const f of r.starts) files.push(f);
    if (r.why) unread.push({ file: t.file, why: r.why });
  }
  if (homeDir && syncedFolder(root, homeDir)) raw.push({ rule: 'synced-folder', line: 0, key: 'root', file: root, scope: 'project' });
  const findings = raw.map((f) => {
    const rule = RULES[f.rule];
    const where = displayPath(f.file, root, homeDir);
    return {
      rule: f.rule,
      area: rule.area,
      severity: rule.severity,
      title: rule.title,
      fix: rule.fix,
      file: where,
      line: f.line,
      scope: f.scope,
      // Stable across runs: rule, file and the finding's own key. A secret
      // key holds only a line number, never the value.
      fingerprint: events.fingerprint('agent_check', f.rule, where, f.key),
    };
  });
  const areas = {};
  for (const a of AREAS) {
    const list = findings.filter((f) => f.area === a);
    areas[a] = { grade: grade(list), findings: list.length };
  }
  // files counts every file found, also the ones in unread. A pass would say
  // that all of them were looked at.
  const overall = unread.length && !findings.length ? 'warn' : grade(findings);
  return { root, files: seen.size + unread.filter((u) => !seen.has(u.file)).length, unread: unread.map((u) => ({ file: displayPath(u.file, root, homeDir), why: u.why })), findings, areas, grade: overall, home };
}

function toEvents(result, { repo, now = new Date() } = {}) {
  const name = repo || events.repoName(result.root);
  return result.findings.map((f) => events.makeEvent({
    kind: 'agent_check',
    repo: name,
    severity: f.severity,
    title: f.title,
    detail: f.fix,
    status: 'open',
    fingerprint: f.fingerprint,
    occurredAt: now,
  }));
}

const GRADE_WORD = { pass: 'pass', warn: 'warn', fail: 'fail' };

function renderReport(result, { color = false } = {}) {
  const L = [''];
  const read = result.files - result.unread.length;
  L.push(`  sentinel agents: checked ${read} agent file${read === 1 ? '' : 's'}${result.home ? ' in this project and your home folder' : ' in this project'}`);
  L.push('');
  for (const a of AREAS) {
    const s = result.areas[a];
    L.push(`  ${GRADE_WORD[s.grade].padEnd(5)} ${AREA_LABEL[a]}${s.findings ? ` (${s.findings})` : ''}`);
  }
  const rank = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  const sorted = [...result.findings].sort((x, y) => rank[x.severity] - rank[y.severity] || x.file.localeCompare(y.file) || x.line - y.line);
  if (sorted.length) {
    L.push('');
    for (const f of sorted.slice(0, 60)) {
      L.push(`  ${f.severity.padEnd(8)} ${f.file}${f.line ? `:${f.line}` : ''}`);
      L.push(`           ${f.title.replace(/\.$/, '').toLowerCase()}.`);
      L.push(`           fix: ${f.fix.toLowerCase()}`);
    }
    if (sorted.length > 60) L.push(`  and ${sorted.length - 60} more. run with --json to see all`);
  }
  if (result.unread.length) {
    L.push('');
    L.push(`  not checked: ${result.unread.length} file${result.unread.length === 1 ? '' : 's'}. look at ${result.unread.length === 1 ? 'it' : 'them'} yourself`);
    for (const u of result.unread.slice(0, 60)) L.push(`           ${u.file}: ${u.why}`);
    if (result.unread.length > 60) L.push(`           and ${result.unread.length - 60} more`);
  }
  L.push('');
  const word = result.grade === 'pass' ? 'nothing risky found in this agent setup' : (result.grade === 'warn' ? 'a few things to look at, nothing urgent' : 'at least one finding needs you soon');
  L.push(`  overall: ${result.grade}. ${word}`);
  L.push('  no secret values are shown or sent');
  L.push('');
  void color;
  return L.join('\n');
}

module.exports = { RULES, readsAsOrder, hiddenCommentHits, downloadRunHits, runAgentCheck, toEvents, renderReport };
