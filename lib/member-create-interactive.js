'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { ensureMemberBundle } = require('./member-scaffold');

const DEFAULT_PROOF = 'Leave concrete evidence that the work meets its goal.';
const PRESETS = [
  'Spot what is coming next and push the gas on growth',
  'Challenge my thinking and help me raise my bar',
  'Build, ship and prove real progress every day',
  'Take recurring ops and daily briefs off my plate',
];

function slugify(value) {
  return String(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function inferRole(job) {
  if (/stripe|finance|revenue|payment/i.test(job)) return 'Finance Monitor';
  if (/grow|next|strategy|blind|push|bar/i.test(job)) return 'Growth Partner';
  if (/research/i.test(job)) return 'Researcher';
  if (/brief|report|inform/i.test(job)) return 'Briefing Lead';
  if (/organize|coordinate|task/i.test(job)) return 'Coordinator';
  return 'Partner';
}

function workspace(cwd) {
  const team = path.join(cwd, 'atris', 'team');
  let map = '';
  try { map = fs.readFileSync(path.join(cwd, 'atris', 'MAP.md'), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const lines = map.split('\n');
  const title = (lines.find(line => /^#\s+/.test(line)) || '').replace(/^#\s+/, '').trim();
  const summary = lines.find(line => line.trim() && !/^\s*(#|\||[-*]|```)/.test(line)) || '';
  let entries = [];
  try { entries = fs.readdirSync(team, { withFileTypes: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const members = entries.filter(e => e.isDirectory() && !e.name.startsWith('_')).map(e => {
    const file = path.join(team, e.name, 'MEMBER.md');
    if (!fs.existsSync(file)) return null;
    const content = fs.readFileSync(file, 'utf8');
    const front = content.match(/^---\s*\n([\s\S]*?)\n---/);
    const role = front && front[1].match(/^role:\s*(.+)$/m);
    return { slug: e.name, role: role ? role[1].trim().replace(/^['"]|['"]$/g, '') : 'member', content };
  }).filter(Boolean);
  return { team, title, summary: summary.trim(), members };
}

function selectedMembers(value, members) {
  const picks = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(picks.map(item => {
    const key = String(item).trim();
    if (!key) return null;
    const member = /^\d+$/.test(key) ? members[Number(key) - 1] : members.find(m => m.slug.toLowerCase() === key.toLowerCase());
    if (!member) throw new Error(`teammate not found: ${key}`);
    return member.slug;
  }).filter(Boolean))];
}

function contextFor(slugs, members, team) {
  return slugs.map(slug => {
    const member = members.find(m => m.slug === slug);
    let lessons = '';
    try { lessons = fs.readFileSync(path.join(team, slug, 'lessons.md'), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const excerpt = text => text.replace(/^---\s*\n[\s\S]*?\n---\s*/,'').trim().slice(0, 500);
    return `### ${slug} (${member.role})\n\n${excerpt(member.content)}${lessons.trim() ? `\n\nLessons:\n${excerpt(lessons)}` : ''}`;
  }).join('\n\n');
}

async function runInteractiveMemberCreate({ cwd = process.cwd(), input = process.stdin, output = process.stdout, promptFn, options = {} } = {}) {
  const ctx = workspace(cwd);
  const interactive = options.interactive !== false;
  let rl;
  const ask = promptFn || (interactive ? (question => new Promise(resolve => rl.question(question, resolve))) : null);
  if (interactive && !promptFn) rl = readline.createInterface({ input, output });
  const say = text => output.write(`${text}\n`);
  try {
    let mode = options.quick ? 'quick' : 'design';
    if (interactive) {
      say('       .  .  .\n    .    o    .\n       .  .  .\n\n  create a teammate');
      if (ctx.title || ctx.summary) say(`\n  ${ctx.title}${ctx.summary ? `\n  ${ctx.summary}` : ''}`);
      if (!options.quick) {
        const choice = (await ask('\n1) Design together (1:1)\n2) Quick add (name + what they do)\nChoose [1]: ')).trim();
        if (choice && !['1', '2'].includes(choice)) throw new Error('choose 1 or 2');
        mode = choice === '2' ? 'quick' : 'design';
      }
    }
    const name = String(options.name || (interactive ? await ask('Name: ') : '')).trim();
    const slug = slugify(name);
    if (!slug) throw new Error('a name with letters or numbers is required');
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new Error('invalid member slug');
    const memberDir = path.join(ctx.team, slug);
    if (fs.existsSync(memberDir) || fs.existsSync(path.join(ctx.team, `${slug}.md`))) throw new Error(`member "${slug}" already exists`);
    let job = options.job || options.mission || '';
    if (!job && interactive) {
      if (mode === 'design') {
        say('\nWhat should they help you push, build or own?');
        PRESETS.forEach((preset, i) => say(`  ${i + 1}) ${preset}`));
        job = await ask('Choose a number or describe the mission: ');
        if (/^[1-4]$/.test(job.trim())) job = PRESETS[Number(job.trim()) - 1];
      } else job = await ask('What they do: ');
    }
    job = String(job).trim();
    if (!job) throw new Error('a job or mission is required');
    let role = options.role || inferRole(job);
    if (interactive && mode === 'design') role = (await ask(`Role title [${role}]: `)).trim() || role;
    let learn = options.learnFrom || '';
    if (interactive && mode === 'design' && ctx.members.length && !learn) {
      say('\nLearn from existing teammates:');
      ctx.members.forEach((m, i) => say(`  ${i + 1}) ${m.slug} (${m.role})`));
      learn = await ask('Numbers or names, separated by commas [skip]: ');
    }
    const learnFrom = selectedMembers(learn, ctx.members);
    let proof = options.proof || DEFAULT_PROOF;
    if (interactive && mode === 'design') proof = (await ask(`How will we know their work is good? [${proof}]: `)).trim() || proof;
    if (interactive && mode === 'design') {
      say(`\n  ${name} (${slug})\n  ${role}\n  ${job}\n  proof: ${proof}${learnFrom.length ? `\n  learn from: ${learnFrom.join(', ')}` : ''}`);
      const confirm = (await ask('\nCreate this teammate? [Y/n]: ')).trim().toLowerCase();
      if (confirm && !['y', 'yes'].includes(confirm)) return { ok: false, cancelled: true };
    }
    const context = contextFor(learnFrom, ctx.members, ctx.team);
    // Reserve the directory atomically so an existing teammate is never overwritten.
    fs.mkdirSync(ctx.team, { recursive: true });
    fs.mkdirSync(memberDir);
    ensureMemberBundle(memberDir, { name: slug, role, description: job, source: 'cli' });
    const memberFile = path.join(memberDir, 'MEMBER.md');
    fs.appendFileSync(memberFile, `\n## Proof Standard\n\n${proof}\n${context ? `\n## Teammate Context\n\n${context}\n` : ''}`);
    fs.writeFileSync(path.join(memberDir, 'lessons.md'), `# Lessons\n${context ? `\n## Teammate Context\n\n${context}\n` : ''}`);
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(memberDir, 'goals.json'), `${JSON.stringify({ schema: 'atris.member_goals.v1', member: slug, updated_at: now, goals: [{ id: 'initial-goal', title: job, status: 'active', cadence: 'manual', why: job, acceptance: [proof], created_at: now, experiments: [], history: [] }] }, null, 2)}\n`);
    const result = { ok: true, slug, name, role, mission: job, mode, learn_from: learnFrom, path: memberDir };
    if (options.json) say(JSON.stringify(result));
    else say(`\ncreated ${slug}.\nnext: atris member 1on1 ${slug}\n      atris member chat ${slug}`);
    return result;
  } finally { if (rl) rl.close(); }
}

module.exports = { runInteractiveMemberCreate };
