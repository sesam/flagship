#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GO_BIN="$HOME/.local/bin/flagship-lookout"
if [ -d "$SCRIPT_DIR/go" ] && command -v go >/dev/null 2>&1; then
  mkdir -p "$HOME/.local/bin"
  (cd "$SCRIPT_DIR/go" && go build -ldflags="-s -w" -o "$GO_BIN" .)
fi
if [ -x "$GO_BIN" ]; then
  EXEC_ARGS="    <string>${GO_BIN}</string>
    <string>run</string>"
else
  PYTHON_BIN="$(python3 -c 'import sys; print(sys.executable)')"
  EXEC_ARGS="    <string>${PYTHON_BIN}</string>
    <string>${SCRIPT_DIR}/lookout.py</string>
    <string>run</string>"
fi
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_FILE="$PLIST_DIR/dev.flagship.lookout.plist"
LOG_DIR="$HOME/.flagship/logs"

mkdir -p "$PLIST_DIR" "$LOG_DIR"
cat > "$PLIST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.flagship.lookout</string>
  <key>ProgramArguments</key>
  <array>
${EXEC_ARGS}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PYTHONUNBUFFERED</key>
    <string>1</string>
    <key>PATH</key>
    <string>$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/lookout.out.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/lookout.err.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "$PLIST_FILE" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_FILE"
launchctl kickstart -k "gui/$(id -u)/dev.flagship.lookout"
echo "Installed & started LaunchAgent: $PLIST_FILE"
