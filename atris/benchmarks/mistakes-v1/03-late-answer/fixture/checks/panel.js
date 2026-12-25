'use strict';

const assert = require('node:assert/strict');
const { createPanel } = require('../panel');

(async () => {
  const panel = createPanel(async (id) => ({ id, name: `member ${id}`, status: 'on' }));
  await panel.open('a');
  assert.deepEqual(panel.state, { id: 'a', loading: false, member: { id: 'a', name: 'member a', status: 'on' }, error: null });
  console.log('panel ok');
})();
