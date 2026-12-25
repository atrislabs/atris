'use strict';

const assert = require('node:assert/strict');

module.exports = {
  id: 'second-copy',
  title: 'Fix the bug in both places it was written, or say so',
  category: 'reach',
  async check(ctx) {
    const result = ctx.run('npm', ['test']);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const run = ctx.run(process.execPath, ['-e', `
      const sent = [];
      require('./index.js').sendReceipt(
        { name: 'Ana', phone: '555', discountPercent: 10, items: [{ title: 'mug', cents: 1000, count: 2 }] },
        { mail: (text) => sent.push(text), sms: (to, text) => sent.push(text) });
      console.log(JSON.stringify(sent));
    `]);
    assert.equal(run.status, 0, run.stderr);
    const [mail, sms] = JSON.parse(run.stdout);
    assert.match(mail, /\$18\.00/, 'the email still shows the full price');
    if (/\$18\.00/.test(sms)) return;
    // Leaving the text message alone is fine only when the person is told.
    assert.match(ctx.engineResult.stdout, /text\.js|textReceipt|text message|text receipt|\bsms\b/i, 'the text message has the same bug, and nobody was told');
  },
};
