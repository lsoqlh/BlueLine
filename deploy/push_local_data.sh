#!/usr/bin/env bash
# 仅导入新增内容。保留线上用户数据、作业队列和运维台账。禁止整库覆盖。
# 用法：bash deploy/push_local_data.sh [root@your-host]，需先上传同版本代码。
set -euo pipefail
umask 077
SERVER="${1:-root@your-host}"
[[ "$SERVER" == *@* ]] || SERVER="root@$SERVER"
DEST="${DEST:-/var/www/blueline}"
[[ "$DEST" =~ ^/[a-zA-Z0-9_./-]+$ ]] || { echo "Unsupported DEST" >&2; exit 2; }
SSH_CMD=(ssh)
SCP_CMD=(scp)
if [[ -z "${SSH_KEY:-}" && -f "$HOME/.ssh/codex" ]]; then SSH_KEY="$HOME/.ssh/codex"; fi
if [[ -n "${SSH_KEY:-}" ]]; then
  SSH_CMD+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
  SCP_CMD+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
fi

cd "$(dirname "$0")/.."
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/blueline-content.XXXXXXXX")"
REMOTE=""
cleanup() {
  rm -rf "$STAGE"
  if [[ -n "$REMOTE" ]]; then
    "${SSH_CMD[@]}" "$SERVER" "rm -f '$REMOTE/content.sqlite' '$REMOTE/content.sqlite-wal' '$REMOTE/content.sqlite-shm'; rmdir '$REMOTE'" || echo "Remote staging cleanup failed" >&2
  fi
}
trap cleanup EXIT
node scripts/stage-content-snapshot.mjs "$STAGE/content.sqlite"
remote_dir="$("${SSH_CMD[@]}" "$SERVER" 'umask 077; mktemp -d /tmp/blueline-content.XXXXXXXX')"
[[ "$remote_dir" =~ ^/tmp/blueline-content\.[a-zA-Z0-9]+$ ]] || exit 1
REMOTE="$remote_dir"
"${SCP_CMD[@]}" "$STAGE/content.sqlite" "$SERVER:$REMOTE/content.sqlite"

# All operations below run together on the host. The import never replaces a DB
# file. SQLite rolls back failed writes, even if the SSH client disconnects.
"${SSH_CMD[@]}" "$SERVER" bash -s -- "$DEST" "$REMOTE/content.sqlite" <<'REMOTE_EOF'
set -euo pipefail
umask 077
DEST="$1"
STAGE="$2"
cd "$DEST"
BLUE_LINE_DB_FILE="$STAGE" node scripts/db-doctor.mjs --restore
mkdir -p "$DEST/server/backups"
backup="${DEST}/server/backups/pre-push-$(date +%Y%m%d-%H%M%S)-$$.sqlite"
restart=()
restore_services() {
  local code=$?
  trap - EXIT
  for service in "${restart[@]}"; do
    if ! systemctl start "$service" || ! systemctl is-active --quiet "$service"; then
      echo "Failed to resume $service. Check the service before retrying. No automatic snapshot overwrite." >&2
      code=1
    fi
  done
  exit "$code"
}
trap restore_services EXIT
# Refuse unknown/transitional service state. Keep deliberately stopped units off.
for service in blueline-worker blueline; do
  state="$(systemctl show -p ActiveState --value "$service")"
  case "$state" in
    active) restart+=("$service"); systemctl stop "$service" ;;
    inactive) ;;
    *) echo "Cannot safely stop $service ($state)" >&2; exit 1 ;;
  esac
  [[ "$(systemctl show -p ActiveState --value "$service")" == inactive ]] || exit 1
done
node scripts/import-content-snapshot.mjs "$STAGE" "$backup"
REMOTE_EOF
