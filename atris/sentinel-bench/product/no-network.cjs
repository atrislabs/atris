'use strict';

// Loaded before the code of a version under test, and by every node program
// it starts. No connection is made, and each try is written down.

const fs = require('fs');
const net = require('net');
const dns = require('dns');
const dgram = require('dgram');

function refuse() {
  try { fs.appendFileSync(process.env.SENTINEL_EVAL_NET_LOG, 'x'); } catch {}
  return Object.assign(new Error('the network is closed in this test'), { code: 'ENETUNREACH' });
}

net.Socket.prototype.connect = function connect() {
  const e = refuse();
  process.nextTick(() => this.destroy(e));
  return this;
};
for (const d of [dns, dns.promises]) {
  for (const name of Object.keys(d)) {
    if (!/^(?:lookup|resolve|reverse)/.test(name) || typeof d[name] !== 'function') continue;
    d[name] = (...args) => {
      const e = refuse();
      const back = args[args.length - 1];
      if (d === dns && typeof back === 'function') { process.nextTick(back, e); return undefined; }
      return Promise.reject(e);
    };
  }
}
dgram.Socket.prototype.send = function send(...args) {
  const e = refuse();
  const back = args[args.length - 1];
  if (typeof back === 'function') process.nextTick(back, e);
};
