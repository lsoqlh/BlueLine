#!/usr/bin/env node
// 行情数据每日管线（治本三件套之一）——快照批刷 + 历史补齐 + 失败清单持久化。
// 根治「行情缺失/加载慢/数据不全」：不再逐只懒拉靠人发现；失败进清单可查（HST.AX 这类
// datapro 无此证券代码的 4003 永久失败一目了然）、冷却后自动重试、成功即清除。
//
// 预算派生制：不再手写常数——快照份额 = tracked 数 + 余量
// （MARKET_SYNC_SNAPSHOT_BUDGET_MARGIN，默认 30），全量管线 = 快照派生 + 历史补齐
// 固定额（MARKET_SYNC_HISTORY_BUDGET_FIXED，默认 130；无 history 或 bars<260 的
// ticker，EODHD 1 call/只拉上市以来全历史后 slice(-260)）。EODHD 包月订阅不按量
// 计费，预算=限速节流；显式 env >0（MARKET_SYNC_SNAPSHOT/DAILY_CALL_BUDGET）仍可收紧。
// EODHD 两级兜底（404 → 单票 datapro；网络错误 → 整批 datapro）在 market-sync.mjs 内部。
// 超预算顺延明天（失败清单 reason='budget-deferred'）。幂等可重跑；dry-run 默认不烧配额。
//
// 用法：
// node scripts/sync-market-data.mjs # dry-run：看计划与失败清单
//   node scripts/sync-market-data.mjs --yes               # 执行全量管线（预算自动派生）
//   node scripts/sync-market-data.mjs --daily [--yes]     # cron 同款快照批刷子集（预算自动派生）
//   node scripts/sync-market-data.mjs --ticker=HST.AX,RIO.AX   # 定向过滤（逗号分隔多只）
//   node scripts/sync-market-data.mjs --budget=200 --yes  # 覆盖管线日预算（手动收紧）
// cron 挂接：server/index.mjs 的 refreshStockMarketDaily 每天跑 --daily 子集
// （runMarketSyncDaily，同一模块同口径），保持每日 mergeBars 累积语义不变。
import { DatabaseSync } from 'node:sqlite'
import { ensureSchemaExtras } from '../server/shared/db/access.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { dataproStatus } from '../server/modules/collect/datapro.mjs'
import { runMarketSyncFull, runMarketSyncDaily, marketFailures, MARKET_FAILURES_FILE } from '../server/modules/collect/market-sync.mjs'

const yes = process.argv.includes('--yes')
const daily = process.argv.includes('--daily')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  return m ? m.split('=')[1] : dflt
}
const BUDGET = Number(arg('budget', 0)) || 0
const TICKER_FILTER = [...new Set((arg('ticker', '') ?? '')
  .split(',').map((t) => t.trim().toUpperCase()).filter(Boolean))]

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
// 脚本直连 DB（不走 openDb），stock_market 等增量表要自己确保存在
// （与 scripts/backfill-stock-history.mjs 同口径）
ensureSchemaExtras(db)

const log = console.log
log(`[market-sync] 管线启动：${daily ? 'daily 子集' : '全量'}${yes ? '' : '（dry-run）'}${TICKER_FILTER.length ? `，过滤 ${TICKER_FILTER.join(' ')}` : ''}`)
const summary = daily
  ? await runMarketSyncDaily(db, { yes, budget: BUDGET || undefined, tickerFilter: TICKER_FILTER, log })
  : await runMarketSyncFull(db, { yes, budget: BUDGET || undefined, tickerFilter: TICKER_FILTER, log })

// ── 对账输出（d）：总数/成功/失败（清单内）/新增历史/配额消耗 ──────────────────
const failures = marketFailures()
const inCooldown = Object.entries(failures).filter(([, f]) => Date.now() < Number(f.cooldownUntil))
const ds = dataproStatus()
log('')
log('── 对账 summary ─────────────────────────────────────────────')
log(`快照批刷：成功 ${summary.snapshots}/${summary.total}（历史合并 ${summary.histories}）${summary.failed ? `，失败进清单 ${summary.failed}` : ''}${summary.skippedCooldown ? `，冷却跳过 ${summary.skippedCooldown}` : ''}${summary.deferred ? `，顺延 ${summary.deferred}` : ''}`)
if (!daily) {
  log(`历史补齐：新增 ${summary.historyFilled}/${summary.historyCandidates} 只 90 日历史${summary.historyFailed ? `，失败进清单 ${summary.historyFailed}` : ''}；消耗 ${summary.calls + summary.historyCalls} 次 call（快照 ${summary.calls} + 历史 ${summary.historyCalls}）`)
}
log(`失败清单（${MARKET_FAILURES_FILE}）：${Object.keys(failures).length} 条，冷却中 ${inCooldown.length} 条`)
for (const [t, f] of Object.entries(failures)) {
  const cd = Date.now() < Number(f.cooldownUntil) ? '（冷却中）' : '（冷却到期，下次重试）'
  log(`  ${t}: ${f.reason}（attempts=${f.attempts}，last=${f.lastAttempt}）${cd}`)
}
log(`datapro 台账今日已用：${ds.callsToday}/${ds.dailyCap} 次`)
log(`模式：${daily ? 'daily 子集' : '全量'}，${yes ? '已执行' : 'dry-run（加 --yes 执行）'}`)
