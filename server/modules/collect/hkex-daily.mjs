// 港股资金与筹码层：HKEX 每日市场报告抓取（港股信息补强）
// ════════════════════════════════════════════════════════════════════════════
// 为什么要有这一层：第三方研报对港股这轮「深蹲反弹」的核心论证是**资金与筹码**——
// 沽空比率从 23.85% 的极值回落到 16.94%（空头踩踏）、成交额从 1810 亿缩到 2665 亿再放到
// 2492 亿（缩量观望 → 放量突破）。而站点此前**一条都没有**，模型在「谁在做空、量能是否配合」
// 上完全失明——诊断结论正是它在 9/17 前看涨、9/18 反弹前看跌，两头被打。
//
// 数据源：港交所每日市场报告 `https://www.hkex.com.hk/eng/stat/smstat/dayquot/d{YYMMDD}e.htm`
// ——**官方、免费、无 key**，实测单页 25MB 纯文本（无 <table>，空白对齐）。
// 实测对齐：Today's Turnover 249,214,259,580（=2492.14 亿，与研报逐位一致）；
//   涨跌家数 4770/6100/4914；恒指 25087.75、国企指数 8362.60（与 EODHD 指数日线一致）。
//   沽空段逐股给出「沽空股数/沽空金额/总成交股数/总成交金额」→ 市场级与**个股级**沽空比率。
//
// 纪律：
//   · 解析是**纯函数**（parseHkexDaily），可在离线单测里用样本片段直测，不依赖网络；
//   · 抓取失败/字段缺失一律如实返回 null 或省略字段，**绝不用 0 顶替**（0 与「没有数据」语义不同）；
//   · 25MB 只在**每日维护**抓一次（进程内 12h 缓存 + 落 market_flows 表），绝不进请求路径；
//   · 南向资金（港股通净买入/成交占比）**不在本模块**：实测三个免费源均不可用
//     （东财 kamt 报表字段为 null、新浪 HK_StockConnect 服务失效、HKEX 统计页为 JS 壳），
//     详见 BlueLine-修复实施记录 的「阻塞说明」——不硬接假数据。

const HKEX_HOST = 'https://www.hkex.com.hk'
/** 抓取与解析的单一入口模板（文件名规则：d + YYMMDD + e.htm）。 */
export const HKEX_DAILY_URL = (ymd) => `${HKEX_HOST}/eng/stat/smstat/dayquot/d${ymd}e.htm`

/** 由交易日（YYYY-MM-DD）生成 HKEX 文件名用的 YYMMDD。 */
export function hkexFileStamp(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? ''))
  return m ? `${m[1].slice(2)}${m[2]}${m[3]}` : null
}

const num = (s) => {
  const v = Number(String(s ?? '').replace(/,/g, ''))
  return Number.isFinite(v) ? v : null
}

/**
 * 解析 HKEX 每日市场报告（纯函数，export 供离线单测）。
 * @param {string} html 报告原文（HTML 壳里的纯文本）
 * @returns {{day:string|null, turnover:number|null, adv:number|null, dec:number|null, unchanged:number|null,
 *            shortTurnover:number|null, shortRatio:number|null, hsi:number|null, hscei:number|null,
 *            shortByCode:Record<string,{shortTurnover:number,turnover:number,ratio:number}>, rows:number}}
 *          字段缺失一律 null（不编造）；shortRatio = 沽空金额 / 总成交金额（0~1）。
 */
export function parseHkexDaily(html) {
  const text = String(html ?? '')
  const out = {
    day: null, turnover: null, adv: null, dec: null, unchanged: null,
    shortTurnover: null, shortRatio: null, hsi: null, hscei: null,
    shortByCode: {}, rows: 0,
  }
  if (!text) return out
  // 报告日（页面里出现 "ON 22/09/2026" 形式；取第一个匹配即可）
  const dm = /ON\s+(\d{2})\/(\d{2})\/(\d{4})/.exec(text)
  if (dm) out.day = `${dm[3]}-${dm[2]}-${dm[1]}`

  // ① 市场总览（MARKET HIGHLIGHTS）：成交额 + 涨跌家数
  const tm = /Today's Turnover:\s*\(HK\$\):\s*([\d,]+)/.exec(text)
  if (tm) out.turnover = num(tm[1])
  const am = /Advanced\s*:\s*([\d,]+)\s*Declined\s*:\s*([\d,]+)\s*Unchanged\s*:\s*([\d,]+)/.exec(text)
  if (am) { out.adv = num(am[1]); out.dec = num(am[2]); out.unchanged = num(am[3]) }
  // 指数收盘（同时是 HSCEI 的校验点：与 EODHD 指数日线应一致）
  const hm = /HANG SENG INDEX\s+([\d,\.]+)\s+([\d,\.]+)\s+([\d,\.]+)/.exec(text)
  if (hm) out.hsi = num(hm[2])
  // ⚠ 名称跨行折行（实测「HANG SENG CHINA\r\n ENTERPRISES INDEX」），故用 \s+ 而非空格
  const cm = /HANG SENG CHINA\s+ENTERPRISES INDEX\s+([\d,\.]+)\s+([\d,\.]+)\s+([\d,\.]+)/.exec(text)
  if (cm) out.hscei = num(cm[2])

  // ② 逐股沽空段（SHORT SELLING TURNOVER - DAILY REPORT）
  //    行格式：序号 名称 沽空股数 沽空金额 总成交股数 总成交金额
  const si = text.indexOf('SHORT SELLING TURNOVER - DAILY REPORT')
  if (si >= 0) {
    const tail = text.slice(si)
    const end = tail.indexOf('PREVIOUS DAY', 200) // 下一段标题即本段结束
    const seg = end > 0 ? tail.slice(0, end) : tail
    const ROW = /^\s*(\d{1,4})\s+(.+?)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s*$/gm
    let totalShort = 0
    let totalTurn = 0
    let m
    while ((m = ROW.exec(seg)) !== null) {
      const shortAmt = num(m[4])
      const turnAmt = num(m[6])
      if (shortAmt == null || turnAmt == null) continue
      totalShort += shortAmt
      totalTurn += turnAmt
      out.rows++
      // 个股键：报告给的是**代码**（如 1 / 700 / 9988），与站内 ticker（0700.HK）对齐时补零
      const code = String(m[1]).padStart(4, '0')
      const key = `${code}.HK`
      out.shortByCode[key] = {
        shortTurnover: shortAmt,
        turnover: turnAmt,
        ratio: turnAmt > 0 ? shortAmt / turnAmt : null,
      }
    }
    if (out.rows > 0) {
      out.shortTurnover = totalShort
      // 两个比率口径**必须分开**（实测差异不小，混用会与研报对不上）：
      //   · shortRatio = 沽空金额 / **全市场成交额**（研报口径：9/22 港交所公布沽空 486.21 亿、
      //     主板成交 2492.14 亿 → 19.51%；本函数同日算出 485.97/2492.14 = 19.50% ✓）；
      //   · shortRatioCovered = 沽空金额 / **有沽空数据的股票成交额之和**（剔除不可沽空标的，
      //     同日 21.58%——它是「可沽空池内」的强度，与市场口径不可互换）。
      out.shortRatio = out.turnover != null && out.turnover > 0 ? totalShort / out.turnover : null
      out.shortRatioCovered = totalTurn > 0 ? totalShort / totalTurn : null
    }
  }
  return out
}

// ── 抓取（网络；只在每日维护与显式调用时跑）──────────────────────────────────
const FETCH_TIMEOUT_MS = 60_000

/** 抓取某交易日的 HKEX 报告并解析。失败返回 { ok:false, error }（调用方如实记录，不编数据）。 */
export async function fetchHkexDaily(day) {
  const stamp = hkexFileStamp(day)
  if (!stamp) return { ok: false, error: `非法交易日 ${day}` }
  const url = HKEX_DAILY_URL(stamp)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BlueLine/1.0)' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, url }
    const html = await res.text()
    const parsed = parseHkexDaily(html)
    // 防御：周末/假日页面存在但没有当日成交额（空表）——按「无数据」处理，不留 0
    if (parsed.turnover == null && parsed.rows === 0) return { ok: false, error: '页面无当日数据（非交易日？）', url }
    return { ok: true, url, bytes: html.length, data: { ...parsed, day: parsed.day ?? day } }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err), url }
  }
}

// ── 同步（抓取 → 落库；每日维护与 CLI 共用）────────────────────────────────────
/** 最近 n 个工作日（含今天；升序）。周末跳过——港交所周末无报告（假日由页面自检兜底）。 */
export function recentWeekdays(n, today = new Date()) {
  const out = []
  const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()))
  while (out.length < n) {
    const wd = d.getUTCDay()
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10))
    d.setUTCDate(d.getUTCDate() - 1)
  }
  return out.reverse()
}

/**
 * 补齐最近 maxDays 个交易日的 HKEX 数据（幂等：已有行跳过，force 可重抓）。
 * @returns {Promise<{added:number, skipped:number, failed:Array<{day:string,error:string}>}>}
 */
export async function syncHkexDaily(db, { maxDays = 5, force = false, today = new Date() } = {}) {
  const { writeMarketFlow } = await import('../../shared/db/access.mjs')
  const have = new Set()
  try {
    for (const r of db.prepare(`SELECT day FROM market_flows`).all()) have.add(String(r.day))
  } catch { /* 表缺失按全缺处理（ensureSchemaExtras 会建） */ }
  const res = { added: 0, skipped: 0, failed: [] }
  for (const day of recentWeekdays(maxDays, today)) {
    if (!force && have.has(day)) { res.skipped++; continue }
    const r = await fetchHkexDaily(day)
    if (!r.ok) { res.failed.push({ day, error: r.error }); continue }
    // day 以**报告自述日期**为准（文件名日期可能是「上一交易日」的补发）
    writeMarketFlow(db, r.data.day ?? day, r.data)
    res.added++
  }
  if (res.failed.length) console.log(`[hkex] 同步失败：${res.failed.map((f) => `${f.day}(${f.error})`).join('、')}`)
  // 历史行瘦身（逐股明细只留最新一天）——见 compactMarketFlows 注释（性能事故治本项）
  try { res.compacted = compactMarketFlows(db, { keepDays: 1 }) } catch { res.compacted = 0 }
  // 南向资金并入同日行：与 HKEX 报告两条独立来源，任一方失败不拖累另一方
  try {
    res.southbound = await syncSouthbound(db, { days: Math.max(30, maxDays) })
  } catch (err) {
    res.southbound = { merged: 0, days: 0, error: String(err?.message ?? err) }
  }
  return res
}

// ── 预测注入（港股个股；纯函数 + 读库两段式，零网络）─────────────────────────
/**
 * 港股资金与筹码锚（纯函数，export 供离线单测）：把最近若干日的 HKEX 读数压成一行。
 * 数字口径全部来自港交所报告原文；缺字段整段省略（不用 0 顶替）。
 * @param {Array<{day:string, turnover:number|null, shortRatio:number|null, adv:number|null, dec:number|null}>} rows 升序
 */
export function buildHkFlowPrompt(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.day)
  if (!list.length) return ''
  const last = list[list.length - 1]
  const yi = (v) => (Number.isFinite(v) ? `${(v / 1e8).toFixed(0)} 亿` : '—')
  const pct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—')
  const parts = []
  if (Number.isFinite(last.turnover)) {
    // 成交额对照：与 5 个交易日前比（量能放大/萎缩是「放量突破 / 缩量观望」的判据）
    // 对照日必须是**另一天**（序列只有一天时 ref === last，会算出「较 5 日前 +0%」这种噪音）
    const ref = list.length >= 6 ? list[list.length - 6] : (list[0]?.day !== last.day ? list[0] : null)
    const chg = Number.isFinite(ref?.turnover) && ref.turnover > 0 ? ((last.turnover - ref.turnover) / ref.turnover) * 100 : null
    parts.push(`主板成交额 ${yi(last.turnover)}${chg != null ? `（较 5 日前 ${chg >= 0 ? '+' : ''}${chg.toFixed(0)}%）` : ''}`)
  }
  if (Number.isFinite(last.shortRatio)) {
    const recent = list.slice(-5).filter((r) => Number.isFinite(r.shortRatio))
    const avg = recent.length ? recent.reduce((s, r) => s + r.shortRatio, 0) / recent.length : null
    parts.push(`沽空占成交 ${pct(last.shortRatio)}${avg != null ? `（近 ${recent.length} 日均 ${pct(avg)}）` : ''}`)
  }
  if (Number.isFinite(last.adv) && Number.isFinite(last.dec)) parts.push(`涨/跌家数 ${last.adv}/${last.dec}`)
  // 南向资金（东财，MUTUAL_TYPE=006）：净买入 + **连续同向天数** + 成交占比。
  // 连续天数比单日数值更能说明「定价权」——研报的论证正是「连续 12 个交易日净买入、累计 488.78 亿」。
  if (Number.isFinite(last.sbNetBuy)) {
    let streak = 0
    for (let i = list.length - 1; i >= 0; i--) {
      const v = list[i].sbNetBuy
      if (!Number.isFinite(v) || Math.sign(v) !== Math.sign(last.sbNetBuy) || v === 0) break
      streak++
    }
    const cum = list.slice(-streak).reduce((s, r) => s + (Number.isFinite(r.sbNetBuy) ? r.sbNetBuy : 0), 0)
    parts.push(`南向资金净${last.sbNetBuy >= 0 ? '买入' : '卖出'} ${yi(Math.abs(last.sbNetBuy))}${streak >= 2 ? `（连续 ${streak} 日净${last.sbNetBuy >= 0 ? '买入' : '卖出'}、累计 ${yi(Math.abs(cum))}）` : ''}`)
  }
  if (Number.isFinite(last.sbShare)) parts.push(`南向成交占主板 ${pct(last.sbShare)}`)
  if (!parts.length) return ''
  // 纪律句**按实际有数据的维度自适应**：没注入南向就不要要求模型考虑南向
  //（对不可见的数据下指令，只会诱导它编造）。
  const hasSb = Number.isFinite(last.sbNetBuy) || Number.isFinite(last.sbShare)
  const discipline = hasSb
    ? '港股个股方向必须把上述**量能、沽空与南向**纳入判断——沽空占比高企且成交萎缩时，反弹的持续性存疑（空头未回补）；放量 + 沽空占比回落 + 南向持续净买入三者共振，才是「空头踩踏 + 内资承接」的确认信号；南向持续净卖出则相反。'
    : '港股个股方向必须把上述**量能与沽空**纳入判断——沽空占比高企且成交萎缩时，反弹的持续性存疑（空头未回补）；放量且沽空占比回落，才是空头踩踏式反弹的确认信号。'
  return `\n【港股资金与筹码（港交所每日报告，${last.day}）】${parts.join('；')}。\n方向纪律：${discipline}与你的方向判断相悖时必须说明理由。\n`
}

/** 读最近 days 天的港股资金流（升序）；无数据 → []（调用方静默降级）。 */
export function readHkFlowRows(db, days = 30) {
  try {
    return db.prepare(`SELECT day, payload FROM market_flows ORDER BY day DESC LIMIT ?`).all(Math.max(1, Math.min(120, days)))
      .map((r) => {
        let p = {}
        try { p = JSON.parse(r.payload) ?? {} } catch { p = {} }
        return {
          day: r.day, turnover: p.turnover ?? null, shortRatio: p.shortRatio ?? null, adv: p.adv ?? null, dec: p.dec ?? null,
          // 南向资金：与 HKEX 字段同日合并，缺一方不影响另一方
          sbNetBuy: p.sbNetBuy ?? null, sbTurnover: p.sbTurnover ?? null, sbShare: p.sbShare ?? null,
        }
      })
      .sort((a, b) => a.day.localeCompare(b.day))
  } catch { return [] }
}

// ── 端点载荷缓存（5 分钟）────────────────────────────────────────────────────
// 实测：冷启动首次请求 9.4s（SQLite 页缓存冷 + 逐日 payload 解析），之后 0.03s。
// 日频数据用不着每请求现算，故加进程内缓存（与 sectors/regime 同款纪律）。
let _payloadCache = { at: 0, days: 0, payload: null }

/** 端点用：带 TTL 的载荷（rows 升序 + latest 完整）。db 不可用 → null（调用方报 503）。 */
export function readMarketFlowsCached(db, { days = 30, ttlMs = 5 * 60_000, now = Date.now() } = {}) {
  if (!db) return null
  const n = Math.max(1, Math.min(120, Number(days) || 30))
  if (_payloadCache.payload && _payloadCache.days === n && now - _payloadCache.at < ttlMs) return _payloadCache.payload
  try {
    const rows = readHkFlowRows(db, n)
    let latest = null
    const r = db.prepare(`SELECT day, payload FROM market_flows ORDER BY day DESC LIMIT 1`).get()
    if (r) {
      let p = {}
      try { p = JSON.parse(r.payload) ?? {} } catch { p = {} }
      latest = {
        day: r.day, turnover: p.turnover ?? null, shortTurnover: p.shortTurnover ?? null,
        shortRatio: p.shortRatio ?? null, shortRatioCovered: p.shortRatioCovered ?? null,
        adv: p.adv ?? null, dec: p.dec ?? null, unchanged: p.unchanged ?? null,
        hsi: p.hsi ?? null, hscei: p.hscei ?? null, shortByCode: p.shortByCode ?? {},
        // 南向资金：与 HKEX 字段同日合并；缺则 null（前端整格不渲染）
        sbNetBuy: p.sbNetBuy ?? null, sbTurnover: p.sbTurnover ?? null, sbBuy: p.sbBuy ?? null, sbSell: p.sbSell ?? null, sbShare: p.sbShare ?? null,
      }
    }
    const payload = { rows, latest }
    _payloadCache = { at: now, days: n, payload }
    return payload
  } catch {
    return _payloadCache.payload ?? null
  }
}

/**
 * 历史行瘦身（实测性能事故的治本项）：`shortByCode` 每天 810 条 ≈60KB，
 * 30 天就是 1.8MB 的 TEXT——实测 SQLite 在这批行上落到 `vdbeColumnFromOverflow`（读溢出页），
 * 把 /api/state 拖到 60s、/api/health 超时。
 * **逐股明细只有「最新一日」需要**（面板沽空榜 + 未来个股级注入）；历史行只服务市场级序列
 * （成交额/沽空比率/涨跌家数/南向），故写入新一天后把更早的行压成 market 级。
 * @returns {number} 被压缩的行数
 */
export function compactMarketFlows(db, { keepDays = 1 } = {}) {
  try {
    const days = db.prepare(`SELECT day FROM market_flows ORDER BY day DESC`).all().map((r) => r.day)
    const drop = days.slice(Math.max(1, keepDays))
    let n = 0
    for (const day of drop) {
      const cur = db.prepare(`SELECT payload FROM market_flows WHERE day=?`).get(day)
      if (!cur) continue
      let p = null
      try { p = JSON.parse(cur.payload) } catch { continue }
      if (!p || !p.shortByCode) continue
      delete p.shortByCode
      p.shortByCodeCompacted = true // 读侧据此知道「这天的逐股明细已归档」，不是数据缺失
      db.prepare(`UPDATE market_flows SET payload=? WHERE day=?`).run(JSON.stringify(p), day)
      n++
    }
    return n
  } catch { return 0 }
}

/** 缓存失效（同步新数据后调用）。 */
export function invalidateMarketFlowsCache() {
  _payloadCache = { at: 0, days: 0, payload: null }
}

// ══════════════════════════════════════════════════════════════════════════
// 南向资金（港股通）—— 补记：**此前误判为「无免费源」，实为参数用错**
// ══════════════════════════════════════════════════════════════════════════
// 纠错记录：初次排查用 `RPT_MUTUAL_DEAL_HISTORY` + `MUTUAL_TYPE="003"` 得到全 null，
// 据此下了「免费源不可用」的结论。实际 `003` 是**深股通（北向）**——北向资金自 2024 年起
// 停止实时/每日净额披露，所以恒为 null；**南向是 `MUTUAL_TYPE="006"`**，数据完整（实测 272 页
// 历史、逐日净买额/买入/卖出/成交）。
// 另一处坑：当日快照报表 `RPT_MUTUAL_QUOTA` 的净额在 **quoteColumns**（行情侧字段），
// 不在 columns —— 只用 columns 查也会得到 0。
// 实测对齐（提供的第三方研报逐位一致）：
//   净买入 12,690.64 百万元 = 126.91 亿；成交 110,811.78 百万元 = 1108.12 亿；
//   南向成交/主板成交 = 1108.12/2492.14 = 44.46%（研报「占比攀升至 44.46%」）。
// 单位：接口给的是**百万元**，本模块一律换算成港元（×1e6）再落库，避免下游再猜单位。

/** 南向资金历史（日频）。`MUTUAL_TYPE="006"` = 南向资金合计（沪+深港股通）。 */
export const SOUTHBOUND_URL =
  'https://datacenter-web.eastmoney.com/api/data/v1/get?sortColumns=TRADE_DATE&sortTypes=-1'
  + '&pageSize=1000&pageNumber=1&reportName=RPT_MUTUAL_DEAL_HISTORY&columns=ALL&source=WEB&client=WEB'
  + `&filter=${encodeURIComponent('(MUTUAL_TYPE="006")')}`

/** 百万元 → 港元。接口字段单位为百万元（实测：12690.64 → 126.91 亿）。 */
const MN = 1e6

/**
 * 解析南向资金历史（纯函数，export 供离线单测）。
 * @returns {Array<{day:string, netBuy:number|null, buy:number|null, sell:number|null, turnover:number|null}>} 升序
 */
export function parseSouthbound(payload) {
  const rows = Array.isArray(payload?.result?.data) ? payload.result.data : []
  const out = []
  for (const r of rows) {
    const day = String(r?.TRADE_DATE ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    const mul = (v) => (Number.isFinite(Number(v)) ? Number(v) * MN : null)
    out.push({ day, netBuy: mul(r.NET_DEAL_AMT), buy: mul(r.BUY_AMT), sell: mul(r.SELL_AMT), turnover: mul(r.DEAL_AMT) })
  }
  return out.sort((a, b) => a.day.localeCompare(b.day))
}

/** 抓取南向资金历史（网络；只取第 1 页 = 最近 1000 个交易日，足够）。 */
export async function fetchSouthbound() {
  try {
    const res = await fetch(SOUTHBOUND_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BlueLine/1.0)', Referer: 'https://data.eastmoney.com/' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    const rows = parseSouthbound(await res.json())
    if (!rows.length) return { ok: false, error: '无数据' }
    return { ok: true, rows }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) }
  }
}

/**
 * 把南向资金**合并**进 market_flows 同日行（读-改-写，绝不覆盖 HKEX 字段）。
 * 港股资金面的两个来源（港交所报告 + 东财南向）各管各的字段，缺一方不影响另一方。
 * @returns {Promise<{merged:number, days:number}>}
 */
export async function syncSouthbound(db, { days = 30 } = {}) {
  const { writeMarketFlow } = await import('../../shared/db/access.mjs')
  const r = await fetchSouthbound()
  if (!r.ok) {
    console.log(`[southbound] 拉取失败（非致命，保留已有字段）：${r.error}`)
    return { merged: 0, days: 0 }
  }
  const recent = r.rows.slice(-Math.max(1, days))
  let merged = 0
  for (const row of recent) {
    // 读-改-写：market_flows 里可能已有该日的 HKEX 字段（成交额/沽空…），不能覆盖
    let payload = null
    try {
      const cur = db.prepare(`SELECT payload FROM market_flows WHERE day=?`).get(row.day)
      payload = cur ? JSON.parse(cur.payload) : null
    } catch { payload = null }
    if (!payload) payload = { day: row.day, turnover: null, shortRatio: null, adv: null, dec: null, shortByCode: {} }
    payload.sbNetBuy = row.netBuy
    payload.sbTurnover = row.turnover
    payload.sbBuy = row.buy
    payload.sbSell = row.sell
    // 南向成交 / 主板成交（研报口径 44.46%）；主板成交缺失时留 null（不硬算）
    payload.sbShare = Number.isFinite(payload.turnover) && payload.turnover > 0 && Number.isFinite(row.turnover)
      ? row.turnover / payload.turnover
      : null
    writeMarketFlow(db, row.day, payload)
    merged++
  }
  return { merged, days: recent.length }
}
