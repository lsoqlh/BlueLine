// BlueLine — server-side source scoring, ticker normalization/rules, and LLM
// proposal materialization. One-directional imports; does not import index.

import { evidenceTickers } from "./ticker-entities.mjs";
// ticker 归一化单一真源（结构审计 -A-1收敛）：本文件口径 = 兼容 {symbol} 对象入参。
import { normalizeTickerInput } from "./ticker-core.mjs";
import { isAcceptedEventTag } from "./taxonomy.mjs";
import { isDupEvent, normalizeKeywords, normalizeQuantities, TIER_DEFAULT_SCORE_SERVER } from "./util.mjs";

// 单一来源在 util.mjs（去重保留最高tier与信源评分同口径共用）。
export { TIER_DEFAULT_SCORE_SERVER }

export const SOURCE_SCORE_RULES_SERVER = [
  {
    score: 94,
    note: 'Regulator or official primary source',
    patterns: [
      /\bfda\b|fda\.gov|openfda|clinicaltrials\.gov|nmpa|国家药监局|药监局/i,
      /\bwho\b|who\.int|un\.org|sec\.gov|asx\.com\.au|gov\.uk|europa\.eu/i,
    ],
  },
  { score: 89, note: 'Global wire service', patterns: [/\breuters\b|apnews|associated press|afp|法新社|美联社|路透/i] },
  { score: 84, note: 'High-trust business or policy outlet', patterns: [/\bbloomberg\b|financial times|\bft\b|wall street journal|wsj|财新|nikkei|economist/i] },
  { score: 82, note: 'Established national outlet', patterns: [/\bbbc\b|abc\.net\.au|afr|new york times|washington post|guardian|pbs|france 24|nhk/i] },
  { score: 80, note: 'Specialist industry outlet', patterns: [/stat news|massdevice|medical device network|medtech|endpoints|fierce|medical xpress|clinical leader|mining\.com|mining weekly/i] },
  { score: 72, note: 'Specialist data or trade source', patterns: [/kpler|tankertrackers|bellingcat|citeline|lexology|globenewswire|pr newswire/i] },
  { score: 58, note: 'State-backed or official-background media', patterns: [/xinhua|新华|cctv|央视|人民网|people's daily|chinadaily|中国日报|中新网|环球时报|global times|观察者/i] },
  { score: 45, note: 'Aggregator or thinly attributed repost', patterns: [/news\.google\.com|google news|yahoo news|msn\.com|新浪军事|手机新浪网/i] },
  { score: 22, note: 'Social or unverified channel', patterns: [/telegram|reddit|x posts|twitter|weibo|微博|rumor|爆料/i] },
]

export function sourceFingerprintServer(name, url) {
  let host = ''
  let urlText = url ?? ''
  try {
    host = url ? new URL(url).hostname.replace(/^www\./, '') : ''
    if (host === 'news.google.com') urlText = ''
  } catch {
    host = ''
  }
  return `${name ?? ''} ${host === 'news.google.com' ? '' : host} ${urlText}`.toLowerCase()
}

export function scoreSourceServer(name, tier, url) {
  const base = TIER_DEFAULT_SCORE_SERVER[tier] ?? 50
  const text = sourceFingerprintServer(name, url)
  const matched = SOURCE_SCORE_RULES_SERVER.find((rule) => rule.patterns.some((pattern) => pattern.test(text)))
  if (!matched) return { score: base }
  if (tier === 'rumor') return { score: Math.min(base, matched.score), note: matched.note }
  if (tier === 'official' && matched.score < 80) return { score: base, note: matched.note }
  return { score: matched.score, note: matched.note }
}
export const TICKER_RULES = [
  {
    id: 'australia-resources',
    tags: ['markets.resources', 'energy', 'fuels'],
    terms: [
      'asx', 'australia mining', 'australian mining', 'critical minerals', 'iron ore', 'lithium', 'copper',
      'uranium', 'gold', 'coal', 'rare earth', 'pilbara', 'bhp', 'rio tinto', 'fortescue', 'mineral resources',
      'whitehaven', 'yancoal', 'new hope', 'northern star', 'evolution mining', 'paladin', 'boss energy', 'deep yellow',
      '澳洲矿', '澳洲 矿业', '铁矿石', '锂矿', '铜矿', '铀矿', '稀土', '煤矿', '金矿', '必和必拓', '力拓',
    ],
    symbols: [
      // 40 只澳矿/资源股：大盘股 + 各子板块代表（锂/稀土/铀/金/煤/铁/铜/镍/矿砂/银）
      'BHP.AX', 'RIO.AX', 'FMG.AX', 'PLS.AX', 'MIN.AX', 'LYC.AX', 'LTR.AX', 'IGO.AX', 'WHC.AX', 'YAL.AX', 'NHC.AX', 'NST.AX', 'EVN.AX', 'PDN.AX', 'BOE.AX',
      'NEM.AX', 'S32.AX', 'ILU.AX', 'SFR.AX', 'DYL.AX', 'LOT.AX', 'BMN.AX', 'CXO.AX', 'ELV.AX', 'ARU.AX', 'NTU.AX', 'NIC.AX', 'CIA.AX', 'GRR.AX', 'FEX.AX', 'SMR.AX', 'CRN.AX', 'PRU.AX', 'RRL.AX', 'WGX.AX', 'RSG.AX', 'BGL.AX', 'WAF.AX', 'SVL.AX', 'AGE.AX',
    ],
  },
  {
    id: 'us-hot-stocks',
    tags: ['markets', 'tech', 'tech.ai'],
    terms: [
      'spacex', 'starlink', 'starship', 'tesla', 'nvidia', 'nasdaq', 'wall street', 'tech earnings',
      'magnificent seven', 'ai rally', '特斯拉', '英伟达', '纳斯达克', '美股', '科技七巨头',
    ],
    symbols: ['TSLA', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL', 'AMD', 'PLTR', 'AVGO'],
  },
  {
    id: 'diabetes-devices',
    tags: ['medical.device.diabetes', 'medical.device.cgm', 'medical.device.insulin-pump', 'medical.device'],
    terms: [
      'omnipod', 'insulet', 'dexcom', 'cgm', 'continuous glucose', 'glucose monitor', 'abbott freestyle',
      'medtronic diabetes', 'tandem diabetes', 'insulin pump', 'patch pump', 'automated insulin',
      '和淳', '胰岛素泵', '贴敷式', '连续血糖', '雅培', '美敦力',
    ],
    symbols: ['PODD', 'DXCM', 'ABT', 'MDT', 'TNDM', 'SYK', 'EW'],
  },
  {
    id: 'pharma-biotech',
    tags: ['medical.pharma', 'science.bio'],
    terms: ['fda approval', 'clinical trial', 'phase 3', 'drug approval', 'oncology', 'glp-1', 'vaccine', '药品', '临床试验', '获批', '肿瘤', '疫苗'],
    symbols: ['LLY', 'NVO', 'MRK', 'PFE', 'JNJ', 'AZN', 'REGN', 'VRTX', 'GILD', 'BMY'],
  },
  {
    id: 'ai-platforms',
    tags: ['tech.ai', 'science.ai', 'tech'],
    terms: ['ai', 'artificial intelligence', 'llm', 'gpu', 'data center', 'openai', 'anthropic', '生成式 ai', '人工智能', '大模型', '算力', '数据中心'],
    symbols: ['NVDA', 'MSFT', 'GOOGL', 'META', 'AMZN', 'AMD', 'TSM', 'AVGO', 'ORCL', 'ARM'],
  },
  {
    id: 'semiconductors',
    tags: ['tech.chips', 'manufacturing.supply-chain'],
    terms: ['semiconductor', 'chip', 'wafer', 'foundry', 'lithography', 'export control', 'hbm', '芯片', '半导体', '晶圆', '光刻', '先进封装'],
    symbols: ['NVDA', 'TSM', 'ASML', 'AMD', 'AVGO', 'INTC', 'QCOM', 'MU', 'AMAT', 'LRCX'],
  },
  {
    id: 'autos-ev',
    tags: ['manufacturing.autos', 'manufacturing'],
    terms: ['ev', 'electric vehicle', 'battery', 'autonomous driving', 'tesla', 'byd', 'toyota', '汽车', '新能源车', '电动车', '电池', '自动驾驶', '比亚迪'],
    symbols: ['TSLA', 'BYDDF', '1211.HK', 'TM', 'GM', 'F', 'RIVN', 'LI', 'NIO', 'XPEV'],
  },
  {
    id: 'shipping-logistics',
    tags: ['shipping', 'trade', 'aviation'],
    terms: ['shipping', 'freight', 'container', 'port', 'airline', 'supply chain', '航运', '港口', '集装箱', '运价', '航空'],
    symbols: ['MAERSK-B.CO', 'HLAG.DE', '001872.SZ', '600026.SS', 'DAL', 'UAL', 'AAL', 'UPS', 'FDX'],
  },
  {
    id: 'banks-finance',
    tags: ['finance.banking', 'finance'],
    terms: ['bank', 'central bank', 'fdic', 'capital ratio', 'liquidity', '银行', '央行', '资本充足', '流动性'],
    symbols: ['JPM', 'BAC', 'C', 'WFC', 'GS', 'MS', 'HSBC', '939.HK', '1398.HK'],
  },
  {
    id: 'consumer-retail',
    tags: ['consumer.retail', 'consumer.food', 'consumer.luxury', 'consumer'],
    terms: ['retail', 'consumer spending', 'e-commerce', 'luxury', 'food safety', '零售', '消费', '电商', '奢侈品', '食品安全'],
    symbols: ['WMT', 'COST', 'AMZN', 'BABA', 'JD', 'MCD', 'SBUX', 'LVMUY', 'NKE'],
  },
  {
    id: 'sports-media',
    tags: ['sports', 'sports.esports', 'culture.games.live', 'culture.games'],
    terms: ['media rights', 'streaming', 'esports', 'league', 'nba', 'fifa', 'twitch', 'youtube gaming', '体育版权', '直播', '电竞', '联赛'],
    symbols: ['DIS', 'WBD', 'CMCSA', 'NFLX', 'GOOGL', 'AMZN', 'TTWO', 'EA', 'NTES', 'BILI'],
  },
]

// Entity-evidence ticker attachment lives in server/ticker-entities.mjs
// (TICKER_ENTITY_TERMS + evidenceTickers), shared with the cleanup script.

// 个股固定 24h 刷新（与专题紧急性解耦；复订按量计费均衡档
// 个股 24h 一轮；此前 4h 为退订期免费链口径）；专题按紧急度映射（单位秒）：
// u1=24h · u2=12h · u3=6h · u4=2h · u5=30min。
export const STOCK_REFRESH_SECONDS = 24 * 3600
// 商品专题（commodity-SPOT-*）固定 4h 刷新（复订均衡档
// 原 12h：与个股同款脱离紧迫度，商品现货日频更新）
// 默认值登记在 limits.mjs cron.commoditySweepSeconds，此处由调用方传入。
export const DEFAULT_COMMODITY_SWEEP_SECONDS = 4 * 3600
// 宏观指数故事（IDX-*/MACRO-*）固定 12h 刷新：
// 与商品同款脱离紧迫度；默认值登记在 limits.mjs cron.macroSweepSeconds，
// 此处由调用方传入。
export const DEFAULT_MACRO_SWEEP_SECONDS = 12 * 3600

export function refreshSecondsForServer(urgency, kind, commoditySweepSeconds = DEFAULT_COMMODITY_SWEEP_SECONDS, macroSweepSeconds = DEFAULT_MACRO_SWEEP_SECONDS) {
  if (kind === 'stock') return STOCK_REFRESH_SECONDS
  if (kind === 'commodity') return commoditySweepSeconds
  if (kind === 'macro') return macroSweepSeconds
  return [0, 86400, 43200, 21600, 7200, 1800][urgency] ?? 21600
}

// ── 专题生命周期：热度阶梯降频 + 保守自动完结/重开（T1）──
// 设计纪律：
//   · 全部是**纯函数**：不读 env / DB / 时钟（now、staleDays、常青前缀都由调用方传入），
//     供 cron 维护区与机检 dry-run **直调同一函数**——判定口径结构上不可能两边漂移。
//   · 降频与完结**解耦**：降频只按「距最新事件天数」把 urgency 向下钳到阶梯上限，绝不抬高
//     （每次 sweep 由 LLM 重评 urgency 的既有路径零改动，LLM 仍可把热度升回去）；完结是
//     另一条独立判据（连续 N 天无新事件 + 账本无待裁决），**完全不看活跃数上限**。
//   · 完结 = B 保守自动完结：`kind==='topic'` 且非常青专题且连续 30 天无新事件（该 story
//     关联事件 date 最大值）且预测账本 event/price 两侧 pending 均为 0（record/ledger 既有
//     口径，见 db/access.mjs forecastRecordsByStory / LEDGER_POPULATION_WHERE）。
//   · 重开：closed 且带 closedAt，且归档后出现新事件（关联事件 created_at > closedAt）→
//     改回 active 并删除归档记录。
export const EVERGREEN_STORY_ID_PREFIXES = Object.freeze(['commodity-', 'IDX-', 'MACRO-'])

// 热度降频阶梯（距最新事件天数 → urgency 上限；floor 1）。配合 refreshSecondsForServer：
// u5=30min · u4=2h · u3=6h · u2=12h · u1=24h ⇒ 阶梯下调 = 刷新间隔单调变长。
export const URGENCY_DECAY_LADDER = Object.freeze([
  Object.freeze({ minDays: 30, urgencyCap: 1 }),
  Object.freeze({ minDays: 14, urgencyCap: 2 }),
  Object.freeze({ minDays: 7, urgencyCap: 3 }),
  Object.freeze({ minDays: 3, urgencyCap: 4 }),
])

/** 常青专题（商品/宏观指数）：只降频、不自动完结。 */
export function isEvergreenStoryId(id, prefixes = EVERGREEN_STORY_ID_PREFIXES) {
  return typeof id === 'string'
    && (Array.isArray(prefixes) ? prefixes : EVERGREEN_STORY_ID_PREFIXES)
      .some((p) => typeof p === 'string' && p && id.startsWith(p))
}

/** 距最新事件的天数（整数，向下取整）；无日期/非法日期 → null（不可判定：不降频/不完结）。 */
export function daysSinceStoryEvent(lastEventDate, now = Date.now()) {
  if (!lastEventDate) return null
  const ms = Date.parse(lastEventDate)
  if (!Number.isFinite(ms) || !Number.isFinite(Number(now))) return null
  return Math.floor((Number(now) - ms) / 86_400_000)
}

/** 阶梯 urgency 上限；未达最低档（<3 天）/ 非法天数 → null（不设上限）。 */
export function urgencyCapForDays(days, ladder = URGENCY_DECAY_LADDER) {
  if (days == null || !Number.isFinite(days) || days < 0) return null
  const steps = Array.isArray(ladder) ? ladder : URGENCY_DECAY_LADDER
  for (const step of steps) if (days >= step.minDays) return step.urgencyCap
  return null
}

/**
 * 单个专题的生命周期判定（纯函数，无 IO）。
 * 入参 record（事实由调用方取好）：
 *   id / kind('topic'|'stock') / status / urgency / sweepKind('topic'|'stock'|'commodity'|'macro')
 *   latestEventDate（该 story 关联事件 date 最大值）/ latestEventCreatedAt（关联事件 created_at 最大值）
 *   pendingEvent / pendingPrice（record/ledger 口径待裁决数）/ closedAt（来自 state.meta.topicArchive）
 * 出参：
 *   { id, daysSinceLastEvent, evergreen, pending:{event,price},
 *     decay:{apply,before,after,cap,nextRefreshIn}, close:{close,reason}, reopen:{reopen,reason} }
 * close.reason: 'eligible'|'not_topic'|'already_closed'|'evergreen'|'no_dated_event'|'too_fresh'|'ledger_pending'
 * reopen.reason: 'new_event'|'not_closed'|'no_closed_at'|'no_new_event'
 */
export function storyLifecycleVerdict(record, {
  now = Date.now(),
  staleDays = 30,
  evergreenPrefixes = EVERGREEN_STORY_ID_PREFIXES,
  commoditySweepSeconds,
  macroSweepSeconds,
} = {}) {
  const id = record?.id ?? null
  const kind = record?.kind ?? 'topic'
  const status = record?.status ?? 'active'
  const days = daysSinceStoryEvent(record?.latestEventDate, now)
  const evergreen = isEvergreenStoryId(id, evergreenPrefixes)
  const pendingEvent = Math.max(0, Number(record?.pendingEvent ?? 0) || 0)
  const pendingPrice = Math.max(0, Number(record?.pendingPrice ?? 0) || 0)
  // ── 热度降频（只向下钳；closed 不参与，归档态无需刷新节奏）──
  const cap = urgencyCapForDays(days)
  const before = Number.isFinite(Number(record?.urgency)) ? Number(record.urgency) : null
  const after = cap == null || before == null ? before : Math.min(before, cap)
  const apply = status !== 'closed' && after != null && before != null && after !== before
  const decay = {
    apply,
    before,
    after,
    cap,
    nextRefreshIn: after == null ? null : refreshSecondsForServer(after, record?.sweepKind ?? 'topic', commoditySweepSeconds, macroSweepSeconds),
  }
  // ── 完结判定（B 保守自动完结；达标也绝不因「活跃数达上限」而提前——本函数不读上限）──
  let closeReason
  if (kind !== 'topic') closeReason = 'not_topic'
  else if (status === 'closed') closeReason = 'already_closed'
  else if (evergreen) closeReason = 'evergreen'
  else if (days == null) closeReason = 'no_dated_event'
  else if (days < Math.max(1, Number(staleDays) || 30)) closeReason = 'too_fresh'
  else if (pendingEvent > 0 || pendingPrice > 0) closeReason = 'ledger_pending'
  else closeReason = 'eligible'
  // ── 重开判定（归档后出现新事件 → active；created_at 为事件行入库时刻，UTC ISO 可字典序比较）──
  const closedAtMs = Date.parse(record?.closedAt ?? '')
  const latestCreatedMs = Date.parse(record?.latestEventCreatedAt ?? '')
  let reopenReason
  if (status !== 'closed') reopenReason = 'not_closed'
  else if (!Number.isFinite(closedAtMs)) reopenReason = 'no_closed_at'
  else if (Number.isFinite(latestCreatedMs) && latestCreatedMs > closedAtMs) reopenReason = 'new_event'
  else reopenReason = 'no_new_event'
  return {
    id,
    daysSinceLastEvent: days,
    evergreen,
    pending: { event: pendingEvent, price: pendingPrice },
    decay,
    close: { close: closeReason === 'eligible', reason: closeReason },
    reopen: { reopen: reopenReason === 'new_event', reason: reopenReason },
  }
}

/**
 * 批量生命周期规划（纯函数）：供 cron 维护区与机检 dry-run 共用。
 * 返回 { verdicts, decay, close, reopen, summary }；summary 是计数 + 排除原因直方图。
 * 注意 close.reason 是**互斥优先级**判定（evergreen → no_dated_event → too_fresh →
 * ledger_pending → eligible）：同时「未满窗口」且「有待裁决」的只计入 too_fresh。
 * summary.crossTab 另给二维交叉计数，供 dry-run 如实展示重叠。
 */
export function planStoryLifecycle(records, options = {}) {
  const verdicts = (Array.isArray(records) ? records : []).map((r) => storyLifecycleVerdict(r, options))
  const decay = verdicts.filter((v) => v.decay.apply)
  const close = verdicts.filter((v) => v.close.close)
  const reopen = verdicts.filter((v) => v.reopen.reopen)
  const notClosed = {}
  const staleWithPending = []
  const freshWithPending = []
  for (const v of verdicts) {
    if (!v.close.close) notClosed[v.close.reason] = (notClosed[v.close.reason] ?? 0) + 1
    const hasPending = v.pending.event + v.pending.price > 0
    if (!v.evergreen && v.daysSinceLastEvent != null && v.close.reason !== 'already_closed') {
      if (v.daysSinceLastEvent >= Math.max(1, Number(options.staleDays) || 30) && hasPending) staleWithPending.push(v.id)
      else if (v.daysSinceLastEvent < Math.max(1, Number(options.staleDays) || 30) && hasPending) freshWithPending.push(v.id)
    }
  }
  return {
    verdicts,
    decay,
    close,
    reopen,
    summary: {
      scanned: verdicts.length,
      decay: decay.length,
      close: close.length,
      reopen: reopen.length,
      notClosed,
      crossTab: { staleWithPending, freshWithPending },
    },
  }
}

export function slugForSource(name) {
  return String(name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40) || 'unknown'
}

export function registerStateSources(state, incoming) {
  const list = Array.isArray(state.sources) ? state.sources : (state.sources = [])
  return (incoming ?? []).map((s) => {
    const tier = ['official', 'wire', 'mainstream', 'state_media', 'osint', 'rumor'].includes(s?.tier) ? s.tier : 'mainstream'
    const id = `live:${slugForSource(s?.name)}`
    if (!list.some((x) => x.id === id)) {
      const scored = scoreSourceServer(s?.name ?? 'Unknown source', tier, s?.url)
      list.push({ id, name: s?.name ?? 'Unknown source', tier, score: scored.score, note: scored.note, url: s?.url })
    }
    return id
  })
}

export function normalizeTickerServer(t) {
  return normalizeTickerInput(t)
}

// Attach a ticker only when the company is explicitly evidenced in the story
// text — see server/ticker-entities.mjs (entity terms, or the ticker code in
// its original uppercase form). Sector tag / commodity keyword matching was
// removed: it glued entire sector baskets onto unrelated stories (e.g. Thai
// rice tagged with 10 ASX miners).
export const ALL_RULE_SYMBOLS = [...new Set(TICKER_RULES.flatMap((rule) => rule.symbols))]

export function tickerRuleCandidates(input = {}) {
  return evidenceTickers(input, ALL_RULE_SYMBOLS)
}

export function mergeTickersServer(...lists) {
  const out = []
  for (const list of lists) {
    for (const item of list ?? []) {
      const sym = normalizeTickerServer(item)
      if (sym && !out.includes(sym)) out.push(sym)
      if (out.length >= 10) return out
    }
  }
  return out
}

// major 时效窗（-trader 「突发时效」）：24h 内的
// major 才算「紧急」。LLM 的 major 是语义判定（改变走向）；落库收口补时效维度——事件
// 日期距今 >24h 的 major 降级为非 major：历史回填的「重大」不再触发紧急语义（浏览器
// 推送/时间线红点/「重大」徽标同源跟随，前端零改动）。纯日期精度（YYYY-MM-DD）按 UTC
// 当日 00:00 计——日期型事件几乎都来自历史回填，从严降级；未来日期不降级（Date.now()-t
// 恒 < 24h）。商品历史里程碑（T0-T2 回填脚本）走 persistState 直写不经本函数，语义不受影响。
function majorWithinWindow(dateStr) {
  const d = String(dateStr ?? '')
  const t = +new Date(/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00Z` : d)
  if (!Number.isFinite(t)) return false
  return Date.now() - t < 24 * 3600_000
}

export function eventFromLLM(state, e, prefix, i) {
  // 事件级 tickers = LLM 按事件标注的代码（覆盖字典外公司，如 SCCO/002992.SZ）∪
  // 本地实体证据规则（按公司名/别名精确匹配，兜住 LLM 漏标的）。两者都归一化、去重、封顶 8。
  const evTickers = mergeTickersServer(
    Array.isArray(e.tickers) ? e.tickers : [],
    tickerRuleCandidates({ title: e.title, summary: e.summary }),
  ).slice(0, 8)
  // 结构化关键词：归一化后随事件走（写库时 writeEvent 会再防御性归一）。只进匹配（去重），
  // 不进挂载——keywords.entities 是私有公司/组织/人名，绝不 ensureCompanyEntity。
  const keywords = normalizeKeywords(e.keywords)
  // sourceQuote 只用于 structuring 的锚文校验，**不再落库**
  // （版权收口，公开API也不下发）。quantities 是自算量化锚，保留落库。
  const quantities = normalizeQuantities(e.quantities)
  // 事件级信源 URL：fillSourceUrls 已把每篇源的
  // 真实文章外链填进 e.sources[].url。这里除注册进 state.sources（sourceIds）外，
  // 把 {id, url} 对齐 zip 进事件对象——writeEvent（access.mjs linkSource）据此写
  // event_sources.url，注册表 url（源头级代表 URL）不再当事件外链（信源错配治本）。
  // registerStateSources 是 map 保序，sources[i].id === sourceIds[i]。assembleState 的
  // buildEvent 不回查此字段——DB round-trip 后事件对象只有 sourceIds，url 写入只发生
  // 在 LLM-fresh 事件；linkSource 是 INSERT OR IGNORE（首写胜），存量 url 永不回退覆盖。
  const sourceObjs = Array.isArray(e.sources) ? e.sources : []
  const sourceIds = registerStateSources(state, sourceObjs)
  return {
    id: `srv-${prefix}-${Date.now()}-${i}`,
    date: e.date,
    title: e.title,
    summary: e.summary,
    major: Boolean(e.major) && majorWithinWindow(e.date),
    // 接受已知标签，或挂在已知一级根下的新子标签（discover 提示词允许 LLM 提 "parent.new-leaf"）。
    // 新叶子在 persistState 写入时自动 upsert 进 subject_tags，不再被硬过滤丢弃。
    tags: (e.tags ?? []).filter(isAcceptedEventTag),
    ...(evTickers.length ? { tickers: evTickers } : {}),
    ...(keywords ? { keywords } : {}),
    ...(quantities ? { quantities } : {}),
    // 公司名连接锚：LLM 逐字照抄的公司名，透传不丢，writeEvent 精确查表裁决。
    ...(Array.isArray(e.companies) && e.companies.length ? { companies: e.companies } : {}),
    location: e.location ?? undefined,
    imageUrl: e.image ?? undefined,
    sourceIds,
    ...(sourceObjs.length
      ? { sources: sourceObjs.map((s, i) => ({ id: sourceIds[i], ...(s?.url ? { url: s.url } : {}) })) }
      : {}),
  }
}

export function storyIdFromTitle(title, existingIds) {
  const base = String(title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || `story-${Date.now()}`
  let id = `ai-${base}`
  let n = 2
  while (existingIds.has(id)) id = `ai-${base}-${n++}`
  existingIds.add(id)
  return id
}

export function materializeServerStories(state, proposals) {
  const existingIds = new Set((state.stories ?? []).map((s) => s.id))
  const added = []
  for (const p of proposals ?? []) {
    if (!p?.title || !p?.dek) continue
    const id = storyIdFromTitle(p.title, existingIds)
    const urgency = Math.min(5, Math.max(1, Math.round(p.urgency || 3)))
    const accepted = []
    const events = (p.events ?? [])
      .filter((e) => {
        if (!e?.title || !e?.date || Number.isNaN(+new Date(e.date))) return false
        if (isDupEvent(e, accepted.map((title) => ({ title, date: e.date })))) return false
        accepted.push(e.title)
        return true
      })
      .map((e, i) => eventFromLLM(state, e, id, i))
    const tickers = mergeTickersServer(p.relatedTickers, tickerRuleCandidates(p))
    const marketPrimary = Boolean(p.marketPrimary)
    added.push({
      // 发现/聚类产出的一律是「专题（topic）」：它有自己的叙事标题与时间线。
      // 个股页是实体视图，由 buildServerStockTopics 看到 ticker 时另行创建（id=stock-*、kind:'stock'）。
      // 历史上把单 ticker marketPrimary 专题直接当个股页，导致它从专题列表/搜索消失，
      // 且 persistStoryEvents 会把整专题事件强链到该 ticker（LLM 误判时污染个股页，如野火→QCOM）。
      id,
      kind: 'topic',
      title: p.title,
      dek: p.dek,
      status: urgency >= 4 ? 'breaking' : 'active',
      urgency,
      tags: p.tags ?? [],
      query: p.query,
      queryEn: p.queryEn,
      tickers,
      marketPrimary,
      imageUrl: events.find((e) => e.imageUrl)?.imageUrl,
      startedAt: p.startDate,
      location: p.location ?? null,
      events: events.sort((a, b) => +new Date(a.date) - +new Date(b.date)),
      relatedStoryIds: [],
      lastRefreshed: Date.now(),
      nextRefreshIn: refreshSecondsForServer(urgency),
      updatedByAgent: '服务器自动任务',
    })
  }
  return added
}
