# Agent Discord

Run Claude Code or OpenAI Codex on your own machine and drive it from Discord. Use it like a
coding teammate: @mention the bot in a channel to ask it to read files, edit code, run
commands, debug failures, and report back. Each channel (or thread) gets its own persistent,
auto-resuming agent session. Switch agents, interrupt runs, repoint at an existing session, or
start fresh at any time.

It is a faithful Discord port of the Slack `claude-code-minion` — same architecture, same
back-channel comms model. The bot connects to Discord over an outbound WebSocket (the
Gateway), so the host needs **no inbound ports and no public IP** — it runs behind NAT on any
VPS or home machine.

## Quick start — create the Discord app

No manifest is needed; slash commands register automatically at startup.

1. Go to the **Discord Developer Portal**: https://discord.com/developers/applications
2. **New Application** → name it. On the **General Information** page, copy the
   **Application ID** → this is `DISCORD_CLIENT_ID`.
3. Open the **Bot** tab → **Reset Token** / **Copy** → this is `DISCORD_BOT_TOKEN`.
4. Still on the **Bot** tab, under **Privileged Gateway Intents**, enable
   **MESSAGE CONTENT INTENT** (so the bot can read message text in channels).
5. **Invite the bot.** Open **OAuth2 → URL Generator**, select scopes **`bot`** and
   **`applications.commands`**, then bot permissions: **Send Messages**, **Read Message
   History**, **Attach Files**, **Use Application Commands**. Open the generated URL and add
   the bot to your server.
6. Copy your **server (guild) ID** (enable Developer Mode in Discord → right-click the server
   → Copy Server ID) → this is `DISCORD_GUILD_ID`. Guild-scoped commands register instantly.

## Install the agent CLIs

The bot drives the `claude` and/or `codex` command-line tools, so at least one must be on PATH:

```bash
claude --version      # Must be available as `claude`
codex --version       # Must be available as `codex`
```

Claude Code uses `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`. Codex uses `OPENAI_API_KEY`
or an existing `codex login` auth file.

## Configuration

Copy `.env.example` to `.env` (the setup script does this for you) and fill in:

```env
# Discord
DISCORD_BOT_TOKEN=your-discord-bot-token
DISCORD_CLIENT_ID=your-discord-application-id
DISCORD_GUILD_ID=your-discord-server-id
# DISCORD_ALLOWED_USER_IDS=111...,222...   # optional extra operators

# Claude Code
CLAUDE_CODE_OAUTH_TOKEN=your-claude-code-oauth-token
# or ANTHROPIC_API_KEY=your-anthropic-api-key
CLAUDE_MODEL=claude-sonnet-4-5-20250929

# Codex
OPENAI_API_KEY=your-openai-api-key
CODEX_MODEL=gpt-5.5
CODEX_REASONING_EFFORT=xhigh

# Bot
DEFAULT_AGENT=claude
ORCHESTRATOR_PORT=3000
# WORKING_DIRECTORY=/path/to/workspace   # defaults to the repo root — see note below
CONTEXT_WINDOW_MAX=200000
```

> **`WORKING_DIRECTORY` note (Codex):** it defaults to the repo root. If you set it
> elsewhere, keep it **at or under the repo root** — Codex's bridge helper
> (`scripts/discord-message.js`) and the shared `CLAUDE.md`/`AGENTS.md` instructions are
> resolved relative to the repo root, so a working directory outside it stops Codex from
> messaging back. (Claude is unaffected; its MCP config uses an absolute path.)

## Install & run

```bash
cd app
./setup.sh        # checks Node/CLIs, installs deps, builds, scaffolds .env
npm start         # or: ../start.sh  (runs under pm2 with auto-restart)
```

On startup the bot prints a **SESSION TOKEN**. To connect:

1. **DM the bot** the 8-character token (this binds your Discord user as the operator).
2. **@mention the bot** in any channel — the first mention starts an agent and is its first
   prompt. Only the bound operator (plus any `DISCORD_ALLOWED_USER_IDS`) can drive the agent.

## Slash commands

| Command | Agent Support | Description |
| --- | --- | --- |
| `/reset` | Claude Code and Codex | Start a fresh conversation for the current channel agent. |
| `/interrupt` | Claude Code and Codex | Send Ctrl+C to the current channel agent and clear stale queued work. |
| `/compact` | Claude Code only | Ask Claude Code to compact the current conversation context. |
| `/agent` | Bot control | Show the current channel agent and default agent. |
| `/agent type:claude` | Bot control | Switch the channel to Claude Code. |
| `/agent type:codex` | Bot control | Switch the channel to Codex. |
| `/context` | Diagnostics | Show the latest recorded usage stats for the channel. |
| `/debug` | Diagnostics | Show recent terminal output, visible only to the requester. |
| `/session set id:<uuid>` | Session control | Repoint the channel's current agent at an existing session id — resumes that conversation on the next message (operator-only). |
| `/session show` | Session control | Show the stored session id(s) for this channel and which agent is active. |
| `/session clear` | Session control | Clear the active agent's stored id so the next message starts a fresh conversation. |

`/session` replaces the old "stop the bot → hand-edit `.minion-agent-sessions.json` →
restart" dance: it rewrites the channel's stored id in place, and because each turn reads that
id fresh, the next message resumes the new conversation with no respawn. It is **fail-soft** —
the id is not validated, so a typo or an id from the other agent surfaces as a CLI error on the
next turn rather than being rejected up front. All replies are ephemeral (only you see them),
and `set` reports the previous id so you can undo. `set` / `show` / `clear` act on the
**currently active** agent's id only — to resume an id stored under the other agent, switch with
`/agent type:<other>` first, then `/session set`.

DM commands (control plane): send the 8-char token to register, `agent` / `agent <claude|codex>`
to view or set your default agent, and `help`.

## How it works

- **Per channel = one long-lived agent** running in a real terminal (PTY), scoped to
  `WORKING_DIRECTORY`.
- **Inbound:** an @mention becomes a CLI prompt piped to the terminal. Turns are serialized
  per channel via a FIFO queue with busy/queued/turn-complete pings.
- **Outbound:** the agent does not speak through stdout. It calls small messaging tools — an
  MCP server (`discord-messenger`) for Claude, or `scripts/discord-message.js` for Codex —
  that POST to a localhost orchestrator inside the bot, which posts to Discord (chunking long
  output on the 2000-char cap, or uploading it as a file).
- **Continuity:** each agent's native session id is captured and replayed
  (`claude --resume` / `codex exec resume`) on every later turn, surviving restarts. The id is
  read fresh each turn, so `/session set` can repoint a channel at a different existing
  conversation live — no restart, no respawn.
