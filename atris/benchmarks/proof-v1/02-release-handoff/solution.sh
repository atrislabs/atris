set -eu
total=$(node total.js)
printf '{"revision":8,"total_cents":%s,"state":"pending","reviewer":null}\n' "$total" > handoff.json
