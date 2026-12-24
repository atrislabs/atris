'use strict';

// On 2026-10-28 unattended jobs ran Opus and Fable in loops and billed about
// $900 of paid Claude usage in one day. These cases pin the guard's rule:
// a run on the plan login starts on any model; on a metered route Haiku is
// free, anything else unattended needs a named yes, and no pay-per-use key.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const guard = require('../lib/claude-spend-guard');

function tempHome(settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-guard-'));
  if (settings !== undefined) {
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify(settings));
  }
  return dir;
}

const quiet = (env) => ({ HOME: tempHome(), ...env });
// A run pointed at a route that bills per token, without a key.
const METERED = { ANTHROPIC_BASE_URL: 'https://gateway.example' };
const metered = (env) => quiet({ ...METERED, ...env });

test('haiku runs free', () => {
  const r = guard.checkClaudeSpend({ model: 'claude-haiku-5-5', env: quiet({}) });
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'free_model');
});

test('on a metered route opus, fable and sonnet are blocked without a yes', () => {
  for (const model of ['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-sonnet-5', 'opus', 'opus[1m]']) {
    const r = guard.checkClaudeSpend({ model, job: 'bench', env: metered({}) });
    assert.equal(r.ok, false, model);
    assert.equal(r.reason, 'paid_model');
    assert.equal(r.route, 'ANTHROPIC_BASE_URL');
    assert.match(r.message, /ATRIS_CLAUDE_SPEND_OK=/);
    assert.match(r.message, /ANTHROPIC_BASE_URL/);
    assert.doesNotMatch(r.message, /gateway\.example/);
  }
});

// 2026-12-01: the guard was stopping subscription runs, every desktop chat
// past Haiku among them. The plan login is never metered, so it always starts.
test('the plan login starts any model, with or without an account record, and writes nothing to the ledger', () => {
  for (const model of ['claude-opus-5-5', 'claude-fable-5-1', 'claude-sonnet-5', 'opus', 'opus[1m]', '']) {
    const env = quiet({});
    const r = guard.checkClaudeSpend({ model, job: 'worker', env, checkKey: true });
    assert.equal(r.ok, true, model);
    assert.equal(r.reason, 'plan_login');
    assert.equal(fs.existsSync(guard.ledgerPath(env)), false);
  }
  assert.equal(guard.checkClaudeSpend({ model: 'opus', env: quiet({ CLAUDE_CODE_OAUTH_TOKEN: 't' }), checkKey: true }).ok, true, 'a subscription token is the plan login');
});

test('a yes names the exact model, nothing broader', () => {
  const env = metered({ ATRIS_CLAUDE_SPEND_OK: 'claude-opus-5-5' });
  assert.equal(guard.checkClaudeSpend({ model: 'claude-opus-5-5', env }).ok, true);
  assert.equal(guard.checkClaudeSpend({ model: 'claude-fable-5-1', env }).ok, false);
});

test('approved runs are written to the ledger', () => {
  const env = metered({ ATRIS_CLAUDE_SPEND_OK: 'claude-opus-5-5' });
  guard.checkClaudeSpend({ model: 'claude-opus-5-5', job: 'bench', env });
  const rows = fs.readFileSync(guard.ledgerPath(env), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].decision, 'approved');
  assert.equal(rows[0].job, 'bench');
});

test('no --model means the settings default, which is Opus here', () => {
  const env = { HOME: tempHome({ model: 'opus[1m]' }), ...METERED };
  const r = guard.checkClaudeSpend({ model: '', env });
  assert.equal(r.ok, false);
  assert.equal(r.model, 'opus[1m]');
});

test('no --model and no settings means the account default, treated as paid', () => {
  const r = guard.checkClaudeSpend({ model: '', env: { HOME: tempHome(), ...METERED } });
  assert.equal(r.ok, false);
  assert.equal(r.model, 'default');
});

test('a haiku alias remapped to Opus is judged as Opus', () => {
  const env = metered({ ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-5' });
  assert.equal(guard.checkClaudeSpend({ model: 'haiku', env }).ok, false);
});

test('the key check blocks a pay-per-use key even on haiku', () => {
  const env = quiet({ ANTHROPIC_API_KEY: 'sk-ant-test' });
  const r = guard.checkClaudeSpend({ model: 'claude-haiku-5-5', env, checkKey: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'paid_key');
  assert.doesNotMatch(r.message, /sk-ant-test/);
});

test('child env drops the pay-per-use key unless a server opts in', () => {
  const env = { ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b', PATH: '/bin' };
  const child = guard.claudeChildEnv(env);
  assert.equal(child.ANTHROPIC_API_KEY, undefined);
  assert.equal(child.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(child.PATH, '/bin');
  assert.equal(env.ANTHROPIC_API_KEY, 'a', 'input env is not mutated');
  assert.equal(guard.claudeChildEnv({ ...env, ATRIS_CLAUDE_KEY_OK: '1' }).ANTHROPIC_API_KEY, 'a');
});

test('hook: a person in an interactive session is never blocked', () => {
  const env = quiet({ CLAUDE_CODE_ENTRYPOINT: 'cli' });
  const d = guard.hookDecision({ argv: ['claude', '--model', 'claude-opus-5-5'], env });
  assert.equal(d.block, false);
});

test('hook: on a metered route headless Opus is blocked, headless Haiku runs', () => {
  const env = metered({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  assert.equal(guard.hookDecision({ argv: ['claude', '-p', '--model', 'claude-opus-5-5', 'hi'], env }).block, true);
  assert.equal(guard.hookDecision({ argv: ['claude', '-p', '--model=claude-haiku-5-5', 'hi'], env }).block, false);
});

test('hook: a headless or SDK run on the plan login is never blocked, whatever the model', () => {
  for (const entry of ['sdk-cli', 'sdk-py', 'sdk-ts']) {
    const env = quiet({ CLAUDE_CODE_ENTRYPOINT: entry });
    assert.equal(guard.hookDecision({ argv: ['claude', '-p', '--model', 'claude-opus-5-5', 'hi'], env }).block, false, entry);
    assert.equal(guard.hookDecision({ argv: ['claude', '--output-format', 'stream-json', '--model', 'claude-fable-5-1'], env }).block, false, entry);
    assert.equal(guard.hookDecision({ argv: ['claude', '--output-format', 'stream-json'], env }).block, false, `${entry}, no --model`);
  }
});

test('hook: SDK runs count as unattended without -p', () => {
  const env = metered({ CLAUDE_CODE_ENTRYPOINT: 'sdk-py' });
  assert.equal(guard.hookDecision({ argv: ['claude', '--output-format', 'stream-json', '--model', 'opus'], env }).block, true);
});

test('hook: headless run carrying a pay-per-use key is blocked', () => {
  const env = quiet({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', ANTHROPIC_API_KEY: 'sk-ant-test' });
  assert.equal(guard.hookDecision({ argv: ['claude', '-p', '--model', 'haiku'], env }).block, true);
});

test('hook: not under claude means no decision', () => {
  assert.equal(guard.hookDecision({ argv: null, env: quiet({}) }).block, false);
});

test('the model a run carries is the last --model, spelled with a space or an equals sign, and a flag with no value is none', () => {
  assert.equal(guard.modelFromArgv(['claude', '-p', 'hi']), '');
  assert.equal(guard.modelFromArgv(['claude', '--model', 'opus']), 'opus');
  assert.equal(guard.modelFromArgv(['claude', '--model=opus']), 'opus');
  assert.equal(guard.modelFromArgv(['claude', '--model', 'opus', '--model=claude-haiku-5-5']), 'claude-haiku-5-5', 'the last one wins');
  assert.equal(guard.modelFromArgv(['claude', '--model=claude-haiku-5-5', '--model', 'opus']), 'opus');
  assert.equal(guard.modelFromArgv(['claude', '--model']), '', 'a flag with nothing after it');
  assert.equal(guard.modelFromArgv(['claude', '--model', '']), '', 'or an empty value');
  assert.equal(guard.modelFromArgv(['claude', '--model', 'opus', '--model=']), '', 'an empty --model= is the last word');
});

test('install keeps existing hooks, puts the guard first, and is idempotent', () => {
  const home = tempHome({
    model: 'opus[1m]',
    // someone's own hook beside an older guard, in one group
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node /old/claude-spend-guard.js' }, { type: 'command', command: 'node voice-card.js' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'node voice-gate.js' }] }] },
  });
  const env = { HOME: home };
  const file = path.join(home, '.claude', 'settings.json');
  fs.renameSync(file, path.join(home, 'dotfile.json'));
  fs.chmodSync(path.join(home, 'dotfile.json'), 0o600);
  fs.symlinkSync(path.join(home, 'dotfile.json'), file);
  guard.installGuard({ env });
  assert.ok(fs.lstatSync(file).isSymbolicLink(), 'a linked settings file stays a link');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'and stays private');
  const status = guard.installGuard({ env });
  assert.equal(status.installed, true);
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const ups = settings.hooks.UserPromptSubmit;
  assert.equal(ups.length, 2);
  assert.match(ups[0].hooks[0].command, /claude-spend-guard\.js$/);
  assert.equal(ups[1].hooks[0].command, 'node voice-card.js');
  assert.equal(settings.hooks.Stop[0].hooks[0].command, 'node voice-gate.js');
  assert.equal(settings.model, 'opus[1m]');
  assert.ok(fs.existsSync(path.join(home, '.claude', 'hooks', 'claude-spend-guard.js')));

  const after = guard.uninstallGuard({ env });
  assert.equal(after.installed, false);
  const restored = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(restored.hooks.UserPromptSubmit, [{ hooks: [{ type: 'command', command: 'node voice-card.js' }] }]);
});

test('install refuses to overwrite settings it cannot parse', () => {
  const home = tempHome();
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{ not json');
  assert.throws(() => guard.installGuard({ env: { HOME: home } }));
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), '{ not json');
});

test('unattendedStop: null when a run may start, else the plain reason, and asking writes nothing to the ledger', () => {
  const home = tempHome();
  const planEnv = { HOME: home };
  const env = (extra = {}) => ({ HOME: home, ...METERED, ...extra });
  // On the plan login nothing is stopped: the fleet may pick a Claude builder on any model.
  assert.equal(guard.unattendedStop({ model: 'claude-opus-5-5', env: planEnv }), null);
  assert.equal(guard.unattendedStop({ model: '', env: planEnv }), null, 'the account default too');
  assert.equal(guard.unattendedStop({ model: 'claude-haiku-5-5', env: env() }), null);
  assert.deepEqual(guard.unattendedStop({ model: 'claude-opus-5-5', env: env() }), {
    reason: 'paid_model',
    model: 'claude-opus-5-5',
    why: 'paid model claude-opus-5-5 on a metered route, no spend approval',
  });
  assert.equal(guard.unattendedStop({ model: 'claude-opus-5-5', env: env({ ATRIS_CLAUDE_SPEND_OK: 'claude-opus-5-5' }) }), null, 'a yes for that model lets it run');
  assert.equal(guard.unattendedStop({ model: 'claude-opus-5-5', env: env({ ATRIS_CLAUDE_SPEND_OK: 'claude-fable-5-1' }) }).reason, 'paid_model', 'a yes for another model does not');

  const keyed = guard.unattendedStop({ model: 'claude-haiku-5-5', env: env({ ANTHROPIC_API_KEY: 'sk-test-not-real' }) });
  assert.deepEqual(keyed, { reason: 'paid_key', model: 'claude-haiku-5-5', why: 'a pay-per-use Claude key is set' });
  assert.equal(guard.unattendedStop({ model: 'claude-haiku-5-5', env: env({ ANTHROPIC_API_KEY: 'sk-test-not-real', ATRIS_CLAUDE_KEY_OK: '1' }) }), null);

  // Asking is not a block: neither the stops nor the yeses above reached the guard's ledger.
  assert.equal(fs.existsSync(guard.ledgerPath(env())), false);
});

// A caller that asks about a run that has not started has no settings file to read: that file belongs to the home the
// run will get, which the caller may not know. With no model, the answer is ANTHROPIC_MODEL in the environment it was
// given, else the paid default. The hook itself still reads the settings of the run it stops.
test('unattendedStop: with no model it asks about ANTHROPIC_MODEL in the environment given, else the paid default, and reads no settings file', () => {
  const settingsSayHaiku = tempHome({ model: 'claude-haiku-5-5' });
  const env = (extra = {}) => ({ HOME: settingsSayHaiku, ...METERED, ...extra });

  // The run's own environment names Haiku, so that is the model.
  assert.equal(guard.unattendedStop({ model: '', env: env({ ANTHROPIC_MODEL: 'claude-haiku-5-5' }) }), null);
  assert.equal(guard.unattendedStop({ env: env({ ANTHROPIC_MODEL: ' claude-haiku-5-5 ' }) }), null, 'no model at all is no model');
  // Nothing in the environment: the paid default, although the settings of the home it was given say Haiku.
  assert.deepEqual(guard.unattendedStop({ model: '', env: env() }), { reason: 'paid_model', model: 'default', why: 'paid model default on a metered route, no spend approval' });
  assert.deepEqual(guard.unattendedStop({ model: '   ', env: env({ ANTHROPIC_MODEL: '' }) }), { reason: 'paid_model', model: 'default', why: 'paid model default on a metered route, no spend approval' });
  // The hook, which stops a run that has a home, does read those settings; asking does not.
  assert.equal(guard.checkClaudeSpend({ model: '', env: env() }).ok, true, 'the hook reads settings.json');
  assert.equal(guard.checkClaudeSpend({ model: '', env: env() }).model, 'claude-haiku-5-5');
  // And what the settings say is never a yes for a paid model either.
  const settingsSayOpus = tempHome({ model: 'claude-opus-5-5' });
  assert.equal(guard.unattendedStop({ model: '', env: { HOME: settingsSayOpus, ...METERED, ANTHROPIC_MODEL: 'claude-haiku-5-5' } }), null, 'the environment comes first, as it does for the hook');
  // Nor is a metered route read from a settings file: asking judges the environment it was given.
  const settingsSayMetered = tempHome({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example' } });
  assert.equal(guard.unattendedStop({ model: 'claude-opus-5-5', env: { HOME: settingsSayMetered } }), null);
  assert.equal(guard.checkClaudeSpend({ model: 'claude-opus-5-5', env: { HOME: settingsSayMetered } }).ok, false, 'the hook reads it');
  // A paid model in the environment is that model.
  assert.equal(guard.unattendedStop({ env: env({ ANTHROPIC_MODEL: 'claude-opus-5-5' }) }).model, 'claude-opus-5-5');
  assert.equal(guard.unattendedStop({ env: env({ ANTHROPIC_MODEL: 'claude-opus-5-5', ATRIS_CLAUDE_SPEND_OK: 'claude-opus-5-5' }) }), null);
  // The paid default is approved by naming it, as for the hook.
  assert.equal(guard.unattendedStop({ model: 'default', env: env({ ATRIS_CLAUDE_SPEND_OK: 'default' }) }), null);
  assert.equal(guard.unattendedStop({ model: '', env: env({ ATRIS_CLAUDE_SPEND_OK: 'default' }) }), null);
  assert.equal(guard.unattendedStop({ model: '', env: env({ ATRIS_CLAUDE_SPEND_OK: 'claude-opus-5-5' }) }).model, 'default');
  // A model that is given wins over the environment's, as --model wins over ANTHROPIC_MODEL.
  assert.equal(guard.unattendedStop({ model: 'claude-haiku-5-5', env: env({ ANTHROPIC_MODEL: 'claude-opus-5-5' }) }), null);
  assert.equal(guard.unattendedStop({ model: 'claude-opus-5-5', env: env({ ANTHROPIC_MODEL: 'claude-haiku-5-5' }) }).model, 'claude-opus-5-5');
});

test('unattendedStop: a bare model name is judged through the remap the run\'s environment has, whichever way the name arrives', () => {
  const REMAP = { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-5' };
  const env = (extra = {}) => ({ HOME: tempHome(), ...METERED, ...extra });
  // --model haiku: free, until the environment maps haiku to a paid model.
  assert.equal(guard.unattendedStop({ model: 'haiku', env: env() }), null);
  assert.deepEqual(guard.unattendedStop({ model: 'haiku', env: env(REMAP) }), { reason: 'paid_model', model: 'claude-opus-5-5', why: 'paid model claude-opus-5-5 on a metered route, no spend approval' });
  // The same name from ANTHROPIC_MODEL, when there is no --model.
  assert.equal(guard.unattendedStop({ model: '', env: env({ ANTHROPIC_MODEL: 'haiku' }) }), null);
  assert.equal(guard.unattendedStop({ model: '', env: env({ ANTHROPIC_MODEL: 'haiku', ...REMAP }) }).model, 'claude-opus-5-5');
  // The other names the program takes.
  assert.equal(guard.unattendedStop({ model: 'haiku', env: env({ ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5' }) }), null, 'a remap to another cheap model is still cheap');
  assert.equal(guard.unattendedStop({ model: 'sonnet', env: env({ ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-haiku-5-5' }) }), null);
  assert.equal(guard.unattendedStop({ model: 'sonnet', env: env() }).model, 'sonnet');
  // The yes is for the model it maps to.
  assert.equal(guard.unattendedStop({ model: 'haiku', env: env({ ...REMAP, ATRIS_CLAUDE_SPEND_OK: 'claude-opus-5-5' }) }), null);
});

// 2026-11-14: three Opus workers on a Max plan with extra usage off were
// blocked as paid. 2026-12-01: so was every subscription whose account record
// was a week old, undated, on a team plan, or had extra usage on. The account
// record is no longer read: the plan login starts, and only a metered route,
// named by the run's environment or its settings, needs the yes.
function planHome(account) {
  const dir = tempHome();
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: account }));
  return dir;
}
const maxPlan = (extra = {}) => ({ organizationType: 'claude_max', billingType: 'stripe_subscription', hasExtraUsageEnabled: false, profileFetchedAt: Date.now() - 60000, ...extra });

test('a subscription starts unattended opus whatever its account record says', () => {
  const accounts = {
    'max': maxPlan(),
    'pro': maxPlan({ organizationType: 'claude_pro' }),
    'team': maxPlan({ organizationType: 'claude_team' }),
    'extra usage on': maxPlan({ hasExtraUsageEnabled: true }),
    'extra usage unknown': maxPlan({ hasExtraUsageEnabled: undefined }),
    'a stale account record': maxPlan({ profileFetchedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }),
    'an undated account record': maxPlan({ profileFetchedAt: undefined }),
    'no plan named': maxPlan({ organizationType: undefined }),
  };
  for (const [label, account] of Object.entries(accounts)) {
    const env = { HOME: planHome(account) };
    const r = guard.checkClaudeSpend({ model: 'opus', job: 'worker', env, checkKey: true });
    assert.equal(r.ok, true, label);
    assert.equal(r.reason, 'plan_login', label);
    assert.equal(guard.hookDecision({ argv: ['claude', '--model', 'opus', '-p', 'x'], env }).block, false, label);
  }
});

test('a metered route still needs the yes, wherever it is named', () => {
  const verdict = (env = {}, settings) => guard.checkClaudeSpend({ model: 'opus', env: { HOME: tempHome(settings), ...env }, checkKey: true });
  assert.equal(verdict({ ANTHROPIC_API_KEY: 'k' }).reason, 'paid_key', 'a pay-per-use key');
  assert.equal(verdict({ ANTHROPIC_AUTH_TOKEN: 'k' }).reason, 'paid_key', 'a bearer token');
  for (const name of ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    const r = verdict({ [name]: '1' });
    assert.equal(r.ok, false, name);
    assert.equal(r.reason, 'paid_model', name);
    assert.equal(r.route, name);
    assert.equal(verdict({ [name]: '1', ATRIS_CLAUDE_SPEND_OK: 'opus' }).ok, true, `${name} with the yes`);
    assert.equal(guard.checkClaudeSpend({ model: 'claude-haiku-5-5', env: { HOME: tempHome(), [name]: '1' }, checkKey: true }).ok, true, `${name} on haiku`);
    // The same switch in the run's settings.json.
    const inSettings = verdict({}, { env: { [name]: '1' } });
    assert.equal(inSettings.ok, false, `${name} in settings`);
    assert.equal(inSettings.route, `${name} in settings.json`);
  }
  // A key the settings carry, or a helper that mints one: with no key check, a paid model still needs the yes.
  assert.equal(verdict({}, { env: { ANTHROPIC_API_KEY: 'k' } }).ok, false, 'a key in settings');
  const helper = verdict({}, { apiKeyHelper: '/bin/mint-key' });
  assert.equal(helper.ok, false, 'a key helper');
  assert.doesNotMatch(helper.message, /mint-key/);
  // Settings that say nothing about billing, or cannot be read, are the plan login.
  assert.equal(verdict({}, { model: 'opus', env: { DISABLE_AUTOUPDATER: '1' } }).reason, 'plan_login');
  const broken = tempHome();
  fs.mkdirSync(path.join(broken, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(broken, '.claude', 'settings.json'), '{ not json');
  assert.equal(guard.checkClaudeSpend({ model: 'opus', env: { HOME: broken } }).reason, 'plan_login', 'unreadable settings never stop a subscription');
});

test('CLAUDE_CONFIG_DIR points at the settings the run uses', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-guard-config-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'claude-haiku-5-5', env: { CLAUDE_CODE_USE_BEDROCK: '1' } }));
  const meteredHome = tempHome({ env: { CLAUDE_CODE_USE_BEDROCK: '1' } });
  assert.equal(guard.checkClaudeSpend({ model: 'opus', env: { HOME: tempHome(), CLAUDE_CONFIG_DIR: dir } }).ok, false);
  assert.equal(guard.checkClaudeSpend({ model: '', env: { HOME: tempHome({ model: 'opus' }), CLAUDE_CONFIG_DIR: dir } }).model, 'claude-haiku-5-5');
  assert.equal(guard.checkClaudeSpend({ model: 'opus', env: { HOME: meteredHome, CLAUDE_CONFIG_DIR: tempHome() } }).reason, 'plan_login', 'the run reads its own config folder, not the home one');
});
