/**
 * 项目档案 + 可比公司表 · 展示层纯函数与枚举文案。
 *
 * 事实源：深度档案单卡（默认精选档 + 展开态可比表段）——
 * 文案/挑选规则/断言口径全按此执行；数据形状
 * GET /api/stock/project-profile / peer-table（组件内 fetch，不进 newsStore）。
 *
 * 枚举文案与 server/project-meta.mjs 存在已知差异：
 * - stage chip 文案与 PROJECT_STAGE_LABELS 一致。
 * - relation chip 文案 = {同类可比, 先例, 同区}；服务端 PEER_RELATION_LABELS
 * 为 {未来生产可比, 交易先例, 同区域竞争}——不同。
 * - 资源置信档 = {推断级, 指示级, 实测级}；服务端 RESOURCE_CONFIDENCE_LABELS
 * 为 {推断, 推定, 实测}——不同。 */

// ── A 端点模块级 TTL 缓存 + in-flight 去重─────────────
// 两个消费方同屏共存：深度档案卡（ProjectProfileCard）+ 决策行催化槽（DecisionStrip
// 的 license_events 未来项）。同 ticker 同屏只发一次（10 分钟窗口兜同一标签页反复切股/
// 展开；失败不写缓存、错误不固化——同 LayerAttributionCard C9 惯例）。
const PROFILE_TTL_MS = 10 * 60_000
const profileCache = new Map<string, { at: number; data: ProjectProfilePayload }>()
const profileInFlight = new Map<string, Promise<ProjectProfilePayload>>()

/** TTL 内缓存命中（同步；命中即零占位零闪烁）。 */
export function getProjectProfileCached(ticker: string): ProjectProfilePayload | null {
  const hit = profileCache.get(ticker)
  return hit && Date.now() - hit.at < PROFILE_TTL_MS ? hit.data : null
}

/** 带缓存的 A 端点读取（契约不变：GET /api/stock/project-profile?ticker=）。 */
export async function fetchProjectProfileCached(ticker: string): Promise<ProjectProfilePayload> {
  const hit = getProjectProfileCached(ticker)
  if (hit) return hit
  const running = profileInFlight.get(ticker)
  if (running) return running
  const p = fetch(`/api/stock/project-profile?ticker=${encodeURIComponent(ticker)}`)
    .then((r) => {
      if (!r.ok) throw new Error(`project-profile ${r.status}`)
      return r.json() as Promise<ProjectProfilePayload>
    })
    .then((data) => {
      profileCache.set(ticker, { at: Date.now(), data })
      return data
    })
  profileInFlight.set(ticker, p)
  p.finally(() => profileInFlight.delete(ticker)).catch(() => {})
  return p
}

/** A 端点 params 行（架构：一字段一行=字段级引用台账）。 */
export interface ProjectParam {
  field: string
  value: number | string | null
  unit?: string | null
  field_confidence?: string | null
  extraction_source?: string | null
  context_snippet?: string | null
  evidence: { url: string | null; title?: string | null; date?: string | null }
}

/** 许可演化行（license_events，独立小表不并入 events 树干）。 */
export interface LicenseEventItem {
  date: string
  action: string
  authority?: string | null
  case_reference?: string | null
  outcome?: string | null
  note?: string | null
  evidence: { url: string | null; title?: string | null; date?: string | null }
}

/** A 端点 projects 行。 */
export interface ProjectAssetItem {
  project_id: string
  asset_name: string
  commodity_ref?: string | null
  location?: string | null
  stage?: string | null
  license_stage?: string | null
  ownership_pct?: number | null
  params?: ProjectParam[] | null
  params_total?: number
  license_events?: LicenseEventItem[] | null
  /** 情景 schema 本阶段恒为空（rows=0）。 */
  scenarios?: unknown
  sensitivity_bands?: unknown[] | null
}

/**
 * 旁路动态值引用（读时合并）。
 *
 * 服务端在响应组装时直读既有旁路表（company_fundamentals / stock_market），**有值**才带
 * `value`（+ cash 另附 `currency`、两者都附 `as_of`）；无行 / 无值 / payload 损坏保持
 * 引用形态（只有 `source`/`ticker`）——**前端据此区分「有真值」与「库内无该票行」**，
 * 而不是把前者渲染成「—」（深度档案「现金 —」三只全空，而值一直在载荷里）。 */
export interface DynamicViewRef {
  source: string
  ticker: string
  value?: number | null
  /** 源报表币种（如 USD/CNY）——**不是**上市市场计价币种，勿用 currencyOf 推断替代。 */
  currency?: string | null
  /** 旁路行 fetched_at（ISO） */
  as_of?: string | null
}

/** GET /api/stock/project-profile 响应。 */
export interface ProjectProfilePayload {
  ticker: string
  company_ref: string
  projects: ProjectAssetItem[]
  dynamic_views?: { cash?: DynamicViewRef } | null
}

/** B 端点可比行（参数零复制；缺失字段 = null 诚实空态）。 */
export interface PeerRowItem {
  company_ref: string
  asset_name?: string | null
  stage?: string | null
  relation: string
  relation_note?: string | null
  evidence_url?: string | null
  params: Record<string, number | string | null>
  /** 字段级证据 URL（主角行由项目档案 params 带出，每值锚自身原文；
 * 可比行零复制缺省 → 回退行级 evidence_url）。 */
  paramEvidence?: Record<string, { url?: string | null }> | null
  exit_note?: string | null
  dynamic_views?: {
    market_cap?: DynamicViewRef
    cash?: DynamicViewRef
  } | null
}

/** GET /api/stock/peer-table 响应。 */
export interface PeerTablePayload {
  subject: { company_ref: string; asset_name?: string | null }
  rows: PeerRowItem[]
}

/* ── 阶段/关系/置信/许可 枚举文案（唯一事实源） ── */

/** stage chip（设计中性与阶段/涨跌无关）。
 * 文案清扫 S27：dfs 白化为「可行性研究」（DFS 矿业标准词非财经通识）；tooltip 保留缩写。
 * 注：server/project-meta.mjs PROJECT_STAGE_LABELS（已无消费方）仍为技术词 'DFS'，不影响本展示层。 */
export const PROJECT_STAGE_LABELS: Record<string, string> = {
  exploration: '勘探', dfs: '可行性研究', approval: '审批', construction: '建设',
  production: '生产', care_maintenance: '维护保养', suspended: '暂停',
}

/** dfs 缩写 tooltip。 */
export const STAGE_ABBREV_TITLE: Record<string, string> = {
  dfs: 'DFS（Definitive Feasibility Study，可行性研究）',
}

/** relation chip（见文件头双写分歧注记）。 */
export const PEER_RELATION_LABELS: Record<string, string> = {
  peer_future_producer: '同类可比', precedent: '先例', competes_in_region: '同区',
}

/** 资源置信档（inferred 必须显式「推断级」）。 */
export const RESOURCE_CONFIDENCE_LABELS: Record<string, string> = {
  indicated: '指示级', inferred: '推断级', measured: '实测级',
}

/** 许可当前态自由短文本 → 已知 slug 映射；未知原样展示（诚实，不编造语义）。 */
export const LICENSE_STAGE_LABELS: Record<string, string> = {
  redetermination: '重审中', review: '审核中', approved: '已批准', suspended: '已暂停', revoked: '已吊销',
}

/** 许可时间线 action 短词固定表；other→事件原文（原样）。 */
export const LICENSE_ACTION_LABELS: Record<string, string> = {
  approved: '批准', appeal_filed: '上诉', judgment: '判决',
  redetermination_requested: '重审请求', rejection: '驳回',
}

/** 交易类型枚举短词（deal_type：买卖 vs farm-in）；未知原样展示（诚实，不编造语义）。
 * 文案清扫 S27：「农入协议」= farm-in 直译怪词 → 「入股协议」。 */
export const DEAL_TYPE_LABELS: Record<string, string> = {
  outright: '直接收购', farmin: '入股协议',
}

/** 字段值置信标注：只有 low 标注「低置信」（high/medium 无标注）。 */
export const LOW_NOTE = '低置信'

/* ── 精选 4 参数（机检断言 纯函数） ── */

const FIELDS_T1 = ['reserve_ore_mt', 'silver_grade_gpt', 'dfs_npv', 'dfs_irr'] as const
const FIELDS_T2 = ['dfs_capex_initial', 'dfs_aisc', 'dfs_lom_years',
  'contained_silver_moz', 'dfs_payable_silver_moz', 'resource_oz_aeq'] as const

function hasContent(p: ProjectParam | undefined): boolean {
  return Boolean(p && p.value != null && p.value !== '')
}

/** 精选 = （非空序） + （非空序补齐），截 4；非空 < 4 显示实有，禁止空行凑数。 */
export function pickFeaturedParams(params: ProjectParam[] | null | undefined): ProjectParam[] {
  const by = new Map((params ?? []).map((p) => [p.field, p]))
  const out: ProjectParam[] = []
  for (const fields of [FIELDS_T1, FIELDS_T2]) {
    for (const f of fields) {
      const p = by.get(f)
      if (hasContent(p)) out.push(p!)
      if (out.length >= 4) return out.slice(0, 4)
    }
  }
  return out
}

/** 主项目 = params_total max（平手 project_id 升序取前）。 */
export function mainProjectOf(projects: ProjectAssetItem[]): ProjectAssetItem | null {
  if (!projects.length) return null
  let best = projects[0]
  for (let i = 1; i < projects.length; i++) {
    const b = projects[i]
    const bn = Number(b.params_total ?? 0)
    const an = Number(best.params_total ?? 0)
    if (bn > an || (bn === an && b.project_id < best.project_id)) best = b
  }
  return best
}

/* ── 值格式化 ── */

/** 数值小数位：<1000 保留原精度至多第 2 位（45.0→45）；千分位不用（值域小）。 */
export function fmtNum(v: number | string): string {
  const n = Number(v)
  if (!Number.isFinite(n)) return String(v)
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/** ≥1000 缩写：1 位有效至多 2 位小数（1.04B/2.39B；2000→2B）。 */
function fmtBigUnit(v: number): string {
  const x = v / 1000
  return Number.isInteger(x) ? String(x) : x.toFixed(2).replace(/\.?0+$/, '')
}

/**
 * 参数值渲染（unit 字段原文 + 币种前缀规则表）：A$m→A$M/A$B、USD/oz→US$…/oz、
 * %→…%、years→… 年、g/t、Mt、Moz、Moz AgEq→Moz（银当量）；未知 unit 尾随空格原样。
 * P3-2：AgEq 值后缀明标「（银当量）」——与同卡「含银金属量 93.5Moz」
 * 并列易混（275Moz 银当量 vs 93.5Moz 银）；值后缀而非标签，纯展示零口径变更。
 * 非数值参数（value 为文本，如案号/工艺/路径注记）原样展示。 */
export function fmtParamValue(param: ProjectParam): string {
  const v = param.value
  if (typeof v !== 'number') return v == null ? '' : String(v)
  if (!Number.isFinite(v)) return String(v)
  const unit = param.unit ?? ''
  switch (unit) {
    case 'A$m': return v >= 1000 ? `A$${fmtBigUnit(v)}B` : `A$${fmtNum(v)}M`
    case 'USD/oz': return `US$${fmtNum(v)}/oz`
    case '%': return `${fmtNum(v)}%`
    case 'years': return `${fmtNum(v)} 年`
    case 'g/t': return `${fmtNum(v)} g/t`
    case 'Mt': return `${fmtNum(v)}Mt`
    case 'Moz': return `${fmtNum(v)}Moz`
    case 'Moz AgEq': return `${fmtNum(v)}Moz（银当量）`
    case '': return fmtNum(v)
    default: return `${fmtNum(v)} ${unit}`
  }
}

/* ── 分组/字段中文标签（→ 储量 → DFS 经济 → 融资 → 许可） ── */

export const PARAM_GROUP_ORDER = ['资源', '储量', 'DFS 经济', '融资', '许可'] as const

export const PARAM_GROUPS: Record<string, string> = {
  resource_oz_aeq: '资源', resource_grade_gpt: '资源', resource_date: '资源', resource_note: '资源',
  reserve_ore_mt: '储量', silver_grade_gpt: '储量', contained_silver_moz: '储量',
  reserve_date: '储量', reserve_change: '储量',
  dfs_publish_date: 'DFS 经济', dfs_capex_initial: 'DFS 经济', dfs_npv: 'DFS 经济',
  dfs_irr: 'DFS 经济', dfs_lom_years: 'DFS 经济', dfs_aisc: 'DFS 经济',
  dfs_payable_silver_moz: 'DFS 经济', dfs_operating_profit: 'DFS 经济',
  dfs_silver_price_assumption: 'DFS 经济', metallurgy_note: 'DFS 经济',
  financing_paths: '融资', deal_type: '融资', deal_note: '融资', license_stage: '许可',
}

/**
 * 字段基础标签；NPV/AISC 的率与窗口折叠由 labelOfParam 处理（折叠式样）。
 *
 * 补录存量未映射键（此前落 `labelOfParam` 兜底、原样显英文键，
 * 实测实拍「asset_lat / asset_lon」）。词表来源 = server/industry-templates.mjs 各行业
 * 模板的 label 字段 + scripts/seed-phase2-minerals.mjs 的 unit/ctx（不新造语义，只缩短）：
 * - asset_lat / asset_lon：坐标轴（extract-asset-coords 派生，unit 为度）；
 * - resource_confidence：JORC 资源置信档（measured/indicated/inferred）；
 * - ownership_pct：权益比例（主表列同名，参数台账里也有行）；
 * - TREO/P₂O₅ 品位族（稀土/磷矿模板）：资源量/储量的 TREO、P₂O₅ 品位；
 * - 产能/产量/成本族：年产能、年产量、单位现金成本、全成本、NdPr 占比/氧化物产能、
 * 处理产能、WPA（副产湿法磷酸）产能与 P₂O₅ 浓度。
 * 仍未映射的键（如未来新列）按 labelOfParam 兜底原样显示，不静默丢弃。 */
export const FIELD_LABELS: Record<string, string> = {
  resource_oz_aeq: '资源量', resource_grade_gpt: '资源品位', resource_date: '资源量日期', resource_note: '资源注记',
  reserve_ore_mt: '储量', silver_grade_gpt: '品位', contained_silver_moz: '含银金属量',
  reserve_date: '储量日期', reserve_change: '储量变化',
  dfs_publish_date: 'DFS 发布', dfs_capex_initial: '初始 Capex', dfs_npv: 'NPV', dfs_irr: 'IRR',
  dfs_lom_years: 'LOM', dfs_aisc: 'AISC', dfs_payable_silver_moz: 'LOM 应付银',
  dfs_operating_profit: 'LOM 运营利润', dfs_silver_price_assumption: '基准银价', metallurgy_note: '冶金',
  financing_paths: '融资路径', deal_type: '交易类型', deal_note: '交易结构', license_stage: '当前态',
  // 补录
  asset_lat: '纬度', asset_lon: '经度',
  resource_confidence: '资源置信档', ownership_pct: '权益比例',
  resource_treo_pct: '资源 TREO 品位', reserve_treo_pct: '储量 TREO 品位',
  resource_p2o5_pct: '资源 P₂O₅ 品位', reserve_p2o5_pct: '储量 P₂O₅ 品位',
  ndpr_pct_of_treo: 'NdPr 占 TREO', annual_ndpr_oxide_tpa: 'NdPr 氧化物年产能',
  plant_capacity_tpa: '年产能', processing_capacity_mtpa: '处理产能',
  wpa_capacity_tpa: 'WPA 年产能', wpa_p2o5_pct: 'WPA P₂O₅ 浓度',
  annual_output_amt: '年产量', cash_cost_usd_unit: '单位现金成本', aisc_full_cost_kg: '全成本',
}

/**
 * 折叠参数（不独立成行，信息并入主行展示—— 折叠式样）：
 * dfs_npv_rate → NPV{rate}% 标签；dfs_npv_tax_note → 值后（税前/税后）；
 * dfs_aisc_window → AISC（前 N 年）标签；dfs_lom_phases → LOM 值后（两阶段）；
 * capex_currency / assessment_unit / dfs_silver_price_unit → 币种信息已含于 unit，不成行。 */
export const FOLD_FIELDS = new Set([
  'dfs_npv_rate', 'dfs_npv_tax_note', 'dfs_aisc_window', 'dfs_lom_phases',
  'capex_currency', 'assessment_unit', 'dfs_silver_price_unit',
])

export function foldedParams(params: ProjectParam[] | null | undefined): ProjectParam[] {
  return (params ?? []).filter((p) => !FOLD_FIELDS.has(p.field))
}

const AISC_WINDOW_LABELS: Record<string, string> = { '5y': '前 5 年', '3y': '前 3 年', '10y': '前 10 年' }

/** 标签折叠（NPV 折扣率 / AISC 窗口）。rate/window 一律升格为文本（low/high 不影响标签）。 */
export function labelOfParam(param: ProjectParam, allParams: ProjectParam[]): string {
  const by = new Map(allParams.map((p) => [p.field, p]))
  if (param.field === 'dfs_npv') {
    const rate = by.get('dfs_npv_rate')?.value
    return rate != null && rate !== '' ? `NPV${fmtNum(rate)}%` : 'NPV'
  }
  if (param.field === 'dfs_aisc') {
    const win = by.get('dfs_aisc_window')?.value
    if (win != null) {
      const w = AISC_WINDOW_LABELS[String(win)] ?? String(win)
      return `AISC（${w}）`
    }
    return 'AISC'
  }
  return FIELD_LABELS[param.field] ?? param.field
}

/** 值折叠（NPV 税口径 / LOM 阶段）：值串后追加（税前/税后/两阶段）。 */
export function valueOfParam(param: ProjectParam, allParams: ProjectParam[]): string {
  let s = fmtParamValue(param)
  const by = new Map(allParams.map((p) => [p.field, p]))
  // 许可当前态为自由短文本（seed 存 slug 如 'redetermination'）：映射中文，未知原样（诚实）。
  if (param.field === 'license_stage' && typeof param.value === 'string') {
    s = LICENSE_STAGE_LABELS[param.value] ?? param.value
    return s
  }
  // 交易类型为枚举短值（outright/farmin）：映射中文，未知原样（诚实）。
  if (param.field === 'deal_type' && typeof param.value === 'string') {
    s = DEAL_TYPE_LABELS[param.value] ?? param.value
    return s
  }
  if (param.field === 'dfs_npv') {
    const tax = by.get('dfs_npv_tax_note')?.value
    if (tax === 'pretax') s = `${s}（税前）`
    else if (tax === 'post_tax') s = `${s}（税后）`
    else if (tax != null && tax !== '') s = `${s}（${String(tax)}）`
  }
  if (param.field === 'dfs_lom_years') {
    const phases = by.get('dfs_lom_phases')?.value
    if (phases != null && phases !== '') s = `${s}（${String(phases)}）`
  }
  return s
}

/** 权属展示（N%）。 */
export function ownershipText(pct: number | null | undefined): string | null {
  if (pct == null) return null
  if (pct >= 100) return '全资'
  if (pct > 0) return `持有 ${fmtNum(pct)}%`
  return null
}

/* ── 可比行（+ 行 2 参数组/旁路对） ── */

/** 行 2 参数固定列序。 */
export const PEER_COL_ORDER = ['resource_oz_aeq', 'silver_grade_gpt', 'dfs_capex_initial', 'dfs_irr'] as const

/** 可比行参数格（≤3 格按列序非空优先，空位补）。 */
export interface PeerParamCell {
  /** 展示文本；null = 缺省位（渲染 —，非参数值节点无链接）。 */
  text: string | null
  /** 关系依据 URL（行级 evidence_url；可比参数零引用列， 依行内 URL 回溯）。 */
  href: string | null
  /** 资源置信档词（仅资源量格； inferred →「推断级」显式，断言）。 */
  confidence?: string | null
}

export function peerParamCells(row: PeerRowItem): PeerParamCell[] {
  const nonEmpty: PeerParamCell[] = []
  for (const f of PEER_COL_ORDER) {
    let v = row.params?.[f]
    // 品位列键名口径（连带 1）：可比同伴行（/ASL）品位值存于 resource_grade_gpt（资源品位）
    // 本项目行（SVL 主角行）存于 silver_grade_gpt（储量品位）——silver 优先、resource 兜底；
    // 「有键则渲染、无键显 —」通用化（无键 = null → 缺位），键名统一归设计/数据侧。
    if ((v == null || v === '') && f === 'silver_grade_gpt') v = row.params?.resource_grade_gpt ?? null
    if (v == null || v === '') continue
    let text = ''
    if (f === 'resource_oz_aeq') text = `${fmtNum(v)}Moz（银当量）`
    else if (f === 'silver_grade_gpt') text = `${fmtNum(v)} g/t`
    else if (f === 'dfs_capex_initial') text = `A$ ${fmtNum(v)}M` // 币种口径注记：ASX 可比通行 A$； 数据全空 + 契约无币种列，见上报
    else text = `${fmtNum(v)}%` // dfs_irr
    nonEmpty.push({
      text,
      href: row.paramEvidence?.[f]?.url ?? row.evidence_url ?? null,
      confidence: f === 'resource_oz_aeq' ? confidenceLabel(row.params?.resource_confidence as string | null) : null,
    })
    if (nonEmpty.length >= 3) break
  }
  while (nonEmpty.length < 3) nonEmpty.push({ text: null, href: null })
  return nonEmpty
}

/** 资源置信档词：inferred/indicated/measured → 档位词；未知/缺失 → null（无标注）。 */
export function confidenceLabel(raw: string | null | undefined): string | null {
  return raw ? (RESOURCE_CONFIDENCE_LABELS[raw] ?? null) : null
}

/* ── 出口注记 exit_note（主句可见 + 引注口径第二行小注） ── */

/** 主句 = 首分句（到：/：/；/；/— 为止）——150 字整段 truncate+title 触屏零可达的修法：
 * 主句内联可见、完整段仍进 title（桌面悬停可读全文）。无分隔符时整段即主句。 */
export function exitNoteLead(note: string | null | undefined): string {
  return (String(note ?? '').split(/[：:；;—]/)[0] ?? '').trim()
}

/** 引注口径小注 = 含「引注口径」的破折号补充句（如「说明 A$1.192B 为引注口径，官方对价结构如上」）；
 * 无 → null（不渲染第二行）。 */
export function exitNoteCite(note: string | null | undefined): string | null {
  const m = String(note ?? '').match(/[—-]*\s*([^—\-；;。]*引注口径[^；;。]*)/)
  const cite = m?.[1]?.trim()
  return cite || null
}

/**
 * 主角行（本司行，可比段首位）：主体 = peer-table 的 subject（company_ref/asset_name），
 * 参数 = 项目档案主项目（同源同值，不重复读 peer-table subject 字段值——B 端点 subject 不带参数）。
 * relation 空串 = 前端约定「无关系标注」不渲染 chip（本司无「同类可比/先例/同区」同行关系；
 * 设计 「本司行保留」/，SVL 行四行要求）。
 *
 * cash：本司行的旁路现金值来自 **project-profile 载荷自身**
 * （readProjectProfile 的 dynamic_views.cash——同一响应同一源，零额外请求）；要填就填
 * 真实引用（含 value/currency/as_of），无值/未传则保持 null（调用方回退「—」）。 */
export function subjectPeerRow(
  subject: { company_ref: string; asset_name?: string | null } | null | undefined,
  main: ProjectAssetItem | null | undefined,
  cash?: DynamicViewRef | null,
): PeerRowItem | null {
  if (!subject || !main) return null
  const params: Record<string, number | string | null> = {}
  const paramEvidence: Record<string, { url?: string | null }> = {}
  for (const p of main.params ?? []) {
    if (p.value == null || p.value === '') continue
    params[p.field] = p.value
    if (p.evidence?.url) paramEvidence[p.field] = { url: p.evidence.url }
  }
  return {
    company_ref: subject.company_ref,
    asset_name: subject.asset_name ?? main.asset_name ?? null,
    stage: main.stage ?? null,
    relation: '',
    relation_note: null,
    evidence_url: main.params?.find((p) => p.evidence?.url)?.evidence?.url ?? null,
    params,
    paramEvidence,
    exit_note: null,
    dynamic_views: cash ? { cash } : null,
  }
}

/* ── 大数缩写（与 OverviewPane fmtBig 同口径：亿/万；旁路快照数值不着涨跌色） ── */

/** 与 OverviewPane 内 fmtBig 同口径（个股卡片市值行）。未来收敛为单一导出。 */
export function fmtBigCN(v?: number | null): string | null {
  if (v == null || !Number.isFinite(v) || v <= 0) return null
  const abs = Math.abs(v)
  if (abs >= 1e12) return `${(v / 1e12).toFixed(2)} 万亿`
  if (abs >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
  return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
}
