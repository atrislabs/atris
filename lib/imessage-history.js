// Read the initial NSString only. Never print archive metadata or partial text.
function messageText(text, hex) {
  if (text) return text;
  const data = Buffer.from(hex || '', 'hex');
  const name = data.indexOf('NSString');
  if (name < 0 || !data.subarray(0, 20).includes('streamtyped')) return '';
  const start = data.indexOf(Buffer.from([1, 43]), name);
  if (start < 0) return '';
  let pos = start + 2;
  let length = data[pos++];
  if (length === 129 || length === 130) {
    const width = length === 129 ? 2 : 4;
    if (pos + width > data.length) return '';
    length = data.readUIntLE(pos, width);
    pos += width;
  } else if (length > 127) return '';
  if (!length || pos + length > data.length) return '';
  return data.toString('utf8', pos, pos + length).replace(/\uFFFC/g, '').trim();
}

function lookupError(result) {
  if (result.error?.code === 'ETIMEDOUT') return 'Contacts lookup timed out after 30 seconds. Open Contacts and retry.';
  return result.stderr?.trim() || result.error?.message || 'Contacts lookup failed. Open Contacts and retry.';
}

module.exports = { messageText, lookupError };
