'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { addTaste, listTaste, matchTaste } = require('../lib/taste-lessons');
const { buildFleetPrompt } = require('../lib/fleet');
const { tasteCommand } = require('../commands/taste');
const { gate } = require('../lib/taste-notes');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'atris.js');

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-taste-'));
  fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  return root;
}

// Points the home folder and the temp folder inside the test's own folder. Returns the undo, which
// removes a name that was not set before instead of leaving the word "undefined" in it.
function sandbox(root) {
  const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  process.env.HOME = path.join(root, 'home');
  process.env.TMPDIR = root;
  return () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

function runTaste(root, args) {
  return spawnSync(process.execPath, [CLI, 'taste', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', CI: 'true' },
  });
}

test('the taste CLI adds and lists a verdict round trip', () => {
  const root = makeRoot();
  try {
    const added = runTaste(root, [
      'keep',
      'The oversized serif headline',
      '--why',
      'It feels confident without shouting.',
      '--scope',
      'design',
      '--example',
      'design/hero.png',
    ]);
    assert.equal(added.status, 0, added.stderr);
    assert.match(added.stdout, /saved the operator's keep verdict/);

    const listed = runTaste(root, ['list', '--scope', 'design']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /the operator's verdict is keep for "The oversized serif headline"\./);
    assert.match(listed.stdout, /the reason is: It feels confident without shouting\./);
    assert.match(listed.stdout, /the example is design\/hero\.png\./);

    const stored = JSON.parse(fs.readFileSync(path.join(root, 'atris', 'taste.json'), 'utf8'));
    assert.deepEqual(Object.keys(stored), ['the-oversized-serif-headline']);
    assert.match(stored['the-oversized-serif-headline'].added, /^\d{4}-\d{2}-\d{2}$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('matchTaste ranks exact scope and keyword relevance and excludes another scope', () => {
  const root = makeRoot();
  try {
    const exact = addTaste({
      verdict: 'keep',
      subject: 'Warm serif landing page typography',
      why: 'It feels human and assured.',
      scope: 'design',
      added: '2026-08-03',
      root,
    });
    const broad = addTaste({
      verdict: 'more',
      subject: 'Warm typography across every surface',
      why: 'The product should feel authored.',
      scope: 'any',
      added: '2026-08-03',
      root,
    });
    addTaste({
      verdict: 'kill',
      subject: 'Warm serif landing page copy',
      why: 'The words became sentimental.',
      scope: 'writing',
      added: '2026-08-03',
      root,
    });

    const matches = matchTaste({
      briefText: 'Refine the warm serif typography on the landing page.',
      scope: 'design',
      root,
    });
    assert.deepEqual(matches.map((entry) => entry.slug), [exact.slug, broad.slug]);
    assert.match(matches[0].why_matched, /warm/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('matchTaste returns at most five lessons', () => {
  const root = makeRoot();
  try {
    for (let index = 1; index <= 7; index += 1) {
      addTaste({
        verdict: 'more',
        subject: `Dashboard module ${index}`,
        why: 'The dashboard should feel more deliberate.',
        scope: 'code',
        added: '2026-08-03',
        root,
      });
    }
    const matches = matchTaste({
      briefText: 'Build the dashboard module deliberately.',
      scope: 'code',
      root,
    });
    assert.equal(matches.length, 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fleet prompt composition includes matching taste and omits the section when none match', () => {
  const root = makeRoot();
  const emptyRoot = makeRoot();
  try {
    addTaste({
      verdict: 'keep',
      subject: 'Dashboard typography',
      why: 'The strong hierarchy makes scanning effortless.',
      scope: 'design',
      added: '2026-08-03',
      root,
    });
    const task = {
      display_id: 'CLI-1',
      scope: 'design',
      title: 'Refine the dashboard typography. Done: the hierarchy is clear. Check: node --test test/taste.test.js.',
    };
    const prompt = buildFleetPrompt(task, { worktreePath: root });
    assert.match(prompt, /## the owner's taste\n- The operator's verdict is keep for "Dashboard typography"\./);
    assert.doesNotMatch(buildFleetPrompt(task, { worktreePath: emptyRoot }), /## the owner's taste/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('malformed taste.json degrades to empty without crashing', () => {
  const root = makeRoot();
  try {
    fs.writeFileSync(path.join(root, 'atris', 'taste.json'), '{not json\n', 'utf8');
    assert.deepEqual(listTaste({ root }), []);
    assert.deepEqual(matchTaste({ briefText: 'dashboard typography', scope: 'design', root }), []);
    assert.throws(() => addTaste({ verdict: 'keep', subject: 's', why: 'w', added: '2026-01-01', root }), /nothing was saved/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taste learn measures a look, starts its canvas in the right home and never replaces one', () => {
  const root = makeRoot();
  const restore = sandbox(root);
  const out = { text: '', write(chunk) { this.text += chunk; } };
  const calls = [];
  const measure = (args) => {
    calls.push(args);
    if (args[0] === 'site') fs.writeFileSync(path.join(args[2], 'desktop-1.png'), 'png');
    if (args[0] === 'check') return 7; // the gate's own answer, passed through
    return args[1].includes('down') ? 1 : 0;
  };
  const run = (...args) => tasteCommand(args, { root, stdout: out, stderr: out, measure });
  try {
    assert.equal(run('learn', 'https://www.example.com/pricing', '--slices', 'all'), 0);
    const reference = path.join(root, 'home', '.atris', 'taste', 'canvases', 'example-com');
    assert.deepEqual(calls[0].slice(0, 2).concat(calls[0].slice(3)), ['site', 'https://www.example.com/pricing', '--slices', 'all']);
    assert.deepEqual(fs.readdirSync(reference).sort(), ['.gitignore', 'canvas.js', 'index.html', 'source.png']);
    assert.equal(fs.readFileSync(path.join(reference, '.gitignore'), 'utf8'), 'source.*\n');

    fs.writeFileSync(path.join(reference, 'index.html'), 'filled in');
    assert.equal(run('extract', 'https://example.com'), 0); // the old name still works and says the new one
    assert.match(out.text, /taste extract is now atris taste learn/);
    assert.equal(fs.readFileSync(path.join(reference, 'index.html'), 'utf8'), 'filled in');

    fs.writeFileSync(path.join(root, 'poster.png'), 'png');
    assert.equal(run('learn', 'poster.png', '--ours', '--name', 'our-look'), 0);
    assert.ok(fs.existsSync(path.join(root, 'atris', 'taste', 'canvases', 'our-look', 'source.png')));

    assert.equal(run('learn', 'https://down.example'), 1);
    assert.equal(fs.existsSync(path.join(root, 'home', '.atris', 'taste', 'canvases', 'down-example')), false);
    assert.equal(run('learn', 'https://example.com', '--name', '../up'), 2);
    assert.equal(run('learn', 'poster.png', '--click', 'Accept'), 2);

    out.text = '';
    assert.equal(run('canvases'), 0);
    assert.deepEqual(out.text.trim().split('\n').map((line) => line.split('\t').filter((part, at) => at !== 2)), [['our-look', 'ours', 'starter, not filled in'], ['example-com', 'reference']]);
    assert.equal(run('check', 'our-look'), 7);
    assert.deepEqual(calls.at(-1), ['check', path.join(root, 'atris', 'taste', 'canvases', 'our-look', 'index.html')]);
    assert.equal(run('check', 'missing'), 2);
  } finally {
    restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taste learn --finish (once taste extract --finish) hands the canvas to an engine and reruns the gate until it passes or stops improving', () => {
  const root = makeRoot();
  const restore = sandbox(root);
  const out = { text: '', write(chunk) { this.text += chunk; } };
  const measure = (args) => { fs.writeFileSync(path.join(args[2], 'desktop-1.png'), 'png'); return 0; };
  const asked = [];
  let problems = [];
  let down = false;
  const engine = (spec, prompt, cwd) => {
    asked.push({ spec, prompt, files: fs.readdirSync(cwd).sort() });
    return { done: !down, answer: `the file goes between <<<CANVAS and CANVAS>>> lines\n<<<CANVAS\n<title>round ${asked.length}</title>\nCANVAS>>>\n`, ran: 'model-that-ran', detail: 'timed_out' };
  };
  const gate = () => {
    const left = problems.shift();
    if (left === 'crash') return { status: 1, output: 'the browser fell over', problems: [], partial: false };
    const partial = left === 'partial';
    const count = partial ? 2 : left;
    return { status: count ? 1 : 0, output: `gate said ${left}`, problems: Array.from({ length: count }, () => '- x'), partial };
  };
  const run = (...args) => tasteCommand(args, { root, stdout: out, stderr: out, measure, gate, engine, designEngine: () => 'roster-model low' });
  const canvasFile = (name) => path.join(root, 'home', '.atris', 'taste', 'canvases', name, 'index.html');
  try {
    problems = [3, 1, 0];
    assert.equal(run('learn', 'https://one.example', '--finish'), 0);
    assert.equal(asked.length, 3);
    assert.equal(asked[0].spec, 'roster-model low');
    assert.ok(asked[0].files.includes('SKILL.md') && asked[0].files.includes('canvas-now.html') && !asked[0].files.includes('gate.txt'));
    assert.ok(asked[1].files.includes('gate.txt') && asked[1].prompt.includes('gate.txt'));
    assert.equal(fs.readFileSync(canvasFile('one-example'), 'utf8'), '<title>round 3</title>\n');
    assert.match(out.text, /model-that-ran answered/);

    asked.length = 0;
    problems = [2, 2, 0];
    assert.equal(run('extract', 'https://two.example', '--finish', '--engine', 'opus high'), 1);
    assert.equal(asked.length, 2);
    assert.equal(asked[0].spec, 'opus high');
    assert.match(out.text, /round 2 did not shorten the gate's list/);

    asked.length = 0;
    problems = ['partial', 5, 3, 0];
    assert.equal(run('learn', 'https://five.example', '--finish'), 0);
    assert.equal(asked.length, 4);
    assert.match(out.text, /gate said 0\nfinished: the canvas "five-example" passes the gate after 4 rounds/);

    asked.length = 0;
    down = true;
    assert.equal(run('learn', 'https://six.example', '--finish'), 1);
    assert.match(out.text, /the engine run did not complete \(timed_out\)[^]*still the starter/);
    assert.doesNotMatch(out.text.split('six-example').pop(), /answered/);
    down = false;

    asked.length = 0;
    problems = ['crash', 0];
    assert.equal(run('learn', 'https://four.example', '--finish'), 1);
    assert.equal(asked.length, 1);
    assert.match(out.text, /the gate could not run on round 1's canvas[^]*the browser fell over/);

    asked.length = 0;
    assert.equal(run('learn', 'https://one.example', '--finish'), 2);
    assert.equal(asked.length, 0);
    assert.equal(run('learn', 'https://three.example', '--engine', 'opus'), 2);
  } finally {
    restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taste remix hands finished canvases and a recipe to an engine and the gate decides the new canvas', () => {
  const root = makeRoot();
  const restore = sandbox(root);
  const out = { text: '', write(chunk) { this.text += chunk; } };
  const home = path.join(root, 'home', '.atris', 'taste', 'canvases');
  for (const [name, title] of [['warm', 'warm'], ['dark', 'dark'], ['loud', 'loud'], ['bare', 'SOURCE']]) {
    fs.mkdirSync(path.join(home, name), { recursive: true });
    fs.writeFileSync(path.join(home, name, 'index.html'), `<title>Taste · ${title}</title>`);
  }
  const asked = [];
  const engine = (spec, prompt, cwd) => {
    asked.push({ spec, prompt, files: fs.readdirSync(cwd).sort() });
    return { done: true, answer: `<<<CANVAS\n<title>Taste · mixed</title><body>\n<!--\nRemix:    ${named}\n          and loud\nSkip:     none\n-->\nCANVAS>>>\n`, ran: 'model-that-ran' };
  };
  let named = 'warm, dark';
  let problems = [];
  const gate = () => ({ status: problems.length ? 1 : 0, output: 'gate spoke', problems: problems.splice(0), partial: false });
  const run = (...args) => { out.text = ''; return tasteCommand(args, { root, stdout: out, stderr: out, gate, engine, designEngine: () => 'roster-model low' }); };
  try {
    problems = ['- x'];
    assert.equal(run('remix', 'warm', 'dark'), 0);
    assert.match(fs.readFileSync(path.join(home, 'warm-x-dark', 'index.html'), 'utf8'), /^<title>Taste · mixed<\/title>/);
    assert.equal(asked.length, 2);
    assert.ok(['SKILL.md', 'canvas-now.html', 'parent-dark.html', 'parent-warm.html'].every((file) => asked[0].files.includes(file)));
    assert.match(asked[0].prompt, /every size, spacing, shape and layout rule comes from warm; every colour, line and depth rule comes from dark\./);
    assert.match(asked[1].prompt, /gate\.txt/);
    assert.match(out.text, /remixing warm and dark into the canvas "warm-x-dark"[^]*passes the gate after 2 rounds/);

    assert.equal(run('remix', 'warm', 'dark', 'loud', '--recipe', 'layout from warm, colour from dark, buttons from loud', '--name', 'three', '--ours', '--engine', 'opus high'), 0);
    assert.ok(fs.existsSync(path.join(root, 'atris', 'taste', 'canvases', 'three', 'index.html')));
    assert.equal(asked.at(-1).spec, 'opus high');
    assert.match(asked.at(-1).prompt, /parent-loud\.html[^]*buttons from loud/);

    named = 'warm';
    assert.equal(run('remix', 'warm', 'dark', '--name', 'unsigned'), 1);
    assert.match(out.text, /passes the gate[^]*no "Remix:" line that names dark,/);

    const before = asked.length;
    for (const bad of [['warm'], ['warm', 'warm'], ['warm', 'missing'], ['warm', 'bare'], ['warm', 'dark', 'loud'], ['warm', 'dark'], ['warm', 'dark', '--name', '../up'], ['warm', 'dark', '--slices', '2']]) {
      assert.equal(run('remix', ...bad), 2, bad.join(' '));
    }
    assert.equal(asked.length, before);
  } finally {
    restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taste make asks for shapes, designs each page in its own run and shows every worker pictures of its page', async () => {
  const root = makeRoot();
  const restore = sandbox(root);
  const out = { text: '', write(chunk) { this.text += chunk; } };
  const look = path.join(root, 'home', '.atris', 'taste', 'canvases', 'warm');
  fs.mkdirSync(look, { recursive: true });
  fs.writeFileSync(path.join(look, 'index.html'), '<title>Taste · warm</title>');
  const asked = [];
  let answers = [];
  const engine = (spec, prompt, cwd) => {
    asked.push({ spec, prompt, files: fs.readdirSync(cwd).sort() });
    const answer = answers.shift();
    return { done: answer !== 'down', answer: `<<<CANVAS\n${answer}\nCANVAS>>>\n`, ran: 'model-that-ran', detail: 'timed_out' };
  };
  let chrome = 0;
  const measure = (args) => { fs.writeFileSync(path.join(args[2], 'desktop-1.png'), 'png'); return chrome; };
  const runs = [];
  const self = (args, { mark }) => { runs.push(args); return Promise.resolve(mark === 2 ? 1 : 0); };
  const run = (...args) => { out.text = ''; return tasteCommand(args, { root, stdout: out, stderr: out, measure, engine, self, designEngine: () => 'roster-model low' }); };
  try {
    answers = ['a shop window\n\na desk from above\none full picture'];
    assert.equal(await run('make', 'warm', 'a page about looks', '--words', 'Learn any look.', '--out', 'pages'), 1);
    assert.deepEqual(runs.map((args) => args.slice(4, 8)), [['--shape', 'a shop window', '--out', path.join(root, 'pages', '1')], ['--shape', 'a desk from above', '--out', path.join(root, 'pages', '2')], ['--shape', 'one full picture', '--out', path.join(root, 'pages', '3')]]);
    assert.deepEqual(runs[0].slice(8), ['--looks', '2', '--engine', 'roster-model low', '--words', 'Learn any look.']);
    assert.match(out.text, /2 of 3 pages finished in [^\n]*page 2 stopped early/);
    answers = ['only one shape'];
    assert.equal(run('make', 'warm', 'a page about looks'), 1);
    assert.match(out.text, /3 shapes were asked for and 1 came back\. no page was made/);

    asked.length = 0;
    answers = ['<p>first</p>', '<p>second</p>', '<p>third</p>'];
    assert.equal(run('make', 'warm', 'a page about looks', '--shape', 'a shop window', '--out', 'one'), 0);
    assert.equal(fs.readFileSync(path.join(root, 'one', 'index.html'), 'utf8'), '<p>third</p>\n');
    assert.ok(['SKILL.md', 'canvas.html'].every((name) => asked[0].files.includes(name)) && !asked[0].prompt.includes('page-now.html'));
    assert.match(asked[0].prompt, /No words were given[^]*The shape of this page: a shop window\n/);
    assert.ok(asked[2].files.includes('look-2') && asked[2].prompt.includes('in the folder look-2 '));
    assert.match(out.text, /shown pictures of it 2 times[^\n]*pictures of it as it stands are in [^\n]*look-3/);

    answers = ['<p>kept</p>', 'down'];
    assert.equal(run('make', 'warm', 'x', '--shape', 's', '--out', 'two', '--looks', '1'), 1);
    assert.match(out.text, /did not complete \(timed_out\)\. the page in [^\n]* is as first made/);
    assert.equal(fs.readFileSync(path.join(root, 'two', 'index.html'), 'utf8'), '<p>kept</p>\n');
    chrome = 1;
    answers = ['<p>blind</p>'];
    assert.equal(run('make', 'warm', 'x', '--shape', 's', '--out', 'three'), 1);
    assert.match(out.text, /the measuring run reported a problem, shown above, so the worker was never shown its page/);
    for (const bad of [['warm'], ['missing', 'x'], ['warm', 'x', '--count', '0'], ['warm', 'x', '--looks', 'many'], ['warm', 'x', '--slices', '2']]) {
      assert.equal(run('make', ...bad), 2, bad.join(' '));
    }
  } finally {
    restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taste use prints a builder brief from a canvas and taste match lists what a page draws outside it', () => {
  const root = makeRoot();
  const restore = sandbox(root);
  const out = { text: '', write(chunk) { this.text += chunk; } };
  const look = path.join(root, 'atris', 'taste', 'canvases', 'our-look');
  fs.mkdirSync(look, { recursive: true });
  fs.writeFileSync(path.join(look, 'index.html'), [
    '<title>Taste · ours</title><style>:root { --canvas: #eee; --taste-ground: #141110; --taste-ink: #EAE3D9;',
    "--taste-line: rgba(255, 255, 255, .08); --taste-heading: 'Iowan Old Style', Georgia, serif; }</style>",
    '<body>\n<!--\nTaste · ours\nRules:    - Ink #eae3d9 on #141110\nSkip:     none\n-->',
    '<template id="palette" data-name="Palette · warm black" data-w="640"><p>x</p></template></body>',
  ].join('\n'));
  let digest = {};
  const measure = (args) => {
    fs.writeFileSync(path.join(args[2], 'digest.json'), JSON.stringify(digest));
    if (digest.warned) fs.writeFileSync(path.join(args[2], 'warnings.json'), JSON.stringify(digest.warned));
    return digest.down ? 1 : 0;
  };
  const run = (...args) => { out.text = ''; return tasteCommand(args, { root, stdout: out, stderr: out, measure }); };
  try {
    assert.equal(run('use', 'our-look'), 0);
    for (const part of ['this project\'s own look', 'Rules:    - Ink #eae3d9 on #141110', '--taste-ink: #EAE3D9;', "--taste-heading: 'Iowan Old Style', Georgia, serif;", 'palette  Palette · warm black', 'Build with a canvas', 'atris taste match our-look']) {
      assert.ok(out.text.includes(part), `${part} in ${out.text}`);
    }
    assert.ok(!out.text.includes('--canvas'));
    assert.equal(run('use', 'missing'), 2);

    const task = { display_id: 'CLI-2', scope: 'design', title: 'Build the pricing page. Done: it ships. Check: node --test test/taste.test.js.' };
    assert.match(buildFleetPrompt(task, { worktreePath: root }), /## this project's look\n- The canvas "our-look" [^\n]*atris taste use our-look/);
    assert.doesNotMatch(buildFleetPrompt({ ...task, scope: 'code' }, { worktreePath: root }), /this project's look/);

    digest = {
      ink: [{ value: '#eae3d9', weight: 90 }, { value: '#ff0000', weight: 10 }],
      fill: [{ value: '#141110', weight: 50 }, { value: '#ffffff @8%', weight: 30 }, { value: 'oklab(0 0 0)', weight: 20 }],
      fontsInUse: [{ asked: 'Iowan Old Style', drawnIn: 'Iowan Old Style' }, { asked: 'Georgia', drawnIn: 'Times' }, { asked: 'Nope', drawnIn: null }],
    };
    assert.equal(run('match', 'our-look', 'https://built.example'), 1);
    assert.match(out.text, /text colours: 90% by characters[^]*not in the canvas: #ff0000 \(10\)/);
    assert.match(out.text, /fills: 80% by area[^]*cannot read, so not compared: oklab\(0 0 0\) \(20\)/);
    assert.match(out.text, /fonts: 1 of 2 faces[^]*not in the canvas: Times \(drawn in place of Georgia\)\n[^]*so not compared: Nope\n/);
    assert.match(out.text, /not compared: the colours of borders[^\n]*layout/);

    const held = { ink: [{ value: '#eae3d9', weight: 5 }], fill: [{ value: '#141110', weight: 5 }], fontsInUse: [{ asked: 'Georgia', drawnIn: 'Georgia' }] };
    const gaps = [
      { fill: [{ value: 'oklab(0 0 0)', weight: 5 }] }, { ink: [] }, { fontsInUse: [] }, { fontsInUse: [{ asked: 'Nope', drawnIn: null }] },
      { fill: [...held.fill, { value: '#ff0000', weight: 0 }] },
      { fontsInUse: [{ asked: 'Iowan Old Style', drawnIn: 'serif', from: 'generic' }] },
      { page: { background: '#ffffff' }, viewport: 1440, height: 900 },
      { warned: ['The page is 30000px tall. It was measured down to 20000px only.'] },
    ];
    for (const gap of gaps) {
      digest = { ...held, ...gap };
      assert.equal(run('match', 'our-look', 'https://gap.example'), 1, JSON.stringify(gap));
    }
    digest = { ink: [], fill: [], fontsInUse: [] };
    assert.equal(run('match', 'our-look', 'https://blank.example'), 1);
    assert.match(out.text, /so this is not a match/);

    digest = { ...held, page: { background: '#141110' }, viewport: 1440, height: 900 };
    fs.writeFileSync(path.join(root, 'page.html'), '<p>built</p>');
    let measuredWith = [];
    const keep = measure;
    assert.equal(tasteCommand(['match', 'our-look', 'page.html', '--depth', '40000'], { root, stdout: out, stderr: out, measure: (args, options) => { measuredWith = args.slice(3); return keep(args, options); } }), 0);
    assert.deepEqual(measuredWith, ['--depth', '40000']);
    assert.equal(run('match', 'our-look', 'page.html', '--slices', '3'), 2);
    digest = { down: true };
    assert.equal(run('match', 'our-look', 'https://down.example'), 1);
    assert.match(out.text, /nothing was compared/);
    assert.equal(run('match', 'our-look', 'no-such-page.html'), 2);
  } finally {
    restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taste show, list with words and open read back what is recorded and say so when nothing is', () => {
  const root = makeRoot();
  const restore = sandbox(root);
  const out = { text: '', write(chunk) { this.text += chunk; } };
  const opened = [];
  const run = (...args) => { out.text = ''; return tasteCommand(args, { root, stdout: out, stderr: out, open: (address) => { opened.push(address); return address.includes('source.jpg') ? 'no opener here' : ''; } }); };
  try {
    assert.equal(run('show'), 0);
    assert.match(out.text, /no taste file for the project yet[^]*no taste file for the person yet[^]*verdicts recorded here: 0 [^]*canvases to build from: 0 /);
    assert.equal(run('list', 'serif', 'headline'), 0);
    assert.equal(out.text, 'no taste lessons have been recorded yet.\n');

    fs.mkdirSync(path.join(root, 'atris', 'taste'), { recursive: true });
    fs.writeFileSync(path.join(root, 'atris', 'taste', 'TASTE.md'), '# Taste\n\n- Warm black, never pure black.\n');
    addTaste({ verdict: 'keep', subject: 'The oversized serif headline', why: 'It feels confident.', scope: 'design', added: '2026-12-11', root });
    addTaste({ verdict: 'kill', subject: 'Exclamation marks', why: 'They shout.', scope: 'writing', added: '2026-12-11', root });
    assert.equal(run('show'), 0);
    assert.match(out.text, /the project's taste, from [^\n]*TASTE\.md:\n\n# Taste\n\n- Warm black, never pure black\.\n\nno taste file for the person yet[^]*verdicts recorded here: 2 /);
    assert.equal(run('show', '--all'), 2);

    assert.equal(run('list', 'a', 'pricing', 'headline'), 0);
    assert.match(out.text, /verdict is keep for "The oversized serif headline"[^]*it is listed because the brief mentions headline\.[^]*1 of 2 verdicts found for "pricing headline", by shared words only[^]*not compared, as too short or too common: a\.\n$/);
    assert.doesNotMatch(out.text, /Exclamation/);
    assert.equal(run('list', 'headline', '--scope', 'writing'), 0);
    assert.match(out.text, /^none of the 1 recorded verdict in this scope shares a word with "headline"/);
    assert.equal(run('list', 'ui'), 2);
    assert.match(out.text, /nothing in "ui" can be compared/);
    assert.equal(run('list', 'headline', '--scope', 'music'), 2);

    const look = path.join(root, 'atris', 'taste', 'canvases', 'our-look');
    fs.mkdirSync(look, { recursive: true });
    fs.writeFileSync(path.join(look, 'index.html'), '<title>Taste · ours</title>');
    assert.equal(run('open', 'our-look'), 0);
    assert.match(out.text, /no picture of its source, since it has none/);
    fs.writeFileSync(path.join(look, 'source.png'), 'png');
    assert.equal(run('open', 'our-look'), 0);
    assert.deepEqual(opened.map((address) => path.basename(address)), ['index.html', 'index.html', 'source.png']);
    assert.ok(opened.every((address) => address.startsWith('file://')));
    fs.renameSync(path.join(look, 'source.png'), path.join(look, 'source.jpg'));
    assert.equal(run('open', 'our-look'), 1);
    assert.match(out.text, /handed to this computer's opener: [^\n]*index\.html\n  could not open [^\n]*source\.jpg: no opener here\n/);
    assert.equal(run('show'), 0);
    assert.match(out.text, /canvases to build from: 1 \(/);
    fs.writeFileSync(path.join(look, 'index.html'), '<title>Taste · SOURCE</title>');
    assert.equal(run('show'), 0);
    assert.match(out.text, /canvases to build from: 0, and 1 started but not filled in/);
    assert.equal(run('open', 'our-look'), 2);
    assert.equal(run('open', 'missing'), 2);
    assert.equal(opened.length, 5);

    for (const n of ['one', 'two', 'three', 'four', 'five']) addTaste({ verdict: 'keep', subject: `Headline ${n}`, why: 'x', added: '2026-12-11', root });
    assert.equal(run('list', 'headline'), 0);
    assert.match(out.text, /6 of 7 verdicts found/);
    addTaste({ verdict: 'kill', subject: 'Крупные кнопки', why: 'x', added: '2026-12-11', root: path.join(root, 'ru') });
    assert.equal(matchTaste({ briefText: 'кнопки', root: path.join(root, 'ru') })[0].slug, 'крупные-кнопки');
    const store = path.join(root, 'atris', 'taste.json');
    fs.writeFileSync(store, JSON.stringify({ ...JSON.parse(fs.readFileSync(store, 'utf8')), half: { verdict: 'keep' } }));
    assert.equal(run('list', 'ui', 'colour'), 0);
    assert.match(out.text, /^none of the 7 recorded verdicts shares a word with "colour"[^]*not compared, as too short or too common: ui\.\n1 entry in [^\n]* could not be read as a verdict and is left out\.\n$/);
    fs.writeFileSync(path.join(root, 'atris', 'taste.json'), '[]');
    assert.equal(run('list', 'headline'), 2);
    fs.writeFileSync(path.join(root, 'atris', 'taste.json'), '{not json');
    assert.deepEqual([run(), run('list'), run('show')], [2, 2, 2]);
    assert.match(out.text, /cannot be read[^]*so its verdicts are unknown/);
  } finally {
    restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The one place the suite runs the taste gate for real: the skill's own measuring tool, in a real
// browser, on the skill's own starter canvas. Every test above stubs the gate.
const SKILL = path.join(__dirname, '..', 'atris', 'skills', 'extract-taste');
const HEADER = `<!--
TASTE · fixture
Source:   a made-up page · captured 2026-12-10
Feels:    plain and warm, nearly no colour
Rules:    - Display type 500 at 64/64, tracking -0.03em, sentence case
          - Ink #111 on #fafaf9, one accent #ff4f00 for the main action only
          - Text column 40% of the width, set left
Swaps:    none
Avoid:    gradients and bold weights
Take:     the single accent
Skip:     none
-->`;
const APPLICATION = `<template id="application" data-name="Application · an empty state" data-w="420">
  <style>:host { display: block; background: var(--taste-ground); color: var(--taste-ink); font: 15px/22px var(--taste-sans); } p, pre { margin: 0; padding: 20px 32px; }</style>
  <p>Nothing here yet.</p>
  <pre>&lt;img src="hero.png"&gt; "cover.png"</pre>
</template>
</body>`;
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// The starter as a person would fill it in: its own title and header, no example marks, one more piece.
function filledStarter(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(SKILL, 'canvas', 'canvas.js'), path.join(dir, 'canvas.js'));
  const starter = fs.readFileSync(path.join(SKILL, 'canvas', 'index.html'), 'utf8');
  const from = starter.indexOf('<!--\nTASTE · SOURCE');
  const to = starter.indexOf('-->', from) + 3;
  const filled = (starter.slice(0, from) + HEADER + starter.slice(to))
    .replace('<title>Taste · SOURCE</title>', '<title>Taste · fixture</title>')
    .replaceAll('<!-- TEMPLATE EXAMPLE -->', '')
    .replace('</body>', APPLICATION);
  fs.writeFileSync(path.join(dir, 'index.html'), filled);
  return filled;
}

test('the real gate, in a real browser, passes the filled starter and names each fault put into a copy', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-taste-gate-'));
  try {
    const good = path.join(root, 'good');
    const filled = filledStarter(good);
    const passed = gate(path.join(good, 'index.html'), path.join(good, 'shots'));
    if (/^No Chrome/m.test(passed.output)) return t.skip('no browser on this machine, so the gate did not run');
    assert.equal(passed.status, 0, passed.output);
    assert.deepEqual(passed.problems, []);
    assert.equal(passed.partial, false);
    assert.match(passed.output, /7 items\n\nNo problems\./);
    assert.match(passed.output, /7 of 7 pieces stayed still/);
    assert.ok(fs.existsSync(path.join(good, 'shots', 'application.png')));

    const bad = path.join(root, 'bad');
    filledStarter(bad);
    fs.writeFileSync(path.join(bad, 'source.png'), PIXEL);
    fs.writeFileSync(path.join(bad, 'index.html'), filled
      .replace('Take:     the single accent\n', '')
      .replace('<p>Nothing here yet.</p>', '<p>Nothing here yet.</p><img srcset="source.png 2x" alt="" width="8"><b style="display:block;animation:spin 1s linear infinite">x</b><style>@keyframes spin { to { transform: rotate(360deg) } }</style>'));
    const failed = gate(path.join(bad, 'index.html'), path.join(bad, 'shots'));
    assert.equal(failed.status, 1, failed.output);
    assert.ok(failed.problems.length >= 4, failed.output);
    for (const named of [/Take/, /application uses source\.png/, /application: still moving when the device asks for reduced motion/, /Add a \.gitignore beside the canvas/]) {
      assert.ok(failed.problems.some((line) => named.test(line)), `${named} in ${failed.output}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
