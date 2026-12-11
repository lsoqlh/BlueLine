#!/usr/bin/env bash
# Download the production SQLite state into the local workspace.
# Usage:
#   ./deploy/sync_server_data.sh [root@your-host|your-host]
# SSH 约定与 upload.sh 一致：默认密钥 ~/.ssh/codex，可用 SSH_KEY 环境变量覆盖。
#
# 安全不变量：
#   1. 本地 web / cron-child / worker 未全部停止时，拒绝安装，也绝不搬移活库 WAL/SHM。
#   2. 本地旧库只用 SQLite .backup 做一致性快照，不裸 cp 主库。
#   3. 下载库先落到 server/backups（现有轮换池），再在同目录 staging、校验、原子替换。
#   4. 本脚本只拒绝，不代用户 stop/kill；launchd KeepAlive 必须由操作者先解除。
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
  SSH_CMD+=(-i "${SSH_KEY}" -o IdentitiesOnly=yes)
  SCP_CMD+=(-i "${SSH_KEY}" -o IdentitiesOnly=yes)
fi

# SYNC_ROOT / SYNC_STAMP / SYNC_SERVER_DATA_SOURCE_ONLY 仅供隔离测试；正常运维无需设置。
ROOT="${SYNC_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
STAMP="${SYNC_STAMP:-$(date +%Y%m%d-%H%M%S)}"
REMOTE_SQLITE="/tmp/blueline-sync-${STAMP}.sqlite"
LOCAL_BACKUP_DIR="${ROOT}/server/backups"
LOCAL_SQLITE="${ROOT}/server/blueline.sqlite"
LOCAL_DATA_JSON="${ROOT}/server/data.json"
DOWNLOADED_SQLITE="${LOCAL_BACKUP_DIR}/server-sync-${STAMP}.sqlite"
INSTALL_TMP=""

# 返回进程 cwd。相对脚本名只有 cwd 等于本仓库根才属于本实例；无法确认时保守拒绝。
process_cwd() {
  local pid="$1"
  if [[ -d "/proc/${pid}" ]]; then
    readlink "/proc/${pid}/cwd"
    return
  fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -a -p "${pid}" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | tail -n 1
    return "${PIPESTATUS[0]}"
  fi
  return 1
}

# 输出「PID|命令行」。刻意不用 pgrep -f：本脚本、pgrep 自身或测试命令行里的
# “server/index.mjs”字样都不能成为服务证据。只接受 node 可执行文件 + 独立脚本参数。
local_db_writer_records() {
  local ps_output line pid args command script absolute cwd
  if ! ps_output="$(ps -axo pid=,command= 2>/dev/null)"; then
    echo "无法枚举本地进程（ps 失败）" >&2
    return 2
  fi

  while IFS= read -r line; do
    [[ "${line}" =~ ^[[:space:]]*([0-9]+)[[:space:]]+(.+)$ ]] || continue
    pid="${BASH_REMATCH[1]}"
    args="${BASH_REMATCH[2]}"
    [[ "${pid}" == "$$" || "${pid}" == "${PPID:-}" ]] && continue
    [[ "${args}" =~ ^([^[:space:]]+)[[:space:]] ]] || continue
    command="${BASH_REMATCH[1]}"
    [[ "${command}" == "node" || "${command}" == */node ]] || continue

    for script in index worker cron-child; do
      absolute="${ROOT}/server/${script}.mjs"
      if [[ " ${args} " == *" ${absolute} "* ]]; then
        printf '%s|%s\n' "${pid}" "${args}"
        break
      fi
      if [[ " ${args} " == *" server/${script}.mjs "* || " ${args} " == *" ./server/${script}.mjs "* ]]; then
        # cwd 不可读（含 EPERM）或进程刚退出都先保守拒绝；重跑可消除瞬时退出误报，
        # 绝不能把 kill -0 的“无权限”误当成“进程不存在”而放行。
        if cwd="$(process_cwd "${pid}")" && [[ "${cwd}" == "${ROOT}" ]]; then
          printf '%s|%s\n' "${pid}" "${args}"
        elif [[ -z "${cwd}" ]]; then
          printf '%s|%s [cwd 无法确认，按潜在写进程处理]\n' "${pid}" "${args}"
        fi
        break
      fi
    done
  done <<< "${ps_output}"
}

assert_no_local_db_writers() {
  local writers
  if ! writers="$(local_db_writer_records)"; then
    echo "❌ 拒绝同步：不能可靠确认 web/cron/worker 均已停止。" >&2
    return 1
  fi
  if [[ -n "${writers}" ]]; then
    echo "❌ 拒绝同步：以下本地写进程仍可能持有 ${LOCAL_SQLITE}：" >&2
    while IFS= read -r line; do
      [[ -n "${line}" ]] && echo "    ${line}" >&2
    done <<< "${writers}"
    echo "    请先通过 launchd 停止 com.blueline.server 与 com.blueline.worker（含其子 cron）。" >&2
    echo "    KeepAlive 可能重新拉起进程；不要只 pkill，也不要在本脚本外强行移动 WAL/SHM。" >&2
    return 1
  fi
}

sqlite_dot_quote() {
  local escaped=${1//\'/\'\'}
  printf "'%s'" "${escaped}"
}

backup_local_data() {
  local target tmp check
  echo "==> Backing up current local data with SQLite online backup"
  mkdir -p "${LOCAL_BACKUP_DIR}"
  if [[ -f "${LOCAL_SQLITE}" ]]; then
    target="${LOCAL_BACKUP_DIR}/local-before-server-sync-${STAMP}.sqlite"
    tmp="${target}.tmp"
    rm -f "${tmp}" "${tmp}-wal" "${tmp}-shm"
    sqlite3 "${LOCAL_SQLITE}" ".backup $(sqlite_dot_quote "${tmp}")"
    check="$(sqlite3 "${tmp}" 'PRAGMA integrity_check;')"
    [[ "${check}" == "ok" ]] || { echo "❌ 本地备份校验失败：${check}" >&2; return 1; }
    mv -f "${tmp}" "${target}"
    rm -f "${tmp}-wal" "${tmp}-shm"
  fi
  if [[ -f "${LOCAL_DATA_JSON}" ]]; then
    cp -p "${LOCAL_DATA_JSON}" "${LOCAL_BACKUP_DIR}/local-before-server-sync-${STAMP}.data.json"
  fi
  # 不读取、不改名、不删除 LOCAL_SQLITE-wal/-shm；旧 sidecar 只归安装阶段在停服后处理。
}

install_downloaded_snapshot() {
  local check
  assert_no_local_db_writers
  [[ -f "${DOWNLOADED_SQLITE}" ]] || { echo "❌ 下载快照不存在：${DOWNLOADED_SQLITE}" >&2; return 1; }
  check="$(sqlite3 "${DOWNLOADED_SQLITE}" 'PRAGMA integrity_check;')"
  [[ "${check}" == "ok" ]] || { echo "❌ 下载快照校验失败：${check}" >&2; return 1; }

  # 必须与活库同目录，最后 mv 才是同文件系统原子替换。
  INSTALL_TMP="${LOCAL_SQLITE}.sync-${STAMP}-$$.tmp"
  [[ "$(dirname "${INSTALL_TMP}")" == "$(dirname "${LOCAL_SQLITE}")" ]] || {
    echo "❌ staging 文件不在活库目录，拒绝非原子安装" >&2
    return 1
  }

  if [[ "${SYNC_DRY_RUN:-0}" == "1" ]]; then
    echo "DRY-RUN: staging=${INSTALL_TMP}"
    echo "DRY-RUN: 最后复核进程后才会移除旧 sidecar，并 mv -f staging 到 ${LOCAL_SQLITE}"
    return 0
  fi

  cp -p "${DOWNLOADED_SQLITE}" "${INSTALL_TMP}"
  check="$(sqlite3 "${INSTALL_TMP}" 'PRAGMA integrity_check;')"
  [[ "${check}" == "ok" ]] || { echo "❌ staging 快照校验失败：${check}" >&2; return 1; }

  # 下载和 staging 可能耗时较长：真正接触活库路径前再复核一次。
  assert_no_local_db_writers
  rm -f "${LOCAL_SQLITE}-wal" "${LOCAL_SQLITE}-shm"
  mv -f "${INSTALL_TMP}" "${LOCAL_SQLITE}"
  INSTALL_TMP=""
}

cleanup() {
  if [[ -n "${INSTALL_TMP}" && -f "${INSTALL_TMP}" ]]; then
    rm -f "${INSTALL_TMP}" "${INSTALL_TMP}-wal" "${INSTALL_TMP}-shm"
  fi
}
trap cleanup EXIT

if [[ "${SYNC_SERVER_DATA_SOURCE_ONLY:-0}" == "1" ]]; then
  return 0
fi

# 第一道人防闸：即便后续下载失败，也不应在服务持库时先做危险文件操作。
assert_no_local_db_writers
backup_local_data

echo "==> Creating production SQLite snapshot on ${SERVER}"
"${SSH_CMD[@]}" "${SERVER}" "sqlite3 '${DEST}/server/blueline.sqlite' '.backup ${REMOTE_SQLITE}'"

echo "==> Downloading production snapshot into managed backup pool"
"${SCP_CMD[@]}" "${SERVER}:${REMOTE_SQLITE}" "${DOWNLOADED_SQLITE}"

echo "==> Installing local SQLite copy after final writer guard"
install_downloaded_snapshot

echo "==> Cleaning remote temporary snapshot"
"${SSH_CMD[@]}" "${SERVER}" "rm -f '${REMOTE_SQLITE}'"

echo "==> Done: ${LOCAL_SQLITE}"
echo "    Server snapshot saved at ${DOWNLOADED_SQLITE}"
