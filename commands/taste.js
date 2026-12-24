'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawnSync } = require('child_process');
const { addTaste, listTaste, matchTaste, keywords, tastePath } = require('../lib/taste-lessons');
const { localDay } = require('../lib/local-day');
const canvas = require('../lib/taste-notes');

const VALID_FLAGS = new Set(['--why', '--scope', '--example']);

function usage(stdout = process.stdout) {
  stdout.write([
    'usage: atris taste keep|kill|more "<subject>" --why "<reason>" [--scope writing|design|code|any] [--example path]',
    '       atris taste list [words on what you are making] [--scope writing|design|code|any]',
    '       atris taste show',
    '       atris taste learn <web address|picture> [--name <name>] [--ours] [--finish [--engine "<model> [effort]"]]',
    '                         [--slices n|all] [--phone n|all] [--depth px] [--click "label"]',
    '       atris taste remix <canvas name> <canvas name> [more] [--recipe "<what comes from which>"] [--name <name>] [--ours]',
    '                         [--engine "<model> [effort]"]',
    '       atris taste make <canvas name> "<what the page is about>" [--words "<every word on the page>"] [--count n] [--looks n]',
    '                        [--out <folder>] [--engine "<model> [effort]"] [--shape "<one shape, to design one page>"]',
    '       atris taste check <canvas name|folder>',
    '       atris taste open <canvas name>',
    '       atris taste use <canvas name>',
    '       atris taste match <canvas name> <web address|html file> [--depth px] [--click "label"]',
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
    if (entry.why_matched) stdout.write(`it is listed because the ${entry.why_matched}.\n`);
    stdout.write(`this was added on ${entry.added}.\n\n`);
  }
}

// A verdict file that cannot be read counts as empty everywhere else, so a command that reports
// a count or a miss reads the file itself first and says so. Returns a line naming the entries
// in it that are not whole verdicts and so are left out of every list, or nothing.
function readableVerdicts(root) {
  const file = tastePath(root);
  if (!fs.existsSync(file)) return '';
  let held;
  try { held = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    throw new Error(`the verdict file ${file} cannot be read (${error.message}), so its verdicts are unknown`);
  }
  if (!held || typeof held !== 'object' || Array.isArray(held)) throw new Error(`the verdict file ${file} does not hold a set of named verdicts, so its verdicts are unknown`);
  const dropped = Object.keys(held).length - listTaste({ root }).length;
  return dropped ? `${dropped} entr${dropped === 1 ? 'y' : 'ies'} in ${file} could not be read as a verdict and ${dropped === 1 ? 'is' : 'are'} left out.\n` : '';
}

// The two taste files a builder reads before making anything: the project's first, the person's second.
function tasteFiles(root) {
  return [
    ['project', path.join(root, 'atris', 'taste', 'TASTE.md')],
    ['person', path.join(path.dirname(canvas.canvasHomes(root).reference), 'TASTE.md')],
  ];
}

// Prints both taste files in the order they are read, then what else is recorded and where to see it.
function showTaste(rest, { root, stdout }) {
  if (rest.length) throw new Error(`unknown option: ${rest[0]}`);
  const dropped = readableVerdicts(root);
  for (const [whose, file] of tasteFiles(root)) {
    stdout.write(fs.existsSync(file)
      ? `the ${whose}'s taste, from ${file}:\n\n${fs.readFileSync(file, 'utf8').trim()}\n\n`
      : `no taste file for the ${whose} yet. it would be ${file}.\n\n`);
  }
  const canvases = canvas.listCanvases(root);
  const starters = canvases.filter((entry) => entry.starter).length;
  stdout.write([
    'the project\'s file is read first and wins where the two disagree.',
    `verdicts recorded here: ${listTaste({ root }).length} (atris taste list).`,
    `canvases to build from: ${canvases.length - starters}${starters ? `, and ${starters} started but not filled in` : ''} (atris taste canvases).`,
    dropped,
  ].join('\n'));
  return 0;
}

// Lists the verdicts, or with words only those that share one with a piece of work. A miss means
// no shared word, not that no taste applies.
function listVerdicts(rest, { root, stdout }) {
  const words = [];
  let scope;
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === '--scope') {
      scope = flagValue(rest, '--scope');
      index += 1;
    } else if (rest[index].startsWith('--')) throw new Error(`unknown option: ${rest[index]}`);
    else words.push(rest[index]);
  }
  const dropped = readableVerdicts(root);
  if (!words.length) {
    renderTaste(listTaste({ root, scope }), stdout, !!scope);
    stdout.write(dropped);
    return 0;
  }
  // the matcher drops short and common words, so the lines below name only the words it compared
  const compared = keywords(words.join(' '));
  const skipped = words.join(' ').normalize('NFC').toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => word && !compared.includes(word));
  const note = `${skipped.length ? `not compared, as too short or too common: ${[...new Set(skipped)].join(', ')}.\n` : ''}${dropped}`;
  if (!compared.length) throw new Error(`nothing in "${words.join(' ')}" can be compared; list reads words of three letters or more and skips common ones like the and with`);
  const all = listTaste({ root, scope });
  const found = matchTaste({ briefText: words.join(' '), scope, root, limit: Infinity });
  if (!all.length || found.length) renderTaste(found, stdout, !!scope);
  if (!found.length) {
    if (all.length) stdout.write(`none of the ${all.length} recorded verdict${all.length === 1 ? '' : 's'}${scope ? ' in this scope' : ''} shares a word with "${compared.join(' ')}". see them all with: atris taste list\n${note}`);
    else stdout.write(dropped);
    return 0;
  }
  stdout.write(`${found.length} of ${all.length} verdict${all.length === 1 ? '' : 's'}${scope ? ' in this scope' : ''} found for "${compared.join(' ')}", by shared words only, strongest first. see every verdict with: atris taste list\n${note}`);
  return 0;
}

const SITE_OPTIONS = new Set(['--slices', '--phone', '--depth', '--click']);

// Measures a look and starts its canvas in the right home. Filling the canvas in is the skill's work.
function learnCanvas(rest, { root, stdout, measure, gate, engine, designEngine }) {
  const sources = [];
  const siteOptions = [];
  let name = '';
  let ours = false;
  let finish = false;
  let spec = '';
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--ours') ours = true;
    else if (arg === '--finish') finish = true;
    else if (arg === '--name' || arg === '--engine' || SITE_OPTIONS.has(arg)) {
      const value = rest[index += 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--name') name = value;
      else if (arg === '--engine') spec = value;
      else siteOptions.push(arg, value);
    } else if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}`);
    else sources.push(arg);
  }
  if (sources.length !== 1) throw new Error('learn needs one web address or picture');

  const source = canvas.readSource(sources[0], root);
  if (source.kind === 'image' && siteOptions.length) throw new Error(`${siteOptions[0]} only applies to a web address`);
  name = name || source.name;
  if (!canvas.CANVAS_NAME.test(name)) throw new Error(`a canvas name uses lowercase letters, digits and dashes, and "${name}" does not`);

  const homes = canvas.canvasHomes(root);
  const dir = path.join(ours ? homes.ours : homes.reference, name);
  if (spec && !finish) throw new Error('--engine only applies with --finish');
  if (finish) {
    // settle both before any measuring, so a run that cannot finish costs nothing
    if (fs.existsSync(path.join(dir, 'index.html')) && !canvas.isStarter(dir)) {
      throw new Error(`the canvas "${name}" is already filled in and --finish only fills a starter; check it with: atris taste check ${name}`);
    }
    spec = spec || designEngine(root);
    if (!spec) throw new Error('the roster names no worker for ui edits; name one with --engine "<model> [effort]"');
  }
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
    ...(finish ? [] : [
      'the canvas is a starter until its values, rules and pieces are filled in from the measurements.',
      `next: have your agent follow ${path.join(canvas.EXTRACT_SKILL, 'SKILL.md')} from step 2, then run: atris taste check ${name}`,
      `or let a worker fill it in: atris taste learn ${sources[0]} --finish`,
    ]),
    '',
  ].join('\n'));
  return finish ? finishCanvas({ name, dir, measured, brief: (round) => canvas.finishBrief(source.target, round), spec, root }, { stdout, gate, engine }) : 0;
}

// Fills a starter in: an engine reads the measurements and answers with the canvas, the gate reads
// the canvas, and the gate's list goes back to the engine. It stops when the gate passes, when the
// gate could not run, or when a round leaves a full list no shorter. The verdict is always the
// gate's own and never the engine's.
function finishCanvas({ name, dir, measured, brief, spec, root }, { stdout, gate, engine }) {
  const file = path.join(dir, 'index.html');
  const shots = path.join(measured, 'gate-shots');
  fs.copyFileSync(path.join(canvas.EXTRACT_SKILL, 'SKILL.md'), path.join(measured, 'SKILL.md'));
  for (const [label, taste] of tasteFiles(root)) {
    if (fs.existsSync(taste)) fs.copyFileSync(taste, path.join(measured, `TASTE-${label}.md`));
  }
  let shortest = Infinity;
  let wasPartial = false;
  for (let round = 1; ; round += 1) {
    fs.copyFileSync(file, path.join(measured, 'canvas-now.html'));
    stdout.write(`round ${round}: asking ${spec} to fill the canvas in. this can take many minutes and prints nothing until the answer is back.\n`);
    const reply = engine(spec, brief(round), measured);
    const left = `the canvas in ${dir} is ${round === 1 ? 'still the starter' : `as round ${round - 1} left it`}`;
    if (!reply.done) {
      stdout.write(`stopped: the engine run did not complete (${reply.detail}). ${left}.\n`);
      return 1;
    }
    stdout.write(reply.ran ? `round ${round}: ${reply.ran} answered.\n` : `round ${round}: the tool did not say which model answered; ${spec} was asked for.\n`);
    const made = canvas.canvasFromAnswer(reply.answer);
    if (!made) {
      stdout.write(`stopped: the answer held no canvas between its marker lines. ${left}.\n`);
      return 1;
    }
    fs.writeFileSync(file, made);
    const read = gate(file, shots);
    fs.writeFileSync(path.join(measured, 'gate.txt'), read.output);
    if (read.status === 0) {
      // the gate's full answer, as atris taste check shows it: what it watched, what it could not see, what to look at
      stdout.write(`${read.output}\nfinished: the canvas "${name}" passes the gate after ${round} round${round > 1 ? 's' : ''}. the gate checks the rules, not the look, so see it for yourself with: atris taste open ${name}\n`);
      return 0;
    }
    if (!read.problems.length) {
      stdout.write(`stopped: the gate could not run on round ${round}'s canvas, so nothing is known about it. the canvas is in ${dir}. the gate said:\n${read.output}\n`);
      return read.status;
    }
    stdout.write(`round ${round}: the gate lists ${read.problems.length} problem${read.problems.length === 1 ? '' : 's'}.\n`);
    // a list that followed pieces not rendering was short of the truth, so a longer one after it can be progress
    const stalled = read.problems.length >= shortest && !wasPartial;
    wasPartial = read.partial;
    if (stalled) {
      stdout.write(`stopped: round ${round} did not shorten the gate's list. the canvas is in ${dir} and the gate's answer is in ${path.join(measured, 'gate.txt')}.\n`);
      return read.status;
    }
    // a partial list is short of the truth, so it never becomes the mark a later round must beat
    if (!read.partial) shortest = Math.min(shortest, read.problems.length);
  }
}

// Makes one canvas out of finished ones. Nothing is measured: a worker reads the parents and the
// recipe, answers with the new canvas, and the same gate and rounds as a learned canvas decide it.
function remixCanvas(rest, { root, stdout, gate, engine, designEngine }) {
  const parents = [];
  const given = {};
  let ours = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--ours') ours = true;
    else if (['--name', '--recipe', '--engine'].includes(arg)) {
      const value = rest[index += 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      given[arg] = value;
    } else if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}`);
    else parents.push(arg);
  }
  if (parents.length < 2 || new Set(parents).size !== parents.length) throw new Error('remix needs two or more different canvas names');
  const found = parents.map((parent) => namedCanvas(root, parent, 'remix'));
  // two parents have a split that was tried and held up; three or more have none, so the person says it
  if (parents.length > 2 && !given['--recipe']) throw new Error('with three or more canvases, say what comes from which with --recipe "<words>"');
  const recipe = given['--recipe'] || `every size, spacing, shape and layout rule comes from ${parents[0]}; every colour, line and depth rule comes from ${parents[1]}.`;
  const name = given['--name'] || parents.join('-x-');
  if (!canvas.CANVAS_NAME.test(name)) throw new Error(`a canvas name uses lowercase letters, digits and dashes, and "${name}" does not`);
  const homes = canvas.canvasHomes(root);
  const dir = path.join(ours ? homes.ours : homes.reference, name);
  if (fs.existsSync(path.join(dir, 'index.html')) && !canvas.isStarter(dir)) {
    throw new Error(`the canvas "${name}" is already filled in and remix only fills a starter; give this one another name with --name`);
  }
  const spec = given['--engine'] || designEngine(root);
  if (!spec) throw new Error('the roster names no worker for ui edits; name one with --engine "<model> [effort]"');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), `atris-taste-remix-${name}-`));
  for (const parent of found) fs.copyFileSync(path.join(parent.dir, 'index.html'), path.join(work, `parent-${parent.name}.html`));
  canvas.startCanvas(dir);
  stdout.write([
    `remixing ${parents.join(' and ')} into the canvas "${name}" in ${dir}.`,
    `the recipe: ${recipe}`,
    ours ? 'this canvas is the project\'s own look. commit it.' : 'this canvas lives in your home folder, outside every repo. pass --ours when the look is this project\'s own.',
    '',
  ].join('\n'));
  const status = finishCanvas({ name, dir, measured: work, brief: (round) => canvas.remixBrief(parents, recipe, round), spec, root }, { stdout, gate, engine });
  if (status !== 0) return status;
  // the gate does not read the Remix line, the one lasting record of the parents, so it is read here:
  // the line and the lines that carry it on, up to the next labelled line
  const header = canvas.readCanvas(dir).header.split('\n');
  const at = header.findIndex((line) => /^\s*Remix:/.test(line));
  const more = at === -1 ? [] : header.slice(at + 1);
  const end = more.findIndex((line) => /^\s*[A-Z][a-z]+:/.test(line));
  const record = at === -1 ? '' : [header[at], ...more.slice(0, end === -1 ? more.length : end)].join(' ');
  const unnamed = parents.filter((parent) => !record.includes(parent));
  if (!unnamed.length) return 0;
  stdout.write(`the gate passed, but the header of the canvas has no "Remix:" line that names ${unnamed.join(' and ')}, so the canvas does not say what it was mixed from. add the line by hand in ${path.join(dir, 'index.html')}.\n`);
  return 1;
}

// Designs pages in a look. With --shape it designs one page: a worker answers with the page, the
// measuring tool takes pictures of it, and the worker is shown them and asked to improve it, once
// per look. Without --shape it first asks for one shape per page, then designs them all at the
// same time, each as its own run of this tool.
function makePages(rest, { root, stdout, measure, engine, designEngine, self }) {
  const given = {};
  const said = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (['--words', '--count', '--looks', '--out', '--engine', '--shape'].includes(arg)) {
      const value = rest[index += 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      given[arg] = value;
    } else if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}`);
    else said.push(arg);
  }
  if (said.length !== 2) throw new Error('make needs a canvas name and, in quotes, what the page is about');
  const [name, about] = said;
  const found = namedCanvas(root, name, 'make a page from');
  const whole = (flag, fallback, least) => {
    const value = given[flag] === undefined ? fallback : Number(given[flag]);
    if (!Number.isInteger(value) || value < least) throw new Error(`${flag} takes a whole number, ${least} or more`);
    return value;
  };
  const count = whole('--count', 3, 1);
  const looks = whole('--looks', 2, 0);
  const spec = given['--engine'] || designEngine(root);
  if (!spec) throw new Error('the roster names no worker for ui edits; name one with --engine "<model> [effort]"');
  let out = given['--out'] ? path.resolve(root, given['--out']) : '';
  for (let n = 1; !out; n += 1) {
    const free = path.join(path.dirname(canvas.canvasHomes(root).reference), 'pages', `${name}-${localDay()}${n > 1 ? `-${n}` : ''}`);
    if (!fs.existsSync(free)) out = free;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), `atris-taste-make-${name}-`));
  fs.copyFileSync(path.join(canvas.EXTRACT_SKILL, 'SKILL.md'), path.join(work, 'SKILL.md'));
  fs.copyFileSync(path.join(found.dir, 'index.html'), path.join(work, 'canvas.html'));
  for (const [label, taste] of tasteFiles(root)) {
    if (fs.existsSync(taste)) fs.copyFileSync(taste, path.join(work, `TASTE-${label}.md`));
  }
  const ask = (prompt, what) => {
    stdout.write(`asking ${spec} ${what}. this can take many minutes and prints nothing until the answer is back.\n`);
    const reply = engine(spec, prompt, work);
    if (!reply.done) return { stop: `the engine run did not complete (${reply.detail})` };
    stdout.write(reply.ran ? `${reply.ran} answered.\n` : `the tool did not say which model answered; ${spec} was asked for.\n`);
    const answer = canvas.canvasFromAnswer(reply.answer);
    return answer ? { answer } : { stop: 'the answer held nothing between its marker lines' };
  };

  if (!given['--shape']) {
    const plan = ask(canvas.shapesBrief(about, count), `for ${count} shape${count === 1 ? '' : 's'}`);
    const shapes = plan.stop ? [] : plan.answer.split('\n').map((line) => line.trim()).filter(Boolean);
    if (shapes.length !== count) {
      stdout.write(`stopped: ${plan.stop || `${count} shape${count === 1 ? ' was' : 's were'} asked for and ${shapes.length} came back`}. no page was made.\n`);
      return 1;
    }
    shapes.forEach((shape, at) => stdout.write(`${at + 1}: ${shape}\n`));
    const pass = ['--looks', String(looks), '--engine', spec, ...(given['--words'] ? ['--words', given['--words']] : [])];
    return Promise.all(shapes.map((shape, at) => self(['taste', 'make', name, about, '--shape', shape, '--out', path.join(out, String(at + 1)), ...pass], { root, mark: at + 1, stdout })))
      .then((ends) => {
        const stopped = ends.map((status, at) => (status === 0 ? '' : `page ${at + 1} ${status === null ? 'ended with no exit status, so something outside stopped it' : 'stopped early, for the reason on its lines above'}.`)).filter(Boolean);
        stdout.write(`${count - stopped.length} of ${count} page${count === 1 ? '' : 's'} finished in ${out}. ${stopped.join(' ')}${stopped.length ? ' ' : ''}the look is yours to judge.\n`);
        return stopped.length ? 1 : 0;
      });
  }

  const file = path.join(out, 'index.html');
  let shots = '';
  for (let round = 0; round <= looks; round += 1) {
    const reply = ask(canvas.pageBrief({ about, shape: given['--shape'], words: given['--words'], shots }), round ? `to look at its page and improve it, look ${round} of ${looks}` : 'to design the page');
    if (reply.stop) {
      stdout.write(`stopped: ${reply.stop}. ${round ? `the page in ${file} is as ${round === 1 ? 'first made' : `look ${round - 1} left it`}` : 'no page was made'}.\n`);
      return 1;
    }
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(file, reply.answer);
    fs.copyFileSync(file, path.join(work, 'page-now.html'));
    shots = `look-${round + 1}`;
    fs.mkdirSync(path.join(work, shots));
    if (measure(['site', pathToFileURL(file).href, path.join(work, shots)], { quiet: true }) !== 0) {
      if (round === looks && looks) {
        stdout.write(`made ${file}. the worker was shown pictures of it ${looks} time${looks === 1 ? '' : 's'} and asked to improve it. the measuring run reported a problem, shown above, so there are no pictures of it as it stands.\n`);
        return 0;
      }
      stdout.write(`stopped: the measuring run reported a problem, shown above, so the worker was ${round ? `shown its page ${round} time${round === 1 ? '' : 's'} of ${looks}` : 'never shown its page'}. the page is ${file}.\n`);
      return 1;
    }
  }
  stdout.write(`made ${file}. the worker was shown pictures of it ${looks} time${looks === 1 ? '' : 's'} and asked to improve it. pictures of it as it stands are in ${path.join(work, shots)}.\n`);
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

function namedCanvas(root, name, verb) {
  const found = canvas.listCanvases(root).find((entry) => entry.name === name);
  if (!found) throw new Error(`no canvas named ${name}; see: atris taste canvases`);
  if (found.starter) throw new Error(`the canvas "${name}" is a starter with nothing to ${verb} yet; fill it in first`);
  return found;
}

// The brief a builder works from: what the canvas says, lifted from the file, with the standing rules.
function useCanvas(rest, { root, stdout }) {
  if (rest.length !== 1 || rest[0].startsWith('--')) throw new Error('use needs one canvas name');
  const found = namedCanvas(root, rest[0], 'build from');
  const read = canvas.readCanvas(found.dir);
  const written = tasteFiles(root).map(([, file]) => file).filter((file) => fs.existsSync(file));
  stdout.write([
    `canvas: ${found.name} (${found.home === 'ours' ? 'this project\'s own look' : 'a reference, someone else\'s work'})`,
    `file:   ${path.join(found.dir, 'index.html')}`,
    '',
    read.header,
    '',
    'values, to copy as they are:',
    ...read.values.map(({ name, value }) => `  ${name}: ${value};`),
    '',
    'pieces, each one <template> in the file with css to reuse:',
    ...read.pieces.map(({ id, name }) => `  ${id}  ${name}`),
    '',
    `how to build with it: the four steps under "Build with a canvas" in ${path.join(canvas.EXTRACT_SKILL, 'SKILL.md')}`,
    'a canvas gives a page its values and pieces, not its shape: read "Make a page" in the same file before you build one,',
    `or have a worker design pages in this look: atris taste make ${found.name} "<what the page is about>"`,
    written.length ? `the taste files win where they disagree with the canvas: ${written.join(', ')}` : 'no taste file exists yet, so the canvas stands alone.',
    `when the page is built, see what it holds: atris taste match ${found.name} <web address>`,
    '',
  ].join('\n'));
  return 0;
}

// Hands one address to this computer's own opener and waits for its answer. Returns the reason the
// opener gave for failing, or nothing when it took the address. Taking it is all an opener reports.
function openAddress(address) {
  const [command, ...first] = { darwin: ['open'], win32: ['rundll32.exe', 'url.dll,FileProtocolHandler'] }[process.platform] || ['xdg-open'];
  const run = spawnSync(command, [...first, address], { encoding: 'utf8' });
  if (run.error) return run.error.message;
  return run.status === 0 ? '' : (run.stderr || '').trim() || `${command} ended with status ${run.status}`;
}

// Opens a canvas and the picture of its source, for the look that the gate cannot judge.
function openCanvas(rest, { root, stdout, open }) {
  if (rest.length !== 1 || rest[0].startsWith('--')) throw new Error('open needs one canvas name');
  const found = namedCanvas(root, rest[0], 'look at');
  const source = fs.readdirSync(found.dir).find((name) => name.startsWith('source.'));
  const files = ['index.html', ...(source ? [source] : [])].map((name) => path.join(found.dir, name));
  const reasons = files.map((file) => open(pathToFileURL(file).href));
  stdout.write([
    `the canvas "${found.name}" and ${source ? 'the picture of its source to hold beside it' : 'no picture of its source, since it has none'}:`,
    ...files.map((file, at) => (reasons[at] ? `  could not open ${file}: ${reasons[at]}` : `  handed to this computer's opener: ${file}`)),
    reasons.some(Boolean) ? 'open any file that failed yourself to see it.' : 'the gate checks the rules, not the look, so the look is yours to judge.',
    '',
  ].join('\n'));
  return reasons.some(Boolean) ? 1 : 0;
}

// Measures a built page and lists what it draws that the canvas does not hold. Exit 0 only when
// text, fills and fonts were all found, all compared and all held, and the measuring run warned
// of nothing. It is a list for a person, never a pass mark.
function matchCanvas(rest, { root, stdout, measure }) {
  // the two measuring options that change what the digest sees: how far the page is scrolled and a banner to close
  const given = [];
  const siteOptions = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--depth' || arg === '--click') {
      const value = rest[index += 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      siteOptions.push(arg, value);
    } else if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}`);
    else given.push(arg);
  }
  if (given.length !== 2) throw new Error('match needs a canvas name and a web address or html file');
  const found = namedCanvas(root, given[0], 'match against');
  let page = given[1];
  if (!/^https?:\/\//i.test(page)) {
    const file = path.resolve(root, page);
    if (!fs.existsSync(file)) throw new Error(`there is no web address or file at ${page}`);
    page = pathToFileURL(file).href;
  }
  const measured = fs.mkdtempSync(path.join(os.tmpdir(), `atris-taste-match-${found.name}-`));
  const status = measure(['site', page, measured, ...siteOptions], { quiet: true });
  if (status !== 0) {
    stdout.write(`the measuring run reported a problem, shown above. nothing was compared. what it did write is in ${measured}.\n`);
    return status;
  }
  const result = canvas.matchPage(JSON.parse(fs.readFileSync(path.join(measured, 'digest.json'), 'utf8')), canvas.readCanvas(found.dir));
  // what the measuring run warned about: a page cut short, still loading, or partly drawn where it cannot see
  let warnings = [];
  try { warnings = JSON.parse(fs.readFileSync(path.join(measured, 'warnings.json'), 'utf8')); } catch { /* an older tool writes none */ }
  // rounded down to a tenth, so a page with a stray never reads as 100%
  const share = (tally) => (tally.total ? `${Math.floor((tally.held / tally.total) * 1000) / 10}%` : 'none found');
  const listed = (rows) => rows.map(({ value, weight }) => `${value} (${weight})`).join(', ');
  const lines = [`matched ${given[1]} against the canvas "${found.name}". the measurements are in ${measured}.`];
  if (result.unreadCanvas.length) lines.push(`canvas colours written in a form this check cannot read, so a page colour equal to one shows as not in the canvas: ${result.unreadCanvas.join(', ')}`);
  for (const [label, unit, tally] of [['text colours', 'characters', result.text], ['fills', 'area', result.fills]]) {
    lines.push(`${label}: ${share(tally)} by ${unit} is in a canvas colour.`);
    if (tally.strays.length) lines.push(`  not in the canvas: ${listed(tally.strays)}`);
    if (tally.unread.length) lines.push(`  written in a form this check cannot read, so not compared: ${listed(tally.unread)}`);
  }
  lines.push(`fonts: ${result.faces - result.strayFaces.length} of ${result.faces} faces that draw the text are canvas faces.`);
  if (result.strayFaces.length) lines.push(`  not in the canvas: ${result.strayFaces.join(', ')}`);
  if (result.unknownFaces.length) lines.push(`  drawn in the device's own default or not told apart from it, so not compared: ${result.unknownFaces.join(', ')}`);
  const tallies = [result.text, result.fills];
  const empty = tallies.some((tally) => !tally.total) || !(result.faces + result.unknownFaces.length);
  if (empty) lines.push('the page gave no text, no fills or no fonts to compare, so this is not a match.');
  if (warnings.length) lines.push('the measuring run warned, so part of the page may not be in these numbers:', ...warnings.map((line) => `  ${line}`));
  lines.push('not compared: the colours of borders, gradients, shadows and drawings, layout, spacing, type sizes, radii, motion, pictures and every rule written in the canvas header.', '');
  stdout.write(lines.join('\n'));
  const open = tallies.some((tally) => tally.strays.length || tally.unread.length) || result.strayFaces.length || result.unknownFaces.length || result.unreadCanvas.length;
  return empty || open || warnings.length ? 1 : 0;
}

function renderCanvases(root, stdout) {
  const found = canvas.listCanvases(root);
  if (!found.length) stdout.write('no canvases yet. start one with: atris taste learn <web address or picture>\n');
  for (const entry of found) stdout.write(`${entry.name}\t${entry.home}\t${entry.dir}${entry.starter ? '\tstarter, not filled in' : ''}\n`);
}

function tasteCommand(args = [], options = {}) {
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const root = options.root || process.cwd();
  const [subcommand, ...rest] = args;

  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    usage(stdout);
    return 0;
  }

  try {
    if (!subcommand) {
      const dropped = readableVerdicts(root);
      renderTaste(listTaste({ root }), stdout);
      stdout.write(`${dropped}\n`);
      usage(stdout);
      return 0;
    }
    if (subcommand === 'list') return listVerdicts(rest, { root, stdout });

    if (subcommand === 'show') return showTaste(rest, { root, stdout });

    const measure = options.measure || canvas.measure;
    if (subcommand === 'learn' || subcommand === 'extract') {
      if (subcommand === 'extract') stderr.write('atris taste extract is now atris taste learn. the old name still works and goes away in atris 4.0.\n');
      return learnCanvas(rest, {
        root, stdout, measure,
        gate: options.gate || canvas.gate,
        engine: options.engine || canvas.askEngine,
        designEngine: options.designEngine || canvas.designEngine,
      });
    }
    if (subcommand === 'remix') {
      return remixCanvas(rest, {
        root, stdout,
        gate: options.gate || canvas.gate,
        engine: options.engine || canvas.askEngine,
        designEngine: options.designEngine || canvas.designEngine,
      });
    }
    if (subcommand === 'make') {
      return makePages(rest, {
        root, stdout, measure,
        engine: options.engine || canvas.askEngine,
        designEngine: options.designEngine || canvas.designEngine,
        // each page is its own run of this tool, and its lines come back marked with which page they are about
        self: options.self || ((args, at) => require('../lib/campaign-loop').runCli(args, { cwd: at.root, onLine: (line) => at.stdout.write(`${at.mark}: ${line}\n`) }).then(({ code }) => code)),
      });
    }
    if (subcommand === 'check') return checkCanvas(rest, { root, stdout, measure });
    if (subcommand === 'open') return openCanvas(rest, { root, stdout, open: options.open || openAddress });
    if (subcommand === 'use') return useCanvas(rest, { root, stdout });
    if (subcommand === 'match') return matchCanvas(rest, { root, stdout, measure });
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
