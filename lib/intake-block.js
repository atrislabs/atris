'use strict';

const readline = require('node:readline');

// Closing the terminal is not an empty answer. In particular, never turn
// Ctrl-D at a confirmation into acceptance of the displayed default.
function ask(rl, question) {
  if (rl.closed) return Promise.resolve(null);
  return new Promise(resolve => {
    const cancel = () => resolve(null);
    rl.once?.('close', cancel);
    rl.question(question, answer => {
      rl.removeListener?.('close', cancel);
      resolve(answer.trim());
    });
  });
}

// Packs contain only data. The caller can supply options and defaults that
// depend on earlier answers. No file, command or action is taken from a pack.
async function collect(fields, { input = process.stdin, output = process.stdout,
  interactive = input.isTTY, initial = {}, describe = field => field, log = console.log } = {}) {
  const answers = {};
  const missing = [];
  const seen = new Set();
  for (const field of fields) {
    const key = field?.key;
    if (typeof key !== 'string' || !/^[a-z][a-z0-9_]*$/i.test(key) || seen.has(key) ||
        typeof field.question !== 'string' || !field.question.trim()) throw Error('invalid interview field');
    seen.add(key);
  }
  let rl;
  try {
    for (const field of fields) {
      const key = field.key;
      const supplied = Object.hasOwn(initial, key) ? String(initial[key] ?? '').trim() : '';
      if (supplied) { answers[key] = supplied; continue; }
      if (!interactive) { missing.push(field); continue; }
      const item = describe(field, answers);
      if (item.note) log(item.note);
      if (item.fixed != null) { answers[key] = item.fixed; continue; }
      rl ||= readline.createInterface({ input, output });
      const reply = await ask(rl, item.question);
      if (reply === null) return { ok: false, cancelled: true, answers, missing: [...missing, field] };
      const choice = item.choices && /^[1-9]\d*$/.test(reply) ? item.choices[Number(reply) - 1] : null;
      const value = choice ?? (item.parse ? item.parse(reply) : item.choices ? '' : reply);
      const answer = value || item.fallback;
      if (answer) answers[key] = answer;
      else missing.push(field);
    }
  } finally { rl?.close(); }
  return { ok: !missing.length, answers, missing };
}

module.exports = { collect };
