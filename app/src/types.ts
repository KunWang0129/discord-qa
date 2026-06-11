import { AgentType } from './agents/index.js';
export { AgentType };

export interface Session {
  token: string;
  userId: string;
  dmChannelId: string;
  createdAt: Date;
  workingDirectory: string;
}

// OAuth token with alias for multi-token support
export interface OAuthToken {
  alias: string;           // User-friendly name (e.g., "work", "personal")
  token: string;           // The actual OAuth token
  isDefault?: boolean;     // Whether this is the default token
}

// Per-user settings stored persistently
export interface UserSettings {
  userId: string;
  selectedTokenAlias: string;  // Which token alias the user has selected
  defaultAgent?: AgentType;    // Preferred agent type for new channels
  updatedAt: Date;
}

export interface ChannelSession {
  channelId: string;
  sessionToken: string;
  userId: string;
  terminalId: string;
  agentType: AgentType;
  createdAt: Date;
}

export interface TerminalInstance {
  id: string;
  channelId: string;
  pty: any; // node-pty IPty
  lastActivity: Date;
}

export interface MCPMessage {
  type: 'markdown' | 'mention' | 'file' | 'file_upload' | 'action' | 'result';
  channelId: string;
  content?: string;
  filename?: string;
  title?: string;
  fileContent?: string;
  base64Content?: string;
  mentionUser?: boolean;
  mentionText?: string;
}
