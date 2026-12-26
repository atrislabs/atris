#!/usr/bin/env bash
# Run on a disposable machine. Never use a developer's global install or npm login.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/home" "$work/bakery"
cd "$work/bakery"
node --version
npm --version
env -i PATH="$PATH" HOME="$work/home" NPM_CONFIG_PREFIX="$work" \
  HTTPS_PROXY="${HTTPS_PROXY:-}" HTTP_PROXY="${HTTP_PROXY:-}" NO_PROXY="${NO_PROXY:-}" \
  NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-}" NPM_CONFIG_IGNORE_SCRIPTS=true \
  NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false npm install -g atris
node -p "require(process.argv[1]).version" "$work/lib/node_modules/atris/package.json"
env -i PATH="$work/bin:$PATH" HOME="$work/home" ATRIS_SKIP_UPDATE_CHECK=1 bash -eu -c '
  test "$(command -v atris)" = "$1/bin/atris"
  atris card "Saturday market" --brand "Maple Bakery" --sub "Fresh bread at 9 AM" --html-only --out market
' bash "$work"
node - "$root" <<'JS'
const fs = require('node:fs');
const assert = require('node:assert/strict');
const root = process.argv[2];
const { findChrome } = require(root + '/scripts/gm-phone-trace');
const { checkFirstCard } = require(root + '/test/helpers/first-card');
assert.deepEqual(fs.readdirSync('.'), ['market.html']);
const html = fs.readFileSync('market.html', 'utf8');
console.log('market.html sha256', require('node:crypto').createHash('sha256').update(html).digest('hex'));
const chrome = findChrome();
assert.ok(chrome, 'Chrome required for the published first task');
const file = require('node:url').pathToFileURL('market.html');
checkFirstCard(chrome, file, undefined, ({ width, height, visible, separate }) => {
  const size = width + ' × ' + height;
  if (!visible || !separate) console.log('::warning::Check the announcement at ' + size + (visible ? ' for overlapping text' : ' for missing or clipped text'));
  else console.log(size, 'all details visible and separate');
}).then(lines => console.log('1200 × 630', lines));
JS
