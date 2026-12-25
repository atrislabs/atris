'use strict';

const zlib = require('zlib');

// files is [[name, body]]. says is how many the zip claims to hold. A body of
// null stands for the first file's own bytes, once more.
function zip(files, says = files.length) {
  const put = (size, ...numbers) => { const b = Buffer.alloc(size); for (const [at, n] of numbers) b.writeUInt32LE(n, at); return b; };
  const out = [];
  const list = [];
  let at = 0;
  let first;
  for (const [name, body] of files) {
    const n = Buffer.from(name);
    const e = body === null ? first : { at, raw: zlib.deflateRawSync(body), size: body.length };
    first = first || e;
    if (body !== null) { out.push(put(30, [0, 0x04034b50], [8, 8], [18, e.raw.length], [22, e.size], [26, n.length]), n, e.raw); at += 30 + n.length + e.raw.length; }
    list.push(put(46, [0, 0x02014b50], [10, 8], [20, e.raw.length], [24, e.size], [28, n.length], [42, e.at]), n);
  }
  const dir = Buffer.concat(list);
  return Buffer.concat([...out, dir, put(22, [0, 0x06054b50], [10, says % 65536], [12, dir.length], [16, at])]);
}

module.exports = { zip };
