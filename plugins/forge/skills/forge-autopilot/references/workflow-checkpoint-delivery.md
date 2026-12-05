# Workflow checkpoint delivery in Codex

Use this procedure for a pending Forge workflow checkpoint in Default mode
when a permitted, compatible `request_user_input_async` picker is the available
native control. It fits a single selection with at least two nonblank labels
that are distinct even when compared without case or surrounding spaces.
Otherwise use another compatible control, or the numbered fallback where
host policy permits. Before opening the picker, tell the user they can click or reply
with the choice number. Submit it once for that checkpoint. Keep the question
ID, step token, option keys, and displayed order together. An `accepted: true`
acknowledgment reports submission only.

After that acknowledgment, if the checkpoint is still pending, no explicit
answer has arrived, and there is no independent work left in this turn, call
the interruptible `clock.sleep` tool once with `{"duration_ms": 8000}` before
sending another message to the user. If the wait tool is unavailable, denied,
or fails, proceed
directly to the fallback. Do not restart the wait after an interruption, wait
again for the same question ID on a later turn, or reopen the picker.

An explicit selection or typed answer that arrives before or during the wait
goes through the existing Forge answer path for that same checkpoint. Elapsed
time, an interruption, a picker closing, and a submission acknowledgment
leave the checkpoint pending. Do not post any of them as an answer, a decline,
or a cancellation. Handle unrelated input without consuming the checkpoint.
Follow the existing Forge rules if the user explicitly stops or redirects the
workflow.

If the turn is ending and the checkpoint is still unanswered, record submission
using Forge's delivery postback if it has not been recorded. Show Forge's exact
question and numbered fallback in the final message. Preserve every label,
description, and the displayed order. Tell the user they can reply with the
number or their choice, then end the turn. On a later prompt, submit only an
explicit answer to the same pending checkpoint. If its identity or options are
missing from context, recover them through Forge's read-only state lookup and
use the recovered options in their original order.
