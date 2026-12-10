'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { addTaste, listTaste } = require('../lib/taste-lessons');
const { localDay } = require('../lib/local-day');
const canvas = require('../lib/taste-notes');

const VALID_FLAGS = new Set(['--why', '--scope', '--example']);

function usage(stdout = process.stdout) {
  stdout.write([
    'usage: atris taste keep|kill|more "<subject>" --why "<reason>" [--scope writing|design|code|any] [--example path]',
    '       atris taste list [--scope writing|design|code|any]',
    '       atris taste extract <web address|picture> [--name <name>] [--ours] [--slices n|all] [--phone n|all] [--depth px] [--click "label"]',
    '       atris taste check <canvas name|folder>',
    '       atris taste canvases',
    '',
  ].join('\n'));
}

function flagValue(args, flag) {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
  return value;
}

function rejectUnknownArgs(args, positionalCount) {
  for (let index = positionalCount; index < args.length; index += 1) {
    const value = args[index];
    if (!value.startsWith('--')) continue;
    if (!VALID_FLAGS.has(value)) throw new Error(`unknown option: ${value}`);
    index += 1;
  }
}

function renderTaste(entries, stdout = process.stdout, filtered = false) {
  if (!entries.length) {
    stdout.write(`${filtered ? 'no taste lessons match this scope.' : 'no taste lessons have been recorded yet.'}\n`);
    return;
  }

  for (const entry of entries) {
    stdout.write(`the operator's verdict is ${entry.verdict} for "${entry.subject}".\n`);
    stdout.write(`the reason is: ${entry.why}\n`);
    stdout.write(`this applies to ${entry.scope}.\n`);
    if (entry.example) stdout.write(`the example is ${entry.example}.\n`);
    stdout.write(`this was added on ${entry.added}.\n\n`);
  }
}

const SITE_OPTIONS = new Set(['--slices', '--phone', '--depth', '--click']);

// Measures a look and starts its canvas in the right home. Filling the canvas in is the skill's work.
function extractCanvas(rest, { root, stdout, measure }) {
  const sources = [];
  const siteOptions = [];
  let name = '';
  let ours = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--ours') ours = true;
    else if (arg === '--name' || SITE_OPTIONS.has(arg)) {
      const value = rest[index += 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--name') name = value;
      else siteOptions.push(arg, value);
    } else if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}`);
    else sources.push(arg);
  }
  if (sources.length !== 1) throw new Error('extract needs one web address or picture');

  const source = canvas.readSource(sources[0], root);
  if (source.kind === 'image' && siteOptions.length) throw new Error(`${siteOptions[0]} only applies to a web address`);
  name = name || source.name;
  if (!canvas.CANVAS_NAME.test(name)) throw new Error(`a canvas name uses lowercase letters, digits and dashes, and "${name}" does not`);

  const homes = canvas.canvasHomes(root);
  const dir = path.join(ours ? homes.ours : homes.reference, name);
  const measured = fs.mkdtempSync(path.join(os.tmpdir(), `atris-taste-${name}-`));
  const status = measure([source.kind, source.target, measured, ...siteOptions]);
  if (status !== 0) {
    stdout.write(`\nthe measuring run reported a problem, shown above. no canvas was started. what it did write is in ${measured}.\n`);
    return status;
  }

  const added = canvas.startCanvas(dir);
  const kept = canvas.keepSource(source.kind === 'site' ? path.join(measured, 'desktop-1.png') : source.target, dir);
  stdout.write([
    '',
    `measured ${source.target}. the measurements are in ${measured}.`,
    added.length
      ? `started the canvas "${name}" in ${dir} (${added.join(', ')}).`
      : `the canvas "${name}" already exists in ${dir} and was left as it is.`,
    kept ? `kept a picture of the source as ${kept}, with a rule that keeps it out of git.` : 'the canvas already has its picture of the source.',
    ours
      ? 'this canvas is the project\'s own look. commit it.'
      : 'this canvas is a reference. it lives in your home folder, outside every repo. pass --ours when the look is this project\'s own.',
    'the canvas is a starter until its values, rules and pieces are filled in from the measurements.',
    `next: have your agent follow ${path.join(canvas.EXTRACT_SKILL, 'SKILL.md')} from step 2, then run: atris taste check ${name}`,
    '',
  ].join('\n'));
  return 0;
}

// Runs the gate on a canvas, found by name in either home or by its folder or file.
function checkCanvas(rest, { root, stdout, measure }) {
  if (rest.length !== 1 || rest[0].startsWith('--')) throw new Error('check needs one canvas name or folder');
  const named = canvas.listCanvases(root).find((entry) => entry.name === rest[0]);
  let file = named ? path.join(named.dir, 'index.html') : path.resolve(root, rest[0]);
  if (!named && fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) throw new Error(`no canvas named ${rest[0]} and no canvas at that path; see: atris taste canvases`);
  stdout.write(`checking ${file}\n`);
  return measure(['check', file]);
}

function renderCanvases(root, stdout) {
  const found = canvas.listCanvases(root);
  if (!found.length) stdout.write('no canvases yet. start one with: atris taste extract <web address or picture>\n');
  for (const entry of found) stdout.write(`${entry.name}\t${entry.home}\t${entry.dir}${entry.starter ? '\tstarter, not filled in' : ''}\n`);
}

function tasteCommand(args = [], options = {}) {
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const root = options.root || process.cwd();
  const [subcommand, ...rest] = args;

  if (!subcommand) {
    renderTaste(listTaste({ root }), stdout);
    stdout.write('\n');
    usage(stdout);
    return 0;
  }
  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    usage(stdout);
    return 0;
  }

  try {
    if (subcommand === 'list') {
      rejectUnknownArgs(rest, 0);
      const scope = flagValue(rest, '--scope');
      renderTaste(listTaste({ root, scope }), stdout, !!scope);
      return 0;
    }

    const measure = options.measure || canvas.measure;
    if (subcommand === 'extract') return extractCanvas(rest, { root, stdout, measure });
    if (subcommand === 'check') return checkCanvas(rest, { root, stdout, measure });
    if (subcommand === 'canvases') {
      if (rest.length) throw new Error(`unknown option: ${rest[0]}`);
      renderCanvases(root, stdout);
      return 0;
    }

    if (!['keep', 'kill', 'more'].includes(subcommand)) {
      stderr.write(`unknown taste verdict: ${subcommand}.\n`);
      usage(stderr);
      return 2;
    }

    rejectUnknownArgs(rest, 1);
    const subject = rest[0];
    const why = flagValue(rest, '--why');
    const scope = flagValue(rest, '--scope') || 'any';
    const example = flagValue(rest, '--example');
    const entry = addTaste({
      verdict: subcommand,
      subject,
      why,
      scope,
      example,
      added: localDay(),
      root,
    });
    stdout.write(`saved the operator's ${entry.verdict} verdict for "${entry.subject}".\n`);
    return 0;
  } catch (error) {
    stderr.write(`taste could not continue: ${error.message}.\n`);
    usage(stderr);
    return 2;
  }
}

module.exports = { tasteCommand };
