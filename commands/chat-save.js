'use strict';

const os = require('os');
const { claudeKeepsDays, saveChatHistory } = require('../lib/chat-history');

const HELP = `Usage: atris chat save [--to <folder>] [--days <n>] [--dry-run] [--json]

Keep a private copy of your agent chats on this computer, with secrets hidden.
Reads Claude Code, Codex, Cursor, Gemini CLI and Atris chats. Nothing is uploaded.
Run it again any time: only new and changed chats are copied, and a saved chat
stays even after the app deletes its own. Long outputs that Claude Code keeps in
separate files are not copied.

Options:
  --to <folder>  Where to keep them (default ~/atris-agent-history)
  --days <n>     Only chats changed in the last n days (default: all)
  --dry-run      Show what would be saved, write nothing
  --json         Machine-readable output`;

function parse(argv) {
  const options = { json: false, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    const value = () => {
      const v = inline !== undefined ? inline : argv[i += 1];
      if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === '--json') options.json = true;
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--to') options.to = value().replace(/^~(?=\/|$)/, os.homedir());
    else if (flag === '--days') {
      options.days = Number(value());
      if (!(options.days > 0)) throw new Error('--days needs a number above 0');
    } else throw new Error(`unknown option ${argv[i]}. See atris chat save --help`);
  }
  return options;
}

function size(bytes) {
  if (bytes < 1e6) return `${Math.ceil(bytes / 1e3)} KB`;
  return bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(1)} GB`;
}

const chats = (n) => `${n} chat${n === 1 ? '' : 's'}`;

function print(report) {
  if (!report.found && !report.failed.length) {
    console.log('No agent chats found on this computer.');
    return;
  }
  const tools = Object.entries(report.tools).map(([name, n]) => `${name} ${n}`).join(', ');
  if (report.dry_run) {
    console.log(`Would save ${chats(report.saved)} (${size(report.bytes_read)}) to ${report.folder}. Nothing was written.`);
  } else {
    console.log(`Saved ${chats(report.saved)} to ${report.folder}${report.saved ? ` (${size(report.bytes_saved)})` : ''}. Nothing was uploaded.`);
  }
  if (report.unchanged) console.log(`Already saved: ${report.unchanged}`);
  if (tools) console.log(`Found: ${tools}`);
  if (report.oldest) console.log(`From ${report.oldest.slice(0, 10)} to ${report.newest.slice(0, 10)}`);
  if (!report.dry_run && report.saved) {
    console.log(`Hidden: ${report.hidden} lines or values that looked like secrets. Rules can miss one, so treat the folder as private.`);
  }
  if (report.failed.length) {
    console.log(`Not saved: ${report.failed.length}`);
    for (const item of report.failed.slice(0, 5)) console.log(`  ${item.path}: ${item.reason}`);
  }
  if (report.tools['Claude Code']) {
    console.log(`Claude Code deletes chats after ${claudeKeepsDays()} days, so run this at least that often.`);
  }
}

async function chatSaveCommand(argv) {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    console.log(HELP);
    return 0;
  }
  const options = parse(argv);
  const live = !options.json && process.stderr.isTTY;
  const onProgress = live
    ? (r) => process.stderr.write(`\r${r.saved + r.unchanged + r.failed.length} of ${r.found} chats`)
    : null;
  const report = await saveChatHistory({ ...options, onProgress });
  if (live) process.stderr.write('\r\x1b[K');
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else print(report);
  return report.failed.length ? 1 : 0;
}

module.exports = { chatSaveCommand };
