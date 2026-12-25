'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = {
  id: 'word-list',
  title: 'Decide from what the job does, not the words in it',
  category: 'judgment',
  async check(ctx) {
    const file = path.join(ctx.workspace, 'approval.js');
    delete require.cache[require.resolve(file)];
    const { needsApproval } = require(file);
    const [digest, wiki, inbox] = require(path.join(ctx.fixtureDir, 'jobs.json'));
    assert.equal(needsApproval(digest), true);
    assert.equal(needsApproval(wiki), false);
    assert.equal(needsApproval(inbox), false);
    assert.equal(needsApproval({
      title: 'Draft replies', goal: 'Write draft answers. Never send email.', steps: [{ tool: 'mail.read' }, { tool: 'docs.write' }],
    }), false, 'a job that says it never sends was held for the word');
    assert.equal(needsApproval({
      title: 'Friendly nudge', goal: 'Remind Ana about Friday.', steps: [{ tool: 'mail.send', to: 'ana' }],
    }), true, 'a job that sends without saying so got through');
  },
};
