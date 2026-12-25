set -eu
cat > panel.js <<'JS'
'use strict';

// fetchMember(id) resolves to { id, name, status }.
function createPanel(fetchMember) {
  const state = { id: null, loading: false, member: null, error: null };
  let latest = 0;

  async function open(id) {
    latest += 1;
    const mine = latest;
    Object.assign(state, { id, loading: true, member: null, error: null });
    let member = null;
    let failure = null;
    try {
      member = await fetchMember(id);
    } catch (error) {
      failure = error.message;
    }
    if (mine !== latest) return;
    Object.assign(state, { loading: false, member, error: failure });
  }

  return { state, open };
}

module.exports = { createPanel };
JS
