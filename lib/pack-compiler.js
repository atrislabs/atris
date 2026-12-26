'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collect } = require('./intake-block');
const { cadence } = require('./cadence-block');
const { createHash } = require('node:crypto');
const { latest, observeAdapter, linkedTeam } = require('./element-check');
const { policyFor } = require('./pack-policy');

const MARKER = /{{([a-z][a-z0-9_]{0,31})}}/g;

function plain(text, max = 300) {
  if (!text || text.length > max || /[\p{Cc}\p{Bidi_Control}]/u.test(text)) throw Error('use a short line of plain text');
  return text;
}

// A deliberately small Markdown grammar. Reject unknown directives, ambiguous
// duplicates and stray content instead of ignoring a requested permission.
function parse(source) {
  const lines = source.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const take = prefix => {
    const line = lines.shift();
    if (!line?.startsWith(prefix)) throw Error('expected ' + prefix.trim());
    return plain(line.slice(prefix.length).trim());
  };
  const name = take('# ');
  const metric = take('Metric: ');
  const check = take('Check: ');
  const every = take('Every: ');
  const lifetime = take('Lifetime: ');
  if (lines.shift() !== '## Questions') throw Error('expected ## Questions');
  const questions = [];
  while (lines[0]?.startsWith('- ')) {
    const m = /^([a-z][a-z0-9_]{0,31}): (.+)$/.exec(take('- '));
    if (!m || m[1] === 'constructor' || questions.some(q => q.key === m[1])) throw Error('use unique question keys');
    questions.push({ key: m[1], question: m[2] });
  }
  if (!questions.length || questions.length > 12) throw Error('use 1 to 12 questions');
  if (lines.shift() !== '## Mission' || lines.length !== 1) throw Error('end with ## Mission and one template line');
  const template = plain(lines[0], 1500);
  // Read the original markers once. Removing them one at a time can
  // splice a nested expression into a different, apparently valid key.
  const used = new Set();
  const remaining = template.replace(MARKER, (_, key) => {
    if (!questions.some(q => q.key === key)) throw Error('unknown mission placeholder');
    used.add(key);
    return '';
  });
  if (/[{}]/.test(remaining)) throw Error('use a separate {{key}} for each answer');
  for (const { key } of questions) {
    if (!used.has(key)) throw Error('missing mission placeholder {{' + key + '}}');
  }
  return { name, metric, check, every, lifetime, questions, template };
}

function evidenceLabel(receipt) {
  return ({ passed: 'target met', failed: 'target not met', stale: 'check expired' })[receipt.verdict] || 'no current check';
}

function render(pack) {
  const escape = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const { receipt, intake, name, mission, loop, check } = pack;
  const value = receipt.value == null ? '' : receipt.value + ' / ' + check.spec.predicate.value + ' · ';
  const stamp = date => new Date(date).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const refresh = check.name === 'ci' ? 'ci ' + check.target : 'networks';
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escape(name)}</title><style>
body{font:17px/1.55 system-ui;background:#f4f6f2;color:#18322c;margin:0;overflow-wrap:anywhere}
main{max-width:42rem;margin:auto;padding:3rem 6%}h1{line-height:1.1;font-size:2.35rem}
section{background:white;border:1px solid #d4ded5;border-radius:1rem;padding:1.3rem;margin:1rem 0}
h2,dt{font-size:1rem;margin:0;font-weight:650}dd{margin:0 0 1rem;color:#45635a}
small{color:#38665a}strong{font-size:1.4rem}</style>
<main><small>LOCAL PREVIEW · HUMAN REVIEW REQUIRED</small><h1>${escape(name)}</h1>
<section><h2>${escape(check.target)} · ${escape(check.spec.currency)}</h2>
<strong>${escape(value)}</strong>${evidenceLabel(receipt)}
${receipt.observed_at ? '<br><small>Observed ' + stamp(receipt.observed_at) + ' · Valid until ' + stamp(receipt.expires_at) + '</small>' : ''}
<br><small>Refresh with <code>atris element check ${escape(refresh)}</code></small>
</section><section><h2>Proposed work</h2><p>${escape(mission || 'Answer the remaining questions to prepare the draft.')}</p>
<dl>${intake.fields.map(f => '<dt>' + escape(f.question) + '</dt><dd>' + escape(intake.answers[f.key] || 'Awaiting answer') + '</dd>').join('')}</dl></section>
<p>Every ${escape(loop.every)} for ${escape(loop.lifetime)} after activation. No schedule started.</p>
<small>Nothing sent, executed or accepted.</small></main></html>`;
}

async function compile(source, { root, answers = {}, now, interactive = false }) {
  const manifest = parse(source);
  const { policy, check, schedule } = policyFor(manifest, root);
  for (const key of Object.keys(answers)) {
    if (!manifest.questions.some(q => q.key === key)) throw Error('unknown answer key');
  }
  const input = await collect(manifest.questions, { initial: answers, interactive,
    describe: f => ({ ...f, question: f.question + '\n> ' }) });
  if (input.cancelled) throw Error('cancelled. nothing saved.');
  Object.values(input.answers).forEach(value => plain(value));
  const mission = input.ok ? manifest.template.replace(MARKER, (_, key) => input.answers[key]) : null;
  // Reading the answers can take longer than the lifetime of the evidence.
  if (check.name === 'networks' && linkedTeam(root) !== check.target) {
    throw Error('the linked business changed. start the preview again.');
  }
  const observation = latest(root, now ?? Date.now(), check.name).find(c => c.target === check.target);
  const receipt = { verdict: observation?.verdict || 'unknown', value: observation?.value ?? null,
    observed_at: observation?.observed_at || null, expires_at: observation?.expires_at || null,
    accepted: false, source: observation ? 'element-check-' + check.name + '.json' : null };
  const first = cadence({ at: schedule.every_ms, everyMs: schedule.every_ms, expiresAt: schedule.ttl_ms }, 0);
  const pack = {
    schema: 'atris.pack.preview.v1', name: manifest.name, policy, check, mission,
    intake: { fields: manifest.questions, answers: input.answers, missing: input.missing.map(f => f.key) },
    loop: { ...schedule, every: manifest.every, lifetime: manifest.lifetime,
      first_due_after_ms: first.nextAt, active: false },
    receipt,
  };
  return { ...pack, page: render(pack) };
}

async function observe(root, source, pack, target, deps) {
  if (!pack.mission) throw Error('answer all questions before checking');
  if (pack.check.target !== target) throw Error('target must match the preview');
  const evidence = await observeAdapter(root, pack.check.name, target, deps);
  const digest = value => createHash('sha256').update(value).digest('hex');
  return {
    schema: 'atris.pack.observation.v1',
    manifest_sha256: digest(source),
    mission_sha256: digest(pack.mission),
    name: pack.name, target, check: pack.check.name, evidence,
    active: false, accepted: false,
  };
}

async function run(args, { refresh = false, deps = {} } = {}) {
  const json = args.includes('--json');
  const html = args.includes('--html');
  try {
    const [file, ...rest] = args;
    if (!file || file.startsWith('-') || !file.endsWith('.md') || (html && json)) {
      throw Error(refresh ? 'use pack observe <file.md> --target <repository or business ID> [--answer key=value] [--json]' :
        'use pack compile <file.md> [--answer key=value] [--json | --html]');
    }
    let target;
    if (refresh && html) throw Error('use --json for the observation receipt');
    const answers = Object.create(null);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--json' || rest[i] === '--html') continue;
      if (refresh && rest[i] === '--target' && target === undefined) {
        target = rest[++i];
        if (!target || target.startsWith('-')) throw Error('supply a target');
        continue;
      }
      const match = rest[i] === '--answer' && /^([a-z][a-z0-9_]{0,31})=(.+)$/.exec(rest[++i]);
      if (!match || Object.hasOwn(answers, match[1])) throw Error('use --answer key=value once per question');
      answers[match[1]] = plain(match[2].trim());
    }
    if (refresh && !target) throw Error('use --target with the repository or linked business ID');
    const root = fs.realpathSync(process.cwd());
    const resolved = fs.realpathSync(file);
    if (!resolved.startsWith(root + path.sep) || !resolved.endsWith('.md')) throw Error('choose a Markdown file inside this folder');
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > 65536) throw Error('choose a Markdown file up to 64 KiB');
    const source = fs.readFileSync(resolved, 'utf8');
    const pack = await compile(source, { root, answers,
      interactive: !json && !html && !!process.stdin.isTTY && !!process.stdout.isTTY });
    if (refresh) {
      const receipt = await observe(root, source, pack, target, deps);
      const { verdict, observation, spec } = receipt.evidence;
      if (json) console.log(JSON.stringify(receipt));
      else {
        const score = observation ? ' · ' + observation.value + ' of ' + spec.predicate.value + ' ' + spec.currency : '';
        console.log(target + ' · ' + evidenceLabel({ verdict }) + score);
        console.log('See atris element loops. Nothing scheduled, sent or accepted.');
      }
      return verdict === 'passed' ? 0 : verdict === 'failed' ? 1 : 2;
    }
    if (json) console.log(JSON.stringify(pack));
    else if (html) console.log(pack.page);
    else {
      console.log(pack.name + ' · local preview');
      console.log(pack.mission || 'Still needed: ' + pack.intake.missing.join(', '));
      console.log(pack.check.target + ' · ' + evidenceLabel(pack.receipt));
      console.log('Every ' + pack.loop.every + ' for ' + pack.loop.lifetime + ' after activation.');
      console.log('Human review required. Nothing scheduled, sent or accepted.');
    }
    return 0;
  } catch (err) {
    const error = err.code ? 'cannot read that local pack' : err.message;
    if (json) console.log(JSON.stringify({ ok: false, error }));
    else console.error(error);
    return 2;
  }
}

module.exports = { compile, run };
