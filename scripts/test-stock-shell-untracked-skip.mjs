// 回归断言：buildServerStockTopics 不为「人工确认
// 下线」的实体建新壳（metadata.untrackedAt，scripts/untrack-delisted.mjs 写入）。
//
// 为什么单独立壳也要管：persistStockEntity 的新壳分支已挡住「建壳即复活 tracked=1」
// （access.mjs），但壳本身会进 state.stories，被 cron 的 stock 选题
// （due 主循环 / longTail 的 kind==='stock' 过滤，且未刷过的壳排最前）捞走——
// 死票会继续烧检索/LLM 配额。
//
// 判据边界（正反两向都要过）：
//   ① 有 metadata.untrackedAt 标记 → 不建壳（不进 sweep 选题）；
//   ② 无标记（含「从未 tracked」）→ 照旧建壳（边界不被误伤）。
// 运行：node scripts/test-stock-shell-untracked-skip.mjs
import { existsSync, unlinkSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { buildServerStockTopics } from '../server/pipeline.mjs'
import { storyKindOf, isCoreMarketStock } from '../server/modules/process/stock-topics.mjs'

const DBPATH = '/tmp/bl-stock-shell-untracked-skip-test.sqlite'
if (existsSync(DBPATH)) unlinkSync(DBPATH)

let failures = 0
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`)
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// 最小表：本函数只查 entities 的标记集合（其余表不触）
const db = new DatabaseSync(DBPATH)
db.exec(`CREATE TABLE entities (ref TEXT PRIMARY KEY, type TEXT, ticker TEXT, metadata TEXT);`)
db.prepare(`INSERT INTO entities (ref, type, ticker, metadata) VALUES (?, 'company', ?, ?)`)
  .run('0011.HK', '0011.HK', JSON.stringify({ untrackedAt: '2026-09-07T08:57:00.000Z', untrackReason: '恒生银行 2026-01-27 退市' }))

// 状态：一个专题同时引用「已人工下线」与「正常」两只核心市场票（都是白名单票，免网络解析）
const state = () => ({
  stories: [{ id: 'topic-test', kind: 'topic', title: '测试专题', tickers: ['0011.HK', 'BHP.AX'], events: [] }],
  sources: [], meta: {},
})
const shellIds = (added) => added.map((s) => s.id)
const sweepableIds = (stories) => stories.filter((s) => storyKindOf(s) === 'stock' && isCoreMarketStock(s)).map((s) => s.id)

// ① 有标记：不建壳
const added1 = await buildServerStockTopics(state(), { db })
check('有 untrackedAt 标记：不建壳', !shellIds(added1).includes('stock-0011-hk'), JSON.stringify(shellIds(added1)))
check('无标记票照旧建壳（同批对照）', shellIds(added1).includes('stock-bhp-ax'), JSON.stringify(shellIds(added1)))
// 壳入 state 后按 cron 选题同款过滤（storyKindOf/isCoreMarketStock）：标记票不在队列
const stories1 = [...state().stories, ...added1]
check('标记票不进 sweep 选题（同款过滤）', !sweepableIds(stories1).includes('stock-0011-hk'), JSON.stringify(sweepableIds(stories1)))
check('无标记票进 sweep 选题（同款过滤）', sweepableIds(stories1).includes('stock-bhp-ax'), JSON.stringify(sweepableIds(stories1)))

// ② 无标记（空库，模拟「从未 tracked」）：照旧建壳 —— 语义边界不被误伤
const DBPATH2 = '/tmp/bl-stock-shell-untracked-skip-test-empty.sqlite'
if (existsSync(DBPATH2)) unlinkSync(DBPATH2)
const db2 = new DatabaseSync(DBPATH2)
db2.exec(`CREATE TABLE entities (ref TEXT PRIMARY KEY, type TEXT, ticker TEXT, metadata TEXT);`)
const added2 = await buildServerStockTopics(state(), { db: db2 })
check('无标记（从未 tracked）：照旧建壳', shellIds(added2).includes('stock-0011-hk'), JSON.stringify(shellIds(added2)))

// ③ 库不可用（表缺失）：保守不跳过任何票（行为退回旧口径，绝不误伤）
const db3 = new DatabaseSync(':memory:')
const added3 = await buildServerStockTopics(state(), { db: db3 })
check('查询失败（无 entities 表）：退回旧口径、全部照旧建壳', shellIds(added3).length === 2, JSON.stringify(shellIds(added3)))

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED')
process.exit(failures ? 1 : 0)
