// 宏观指数故事注册表（单一事实来源）：7 个宏观故事（4 指数 + 1 美元指数 + 2 宏观政策）的
// 专题 story 定义 + Yahoo 行情锚（价格预测生成/裁决旁路用，不进 story 字段——价格进 story
// 会触发 storySignature 回传循环，stock_market 同款红线）+ 种子事件（建库锚点）。
//

//   - 纳指/标普合并为一个美股宏观故事（事件源重叠严重）→ IDX-US
//   - MACRO-CN / MACRO-FED 无单一价格锚 → 不出价格预测（priceSymbol: null，只出事件预测）
//   - 指数价格预测三档 horizon：5 / 65 / 130 交易日（常量在 limits.mjs forecast.indexPriceHorizons）
//   - 8 故事每 12h 一轮 sweep（LIMITS.cron.macroSweepSeconds），GDELT + Google/Bing RSS，不加新源
//
// 种子事件纪律：只写大盘级事件（政策/资金/指数成分股重大变动），个股级事件留给 sweep；
// 日期/事实与站内既有种子同源（SPOT-SOY/SPOT-REE 种子、macro-calendar.mjs FOMC/CPI 种子表）。
// 种子仅作建库锚点文档——ensureMacroStories 建库时 events 为空（commodity 同款），
// 历史回填由首轮 sweep（lastRefreshed=0 立即到期）按 query 检索完成，不注入种子。
//
// 规则：本模块只允许服务端/脚本 import（依赖 taxonomy 纯数据模块，均为服务端域）；
// 前端禁 import（如未来前端需要请另行拆纯数据子集）。
import { TAXONOMY } from '../process/taxonomy.mjs'

/** 宏观故事 id 前缀集合（判定用；与 relatedStoriesForForecast 过滤、账本分桶、裁决路由同源）。 */
export const MACRO_STORY_PREFIXES = ['IDX-', 'MACRO-']

/** 是否为宏观指数故事 id（纯函数，服务端各模块共享口径）。 */
export function isMacroIndexStoryId(id) {
  return typeof id === 'string' && MACRO_STORY_PREFIXES.some((p) => id.startsWith(p))
}

export const MACRO_INDEX_STORIES = [
  {
    id: 'IDX-HSI',
    priceSymbol: '^HSI', // Yahoo 指数日线（价格预测基期价 + 裁决真值，不落库不落 story）
    priceName: '恒生指数',
    story: {
      title: '恒指：港股大盘动态',
      dek: '恒生指数的完整事件时间线：政策、外资流向与港股大盘动态。',
      tags: ['markets.index', 'markets'],
      query: '恒生指数 港股 南向资金',
      queryEn: 'Hang Seng Hong Kong stocks',
      startedAt: '2026-06-15',
    },
    // 种子与 SPOT-REE 种子同源（《矿产资源法实施条例》施行，港股资源板块联动）。
    seeds: [
      {
        date: '2026-06-15',
        title: '《矿产资源法实施条例》施行，港股资源板块联动',
        summary: '新修订的实施条例正式施行，36 种关键矿产纳入国家战略目录；港股资源板块（稀土/有色）受战略矿产监管框架预期提振。',
      },
    ],
  },
  {
    id: 'IDX-SSE',
    priceSymbol: '000001.SS',
    priceName: '上证指数',
    story: {
      title: '上证：A股大盘动态',
      dek: '上证综指的完整事件时间线：政策、资金面与 A 股大盘动态。',
      tags: ['markets.index', 'markets'],
      query: '上证指数 A股 沪指',
      queryEn: 'Shanghai Composite China stocks',
      startedAt: '2026-06-15',
    },
    // 种子与 SPOT-REE 种子同源（同法规施行，A股资源板块联动）。
    seeds: [
      {
        date: '2026-06-15',
        title: '《矿产资源法实施条例》施行，A股资源板块联动',
        summary: '新修订的实施条例正式施行，36 种关键矿产纳入国家战略目录；A股稀土/有色板块受战略矿产监管框架预期提振。',
      },
    ],
  },
  {
    id: 'IDX-CSI300',
    priceSymbol: '000300.SS',
    // Yahoo 对 000300.SS 无历史（实测全range只回1根bar）——
    // 裁决/基期价走 EODHD 指数日线（实测 CSI300.INDX 5262 bar）；生成侧行情快照
    // 仍走 fetchIndexQuotes（指数条，60s缓存）。
    eodhdSymbol: 'CSI300.INDX',
    priceName: '沪深300',
    story: {
      title: '沪深300：蓝筹大盘动态',
      dek: '沪深300 指数的完整事件时间线：蓝筹权重、机构资金与政策催化。',
      tags: ['markets.index', 'markets'],
      query: '沪深300 蓝筹',
      queryEn: 'CSI 300',
      startedAt: '2026-06-15',
    },
    // 种子与 IDX-SSE 同源（沪深300 是上证大盘子集，蓝筹联动）。
    seeds: [
      {
        date: '2026-06-15',
        title: '《矿产资源法实施条例》施行，蓝筹资源权重股联动',
        summary: '新修订的实施条例正式施行；沪深300 中稀土/有色/能源权重股受战略矿产监管框架预期提振。',
      },
    ],
  },
  {
    id: 'IDX-US',
    priceSymbol: '^IXIC', // 纳指为主锚（^GSPC 副锚：价格预测生成时与 ^IXIC 同查、裁决以主锚为准）
    priceName: '纳斯达克综合',
    story: {
      title: '美股：纳指与标普大盘动态',
      dek: '纳指与标普 500 的完整事件时间线：美联储政策、科技股与美股大盘动态。',
      tags: ['markets.index', 'markets'],
      query: '纳斯达克 标普500 美股',
      queryEn: 'Nasdaq S&P 500 US stocks',
      startedAt: '2026-06-15',
    },
    // 种子与 macro-calendar.mjs FOMC 种子表同源（决议，会议6/16-17）。
    seeds: [
      {
        date: '2026-06-17',
        title: '美联储 6 月利率决议落地（FOMC）',
        summary: '美联储 6 月 FOMC 会议（6/16-17）结束并公布利率决议，美股大盘对政策路径定价。',
      },
    ],
  },
  {
    id: 'IDX-DXY',
    priceSymbol: 'DX-Y.NYB',
    priceName: '美元指数',
    story: {
      title: '美元指数：美联储政策与美元走势',
      dek: '美元指数（DXY）的完整事件时间线：美联储政策、非美货币与避险资金流。',
      tags: ['markets.index', 'finance.macro'],
      query: '美元指数 美联储',
      queryEn: 'dollar index DXY Fed',
      startedAt: '2026-06-15',
    },
    // 种子与 macro-calendar.mjs FOMC 种子表同源。
    seeds: [
      {
        date: '2026-06-17',
        title: '美联储 6 月利率决议落地，美元指数重新定价',
        summary: '美联储 6 月 FOMC 会议（6/16-17）公布利率决议，美元指数随政策路径预期重定价。',
      },
    ],
  },
  // ── 汇率与利率内容源（宏观内容补强）────────────────────────────
  // 起因：命中率诊断结论是「模型与读者都看不见分母端」——这轮下跌的第一性变量是贴现率
  // 冲击（9/16 加息、10y 破 5%、美元破 100），而站点此前**利率零数据源**、汇率只有跑马灯
  // 报价（无日线、无专题、未进预测）。三条序列走 Yahoo chart v8（免费无 key，实测 5 年日线
  // 齐全），与 IDX-DXY 同款「注册表 → 专题 + 三档价格预测」机制。
  // 符号实证：^TNX=美债10年收益率（值即百分数，如 4.963）；
  //   JPY=X=美元兑日元（1300 根日线）；CNY=X=美元兑人民币（263 根日线）。
  //   ⚠ 离岸 CNH=X 日线接口只回 1 根 bar（1y/6mo/3mo 相同）→ 用 CNY=X 并在 dek 注明「在岸」。
  {
    id: 'IDX-US10Y',
    priceSymbol: '^TNX',
    priceName: '美债10年收益率',
    story: {
      title: '美债10年：利率与贴现率',
      dek: '美债 10 年期收益率的完整事件时间线：美联储政策路径、通胀数据与全球久期资产的定价分母。',
      tags: ['markets.index', 'finance.macro'],
      query: '美债收益率 10年期 美联储',
      queryEn: 'US 10-year treasury yield Fed',
      startedAt: '2026-06-15',
    },
    seeds: [
      {
        date: '2026-09-16',
        title: '美联储加息 25bp，10 年期美债收益率站上 5%',
        summary: 'FOMC 以 12-0 加息 25bp 并释放进一步紧缩信号，10 年期美债收益率升破 5%（2007 年以来最高），全球风险资产分母端重定价。',
      },
    ],
  },
  {
    id: 'IDX-USDCNY',
    priceSymbol: 'CNY=X',
    priceName: '美元兑人民币（在岸）',
    story: {
      title: '人民币：美元兑人民币与中间价',
      dek: '美元兑人民币（在岸）的完整事件时间线：中美利差、中间价与跨境资金流（离岸 CNH 无免费日线，价格锚用在岸）。',
      tags: ['markets.index', 'finance.macro'],
      query: '人民币汇率 美元兑人民币 中间价',
      queryEn: 'USD CNY offshore yuan',
      startedAt: '2026-06-15',
    },
    seeds: [
      {
        date: '2026-09-18',
        title: '在岸、离岸人民币双双升破 6.7',
        summary: '人民币升至四年来最高，市场关注中美利差收窄与跨境资金流向对港股/中概的传导。',
      },
    ],
  },
  {
    id: 'IDX-USDJPY',
    priceSymbol: 'JPY=X',
    priceName: '美元兑日元',
    story: {
      title: '日元：美元兑日元与套息交易',
      dek: '美元兑日元的完整事件时间线：日本央行政策、美日利差与全球套息交易（carry trade）的开关。',
      tags: ['markets.index', 'finance.macro'],
      query: '日元汇率 日本央行 套息交易',
      queryEn: 'USD JPY yen carry trade BOJ',
      startedAt: '2026-06-15',
    },
    seeds: [
      {
        date: '2026-09-18',
        title: '日本央行加息 25bp，日元走弱',
        summary: '日本央行加息 25bp（2 票反对），日元不升反贬——市场解读为「利差仍在、套息延续」，全球风险偏好随之回补。',
      },
    ],
  },
  // ── 指数谱系补强（港股信息补强）─────────────────────────────────
  // 起因：第三方研报用 HSI/HSTECH/HSCEI/HSHKBIO 四个指数讲这轮「深蹲反弹」，而站点只有
  // 恒指一个——「恒生科技自低点跑赢大盘」「生物科技单日 +5.06%」这类板块级信号我们只能靠
  // 自算板块中位数近似。四条新登记的价格锚全部走 EODHD 指数日线（**本站已订阅**，实测
  // 取数并与研报数字逐位对齐：HSTECH 4438.21 / HSCE 8362.60 / HSI 25087.75）。
  // ⚠ Yahoo 侧无 ^HSTECH / ^VHSI 日线（实测无数据），故 priceSymbol 仅作展示名兜底、
  //   真值一律走 eodhdSymbol（与 IDX-CSI300 同款路由）。
  {
    id: 'IDX-HSTECH',
    priceSymbol: '^HSTECH',
    eodhdSymbol: 'HSTECH.INDX', // Yahoo 无 ^HSTECH 日线（实测），真值走 EODHD
    priceName: '恒生科技指数',
    story: {
      title: '恒生科技：港股科技与互联网',
      dek: '恒生科技指数的完整事件时间线：互联网平台、AI 算力与大模型商业化的定价动态。',
      tags: ['markets.index', 'tech'],
      query: '恒生科技指数 港股 互联网',
      queryEn: 'Hang Seng TECH index Hong Kong tech',
      startedAt: '2026-06-15',
    },
    seeds: [
      {
        date: '2026-09-22',
        title: '杭州云栖大会开幕，恒生科技权重互联网股集体走强',
        summary: '云栖大会公布覆盖 AI 芯片/云基础设施/大模型/智能体应用的全栈架构与 AI 基建扩建目标，港股科技权重股放量拉升，恒生科技指数领涨大盘。',
      },
    ],
  },
  {
    id: 'IDX-HSCEI',
    priceSymbol: '^HSCE',
    eodhdSymbol: 'HSCE.INDX', // Yahoo ^HSCE 日线残缺（实测最新收盘为 null）
    priceName: '恒生中国企业指数',
    story: {
      title: '国企指数：中资蓝筹与红利',
      dek: '恒生中国企业指数的完整事件时间线：内房、红利蓝筹与中资金融的估值修复动态。',
      tags: ['markets.index', 'markets'],
      query: '恒生中国企业指数 国企指数 内房',
      queryEn: 'Hang Seng China Enterprises index HSCEI',
      startedAt: '2026-06-15',
    },
    seeds: [
      {
        date: '2026-09-21',
        title: '内房股集体反弹，国企指数深度回踩后企稳',
        summary: '住建部存量房定调叠加空头回补，融创中国、万科企业等内房权重单日大涨，带动恒生中国企业指数自 9/17 低点回升。',
      },
    ],
  },
  {
    id: 'IDX-HXC',
    priceSymbol: '^HXC',
    eodhdSymbol: 'HXC.INDX', // 中概股金龙指数：Yahoo 仅 1 根 bar（实测），走 EODHD
    priceName: '纳斯达克中国金龙指数',
    story: {
      title: '中概金龙：美股中概与地缘风险溢价',
      dek: '纳斯达克中国金龙指数的完整事件时间线：中美经贸、审计监管与中概股资金流（外资对离岸中国资产的风险溢价）。',
      tags: ['markets.index', 'finance.macro'],
      query: '中概股 金龙指数 中美',
      queryEn: 'Nasdaq Golden Dragon China index',
      startedAt: '2026-06-15',
    },
    seeds: [
      {
        date: '2026-09-20',
        title: '中美经贸团队在纽约重启磋商',
        summary: '新一轮中美经贸磋商重启，市场对高层会晤达成阶段性共识存在预期，中概股「地缘不确定性折价」边际收敛。',
      },
    ],
  },
  {
    id: 'IDX-VHSI',
    priceSymbol: '^VHSI',
    eodhdSymbol: 'VHSI.INDX', // 恒指波指：Yahoo 无数据（实测），走 EODHD
    priceName: '恒指波动率指数',
    story: {
      title: '恒指波指：港股波动率与避险情绪',
      dek: '恒指波动率指数（VHSI，港股「恐慌指数」）的完整事件时间线：避险情绪、沽空压力与衍生品对冲成本的度量。',
      tags: ['markets.index', 'finance.macro'],
      query: '恒指波指 VHSI 波动率 避险',
      queryEn: 'HSI volatility index VHSI',
      startedAt: '2026-06-15',
    },
    seeds: [
      {
        date: '2026-09-17',
        title: '美联储加息落地前避险情绪见顶，恒指波指冲高',
        summary: '议息决议前夕港股沽空比率升至 20% 以上、波指同步冲高；决议落地后随空头回补回落。',
      },
    ],
  },
  {
    id: 'MACRO-CN',
    priceSymbol: null, // 无单一价格锚——不出价格预测（没有可裁决的价格序列，出价格预测违反「有据才出预测」）
    priceName: null,
    story: {
      title: '中国宏观：货币政策与数据日历',
      dek: '中国宏观政策的完整事件时间线：央行操作、LPR/降准、社融、CPI/PMI 数据与政策信号。',
      tags: ['finance.macro', 'markets'],
      query: '央行 降准 降息 LPR 社融',
      queryEn: 'PBOC China macro',
      startedAt: '2026-06-15',
    },
    // 种子与 SPOT-SOY 种子同源（中国暂停采购美国大豆——中美贸易宏观事件）。
    seeds: [
      {
        date: '2026-04-10',
        title: '中国暂停采购美国大豆，贸易战重塑进口格局',
        summary: '关税战升级下中国买家暂停采购美国大豆，进口转向巴西等南美来源——中美经贸关系成为宏观政策主线。',
      },
    ],
  },
  {
    id: 'MACRO-FED',
    priceSymbol: null, // 政策日历驱动、无价格序列（同 MACRO-CN，不出价格预测）
    priceName: null,
    story: {
      title: '美联储：利率路径与政策日历',
      dek: '美联储政策完整事件时间线：FOMC 决议、点阵图、CPI 数据与利率路径预期。',
      tags: ['finance.macro', 'markets'],
      query: '美联储 加息 降息 点阵图',
      queryEn: 'Fed rate cut hike FOMC',
      startedAt: '2026-06-15',
    },
    // 种子与 macro-calendar.mjs FOMC 种子表同源。
    seeds: [
      {
        date: '2026-06-17',
        title: '美联储 6 月利率决议落地（FOMC）',
        summary: '美联储 6 月 FOMC 会议（6/16-17）结束并公布利率决议，市场聚焦点阵图与后续路径。',
      },
    ],
  },
]

const byId = new Map(MACRO_INDEX_STORIES.map((e) => [e.id, e]))

/** 按故事 id（如 'IDX-HSI'）取注册表条目；未收录返回 null。 */
export function macroEntryFor(id) {
  return byId.get(String(id ?? '')) ?? null
}

/**
 * 构造宏观故事 story（与 makeCommodityStory 同款口径）：
 * kind='topic'、id 注册表固定、status active、marketPrimary=true、events 空 +
 * lastRefreshed=0（cron 选题见「到期」立即 sweep，12h 节奏由 refreshSecondsForServer
 * 的 macro 分支固定）。tickers 初始为空——sweep 时 applySweepResult 的
 * mergeTickersServer 累积关联个股。priceSymbol 不进 story 任何字段（红线：
 * 指数价格不进 story 视图，裁决/生成走注册表旁路）。
 */
export function makeMacroStory(entry, { urgency = 3, updatedByAgent = 'macro-story-ensure' } = {}) {
  const s = entry?.story ?? {}
  const story = {
    id: entry?.id,
    kind: 'topic',
    title: s.title ?? entry?.id,
    dek: s.dek ?? `${entry?.id} 的完整事件时间线。`,
    status: 'active',
    urgency,
    tags: (Array.isArray(s.tags) ? s.tags : ['markets.index']).filter((t) => TAXONOMY.includes(t)),
    query: s.query ?? '',
    queryEn: s.queryEn ?? null,
    tickers: [],
    marketPrimary: true,
    startedAt: s.startedAt ?? null,
    events: [],
    lastRefreshed: 0,
    nextRefreshIn: 0,
    updatedByAgent,
  }
  return story
}
