'use strict';

// Fails when a file exports a name no other file uses.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const files = [root, __dirname].flatMap((dir) => fs.readdirSync(dir)
  .filter((name) => name.endsWith('.js'))
  .map((name) => path.join(dir, name)));
const unused = [];
for (const file of files) {
  if (path.dirname(file) === __dirname) continue;
  for (const name of Object.keys(require(file))) {
    const used = files.some((other) => other !== file && new RegExp(`\\b${name}\\b`).test(fs.readFileSync(other, 'utf8')));
    if (!used) unused.push(`${path.basename(file)}: ${name}`);
  }
}
if (unused.length) {
  console.error(`unused exports:\n${unused.join('\n')}`);
  process.exit(1);
}
console.log('exports ok');
