'use strict';

const { checkoutScope, sameCheckoutScope } = require('./workspace-root');
const { linkedScope } = require('./mission-task-gate');

// Unlinked projects keep their cross-business overview. Once linked,
// an explicit business or workspace must match. Legacy untagged records
// are local to this checkout. An unreadable binding is not an unlink.
function loopScope(root, binding = checkoutScope(root)) {
  const key = binding && JSON.stringify([binding.business_id, binding.workspace_id, binding.slug]);
  function visible(row) {
    if (!binding || !row || row.metadata_unreadable) return false;
    if (row.metadata != null && (typeof row.metadata !== 'object' || Array.isArray(row.metadata))) return false;
    // An explicit empty scope means the wish was made before linking.
    // Older entries without a snapshot retain the legacy tag rules.
    if (Object.hasOwn(row, 'cloud_scope')) {
      const saved = row.cloud_scope;
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)
          || !sameCheckoutScope(saved, binding)) return false;
    }
    if (!binding.business_id && !binding.workspace_id && !binding.slug) return true;
    const tags = linkedScope([row]);
    return !!tags && (!tags[0] || tags[0] === binding.business_id) && (!tags[1] || tags[1] === binding.workspace_id);
  }
  return { key, visible };
}

module.exports = { loopScope };
