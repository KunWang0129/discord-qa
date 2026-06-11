# Questions

## Round 1: `/resume` — command shape and runtime behavior

Grounded by code verification (see `idea.md`). Resolved-without-asking facts:
filename is `.minion-agent-sessions.json` (correct); same-agent repoint needs **no respawn**
(`sendInputNow` reads the id fresh each turn, `terminal-manager.ts:311`); the new command
needs a **new public setter** on `TerminalManager` that calls `saveSessionIds()` and clears
`awaitingSessionId` (to avoid the in-flight capture race the verifier found). Fork is **not**
in the repo today; operator auth is **not** inherited by any slash command.

1. What should `/resume` repoint — just the session id, or also the working directory?
   **Recommendation:** Session id only — idea.md's stated non-goal; Codex `exec resume` can't take `--cd`, and per-channel cwd is latent but inactive in the code (every PTY shares one cwd). Adding cwd is a much larger change.
   **Answer:** Session id only. cwd stays global/fixed; per-channel cwd is out of scope.

2. Command surface — how should the command be exposed?
   **Recommendation:** Standalone `/resume <id>` — the literal inverse of `/reset`, simplest to add (one builder + one switch case + one handler), no new discord.js subcommand machinery.
   **Answer:** `/session` group with `set <id>` / `show` / `clear` subcommands. Uses discord.js `addSubcommand` (a new pattern in this codebase) + `i.options.getSubcommand()` dispatch.

3. `/session clear` vs existing `/reset` — should `clear` replace `/reset`, or coexist with it?
   **Recommendation:** Coexist — both call the existing public `resetConversation`; leave `/reset` untouched as a familiar alias. Smallest blast radius; no need to deregister a command users may rely on.
   **Answer:** Coexist. `/reset` stays as-is; `/session clear` calls the same `resetConversation`.

4. `/session show` — what should it display?
   **Recommendation:** The current active agent's stored id (or "none — fresh next message"), and flag if the *other* agent type also has a stored id for this channel. Reads the existing per-agent map; needs a public getter (only `getSessionId` is public today, which already covers the current agent).
   **Answer:** Active agent's stored id (or "none"), plus a flag if the other agent type also has a stored id.

5. `/session set` semantics — attach in place, or fork a copy?
   **Recommendation:** Attach in place — set the stored id to the exact target so the channel resumes that conversation directly. Fork is net-new (no `--fork-session`/`--session-id` in the repo; CLI support unverified) and a much larger add.
   **Answer:** Attach in place. Channel resumes the target id directly (shared history); fork deferred.

6. Behavior when the channel is busy / a turn is in flight when `/session set` fires?
   **Recommendation:** Interrupt + repoint atomically — mirror `resetConversation` (clear `awaitingSessionId`/busy/queue/interrupted, then set the id). Definitively kills the in-flight capture race and matches the "fix my accidental fresh start now" use case.
   **Answer:** Interrupt + repoint atomically (mirror `resetConversation`'s clearing, then set the id).

7. Strictness of the supplied id (validation + wrong-agent-type, combined)?
   **Recommendation:** Validate for Claude, fail-soft for Codex.
   **Answer:** Fail-soft, no validation. `set` writes the id to the active agent's slot; a bad or wrong-agent id just produces a failing CLI invocation next turn. No slug computation, no `fs` checks, no cross-store lookup, no auto-respawn. (Simplest implementation.)

8. Auth gate for the `/session` group?
   **Recommendation:** `DISCORD_ALLOWED_USER_IDS` allowlist — matches the "operator-only" intent; the same list already enforced in the @mention flow. Needs new gating code (no slash command checks it today) — a short guard at the top of the handler. Gate the whole group uniformly.
   **Answer:** `DISCORD_ALLOWED_USER_IDS` allowlist, gating the whole group uniformly (new guard at the top of the handler; no slash command checks it today).

9. Reply UX and undo affordance?
   **Recommendation:** Ephemeral reply that echoes the *previous* stored id — visible only to the operator (idea.md's preference), and echoing the old id gives a zero-state "undo" (re-paste it). No separate undo command/history.
   **Answer:** Ephemeral reply that echoes the previous stored id (zero-state undo via re-paste). No separate undo command/history. This also resolves idea.md's "silently replace vs confirm" — no pre-confirmation prompt; the echoed old id is the safety net.

10. Cross-channel concurrency — two channels pointing at the same id?
   **Recommendation:** Allow + document — this is the intended "move/reattach a conversation" capability; shared history / divergence is acceptable. No guard. Note the caveat in the reply.
   **Answer:** Warn if the id is already in use by another channel (scan the per-channel map; still allow the set, surface the warning in the ephemeral reply).

## Round 2: auth-gate correction (surfaced at make-plan)

1. Q8 said "DISCORD_ALLOWED_USER_IDS allowlist (gate whole group)", but its rationale cited "the same list already enforced in the @mention flow." Code check: the @mention flow (`discord-bot.ts:469`) authorizes the **bound operator OR allowlist**, not allowlist-alone, and `DISCORD_ALLOWED_USER_IDS` is **optional** (`index.ts:54,196`). Allowlist-only would lock a single-operator deployment out of its own command. So: allowlist-only, or operator-OR-allowlist?
   **Recommendation:** Operator OR allowlist — matches the @mention flow's real semantics and removes the empty-allowlist lockout footgun.
   **Answer:** Operator OR allowlist. Authorize if `i.user.id === channelSession.userId` OR the user is in `DISCORD_ALLOWED_USER_IDS`. This refines (does not contradict the intent of) Q8; the no-active-session guard runs before the auth check so `channelSession.userId` is available.

## Resolved by convention (not grilled — obvious defaults)

- **No active agent in the channel:** `/session set`/`show`/`clear` mirror `cmdReset`'s guard — if there is no channel session, reply ephemerally "No active agent session in this channel." (`discord-bot.ts:182`). Don't attempt to write a slot with no resolvable agent type.
- **Which slot `set` writes:** the channel's *current* active agent type (`agentStrategies.get(channelId)?.type`, falling back to the persisted `channelSession.agentType`) — the same resolution `resetConversation` uses. No cross-agent writes (fail-soft + no auto-respawn per Q7).

## Decision summary (for make-plan)

- **Surface:** new `/session` slash command group with subcommands `set <id>` / `show` / `clear` (first use of `addSubcommand` in this codebase). `/reset` stays as-is; `clear` reuses `resetConversation`.
- **`set`:** new **public** `TerminalManager` method that (1) clears `awaitingSessionId`/busy/queue/interrupted for the channel (mirror `resetConversation`), (2) sets the stored id for the **current active agent**, (3) calls `saveSessionIds()`. Attach-in-place, fail-soft (no id validation), interrupt-and-repoint if busy.
- **`show`:** read the per-agent map — current active agent's stored id (or "none"), flag if the other agent type also has one. **No new getter needed:** `getSessionId(channelId, agentType?)` is public with an optional agent type (`terminal-manager.ts:527`), so `show` reads both slots via `getSessionId(channelId, 'claude')` + `getSessionId(channelId, 'codex')`.
- **`clear`:** call public `resetConversation(channelId)`.
- **Auth:** gate the whole group on `DISCORD_ALLOWED_USER_IDS` (new guard — no slash command checks it today).
- **Reply:** ephemeral; `set` echoes the previous stored id (zero-state undo) and warns if the id is already in use by another channel. **The "in use elsewhere" scan is the one genuinely new read** — the public API is per-channel only, so this needs a new all-channels lookup over the session map (not the per-channel `getSessionId`).
- **Cross-agent limitation (fail-soft consequence — surface in help text):** because `set` writes the *current active* agent's slot and there's no validation/auto-respawn, there is **no one-step way to resume an id belonging to the other agent** — the operator must `/agent <type>` switch first, then `/session set <id>`. Otherwise the mismatched id fails as a CLI error on the next turn.
- **Intentional decision (don't "fix" later):** the uniform allowlist gate (Q8) means even read-only `/session show` is operator-only — non-operators cannot view the current session id. This was chosen deliberately for simplicity, not an oversight.
- **Wiring:** add to `buildCommands()` (`discord-bot.ts:791`), the `InteractionCreate` switch (`:159`), and a new `cmdSession` handler dispatching on `i.options.getSubcommand()`.
- **No respawn** for the repoint (same-agent); `sendInputNow` picks up the new id on the next message (`terminal-manager.ts:311`).
