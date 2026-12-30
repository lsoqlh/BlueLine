// Shared ticker entity map: a ticker may only be attached to a story when the
// company itself is named in the story text (name, alias, or the ticker code
// in its original uppercase form). Sector/commodity keywords must NOT be
// listed here — they caused whole baskets (e.g. all ASX miners) to be glued
// onto any resources story.
// Used by server/index.mjs (live attachment) and scripts/clean_ticker_baskets.mjs
// (one-off re-derivation of stored story tickers). Keep them in sync by editing
// THIS file only.
export const TICKER_ENTITY_TERMS = {
  'BHP.AX': ['bhp', '必和必拓'],
  'RIO.AX': ['rio tinto', '力拓'],
  'FMG.AX': ['fortescue'],
  'PLS.AX': ['pilbara minerals'],
  'MIN.AX': ['mineral resources'],
  'LYC.AX': ['lynas'],
  'LTR.AX': ['liontown'],
  'IGO.AX': ['igo limited'],
  'WHC.AX': ['whitehaven'],
  'YAL.AX': ['yancoal', '兖煤'],
  'NHC.AX': ['new hope corporation', 'new hope coal'],
  'NST.AX': ['northern star'],
  'EVN.AX': ['evolution mining'],
  'PDN.AX': ['paladin energy'],
  'BOE.AX': ['boss energy'],
  // ── 澳矿扩容（40 只）：以下为公司专有名，勿放商品词 ──
  'NEM.AX': ['newmont', '纽蒙特'],
  'S32.AX': ['south32'],
  'ILU.AX': ['iluka'],
  'SFR.AX': ['sandfire'],
  'DYL.AX': ['deep yellow'],
  'LOT.AX': ['lotus resources'],
  'BMN.AX': ['bannerman'],
  'CXO.AX': ['core lithium'],
  'ELV.AX': ['elevra lithium', 'elevra', 'sayona', 'piedmont lithium'],
  'ARU.AX': ['arafura'],
  'NTU.AX': ['northern minerals'],
  'NIC.AX': ['nickel industries'],
  'CIA.AX': ['champion iron'],
  'GRR.AX': ['grange resources'],
  'FEX.AX': ['fenix resources'],
  'SMR.AX': ['stanmore resources', 'stanmore coal'],
  'CRN.AX': ['coronado global', 'coronado coal'],
  'PRU.AX': ['perseus mining'],
  'RRL.AX': ['regis resources'],
  'WGX.AX': ['westgold'],
  'RSG.AX': ['resolute mining', 'resolute gold'],
  'BGL.AX': ['bellevue gold'],
  'WAF.AX': ['west african resources'],
  'SVL.AX': ['silver mines ltd', 'bowdens silver'],
  'AGE.AX': ['alligator energy'],
  TSLA: ['tesla', '特斯拉'],
  NVDA: ['nvidia', '英伟达'],
  AAPL: ['apple', '苹果'],
  MSFT: ['microsoft', '微软'],
  AMZN: ['amazon', '亚马逊'],
  META: ['meta platforms', 'facebook', 'instagram', 'whatsapp', '脸书'],
  GOOGL: ['google', 'alphabet', '谷歌'],
  AMD: ['amd', 'advanced micro devices', '超威半导体'],
  PLTR: ['palantir'],
  AVGO: ['broadcom', '博通'],
  PODD: ['insulet', 'omnipod'],
  DXCM: ['dexcom', '德康'],
  ABT: ['abbott', '雅培'],
  MDT: ['medtronic', '美敦力'],
  TNDM: ['tandem diabetes'],
  SYK: ['stryker', '史赛克'],
  LLY: ['eli lilly', '礼来'],
  NVO: ['novo nordisk', '诺和诺德'],
  MRK: ['merck', '默沙东', '默克'],
  PFE: ['pfizer', '辉瑞'],
  JNJ: ['johnson & johnson', '强生'],
  AZN: ['astrazeneca', '阿斯利康'],
  REGN: ['regeneron', '再生元'],
  VRTX: ['vertex pharmaceuticals', '福泰制药'],
  GILD: ['gilead', '吉利德'],
  BMY: ['bristol-myers squibb', 'bristol myers', '百时美施贵宝'],
  TSM: ['tsmc', 'taiwan semiconductor', '台积电'],
  ASML: ['asml', '阿斯麦'],
  INTC: ['intel', '英特尔'],
  QCOM: ['qualcomm', '高通'],
  MU: ['micron', '美光'],
  AMAT: ['applied materials', '应用材料'],
  LRCX: ['lam research', '泛林'],
  ORCL: ['oracle', '甲骨文'],
  ARM: ['arm holdings'],
  // 幽灵实体归并治本：BYDDF（比亚迪 ADR 裸代码）条目删除——同一 terms
  // 由 '1211.HK' 条目承载。此前双条目导致 rebuild-derived-state 的 toAdd 路径用种子
  // 字典复活已删除的 BYDDF 实体（linkVerdict 命中 → insEntity ON CONFLICT tracked=1）。
  '1211.HK': ['byd', '比亚迪'],
  TM: ['toyota', '丰田'],
  GM: ['general motors', '通用汽车'],
  F: ['ford motor', '福特汽车'],
  // 伯克希尔双重上市共用一套词：常用简称就是"伯克希尔"，官方名带 A类/B类 后缀反而匹配不上
  'BRK.A': ['berkshire', '伯克希尔', '巴菲特'],
  'BRK.B': ['berkshire', '伯克希尔', '巴菲特'],
  RIVN: ['rivian'],
  LI: ['li auto', '理想汽车'],
  NIO: ['蔚来'],
  XPEV: ['xpeng', '小鹏'],
  'MAERSK-B.CO': ['maersk', '马士基'],
  'HLAG.DE': ['hapag-lloyd', '赫伯罗特'],
  DAL: ['delta air'],
  UAL: ['united airlines', '美联航'],
  AAL: ['american airlines', '美国航空'],
  UPS: ['united parcel service', '联合包裹'],
  FDX: ['fedex', '联邦快递'],
  JPM: ['jpmorgan', 'jp morgan', '摩根大通'],
  BAC: ['bank of america', '美国银行'],
  C: ['citigroup', 'citibank', '花旗'],
  WFC: ['wells fargo', '富国银行'],
  GS: ['goldman sachs', '高盛'],
  MS: ['morgan stanley', '摩根士丹利'],
  HSBC: ['hsbc', '汇丰'],
  '939.HK': ['china construction bank', '建设银行'],
  '1398.HK': ['icbc', '工商银行'],
  // ── 场所型实体：交易所自身也是上市公司（0388.HK），名称/代码必须能命中
  //    ——但「披露语境下的场所提及」不是公司证据（见 linkVerdict 的场所降级闸）。
  //    命中口径与公司实体一致：名称（港交所/香港交易所/联交所）+ 英文常用名 + 全写代码。──
  '0388.HK': ['港交所', '香港交易所', '香港联合交易所', '联交所', 'hkex', 'hong kong exchanges'],
  WMT: ['walmart', '沃尔玛'],
  COST: ['costco', '开市客', '好市多'],
  BABA: ['alibaba', '阿里巴巴'],
  JD: ['jd.com', 'jingdong', '京东'],
  MCD: ["mcdonald's", '麦当劳'],
  SBUX: ['starbucks', '星巴克'],
  LVMUY: ['lvmh', '路威酩轩'],
  NKE: ['nike', '耐克'],
  DIS: ['disney', '迪士尼'],
  WBD: ['warner bros', '华纳兄弟'],
  CMCSA: ['comcast', '康卡斯特'],
  NFLX: ['netflix', '奈飞', '网飞'],
  TTWO: ['take-two', 'take two'],
  EA: ['electronic arts', '艺电'],
  NTES: ['netease', '网易'],
  BILI: ['bilibili', '哔哩哔哩'],
  EW: ['edwards lifesciences', '爱德华生命科学'],
  EIX: ['edison international', 'edison', '爱迪生国际', '南加州爱迪生', '南加爱迪生'],
  SCCO: ['southern copper', '南方铜业'],
  '002992.SZ': ['宝明科技'],
  '001872.SZ': ['招商港口'],
  '600026.SS': ['中远海能'],
}

// 商品实体别名词典 v0（Tier 2 战略小金属，合成代码 SPOT-*；ticker 主键见 COMMODITY-FEASIBILITY）。
// 与公司字典的关键区别：高频短词（锑/钨/镓/锗等单字 CJK）的链接裁决证据 span 必须来自**标题**
// （linkVerdict 的 opts.title，摘要/正文命中不算）——防"金价涨带动锑板块"这类宏观稿被挂上商品实体。
// 别名词典随 Phase 0 密度实验持续校准（误挂率 <5% 目标）。
export const COMMODITY_ENTITY_TERMS = {
  'SPOT-SB': ['antimony', '锑', '锑锭', '三氧化二锑', '焦锑酸钠'],
  'SPOT-REE': ['rare earth', 'rare-earth', 'rare earths', '稀土', '镨钕', '氧化镨钕', '氧化镝', '氧化铽', 'dysprosium', 'praseodymium', 'neodymium', '稀土氧化物'],
  'SPOT-W': ['tungsten', '钨', '钨粉', '钨精矿', '仲钨酸铵'],
  'SPOT-GA': ['gallium', '镓'],
  'SPOT-GE': ['germanium', '锗'],
  'SPOT-IN': ['indium', '铟'],
  // 货名俗名补数（data-pipeline，SPOT现货名映射小项）：钨粉/电解铜/稀土氧化物
  // 与 commodityLinks.ts 的 COMMODITY_REF_BY_SPOT_NAME 同口径的「明确同名同物」映射——原名依赖
  // 单字裸词（钨/铜/稀土）子串兜底，此处补精确俗名项（防未来裸词因噪音剔除后断链，与
  // SPOT-LI 去掉裸「锂」的先行惯例同向）。钼精矿无 SPOT-MO 品种（不新建实体，规则），不映射。
  'SPOT-CU': ['copper', '铜', '铜价', '铜精矿', '铜矿', '阴极铜', '电解铜', '精炼铜', '伦铜'],
  // Phase 0 产业链边新增。供给侧词为主，避免「标题命中关键词但语义无关」的噪音：
  // - 锂：去掉单字「锂」（子串命中"锂离子电池/充电宝"），只保留供给侧词 + 下游排除。
  // - 油：补 oil/petroleum/gasoline（缺这些时 62% 英文油价稿未挂链接）。
  'SPOT-LI': ['lithium', 'lithium carbonate', 'lithium hydroxide', 'spodumene', '锂矿', '锂精矿', '锂盐湖', '锂价', '碳酸锂', '氢氧化锂'],
  'SPOT-OIL': ['crude oil', 'crude', 'brent', 'wti', 'oil', 'petroleum', 'gasoline', '原油', '石油', '布伦特', '油价', 'OPEC'],
  // ── 期货专题：18 个期货品种（合约名+中英别名，供商品专题回填与链接裁决）──
  // 噪声规避：不列裸 'silicon'（命中 Silicon Valley）；'gold'/'silver' 高频词配
  // commodity-terms.mjs 负向词（金牌/银牌）；'coke' 命中可乐语境由 'coca/可乐' 负向兜底。
  'SPOT-JM': ['coking coal', '焦煤', '焦煤期货', '焦煤主力'],
  'SPOT-JT': ['coke', 'metallurgical coke', '焦炭', '焦炭期货', '冶金焦', '焦炭主力'],
  'SPOT-IO': ['iron ore', '铁矿石', '铁矿', '铁矿石期货', '进口矿'],
  'SPOT-RB': ['rebar', '螺纹钢', '螺纹钢期货', '螺纹主力', '钢筋'],
  'SPOT-SI': ['industrial silicon', 'silicon metal', 'polysilicon', '工业硅', '金属硅', '多晶硅', '工业硅期货'],
  'SPOT-ZN': ['zinc', '锌', '锌价', '沪锌', '伦锌', '精炼锌'],
  'SPOT-AU': ['gold', '黄金', '金价', '沪金', 'gold futures'],
  'SPOT-AG': ['silver', '白银', '银价', '沪银', 'silver futures'],
  'SPOT-PT': ['platinum', '铂金', '铂价'],
  'SPOT-PD': ['palladium', '钯金', '钯价', '钯'],
  'SPOT-AL': ['aluminum', 'aluminium', 'alumina', '铝', '铝价', '电解铝', '氧化铝', '沪铝', '伦铝'],
  'SPOT-NG': ['natural gas', 'lng', '天然气', '气价'],
  'SPOT-CORN': ['corn', '玉米', '玉米期货', 'CBOT corn'],
  'SPOT-SOY': ['soybean', 'soybeans', '大豆', '豆粕', '美豆', 'CBOT soybean'],
  'SPOT-WH': ['wheat', '小麦', '小麦期货', 'CBOT wheat'],
  'SPOT-SUGAR': ['sugar', '白糖', '原糖', '糖价', '郑糖'],
  'SPOT-COTTON': ['cotton', '棉花', '棉价', '郑棉', '美棉'],
  'SPOT-COFFEE': ['coffee', '咖啡', '咖啡豆', 'arabica', 'robusta'],
  // ── 坐标扩展批：钾盐（BHP.AX jansen → commodity_ref=SPOT-POTASH）──
  // 商品名词全用多字词（裸 '钾' 是元素/单字子串噪音源，同锂/铁先驱惯例）；
  // MOP/kcl 全大写缩写，≥3 字符词边界匹配天然满足。
  'SPOT-POTASH': ['potash', 'muriate of potash', 'MOP', 'potassium chloride', 'kcl', '钾盐', '氯化钾', '钾肥'],
  // ── 动力煤（SPOT-THERMAL），与 SPOT-JM 焦煤分域 ──
  // '焦煤'/'coking coal' 归 JM；'动力煤'/'thermal coal'/'纽卡斯尔'/'newcastle coal' 归本实体。
  // 「煤」裸字是焦煤/动力煤域公共子串（宏观煤稿易双挂），不给。
  // 修（附带发现）：裸 'newcastle' 会词边界命中「Newcastle 型散货船」
  // （Newcastlemax 船级名，非澳煤）——linkVerdict 只支持正向词、无负向排除（commodity-terms.mjs
  // 的 NEGATIVE_TERMS 只作用于回填/变因候选路径，不进链接裁决），故收窄为带限定词的
  // 'newcastle coal' / 'newcastle fob'（FOB 基准价写法），去掉裸词。
  'SPOT-THERMAL': ['thermal coal', 'newcastle coal', 'newcastle fob', '动力煤', '纽卡斯尔港'],
}

// ── 场所型实体降级闸 + 裸代码负向屏蔽 ────────────────────────
// 背景（盲测四方复现）：港交所/上交所/深交所等**场所名**在「披露/公告」语境里被当成公司证据，
// 「五矿资源发布…港交所披露公告」「融创服务发布翌日披露报表（摘要提港交所）」这类事件被挂到
// 0388.HK（香港交易所）个股页并生成预测。场所名在披露语境里是**通道**（这条公告通过港交所发布），
// 不是被报道的公司。
//
// 选型（给定a/b/c，取b为主）：
//   a) 别名级删「港交所/香港交易所」——不行：香港交易所是真实公司名，删了会丢掉它自己的新闻。
//   b) 证据语义级（本实现）：linkVerdict 命中后，若「命中实体属场所类」且「文本含披露语境词」→
//      该命中降为 reject（不删数据、不改历史行，仅影响未来的证据裁决）。
//   c) 纯场所表述负词——不单独做：与 b 重叠且易漏（披露语境词形多样），b 已覆盖。
//
// 已知取舍（写进报告，非 bug）：场所自身发的公告（「香港交易所刊发《法律程序》公告」）同样命中
// 「披露语境 + 场所实体」→ 被降级（假阴性）。要救这类需要「场所是否作主语」判定（句法级），
// 超出本次范围；若要求，后续加主语位豁免（正例：「香港交易所推出新产品方案」不带披露词
// 正常挂链，见 scripts/test-venue-neg-rule.mjs 断言 2）。

// 场所名白名单（单一来源；新增场所往这里加）。匹配时经 normalizeEntity 归一（小写 + 剥标点），
// 故 ASCII 项一律小写。中文另配「…交易所」后缀兜底（见 isVenueEntity），覆盖未列举的场所名。
export const EXCHANGE_VENUE_TERMS = new Set([
  // 港股
  '港交所', '香港交易所', '香港联合交易所', '香港联合交易所有限公司', '联交所', 'hkex', 'sehk',
  // A 股
  '上交所', '上海证券交易所', '深交所', '深圳证券交易所', '北交所', '北京证券交易所',
  '全国中小企业股份转让系统', '新三板', 'sse', 'szse', 'bse',
  // 其他主要交易场所
  '新交所', '新加坡交易所', 'sgx', '纳斯达克', '纳斯达克交易所', 'nasdaq',
  '纽交所', '纽约证券交易所', 'nyse', '伦敦证券交易所', '伦交所', 'lse',
  '东京证券交易所', '东交所', 'tse', 'asx', 'asx limited', '澳大利亚证券交易所', 'nse',
])
// 中文「…交易所」后缀兜底：白名单未列举的中文场所名（郑州商品交易所/大连商品交易所…）也按场所类处理。
const VENUE_CJK_SUFFIX_RE = /(交易所|证券交易所)$/
// 披露语境词（给定清单）：文本命中任一 → 该场所提及视为「通道」而非「主体」。
const VENUE_DISCLOSURE_RE = /披露|公告|发布|文件|监管|发函/

/** 实体是否属「场所/交易所」类：其证据词表命中白名单，或词条是中文「…交易所」。 */
export function isVenueEntity(dict, sym) {
  const terms = dict?.[sym] ?? []
  return terms.some((t) => {
    const key = normalizeEntity(t) || String(t ?? '').trim().toLowerCase()
    return EXCHANGE_VENUE_TERMS.has(key) || VENUE_CJK_SUFFIX_RE.test(key)
  })
}

/** 场所降级判定（导出供测试/审计脚本直调）：命中实体为场所类且文本含披露语境词。 */
export function venueContextReject(dict, sym, text) {
  if (!isVenueEntity(dict, sym)) return false
  return VENUE_DISCLOSURE_RE.test(String(text ?? ''))
}

// ── 跨市场裸代码污染守卫（命中率诊断）─────────────────────────
// 实证（20 笔最差 miss 取证报告数据质量）：`SMR.AX`（Stanmore Resources，澳交所煤炭）
// 挂上了「美股核能概念股集体重挫 2倍做空SMR ETF涨逾35%」——那是美股 NuScale（SMR）的新闻。
// 裸代码（3 字母）在**另一市场**语境里被 \b 词边界命中，会直接污染该股时间线与价格预测
// 输入（喂给模型的是别家公司的动态）。
// 判据（只在「仅裸代码命中、无公司名词条命中」时生效，避免误伤正常新闻）：
//   文本含**外国**市场标记 且 不含**本市场**标记 → 拒绝该链接。
// 为什么要求 foreign && !home：本地公司新闻里顺带提一句「美股」很常见；只有当文本通篇是
// 别国市场语境（且毫无本市场痕迹）时，裸代码证据才不可信。
export const MARKET_VENUE_MARKERS = {
  US: [/美股/, /纳斯达克/, /纽交所/, /标普/, /道指/, /美债/, /\bNYSE\b/i, /\bNASDAQ\b/i, /\bS&P\b/i],
  HK: [/港股/, /恒指/, /港交所/, /香港股市/],
  CN: [/A股/, /沪指/, /深成/, /上交所/, /深交所/, /沪深/],
  AX: [/澳交所/, /澳股/, /澳洲股市/, /\bASX\b/i],
}

/** ticker 后缀 → 市场键（与 pipeline.marketKeyOfTicker 同口径，另含 US/裸代码兜底）。 */
export function marketOfSymbol(sym) {
  const m = /\.([a-z]+)$/i.exec(String(sym ?? ''))
  const s = m?.[1]?.toLowerCase()
  if (s === 'hk') return 'HK'
  if (s === 'ss' || s === 'sz') return 'CN'
  if (s === 'ax') return 'AX'
  if (s === 'us' || !s) return 'US'
  return null
}

/** 跨市场裸代码污染判定（纯函数，export 供离线单测）。
 *  仅当调用方确认「无公司名词条命中、只有裸代码命中」时才应调用。 */
export function crossMarketBareTickerReject(sym, text) {
  const own = marketOfSymbol(sym)
  const markers = own ? MARKET_VENUE_MARKERS[own] : null
  if (!markers) return false
  const t = String(text ?? '')
  if (!t) return false
  const foreign = Object.entries(MARKET_VENUE_MARKERS)
    .some(([mkt, res]) => mkt !== own && res.some((re) => re.test(t)))
  if (!foreign) return false
  return !markers.some((re) => re.test(t)) // 本市场痕迹在场则放行（顺带提及不算污染）
}

/** 跨市场污染计数（观测用，不删数据）。 */
export const LINK_CROSS_MARKET_STATS = { crossMarketRejected: 0 }

// 场所命中计数（不删数据，仅记录）。linkVerdict 每次因场所降级 reject 时 +1；
// 调用方也可传 opts.stats 拿到本次调用是否走了场所降级（stats.venueRejected）。
export const LINK_VENUE_STATS = { venueContextRejected: 0 }

// 裸代码/裸缩写负向屏蔽（第二部分）：实体代码本身是高频缩写/项目名时，`\bCODE\b` 词边界
// 会把它误当公司证据。实测 PLS.AX：Paladin 的巴西「PLS 项目」（Pilbara Lithium... 同名项目）
// 标题「Paladin 的 PLS 项目资源量更新」被 \bPLS\b 命中 → 误挂 Pilbara Minerals。
// 语义（与纯数字 base 规则同型）：屏蔽「裸代码」，带交易所后缀的全写代码（PLS.AX）仍作证据；
// 别名级同样屏蔽（防 entities.aliases 回填把裸词带回来）。新增条目须同时写进这两处。
export const ENTITY_BARE_CODE_BLOCKLIST = new Set(['PLS.AX'])
export const ENTITY_TERM_BLOCKLIST = { 'PLS.AX': ['pls'] }

function isBlockedTerm(sym, term) {
  const blocked = ENTITY_TERM_BLOCKLIST[sym]
  if (!blocked?.length) return false
  return blocked.includes(String(term ?? '').trim().toLowerCase())
}

// Re-derive the tickers of a story-like object from entity evidence in its
// text. Mirrors tickerRuleCandidates() in server/index.mjs — keep in sync.
export function evidenceTickers(input = {}, allSymbols) {
  return evidenceTickersWith(input, TICKER_ENTITY_TERMS, allSymbols)
}

// 动态证据字典：手写 TICKER_ENTITY_TERMS / COMMODITY_ENTITY_TERMS 只是种子。真正可持续的
// 字典 = 种子 ∪ entities 表（name/name_zh/aliases，含 Yahoo 回填的英文名）∪ STOCK_TOPICS 白名单名。
// LLM 可以给任何代码打标，没有实体名的代码无法验证（按 unverified 处理），有实体名的代码必须文本命中才算数。
// entityRows: [{ ref|ticker, name, name_zh, aliases(JSON 数组字符串) }]
// 去法律后缀（权威单一来源，util.mjs 的 normalizeEntity 也复用此正则——查表键与证据键
// 必须同源，否则「Boeing Company (The)」索引成 A、证据词剥成 B，永远对不上）。
// Yahoo 回填的英文名常带 Corp./Inc./Ltd/Group/Holdings/Plc/Co 等法律后缀，新闻正文总写裸名
// （「MP Materials Corp.」匹配不上「MP Materials」）。LLC/GmbH/Sàrl/Pte/Pty/Limited/
// Incorporated/Company 一并覆盖，一次覆盖所有带后缀实体。
const LEGAL_SUFFIX_RE = /\b(corp|corporation|inc|llc|ltd|group|holdings|plc|co|gmbh|sarl|pte|pty|limited|incorporated|company)\.?\b/gi
// 行尾括号限定词（SEC/官方登记样式）："Boeing Company (The)"、"Meta Platforms, Inc. (formerly Facebook)"。
// 整组剥掉（可多个叠着），否则 normalize 出 "boeing the" 命中不了裸名 "boeing"。
const TRAILING_PAREN_RE = /(?:\s*\([^)]*\))+\s*$/g
// ASX 上市资格后缀：Yahoo/ASX 英文名带「FPO [代码]」资格标注（如 "SIRENGOLD FPO [SNG]"），
// 新闻正文只写裸名 "SIRENGOLD"。只剥资格词 FPO（无真实公司名以 FPO 起头，安全）+ 可选 [代码]。
// 同类资格词 CDI/STAPLED 未纳入：CDI 是真实公司名（CDI Corp）会误剥，风险大于收益。
const ASX_QUALIFIER_RE = /\bFPO\b(?:\s*\[[^\]]*\])?/gi
// 港股类别后缀：同股不同权(-W)、生物科技(-B) 及二次上市变体(-SW/-SB)（如 "美团-W"、"JD.com-SW"）。
// 只剥行尾的"连字符 + 类别字母"，不碰公司名中间的连字符（hapag-lloyd / bristol-myers / take-two）。
const HK_CLASS_SUFFIX_RE = /\s*-\s*(?:SW|SB|W|B)\s*$/i
export function stripLegalSuffixes(s) {
  return String(s ?? '')
    .replace(ASX_QUALIFIER_RE, ' ')
    .replace(HK_CLASS_SUFFIX_RE, ' ')
    .replace(TRAILING_PAREN_RE, ' ')
    .replace(LEGAL_SUFFIX_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s,.;:&]+$/, '') // 剥后缀后残留的尾随标点（"Citigroup, Inc." → "Citigroup"）
    .trim()
}

// 权威实体规范化（查表键 + 证据键共用）：小写 → 剥法律/资格/行尾括号后缀 → 剥标点 → 合并空白。
// 与 buildDynamicEntityTerms 的证据词走同一份 LEGAL_SUFFIX_RE/stripLegalSuffixes，保证键不漂移。
export function normalizeEntity(name) {
  if (typeof name !== 'string') return ''
  return stripLegalSuffixes(name)
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// 通用缩略词黑名单：英文名剥法律后缀后得到的"裸词"本身若是常见英文缩略词/通用词，
// 词边界匹配会把大量无关事件误挂到该实体（实测「HBM HOLDINGS-B」→「HBM」→ 18 条
// SK海力士/美光/三星 HBM 存储稿被误链到和铂医药）。这类裸词不能作为证据词；
// 公司名的证据仍由完整名称/别名/代码 base 规则（≥3 字符词边界）承担。
const GENERIC_ACRONYM_BLACKLIST = new Set(['HBM'])

// CJK（中文）词条按 2 字符放行（美团/微软/苹果），ASCII 词条按 3 字符过滤（堵 KE/BYD 短代码）。
function hasCjk(s) {
  return /[一-鿿]/.test(s)
}

export function buildDynamicEntityTerms(entityRows = [], extra = {}) {
  const dict = {}
  for (const [sym, terms] of Object.entries(TICKER_ENTITY_TERMS)) dict[sym] = [...terms]
  for (const [sym, terms] of Object.entries(COMMODITY_ENTITY_TERMS)) dict[sym] = [...terms]
  for (const [sym, info] of Object.entries(extra)) {
    const terms = [info?.nameEn, info?.name].filter(Boolean)
    dict[sym] = [...new Set([...(dict[sym] ?? []), ...terms])]
  }
  for (const row of entityRows) {
    const sym = row?.ticker || row?.ref
    if (!sym) continue
    let aliases = []
    try { aliases = typeof row.aliases === 'string' ? JSON.parse(row.aliases) : (Array.isArray(row.aliases) ? row.aliases : []) } catch { aliases = [] }
    const terms = [row.name, row.name_zh, ...aliases]
      .filter((t) => typeof t === 'string' && t.trim())
      // 等于代码本身或过短的"名称"不是证据词（"F" 会词边界命中 F-35）——代码匹配由
      // base 规则负责（≥3 字符词边界），词表只放真正的公司名/别名。
      // 长度分支：CJK ≥2 放行（美团/微软/苹果），ASCII ≥3 才保留（堵 KE/BYD 短代码）。
      .filter((t) => t.trim().toUpperCase() !== sym.toUpperCase() && t.trim().toUpperCase() !== sym.split('.')[0] && (hasCjk(t) ? t.trim().length >= 2 : t.trim().length >= 3))
    // 去后缀变体沿用同样的安全过滤（非空、非代码、CJK ≥2 / ASCII ≥3），防止 "F Inc" → "F" 这类
    // 短代码变体被当成证据词。
    const variants = []
    for (const t of terms) {
      const stripped = stripLegalSuffixes(t)
      if (stripped
        && stripped.toUpperCase() !== t.trim().toUpperCase()
        && stripped.toUpperCase() !== sym.toUpperCase()
        && stripped.toUpperCase() !== sym.split('.')[0]
        && !GENERIC_ACRONYM_BLACKLIST.has(stripped.toUpperCase())
        && (hasCjk(stripped) ? stripped.length >= 2 : stripped.length >= 3)) variants.push(stripped)
    }
    dict[sym] = [...new Set([...(dict[sym] ?? []), ...terms, ...variants])]
  }
  // 裸代码/裸缩写负向屏蔽统一收口：种子/别名/entities 回填任一路径进来的屏蔽词都剔除，
  // 保证所有消费方（writeEvent / rebuild / doctor / 审计）拿到同一份干净词表。
  for (const sym of Object.keys(dict)) {
    dict[sym] = [...new Set(dict[sym])].filter((t) => !isBlockedTerm(sym, t))
  }
  // CJK 子串碰撞表：构建期从**成品词典**自动生成并装入模块缓存，termHit 只做
  // O(1) 查表。entityRows <2 时跳过安装——单实体查询（layer-signals.entityTermsFor 的
  // `WHERE ticker = ?`）推不出任何跨实体碰撞，装进去只会把上一份完整表清空。
  if ((entityRows?.length ?? 0) >= 2) installCjkCollisionShadows(buildCjkCollisionShadows(dict))
  return dict
}

// 常见英文词黑名单：ticker base 本身是普通英文单词（gold/now/cost/all/spy/york），
// 大小写不敏感的词边界匹配会把普通行文里的 "gold"/"cost"/"now"/"all" 误当公司代码证据
// （实测：「RUA GOLD 钻探」误挂到 Gold.com；"cost" 误挂 COST=Costco）。
// 黑名单内的 base 只认全大写代码形式（\bGOLD\b 大小写敏感，不命中 "gold"/"Gold"），
// 其余 base 保持大小写不敏感——UBER/ARM 等公司品牌名以首字母大写出现在正文
// （"Uber"/"Arm"），属罕见词，i 匹配无妨，故不进黑名单。
const COMMON_WORD_TICKERS = new Set(['GOLD', 'NOW', 'COST', 'ALL', 'SPY', 'YORK'])
// base 代码词边界命中：≥3 字符才放行；常见英文词 ticker 用大小写敏感（全大写）匹配。
// 纯数字 base 屏蔽（理想汽车2015.HK实锤）：正文「2015年1月」这类年份会被
// \b2015\b 词边界误命中（锑环保法事件被误链到理想汽车），港股 4 位/ A股 6 位等纯数字
// ticker 同款风险。数字 base 只认带交易所后缀的全写代码（0857.HK 全文命中），裸数字
// 一律不参与词边界匹配——中文名（中国石油）走 name 通道不受影响。
// 保守原则（诚实优先）：数字 base 宁可不命中也不误命中。
function baseHit(base, raw, fullSym) {
  if (base.length < 3) return false
  // 纯数字 base 与「裸代码屏蔽」实体（ENTITY_BARE_CODE_BLOCKLIST，PLS.AX）同规则：
  // 只认带交易所后缀的全写代码，裸代码一律不参与词边界匹配。
  if (/^\d+$/.test(base) || (fullSym && ENTITY_BARE_CODE_BLOCKLIST.has(fullSym))) {
    if (!fullSym || !fullSym.includes('.')) return false
    return new RegExp(`\\b${escapeRegExp(fullSym.toUpperCase())}\\b`, 'i').test(raw)
  }
  const upper = base.toUpperCase()
  const esc = escapeRegExp(upper)
  if (COMMON_WORD_TICKERS.has(upper)) return new RegExp(`\\b${esc}\\b`).test(raw)
  return new RegExp(`\\b${esc}\\b`, 'i').test(raw)
}

// ── 中文别名子串守卫（GPT修，解除2字限制）──
// 中文别名走 substring 匹配（termHit 的 CJK 分支，\b 对 CJK 是 no-op），别名极易成为
// 更长词的片段。本表是**手写**部分：只收「影子词不是任何实体术语」的情形（上海光源/铁矿石）
// ——影子词本身是实体名的情形已由下方 CJK_COLLISION_SHADOWS 自动检测接管，不必手工维护。
// 实证（本地库事件标题扫描：该别名出现但事件未链该实体，
// 逐条人工确认是误命中；只收实证过的条目，不凭想象加）：
//   ① 港铁（0066.HK）⊂「黑德兰港铁矿石工人投票支持罢工」——Port Hedland 铁矿石稿被
//      挂港铁公司（黑德兰港=Port Hedland 的「港」+「铁矿石」的「铁」相邻成词）；
//   ② 长城（2333.HK）⊂「长城证券发布2026年半年报」——长城证券（002939.SZ）是另一家
//      上市公司，事件本身与长城汽车无关。
// 守卫语义：命中后逐次出现检查——该次出现若落在任一「排除短语」的字符跨度内则否决；
// 全部出现都被否决 → 不命中；任一出现干净 → 照常命中（「香港铁路公司」「港铁公司 2026
// 年报」仍命中）。机制是「上下文词边界」：别名片段与排除短语（该别名所属主题的更长词）
// 重叠即视为片段而非独立提及。
// 启用追加（误链治理批，验证过再启用）：海光（688041.SS）⊂「上海光源」；
// 君正（300223.SZ）⊂「君正集团/君正 601216.SS」——加行即生效。
export const CJK_SUBSTRING_EXCLUDES = {
  '港铁': ['铁矿石', '铁矿', '港口'],
  '长城': ['长城证券'],
  '海光': ['上海光源'],
  '君正': ['君正集团', '君正 601216', '601216'],
}

/**
 * 中文别名命中守卫：返回 true = 该别名在 title 中至少有一次「干净」出现（可信命中）。
 * 无影子词 / 非中文别名 → 恒 true（既有行为不变）。纯函数、零 IO，导出供单测。
 * 影子词 = 手写表 CJK_SUBSTRING_EXCLUDES ∪ 自动碰撞表 CJK_COLLISION_SHADOWS（与 termHit
 * 同一份 cjkTermShadows）——故直接调用本函数的消费方（audit-stock-sweep-attribution 的
 * 复制版匹配器）也自动拿到口径，不必各自改。
 */
export function cjkShortAliasGuard(alias, title) {
  const a = String(alias ?? '')
  if (!hasCjk(a)) return true
  const excludes = cjkTermShadows(a)
  if (!excludes?.length) return true
  return cjkAliasSpanGuard(a, title, excludes)
}

/**
 * 子串守卫内核（手写排除表 + 自动碰撞表共用）：返回 true = 别名在 text 中至少有一次
 * 「干净」出现（不与任一排除短语的字符跨度重叠）。大小写不敏感（CJK 无所谓，混排
 * 词条如 SK海力士 也按小写归一后比对）；别名不在文本 → false（必须先于排除短语判定）。
 */
function cjkAliasSpanGuard(alias, text, excludes) {
  const a = String(alias ?? '').toLowerCase()
  const t = String(text ?? '').toLowerCase()
  if (!a || !excludes?.length) return true
  if (!t.includes(a)) return false // 别名本身不在文本 → 不命中（守卫是 termHit 的 CJK 分支，必须先于排除短语判定）
  const spans = []
  for (const phrase of excludes) {
    const p = String(phrase ?? '').toLowerCase()
    if (!p) continue
    let i = t.indexOf(p)
    while (i >= 0) {
      spans.push([i, i + p.length])
      i = t.indexOf(p, i + 1)
    }
  }
  if (!spans.length) return true // 文本无排除短语 → 出现的别名一律可信
  let i = t.indexOf(a)
  while (i >= 0) {
    if (!spans.some(([bs, be]) => i < be && bs < i + a.length)) return true // 该次出现不与任何排除短语重叠
    i = t.indexOf(a, i + 1)
  }
  return false // 全部出现都被排除短语吞没
}

// ── CJK 子串碰撞自动检测───────────────────────────────────
// 问题：CJK 词条走子串匹配（\b 对 CJK 是 no-op），「实体名 A ⊂ 实体名 B」时 A 会被 B 的
// 文本误链。实证：中国石油（0857.HK / 601857.SS，PetroChina）⊂ 中国石油化工股份
// （0386.HK，Sinopec）→ Sinopec 的除净日事件 srv-div-0386.HK-被 origin='evidence'
// 挂到 PetroChina 两条线上：站点把 Sinopec 的除净日 09-21 报成 PetroChina 的，并把本该
// 出现的 exDividend.status='uncovered' 诚实降级掩盖成 'active'（真实除净日 09-10 源未覆盖）。
//
// 手工排除表 CJK_SUBSTRING_EXCLUDES 只覆盖「被注意到的」实例（且旧实现仅对 2 字生效），
// 故改为**构建期自动生成**：从成品词典推「T ⊂ L」的碰撞关系，装入模块缓存 CJK_COLLISION_SHADOWS，
// termHit 只做 O(1) 查表（绝不在热路径做 O(n) 遍历——回填期 termHit 调用量极大）。
//
// 三层判据（自动表只收「不同公司」对）：
//   ① 同实体跳过：T 与 L 有共同属主（同一公司自己的长短名，如「小米」⊂「小米集团-W」）
//   ② 同公司跳过：T 的属主与 L 的属主属同一「公司组」。公司组 = 并查集闭包，边 =
//      「某实体的词条恰好等于另一实体的 ref」（跨上市别名交叉引用，如 600362.SS 的
//      aliases 含 '0358.HK' → 江西铜业 A+H 同组；同组即视为同一公司，链接必须保留）
//   ③ 商品词条不参与：裸商品词 ⊂ 公司名是**期望行为**（北方稀土/赤峰黄金/山西焦煤/冠军铁矿），
//      屏蔽会丢商品链——故任何属主含商品实体（SPOT-*）的词条都不进碰撞域
//
// 命中后按 span 级否决（与手写表同一内核，见 cjkAliasSpanGuard）：只有落在 L 跨度内的 T
// 出现被否决；文本里另有一处干净的 T 出现 → 照常命中（不误伤「中国石油集团」这类含 T 的长词）。
//
// 判据失效边界（诚实记账，非 bug；改动判据前先读这里）：
//   (a) 同公司但 aliases 未互相登记的 A/H 对 → 判为「不同公司」→ 其名若互为子串，短名被误排除。
//       该情形实测存在：0857.HK ↔ 601857.SS（PetroChina A/H）就没互相登记，所幸两者名完全
//       相同（非子串）故无影响。修法 = 补登别名（数据修复，零代码改动）。
//   (b) 不同公司但 aliases 里错误登记了对方 ticker → 判为「同公司」→ 该对误链保留。
//   (c) 影子词不是任何实体术语时推不出来（「海光」⊂「上海光源」、「港铁」⊂「黑德兰港铁矿石」）
//       → 仍靠手写表 CJK_SUBSTRING_EXCLUDES，两表并集生效。
//   (d) 词典 <2 个 ref 时整表跳过安装（单实体查询推不出跨实体碰撞，见 buildDynamicEntityTerms）。
export const CJK_COLLISION_SHADOWS = new Map() // term → 屏蔽它的更长词条[]（不同公司）

/**
 * 从成品词典自动推 CJK 子串碰撞表（纯函数、零 IO、可单测）。判据见上方注释。
 * 只收「不同公司」对；同实体 / 同公司组 / 商品词条一律排除。
 * @param {Record<string, string[]>} dict buildDynamicEntityTerms 的输出
 * @returns {Map<string, string[]>} term → 更长词条数组（长度降序）
 */
export function buildCjkCollisionShadows(dict = {}) {
  const refs = Object.keys(dict)
  if (refs.length < 2) return new Map()
  // ③ 商品实体永不进碰撞域
  const isCommodityRef = (sym) => Object.prototype.hasOwnProperty.call(COMMODITY_ENTITY_TERMS, sym)
  // 词条 → 属主集合（只收含 CJK 的词条：ASCII 走词边界匹配，无子串问题）
  const owners = new Map()
  for (const sym of refs) {
    if (isCommodityRef(sym)) continue
    for (const t of dict[sym] ?? []) {
      const key = String(t ?? '').trim()
      if (!key || !hasCjk(key)) continue
      if (!owners.has(key)) owners.set(key, new Set())
      owners.get(key).add(sym)
    }
  }
  // ② 公司组：词条 = 另一实体 ref → union（跨上市别名交叉引用）
  const refByUpper = new Map(refs.map((r) => [String(r).toUpperCase(), r]))
  const find = (() => {
    const parent = new Map()
    const f = (x) => {
      if (!parent.has(x)) parent.set(x, x)
      let r = x
      while (parent.get(r) !== r) r = parent.get(r)
      while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n } // 路径压缩
      return r
    }
    f.union = (a, b) => { const ra = f(a); const rb = f(b); if (ra !== rb) parent.set(ra, rb) }
    return f
  })()
  for (const sym of refs) {
    for (const t of dict[sym] ?? []) {
      const other = refByUpper.get(String(t ?? '').trim().toUpperCase())
      if (other && other !== sym) find.union(sym, other)
    }
  }
  // 碰撞枚举：对每条词条 L 枚举其长度 ≥2 的真子串 T（子串必短于 L，故 O(Σ|L|²) 且只算一次）
  const shadows = new Map()
  for (const [L, lOwners] of owners) {
    for (let i = 0; i < L.length; i++) {
      for (let j = i + 2; j <= L.length; j++) {
        if (j - i === L.length) continue // T === L，不是真子串
        const T = L.slice(i, j)
        const tOwners = owners.get(T)
        if (!tOwners) continue
        if ([...tOwners].some((x) => lOwners.has(x))) continue // ① 同实体
        if ([...tOwners].some((x) => [...lOwners].some((y) => find(x) === find(y)))) continue // ② 同公司
        if (!shadows.has(T)) shadows.set(T, new Set())
        shadows.get(T).add(L)
      }
    }
  }
  const out = new Map()
  for (const T of [...shadows.keys()].sort()) {
    out.set(T, [...shadows.get(T)].sort((a, b) => b.length - a.length || a.localeCompare(b)))
  }
  return out
}

/** 装入模块缓存（构建期一次；供 buildDynamicEntityTerms / 单测直调）。 */
export function installCjkCollisionShadows(shadows) {
  CJK_COLLISION_SHADOWS.clear()
  for (const [term, list] of shadows ?? []) CJK_COLLISION_SHADOWS.set(term, list)
  return CJK_COLLISION_SHADOWS
}

/** termHit 的 CJK 影子词并集：手写排除表 ∪ 自动碰撞表（唯一收口，消费方零改动）。 */
function cjkTermShadows(term) {
  const manual = CJK_SUBSTRING_EXCLUDES[term]
  const auto = CJK_COLLISION_SHADOWS.get(term)
  if (!manual?.length) return auto
  if (!auto?.length) return manual
  return [...new Set([...manual, ...auto])]
}

// Discovery and attribution share alias and bare-code matching. Names take
// precedence so a cross-market code cannot override explicit company evidence.
function tickerEvidence(dict, sym, base, raw, lower) {
  const terms = (dict[sym] ?? []).filter(term => !isBlockedTerm(sym, term))
  const name = terms.some(term => termHit(term, raw, lower))
  const tickerOnly = !name && baseHit(base, raw, sym)
  return { matched: name || tickerOnly, tickerOnly, hasTerms: terms.length > 0 }
}

export function evidenceTickersWith(input = {}, dict, allSymbols) {
  const parts = [
    input.title,
    input.dek,
    input.query,
    input.queryEn,
    input.summary,
    ...(input.events ?? []).flatMap((e) => [e?.title, e?.summary]),
  ]
  const raw = parts.filter(Boolean).join(' ')
  if (!raw) return []
  const lower = raw.toLowerCase()
  const out = []
  const usedBases = new Set()
  for (const sym of allSymbols ?? Object.keys(dict)) {
    const base = sym.split('.')[0]
    // One listing per company: if "RIO.AX" already matched, don't also attach
    // its NYSE/London twins ("RIO", "RIO.L") on the same mention.
    if (usedBases.has(base)) continue
    if (tickerEvidence(dict, sym, base, raw, lower).matched) {
      out.push(sym)
      usedBases.add(base)
    }
    if (out.length >= 10) break
  }
  return out
}

// Shared by stock attribution and management statement filtering.
export function firstOtherCompanyEvidence(dict, ownSym, text, commodityRefs, ownTerms = null) {
  const ownUpper = String(ownSym ?? '').toUpperCase()
  for (const sym of Object.keys(dict ?? {})) {
    if (sym.toUpperCase() === ownUpper) continue
    if (Object.prototype.hasOwnProperty.call(COMMODITY_ENTITY_TERMS, sym)) continue
    if (commodityRefs?.has(sym)) continue
    // Management filtering excludes other listings of the same company.
    if (ownTerms) {
      const terms = dict[sym] ?? []
      if (!terms.length || terms.some(t => ownTerms.has(String(t).toLowerCase()))) continue
    }
    if (linkVerdict(dict, sym, text) === 'evidence') return sym
  }
  return null
}

// 事件↔实体链接的写入裁决（唯一入口，写路径与重建脚本同口径）：
//   'evidence'   —— 文本命中该实体的名称/别名/代码（≥3 字符词边界），确定可信
//   'unverified' —— 字典里没有任何可用名称，无法验证（暂信 LLM，doctor 持续观测）
//   'reject'     —— 有名称可验证但文本未命中（LLM 误标高发，如 F←法拉第未来），拒绝
// opts.title：商品实体（COMMODITY_ENTITY_TERMS 键）的证据 span 只认标题——高频短词的
// 摘要/正文命中不算证据。调用方（writeEvent / rebuild / doctor / 回填脚本）一律传事件标题。
export function linkVerdict(dict, sym, text, opts = {}) {
  const isCommodity = Object.prototype.hasOwnProperty.call(COMMODITY_ENTITY_TERMS, sym)
  const raw = String(isCommodity ? (opts.title ?? '') : (text ?? ''))
  const { matched, tickerOnly, hasTerms } = tickerEvidence(dict, sym, sym.split('.')[0], raw, raw.toLowerCase())
  if (!matched) return hasTerms ? 'reject' : 'unverified'

  // 场所降级闸：披露语境里的场所提及是「通道」不是「主体」→ reject（历史行不动）。
  // opts.venueGuard === false 可关（预留：未来若需对场所自身公告单独放行）。
  if (opts.venueGuard !== false && venueContextReject(dict, sym, raw)) {
    LINK_VENUE_STATS.venueContextRejected++
    if (opts.stats) opts.stats.venueRejected = (opts.stats.venueRejected ?? 0) + 1
    return 'reject'
  }
  // 跨市场裸代码污染闸：只有裸代码命中（无公司名词条）且文本通篇是
  // 别国市场语境时拒绝——治 SMR.AX 挂美股 NuScale 新闻这类污染。opts.crossMarketGuard === false 可关。
  if (opts.crossMarketGuard !== false && tickerOnly && crossMarketBareTickerReject(sym, raw)) {
    LINK_CROSS_MARKET_STATS.crossMarketRejected++
    if (opts.stats) opts.stats.crossMarketRejected = (opts.stats.crossMarketRejected ?? 0) + 1
    return 'reject'
  }
  return 'evidence'
}

// ASCII terms use word-boundary matching so "amd" doesn't hit "AMDA" and
// "arm" doesn't hit "army"; CJK terms fall back to substring (\b is a no-op
// around CJK characters).
export function termHit(term, raw, lower) {
  if (/^[\x20-\x7e]+$/.test(term)) return new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i').test(raw)
  // CJK 子串碎片否决（唯一收口点，所有消费方——linkVerdict/evidenceTickers/C6 主语消解/
  // 商品标题预检——同口径生效）：影子词 = 手写排除表 CJK_SUBSTRING_EXCLUDES（
  // 影子词非实体术语）∪ 自动碰撞表 CJK_COLLISION_SHADOWS（影子词是别的公司的实体名）。
  const shadows = cjkTermShadows(term)
  if (shadows?.length) return cjkAliasSpanGuard(term, raw, shadows)
  return lower.includes(term.toLowerCase())
}

/** 商品标题 span 证据：标题是否命中该商品实体的任一名词（回填脚本的挂载预检，与 linkVerdict 同口径）。 */
export function commodityTitleEvidence(sym, title) {
  const terms = COMMODITY_ENTITY_TERMS[sym] ?? []
  const raw = String(title ?? '')
  const lower = raw.toLowerCase()
  return terms.some((term) => termHit(term, raw, lower))
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ── 动态↔个股唯一性连接（主链路）───────────────────────────────────────
// 连接锚从 ticker 改为「LLM 生成时照抄的公司名（companies.name）→ normalizeEntity 精确查表」。
// ticker 降级为可选注释（仅超短名走 ticker 通道时用）。索引键 = normalizeEntity(name/name_zh/
// alias)，与 buildDynamicEntityTerms 的证据词共用同一份剥后缀逻辑，杜绝「查表键 ≠ 证据键」漂移。

// 超短键判定：normalize 后 ASCII 字母数字 ≤2，或 CJK 恰好 1 字。这类键词表级误命中
// （单字母 "F" 命中 F-35、单字中文名太泛），不进 name 索引，改走 ticker 通道。
export function isShortEntityKey(key) {
  if (typeof key !== 'string') return true
  const compact = key.replace(/[\s\p{P}\p{S}]+/gu, '')
  if (!compact) return true
  if (hasCjk(compact)) return compact.length === 1
  return compact.replace(/[^a-z0-9]/g, '').length <= 2
}

// name 精确索引：每个实体贡献 normalizeEntity(name)、normalizeEntity(name_zh)、aliases 逐条
// normalize 得到的键 → ref（company 的 ref == ticker）。超短键不入索引。
// 值存数组：同名多实体（BRK.A/BRK.B 都叫 Berkshire）时 resolveCompany 返回歧义标记。
export function buildNameIndex(entityRows = []) {
  const index = new Map()
  for (const row of entityRows ?? []) {
    const ref = row?.ticker || row?.ref
    if (!ref) continue
    let aliases = []
    try { aliases = typeof row.aliases === 'string' ? JSON.parse(row.aliases) : (Array.isArray(row.aliases) ? row.aliases : []) } catch { aliases = [] }
    const names = [row.name, row.name_zh, ...aliases]
    for (const n of names) {
      const key = normalizeEntity(n)
      if (!key || isShortEntityKey(key)) continue
      const bucket = index.get(key)
      if (!bucket) index.set(key, [ref])
      else if (!bucket.includes(ref)) bucket.push(ref)
    }
  }
  return index
}

// 精确查表：normalizeEntity(name) 唯一命中 → ref；多 ref → { ambiguous:true, refs:[...] }；未命中 → null。
export function resolveCompany(nameIndex, name) {
  const key = normalizeEntity(name)
  if (!key) return null
  const refs = nameIndex?.get(key)
  if (!refs?.length) return null
  if (refs.length > 1) return { ambiguous: true, refs: [...refs] }
  return refs[0]
}

// ticker base → ref 的唯一映射（超短 name 走 ticker 通道时用）。base = ticker 去交易所后缀
// （BHP.AX→BHP、2142.HK→2142）。多实体共享同一 base（BRK.A/BRK.B）时不算唯一，剔除。
export function buildTickerBaseIndex(entityRows = []) {
  const index = new Map()
  const ambiguous = new Set()
  for (const row of entityRows ?? []) {
    const ref = row?.ticker || row?.ref
    if (!ref) continue
    const base = String(ref).split('.')[0].toUpperCase()
    if (!base) continue
    if (index.has(base)) {
      if (index.get(base) !== ref) { ambiguous.add(base); index.delete(base) }
    } else if (!ambiguous.has(base)) {
      index.set(base, ref)
    }
  }
  return index
}
