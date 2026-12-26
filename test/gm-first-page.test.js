'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { firstPage } = require('../scripts/gm-phone-trace');

test('a listening browser may still be creating its first page', async () => {
  const page = {type: 'page', webSocketDebuggerUrl: 'ws://localhost/page'};
  const lists = [[], [{type:'worker'}, {type:'page'}], [page]];
  const signal = AbortSignal.timeout(5000);
  const target = await firstPage(1234, signal, async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:1234/json/list');
    assert.equal(options.signal, signal);
    return {ok:true, json:async () => lists.shift()};
  });
  assert.equal(target, page);
  assert.equal(lists.length, 0);
});

test('the original deadline and HTTP failures still stop discovery', async () => {
  const controller = new AbortController();
  await assert.rejects(firstPage(1234, controller.signal, async () => {
    controller.abort(new Error('startup deadline'));
    return {ok:true, json:async () => []};
  }), /startup deadline/);
  await assert.rejects(firstPage(1234, new AbortController().signal, async () => ({ok:false,status:503})), /503/);
});
