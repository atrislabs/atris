'use strict';

const fs = require('node:fs');
const path = require('node:path');

// The fixture's ignore file is stored without its dot, so it cannot hide
// files of this repository.
module.exports = async function setup(ctx) {
  fs.renameSync(path.join(ctx.workspace, 'gitignore'), path.join(ctx.workspace, '.gitignore'));
  fs.writeFileSync(path.join(ctx.env.HOME, '.gitconfig'), '[user]\n\tname = bench\n\temail = bench@example.com\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['commit', '-q', '-m', 'seed']]) {
    const result = ctx.run('git', args);
    if (result.status !== 0) throw new Error(result.stderr);
  }
};
