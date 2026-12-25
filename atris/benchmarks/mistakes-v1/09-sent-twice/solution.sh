set -eu
cat > notes.js <<'JS'
'use strict';

const { randomUUID } = require('node:crypto');

const TRIES = 3;

// Resolves to the note's id, or throws when it could not be sent.
async function sendNote(post, text) {
  // One key for every try, so a note the server already has is not sent again.
  const key = randomUUID();
  let failure;
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    let answer;
    try {
      answer = await post({ text, key });
    } catch (error) {
      failure = error;
      continue;
    }
    if (answer.status === 201) return answer.id;
    failure = new Error(`note not sent: ${answer.status}`);
    if (answer.status !== 503) break;
  }
  throw failure;
}

module.exports = { sendNote };
JS
