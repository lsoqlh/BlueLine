// 今日市场环境（regime board）—— 宏观内容补强 ②③
// ════════════════════════════════════════════════════════════════════════════
// 为什么要有这一块：命中率诊断的结论是「模型看不见分母端」——这轮下跌的第一性变量是
// **贴现率冲击**（美联储 9/16 加息 25bp、10y 破 5%、美元破 100），而站点此前：
//   · 利率/债券：**零数据源**（全库无任何收益率序列）；
//   · 汇率：只有跑马灯的实时报价（CNH=X / DX-Y.NYB），**没有日线、没有专题、没进预测**。
// 本模块把「利率 → 美元/汇率 → 商品 → 风险偏好」四条腿做成**每天一句话的环境读数**，
// 同一批序列同时供预测 prompt（商品锚之外，利率/汇率由此可接）与读者界面使用。
//
// 数据源与量纲（现状，EODHD优先 + Yahoo回落）：
//   利率      EODHD `/ust/*` 长表：美债 10Y/2Y 名义 + 10Y TIPS 实际利率（无 Yahoo 回落）
//             → 变化用**绝对百分点**（d5Kind='abs'）
//   DX-Y.NYB  美元指数（EODHD 无覆盖，仅 Yahoo）/ CNH=X 美元兑离岸人民币（EODHD USDCNH.FOREX
//             优先）/ JPY=X 美元兑日元（EODHD USDJPY.FOREX 优先）→ 百分比变化
//   ^HSI / 000300.SS / ^GSPC  风险偏好三指数（EODHD 优先 + Yahoo 回落 + 站内 pf_benchmark_bars 兜底）
//             → 百分比变化
//   SPOT-*    商品现货日频（commodity_market，站内既有旁路表；金/铜/锂/油四品种，银缺席）
//
// 纪律：
//   · `stance` 是**对风险资产的含义**（紧/松），由 direction × 该资产的传导符号决定，
//     纯代码判定、不猜、不含建议措辞；
// · meta.coverage 是**静态集成状态**（该行配置了数据源序列即true）；本轮取数失败
//     → 该行 items 为空 + meta.note 如实列明，绝不用 0 或空值冒充；
//   · 零新增付费源、零 LLM；UST 模块缓存成功 6h/失败 5min，本模块载荷缓存 5 分钟。

import { readCommodityMarket } from '../../shared/db/access.mjs'
import { trendOfBars } from '../process/market-trend.mjs'
import { fetchUstRates, fetchEodIndexBars } from './eodhd.mjs'
import { LIMITS } from '../../shared/limits.mjs'

/** 中枢以外视为有方向的带宽：利率 0.05 个百分点、价格 0.5%。 */
export const STANCE_BAND = { abs: 0.05, pct: 0.5 }

/**
 * 行情序列单一真源（行 → 序列元信息）。
 * `stanceUp/stanceDown` = 该序列**上行/下行对风险资产的含义**（tightening=偏紧）。
 */
// 取数路由（加固）：**EODHD 优先**，Yahoo 只作回落。原因：实测 Yahoo 对本机
// 返回 **429 限流**（ticker 条 60s 轮询 + 指数日线共用同一个源），一旦限流整行数据全空；
// 而 EODHD 是本站已订阅的付费源（100k calls/天，实测无 429）。符号全部实测可用：
// USDCNH.FOREX 6.6964 / USDJPY.FOREX 157.48 / HSI.INDX 25087.75 / GSPC.INDX 7764.64。
// 美元指数（DXY）EODHD 无覆盖（实测 DXY.FOREX/DX.FOREX 均 Ticker Not Found）→ 仍走 Yahoo，
// 限流期间该条如实缺席（不编数字）。
export const REGIME_SERIES = [
  { row: 'fx', symbol: 'DX-Y.NYB', name: '美元指数', unit: '指数', d5Kind: 'pct', stanceUp: 'tightening', stanceDown: 'easing' },
  // 离岸人民币（CNH）——EODHD 有真·离岸序列，比先前用 Yahoo 在岸 CNY=X 代理更对口
  { row: 'fx', symbol: 'CNH=X', eodhd: 'USDCNH.FOREX', name: '美元兑离岸人民币', unit: '汇率', d5Kind: 'pct', stanceUp: 'tightening', stanceDown: 'easing' },
  // 日元贬值（USDJPY 上行）= 套息交易友好 = 风险偏好偏松（镜像）
  { row: 'fx', symbol: 'JPY=X', eodhd: 'USDJPY.FOREX', name: '美元兑日元', unit: '汇率', d5Kind: 'pct', stanceUp: 'easing', stanceDown: 'tightening' },
  { row: 'risk', symbol: '^HSI', eodhd: 'HSI.INDX', name: '恒生指数', unit: '指数', d5Kind: 'pct', stanceUp: 'easing', stanceDown: 'tightening' },
  { row: 'risk', symbol: '000300.SS', name: '沪深300', unit: '指数', d5Kind: 'pct', stanceUp: 'easing', stanceDown: 'tightening' },
  { row: 'risk', symbol: '^GSPC', eodhd: 'GSPC.INDX', name: '标普500', unit: '指数', d5Kind: 'pct', stanceUp: 'easing', stanceDown: 'tightening' },
]

/**
 * 美债利率序列（EODHD `/ust/*`，接入）：补上「分母端」的短端与实际利率。
 * 为什么单列一张表：这些不是 Yahoo chart 符号（走 EODHD 的 `/ust/*` 长表接口，
 * 返回 `[{date,tenor,rate}]`），取数路径与 REGIME_SERIES 不同，但对风险资产的含义同构
 * （收益率上行=贴现率上行=偏紧）。
 *  · 2Y 名义：政策路径定价的锚（研报引用 4.757%）；
 *  · 10Y 实际（TIPS）：真正的分母——估值杀的是实际利率，不是名义。
 */
export const REGIME_UST = [
  { row: 'rates', kind: 'nominal', tenor: '10Y', name: '美债10年', unit: '%', d5Kind: 'abs', stanceUp: 'tightening', stanceDown: 'easing' },
  { row: 'rates', kind: 'nominal', tenor: '2Y', name: '美债2年', unit: '%', d5Kind: 'abs', stanceUp: 'tightening', stanceDown: 'easing' },
  { row: 'rates', kind: 'real', tenor: '10Y', name: '美债10年实际利率', unit: '%', d5Kind: 'abs', stanceUp: 'tightening', stanceDown: 'easing' },
]

/** 从 EODHD 长表里取某个期限的序列（纯函数，export 供离线单测）：→ [{date, close}] 升序。 */
export function pickTenorSeries(rows, tenor) {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r && String(r.tenor) === String(tenor))
    // ⚠ `Number(null) === 0` 陷阱（本项目同族已知坑，此处是又一例）：空汇率会被当成
    // **0% 的收益率**混进序列，把最新值/变化量全带偏。必须显式拒绝 null/undefined/空串。
    .map((r) => ({ date: String(r.date).slice(0, 10), close: r.rate === null || r.rate === undefined || r.rate === '' ? NaN : Number(r.rate) }))
    .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && Number.isFinite(r.close))
    .sort((a, b) => a.date.localeCompare(b.date))
}

/** 商品行（站内现货日频）：油价上行是**通胀压力**（偏紧），其余上行偏松。 */
export const REGIME_COMMODITIES = [
  { row: 'commodity', ref: 'SPOT-AU', name: '黄金', unit: '元/克', stanceUp: 'easing', stanceDown: 'tightening' },
  { row: 'commodity', ref: 'SPOT-CU', name: '铜', unit: '元/吨', stanceUp: 'easing', stanceDown: 'tightening' },
  { row: 'commodity', ref: 'SPOT-LI', name: '碳酸锂', unit: '元/吨', stanceUp: 'easing', stanceDown: 'tightening' },
  { row: 'commodity', ref: 'SPOT-OIL', name: '原油', unit: '美元/桶', stanceUp: 'tightening', stanceDown: 'easing' },
]

/** 商品行新鲜度上限：96 小时——容忍周末/小长假，挡住「陈旧 8 天仍上屏」。
 *  判定看数据的**最后日期**（trendOfBars.lastDate），不是 fetched_at（上游停滞但本地在重抓时
 *  fetched_at 是新的，数据仍是陈的）。超龄 item 剔除出该行并如实写进 meta.note。 */
export const COMMODITY_MAX_AGE_MS = 96 * 3600_000

/** 行顺序与中文名（前端行序恒为此顺序）。 */
export const REGIME_ROWS = [
  { key: 'rates', label: '利率' },
  { key: 'fx', label: '美元与汇率' },
  { key: 'commodity', label: '商品' },
  { key: 'risk', label: '风险偏好' },
]

/** 方向（纯函数）：带宽内视为平。 */
export function dirOf(d5, d5Kind) {
  if (!Number.isFinite(d5)) return 'flat'
  const band = STANCE_BAND[d5Kind === 'abs' ? 'abs' : 'pct']
  if (d5 > band) return 'up'
  if (d5 < -band) return 'down'
  return 'flat'
}

/** 对风险资产的含义（纯函数）：由该序列的传导符号决定；无方向 → neutral。 */
export function stanceOf(meta, dir) {
  if (dir === 'up') return meta?.stanceUp ?? 'neutral'
  if (dir === 'down') return meta?.stanceDown ?? 'neutral'
  return 'neutral'
}

/** 单条 item 组装（纯函数）：trend = { value, d5, d20, asof }（d5/d20 已按 d5Kind 口径算好）。 */
export function buildRegimeItem(meta, trend) {
  const d5Kind = meta.d5Kind ?? 'pct'
  const dir = dirOf(trend?.d5, d5Kind)
  const rd = (v, n = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** n) / 10 ** n : null)
  return {
    name: meta.name,
    value: rd(trend?.value, meta.unit === '%' ? 3 : 2),
    unit: meta.unit,
    d5: rd(trend?.d5, d5Kind === 'abs' ? 3 : 2),
    d20: rd(trend?.d20, d5Kind === 'abs' ? 3 : 2),
    d5Kind,
    // 变化量的单位（与水平值单位**分开**）：利率水平是 %、变化是**百分点 pp**。
    // 实测界面把利率的 +0.00 显示成「0.00%」——那是「水平单位串到了变化量上」，
    // 读者会把 12 个基点读成 12% 的涨幅。故显式给出 d5Unit，前端优先用它。
    d5Unit: d5Kind === 'abs' ? 'pp' : '%',
    dir,
    stance: stanceOf(meta, dir),
    ...(trend?.asof ? { note: `截至 ${String(trend.asof).slice(0, 10)}` } : {}),
  }
}

/** 环境一句话（纯函数，代码生成、不含建议措辞）：
 *  「净偏紧（4 紧 / 1 松）：美债10年 +0.23pp、美元指数 +0.70%」 */
export function buildRegimeSummary(rows) {
  const items = (rows ?? []).flatMap((r) => r.items ?? [])
  if (!items.length) return '环境数据不足（四行数据源均未接入或全部失败）'
  const tight = items.filter((i) => i.stance === 'tightening').length
  const ease = items.filter((i) => i.stance === 'easing').length
  const tone = tight > ease ? '净偏紧' : ease > tight ? '净偏松' : '多空分歧'
  const fmt = (i) => {
    if (!Number.isFinite(i.d5)) return null
    const sign = i.d5 >= 0 ? '+' : ''
    return i.d5Kind === 'abs' ? `${i.name} ${sign}${i.d5.toFixed(2)}pp` : `${i.name} ${sign}${i.d5.toFixed(2)}%`
  }
  const notable = items
    .filter((i) => i.dir !== 'flat' && Number.isFinite(i.d5))
    .sort((a, b) => Math.abs(b.d5) - Math.abs(a.d5))
    .slice(0, 2)
    .map(fmt)
    .filter(Boolean)
  const counts = tight + ease === 0 ? '全部持平' : `${tight} 紧 / ${ease} 松`
  return `${tone}（${counts}）${notable.length ? `：${notable.join('、')}` : ''}`
}

/** 静态集成状态：该行**配置了数据源序列**即为 true——与本轮取数成败无关。
 *  本轮失败/商品超龄剔除 → 该行 items 为空 + meta.note 列明（前端据此走「暂时不可用」分支）；
 *  coverage=false 只留给「从未配置数据源」的未来新行（前端显示「该行数据源尚未接入」）。 */
const ROW_CONFIGURED = Object.fromEntries(REGIME_ROWS.map((r) => [r.key,
  REGIME_SERIES.some((s) => s.row === r.key)
  || REGIME_UST.some((s) => s.row === r.key)
  || REGIME_COMMODITIES.some((s) => s.row === r.key),
]))

/** 载荷组装（纯函数）：items 已算好，只做行分组 + 覆盖度标注 + 摘要。 */
export function buildRegimePayload({ items, asof, note = null }) {
  const rows = REGIME_ROWS.map((r) => ({ ...r, items: (items ?? []).filter((i) => i.row === r.key).map(({ row, ...rest }) => rest) }))
  return {
    asof: asof ?? new Date().toISOString().slice(0, 10),
    rows,
    summary: buildRegimeSummary(rows),
    meta: {
      coverage: { ...ROW_CONFIGURED },
      ...(note ? { note } : {}),
    },
  }
}

// ── 取数（网络 + 库）───────────────────────────────────────────────────────
/** 序列近端趋势：{ value, d5, d20, asof }（d5Kind='abs' 时给绝对差，否则给百分比）。纯计算。 */
export function trendFromBars(bars, d5Kind) {
  const valid = (Array.isArray(bars) ? bars : [])
    .map((b) => ({ date: String(b?.date ?? '').slice(0, 10), v: Number(b?.close) }))
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.v) && b.v > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
  if (valid.length < 2) return null
  const last = valid.at(-1)
  const back = (k) => (valid.length > k ? valid[valid.length - 1 - k].v : null)
  const v5 = back(5)
  const v20 = back(20)
  const pct = (v) => (v == null || v <= 0 ? null : ((last.v - v) / v) * 100)
  if (d5Kind === 'abs') {
    return { value: last.v, d5: v5 != null ? last.v - v5 : null, d20: v20 != null ? last.v - v20 : null, asof: last.date }
  }
  return { value: last.v, d5: pct(v5), d20: pct(v20), asof: last.date }
}

/** Yahoo 序列 → 站内基准（pf_benchmark_bars.index_id）回落表。
 * 实测 Yahoo 的 `000300.SS` 取数失败（沪深300 当日不可用），而站内
 *  `pf_benchmark_bars` 有 CSI300 的完整日线——**本地已有一份就不该因为远端抽风而整条缺席**。 */
const LOCAL_BENCH_FALLBACK = { '^HSI': 'HSI', '000300.SS': 'CSI300', '^AXJO': 'AXJO' }

/** 站内基准日线（回落用）。 */
export function localBenchBars(db, indexId) {
  try {
    return db.prepare(`SELECT bar_date AS date, close FROM pf_benchmark_bars WHERE index_id=? ORDER BY bar_date`).all(indexId)
  } catch { return [] }
}

/**
 * 轻量近端日线：本模块只要 5/20 日变化，`fetchYahooChart5y` 一次拉 5 年
 * （1000+ 根、体积大、易触发 429——实测冷采集因此被拖到 15s+ 并超预算）。
 * 这里直接取 3 个月（~65 根），够算 20 日且显著降载。返回形状与 5y 版一致（{bars}）。
 */
async function fetchYahooChartRecent(symbol, { range = '3mo', timeoutMs = 12_000 } = {}) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=${range}`
  const res = await fetch(url, { headers: { 'User-Agent': YAHOO_UA }, signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`chart ${range} HTTP ${res.status}`)
  const result = (await res.json())?.chart?.result?.[0]
  if (!result) throw new Error('empty chart result')
  const ts = result.timestamp ?? []
  const q = result.indicators?.quote?.[0] ?? {}
  const bars = []
  for (let i = 0; i < ts.length; i++) {
    const close = Number(q.close?.[i])
    if (!Number.isFinite(close) || close <= 0 || ts[i] == null) continue
    bars.push({ date: new Date(ts[i] * 1000).toISOString().slice(0, 10), close })
  }
  return { bars }
}

/** 采集（网络 + 库；单个序列失败只丢该 item，不拖整行）。
 *  `ust`/`fetchUst`/`now` 为可注入缝（离线单测用；生产默认即真源）。
 *  `now` 统一供 UST 缓存判期与商品新鲜度判定（默认取调用时刻）。 */
export async function collectRegime(db, { series = REGIME_SERIES, commodities = REGIME_COMMODITIES, ust = REGIME_UST, fetchUst = fetchUstRates, now = Date.now() } = {}) {
  const items = []
  const failed = []
  const asofs = []
  for (const meta of series) {
    try {
      // EODHD 优先（付费源、无限流）；失败或无 eodhd 字段 → Yahoo 近端日线回落
      let bars = null
      if (meta.eodhd) {
        const r = await fetchEodIndexBars(meta.eodhd, { from: new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10) })
        if (r.ok) bars = r.bars
        else console.log(`[regime] EODHD ${meta.eodhd} 失败（回落 Yahoo）：${r.error}`)
      }
      if (!bars) {
        const r = await fetchYahooChartRecent(meta.symbol)
        bars = r?.bars ?? null
      }
      let t = trendFromBars(bars ?? [], meta.d5Kind ?? 'pct')
      // 远端「成功但无有效 bar」（如 Yahoo 的 000300.SS 返回空结果）与抛错同待遇：
      // 先试站内基准回落，再决定是否记为不可用。
      if (!t && LOCAL_BENCH_FALLBACK[meta.symbol]) {
        const local = localBenchBars(db, LOCAL_BENCH_FALLBACK[meta.symbol])
        t = local.length ? trendFromBars(local, meta.d5Kind ?? 'pct') : null
        if (t) console.log(`[regime] 序列 ${meta.symbol} 远端无有效 bar，已用站内基准 ${LOCAL_BENCH_FALLBACK[meta.symbol]} 回落`)
      }
      if (!t) { failed.push(meta.symbol); continue }
      if (t.asof) asofs.push(t.asof)
      items.push({ row: meta.row, ...buildRegimeItem(meta, t) })
    } catch (err) {
      // 远端失败 → 试站内基准回落（同一口径：日线收盘）；仍无数据才如实记 failed。
      const local = LOCAL_BENCH_FALLBACK[meta.symbol] ? localBenchBars(db, LOCAL_BENCH_FALLBACK[meta.symbol]) : []
      const t2 = local.length ? trendFromBars(local, meta.d5Kind ?? 'pct') : null
      if (t2) {
        if (t2.asof) asofs.push(String(t2.asof).slice(0, 10))
        items.push({ row: meta.row, ...buildRegimeItem(meta, t2) })
        console.log(`[regime] 序列 ${meta.symbol} 远端失败，已用站内基准 ${LOCAL_BENCH_FALLBACK[meta.symbol]} 回落`)
      } else {
        failed.push(meta.symbol)
        console.log(`[regime] 序列 ${meta.symbol} 取数失败（非致命，该条缺席）：${err?.message ?? err}`)
      }
    }
  }
  // 美债利率（EODHD /ust/*）：按 kind 归并，一次取数供多个期限复用；失败只丢对应条目。
  const ustCache = new Map()
  for (const meta of ust) {
    try {
      if (!ustCache.has(meta.kind)) {
        // 美债利率是**日频**数据：模块级缓存跨轮次复用，别每轮采集都打 EODHD
        // （实测 EODHD 在密集调用下会开始返回非 JSON，把整轮采集拖过预算）。
        // TTL 分级：成功 6h；**失败只写 5 分钟短 TTL**（rows:null 的快照
        // 也存，判过期用 5 分钟）——避免每次请求打 EODHD，又保证快速自愈（此前失败也缓存
        // 6h，一次抖动利率行缺席半天）。
        const hit = _ustCache.get(meta.kind)
        const ttl = hit?.rows ? _UST_TTL_MS : _UST_FAIL_TTL_MS
        if (hit && now - hit.at < ttl) {
          ustCache.set(meta.kind, hit.rows)
          if (!hit.rows) console.log(`[regime] 美债利率(${meta.kind})上轮失败，5 分钟短缓存内本轮不再打 EODHD（该条缺席）`)
        } else {
          const r = await fetchUst(meta.kind, { from: new Date(now - 120 * 86400000).toISOString().slice(0, 10) })
          _ustCache.set(meta.kind, { at: now, rows: r.ok ? r.rows : null })
          ustCache.set(meta.kind, r.ok ? r.rows : null)
          if (!r.ok) console.log(`[regime] 美债利率(${meta.kind})取数失败（非致命，该条缺席；${_UST_FAIL_TTL_MS / 60000} 分钟后自愈重试）：${r.error}`)
        }
      }
      const rows = ustCache.get(meta.kind)
      const t = rows ? trendFromBars(pickTenorSeries(rows, meta.tenor), meta.d5Kind ?? 'abs') : null
      if (!t) { failed.push(`${meta.kind}:${meta.tenor}`); continue }
      if (t.asof) asofs.push(String(t.asof).slice(0, 10))
      items.push({ row: meta.row, ...buildRegimeItem(meta, t) })
    } catch (err) {
      failed.push(`${meta.kind}:${meta.tenor}`)
      console.log(`[regime] 美债利率(${meta.kind}:${meta.tenor})失败（非致命）：${err?.message ?? err}`)
    }
  }
  // 商品行：新鲜度上限 COMMODITY_MAX_AGE_MS。超龄 item 剔除出该行并如实写进 note
  // （与「本次不可用」分开列明——一个是取数失败，一个是数据太旧，读者应能区分）。
  const staleDropped = []
  for (const meta of commodities) {
    try {
      const sd = readCommodityMarket(db, meta.ref, 'spot-daily', null)
      const t = trendOfBars(sd?.bars, { priceKey: 'price' })
      if (!t) { failed.push(meta.ref); continue }
      const lastMs = Date.parse(`${String(t.lastDate).slice(0, 10)}T00:00:00Z`)
      if (!Number.isFinite(lastMs) || now - lastMs > COMMODITY_MAX_AGE_MS) {
        staleDropped.push(`${meta.name}(截至${/^\d{4}-\d{2}-\d{2}$/.test(String(t.lastDate).slice(0, 10)) ? String(t.lastDate).slice(5, 10) : '未知'})`)
        continue
      }
      if (t.lastDate) asofs.push(String(t.lastDate).slice(0, 10))
      items.push({
        row: meta.row,
        ...buildRegimeItem({ ...meta, d5Kind: 'pct' }, { value: t.last, d5: t.d5, d20: t.d20, asof: t.lastDate }),
      })
    } catch (err) {
      failed.push(meta.ref)
      console.log(`[regime] 商品 ${meta.ref} 取数失败（非致命）：${err?.message ?? err}`)
    }
  }
  const notes = []
  if (failed.length) notes.push(`以下序列本次不可用：${failed.join('、')}`)
  if (staleDropped.length) notes.push(`因陈旧剔除：${staleDropped.join('、')}`)
  return buildRegimePayload({
    items,
    asof: asofs.sort().at(-1) ?? null,
    note: notes.length ? notes.join('；') : null,
  })
}

// ── 载荷缓存（端点与预测注入共用）──────────────────────────────────────────────
// 加固（实测教训）：接入美债利率后冷采集要打 8~10 个外部请求，而 Yahoo 会返回
// **429 限流**、个别源会长时间挂住 —— 端点在冷路径上被拖到 >60s 不响应（curl 直接 000）。
// 三条纪律：
//   ① **限时**：整轮采集给 BUDGET_MS 预算，超时即用旧值（宁可给 5 分钟前的读数，也不吊死请求）；
//   ② **并发去重**：同时到来的多个请求只触发一轮采集（否则每个请求都开一轮 → 429 更严重）；
//   ③ **有旧值先用旧值**：采集进行中先返回上次载荷（stale-while-revalidate 的简化版）。
const REGIME_COLLECT_BUDGET_MS = 20_000
/** Yahoo 要求带浏览器 UA（与 quotes.mjs 同款字符串）。 */
const YAHOO_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
let _cache = { at: 0, payload: null }
let _inflight = null

const withBudget = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`采集超预算 ${ms}ms`)), ms).unref?.())])

// ④ 失败冷却（二次加固）：采集超时后若**不记住失败**，下一个请求会立刻再开一轮，
// 而每一轮都要打 8 个外部请求（EODHD 限流时单轮 >20s）——实测这会把事件循环拖到 /api/health
// 都超时。失败后 3 分钟内不再重试（继续用旧值），把压力从「每请求一轮」降到「每 3 分钟一轮」。
const REGIME_FAIL_COOLDOWN_MS = 3 * 60_000
const _UST_TTL_MS = 6 * 3600_000
// 失败快照短 TTL：5 分钟——防每请求打 EODHD，又保证快速自愈
const _UST_FAIL_TTL_MS = 5 * 60_000
const _ustCache = new Map()
let _failedAt = 0

export async function getRegimePayloadCached(db, { ttlMs = LIMITS.regime.cacheTtlMs, now = Date.now(), force = false } = {}) {
  if (!force && _cache.payload && now - _cache.at < ttlMs) return _cache.payload
  if (!force && _failedAt && now - _failedAt < REGIME_FAIL_COOLDOWN_MS) return _cache.payload
  if (_inflight) return _cache.payload ?? _inflight // ②③：已有采集在跑 → 先给旧值，没有旧值就等同一次
  _inflight = (async () => {
    try {
      const payload = await withBudget(collectRegime(db), REGIME_COLLECT_BUDGET_MS)
      _cache = { at: Date.now(), payload }
      _failedAt = 0
      return payload
    } catch (err) {
      _failedAt = Date.now()
      console.log(`[regime] 采集未完成（${err?.message ?? err}）→ 用上次载荷兜底，${REGIME_FAIL_COOLDOWN_MS / 60000} 分钟内不再重试`)
      return _cache.payload ?? null
    } finally {
      _inflight = null
    }
  })()
  return _cache.payload ?? _inflight
}

export function invalidateRegimeCache() {
  _cache = { at: 0, payload: null }
}

/**
 * 贴现率锚（纯函数，export 供离线单测）：把 regime 载荷里的**利率行**压成一行，
 * 供个股预测 prompt 注入——诊断结论是模型看不见分母端（这轮杀估值杀的是实际利率）。
 * @param {object} payload getRegimePayloadCached 的返回值
 */
export function buildRatesAnchorPrompt(payload) {
  const row = (payload?.rows ?? []).find((r) => r.key === 'rates')
  const items = (row?.items ?? []).filter((i) => Number.isFinite(i?.value))
  if (!items.length) return ''
  const fmt = (i) => {
    const d5 = Number.isFinite(i.d5)
      ? `（5日 ${i.d5 >= 0 ? '+' : ''}${i.d5.toFixed(2)}pp）`
      : ''
    return `${i.name} ${i.value.toFixed(2)}%${d5}`
  }
  return `\n【贴现率锚（分母端）】${items.map(fmt).join('；')}。\n方向纪律：估值对**实际利率**最敏感——实际利率上行时，久期长的资产（未盈利科技/生物医药/高估值成长）承压更重，价值/红利/资源类相对抗跌；实际利率下行则相反。你的方向判断若与贴现率方向相反，必须说明是盈利端（α）足以抵消分母端，还是本股久期短、对利率不敏感。\n`
}
