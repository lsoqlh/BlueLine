#!/usr/bin/env bash
# Build, upload, restart, and run production checks with one SSH password prompt.
# Usage:
#   ./deploy/update_and_test.sh [root@your-host|your-host]
set -euo pipefail

SERVER="${1:-${SERVER:-root@your-host}}"
if [[ "${SERVER}" != *@* ]]; then
  SERVER="root@${SERVER}"
fi

DEST="${DEST:-/var/www/blueline}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONTROL_DIR="/tmp"
CONTROL_ID="$(printf '%s' "$SERVER" | tr -cd 'A-Za-z0-9' | tail -c 24)"
CONTROL_PATH="${CONTROL_DIR}/blssh-${CONTROL_ID:-default}"
DEFAULT_SSH_KEY="${HOME}/.ssh/codex"
if [[ -z "${SSH_KEY:-}" && -f "${DEFAULT_SSH_KEY}" ]]; then
  SSH_KEY="${DEFAULT_SSH_KEY}"
fi
SSH_IDENTITY_OPTS=()
if [[ -n "${SSH_KEY:-}" ]]; then
  SSH_IDENTITY_OPTS=(-i "${SSH_KEY}" -o IdentitiesOnly=yes)
fi
SSH_CMD=(ssh "${SSH_IDENTITY_OPTS[@]}" -o ControlMaster=auto -o ControlPath="${CONTROL_PATH}" -o ControlPersist=10m)
SSH_RSYNC_CMD="$(printf '%q ' "${SSH_CMD[@]}")"
SCRIPT_STARTED_AT="$(date +%s)"

mkdir -p "${CONTROL_DIR}"
cd "${ROOT}"

step_started_at=0
begin_step() {
  step_started_at="$(date +%s)"
  echo "==> $*"
}

end_step() {
  local now elapsed total
  now="$(date +%s)"
  elapsed=$((now - step_started_at))
  total=$((now - SCRIPT_STARTED_AT))
  echo "    ✓ step ${elapsed}s · total ${total}s"
}

cleanup() {
  "${SSH_CMD[@]}" -O exit "$SERVER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

begin_step "打开 SSH 复用连接：${SERVER}"
if [[ -n "${SSH_KEY:-}" ]]; then
  echo "使用 SSH key：${SSH_KEY}"
else
  echo "未找到 SSH_KEY；如果服务器使用密码登录，请在这里输入一次。"
fi
"${SSH_CMD[@]}" -MNf "$SERVER" 2>/dev/null || true
end_step

begin_step "本地检查与构建"
npm run lint
node --check server/index.mjs
# 与 upload.sh 保持一致。单独构建会在 rsync --delete 时一并清掉线上预渲染页。
if [[ "${SKIP_PRERENDER:-0}" == "1" ]]; then
  echo "⚠ SKIP_PRERENDER=1 将移除线上预渲染页、站点地图和订阅源。"
  npm run build
else
  npm run prerender
  node scripts/check-prerender-wiring.mjs --require-artifacts
fi
end_step

begin_step "上传 dist/ 与 server/（排除数据文件与密钥）"
rsync -avz --delete -e "${SSH_RSYNC_CMD}" \
  --filter 'P assets/***' \
  --exclude 'data.json*' --exclude 'blueline.sqlite*' --exclude '*.sqlite*' --exclude 'backfill-cache.json' --exclude 'usage-meter.json' --exclude '.env*' --exclude '.DS_Store' \
  dist/ "${SERVER}:${DEST}/dist/"

# server/ 的运行时排除表与 upload.sh 逐项对齐；保留本脚本不加 --delete 的既有行为。
rsync -avz -e "${SSH_RSYNC_CMD}" \
  --exclude 'data.json*' --exclude 'blueline.sqlite*' --exclude '*.sqlite*' --exclude 'backfill-cache.json' --exclude 'usage-meter.json' --exclude '.env*' \
  --exclude 'backups/' --exclude 'datapro-usage.json' --exclude '*.tmp' \
  --exclude 'dividend-sync.json' --exclude 'calendar-sync.json' \
  --exclude 'market-sync-failures.json' --exclude 'eodhd-no-coverage.json' \
  --exclude 'eodhd-usage.json' \
  --exclude 'eodhd-news-backfill-ledger-*.json' \
  --exclude '.ris-cache/' \
  --exclude 'announcement-sync.json' --exclude 'param-extract-sync.json' \
  --exclude 'eodhd-news-cache.json' --exclude 'eodhd-news-history-ledger-*.json' \
  --exclude 'eodhd-short-history.json' --exclude 'hkex-boardlot.json' \
  --exclude 'delisted-candidates.json' --exclude 'commodity-spot-usage.json' \
  --exclude 'industry-auto.json' --exclude 'industry-semi.json' \
  --exclude 'pdf-cache.json' --exclude 'pipeline-batch-ledger-*.json' \
  --exclude 'blueline.log' --exclude '.DS_Store' \
  --exclude 'reminder-log.json' --exclude 'dividend-lookahead-sync.json' \
  --include '/caliber-words.json' --include '/source-domains.json' \
  --include '/modules/' --include '/shared/' --include '/modules/**/' --include '/shared/**/' \
  --include '*.mjs' --include '*.d.mts' --exclude '*' \
  server/ "${SERVER}:${DEST}/server/"
end_step

if [[ "${APPLY_CADDY:-1}" == "1" && -f deploy/Caddyfile ]]; then
  begin_step "应用 Caddyfile（先校验、备份，再 reload）"
  rsync -avz -e "${SSH_RSYNC_CMD}" deploy/Caddyfile "${SERVER}:/tmp/blueline-Caddyfile"
  "${SSH_CMD[@]}" "$SERVER" 'set -e; caddy validate --config /tmp/blueline-Caddyfile --adapter caddyfile; cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date +%Y%m%d%H%M%S)"; install -m 0644 /tmp/blueline-Caddyfile /etc/caddy/Caddyfile; systemctl reload caddy; systemctl is-active caddy'
  end_step
fi

if [[ "${SKIP_ASSET_CLEANUP:-0}" != "1" ]]; then
  begin_step "清理旧前端 assets（保留当前版本引用与最近 ${ASSET_KEEP_DAYS:-14} 天）"
  SSH_KEY="${SSH_KEY:-}" SSH_CONTROL_PATH="${CONTROL_PATH}" DEST="${DEST}" ASSET_KEEP_DAYS="${ASSET_KEEP_DAYS:-14}" ./deploy/cleanup_remote_assets.sh "$SERVER"
  end_step
fi

begin_step "同时重启 web 与 worker，避免跨版本运行"
"${SSH_CMD[@]}" "$SERVER" 'systemctl restart blueline blueline-worker && systemctl is-active blueline blueline-worker'
end_step

begin_step "运行线上检查"
SSH_KEY="${SSH_KEY:-}" SSH_CONTROL_PATH="${CONTROL_PATH}" KEEP_SSH_MASTER=1 SKIP_LOCAL=1 ./deploy/run_production_checks.sh "$SERVER"
end_step

echo "==> 部署完成，请核对站点地址和健康检查。"
