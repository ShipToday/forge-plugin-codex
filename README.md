# Forge by ShipToday for Codex

Free, AI-powered product development lifecycle automation for Codex.

## What it does

Ask Forge by name — include `forge` or `@forge` in your message — and it routes
the request through a structured PDLC workflow backed by the hosted Forge MCP
server.

Examples:

```text
forge, implement user authentication with OAuth
@forge fix the checkout page crash on mobile
forge, break down the notifications feature into stories
forge, estimate story points for PROJ-123
@forge check status of my feature
Forge, always assess operating costs where relevant
```

Forge runs only when you ask for it. If your message only mentions Forge in
passing, Codex asks whether you meant Forge before starting anything. A
message that doesn't name Forge gets a normal response, even when it's about
planning or shipping work or mentions a ticket like `PROJ-123`.

## What's included

- **Forge MCP server** (`plugins/forge/.mcp.json`) connects to
  `https://teams.shiptoday.ai/mcp`.
- **`forge-autopilot` skill** routes your request to the right Forge workflow
  when you ask Forge by name.
- **`forge-workflow` skill** helps organization admins manage Standards, author
  workflows or remove overrides. A Standard describes an outcome to consider
  wherever relevant. Review the exact wording and audience before approving a
  save. Changes apply from the next eligible run.
- **`forge-feedback` skill** sends feedback to the ShipToday team from inside a
  session. It shows you the exact message first and sends only after you
  confirm.
- **Hooks** (`plugins/forge/hooks/hooks.json`) coordinate session state and
  workflow tracking, and hold tools while a question is waiting for you or a
  write is waiting for your approval. They never read your message to decide
  anything, make no network calls, and keep session state in local files. For
  sessions recorded outside a workflow, they ask the agent for silent check-ins
  that record engineering time with a one-line summary of the work, shown in the
  dashboard's Activities.

### Codex hook compatibility

Workflow updates hold write tools before submission. A confirmed reply or
`forge__get_workflow_state` restores the current step; a failed MCP call that
produces no post-tool hook leaves the hold in place. Recovery replies from
reads dispatched before a newer update cannot clear that update's hold. Shell
commands remain subject to the host's permissions.

Test evidence recognizes native `apply_patch` edits. Forge verifies shell
exits from structured hook status, direct calls' matching Codex runtime headers
(including terminal `write_stdin` polls), or completed command items in
paginated history. The last source covers calls made inside Codex code mode.
Forge checks each saved transcript path independently so helper commands can be
verified when a different agent sends the update. Transcript paths and Codex
call IDs stay local.

The transcript format may change across Codex versions. Legacy history lacks
completed command items, and ephemeral sessions have no saved transcript.
Forge leaves a shell call unverified when its receipt is missing, outside the
read limit, or conflicts with another receipt. Verification from a completed
command item also requires the paginated history marker within the read limit.
Forge withholds exit `124` because these receipts cannot distinguish a
Codex timeout from a command that genuinely returned that code.

## Install

This repository is a self-contained Codex plugin marketplace. The marketplace
manifest lives at `.agents/plugins/marketplace.json` and the plugin itself at
`plugins/forge/`.

### From the Codex app

1. Open **Plugins → ⋯ → Add marketplace**.
2. **Source**: `ShipToday/forge-plugin-codex`
3. **Git ref**: `main`
4. **Sparse paths**: leave blank.
5. Click **Add marketplace**, then install **Forge by ShipToday** from the
   `shiptoday` marketplace.

### From the Codex CLI

```bash
codex plugin marketplace add ShipToday/forge-plugin-codex
```

Then run `/plugins`, open the `shiptoday` marketplace, and install
**Forge by ShipToday**.

### Enable hooks

The plugin ships lifecycle hooks (session routing, workflow guardrails).
Plugin hooks are disabled by default — enable them in `~/.codex/config.toml`:

```toml
[features]
plugin_hooks = true
```

### Token usage capture

Forge captures per-session token usage from the local Codex rollout log
(`~/.codex/sessions/…/rollout-*.jsonl`) and delivers it on Forge's own
`forge__update_state` calls via a `PreToolUse` input rewrite
(`hookSpecificOutput.updatedInput`). Codex honors these rewrites from
**rust-v0.131.0**. To decide whether the rewrite is safe, the plugin reads the
**running session's** version from the rollout's `session_meta` record — so a
Codex Desktop build newer than the `codex` binary on your `PATH` is detected
correctly — and only falls back to a cached `codex --version` probe when no
rollout version is available. On older versions it skips the rewrite instead of
triggering per-call hook errors; capture then degrades to the best-effort
checkpoint relay. Upgrade to Codex ≥ 0.131.0 for reliable capture.

## License

MIT - see `LICENSE`.
