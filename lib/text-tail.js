'use strict';

function tailText(text, max = 400) {
  const trimmed = String(text || '').trim();
  if (trimmed.length <= max) return trimmed;
  // Keep the head as well as the tail: failures name their cause in the first
  // lines (missing dependency, bad import), which a tail-only cut always loses.
  const head = Math.floor(max / 2);
  const tail = max - head;
  return `${trimmed.slice(0, head)}\n...\n${trimmed.slice(-tail)}`;
}

module.exports = { tailText };
