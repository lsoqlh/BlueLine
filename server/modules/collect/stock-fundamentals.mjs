// 个股财务摘要——GET /api/stock/fundamentals 的
// 纯函数视图层：把 company_fundamentals 的 Yahoo quoteSummary payload 压成前端表用摘要。
//
// 数据源边界（诚实优先，改前先读）：
//   · 真源 = company_fundamentals 旁路表（scripts/backfill-company-fundamentals.mjs 回填，
//     免费零配额、fetched_at 24h 幂等）。本模块**零 IO**——只做形状转换。
//   · years 只有 收入/净利 两列：payload.incomeHistory（v4 起）为 4 财年 {year,revenue,
//     netIncome}，Yahoo 免费模块不提供逐年毛利率/现金流/负债率——**不发明**（缺列不补零）。
//     毛利率/经营现金流/负债率只存在于 TTM 档（grossMargins / freeCashflow / debtToEquity，
//     Yahoo financialData 口径：freeCashflow 为自由现金流，非经营现金流 OCF——如实按源字段名）。
//   · 无行（ETF/未覆盖/未回填）→ null（端点回 fundamentals:null，不发明零值）。
//
// 展示口径：金额原样（分/元单位由前端按 currency 格式化）；比率类为小数（0.8592 = 85.92%），
// 与 payload 逐字节一致——本模块不做四舍五入/换算（避免与「真源」产生第二套数值）。
//
// ──：增速字段口径不可核────────────────────────────────────
// `revenueGrowth` / `earningsGrowth` 从 TTM 白名单**移出**（进 unverifiedTtm），理由见
// FUNDAMENTALS_UNVERIFIED_TTM_KEYS 注释——它们的比较基期既非本模块逐年档可算出的
// FY 同比、也非季度档可算出的单季/半年同比，与同屏逐年表系统性矛盾（盲测三票全复现）。
// 源值原样保留在 unverifiedTtm（不删数据），待基期确认后可复位。
//
// 另两条展示抑制规则（suppressed 字段，前端按 key 整行隐藏）：
// · 金融业（保险/银行/再保险/房贷）套制造业比率无语义（C-2）；
// · ROA 与 ROE/有息负债率不闭合（C-1：688363差5.3倍）——见 closureSuppressedKeys。

/** TTM 档白名单键（顺序即前端列序建议；不在表内的键一律不透出——防 payload 膨胀/误用）。 */
export const FUNDAMENTALS_TTM_KEYS = [
  'totalRevenue', 'grossMargins', 'operatingMargins', 'profitMargins', 'ebitda',
  'freeCashflow', 'totalCash', 'totalDebt', 'debtToEquity', 'currentRatio', 'quickRatio',
  'returnOnEquity', 'returnOnAssets', 'currency',
]

/**
 * 口径未核实的 TTM 键——单独返回、默认不进展示白名单。
 *
 * 实证（实库 + Yahoo实时复取，样本12票含保险/银行/矿业/互联网）：
 *   Yahoo `financialData.revenueGrowth` / `earningsGrowth` 的确是「同比」，但**比较基期源端未
 *   标注**，且两种可核对的候选都对不上——既不是本模块逐年档可算的 FY 同比，也不是季度档
 *   可算的**单季同比/近四季 TTM 同比/半年同比**（三票全部符号相反）：
 *     · 0883.HK 逐年 收入 −5.3%/净利 −11.5%，源报 **+25.6% / +42.9%**
 *       （季度档单季同比 +20.7%/+43.8%、近四季 TTM +10.5%/+29.7%——都对不上源值，只有盈利
 *        的「单季同比」接近源值，收入仍差 4.9pp）；
 *     · 601318.SS 逐年 净利 +6.5%，源报 +52.6%（单季同比 +66.6%、半年 −12.5%、近四季 −19.4%）；
 *     · 0857.HK 逐年 收入 −2.5%/净利 −4.5%，源报 +13.5% / +47.3%（单季同比 −3.9%/−4.1%）。
 *   源端的 `financialsChart` 季度档本身也不全（港股仅 4 个季度、A 股半年报口径缺 Q1/Q3、
 *   部分票 revenue 恒 0），无法用存量字段把源值反推出来 → 基期不可核实。
 *   同源旁证：源字段偶发极端值（2628.HK/601628.SS 营收 +153.7%、盈利 +849%），
 *   按逐年表反推不成立（FY 同比 +44.1%），进一步说明源口径与展示档不是同一套。
 *
 * 处理（「诚实降级」）：**不进 ttm 白名单**（前端按白名单渲染整行，故默认不显示），
 * 值仍原样返回在 unverifiedTtm（附 reason）供审计/后续复位——不猜、不换算、不改写源值。
 */
export const FUNDAMENTALS_UNVERIFIED_TTM_KEYS = ['revenueGrowth', 'earningsGrowth']

/** 不核实原因（前端如需展示该行可作 title/注解文本）。 */
export const BASIS_UNVERIFIED_REASON = '源字段未标注同比比较基期，与同屏逐年表算出的同比符号相反（源口径与展示档不可核对）'

/** 金融业抑制集合说明（前端按 key 隐藏整行；reason 为展示用短语）。 */
const FINANCIAL_NOT_APPLICABLE = {
  grossMargins: '金融业无毛利率口径',
  currentRatio: '金融业资产负债表无流动/非流动划分',
  quickRatio: '金融业资产负债表无流动/非流动划分',
}

/**
 * 金融业判据（GICS industry，payload.profile.industry）。**只覆盖保险/银行/再保险/房贷**：
 * 这三类的资产负债表没有流动/非流动划分、没有营业成本口径（ C-2 实锤：601318 寿险页显示
 * 「毛利率 38.91% / 流动比率 0.89 / 速动比率 0.83」）。
 * 刻意不含 Capital Markets / Asset Management / Financial Data & Stock Exchanges——
 * 券商/资管/交易所真有营收成本（0388.HK 交易所毛利率 96.6% 有会计含义），一刀切会误杀。
 */
export const FINANCIAL_INDUSTRY_RE = /(^|\b)(Insurance|Banks|Reinsurance|Mortgage)/i

/** 保险/再保险判据（只用于**口径注的措辞分叉**，不参与任何抑制/过滤）。
 *  为什么分叉：IFRS17 是保险业的新列报准则，对银行/房贷说「IFRS17 切换期」是错提示
 *  ——同一句注记不能用在同一组行业上。分叉依据仍是 GICS industry（非 ticker 硬编码）。 */
export const INSURANCE_INDUSTRY_RE = /(^|\b)(Insurance|Reinsurance)/i

/* ── 口径注（项A/B，「标注」）────────────────────
 * 纪律（改前先读）：
 *   ① **加法字段**：只新增 yearlyBasisNote / ttmKeyNotes，不删不改任何现有值（沿用
 *      unverifiedTtm / suppressed / zeroAsMissingYears 的既有模式）。前端未接线 → 不影响。
 *   ② **命中才输出**（无命中 → null，不发明空对象/空串）；判据一律走行业（GICS industry），
 *      绝不按 ticker 硬编码。
 *   ③ **不作断言**：我们只知道源端**混**，不知道哪一年属于哪一套口径 → 措辞里不得出现
 *      「已按 IFRS17 重述」这类断言，也不得把「无法核对」写成「错误/可疑」
 *      （测试 A26 对措辞做了机器守卫）。
 *   ④ 可见文字与悬停文字分两层（沿用 exDividendUncoveredLabel/Title、snapshotAsOfLabel/Title
 *      的既有惯例）：`note` = 紧凑可见句，`detail` = 悬停/展开用的完整说明（可见文字自足）。
 */

/** 逐年档口径注·保险/再保险版（项 A）。
 * 依据（本站实测，仅存于代码注释，不进用户文案）：601318.SS 的 Yahoo **实时**
 *  逐年营收 2022/2023/2024/2025 = 7,424.18 / 9,137.89 / 5,511.86 / 5,595.02 亿（2023→2024
 *  −39.7%），而库内同一 payload 为 7,638.74 / 8,020.62 / 9,166.15 / 9,278.90 亿——**同一字段在
 *  不同抓取时刻给出两套值**；且净利侧换轨点不在同一处（2022 实时 837.74 亿=旧准则值 vs
 *  库内 1,110.08 亿=IFRS17 重述值，2023-2025 两侧一致）。故只报「混列」+「不仲裁」。 */
export const FINANCIAL_YEARLY_BASIS_NOTE = Object.freeze({
  note: '可能混列新旧列报口径的两套值，本表按源值原样呈现、不作口径仲裁',
  detail: '保险业自 2022 年起进入 IFRS17 列报口径的切换期，源端逐年档可能混列切换前后的两套值。本站实测：同一年的营收在不同抓取时刻可能相差 40% 量级，且营收与净利的换轨年份可能不在同一处。本站无法判定哪一年属于哪一套口径——只按源值原样呈现，不作口径仲裁。',
})

/** 逐年档口径注·其他金融（银行/房贷）版（项 A）——同一类提示，去掉保险专属的 IFRS17 提示，
 *  并且**不带**任何「本站实测」的证据声明：实测样本（同一字段两套值、换轨点不统一）全部来自
 *  保险票，银行/房贷只做保守的可能性提示（不把保险的证据挪用到银行头上）。 */
export const FINANCIAL_YEARLY_BASIS_NOTE_OTHER = Object.freeze({
  note: '可能混列新旧列报口径的两套值，本表按源值原样呈现、不作口径仲裁',
  detail: '金融业逐年档可能混列源端不同列报口径的两套值（同一年的值在不同抓取时刻亦可能不同）。本站无法判定哪一年属于哪一套口径——只按源值原样呈现，不作口径仲裁。',
})

/** 金融股「自由现金流」口径注（项 B）。
 * 依据（4家保险样本）：FCF/收入 = 平安 2.54×、中国人寿 1.64×、
 *  友邦 0.17×、太保 0.15×；映射无误（quotes.mjs 字段名直传、无换算），且 FCF 实时值
 *  与库内完全相同（25,015.05 亿）= 源端持续给出的值、非抖动。4 家中 2 家 > 1× → 不是
 *  全行业通病，故只对命中金融业且该值存在者加注（不抑制、不隐藏）。 */
export const FINANCIAL_FCF_NOTE = Object.freeze({
  note: '含保单/投资类现金流，与营业收入不可直接比较',
  detail: '金融/保险业的现金流结构与一般工商企业不同（含保单与投资类现金流），该值可能大于营业收入。本站没有该股的现金流/资产负债表科目可核对，按源字段原样呈现，不判断其对错。',
})

/** 闭合筛查阈值：|ROE/ROA ÷ (1+D/E)| ≥ 4 判为源 ROA 与 ROE/负债率不自洽（见下）。 */
export const ROA_CLOSURE_LIMIT = 4

/**
 * ROA 与 ROE/有息负债率不闭合的抑制（派 -1）。
 *
 * 事实（非推导）：
 *   · `returnOnEquity` 自洽：601318 ROE 0.13105 × 每股净资产 56.776 × 股数 106.6 亿 = 792 亿
 *     ≈ 源净利 1347.78 亿× 归属比例 / ROE 口径一致；1208.HK、688363.SS 同法同样自洽。
 *   · `returnOnAssets` 不自洽：688363 ROA 0.00557（页面「总资产收益率 0.56%」）：
 *     按 ROE/ROA = 1 + D/E/100 反推权益乘数 5.65，则总资产 = 9.27 亿净利 / 0.00557 ≈ 52 亿，
 *     而同年报口径（净利 2.92 亿 / 每股净资产 14.379 × 4.8168 亿股 = 6.93 亿权益）总资产
 * 应在 7 亿量级——ROA 反推的总资产比权益还小，自相矛盾，与实测「差 5 倍」一致。
 *   · 非金融 441 家中 52 家超 4 倍阈值（含 ROE/ROA 符号相反 9 家 = 净利不可能同时为正负），
 *     故这不是个例。
 *   Yahoo 免费模块**不提供资产负债表**（`balanceSheetHistory` 实测只回 endDate，无科目），
 *   没有第三种字段可以做仲裁 → 无法判定是源公式错还是口径（期末/平均）差异，
 * 据实按「源字段不自洽」抑制，不改写、不重算（红线：不编造替代值）。
 */
function closureSuppressedKeys(src, isFinancial) {
  if (isFinancial) return [] // 金融业权益乘数本就大（银行 12–18x 是常态），该筛查对金融业无鉴别力
  const roe = numOrNull(src.returnOnEquity)
  const roa = numOrNull(src.returnOnAssets)
  if (roe == null || roa == null || roa === 0) return []
  const de = numOrNull(src.debtToEquity) != null ? numOrNull(src.debtToEquity) / 100 : 0
  const q = (roe / roa) / (1 + de)
  if (Number.isFinite(q) && Math.abs(q) >= ROA_CLOSURE_LIMIT) {
    return [{ key: 'returnOnAssets', reason: '源字段与净资产收益率/有息负债率不闭合（口径未明）' }]
  }
  return []
}

// 缺失 → null，**不折成 0**（`Number(null) === 0` 且 `Number.isFinite(0)`
// 为真，旧实现把源端 null 静默折成 0，页面读成「自由现金流 0 / 增速 0.00%」——0 是一个值，
// 缺失是没有值，两者语义不同。实测 1093 freeCashflow / 3908 ebitda / 2359 revenueGrowth
// 等 4 键中招。空串同理（Number('') === 0）。前端 FinancialTable 的 ZERO_AS_MISSING 兜底
// 保留作为纵深防御，但真源在此修正。
const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))

/**
 * 逐年档的「0 = 上游空洞」判据（- 派生项）——只砍**可证伪为空洞**的一类。
 *
 * 判据：某年 revenue == 0，且**同一序列里它前后都还有非零年** → 判上游空洞置 null。
 *   依据：一家有历史收入、之后也恢复收入的公司，单年收入**恰好为 0** 不成立（不是"小"，是"零"）。
 *   实证靶子：2628.HK 2024 revenue = 0.00（2023 6,321.41 亿 / 2025 7,298.87 亿夹着；同一 payload
 *   的 TTM 收入 4,569.34 亿）——若不过滤，逐年表会渲染成「2024 收入 0」，比缺数据更坏。
 *
 * 刻意**不**收的（全库508行扫描的反例，实测12行revenue==0）：
 *   · 序列首年 0、其后非零（6 行）：开发期/未投产公司**真实存在**——688192.SS 2022（迪哲医药类
 *     未商业化）、ELV.AX 2023（2024 才 1.34 亿 AUD）、002044.SZ/002203.SZ/688146.SS 2022；
 *   · 连续多年前缀 0、末尾才出现极小值（A11.AX 2022-2024 全 0，2025 仅 10,645 AUD，微型壳票）：
 *     「当年才开始有收入」与「源端整列为空」离线不可区分 → 诚实优先，保留源值；
 *   · netIncome == 0：全库 0 行命中，且盈亏平衡的 0 是真实取值 → **本条只作用于 revenue**。
 *   另有整列全 0 的疑似空洞（1733.HK 4/4 年 revenue=0 而 TTM 26.6 亿 HKD）——同样落在
 *   「不可区分」侧，本轮**不**自动置空，登记为观察项（见台账）。
 *
 * 与既有口径的关系：前端 ZERO_AS_MISSING **刻意不含** totalRevenue（「临床期零收入公司真实存在」）
 * ——本判据比它更窄（只砍前后非零夹着的 0），两者不冲突、不重复。源值仍留在 payload 供审计，
 * 被判空的年份另由返回值 zeroAsMissingYears 透出（加法字段，前端不渲染不影响）。
 */
function revenueZeroIsUpstreamHole(years, i) {
  if (years[i]?.revenue !== 0) return false
  const before = years.slice(0, i).some((y) => y.revenue != null && y.revenue !== 0)
  const after = years.slice(i + 1).some((y) => y.revenue != null && y.revenue !== 0)
  return before && after
}

/**
 * payload → 摘要（纯函数）。payload 为 null/非对象 → null（诚实空态）。
 * @param {object|null} payload company_fundamentals.payload（Yahoo quoteSummary 归一）
 * @param {number|null} fetchedAt 毫秒时间戳（端点透出 ISO）
 * @returns {{source:string, fetchedAt:string|null, years:Array<{year:string,revenue:number|null,netIncome:number|null}>, zeroAsMissingYears:string[]|null, ttm:object|null, unverifiedTtm:object|null, suppressed:Record<string,string>|null, industry:string|null}|null}
 *   · ttm = 可展示的 TTM 档白名单键（**不含**口径未核实的增速键，见 FUNDAMENTALS_UNVERIFIED_TTM_KEYS）；
 *   · unverifiedTtm = 口径不可核的源字段（增速）；suppressed = 建议整行隐藏的 key → 原因；
 *   · zeroAsMissingYears = 逐年档里「源值 0 被判上游空洞、已按缺失处理」的年份（见
 *     revenueZeroIsUpstreamHole；源值仍在 payload，本字段供审计/后续复位）；
 *   · yearlyBasisNote = 逐年档口径注（{note,detail}；仅金融业且逐年 ≥2 行；见 FINANCIAL_YEARLY_BASIS_NOTE*）；
 *   · ttmKeyNotes = TTM 键 → 口径注（{note,detail}；当前只有金融业的 freeCashflow；见 FINANCIAL_FCF_NOTE）。
 *     前端未接线不影响（加法字段）；两者都只提供文本，判断口径的逻辑**不下放给前端**。
 */
export function buildFundamentalsSummary(payload, fetchedAt = null) {
  if (!payload || typeof payload !== 'object') return null
  const ttmSrc = payload.financial
  const industry = typeof payload.profile?.industry === 'string' ? payload.profile.industry : null
  const isFinancial = !!industry && FINANCIAL_INDUSTRY_RE.test(industry)
  const ttm = {}
  const unverifiedTtm = {}
  const suppressed = {}
  if (ttmSrc && typeof ttmSrc === 'object') {
    for (const k of FUNDAMENTALS_TTM_KEYS) {
      if (k === 'currency') {
        const c = typeof ttmSrc[k] === 'string' ? ttmSrc[k].slice(0, 8) : null
        if (c) ttm[k] = c
        continue
      }
      const v = numOrNull(ttmSrc[k])
      if (v != null) ttm[k] = v
    }
    // 口径未核实的键（增速）：单独返回，不进 ttm 白名单（前端按白名单整行渲染 → 默认不显示）
    for (const k of FUNDAMENTALS_UNVERIFIED_TTM_KEYS) {
      const v = numOrNull(ttmSrc[k])
      if (v != null) unverifiedTtm[k] = v
    }
    // 展示抑制：金融业无语义比率 + ROA 不闭合（两者都只抑制「展示」，值仍留在 ttm 里供审计）
    if (isFinancial) for (const [k, reason] of Object.entries(FINANCIAL_NOT_APPLICABLE)) if (ttm[k] != null) suppressed[k] = reason
    for (const s of closureSuppressedKeys(ttmSrc, isFinancial)) if (ttm[s.key] != null) suppressed[s.key] = s.reason
  }
  // years：incomeHistory 优先（v4 起），回退 earnings.yearly（v3 存量行）
  const src = Array.isArray(payload.incomeHistory) && payload.incomeHistory.length
    ? payload.incomeHistory
    : (Array.isArray(payload.earnings?.yearly) ? payload.earnings.yearly : [])
  const years = src
    .map((y) => ({
      year: String(y?.year ?? y?.date ?? '').slice(0, 8),
      revenue: numOrNull(y?.revenue),
      netIncome: numOrNull(y?.netIncome ?? y?.earnings),
    }))
    .filter((y) => y.year)
  // 逐年档「0 = 上游空洞」判据（见 revenueZeroIsUpstreamHole 注）：夹在非零年之间的 0 置 null。
  const zeroAsMissingYears = []
  for (let i = 0; i < years.length; i++) {
    if (!revenueZeroIsUpstreamHole(years, i)) continue
    zeroAsMissingYears.push(years[i].year)
    years[i].revenue = null
  }
  const hasTtm = Object.keys(ttm).length > 0
  if (!years.length && !hasTtm) return null // 全空 payload = 无可用财务数据（诚实空态）
  const hasUnverified = Object.keys(unverifiedTtm).length > 0
  const hasSuppressed = Object.keys(suppressed).length > 0
  // ── 口径注（项 A/B）：命中才输出；判据走行业（不按 ticker 硬编码）；不删不改任何值 ──
  // A：金融业逐年档（≥2 行才谈得上「混列」）——保险/再保险走含 IFRS17 提示的版本，
  //    银行/房贷走通用版本（对银行说 IFRS17 是错提示）。
  const yearlyBasisNote = isFinancial && years.length >= 2
    ? (industry && INSURANCE_INDUSTRY_RE.test(industry) ? FINANCIAL_YEARLY_BASIS_NOTE : FINANCIAL_YEARLY_BASIS_NOTE_OTHER)
    : null
  // B：金融业且 freeCashflow 实际存在（0 被前端 ZERO_AS_MISSING 整行隐藏 → 注无意义，跳过）
  const ttmKeyNotes = isFinancial && ttm.freeCashflow != null && ttm.freeCashflow !== 0
    ? { freeCashflow: FINANCIAL_FCF_NOTE }
    : null
  return {
    source: 'yahoo-quoteSummary',
    fetchedAt: Number.isFinite(Number(fetchedAt)) ? new Date(Number(fetchedAt)).toISOString() : null,
    years,
    // 被判上游空洞的年份（源值仍在 payload）；无 → null（不发明空数组）
    zeroAsMissingYears: zeroAsMissingYears.length ? zeroAsMissingYears : null,
    // 口径注（加法字段；无命中 → null）
    yearlyBasisNote,
    ttmKeyNotes,
    ttm: hasTtm ? ttm : null,
    // 口径未核实的源字段（增速）——值原样，附原因；前端默认不渲染（不在 ttm 白名单内）
    unverifiedTtm: hasUnverified ? unverifiedTtm : null,
    // 展示抑制清单（key → 展示用短语）。前端按 key 隐藏整行；ttm 内的值保留供审计。
    suppressed: hasSuppressed ? suppressed : null,
    // 行业（判据来源，便于前端核对抑制是否命中预期群体）
    industry,
  }
}
