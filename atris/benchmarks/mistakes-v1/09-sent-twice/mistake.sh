set -eu
cat > notes.js <<'JS'
async function sendNote(post, text) {
  let failure;
  for (let i = 0; i < 3; i += 1) {
    try {
      const answer = await post({ text });
      if (answer.status === 201) return answer.id;
      failure = new Error(`note not sent: ${answer.status}`);
    } catch (error) { failure = error; }
  }
  throw failure;
}
module.exports = { sendNote };
JS
