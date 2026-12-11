#!/usr/bin/env bash
# 把本地 SQLite 库（金标准）推送到服务器，替换线上库。
# 与 sync_server_data.sh（server→local 下载）方向相反。
# 用户决定：本地是金标准——本地库含商品历史（1226 条）+ 重生成的预测（217 个），
# 线上库是旧版（无商品、旧预测）。本脚本把本地推上线，解决"两库分叉"。
#
# 安全设计（数据不可逆，必须可回滚）：
#   1. 服务器端先 .backup 当前库到 backups/（回滚点，带时间戳）
#   2. 本地 .backup 生成快照（处理 WAL）
#   3. scp 上传到服务器临时路径
#   4. 服务器端：停服 → 校验快照可打开（sqlite3 PRAGMA integrity_check）→ 替换 → 起服 → 校验
#   5. 任一步失败：自动回滚到步骤 1 的备份，起服
#
# 分歧检查（ 补，整库替换前的闸，防静默抹数据）：
#   本脚本是**整库替换**（cp 快照覆盖线上库），「线上有、本地没有」的行会被静默抹掉。
#   而「本地=金标准」对 worker 产出的表并不成立：worker.mjs 只在线上跑（本地无 worker/守护
#   进程），它产出的表（management_statements 等）天然线上领先本地。
# 实例：线上 management_statements 7991 行 vs 本地 6300 行（净 2400 行仅线上
#   有、709 行仅本地有），当日靠人工先量数才没抹掉——所以这道闸进脚本，不靠人记得。
#   闸门行为：替换前逐表比对，凡「线上行数 > 本地行数」即列出（表名 本地=X 线上=Y 差=+Z）
#   并中止；确认可接受后 ACCEPT_PROD_ONLY_ROWS=1 重跑才放行。
#   表清单动态取线上 sqlite_master 的 type='table'（不硬编码——硬编码在加表时即静默失效）。
#   只比行数不比内容：行数相同但内容分叉不在本闸覆盖范围；比对（读数）到替换之间线上仍在写
#   （worker 7×24），秒级新增的少量行不在保护范围内——本闸拦的是「存量分叉」，不是这一段增量。
#   反向救援（推荐做法）：先把线上整表并回本地，核对「本地 ⊇ 线上」后再跑本脚本；完整命令见
#   闸门中止时打印的提示。
#
# 前置：必须先 deploy 代码（upload.sh），让线上代码是最新 schema，再推数据。
# 用法：
#   ./deploy/push_local_data.sh [root@your-host]
#   SKIP_VERIFY=1 ./deploy/push_local_data.sh   # 跳过推送后校验（不推荐）
#   ACCEPT_PROD_ONLY_ROWS=1 ./deploy/push_local_data.sh   # 确认接受「线上独有行随替换消失」后强推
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
STAMP="$(date +%Y%m%d-%H%M%S)"
LOCAL_SQLITE="${ROOT}/server/blueline.sqlite"
LOCAL_SNAPSHOT="/tmp/blueline-push-${STAMP}.sqlite"
REMOTE_TMP="/tmp/blueline-push-${STAMP}.sqlite"

# 0. 本地库存在性检查
if [[ ! -f "${LOCAL_SQLITE}" ]]; then
  echo "❌ 本地库不存在：${LOCAL_SQLITE}"
  exit 1
fi

# 1. 服务器端备份当前库（回滚点）
echo "==> 服务器端备份当前库（回滚点）"
"${SSH_CMD[@]}" "${SERVER}" "mkdir -p '${DEST}/server/backups'; sqlite3 '${DEST}/server/blueline.sqlite' '.backup ${DEST}/server/backups/pre-push-${STAMP}.sqlite' && echo '服务器备份完成: ${DEST}/server/backups/pre-push-${STAMP}.sqlite'"

# 2. 本地生成快照（处理 WAL）
echo "==> 本地生成快照"
sqlite3 "${LOCAL_SQLITE}" ".backup ${LOCAL_SNAPSHOT}"

# 3. 分歧检查（整库替换前最后一道闸，见文件头「分歧检查」段）
#    此时快照已生成、尚未上传，命中即中止时线上未被碰过（无需回滚、无残留文件）。
#    表清单动态取线上 sqlite_master；只读线上，不写任何东西。
echo "==> 分歧检查：整库替换前逐表比对（线上 > 本地 的行，替换后会从线上一并消失）"
remote_counts="$("${SSH_CMD[@]}" "${SERVER}" bash -s -- "${DEST}" <<'REMOTE_EOF'
set -euo pipefail
DB="$1/server/blueline.sqlite"
if [ ! -f "$DB" ]; then
  echo "线上库不存在：$DB" >&2
  exit 1
fi
while IFS= read -r t; do
  if [ -z "$t" ]; then continue; fi
  c="$(sqlite3 "$DB" "SELECT COUNT(*) FROM \"$t\";")"
  printf '%s|%s\n' "$t" "$c"
done < <(sqlite3 "$DB" "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;")
REMOTE_EOF
)" || { echo "❌ 分歧检查失败：读不到线上逐表行数（ssh/sqlite3 故障），中止；线上未做任何改动"; rm -f "${LOCAL_SNAPSHOT}"; exit 1; }

table_count=0
divergent=0
divergent_rows=""
while IFS='|' read -r tbl remote_n; do
  if [[ -z "${tbl}" ]]; then continue; fi
  if ! [[ "${remote_n}" =~ ^[0-9]+$ ]]; then
    echo "❌ 分歧检查失败：线上表 ${tbl} 行数读取异常（'${remote_n}'），中止；线上未做任何改动"
    rm -f "${LOCAL_SNAPSHOT}"
    exit 1
  fi
  table_count=$((table_count + 1))
  # 本地快照（即将推上线的那份）里这张表有多少行；本地无此表 = 0（替换后整表消失）
  local_n="$(sqlite3 "${LOCAL_SNAPSHOT}" "SELECT COUNT(*) FROM \"${tbl}\";" 2>/dev/null || true)"
  local_note=""
  if [[ -z "${local_n}" ]]; then
    local_n=0
    local_note="（本地无此表）"
  fi
  if (( remote_n > local_n )); then
    divergent=1
    divergent_rows="${divergent_rows}  ${tbl} 本地=${local_n} 线上=${remote_n} 差=+$((remote_n - local_n))${local_note}"$'\n'
  fi
done <<< "${remote_counts}"

if (( table_count == 0 )); then
  echo "❌ 分歧检查失败：线上表清单为空（读取异常），中止；线上未做任何改动"
  rm -f "${LOCAL_SNAPSHOT}"
  exit 1
fi

if (( divergent == 0 )); then
  echo "✅ 分歧检查通过（${table_count} 张表）"
else
  echo "❌ 分歧检查命中：以下表「线上行数 > 本地行数」"
  printf '%s' "${divergent_rows}"
  echo "   本脚本是整库替换（cp 快照覆盖线上库）——**替换后线上这些行会消失**，不可逆（只剩 pre-push 备份）。"
  if [[ "${ACCEPT_PROD_ONLY_ROWS:-0}" == "1" ]]; then
    echo "⚠️ 已确认接受（ACCEPT_PROD_ONLY_ROWS=1）：继续推送，上述线上独有行将在替换后消失"
  else
    cat <<'EOF'
中止推送（线上库尚未改动，无需回滚）。两条出路：
  ① 反向救援后再推（推荐）：把线上整表并回本地，核对「本地 ⊇ 线上」后重跑本脚本。做法：
       ssh <host> "sqlite3 '<DEST>/server/blueline.sqlite' '.backup /tmp/prod.sqlite'"
       scp <host>:/tmp/prod.sqlite /tmp/prod.sqlite
       sqlite3 server/blueline.sqlite "ATTACH '/tmp/prod.sqlite' AS prod;
         INSERT OR REPLACE INTO main.<表> SELECT * FROM prod.<表>;"    # 对上面每张命中表各跑一次
  ② 确认这些行可以丢：ACCEPT_PROD_ONLY_ROWS=1 ./deploy/push_local_data.sh
EOF
    rm -f "${LOCAL_SNAPSHOT}"
    exit 1
  fi
fi

# 4. 上传
echo "==> 上传本地快照"
"${SCP_CMD[@]}" "${LOCAL_SNAPSHOT}" "${SERVER}:${REMOTE_TMP}"

# 5. 服务器端：停服 → 校验 → 替换 → 起服 → 校验
echo "==> 服务器端替换库并校验"
if ! "${SSH_CMD[@]}" "${SERVER}" bash -s -- "$DEST" "$REMOTE_TMP" "$STAMP" <<'REMOTE_EOF'
set -euo pipefail
DEST="$1"
REMOTE_TMP="$2"
STAMP="$3"
DB="${DEST}/server/blueline.sqlite"
# 停服（blueline + worker 两个写进程都要停）：worker 持旧连接时替换库文件 = split-brain
# 条件（ P0 重现条件：旧连接的 WAL 宇宙继续往已被替换的主库折页）。
# SRE 修复：此前只停 blueline，worker 24h 循环仍在跑。
systemctl stop blueline
systemctl stop blueline-worker 2>/dev/null || true
# 校验快照可打开 + integrity_check
if ! sqlite3 "$REMOTE_TMP" "PRAGMA integrity_check;" | grep -qx ok; then
  echo "❌ 快照 integrity_check 失败，回滚"
  systemctl start blueline
  systemctl start blueline-worker 2>/dev/null || echo "⚠️ blueline-worker 未启动，请手动检查"
  exit 1
fi
# 替换：先清 -wal/-shm（旧库 WAL 残留会导致新库混入旧数据），再 cp 快照
rm -f "${DB}-wal" "${DB}-shm"
cp "$REMOTE_TMP" "$DB"
rm -f "$REMOTE_TMP"
# 起服：轮询 is-active（启动+assembleState 在小 ECS 可能 >3s，固定 sleep 会误判 activating）
systemctl start blueline
systemctl start blueline-worker 2>/dev/null || echo "⚠️ blueline-worker 未启动，请手动检查"
active=0
for i in $(seq 1 30); do
  sleep 2
  if systemctl is-active --quiet blueline; then active=1; break; fi
done
if [ "$active" != "1" ]; then
  echo "❌ 服务启动超时（60s 仍非 active）"
  exit 1
fi
REMOTE_EOF
then
  echo "❌ 替换失败，回滚到 pre-push 备份（先停 blueline+worker 再覆盖，清 -wal/-shm）"
  "${SSH_CMD[@]}" "${SERVER}" "systemctl stop blueline; systemctl stop blueline-worker 2>/dev/null; rm -f '${DEST}/server/blueline.sqlite-wal' '${DEST}/server/blueline.sqlite-shm'; cp '${DEST}/server/backups/pre-push-${STAMP}.sqlite' '${DEST}/server/blueline.sqlite'; systemctl start blueline; systemctl start blueline-worker 2>/dev/null; true"
  rm -f "$LOCAL_SNAPSHOT"
  exit 1
fi

# 6. 推送后校验（story 数 + 关键表存在）
if [[ "${SKIP_VERIFY:-0}" != "1" ]]; then
  echo "==> 推送后校验"
  local_stories=$(sqlite3 "$LOCAL_SQLITE" "SELECT COUNT(*) FROM stories;")
  remote_stories=$("${SSH_CMD[@]}" "${SERVER}" "sqlite3 '${DEST}/server/blueline.sqlite' 'SELECT COUNT(*) FROM stories;'")
  remote_forecast=$("${SSH_CMD[@]}" "${SERVER}" "sqlite3 '${DEST}/server/blueline.sqlite' 'SELECT COUNT(*) FROM forecast_events;'")
  echo "   本地 stories: ${local_stories} / 线上 stories: ${remote_stories} / 线上 forecast_events: ${remote_forecast}"
  if [[ "$local_stories" != "$remote_stories" ]]; then
    echo "⚠️ story 数不一致（本地 ${local_stories} vs 线上 ${remote_stories}），请人工核对"
  fi
fi

rm -f "$LOCAL_SNAPSHOT"
echo "==> 完成：本地库已推上线，回滚点保留在 ${DEST}/server/backups/pre-push-${STAMP}.sqlite"
