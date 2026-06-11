#!/bin/bash

# One-click launcher for Agent Discord with pm2 auto-restart

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$SCRIPT_DIR/app"

cd "$APP_DIR" || exit 1

# Check if pm2 is installed globally or locally
if command -v pm2 &> /dev/null; then
    PM2="pm2"
elif [ -f "$APP_DIR/node_modules/.bin/pm2" ]; then
    PM2="$APP_DIR/node_modules/.bin/pm2"
else
    echo "Installing pm2..."
    npm install pm2 --save-dev
    PM2="$APP_DIR/node_modules/.bin/pm2"
fi

# Stop existing instance if running
$PM2 delete discord-minion 2>/dev/null || true

# Create logs directory before starting
mkdir -p "$SCRIPT_DIR/logs"

# Start with pm2 - pm2 flags must come BEFORE "-- start"
echo "Starting Agent Discord with pm2..."
$PM2 start npm --name "discord-minion" \
    --time \
    --log "$SCRIPT_DIR/logs/minion.log" \
    --error "$SCRIPT_DIR/logs/minion-error.log" \
    -- start

# Save pm2 process list (for auto-restart on system reboot)
$PM2 save

echo ""
echo "═══════════════════════════════════════════════════════════"
echo "  Agent Discord is running with auto-restart!"
echo "═══════════════════════════════════════════════════════════"
echo ""
echo "Useful commands:"
echo "  $PM2 logs discord-minion    # View logs"
echo "  $PM2 status                 # Check status"
echo "  $PM2 restart discord-minion # Manual restart"
echo "  $PM2 stop discord-minion    # Stop the bot"
echo ""
echo "Logs are saved to: $SCRIPT_DIR/logs/"
echo ""

# Show initial logs
echo "Initial output:"
sleep 2
$PM2 logs discord-minion --lines 20 --nostream
