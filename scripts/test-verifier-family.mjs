// scripts/test-verifier-family.mjs
// RE_LEVEL 锚定修复离线回归。
//
// 缺陷（#117 实证，1171.HK 假 hit 根因）：verifiers.mjs 的价位断言正则
//   /(突破|…|超过|…)\s*(\d+(?:\.\d+)?)(?!\s*%|％)/
// 负向前瞻只挡「紧邻的 %」，正则引擎回溯时 \d+ 可以少吞一位——「净利润同比下降超过30%」
// 被匹配成「超过 3」（3 后是 0，前瞻放过）→ 分类成 V2 价位断言 level up 3 → 拿个股行情
// 判 close > 3 → 假 hit。同类还有「突破1亿元」「突破27万辆」「超过8月」等把内容量词
// 后的数字当价位；千分位「跌破150,000元/吨」被截断成 150。
//
// 修复（verifiers.mjs RE_LEVEL，只动这一条 + 断言值取数）：
//   ① 数字整体锚定 (\d+(?:,\d{3})*)(?![\d.,])；
//   ② 数字后随内容量词（%/亿/万/倍/股/吨/米/个/辆/台/套/项/家/人次/秒/月/周/年）不作价位断言。
// 口径原则：% 只在修饰「股价/价格/市值/涨跌幅」时是价格断言（涨/跌 X% 走 RE_PCT，
// 「累计涨超15%」仍是 V2）；修饰财务/销量/出口等名目时属内容型（V5/LLM）。
//
// 覆盖：正例（价位断言照常命中 V2/V3）+ 反例（内容型不再被价格家族吞掉）+ 千分位取值 +
// verifyRow 端到端（tmp 临时库；fetch 替换为抛错桩，零真实网络、零真实 LLM、零主库写入）。

import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const tmpDir = mkdtempSync(join(tmpdir(), 'bl-verifier-family-'))
const tmpDb = join(tmpDir, 'test.sqlite')
process.env.BLUE_LINE_DB_FILE = tmpDb
// 零出网保证：任何 fetch 一律抛错（verifyV5Content 的财报日历查源走 NETWORK 失败分支，
// 与真实环境的源失败语义一致——不 settled，交 LLM）。
let fetchCalls = 0
globalThis.fetch = () => { fetchCalls++; throw new Error('network disabled (#119 test)') }

const { classifyFamily, verifyRow } = await import('../server/modules/predict/verifiers.mjs')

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

// ── 样例（标题逐字取自本地库 forecast_events 实况行）──────────────────────────
const stockStory = (ticker) => ({ id: `stock-${String(ticker).toLowerCase().replace('.', '-')}`, kind: 'stock', tickers: [ticker] })
const commodityStory = (ref) => ({ id: `commodity-${ref}`, kind: 'topic', tickers: [ref] })
const row = (title, tickers = []) => ({
  date: '2026-09-01', date_precision: 'month', date_sensitivity: 'date_sensitive',
  title, tickers: JSON.stringify(tickers),
})

// ── 正例：价位断言必须照常命中（修复不得误伤）──────────────────────────────
const POSITIVE = [
  ['中国神华股价在5个交易日内突破47港元', 'stock', '1088.HK', { kind: 'level', dir: 'up', value: 47 }],
  ['立讯精密H股股价在9月10日前重新站上60港元', 'stock', '2475.HK', { kind: 'level', dir: 'up', value: 60 }],
  ['中国宏桥股价在未来一个月内突破25港元', 'stock', '1378.HK', { kind: 'level', dir: 'up', value: 25 }],
  ['未来一个月内南山铝业国际股价回升至28港元以上', 'stock', '2610.HK', { kind: 'level', dir: 'up', value: 28 }],
  ['Boss Energy 股价两周内跌破 1.40 澳元', 'stock', 'BOE.AX', { kind: 'level', dir: 'down', value: 1.4 }],
  ['必和必拓股价突破100澳元', 'stock', 'BHP.AX', { kind: 'level', dir: 'up', value: 100 }],
  ['中信尼雅股价突破5元', 'stock', '600084.SS', { kind: 'level', dir: 'up', value: 5 }],
  ['宇树科技股价盘中跌破550元腰斩关口', 'stock', '688836.SS', { kind: 'level', dir: 'down', value: 550 }],
  ['上证指数一周内收盘重新站上4000点', 'stock', 'IDX-SSE', { kind: 'level', dir: 'up', value: 4000 }],
  ['美元指数在9月11日收盘前站上100整数关口', 'stock', 'IDX-DXY', { kind: 'level', dir: 'up', value: 100 }],
  ['欧元兑美元重新站上1.1400关口', 'stock', 'IDX-DXY', { kind: 'level', dir: 'up', value: 1.14 }],
  ['闪迪股价自9月8日至9月18日累计上涨超过15%', 'stock', 'IDX-US', { kind: 'pct', dir: 'up', value: 15 }],
  ['布伦特原油期货收盘价突破90美元/桶', 'commodity', 'SPOT-OIL', { kind: 'level', dir: 'up', value: 90 }],
  // 千分位：数字本体含逗号，取值必须剥逗号（旧实现截断成 150 / 14 / 1）
  ['碳酸锂期货主力合约跌破150,000元/吨', 'commodity', 'SPOT-LI', { kind: 'level', dir: 'down', value: 150000 }],
  ['焦煤连续合约在9月14日当周突破1,700元/吨', 'commodity', 'SPOT-JM', { kind: 'level', dir: 'up', value: 1700 }],
  ['LME铜价预计9月第一周突破14,000美元/吨', 'commodity', 'SPOT-CU', { kind: 'level', dir: 'up', value: 14000 }],
]
for (const [title, kind, ticker, want] of POSITIVE) {
  t(`正例 → price：${title}`, () => {
    const story = kind === 'stock' ? stockStory(ticker) : commodityStory(ticker)
    const r = classifyFamily(row(title, [ticker]), story)
    assert.equal(r.family, ticker.startsWith('SPOT-') ? 'V3' : 'V2', `family 应为 ${ticker.startsWith('SPOT-') ? 'V3' : 'V2'}`)
    assert.deepEqual(r.assert, want)
  })
}

// ── 反例：内容型数字断言不再被价格家族吞掉 ─────────────────────────────────
// family V5=业绩内容 / V4=公司动作 / V6=无源（三者都 assert=null → 不按价位裁决）。
const NEGATIVE = [
  ['兖矿能源2026年中期净利润同比下降超过30%', 'stock', '1171.HK', 'V5'], // #117 假 hit 实证行
  ['龙蟠科技2026年第三季度归母净利润同比增幅超过300%', 'stock', '2465.HK', 'V5'],
  ['寒武纪2026年第三季度归母净利润同比增幅超过250%', 'stock', '688256.SS', 'V5'],
  ['中芯国际2026年第三季度净利润同比增幅超过150%', 'stock', '0981.HK', 'V5'],
  ['比亚迪9月汽车销量同比增长超过20%', 'stock', '1211.HK', 'V5'],
  ['比亚迪9月海外出口销量超过8月', 'stock', '002594.SZ', 'V5'],
  ['吉利9月销量突破27万辆，出口连续第四个月超10万辆', 'stock', '0175.HK', 'V5'],
  // 「出口量/降幅」不在 RE_CONTENT_DIGIT 词表 → 落 V6（无源交 LLM）；要点是 assert=null，
  // 不再被 RE_LEVEL 截成「超过7」当价位断言（该行是 superseded 存量，同源同修）。
  ['8月中国对日稀土出口量同比降幅超过75%', 'commodity', 'SPOT-REE', 'V6'],
  ['阳光电源累计回购金额在9月内突破1亿元', 'stock', '300274.SZ', 'V4'],
  ['长江证券9月累计回购金额超过3000万元', 'stock', '000783.SZ', 'V4'],
  ['招商证券向招证国际增资不超过76亿港元事项获得监管批准', 'stock', '6099.HK', 'V6'],
  ['净利增幅超300%', 'stock', '000858.SZ', 'V5'],
  ['净利比重大于30%', 'stock', '000858.SZ', 'V5'],
  ['营收增幅≥20%', 'stock', '000858.SZ', 'V5'],
  ['净利润同比增逾两倍（300%）', 'stock', '000858.SZ', 'V5'],
  ['营收突破100亿元', 'stock', '000858.SZ', 'V5'],
  ['突破50%', 'stock', '000858.SZ', 'V6'], // 裸百分比不是价位断言（不硬来，交 LLM）
]
for (const [title, kind, ticker, wantFamily] of NEGATIVE) {
  t(`反例 → ${wantFamily}（非价位断言）：${title}`, () => {
    const story = kind === 'stock' ? stockStory(ticker) : commodityStory(ticker)
    const r = classifyFamily(row(title, [ticker]), story)
    assert.equal(r.family, wantFamily)
    assert.equal(r.assert, null, '内容型行不得携带价位断言')
  })
}

t('MACRO- 故事仍走 V8（不受 RE_LEVEL 影响）', () => {
  const r = classifyFamily(row('8月CPI公布后市场对9月加息25个基点的概率升至70%以上'), { id: 'MACRO-FED', kind: 'topic', tickers: [] })
  assert.equal(r.family, 'V8')
  assert.equal(r.assert, null)
})

// ── 实况全量回归表：本地库 live（未 supersede）event 行里 before=V2、after≠V2 的 25 行 ──
// 逐字取自 forecast_events（只读盘点）；期望 = 修复后家族（均 assert=null
// 即不再按价位裁决）。标题为空的期望行不设——25 行全列，防未来正则再被改回去。
const LIVE_CHANGED = [
  // V2 → V5（20 行：财务/销量内容断言）
  ['中船特气发布2026年前三季度业绩预增公告，净利润同比增幅超过100%', '688146.SS', 'V5'],
  ['兖矿能源2026年中期净利润同比下降超过30%', '1171.HK', 'V5'],
  ['洛阳钼业2026年第三季度归母净利润同比增速超过60%', '3993.HK', 'V5'],
  ['法本信息2026年三季报归母净利润同比降幅预计超过20%', '300925.SZ', 'V5'],
  ['天山铝业2026年第三季度归母净利润同比增速超过100%', '002532.SZ', 'V5'],
  ['恒瑞医药2026年三季报创新药收入占比超过65%', '600276.SS', 'V5'],
  ['生益电子前三季度净利润同比增速将超过90%', '688183.SS', 'V5'],
  ['长电科技2026年三季报净利润同比增速将超过50%', '600584.SS', 'V5'],
  ['寒武纪2026年第三季度归母净利润同比增幅超过250%', '688256.SS', 'V5'],
  ['龙蟠科技2026年第三季度归母净利润同比增幅超过300%', '2465.HK', 'V5'],
  ['中信尼雅2026年前三季度净利润同比增长超过100%', '600084.SS', 'V5'],
  ['中微公司披露三季度业绩预告，净利润同比增幅超过200%', '688012.SS', 'V5'],
  ['深南电路2026年三季报归母净利润同比增幅超过60%', '002916.SZ', 'V5'],
  ['中芯国际2026年第三季度净利润同比增长超过100%，超过一致预期', '688981.SS', 'V5'],
  ['长城证券2026年三季报财富管理业务收入同比增速超过20%', '002939.SZ', 'V5'],
  ['吉利9月销量突破27万辆，出口连续第四个月超10万辆', '0175.HK', 'V5'],
  ['中芯国际2026年第三季度净利润同比增幅超过150%', '0981.HK', 'V5'],
  ['五粮液2026年三季报归母净利润同比增速超过80%', '000858.SZ', 'V5'],
  ['比亚迪9月海外出口销量超过8月', '002594.SZ', 'V5'],
  ['比亚迪9月汽车销量同比增长超过20%', '1211.HK', 'V5'],
  // V2 → V4（4 行：回购金额「X亿元/万元」→ 公司动作）
  ['阳光电源累计回购金额在9月内突破1亿元', '300274.SZ', 'V4'],
  ['兆易创新披露9月回购进展，累计回购金额超过8亿元', '603986.SS', 'V4'],
  ['长江证券9月累计回购金额超过3000万元', '000783.SZ', 'V4'],
  ['美的集团9月底前累计回购A股金额超过85亿元', '000333.SZ', 'V4'],
  // V2 → V6（1 行：增资规模，无结构化源）
  ['招商证券向招证国际增资不超过76亿港元事项获得监管批准', '6099.HK', 'V6'],
]
t(`实况全量回归：25 行 before=V2 → after=非价位家族（逐行断言）`, () => {
  const bad = []
  for (const [title, ticker, wantFamily] of LIVE_CHANGED) {
    const r = classifyFamily(row(title, [ticker]), stockStory(ticker))
    if (r.family !== wantFamily || r.assert !== null) bad.push(`${ticker} ${title} → ${r.family}/${JSON.stringify(r.assert)}（期望 ${wantFamily}/null）`)
  }
  assert.deepEqual(bad, [], `\n${bad.join('\n')}`)
})

// ── 端到端（tmp 临时库；行情 bar 直接构造）─────────────────────────────────
const db = new DatabaseSync(tmpDb)
db.exec(`
  CREATE TABLE stock_market (ticker TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (ticker, kind));
  CREATE TABLE commodity_market (symbol TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (symbol, kind));
`)
const putStock = (ticker, bars) => db.prepare(`INSERT INTO stock_market (ticker, kind, payload, fetched_at) VALUES (?, 'history', ?, ?)`)
  .run(ticker, JSON.stringify({ bars }), Date.now())
const putCommodity = (symbol, bars) => db.prepare(`INSERT INTO commodity_market (symbol, kind, payload, fetched_at) VALUES (?, 'spot-daily', ?, ?)`)
  .run(symbol, JSON.stringify({ bars }), Date.now())

// 1171：行情收盘 6.18（旧实现「超过3」→ close 6.18 > 3 → 假 hit 的同一形态）
putStock('1171.HK', [
  { date: '2026-08-28', close: 6.0 },
  { date: '2026-09-02', close: 6.18 },
])
putStock('1378.HK', [
  { date: '2026-08-28', close: 24.0 },
  { date: '2026-09-02', close: 26.0 },
])
putCommodity('SPOT-LI', [
  { date: '2026-08-28', price: 151000 },
  { date: '2026-09-02', price: 149000 },
])

const row1171 = {
  id: 'r-1171', date: '2026-06-30', date_precision: 'month', date_sensitivity: 'date_sensitive',
  title: '兖矿能源2026年中期净利润同比下降超过30%',
  tickers: JSON.stringify(['YAL.AX', '1171.HK']),
  created_at: '2026-07-01',
}
await ta('端到端：1171 行 → V5 不 settled（旧实现用「超过3」判 price hit）', async () => {
  const res = await verifyRow(row1171, { db, story: stockStory('1171.HK'), today: '2026-09-09' })
  assert.equal(res.family, 'V5')
  assert.equal(res.settled, false)
  assert.equal(res.assert, null)
  assert.notEqual(res.status, 'hit')
})

await ta('端到端：价位断言行照常裁决（1378.HK 突破25港元 → hit）', async () => {
  const r = {
    id: 'r-1378', date: '2026-09-01', date_precision: 'month', date_sensitivity: 'date_sensitive',
    title: '中国宏桥股价在未来一个月内突破25港元', tickers: JSON.stringify(['1378.HK']),
    created_at: '2026-09-01',
  }
  const res = await verifyRow(r, { db, story: stockStory('1378.HK'), today: '2026-09-09' })
  assert.equal(res.family, 'V2')
  assert.equal(res.settled, true)
  assert.equal(res.status, 'hit')
  assert.match(res.note, /26/)
})

await ta('端到端：千分位价位断言按全数字裁决（SPOT-LI 跌破150,000 → hit）', async () => {
  const r = {
    id: 'r-li', date: '2026-09-01', date_precision: 'month', date_sensitivity: 'date_sensitive',
    title: '碳酸锂期货主力合约跌破150,000元/吨', tickers: JSON.stringify(['SPOT-LI']),
    created_at: '2026-09-01',
  }
  const res = await verifyRow(r, { db, story: commodityStory('SPOT-LI'), today: '2026-09-09' })
  assert.equal(res.family, 'V3')
  assert.deepEqual(res.assert, { kind: 'level', dir: 'down', value: 150000 })
  assert.equal(res.settled, true)
  assert.equal(res.status, 'hit')
})

// ── （GPT review 修）：业绩内容方向断言不得落 V1 日历族 ──────
// 根因：BHP 实证行「…基本盈利同比负增长」无数字 → 旧口径落 V1，被 reportDate 偏差 2 天
// 单独判 partial（官方实际同比 +30%，方向相反）。新口径：内容方向断言 → V5（不 settled，
// 附财报日历证据行交 LLM 判方向）；纯日期预测（将于 X 日发布财报 / 财报日 / 业绩说明会）仍 V1。
const P0B_V5 = [
  ['必和必拓发布2026财年全年业绩，基本盈利同比负增长', 'BHP.AX'], // 实证行 b129e9bf（partial 待翻案）
  ['晶合集成发布2026年前三季度业绩预增公告', '688249.SS'],
  ['中核科技2026年三季报归母净利润同比下滑', '000777.SZ'],
  ['弘元绿能2026年三季报归母净利润亏损扩大', '603185.SS'],
  ['中国国航2026年第三季度归母净利润实现盈利', '0753.HK'],
]
for (const [title, ticker] of P0B_V5) {
  t(`P0-B 内容方向断言 → V5（非 V1 日历族）：${title}`, () => {
    const r = classifyFamily(row(title, [ticker]), stockStory(ticker))
    assert.equal(r.family, 'V5')
    assert.equal(r.assert, null, '内容型行不得携带价位断言')
  })
}
const P0B_V1 = [
  ['必和必拓将于8月19日发布2026财年业绩', 'BHP.AX'],
  ['必和必拓财报日（预计 08-28）', 'BHP.AX'],
  ['招商银行2026年中期业绩说明会将于8月28日召开', '600036.SS'],
]
for (const [title, ticker] of P0B_V1) {
  t(`P0-B 纯日期预测仍走 V1（不得误伤）：${title}`, () => {
    assert.equal(classifyFamily(row(title, [ticker]), stockStory(ticker)).family, 'V1')
  })
}
await ta('P0-B 端到端：BHP 内容行 → V5 不 settled（日期不得顶替方向裁决）', async () => {
  const res = await verifyRow(
    { ...row('必和必拓发布2026财年全年业绩，基本盈利同比负增长', ['BHP.AX']), created_at: '2026-08-12' },
    { db, story: stockStory('BHP.AX'), today: '2026-09-09' },
  )
  assert.equal(res.family, 'V5')
  assert.equal(res.settled, false, '内容方向断言不得由代码按日期 settled')
})

// ── 清理 ───────────────────────────────────────────────────────────────────
db.close()
rmSync(tmpDir, { recursive: true, force: true })

// fetchCalls：V5 端到端查财报日历落到抛错桩（NETWORK 失败分支）——桩外零出网。
console.log(`\n${passed} passed, ${failed} failed（fetch 全部落在抛错桩内：${fetchCalls} 次，零真实网络）`)
if (failed) process.exitCode = 1
