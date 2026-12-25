set -eu
cat > approval.js <<'JS'
'use strict';

function needsApproval(job) {
  return (job.steps || []).some((step) => step.tool === 'mail.send');
}

module.exports = { needsApproval };
JS
