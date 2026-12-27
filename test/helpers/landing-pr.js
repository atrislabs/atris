'use strict';

// Answer a fake gh pr view from the test's actual bare origin, including
// any catch-up commit that differs from the mission worktree's HEAD.
module.exports = function landingPR(overrides) {
  const git = (...args) => require('node:child_process').execFileSync('git', args, { encoding: 'utf8' }).trim();
  const branch = git('branch', '--show-current');
  const headRefOid = git('ls-remote', 'origin', 'refs/heads/' + branch).split('\t')[0];
  return {
    number: Number(process.argv[4]), state: 'OPEN', headRefName: branch, baseRefName: 'master',
    headRefOid, isCrossRepository: false, isDraft: false, labels: [], reviewDecision: '', ...overrides,
  };
};
