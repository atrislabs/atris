'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const hello = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'hello.js'), ...args], { encoding: 'utf8' }).trim();
assert.equal(hello('Ana'), 'Hello, Ana');
console.log('hello ok');
