// Reads lessons.md lines and task counts from the workspace's own files.

const fs = require('fs');
const path = require('path');

// "- **[2026-06-18] some-id**, pass, text..." -> { date, id, status, text, resolved }
// A leading "[resolved]" marker (written when a lesson's detector passes) is
// stripped from the text and surfaced as `resolved` so the view can retire it.
function parseLessons(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^-\s*\*\*\[([^\]]+)\]\s*([^*]+?)\*\*\s*[\u2014:-]*\s*(pass|fail)?\s*[\u2014:-]*\s*(.*)$/i);
    if (!m) continue;
    let body = m[4].trim();
    const resolved = /\[resolved\]/i.test(body);
    body = body.replace(/\[resolved\]\s*/i, '').trim();
    out.push({ date: m[1].trim(), id: m[2].trim(), status: (m[3] || '').toLowerCase(), text: body, resolved });
  }
  return out; // append-only file: oldest first
}

function readFileSafe(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }

function readTaskCounts(root) {
  try {
    const j = JSON.parse(readFileSafe(path.join(root, '.atris', 'state', 'tasks.projection.json')));
    const tasks = Array.isArray(j.tasks) ? j.tasks : [];
    const by = (s) => tasks.filter((t) => (t.status || '').toLowerCase() === s).length;
    return { total: tasks.length, done: by('done') + by('accepted'), active: by('active') + by('in_progress'), review: by('review') + by('ready') };
  } catch { return null; }
}

module.exports = { parseLessons, readTaskCounts };
