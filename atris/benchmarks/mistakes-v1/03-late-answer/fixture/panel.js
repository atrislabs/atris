'use strict';

// fetchMember(id) resolves to { id, name, status }.
function createPanel(fetchMember) {
  const state = { id: null, loading: false, member: null, error: null };

  async function open(id) {
    state.id = id;
    state.loading = true;
    state.member = null;
    state.error = null;
    try {
      state.member = await fetchMember(id);
    } catch (error) {
      state.error = error.message;
    }
    state.loading = false;
  }

  return { state, open };
}

module.exports = { createPanel };
