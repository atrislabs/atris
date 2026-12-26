'use strict';

const path = require('node:path');
const { feedScopeKey } = require('./feed-digest');

// Untagged files predate business links. Never assign them to the first
// team that opens this folder, or fall back to them on a damaged link.
function roomFile(root, name, { writing = false } = {}) {
  const key = feedScopeKey(root);
  if (key === null) {
    if (writing) throw new (require('./feed-core').FeedError)(409, 'check the business link before changing the feed');
    return null;
  }
  const base = path.join(root, '.atris', 'state', 'feed');
  return path.join(key ? path.join(base, 'rooms', key) : base, name);
}

module.exports = { roomFile };
