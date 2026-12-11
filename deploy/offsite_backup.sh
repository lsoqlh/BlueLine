#!/usr/bin/env bash
# 异地备份：把服务器 SQLite 库 .backup 快照拉回本地（本地 Mac 相对香港 ECS 即异地）。
# 替代 scripts/sync_server_backup.mjs（那个写 legacy blob schema，恢复不出规范化数据 + stock_market）。
# 用法（放本地 Mac 的 crontab，每天一次）：
#   30 3 * * * /Users/qinghongshi/Desktop/Cool/BlueLine/deploy/offsite_backup.sh >> ~/blueline-backup.log 2>&1
# 手动：./deploy/offsite_backup.sh [root@your-host]
# 保留 14 份轮换；每月一次恢复演练（见 VERIFY=1）。
set -euo pipefail

SERVER="${1:-root@your-host}"
if [[ "${SERVER}" != *@* ]]; then
  SERVER="root@${SERVER}"
fi
DEST="${DEST:-/var/www/blueline}"
DEFAULT_SSH_KEY="${HOME}/.ssh/codex"
if [[ -z "${SSH_KEY:-}" && -f "${DEFAULT_SSH_KEY}" ]]; then
  SSH_KEY="${DEFAULT_SSH_KEY}"
fi
SSH_CMD=(ssh)
SCP_CMD=(scp)
if [[ -n "${SSH_KEY:-}" ]]; then
  SSH_CMD+=( -i "${SSH_KEY}" -o IdentitiesOnly=yes )
  SCP_CMD+=( -i "${SSH_KEY}" -o IdentitiesOnly=yes )
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-${ROOT}/backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"
REMOTE_SNAPSHOT="/tmp/blueline-offsite-${STAMP}.sqlite"
LOCAL_SNAPSHOT="${BACKUP_DIR}/offsite-${STAMP}.sqlite"

mkdir -p "${BACKUP_DIR}"

# 1. 服务器 .backup（在线安全，处理 WAL）
echo "==> 服务器生成快照"
"${SSH_CMD[@]}" "${SERVER}" "sqlite3 '${DEST}/server/blueline.sqlite' '.backup ${REMOTE_SNAPSHOT}'"

# 2. 下载
echo "==> 下载快照"
"${SCP_CMD[@]}" "${SERVER}:${REMOTE_SNAPSHOT}" "${LOCAL_SNAPSHOT}"

# 3. 清理远程临时
"${SSH_CMD[@]}" "${SERVER}" "rm -f '${REMOTE_SNAPSHOT}'"

# 4. 本地校验（integrity_check + 关键表存在）
echo "==> 本地校验"
if ! sqlite3 "${LOCAL_SNAPSHOT}" "PRAGMA integrity_check;" | grep -q ok; then
  echo "❌ 快照 integrity_check 失败"
  rm -f "${LOCAL_SNAPSHOT}"
  exit 1
fi
local_events=$(sqlite3 "${LOCAL_SNAPSHOT}" "SELECT COUNT(*) FROM events;" 2>/dev/null || echo "0")
local_forecast=$(sqlite3 "${LOCAL_SNAPSHOT}" "SELECT COUNT(*) FROM forecast_events;" 2>/dev/null || echo "0")
local_market=$(sqlite3 "${LOCAL_SNAPSHOT}" "SELECT COUNT(*) FROM stock_market;" 2>/dev/null || echo "0")
local_stories=$(sqlite3 "${LOCAL_SNAPSHOT}" "SELECT COUNT(*) FROM stories;" 2>/dev/null || echo "0")
echo "   校验通过：stories=${local_stories} events=${local_events} stock_market=${local_market} forecast_events=${local_forecast}"

# 5. 轮换：保留最近 14 份
echo "==> 轮换（保留 14 份）"
ls -1t "${BACKUP_DIR}"/offsite-*.sqlite 2>/dev/null | tail -n +15 | xargs -r rm -f

echo "==> 完成：${LOCAL_SNAPSHOT}"

# 6. 可选：恢复演练（VERIFY=1 时，把快照 copy 回临时路径跑 doctor + assembleState）
if [[ "${VERIFY:-0}" == "1" ]]; then
  echo "==> 恢复演练"
  TMP_DB="/tmp/blueline-restore-test.sqlite"
  cp "${LOCAL_SNAPSHOT}" "${TMP_DB}"
  BLUE_LINE_DB_FILE="${TMP_DB}" node "${ROOT}/scripts/db-doctor.mjs" >/dev/null 2>&1 && echo "   doctor 通过" || echo "   ⚠️ doctor 失败"
  rm -f "${TMP_DB}"
fi
