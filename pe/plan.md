# Plan: `/session` command group — repoint a channel's agent session at runtime

Derived from `idea.md` (repoint a channel's agent at a different conversation without
restarting / hand-editing `.minion-agent-sessions.json`) and the resolved decisions in
`question.md`.

## What changes and why

Add a Discord `/session` slash-command group (`set <id>` / `show` / `clear`) that lets an
operator repoint the current channel's active agent at an existing session id at runtime.
This turns today's manual "stop bot → edit `.minion-agent-sessions.json` → restart" workflow
into a first-class command (`idea.md` Intent).

The plumbing already exists, so this is mostly wiring:

- The per-channel, per-agent id store (`sessionIds` map + `setStoredSessionId` /
  `getStoredSessionId` / `clearStoredSessionId` / `saveSessionIds`) is in
  `terminal-manager.ts`.
- `sendInputNow` reads the stored id **fresh every turn** (`terminal-manager.ts:311`), so a
  same-agent repoint needs **no respawn** — the next message picks up the new id.
- Slash-command registration / dispatch is modeled on `/reset` and `/agent` in
  `discord-bot.ts`.

Design is **attach-in-place, fail-soft** (no id validation, no auto-respawn), interrupt-and-
repoint when busy, operator-gated, ephemeral replies (`question.md` Decision summary).

## Files to touch

- `app/src/terminal-manager.ts` — two new **public** methods (`setSessionId`,
  `findChannelsWithSessionId`). No changes to existing methods.
- `app/src/discord-bot.ts` — new `cmdSession` handler, builder entry, dispatch case, help
  text. No changes to existing handlers.

No new files, no new dependencies. `show` and `clear` reuse existing public API
(`getSessionId`, `resetConversation`) — no new getter needed.

## Ordered steps

Each step is a self-contained, compilable change.

### Step 1 — `TerminalManager.setSessionId(channelId, agentType, sessionId)` → previous id

Add a public method that mirrors `resetConversation`'s state-clearing (Q6: interrupt + repoint
atomically) but **sets** the id instead of clearing it. Place it next to `resetConversation`
(`terminal-manager.ts:502`).

```ts
// Repoint a channel's stored id for `agentType` to an existing conversation.
// Mirrors resetConversation's clearing (kills the in-flight capture race +
// busy/queue/interrupted state), then sets the id. Fail-soft: no validation
// that the id exists for this working directory (Q7). Returns the PREVIOUS id
// (undefined if none) so the caller can offer a zero-state undo (Q9).
setSessionId(channelId: string, agentType: AgentType, sessionId: string): string | undefined {
  const previousId = this.getStoredSessionId(channelId, agentType);
  this.awaitingSessionId.delete(channelId);   // kill the in-flight session_id capture race
  this.busyChannels.delete(channelId);
  this.interruptedChannels.delete(channelId);
  this.messageQueues.delete(channelId);
  this.setStoredSessionId(channelId, agentType, sessionId);
  this.saveSessionIds();
  console.log(`[Session] Repointed channel ${channelId} ${agentType} -> ${sessionId.substring(0, 8)}...`);
  return previousId;
}
```

- Agent type is passed in explicitly (resolved by the handler from
  `channelSession.agentType`, the authoritative persisted value), **not** read from the
  internal `agentStrategies` map — so it works even when the terminal hasn't spawned yet
  (e.g. a persisted Claude channel right after a bot restart).
- Like `resetConversation`, this does **not** send a real Ctrl+C or kill the PTY; it only
  clears the manager's busy/queue bookkeeping. Any genuinely in-flight CLI process keeps
  running but is forgotten — identical accepted behavior to `/reset` (Q6 chose to mirror it).
- Testable: call it, then read `.minion-agent-sessions.json` — the channel's `[agentType]`
  slot equals the new id; the return value is the old id.

### Step 2 — `TerminalManager.findChannelsWithSessionId(sessionId, agentType, excludeChannelId?)`

Add a public all-channels scan — the **one genuinely new read** (`question.md` summary): the
existing public API is per-channel only. Place it near `getSessionId` (`terminal-manager.ts:527`).

```ts
// Channels (other than excludeChannelId) whose stored id for `agentType` equals
// sessionId. Used to warn when a `/session set` attaches an id another channel
// is already pointing at (Q10: allow + warn, shared history may diverge).
findChannelsWithSessionId(sessionId: string, agentType: AgentType, excludeChannelId?: string): string[] {
  const matches: string[] = [];
  this.sessionIds.forEach((entry, channelId) => {
    if (channelId === excludeChannelId) return;
    if (entry[agentType] === sessionId) matches.push(channelId);
  });
  return matches;
}
```

- Scans the **same agent-type slot** only (claude ids and codex ids are distinct namespaces).
- Testable: seed two channels with the same id in the map, assert the scan returns the other
  channel id and excludes the current one.

### Step 3 — `cmdSession` handler in `discord-bot.ts`

Add the handler alongside the other `cmd*` methods (after `cmdAgent`, ~`discord-bot.ts:339`).
Dispatches on `i.options.getSubcommand()`.

```ts
private async cmdSession(i: ChatInputCommandInteraction): Promise<void> {
  const channelId = i.channelId;
  const channelSession = this.sessionManager.getChannelSession(channelId);

  // Guard: no active agent (mirror cmdReset, discord-bot.ts:181). Checked before
  // auth so a stray run in an empty channel gets the same message as /reset.
  if (!channelSession) {
    await i.reply({ content: `No active agent session in this channel. @mention me to start one.`, flags: MessageFlags.Ephemeral });
    return;
  }

  // Auth gate: operator-only for the whole group, including read-only `show`
  // (Q8 intentional decision — non-operators cannot view the id). DECIDED (refines Q8):
  // authorize the bound operator OR an allowlisted user — the @mention flow's real
  // semantics (discord-bot.ts:469). Q8's literal "allowlist-only" was rejected because
  // DISCORD_ALLOWED_USER_IDS is optional (index.ts:54,196), so allowlist-only would lock
  // the operator out whenever the env var is unset.
  const isOperator = i.user.id === channelSession.userId || this.allowedUserIds.includes(i.user.id);
  if (!isOperator) {
    await i.reply({ content: `⛔ \`/session\` is operator-only.`, flags: MessageFlags.Ephemeral });
    return;
  }

  const agentType = channelSession.agentType;            // authoritative active agent (Q-convention)
  const agentLabel = agentType === 'codex' ? 'Codex' : 'Claude Code';
  const sub = i.options.getSubcommand();

  if (sub === 'show') {
    const claudeId = this.terminalManager.getSessionId(channelId, 'claude');
    const codexId  = this.terminalManager.getSessionId(channelId, 'codex');
    const activeId = agentType === 'codex' ? codexId : claudeId;
    const otherType = agentType === 'codex' ? 'claude' : 'codex';
    const otherId   = agentType === 'codex' ? claudeId : codexId;
    const lines = [
      `🧭 **Active agent:** \`${agentType}\``,
      `**Stored session id:** ${activeId ? `\`${activeId}\`` : '_none — next message starts fresh_'}`,
    ];
    if (otherId) {
      lines.push(`_The \`${otherType}\` agent also has a stored id (\`${otherId.substring(0, 8)}…\`). ` +
                 `Switch with \`/agent type:${otherType}\` to resume it._`);
    }
    await i.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
    return;
  }

  if (sub === 'clear') {
    // Reuse the existing public method; pass agentType explicitly so only the active
    // slot is cleared (deterministic even when the strategy map isn't populated yet).
    this.terminalManager.resetConversation(channelId, agentType);
    await i.reply({ content: `🧹 Cleared the stored \`${agentType}\` session. Next message starts a fresh ${agentLabel} conversation.`, flags: MessageFlags.Ephemeral });
    return;
  }

  // sub === 'set'
  const targetId = (i.options.getString('id', true) || '').trim();
  if (!targetId) {
    await i.reply({ content: `❌ Provide a session id: \`/session set id:<uuid>\`.`, flags: MessageFlags.Ephemeral });
    return;
  }
  const inUse = this.terminalManager.findChannelsWithSessionId(targetId, agentType, channelId);
  const previousId = this.terminalManager.setSessionId(channelId, agentType, targetId);

  const undoLine = previousId
    ? `↩️ Previous id was \`${previousId}\` — re-run \`/session set id:${previousId}\` to undo.`
    : `↩️ No previous id (was starting fresh) — \`/session clear\` to revert.`;
  const inUseLine = inUse.length
    ? `\n⚠️ Already attached to ${inUse.length} other channel(s): ${inUse.map(c => `<#${c}>`).join(', ')} — shared history may diverge.`
    : '';
  await i.reply({
    content: `🎯 Repointed \`${agentType}\` → \`${targetId}\`. Next message resumes that conversation.\n${undoLine}${inUseLine}`,
    flags: MessageFlags.Ephemeral,
  });
}
```

- `set` writes the **current active agent's** slot only; there is no auto-respawn (Q7), so a
  cross-agent id fails as a CLI error next turn — surfaced in help text (Step 5).
- All replies are ephemeral (Q9).
- Testable per subcommand via Discord, and the branch logic is pure given the two new TM
  methods.

### Step 4 — register `/session` in `buildCommands()` and dispatch it

In `buildCommands()` (`discord-bot.ts:791`) add the group (first use of `addSubcommand` in
this codebase — discord.js `SlashCommandSubcommandBuilder`):

```ts
new SlashCommandBuilder()
  .setName('session')
  .setDescription('Repoint this channel among existing agent sessions (operator-only).')
  .addSubcommand(s =>
    s.setName('set')
      .setDescription('Attach this channel to an existing session id (resumes it next message).')
      .addStringOption(o =>
        o.setName('id').setDescription('Target session id (UUID) to resume').setRequired(true)))
  .addSubcommand(s =>
    s.setName('show').setDescription('Show the stored session id(s) for this channel.'))
  .addSubcommand(s =>
    s.setName('clear').setDescription('Clear the stored id (next message starts fresh).')),
```

In the `InteractionCreate` switch (`discord-bot.ts:162-169`) add:

```ts
case 'session': await this.cmdSession(interaction); break;
```

- Testable: restart bot → `/session` shows the three subcommands in Discord's UI; each routes
  to `cmdSession`.

### Step 5 — help text + onboarding (surface `/session` and the cross-agent caveat)

- `handleDMHelpCommand` slash list (`discord-bot.ts:436-442`): add
  `• \`/session set|show|clear\` - Repoint/inspect the channel's session id (operator-only)`
  and a one-liner: `_To resume an id from the other agent, \`/agent type:<other>\` first, then \`/session set\`._`
  (the fail-soft cross-agent limitation, `question.md` summary).
- GuildCreate onboarding (`discord-bot.ts:150`): append `/session` to the command list.

- Testable: `help` DM and the join message list `/session`.

## Out of scope (confirmed non-goals)

- Per-channel working directory / `/cwd` (Q1: session id only).
- Fork-a-copy / `--fork-session` (Q5: attach in place).
- Id validation, slug/`fs` checks, cross-store lookup, auto-respawn on wrong agent type
  (Q7: fail-soft).
- Replacing `/reset` (Q3: coexist).

## Residual question

- None. The one open item (auth model) was resolved during planning: **operator (bound user)
  OR allowlist**, refining Q8 (see Step 3). Recorded in `question.md` Round 2.
