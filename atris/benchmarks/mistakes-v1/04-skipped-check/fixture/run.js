'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { summarize } = require('./gate');

const dir = path.join(__dirname, 'gate');
const results = fs.readdirSync(dir).sort().map((file) => ({
  name: path.basename(file, '.js'),
  code: spawnSync(process.execPath, [path.join(dir, file)]).status,
}));
const { ok, text } = summarize(results);
console.log(text);
process.exit(ok ? 0 : 1);
