'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  HUMAN_STATES,
  stableMissionKey,
  missionCard,
  renderMissionCard,
  missionProofPayload,
  renderProofCard,
  askCommand,
  proofCommand,
  approveCommand,
  stopCommand,
  answerCommand,
  checkCommand,
  readyCommand,
} = require('../commands/human-missions');
const { withReceiptVoice } = require('../lib/cloud-mission');

const cliPath = path.resolve(__dirname, '..', 'bin', 'atris.js');

function outputCapture() {
  const stdout = [];
  const stderr = [];
  return {
    stdout,
    stderr,
    log: (line) => stdout.push(String(line)),
    error: (line) => stderr.push(String(line)),
    setProcessExitCode: false,
  };
}

function credentials() {
  return { token: 'test-token', user_id: 'user-1' };
}

test('mission key is stable across whitespace and case', () => {
  assert.equal(
    stableMissionKey('user-1', 'business-1', '  Make   It Clear '),
    stableMissionKey('user-1', 'business-1', 'make it clear'),
  );
  assert.notEqual(
    stableMissionKey('user-1', 'business-1', 'make it clear'),
    stableMissionKey('user-1', 'business-2', 'make it clear'),
  );
});

test('ask sends the one-mission fields and prints one JSON card', async () => {
  const calls = [];
  const receipts = [];
  const output = outputCapture();
  const code = await askCommand([
    'Make', 'the', 'home', 'page', 'clearer', '--budget', '2', '--json',
  ], {
    ...output,
    root: '/tmp/atris-human-command-test',
    businessId: 'business-1',
    loadCredentials: credentials,
    appendCloudMissionReceipt: (_root, receipt) => receipts.push(receipt),
    apiRequestJson: async (pathname, options) => {
      calls.push({ pathname, options });
      return {
        ok: true,
        status: 200,
        data: { task_id: 'mission-1', status: 'pending', lane: 'fast' },
      };
    },
  });

  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/atris2/missions');
  assert.deepEqual(calls[0].options.body, {
    text: withReceiptVoice('Make the home page clearer'),
    lane: 'fast',
    business_id: 'business-1',
    idempotency_key: stableMissionKey('user-1', 'business-1', 'Make the home page clearer'),
    budget_usd: 2,
  });
  assert.equal(receipts.length, 1);
  const card = JSON.parse(output.stdout.join('\n'));
  assert.deepEqual(card, {
    mission_id: 'mission-1',
    title: 'Make the home page clearer',
    state: 'ready',
    progress_pct: 0,
    working_on: 'Waiting to start',
    next: 'Start the work',
    elapsed_s: 0,
    cost_usd: 0,
    budget_usd: 2,
    needs: null,
  });
  assert.deepEqual(output.stderr, []);
});

test('ask restates plain words and still sends an empty optional budget', async () => {
  const output = outputCapture();
  let sentBody = null;
  const code = await askCommand(['Make the headline clearer'], {
    ...output,
    businessId: 'business-1',
    loadCredentials: credentials,
    appendCloudMissionReceipt: () => {},
    apiRequestJson: async (_pathname, options) => {
      sentBody = options.body;
      return { ok: true, status: 200, data: { task_id: 'mission-plain', status: 'pending' } };
    },
  });

  assert.equal(code, 0);
  assert.equal(sentBody.budget_usd, null);
  assert.equal(output.stdout[0], "I understood: Make the headline clearer. I'm starting now.");
  assert.match(output.stdout.join('\n'), /Ready: Ready to begin your work/);
});

test('proof prints the last mission proof payload and human check labels', async () => {
  const proof = {
    goal: 'Update the service page',
    changed: ['service descriptions'],
    kept_same: ['prices', 'product IDs'],
    checks: [
      { name: 'prices_unchanged', passed: true },
      { name: 'product_ids_unchanged', passed: true },
    ],
    elapsed_s: 75,
    cost_usd: 0.45,
  };
  const request = async (pathname) => {
    assert.equal(pathname, '/atris2/missions/current');
    return {
      ok: true,
      status: 200,
      data: {
        mission_id: 'mission-proof',
        title: proof.goal,
        state: 'done',
        result: { proof },
      },
    };
  };

  const jsonOutput = outputCapture();
  const jsonCode = await proofCommand(['--json'], {
    ...jsonOutput,
    loadCredentials: credentials,
    apiRequestJson: request,
  });
  assert.equal(jsonCode, 0);
  assert.deepEqual(JSON.parse(jsonOutput.stdout.join('\n')), proof);

  const textOutput = outputCapture();
  const textCode = await proofCommand([], {
    ...textOutput,
    loadCredentials: credentials,
    apiRequestJson: request,
  });
  assert.equal(textCode, 0);
  assert.deepEqual(textOutput.stdout, renderProofCard(missionProofPayload({ result: { proof } })));
  assert.match(textOutput.stdout.join('\n'), /Checks passed:\n- Prices unchanged\n- Product IDs unchanged/);
  assert.match(textOutput.stdout.join('\n'), /Time: 1m 15s\nCost: \$0\.45/);
});

test('bare mission keeps local status but uses the cloud card without local state', () => {
  const localRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-human-mission-local-'));
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-human-mission-cloud-'));
  try {
    const stateDir = path.join(localRoot, '.atris', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'missions.jsonl'), `${JSON.stringify({
      schema: 'atris.mission.v1',
      id: 'mission-local',
      objective: 'Keep the local mission status',
      owner: 'test-owner',
      status: 'running',
      created_at: '2026-08-07T12:00:00Z',
      updated_at: '2026-08-07T12:01:00Z',
    })}\n`);

    const env = (home) => ({
      ...process.env,
      HOME: home,
      ATRIS_SKIP_UPDATE_CHECK: '1',
      ATRIS_NO_INTERACTIVE: '1',
    });
    const local = spawnSync(process.execPath, [cliPath, 'mission', '--json'], {
      cwd: localRoot,
      encoding: 'utf8',
      env: env(localRoot),
    });
    assert.equal(local.status, 0, local.stderr || local.stdout);
    const localPayload = JSON.parse(local.stdout);
    assert.equal(localPayload.action, 'mission_status');
    assert.equal(localPayload.missions[0].id, 'mission-local');

    const cloud = spawnSync(process.execPath, [cliPath, 'mission', '--json'], {
      cwd: emptyRoot,
      encoding: 'utf8',
      env: env(emptyRoot),
    });
    assert.equal(cloud.status, 2, cloud.stderr || cloud.stdout);
    const cloudPayload = JSON.parse(cloud.stdout);
    assert.equal(cloudPayload.next_action, 'atris "what do you want here?"');
    assert.equal(cloudPayload.reason, 'this folder is empty');
    assert.doesNotMatch(cloud.stdout, /business\.json|not signed in|--mission/);
    assert.equal(cloudPayload.action, undefined);

    const roomRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-human-mission-room-'));
    fs.mkdirSync(path.join(roomRoot, 'atris'), { recursive: true });
    const room = spawnSync(process.execPath, [cliPath, 'mission'], {
      cwd: roomRoot,
      encoding: 'utf8',
      env: env(roomRoot),
    });
    const minute = spawnSync(process.execPath, [cliPath], {
      cwd: roomRoot,
      encoding: 'utf8',
      env: env(roomRoot),
    });
    assert.equal(room.status, 0, room.stderr || room.stdout);
    assert.equal(minute.status, 0, minute.stderr || minute.stdout);
    assert.equal(room.stdout.trim(), minute.stdout.trim());
    assert.doesNotMatch(room.stdout + room.stderr, /business\.json|atris ask|could not find a running mission|not signed in|--mission/);
    fs.rmSync(roomRoot, { recursive: true, force: true });
  } finally {
    fs.rmSync(localRoot, { recursive: true, force: true });
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('approve approves the current item waiting for the user', async () => {
  const calls = [];
  const output = outputCapture();
  const code = await approveCommand(['--json'], {
    ...output,
    businessId: 'business-1',
    loadCredentials: credentials,
    apiRequestJson: async (pathname, options) => {
      calls.push({ pathname, options });
      if (pathname.endsWith('/current')) {
        return {
          ok: true,
          status: 200,
          data: {
            mission_id: 'mission-approve',
            title: 'Publish the update',
            state: 'your_turn',
            needs: { question: 'Publish now?', options: ['yes', 'no'] },
          },
        };
      }
      return {
        ok: true,
        status: 200,
        data: { mission_id: 'mission-approve', title: 'Publish the update', state: 'working' },
      };
    },
  });

  assert.equal(code, 0);
  assert.equal(calls[1].pathname, '/mission-control/missions/mission-approve/approve');
  assert.deepEqual(calls[1].options.body, {});
  assert.equal(JSON.parse(output.stdout.join('\n')).state, 'working');
});

test('stop stops the current mission', async () => {
  const calls = [];
  const output = outputCapture();
  const code = await stopCommand(['--json'], {
    ...output,
    businessId: 'business-1',
    loadCredentials: credentials,
    apiRequestJson: async (pathname, options) => {
      calls.push({ pathname, options });
      if (pathname.endsWith('/current')) {
        return {
          ok: true,
          status: 200,
          data: { mission_id: 'mission-stop', title: 'Stop this', state: 'working' },
        };
      }
      return {
        ok: true,
        status: 200,
        data: { mission_id: 'mission-stop', title: 'Stop this', state: 'stopped' },
      };
    },
  });

  assert.equal(code, 0);
  assert.equal(calls[1].pathname, '/mission-control/missions/mission-stop/stop');
  assert.equal(JSON.parse(output.stdout.join('\n')).state, 'stopped');
});

test('stop in an empty folder talks first-talk and does not hit the cloud', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-human-stop-empty-'));
  const output = outputCapture();
  try {
    const code = await stopCommand([], {
      ...output,
      root,
      setProcessExitCode: false,
      loadCredentials: credentials,
      apiRequestJson: async () => {
        throw new Error('empty-folder stop must not hit the network');
      },
    });
    const spoken = output.stdout.join('\n');
    assert.equal(code, 0);
    assert.match(spoken, /nothing is running/);
    assert.match(spoken, /next: atris "what do you want here\?"/);
    assert.doesNotMatch(spoken, /cloud-computer|business\.json|Pass --mission/);
    assert.equal(fs.existsSync(path.join(root, 'atris')), false);
    assert.equal(fs.existsSync(path.join(root, '.atris')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stop in a folder with a file names the file and does not hit the cloud', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-human-stop-file-'));
  fs.writeFileSync(path.join(root, 'notes.txt'), 'already writing\n', 'utf8');
  const output = outputCapture();
  try {
    const code = await stopCommand([], {
      ...output,
      root,
      setProcessExitCode: false,
      loadCredentials: credentials,
      apiRequestJson: async () => {
        throw new Error('file-folder stop must not hit the network');
      },
    });
    const spoken = output.stdout.join('\n');
    assert.equal(code, 0);
    assert.match(spoken, /notes.txt is already here/);
    assert.match(spoken, /next: atris do/);
    assert.doesNotMatch(spoken, /nothing is running|what do you want here|cloud-computer|business\.json|Pass --mission/);
    assert.equal(fs.existsSync(path.join(root, 'atris')), false);
    assert.equal(fs.existsSync(path.join(root, '.atris')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stop after init with an open claim talks the claim and does not hit the cloud', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-human-stop-claim-ready-'));
  fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  fs.mkdirSync(path.join(root, '.atris', 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris', 'state', 'tasks.projection.json'), JSON.stringify({
    schema: 'atris.task_projection.v1',
    tasks: [{
      id: 'task-1',
      display_id: 'PIN-1',
      title: 'generate map.md - scan codebase',
      status: 'open',
      updated_at: 20,
    }],
  }), 'utf8');
  const output = outputCapture();
  const prevDb = process.env.ATRIS_TASKS_DB;
  const prevUser = process.env.USER;
  const prevOperator = process.env.ATRIS_OPERATOR;
  try {
    process.env.ATRIS_TASKS_DB = path.join(root, 'empty.db');
    process.env.USER = 'keshav';
    process.env.ATRIS_OPERATOR = 'keshav';
    const taskDb = require('../lib/task-db');
    if (typeof taskDb.close === 'function') taskDb.close();
    const code = await stopCommand([], {
      ...output,
      root,
      setProcessExitCode: false,
      loadCredentials: credentials,
      apiRequestJson: async () => {
        throw new Error('claim-ready stop must not hit the network');
      },
    });
    const spoken = output.stdout.join('\n');
    assert.equal(code, 0);
    assert.match(spoken, /map this folder so agents can find things/);
    assert.match(spoken, /ready to start/);
    assert.match(spoken, /next: atris task claim PIN-1 --as keshav/);
    assert.doesNotMatch(spoken, /cloud-computer|business\.json|Pass --mission|Atris left your work unchanged|nothing is running|what do you want here|already yours/);
    assert.equal(fs.existsSync(path.join(root, '.atris', 'business.json')), false);
  } finally {
    if (prevDb == null) delete process.env.ATRIS_TASKS_DB;
    else process.env.ATRIS_TASKS_DB = prevDb;
    if (prevUser == null) delete process.env.USER;
    else process.env.USER = prevUser;
    if (prevOperator == null) delete process.env.ATRIS_OPERATOR;
    else process.env.ATRIS_OPERATOR = prevOperator;
    try {
      const taskDb = require('../lib/task-db');
      if (typeof taskDb.close === 'function') taskDb.close();
    } catch {
      // keep cleanup going
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stop after a claimed file talks keep-working and does not hit the cloud', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-human-stop-claimed-'));
  fs.writeFileSync(path.join(root, 'notes.md'), 'already writing\n', 'utf8');
  fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  fs.mkdirSync(path.join(root, '.atris', 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris', 'state', 'tasks.projection.json'), JSON.stringify({
    schema: 'atris.task_projection.v1',
    tasks: [{
      id: 'task-2',
      display_id: 'T2',
      title: 'notes.md',
      status: 'claimed',
      claimed_by: 'keshav',
      updated_at: 20,
    }],
  }), 'utf8');
  const output = outputCapture();
  const prevDb = process.env.ATRIS_TASKS_DB;
  const prevUser = process.env.USER;
  const prevOperator = process.env.ATRIS_OPERATOR;
  try {
    process.env.ATRIS_TASKS_DB = path.join(root, 'empty.db');
    process.env.USER = 'keshav';
    process.env.ATRIS_OPERATOR = 'keshav';
    const taskDb = require('../lib/task-db');
    if (typeof taskDb.close === 'function') taskDb.close();
    const code = await stopCommand([], {
      ...output,
      root,
      setProcessExitCode: false,
      loadCredentials: credentials,
      apiRequestJson: async () => {
        throw new Error('claimed-file stop must not hit the network');
      },
    });
    const spoken = output.stdout.join('\n');
    assert.equal(code, 0);
    assert.match(spoken, /you are working on "notes.md"/);
    assert.match(spoken, /next: atris "add a test for the claimed task"/);
    assert.doesNotMatch(spoken, /cloud-computer|business\.json|Pass --mission|Atris left your work unchanged|nothing is running|what do you want here|atris do/);
    assert.equal(fs.existsSync(path.join(root, '.atris', 'business.json')), false);
  } finally {
    if (prevDb == null) delete process.env.ATRIS_TASKS_DB;
    else process.env.ATRIS_TASKS_DB = prevDb;
    if (prevUser == null) delete process.env.USER;
    else process.env.USER = prevUser;
    if (prevOperator == null) delete process.env.ATRIS_OPERATOR;
    else process.env.ATRIS_OPERATOR = prevOperator;
    try {
      const taskDb = require('../lib/task-db');
      if (typeof taskDb.close === 'function') taskDb.close();
    } catch {
      // keep cleanup going
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mission answer sends text to the current mission', async () => {
  const calls = [];
  const output = outputCapture();
  const code = await answerCommand(['Use', 'the', 'shorter', 'version', '--json'], {
    ...output,
    businessId: 'business-1',
    loadCredentials: credentials,
    apiRequestJson: async (pathname, options) => {
      calls.push({ pathname, options });
      if (pathname.endsWith('/current')) {
        return {
          ok: true,
          status: 200,
          data: {
            mission_id: 'mission-answer',
            title: 'Choose the copy',
            state: 'your_turn',
            needs: { question: 'Which version?', options: ['shorter', 'longer'] },
          },
        };
      }
      return {
        ok: true,
        status: 200,
        data: { mission_id: 'mission-answer', title: 'Choose the copy', state: 'working' },
      };
    },
  });

  assert.equal(code, 0);
  assert.equal(calls[1].pathname, '/mission-control/missions/mission-answer/answer');
  assert.deepEqual(calls[1].options.body, { answer: 'Use the shorter version' });
});

test('check prints fetched check results as JSON', async () => {
  const output = outputCapture();
  const code = await checkCommand(['mission-checked', '--json'], {
    ...output,
    loadCredentials: credentials,
    apiRequestJson: async (pathname, options) => {
      assert.equal(pathname, '/mission-control/missions/mission-checked');
      assert.equal(options.method, 'GET');
      return {
        ok: true,
        status: 200,
        data: {
          mission_id: 'mission-checked',
          result: { checks: [{ name: 'Prices unchanged', passed: true }] },
        },
      };
    },
  });

  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(output.stdout.join('\n')), {
    mission_id: 'mission-checked',
    passed: true,
    checks: [{ name: 'Prices unchanged', passed: true }],
  });
});

test('ready reports only capabilities that its probes found', async () => {
  const output = outputCapture();
  const code = await readyCommand(['--json'], {
    ...output,
    businessId: 'business-1',
    loadCredentials: credentials,
    apiRequestJson: async (pathname) => {
      if (pathname === '/ai-computer/user/status') {
        return { ok: true, status: 200, data: { status: 'running', version: '1.0' } };
      }
      if (pathname === '/atris2/health') return { ok: true, status: 200, data: { ready: true } };
      return { ok: false, status: 404, data: { detail: 'Mission not found' }, error: 'Mission not found' };
    },
  });

  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(output.stdout.join('\n')), {
    ready: true,
    cli_version: require('../package.json').version,
    computer_version: '1.0',
    can_run_missions: true,
    can_check_work: true,
    can_make_proof: true,
  });
});

test('ready does not claim remote features without sign-in or route proof', async () => {
  const output = outputCapture();
  const code = await readyCommand(['--json'], {
    ...output,
    businessId: 'business-1',
    loadCredentials: () => null,
    apiRequestJson: async () => ({ ok: true, status: 200, data: { version: '1.0' } }),
  });

  assert.equal(code, 1);
  const payload = JSON.parse(output.stdout.join('\n'));
  assert.deepEqual(payload, {
    ready: false,
    cli_version: require('../package.json').version,
    computer_version: null,
    can_run_missions: false,
    can_check_work: false,
    can_make_proof: true,
  });
});

test('all six wire states render with the required human names', () => {
  for (const [wire, human] of Object.entries(HUMAN_STATES)) {
    const card = missionCard({ mission_id: wire, title: wire, state: wire });
    assert.equal(renderMissionCard(card)[1].split(':')[0], human);
    assert.equal(renderMissionCard(card)[1].split(': ').slice(1).join(': ').split(/\s+/).length, 5);
  }
});

test('public command help is wired through the CLI', () => {
  const commands = [
    ['ask', '--help'],
    ['approve', '--help'],
    ['stop', '--help'],
    ['ready', '--help'],
    ['check', '--help'],
    ['proof', '--help'],
    ['mission', 'answer', '--help'],
  ];
  for (const args of commands) {
    const result = spawnSync(process.execPath, [cliPath, ...args], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8',
      env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1' },
    });
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /Usage: atris/);
    if (args[0] === 'proof') assert.match(result.stdout, /Usage: atris proof \[--json\]/);
  }
});

function cloudReply(data) {
  return { ...outputCapture(), setProcessExitCode: false, loadCredentials: credentials,
    apiRequestJson: async () => ({ ok: true, status: 200, data }) };
}

test('cloud checks read labeled rows from the public mission proof card', async () => {
  const checks = [{ label: 'Prices unchanged', passed: true }];
  const data = { mission_id: 'market', status: 'completed', state: 'done',
    proof: { schema: 'atris.mission.proof_card.v1', status: 'done', checks } };
  const json = cloudReply(data);
  assert.equal(await checkCommand(['market', '--json'], json), 0);
  assert.deepEqual(JSON.parse(json.stdout.join('')), { mission_id: 'market', passed: true, checks });
  const text = cloudReply(data);
  assert.equal(await checkCommand(['market'], text), 0);
  assert.match(text.stdout.join('\n'), /Prices unchanged: passed/);
});

test('cloud checks need positive rows and never use a summary to overrule failures', async () => {
  const good = { label: 'Total matches', passed: true };
  for (const entry of [
    { passed: 'false', checks: [good] },
    { checks: [{ ...good, exit: 1 }] },
    { checks: [{ ...good, timed_out: true }] },
    { checks: [{ ...good, referee: { passed: false } }] },
    { result: { verifier_result: { passed: true, referee: { passed: false } } }, checks: [good] },
    { ok: true }, { passed: true, checks: [] }, { ok: true, checks: [null] },
    { passed: true, checks: [good, { passed: false }] },
    { checks: [{ passed: false, status: 'done' }] },
    { checks: [{ passed: true, ok: false }] },
    { checks: [{ status: ['done'] }] },
    { checks: [{ passed: true, status: 'failed' }] },
    { checks: [good], result: { checks: [{ passed: false }] } },
    { status: 'failed', proof: { checks: [good] } },
    { state: 'working', checks: [good] },
    { passed: false, proof: { checks: [good] } },
  ]) {
    const json = cloudReply({ mission_id: 'market', ...entry });
    assert.equal(await checkCommand(['market', '--json'], json), 1, JSON.stringify(entry));
    assert.equal(JSON.parse(json.stdout.join('')).passed, false);
  }
});

test('cloud checks refuse unbound or conflicting mission evidence', async () => {
  for (const ids of [{}, { mission_id: 'other' }, { mission_id: 'market', task_id: 'other' },
    { mission_id: 'market', proof: { mission_id: 'other' } }]) {
    const options = cloudReply({ ...ids, checks: [{ label: 'Foreign result', passed: true }] });
    assert.notEqual(await checkCommand(['market', '--json'], options), 0);
    assert.doesNotMatch(JSON.stringify(options.stdout), /Foreign result/);
  }
});

test('an inconsistent current mission never advances to the approval request', async () => {
  const options = cloudReply({ mission_id: 'one', card: { mission_id: 'two', state: 'your_turn' } });
  options.businessId = 'business-1';
  const calls = [];
  const request = options.apiRequestJson;
  options.apiRequestJson = async url => { calls.push(url); return request(); };
  assert.notEqual(await approveCommand(['--json'], options), 0);
  assert.deepEqual(calls, ['/atris2/missions/current']);
});

test('cloud proof does not show another mission’s result or revive a failed execution', async () => {
  const proof = { goal: 'Private other goal', checks: [{ passed: true }] };
  for (const response of [{ mission_id: 'other', proof }, { mission_id: 'market', status: 'failed', proof }]) {
    const options = cloudReply(response);
    const reply = options.apiRequestJson;
    options.apiRequestJson = async url => url.endsWith('/current')
      ? { ok: true, data: { mission_id: 'market', state: 'done' } } : reply();
    assert.notEqual(await proofCommand(['--json'], options), 0);
    assert.doesNotMatch(JSON.stringify(options.stdout), /Private other goal/);
  }
});

test('a label alone or a disputed result is never presented as a passed proof check', () => {
  const proof = missionProofPayload({ proof: { checks: [
    'No result', { label: 'Conflict', passed: true, status: 'failed' }, { label: 'Verified', passed: true },
  ] } });
  const lines = renderProofCard(proof);
  assert.deepEqual(lines.slice(lines.indexOf('Checks passed:') + 1, lines.indexOf('Checks not passed:')), ['- Verified']);
});

test('a failed current mission never falls back to older proof', async () => {
  const options = cloudReply({ mission_id: 'shop', status: 'failed' });
  const calls = [];
  const current = options.apiRequestJson;
  options.apiRequestJson = async url => {
    calls.push(url);
    return url.endsWith('/current') ? current() : { ok: true, data: { mission_id: 'shop',
      state: 'done', proof: { goal: 'Outdated result', checks: [{ passed: true }] } } };
  };
  assert.notEqual(await proofCommand(['--json'], options), 0);
  assert.deepEqual(calls, ['/atris2/missions/current']);
  assert.doesNotMatch(JSON.stringify(options.stdout), /Outdated result/);
});

test('cloud proof flags a rejected result even with a passing public summary', () => {
  const proof = { goal: 'Bread prices', checks: [{ label: 'Amounts match', passed: true }] };
  for (const conflict of [{ passed: false }, { proof: { checks: [{ passed: false }] } },
    { check_results: [{ passed: true, timed_out: true }] }]) {
    const shown = missionProofPayload({ proof, result: conflict });
    assert.equal(shown.passed, false);
    assert.match(renderProofCard(shown).join('\n'), /needs review/i);
  }
});

test('a rejected cloud check cannot trigger a fallback to an older proof', async () => {
  const options = cloudReply({ mission_id: 'shop', state: 'done', result: { passed: false } });
  const current = options.apiRequestJson;
  const calls = [];
  options.apiRequestJson = async url => {
    calls.push(url);
    return url.endsWith('/current') ? current() : { ok: true, data: {
      mission_id: 'shop', proof: { checks: [{ passed: true }] },
    } };
  };
  assert.notEqual(await proofCommand(['--json'], options), 0);
  assert.deepEqual(calls, ['/atris2/missions/current']);
});
