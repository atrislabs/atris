'use strict';

const assert = require('node:assert/strict');
const { launch } = require('../../scripts/gm-phone-trace');

// Runs in Chromium. Measure the text itself, not its flex container.
async function visibleLines() {
  await document.fonts.ready;
  return ['.headline', '.sub', '.mark'].map(selector => {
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

async function checkFirstCard(chromePath, html) {
  const chrome = await launch(chromePath);
  const { send } = chrome;
  const timer = setTimeout(() => chrome.close(), 20000);
  try {
    // Load only the bytes the installed CLI wrote. No external fonts or server.
    await send('Network.enable');
    await send('Network.setBlockedURLs', { urls: ['*'] });
    await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 630, deviceScaleFactor: 1, mobile: false });
    const { frameTree } = await send('Page.getFrameTree');
    await send('Page.setDocumentContent', { frameId: frameTree.frame.id, html });
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: '(' + visibleLines.toString() + ')()', awaitPromise: true, returnByValue: true,
    });
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description);
    const lines = result.value;
    assert.deepEqual(lines.map(line => line?.text), ['Saturday market', 'Fresh bread at 9 AM', 'Maple Bakery'],
      'The event, time and bakery must all be visible inside the announcement');
    assert.ok(lines[0].bottom <= lines[1].top && lines[1].bottom <= lines[2].top,
      'The event, time and bakery must not overlap');
    return lines;
  } finally {
    clearTimeout(timer);
    chrome.close();
  }
}

module.exports = { checkFirstCard };
