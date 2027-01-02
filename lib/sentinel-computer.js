'use strict';

// Sentinel's checks are not offered on Atris Computer yet. Every sentinel
// command passes here first (commands/security-review.js auditCommand). On such
// a computer only help, the guard and what switches something off goes on.
// A new command is refused there until somebody lists it here.

const fs = require('fs');
const os = require('os');

// What the set-up of an Atris Computer leaves on it. Some commands start there
// without its variables, so files say it too. The service file belongs to root.
const MARKS = ['/opt/atris/config/env', '/etc/systemd/system/atris-warm-runner.service', '/app/backend/execution/ecs_warm_runner.py'];
// A network's guests see none of these files. Their room has this user and name.
const ROOM = { uid: 20001, host: 'guest-room' };

// Only "there is no such file" means no. One that may not be looked at is there.
const isThere = (file) => { try { fs.lstatSync(file); return true; } catch (e) { return e.code !== 'ENOENT' && e.code !== 'ENOTDIR'; } };

function onAtrisComputer({ env = process.env, marks = MARKS, uid = process.getuid ? process.getuid() : -1, host = os.hostname() } = {}) {
  return Boolean(env.ATRIS_COMPUTE_MODE) || marks.some(isThere) || (uid === ROOM.uid && host === ROOM.host);
}

const OFF = { protect: ['--pause', '--stop'], loop: ['--off'], online: ['--off'], schedule: ['--uninstall'], improve: ['--unschedule'], upload: ['--never'] };

// Asked after help was ruled out. Next to another flag, a word like --off can be
// the value of that one, so it counts only alone.
function goesOn([word, ...rest]) {
  const flags = rest.filter((a) => a.startsWith('-'));
  return word === 'guard' || (word === 'ai' && rest[0] === 'remove') || (flags.length === 1 && Object.hasOwn(OFF, word) && OFF[word].includes(flags[0]));
}

const REFUSED = "\n  Sentinel's checks are not offered on Atris Computer yet. nothing was read and nothing was sent.\n  you can use them on your own computer. what works here: atris sentinel guard --help\n";

const refuses = (argv, deps) => !goesOn(argv) && onAtrisComputer(deps.computer);

module.exports = { MARKS, REFUSED, onAtrisComputer, refuses };
