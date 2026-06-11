import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  ChannelType,
  REST,
  Routes,
  SlashCommandBuilder,
  MessageFlags,
  AttachmentBuilder,
  PermissionFlagsBits,
  type Message,
  type ChatInputCommandInteraction,
  type SendableChannels,
} from 'discord.js';
import { SessionManager } from './session-manager.js';
import { TerminalManager } from './terminal-manager.js';
import { OAuthToken, AgentType } from './types.js';
import { splitForDiscord } from './discord-format.js';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';

// Retry configuration for Discord API calls
const RETRY_CONFIG = {
  maxRetries: 5,
  initialDelayMs: 500,
  maxDelayMs: 10000,
  backoffMultiplier: 2,
};

// Retry Discord API calls with exponential backoff (transient gateway/network errors)
async function retryDiscordCall<T>(fn: () => Promise<T>, operationName: string): Promise<T> {
  let lastError: Error | null = null;
  let delay = RETRY_CONFIG.initialDelayMs;

  for (let attempt = 1; attempt <= RETRY_CONFIG.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      lastError = error;
      const errorMessage = error?.message || String(error);

      const isRetryable =
        errorMessage.includes('not ready') ||
        errorMessage.includes('WebSocket') ||
        errorMessage.includes('socket') ||
        errorMessage.includes('ECONNRESET') ||
        errorMessage.includes('ETIMEDOUT');

      if (!isRetryable || attempt === RETRY_CONFIG.maxRetries) {
        console.error(`[Discord] ${operationName} failed after ${attempt} attempt(s): ${errorMessage}`);
        throw error;
      }

      console.log(`[Discord] ${operationName} failed (attempt ${attempt}/${RETRY_CONFIG.maxRetries}), retrying in ${delay}ms: ${errorMessage}`);
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * RETRY_CONFIG.backoffMultiplier, RETRY_CONFIG.maxDelayMs);
    }
  }

  throw lastError;
}

export class DiscordBot {
  private client: Client;
  private sessionManager: SessionManager;
  private terminalManager: TerminalManager;
  private orchestratorServer: http.Server | null = null;
  private botUserId: string = '';
  private botToken: string;
  private clientId: string;
  private guildId: string;
  private allowedUserIds: string[];
  private workingDirectory: string;
  private appDirectory: string;
  private oauthTokens: OAuthToken[];

  constructor(
    botToken: string,
    clientId: string,
    guildId: string,
    allowedUserIds: string[],
    workingDirectory: string,
    appDirectory: string,
    sessionManager: SessionManager,
    terminalManager: TerminalManager,
    oauthTokens: OAuthToken[] = []
  ) {
    this.botToken = botToken;
    this.clientId = clientId;
    this.guildId = guildId;
    this.allowedUserIds = allowedUserIds;
    this.workingDirectory = workingDirectory;
    this.appDirectory = appDirectory;
    this.sessionManager = sessionManager;
    this.terminalManager = terminalManager;
    this.oauthTokens = oauthTokens;

    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel, Partials.Message],
    });

    this.setupEventHandlers();
  }

  private setupEventHandlers(): void {
    // Inbound messages: DMs are control-plane only; guild messages trigger the agent on @mention.
    this.client.on(Events.MessageCreate, async (message) => {
      try {
        if (message.author.bot) return;
        const userId = message.author.id;
        const channelId = message.channelId;

        if (message.channel.type === ChannelType.DM) {
          await this.handleDM(userId, channelId, message.content || '', (msg) => message.reply(msg).then(() => undefined));
          return;
        }

        // Guild channel: only a direct @bot mention triggers the agent
        // (mentions.users excludes @everyone/@here and role mentions).
        if (!this.client.user || !message.mentions.users.has(this.client.user.id)) return;

        const text = (message.content || '').replace(/<@!?\d+>/g, '').trim();
        const files = await this.processMessageFiles(message, channelId);
        await this.handleChannelMessage(channelId, userId, text, files);
      } catch (error) {
        console.error('[Discord] Error handling message:', error);
      }
    });

    // Guild join: one-time onboarding (replaces Slack's member_joined_channel).
    this.client.on(Events.GuildCreate, async (guild) => {
      try {
        const channel = guild.systemChannel;
        const me = guild.members.me;
        if (channel && me && channel.permissionsFor(me).has(PermissionFlagsBits.SendMessages)) {
          await channel.send(
            `👋 Thanks for adding me!\n\n` +
            `To get started:\n` +
            `1. DM me the **8-character session token** printed in your server's terminal at startup\n` +
            `2. **@mention** me in any channel to start a coding agent\n\n` +
            `Use \`/agent\`, \`/reset\`, \`/interrupt\`, \`/context\`, \`/debug\`, \`/session\` to control it.`
          );
        }
      } catch (error) {
        console.error('[Discord] Error in guild onboarding:', error);
      }
    });

    // Slash commands
    this.client.on(Events.InteractionCreate, async (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      try {
        switch (interaction.commandName) {
          case 'reset': await this.cmdReset(interaction); break;
          case 'interrupt': await this.cmdInterrupt(interaction); break;
          case 'compact': await this.cmdCompact(interaction); break;
          case 'context': await this.cmdContext(interaction); break;
          case 'debug': await this.cmdDebug(interaction); break;
          case 'agent': await this.cmdAgent(interaction); break;
          case 'session': await this.cmdSession(interaction); break;
        }
      } catch (error) {
        console.error(`[Discord] Error in /${interaction.commandName}:`, error);
      }
    });
  }

  // ───────────────────────────── Slash commands ─────────────────────────────

  private async cmdReset(i: ChatInputCommandInteraction): Promise<void> {
    const channelId = i.channelId;
    const channelSession = this.sessionManager.getChannelSession(channelId);
    if (!channelSession) {
      await i.reply({ content: `No active agent session in this channel. @mention me to start one.`, flags: MessageFlags.Ephemeral });
      return;
    }
    this.terminalManager.resetConversation(channelId);
    const agentLabel = channelSession.agentType === 'codex' ? 'Codex' : 'Claude Code';
    await i.reply(`🔄 Conversation reset. Next message will start a new ${agentLabel} session.`);
  }

  private async cmdInterrupt(i: ChatInputCommandInteraction): Promise<void> {
    const channelId = i.channelId;
    const channelSession = this.sessionManager.getChannelSession(channelId);
    if (!channelSession) {
      await i.reply({ content: `No active agent session in this channel.`, flags: MessageFlags.Ephemeral });
      return;
    }
    const success = this.terminalManager.sendInterrupt(channelSession.terminalId);
    this.terminalManager.clearBusyState(channelId);
    if (success) {
      const agentLabel = channelSession.agentType === 'codex' ? 'Codex' : 'Claude Code';
      await i.reply(`⏹️ Interrupted ${agentLabel} (sent Ctrl+C). Waiting for the shell to be ready — your next message will be queued and sent automatically.`);
    } else {
      await i.reply({ content: `Failed to interrupt - terminal not found`, flags: MessageFlags.Ephemeral });
    }
  }

  private async cmdCompact(i: ChatInputCommandInteraction): Promise<void> {
    const channelId = i.channelId;
    const userId = i.user.id;
    const channelSession = this.sessionManager.getChannelSession(channelId);
    if (!channelSession) {
      await i.reply({ content: `No active session in this channel. @mention me first to start one.`, flags: MessageFlags.Ephemeral });
      return;
    }
    if (channelSession.agentType === 'codex') {
      await i.reply({ content: `📦 \`/compact\` is Claude Code only. Use \`/reset\` to start a fresh Codex conversation.`, flags: MessageFlags.Ephemeral });
      return;
    }
    const userToken = this.sessionManager.getOAuthTokenForUser(userId);
    const success = await this.terminalManager.sendInput(channelSession.terminalId, '/compact', userToken?.token);
    if (success) {
      await i.reply(`📦 Sent /compact to Claude Code - compacting conversation context...`);
    } else {
      await i.reply({ content: `Failed to send /compact - terminal not found`, flags: MessageFlags.Ephemeral });
    }
  }

  private async cmdContext(i: ChatInputCommandInteraction): Promise<void> {
    const channelId = i.channelId;
    const usage = this.terminalManager.getLatestUsageStats(channelId);
    if (!usage) {
      await i.reply({ content: `No usage stats available yet. Send a message first to generate stats.`, flags: MessageFlags.Ephemeral });
      return;
    }

    const channelSession = this.sessionManager.getChannelSession(channelId);
    const agentType = channelSession?.agentType || 'claude';
    const usageText = JSON.stringify(usage, null, 2);
    const contextMax = parseInt(process.env.CONTEXT_WINDOW_MAX || '200000', 10);

    let breakdown: string;
    let totalContext: number;

    if (agentType === 'codex') {
      // Codex schema: input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens
      totalContext = (usage.input_tokens || 0) + (usage.cached_input_tokens || 0);
      breakdown =
        `• Input tokens (new): ${usage.input_tokens || 0}\n` +
        `• Cached input: ${usage.cached_input_tokens || 0}\n` +
        `• Output tokens: ${usage.output_tokens || 0}\n` +
        `• Reasoning tokens: ${usage.reasoning_output_tokens || 0}`;
    } else {
      // Claude schema: input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens
      totalContext = (usage.input_tokens || 0) +
        (usage.cache_creation_input_tokens || 0) +
        (usage.cache_read_input_tokens || 0);
      breakdown =
        `• Input tokens (new): ${usage.input_tokens || 0}\n` +
        `• Cache creation: ${usage.cache_creation_input_tokens || 0}\n` +
        `• Cache read: ${usage.cache_read_input_tokens || 0}\n` +
        `• Output tokens: ${usage.output_tokens || 0}`;
    }

    const percentage = ((totalContext / contextMax) * 100).toFixed(1);

    await i.reply(
      `📊 **Context Usage Stats** (\`${agentType}\`):\n\`\`\`\n${usageText}\n\`\`\`\n\n` +
      `**Breakdown:**\n${breakdown}\n\n` +
      `**Total context:** ${totalContext.toLocaleString()} / ${contextMax.toLocaleString()} tokens (**${percentage}%**)`
    );
  }

  private async cmdDebug(i: ChatInputCommandInteraction): Promise<void> {
    const channelId = i.channelId;
    const channelSession = this.sessionManager.getChannelSession(channelId);
    if (!channelSession) {
      await i.reply({ content: `No active agent session in this channel. @mention me first to start one.`, flags: MessageFlags.Ephemeral });
      return;
    }
    const output = this.terminalManager.getOutput(channelSession.terminalId, 30);
    // Discord caps messages at 2000 chars; keep the fenced block well under that.
    const outputText = output.join('').slice(-1800);
    await i.reply({
      content: `📟 **Terminal output (last 30 chunks):**\n\`\`\`\n${outputText || '(no output)'}\n\`\`\``,
      flags: MessageFlags.Ephemeral,
    });
  }

  private async cmdAgent(i: ChatInputCommandInteraction): Promise<void> {
    const channelId = i.channelId;
    const userId = i.user.id;
    const args = i.options.getString('type')?.toLowerCase();

    const channelSession = this.sessionManager.getChannelSession(channelId);

    if (!args) {
      const currentAgent = channelSession?.agentType || this.getDefaultAgentType(userId);
      await i.reply({
        content: `🤖 **Current agent:** \`${currentAgent}\`\n\n` +
          `To switch: \`/agent type:claude\` or \`/agent type:codex\`\n` +
          `Default: \`${this.getDefaultAgentType(userId)}\``,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (args !== 'claude' && args !== 'codex') {
      await i.reply({ content: `❌ Unknown agent type: \`${args}\`. Use \`claude\` or \`codex\`.`, flags: MessageFlags.Ephemeral });
      return;
    }

    const session = this.sessionManager.getSessionByUserId(userId);
    if (!session) {
      await i.reply({ content: `❌ No session found. Please DM me your session token first.`, flags: MessageFlags.Ephemeral });
      return;
    }

    // Spawning takes a moment — defer to satisfy the 3s ack window.
    await i.deferReply();

    const newAgentType = args as AgentType;
    const previousAgentType = channelSession?.agentType;
    const noopSwitch = previousAgentType === newAgentType;

    if (channelSession) {
      // Kill the existing terminal but preserve session IDs in .minion-agent-sessions.json
      // so the incoming agent can resume its own prior thread.
      this.terminalManager.killByChannelId(channelId);
      this.sessionManager.removeChannelSession(channelId);
    }

    await this.spawnAgentForChannel(channelId, session.token, userId, true, newAgentType);
    const priorSessionId = this.terminalManager.getSessionId(channelId, newAgentType);
    const continuity = priorSessionId
      ? `resuming prior \`${newAgentType}\` thread \`${priorSessionId.substring(0, 8)}…\``
      : `starting a fresh \`${newAgentType}\` conversation`;
    const switchVerb = noopSwitch ? 'Restarted' : 'Switched to';
    await i.editReply(`🔄 ${switchVerb} \`${newAgentType}\` — ${continuity}.`);
  }

  private async cmdSession(i: ChatInputCommandInteraction): Promise<void> {
    const channelId = i.channelId;
    const channelSession = this.sessionManager.getChannelSession(channelId);
    if (!channelSession) {
      await i.reply({ content: `No active agent session in this channel. @mention me to start one.`, flags: MessageFlags.Ephemeral });
      return;
    }

    // operator (bound user) OR allowlisted — matches the @mention flow.
    const isOperator = i.user.id === channelSession.userId || this.allowedUserIds.includes(i.user.id);
    if (!isOperator) {
      await i.reply({ content: `⛔ \`/session\` is operator-only.`, flags: MessageFlags.Ephemeral });
      return;
    }

    const agentType = channelSession.agentType;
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
      this.terminalManager.resetConversation(channelId, agentType);  // active slot only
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

  // ───────────────────────────── DM control-plane ─────────────────────────────

  private async handleDM(
    userId: string,
    channelId: string,
    text: string,
    say: (msg: string) => Promise<void>
  ): Promise<void> {
    const trimmedText = text.trim();
    const upperText = trimmedText.toUpperCase();

    // Session token registration (8-char hex) — auth-exempt bootstrap.
    if (/^[A-F0-9]{8}$/.test(upperText)) {
      const session = this.sessionManager.getSessionByToken(upperText);
      if (session) {
        this.sessionManager.updateSessionUser(upperText, userId, channelId);
        await say(
          `✅ Session configured!\n` +
          `Working directory: \`${session.workingDirectory}\`\n\n` +
          `Now **@mention** me in any channel where I'm a member and I'll start a coding agent automatically.`
        );
      } else {
        await say(`❌ Invalid session token \`${upperText}\`. Please check and try again.\n\nThe token is 8 characters like \`A1B2C3D4\` — shown in the server terminal at startup.`);
      }
      return;
    }

    const lowerText = trimmedText.toLowerCase();

    // Command: agent <type> - Set default agent type (persisted per-user)
    const agentMatch = lowerText.match(/^!?agent\s+(\S+)$/);
    if (agentMatch) {
      const type = agentMatch[1];
      if (type !== 'claude' && type !== 'codex') {
        await say(`❌ Unknown agent type: \`${type}\`. Use \`claude\` or \`codex\`.`);
      } else {
        this.sessionManager.setUserDefaultAgent(userId, type as AgentType);
        await say(`✅ Default agent set to \`${type}\` for your new channels.`);
      }
      return;
    }

    // Command: agent - Show current default
    if (lowerText === 'agent' || lowerText === '!agent') {
      await say(`🤖 Default agent: \`${this.getDefaultAgentType(userId)}\`\n\nTo change: \`agent claude\` or \`agent codex\``);
      return;
    }

    // Command: help - Show available commands
    if (lowerText === 'help' || lowerText === '!help') {
      await this.handleDMHelpCommand(userId, say);
      return;
    }

    const session = this.sessionManager.getSessionByUserId(userId);
    if (!session) {
      await say(
        `Welcome! To get started:\n` +
        `1. Run \`npm start\` on your server\n` +
        `2. Copy the **SESSION TOKEN** shown (8 characters like \`A1B2C3D4\`)\n` +
        `3. Send me that token here\n\n` +
        `⚠️ Send the session token, not your Discord user ID!\n\n` +
        `**DM Commands:**\n` +
        `• \`agent\` - Show your default agent\n` +
        `• \`agent <claude|codex>\` - Set your default agent\n` +
        `• \`help\` - Show this help`
      );
      return;
    }

    await say(
      `✅ You're connected! Session token: \`${session.token}\`\n` +
      `Working directory: \`${session.workingDirectory}\`\n\n` +
      `**@mention** me in any channel to start an agent session.\n\n` +
      `**DM Commands:**\n` +
      `• \`agent\` - Show your default agent\n` +
      `• \`agent <claude|codex>\` - Set your default agent\n` +
      `• \`help\` - Show available commands`
    );
  }

  private async handleDMHelpCommand(userId: string, say: (msg: string) => Promise<void>): Promise<void> {
    const session = this.sessionManager.getSessionByUserId(userId);

    let status = '';
    if (session) {
      status = `**Status:** Connected (session: \`${session.token}\`)\n\n`;
    }

    await say(
      `${status}**DM Commands:**\n` +
      `• \`<8-char token>\` - Connect with a session token\n` +
      `• \`agent\` - Show current default agent\n` +
      `• \`agent <claude|codex>\` - Set default agent type\n` +
      `• \`help\` - Show this help\n\n` +
      `**Slash Commands:**\n` +
      `• \`/reset\` - Start a new conversation\n` +
      `• \`/interrupt\` - Stop current operation\n` +
      `• \`/compact\` - Compact Claude Code context\n` +
      `• \`/agent <claude|codex>\` - Switch agent type\n` +
      `• \`/context\` - Show usage stats\n` +
      `• \`/debug\` - Show terminal output\n` +
      `• \`/session set|show|clear\` - Repoint/inspect the channel's session id (operator-only)\n` +
      `_To resume an id from the other agent, \`/agent type:<other>\` first, then \`/session set\`._`
    );
  }

  // ───────────────────────────── Channel agent flow ─────────────────────────────

  private async handleChannelMessage(
    channelId: string,
    userId: string,
    text: string,
    files: string[] = []
  ): Promise<void> {
    let channelSession = this.sessionManager.getChannelSession(channelId);

    if (!channelSession) {
      // Lazy-spawn for the bound operator; otherwise refuse (auth gate, Q7).
      const session = this.sessionManager.getSessionByUserId(userId);
      if (session) {
        await this.spawnClaudeCodeForChannel(channelId, session.token, userId);
        await new Promise(resolve => setTimeout(resolve, 2000));
      } else if (this.allowedUserIds.includes(userId)) {
        await this.sendToChannel(channelId, `No agent is running in this channel yet — the operator needs to start one first.`);
        return;
      } else {
        await this.sendToChannel(channelId, `Please DM me your session token first to set up an agent.`);
        return;
      }
    } else if (channelSession.userId !== userId && !this.allowedUserIds.includes(userId)) {
      // Existing session driven by someone who isn't the operator or allowlisted.
      await this.sendToChannel(channelId, `⛔ <@${userId}> you're not authorized to use this agent.`);
      return;
    }

    const updatedSession = this.sessionManager.getChannelSession(channelId);
    if (!updatedSession) return;

    // Append attachment paths so the agent can read them.
    let messageWithFiles = text;
    if (files.length > 0) {
      const fileList = files.map(f => `  - ${f}`).join('\n');
      messageWithFiles = `${text}\n\n[Attached files saved to:\n${fileList}]`;
    }

    // Notify if a turn is already running (terminal-manager queues it).
    if (this.terminalManager.isChannelBusy(channelId)) {
      const queuePos = this.terminalManager.getQueueLength(channelId) + 1;
      await this.sendToChannel(channelId, `⏳ Agent is busy. Your message is queued (position ${queuePos}).`);
    }

    const userToken = this.sessionManager.getOAuthTokenForUser(userId);
    const oauthTokenValue = userToken?.token;

    let success = await this.terminalManager.sendInput(updatedSession.terminalId, messageWithFiles, oauthTokenValue);
    if (!success) {
      // Terminal not found - respawn and retry.
      console.log(`[Channel ${channelId}] Terminal not found, respawning...`);
      await this.spawnClaudeCodeForChannel(channelId, updatedSession.sessionToken, userId);
      await new Promise(resolve => setTimeout(resolve, 1000));
      const newSession = this.sessionManager.getChannelSession(channelId);
      if (newSession) {
        success = await this.terminalManager.sendInput(newSession.terminalId, messageWithFiles, oauthTokenValue);
        if (!success) {
          await this.sendToChannel(channelId, `Failed to start the agent. Please try again.`);
        }
      }
    }
  }

  // Callback: a queued message starts processing.
  async handleQueueProcess(channelId: string, message: string): Promise<void> {
    try {
      const displayMessage = message.length > 100 ? message.substring(0, 97) + '...' : message;
      await this.sendToChannel(channelId, `▶️ Processing message: "${displayMessage}"`);
    } catch (error) {
      console.error('[DiscordBot] Error posting queue process notification:', error);
    }
  }

  // Callback: an agent turn completes.
  async handleAgentTurnComplete(channelId: string): Promise<void> {
    try {
      await this.sendToChannel(channelId, `⏸️ Agent turn complete`);
    } catch (error) {
      console.error('[DiscordBot] Error posting agent turn complete notification:', error);
    }
  }

  // Resolution order: per-user persisted setting → DEFAULT_AGENT env → 'claude'.
  private getDefaultAgentType(userId?: string): AgentType {
    if (userId) {
      const userDefault = this.sessionManager.getUserDefaultAgent(userId);
      if (userDefault) return userDefault;
    }
    const envDefault = process.env.DEFAULT_AGENT?.toLowerCase();
    if (envDefault === 'codex') return 'codex';
    return 'claude';
  }

  private async spawnAgentForChannel(
    channelId: string,
    sessionToken: string,
    userId: string,
    announce: boolean = true,
    agentType?: AgentType
  ): Promise<void> {
    const session = this.sessionManager.getSessionByToken(sessionToken);
    if (!session) {
      console.error('Session not found:', sessionToken);
      return;
    }

    // Resolution: explicit arg → persisted channel agent (survives bot restart) → user/env default.
    const existingChannelSession = this.sessionManager.getChannelSession(channelId);
    const effectiveAgentType = agentType || existingChannelSession?.agentType || this.getDefaultAgentType(userId);

    const userToken = this.sessionManager.getOAuthTokenForUser(userId);
    const oauthTokenValue = userToken?.token;

    // Create channel session first (placeholder terminalId, updated after spawn).
    const channelSession = this.sessionManager.createChannelSession(
      channelId,
      sessionToken,
      userId,
      '',
      effectiveAgentType
    );

    try {
      const terminal = await this.terminalManager.spawnAgent(channelId, effectiveAgentType, oauthTokenValue);

      channelSession.terminalId = terminal.id;
      this.sessionManager.updateChannelSessionTerminal(channelId, terminal.id);

      const tokenInfo = userToken ? `\nUsing token: \`${userToken.alias}\`` : '';
      const agentLabel = effectiveAgentType === 'claude' ? 'Claude Code' : 'Codex';

      if (announce) {
        await this.sendToChannel(
          channelId,
          `${agentLabel} started! Send a message to interact with it.\n` +
          `Working directory: \`${session.workingDirectory}\`${tokenInfo}`
        );
      }

      console.log(`Spawned ${agentLabel} for channel ${channelId}${userToken ? ` using token ${userToken.alias}` : ''}`);
    } catch (error) {
      console.error(`Failed to spawn ${effectiveAgentType}:`, error);
      this.sessionManager.removeChannelSession(channelId);
      if (announce) {
        await this.sendToChannel(channelId, `Failed to start agent. Please try again.`);
      }
    }
  }

  // Backwards-compatible alias
  private async spawnClaudeCodeForChannel(channelId: string, sessionToken: string, userId: string): Promise<void> {
    return this.spawnAgentForChannel(channelId, sessionToken, userId, true);
  }

  async restorePersistedChannelSessions(): Promise<void> {
    const sessions = this.sessionManager
      .getAllChannelSessions()
      .filter((channelSession) => channelSession.agentType === 'codex');
    if (sessions.length === 0) {
      console.log('[Restore] No persisted Codex channel sessions to restore');
      return;
    }

    console.log(`[Restore] Restoring ${sessions.length} persisted Codex channel session(s)`);
    for (const channelSession of sessions) {
      if (channelSession.terminalId && this.terminalManager.getTerminal(channelSession.terminalId)) {
        console.log(`[Restore] Channel ${channelSession.channelId} already has a live terminal`);
        continue;
      }

      const session = this.sessionManager.getSessionByToken(channelSession.sessionToken);
      if (!session) {
        console.warn(`[Restore] Skipping channel ${channelSession.channelId}: session token ${channelSession.sessionToken} no longer exists`);
        continue;
      }

      try {
        console.log(`[Restore] Respawning ${channelSession.agentType} for channel ${channelSession.channelId}`);
        await this.spawnAgentForChannel(
          channelSession.channelId,
          channelSession.sessionToken,
          channelSession.userId,
          false,
          channelSession.agentType
        );
      } catch (error) {
        console.error(`[Restore] Failed to restore channel ${channelSession.channelId}:`, error);
      }
    }
  }

  // ───────────────────────────── Egress / orchestrator ─────────────────────────────

  private async getSendableChannel(channelId: string): Promise<SendableChannels | null> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (channel && channel.isSendable()) return channel;
    } catch (error) {
      console.error(`[Discord] Could not fetch channel ${channelId}:`, error);
    }
    return null;
  }

  // Send text to a channel, chunking on the 2000-char cap or falling back to a file.
  async sendToChannel(channelId: string, content: string): Promise<void> {
    if (!content || content.length === 0) return;
    const channel = await this.getSendableChannel(channelId);
    if (!channel) return;

    const result = splitForDiscord(content);
    if (result.mode === 'file') {
      await retryDiscordCall(
        () => channel.send({ files: [new AttachmentBuilder(Buffer.from(result.content), { name: 'message.md' })] }).then(() => undefined),
        `send(file) to ${channelId}`
      );
      return;
    }

    for (let idx = 0; idx < result.parts.length; idx++) {
      const part = result.parts[idx];
      if (part.length === 0) continue;
      await retryDiscordCall(() => channel.send(part).then(() => undefined), `send(chunk ${idx + 1}/${result.parts.length}) to ${channelId}`);
      if (idx < result.parts.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 300)); // rate-limit safety
      }
    }
  }

  private async sendFile(channelId: string, buffer: Buffer, filename: string): Promise<void> {
    const channel = await this.getSendableChannel(channelId);
    if (!channel) return;
    await retryDiscordCall(
      () => channel.send({ files: [new AttachmentBuilder(buffer, { name: filename })] }).then(() => undefined),
      `send(attachment ${filename}) to ${channelId}`
    );
  }

  // HTTP server that receives messages from the MCP server / Codex bridge helper.
  startOrchestratorServer(port: number): void {
    this.orchestratorServer = http.createServer(async (req, res) => {
      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
          try {
            const data = JSON.parse(body);
            await this.handleMCPMessage(data);
            res.writeHead(200);
            res.end('OK');
          } catch (error) {
            console.error('Error handling MCP message:', error);
            res.writeHead(500);
            res.end('Error');
          }
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    this.orchestratorServer.listen(port, () => {
      console.log(`Orchestrator server listening on port ${port}`);
    });
  }

  private async handleMCPMessage(data: any): Promise<void> {
    const { type, channelId, content, filename, fileContent, mentionText } = data;

    const channelSession = this.sessionManager.getChannelSession(channelId);
    const userId = channelSession?.userId;

    switch (type) {
      case 'markdown':
        await this.sendToChannel(channelId, content ?? '');
        return;

      case 'mention': {
        const mention = userId ? `<@${userId}>` : '';
        await this.sendToChannel(channelId, `${mention} ${mentionText ?? content ?? ''}`.trim());
        return;
      }

      case 'action':
        await this.sendToChannel(channelId, `🔄 ${content ?? ''}`);
        return;

      case 'result':
        await this.sendToChannel(channelId, `✅ ${content ?? ''}`);
        return;

      case 'file':
        await this.sendFile(channelId, Buffer.from(fileContent ?? ''), filename || 'file.txt');
        return;

      case 'file_upload': {
        const { base64Content, title } = data;
        await this.sendFile(channelId, Buffer.from(base64Content ?? '', 'base64'), filename || title || 'file');
        return;
      }

      default:
        console.log('Unknown MCP message type:', type);
        return;
    }
  }

  // ───────────────────────────── Inbound attachments ─────────────────────────────

  private async processMessageFiles(message: Message, channelId: string): Promise<string[]> {
    const downloaded: string[] = [];
    for (const attachment of message.attachments.values()) {
      const filePath = await this.downloadAttachment(attachment.url, attachment.name, channelId);
      if (filePath) downloaded.push(filePath);
    }
    return downloaded;
  }

  // Discord CDN links are signed/public — fetch directly, no auth header.
  private async downloadAttachment(url: string, name: string, channelId: string): Promise<string | null> {
    try {
      const tmpDir = path.join(this.appDirectory, '.claude-minion', 'tmp', channelId);
      fs.mkdirSync(tmpDir, { recursive: true });

      const safeName = (name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
      const filePath = path.join(tmpDir, `${Date.now()}-${safeName}`);

      const response = await fetch(url);
      if (!response.ok) {
        console.error(`Failed to download attachment ${name}: HTTP ${response.status}`);
        return null;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      fs.writeFileSync(filePath, buffer);
      console.log(`Downloaded attachment: ${filePath} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`);
      return filePath;
    } catch (error) {
      console.error('Error downloading attachment:', error);
      return null;
    }
  }

  // ───────────────────────────── Lifecycle ─────────────────────────────

  private buildCommands() {
    return [
      new SlashCommandBuilder().setName('reset').setDescription('Start a fresh conversation for the current channel agent.'),
      new SlashCommandBuilder().setName('interrupt').setDescription('Send Ctrl+C to the current channel agent and clear queued work.'),
      new SlashCommandBuilder().setName('compact').setDescription('Ask Claude Code to compact the conversation context (Claude only).'),
      new SlashCommandBuilder().setName('context').setDescription('Show the latest recorded usage stats for the channel.'),
      new SlashCommandBuilder().setName('debug').setDescription('Show recent terminal output (only visible to you).'),
      new SlashCommandBuilder()
        .setName('agent')
        .setDescription('Show or switch the channel agent (claude/codex).')
        .addStringOption(o =>
          o.setName('type')
            .setDescription('Agent to switch to')
            .addChoices({ name: 'claude', value: 'claude' }, { name: 'codex', value: 'codex' })
        ),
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
    ].map(c => c.toJSON());
  }

  async registerSlashCommands(): Promise<void> {
    if (!this.guildId) {
      console.warn('[Discord] DISCORD_GUILD_ID not set — skipping guild slash-command registration');
      return;
    }
    try {
      const rest = new REST().setToken(this.botToken);
      await rest.put(Routes.applicationGuildCommands(this.clientId, this.guildId), { body: this.buildCommands() });
      console.log('[Discord] Registered guild slash commands');
    } catch (error) {
      console.error('[Discord] Failed to register slash commands:', error);
    }
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.client.once(Events.ClientReady, (c) => {
        this.botUserId = c.user.id;
        console.log(`⚡️ Discord bot is running! Bot ID: ${this.botUserId}`);
        resolve();
      });
      this.client.login(this.botToken).catch(reject);
    });
    await this.registerSlashCommands();
  }

  async stop(): Promise<void> {
    await this.client.destroy();
    if (this.orchestratorServer) {
      this.orchestratorServer.close();
    }
  }

  // Send a DM to a user (used for restart notifications).
  async sendDirectMessage(userId: string, text: string): Promise<void> {
    try {
      const user = await this.client.users.fetch(userId);
      await user.send(text);
    } catch (error) {
      console.error(`[Discord] Failed to DM user ${userId}:`, error);
    }
  }
}
