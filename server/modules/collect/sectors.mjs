// 板块层聚合（宏观内容补强）
// ════════════════════════════════════════════════════════════════════════════
// 为什么需要这一层：网站此前的结构是「个股（590）+ 商品（20）+ 指数（5）+ 宏观（2）」，
// 中间缺一整层。实证代价——命中率诊断里 20 笔最差 miss 有 **13 笔是「同周 + 同板块 + 同方向」
// 的簇**（09-07 那周 ASX 15 只里 11 只看涨 call 全灭）。缺了板块层，读者看不到「整个有色板块
// 系统性下跌」，模型也少了最自然的锚（已把「同行业中位收益」接进prompt，但读者看不见）。
//
// 口径（诚实优先）：
//   · 板块 = `entities.metadata.industry` 归并；原始标签有两套来源（Yahoo GICS 英文 +
//     数据源中文粗标签「材料/工业/科技…」），**粗标签单独成板块、不硬拆**（拆需要逐票判断，
//     宁可在界面上标 coarse 也不猜）；
//   · 所有收益取**中位数**（不是均值）：板块内小票极端值不应左右板块读数；
//   · 涨跌家数按最近一日 ±0.2% 分档（与裁决噪声带同口径）；
//   · 只读：`entities` + `stock_market` 旁路表 + `forecast_events` 未裁决行；不写任何表。
//   · 零新增网络：日线来自旁路缓存（7 天 TTL，与裁决/预测同源）。

import { readMarket } from '../../shared/db/access.mjs'
import { trendOfBars } from '../../pipeline.mjs'

const HISTORY_TTL_MS = 7 * 24 * 3600_000
const FLAT_BAND = 0.2 // 涨跌家数的「平盘」带宽（%）

/**
 * 板块定义（**单一真源**）。industries 为小写精确匹配（Yahoo 的 GICS 串大小写/空格已归一）；
 * `coarse: true` = 该板块来自数据源的中文粗标签，粒度为源所限、不代表我们没有细分。
 * 顺序即界面默认顺序之外的分组次序（界面按成员数排序，此顺序用作 tie-break）。
 */
export const SECTOR_DEFS = [
  { key: 'gold', label: '黄金', industries: ['gold', 'other precious metals & mining'] },
  { key: 'industrial-metals', label: '工业金属', industries: ['other industrial metals & mining', 'copper', 'aluminum', 'steel', 'metal fabrication'] },
  { key: 'coal', label: '煤炭', industries: ['thermal coal', 'coking coal'] },
  { key: 'oil-gas', label: '石油天然气', industries: ['oil & gas e&p', 'oil & gas integrated', 'oil & gas equipment & services', 'oil & gas midstream', 'oil & gas refining & marketing', 'oil & gas drilling', '能源'] },
  { key: 'uranium', label: '铀与核能', industries: ['uranium'] },
  { key: 'chemicals', label: '化工', industries: ['specialty chemicals', 'chemicals', 'agricultural inputs', 'commodity chemicals'] },
  { key: 'semiconductors', label: '半导体', industries: ['semiconductors', 'semiconductor equipment & materials'] },
  { key: 'electronics', label: '电子元件', industries: ['electronic components', 'computer hardware', 'consumer electronics', 'electronic gaming & multimedia', 'scientific & technical instruments', '计算机'] },
  { key: 'telecom', label: '通信与电信', industries: ['communication equipment', 'telecom services'] },
  { key: 'software-internet', label: '软件与互联网', industries: ['software - application', 'software - infrastructure', 'internet content & information', 'internet retail', 'information technology services'] },
  { key: 'electrical', label: '电气设备与新能源', industries: ['electrical equipment & parts', 'solar', 'utilities - renewable'] },
  { key: 'machinery', label: '机械与工程', industries: ['specialty industrial machinery', 'engineering & construction', 'infrastructure operations', 'farm & heavy construction machinery', 'tools & accessories', 'pollution & treatment controls'] },
  { key: 'auto', label: '汽车与零部件', industries: ['auto manufacturers', 'auto parts', 'recreational vehicles'] },
  { key: 'pharma', label: '医药生物', industries: ['drug manufacturers - specialty & generic', 'drug manufacturers - general', 'biotechnology', 'medical devices', 'medical care facilities', 'medical distribution', 'diagnostics & research', 'health information services', 'pharmaceutical retailers'] },
  { key: 'banks', label: '银行', industries: ['banks - diversified', 'banks - regional'] },
  { key: 'financials', label: '非银金融', industries: ['capital markets', 'asset management', 'insurance - life', 'insurance - diversified', 'insurance brokers', 'financial conglomerates', 'credit services', 'shell companies', 'financial data & stock exchanges'] },
  { key: 'realestate', label: '房地产', industries: ['real estate - development', 'real estate services', 'real estate - diversified', 'reit - diversified'] },
  { key: 'transport', label: '交通运输', industries: ['airlines', 'integrated freight & logistics', 'railroads', 'travel services', 'marine shipping', 'airports & air services', 'trucking'] },
  { key: 'consumer', label: '消费与零售', industries: ['specialty retail', 'beverages - wineries & distilleries', 'furnishings, fixtures & appliances', 'entertainment', 'packaged foods', 'household & personal products', 'apparel retail', 'discount stores', 'grocery stores', 'restaurants', 'lodging', 'leisure', 'apparel manufacturing', 'tobacco', 'confectioners', '日常消费', 'textile manufacturing', 'farm products', 'education & training services', 'publishing', 'broadcasting', 'advertising agencies'] },
  { key: 'utilities', label: '公用事业', industries: ['utilities - regulated electric', 'utilities - regulated gas', 'utilities - regulated water', 'utilities - diversified', 'utilities - independent power producers'] },
  // ── 数据源中文粗标签（单独成板块，不硬拆；coarse=true 供界面标注）──────────────
  { key: 'cn-materials', label: '材料', industries: ['材料'], coarse: true },
  { key: 'cn-industrial', label: '工业', industries: ['工业'], coarse: true },
  { key: 'cn-tech', label: '科技', industries: ['科技'], coarse: true },
  { key: 'cn-consumer', label: '可选消费', industries: ['可选消费'], coarse: true },
  { key: 'cn-telecom', label: '通讯', industries: ['通讯'], coarse: true },
  { key: 'cn-financials', label: '金融', industries: ['金融'], coarse: true },
  { key: 'cn-health', label: '医疗保健', industries: ['医疗保健'], coarse: true },
  { key: 'other', label: '其他/未分类', industries: [], coarse: true },
]

const KEY_BY_INDUSTRY = new Map()
for (const def of SECTOR_DEFS) for (const ind of def.industries) KEY_BY_INDUSTRY.set(ind, def.key)
const DEF_BY_KEY = new Map(SECTOR_DEFS.map((d) => [d.key, d]))

/** 行业串 → 板块键（纯函数，export 供离线单测）。未知/空 → 'other'（诚实归入未分类）。 */
export function sectorOfIndustry(industry) {
  if (typeof industry !== 'string') return 'other'
  const key = industry.trim().toLowerCase()
  if (!key) return 'other'
  return KEY_BY_INDUSTRY.get(key) ?? 'other'
}

/** 板块元信息（label/coarse）；未知键回落 other。 */
export function sectorMeta(key) {
  const d = DEF_BY_KEY.get(key) ?? DEF_BY_KEY.get('other')
  return { key: d.key, label: d.label, coarse: Boolean(d.coarse) }
}

/** 中位数（null 安全）。 */function median(xs) {
  const a = (Array.isArray(xs) ? xs : []).filter((x) => Number.isFinite(x)).sort((x, y) => x - y)
  if (!a.length) return null
  const m = Math.floor(a.length / 2)
  const v = a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
  return Math.round(v * 100) / 100
}

/** 单只个股的近期趋势（1/5/20 日），数据不足返回 null 分量。
 *  fetchedAt 由调用方一次性预取（`readMarket` 只回 payload，不含 fetched_at；
 *  逐票再查 fetched_at 会多 590 次查询，故用一张轻量表预取）。 */
function trendFor(db, ticker, fetchedAtMs) {
  let hist = null
  try { hist = readMarket(db, ticker, 'history', HISTORY_TTL_MS) } catch { hist = null }
  if (!hist?.bars?.length) return null
  const t = trendOfBars(hist.bars, { short: 5, long: 20 })
  if (!t) return null
  // d1：最后一根 vs 前一根（trendOfBars 不提供 1 日，这里按同源口径补算）
  const bars = hist.bars
    .map((b) => ({ date: String(b?.date ?? '').slice(0, 10), v: Number(b?.adjustedClose ?? b?.close) }))
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.v) && b.v > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
  const d1 = bars.length >= 2 ? ((bars.at(-1).v - bars.at(-2).v) / bars.at(-2).v) * 100 : null
  const staleMs = Number.isFinite(fetchedAtMs) ? Date.now() - fetchedAtMs : null
  // 一律保留 2 位小数：原始浮点（如 17.282192319025636）直接下发给界面是噪音
  const rd = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null)
  return { d1: rd(d1), d5: rd(t.d5), d20: rd(t.d20), asof: t.lastDate, staleMs }
}

/**
 * 板块聚合（只读）。返回 `{ asof, sectors, meta }`（端点直接下发）。
 */
export function buildSectorPayload(db, { leadersMax = 3 } = {}) {
  const entities = db.prepare(`
    SELECT ticker, name, name_zh, metadata FROM entities
    WHERE type='company' AND tracked=1 AND ticker IS NOT NULL
  `).all()
  // 行情缓存时间戳一次性预取（轻量：不带 payload），供 staleness 统计
  const fetchedAtOf = new Map()
  try {
    for (const r of db.prepare(`SELECT ticker, fetched_at FROM stock_market WHERE kind='history'`).all()) {
      fetchedAtOf.set(String(r.ticker), Number(r.fetched_at))
    }
  } catch { /* 预取失败 → staleness 记 0，不影响板块主体 */ }

  const buckets = new Map() // key → { members: [{ticker,name,d1,d5,d20}], staleMs }
  let unclassified = 0
  let maxStaleMs = 0
  let latestDay = null
  for (const e of entities) {
    let industry = null
    try { industry = JSON.parse(e.metadata ?? 'null')?.industry ?? null } catch { industry = null }
    const key = sectorOfIndustry(industry)
    if (key === 'other') unclassified++
    const t = trendFor(db, String(e.ticker), fetchedAtOf.get(String(e.ticker)))
    if (!t) continue
    if (t.asof && (!latestDay || t.asof > latestDay)) latestDay = t.asof
    if (Number.isFinite(t.staleMs) && t.staleMs > maxStaleMs) maxStaleMs = t.staleMs
    const b = buckets.get(key) ?? { members: [] }
    b.members.push({
      ticker: String(e.ticker),
      name: String(e.name_zh || e.name || e.ticker),
      d1: t.d1, d5: t.d5, d20: t.d20,
    })
    buckets.set(key, b)
  }

  const sectors = []
  for (const [key, b] of buckets) {
    if (!b.members.length) continue
    const meta = sectorMeta(key)
    const d1s = b.members.map((m) => m.d1)
    const byD5 = b.members.filter((m) => Number.isFinite(m.d5)).sort((x, y) => y.d5 - x.d5)
    sectors.push({
      ...meta,
      members: b.members, // 内部用（buildSectorIndexCached）；端点下发前不剔除（体积小、便于调试）
      n: b.members.length,
      d1: median(d1s),
      d5: median(b.members.map((m) => m.d5)),
      d20: median(b.members.map((m) => m.d20)),
      adv: d1s.filter((x) => Number.isFinite(x) && x > FLAT_BAND).length,
      dec: d1s.filter((x) => Number.isFinite(x) && x < -FLAT_BAND).length,
      flat: d1s.filter((x) => Number.isFinite(x) && Math.abs(x) <= FLAT_BAND).length,
      leaders: byD5.slice(0, leadersMax).map((m) => ({ ticker: m.ticker, name: m.name, d5: m.d5 })),
      laggards: byD5.slice(-leadersMax).reverse().map((m) => ({ ticker: m.ticker, name: m.name, d5: m.d5 })),
    })
  }
  // 默认顺序：成员数降序（大板块先看），tie-break 用定义顺序（稳定、可复现）
  const orderOf = new Map(SECTOR_DEFS.map((d, i) => [d.key, i]))
  sectors.sort((a, b) => (b.n - a.n) || (orderOf.get(a.key) - orderOf.get(b.key)))

  return {
    asof: latestDay ?? new Date().toISOString().slice(0, 10),
    sectors,
    meta: {
      total: entities.length,
      sectors: sectors.length,
      unclassified,
      historyStaleHours: Math.round(maxStaleMs / 3600_000),
      flatBand: FLAT_BAND,
      note: '板块收益为中位数（非均值）；粗标签板块粒度受数据源所限（coarse=true）',
    },
  }
}

// ── 进程内缓存（端点用）─────────────────────────────────────────────────────
// buildSectorPayload 要逐票解析 590 份日线 JSON（实测 ~290ms）——不能每请求现算。
// TTL 5 分钟：板块读数是日频量，5 分钟足够新；进程内单例（与 market-cache 同款纪律）。
let _cache = { at: 0, payload: null }

/** 带 TTL 的板块载荷（端点唯一入口）。db 不可用 → 返回 null（调用方如实报不可用）。 */
export function buildSectorPayloadCached(db, { ttlMs = 5 * 60_000, now = Date.now() } = {}) {
  if (!db) return null
  if (_cache.payload && now - _cache.at < ttlMs) return _cache.payload
  try {
    const payload = buildSectorPayload(db)
    _cache = { at: now, payload }
    return payload
  } catch {
    return _cache.payload ?? null // 现算失败回落上次（更好于报不可用）
  }
}

/** 端点下发版（剥掉成员明细）：`members` 是内部索引用的中间量（590 条），
 *  下发会让载荷多 ~50KB 且前端契约里没有这个字段——**端点必须走本函数**。 */
export function publicSectorPayload(payload) {
  if (!payload?.sectors) return payload ?? null
  return {
    ...payload,
    sectors: payload.sectors.map(({ members, ...rest }) => rest),
  }
}

/** 缓存失效（维护/测试用）。 */
export function invalidateSectorCache() {
  _cache = { at: 0, payload: null }
}

// ── 成员索引（供预测展示的「相对板块强弱」，载荷同一次计算）────────────────
// 载荷本身只带 leaders/laggards，做「某只票 vs 它的板块中位」需要全成员查表。
// 与载荷共用同一 TTL 缓存语义（同一份计算、两个视图），避免二次遍历 590 份日线。
let _indexCache = { at: 0, index: null }

/** @returns {Map<string,{key:string,label:string,d1:number|null,d5:number|null,d20:number|null,sectorD5:number|null,sectorD20:number|null}>|null} */
export function buildSectorIndexCached(db, { ttlMs = 5 * 60_000, now = Date.now() } = {}) {
  if (!db) return null
  if (_indexCache.index && now - _indexCache.at < ttlMs) return _indexCache.index
  try {
    const payload = buildSectorPayload(db)
    const byTicker = new Map()
    for (const s of payload.sectors) {
      for (const m of s.members ?? []) {
        byTicker.set(m.ticker, { key: s.key, label: s.label, d1: m.d1, d5: m.d5, d20: m.d20, sectorD5: s.d5, sectorD20: s.d20 })
      }
    }
    _indexCache = { at: now, index: byTicker }
    return byTicker
  } catch {
    return _indexCache.index ?? null
  }
}

export function invalidateSectorIndexCache() {
  _indexCache = { at: 0, index: null }
}
