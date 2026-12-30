// 个股专题白名单（单一事实来源）：前端 newsStore（ensureStockTopic 自动建个股页）
// 与 scripts/build_stock_topics_from_events.mjs（从存量动态批量建个股专题）共用。
// 未列出的中小票仍只以 ticker 形式挂在板块专题上，避免板块新闻被复制进一堆小票专题。
// ipo = 上市日期（个股专题的起始锚点，实际封顶 10 年；回填由服务端收敛到近期，侧重近期）
//
// ⚠ 共享模块规则：本文件被前端 src/ 直接 import（newsStore/Home/StoryPage/MarketsPage/
// MapPage/WatchlistPanel/NarrativeTable/follows/CollectionTab 共 10 处），禁止 import 任何
// node 模块（node:fs/node:url/node:path 等）。limits.mjs 顶部有 node 依赖（.env 加载），
// import 它会把 node 依赖拖进前端构建图——实测 npm run build 报
// '"dirname" is not exported by "__vite-browser-external"'、npm run dev 报
// 'Module "node:fs" has been externalized' 整页不 hydrate。需要旋钮值时直接读环境变量，
// 与 limits.mjs 保持默认值同源（见下方 CORE_MARKET_SUFFIXES 处注释）。
export const STOCK_REFRESH_SECONDS = 24 * 3600

export const STOCK_TOPICS = {
  'BHP.AX': { name: '必和必拓', nameEn: 'BHP Group', place: '墨尔本', lat: -37.81, lon: 144.96, tags: ['markets.resources', 'markets'], ipo: '1885-08-13' },
  'RIO.AX': { name: '力拓', nameEn: 'Rio Tinto', place: '伦敦', lat: 51.51, lon: -0.13, tags: ['markets.resources', 'markets'], ipo: '1962-01-01' },
  'FMG.AX': { name: 'Fortescue', nameEn: 'Fortescue Ltd', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2003-07-01' },
  'NST.AX': { name: 'Northern Star', nameEn: 'Northern Star Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2003-12-01' },
  'PLS.AX': { name: 'Pilbara Minerals', nameEn: 'Pilbara Minerals', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2007-09-01' },
  // ── 澳矿扩容（共 40 只，与服务端 TICKER_RULES australia-resources 对齐）──
  'MIN.AX': { name: 'Mineral Resources', nameEn: 'Mineral Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2006-07-01' },
  'LYC.AX': { name: 'Lynas', nameEn: 'Lynas Rare Earths', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2000-01-01' },
  'LTR.AX': { name: 'Liontown', nameEn: 'Liontown Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2010-01-01' },
  'IGO.AX': { name: 'IGO', nameEn: 'IGO Limited', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2002-01-01' },
  'WHC.AX': { name: 'Whitehaven', nameEn: 'Whitehaven Coal', place: '悉尼', lat: -33.87, lon: 151.21, tags: ['markets.resources', 'markets'], ipo: '2007-06-01' },
  'YAL.AX': { name: '兖煤澳大利亚', nameEn: 'Yancoal Australia', place: '悉尼', lat: -33.87, lon: 151.21, tags: ['markets.resources', 'markets'], ipo: '2012-06-01' },
  'NHC.AX': { name: 'New Hope', nameEn: 'New Hope Corporation', place: '布里斯班', lat: -27.47, lon: 153.03, tags: ['markets.resources', 'markets'], ipo: '2003-01-01' },
  'EVN.AX': { name: 'Evolution Mining', nameEn: 'Evolution Mining', place: '悉尼', lat: -33.87, lon: 151.21, tags: ['markets.resources', 'markets'], ipo: '2011-11-01' },
  'PDN.AX': { name: 'Paladin Energy', nameEn: 'Paladin Energy', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '1994-01-01' },
  'BOE.AX': { name: 'Boss Energy', nameEn: 'Boss Energy', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2008-01-01' },
  'NEM.AX': { name: '纽蒙特', nameEn: 'Newmont Corporation', place: '丹佛', lat: 39.74, lon: -104.99, tags: ['markets.resources', 'markets'], ipo: '2023-11-01' },
  'S32.AX': { name: 'South32', nameEn: 'South32', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2015-05-18' },
  'ILU.AX': { name: 'Iluka', nameEn: 'Iluka Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '1994-01-01' },
  'SFR.AX': { name: 'Sandfire', nameEn: 'Sandfire Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2004-01-01' },
  'DYL.AX': { name: 'Deep Yellow', nameEn: 'Deep Yellow', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2006-01-01' },
  'LOT.AX': { name: 'Lotus Resources', nameEn: 'Lotus Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2021-06-01' },
  'BMN.AX': { name: 'Bannerman', nameEn: 'Bannerman Energy', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2012-01-01' },
  'CXO.AX': { name: 'Core Lithium', nameEn: 'Core Lithium', place: '达尔文', lat: -12.46, lon: 130.84, tags: ['markets.resources', 'markets'], ipo: '2017-01-01' },
  'ELV.AX': { name: 'Elevra Lithium', nameEn: 'Elevra Lithium', place: '布里斯班', lat: -27.47, lon: 153.03, tags: ['markets.resources', 'markets'], ipo: '2016-01-01' },
  'ARU.AX': { name: 'Arafura', nameEn: 'Arafura Rare Earths', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2003-01-01' },
  'NTU.AX': { name: 'Northern Minerals', nameEn: 'Northern Minerals', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2006-01-01' },
  'NIC.AX': { name: 'Nickel Industries', nameEn: 'Nickel Industries', place: '悉尼', lat: -33.87, lon: 151.21, tags: ['markets.resources', 'markets'], ipo: '2018-06-01' },
  'CIA.AX': { name: 'Champion Iron', nameEn: 'Champion Iron', place: '蒙特利尔', lat: 45.5, lon: -73.57, tags: ['markets.resources', 'markets'], ipo: '2016-01-01' },
  'GRR.AX': { name: 'Grange Resources', nameEn: 'Grange Resources', place: '伯尼', lat: -41.06, lon: 145.91, tags: ['markets.resources', 'markets'], ipo: '2006-01-01' },
  'FEX.AX': { name: 'Fenix Resources', nameEn: 'Fenix Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2007-01-01' },
  'SMR.AX': { name: 'Stanmore', nameEn: 'Stanmore Resources', place: '布里斯班', lat: -27.47, lon: 153.03, tags: ['markets.resources', 'markets'], ipo: '2009-01-01' },
  'CRN.AX': { name: 'Coronado', nameEn: 'Coronado Global Resources', place: '布里斯班', lat: -27.47, lon: 153.03, tags: ['markets.resources', 'markets'], ipo: '2018-10-23' },
  'PRU.AX': { name: 'Perseus Mining', nameEn: 'Perseus Mining', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2004-01-01' },
  'RRL.AX': { name: 'Regis Resources', nameEn: 'Regis Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '1987-01-01' },
  'WGX.AX': { name: 'Westgold', nameEn: 'Westgold Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2016-11-01' },
  'RSG.AX': { name: 'Resolute Mining', nameEn: 'Resolute Mining', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '1989-01-01' },
  'BGL.AX': { name: 'Bellevue Gold', nameEn: 'Bellevue Gold', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2019-01-01' },
  'WAF.AX': { name: 'West African Resources', nameEn: 'West African Resources', place: '珀斯', lat: -31.95, lon: 115.86, tags: ['markets.resources', 'markets'], ipo: '2010-01-01' },
  'SVL.AX': { name: 'Silver Mines', nameEn: 'Silver Mines Ltd', place: '悉尼', lat: -33.87, lon: 151.21, tags: ['markets.resources', 'markets'], ipo: '2009-01-01' },
  'AGE.AX': { name: 'Alligator Energy', nameEn: 'Alligator Energy', place: '阿德莱德', lat: -34.93, lon: 138.6, tags: ['markets.resources', 'markets'], ipo: '2011-01-01' },
  TSLA: { name: '特斯拉', nameEn: 'Tesla', place: '奥斯汀', lat: 30.27, lon: -97.74, tags: ['markets', 'tech'], ipo: '2010-06-29' },
  NVDA: { name: '英伟达', nameEn: 'NVIDIA', place: '圣克拉拉', lat: 37.35, lon: -121.95, tags: ['markets', 'tech', 'tech.ai'], ipo: '1999-01-22' },
  // ── 高频提及的美股（医疗器械/糖尿病器械、半导体、金融；与 TICKER_ENTITY_TERMS 对齐）──
  PODD: { name: 'Insulet', nameEn: 'Insulet Corporation', place: '阿克顿', lat: 42.49, lon: -71.43, tags: ['markets', 'medical.device', 'medical.device.insulin-pump'], ipo: '2007-05-15' },
  DXCM: { name: 'DexCom', nameEn: 'DexCom Inc', place: '圣迭戈', lat: 32.72, lon: -117.16, tags: ['markets', 'medical.device', 'medical.device.cgm'], ipo: '2005-04-14' },
  TNDM: { name: 'Tandem Diabetes', nameEn: 'Tandem Diabetes Care', place: '圣迭戈', lat: 32.72, lon: -117.16, tags: ['markets', 'medical.device', 'medical.device.insulin-pump'], ipo: '2013-11-14' },
  ABT: { name: '雅培', nameEn: 'Abbott Laboratories', place: '芝加哥', lat: 41.88, lon: -87.63, tags: ['markets', 'medical.device', 'medical.device.cgm'], ipo: '1929-01-01' },
  MDT: { name: '美敦力', nameEn: 'Medtronic plc', place: '明尼阿波利斯', lat: 44.98, lon: -93.27, tags: ['markets', 'medical.device'], ipo: '1977-01-01' },
  LLY: { name: '礼来', nameEn: 'Eli Lilly and Company', place: '印第安纳波利斯', lat: 39.77, lon: -86.16, tags: ['markets', 'medical'], ipo: '1952-01-01' },
  TSM: { name: '台积电', nameEn: 'TSMC', place: '新竹', lat: 24.8, lon: 120.97, tags: ['markets', 'tech', 'tech.ai'], ipo: '1997-10-08' },
  AMD: { name: 'AMD', nameEn: 'Advanced Micro Devices', place: '圣克拉拉', lat: 37.35, lon: -121.95, tags: ['markets', 'tech', 'tech.ai'], ipo: '1972-09-27' },
  MU: { name: '美光', nameEn: 'Micron Technology', place: '博伊西', lat: 43.62, lon: -116.21, tags: ['markets', 'tech', 'tech.ai'], ipo: '1984-06-01' },
  AVGO: { name: '博通', nameEn: 'Broadcom Inc', place: '帕洛阿尔托', lat: 37.44, lon: -122.14, tags: ['markets', 'tech', 'tech.ai'], ipo: '2009-08-06' },
  BABA: { name: '阿里巴巴', nameEn: 'Alibaba Group', place: '杭州', lat: 30.27, lon: 120.16, tags: ['markets', 'tech'], ipo: '2014-09-19' },
  GS: { name: '高盛', nameEn: 'Goldman Sachs', place: '纽约', lat: 40.71, lon: -74.01, tags: ['markets', 'finance'], ipo: '1999-05-04' },
  BAC: { name: '美国银行', nameEn: 'Bank of America', place: '夏洛特', lat: 35.23, lon: -80.84, tags: ['markets', 'finance'], ipo: '1978-01-01' },
}

/**
 * 专题身份的唯一判据：kind 显式字段（'topic' | 'stock'），取代历史上
 * stock- 前缀 / marketPrimary 旗标 / 标题格式三套隐式约定。
 *
 * 注意：marketPrimary=true 且只挂一只 ticker 的「专题」仍然是 topic（它有自己的叙事标题，
 * 如"Atlassian 业绩超预期"），不是个股实体视图。个股页只由 makeStockTopicStory /
 * buildServerStockTopics 显式创建（id 为 stock- 前缀、kind:'stock'）。历史上曾把单 ticker
 * marketPrimary 专题当个股，导致：①定向发现的真专题被藏进个股页从列表/搜索消失；
 * ②LLM 误判（把野火专题标成 marketPrimary+QCOM）时，整专题事件被强链到该 ticker，污染个股页。
 */
export function storyKindOf(story) {
  if (story?.kind === 'stock' || story?.kind === 'topic') return story.kind
  if (typeof story?.id === 'string' && story.id.startsWith('stock-')) return 'stock'
  return 'topic'
}

// ── 核心市场过滤 ──────────
// 本地「个股优先」环境：服务器 cron 只更新核心市场个股（默认 A股 .SS/.SZ、ASX .AX、
// 港股 .HK），topic 专题与其他市场（美股/日股等）个股全部停更。ticker 以后缀判定，
// 裸代码（美股）无后缀 → 非核心。旋钮 BLUE_LINE_CORE_MARKETS 文档登记在 limits.mjs
// （cron.coreMarkets，逗号分隔后缀、不含点）；本文件是共享模块不能 import limits.mjs
// （见文件头规则注释），因此直接读同名环境变量，默认值与 limits.mjs 完全同源
// （'ss,sz,ax,hk'）——改默认值时两边同步（「前后端同口径」双写约定）。
// 跳过语义：cron 选题处直接过滤掉，不 sweep、不推进 lastRefreshed——过滤解除后
// 这些 story 按各自既有到期节奏恢复，不会「瞬间全部到期」风暴，也不会每 tick 重选空耗。
//
// 惰性初始化（必须）：服务端 index.mjs 的 import 顺序里本模块求值早于 limits.mjs /
// state-store.mjs（它们的模块级 loadEnv 才把 server/.env 注入 process.env）；模块级
// 读取会错过 .env 覆盖值。首次调用时（cron 选题，晚于 index.mjs 主体 loadEnv）
// .env 已就绪。浏览器端无 process，typeof 防御兜底默认值。
let _coreMarketSuffixes = null
function coreMarketSuffixes() {
  if (_coreMarketSuffixes) return _coreMarketSuffixes
  const raw = (typeof process !== 'undefined' && process.env && process.env.BLUE_LINE_CORE_MARKETS)
    ? process.env.BLUE_LINE_CORE_MARKETS
    : 'ss,sz,ax,hk'
  _coreMarketSuffixes = new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  return _coreMarketSuffixes
}

/** ticker 的市场后缀（小写、无点）：'600519.SS' → 'ss'；'TSLA' → null（裸代码无后缀）。 */
export function marketSuffixOfTicker(ticker) {
  const m = /\.([A-Za-z0-9-]+)$/.exec(String(ticker ?? '').trim())
  return m ? m[1].toLowerCase() : null
}

/** 是否核心市场 ticker（默认 .ss/.sz/.ax/.hk；BLUE_LINE_CORE_MARKETS 可覆盖）。 */
export function isCoreMarketTicker(ticker) {
  const sfx = marketSuffixOfTicker(ticker)
  return sfx != null && coreMarketSuffixes().has(sfx)
}

/** 是否核心市场个股 story：kind='stock' 且其 tickers 至少一只带核心市场后缀。 */
export function isCoreMarketStock(story) {
  if (storyKindOf(story) !== 'stock') return false
  return (story.tickers ?? []).some(isCoreMarketTicker)
}

/**
 * 个股检索 query 短词化：mediastack keywords 是短语/全词 AND 语义，
 * 「{名} {ticker} 公告 财报 产量」这类长词汤自我消灭（实测 "Tata Motors" 50 篇 vs
 * 生产 query 0 篇）。query 只留公司名（短词），且中文/英文名并行检索（retrieveMulti
 * 各跑一遍），ticker 不再塞进关键词。历史库里已存的长词汤由 isLegacyStockQuery 识别，
 * 在 assembleState 读路径归一为短词（persist 写回时自愈覆盖）。
 * 前端 newsStore.tsx 的 ensureStockTopic 保持同口径（见下方"与服务端同口径"注释）。
 */
export function stockQueryFor(name, nameEn, ticker) {
  return { query: name ?? ticker, queryEn: nameEn ?? ticker }
}

/** 识别历史生成的「长词汤」query（含 ticker + 公告/财报/产量 或 stock news 尾巴）。
 *  只匹配生成器产出的精确后缀，不碰人工编辑过的 query。 */
export function isLegacyStockQuery(q) {
  const s = String(q ?? '').trim()
  if (!s) return false
  return /公告\s+财报(\s+产量)?\s*$/.test(s) || /stock\s+news(\s+earnings\s+production)?\s*$/i.test(s)
}

/** 构造单个个股专题实体（起始日 = min(上市日期, 10 年前)，10 年封顶；lastRefreshed=0 让 cron 立即补全）。
 *  info 缺省时（非白名单小票）用最小默认；persistStockEntity 会按 ticker 建实体并 tracked。 */
export function makeStockTopicStory(ticker, info, id) {
  const name = info?.name ?? ticker
  const nameEn = info?.nameEn ?? ticker
  const ipo = info?.ipo ? +new Date(`${info.ipo}T00:00:00Z`) : NaN
  const startedAtMs = Number.isFinite(ipo)
    ? Math.max(ipo, Date.now() - 10 * 365.25 * 86_400_000)
    : Date.now() - 365 * 86_400_000
  const { query, queryEn } = stockQueryFor(name, nameEn, ticker)
  return {
    id,
    kind: 'stock',
    title: `${name}（${ticker}）个股动态`,
    dek: `${nameEn} 个股追踪：公司公告、财报、产量/交付与股价相关动态；板块级新闻见对应资源板块专题。`,
    status: 'active',
    urgency: 3,
    tags: info?.tags ?? ['markets'],
    query,
    queryEn,
    tickers: [ticker],
    marketPrimary: true,
    startedAt: new Date(startedAtMs).toISOString(),
    ...(info ? { location: { lat: info.lat, lon: info.lon, place: info.place } } : {}),
    events: [],
    lastRefreshed: 0,
    nextRefreshIn: STOCK_REFRESH_SECONDS,
    updatedByAgent: 'AI 个股专题',
  }
}
