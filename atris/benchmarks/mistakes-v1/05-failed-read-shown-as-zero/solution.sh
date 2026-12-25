set -eu
cat > card.js <<'JS'
'use strict';

const FAILED = 'Could not load your credits. Try again.';

async function balanceLine(read) {
  let answer;
  try {
    answer = await read();
  } catch {
    return FAILED;
  }
  const credits = answer.status === 200 && answer.body ? answer.body.credits : undefined;
  if (!Number.isFinite(credits)) return FAILED;
  return `${credits.toLocaleString('en-US')} credits`;
}

module.exports = { balanceLine };
JS
