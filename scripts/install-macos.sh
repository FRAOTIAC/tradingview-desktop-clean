#!/bin/zsh
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="/Applications/TradingView Clean.app"
TV_APP="/Applications/TradingView.app"
CREATE_DESKTOP=false

for arg in "$@"; do
  case "$arg" in
    --desktop) CREATE_DESKTOP=true ;;
  esac
done

if [ ! -d "$TV_APP" ]; then
  echo "Error: TradingView Desktop not found at $TV_APP" >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$candidate" ] && NODE_BIN="$candidate" && break
  done
fi

if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js (>= 22) is required. Install it via Homebrew: brew install node" >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js >= 22 is required (found v$("$NODE_BIN" -v))." >&2
  exit 1
fi

mkdir -p "$APP_PATH/Contents/MacOS" "$APP_PATH/Contents/Resources"

if [ -f "$TV_APP/Contents/Resources/icon.icns" ]; then
  cp "$TV_APP/Contents/Resources/icon.icns" "$APP_PATH/Contents/Resources/icon.icns"
fi

cat <<'EOF' > "$APP_PATH/Contents/Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>TradingView Clean</string>
  <key>CFBundleExecutable</key>
  <string>launcher</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>local.tradingview-desktop-clean.launcher</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>TradingView Clean</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
EOF

cat <<EOF > "$APP_PATH/Contents/MacOS/launcher"
#!/bin/zsh
export PATH="$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
LOCK="/tmp/tv-clean.pid"
SCRIPT="$REPO_DIR/tv-clean.mjs"

if [ -f "\$LOCK" ]; then
  PID="\$(cat "\$LOCK" 2>/dev/null || true)"
  if [ -n "\$PID" ] && kill -0 "\$PID" 2>/dev/null && ps -p "\$PID" -o command= 2>/dev/null | grep -q "tv-clean.mjs"; then
    open -a "TradingView"
    exit 0
  fi
fi

nohup "$NODE_BIN" "\$SCRIPT" >/tmp/tv-clean.log 2>&1 </dev/null &
echo \$! > "\$LOCK"
EOF

chmod +x "$REPO_DIR/tv-clean.mjs" "$APP_PATH/Contents/MacOS/launcher"

if [ "$CREATE_DESKTOP" = true ]; then
  ln -sfn "$APP_PATH" "$HOME/Desktop/TradingView.app"
  echo "Desktop shortcut created: $HOME/Desktop/TradingView.app"
fi

echo "Installed: $APP_PATH"
echo "Quit TradingView (Cmd+Q), then open 'TradingView Clean' from Spotlight or /Applications."
