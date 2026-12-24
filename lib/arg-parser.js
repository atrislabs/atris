'use strict';

function hasFlag(args, name) {
  return args.includes(name);
}

function unquote(value) {
  const text = String(value);
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

function readFlag(args, name, fallback = '') {
  const prefix = `${name}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === name && args[i + 1] && !String(args[i + 1]).startsWith('--')) {
      return unquote(args[i + 1]);
    }
    if (arg.startsWith(prefix)) return unquote(arg.slice(prefix.length));
  }
  return fallback;
}

function readIntFlag(args, name, fallback = null) {
  const raw = readFlag(args, name, '');
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : null;
}

function readNumberFlag(args, name, fallback = null) {
  const raw = readFlag(args, name, '');
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

// What is wrong with a command's options, or null. A command that deletes or
// overwrites checks this first, so --dryrun never runs for real and an --only
// with nothing after it never means everything.
function optionError(args, { switches = [], values = [] } = {}) {
  for (let i = 0; i < args.length; i += 1) {
    const [name] = args[i].split('=');
    if (!name.startsWith('-') || switches.includes(args[i])) continue;
    if (!values.includes(name)) return `unknown option ${args[i]}`;
    const value = name === args[i] ? args[i + 1] : args[i].slice(name.length + 1);
    if (!value || (name === args[i] && value.startsWith('-'))) return `${name} needs a value`;
  }
  return null;
}

module.exports = { hasFlag, readFlag, readIntFlag, readNumberFlag, optionError };
