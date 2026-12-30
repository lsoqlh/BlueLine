// BlueLine — Tier 0 预测裁决验证器（三态裁决 + 权威事实源）
//   四值 verdict（hit/partial/miss/unverifiable）+ 源覆盖三元 + Tier0 程序化验证；
// 日期宽限：day 精度 ±2 天 grace → partial；date_insensitive 观察期内发生即命中
//   （近似删除时间窗口，不因日期差惩罚）；
// 价格断言：方向对但幅度未达阈值 → partial；方向反 → miss。
//
// 契约：verifyRow(row, ctx) →
//   { settled: true,  status: 'hit'|'partial'|'miss', note, sources: [...] }
//       确定性裁决（调用方 graded_by='code' 直接落表，跳过 LLM）；
//   { settled: false, evidenceLines: [...], coverage: {...}, skip?: string }
//       交 Tier 1 LLM；skip 非空的本轮不交（数据未到位，留 pending 下轮重试，
//
// 源结论三元：
//   covered          —— 源取数成功、该标的在源里有历史任何记录（有负证据能力）
//   absent-in-window —— covered 且窗口内无目标记录（强负证据 → 可 miss）
//   no-coverage      —— 源取数成功但该标的零记录 / 源不可用 / 无锚 —— 无负证据能力。
// 代码规则：no-coverage 或源失败 → 本模块绝不据其判 miss
// （「没有证据 ≠ 未发生」）——该行只能由 Tier 1 LLM 按判 unverifiable
//   或据自家语料给弱证据裁决。
//
// 边界（design）
//   V1 财报/业绩发布日 → EODHD calendar（确定性 hit/partial/miss）
// V2 个股价格断言 → stock_market history（确定性，规则）
// V3 商品价格断言 → commodity_market spot-daily（确定性，现货口径代理标注）
// V4 公司动作 → 公告源上游查询 （只出coverage标记，负证据能力口径已按预留）
// V5 业绩内容断言 → 不可权威核验（公告标题数字匹配）；附 calendar actual 证据行喂 LLM
//   V6 行业/地缘/宏观 → 无结构化权威源（只能 unverifiable 路线；语料弱证据由 LLM 判）
// V7 分红/拆股 → EODHD /div/ /splits/ 仅正证据能力，接入（只出coverage标记）
// V8 宏观数据断言 → datapro macro（CPI/财新PMI/LPR/社融/M2，24h 缓存，
// Phase B 实测接入；PPI 源 2022 停更、RRR/美联储决议方向无
//                       结构化源 → 不 settled 附数据证据行交 LLM）
//
// 本模块只读旁路（stock_market/commodity_market/eodhd/datapro.mjs），绝不写表——
// 落表由 gradeStoryPredictions 单一收口。

import { readMarket, readCommodityMarket } from '../../shared/db/access.mjs'
import { storyKindOf } from '../process/stock-topics.mjs'
import { forecastWindowEnd } from '../process/util.mjs'
import { fetchEarningsCalendar } from '../collect/eodhd.mjs'
import { searchDataproMacro } from '../collect/datapro.mjs'
import { LIMITS } from '../../shared/limits.mjs'

export const DAY_GRACE_DAYS = Math.max(0, Number(LIMITS.verifiers?.dayGraceDays ?? 2)) // day 精度日期宽限（天）

const DAY_MS = 86_400_000
const addDays = (d, n) => {
  const t = +new Date(`${String(d).slice(0, 10)}T00:00:00Z`)
  if (!Number.isFinite(t)) return null
  return new Date(t + n * DAY_MS).toISOString().slice(0, 10)
}
const isDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.slice(0, 10))

// ── 家族分类与断言提取（纯函数不靠 LLM）────────────────────────────
// 断言正则：pct 断言（涨/跌 X%）与价位断言（突破/跌破 X）；「跌破 2%」等无方向
// 数字+% 或裸数字不算断言（提取失败 → 不 settled，交 LLM，不硬来）。
//
// 修复（RE_LEVEL 回溯截断，1171.HK 假 hit 根因）：旧式 `(\d+)(?!\s*%|％)` 的负向
// 前瞻只挡「紧邻的 %」，正则引擎回溯时可以让 \d+ 少吞一位——「净利润同比下降超过30%」
// 被匹配成「超过 3」（3 后面是 0，前瞻放过），再拿个股行情判 level up 3 → 假 hit。
// 现口径两条硬约束：
//   ① 数字整体锚定：`(\d+(?:,\d{3})*)(?![\d.,])`——千分位（150,000 元/吨）也算数字本体，
//      后随数字/小数点/千分位逗号一律不算断言（宁可漏，不可截断）。
//   ② 内容量词排除：数字后随 %/亿/万/倍/股/吨/米/个/辆/台/套/项/家/人次/秒/月/周/年
//      时整条不作价格断言（交 V5 内容型或 V6）。
// 口径原则：% 只在修饰「股价/价格/市值/涨跌幅」时是价格断言（涨/跌 X% 走 RE_PCT 不受
// 影响，如「累计涨超15%」仍是 V2），修饰财务/销量/出口等名目时属内容型；同理
// 「净利增幅超300%」「营收突破100亿元」「销量突破27万辆」都是内容型，不是价位。
const RE_PCT = /(跌幅|下跌|大跌|上涨|涨幅|大涨|跌|涨)\s*(?:超|超过|逾)?\s*(\d+(?:\.\d+)?)\s*(?:%|％)/
const RE_LEVEL = /(突破|站上|升至|涨至|达到|超过|收于|跌破|跌至|失守)\s*(\d+(?:,\d{3})*(?:\.\d+)?)(?![\d.,])(?!\s*(?:%|％|亿|万|倍|股|吨|米|个|辆|台|套|项|家|人次|秒|月|周|年))/
const RE_CONTENT_DIGIT = /(?:同比|环比)\s*(?:增长|上升|下降|下滑|大涨|大跌|收窄|扩大|超|逾)?\s*\d|(?:净利润|归母净利|净利|营收|盈利|亏损|收入|产量|销量|交付量|指引|毛利|EBITDA).{0,12}\d/
// 业绩内容方向断言（无数字）：财务/经营指标名 + 方向词（窗口 ≤12 字）。
// 与 RE_CONTENT_DIGIT 的分工：带数字的内容断言（「净利增超30%」）已被上一条收走；本条收
// 「无数字但有方向」的内容断言——「基本盈利同比负增长」「净利润转为亏损」。纯日期预测
// （「将于8月19日发布财报」「财报日（预计 08-28）」「业绩说明会」）不含方向词，仍走 V1 日历族。
const RE_CONTENT_DIR = /(盈利|净利|净利润|归母净利|营收|营业收入|利润|毛利|EBITDA|业绩|产量|销量|交付量|出货量|市占率|订单|现金流)[^，。；]{0,12}?(增长|上升|下滑|下降|亏损|扭亏|转正|转负|负增长|正增长|增幅|降幅|超预期|不及预期|创新高|创新低|收窄|扩大|预增|预减|预亏|预盈|增|降|盈|亏)/
const RE_EARNINGS_DATE = /财报|业绩|年报|中报|半年报|季报|业绩预告|业绩快报/
const RE_DIV_SPLIT = /拆股|股息|派息/
const RE_COMPANY_ACTION = /扩产|停产|并购|收购|回购|人事|签约|指引|获批|裁员/
const RE_COMMODITY_TOPIC = /布伦特|brent|原油|油价|铜价|金价|锂价|天然气|铁矿石|焦煤|焦炭|稀土|锑|钨|工业硅|螺纹钢|WTI/i

const PCT_DIR = { 跌幅: 'down', 下跌: 'down', 大跌: 'down', 跌: 'down', 上涨: 'up', 涨幅: 'up', 大涨: 'up', 涨: 'up' }
const LEVEL_DIR = { 突破: 'up', 站上: 'up', 升至: 'up', 涨至: 'up', 达到: 'up', 超过: 'up', 收于: 'up', 跌破: 'down', 跌至: 'down', 失守: 'down' }

const parseTickers = (v) => {
  try {
    const a = JSON.parse(v ?? '[]')
    return Array.isArray(a) ? a.map((x) => String(x)) : []
  } catch { return [] }
}

/**
 * 行级标的锚（修正：个股story恒以实体ticker为锚）。
 *
 * 判定边界（storyKindOf 同口径，stock-topics.mjs:83）：
 *   - 个股 story（kind='stock' 或 id 前缀 `stock-`）→ 锚 = story.tickers[0]。
 *     个股实体视图由 assembleState 恒写单元素 [entities.ticker]（db/access.mjs:1793），
 *     即该页实体 ticker，恒正确。
 *     ⚠ 绝不能取 row.tickers[0]：forecast_events.tickers 是「该条预测牵涉标的」的聚合
 *     （含事件级 tickers 并集，见 pipeline.mjs:417 专题身份不吸收事件 tickers 的同款教训），
 *     首元素常是关联票——stock-2610-hk 行的 ["3908.HK","601995.SS","600219.SS","2610.HK"]
 *     会用 3908.HK 行情去裁决「南山铝业国际股价回升至28港元以上」，锚错则裁决全错。
 *   - 专题 story（topic）→ 锚 = row.tickers[0]（既有口径：多标的专题行按行首元素），不动。
 * - 回退链：首选缺失 → 另一侧兜底 → 商品专题 id 前缀。
 */
export function anchorOf(row, story) {
  const rowT = parseTickers(row?.tickers)[0]
  const storyT = Array.isArray(story?.tickers) ? story.tickers[0] : null
  const t = storyKindOf(story) === 'stock' ? (storyT ?? rowT) : (rowT ?? storyT)
  if (t) return String(t).toUpperCase()
  const sid = String(story?.id ?? '')
  const m = sid.match(/^commodity-(SPOT-[A-Z]+)$/)
  return m ? m[1] : null
}

/**
 * 预测族分类（判别特征优先序：内容量化断言 → 价格断言 → 财报日 → 分红拆股 → 公司动作 → 其余）。
 * 返回 { family: 'V1'..'V7', anchor, assert: { kind:'pct'|'level', dir, value } | null }。
 */
export function classifyFamily(row, story) {
  const title = String(row?.title ?? '')
  // 宏观故事（MACRO-CN/MACRO-FED）的预测一律 V8 路由（内部按主题分源，未识别主题
  // 走「不 settled + 证据行」交 LLM）——先于价格/内容断言判定（宏观标题无 ticker 锚）。
  if (typeof story?.id === 'string' && story.id.startsWith('MACRO-')) {
    return { family: 'V8', anchor: story.id, assert: null }
  }
  const anchor = anchorOf(row, story)
  // 先识别度量对象。金额、产销量或复合断言不能靠股价裁决。
  const operating = /营收|收入|净利|利润|毛利|产量|销量|交付量|出货量|盈利|现金流|市占率|订单|\b(?:revenue|sales|production|output|income|profit|earnings|deliveries|shipments|ebitda|eps)\b/i
  if (operating.test(title) && /\d/.test(title) || RE_CONTENT_DIR.test(title)) return { family: 'V5', anchor, assert: null }
  const hasPriceSubject = /股价|股票价格|收盘价|指数|汇价|汇率|兑美元|期货|合约|油价|铜价|金价|锂价|\b(?:share price|stock price|shares|stock index)\b/i.test(title)
  const pct = RE_PCT.exec(title) ?? /\b(rise[sn]?|rose|gain(?:s|ed)?|up|fall[s]?|fell|drop(?:s|ped)?|down)\s+(?:by\s+)?(\d+(?:\.\d+)?)%/i.exec(title)
  const lvl = RE_LEVEL.exec(title)
  const priceAssert = pct
    ? { kind: 'pct', dir: PCT_DIR[pct[1]] ?? (/^(fall|fell|drop|down)/i.test(pct[1]) ? 'down' : 'up'), value: Number(pct[2]) }
    : lvl
      // 千分位剥离（RE_LEVEL 允许 150,000 式数字，断言值取纯数字）
      ? { kind: 'level', dir: LEVEL_DIR[lvl[1]] ?? 'up', value: Number(String(lvl[2]).replace(/,/g, '')) }
      : null
  if (hasPriceSubject && priceAssert && Number.isFinite(priceAssert.value) && priceAssert.value > 0) {
    if (anchor?.startsWith('SPOT-')) return { family: 'V3', anchor, assert: priceAssert }
    if (anchor) return { family: 'V2', anchor, assert: priceAssert }
    // 无锚价格断言：商品主题 → V3（无 ref 查不了源，交 LLM）；其余归 V6（无源）。
    return { family: RE_COMMODITY_TOPIC.test(title) ? 'V3' : 'V6', anchor: null, assert: priceAssert }
  }
  if (RE_CONTENT_DIGIT.test(title)) return { family: 'V5', anchor, assert: null }
  // （GPT修）：无数字的业绩**内容方向**断言同样归 V5，不得落
  // V1 日历族。V1 只验「财报发布日」这一件事（reportDate 是否在窗口内），对内容零信息；
  // BHP 实证行「必和必拓发布2026财年全年业绩，基本盈利同比负增长」因无数字落 V1，被
  // reportDate 偏差 2 天单独判 partial——而官方实际基本盈利同比 +30%，方向相反。
  // 口径规则：内容方向断言必须判方向；日期接近不得顶替方向裁决。V5 不 settled，
  // 附财报日历证据行交 LLM（能读内容），从根上消除「日期 → partial」这条旁路。
  if (RE_CONTENT_DIR.test(title)) return { family: 'V5', anchor, assert: null }
  if (RE_EARNINGS_DATE.test(title)) return { family: 'V1', anchor, assert: null }
  if (RE_DIV_SPLIT.test(title)) return { family: 'V7', anchor, assert: null }
  if (RE_COMPANY_ACTION.test(title) && anchor) return { family: 'V4', anchor, assert: null }
  return { family: 'V6', anchor, assert: null }
}

// ── EODHD 财报日历缓存（进程内 TTL；同一 ticker 多行/多 story 裁决共享，不重复计费）──
const calendarCache = new Map() // ticker → { at, res }
const CALENDAR_CACHE_TTL = Math.max(60_000, Number(LIMITS.verifiers?.calendarCacheMs ?? 12 * 3600_000))

async function calendarFor(anchor) {
  const cached = calendarCache.get(anchor)
  if (cached && Date.now() - cached.at < CALENDAR_CACHE_TTL) return cached.res
  const res = await fetchEarningsCalendar(anchor)
  calendarCache.set(anchor, { at: Date.now(), res })
  return res
}

// ── V1 财报/业绩发布日：EODHD calendar────────────────────────────
// 正证据：reportDate 在窗口内 → hit；day 精度窗口外 ±2 天 → partial（note记实际日期）；
// 负证据：该 ticker 有任意 reportDate 记录（covered）而窗口 ±grace 内无 → miss（强负证据）。
// 零记录（no-coverage）/源失败 → 不 settled，交 LLM（只能 unverifiable 路线）。
// date_insensitive：观察期（created_at → 今天）内任何 reportDate → hit，不因日期差惩罚。
export async function verifyV1Calendar(row, ctx) {
  const anchor = ctx.anchor
  if (!anchor) return { settled: false, evidenceLines: [], coverage: { calendar: { status: 'no-anchor', note: '无 ticker 锚，未查询' } } }
  if (anchor.startsWith('SPOT-')) return { settled: false, evidenceLines: [], coverage: { calendar: { status: 'no-coverage', note: '商品实体无财报' } } }
  const res = await calendarFor(anchor)
  if (!res.ok) {
    return {
      settled: false, evidenceLines: [],
      coverage: { calendar: { status: res.code === 'NOT_FOUND' ? 'no-coverage' : 'failed', note: res.code === 'NOT_FOUND' ? `${anchor} 零记录（该标的无覆盖）` : `${res.code}: ${res.error}` } },
    }
  }
  const earnings = res.earnings ?? []
  if (!earnings.length) {
    return { settled: false, evidenceLines: [], coverage: { calendar: { status: 'no-coverage', note: `${anchor} 财报日历零记录` } } }
  }
  const today = ctx.today
  const date = String(row.date ?? '').slice(0, 10)
  const createdAt = String(row.created_at ?? '').slice(0, 10)
  const sensitive = row.date_sensitivity !== 'date_insensitive'
  if (!sensitive) {
    // 观察期语义：created_at 之后（含早于参考日期）到今天的任何报告都算命中。
    const after = earnings.filter((e) => isDate(e.reportDate) && e.reportDate >= createdAt && e.reportDate <= today)
    if (after.length) {
      const e = after[0]
      const extra = e.actual != null ? ` actual=${e.actual}` : ''
      return { settled: true, status: 'hit', note: `权威财报日历：${anchor} reportDate=${e.reportDate}${extra}（观察期内发布，date_insensitive 不因日期差惩罚）[源:权威]`, sources: ['eodhd-calendar'] }
    }
    const latest = [...earnings].sort((a, b) => String(b.reportDate).localeCompare(String(a.reportDate)))[0]
    return {
      settled: true, status: 'miss',
      note: `权威财报日历：${anchor} 有 ${earnings.length} 条 reportDate 记录（covered），观察期（${createdAt || '创建'} 至今）内无报告（最近 ${latest?.reportDate ?? '—'}）→ 强负证据 [源:权威]`,
      sources: ['eodhd-calendar'],
    }
  }
  const winStart = date
  const winEnd = forecastWindowEnd(date, row.date_precision)
  const grace = row.date_precision === 'day' ? DAY_GRACE_DAYS : 0 // week/month 窗口已宽，不给 grace
  const lo = grace ? (addDays(winStart, -grace) ?? winStart) : winStart
  const hi = grace ? (addDays(winEnd, grace) ?? winEnd) : winEnd
  const inWin = earnings.filter((e) => isDate(e.reportDate) && e.reportDate >= winStart && e.reportDate <= winEnd)
  if (inWin.length) {
    const e = inWin[0]
    const extra = e.actual != null ? ` actual=${e.actual}` : ''
    return { settled: true, status: 'hit', note: `权威财报日历：${anchor} reportDate=${e.reportDate}${extra}（窗口内）[源:权威]`, sources: ['eodhd-calendar'] }
  }
  const inGrace = earnings.filter((e) => isDate(e.reportDate) && e.reportDate >= lo && e.reportDate <= hi)
  if (inGrace.length) {
    const e = inGrace[0]
    const dev = Math.abs(Math.round((+new Date(`${e.reportDate}T00:00:00Z`) - +new Date(`${winStart}T00:00:00Z`)) / DAY_MS))
    return {
      settled: true, status: 'partial',
      note: `权威财报日历：${anchor} 实际 reportDate=${e.reportDate}，预测窗口 ${winStart}（${row.date_precision === 'day' ? '当天' : '精度窗口'}），日期偏差 ${dev} 天（day 精度 grace ±${DAY_GRACE_DAYS}）→ partial [源:权威]`,
      sources: ['eodhd-calendar'],
    }
  }
  const near = [...earnings].sort((a, b) =>
    Math.abs(String(a.reportDate).localeCompare(winStart)) - Math.abs(String(b.reportDate).localeCompare(winStart)))[0]
  return {
    settled: true, status: 'miss',
    note: `权威财报日历：${anchor} 有 ${earnings.length} 条 reportDate 记录（covered），窗口 ${winStart}~${winEnd}${grace ? `±${grace} 天` : ''} 内无报告（最近 ${near?.reportDate ?? '—'}）→ 强负证据 [源:权威]`,
    sources: ['eodhd-calendar'],
  }
}

// ── V2/V3 共用：价格断言裁决（规则）────────────────────────────────
// bars：升序 {date, close}（调用方完成复权口径映射与脏 bar 过滤）。
//   hit    —— 窗口内任一根 bar 满足断言（pct：单日涨跌幅达阈值；level：收盘越位）
// partial—— ① day 精度窗口外 ±2 天内 bar 满足断言（日期偏差）
// ② 窗口内方向兑现但幅度未达阈值（方向对幅度不足 → partial）
// miss —— covered 且窗口内有 bar，方向未兑现/方向相反（明确反证）
function judgePriceAssertion({ anchor, sourceLabel, bars, row, ctx, proxyNote = '' }) {
  const assert = ctx.assert
  const sensitive = row.date_sensitivity !== 'date_insensitive'
  const date = String(row.date ?? '').slice(0, 10)
  const createdAt = String(row.created_at ?? '').slice(0, 10)
  let winStart
  let winEnd
  if (sensitive) {
    winStart = date
    winEnd = forecastWindowEnd(date, row.date_precision)
  } else {
    // 观察期：created_at → 今天；发生即命中，不因日期差惩罚（grace语义删除）
    winStart = createdAt || date
    winEnd = ctx.today
  }
  if (!isDate(winStart) || !isDate(winEnd)) {
    return { settled: false, evidenceLines: [], coverage: { market: { status: 'no-anchor', note: '预测日期非法，无法定位窗口' } } }
  }
  const cumulative = assert.kind === 'pct' && /累计|累計|cumulative|cumulatively|in total/i.test(row.title)
  // 收盘价不能证明盘中价格；不同时间基准或标的不明留给人工复核。
  if (/盘中|intraday|同比|环比|year.over.year|month.over.month/i.test(row.title)
      || (cumulative && /自.*至|from .+ to /i.test(row.title))
      || (ctx.story && storyKindOf(ctx.story) !== 'stock' && parseTickers(row.tickers).length > 1)) {
    return { settled: false, evidenceLines: [], coverage: { market: { status: 'no-coverage', note: '时间基准或标的需复核' } } }
  }
  const grace = !cumulative && sensitive && row.date_precision === 'day' ? DAY_GRACE_DAYS : 0
  const lo = grace ? (addDays(winStart, -grace) ?? winStart) : winStart
  const hi = grace ? (addDays(winEnd, grace) ?? winEnd) : winEnd
  const windowBars = bars.filter((b) => b.date >= winStart && b.date <= winEnd)
  const graceBars = grace ? bars.filter((b) => (b.date < winStart || b.date > winEnd) && b.date >= lo && b.date <= hi) : []
  if (!windowBars.length && !graceBars.length) {
    // 无 bar 不是负证据——数据未到位（cron 日刷停摆/退市票），本轮跳过留 pending。
    return { settled: false, evidenceLines: [], coverage: { market: { status: 'no-coverage', note: `${anchor} 窗口 ${lo}~${hi} 无 bar（数据未到位，本轮跳过）` } }, skip: 'market-lag' }
  }
  const baseline = bars.filter(b => b.date < winStart).at(-1)
  const previous = b => cumulative ? baseline : bars[bars.indexOf(b) - 1]
  const satisfies = (b) => {
    if (assert.kind === 'level') return assert.dir === 'up' ? b.close > assert.value : b.close < assert.value
    // pct 断言：b 相对其前一根 bar 的单日涨跌幅
    const prev = previous(b)
    if (!prev || prev.close <= 0) return null // 无前收，不可评
    const pct = ((b.close - prev.close) / prev.close) * 100
    return assert.dir === 'up' ? pct >= assert.value : pct <= -assert.value
  }
  const fmtPct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`
  const hitBar = (cumulative ? windowBars.slice(-1) : windowBars).find((b) => satisfies(b) === true)
  if (hitBar) {
    const src = `${sourceLabel}：${hitBar.date} 收盘 ${hitBar.close}${proxyNote}`
    if (assert.kind === 'pct') {
      const prev = previous(hitBar)
      const pct = ((hitBar.close - prev.close) / prev.close) * 100
      return { settled: true, status: 'hit', note: `权威行情 ${src}，${cumulative ? '窗口累计' : '当日'} ${fmtPct(pct)} 达断言（${assert.dir === 'up' ? '涨' : '跌'}超 ${assert.value}%）[源:权威]`, sources: [sourceLabel] }
    }
    return { settled: true, status: 'hit', note: `权威行情 ${src}，${assert.dir === 'up' ? `高于 ${assert.value}` : `低于 ${assert.value}`}，断言成立 [源:权威]`, sources: [sourceLabel] }
  }
  const graceHit = graceBars.find((b) => satisfies(b) === true)
  if (graceHit) {
    const dev = Math.abs(Math.round((+new Date(`${graceHit.date}T00:00:00Z`) - +new Date(`${winStart}T00:00:00Z`)) / DAY_MS))
    return {
      settled: true, status: 'partial',
      note: `权威行情 ${sourceLabel}：断言在 ${graceHit.date} 收盘 ${graceHit.close} 兑现，距预测窗口 ${winStart} 偏差 ${dev} 天（day 精度 grace ±${DAY_GRACE_DAYS}）→ partial [源:权威]`,
      sources: [sourceLabel],
    }
  }
  // 未达断言：方向判定。方向兑现但幅度不足 → partial；方向反/横盘 → miss（明确反证）。
  // 基准 = 窗口起点前最后一根 bar（注意不是最早一根——findIndex 会取到历史最深处）。
  const pre = bars.filter((b) => b.date < winStart).at(-1) ?? null
  const lastWin = windowBars.at(-1)
  if (!pre || !lastWin || pre.close <= 0) {
    return { settled: false, evidenceLines: [], coverage: { market: { status: 'no-coverage', note: `${anchor} 窗口无前收基准，无法判定方向` } }, skip: 'market-lag' }
  }
  const overall = ((lastWin.close - pre.close) / pre.close) * 100
  const dirOk = assert.dir === 'up' ? overall > 0.05 : overall < -0.05
  const src = `${sourceLabel}：${lastWin.date} 收盘 ${lastWin.close}（窗口起点前收 ${pre.close}，窗口内 ${fmtPct(overall)}）${proxyNote}`
  if (dirOk) {
    const th = assert.kind === 'pct' ? `${assert.dir === 'up' ? '涨' : '跌'}超 ${assert.value}%` : `${assert.dir === 'up' ? '上破' : '下破'} ${assert.value}`
    return { settled: true, status: 'partial', note: `权威行情 ${src}，方向相符但未达「${th}」阈值 → partial（D4）[源:权威]`, sources: [sourceLabel] }
  }
  return {
    settled: true, status: 'miss',
    note: `权威行情 ${src}，${Math.abs(overall) < 0.05 ? '窗口内横盘未兑现' : '方向与断言相反'} → miss（明确反证，D4）[源:权威]`,
    sources: [sourceLabel],
  }
}

export function verifyV2Market(row, ctx) {
  const anchor = ctx.anchor
  if (!anchor) return { settled: false, evidenceLines: [], coverage: { market: { status: 'no-anchor', note: '无 ticker 锚' } } }
  const raw = readMarket(ctx.db, anchor, 'history', null)?.bars ?? []
  if (!raw.length) return { settled: false, evidenceLines: [], coverage: { market: { status: 'no-coverage', note: `${anchor} 无行情 bar` } } }
  const useAdjusted = raw.some((b) => b?.adjustedClose != null)
  const bars = raw
    .map((b) => ({ date: String(b?.date ?? '').slice(0, 10), close: useAdjusted && b?.adjustedClose != null ? b.adjustedClose : b.close }))
    .filter((b) => isDate(b.date) && Number.isFinite(b.close) && b.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
  if (!bars.length) return { settled: false, evidenceLines: [], coverage: { market: { status: 'no-coverage', note: `${anchor} 无有效 bar` } } }
  return judgePriceAssertion({ anchor, sourceLabel: `${anchor} 行情${useAdjusted ? '（复权）' : ''}`, bars, row, ctx })
}

// ── V3 商品价格断言：commodity_market spot-daily（现货口径代理标注）──
// 布伦特断言 → SPOT-OIL 的 spot-daily-brent（FRED DCOILBRENTEU，BHP 翻案同源）；
// 其余 ref → spot-daily。预测写「期货/主力/收盘价」而源为现货时 note 如实标代理口径。
export function verifyV3Commodity(row, ctx) {
  const anchor = ctx.anchor
  if (!anchor) return { settled: false, evidenceLines: [], coverage: { commodity: { status: 'no-anchor', note: '商品价格断言无 SPOT ref 锚' } } }
  const title = String(row.title ?? '')
  const kind = /布伦特|brent/i.test(title) && anchor === 'SPOT-OIL' ? 'spot-daily-brent' : 'spot-daily'
  const sd = readCommodityMarket(ctx.db, anchor, kind, null)
  const bars = (sd?.bars ?? [])
    .map((b) => ({ date: String(b?.date ?? '').slice(0, 10), close: Number(b?.price) }))
    .filter((b) => isDate(b.date) && Number.isFinite(b.close) && b.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
  if (!bars.length) return { settled: false, evidenceLines: [], coverage: { commodity: { status: 'no-coverage', note: `${anchor} ${kind} 无 bar` } } }
  const label = kind === 'spot-daily-brent' ? 'FRED Brent 现货日频' : `${anchor} 现货日频`
  // 口径代理诚实标注：预测写期货/主力合约收盘而源是现货 → 明示代理，不静默。
  const proxyNote = /期货|主力|合约/.test(title) ? '（预测写期货口径，现货日频代理裁决）' : ''
  return judgePriceAssertion({ anchor, sourceLabel: label, bars, row, ctx, proxyNote })
}

// ── V4 公司动作/公告（只出coverage，上游查询 + 标题匹配器）──
export function verifyV4Announcements() {
  return {
    settled: false, evidenceLines: [],
    coverage: { announcements: { status: 'p1', note: '公告源上游查询 P1 接入（cninfo/HKEX/SEC 全量披露库=负证据；ASX 仅正证据）' } },
  }
}

// ── V5 业绩内容断言（不可权威核验，附calendar证据行喂LLM）──
export async function verifyV5Content(row, ctx) {
  const anchor = ctx.anchor
  if (!anchor || anchor.startsWith('SPOT-')) {
    return { settled: false, evidenceLines: [], coverage: { content: { status: 'p1', note: '业绩内容断言 P0 不可权威核验（P1：公告标题数字匹配）；无 ticker 锚' } } }
  }
  const lines = []
  let cov = null
  try {
    const res = await calendarFor(anchor)
    if (res.ok && (res.earnings?.length ?? 0) > 0) {
      const e = [...res.earnings].sort((a, b) => String(b.reportDate).localeCompare(String(a.reportDate)))[0]
      const bits = [`reportDate=${e.reportDate}`]
      if (e.actual != null) bits.push(`actual EPS=${e.actual}`)
      if (e.periodEnd) bits.push(`periodEnd=${e.periodEnd}`)
      lines.push(`[权威证据·财报日历] ${anchor} ${bits.join(' ')}`)
      cov = { calendar: { status: 'covered', note: 'actual EPS 仅美股可靠（A股/ASX 常为 null）' } }
    } else {
      cov = { calendar: { status: res.ok ? 'no-coverage' : 'failed', note: res.ok ? `${anchor} 零记录` : res.error } }
    }
  } catch (err) {
    cov = { calendar: { status: 'failed', note: err.message } }
  }
  return { settled: false, evidenceLines: lines, coverage: { ...(cov ?? {}), content: { status: 'p1', note: '内容断言核验 P1（公告标题数字匹配）；P0 交 LLM 结合语料与上述证据裁决' } } }
}

// ── V6 行业/地缘/宏观（无结构化权威源，只能 unverifiable 路线或语料弱证据）──
export function verifyV6NoSource() {
  return {
    settled: false, evidenceLines: [],
    coverage: { none: { status: 'no-source', note: '行业/地缘/宏观类无免费结构化权威源（P1 决策 D7：建议维持 unverifiable 观察）' } },
  }
}

// ── V7 分红/拆股（只出coverage，EODHD /div/ /splits/ 仅正证据能力，接入）──
export function verifyV7DivSplit() {
  return {
    settled: false, evidenceLines: [],
    coverage: { divSplit: { status: 'p1', note: 'EODHD /div/ /splits/ 仅具正证据能力（0 行 ≠ 未发生），P1 接入' } },
  }
}

// ── V8 宏观数据断言：datapro macro 数据集 24h 缓存 ──
// 宏观故事（MACRO-CN/MACRO-FED）的事件预测用确定性宏观数据裁决（design）。
// 实测查询词与序列识别（datapro-macro-probe三轮实测）：
//   CPI   → query '中国 CPI'，indicator_code 'CPI|_T|IX'（IMF 指数值月度，同比自算）
//   PMI   → query '财新制造业PMI'，indicator_name '财新PMI:制造业'（官方制造业 PMI
//           在 datapro 无序列——只有财新口径，裁决时 note 如实标注「财新口径代理」）
//   LPR   → query '中国 LPR 贷款市场报价利率'，indicator '贷款市场报价利率(LPR):1年'（日度）
//   社融  → query '社会融资规模增量'，indicator '社会融资规模增量:当月值'（月度，亿元）
//   M2    → query '广义货币供应量 M2 中国'，IMF 月度（实测滞后 ~10 个月，靠 skip 语义）
//   PPI   → 源 2022 停更（实测最新 2022-M12），不 settled 交 LLM
//   RRR/FED 方向 → 无结构化源，不 settled 交 LLM
// 裁决语义：预测 date（month 精度窗口起点）所在数据月；该月数据未发布 → skip（留
const macroCache = new Map() // query → { at, res }（24h TTL；发布频率低绝不逐裁决重复拉）
const MACRO_CACHE_TTL = Math.max(60_000, Number(LIMITS.verifiers?.macroCacheMs ?? 24 * 3600_000))

// 序列匹配键（实测字段）：indicator_code 优先（IMF 稳定），indicator_name 兜底（IC 系列）。
const MACRO_SERIES = {
  cpi: {
    query: '中国 CPI',
    // YOY_PCH_PA_PT = 期间平均同比%（实测值即百分比，2026-M06=1.000065 →
    // 1.00% 同比）——直接读序列，不用 index 自算（index 序列只 12 行、无去年同期行）。
    pick: (it) => (String(it?.indicator_code ?? '') === 'CPI|_T|YOY_PCH_PA_PT' ? 'yoy' : null),
    label: 'IMF 中国 CPI 同比%（期间平均）',
    unit: 1, // 同比输出单位 %（序列值即百分比）
  },
  pmi: {
    query: '财新制造业PMI',
    pick: (it) => (String(it?.indicator_name ?? '').includes('财新PMI:制造业') ? 'level' : null),
    label: '财新制造业 PMI（官方口径无序列，财新代理标注）',
    unit: 1, // 水平值，单位 %
  },
  lpr: {
    query: '中国 LPR 贷款市场报价利率',
    pick: (it) => (String(it?.indicator_name ?? '').includes('贷款市场报价利率(LPR):1年') ? 'level' : null),
    label: 'LPR 1 年期（日度）',
    unit: 1,
  },
  sf: {
    query: '社会融资规模增量',
    pick: (it) => (String(it?.indicator_name ?? '').includes('社会融资规模增量:当月值') ? 'level' : null),
    label: '社会融资规模增量当月值',
    unit: 1, // 亿元
  },
  m2: {
    query: '广义货币供应量 M2 中国',
    pick: (it) => (String(it?.indicator_name ?? '').includes('货币加准货币') ? 'level' : null),
    label: 'IMF 广义货币（M2）本币',
    unit: 1,
  },
}

async function macroSeriesFor(key) {
  const def = MACRO_SERIES[key]
  if (!def) return null
  const cached = macroCache.get(def.query)
  if (cached && Date.now() - cached.at < MACRO_CACHE_TTL) return cached.res
  let res = { ok: false, items: [] }
  try {
    res = await searchDataproMacro(def.query)
  } catch (err) {
    res = { ok: false, items: [], error: String(err?.message ?? err) }
  }
  macroCache.set(def.query, { at: Date.now(), res })
  return res
}

/** 序列行 month key 归一：IMF '2026-M06' / IC '' → '2026-06'。 */
const macroMonthOf = (it) => {
  const t = String(it?.time_raw ?? '')
  const m = t.match(/^(\d{4})-M?(\d{1,2})/)
  return m ? `${m[1]}-${String(Number(m[2])).padStart(2, '0')}` : null
}

/** 宏观主题路由（title 关键词 → 数据源 key；null=非宏观数据断言）。 */
function macroRouteOf(title) {
  const t = String(title ?? '')
  if (/PPI|生产者价格|工业品出厂/.test(t)) return 'ppi'
  if (/CPI|居民消费价格/.test(t)) return 'cpi'
  if (/PMI|采购经理/.test(t)) return 'pmi'
  if (/LPR|贷款市场报价利率/.test(t)) return 'lpr'
  if (/社融|社会融资/.test(t)) return 'sf'
  if (/M2|广义货币/.test(t)) return 'm2'
  if (/降准|存款准备金率/.test(t)) return 'rrr'
  if (/美联储|FOMC|加息|降息|点阵图|联邦基金/.test(t)) return 'fed'
  return null
}

/** 断言解析（数值断言优先 → 转正/负 → 方向断言；不可解析返回 null）。 */
function parseMacroAssert(title) {
  const t = String(title ?? '')
  const GT = ['突破', '高于', '超过', '升至', '升破', '上调至', '重回', '重返']
  const LT = ['跌破', '低于', '降至', '跌至', '下调至', '回到', '回落至', '收窄至']
  const mNum = t.match(new RegExp(`(${[...GT, ...LT].join('|')})\\s*(\\d+(?:\\.\\d+)?)\\s*(%|％|bp|个基点|万亿|亿元)?`))
  if (mNum) {
    let value = Number(mNum[2])
    const unit = mNum[3]
    if (unit === 'bp' || unit === '个基点') value /= 100
    if (unit === '万亿') value *= 10000 // 对齐社融 unit=亿元
    return { kind: 'num', op: GT.includes(mNum[1]) ? 'gt' : 'lt', value }
  }
  if (/转正|由负转正/.test(t)) return { kind: 'sign', dir: 'pos' }
  if (/转负|由正转负/.test(t)) return { kind: 'sign', dir: 'neg' }
  if (/回升|上涨|上调|走高|反弹|扩大|回暖/.test(t)) return { kind: 'dir', dir: 'up' }
  if (/回落|下降|下调|走低|收窄|放缓|降温/.test(t)) return { kind: 'dir', dir: 'down' }
  if (/持平|维持|不变|按兵不动/.test(t)) return { kind: 'dir', dir: 'flat' }
  return null
}

/** 该序列目标数据月的裁决值组装：{ month, value, prevValue, prevMonth }。
 *  value 语义按序列而定（CPI=同比%直接读 YOY 序列；PMI/LPR/社融/M2=水平值）。 */
function macroValueAt(items, defKey, month) {
  const def = MACRO_SERIES[defKey]
  const picked = (items ?? [])
    .map((it) => ({ it, mode: def.pick(it), month: macroMonthOf(it) }))
    .filter((x) => x.mode && x.month)
    .sort((a, b) => a.month.localeCompare(b.month))
  const atMonth = picked.filter((x) => x.month === month).at(-1)
  if (!atMonth) return null
  const value = Number(atMonth.it.value)
  if (!Number.isFinite(value)) return null
  const prev = picked.filter((x) => x.month < month).at(-1)
  return {
    month,
    value,
    prevValue: prev && Number.isFinite(Number(prev.it.value)) ? Number(prev.it.value) : null,
    prevMonth: prev?.month ?? null,
  }
}

export async function verifyV8Macro(row, ctx) {
  const storyId = String(ctx?.story?.id ?? '')
  const title = String(row?.title ?? '')
  const route = macroRouteOf(title)
  const isMacroStory = storyId.startsWith('MACRO-')
  if (!isMacroStory || !route) {
    return { settled: false, evidenceLines: [], coverage: { macro: { status: 'no-coverage', note: '非宏观故事或无宏观数据主题' } } }
  }
  // PPI 源停更 / RRR 无序列 / FED 方向无结构化源 → 不 settled（绝不据缺源判 miss），交 LLM。
  if (route === 'ppi') {
    return { settled: false, evidenceLines: [], coverage: { macro: { status: 'no-coverage', note: 'PPI 源 2022 停更（实测最新 2022-M12），无法程序化裁决' } } }
  }
  if (route === 'rrr') {
    return { settled: false, evidenceLines: [], coverage: { macro: { status: 'no-coverage', note: '存款准备金率无 datapro 序列（实测命中均为他国/他类），无法程序化裁决' } } }
  }
  if (route === 'fed') {
    return { settled: false, evidenceLines: [], coverage: { macro: { status: 'p1', note: 'FOMC 决议日有公开日历（macro-calendar 已接入），利率方向需 press release 解析（P1）' } } }
  }
  const res = await macroSeriesFor(route)
  if (!res?.ok) {
    return { settled: false, evidenceLines: [], coverage: { macro: { status: 'failed', note: `datapro macro 查询失败：${res?.error ?? '未知'}` } } }
  }
  const assert = parseMacroAssert(title)
  const date = String(row?.date ?? '').slice(0, 10)
  const month = /^\d{4}-\d{2}/.exec(date)?.[0] ?? null
  if (!month) {
    return { settled: false, evidenceLines: [], coverage: { macro: { status: 'no-anchor', note: '预测日期不可解析' } } }
  }
  const at = macroValueAt(res.items, route, month)
  if (!at) {
    // 数据未发布 → skip（留 pending 下轮）；超过 90 天仍无数据 → 不 settled 交 LLM（源确无该月）。
    const staleMonths = (Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7))) - (new Date().getUTCFullYear() * 12 + (new Date().getUTCMonth() + 1))
    if (staleMonths >= -3) {
      return { settled: false, skip: `macro ${route} ${month} 数据未发布`, evidenceLines: [], coverage: { macro: { status: 'covered', note: `${MACRO_SERIES[route].label}：${month} 数据尚未发布` } } }
    }
    return { settled: false, evidenceLines: [], coverage: { macro: { status: 'absent-in-window', note: `${MACRO_SERIES[route].label}：${month} 无数据（源确无该月）` } } }
  }
  const series = MACRO_SERIES[route]
  const evidence = [`[权威证据·宏观数据] ${series.label}：${at.month} value=${at.value}${at.prevValue != null ? `，上月 ${at.prevValue}` : ''}`]
  // 断言比对：CPI 序列值即同比%（YOY 直读），断言按同比口径；PMI/LPR/社融/M2 用水平值。
  const base = at.value
  const baseLabel = route === 'cpi' ? '同比' : '水平值'
  let verdict = null
  let note = ''
  if (assert?.kind === 'num') {
    const hit = assert.op === 'gt' ? base >= assert.value : base <= assert.value
    verdict = hit ? 'hit' : 'miss'
    note = `实际${baseLabel} ${base.toFixed(2)}${assert.op === 'gt' ? ' ≥' : ' ≤'} 断言 ${assert.value} → ${verdict}`
  } else if (assert?.kind === 'sign') {
    const pos = base > 0
    verdict = (assert.dir === 'pos' ? pos : !pos) ? 'hit' : 'miss'
    note = `实际${baseLabel} ${base >= 0 ? '+' : ''}${base.toFixed(2)}（${assert.dir === 'pos' ? '转正' : '转负'}断言）→ ${verdict}`
  } else if (assert?.kind === 'dir') {
    if (assert.dir === 'flat') {
      const flat = at.prevValue == null ? null : Math.abs(base - at.prevValue) < 0.001
      if (flat == null) return { settled: false, evidenceLines: evidence, coverage: { macro: { status: 'covered', note: '无上期值无法判持平' } } }
      verdict = flat ? 'hit' : 'miss'
      note = `实际${baseLabel} ${base.toFixed(2)}（上期 ${at.prevValue}）→ 持平断言 ${verdict}`
    } else {
      const delta = at.prevValue == null ? null : base - at.prevValue
      if (delta == null) return { settled: false, evidenceLines: evidence, coverage: { macro: { status: 'covered', note: '无上期值无法判方向' } } }
      const up = delta > 0.001
      const down = delta < -0.001
      const ok = (assert.dir === 'up' && up) || (assert.dir === 'down' && down) || (!up && !down)
      verdict = ok ? 'hit' : 'miss'
      note = `实际${baseLabel} ${base.toFixed(2)}（上期 ${at.prevValue}，${delta >= 0 ? '+' : ''}${delta.toFixed(2)}）→ ${assert.dir === 'up' ? '回升' : '回落'}断言 ${verdict}`
    }
  }
  if (!verdict) {
    // 无断言可解析：不 settled，附数据证据行交 LLM
    return { settled: false, evidenceLines: evidence, coverage: { macro: { status: 'covered', note: '断言不可解析（无数字/方向词），数据证据行已附' } } }
  }
  return {
    settled: true, status: verdict,
    note: `[源:权威] ${series.label}：${note}`,
    sources: ['datapro-macro'],
  }
}

/** MACRO-CN 预测生成的「宏观锚」一行式快照：
 *  最近可得 CPI（指数值 + 同比自算）与财新制造业 PMI。与 V8 裁决共享 24h 进程缓存，
 *  生成频率受预测 24h 冷却约束，额外 datapro 成本 ≈ 0。失败静默返回空串（降级无锚）。 */
export async function macroSnapshotLineCn() {
  const parts = []
  try {
    const cpi = await macroSeriesFor('cpi')
    if (cpi?.ok) {
      const months = [...new Set((cpi.items ?? []).map(macroMonthOf).filter(Boolean))].sort()
      const at = months.length ? macroValueAt(cpi.items, 'cpi', months.at(-1)) : null
      if (at) parts.push(`中国 CPI ${at.month.slice(5)}月：同比 ${at.value >= 0 ? '+' : ''}${at.value.toFixed(2)}%`)
    }
    const pmi = await macroSeriesFor('pmi')
    if (pmi?.ok) {
      const months = [...new Set((pmi.items ?? []).map(macroMonthOf).filter(Boolean))].sort()
      const at = months.length ? macroValueAt(pmi.items, 'pmi', months.at(-1)) : null
      if (at) parts.push(`财新制造业 PMI ${at.month.slice(5)}月 ${at.value}`)
    }
  } catch { return '' }
  return parts.length ? `宏观数据快照（最近可得，供锚定判断，非预测）：${parts.join('；')}。\n` : ''
}

// ── 入口：一行到期预测的 Tier 0 验证 ──────────────────────────────────────
export async function verifyRow(row, ctx) {
  const { family, anchor, assert } = classifyFamily(row, ctx.story)
  const rctx = { ...ctx, anchor, assert, family }
  let out
  switch (family) {
    case 'V1': out = await verifyV1Calendar(row, rctx); break
    case 'V2': out = verifyV2Market(row, rctx); break
    case 'V3': out = verifyV3Commodity(row, rctx); break
    case 'V4': out = verifyV4Announcements(row, rctx); break
    case 'V5': out = await verifyV5Content(row, rctx); break
    case 'V6': out = verifyV6NoSource(row, rctx); break
    case 'V7': out = verifyV7DivSplit(row, rctx); break
    case 'V8': out = await verifyV8Macro(row, rctx); break
    default: out = { settled: false, evidenceLines: [], coverage: { none: { status: 'no-source' } } }
  }
  return { ...out, family, anchor, assert } // family/anchor/assert 回传（verifier-stats 分桶与调试）
}

// ── 未 settled 行的查源结果 → Tier 1 prompt 证据行（查源只做一次，Tier 0/1 共享）──
const COVERAGE_STATUS_ZH = {
  covered: '有覆盖',
  'absent-in-window': '有覆盖·窗口缺席',
  'no-coverage': '无覆盖（该源无负证据能力）',
  failed: '查询失败（无负证据能力）',
  'no-anchor': '无锚未查',
  p1: 'P0 未接入上游（P1 补）',
  'no-source': '无适用权威源',
}

/** coverage 对象 → 每源一行的「[源覆盖]」摘要（喂 LLM；no-coverage/failed 语义由规则消费）。 */
export function coverageSummary(coverage) {
  const out = []
  for (const [name, v] of Object.entries(coverage ?? {})) {
    const status = String(v?.status ?? '?')
    out.push(`[源覆盖] ${name}：${COVERAGE_STATUS_ZH[status] ?? status}${v?.note ? `（${v.note}）` : ''}`)
  }
  return out
}

/** 未 settled 结果 → prompt 证据块（权威证据行 + 源覆盖行，每行一行）。 */
export function evidenceBlock(result) {
  return [...(result?.evidenceLines ?? []), ...coverageSummary(result?.coverage)]
}
