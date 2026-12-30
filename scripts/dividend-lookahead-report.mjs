#!/usr/bin/env node
// 官方公告前瞻除净日 · 对账报表（阶段 1 影子模式出闸判据的唯一查看入口）
//
// 「一致率 ≥95% 才进阶段 2」的算法（实现在 server/modules/collect/dividend-lookahead.mjs lookaheadReport）：
//   样本 = 台账里每条「公告侧抽取出的除净日」（键 ticker|exDate，同一票同日多份公告收敛一条）。
//   分母 = 两侧都有日期的样本 = match + conflict：
//     · match    = 日历行（EODHD srv-div-*/srv-cal-*-dividend-*）出现同日 → 抽取正确
//     · conflict = 日历行出现的日期与公告日不同（±10 天内）→ 抽取错或上游改期（R2 台账，逐条可列）
//   分子 = match。agreement = match / (match + conflict)。
//   不进分母：pending（日历未到）、calendar-missing（公告有、日历 30 天未到=覆盖缺口）、
//   out-of-window（除净日超补位窗，未产行）、superseded（被修订版取代）、retracted（撤回）、
//   ambiguous（同一事件多日期且非更新版 → 丢弃）。
//
// 只读：不写库、不写台账（--reconcile 只在内存里重算一遍对账，用于「今天新到的日历行」即刻可见）。
//
// 用法：
//   node scripts/dividend-lookahead-report.mjs                 # 读台账打印报表
//   node scripts/dividend-lookahead-report.mjs --reconcile     # 先对当前库重算对账（内存，不落盘）
//   node scripts/dividend-lookahead-report.mjs --json          # 机器可读输出
//   node scripts/dividend-lookahead-report.mjs --db=/path/x.sqlite --ledger=/path/y.json
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? null

// 先定 env 再 import（模块在 import 时解析 DB_FILE / LEDGER_PATH；--db/--ledger 覆盖）
if (arg('db')) process.env.BLUE_LINE_DB_FILE = arg('db')
if (arg('ledger')) process.env.BLUE_LINE_DIVIDEND_LOOKAHEAD_LEDGER = arg('ledger')

const { LEDGER_PATH, readLedger, lookaheadReport, reconcileDividendLookahead } = await import('../server/modules/collect/dividend-lookahead.mjs')
const { DB_FILE } = await import('../server/shared/state-store.mjs')

if (!existsSync(LEDGER_PATH)) {
  console.log(`台账不存在：${LEDGER_PATH}`)
  console.log('（阶段 1 尚未在库上跑过一轮；worker 每日一轮会创建它，或用 --ledger= 指定）')
  process.exit(0)
}
const ledger = readLedger()
const today = new Date().toISOString().slice(0, 10)
let reconcile = null
if (process.argv.includes('--reconcile')) {
  // 只读复算：直接改内存里的 ledger（不落盘）——用于看「今天新到的日历行」带来的最新裁决
  const db = new DatabaseSync(DB_FILE, { readOnly: true })
  reconcile = reconcileDividendLookahead(db, ledger, { today })
  db.close()
}
const rep = lookaheadReport(ledger)

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ db: DB_FILE, ledger: LEDGER_PATH, today, ...(reconcile ? { reconcile } : {}), report: rep }, null, 1))
  process.exit(0)
}

const pct = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`)
console.log(`官方公告前瞻除净日 · 对账（阶段 1 影子模式）`)
console.log(`  库：${DB_FILE}`)
console.log(`  台账：${LEDGER_PATH}`)
console.log(`  样本：${rep.samples} 条；两侧都有日期 ${rep.crossChecked} 条（一致 ${rep.matched} / 冲突 ${rep.conflicted}）`)
console.log(`  **一致率：${pct(rep.agreement)}**（出闸线 ≥95%，且样本 ≥30 条）`)
if (reconcile) console.log(`  本轮复算：match ${reconcile.matched} · conflict ${reconcile.conflicted} · pending ${reconcile.pending} · calendar-missing ${reconcile.missing} · 删前瞻行 ${reconcile.removed}`)
console.log(`  分档：${Object.entries(rep.byVerdict).map(([k, v]) => `${k}=${v}`).join(' · ')}`)
console.log(`  按市场：${Object.entries(rep.byMarket).map(([k, v]) => `${k}(一致${v.match}/冲突${v.conflict}/其他${v.other})`).join(' · ')}`)
if (rep.conflicts.length) {
  console.log(`  冲突逐条（R2 台账：两侧日期 + 证据 id + R3 价格复核，供人工判读）：`)
  for (const c of rep.conflicts) {
    console.log(`    · ${c.ticker}｜公告 ${c.announcementDate} vs 日历 ${c.calendarDate}（${c.calendarEventId ?? 'n/a'}）｜R3 ${c.priceCheck ?? 'n/a'}｜公告《${c.annTitle ?? ''}》`)
  }
} else {
  console.log('  冲突逐条：无')
}
