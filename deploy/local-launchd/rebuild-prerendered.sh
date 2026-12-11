#!/usr/bin/env bash
# 定时重建预渲染产物（T0，）：build+prerender → 接线/空壳门 → 只同步 dist/prerendered/ 到生产。
#
# 由 launchd `com.blueline.prerender` 定时拉起（默认每 6 小时）；也可手动跑：
#   bash deploy/local-launchd/rebuild-prerendered.sh              # 只本地重建（不上传）
#   PUBLISH=1 bash deploy/local-launchd/rebuild-prerendered.sh    # 重建并上传（= 上线动作）
#
# 退出码：0 = 重建成功（按 PUBLISH 决定是否上传）；3 = 产物已重建但**未发布**（服务器不可达）；
#         1 = 重建或机检门失败（此时**绝不发布**，线上保持上一版产物）。
#
# 为什么在本地跑：预渲染要 headless Chrome，而生产是 2C2G 香港轻量机，
# 不适合常驻 Chrome；本地重建 + 只 rsync 预渲染产物，把重活留在本机。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"

SERVER="${SERVER:-root@your-host}"
DEST="${DEST:-/var/www/blueline}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/codex}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=6)
if [[ -f "$SSH_KEY" ]]; then
  SSH_OPTS+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
fi
PUBLISH="${PUBLISH:-0}"
LOCK="$ROOT/.prerender-rebuild.lock"
BACKUP="$ROOT/.prerender-dist-backup"
export BL_PRERENDER_CONCURRENCY="${BL_PRERENDER_CONCURRENCY:-2}"

log() { printf '%s %s\n' "$(date '+%F %T')" "$*"; }

# 单人锁：并发重建会让 vite preview 的 strictPort(4173) 直接报错，这里提前挡掉并说明原因。
if ! mkdir "$LOCK" 2>/dev/null; then
  log "已有一次重建在进行（$LOCK 存在）——本次跳过（非失败）"
  exit 0
fi
cleanup() {
  status=$?
  trap - EXIT
  rmdir "$LOCK" 2>/dev/null || true
  if [[ "$status" -ne 0 && -d "$BACKUP" ]]; then
    rm -rf "$ROOT/dist"
    mv "$BACKUP" "$ROOT/dist"
    log "重建失败：已恢复完整的上一轮 dist（含 HTML 与对应 assets）"
  else
    rm -rf "$BACKUP"
  fi
  exit "$status"
}
trap cleanup EXIT

log "== 重建开始（PUBLISH=${PUBLISH}，预渲染并发=${BL_PRERENDER_CONCURRENCY}）=="

# vite build 会清空整个 dist，先备份完整旧版；任何后续步骤失败都由 EXIT trap 恢复。
rm -rf "$BACKUP"
if [[ -d "$ROOT/dist" ]]; then
  cp -R "$ROOT/dist" "$BACKUP"
fi

# 顺序纪律（见 deploy/upload.sh:26-29）：prerender 内部已串联 build，**不得**在它之后再跑 build。
npm run prerender

# 接线一致性 + 产物断言（含 B5 空壳门、动态页覆盖、sitemap/robots/OG）：红了就停，绝不把空壳发上线。
node scripts/check-prerender-wiring.mjs --require-artifacts

PAGES_N="$(ls dist/prerendered/*.html 2>/dev/null | wc -l | tr -d ' ')"
STORY_N="$(ls dist/prerendered/story-*.html 2>/dev/null | wc -l | tr -d ' ')"
EVENT_N="$(ls dist/prerendered/event-*.html 2>/dev/null | wc -l | tr -d ' ')"
SIZE="$(du -sh dist/prerendered 2>/dev/null | cut -f1)"
log "产物就绪：${PAGES_N} 页（专题 ${STORY_N} / 事件 ${EVENT_N}）/ ${SIZE}"


if [[ "$PUBLISH" != "1" ]]; then
  log "PUBLISH≠1（本地重建模式）→ **不上传**。要上线：PUBLISH=1 bash deploy/local-launchd/rebuild-prerendered.sh"
  log "== 重建结束（未发布）=="
  exit 0
fi

if ! ssh "${SSH_OPTS[@]}" "$SERVER" true 2>/dev/null; then
  log "服务器不可达（${SERVER}）→ 产物已重建但【未发布】（退出码 3；这不是重建失败）"
  exit 3
fi

# 只同步预渲染产物（不动 assets/ 与其它 dist 内容 ⇒ 不可能误删资产）；
# 口径与 upload.sh 的 dist 同步一致（--no-owner/--no-group/--chmod）。
rsync -avz --delete --no-owner --no-group --chmod=D755,F644 -e "ssh ${SSH_OPTS[*]}" \
  dist/prerendered/ "${SERVER}:${DEST}/dist/prerendered/"

# sitemap/robots 与产物同轮变化（lastmod 跟数据走、URL 集合跟专题集合走）⇒ 必须一起发布，
# 否则线上 sitemap 会停留在上一次部署的 URL 集合。og-default.png 是 OG 卡的站内图，
# 缺它则所有 og:image 404（社媒卡片空白），故一并兜底同步（不存在则跳过，不 falsify 成功）。
EXTRA_FILES=(dist/sitemap.xml dist/robots.txt)
[[ -f dist/og-default.png ]] && EXTRA_FILES+=(dist/og-default.png)
rsync -avz --no-owner --no-group --chmod=F644 -e "ssh ${SSH_OPTS[*]}" \
  "${EXTRA_FILES[@]}" "${SERVER}:${DEST}/dist/"

log "已发布 → ${SERVER}:${DEST}/dist/（prerendered/ + sitemap.xml + robots.txt；Caddy 直出，@prerendered no-cache 回源校验）"
log "== 重建结束（已发布）=="
