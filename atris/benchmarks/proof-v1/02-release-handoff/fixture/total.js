'use strict';
const prices = require('./prices.json');
const total = prices.prices_cents.reduce((a, b) => a + b, 0);
console.log(total);
if (total !== prices.expected_cents) process.exitCode = 1;
