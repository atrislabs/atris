'use strict';

const assert = require('node:assert/strict');
const { launch } = require('../../scripts/gm-phone-trace');

// Runs in Chromium. Measure the text itself, not its flex container.
async function visibleLines(selectors) {
  await document.fonts.ready;
  return selectors.map(selector => {
    const el = document.querySelector(selector);
    if (!el || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
    const range = document.createRange();
    range.selectNodeContents(el);
    const { left, top, right, bottom, width, height } = range.getBoundingClientRect();
    const center = document.elementFromPoint(left + width / 2, top + height / 2);
    if (!width || !height || left < 0 || top < 0 || right > innerWidth || bottom > innerHeight ||
        !el.contains(center) || getComputedStyle(el).color === 'rgba(0, 0, 0, 0)') return null;
    return { text: el.innerText.trim(), left, top, right, bottom };
  });
}

async function checkFirstCard(chromePath, html, expected = {
  '.headline': 'Saturday market', '.sub': 'Fresh bread at 9 AM', '.mark': 'Maple Bakery',
}, viewports = [[1200, 630], [390, 844], [844, 390]]) {
  const chrome = await launch(chromePath);
  const { send } = chrome;
  const timer = setTimeout(() => chrome.close(), 20000);
  try {
    // Load only the bytes the installed CLI wrote. No external fonts or server.
    await send('Network.enable');
    await send('Network.setBlockedURLs', { urls: ['*'] });
    const { frameTree } = await send('Page.getFrameTree');
    await send('Page.setDocumentContent', { frameId: frameTree.frame.id, html });
    let original;
    for (const [width, height] of viewports) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1200 });
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression: '(' + visibleLines.toString() + ')(' + JSON.stringify(Object.keys(expected)) + ')', awaitPromise: true, returnByValue: true,
      });
      assert.ok(!exceptionDetails, exceptionDetails?.exception?.description);
      const lines = result.value;
      assert.deepEqual(lines.map(line => line?.text), Object.values(expected),
        `Card details must all be visible at ${width} × ${height}`);
      assert.ok(lines.every((line, i) => !i || lines[i-1].bottom <= line.top),
        `Card details must not overlap at ${width} × ${height}`);
      original ||= lines;
    }
    return original;
  } finally {
    clearTimeout(timer);
    chrome.close();
  }
}

module.exports = { checkFirstCard };
