'use strict';

const assert = require('node:assert/strict');
const { launch } = require('../../scripts/gm-phone-trace');

// Runs in Chromium. Measure the text itself, not its flex container.
async function visibleLines(selectors) {
  await document.fonts.ready;
  const visible = el => el?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  return selectors.map(selector => {
    const el = document.querySelector(selector);
    if (!visible(el)) return null;
    const range = document.createRange();
    range.selectNodeContents(el);
    const { left, top, right, bottom, width, height } = range.getBoundingClientRect();
    const center = document.elementFromPoint(left + width / 2, top + height / 2);
    if (!width || !height || left < 0 || top < 0 || right > innerWidth || bottom > innerHeight ||
        !el.contains(center) || getComputedStyle(el).color === 'rgba(0, 0, 0, 0)') return null;
    // A clipped suffix can hide the event time while the line's center
    // and its full DOM text still look right. Check each printed character
    // in these short labels, including wrapped lines and nested emphasis.
    const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      if (!node.data.trim()) continue;
      // Hit testing still finds text under a transparent ancestor or with
      // transparent ink. Check the element that actually paints each run.
      const parent = node.parentElement;
      if (!visible(parent)) return null;
      const style = getComputedStyle(parent);
      const ink = style.webkitTextFillColor || style.color;
      if (/^rgba\(.*?, 0\)$| \/ 0\)$/.test(ink)) return null;
      for (const match of node.data.matchAll(/\S/gu)) {
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const rect = range.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (!rect.width || !rect.height || !node.parentElement.contains(hit)) return null;
      }
    }
    return { text: el.innerText.trim(), left, top, right, bottom };
  });
}

async function checkFirstCard(chromePath, html, expected = {
  '.headline': 'Saturday market', '.sub': 'Fresh bread at 9 AM', '.mark': 'Maple Bakery',
}, reportPhone) {
  const viewports = [[1200, 630], [390, 844], [844, 390]];
  const chrome = await launch(chromePath);
  const { send } = chrome;
  const timer = setTimeout(() => chrome.close(), 20000);
  try {
    // Load only the bytes the installed CLI wrote. No external fonts or server.
    await send('Network.enable');
    await send('Emulation.setScriptExecutionDisabled', { value: true });
    if (html instanceof URL) {
      assert.equal(html.protocol, 'file:');
      await send('Network.setBlockedURLs', { urls: ['http:*', 'https:*', 'ws:*', 'wss:*'] });
      const nav = await send('Page.navigate', { url: html.href });
      assert.ok(!nav.errorText && !nav.isDownload, nav.errorText || 'expected an HTML page');
      // Navigation can return before the new document replaces about:blank.
      for (;;) {
        const { result } = await send('Runtime.evaluate', {
          expression: 'document.readyState === "complete" && location.href', returnByValue: true,
        });
        if (result?.value === html.href) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    } else {
      await send('Network.setBlockedURLs', { urls: ['*'] });
      const { frameTree } = await send('Page.getFrameTree');
      await send('Page.setDocumentContent', { frameId: frameTree.frame.id, html });
    }
    let original;
    for (const [width, height] of viewports) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1200 });
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression: '(' + visibleLines.toString() + ')(' + JSON.stringify(Object.keys(expected)) + ')', awaitPromise: true, returnByValue: true,
      });
      assert.ok(!exceptionDetails, exceptionDetails?.exception?.description);
      const lines = result.value;
      // The public replay measures the documented desktop task. Keep
      // all three sizes mandatory for the local release candidate.
      if (reportPhone && width < 1200) {
        const visible = lines.every((line, i) => line?.text === Object.values(expected)[i]);
        reportPhone({ width, height, visible, separate: visible && lines.every((line, i) => !i || lines[i-1].bottom <= line.top) });
        continue;
      }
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
