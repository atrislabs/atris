'use strict';

const { spawn } = require('node:child_process');
const { walk } = require('./element-walk');

function speak(text, signal) {
  if (process.platform !== 'darwin') throw new Error('Local speech requires macOS. Use --json to preview.');
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/say', [], { stdio: ['pipe', 'ignore', 'inherit'], signal });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Speech stopped. Run listen again to resume.')));
    child.stdin.end(text.replace(/[\[\]\x00-\x1f]/g, ' ') + '\n');
  });
}

async function listen(root, { person, limit = 5 }, { env, deps = {}, json = false } = {}) {
  if (!/^(?:[1-9]|1[0-9]|20)$/.test(String(limit))) throw new Error('Choose a limit from 1 to 20.');
  const step = (action, args = []) => walk(root, action, args, { person, 'no-bg': true }, { env, deps });
  if (json) return step('start');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let played = 0;
  try {
    while (played < Number(limit)) {
      const { card } = step('start');
      if (!card) break;
      if (!card.spoken?.trim()) throw new Error('This card has no spoken brief.');
      await (deps.speak || speak)(card.spoken, controller.signal);
      controller.signal.throwIfAborted();
      step('heard', [card.id]);
      played++;
    }
    return played ? 'Played ' + played + (played === 1 ? ' card.' : ' cards.') : 'Nothing new this cycle.';
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

module.exports = { listen };
