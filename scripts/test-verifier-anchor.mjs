// scripts/test-verifier-anchor.mjs
// 裁决锚修正离线回归。
// 缺陷：verifiers.mjs anchorOf 取 row.tickers[0]——forecast_events.tickers 是「该条预测
// 牵涉标的」的聚合（含事件级并集），个股 story 的多标的行首元素常是关联票，导致
// verifyV2Market 用错标的行情裁决（实测 stock-2610-hk 用 3908.HK 判南山铝业断言）。
// 修正：个股 story（kind='stock' / id 前缀 stock-）→ 锚 = story.tickers[0]（= entities.ticker）；
// 专题 story 维持 row.tickers[0]（既有口径，不动）。
//
// 覆盖：anchorOf 判定边界 / classifyFamily 路由 / verifyV2Market 端到端（tmp 临时库构造
// 两只标的的反向行情，断言裁决只认实体 ticker）。零真实网络、零真实 LLM、零主库写入。

import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const tmpDir = mkdtempSync(join(tmpdir(), 'bl-verifier-anchor-'))
const tmpDb = join(tmpDir, 'test.sqlite')
// 兜底：任何模块加载期的默认库打开都落在临时目录（openDb 惰性，正常不会触发）
process.env.BLUE_LINE_DB_FILE = tmpDb

const { anchorOf, classifyFamily, verifyRow, verifyV2Market } = await import('../server/modules/predict/verifiers.mjs')

let passed = 0
let failed = 0
const t = (name, fn) => {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL - ${name}: ${err.message}`)
  }
}
const ta = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL - ${name}: ${err.message}`)
  }
}

// ── 样例（取自主库实况形态）────────────────────────────────────────────────
// stock-2610-hk 真实行：tickers=["3908.HK","601995.SS","600219.SS","2610.HK"]，
// 实体 ticker 2610.HK 排在末位——旧锚取 3908.HK（中国银河），断言却是南山铝业国际。
const stockStory2610 = { id: 'stock-2610-hk', kind: 'stock', tickers: ['2610.HK'] }
const row2610 = {
  id: 'r-2610', date: '2026-08-31', date_precision: 'week', date_sensitivity: 'date_sensitive',
  title: '未来一个月内南山铝业国际股价回升至28港元以上',
  tickers: JSON.stringify(['3908.HK', '601995.SS', '600219.SS', '2610.HK']),
}
// stock-1088-hk 真实行：tickers=["601088.SS","1088.HK","SPOT-JT"]，断言「突破47港元」
const stockStory1088 = { id: 'stock-1088-hk', kind: 'stock', tickers: ['1088.HK'] }
const row1088 = {
  id: 'r-1088', date: '2026-09-02', date_precision: 'day', date_sensitivity: 'date_sensitive',
  title: '中国神华股价在5个交易日内突破47港元',
  tickers: JSON.stringify(['601088.SS', '1088.HK', 'SPOT-JT']),
}

// ── anchorOf 判定边界 ──────────────────────────────────────────────────────
t('anchorOf：个股 story（多标的行）→ 实体 ticker（story.tickers[0]）', () => {
  assert.equal(anchorOf(row2610, stockStory2610), '2610.HK')
  assert.equal(anchorOf(row1088, stockStory1088), '1088.HK')
})

t('anchorOf：kind 缺失但 id 前缀 stock- 同判个股（storyKindOf 同口径）', () => {
  assert.equal(anchorOf(row1088, { id: 'stock-1088-hk', tickers: ['1088.HK'] }), '1088.HK')
})

t('anchorOf：专题 story → row.tickers[0]（既有口径，不因本次修正改变）', () => {
  const topic = { id: 'topic-banks', kind: 'topic', tickers: ['2610.HK'] }
  assert.equal(anchorOf(row2610, topic), '3908.HK')
  assert.equal(anchorOf(row1088, topic), '601088.SS')
})

t('anchorOf：显式 kind=topic 覆盖 stock- 前缀 id（storyKindOf 优先 kind）', () => {
  assert.equal(anchorOf(row1088, { id: 'stock-1088-hk', kind: 'topic', tickers: ['1088.HK'] }), '601088.SS')
})

t('anchorOf：个股 story 无 tickers → 回退 row.tickers[0]', () => {
  assert.equal(anchorOf(row2610, { id: 'stock-2610-hk', kind: 'stock', tickers: [] }), '3908.HK')
  assert.equal(anchorOf(row2610, { id: 'stock-2610-hk', kind: 'stock' }), '3908.HK')
})

t('anchorOf：两侧皆空 → null；商品专题 id 前缀回退', () => {
  assert.equal(anchorOf({ tickers: '[]' }, { id: 'topic-x', kind: 'topic', tickers: [] }), null)
  assert.equal(anchorOf({ tickers: '[]' }, { id: 'commodity-SPOT-OIL', kind: 'topic', tickers: [] }), 'SPOT-OIL')
  assert.equal(anchorOf(null, undefined), null)
})

t('anchorOf：无 story（旧调用形态）→ row.tickers[0] 兜底不回归', () => {
  assert.equal(anchorOf(row1088, undefined), '601088.SS')
})

// ── classifyFamily 路由 ────────────────────────────────────────────────────
t('classifyFamily：个股 story 价格断言 → V2 且 anchor=实体 ticker', () => {
  const r = classifyFamily(row2610, stockStory2610)
  assert.equal(r.family, 'V2')
  assert.equal(r.anchor, '2610.HK')
  assert.deepEqual(r.assert, { kind: 'level', dir: 'up', value: 28 })
  const r2 = classifyFamily(row1088, stockStory1088)
  assert.equal(r2.family, 'V2')
  assert.equal(r2.anchor, '1088.HK')
  assert.deepEqual(r2.assert, { kind: 'level', dir: 'up', value: 47 })
})

t('classifyFamily：专题 story 价格断言 → V2 且 anchor=行首标的（不动）', () => {
  const r = classifyFamily(row2610, { id: 'topic-banks', kind: 'topic', tickers: ['2610.HK'] })
  assert.equal(r.family, 'V2')
  assert.equal(r.anchor, '3908.HK')
})

t('classifyFamily：MACRO- story 仍走 V8（锚=story.id，不受本次影响）', () => {
  const r = classifyFamily({ title: '中国 CPI 同比回升至 1%以上', tickers: '[]' }, { id: 'MACRO-CN', kind: 'topic', tickers: [] })
  assert.equal(r.family, 'V8')
  assert.equal(r.anchor, 'MACRO-CN')
})

// ── verifyV2Market 端到端（tmp 临时库，两只标的反向行情）──────────────────
// 2610.HK：窗口内收盘 30 > 28 → hit；3908.HK：窗口内收盘 25 < 28 且方向向下 → miss。
// 断言「按实体 ticker 裁决」：同一条行，个股 story → hit，专题 story → miss。
const db = new DatabaseSync(tmpDb)
db.exec(`CREATE TABLE stock_market (ticker TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (ticker, kind));`)
const put = (ticker, bars) => db.prepare(`INSERT INTO stock_market (ticker, kind, payload, fetched_at) VALUES (?, 'history', ?, ?)`)
  .run(ticker, JSON.stringify({ bars }), Date.now())
put('2610.HK', [
  { date: '2026-08-28', close: 20 },
  { date: '2026-09-01', close: 30 }, // 窗口内，> 28 → hit
])
put('3908.HK', [
  { date: '2026-08-28', close: 30 },
  { date: '2026-09-01', close: 25 }, // 窗口内，< 28 且方向向下 → miss
])
put('1088.HK', [
  { date: '2026-09-01', close: 46.2 },
  { date: '2026-09-02', close: 45.54 }, // < 47 且向下 → miss
])
put('601088.SS', [
  { date: '2026-09-01', close: 48.3 },
  { date: '2026-09-02', close: 48.05 }, // > 47 → hit
])

await ta('verifyV2Market：个股 story 用实体 ticker 行情裁决（2610.HK hit，非 3908.HK miss）', async () => {
  const res = await verifyRow(row2610, { db, story: stockStory2610, today: '2026-09-09' })
  assert.equal(res.family, 'V2')
  assert.equal(res.anchor, '2610.HK')
  assert.equal(res.settled, true)
  assert.equal(res.status, 'hit')
  assert.match(res.note, /2610\.HK/)
  assert.doesNotMatch(res.note, /3908\.HK/)
})

await ta('verifyV2Market：专题 story 多标的有歧义，不用第一只股票的行情结案', async () => {
  const res = await verifyRow(row2610, { db, story: { id: 'topic-banks', kind: 'topic', tickers: ['2610.HK'] }, today: '2026-09-09' })
  assert.equal(res.anchor, '3908.HK')
  assert.equal(res.settled, false)
  assert.equal(res.coverage.market.status, 'no-coverage')
})

await ta('verifyV2Market：1088 行个股 story → 1088.HK 判 miss（601088.SS 48.05 不再误判 hit）', async () => {
  const res = await verifyRow(row1088, { db, story: stockStory1088, today: '2026-09-09' })
  assert.equal(res.anchor, '1088.HK')
  assert.equal(res.status, 'miss')
  assert.match(res.note, /1088\.HK/)
  assert.doesNotMatch(res.note, /601088\.SS/)
})

await ta('verifyV2Market：直接调用（ctx.anchor 显式）不受影响', () => {
  const res = verifyV2Market(row2610, { db, anchor: '2610.HK', assert: { kind: 'level', dir: 'up', value: 28 }, today: '2026-09-09' })
  assert.equal(res.status, 'hit')
})

// ── 清理 ───────────────────────────────────────────────────────────────────
db.close()
rmSync(tmpDir, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
