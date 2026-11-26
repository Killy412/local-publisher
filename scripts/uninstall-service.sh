#!/usr/bin/env bash
# 卸载发布平台本地后台服务（macOS LaunchAgent）。
set -euo pipefail

LABEL="com.local-publisher.duzhou"
PLIST_PATH="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST_PATH"
printf '已停止并移除后台服务：%s\n' "$LABEL"
