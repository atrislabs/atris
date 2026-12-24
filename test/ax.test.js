const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const ax = require('../ax');

function listenLocal(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

// A cwd with no .git/atris/atris.md marker anywhere up its (nonexistent) tree.
// os.tmpdir() and /tmp are not safe here — a stray /tmp/atris turns them into
// a "workspace" for the walk-up detector.
const NON_WORKSPACE_CWD = '/nonexistent/ax-non-workspace';

test('ax routes workspace questions local inside a workspace, cloud outside', () => {
  const repoCwd = path.join(__dirname, '..');
  assert.equal(ax.resolveRoute('what files are here?', { cwd: repoCwd }), 'local');
  assert.equal(ax.resolveRoute('search src for the input component', { cwd: repoCwd }), 'local');
  assert.equal(ax.resolveRoute('fix the xp game tests', { cwd: repoCwd }), 'local');
  assert.equal(ax.resolveRoute('what files are here?', { cwd: NON_WORKSPACE_CWD }), 'cloud');
  // Workspace standard v2: inside a workspace every prompt routes local with
  // tools attached; the model decides whether to use them, even for pure chat.
  assert.equal(ax.resolveRoute('what is the capital of france?', { cwd: repoCwd }), 'local');
  assert.equal(ax.resolveRoute('what is the capital of france?', { cwd: NON_WORKSPACE_CWD }), 'cloud');

  const payload = ax.buildPayload('what files are here?', {
    mode: 'fast',
    cwd: NON_WORKSPACE_CWD,
  });

  assert.equal(payload.model, 'atris:fast');
  assert.equal(payload.workspace_path, undefined);
  assert.equal(payload.max_turns, 1);

  const localPayload = ax.buildPayload('what files are here?', {
    mode: 'fast',
    route: 'local',
    cwd: '/tmp/project',
  });
  assert.equal(localPayload.workspace_path, '/tmp/project');
  assert.equal(localPayload.max_turns, 16);
});

test('ax fast tool-capable turns get pro timeout headroom', () => {
  const cloudToolPayload = ax.buildPayload('check my connected tools', {
    mode: 'fast',
    route: 'cloud',
    cwd: NON_WORKSPACE_CWD,
  });
  assert.equal(cloudToolPayload.model, 'atris:fast');
  assert.equal(cloudToolPayload.max_turns, 1);
  assert.equal(Array.isArray(cloudToolPayload.local_tools), true);
  assert.equal(ax.postTurnTimeoutMs(cloudToolPayload, { local: false }), 180000);

  const localToolPayload = ax.buildPayload('edit this repo and run tests', {
    mode: 'fast',
    route: 'local',
    cwd: '/tmp/project',
  });
  assert.equal(localToolPayload.max_turns, 16);
  assert.equal(ax.postTurnTimeoutMs(localToolPayload, { local: true }), 180000);

  assert.equal(ax.postTurnTimeoutMs({ model: 'atris:fast', max_turns: 1 }, { local: false }), 60000);
  assert.equal(ax.postTurnTimeoutMs({ model: 'atris:pro', max_turns: 24 }, { local: true }), 180000);
  assert.equal(ax.postTurnTimeoutMs({ model: 'atris:max', max_turns: 24 }, { local: true }), 300000);
});

test('ax headless turn runs a bounded prompt and returns structured result', async () => {
  const calls = [];
  const payload = await ax.runHeadlessTurn('bounded prompt', {
    mode: 'fast',
    cwd: '/workspace/demo',
    route: 'local',
    verify: 'npm test',
    turnFunction: async (message, options) => {
      calls.push({ message, options });
      options.output.write('aux text that must not become the answer');
      return { output: 'bounded answer', durationMs: 12, events: [] };
    },
  });

  assert.deepEqual(payload, {
    ok: true,
    model: ax.modelForMode('fast'),
    output: 'bounded answer',
    durationMs: 12,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message, 'bounded prompt');
  assert.equal(calls[0].options.cwd, '/workspace/demo');
  assert.equal(calls[0].options.route, 'local');
  assert.equal(calls[0].options.verify, 'npm test');
  assert.equal(calls[0].options.showProgress, false);
  assert.equal(calls[0].options.output.isTTY, false);
});

test('ax headless turn returns structured failure result', async () => {
  const payload = await ax.runHeadlessTurn('bounded prompt', {
    mode: 'fast',
    turnFunction: async () => {
      throw new Error('backend unavailable');
    },
  });

  assert.equal(payload.ok, false);
  assert.equal(payload.model, ax.modelForMode('fast'));
  assert.equal(payload.output, '');
  assert.equal(Number.isInteger(payload.durationMs), true);
  assert.match(payload.error, /backend unavailable/);
});

test('ax headless turn sends the verbatim prompt over the real HTTP transport', async () => {
  // The two tests above stub `turnFunction` entirely, which bypasses
  // postTurn/buildPayload and the real wire request — they cannot catch a
  // regression where the prompt is lost or mutated before it reaches the
  // backend. This one runs runHeadlessTurn -> postTurn -> buildPayload for
  // real against a local HTTP stub and inspects the actual outbound body.
  const prompt = 'grep for runHeadlessTurn in /Users/keshavrao/arena/atris-cli/ax and quote the exact line where it is defined';
  let requestBody = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requestBody = body;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ type: 'text_delta', content: 'stub final answer' }) + '\n\n');
    });
  });
  const port = await listenLocal(server);
  const previousBackendUrl = process.env.AX_BACKEND_URL;
  process.env.AX_BACKEND_URL = `http://127.0.0.1:${port}/api/atris2/turn`;

  try {
    const payload = await ax.runHeadlessTurn(prompt, {
      mode: 'fast',
      cwd: path.join(__dirname, '..'),
      route: 'local',
    });

    assert.equal(payload.ok, true);
    assert.equal(payload.output, 'stub final answer');
    assert.deepEqual(JSON.parse(requestBody).message, prompt);
    // On the wire, the turn says it is the person's own terminal chat.
    assert.equal(JSON.parse(requestBody).surface, 'cli');
  } finally {
    if (previousBackendUrl === undefined) delete process.env.AX_BACKEND_URL;
    else process.env.AX_BACKEND_URL = previousBackendUrl;
    await closeServer(server);
  }
});

test('ax tells the backend this is the person\'s own terminal chat, except on a business computer', () => {
  // The backend gives a surface "cli" turn the person's Atris memory tools. Same name on
  // every route the person's own chat takes: inside a project folder and in the cloud.
  for (const mode of ['fast', 'pro', 'rapid']) {
    assert.equal(ax.buildPayload('what do you know about me?', { mode, route: 'local', cwd: '/tmp/project' }).surface, 'cli');
    assert.equal(ax.buildPayload('what do you know about me?', { mode, route: 'cloud', cwd: NON_WORKSPACE_CWD }).surface, 'cli');
  }
  const local = ax.buildPayload('what do you know about me?', { mode: 'fast', route: 'local', cwd: '/tmp/project' });
  assert.equal(local.workspace_path, '/tmp/project');
  assert.equal(local.local_executor, undefined);
  assert.equal(local.memory_enabled, undefined);  // never switches memory off, never forces the old journal on
  const cloud = ax.buildPayload('what do you know about me?', { mode: 'fast', route: 'cloud', cwd: '/tmp/project' });
  assert.equal(cloud.workspace_path, undefined);

  // A business computer turn keeps the shape it has today: no surface named.
  const business = ax.buildPayload('what do you know about me?', { mode: 'pro', business: { slug: 'acme' } });
  assert.equal(business.surface, undefined);
  assert.equal(business.workspace_path, '/workspace/acme');
  assert.equal(business.local_executor, true);
});

test('ax headless turn surfaces the backend result event as output, not leftover tool-loop narration', async () => {
  // Root cause: local tool-loop turns stream throwaway narration via
  // text_delta before the model actually does the work ("Acknowledged, let
  // me check that...") and only produce the real answer in the final
  // `result` event. handleEvent's old `!state.output` guard meant the first
  // text_delta permanently blocked the authoritative `result` from ever
  // overwriting it, so headless --print (and chat) silently returned the
  // narration instead of the answer.
  const prompt = 'grep for runHeadlessTurn in /Users/keshavrao/arena/atris-cli/ax and quote the exact line where it is defined';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ type: 'text_delta', content: "Acknowledged. I'm ready. What would you like me to look up?" }) + '\n\n');
      res.write('data: ' + JSON.stringify({ type: 'assistant_blocks', blocks: [{ type: 'tool_use', tool: 'grep', input: { pattern: 'runHeadlessTurn' } }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ type: 'tool_results', results: [{ output: 'ax:2627' }] }) + '\n\n');
      res.end('data: ' + JSON.stringify({ type: 'result', result: 'It is defined at ax:2627 — `async function runHeadlessTurn(message, options = {}) {`' }) + '\n\n');
    });
  });
  const port = await listenLocal(server);
  const previousBackendUrl = process.env.AX_BACKEND_URL;
  process.env.AX_BACKEND_URL = `http://127.0.0.1:${port}/api/atris2/turn`;

  try {
    const payload = await ax.runHeadlessTurn(prompt, {
      mode: 'fast',
      cwd: path.join(__dirname, '..'),
      route: 'local',
    });

    assert.equal(payload.ok, true);
    assert.equal(payload.output, 'It is defined at ax:2627 — `async function runHeadlessTurn(message, options = {}) {`');
    assert.doesNotMatch(payload.output, /Acknowledged\. I'm ready/);
  } finally {
    if (previousBackendUrl === undefined) delete process.env.AX_BACKEND_URL;
    else process.env.AX_BACKEND_URL = previousBackendUrl;
    await closeServer(server);
  }
});

test('ax returns the prompt when the result event lands, without waiting for the stream to close', async () => {
  let response;
  let watchdog;
  const server = http.createServer((req, res) => {
    response = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ type: 'text_delta', content: 'Hi.' }) + '\n\n');
    res.write('data: ' + JSON.stringify({ type: 'result', result: 'Hi.' }) + '\n\n');
    watchdog = setTimeout(() => res.end(), 15_000);
  });
  const port = await listenLocal(server);
  const previousBackendUrl = process.env.AX_BACKEND_URL;
  process.env.AX_BACKEND_URL = `http://127.0.0.1:${port}/api/atris2/turn`;
  try {
    const payload = await ax.runHeadlessTurn('hi', {
      mode: 'rapid',
      cwd: path.join(__dirname, '..'),
      route: 'local',
    });
    assert.equal(payload.ok, true);
    assert.equal(payload.output, 'Hi.');
    assert.equal(response?.writableEnded, false, 'the client must return before the server ends its response');
  } finally {
    if (previousBackendUrl === undefined) delete process.env.AX_BACKEND_URL;
    else process.env.AX_BACKEND_URL = previousBackendUrl;
    clearTimeout(watchdog);
    if (response && !response.writableEnded) response.end();
    await closeServer(server);
  }
});

test('ax exposes Atris Rapid as a cheap pickable tier', () => {
  assert.equal(ax.modelForMode('rapid'), 'atris:rapid');
  assert.equal(ax.tierLabel('rapid'), 'Atris Rapid');
  assert.equal(ax.chatTierCommand('/rapid'), 'rapid');

  const payload = ax.buildPayload('say hello in one line', {
    mode: 'rapid',
    cwd: NON_WORKSPACE_CWD,
  });
  assert.equal(payload.model, 'atris:rapid');
  assert.equal(payload.max_turns, 1);

  const localPayload = ax.buildPayload('say hello in one line', {
    mode: 'rapid',
    route: 'local',
    cwd: '/tmp/project',
  });
  assert.equal(localPayload.model, 'atris:rapid');
  assert.equal(localPayload.max_turns, 6);
  assert.match(ax.formatHeader({ mode: 'rapid', cwd: '/tmp/project', chat: true }), /Atris Rapid chat/);
});

test('ax exposes Atris 2 Max as the highest-reasoning tier', () => {
  assert.equal(ax.modelForMode('max'), 'atris:max');

  const payload = ax.buildPayload('refactor this module and verify the tests', {
    mode: 'max',
    cwd: NON_WORKSPACE_CWD,
  });
  assert.equal(payload.model, 'atris:max');
  assert.equal(payload.workspace_path, undefined);
  assert.equal(payload.max_turns, 1);

  const localPayload = ax.buildPayload('refactor this module and verify the tests', {
    mode: 'max',
    route: 'local',
    cwd: '/tmp/project',
  });
  assert.equal(localPayload.workspace_path, '/tmp/project');
  assert.equal(localPayload.max_turns, 24);

  const cloudWrite = ax.buildPayload('send a slack message to the team', {
    mode: 'max',
    route: 'cloud',
  });
  assert.equal(cloudWrite.max_turns, 1);
  assert.equal(cloudWrite.allow_external_actions, undefined);

  assert.match(ax.formatHeader({ mode: 'max', cwd: '/tmp/project', chat: true }), /Atris 2 Max chat/);

  const profile = ax.buildRunProfile({ mode: 'max', cwd: NON_WORKSPACE_CWD });
  assert.equal(profile.model, 'atris:max');
  assert.equal(profile.route, 'cloud');
  assert.equal(profile.max_turns, 1);
  assert.match(profile.reasoning, /Atris cloud|high reasoning/);
});

test('ax never shows model ids to the user and swaps tiers in chat', () => {
  const modelPattern = /atris:|composer-2-5|gpt-|kimi|fable|fireworks|openrouter/i;
  for (const mode of ['fast', 'pro', 'max', 'rapid', 'code-fast']) {
    assert.doesNotMatch(ax.formatHeader({ mode, cwd: '/tmp/project', chat: true }), modelPattern);
  }
  assert.match(ax.formatHeader({ mode: 'pro', cwd: '/tmp/project', chat: true }), /shift-tab bypass/);
  assert.match(ax.formatHeader({ mode: 'pro', cwd: '/tmp/project', chat: true }), /\/auto \/log \/today \/now \/who/);
  assert.match(ax.formatHeader({ mode: 'pro', cwd: '/tmp/project', chat: true }), /\/model to switch models/);

  const profileText = ax.formatRunProfile(ax.buildRunProfile({ mode: 'max', cwd: '/tmp/project' }), { color: false });
  assert.doesNotMatch(profileText, modelPattern);

  assert.equal(
    ax.formatSystemInit({ tool_runtime: { mode: 'workspace_tools', tool_model: 'gpt-5.5', reasoning_effort: 'high' } }),
    'workspace tools  thinking high'
  );

  assert.equal(ax.tierLabel('max'), 'Atris 2 Max');
  assert.equal(ax.chatTierCommand('/max'), 'max');
  assert.equal(ax.chatTierCommand(' /FAST '), 'fast');
  assert.equal(ax.chatTierCommand('/pro'), 'pro');
  assert.equal(ax.chatTierCommand('build /max speed'), null);
  assert.equal(ax.chatTierCommand('max'), null);

  assert.equal(ax.formatPrompt('max'), 'max › ');
  assert.equal(ax.formatPrompt(), '› ');
});

test('ax doctor formats runtime readiness without model ids or secrets', async () => {
  const modelPattern = /atris:|composer-2-5|gpt-|kimi|fable|fireworks|openrouter|secret|token/i;
  const ready = await ax.buildRuntimeHealth({
    healthRes: {
      ok: true,
      status: 200,
      data: {
        ready: true,
        models: [{
          id: 'atris:fast',
          route: 'fireworks',
          chat_model: 'fireworks:glm-5.2',
          tool_model: 'fireworks:glm-5.2',
          ready: true,
        }],
      },
    },
  });
  const readyText = ax.formatRuntimeHealth(ready, { color: false });

  assert.equal(ready.backend.ready, true);
  assert.equal(ready.fast.ready, true);
  assert.match(readyText, /backend\s+ready/);
  assert.match(readyText, /fast\s+ready/);
  assert.match(readyText, /approvals\s+ready/);
  assert.doesNotMatch(readyText, modelPattern);

  const offline = await ax.buildRuntimeHealth({
    healthRes: { ok: false, status: 0, data: null, error: 'ECONNREFUSED secret-token' },
  });
  const offlineText = ax.formatRuntimeHealth(offline, { color: false });

  assert.equal(offline.backend.reachable, false);
  assert.match(offlineText, /backend\s+offline/);
  assert.match(offlineText, /Atris cloud unavailable/);
  assert.doesNotMatch(offlineText, /start local backend|uvicorn/);
  assert.doesNotMatch(offlineText, modelPattern);

  const localOffline = await ax.buildRuntimeHealth({
    route: 'local',
    healthRes: { ok: false, status: 0, data: null, error: 'ECONNREFUSED secret-token' },
  });
  const localOfflineText = ax.formatRuntimeHealth(localOffline, { color: false });
  assert.match(localOfflineText, /start local backend/);
  assert.doesNotMatch(localOfflineText, modelPattern);
});

test('ax chat defaults cloud and does not show local backend instructions when offline', async () => {
  const previousAuto = process.env.AX_AUTO_LOG;
  process.env.AX_AUTO_LOG = '0';
  const chunks = [];
  const output = {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };
  let healthCalls = 0;
  try {
    await ax.chat({
      mode: 'fast',
      cwd: NON_WORKSPACE_CWD,
      input: Readable.from(['hi\n', 'exit\n']),
      output,
      runtimeHealth: async () => {
        healthCalls += 1;
        return {
          schema: 'ax.runtime_health.v1',
          backend: { ready: false, reachable: false, status: 0, error: 'ECONNREFUSED secret-token' },
          fast: { ready: false, route_ready: false },
          permissions: { ready: false },
        };
      },
    });
  } finally {
    if (previousAuto === undefined) delete process.env.AX_AUTO_LOG;
    else process.env.AX_AUTO_LOG = previousAuto;
  }

  const text = chunks.join('');
  assert.equal(healthCalls, 1);
  assert.match(text, /backend\s+offline/);
  assert.match(text, /Atris cloud unavailable/);
  assert.doesNotMatch(text, /Start backend:|uvicorn main:app/);
  assert.doesNotMatch(text, /secret-token/);
});

test('ax chat inside a workspace downgrades to cloud when local backend is not listening', async () => {
  const previousAuto = process.env.AX_AUTO_LOG;
  process.env.AX_AUTO_LOG = '0';
  const chunks = [];
  const output = {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };
  const preflightRoutes = [];
  try {
    await ax.chat({
      mode: 'fast',
      cwd: path.join(__dirname, '..'),
      input: Readable.from(['what files are here?\n', 'exit\n']),
      output,
      localBackendProbe: async () => false,
      runtimeHealth: async ({ route }) => {
        preflightRoutes.push(route);
        return {
          schema: 'ax.runtime_health.v1',
          route,
          backend: { ready: false, reachable: false, status: 0, error: 'ECONNREFUSED secret-token' },
          fast: { ready: false, route_ready: false },
          permissions: { ready: false },
        };
      },
    });
  } finally {
    if (previousAuto === undefined) delete process.env.AX_AUTO_LOG;
    else process.env.AX_AUTO_LOG = previousAuto;
  }

  const text = chunks.join('');
  // The auto-routed local turn must preflight cloud, never surface the
  // localhost lane to the user.
  assert.deepEqual(preflightRoutes, ['cloud']);
  assert.doesNotMatch(text, /Start backend:|uvicorn main:app|start local backend/);
  assert.doesNotMatch(text, /secret-token/);
});

test('ax chat shows local backend instructions only for explicit local route', async () => {
  const previousAuto = process.env.AX_AUTO_LOG;
  process.env.AX_AUTO_LOG = '0';
  const chunks = [];
  const output = {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };
  try {
    await ax.chat({
      mode: 'fast',
      route: 'local',
      cwd: os.tmpdir(),
      input: Readable.from(['hi\n', 'exit\n']),
      output,
      runtimeHealth: async () => ({
        schema: 'ax.runtime_health.v1',
        route: 'local',
        backend: { ready: false, reachable: false, status: 0, error: 'ECONNREFUSED secret-token' },
        fast: { ready: false, route_ready: false },
        permissions: { ready: false },
      }),
    });
  } finally {
    if (previousAuto === undefined) delete process.env.AX_AUTO_LOG;
    else process.env.AX_AUTO_LOG = previousAuto;
  }

  const text = chunks.join('');
  assert.match(text, /backend\s+offline/);
  assert.match(text, /Start backend:/);
  assert.match(text, /uvicorn main:app/);
  assert.doesNotMatch(text, /secret-token/);
});

test('ax self-test verifies harness invariants without backend calls', async () => {
  const chunks = [];
  const output = {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };
  const results = await ax.runSelfTest({ output });
  const text = chunks.join('');

  assert.equal(results.length, 11);
  assert.equal(results.every(result => result.ok), true);
  assert.match(text, /AX self-test/);
  assert.match(text, /doctor redaction .*ok/);
  assert.match(text, /chat cloud offline preflight .*ok/);
  assert.match(text, /approval id .*ok/);
  assert.match(text, /calendar approval rail .*ok/);
  assert.match(text, /calendar approval execution .*ok/);
  assert.match(text, /calendar chat approval loop .*ok/);
  assert.match(text, /calendar blocked approval retry .*ok/);
  assert.match(text, /calendar chat denial loop .*ok/);
  assert.match(text, /approval queue privacy .*ok/);
  assert.match(text, /approval output privacy .*ok/);
  assert.match(text, /run log privacy .*ok/);
  assert.match(text, /Self-test passed: 11\/11/);
  assert.match(ax.formatUsage(), /--self-test/);
});

test('ax usage documents both --chat and chat subcommand', () => {
  const usage = ax.formatUsage();
  assert.match(usage, /--chat/);
  assert.match(usage, /chat \[<message>\]/);
  assert.match(usage, /ax chat/);
});

test('ax chat renders claude-style blocks and filters one shared slash command table', () => {
  const writes = [];
  const out = { isTTY: false, write: (chunk) => writes.push(chunk) };
  const state = {
    events: [], errors: [], output: '', pendingText: '', wroteText: false,
    wroteActivity: false, lastChar: '\n', progress: null, inAuxBlock: false,
    needsBullet: true, lastAux: '',
  };

  ax.handleEvent({ type: 'system_init', tool_runtime: { mode: 'local_workspace', tool_model: 'openai:gpt-5.5' } }, state, out);
  ax.handleEvent({ type: 'text_delta', content: 'Draft answer that gets superseded.' }, state, out);
  ax.handleEvent({ type: 'status', message: 'retrying_with_required_file_reads' }, state, out);
  ax.handleEvent({ type: 'assistant_blocks', blocks: [{ type: 'tool_use', tool: 'Read', input: { file_path: 'src/config.js' } }] }, state, out);
  ax.handleEvent({ type: 'tool_results', results: [{ content: '{"status":"ok","path":"atris/AGENTS.md","content":"line1\\nline2\\nline3"}' }] }, state, out);
  ax.handleEvent({ type: 'assistant_blocks', blocks: [{ type: 'tool_use', tool: 'Task', input: { type: 'status' } }] }, state, out);

  assert.equal(
    writes.join(''),
    '● Read(src/  config.js)\n  ⎿  3 lines  atris/  AGENTS.md\n\n● Task(status)\n'
  );
  assert.equal(state.output, '');

  assert.equal(
    ax.summarizeToolResult({ content: '{"status": "ok", "path": "atris/AGENTS.md", "content": "# AGE' }),
    'ok  atris/  AGENTS.md'
  );
  assert.equal(ax.summarizeToolResult({ content: 'first line\nsecond\nthird' }), 'first line  … +2 lines');

  const menu = ax.chatMenu({ color: false });
  assert.match(menu, /\/fast/);
  assert.match(menu, /\/pro/);
  assert.match(menu, /\/max/);
  assert.match(menu, /\/rapid/);
  assert.match(menu, /\/log/);
  assert.match(menu, /\/today/);
  assert.match(menu, /\/now/);
  assert.match(menu, /\/who/);
  assert.match(menu, /\/auto/);
  assert.match(menu, /\/bypass/);
  assert.match(menu, /\/help/);
  assert.match(menu, /\/model/);
  assert.match(menu, /\/status/);
  assert.match(menu, /\/new/);
  assert.match(menu, /\/exit/);
  assert.match(menu, /\/quit/);
  assert.doesNotMatch(menu, /atris:|gpt-|kimi|fable|composer/i);

  assert.deepEqual(ax.chatCompleter('/f'), [['/fast'], '/f']);
  assert.deepEqual(ax.chatCompleter('/r'), [['/rapid'], '/r']);
  assert.deepEqual(ax.chatCompleter('/l'), [['/log'], '/l']);
  assert.deepEqual(ax.filterChatCommands('/fa').map(command => command.name), ['/fast']);
  assert.deepEqual(ax.filterChatCommands('/new').map(command => command.name), ['/new']);
  assert.deepEqual(ax.filterChatCommands(' /fa'), []);
  assert.deepEqual(ax.filterChatCommands('/model extra'), []);
  assert.deepEqual(
    ax.chatCompleter('/'),
    [ax.filterChatCommands('/').map(command => command.name), '/']
  );
  assert.deepEqual(ax.chatCompleter('hello'), [[], 'hello']);
});

test('ax chat slash commands log and inspect without a model turn', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-slash-'));
  const now = new Date(2026, 7, 16, 7, 46, 0);
  try {
    assert.equal(ax.parseChatSlash('hello'), null);
    assert.equal(ax.runChatSlash('/who', { mode: 'rapid', color: false }).output, '· Atris Rapid · effort lane default · cheap chat and first-hop tools');
    const list = ax.runChatSlash('/model', { mode: 'pro', color: false }).output;
    assert.match(list, /● {2}2 {2}Atris 2 Pro/);
    assert.match(list, /6 {2}Mercury 3 \(test\)/);
    assert.equal(ax.runChatSlash('/model 7', { mode: 'pro', color: false }).mode, 'model:openrouter:anthropic/claude-opus-5.5');
    assert.equal(ax.runChatSlash('/model gemini', { mode: 'pro', color: false }).mode, 'model:openrouter:google/gemini-3.8-flash');
    assert.equal(ax.runChatSlash('/model gpt', { mode: 'pro', color: false }).type, 'model');
    assert.equal(ax.formatPrompt('model:openrouter:anthropic/claude-opus-5.5', { color: false }), 'claude-opus-5.5 › ');
    assert.deepEqual(ax.runChatSlash('/model mercury', { mode: 'pro', color: false }), { type: 'tier', mode: 'mercury', output: '· mercury 3 (test model)' });
    const picked = ax.runChatSlash('/model openrouter:z-ai/glm-5.3-flash', { mode: 'pro', color: false });
    assert.equal(picked.mode, 'model:openrouter:z-ai/glm-5.3-flash');
    assert.equal(ax.modelForMode(picked.mode), 'openrouter:z-ai/glm-5.3-flash');
    assert.equal(ax.normalizeMode(picked.mode), picked.mode);
    assert.equal(ax.runChatSlash('/status', { color: false }).type, 'status');
    assert.equal(ax.runChatSlash('/new', { color: false }).type, 'clear');
    assert.equal(ax.runChatSlash('/exit', { color: false }).type, 'exit');
    assert.equal(ax.runChatSlash('/quit', { color: false }).type, 'exit');
    assert.equal(ax.runChatSlash('/log', { cwd: dir, color: false }).output, 'Usage: /log <what happened>');
    assert.match(ax.runChatSlash('/nope', { color: false }).output, /unknown command \/nope/);

    const logged = ax.runChatSlash('/log Rapid slash commands work', { cwd: dir, now, color: false });
    assert.equal(logged.output, '· logged to atris/logs/2026/2026-08-16.md');
    const journal = fs.readFileSync(path.join(dir, 'atris/logs/2026/2026-08-16.md'), 'utf8');
    assert.match(journal, /## 07:46 · Chat/);
    assert.match(journal, /- Rapid slash commands work/);

    const today = ax.runChatSlash('/today', { cwd: dir, now, color: false });
    assert.match(today.output, /Rapid slash commands work/);

    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris/now.md'), '# Now\n\nShip Rapid slash commands.\n');
    assert.match(ax.runChatSlash('/now', { cwd: dir, color: false }).output, /Ship Rapid slash commands/);

    const autoOn = ax.runChatSlash('/auto', { color: false });
    assert.equal(autoOn.approveMode, 'auto');
    assert.match(autoOn.output, /bypass permissions on/);
    const autoOff = ax.runChatSlash('/auto', { approveMode: 'auto', color: false });
    assert.equal(autoOff.approveMode, 'stage');
    assert.match(autoOff.output, /bypass permissions off/);
    assert.equal(ax.runChatSlash('/auto on', { color: false }).approveMode, 'auto');
    assert.equal(ax.runChatSlash('/auto off', { approveMode: 'auto', color: false }).approveMode, 'stage');
    assert.equal(ax.runChatSlash('/bypass', { color: false }).approveMode, 'auto');
    assert.equal(ax.runChatSlash('/bypass off', { approveMode: 'auto', color: false }).approveMode, 'stage');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ax idle ctrl-c clears a draft, then requires a quick second press to exit', () => {
  const rl = new EventEmitter();
  rl.line = 'draft';
  rl.cursor = rl.line.length;
  rl.refreshes = 0;
  rl.write = (_data, key) => {
    if (key && (key.name === 'u' || key.name === 'k')) {
      rl.line = '';
      rl.cursor = 0;
    }
  };
  rl._refreshLine = () => { rl.refreshes += 1; };
  const writes = [];
  let interrupted = 0;
  let exited = 0;
  let turnInFlight = false;
  const detach = ax.attachChatCtrlC(rl, {
    output: { write: chunk => writes.push(String(chunk)) },
    isTurnInFlight: () => turnInFlight,
    interruptTurn: () => { interrupted += 1; },
    exit: () => { exited += 1; },
  });

  rl.emit('SIGINT');
  assert.equal(rl.line, '');
  assert.equal(writes.length, 0);
  rl.emit('SIGINT');
  assert.match(writes.join(''), /press ctrl-c again to exit/);
  assert.equal(exited, 0);
  rl.emit('SIGINT');
  assert.equal(exited, 1);

  turnInFlight = true;
  rl.emit('SIGINT');
  assert.equal(interrupted, 1);
  assert.equal(exited, 1);
  detach();
});

test('ax status slash prints doctor rows without calling the model', async () => {
  const previousAuto = process.env.AX_AUTO_LOG;
  process.env.AX_AUTO_LOG = '0';
  const writes = [];
  let turns = 0;
  try {
    await ax.chat({
      mode: 'fast',
      cwd: NON_WORKSPACE_CWD,
      input: Readable.from(['/status\n', '/exit\n']),
      output: { isTTY: false, write: chunk => writes.push(String(chunk)) },
      runtimeHealth: async () => ({
        route: 'cloud',
        backend: { ready: true, reachable: true, auth_required: false },
        fast: { ready: true },
        rapid: { ready: true },
        permissions: { ready: true },
      }),
      turnFunction: async () => { turns += 1; return { output: '', durationMs: 1 }; },
    });
  } finally {
    if (previousAuto === undefined) delete process.env.AX_AUTO_LOG;
    else process.env.AX_AUTO_LOG = previousAuto;
  }

  assert.equal(turns, 0);
  assert.match(writes.join(''), /backend\s+ready/);
  assert.match(writes.join(''), /approvals\s+ready/);
});

test('ax streaming requests honor an abort signal', async () => {
  const server = http.createServer((req, res) => res.end());
  const port = await listenLocal(server);
  const previousBackendUrl = process.env.AX_BACKEND_URL;
  process.env.AX_BACKEND_URL = `http://127.0.0.1:${port}/api/atris2/turn`;
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      ax.postTurn('hello', {
        route: 'cloud',
        connectionContext: {},
        signal: controller.signal,
        output: { isTTY: false, write() {} },
        showProgress: false,
      }),
      error => error && error.name === 'AbortError'
    );
  } finally {
    if (previousBackendUrl === undefined) delete process.env.AX_BACKEND_URL;
    else process.env.AX_BACKEND_URL = previousBackendUrl;
    await closeServer(server);
  }
});

test('AX_TIMING prints event timing to stderr without changing chat output', () => {
  const previousTiming = process.env.AX_TIMING;
  const previousWrite = process.stderr.write;
  const timingLines = [];
  process.env.AX_TIMING = '1';
  process.stderr.write = (chunk) => {
    timingLines.push(String(chunk));
    return true;
  };
  try {
    const writes = [];
    const out = { isTTY: false, write: (chunk) => writes.push(chunk) };
    const state = {
      events: [], errors: [], output: '', pendingText: '', wroteText: false,
      wroteActivity: false, lastChar: '\n', progress: null, inAuxBlock: false,
      needsBullet: true, lastAux: '',
    };

    ax.handleEvent({ type: 'assistant_blocks', blocks: [{ type: 'tool_use', tool: 'Read' }] }, state, out);
    ax.handleEvent({ type: 'tool_results', results: [{ content: 'ok' }] }, state, out);

    assert.match(timingLines.join(''), /\[ax-timing\].*assistant_blocks tool:Read/);
    assert.match(timingLines.join(''), /\[ax-timing\].*tool_results results:1/);
    assert.equal(state.events.length, 2);
    assert.equal(writes.join(''), '● Read()\n  ⎿  ok\n');
  } finally {
    if (previousTiming === undefined) delete process.env.AX_TIMING;
    else process.env.AX_TIMING = previousTiming;
    process.stderr.write = previousWrite;
  }
});

test('ax shows credits, tier colors, spinner verbs, and clickable paths', () => {
  assert.equal(ax.formatDoneLine(7000, 3), '— Worked for 7s · 3 credits —');
  assert.equal(ax.formatDoneLine(7000, 1), '— Worked for 7s · 1 credit —');
  assert.equal(ax.formatDoneLine(131000), '— Worked for 2m 11s —');
  assert.equal(
    ax.creditsFromState({ events: [{ type: 'receipt', receipt: { billing: { billed: true, credits_charged: 5 } } }] }),
    5
  );
  assert.equal(
    ax.creditsFromState({ events: [{ type: 'receipt', receipt: { billing: { billed: false, credits_charged: 5 } } }] }),
    null
  );
  assert.equal(ax.creditsFromState({ events: [] }), null);

  assert.equal(ax.formatWorkingLine(2100), '• Working (2s • ctrl-c to interrupt)');
  assert.equal(ax.formatWorkingLine(2100, 'Reading', '⠙'), '⠙ Reading… (2s · ctrl-c to interrupt)');

  const colored = { color: true, isTTY: true };
  const previousNoColor = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  try {
    assert.match(ax.formatPrompt('max', colored), /\x1b\[35m/);
    assert.match(ax.formatPrompt('fast', colored), /\x1b\[32m/);
    assert.match(ax.formatPrompt('pro', colored), /\x1b\[36m/);
    assert.match(ax.formatHeader({ mode: 'max', cwd: '/tmp', chat: true }, colored), /\x1b\[35m/);

    assert.match(ax.formatPathSubject('src/config.js', colored), /\x1b\]8;;file:\/\//);
    assert.doesNotMatch(ax.formatPathSubject('src/config.js'), /\x1b\]8/);
    assert.doesNotMatch(ax.formatPathSubject('cloud scratch', colored), /\x1b\]8/);
  } finally {
    if (previousNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousNoColor;
  }
});

test('ax routes connector reads to authenticated cloud context', () => {
  // Workspace standard v2: connector reads route cloud outside a workspace;
  // GitHub-connector phrasing keeps the cloud lane even inside one.
  assert.equal(ax.resolveRoute('what is on my calendar today?', { cwd: NON_WORKSPACE_CWD }), 'cloud');
  assert.equal(ax.resolveRoute('which integrations are connected?', { cwd: NON_WORKSPACE_CWD }), 'cloud');
  assert.equal(ax.resolveRoute('what github repos do I have?', { cwd: path.join(__dirname, '..') }), 'cloud');
  assert.equal(ax.resolveRoute('create a github issue for this bug', { cwd: path.join(__dirname, '..') }), 'cloud');

  const payload = ax.buildPayload('what is on my calendar today?', {
    mode: 'fast',
    cwd: NON_WORKSPACE_CWD,
    connectionContext: {
      schema: 'atris.connection_capabilities.v1',
      connections: [],
    },
  });

  assert.equal(payload.model, 'atris:fast');
  assert.equal(payload.workspace_path, undefined);
  assert.equal(payload.max_turns, 1);
  assert.equal(payload.connection_context.schema, 'atris.connection_capabilities.v1');
});

test('ax marks connector writes as isolated preview turns', () => {
  const payload = ax.buildPayload('send gmail to ada@example.com about receipts', {
    mode: 'fast',
    route: 'cloud',
    conversationId: 'ax-thread-1',
    turnId: 'turn-123',
    connectionContext: {
      schema: 'atris.connection_capabilities.v1',
      connections: [{
        id: 'gmail',
        connected: true,
        authority: { list_messages: 'read_only', send_message: 'approval_required' },
      }],
    },
  });

  assert.equal(payload.max_turns, 1);
  assert.equal(payload.turn_id, 'turn-123');
  assert.equal(payload.conversation_id, 'ax-thread-1');
  assert.equal(payload.external_action_policy, 'preview_then_explicit_approval');
  assert.deepEqual(payload.connector_turn, {
    schema: 'ax.connector_turn.v1',
    scope: 'current_turn_only',
    policy: 'preview_then_explicit_approval',
    writes_require_approval: true,
    turn_id: 'turn-123',
    conversation_id: 'ax-thread-1',
  });
  assert.equal(payload.allow_external_actions, undefined);
});

test('ax sends chat history as structured previous messages, not a prompt wrapper', () => {
  const history = [
    { role: 'user', content: 'hi' },
    {
      role: 'assistant',
      content: "I'll add it today at 2:00 PM.\nWhat should I call it?",
      task_preview: {
        task: 'calendar.create_event',
        status: 'needs_input',
        missing: ['title'],
      },
    },
  ];
  const payload = ax.buildPayload('can you add a calendar event at 2PM today please for buunch', {
    mode: 'fast',
    cwd: NON_WORKSPACE_CWD,
    history,
    conversationId: 'ax-thread-1',
    connectionContext: {
      schema: 'atris.connection_capabilities.v1',
      connections: [],
    },
  });

  assert.equal(payload.message, 'can you add a calendar event at 2PM today please for buunch');
  assert.deepEqual(payload.previous_messages, history);
  assert.equal(payload.previous_messages[1].task_preview.task, 'calendar.create_event');
  assert.equal(payload.conversation_id, 'ax-thread-1');
  assert.equal(payload.workspace_path, undefined);
  assert.equal(payload.allow_external_actions, undefined);
  assert.equal(payload.cleanup_external_actions, undefined);
  assert.equal(payload.max_turns, 1);
  assert.doesNotMatch(payload.message, /Current user message|Recent conversation|Continue this terminal/);
});

test('ax routes GitHub repo mutations to cloud outside a workspace, local tools take them inside', () => {
  assert.equal(ax.resolveRoute('push something to github', { cwd: NON_WORKSPACE_CWD }), 'cloud');
  assert.equal(ax.resolveRoute('commit a tiny proof change and push to github', { cwd: NON_WORKSPACE_CWD }), 'cloud');
  assert.equal(ax.resolveRoute('open a pull request for this branch on github', { cwd: NON_WORKSPACE_CWD }), 'cloud');

  // Inside a workspace every git mutation verb claims local tools: cloud chat
  // can only read the GitHub connector, so routing a push there dead-ends in
  // a write-blocked upsell (live miss 2026-07-02). Pure connector reads and
  // API-side writes (issues) stay cloud.
  const repoCwd = path.join(__dirname, '..');
  assert.equal(ax.resolveRoute('push something to github', { cwd: repoCwd }), 'local');
  assert.equal(ax.resolveRoute('want to do a quick github push just for testing?', { cwd: repoCwd }), 'local');
  assert.equal(ax.resolveRoute('pull the latest from github', { cwd: repoCwd }), 'local');
  assert.equal(ax.resolveRoute('commit a tiny proof change and push to github', { cwd: repoCwd }), 'local');
  assert.equal(ax.resolveRoute('what github repos do I have?', { cwd: repoCwd }), 'cloud');
  assert.equal(ax.resolveRoute('create a github issue for this bug', { cwd: repoCwd }), 'cloud');

  assert.equal(ax.resolveRoute('push something to github', { route: 'local' }), 'local');
});

test('ax carries local connector lookup id only on cloud payloads', () => {
  const localPayload = ax.buildPayload('what files are here?', {
    route: 'local',
    cwd: '/tmp/project',
    connectionUserId: '00000000-0000-4000-8000-000000000001',
  });
  assert.equal(localPayload.connection_user_id, undefined);

  const cloudPayload = ax.buildPayload('what is on my calendar today?', {
    route: 'cloud',
    connectionUserId: '00000000-0000-4000-8000-000000000001',
  });
  assert.equal(cloudPayload.connection_user_id, '00000000-0000-4000-8000-000000000001');
});

test('ax falls back to local integration status cache when backend status is unavailable', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-integrations-cache-'));
  fs.mkdirSync(path.join(homeDir, '.obelisk'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.obelisk', 'integrations-status.json'),
    JSON.stringify({ status: { gmail: true, slack: { connected: true }, notion: false } }),
  );

  try {
    const cached = ax.cachedIntegrationStatus({ homeDir });
    assert.equal(cached.gmail, true);
    assert.equal(cached.slack.connected, true);

    const context = await ax.buildConnectionContext({
      token: '',
      localWorkspace: false,
      integrationStatusHomeDir: homeDir,
      statusRes: { ok: false, data: null },
      contractRes: {
        ok: true,
        data: {
          schema: 'atris.connection_capabilities.v1',
          connectors: [
            { id: 'gmail', authority: { list_messages: 'read_only', send_message: 'approval_required' } },
            { id: 'slack', authority: { list_channels: 'read_only', list_messages: 'read_only' } },
          ],
        },
      },
    });

    const byId = new Map(context.connections.map(connection => [connection.id, connection]));
    assert.equal(context.connection_status_source, 'local_cache');
    assert.equal(byId.get('gmail').connected, true);
    assert.equal(byId.get('slack').connected, true);
    assert.equal(byId.get('notion').connected, false);
    assert.deepEqual(byId.get('gmail').authority, { list_messages: 'read_only', send_message: 'approval_required' });
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('ax can force local or cloud routing', () => {
  assert.equal(ax.resolveRoute('what files are here?', { route: 'cloud' }), 'cloud');
  assert.equal(ax.resolveRoute('what is on my calendar?', { route: 'local' }), 'local');
  assert.equal(ax.buildPayload('what is on my calendar?', { route: 'local', cwd: '/tmp/project' }).workspace_path, '/tmp/project');
  assert.equal(ax.buildPayload('what files are here?', { route: 'cloud', cwd: '/tmp/project' }).workspace_path, undefined);
});

test('ax sends a no-op verify_command unless --verify opts in', () => {
  const defaultPayload = ax.buildPayload('what files are here?', {
    mode: 'fast',
    cwd: '/tmp/project',
  });
  assert.equal(defaultPayload.verify_command, 'true');

  const blankPayload = ax.buildPayload('what files are here?', {
    mode: 'fast',
    cwd: '/tmp/project',
    verify: '   ',
  });
  assert.equal(blankPayload.verify_command, 'true');

  const localPayload = ax.buildPayload('fix the failing suite', {
    mode: 'max',
    route: 'local',
    cwd: '/tmp/project',
    verify: 'npm test',
  });
  assert.equal(localPayload.verify_command, 'npm test');
  assert.equal(localPayload.workspace_path, '/tmp/project');

  const businessPayload = ax.buildPayload('fix the failing suite', {
    mode: 'pro',
    business: { slug: 'acme' },
    verify: 'pytest -q',
  });
  assert.equal(businessPayload.verify_command, 'pytest -q');
  assert.equal(businessPayload.workspace_path, '/workspace/acme');

  assert.match(ax.formatUsage(), /--verify <cmd>/);
});

test('ax --alpha stays on this checkout like a coding CLI', () => {
  assert.equal(ax.resolveRoute('hi', { cwd: NON_WORKSPACE_CWD, mode: 'alpha' }), 'local');
  assert.equal(ax.resolveRoute('hi', { cwd: NON_WORKSPACE_CWD, mode: 'alpha', forceCloud: true }), 'cloud');
  assert.equal(ax.resolveRoute('hi', { cwd: NON_WORKSPACE_CWD, mode: 'alpha', route: 'cloud' }), 'cloud');
  assert.equal(ax.pinLocalCheckout({ mode: 'alpha' }), true);
  assert.equal(ax.pinLocalCheckout({ mode: 'alpha', forceCloud: true }), false);

  const payload = ax.buildPayload('fix the failing test', {
    mode: 'alpha',
    cwd: NON_WORKSPACE_CWD,
  });
  assert.equal(payload.model, 'atris:alpha');
  assert.equal(payload.max_turns, 24);
  assert.equal(payload.workspace_path, NON_WORKSPACE_CWD);
});

test('ax exposes Atris Code Fast as an explicit public lane', () => {
  const previousBackend = process.env.AX_CODE_FAST_BACKEND_URL;
  const previousApiBase = process.env.AX_CODE_FAST_API_BASE;
  delete process.env.AX_CODE_FAST_BACKEND_URL;
  delete process.env.AX_CODE_FAST_API_BASE;

  try {
    assert.equal(ax.modelForMode('code-fast'), 'composer-2-5-fast');
    assert.equal(ax.codeFastUrl(), 'https://api.atris.ai/api/cursor/turn');
    assert.deepEqual(ax.buildCodeFastPayload('say ok', { cwd: '/tmp/project' }), {
      message: 'say ok',
      model: 'composer-2-5-fast',
      timeout_seconds: 180,
    });

    process.env.AX_CODE_FAST_BACKEND_URL = 'http://127.0.0.1:8000';
    assert.equal(ax.codeFastUrl(), 'http://127.0.0.1:8000/api/cursor/turn');
    assert.equal(
      ax.buildCodeFastPayload('say ok', { route: 'local', cwd: '/tmp/project' }).workspace_path,
      '/tmp/project'
    );
    assert.match(ax.formatHeader({ mode: 'code-fast', cwd: '/tmp/project' }), /Atris Code Fast/);
    assert.doesNotMatch(ax.formatHeader({ mode: 'code-fast', cwd: '/tmp/project' }), /composer-2-5-fast/);
    assert.equal(ax.buildRunProfile({ mode: 'code-fast', cwd: '/tmp/project' }).model, 'composer-2-5-fast');
    assert.equal(
      ax.codeFastWorkspaceNotice({ billing: { workspace_mode: 'cloud_scratch' } }),
      'cloud scratch files are temporary and are not saved to your Mac'
    );
    assert.equal(ax.codeFastWorkspaceNotice({ workspace: { mode: 'local_workspace', persistence: 'local' } }), null);
  } finally {
    if (previousBackend === undefined) delete process.env.AX_CODE_FAST_BACKEND_URL;
    else process.env.AX_CODE_FAST_BACKEND_URL = previousBackend;
    if (previousApiBase === undefined) delete process.env.AX_CODE_FAST_API_BASE;
    else process.env.AX_CODE_FAST_API_BASE = previousApiBase;
  }
});

test('ax backend URL is configurable', () => {
  const previous = process.env.AX_BACKEND_URL;
  process.env.AX_BACKEND_URL = 'http://127.0.0.1:9001';
  try {
    assert.equal(ax.backendUrl(), 'http://127.0.0.1:9001/api/atris2/turn');
  } finally {
    if (previous === undefined) delete process.env.AX_BACKEND_URL;
    else process.env.AX_BACKEND_URL = previous;
  }
});

test('ax formats paths with filename emphasis spacing', () => {
  const formatted = ax.formatPathSubject(path.join('/tmp', 'project', 'src', 'App.tsx'), { color: false });
  assert.equal(formatted, '/tmp/project/src/  App.tsx');
});

test('ax renders basic markdown for terminal output', () => {
  assert.equal(ax.renderTerminalMarkdown('## Heading\nUse **bold** and `code`.', { color: false }), 'Heading\nUse bold and code.');
  const previousNoColor = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  try {
    const rendered = ax.renderTerminalMarkdown('Use **bold** and `code`.', { color: true, isTTY: true });
    assert.match(rendered, /\x1b\[1mbold\x1b\[0m/);
    assert.match(rendered, /\x1b\[36mcode\x1b\[0m/);
  } finally {
    if (previousNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousNoColor;
  }
});

test('ax streaming markdown handles split bold delimiters', () => {
  // Hybrid: prose streams character-live; delimiters split across deltas
  // hold only the marker, never the prose before it.
  const state = {};
  const options = { color: false, isTTY: true };
  assert.equal(ax.renderStreamingMarkdown(state, 'This is *', options), 'This is ');
  assert.equal(ax.renderStreamingMarkdown(state, '*bold', options), '');
  assert.equal(ax.renderStreamingMarkdown(state, '** now\n', options), 'bold now\n');
});

// What a terminal shows for a reply that arrives as these pieces and then ends.
function shownReply(...pieces) {
  let shown = '';
  const output = { isTTY: true, columns: 80, write: (text) => { shown += text; } };
  const state = { events: [], errors: [], output: '', pendingText: '', needsBullet: true };
  for (const content of pieces) ax.handleEvent({ type: 'text_delta', content }, state, output);
  ax.handleEvent({ type: 'status', message: 'end' }, state, output);
  return shown.replace(/\x1b\[[0-9;]*m/g, '').replace(/\n· end\n$/, '');
}

test('ax shows the last line of a reply that ends in a bullet or a table', () => {
  assert.equal(shownReply('Do this:\n- one\n- two'), '● Do this:\n• one\n• two');
  assert.match(shownReply('| a | b |\n|---|---|\n| 1 | 2 |'), /^● +a │ b\n +1 │ 2/);
  assert.equal(shownReply('| ✅ `a \\| b` | 1 |\n| 日本 | 2 |'), '●   ✅ a | b │ 1\n  日本     │ 2\n');
  assert.equal(shownReply('Use 2 ** 3'), '● Use 2 ** 3');
  assert.equal(shownReply('a **b', '*', '*', ' c'), '● a b c');
});

test('ax streaming markdown renders headers, tables, fences, and bullets', () => {
  const state = {};
  const options = { color: false, isTTY: true };
  let out = '';
  out += ax.renderStreamingMarkdown(state, '## Plan\n- do **one** thing\n', options);
  out += ax.renderStreamingMarkdown(state, '| name | value |\n|---|---|\n| speed | 2s |\nafter\n', options);
  out += ax.renderStreamingMarkdown(state, '```js\nconst x = 1;\n```\n', options);

  assert.match(out, /^Plan\n/);
  assert.match(out, /• do one thing/);
  assert.match(out, /name +│ value/);
  assert.match(out, /speed +│ 2s/);
  assert.doesNotMatch(out, /\|---\|/);
  assert.match(out, /  const x = 1;/);
  assert.doesNotMatch(out, /```/);
  assert.equal(shownReply('1. Run:\n   ```js\n   a**2 * b**2 + `c`\n   ```\n   - next\n'), '● 1. Run:\njs\n     a**2 * b**2 + `c`\n   • next\n');
});

test('ax renders connector result when no text delta was emitted', () => {
  const chunks = [];
  const output = {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };
  const state = {
    events: [],
    errors: [],
    output: '',
    pendingText: '',
    wroteText: false,
    wroteActivity: false,
    lastChar: '\n',
    progress: null,
    inAuxBlock: false,
    markdownMode: 'normal',
    markdownBuffer: '',
    markdownCarry: '',
  };

  ax.handleEvent({ type: 'result', result: 'No Slack user matched jared.' }, state, output);

  assert.equal(state.output, 'No Slack user matched jared.');
  assert.equal(state.pendingText, 'No Slack user matched jared.');
});

test('ax renders approval preview rows from Atris2 receipts', () => {
  const chunks = [];
  const output = {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };
  const state = {
    events: [],
    errors: [],
    output: '',
    pendingText: '',
    wroteText: false,
    wroteActivity: false,
    lastChar: '\n',
    progress: null,
    inAuxBlock: false,
    needsBullet: true,
    markdownMode: 'normal',
    markdownBuffer: '',
    markdownCarry: '',
  };

  ax.handleEvent({
    type: 'text_delta',
    content: 'Accepted: markoo today at 2:00 PM.\nCalendar approval still needed before I create it.',
  }, state, output);
  ax.handleEvent({
    type: 'receipt',
    receipt: {
      task_preview: {
        task: 'calendar.create_event',
        owner_member: 'harness-engineer',
        status: 'approval_required',
        missing: [],
        slots: {
          title: 'markoo',
          start: '2026-06-28T14:00:00-07:00',
        },
      },
      task_accept_receipt: {
        task: 'calendar.create_event',
        title: 'markoo',
        start: '2026-06-28T14:00:00-07:00',
      },
      tool_events: [{
        tool: 'google_calendar',
        approval_request: {
          connector: 'google_calendar',
          action: 'create_event',
          executor_action_type: 'google_calendar_create_event',
          status: 'approval_required',
          payload: { summary: 'markoo' },
        },
      }],
    },
  }, state, output);

  const rendered = chunks.join('');
  assert.match(rendered, /^Accepted: markoo today at 2:00 PM\./);
  assert.match(rendered, /owner\s+harness-engineer/);
  assert.match(rendered, /plan\s+create calendar event "markoo" Jun 28, 2026 at 2:00 PM/);
  assert.match(rendered, /check\s+approval required/);
  assert.match(rendered, /wait\s+Approval needed before creation: calendar event "markoo" Jun 28, 2026 at 2:00 PM/);
  assert.equal(state.output, 'Accepted: markoo today at 2:00 PM.\nCalendar approval still needed before I create it.');
});

test('ax renders Gmail approval previews without leaking the body', () => {
  const receipt = {
    task_preview: {
      task: 'gmail.send_message',
      owner_member: 'comms',
      status: 'approval_required',
      missing: [],
      slots: {
        to: 'ada@example.com',
        subject: 'Receipt review',
      },
    },
    tool_events: [{
      tool: 'gmail',
      approval_request: {
        connector: 'gmail',
        action: 'send_message',
        executor_action_type: 'gmail_send',
        status: 'approval_required',
        payload: {
          to: ['ada@example.com'],
          subject: 'Receipt review',
          body: 'secret receipt body',
        },
      },
    }],
  };

  const rendered = [
    ...ax.formatTaskPreviewRows(receipt, { color: false }),
    ax.formatApprovalReceipt(receipt),
  ].join('\n');

  assert.match(rendered, /owner\s+comms/);
  assert.match(rendered, /plan\s+send Gmail to ada@example.com subject "Receipt review"/);
  assert.match(rendered, /Approval needed before sending Gmail: to ada@example.com subject "Receipt review" \(body hidden until approved\)/);
  assert.doesNotMatch(rendered, /secret receipt body/);
});

test('ax does not execute approval previews before explicit acceptance', async () => {
  const output = { isTTY: false, write() { return true; } };
  const state = {
    events: [{
      type: 'receipt',
      receipt: {
        task_preview: { task: 'calendar.create_event', status: 'approval_required' },
        tool_events: [{
          approval_request: {
            connector: 'google_calendar',
            executor_action_type: 'google_calendar_create_event',
            status: 'approval_required',
            payload: { summary: 'markoo' },
          },
        }],
      },
    }],
    errors: [],
    output: '',
    pendingText: '',
    wroteText: false,
    wroteActivity: false,
    lastChar: '\n',
    progress: null,
    inAuxBlock: false,
    needsBullet: true,
  };
  let called = false;

  const result = await ax.executeApprovalFromState(state, {
    output,
    postApproval: async () => {
      called = true;
      return { ok: true, status: 200, data: {} };
    },
  });

  assert.equal(result, null);
  assert.equal(called, false);
});

test('ax executes accepted approval receipts through Atris2 approval endpoint', async () => {
  const chunks = [];
  const output = {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };
  const receipt = {
    task_accept_receipt: {
      accepted: true,
      task: 'calendar.create_event',
      execution_status: 'pending_approval_execution',
      execution_endpoint: '/api/atris2/approvals/execute',
    },
    tool_events: [{
      tool: 'google_calendar',
      approval_request: {
        connector: 'google_calendar',
        action: 'create_event',
        executor_action_type: 'google_calendar_create_event',
        status: 'approval_required',
        payload: {
          summary: 'markoo',
          start: { dateTime: '2026-06-28T14:00:00-07:00' },
          end: { dateTime: '2026-06-28T15:00:00-07:00' },
        },
      },
    }],
  };
  const request = ax.approvalExecutionRequestFromReceipt(receipt);
  assert.match(request.approval_request_id, /^apreq_ax_[a-f0-9]{20}$/);

  const state = {
    events: [{ type: 'receipt', receipt }],
    errors: [],
    output: 'Accepted: markoo today at 2:00 PM.',
    pendingText: '',
    wroteText: true,
    wroteActivity: true,
    lastChar: '\n',
    progress: null,
    inAuxBlock: false,
    needsBullet: true,
  };
  let captured = null;

  const execution = await ax.executeApprovalFromState(state, {
    model: 'atris:fast',
    output,
    postApproval: async (approvalRequest, options) => {
      captured = { approvalRequest, options };
      return {
        ok: true,
        status: 200,
        data: {
          status: 'executed',
          action_type: 'google_calendar_create_event',
          execution: {
            action_type: 'google_calendar_create_event',
            executed: true,
            status: 'executed',
          },
        },
      };
    },
  });

  assert.equal(captured.options.model, 'atris:fast');
  assert.equal(captured.approvalRequest.approval_request_id, request.approval_request_id);
  assert.equal(captured.approvalRequest.payload.summary, 'markoo');
  assert.equal(execution.message, 'Created calendar event.');
  const rendered = chunks.join('');
  assert.match(rendered, /wait\s+Sending approved action to Atris cloud/);
  assert.match(rendered, /done\s+Created calendar event\./);
});

test('ax keeps generic approval requests pending locally across turns', () => {
  const receipt = {
    tool_events: [{
      tool: 'slack',
      approval_request: {
        connector: 'slack',
        action: 'post_message',
        executor_action_type: 'slack_post_message',
        status: 'approval_required',
        payload: { channel: '#general', text: 'ship note' },
      },
    }],
  };
  const approvalRequest = ax.approvalRequestFromReceipt(receipt);

  assert.match(approvalRequest.approval_request_id, /^apreq_ax_[a-f0-9]{20}$/);
  assert.equal(approvalRequest.payload.text, 'ship note');
  assert.equal(
    ax.latestPendingApprovalRequest([
      { role: 'user', content: 'send this' },
      { role: 'assistant', content: 'Approval needed.', approval_request: approvalRequest },
    ]).approval_request_id,
    approvalRequest.approval_request_id
  );
  assert.equal(
    ax.latestPendingApprovalRequest([
      { role: 'assistant', content: 'Approval needed.', approval_request: approvalRequest },
      { role: 'assistant', content: 'Cancelled.' },
    ]),
    null
  );
  assert.equal(ax.messageApprovesPendingApproval('yes send it'), true);
  assert.equal(ax.messageApprovesPendingApproval('change the channel'), false);
  for (const yes of ['approved do it', 'Yes, go ahead.', 'ok do it now', 'approve', 'yeah send it please']) {
    assert.equal(ax.messageApprovesPendingApproval(yes), true, yes);
  }
  for (const not of ['no', 'yes but change the subject', 'wait', 'do not do it', 'ok but not yet', 'yes send it to sid instead', '']) {
    assert.equal(ax.messageApprovesPendingApproval(not), false, not);
  }
  assert.equal(ax.messageCancelsPendingApproval('cancel it'), true);
});

test('ax executes a stored generic approval request without another model turn', async () => {
  const chunks = [];
  const output = {
    isTTY: false,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };
  const approvalRequest = ax.approvalRequestFromReceipt({
    tool_events: [{
      approval_request: {
        connector: 'slack',
        executor_action_type: 'slack_post_message',
        status: 'approval_required',
        payload: { channel: '#general', text: 'ship note' },
      },
    }],
  });
  const state = {
    events: [],
    errors: [],
    output: 'Accepted.',
    pendingText: '',
    wroteText: true,
    wroteActivity: true,
    lastChar: '\n',
    progress: null,
    inAuxBlock: false,
    needsBullet: true,
  };
  let captured = null;

  const execution = await ax.executeApprovalRequest(approvalRequest, {
    model: 'atris:fast',
    output,
    state,
    postApproval: async (request, options) => {
      captured = { request, options };
      return {
        ok: true,
        status: 200,
        data: {
          status: 'executed',
          action_type: 'slack_post_message',
          execution: { status: 'executed', action_type: 'slack_post_message', executed: true },
          billing: { billed: true, credits_charged: 1 },
        },
      };
    },
  });

  assert.equal(captured.options.model, 'atris:fast');
  assert.equal(captured.request.approval_request_id, approvalRequest.approval_request_id);
  assert.equal(execution.message, 'Sent Slack message.');
  assert.equal(ax.creditsFromApprovalExecution(execution.response), 1);
  const rendered = chunks.join('');
  assert.match(rendered, /wait\s+Sending approved action to Atris cloud/);
  assert.match(rendered, /done\s+Sent Slack message\./);
});

test('ax persists approvals privately and lists them without payload text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-approval-store-'));
  const storePath = path.join(dir, 'approvals.json');
  try {
    const receipt = {
      task_preview: {
        task: 'slack.post_message',
        owner_member: 'comms',
        status: 'approval_required',
        missing: [],
      },
      tool_events: [{
        tool: 'slack',
        approval_request: {
          connector: 'slack',
          action: 'post_message',
          executor_action_type: 'slack_post_message',
          status: 'approval_required',
          payload: { channel: '#general', text: 'secret payload text' },
        },
      }],
    };
    const approvalRequest = ax.approvalRequestFromReceipt(receipt);
    const record = ax.persistPendingApproval(receipt, approvalRequest, { storePath, cwd: '/tmp/project', mode: 'fast' });
    const mode = fs.statSync(storePath).mode & 0o777;
    assert.equal(mode, 0o600);

    const listed = ax.formatStoredApprovals(ax.readApprovalStore({ storePath }), { color: false });
    assert.match(listed, /Pending approvals/);
    assert.match(listed, new RegExp(record.id));
    assert.match(listed, new RegExp(`approve\\s+ax --approve ${record.id}`));
    assert.match(listed, /owner\s+comms/);
    assert.match(listed, /check\s+approval required/);
    assert.doesNotMatch(listed, /secret payload text/);

    const chunks = [];
    await ax.approveStoredApproval(record.id.slice(0, 16), {
      storePath,
      output: { isTTY: false, write(chunk) { chunks.push(String(chunk)); return true; } },
      postApproval: async () => ({
        ok: true,
        status: 200,
        data: {
          status: 'executed',
          action_type: 'slack_post_message',
          execution: { status: 'executed', action_type: 'slack_post_message', executed: true },
        },
      }),
    });
    assert.equal(ax.readApprovalStore({ storePath }).approvals.length, 0);
    const approvedText = chunks.join('');
    assert.match(approvedText, new RegExp(record.id));
    assert.match(approvedText, /owner\s+comms/);
    assert.match(approvedText, /check\s+approval required/);
    assert.match(approvedText, /Sent Slack message/);
    assert.doesNotMatch(approvedText, /secret payload text/);

    const second = ax.persistPendingApproval(receipt, approvalRequest, { storePath, cwd: '/tmp/project', mode: 'fast' });
    const denied = ax.denyStoredApproval(second.id.slice(0, 16), { storePath });
    assert.equal(denied.id, second.id);
    assert.equal(ax.readApprovalStore({ storePath }).approvals.length, 0);

    const oldCreatedAt = new Date(Date.now() - (25 * 60 * 60 * 1000)).toISOString();
    const stale = ax.persistPendingApproval(receipt, approvalRequest, { storePath, cwd: '/tmp/project', mode: 'fast', createdAt: oldCreatedAt });
    let called = false;
    const staleChunks = [];
    const staleResult = await ax.approveStoredApproval(stale.id, {
      storePath,
      output: { isTTY: false, write(chunk) { staleChunks.push(String(chunk)); return true; } },
      postApproval: async () => {
        called = true;
        return { ok: true, status: 200, data: {} };
      },
    });
    assert.equal(staleResult.stale, true);
    assert.equal(called, false);
    assert.equal(ax.readApprovalStore({ storePath }).approvals.length, 0);
    assert.match(staleChunks.join(''), /Approval expired/);
    assert.doesNotMatch(staleChunks.join(''), /secret payload text/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ax stored approval preview includes exact approve command without payload text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-one-shot-approval-'));
  const storePath = path.join(dir, 'approvals.json');
  const receipt = {
    task_preview: {
      task: 'calendar.create_event',
      owner_member: 'harness-engineer',
      status: 'approval_required',
      missing: [],
      slots: {
        title: 'markoo',
        start: '2026-06-28T14:00:00-07:00',
      },
    },
    tool_events: [{
      tool: 'google_calendar',
      approval_request: {
        connector: 'google_calendar',
        action: 'create_event',
        executor_action_type: 'google_calendar_create_event',
        status: 'approval_required',
        payload: {
          summary: 'secret payload text',
          start: { dateTime: '2026-06-28T14:00:00-07:00' },
        },
      },
    }],
  };

  try {
    const request = ax.approvalRequestFromReceipt(receipt);
    const record = ax.persistPendingApproval(receipt, request, { storePath, cwd: dir, mode: 'fast' });
    const listed = ax.formatStoredApprovals(ax.readApprovalStore({ storePath }), { color: false });

    assert.equal(record.id, request.approval_request_id);
    assert.match(listed, /owner\s+harness-engineer/);
    assert.match(listed, /plan\s+create calendar event "markoo" Jun 28, 2026 at 2:00 PM/);
    assert.match(listed, /check\s+approval required/);
    assert.match(listed, /wait\s+Approval needed before creation: calendar event "markoo" Jun 28, 2026 at 2:00 PM/);
    assert.match(listed, new RegExp(`approve\\s+ax --approve ${record.id}`));
    assert.doesNotMatch(listed, /secret payload text/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ax stored Gmail approval preview hides email body', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-gmail-approval-'));
  const storePath = path.join(dir, 'approvals.json');
  const receipt = {
    task_preview: {
      task: 'gmail.send_message',
      owner_member: 'comms',
      status: 'approval_required',
      missing: [],
      slots: {
        to: 'ada@example.com',
        subject: 'Receipt review',
      },
    },
    tool_events: [{
      tool: 'gmail',
      approval_request: {
        connector: 'gmail',
        action: 'send_message',
        executor_action_type: 'gmail_send',
        status: 'approval_required',
        payload: {
          to: 'ada@example.com',
          subject: 'Receipt review',
          body: 'secret receipt body',
        },
      },
    }],
  };

  try {
    const request = ax.approvalRequestFromReceipt(receipt);
    const record = ax.persistPendingApproval(receipt, request, { storePath, cwd: dir, mode: 'fast' });
    const listed = ax.formatStoredApprovals(ax.readApprovalStore({ storePath }), { color: false });

    assert.equal(record.id, request.approval_request_id);
    assert.match(listed, /owner\s+comms/);
    assert.match(listed, /plan\s+send Gmail to ada@example.com subject "Receipt review"/);
    assert.match(listed, /wait\s+Approval needed before sending Gmail: to ada@example.com subject "Receipt review" \(body hidden until approved\)/);
    assert.match(listed, new RegExp(`approve\\s+ax --approve ${record.id}`));
    assert.doesNotMatch(listed, /secret receipt body/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ax formats blocked approval execution without leaking payloads', () => {
  assert.equal(
    ax.formatApprovalExecutionResult({
      ok: false,
      status: 402,
      data: { detail: { error: 'paid_cloud_computer_required', message: 'secret body should not matter' } },
    }),
    'Approval execution needs a paid cloud computer.'
  );
  assert.equal(
    ax.formatApprovalExecutionResult({
      ok: true,
      status: 200,
      data: {
        status: 'blocked_connector_not_connected',
        action_type: 'google_calendar_create_event',
        execution: { status: 'blocked_connector_not_connected', action_type: 'google_calendar_create_event' },
      },
    }),
    'Calendar event was not created because the connector is not connected.'
  );
});

test('ax auto logger redacts transcripts by default under atris/runs', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-log-test-'));
  fs.mkdirSync(path.join(cwd, 'atris'), { recursive: true });
  const chunks = [];
  const previousFull = process.env.AX_LOG_FULL;
  delete process.env.AX_LOG_FULL;
  const logger = ax.createRunLogger({
    cwd,
    mode: 'pro',
    kind: 'play',
    output: {
      isTTY: true,
      columns: 40,
      write(chunk) {
        chunks.push(String(chunk));
      }
    }
  });

  try {
    assert.equal(logger.output.columns, 40);
    logger.output.write('\x1b[32mprivate payroll secret\x1b[0m\n');
    logger.write('user typed private calendar secret\n');
    logger.close(0);
    assert.ok(logger.path.startsWith(path.join(cwd, 'atris', 'runs')));
    const text = fs.readFileSync(logger.path, 'utf8');
    assert.match(text, /mode: pro/);
    assert.match(text, /transcript: redacted/);
    assert.match(text, /redacted_chars: \d+/);
    assert.match(text, /full transcript disabled by default/);
    assert.doesNotMatch(text, /private payroll secret/);
    assert.doesNotMatch(text, /private calendar secret/);
    assert.doesNotMatch(text, /\x1b\[/);
    assert.match(text, /exit_code: 0/);
    assert.match(chunks.join(''), /\x1b\[32mprivate payroll secret/);
  } finally {
    if (previousFull === undefined) delete process.env.AX_LOG_FULL;
    else process.env.AX_LOG_FULL = previousFull;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('ax auto logger can opt into full transcripts explicitly', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-log-full-test-'));
  fs.mkdirSync(path.join(cwd, 'atris'), { recursive: true });
  const previousFull = process.env.AX_LOG_FULL;
  process.env.AX_LOG_FULL = '1';
  const logger = ax.createRunLogger({
    cwd,
    mode: 'pro',
    kind: 'play',
    output: {
      isTTY: true,
      write() {
        return true;
      }
    }
  });

  try {
    logger.output.write('\x1b[32mfull transcript text\x1b[0m\n');
    logger.close(0);
    const text = fs.readFileSync(logger.path, 'utf8');
    assert.match(text, /transcript: full/);
    assert.match(text, /full transcript text/);
    assert.doesNotMatch(text, /\x1b\[/);
    assert.match(text, /exit_code: 0/);
  } finally {
    if (previousFull === undefined) delete process.env.AX_LOG_FULL;
    else process.env.AX_LOG_FULL = previousFull;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('ax finds and hints workspace approval artifacts from local turns', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-workspace-approvals-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const approvalsDir = path.join(dir, 'atris', 'approvals');
  fs.mkdirSync(approvalsDir, { recursive: true });
  const record = {
    schema: 'atris.local_approval.v1',
    approval_id: 'appr_20260702T000000Z_testonly',
    status: 'pending',
    action_type: 'git_push',
    summary: 'Push 1 commit to origin/master',
    payload: { workspace: dir, remote: 'origin', branch: 'master', head_commit: 'abc1234' },
    decision: { approved: false },
  };
  fs.writeFileSync(path.join(approvalsDir, `${record.approval_id}.json`), JSON.stringify(record));

  const found = ax.findWorkspaceApproval('appr_20260702T000000Z_test', dir);
  assert.ok(found);
  assert.equal(found.record.action_type, 'git_push');

  const pending = ax.pendingWorkspaceApprovalsSince(dir, Date.now() - 60000);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].record.approval_id, record.approval_id);

  // Spent artifacts stop hinting.
  fs.writeFileSync(
    path.join(approvalsDir, `${record.approval_id}.json`),
    JSON.stringify({ ...record, status: 'executed' })
  );
  assert.equal(ax.pendingWorkspaceApprovalsSince(dir, Date.now() - 60000).length, 0);
  assert.equal(ax.findWorkspaceApproval('appr_nonexistent', dir), null);
});

test('ax auto-approves safe git push this session and refuses force', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-auto-push-'));
  const approvalsDir = path.join(dir, 'atris', 'approvals');
  fs.mkdirSync(approvalsDir, { recursive: true });
  const writes = [];
  const output = { isTTY: false, write: (chunk) => { writes.push(String(chunk)); return true; } };

  const safe = {
    schema: 'atris.local_approval.v1',
    approval_id: 'appr_safe_push',
    status: 'pending',
    action_type: 'git_push',
    summary: 'Push 1 commit to origin/master',
    payload: { workspace: dir, remote: 'origin', branch: 'master' },
    decision: { approved: false },
  };
  const force = {
    ...safe,
    approval_id: 'appr_force_push',
    payload: { workspace: dir, remote: 'origin', branch: 'master', force: true },
  };
  const mail = {
    ...safe,
    approval_id: 'appr_mail',
    action_type: 'gmail_send',
    payload: { to: 'x@y.com' },
  };
  const shellPush = {
    ...safe,
    approval_id: 'appr_shell_push',
    action_type: 'local_command',
    payload: { command: 'git push origin master' },
  };
  const shellForce = {
    ...safe,
    approval_id: 'appr_shell_force',
    action_type: 'local_command',
    payload: { command: 'git push --force origin master' },
  };

  assert.equal(ax.isSafeGitPushApproval(safe), true);
  assert.equal(ax.isSafeGitPushApproval(force), false);
  assert.equal(ax.isSafeGitPushApproval(mail), false);
  assert.equal(ax.isSafeGitPushApproval(shellPush), true);
  assert.equal(ax.isSafeGitPushApproval(shellForce), false);
  // Force and delete pushes that carry no --force flag must still be unsafe.
  for (const command of [
    'git push origin +main:main',
    'git push origin :feature-x',
    'git push --delete origin main',
    'git push -d origin main',
    'git push --mirror origin',
    'git push --prune origin',
  ]) {
    const record = { ...safe, approval_id: `appr_${command.replace(/\W+/g, '_')}`, action_type: 'local_command', payload: { command } };
    assert.equal(ax.isSafeGitPushApproval(record), false, `${command} must not auto-approve`);
  }
  assert.equal(ax.formatPrompt('rapid', { color: false, approveMode: 'auto' }), 'rapid [bypass permissions] › ');
  assert.equal(ax.cycleApproveMode('stage'), 'auto');
  assert.equal(ax.cycleApproveMode('auto'), 'stage');

  const session = { approveMode: 'stage' };
  const rl = {
    last: null,
    promptText: '',
    _ttyWrite(s, key) { this.last = { s, key }; },
    setPrompt(text) { this.promptText = text; },
    prompt() {},
  };
  const detach = ax.attachApproveModeHotkey(rl, session, () => (
    ax.formatPrompt('rapid', { color: false, approveMode: session.approveMode })
  ));
  rl._ttyWrite('', { name: 'tab', shift: true });
  assert.equal(session.approveMode, 'auto');
  assert.equal(rl.promptText, 'rapid [bypass permissions] › ');
  rl._ttyWrite('', { name: 'tab', shift: true });
  assert.equal(session.approveMode, 'stage');
  assert.equal(rl.promptText, 'rapid › ');
  rl._ttyWrite('x', { name: 'x' });
  assert.deepEqual(rl.last, { s: 'x', key: { name: 'x' } });
  detach();

  for (const record of [safe, force, mail, shellPush, shellForce]) {
    fs.writeFileSync(path.join(approvalsDir, `${record.approval_id}.json`), JSON.stringify(record));
  }

  const seen = [];
  const redeemed = await ax.autoRedeemGrantedApprovals(dir, Date.now() - 60000, {
    approveMode: 'auto',
    output,
    approveFn: async (id) => { seen.push(id); },
  });
  assert.deepEqual(redeemed.sort(), ['appr_safe_push', 'appr_shell_push']);
  assert.deepEqual(seen.sort(), ['appr_safe_push', 'appr_shell_push']);

  const skipped = await ax.autoRedeemGrantedApprovals(dir, Date.now() - 60000, {
    approveMode: 'stage',
    output,
    approveFn: async (id) => { seen.push(id); },
  });
  assert.deepEqual(skipped, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ax compacts evicted history into a digest instead of forgetting it', () => {
  const history = [];
  for (let i = 1; i <= 12; i++) {
    history.push({ role: 'user', content: `user turn ${i}` });
    history.push({ role: 'assistant', content: `assistant reply ${i}` });
  }
  const payload = ax.buildPayload('and what did I ask first?', {
    mode: 'fast',
    cwd: NON_WORKSPACE_CWD,
    history,
  });
  const previous = payload.previous_messages;
  assert.equal(previous.length, 9);
  assert.match(previous[0].content, /compacted from 16 earlier turns/);
  assert.match(previous[0].content, /user turn 1/);
  assert.equal(previous[previous.length - 1].content, 'assistant reply 12');

  const previousEnv = process.env.AX_NO_COMPACT;
  process.env.AX_NO_COMPACT = '1';
  try {
    const bare = ax.buildPayload('and what did I ask first?', {
      mode: 'fast',
      cwd: NON_WORKSPACE_CWD,
      history,
    });
    assert.equal(bare.previous_messages.length, 8);
    assert.doesNotMatch(bare.previous_messages[0].content, /compacted/);
  } finally {
    if (previousEnv === undefined) delete process.env.AX_NO_COMPACT;
    else process.env.AX_NO_COMPACT = previousEnv;
  }
});

test('mercury model and diffuse payload are opt-in', () => {
  assert.equal(ax.modelForMode('mercury'), 'inception:mercury-3-preview-1002');
  assert.equal(ax.buildPayload('hello', { mode: 'mercury', diffuse: true }).diffuse, true);
  assert.equal(ax.buildPayload('hello', { mode: 'mercury' }).diffuse, undefined);
  assert.equal(ax.buildPayload('hello', { mode: 'fast', diffuse: true }).diffuse, undefined);
  const diffusing = ax.buildPayload('hello', { mode: 'mercury', diffuse: true, route: 'local', cwd: '/tmp' });
  assert.equal(diffusing.local_tools, undefined);
  assert.equal(diffusing.workspace_path, undefined);
  assert.equal(diffusing.max_turns, 1);
  assert.ok(ax.buildPayload('hello', { mode: 'mercury', route: 'local', cwd: '/tmp' }).local_tools);
  assert.match(ax.tierLabel('mercury'), /test model/);
  assert.match(ax.formatUsage(), /--diffuse/);
});

test('mercury TTY snapshots replace longer drafts and leave final output only', async () => {
  const writes = [];
  const timing = [];
  const previousNoColor = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  const output = { isTTY: true, columns: 12, rows: 6, write: chunk => writes.push(String(chunk)) };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'text_snapshot', content: 'scrambled\nsecond row', index: 0, progress: null },
        { type: 'text_snapshot', content: 'forming', index: 0, progress: 0.8 },
        { type: 'text_delta', content: 'Final.' },
        { type: 'result', result: 'Final.' },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  const port = await listenLocal(server);
  const previous = process.env.AX_BACKEND_URL;
  process.env.AX_BACKEND_URL = `http://127.0.0.1:${port}/api/atris2/turn`;
  try {
    const state = await ax.postTurn('hello', {
      mode: 'mercury', diffuse: true, route: 'cloud', connectionContext: {},
      showProgress: false, output, stderr: { isTTY: true, write: chunk => timing.push(chunk) },
    });
    assert.equal(state.output, 'Final.');
    assert.equal(state.snapshotRows, 0);
    assert.equal(state.snapshotCount, 2);
    const rendered = writes.join('');
    assert.match(rendered, /\x1b\[2mscrambled\nsecond row\x1b\[0m\n\r\x1b\[2A\x1b\[J\x1b\[2mforming/);
    assert.match(rendered, /forming\x1b\[0m\n\r\x1b\[1A\x1b\[J/);
    assert.equal(rendered.split('Final.').length - 1, 1);
    assert.match(timing.join(''), /^\x1b\[2mmercury 3: first text \d+\.\d{2}s, done \d+\.\d{2}s, 2 refining steps\x1b\[0m\n$/);
    assert.ok(Number.isFinite(state.firstTextMs));
  } finally {
    if (previousNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousNoColor;
    if (previous === undefined) delete process.env.AX_BACKEND_URL;
    else process.env.AX_BACKEND_URL = previous;
    await closeServer(server);
  }
});

test('mercury CLI flags send the model and diffuse, piped text prints once', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-mercury-home-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const bodies = [];
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      assert.equal(req.url, '/api/atris2/turn');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (bodies.at(-1).diffuse) {
        for (const content of ['scrambled', 'forming']) {
          res.write(`data: ${JSON.stringify({ type: 'text_snapshot', content, index: 0, progress: null })}\n\n`);
        }
      }
      res.end(`data: ${JSON.stringify({ type: 'text_delta', content: 'Final answer.' })}\n\n`);
    });
  });
  const port = await listenLocal(server);
  const { spawn } = require('node:child_process');
  try {
    for (const diffuse of [false, true]) {
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(__dirname, '..', 'ax'), '--mercury',
          ...(diffuse ? ['--diffuse'] : []), '--cloud', 'hello mercury'], {
          cwd: os.tmpdir(),
          env: { ...process.env, HOME: homeDir, AX_BACKEND_URL: `http://127.0.0.1:${port}/api/atris2/turn`, ATRIS_SKIP_UPDATE_CHECK: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', code => resolve({ code, stdout, stderr }));
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(bodies.at(-1).message, 'hello mercury');
      assert.equal(bodies.at(-1).model, 'inception:mercury-3-preview-1002');
      assert.equal(bodies.at(-1).diffuse, diffuse ? true : undefined);
      assert.doesNotMatch(result.stdout, /scrambled|forming|\x1b\[/);
      assert.equal(result.stdout.split('Final answer.').length - 1, 1);
      assert.match(result.stderr, /mercury 3: first text \d+\.\d{2}s, done \d+\.\d{2}s/);
      assert.equal(result.stderr.includes('2 refining steps'), diffuse);
      assert.equal(result.stderr.split('mercury 3:').length - 1, 1);
    }
  } finally {
    await closeServer(server);
  }
});

test('ax West Coast default: max and pro lanes default to low effort', () => {
  assert.equal(ax.defaultReasoningEffortForMode('max'), 'low');
  assert.equal(ax.defaultReasoningEffortForMode('pro'), 'low');
  assert.equal(ax.defaultReasoningEffortForMode('fast'), null);
  assert.equal(ax.defaultReasoningEffortForMode('rapid'), null);
  assert.equal(ax.buildPayload('fix bug', { mode: 'max' }).reasoning_effort, 'low');
  assert.equal(ax.buildPayload('fix bug', { mode: 'pro' }).reasoning_effort, 'low');
  assert.equal(ax.buildPayload('fix bug', { mode: 'max', reasoningEffort: 'high' }).reasoning_effort, 'high');
  assert.equal(ax.buildPayload('fix bug', { mode: 'max', reasoningEffort: null }).reasoning_effort, undefined);
  assert.equal(ax.buildPayload('fix bug', { mode: 'rapid' }).reasoning_effort, undefined);
});

test('ax /audible slash builds a one-turn read-only diagnosis', () => {
  const usage = ax.runChatSlash('/audible', { color: false });
  assert.equal(usage.type, 'audible');
  assert.match(usage.output, /usage: \/audible/);
  assert.ok(!usage.runTurn);

  const high = ax.runChatSlash('/audible flaky lock race', { mode: 'max', color: false });
  assert.equal(high.type, 'audible');
  assert.equal(high.runTurn, true);
  assert.equal(high.audibleEffort, 'high');
  assert.equal(high.planMode, true);
  assert.match(high.prompt, /Do NOT write code or patch symptoms yet\./);
  assert.match(high.prompt, /flaky lock race/);

  const xhigh = ax.runChatSlash('/audible xhigh deadlock in queue', { mode: 'max', color: false });
  assert.equal(xhigh.audibleEffort, 'xhigh');
  assert.match(xhigh.prompt, /deadlock in queue/);
});

test('ax chat in a terminal goes on after a failed turn', async () => {
  const input = Object.assign(new (require('stream').PassThrough)(), { isTTY: true, setRawMode() {} });
  let shown = '';
  const output = Object.assign(new (require('stream').Writable)({ write(chunk, _e, done) { shown += chunk; done(); } }), { isTTY: true, columns: 80 });
  const asked = [];
  input.write('one\r');
  await ax.chat({ mode: 'fast', input, output, turnFunction: async (message, { history }) => {
    asked.push(`${message} ${history.length}`);
    setTimeout(() => input.write(message === 'one' ? 'two\r' : 'exit\r'), 30);
    if (message === 'one') throw new Error('HTTP 502');
    return { output: 'fine', durationMs: 1 };
  } });
  assert.deepEqual(asked, ['one 0', 'two 0']);
  assert.match(shown, /x HTTP 502/);
});

test('ax chat /audible runs one high read-only turn then snaps back to low', async () => {
  const previousAuto = process.env.AX_AUTO_LOG;
  process.env.AX_AUTO_LOG = '0';
  const calls = [];
  const output = { isTTY: false, write() { return true; } };
  try {
    await ax.chat({
      mode: 'max',
      cwd: NON_WORKSPACE_CWD,
      input: Readable.from(['fix button copy\n', '/audible flaky cache race\n', 'apply the fix\n', 'exit\n']),
      output,
      runtimeHealth: async () => ({ backend: { ready: true, reachable: true }, fast: { ready: true }, permissions: { ready: true } }),
      turnFunction: async (message, options) => {
        calls.push({ message, reasoningEffort: options.reasoningEffort, planMode: options.planMode });
        return { output: 'ok', durationMs: 1, events: [] };
      },
    });
  } finally {
    if (previousAuto === undefined) delete process.env.AX_AUTO_LOG;
    else process.env.AX_AUTO_LOG = previousAuto;
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[0].reasoningEffort, 'low');
  assert.equal(calls[0].planMode, false);
  assert.equal(calls[1].reasoningEffort, 'high');
  assert.equal(calls[1].planMode, true);
  assert.match(calls[1].message, /Do NOT write code or patch symptoms yet\./);
  assert.match(calls[1].message, /flaky cache race/);
  assert.equal(calls[2].reasoningEffort, 'low');
  assert.equal(calls[2].planMode, false);
});
