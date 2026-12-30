// 回归测试：/api/stock/history 与
// 市场日刷的 mergeBars 累积写存在「读旧 bars → await 上游 → merge → 写回」竞态——
// await 期间 cron/另一请求合入的新 bar 会被陈旧 existing 覆盖丢。
// 修复 = mergeStockHistoryBars 的 BEGIN IMMEDIATE 事务（事务内重读最新 bars 再 merge）。
// 本测试模拟并发交错：请求 A 先读旧快照 → 请求 B 合入新 bar → 请求 A 写回。
// 运行：node scripts/test-history-merge-tx.mjs
import { DatabaseSync } from 'node:sqlite'
import { existsSync, unlinkSync } from 'node:fs'
import { mergeBars } from '../server/modules/collect/datapro.mjs'
import { openDb, readMarket, writeMarket, mergeStockHistoryBars } from '../server/shared/db/access.mjs'

const DBPATH = '/tmp/bl-history-tx-test.sqlite'
if (existsSync(DBPATH)) unlinkSync(DBPATH)

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// 预置最小 entities 表（生产库由 migrate-normalize 建；openDb 的 ensureSchemaExtras
// 在 entities 存在时才建 stock_market，且 stock_market.ticker 外键引用 entities）
const pre = new DatabaseSync(DBPATH)
pre.exec(`CREATE TABLE IF NOT EXISTS entities (
  ref TEXT PRIMARY KEY, ticker TEXT UNIQUE, name TEXT, name_zh TEXT, metadata TEXT,
  type TEXT NOT NULL DEFAULT 'company', tracked INTEGER NOT NULL DEFAULT 0,
  featured INTEGER NOT NULL DEFAULT 0
)`)
pre.prepare(`INSERT INTO entities (ref, ticker, name) VALUES (?, ?, ?)`).run('sim-ax', 'SIM.AX', 'SimCo')
pre.prepare(`INSERT INTO entities (ref, ticker, name) VALUES (?, ?, ?)`).run('fresh-ax', 'FRESH.AX', 'FreshCo')
pre.close()

const db = openDb(DBPATH)
const bar = (d, c) => ({ date: d, open: c, high: c, low: c, close: c, volume: 1 })
const b1 = bar('2026-08-10', 10)
const b2 = bar('2026-08-11', 11)
const b3 = bar('2026-08-12', 12)

// 种子：库里已有 b1
writeMarket(db, 'SIM.AX', 'history', { bars: [b1] })

// ── 并发交错模拟 ──
// 请求 A：先读了旧快照（修复前代码在 await fetch 之前读、之后用陈旧 existing merge）
const stale = readMarket(db, 'SIM.AX', 'history', null)?.bars
check('请求 A 读到旧快照 [b1]', stale?.length === 1 && stale[0].date === b1.date)

// 期间（A 在 await 上游）：请求 B / cron 合入 b2
const mergedB = mergeStockHistoryBars(db, 'SIM.AX', [b2])
check('请求 B 事务合并后 = [b1,b2]', mergedB.length === 2 && mergedB.at(-1).date === b2.date)

// 请求 A 用陈旧 existing 走旧路径（缺陷演示）：会丢 b2
const oldWay = mergeBars(stale, [b3]).slice(-260)
check('旧路径（缺陷可复现）：陈旧读合并丢 b2', oldWay.length === 2 && !oldWay.some((x) => x.date === b2.date))

// 请求 A 走修复路径：事务内重读，保留 b2
const fixed = mergeStockHistoryBars(db, 'SIM.AX', [b3])
check('修复路径：事务内重读合并 = [b1,b2,b3]',
  fixed.length === 3 && fixed.map((x) => x.date).join(',') === '2026-08-10,2026-08-11,2026-08-12',
  JSON.stringify(fixed.map((x) => x.date)))
const onDisk = readMarket(db, 'SIM.AX', 'history', null)?.bars
check('落库与返回一致', onDisk?.length === 3)

// ── 幂等：同批 bar 再 merge 不追加重复 ──
const again = mergeStockHistoryBars(db, 'SIM.AX', [b3])
check('同批重复 merge 幂等（仍 3 根）', again.length === 3)

// ── 冷启动（无存量）：直接事务写入 ──
const fresh = mergeStockHistoryBars(db, 'FRESH.AX', [b1, b2])
check('无存量冷启动事务写入', fresh.length === 2)

// ── 跨连接持久性：事务提交后的数据对第二个连接可见（WAL）──
{
  const raw = new DatabaseSync(DBPATH)
  const row = raw.prepare(`SELECT payload FROM stock_market WHERE ticker=? AND kind=?`).get('SIM.AX', 'history')
  raw.close()
  const bars = JSON.parse(row?.payload ?? '{}').bars ?? []
  check('事务提交后第二个连接可见 [b1,b2,b3]', bars.length === 3)
}

if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
