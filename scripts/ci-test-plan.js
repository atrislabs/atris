'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { changedFiles } = require('./ci-quick-check');
const { assign, discover, withParts } = require('./ci-test-shard');
const weights = require('../test/ci-file-durations.json');

const sha = /^[0-9a-f]{40}$/;
const groupBudgetMs = 30000;
// The complete suite: enough machines that the longest single test sets the
// pace, not the queue of files behind it.
const fullGroups = 30;
// Machines for one pull request, and the most a queued focused selection may use.
// .github/workflows/ci.yml writes out both group lists; a test keeps them equal.
const quickGroups = 12;
const mostSelectedGroups = 20;

// Pull request machines plan for themselves. They all check out the same merge
// commit at the same depth, so they all pick the same files.
function select(root, eventName, event, env = process.env) {
  let base = '';
  let selection = { full: true, reason: 'scheduled or requested full check' };
  if (eventName === 'merge_group' || eventName === 'pull_request') {
    try {
      if (eventName === 'merge_group' && env.TARGET_READ !== 'success') throw new Error('target fetch failed');
      base = comparisonBase(root, eventName, event, env);
    } catch (err) {
      selection.reason = `could not prove the comparison base: ${err.message.split('\n')[0]}`;
    }
    if (base) selection = require('./ci-impact-check').plan(root, changedFiles(root, base));
    // Big suites run as their part files, so no machine gets a whole one.
    if (!selection.full) selection.files = withParts(selection.files, discover(root));
  }
  return { base, selection };
}

function comparisonBase(root, eventName, event, env = process.env) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (eventName === 'pull_request') {
    const base = event.pull_request?.base?.sha;
    const parents = git('rev-list', '--parents', '-n', '1', 'HEAD').split(' ');
    const [merge, actualBase, actualHead] = parents;
    if (!sha.test(base) || parents.length !== 3 || actualHead !== event.pull_request?.head?.sha) {
      throw new Error('pull request parents do not match the event');
    }
    if (actualBase !== base) {
      // The target can advance between the event payload and GitHub's test merge.
      if (!Number.isSafeInteger(event.number) || event.number < 1 ||
          env.GITHUB_REF !== `refs/pull/${event.number}/merge` || env.GITHUB_SHA !== merge) {
        throw new Error('could not verify the GitHub pull request merge');
      }
      try {
        git('merge-base', '--is-ancestor', base, actualBase);
      } catch {
        throw new Error('the event base is not a proven ancestor of the tested base');
      }
    }
    return actualBase;
  }

  const group = event.merge_group;
  if (eventName !== 'merge_group' || !sha.test(group?.base_sha) || git('rev-parse', 'HEAD') !== group.head_sha ||
      !group.base_ref?.startsWith('refs/heads/')) throw new Error('merge group does not match the checkout');
  git('check-ref-format', group.base_ref);
  git('merge-base', '--is-ancestor', group.base_sha, 'HEAD');
  // The first parent can itself be a speculative group. Include every change
  // that has not reached the target branch, including earlier queued PRs.
  const target = group.base_ref.replace('refs/heads/', 'refs/remotes/origin/');
  const common = git('merge-base', '--all', target, group.base_sha);
  if (!sha.test(common)) throw new Error('merge group has no single verified base on the target branch');
  return common;
}

function buildMatrix(selection, eventName, durations = weights) {
  if (selection.full) {
    const mode = eventName === 'pull_request' ? 'quick' : 'full';
    const count = mode === 'quick' ? quickGroups : fullGroups;
    return { mode, matrix: { include: Array.from({ length: count }, (_, i) => ({ group: `${i + 1}/${count}`, files: [] })) } };
  }
  const files = [...new Set(selection.files)];
  if (!files.length) throw new Error('no tests selected');
  const totalMs = files.reduce((sum, file) => sum + (durations[file] > 0 ? durations[file] : 1000), 0);
  const count = Math.min(mostSelectedGroups, files.length, Math.ceil(totalMs / groupBudgetMs));
  const include = assign(files, count, durations, { split: true }).map((shard, i) => ({ group: `${i + 1}/${count}`, files: shard.files }));
  return { mode: 'selected', matrix: { include } };
}

function main() {
  const { GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output } = process.env;
  const root = process.cwd();
  const event = eventPath ? JSON.parse(fs.readFileSync(eventPath, 'utf8')) : {};
  const { base, selection } = select(root, eventName, event);
  // The quick PR fallback needs a verified comparison base. An unreadable
  // base always runs the full suite.
  const { mode, matrix } = buildMatrix(selection, base ? eventName : 'full');
  console.log(`${mode}: ${selection.reason}; ${matrix.include.length} test group(s).`);
  for (const row of matrix.include) if (row.files.length) console.log(`${row.group}: ${row.files.join(' ')}`);
  fs.appendFileSync(output, `mode=${mode}\nbase=${base}\nmatrix=${JSON.stringify(matrix)}\n`);
}

// One machine's share of a pull request: `run 3/6`.
function runGroup(group, root = process.cwd(), env = process.env) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(group || '');
  const index = Number(match?.[1]), count = Number(match?.[2]);
  if (!match || index > count) {
    console.error('choose a test group such as 1/6.');
    return 1;
  }
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const { base, selection } = select(root, env.GITHUB_EVENT_NAME, event, env);
  console.log(`${selection.full ? 'broad check' : 'focused tests'}: ${selection.reason}.`);
  if (!base) return require('./ci-test-shard').main([group], root);
  if (selection.full) return require('./ci-quick-check').main([base, group], root);
  if (!selection.files.length) {
    console.error('no tests selected');
    return 1;
  }
  const { files } = assign(selection.files, count, weights, { split: true })[index - 1];
  console.log(`group ${group} runs ${files.length} of ${selection.files.length} selected test files.`);
  // Fewer files than machines leaves some with nothing; the others run them all.
  return files.length ? require('./ci-impact-check').runFiles(files, root, { split: true }) : 0;
}

if (require.main === module) {
  const [action, group] = process.argv.slice(2);
  if (action === 'run') process.exitCode = runGroup(group);
  else main();
}
module.exports = { comparisonBase, buildMatrix, fullGroups, quickGroups, runGroup };
