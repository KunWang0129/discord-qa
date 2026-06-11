import * as pty from 'node-pty';
import { v4 as uuidv4 } from 'uuid';
import { TerminalInstance } from './types.js';
import * as path from 'path';
import * as fs from 'fs';
import { execSync } from 'child_process';
import { AgentType, AgentStrategy, createAgentStrategy } from './agents/index.js';

// Dynamic import for strip-ansi (ESM module)
let stripAnsi: (text: string) => string;

async function initStripAnsi() {
  const module = await import('strip-ansi');
  stripAnsi = module.default;
}

initStripAnsi();

interface QueuedMessage {
  input: string;
  resolve: (success: boolean) => void;
  oauthToken?: string;  // Store token at queue time so it's used when processed
}

export class TerminalManager {
  private terminals: Map<string, TerminalInstance> = new Map();
  private outputBuffers: Map<string, string[]> = new Map();
  private workingDirectory: string;
  private appDirectory: string;
  private mcpConfigs: Map<string, string> = new Map(); // channelId -> mcpConfigPath
  private sessionIds: Map<string, Partial<Record<AgentType, string>>> = new Map(); // channelId -> { claude?, codex? }
  private sessionIdsFilePath: string; // Path to persist session IDs (agent-keyed)
  private legacySessionIdsFilePath: string; // Old single-agent file for one-time migration
  private busyChannels: Set<string> = new Set(); // channels with running commands
  private interruptedChannels: Set<string> = new Set(); // channels that were interrupted and waiting for shell to be ready
  private messageQueues: Map<string, QueuedMessage[]> = new Map(); // channelId -> queued messages
  private awaitingSessionId: Set<string> = new Set(); // channels waiting to capture session_id from output
  private latestUsageStats: Map<string, any> = new Map(); // channelId -> latest usage stats
  private agentStrategies: Map<string, AgentStrategy> = new Map(); // channelId -> strategy
  private onQueueProcessCallback?: (channelId: string, message: string) => Promise<void>;
  private onAgentTurnCompleteCallback?: (channelId: string) => Promise<void>;

  constructor(
    workingDirectory: string,
    appDirectory: string,
    onQueueProcess?: (channelId: string, message: string) => Promise<void>,
    onAgentTurnComplete?: (channelId: string) => Promise<void>
  ) {
    this.workingDirectory = workingDirectory;
    this.appDirectory = appDirectory;
    this.sessionIdsFilePath = path.join(workingDirectory, '.minion-agent-sessions.json');
    this.legacySessionIdsFilePath = path.join(workingDirectory, '.minion-claude-sessions.json');
    this.onQueueProcessCallback = onQueueProcess;
    this.onAgentTurnCompleteCallback = onAgentTurnComplete;
    this.loadSessionIds();
  }

  // Load persisted session IDs from disk (agent-keyed format).
  // Falls back to legacy single-agent format and migrates it forward.
  private loadSessionIds(): void {
    try {
      if (fs.existsSync(this.sessionIdsFilePath)) {
        const data = JSON.parse(fs.readFileSync(this.sessionIdsFilePath, 'utf-8'));
        for (const [channelId, value] of Object.entries(data)) {
          if (typeof value === 'string') {
            // Defensive: tolerate stray legacy entry written into the new file
            this.sessionIds.set(channelId, { claude: value });
          } else if (value && typeof value === 'object') {
            this.sessionIds.set(channelId, value as Partial<Record<AgentType, string>>);
          }
        }
        console.log(`[SessionIds] Loaded ${this.sessionIds.size} persisted session entries`);
      } else if (fs.existsSync(this.legacySessionIdsFilePath)) {
        const data = JSON.parse(fs.readFileSync(this.legacySessionIdsFilePath, 'utf-8'));
        for (const [channelId, sessionId] of Object.entries(data)) {
          this.sessionIds.set(channelId, { claude: sessionId as string });
        }
        console.log(`[SessionIds] Migrated ${this.sessionIds.size} legacy claude session(s) → agent-keyed format`);
        this.saveSessionIds();
      }
    } catch (error) {
      console.error('[SessionIds] Error loading session IDs:', error);
    }
  }

  // Save session IDs to disk
  private saveSessionIds(): void {
    try {
      const data: Record<string, Partial<Record<AgentType, string>>> = {};
      this.sessionIds.forEach((v, k) => data[k] = v);
      fs.writeFileSync(this.sessionIdsFilePath, JSON.stringify(data, null, 2));
    } catch (error) {
      console.error('[SessionIds] Error saving session IDs:', error);
    }
  }

  private getStoredSessionId(channelId: string, agentType: AgentType): string | undefined {
    return this.sessionIds.get(channelId)?.[agentType];
  }

  private setStoredSessionId(channelId: string, agentType: AgentType, sessionId: string): void {
    const entry = this.sessionIds.get(channelId) || {};
    entry[agentType] = sessionId;
    this.sessionIds.set(channelId, entry);
  }

  private clearStoredSessionId(channelId: string, agentType: AgentType): void {
    const entry = this.sessionIds.get(channelId);
    if (!entry) return;
    delete entry[agentType];
    if (Object.keys(entry).length === 0) {
      this.sessionIds.delete(channelId);
    } else {
      this.sessionIds.set(channelId, entry);
    }
  }

  // Get or create agent strategy for a channel
  getAgentStrategy(channelId: string): AgentStrategy | undefined {
    return this.agentStrategies.get(channelId);
  }

  // Set agent strategy for a channel
  setAgentStrategy(channelId: string, strategy: AgentStrategy): void {
    this.agentStrategies.set(channelId, strategy);
  }

  async spawnAgent(channelId: string, agentType: AgentType = 'claude', oauthToken?: string): Promise<TerminalInstance> {
    const id = uuidv4();
    const strategy = createAgentStrategy(agentType);
    this.agentStrategies.set(channelId, strategy);

    // Create MCP config using the strategy
    const mcpConfigPath = strategy.createMcpConfig({
      channelId,
      appDirectory: this.appDirectory,
      workingDirectory: this.workingDirectory,
    });

    // Store MCP config path for this channel
    this.mcpConfigs.set(channelId, mcpConfigPath);

    // Spawn a shell for running agent commands
    const shell = process.platform === 'win32' ? 'powershell.exe' : 'bash';

    // Build environment with optional token override.
    // ORCHESTRATOR_URL is set so codex's MCP child (which inherits from PTY) hits the right port;
    // claude-strategy still overrides this in its own MCP env block, so this is effectively
    // codex-only but harmless to set unconditionally.
    const orchestratorPort = process.env.ORCHESTRATOR_PORT || '3000';
    const spawnEnv: Record<string, string | undefined> = {
      ...process.env,
      TERM: 'xterm-256color',
      CHANNEL_ID: channelId,
      ORCHESTRATOR_URL: `http://localhost:${orchestratorPort}`,
    };

    // Remove CLAUDECODE env var to prevent "nested session" detection
    delete spawnEnv.CLAUDECODE;

    // Apply agent-specific env vars (CODEX_HOME is always set for codex; token is optional)
    const agentEnv = strategy.getEnvVars({ oauthToken, workingDirectory: this.workingDirectory });
    Object.assign(spawnEnv, agentEnv);
    if (oauthToken) {
      console.log(`[Terminal ${channelId}] Using ${agentType} with specific token`);
    }

    const ptyProcess = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: 120,
      rows: 40,
      cwd: this.workingDirectory,
      env: spawnEnv,
    });

    const terminal: TerminalInstance = {
      id,
      channelId,
      pty: ptyProcess,
      lastActivity: new Date(),
    };

    this.terminals.set(id, terminal);
    this.outputBuffers.set(id, []);

    // Collect output and log for debugging
    ptyProcess.onData((data: string) => {
      const buffer = this.outputBuffers.get(id);
      if (buffer) {
        buffer.push(data);
        if (buffer.length > 1000) {
          buffer.shift();
        }
      }
      terminal.lastActivity = new Date();
      const cleanData = stripAnsi ? stripAnsi(data) : data;
      if (cleanData.trim()) {
        console.log(`[Terminal ${channelId}] ${cleanData}`);
      }

      // Extract session_id from output using agent strategy
      if (this.awaitingSessionId.has(channelId)) {
        const extractedSessionId = strategy.parseSessionId(cleanData);
        if (extractedSessionId) {
          this.setStoredSessionId(channelId, strategy.type, extractedSessionId);
          this.awaitingSessionId.delete(channelId);
          this.saveSessionIds();
          console.log(`[Session] Captured ${strategy.type} session ID for channel ${channelId}: ${extractedSessionId.substring(0, 8)}...`);
        }
      }

      // Extract usage stats using agent strategy
      const usage = strategy.parseUsageStats(cleanData);
      if (usage) {
        this.latestUsageStats.set(channelId, usage);
        console.log(`[Usage] Captured usage stats for channel ${channelId}`);
      }

      // Detect when command finishes using agent strategy's done marker
      if (this.busyChannels.has(channelId)) {
        const lines = cleanData.split('\n');
        for (const line of lines) {
          if (strategy.isDoneMarker(line)) {
            const wasInterrupted = this.interruptedChannels.has(channelId);

            this.busyChannels.delete(channelId);
            this.interruptedChannels.delete(channelId);

            if (wasInterrupted) {
              console.log(`[Terminal ${channelId}] Shell ready after interrupt — processing queued messages`);
            } else {
              console.log(`[Terminal ${channelId}] ${agentType} command finished`);
            }

            if (!wasInterrupted && this.onAgentTurnCompleteCallback) {
              this.onAgentTurnCompleteCallback(channelId).catch(err => {
                console.error('[AgentTurnComplete] Error in callback:', err);
              });
            }

            this.processQueue(channelId);
            break;
          }
        }
      }
    });

    ptyProcess.onExit(({ exitCode }) => {
      console.log(`Terminal ${id} exited with code ${exitCode}`);
      this.terminals.delete(id);
      this.outputBuffers.delete(id);
    });

    // Wait a moment for shell to initialize
    await new Promise(resolve => setTimeout(resolve, 500));

    return terminal;
  }

  // Backwards-compatible alias
  async spawnClaudeCode(channelId: string, oauthToken?: string): Promise<TerminalInstance> {
    return this.spawnAgent(channelId, 'claude', oauthToken);
  }

  // Queue a message to be sent to agent (handles busy state)
  async sendInput(terminalId: string, input: string, oauthToken?: string): Promise<boolean> {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      console.error(`Terminal ${terminalId} not found`);
      return false;
    }

    const channelId = terminal.channelId;

    if (this.busyChannels.has(channelId)) {
      console.log(`[Queue] Channel ${channelId} is busy, queuing message`);
      return new Promise((resolve) => {
        const queue = this.messageQueues.get(channelId) || [];
        queue.push({ input, resolve, oauthToken });
        this.messageQueues.set(channelId, queue);
      });
    }

    return this.sendInputNow(terminalId, input, oauthToken);
  }

  // Actually send input to agent (internal method)
  private sendInputNow(terminalId: string, input: string, oauthToken?: string): boolean {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      console.error(`Terminal ${terminalId} not found`);
      return false;
    }

    const channelId = terminal.channelId;
    const mcpConfigPath = this.mcpConfigs.get(channelId);
    if (!mcpConfigPath) {
      console.error(`MCP config not found for channel ${channelId}`);
      return false;
    }

    const strategy = this.agentStrategies.get(channelId);
    if (!strategy) {
      console.error(`No agent strategy found for channel ${channelId}`);
      return false;
    }

    // Mark channel as busy
    this.busyChannels.add(channelId);

    const existingSessionId = this.getStoredSessionId(channelId, strategy.type);

    // Build command using agent strategy
    const cmd = strategy.buildCommand(input, {
      mcpConfigPath,
      sessionId: existingSessionId,
      oauthToken,
      workingDirectory: this.workingDirectory,
      channelId,
    });

    if (!existingSessionId) {
      this.awaitingSessionId.add(channelId);
    }

    const tokenLog = oauthToken ? ' (token provided)' : '';
    const sessionLog = existingSessionId ? ` --resume "${existingSessionId.substring(0, 8)}..."` : ' (new conversation)';
    console.log(`[Sending to ${strategy.type}] ${strategy.type} -p "..."${sessionLog}${tokenLog}`);

    terminal.pty.write(cmd + '\r');
    terminal.lastActivity = new Date();
    return true;
  }

  // Process next message in the queue for a channel
  private processQueue(channelId: string): void {
    const queue = this.messageQueues.get(channelId);
    if (!queue || queue.length === 0) {
      return;
    }

    const terminal = this.getTerminalByChannelId(channelId);
    if (!terminal) {
      this.messageQueues.delete(channelId);
      return;
    }

    const next = queue.shift()!;
    console.log(`[Queue] Processing next message for channel ${channelId}`);

    if (this.onQueueProcessCallback) {
      this.onQueueProcessCallback(channelId, next.input).catch(err => {
        console.error('[Queue] Error in callback:', err);
      });
    }

    const success = this.sendInputNow(terminal.id, next.input, next.oauthToken);
    next.resolve(success);
  }

  isChannelBusy(channelId: string): boolean {
    return this.busyChannels.has(channelId);
  }

  getQueueLength(channelId: string): number {
    return this.messageQueues.get(channelId)?.length || 0;
  }

  sendRawInput(terminalId: string, input: string): boolean {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      console.error(`Terminal ${terminalId} not found`);
      return false;
    }

    terminal.pty.write(input);
    terminal.lastActivity = new Date();
    return true;
  }

  sendInterrupt(terminalId: string): boolean {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      console.error(`Terminal ${terminalId} not found`);
      return false;
    }

    const channelId = terminal.channelId;
    this.interruptedChannels.add(channelId);

    terminal.pty.write('\x03');
    terminal.lastActivity = new Date();
    console.log(`[Interrupt] Sent Ctrl+C to channel ${channelId}`);

    const ptyPid = terminal.pty.pid;
    if (ptyPid) {
      try {
        const children = execSync(
          `pgrep -P ${ptyPid} 2>/dev/null || true`,
          { encoding: 'utf-8', timeout: 3000 }
        ).trim();

        if (children) {
          const childPids = children.split('\n').filter(p => p.trim());
          for (const childPid of childPids) {
            try {
              process.kill(parseInt(childPid), 'SIGTERM');
              console.log(`[Interrupt] Sent SIGTERM to child process ${childPid} of PTY ${ptyPid}`);
            } catch (e: any) {
              if (e.code !== 'ESRCH') {
                console.error(`[Interrupt] Error killing child ${childPid}:`, e.message);
              }
            }
          }

          setTimeout(() => {
            for (const childPid of childPids) {
              try {
                process.kill(parseInt(childPid), 0);
                process.kill(parseInt(childPid), 'SIGKILL');
                console.log(`[Interrupt] Sent SIGKILL to stubborn process ${childPid}`);
              } catch (e: any) {
                // Process already gone — good
              }
            }
          }, 3000);
        }
      } catch (e: any) {
        console.error(`[Interrupt] Error finding child processes:`, e.message);
      }
    }

    setTimeout(() => {
      if (this.interruptedChannels.has(channelId)) {
        console.log(`[Interrupt] Safety timeout for channel ${channelId} — force-clearing busy state`);
        this.interruptedChannels.delete(channelId);
        this.busyChannels.delete(channelId);
        this.processQueue(channelId);
      }
    }, 10000);

    return true;
  }

  getOutput(terminalId: string, lines: number = 50): string[] {
    const buffer = this.outputBuffers.get(terminalId);
    if (!buffer) {
      return [];
    }

    const result = buffer.slice(-lines);
    return result.map(line => stripAnsi ? stripAnsi(line) : line);
  }

  getTerminal(terminalId: string): TerminalInstance | undefined {
    return this.terminals.get(terminalId);
  }

  getTerminalByChannelId(channelId: string): TerminalInstance | undefined {
    for (const terminal of this.terminals.values()) {
      if (terminal.channelId === channelId) {
        return terminal;
      }
    }
    return undefined;
  }

  killTerminal(terminalId: string): boolean {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      return false;
    }

    terminal.pty.kill();
    this.terminals.delete(terminalId);
    this.outputBuffers.delete(terminalId);
    return true;
  }

  killByChannelId(channelId: string): boolean {
    const terminal = this.getTerminalByChannelId(channelId);
    if (terminal) {
      return this.killTerminal(terminal.id);
    }
    return false;
  }

  getAllTerminals(): TerminalInstance[] {
    return Array.from(this.terminals.values());
  }

  resize(terminalId: string, cols: number, rows: number): boolean {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      return false;
    }

    terminal.pty.resize(cols, rows);
    return true;
  }

  resetConversation(channelId: string, agentType?: AgentType): void {
    // Clear only the slot for the requested agent (or the channel's current strategy).
    // Other agents' resumable threads are preserved.
    const targetAgent = agentType || this.agentStrategies.get(channelId)?.type;
    if (targetAgent) {
      this.clearStoredSessionId(channelId, targetAgent);
    } else {
      this.sessionIds.delete(channelId);
    }
    this.awaitingSessionId.delete(channelId);
    this.saveSessionIds();
    this.busyChannels.delete(channelId);
    this.interruptedChannels.delete(channelId);
    this.messageQueues.delete(channelId);
    console.log(`[Reset] Cleared ${targetAgent || 'all'} session(s) for channel ${channelId}`);
  }

  // Repoint a channel's stored id for `agentType` to an existing conversation.
  // Mirrors resetConversation's clearing (kills the in-flight capture race + busy/queue/
  // interrupted state), then sets the id. Fail-soft: no validation the id exists. Returns
  // the PREVIOUS id (undefined if none) so the caller can offer an undo.
  setSessionId(channelId: string, agentType: AgentType, sessionId: string): string | undefined {
    const previousId = this.getStoredSessionId(channelId, agentType);
    this.awaitingSessionId.delete(channelId);
    this.busyChannels.delete(channelId);
    this.interruptedChannels.delete(channelId);
    this.messageQueues.delete(channelId);
    this.setStoredSessionId(channelId, agentType, sessionId);
    this.saveSessionIds();
    console.log(`[Session] Repointed channel ${channelId} ${agentType} -> ${sessionId.substring(0, 8)}...`);
    return previousId;
  }

  clearBusyState(channelId: string): void {
    const queueLength = this.messageQueues.get(channelId)?.length || 0;
    this.messageQueues.delete(channelId);
    console.log(`[Interrupt] Cleared pre-interrupt queue for channel ${channelId}, dropped ${queueLength} stale message(s). Waiting for shell readiness...`);
  }

  // Get the stored session ID for a channel + agent. If agentType is omitted,
  // uses the channel's current active strategy.
  getSessionId(channelId: string, agentType?: AgentType): string | undefined {
    const targetAgent = agentType || this.agentStrategies.get(channelId)?.type;
    if (!targetAgent) return undefined;
    return this.getStoredSessionId(channelId, targetAgent);
  }

  // Channels (other than excludeChannelId) whose stored id for `agentType` equals sessionId.
  // Used to warn when `/session set` attaches an id another channel already points at.
  findChannelsWithSessionId(sessionId: string, agentType: AgentType, excludeChannelId?: string): string[] {
    const matches: string[] = [];
    this.sessionIds.forEach((entry, channelId) => {
      if (channelId === excludeChannelId) return;
      if (entry[agentType] === sessionId) matches.push(channelId);
    });
    return matches;
  }

  getMcpConfigPath(channelId: string): string | undefined {
    return this.mcpConfigs.get(channelId);
  }

  getLatestUsageStats(channelId: string): any | undefined {
    return this.latestUsageStats.get(channelId);
  }

  // Send input with JSON output format and return the parsed result
  // Note: This is primarily used by Claude strategy for /context command
  async sendInputWithJsonOutput(terminalId: string, input: string): Promise<any> {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      throw new Error(`Terminal ${terminalId} not found`);
    }

    const channelId = terminal.channelId;
    const mcpConfigPath = this.mcpConfigs.get(channelId);
    if (!mcpConfigPath) {
      throw new Error(`MCP config not found for channel ${channelId}`);
    }

    const strategy = this.agentStrategies.get(channelId);
    if (!strategy) {
      throw new Error(`No agent strategy found for channel ${channelId}`);
    }

    const existingSessionId = this.getStoredSessionId(channelId, strategy.type);

    // Build command using agent strategy
    const cmd = strategy.buildCommand(input, {
      mcpConfigPath,
      sessionId: existingSessionId,
      workingDirectory: this.workingDirectory,
      channelId,
    });

    console.log(`[/context] Sending via ${strategy.type}${existingSessionId ? ` --resume "${existingSessionId.substring(0, 8)}..."` : ''}`);

    this.busyChannels.add(channelId);

    return new Promise((resolve, reject) => {
      let output = '';
      let resolved = false;
      let sawDoneMarker = false;

      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.busyChannels.delete(channelId);
          reject(new Error('Timeout waiting for response'));
        }
      }, 60000);

      const tryParseResult = () => {
        // Try strategy-specific parsing first
        const usage = strategy.parseUsageStats(output);
        if (usage) return { type: 'result', usage };

        // Fallback: look for {"type":"result"...} JSON
        const startIdx = output.indexOf('{"type":"result"');
        if (startIdx === -1) return null;

        let braceCount = 0;
        let endIdx = -1;
        for (let i = startIdx; i < output.length; i++) {
          if (output[i] === '{') braceCount++;
          if (output[i] === '}') braceCount--;
          if (braceCount === 0) {
            endIdx = i + 1;
            break;
          }
        }

        if (endIdx === -1) return null;

        try {
          return JSON.parse(output.substring(startIdx, endIdx));
        } catch {
          return null;
        }
      };

      const dataHandler = (data: string) => {
        output += data;

        // Check for done marker using strategy
        const cleanData = stripAnsi ? stripAnsi(data) : data;
        const lines = cleanData.split('\n');
        for (const line of lines) {
          if (strategy.isDoneMarker(line) && !sawDoneMarker) {
            sawDoneMarker = true;
            break;
          }
        }

        if (sawDoneMarker && !resolved) {
          setTimeout(() => {
            if (!resolved) {
              const result = tryParseResult();
              if (result) {
                resolved = true;
                clearTimeout(timeout);
                this.busyChannels.delete(channelId);
                resolve(result);
              }
            }
          }, 500);
        }
      };

      terminal.pty.onData(dataHandler);
      terminal.pty.write(cmd + '\r');
      terminal.lastActivity = new Date();
    });
  }
}
