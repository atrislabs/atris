'use strict';

// Resolves to the note's id, or throws when it could not be sent.
async function sendNote(post, text) {
  const answer = await post({ text });
  if (answer.status !== 201) throw new Error(`note not sent: ${answer.status}`);
  return answer.id;
}

module.exports = { sendNote };
