const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createTaskHelpFixture } = require('./helpers/task-help-fixture');
const path = require('node:path');

const {
  earnedUsd,
  renderCard,
  renderPageSection,
  renderEmailLine,
  renderMorningCardRow,
} = require('../lib/receipt-block');
const { renderDefaultNow } = require('../commands/now');

function fixtureReceipt(overrides = {}) {
  return {
    schema: 'atris.mission_receipt.v1',
    mission_id: 'mission-receipt-block',
    objective: 'Receipt block proof',
    owner: 'codex',
    at: '2026-07-09T15:30:00.000Z',
    verifier: 'node --test test/receipt-block.test.js',
    result: {
      kind: 'mission_tick',
      tick_count: 1,
      tick: {
        status: 'ran',
        tick_index: 3,
        summary: 'Receipt block renders the proof once.',
      },
      verifier_result: {
        passed: true,
        command: 'node --test test/receipt-block.test.js',
      },
      worktree: {
        new_since_baseline_count: 4,
      },
      landing: {
        schema: 'atris.result_landing.v1',
        status: 'proof_ready',
        changed: 'Receipt block renders the proof once.',
        checked: 'Behavior checks passed.',
        next: 'Ship the receipt block.',
      },
    },
    ...overrides,
  };
}

const { makeTempDir: makeFixtureDir, cleanupTempDir: cleanup } = createTaskHelpFixture('atris-receipt-block-test-');
const makeTempDir = () => makeFixtureDir();

test('receipt block renders all four surfaces deterministically', () => {
  const receipt = fixtureReceipt();

  assert.deepEqual(renderCard(receipt), {
    kind: 'statement',
    headline: 'Receipt block renders the proof once.',
    text: 'Receipt block renders the proof once.',
    kicker: 'mission receipt',
    sub: 'Check it: behavior checks passed',
    brand: 'atris',
    size: 'og',
    theme: 'atris',
  });
  assert.equal(renderPageSection(receipt), [
    '## mission receipt',
    '',
    'Receipt block renders the proof once.',
    'Check it: behavior checks passed.',
    'Next: Ship the receipt block.',
    '',
    'details: 4 changed files; status proof_ready; mission mission-receipt-block',
  ].join('\n'));
  assert.equal(
    renderEmailLine(receipt),
    'Receipt block renders the proof once. Check it: behavior checks passed.',
  );
  assert.equal(
    renderMorningCardRow(receipt),
    '- Receipt block renders the proof once. Check it: behavior checks passed',
  );
});

test('morning row closes long mission text without ellipsis fragments', () => {
  const receipt = fixtureReceipt();
  receipt.result.landing.changed = 'Ready-mission proof, historical digest landings, stale-work actions, and freshness counts now agree in plain language, so live operator surfaces no longer contradict themselves.';
  const row = renderMorningCardRow(receipt);
  assert.doesNotMatch(row, /\.\.\.|…/);
  assert.doesNotMatch(row, /\b(?:and|or|but|with|to|for|from|by|the|a|an)$/);
  assert.match(row, /so live operator surfaces no longer contradict themselves/);

  receipt.result.landing.changed = 'Task landing validation now rejects dangling as-exists grammar while recognizing reduced risk as a real consequence, so clear actions pass.';
  const adjectiveBoundary = renderMorningCardRow(receipt);
  assert.match(adjectiveBoundary, /real consequence/);
  assert.doesNotMatch(adjectiveBoundary, /as a real;/);
});

test('mission proof renders as a direct passed fact instead of first-person process', () => {
  const receipt = fixtureReceipt();
  receipt.result.landing.checked = 'I ran the behavior checks.';

  assert.equal(
    renderEmailLine(receipt),
    'Receipt block renders the proof once. Check it: the behavior checks passed.',
  );
  assert.doesNotMatch(renderMorningCardRow(receipt), /\bi ran\b/i);
});

test('a link wins the check line and stays bare so it copies clean', () => {
  const receipt = fixtureReceipt();
  receipt.result.landing.checked = 'Live at https://github.com/atris/atrisos-web/pull/412 now.';
  assert.equal(
    renderEmailLine(receipt),
    'Receipt block renders the proof once. Check it: https://github.com/atris/atrisos-web/pull/412',
  );

  const explicit = fixtureReceipt();
  explicit.result.landing.link = 'https://snowpine.atris.ai/book';
  assert.match(renderPageSection(explicit), /^Check it: https:\/\/snowpine\.atris\.ai\/book$/m);
  assert.equal(renderCard(explicit).sub, 'Check it: https://snowpine.atris.ai/book');
});

test('receipt surface never leads with machinery words', () => {
  const receipt = fixtureReceipt();
  delete receipt.result.landing.checked;
  delete receipt.result.landing.tested;
  const surfaces = [renderEmailLine(receipt), renderMorningCardRow(receipt), renderCard(receipt).sub];
  for (const line of surfaces) {
    assert.doesNotMatch(line, /verifier|receipt says|receipt is present|we know because|task_id|tick\b/i);
  }
  // With only a verifier result, the check names the command that passed, in plain words.
  assert.equal(
    renderEmailLine(receipt),
    'Receipt block renders the proof once. Check it: node --test test/receipt-block.test.js passed.',
  );

  const bare = { objective: 'Login now blocks anyone without an invite', result: { passed: true } };
  assert.equal(renderEmailLine(bare), 'Login now blocks anyone without an invite. Check it: the checks passed.');
  assert.equal(renderEmailLine({ objective: 'Nothing checked', result: {} }), 'Nothing checked.');
});

test('morning card shows mission receipt rows through the receipt block renderer', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'MAP.md'), '# demo map\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'atris', 'TODO.md'), '# todo\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'atris', 'runs', 'mission-receipt-block.json'),
      JSON.stringify(fixtureReceipt({ at: new Date().toISOString() }), null, 2),
      'utf8',
    );

    const content = renderDefaultNow(dir);

    assert.match(
      content,
      /- Receipt block renders the proof once\. Check it: behavior checks passed/,
    );
    assert.match(content, /Completed receipts today: 1/);
  } finally {
    cleanup(dir);
  }
});

test('a receipt can carry the dollars it made, and the details line shows it', () => {
  const receipt = fixtureReceipt();
  assert.equal(earnedUsd(receipt), 0);
  assert.doesNotMatch(renderPageSection(receipt), /earned/);

  receipt.result.landing.earned_usd = '12000';
  assert.equal(earnedUsd(receipt), 12000);
  assert.match(renderPageSection(receipt), /^details: .*; earned \$12,000; mission mission-receipt-block$/m);

  receipt.result.landing.earned_usd = 4500.5;
  assert.match(renderPageSection(receipt), /earned \$4,500\.50/);

  // Junk and negatives never move the number, and never reach the surface.
  for (const junk of ['lots', -40, null, '']) {
    receipt.result.landing.earned_usd = junk;
    assert.equal(earnedUsd(receipt), 0);
    assert.doesNotMatch(renderEmailLine(receipt), /earned|\$/);
  }

  // result.earned_usd works when the landing has none.
  delete receipt.result.landing.earned_usd;
  receipt.result.earned_usd = 250;
  assert.equal(earnedUsd(receipt), 250);
});

test('earned_usd counts only real numbers and plain decimal strings', () => {
  const receipt = fixtureReceipt();
  // Number() alone would read each of these as dollars; none may count.
  for (const junk of [true, [5], '0x10', '1e3', NaN, -40]) {
    receipt.result.landing.earned_usd = junk;
    assert.equal(earnedUsd(receipt), 0);
    assert.doesNotMatch(renderPageSection(receipt), /earned|\$/);
  }

  receipt.result.landing.earned_usd = '12.50';
  assert.equal(earnedUsd(receipt), 12.5);
  assert.match(renderPageSection(receipt), /earned \$12\.50/);

  receipt.result.landing.earned_usd = ' 42 ';
  assert.equal(earnedUsd(receipt), 42);
});

test('a link only this machine can open never becomes the check line', () => {
  for (const local of [
    'http://localhost:3000/health',
    'http://127.0.0.1:8080/status',
    'http://[::1]:3000/',
    'http://0.0.0.0:9090/',
    'http://printer.local/status',
  ]) {
    const receipt = fixtureReceipt();
    receipt.result.landing.link = local;
    const line = renderEmailLine(receipt);
    assert.match(line, /Check it: behavior checks passed\./);
    assert.doesNotMatch(line, /localhost|127\.0\.0\.1|::1|0\.0\.0\.0|\.local/);
  }

  // A local URL inside checked text reads as a plain sentence, not a bare link.
  const prose = fixtureReceipt();
  prose.result.landing.checked = 'Health probe at http://localhost:3000/health returned ok';
  assert.match(
    renderEmailLine(prose),
    /Check it: health probe at http:\/\/localhost:3000\/health returned ok\./,
  );
  assert.doesNotMatch(renderEmailLine(prose), /Check it: http:\/\/localhost/);

  // When the whole checked note is a local URL, the verifier line speaks.
  const bareLocal = fixtureReceipt();
  bareLocal.result.landing.checked = 'http://localhost:3000/health';
  const bareLine = renderEmailLine(bareLocal);
  assert.match(bareLine, /Check it: node --test test\/receipt-block\.test\.js passed\./);
  assert.doesNotMatch(bareLine, /localhost/);

  // A public URL later in the same text still wins over a local one.
  const mixed = fixtureReceipt();
  mixed.result.landing.checked = 'Probe ran on http://localhost:3000 then shipped to https://atris.ai/proof';
  assert.match(renderEmailLine(mixed), /Check it: https:\/\/atris\.ai\/proof$/);
});

test('no receipt surface turns a failed, forced or missing check into a pass', () => {
  for (const kind of ['failed', 'nested', 'forced', 'unknown']) {
    const receipt = fixtureReceipt();
    receipt.result.landing.checked = 'I ran the behavior checks.';
    if (kind === 'failed') receipt.result.passed = false;
    if (kind === 'nested') receipt.result.verifier_result.passed = false;
    if (kind === 'forced') receipt.completion_gate = { forced: true };
    if (kind === 'unknown') delete receipt.result.verifier_result;
    for (const text of [renderCard(receipt).sub, renderPageSection(receipt),
      renderEmailLine(receipt), renderMorningCardRow(receipt)]) {
      assert.doesNotMatch(text, /passed|proof_ready/i);
      assert.match(text, kind === 'forced' ? /override/i : kind === 'unknown' ? /unverified/i : /failed/i);
    }
  }
});

test('a public link cannot hide failure on a receipt', () => {
  const receipt = fixtureReceipt();
  receipt.result.passed = false;
  receipt.result.landing.checked = 'Live at https://example.com/feature';
  assert.match(renderCard(receipt).sub, /failed/i);
  assert.match(renderEmailLine(receipt), /failed/i);
});

test('morning recap keeps failed attempts visible without adding to completions', () => {
  const dir = makeTempDir();
  try {
    const runs = path.join(dir, 'atris', 'runs');
    fs.mkdirSync(runs, { recursive: true });
    for (const passed of [true, false]) {
      const receipt = fixtureReceipt({ at: new Date().toISOString() });
      receipt.result.passed = passed;
      fs.writeFileSync(path.join(runs, 'mission-' + passed + '.json'), JSON.stringify(receipt));
    }
    const content = renderDefaultNow(dir);
    assert.match(content, /Completed receipts today: 1/);
    assert.match(content, /checks failed/);
    assert.match(content, /behavior checks passed/);
  } finally { cleanup(dir); }
});
