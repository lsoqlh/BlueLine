// 个股五层归因层信号
//
// 纯代码把站内已有数据映射为 LayerSignal ×5（固定 L1→L5，缺信号层也占位），
// 供 GET /api/stock/layer-signals?ticker= 旁路直读。旁路数据绝不进 /api/state 的
// story 视图（防前端storySignature→回传循环，stock_market同款红线）。
//
// 零新增 LLM 调用、零写库（只读）。诚实优先：可算则算，不可算
// direction='unknown' / strength='none'，禁止编造传导方向。
//
// 各层数据源与映射规则（范围）：
//   L1 公司本体  company_factors 要素快照（偿债能力 verdict / 现金跑道 band /
//               事件密度）+ 近 90 天事件活跃度（event_entities，enriched=1，日期
//               窗口 [today−90d, today]，未来日期事件不入窗）+
//               管理层表态（management_statements 旁路表 + 方向性关键词，筛选口径
//               与 pipeline.mjs pickManagementStatements 的 isNoise 同源）+
// 自产商品价格驱动（entity_relations kind='output'，裁决
//               产出品驱动归公司本体，不再挂 L2；见 l1Signal selfProducedDrivers）。
//               方向权重（写死，注释即规则）：
//                 financialHealth.verdict（展示标签 =「偿债能力」，见 FH_VERDICT_ZH）:
//                   strong→+2 / stretched|weak→−2 / ok→0
//                 cashRunway: band='critical'→−2 / band='warning'→−1 /
//                   status='fcf-positive'→+1 / 其余（含 burn 但跑道充足）→0
//                 管理层表态：方向关键词 ±1，最多计 3 条
//               direction = 单一符号 → positive/negative；两向都有 → mixed；全无 → unknown
//               strength = |score|≥4 strong / ≥2 moderate / ≥1 weak / 0 且 90 天事件≥1 → weak / 否则 none
//   L2 关联方    entity_relations 现有边（上游商品→公司，31 条种子边）+
// 同链邻距分层（project_assets空间邻接）：
//               <50km 邻接（adjacency）/ <150km 近邻（proximity），跨公司对才成证据
//               （L2 = 跨实体关联，同公司自有资产对剔除）；坐标置信分层——
//               announcement-gps/grid-converted=high → 可入邻接+近邻，
//               wikipedia-fallback=medium → 仅入近邻层，none/low 跳过。
//               同国成矿带仅作 channel 背景句（presence 性），不生成证据条目。
// 分层：有 note+evidence_url 且 confidence='high' → 强直接，
//               其余边 → 间接（降档）。evidence.ref 用 er-<from_ref>-<kind> /
//               adj-<targetProjectId>-<peerProjectId> 形态。
//               传导方向 = 边 kind 语义 × 商品 spot-daily 近 N 个交易日涨跌
//               （commodity_market 真源；input 上游涨→利空 / output·substitute 涨→利好 /
//               complement 不定）。商品近期方向不可判 → 整层 direction='unknown'。
//               空间邻距不贡献方向（地质/成本联动的传导方向代码不可判，与 L3 同诚实
//               原则），只贡献 strength（adjacency 档 = 结构强证据）/channel/依据。
//               strength：有强直接边或 adjacency 档 → strong（结构权威），
//               仅间接边/近邻档 → weak。
// **产出品归因（裁决）**：kind='output'
//               （商品是本公司产品）的价格驱动**不进 L2**——商品不是「关联方」；
//               归 L1 公司本体（l1Signal selfProducedDrivers：依据 quote-<commodityRef>
//               + channel「商品驱动（产出品）」句）。L2 只保留外部关联方边
//               （input/substitute/complement 商品边 + 公司边）与空间邻距。
// event_entities 共现（弱关联）不进 signals（绝不进预测依据）。
//   L3 产业      entities.metadata.industry 经「行业粒度解析」（resolveL3Industry）后的
//               细分行业 + 同业（同细分行业、剔除本公司/同名双上市）近 90 天事件密度。
// 行业粒度：metadata.industry 一个字段混两种口径——
//               Yahoo GICS 细分行业（"Banks - Regional"）与 datapro 同花顺一级粗标签
//               （「材料/工业/金融/科技/通讯/…」，industrySource='datapro-fill'，写路径
//               server/market-cache.mjs applyIndustryFirstFill）。粗标签下「工业」12 家
//               混装风电设备（明阳）/机器人（宇树）/激光（大族）/锂电（宁德）→ 同业口径
//               失真。解析链（前者优先）：ticker 覆盖表 INDUSTRY_FINE_TICKER_MAP →
//               Yahoo 细分行业（company_fundamentals.profile.industry）→ 粗标签映射表
//               INDUSTRY_BUCKET_FINE_MAP（模板桶，依据 industry-templates）→ null
//               （待细分，不猜——该票 L3 走诚实空态「行业分类：X（待细分）」）。
//               证据白名单（4 类产业级事实，classifyL3Evidence）：① 商品价格变动
//               （registry 品种名/别名 或 COMMODITY_CONTEXT_FAMILY_TAGS 命中 + 价格方向词）
//               ② 行业政策/监管文件 ③ 行业产量/库存/景气数据 ④ 同业权威经营动作；
//               例行公司事务（分红/人事/财报/债券/研报…）不命中 → 证据空缺时 channel
//               如实写「暂无产业级依据」，不复用 L1 公司事件。
// 医药收窄：④ 同业经营动作对医药公司追加「与本公司
//               自有管线交集」闸（药物代码/靶点/适应症词命中，extractPipelineTerms ×
//               pipelineHit，零 LLM 词表交集法）——CRO 中标类弱关联不再冒充产业级证据；
//               其他行业与其他三类事实不受影响（ownPipeline=null 时逐字节同旧行为）。
// 层间去重：本公司自身事件（event_entities 直连本公司 + 标题命中
//               本公司名/别名 + L1 evidence 的 event id）不得进 L3——同一 event id 不得
// 同时出现在 L1 与 （L1 公司事件优先，L3 只吃 exclusive to industry 的）。
// 代码不判行业方向 → direction 恒 'unknown'（「不硬造方向」）。
//               strength 密度档：≥20 strong / ≥8 moderate / ≥1 weak / 0 none（口径不变；
//               「密度强 vs 方向」的展示分离归后续展示批）。
//   L4 国家/大盘 所属市场指数近 20 个交易日涨跌。数据 = Yahoo chart v8 5y 日线
//               （fetchYahooChart5y，免费无配额；6h 进程缓存，与裁决
//               （|pct|<1% 视为横盘 → unknown），strength 幅度档：≥8% strong /
//               ≥3% moderate / ≥1% weak / 其余 none。freshness 按最后一根 bar 日期
//               诚实计算（交易日新鲜 → 自然 ≤7d）。
//   L5 全球宏观  IDX-*/MACRO-* 宏观故事（macro-index-registry 注册表）近 30 天事件。
// 判定边界（→ B-1收窄）：
//               L4 = 市场大盘（本市场指数日线，近 20 个交易日涨跌）；
//               L5 = 宏观（利率 / 汇率 / 政策），**任何股市「盘面」故事都不入 L5**——
//               四条指数故事（IDX-HSI 恒指 / IDX-SSE 上证 / IDX-CSI300 沪深300 / IDX-US
//               纳指标普）本质是日频盘面收评（「美股三大指数连跌三日 存储与光通信板块
// 逆市走高」），对任何市场的公司都不是宏观归因：盲测六个页面（铜矿/
//               石油/寿险/玻尿酸/运营商）逐字相同的美股存储芯片依据即由此而来，用户
//               原话「比留空更糟，因为它会让人以为看过宏观了」。修正前只排除**本市场**
//               盘面（HK/CN 排三条 A股港股指数），海外盘面（IDX-US）被当作「海外主要
//               市场」留在 L5 并把其它故事的事件挤掉。现保留 = IDX-DXY（美元指数=汇率）+
//               MACRO-CN（央行/利率/宏观数据）+ MACRO-FED（美联储政策）——三者对任何
// 市场都是真宏观变量；无近期事件 → 诚实空态（「大概率空态」）。
//               修正前 L5 吃「大盘当天」→ 盘面（恒指跌 237 点/A股收高）被挂 L5。
//               传导方向代码不可判 → direction 恒 'unknown'；有近期宏观事件 →
// strength='weak'；无 → 诚实空态（预期，「大概率空态」）。
//
// 市场映射（ticker 后缀 → 注册表指数/宏观故事，与 macro-index-registry.mjs 同源）：
//   .HK → 恒指 ^HSI（IDX-HSI）            .SS/.SZ → 上证 000001.SS（IDX-SSE）
//   .US → 纳指 ^IXIC（IDX-US 主锚）
//   .AX 与无后缀 ticker（ADR/欧股等）无注册指数故事 → L4/L5 诚实空态（不可算）。
//
// 打桩：layerSignalStats() 供 /api/health 附带各层「有信号/无信号」计数
// 批量 SQL 近似（与端点同阈值同评分函数），10 分钟进程缓存。

import { DAY_MS } from './util.mjs'
import {
  readCompanyFactors, readCommodityMarket, readManagementStatements, readUpstreamSignals,
} from '../../shared/db/access.mjs'
import { fetchYahooChart5y, COMMODITY_CONTEXT_FAMILY_TAGS } from '../collect/quotes.mjs'
import { COMMODITIES, commodityEntryFor } from '../collect/commodity-registry.mjs'
import { MACRO_INDEX_STORIES } from '../collect/macro-index-registry.mjs'
import { buildDynamicEntityTerms, termHit, normalizeEntity, commodityTitleEvidence } from './ticker-entities.mjs'
import { detectCompanyActionContext } from './company-action-context.mjs' // 公司行动语境（只读数据字段）
import { RELATION_KIND_ZH, COMMODITY_RELATION_KINDS, COMPANY_RELATION_KINDS } from './entity-relations.mjs'

// ── 常量（定档，注释即规则）───────────────────────────────────────
const L1_FACTOR_MAX_AGE_MS = 45 * DAY_MS // 要素快照新鲜度上限（builtAt 超期视为缺失）
const L1_EVENT_WINDOW_DAYS = 90
const L2_SPOT_WINDOW_DAYS = 30 // 商品 spot-daily 方向窗口（自然日）
const L2_SPOT_MIN_BARS = 3 // 窗口内最少 bar 数，不足 → 方向不可判
const L2_SPOT_FLAT_PCT = 0.01 // |涨跌|<1% 视为横盘 → 方向不可判
const L3_EVENT_WINDOW_DAYS = 90
const L3_DENSITY_BANDS = { strong: 20, moderate: 8, weak: 1 }
const L4_LOOKBACK_BARS = 20 // 近 20 个交易日
const L4_PCT_BANDS = { strong: 0.08, moderate: 0.03, weak: 0.01 }
const L5_EVENT_WINDOW_DAYS = 30
const INDEX_BARS_TTL_MS = 6 * 3600_000 // 指数日线进程缓存（与裁决 indexBarsCache 同 TTL 精神）
const STATS_TTL_MS = 10 * 60_000 // /api/health 打桩计数缓存

// 商品现货第二序列（与 index.mjs AUX_SPOT_SERIES 同口径 4 条，模块间避免反向依赖）
const AUX_SPOT_KINDS = {
  'SPOT-OIL': 'spot-daily-brent',
  'SPOT-AU': 'spot-daily-usd',
  'SPOT-AG': 'spot-daily-usd',
  'SPOT-PD': 'spot-daily-usd',
}

// 市场 → 指数（macro-index-registry.mjs 注册表同源；AX/无后缀刻意缺席）。
// 仅 L4 用（本市场指数日线）；L5 的盘面排除见下方 EQUITY_BOARD_STORY_IDS。
const MARKET_MAP = {
  HK: { indexSymbol: '^HSI', indexName: '恒生指数' },
  CN: { indexSymbol: '000001.SS', indexName: '上证指数' },
  US: { indexSymbol: '^IXIC', indexName: '纳斯达克综合' },
}
// 股市「盘面」故事全集：所有指数/波动率盘面都不构成公司的宏观归因；L5 只保留
// 汇率、利率与政策变量（IDX-DXY/IDX-US10Y/IDX-USDCNY/IDX-USDJPY/MACRO-CN/MACRO-FED）。
const EQUITY_BOARD_STORY_IDS = [
  'IDX-HSI', 'IDX-SSE', 'IDX-CSI300', 'IDX-US',
  'IDX-HSTECH', 'IDX-HSCEI', 'IDX-HXC', 'IDX-VHSI',
]
// 全部宏观故事 id（注册表单一真源）；L5 故事 = 全部 − 盘面故事。
const ALL_MACRO_STORY_IDS = MACRO_INDEX_STORIES.map((e) => e.id)
/** 该市场的 L5 宏观故事列表（纯函数，注册表口径；未知市场（AX/无后缀）→ 空数组=诚实空态）。
 * B-1：市场参数只用于判定「有没有注册指数」（AX/无后缀=不可算），
 *  不再用于盘面排除——盘面故事（含海外盘面）对所有市场一律排除。 */
export function l5StoryIdsFor(market) {
  if (!MARKET_MAP[market]) return [] // 无注册指数/宏观映射 → L4/L5 诚实空态（既有行为不变）
  const board = new Set(EQUITY_BOARD_STORY_IDS)
  return ALL_MACRO_STORY_IDS.filter((id) => !board.has(id))
}
const LAYER_DEFS = [
  { layer: 'L1', label: '公司本体' },
  { layer: 'L2', label: '关联方' },
  { layer: 'L3', label: '产业' },
  { layer: 'L4', label: '国家/大盘' },
  { layer: 'L5', label: '全球宏观' },
]

// ── 偿债能力档位中文（B-5，盲测修订）───────────────────────────
// company_factors.financialHealth 是**资产负债表的偿债指标**（debtToEquity/quickRatio/
// currentRatio 三个通用比率，见 scripts/build-company-factors.mjs computeFinancialHealth），
// 它回答「短期还债能力」，不回答「整体财务健康」——原标签「财务健康」对高杠杆常态行业
// 过度承诺：保险（平安 D/E 119.52%）被判「承压/弱」，玻尿酸（华熙 D/E 6.77%）被判「强」，
// 而同页 AI 分析写的是净利 −30.82%、营收连跌四年；用户读的是「整体财务健康」。
// 改标签是**诚实性修正，不是口径变更**：分数与档位计算一字未动（改判据需）。
// 中文档位与前端 zhEnumText（src/modules/present/lib/layerSignals.ts LAYER_ENUM_ZH）同词——标签改名后
// 前端正则不再命中「财务健康：」，故此处直接出中文，避免展示英文枚举。
export const FH_VERDICT_ZH = { strong: '强', ok: '一般', stretched: '承压', weak: '弱' }
export const FH_LABEL_ZH = '偿债能力'

// 管理层表态方向性关键词（保守表）：只取语义明确的管理层动作/财务词。
// 与 pipeline.mjs pickManagementStatements 是两件事：它筛「是否表态」，这里判「表态方向」。
// 否定词提前判负（不派发/不派现/不分红），避免「不派发现金红利」误判为正；命中 ±1，最多计 3 条。
const MGMT_NEG_RE = /不派发|不派现|不分红|减持|减值|计提|预亏|亏损|下调|下滑|裁员|关停|停产|终止|取消|缩减|诉讼|处罚|罚款|退市/
const MGMT_POS_RE = /回购|增持|分红|派息|派现|扩产|增产|投产|中标|签约|提价|涨价|扭亏|预增|上调|收购|并购|重组|扩大/
// pipeline.mjs pickManagementStatements 的 isNoise 同口径（收窄版）
const MGMT_NOISE_RE = /财报日|预计|日历|日报|周报|宏观|指数|加息交易|美元指数|美股|商品日报|发运|到港|行情/

// ── L1 证据极性表 + 方向-证据守卫（GPT修）────────
// 背景（盲测实锤，五矿资源 1208.HK）：L1 卡片方向=「利好·弱」，但依据行是
// 「五矿资源（MMG）预计将就收购英美资源镍业务收到欧盟正式警告」——证据极性为负、
// 方向为正，卡片自相矛盾。根因：L1 direction 只由 scoreL1 的**计分项符号**决定
// （该票唯一计分项是 company_factors 的「自由现金流为正」+1），从不校验**展示依据**
// （evidence 行）的极性；而依据行取的是最近事件（欧盟警告排第一）。
// 口径（只降级不翻转）：方向 positive/negative 而依据行极性**纯反**（有反向极性词、
// 无同向极性词）→ direction 降级 'unknown'（前端呈现为「非方向性证据·强度」，不夺
// 首要驱动）+ note 说明。mixed/无极性词/方向未判定 → 原样。绝不把 positive 翻成
// negative——标题级极性词只够支撑「存疑」，不够支撑反向断言（诚实优先）。
export const POLARITY_TERMS = {
  negative: ['警告', '反垄断', '处罚', '调查', '违约', '召回', '诉讼', '事故', '下滑', '亏损', '终止'],
  positive: ['获批', '新高', '增持', '回购', '中标', '签订', '增长'],
}

/** 单条文本的极性计数（命中词数；>0 即计）。纯函数、零 IO。 */
export function polarityOfText(text) {
  const t = String(text ?? '')
  let pos = 0
  let neg = 0
  for (const w of POLARITY_TERMS.positive) if (t.includes(w)) pos++
  for (const w of POLARITY_TERMS.negative) if (t.includes(w)) neg++
  return { pos, neg }
}

/** 一组文本的极性档：'positive' | 'negative' | 'mixed' | null（无极性词）。 */
export function polarityOfTexts(texts) {
  let pos = 0
  let neg = 0
  for (const x of texts ?? []) {
    const p = polarityOfText(x)
    pos += p.pos
    neg += p.neg
  }
  if (pos && neg) return 'mixed'
  if (pos) return 'positive'
  if (neg) return 'negative'
  return null
}

/**
 * L1 方向-证据极性守卫：方向与依据行极性纯反 → 降级 'unknown' + note（只降级不翻转）。
 * 返回 { direction, note|null }。导出供单测直调（scripts/test-layer-signals.mjs）。
 */
export function guardL1Direction(direction, evidenceTexts) {
  const dir = direction === 'positive' ? 'positive' : direction === 'negative' ? 'negative' : null
  if (!dir) return { direction, note: null }
  const ev = polarityOfTexts(evidenceTexts)
  if (ev && ev !== 'mixed' && ev !== dir) {
    return {
      direction: 'unknown',
      note: `证据极性存疑：方向依据与依据行极性相反（${dir} vs ${ev}）→ 方向降级为中性`,
    }
  }
  return { direction, note: null }
}

// ── C6 主语消解谓词（独立导出纯函数）─────────────
// 方向关键词正则无主语消解时，「收购/扩产/派息」等词会命中他方动作 → L1 方向误计分
// （AX 样本 100% 利好倾向的根源）。本谓词判定文本中第一个方向动作的主体归属：
//   'own'   —— 主语明确为本公司：① 主语位自称词（本公司/本集团/本行/我司/公司/集团/
//              董事会/管理层，锚定主语位起始，非他司名称碎片）；② 本公司名称/别名词
//              命中主语位（termHit 同口径）；③ ticker base 代码词边界命中主语位
//              （与 linkVerdict baseHit 同规则：≥3 字符、纯数字 base 仅认带后缀全文）。
//   'other' —— 主语明确为他方：① 本公司处于被动位（名称/自称后紧跟 被|遭|受到|由）；
//              ② 主语位有实质内容但无任何本公司识别词（他方作为动作主体的保守判定）。
//   'none'  —— 无明确主语（动词开头/动作词前无主体内容）。
// 计分纪律（两处消费方一致，宁缺勿滥）：仅 'own' 计分；'other'/'none' 不计——无主语
// 不可归因，正是 C6 要压掉的误计分来源。纯函数、无 IO，L2 公司边 direction 复用。
export function resolveStatementActionSubject(text, ownSym, ownTerms = []) {
  const t = String(text ?? '')
  if (!t.trim()) return 'none'
  // 第一个方向动作词（MGMT_NEG/MSG 正则同源；NEG 先判与 scoreL1 同序，只取位置）
  const negM = t.match(MGMT_NEG_RE)
  const posM = t.match(MGMT_POS_RE)
  const idxOf = (m) => (m ? m.index : -1)
  const ni = idxOf(negM), pi = idxOf(posM)
  const kwI = (ni === -1 && pi === -1) ? -1 : (ni === -1 ? pi : (pi === -1 ? ni : Math.min(ni, pi)))
  if (kwI < 0) return 'none' // 无方向动作词 → 无主体可解析（调用方本就无从定方向）
  // 主语位 = 动作词前的文本（本句/整段首个动作）
  const rawZone = t.slice(0, kwI)
  // ② 名称/别名词命中主语位（termHit：CJK 子串 / ASCII 词边界，同 linkVerdict）。
  //    先对未剥离的原始主语位校验——股评/公告常见「（ASX: NST）」「(002594.SZ)」
  //    括注内存代码，先剥括注会丢 ticker 证据（NST.AX 实测）。
  const lowerRaw = rawZone.toLowerCase()
  for (const term of ownTerms ?? []) {
    if (termHit(term, rawZone, lowerRaw)) {
      const ti = rawZone.indexOf(term)
      if (ti >= 0 && /^.{0,2}(被|遭|受到)/.test(rawZone.slice(ti + term.length))) return 'other'
      return 'own'
    }
  }
  // ③ ticker base 代码词边界（≥3 字符；纯数字 base 仅认带交易所后缀全文，同 baseHit 规则）
  const sym = String(ownSym ?? '')
  const base = sym.split('.')[0]
  if (base.length >= 3 && !/^\d+$/.test(base) && !['GOLD', 'NOW', 'COST', 'ALL', 'SPY', 'YORK'].includes(base.toUpperCase())) {
    if (new RegExp(`\\b${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(rawZone)) {
      const bi = rawZone.toUpperCase().lastIndexOf(base.toUpperCase())
      if (bi >= 0 && /^.{0,2}(被|遭|受到)/.test(rawZone.slice(bi + base.length))) return 'other'
      return 'own'
    }
  }
  // ① 自称词锚定（主语位起始，剥离日期/来源引述/括注/前导标点后判定——
  //    括注只在无名称/代码证据时才剥离，避免把（ASX: NST）当杂质）
  let zone = rawZone
    .replace(/\s*[（(][^（）()]{0,80}[）)]/g, '')
    .replace(/据[^，。]*报道[,，]?/g, '')
    .replace(/据[^，。]*消息[,，]?/g, '')
    .replace(/\d{4}年\d{1,2}月\d{1,2}日/g, '')
    .replace(/\d{1,2}月\d{1,2}日/g, '')
    .replace(/截至[^，。]*[,，]?/g, '')
    .replace(/^[,，.、:：;；\s]+/g, '')
  const isSelfStart = (s) => /^(本公司|本集团|本行|本司|我司|我公司|我们公司|公司|集团|董事会|管理层)/.test(s)
  if (isSelfStart(zone)) {
    const m = zone.match(/^(本公司|本集团|本行|本司|我司|我公司|我们公司|公司|集团|董事会|管理层)/)
    // 被动位检查：自称后紧跟 被/遭/受到 → 本公司是动作宾语（主体不为本公司）。
    // 不检查「由」（#自主研发/自由/由此 高频子串，误杀多于正例，宁放过）。
    return /^.{0,2}(被|遭|受到)/.test(zone.slice(m[0].length)) ? 'other' : 'own'
  }
  // ④ 主语位有实质内容但无本公司识别词 → 他方主体（保守，不计分）；空 → 无主语
  return zone.trim() ? 'other' : 'none'
}

// 本公司识别词集（C6 主语消解 / L2 公司边 direction 共用）：entities 行
// （name/name_zh/aliases）过 buildDynamicEntityTerms（CJK≥2 / ASCII≥3、剥后缀变体）。
function companyOwnTerms(db, ticker) {
  try {
    const rows = db.prepare(`SELECT ticker, name, name_zh, aliases FROM entities WHERE type = 'company' AND ticker = ?`).all(ticker)
    return buildDynamicEntityTerms(rows)[ticker] ?? []
  } catch {
    return []
  }
}

// ── 工具 ──────────────────────────────────────────────────────────────────
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const isoOf = (v) => { const s = String(v ?? '').slice(0, 10); return DATE_RE.test(s) ? s : null }
const safeParse = (v, fb) => { try { return v ? JSON.parse(v) : fb } catch { return fb } }
const isoDaysAgo = (today, n) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10) }
const truncate = (s, n) => { const t = String(s ?? '').trim(); return t.length > n ? `${t.slice(0, n)}…` : t }

function freshnessOf(dateStr, today) {
  const d = isoOf(dateStr), t = isoOf(today)
  if (!d || !t) return null
  const days = Math.round((+new Date(`${t}T00:00:00Z`) - +new Date(`${d}T00:00:00Z`)) / DAY_MS)
  if (days <= 7) return '≤7d'
  if (days <= 30) return '≤30d'
  return '>30d'
}
// 一组日期（可能含非法值）→ 最新时效档
function maxFreshness(dates, today) {
  const fs = dates.map((d) => freshnessOf(d, today)).filter(Boolean)
  if (!fs.length) return null
  return fs.includes('≤7d') ? '≤7d' : fs.includes('≤30d') ? '≤30d' : '>30d'
}

function emptySignal(layer, label) {
  // score = 档位分：层间唯一可通约刻度，computeLayerSignals 统一覆写为
  // STRENGTH_RANK[strength]（none → 0）；「首要驱动」按 |score| 选层（见 buildMainTension）。
  return { layer, label, direction: 'unknown', strength: 'none', score: 0, freshness: null, confidence: null, channel: null, evidence: [] }
}
/** 固定 L1→L5 五条空占位（未知 ticker/非规范化库/内部异常时按契约占位返回）。 */
export function emptyLayerSignals() {
  return LAYER_DEFS.map((d) => emptySignal(d.layer, d.label))
}

function marketOfTicker(ticker) {
  const u = String(ticker ?? '').toUpperCase()
  if (u.endsWith('.HK')) return 'HK'
  if (u.endsWith('.SS') || u.endsWith('.SZ')) return 'CN'
  if (u.endsWith('.US')) return 'US'
  if (u.endsWith('.AX')) return 'AX' // 无注册指数故事 → L4/L5 诚实空态
  return null // 无后缀（ADR/欧股/OTC 等）：无法确定性映射市场 → L4/L5 空态
}

// ── L1 公司本体 ──────────────────────────────────────────────────────────
/**
 * 纯评分函数（端点与 /api/health 打桩共用，同阈值同规则）。
 * factors = readCompanyFactors payload（可 null）；events90Count = 近 90 天富化事件数；
 * mgmtRows = readManagementStatements 行（含 date/quote/summary，已过滤噪声与未来日期）；
 * ownSym/ownTerms = 本公司（C6主语消解需要：动作主体 ≠ 本公司不计分）。
 * 返回 { score, posItems, negItems, items:[{dir,weight,ref,title,date}] , direction, strength, confidence }
 */
export function scoreL1({ factors, events90Count = 0, mgmtRows = [], ownSym = null, ownTerms = [] }) {
  const items = []
  const add = (dir, weight, ref, title, date) => {
    if (dir !== '+' && dir !== '-') return
    items.push({ dir, weight, ref, title, date: isoOf(date) })
  }
  const fh = factors?.general?.financialHealth ?? null
  const fhText = fh ? `${FH_LABEL_ZH}：${FH_VERDICT_ZH[fh.verdict] ?? fh.verdict}` : ''
  if (fh?.verdict === 'strong') add('+', 2, 'factor-financial-health', fhText, factors?.builtAt)
  else if (fh?.verdict === 'stretched' || fh?.verdict === 'weak') add('-', 2, 'factor-financial-health', fhText, factors?.builtAt)
  const cr = factors?.general?.cashRunway ?? null
  if (cr) {
    // burn 但跑道充足（band='ok'，≥36 月）不判负——无近端融资风险，不硬造信号
    if (cr.band === 'critical') add('-', 2, 'factor-cash-runway', cr.note || '现金跑道 <18 月', factors?.builtAt)
    else if (cr.band === 'warning') add('-', 1, 'factor-cash-runway', `现金跑道：${Number.isFinite(Number(cr.runwayMonths)) ? `${Number(cr.runwayMonths).toFixed(0)} 个月` : 'warning'}`, factors?.builtAt)
    else if (cr.status === 'fcf-positive') add('+', 1, 'factor-cash-runway', '自由现金流为正', factors?.builtAt)
  }
  let mgmtCounted = 0
  for (const r of mgmtRows ?? []) {
    if (mgmtCounted >= 3) break
    const text = `${r?.quote ?? ''} ${r?.summary ?? ''}`
    // C6 主语消解：方向词命中但动作主体 ≠ 本公司/其别名
    // （含无明确主语）→ 不计分——「收购」等词命中他方动作是 AX 样本 100% 利好倾向的根源。
    if (resolveStatementActionSubject(text, ownSym, ownTerms) !== 'own') continue
    if (MGMT_NEG_RE.test(text)) { add('-', 1, null, `管理层表态：${truncate(text, 60)}`, r?.date); mgmtCounted++ }
    else if (MGMT_POS_RE.test(text)) { add('+', 1, null, `管理层表态：${truncate(text, 60)}`, r?.date); mgmtCounted++ }
  }
  const score = items.reduce((s, it) => s + (it.dir === '+' ? it.weight : -it.weight), 0)
  const posItems = items.filter((it) => it.dir === '+').length
  const negItems = items.filter((it) => it.dir === '-').length
  let direction = 'unknown'
  if (posItems > 0 && negItems > 0) direction = 'mixed'
  else if (posItems > 0) direction = 'positive'
  else if (negItems > 0) direction = 'negative'
  const abs = Math.abs(score)
  let strength = 'none'
  if (abs >= 4) strength = 'strong'
  else if (abs >= 2) strength = 'moderate'
  else if (abs >= 1) strength = 'weak'
  else if (events90Count >= 1) strength = 'weak' // 纯活跃度（无方向依据）
  let confidence = null
  if (items.length >= 2) confidence = 'high'
  else if (items.length === 1) confidence = 'medium'
  else if (strength !== 'none') confidence = 'low'
  return { score, posItems, negItems, items, direction, strength, confidence }
}

function recentEntityEvents(db, ticker, windowDays, limit, today) {
  const cutoff = isoDaysAgo(today, windowDays)
  const rows = db.prepare(`
    SELECT e.id, e.date, e.title FROM event_entities ee
    JOIN events e ON e.id = ee.event_id
    WHERE ee.entity_ref = ? AND e.enriched = 1 AND e.date >= ? AND e.date <= ?
    ORDER BY e.date DESC LIMIT ?`).all(ticker, cutoff, today, limit)
  return rows.map((r) => ({ id: r.id, date: isoOf(r.date), title: String(r.title ?? '') })).filter((r) => r.date)
}

// ── 自产商品价格驱动（裁决）─────────────────────────
// 归因裁决：kind='output' 边（商品是本公司产品）的价格驱动是**公司本体属性**，归 L1
// 依据/channel；L2 只保留外部关联方边（input/substitute/complement 商品边 + 公司边 +
// 空间邻距）。此前 output 边挂 L2「关联方」（五矿铜 1208.HK / PLS 锂 / BHP 铁矿），
// 语义错位——铜价不是五矿的「关联方」。判据只看边 kind，不看端点形态。
// 落位（读现有 l1/l2 结构后的选择）：L1 无 commodityAnchor 专用槽 → 依据行 + channel
// 句；依据 ref 用 quote-<commodityRef>（市场报价形态，与 L4 quote-<indexSymbol> 同族）——
// **刻意不用 er-<from>-<kind>**：前端 evidenceVisible 把 er- 前缀当 L2 边类专用
// （er 前 2 + adj 前 1），出现在 L1 会把要素/事件依据挤出展开态。
// 强度纪律：本函数只产出「证据/语境」，**不改 L1 direction/strength**（口径变更需
// 现有 output 边公司全部已有 L1 依据，无「只靠商品驱动才有信号」的票）。
function selfProducedDrivers(db, ticker) {
  try {
    const rows = db.prepare(`
      SELECT from_ref, kind, commodity_ref, note, evidence_url
      FROM entity_relations WHERE to_ref = ? AND kind = 'output' ORDER BY from_ref`).all(ticker)
    return rows.map((ed) => {
      const ref = ed.commodity_ref || ed.from_ref
      const entry = commodityEntryFor(ref)
      return { ref, label: entry?.nameZh ?? ref, move: commodityMove(db, ref) }
    })
  } catch {
    return [] // 缺表/未迁移库 → 无自产商品驱动（诚实空态，L1 其余路径不变）
  }
}

function l1Signal(db, ticker, today) {
  const factors = readCompanyFactors(db, ticker, L1_FACTOR_MAX_AGE_MS)
  const events = recentEntityEvents(db, ticker, L1_EVENT_WINDOW_DAYS, 6, today)
  // 活跃度窗口 [today−90d, today]：日历事实的未来日期行（srv-cal 财报日等）不入窗
  const eventTotal = db.prepare(`
    SELECT COUNT(*) AS c FROM event_entities ee
    JOIN events e ON e.id = ee.event_id
    WHERE ee.entity_ref = ? AND e.enriched = 1 AND e.date >= ? AND e.date <= ?`).get(ticker, isoDaysAgo(today, L1_EVENT_WINDOW_DAYS), today).c
  const mgmtRows = readManagementStatements(db, ticker, 8)
    .filter((r) => (!r.date || String(r.date).slice(0, 10) <= today) && !MGMT_NOISE_RE.test(`${r.quote ?? ''} ${r.summary ?? ''}`))
    .slice(0, 3)
  const ownTerms = companyOwnTerms(db, ticker)
  const s = scoreL1({ factors, events90Count: Number(eventTotal ?? 0), mgmtRows, ownSym: ticker, ownTerms })
  if (s.strength === 'none') return emptySignal('L1', '公司本体')
  // 依据 ≤2：方向性要素项优先，其次近期事件；ref 只允许 schema 枚举形态
  // （event-<id>|er-<from>-<kind>|factor-<code>|quote-<index>；管理层表态无枚举形态，
  // 只进 channel 呈现，不进 evidence）。
  const evidence = []
  for (const it of s.items) {
    if (it.ref && evidence.length < 2) evidence.push({ ref: it.ref, title: it.title, date: it.date, url: null }) // event/factor 引用暂 null
  }
  // 自产商品价格驱动（产出品，裁决）：插在方向性要素项之后、近期事件之前——对商品
  // 生产商，自家产品价格比一条随机近期事件更贴近「公司本体」；槽位仍守 ≤2 契约
  // （前端默认态/展开态都按前 2 条渲染），槽满 → 只由 channel 承载。
  const drivers = selfProducedDrivers(db, ticker)
  for (const d of drivers) {
    if (evidence.length >= 2 || !d.move?.dir || !d.move.lastDate) continue
    // 极性如实标注（盲测实锤，已提过一次，此为第二次）：LTR.AX 判
    // 「利好」而依据行是「自产商品·锂：近12个交易日下跌10.6%」——锂价下跌对锂矿商是
    // 利空，却被排版成方向支撑。根因：商品驱动的方向**结构性已知**（d.move.dir），却
    // 混在文本依据里过 guardL1Direction 的**聚合**极性（一正一负 → mixed → 不降级）。
    // 「商品驱动是否计入 L1 计分」属口径变更（需），故本处不改方向输出，只把
    // 相悖事实显式标出——不让利空被读成支撑，也不隐藏该事实。
    const against = (s.direction === 'positive' && d.move.dir === 'down')
      || (s.direction === 'negative' && d.move.dir === 'up')
    evidence.push({
      ref: `quote-${d.ref}`,
      title: `自产商品·${d.label}：近${d.move.count}个交易日${d.move.dir === 'up' ? '上涨' : '下跌'}${(Math.abs(d.move.pct) * 100).toFixed(1)}%${against ? '（与该层方向相悖，属风险项）' : ''}`,
      date: d.move.lastDate,
      url: null,
    })
  }
  for (const ev of events) {
    if (evidence.length >= 2) break
    if (!evidence.some((x) => x.ref === `event-${ev.id}`)) evidence.push({ ref: `event-${ev.id}`, title: ev.title, date: ev.date, url: null })
  }
  const mgmtTop = mgmtRows.find((r) => {
    const t = `${r?.quote ?? ''} ${r?.summary ?? ''}`
    // C6：channel 呈现与计分同口径——仅主体为本公司的表态进 channel
    return resolveStatementActionSubject(t, ticker, ownTerms) === 'own' && (MGMT_NEG_RE.test(t) || MGMT_POS_RE.test(t))
  })
  // 方向-证据极性守卫（只降级不翻转）——依据行极性纯反于方向时降为中性
  
  const guarded = guardL1Direction(s.direction, evidence.map((e) => e.title))
  // 商品驱动 channel 句（产出品；方向不可判也如实写，不硬造）。排在管理层表态之前——
  // 对商品生产商，产品价格是更靠前的传导路径。
  const driverChannel = drivers.length
    ? `商品驱动（产出品）：${drivers.map((d) => `自产「${d.label}」${d.move?.dir ? `近${d.move.count}个交易日${d.move.dir === 'up' ? '上涨' : '下跌'}${(Math.abs(d.move.pct) * 100).toFixed(1)}%` : '近期方向暂不可判'}`).join('；')}`
    : null
  const mgmtChannel = mgmtTop ? `管理层表态（${isoOf(mgmtTop.date) ?? '未知日期'}）：${truncate(mgmtTop.quote || mgmtTop.summary, 60)}` : null
  const channel = [driverChannel, mgmtChannel].filter(Boolean).join('；') || null
  return {
    layer: 'L1', label: '公司本体',
    direction: guarded.direction, strength: s.strength,
    freshness: maxFreshness([
      ...s.items.map((it) => it.date),
      ...evidence.filter((e) => String(e.ref).startsWith('quote-')).map((e) => e.date),
      ...events.map((e) => e.date),
    ], today),
    confidence: s.confidence,
    channel,
    evidence,
    // note 为新增可选字段（前端 LayerSignal 类型暂未消费，仅 API/注入可见
    // 方向降级的语义由 direction='unknown' 在展示层承载为「非方向性证据·强度」）。
    ...(guarded.note ? { note: guarded.note } : {}),
  }
}

// ── L2 关联方 ────────────────────────────────────────────────────────────
/** 商品 spot-daily 近窗口涨跌（主序列优先，AUX 四品种美元口径兜底——与 AUX_SPOT_SERIES 同口径）。 */
function commodityMove(db, ref) {
  const main = readCommodityMarket(db, ref, 'spot-daily', null)
  const payload = main?.bars?.length ? main : readCommodityMarket(db, ref, AUX_SPOT_KINDS[ref], null)
  const cutoff = isoDaysAgo(new Date().toISOString().slice(0, 10), L2_SPOT_WINDOW_DAYS)
  const bars = (payload?.bars ?? [])
    .map((b) => ({ date: isoOf(b?.date), price: Number(b?.price) }))
    .filter((b) => b.date && b.date >= cutoff && Number.isFinite(b.price) && b.price > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
  if (bars.length < L2_SPOT_MIN_BARS) return { pct: null, dir: null, lastDate: null, count: bars.length }
  const first = bars[0], last = bars[bars.length - 1]
  const pct = last.price / first.price - 1
  const dir = pct >= L2_SPOT_FLAT_PCT ? 'up' : pct <= -L2_SPOT_FLAT_PCT ? 'down' : null
  return { pct, dir, lastDate: last.date, count: bars.length }
}

// kind × 商品方向 → 本公司方向（语义见 entity-relations.mjs 头注释）
function combineEdgeDirection(kind, dir) {
  if (!dir) return null
  if (kind === 'input') return dir === 'up' ? 'negative' : 'positive'
  if (kind === 'output' || kind === 'substitute') return dir === 'up' ? 'positive' : 'negative'
  return null // complement：方向不定
}
const IMPACT_ZH = {
  input: { up: '本公司成本端承压', down: '本公司成本端受益' },
  output: { up: '本公司收入端受益', down: '本公司收入端承压' },
  substitute: { up: '本公司产品需求受益', down: '本公司产品需求承压' },
  complement: { up: '传导方向不定', down: '传导方向不定' },
}
// 公司边 channel 影响语（语义：supplier/customer 同向、competitor 反向；
// partner/indirect 无方向 → 走「无明确方向动态」分支，不进本表）
const COMPANY_IMPACT_ZH = {
  supplier: { positive: '上游供给/成本端边际受益', negative: '上游供给端承压风险' },
  customer: { positive: '下游需求端边际受益', negative: '下游需求端承压风险' },
  competitor: { positive: '行业竞争加剧', negative: '行业竞争格局边际改善' },
}
const tierPct = (x) => (Number.isFinite(Number(x?.move?.pct)) ? Math.abs(Number(x.move.pct)) : -1)

// ── L2 同链邻距分层（project_assets空间邻接）─────────
// 数据源：project_assets（一份资产一行，lat/lon 坐标）+ project_asset_params
// （field=asset_lat/asset_lon 的 extraction_source=坐标来源方法、field_confidence=
//   置信级——抽取阶梯：announcement-gps/grid-converted→high、wikipedia-fallback/
//   wikidata-fallback→medium、announcement-llm→low、none→无来源证明）。
// 配对规则（形态）：目标公司资产 × 全库有坐标资产，同 commodity_ref（「同链」）
// 且 haversine ≤150km；跨公司对才成证据（L2 = 跨实体关联，同公司对剔除——自有资产
// 内部邻接不构成「关联方」）；档位 = 双方坐标均 high 且 ≤50km → adjacency（邻接，
// 强证据），其余（含任一 medium——wiki 链坐标近似只入近邻档）→ proximity（近邻）。
// 无 URL/无坐标置信证明（low/none）→ 跳过（证据链不完整，不产生（纪律：无 URL 不落库））。
// 成矿带层（同 commodity_ref 同国 ≥1 对，任意距离、含自有对）仅作 channel 背景句
// （presence 性），不生成证据条目；仅在存在邻距证据时附加——无邻距证据的公司不因
// 长途同国配对（如SVL↔ 1489km）单独立层（低信息量噪声，「或省略」口径下
// 收窄为附加背景）。
const ADJ_ADJACENT_KM = 50 // 邻接档（<50km）
const ADJ_MAX_KM = 150 // 近邻档（<150km，再远不产生）
const CONF_RANK_OF = { high: 2, medium: 1, low: 0 }

/** 坐标置信级（纯函数）：params.field_confidence 优先；缺省按来源方法阶梯映射（与
 *  extract-asset-coords.mjs commitStatus 同口径）。返回 'high'|'medium'|'low'|null。 */
export function coordConfidenceOf(method, confidence) {
  const c = String(confidence ?? '').toLowerCase()
  if (c === 'high' || c === 'medium' || c === 'low') return c
  const m = String(method ?? '').toLowerCase()
  if (m === 'announcement-gps' || m === 'grid-converted') return 'high'
  if (m === 'announcement-llm') return 'low'
  if (m === 'wikipedia-fallback' || m === 'wikidata-fallback') return 'medium'
  return null // none/未知 → 无来源证明
}

/** haversine 球面距离（km，纯函数）。 */
export function haversineKm(lat1, lon1, lat2, lon2) {
  const rad = (d) => (Number(d) * Math.PI) / 180
  const a = Number(lat1), b = Number(lon1), c = Number(lat2), d = Number(lon2)
  if (![a, b, c, d].every(Number.isFinite)) return null
  const dLat = rad(c - a), dLon = rad(d - b)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dLon / 2) ** 2
  return 2 * 6371.0 * Math.asin(Math.sqrt(Math.min(1, h)))
}

// 同国判定（成矿带背景口径）：location 文本国家/州名 → 国家键（零外部调用）。
// 与 extract-asset-coords.mjs REGION_RULES 同源关键词；顺序敏感（先匹配先得）。
const COUNTRY_PATTERNS = [
  { key: '澳大利亚', re: /australia|new south wales|queensland|western australia|northern territory|south australia|tasmania|pilbara/i },
  { key: '智利', re: /chile|antofagasta|aysen|atacama/i },
  { key: '阿根廷', re: /argentina|salta/i },
  { key: '波黑', re: /bosnia|herzegovina/i },
  { key: '加拿大', re: /canada|saskatchewan/i },
  { key: '中国', re: /china|heilongjiang|songliao|tibet/i },
  { key: '美国', re: /usa|united states|nevada|california/i },
  { key: '秘鲁', re: /peru/i },
  { key: '加纳', re: /ghana/i },
  { key: '博茨瓦纳', re: /botswana|kalahari/i },
]
export function countryKeyOf(location) {
  const loc = String(location ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  for (const c of COUNTRY_PATTERNS) if (c.re.test(loc)) return c.key
  return null
}

// project_assets → 坐标资产清单（参数字段级 provenance 并入）：params 两行
// （asset_lat/asset_lon）都缺 → 置信证明不完整（低/无）→ 调用方跳过（诚实）。
function readAdjacencyAssets(db) {
  try {
    const rows = db.prepare(`
      SELECT pa.project_id, pa.company_ref, pa.asset_name, pa.commodity_ref, pa.location,
             pa.lat, pa.lon,
             p.field, p.extraction_source AS method, p.field_confidence AS conf,
             p.evidence_url, p.evidence_date
      FROM project_assets pa
      LEFT JOIN project_asset_params p ON p.project_id = pa.project_id
        AND p.field IN ('asset_lat', 'asset_lon')
      WHERE pa.lat IS NOT NULL AND pa.lon IS NOT NULL AND pa.commodity_ref IS NOT NULL
      ORDER BY pa.company_ref, pa.project_id, p.field`).all()
    const byProject = new Map()
    for (const r of rows) {
      const it = byProject.get(r.project_id) ?? {
        project_id: r.project_id, company_ref: r.company_ref, asset_name: r.asset_name,
        commodity_ref: r.commodity_ref, location: r.location, lat: Number(r.lat), lon: Number(r.lon),
        url: null, date: null,
      }
      if (r.field === 'asset_lat') {
        it.confLat = coordConfidenceOf(r.method, r.conf)
        if (r.evidence_url && !it.url) it.url = String(r.evidence_url)
        if (isoOf(r.evidence_date) && (!it.date || String(r.evidence_date) > it.date)) it.date = isoOf(r.evidence_date)
      } else if (r.field === 'asset_lon') {
        it.confLon = coordConfidenceOf(r.method, r.conf)
        if (r.evidence_url && !it.url) it.url = String(r.evidence_url)
        if (isoOf(r.evidence_date) && (!it.date || String(r.evidence_date) > it.date)) it.date = isoOf(r.evidence_date)
      }
      byProject.set(r.project_id, it)
    }
    // 置信 = 两轴较低者（坐标对的 truth = 较弱的轴）；任一轴无证明 → 整体跳过
    for (const it of byProject.values()) {
      const a = it.confLat, b = it.confLon
      if (!a || !b) { it.conf = null; continue }
      it.conf = CONF_RANK_OF[a] <= CONF_RANK_OF[b] ? a : b
      it.date = it.date ?? isoOf(new Date().toISOString()) // 防御：params 恒写 evidence_date
    }
    // low/none 坐标（LLM 抽取低置信/无证明）不入任何档（诚实：只信高/中置信来源）
    return [...byProject.values()].filter((it) => it.conf != null && it.conf !== 'low' && it.url)
  } catch {
    return [] // 未迁移 v25 的库：无 project_assets → 邻距不可算（L2 行为不变）
  }
}

/**
 * 同链邻距分层证据（纯 DB 只读，零 LLM 零写库）。对目标 ticker 的 project_assets 行 ×
 * 全库有坐标资产 pair（同 commodity_ref/跨公司/≤150km/坐标置信分层），返回：
 *   entries：[{ tier:'adjacency'|'proximity', distKm, targetAsset, targetProjectId,
 *            peerAsset, peerCompany, peerCompanyLabel, commodity_ref, conf, url, date,
 *            belt?:{ country, totalPairs, crossPairs } }…]
 *            按档位（adjacency 先）与距离（近先）排序；entries[0] = 最近跨公司对。
 *            belt 仅在其（commodity_ref, 同国）presence 存在时携带——同国成矿带性
 *            计数（同 ref 同国 ≥1 对，任意距离、含自有对），供 channel 背景句。
 * 导出供单测（scripts/test-layer-signals.mjs）与 l2Signal / future stats 消费。
 */
export function adjacencyEvidence(db, ticker) {
  const assets = readAdjacencyAssets(db)
  if (!assets.length) return { entries: [] }
  const target = assets.filter((a) => a.company_ref === ticker)
  if (!target.length) return { entries: [] }
  const entries = []
  const beltMap = new Map() // `${commodity_ref}|${country}` → Set(去重键 = 排序 project_id 对)
  for (const t of target) {
    const tCountry = countryKeyOf(t.location)
    for (const p of assets) {
      if (t.project_id === p.project_id) continue // 自身
      if (t.commodity_ref !== p.commodity_ref) continue // 同链
      const pCountry = countryKeyOf(p.location)
      if (tCountry && pCountry && tCountry === pCountry) {
        // 成矿带 presence 计数（同 ref 同国，任意距离、含自有对；自有对镜像去重）
        const key = `${t.commodity_ref}|${tCountry}`
        if (!beltMap.has(key)) beltMap.set(key, new Set())
        beltMap.get(key).add([t.project_id, p.project_id].sort().join('|'))
      }
      const d = haversineKm(t.lat, t.lon, p.lat, p.lon)
      if (d == null || d > ADJ_MAX_KM) continue
      if (p.company_ref === t.company_ref) continue // 同公司对剔出（L2 = 跨实体关联）
      const bothHigh = t.conf === 'high' && p.conf === 'high'
      const tier = bothHigh && d <= ADJ_ADJACENT_KM ? 'adjacency' : 'proximity'
      entries.push({
        tier,
        distKm: d,
        targetProjectId: t.project_id, targetAsset: t.asset_name,
        peerProjectId: p.project_id, peerAsset: p.asset_name,
        peerCompany: p.company_ref, peerCompanyLabel: companyLabelOf(db, p.company_ref),
        commodity_ref: t.commodity_ref,
        conf: bothHigh ? 'high' : 'medium',
        url: p.url ?? t.url, // 对方资产坐标引用优先（新信息位），另一侧同有 params 引用
        date: [t.date, p.date].filter(Boolean).sort().pop(),
      })
    }
  }
  entries.sort((a, b) => (a.tier === b.tier ? a.distKm - b.distKm : a.tier === 'adjacency' ? -1 : 1))
  const beltFor = (ref, country) => {
    const set = beltMap.get(`${ref}|${country}`)
    if (!set?.size) return null
    let crossPairs = 0
    for (const key of set) {
      const [a, b] = key.split('|')
      const na = assets.find((x) => x.project_id === a), nb = assets.find((x) => x.project_id === b)
      if (na && nb && na.company_ref !== nb.company_ref) crossPairs++
    }
    return { country, totalPairs: set.size, crossPairs }
  }
  for (const e of entries) e.belt = beltFor(e.commodity_ref, countryKeyOf(target.find((t) => t.project_id === e.targetProjectId)?.location))
  return { entries }
}

// ── L2 公司边───────────────────────────────
// 商品边走既有逻辑字节不变；公司边（kind ∈ COMPANY_RELATION_KINDS）方向 =
// from_ref 近 30 天富化事件标题 × 方向谓词（复用 C6 主语消解谓词）按映射表
// 聚合（supplier/customer 同向、competitor 反向、partner/indirect 恒 unknown）；
// 无事件 → unknown；tier 规则不变（note+url+confidence='high' → direct）。
const L2_COMPANY_EVENT_WINDOW_DAYS = 30
const L2_COMPANY_EVENT_LIMIT = 8

// 单一事件标题的方向分类（从_ref 侧）：C6 主语消解后走正/负关键词（NEG 先判，
// 与 scoreL1 同序）；主体非本公司/无明确主语 → null（不计，宁缺勿滥）。
function companyEventDir(title, sym, terms) {
  const t = String(title ?? '')
  if (!t.trim()) return null
  if (resolveStatementActionSubject(t, sym, terms) !== 'own') return null
  if (MGMT_NEG_RE.test(t)) return 'negative'
  if (MGMT_POS_RE.test(t)) return 'positive'
  return null
}

function companyLabelOf(db, sym) {
  const row = db.prepare(`SELECT name, name_zh FROM entities WHERE type = 'company' AND ticker = ?`).get(sym)
  return row?.name_zh || row?.name || sym
}

// 公司边富化（商品字段 move 置 null → tierPct 自然取 -1；计数走 posN/negN）。
function companyEdgeEnrich(db, ed, upstream, today) {
  const sym = ed.from_ref
  const terms = companyOwnTerms(db, sym)
  const evts = recentEntityEvents(db, sym, L2_COMPANY_EVENT_WINDOW_DAYS, L2_COMPANY_EVENT_LIMIT, today)
  let posN = 0, negN = 0
  for (const e of evts) {
    const d = companyEventDir(e.title, sym, terms)
    if (d === 'positive') posN++
    else if (d === 'negative') negN++
  }
  const tier = ed.note && ed.evidence_url && ed.confidence === 'high' ? 'direct' : 'indirect' // tier 规则不变
  // 方向映射：supplier/customer 同向；competitor 反向；partner/indirect 恒 unknown
  let fromPos = posN, fromNeg = negN
  if (ed.kind === 'competitor') { fromPos = negN; fromNeg = posN }
  else if (ed.kind === 'partner' || ed.kind === 'indirect') { fromPos = 0; fromNeg = 0 }
  let edgeDir = null // 无事件 / 方向混动 / partner·indirect 恒 unknown
  if (fromPos > 0 && fromNeg === 0) edgeDir = 'positive'
  else if (fromNeg > 0 && fromPos === 0) edgeDir = 'negative'
  const up = (upstream ?? [])
    .filter((u) => u.from_ref === ed.from_ref && u.kind === ed.kind && isoOf(u.date) && String(u.date).slice(0, 10) <= today)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))[0]
  return {
    ed, ref: sym,
    label: companyLabelOf(db, sym),
    kindZh: RELATION_KIND_ZH[ed.kind] ?? ed.kind,
    tier, move: null,
    edgeDir,
    date: isoOf(evts[0]?.date) ?? isoOf(up?.date) ?? null,
    posN, negN, eventCount: evts.length,
    isCompanyEdge: true,
  }
}

function l2Signal(db, ticker, today) {
  const edges = db.prepare(`
    SELECT from_ref, to_ref, kind, commodity_ref, note, evidence_url, confidence, created_at
    FROM entity_relations WHERE to_ref = ? ORDER BY from_ref, kind`).all(ticker)
  // 裁决：产出品（kind='output'）价格驱动归 L1 公司本体
  // （l1Signal selfProducedDrivers），不进 L2——商品不是「关联方」。L2 只保留
  // 外部关联方边（input/substitute/complement 商品边 + 公司边）与空间邻距。
  const externalEdges = edges.filter((ed) => ed.kind !== 'output')
  const adj = adjacencyEvidence(db, ticker) // 同链邻距分层
  if (!externalEdges.length && !adj.entries.length) return emptySignal('L2', '关联方')
  const upstream = readUpstreamSignals(db, ticker) // 上游商品近期富化事件（既有读路径）
  const enriched = externalEdges.map((ed) => {
    if (COMPANY_RELATION_KINDS.includes(ed.kind)) return companyEdgeEnrich(db, ed, upstream, today)
    const ref = ed.commodity_ref || ed.from_ref
    const move = commodityMove(db, ref)
    const entry = commodityEntryFor(ref)
    const tier = ed.note && ed.evidence_url && ed.confidence === 'high' ? 'direct' : 'indirect'
    const up = (upstream ?? [])
      .filter((u) => u.from_ref === ed.from_ref && u.kind === ed.kind && isoOf(u.date) && String(u.date).slice(0, 10) <= today)
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))[0]
    return {
      ed, ref,
      label: entry?.nameZh ?? ref,
      kindZh: RELATION_KIND_ZH[ed.kind] ?? ed.kind,
      tier, move,
      edgeDir: combineEdgeDirection(ed.kind, move.dir),
      date: isoOf(up?.date) ?? move.lastDate ?? null,
    }
  })
  const posN = enriched.filter((x) => x.edgeDir === 'positive').length
  const negN = enriched.filter((x) => x.edgeDir === 'negative').length
  let direction = 'unknown'
  if (posN > 0 && negN > 0) direction = 'mixed'
  else if (posN > 0) direction = 'positive'
  else if (negN > 0) direction = 'negative'
  const hasDirect = enriched.some((x) => x.tier === 'direct')
  const hasAdjStrong = adj.entries.some((x) => x.tier === 'adjacency') // 跨公司 <50km 高置信坐标
  // 强直接边或 adjacency 档 → strong（结构权威）；仅间接边/近邻档 → weak（强度降档）。
  // 方向只由边贡献：空间邻距无法判定传导方向（地质/成本联动，与 L3 同诚实原则，不硬造）。
  const strength = (hasDirect || hasAdjStrong) ? 'strong' : 'weak'
  const confidence = (hasDirect || hasAdjStrong) ? 'high' : 'medium'
  const ranked = [...enriched].sort((a, b) =>
    (a.tier === b.tier ? 0 : a.tier === 'direct' ? -1 : 1) ||
    tierPct(b) - tierPct(a) ||
    String(b.date ?? '').localeCompare(String(a.date ?? '')))
  const evidence = []
  for (const x of ranked) {
    if (evidence.length >= 2 || !x.date) continue
    // er-* 证据带边 evidence_url（契约加法字段，可空
    // 抽取侧无 URL 不落库，此处 ?? null 兜底老边）；title 格式商品边/公司边一致
    // （label·kindZh：note（动作/方向语）），buildLayerInjectPrompt 按同一形态解析。
    const url = x.ed.evidence_url ? String(x.ed.evidence_url) : null
    if (x.isCompanyEdge) {
      const n = (x.posN ?? 0) + (x.negN ?? 0)
      const moveTxt = !n ? '近30天无方向性动态'
        : x.posN && x.negN ? `近30天${n}条动态（${x.posN}正向/${x.negN}负向）`
        : `近30天${x.posN ? `${x.posN}条正向` : `${x.negN}条负向`}动态`
      evidence.push({
        ref: `er-${x.ed.from_ref}-${x.ed.kind}`,
        title: `${x.label}·${x.kindZh}：${truncate(x.ed.note ?? '', 60)}（${moveTxt}）`,
        date: x.date, url,
      })
    } else {
      const moveTxt = x.move.dir ? `近${x.move.count}个交易日${x.move.dir === 'up' ? '涨' : '跌'}${(Math.abs(x.move.pct) * 100).toFixed(1)}%` : '近期方向暂不可判'
      evidence.push({
        ref: `er-${x.ed.from_ref}-${x.ed.kind}`,
        title: `${x.label}·${x.kindZh}：${truncate(x.ed.note ?? '', 60)}（${moveTxt}）`,
        date: x.date, url,
      })
    }
  }
  // 空间邻据保底一条（最近跨公司同链对；无边时为首条）——ref adj-<target>-<peer> 形态
  // （ref枚举新增：adj-<projectId>-<projectId>），title 沿用「label·档位：note
  // （坐标置信）」形态（evidenceNoteOf 兼容解析）；date = 坐标事实引用日期（params
  // evidence_date 较新者，前端依据行依赖非空 date）；url = 对方资产坐标引用。
  // 追加在边依据之后——边是方向性依据、邻距是结构性依据，两者都不挤占对方。
  const adjTop = adj.entries[0]
  if (adjTop) {
    evidence.push({
      ref: `adj-${adjTop.targetProjectId}-${adjTop.peerProjectId}`,
      title: `空间邻接·${adjTop.tier === 'adjacency' ? '邻接' : '近邻'}：${adjTop.peerAsset}（${adjTop.peerCompanyLabel}）距我司${adjTop.targetAsset} ${adjTop.distKm.toFixed(1)}km（坐标置信：${adjTop.conf === 'high' ? '高' : '中'}）`,
      date: adjTop.date,
      url: adjTop.url,
    })
  }
  // channel 必填（关联方 → 渠道 → 本公司影响，代码模板生成）
  const top = ranked[0]
  let channel = null
  if (top?.isCompanyEdge) {
    if (top.edgeDir && COMPANY_IMPACT_ZH[top.ed.kind]?.[top.edgeDir]) {
      const n = (top.posN ?? 0) + (top.negN ?? 0)
      const dirTxt = top.edgeDir === 'positive'
        ? `${top.posN}条正向动态${top.negN ? `、${top.negN}条负向` : ''}`
        : `${top.negN}条负向动态${top.posN ? `、${top.posN}条正向` : ''}`
      channel = `关联方「${top.label}」近30天${n ? dirTxt : '无方向性动态'}，经「${top.kindZh}」传导：${COMPANY_IMPACT_ZH[top.ed.kind][top.edgeDir]}`
    } else {
      channel = `关联方「${top.label}」存在${top.kindZh}关系${top.ed.note ? `（${truncate(top.ed.note, 40)}）` : ''}，近30天无明确方向动态`
    }
  } else if (top?.move?.dir && IMPACT_ZH[top.ed.kind]) {
    const im = IMPACT_ZH[top.ed.kind][top.move.dir]
    channel = `上游商品「${top.label}」近${top.move.count}个交易日${top.move.dir === 'up' ? '上涨' : '下跌'}${(Math.abs(top.move.pct) * 100).toFixed(1)}%，经「${top.kindZh}」传导：${im}`
  } else if (top) {
    channel = `与上游商品「${top.label}」存在${top.kindZh}关系${top.ed.note ? `（${truncate(top.ed.note, 40)}）` : ''}，近期上游价格方向暂不可判`
  }
  // 同链空间邻据句（channel 附加；无边且仅邻距时 channel = 邻距句）+ 同国成矿带背景
  // （presence 性计数，仅附加背景——不生成证据条目（避免噪声），无邻距证据不单独立层）。
  if (adjTop) {
    const tierZh = adjTop.tier === 'adjacency' ? '邻接' : '近邻'
    const confZh = adjTop.conf === 'high' ? '高' : '中'
    const adjSentence = `同链空间${tierZh}：${adjTop.peerCompanyLabel}「${adjTop.peerAsset}」距我司「${adjTop.targetAsset}」${adjTop.distKm.toFixed(1)}km（坐标置信：${confZh}）`
    channel = channel ? `${channel}；${adjSentence}` : adjSentence
    const belt = adjTop.belt
    if (belt) {
      const beltName = commodityEntryFor(adjTop.commodity_ref)?.nameZh ?? adjTop.commodity_ref
      channel += `；同国成矿带背景：同链「${beltName}」资产在${belt.country}共 ${belt.totalPairs} 对（跨公司 ${belt.crossPairs} 对）`
    }
  }
  return {
    layer: 'L2', label: '关联方',
    direction, strength,
    freshness: maxFreshness([...enriched.map((x) => x.date), ...adj.entries.map((e) => e.date)], today),
    confidence,
    channel,
    evidence,
  }
}

// ── L3 产业 ──────────────────────────────────────────────────────────────
// 粗标签集合（datapro同花顺一级口径，实测全库type='company' 仅此10个值）：
// 材料/工业/金融/科技/通讯/计算机/能源/医疗保健/日常消费/可选消费。
const COARSE_INDUSTRY_LABELS = new Set([
  '材料', '工业', '金融', '科技', '通讯', '计算机', '能源', '医疗保健', '日常消费', '可选消费',
])

// 粗标签 → 细分行业桶（映射依据 = industry-templates.mjs 模板桶的 gics.industries / 成员白名单）。
// 纪律：只有该标签下「驱动变量可归入同一模板桶」才映射；混装标签一律 null（不猜）——
// 这些公司的细分由 Yahoo 细分行业（company_fundamentals.profile.industry）或
// ticker 覆盖表（INDUSTRY_FINE_TICKER_MAP）补齐；补不齐 → L3 诚实空态（待细分）。
export const INDUSTRY_BUCKET_FINE_MAP = {
  // 能源：datapro「能源」= 油气（实测 2 只均为 Oil & Gas Integrated）→ T04 大宗能源预置边
  '能源': { key: 'T04', label: '大宗能源', basis: 'T04_ENTITY_RELATIONS（Oil & Gas 族；成员 0857.HK/601857.SS 均为油气一体化）' },
  // 材料：铜/金/锂/稀土/钢/化工/玻璃混装——T01 只覆盖金属矿（万华化学/宝丰能源 属化工）→ 不猜
  '材料': null,
  // 工业：风电设备/机器人/激光/锂电/3D 打印混装（明阳 vs 宇树同标签）→ 不猜
  '工业': null,
  // 金融：银行/券商/保险混装（T05 只覆盖美国银行）→ 不猜
  '金融': null,
  // 科技/计算机：半导体/软件/PCB/服务器混装（T-Semi 无 ticker 白名单）→ 不猜
  '科技': null,
  '计算机': null,
  // 通讯：电信服务/互联网/通信设备混装 → 不猜
  '通讯': null,
  // 医疗保健：中药/化药/器械/生物科技混装（T12/T13 为 ticker 白名单）→ 不猜
  '医疗保健': null,
  // 日常消费/可选消费：白酒/家电/汽车/餐饮/零售混装 → 不猜
  '日常消费': null,
  '可选消费': null,
}

// ticker 级细分覆盖（手写；仅收「粗标签 + Yahoo 细分行业缺失」且必须细分的旗舰票）。
// 每条须写 basis（来源可回验）；不做全库普查式补录——其余粗标签票 L3 诚实空态（待细分）。
const INDUSTRY_FINE_TICKER_MAP = new Map([
  ['601615.SS', { key: 'wind-equipment', label: '风电设备', basis: '明阳智能：风机整机/叶片（datapro 粗标签「工业」，Yahoo 细分行业缺失）' }],
])

// 行业索引（按 db 实例缓存 10 分钟，同 STATS_TTL_MS）：一次查全部 company 行（含 Yahoo
// 细分行业），按解析链定出细分键 → byTicker/byFineKey 两张表。零写库；旧库/缺表 → 空索引。
const industryIndexCache = new WeakMap() // db → { at, data }（WeakMap：测试多库/多进程副本互不串缓存）
function industryIndex(db) {
  const hit = industryIndexCache.get(db)
  if (hit && Date.now() - hit.at < STATS_TTL_MS) return hit.data
  const data = { byTicker: new Map(), byFineKey: new Map() }
  try {
    const rows = db.prepare(`
      SELECT e.ticker, e.name, e.name_zh, e.metadata,
             json_extract(f.payload, '$.profile.industry') AS yahoo_industry
      FROM entities e LEFT JOIN company_fundamentals f ON f.ticker = e.ticker
      WHERE e.type = 'company' AND e.ticker IS NOT NULL`).all()
    for (const r of rows) {
      const md = safeParse(r.metadata, {})
      const raw = typeof md?.industry === 'string' && md.industry.trim() ? md.industry.trim() : null
      const yahoo = typeof r.yahoo_industry === 'string' && r.yahoo_industry.trim() ? r.yahoo_industry.trim() : null
      const coarse = raw == null || COARSE_INDUSTRY_LABELS.has(raw)
      let fine = null, source = null
      if (raw && !coarse) {
        fine = { key: raw.toLowerCase(), label: raw } // Yahoo GICS/EODHD 细分行业原值
        source = 'gics'
      } else {
        const ov = INDUSTRY_FINE_TICKER_MAP.get(r.ticker)
        if (ov) { fine = { key: ov.key, label: ov.label }; source = 'ticker-override' }
        else if (yahoo && !COARSE_INDUSTRY_LABELS.has(yahoo)) { fine = { key: yahoo.toLowerCase(), label: yahoo }; source = 'yahoo-fine' }
        else if (raw && INDUSTRY_BUCKET_FINE_MAP[raw]) {
          const b = INDUSTRY_BUCKET_FINE_MAP[raw]
          fine = { key: b.key, label: b.label }; source = 'coarse-map'
        }
      }
      const it = {
        ticker: r.ticker, name: r.name_zh || r.name || r.ticker,
        raw, coarse, fine, source,
        // 同名双上市识别（601318.SS↔2318.HK / 601995.SS↔3908.HK / 0883.HK↔600938.SS）：
        // normalizeEntity 剥法律/资格后缀（LIMITED/CO/HK 类别后缀），英文名与中文名各自成键。
        normNames: [normalizeEntity(r.name), normalizeEntity(r.name_zh)].filter(Boolean),
      }
      data.byTicker.set(r.ticker, it)
      if (fine) {
        if (!data.byFineKey.has(fine.key)) data.byFineKey.set(fine.key, [])
        data.byFineKey.get(fine.key).push(it)
      }
    }
  } catch { /* 旧库/缺 company_fundamentals 表 → 空索引（L3 诚实空态） */ }
  industryIndexCache.set(db, { at: Date.now(), data })
  return data
}

/** 本公司 L3 行业解析（供端点/测试/统计）：{ ticker, raw, coarse, fine:{key,label}|null, source }。 */
export function resolveL3Industry(db, ticker) {
  const it = industryIndex(db).byTicker.get(String(ticker ?? ''))
  if (!it) return null
  return { ticker: it.ticker, raw: it.raw, coarse: it.coarse, fine: it.fine, source: it.source }
}

// ── 子行业切分─────────────────────────────────
// 问题（盲测实锤）：同 GICS 细分行业 ≠ 同子行业。粗/残余桶把不同子行业混装——
//   「Other Industrial Metals & Mining」= 锂/稀土/铜/铁矿石/铝土矿/矿砂（PLS.AX 页引
//     RIO.AX 的 Aurukun 铝土矿新闻，与 BHP.AX 页引用同两条 → 密度与依据被同一批他子行业
//     新闻灌满）；「Specialty Chemicals」= 锂盐/半导体材料/医美原料/防水材料（688363.SS
//     华熙引瑞能半导体碳化硅、晶瑞电材 → 与玻尿酸/医美主业无关）。
//
// 宽桶清单（人工，逐条写 basis；**只收实测会串子的 GICS 残余/宽泛桶**，其余桶名即子行业）：
const L3_BROAD_FINE_KEYS = new Map([
  ['other industrial metals & mining', { basis: '实测 35 家成员的商品锚 ≥6 种（锂 SPOT-LI / 稀土 SPOT-REE / 铜 / 铝 / 锌 / 铁矿石 / 金），桶名不含子行业信息；PLS 引铝土矿实锤' }],
  ['specialty chemicals', { basis: '实测 13 家成员分属锂盐（天齐/盛新）/半导体材料（瑞能/晶瑞）/医美原料（华熙）/防水材料（东方雨虹）三个以上子行业；华熙引碳化硅实锤' }],
])

// 商品锚（子行业判据的实体侧输入）：entity_relations kind='output' 的 commodity_ref。
// 与 L1 selfProducedDrivers / L2 output 边**同源**（T01/T04 模板播种，实测 32 家公司有锚）。
// 一次查全库、按 db 缓存 10 分钟（与 industryIndex 同 TTL；WeakMap 防测试多库串缓存）。
const commodityAnchorCache = new WeakMap() // db → { at, map: Map<ticker, Set<ref>> }
function commodityAnchors(db) {
  const hit = commodityAnchorCache.get(db)
  if (hit && Date.now() - hit.at < STATS_TTL_MS) return hit.map
  const map = new Map()
  try {
    for (const r of db.prepare(`
      SELECT to_ref, COALESCE(commodity_ref, from_ref) AS ref
      FROM entity_relations WHERE kind = 'output'`).all()) {
      const k = String(r.to_ref ?? '')
      if (!k || !r.ref) continue
      if (!map.has(k)) map.set(k, new Set())
      map.get(k).add(String(r.ref).toUpperCase())
    }
  } catch { /* 旧库/缺表 → 无锚（判据退化为「按行业桶」，与改动前一致） */ }
  commodityAnchorCache.set(db, { at: Date.now(), map })
  return map
}
const emptyAnchorSet = new Set()
/** 某 ticker 的商品锚（无 → 空集；锚读取器按 db 缓存）。 */
function makeAnchorReader(db) {
  const anchors = commodityAnchors(db)
  return (ticker) => anchors.get(String(ticker ?? '')) ?? emptyAnchorSet
}
const anchorsIntersect = (a, b) => { for (const x of a) if (b.has(x)) return true; return false }

/** 同业公司（纯函数，索引 + 锚读取器注入；供端点与 /api/health 统计同口径复用）。
 * 规则（注释即规则，见上方子行业切分说明）：
 *   ① 窄桶 + 本公司无锚 → 全集（桶名即子行业，现状不变）；
 *   ② 窄桶 + 本公司有锚 → 软切：剔除「有锚但与本公司无交集」的同业（无锚同业保留，
 *      可核验性不足但桶名已限定子行业）；
 *   ③ 宽桶 + 本公司有锚 → 严格切分：只留共享 ≥1 商品锚的同业（子行业 = 主营商品）；
 *   ④ 宽桶 + 本公司无锚 → 保持全集（密度），但依据侧另设「同业公司级证据抑制」
 *      （l3Signal，见注释）——站内数据无法判定谁可比，不假装可比、也不据此删密度。 */
export function l3PeersIn(idx, ticker, anchorOf) {
  const me = idx.byTicker.get(String(ticker ?? ''))
  if (!me?.fine) return []
  const ownNames = new Set(me.normNames)
  const pool = (idx.byFineKey.get(me.fine.key) ?? [])
    .filter((c) => c.ticker !== me.ticker && !c.normNames.some((n) => ownNames.has(n)))
  const ownAnchors = anchorOf(ticker)
  const broad = L3_BROAD_FINE_KEYS.has(me.fine.key)
  if (!ownAnchors.size) return pool // ① / ④
  if (!broad) return pool.filter((c) => { const a = anchorOf(c.ticker); return a.size === 0 || anchorsIntersect(a, ownAnchors) }) // ②
  return pool.filter((c) => anchorsIntersect(anchorOf(c.ticker), ownAnchors)) // ③
}

/** 同业公司（同细分行业 ∩ 子行业切分；剔除本公司自身及其同名双上市）。细分行业未定 → 空数组。 */
export function l3Peers(db, ticker) {
  return l3PeersIn(industryIndex(db), ticker, makeAnchorReader(db))
}

// ── L3 产业级证据白名单────────────────────────────────
// 四类产业级事实（命中任一即入 L3 evidence；例行公司事务与行情评述一律不命中）：
//   ① price        商品价格变动：标题命中商品注册表品种名/别名（commodityTitleEvidence，
//                   与 linkVerdict 同口径）或事件带商品族标签（COMMODITY_CONTEXT_FAMILY_TAGS，
//                   quotes.mjs 商品语境同源），且含价格方向词（上涨/下跌/走高/跌破/…）
//   ② policy       行业政策/监管文件：政策/规划/条例/关税/配额/出口管制/许可证/补贴/标准/
//                   监管/审批/核准/立法/禁令/限产/去产能/整治…
//   ③ data         行业产量/库存/景气数据：产量/产能/开工率/库存/销量/出货/装机/发运/
//                   进出口/市占率/产销/价格指数/景气/订单/交付量/产量指引…
//   ④ peer-action  同业权威动态：同业公司（调用方已限定 peer 集）的经营动作——投产/扩产/
//                   复产/停产/减产/检修/中标/签约/收购/并购/增资/合资/勘探/储量/资源量…
// 反例（不命中）：分红派息/回购/人事任免/董事会/财报业绩/债券票据/质押担保/研报周报/
//   上市首日/募资——例行公司事务或行情评述，不是「产业级」事实。
const L3_PRICE_DIR_RE = /上涨|下跌|涨价|跌价|走高|走低|升破|跌破|创新高|创新低|反弹|回落|升水|贴水|飙升|暴跌|大涨|大跌|提价|降价/
// 「退税」收窄为「出口退税」（B-4）：裸「退税」会命中离境退税/门店退税等消费
// 零售类新闻（0857.HK 实锤「广东中石化加能站门店落地离境退税业务」被当产业政策）——
// 该词本意是出口退税这类外贸产业政策。
const L3_POLICY_RE = /政策|规划|条例|办法|细则|关税|配额|出口管制|许可证|牌照|补贴|出口退税|标准|监管|审批|核准|立法|法案|禁令|限产|去产能|整治|督察|反倾销/
const L3_INDUSTRY_DATA_RE = /产量|产能|开工率|库存|销量|销售额|出货|装机|发运|到港|进出口|进口量|出口量|市占率|产销|供给|需求|价格指数|景气|订单|交付量|产量指引|产量目标|运价/
const L3_PEER_ACTION_RE = /投产|扩产|复产|停产|减产|检修|关停|中标|签约|签署|收购|并购|重组|增资|合资|勘探|储量|资源量|开工建设|产能扩张|量产|技术突破|新建|扩建/
const L3_NOISE_RE = /债券|票据|质押|担保|募集资金|股东大会|董事会|监事|辞任|辞职|派息|分红|股息|回购|减持|增持|研报|周报|日报|业绩|净利润|半年报|年报|季报|股东户数|限售|解禁|董事|任免|任命|聘任|换届|高管|章程|审计报告|内部控制|投资者|答记者问|澄清|更正|中介机构|保荐|承销|招股|上市首日|配股|定增|可转债|股权激励|股票购买计划|证券报价/
const L3_CANDIDATE_LIMIT = 200 // 证据候选上限（近窗口内按日期倒序取最近 N 条同业事件后过白名单）
// 同业公司级动作的「结构性」子集（B-4）：产能/资源/投产/勘探/储量类
// 是产业供需事实（可作 L3 依据）；不在此列的同业动作（收购/并购/签约/合资/增资/重组等交易
// 类）是那家公司自己的事—— 盲测「这三条对我判断这家公司没有任何信息量」点名全是交易类。
const L3_PEER_STRUCTURAL_RE = /投产|扩产|复产|停产|减产|检修|关停|勘探|储量|资源量|开工建设|产能扩张|量产|新建|扩建|技术突破|中标/

// ── 医药 L3 收窄（盲测批，其他行业不动）────────────────────
// 背景（盲测实锤）：同业白名单对医药公司过宽——CRO 检测服务类同业事件（百诚医药旗下
// 百伦检测「中标昆药集团基因毒性杂质评估采购项目」）与 1093.HK 自有管线毫无交集，却被
// 当作「产业级证据」挂上 L3。医药的价值链锚是靶点/适应症/药物代码，不是通用产能密度，
// 故收窄为：**仅当同业事件与本公司自有管线同靶点/同适应症/直接竞品命名（药物代码或
// 靶点/适应症词命中）才作为医药公司的 L3 证据**。
// 实现（零 LLM 词表交集法）：本公司管线词表 = 本公司近 365 天事件标题里的药物代码
// ∪ 靶点/适应症词典中在本公司事件里出现过的词；同业事件标题与之交集为空 → 不入证据。
// 守卫（其他行业不动）：仅当细分行业判定为医药（PHARMA_INDUSTRY_RE）且词表非空时才传
// ownPipeline；其他行业 / 词表为空（无事件、纯 CRO 无自有管线）→ 传 null →
// classifyL3Evidence 行为与改动前逐字节一致。
const PHARMA_INDUSTRY_RE = /drug manufactur|pharma|biotech|biotechnology|therapeutic|medicine|医药|生物制品|制药|中药|疫苗/i
const PHARMA_PIPELINE_WINDOW_DAYS = 365 // 自有管线回溯窗口（药物代码跨年稳定，比 L3 密度窗口长）
// 药物代码（标题里的研发代号，如 SYH2083 / HRS-6209 / HB1801；要求 2-5 个字母 + 3-5 位数字，
// 避免误吞 PD-1/GLP-1 这类单数字靶点名）
const DRUG_CODE_RE = /\b[A-Z]{2,5}[-–]?\d{3,5}\b/g
// 靶点/适应症词典（中英，站内医药事件标题高频词；只做「本公司出现过 → 同业也出现」的交集
// 判定，不做任何医学推断。增量维护即可，不追求穷举）
const PHARMA_TARGET_TERMS = [
  // 靶点（英文）
  'EGFR', 'HER2', 'HER3', 'ALK', 'BRAF', 'KRAS', 'ROS1', 'NTRK', 'RET', 'FGFR', 'MET',
  'PD-1', 'PD-L1', 'CTLA-4', 'TIGIT', 'LAG-3', 'CLDN18.2', 'TROP2', 'B7-H3', 'BCMA',
  'CD19', 'CD20', 'CD38', 'GLP-1', 'GIP', 'PCSK9', 'VEGF', 'VEGFR', 'BTK', 'PARP', 'JAK', 'mTOR', 'PI3K',
  'NSCLC', 'SCLC', 'RSV', 'HPV', 'HBV', 'HCV', 'HIV',
  // 适应症/疾病（中文）
  '肺癌', '非小细胞肺癌', '小细胞肺癌', '乳腺癌', '胃癌', '肝癌', '肝细胞癌', '结直肠癌',
  '食管癌', '头颈鳞癌', '鼻咽癌', '宫颈癌', '卵巢癌', '前列腺癌', '胰腺癌', '胆道癌',
  '淋巴瘤', '白血病', '多发性骨髓瘤', '黑色素瘤', '胶质瘤', '实体瘤', '血液瘤',
  '银屑病', '特应性皮炎', '类风湿关节炎', '红斑狼疮', '哮喘', '慢阻肺', '慢性阻塞性肺',
  '糖尿病', '肥胖', '超重', '减重', '体重管理', '高血脂', '高胆固醇', '高血压',
  '阿尔茨海默', '帕金森', '抑郁症', '精神分裂', '癫痫', '流感', '呼吸道合胞病毒',
  '带状疱疹', '猴痘', '乙肝', '丙肝', '艾滋病', '麻醉', '镇痛', '抗感染', '贫血',
  '骨质疏松', '痛风', '干眼症', '青光眼', '黄斑变性', '痤疮', '脱发', '慢性肾病',
  '心力衰竭', '房颤', '血栓', '抗凝', '卒中', '炎症性肠病', '克罗恩', '溃疡性结肠炎',
  '甲状腺', '生长激素',
]
const PHARMA_CODE_NORM = (s) => String(s ?? '').toUpperCase().replace(/[-–]/g, '')
// 词典命中正则（一次性构建）：ASCII 词加词边界（防 MET 命中 Metal 类误报），CJK 词原样；
// 命中后经 canonical 表归一（源文大小写不影响词表键）。
const PHARMA_TERM_CANON = new Map(PHARMA_TARGET_TERMS.map((t) => [t.toLowerCase(), t]))
const PHARMA_TERM_RE = new RegExp(
  PHARMA_TARGET_TERMS
    .map((t) => (/^[\x20-\x7E]+$/.test(t) ? `\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b` : t))
    .join('|'),
  'gi',
)
/** 纯函数：从标题集合抽本公司自有管线词表 { codes:Set, terms:Set }（零 LLM、零 IO）。 */
export function extractPipelineTerms(titles) {
  const codes = new Set()
  const terms = new Set()
  for (const raw of titles ?? []) {
    const s = String(raw ?? '')
    if (!s) continue
    for (const m of s.matchAll(DRUG_CODE_RE)) codes.add(PHARMA_CODE_NORM(m[0]))
    for (const m of s.matchAll(PHARMA_TERM_RE)) {
      const canon = PHARMA_TERM_CANON.get(m[0].toLowerCase())
      if (canon) terms.add(canon)
    }
  }
  return { codes, terms }
}
/** 纯函数：同业标题是否与本公司管线交集（药物代码或靶点/适应症词命中）。
 *  ownPipeline 为 null/空 → 恒 true（不收窄，其他行业与无词表情形行为不变）。 */
export function pipelineHit(title, ownPipeline) {
  if (!ownPipeline || (!ownPipeline.codes?.size && !ownPipeline.terms?.size)) return true
  const s = String(title ?? '')
  if (!s) return false
  for (const m of s.matchAll(DRUG_CODE_RE)) {
    if (ownPipeline.codes?.has(PHARMA_CODE_NORM(m[0]))) return true
  }
  for (const m of s.matchAll(PHARMA_TERM_RE)) {
    const canon = PHARMA_TERM_CANON.get(m[0].toLowerCase())
    if (canon && ownPipeline.terms?.has(canon)) return true
  }
  return false
}
/** 本公司自有管线词表（医药收窄用）：细分行业非医药 / 无自有事件 / 词表为空 → null
 *  （=不收窄，诚实降级；查询失败同样 null，绝不让收窄逻辑把证据面误清空）。 */
function pharmaPipelineFor(db, ticker, today, fineLabel) {
  if (!PHARMA_INDUSTRY_RE.test(String(fineLabel ?? ''))) return null
  try {
    const rows = db.prepare(`
      SELECT e.title FROM event_entities ee JOIN events e ON e.id = ee.event_id
      WHERE ee.entity_ref = ? AND e.enriched = 1 AND e.date >= ? AND e.date <= ?
      ORDER BY e.date DESC LIMIT 400`)
      .all(ticker, isoDaysAgo(today, PHARMA_PIPELINE_WINDOW_DAYS), today)
    const { codes, terms } = extractPipelineTerms(rows.map((r) => r.title))
    return codes.size || terms.size ? { codes, terms } : null
  } catch { return null }
}

/** 纯函数：L3 产业级证据分类。命中返回类别（price/policy/data/peer-action），否则 null。
 *  ownPipeline（可选，仅医药公司传入）：peer-action 类需与本公司管线交集（见上方收窄说明）；
 *  其余三类（price/policy/data）是全行业事实，不受收窄影响。 */
export function classifyL3Evidence(title, tags = [], ownPipeline = null) {
  const t = String(title ?? '').trim()
  if (!t || L3_NOISE_RE.test(t)) return null
  const commodityHit = (tags ?? []).some((x) => COMMODITY_CONTEXT_FAMILY_TAGS.has(x))
    || COMMODITIES.some((c) => commodityTitleEvidence(c.ref, t))
  if (commodityHit && L3_PRICE_DIR_RE.test(t)) return 'price'
  if (L3_POLICY_RE.test(t)) return 'policy'
  if (L3_INDUSTRY_DATA_RE.test(t)) return 'data'
  if (L3_PEER_ACTION_RE.test(t)) return pipelineHit(t, ownPipeline) ? 'peer-action' : null
  return null
}

/** 同业事件窗口统计：{ count（去重事件数，密度用）, rows（最近 L3_CANDIDATE_LIMIT 条候选，含 tags）}。 */
function l3PeerEvents(db, peers, today) {
  const refs = (peers ?? []).map((p) => p.ticker)
  if (!refs.length) return { count: 0, rows: [] }
  const ph = refs.map(() => '?').join(',')
  const cutoff = isoDaysAgo(today, L3_EVENT_WINDOW_DAYS)
  // 日历事实（srv-cal 财报日等未来日期预定行）不入产业密度/依据——日历事实纪律：
  // 只展示、不作预测依据（与 pred_type='calendar' 同口径精神）。DISTINCT：同一事件
  // 经多条同业链接（多实体挂同一事件/双上市）只计一次。
  let count = 0
  try {
    count = Number(db.prepare(`
      SELECT COUNT(DISTINCT ee.event_id) AS c FROM event_entities ee
      JOIN events e ON e.id = ee.event_id
      WHERE ee.entity_ref IN (${ph}) AND e.enriched = 1 AND e.date >= ? AND e.date <= ?
        AND e.id NOT LIKE 'srv-cal%'`).get(...refs, cutoff, today).c ?? 0)
  } catch { return { count: 0, rows: [] } } // 旧库/缺表 → 密度不可算（诚实空态）
  let rows = []
  try {
    rows = db.prepare(`
      SELECT e.id, e.date, e.title, GROUP_CONCAT(t.tag) AS tags FROM event_entities ee
      JOIN events e ON e.id = ee.event_id
      LEFT JOIN event_subject_tags t ON t.event_id = e.id
      WHERE ee.entity_ref IN (${ph}) AND e.enriched = 1 AND e.date >= ? AND e.date <= ?
        AND e.id NOT LIKE 'srv-cal%'
      GROUP BY e.id ORDER BY e.date DESC LIMIT ?`).all(...refs, cutoff, today, L3_CANDIDATE_LIMIT)
      .map((r) => ({ id: String(r.id), date: isoOf(r.date), title: String(r.title ?? ''), tags: String(r.tags ?? '').split(',').filter(Boolean) }))
      .filter((r) => r.date)
  } catch { rows = [] } // 缺 event_subject_tags → 证据候选不可算（密度仍在）
  return { count, rows }
}

/** 同业公司名（中/英）词表：无锚公司的「点名同业」抑制依据（B-4）。
 *  批 6 只用 index 的展示名（= name_zh||name）且只对宽桶无锚生效——英文名同业（Santos /
 *  Karoon Energy）在中文标题里点不到 → 漏抑制（0883.HK 实锤）。此处按 ticker 取原始
 *  entities 行（name/name_zh/aliases 全量），CJK ≥2 字 / ASCII ≥3 字符入表。 */
function peerNameTerms(db, peers) {
  const refs = (peers ?? []).map((p) => p?.ticker).filter(Boolean)
  if (!refs.length) return []
  const ph = refs.map(() => '?').join(',')
  let rows = []
  try {
    rows = db.prepare(`SELECT name, name_zh, aliases FROM entities WHERE type = 'company' AND ticker IN (${ph})`).all(...refs)
  } catch {
    return [] // 旧库/缺表 → 无词表（判据退化为「按类闸」，不误删）
  }
  const out = new Set()
  for (const r of rows) {
    for (const raw of [r?.name_zh, r?.name, ...safeParse(r?.aliases, [])]) {
      const s = String(raw ?? '').trim()
      if (!s) continue
      if (/\p{Script=Han}/u.test(s) ? s.length >= 2 : s.length >= 3) out.add(s)
    }
  }
  return [...out]
}

/** 本公司近窗口事件 id 集（L3 层间去重：本公司自身事件归 L1，不进 L3）。 */
function ownEventIds(db, ticker, today) {
  try {
    return new Set(db.prepare(`
      SELECT DISTINCT ee.event_id AS id FROM event_entities ee
      JOIN events e ON e.id = ee.event_id
      WHERE ee.entity_ref = ? AND e.date >= ? AND e.date <= ?`)
      .all(ticker, isoDaysAgo(today, L3_EVENT_WINDOW_DAYS), today).map((r) => String(r.id)))
  } catch { return new Set() }
}

function l3Signal(db, ticker, today, l1Evidence = []) {
  const res = resolveL3Industry(db, ticker)
  if (!res) {
    // 实体行缺失（端点已前置守卫；防御性兜底）→ 不可算（诚实空态）
    return { ...emptySignal('L3', '产业'), channel: '行业分类缺失（entities 无本公司行），暂无产业级依据' }
  }
  if (!res.fine) {
    // 细分行业定不了（粗标签无 Yahoo 细分/覆盖，或行业字段全缺）→ 诚实空态；
    // 有粗标签时如实展示并标「待细分」（不猜）
    return {
      ...emptySignal('L3', '产业'),
      channel: res.raw
        ? `行业分类「${res.raw}」（粗标签，待细分）：暂无可比同业口径，暂无产业级依据`
        : '行业分类缺失（entities.metadata.industry 为空且无 Yahoo 细分行业），暂无产业级依据',
    }
  }
  const peers = l3Peers(db, ticker)
  const { count, rows } = l3PeerEvents(db, peers, today)
  let strength = 'none'
  if (count >= L3_DENSITY_BANDS.strong) strength = 'strong'
  else if (count >= L3_DENSITY_BANDS.moderate) strength = 'moderate'
  else if (count >= L3_DENSITY_BANDS.weak) strength = 'weak'
  // 证据 = 同业事件 ∩ 产业级白名单 − 本公司主体（层间去重三闸）：
  //   ① 本公司直连事件 id（event_entities.entity_ref = 本公司）
  //   ② L1 evidence 已用的 event id（同一 event 不得双现 L1/L3）
  //   ③ 标题命中本公司名/别名（跨故事重复入库的同题事件，如中金 M&A 经标的方故事入 L3）
  const ownTerms = companyOwnTerms(db, ticker)
  const ownIds = ownEventIds(db, ticker, today)
  // 医药 L3 收窄：非医药行业 / 词表为空 → null → 白名单行为与改动前一致
  const ownPipeline = pharmaPipelineFor(db, ticker, today, res.fine.label)
  const l1Ids = new Set(
    (l1Evidence ?? []).map((e) => String(e?.ref ?? '')).filter((r) => r.startsWith('event-')).map((r) => r.slice(6)),
  )
  // 子行业依据相关性闸（宽桶闸 → B-4推广到全部桶）：
  // 背景（盲测，用户原话「这三条对我判断这家公司没有任何信息量，而它们被放在『五层
  //   归因』里，占了一个正式的归因层」）：批 6 只对「宽桶 + 无锚」抑制同业公司级事实，
  //   于是 1208（Copper）/0883（Oil & Gas E&P）/0857（Oil & Gas Integrated）/601728
  //   （Telecom Services）这些**窄桶**票照旧把同业公司自己的新闻当产业级依据——窄桶只保证
  //   桶名即子行业，不保证「那家公司的事」与本公司相关。现分两条：
  //   ① 有商品锚（entity_relations kind='output'）：依据标题必须点名本公司主营商品
  //      （批 6 的宽桶闸推广——池按锚切分仍可能有成员是多商品公司，商品不匹配的事实不算
  //      本公司子行业依据；宁可漏，不可误报）。
  //   ② 无商品锚：站内没有可核验的链条锚点 → 商品价格类事实无法核验是否属于本公司产业
  //      （华熙×「六氟磷酸锂涨价」实锤：靠商品族标签命中的价格事实与玻尿酸无关）→ 不出；
  //      同业公司级经营动作是「那家同业自己的事」、不是产业级事实（Santos 收购/联通签约
  //      实锤）→ 不出（医药例外：classifyL3Evidence 已按自有管线交集收窄）；行业级政策/数据
  // 保留（不依赖商品锚的公共事实），凡点名同业的条目一律跳过（口径推广）。
  //   密度（strength）不受本闸影响——口径仍是同行业事件密度；本闸只管依据行。
  const ownAnchorSet = makeAnchorReader(db)(ticker)
  const broad = L3_BROAD_FINE_KEYS.has(res.fine.key)
  const broadSuppressed = broad && ownAnchorSet.size === 0
  const anchoredRefs = [...ownAnchorSet]
  const anchored = anchoredRefs.length > 0
  const peerTerms = anchored ? [] : peerNameTerms(db, peers)
  const cands = []
  for (const r of rows) {
    if (ownIds.has(r.id) || l1Ids.has(r.id)) continue
    const lower = r.title.toLowerCase()
    if (ownTerms.some((term) => termHit(term, r.title, lower))) continue
    const cls = classifyL3Evidence(r.title, r.tags, ownPipeline)
    if (!cls) continue
    if (cls === 'peer-action') {
      // ④ 同业公司级动作分两类（B-4）：「结构性动作」（产能/资源/投产/勘探/储量…）是产业供需
      // 事实，可作依据；「交易类动作」（收购/并购/签约/合资/增资/重组…）是那家公司自己的事，
      // 对读者零信息量（盲测点名：Santos 收购 PNG 权益 / 联通签战略合作协议 / 中石化加能站
      // 离店退税 / 晶瑞电材合营案）→ 不出。医药例外：classifyL3Evidence 已按自有管线交集收窄
      
      const pipelineVerified = Boolean(ownPipeline)
      if (!pipelineVerified && !L3_PEER_STRUCTURAL_RE.test(r.title)) continue
    }
    if (anchored) {
      if (!anchoredRefs.some((ref) => commodityTitleEvidence(ref, r.title))) continue // ①
    } else {
      // ②无锚：站内没有可核验的本公司链条锚点——任何同业事件都无法证明与本公司的产业相关性。
      // 实锤（用户原话「这三条对我判断这家公司没有任何信息量，而它们被放在『五层归因』里
      // 占了一个正式的归因层」「比留空更糟」）：华熙（玻尿酸）被引「六氟磷酸锂涨价」（价格类）
      // →「稀土配额收紧」（政策类）；0883 被引 Santos 收购/Karoon 出口税。三类闸后仍会漏
      // 政策/数据类（异链配额、关税申诉），故无锚公司**依据行一律不出**——密度照实展示、
      // channel 说明「暂无产业级依据」（诚实空态优于无关事实）。
      // 唯一例外 = 医药管线交集收窄（ownPipeline 非空：classifyL3Evidence 已按同靶点/
      // 适应症/竞品交集闸过同业动作，那是可核验的相关性证据）。
      if (!ownPipeline) continue
      if (cls === 'price') continue // 医药：商品价格类同样无法核验链条相关性
      if (cls === 'peer-action' && !pipelineHit(r.title, ownPipeline)) continue
      if (peerTerms.some((n) => r.title.includes(n)) && cls !== 'peer-action') continue
    }
    cands.push({ r, cls })
  }
  // 排序（B-4）：产业级事实（价格/政策/数据）优先于同业公司级动作——「归因层摆同业自己的
  // 并购/签约新闻」是盲测抱怨主体；同类内保持 SQL 的日期倒序（Array#sort 稳定）。
  cands.sort((a, b) => (a.cls === 'peer-action' ? 1 : 0) - (b.cls === 'peer-action' ? 1 : 0))
  const evidence = cands.slice(0, 2).map(({ r }) => ({ ref: `event-${r.id}`, title: r.title, date: r.date, url: null }))
  // 代码不判行业方向（诚实原则）——只有密度无方向；证据空缺时如实写「暂无产业级依据」。
  const densityTxt = `行业「${res.fine.label}」近 ${L3_EVENT_WINDOW_DAYS} 天 ${count} 条同业事件`
  // 池口径声明（诚实标注，不发明方向）：宽桶无锚 → 桶含多子行业、密度仅供参照；
  // 宽桶有锚 → 已按主营商品切分（给出商品中文名，让读者知道「为什么是这几家」）。
  const poolNote = broadSuppressed
    ? `；行业口径为 GICS 行业级「${res.fine.label}」（含多个子行业），同业公司级事实不作产业级依据，密度仅供参照`
    : (L3_BROAD_FINE_KEYS.has(res.fine.key) && ownAnchorSet.size
      ? `；同业池已按主营商品切分（${[...ownAnchorSet].map((r) => commodityEntryFor(r)?.nameZh ?? r).join('/')}）`
      : '')
  const dates = evidence.length ? evidence.map((e) => e.date) : rows.map((r) => r.date)
  return {
    layer: 'L3', label: '产业',
    direction: 'unknown', strength,
    freshness: maxFreshness(dates, today),
    confidence: strength === 'none' ? null : (evidence.length ? 'medium' : 'low'),
    channel: evidence.length
      ? `${densityTxt}（密度档：${strength}），行业景气方向不作判定${poolNote}`
      : `${densityTxt}，暂无产业级依据${poolNote}`,
    evidence,
  }
}

// ── L4 国家/大盘 ─────────────────────────────────────────────────────────
const indexBarsCache = { at: 0, map: new Map() }
async function indexDailyBars(symbol) {
  const hit = indexBarsCache.map.get(symbol)
  if (hit && Date.now() - indexBarsCache.at < INDEX_BARS_TTL_MS) return hit
  try {
    const r = await fetchYahooChart5y(symbol)
    const bars = (r?.bars ?? [])
      .map((b) => ({ date: isoOf(b.date), close: Number(b.close) }))
      .filter((b) => b.date && Number.isFinite(b.close) && b.close > 0)
      .sort((a, b) => a.date.localeCompare(b.date))
    if (!bars.length) return null
    indexBarsCache.at = Date.now()
    indexBarsCache.map.set(symbol, bars)
    return bars
  } catch {
    return null // 上游失败 → 诚实空态（下轮请求重试，与裁决路径同精神）
  }
}

async function l4Signal(ticker, today) {
  const conf = MARKET_MAP[marketOfTicker(ticker)]
  if (!conf) return emptySignal('L4', '国家/大盘') // AX/无后缀：无注册指数故事
  const bars = await indexDailyBars(conf.indexSymbol)
  if (!bars || bars.length < 2) return emptySignal('L4', '国家/大盘')
  const last = bars[bars.length - 1]
  const base = bars[Math.max(0, bars.length - 1 - L4_LOOKBACK_BARS)]
  if (!base || base.date === last.date) return emptySignal('L4', '国家/大盘')
  const pct = last.close / base.close - 1
  let direction = 'unknown'
  if (pct >= L4_PCT_BANDS.weak) direction = 'positive'
  else if (pct <= -L4_PCT_BANDS.weak) direction = 'negative'
  const abs = Math.abs(pct)
  let strength = 'none'
  if (abs >= L4_PCT_BANDS.strong) strength = 'strong'
  else if (abs >= L4_PCT_BANDS.moderate) strength = 'moderate'
  else if (abs >= L4_PCT_BANDS.weak) strength = 'weak'
  if (strength === 'none') return { ...emptySignal('L4', '国家/大盘'), channel: `${conf.indexName}近 ${L4_LOOKBACK_BARS} 个交易日横盘（${(pct * 100).toFixed(1)}%）` }
  const span = bars.length - 1 - Math.max(0, bars.length - 1 - L4_LOOKBACK_BARS)
  const sign = pct >= 0 ? '+' : ''
  return {
    layer: 'L4', label: '国家/大盘',
    direction, strength,
    freshness: freshnessOf(last.date, today), // 交易日新鲜 → 自然 ≤7d
    confidence: 'high', // 价格硬事实（与裁决同源）
    channel: `${conf.indexName}近 ${span} 个交易日累计 ${sign}${(pct * 100).toFixed(1)}%，${direction === 'positive' ? '对所属市场构成支撑' : '对所属市场构成压制'}`,
    evidence: [{
      ref: `quote-${conf.indexSymbol}`,
      title: `${conf.indexName}近 ${span} 个交易日累计 ${sign}${(pct * 100).toFixed(1)}%（${base.date} → ${last.date}）`,
      date: last.date,
      url: null, // quote 引用暂 null
    }],
  }
}

// ── L5 全球宏观 ──────────────────────────────────────────────────────────
function l5Signal(db, ticker, today) {
  // 故事集 = 注册表全部宏观故事 − 本公司所属市场的本地盘面指数故事（判定边界见头注释 L5 段）
  const storyIds = l5StoryIdsFor(marketOfTicker(ticker))
  if (!storyIds.length) return emptySignal('L5', '全球宏观')
  const cutoff = isoDaysAgo(today, L5_EVENT_WINDOW_DAYS)
  const ph = storyIds.map(() => '?').join(',')
  const rows = db.prepare(`
    SELECT e.id, e.date, e.title FROM story_events se
    JOIN events e ON e.id = se.event_id
    WHERE se.story_id IN (${ph}) AND e.enriched = 1 AND e.date >= ? AND e.date <= ?
    ORDER BY e.date DESC LIMIT 5`).all(...storyIds, cutoff, today)
  if (!rows.length) return emptySignal('L5', '全球宏观') // 近期无宏观事件 → 诚实空态
  const evs = rows.map((r) => ({ id: r.id, date: isoOf(r.date), title: String(r.title ?? '') })).filter((r) => r.date)
  return {
    layer: 'L5', label: '全球宏观',
    direction: 'unknown', // 宏观 → 个股传导方向代码不可判（诚实原则）
    strength: 'weak',
    freshness: maxFreshness(evs.map((e) => e.date), today),
    confidence: 'low',
    channel: '本层为全局宏观变量（汇率/利率/政策），不含市场盘面故事；宏观事件对个股的传导方向需结合公司自身业务判断，代码不越权判定',
    evidence: evs.slice(0, 2).map((e) => ({ ref: `event-${e.id}`, title: e.title, date: e.date, url: null })),
  }
}

// ── mainTension 拼装 ─────────────────────────────────────────────────────
// 「首要驱动」选择（盲测修订）：eligible 口径不变（strength≠none 且
// direction∈{positive,negative,mixed}），排序改为 **|score| 最高者**，并列按 L1→L5
// 层序归义（取代原 strengthRank/freshnessRank/confidenceRank 三键）。
// score = 档位分（strong 3 / moderate 2 / weak 1 / none 0）——跨层原始量纲不可通约
// （L4 是涨跌百分比、L1 是要素权重分），档位分是唯一可通约的层间刻度；signals 未附
// score 时（外部构造）回退按 strength 折算，行为一致。
// 确定性不足：最高档仍为 weak（层间信源均弱）→ 返回 null（前端渲染诚实空态），
// 不硬挑弱层充「首要驱动」——修正盲测两处矛盾（「标 L1 弱却 L3 强」「主要矛盾=L4 弱」）。
const STRENGTH_RANK = { strong: 3, moderate: 2, weak: 1 }
// C2 低信息量过滤谓词（纯函数）：治理/例行/小额类标题不作
// 主矛盾徽标依据——董事会任免/股东大会/年报季报/小额派息等是例行事实，不是
// 「当前主要矛盾」（C2：主矛盾徽标挂低信息量事件是噪声源）。只作 evidence 选择。
const LOW_INFO_TITLE_RE = /任命|任免|聘任|辞任|辞职|换届|董事|监事|高管|股权激励|回购注销|章程|审计报告|内部控制|股东大会|董事会|监事会|年报|半年报|季报|年度报告|业绩说明会|投资者互动|投资者关系|答记者问|澄清公告|更正公告|更正|派息|分红|股息|派现|除权|除息|分派/
export function isLowInfoAttributionTitle(title) {
  const t = String(title ?? '')
  return !t.trim() || LOW_INFO_TITLE_RE.test(t)
}
const scoreOfSignal = (s) => {
  const v = Number(s?.score)
  return Number.isFinite(v) && v > 0 ? v : (STRENGTH_RANK[s?.strength] ?? 0)
}
export function buildMainTension(signals) {
  const eligible = (signals ?? []).filter(
    (s) => s.strength !== 'none' && ['positive', 'negative', 'mixed'].includes(s.direction),
  )
  if (!eligible.length) return null // 方向可算层为空 → 前端渲染「暂无足够依据」
  const idx = (s) => LAYER_DEFS.findIndex((d) => d.layer === s.layer)
  // C2：低信息量过滤用于 eligible 池排序前的 evidence 选择；
  // 过滤后无任何证据 → 诚实空态（「暂无足够依据」，不给低信息量徽标）
  const withEv = eligible
    .map((s) => ({ ...s, evidence: (s.evidence ?? []).filter((e) => !isLowInfoAttributionTitle(e?.title)) }))
    .filter((s) => s.evidence.length)
  if (!withEv.length) return null
  const top = [...withEv].sort((a, b) => (scoreOfSignal(b) - scoreOfSignal(a)) || (idx(a) - idx(b)))[0]
  if (top.strength === 'weak') return null // 层间信源均弱 → 诚实空态，不硬挑
  const title = top.evidence[0]?.title ?? ''
  return `当前主要矛盾在${top.label}层：${truncate(title, 42) || '暂无细节'}`
}

// ── 层信号 prompt 注入格式化─────────────
// 直接读 LayerSignal 对象字段（layer/label/direction/strength/confidence/channel/
// evidence），不发明第二套 schema——显示（/api/stock/layer-signals）与注入同一
// computeLayerSignals 源，唯一差异只存在于格式化本身。
// - L2 只滤商品边：er-<from_ref>-<kind> 尾段 kind ∈ COMMODITY_RELATION_KINDS 的边不注入
// （upstreamBlock已事件级覆盖，双块重复鼓噪+token膨胀）；L2 其余证据全量允许
// （公司边 er-* + 空间邻据 adj-*，同链邻距分层新增——邻据进预测依据，
//   由本层信道与依据段承载，不与上游块重复）。
// - 空层 = 省略该行（不写「暂无依据」——克制优先）。
// - 依据属 L2 行（格式）；L4/L5 行 = channel（格式原文）。单行截断 ≤maxChars。
// - limits 读 layerInjectLayers（空=关）/layerInjectMaxChars/layerInjectEvidenceMax。
function isCommodityEdgeEvidence(ev) {
  const ref = String(ev?.ref ?? '')
  if (!ref.startsWith('er-')) return false
  return !COMPANY_RELATION_KINDS.includes(ref.slice(ref.lastIndexOf('-') + 1))
}

// L2 依据段：${label}·${kindZh}·${note}（从 evidence.title 解析：evidence 行格式
// 「label·kindZh：note（动作/方向语）」；note 截断 ≤60 字）
function evidenceNoteOf(title) {
  let t = String(title ?? '').trim()
  let label = '', kindZh = ''
  const pm = t.match(/^([^：]*?)·([^：]*?)：([\s\S]*)$/)
  if (pm) { label = pm[1]; kindZh = pm[2]; t = pm[3] }
  t = t.replace(/\s*（[^（）]*）\s*$/g, '').trim()
  const full = (label || kindZh) ? `${label}·${kindZh}·${t}` : t
  return truncate(full, 60)
}

export function buildLayerInjectPrompt(signals, limits = {}) {
  if (limits?.layerInjectEnabled === false) return ''
  const layers = String(limits?.layerInjectLayers ?? 'L2,L4,L5').split(',').map((s) => s.trim()).filter(Boolean)
  if (!layers.length) return '' // 空 = 关（整体回退纯上游信号时代）
  const maxChars = Math.max(40, Number(limits?.layerInjectMaxChars) || 90)
  const evMax = Math.max(1, Number(limits?.layerInjectEvidenceMax) || 1)
  const lines = []
  for (const s of (signals ?? [])) {
    if (!layers.includes(s.layer)) continue
    let evs = s.evidence ?? []
    if (s.layer === 'L2') evs = evs.filter((ev) => !isCommodityEdgeEvidence(ev)) // 只滤商品边；公司边/邻据全留
    if (!evs.length) continue
    const conf = s.layer === 'L2' && s.confidence ? `/${s.confidence}` : '' // 格式：L2 带 confidence
    const head = `- ${s.layer}${s.label}[${s.direction}/${s.strength}${conf}]`
    const channel = s.channel ? ` ${truncate(s.channel, maxChars)}` : ''
    // 格式：依据段（label·kindZh·note）仅 L2 行；L4/L5 行 = channel 单行（依据会与
    // channel 内容重复、浪费 token——L4 依据即 channel 复读，L5 引宏观标题信息量有限）。
    const notes = s.layer === 'L2'
      ? evs.slice(0, evMax).map((e) => `（依据：${evidenceNoteOf(e.title)}）`).join('')
      : ''
    lines.push(`${head}${channel}${notes}`)
  }
  if (!lines.length) return ''
  return (
    `\n【旁路层信号（代码计算，非本股自身动态）】\n${lines.join('\n')}\n` +
    `说明：以上为代码从指数/宏观/关联方数据推导的参考信号，仅作背景判断；严禁据此虚构本股动态，预测落点必须回到本股可观察量。\n`
  )
}

// ── 汇总（端点入口）──────────────────────────────────────────────────────
/**
 * 计算单只个股五层信号。返回 { signals:[L1..L5], mainTension, actionContext }。
 * L4 含网络拉取（缓存 6h）；actionContext 纯只读（零网络零 LLM，见
 * company-action-context.mjs—— 公司行动定价语境，与预测注入同函数同源）。
 */
export async function computeLayerSignals(db, ticker, opts = {}) {
  const today = isoOf(opts?.today ?? new Date().toISOString()) ?? new Date().toISOString().slice(0, 10)
  if (!db) return { signals: emptyLayerSignals(), mainTension: null, actionContext: null }
  const l1 = l1Signal(db, ticker, today)
  const signals = [
    l1,
    l2Signal(db, ticker, today),
    // L1 evidence 传入 L3 做层间去重（同一event id不得双现L1/L3）
    l3Signal(db, ticker, today, l1.evidence),
    await l4Signal(ticker, today),
    l5Signal(db, ticker, today),
  ]
  // score = 档位分：层间可通约刻度，「首要驱动」按 |score| 选层（buildMainTension）。
  for (const s of signals) s.score = STRENGTH_RANK[s.strength] ?? 0
  // 公司行动语境：只读数据字段，供预测注入（pipeline.mjs）与后续前端 badge
  // 消费。检测失败 → null（诚实空态，绝不影响五层信号主链）。
  let actionContext = null
  try {
    actionContext = detectCompanyActionContext(db, ticker, { today, days: Math.max(1, Number(opts?.actionContextDays) || 90) })
  } catch { actionContext = null }
  return { signals, mainTension: buildMainTension(signals), actionContext }
}

// ── /api/health 打桩：各层「有信号/无信号」计数 ──────────────
// 只读计数、无新数据落库；批量 SQL 近似（与端点同阈值同评分函数），10 分钟进程缓存。
// L4 按「市场是否有注册指数」计结构可算性（指数数据可用性由端点运行时验证）。
let statsCache = { at: 0, data: null }
export function layerSignalStats(db, opts = {}) {
  if (!db) return null
  if (statsCache.data && Date.now() - statsCache.at < STATS_TTL_MS) return statsCache.data
  try {
    const today = isoOf(opts?.today ?? new Date().toISOString()) ?? new Date().toISOString().slice(0, 10)
    const cutoff90 = isoDaysAgo(today, L1_EVENT_WINDOW_DAYS)
    const cutoff30 = isoDaysAgo(today, L5_EVENT_WINDOW_DAYS)
    const tracked = db.prepare(`
      SELECT ticker FROM entities WHERE type = 'company' AND tracked = 1 AND ticker IS NOT NULL`).all()
    const total = tracked.length
    const empty = () => ({ with: 0, without: 0 })
    const res = { L1: empty(), L2: empty(), L3: empty(), L4: empty(), L5: empty() }
    // L2：entity_relations 有**外部关联方边**的 tracked 公司（端点「有边即 strength≠none」
    // 同口径；裁决后产出品 output 边归 L1，故此处排除——否则 24 家
    // 纯产出品公司（1208.HK/PLS.AX 等）会被计成「L2 有信号」而端点实为诚实空态。
    // 空间邻距证据不计入本近似（改动前同样不计：邻距只覆盖 BHP/RIO 两家，两家均有外部边）。
    const edgeTickers = new Set(db.prepare(`SELECT DISTINCT to_ref FROM entity_relations WHERE kind <> 'output'`).all().map((r) => r.to_ref))
    // L1：与端点同评分函数逐票评估（要素 58 行 / 表态文本 5.7k 行全量拉取，10min 缓存可承受）
    const factorsByTicker = new Map(
      db.prepare(`SELECT ticker, payload FROM company_factors`).all().map((r) => [r.ticker, safeParse(r.payload, null)]),
    )
    const mgmtByTicker = new Map()
    for (const r of db.prepare(`SELECT ticker, date, quote, summary FROM management_statements`).all()) {
      if (!mgmtByTicker.has(r.ticker)) mgmtByTicker.set(r.ticker, [])
      mgmtByTicker.get(r.ticker).push(r)
    }
    const ev90 = new Map(
      db.prepare(`
        SELECT ee.entity_ref AS r, COUNT(*) AS c FROM event_entities ee
        JOIN events e ON e.id = ee.event_id
        WHERE e.enriched = 1 AND e.date >= ? AND e.date <= ? GROUP BY ee.entity_ref`).all(cutoff90, today)
        .map((r) => [r.r, Number(r.c)]),
    )
    // L3：细分行业同业 90 天密度（与端点 l3Signal 同口径：细分解析 + 同业剔除本公司/同名
    // 双上市 + srv-cal 排除）。批量近似：按公司聚合后按同业求和（跨同业共享事件的重复计数
    // 只影响数值不影响「≥1 有信号」判定）。
    const indIdx = industryIndex(db)
    const evByCompany = new Map(
      db.prepare(`
        SELECT ee.entity_ref AS r, COUNT(DISTINCT ee.event_id) AS c FROM event_entities ee
        JOIN events e ON e.id = ee.event_id
        WHERE e.enriched = 1 AND e.date >= ? AND e.date <= ? AND e.id NOT LIKE 'srv-cal%'
        GROUP BY ee.entity_ref`).all(cutoff90, today).map((r) => [r.r, Number(r.c)]),
    )
    // 与端点 l3Signal 同口径：子行业切分后的同业池求和（用 l3PeersIn 同一
    // 函数，避免「健康统计说 L3 有信号、端点实为空态」的口径分叉）。
    const anchorOf = makeAnchorReader(db)
    const l3DensityOf = (ticker) => {
      let n = 0
      for (const p of l3PeersIn(indIdx, ticker, anchorOf)) n += evByCompany.get(p.ticker) ?? 0
      return n
    }
    // L5：各市场 L5 宏观故事（注册表 − 本地盘面）近 30 天事件（有 ≥1 条即「有信号」，与端点同口径）
    const macroStoryIds = ALL_MACRO_STORY_IDS
    const macroEvt = new Map(
      db.prepare(`
        SELECT se.story_id AS sid, COUNT(*) AS c FROM story_events se
        JOIN events e ON e.id = se.event_id
        WHERE e.enriched = 1 AND e.date >= ? AND e.date <= ? AND se.story_id IN (${macroStoryIds.map(() => '?').join(',')})
        GROUP BY se.story_id`).all(cutoff30, today, ...macroStoryIds)
        .map((r) => [r.sid, Number(r.c)]),
    )
    for (const t of tracked) {
      const mkt = marketOfTicker(t.ticker)
      if (edgeTickers.has(t.ticker)) res.L2.with++

      const mgmtRows = (mgmtByTicker.get(t.ticker) ?? [])
        .filter((r) => (!r.date || String(r.date).slice(0, 10) <= today) && !MGMT_NOISE_RE.test(`${r.quote ?? ''} ${r.summary ?? ''}`))
        .slice(0, 3)
      const s1 = scoreL1({ factors: factorsByTicker.get(t.ticker), events90Count: ev90.get(t.ticker) ?? 0, mgmtRows, ownSym: t.ticker, ownTerms: companyOwnTerms(db, t.ticker) })
      if (s1.strength !== 'none') res.L1.with++

      if (l3DensityOf(t.ticker) >= L3_DENSITY_BANDS.weak) res.L3.with++

      if (mkt === 'HK' || mkt === 'CN' || mkt === 'US') res.L4.with++

      if (l5StoryIdsFor(mkt).some((sid) => (macroEvt.get(sid) ?? 0) > 0)) res.L5.with++
    }
    for (const k of ['L1', 'L2', 'L3', 'L4', 'L5']) res[k].without = total - res[k].with
    res.totalTracked = total
    statsCache = { at: Date.now(), data: res }
    return res
  } catch {
    return null
  }
}
