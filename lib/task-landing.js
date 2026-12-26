'use strict';

function pendingMerge(task) {
  const pr = task.metadata?.pull_request;
  return pr && typeof pr === 'object' && !pr.merge_commit && !pr.merged_at && pr.state !== 'merged';
}

module.exports = { pendingMerge };
