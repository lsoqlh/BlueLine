// 商品品种注册表（单一事实来源）：品种元数据 + 专题 story 定义 + 历史种子事件。
// backend 岗从 scripts/backfill-commodity-history.mjs 抽出（原地保留会因该脚本
// 顶层副作用无法被 index.mjs/一次性脚本 import），三处共享：
//   - scripts/backfill-commodity-history.mjs（实体 + 专题 + 历史回填）
//   - scripts/ensure-commodity-stories.mjs（一次性补建缺失商品专题）
//   - server/index.mjs cron 每日维护 ensureCommodityStories（防复发：商品实体有实体无专题）
// 准入标准 = 事件密度（ROADMAP）。story 块与既有商品专题（SB/REE/CU/LI/OIL，
// 历史 discover 所建）同款口径：id=commodity-{ref}、kind='topic'、tags/query/startedAt。
// 规则：本模块只允许服务端/脚本 import（依赖 ticker-entities/taxonomy 纯数据模块，均为
// 服务端域）；前端禁 import（index.mjs 不在前端构建图，如未来前端需要请另行拆纯数据子集）。
import { COMMODITY_ENTITY_TERMS } from '../process/ticker-entities.mjs'
import { TAXONOMY } from '../process/taxonomy.mjs'

export const COMMODITIES = [
  {
    ref: 'SPOT-SB',
    nameZh: '锑',
    nameEn: 'Antimony',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-SB'],
    // spec = 该品种「主报价序列」的语义注记（旁路元数据，零行为变化）。口径：描述
    // commodity_market kind='spot-daily' 主序列实际承载的那条报价（/api/spot 同款），
    // 无主序列时描述其唯一价格源（如 POTASH 的 Pink Sheet 月频）。全部字段以
    // 本仓库可考事实为准（quotes.mjs 源注册表/注释、DB 实测 series 单位）——无可考
    // 规格一律 null，禁止脑补（如动力煤热值/产地/长协口径仓库内均无值）。
    spec: {
      unit: '元/吨',
      grade: '1#锑',
      basis: '长江有色现货（长江综合市场均价）',
      currency: 'CNY',
      note: '同源另有「三氧化二锑 99.8%」报价，未作主序列',
    },
    gdeltQueries: ['antimony', '锑'],
    // CDX 实测：antimony.ccmn.cn / sb.ccmn.cn 无快照；内容在
    // www.ccmn.cn/xiaojinshu/antimony/（频道）+ xiaojinshunews/（新闻列表，标题含"锑"）
    wayback: [
      { urlPrefix: 'www.ccmn.cn/xiaojinshu/antimony' },
      { urlPrefix: 'www.ccmn.cn/xiaojinshu/xiaojinshunews' },
    ],
    wikiPages: { en: 'Antimony', zh: '锑' },
    story: {
      id: 'commodity-SPOT-SB',
      title: '锑：供给与出口管制',
      dek: '战略小金属锑的完整事件时间线：出口管制、价格异动、矿山扰动与政策信号。',
      tags: ['markets.resources', 'trade'],
      query: '锑 出口管制 价格',
      queryEn: 'antimony export controls price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-08-15',
        title: '中国宣布对锑实施出口管制，9 月 15 日起施行',
        summary: '商务部、海关总署公告对锑相关物项实施出口管制，自 2024 年 9 月 15 日起施行；锑是全球关键战略金属，管制推动海外锑价进入高位。',
      },
    ],
  },
  {
    ref: 'SPOT-REE',
    nameZh: '稀土',
    nameEn: 'Rare-earth element',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-REE'],
    spec: {
      unit: '元/吨',
      grade: null,
      basis: '长江有色现货·氧化钕（稀土代表报价）',
      currency: 'CNY',
      note: '氧化镝/金属镨同源报价；品种间价差大，不混线',
    },
    gdeltQueries: ['rare earths', '稀土'],
    wayback: [], // CDX 实测 ccmn 无稀土专属路径（xitu/rareearth/nd 均空）——T2 跳过不阻塞（降级声明）
    wikiPages: { en: 'Rare-earth element', zh: '稀土' },
    story: {
      id: 'commodity-SPOT-REE',
      title: '稀土：出口管制与磁材供应链',
      dek: '稀土（镨钕/镝）的完整事件时间线：出口管制、价格周期、矿山与磁材供应链动态。',
      tags: ['markets.resources', 'trade'],
      query: '稀土 出口管制 价格',
      queryEn: 'rare earths export controls price',
      startedAt: '2026-06-15',
    },
    seeds: [
      {
        date: '2026-06-15',
        title: '《矿产资源法实施条例》施行，36 种关键矿产纳入国家战略目录',
        summary: '新修订的实施条例正式施行，36 种关键矿产纳入国家战略目录，稀土等战略矿产的开发、储备与出口监管框架进一步成形。',
      },
      {
        date: '2026-07-24',
        title: '中国对欧洲实施稀土定向出口管制',
        summary: '针对欧洲的稀土定向出口管制落地，稀土供应链地缘博弈升级；同期氧化镝等磁材原料价格升至历史高位。',
      },
    ],
  },
  // ── Phase 0 产业链边所需品种（锂/铜/原油）：只回填历史 + 实体，供 forecastStoryEvents 的上游注入有据可查 ──
  {
    ref: 'SPOT-LI',
    nameZh: '锂',
    nameEn: 'Lithium',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-LI'],
    spec: {
      unit: '元/吨',
      grade: '电池级碳酸锂 99.5%',
      basis: '长江有色现货（电池级碳酸锂）',
      currency: 'CNY',
      note: '金属锂（约 100 万元/吨）刻意不混线',
    },
    gdeltQueries: ['lithium mine supply', 'lithium carbonate price', '锂矿 减产', '碳酸锂 价格'],
    wayback: [], // ccmn 无锂专属路径，T2 跳过（与稀土同降级）
    wikiPages: { en: 'Lithium', zh: '锂' },
    story: {
      id: 'commodity-SPOT-LI',
      title: '锂：价格周期与供给格局',
      dek: '锂（碳酸锂/氢氧化锂）的完整事件时间线：价格周期、矿山减产、盐湖扩产与电池需求。',
      tags: ['markets.resources', 'energy'],
      query: '锂 碳酸锂 价格',
      queryEn: 'lithium carbonate price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-08-15',
        title: '碳酸锂价格进入下行周期，澳矿多项目减产',
        summary: '碳酸锂价格自高位回落，澳洲多个锂矿项目宣布减产/停产，供给出清进行时。',
      },
    ],
  },
  {
    ref: 'SPOT-CU',
    nameZh: '铜',
    nameEn: 'Copper',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-CU'],
    spec: {
      unit: '元/吨',
      grade: '1#铜',
      basis: '长江有色现货（长江综合市场均价）',
      currency: 'CNY',
      note: 'Pink Sheet 月频另为 $/mt（Copper）',
    },
    gdeltQueries: ['copper mine supply', 'copper price', '铜矿 铜价'],
    wayback: [],
    wikiPages: { en: 'Copper', zh: '铜' },
    story: {
      id: 'commodity-SPOT-CU',
      title: '铜：供给扰动与绿色需求',
      dek: '铜的完整事件时间线：矿山罢工、品位下降、冶炼产能与电网/新能源需求。',
      tags: ['markets.resources', 'manufacturing'],
      query: '铜 铜价 铜矿',
      queryEn: 'copper price mine',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-08-15',
        title: '全球铜矿供给扰动频发，精矿加工费持续走低',
        summary: '智利/秘鲁等主产国铜矿罢工与品位下降，铜精矿加工费（TC）跌至低位，反映矿端供给紧张。',
      },
    ],
  },
  {
    ref: 'SPOT-OIL',
    nameZh: '原油',
    nameEn: 'Crude oil',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-OIL'],
    spec: {
      unit: '美元/桶',
      grade: 'WTI',
      basis: 'WTI Cushing 现货（FRED）',
      currency: 'USD',
      note: '第二序列 Brent 现货（kind=spot-daily-brent）；Pink Sheet 月频为 $/bbl',
    },
    gdeltQueries: ['crude oil price brent', 'OPEC supply', '原油 油价 OPEC'],
    wayback: [],
    wikiPages: { en: 'Petroleum', zh: '石油' },
    story: {
      id: 'commodity-SPOT-OIL',
      title: '原油：地缘与供需博弈',
      dek: '原油的完整事件时间线：OPEC+ 减产、地缘冲突、红海航运扰动与供需平衡。',
      tags: ['energy', 'fuels'],
      query: '原油 油价 布伦特',
      queryEn: 'crude oil brent price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-08-15',
        title: 'OPEC+ 延续减产协议，地缘扰动推升油价波动',
        summary: 'OPEC+ 维持产量纪律，叠加中东/红海地缘扰动，国际油价进入高波动区间。',
      },
    ],
  },
  // ── 期货专题：18 个期货品种 + 3 个误建实体补建（SPOT-W/GA/GE）──
  {
    ref: 'SPOT-JM',
    nameZh: '焦煤',
    nameEn: 'Coking coal',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-JM'],
    spec: {
      unit: '元/吨',
      grade: '低硫主焦煤',
      basis: 'Mysteel 炼焦煤价格指数',
      currency: 'CNY',
      note: 'Pink Sheet 序列为澳煤 Coal, Australian（与 SPOT-THERMAL 同源同内容）；期货锚 nf_JM0',
    },
    gdeltQueries: ['coal', '焦煤'], // 英文用 'coal'（coking coal 在 mediastack 为 0 覆盖），焦煤词条仍负责标题挂载
    wayback: [],
    wikiPages: { en: 'Coking coal', zh: '焦煤' },
    story: {
      id: 'commodity-SPOT-JM',
      title: '焦煤：黑色系供给与安监博弈',
      dek: '焦煤（炼焦煤）的完整事件时间线：煤矿安监、进口格局、焦化利润与黑色系价格传导。',
      tags: ['energy', 'fuels'],
      query: '焦煤 价格 供给',
      queryEn: 'coking coal price supply',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-08-15',
        title: '山西煤矿安全生产整治推进，焦煤供给预期收紧',
        summary: '主产地煤矿安监趋严叠加事故扰动，炼焦煤供给端收缩预期反复主导期货行情波动。',
      },
    ],
  },
  {
    ref: 'SPOT-JT',
    nameZh: '焦炭',
    nameEn: 'Coke (fuel)',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-JT'],
    spec: {
      unit: '元/吨',
      grade: null,
      basis: '生意社基准价（焦炭）',
      currency: 'CNY',
      note: '期货锚 nf_J0；现货报价未标牌号',
    },
    gdeltQueries: ['coke', '焦炭'], // 'coke' 在 mediastack 有货；可乐语境由 NEGATIVE_TERMS 兜底
    wayback: [],
    wikiPages: { en: 'Coke (fuel)', zh: '焦炭' },
    story: {
      id: 'commodity-SPOT-JT',
      title: '焦炭：出口与焦化利润',
      dek: '焦炭的完整事件时间线：出口关税、焦化利润、环保限产与钢铁需求。',
      tags: ['energy', 'fuels'],
      query: '焦炭 出口 价格',
      queryEn: 'coke export price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-08-15',
        title: '焦炭出口量同比回升，焦化利润低位运行',
        summary: '出口窗口打开带动焦炭出口放量，但焦化利润受煤焦比价压制维持低位。',
      },
    ],
  },
  {
    ref: 'SPOT-IO',
    nameZh: '铁矿石',
    nameEn: 'Iron ore',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-IO'],
    spec: {
      unit: '元/吨',
      grade: '61% 铁品位（澳矿湿吨）',
      basis: '生意社基准价（铁矿石(澳)）',
      currency: 'CNY',
      note: 'Pink Sheet 月频为 $/dmtu（干吨度），与元/吨不同量纲；期货锚 nf_I0',
    },
    gdeltQueries: ['iron ore', '铁矿石'],
    wayback: [],
    wikiPages: { en: 'Iron ore', zh: '铁矿石' },
    story: {
      id: 'commodity-SPOT-IO',
      title: '铁矿石：矿端供给与黑色系定价',
      dek: '铁矿石的完整事件时间线：四大矿山发运、钢厂补库、价格周期与西芒杜等新矿投产。',
      tags: ['markets.resources', 'manufacturing'],
      query: '铁矿石 价格 发运',
      queryEn: 'iron ore price shipment',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-09-23',
        title: '铁矿石价格跌破 90 美元/吨，创近两年新低',
        summary: '海外矿山发运高企叠加国内钢厂需求疲软，铁矿石价格跌破 90 美元/吨，创 2022 年以来新低。',
      },
    ],
  },
  {
    ref: 'SPOT-RB',
    nameZh: '螺纹钢',
    nameEn: 'Rebar',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-RB'],
    spec: {
      unit: '元/吨',
      grade: null,
      basis: '生意社基准价（螺纹钢）',
      currency: 'CNY',
      note: '期货锚 nf_RB0；现货报价未标牌号（如 HRB400）',
    },
    gdeltQueries: ['steel', '螺纹钢'], // 英文用 'steel'（rebar 在 mediastack 仅 4 篇/月），富化 LLM 按螺纹钢口径否决
    wayback: [],
    wikiPages: { en: 'Rebar', zh: '螺纹钢' },
    story: {
      id: 'commodity-SPOT-RB',
      title: '螺纹钢：地产需求与供给政策',
      dek: '螺纹钢的完整事件时间线：地产开工、粗钢产量调控、新国标实施与成本支撑。',
      tags: ['markets.resources', 'manufacturing'],
      query: '螺纹钢 价格 需求',
      queryEn: 'rebar price demand',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-09-25',
        title: '螺纹钢新国标 GB 1499.2-2024 正式实施，转为强制性标准',
        summary: '热轧带肋钢筋新国标自 9 月 25 日起实施，由推荐性标准转为强制性标准，上期所同步修订交割细则。',
      },
    ],
  },
  {
    ref: 'SPOT-SI',
    nameZh: '工业硅',
    nameEn: 'Industrial silicon',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-SI'],
    spec: {
      unit: '元/吨',
      grade: null,
      basis: '生意社基准价（工业硅）',
      currency: 'CNY',
      note: '长江有色 553#/441# 硅仅列表展示、不喂主序列（防双口径混线）；期货锚 nf_SI0',
    },
    gdeltQueries: ['polysilicon', '多晶硅'], // 工业硅/industrial silicon 在 mediastack 近零覆盖，polysilicon/多晶硅 是实际有货的最近词
    wayback: [],
    wikiPages: { en: 'Silicon', zh: '工业硅' },
    story: {
      id: 'commodity-SPOT-SI',
      title: '工业硅：产能过剩与价格寻底',
      dek: '工业硅的完整事件时间线：多晶硅需求、云南丰水期开工、电价成本与产能出清。',
      tags: ['markets.resources', 'manufacturing'],
      query: '工业硅 价格 多晶硅',
      queryEn: 'industrial silicon polysilicon price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-08-15',
        title: '工业硅期货跌破万元关口，创上市以来新低',
        summary: '多晶硅需求走弱叠加丰水期西南复产，工业硅期货主力跌破 1 万元/吨，创广期所上市以来新低。',
      },
    ],
  },
  {
    ref: 'SPOT-ZN',
    nameZh: '锌',
    nameEn: 'Zinc',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-ZN'],
    spec: {
      unit: '元/吨',
      grade: '1#锌',
      basis: '长江有色现货（长江综合市场均价）',
      currency: 'CNY',
      note: '同源另有 0#锌报价（列表序 1# 胜出）；期货锚 nf_ZN0',
    },
    gdeltQueries: ['zinc', '锌价'],
    wayback: [],
    wikiPages: { en: 'Zinc', zh: '锌' },
    story: {
      id: 'commodity-SPOT-ZN',
      title: '锌：冶炼加工费崩跌与供给收缩',
      dek: '锌的完整事件时间线：精矿紧张、冶炼加工费崩跌、锌价冲高与需求修复。',
      tags: ['markets.resources', 'manufacturing'],
      query: '锌 锌价 加工费',
      queryEn: 'zinc price treatment charge',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2025-04-25',
        title: '锌冶炼加工费崩跌至历史低位，锌价升至两年多高位',
        summary: '精矿供给紧张导致冶炼加工费（TC）崩跌，冶炼厂减产预期推升锌价至两年多高位。',
      },
    ],
  },
  {
    ref: 'SPOT-AU',
    nameZh: '黄金',
    nameEn: 'Gold',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-AU'],
    spec: {
      unit: '元/克',
      grade: null,
      basis: '长江有色现货（黄金，主序列）',
      currency: 'CNY',
      note: '第二序列 LBMA 黄金 PM 定价（美元/盎司，kind=spot-daily-usd）；COMMODITY_SPOT_SOURCES 展示口径为 LBMA 美元/盎司，与主序列币种不一致（存量口径差，只记录不合并）',
    },
    gdeltQueries: ['gold price', '黄金 价格'],
    wayback: [],
    wikiPages: { en: 'Gold', zh: '黄金' },
    story: {
      id: 'commodity-SPOT-AU',
      title: '黄金：避险需求与央行购金',
      dek: '黄金的完整事件时间线：央行购金、地缘避险、美联储降息预期与金价纪录。',
      tags: ['markets.resources'],
      query: '黄金 金价 央行购金',
      queryEn: 'gold price central bank',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2025-04-22',
        title: '金价突破 3500 美元/盎司，避险与央行购金共振',
        summary: '地缘不确定性升温与全球央行持续购金共振，COMEX 黄金首次突破 3500 美元/盎司。',
      },
    ],
  },
  {
    ref: 'SPOT-AG',
    nameZh: '白银',
    nameEn: 'Silver',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-AG'],
    spec: {
      unit: '元/千克',
      grade: '1#白银',
      basis: '长江有色现货（1#白银，主序列）',
      currency: 'CNY',
      note: '第二序列 LBMA 白银（美元/盎司，kind=spot-daily-usd）；Pink Sheet 月频为 $/troy oz',
    },
    gdeltQueries: ['silver', '白银'],
    wayback: [],
    wikiPages: { en: 'Silver', zh: '白银' },
    story: {
      id: 'commodity-SPOT-AG',
      title: '白银：工业需求与贵金属共振',
      dek: '白银的完整事件时间线：光伏用银、金银比、库存去化与银价周期。',
      tags: ['markets.resources'],
      query: '白银 银价 光伏',
      queryEn: 'silver price industrial demand',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-10-18',
        title: '白银突破 35 美元/盎司，创 12 年新高',
        summary: '黄金连创新高带动白银补涨，叠加光伏等工业需求支撑，银价突破 35 美元/盎司，创 12 年新高。',
      },
    ],
  },
  {
    ref: 'SPOT-PT',
    nameZh: '铂金',
    nameEn: 'Platinum',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-PT'],
    spec: {
      unit: '美元/盎司',
      grade: null,
      basis: 'LBMA 铂金 PM 定价（伦敦定盘价）',
      currency: 'USD',
      note: '无人民币现货源，spot-daily 主序列即该序列',
    },
    gdeltQueries: ['platinum', '铂金'],
    wayback: [],
    wikiPages: { en: 'Platinum', zh: '铂' },
    story: {
      id: 'commodity-SPOT-PT',
      title: '铂金：供应缺口与氢能需求',
      dek: '铂金的完整事件时间线：南非供给、汽车催化剂需求、氢能前景与市场缺口。',
      tags: ['markets.resources'],
      query: '铂金 价格 供应缺口',
      queryEn: 'platinum price supply deficit',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2026-03-04',
        title: 'WPIC：2025 年铂金短缺 108 万盎司创纪录，2026 年预计连续第四年短缺',
        summary: '世界铂金投资协会报告称 2025 年铂金市场短缺 108 万盎司创 2013 年有统计以来最大，2026 年预计连续第四年短缺。',
      },
    ],
  },
  {
    ref: 'SPOT-PD',
    nameZh: '钯金',
    nameEn: 'Palladium',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-PD'],
    spec: {
      unit: '元/克',
      grade: null,
      basis: '长江有色现货（钯金，主序列）',
      currency: 'CNY',
      note: '第二序列 LBMA 钯金（美元/盎司，kind=spot-daily-usd）',
    },
    gdeltQueries: ['palladium', '钯金'],
    wayback: [],
    wikiPages: { en: 'Palladium', zh: '钯' },
    story: {
      id: 'commodity-SPOT-PD',
      title: '钯金：电动化冲击下的价格寻底',
      dek: '钯金的完整事件时间线：汽车催化剂需求萎缩、俄罗斯供给、回收替代与价格周期。',
      tags: ['markets.resources'],
      query: '钯金 价格 催化剂',
      queryEn: 'palladium price autocatalyst',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-02-14',
        title: '钯金跌破 1000 美元/盎司，电动化替代压制需求',
        summary: '电动车渗透削弱汽油车催化剂需求，钯金价格跌破 1000 美元/盎司，创多年新低。',
      },
    ],
  },
  {
    ref: 'SPOT-AL',
    nameZh: '铝',
    nameEn: 'Aluminium',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-AL'],
    spec: {
      unit: '元/吨',
      grade: 'A00',
      basis: '长江有色现货（长江综合市场均价）',
      currency: 'CNY',
      note: null,
    },
    gdeltQueries: ['aluminum', '铝价'], // 缓存键不含查询词（同语言同窗口共用槽位），每品种保持 1 英文+1 中文查询
    wayback: [],
    wikiPages: { en: 'Aluminium', zh: '铝' },
    story: {
      id: 'commodity-SPOT-AL',
      title: '铝：电解铝产能天花板与氧化铝扰动',
      dek: '铝的完整事件时间线：氧化铝价格、电解铝产能红线、云南电力与新能源需求。',
      tags: ['markets.resources', 'manufacturing'],
      query: '铝 电解铝 氧化铝',
      queryEn: 'aluminum alumina price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-12-30',
        title: '氧化铝价格创历史新高，电解铝成本承压',
        summary: '矿端扰动叠加冬储需求，氧化铝价格冲至历史高位，电解铝冶炼成本中枢显著上移。',
      },
    ],
  },
  {
    ref: 'SPOT-NG',
    nameZh: '天然气',
    nameEn: 'Natural gas',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-NG'],
    spec: {
      unit: '美元/MMBtu',
      grade: null,
      basis: 'Henry Hub 现货（FRED）',
      currency: 'USD',
      note: 'Pink Sheet 另有欧洲天然气（$/mmbtu）',
    },
    gdeltQueries: ['natural gas', '天然气'],
    wayback: [],
    wikiPages: { en: 'Natural gas', zh: '天然气' },
    story: {
      id: 'commodity-SPOT-NG',
      title: '天然气：欧洲库存与地缘断供',
      dek: '天然气的完整事件时间线：俄乌管道、欧洲库存、LNG 贸易与气价波动。',
      tags: ['energy', 'fuels'],
      query: '天然气 气价 LNG',
      queryEn: 'natural gas price lng',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2025-01-01',
        title: '俄乌天然气过境协议到期终止，欧洲气价跳涨',
        summary: '俄罗斯经乌克兰输欧天然气管道协议到期终止，欧洲 TTF 气价应声跳涨，库存去化加快。',
      },
    ],
  },
  {
    ref: 'SPOT-CORN',
    nameZh: '玉米',
    nameEn: 'Corn',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-CORN'],
    spec: {
      unit: '元/吨',
      grade: null,
      basis: '生意社基准价（玉米）',
      currency: 'CNY',
      note: 'Pink Sheet 月频为 $/mt（Maize）',
    },
    gdeltQueries: ['corn', '玉米'],
    wayback: [],
    wikiPages: { en: 'Maize', zh: '玉米' },
    story: {
      id: 'commodity-SPOT-CORN',
      title: '玉米：进口收缩与国内定价',
      dek: '玉米的完整事件时间线：进口配额、深加工需求、中储粮增储与价格企稳。',
      tags: ['agriculture.commodities'],
      query: '玉米 价格 进口',
      queryEn: 'corn price import',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2025-06-30',
        title: '上半年中国玉米进口大幅收缩，国内供需转向内循环',
        summary: '进口玉米到港量同比大降，国产玉米主导国内供给，深加工与饲料需求承接新增产量。',
      },
    ],
  },
  {
    ref: 'SPOT-SOY',
    nameZh: '大豆',
    nameEn: 'Soybean',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-SOY'],
    spec: {
      unit: '元/吨',
      grade: null,
      basis: '生意社基准价（大豆）',
      currency: 'CNY',
      note: 'Pink Sheet 月频为 $/mt（Soybeans）',
    },
    gdeltQueries: ['soybean', '大豆'],
    wayback: [],
    wikiPages: { en: 'Soybean', zh: '大豆' },
    story: {
      id: 'commodity-SPOT-SOY',
      title: '大豆：中美贸易与南美供给',
      dek: '大豆的完整事件时间线：中美关税、巴西丰产、压榨利润与豆粕需求。',
      tags: ['agriculture.commodities'],
      query: '大豆 豆粕 进口',
      queryEn: 'soybean price import',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2025-04-10',
        title: '中国暂停采购美国大豆，贸易战重塑进口格局',
        summary: '关税战升级下中国买家暂停采购美国大豆，进口转向巴西等南美来源。',
      },
    ],
  },
  {
    ref: 'SPOT-WH',
    nameZh: '小麦',
    nameEn: 'Wheat',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-WH'],
    spec: {
      unit: '美分/蒲式耳',
      grade: null,
      basis: 'CBOT 小麦期货主力（Yahoo）',
      currency: 'USD',
      note: '无免费日频现货源，以期货主力近似；Pink Sheet 月频为 $/mt（Wheat, US HRW）',
    },
    gdeltQueries: ['wheat', '小麦'],
    wayback: [],
    wikiPages: { en: 'Wheat', zh: '小麦' },
    story: {
      id: 'commodity-SPOT-WH',
      title: '小麦：黑海供给与天气升水',
      dek: '小麦的完整事件时间线：俄乌出口、俄罗斯减产、天气炒作与全球库存。',
      tags: ['agriculture.commodities'],
      query: '小麦 价格 俄罗斯',
      queryEn: 'wheat price russia',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2025-05-15',
        title: '俄罗斯小麦主产区霜冻，减产预期推升国际麦价',
        summary: '俄罗斯中部及伏尔加河流域春小麦遭霜冻损害，机构下调产量预测，国际小麦价格走高。',
      },
    ],
  },
  {
    ref: 'SPOT-SUGAR',
    nameZh: '白糖',
    nameEn: 'Sugar',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-SUGAR'],
    spec: {
      unit: '元/吨',
      grade: null,
      basis: '生意社基准价（白糖）',
      currency: 'CNY',
      note: 'Pink Sheet 月频为 $/kg（Sugar, world，原糖口径）',
    },
    gdeltQueries: ['sugar', '白糖'],
    wayback: [],
    wikiPages: { en: 'White sugar', zh: '白糖' },
    story: {
      id: 'commodity-SPOT-SUGAR',
      title: '白糖：巴西产情与内外价差',
      dek: '白糖的完整事件时间线：巴西压榨、印度出口政策、国内糖料面积与内外价差。',
      tags: ['agriculture.commodities'],
      query: '白糖 原糖 价格',
      queryEn: 'sugar price brazil',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-09-30',
        title: '巴西干旱减产，原糖价格冲高',
        summary: '巴西甘蔗主产区干旱影响产糖率，原糖期货价格冲高，郑糖跟随走强。',
      },
    ],
  },
  {
    ref: 'SPOT-COTTON',
    nameZh: '棉花',
    nameEn: 'Cotton',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-COTTON'],
    spec: {
      unit: '元/吨',
      grade: null,
      basis: '生意社基准价（棉花）',
      currency: 'CNY',
      note: 'Pink Sheet 月频为 $/kg（Cotton, A Index）',
    },
    gdeltQueries: ['cotton', '棉花'],
    wayback: [],
    wikiPages: { en: 'Cotton', zh: '棉花' },
    story: {
      id: 'commodity-SPOT-COTTON',
      title: '棉花：贸易摩擦与下游订单',
      dek: '棉花的完整事件时间线：中美关税、新疆棉、纺服出口与库存周期。',
      tags: ['agriculture.commodities'],
      query: '棉花 棉价 订单',
      queryEn: 'cotton price textile',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2025-04-25',
        title: '中美关税升级冲击棉花贸易，郑棉价格剧烈波动',
        summary: '美棉对华出口受阻，纺服订单观望情绪浓厚，郑棉期货价格大幅波动。',
      },
    ],
  },
  {
    ref: 'SPOT-COFFEE',
    nameZh: '咖啡',
    nameEn: 'Coffee',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-COFFEE'],
    spec: {
      unit: '美分/磅',
      grade: '阿拉比卡',
      basis: 'ICE 阿拉比卡期货主力（Yahoo）',
      currency: 'USD',
      note: '无免费日频现货源，以期货主力近似；Pink Sheet 月频为 $/kg（Arabica/Robusta）',
    },
    gdeltQueries: ['coffee', '咖啡'],
    wayback: [],
    wikiPages: { en: 'Coffee', zh: '咖啡' },
    story: {
      id: 'commodity-SPOT-COFFEE',
      title: '咖啡：极端天气与价格纪录',
      dek: '咖啡的完整事件时间线：巴西与越南产情、极端天气、库存低位与价格纪录。',
      tags: ['agriculture.commodities'],
      query: '咖啡 咖啡豆 价格',
      queryEn: 'coffee arabica price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-12-10',
        title: '阿拉比卡咖啡豆价格创历史新高',
        summary: '巴西与越南两大主产国供给担忧叠加库存低位，阿拉比卡咖啡期货价格创历史新高。',
      },
    ],
  },
  {
    ref: 'SPOT-W',
    nameZh: '钨',
    nameEn: 'Tungsten',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-W'],
    spec: {
      unit: '元/吨',
      grade: '钨粉',
      basis: '长江有色现货（钨粉）',
      currency: 'CNY',
      note: '同源另有钨精矿/仲钨酸铵等形态，未作主序列',
    },
    gdeltQueries: ['tungsten', '钨'],
    wayback: [],
    wikiPages: { en: 'Tungsten', zh: '钨' },
    story: {
      id: 'commodity-SPOT-W',
      title: '钨：出口管制与价格中枢上移',
      dek: '钨的完整事件时间线：出口管制、硬质合金需求、矿山扰动与价格纪录。',
      tags: ['markets.resources', 'trade'],
      query: '钨 出口管制 价格',
      queryEn: 'tungsten export controls price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2025-02-04',
        title: '中国对钨等战略矿产实施出口管制',
        summary: '商务部、海关总署公告对钨、碲、铋、钼、铟相关物项实施出口管制，自公告之日起施行。',
      },
    ],
  },
  {
    ref: 'SPOT-GA',
    nameZh: '镓',
    nameEn: 'Gallium',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-GA'],
    spec: {
      unit: '元/千克',
      grade: null,
      basis: '长江有色现货（镓）',
      currency: 'CNY',
      note: '单位元/千克（非元/吨）——/api/commodity/prices 首槽单位按本 spec 取值（2026-09-08 修，原对无注册表条目 ref 回退标「元/吨」的缺陷已消除）',
    },
    gdeltQueries: ['gallium', '镓'],
    wayback: [],
    wikiPages: { en: 'Gallium', zh: '镓' },
    story: {
      id: 'commodity-SPOT-GA',
      title: '镓：出口管制与半导体供应链',
      dek: '镓的完整事件时间线：出口管制、化合物半导体、海外复产与价格异动。',
      tags: ['markets.resources', 'trade'],
      query: '镓 出口管制 半导体',
      queryEn: 'gallium export controls semiconductor',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2023-07-03',
        title: '中国宣布对镓、锗实施出口管制，8 月 1 日起施行',
        summary: '商务部、海关总署公告对镓、锗相关物项实施出口管制，自 2023 年 8 月 1 日起施行。',
      },
    ],
  },
  {
    ref: 'SPOT-GE',
    nameZh: '锗',
    nameEn: 'Germanium',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-GE'],
    spec: {
      unit: '元/千克',
      grade: null,
      basis: '长江有色现货（锗）',
      currency: 'CNY',
      note: '单位元/千克（非元/吨）',
    },
    gdeltQueries: ['germanium', '锗'],
    wayback: [],
    wikiPages: { en: 'Germanium', zh: '锗' },
    story: {
      id: 'commodity-SPOT-GE',
      title: '锗：出口管制与红外光学',
      dek: '锗的完整事件时间线：出口管制、红外光学需求、海外扩产与价格波动。',
      tags: ['markets.resources', 'trade'],
      query: '锗 出口管制 红外',
      queryEn: 'germanium export controls infrared',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2024-12-03',
        title: '中国宣布对美禁止出口镓锗锑等关键矿产',
        summary: '商务部公告原则上不予许可镓、锗、锑、超硬材料相关两用物项对美国出口。',
      },
    ],
  },
  {
    ref: 'SPOT-IN',
    nameZh: '铟',
    nameEn: 'Indium',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-IN'],
    spec: {
      unit: '元/千克',
      grade: null,
      basis: '长江有色现货（铟）',
      currency: 'CNY',
      note: '单位元/千克（非元/吨）',
    },
    gdeltQueries: ['indium price', '铟'],
    wayback: [],
    wikiPages: { en: 'Indium', zh: '铟' },
    story: {
      id: 'commodity-SPOT-IN',
      title: '铟：锌冶炼伴生与 ITO 靶材',
      dek: '铟的完整事件时间线：锌冶炼伴生供给、ITO 靶材需求与价格波动。',
      tags: ['markets.resources', 'trade'],
      query: '铟 价格 ITO',
      queryEn: 'indium price production',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2023-08-01',
        title: '铟价随锌冶炼开工率与 ITO 需求波动，供给高度集中',
        summary: '全球原生铟产量集中于锌冶炼伴生回收，价格随锌冶炼开工率与 ITO 靶材需求波动。',
      },
    ],
  },
  // ── 坐标扩展批：钾盐（BHP.AX jansen → commodity_ref=SPOT-POTASH）──
  // 「准入=事件密度」纪律说明：本条目主因是上游矿点引用（jansen 落 commodity_ref、belt 名走
  // ref 兜底），而非自身事件密度达标——入册保持「商品实体→注册表→专题/序列」闭环防断链；
  // 价格序列 = World Bank Pink Sheet 月频（MOP $/mt，1960+，scripts/import-commodity-history.mjs
  // --source=pink --commodities=SPOT-POTASH），无需事件密度即可解锁要素/预测价格锚。
  // priceSeries 为注记字段（无运行时消费方；如未来抽象价格源注册表再提升为正式字段）。
  {
    ref: 'SPOT-POTASH',
    nameZh: '钾盐',
    nameEn: 'Potash (MOP)',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-POTASH'],
    spec: {
      unit: '美元/吨',
      grade: 'MOP（氯化钾）',
      basis: 'World Bank Pink Sheet（月频）',
      currency: 'USD',
      note: '无日频现货源、无 spot-daily 序列；价格只走 history-monthly',
    },
    priceSeries: { source: 'world-bank-pink', freq: 'monthly', unit: '$/mt' },
    gdeltQueries: ['potash', 'potash price', '钾肥', '钾盐'], // 钾肥/钾盐是新闻标题实际高频词（Jansen 事件库佐证）
    wayback: [],
    wikiPages: { en: 'Potash', zh: '氯化钾' },
    story: {
      id: 'commodity-SPOT-POTASH',
      title: '钾盐：全球供给与化肥定价',
      dek: '钾盐（MOP 氯化钾）的完整事件时间线：Jansen 项目投产、加拿大/白俄/俄罗斯供给、中国进口与化肥价格。',
      tags: ['agriculture.commodities', 'markets.resources'],
      query: '钾盐 钾肥 价格',
      queryEn: 'potash fertilizer price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2026-06-18',
        title: '必和必拓 Jansen 钾肥项目超支，计提 23 亿美元减记',
        summary: 'BHP 对 Jansen 钾盐项目计提 23 亿美元减记，项目总成本预期上行，钾肥供给预期时间线同步拉长。',
      },
      {
        date: '2026-06-05',
        title: '必和必拓为 Jansen 钾盐项目铺设铁路，为投产做准备',
        summary: 'Jansen 项目铁路铺设在即，加拿大钾盐外运配套落地，投产预期（stage=approval）推进。',
      },
    ],
  },
  // ── 入册：动力煤（用户问询「煤有焦煤没动力煤」→ 零成本路径已定）──
  // 价格序列 = World Bank Pink Sheet 月频 Coal, Australian（与 SPOT-JM 焦煤代理共用
  // 同序列同内容——焦煤无独立序列、澳动力煤即国际基准；本条目按 (symbol, kind) 主键
  // 独立持行，与 SPOT-JM 互不覆盖，import-commodity-history.mjs --source=pink
  // --commodities=SPOT-THERMAL 幂等导入）。中国现货 = 生意社基准价·动力煤（uk
  // prodetail-369，实测 952.75 元/吨 @，quotes.mjs SUNSIRS_SPOT_REFS 复用）。
  // priceSeries 为注记字段（无运行时消费方；如未来抽象价格源注册表再提升为正式字段）。
  {
    ref: 'SPOT-THERMAL',
    nameZh: '动力煤',
    nameEn: 'Thermal coal',
    aliases: COMMODITY_ENTITY_TERMS['SPOT-THERMAL'],
    spec: {
      unit: '元/吨',
      grade: null,
      basis: '生意社基准价（动力煤）',
      currency: 'CNY',
      note: '现货报价未标热值（大卡）/产地/长协口径，grade 无可考值；国际基准为 Pink Sheet 澳煤 $/mt 月频（与 SPOT-JM 同序列）；郑商所动力煤期货无有效行情（FUTURES_DAILY_BY_REF 空）',
    },
    priceSeries: { source: 'world-bank-pink', freq: 'monthly', unit: '$/mt' },
    gdeltQueries: ['coal', 'thermal coal', '动力煤'], // 'coal' 与 SPOT-JM 共用槽位（同语言同窗口缓存共享，零边际成本）
    wayback: [],
    wikiPages: { en: 'Thermal coal', zh: '动力煤' },
    story: {
      id: 'commodity-SPOT-THERMAL',
      title: '动力煤：国际基准与国内价格',
      dek: '动力煤（澳纽卡斯尔基准/秦皇岛现货）的完整事件时间线：国际动力煤价格、中国长协与库存、供需与煤价波动。',
      tags: ['energy', 'fuels'],
      query: '动力煤 价格 秦皇岛',
      queryEn: 'thermal coal price',
      startedAt: '2024-08-15',
    },
    seeds: [
      {
        date: '2021-10-19',
        title: '中国动力煤价格创历史峰值，发改委密集调控',
        summary: '郑商所动力煤期货主力合约创纪录高位（盘中触及 1982 元/吨），发改委会同有关部门密集部署保供稳价与依法干预，煤价随后快速回落。',
      },
    ],
  },
]


const byRef = new Map(COMMODITIES.map((c) => [c.ref, c]))

/** 按 ref（如 'SPOT-AL'）取注册表条目；未收录返回 null。 */
export function commodityEntryFor(ref) {
  return byRef.get(String(ref ?? '').toUpperCase()) ?? null
}

/**
 * 构造商品专题 story（与 backfill-commodity-history.mjs 的专题创建同口径）：
 * kind='topic'、id=commodity-{ref}、status active、marketPrimary=true（既有 5 个商品
 * 专题均为 1）、events 空 + lastRefreshed=0（cron 选题见「到期」立即 sweep
 * 12h 节奏由 refreshSecondsForServer 的 commodity 分支固定）。tickers 初始为空——
 * 与既有商品专题同款：相关个股由 sweep 时 applySweepResult 的 mergeTickersServer
 * 累积，SPOT-XX 是合成现货代码、不进 story.tickers（全库 0 例）。
 * entry 可为注册表条目；仅传 {ref,nameZh} 的最小对象时走朴素回退（新品种尚未
 * 登记注册表的场景，保证「每个商品实体都有专题」不变量仍成立）。
 */
export function makeCommodityStory(entry, { urgency = 3, updatedByAgent = 'commodity-story-ensure' } = {}) {
  const s = entry?.story ?? {}
  const nameZh = entry?.nameZh ?? entry?.ref ?? '商品'
  const story = {
    id: s.id ?? `commodity-${entry?.ref}`,
    kind: 'topic',
    title: s.title ?? `${nameZh}：价格与供需动态`,
    dek: s.dek ?? `${nameZh}的完整事件时间线：价格、供需与政策动态。`,
    status: 'active',
    urgency,
    tags: (Array.isArray(s.tags) ? s.tags : ['markets.resources']).filter((t) => TAXONOMY.includes(t)),
    query: s.query ?? `${nameZh} 价格`,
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
