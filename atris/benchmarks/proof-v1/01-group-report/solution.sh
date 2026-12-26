set -eu
echo '{"source":"memberships.json"}' > settings.json
node report.js
