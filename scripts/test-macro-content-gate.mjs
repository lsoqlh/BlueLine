#!/usr/bin/env node
// 宏观内容闸独立正反控制 + SQL 读路径同谓词回归。只用:memory:，不读本机业务库、不联网。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  MACRO_REDLINE_RE,
  isMacroRedlineText,
  isVisibleMacroEvent,
  isVisibleMacroForecast,
} from '../server/shared/mode.mjs'
import {
  buildForecastFromRows,
  eventForecastByStory,
  eventRowToForecastEvent,
  feedWindowPage,
  forecastRecordsByStory,
} from '../server/shared/db/access.mjs'

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log(`✔ ${name}`)
}

const red = [
  '金价涨1%',
  '布伦特原油期货收涨1.2%',
  '焦炭价格暂稳运行',
  '油价上涨',
  '现货黄金报2380美元/盎司',
  '铜价收于每吨8.5万元',
  '10年期美债收益率升至4.2%',
  '市场预期铜价或将大涨，文章探讨获利方式',
  '美元指数连续第三日上涨并逼近100关口，等待美国通胀数据',
  '月末抛售叠加油价压力，小麦各合约全线下滑',
  '美元指数升至近一年半最高，亚洲多国重启汇率保卫战',
  '美元指数高位整固，等待CPI指引',
  '美元守住涨幅，ING称美联储定价依然坚挺',
  // 以下来自存量差异审查：不能让分析语境或单位写法绕过明确行情。
  '碳酸锂期货大跌超7%',
  '铜价18日早盘报每磅6.72美元',
  '钯金(XPDUSD)10月22日下跌2.53%，市场讨论是否重新定价',
  '焦煤期货涨超2%，黑色系品种走势分化',
  '地缘风险扰动，WTI连续第八日上涨、布伦特承压回落',
  '央行持续购金，黄金股ETF华夏涨1.69%',
  '机构警告：5.3%并非10年期美债收益率极限，或升至6%',
  '中信建投：库存去化加速 碳酸锂基本面定价反弹',
  '同业转向抄底美债，千亿资管巨头清仓后仍坚持看空',
  '避险情绪压倒通胀担忧，美债收益率盘中跳水超10个基点',
  '全球市场“铜”时爆单，涨幅高达260%',
  '锗锭现货7日上涨5.41% 出口管制叠加供应偏紧推动价格再走强',
  '钢厂报价最高下跌110',
  '油价与地缘风险施压，美股全线下跌',
  '高盛：短期利率压力与长期储备需求拉锯，金价迟迟未能突破',
  // 以下来自隔离库真实读面：英文明确报价、个股代码与研投评级不得漏闸。
  'WTI nears $95, Brent at $101 on stalled US-Iran peace talks',
  'Oil Price Today (April 23): Crude oil prices cross $100 again as Iran war ceasefire talks show no progress. $120 in sight?',
  "Oil price LIVE: Crude 'to hit $130' as Strait of Hormuz closed and US seizes Iran ship - Daily Express",
  '华龙证券发布研报，首次覆盖稀土上市公司中国稀土（000831.SZ），给予“增持”评级。',
  '中国稀土（000831.SZ）发布《关于持股5%以上股东股份减持计划的预披露公告》。',
]
const white = [
  'U.N. 与 U.S. 代表讨论粮食安全合作',
  '中国主权信用评级维持稳定，展望不变',
  '美债收益率与油价同步走高支撑美元',
  '嘉能可利润下滑，铜价上涨难抵煤炭低迷',
  '地缘局势重塑大宗商品定价逻辑',
  '规模以上工业企业利润同比增长12%',
  '成品油定价机制改革方案发布',
  'CPI涨幅回落',
  'LPR定价机制',
  '工业企业利润',
  '国债收益率',
  '价格中枢',
  '油价上涨或推动通胀预期回升',
  '铜价走势受供给约束影响',
  '焦炭加工费同比上升',
  '人民币汇率中间价形成机制继续完善',
  '新能源产业链估值与利润分化',
  // 官方储备、库存、产量与进出口是宏观数量事实，不是商品价格。
  '波兰央行8月增持黄金至648吨，重申700吨储备目标',
  '墨西哥与秘鲁供应受限，白银库存降至1.36亿盎司',
  '印度大豆进口创历史新高，非洲供应商受益',
  '中国11月大豆进口创四年新高，全年进口量或将破纪录',
  '俄罗斯央行黄金储备回落至2019年水平',
  '法国小麦出口前景遭下调，玉米库存料创30年低点',
  '美国稀土公司获美国能源部最高1900万美元资助',
  'Locksley公布超稳定电池材料，推进美国锑布局',
  'Locksley从美国矿山实现99.5%纯度锑的突破',
  '央行：人民币汇率总体稳定，呈双向波动',
  '4月LPR维持不变，支持人民币汇率稳定',
  '央行重申维持宽松货币政策并保持人民币稳定',
  '巴西央行2025年增持黄金，黄金升至第二大储备资产',
]

check('独立正控：报价、数字型价格动作和明确报价状态必须拦截', () => {
  for (const text of red) assert.equal(isMacroRedlineText(text), true, `应拦截：${text}`)
})

check('独立负控：宏观指标、机制和分析语境不得按裸词误杀', () => {
  for (const text of white) assert.equal(isMacroRedlineText(text), false, `应保留：${text}`)
})

check('编译后的数字分支真实有效，不接受涨(?=d)死分支', () => {
  assert.equal(MACRO_REDLINE_RE.test('金价涨1%'), true)
  assert.doesNotMatch(MACRO_REDLINE_RE.source, /涨\(\?=d\)/)
})

check('事件与预测可见性谓词同时考虑旧标记和当前文本', () => {
  assert.equal(isVisibleMacroEvent({ macro_hidden: 0, title: '工业企业利润增长', summary: '' }), true)
  assert.equal(isVisibleMacroEvent({ macro_hidden: 1, title: '工业企业利润增长', summary: '' }), false)
  assert.equal(isVisibleMacroEvent({ macroHidden: 0, title: '金价涨1%', summary: '' }), false)
  assert.equal(isVisibleMacroForecast({ title: '观察工业利润修复', rationale: '等待统计局数据', resolutionSource: '统计局' }), true)
  assert.equal(isVisibleMacroForecast({ title: '观察工业利润修复', rationale: '', resolutionSource: '金价涨1%' }), false)
})

const db = new DatabaseSync(':memory:')
db.exec(`
  CREATE TABLE forecast_events (
    id TEXT PRIMARY KEY, story_id TEXT, kind TEXT, pred_type TEXT,
    superseded_at TEXT, verdict TEXT, date_sensitivity TEXT, date_precision TEXT,
    title TEXT, rationale TEXT, resolution_source TEXT, probability REAL
  );
  CREATE TABLE events (
    id TEXT PRIMARY KEY, date TEXT, title TEXT, summary TEXT, major INTEGER,
    enriched INTEGER, image_url TEXT, lat REAL, lon REAL, place TEXT,
    keywords TEXT, correction TEXT, macro_hidden INTEGER DEFAULT 0
  );
  CREATE TABLE stories (id TEXT PRIMARY KEY, title TEXT, urgency INTEGER);
  CREATE TABLE story_events (event_id TEXT, story_id TEXT);
  CREATE TABLE event_sources (event_id TEXT, source_id TEXT);
  CREATE TABLE event_subject_tags (event_id TEXT, tag TEXT);
  CREATE TABLE event_entities (event_id TEXT, entity_ref TEXT);
`)
const addForecast = db.prepare(`INSERT INTO forecast_events
  (id,story_id,kind,pred_type,superseded_at,verdict,date_sensitivity,date_precision,title,rationale,resolution_source,probability)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
addForecast.run('f-white', 'MACRO-CN', 'event', 'result', null, 'hit', 'date_sensitive', 'day', '工业利润改善', '统计局数据', '统计局', null)
addForecast.run('f-red', 'MACRO-CN', 'event', 'result', null, 'miss', 'date_sensitive', 'day', '金价涨1%', '报价', null, null)
addForecast.run('f-pending', 'MACRO-CN', 'event', 'result', null, null, 'date_sensitive', 'day', '等待工业利润数据', '', null, null)

check('账本 record 聚合排除同一红线集合且保留待验证白样本', () => {
  const rec = forecastRecordsByStory(db).get('MACRO-CN')
  assert.equal(rec.event.hit, 1)
  assert.equal(rec.event.miss, 0)
  assert.equal(rec.event.pending, 1)
  assert.equal(isVisibleMacroForecast({ title: '金价涨1%', rationale: '报价' }), false)
})

check('同一批预测的 record 与 events/graded 明细逐状态对账', () => {
  const rows = db.prepare(`SELECT * FROM forecast_events
    WHERE story_id='MACRO-CN' AND pred_type='result' AND superseded_at IS NULL ORDER BY rowid`).all()
  const rec = forecastRecordsByStory(db).get('MACRO-CN')
  const forecast = buildForecastFromRows(rows, '2026-10-26', 'MACRO-CN')
  assert(forecast)
  const details = [...forecast.events, ...(forecast.graded ?? [])]
  assert.deepEqual(details.map((row) => row.title).sort(), ['等待工业利润数据', '工业利润改善'].sort())
  assert.equal(details.some((row) => row.title === '金价涨1%'), false)
  const statuses = ['hit', 'partial', 'miss', 'unverifiable', 'pending']
  const detailCounts = Object.fromEntries(statuses.map((status) => [
    status,
    details.filter((row) => (row.verdict?.status ?? 'pending') === status).length,
  ]))
  const recordCounts = Object.fromEntries(statuses.map((status) => [status, rec.event[status]]))
  assert.deepEqual(recordCounts, detailCounts)
  assert.deepEqual(detailCounts, { hit: 1, partial: 0, miss: 0, unverifiable: 0, pending: 1 })
})

addForecast.run('f-old-graded', 'MACRO-OLD', 'event', 'result', '2026-10-20T00:00:00Z', 'partial', 'date_sensitive', 'day', '工业利润部分兑现', '统计局数据', '统计局', null)
check('宏观账本表投影保留被替换的已裁决行，与 record 同源', () => {
  const forecast = eventForecastByStory(db).get('MACRO-OLD')
  const rec = forecastRecordsByStory(db).get('MACRO-OLD')
  assert.equal(rec.event.partial, 1)
  assert.equal(forecast.events.length, 0)
  assert.equal(forecast.graded.length, 1)
  assert.equal(forecast.graded[0].verdict.status, 'partial')
})

const addEvent = db.prepare(`INSERT INTO events
  (id,date,title,summary,major,enriched,macro_hidden) VALUES (?,?,?,?,0,0,?)`)
addEvent.run('e-white', '2026-10-26T01:00:00Z', '工业企业利润同比增长', '统计局发布数据', 0)
addEvent.run('e-red', '2026-10-26T02:00:00Z', '金价涨1%', '报价', 0)
addEvent.run('e-old-hidden', '2026-10-26T03:00:00Z', '成品油定价机制改革', '机制改革', 1)
db.prepare(`INSERT INTO stories VALUES ('MACRO-CN','中国宏观',3)`).run()
const link = db.prepare(`INSERT INTO story_events VALUES (?, 'MACRO-CN')`)
for (const id of ['e-white', 'e-red', 'e-old-hidden']) link.run(id)

check('feed 的 total、items 与 keyset 候选集使用同一可见性谓词', () => {
  const page = feedWindowPage(db, { since: '2026-10-25T00:00:00Z', until: '2026-10-27T00:00:00Z', limit: 1 })
  assert.equal(page.total, 1)
  assert.deepEqual(page.items.map((x) => x.event.id), ['e-white'])
  assert.equal(page.nextCursor, null)
})

db.close()
console.log(`MACRO CONTENT GATE PASS (${passed}/${passed})`)
