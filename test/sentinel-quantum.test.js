'use strict';

// Sentinel quantum: the code rules, the tool verdicts, the site handshake
// and the command, against temp folders, a fake dialer and one real local
// TLS server. No outside network.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');

const quantum = require('../lib/sentinel-quantum');
const powers = require('../commands/sentinel-powers');

const made = [];
function tmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

async function capture(fn) {
  const out = [];
  const err = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try {
    const code = await fn();
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

const kinds = (text) => quantum.checkText('x', text).map((f) => `${f.kind}:${f.rule}`);

// A dialer that answers from a table: { 'host|groups': 'ok' | error code }.
function fakeConnect(table) {
  const calls = [];
  const connect = (opts, onSecure) => {
    calls.push(`${opts.host}|${opts.ecdhCurve}`);
    const socket = new EventEmitter();
    socket.destroy = () => {};
    socket.getProtocol = () => 'TLSv1.3';
    const answer = table[`${opts.host}|${opts.ecdhCurve}`] || table[opts.host] || 'ENOTFOUND';
    if (answer === 'throw') throw new Error('Failed to set ECDH curve');
    setImmediate(() => {
      if (answer === 'ok') onSecure();
      else socket.emit('error', Object.assign(new Error(answer), { code: answer }));
    });
    return socket;
  };
  return { connect, calls };
}

const TOOLS_OK = () => [{ tool: 'node', found: true, can: 'yes', library: 'OpenSSL 3.6.4' }];

// ---------------------------------------------------------------- code rules

test('code that locks data with the old math is found', () => {
  assert.deepStrictEqual(kinds('ct = key.encrypt(msg, padding.OAEP(mgf=mgf, algorithm=h, label=None))'), ['lock:rsa-encrypt']);
  assert.deepStrictEqual(kinds('const out = crypto.publicEncrypt(pub, buf);'), ['lock:rsa-encrypt']);
  assert.deepStrictEqual(kinds('const ecdh = crypto.createECDH("prime256v1");'), ['lock:key-agreement']);
  assert.deepStrictEqual(kinds('from nacl.public import SealedBox'), ['lock:key-agreement']);
  assert.deepStrictEqual(kinds('priv = X25519PrivateKey.generate()'), ['lock:key-agreement']);
});

test('a line that turns the new lock off is found', () => {
  assert.deepStrictEqual(kinds("tls.connect({ host, ecdhCurve: 'X25519:P-256' })"), ['pin:new-lock-pinned-off']);
  assert.deepStrictEqual(kinds("const ctx = { maxVersion: 'TLSv1.2' };"), ['pin:tls-capped-at-1-2']);
  assert.deepStrictEqual(kinds('ctx.maximum_version = ssl.TLSVersion.TLSv1_2'), ['pin:tls-capped-at-1-2']);
  assert.deepStrictEqual(kinds('    ssl_protocols TLSv1.1 TLSv1.2;'), ['pin:tls-capped-at-1-2']);
  assert.deepStrictEqual(kinds('    ssl_ecdh_curve X25519:secp384r1;'), ['pin:new-lock-pinned-off']);
});

test('old-math signatures are a separate, later risk', () => {
  assert.deepStrictEqual(kinds('token = jwt.encode(claims, key, algorithm="RS256")'), ['sign:old-math-signature']);
  assert.deepStrictEqual(kinds('key = Ed25519PrivateKey.generate()'), ['sign:old-math-signature']);
  assert.deepStrictEqual(kinds("const pair = crypto.generateKeyPairSync('ed25519');"), ['sign:old-math-signature']);
});

test('lines that are not this risk stay quiet', () => {
  for (const line of [
    'token = jwt.encode(claims, secret, algorithm="HS256")',
    'box = Fernet(key).encrypt(data)',
    'cipher = AESGCM(key)',
    "const c = crypto.createCipheriv('aes-256-gcm', key, iv);",
    "tls.connect({ host, ecdhCurve: 'X25519MLKEM768:X25519' })",
    '    ssl_protocols TLSv1.2 TLSv1.3;',
    "const ctx = { minVersion: 'TLSv1.2' };",
    '# we used to call padding.OAEP here',
    '// crypto.createECDH was removed',
    "const old = crypto.createECDH('prime256v1'); // atris-security-ignore",
    'digest = hashlib.sha256(body).hexdigest()',
  ]) {
    assert.deepStrictEqual(kinds(line).filter((k) => !k.startsWith('safe:')), [], line);
  }
});

test('a finding holds the place and a fixed sentence, never the code line', () => {
  const secretish = 'ct = key.encrypt(b"hunter2-do-not-print", padding.OAEP(mgf=mgf, algorithm=h, label=None))';
  const [f] = quantum.checkText('app/crypto.py', `x = 1\n${secretish}\n`);
  assert.strictEqual(f.file, 'app/crypto.py');
  assert.strictEqual(f.line, 2);
  assert.ok(!JSON.stringify(f).includes('hunter2'));
});

test('the check does not flag its own rules', () => {
  const file = path.join(__dirname, '..', 'lib', 'sentinel-quantum.js');
  const found = quantum.checkText('lib/sentinel-quantum.js', fs.readFileSync(file, 'utf8')).filter((f) => f.kind !== 'safe');
  assert.deepStrictEqual(found, []);
});

// ---------------------------------------------------------------- scan

test('scan lists code places, counts test files apart and reads only pins from config', () => {
  const root = tmp('quantum-scan-');
  write(root, 'app/wrap.py', 'from cryptography.hazmat.primitives.asymmetric import padding\nct = pub.encrypt(k, padding.OAEP(mgf=m, algorithm=h, label=None))\n');
  write(root, 'app/call.js', "fetch('https://api.vendor-one.com/v1/x');\nfetch('https://example.com/y');\nfetch('https://shop.example/z');\nfetch('https://api.vendor-one.com/v1/z');\n");
  write(root, 'tests/test_wrap.py', 'key = Ed25519PrivateKey.generate()\n');
  write(root, 'app/thing.test.js', "const e = crypto.createECDH('prime256v1');\n");
  write(root, 'deploy/nginx.conf', 'server {\n  ssl_protocols TLSv1.2;\n  # algorithm "RS256"\n}\n');
  write(root, 'deploy/app.yaml', 'jwt_alg: "RS256"\n');
  write(root, 'node_modules/dep/index.js', "crypto.createECDH('prime256v1');\n");
  write(root, 'vendor/lib/x.go', 'ecdh.P256().GenerateKey(rand.Reader)\n');
  const res = quantum.scanCode(root);
  assert.deepStrictEqual(res.places.map((p) => `${p.kind} ${p.file}:${p.line}`).sort(), ['lock app/wrap.py:2', 'pin deploy/nginx.conf:2']);
  assert.strictEqual(res.in_tests, 2);
  assert.deepStrictEqual(res.sites, [{ host: 'api.vendor-one.com', count: 2 }]);
  assert.strictEqual(res.incomplete, false);
});

test('scan says so when the project has more files than it reads', () => {
  const root = tmp('quantum-big-');
  for (let i = 0; i < 5; i += 1) write(root, `src/f${i}.js`, 'const x = 1;\n');
  assert.strictEqual(quantum.scanCode(root, { maxFiles: 3 }).incomplete, true);
  fs.writeFileSync(path.join(root, 'big.js'), '//'.repeat(300000));
  assert.deepStrictEqual(quantum.scanCode(root).too_big, ['big.js'], 'a file too large to read is named');
});

test('scan skips copies of the code that agents and tools leave inside the project', () => {
  const root = tmp('quantum-copies-');
  const line = "const sig = crypto.createSign('sha256');\n";
  write(root, 'src/sign.js', line);
  write(root, '.claude/worktrees/agent-1/src/sign.js', line);
  write(root, '.atris/salvage/2026-11-24/x.untracked/src/sign.js', line);
  write(root, 'scratch/copy-a/src/sign.js', line);
  write(root, 'scratch/copy-a/.git', 'gitdir: /somewhere/repo/.git/worktrees/copy-a\n');
  write(root, 'libs/sub/sign.js', line);
  write(root, 'libs/sub/.git', 'gitdir: ../../.git/modules/sub\n');
  const res = quantum.scanCode(root);
  assert.deepStrictEqual(res.places.map((p) => p.file).sort(), ['libs/sub/sign.js', 'src/sign.js']);
  assert.strictEqual(res.copies_skipped, 3);
});

test('copies do not use up the file budget before the real code', () => {
  const root = tmp('quantum-copy-budget-');
  for (let i = 0; i < 6; i += 1) write(root, `.claude/worktrees/a${i}/x.js`, 'const x = 1;\n');
  write(root, 'zz/real.js', "crypto.createSign('sha256');\n");
  const res = quantum.scanCode(root, { maxFiles: 3 });
  assert.strictEqual(res.incomplete, false);
  assert.deepStrictEqual(res.places.map((p) => p.file), ['zz/real.js']);
});

// ---------------------------------------------------------------- tools

test('a tool can ask for the new lock from OpenSSL 3.5 on', () => {
  assert.deepStrictEqual(quantum.libraryCan('OpenSSL 3.5.0 8 Apr 2025'), { can: 'yes', library: 'OpenSSL 3.5.0' });
  assert.strictEqual(quantum.libraryCan('OpenSSL 4.1.0 23 Oct 2026').can, 'yes');
  assert.strictEqual(quantum.libraryCan('OpenSSL 3.4.1 11 Feb 2025').can, 'no');
  assert.strictEqual(quantum.libraryCan('OpenSSL 3.0.13 30 Jan 2024').can, 'no');
  assert.strictEqual(quantum.libraryCan('OpenSSL 1.1.1w  11 Sep 2023').can, 'no');
  assert.strictEqual(quantum.libraryCan('LibreSSL 3.3.6').can, 'no');
  assert.strictEqual(quantum.libraryCan('curl 8.7.1 (x86_64-apple-darwin25.0) libcurl/8.7.1 (SecureTransport) LibreSSL/3.3.6 zlib/1.2.12').can, 'no');
  assert.strictEqual(quantum.libraryCan('curl 8.14.1 (aarch64-apple-darwin) libcurl/8.14.1 OpenSSL/3.5.2 zlib/1.3').can, 'yes');
  assert.strictEqual(quantum.libraryCan('curl 8.5.0 libcurl/8.5.0 BoringSSL zlib/1.3').can, 'unknown');
  assert.strictEqual(quantum.libraryCan('').can, 'unknown');
});

test('tools are read from PATH by version and a missing tool is not a verdict', () => {
  const asked = [];
  const runTool = (cmd, args) => {
    asked.push([cmd, ...args].join(' '));
    if (cmd === 'openssl') return 'OpenSSL 3.0.13 30 Jan 2024\n';
    if (cmd === 'python3') return 'OpenSSL 3.5.1 1 Jul 2025\n';
    throw new Error('not found');
  };
  const tools = quantum.checkTools({ runTool, versions: { openssl: '3.0.15+quic' } });
  assert.deepStrictEqual(tools.map((t) => `${t.tool}:${t.found ? t.can : 'missing'}`), ['node:no', 'openssl:no', 'curl:missing', 'python3:yes']);
  // python is started isolated, so it loads nothing from the project folder.
  assert.ok(asked.some((a) => a.startsWith('python3 -I -c ')));
});

// ---------------------------------------------------------------- sites

test('a site name is taken only in a plain shape', () => {
  assert.deepStrictEqual(quantum.parseSite('Atris.ai'), { host: 'atris.ai', port: 443 });
  assert.deepStrictEqual(quantum.parseSite('https://api.atris.ai/health?x=1'), { host: 'api.atris.ai', port: 443 });
  assert.deepStrictEqual(quantum.parseSite('db.example.org:6543'), { host: 'db.example.org', port: 6543 });
  for (const bad of ['', 'localhost', 'a b.com', 'x.com;rm -rf /', '-oProxyCommand=x.com', 'x.com:99999', 'http://x.com', '$(id).com', '10.0.0.1/../x']) {
    assert.throws(() => quantum.parseSite(bad), /not a (site name|port)/, bad);
  }
});

test('a site accepts, refuses, does not answer or cannot be asked', async () => {
  const { connect, calls } = fakeConnect({
    'yes.example.io|X25519MLKEM768': 'ok',
    'no.example.io|X25519MLKEM768': 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE',
    'no.example.io|X25519:P-256:P-384': 'ok',
    'gone.example.io': 'ENOTFOUND',
    'old.example.io': 'throw',
  });
  const ask = (host) => quantum.probeSite({ host, port: 443 }, { connect });
  assert.strictEqual((await ask('yes.example.io')).status, 'accepts');
  const no = await ask('no.example.io');
  assert.strictEqual(no.status, 'refuses');
  const gone = await ask('gone.example.io');
  assert.deepStrictEqual([gone.status, gone.reason], ['unreachable', 'the name was not found']);
  assert.strictEqual((await ask('old.example.io')).status, 'unchecked');
  // A site that accepts gets one handshake. Only a refusal earns the second.
  assert.deepStrictEqual(calls.filter((c) => c.startsWith('yes.')), ['yes.example.io|X25519MLKEM768']);
  assert.strictEqual((await quantum.probeSite({ host: 'yes.example.io', port: 443 }, { connect, canAsk: false })).status, 'unchecked');
});

// The real thing: two local TLS servers, one left on its defaults and one
// held to the old lock. Needs the openssl program for a throwaway
// certificate and a node that can ask for the new lock.
test('a real local server is read right both ways', async (t) => {
  const nodeLib = quantum.libraryCan(`OpenSSL ${String(process.versions.openssl || '').replace(/[^0-9.].*$/, '')}`);
  if (nodeLib.can !== 'yes') { t.skip('this node cannot ask for the new lock'); return; }
  const dir = tmp('quantum-tls-');
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyFile, '-out', certFile, '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore', timeout: 15000 });
  } catch { t.skip('no openssl program to make a test certificate'); return; }
  const key = fs.readFileSync(keyFile);
  const cert = fs.readFileSync(certFile);
  const serve = (extra) => new Promise((resolve) => {
    const server = tls.createServer({ key, cert, ...extra }, (s) => s.end());
    server.on('tlsClientError', () => {});
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  const modern = await serve({});
  const old = await serve({ ecdhCurve: 'X25519:P-256' });
  try {
    const deps = { tlsOptions: { rejectUnauthorized: false }, timeoutMs: 5000 };
    const a = await quantum.probeSite({ host: '127.0.0.1', port: modern.address().port }, deps);
    const b = await quantum.probeSite({ host: '127.0.0.1', port: old.address().port }, deps);
    assert.strictEqual(a.status, 'accepts');
    assert.strictEqual(b.status, 'refuses');
    // With the certificate check on, a self-signed site is never called a pass.
    const strict = await quantum.probeSite({ host: '127.0.0.1', port: modern.address().port }, { timeoutMs: 5000 });
    assert.deepStrictEqual([strict.status, strict.reason], ['unreachable', 'its certificate did not check out']);
  } finally {
    modern.close();
    old.close();
  }
});

// ---------------------------------------------------------------- grade

test('the grade fails only on a site that turned the new lock down', () => {
  const base = { code: { places: [] }, tools: TOOLS_OK(), sites: [] };
  assert.strictEqual(quantum.gradeOf(base), 'pass');
  assert.strictEqual(quantum.gradeOf({ ...base, code: { places: [{ kind: 'sign' }, { kind: 'safe' }] } }), 'pass');
  assert.strictEqual(quantum.gradeOf({ ...base, code: { places: [{ kind: 'lock' }] } }), 'warn');
  assert.strictEqual(quantum.gradeOf({ ...base, code: { places: [{ kind: 'pin' }] } }), 'warn');
  assert.strictEqual(quantum.gradeOf({ ...base, tools: [{ tool: 'curl', found: true, can: 'no' }] }), 'warn');
  assert.strictEqual(quantum.gradeOf({ ...base, tools: [{ tool: 'curl', found: false, can: 'unknown' }] }), 'pass');
  assert.strictEqual(quantum.gradeOf({ ...base, sites: [{ status: 'unreachable' }] }), 'warn');
  assert.strictEqual(quantum.gradeOf({ ...base, sites: [{ status: 'accepts' }, { status: 'refuses' }] }), 'fail');
});

// ---------------------------------------------------------------- command

test('the command reports in plain words and exits by what it found', async () => {
  const root = tmp('quantum-cmd-');
  write(root, 'src/wrap.js', "const out = crypto.publicEncrypt(pub, buf);\nfetch('https://api.vendor-two.io/v1');\n");
  const { connect } = fakeConnect({
    'yes.example.io|X25519MLKEM768': 'ok',
    'no.example.io|X25519MLKEM768': 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE',
    'no.example.io|X25519:P-256:P-384': 'ok',
    'api.vendor-two.io|X25519MLKEM768': 'ok',
  });
  const deps = { connect, checkTools: TOOLS_OK };

  const plain = await capture(() => powers.quantumCommand([root, '--host', 'yes.example.io'], deps));
  assert.strictEqual(plain.code, 0);
  assert.match(plain.out, /accepts {4}yes\.example\.io/);
  assert.match(plain.out, /1 place: locks data with the old math/);
  assert.match(plain.out, /src\/wrap\.js:1/);
  assert.match(plain.out, /overall: warn/);
  assert.match(plain.out, /api\.vendor-two\.io/);
  assert.ok(!plain.out.includes('publicEncrypt'), 'the code line is never printed');

  const refused = await capture(() => powers.quantumCommand([root, '--host=no.example.io', '--json'], deps));
  assert.strictEqual(refused.code, 1);
  const body = JSON.parse(refused.out);
  assert.strictEqual(body.ok, false);
  assert.strictEqual(body.grade, 'fail');
  assert.strictEqual(body.sites[0].status, 'refuses');

  const missing = await capture(() => powers.quantumCommand([root, '--host', 'gone.example.io'], deps));
  assert.strictEqual(missing.code, 3);
  assert.match(missing.out, /no answer {2}gone\.example\.io {2}the name was not found/);

  const fromCode = await capture(() => powers.quantumCommand([root, '--sites-in-code', '--json'], deps));
  assert.strictEqual(fromCode.code, 0);
  assert.deepStrictEqual(JSON.parse(fromCode.out).sites.map((s) => `${s.host} ${s.status} ${s.from}`), ['api.vendor-two.io accepts code']);
});

test('the command asks no site unless told to and refuses odd input', async () => {
  const root = tmp('quantum-quiet-');
  write(root, 'src/call.js', "fetch('https://api.vendor-three.io/v1');\n");
  const { connect, calls } = fakeConnect({});
  const deps = { connect, checkTools: TOOLS_OK };
  const quiet = await capture(() => powers.quantumCommand([root], deps));
  assert.strictEqual(quiet.code, 0);
  assert.deepStrictEqual(calls, []);
  assert.match(quiet.out, /none asked/);
  assert.match(quiet.out, /overall: pass/);
  for (const argv of [[root, '--host'], [root, '--host', 'x.com;id'], [root, '--nope'], [path.join(root, 'missing')]]) {
    const bad = await capture(() => powers.quantumCommand(argv, deps));
    assert.strictEqual(bad.code, 2, argv.join(' '));
  }
  assert.deepStrictEqual(calls, []);
});

test('sentinel routes quantum and lists it in help', async () => {
  const { auditCommand } = require('../commands/security-review');
  const help = await capture(() => auditCommand(['quantum', '--help']));
  assert.strictEqual(help.code, 0);
  assert.match(help.out, /atris sentinel quantum --host example\.com/);
  const main = await capture(() => auditCommand(['help', 'all']));
  assert.match(main.out, /atris sentinel quantum \[path\]/);
});
