#!/usr/bin/env node
// det/hash.js — deterministic encode / hash. The "base64 this" and "give me the
// sha256" asks an LLM fakes or does wrong. Reads stdin, writes stdout.
//
// Usage:
//   printf 'hi' | node hash.js b64          # base64 encode
//   node hash.js b64d   < encoded.txt        # base64 decode
//   node hash.js sha256 < file.txt           # hex sha256 of the bytes
//   node hash.js sha1   < file.txt
//   node hash.js md5    < file.txt
//   node hash.js hexenc < file.txt           # raw -> hex
//   node hash.js hexdec < hex.txt            # hex -> raw
//
// Modes: b64 | b64d | sha256 | sha1 | md5 | hexenc | hexdec
// Input's trailing newline is stripped before encoding/hashing so
// `printf 'hi'` and `echo hi` give the same result. Exit 2 on bad mode/input.

'use strict';

const crypto = require('crypto');
const { isUtf8 } = require('buffer');

const DIGESTS = { sha256: 'sha256', sha1: 'sha1', md5: 'md5' };

// Decoded bytes as text, or as they are when they are not text (an image).
const decoded = (bytes) => (isUtf8(bytes) ? bytes.toString('utf8') : bytes);

// Pure core: a string or Buffer in, { text } or { error } out. Unit-testable.
function run(mode, input) {
  // Strip a single trailing newline so shell echo vs printf agree. A file that
  // is not text is taken byte for byte.
  let raw = Buffer.from(input);
  if (raw.at(-1) === 10 && isUtf8(raw)) raw = raw.subarray(0, -1);
  if (DIGESTS[mode]) {
    return { text: crypto.createHash(DIGESTS[mode]).update(raw).digest('hex') };
  }
  switch (mode) {
    case 'b64':
      return { text: raw.toString('base64') };
    case 'b64d':
      return { text: decoded(Buffer.from(raw.toString(), 'base64')) };
    case 'hexenc':
      return { text: raw.toString('hex') };
    case 'hexdec':
      if (!/^[0-9a-fA-F]*$/.test(raw) || raw.length % 2 !== 0) {
        return { error: 'hexdec needs an even-length hex string' };
      }
      return { text: decoded(Buffer.from(raw.toString(), 'hex')) };
    default:
      return { error: `unknown mode: ${mode}` };
  }
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    if (process.stdin.isTTY) resolve('');
  });
}

const MODES = ['b64', 'b64d', 'sha256', 'sha1', 'md5', 'hexenc', 'hexdec'];

async function main() {
  const mode = process.argv.slice(2).find((a) => !a.startsWith('-'));
  if (!mode || !MODES.includes(mode)) {
    process.stderr.write(`unknown mode: ${mode || '(none)'}\nmodes: ${MODES.join(' | ')}\n`);
    process.exit(2);
  }
  const input = await readStdin();
  const res = run(mode, input);
  if (res.error) {
    process.stderr.write(res.error + '\n');
    process.exit(2);
  }
  if (res.text.length) process.stdout.write(typeof res.text === 'string' ? res.text + '\n' : res.text);
}

if (require.main === module) {
  main();
}

module.exports = { run, MODES };
