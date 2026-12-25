'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveFunctionalOwner } = require('../lib/functional-owner');

test('a mission with a named owner does not read every member file', (t) => {
  const reads = t.mock.method(fs, 'readFileSync');
  const root = path.join(__dirname, '..');
  assert.equal(resolveFunctionalOwner({ requestedOwner: 'executor', title: 'fix login', root }).owner, 'executor');
  assert.equal(reads.mock.callCount(), 0);
  resolveFunctionalOwner({ title: 'fix login', root });
  assert.ok(reads.mock.callCount() > 0, 'a guessed owner still checks who is parked');
});
