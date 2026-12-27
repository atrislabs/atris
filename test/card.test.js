const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCard, SIZES, KINDS } = require('../lib/card');
const { THEMES: HTML_THEMES } = require('../lib/html-render');
const { normalizeTheme } = require('../lib/theme');

test('statement card embeds the headline and the theme tokens', () => {
  const card = buildCard({ kind: 'statement', headline: 'Ship faster' });
  assert.equal(card.width, 1200);
  assert.equal(card.height, 630);
  assert.match(card.html, /Ship faster/);
  assert.ok(card.html.includes(HTML_THEMES.atris.color.bg), 'uses the theme background');
  assert.ok(card.html.includes(HTML_THEMES.atris.color.accent), 'uses the theme accent');
});

test('every size preset sets the right dimensions', () => {
  for (const [name, dim] of Object.entries(SIZES)) {
    const card = buildCard({ headline: 'x', size: name });
    assert.equal(card.width, dim.w);
    assert.equal(card.height, dim.h);
    assert.match(card.html, new RegExp(`width:${dim.w}px;height:${dim.h}px`));
  }
});

test('quote card renders the quote and attribution', () => {
  const card = buildCard({ kind: 'quote', text: 'It just works', by: 'a founder', size: 'square' });
  assert.match(card.html, /It just works/);
  assert.match(card.html, /a founder/);
  assert.match(card.html, /class="qtext"/);
});

test('stat card renders the number and label', () => {
  const card = buildCard({ kind: 'stat', number: '10x', label: 'faster reviews' });
  assert.match(card.html, /class="big"/);
  assert.match(card.html, /10x/);
  assert.match(card.html, /faster reviews/);
});

test('a project/brand theme flows into the card', () => {
  const themes = { ...HTML_THEMES, brand: normalizeTheme({ color: { accent: '#00A88F', bg: '#0B1410' } }) };
  const card = buildCard({ headline: 'On brand', theme: 'brand' }, { themes });
  assert.ok(card.html.includes('#00A88F'), 'uses the brand accent');
  assert.ok(card.html.includes('#0B1410'), 'uses the brand background');
  assert.equal(card.theme, 'brand');
});

test('unknown theme falls back to atris (never throws)', () => {
  const card = buildCard({ headline: 'hi', theme: 'does-not-exist' });
  assert.ok(card.html.includes(HTML_THEMES.atris.color.accent));
});

test('**emphasis** becomes an accent span', () => {
  const card = buildCard({ headline: 'made **on brand**' });
  assert.match(card.html, /<span class="accent">on brand<\/span>/);
});

test('anti-slop: an em dash in input never reaches the output', () => {
  const card = buildCard({ headline: 'fast — and clean', sub: 'one thing — done' });
  assert.ok(!card.html.includes('—'), 'no em dash in rendered card');
});

test('html is escaped (no raw angle brackets from input)', () => {
  const card = buildCard({ headline: '<script>x</script>' });
  assert.ok(!card.html.includes('<script>x'), 'input tags are escaped');
  assert.match(card.html, /&lt;script&gt;/);
});

test('KINDS and a long headline still produce valid output', () => {
  assert.deepEqual(KINDS, ['statement', 'quote', 'stat']);
  const long = 'a very long headline that should shrink to fit the card without overflowing the frame at all';
  const card = buildCard({ headline: long });
  assert.match(card.html, /font-size:\d+px/);
});

test('statistic, label and footer remain distinct on desktop and phone screens', async t => {
  const chrome = require('../scripts/gm-phone-trace').findChrome();
  if (!chrome && !process.env.GITHUB_ACTIONS && !process.env.ATRIS_LONG_SESSION) {
    return t.skip('Chrome or Chromium is needed for the visual check');
  }
  assert.ok(chrome, 'CI needs Chrome or Chromium for card layout checks');
  const { checkFirstCard } = require('./helpers/first-card');
  const { html } = buildCard({ kind: 'stat', number: '10', label: 'Loaves sold',
    sub: 'Fresh bread at 9 AM', brand: 'Maple Bakery' });
  await checkFirstCard(chrome, html, {
    '.big': '10', '.statlabel': 'Loaves sold', '.sub': 'Fresh bread at 9 AM', '.mark': 'Maple Bakery',
  });
});

test('the weekly check reports small-window problems separately and keeps desktop failures fatal', async t => {
  const chrome = require('../scripts/gm-phone-trace').findChrome();
  if (!chrome && !process.env.GITHUB_ACTIONS && !process.env.ATRIS_LONG_SESSION) return t.skip('Chrome required');
  const { checkFirstCard } = require('./helpers/first-card');
  const { html } = buildCard({ headline: 'Saturday market', brand: 'Maple Bakery', sub: 'Fresh bread at 9 AM' });
  const narrow = html.replace('</head>', '<style>@media(max-width:500px){.sub{display:none}}</style></head>');
  const reports = [];
  await checkFirstCard(chrome, narrow, undefined, report => reports.push(report));
  assert.deepEqual(reports, [
    { width: 390, height: 844, visible: false, separate: false },
    { width: 844, height: 390, visible: true, separate: true },
  ]);
  await assert.rejects(checkFirstCard(chrome, narrow), /must all be visible at 390/);
  const hidden = html.replace('</head>', '<style>.sub{display:none}</style></head>');
  await assert.rejects(checkFirstCard(chrome, hidden, undefined, () => {}), /must all be visible at 1200/);
});

test('the announcement check catches a clipped time even when the center of the line is visible', async t => {
  const chrome = require('../scripts/gm-phone-trace').findChrome();
  if (!chrome && !process.env.GITHUB_ACTIONS && !process.env.ATRIS_LONG_SESSION) return t.skip('Chrome required');
  const { checkFirstCard } = require('./helpers/first-card');
  const { html } = buildCard({ headline: 'Saturday market', brand: 'Maple Bakery', sub: 'Fresh bread at 9 AM' });
  const clip = '.sub{width:max-content;clip-path:inset(0 25% 0 0)}';
  const desktop = html.replace('</head>', '<style>' + clip + '</style></head>');
  await assert.rejects(checkFirstCard(chrome, desktop, undefined, () => {}), /must all be visible at 1200/);
  const phone = html.replace('</head>', '<style>@media(max-width:500px){' + clip + '}</style></head>');
  const reports = [];
  await checkFirstCard(chrome, phone, undefined, report => reports.push(report));
  assert.deepEqual(reports.map(r => [r.width, r.visible]), [[390, false], [844, true]]);
});

test('the first task needs readable time text even inside a styled label', async t => {
  const chrome = require('../scripts/gm-phone-trace').findChrome();
  if (!chrome && !process.env.GITHUB_ACTIONS && !process.env.ATRIS_LONG_SESSION) return t.skip('Chrome required');
  const { checkFirstCard } = require('./helpers/first-card');
  const { html } = buildCard({ headline: 'Saturday market', brand: 'Maple Bakery', sub: 'Fresh bread at 9 AM' });
  const nested = html.replace('Fresh bread at 9 AM', 'Fresh bread at <span><strong>9 AM</strong></span>');
  await checkFirstCard(chrome, nested);
  for (const rule of ['.sub span{opacity:0}', '.sub strong{color:transparent}', '.sub strong{-webkit-text-fill-color:transparent}']) {
    await t.test(rule, async () => {
      const hidden = nested.replace('</head>', '<style>' + rule + '</style></head>');
      await assert.rejects(checkFirstCard(chrome, hidden, undefined, () => {}), /must all be visible at 1200/);
    });
  }
  const phone = nested.replace('</head>', '<style>@media(max-width:500px){.sub strong{color:rgba(255,0,0,0)}}</style></head>');
  const reports = [];
  await checkFirstCard(chrome, phone, undefined, report => reports.push(report));
  assert.deepEqual(reports.map(r => [r.width, r.visible]), [[390, false], [844, true]]);
});
