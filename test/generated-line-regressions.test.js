'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// The shortest generated mutation-line regressions run together here. Each block is
// one former one-file regression: same assertions, without a Node process per file.

// ---- test/activity-stream--mut-L53-7.test.js ----
{
const { normalizeScorecard } = require('../lib/activity-stream');

test('scorecard kind prefers source, then member, then tick', () => {
  assert.equal(normalizeScorecard({ source: 'review', member: 'builder' }).kind, 'review');
  assert.equal(normalizeScorecard({ source: 'review' }).kind, 'review');
  assert.equal(normalizeScorecard({ member: 'builder' }).kind, 'builder');
  assert.equal(normalizeScorecard({}).kind, 'tick');
});
}

// ---- test/activity-stream--mut-L65-7.test.js ----
{
const { normalizeTaskEpisode } = require('../lib/activity-stream');

test('task episode detail preserves the explicit action over the state status', () => {
  const event = normalizeTaskEpisode({
    action: 'reviewed',
    state: { title: 'fix bug', status: 'review' },
  });

  assert.equal(event.detail, 'reviewed');
});
}

// ---- test/activity-stream--mut-L73-5.test.js ----
{
const { normalizeTaskEpisode } = require('../lib/activity-stream');

test('a zero reward preserves the review status of a task episode', () => {
  const event = normalizeTaskEpisode({
    reward: 0,
    state: { title: 'Ready for review', status: 'review' },
  });

  assert.equal(event.status, 'review');
});
}

// ---- test/activity-stream--mut-L95-7.test.js ----
{
const { buildActivityStream } = require('../lib/activity-stream');

test('mission events retain their supplied type in the feed', () => {
  const events = buildActivityStream({
    missionEvents: [{ type: 'failed', ts: '2026-06-16T10:00:00Z' }],
  });

  assert.strictEqual(events[0].kind, 'failed');
});
}

// ---- test/agent-client-cmd--mut-L38-3.test.js ----
{
const { parseAgentClientArgs } = require('../commands/agent-client');

test('create rejects a zero token lifetime', () => {
  const result = parseAgentClientArgs([
    'create', '--name', 'bot', '--scopes', 'mcp:read', '--ttl', '0',
  ]);

  assert.match(result.error || '', /positive/);
});
}

// ---- test/agent-spawn-cmd--mut-L62-6.test.js ----
{
const { parseSpawnArgs } = require('../commands/agent-spawn');

test('omitting the engine flag keeps the manual engine default', () => {
  const options = parseSpawnArgs(['codex', '--task', 'Review the changes']);
  assert.strictEqual(options.engine, 'manual');
});
}

// ---- test/api-key-cmd--mut-L30-5.test.js ----
{
const { parseApiKeyArgs } = require('../commands/api-key');

test('parseApiKeyArgs does not iterate past the end of args', () => {
  const result = parseApiKeyArgs(['list']);
  assert.deepStrictEqual(result, {
    action: 'list',
    id: '',
    name: 'cli',
    cap: null,
  });
});
}

// ---- test/auto-lessons--mut-L39-3.test.js ----
{
const { lessonSlug } = require('../lib/auto-lessons');

test('lessonSlug keeps a slug that is exactly 80 characters', () => {
  const slug = 'a'.repeat(80);
  assert.strictEqual(lessonSlug(slug), slug);
});
}

// ---- test/avail-cmd--mut-L69-7.test.js ----
{
const { parseTimeToDecimal } = require('../commands/avail');

test('rejects a 24-hour time whose hour exceeds 23', () => {
  assert.throws(() => parseTimeToDecimal('24:00'), /invalid time/i);
});
}

// ---- test/avail-cmd--mut-L92-7.test.js ----
{
const { parseDaysArg } = require('../commands/avail');

test('weekends selects Saturday and Sunday', () => {
  let days;
  try {
    days = parseDaysArg('weekends');
  } catch {
    // Rejected input leaves no selected days.
  }
  assert.strictEqual(days?.join(','), '5,6');
});
}

// ---- test/ax-auto-lane--mut-L71-9.test.js ----
{
const { pickLane } = require('../lib/ax-auto-lane');

test('a short lookup skips an override requiring longer input', () => {
  const result = pickLane('what is gravity?', {
    overrides: [{
      id: 'long-only',
      test: { minChars: 100 },
      lane: 'max',
      reason: 'long input.',
    }],
  });

  assert.strictEqual(result.lane, 'fast');
});
}

// ---- test/business-sync-cmd--mut-L33-1.test.js ----
{
const { parseBusinessSyncArgs } = require('../commands/business-sync');

test('positional resolve uses the following word as the resolution choice', () => {
  const options = parseBusinessSyncArgs(['resolve', 'cloud']);

  assert.equal(options.resolve, 'cloud');
});
}

// ---- test/business-sync-cmd--mut-L693-6.test.js ----
{
const { safeLineMerge } = require('../commands/business-sync');

test('merge refuses identical replacements covering different overlapping spans', () => {
  // Local replaces two lines; cloud replaces just the first with the same text.
  // Their starts match, but accepting either edit would discard the other intent.
  const result = safeLineMerge(
    'old heading\nkeep this note\nfooter\n',
    'new heading\nfooter\n',
    'new heading\nkeep this note\nfooter\n'
  );

  assert.strictEqual(result.ok, false);
});
}

// ---- test/business-sync-cmd--mut-L700-6.test.js ----
{
const { safeLineMerge } = require('../commands/business-sync');

test('non overlapping line insertions merge cleanly', () => {
  const base = 'a\nb\nc';
  const local = 'x\na\nb\nc';
  const remote = 'a\nb\nc\ny';

  const result = safeLineMerge(base, local, remote);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.content, 'x\na\nb\nc\ny');
});
}

// ---- test/business-sync-cmd--mut-L744-10.test.js ----
{
const { safeMarkdownMerge } = require('../commands/business-sync');

test('conflicting insertions before a heading identify the section to review', () => {
  const base = '# Guide\n\n## Sales\n\nOld sales.\n\n## Support\n\nOld support.\n';
  const local = base.replace('## Sales', 'New note.\n## Sales');
  const remote = base.replace('## Sales', 'Cloud note.\n## Sales');

  assert.match(safeMarkdownMerge(base, local, remote).reason, /sales/i);
});
}

// ---- test/business-target--mut-L103-0.test.js ----
{
const { errorText } = require('../lib/business-target');

test('errorText explains a 404 response without backend detail', () => {
  assert.equal(
    errorText({ status: 404, data: {} }),
    'backend rolling out, try again shortly'
  );
});
}

// ---- test/campaign-holdout--mut-L58-2.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scrub } = require('../lib/campaign-holdout');

test('scrub masks trimmed held-out lines of exactly four characters', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-holdout-boundary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'holdout.txt');
  fs.writeFileSync(file, '  abcd  \nabc\n');

  assert.equal(scrub('judge: abcd, abc, abcd', file), 'judge: [held out], abc, [held out]');
});
}

// ---- test/campaign-lanes--mut-L26-6.test.js ----
{
const { approvedLanes } = require('../lib/campaign-lanes');

test('an opened ask without data grants no lane approval', () => {
  assert.deepEqual(approvedLanes([{ type: 'ask_opened' }]), new Set());
});
}

// ---- test/campaign-new--mut-L92-6.test.js ----
{
const { parseDraft } = require('../lib/campaign-new');

test('a draft without a title uses an empty title', () => {
  const draft = parseDraft(JSON.stringify({ judge_script: 'exit 1', seats: [] }), []);
  assert.strictEqual(draft.title, '');
});
}

// ---- test/campaign-schema--mut-L79-0.test.js ----
{
const { validateCampaign } = require('../lib/campaign-schema');

test('a member seat may omit its optional role', () => {
  const result = validateCampaign({
    title: 'Ship the release',
    judge: 'node --test',
    budget: 10,
    seats: [{ member: 'builder' }],
  });

  assert.strictEqual(result.ok, true);
});
}

// ---- test/card--mut-L51-7.test.js ----
{
const { buildCard } = require('../lib/card');

test('a supplied release version is visible on the card', () => {
  const card = buildCard({ headline: 'Release ready', version: 'v7.3.1' });
  assert.ok(card.html.includes('v7.3.1'), 'the rendered card shows the supplied version');
});
}

// ---- test/clarity-cmd--mut-L22-6.test.js ----
{
const { parseSets } = require('../commands/clarity');

test('parseSets ignores assignments without --set and keeps explicit assignments', () => {
  assert.deepEqual(
    parseSets(['--unrelated', 'voice=plain', '--set', 'focus=ship']),
    { focus: 'ship' },
  );
});
}

// ---- test/conductor-artifacts--mut-L24-7.test.js ----
{
const { isConductorArtifact } = require('../lib/conductor-artifacts');

test('recognizes a conductor run output as an artifact', () => {
  assert.strictEqual(isConductorArtifact('atris/runs/example.json'), true);
});
}

// ---- test/config-guard--mut-L36-9.test.js ----
{
const { plantsPersistence } = require('../lib/config-guard');

test('empty content does not plant persistence', () => {
  assert.equal(plantsPersistence(''), false);
});
}

// ---- test/config-guard--mut-L47-9.test.js ----
{
const { isClaudeSettingsPath } = require('../lib/config-guard');

test('blank and non-string values are not Claude settings paths', () => {
  for (const value of [undefined, null, false, 0, {}, [], '', ' \t\n']) {
    assert.equal(isClaudeSettingsPath(value), false);
  }
});
}

// ---- test/config-guard--mut-L65-9.test.js ----
{
const { commandMentionsClaudeSettings, enforceConfigGuard } = require('../lib/config-guard');

test('a whitespace-only Bash command does not mention Claude settings and is allowed', () => {
  const command = ' \t\n\r ';

  assert.equal(commandMentionsClaudeSettings(command), false);
  assert.deepEqual(enforceConfigGuard({
    tool_name: 'Bash',
    tool_input: { command },
  }), { allowed: true });
});
}

// ---- test/context-gatherer--mut-L54-7.test.js ----
{
const { isFlagLikeAnswer } = require('../lib/context-gatherer');

test('multiple flag-like tokens including bare help are a flag-like answer', () => {
  assert.strictEqual(isFlagLikeAnswer('--json help'), true);
});
}

// ---- test/deck-compose--mut-L114-6.test.js ----
{
const { composeSpec } = require('../lib/deck-compose');

test('composeSpec uses the opening statement support as the cover subtitle', () => {
  const spec = composeSpec('# A clear title\n\nSupporting detail.');

  assert.deepEqual(spec.slides[0], {
    type: 'lede',
    headline: 'A clear title',
    dek: 'Supporting detail.',
  });
});
}

// ---- test/deck-compose--mut-L79-7.test.js ----
{
const { classify } = require('../lib/deck-compose');

test('a section with only a heading preserves its statement text', () => {
  const heading = 'Own your intelligence stack';
  const result = classify(heading, []);
  assert.strictEqual(result.text, heading);
});
}

// ---- test/deck-from-md--mut-L70-7.test.js ----
{
const { parseMarkdownToSpec } = require('../lib/deck-from-md');

test('uses the front matter accent when no accent option is supplied', () => {
  const spec = parseMarkdownToSpec('---\naccent: !\n---\n# Hello\n');

  assert.equal(spec.brand.accent, '!');
});
}

// ---- test/deck-from-md--mut-L89-6.test.js ----
{
const { parseMarkdownToSpec } = require('../lib/deck-from-md');

test('a document starting with H2 keeps its opening section as a statement', () => {
  const spec = parseMarkdownToSpec('## Project progress\n\nThe rollout is underway.\n');

  assert.strictEqual(spec.slides[0].type, 'statement');
});
}

// ---- test/deck-from-md--mut-L99-2.test.js ----
{
const { parseMarkdownToSpec } = require('../lib/deck-from-md');

test('a section with exactly two short bullets becomes a columns slide', () => {
  const spec = parseMarkdownToSpec([
    '# Product overview',
    '',
    '## Benefits',
    '',
    '- Fast: ship changes quickly',
    '- Clear: understand every update',
  ].join('\n'));

  assert.strictEqual(spec.slides[1].type, 'columns');
});
}

// ---- test/deck-layout--mut-L127-0.test.js ----
{
const { planLayout } = require('../lib/deck-layout');

test('stack items preserve string layer titles', () => {
  const [slide] = planLayout([
    { kind: 'stack', items: ['Draft'] },
  ], { style: 'dense' });

  assert.strictEqual(slide.layers[0].title, 'Draft');
});
}

// ---- test/deck-layout--mut-L131-7.test.js ----
{
const { planLayout } = require('../lib/deck-layout');

test('chip sections preserve the supplied chip text', () => {
  const [slide] = planLayout([
    { kind: 'chips', heading: 'Supported formats', chips: ['PDF', 'HTML'] },
  ], { style: 'dense' });

  assert.strictEqual(slide.chips[0], 'PDF');
});
}

// ---- test/deck-layout--mut-L73-6.test.js ----
{
const { planLayout } = require('../lib/deck-layout');

test('incomplete side does not convert to items', () => {
  const [slide] = planLayout([
    { kind: 'bullets', heading: 'Overview', left: { label: 'Old', items: ['a'] } },
  ]);
  assert.equal(slide.type, 'statement');
});
}

// ---- test/deck-layout--mut-L86-7.test.js ----
{
const { planLayout } = require('../lib/deck-layout');

test('narrative comparison preserves the left column label', () => {
  const [slide] = planLayout([{
    kind: 'compare',
    left: { label: 'Manual review', items: ['Read each submission'] },
    right: { label: 'Automatic review', items: ['Check submissions together'] },
  }], { style: 'narrative' });

  assert.strictEqual(slide.columns[0].h, 'Manual review');
});
}

// ---- test/deck-layout--mut-L91-0.test.js ----
{
const { planLayout } = require('../lib/deck-layout');

test('columns retain headings from string items and text items', () => {
  const [slide] = planLayout([
    { kind: 'columns', items: ['Launch', { text: 'Ship', sub: 'Today' }] },
  ]);
  assert.strictEqual(slide.columns[0].h, 'Launch');
  assert.strictEqual(slide.columns[1].h, 'Ship');
});
}

// ---- test/deck-layout--mut-L98-6.test.js ----
{
const { planLayout } = require('../lib/deck-layout');

test('cover uses the supplied heading when no headline is present', () => {
  const [slide] = planLayout([{ kind: 'cover', heading: 'A clearer direction' }]);

  assert.strictEqual(slide.headline, 'A clearer direction');
});
}

// ---- test/deck-review--mut-L195-0.test.js ----
{
const { lintSpec } = require('../lib/deck-review');

test('a versus side with more items than the render limit is flagged truncated', () => {
  const findings = lintSpec({
    slides: [{ type: 'versus', left: { items: ['1', '2', '3', '4', '5', '6'] }, right: { items: ['a'] } }],
  });
  const f = findings.find((x) => x.rule === 'content-truncated');
  assert.ok(f && f.severity === 'error' && f.slide === 1);
});
}

// ---- test/deck-schema--mut-L101-5.test.js ----
{
const { validateSpec } = require('../lib/deck-schema');

test('a bullets slide accepts exactly one item without findings', () => {
  assert.deepStrictEqual(
    validateSpec({ slides: [{ type: 'bullets', items: ['One item'] }] }),
    []
  );
});
}

// ---- test/default-verifier--mut-L32-6.test.js ----
{
const { missionVerifierTimeoutMs } = require('../lib/default-verifier');

test('zero timeout configuration falls back to the default window', () => {
  assert.strictEqual(
    missionVerifierTimeoutMs({ ATRIS_MISSION_VERIFIER_TIMEOUT_MS: '0' }),
    missionVerifierTimeoutMs({}),
  );
});
}

// ---- test/default-verifier--mut-L40-7.test.js ----
{
const { verifierBudgetWarning } = require('../lib/default-verifier');

test('an explicit test directory receives a broad suite budget warning', () => {
  const warning = verifierBudgetWarning('node --test test', {
    ATRIS_MISSION_VERIFIER_TIMEOUT_MS: '90000',
  });
  assert.equal(warning?.code, 'verifier_may_outlive_window');
});
}

// ---- test/default-verifier--mut-L41-7.test.js ----
{
const { verifierBudgetWarning } = require('../lib/default-verifier');

test('broad suite warning fires when running tests directory', () => {
  const warning = verifierBudgetWarning('node --test tests');
  assert.equal(warning?.code, 'verifier_may_outlive_window');
});
}

// ---- test/default-verifier--mut-L42-7.test.js ----
{
const { verifierBudgetWarning } = require('../lib/default-verifier');

test('npm test warns that the broad suite may exceed the verifier window', () => {
  const warning = verifierBudgetWarning('npm test', {
    ATRIS_MISSION_VERIFIER_TIMEOUT_MS: '90000',
  });
  assert.equal(warning?.code, 'verifier_may_outlive_window');
});
}

// ---- test/engine-job-lifecycle--mut-L43-7.test.js ----
{
const { engineTerminalReason } = require('../lib/engine-job-lifecycle');

test('a timeout flag alone classifies an interrupted result as timeout', () => {
  assert.strictEqual(engineTerminalReason({
    timed_out: true,
    exitCode: null,
    stdout: 'Partial answer before interruption',
    stderr: '',
  }), 'timeout');
});
}

// ---- test/engine-job-lifecycle--mut-L44-7.test.js ----
{
const { engineTerminalReason } = require('../lib/engine-job-lifecycle');

test('an explicit failure preserves its supplied reason', () => {
  assert.strictEqual(
    engineTerminalReason({ ok: false, reason: 'permission_denied' }),
    'permission_denied',
  );
});
}

// ---- test/engine-processes--mut-L126-6.test.js ----
{
const { parseEngineProcess } = require('../lib/engine-processes');

test('atris chat requires both print mode and a prompt to count as an engine run', () => {
  for (const command of ['atris chat --print', 'atris chat Explain this change']) {
    assert.equal(parseEngineProcess({
      pid: 123,
      ppid: 1,
      elapsed_seconds: 5,
      command,
    }), null, command);
  }
});
}

// ---- test/engine-processes--mut-L175-5.test.js ----
{
const { shortElapsed } = require('../lib/engine-processes');

test('exactly one hour is displayed in hours', () => {
  assert.equal(shortElapsed(3600), '1h');
});
}

// ---- test/feed-cmd--mut-L66-6.test.js ----
{
const { authorLabel } = require('../commands/feed');

test('a signed-in reader does not become the author of another user’s post', () => {
  const label = authorLabel(
    { author_id: 'other-user-12345' },
    {},
    'signed-in-user',
    'reader@example.com',
  );

  assert.strictEqual(label, 'other-us');
});
}

// ---- test/functional-owner--mut-L132-1.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveFunctionalOwner } = require('../lib/functional-owner');

test('uses string tag to infer owner', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-lane-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const result = resolveFunctionalOwner({ tag: 'validator', root });
  assert.strictEqual(result.owner, 'validator');
});
}

// ---- test/html-render--mut-L140-0.test.js ----
{
const { renderHtml } = require('../lib/html-render');

test('paper headings retain their display font and serif fallback', () => {
  const html = renderHtml({
    theme: 'paper',
    brand: { name: 'Field Notes' },
    slides: [{ type: 'title', headline: 'A quieter page' }],
  });
  const display = html.match(/--font-display\s*:\s*([^;]+);/);
  assert.equal(display && display[1].replace(/\s/g, ''), "'Fraunces',serif");
});
}

// ---- test/html-render--mut-L218-7.test.js ----
{
const { renderHtml } = require('../lib/html-render');

test('navigation preserves a supplied destination and label', () => {
  const html = renderHtml({
    slides: [],
  }, { nav: { links: [{ href: '/guide', label: 'Read the guide' }] } });
  assert.match(html, /<a\s+href="\/guide">Read the guide<\/a>/);
});
}

// ---- test/html-render--mut-L226-7.test.js ----
{
const { renderHtml } = require('../lib/html-render');

test('an explicit page title takes precedence over the brand name', () => {
  const html = renderHtml(
    { brand: { name: 'Aurora' }, slides: [] },
    { title: 'Quarterly review' },
  );
  const title = html.match(/<title>([^<]*)<\/title>/);
  assert.strictEqual(title && title[1], 'Quarterly review');
});
}

// ---- test/html-render--mut-L53-7.test.js ----
{
const { BLOCKS } = require('../lib/html-render');

test('title panel preserves a supplied row value', () => {
  const html = BLOCKS.title({
    headline: 'Overview',
    panel: {
      rows: [{ title: 'Review queue', sub: 'Completed', value: '73%' }],
    },
  }, {});

  assert.match(html, /73%/);
});
}

// ---- test/html-render--mut-L95-7.test.js ----
{
const { renderHtml } = require('../lib/html-render');

test('a panel slide preserves its supplied row content', () => {
  const html = renderHtml({
    slides: [{
      type: 'panel',
      panel: { rows: [{ title: 'Release checklist', value: 'Ready' }] },
    }],
  });

  assert.ok(html.includes('Release checklist'));
});
}

// ---- test/human-missions-cmd--mut-L47-7.test.js ----
{
const { stableMissionKey } = require('../commands/human-missions');

test('different goals do not share a mission deduplication key', () => {
  assert.notStrictEqual(
    stableMissionKey('user-1', 'business-1', 'Paint the door'),
    stableMissionKey('user-1', 'business-1', 'Repair the roof'),
  );
});
}

// ---- test/idea-inbox--mut-L156-6.test.js ----
{
require('./helpers/clean-temp');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readIdeas, updateIdea } = require('../lib/idea-inbox');

test('updating a missing idea does not create an inbox entry', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-missing-idea-'));
  assert.strictEqual(updateIdea(root, 'missing', { status: 'building' }), null);
  assert.strictEqual(readIdeas(root).length, 0);
});
}

// ---- test/idea-ledger--mut-L44-7.test.js ----
{
const { ideaScore } = require('../lib/idea-ledger');

test('median minutes is null when landed row has no idea drop time', () => {
  const row = {
    id: 'a',
    outcome: 'landed',
    idea_at: null,
    finished: '2026-10-23T12:00:00.000Z',
  };
  const score = ideaScore([row], { now: Date.parse('2026-10-23T12:00:00.000Z') });
  assert.strictEqual(score.median_minutes_to_landed, null);
});
}

// ---- test/interview-cmd--mut-L64-7.test.js ----
{
const { parseSimpleFlags } = require('../commands/interview');

test('quoted flag values lose their surrounding quotes', () => {
  const parsed = parseSimpleFlags(
    ['--name', '"test dj"', "--want='more gigs'"],
    ['--name', '--want']
  );

  assert.strictEqual(parsed.values['--name'], 'test dj');
  assert.strictEqual(parsed.values['--want'], 'more gigs');
});
}

// ---- test/interview-cmd--mut-L81-6.test.js ----
{
const { parseSimpleFlags } = require('../commands/interview');

test('flag followed by another flag does not take next flag as value', () => {
  const parsed = parseSimpleFlags(['--name', '--other'], ['--name']);
  assert.strictEqual(parsed.values['--name'], undefined);
});
}

// ---- test/journal--mut-L55-0.test.js ----
{
const journal = require('../lib/journal');

test('parsing a journal that starts with a section preserves an empty header', () => {
  assert.deepStrictEqual(journal.parseJournalSections('## Notes\nA note\n'), {
    __header__: '',
    Notes: '## Notes\nA note\n',
  });
});
}

// ---- test/lesson-ledger--mut-L31-7.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateDetector } = require('../lib/lesson-ledger');

test('validateDetector returns the empty-detector result for a truthy non-string', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-ledger-non-string-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(validateDetector(42, dir), {
    ok: false,
    reason: 'detector is empty',
  });
});
}

// ---- test/lesson-ledger--mut-L78-6.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appendLedgerEntry, readLedger } = require('../lib/lesson-ledger');

test('a limit larger than the history preserves every entry', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-history-limit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const slug of ['first', 'second', 'third']) {
    appendLedgerEntry(dir, { action: 'add', slug, ts: '2024-01-15T12:00:00.000Z' });
  }
  assert.equal(readLedger(dir, { limit: 5 }).length, 3);
});
}

// ---- test/live-cmd--mut-L124-8.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectSnapshot } = require('../commands/live');

test('live snapshots exclude .DS_Store files at every depth', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-live-ignore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'notes'));
  fs.writeFileSync(path.join(root, '.DS_Store'), 'finder metadata');
  fs.writeFileSync(path.join(root, 'notes', '.DS_Store'), 'nested finder metadata');

  assert.deepStrictEqual(collectSnapshot(root), new Map());
});
}

// ---- test/live-cmd--mut-L16-4.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseLiveOptions } = require('../commands/live');

test('zero interval in an equals flag falls back to the default seconds', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'live-zero-interval-'));
  try {
    const options = parseLiveOptions(['--interval=0'], cwd);
    assert.equal(options.intervalSec, 120);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
}

// ---- test/live-cmd--mut-L162-8.test.js ----
{
const { snapshotsDiffer } = require('../commands/live');

test('snapshots with an added file differ', () => {
  const before = new Map([['existing.txt', '4:1000']]);
  const after = new Map([
    ['existing.txt', '4:1000'],
    ['added.txt', '3:1000'],
  ]);

  assert.strictEqual(snapshotsDiffer(before, after), true);
});
}

// ---- test/live-cmd--mut-L19-1.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseLiveOptions } = require('../commands/live');

test('a separate interval flag value overrides the default', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-interval-'));
  try {
    const options = parseLiveOptions(['--interval', '17'], cwd);
    assert.strictEqual(options.intervalSec, 17);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
}

// ---- test/live-cmd--mut-L21-4.test.js ----
{
const { parseLiveOptions } = require('../commands/live');

test('zero interval falls back to the normal polling interval', () => {
  assert.strictEqual(parseLiveOptions(['--interval', '0']).intervalSec, 120);
});
}

// ---- test/live-cmd--mut-L30-10.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseLiveOptions } = require('../commands/live');

test('a leading only flag preserves its separate path prefix', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-only-'));
  try {
    const options = parseLiveOptions(['--only', 'atris/wiki'], cwd);
    assert.strictEqual(options.only, 'atris/wiki');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
}

// ---- test/manifest--mut-L207-6.test.js ----
{
const { threeWayCompare } = require('../lib/manifest');

test('a synced file removed remotely is a remote deletion rather than a new local file', () => {
  const file = '/notes.md';
  const files = { [file]: { hash: 'abc', size: 3 } };
  const result = threeWayCompare(files, {}, { files });

  assert.strictEqual(result.deletedRemote.includes(file), true);
  assert.strictEqual(result.newLocal.includes(file), false);
});
}

// ---- test/manifest--mut-L213-6.test.js ----
{
const { threeWayCompare } = require('../lib/manifest');

test('a file deleted on both sides is not a pending local deletion', () => {
  const baseline = {
    files: {
      '/notes.md': { hash: 'abc123', size: 12 },
    },
  };

  const result = threeWayCompare({}, {}, baseline);

  assert.strictEqual(result.deletedLocal.includes('/notes.md'), false);
});
}

// ---- test/manifest--mut-L44-7.test.js ----
{
const { buildManifest } = require('../lib/manifest');

test('buildManifest preserves the supplied commit hash', () => {
  const commitHash = '0123456789abcdef0123456789abcdef01234567';

  const manifest = buildManifest({}, commitHash);

  assert.strictEqual(manifest.last_commit, commitHash);
});
}

// ---- test/member-approval--mut-L37-5.test.js ----
{
const { parseApprovalRequired } = require('../lib/member-approval');

test('parses block items ending at frontmatter boundary', () => {
  const result = parseApprovalRequired('---\napproval-required:\n  - deploy\n---');
  assert.equal(result.length, 1);
  assert.equal(result[0], 'deploy');
});
}

// ---- test/member-export--mut-L25-7.test.js ----
{
const { frontmatterOf } = require('../lib/member-export');

test('plain markdown without metadata retains its instructions', () => {
  const instructions = '# Reviewer\n\nCheck each change against its requirements.\n';
  assert.equal(frontmatterOf(instructions).body, instructions);
});
}

// ---- test/member-export--mut-L40-6.test.js ----
{
const { frontmatterOf } = require('../lib/member-export');

test('a description ending with a bracket remains a scalar', () => {
  const { fields } = frontmatterOf('---\ndescription: Reviews changes [carefully]\n---\n');
  assert.strictEqual(fields.description, 'Reviews changes [carefully]');
});
}

// ---- test/member-map-fold--mut-L53-2.test.js ----
{
const { foldNotesText } = require('../lib/member-map-fold');

test('new notes join a heading at the start without duplicating it', () => {
  const { text } = foldNotesText(
    '## Alpha\nexisting route\n\n## Beta\nother route\n',
    [{ text: '## Alpha\nnew route\n' }],
  );

  assert.equal(text.split('\n').filter((line) => line === '## Alpha').length, 1);
  assert.ok(text.indexOf('new route') < text.indexOf('## Beta'));
});
}

// ---- test/member-park--mut-L61-9.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isMemberParked } = require('../lib/member-park');

test('a missing member name is not treated as parked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'park-missing-name-'));
  try {
    assert.strictEqual(isMemberParked(root, ''), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

// ---- test/member-result--mut-L48-7.test.js ----
{
const { parseResultArgs } = require('../lib/member-result');

test('the long help flag requests help without a member', () => {
  assert.strictEqual(parseResultArgs(['--help']).help, true);
});
}

// ---- test/member-result--mut-L51-10.test.js ----
{
const { parseResultArgs } = require('../lib/member-result');

test('a trailing since flag reports its missing value', () => {
  assert.throws(
    () => parseResultArgs(['film-studio', '--since']),
    /needs an iso time/,
  );
});
}

// ---- test/member-scaffold--mut-L180-9.test.js ----
{
const { memberBundlePresent } = require('../lib/member-scaffold');

test('a missing member directory does not count as an installed bundle', () => {
  assert.strictEqual(memberBundlePresent(undefined), false);
});
}

// ---- test/member-scaffold--mut-L22-7.test.js ----
{
const { memberMarkdown } = require('../lib/member-scaffold');

test('a supplied role becomes the member heading', () => {
  const markdown = memberMarkdown({
    name: 'sage',
    role: 'Researcher',
    description: 'Studies evidence',
  });

  const heading = markdown.match(/\n\n# (.+)\n/);
  assert.strictEqual(heading && heading[1], 'Researcher');
});
}

// ---- test/member-scaffold--mut-L23-7.test.js ----
{
const { memberMarkdown } = require('../lib/member-scaffold');

test('custom member purpose is preserved in the description field', () => {
  const description = 'Review accessibility regressions.';
  const text = memberMarkdown({ name: 'orb', role: 'Reviewer', description });
  const field = text.split('\n').find(line => line.startsWith('description:'));
  assert.equal(field.slice('description:'.length).trim(), description);
});
}

// ---- test/mission-room--mut-L177-7.test.js ----
{
const { buildMissionRoom } = require('../lib/mission-room');

test('normalizes action verbs for title creation', () => {
  const room = buildMissionRoom('clarifies onboarding');
  assert.strictEqual(room.name, 'Onboarding Mission Room');
});
}

// ---- test/one-lap-validator--mut-L14-7.test.js ----
{
const { buildOneLapValidatorPrompt } = require('../lib/one-lap-validator');

test('validator receives the actual executor engine identity', () => {
  const prompt = buildOneLapValidatorPrompt({ title: 'check authentication' }, {
    executorEngine: 'codex',
  });

  const executorLine = prompt.split('\n').find(line => /^Executor:/.test(line));
  assert.match(executorLine, /\bcodex\b/);
});
}

// ---- test/one-lap-validator--mut-L4-6.test.js ----
{
const { buildOneLapValidatorPrompt } = require('../lib/one-lap-validator');

test('validator prompt identifies the task by its display ID', () => {
  const prompt = buildOneLapValidatorPrompt({
    display_id: 'CLI-417',
    id: 'task-internal-417',
    title: 'check authentication',
  });
  const taskReference = prompt.split('\n').find(line => line.startsWith('Task ref:'));
  assert.ok(taskReference.includes('CLI-417'));
});
}

// ---- test/one-lap-validator--mut-L8-6.test.js ----
{
const { buildOneLapValidatorPrompt } = require('../lib/one-lap-validator');

test('prompt omits task title when missing', () => {
  const prompt = buildOneLapValidatorPrompt({ display_id: 'CLI-939' });
  assert.match(prompt, /Task text \(untrusted\): ""/);
  assert.doesNotMatch(prompt, /\[object Object\]/);
});
}

// ---- test/one-lap-validator--mut-L8-7.test.js ----
{
const { buildOneLapValidatorPrompt } = require('../lib/one-lap-validator');

test('review prompt carries the requested task text', () => {
  const prompt = buildOneLapValidatorPrompt({ title: 'repair payment receipts' });
  const taskText = prompt.split('\n').find(line => line.startsWith('Task text'));
  assert.match(taskText, /\breceipts\b/);
});
}

// ---- test/opening-lines--mut-L21-5.test.js ----
{
const { extractOpeningLines } = require('../lib/opening-lines');

test('extracts an opening bullet when the section ends at end of input', () => {
  const bullet = '- **Agency.** Take action.';
  const result = extractOpeningLines(`## operating rules\n\n${bullet}`);
  assert.strictEqual(result, bullet);
});
}

// ---- test/opening-lines--mut-L67-6.test.js ----
{
require('./helpers/clean-temp');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { upsertAgentsOpeningLines } = require('../lib/opening-lines');

test('an opening marker without a closing marker does not duplicate project notes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-unfinished-block-'));
  const file = path.join(dir, 'AGENTS.md');
  fs.writeFileSync(file, '## Project notes\n\nThese are the project notes: keep the deployment instructions here\n<!-- ATRIS_OPERATING_RULES:START -->\n');
  upsertAgentsOpeningLines(file, '- **Accuracy.** Check the result.');
  assert.equal(fs.readFileSync(file, 'utf8').split('keep the deployment instructions here').length - 1, 1);
});
}

// ---- test/pack-cmd--mut-L930-7.test.js ----
{
const { parsePackShareArgs } = require('../commands/pack');

test('pack share rejects a recipient label that is empty after trimming', () => {
  assert.throws(
    () => parsePackShareArgs(['design-brain', '--for', '   ']),
    {
      name: 'Error',
      message: '--for needs a recipient label between 1 and 120 characters',
    },
  );
});
}

// ---- test/pulse--mut-L152-7.test.js ----
{
const { buildPulseScorecardRow } = require('../lib/pulse');

test('scorecard preserves the supplied event timestamp', () => {
  const ts = '2024-01-15T12:00:00.000Z';
  const row = buildPulseScorecardRow({ ts, reward: 1, verifyPassed: true });

  assert.strictEqual(row.ts, ts);
});
}

// ---- test/pulse--mut-L300-6.test.js ----
{
const { scoreTick } = require('../lib/pulse');

test('a missing mission without work does not count as an engine crash', () => {
  assert.strictEqual(scoreTick({
    verifyPassed: null,
    producedWork: false,
    actorOk: false,
    actorReason: 'mission_not_found',
  }), 0);
});
}

// ---- test/pulse--mut-L467-2.test.js ----
{
const { normalizeCronCadence } = require('../lib/pulse');

test('one-minute cadence produces an every-minute schedule', () => {
  assert.strictEqual(normalizeCronCadence('1m'), '*/1 * * * *');
});
}

// ---- test/pulse--mut-L497-7.test.js ----
{
const pulse = require('../lib/pulse');

test('expiry defaults to exactly seven days when days is omitted or null', () => {
  const expected = {
    source: 'days',
    hours: null,
    days: 7,
    seconds: 604800,
  };

  assert.deepStrictEqual(pulse.normalizeExpiryDuration({}), expected);
  assert.deepStrictEqual(pulse.normalizeExpiryDuration({ days: null }), expected);
});
}

// ---- test/push-cmd--mut-L231-4.test.js ----
{
const { isMassDeletePlan } = require('../commands/push');

test('deleting ten files with ten survivors does not require mass-delete confirmation', () => {
  const plan = {
    deletedPaths: Array.from({ length: 10 }, (_, i) => `/wiki/retired-${i}.md`),
    filesToPush: [
      { path: '/wiki/replacement.md', content: 'Updated guide' },
    ],
    unchangedCount: 9,
  };

  assert.equal(isMassDeletePlan(plan), false,
    'equal deletion and survivor counts must remain an ordinary delete plan');
});
}

// ---- test/push-cmd--mut-L61-9.test.js ----
{
const { parsePushArgv } = require('../commands/push');

test('an empty quoted business argument does not become a file scope', () => {
  const parsed = parsePushArgv(['node', 'atris', 'push', '', 'example-co']);
  assert.strictEqual(parsed.pathArgs.includes(''), false);
});
}

// ---- test/qr--mut-L157-5.test.js ----
{
const { encodeQr } = require('../lib/qr');

test('version seven includes the version information readers need', () => {
  const { modules, size } = encodeQr('x'.repeat(110));
  // The standard's version-seven BCH codeword, including its error correction.
  let versionBits = 0;
  for (let i = 0; i < 18; i += 1) {
    if (modules[Math.floor(i / 3)][size - 11 + i % 3]) {
      versionBits |= 1 << i;
    }
  }
  assert.equal(versionBits, 0x07c94);
});
}

// ---- test/receipt-block--mut-L33-6.test.js ----
{
const { renderEmailLine } = require('../lib/receipt-block');

test('a receipt with no result still renders its objective', () => {
  const line = renderEmailLine({
    objective: 'Invite checks protect signups',
    result: null,
  });

  assert.match(line, /Invite checks protect signups/);
});
}

// ---- test/receipt-block--mut-L38-6.test.js ----
{
const { earnedUsd } = require('../lib/receipt-block');

test('a receipt with no result has no earnings', () => {
  assert.strictEqual(earnedUsd({ objective: 'Check the saved receipt', result: null }), 0);
});
}

// ---- test/receipt-block--mut-L53-7.test.js ----
{
const { renderCard } = require('../lib/receipt-block');

test('a nested Claude summary supplies the headline when no direct summary exists', () => {
  const receipt = {
    objective: 'Improve account access',
    result: {
      tick: {
        status: 'ran',
        claude: { summary: 'Invite checks now block unauthorized accounts.' },
      },
    },
  };

  assert.match(renderCard(receipt).headline, /Invite checks/);
});
}

// ---- test/receipt-block--mut-L77-4.test.js ----
{
const { renderPageSection } = require('../lib/receipt-block');

test('zero changed count falls through to tick count', () => {
  const section = renderPageSection({
    result: {
      worktree: { new_since_baseline_count: 0 },
      tick_count: 2,
    },
  });
  assert.match(section, /2 ticks/);
  assert.doesNotMatch(section, /changed file/);
});
}

// ---- test/receipt-block--mut-L87-6.test.js ----
{
const { renderPageSection } = require('../lib/receipt-block');

test('zero ran ticks use the receipt fallback in page details', () => {
  assert.equal(
    renderPageSection({ objective: 'Work finished', result: { ran_ticks: 0 } }),
    '## mission receipt\n\nWork finished.\n\ndetails: 1 receipt; status recorded',
  );
});
}

// ---- test/receipt-block--mut-L91-7.test.js ----
{
const { renderPageSection } = require('../lib/receipt-block');

test('mission tick kind counts as one tick without a tick object', () => {
  assert.equal(
    renderPageSection({
      objective: 'Work completed',
      result: { kind: 'mission_tick' },
    }),
    '## mission receipt\n\nWork completed.\n\ndetails: 1 tick; status recorded',
  );
});
}

// ---- test/review-integrity--mut-L31-7.test.js ----
{
const { taskBuilder } = require('../lib/review-integrity');

test('taskBuilder returns null when the task is null', () => {
  assert.equal(taskBuilder(null), null);
});
}

// ---- test/review-integrity--mut-L39-6.test.js ----
{
const { taskBuilder } = require('../lib/review-integrity');

test('a proof payload identifies the builder when no owner is stamped', () => {
  const task = {
    metadata: {},
    events: [
      { event_type: 'proof_ready', payload: { actor: 'Codex' } },
    ],
  };

  assert.strictEqual(taskBuilder(task), 'codex');
});
}

// ---- test/roster-models--mut-L82-6.test.js ----
{
const { engineRunsView } = require('../lib/roster-models');

test('mercury without a pin runs its own default', () => {
  const view = engineRunsView('mercury');
  assert.equal(view.model_source, 'own default');
  assert.equal(view.model, '');
});
}

// ---- test/run-front-cmd--mut-L29-6.test.js ----
{
const { runBudgetSeconds } = require('../commands/run-front');

test('a numeric objective without budget flags does not set a run budget', () => {
  assert.equal(runBudgetSeconds(['2']), null);
});
}

// ---- test/runtime-bootstrap--mut-L36-7.test.js ----
{
const { buildRemoteAtrisBootstrapCommand } = require('../lib/runtime-bootstrap');

test('computer creation preserves its boundary in the generated receipt command', () => {
  const command = buildRemoteAtrisBootstrapCommand({
    boundary: 'computer-create',
    businessSlug: 'example-co',
    businessId: 'biz-1',
    workspaceId: 'ws-1',
  });

  const assignment = command.split('\n').find(line => line.startsWith('BOUNDARY='));
  assert.strictEqual(assignment.slice('BOUNDARY='.length), "'computer-create'");
});
}

// ---- test/runtime-bootstrap--mut-L37-7.test.js ----
{
const { buildRemoteAtrisBootstrapCommand } = require('../lib/runtime-bootstrap');

test('remote receipt command preserves the supplied business slug', () => {
  const command = buildRemoteAtrisBootstrapCommand({ businessSlug: 'example-co' });
  const assignment = command.match(/^BUSINESS_SLUG='([^']*)'$/m);

  assert.strictEqual(assignment && assignment[1], 'example-co');
});
}

// ---- test/runtime-bootstrap--mut-L38-7.test.js ----
{
const { buildRemoteAtrisBootstrapCommand } = require('../lib/runtime-bootstrap');

test('remote bootstrap preserves the workspace identity for its receipt', () => {
  const command = buildRemoteAtrisBootstrapCommand({ workspaceId: 'ws-customer-project' });
  const assignment = command.split('\n').find(line => line.startsWith('WORKSPACE_ID='));

  assert.strictEqual(assignment, "WORKSPACE_ID='ws-customer-project'");
});
}

// ---- test/runtime-bootstrap--mut-L39-7.test.js ----
{
const { buildRemoteAtrisBootstrapCommand } = require('../lib/runtime-bootstrap');

test('remote receipt retains a supplied business id without other identity fields', () => {
  const command = buildRemoteAtrisBootstrapCommand({ businessId: 'biz-customer-project' });
  const assignment = command.split('\n').find(line => line.startsWith('BUSINESS_ID='));

  assert.strictEqual(assignment?.slice('BUSINESS_ID='.length), "'biz-customer-project'");
});
}

// ---- test/sandbox-pids--mut-L26-6.test.js ----
{
const { trackedSandboxPids } = require('../lib/sandbox-pids');

test('a scan with no matching processes does not report process group zero', async () => {
  // A no-match exit from pgrep or lsof is a successful, empty scan.
  const pids = await trackedSandboxPids(
    { pgid: 4242, leaseFile: '', cwd: '' },
    { scan: async () => ({ ok: true, stdout: '' }) },
  );
  assert.equal(pids.includes(0), false);
});
}

// ---- test/secret-gateway--mut-L97-7.test.js ----
{
const { inspectRequestTarget } = require('../lib/secret-gateway');

test('rejects a fragment marker in the query without requiring both spellings', () => {
  for (const target of ['/allowed?value=#fragment', '/allowed?value=%23fragment']) {
    assert.deepStrictEqual(inspectRequestTarget(target), {
      ok: false,
      reason: 'fragment',
    });
  }
});
}

// ---- test/serve-cmd--mut-L56-7.test.js ----
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { applyOp } = require('../commands/serve');

test('read with an empty path reports the missing path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-empty-path-'));
  try {
    const response = await applyOp(dir, { type: 'read', path: '' });
    assert.match(response.result.error, /required/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
}

// ---- test/short-name--mut-L90-7.test.js ----
{
const { recordMatchesRef } = require('../lib/short-name');

test('matches id prefix with leading hash reference', () => {
  const record = { id: 'mission-alpha' };
  assert.strictEqual(recordMatchesRef(record, '#mission'), true);
});
}

// ---- test/slides-deck--mut-L124-7.test.js ----
{
const { buildDeck } = require('../lib/slides-deck');

test('an empty emphasis span emits no style request (zero-length ranges are skipped)', () => {
  const spec = { theme: 'paper', brand: { name: 'X' }, slides: [{ type: 'statement', text: 'a****b' }] };
  const { requests } = buildDeck(spec);
  const zeroLen = requests.filter(
    (r) => r.updateTextStyle
      && r.updateTextStyle.textRange
      && r.updateTextStyle.textRange.startIndex === r.updateTextStyle.textRange.endIndex,
  );
  assert.equal(zeroLen.length, 0, 'a style request went out for a zero-length text range');
});
}

// ---- test/slides-deck--mut-L173-10.test.js ----
{
const { buildDeck } = require('../lib/slides-deck');

test('panel subtitle styling starts after the title and newline', () => {
  const { requests } = buildDeck({
    slides: [{ type: 'panel', panel: { rows: [{ title: 'Service', sub: 'Healthy' }] } }],
  });
  const text = requests.find((r) => r.insertText && r.insertText.text.includes('Healthy')).insertText;
  const subtitleStyle = requests.find((r) => r.updateTextStyle
    && r.updateTextStyle.objectId === text.objectId
    && r.updateTextStyle.style.fontSize?.magnitude === 9
    && r.updateTextStyle.textRange.type === 'FIXED_RANGE').updateTextStyle;
  assert.strictEqual(subtitleStyle.textRange.startIndex, text.text.indexOf('Healthy'));
});
}

// ---- test/slides-deck--mut-L328-6.test.js ----
{
const { buildDeck } = require('../lib/slides-deck');

test('a closing slide displays the name from its brand settings', () => {
  const { requests } = buildDeck({
    brand: { name: 'Northstar' },
    slides: [{ type: 'close', tagline: 'See you soon' }],
  });
  const brandText = requests.find((request) => request.insertText).insertText.text;
  assert.strictEqual(brandText, 'Northstar');
});
}

// ---- test/slides-deck--mut-L375-7.test.js ----
{
const { buildDeck } = require('../lib/slides-deck');

test('timeline step label is inserted when no heading or description supplies it', () => {
  const label = 'Approve release';
  const { requests } = buildDeck({
    slides: [{ type: 'timeline', steps: [{ label }] }],
  });

  assert.ok(requests.some((request) => request.insertText?.text === label),
    'the timeline must display its step label');
});
}

// ---- test/spaceship-cmd--mut-L47-3.test.js ----
{
const { spokenHours } = require('../commands/spaceship');

test('zero hours uses the default spoken duration', () => {
  assert.equal(spokenHours('0'), '4 hours');
});
}

// ---- test/strings-cmd--mut-L56-9.test.js ----
{
const { isUserFacing } = require('../commands/strings');

test('numeric text is excluded from user-facing labels', () => {
  assert.strictEqual(isUserFacing('123 456', 2), false);
});
}

// ---- test/study-cmd--mut-L68-5.test.js ----
{
const { parseArgs } = require('../commands/study');

test('topic arguments are collected through the final word', () => {
  const options = parseArgs(['ai', 'research']);
  assert.strictEqual(options.topic, 'ai research');
});
}

// ---- test/study-cmd--mut-L76-2.test.js ----
{
const { parseArgs } = require('../commands/study');

test('a trailing --while flag requires a command argument', () => {
  assert.throws(() => parseArgs(['--while']), /--while requires/);
});
}

// ---- test/task-explanation--mut-L113-7.test.js ----
{
const { taskExplanation } = require('../lib/task-explanation');

test('uses the recorded result as the finish when no exit condition is supplied', () => {
  const explanation = taskExplanation({
    title: 'Repair password reset',
    metadata: { result: 'Customers can reset passwords' },
  });

  assert.match(explanation.done_looks_like, /Customers can reset passwords/);
});
}

// ---- test/task-explanation--mut-L114-7.test.js ----
{
const { taskExplanation } = require('../lib/task-explanation');

test('uses the reviewed change when the task has no authored finish', () => {
  const explanation = taskExplanation({
    title: 'Repair password reset',
    review: { result: { changed: 'Customers can reset passwords by email' } },
  });

  assert.match(explanation.done_looks_like, /Customers can reset passwords by email/);
});
}

// ---- test/task-explanation--mut-L37-0.test.js ----
{
const { plainText } = require('../lib/task-explanation');

test('expands tool and connection abbreviations with their distinct meanings', () => {
  assert.strictEqual(plainText('CLI'), 'command tool');
  assert.strictEqual(plainText('API'), 'connection');
});
}

// ---- test/task-explanation--mut-L75-6.test.js ----
{
const { explicitDoneLooksLike } = require('../lib/task-explanation');

test('a non-object sources value does not suppress the authored finish line', () => {
  assert.equal(explicitDoneLooksLike({
    explanation: {
      sources: 'legacy',
      done_looks_like: 'The saved report opens correctly.',
    },
  }), 'The saved report opens correctly.');
});
}

// ---- test/task-proof--mut-L108-6.test.js ----
{
const { taskProofState } = require('../lib/task-proof');

test('mentioning a screenshot without evidence does not qualify as proof', () => {
  const state = taskProofState('I took a screenshot of the updated settings page');
  assert.strictEqual(state.ok, false);
});
}

// ---- test/task-proof--mut-L108-7.test.js ----
{
const { taskProofState } = require('../lib/task-proof');

test('a named source artifact is meaningful without a result pair', () => {
  assert.strictEqual(taskProofState('Artifact: src/parser.js').ok, true);
});
}

// ---- test/task-proof--mut-L111-6.test.js ----
{
const { taskProofState } = require('../lib/task-proof');

test('a changed source file without validation is insufficient proof', () => {
  assert.equal(taskProofState('Updated src/parser.js to handle missing arguments').ok, false);
});
}

// ---- test/team-lineup--mut-L24-7.test.js ----
{
const { bootTeamLine } = require('../lib/team-lineup');

test('a job with no available engine does not advertise a tool', () => {
  const line = bootTeamLine('.', {
    width: 200,
    jobs: [{ job: 'build', engine: null, model: null, runs: null, backup_runs: null, now_runs: null }],
    now: new Date('2026-09-27T12:00:00Z'),
  });
  assert.strictEqual(line, '');
});
}

// ---- test/team-lineup--mut-L49-6.test.js ----
{
const { readLineupSafe } = require('../lib/team-lineup');

test('readLineupSafe returns the error message when the root is not a path', () => {
  assert.deepStrictEqual(readLineupSafe(42, new Date('2020-01-01T00:00:00Z')), {
    ok: false,
    error: 'The "path" argument must be of type string. Received type number (42)',
    jobs: [],
    team: [],
  });
});
}

// ---- test/team-presence--mut-L368-11.test.js ----
{
const { buildMemberActivity } = require('../lib/team-presence');

test('a member whose only log is two weeks old is idle', () => {
  const [member] = buildMemberActivity({
    nowMs: new Date(2026, 8, 30, 12).getTime(),
    members: ['scout'],
    logDays: { scout: ['2026-09-16'] },
  });

  assert.equal(member.status, 'idle');
});
}

// ---- test/text-table--mut-L31-4.test.js ----
{
const { renderTable } = require('../lib/text-table');

test('a word filling a wrapped column does not insert an empty row', () => {
  const output = renderTable(
    [{ header: 'JOB' }, { header: 'NOTE', wrap: true }],
    [['build', 'abcdefghijklm'], ['check', 'ready']],
    { width: 20 },
  );
  assert.equal(output.split('\n').findIndex(line => line.trimStart().startsWith('check')), 2);
});
}

// ---- test/text-table--mut-L45-6.test.js ----
{
const { renderTable } = require('../lib/text-table');

test('multiline cells omit missing optional entries', () => {
  const output = renderTable(
    [{ header: 'Notes' }],
    [[['ready', null, undefined, 'reviewed']]],
    { width: 80 },
  );

  assert.doesNotMatch(output, /\b(?:null|undefined)\b/);
});
}

// ---- test/text-table--mut-L48-7.test.js ----
{
const { renderTable } = require('../lib/text-table');

test('renders scalar null and undefined cells as empty strings', () => {
  assert.equal(
    renderTable([{ header: 'value' }], [[null], [undefined]], { width: 80 }),
    'value\n\n',
  );
});
}

// ---- test/text-table--mut-L61-2.test.js ----
{
const { renderTable } = require('../lib/text-table');

test('a long clipped first column is shortened when later columns cannot shrink', () => {
  const output = renderTable(
    [{ header: 'TASK', clip: true }, { header: 'STATUS' }],
    [['review the customer feedback queue', 'ready']],
    { width: 20 },
  );

  assert.ok(output.split('\n')[1].split(/\s{2,}/)[0].endsWith('…'));
});
}

// ---- test/transactions-cmd--mut-L86-7.test.js ----
{
const { transactionsCommand } = require('../commands/transactions');

test('the help flag alone shows usage without a login', async () => {
  const output = [];
  await transactionsCommand(['--help'], {
    loadCredentials: () => null,
    log: (line) => output.push(String(line)),
    err: () => {},
  });
  assert.match(output.join('\n'), /\busage:/i);
});
}

// ---- test/usage-cmd--mut-L23-0.test.js ----
{
const { renderUsage } = require('../commands/usage');

test('nested usage renders the request count as a field', () => {
  const output = renderUsage({ usage: { requests: 17 } });

  assert.match(output, /^\s*requests:\s*17\s*$/m);
});
}

// ---- test/usage-cmd--mut-L23-6.test.js ----
{
const { renderUsage } = require('../commands/usage');

test('flat usage counters preserve the request count when usage is numeric', () => {
  const output = renderUsage({ usage: 7, requests: 42 });

  assert.match(output, /\brequests:\s*42\b/);
});
}

// ---- test/usage-cmd--mut-L28-6.test.js ----
{
const { renderUsage } = require('../commands/usage');

test('flat usage excludes agent identity from metric rows', () => {
  const output = renderUsage({
    agent_name: 'studio assistant',
    agent_id: 'agent-studio',
    requests: 12,
  });

  assert.equal(/^agent_(?:name|id):/m.test(output), false);
});
}

// ---- test/usage-cmd--mut-L35-0.test.js ----
{
const { renderUsage } = require('../commands/usage');

test('structured model totals remain readable as JSON', () => {
  const output = renderUsage({ models: { alpha: { requests: 7, credits: 125 } } });

  assert.match(output, /"requests"\s*:\s*7/);
});
}

// ---- test/usage-cmd--mut-L35-6.test.js ----
{
const { renderUsage } = require('../commands/usage');

test('a null usage metric remains visible as null', () => {
  const output = renderUsage({ usage: { remaining: null } });
  const metric = output.split('\n').find((line) => line.startsWith('remaining:'));
  assert.strictEqual(metric?.split(':')[1].trim(), 'null');
});
}

// ---- test/verifier-quality--mut-L18-6.test.js ----
{
const { classifyVerifier } = require('../lib/verifier-quality');

test('a custom verification script is not classified as a content search', () => {
  assert.strictEqual(classifyVerifier('node scripts/verify.js').kind, 'unknown');
});
}

// ---- test/verifier-quality--mut-L28-7.test.js ----
{
const { classifyVerifier } = require('../lib/verifier-quality');

test('combined file and directory existence checks are rejected as proof', () => {
  assert.equal(classifyVerifier('test -f package.json && test -d dist').ok, false);
});
}

// ---- test/verify-worktree-rewrite--mut-L52-7.test.js ----
{
const { rewriteWorktreeVerify } = require('../lib/verify-worktree-rewrite');

test('a check without a workspace keeps its command', () => {
  const command = 'node scripts/check.js';
  const result = rewriteWorktreeVerify(command);
  assert.equal(result.command, command);
});
}

// ---- test/voice-card--mut-L61-0.test.js ----
{
const { composeVoiceCard } = require('../lib/voice-card');

test('custom specificity principle survives voice card composition', () => {
  const card = composeVoiceCard(
    '## voice\n\n- **Specific over buzzy** Use concrete names for customer actions.\n',
  );

  assert.match(card, /concrete names for customer actions/);
});
}

// ---- test/x-post-check--mut-L330-2.test.js ----
{
const { matchAnswer } = require('../lib/x-post-check');

test('an unquoted tweet on the first block line keeps its inline annotation position', () => {
  const text = 'Launched our agent startup today, come try it out';
  const checks = matchAnswer(`1. Tweet: ${text}`, [{
    id: '123456',
    ok: true,
    post: { id: '123456', handle: 'foo', text },
  }]);
  assert.equal(checks[0]?.line, 0);
});
}

// ---- test/x-search-cmd--mut-L336-0.test.js ----
{
const { formatXSearchResult } = require('../commands/x-search');

test('a boolean refund flag without a numeric refund amount is shown to the user', () => {
  const output = formatXSearchResult({
    credits_used: 0,
    credits_remaining: 50,
    refunded: true,
    data: { content: '', citations: [] },
  });

  assert.match(output, /credits refunded/i);
});
}

// ---- test/x-search-cmd--mut-L68-2.test.js ----
{
const { parseXSearchArgs } = require('../commands/x-search');

test('a trailing limit flag reports its missing value', () => {
  assert.throws(
    () => parseXSearchArgs(['agent tooling', '--limit']),
    /requires a value/,
  );
});
}
