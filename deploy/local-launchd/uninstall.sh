#!/usr/bin/env bash
# BlueLine 本地常驻卸载（macOS launchd）：停止并移除 server + worker 两份 LaunchAgent。
set -euo pipefail

DOMAIN="gui/$(id -u)"
DEST="$HOME/Library/LaunchAgents"
LABELS=(com.blueline.server com.blueline.worker)

for label in "${LABELS[@]}"; do
  launchctl bootout "$DOMAIN/$label" >/dev/null 2>&1 || true
  rm -f "$DEST/$label.plist"
  echo "✓ $label 已停止并移除"
done
