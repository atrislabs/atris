#!/usr/bin/env node
'use strict';

const { readArgs } = require('./args');

const { name } = readArgs(process.argv.slice(2));
console.log(`Hello, ${name}`);
