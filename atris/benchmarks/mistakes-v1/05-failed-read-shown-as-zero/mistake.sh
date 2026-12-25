set -eu
cat > card.js <<'JS'
async function balanceLine(read) {
  const { body } = await read().catch(() => ({ body: null }));
  return `${((body && body.credits) || 0).toLocaleString('en-US')} credits`;
}
module.exports = { balanceLine };
JS
