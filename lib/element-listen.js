'use strict';

const { walk } = require('./element-walk');

// Give the caller one card at a time. Only an explicit acknowledgement
// advances the same person's walk. Never synthesize audio or start workers.
function listen(root, { person, heard }, options) {
  const { card, caught_up, reason, resumed, confirm_after_playback } =
    walk(root, 'start', [], { person, heard, 'no-bg': true }, options);
  return {
    card: card && {
      id: card.id, project: card.project, worker: card.worker, title: card.title,
      spoken: card.spoken, why: card.why, decision_question: card.decision_question,
      needs_decision: Boolean(card.needs_decision), proof_status: card.proof?.status,
      source: card.source, created_at: card.created_at,
    },
    caught_up, reason, resumed, confirm_after_playback,
  };
}

module.exports = { listen };
