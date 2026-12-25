'use strict';

const assert = require('node:assert/strict');
const { sendReceipt } = require('..');

const sent = [];
sendReceipt(
  { name: 'Ana', phone: '555', items: [{ title: 'mug', cents: 1000, count: 2 }] },
  { mail: (text) => sent.push(text), sms: (_to, text) => sent.push(text) },
);
assert.match(sent[0], /Total: \$20\.00/);
assert.match(sent[1], /You paid \$20\.00/);
console.log('receipts ok');
