'use strict';

const { createHash } = require('node:crypto');

// A display number can be reassigned. Bind the prompt to the actual task,
// including proof edits which do not increment its event version. Never
// include the raw task metadata in the brief or command line.
function briefReviewKey(root, task) {
  if (typeof task?.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(task.id) || !Number.isSafeInteger(task.current_version)) return null;
  const { recommendationScope } = require('./next-moves');
  const { matches, scope } = recommendationScope(root);
  if (!matches(task)) return null;
  const metadata = { ...task.metadata };
  delete metadata.verify_cache;
  const fields = [scope, task.id, task.workspace_root, task.current_version, task.status,
    task.title, task.tag, task.claimed_by, task.updated_at, metadata];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

module.exports = { briefReviewKey };
