'use strict';

// One line per run launched from a roster pick, so the owner can judge each
// tool and model on real work instead of memory. A line says when, which job,
// which member (if any), the engine, model, effort, time cap, seconds taken,
// and how it ended: landed, failed, stalled, credit out, held (built and
// verified, with a pull request waiting for a person to land it), and who took
// over when it was handed on. Tokens and cost appear only when the tool printed
// them in output we already capture; nothing is guessed.
//
// Writing never throws into the run that called it, and reading only looks
// at the tail of each file, skipping any line that does not parse.

const fs = require('fs');
const path = require('path');

const RUNS_FILE = path.join('.atris', 'state', 'roster_runs.jsonl');
// Rotated logs sit beside the live one, named roster_runs.<UTC stamp to the
// millisecond>-<pid>.jsonl so two writers rotating in the same breath can
// never rename onto each other. The name starts with a digit so the legacy
// roster_runs.1.jsonl still counts and roster_runs.pending.jsonl does not.
const ROTATED_NAME = /^roster_runs\.\d.*\.jsonl$/;
const ROTATED_KEEP = 3;
const ROTATED_READ = 2;
const OUTCOMES = Object.freeze(['landed', 'failed', 'stalled', 'credit out', 'review unavailable', 'held']);
const DEFAULT_DAYS = 7;
const TAIL_BYTES = 512 * 1024;
// Past this size the log is renamed aside before the append, never trimmed:
// rotation moves whole records instead of cutting the oldest ones away.
const RUNS_ROTATE_BYTES = 2 * 1024 * 1024;
const JOB_ALIASES = Object.freeze({ navigator: 'search', executor: 'build', builder: 'build', validator: 'review', reviewer: 'review' });

// The record belongs to the project, not to the scratch checkout a run
// happened in. A fleet build, a mission, or an ask run inside a git worktree
// writes to the main checkout, so the history survives when the worktree is
// reaped and `atris engine roster --runs` reads the same file from either
// place. Same pointer-file lookup the roster and member cards use.
function runsRoot(root = process.cwd()) {
  const { mainCheckoutRoot } = require('./engine-registry');
  const main = mainCheckoutRoot(root);
  return main && fs.existsSync(main) ? main : root;
}

function rosterRunsPath(root = process.cwd()) {
  return path.join(runsRoot(root), RUNS_FILE);
}

// Rotated logs, oldest name first; the stamp in each name makes name order
// the order they were renamed in.
function rotatedRunsPaths(root = process.cwd()) {
  const dir = path.dirname(rosterRunsPath(root));
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => ROTATED_NAME.test(name)).sort().map((name) => path.join(dir, name));
}

function nowMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'function') return nowMs(now());
  const value = Number(now);
  return Number.isFinite(value) && now !== null && now !== undefined ? value : Date.now();
}

function clean(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

// "executor", "small-build", and "Small Build" all read as the job's name.
function jobName(value) {
  const text = clean(value).toLowerCase().replace(/[-_]+/g, ' ');
  return JOB_ALIASES[text] || text;
}

function wholeNumber(value) {
  const number = Number(String(value == null ? '' : value).replace(/,/g, ''));
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

function usageTotal(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const parts = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
    .map((key) => wholeNumber(usage[key]))
    .filter((value) => value !== null);
  return parts.length ? parts.reduce((sum, value) => sum + value, 0) : null;
}

// Split token usage so KV cache hit rate and reasoning/thinking burn are visible
// per run without changing the combined `tokens` total existing callers expect.
function usageBreakdown(usage) {
  if (!usage || typeof usage !== 'object') return {};
  const out = {};
  const input = wholeNumber(usage.input_tokens !== undefined ? usage.input_tokens : usage.prompt_tokens);
  const output = wholeNumber(usage.output_tokens !== undefined ? usage.output_tokens : usage.completion_tokens);
  const thinkingRaw = usage.thinking_tokens !== undefined ? usage.thinking_tokens
    : usage.reasoning_tokens !== undefined ? usage.reasoning_tokens
      : usage.thoughts_token_count !== undefined ? usage.thoughts_token_count
        : usage.output_tokens_details && usage.output_tokens_details.reasoning_tokens !== undefined ? usage.output_tokens_details.reasoning_tokens
          : usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens !== undefined ? usage.completion_tokens_details.reasoning_tokens
            : null;
  const thinking = wholeNumber(thinkingRaw);
  const cacheReadRaw = usage.cache_read_input_tokens !== undefined ? usage.cache_read_input_tokens
    : usage.cached_input_tokens !== undefined ? usage.cached_input_tokens
      : usage.input_tokens_details && usage.input_tokens_details.cached_tokens !== undefined ? usage.input_tokens_details.cached_tokens
        : usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens !== undefined ? usage.prompt_tokens_details.cached_tokens
          : null;
  const cacheRead = wholeNumber(cacheReadRaw);
  const cacheWrite = wholeNumber(usage.cache_creation_input_tokens);
  if (input !== null) out.input_tokens = input;
  if (output !== null) out.output_tokens = output;
  if (thinking !== null) out.thinking_tokens = thinking;
  if (cacheRead !== null) out.cache_read_tokens = cacheRead;
  if (cacheWrite !== null) out.cache_write_tokens = cacheWrite;
  const totalIn = (input || 0) + (cacheRead || 0) + (cacheWrite || 0);
  if (cacheRead !== null && totalIn > 0) {
    out.cache_hit_pct = Math.round((100 * cacheRead) / totalIn);
  }
  if (thinking !== null && (output || 0) + thinking > 0) {
    out.thinking_pct = Math.round((100 * thinking) / ((output || 0) + thinking));
  }
  return out;
}

// The model that did the work, from claude's result modelUsage, which is
// keyed by the model id that ran. A run can touch a small helper model too,
// so the one that cost the most (then wrote the most) is the one that ran.
function modelThatRan(modelUsage) {
  if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return '';
  let best = null;
  for (const [id, used] of Object.entries(modelUsage)) {
    const name = clean(id);
    if (!name) continue;
    const cost = Number(used && used.costUSD) || 0;
    const out = Number(used && used.outputTokens) || 0;
    if (!best || cost > best.cost || (cost === best.cost && out > best.out)) best = { name, cost, out };
  }
  return best ? best.name : '';
}

// Tokens and cost the tool itself reported, or nothing. Claude's json result
// carries usage and total_cost_usd and, in modelUsage, the model that ran;
// codex prints "tokens used" and the count.
function parseRunUsage({ usage = null, cost_usd = null, model_usage = null, stdout = '', stderr = '' } = {}) {
  const found = {};
  const direct = usageTotal(usage);
  if (direct !== null) {
    found.tokens = direct;
    Object.assign(found, usageBreakdown(usage));
  }
  if (typeof cost_usd === 'number' && Number.isFinite(cost_usd)) found.cost_usd = cost_usd;
  const ran = modelThatRan(model_usage);
  if (ran) found.model_ran = ran;
  const text = `${String(stdout || '')}\n${String(stderr || '')}`;
  if (found.tokens === undefined) {
    for (const line of text.split(/\r?\n/).reverse()) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{') || !trimmed.includes('"usage"')) continue;
      try {
        const event = JSON.parse(trimmed);
        const tokens = usageTotal(event && event.usage);
        if (tokens === null) continue;
        found.tokens = tokens;
        Object.assign(found, usageBreakdown(event.usage));
        if (found.cost_usd === undefined && typeof event.total_cost_usd === 'number') found.cost_usd = event.total_cost_usd;
        break;
      } catch {}
    }
  }
  if (found.tokens === undefined) {
    const codex = /tokens used[:\s]*([\d,]+)/gi;
    let match;
    let last = null;
    while ((match = codex.exec(text))) last = match[1];
    const tokens = wholeNumber(last);
    if (last && tokens !== null) found.tokens = tokens;
  }
  return found;
}

// A run that did not land always says why in one plain line when it is shown
// with --json. Writers that know the cause pass it as `detail`; this is the
// fallback for a failed, stalled or credit-out run that has none. It is not
// stored, so the log can still tell a real reason from the filler. A landed
// run needs no reason. A held run is not a miss: it says what it waits for.
function runReason(run) {
  if (!run || run.outcome === 'landed') return '';
  const given = clean(run.detail);
  if (given) return given.slice(0, 240);
  if (run.outcome === 'stalled') return 'it did not finish in time';
  if (run.outcome === 'credit out') return 'the engine hit its usage limit';
  if (run.outcome === 'review unavailable') return 'the second review was unavailable';
  if (run.outcome === 'held') return 'waiting for a person to land it';
  return 'it failed and the tool gave no reason';
}

// One normalized line. Empty fields stay out so a line only says what we know.
// `model` is the model that ran when the tool said so (`model_ran`), and the
// model that was asked for stays as `requested_model` when the two differ.
function normalizeRun(input = {}, { now } = {}) {
  const outcome = OUTCOMES.includes(input.outcome) ? input.outcome : 'failed';
  const record = {
    at: clean(input.at) || new Date(nowMs(now)).toISOString(),
    job: jobName(input.job) || 'build',
    engine: clean(input.engine) || 'unknown',
    outcome,
  };
  const asked = clean(input.model);
  const ran = clean(input.model_ran);
  const optional = {
    member: clean(input.member),
    model: ran || asked,
    requested_model: ran && asked && ran.toLowerCase() !== asked.toLowerCase() ? asked : '',
    effort: clean(input.effort),
    task: clean(input.task),
    detail: clean(input.detail).slice(0, 240),
    handed_over_to: clean(input.handed_over_to),
    source: clean(input.source),
    prep: clean(input.prep).slice(0, 160),
  };
  for (const [key, value] of Object.entries(optional)) if (value) record[key] = value;
  if (input.dispatch_id) {
    record.dispatch_id = clean(input.dispatch_id);
    record.requested = input.requested;
    record.effective = input.effective;
    record.observed = input.observed || {};
    record.settings_drift = input.settings_drift ?? null;
    record.exit_code = input.exit_code;
  }
  const cap = wholeNumber(input.max_seconds);
  if (cap) record.max_seconds = cap;
  const seconds = Number(input.seconds);
  if (Number.isFinite(seconds) && seconds >= 0) record.seconds = Math.round(seconds);
  const tokens = wholeNumber(input.tokens);
  if (input.tokens !== undefined && input.tokens !== null && tokens !== null) record.tokens = tokens;
  if (typeof input.cost_usd === 'number' && Number.isFinite(input.cost_usd)) record.cost_usd = input.cost_usd;
  for (const key of ['brief_lines', 'brief_bytes', 'input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cache_hit_pct', 'thinking_pct']) {
    const value = wholeNumber(input[key]);
    if (input[key] !== undefined && input[key] !== null && value !== null) record[key] = value;
  }
  return record;
}

// Past the cap, the log moves aside under a fresh stamped name, so a second
// writer rotating in the same breath adds a file instead of replacing one.
// A rename that fails, including ENOENT when another writer got there
// first, deletes nothing: the append still lands in the live log. Only
// after a rename lands are rotated files past the newest few removed.
function rotateRunsFile(root, file, options = {}) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return;
  }
  if (size < RUNS_ROTATE_BYTES) return;
  const dir = path.dirname(file);
  const stamp = new Date(nowMs(options.now)).toISOString().replace(/[-:]/g, '');
  let rotated = path.join(dir, `roster_runs.${stamp}-${process.pid}.jsonl`);
  for (let attempt = 1; fs.existsSync(rotated); attempt += 1) {
    rotated = path.join(dir, `roster_runs.${stamp}-${process.pid}-${attempt}.jsonl`);
  }
  try {
    fs.renameSync(file, rotated);
  } catch {
    return;
  }
  const rotatedFiles = rotatedRunsPaths(root);
  for (const old of rotatedFiles.slice(0, Math.max(0, rotatedFiles.length - ROTATED_KEEP))) {
    try { fs.rmSync(old, { force: true }); } catch {}
  }
}

// One whole line per call, no lock. Before the append, a log at the cap
// rotates aside so every record stays readable, and recording never throws
// into the run that made it.
function appendRosterRun(root = process.cwd(), input = {}, options = {}) {
  try {
    const record = normalizeRun(input, options);
    const file = rosterRunsPath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotateRunsFile(root, file, options);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  } catch {
    return null;
  }
}

// Several attempts at one job, oldest first. Each attempt that was followed by
// another names who took over.
function appendRosterAttempts(root, attempts = [], shared = {}, options = {}) {
  const list = (attempts || []).filter(Boolean);
  return list.map((attempt, index) => appendRosterRun(root, {
    ...shared,
    ...attempt,
    ...(index + 1 < list.length && list[index + 1].engine ? { handed_over_to: list[index + 1].engine } : {}),
  }, options));
}

// The last few hundred KB only: the file grows forever and the roster view
// never needs more than recent days.
function readTail(file, bytes = TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

const TEXT_FIELDS = Object.freeze(['at', 'job', 'engine', 'outcome', 'member', 'model', 'requested_model', 'effort', 'task', 'detail', 'handed_over_to', 'source', 'prep']);
const NUMBER_FIELDS = Object.freeze(['max_seconds', 'seconds', 'tokens', 'cost_usd', 'brief_lines', 'brief_bytes', 'input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cache_hit_pct', 'thinking_pct']);

// A line as read back, with every known field its expected type: text
// trimmed or dropped, numbers finite or dropped ("0.42" reads as 0.42), so a
// hand-edited line can never break the views.
function readableRun(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (TEXT_FIELDS.includes(key)) {
      if (typeof value !== 'string') continue;
      const text = value.trim();
      if (text) out[key] = text;
    } else if (NUMBER_FIELDS.includes(key)) {
      const number = typeof value === 'number' ? value
        : typeof value === 'string' && value.trim() ? Number(value.trim())
          : NaN;
      if (Number.isFinite(number) && number >= 0) out[key] = number;
    }
  }
  return out;
}

// Runs from the last `days` days, oldest first, read from the last
// `tailBytes` of each file. A missing file or a bad line is never an error.
function readRosterRuns(root = process.cwd(), { now, days = DEFAULT_DAYS, tailBytes = TAIL_BYTES } = {}) {
  const since = nowMs(now) - Math.max(0, Number(days) || DEFAULT_DAYS) * 86400000;
  const rows = [];
  const bytes = Number(tailBytes) > 0 ? Number(tailBytes) : TAIL_BYTES;
  // The newest rotated files hold the older records. A read that races a
  // rotation can miss a file for that one read; the next read sees it, and
  // these records only feed suggestions and ranking, so a miss costs
  // nothing.
  for (const file of [...rotatedRunsPaths(root).slice(-ROTATED_READ), rosterRunsPath(root)]) {
    for (const line of readTail(file, bytes).split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      row = readableRun(row);
      if (!row.engine || !OUTCOMES.includes(row.outcome)) continue;
      const at = Date.parse(row.at);
      if (!Number.isFinite(at) || at < since) continue;
      rows.push(row);
    }
  }
  return rows;
}

function median(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function durationText(seconds) {
  const value = Math.round(Number(seconds) || 0);
  if (value < 60) return `${value}s`;
  if (value < 3600) return `${Math.round(value / 60)} min`;
  const hours = Math.floor(value / 3600);
  const minutes = Math.round((value % 3600) / 60);
  return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
}

// The runs that belong to one worker on one job. A worker with a pinned model
// counts only runs on that model, whether it ran or was asked for; with no
// pin, every run of the engine counts. When `effort` is passed, only runs at
// that effort match (so `opus low` and `opus high` stay separate).
function workerRuns(runs, { job, engine, model = '', effort = '' } = {}) {
  const wantJob = jobName(job);
  const wantEngine = clean(engine);
  const wantModel = clean(model).toLowerCase();
  const wantEffort = clean(effort).toLowerCase();
  return (runs || []).filter((run) => jobName(run.job) === wantJob
    && run.engine === wantEngine
    && (!wantModel || [run.model, run.requested_model].some((name) => clean(name).toLowerCase() === wantModel))
    && (!wantEffort || clean(run.effort).toLowerCase() === wantEffort));
}

// "last 7 days: 9 runs, 7 landed, 1 stalled, 1 failed, median 11 min", or
// null when there are no runs. A held run counts as a run and as neither a
// landing nor a miss.
function summarizeRuns(runs, { days = DEFAULT_DAYS } = {}) {
  const list = runs || [];
  if (!list.length) return null;
  const count = (outcome) => list.filter((run) => run.outcome === outcome).length;
  const summary = {
    days,
    runs: list.length,
    landed: count('landed'),
    failed: count('failed'),
    stalled: count('stalled'),
    credit_out: count('credit out'),
    handed_over: list.filter((run) => run.handed_over_to).length,
    median_seconds: median(list.map((run) => Number(run.seconds)).filter((value) => value >= 0)),
  };
  const reviewUnavailable = count('review unavailable');
  if (reviewUnavailable) summary.review_unavailable = reviewUnavailable;
  const held = count('held');
  if (held) summary.held = held;
  const tokens = list.map((run) => run.tokens).filter((value) => Number.isFinite(value));
  if (tokens.length) summary.tokens = tokens.reduce((sum, value) => sum + value, 0);
  const parts = [`${summary.runs} run${summary.runs === 1 ? '' : 's'}`];
  if (summary.landed) parts.push(`${summary.landed} landed`);
  if (summary.stalled) parts.push(`${summary.stalled} stalled`);
  if (summary.failed) parts.push(`${summary.failed} failed`);
  if (summary.review_unavailable) parts.push(`${summary.review_unavailable} review unavailable`);
  if (summary.held) parts.push(`${summary.held} waiting for a person to land`);
  if (summary.credit_out) parts.push(`${summary.credit_out} credit out`);
  if (summary.median_seconds !== null) parts.push(`median ${durationText(summary.median_seconds)}`);
  summary.text = `last ${days} day${days === 1 ? '' : 's'}: ${parts.join(', ')}`;
  return summary;
}

function clockText(at) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return String(at || '');
  const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toLowerCase();
  return `${day} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function briefSizeText(bytes) {
  const value = Number(bytes) || 0;
  return value < 1024 ? `${value} bytes` : `${(value / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
}

function outcomeText(run) {
  let text = run.outcome;
  if (run.detail && run.detail !== run.outcome) text = run.outcome === 'stalled' && /^stalled\b/.test(run.detail) ? run.detail : `${run.outcome}, ${run.detail}`;
  if (run.handed_over_to) text += `, handed over to ${run.handed_over_to}`;
  if (run.prep) text += `, ${run.prep}${run.brief_bytes ? ` (${briefSizeText(run.brief_bytes)} brief)` : ''}`;
  return text;
}

// One plain line per attempt.
function renderRunLine(run) {
  const worker = [run.engine, run.model, run.effort].filter(Boolean).join(' ');
  const facts = [
    run.seconds !== undefined ? durationText(run.seconds) : '',
    run.max_seconds ? `cap ${durationText(run.max_seconds)}` : '',
    run.tokens !== undefined ? `${run.tokens.toLocaleString('en-US')} tokens` : '',
    run.cost_usd !== undefined ? `$${run.cost_usd.toFixed(2)}` : '',
  ].filter(Boolean).join(', ');
  const who = [run.job, run.member ? `for ${run.member}` : '', run.task].filter(Boolean).join(' ');
  return `${clockText(run.at)}  ${who}: ${worker}${facts ? ` (${facts})` : ''}, ${outcomeText(run)}`;
}

// The run as `--json` shows it: always a `model` key (null when the run rode
// the tool's own default, which atris could not read, with a note saying so)
// and, for a run that did not land, a one-line reason.
function runView(run) {
  const reason = runReason(run);
  return {
    ...run,
    model: run.model || null,
    ...(run.model ? {} : { model_note: 'the tool picked its own model; it was not recorded' }),
    ...(reason ? { reason } : {}),
  };
}

// Newest first, at most `limit`, optionally one job only.
function recentRuns(runs, { job = '', limit = 20 } = {}) {
  const wantJob = job ? jobName(job) : '';
  return (runs || [])
    .filter((run) => !wantJob || jobName(run.job) === wantJob)
    .map((run, index) => ({ run, index }))
    .sort((a, b) => (Date.parse(b.run.at) - Date.parse(a.run.at)) || (b.index - a.index))
    .slice(0, limit)
    .map(({ run }) => run);
}

module.exports = {
  OUTCOMES,
  DEFAULT_DAYS,
  RUNS_ROTATE_BYTES,
  rosterRunsPath,
  rotatedRunsPaths,
  jobName,
  parseRunUsage,
  appendRosterRun,
  appendRosterAttempts,
  readRosterRuns,
  workerRuns,
  summarizeRuns,
  renderRunLine,
  recentRuns,
  runView,
};
