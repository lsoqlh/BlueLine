#!/usr/bin/env bash
# Blue Line 一键构建并上传到阿里云服务器
# 用法: ./deploy/upload.sh [root@your-host|your-host]
# 注意: .env 不会上传（含密钥），首次部署需单独 scp，见 历史设计记录
# （原 deploy/DEPLOY.md 已迁入 depts；部署流程以该文档为准）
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
if [[ -n "${SSH_KEY:-}" ]]; then
  SSH_CMD+=( -i "${SSH_KEY}" -o IdentitiesOnly=yes )
fi
SSH_RSYNC_CMD="$(printf '%q ' "${SSH_CMD[@]}")"

cd "$(dirname "$0")/.."

echo "==> 构建前端 + 预渲染静态页…"
# 预渲染（E11-a）：产物 = dist/prerendered/，由 Caddy 的 @pp_* 段直出（deploy/Caddyfile）。
# ⚠ 顺序不可换：prerender 必须**替代** `npm run build`，不能排在它之后——
#   vite build 会清空 dist/（emptyOutDir）⇒ 后跑的 build 会把刚产出的预渲染页删掉，
#   线上静默退回 SPA 壳（HTTP 仍 200，看不出降级）。`npm run prerender` 内部已串联 build。
# ⚠ 运行前提：本机后端在线（页面数据走 /api；vite preview 的代理目标可由 BLUE_LINE_API_PROXY
#   覆盖，缺省 http://localhost:8787）+ 本机 Google Chrome（headless；BL_UI_CHROME 可覆盖路径）。
# 显式降级开关 SKIP_PRERENDER=1：跳过预渲染 ⇒ 4 个接入页（/about、/methodology、/privacy、/v2）退回 SPA 壳（会打警告，不静默）。
if [[ "${SKIP_PRERENDER:-0}" == "1" ]]; then
  echo "⚠ SKIP_PRERENDER=1 ⇒ 跳过预渲染：线上 5 个静态接入页（/about、/methodology、/privacy、/v2、/news）+ 全部专题/事件页将退回 SPA 壳，sitemap.xml/robots.txt 也不会生成（预渲染接线命中不到产物，静默降级已显式声明）"
  npm run build
else
  npm run prerender
  echo "==> 部署前置门：预渲染产物 ↔ Caddy 接线机检（产物缺失/陈旧/含内联脚本即中断，不带着坏产物上线）…"
  node scripts/check-prerender-wiring.mjs --require-artifacts
fi

echo "==> 部署前：服务器端自动快照（回滚点）…"
"${SSH_CMD[@]}" "${SERVER}" "mkdir -p '${DEST}/server/backups'; sqlite3 '${DEST}/server/blueline.sqlite' '.backup ${DEST}/server/backups/pre-deploy-$(date +%Y%m%d-%H%M%S).sqlite' && echo '快照完成'"

echo "==> 上传 dist/ 与 server/（排除数据文件与密钥）…"
rsync -avz --delete --no-owner --no-group --chmod=D755,F644 -e "${SSH_RSYNC_CMD}" \
  --filter 'P assets/***' \
  --exclude 'data.json*' --exclude 'blueline.sqlite*' --exclude '*.sqlite*' --exclude 'backfill-cache.json' --exclude 'usage-meter.json' --exclude '.env*' --exclude '.DS_Store' \
  dist/ "${SERVER}:${DEST}/dist/"
# server/ 加 --delete：重命名/删除的模块不在线上留死文件（运维岗发现的不一致；
# 实例： 删除的 server/ssr.mjs 即由本行带到线上一起消失）。
# 但必须排除服务器运行时文件（完整清单， SRE 归档单补全 F1 同类遗漏）：
#   ① 库与备份：blueline.sqlite* / *.sqlite* / backups/ / data.json*
#   ② 配额与用量台账：datapro-usage.json / eodhd-usage.json / usage-meter.json / commodity-spot-usage.json
#   ③ 轮巡/同步进度台账：dividend-sync.json / calendar-sync.json / announcement-sync.json /
#      param-extract-sync.json / eodhd-news-cache.json / eodhd-news-backfill-ledger-*.json /
#      eodhd-news-history-ledger-*.json / pipeline-batch-ledger-*.json
#   ④ 行情/检索旁路状态与清单：market-sync-failures.json / eodhd-no-coverage.json /
#      eodhd-short-history.json / hkex-boardlot.json / delisted-candidates.json / backfill-cache.json
#   ⑤ 派生数据与缓存：pdf-cache.json / industry-auto.json / industry-semi.json / .ris-cache/
#   ⑥ 本地运行产物与密钥：.env / *.tmp / blueline.log（本地 nohup 重定向，线上用 journald）
# 否则 --delete 会把线上这些"数据"误删（验证工程师抓到的回归），或被本地开发态覆盖
# （ 后端审计 F1：进度/冷却清单被覆盖后线上已查轮巡全量重查、已知死票
# 重复烧 EODHD 配额；calendar-sync 与 eodhd-no-coverage 为同审计后新增的同款运行时文件。
# SRE：announcement-sync / delisted-candidates / eodhd-short-history / eodhd-news-cache /
# hkex-boardlot / commodity-spot-usage / param-extract-sync / industry-auto / industry-semi /
# pdf-cache / blueline.log / eodhd-news-history-ledger-*.json / pipeline-batch-ledger-*.json
rsync -avz --delete --no-owner --no-group --chmod=D755,F644 -e "${SSH_RSYNC_CMD}" \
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
  server/ "${SERVER}:${DEST}/server/"

echo "==> 上传 scripts/（数据治理与运维工具，随代码版本走）…"
rsync -avz --delete --no-owner --no-group --chmod=D755,F644 -e "${SSH_RSYNC_CMD}" \
  scripts/ "${SERVER}:${DEST}/scripts/"

if [[ "${APPLY_CADDY:-1}" == "1" && -f deploy/Caddyfile ]]; then
  echo "==> 应用 Caddyfile（先校验、备份，再 reload）…"
  rsync -avz -e "${SSH_RSYNC_CMD}" deploy/Caddyfile "${SERVER}:/tmp/blueline-Caddyfile"
 # ⚠ 日志目录的属主必须归 caddy（ 实测踩坑，**不改会每次部署都中断**）：
  #   本脚本以 root 经 ssh 执行，而 Caddyfile 的站点级 `log { output file
  #   /var/log/caddy/csp-report.log }` 是**由 caddy 用户**去打开的。Caddy 以
  #   `User=caddy` 运行且 unit 带 `ProtectSystem=full`：一旦该文件由 root 建出
  #   （任何以 root 跑的工具碰过它就会如此：手写、`install`、日志轮转、或本脚本
  #   早先版本那次 `reload` 失败后留下的中间态），caddy 无权写入 ⇒
  #   `caddy validate` **照样通过**（它不建日志 writer），但 `systemctl reload` 会被
  #   admin API 以 400 拒绝：`setting up custom log 'log0': open
  #   /var/log/caddy/csp-report.log: permission denied`。
  #   后果：**Caddy 静默留在旧配置**（站点仍 200，看不出失败），而本脚本因 set -e 就此
  #   中断 —— 本次即导致「前端已上传、后端还没重启」的中间态（新前端打旧后端的
  #   /api/feed 404，首页显性报错），必须手工补完。
  #   故：reload 前先确保目录与文件属主为 caddy、权限 640。
  "${SSH_CMD[@]}" "${SERVER}" 'set -e; caddy validate --config /tmp/blueline-Caddyfile --adapter caddyfile; mkdir -p /var/log/caddy; chown caddy:caddy /var/log/caddy; if [ -e /var/log/caddy/csp-report.log ]; then chown caddy:caddy /var/log/caddy/csp-report.log; chmod 640 /var/log/caddy/csp-report.log; fi; cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date +%Y%m%d%H%M%S)"; install -m 0644 /tmp/blueline-Caddyfile /etc/caddy/Caddyfile; systemctl reload caddy; systemctl is-active caddy'
fi

echo "==> 部署 worker systemd unit（独立进程；stop → enable --now 强制加载新代码）…"
rsync -avz -e "${SSH_RSYNC_CMD}" deploy/blueline-worker.service "${SERVER}:/tmp/blueline-worker.service"
# SRE 审计修复：对已在运行的 unit，`systemctl enable --now` 是 no-op——
# worker 进程一直跑旧内存代码，**新 worker 代码从未随部署生效**。必须先 stop 再
# enable --now（= 重启）。顺序有约束：在 server/ rsync 之后（新代码已落盘）、
# DB 维护/推送之前（避免 worker 持旧连接跨越库变更窗口）。
"${SSH_CMD[@]}" "${SERVER}" 'systemctl stop blueline-worker 2>/dev/null || true; install -m 0644 /tmp/blueline-worker.service /etc/systemd/system/blueline-worker.service && systemctl daemon-reload && systemctl enable --now blueline-worker && systemctl is-active blueline-worker'

echo "==> 部署维护 unit + timer（每日 03:30 备份/WAL 守卫，与 SERVER_CRON_ENABLED 解耦）…"
rsync -avz -e "${SSH_RSYNC_CMD}" deploy/blueline-maintenance.service deploy/blueline-maintenance.timer "${SERVER}:/tmp/"
# timer 用 enable + restart（不是 enable --now）：与 worker 同类坑——对已激活的 timer，
# enable --now 不重排计划，改 OnCalendar 后新时间不生效；restart 强制按新 unit 重新武装。
"${SSH_CMD[@]}" "${SERVER}" 'install -m 0644 /tmp/blueline-maintenance.service /etc/systemd/system/blueline-maintenance.service && install -m 0644 /tmp/blueline-maintenance.timer /etc/systemd/system/blueline-maintenance.timer && systemctl daemon-reload && systemctl enable blueline-maintenance.timer && systemctl restart blueline-maintenance.timer && systemctl list-timers blueline-maintenance.timer --no-pager'

if [[ "${SKIP_ASSET_CLEANUP:-0}" != "1" ]]; then
  echo "==> 清理旧前端 assets（保留当前版本引用与最近 ${ASSET_KEEP_DAYS:-14} 天）…"
  DEST="${DEST}" ASSET_KEEP_DAYS="${ASSET_KEEP_DAYS:-14}" ./deploy/cleanup_remote_assets.sh "${SERVER}"
fi

echo "==> 数据维护 + 重启（停服 → 实体名回填 → 衍生数据重建 → 体检 → 起服）…"
if [[ "${SKIP_DB_MAINTENANCE:-0}" == "1" ]]; then
  # 即使跳过 DB 维护，也必须让 web 与 worker 同批加载刚上传的同版代码。
  "${SSH_CMD[@]}" "${SERVER}" 'systemctl restart blueline blueline-worker && systemctl is-active blueline blueline-worker'
else
  # doctor 返回非零（FAIL 级检查）也不阻断起服——体检报告打在日志里人工看。
 # worker 成对停/起（ SRE）：维护窗口内不留第二个写进程；`;` 分隔保证
  # 即使 worker stop 失败（首部署 unit 未装）也继续，起服段两个 unit 都拉起并核对。
  "${SSH_CMD[@]}" "${SERVER}" "cd '${DEST}' && systemctl stop blueline && systemctl stop blueline-worker; node scripts/backfill-entity-names.mjs --yes && node scripts/rebuild-derived-state.mjs --yes && node scripts/db-doctor.mjs; systemctl start blueline && systemctl start blueline-worker && systemctl is-active blueline blueline-worker"
fi

echo "==> 部署后 smoke gate（health/state/assets 任一 FAIL 则非零退出）…"
if [[ "${SKIP_SMOKE:-0}" != "1" ]]; then
  DEST="${DEST}" ./deploy/run_production_checks.sh "${SERVER}" || {
    echo "❌ 部署后 smoke 检查失败，请立即回滚（回滚点：${DEST}/server/backups/pre-deploy-*.sqlite）"
    exit 1
  }
fi

echo "==> 完成 → https://example.com"
