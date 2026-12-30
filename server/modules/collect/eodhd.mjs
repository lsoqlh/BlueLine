// BlueLine — EODHD（eodhistoricaldata.com）行情客户端（迁入）。
// 审计依据：（实测样例与坑清单全录）。
//
// 套餐：推断为「All World Extended」$29.99/月——100k calls/天、1200 rpm
//   （响应头 x-ratelimit-limit: 1200 实测；日用量查 /user 的 apiRequests，无日额度头）。
//   ⚠ 商用授权：pricing 页注明付费套餐为 personal use，商用应购 Startups & Enterprise
// Data Solution Plan——接入生产前须与 EODHD 确认商用口径。
// 域名：必须用 eodhistoricaldata.com——api.eodhd.com 的 TLS 证书 SAN 不含该域名，
//   curl 直报证书错误（审计实测，线上集成注意）。
// ticker 映射（站内 Yahoo 式 → EODHD，审计实测）：
//   .SS→.SHG（上交所） / .SZ→.SHE（深交所） / .HK→补零 4 位（700.HK→0700.HK，
//   939.HK 不补零返回 [] 实测）/ .AX→.AU / 其他原样（bare 美股实测可用，.US 直通）。
//   SPOT-* 商品实体 → null（不支持，调用方跳过或走 datapro 兜底）。
// 覆盖（审计实测）：EOD 日线三市场全历史+复权 ✅（1 call/只，含 adjusted_close、
//   交易日 only 无周末污染 bar，datapro 的 parseBarsItem 防污染逻辑不必照搬）；
//   calendar/earnings ✅（report_date/actual/estimate/difference，审计时 403 系套餐
// 未含该端点，实测三市场 200 已开）；real-time 仅 15-20min 延迟快照
//   （跑马灯不迁，维持新浪/东财）；fundamentals/macro 403（不迁）；商品无覆盖（不迁）。
// 自包含叶子模块（模式同 datapro.mjs/quotes.mjs）：不 import 其他 server 模块；
// DB 读写由调用方（market-sync.mjs / scripts/backfill-company-fundamentals.mjs）经
// access.mjs 完成。礼貌限流：进程内最小请求间隔（limits.eodhd.minIntervalMs，
// 默认 50ms）+ 瞬时失败（网络/5xx/429）重试 1 次，404/403 不重试。

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { LIMITS } from '../../shared/limits.mjs'
import { loadEnv } from '../../shared/env.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// 收敛：ESM import 先于 index.mjs 主体的 loadEnv() 执行，模块级 env 读取
// 需要自带加载（loader 单一实现在 env.mjs；已有环境变量不覆盖）。
loadEnv()

const BASE = 'https://eodhistoricaldata.com/api'
export const EODHD_KEY = process.env.EODHD ?? ''
const TIMEOUT_MS = LIMITS.eodhd.timeoutMs
const MIN_INTERVAL_MS = LIMITS.eodhd.minIntervalMs

// ── 进程内礼貌限流 ───────────────────────────────────────────────────────────
// 模块级最小请求间隔：连续请求（含跨 ticker）间至少隔 MIN_INTERVAL_MS（默认 50ms，
// 约 ≤1200 rpm，贴着官方 x-ratelimit-limit 1200 之下；burst 场景另有重试吸收）。
let _lastRequestAt = 0
let _callCount = 0 // 进程内累计调用数（重启清零；日用量真源见下方持久化台账）

// ── 日用量台账───────────────────────────────────
// 此前只有进程累计 _callCount，重启清零，回答不了「目前用了多少」。持久化到
// server/eodhd-usage.json（gitignored，模式同 datapro-usage.json）：按自然日滚动，
// 每次实际 API 请求计数后写穿文件（retries 重试也是真实请求，同样计入）。
// 日额度 100k calls（包月订阅）在 limits.eodhd.dailyCap，仅供展示对照不设硬闸。
// 并发写（cron 进程 + 脚本进程）低频、写失败静默——与 datapro-usage.json 同口径。
// 测试/脚本可用 BLUE_LINE_EODHD_USAGE_FILE 覆盖台账路径，避免隔离回归写真实用量。
const USAGE_FILE = process.env.BLUE_LINE_EODHD_USAGE_FILE ?? join(__dirname, '..', '..', 'eodhd-usage.json')
let usage = { day: '', calls: 0 }
try {
  if (existsSync(USAGE_FILE)) usage = { ...usage, ...JSON.parse(readFileSync(USAGE_FILE, 'utf8')) }
} catch { /* 损坏则从零计 */ }

function usageDay() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' })
}
function usageLoaded() {
  const day = usageDay()
  if (usage.day !== day) usage = { day, calls: 0 }
  return usage
}
/** 日用量台账状态（/api/health 的 eodhd 字段）：callsToday + 日额度 + 进程累计。 */
export function eodhdStatus() {
  const u = usageLoaded()
  return { configured: Boolean(EODHD_KEY), callsToday: u.calls, dailyCap: LIMITS.eodhd.dailyCap, processCumulative: _callCount }
}
function noteEodhdCall() {
  const u = usageLoaded()
  u.calls += 1
  try { writeFileSync(USAGE_FILE, JSON.stringify(u)) } catch { /* 台账写失败不阻断 */ }
}

async function throttle() {
  const wait = _lastRequestAt + MIN_INTERVAL_MS - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  _lastRequestAt = Date.now()
}

export function eodhdCallCount() { return _callCount }

// ── ticker 映射：站内 Yahoo 式 → EODHD ───────────────────────────────────────
export function siteToEod(ticker) {
  const t = String(ticker ?? '').trim().toUpperCase()
  if (!t) return null
  if (t.startsWith('SPOT-')) return null // 商品实体：EODHD 无覆盖（审计）
  if (t.endsWith('.SS')) return `${t.slice(0, -3)}.SHG`
  if (t.endsWith('.SZ')) return `${t.slice(0, -3)}.SHE`
  if (t.endsWith('.HK')) {
    const base = t.slice(0, -3)
    return /^\d{1,4}$/.test(base) ? `${base.padStart(4, '0')}.HK` : t
  }
  if (t.endsWith('.AX')) return `${t.slice(0, -3)}.AU`
  return t
}

/** 指数日线：EODHD 指数代码（如 CSI300.INDX / HSI.INDX）。
 *  code 白名单字符校验（字母/数字/点/连字符，防路径注入）；指数裁决/生成旁路专用
 *  （Yahoo 5y 覆盖不足时兜底——实测 000300.SS 全 range 只回 1 bar，CSI300.INDX 5262 bar）。 */
/**
 * 美债利率（EODHD `/ust/*`，接入）：名义收益率曲线与实际利率（TIPS）。
 *
 * 为什么接：命中率诊断与第三方研报都指向同一个第一性变量——**贴现率**（这轮下跌 = 美联储
 * 9/16 加息 + 10y 破 5% + 美元破 100）。站点此前只有 ^TNX（10 年名义，Yahoo），
 * **短端（2 年，政策路径定价）与实际利率（TIPS，真正的分母）都没有**。
 * 端点（官方 OpenAPI「US Treasury」类）：`/ust/yield-rates`（曲线）、`/ust/real-yield-rates`
 * （实际利率）。返回长表 `[{date, tenor, rate}]`，tenor ∈ 1M/3M/6M/1Y/2Y/3Y/5Y/7Y/10Y/20Y/30Y
 * （实际利率只有 5Y 及以上——TIPS 无短端发行）。
 * @param {'nominal'|'real'} kind
 * @returns {Promise<{ok:boolean, rows?:Array<{date:string,tenor:string,rate:number}>, error?:string}>}
 */
export async function fetchUstRates(kind = 'real', { from, to } = {}) {
  const ep = kind === 'nominal' ? 'yield-rates' : 'real-yield-rates'
  const q = `${from ? `&from=${String(from).slice(0, 10)}` : ''}${to ? `&to=${String(to).slice(0, 10)}` : ''}`
  const r = await eodGet(`/ust/${ep}?${q}`)
  if (!r.ok) return r
  const arr = Array.isArray(r.json?.data) ? r.json.data : []
  const rows = []
  for (const x of arr) {
    const date = String(x?.date ?? '').slice(0, 10)
    const rate = Number(x?.rate)
    const tenor = String(x?.tenor ?? '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(rate) || !tenor) continue
    rows.push({ date, tenor, rate })
  }
  if (!rows.length) return { ok: false, code: 'NOT_FOUND', error: `EODHD ${ep} 无数据` }
  return { ok: true, rows }
}

export async function fetchEodIndexBars(code, { from, to } = {}) {
  const c = String(code ?? '').trim().toUpperCase()
  if (!/^[A-Z0-9.-]{3,24}$/.test(c)) return { ok: false, code: 'BAD_CODE', error: `非法指数代码（${code}）` }
  const params = `period=d${from ? `&from=${String(from).slice(0, 10)}` : ''}${to ? `&to=${String(to).slice(0, 10)}` : ''}`
  const r = await eodGet(`/eod/${c}?${params}`)
  if (!r.ok) return r
  const arr = Array.isArray(r.json) ? r.json : []
  if (!arr.length) return { ok: false, code: 'NOT_FOUND', error: `EODHD 指数 ${c} 无日线` }
  const bars = []
  for (const b of arr) {
    const date = String(b?.date ?? '').slice(0, 10)
    const close = Number(b?.close)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close) || close <= 0) continue
    bars.push({
      date,
      open: Number.isFinite(Number(b?.open)) ? Number(b?.open) : null,
      high: Number.isFinite(Number(b?.high)) ? Number(b?.high) : null,
      low: Number.isFinite(Number(b?.low)) ? Number(b?.low) : null,
      close,
      volume: Number.isFinite(Number(b?.volume)) ? Number(b?.volume) : null,
      adjustedClose: null, // 指数无复权概念（与 Yahoo 指数 bars 同口径）
    })
  }
  return bars.length ? { ok: true, bars } : { ok: false, code: 'NOT_FOUND', error: `EODHD 指数 ${c} 无有效日线` }
}

// ── 底层 GET：格式化返回 + 超时 + 限流 + 瞬时失败重试 ────────────────────────
// 404/403 业务性失败不重试；网络错误/5xx/429 重试 retries 次（300ms 起步退避）。
// 永不抛异常：{ ok:false, code, error } 交给调用方按 code 分类（NOT_FOUND 单票兜底、
// 其余整批降级 datapro——见 market-sync.mjs）。
async function eodGet(path, { signal } = {}) {
  if (!EODHD_KEY) return { ok: false, code: 'NO_KEY', error: 'EODHD key 未配置' }
  const url = `${BASE}${path}${path.includes('?') ? '&' : '?'}api_token=${EODHD_KEY}&fmt=json`
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) return { ok: false, code: 'ABORTED', error: 'request aborted' }
    await throttle()
    if (signal?.aborted) return { ok: false, code: 'ABORTED', error: 'request aborted' }
    _callCount++
    noteEodhdCall()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    const fetchSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
    try {
      const res = await fetch(url, { signal: fetchSignal })
      if (res.status === 404) return { ok: false, code: 'NOT_FOUND', error: 'EODHD ticker not found' }
      if (res.status === 403) return { ok: false, code: 'FORBIDDEN', error: 'EODHD 套餐不含该端点' }
      if (!res.ok) {
        if (attempt < LIMITS.eodhd.retries && (res.status >= 500 || res.status === 429)) {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
          continue
        }
        return { ok: false, code: `HTTP_${res.status}`, error: `EODHD HTTP ${res.status}` }
      }
      try {
        return { ok: true, status: res.status, json: await res.json() }
      } catch {
        return { ok: false, code: 'BAD_JSON', error: 'EODHD 响应非 JSON' }
      }
    } catch (err) {
      if (signal?.aborted) return { ok: false, code: 'ABORTED', error: 'request aborted' }
      if (attempt < LIMITS.eodhd.retries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
        continue
      }
      return { ok: false, code: 'NETWORK', error: String(err?.message ?? err).slice(0, 120) }
    } finally {
      clearTimeout(timer)
    }
  }
}

// ── EOD 日线 ─────────────────────────────────────────────────────────────────
// 站内 bar 形状 {date, open, high, low, close, volume, adjustedClose}：
//   - EODHD 返回交易日 only（无周末污染 bar，无需 datapro 的防污染拦截）；
//   - adjusted_close 复权价随 bar 保留（总回报序列可直接算，替代 Yahoo adjClose）；
//   - 无 amount 成交额字段（datapro 有）——snapshot 侧省略，前端已容错（审计实测）。
// from/to 不传 = 上市以来全历史（BHP.AU 实测 9893 bar，调用方须自行截断）。
// 404 或空数组 → { ok:false, code:'NOT_FOUND' }（退市票 CIV.AU 实测 404；939.HK
// 不补零实测 200+[]，映射层已补零规避，此处空数组仍按 NOT_FOUND 走单票兜底）。
export async function fetchEodBars(ticker, { from, to, signal } = {}) {
  const code = siteToEod(ticker)
  if (!code) return { ok: false, code: 'UNSUPPORTED', error: `ticker 不支持（${ticker}）` }
  const params = `period=d${from ? `&from=${String(from).slice(0, 10)}` : ''}${to ? `&to=${String(to).slice(0, 10)}` : ''}`
  const r = await eodGet(`/eod/${code}?${params}`, { signal })
  if (!r.ok) return r
  const arr = Array.isArray(r.json) ? r.json : []
  if (!arr.length) return { ok: false, code: 'NOT_FOUND', error: 'EODHD 无日线数据' }
  const bars = []
  for (const b of arr) {
    const date = String(b?.date ?? '').slice(0, 10)
    const close = Number(b?.close)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close) || close <= 0) continue // 脏 bar 不积入历史（与 datapro 同口径）
    const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
    bars.push({
      date,
      open: numOrNull(b.open),
      high: numOrNull(b.high),
      low: numOrNull(b.low),
      close,
      volume: numOrNull(b.volume),
      adjustedClose: numOrNull(b.adjusted_close),
    })
  }
  return bars.length ? { ok: true, bars } : { ok: false, code: 'NOT_FOUND', error: 'EODHD 无有效日线数据' }
}

// ── 快照：latest bar 收盘价化（口径：快照 = 最新 EOD bar 的 close）────
// 内部拉最近 16 日 bars（1 call，含 d-1 close 供 changePct 计算）；bars 一并返回，
// 供 market-sync 每日 mergeBars 累积历史（1 call 同时覆盖快照 + 历史，不重复计费）。
// 返回 { ok:true, price, asof, prevClose, changePct, bars } | { ok:false, code, error }
export async function fetchEodSnapshot(ticker, { signal } = {}) {
  const from = new Date(Date.now() - 16 * 24 * 3600_000).toISOString().slice(0, 10)
  const r = await fetchEodBars(ticker, { from, signal })
  if (!r.ok) return r
  const last = r.bars.at(-1)
  const prev = r.bars.length > 1 ? r.bars.at(-2) : null
  return {
    ok: true,
    price: last.close,
    asof: last.date,
    prevClose: prev ? prev.close : null,
    changePct: prev && prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : null,
    bars: r.bars,
  }
}

// ── 交易所证券列表（含退市集，退市核查主源）──────────────────────
// /exchange-symbol-list/{EXCHANGE}?delisted=true → 只含该交易所「已退市」证券；
// 官方文档（exchanges-api-list-of-tickers-and-trading-hours）：delisted=1 是
// 「replace 而非 extend」——与默认 active 集合完全互斥（实测 US: active 51067 条
// vs delisted 59925 条，0 重叠；delisted=true 与 =1 同语义）。实测：
// US/AU/HK/SHG/SHE 五市场 delisted=true 全 200；AU 2033 / HK 800 / SHG 153 / SHE 174
// （其余为证券型）。1 call/市场；US 集合 ~8.5MB（响应含数千 OTC/基金，调用方须按
// Type 过滤 Common Stock 等）。⚠ 覆盖不全已知：CIV.AX（人工核实 2025 退市）不在 AU
// delisted 集——「出现在名单」是退市充分证据，「不在名单」不是上市证据。
// 返回 { ok:true, tickers:[{code,name,exchange,type,isin}] } | { ok:false, code, error }
export async function fetchDelistedTickers(exchange) {
  const e = String(exchange ?? '').trim().toUpperCase()
  if (!/^[A-Z0-9]{2,10}$/.test(e)) return { ok: false, code: 'BAD_EXCHANGE', error: `非法交易所代码（${exchange ?? ''}）` }
  const r = await eodGet(`/exchange-symbol-list/${e}?delisted=true`)
  if (!r.ok) return r
  const arr = Array.isArray(r.json) ? r.json : []
  if (!arr.length) return { ok: false, code: 'NOT_FOUND', error: `EODHD ${e} 退市名单为空` }
  return {
    ok: true,
    tickers: arr.map((x) => ({
      code: String(x?.Code ?? '').toUpperCase(),
      name: x?.Name != null ? String(x.Name) : null,
      exchange: x?.Exchange != null ? String(x.Exchange) : null,
      type: x?.Type != null ? String(x.Type) : null,
      isin: x?.Isin != null ? String(x.Isin) : null,
    })),
  }
}

// ── 财报日历 ─────────────────────────────────────────────────────────────────
// /calendar/earnings?symbols= → 报告日 + 实际/预估 EPS + surprise。
// 实测：三市场 200 可用；A股有季度历史（600519.SHG 2025-2026 全季）、
// 港股/ASX 未来报告日（0700.HK 、BHP.AU ）。
// 归一为 { reportDate, periodEnd, actual, estimate, difference, percent, beforeAfterMarket }
// 列表（report_date 是公告日，date 是财季截止日——预测注入要的是公告日）。
export async function fetchEarningsCalendar(ticker, { from, to } = {}) {
  const code = siteToEod(ticker)
  if (!code) return { ok: false, code: 'UNSUPPORTED', error: `ticker 不支持（${ticker}）` }
  const now = new Date()
  const fmt = (d) => d.toISOString().slice(0, 10)
  // 默认窗口：前 120 天（历史参考）+ 后 210 天（未来财报日；BHP.AU 实测下次公告日
  // 可远至 ~174 天——公司提前多季度宣布，150 天会漏）
  const fromStr = String(from ?? fmt(new Date(now.getTime() - 120 * 86400000))).slice(0, 10)
  const toStr = String(to ?? fmt(new Date(now.getTime() + 210 * 86400000))).slice(0, 10)
  const r = await eodGet(`/calendar/earnings?symbols=${code}&from=${fromStr}&to=${toStr}`)
  if (!r.ok) return r
  const list = Array.isArray(r.json?.earnings) ? r.json.earnings : []
  const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
  const earnings = list
    .filter((it) => it?.report_date && /^\d{4}-\d{2}-\d{2}$/.test(String(it.report_date).slice(0, 10)))
    .map((it) => ({
      reportDate: String(it.report_date).slice(0, 10),
      periodEnd: it.date ? String(it.date).slice(0, 10) : null,
      actual: numOrNull(it.actual),
      estimate: numOrNull(it.estimate),
      difference: numOrNull(it.difference),
      percent: numOrNull(it.percent),
      beforeAfterMarket: it.before_after_market ?? null,
    }))
  return { ok: true, earnings }
}

// 从财报日历列表取「下次财报日」：最早未来 reportDate；全部已过期则取最后一条
// （历史参考）——与 quotes.mjs 的 Yahoo calendarEvents 取数口径一致（预测注入层
// 会再校验日期未过期才引用）。
export function nextEarningsDate(earnings, todayStr = new Date().toISOString().slice(0, 10)) {
  const dates = (earnings ?? []).map((e) => e.reportDate).filter(Boolean)
  return dates.find((d) => d >= todayStr) ?? dates.at(-1) ?? null
}

// ── 新闻 ───────────────────────────────────────────────────────────────────
// /news?s=CODE&from=&to=&limit=&offset=：英文聚合新闻（GuruFocus/SeekingAlpha 系）。
// 实测：1810.HK 50 条回溯 ~2 个月；600519.SHG 6 年
// 仅 43 条（A股稀疏，如实预期不强求）；BHP.AU 有覆盖（5 条覆盖 →08-18）。
// limit 最大 1000 + offset 分页；docs 计费 5 calls/请求 + 5/ticker（≈10 calls/只，
// 日配额 100k 的 ~0.01%）。返回原始条目（date 为 ISO 8601 含时区；字段
// date/title/content/link/symbols/tags/sentiment），文章形状适配由调用方
// （retrieval.mjs）完成。
export async function fetchEodNews(ticker, { from, to, limit = 50, offset = 0 } = {}) {
  const code = siteToEod(ticker)
  if (!code) return { ok: false, code: 'UNSUPPORTED', error: `ticker 不支持（${ticker}）` }
  const params = `s=${encodeURIComponent(code)}`
    + (from ? `&from=${String(from).slice(0, 10)}` : '')
    + (to ? `&to=${String(to).slice(0, 10)}` : '')
    + `&limit=${Math.max(1, Math.min(1000, Number(limit) || 50))}`
    + (offset ? `&offset=${Math.max(0, Number(offset) || 0)}` : '')
  const r = await eodGet(`/news?${params}`)
  if (!r.ok) return r
  return { ok: true, items: Array.isArray(r.json) ? r.json : [] }
}

// ── 分析师一致预期（calendar/trends，盈利趋势注入预测）─────────────────
// 归一为 { date, period, estimateAvg, estimateLow, estimateHigh, growth, analysts }[]。
// 实测（.AX→.AU映射后）：BHP.AU / RIO.AX / PLS.AX / MIN.AX / SYD.AX /
// 600519.SS / 0700.HK / 6680.HK 全部有数据（40-67 条）；退市票（CIV.AX）返回空。
// 404/403/网络失败一律 { ok:true, items:[] } 静默降级——调用方（预测 prompt 注入）
// 无数据不注入即可，数据源缺失不该阻塞预测生成。period 为相对期（0q/+1q/0y/+1y），
// date 是财期截止日（BHP 两条 +1y 分属 FY2027/FY2028，调用方按 date>=今天取未来 1-2 期）。
export async function fetchEarningsTrends(ticker) {
  const code = siteToEod(ticker)
  if (!code) return { ok: false, code: 'UNSUPPORTED', error: `ticker 不支持（${ticker}）` }
  const r = await eodGet(`/calendar/trends?symbols=${code}`)
  if (!r.ok) return { ok: true, items: [] } // 无覆盖/套餐缺端点：静默降级，不阻塞
  const flat = Array.isArray(r.json?.trends) ? r.json.trends.flat().filter(Boolean) : []
  const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
  const items = flat
    .filter((it) => it?.date && /^\d{4}-\d{2}-\d{2}$/.test(String(it.date).slice(0, 10)))
    .map((it) => ({
      date: String(it.date).slice(0, 10),
      period: String(it?.period ?? ''),
      estimateAvg: numOrNull(it.earningsEstimateAvg),
      estimateLow: numOrNull(it.earningsEstimateLow),
      estimateHigh: numOrNull(it.earningsEstimateHigh),
      // growth 与 earningsEstimateGrowth 实测同值（BHP 均为 -0.0026），取 growth 兜底后者
      growth: numOrNull(it.growth ?? it.earningsEstimateGrowth),
      analysts: numOrNull(it.earningsEstimateNumberOfAnalysts),
    }))
  return { ok: true, items }
}

// ── 全市场涨幅榜（screener，市场扫描）───────────────────────────────────
// 参数实测：filters=[["exchange","=","AU"|"SHG"|"SHE"]]（数组 JSON，
// 多 filter 为 AND 语义——「沪+深」不可一次取，须分两次调用合并）；
// sort=refund_1d_p.desc（dot 记法，无 sort 时 422）；limit ≤100；screener 只覆盖
// 最近交易日（docs 明确，last_day_data_date 即数据日）。
// 港股无覆盖：EODHD 交易所清单无港交所（实测 exchange=HK/HKEX/XHKG/HKSE 恒空，
// 0700.HK 只出现在 US OTC / Frankfurt 行）——调用方对 hk 应跳过上游直接降级。
// 反向映射（screener code 为裸代码）：SHG→.SS、SHE→.SZ、AU→.AX（HK 不适用）。
// 归一为 { ticker(站内 Yahoo 式), name, changePct, close, lastDate, marketCap }[]；
// 按 changePct 降序（服务端已排，本地兜底重排）；changePct 缺失的行丢弃（涨幅榜
// 无涨幅无意义）。403/网络失败 → { ok:false }，调用方回退站内快照排序。
const SCREENER_SITE_SUFFIX = { SHG: '.SS', SHE: '.SZ', AU: '.AX', HK: '.HK' }

export function eodScreenerToSite(code, exchange) {
  const c = String(code ?? '').trim()
  if (!c || !SCREENER_SITE_SUFFIX[exchange]) return null
  if (/\./.test(c)) return c.toUpperCase() // 已带后缀（防御，实测均为裸代码）
  if (exchange === 'HK') return `${c.padStart(4, '0')}.HK`
  return `${c}${SCREENER_SITE_SUFFIX[exchange]}`
}

export async function fetchScreener(exchangeCode, { limit = 30 } = {}) {
  const ex = String(exchangeCode ?? '').toUpperCase()
  if (!SCREENER_SITE_SUFFIX[ex]) return { ok: false, code: 'UNSUPPORTED', error: `交易所不支持（${exchangeCode}）` }
  const lim = Math.max(1, Math.min(100, Number(limit) || 30))
  const params = `filters=${encodeURIComponent(JSON.stringify([['exchange', '=', ex]]))}`
    + `&sort=${encodeURIComponent('refund_1d_p.desc')}&limit=${lim}`
  const r = await eodGet(`/screener?${params}`)
  if (!r.ok) return r
  const rows = Array.isArray(r.json?.data) ? r.json.data : []
  const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
  const items = []
  for (const it of rows) {
    const ticker = eodScreenerToSite(it?.code, ex)
    const changePct = numOrNull(it?.refund_1d_p)
    if (!ticker || changePct == null) continue
    items.push({
      ticker,
      name: String(it?.name ?? '').trim() || null,
      changePct,
      close: numOrNull(it?.adjusted_close),
      lastDate: it?.last_day_data_date ? String(it.last_day_data_date).slice(0, 10) : null,
      marketCap: numOrNull(it?.market_capitalization),
    })
  }
  // 服务端已按 refund_1d_p.desc 排，本地兜底重排（合并多交易所时依赖此序）
  items.sort((a, b) => b.changePct - a.changePct)
  return { ok: true, items }
}

// ── 分红 / 拆股（审计实测 /div/ 与 /splits/ 可用）─────────────
// /div/ 返回历史 + 已宣布未来分红（含除净日/ex-div date、派息值、币种）；/splits/
// 返回拆股记录（date/type/split）。归一形状供裁决复权口径与时间线注入调用方使用。
// 404/空 → { ok:false, code:'NOT_FOUND' }（无记录是常态，调用方按空处理不告警）。
export async function fetchDividends(ticker) {
  const code = siteToEod(ticker)
  if (!code) return { ok: false, code: 'UNSUPPORTED', error: `ticker 不支持（${ticker}）` }
  const r = await eodGet(`/div/${code}`)
  if (!r.ok) return r
  const arr = Array.isArray(r.json) ? r.json : []
  const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
  const dividends = arr
    .filter((d) => d?.date && /^\d{4}-\d{2}-\d{2}$/.test(String(d.date).slice(0, 10)))
    .map((d) => ({
      exDate: String(d.date).slice(0, 10),
      declarationDate: d.declarationDate ? String(d.declarationDate).slice(0, 10) : null,
      recordDate: d.recordDate ? String(d.recordDate).slice(0, 10) : null,
      paymentDate: d.paymentDate ? String(d.paymentDate).slice(0, 10) : null,
      period: d.period ? String(d.period).slice(0, 20) : null,
      value: numOrNull(d.value),
      unadjustedValue: numOrNull(d.unadjustedValue),
      currency: d.currency ? String(d.currency).slice(0, 8) : null,
    }))
  return { ok: true, dividends }
}

// ── 公司 logo（EODHD增量A件）───────────────────────────
// /api/logo/{code} 需套餐外权限（实测 403 Forbidden）；官方公共图床
// eodhd.com/img/logos/{EXCHANGE}/{SYMBOL}.png 免 key 免计费（实测 SHG/SHE/AU/HK
// 200x200 PNG 全通、US 部分覆盖；AAPL.US 404、MSFT 200 但 775B 疑似占位图）。
// 零 API 计费（不算 100k 日额度），404 静默由调用方负缓存。
// 站内 Yahoo 式后缀 → 图床文件夹（实测：SHG/600519、SHE/000001、AU/BHP、HK/0700
// 全通；HK 需补零 4 位——与 siteToEod 同口径）。
const LOGO_EXCHANGE_BY_SUFFIX = { SS: 'SHG', SZ: 'SHE', HK: 'HK', AX: 'AU', US: 'US' }

export function logoUrlFor(ticker) {
  const t = String(ticker ?? '').trim().toUpperCase()
  if (!t || t.startsWith('SPOT-')) return null
  const m = /^(.*)\.(SS|SZ|HK|AX|US)$/.exec(t)
  if (m) {
    const sym = m[1]
    if (!sym) return null
    // HK：图床需 4 位补零代码（0700.png 实测 200；与 siteToEod 补零同口径）
    const cdnsym = m[2] === 'HK' && /^\d{1,4}$/.test(sym) ? sym.padStart(4, '0') : sym
    return `https://eodhd.com/img/logos/${LOGO_EXCHANGE_BY_SUFFIX[m[2]]}/${encodeURIComponent(cdnsym)}.png`
  }
  if (/^[A-Z0-9.^=-]{1,16}$/.test(t)) return `https://eodhd.com/img/logos/US/${encodeURIComponent(t)}.png` // bare 美股
  return null
}

export async function fetchLogo(ticker) {
  const url = logoUrlFor(ticker)
  if (!url) return { ok: false, code: 'UNSUPPORTED', error: `ticker 不支持（${ticker}）` }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    if (res.status === 404) return { ok: false, code: 'NOT_FOUND', error: 'logo not found' }
    if (!res.ok) return { ok: false, code: `HTTP_${res.status}`, error: `EODHD logo HTTP ${res.status}` }
    return { ok: true, buffer: Buffer.from(await res.arrayBuffer()) }
  } catch (err) {
    return { ok: false, code: 'NETWORK', error: String(err?.message ?? err).slice(0, 120) }
  } finally { clearTimeout(timer) }
}

// ── 未来日历（EODHD增量B件）─────────────────────────────
// /calendar/upcoming-* 端点不存在（API 只支持 ipos/earnings/trends/splits，实测
// 「Type not found」）；用三端点替代并实测批量能力：
//   earnings:  /calendar/earnings?symbols=csv —— 逗号批量可用（40 只实测 OK，
//      本实现 30 只/批留余量）；个别「毒票」会让整批 404（RIO.AX 实测——映射层
//      .AX→.AU 已规避，防御性失败降级逐只重试隔离毒票）。from/to 必传（不传默认
//      窗口实测为空）。
//   dividends: /calendar/dividends?filter[symbol]=X —— 不支持逗号多只（实测
//      BHP.AU,RIO.AX 合查 total=0），必须逐只；条目只含 {date, symbol}（无金额，
//      金额走 /div/ 的 fetchDividends）。date_from/date_to 可查未来已宣布除净日。
//   splits:    /calendar/splits?from=&to= 全市场窗口 1 call（60 天实测 472 条），
//      调用方按 tracked 代码集过滤；symbols= 参数不支持逗号（实测逗号被吞并成
//      600519.SHG0700.HK 判无数据）。
// 归一口径与 /div/ /splits/ 既有函数一致：日期字符串校验、脏行丢弃、永抛异常由
// eodGet 兜底（{ ok:false, code, error } 交调用方）。

// 批量财报日历：站内 tickers → EODHD 批量查询（30 只/批），返回窗口内全部条目
// （含历史窗口条目，未来过滤由调用方做）。毒票（单只导致整）降级逐只隔离。
// 返回 { ok:true, entries: [{ ticker(站内), reportDate, periodEnd, estimate }] }
export async function fetchUpcomingEarningsBatch(siteTickers, { from, to } = {}) {
  const now = new Date()
  const fmt = (d) => d.toISOString().slice(0, 10)
  const fromStr = String(from ?? fmt(new Date(now.getTime() - 30 * 86400000))).slice(0, 10)
  const toStr = String(to ?? fmt(new Date(now.getTime() + 90 * 86400000))).slice(0, 10)
  const pairs = []
  for (const t of siteTickers) {
    const code = siteToEod(t)
    if (code) pairs.push({ ticker: String(t).toUpperCase(), code })
  }
  const entries = []
  const chunkSize = 30
  const query = async (chunk) => {
    const r = await eodGet(`/calendar/earnings?symbols=${chunk.map((p) => p.code).join(',')}&from=${fromStr}&to=${toStr}`)
    if (r.ok) {
      const list = Array.isArray(r.json?.earnings) ? r.json.earnings : []
      const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
      const byCode = new Map(chunk.map((p) => [p.code, p.ticker]))
      for (const it of list) {
        const ticker = byCode.get(String(it?.code ?? ''))
        if (!ticker || !it?.report_date) continue
        const d = String(it.report_date).slice(0, 10)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue
        entries.push({ ticker, reportDate: d, periodEnd: it.date ? String(it.date).slice(0, 10) : null, estimate: numOrNull(it.estimate) })
      }
    } else if (chunk.length > 1) {
      // 整批失败（毒票 404 或上游 5xx）：逐只隔离重试，毒票静默丢弃
      for (const p of chunk) await query([p])
    }
  }
  for (let i = 0; i < pairs.length; i += chunkSize) await query(pairs.slice(i, i + chunkSize))
  return { ok: true, entries }
}

// 逐只分红日历：站内 ticker → 窗口内除净日列表（/calendar/dividends 只返回日期，
// 无金额——金额版走 fetchDividends）。返回 { ok:true, dates:['YYYY-MM-DD'] }。
export async function fetchUpcomingDividends(ticker, { from, to } = {}) {
  const code = siteToEod(ticker)
  if (!code) return { ok: false, code: 'UNSUPPORTED', error: `ticker 不支持（${ticker}）` }
  const now = new Date()
  const fmt = (d) => d.toISOString().slice(0, 10)
  const fromStr = String(from ?? fmt(now)).slice(0, 10)
  const toStr = String(to ?? fmt(new Date(now.getTime() + 90 * 86400000))).slice(0, 10)
  const q = `filter${encodeURIComponent('[symbol]')}=${code}`
    + `&filter${encodeURIComponent('[date_from]')}=${fromStr}`
    + `&filter${encodeURIComponent('[date_to]')}=${toStr}`
  const r = await eodGet(`/calendar/dividends?${q}`)
  if (!r.ok) return r
  const dates = (Array.isArray(r.json?.data) ? r.json.data : [])
    .map((it) => String(it?.date ?? '').slice(0, 10))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
  return { ok: true, dates }
}

// 全市场拆股窗口（1 call）：codeMap（EODHD 代码 → 站内 ticker）非空时只保留
// tracked 代码集内的条目。返回 { ok:true, items: [{ ticker, date, ratio, type }] }。
export async function fetchSplitsWindow({ from, to } = {}, codeMap = null) {
  const now = new Date()
  const fmt = (d) => d.toISOString().slice(0, 10)
  const fromStr = String(from ?? fmt(now)).slice(0, 10)
  const toStr = String(to ?? fmt(new Date(now.getTime() + 60 * 86400000))).slice(0, 10)
  const r = await eodGet(`/calendar/splits?from=${fromStr}&to=${toStr}`)
  if (!r.ok) return r
  const items = []
  for (const s of Array.isArray(r.json?.splits) ? r.json.splits : []) {
    const code = String(s?.code ?? '')
    const date = String(s?.split_date ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    if (codeMap && !codeMap.has(code)) continue
    const oldS = Number(s?.old_shares)
    const newS = Number(s?.new_shares)
    const ratio = Number.isFinite(oldS) && Number.isFinite(newS) && oldS > 0 && newS > 0 ? `${oldS}:${newS}` : null
    if (!ratio) continue
    items.push({ ticker: codeMap ? codeMap.get(code) : null, code, date, ratio, type: s?.type ? String(s.type).slice(0, 20) : null })
  }
  return { ok: true, items }
}

// ── 交易所详情/节假日（EODHD增量C件）───────────────────
// /exchange-details/{CODE}（SHG/SHE/HK/AU 实测 200）：默认窗口返回 ~1 年节假日
// （ExchangeHolidays 对象，Type=official/非官方混存——当日休市即跳过 live 拉取，
// 全收）。坑：传 from/to 参数实测会让 SHG 返回空 holidays（参数口径怪癖），
// 故不传窗口、客户端自行过滤。归一 holidays 为 'YYYY-MM-DD' 数组（升序去重）。
export async function fetchExchangeDetails(exchangeCode) {
  const code = String(exchangeCode ?? '').trim().toUpperCase()
  if (!/^[A-Z]{2,8}$/.test(code)) return { ok: false, code: 'UNSUPPORTED', error: `交易所代码不支持（${exchangeCode}）` }
  const r = await eodGet(`/exchange-details/${code}`)
  if (!r.ok) return r
  const j = r.json ?? {}
  const dates = new Set()
  for (const h of Object.values(j.ExchangeHolidays ?? {})) {
    const d = String(h?.Date ?? '').slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) dates.add(d)
  }
  return {
    ok: true,
    name: String(j.Name ?? ''),
    timezone: j.Timezone ? String(j.Timezone) : null,
    isOpen: Boolean(j.isOpen),
    holidays: [...dates].sort(),
  }
}
