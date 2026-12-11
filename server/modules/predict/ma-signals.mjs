// 并购动机信号——阶段 1 零 LLM
//
// 纯代码把站内已有数据聚合为「潜在买家 × 时机窗口」状态性信号，供
// GET /api/stock/ma-signals?ticker= 旁路直读。旁路纪律同 company_factors /
// stock_market（口径）：状态性数据不进 story 视图、不进 forecast_events 账本——
// 账本只装可裁决动态（ma-phase1 「状态≠事件」），前端个股页/L2 信号位独立渲染。
//
// 零新增 LLM 调用、零写库（只读）。诚实优先：缺要素 → 该信号项整体缺失（诚实空态），
// 并购史缺失只标注不编造；能力边界明确标注——本信号回答「为什么会有并购 / 谁在候选池 /
// 什么时间窗」，不回答「A 具体买哪家 B」（配对需要矿点坐标，pg 0/15，非本信号范围）。
//
// 聚合规则（阶段 1 定档，阈值即规则；输入均只读）：
//   ① 现金跑道 fcf-positive（且不在财务收缩期）→ 买家能力（capability）；
//      burn + 跑道充足 → 现金储备能力（reserves）。收缩闸见 buyerAbilityOf/contractingOf（B-6）。
//   ② 主商品周期分位（commodityPricePercentile.percentile10y）→ 时机窗口（timing）
//      <30% 低位=窗口好（收购便宜）/ 30-50% 中性偏早 / ≥70% 高位=窗口一般
//      status ≠ 'ok'（no-monthly-data / 未回填）→ 无信号（诚实标注缺口，不硬造）
//   ③ 同商品链 output 边相邻公司 → 候选池（pool）：T 的 output 商品（commodity_ref
//      || from_ref，与 l2Signal 同口径）经 kind='output' 反查共边公司，构成
//      「潜在标的池」（T 想买谁）与「潜在买家池」（谁想买 T，按能力过滤）。
//      **池内剔除本公司自身及其同名双上市**（A/H 孪生，归一化名称键交集；实测：
//      0857.HK 池含 601857.SS → 页面写「与中国石油同商品链」而该页就是中国石油）。
//   ④ 并购史近期报道（industry.maHistory，GDELT 近 90 天快照）→ 佐证列：有则带
//      条目、无则只标注（status 'no-results'/'error'/缺失分别诚实区分）。
//
// 回答结构（双向判定）：
//   asBuyer  —— 本公司作为潜在买家：capability + timing 信号 + 候选标的池
//   asTarget —— 本公司作为潜在标的：forced-sale（burn+短跑道压力）+ attractive-asset
//               （低分位资产）+ 候选买家池（同商品链中的能力者）
//   maHistory—— 佐证列（公司级，不归属买卖任一侧）

import { DAY_MS } from '../process/util.mjs'
import { readCompanyFactors, readCompanyFundamentals } from '../../shared/db/access.mjs'
import { commodityEntryFor } from '../collect/commodity-registry.mjs'
import { normalizeEntity } from '../process/ticker-entities.mjs'

// ── 常量（阈值即规则）─────────────────────────────────────────────────────
const FACTOR_MAX_AGE_MS = 45 * DAY_MS // 要素快照新鲜度上限（与 layer-signals L1 同阈值）
const FUNDAMENTALS_MAX_AGE_MS = 45 * DAY_MS // 财务快照新鲜度上限（B-6 收缩判据输入；与要素同阈值）
const CONTRACTION_EARNINGS_GROWTH = -0.20 // 盈利同比 ≤ −20% 视为「显著收缩」（B-6，见 contractingOf）
const PERCENTILE_LOW = 30 // 10 年分位 <30% → 低位（收购窗口强信号）
const PERCENTILE_MID = 50 // 30-50% → 中性偏早（窗口 moderate）
const PERCENTILE_HIGH = 70 // ≥70% → 高位（窗口一般）
const POOL_STRONG = 5 // 同商品链候选池 ≥5 家 → strong
const POOL_MODERATE = 2 // ≥2 家 → moderate；1 家 → weak；0 → 无信号
const POOL_BUYERS_STRONG = 3 // 候选池能力买家 ≥3 → strong（asTarget）
const POOL_BUYERS_MODERATE = 1 // ≥1 → moderate；池>0 但 0 能力者 → weak（诚实标注）
const HISTORY_TOP = 5 // 并购史佐证列最多带 5 条近期报道

// ── 工具 ──────────────────────────────────────────────────────────────────
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const isoOf = (v) => { const s = String(v ?? '').slice(0, 10); return DATE_RE.test(s) ? s : null }
const truncate = (s, n) => { const t = String(s ?? '').trim(); return t.length > n ? `${t.slice(0, n)}…` : t }
const companyLabelOf = (db, sym) => {
  try {
    const row = db.prepare(`SELECT name, name_zh FROM entities WHERE type = 'company' AND ticker = ?`).get(sym)
    return row?.name_zh || row?.name || sym
  } catch {
    return sym
  }
}
// GDELT seendate（20260730T143000Z）→ YYYY-MM-DD
const seendateOf = (v) => {
  const s = String(v ?? '').trim().slice(0, 8)
  return s.length === 8 && /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null
}

const jsonParseSafe = (v, fb) => { try { return v ? JSON.parse(v) : fb } catch { return fb } }

/** 本票「同名双上市」键（A/H 孪生等）：normalizeEntity 剥法律/资格后缀后比对中英文名与别名
 *  （0857.HK PETROCHINA ↔ 601857.SS PETROCHINA CO；0883.HK CNOOC ↔ 600938.SS CNOOC LIMITED；
 *  取中英文双键是因为 600938.SS「中国海油」与 0883.HK「中海油」中文名不同、英文名相同）。
 *  与 layer-signals l3PeersIn 的同名双上市剔除同口径（同一份 normalizeEntity）。
 *  候选池含本公司自己的另一上市地 → 点句会写成本公司自己（实测：0857.HK 页写
 *  「与中国石油同商品链」，而该页就是中国石油）。 */
function ownNameKeys(db, ticker) {
  const rows = readNameRows(db, `type = 'company' AND ticker = ?`, [ticker])
  return nameKeysOfRow(rows[0])
}

/** entities 名/别名读取（aliases 列缺失的库——旧库/测试最小表 → 只读 name/name_zh）。 */
function readNameRows(db, whereSql, args) {
  try {
    return db.prepare(`SELECT ticker, name, name_zh, aliases FROM entities WHERE ${whereSql}`).all(...args)
  } catch {
    try { return db.prepare(`SELECT ticker, name, name_zh FROM entities WHERE ${whereSql}`).all(...args) }
    catch { return [] }
  }
}

/** entities 行 → 归一化名称键集（中英文名 + 别名）。 */
function nameKeysOfRow(row) {
  const keys = new Set()
  for (const raw of [row?.name, row?.name_zh, ...(jsonParseSafe(row?.aliases, []) ?? [])]) {
    const k = normalizeEntity(String(raw ?? ''))
    if (k) keys.add(k)
  }
  return keys
}

/** 一批 ticker 的归一化名称键（一次查询；池成员双上市剔除用）。 */
function nameKeysOf(db, refs) {
  const out = new Map()
  if (!refs?.length) return out
  const ph = refs.map(() => '?').join(',')
  for (const r of readNameRows(db, `type = 'company' AND ticker IN (${ph})`, refs)) {
    out.set(r.ticker, nameKeysOfRow(r))
  }
  return out
}

function emptySignal(kind) {
  return { kind, strength: 'none', evidence: [] }
}
function signal(kind, strength, evidence) {
  return { kind, strength, evidence }
}
function ev(ref, title, date, url) {
  return { ref, title, date: isoOf(date), url: url ?? null }
}

// ── 纯评分函数（端点与单测共用，导出供测试）───────────────────────────────
// ── 买家能力口径（盲测修订）──────────────────────
// 缺陷（盲测实锤 2 例）：SVL.AX（开发期无收入、自由现金流 −460 万）与 9926.HK 康方
// （自由现金流 −12.5 亿）都被标成「潜在收购方：现金流强，具备收购能力」，与同页财务
// 直接矛盾。根因**不是文案**：`scoreBuyerCapability` 把两种来源合并成同一个 `capability`
// 信号——① 现金跑道 fcf-positive（真的在产生自由现金流）；② 财务健康 verdict='strong'
// （只由负债权益比/流动/速动比率算出，是**资产负债表偿付能力**，与"现金流强"无关）。
// 前端按 kind 渲染固定短句「现金流强，具备收购能力」，于是②类标的被判"现金流强"。
//
// 修正（判据分层，各出各的文案；不靠改措辞掩盖）：
//   fcf-positive          → kind 'capability'   真实现金流生成（原文案成立）
//   burn + band 'ok'      → kind 'reserves'     现金储备充足/无近端融资压力，**但自由现金流为负**
//   burn + warning/critical → 不出能力信号       （正在烧钱且跑道吃紧：与「潜在收购方」自相矛盾，
//                                              forced-sale 侧已如实覆盖）
//   现金数据缺失（insufficient-data）→ 不出      （缺现金数据不猜，诚实空态）
// 实测影响（生产库）：fcf-positive 227 家不受影响；health-strong 群 155 家 =
// burn-ok 73（→ reserves，行保留）+ burn-warning 20 / burn-critical 30（不再出能力信号）+
// insufficient-data 32（同上）。
/** 收缩档判据（纯函数，B-6）：营收同比为负 **且** 盈利同比 ≤ −20% →
 *  处于收缩期。数据缺失/不可解析（quality=null 或字段非有限数）→ false（缺数据不猜，
 *  不因缺数据删既有信号）。 */
export function contractingOf(quality) {
  if (!quality) return false
  const rev = Number(quality.revenueGrowth)
  const earn = Number(quality.earningsGrowth)
  if (!Number.isFinite(rev) || !Number.isFinite(earn)) return false
  return rev < 0 && earn <= CONTRACTION_EARNINGS_GROWTH
}

/** 财务收缩输入（company_fundamentals.financial 的同比增速；缺行/超期 → null）。 */
function cashQualityOf(db, ticker) {
  try {
    const f = readCompanyFundamentals(db, ticker, FUNDAMENTALS_MAX_AGE_MS)
    const fin = f?.financial
    if (!fin) return null
    return { revenueGrowth: fin.revenueGrowth ?? null, earningsGrowth: fin.earningsGrowth ?? null }
  } catch { return null }
}

export function buyerAbilityOf(general, quality = null) {
  const cr = general?.cashRunway
  const fh = general?.financialHealth
  if (cr?.status === 'fcf-positive') {
    // B-6（盲测修订）：现金符号 ≠ 收购能力。营收/盈利双降且盈利显著收缩的公司
    // 不标「现金流强，具备收购能力」——华熙生物实锤（688363.SS：FCF +3.55 亿 → 判「现金流强」，
    // 而同页净利 −30.82%、营收连跌四年；盲测原话「净利 −30% 仍显示潜在收购方：现金流强」）。
    // 与批 6「burn + 跑道吃紧 → 不出能力信号」同一条纪律：能力断言与同页可见事实相悖时，
    // 宁缺勿滥（前端按 kind 渲染固定短句，措辞层无法补救）。
    if (contractingOf(quality)) return null
    return { kind: 'capability', note: cr.note || '自由现金流为正', score: fh?.score }
  }
  // 资格集合与旧口径**一致**（不扩不缩，只改口径分层）：旧口径凡 health=strong 即出能力信号。
  // 但「有资格」不等于「现金流强」——按实际现金状态给对应文案：
  if (fh?.verdict !== 'strong') return null
  if (cr?.status === 'burn' && cr.band === 'ok') {
    const months = Number.isFinite(Number(cr.runwayMonths)) ? `${Number(cr.runwayMonths).toFixed(0)} 个月` : '充足'
    return { kind: 'reserves', note: `现金跑道 ${months}（无近端融资压力）：具备资金能力，但自由现金流为负`, score: fh?.score }
  }
  // burn + 跑道吃紧（warning/critical）：正在烧钱且近端有融资压力，与「潜在收购方」自相矛盾 → 不出；
  // 现金数据缺失（insufficient-data / 无 cashRunway）：缺数据不猜 → 不出。
  return null
}

/** ① 买家能力（判据分层见 buyerAbilityOf）：fcf-positive → 现金流能力；burn+band ok → 现金储备能力。
 * quality = 财务收缩输入（cashQualityOf，缺省null = 不启用收缩闸，判据与逐字节一致）。 */
export function scoreBuyerCapability(factors, quality = null) {
  const g = factors?.general
  const fh = g?.financialHealth
  const ability = buyerAbilityOf(g, quality)
  if (!ability) return null // 无能力证据 → 诚实空态（不硬造信号）
  const items = [ev('factor-cash-runway', ability.note, factors?.builtAt, null)]
  if (fh?.verdict === 'strong') {
    items.push(ev('factor-financial-health', `财务健康：strong（${fh.score} 分）`, factors?.builtAt, null))
  }
  return signal(ability.kind, items.length >= 2 ? 'strong' : 'moderate', items)
}

/** ② 时机窗口：主商品 10 年价格分位。status≠ok / 分位缺失 → null（诚实空态）。 */
export function scoreCycleTiming(percentile) {
  if (!percentile || percentile.status !== 'ok') return null
  const raw = percentile.percentile10y
  if (raw == null) return null // 分位字段缺失（null/undefined）→ 不可算，禁止 Number(null)=0 入窗
  const pct = Number(raw)
  if (!Number.isFinite(pct)) return null
  const title = `主商品「${percentile.seriesName ?? percentile.commodityRef ?? ''}」10 年分位 ${pct}%`
  if (pct < PERCENTILE_LOW) {
    return signal('timing', 'strong', [ev('factor-commodity-percentile', `${title}（低位：收购成本便宜，窗口好）`, null, null)])
  }
  if (pct < PERCENTILE_MID) {
    return signal('timing', 'moderate', [ev('factor-commodity-percentile', `${title}（中低区间：窗口中性偏早）`, null, null)])
  }
  if (pct < PERCENTILE_HIGH) {
    return signal('timing', 'weak', [ev('factor-commodity-percentile', `${title}（中位区间：窗口一般）`, null, null)])
  }
  return signal('timing', 'weak', [ev('factor-commodity-percentile', `${title}（高位：收购成本贵，窗口一般）`, null, null)])
}

/** asTarget·被迫出售：cashRunway burn + 跑道短（band critical/warning）。 */
export function scoreForcedSale(cr) {
  if (!cr || cr.status !== 'burn' || !cr.band) return null
  const months = Number.isFinite(Number(cr.runwayMonths)) ? `${Number(cr.runwayMonths).toFixed(0)} 个月` : '不足'
  if (cr.band === 'critical') {
    return signal('forced-sale', 'strong', [ev('factor-cash-runway', `现金跑道 ${months}（band critical）：被迫融资/出售资产压力`, null, null)])
  }
  if (cr.band === 'warning') {
    return signal('forced-sale', 'moderate', [ev('factor-cash-runway', `现金跑道 ${months}（band warning）：融资/出售压力上升`, null, null)])
  }
  return null // band ok（burn 但跑道充足）→ 无被迫出售压力
}

/** asTarget·资产吸引力：分位 <50% → 资产便宜（收购方愿买）；高位 → 无信号。 */
export function scoreTargetAttractiveness(percentile) {
  if (!percentile || percentile.status !== 'ok') return null
  const raw = percentile.percentile10y
  if (raw == null) return null // 同 scoreCycleTiming：缺失不可算
  const pct = Number(raw)
  if (!Number.isFinite(pct) || pct >= PERCENTILE_MID) return null // ≥50%：资产不便宜 → 不作为标的吸引力证据
  const title = `主商品「${percentile.seriesName ?? percentile.commodityRef ?? ''}」10 年分位 ${pct}%`
  if (pct < PERCENTILE_LOW) {
    return signal('attractive-asset', 'strong', [ev('factor-commodity-percentile', `${title}（低位：资产便宜，收购方动机强）`, null, null)])
  }
  return signal('attractive-asset', 'moderate', [ev('factor-commodity-percentile', `${title}（中低区间：资产估值合理）`, null, null)])
}

// ── 候选池（同商品链 output 边共边公司）────────────────────────────────────
/** T 的 output 商品 ref（commodity_ref || from_ref，与 l2Signal 同口径）。 */
function outputCommodityRefs(db, ticker) {
  try {
    const rows = db.prepare(`SELECT from_ref, commodity_ref FROM entity_relations WHERE to_ref = ? AND kind = 'output'`).all(ticker)
    return [...new Set(rows.map((r) => r.commodity_ref || r.from_ref).filter(Boolean))]
  } catch {
    return []
  }
}

/** 与 T 共享任一 output 商品的相邻公司（排除自身**及其同名双上市**），附各自 output 边证据 URL。
 * 实测：只排除自身 ticker 不够——0857.HK 的池里躺着 601857.SS（同一家公司的
 *  A 股），点句写成「与中国石油同商品链」而该页就是中国石油；0883.HK 同款（600938.SS）。
 *  剔除口径 = 归一化名称键交集（ownKeys，与 layer-signals 同业剔除同源）。 */
function poolMembers(db, refs, exclude, ownKeys = new Set()) {
  if (!refs.length) return []
  const ph = refs.map(() => '?').join(',')
  let rows
  try {
    rows = db.prepare(`
      SELECT to_ref, from_ref, commodity_ref, note, evidence_url
      FROM entity_relations
      WHERE kind = 'output' AND (from_ref IN (${ph}) OR commodity_ref IN (${ph}))`).all(...refs, ...refs)
  } catch {
    return []
  }
  const seen = new Map()
  for (const r of rows) {
    const ref = r.commodity_ref || r.from_ref
    if (r.to_ref === exclude || !refs.includes(ref)) continue
    if (!seen.has(r.to_ref)) seen.set(r.to_ref, { ref, note: r.note, evidenceUrl: r.evidence_url ?? null })
    else if (!seen.get(r.to_ref).evidenceUrl && r.evidence_url) seen.set(r.to_ref, { ref, note: r.note, evidenceUrl: r.evidence_url })
  }
  const members = [...seen.entries()].map(([ticker, info]) => ({ ticker, ...info }))
  if (!ownKeys.size) return members
  const keysOf = nameKeysOf(db, members.map((m) => m.ticker))
  return members.filter((m) => {
    const k = keysOf.get(m.ticker)
    if (!k?.size) return true // 无名称键（实体行缺失）→ 不剔除（不误删）
    for (const key of k) if (ownKeys.has(key)) return false
    return true
  })
}

/** 成员能力标注（与 scoreBuyerCapability 同源判据 buyerAbilityOf——防同一"能力"两套口径；
 *  「候选买家」列名单用的是 capable，口径分叉会让同一份矛盾从主标签挪到池名单里复现；
 *  B-6：收缩闸同口径传入，池名单与主标签不会分叉）。 */
function memberCapability(db, ticker) {
  const factors = readCompanyFactors(db, ticker, FACTOR_MAX_AGE_MS)
  if (!factors) return { hasCash: false, healthy: false, capable: false, factors: false }
  const cr = factors?.general?.cashRunway
  const fh = factors?.general?.financialHealth
  const hasCash = cr?.status === 'fcf-positive'
  const healthy = fh?.verdict === 'strong'
  return { hasCash, healthy, capable: buyerAbilityOf(factors?.general, cashQualityOf(db, ticker)) != null, factors: true }
}

/** 池化信号强度：n 池成员数（asBuyer 口）→ strong/moderate/weak/null。 */
function poolStrength(n) {
  if (n >= POOL_STRONG) return 'strong'
  if (n >= POOL_MODERATE) return 'moderate'
  if (n >= 1) return 'weak'
  return null
}

// ── C2 源状态直给（qagate根因）────────────────────────────────
// 信号本体是叙述素材（stage-1 口径），源状态（percentile 原始 status/windowMonths/
// note + 各信号语义摘要）进 prompt 上下文作缺口判据（qagate C1 枚举语义表依据），
// 不进 stage-1 叙述口径：真相是「分位 ok（120 月实存）」还是「字段整体缺失」只能由
// 源状态暴露——LLM 从叙述猜必然漂移。
function sourceOf(pp, capSig, timingSig, forcedSig, attrSig, nPool, poolLen, capableLen, maHistory, capGate = null) {
  return {
    percentile: pp ? {
      present: true,
      status: String(pp.status ?? 'missing'),         // ok | no-monthly-data | no-series-bars | …（原样给到）
      commodityRef: pp.commodityRef ?? null,
      seriesName: pp.seriesName ?? null,
      unit: pp.unit ?? null,
      latestDate: pp.latestDate ?? null,
      latestValue: pp.latestValue ?? null,
      windowMonths: Number.isFinite(Number(pp.windowMonths)) ? Number(pp.windowMonths) : null,
      percentile10y: pp.percentile10y ?? null,
      note: pp.note ?? null,                           // 原样（BHP 类为 null）
    } : {
      present: false,
      status: 'missing',                               // 字段整体缺失（要素未构建）≠ no-monthly-data（有 object 但无序列）
      commodityRef: null, seriesName: null, unit: null, latestDate: null, latestValue: null,
      windowMonths: null, percentile10y: null,
      note: 'company_factors 中无 commodityPricePercentile 字段（要素未构建）',
    },
    signals: {
      // capGate（B-6）：能力信号被判据闸拦下时的原因（缺数据不猜 vs 财务收缩不出），
      // 与「present:false」区分——前者是「不可判」，后者是「判定了、判为不出」。
      capability: { present: Boolean(capSig), strength: capSig?.strength ?? null, ...(capGate ? { gate: capGate } : {}) },
      timing: { present: Boolean(timingSig), strength: timingSig?.strength ?? null, effective: Boolean(timingSig) },
      forcedSale: { present: Boolean(forcedSig), strength: forcedSig?.strength ?? null },
      attractiveAsset: { present: Boolean(attrSig), strength: attrSig?.strength ?? null },
      pool: { present: nPool > 0, members: nPool },
      poolBuyers: { present: poolLen > 0, members: poolLen, capable: capableLen },
      maHistory: { status: maHistory.status, note: maHistory.note, items: (maHistory.items ?? []).length },
    },
  }
}

// ── 主入口 ────────────────────────────────────────────────────────────────
export function computeMaSignals(db, ticker, opts = {}) {
  const empty = () => ({
    ticker,
    caveat: '并购动机信号为状态性提示（能力+窗口），非 A→B 配对断言；矿点坐标数据未入库（0/15），配对判定不在本信号范围',
    source: sourceOf(null, null, null, null, null, 0, 0, 0, { status: 'missing', note: '无近期并购报道数据（批 5 未回填）', items: [] }),
    asBuyer: { able: false, signals: [], pool: [] },
    asTarget: { pressured: false, signals: [], pool: [] },
    maHistory: { status: 'missing', note: '无近期并购报道数据（批 5 未回填）', items: [] },
  })
  try {
    if (!db) return empty()
    const factors = readCompanyFactors(db, ticker, FACTOR_MAX_AGE_MS)
    const quality = cashQualityOf(db, ticker) // B-6 收缩闸输入（company_fundamentals；缺 → null 不启用）
    const pp = factors?.industry?.commodityPricePercentile
    const refs = outputCommodityRefs(db, ticker)
    const ownKeys = ownNameKeys(db, ticker) // 池内剔除本公司同名双上市
    const pool = poolMembers(db, refs, ticker, ownKeys)
      .map((m) => ({ ...m, label: companyLabelOf(db, m.ticker), commodityZh: commodityEntryFor(m.ref)?.nameZh ?? m.ref, ...memberCapability(db, m.ticker) }))
      .sort((a, b) => String(a.ticker).localeCompare(String(b.ticker)))

    // asBuyer 侧
    const capSig = scoreBuyerCapability(factors, quality)
    // 闸门原因（只读审计字段，不进叙述）：fcf-positive 但财务收缩 → 不出能力信号
    const capGate = !capSig && factors?.general?.cashRunway?.status === 'fcf-positive' && contractingOf(quality)
      ? 'earnings-contraction'
      : null
    const timingSig = scoreCycleTiming(pp)
    const buyerSignals = [capSig, timingSig, null].filter(Boolean)
    const nPool = pool.length
    if (nPool > 0) {
      buyerSignals.push(signal('pool', poolStrength(nPool),
        pool.slice(0, 2).map((m) => ev(`pool-${m.ticker}`, `${m.label}·${m.commodityZh}·output 边相邻（同商品链候选池）`, null, m.evidenceUrl))))
    }
    const hasBuyerAbility = buyerSignals.some((s) => s.kind === 'capability')

    // asTarget 侧
    const forcedSig = scoreForcedSale(factors?.general?.cashRunway)
    const attrSig = scoreTargetAttractiveness(pp)
    const targetSignals = [forcedSig, attrSig, null].filter(Boolean)
    const capable = pool.filter((m) => m.capable)
    if (pool.length > 0) {
      const cn = capable.length
      const st = cn >= POOL_BUYERS_STRONG ? 'strong' : cn >= POOL_BUYERS_MODERATE ? 'moderate' : 'weak'
      const note = cn > 0
        ? `候选池 ${cn}/${pool.length} 家具备并购能力（fcf 为正或财务健康 strong）`
        : `候选池 ${pool.length} 家暂无能力买家（factor 缺失或未达标）`
      targetSignals.push(signal('pool-buyers', st, [ev('pool-buyers', note, null, null)]))
    }

    // 并购史佐证列（公司级；缺失/失败只标注不编造）
    const mh = factors?.industry?.maHistory
    let maHistory = { status: 'missing', note: '无近期并购报道数据（批 5 未回填）', items: [] }
    if (mh?.status) {
      if (mh.status === 'ok') {
        const items = (mh.items ?? []).slice(0, HISTORY_TOP).map((it) => ({
          title: truncate(String(it?.title ?? ''), 90),
          date: seendateOf(it?.seendate),
          url: /^https?:\/\//.test(String(it?.url ?? '')) ? it.url : null,
        })).filter((it) => it.title)
        maHistory = { status: 'ok', note: mh.note || `GDELT 近期并购/收购相关报道 ${(mh.items ?? []).length} 条（近 90 天快照，非公司全史）`, items }
      } else if (mh.status === 'no-results') {
        maHistory = { status: 'no-results', note: mh.note || 'GDELT 近期无并购/收购相关报道命中（覆盖有限，不作结论）', items: [] }
      } else {
        maHistory = { status: 'error', note: '并购史检索未完成（GDELT 不可用）——非「无数据」结论', items: [] }
      }
    }

    return {
      ticker,
      caveat: '并购动机信号为状态性提示（能力+窗口），非 A→B 配对断言；矿点坐标数据未入库（0/15），配对判定不在本信号范围',
      source: sourceOf(pp, capSig, timingSig, forcedSig, attrSig, nPool, pool.length, capable.length, maHistory, capGate),
      asBuyer: {
        able: hasBuyerAbility,
        signals: buyerSignals,
        pool: pool.map((m) => ({ ticker: m.ticker, label: m.label, commodityRef: m.ref, commodityZh: m.commodityZh, capable: m.capable, hasCash: m.hasCash, healthy: m.healthy, factorsOk: m.factors })),
      },
      asTarget: {
        pressured: targetSignals.some((s) => s.kind === 'forced-sale'),
        signals: targetSignals,
        pool: capable.map((m) => ({ ticker: m.ticker, label: m.label, commodityRef: m.ref, commodityZh: m.commodityZh, hasCash: m.hasCash, healthy: m.healthy })),
      },
      maHistory,
    }
  } catch {
    return empty()
  }
}
