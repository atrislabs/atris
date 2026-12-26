'use strict';

// Packages that were reported as malware, by every way in, each beside one
// that must go on. Nothing is fetched here: these are names on a list.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const guard = require('../lib/sentinel-guard');
const packages = require('../lib/sentinel-packages');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'packages-')));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const env = { HOME: home, PATH: process.env.PATH };
const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true }); fs.writeFileSync(path.join(home, file), text); };

let last = null;
let id = 0;
function does(tool_name, tool_input, at = 'app') {
  fs.mkdirSync(path.join(home, at), { recursive: true });
  last = null;
  guard.hookMain({ env, argv: [], stdin: () => JSON.stringify({ session_id: `s${id}`, cwd: path.join(home, at), hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: `d${id++}` }), say: (d) => { last = d; return 2; } });
  return last ? (last.ask ? 'ask' : 'stop') : 'go';
}
const all = (want, commands, at) => { for (const command of commands) assert.strictEqual(does('Bash', { command }, at), want, command); };

test('a reported package is stopped by every way in, and its healthy versions are not', () => {
  all('stop', [
    'npm install flatmap-stream', 'npm i -D left-pad flatmap-stream@0.1.1', 'npx -y flatmap-stream', 'pnpm dlx flatmap-stream', 'yarn add pad@npm:flatmap-stream@0.1.1', 'cd /tmp && bun add nx@20.9.0', 'bash -c "npm i nx@20.9.0"',
    'pip install fabrice', 'python3 -m pip install "litellm==1.82.8"', 'uv add litellm==1.82.8', 'gem install moving-average -v 0.0.1', 'cargo add logs-update', 'go install github.com/shadowybulk/hypert/cmd/x@latest',
    'code --install-extension nrwl.angular-console@18.95.0', 'claude mcp add x -- npx -y flatmap-stream', 'ssh me@server.example "npm i flatmap-stream"',
  ]);
  assert.match(last.reason, /flatmap-stream was reported as malware/);
  all('go', ['npm install nx', 'npm i nx@^20.9.0', 'npm view flatmap-stream', 'npm uninstall flatmap-stream', 'pip install litellm', 'echo npm install flatmap-stream', 'code --install-extension nrwl.angular-console', 'npm install fs left-pad']);
  assert.strictEqual(does('Write', { file_path: '.mcp.json', content: '{"mcpServers":{"x":{"command":"npx","args":["-y","flatmap-stream@0.1.1"]}}}' }), 'stop');
  assert.strictEqual(does('Edit', { file_path: 'package.json', old_string: '"a": "1"', new_string: '"a": "1",\n"nx": "20.9.0"' }), 'stop');
  assert.strictEqual(does('Write', { file_path: 'package.json', content: '{"dependencies":{"nx":"^20.9.0"}}' }), 'go');
});

test('a list of the project that names one is not installed from', () => {
  const lists = {
    'package-lock.json': ['npm ci', '{"packages":{"":{},"node_modules/a/node_modules/nx":{\n"version":"20.9.0"}}}'],
    'yarn.lock': ['yarn', '"nx@^20.0.0":\n  version "20.9.0"\n'],
    'pnpm-lock.yaml': ['pnpm install', "packages:\n  left-pad@1.3.0:\n    x: y\n  '@ctrl/deluge@7.2.2':\n    x: y\n"],
    'requirements.txt': ['pip install -r requirements.txt', 'requests\nlitellm==1.82.8 # x\n'],
    'uv.lock': ['uv sync', '[[package]]\nname = "litellm"\nversion = "1.82.8"\n'],
    'Cargo.lock': ['cargo build', '[[package]]\nname = "logs-update"\nversion = "0.1.0"\n'],
  };
  for (const [file, [command, text]] of Object.entries(lists)) {
    write(`bad-${file}/${file}`, text);
    write(`good-${file}/${file}`, text.replace(/20\.9\.0|7\.2\.2|1\.82\.8/, '1.0.1').replace('logs-update', 'log'));
    all('stop', [command], `bad-${file}`);
    assert.match(last.reason, new RegExp(`${file.replace('.', '\\.')} names it`));
    all('go', [command], `good-${file}`);
  }
});

test('a name one letter away from one that everybody uses is a question', () => {
  all('ask', ['pip install djago', 'npm i expres', 'composer require symfony/consol']);
  assert.match(last.reason, /only looks like a well known package: symfony\/consol instead of symfony\/console/);
  all('go', ['pip install django', 'npm i express preact my-own-tool', 'npm i @acme/expres']);
});

test('a company can have a package of its own by the name of a public one', () => {
  write('corp/.npmrc', '@acme:registry=https://npm.acme.example/\n');
  write('corp2/.npmrc', 'registry=https://npm.acme.example/\n');
  all('stop', ['npm i flatmap-stream'], 'corp');
  all('ask', ['npm i flatmap-stream'], 'corp2');
});

test('the list says what it is, is whole, and holds nothing that everybody uses', () => {
  const file = fs.readFileSync(path.join(__dirname, '../lib/sentinel-bad-packages.bin'));
  const about = JSON.parse(file.subarray(0, file.indexOf(10)));
  assert.strictEqual(file.length, file.indexOf(10) + 1 + 8192 + about.entries * 3);
  const { names } = require('../lib/sentinel-known-names.json');
  assert.deepStrictEqual(Object.entries(names).flatMap(([eco, list]) => list.split(' ').filter((name) => packages.reported({ eco, name }))), []);
});
