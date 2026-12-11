#!/usr/bin/env node
// 港股资金与筹码日频同步 CLI（补强 ①）
//
// 日常由 cron 每日维护区（12h 窗口）自动跑 syncHkexDaily；本脚本用于手动补抓/对账：
//   node scripts/sync-hkex-daily.mjs              # 补最近 5 个交易日（幂等，已有行跳过）
//   node scripts/sync-hkex-daily.mjs --days=20    # 补最近 20 个交易日
//   node scripts/sync-hkex-daily.mjs --force      # 重抓（覆盖已有行）
//   node scripts/sync-hkex-daily.mjs --db=/path/to.sqlite
//
// 数据源：港交所每日市场报告（官方免费，单页 ~25MB，实测 ~6s/日）。
// 只写 market_flows 旁路表（PK=day，幂等覆盖）；不碰 story/events/账本。
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncHkexDaily } from '../server/modules/collect/hkex-daily.mjs'
import { ensureSchemaExtras, readMarketFlows } from '../server/shared/db/access.mjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const dbArg = process.argv.find((a) => a.startsWith('--db='))
const DB = dbArg ? dbArg.slice(5) : join(REPO, 'server/blueline.sqlite')
const daysArg = process.argv.find((a) => a.startsWith('--days='))
const DAYS = daysArg ? Math.max(1, Number(daysArg.slice(7)) || 5) : 5
const FORCE = process.argv.includes('--force')

if (!existsSync(DB)) {
  console.log(`skip: 库不存在 ${DB}`)
  process.exit(0)
}
const db = new DatabaseSync(DB)
ensureSchemaExtras(db)

const t0 = Date.now()
const res = await syncHkexDaily(db, { maxDays: DAYS, force: FORCE })
console.log(`同步完成：新增 ${res.added} 天 · 跳过 ${res.skipped} 天 · 失败 ${res.failed.length} 天（耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s）`)
for (const f of res.failed) console.log(`  ✗ ${f.day}：${f.error}`)

const rows = readMarketFlows(db, DAYS)
if (rows.length) {
  console.log('\n最近序列（港交所口径）：')
  for (const r of rows.slice(-Math.min(10, rows.length))) {
    const yi = (v) => (Number.isFinite(v) ? `${(v / 1e8).toFixed(0)} 亿` : '—')
    const pc = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—')
    console.log(`  ${r.day}  成交额 ${yi(r.turnover).padStart(8)}  沽空 ${yi(r.shortTurnover).padStart(8)}  沽空占比 ${pc(r.shortRatio).padStart(6)}  涨/跌 ${r.adv ?? '—'}/${r.dec ?? '—'}`)
  }
}
db.close()
