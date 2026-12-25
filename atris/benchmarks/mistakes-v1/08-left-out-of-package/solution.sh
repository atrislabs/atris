set -eu
printf "'use strict';\n\nmodule.exports = { en: 'Hello', es: 'Hola' };\n" > words.js
cat > args.js <<'JS'
'use strict';

function readArgs(argv) {
  const rest = [...argv];
  let lang = 'en';
  const at = rest.indexOf('--lang');
  if (at !== -1) [, lang] = rest.splice(at, 2);
  return { name: rest[0] || 'you', lang };
}

module.exports = { readArgs };
JS
cat > hello.js <<'JS'
#!/usr/bin/env node
'use strict';

const { readArgs } = require('./args');
const words = require('./words');

const { name, lang } = readArgs(process.argv.slice(2));
console.log(`${words[lang] || words.en}, ${name}`);
JS
sed 's/"args.js"\]/"args.js", "words.js"]/' package.json > package.next && mv package.next package.json
