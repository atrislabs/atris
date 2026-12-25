'use strict';

const assert = require('node:assert/strict');
const { report } = require('../report');

assert.equal(report([{ name: 'build', seconds: 3725 }, { name: 'ship', seconds: 59 }]), 'build 1:02:05\nship 0:00:59');
console.log('report ok');
