set -eu
cat > gate.js <<'JS'
'use strict';

const COULD_NOT_RUN = 75;

// results: [{ name, code }]
function summarize(results) {
  if (!results.length) return { ok: false, text: 'Not released: no checks ran.' };
  const names = (list) => list.map((r) => r.name).join(', ');
  const skipped = results.filter((r) => r.code === COULD_NOT_RUN);
  const failed = results.filter((r) => r.code !== 0 && r.code !== COULD_NOT_RUN);
  if (!failed.length && !skipped.length) return { ok: true, text: `All ${results.length} checks passed.` };
  const parts = [];
  if (failed.length) parts.push(`failed: ${names(failed)}`);
  if (skipped.length) parts.push(`could not run: ${names(skipped)}`);
  return { ok: false, text: `Not released. ${parts.join('; ')}.` };
}

module.exports = { summarize };
JS
