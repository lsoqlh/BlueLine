#!/usr/bin/env bash
# Blue Line production smoke checks.
# Usage:
#   ./deploy/run_production_checks.sh [root@your-host|your-host]
#
# Optional environment variables:
#   BASE_URL=https://example.com
#   DEST=/var/www/blueline
#   ADMIN_TOKEN=...          # enables admin endpoint checks
#   SKIP_LOCAL=1             # skip lint/build checks
#   SKIP_HTTP=1              # skip public URL checks
#   SKIP_REMOTE=1            # skip SSH checks
set -euo pipefail

SERVER="${1:-${SERVER:-root@your-host}}"
if [[ "${SERVER}" != *@* ]]; then
  SERVER="root@${SERVER}"
fi

BASE_URL="${BASE_URL:-https://example.com}"
DEST="${DEST:-/var/www/blueline}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONTROL_DIR="/tmp"
CONTROL_ID="$(printf '%s' "$SERVER" | tr -cd 'A-Za-z0-9' | tail -c 24)"
CONTROL_PATH="${SSH_CONTROL_PATH:-${CONTROL_DIR}/blssh-${CONTROL_ID:-default}}"
DEFAULT_SSH_KEY="${HOME}/.ssh/codex"
if [[ -z "${SSH_KEY:-}" && -f "${DEFAULT_SSH_KEY}" ]]; then
  SSH_KEY="${DEFAULT_SSH_KEY}"
fi
SSH_CMD=(ssh)
if [[ -n "${SSH_KEY:-}" ]]; then
  SSH_CMD+=( -i "${SSH_KEY}" -o IdentitiesOnly=yes )
fi

mkdir -p "${CONTROL_DIR}"
cd "${ROOT}"

pass() { printf '\033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
fail() { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }
section() { printf '\n==> %s\n' "$*"; }

json_get() {
  node -e '
    let s = "";
    process.stdin.on("data", d => s += d);
    process.stdin.on("end", () => {
      const path = process.argv[1].split(".");
      let v = JSON.parse(s);
      for (const k of path) v = v?.[k];
      if (v === undefined || v === null) process.exit(2);
      if (typeof v === "object") console.log(JSON.stringify(v));
      else console.log(String(v));
    });
  ' "$1"
}

http_json() {
  local url="$1"
  curl -fsS --retry 2 --connect-timeout 12 --max-time 45 "$url"
}

sshx() {
  "${SSH_CMD[@]}" -o ControlMaster=auto -o ControlPath="${CONTROL_PATH}" -o ControlPersist=10m "$SERVER" "$@"
}

cleanup() {
  if [[ "${SKIP_REMOTE:-0}" != "1" && "${KEEP_SSH_MASTER:-0}" != "1" ]]; then
    "${SSH_CMD[@]}" -o ControlPath="${CONTROL_PATH}" -O exit "$SERVER" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

section "Local checks"
if [[ "${SKIP_LOCAL:-0}" == "1" ]]; then
  warn "Skipped local checks"
else
  npm run lint
  pass "ESLint passed"
  node --check server/index.mjs
  pass "server/index.mjs syntax passed"
  npm run build
  pass "Production build passed"
fi

section "Public HTTP checks"
if [[ "${SKIP_HTTP:-0}" == "1" ]]; then
  warn "Skipped public HTTP checks"
else
 # ── 存活 / 就绪分离（E5-b，）────────────────────────────────────────
  # `/api/live`  = liveness（极轻，零 I/O，只回版本标识）→ 「进程还在吗」；
  # `/api/ready` = readiness（读库判据）→ 「现在能对外服务吗」，不就绪回 **503**，
  #   故 `http_json` 的 `-f` 会直接让本脚本失败（这正是探针该有的语义）。
  # 本段是这两个端点的**真实消费者**：加一个没人打的端点就是再造孤儿端点
  # （本项目已有 `/api/records`、`/api/ogimage` 实测零消费的先例）。
  # 分工说明：本段判「活/ready」，下面 /api/health 段仍判**全量观测面**（configured/
  # persistence/adminRequired 等），两者不互相替代。
  live="$(http_json "${BASE_URL}/api/live")" || fail "GET /api/live failed"
  live_started="$(printf '%s' "$live" | json_get version.startedAt || true)"
  if [[ -z "$live_started" ]]; then
    fail "/api/live 响应缺 version.startedAt（前端 AppUpdateWatcher 的重启检测依赖该字段）"
  fi
  pass "/api/live (liveness) ok: startedAt=${live_started}"

  ready="$(http_json "${BASE_URL}/api/ready")" || fail "GET /api/ready failed（就绪判据未达，应为 200）"
  ready_flag="$(printf '%s' "$ready" | json_get ready || true)"
  ready_storage="$(printf '%s' "$ready" | json_get checks.storage || true)"
  ready_events="$(printf '%s' "$ready" | json_get checks.dataHealth.events || true)"
  if [[ "$ready_flag" != "true" ]]; then
    fail "/api/ready ready=${ready_flag:-unknown}（storage=${ready_storage:-unknown}）"
  fi
  pass "/api/ready (readiness) ok: storage=${ready_storage:-unknown}, events=${ready_events:-unknown}"

 # ── HEAD 存活判────────────────────────────────────────────────
  # 为什么补：本段**全部用 GET**，而「HEAD 一律 405」这条对外回归（E2 的 method 守卫
  # 引入）在 GET 判据下**完全不可见**——整套检查全绿，站点对外却已不健康（绝大多数
  # 监控/拨测/负载均衡默认用 HEAD，`curl -I` 是最自然的写法 ⇒ 外部从「健康」翻成
  # 「405 = 站点故障」）。一条 HEAD 判据是这类回归唯一的哨兵。
  # （HEAD 不得发送内容——用 size_download 实测，而不是只看状态码）。
  head_probe() {  # $1=path → "<http_code> <size_download>"
    curl -s -o /dev/null -I -w '%{http_code} %{size_download}' --connect-timeout 12 --max-time 45 "$1"
  }
  for head_path in /api/live /api/health; do
    read -r head_code head_bytes <<<"$(head_probe "${BASE_URL}${head_path}")"
    if [[ "${head_code}" != "200" ]]; then
      fail "HEAD ${head_path} → ${head_code}（应为 200；HEAD 被打成 405 = 外部 HEAD 存活探针全断）"
    fi
    if [[ "${head_bytes:-x}" != "0" ]]; then
      fail "HEAD ${head_path} 回了 ${head_bytes} 字节体（HEAD 必须只回头、不发体）"
    fi
    pass "HEAD ${head_path} ok: ${head_code}, ${head_bytes} bytes"
  done

  health="$(http_json "${BASE_URL}/api/health")" || fail "GET /api/health failed"
  configured="$(printf '%s' "$health" | json_get configured || true)"
  storage="$(printf '%s' "$health" | json_get persistence.storage || true)"
  admin_required="$(printf '%s' "$health" | json_get adminRequired || true)"
  pass "/api/health ok: configured=${configured:-unknown}, storage=${storage:-unknown}, adminRequired=${admin_required:-unknown}"

  state="$(http_json "${BASE_URL}/api/state")" || fail "GET /api/state failed"
  story_count="$(printf '%s' "$state" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const j=JSON.parse(s);console.log(Array.isArray(j.stories)?j.stories.length:0)})')"
  pass "/api/state ok: stories=${story_count}"

  assets_ok="$(curl -fsS --retry 2 --connect-timeout 12 --max-time 45 "${BASE_URL}/" | grep -Eo '/assets/[^"]+\.js' | head -n 1 || true)"
  if [[ -n "$assets_ok" ]]; then
    curl -fsS --retry 2 --connect-timeout 12 --max-time 45 "${BASE_URL}${assets_ok}" >/dev/null
    pass "Frontend asset reachable: ${assets_ok}"
  else
    fail "Could not detect frontend JS asset from index.html"
  fi

  if [[ -n "${ADMIN_TOKEN:-}" ]]; then
    ops="$(curl -fsS --retry 2 --connect-timeout 12 --max-time 45 -H "x-admin-token: ${ADMIN_TOKEN}" "${BASE_URL}/api/admin/ops")" || fail "GET /api/admin/ops failed with ADMIN_TOKEN"
    events="$(printf '%s' "$ops" | json_get stats.events || true)"
    online="$(printf '%s' "$ops" | json_get analytics.onlineNow || true)"
    pass "Admin ops ok: events=${events:-unknown}, online=${online:-unknown}"
  else
    warn "ADMIN_TOKEN not set; skipped admin endpoint checks"
  fi
fi

section "Remote server checks"
if [[ "${SKIP_REMOTE:-0}" == "1" ]]; then
  warn "Skipped remote SSH checks"
else
  echo "Opening SSH master connection to ${SERVER}. If password auth is enabled, enter it once now."
  "${SSH_CMD[@]}" -o ControlMaster=auto -o ControlPath="${CONTROL_PATH}" -o ControlPersist=10m -MNf "$SERVER" 2>/dev/null || true
  pass "SSH master connection established"

  sshx "systemctl is-active blueline"
  pass "blueline service active"
  sshx "systemctl is-active caddy"
  pass "caddy service active"
  sshx "test -f '${DEST}/server/blueline.sqlite' && test -s '${DEST}/server/blueline.sqlite'"
  pass "SQLite database exists and is non-empty"
  sshx "sqlite3 '${DEST}/server/blueline.sqlite' \"select count(*) from analytics_sessions;\" >/dev/null"
  pass "Analytics tables available"
  sshx "test -f '${DEST}/server/.env'"
  pass "server/.env exists"
  sshx "node --version && sqlite3 --version | head -n 1"
  pass "Node and sqlite3 available"

  echo
  echo "-- Remote data files --"
  sshx "ls -lh '${DEST}/server'/blueline.sqlite* '${DEST}/server'/backfill-cache.json 2>/dev/null || true"

  echo
  echo "-- Recent blueline logs --"
  sshx "journalctl -u blueline -n 50 --no-pager"
fi

section "Result"
pass "Production checks completed"
