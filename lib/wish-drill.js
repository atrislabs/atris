'use strict';

// This is a local drafting surface. Only the existing wish command owns
// capture, verification, delegation and the transition to a mission.
const { collect } = require('./intake-block');
const { wish: fields } = require('./intake-packs.json');
const { clarityAudit, deriveVerifyPlan } = require('./wish-audit');

const usage = 'atris wish drill "<idea>" [--outcome text] [--audience text] [--scope text] [--evidence text] [--json]';

async function drill(args, root, parse, deps = {}) {
  const json = args.includes('--json');
  const log = deps.log || console.log;
  const input = deps.input || process.stdin;
  const interactive = !json && !!input.isTTY;
  const output = deps.output || process.stdout;
  const flags = fields.map(f => f.flag);
  const parsed = parse(args, flags);
  const unsupported = args.some(a => a.startsWith('--') && a !== '--json' && !flags.includes(a.split('=')[0]));
  if (unsupported || parsed.missingValueFlags.length) {
    const help = args.includes('--help');
    log(json ? JSON.stringify({ ok: false, usage }) : usage);
    return help ? 0 : 2;
  }
  const text = parsed.positionals.join(' ').trim();
  const initial = Object.fromEntries(fields.map(f => [f.key, parsed.values[f.flag]]));
  const result = await collect([{ key:'idea', question:'what do you want to make happen?\n> ' }], {
    initial: { idea: text }, input, output, interactive,
  });
  if (!result.ok) {
    log(json ? JSON.stringify({ ok:false, missing:['idea'], usage }) : result.cancelled ? 'cancelled. nothing saved.' : usage);
    return 2;
  }
  const { idea } = result.answers;
  const audit = clarityAudit(idea, root);
  const needed = new Set(audit.missing);
  if (deriveVerifyPlan(idea).status === 'needs-review') needed.add('evidence');
  const questions = fields.filter(f => needed.has(f.key) || initial[f.key]).map(f =>
    f.key === 'outcome' && audit.questions[0] ? { ...f, question: audit.questions[0] } : f);
  const answers = await collect(questions, {
    initial, input, output, interactive,
    describe: f => ({ ...f, question: f.question + '\n> ' }),
  });
  if (!answers.ok) {
    const missing = answers.missing.map(f => f.flag);
    const question = answers.missing[0].question;
    log(json ? JSON.stringify({ ok:false, idea, answers:answers.answers, missing, question }) :
      answers.cancelled ? 'cancelled. nothing saved.' : question + ' (' + missing[0] + ')');
    return 2;
  }
  const { outcome, audience, scope, evidence } = answers.answers;
  const draft = [idea, outcome && 'outcome: ' + outcome, audience && 'for: ' + audience,
    scope && 'first step: ' + scope, evidence && 'evidence: ' + evidence].filter(Boolean).join('\n');
  log(json ? JSON.stringify({ ok:true, draft, answers:answers.answers, saved:false, dispatched:false }) :
    draft + '\n\ndraft only. nothing saved or started.');
  return 0;
}

module.exports = { drill };
