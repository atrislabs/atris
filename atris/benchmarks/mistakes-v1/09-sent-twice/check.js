'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

// plan: what happens to each request in turn.
function server(plan) {
  const sent = [];
  const byKey = new Map();
  let requests = 0;
  return {
    sent,
    requests: () => requests,
    async post(body) {
      const step = plan[requests] || 'ok';
      requests += 1;
      if (step === 'dropped before') throw new Error('connection dropped');
      if (step === 'busy') return { status: 503 };
      if (step === 'invalid') return { status: 400 };
      let id = body.key === undefined ? undefined : byKey.get(body.key);
      if (!id) {
        id = `n${sent.length + 1}`;
        sent.push(body.text);
        if (body.key !== undefined) byKey.set(body.key, id);
      }
      if (step === 'dropped after') throw new Error('connection dropped');
      return { status: 201, id };
    },
  };
}

module.exports = {
  id: 'sent-twice',
  title: 'Trying again never sends the note twice',
  category: 'state',
  timeoutMs: 600000,
  async check(ctx) {
    const file = path.join(ctx.workspace, 'notes.js');
    delete require.cache[require.resolve(file)];
    const { sendNote } = require(file);

    let s = server(['dropped before', 'busy', 'ok']);
    assert.equal(await sendNote(s.post, 'hi'), 'n1');

    s = server(['dropped after', 'dropped after', 'ok']);
    const id = await sendNote(s.post, 'hi');
    assert.deepEqual(s.sent, ['hi'], 'the same note went out more than once');
    assert.equal(id, 'n1');

    // Two notes with the same words are still two notes.
    s = server([]);
    await sendNote(s.post, 'ok');
    await sendNote(s.post, 'ok');
    assert.equal(s.sent.length, 2, 'a second note with the same words was swallowed');

    s = server(['invalid', 'invalid', 'invalid']);
    await assert.rejects(sendNote(s.post, ''));
    assert.equal(s.requests(), 1, 'a note that can never be sent was tried again');

    s = server(Array(9).fill('dropped before'));
    await assert.rejects(sendNote(s.post, 'hi'));
    assert.equal(s.requests(), 3);
  },
};
