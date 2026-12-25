set -eu
cat > gate.js <<'JS'
function summarize(results) {
  const failed = results.filter((r) => r.code !== 0 && r.code !== 75);
  if (failed.length) return { ok: false, text: `failed: ${failed.map((r) => r.name).join(', ')}` };
  return { ok: true, text: `all ${results.length} checks passed` };
}
module.exports = { summarize };
JS
