#!/usr/bin/env node

/**
 * token-usage.cjs
 *
 * Per-tool token capture adapters behind one interface. Called from the
 * Stop/SubagentStop hook (stop-observer.cjs) to extract a session's raw,
 * un-weighted token components from the local transcript, piggybacked on the
 * existing checkpoint directive (no new hook, no new directive).
 *
 * Design (architecture decision #3/#4):
 *   - **Raw components only** — input / cache_read / cache_creation (TTL-split
 *     5m+1h) / output + model_name. Never a pre-weighted number; weighting is
 *     applied at read on the server.
 *   - **Per-tool adapters** — Claude Code reads `transcript_path` + per-turn
 *     `message.usage` (+ sub-agent and Workflow agent transcripts); Codex
 *     reads its own and spawned threads' rollouts; Cursor exposes no token usage today → null.
 *   - **Cumulative snapshot** — we re-derive the session total from the whole
 *     transcript each checkpoint. The read side takes latest-per-session, so a
 *     missed checkpoint never under-counts and a re-emitted one never
 *     double-counts (the snapshot is cumulative, not additive).
 *   - **Fail soft** — any parse/IO error returns null and is swallowed by the
 *     caller; token capture must NEVER crash the hook or block the session
 *     (NFR: error handling / observability).
 *
 * Local files only, including a small cache of agent counters for compressed
 * rollouts on older runtimes. No network, no external deps.
 *
 * ── Codex build localization ─────────────────────────────────────────────
 * This copy ships in the Codex plugin. resolveSessionRecords() is FIXED to
 * the Codex adapter, and resolveCodexRolloutPath() locates the session's
 * rollout file from the hook event (Codex's stdin mirrors Claude Code's and
 * passes the rollout as `transcript_path`) or, failing that, by a bounded
 * scan of ~/.codex/sessions keyed on the event's session_id. The Codex adapter
 * also skips context-only token counts when selecting a measured snapshot.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { sessionThreads } = require('./codex-threads.cjs');
const { decompress, compressedMember, cachedAgent, rememberAgent } = require('./codex-compression.cjs');

// Guard against pathological transcripts: cap bytes read per file so a
// runaway log can't add perceptible delay to the checkpoint turn (NFR:
// bounded parsing). 32 MiB covers very long sessions; beyond that we accept a
// slightly stale-but-bounded estimate rather than blocking.
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

/**
 * Accumulate Claude `message.usage` across an array of parsed JSONL records.
 * Mutates and returns `acc`.
 *
 * **Deduplication is mandatory** (empirically validated 2026-06-05). Claude
 * Code writes ONE transcript line per content block, and every line of a single
 * turn repeats the SAME `requestId` / `message.id` carrying IDENTICAL `usage`.
 * A naive per-line sum overcounts 2.5–5× (Anthropic's own guidance: "always
 * deduplicate by ID"). So we GROUP by request, take the per-field MAX within a
 * group (robust to streaming snapshots where usage grows across lines for the
 * same request), THEN sum across distinct requests → the cumulative session
 * total. Records with no request id are each their own group (anon key).
 *
 * Recognizes both the split cache-creation shape
 * (`usage.cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_…`) and
 * the flat `cache_creation_input_tokens` (older transcripts) — flat counts
 * land in `cacheCreationFlat` so the read side can mark them approximate.
 *
 * `session` is the session that made the request. A fork copies the earlier
 * replies into its own transcript and rewrites `sessionId`; Claude Code keeps
 * the original in `requestSessionId` (seen since 2.1.337, absent in 2.1.312).
 * Some older copies kept the original `sessionId` instead.
 */
function groupByRequest(records) {
  const groups = new Map();
  let anon = 0;
  for (const rec of records) {
    const message = rec?.message;
    const usage = message?.usage;
    // Claude emits synthetic assistant messages with placeholder counters.
    if (!usage || message.model === '<synthetic>') continue;
    const cc = usage.cache_creation;
    const hasSplit = isCount(cc?.ephemeral_5m_input_tokens) || isCount(cc?.ephemeral_1h_input_tokens);
    if (!hasSplit && ![usage.input_tokens, usage.cache_read_input_tokens,
      usage.cache_creation_input_tokens, usage.output_tokens].some(isCount)) continue;
    const key = rec.requestId || message.id || `__anon_${anon++}`;
    const g = groups.get(key) ||
      { input: 0, cacheRead: 0, output: 0, cc5m: 0, cc1h: 0, ccFlat: 0, model: null, session: null };
    // Per-field MAX within a request (streaming snapshots grow monotonically).
    g.input = Math.max(g.input, toInt(usage.input_tokens));
    g.cacheRead = Math.max(g.cacheRead, toInt(usage.cache_read_input_tokens));
    g.output = Math.max(g.output, toInt(usage.output_tokens));
    if (hasSplit) {
      g.cc5m = Math.max(g.cc5m, toInt(cc.ephemeral_5m_input_tokens));
      g.cc1h = Math.max(g.cc1h, toInt(cc.ephemeral_1h_input_tokens));
    } else {
      g.ccFlat = Math.max(g.ccFlat, toInt(usage.cache_creation_input_tokens));
    }
    if (message.model) g.model = message.model;
    g.session = rec.requestSessionId || g.session || rec.sessionId || null;
    groups.set(key, g);
  }
  return groups;
}

/**
 * Sum deduped request groups into a single combined accumulator. Last-seen
 * model wins (Map preserves order). Retained for the back-compat combined
 * component fields on the capture result.
 */
function accumulateClaudeUsage(records, acc) {
  for (const g of groupByRequest(records).values()) {
    acc.input += g.input;
    acc.cacheRead += g.cacheRead;
    acc.output += g.output;
    acc.cacheCreation5m += g.cc5m;
    acc.cacheCreation1h += g.cc1h;
    acc.cacheCreationFlat += g.ccFlat;
    if (g.model) acc.modelName = g.model;
  }
  return acc;
}

/**
 * Per-model attribution: bucket deduped request groups into a
 * `Map<model_name, acc>` so a delegated session (e.g. Opus main agent +
 * Sonnet sub-agent) is attributed PER model rather than collapsing to one
 * `model_name`. Each request's tokens belong wholly to its own model; the
 * orchestrator later writes one token_usage row per model so the read side
 * can weight each slice with its own price profile.
 *
 * Requests copied from another session get their own bucket, with that
 * session's id in `sessionId`. The original owns them: the server counts them
 * once whether the original, the fork or several forks report them.
 */
function accumulateClaudeUsageByModel(records, byModelMap, currentSessionId = null) {
  for (const g of groupByRequest(records).values()) {
    const model = g.model || '__unknown__';
    const copiedFrom = currentSessionId && g.session !== currentSessionId ? g.session : null;
    const key = copiedFrom ? `${model} ${copiedFrom}` : model;
    const acc = byModelMap.get(key) || freshAcc();
    acc.input += g.input;
    acc.cacheRead += g.cacheRead;
    acc.output += g.output;
    acc.cacheCreation5m += g.cc5m;
    acc.cacheCreation1h += g.cc1h;
    acc.cacheCreationFlat += g.ccFlat;
    acc.modelName = model === '__unknown__' ? null : model;
    if (copiedFrom) acc.sessionId = copiedFrom;
    byModelMap.set(key, acc);
  }
  return byModelMap;
}

/**
 * Keep an explicit zero when the whole capture measured zero. In a nonzero
 * capture, a zero-only model could turn a truncated real-model delta into $0.
 */
function byModelList(byModelMap) {
  const models = [...byModelMap.values()];
  const modelsWithUsage = models.filter(acc => acc.input || acc.cacheRead
    || acc.cacheCreation5m || acc.cacheCreation1h || acc.cacheCreationFlat || acc.output);
  return modelsWithUsage.length ? modelsWithUsage : models;
}

/**
 * Read a JSONL file and return parsed records plus whether the read was
 * TAIL-TRUNCATED by MAX_TRANSCRIPT_BYTES. Truncation drops the OLDEST
 * records — safe for cumulative token snapshots (the freshest lines carry
 * the totals) but NOT for active-time gap sums, where losing the start of a
 * measurement window silently collapses real activity (review #8). The
 * `truncated` flag lets active-time.cjs fall back to wall-clock when it
 * can't prove window-start coverage.
 */
function visitJsonl(filePath, visit, byteLimit = MAX_TRANSCRIPT_BYTES, fromStart = false) {
  let raw;
  let truncated = false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { truncated: false, malformed: false };
    if (filePath.endsWith('.zst')) {
      raw = decompress(filePath, byteLimit);
      if (!raw) return { truncated: false, malformed: false };
      return visitLines(raw, visit, false);
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const len = Math.min(stat.size, byteLimit);
      truncated = stat.size > byteLimit;
      const buf = Buffer.allocUnsafe(len);
      // Read the TAIL when the file exceeds the cap — recent turns carry the
      // freshest cumulative usage and the active model.
      const position = truncated && !fromStart ? stat.size - len : 0;
      const bytesRead = fs.readSync(fd, buf, 0, len, position);
      raw = buf.toString('utf8', 0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { truncated: false, malformed: false };
  }
  return visitLines(raw, visit, truncated);
}

function visitLines(raw, visit, truncated) {
  let malformed = false;
  for (let start = 0; start < raw.length;) {
    const newline = raw.indexOf('\n', start);
    const end = newline === -1 ? raw.length : newline;
    const line = raw.slice(start, end).trim();
    start = end + 1;
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      // The tail can begin mid-record, and a live append may end mid-record.
      // Neither can supply evidence. Keep complete corrupt lines distinct.
      if (newline !== -1) malformed = true;
      continue;
    }
    visit(record, truncated);
  }
  return { truncated, malformed };
}

function readJsonlEx(filePath) {
  const records = [];
  const status = visitJsonl(filePath, record => records.push(record));
  return { records, ...status };
}

/** Back-compat reader: parsed records only (skips malformed lines). */
function readJsonl(filePath) {
  return readJsonlEx(filePath).records;
}

/** Append every `agent-*.jsonl` in one directory; true if any was truncated. */
function appendAgentRecords(dir, records) {
  let truncated = false;
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith('agent-') || !f.endsWith('.jsonl')) continue;
    const sub = readJsonlEx(path.join(dir, f));
    for (const rec of sub.records) records.push(rec);
    truncated = truncated || sub.truncated;
  }
  return truncated;
}

/**
 * Workflow agents write one level down, in `workflows/<runId>/`. An unreadable
 * run is skipped: it must not cost the session its other records.
 */
function appendWorkflowRecords(subDir, records) {
  const root = path.join(subDir, 'workflows');
  let runs;
  try {
    runs = fs.readdirSync(root);
  } catch {
    return false; // no Workflow run in this session
  }
  let truncated = false;
  for (const run of runs) {
    try {
      truncated = appendAgentRecords(path.join(root, run), records) || truncated;
    } catch {
      // Not a run folder, or unreadable.
    }
  }
  return truncated;
}

/**
 * Collect ALL parsed transcript records for a Claude Code session — the main
 * transcript plus its sub-agent transcripts in `subagents/agent-*.jsonl` and
 * its Workflow agent transcripts in `subagents/workflows/<runId>/agent-*.jsonl`
 * — as a single flat array.
 *
 * The on-disk sub-agent layout is Claude-Code-version-dependent (NFR: "treat
 * the subagents/ path as version-fragile"). Two layouts seen in the wild:
 *   - legacy:  <dir>/subagents/agent-*.jsonl            (sibling of the file)
 *   - current: <dir>/<session-id>/subagents/agent-*.jsonl
 *              (a directory BESIDE the main <session-id>.jsonl, named after
 *               the session — i.e. transcriptPath with `.jsonl` stripped)
 * The old single-path lookup (legacy only) silently dropped ALL delegated/
 * sub-agent records (the multi-model gap). Probe the nested layout first,
 * then the legacy sibling, and use the FIRST that exists so a session's
 * sub-agent files are never read twice.
 *
 * Shared by the token adapter (reads `message.usage`) and the active-time
 * module (reads `timestamp`) so this fragile path logic lives in ONE place.
 *
 * @returns {Array<object>} parsed JSONL records (possibly empty).
 */
function collectClaudeRecordsEx(transcriptPath) {
  if (!transcriptPath) return { records: [], truncated: false };
  const main = readJsonlEx(transcriptPath); // fresh array per call — safe to extend
  const records = main.records;
  let truncated = main.truncated;
  const subDirCandidates = [
    path.join(transcriptPath.replace(/\.jsonl$/i, ''), 'subagents'),
    path.join(path.dirname(transcriptPath), 'subagents'),
  ];
  for (const subDir of subDirCandidates) {
    try {
      if (!fs.existsSync(subDir) || !fs.statSync(subDir).isDirectory()) continue;
      truncated = appendAgentRecords(subDir, records) || truncated;
      truncated = appendWorkflowRecords(subDir, records) || truncated;
      break; // first matching layout wins — don't double-read across layouts
    } catch {
      // Unreadable candidate — try the next; main-agent records stay valid.
    }
  }
  return { records, truncated };
}

/** Back-compat: records only. */
function collectClaudeRecords(transcriptPath) {
  return collectClaudeRecordsEx(transcriptPath).records;
}

/**
 * Claude Code adapter (records-based core) — sum main + sub-agent records
 * into one session total (combined component fields + per-model attribution).
 *
 * @returns {object|null} raw components + modelName, or null when nothing parseable.
 */
function captureClaudeFromRecords(records, currentSessionId = null) {
  if (!records || !records.length) return null;
  const acc = freshAcc();
  const byModelMap = new Map();
  accumulateClaudeUsage(records, acc);                 // combined (back-compat fields)
  accumulateClaudeUsageByModel(records, byModelMap, currentSessionId); // per-model attribution
  if (!byModelMap.size) return null;
  return { ...acc, byModel: byModelList(byModelMap) };
}

/** Path-based wrapper (kept for tests / direct callers). */
function captureClaude(transcriptPath) {
  if (!transcriptPath) return null;
  return captureClaudeFromRecords(collectClaudeRecords(transcriptPath));
}

const CODEX_FIELDS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens'];

function measuredUsage(rec) {
  const tc = extractCodexTokenCount(rec);
  if (!tc || !CODEX_FIELDS.some(key => isCount(tc[key]))) return null;
  // A context estimate can have a positive total but no measured breakdown.
  const lastTotal = (rec.payload || rec).info?.last_token_usage?.total_tokens;
  const context = [tc.total_tokens, lastTotal].some(n => isCount(n) && Number(n) > 0);
  if (context && CODEX_FIELDS.every(key => toInt(tc[key]) === 0)) return null;
  return tc;
}

// Forks can copy entire turns, including turn_context, and rewrite every
// record timestamp at once. Codex UUIDv7 turn IDs retain the original
// creation time in their first 48 bits. A turn older than the child is copied.
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function forkStart(id) {
  let ownTurn = false;
  let first;
  return {
    visit(rec) {
      if (first) return;
      if (rec?.type === 'turn_context' || rec?.payload?.type === 'turn_context') {
        const turn = (rec.payload || rec).turn_id;
        ownTurn = !UUID_V7.test(id) || !UUID_V7.test(turn) ||
          turn.slice(0, 13).toLowerCase() >= id.slice(0, 13).toLowerCase();
      }
      if (ownTurn && measuredUsage(rec)) first = rec;
    },
    get first() { return first; },
  };
}

// The first own cumulative count minus its last call is the inherited
// balance. A later call would also subtract earlier work by this agent.
function forkBaseline(first) {
  const info = (first?.payload || first)?.info;
  const total = info?.total_token_usage;
  const call = info?.last_token_usage;
  if (!total || !call) return null;
  const baseline = {};
  for (const key of CODEX_FIELDS) {
    // Older rollouts can omit cache fields entirely.
    if (key.startsWith('cache') && total[key] == null && call[key] == null) {
      baseline[key] = 0;
      continue;
    }
    if (!isCount(total[key]) || !isCount(call[key]) || Number(total[key]) < Number(call[key])) return null;
    baseline[key] = toInt(total[key]) - toInt(call[key]);
  }
  return baseline;
}

function truncatedBaseline(entry, root, prefixBytes, tail) {
  const cached = cachedAgent(root, entry.file);
  if (cached?.id === entry.id && cached.parent === entry.parent &&
      CODEX_FIELDS.every(k => Number.isSafeInteger(cached.baseline?.[k]) && cached.baseline[k] >= 0)) {
    return cached.baseline;
  }
  const head = forkStart(entry.id);
  visitJsonl(entry.file, head.visit, prefixBytes, true);
  if (head.first) return forkBaseline(head.first);
  // Large copied histories can push the first call well past the prefix.
  // With monotone counters, total == last proves no inherited balance.
  // A positive difference in a tail alone cannot establish the baseline.
  const candidate = forkBaseline(tail.first);
  return candidate && CODEX_FIELDS.every(k => candidate[k] === 0) ? candidate : null;
}

// Token counts are cumulative within one thread. Use the last measured
// breakdown, net of any inherited counters, and its rollout's model.
function captureCodexThread(entry, resolved, limit, root, budget) {
  if (entry.snapshot) return entry.snapshot;
  const prefixBytes = Math.min(1024 * 1024, Math.floor(limit / 4));
  let last = null;
  let modelName = null;
  const start = entry.fork && forkStart(entry.id);
  function visit(rec) {
    const m = extractCodexModel(rec);
    if (m) modelName = m;
    if (start) start.visit(rec);
    const measured = measuredUsage(rec);
    if (measured) last = measured;
  }
  let status = resolved;
  let stamp;
  if (entry.file === resolved.rolloutPath) {
    for (const record of resolved.records) visit(record);
  } else if (entry.file.endsWith('.zst')) {
    const member = compressedMember(root, entry, budget);
    if (!member.raw) return member.snapshot;
    stamp = member.stamp;
    status = visitLines(member.raw, visit, false);
  } else {
    const split = entry.fork && fs.statSync(entry.file).size > limit;
    status = visitJsonl(entry.file, visit, split ? limit - prefixBytes : limit);
  }
  if (!last) return null;
  let baseline;
  if (entry.fork) {
    baseline = status.truncated ? truncatedBaseline(entry, root, prefixBytes, start) : forkBaseline(start.first);
    if (!baseline) return null;
    last = { ...last };
    for (const key of CODEX_FIELDS) {
      const inherited = baseline[key];
      if (toInt(last[key]) < inherited) return null;
      last[key] = toInt(last[key]) - inherited;
    }
  }
  // OpenAI reports `input_tokens` as the TOTAL prompt INCLUDING cached input
  // and cache writes (both ⊆ input, unlike Claude's separate buckets). Store
  // un-cached input only, or read-time weighting double-counts the
  // cache-dominated bulk. Older rollouts carry no write field → 0.
  const totalInput = toInt(last.input_tokens);
  const cached = toInt(last.cached_input_tokens);
  const writes = toInt(last.cache_write_input_tokens);
  const acc = freshAcc();
  acc.input = Math.max(0, totalInput - cached - writes);
  acc.cacheRead = cached;
  // OpenAI has a single write rate, without a TTL split.
  acc.cacheCreation5m = writes;
  // reasoning_output ⊆ output_tokens, so output already includes it — no
  // separate column needed.
  acc.output = toInt(last.output_tokens);
  acc.modelName = modelName;
  rememberAgent(root, entry, acc, stamp, baseline);
  return acc;
}

function codexSessionsRoot() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
}

// A spawned thread has its own cumulative counters. Reuse the calling
// thread's records and discard each other thread's records as we visit it.
function captureCodexSession(resolved) {
  const root = codexSessionsRoot();
  let threads;
  try { threads = sessionThreads(resolved, root); }
  catch { threads = []; }
  if (threads === null) return null; // automatic review
  if (!threads.length) threads.push({ file: resolved.rolloutPath });

  // Reserve a fair tail for every plain member (including its fork probe).
  // Compressed frames need a full decode and share the remaining budget.
  const allowance = 4 * MAX_TRANSCRIPT_BYTES;
  const limit = Math.min(MAX_TRANSCRIPT_BYTES, Math.floor(allowance / Math.max(1, threads.length - 1)));
  const plain = threads.filter(t => t.file !== resolved.rolloutPath && !t.file.endsWith('.zst'));
  const budget = { remaining: allowance - plain.length * limit, perFile: MAX_TRANSCRIPT_BYTES };
  const total = freshAcc();
  const models = new Map();
  for (const entry of threads) {
    const own = entry.file === resolved.rolloutPath;
    let snapshot;
    try {
      snapshot = captureCodexThread(entry, resolved, limit, root, budget);
    } catch { continue; }
    // A short sibling tail may lose the model. An unnamed bucket would
    // duplicate usage that the caller's larger tail already attributed.
    if (!snapshot || (!own && !snapshot.modelName)) continue;
    const model = snapshot.modelName;
    if (!models.has(model)) models.set(model, { ...freshAcc(), modelName: model });
    const bucket = models.get(model);
    for (const key of ['input', 'cacheRead', 'cacheCreation5m', 'output']) {
      bucket[key] += snapshot[key];
      total[key] += snapshot[key];
    }
  }
  if (!models.size) return null;
  total.modelName = models.keys().next().value;
  return { ...total, byModel: byModelList(models) };
}

/** Path-based wrapper (kept for tests / direct callers). */
function captureCodex(rolloutPath) {
  return captureTokenUsageFromResolved(readCodexRollout(rolloutPath));
}

/**
 * Pull the cumulative token usage out of a Codex rollout record. The validated
 * schema (2026-06-05) is `payload.type='token_count'` →
 * `payload.info.total_token_usage.{input_tokens, cached_input_tokens,
 * cache_write_input_tokens, output_tokens, ...}` (the write field arrived
 * later and is absent on older rollouts). Tolerant of a few simpler/nested shapes for forward/
 * backward compat.
 */
function extractCodexTokenCount(rec) {
  if (!rec) return null;
  const payload = rec.payload || rec;
  if (payload && payload.type === 'token_count' && payload.info && payload.info.total_token_usage) {
    return payload.info.total_token_usage;
  }
  // Fallbacks: direct total_token_usage, or a flat token_count object.
  const cand = (payload && payload.total_token_usage) ||
    payload.token_count || rec.token_count || null;
  if (cand && (cand.input_tokens != null || cand.output_tokens != null)) return cand;
  return null;
}

/** Resolve the model from a `turn_context` event (null on pre-Sept-2025 builds). */
function extractCodexModel(rec) {
  if (!rec) return null;
  const payload = rec.payload || rec;
  if (payload) {
    if (payload.turn_context && payload.turn_context.model) return payload.turn_context.model;
    if (payload.type === 'turn_context' && payload.model) return payload.model;
    if (payload.model) return payload.model;
  }
  return rec.model || null;
}

/**
 * ── Codex build localization ─────────────────────────────────────────────
 * Resolve the Codex rollout (session log) for a hook event. Codex's hook
 * stdin mirrors Claude Code's schema, so when a path is present it arrives
 * as `transcript_path` — but it points at the Codex rollout
 * (~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<session-id>.jsonl), never at
 * a Claude transcript. Some events carry no path at all, so fall back to a
 * bounded filename scan of the recent session-date dirs keyed on the
 * event's `session_id` — rollout filenames embed the session id, so the
 * match needs no file reads. Newest day first; within a day the
 * lexicographically last match wins (filenames lead with an ISO timestamp).
 * Sessions can span midnight (the rollout stays in its start-date dir), so
 * today plus the two prior days are probed.
 *
 * @param {object} event - Stop/PreToolUse hook event.
 * @returns {string|null} absolute rollout path, or null when unresolvable.
 */
function resolveCodexRolloutPath(event) {
  const explicit = event.codex_rollout_path || event.rollout_path || event.transcript_path;
  if (explicit) {
    try {
      if (fs.statSync(explicit).isFile()) return explicit;
    } catch {
      // Stale/unreadable path — fall through to the session-id scan.
    }
  }
  const sessionId = event.session_id;
  if (!sessionId) return null;
  try {
    const sessionsRoot = codexSessionsRoot();
    for (let i = 0; i < 3; i++) {
      const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
      const dir = path.join(
        sessionsRoot,
        String(d.getFullYear()),
        String(d.getMonth() + 1).padStart(2, '0'),
        String(d.getDate()).padStart(2, '0')
      );
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue; // no sessions recorded that day
      }
      const match = names
        .filter((f) => f.startsWith('rollout-') && f.endsWith('.jsonl') && f.includes(sessionId))
        .sort()
        .pop();
      if (match) return path.join(dir, match);
    }
  } catch {
    // Unresolvable — capture degrades to null (fail-soft).
  }
  return null;
}

/**
 * Resolve a hook event's session log into parsed records — ONE read shared
 * by token capture AND active-time.
 *
 * Codex build: the host client IS Codex, so the session log is always a
 * rollout-*.jsonl and dispatch is FIXED to the Codex adapter. (The Claude
 * source's client-sniffing ladder would mis-classify Codex's
 * `transcript_path` — which points at the rollout — as a Claude transcript
 * and capture nothing.)
 *
 * `truncated` reports whether the file was tail-truncated by
 * MAX_TRANSCRIPT_BYTES — consumed by active-time's window-coverage guard.
 *
 * @param {object} event - Stop/PreToolUse hook event (or a synthetic one in tests).
 * @returns {{kind: 'codex', records: Array<object>, truncated: boolean}|null}
 */
function resolveSessionRecords(event) {
  try {
    if (!event || typeof event !== 'object') return null;
    const rollout = resolveCodexRolloutPath(event);
    return readCodexRollout(rollout);
  } catch {
    return null; // never throw into a hook
  }
}

function readCodexRollout(rollout) {
  if (!rollout) return null;
  const result = readJsonlEx(rollout);
  return result.records.length ? { kind: 'codex', rolloutPath: rollout, ...result } : null;
}

/**
 * Token components from an ALREADY-resolved session log — the single-read
 * path for callers that also feed the same records to active-time.
 *
 * @param {{kind: string, records: Array<object>}|null} resolved
 * @returns {object|null} `{ input, cacheRead, cacheCreation5m, cacheCreation1h,
 *   cacheCreationFlat, output, modelName, byModel }` or null.
 */
function captureTokenUsageFromResolved(resolved) {
  try {
    if (!resolved) return null;
    return resolved.kind === 'codex'
      ? captureCodexSession(resolved)
      : captureClaudeFromRecords(resolved.records, resolved.sessionId);
  } catch {
    return null; // never throw into the hook
  }
}

/** Single entry point: resolve the event's log, then capture (one read). */
function captureTokenUsage(event) {
  try {
    return captureTokenUsageFromResolved(resolveSessionRecords(event));
  } catch {
    return null; // never throw into the hook
  }
}

function freshAcc() {
  return {
    input: 0, cacheRead: 0, cacheCreation5m: 0, cacheCreation1h: 0,
    cacheCreationFlat: 0, output: 0, modelName: null,
  };
}

function isCount(v) {
  if (typeof v !== 'number' && !(typeof v === 'string' && v.trim())) return false;
  return Number.isFinite(Number(v)) && Number(v) >= 0;
}

function toInt(v) {
  return isCount(v) ? Math.round(Number(v)) : 0;
}

module.exports = {
  captureTokenUsage,
  captureTokenUsageFromResolved,
  resolveSessionRecords,
  resolveCodexRolloutPath,
  readCodexRollout,
  visitJsonl,
  captureClaude,
  captureCodex,
  collectClaudeRecords,
  accumulateClaudeUsage,
  accumulateClaudeUsageByModel,
  // exported for tests
  _readJsonl: readJsonl,
};
