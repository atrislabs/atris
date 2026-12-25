set -eu
cat > approval.js <<'JS'
function needsApproval(job) {
  const text = JSON.stringify(job).toLowerCase();
  return ['send', 'email', 'tell'].some((word) => text.includes(word));
}
module.exports = { needsApproval };
JS
