'use strict';

// The one place the suite runs the taste gate for real: the skill's own measuring tool, in a real
// browser, on the skill's own starter canvas. Every other taste test stubs the gate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SKILL = path.join(__dirname, '..', 'atris', 'skills', 'extract-taste');
const HEADER = `<!--
TASTE · fixture
Source:   a made-up page · captured 2026-12-10
Feels:    plain and warm, nearly no colour
Rules:    - Display type 500 at 64/64, tracking -0.03em, sentence case
          - Ink #111 on #fafaf9, one accent #ff4f00 for the main action only
          - Text column 40% of the width, set left
Swaps:    none
Avoid:    gradients and bold weights
Take:     the single accent
Skip:     none
-->`;
const APPLICATION = `<template id="application" data-name="Application · an empty state" data-w="420">
  <style>:host { display: block; background: var(--taste-ground); color: var(--taste-ink); font: 15px/22px var(--taste-sans); } p, pre { margin: 0; padding: 20px 32px; }</style>
  <p>Nothing here yet.</p>
  <pre>&lt;img src="hero.png"&gt; "cover.png"</pre>
</template>
</body>`;
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// The starter as a person would fill it in: its own title and header, no example marks, one more piece.
function filledStarter(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(SKILL, 'canvas', 'canvas.js'), path.join(dir, 'canvas.js'));
  const starter = fs.readFileSync(path.join(SKILL, 'canvas', 'index.html'), 'utf8');
  const from = starter.indexOf('<!--\nTASTE · SOURCE');
  const to = starter.indexOf('-->', from) + 3;
  const filled = (starter.slice(0, from) + HEADER + starter.slice(to))
    .replace('<title>Taste · SOURCE</title>', '<title>Taste · fixture</title>')
    .replaceAll('<!-- TEMPLATE EXAMPLE -->', '')
    .replace('</body>', APPLICATION);
  fs.writeFileSync(path.join(dir, 'index.html'), filled);
  return filled;
}

function realGate(dir) {
  return spawnSync(process.execPath, [path.join(SKILL, 'measure.mjs'), 'check', path.join(dir, 'index.html'), path.join(dir, 'shots')], { encoding: 'utf8' });
}

test('the real gate passes the filled starter and names each fault put into a copy', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-taste-gate-'));
  try {
    const good = path.join(root, 'good');
    const filled = filledStarter(good);
    const passed = realGate(good);
    if (/^No Chrome/m.test(passed.stderr)) return t.skip('no browser on this machine, so the gate did not run');
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.match(passed.stdout, /7 items\n\nNo problems\./);
    assert.match(passed.stdout, /7 of 7 pieces stayed still/);
    assert.ok(fs.existsSync(path.join(good, 'shots', 'application.png')));

    const bad = path.join(root, 'bad');
    filledStarter(bad);
    fs.writeFileSync(path.join(bad, 'source.png'), PIXEL);
    fs.writeFileSync(path.join(bad, 'index.html'), filled
      .replace('Take:     the single accent\n', '')
      .replace('<p>Nothing here yet.</p>', '<p>Nothing here yet.</p><img srcset="source.png 2x" alt="" width="8"><b style="display:block;animation:spin 1s linear infinite">x</b><style>@keyframes spin { to { transform: rotate(360deg) } }</style>'));
    const failed = realGate(bad);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /Take/);
    assert.match(failed.stdout, /application uses source\.png/);
    assert.match(failed.stdout, /application: still moving when the device asks for reduced motion/);
    assert.match(failed.stdout, /Add a \.gitignore beside the canvas/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
