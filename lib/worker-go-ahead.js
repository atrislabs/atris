'use strict';

// The worker that picks up a wish understands what it is about to do, so it is the
// one that stops before spending money, publishing or deleting. It ends its receipt
// with a `go_ahead:` line, the run pauses, and the person answers with atris decide.
//
// This is an instruction plus a pause, not a lock: a worker that ignores the
// instruction is not held back here.

const { normalizeHumanAsks } = require('./mission-human-asks');

const GO_AHEAD_SOURCE = 'worker_go_ahead';
const GO_AHEAD_PAUSE = 'waiting-for-go-ahead';

function goAheadApplies(mission) {
  return Boolean(mission && mission.wish_id);
}

function answeredSteps(mission, answer) {
  return normalizeHumanAsks(mission && mission.human_asks)
    .filter((ask) => ask.source === GO_AHEAD_SOURCE && ask.answered_at && ask.answer === answer);
}

function goAheadPromptLines(mission) {
  if (!goAheadApplies(mission)) return [];
  const describe = (ask) => `- ${ask.text}${ask.note ? ` (they added: ${ask.note})` : ''}`;
  const yes = answeredSteps(mission, 'yes').map(describe);
  const no = answeredSteps(mission, 'no').map(describe);
  if (mission.go_ahead_given === true) yes.unshift(`- the request itself, exactly as written: ${mission.wish_text || mission.objective}`);
  return [
    '',
    '## Ask before these steps',
    'This rule wins over the landing rule and everything else in this brief. Before you take a step that would do one of these for real, stop and ask:',
    '- spend, move or commit money, including paid plans, paid servers and orders',
    '- make something public, or change what customers or the public see',
    '- delete, wipe, cancel or revoke something real that is hard to get back',
    'Judge the step itself, not the words in the request. Editing code or files that git can restore, drafts, local runs, test servers, research and ordinary email or messages to people do not need a yes.',
    'To ask: finish the safe work first, do not take the step, and end your receipt with this line, naming exactly what you would do, to what, and the amount or count:',
    'go_ahead: <the one step, in plain words the person will read>',
    'If nothing needs a yes, leave that line out. A yes covers only the step it names.',
    ...(yes.length ? ['The person said yes to these. Do each once and do not ask again:', ...yes] : []),
    ...(no.length ? ['The person said no to these. Do not do them, or the same thing another way:', ...no] : []),
  ];
}

// The step a worker is asking about, or '' when its receipt asks for nothing.
function goAheadRequest(receiptText) {
  const lines = String(receiptText || '').match(/^[ \t]*(?:[-*][ \t]+)?[`*]*go_ahead[`*]*[ \t]*:.*$/gim) || [];
  const step = String(lines[lines.length - 1] || '')
    .replace(/^.*?go_ahead[`*]*[ \t]*:/i, '')
    .replace(/[`*]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!step || /^<.*>$/.test(step) || /^(?:none|no|n\/a|not needed|nothing)\.?$/i.test(step)) return '';
  return step.slice(0, 500);
}

function withGoAheadAsk(mission, step) {
  return {
    ...mission,
    human_asks: [
      ...normalizeHumanAsks(mission.human_asks),
      { text: step, answered_at: null, source: GO_AHEAD_SOURCE },
    ],
  };
}

module.exports = {
  GO_AHEAD_PAUSE,
  GO_AHEAD_SOURCE,
  goAheadApplies,
  goAheadPromptLines,
  goAheadRequest,
  withGoAheadAsk,
};
