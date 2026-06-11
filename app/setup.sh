#!/bin/bash

set -e

echo "═══════════════════════════════════════════════════════════"
echo "        Agent Discord - Setup Script"
echo "═══════════════════════════════════════════════════════════"
echo ""

# Check for Node.js
if ! command -v node &> /dev/null; then
    echo "Error: Node.js is not installed"
    echo "Please install Node.js 18+ from https://nodejs.org/"
    exit 1
fi

NODE_VERSION=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_VERSION" -lt 18 ]; then
    echo "Error: Node.js 18+ is required (found v$NODE_VERSION)"
    exit 1
fi

echo "✓ Node.js $(node -v) detected"

# Check for npm
if ! command -v npm &> /dev/null; then
    echo "Error: npm is not installed"
    exit 1
fi

echo "✓ npm $(npm -v) detected"

# Check for Claude CLI
if ! command -v claude &> /dev/null; then
    echo "Warning: Claude CLI not found"
    echo "Install it with: npm install -g @anthropic-ai/claude-code"
fi

# Check for Codex CLI
if ! command -v codex &> /dev/null; then
    echo "Warning: Codex CLI not found"
    echo "Install Codex and make sure the 'codex' command is on PATH if you want Codex support"
fi

# Install dependencies
echo ""
echo "Installing dependencies..."
npm install

# node-pty ships a prebuilt 'spawn-helper' that npm can extract without the
# execute bit; restore it so PTY spawning works (posix_spawnp would fail otherwise).
find node_modules/node-pty/prebuilds -name spawn-helper -exec chmod +x {} \; 2>/dev/null || true

# Build the project
echo ""
echo "Building..."
npm run build

# Create projects directory if it doesn't exist
if [ ! -d "../projects" ]; then
    mkdir -p ../projects
    echo "✓ Created ../projects directory"
fi

# Check for .env file at root level
if [ ! -f "../.env" ]; then
    echo ""
    echo "═══════════════════════════════════════════════════════════"
    echo "  CONFIGURATION REQUIRED"
    echo "═══════════════════════════════════════════════════════════"
    echo ""
    echo "No .env file found. Creating from template..."
    cp ../.env.example ../.env
    echo ""
    echo "Please edit .env (in root directory) and add your tokens:"
    echo "  - DISCORD_BOT_TOKEN (from the Bot tab)"
    echo "  - DISCORD_CLIENT_ID (application ID)"
    echo "  - DISCORD_GUILD_ID (your server ID)"
    echo "  - CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY for Claude Code"
    echo "  - OPENAI_API_KEY or codex login auth for Codex"
    echo ""
    echo "Create your Discord application at:"
    echo "  https://discord.com/developers/applications"
    echo "  (enable the MESSAGE CONTENT intent on the Bot tab)"
    echo ""
    exit 0
fi

echo ""
echo "═══════════════════════════════════════════════════════════"
echo "  SETUP COMPLETE!"
echo "═══════════════════════════════════════════════════════════"
echo ""
echo "To start the bot, run:"
echo "  cd app && npm start"
echo ""
echo "Working directory: ../projects"
echo ""
