#!/usr/bin/env bash
# 从服务器在线备份到本地。每次在暂存区做恢复验证，再轮换最近 14 份。
# VERIFY=1 额外运行离线完整体检。任一步失败都会返回非零并保留原备份集。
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

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
mkdir -p "$BACKUP_DIR"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"
STAGE="$(mktemp -d "$BACKUP_DIR/.restore.XXXXXXXX")"
REMOTE=""
cleanup() {
  local code=$?
  rm -rf "$STAGE"
  if [[ -n "$REMOTE" ]]; then
    "${SSH_CMD[@]}" "$SERVER" "rm -f '$REMOTE/backup.sqlite'; rmdir '$REMOTE'" || echo "Remote stage cleanup failed" >&2
  fi
  if ((code != 0)); then echo "ALERT: BlueLine offsite backup failed. Check the last verified snapshot." >&2; fi
  exit "$code"
}
trap cleanup EXIT

remote_dir="$("${SSH_CMD[@]}" "$SERVER" 'umask 077; mktemp -d /tmp/blueline-offsite.XXXXXXXX')"
[[ "$remote_dir" =~ ^/tmp/blueline-offsite\.[a-zA-Z0-9]+$ ]] || exit 1
REMOTE="$remote_dir"
"${SSH_CMD[@]}" "$SERVER" bash -s -- "$DEST" "$REMOTE/backup.sqlite" <<'REMOTE_EOF'
set -euo pipefail
umask 077
cd "$1"
db="$(node --input-type=module -e "import {databasePath} from './server/shared/db/paths.mjs'; console.log(databasePath())")"
[[ -f "$db" ]] || { echo "Missing production database" >&2; exit 1; }
node --input-type=module - "$db" "$2" <<'JS'
import { DatabaseSync, backup } from 'node:sqlite'
const db = new DatabaseSync(process.argv[2], { readOnly: true })
try {
  db.exec('PRAGMA busy_timeout=15000')
  await backup(db, process.argv[3])
} finally { db.close() }
JS
REMOTE_EOF
"${SCP_CMD[@]}" "$SERVER:$REMOTE/backup.sqlite" "$STAGE/backup.sqlite"
export BLUE_LINE_DB_FILE="$STAGE/backup.sqlite"
node "$ROOT/scripts/db-doctor.mjs" --restore
if [[ "${VERIFY:-0}" == 1 ]]; then
  node "$ROOT/scripts/db-doctor.mjs" --offline
fi
target="$BACKUP_DIR/offsite-$(date +%Y%m%d-%H%M%S).sqlite"
# Hard-link creation publishes the validated file atomically without overwriting
# an existing copy on timestamp collision. The trap removes the staging link.
ln "$STAGE/backup.sqlite" "$target"
node --input-type=module - "$BACKUP_DIR" <<'JS'
import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
const dir = process.argv[2]
const files = readdirSync(dir).filter(file => /^offsite-\d{8}-\d{6}\.sqlite$/.test(file)).sort().reverse()
for (const file of files.slice(14)) unlinkSync(join(dir, file))
JS
echo "Verified offsite backup: $target"
