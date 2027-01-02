'use strict';

// A stand-in for osv.dev writes down every request it gets: address, headers
// and body. Every list and every name here is made up. A name with "secretco"
// in it is a private part, and must be in none of them.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const watch = require('../lib/sentinel-watch');
const BIN = path.join(__dirname, '..', 'bin', 'atris.js');

function folder(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-names-'));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  return dir;
}

// vulns: advisory ids by part name. details: false makes every advisory unreadable.
async function osv({ vulns = {}, details = true, batch } = {}) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}\n${JSON.stringify(req.headers)}\n${body}`);
      const answer = (code, json) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (batch && req.url === '/v1/querybatch') return answer(200, { results: batch(JSON.parse(body).queries) });
      if (req.url === '/v1/querybatch') return answer(200, { results: JSON.parse(body).queries.map((q) => ({ vulns: (vulns[q.package.name] || []).map((id) => ({ id })) })) });
      return details ? answer(200, { id: req.url.split('/').pop(), database_specific: { severity: 'LOW' } }) : answer(500, {});
    });
  });
  await new Promise((done) => srv.listen(0, '127.0.0.1', done));
  return { seen, base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((done) => srv.close(done)) };
}

// The real command in its own process, with an empty home folder.
function command(root, base, home = {}) {
  const homeDir = folder(home);
  const env = { PATH: process.env.PATH, HOME: homeDir, USERPROFILE: homeDir, ATRIS_OSV_BASE: base, ATRIS_SKIP_UPDATE_CHECK: '1', ATRIS_AUTO_UPDATE: 'off' };
  return new Promise((done) => {
    const p = spawn(process.execPath, [BIN, 'sentinel', 'watch', root, '--json', '--no-upload'], { env });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('close', (code) => done({ code, json: JSON.parse(out) }));
  });
}

const npmLock = (packages) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(Object.entries(packages).map(([k, resolved]) => [`node_modules/${k}`, { version: '1.0.0', ...(resolved ? { resolved } : {}) }])) } });
const NPM = 'https://registry.npmjs.org/x.tgz';
const berry = (...names) => names.map((n) => `"${n}@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "${n}@npm:1.0.0"\n`).join('\n');
const pnpm = (...names) => `lockfileVersion: '9.0'\n\npackages:\n\n${names.map((n) => `  '${n}@1.0.0':\n    resolution: {integrity: x}\n`).join('\n')}`;

// sent: the names that may leave. kept: the ones that stay and are told.
const LISTS = [
  ['requirements.txt names no place', { 'requirements.txt': 'requests==2.19.0\nsecretco-billing==1.2.0\n' }, ['requests'], ['secretco-billing']],
  ['only a second place is named', { 'requirements.txt': '--extra-index-url https://download.pytorch.org/whl/cu121\nsecretco-billing==1.2.0\n' }, [], ['secretco-billing']],
  ['the main place is public, but the command line of pip can name one more', { 'requirements.txt': '--index-url https://pypi.org/simple\nrequests==2.19.0\nlittle-known==1.2.0\n' }, ['requests'], ['little-known']],
  ['a list for pip next to one that shows the place', { 'requirements.txt': 'little-known==1.0\n', 'uv.lock': '[[package]]\nname = "little-known"\nversion = "1.0"\nsource = { registry = "https://pypi.org/simple" }\n' }, ['little-known'], []],
  ['a second place in a list of limits', { 'requirements.txt': '-i https://pypi.org/simple\n-c constraints.txt\nsecretco-billing==1.0\n', 'constraints.txt': '--extra-index-url https://pypi.secretco.example/simple\n' }, [], ['secretco-billing']],
  ['the main place is a word to fill in', { 'requirements.txt': '--index-url ${PIP_PLACE}\nsecretco-billing==1.2.0\n' }, [], ['secretco-billing']],
  ['a copy of a known part with a word of yours in its version', { 'requirements.txt': 'requests==2.19.0+secretco.1\n' }, [], ['requests']],
  ['npm list without addresses', { 'package-lock.json': npmLock({ lodash: '', 'secretco-ui': '', '@secretco/kit': '' }) }, ['lodash'], ['@secretco/kit', 'secretco-ui']],
  ['a name with an @scope, kept by npm itself', { 'package-lock.json': npmLock({ 'little-known': NPM, '@babel/core': NPM, '@babel/secretco-core': NPM, '@secretco/kit': NPM }) }, ['@babel/core', 'little-known'], ['@babel/secretco-core', '@secretco/kit']],
  ['a second place in the list that pulls this one in', { 'requirements.txt': '--extra-index-url https://pypi.secretco.example/simple\n-r requirements/base.txt\n', 'requirements/base.txt': '-i https://pypi.org/simple\nsecretco-billing==1.0\n' }, [], ['secretco-billing']],
  ['a folder of packages', { 'requirements.txt': '-i https://pypi.org/simple\n--find-links ./wheels\nsecretco-billing==1.0\n' }, [], ['secretco-billing']],
  ['a second place that is a word to fill in', { 'requirements.txt': '-i https://pypi.org/simple\n--extra-index-url=${WORK}/simple\nsecretco-billing==1.0\n' }, [], ['secretco-billing']],
  ['a second place in the settings of uv', { 'pyproject.toml': '[tool.uv]\nextra-index-url = [\n  "https://pypi.secretco.example/simple",\n]\n', 'requirements.txt': '-i https://pypi.org/simple\nsecretco-billing==1.0\n' }, [], ['secretco-billing']],
  ['a word of your own in the version of a public go module', { 'go.sum': 'golang.org/x/net v1.0.0-secretco.1 h1:a=\ngolang.org/x/text v0.0.0-20210101000000-abcdef123456 h1:a=\n' }, ['golang.org/x/text'], ['golang.org/x/net']],
  ['the list says npm, the project says a place of its own', { '.npmrc': 'registry=https://npm.secretco.example/\n', 'package-lock.json': npmLock({ 'secretco-ui': NPM }) }, [], ['secretco-ui']],
  ['two settings that do not agree', { '.npmrc': 'registry=https://registry.npmjs.org/\n', '.yarnrc.yml': 'npmRegistryServer: "https://npm.secretco.example"\n', 'yarn.lock': berry('secretco-ui') }, [], ['secretco-ui']],
  ['pnpm', { 'pnpm-lock.yaml': pnpm('lodash', 'secretco-ui', '@secretco/kit') }, ['lodash'], ['@secretco/kit', 'secretco-ui']],
  ['pnpm, the project says npm', { '.npmrc': 'registry=https://registry.npmjs.org/\n', 'pnpm-lock.yaml': pnpm('little-known', '@secretco/kit') }, ['little-known'], ['@secretco/kit']],
  ['yarn 4', { 'yarn.lock': berry('lodash', 'secretco-ui') }, ['lodash'], ['secretco-ui']],
  ['yarn 1 without addresses', { 'yarn.lock': '# yarn lockfile v1\n\nsecretco-ui@^1.0.0:\n  version "1.0.0"\n' }, [], ['secretco-ui']],
  ['bun', { 'bun.lock': '{\n  "lockfileVersion": 1,\n  "packages": {\n    "secretco-ui": ["secretco-ui@1.0.0", "", {}, "x"],\n  }\n}\n' }, [], ['secretco-ui']],
  ['bun, its settings say a place of its own', { '.npmrc': 'registry=https://registry.npmjs.org/\n', 'bunfig.toml': '[install]\nregistry = { url = "https://npm.secretco.example", token = "$T" }\n', 'bun.lock': '{\n  "lockfileVersion": 1,\n  "packages": {\n    "secretco-ui": ["secretco-ui@1.0.0", "", {}, "x"],\n  }\n}\n' }, [], ['secretco-ui']],
  ['poetry', { 'poetry.lock': ['requests', 'secretco-billing'].map((n) => `[[package]]\nname = "${n}"\nversion = "1.0"\n`).join('\n') }, ['requests'], ['secretco-billing']],
  ['go', { 'go.mod': 'module example.test/app\n', 'go.sum': 'golang.org/x/text v0.3.7 h1:a=\ngithub.com/secretco/billing v1.0.0 h1:a=\ngit.secretco.example/tool v1.0.0 h1:a=\n' }, ['golang.org/x/text'], ['git.secretco.example/tool', 'github.com/secretco/billing']],
  ['ruby without an address', { 'Gemfile.lock': 'GEM\n  specs:\n    secretco-gem (1.0)\n' }, [], ['secretco-gem']],
  ['pipenv, its place is not in the list', { 'Pipfile.lock': JSON.stringify({ _meta: { sources: [] }, default: { 'secretco-billing': { version: '==1.0', index: 'work' } } }) }, [], ['secretco-billing']],
  ['one list shows the place, another does not', { 'a/package-lock.json': npmLock({ 'little-known': NPM }), 'b/package-lock.json': npmLock({ 'little-known': '', 'secretco-ui': '' }) }, ['little-known'], ['secretco-ui']],
  ['two lists that do not agree', { 'a/package-lock.json': npmLock({ 'secretco-ui': NPM }), 'b/package-lock.json': npmLock({ 'secretco-ui': 'https://npm.secretco.example/x.tgz' }) }, [], ['secretco-ui']],
];

test('a name that nothing shows to be public is in no request, and is told as not checked', async () => {
  for (const [what, files, sent, kept] of LISTS) {
    const srv = await osv();
    try {
      const { code, json } = await command(folder(files), srv.base);
      const names = srv.seen.flatMap((r) => (JSON.parse(r.split('\n')[2] || '{}').queries || []).map((q) => q.package.name));
      assert.deepStrictEqual(names.sort(), sent, what);
      assert.doesNotMatch(srv.seen.join('\n'), /secretco/i, what);
      assert.deepStrictEqual(json.leftOut.map((p) => p.name).sort(), kept, what);
      assert.deepStrictEqual([json.packages, json.allCompared, json.incomplete, json.checked, code], [sent.length, !kept.length, json.leftOut.some((p) => p.unknown), Boolean(sent.length), sent.length ? 0 : 3], what);
    } finally { await srv.close(); }
  }
});

test('the report says what was not checked, and never that everything is fine', async () => {
  const srv = await osv();
  try {
    const say = async (text) => watch.renderReport(await watch.runWatch(folder({ 'requirements.txt': text }), { base: srv.base, homeDir: folder({}), env: {} }));
    const some = await say('requests==2.19.0\nsecretco-billing==1.2.0\n');
    assert.match(some, /not checked: 1 package version\. nothing here shows that it is public, so its name stays on this computer/);
    assert.match(some, /the versions that were compared\. not everything was/);
    assert.match(await say('requests==2.19.0\n'), /affect the versions you use/);
    assert.match(await say('secretco-billing==1.2.0\n'), /nothing was compared/);
  } finally { await srv.close(); }
});

test('a person can say that parts without a place are public. a known place of their own still stays', async () => {
  const srv = await osv();
  try {
    const files = { 'a/requirements.txt': 'little-known==1.0\n', 'b/package-lock.json': npmLock({ 'secretco-ui': 'https://npm.secretco.example/x.tgz' }), 'c/package-lock.json': npmLock({ 'secretco-ui': '' }), 'd/requirements.txt': '--extra-index-url https://pypi.secretco.example/simple\nsecretco-billing==1.0\n', 'e/requirements.txt': 'secretco-billing==1.0\n' };
    const { json } = await command(folder(files), srv.base, { '.atris/sentinel/settings.json': '{"unnamed":"public"}' });
    assert.match(srv.seen.join('\n'), /little-known/);
    assert.doesNotMatch(srv.seen.join('\n'), /secretco/);
    assert.deepStrictEqual(json.leftOut.map((p) => [p.name, p.place]), [['secretco-ui', 'npm.secretco.example'], ['secretco-billing', 'pypi.secretco.example']]);
    // Or that they are their own. Then none is sent and none is a gap.
    srv.seen.length = 0;
    const own = (await command(folder(files), srv.base, { '.atris/sentinel/settings.json': '{"unnamed":"private"}' })).json;
    assert.doesNotMatch(srv.seen.join('\n'), /little-known|secretco/);
    assert.deepStrictEqual([own.leftOut.map((p) => p.name).sort(), own.leftOut.some((p) => p.unknown), own.incomplete], [['little-known', 'secretco-billing', 'secretco-ui'], false, false]);
  } finally { await srv.close(); }
});

test('no list, and a list that is broken, are not a pass', async () => {
  const srv = await osv();
  try {
    for (const [what, files] of [
      ['no list', { 'index.js': '' }],
      ['npm, cut off', { 'package-lock.json': '{"lockfileVersion":3,"packages":{"node_modules/secretco-ui":{"ver' }],
      ['npm, something else', { 'package-lock.json': '{}' }],
      ['npm, blank', { 'package-lock.json': '' }],
      ['pnpm, something else', { 'pnpm-lock.yaml': 'secretco: broken\n' }],
      ['pnpm, cut off', { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\npackages:\n\n  secretco-u" }],
      ['yarn, something else', { 'yarn.lock': '<html>secretco</html>\n' }],
      ['poetry, something else', { 'poetry.lock': '\u0000\u0001secretco' }],
      ['go, something else', { 'go.sum': 'secretco\n' }],
      ['a merge nobody finished', { 'yarn.lock': `<<<<<<< HEAD\n${berry('lodash')}=======\n>>>>>>> secretco\n` }],
    ]) {
      const { code, json } = await command(folder(files), srv.base);
      assert.deepStrictEqual([code, json.ok, json.checked, json.allCompared], [3, false, false, false], what);
    }
    assert.deepStrictEqual(srv.seen, []);
    for (const [what, files] of [
      ['npm', { 'package-lock.json': '{"name":"a","lockfileVersion":3,"requires":true,"packages":{"":{"name":"a"}}}' }],
      ['yarn 1', { 'yarn.lock': '# THIS IS AN AUTOGENERATED FILE.\n# yarn lockfile v1\n\n\n' }],
      ['yarn 4', { 'yarn.lock': '' }],
      ['pnpm', { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n" }],
      ['poetry', { 'poetry.lock': 'package = []\n\n[metadata]\nlock-version = "2.0"\n' }],
      ['pip', { 'requirements.txt': '# nothing yet\n' }],
      ['cargo', { 'Cargo.lock': 'version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n' }],
    ]) {
      const { code, json } = await command(folder(files), srv.base);
      assert.deepStrictEqual([code, json.ok, json.allCompared], [0, true, true], `${what}: a list that really has no parts`);
    }
  } finally { await srv.close(); }
});

test('a hole nobody could read the details of is not called medium, and is not a pass', async () => {
  const files = { 'requirements.txt': 'requests==2.19.0\n' };
  for (const [details, code, says] of [[false, 3, /unknown {2}requests/], [true, 0, /low {6}requests/]]) {
    const srv = await osv({ vulns: { requests: ['GHSA-aaaa-0000-0001'] }, details });
    try {
      const r = await command(folder(files), srv.base);
      assert.deepStrictEqual([r.code, r.json.ok, r.json.allCompared], [code, details, details]);
      assert.match(watch.renderReport(r.json), says);
    } finally { await srv.close(); }
  }
});

test('an answer that is short or never ends is not a pass', async () => {
  for (const batch of [(q) => q.slice(1).map(() => ({})), (q) => q.map(() => null), (q) => q.map(() => ({ next_page_token: 'more' }))]) {
    const srv = await osv({ batch });
    try {
      const r = await command(folder({ 'requirements.txt': 'requests==2.19.0\nflask==1.0\n' }), srv.base);
      assert.deepStrictEqual([r.code, r.json.ok, r.json.checked, r.json.allCompared], [3, false, false, false]);
    } finally { await srv.close(); }
  }
});

test('a place of your own that only the settings of this computer name', async () => {
  const pip = { 'requirements.txt': '-i https://pypi.org/simple\nsecretco-billing==1.0\n' };
  const npm = { '.npmrc': 'registry=https://registry.npmjs.org/\n', 'pnpm-lock.yaml': pnpm('secretco-ui') };
  const own = 'https://pypi.secretco.example/simple';
  const home = folder({ 'pip.conf': `[global]\nextra-index-url =\n    https://pypi.org/simple\n    ${own}\n`, 'my.npmrc': 'registry=https://npm.secretco.example/\n', 'venv/pip.conf': `[install]\nindex-url = ${own}\n`, 'xdg/uv/uv.toml': `[[index]]\nurl = "${own}"\n` });
  for (const [files, env] of [
    [pip, { PIP_EXTRA_INDEX_URL: own }], [pip, { PIP_INDEX_URL: own }], [pip, { UV_INDEX: `work=${own}` }],
    [pip, { PIP_CONFIG_FILE: path.join(home, 'pip.conf') }], [pip, { VIRTUAL_ENV: path.join(home, 'venv') }], [pip, { XDG_CONFIG_HOME: path.join(home, 'xdg') }],
    [npm, { npm_config_registry: 'https://npm.secretco.example/' }], [npm, { NPM_CONFIG_USERCONFIG: path.join(home, 'my.npmrc') }],
  ]) {
    const sent = [];
    const request = async (method, url, o) => { sent.push(url, JSON.stringify(o)); return { status: 200, json: { results: o.body.queries.map(() => ({})) } }; };
    const ask = (e) => watch.runWatch(folder(files), { base: 'http://osv.test', homeDir: folder({}), env: e, request });
    const r = await ask(env);
    assert.deepStrictEqual([sent, r.leftOut.length, r.checked], [[], 1, false], JSON.stringify(env));
    const bare = await ask({});
    // pip alone never shows that a part is public, so its setting only tells whose it is.
    if (files === pip) assert.deepStrictEqual([r.leftOut[0].place, r.leftOut[0].unknown, bare.leftOut[0].unknown], ['pypi.secretco.example', undefined, true], JSON.stringify(env));
    else assert.strictEqual(bare.packages, 1, 'without that setting it is sent');
  }
});
