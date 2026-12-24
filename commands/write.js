// atris write: guided writing sessions (plan-do-review for prose).
//
// The contract: the human types every word of the draft. Atris structures the
// session (outline beats with states), tracks progress against the plan, and
// reviews against the taste gate (writing policy + slop detector). It NEVER
// writes or rewrites prose. Review output is suggestions, not edits.
//
// Session = a folder of plain markdown, so the same files open in the web and
// desktop editors with no extra format:
//   atris/writing/<slug>/plan.md    outline beats: [ ] empty, [~] drafted, [x] passed
//   atris/writing/<slug>/draft.md   the piece, human-only territory
//
// Usage:
//   atris write start "<topic>" [--dump "raw ideas"] [--beats "a | b | c"]
//   atris write status [slug]     progress: which beats are landed
//   atris write review [slug]     taste gate: policy checklist + slop scan (read-only)
//   atris write pass <n> [slug]   mark beat n passed (human calls it, not the AI)
//   atris write list              list sessions
//
// Zero external deps (Node built-ins only). Repo contract.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { scanFile, RULES, loadProjectRules } = require('./slop');
const { isHelpToken } = require('../lib/noninteractive');
const writer1 = require('../lib/writer-1');

const WRITING_DIR = path.join('atris', 'writing');
// Beats are question-shaped (Pollan: "almost everything I write is a quest to
// answer a question"). The piece has suspense built in structurally: each beat
// exists to answer its question, and the reader wonders if you will.
const DEFAULT_BEATS = [
  { title: 'Hook', q: 'What is the moment this became a question for you? Start naive: wonder on page one, never lecture.' },
  { title: 'Thesis', q: 'What is the question this piece exists to answer? Pose it so the reader has to know.' },
  { title: 'Evidence', q: 'What did you actually see happen? The specific thing, not the category. Spread facts thin so the story never sags.' },
  { title: 'Counterpunch', q: 'What would a smart skeptic say back? Steelman it, then answer in your own words.' },
  { title: 'Landing', q: 'Did you answer the question you posed? Say what the reader should do or believe now, and stop.' },
];
const STATE_ICON = { ' ': '·', '~': '◐', x: '●' };
const STATE_WORD = { ' ': 'empty', '~': 'drafted', x: 'passed' };

function slugify(topic) {
  return topic.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'untitled';
}

function sessionDir(slug, root = process.cwd()) {
  return path.join(root, WRITING_DIR, slug);
}

function listSessions(root = process.cwd()) {
  const dir = path.join(root, WRITING_DIR);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter((n) => fs.existsSync(path.join(dir, n, 'plan.md')))
    .map((n) => ({ slug: n, mtime: fs.statSync(path.join(dir, n, 'plan.md')).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
}

function resolveSlug(maybeSlug, root = process.cwd()) {
  if (maybeSlug && fs.existsSync(path.join(sessionDir(maybeSlug, root), 'plan.md'))) return maybeSlug;
  if (maybeSlug) return null;
  const sessions = listSessions(root);
  return sessions.length ? sessions[0].slug : null;
}

// Parse plan.md → { topic, beats: [{ n, state, title, q }] }
// A beat line may be followed by an indented `? question` line: the question that beat answers.
function readPlan(slug, root = process.cwd()) {
  const text = fs.readFileSync(path.join(sessionDir(slug, root), 'plan.md'), 'utf8');
  const topic = (text.match(/^# plan: (.+)$/m) || [, slug])[1];
  const beats = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^- \[([ ~x])\] (\d+)\. (.+)$/i);
    if (!m) continue;
    const qm = (lines[i + 1] || '').match(/^\s+\? (.+)$/);
    beats.push({ state: m[1].toLowerCase(), n: +m[2], title: m[3].trim(), q: qm ? qm[1].trim() : null });
  }
  return { topic, beats, text };
}

function writePlanStates(slug, beats, root = process.cwd()) {
  const file = path.join(sessionDir(slug, root), 'plan.md');
  let text = fs.readFileSync(file, 'utf8');
  for (const b of beats) {
    text = text.replace(new RegExp(`^- \\[[ ~x]\\] ${b.n}\\. `, 'im'), `- [${b.state}] ${b.n}. `);
  }
  fs.writeFileSync(file, text);
}

// Words the human has typed under each `## beat` heading in draft.md.
function draftWordCounts(slug, beats, root = process.cwd()) {
  let text = '';
  try { text = fs.readFileSync(path.join(sessionDir(slug, root), 'draft.md'), 'utf8'); } catch {}
  const lines = text.split(/\r?\n/);
  const counts = new Map(beats.map((b) => [b.n, 0]));
  let current = null;
  for (const line of lines) {
    const h = line.match(/^## (.+)$/);
    if (h) {
      const beat = beats.find((b) => h[1].trim().toLowerCase() === b.title.toLowerCase());
      current = beat ? beat.n : null;
      continue;
    }
    if (current !== null) {
      const words = line.trim().split(/\s+/).filter(Boolean).length;
      counts.set(current, counts.get(current) + words);
    }
  }
  return counts;
}

// Sync beat states from the draft: empty→drafted when words land. Never downgrades passed.
function syncStates(slug, root = process.cwd()) {
  const plan = readPlan(slug, root);
  const counts = draftWordCounts(slug, plan.beats, root);
  let changed = false;
  for (const b of plan.beats) {
    const words = counts.get(b.n) || 0;
    if (b.state === ' ' && words > 0) { b.state = '~'; changed = true; }
    if (b.state === '~' && words === 0) { b.state = ' '; changed = true; }
  }
  if (changed) writePlanStates(slug, plan.beats, root);
  return { ...plan, counts };
}

function start(argv, root = process.cwd()) {
  if ((argv || []).some(isHelpToken)) {
    console.error('  usage: atris write start "<topic>" [--dump "..."] [--beats "a | b | c"]');
    return 2;
  }
  const topic = argv.filter((a, i) => !a.startsWith('-') && !['--dump', '--beats'].includes(argv[i - 1])).join(' ').trim();
  if (!topic) { console.error('  usage: atris write start "<topic>" [--dump "..."] [--beats "a | b | c"]'); return 2; }
  const flag = (name) => { const i = argv.indexOf(name); return i !== -1 ? argv[i + 1] : null; };
  const dump = flag('--dump');
  const beatsArg = flag('--beats');
  const beats = beatsArg
    ? beatsArg.split('|').map((s) => s.trim()).filter(Boolean).map((t) => ({ title: t, q: GENERIC_QUESTION(t) }))
    : DEFAULT_BEATS;

  const slug = slugify(topic);
  const dir = sessionDir(slug, root);
  if (fs.existsSync(path.join(dir, 'plan.md'))) { console.error(`  session already exists: ${slug} (atris write status ${slug})`); return 2; }
  fs.mkdirSync(dir, { recursive: true });

  const dumpLines = dump ? dump.split(/\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean).map((s) => `- ${s}`) : ['- (dump raw ideas here)'];
  const plan = [
    `# plan: ${topic}`, '',
    '## Dump', ...dumpLines, '',
    '## Outline',
    ...beats.flatMap((b, i) => [`- [ ] ${i + 1}. ${b.title}`, `      ? ${b.q}`]), '',
    '## Gate',
    '- review: atris write review runs the taste checklist + slop scan',
    '- pass: you call `atris write pass <n>` when a beat holds up. The AI never calls it.',
    '- inflow: once drafting starts, no new research. Work with what you have.', '',
  ].join('\n');
  const draft = [`# ${topic}`, '', ...beats.flatMap((b) => [`## ${b.title}`, '']), ''].join('\n');

  fs.writeFileSync(path.join(dir, 'plan.md'), plan);
  fs.writeFileSync(path.join(dir, 'draft.md'), draft);

  console.log(`\n  ✓ session started: ${slug}`);
  console.log(`    plan:  ${path.relative(root, path.join(dir, 'plan.md'))}`);
  console.log(`    draft: ${path.relative(root, path.join(dir, 'draft.md'))}  ← you write here, every word`);
  console.log(`\n  beats: ${beats.map((b) => b.title).join(' → ')}`);
  console.log(`  first question: ${beats[0].q}`);
  console.log(`  next: open the draft, answer under "## ${beats[0].title}", then \`atris write\`\n`);
  return 0;
}

function status(argv, root = process.cwd()) {
  const slug = resolveSlug(argv.find((a) => !a.startsWith('-')), root);
  if (!slug) { console.error('  no writing session found. start one: atris write start "<topic>"'); return 2; }
  const { topic, beats, counts } = syncStates(slug, root);
  const done = beats.filter((b) => b.state === 'x').length;
  const drafted = beats.filter((b) => b.state === '~').length;
  const totalWords = [...counts.values()].reduce((a, b) => a + b, 0);

  console.log(`\n  ${topic}  (${slug})`);
  console.log(`  ${beats.map((b) => STATE_ICON[b.state]).join(' ')}   ${done} passed · ${drafted} drafted · ${totalWords} words\n`);
  for (const b of beats) {
    const words = counts.get(b.n) || 0;
    console.log(`  ${STATE_ICON[b.state]} ${String(b.n).padStart(2)}. ${b.title.padEnd(24)} ${STATE_WORD[b.state].padEnd(8)} ${words ? `${words} words` : ''}`);
  }
  const next = beats.find((b) => b.state === ' ') || beats.find((b) => b.state === '~');
  if (!beats.length) console.log(`  plan.md has no outline. add lines like "- [ ] 1. Hook" to it.\n`);
  else if (next) console.log(`\n  next: ${next.state === ' ' ? `answer "${beatQuestion(next)}"` : `review "${next.title}", then \`atris write pass ${next.n}\` if it holds`}\n`);
  else console.log(`\n  all beats passed. run \`atris write review\` for the final gate.\n`);
  return 0;
}

function review(argv, root = process.cwd()) {
  const json = argv.includes('--json');
  const slug = resolveSlug(argv.find((a) => !a.startsWith('-')), root);
  if (!slug) { console.error('  no writing session found. start one: atris write start "<topic>"'); return 2; }
  const { topic, beats, counts } = syncStates(slug, root);
  const draftPath = path.join(sessionDir(slug, root), 'draft.md');
  const findings = scanFile(draftPath, RULES.concat(loadProjectRules(root)));
  let draftRaw = '';
  try { draftRaw = fs.readFileSync(draftPath, 'utf8'); } catch {}
  const craft = writer1.analyzeWritingCraft(draftRaw);
  const empty = beats.filter((b) => (counts.get(b.n) || 0) === 0);

  if (json) {
    console.log(JSON.stringify({
      slug, topic, ok: findings.length === 0 && empty.length === 0,
      beats: beats.map((b) => ({ n: b.n, title: b.title, state: STATE_WORD[b.state], words: counts.get(b.n) || 0 })),
      slop: findings.map((f) => ({ line: f.line, rule: f.rule, why: f.why, snippet: f.snippet })),
      craft: {
        words: craft.words,
        sentences: craft.sentences,
        avgWordsPerSentence: craft.avgWordsPerSentence,
        readSeconds: craft.readSeconds,
        hardTellCount: craft.hardTellCount,
        hedgeCount: craft.hedgeCount,
      },
    }, null, 2));
    return findings.length || empty.length ? 1 : 0;
  }

  console.log(`\n  review: ${topic}\n`);
  if (craft.words > 0) {
    console.log(`  craft: ${craft.words} words · ${craft.sentences} sentences · avg ${craft.avgWordsPerSentence}w · ~${craft.readSeconds}s aloud`);
  }
  if (empty.length) {
    console.log(`  ⚠ ${empty.length} beat${empty.length === 1 ? '' : 's'} still empty: ${empty.map((b) => b.title).join(', ')}`);
  }
  if (findings.length) {
    console.log(`\n  slop tells (fix them yourself, atris never edits your draft):`);
    for (const f of findings) console.log(`  ✗ draft.md:${f.line}  ${f.rule.padEnd(16)} ${f.why}`);
  } else {
    console.log(`  ✓ slop scan clean`);
  }
  console.log(`\n  human passes (atris/policies/writing.md):`);
  console.log(`  - read it out loud: mark stumbles, boredom, and the parts you speed up`);
  console.log(`  - voice check: would someone recognize this as yours, blind?`);
  console.log(`  - one-sentence test: can you state the core insight in one line?`);
  console.log(`  - would you send it to someone you respect?`);
  console.log(`\n  when a beat holds up: atris write pass <n>\n`);
  return findings.length || empty.length ? 1 : 0;
}

function pass(argv, root = process.cwd()) {
  const n = parseInt(argv[0], 10);
  if (!n) { console.error('  usage: atris write pass <beat-number> [slug]'); return 2; }
  const slug = resolveSlug(argv[1], root);
  if (!slug) { console.error('  no writing session found.'); return 2; }
  const plan = readPlan(slug, root);
  const beat = plan.beats.find((b) => b.n === n);
  if (!beat) { console.error(`  no beat ${n} in ${slug}`); return 2; }
  const counts = draftWordCounts(slug, plan.beats, root);
  if ((counts.get(n) || 0) === 0) { console.error(`  beat ${n} "${beat.title}" has no words yet, write it first`); return 2; }
  beat.state = 'x';
  writePlanStates(slug, plan.beats, root);
  console.log(`  ● passed: ${n}. ${beat.title}`);
  return 0;
}

function list(root = process.cwd()) {
  const sessions = listSessions(root);
  if (!sessions.length) { console.log('\n  no writing sessions yet. start one: atris write start "<topic>"\n'); return 0; }
  console.log('');
  for (const s of sessions) {
    const { topic, beats } = readPlan(s.slug, root);
    console.log(`  ${beats.map((b) => STATE_ICON[b.state]).join('')}  ${s.slug.padEnd(32)} ${topic}`);
  }
  console.log('');
  return 0;
}

// ---- coach: intelligent, proactive, gets the writer going. Never writes prose. ----

const GENERIC_QUESTION = (title) => `What question does "${title}" answer for the reader? Answer it in your own words.`;

function beatQuestion(beat) {
  return beat.q || GENERIC_QUESTION(beat.title);
}

// Pollan: re-edit the whole piece before writing anything new. It primes the pump
// and loads the draft back into short-term memory. Fires when you return to a
// session on a later day.
function isReturningSession(slug, root) {
  try {
    const m = fs.statSync(path.join(sessionDir(slug, root), 'draft.md')).mtime;
    return m.toDateString() !== new Date().toDateString();
  } catch { return false; }
}

function dumpSeeds(planText) {
  const m = planText.match(/## Dump\n([\s\S]*?)(\n## |$)/);
  if (!m) return [];
  return m[1].split('\n').map((l) => l.replace(/^- /, '').trim()).filter((l) => l && !l.startsWith('(dump'));
}

function coachLogPath(slug, root) { return path.join(sessionDir(slug, root), 'coach.md'); }

function appendCoachNote(slug, note, root = process.cwd()) {
  const file = coachLogPath(slug, root);
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const header = fs.existsSync(file) ? '' : `# coach log\n\nStyle lessons and session notes. This is the training data for your voice.\n`;
  fs.appendFileSync(file, `${header}\n## ${stamp}\n${note.trim()}\n`);
}

function claudeAvailable() {
  try { return spawnSync('claude', ['--version'], { timeout: 8000 }).status === 0; } catch { return false; }
}

function coachPrompt({ topic, beats, counts, findings, planText, draftText, currentBeat }) {
  return [
    'You are a writing coach inside atris write. HARD RULES:',
    '- You NEVER write, rewrite, or suggest replacement prose for the draft. Not one sentence.',
    '- You coach: point at what the writer did well IN THEIR OWN WORDS, ask one question, teach one style lesson.',
    '- Be warm and direct. No em dashes. No hype words. Sentence case. Under 140 words total.',
    '',
    'Coaching doctrine (Pollan):',
    '- Every beat answers a question. Suspense comes from whether the writer answers it.',
    '- Idiot on page one: the hook should wonder, never lecture. Voice starts naive, sophisticates as it goes.',
    '- Narrative depends on conflict; spread exposition thin or the story sags.',
    '- Once drafting starts, no new information: work with what the writer has and what they remember.',
    '',
    'Output EXACTLY these three sections:',
    'CHEER: quote the writer\'s single best sentence from the draft verbatim and say specifically why it works. If the draft is empty, cheer the strongest dump line instead.',
    `QUESTION: one pointed question to get the next words out for the beat "${currentBeat}". A question they answer in their own voice.`,
    'LESSON: one concrete, reusable style observation about THIS writer (pattern you see in their words, good or fixable). One sentence.',
    '',
    `Topic: ${topic}`,
    `Beats: ${beats.map((b) => `${b.title}(${STATE_WORD[b.state]},${counts.get(b.n) || 0}w)`).join(' ')}`,
    findings.length ? `Slop findings: ${findings.map((f) => `${f.rule}@${f.line}`).join(', ')}` : 'Slop scan: clean',
    '',
    '--- plan.md ---', planText,
    '--- draft.md ---', draftText || '(empty)',
  ].join('\n');
}

function coach(argv, root = process.cwd()) {
  const offline = argv.includes('--offline');
  const slug = resolveSlug(argv.find((a) => !a.startsWith('-')), root);
  if (!slug) { console.error('  no writing session found. start one: atris write start "<topic>"'); return 2; }
  const { topic, beats, counts, text: planText } = syncStates(slug, root);
  const draftFile = path.join(sessionDir(slug, root), 'draft.md');
  let draftText = ''; try { draftText = fs.readFileSync(draftFile, 'utf8'); } catch {}
  const findings = scanFile(draftFile, RULES.concat(loadProjectRules(root)));
  const current = beats.find((b) => b.state === ' ') || beats.find((b) => b.state === '~') || beats[beats.length - 1] || { title: topic };
  const done = beats.filter((b) => b.state === 'x').length;
  const totalWords = [...counts.values()].reduce((a, b) => a + b, 0);

  console.log(`\n  coach · ${topic}`);
  console.log(`  ${beats.map((b) => STATE_ICON[b.state]).join(' ')}   ${totalWords} words in, ${done}/${beats.length} beats passed\n`);

  // Day-two ritual: prime the pump before anything new lands.
  if (totalWords > 0 && isReturningSession(slug, root)) {
    console.log('  welcome back. before anything new: read the whole draft, top to bottom, and touch it up.');
    console.log('  it loads the piece back into your head, and it quietly makes your opening the best part.\n');
  }

  if (!offline && claudeAvailable()) {
    const prompt = coachPrompt({ topic, beats, counts, findings, planText, draftText, currentBeat: current.title });
    // Machine memory and load at both ends of the launch, so one killed with
    // SIGKILL says whether the machine was short on memory.
    const endResource = require('../lib/engine-resource').startEngineRun(root, { engine: 'claude', task: 'write coach' });
    const res = spawnSync('claude', ['-p', prompt], { encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024 });
    // spawnSync does not throw, so a failure is passed in the thrown shape.
    const end = endResource(res.error || res.signal || res.status !== 0 ? {
      code: res.error && res.error.code,
      signal: res.signal,
      stderr: res.stderr,
      message: res.error ? res.error.message : `claude exited ${res.status}`,
    } : null);
    const out = (res.stdout || '').trim();
    if (res.status === 0 && /QUESTION:/.test(out)) {
      console.log(out.split('\n').map((l) => `  ${l}`).join('\n'));
      const lesson = (out.match(/LESSON:\s*([\s\S]*?)$/m) || [])[1];
      if (lesson) appendCoachNote(slug, `- lesson: ${lesson.trim()}`, root);
      console.log(`\n  your move: answer under "## ${current.title}" in draft.md, then \`atris write status\`\n`);
      return 0;
    }
    const stopped = end && end.cause ? `claude coach stopped by ${res.signal}; ${end.cause}` : 'claude coach unavailable';
    console.log(`  (${stopped}, falling back to the offline coach)\n`);
  }

  // Offline coach: still proactive, still gets you going. Seeds + one question.
  const seeds = dumpSeeds(planText);
  if (totalWords > 0) {
    console.log(`  you have ${totalWords} words down. inflow is closed: work with what you have and what you remember.`);
  } else if (seeds.length) {
    console.log('  your raw material (pick the line with the most heat and start there):');
    for (const s of seeds.slice(0, 4)) console.log(`    · ${s}`);
  }
  console.log(`\n  next beat: ${current.title}`);
  console.log(`  question: ${beatQuestion(current)}`);
  if (findings.length) console.log(`\n  while you are in there: ${findings.length} slop tell${findings.length === 1 ? '' : 's'} to fix in your own words (atris write review for the list)`);
  console.log(`\n  your move: answer under "## ${current.title}" in draft.md, then \`atris write status\`\n`);
  return 0;
}

async function flow(argv, root = process.cwd(), options = {}) {
  if ((argv || []).some(isHelpToken)) {
    console.log('  usage: atris write flow [slug-or-topic]');
    return 0;
  }
  const arg = (argv || []).find((a) => !a.startsWith('-')) || '';
  let session = null;
  if (arg) {
    const slug = slugify(arg);
    session = writer1.loadFlowSession(slug, root) || writer1.createFlowSession(arg, slug);
  } else {
    const latest = resolveSlug(null, root);
    if (latest) {
      session = writer1.loadFlowSession(latest, root) || writer1.createFlowSession(readPlan(latest, root).topic, latest);
    } else {
      session = writer1.createFlowSession();
    }
  }
  const ax = require('../ax');
  await ax.chat({
    mode: 'flow',
    cwd: root,
    flowSession: session,
    persistFlow: options.persistFlow !== undefined ? options.persistFlow : true,
    input: options.input,
    output: options.output,
    stageRunner: options.stageRunner,
  });
  return 0;
}

async function draft(argv, root = process.cwd(), options = {}) {
  if ((argv || []).some(isHelpToken)) {
    console.log('  usage: atris write draft "<topic>" [--out <file>] [--skip-gather] [--skip-edit]');
    return 0;
  }
  const flag = (name) => { const i = (argv || []).indexOf(name); return i !== -1 ? argv[i + 1] : null; };
  const outFile = flag('--out');
  const skipGather = (argv || []).includes('--skip-gather');
  const skipEdit = (argv || []).includes('--skip-edit');
  const promptParts = [];
  for (let i = 0; i < (argv || []).length; i += 1) {
    if (argv[i] === '--out') { i += 1; continue; }
    if (argv[i].startsWith('-')) continue;
    promptParts.push(argv[i]);
  }
  const prompt = promptParts.join(' ').trim();
  if (!prompt) {
    console.error('  usage: atris write draft "<topic>" [--out <file>]');
    return 2;
  }
  const result = await writer1.runWriter1(prompt, {
    cwd: root,
    skipGather,
    skipEdit,
    stageRunner: options.stageRunner,
    onStage: (evt) => {
      if (evt.phase === 'start') console.error(`  · ${evt.stage.name} (${evt.stage.tier} · ${evt.stage.model})...`);
      else if (evt.phase === 'done') console.error(`  · ${evt.stage.name} done (${evt.durationMs}ms)${evt.guard ? ` · ${evt.guard.reason}` : ''}`);
    },
  });
  if (outFile) {
    const abs = path.resolve(root, outFile);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `${result.output}\n`, 'utf8');
    console.log(`  ✓ saved ${path.relative(root, abs)} (${result.craft.words} words, ${result.slop.findings.length} slop tells)`);
  } else {
    console.log(result.output);
  }
  return 0;
}

async function polish(argv, root = process.cwd(), options = {}) {
  if ((argv || []).some(isHelpToken)) {
    console.log('  usage: atris write polish <file> [--apply]');
    return 0;
  }
  const apply = (argv || []).includes('--apply');
  const target = (argv || []).find((a) => !a.startsWith('-'));
  if (!target) {
    console.error('  usage: atris write polish <file> [--apply]');
    return 2;
  }
  const abs = path.resolve(root, target);
  if (!fs.existsSync(abs)) {
    console.error(`  file not found: ${target}`);
    return 2;
  }
  const before = fs.readFileSync(abs, 'utf8');
  const stageRunner = options.stageRunner || writer1.runLocalStage;
  const { editRes } = await writer1.runLightEditStage(before, writer1.WRITER_1_STAGES.edit, stageRunner, { cwd: root });
  const guard = writer1.evaluateLightEdit(before, (editRes && editRes.output) || '');
  const cleaned = writer1.cleanProseSlop(guard.text);
  const craft = writer1.analyzeWritingCraft(cleaned.text);

  if (apply) {
    fs.writeFileSync(abs, `${cleaned.text}\n`, 'utf8');
    console.log(`  ✓ polished ${target} · ${guard.reason} · ${craft.words} words`);
  } else {
    console.log(`  preview (${guard.reason} · ${craft.words} words · ${craft.hardTellCount} tells)\n`);
    console.log(cleaned.text);
    console.log(`\n  pass --apply to write back to ${target}`);
  }
  return 0;
}

function record(argv, root = process.cwd()) {
  if ((argv || []).some(isHelpToken)) {
    console.log('  usage: atris write record [slug]');
    return 0;
  }
  const arg = (argv || []).find((a) => !a.startsWith('-'));
  const slug = arg && fs.existsSync(path.join(sessionDir(arg, root), 'flow.json'))
    ? arg
    : resolveSlug(arg, root);
  if (!slug) {
    console.error('  no writing session found. start one: atris write start "<topic>" or atris write flow');
    return 2;
  }
  const loaded = writer1.loadFlowSession(slug, root);
  if (loaded) {
    console.log(writer1.formatWrittenByYouRecord(loaded));
    return 0;
  }
  const plan = readPlan(slug, root);
  let draftText = '';
  try { draftText = fs.readFileSync(path.join(sessionDir(slug, root), 'draft.md'), 'utf8'); } catch {}
  const craft = writer1.analyzeWritingCraft(draftText);
  const lines = [
    `# ${plan.topic}`,
    '',
    `Written by you (${slug})`,
    `${craft.words} words, ${craft.sentences} sentences, 0 pasted`,
    '',
    draftText.trim(),
  ];
  console.log(lines.join('\n'));
  return 0;
}

function help() {
  console.log(`
  atris write: guided writing sessions (you write every word; atris structures + reviews)

    atris write                   the coach: knows where you are, gets you going
    atris write start "<topic>" [--dump "..."] [--beats "a | b | c"]
    atris write flow [slug]       co-write in flow state with Neon Low + Atris Fast (saves to disk)
    atris write draft "<topic>"   three-tier writer-1 draft (Terra Low -> Neon Low -> Atris Fast)
    atris write polish <file>     light grammar pass on Atris Fast under a 15% voice-guard cap
    atris write record [slug]     export a Noteflow-compatible "Written by you" record
    atris write coach [slug]      the coach: cheers your best line, asks the next question (--offline for no-LLM)
    atris write status [slug]     progress against the outline (beats landed)
    atris write review [slug]     taste gate: slop scan + craft stats + writing-policy passes (read-only)
    atris write pass <n> [slug]   mark beat n passed, the human calls it
    atris write list              all sessions

  sessions are plain markdown in atris/writing/<slug>/, the same files open
  in the web and desktop editors. atris never writes or edits your draft.
`);
  return 0;
}

function writeCommand(argv) {
  const sub = argv[0];
  if (sub === 'start') return start(argv.slice(1));
  if (sub === 'flow') return flow(argv.slice(1));
  if (sub === 'draft') return draft(argv.slice(1));
  if (sub === 'polish') return polish(argv.slice(1));
  if (sub === 'record') return record(argv.slice(1));
  if (sub === 'coach' || sub === 'kick') return coach(argv.slice(1));
  if (sub === 'status') return status(argv.slice(1));
  if (sub === 'review') return review(argv.slice(1));
  if (sub === 'pass') return pass(argv.slice(1));
  if (sub === 'list') return list();
  // bare `atris write` (flags allowed) IS the coach: one door, it knows where you are and gets you going
  if (!sub || sub.startsWith('-')) return listSessions().length ? coach(argv) : help();
  if (sub === 'help') return help();
  // `atris write "some topic"` sugar → start
  return start(argv);
}

module.exports = { writeCommand, start, flow, draft, polish, record, status, review, pass, coach, dumpSeeds, listSessions, readPlan, draftWordCounts, syncStates, slugify };
