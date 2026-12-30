#!/usr/bin/env node
'use strict';

// Codex-only delivery helpers. No network, no model turn, no implicit consent.
const path = require('path');
const sessionStateModule = require('./session-state.cjs');
// Queued ids are always randomUUID() from stop-observer.cjs; anything else is
// dropped, never delivered.
const { UUID_RE } = require('./hook-input.cjs');
const CHECKPOINT_INTERVAL = 8;
// The client decides only SDLC relevance. Every outcome (link, create, ad-hoc,
// snooze, dismiss) is settled inside observe_session, by the user's answer or,
// when the org has the ticket question turned off, without asking, so there is
// no client-side `defer` or `sleep`.
const DISPOSITIONS = ['observe', 'skip'];
// Arguments that reach the acknowledge command are validated first.
const SAFE_ARG_RE = /^[A-Za-z0-9._-]{1,128}$/;

function additionalContext(text) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } });
}

function oneLine(text, max = 200) {
  return String(text || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// The complete receipt command, built here from validated values so the model
// never assembles it from file contents. Only the final token is for the model.
function acknowledgeCommand(sessionId, id) {
  if (!SAFE_ARG_RE.test(String(sessionId || '')) || !UUID_RE.test(String(id || ''))) return null;
  return `node "${path.join(__dirname, 'passive-observation.cjs')}" acknowledge ${sessionId} ${id} <${DISPOSITIONS.join('|')}>`;
}

// More unsent stretches than this means a server that keeps refusing them, so
// asking for a line each would only make every checkpoint longer.
const MAX_EARLIER_LINES = 10;

/** Asks for a line per measured stretch the guard will attach to this checkpoint. */
function earlierActivityRequest(state) {
  const pending = Array.isArray(state.unrecorded_activity) ? state.unrecorded_activity : [];
  if (!pending.length || pending.length > MAX_EARLIER_LINES) return '';
  return `Also add earlier_activity: an array with one such line for each of these earlier stretches of work, in this order. ` +
    `Each one ended when a Forge run started in this session: ` +
    `${pending.map((item) => `${item.start} to ${item.end}`).join('; ')}. ` +
    `Leave earlier_activity out if you can't tell what was done in each one; never guess. `;
}

/**
 * Asks what was done in the stretch this checkpoint measured. It is delivered
 * at a later prompt, and other work can come in between, so the stretch is
 * named and anything after it is ruled out. A Forge run records its own steps.
 */
function workDoneRequest(pending) {
  const { start, end } = pending.state_updates.activity_window || {};
  const stretch = start && end ? `, from ${start} to ${end}` : '';
  return `Before calling, add activity_summary to its state_updates: one short line on what was done since the last checkpoint` +
    `${stretch} and before this prompt, e.g. "Fixed the login retry". Describe the work; never name people or customers. ` +
    `Leave out Forge runs, which are recorded separately, and anything done after that stretch. ` +
    `Leave activity_summary out if nothing was done or you can't tell. ` +
    `Set sdlc_stage to the stage of that work: planning, design, development, testing, deployment, maintenance or other; ` +
    `if you can't tell, keep it as delivered. `;
}

// Returns developer-context TEXT for this prompt, or ''. prompt-router.cjs
// wraps it once as additionalContext.
function deliver(session, state, event) {
  const at = new Date().toISOString();
  if (state.active_workflow || state.pending_checkpoint) return '';
  if (event.turn_id && state.last_passive_prompt_turn === event.turn_id) return '';
  // A Forge clarification (start_workflow returned without a conversation) is
  // being answered on the very next prompt. workflow-tracker.cjs stamps the
  // turn; the window is one prompt wide by construction, so nothing has to
  // clear it. (observer_blocked cannot carry this: prompt-router re-arms it
  // before delivery runs.)
  if (state.clarification_at_turn != null && (state.turn_count || 0) - state.clarification_at_turn <= 1) return '';
  if (state.passive_checkpoint_due) {
    const pending = state.passive_checkpoint_due;
    if (!UUID_RE.test(String(pending.id || ''))) { session.write({ passive_checkpoint_due: null }); return ''; }
    // Upgrade an undelivered legacy queue safely; already-delivered id-less
    // payloads are rejected by the guard because they cannot prove identity.
    pending.state_updates = { ...pending.state_updates, codex_checkpoint_id: pending.id };
    session.write({ passive_checkpoint_due: null, delivered_checkpoint: pending,
      last_passive_prompt_turn: event.turn_id || null,
      skills_flushed_at_turn: pending.skills_through,
      checkpoint_delivery: { id: pending.id, at, processed_at: null } });
    return `FORGE PASSIVE CHECKPOINT: Read the existing forge-autopilot skill's ` +
      `Codex passive delivery instructions. Session state: ${JSON.stringify(session.stateFilePath)}. ` +
      `Process delivered_checkpoint ${pending.id} once in this active turn; preserve the user's substantive final answer. ` +
      `${workDoneRequest(pending)}${earlierActivityRequest(state)}` +
      `Send every other field exactly as delivered.`;
  }
  if (state.status === 'dismissed' || state.status === 'linked' || state.status === 'logged' || state.forge_observation_enabled === false) {
    if (state.observation_due) session.write({ observation_due: null });
    return '';
  }
  const due = state.observation_due;
  // A snoozed session is checked against its wake condition on every prompt
  // (as in the Claude Code plugin); the eight-turn re-offer queued by stop-observer.cjs
  // takes precedence on the prompt it lands on. The condition is the user's own
  // words, so it is quoted as one bounded line and reads as data. This hook
  // cannot tell a wake-up from a request the user is making of Forge right now
  // (it never reads the message), so the directive leaves that to the model: a
  // request to (resume) tracking IS the wake-up, and any other Forge request
  // comes first. Not after a decline: the ticket question is asked at most once a
  // session, and a wake check would have the model bring it back on its own
  // judgment. Asking Forge to track the session still routes to the observer.
  if (state.status === 'snoozed' && !due && state.wake_condition && !state.declined_once) {
    return `FORGE ROUTING: The ticket offer in this session is snoozed. Wake condition: ` +
      `${JSON.stringify(oneLine(state.wake_condition))}. To wake, invoke the "forge-autopilot" skill via the ` +
      `Skill tool with the input "observe session — start the observe_session workflow for work outside a workflow" ` +
      `after completing the user's request. Wake if the user's current message asks Forge to track, or resume ` +
      `tracking, this session. If it asks Forge for something else, handle that request and skip this check — ` +
      `their request comes first, and the ticket offer can wait for a later turn. Otherwise wake only if the ` +
      `message clearly satisfies the wake condition. If not, continue normally and do NOT mention this check ` +
      `to the user.`;
  }
  if (!due) return '';
  if (!UUID_RE.test(String(due.id || ''))) { session.write({ observation_due: null }); return ''; }
  session.write({ observation_due: null, delivered_observation: due,
    observer_fired: true, observer_blocked: true, last_observer_turn: state.turn_count,
    last_passive_prompt_turn: event.turn_id || null,
    observation_delivery: { id: due.id, at, processed_at: null, disposition: null } });
  // Only the host's own session id addresses this session's state file. A
  // generated fallback id would name a different file, so the receipt would
  // silently go nowhere: offer no command rather than one that cannot work.
  const command = acknowledgeCommand(event.session_id, due.id);
  return `FORGE PASSIVE OBSERVATION: Read the existing forge-autopilot skill's ` +
    `Codex passive delivery instructions. Session state: ${JSON.stringify(session.stateFilePath)}. ` +
    `Evaluate delivered_observation ${due.id} once in this active turn; preserve the user's substantive final answer. ` +
    `Decide only whether this session contains project-related SDLC work. If it does, you MUST start the ` +
    `observe_session workflow after completing the user's request; it decides the outcome (a ticket or no ticket) ` +
    `and whether to ask the user. Do not pick an outcome or put the offer off yourself. ` +
    (command
      ? `Record your evaluation by running exactly this command, replacing only the final token: ${command}`
      : `No receipt command is available for this session; do not construct one.`);
}

// A local evaluation receipt distinguishes delivered context from context the
// model actually processed. It neither logs work remotely nor grants consent.
function acknowledge(sessionId, id, disposition) {
  if (!SAFE_ARG_RE.test(String(sessionId || '')) || !UUID_RE.test(String(id || '')) ||
      !DISPOSITIONS.includes(disposition)) return false;
  const session = sessionStateModule.forSession(sessionId);
  const state = session.read();
  if (state.observation_delivery?.id !== id || state.observation_delivery.processed_at) return false;
  // Both dispositions keep the fire-once latch: the offer was evaluated, and a
  // snoozed session stays on its own wake schedule.
  session.write({ observation_delivery: { ...state.observation_delivery,
    processed_at: new Date().toISOString(), disposition } });
  return true;
}

if (require.main === module) {
  if (process.argv[2] !== 'acknowledge' || !acknowledge(...process.argv.slice(3))) process.exitCode = 1;
}
module.exports = { CHECKPOINT_INTERVAL, additionalContext, deliver, acknowledge, acknowledgeCommand };
