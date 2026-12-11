#!/usr/bin/env node
// 港股资金与筹码离线单测（港股信息补强 ①）
// 零网络、零 LLM、零真实库：用**真实报告片段**（港交所每日市场报告原文缩写）
// 直测解析，另用内存 SQLite 测落库/读取/注入。
//
// 断言：
//   ① parseHkexDaily：报告日/成交额/涨跌家数/恒指/国企指数（名称跨行折行）/沽空金额与**两个比率口径**/
//      逐股沽空（代码补零成 0700.HK）；缺段 → null（不编 0）
//   ② hkexFileStamp：YYYY-MM-DD → YYMMDD；非法 → null
//   ③ recentWeekdays：跳过周末、升序、含今天
//   ④ buildHkFlowPrompt：一行锚的构成（成交额+5 日对照、沽空+近 5 日均、涨跌家数）；
//      缺字段整段省略；空输入 → 空串（prompt 零字节变化）
//   ⑤ 落库/读取：writeMarketFlow 幂等、readHkFlowRows 升序且裁到 days
import { DatabaseSync } from 'node:sqlite'
import {
  parseHkexDaily, hkexFileStamp, recentWeekdays, buildHkFlowPrompt, readHkFlowRows, parseSouthbound,
} from '../server/modules/collect/hkex-daily.mjs'
import { writeMarketFlow } from '../server/shared/db/access.mjs'

let fails = 0
const ok = (name, cond, detail = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else { fails++; console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ''}`) }
}

// 真实报告片段（保留原空白/折行形态；数字逐位取自 原文）
const SAMPLE = `
ON 22/09/2026
--------------------------------------------------------------------------------
MARKET HIGHLIGHTS
Today                          Day            Prev           Change         %change
S&amp;P/HKEX LARGECAP INDEX      34012.10       33712.63       +299.47        +0.888
Advanced : 4770     Declined : 6100     Unchanged : 4914
Today's Turnover: (HK$): 249,214,259,580   (Shares): 289,252,657,604  (Deals): 4,011,082
--------------------------------------------------------------------------------
                               Today          Morning        Afternoon      Prev           Change         %change
                               Closing        Closing        Closing
HANG SENG INDEX                25131.75       25087.75       25042.71       +45.04         +0.18
HANG SENG CHINA
ENTERPRISES INDEX              8365.07        8362.60        8339.63        +22.97         +0.275
--------------------------------------------------------------------------------
SHORT SELLING TURNOVER - DAILY REPORT
                     Total Short Selling Turnover            Total Turnover
CODE   NAME OF STOCK (SH)            ($)            (SH)            ($)
1      CKH HOLDINGS            1,063,500      71,488,325     3,721,924     250,188,384
700    TENCENT                  2,000,000   3,367,000,000    20,000,000  32,000,000,000
9988   ALIBABA GROUP            5,000,000   2,261,000,000    40,000,000  14,300,000,000
--------------------------------------------------------------------------------
PREVIOUS DAY'S ADJUSTED SHORT SELLING TURNOVER
`

console.log('[1] parseHkexDaily')
const d = parseHkexDaily(SAMPLE)
ok('报告日', d.day === '2026-09-22', String(d.day))
ok('成交额', d.turnover === 249214259580, String(d.turnover))
ok('涨/跌/平家数', d.adv === 4770 && d.dec === 6100 && d.unchanged === 4914, `${d.adv}/${d.dec}/${d.unchanged}`)
// 列序实测为「Morning / Afternoon / Prev」——Afternoon 才是官方收盘，取第 2 个数字
ok('恒指收盘（取 afternoon close）', d.hsi === 25087.75, String(d.hsi))
ok('国企指数（名称跨行折行也要命中）', d.hscei === 8362.6, String(d.hscei))
ok('沽空金额 = 逐股加总', d.shortTurnover === 71488325 + 3367000000 + 2261000000, String(d.shortTurnover))
ok('沽空比率（全市场口径 = 沽空/当日成交额）', Math.abs(d.shortRatio - d.shortTurnover / d.turnover) < 1e-12)
ok('沽空比率（可沽空池口径另存，不混用）', d.shortRatioCovered != null && d.shortRatioCovered !== d.shortRatio)
ok('逐股沽空：代码补零成 4 位 + .HK', d.shortByCode['0700.HK'] && d.shortByCode['0700.HK'].shortTurnover === 3367000000, JSON.stringify(Object.keys(d.shortByCode)))
ok('逐股沽空：1 → 0001.HK（非 1.HK）', Boolean(d.shortByCode['0001.HK']))
ok('逐股比率 = 该股沽空/该股成交', Math.abs(d.shortByCode['9988.HK'].ratio - 2261000000 / 14300000000) < 1e-12)
ok('行数只计成功解析的沽空行', d.rows === 3, String(d.rows))
const empty = parseHkexDaily('nothing here')
ok('无数据 → 全 null（不编 0）', empty.turnover === null && empty.shortRatio === null && empty.rows === 0 && empty.day === null)
ok('空输入 → 空对象不抛', parseHkexDaily('').rows === 0 && parseHkexDaily(null).rows === 0)

console.log('[2] hkexFileStamp')
ok('2026-09-22 → 260922', hkexFileStamp('2026-09-22') === '260922')
ok('非法 → null', hkexFileStamp('2026/09/22') === null && hkexFileStamp(null) === null)

console.log('[3] recentWeekdays')
const wd = recentWeekdays(5, new Date('2026-09-22T00:00:00Z')) // 周二
ok('跳过周末且升序、含当日', wd.join(',') === '2026-09-16,2026-09-17,2026-09-18,2026-09-21,2026-09-22', wd.join(','))
const wd2 = recentWeekdays(3, new Date('2026-09-20T00:00:00Z')) // 周日
ok('起点是周末时从上一交易日往前取', wd2.join(',') === '2026-09-16,2026-09-17,2026-09-18', wd2.join(','))

console.log('[4] buildHkFlowPrompt')
// 数值取自研报/港交所原文：成交额 10.85/1855.86/2665.13/92.14 亿；沽空比率同上
const rows = [
  { day: '2026-09-14', turnover: 1926.25e8, shortRatio: 0.2385, adv: 3000, dec: 5000 },
  { day: '2026-09-16', turnover: 1810.85e8, shortRatio: 0.1715, adv: 3000, dec: 5000 },
  { day: '2026-09-17', turnover: 1855.86e8, shortRatio: 0.2094, adv: 3200, dec: 4800 },
  { day: '2026-09-18', turnover: 2665.13e8, shortRatio: 0.1694, adv: 4200, dec: 3900 },
  { day: '2026-09-21', turnover: 2027.31e8, shortRatio: 0.1778, adv: 4500, dec: 3700 },
  { day: '2026-09-22', turnover: 2492.14259580e8, shortRatio: 0.1951, adv: 4770, dec: 6100 },
]
const p = buildHkFlowPrompt(rows)
ok('含日期与成交额（2492 亿）+ 与 5 日前对照（+29%）', p.includes('2026-09-22') && p.includes('2492 亿') && p.includes('较 5 日前 +29%'), p.slice(0, 90))
ok('含沽空占成交 19.5% 与近 5 日均 18.5%', p.includes('19.5%') && p.includes('均 18.5%'), p.slice(0, 170))
ok('含涨跌家数', p.includes('4770/6100'))
ok('含方向纪律（量能 + 沽空）', p.includes('量能') && p.includes('沽空') && p.includes('空头'))
ok('空输入 → 空串（prompt 零字节变化）', buildHkFlowPrompt([]) === '' && buildHkFlowPrompt(null) === '')
const partial = buildHkFlowPrompt([{ day: '2026-09-22', turnover: 2.49e11, shortRatio: null, adv: null, dec: null }])
ok('缺字段整段省略（不写 —、也不与自身比出 +0%）', partial.includes('2490 亿') && !partial.includes('较 5 日前') && !partial.includes('沽空占成交') && !partial.includes('涨/跌家数'), partial.slice(0, 80))

console.log('[5] 落库与读取（内存库）')
const db = new DatabaseSync(':memory:')
db.exec(`CREATE TABLE market_flows (day TEXT PRIMARY KEY, payload TEXT NOT NULL, fetched_at INTEGER NOT NULL)`)
for (const r of rows) writeMarketFlow(db, r.day, { ...r, shortByCode: { '0700.HK': { shortTurnover: 1, turnover: 2, ratio: 0.5 } } })
writeMarketFlow(db, '2026-09-22', { day: '2026-09-22', turnover: 999 }) // 幂等覆盖
ok('幂等：同日覆盖不新增', db.prepare(`SELECT COUNT(*) c FROM market_flows`).get().c === rows.length)
ok('最新值被覆盖', JSON.parse(db.prepare(`SELECT payload FROM market_flows WHERE day='2026-09-22'`).get().payload).turnover === 999)
const read = readHkFlowRows(db, 3)
ok('读取升序且裁到 days=3', read.length === 3 && read[0].day === '2026-09-18' && read[2].day === '2026-09-22', read.map((r) => r.day).join(','))
ok('读取不含逐股明细（市场级四项）', read[0].shortByCode === undefined && 'turnover' in read[0])

console.log('[6] 南向资金（东财 MUTUAL_TYPE=006；单位百万元 → 港元）')
// 实测样本（原文）：NET_DEAL_AMT 单位百万元
const sbRaw = { result: { data: [
  { TRADE_DATE: '2026-09-22 00:00:00', NET_DEAL_AMT: 12690.64, BUY_AMT: 61751.21, SELL_AMT: 49060.57, DEAL_AMT: 110811.78 },
  { TRADE_DATE: '2026-09-17 00:00:00', NET_DEAL_AMT: 3363.15, BUY_AMT: 40686.64, SELL_AMT: 37323.49, DEAL_AMT: 78010.13 },
  { TRADE_DATE: 'bad', NET_DEAL_AMT: 1 },
] } }
const sb = parseSouthbound(sbRaw)
ok('坏日期行被剔除、其余解析并升序', sb.length === 2 && sb[0].day === '2026-09-17' && sb[1].day === '2026-09-22', JSON.stringify(sb.map((r) => r.day)))
ok('单位换算：12690.64 百万元 → 126.91 亿港元', Math.abs(sb[1].netBuy - 12690.64e6) < 1e-6 && (sb[1].netBuy / 1e8).toFixed(2) === '126.91', String(sb[1].netBuy))
ok('成交额换算：110811.78 → 1108.12 亿', (sb[1].turnover / 1e8).toFixed(2) === '1108.12')
ok('空/坏输入 → 空数组', parseSouthbound(null).length === 0 && parseSouthbound({}).length === 0)
// 注入锚：南向净买入 + 连续同向天数 + 累计 + 成交占比
const sbRows = [
  ...rows,
  { day: '2026-09-23', turnover: 2492.14e8, shortRatio: 0.195, adv: 4770, dec: 6100, sbNetBuy: 12690.64e6, sbTurnover: 110811.78e6, sbShare: 0.445 },
  { day: '2026-09-24', turnover: 2492.14e8, shortRatio: 0.195, adv: 4770, dec: 6100, sbNetBuy: 5000e6, sbTurnover: 100000e6, sbShare: 0.40 },
]
const p2 = buildHkFlowPrompt(sbRows)
ok('锚含南向净买入与金额', p2.includes('南向资金净买入') && p2.includes('50 亿'), p2.slice(0, 200))
ok('锚含连续同向天数与累计（连续 2 日）', p2.includes('连续 2 日净买入'), p2.slice(0, 220))
ok('锚含南向成交占主板', p2.includes('南向成交占主板 40.0%'), p2.slice(0, 240))
ok('纪律句含南向（三者共振）', p2.includes('南向') && p2.includes('共振'))
const noSb = buildHkFlowPrompt(rows)
ok('无南向数据时不提南向（不写 —）', !noSb.includes('南向'), noSb.slice(0, 120))

console.log(fails ? `\nFAILED ${fails} 项` : '\nALL PASS（港股资金与筹码）')
process.exit(fails ? 1 : 0)
