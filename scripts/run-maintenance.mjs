#!/usr/bin/env node
// BlueLine 每日维护入口（运维）——systemd timer 驱动，与产品 cron 开关解耦。
//
// 语义（有意设计，写在最前面）：本入口由 deploy/blueline-maintenance.timer 拉起，
// **不受 SERVER_CRON_ENABLED 控制**——备份 / WAL 守卫 / doctor-lite 是可用性底线，
// 不是产品功能。维护 永久关闭线上 cron 后，runServerCron 里的维护段不再
// 运行（pipeline.mjs 内两处调用已移除）；本入口是 guardWalHealth / runDailyMaintenance
// 的**唯一调用者**（双调用者会造成双份 .backup 竞争 + 轮换互相删除对方刚写的快照）。
//
// 步骤（顺序有意）：
//   1. guardWalHealth()——先做 split-brain 检查，备份失败也保证守卫跑过；
//   2. runDailyMaintenance()——doctor-lite（链接证据违例/噪声告警）+ 在线备份
//      （.backup + quick_check 验证，全池轮换保留 BACKUP_KEEP 份）。
//
// 用法：
//   node scripts/run-maintenance.mjs                                    # 生产（systemd 调用）
//   BLUE_LINE_DB_FILE=/tmp/copy.sqlite node scripts/run-maintenance.mjs # 干跑（副本库）
//
// 退出码：0 = 备份成功；1 = 备份失败或异常（systemd 记 unit failed，`systemctl --failed` 可见）。
import { guardWalHealth, runDailyMaintenance, BACKUP_KEEP } from '../server/shared/maintenance.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'

const startedAt = Date.now()
console.log(`[maintenance-runner] start db=${DB_FILE} keep=${BACKUP_KEEP}`)

let report = null
try {
  guardWalHealth()
  report = runDailyMaintenance()
} catch (err) {
  console.error(`[maintenance-runner] failed: ${err?.stack ?? err?.message ?? err}`)
  process.exitCode = 1
}

// ── 数据新鲜度检查（全面体检 配套）────────────────────────────
// **为什么放在这里**：线上 `SERVER_CRON_ENABLED=0` 是维护刻意的（生产数据由本地验证后
// 上传），但此前"停摆"完全不可见——体检实测线上内容停更 61 小时、首页已在展示过期预测，
// 而站点 200、健康面全绿、零告警。任何挂在 cron 里的检查在 cron 关闭时都不会执行，
// 「cron 关了导致内容停更」这件事**必须由 cron 之外的路径发现**；本入口由 systemd timer
// （每日 03:30）拉起、与 cron 解耦，正是唯一合适的观察点。
// 判据口径见 server/shared/freshness.mjs 头注释（用 last_refreshed_ms，**不是** savedAt）。
// 失败绝不阻断维护：备份/守卫才是本脚本的硬职责，新鲜度只做提醒。
try {
  const { freshnessOf, readNewestContentRefreshMs, describeFreshness } = await import('../server/shared/freshness.mjs')
  const { notifyStaleData } = await import('../server/shared/alerting.mjs')
  const { nodeDb } = await import('../server/shared/state-store.mjs')
  const f = freshnessOf({ newestRefreshMs: readNewestContentRefreshMs(nodeDb()) })
  console.log(`[maintenance-runner] ${describeFreshness(f)}`)
  await notifyStaleData({
    level: f.level,
    ageHours: f.ageHours ?? 0,
    newestRefreshIso: f.newestRefreshIso,
    hint: '线上为「本地验证后上传」工作流、cron 永久关闭（SERVER_CRON_ENABLED=0）⇒ 该提醒属预期节奏；'
      + '若已多日未上传，首页会出现"已过期却仍标高置信"的预测。',
  })
} catch (err) {
  console.error(`[maintenance-runner] 新鲜度检查失败（非致命）：${err?.message ?? err}`)
}

// ── 模拟盘账本新鲜度检查（治本 ④）────────────────────────────────
// **为什么在这里**（与上一条新鲜度检查同因）：的 cron 被僵尸 running 行
// 挡死后，挂在该 tick 末尾的 portfolio tick 一次都没跑，模拟盘 asOf 停在 10-06 三天；
// 「账本过期」的检查若只挂在 cron 里，cron 停摆时**永远不会执行**——正是事故发生时的
// 结构性盲区。本入口由 systemd/launchd 定时拉起、与 cron 解耦，是唯一合适的观察点。
// 判据与告警实现 = portfolio.mjs 的 reportPortfolioFreshness（与 cron 路径同源同一份，
// 不在这里另写一套阈值）。失败绝不阻断维护（备份/守卫才是硬职责）。
try {
  const { reportPortfolioFreshness } = await import('../server/modules/present/portfolio.mjs')
  const { LIMITS } = await import('../server/shared/limits.mjs')
  if (LIMITS.portfolio.enabled) {
    const { nodeDb } = await import('../server/shared/state-store.mjs')
    const a = await reportPortfolioFreshness(nodeDb())
    console.log(`[maintenance-runner] 虚拟盘账本新鲜度：${a.level}`
      + (a.level === 'stale' ? `（${a.staleMarkets.join('/')}）` : '')
      + ` · ${a.markets.map((m) => `${m.market}: ledger=${m.ledgerLast ?? '—'} axis=${m.axisLast ?? '—'} 未入账 ${m.unprocessedSessions} 日`).join(' · ')}`)
  }
} catch (err) {
  console.error(`[maintenance-runner] 虚拟盘账本新鲜度检查失败（非致命）：${err?.message ?? err}`)
}

if (report) {
  const doctor = report.doctor ? JSON.stringify(report.doctor) : 'null'
  console.log(`[maintenance-runner] done in ${Date.now() - startedAt}ms doctor=${doctor} backup=${report.backup ?? 'FAILED'}`)
  if (!report.backup) process.exitCode = 1
}
// ⚠ 不调 process.exit()：doctor-lite / 备份失败的告警是 fire-and-forget 的 fetch
// （notifyOpsError 内部 void），进程若立即退出会把还没发出的告警一起带走。
// 用 exitCode + 自然退出，让事件循环排空在途请求（告警 fetch 自带 10s 超时兜底）。
