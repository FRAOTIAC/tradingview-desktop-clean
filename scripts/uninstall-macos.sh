#!/bin/zsh
set -euo pipefail

APP_PATH="/Applications/TradingView Clean.app"
DESKTOP_LINK="$HOME/Desktop/TradingView.app"
LOCK="/tmp/tv-clean.pid"

if [ -f "$LOCK" ]; then
  PID="$(cat "$LOCK" 2>/dev/null || true)"
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && ps -p "$PID" -o command= 2>/dev/null | grep -q "tv-clean.mjs"; then
    kill "$PID" 2>/dev/null || true
  fi
  rm -f "$LOCK"
fi

if [ -L "$DESKTOP_LINK" ] && [ "$(readlink "$DESKTOP_LINK")" = "$APP_PATH" ]; then
  rm -f "$DESKTOP_LINK"
  echo "Removed Desktop shortcut: $DESKTOP_LINK"
fi

if [ -d "$APP_PATH" ]; then
  rm -rf "$APP_PATH"
  echo "Removed: $APP_PATH"
fi

echo "Uninstalled TradingView Clean."
