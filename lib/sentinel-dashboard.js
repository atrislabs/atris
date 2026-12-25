'use strict';

// The Sentinel dashboard: how every protected folder is doing, for someone
// who knows nothing about computers.
//
//   renderText   the same words for a terminal or an agent
//   pageHtml     one page that works as a saved file, with nothing loaded
//                from outside
//   serve        the page with working buttons, on this computer only
//
// File names come from strangers, so the page never builds HTML from them.
// The server answers only on 127.0.0.1, only at an address that holds a
// random key, and only to requests its own page makes.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');
const health = require('./sentinel-health');

const { STATE_WORDS, one } = health;

function ago(iso, now = new Date()) {
  const m = Math.round((now - new Date(iso)) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${one(m, 'minute')} ago`;
  if (m < 60 * 36) return `${one(Math.round(m / 60), 'hour')} ago`;
  return `${one(Math.round(m / 1440), 'day')} ago`;
}

// The guard stops a dangerous command before an AI helper runs it. Null when
// Claude Code, the helper it works with, is not on this computer.
function guardOf(p, deps) {
  const home = health.homeOf(deps);
  if (!fs.existsSync(path.join(home, '.claude'))) return null;
  const install = require('./sentinel-guard-install');
  const env = { ...process.env, HOME: home };
  const on = [true, false].some((global) => { const s = install.status({ global, root: p.path, env }); return s.installed && !s.hooks_off; });
  return { on, stopped: on ? install.recentBlocks({ env, sinceMs: 7 * 86400000 }).length : 0 };
}
const guardSay = (g) => (g.on ? `On. It stopped ${one(g.stopped, 'dangerous command')} on this computer this week.` : 'Off. Nothing stops an AI helper from running a dangerous command here.');

// Everything the page and an agent need, in one object.
function state(deps = {}, now = new Date()) {
  const { projects, every } = health.readProjects(deps);
  return {
    schema: 'atris.sentinel_dashboard.v1',
    at: now.toISOString(),
    every: every || null,
    set_aside: readAside(deps),
    projects: projects.map((p) => {
      const h = health.readHealth(p.id, deps);
      const s = health.summary(h, p, now);
      return {
        id: p.id, name: p.name, path: p.path, kind: h ? h.kind : '', state: s.state, say: s.say,
        checked_at: h ? h.checked_at : null, fix_now: s.needs, worth_a_look: s.looks, marked_fine: s.fine,
        checked: h ? h.areas : [], not_checked: s.missing, guard: guardOf(p, deps), latest: h ? [...(h.events || [])].reverse() : [], strip: h ? h.strip || [] : [],
      };
    }),
  };
}

function headline(st) {
  const n = (k) => st.projects.filter((p) => p.state === k).length;
  if (!st.projects.length) return 'No folder is protected yet.';
  if (n('needs')) { const t = st.projects.reduce((a, p) => a + p.fix_now.length, 0); return `${one(t, 'thing')} need${t === 1 ? 's' : ''} you.`; }
  if (n('good')) return n('unchecked') ? 'Looks good, with parts not checked.' : 'Looks good.';
  return 'Not checked yet.';
}

const where = (f) => `${f.file}${f.line ? `, line ${f.line}` : ''}`;

// A message a person can paste into any AI. It never asks for the secret.
function askAi(p, f) {
  return [
    'Help me fix a security problem on my computer. I am not technical, so go one small step at a time and wait for me after each step.',
    '',
    `Problem: ${f.title}${f.detail ? ` (${f.detail})` : ''}`,
    `Where: ${where(f)}, in the folder ${p.path}`,
    f.why ? `Why it matters: ${f.why}` : '',
    f.fix ? `Suggested fix: ${f.fix}` : '',
    '',
    'Do not ask me to type or paste any password, key or card number into this chat, and do not open the file if it could run something.',
  ].filter((l, i, a) => l || a[i - 1]).join('\n');
}

function renderText(st, { full = false, now = new Date() } = {}) {
  const L = ['', `  ${headline(st)}`, ''];
  if (!st.projects.length) L.push('  protect one with: atris sentinel protect <folder>', '');
  for (const p of st.projects) {
    const files = p.checked.find((a) => a.id === 'files');
    L.push(`  ${STATE_WORDS[p.state]}   ${p.name}${files ? `, ${files.state === 'checked' ? 'checked' : 'tried'} ${ago(p.checked_at, now)}` : ''}`);
    L.push(`  ${p.say}`);
    const list = full ? [...p.fix_now, ...p.worth_a_look] : p.fix_now.slice(0, 3);
    if (list.length) L.push('');
    list.forEach((f, i) => {
      L.push(`  ${i + 1}. ${f.title}${full && f.level === 'look' ? ' (worth a look)' : ''}`);
      L.push(`     ${where(f)}${f.detail ? ` (${f.detail})` : ''}`);
      if (full && f.why) L.push(`     why: ${f.why}`);
      if (f.fix) L.push(`     do this: ${f.fix}`);
    });
    const word = st.projects.filter((x) => x.name === p.name).length > 1 || !/^[\w.-]+$/.test(p.name) ? p.id : p.name;
    if (!full && p.fix_now.length > 3) L.push(`  and ${p.fix_now.length - 3} more: atris sentinel dashboard ${word}`);
    L.push('');
    if (full) L.push('  checked:', ...p.checked.filter((a) => a.state === 'checked').map((a) => `    ${a.name}: ${a.say}`));
    if (p.not_checked.length) L.push('  not checked:', ...p.not_checked.map((t) => `    ${t}`));
    if (p.guard) L.push('  guard for AI helpers:', `    ${guardSay(p.guard)}`, ...(p.guard.on ? [] : ['    turn it on: atris sentinel guard install --global']));
    if (full && p.latest.length) { L.push('', '  latest:'); for (const e of p.latest.slice(0, 8)) L.push(`    ${ago(e.at, now)}: ${e.say}`); }
    L.push('');
  }
  if (st.projects.length) L.push('  this found what fixed rules can see. it cannot prove that nothing else is wrong.', '');
  return L.join('\n');
}

// ---------------------------------------------------------------- set aside

// Moves a harmful file out of reach. It can be put back at any time.
const asidePath = (deps) => path.join(health.base(deps), 'set-aside');
function readAside(deps) { return health.readJson(path.join(asidePath(deps), 'list.json'), []); }

// Only for files that are themselves the danger, never for one that holds
// something the person needs.
const CAN_SET_ASIDE = new Set(['program-in-disguise', 'runs-a-command', 'fetches-on-open', 'fake-login-page', 'fake-sender', 'link-goes-elsewhere', 'lookalike-site', 'script-inside', 'hidden-orders']);

function findingOf(id, finding, deps) {
  const p = health.readProjects(deps).projects.find((x) => x.id === id);
  const h = p && health.readHealth(id, deps);
  const f = h && h.findings.find((x) => x.id === finding);
  if (!f || !f.file) throw new Error('that is not on the list any more. check again first');
  const full = path.resolve(p.path, f.file);
  const real = fs.realpathSync(full);
  const root = fs.realpathSync(p.path);
  if (real !== path.join(root, path.relative(p.path, full)) || !real.startsWith(root + path.sep) || !fs.lstatSync(full).isFile()) throw new Error('that file is somewhere else now');
  return { p, f, full };
}

function setAside(id, finding, deps = {}) {
  const { p, f, full } = findingOf(id, finding, deps);
  if (!CAN_SET_ASIDE.has(f.rule)) throw new Error('this file is yours to keep. fix what is in it instead');
  const list = readAside(deps);
  const slot = crypto.randomBytes(8).toString('hex');
  const held = path.join(asidePath(deps), `${slot}.held`);
  fs.mkdirSync(asidePath(deps), { recursive: true, mode: 0o700 });
  // Copy, check, then remove, so a full disk never loses the file.
  fs.copyFileSync(full, held, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(held, 0o400);
  if (!fs.readFileSync(held).equals(fs.readFileSync(full))) { fs.rmSync(held, { force: true }); throw new Error('the copy did not match. nothing was moved'); }
  health.writeJson(path.join(asidePath(deps), 'list.json'), [...list, { id: slot, name: path.basename(full), from: full, project: p.id, title: f.title, at: new Date().toISOString() }]);
  fs.rmSync(full);
  return { id: slot, name: path.basename(full) };
}

function putBack(slot, deps = {}) {
  const list = readAside(deps);
  const it = list.find((x) => x.id === slot);
  if (!it) throw new Error('that file is not set aside');
  if (fs.existsSync(it.from)) throw new Error('there is a file with that name in the old place already. nothing was moved');
  const held = path.join(asidePath(deps), `${it.id}.held`);
  fs.mkdirSync(path.dirname(it.from), { recursive: true });
  fs.copyFileSync(held, it.from, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(it.from, 0o600);
  health.writeJson(path.join(asidePath(deps), 'list.json'), list.filter((x) => x.id !== slot));
  fs.rmSync(held, { force: true });
  return { name: it.name };
}

// ---------------------------------------------------------------- the page

function pageData(st, live = null) {
  const more = (p) => (f) => ({ ...f, ask: askAi(p, f), aside: CAN_SET_ASIDE.has(f.rule) });
  return { ...st, projects: st.projects.map((p) => ({ ...p, fix_now: p.fix_now.map(more(p)), worth_a_look: p.worth_a_look.map(more(p)), guard: p.guard && { ...p.guard, say: guardSay(p.guard) } })), headline: headline(st), live };
}

function pageHtml(st, { live = null, nonce = crypto.randomBytes(16).toString('base64') } = {}) {
  const data = JSON.stringify(pageData(st, live)).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ');
  const csp = `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src ${live ? "'self'" : "'none'"}; base-uri 'none'; form-action 'none'`;
  const fill = { CSP: csp, NONCE: nonce, DATA: data };
  return fs.readFileSync(path.join(__dirname, 'sentinel-dashboard.html'), 'utf8').replace(/__(CSP|NONCE|DATA)__/g, (_, k) => fill[k]);
}

const pagePath = (deps) => path.join(health.base(deps), 'dashboard.html');
function writePage(deps = {}) {
  fs.mkdirSync(health.base(deps), { recursive: true, mode: 0o700 });
  fs.writeFileSync(pagePath(deps), pageHtml(state(deps)), { mode: 0o600 });
  return pagePath(deps);
}

// Show a file in its folder. It is never opened.
function reveal(full, platform = process.platform, run = execFile) {
  const [cmd, args] = platform === 'darwin' ? ['open', ['-R', full]] : platform === 'win32' ? ['explorer', [`/select,${full}`]] : ['xdg-open', [path.dirname(full)]];
  run(cmd, args, { timeout: 10000 }, () => {});
}

// check(id) checks one folder and resolves when its health is saved.
function serve({ deps = {}, port = 0, check, show = reveal } = {}) {
  const key = crypto.randomBytes(24).toString('base64url');
  let host = '';
  const busy = new Map();
  const send = (res, code, type, body, more = {}) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', ...more }); res.end(body); };
  const json = (res, code, data) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(data));
  const actions = {
    check: async ({ id }) => {
      if (!health.readProjects(deps).projects.some((p) => p.id === id)) throw new Error('this folder is not on the list');
      if (!busy.has(id)) busy.set(id, Promise.resolve(check(id)).finally(() => busy.delete(id)));
      await busy.get(id);
    },
    fine: ({ id, finding, fine }) => { health.markFine(id, String(finding), Boolean(fine), deps); },
    show: ({ id, finding }) => { show(findingOf(id, finding, deps).full); },
    aside: async ({ id, finding }) => { setAside(id, finding, deps); await actions.check({ id }); },
    guard: ({ on }) => { require('./sentinel-guard-install')[on ? 'install' : 'uninstall']({ global: true, env: { ...process.env, HOME: health.homeOf(deps) } }); },
    back: async ({ slot }) => { const it = readAside(deps).find((x) => x.id === slot); putBack(slot, deps); if (it) await actions.check({ id: it.project }).catch(() => {}); },
  };
  const server = http.createServer(async (req, res) => {
    // A web page elsewhere can aim a request here under a name of its own
    // (DNS rebinding). The Host line gives it away.
    if (req.headers.host !== host) return json(res, 403, { error: 'not from this page' });
    const [, k, what = ''] = String(req.url).split('?')[0].split('/');
    if (k.length !== key.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(key))) return json(res, 404, { error: 'not found' });
    if (req.method === 'GET' && what === '') {
      const nonce = crypto.randomBytes(16).toString('base64');
      return send(res, 200, 'text/html; charset=utf-8', pageHtml(state(deps), { live: `/${key}`, nonce }));
    }
    if (req.method === 'GET' && what === 'state') return json(res, 200, pageData(state(deps), `/${key}`));
    if (req.method !== 'POST' || !Object.hasOwn(actions, what)) return json(res, 404, { error: 'not found' });
    if (req.headers.origin !== `http://${host}` || !/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 403, { error: 'not from this page' });
    let body = '';
    for await (const c of req) { body += c; if (body.length > 10000) return json(res, 413, { error: 'too long' }); }
    try { await actions[what](JSON.parse(body)); return json(res, 200, { ok: true }); } catch (e) { return json(res, 400, { error: String(e.message || e) }); }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      host = `127.0.0.1:${server.address().port}`;
      resolve({ url: `http://${host}/${key}/`, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) });
    });
  });
}

module.exports = { state, headline, renderText, askAi, pageHtml, writePage, pagePath, serve, setAside, putBack, readAside, reveal, ago };
