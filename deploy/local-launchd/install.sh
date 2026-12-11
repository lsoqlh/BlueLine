#!/usr/bin/env bash
# BlueLine 本地常驻安装（macOS launchd）：server + worker + prerender 三份 LaunchAgent。
#
# 用法：
#   bash deploy/local-launchd/install.sh      # 安装/更新并立即启动
#   bash deploy/local-launchd/uninstall.sh    # 停止并移除
#
# 为什么需要它（ 巡检结论）：本地 server 此前是手动进程，终端一关 cron 就停；
# launchd 负责 KeepAlive（崩溃自动拉起）+ 登录自启 + stdout/stderr 落盘。
# 增补 `com.blueline.prerender`：每 6 小时重建预渲染产物（T0）。它**不是常驻**进程，
# 而是定时任务（StartCalendarInterval，RunAtLoad=false），产物重建后就退出；**是否上传由 plist 里
# 的 PUBLISH 决定**（初值 0 = 只本地重建不上传，跑顺后改 1 再重跑本脚本即开始定时发布）。
# 说明：plist 内的路径按当前仓库位置写死（node=/opt/homebrew/bin/node，工作目录=仓库根）；
# 换机器/换目录需同步改 plist 里的 WorkingDirectory 与日志路径。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
DOMAIN="gui/$(id -u)"
DEST="$HOME/Library/LaunchAgents"
LOGDIR="$ROOT/server/logs"
LABELS=(com.blueline.server com.blueline.worker com.blueline.prerender)

if ! command -v /opt/homebrew/bin/node >/dev/null 2>&1; then
  echo "✗ 未找到 /opt/homebrew/bin/node（plist 写死的 node 路径）" >&2
  exit 1
fi
NODE_VERSION="$(/opt/homebrew/bin/node -v)"
echo "node: /opt/homebrew/bin/node ($NODE_VERSION)"
echo "repo: $ROOT"

mkdir -p "$DEST" "$LOGDIR"

# 先收掉手动/nohup 起的同名进程，避免 launchd 子进程抢不到 8787、或双 cron 同时写库。
# （：受限会话无法 bootstrap，曾用 nohup 兜底；本步保证 install.sh 可一键接管。）
pkill -f "node server/index.mjs" >/dev/null 2>&1 || true
pkill -f "node server/worker.mjs" >/dev/null 2>&1 || true
sleep 1

for label in "${LABELS[@]}"; do
  launchctl bootout "$DOMAIN/$label" >/dev/null 2>&1 || true
  cp -f "$HERE/$label.plist" "$DEST/$label.plist"
  launchctl bootstrap "$DOMAIN" "$DEST/$label.plist"
  launchctl enable "$DOMAIN/$label" >/dev/null 2>&1 || true
  echo "✓ $label 已安装并加载"
done

sleep 2
echo
echo "-- launchctl 状态 --"
launchctl list | grep -E 'com\.blueline\.(server|worker)' || echo "（未在 launchctl list 中找到，请查看 server/logs/*.err.log）"
echo
echo "-- 本地服务连通性 --"
curl -s -o /dev/null -w "GET /api/live  → HTTP %{http_code}\n" --max-time 8 http://127.0.0.1:8787/api/live || true
echo "日志：$LOGDIR/{server,worker}.{out,err}.log"
