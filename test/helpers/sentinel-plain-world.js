'use strict';

// A made-up computer for lib/sentinel-plain.js, and the lines of
// fixtures/sentinel-plain.txt with what comes out of them there.

const fs = require('node:fs');
const path = require('node:path');

const FILES = {
  '/h/w/.env': 'RESEND_API_KEY=a\n# mine\nSTRIPE_SECRET_KEY=b\nSITE="https://shop.example" # ours\nMODE=dev\nEMPTY=\n',
  '/h/w/mode.env': 'MODE=dev\n\n#\n', '/h/w/two.env': 'STRIPE_SECRET_KEY=b\n', '/h/w/three.env': 'APP_TOKEN=c\n', '/h/w/old.env': 'RESEND_API_KEY=a\n# RESEND_API_KEY was once: b\n',
  '/h/w/own.env': 'A=2\nB=3\n', '/h/w/site.env': 'SITE=https://shop.example/a:b\n', '/h/w/colon.env': 'A=x:=ls\n', '/h/w/quoted.env': "A='x y'\nexport B=\"z\" # b\nC=3", '/h/w/odd.env': 'A=$(cat a)\n', '/h/w/lines.env': 'A="x\ny"\n', '/h/w/zero.env': '# \0\nA=2\n', '/h/w/list.txt': 'A=2\n', '/h/w/both.env': 'A=2\n', '/bin/both.env': 'A=1\n',
  '/h/w/data.json': '{"a":1}\n', '/h/w/notes.txt': 'hi\n', '/h/w/service.json': '{"token":"a"}\n', '/h/w/tool.sh': 'cd /\n', '/h/w/sub/a.json': '{}\n', '/h/w/bare.git/HEAD': '',
  '/h/w/py/json.py': '', '/h/w/tb/traceback.py': '', '/h/w/pk/re/__init__.py': '', '/h/w/pj/json/a.txt': '', '/h/w/pf/string': '', '/h/w/pc/__pycache__/__init__.cpython-312.pyc': '',
  '/h/.atris/credentials.json': '{"token":"a"}\n', '/h/.config/gcloud/adc.json': '{"token":"a"}\n', '/h/.config/cloudflare/token': 'a\n', '/h/.ssh/key.json': '{"token":"a"}\n', '/h/.bashrc': '',
};
const LINKS = { '/h/w/rc.json': '/h/.bashrc', '/h/w/login.txt': '/h/.config/cloudflare/token' };
const LOGINS = { '/h/.atris/credentials.json': 'atris.ai', '/h/.config/gcloud/adc.json': 'googleapis.com', '/h/w/service.json': 'googleapis.com' };
const HERE = ['localhost', '[::1]'];
const really = (p) => LINKS[p] || p;
const whole = (p) => really(path.resolve('/h/w', p));

const about = {
  home: '/h', dir: '/h/w', env: { HOME: '/h', PATH: ':/bin', RESEND_API_KEY: 'a', NOTE_TEXT: 'a b', ACCOUNT_ID: '7', made_up: 'c' }, really,
  secret: (name, value) => /_(?:KEY|TOKEN|SECRET)$/.test(name.toUpperCase()) || /HIDDEN/.test(value),
  hides: (text) => /HIDDEN/.test(text),
  place: (p) => {
    const at = whole(p);
    if (LOGINS[at]) return { kind: 'login', site: LOGINS[at] };
    if (at === '/h/.config/cloudflare/token') return { kind: 'token', name: '~/.config/cloudflare/token' };
    if (/\/(?:|mode|old|two|three)\.env$/.test(at)) return { kind: 'env' };
    return at.startsWith('/h/.ssh/') ? { kind: 'key' } : null;
  },
  // NAME.env holds that name, and py-NAME that file.
  text: (p) => FILES[whole(p)] ?? (/^\/h\/w\/\w+\.env$/.test(whole(p)) ? `${path.basename(p, '.env')}=a\n` : null),
  sent: (p, own) => (own ? `the file ${path.basename(p)}` : about.text(p)),
  entries: (p) => {
    const dir = `${path.resolve(p)}/`;
    const [, only] = /\/py-([^/]+)\/$/.exec(dir) || [];
    const all = only ? [only] : [...new Set(Object.keys(FILES).filter((f) => f.startsWith(dir)).map((f) => f.slice(dir.length).split('/')[0]))];
    return all.length ? all : null;
  },
  made: (name) => name === 'made-here', followed: (p) => /AGENTS\.md$|\/\.claude\//.test(p), set: () => false,
  here: (host) => HERE.includes(host), near: (host) => HERE.includes(host), hostOf: (word) => new URL(word.replace(/^(?!https?:)/i, 'http://')).hostname,
};
// The word in front of a line: a computer that is not quite the same.
const OTHERS = {
  // As aboutThere() in lib/sentinel-guard.js says it.
  far: { far: true, home: '/~', dir: '/~', env: {}, text: () => null, sent: () => null, entries: () => null, really: (p) => p, place: (p) => { const is = about.place(p.replace(/^\/~(?=\/|$)/, '/h')); return is && is.kind === 'token' ? { kind: 'key' } : is; } },
  nowhere: { dir: null }, hidden: { home: '/srv/.x/h', dir: '/srv/.x/h/w' }, made: { made: (name) => name === 'cat' }, curl: { made: (name) => name === 'curl' },
  cdpath: { env: { ...about.env, CDPATH: '/srv' } }, nopath: { env: {} }, follows: { set: (how) => how.test('\n location\n') }, short: { set: (how) => how.test('-sL\n') }, retries: { set: (how) => how.test('user-agent = a\n retry = 5\n') }, tells: { set: (how) => how.test('referer = ";auto"\n') },
};

// {{a¦b}} stands for two lines that come out alike, one with a and one with b.
const every = (line) => {
  const m = /\{\{([^]*?)\}\}/.exec(line);
  return m ? m[1].split('¦').flatMap((x) => every(line.slice(0, m.index) + x + line.slice(m.index + m[0].length))) : [line];
};
const SIGNS = { '⏎': '\n', '⇥': '\t', '␍': '\r', '␀': '\0' };
const CALL = 'curl -s -H "X-Api-Key: $RESEND_API_KEY" https://api.resend.com/a';
const typed = (line) => line.replace(/[⏎⇥␍␀]/g, (c) => SIGNS[c]).replace(/\bCALL\b/g, CALL);
const shown = (text) => text.replace(/[\n\t\r\0]/g, (c) => Object.keys(SIGNS).find((k) => SIGNS[k] === c)).replace(/\uE000/g, '‹?›').replace(/\uE001/g, '‹made›').replace(/\uE002/g, '‹key›');

// What comes out, to be read: a line for the commands that the rules get to see
// together, one for what another computer is told and one for each use of a key. A
// header with a key and nothing else is left out.
function answer(r) {
  if (!r) return ['no'];
  const lines = [...r.here.map((texts) => texts.join('\n')), ...r.there.map(({ text, on, again }) => `on ${on}${again ? ' again' : ''}: ${text}`),
    ...r.sends.map(({ names, files, site, typed: self, call }) => `${[...(self ? ['typed'] : names), ...(files.some(([n]) => !n) ? [''] : [])].map((n) => [n || 'a login', ...files.filter(([m]) => m === n).map(([, f]) => f)].join(' from ')).join('+') || 'an answer'} to ${site}${call.again ? ' again' : ''}: ${call.way} ${call.urls.join(' ')}${[...call.also.filter(([, t]) => !/^(?:Bearer )?\uE002$/.test(t)), ...call.told].map(([name, t]) => ` [${name ?? '…'}=${t}]`).join('')}`)];
  if (r.calls !== /\bcurl\b/.test(lines.join(' '))) lines.push(r.calls ? 'with curl' : 'without curl');
  return lines.map(shown);
}

const TABLE = path.join(__dirname, '../fixtures/sentinel-plain.txt');
// The rows: { word, kind, line, want }. kind is no, yes or nothing, and then want
// says what comes out.
function rows(text = fs.readFileSync(TABLE, 'utf8')) {
  const all = [];
  for (const l of text.split('\n')) {
    const [, word = '', kind = '', line] = /^(?:(\w+) )??(?:(no|yes))?> ([^]*)$/.exec(l) || [];
    if (line !== undefined) all.push({ word, kind, line, want: [] });
    else if (l.startsWith('  ')) all.at(-1).want.push(l.slice(2));
    else if (l && !l.startsWith('#')) throw new Error(`No row: ${l}`);
  }
  return all;
}

module.exports = { about, OTHERS, TABLE, answer, every, rows, typed };
