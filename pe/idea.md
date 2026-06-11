# Idea: repoint a channel's agent session at runtime

## Intent

Add a Discord command that **repoints the current channel's agent at a different
conversation/session at runtime** — without restarting the bot or hand-editing state files.

Today the only way to attach a channel to a specific agent conversation is to stop the bot,
edit `.minion-agent-sessions.json` by hand (`{ "<channelId>": { "claude": "<uuid>" } }`), and
restart. This idea turns that manual edit into a first-class, operator-driven command.

Working name: `/resume <session-id>` (final name/shape is an open question — see below).

## What it does (high level)

- Operator runs a slash command in a channel and supplies a target session id.
- The bot updates that channel's stored session id for the active agent.
- The **next message** in the channel resumes that conversation instead of the channel's
  current one (`claude --resume <id>` / `codex exec resume <id>`).

This is the inverse of `/reset` (which *clears* the stored id to start fresh). `/resume`
*sets* it to a chosen existing conversation.

## Why this is a small feature (shape)

The plumbing already exists; this is mostly wiring a command to it:

- Per-channel, per-agent session map with `setStoredSessionId` / `getStoredSessionId` /
  `clearStoredSessionId`, persisted to `.minion-agent-sessions.json`
  (`app/src/terminal-manager.ts`).
- The `--resume` / `exec resume` command construction already keys off the stored id
  (`app/src/agents/claude-strategy.ts`, `codex-strategy.ts`).
- Slash-command registration + dispatch + operator auth already exist; model the new command
  on `/reset` and `/agent` (`app/src/discord-bot.ts`).

Key simplification: `sendInputNow` reads the stored id **fresh on every turn**
(`terminal-manager.ts:311`). So unlike `/agent` (which kills and respawns the PTY), repointing
the *same* agent likely needs **no respawn** — just update the stored id and the next message
picks it up. Respawn is only needed if the target id belongs to a different agent type.

## The constraint that bounds this feature (verified)

Session ids are scoped to **where the conversation was created**, so "resume *any* id" is not
literally true:

- **Claude** stores sessions per project dir at
  `~/.claude/projects/<workdir-hash>/<id>.jsonl`, and `--resume <id>` resolves **within the
  current working directory's project only**. So a channel can only attach ids that exist for
  the bot's single configured `WORKING_DIRECTORY`.
  - Useful corollary: the bot runs **every channel in one working directory**, so *all*
    sessions it has ever created (across all channels) live in **one shared store**. That means
    `/resume` can legitimately: (a) move/reattach a conversation from one channel to another,
    (b) recover a channel whose mapping was lost, and (c) pick up a session you started by
    running `claude` yourself in that same directory.
  - It **cannot** pull in a session created under a *different* working directory.
- **Codex** resumes by id within its `CODEX_HOME` (the shared repo `.codex/`), so it is less
  coupled to cwd than Claude. (Exact resolution rules to confirm at plan time.)

Implication for the doc: the honest framing is **"switch this channel among sessions that
already exist for the bot's working directory,"** not "import an arbitrary foreign session."

## Open questions (for grill-me — do not answer here)

- **Scope of "repoint":** session id only, or *also* repoint the working directory
  (e.g. a `/cwd` command)? "Repoint a bot's session" is ambiguous; the working dir is currently
  global and fixed at startup, so adding per-channel cwd is a much larger change.
- **Command surface:** a new `/resume <id>`, vs. a `/session` group (`set` / `show` / `clear`),
  vs. extending `/agent`.
- **Validation:** should the command verify the id exists in the store before attaching, and
  reject/warn otherwise? How to validate per agent (claude per-project store vs codex
  CODEX_HOME)?
- **Attach-in-place vs fork:** reuse the id directly (shared history; two channels could point
  at one id and diverge), or fork a copy (Claude `--fork-session` / `--session-id`)?
- **Current conversation:** silently replace the channel's existing session, or confirm first?
  Should the old id be remembered for an undo?
- **Claude vs Codex differences:** different resolution rules and error messages; does the
  target id's agent type have to match the channel's active agent (respawn if not)?
- **Cross-channel safety:** what happens if two channels resume the same id concurrently?
- **Auth & UX:** operator-only (consistent with other commands); ephemeral confirmation reply.

## Non-goals (for now)

- Exact implementation steps, method signatures, and validation logic — that's `make-plan`.
- Per-channel working directories / multi-repo support, unless grill-me pulls it into scope.
