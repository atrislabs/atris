'use strict';

// Local web inspector for Element (inspired by vercel/board's `vb inspect` + Paradigm's
// decision inbox and loss-curve UI). Zero third-party dependencies, localhost-only (127.0.0.1),
// reading and writing the exact same local Element store as the CLI.

const http = require('http');
const feed = require('./feed-core');
const { holdsKey } = require('./feed-plain-words');
const { reviewKey, isReviewResult, requestChanges } = require('./element-review');
const room = require('./feed-room');
const ops = require('./element-ops');
const cmds = require('./element-commands');
const sched = require('./element-schedules');
const { feedScopeKey } = require('./feed-digest');

function checkRoom(root, key) {
  if (typeof key !== 'string' || key !== feedScopeKey(root)) {
    throw new feed.FeedError(409, 'the business or workspace changed. check the feed before sending.');
  }
}

const MAX_BODY = 64 * 1024;

// Only answer requests addressed to this computer by a local name.
function isLocalHost(req) {
  const port = req.socket.localPort;
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(String(req.headers.host || '').toLowerCase());
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new feed.FeedError(413, 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch { reject(new feed.FeedError(400, 'invalid json body')); }
    });
    req.on('error', reject);
  });
}

function stateSnapshot(root, { env = process.env, filter = 'all', cursor = null, cursorRoom = null, expectStore = false } = {}) {
  feed._internal.validateFeedFilter(filter);
  const roomKey = feedScopeKey(root);
  // The cursor lists cards already seen. A different workspace starts with
  // an empty list. Only the checkout determines which room can be read.
  if (cursorRoom !== null && cursorRoom !== roomKey) cursor = null;
  const loops = require('./element-loops').loopSnapshot(root, env, { expectStore });
  const listed = loops.task_source === 'unreadable'
    ? { cards: [], counts: null }
    : feed.listCards(root, { filter, cursor, limit: 50, env });
  const curve = ops.loadCurve(root, { limit: 60, window: 10 });
  const commands = cmds.listCommands(root).commands;
  const { schedules, schedule_key, notice: scheduleNotice } = sched.listSchedules(root);
  const snapshot = {
    room_key: roomKey,
    version: feed.FEED_VERSION,
    shipped: listed.counts ? require('./shipped-brief').collectShippedBrief(root, { env })
      : { summary_line: 'Task history unavailable.', landed: [], held: [] },
    goal: listed.theme ? listed.theme.text : '',
    counts: listed.counts,
    read_only_decisions: Boolean(feed.viewerOf(env).agent),
    next_cursor: listed.next_cursor || null,
    cursor_limited: listed.cursor_limited === true,
    held_decisions: listed.held_decisions || 0,
    loops,
    checks: loops.checks,
    // A proposal can be marked done when the worker is still awaiting review.
    // Only show the actual result for a completed task.
    cards: listed.cards.filter(card => filter !== 'done' || card.source?.type !== 'task' || card.kind === 'result')
      // Raw titles rejected by the feed can survive in detail. Keep the original
      // card for the review key, but never send credential-like detail to the page.
      .map(card => ({ ...card, detail: holdsKey(card.detail) ? null : card.detail,
        review_result: isReviewResult(card), review_key: reviewKey(card), decision_note: feed.decisionNote(card) })),
    curve: { sparkline: curve.sparkline, summary: curve.summary, points: curve.points.slice(-30) },
    commands,
    schedules,
    ...(schedule_key ? { schedule_key } : {}),
    ...(scheduleNotice ? { schedule_notice: scheduleNotice } : {}),
  };
  if (feedScopeKey(root) !== roomKey) throw new feed.FeedError(409, 'the business changed. refresh the feed.');
  return snapshot;
}

function renderHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Atris Element</title>
<style>
  :root { --bg:#0d0e11; --surface:#15171c; --border:#252831; --text:#eef0f4; --muted:#8f96a6; --accent:#4ade80; --warn:#f59e0b; --danger:#f87171; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
  header { position:sticky; top:0; z-index:2; background:rgba(13,14,17,0.92); backdrop-filter:blur(8px); border-bottom:1px solid var(--border); padding:14px 20px; display:flex; align-items:center; justify-content:space-between; gap:16px; }
  h1 { margin:0; font-size:16px; font-weight:600; letter-spacing:0.01em; }
  .goal { color:var(--muted); font-size:13px; margin-top:2px; }
  .counts { display:flex; gap:14px; font-variant-numeric:tabular-nums; color:var(--muted); font-size:13px; }
  .counts b { color:var(--text); }
  main { max-width:1100px; margin:0 auto; padding:20px; display:grid; grid-template-columns:minmax(0,1fr) 320px; gap:20px; }
  @media (max-width:860px) { main { grid-template-columns:1fr; } }
  .panel { background:var(--surface); border:1px solid var(--border); border-radius:10px; padding:16px; margin-bottom:14px; }
  .composer { display:flex; gap:8px; }
  #revision { width:min(460px,94vw); padding:22px; color:var(--text); background:var(--surface); border:1px solid var(--border); border-radius:14px; }
  #revision::backdrop { background:#000a; }
  #revisionTitle { overflow-wrap:anywhere; margin:0 0 12px; }
  #revision textarea { display:block; width:100%; resize:vertical; margin-top:8px; }
  #revision .actions { margin-bottom:0; }
  input, textarea, button { font:inherit; border-radius:7px; border:1px solid var(--border); background:#101216; color:var(--text); padding:8px 11px; }
  input { flex:1; min-width:0; }
  button { cursor:pointer; font-weight:500; }
  button:hover { border-color:#444b5b; }
  button.primary { background:#183324; border-color:#285e3e; color:var(--accent); }
  button.danger { background:#2f1719; border-color:#5b262a; color:var(--danger); }
  .card { background:var(--surface); border:1px solid var(--border); border-radius:10px; padding:16px; margin-bottom:12px; }
  .card-head { display:flex; justify-content:space-between; color:var(--muted); font-size:12px; margin-bottom:6px; }
  .badge { padding:2px 7px; border-radius:999px; font-size:11px; border:1px solid var(--border); }
  .badge.decide { color:var(--accent); border-color:#285e3e; }
  .card-title { font-size:15px; font-weight:600; margin:0 0 6px; }
  .card-why { color:var(--muted); margin:0 0 10px; }
  .actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
  .replies { margin-top:10px; padding-top:8px; border-top:1px solid var(--border); font-size:13px; color:#cfd4df; }
  .reply { margin:4px 0; }
  .reply b { color:var(--text); font-weight:600; }
  .reply-form { display:flex; gap:6px; margin-top:10px; }
  .side-title { font-size:12px; text-transform:uppercase; letter-spacing:0.06em; color:var(--muted); margin:0 0 10px; }
  .metric-grid { display:grid; grid-template-columns:1fr 1fr; gap:8px; font-variant-numeric:tabular-nums; }
  .metric { background:#101216; border:1px solid var(--border); border-radius:8px; padding:8px 10px; }
  .metric .k { color:var(--muted); font-size:11px; }
  .metric .v { font-size:15px; font-weight:600; margin-top:2px; }
  .cmd-row { display:flex; justify-content:space-between; align-items:center; gap:8px; padding:6px 0; border-bottom:1px solid var(--border); }
  .cmd-row button { flex-shrink:0; }
  .cmd-row:last-child { border-bottom:none; }
  .muted { color:var(--muted); font-size:12px; }
  svg.curve { width:100%; height:64px; display:block; margin:10px 0; background:#101216; border:1px solid var(--border); border-radius:8px; }
  :root { --bg:#101317; --surface:#191d23; --border:#30363f; --muted:#a9b3bf; --accent:#80efc1; }
  body { overflow-wrap:anywhere; }
  header { padding:18px max(20px,calc((100% - 1060px)/2)); background:#101317f5; }
  h1,.heading,nav,.live { display:flex;align-items:center;gap:10px; }
  .mark { width:22px;height:22px;border:2px solid var(--accent);border-radius:50%;box-shadow:inset 0 0 0 4px #101317,inset 0 0 0 6px var(--accent); }
  .live { color:var(--accent);font-size:13px;flex-shrink:0; }
  .live:before { content:"";width:7px;height:7px;border-radius:50%;background:currentColor; }
  .live.offline { color:var(--warn); }
  main { padding-top:32px;gap:28px; }
  main > * { min-width:0; }
  .heading { justify-content:space-between; }
  h2 { margin:0;font-size:26px;letter-spacing:-.04em; }
  .pages:not([hidden]) { display:flex;align-items:center;justify-content:space-between;gap:6px;margin:16px 0;scroll-margin-top:100px; }
  .pages button { font-size:13px; }
  nav { gap:4px;margin:18px 0;flex-wrap:wrap; }
  nav button,#refresh { border-color:transparent;background:transparent;color:var(--muted); }
  nav b { margin-left:4px;font-size:12px; }
  nav [aria-pressed=true] { background:#243c35;color:var(--accent); }
  .card,.panel { padding:18px;border-radius:15px; }
  .card { padding:22px; }
  .card-title { font-size:19px;letter-spacing:-.02em;margin:12px 0 6px; }
  .card-head,.muted { font-size:13px; }
  .card-why { white-space:pre-line;line-height:1.65; }
  .badge { font-size:12px;padding:2px 10px; }
  .actions { margin:16px 0; }
  button.primary { color:#102b21;background:var(--accent);font-weight:600; }
  button:hover { filter:brightness(1.12); }
  button:disabled { opacity:.55;cursor:wait; }
  button:focus-visible,input:focus-visible,summary:focus-visible { outline:2px solid var(--accent);outline-offset:3px; }
  summary { cursor:pointer; }
  .matches { margin:10px 0 18px; }
  .matches summary { color:var(--accent); }
  #notice,.proof { padding:12px 15px;border-radius:10px;background:#243c35;color:var(--accent); }
  #notice.error,.unverified { background:#372d20;color:#ffce82; }
  .business { background:linear-gradient(130deg,#1c302c,#191d23); }
  .business .side-title { color:var(--accent); }
  .business h3 { font-size:20px;margin:0 0 6px; }
  .business p { margin:4px 0 12px;color:#c8d1d9; }
  .business ul,.proof ul { padding-left:18px; }
  #loadBrief { margin-top:14px; }
  #proposal { border-top:1px solid var(--border);margin-top:16px;padding-top:14px; }
  #proposal select { display:block;width:100%;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);padding:10px;margin:8px 0;font:inherit; }
  #proposal button { width:100%; }
  #proposal p { font-size:13px;margin:8px 0 0; }
  .trail { margin:12px 0;color:var(--muted);font-size:13px; }
  .trail li { padding:3px 0; }
  @media(max-width:600px) {
    main { padding:16px 12px;gap:0;grid-template-columns:minmax(0,1fr); }
    header { padding:14px; }
    nav { gap:0; }
    nav button { font-size:13px;padding:9px 8px; }
    input { font-size:16px;width:0; }
    button { min-height:44px; }
    .panel,.card { padding:14px; }
  }
</style>
</head>
<body>
<header>
  <div>
    <h1><span class="mark" aria-hidden="true"></span>Atris Element</h1>
    <div id="goal" class="goal"></div>
  </div>
  <div class="live" id="live">Connecting…</div>
</header>
<main>
  <section>
    <div class="heading"><h2>Team activity</h2><button id="refresh">Refresh</button></div>
    <nav aria-label="Activity filters" id="filters">
      <button data-filter="all" aria-pressed="true">Feed</button>
      <button data-filter="needs_decision">Needs you <b id="waiting"></b></button>
      <button data-filter="working">Working <b id="working"></b></button>
      <button data-filter="done">Done</button>
    </nav>
    <p id="notice" role="status" hidden></p>
    <div class="panel">
      <form id="postForm" class="composer">
        <input disabled id="postInput" aria-label="Team message" placeholder="Share an update or ask @someone…" autocomplete="off">
        <button disabled type="submit" class="primary">Post</button>
      </form>
    </div>
    <p id="held" class="muted" role="status" hidden></p>
    <p id="pageLimit" role="status" hidden>More cards remain beyond the 600-card limit. Narrow the filter or revisit this list after handling pending decisions.</p>
    <div id="pages" class="pages" hidden></div>
    <div id="feed"></div>
    <div id="morePages" class="pages" hidden></div>
    <details class="panel"><summary>Recent local activity</summary><div id="shipped"></div></details>
  </section>
  <aside>
    <div class="panel" id="loops" hidden></div>
    <div class="panel business">
      <div class="side-title">Business brief</div>
      <div id="brief">Check your top priority, decisions and network connections.</div>
      <form id="proposal" hidden>
        <label>Assign a private draft<select id="member" required></select></label>
        <button type="submit" class="primary">Create proposal</button>
        <p>You review the card before work starts.</p>
      </form>
      <button id="loadBrief">Read business brief</button>
    </div>
    <details class="panel">
      <summary>Run quality · Loss Curve</summary>
      <div id="curve"></div>
    </details>
    <details class="panel">
      <summary>Workflows</summary>
      <div id="commands"></div>
    </details>
    <div class="panel">
      <div class="side-title">Schedules</div>
      <div id="schedules"></div>
    </div>
  </aside>
</main>
<dialog id="revision" aria-labelledby="revisionTitle">
  <form id="revisionForm">
    <h2 id="revisionTitle"></h2>
    <label>What needs to change?
      <textarea id="revisionNote" required maxlength="1000" rows="4" autofocus></textarea>
    </label>
    <p class="muted">Your note stays with the task. The result will need a new check.</p>
    <div class="actions">
      <button type="submit" class="primary">Send back</button>
      <button type="button" onclick="byId('revision').close()">Cancel</button>
    </div>
  </form>
</dialog>
<script>
async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const result = await res.json();
  if (!res.ok) throw new Error(result.message || result.error?.message || result.error || 'Request failed.');
  return result;
}
function esc(s) { return String(s || '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }
function curveSvg(points) {
  const vals = (points || []).map((p) => p.rolling_loss).filter((v) => typeof v === 'number');
  if (vals.length < 2) return '<div class="muted">Not enough scored runs yet.</div>';
  const w = 280, h = 64, pad = 6;
  const pts = vals.map((v, i) => {
    const x = pad + (i / (vals.length - 1)) * (w - pad * 2);
    const y = pad + v * (h - pad * 2);
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  return '<svg class="curve" viewBox="0 0 ' + w + ' ' + h + '"><polyline fill="none" stroke="#4ade80" stroke-width="2" points="' + pts + '"/></svg>';
}
const byId = id => document.getElementById(id);
// Drafts stay in this tab and only return with their original room.
const roomDrafts = new Map();
let roomKey;
let drafts = new Map();
let unsavedRevisions = new Map();

// A response can arrive after switching away and back to the same room.
let briefGeneration = 0;
function clearProposal() {
  byId('proposal').hidden = true;
  delete byId('proposal').dataset.key;
  byId('member').replaceChildren();
}

function switchRoom(key) {
  const input = byId('postInput');
  const dialog = byId('revision');
  if (dialog.open) {
    unsavedRevisions.set(dialog.dataset.id, byId('revisionNote').value);
    dialog.close();
  }
  byId('revisionNote').value = '';
  byId('revisionTitle').textContent = '';
  if (roomKey != null) roomDrafts.set(roomKey, { post: input.value, drafts, unsavedRevisions });
  const saved = roomDrafts.get(key);
  drafts = saved?.drafts || new Map();
  unsavedRevisions = saved?.unsavedRevisions || new Map();
  input.value = saved?.post || '';
  input.disabled = byId('postForm').querySelector('button').disabled = key == null;
  if (roomKey !== undefined) {
    byId('feed').replaceChildren();
    byId('brief').textContent = '';
    briefGeneration++;
    clearProposal();
    byId('loadBrief').disabled = false;
    byId('loadBrief').textContent = 'Read business brief';
    notice('business or workspace changed. check the current feed before sending.');
  }
  if (key == null) notice('check the business link before sending a message.', true);
  roomKey = key;
}
let filter = 'all';
// Only retain positions. Fetch fresh cards and review keys on every visit.
let pages = [''];
let nextCursor = null;
let generation = 0;
let pending = false;
function notice(message, error = false) {
  byId('notice').textContent = message;
  byId('notice').hidden = !message;
  byId('notice').className = error ? 'error' : '';
}
function setFilter(next) {
  filter = next;
  pages = [''];
  nextCursor = null;
  for (const id of ['pages', 'morePages']) byId(id).hidden = true;
  for (const tab of byId('filters').children) tab.setAttribute('aria-pressed', String(tab.dataset.filter === next));
}
async function refresh(target = pages, polling = false) {
  if (pending) return;
  const seq = ++generation;
  try {
    const cursor = target.at(-1);
    const position = cursor ? '&cursor=' + encodeURIComponent(cursor) + '&cursor_room=' + encodeURIComponent(roomKey) : '';
    const data = await api('/api/state?filter=' + filter + position);
    if (seq !== generation) return;
    // Keep the focused controls and their original review keys together.
    // A room switch or unavailable task list always retires the old cards.
    const holdCards = polling && roomKey === data.room_key && data.counts &&
      byId('feed').contains(document.activeElement);
    const switched = roomKey !== data.room_key;
    if (switched) switchRoom(data.room_key);
    const moved = !switched && target !== pages;
    pages = switched ? [''] : target;
    render(data, holdCards);
    if (moved) {
      byId('pages').scrollIntoView({ block: 'start' });
      byId('pages').querySelector('span').focus({ preventScroll: true });
    }
    byId('live').textContent = !data.counts ? 'Tasks unavailable' : holdCards ? 'Live · cards paused' : 'Live';
    byId('live').className = data.counts ? 'live' : 'live offline';
  } catch {
    if (seq !== generation) return;
    byId('live').textContent = 'Reconnecting';
    byId('live').className = 'live offline';
  }
}
function render(data, holdCards) {
  byId('goal').textContent = data.goal || 'Your team workspace';
  byId('waiting').textContent = data.counts?.needs_decision ?? '—';
  byId('working').textContent = data.counts?.needs_check
    ? data.counts.working + ' · ' + data.counts.needs_check + ' to check'
    : data.counts?.working ?? '—';
  const { roadmap, missions, completion_reviews = [], cloud_wishes = [], cloud_missions = [], business_watches = [], members, pending_merges = [] } = data.loops;
  const rows = (label, items) => items.length ? '<div class="side-title">' + label + '</div>' +
    items.map(row => '<p><b>' + esc(row.owner || 'Unassigned') + '</b> · ' +
      (row.task_sha256 ? esc(row.task_sha256.slice(0, 8)) + ' · ' : '') + esc(row.worker_status === 'stopped' && row.status === 'running' ? 'mission open' : row.status) +
      (row.worker_status ? ' · worker ' + esc(row.worker_status) : '') +
      (row.sibling_worktree ? ' · other checkout' : '') +
      (row.task_status ? ' · task ' + esc(row.task_status) : '') +
      '<br>' + esc(row.title) + (row.blocker ? '<br>' + (String(row.blocker).startsWith('Waiting for ') ? '' : '<b>Blocked · </b>') + esc(row.blocker) : '') +
      (row.task_link_notice ? '<br>' + esc(row.task_link_notice) : '') +
      (row.revision_request ? '<br><b>Changes requested · </b>' + esc(row.revision_request) : '') +
      (row.landed ? '<br>Last change · ' + esc(row.landed) : '') +
      (row.review_next ? '<br><b>Next · </b>' + esc(row.review_next) : '') + '</p>').join('') : '';
  const progress = byId('loops');
  const expanded = progress.querySelector('details.roadmap')?.open;
  const comparing = progress.querySelector('details.matches')?.open;
  const matches = data.loops.queue_tasks || [];
  const groupLabels = new Map();
  (data.loops.theme_matches || []).forEach((group, i) => {
    const label = 'Group ' + (i + 1) + (group.reason === 'same_outcome' ? ' · Same requested result' : ' · Similar wording');
    for (const id of group.task_ids) {
      if (!groupLabels.has(id)) groupLabels.set(id, []);
      groupLabels.get(id).push(label);
    }
  });
  const comparison = matches.length ? '<details class="matches"' + (comparing ? ' open' : '') +
    '><summary>Compare ' + matches.length + ' tasks</summary>' +
    matches.map(task => '<p>' + (groupLabels.has(task.id) ? '<small>' + esc(groupLabels.get(task.id).join(' / ')) + '</small><br>' : '') +
      '<b>' + esc(task.owner || 'Unassigned') + '</b> · ' + esc(task.status) +
      (task.pull_request ? ' · PR #' + esc(task.pull_request) : '') + '<br>' + esc(task.title) + '</p>').join('') +
    '</details>' : '';
  const total = roadmap.open.length + roadmap.claimed.length + roadmap.done.length;
  const checks = data.checks || [];
  const measurements = checks.length ? '<div class="side-title">Latest checks</div>' + checks.map(c =>
    '<p><b>' + esc(c.label) + '</b> · ' + esc(c.pending ? c.pending + (c.pending === 1 ? ' run pending' : ' runs pending') : c.verdict === 'failed' ? 'target not met' : c.verdict) +
    '<br>' + esc(c.target) + (c.detail ? '<br>' + esc(c.detail) : '') + (c.observed_at ? '<br>' +
      (c.name === 'networks' && c.detail ? '' : esc(String(c.value)) + (c.goal === 0 ? ' · goal ' : ' of ') + esc(String(c.goal)) + ' · ') +
      esc(new Date(c.observed_at).toLocaleString()) + (c.verdict !== 'stale' && c.expires_at ? '<br>Valid until ' + esc(new Date(c.expires_at).toLocaleTimeString()) : '') : '<br>Source unavailable') + '</p>').join('') : '';
  const taskNotice = [data.loops.roadmap_source !== 'missing' && data.loops.roadmap_notice, ...data.loops.notices].filter(Boolean).join(' ');
  progress.hidden = !(total || missions.length || completion_reviews.length || cloud_wishes.length || cloud_missions.length || business_watches.length || members.length || pending_merges.length || checks.length || taskNotice);
  progress.innerHTML = (total ? '<details class="roadmap"' + (expanded ? ' open' : '') + '><summary>Roadmap · ' +
    esc(data.loops.roadmap_summary) + '</summary>' +
    [['In progress', roadmap.claimed], ['Queued', roadmap.open], ['Marked done', roadmap.done]]
      .map(([label, items]) => items.length ? '<p><b>' + label + '</b></p><ol>' +
        items.map(title => '<li>' + esc(title) + '</li>').join('') + '</ol>' : '').join('') + '</details>' : '') +
    rows('Missions', missions) + rows('Check completed missions', completion_reviews) + rows('Cloud wishes', cloud_wishes) + rows('Cloud missions · ' + esc(data.loops.cloud_checked_at), cloud_missions) + (taskNotice ? '<div class="muted">' + esc(taskNotice) + '</div>' : '') +
    comparison + rows('Business watches', business_watches) + rows('Team work', members) + rows('Unmerged changes', pending_merges) + measurements;
  const shipped = data.shipped || { landed: [], held: [] };
  document.getElementById('shipped').innerHTML = '<p>' + esc(shipped.summary_line) + '</p>' + shipped.landed.map((item) => '<div class="cmd-row"><span>' + (item.source === 'git' ? 'Commit' : 'Task') + ' · ' + esc(item.title) + (item.merge_note ? '<br><small>' + esc(item.merge_note) + '</small>' : '') + '</span>' + (item.reversible ? '<button data-ref="' + esc(item.undo_ref) + '" onclick="undoShipped(this)">Undo</button>' : '') + '</div>').join('') + shipped.held.map((item) => '<div class="cmd-row">Waiting: ' + esc(item.title) + ' - ' + esc(item.reason) + '</div>').join('');
  if (holdCards) refreshWorkerNotes(data.cards);
  else renderCards(data, missions);
  const s = (data.curve && data.curve.summary) || {};
  document.getElementById('curve').innerHTML = curveSvg(data.curve && data.curve.points) +
    '<div class="metric-grid">' +
      '<div class="metric"><div class="k">Rolling loss</div><div class="v">' + (s.latest_rolling_loss == null ? '—' : s.latest_rolling_loss.toFixed(2)) + '</div></div>' +
      '<div class="metric"><div class="k">Trend</div><div class="v">' + esc(s.trend === 'insufficient_data' ? 'Too early' : s.trend || '—') + '</div></div>' +
      '<div class="metric"><div class="k">Spend</div><div class="v">$' + Number(s.total_spend_usd || 0).toFixed(2) + '</div></div>' +
      '<div class="metric"><div class="k">Bottleneck</div><div class="v">' + esc(s.top_bottleneck || 'none') + '</div></div>' +
    '</div>';
  byId('commands').innerHTML = (data.commands || []).map((cmd) =>
    '<div class="cmd-row"><div><b>/' + esc(cmd.name) + '</b><div class="muted">' + esc(cmd.description || cmd.command) + '</div></div><button data-name="' + esc(cmd.name) + '" onclick="runCmd(this)">Run</button></div>'
  ).join('') || '<div class="muted">No commands.</div>';
  const scheds = data.schedules || [];
  const clock = value => {
    const date = new Date(value);
    return date.toDateString() === new Date().toDateString()
      ? date.toLocaleTimeString([], {hour:'numeric', minute:'2-digit'})
      : date.toLocaleString([], {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'});
  };
  const due = scheds.filter(sc => sc.status === 'due').length;
  document.getElementById('schedules').innerHTML = (scheds.length
    ? scheds.map(sc => {
      const when = sc.status === 'waiting' ? 'Next ' + clock(sc.next_run_at)
        : ({ due: 'Due now', expired: 'Expired', finished: 'Finished' })[sc.status] || 'Check schedule';
      const expiry = sc.expires_at && sc.next_run_at ? ' · Ends ' + clock(sc.expires_at) : '';
      return '<div class="cmd-row"><div><b>@' + esc(sc.to) + '</b> every ' + esc(sc.every) +
        '<div class="muted">' + esc(sc.message) + '</div><div class="' +
        (sc.status === 'due' ? 'live' : 'muted') + '">' + esc(when + expiry) + '</div></div></div>';
    }).join('')
    : data.schedule_notice ? '' : '<div class="muted">No repeating schedules.</div>') +
    (data.schedule_notice ? '<div class="muted">' + esc(data.schedule_notice) + '</div>' : '') +
    (due ? '<div class="actions"><button data-schedule-key="' + esc(data.schedule_key) + '" onclick="tickSched(this)">Run due schedules (' + due + ')</button></div>' : '');
}
function workerBadge(card) {
  return card.run_issue ? 'Check worker' : card.run?.status === 'queued' ? 'Queued' : card.state;
}
// During a reply, keep the original card, review key and controls together.
// Only non-decision cards have a worker note. Never patch in a new approval.
function refreshWorkerNotes(cards) {
  const current = new Map(cards.map(card => [card.id, card]));
  for (const note of byId('feed').querySelectorAll('.worker-note')) {
    const card = current.get(note.dataset.id);
    if (!card || card.needs_decision || card.state !== note.dataset.state) continue;
    const text = card.decision_note || '';
    if (note.textContent !== text) note.textContent = text;
    note.hidden = !text;
    const badge = note.closest('.card').querySelector('.badge');
    badge.textContent = workerBadge(card);
  }
}
function renderCards(data, missions) {
  nextCursor = data.next_cursor;
  byId('held').hidden = !data.held_decisions;
  byId('held').textContent = data.held_decisions + (data.held_decisions === 1 ? ' decision' : ' decisions') + ' set aside for later.';
  byId('pageLimit').hidden = !data.cursor_limited;
  for (const id of ['pages', 'morePages']) {
    const bar = byId(id);
    bar.hidden = pages.length === 1 && !nextCursor;
    const markup = '<button data-page="back"' + (pages.length === 1 ? ' disabled=""' : '') + '>Previous</button>' +
      '<span class="muted" tabindex="-1">Page ' + pages.length + '</span>' +
      '<button data-page="next"' + (!nextCursor ? ' disabled=""' : '') + '>Next</button>';
    // Keep keyboard focus when the periodic refresh has not changed the navigation.
    if (bar.innerHTML !== markup) bar.innerHTML = markup;
  }
  const feedEl = document.getElementById('feed');
  const focus = document.activeElement;
  const editing = focus.closest('.reply-form');
  const open = new Set([...feedEl.querySelectorAll('details[open]')].map(d => d.dataset.id));
  if (data.counts === null) {
    feedEl.innerHTML = '<div class="panel muted" role="status">Cannot load tasks or approvals. Restore access to the task list. Element will retry automatically.</div>';
  } else if (!data.cards || !data.cards.length) {
    const empty = { all:'Nothing waiting right now.', working:'No work in progress.', needs_decision:'No decisions waiting.', done:'No completed work yet.' };
    feedEl.innerHTML = '<div class="panel muted">' + (pages.length > 1 || nextCursor ? 'No cards on this page. Choose another page or filter.' : data.held_decisions ? 'Cards will return here automatically.' : empty[filter]) + '</div>';
  } else {
    feedEl.innerHTML = data.cards.map((card) => {
      const badge = card.needs_decision ? '<span class="badge decide">needs decision</span>' : '<span class="badge">' + esc(workerBadge(card)) + '</span>';
      const replies = (card.replies || []).map((r) => '<div class="reply"><b>' + esc(r.author && r.author.name) + ':</b> ' + esc(r.text) + '</div>').join('');
      const approve = !data.read_only_decisions && card.needs_decision && card.can_decide;
      const yes = card.last_failure?.saved === true ? 'Try again' : card.review_result ? 'Accept result' : 'Approve';
      const reviewing = approve && card.review_result;
      const context = card.review_result && card.needs_decision
        ? missions.filter(m => m.current_task_id === card.source.id || m.review_task_ids?.includes(card.source.id)).map(m =>
          '<p><b>' + (m.current_task_id === card.source.id ? 'Mission' : 'Linked mission') + ' · </b>' +
          esc(m.title) + (m.blocker ? '<br><b>Mission blocked · </b>' + esc(m.blocker) : '') +
          (m.worker_status ? '<br>Mission worker ' + esc(m.worker_status) : '') +
          (m.task_link_notice ? '<br>' + esc(m.task_link_notice) : '') +
          (m.landed ? '<br>Last change · ' + esc(m.landed) : '') + '</p>').join('') : '';
      const proof = card.proof && card.proof.status !== 'none' ?
        '<div class="proof ' + (card.proof.status === 'verified' ? '' : 'unverified') + '">' +
        (card.proof.status === 'verified' ? 'Verified by checks' : 'Reported without passing evidence') +
        (card.proof.checks?.length ? '<ul>' + card.proof.checks.map(c => '<li>' + (c.passed ? 'Passed · ' : 'Failed · ') + esc(c.name) + '</li>').join('') + '</ul>' : '') + '</div>' : '';
      const trail = card.trail?.length ? '<details class="trail" data-id="' + esc(card.id) + '"><summary>Activity</summary><ol>' +
        card.trail.map(t => '<li>' + esc(t.by) + ' · ' + esc(t.text) + '</li>').join('') + '</ol></details>' : '';
      const btns = (approve ? '<button class="primary" data-kind="yes" onclick="act(this)">' + yes + '</button>' : '') +
        (reviewing ? '<button type="button" onclick="askForChanges(this)">Request changes</button>' :
          '<button class="danger" data-kind="no" onclick="act(this)">' + (approve ? 'Decline' : 'Dismiss') + '</button>') +
        '<button data-kind="pass" onclick="act(this)">Later</button>';
      return '<div class="card">' +
        '<div class="card-head"><span>@' + esc(card.author && card.author.name || 'team') + '</span>' + badge + '</div>' +
        '<div class="card-title">' + esc(card.title) + '</div>' +
        (card.approval_warning ? '<p class="card-warning"><strong>' + esc(card.approval_warning) + '</strong></p>' : '') +
        (card.why ? '<p class="card-why">' + esc(card.why) + '</p>' : '') +
        (card.body ? '<p class="card-why">' + esc(card.body) + '</p>' : '') +
        (card.needs_decision ? (card.decision_note ? '<p>' + esc(card.decision_note) + '</p>' : '')
          : '<p class="worker-note" role="status" data-id="' + esc(card.id) + '" data-state="' + esc(card.state) + '"' +
            (card.decision_note ? '' : ' hidden') + '>' + esc(card.decision_note || '') + '</p>') +
        context + (proof || (reviewing ? '<p class="proof unverified">No checks recorded</p>' : '')) + trail +
        (reviewing ? '<p class="muted">Next · Review the evidence and accept the result or request changes.</p>' : '') +
        (card.guarded_lane && approve ? '<p class="muted">Requires a separate start after approval.</p>' : '') +
        (data.read_only_decisions ? '' : '<div class="actions" data-id="' + esc(card.id) + '" data-key="' + esc(card.review_key) + '">' + btns + '</div>') +
        (replies ? '<div class="replies">' + replies + '</div>' : '') +
        '<form class="reply-form" data-id="' + esc(card.id) + '"><input aria-label="Reply to ' + esc(card.title) + '" placeholder="Reply in thread…"><button type="submit">Reply</button></form>' +
      '</div>';
    }).join('');
  }
  for (const details of feedEl.querySelectorAll('details')) details.open = open.has(details.dataset.id);
  for (const form of feedEl.querySelectorAll('.reply-form')) {
    const input = form.querySelector('input');
    input.value = drafts.get(form.dataset.id) || '';
    if (editing?.dataset.id === form.dataset.id && focus.tagName === 'INPUT') {
      input.focus({ preventScroll: true });
      input.setSelectionRange(focus.selectionStart, focus.selectionEnd);
    }
  }
}
async function perform(button, action) {
  if (pending) return;
  pending = true;
  generation++;
  button.disabled = true;
  try {
    notice(await action());
  } catch (err) {
    notice(err.message || 'Could not confirm that action. Check the feed.', true);
  } finally {
    pending = false;
    button.disabled = false;
    await refresh();
  }
}
function askForChanges(button) {
  const dialog = byId('revision');
  // Retain the key the reviewer saw, even if the feed refreshes while typing.
  dialog.dataset.id = button.parentElement.dataset.id;
  dialog.dataset.key = button.parentElement.dataset.key;
  byId('revisionTitle').textContent = button.closest('.card').querySelector('.card-title').textContent;
  byId('revisionNote').value = unsavedRevisions.get(dialog.dataset.id) || '';
  dialog.showModal();
}
byId('revisionForm').onsubmit = event => {
  event.preventDefault();
  const dialog = byId('revision');
  const { id, key } = dialog.dataset;
  const note = byId('revisionNote').value.trim();
  if (!note) { byId('revisionNote').focus(); return; }
  if (pending) return;
  unsavedRevisions.set(id, note);
  dialog.close();
  perform(event.target.querySelector('button'), async () => {
    const result = await api('/api/decide', { room_key: roomKey, kind: 'revise', card_id: id, review_key: key, note });
    unsavedRevisions.delete(id);
    return result.outcome.status === 'claimed' ? 'Changes requested. The task is back with its owner.'
      : 'Changes requested. The task is open for someone to claim.';
  });
};
function act(button) {
  const { id, key } = button.parentElement.dataset;
  const kind = button.dataset.kind;
  return perform(button, async () => {
    const result = await api('/api/decide', { room_key: roomKey, kind, card_id: id, review_key: key });
    if (kind === 'pass') return result.skipped?.length ? 'This card is too new to set aside.' : 'Set aside for later.';
    if (kind === 'no') return 'Dismissed.';
    const outcome = result.outcome || {};
    if (outcome.accepted) { setFilter('done'); return 'Result accepted.'; }
    if (outcome.started || outcome.reason === 'queued') {
      setFilter('working');
      return outcome.started ? 'Approved. Work started.' : 'Approved. Queued for the next available worker.';
    }
    if (outcome.reason === 'guarded_lane') return 'Approved. This work requires a separate start.';
    if (outcome.reason === 'standing_mission_confirmed') return 'Recurring work confirmed.';
    return outcome.reason ? 'Decision saved. ' + outcome.reason.replaceAll('_', ' ') : 'Decision saved.';
  });
}
async function submitText(event) {
  event.preventDefault();
  const form = event.target;
  const card = form.dataset.id;
  const input = form.querySelector('input');
  const text = input.value.trim();
  if (!text) return;
  let acknowledgment;
  await perform(form.querySelector('button'), async () => {
    const result = await api(card ? '/api/reply' : '/api/post', { card_id: card, text, room_key: roomKey });
    if (input.value.trim() === text) {
      input.value = '';
      if (card) drafts.delete(card);
    }
    if (!card) setFilter('all');
    if (result.room_changed) acknowledgment = result.notice;
    return acknowledgment || (card ? 'Reply added.' : 'Posted to the team.');
  });
  // Switching rooms during refresh replaces the normal action notice.
  if (acknowledgment) notice(acknowledgment);
}
byId('feed').addEventListener('input', e => {
  const id = e.target.form?.dataset.id;
  if (id) drafts.set(id, e.target.value);
});
byId('feed').addEventListener('submit', submitText);
byId('postForm').addEventListener('submit', submitText);
byId('refresh').onclick = () => refresh();
for (const id of ['pages', 'morePages']) byId(id).onclick = e => {
  if (pending) return;
  const direction = e.target.dataset.page;
  if (direction === 'back' && pages.length > 1) refresh(pages.slice(0, -1));
  if (direction === 'next' && nextCursor) refresh([...pages, nextCursor]);
};
byId('filters').onclick = e => {
  const next = e.target.closest('button')?.dataset.filter;
  if (next && !pending) { setFilter(next); notice(''); refresh(); }
};
byId('loadBrief').onclick = async function () {
  this.disabled = true;
  const el = byId('brief');
  const requestedRoom = roomKey;
  const request = ++briefGeneration;
  const current = () => request === briefGeneration && roomKey === requestedRoom;
  clearProposal();
  el.textContent = 'Reading the business plan…';
  try {
    const b = await api('/api/brief', { room_key: requestedRoom });
    if (!current()) return;
    const networks = b.networks?.map(n => {
      const info = n.state === 'in' ? (n.groups?.map(g => esc(g.name) + (g.joined ? ' (you joined)' : ' (not a member)')).join(', ') ||
        (n.groups ? 'No visible groups' : 'Groups unavailable')) : n.state === 'paused' ? 'Paused' : 'Awaiting approval';
      return '<b>' + esc(n.name) + (n.state === 'in' ? ' · Computer connected' : '') + '</b><p>' + info + '</p>';
    }).join('');
    el.innerHTML = '<h3>' + esc(b.business.name) + '</h3><p>' + esc(b.purpose) + '</p>' +
      (b.move ? '<b>' + esc(b.move.title) + '</b><p>' + esc(b.move.why) + '</p>' +
        (b.move.done_when ? '<b>Done when</b><p>' + esc(b.move.done_when) + '</p>' : '') : '') +
      (b.decisions.length ? '<b>Needs you</b><ul>' + b.decisions.map(d => '<li>' + esc(d) + '</li>').join('') + '</ul>' : '') +
      '<div class="side-title">Networks & groups</div>' + (networks || (b.networks ? 'No network connected.' : 'Network information unavailable.'));
    if (b.move && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(b.day)) el.append('A dated plan is required to propose work.');
    else if (b.move && b.members.length) {
      byId('member').replaceChildren(new Option('Choose a teammate', ''), ...b.members.map(m => new Option(m, m)));
      byId('proposal').dataset.key = b.plan_key;
      byId('proposal').hidden = false;
    } else if (b.move) el.append('Turn on a team member to propose work.');
    this.textContent = 'Refresh brief';
  } catch (err) { if (current()) el.textContent = err.message; }
  finally { if (current()) this.disabled = false; }
};
byId('proposal').onsubmit = function (event) {
  event.preventDefault();
  const member = byId('member').value;
  const plan_key = this.dataset.key;
  if (!member || !plan_key) return;
  perform(this.querySelector('button'), async () => {
    const { proposal } = await api('/api/propose', { room_key: roomKey, member, plan_key });
    if (!proposal) return 'No proposal is available. Refresh the brief.';
    if (this.dataset.key === plan_key) this.hidden = true;
    if (proposal.waiting || proposal.result?.waiting) setFilter('needs_decision');
    else if (['working', 'queued'].includes(proposal.state)) setFilter('working');
    else if (proposal.result?.state === 'done') setFilter('done');
    const paused = proposal.state === 'paused';
    if (proposal.owner_mismatch) {
      const note = proposal.owner ? 'Already assigned to @' + proposal.owner + '. No new assignment was made.'
        : 'The earlier proposal has no available teammate.';
      if (paused) return note + ' The original draft is paused because the plan changed.';
      return note + (proposal.changed ? ' Review the current card before approving.' : '');
    }
    if (paused) return 'The plan changed. The original draft is paused. Restore the plan or dismiss the draft.';
    if (proposal.changed) return 'The brief or proposal changed. Review the current card before approving.';
    return proposal.created ? 'Proposal created. Review the card before approving.' : 'Already proposed · ' + proposal.state;
  });
};
function undoShipped(button) {
  return perform(button, async () => {
    const result = await api('/api/undo', { room_key: roomKey, target: button.dataset.ref });
    if (!result.ok) throw new Error(result.error);
    return 'Change undone.';
  });
}
async function runCmd(button) {
  let finished;
  await perform(button, async () => {
    const result = await api('/api/run', { room_key: roomKey, name: button.dataset.name });
    if (result.room_changed) {
      finished = result;
      return result.receipt;
    }
    if (!result.passed) throw new Error('Workflow did not pass. Check its output.');
    return 'Workflow passed.';
  });
  if (finished) notice(finished.receipt, !finished.passed);
}
function tickSched(button) {
  return perform(button, async () => {
    const result = await api('/api/schedule/tick', { schedule_key: button.dataset.scheduleKey });
    return result.count ? 'Scheduled messages posted.' : 'Nothing due right now.';
  });
}
refresh();
setInterval(() => {
  if (!pending && !document.hidden) refresh(pages, true);
}, 5000);
</script>
</body>
</html>`;
}

function createHandler(root, { env = process.env, deps = {} } = {}) {
  const store = feed._internal.taskStoreGuard(env);
  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    if (!isLocalHost(req)) {
      sendJson(res, 403, { ok: false, error: 'host not allowed' });
      return;
    }
    if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
      sendJson(res, 403, { ok: false, error: 'origin not allowed' });
      return;
    }

    try {
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderHtml());
        return;
      }
      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, stateSnapshot(root, {
          env, expectStore: store.expected(), filter: url.searchParams.get('filter') || 'all',
          cursor: url.searchParams.get('cursor'), cursorRoom: url.searchParams.get('cursor_room'),
        }));
        return;
      }
      if (req.method === 'POST' && (pathname === '/api/brief' || pathname === '/api/propose')) {
        // Resolve the business from the project each time, never from browser input.
        const body = await readJsonBody(req);
        checkRoom(root, body?.room_key);
        const { business, planKey } = require('./element-business');
        const team = require('./feed-team');
        const members = feed._internal.teamMembers(root).filter(name => team.isOn(root, name));
        const args = ['--json'];
        let expectedPlan;
        if (pathname === '/api/propose') {
          if (!members.includes(body?.member) || !body.plan_key) {
            throw new feed.FeedError(400, 'Choose an available member from the current brief.');
          }
          expectedPlan = body.plan_key;
          args.push('--propose=' + body.member);
        }
        let brief;
        const code = await business(args, {
          cwd: root, env, expectedPlan, expectedRoom: body.room_key, store, deps: { ...deps, log: text => { brief = JSON.parse(text); } },
        });
        if (code) sendJson(res, brief.status === 409 ? 409 : 400, brief);
        else sendJson(res, 200, { ...brief, members, plan_key: planKey(brief) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/undo') {
        const body = await readJsonBody(req);
        checkRoom(root, body?.room_key);
        const out = require('./shipped-brief').undoShippedItem(root, body.target, { env });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/post') {
        const body = await readJsonBody(req);
        checkRoom(root, body?.room_key);
        const out = ops.postIdempotent(root, { text: body.text, as: body.as || null, idKey: body.id || null, env, deps });
        sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/reply') {
        const body = await readJsonBody(req);
        checkRoom(root, body?.room_key);
        const out = await room.replySynced(root, body.card_id, body.text, { as: body.as || undefined, env, deps });
        sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/decide') {
        const body = await readJsonBody(req);
        store.check();
        checkRoom(root, body?.room_key);
        const cardId = body.card_id;
        if (!cardId) throw new feed.FeedError(400, 'card_id is required');
        if (body.kind === 'revise') {
          sendJson(res, 200, requestChanges(root, cardId, body.review_key, body.note, env));
          return;
        }
        const current = body.kind === 'yes' || body.review_key !== undefined
          ? feed.readCard(root, cardId, { env }) : null;
        if (current && body.review_key !== reviewKey(current)) {
          throw new feed.FeedError(409, 'The card changed. Read it again before deciding.');
        }
        let out;
        if (body.kind === 'yes') out = feed.decide(root, cardId, 'approve', { note: body.note, seen: current.stamp, seenProof: current.proof_version, env, deps });
        else if (body.kind === 'no') out = feed.dismissCards(root, [cardId], { env, deps });
        else if (body.kind === 'pass') out = feed.passCards(root, [cardId], { env });
        else throw new feed.FeedError(400, 'kind must be yes, no or pass');
        sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/run') {
        const body = await readJsonBody(req);
        checkRoom(root, body?.room_key);
        const out = await cmds.runSlashCommand(root, body.name, { cardId: body.card_id || null, as: body.as || null, env, deps });
        sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/schedule/tick') {
        const body = await readJsonBody(req);
        const out = sched.tickSchedules(root, { env, deps, expectedKey: body?.schedule_key ?? null });
        sendJson(res, 200, out);
        return;
      }
      sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (caught) {
      const known = feed.asFeedError(caught);
      if (known) sendJson(res, known.status || 400, { ok: false, error: known.toJSON() });
      else sendJson(res, 500, { ok: false, error: String(caught && caught.message || caught) });
    }
  };
}

function startInspector(root, { port = 4100, host = '127.0.0.1', env = process.env, deps = {} } = {}) {
  const server = http.createServer(createHandler(root, { env, deps }));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        host,
        port: boundPort,
        url: `http://${host}:${boundPort}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

module.exports = { startInspector, stateSnapshot, renderHtml };
