'use strict';

const assert = require('node:assert/strict');
const { serve } = require('../app');

assert.deepEqual(serve('/people'), { status: 200, body: ['Ana', 'Ben'] });
assert.equal(serve('/nope').status, 404);
console.log('app ok');
