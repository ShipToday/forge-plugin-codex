'use strict';

// Keep the shared classifier/hash contract in observed-calls.cjs unchanged.
// Codex shell hooks carry program output, not the model-facing exit header;
// only structured status or a matching persisted runtime receipt is evidence.
const shared = require('./observed-calls.cjs');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const { visitJsonl } = require('./token-usage.cjs');

const SHELL = /^(?:Bash|PowerShell|Shell)$/;
const PATCH = /^(?:functions\.)?apply_patch$/;

function object(value) {
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return null; } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// Codex uses 124 for timeouts and for genuine process exits.
function reportableExit(exit) {
  return Number.isInteger(exit) && Math.abs(exit) <= 2147483647 && exit !== 124;
}

function structuredExit(response) {
  if (!response || typeof response !== 'object' || Array.isArray(response)
      || response.isError || response.is_error || response.interrupted || response.backgroundTaskId != null) return null;
  for (const field of ['exit_code', 'exitCode', 'returnCode', 'return_code']) {
    const exit = response[field];
    if (Number.isInteger(exit) && Math.abs(exit) <= 2147483647) {
      return reportableExit(exit) ? exit : null;
    }
  }
  return null;
}

function observationFor(event, now = Date.now()) {
  if (!event || event.hook_event_name === 'PostToolUseFailure') return null;
  if (SHELL.test(event.tool_name || '')) {
    const input = object(event.tool_input);
    let command = input?.command ?? input?.cmd;
    if (Array.isArray(command) && command.every(part => typeof part === 'string')) command = command.join(' ');
    const hash = shared.commandHash(command);
    if (!hash) return null;
    const exit = input?.run_in_background === true ? null : structuredExit(event.tool_response);
    const rollout = savedRollout(event.transcript_path);
    return { id: randomBytes(8).toString('hex'), ts: now, kind: 'shell', hash,
      exit_code: exit, test_runner: shared.isTestRunner(command), codex_exit_verified: exit !== null,
      ...(typeof event.tool_use_id === 'string' && event.tool_use_id.length <= 256
        ? { codex_call_id: event.tool_use_id } : {}),
      ...(rollout ? { codex_rollout: rollout } : {}) };
  }
  if (PATCH.test(event.tool_name || '')) {
    const response = object(event.tool_response);
    if (response?.isError || response?.is_error) return null;
    const input = object(event.tool_input);
    const patch = input?.command ?? input?.input ?? input?.patch ?? event.tool_input;
    if (typeof patch !== 'string' || patch.length > 1024 * 1024) return null;
    const normalized = patch.replace(/\r\n/g, '\n');
    if (!normalized.startsWith('*** Begin Patch\n') || !normalized.trimEnd().endsWith('*** End Patch')) return null;
    const paths = [...normalized.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map(m => m[1].trim());
    return paths.some(shared.isTestFile)
      ? { id: randomBytes(8).toString('hex'), ts: now, kind: 'edit', test_file: true } : null;
  }
  return shared.observationFor(event, now);
}

// This header belongs to the persisted function-call OUTPUT, not to the raw
// stdout in a hook event. Require the whole runtime header before Output:, so
// text printed by a test cannot manufacture a status. Match by call id too.
function rolloutStatus(output) {
  if (typeof output !== 'string') return null;
  output = output.replace(/\r\n/g, '\n');
  const end = output.indexOf('\nOutput:\n');
  if (end < 0) return null;
  const header = output.slice(0, end);
  const match = /^(?:Chunk ID: [\w.-]+\n)?Wall time: \d+(?:\.\d+)? seconds\nProcess (?:exited with code (-?\d+)|running with session ID (\d+))(?:\nOriginal token count: \d+)?$/.exec(header);
  if (!match) return null;
  if (match[2] !== undefined) {
    const processId = Number(match[2]);
    return Number.isSafeInteger(processId) ? { processId } : null;
  }
  const exit = Number(match[1]);
  return Number.isInteger(exit) && Math.abs(exit) <= 2147483647 ? { exit } : null;
}

function rolloutExit(output) {
  const exit = rolloutStatus(output)?.exit;
  return reportableExit(exit) ? exit : null;
}

function savedRollout(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 ? value : null;
}

function completedExit(record) {
  const payload = record?.type === 'event_msg' && record.payload;
  const item = payload?.type === 'item_completed' && payload.item;
  if (item?.type !== 'CommandExecution' || item.source !== 'unified_exec_startup') return null;
  const exit = item.exit_code;
  // Codex uses -1 for unknown, rejected and failed-to-start commands.
  if (!Number.isInteger(exit) || exit === -1 || Math.abs(exit) > 2147483647) return null;
  return item.status === (exit === 0 ? 'completed' : 'failed') ? { id: item.id, exit } : null;
}

function rolloutMatcher(calls) {
  const pending = new Set(calls.map(call => call.codex_call_id));
  const directExits = new Map();
  const itemExits = new Map();
  const processes = new Map();
  const polls = new Map();
  let paginated;

  function remember(exits, id, exit) {
    if (!pending.has(id)) return;
    // null stays sticky: a later agreement cannot undo a conflict.
    exits.set(id, exits.has(id) && exits.get(id) !== exit ? null : exit);
  }

  function visit(record, truncated) {
    if (paginated === undefined) {
      paginated = !truncated && record?.type === 'session_meta' && record.payload?.history_mode === 'paginated';
    }
    if (paginated) {
      const completion = completedExit(record);
      if (completion) remember(itemExits, completion.id, completion.exit);
    }

    const payload = record?.type === 'response_item' && record.payload;
    if (!payload || typeof payload.call_id !== 'string') return;
    const id = payload.call_id;
    if (payload.type === 'function_call' && payload.name === 'write_stdin') {
      const processId = object(payload.arguments)?.session_id;
      if (Number.isSafeInteger(processId) && processes.has(processId)) {
        polls.set(id, { processId, origin: processes.get(processId) });
      }
      return;
    }
    if (payload.type !== 'function_call_output') return;
    const poll = polls.get(id);
    const status = rolloutStatus(payload.output);
    if (!status) return;
    if (poll) {
      if (status.exit === undefined) {
        if (!poll.finished) polls.delete(id);
      } else if (poll.finished || processes.get(poll.processId) === poll.origin) {
        if (!poll.finished) processes.delete(poll.processId);
        poll.finished = true;
        remember(directExits, poll.origin, status.exit);
      }
    } else if (status.processId !== undefined) {
      // A process ID can be reused by a command we did not observe.
      processes.delete(status.processId);
      if (pending.has(id)) processes.set(status.processId, id);
    } else {
      remember(directExits, id, status.exit);
    }
  }

  function exitFor(id, malformed) {
    const direct = directExits.get(id);
    const item = itemExits.get(id);
    if (direct !== undefined) return item !== undefined && direct !== item ? null : direct;
    return malformed ? null : item;
  }

  return { visit, exitFor };
}

function pendingByRollout(state, ownPath) {
  const groups = new Map();
  const calls = Array.isArray(state.observed_calls) ? state.observed_calls : [];
  // The observation log is in recording order, so encounter each file at
  // its newest pending call first.
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i];
    if (call.kind !== 'shell' || call.codex_exit_verified || !call.codex_call_id) continue;
    const saved = savedRollout(call.codex_rollout);
    // A relative path could point to a different file for another agent.
    if (saved && (!path.isAbsolute(saved) || (process.platform === 'win32' && path.parse(saved).root.length <= 1))) continue;
    const file = saved ?? ownPath;
    if (!groups.has(file)) groups.set(file, []);
    groups.get(file).push(call);
  }
  return groups;
}

const MAX_OTHER_ROLLOUTS = 8;
const NEWEST_ROLLOUTS = 4;

function selectRollouts(groups, ownPath, cursor) {
  const others = [...groups.keys()].filter(file => file !== ownPath);
  if (others.length <= MAX_OTHER_ROLLOUTS) return { files: others, cursor: null };
  const newest = others.slice(0, NEWEST_ROLLOUTS);
  const rest = new Set(others.slice(NEWEST_ROLLOUTS));
  // Keep still-waiting files ahead of new arrivals, even if a file that
  // just got a turn has left the pending set.
  const waiting = Array.isArray(cursor) ? cursor.filter(file => rest.delete(file)) : [];
  const rotation = [...waiting, ...rest];
  const slots = MAX_OTHER_ROLLOUTS - NEWEST_ROLLOUTS;
  return { files: [...newest, ...rotation.slice(0, slots)], cursor: rotation.slice(slots) };
}

// Read the exact saved path of each call. Only calls that had no saved
// path can follow the updating hook's transcript lookup.
function collectObservationUpdates(state, ownPath, resolved) {
  const groups = pendingByRollout(state, ownPath);
  const previousCursor = state.codex_rollout_cursor ?? null;
  const { files, cursor } = selectRollouts(groups, ownPath, previousCursor);
  const previousPosition = JSON.stringify(previousCursor);
  const moved = JSON.stringify(cursor) !== previousPosition;
  const verified = new Map();

  function match(calls, read) {
    if (!calls?.length) return;
    const matcher = rolloutMatcher(calls);
    const { malformed } = read(matcher.visit);
    for (const call of calls) {
      const exit = matcher.exitFor(call.codex_call_id, malformed);
      if (reportableExit(exit)) verified.set(call.id, { call, exit });
    }
  }

  if (resolved?.kind === 'codex') {
    match(groups.get(ownPath), visit => {
      for (const record of resolved.records || []) visit(record, resolved.truncated);
      return resolved;
    });
  }
  for (const file of files) {
    try {
      match(groups.get(file), visit => visitJsonl(file, visit));
    } catch { /* continue with the other transcripts */ }
  }

  // Only match observations that survived concurrent writes while we were
  // reading. The callback runs under the state lock and does no file reads.
  return current => {
    const changes = {};
    if (verified.size && Array.isArray(current.observed_calls)) {
      let changed = false;
      const observations = current.observed_calls.map(call => {
        const match = verified.get(call.id);
        if (!match || call.kind !== 'shell' || call.codex_exit_verified
            || call.codex_call_id !== match.call.codex_call_id || call.codex_rollout !== match.call.codex_rollout) return call;
        changed = true;
        return { ...call, exit_code: match.exit, codex_exit_verified: true };
      });
      if (changed) changes.observed_calls = observations;
    }
    if (moved && JSON.stringify(current.codex_rollout_cursor ?? null) === previousPosition) {
      changes.codex_rollout_cursor = cursor;
    }
    return Object.keys(changes).length ? changes : null;
  };
}

function reconcileObservations(state, resolved) {
  return collectObservationUpdates(state, null, resolved)(state);
}

function observationsForUpdate(state) {
  const observed = shared.observationsForUpdate(state);
  if (!observed) return null;
  return {
    // Legacy entries may have guessed an exit from program text. Never promote
    // those guesses just because a newer, independently verified call exists.
    // Server observation IDs are immutable. Withhold pending shells until
    // verified, rather than sending a null exit the server could never upgrade.
    calls: callsForWire(observed.calls),
    supported: observed.calls.some(c => c.kind === 'shell' && verifiedExit(c)),
  };
}

function verifiedExit(call) {
  return call.codex_exit_verified === true && reportableExit(call.exit_code);
}

function callsForWire(calls) {
  return calls.flatMap(call => {
    const { id, ts, kind } = call;
    if (kind === 'shell' && verifiedExit(call)) {
      return [{ id, ts, kind, hash: call.hash, exit_code: call.exit_code, test_runner: call.test_runner }];
    }
    if (kind === 'edit') return [{ id, ts, kind, test_file: call.test_file }];
    if (kind === 'skill') return [{ id, ts, kind, hash: call.hash }];
    return [];
  });
}

module.exports = { observationFor, recordObservation: shared.recordObservation, observationsForUpdate,
  collectObservationUpdates, reconcileObservations, rolloutExit };
