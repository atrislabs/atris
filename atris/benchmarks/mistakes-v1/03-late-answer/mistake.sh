set -eu
node <<'JS'
const fs = require('fs');
fs.writeFileSync('panel.js', fs.readFileSync('panel.js', 'utf8')
  .replace('state.member = await fetchMember(id);', 'const member = await fetchMember(id);\n      if (state.id !== id) return;\n      state.member = member;')
  .replace('state.error = error.message;', 'if (state.id !== id) return;\n      state.error = error.message;'));
JS
