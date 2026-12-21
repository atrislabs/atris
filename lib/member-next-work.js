'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readCampaigns } = require('./campaign-store');
const { ideaTokens, _internal: { openReadOnly } } = require('./feed-core');
const { isPlainWords } = require('./feed-plain-words');
const { readJson } = require('./json-file');
const { compactSentence, extractMarkdownSection, firstUsefulLine, lowerCompact, missionPurpose, parseFrontmatter, readOptionalText, shellQuote, taskRef } = require('./member-core');
const { objectiveNamesCategory } = require('./member-approval');
const { reconcileTaskRows } = require('./next-work-context');
const { keywords } = require('./recall-exam');
const { listTasks, workspaceRoot } = require('./task-db');
const { taskTagTokens } = require('./task-decision');
const { plainText } = require('./task-explanation');

const ACTIONABLE = new Set(['open', 'todo', 'ready', 'backlog', 'claimed', 'in_progress', 'active']);
const REVIEW = new Set(['review', 'in_review', 'waiting_review']);
const CLOSED = new Set(['done', 'complete', 'completed', 'archived', 'canceled', 'cancelled', 'failed']);
const DAY = 86_400_000;
const RECENT_DAYS = 30;

function time(value) {
  if (typeof value === 'number') return value;
  return /^\d+$/.test(value) ? Number(value) : Date.parse(value) || 0;
}

function tasksAt(root) {
  const snapshot = readJson(path.join(root, '.atris/state/tasks.projection.json'));
  const projected = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const db = openReadOnly();
  if (!db) return projected;
  try {
    return reconcileTaskRows(listTasks(db, { workspaceRoot: root }), projected);
  } finally {
    db.close();
  }
}

function owners(task) {
  const claimed = lowerCompact(task.claimed_by);
  if (claimed) return [claimed];
  return ['assigned_to', 'requested_owner', 'mission_owner'].flatMap((key) =>
    [task[key], task.metadata?.[key]].map(lowerCompact).filter(Boolean));
}

function tags(task) {
  return [...taskTagTokens(task), lowerCompact(task.metadata?.tag)]
    .flatMap((tag) => tag.split(/[,\s]+/).map((token) => token.replace(/^#/, '')));
}

function wordsFit(text, scope) {
  return keywords(text).filter((word) => scope.has(word)).length >= 2;
}

function needsPerson(title) {
  // In a model integration title "wire" means connect. Only discard the
  // initial verb for this complete form. All other action checks still run.
  title = String(title || '').replace(
    /^wire (?=(?:astra|gpt|claude|gemini|swe)[ -]v?\d+(?:\.\d+)+(?: model)? into (?:[a-z][a-z0-9_-]* )?(?:computer lanes|model registry|model picker)(?: and (?:the )?rate table)?[.!]?$)/i,
    '',
  );
  const actions = title.match(/\b(?:pay|paying|buy|buying|purchase|charge|refund|spend|wire|delete|deleting|wipe|wiping|erase|purge|deploy|deploying|release|releasing|publish)\b/gi) || [];
  if (actions.some((action) => objectiveNamesCategory(title, action))) return true;
  if (/\b(?:(?:approve|authorize|make) (?:a |the )?payment|(?:send|move|transfer) (?:the )?(?:money|funds)|ship to users|drop (?:the )?(?:database|table))\b/i.test(title)) return true;
  const outbound = /\b(email|message|text|dm|notify|contact|send|reply)\b\s+(.+)/i.exec(title);
  if (!outbound || !objectiveNamesCategory(title, outbound[1])) return false;
  const recipient = /\b(?:customers?|clients?|users?|people|person|prospects?|investors?|subscribers?|team|email|messages?)\b/i;
  return recipient.test(outbound[2]) || /(?:^|\bto )[A-Z][a-z]+\b/.test(outbound[2]);
}

function lineFor(pick) {
  const title = plainText(pick.title.replace(/\b(?:mission|goal|task|cmp)-[\w-]+\b/gi, '')
    .replace(/\b[a-z][a-z\d]*-\d+\b/gi, '')
    .replace(/`[^`]*\bMAP\.md`/gi, 'the project map')
    .replace(/`[^`]+`/g, 'the named detail')
    .replace(/\s*\(?(?:verify|verifier|check):.*$/i, '')
    .replace(/(?:\brun\s+)?\b(?:atris\s+\w+|node --test|npm (?:test|run)|git (?:diff|status|log|show))\b.*$/i, '')
    .replace(/^[\s:,[\]-]+|[\s:,]+$/g, ''));
  const sentence = compactSentence(title, 160);
  if (!sentence || !isPlainWords(sentence)) {
    if (pick.needsPerson) return 'This task needs your approval.';
    if (pick.source === 'spark_log') return 'Reproduce the problem from the recent report and check the result.';
    if (pick.source === 'spark_campaign') return 'Run the campaign check and inspect one result.';
    if (pick.source === 'mission') return 'Try one example from the mission and compare the result with the goal.';
    return 'The next task is ready for this teammate.';
  }
  return (pick.needsPerson ? 'This needs your approval. ' : '') + sentence + (/[.!?]$/.test(sentence) ? '' : '.');
}

function budgetHeld(stateDir, member, now) {
  const row = readJson(path.join(stateDir, 'member-loops.json'))?.members?.[member];
  if (!row) return false;
  const hold = row.budgetHold || row.budget_hold;
  if (hold === true || (hold?.hold && (!hold.until || time(hold.until) > now))) return true;
  const cap = Number(String(row.dailyCapUsd ?? '').replace(/^\$/, ''));
  if (!(cap > 0)) return false;
  const today = new Date(now).toISOString().slice(0, 10);
  const spend = readJson(path.join(stateDir, 'member-loops', `${member}.spend.json`));
  // The desktop ledger includes reservations in estCost, in microdollars.
  if (spend?.date === today && spend.estCost >= Math.round(cap * 1_000_000)) return true;
  return (!row.spendDate || row.spendDate === today) && Number(row.spentTodayUsd ?? row.spendTodayUsd) >= cap;
}

function titleMatches(title, taskTitles) {
  const words = ideaTokens(title);
  if (!words.size) return false;
  return taskTitles.some((other) => {
    const shared = [...other].filter((word) => words.has(word)).length;
    return (shared === words.size && shared === other.size)
      || (shared >= 2 && shared / Math.max(words.size, other.size) >= 0.7);
  });
}

function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function field(text, name) {
  return text.match(new RegExp(`^\\s*(?:[-*]\\s*)?(?:\\*\\*)?(?:${name}):(?:\\*\\*)?\\s*(.+)$`, 'im'))?.[1]?.trim() || '';
}

function checkIn(text) {
  const stated = field(text, 'verifier|verify|check|judge(?: command)?') || extractMarkdownSection(text, 'Check')
    || extractMarkdownSection(text, 'Judge');
  const fenced = (stated || text).match(/^```(?:bash|sh|shell|console)?\s*\n([^\n`]+)/m)?.[1];
  const inline = (stated || text).match(/`((?:node|npm|python3?|pytest|cargo|go|bash|sh|atris) [^`\n]+)`/)?.[1];
  return (fenced || inline || firstUsefulLine(stated)).replace(/^`|`$/g, '').trim();
}

const JUDGE_SCRIPTS = [['judge.sh', 'sh'], ['judge.py', 'python3'], ['judge.mjs', 'node'], ['judge.cjs', 'node'], ['judge.js', 'node']];
const MISSION_LISTS = ['Focus', 'Jobs', 'Priorities', 'Roadmap'];
const META_STEP = /\b(?:read (?:the )?(?:member|mission|now)\.md|pick one bounded move|leave a (?:short )?note)\b/i;

function humanize(id) {
  const words = String(id).replace(/^cmp-/, '').replace(/[-_]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : '';
}

function missionItems(text) {
  return MISSION_LISTS.flatMap((name) => extractMarkdownSection(text, name).split(/\r?\n/))
    .map((line) => line.match(/^\s*(?:[-*]|\d+[.)])\s+(?:\[ \]\s*)?(.+)$/)?.[1]?.replace(/\*\*/g, '').trim())
    .filter((item) => item && !/^\[x\]/i.test(item) && !META_STEP.test(item) && keywords(item).length >= 2);
}

function campaignIdeas(root, member, scope) {
  let campaignRows = [];
  try {
    campaignRows = readCampaigns(root);
  } catch {
    campaignRows = [];
  }
  const views = new Map(campaignRows.map((view) => [view.id, view]));
  const dir = path.join(root, 'atris/campaigns');
  const ids = new Set([...views.keys(), ...entries(dir).filter((e) => e.isDirectory()).map((e) => e.name)]);
  const ideas = [];
  for (const id of ids) {
    const brief = readOptionalText(path.join(dir, id, 'BRIEF.md')) || readOptionalText(path.join(dir, id, 'brief.md'));
    const judgeFile = JUDGE_SCRIPTS.find(([script]) => fs.existsSync(path.join(dir, id, script)));
    const judgeText = !brief && judgeFile ? readOptionalText(path.join(dir, id, judgeFile[0])) : '';
    const front = parseFrontmatter(brief) || {};
    const view = views.get(id) || readJson(path.join(dir, id, 'state.json')) || front;
    const status = lowerCompact(view.state || view.status || field(brief, 'status') || 'open');
    if (view.error || !['open', 'active', 'running', 'queued', 'resting'].includes(status)) continue;
    if (view.last_judge?.passed || view.judge?.passed || lowerCompact(view.judge_passed) === 'true'
      || lowerCompact(view.judge_status || field(brief, 'judge status')) === 'passed') continue;
    const title = view.title || brief.match(/^#\s+(.+)$/m)?.[1]
      || (judgeText && (judgeText.split(/\r?\n/).find((line) => /^#\s+\S/.test(line) && !/^#!/.test(line))?.replace(/^#\s+/, '').trim()
        || humanize(id)));
    if (!title) continue;
    const text = brief || judgeText;
    const seats = Array.isArray(view.seats) ? view.seats.map((seat) => seat?.member || seat) : [];
    const named = [view.lead, view.owner, ...seats, field(brief, 'lead|owner')].map(lowerCompact);
    const mentions = lowerCompact(text).split(/[^a-z0-9_-]+/).includes(member);
    if (!named.includes(member) && !mentions && !wordsFit(title + ' ' + text, scope)) continue;
    let verifier = view.verifier || view.judge?.command || (typeof view.judge === 'string' ? view.judge : '') || checkIn(brief);
    if (!verifier || /^(?:failed|pending)$/i.test(verifier)) {
      if (judgeFile) verifier = `${judgeFile[1]} ${shellQuote(path.join('atris/campaigns', id, judgeFile[0]))}`;
    }
    if (typeof verifier !== 'string' || !verifier || /^(?:passed|failed|pending)$/i.test(verifier)) continue;
    const step = view.last_judge?.passed === false ? 'Reproduce one failing case for' : 'Run one check for';
    ideas.push({ source: 'spark_campaign', campaign_id: id, title: `${step} ${title}`, verifier: verifier.replace(/^`|`$/g, '') });
  }
  return ideas;
}

function recentEvidence(root, memberDir, member, now) {
  const files = [];
  const since = now - RECENT_DAYS * DAY;
  function collect(dir, kind, accept) {
    for (const entry of entries(dir)) {
      if (!entry.isFile() || !accept(entry.name)) continue;
      const file = path.join(dir, entry.name);
      const date = entry.name.match(/\d{4}-\d{2}-\d{2}/)?.[0];
      const stamp = date ? time(date) : fs.statSync(file).mtimeMs;
      if (stamp >= since && stamp <= now) files.push({ file, kind, stamp });
    }
  }
  collect(path.join(memberDir, 'logs'), 'member', (name) => name.endsWith('.md'));
  const logs = path.join(root, 'atris/logs');
  for (const year of entries(logs).filter((e) => e.isDirectory())) {
    collect(path.join(logs, year.name), 'project', (name) => name.endsWith('.md'));
  }
  collect(path.join(root, 'atris/runs'), 'receipt', (name) => name.startsWith(`member-operate-${member}-`) && name.endsWith('.json'));
  return files.sort((a, b) => b.stamp - a.stamp || b.file.localeCompare(a.file));
}

// These are fields recorded by the chat and run log writers. A failed
// attempt can echo the same field as its selected target in a later receipt.
function isRecordedUpdate(title) {
  const text = title.trim();
  return /^(?:ask|result|thread|status|team|feature|text):/i.test(text)
    || /^\d{1,2}:\d{2}\s+(?:to \d{1,2}:\d{2}, \d+ times )?(?:Waited|Done|Checked|Failed|Stopped):/i.test(text)
    || /^(?:any |quick |what(?:'s| is) the )?(?:status(?: update)?|updates?|progress)(?: (?:on|for) [a-z][a-z0-9]*-\d+)?[?!.]*$/i.test(text);
}

function* logIdeas(root, memberDir, member, scope, now) {
  for (const { file, kind } of recentEvidence(root, memberDir, member, now)) {
    const evidence = path.relative(root, file);
    if (kind === 'receipt') {
      const run = readJson(file);
      if (!run || (run.member && lowerCompact(run.member) !== member) || run.status === 'budget_hold') continue;
      const recorded = time(run.finished_at || run.started_at);
      if (recorded && (recorded < now - RECENT_DAYS * DAY || recorded > now)) continue;
      if (run.ok !== false && !/failed|error|timed_out/.test(lowerCompact(run.status))) continue;
      const title = run.selected_target || run.next_step || run.error?.message || run.error || run.reason;
      if (typeof title !== 'string' || isRecordedUpdate(title) || keywords(title).length < 2) continue;
      const verifier = run.verifier || run.verify || run.proof_target || `Repeat the failed step from ${evidence} and confirm it completes: ${title}`;
      yield { title, verifier, source: 'spark_log', evidence };
      continue;
    }
    const sections = readOptionalText(file).split(/(?=^#{1,3}\s)/m).reverse();
    for (const section of sections) {
      if (/^#+\s+(?:completed|done|resolved)\b/i.test(section)) continue;
      const lines = section.split(/\r?\n/);
      const openSection = /^#+\s+(?:failures?|gaps?|next steps?|backlog|open issues?)\s*$/i.test(lines[0]);
      // A timestamp alone can also head a genuine issue report.
      const chat = /^#+\s+\d{1,2}:\d{2}\s+·/.test(lines[0]) && /^\s*[-*]\s*(?:ask|result|thread|text):/im.test(section);
      for (const [i, raw] of lines.entries()) {
        if (!i && (openSection || chat)) continue;
        const content = raw.replace(/^\s*(?:[-*]|#{1,3})\s*/, '').trim().replace(/^\d{1,2}:\d{2}\s+·\s*/, '');
        if (/^\[x\]|^(?:check|verify|verifier|receipt):/i.test(content)) continue;
        const label = content.match(/^(?:\[ \]\s*|(?:failure|failed|error|gap|todo|next(?: step)?|blocked|missing):\s*)(.+)/i);
        const report = content.replace(/\b(?:nothing (?:is |was )?|no |not |no longer )(?:fails?|failed|broken|missing|timed? out|drops|regressions?)\b/gi, '');
        if (!label && !(openSection && /^\s*[-*]/.test(raw)) && !/\b(fails?|failed|broken|missing|timed? out|drops|regression)\b/i.test(report)) continue;
        const [title, inlineCheck] = (label?.[1] || content).split(/\s*(?:[;,|]|\s-)\s*(?:check|verify|verifier):\s*/i);
        if (isRecordedUpdate(title) || keywords(title).length < 2 || /^atris\s/i.test(title)) continue;
        if (kind === 'project' && !lowerCompact(section).split(/[^a-z0-9_-]+/).includes(member) && !wordsFit(title, scope)) continue;
        const verifier = inlineCheck?.replace(/^`|`$/g, '') || checkIn(lines[i + 1] || '') || checkIn(content)
          || `Repeat the case recorded in ${evidence} and compare the expected and observed result: ${title}`;
        yield { title, verifier, source: 'spark_log', evidence };
      }
    }
  }
}

function pickMemberNextWork({ root = process.cwd(), member, now = Date.now() }) {
  if (typeof member !== 'string' || !/^[a-z0-9_-][a-z0-9._-]*$/i.test(member)) throw new Error('a local member name is required');
  root = workspaceRoot(root);
  now = new Date(now).getTime();
  const memberDir = path.join(root, 'atris/team', member);
  const card = readOptionalText(path.join(memberDir, 'MEMBER.md'));
  if (!card) throw new Error(`No member named ${member} was found in this project.`);
  const { role, description } = parseFrontmatter(card) || {};
  const common = new Set(['agent', 'member', 'team', 'atris', 'project', 'own', 'owner', 'lead', 'keep']);
  const scope = new Set(keywords([role, description].join(' ')).filter((word) => !common.has(word)));
  const slug = lowerCompact(member);
  const tasks = tasksAt(root).filter((task) => task?.title);
  const open = tasks.filter((task) => ACTIONABLE.has(lowerCompact(task.status)) && !task.done_at);
  const mine = (task) => owners(task).includes(slug);
  const review_count = tasks.filter((task) => REVIEW.has(lowerCompact(task.status)) && mine(task)).length;
  const open_spark_count = open.filter((task) => mine(task)
    && (task.metadata?.source === 'spark' || tags(task).includes('spark-idea'))).length;
  const counts = { ok: true, member, review_count, open_spark_count };
  function hold(action, source, reason) {
    return { ...counts, action, source, pick: null, reason, line: reason };
  }
  function picked(action, candidate) {
    const pick = { ...candidate, target: candidate.title, needsPerson: needsPerson(candidate.title) };
    pick.line = lineFor(pick);
    return { ...counts, action, source: pick.source, pick, line: pick.line };
  }
  const sorted = open.filter((task) => !tags(task).includes('needs-human'))
    .sort((a, b) => time(a.created_at) - time(b.created_at) || String(a.id).localeCompare(String(b.id)));
  const owned = sorted.find((task) => lowerCompact(task.claimed_by) === slug) || sorted.find(mine);
  const task = owned || sorted.find((row) => lowerCompact(row.status) !== 'claimed' && !owners(row).length
    && (tags(row).includes(slug) || wordsFit(row.title, scope)));
  if (task) return picked('pick_task', {
    source: owned ? 'owned_task' : 'scope_task', title: task.title, task_id: task.id,
    taskRef: taskRef(task), verifier: task.metadata?.verify || null,
  });
  if (review_count) return hold('hold_review_full', 'review_gate', 'Work is waiting for review before this teammate adds another idea.');
  if (open_spark_count >= 2) return hold('hold_spark_cap', 'spark_cap', 'This teammate already has two ideas open.');
  if (budgetHeld(path.join(root, '.atris/state'), slug, now)) return hold('hold_budget', 'budget_cap', 'New ideas are on hold under this teammate’s spending limit.');

  const recentTitles = tasks.filter((row) => (!row.done_at && !CLOSED.has(lowerCompact(row.status)))
    || time(row.done_at || row.closed_at || row.updated_at) >= now - RECENT_DAYS * DAY)
    .map((row) => ideaTokens(row.title));
  for (const idea of campaignIdeas(root, slug, scope)) {
    if (!titleMatches(idea.title, recentTitles)) return picked('propose_idea', idea);
  }
  for (const idea of logIdeas(root, memberDir, slug, scope, now)) {
    if (!titleMatches(idea.title, recentTitles)) return picked('propose_idea', idea);
  }
  const mission = missionPurpose({ memberDir, missionFile: path.join(memberDir, 'MISSION.md') });
  const items = missionItems(mission.missionText || '');
  if (mission.meaningful || items.length) {
    const proof = extractMarkdownSection(card, 'Proof Standard');
    const stated = checkIn(mission.missionText || '') || (proof && checkIn(proof)) || checkIn(card);
    const goal = mission.northStar || items[0];
    const tries = items.map((item) => ({ title: item, keys: [item] }));
    if (mission.northStar) tries.push({ title: `Check one example against the goal: ${goal}`, keys: [`Check one example against the goal: ${goal}`, goal] });
    for (const { title, keys } of tries) {
      if (keys.some((key) => titleMatches(key, recentTitles))) continue;
      const verifier = stated
        || `Record one example, its expected outcome for “${keys.length > 1 ? goal : title}” and the actual result. Pass only if they agree.`;
      return picked('propose_idea', { source: 'mission', title, verifier });
    }
  }
  return hold('no_work', 'none', 'There is no new work ready for this teammate.');
}

module.exports = { pickMemberNextWork };
