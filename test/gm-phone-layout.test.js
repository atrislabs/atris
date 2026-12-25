'use strict';

// How every card sits on the screen, measured from the boxes the real page
// draws in headless Chrome (scripts/gm-phone-layout.js): phones small and
// large, a phone on its side, a laptop, with and without a notch.

const test = require('./helpers/test-part').splitTests('1/4', { first: /alone on its last line|an open box's edge|three type sizes|the footer sits at the bottom|does not offer the team again/ });
const assert = require('node:assert/strict');
const trace = require('../scripts/gm-phone-trace');
const gmCard = require('../lib/gm-card');
const { phonePage } = require('../lib/gm-phone-page');
const { layout, CASES } = require('../scripts/gm-phone-layout');

const CHROME = trace.findChrome();
const skip = !CHROME && 'no chrome on this machine';
const only = (...names) => CASES.filter(c => names.includes(c.name));

test('layout: measure after a delayed animation has finished, not after a fixed sleep', { skip, timeout: 90000 }, async () => {
  const page = (...args) => phonePage(...args).replace('</style>', `
    @keyframes layout-test { from { margin-left: 0 } to { margin-left: 12px } }
    #bet { animation: layout-test 850ms 150ms both; }
  </style>`);
  const rows = await layout({
    chromePath: CHROME, cases: only('idea'), viewports: ['phone'], page,
    probe: "getComputedStyle(document.getElementById('bet')).marginLeft",
  });
  assert.equal(rows[0].probe, '12px');
});

test('layout: on the swap card every model\'s note sits on its own line under its name', { skip, timeout: 90000 }, async () => {
  const probe = `Array.prototype.map.call(document.querySelectorAll('#bet button.choice'), function (b) {
    var t = b.querySelector('.t'), w = b.querySelector('.w');
    if (!t || !w) return null;
    var a = t.getBoundingClientRect(), c = w.getBoundingClientRect();
    return { name: t.textContent, note: w.textContent, name_bottom: a.bottom, note_top: c.top, note_left: c.left, name_left: a.left };
  }).filter(Boolean)`;
  const rows = await layout({ chromePath: CHROME, cases: only('swap'), viewports: ['phone', 'small'], probe });
  for (const r of rows) {
    const show = JSON.stringify(r.probe, null, 1);
    assert.equal(r.probe.length, 3, show);
    for (const m of r.probe) {
      assert.ok(m.note_top >= m.name_bottom - 0.5, show);
      assert.ok(Math.abs(m.note_left - m.name_left) <= 0.5, show);
    }
  }
});

test('layout: on a phone with a notch the small orb rests below it, as far above the card as on a phone without one', { skip, timeout: 90000 }, async () => {
  const rows = await layout({ chromePath: CHROME, cases: only('idea', 'deck'), viewports: ['phone', 'big', 'small'] });
  const show = JSON.stringify(rows.map(r => ({ at: `${r.case} ${r.viewport}`, inset: r.safe_area, lava: r.lava, card: r.card && r.card.top })), null, 1);
  const gaps = rows.map(r => r.card.top - r.lava.bottom);
  for (const r of rows) assert.ok(r.lava.top >= ((r.safe_area && r.safe_area.top) || 0) + 8, show);
  // the notched phones (47px and 59px) keep the gap of the 320px phone with none
  assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 1, show);
});

test('layout: the big orb\'s line ends above the footer at every size, a phone on its side too', { skip, timeout: 90000 }, async () => {
  const rows = await layout({ chromePath: CHROME, cases: only('home') });
  const show = JSON.stringify(rows.map(r => ({ at: r.size, stage: r.stage, line: r.line, foot: r.foot })), null, 1);
  assert.equal(rows.length, 5, show);
  for (const r of rows) {
    assert.ok(r.line.bottom <= r.foot.top, show);
    assert.equal(r.scroll_w, r.vw, show);
  }
  // an upright phone and the laptop keep their orb: 72% of the short side, at most 520px
  for (const r of rows.filter(x => x.viewport !== 'side')) assert.ok(Math.abs(r.stage.width - Math.min(0.72 * Math.min(r.vw, r.vh), 520)) <= 1, show);
});

// short screens: an iPhone 17 Pro on its side in Safari (its bars leave 296px),
// a phone on its side in full screen, and two small phones on their side
const SHORT = [
  { name: 'safari-side', width: 874, height: 296, deviceScaleFactor: 3, mobile: true, notch: { left: 62, right: 62, bottom: 20 } },
  'side',
  { name: 'se-side', width: 667, height: 375, deviceScaleFactor: 2, mobile: true, notch: null },
  { name: 'small-side', width: 568, height: 320, deviceScaleFactor: 2, mobile: true, notch: null },
];
const inset = (r, side) => (r.safe_area && r.safe_area[side]) || 0;

test('layout: on a short screen the big orb takes the room above the footer and its line still ends above it; upright phones and the laptop keep the orb where it was', { skip, timeout: 120000 }, async () => {
  const rows = await layout({ chromePath: CHROME, cases: only('home'), viewports: [...SHORT, 'phone', 'big', 'small', 'laptop'] });
  const show = JSON.stringify(rows.map(r => ({ at: r.size, inset: r.safe_area, stage: r.stage, line: r.line, foot: r.foot })), null, 1);
  assert.equal(rows.length, 8, show);
  for (const r of rows) {
    const top = Math.max(24, inset(r, 'top'));
    assert.ok(r.line.bottom <= r.foot.top, show);
    assert.ok(r.stage.top >= top - 0.5, show);
    if (SHORT.some(s => (s.name || s) === r.viewport)) {
      // as big as the room between the top margin and the footer allows, once the line has
      // its two lines and 8px above the footer (before: 96px of 144 on the iPhone in Safari)
      assert.ok(r.stage.width >= r.foot.top - 8 - 55 - top - 1, show);
    } else {
      // upright phones and the laptop: 72% of the short side, at most 520px, centred as before
      assert.ok(Math.abs(r.stage.width - Math.min(0.72 * Math.min(r.vw, r.vh), 520)) <= 1, show);
      const mid = (top + r.vh - Math.max(24, inset(r, 'bottom'))) / 2;
      assert.ok(Math.abs((r.stage.top + r.line.bottom) / 2 - mid) <= 1, show);
    }
  }
});

// the big orb's dots: how many each frame draws, how many per square px of the
// orb, and how much of the sphere's disc is lit (alpha past 40 of 255)
const DOTS = `new Promise(function (done) {
  var c = document.getElementById('orb'), P = CanvasRenderingContext2D.prototype, arc = P.arc, n = 0, f0 = c.__orb.frame;
  P.arc = function () { n += 1; return arc.apply(this, arguments); };
  setTimeout(function () {
    P.arc = arc;
    var frames = c.__orb.frame - f0, W = c.width, H = c.height, img = c.getContext('2d').getImageData(0, 0, W, H).data;
    var R = Math.min(W, H) * 0.42, inside = 0, lit = 0;
    for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) { var dx = x - W / 2, dy = y - H / 2; if (dx * dx + dy * dy > R * R) continue; inside += 1; if (img[(y * W + x) * 4 + 3] > 40) lit += 1; }
    var size = c.getBoundingClientRect().width, dots = Math.round(n / frames);
    done({ size: Math.round(size), dots: dots, per_px: dots / (size * size), lit: lit / inside });
  }, 600);
})`;

test('layout: the big orb draws the dots its size holds, so a small orb on a phone on its side is as light as an upright phone\'s, and upright phones and the laptop draw what they always did', { skip, timeout: 150000 }, async () => {
  const promax = { name: 'promax', width: 440, height: 956, deviceScaleFactor: 3, mobile: true, notch: { top: 62, bottom: 34 } };
  const rows = await layout({ chromePath: CHROME, cases: only('home'), viewports: [...SHORT, 'phone', 'big', 'small', promax, 'laptop', { name: 'window', width: 900, height: 600, deviceScaleFactor: 1, mobile: false, notch: null }], probe: DOTS });
  const show = JSON.stringify(rows.map(r => ({ at: r.size, ...r.probe })), null, 1);
  const at = name => rows.find(r => r.viewport === name).probe;
  for (const v of ['phone', 'big', 'small', 'promax']) assert.equal(at(v).dots, 5500, show);
  assert.equal(at('laptop').dots, 11000, show);
  // never denser than the narrowest upright phone's orb (5500 on 230px), never sparser than the laptop's (11000 on 520px)
  for (const r of rows) assert.ok(r.probe.per_px <= 5500 / (230 * 230) * 1.02 && r.probe.per_px >= 11000 / (520 * 520) * 0.98, show);
  // and as light to look at: before, the iPhone on its side lit 72% of its sphere, a solid ball; upright phones light 8 to 14%
  const upright = Math.max(...['phone', 'big', 'small'].map(v => at(v).lit));
  for (const r of rows) assert.ok(r.probe.lit <= upright * 1.25, show);
});

test('layout: on the calm line the footer never lands on the card, with the phone on its side or a note open, and the sphere stays put', { skip, timeout: 120000 }, async () => {
  const probe = `(function () {
    function R(n) { var b = n.getBoundingClientRect(); return { top: b.top + scrollY, bottom: b.bottom + scrollY }; }
    var b = document.getElementById('bet');
    return { field: R(b.querySelector('.field')), time: R(b.querySelector('.waittime')), foot: R(document.getElementById('foot')), stage: R(document.getElementById('stage')), card_top: R(b).top };
  })()`;
  const rows = await layout({ chromePath: CHROME, cases: only('wait', 'wait-notes'), probe });
  const show = JSON.stringify(rows.map(r => ({ at: `${r.case} ${r.size}`, ...r.probe })), null, 1);
  for (const r of rows) {
    const p = r.probe;
    // the box and every line of words end above the footer, and the sphere above the card
    assert.ok(p.field.bottom <= p.foot.top, show);
    assert.ok(p.time.bottom <= p.foot.top, show);
    assert.ok(p.stage.bottom <= p.card_top, show);
    assert.equal(r.scroll_w, r.vw, show);
  }
  // upright phones and the laptop keep the footer at the bottom of the screen
  for (const r of rows.filter(x => x.case === 'wait' && x.viewport !== 'side')) assert.ok(Math.abs(r.probe.foot.bottom - (r.vh - Math.max(20, (r.safe_area && r.safe_area.bottom) || 0))) <= 1, show);
});

test('layout: with a notched phone on its side the wide cards start past the notch, and upright phones keep 24px sides', { skip, timeout: 90000 }, async () => {
  const rows = await layout({ chromePath: CHROME, cases: only('team', 'deck', 'idea'), viewports: ['side', 'phone', 'small'] });
  const show = JSON.stringify(rows.map(r => ({ at: `${r.case} ${r.size}`, inset: r.safe_area, card: r.card })), null, 1);
  for (const r of rows) {
    const inset = r.safe_area || {};
    const side = Math.max(24, inset.left || 0, inset.right || 0);
    assert.ok(r.card.left >= Math.max(24, inset.left || 0) - 0.5, show);
    assert.ok(r.vw - r.card.right >= Math.max(24, inset.right || 0) - 0.5, show);
    if (r.viewport !== 'side') assert.equal(r.card.left, 24, show);
    else if (r.case !== 'idea') assert.ok(Math.abs(r.card.left - side) <= 0.5, show);
    assert.equal(r.scroll_w, r.vw, show);
  }
});

// every row of small links on the card: its lines (by the links on them),
// whether a dot that shows sits between two links on one line, and each
// line's middle against the card's
const LINK_ROWS = `Array.prototype.filter.call(document.querySelectorAll('#bet .links'), function (row) { return row.querySelector('button'); }).map(function (row) {
  var card = document.getElementById('bet').getBoundingClientRect();
  var lines = {};
  Array.prototype.forEach.call(row.querySelectorAll('button'), function (b) {
    var r = b.getBoundingClientRect(), k = Math.round(r.top);
    lines[k] = lines[k] || { left: Infinity, right: -Infinity, bottom: r.bottom, links: [] };
    lines[k].left = Math.min(lines[k].left, r.left); lines[k].right = Math.max(lines[k].right, r.right); lines[k].links.push(b.textContent);
  });
  // a group's heading words ("who it is for:") are part of their line
  if (row.firstChild && row.firstChild.nodeType === 3) {
    var range = document.createRange(); range.selectNode(row.firstChild);
    Array.prototype.forEach.call(range.getClientRects(), function (t) {
      var mid = (t.top + t.bottom) / 2;
      Object.keys(lines).forEach(function (k) { if (mid >= Number(k) && mid <= lines[k].bottom) { lines[k].left = Math.min(lines[k].left, t.left); lines[k].right = Math.max(lines[k].right, t.right); } });
    });
  }
  var dots = Array.prototype.filter.call(row.querySelectorAll('.sep'), function (s) { return getComputedStyle(s).display !== 'block'; }).map(function (s) {
    var a = s.previousElementSibling.getBoundingClientRect(), z = s.nextElementSibling.getBoundingClientRect();
    return { between: s.previousElementSibling.textContent + ' | ' + s.nextElementSibling.textContent, one_line: Math.abs(a.top - z.top) <= 1 };
  });
  // a job card's previous and next sit at the right of its head, beside the count, not centered
  return { pager: Boolean(row.closest('.deckhead')), lines: Object.keys(lines).map(function (k) { var l = lines[k]; return { links: l.links, off_center: Math.round(((l.left + l.right) / 2 - (card.left + card.right) / 2) * 10) / 10 }; }), dots: dots };
})`;

test('layout: a row of small links that wraps keeps every dot between two links on one line, and every line is centered', { skip, timeout: 90000 }, async () => {
  const rows = await layout({ chromePath: CHROME, cases: only('deck', 'swap', 'idea', 'reply'), viewports: ['phone', 'small', 'laptop'], probe: LINK_ROWS });
  const show = JSON.stringify(rows.map(r => ({ at: `${r.case} ${r.size}`, rows: r.probe })), null, 1);
  let wrapped = 0;
  for (const r of rows) {
    for (const row of r.probe) {
      if (row.lines.length > 1) wrapped += 1;
      for (const d of row.dots) assert.ok(d.one_line, show);
      // the side of a link's own space (the dot and its gaps) is the only give
      if (!row.pager) for (const l of row.lines) assert.ok(Math.abs(l.off_center) <= 8, show);
    }
  }
  // the swap card's two choices wrap on the phones, so the case is really measured
  assert.ok(wrapped >= 2, show);
});


// every title, body, line, and label to read on the card: how many lines
// it takes and the words on its last line
const LAST_LINES = `Array.prototype.map.call(document.querySelectorAll('#bet h1, #bet .why, #bet .mission, #bet .option .t, #bet .option .w, #bet .choice .w, #bet button.choice:not(:has(.t))'), function (n) {
  var words = [], walker = document.createTreeWalker(n, NodeFilter.SHOW_TEXT);
  for (var t = walker.nextNode(); t; t = walker.nextNode()) {
    var re = /\\S+/g, m;
    while ((m = re.exec(t.textContent))) {
      var r = document.createRange(); r.setStart(t, m.index); r.setEnd(t, m.index + m[0].length);
      var rects = Array.prototype.filter.call(r.getClientRects(), function (x) { return x.width > 0; });
      // a word too long for a line (an email address) breaks across lines; it counts where it ends
      if (rects.length) words.push({ w: m[0], top: Math.round(rects[rects.length - 1].top), broken: Math.round(rects[0].top) !== Math.round(rects[rects.length - 1].top) });
    }
  }
  var tops = [];
  words.forEach(function (x) { if (tops.indexOf(x.top) < 0) tops.push(x.top); });
  var lastWords = words.filter(function (x) { return x.top === tops[tops.length - 1]; });
  var last = lastWords.map(function (x) { return x.w; });
  // a word alone on the last line could share it only with the word before it: how wide the two are together, and the line
  var pair = null, room = null;
  if (last.length === 1 && words.length > 1) {
    var s = getComputedStyle(n), two = n.appendChild(document.createElement('span'));
    two.style.whiteSpace = 'nowrap';
    two.textContent = words[words.length - 2].w + ' ' + last[0];
    pair = Math.round(two.getBoundingClientRect().width * 10) / 10;
    n.removeChild(two);
    room = n.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
  }
  return { what: n.tagName.toLowerCase() + '.' + n.className, lines: tops.length, words: words.length, last: last.join(' '), broken: lastWords.some(function (x) { return x.broken; }), pair_px: pair, room_px: room };
})`;

const FOOTER_BOX = `(function () {
  // the footer's own box, so the check holds on the team card too, where its team link steps out
  var foot = document.getElementById('foot'), f = foot.getBoundingClientRect(), b = document.getElementById('bet');
  var c = b.hidden ? null : b.getBoundingClientRect();
  return { foot_bottom: Math.round((f.bottom + scrollY) * 10) / 10, foot_top: f.top + scrollY + parseFloat(getComputedStyle(foot).paddingTop), card_bottom: c ? c.bottom + scrollY : null, waiting: document.body.classList.contains('waiting') };
})()`;

const FIELD_EDGES = `Array.prototype.map.call(document.querySelectorAll('#bet .field'), function (f) {
  function lum(c) { var v = String(c).match(/[\\d.]+/g).slice(0, 3).map(function (x) { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; }
  var a = lum(getComputedStyle(f).borderTopColor), b = lum(getComputedStyle(document.body).backgroundColor);
  return Math.round((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) * 100) / 100;
})`;

const TYPE_SIZES = `(function () {
  var sizes = {};
  var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (var t = walker.nextNode(); t; t = walker.nextNode()) {
    var p = t.parentElement;
    if (!String(t.textContent).trim() || !p || p.closest('.grid') || p.closest('[aria-hidden="true"]') || !p.closest('#bet, #foot, #line')) continue;
    var s = getComputedStyle(p);
    if (s.display === 'none' || s.visibility === 'hidden' || !p.getBoundingClientRect().width) continue;
    var h = p.closest('#bet h1');
    var px = parseFloat(s.fontSize);
    sizes[h && !h.classList.contains('said') ? 'title' : String(px)] = true;
  }
  var i = document.querySelector('#bet .field input');
  if (i) sizes[String(parseFloat(getComputedStyle(i).fontSize))] = true;
  return Object.keys(sizes).sort();
})()`;

const WORD_VIEWPORTS = ['phone', 'small', 'side', 'laptop'];
const FOOTER_VIEWPORTS = ['phone', 'big', 'small', 'laptop'];
let phoneRows;
function measurePhoneCards() {
  phoneRows ??= layout({
    chromePath: CHROME,
    viewports: ['phone'],
    probe: `({
      footer: ${FOOTER_BOX},
      edges: ${FIELD_EDGES},
      sizes: ${TYPE_SIZES},
      teamLink: getComputedStyle(document.getElementById('working')).display !== 'none',
      lastLines: ${LAST_LINES},
    })`,
  });
  return phoneRows;
}

let otherCardRows;
// Each screen's rows stand alone, so the screens are measured side by side, one Chrome each pair.
async function measureAllCards() {
  otherCardRows ??= Promise.all([['small', 'side'], ['laptop', 'big']].map(viewports => layout({
    chromePath: CHROME,
    viewports,
    probe: `({ footer: ${FOOTER_BOX}, lastLines: ${LAST_LINES} })`,
  })));
  const [phone, others] = await Promise.all([measurePhoneCards(), otherCardRows]);
  return [...phone, ...others.flat()];
}

test('layout: no title, body, or label leaves one word alone on its last line, on any card at any size', { skip, timeout: 180000 }, async () => {
  const rows = (await measureAllCards()).filter(r => WORD_VIEWPORTS.includes(r.viewport));
  assert.equal(rows.length, CASES.length * WORD_VIEWPORTS.length);
  const alone = [];
  let wrapped = 0;
  for (const r of rows) for (const p of r.probe.lastLines) {
    if (p.lines < 2 || p.broken) continue;
    wrapped += 1;
    // a last word that, with the word before it, is wider than the line can never share its line
    if (p.last.split(' ').length < 2 && !(p.pair_px > p.room_px + 0.5)) alone.push(`${r.case} ${r.size} ${p.what}: ${p.last} (${p.pair_px}px with the word before, ${p.room_px}px line)`);
  }
  assert.deepEqual(alone, []);
  assert.ok(wrapped >= 40, String(wrapped));
});

test('layout: a title ending in a long word keeps it beside the word before whenever the two fit on one line', { skip, timeout: 90000 }, async () => {
  // even lines alone leave the address by itself here, in the fonts of a Mac and of Linux
  const card = gmCard.yes({ id: 'yes:m1:step-4:pair', title: 'builder wants to email principals@schools.org', body: 'it goes out from the team inbox, so it waits for your yes.', request: { job: 'm1', key: 'm1:step-4:pair', hash: 'pair' } });
  const rows = await layout({ chromePath: CHROME, cases: [{ name: 'yes-pair', card }], viewports: ['side', 'laptop'], probe: LAST_LINES });
  const titles = rows.map(r => ({ at: r.size, ...r.probe.find(p => p.what.startsWith('h1')) }));
  const show = JSON.stringify(titles, null, 1);
  assert.equal(titles.length, 2, show);
  for (const t of titles) {
    assert.ok(t.lines >= 2, show);
    assert.deepEqual(t.last.split(' ').slice(-2), ['email', 'principals@schools.org'], show);
  }
});

test('layout: the calm line\'s open box shows its whole hint on every phone, centered where there is room and from the left on narrow ones', { skip, timeout: 90000 }, async () => {
  // Read once the box has settled: fonts loaded, every short animation done, two frames drawn.
  // The room is the input's box less its border and padding. input.clientWidth is not used:
  // some Chrome versions leave an input's padding out of it, which counts the padding twice.
  const probe = `document.fonts.ready.then(function () { return new Promise(function (done) {
    var tries = 0;
    (function settle() {
      var running = document.getAnimations().filter(function (a) { var t = a.effect && a.effect.getComputedTiming(); return a.playState === 'running' && t && t.endTime <= 3000; }).length;
      if (running && tries++ < 100) { setTimeout(settle, 50); return; }
      requestAnimationFrame(function () { requestAnimationFrame(function () {
        var i = document.querySelector('#bet .field input');
        var s = getComputedStyle(i), c = document.createElement('canvas').getContext('2d');
        c.font = s.fontWeight + ' ' + s.fontSize + ' ' + s.fontFamily;
        var box = i.getBoundingClientRect().width, pad = parseFloat(s.paddingLeft) + parseFloat(s.paddingRight), edge = parseFloat(s.borderLeftWidth) + parseFloat(s.borderRightWidth);
        done({ hint_px: c.measureText(i.placeholder).width, room_px: box - edge - pad, align: s.textAlign, box_px: box, client_px: i.clientWidth, padding_px: pad, border_px: edge, still_running: running, fonts: document.fonts.status, chrome: (navigator.userAgent.match(/Chrome\\/[\\d.]+/) || [''])[0] });
      }); });
    })();
  }); })`;
  const mini = { name: 'mini', width: 375, height: 667, deviceScaleFactor: 2, mobile: true, notch: null };
  const rows = await layout({ chromePath: CHROME, cases: only('wait'), viewports: ['small', mini, 'phone', 'big', 'laptop'], probe });
  const show = JSON.stringify(rows.map(r => ({ at: r.size, ...r.probe })), null, 1);
  for (const r of rows) assert.ok(r.probe.room_px >= r.probe.hint_px, show);
  assert.deepEqual(rows.map(r => r.probe.align), ['left', 'left', 'center', 'center', 'center'], show);
});

test('layout: an open box\'s edge is at least 3:1 against the page and every line of words at least 4.5:1, on every card', { skip, timeout: 120000 }, async () => {
  const rows = await measurePhoneCards();
  const boxes = rows.filter(r => r.probe.edges.length);
  const show = JSON.stringify(rows.map(r => ({ at: r.case, edges: r.probe.edges, low: r.words_low })), null, 1);
  assert.ok(boxes.length >= 1, show);
  for (const r of boxes) for (const edge of r.probe.edges) assert.ok(edge >= 3, show);
  for (const r of rows) assert.deepEqual(r.words_low, [], show);
});

test('layout: the phone\'s own text enlarging is off, so the words keep their sizes when the phone turns', { skip, timeout: 90000 }, async () => {
  const probe = `({ adjust: getComputedStyle(document.documentElement).textSizeAdjust, body: parseFloat(getComputedStyle(document.querySelector('#bet .why')).fontSize), quiet: parseFloat(getComputedStyle(document.querySelector('#bet .links button')).fontSize) })`;
  const rows = await layout({ chromePath: CHROME, cases: only('idea'), viewports: ['phone', 'side'], probe });
  const show = JSON.stringify(rows.map(r => ({ at: r.size, ...r.probe })), null, 1);
  for (const r of rows) assert.equal(r.probe.adjust, '100%', show);
  assert.deepEqual(rows.map(r => [r.probe.body, r.probe.quiet]), [[20, 17], [20, 17]], show);
});

test('layout: an answer that wraps keeps its lines at 1.3, so one long answer reads as one', { skip, timeout: 90000 }, async () => {
  const probe = `Array.prototype.map.call(document.querySelectorAll('#bet button.choice'), function (b) {
    var s = getComputedStyle(b), r = document.createRange(); r.selectNodeContents(b);
    var tops = {}; Array.prototype.forEach.call(r.getClientRects(), function (x) { tops[Math.round(x.top)] = 1; });
    return { label: b.textContent, lines: Object.keys(tops).length, ratio: Math.round(parseFloat(s.lineHeight) / parseFloat(s.fontSize) * 100) / 100, height: b.getBoundingClientRect().height };
  })`;
  const rows = await layout({ chromePath: CHROME, cases: only('question-long', 'reply'), viewports: ['phone', 'small'], probe });
  const show = JSON.stringify(rows.map(r => ({ at: `${r.case} ${r.size}`, answers: r.probe })), null, 1);
  const all = rows.flatMap(r => r.probe);
  assert.ok(all.some(a => a.lines >= 2), show);
  for (const a of all) assert.equal(a.ratio, 1.3, show);
  // a one-line answer still has its full tap height
  for (const a of all.filter(x => x.lines === 1)) assert.ok(a.height >= 52, show);
});

test('layout: the words inside every box start the same distance in: answers, idea choices, and open boxes', { skip, timeout: 90000 }, async () => {
  const probe = `Array.prototype.map.call(document.querySelectorAll('#bet button.choice, #bet button.option, #bet .field'), function (b) {
    var i = b.querySelector('input');
    var left;
    if (i) left = i.getBoundingClientRect().left + parseFloat(getComputedStyle(i).paddingLeft);
    else { var r = document.createRange(); r.selectNodeContents(b); left = r.getClientRects()[0].left; }
    return { what: b.className, inset: Math.round((left - b.getBoundingClientRect().left) * 10) / 10 };
  })`;
  const rows = await layout({ chromePath: CHROME, cases: only('question', 'choice', 'swap', 'wait'), viewports: ['small'], probe });
  const all = rows.flatMap(r => r.probe);
  const show = JSON.stringify(all, null, 1);
  assert.deepEqual([...new Set(all.map(b => b.what.split(' ')[0]))].sort(), ['choice', 'field', 'option'], show);
  for (const b of all) assert.equal(b.inset, 17, show);
});

test('layout: outside the team table the cards use three type sizes: 17 for quiet lines, 20 for what you read or answer, and the title', { skip, timeout: 120000 }, async () => {
  const rows = await measurePhoneCards();
  const show = JSON.stringify(rows.map(r => ({ at: r.case, sizes: r.probe.sizes })), null, 1);
  for (const r of rows) for (const size of r.probe.sizes) assert.ok(['17', '20', 'title'].includes(size), show);
  // the reply with its conversation really shows turns, answers, links, and its words
  const reply = rows.find(r => r.case === 'reply-thread');
  assert.deepEqual(reply.probe.sizes, ['17', '20'], show);
});


test('layout: in the team and job tables every cell of a row starts its words on one shared line', { skip, timeout: 90000 }, async () => {
  // a zero-size mark before each cell's first words sits on that line's baseline;
  // the words are wrapped first, so in a stacked cell (a flex line) the mark is
  // in their line and not a flex item of its own. Where a job card's row is
  // stacked on a phone, one line per column, each cell's column name (its
  // ::before, stood in for by a real span) is the line its words share.
  const probe = `(function () {
  var st = document.createElement('style'); st.textContent = '.probe-nb::before { content: none !important; }';
  document.head.appendChild(st);
  var at = function (parent, before) {
    var m = document.createElement('span'); m.style.cssText = 'display:inline-block;width:0;height:0;';
    parent.insertBefore(m, before);
    var y = Math.round(m.getBoundingClientRect().top * 10) / 10; m.remove(); return y;
  };
  var out = Array.prototype.map.call(document.querySelectorAll('#bet tbody tr'), function (tr) {
    return Array.prototype.map.call(tr.cells, function (td) {
      var walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT), t = walker.nextNode();
      while (t && !String(t.textContent).trim()) t = walker.nextNode();
      if (!t) return null;
      var wrap = document.createElement('span'); t.parentNode.insertBefore(wrap, t); wrap.appendChild(t);
      var cell = { stacked: getComputedStyle(td).display !== 'table-cell', y: at(wrap, t), label: null };
      if (cell.stacked && td.getAttribute('data-col')) {
        var b = getComputedStyle(td, '::before'), s = document.createElement('span');
        s.style.cssText = 'flex:' + b.flex + ';width:' + b.width + ';';
        s.textContent = td.getAttribute('data-col');
        td.classList.add('probe-nb'); td.insertBefore(s, td.firstChild);
        cell.label = at(s, s.firstChild); cell.y = at(wrap, t);
        s.remove(); td.classList.remove('probe-nb');
      }
      wrap.parentNode.insertBefore(t, wrap); wrap.remove();
      return cell;
    });
  });
  st.remove();
  return out;
})()`;
  const rows = await layout({ chromePath: CHROME, cases: only('team', 'deck'), viewports: ['phone', 'laptop'], probe });
  const show = JSON.stringify(rows.map(r => ({ at: `${r.case} ${r.size}`, baselines: r.probe })), null, 1);
  for (const r of rows) {
    assert.ok(r.probe.length >= 1, show);
    for (const row of r.probe) {
      const cells = row.filter(c => c != null);
      if (cells.every(c => c.stacked)) {
        // one line per column, top to bottom, each column's name level with its words
        for (const c of cells) assert.ok(c.label != null && Math.abs(c.label - c.y) <= 1, show);
        for (let i = 1; i < cells.length; i++) assert.ok(cells[i].y > cells[i - 1].y, show);
        continue;
      }
      const ys = cells.map(c => c.y);
      assert.ok(Math.max(...ys) - Math.min(...ys) <= 1, show);
    }
  }
});

test('layout: a word longer than the screen, like an email address, breaks inside the card instead of pushing the page sideways', { skip, timeout: 90000 }, async () => {
  const probe = `(function () {
    var card = document.getElementById('bet').getBoundingClientRect(), out = 0;
    Array.prototype.forEach.call(document.querySelectorAll('#bet h1, #bet .why'), function (n) {
      var r = document.createRange(); r.selectNodeContents(n);
      Array.prototype.forEach.call(r.getClientRects(), function (x) { out = Math.max(out, x.right - card.right); });
    });
    return Math.round(out * 10) / 10;
  })()`;
  const rows = await layout({ chromePath: CHROME, cases: only('yes-long-words'), viewports: ['small', 'phone', 'side', 'laptop'], probe });
  const show = JSON.stringify(rows.map(r => ({ at: r.size, scroll_w: r.scroll_w, vw: r.vw, past_card_px: r.probe })), null, 1);
  for (const r of rows) {
    assert.equal(r.scroll_w, r.vw, show);
    assert.ok(r.probe <= 0.5, show);
  }
});

test('layout: the footer sits at the bottom of the screen on every card that fits, where it sits on the big orb, and 28px under a taller card', { skip, timeout: 180000 }, async () => {
  const rows = (await measureAllCards()).filter(r => FOOTER_VIEWPORTS.includes(r.viewport));
  assert.equal(rows.length, CASES.length * FOOTER_VIEWPORTS.length);
  const show = JSON.stringify(rows.map(r => ({ at: `${r.case} ${r.size}`, ...r.probe.footer })), null, 1);
  for (const v of FOOTER_VIEWPORTS) {
    const at = rows.filter(r => r.viewport === v && !r.probe.footer.waiting);
    const homeBottom = at.find(r => r.case === 'home').probe.footer.foot_bottom;
    let fit = 0;
    for (const r of at.filter(x => x.case !== 'home')) {
      const footer = r.probe.footer;
      if (footer.card_bottom + 28 + 44 <= homeBottom) { fit += 1; assert.equal(footer.foot_bottom, homeBottom, show); } else assert.ok(footer.foot_top >= footer.card_bottom + 28 - 0.5, show);
    }
    assert.ok(fit >= 8, show);
  }
});

test('layout: when the team table scrolls sideways on a phone the name column keeps its heading over it', { skip, timeout: 90000 }, async () => {
  const probe = `(function () {
    var grid = document.querySelector('#bet .grid'), th = grid.querySelector('th.member'), td = grid.querySelector('td.member'), role = grid.querySelector('th.role');
    var before = th.getBoundingClientRect().left;
    grid.scrollLeft = 200;
    var out = { scrolled: grid.scrollLeft, head_moved: Math.abs(th.getBoundingClientRect().left - before), head_over_names: Math.abs(th.getBoundingClientRect().left - td.getBoundingClientRect().left), head_on_top: document.elementFromPoint(th.getBoundingClientRect().left + 10, th.getBoundingClientRect().top + 10) === th, role_left: role.getBoundingClientRect().left };
    grid.scrollLeft = 0;
    return out;
  })()`;
  const rows = await layout({ chromePath: CHROME, cases: only('team'), viewports: ['phone', 'small'], probe });
  const show = JSON.stringify(rows.map(r => ({ at: r.size, ...r.probe })), null, 1);
  for (const r of rows) {
    assert.ok(r.probe.scrolled >= 100, show);
    assert.ok(r.probe.head_moved <= 0.5, show);
    assert.ok(r.probe.head_over_names <= 0.5, show);
    assert.equal(r.probe.head_on_top, true, show);
  }
});

// Swiped all the way sideways, where each status line starts against the right
// edge of the held names, and every line of each status: none may start under them.
const STATUS_AT_END = `(function () {
  var grid = document.querySelector('#bet .grid');
  grid.scrollLeft = grid.scrollWidth;
  var out = Array.prototype.map.call(grid.querySelectorAll('tbody tr'), function (tr) {
    var held = tr.querySelector('td.member').getBoundingClientRect().right, s = tr.querySelector('td.status');
    var r = document.createRange(); r.selectNodeContents(s);
    var lefts = Array.prototype.map.call(r.getClientRects(), function (x) { return x.left; });
    return { name: tr.querySelector('td.member').textContent, held_right: +held.toFixed(1), cell_left: +s.getBoundingClientRect().left.toFixed(1), first_letter: +Math.min.apply(null, lefts).toFixed(1), width: +s.getBoundingClientRect().width.toFixed(1), lines: lefts.length };
  });
  grid.scrollLeft = 0;
  return { scrolls: grid.scrollWidth > grid.clientWidth + 1, rows: out };
})()`;
const LONG_NAMES = gmCard.team({ id: 'team~long', rows: [
  { member: 'customer-success-lead', role: 'answers customers', ovr: '··', engine: 'tool one m-one', status: 'idle', sentence: 'idle: no work in the last day' },
  { member: 'coordinator', role: 'coordinator', ovr: '80', engine: 'tool one m-one', status: 'working', sentence: 'working: launch a try page for any public repo, about 4 hours left' },
] });
const PHONES = [[320, 568], [360, 780], [375, 667], [390, 844], [402, 874], [430, 932]].map(([width, height]) => ({ name: `${width}`, width, height, deviceScaleFactor: 3, mobile: true, notch: null }));

test('layout: swiped all the way sideways on any phone from 320px up, every status line starts beside the held names, never under them, and a laptop keeps its 16rem column', { skip, timeout: 150000 }, async () => {
  const cases = [...only('team'), { name: 'team-long-names', card: LONG_NAMES }];
  const rows = await layout({ chromePath: CHROME, cases, viewports: [...PHONES, 'side', 'laptop'], probe: STATUS_AT_END });
  const show = JSON.stringify(rows.map(r => ({ at: `${r.case} ${r.size}`, ...r.probe })), null, 1);
  assert.equal(rows.length, 16, show);
  for (const r of rows) {
    for (const row of r.probe.rows) {
      // before: at 390 the first 55px of every status sat under the names ("vorking" for "working")
      assert.ok(row.first_letter >= row.held_right - 0.5, show);
      assert.ok(row.cell_left >= row.held_right - 0.5, show);
    }
  }
  // with room to spare (a laptop, a phone on its side) the status column keeps at least 16rem
  for (const r of rows.filter(x => x.viewport === 'laptop' || x.viewport === 'side')) for (const row of r.probe.rows) assert.ok(row.width >= 256, show);
  // the upright phones still scroll the table sideways, and the laptop never does
  for (const r of rows.filter(x => x.viewport !== 'side')) assert.equal(r.probe.scrolls, r.viewport !== 'laptop', show);
});

test('layout: a phone turned upright with the team open still keeps every status line beside the held names', { skip, timeout: 90000 }, async () => {
  const desk = trace.cardDesk(LONG_NAMES, async (a, { card }) => ({ card }));
  const out = await trace.onPhone(desk, CHROME, async (p, send) => {
    await p.until("Boolean(document.querySelector('#bet tbody tr')) && document.getElementById('bet').classList.contains('up')", 'the team', 8000);
    const side = await p.run(STATUS_AT_END);
    await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 3, mobile: true });
    await new Promise(r => setTimeout(r, 400));
    return { side, upright: await p.run(STATUS_AT_END) };
  }, { width: 780, height: 360, deviceScaleFactor: 3, mobile: true });
  const show = JSON.stringify(out, null, 1);
  assert.equal(out.upright.scrolls, true, show);
  for (const row of out.upright.rows) assert.ok(row.first_letter >= row.held_right - 0.5, show);
});

test('layout: on the team card the footer does not offer the team again; on every other card it does', { skip, timeout: 90000 }, async () => {
  const cases = only('home', 'idea', 'team', 'member', 'deck', 'swap', 'wait').map(c => c.name);
  const rows = (await measurePhoneCards()).filter(r => cases.includes(r.case));
  assert.deepEqual(rows.map(r => [r.case, r.probe.teamLink]), [['home', true], ['idea', true], ['team', false], ['member', true], ['deck', true], ['swap', true], ['wait', true]]);
});

// the Orb 1-on-1: a flow reply keeps its box open, shows the turns above it,
// the team it handed work to, an off-screen nudge, and the model in the footer
test('layout: a flow reply shows the thread, delegated work, the irl nudge, an open box, and the orb model in the footer', { skip, timeout: 90000 }, async () => {
  const card = {
    id: 'flow-1', kind: 'reply', flow: true, title: 'sure. builder has the pricing page.', options: [],
    thread: [{ who: 'owner', text: 'can someone fix pricing' }, { who: 'orb', text: 'on it' }],
    delegated: [{ member: 'builder', task: 'fix the pricing page', status: 'started' }, { member: 'writer', task: '<b>x</b>', status: 'failed' }],
    irl: { action: 'call Sam about the renewal', why: 'it closes friday' },
    input: { placeholder: 'say something', max: 2000, action: 'say' },
  };
  const env = () => ({ ok: true, card, status: 'ready', queue: 0, team_working: 0, needs_you: 0, orb_model: { engine: 'claude', model: 'opus-5.5', label: 'opus 5.5', source: 'roster' } });
  const desk = { card: () => env(), act: async () => { return { status: 200, body: env() }; } };
  const out = await trace.onPhone(desk, CHROME, async (p) => {
    await p.until("Boolean(document.querySelector('#bet .irl-card'))", 'the flow card', 8000);
    const seen = await p.run(`(function () {
      var m = document.getElementById('orb-model'), b = document.getElementById('bet');
      var t = b.querySelector('.thread.flow'), h = b.querySelector('h1');
      return {
        model: m.hidden ? null : m.textContent, aria: m.getAttribute('aria-label'),
        threadAbove: Boolean(t && (t.compareDocumentPosition(h) & 4)),
        rows: Array.prototype.map.call(b.querySelectorAll('.delegated li'), function (li) { return li.textContent; }),
        bold: b.querySelectorAll('.delegated b').length,
        irl: b.querySelector('.irl-card .irl-action').textContent, why: b.querySelector('.irl-card .irl-why').textContent,
        open: Boolean(b.querySelector('.sayline .field.stay input')), max: (b.querySelector('.sayline input') || {}).maxLength,
      };
    })()`);
    await new Promise(r => setTimeout(r, 1500));
    // the server side of { open: 'orb_model' } belongs to gm-phone.js; here, the tap's request
    await p.run("(function () { var f = window.fetch; window.__sent = []; window.fetch = function (u, o) { if (o && o.body) window.__sent.push(JSON.parse(o.body)); return f.apply(this, arguments); }; document.getElementById('orb-model').click(); })()");
    await new Promise(r => setTimeout(r, 300));
    seen.sent = await p.run("window.__sent.map(function (b) { return b.open; })");
    return seen;
  }, { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  const show = JSON.stringify(out, null, 1);
  assert.equal(out.model, 'opus 5.5', show);
  assert.equal(out.aria, 'orb model: opus 5.5. tap to change', show);
  assert.equal(out.threadAbove, true, show);
  assert.equal(out.rows.length, 2, show);
  assert.equal(out.bold, 0, show);
  assert.match(out.rows[0], /builder.*fix the pricing page.*started/, show);
  assert.equal(out.irl, 'call Sam about the renewal', show);
  assert.equal(out.why, 'it closes friday', show);
  assert.equal(out.open, true, show);
  assert.equal(out.max, 2000, show);
  assert.deepEqual(out.sent, ['orb_model'], show);
});
