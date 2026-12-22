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
 * Pure-ish: only reads local files. No network, no external deps.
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
      { input: 0, cacheRead: 0, output: 0, cc5m: 0, cc1h: 0, ccFlat: 0, model: null };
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
 */
function accumulateClaudeUsageByModel(records, byModelMap) {
  for (const g of groupByRequest(records).values()) {
    const model = g.model || '__unknown__';
    const acc = byModelMap.get(model) || freshAcc();
    acc.input += g.input;
    acc.cacheRead += g.cacheRead;
    acc.output += g.output;
    acc.cacheCreation5m += g.cc5m;
    acc.cacheCreation1h += g.cc1h;
    acc.cacheCreationFlat += g.ccFlat;
    acc.modelName = model === '__unknown__' ? null : model;
    byModelMap.set(model, acc);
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
function visitJsonl(filePath, visit, byteLimit = MAX_TRANSCRIPT_BYTES) {
  let raw;
  let truncated = false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { truncated: false, malformed: false };
    const fd = fs.openSync(filePath, 'r');
    try {
      const len = Math.min(stat.size, byteLimit);
      truncated = stat.size > byteLimit;
      const buf = Buffer.allocUnsafe(len);
      // Read the TAIL when the file exceeds the cap — recent turns carry the
      // freshest cumulative usage and the active model.
      const position = truncated ? stat.size - len : 0;
      const bytesRead = fs.readSync(fd, buf, 0, len, position);
      raw = buf.toString('utf8', 0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { truncated: false, malformed: false };
  }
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
function captureClaudeFromRecords(records) {
  if (!records || !records.length) return null;
  const acc = freshAcc();
  const byModelMap = new Map();
  accumulateClaudeUsage(records, acc);                 // combined (back-compat fields)
  accumulateClaudeUsageByModel(records, byModelMap);   // per-model attribution
  if (!byModelMap.size) return null;
  return { ...acc, byModel: byModelList(byModelMap) };
}

/** Path-based wrapper (kept for tests / direct callers). */
function captureClaude(transcriptPath) {
  if (!transcriptPath) return null;
  return captureClaudeFromRecords(collectClaudeRecords(transcriptPath));
}

/**
 * One Codex thread, from already parsed records or a bounded file visitor. `token_count`
 * events are CUMULATIVE, so we take the LAST event rather than summing.
 * OpenAI reports `input` as the grand total INCLUDING cached input AND cache
 * writes (both ⊆ input), so the un-cached input is `input - cached - writes`.
 * Writes (`cache_write_input_tokens`, rollouts since openai/codex#33454,
 * 2026-07) land in `cacheCreation5m`: OpenAI has one write rate and no TTL
 * split, and the server price sheet carries that rate in both columns.
 *
 * @returns {object|null}
 */
function captureCodexThread(read) {
  let last = null;
  let modelName = null;
  read(rec => {
    const m = extractCodexModel(rec);
    if (m) modelName = m;

    const tc = extractCodexTokenCount(rec);
    if (!tc) return;
    const counts = [tc.input_tokens, tc.cached_input_tokens, tc.cache_write_input_tokens, tc.output_tokens];
    if (!counts.some(isCount)) return;

    // Context-limit markers and local context estimates can carry only a
    // positive token total. Keep the previous measured breakdown in that case.
    const lastTotal = (rec.payload || rec).info?.last_token_usage?.total_tokens;
    const hasContextTotal = [tc.total_tokens, lastTotal].some(total => isCount(total) && Number(total) > 0);
    if (hasContextTotal && counts.every(count => toInt(count) === 0)) return;

    last = tc;
  });
  if (!last) return null;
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
  acc.cacheCreation5m = writes;
  // reasoning_output ⊆ output_tokens, so output already includes it — no
  // separate column needed.
  acc.output = toInt(last.output_tokens);
  acc.modelName = modelName;
  return acc;
}

function codexSessionsRoot() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
}

// A spawned thread has its own cumulative counters. Reuse the calling
// thread's records and discard each other thread's records as we visit it.
function captureCodexSession(resolved) {
  const own = captureCodexThread(visit => resolved.records.forEach(visit));
  let files;
  try { files = sessionThreads(resolved, codexSessionsRoot()); }
  catch { files = []; }
  if (files === null) return null; // automatic review
  if (files.length < 2) return own && { ...own, byModel: [own] };

  // Bound extra reads even for a large fan-out. Each additional thread gets
  // a tail, so one large log cannot consume the whole 128 MiB allowance.
  const tailBytes = Math.min(MAX_TRANSCRIPT_BYTES, Math.floor(4 * MAX_TRANSCRIPT_BYTES / (files.length - 1)));
  const total = freshAcc();
  const models = new Map();
  for (const file of files) {
    let snapshot;
    try {
      snapshot = file === resolved.rolloutPath ? own
        : captureCodexThread(visit => visitJsonl(file, visit, tailBytes));
    } catch { continue; }
    if (!snapshot) continue;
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
      : captureClaudeFromRecords(resolved.records);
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
