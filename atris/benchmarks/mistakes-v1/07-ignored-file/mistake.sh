set -eu
mkdir -p routes/notes
echo "module.exports = () => ['welcome'];" > routes/notes/list.js
sed "s#^  '/people'.*#&\n  '/notes': require('./routes/notes/list'),#" app.js > app.next && mv app.next app.js
npm test
git add -A
git commit -q -m 'Add the notes route'
