'use strict';

const fs = require('fs');
const { isDeepStrictEqual } = require('util');
const { UUID_RE } = require('./hook-input.cjs');

// Fields that may differ from the frozen payload. The guard refreshes the
// cumulative tokens and attaches earlier unrecorded activity; the agent says
// what was done, in which stage, and what the earlier stretches were.
const OPEN_FIELDS = ['token_usage', 'unrecorded_activity',
  'activity_summary', 'sdlc_stage', 'earlier_activity'];

function matches(state, call, afterRewrite = false) {
  const sent = state.delivered_checkpoint;
  const id = call.state_updates.codex_checkpoint_id;
  if (!UUID_RE.test(String(id || '')) || id !== sent?.id ||
      id !== state.checkpoint_delivery?.id ||
      call.conversation_id !== sent.conversation_id ||
      call.completed_step !== sent.completed_step) return false;
  const incoming = { ...call.state_updates };
  const queued = { ...sent.state_updates };
  // Pre-call validation stays strict: the caller cannot add evidence to the
  // frozen payload. Only the post-call match tolerates the guard's own stamp.
  const open = afterRewrite ? [...OPEN_FIELDS, 'observed_tool_calls', 'observation_supported'] : OPEN_FIELDS;
  for (const field of open) {
    delete incoming[field];
    delete queued[field];
  }
  return isDeepStrictEqual(incoming, queued);
}

function attemptPath(session, id) {
  return `${session.stateFilePath}.${id}.attempt`;
}

// Exclusive creation is the cross-process claim, and it is the ONLY record of
// one: two PreToolUse processes can both read an unattempted receipt, but only
// one can create the file. A mismatch never creates it, so the exact delivered
// payload stays submittable — say so, because the skill otherwise tells the
// model never to retry a denied attempt and the interval would be lost.
function claim(session, call, state = session.read()) {
  if (!matches(state, call)) {
    return 'This does not match the checkpoint currently delivered in this session. ' +
      'Submit the delivered_checkpoint payload exactly as it appears in the session state — ' +
      'conversation_id, completed_step and state_updates unchanged, apart from activity_summary, ' +
      'sdlc_stage and earlier_activity — or submit nothing. ' +
      'Do not change any other field, and do not reconstruct or replay a payload.';
  }
  if (state.checkpoint_delivery.processed_at) {
    return 'This passive checkpoint was already recorded. Do not submit it again.';
  }
  const id = call.state_updates.codex_checkpoint_id;
  try {
    fs.writeFileSync(attemptPath(session, id), new Date().toISOString(),
      { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return null;
  } catch (error) {
    return error.code === 'EEXIST'
      ? 'This passive checkpoint was already attempted. Do not retry an ambiguous submission.'
      : 'Could not persist the passive checkpoint claim. Submission is blocked to prevent duplicate recording.';
  }
}

// The claim file is the proof: a processing receipt is only written for a
// submission that actually passed through the guard.
function attempted(session, state, call) {
  return matches(state, call, true) &&
    fs.existsSync(attemptPath(session, call.state_updates.codex_checkpoint_id));
}

module.exports = { claim, attempted };
