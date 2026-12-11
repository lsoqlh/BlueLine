// BlueLine — 宏观日历
// 终端顶部宏观日历条数据源：FOMC 利率决议 / 美国 CPI 发布 / OPEC+ 部长级会议 /
// 交割日（股指期货到期，每月第三个周五，代码计算）+ 矿商财报日（events 表直读）。
//
// 确定性日历事实：FOMC/CPI/OPEC 日程提前公布，不是预测——与预测账本
// pred_type='calendar'、日历注入 origin='calendar' 同口径纪律：只展示、
// 不参与命中率裁决。本模块只读（events 表查询 + 公开源抓取），绝不写库。
//
// 数据来源与核对时间：
//  - FOMC 2026 全年 8 次：federalreserve.gov/monetarypolicy/fomccalendars.htm
//    「2026 FOMC Meetings」表实测抓取（1/27-28、3/17-18、4/28-29、6/16-17、
//    7/28-29、9/15-16、10/27-28、12/8-9；决议日=会议第二天）。运行时每 24h
//    尝试重抓该页（美联储可能临时加会/改期），失败回退种子表。
//  - CPI 2026 全年发布日：BLS 发布日程（bls.gov/schedule/news_release/cpi.htm）。
// BLS 对非浏览器 UA 返回 Access Denied（实测1321B拒绝页），
//    故种子化；9/11 档与 tradingeconomics 日历交叉验证一致。
// - OPEC+：2026 下半年部长级会议 opec.org 尚未公布日程（核对），
//    12 月档按 OPEC+ 年末部长级例会惯例暂定——note 标注「日期待官方确认」。
//  - 交割日：股指期货/期权到期日 = 每月第三个周五，代码计算，无种子。
//  - 矿商财报日：events 表 srv-cal-*-earnings-*（EODHD 财报日历经 cron 每日
//    维护区注入的日历事实，幂等 id 见 index.mjs 未来日历注入块）。矿商判定 =
//    Yahoo GICS 矿业行业 ∪ 同花顺「材料」行业 ∪ T01 金属矿业白名单。
//
// 依赖约定：仅 import industry-templates.mjs（零 import 纯数据模块）；db 句柄由
// 调用方（index.mjs 路由）传入，与 readMarket/readCommodityMarket 同款。

import { T01_ENTITY_RELATIONS } from '../process/industry-templates.mjs'
import { isMacro } from '../../shared/mode.mjs'

// ── 种子表（2026 全年确定性日历；date=YYYY-MM-DD）──────────────────────────
const MACRO_SEED = {
  // FOMC：决议日=会议第二天（美东）。来源见文件头。
  fomc: [
    { date: '2026-01-28', title: '美联储利率决议（FOMC）', note: '会议 1/27-28' },
    { date: '2026-03-18', title: '美联储利率决议（FOMC）', note: '会议 3/17-18' },
    { date: '2026-04-29', title: '美联储利率决议（FOMC）', note: '会议 4/28-29' },
    { date: '2026-06-17', title: '美联储利率决议（FOMC）', note: '会议 6/16-17' },
    { date: '2026-07-29', title: '美联储利率决议（FOMC）', note: '会议 7/28-29' },
    { date: '2026-09-16', title: '美联储利率决议（FOMC）', note: '会议 9/15-16' },
    { date: '2026-10-28', title: '美联储利率决议（FOMC）', note: '会议 10/27-28' },
    { date: '2026-12-09', title: '美联储利率决议（FOMC）', note: '会议 12/8-9' },
  ],
  // CPI：发布日=日期，标题标注参考月（9/11 发布的是 8 月数据）。来源见文件头。
  cpi: [
    { date: '2026-01-13', title: '美国 CPI（2025年12月）' },
    { date: '2026-02-11', title: '美国 CPI（1月）' },
    { date: '2026-03-11', title: '美国 CPI（2月）' },
    { date: '2026-04-10', title: '美国 CPI（3月）' },
    { date: '2026-05-12', title: '美国 CPI（4月）' },
    { date: '2026-06-10', title: '美国 CPI（5月）' },
    { date: '2026-07-14', title: '美国 CPI（6月）' },
    { date: '2026-08-12', title: '美国 CPI（7月）' },
    { date: '2026-09-11', title: '美国 CPI（8月）' },
    { date: '2026-10-13', title: '美国 CPI（9月）' },
    { date: '2026-11-10', title: '美国 CPI（10月）' },
    { date: '2026-12-10', title: '美国 CPI（11月）' },
  ],
  // OPEC+：日期待官方确认（来源见文件头）。
  opec: [
    { date: '2026-12-01', title: 'OPEC+ 部长级会议（暂定）', note: '日期待官方确认' },
  ],
  // ── 产业会议 / 政策窗口 / 指数调仓 / 中国宏观数据（信息补强）──────
  // 为什么要补：第三方研报里**腾讯单日 +7.16% 的直接催化就是云栖大会（9/22）**，而我们的
  // 事件流里该事件 0 条——站点此前只有 FOMC/CPI/OPEC/交割/财报五类**美国侧**日历，
  // 产业会议、政策窗口、指数调仓、中国月度数据全缺。这类「日期已知 + 主题已知」的事件是
  // 价值最高的预测锚（可提前布局），而站点当时 100% 靠事后 sweep 抓新闻。
  // 口径纪律（重要）：`basis` 注明日期来源——`official` 官方已公布 / `rule` 规则推算
  //   （如「每月 20 日 LPR」「每月第三个周五 FTSE 季调」）/ `window` 常规窗口（往年惯例）。
  //   rule/window 一律在标题或 note 里标「（规则推算）」/「（常规窗口）」，绝不冒充官方日历。
  industry: [
    { date: '2026-09-22', title: '杭州云栖大会（阿里 AI 基建与大模型）', basis: 'window', note: '阿里云年度大会；2026 年公布全栈 AI 架构与算力扩建目标，港股科技权重当日放量大涨' },
    { date: '2026-11-05', title: '中国国际进口博览会（进博会）开幕', basis: 'window', note: '往年为 11/5-11/10，上海' },
    { date: '2026-11-19', title: '世界互联网大会乌镇峰会', basis: 'window', note: '往年 11 月中下旬' },
    { date: '2026-12-05', title: '全国医药政策窗口（医保目录/谈判）', basis: 'window', note: '医保目录调整结果通常于 11-12 月公布' },
  ],
  policy: [
    { date: '2026-10-20', title: '五年规划窗口：四季度政策定调期', basis: 'window', note: '四季度政治局会议/中央经济工作会议前的政策预期窗口' },
    { date: '2026-12-10', title: '中央经济工作会议', basis: 'window', note: '往年 12 月中旬，定调次年经济政策' },
  ],
  // 指数调仓：被动资金「尾盘脉冲」的机制性来源（研报实证 9/18 FTSE 季调当日成交额骤升至 2665 亿）
  rebalance: [
    { date: '2026-09-18', title: 'FTSE 指数季度调整生效（第三个周五）', basis: 'rule', note: '被动跟踪基金尾盘集中换仓；当日港股成交额实测骤升至 2665 亿港元' },
    { date: '2026-11-30', title: 'MSCI 半年度指数调整生效（月末）', basis: 'rule', note: '5 月/11 月半年度调整' },
    { date: '2026-12-04', title: '恒生指数季检生效（12 月首个周五）', basis: 'rule', note: '恒指公司于 11 月公布季检结果、12 月首个周五生效' },
  ],
  // 中国宏观数据：每月规律发布。统计局月度数据多为每月 15 日前后、LPR 为每月 20 日。
  cnData: [
    { date: '2026-10-20', title: 'LPR 报价（1 年期 / 5 年期以上）', basis: 'rule', note: '每月 20 日 9:15 公布（节假日顺延）' },
    { date: '2026-11-20', title: 'LPR 报价（1 年期 / 5 年期以上）', basis: 'rule', note: '每月 20 日公布' },
    { date: '2026-12-20', title: 'LPR 报价（1 年期 / 5 年期以上）', basis: 'rule', note: '每月 20 日公布' },
    { date: '2026-10-20', title: '中国 9 月经济数据（工业增加值/社零/固投）', basis: 'rule', note: '统计局月度发布，通常每月 15-20 日' },
    { date: '2026-11-16', title: '中国 10 月经济数据（工业增加值/社零/固投）', basis: 'rule', note: '统计局月度发布' },
    { date: '2026-12-15', title: '中国 11 月经济数据（工业增加值/社零/固投）', basis: 'rule', note: '统计局月度发布' },
  ],
}

// ── FOMC 公开源 24h 探测刷新 ────────────────────────────────────────────────
// fomccalendars.htm 结构：<h4><a id="N">YYYY FOMC Meetings</a></h4> 按年分节，
// 节内每行 fomc-meeting__month（<strong>月份</strong>）+ fomc-meeting__date（如
// "17-18*"，* 标记会议纪要发布）。抓取失败静默回退种子（日历事实有种子兜底，
// 不打扰告警）。
const FOMC_URL = 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm'
const FOMC_REFRESH_MS = 24 * 3600_000
let fomcLiveCache = { at: 0, fomc: null } // fomc: [{date,title,note}] | null（null=抓取从未成功）

function parseFomcYears(html) {
  const out = {}
  const yearRe = /<h4><a id="\d+">(\d{4}) FOMC Meetings<\/a><\/h4>([\s\S]*?)(?=<h4><a id="\d+">\d{4} FOMC Meetings|$)/g
  for (let m; (m = yearRe.exec(html)) !== null;) {
    const year = Number(m[1])
    if (!Number.isFinite(year) || year < 2026) continue // 只收当前与未来年份
    const entries = []
    const pairRe = /fomc-meeting__month[^>]*>\s*<strong>([^<]+)<\/strong>[\s\S]*?fomc-meeting__date[^>]*>\s*([^<]+?)\s*</g
    for (let p; (p = pairRe.exec(m[2])) !== null;) {
      const monthName = String(p[1]).trim()
      const range = String(p[2]).trim().replace(/\*/g, '').trim()
      const rm = range.match(/^(\d{1,2})-(\d{1,2})$/)
      if (!rm) continue // 「22 (notation vote)」等非例行会议行跳过
      const endDay = Number(rm[2])
      const monthIdx = monthIndexOf(monthName)
      const date = new Date(Date.UTC(year, monthIdx, endDay))
      if (!Number.isFinite(date.getTime())) continue
      entries.push({
        date: date.toISOString().slice(0, 10),
        title: '美联储利率决议（FOMC）',
        note: `会议 ${monthIdx + 1}/${rm[1]}-${rm[2]}`,
      })
    }
    out[year] = entries
  }
  return out
}

function monthIndexOf(name) {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
  return months.indexOf(name)
}

async function fetchFomcLive() {
  if (fomcLiveCache.at && Date.now() - fomcLiveCache.at < FOMC_REFRESH_MS) return fomcLiveCache.fomc
  try {
    const res = await fetch(FOMC_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; blueline-prototype/0.1)' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const html = await res.text()
    const years = parseFomcYears(html)
    const current = years[new Date().getUTCFullYear()]
    if (Array.isArray(current) && current.length) {
      fomcLiveCache = { at: Date.now(), fomc: current }
    }
  } catch (err) {
    console.log(`[macro-cal] FOMC 公开源抓取失败（回退种子表）: ${err.message}`)
  }
  return fomcLiveCache.fomc
}

// ── 交割日：每月第三个周五（代码计算）───────────────────────────────────────
function thirdFridays(fromDate, toDate) {
  const out = []
  const d = new Date(Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), 1))
  const end = new Date(Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth() + 1, 0))
  while (d <= end) {
    // 当月第三个周五 = 1 号所在周的周五 + 14 天
    const firstFriday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))
    firstFriday.setUTCDate(1 + ((5 - firstFriday.getUTCDay() + 7) % 7))
    const third = new Date(firstFriday)
    third.setUTCDate(firstFriday.getUTCDate() + 14)
    if (third >= fromDate && third <= toDate) out.push(third.toISOString().slice(0, 10))
    d.setUTCMonth(d.getUTCMonth() + 1)
  }
  return out
}

// ── 矿商判定 ─────────────────────────────────────────────────────────────────
// GICS 矿业行业（Yahoo，ASX/港股）+ 同花顺「材料」（A股，datapro 行业粒度只有
// 大类，「材料」含钢铁/化工——可接受近似，A股矿商财报在日历条的价值是提醒
// 时间而非行业纯度）+ T01 金属矿业白名单兜底（ticker 级）。白名单含 T04 大宗
// 能源预置边（BHP/石油巨头等）——石油巨头财报同属大宗商品日历价值，一并收。
const MINER_GICS = new Set([
  'Other Precious Metals & Mining', 'Other Industrial Metals & Mining',
  'Gold', 'Copper', 'Aluminum', 'Steel', 'Thermal Coal', 'Uranium',
])
const T01_MINER_TICKERS = new Set(T01_ENTITY_RELATIONS.map((r) => r.to_ref))

export function isMinerEntity(metadataJson, ticker) {
  if (ticker && T01_MINER_TICKERS.has(ticker)) return true
  let md = null
  try { md = metadataJson ? JSON.parse(metadataJson) : null } catch { md = null }
  const gics = typeof md?.industry === 'string' ? md.industry : null
  if (gics && MINER_GICS.has(gics)) return true
  return md?.datapro?.industry === '材料'
}

// ── 主入口 ───────────────────────────────────────────────────────────────────
// 返回 { events: [{date,title,type,note?,ticker?,source?}], asof, days }。
// days 1-30；窗口 [今天(UTC), 今天+days) 与全站 events.date UTC 口径一致。
const TYPE_ORDER = ['fomc', 'cpi', 'opec', 'expiry', 'earnings', 'cnData', 'policy', 'industry', 'rebalance']

export async function macroCalendarEvents({ db, days = 7, now = Date.now() }) {
  const loDate = new Date(now).toISOString().slice(0, 10)
  const hiDate = new Date(now + days * 86400000).toISOString().slice(0, 10)
  const lo = new Date(`${loDate}T00:00:00Z`)
  const hi = new Date(`${hiDate}T23:59:59Z`)
  const events = []

  // 1) FOMC：公开源 24h 探测优先，失败回退种子
  const liveFomc = await fetchFomcLive()
  for (const e of liveFomc ?? MACRO_SEED.fomc) {
    if (e.date >= loDate && e.date <= hiDate) events.push({ ...e, type: 'fomc', source: 'federalreserve.gov' })
  }
  // 2) CPI + 3) OPEC：种子表（BLS 反爬、OPEC 未公布，见文件头）
  for (const e of MACRO_SEED.cpi) {
    if (e.date >= loDate && e.date <= hiDate) events.push({ ...e, type: 'cpi', source: 'BLS 发布日程' })
  }
  for (const e of MACRO_SEED.opec) {
    if (e.date >= loDate && e.date <= hiDate) events.push({ ...e, type: 'opec', source: 'OPEC（暂定）' })
  }
  // 3b) 产业会议 / 政策窗口 / 指数调仓 / 中国宏观数据：种子表驱动。
  //     来源标注按 basis 分档（official / rule / window），rule 与 window 在标题里如实标注
  //     「（规则推算）」/「（常规窗口）」——日历条读者据此判断该日期有多硬。
  for (const type of ['cnData', 'policy', 'industry', 'rebalance']) {
    for (const e of MACRO_SEED[type] ?? []) {
      if (e.date >= loDate && e.date <= hiDate) {
        const suffix = e.basis === 'rule' ? '（规则推算）' : e.basis === 'window' ? '（常规窗口）' : ''
        // 幂等护栏：标题已带同一 basis 后缀时不再追加（种子标题统一不带后缀；此判断防
        // 「标题里再写一次后缀」导致「（常规窗口）（常规窗口）」回归）。
        const title = suffix && !e.title.endsWith(suffix) ? `${e.title}${suffix}` : e.title
        events.push({ date: e.date, title, type, note: e.note, source: e.basis === 'official' ? '官方日历' : '规则/惯例推算' })
      }
    }
  }
  // 4) 交割日：每月第三个周五（代码计算）
  for (const d of thirdFridays(lo, hi)) {
    events.push({ date: d, title: '股指期货交割日', type: 'expiry', source: '规则日（每月第三个周五）' })
  }
  // 5) 矿商财报日：events 表 srv-cal 日历事实直读（EODHD 注入，origin='calendar'）
  if (db) {
    try {
      const rows = db.prepare(`
        SELECT e.date, e.title, ee.entity_ref AS ticker
        FROM events e
        JOIN event_entities ee ON ee.event_id = e.id AND ee.origin = 'calendar'
        WHERE e.id LIKE 'srv-cal-%earnings-%' AND e.date BETWEEN ? AND ?
        ORDER BY e.date`).all(loDate, hiDate)
      const tickers = [...new Set(rows.map((r) => r.ticker).filter(Boolean))]
      const metaByTicker = new Map()
      if (tickers.length) {
        const ph = tickers.map(() => '?').join(',')
        for (const r of db.prepare(`SELECT ticker, metadata FROM entities WHERE type='company' AND ticker IN (${ph})`).all(...tickers)) {
          metaByTicker.set(r.ticker, r.metadata)
        }
      }
      for (const r of rows) {
        if (!isMinerEntity(metaByTicker.get(r.ticker), r.ticker)) continue
        events.push({ date: r.date, title: r.title, type: 'earnings', ticker: r.ticker, source: 'EODHD 财报日历' })
      }
    } catch (err) {
      console.log(`[macro-cal] 矿商财报日读取失败（非致命，缺席该项）: ${err.message}`)
    }
  }

  // 排序：日期 → 类型优先级；同 (date,title) 去重（公开源与种子表可能重复）
  const seen = new Set()
  events.sort((a, b) => a.date.localeCompare(b.date) || TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type))
  const deduped = events.filter((e) => {
    const k = `${e.date}|${e.title}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  // macro：去掉财报日与交割日——它们是个股/衍生品日历，
  // 不是“政策/供给/地缘”宏观日历。full 模式保留原样。
  const visible = isMacro()
    ? deduped.filter((e) => e.type !== 'earnings' && e.type !== 'expiry')
    : deduped
  return { events: visible, asof: new Date(now).toISOString(), days }
}
