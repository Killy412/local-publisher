#!/usr/bin/env bash
# 安装并启动发布平台本地后台服务（macOS LaunchAgent），供 Pake 桌面应用长期访问。
set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"
LABEL="com.local-publisher.duzhou"
PLIST_PATH="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$PROJECT_DIR/data"
mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"

# 继承当前关键 PATH，确保 gradle / java / npm / ssh / scp 在后台服务中可用
SERVICE_PATH="$PATH"
if [[ ":$SERVICE_PATH:" != *":/opt/homebrew/bin:"* ]]; then
  SERVICE_PATH="/opt/homebrew/bin:/usr/local/bin:$SERVICE_PATH"
fi

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$PROJECT_DIR/src/server.mjs</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$PROJECT_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$SERVICE_PATH</string>
    <key>HOME</key>
    <string>$HOME</string>
    <key>HOST</key>
    <string>127.0.0.1</string>
    <key>PORT</key>
    <string>4173</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/service.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/service.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
launchctl kickstart -k "gui/$(id -u)/$LABEL"

sleep 1
if curl -fsS http://127.0.0.1:4173/api/health >/dev/null 2>&1; then
  printf '后台服务已安装并运行：http://127.0.0.1:4173\n'
  printf 'Plist：%s\n日志：%s/service.log\n' "$PLIST_PATH" "$LOG_DIR"
else
  printf '服务已写入但健康检查未通过，请查看日志：%s/service.log\n' "$LOG_DIR" >&2
  exit 1
fi
