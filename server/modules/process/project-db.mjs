// 深度研究数据底座·项目档案 helper 层。
//
// 边界（红线）：
//   - 只写本批 7 表（project_assets / project_asset_params / license_events /
//     peer_rows / supply_demand_facts / external_views；project_scenarios 只建 schema
//     本阶段 0 行——不设 upsert）；
//   - 绝不触碰 /api/state 组装（assembleState / mergeStatePayload / persistState 零改动）
// ——防 story 签名/ETag 污染（规范硬约束）；
//   - 数值回写只发生在 upsertProjectAssetParam 内（同一事务，field 映射表）——
// 主表数字列 = params 最新值聚合缓存，单真源 = params（规范）；
// - 读组装按规范契约形状；高频旁路合并（market_cap/cash）只以 {source,ticker}
// 引注旁路引用（「不复制数值」），绝不回写本批表（只读合并——真实值由前端
//     走既有旁路端点读取，StockMarketPanel 同款组件内 fetch 模式）。
//
// 幂等（对应幂等键）：
//   - upsert 全部 ON CONFLICT DO UPDATE，created_at 首次落定不覆盖；
//   - param 键 = (project_id, field, evidence_url, extraction_date)：同日同文档重跑覆盖
//     （id 稳定），隔日重抽 = 新行留档（版本语义）；
// - id 生成规则照抄规范注释（ppar-/lee-/peer-/sdf-/ev- 前缀 + sha1 截断）。

import { createHash } from 'node:crypto'

const nowIso = () => new Date().toISOString()
const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex')
const fromJson = (raw, dflt) => {
  if (raw == null || raw === '') return dflt
  try { return JSON.parse(raw) ?? dflt } catch { return dflt }
}

// ── 报告基准币与汇率落定常量────────────────────────────────
// 背景：params 表按披露原币存（ARU capex/NPV 全为 USD），报告层展示需换算 A$——此前无统一
// FX 层，换汇假设 0.66/0.709 两档并存（deep-research 报告自身前后不自洽，7% 差）。
// 本次落定：深研批 A 常量 FX = 0.709（USD per AUD，即 1 AUD = 0.709 US$），
//   USD→AUD 换算 = value / 0.709（实证：US$1,859M / 0.709 = A$2,622M ≈ A$2.62B ✓）。
// 诚实标注：0.709 是「深研批 A 落定常量」（取自报告层口径，非 RBA 官方背书）；换汇时机敏感，
//   报告层使用时应把 fx 字段（率+方向+注）一并带出、按 evidence_date 标注 asOf。
// 其余货币对（USD↔CNY、AUD↔CNY）无落定常量 → 导出保持原币 + fx:null（诚实：不换算），
//   报告层需另行确立（遗留项）。
export const PARAM_FX = {
  AUDUSD: {
    numerator: 'USD',
    denominator: 'AUD',
    rate: 0.709,
    note: '批 A 落定常量 0.709 USD per AUD（报告层口径；非官方背书，时机敏感）',
  },
}

/** 报告基准币：按交易所后缀判定（矿业 A股外全按 A$ 口径，人民币公司 CNY）。'.AX'→AUD、'.SS'/'.SZ'→CNY、'.HK'→HKD；未知 → null（导出侧保持原币）。 */
export function reportBaseCurrencyFor(companyRef) {
  const ref = String(companyRef ?? '').toUpperCase()
  if (ref.endsWith('.AX')) return 'AUD'
  if (ref.endsWith('.SS') || ref.endsWith('.SZ')) return 'CNY'
  if (ref.endsWith('.HK')) return 'HKD'
  return null
}

/** FX 换算（仅已登记货币对；未登记返回 null = 不换算，诚实保持原币）。 */
function fxConvert(value, fromCurrency, toCurrency) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (fromCurrency === toCurrency) return { value, rate: null, note: null }
  const pair = fromCurrency === 'USD' && toCurrency === 'AUD' ? 'AUDUSD' : null
  if (!pair) return null
  const fx = PARAM_FX.AUDUSD
  // USD→AUD：1 USD 换 1/0.709 AUD
  return { value: value / fx.rate, rate: fx.rate, note: fx.note }
}

// ── 版本权威规则───────────────────────────────────────────
// 同一 (project, field) 多值并存（实测 ARU dfs_npv = 1729/1859/2327 三版本；IRR 17.2/18.1；
//   capex 1191/1226/US$1.6b——3 处 7-15% 数字差全因取旧版/异币种）→ 必须定义「权威行」，
// 报告层取值规则单一化。判定序：
//   1) extraction_source 类型优先级：dfs 文档(0) > 公告-文档正文(1) > 公告-gps 坐标(2) >
//      third_party(3) > grid-converted(4) > wikipedia-fallback(5)；
//      ——注：extraction_source 由 paramRowsFromLlm 按 URL 形态落（PDF 均计 dfs_document），
// 「dfs 文档 > 公告」的口径即「PDF 全文公告 > 网页公告」，与句式的
//         「DFS 文档/结果公告优先级」一致（annual report/20-F 都是官方 PDF 全文）。
//   2) evidence_date DESC（发布日期）、3) extraction_date DESC（抽取日=版本留档序）。
// 实现：applyParamVersionAuthority 幂等后处理——权威行打 params_version='latest-v1'、
// superseded=0；历史/被覆盖行 superseded=1（**不删除**，留档可查—— 版本语义）。
//   主表最新值聚合（upsertProjectAssetParam 内）同步改按 superseded 优先。
// 注意：写侧幂等（重复跑结果一致）；导出侧（exportProjectDeepData）以同一判定函数
//   实时计算权威行，不依赖标记列（种子刚插入未跑权威批时也能取对值）。
const EXTRACTION_SOURCE_RANK = [
  'dfs_document', 'announcement', 'announcement-gps', 'third_party', 'grid-converted', 'wikipedia-fallback',
].reduce((m, s, i) => ((m[s] = i), m), {})

export function paramAuthorityRank(row) {
  return EXTRACTION_SOURCE_RANK[row?.extraction_source ?? ''] ?? 99
}

/** 版本权威后处理（幂等）：对某项目全部 params 行按 (field, 判定序) 标记权威/历史。写侧调用。 */
export function applyParamVersionAuthority(db, projectId) {
  const rows = db.prepare(`SELECT * FROM project_asset_params WHERE project_id = ?`).all(projectId)
  const byField = new Map()
  for (const r of rows) {
    if (!byField.has(r.field)) byField.set(r.field, [])
    byField.get(r.field).push(r)
  }
  const picks = []
  for (const [field, list] of byField) {
    if (list.length <= 1) continue // 单版本无标记必要
    list.sort((a, b) =>
      paramAuthorityRank(a) - paramAuthorityRank(b) ||
      String(b.evidence_date ?? '').localeCompare(String(a.evidence_date ?? '')) ||
      String(b.extraction_date ?? '').localeCompare(String(a.extraction_date ?? '')))
    picks.push({ winner: list[0], losers: list.slice(1) })
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const { winner, losers } of picks) {
      db.prepare(`UPDATE project_asset_params SET params_version = 'latest-v1', superseded = 0, updated_at = ? WHERE id = ?`)
        .run(nowIso(), winner.id)
      for (const l of losers) {
        db.prepare(`UPDATE project_asset_params SET superseded = 1, params_version = COALESCE(params_version, 'pre-v1'), updated_at = ? WHERE id = ?`)
          .run(nowIso(), l.id)
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* 连接级故障照抛原错误 */ }
    throw err
  }
  return picks.length
}


// 纯 DB 只读组装 + dynamic_views 旁路直读（company_fundamentals/stock_market 各一次），
// 466 只无 project 行的票也要端点命中一次才能「空 → 前端不渲染卡」；浏览点选会被高频放大。
// 60s TTL 与「页面日更无轮询」语义匹配。写路径（upsertX 四件套）主动失效同 ticker 键。
// 两表均为真正有界 LRU：命中刷新顺序，过期读立即删除，写入时按时间/批次清扫其余过期项。
const PROJECT_CACHE_TTL_MS = 60_000
const PROJECT_CACHE_MAX = 256
const profileCacheByTicker = new Map() // ticker → { at, value }；Map 迭代顺序即 LRU 顺序
const peerCacheByTicker = new Map()
let projectCacheWrites = 0
let lastProjectCacheSweepAt = 0

function sweepProjectCaches(now) {
  for (const cache of [profileCacheByTicker, peerCacheByTicker]) {
    for (const [key, entry] of cache) if (now - entry.at >= PROJECT_CACHE_TTL_MS) cache.delete(key)
  }
  lastProjectCacheSweepAt = now
}

function projectCacheGet(cache, key, now) {
  const cached = cache.get(key)
  if (!cached) return null
  if (now - cached.at >= PROJECT_CACHE_TTL_MS) { cache.delete(key); return null }
  cache.delete(key)
  cache.set(key, cached)
  return cached.value
}

function projectCacheSet(cache, key, value, now) {
  cache.delete(key)
  cache.set(key, { at: now, value })
  projectCacheWrites++
  if (now - lastProjectCacheSweepAt >= PROJECT_CACHE_TTL_MS || projectCacheWrites >= 64) {
    projectCacheWrites = 0
    sweepProjectCaches(now)
  }
  while (cache.size > PROJECT_CACHE_MAX) cache.delete(cache.keys().next().value)
}

/** 只读观测：容量/TTL 与实际条目数；不改变两个读 helper 的返回形状。 */
export function projectCacheInfo() {
  const slot = (cache) => ({ size: cache.size, capacity: PROJECT_CACHE_MAX, ttlMs: PROJECT_CACHE_TTL_MS })
  return { profile: slot(profileCacheByTicker), peer: slot(peerCacheByTicker) }
}

/** 失效：按 ticker（write helper 用），或全清（ticker==null，备用极端场景）。 */
export function invalidateProjectCache(ticker) {
  if (ticker != null) {
    const key = String(ticker).trim().toUpperCase()
    profileCacheByTicker.delete(key)
    peerCacheByTicker.delete(key)
  } else {
    profileCacheByTicker.clear()
    peerCacheByTicker.clear()
    projectCacheWrites = 0
    lastProjectCacheSweepAt = 0
  }
}

/** project_id → company_ref（'SVL.AX:bowdens' → 'SVL.AX'；parse 失败返回 null 全清不精准但安全）。 */
const companyRefOfProject = (projectId) => {
  const pid = String(projectId ?? '')
  const i = pid.indexOf(':')
  return i > 0 ? pid.slice(0, i) : (pid || null)
}
// JSON 列（byproducts/sensitivity_bands/evidence_refs）容忍数组/对象输入，序列化落库。
const coerceValue = (v) => (v != null && typeof v === 'object' ? JSON.stringify(v) : v)

// 通用 upsert：cols = 可写业务列（不含 created_at/updated_at，两者内部管理）。
function upsert(db, table, conflictCols, cols, row) {
  const provided = cols.filter((c) => row[c] !== undefined && row[c] !== null)
  const now = nowIso()
  const sql = `INSERT INTO ${table} (${provided.join(',')}, created_at, updated_at)
    VALUES (${provided.map(() => '?').join(',')}, ?, ?)
    ON CONFLICT(${conflictCols}) DO UPDATE SET
      ${provided.map((c) => `${c}=excluded.${c}`).join(',\n      ')}${provided.length ? ',' : ''}
      updated_at=excluded.updated_at`
  db.prepare(sql).run(...provided.map((c) => coerceValue(row[c])), row.created_at ?? now, now)
}

// ── project_assets（主表，一份项目一行）─────────────────────────────────
const ASSET_COLS = [
  'project_id', 'company_ref', 'asset_name', 'commodity_ref',
  'location', 'lat', 'lon', 'ownership_pct', 'ownership_note',
  'stage', 'resource_oz_aeq', 'resource_grade_gpt', 'resource_date',
  'resource_confidence', 'resource_note', 'reserve_ore_mt', 'silver_grade_gpt',
  'contained_silver_moz', 'reserve_date', 'reserve_change', 'byproducts',
  'dfs_publish_date', 'dfs_capex_initial', 'capex_currency', 'dfs_npv',
  'dfs_npv_rate', 'dfs_npv_tax_note', 'dfs_irr', 'dfs_lom_years', 'dfs_lom_phases',
  'dfs_aisc', 'dfs_aisc_window', 'dfs_payable_silver_moz', 'dfs_operating_profit',
  'dfs_silver_price_assumption', 'dfs_silver_price_unit', 'dfs_recovery_pct',
  'metallurgy_note', 'assessment_unit', 'sensitivity_bands', 'license_stage',
  'financing_paths', 'deal_type', 'deal_note', 'evidence_url', 'evidence_title',
  'evidence_date', 'extraction_source', 'field_confidence', 'source',
]

export function upsertProjectAsset(db, row) {
  upsert(db, 'project_assets', 'project_id', ASSET_COLS, row)
  invalidateProjectCache(row?.company_ref ?? companyRefOfProject(row?.project_id))
}

// ── project_asset_params（字段级引用台账真源）────────────────────────────
const PARAM_COLS = [
  'id', 'project_id', 'field', 'value', 'value_text', 'unit', 'currency',
  'context_snippet', 'extraction_source', 'field_confidence', 'evidence_url',
  'evidence_title', 'evidence_date', 'extraction_date',
  'params_version', 'superseded', // v25.1（版本权威标记，缺省列由DDL默认/upsert过滤兜底）
]

// field（= 主表列名字典）→ 主表可回写列。params 是单真源：主表数字列为最新值聚合缓存
// （规范），由本 helper 同一事务原子维护。只映射「参数类」列——project_id/
// evidence_*/source/asset_name 等身份与元数据列不收（不属于抽取参数）。
const PARAM_FIELD_TO_COLUMN = {
  // 资源/储量
  resource_oz_aeq: 'resource_oz_aeq', resource_grade_gpt: 'resource_grade_gpt',
  resource_date: 'resource_date', resource_confidence: 'resource_confidence',
  resource_note: 'resource_note', reserve_ore_mt: 'reserve_ore_mt',
  silver_grade_gpt: 'silver_grade_gpt', contained_silver_moz: 'contained_silver_moz',
  reserve_date: 'reserve_date', reserve_change: 'reserve_change',
  // 所有权 / 当前许可态
  ownership_pct: 'ownership_pct', license_stage: 'license_stage',
  // DFS 经济参数
  dfs_publish_date: 'dfs_publish_date', dfs_capex_initial: 'dfs_capex_initial',
  capex_currency: 'capex_currency', dfs_npv: 'dfs_npv', dfs_npv_rate: 'dfs_npv_rate',
  dfs_npv_tax_note: 'dfs_npv_tax_note', dfs_irr: 'dfs_irr', dfs_lom_years: 'dfs_lom_years',
  dfs_lom_phases: 'dfs_lom_phases', dfs_aisc: 'dfs_aisc', dfs_aisc_window: 'dfs_aisc_window',
  dfs_payable_silver_moz: 'dfs_payable_silver_moz', dfs_operating_profit: 'dfs_operating_profit',
  dfs_silver_price_assumption: 'dfs_silver_price_assumption', dfs_silver_price_unit: 'dfs_silver_price_unit',
  dfs_recovery_pct: 'dfs_recovery_pct', metallurgy_note: 'metallurgy_note',
  assessment_unit: 'assessment_unit',
  // 附属项目 deal / 融资
  financing_paths: 'financing_paths', deal_type: 'deal_type', deal_note: 'deal_note',
  // 资产坐标（data-pipeline：坐标回填走 params 台账——同规范
  // 「数字列 = params 最新值聚合缓存」口径，证据链可回溯）
  asset_lat: 'lat', asset_lon: 'lon',
}

export function upsertProjectAssetParam(db, row) {
  const r = {
    ...row,
    id: row.id ?? `ppar-${sha1(`${row.project_id}|${row.field}|${row.evidence_url}|${row.extraction_date}`).slice(0, 10)}`,
  }
  // 同事务（BEGIN IMMEDIATE）：params 行 upsert + 主表最新值回写，原子不分裂。
  db.exec('BEGIN IMMEDIATE')
  try {
    const asset = db.prepare(`SELECT 1 FROM project_assets WHERE project_id = ?`).get(r.project_id)
    if (!asset) throw new Error(`upsertProjectAssetParam: project_assets 无行 ${r.project_id}（先走 upsertProjectAsset）`)
    upsert(db, 'project_asset_params', 'project_id, field, evidence_url, extraction_date', PARAM_COLS, r)
    const col = PARAM_FIELD_TO_COLUMN[r.field]
    if (col) {
      // 主表最新值聚合：取同 field 权威行（① 判定：superseded=0 优先 + evidence_date DESC,
      // extraction_date DESC——与 applyParamVersionAuthority 同口径），保证「主表列 = params
      // 最新值」不随插入乱序漂移；权威未跑前（superseded 全 0）退化为旧口径。
      const last = db.prepare(`
        SELECT value, value_text FROM project_asset_params
        WHERE project_id = ? AND field = ?
        ORDER BY superseded ASC, COALESCE(evidence_date, '') DESC, extraction_date DESC LIMIT 1`).get(r.project_id, r.field)
      const v = last?.value ?? last?.value_text
      if (v !== undefined && v !== null) {
        db.prepare(`UPDATE project_assets SET ${col} = ?, updated_at = ? WHERE project_id = ?`)
          .run(coerceValue(v), nowIso(), r.project_id)
      }
    }
    db.exec('COMMIT')
    invalidateProjectCache(companyRefOfProject(r.project_id))
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* 回滚失败仅说明连接已坏，原错误照抛 */ }
    throw err
  }
}

// ── license_events（许可演化史，独立小表）───────────────────────────────
const LICENSE_COLS = [
  'id', 'project_id', 'date', 'action', 'authority', 'case_reference', 'outcome',
  'note', 'evidence_url', 'evidence_title', 'evidence_date', 'extraction_source',
  'field_confidence',
]

export function upsertLicenseEvent(db, row) {
  const r = {
    ...row,
    id: row.id ?? `lee-${sha1(`${row.project_id}|${row.date}|${row.action}|${row.case_reference ?? ''}`).slice(0, 10)}`,
  }
  upsert(db, 'license_events', 'id', LICENSE_COLS, r)
  invalidateProjectCache(companyRefOfProject(r.project_id))
}

// ── peer_rows（可比公司标头行，零数值复制）───────────────────────────────
const PEER_COLS = [
  'id', 'company_ref', 'project_ref', 'asset_name', 'stage', 'relation',
  'relation_note', 'evidence_url', 'source',
]

export function upsertPeerRow(db, row) {
  const r = {
    ...row,
    id: row.id ?? `peer-${row.company_ref}-${row.relation}`,
  }
  upsert(db, 'peer_rows', 'id', PEER_COLS, r)
  invalidateProjectCache(r.company_ref)
}

// ── supply_demand_facts（行业供需年度事实行）─────────────────────────────
const SDF_COLS = [
  'id', 'commodity_ref', 'metric', 'year', 'value', 'unit', 'is_qualitative',
  'note', 'source_url', 'source_title', 'as_of',
]

export function upsertSupplyDemandFact(db, row) {
  const r = {
    ...row,
    id: row.id ?? `sdf-${row.commodity_ref}-${row.metric}-${row.year ?? 'qual'}`,
  }
  upsert(db, 'supply_demand_facts', 'id', SDF_COLS, r)
}

// ── external_views（外部引注）───────────────────────────────────────────
const EV_COLS = [
  'id', 'category', 'quote', 'source_url', 'source_title', 'as_of', 'stance', 'note',
]

export function upsertExternalView(db, row) {
  const r = {
    ...row,
    id: row.id ?? `ev-${sha1(`${row.category}|${row.source_url}|${row.quote}`).slice(0, 10)}`,
  }
  upsert(db, 'external_views', 'id', EV_COLS, r)
}

// ── 读组装（规范契约形状；全旁路，不进 /api/state）────────────────────────

// dynamic_views 只读合并（.5小修）：响应时直读既有旁路表
// （company_fundamentals / stock_market）把最新值合并进 dynamic_views 条目——有值填
// {source,ticker,value,as_of}（cash 另附 currency），无行/无值/损坏 payload 保持引用形态
// {source,ticker}（诚实空态，前端渲染「—」）。零写库：绝不回写本批表（「不复制数值」）。
function cashDynamicView(db, ticker) {
  let row = null
  try { row = db.prepare(`SELECT payload, fetched_at FROM company_fundamentals WHERE ticker = ?`).get(ticker) } catch { return { source: 'company_fundamentals', ticker } }
  if (!row) return { source: 'company_fundamentals', ticker }
  const payload = fromJson(row.payload, null)
  const value = payload?.financial?.totalCash
  if (typeof value !== 'number' || !Number.isFinite(value)) return { source: 'company_fundamentals', ticker }
  return {
    source: 'company_fundamentals',
    ticker,
    value,
    currency: payload?.financial?.currency ?? null,
    as_of: new Date(Number(row.fetched_at)).toISOString(),
  }
}

function marketCapDynamicView(db, ticker) {
  let row = null
  try { row = db.prepare(`SELECT payload, fetched_at FROM stock_market WHERE ticker = ? AND kind = 'snapshot'`).get(ticker) } catch { return { source: 'stock_market', ticker } }
  if (!row) return { source: 'stock_market', ticker }
  const payload = fromJson(row.payload, null)
  const value = payload?.marketCap
  if (typeof value !== 'number' || !Number.isFinite(value)) return { source: 'stock_market', ticker }
  return { source: 'stock_market', ticker, value, as_of: new Date(Number(row.fetched_at)).toISOString() }
}

// A. GET /api/stock/project-profile?ticker=SVL.AX —— 档案卡
export function readProjectProfile(db, ticker) {
  const key = String(ticker).trim().toUpperCase()
  const now = Date.now()
  const cached = projectCacheGet(profileCacheByTicker, key, now)
  if (cached !== null) return cached
  const projects = []
  for (const a of db.prepare(`SELECT * FROM project_assets WHERE company_ref = ? ORDER BY project_id`).all(ticker)) {
    projects.push(projectProfileRow(db, a))
  }
  const value = {
    ticker,
    company_ref: ticker,
    projects,
    // 旁路详情无值时保持引用形态：现金真实值既有 company_fundamentals 旁路表
    // （前端既有端点直读），本批表零数值落库。
    dynamic_views: { cash: cashDynamicView(db, ticker) },
  }
  // 组装成功才缓存（与 portfolio 同款：失败/异常路径不污染缓存）
  projectCacheSet(profileCacheByTicker, key, value, now)
  return value
}

function projectProfileRow(db, a) {
  // params：同 field 多版本时仅传最新一条（读侧口径 = 按 evidence_date DESC,
  // extraction_date DESC 取最新展示，其余留档可查）。
  const params = []
  const seenField = new Set()
  for (const p of db.prepare(`
    SELECT * FROM project_asset_params WHERE project_id = ?
    ORDER BY field, evidence_date DESC, extraction_date DESC`).all(a.project_id)) {
    if (seenField.has(p.field)) continue
    seenField.add(p.field)
    params.push({
      field: p.field,
      value: p.value ?? p.value_text,
      unit: p.unit,
      field_confidence: p.field_confidence,
      extraction_source: p.extraction_source,
      context_snippet: p.context_snippet,
      evidence: { url: p.evidence_url, title: p.evidence_title, date: p.evidence_date },
    })
  }
  const licenseEvents = db.prepare(`SELECT * FROM license_events WHERE project_id = ? ORDER BY date DESC`)
    .all(a.project_id)
    .map((l) => ({
      date: l.date,
      action: l.action,
      authority: l.authority,
      case_reference: l.case_reference,
      outcome: l.outcome,
      // note：此前被丢弃使「note 进 title」无法生效——补映射
      note: l.note ?? null,
      evidence: { url: l.evidence_url, title: l.evidence_title, date: l.evidence_date },
    }))
  const nScenarios = Number(db.prepare(`SELECT COUNT(*) AS c FROM project_scenarios WHERE project_id = ?`).get(a.project_id).c)
  return {
    project_id: a.project_id,
    asset_name: a.asset_name,
    commodity_ref: a.commodity_ref,
    location: a.location,
    stage: a.stage,
    license_stage: a.license_stage,
    ownership_pct: a.ownership_pct,
    params,
    params_total: params.length,
    license_events: licenseEvents,
    // deal 契约字段（3）：v25 表有列（deal_type/deal_note），API 未带——
    // 附属项目行（Calico North/Kramer Hills）由 data-pipeline 补种，此处只映射读侧。
    deal_type: a.deal_type ?? null,
    deal_note: a.deal_note ?? null,
    sensitivity_bands: fromJson(a.sensitivity_bands, []),
    scenarios: { schema: 'ready', rows: nScenarios }, // 本阶段恒 rows=0（零写入）
  }
}

// 可比行自身排除（GPT修，纯函数，导出供单测）：
// 「可比 = 自身」是数据/显示双错——本司在可比段由前端主角行（subjectPeerRow）单独渲染，
// 若 peer_rows 里再有本司行（如 ASL.AX 的 peer_rows 含 ASL.AX:cerro-bayo 且商品域
// 匹配），可比段会把本司列两次。设计口径：
// 「可比表主角行，peer_rows 不含自身」）由此函数在读取边界强制。
// 大小写/空白归一后比较（ticker 存储为 Yahoo 式大写，容错不放松语义）。
export function excludeSelfPeerRows(rows, subjectRef) {
  const self = String(subjectRef ?? '').trim().toUpperCase()
  return (rows ?? []).filter((r) => String(r?.company_ref ?? '').trim().toUpperCase() !== self)
}

// B. GET /api/stock/peer-table?ticker=SVL.AX —— 可比公司表
export function readPeerTable(db, ticker) {
  const key = String(ticker).trim().toUpperCase()
  const now = Date.now()
  const cached = projectCacheGet(peerCacheByTicker, key, now)
  if (cached !== null) return cached
  const subjectAsset = db.prepare(`SELECT * FROM project_assets WHERE company_ref = ? ORDER BY project_id LIMIT 1`).get(ticker) ?? null
  const subject = { company_ref: ticker, asset_name: subjectAsset?.asset_name ?? null }
  // 可比域过滤：同行用同伴（跟主角同商品序列）或纯先例行（project_ref 空 = 无参数真源）。
  const subjectCommodity = subjectAsset?.commodity_ref ?? null
  const peerRows = db.prepare(`
    SELECT pr.*, pa.asset_name AS pa_asset, pa.stage AS pa_stage, pa.commodity_ref AS pa_commodity,
           pa.resource_oz_aeq, pa.resource_grade_gpt, pa.resource_confidence,
           pa.reserve_ore_mt, pa.silver_grade_gpt, pa.contained_silver_moz,
           pa.dfs_capex_initial, pa.dfs_npv, pa.dfs_irr, pa.dfs_aisc,
           pa.dfs_lom_years, pa.dfs_payable_silver_moz
    FROM peer_rows pr LEFT JOIN project_assets pa ON pa.project_id = pr.project_ref
    WHERE (pr.project_ref IS NULL OR pa.commodity_ref = ?)
    ORDER BY pr.relation, pr.company_ref`).all(subjectCommodity)
  const exitNoteStmt = db.prepare(`SELECT note FROM license_events WHERE project_id = ? ORDER BY date DESC LIMIT 1`)
  const rows = peerRows.map((pr) => ({
    company_ref: pr.company_ref,
    // 有价值真源（project_ref 非空）时以项目行为准（参数以 project_ref 行查），
    // peer 行字段是展示冗余备份
    asset_name: pr.project_ref ? (pr.pa_asset ?? pr.asset_name) : pr.asset_name,
    stage: pr.project_ref ? (pr.pa_stage ?? pr.stage) : pr.stage,
    relation: pr.relation,
    relation_note: pr.relation_note,
    evidence_url: pr.evidence_url,
    // 参数以 project_ref 行查（零复制；缺省字段=null 诚实空态， B 注释）
    params: {
      resource_oz_aeq: pr.resource_oz_aeq ?? null,
      resource_grade_gpt: pr.resource_grade_gpt ?? null,
      resource_confidence: pr.resource_confidence ?? null,
      reserve_ore_mt: pr.reserve_ore_mt ?? null,
      silver_grade_gpt: pr.silver_grade_gpt ?? null,
      contained_silver_moz: pr.contained_silver_moz ?? null,
      dfs_capex_initial: pr.dfs_capex_initial ?? null,
      dfs_npv: pr.dfs_npv ?? null,
      dfs_irr: pr.dfs_irr ?? null,
      dfs_aisc: pr.dfs_aisc ?? null,
      dfs_lom_years: pr.dfs_lom_years ?? null,
      dfs_payable_silver_moz: pr.dfs_payable_silver_moz ?? null,
    },
    // ADT 先例档出口记录（' 被收购私有化'）来自 license_events.note
    exit_note: pr.project_ref ? (exitNoteStmt.get(pr.project_ref)?.note ?? null) : null,
    // 只读合并：有旁路值带 value/as_of，无值保持引用形态
    dynamic_views: {
      market_cap: marketCapDynamicView(db, pr.company_ref),
      cash: cashDynamicView(db, pr.company_ref),
    },
  }))
  // 可比行自身排除（本司行由前端主角行单独渲染；ASL.AX 实测 peer_rows 含自身）
  const value = { subject, rows: excludeSelfPeerRows(rows, ticker) }
  projectCacheSet(peerCacheByTicker, key, value, now)
  return value
}

// 金银比派生旁路序列（T2深研调研定案：零成本现算，无新源）。
// 口径：SPOT-AU / SPOT-AG 的 LBMA 美元日频（kind='spot-daily-usd'，同源同日更，
// 均为 USD/oz）逐日相除。纯读计算、零写库；序列缺口诚实——任一侧缺值即跳日，不插值。
// 返回最近 days 个共同日期（默认 30，clamp 1..365）；任一序列缺失 → null（调用方兜底）。
// 与 readCommodityMarket（db/access.mjs）同源同口径，但本模块不引 access（旁路只读直查，
// 同 readSupplyDemand 风格；不设 TTL——新鲜度由写路径保证，读侧永远给尽库内数据）。
export function goldSilverRatio(db, days = 30) {
  const n = Math.min(365, Math.max(1, Number.isFinite(days) && days >= 1 ? Math.floor(days) : 30))
  const loadBars = (symbol) => {
    const row = db.prepare(`SELECT payload FROM commodity_market WHERE symbol = ? AND kind = 'spot-daily-usd'`).get(symbol)
    if (!row) return null
    try {
      const p = JSON.parse(row.payload)
      return Array.isArray(p?.bars) ? p.bars : null
    } catch {
      return null
    }
  }
  const auBars = loadBars('SPOT-AU')
  const agBars = loadBars('SPOT-AG')
  if (!auBars || !agBars) return null
  const agByDate = new Map(agBars.map((b) => [b.date, b.price]))
  const series = []
  for (const b of auBars) {
    const auPrice = Number(b.price)
    const agPrice = agByDate.has(b.date) ? Number(agByDate.get(b.date)) : null
    if (!Number.isFinite(auPrice) || auPrice <= 0) continue
    if (agPrice == null || !Number.isFinite(agPrice) || agPrice <= 0) continue // 缺口不插值
    series.push({ date: b.date, value: Number((auPrice / agPrice).toFixed(4)) })
  }
  series.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0))
  const tail = series.slice(-n)
  const last = tail[tail.length - 1] ?? null
  return {
    implemented: true,
    kind: 'gold-silver-ratio',
    pair: { numerator: 'SPOT-AU', denominator: 'SPOT-AG' },
    unit: '黄金/白银（LBMA USD/oz 日频，同日相除）',
    asOf: last ? last.date : null,
    current: last ? last.value : null,
    series: tail,
  }
}

// ── D. 深研数据导出契约：报告层接口 ─────────────────────────
// 规则：每条数值行必须带 evidence 三元 {url, title, date}——任一缺失 →
//   value:null + verified:false（诚实空态，报告层绝不输出点不开的数字）；三元齐且值在 →
//   verified:true。一条行 = {value, value_text, unit, currency, as_of, source, verified,
// evidence, fx, converted}——对应的「{value, currency, asOf, source}」+ 回溯三元。
// 币种统一：value 按 reportBaseCurrencyFor 落到报告基准币；已登记 FX 对（USD→AUD，
//   0.709, PARAM_FX.AUDUSD）换算并带 fx 注记；未登记对保持原币（converted:false, fx:null）
//   ——诚实：不拿没落定的汇率硬换算。
// 版本：权威行 = 库内标注（applyParamVersionAuthority 后 superseded=0）优先；标注未跑时
//   回退「判定序实时计算」（同一比较器：来源类型 rank → evidence_date → extraction_date）
//   ——导出永远拿到单一权威值，不随标记批次执行先后漂移。
// 幂等：纯读，零写库。零性能税：profileCache 60s 缓存不接本函数（报告层低频调用）。
const paramSortKey = (r) =>
  `${String(paramAuthorityRank(r)).padStart(2, '0')}|${String(r.evidence_date ?? '').slice(0, 20)}|${String(r.extraction_date ?? '').slice(0, 20)}`

function authoritativeParamRow(db, projectId) {
  const rows = db.prepare(`SELECT * FROM project_asset_params WHERE project_id = ?`).all(projectId)
  const out = new Map()
  for (const r of rows) {
    const cur = out.get(r.field)
    const isMarkedWinner = r.params_version === 'latest-v1' && r.superseded === 0
    if (cur) {
      // 已标权威的字段：只认标记赢家（superseded 行永不回选；无标记时按判定序比较）
      if (isMarkedWinner) out.set(r.field, r)
      else if (cur.params_version !== 'latest-v1') {
        if (r.superseded === 1) continue // 显式历史行跳过
        if (!cur.isMarkedWinner && paramSortKey(r) > paramSortKey(cur)) out.set(r.field, r)
      }
    } else {
      out.set(r.field, {
        ...r,
        isMarkedWinner, // 内部比较标记（不落输出）
      })
    }
  }
  return out
}
// 币种换算适用面：只换算「纯货币金额」（unit 无 '/'、且币种前缀 US$/A$ 加量级后缀 m/bn/k），
//   Unit rate（US$/kg、US$/lb、US$/t、US$/oz…，unit 含 '/'）**不换算**——单位成本在业内
// 通用披露币（USD），换算成 A$ 既破坏可比性也引入假精度（换算示例只针对
//   NPV/capex 类金额：US$1,859M / 0.709 = A$2,622M）。
const UNIT_RATE_RE = /\//
const UNIT_CURRENCY_AMOUNT_RE = /^(US\$|A\$|USD|AUD|CNY)(m|bn|b|k)?$|[\d\s]*(US\$|A\$)(m|bn|b|k|m$)/
const isCurrencyAmountUnit = (unit) =>
  typeof unit === 'string' && unit.length > 0 && !UNIT_RATE_RE.test(unit) && UNIT_CURRENCY_AMOUNT_RE.test(unit.trim())

// base 币种单位符号（换算后 unit 前缀同换）：AUD→A$、CNY→¥、HKD→HK$、USD→US$。
const BASE_CURRENCY_SYMBOL = { AUD: 'A$', CNY: '¥', HKD: 'HK$', USD: 'US$' }

function exportParamRow(r, baseCurrency) {
  const evidence = { url: r.evidence_url, title: r.evidence_title, date: r.evidence_date }
  const tripleOk = Boolean(r.evidence_url && r.evidence_title && r.evidence_date)
  const rawValue = typeof r.value === 'number' ? r.value : null
  let value = tripleOk ? rawValue : null // 契约：三元缺任一 → 值置空（诚实）
  const isMoneyAmount = isCurrencyAmountUnit(r.unit)
  let currency = tripleOk ? (r.currency ?? (isMoneyAmount && baseCurrency ? baseCurrency : null)) : null
  let converted = false
  let fx = null
  let unit = r.unit ?? null
  if (tripleOk && rawValue != null && baseCurrency && r.currency && r.currency !== baseCurrency
      && isMoneyAmount) {
    const c = fxConvert(rawValue, r.currency, baseCurrency)
    if (c) {
      value = Math.round(c.value * 100) / 100
      converted = true
      currency = baseCurrency
      fx = { rate: c.rate, note: c.note }
      // 单位前缀随币种换（US$m → A$m），让报告层字符串直读
      const sym = BASE_CURRENCY_SYMBOL[baseCurrency]
      if (sym && typeof unit === 'string') unit = unit.replace(/^(US\$|A\$|HK\$|USD|AUD)/i, sym)
    }
  }
  const hasData = value != null || (r.value_text != null && r.value_text !== '')
  return {
    field: r.field,
    value, // 数值（三元缺失 → null，诚实）
    value_text: r.value_text ?? null,
    unit,
    currency,
    as_of: r.evidence_date ?? null,
    source: r.extraction_source ?? null,
    verified: tripleOk && hasData,
    converted,
    fx, // {rate,note} 或 null（货币金额 + 已登记 FX 对才换算）
    evidence,
  }
}

export function exportProjectDeepData(db, ticker) {
  const key = String(ticker).trim().toUpperCase()
  const baseCurrency = reportBaseCurrencyFor(key)
  const assets = db.prepare(`SELECT * FROM project_assets WHERE company_ref = ? ORDER BY project_id`).all(key)
  const projects = assets.map((a) => {
    const params = authoritativeParamRow(db, a.project_id)
    const rows = []
    for (const r of params.values()) rows.push(exportParamRow(r, baseCurrency))
    rows.sort((x, y) => x.field.localeCompare(y.field))
    return {
      project_id: a.project_id,
      asset_name: a.asset_name,
      commodity_ref: a.commodity_ref,
      stage: a.stage,
      base_currency: baseCurrency,
      params: rows,
      // ⑤：情景表本阶段 v0 不做——schema-only，报告层「敏感性」章诚实省略
      scenarios: { schema: 'ready', rows: Number(db.prepare(`SELECT COUNT(*) AS c FROM project_scenarios WHERE project_id = ?`).get(a.project_id).c), note: '报告层省略（等报告层生成率>50% 再立项 B；schema-only）' },
    }
  })
  // 契约异常 = evidence 三元不齐的行（数值/文本行同判）；三元齐但值缺失（诚实空态）不算违约。
  const missingEvidence = []
  for (const p of projects) for (const r of p.params) {
    if (!(r.evidence.url && r.evidence.title && r.evidence.date)) {
      missingEvidence.push({ project_id: p.project_id, field: r.field, missing: ['url', 'title', 'date'].filter((k) => !r.evidence[k]) })
    }
  }
  return { contract: 'blueline-deep-export-v1', ticker: key, generated_at: nowIso(), base_currency: baseCurrency, projects, missing_evidence: missingEvidence }
}

export function readSupplyDemand(db, commodityRef) {
  const facts = db.prepare(`
    SELECT * FROM supply_demand_facts WHERE commodity_ref = ?
    ORDER BY metric, year, id`).all(commodityRef)
    .map((f) => {
      const base = { metric: f.metric }
      if (f.is_qualitative) {
        base.is_qualitative = true
        base.note = f.note
      } else {
        base.year = f.year
        base.value = f.value
        base.unit = f.unit
      }
      base.source = { url: f.source_url, title: f.source_title, as_of: f.as_of }
      return base
    })
  const externalViews = db.prepare(`SELECT * FROM external_views ORDER BY category, as_of, id`).all()
    .map((v) => ({
      category: v.category,
      quote: v.quote,
      stance: v.stance,
      source_url: v.source_url,
      as_of: v.as_of,
    }))
  return {
    commodity_ref: commodityRef,
    facts,
    external_views: externalViews,
    // 金银比（T2 定案：SPOT-AU/SPOT-AG LBMA 美元日频都已入册，逐日相除零成本现算；
    // 纯读、缺口不插值；数据缺失时明示未实施而非静默缺席）
    ratio: goldSilverRatio(db, 30) ?? {
      implemented: false,
      note: '金银比派生序列不可用：SPOT-AU/SPOT-AG 的 spot-daily-usd（LBMA 美元日频）缺失',
    },
  }
}
