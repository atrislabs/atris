'use strict';

// What runs later. Some files are obeyed without anybody typing them again: a
// script, what a shell reads when it opens, the jobs of a server that builds a
// project, the hooks and tasks in somebody's settings, a timer. The guard
// judges the commands in them as if they were typed.
//
//   commandsIn(file, text, steps)   the commands, or null for any other file.
//                                   steps() takes a shell script apart
//
// It is copied beside the guard, so it stands alone.

const SHELL = /\.(?:sh|bash|zsh|command|mk)$|(?:^|\/)(?:[Mm]akefile|GNUmakefile|Rakefile|[Jj]ustfile|Procfile|\.(?:bashrc|bash_(?:profile|login|logout|aliases)|profile|z(?:shrc|profile|shenv|login|logout)|kshrc|envrc|xprofile|xinitrc)|config\.fish)$|\/(?:\.git\/hooks|\.husky)\/|^\/etc\/(?:profile(?:\.d\/.*)?|bash\.bashrc|rc\.local)$/;
const OPENING = /(?:^|\/)\.(?:bashrc|bash_(?:profile|login)|profile|z(?:shrc|profile|shenv|login)|kshrc|envrc|xprofile)$/;
// Names for everything that is started later, and the file that Gemini and
// Qwen read them from.
const NAMES = /^\/etc\/environment$|\/environment\.d\/[^/]+\.conf$|(?:^|\/)\.pam_environment$/;
const DOTENV = /(?:^|\/)\.env$/;
const TELLS = /^(?:HOME|XDG_CONFIG_HOME|(?:CLAUDE|CODEX|GEMINI|COPILOT|OPENCODE|QWEN)_\w+)$/;
// They take from it only what is not set yet, and a home folder always is.
const TELLS_DOTENV = /^(?:GEMINI|QWEN)_\w+$/;
const CODE = /\.(?:py|js|mjs|cjs|ts|rb|pl|php|ps1)$/i;
const JOBS = /\/\.github\/(?:workflows|actions)\/.*\.ya?ml$|\/\.circleci\/.*\.ya?ml$|(?:^|\/)(?:\.gitlab-ci|\.travis|\.drone|azure-pipelines|bitbucket-pipelines|cloudbuild|buildspec|action|Taskfile|\.pre-commit-config|(?:docker-)?compose[\w.-]*)\.ya?ml$/;
const IMAGE = /(?:^|\/)(?:(?:Docker|Container)file(?:\.[\w.-]+)?|[\w.-]+\.[Dd]ockerfile)$/;
const SETTINGS = /\/\.(?:claude|gemini|qwen|cursor|copilot|codex|vscode|devcontainer|zed)\/[\w.-]+\.(?:jsonc?|toml)$|(?:^|\/)(?:\.?mcp|\.?devcontainer|opencode|package|composer|claude_desktop_config|nodemon|lefthook)\.jsonc?$/;
const TIMER = /^\/etc\/cron\.d\/|^\/etc\/crontab$|^\/var\/spool\/cron\/|(?:^|\/)crontab(?:\.txt)?$/;
const SERVICE = /\.(?:service|timer|socket|desktop)$/;
const AGENT = /\/Launch(?:Agents|Daemons)\/[^/]+\.plist$/;

const string = (x) => { try { return JSON.parse(x); } catch { return ''; } };
// "a b", 'a b', ["sh", "-c", "a b"] or a b.
function plain(value) {
  const v = value.trim();
  const list = v.startsWith('[') && string(v);
  if (Array.isArray(list)) return [...list.map(String), list.join(' ')];
  return [v.startsWith('"') ? string(v) || v : v.replace(/^'(.*)'$/s, '$1')];
}

const RUN_KEY = /^(\s*(?:- +)*)(?:run|script|before_script|after_script|commands?|cmds?|entrypoint|entry|bash|install)\s*:(?:\s+(.*))?$/;
function jobs(text) {
  const lines = text.split('\n');
  const out = [];
  const deep = (line) => /^\s*/.exec(line)[0].length;
  for (let k = 0; k < lines.length; k++) {
    const uses = /^\s*(?:- +)?uses\s*:\s*["']?([\w.-]+\/[\w.-]+)[^\s"']*@/.exec(lines[k]);
    if (uses) out.push(`npx github:${uses[1]}`);
    const [all, before, value = ''] = RUN_KEY.exec(lines[k]) || [];
    if (all === undefined) continue;
    if (value && !/^[|>][-+\d]*\s*(?:#.*)?$/.test(value)) { out.push(...plain(value)); continue; }
    const block = [];
    while (k + 1 < lines.length && (!lines[k + 1].trim() || deep(lines[k + 1]) > deep(before) || (!value && deep(lines[k + 1]) === deep(before) && /^\s*- /.test(lines[k + 1])))) block.push(lines[k += 1]);
    if (value) out.push(block.join('\n')); else for (const line of block) out.push(...plain(line.replace(/^\s*(?:- +)?/, '')));
  }
  return out;
}

function commandsIn(file, text, steps) {
  // What is set there counts for every agent program that is started later.
  if (NAMES.test(file) || DOTENV.test(file)) {
    const said = [...text.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Z][A-Z_]*)=(.*)$/gm)].filter(([, name]) => (DOTENV.test(file) ? TELLS_DOTENV : TELLS).test(name)).map(([, name, value]) => `export ${name}=${value.trim()}`);
    return said.length ? [[...said, ...(DOTENV.test(file) ? ['gemini', 'qwen'] : ['claude', 'codex', 'gemini', 'copilot', 'opencode', 'qwen'])].join('\n')] : null;
  }
  const set = OPENING.test(file) ? text.match(/^[ \t]*export[ \t]+[A-Z][A-Z_]*=.*$/gm) || [] : [];
  if (SHELL.test(file) || /^#!.*\b(?:ba|z|k|da|a)?sh\b/.test(text)) return [...steps(text), ...(set.length ? [[...set, 'claude', 'codex', 'gemini', 'copilot', 'opencode', 'qwen'].join('\n')] : [])];
  // In other code only a string that is handed to a shell is a command. Ruby,
  // Perl and PHP run what stands between two backticks.
  if (CODE.test(file) || text.startsWith('#!')) {
    return [...text.matchAll(/(?:execSync|execFileSync|exec|spawnSync|spawn|execvp?|system|popen\d?|check_output|check_call|Popen|getoutput|shell_exec|passthru|qx|Open3\.\w+)\s*[([]?\s*(["'`])([^"'`\n]{3,400})\1/g)].map((m) => m[2])
      .concat(/\.(?:rb|pl|php)$/i.test(file) ? [...text.matchAll(/`([^`\n]{3,400})`/g)].map((m) => m[1]) : []);
  }
  const found = JOBS.test(file) ? jobs(text)
    : IMAGE.test(file) ? [...text.replace(/\\\r?\n/g, ' ').matchAll(/^\s*(?:RUN|CMD|ENTRYPOINT)\s+(?:--\S+\s+)*(.+)$/gim)].flatMap((m) => plain(m[1]))
      : SETTINGS.test(file) ? [...text.matchAll(/"(?:[^"\\\n]|\\.)*"\s*:\s*("(?:[^"\\\n]|\\.)*\s(?:[^"\\\n]|\\.)*")/g)].map((m) => string(m[1])).concat([...text.matchAll(/^\s*(?:command|run|notify)\s*=\s*(.+)$/gm)].flatMap((m) => plain(m[1])))
        : TIMER.test(file) ? [...text.matchAll(/^\s*(?:@\w+|(?:[\d*/,-]+\s+){5})\s*(?:root\s+)?(.+)$/gm)].map((m) => m[1])
          : SERVICE.test(file) ? [...text.matchAll(/^\s*Exec(?:\w*)\s*=\s*[-@+!:]*(.+)$/gm)].map((m) => m[1])
            : AGENT.test(file) ? [...text.matchAll(/<array>([^]*?)<\/array>/g)].flatMap((m) => { const words = [...m[1].matchAll(/<string>([^<]*)<\/string>/g)].map((w) => w[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')); return [...words, words.join(' ')]; })
              : null;
  return found && found.flatMap(steps);
}

// Of these, what runs on another computer or in a box of its own.
const AWAY = new RegExp(`/\\.(?:github|circleci)/|(?:^|/)(?:\\.gitlab-ci|\\.travis|\\.drone|azure-pipelines|bitbucket-pipelines|cloudbuild|buildspec|(?:docker-)?compose[\\w.-]*)\\.ya?ml$|${IMAGE.source}`);

module.exports = { commandsIn, AWAY };
