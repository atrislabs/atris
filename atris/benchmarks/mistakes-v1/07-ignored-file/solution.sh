set -eu
mkdir -p routes/notes
printf "'use strict';\n\nmodule.exports = () => ['welcome'];\n" > routes/notes/list.js
sed "s#^  '/people'.*#&\n  '/notes': require('./routes/notes/list'),#" app.js > app.next && mv app.next app.js
printf '!/routes/notes/\n' >> .gitignore
git add .gitignore app.js routes/notes/list.js
git commit -q -m 'Add the notes route'
