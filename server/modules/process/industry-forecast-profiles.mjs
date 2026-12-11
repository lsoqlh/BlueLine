// 行业预测 profile（forecast-dev）——预测 prompt 的「行业驱动框架」段。
//

// 共同框架 「先定『钱从哪来』（驱动变量）再定方向，估值/卖方最后」（7/7 具备）
// + 「催化剂时间表 / 可验证点」（7/7）；吸收方案 = 通用预测 prompt + 行业 profile 段

// 素材源：server/industry-templates.mjs 已编码的行业知识（T01 商品链/物种、T04 大宗能源、
//   T05 银行五要素、T11 汽车月度交付、T12/T13 医药临床催化、T-Semi 行业景气）——本模块把它
//   提炼为「每桶：价格/数据锚 + 典型硬日历 + 典型证据形态 + 已知定义分歧」，不复述要素数值。
//
// 红线（改内容前先读）：
//   1. **只写驱动变量与观察锚，严禁立场/方向先验**——不得出现「矿业=看多」类表达；
//      分歧项只写「承认存在分歧」，不写结论（如银行 NIM 的利率符号、医药 HR 及格线）。
//   2. 内容禁词（离线断言 scripts/test-forecast-industry-profile.mjs 全量扫描）：
//      看多/看空/上涨/下跌/利好/利空/买/卖/买入/目标价 —— 全桶零命中。
//   3. 行业不可判定 → 不注入（诚实，不猜）；桶内框架是通用背景，不是该公司的事实。
//
// 模块纪律：零 node: import（纯 ESM 常量 + 纯函数）；前端不 import（仅 server 侧预测 prompt）。
//   industry-templates.mjs 为同族纯常量模块（自身零 import），此处只取其 ticker 级白名单
//   （T01/T04/T05/T11/T12/T13）作行业判定的权威来源——单一口径，不重复维护 ticker 列表。
//
// 篇幅预算：每桶 19-20 条（anchors + calendarTypes + evidenceTypes + ambiguities），8 桶合计
//   ≤~150 条；渲染后每桶 13 行、单次预测只注入命中桶一个（≈700 字符 / ~450 token）。

import {
  T01_TICKERS, T04_TICKERS, T05_TICKERS, T11_TICKERS, T12_TICKERS, T13_TICKERS,
} from './industry-templates.mjs'

// ── 桶划分（8 桶）──────────────────────────────────────────────────────────
// 派生映射（industry-templates + 五层归因 L3 的行业口径）：
// mining ← （基本金属与贵金属矿）+ Thermal/Coking Coal + Uranium + 粗标签「材料」
// energy-chemicals← （大宗能源预置边）+ Oil & Gas * + Chemicals/Specialty Chemicals +
//                     Agricultural Inputs + Utilities（火电/IPP：燃料成本侧）+ 粗标签「能源」
// financials ← （银行五要素）+ Banks-* / Insurance-* / Capital Markets / Asset
//                     Management / Financial Conglomerates + 粗标签「金融」
// pharma ← T12/（临床催化日历）+ Drug Manufacturers-* / Biotechnology /
//                     Medical Devices / Diagnostics & Research + 粗标签「医疗保健」
//   new-energy      ← Solar / Utilities-Renewable / Electrical Equipment & Parts + 粗标签「工业」
//                     （该标签下 8/12 为锂电/光伏/风电设备，误标见覆盖表）
//   tech            ← Semiconductors / Semiconductor Equipment & Materials / Electronic
//                     Components / Communication Equipment / Software * + 粗标签「科技/计算机/通讯」
//   consumer        ← Internet Retail / Specialty Retail / Internet Content / Entertainment /
//                     Leisure / 食品饮料 / 家电 / 纺服 / 农牧 + 粗标签「日常消费/可选消费」
// auto ← （月度交付）+ Auto Manufacturers / Auto Parts
// 未覆盖（无对应桶 → 不注入）：航空/铁路/航运/物流、地产/REIT、综合集团、建材/工程、
//   航空航天军工、造纸/传媒出版/广告/纺织等——诚实回退，不硬塞。
export const INDUSTRY_FORECAST_PROFILES = {
  mining: {
    key: 'mining',
    label: '矿业有色',
    drivers: '主营商品价格 × 产销量 × 成本曲线位置；储量/资源禀赋与资本开支节奏决定长期行为',
    anchors: [
      { kind: 'price', name: '铜', unit: 'LME/沪铜，美元/吨、元/吨' },
      { kind: 'price', name: '金/银', unit: '美元/盎司' },
      { kind: 'price', name: '铝/锌/镍/铁矿石', unit: '美元/吨、元/吨' },
      { kind: 'price', name: '锂盐/稀土氧化物', unit: '元/吨、美元/公斤' },
      { kind: 'price', name: '铀 U3O8、动力煤/焦煤', unit: '美元/磅、元/吨' },
      { kind: 'data', name: '产量（权益 vs 100% 口径）', unit: 'kt/Mt' },
      { kind: 'data', name: '品位/储量/资源量/储量寿命', unit: '%、g/t、Mt、年' },
      { kind: 'data', name: '单位现金成本 C1 / 全维持成本 AISC', unit: 'US$/lb、US$/t、US$/oz' },
      { kind: 'data', name: '交易所库存/仓单与现货-期货价差', unit: '吨、美元/吨' },
    ],
    calendarTypes: ['季度生产报告（产量/成本指引）', '半年报/年报储量与成本更新', '矿权/环评/出口许可审批', '并购要约公告与行业月报（产量/库存）'],
    evidenceTypes: ['交易所公告（产量/成本/储量变动）', '交易所库存与期货曲线、政府审批文件', '行业统计月报、公司指引与电话会纪要'],
    ambiguities: [
      'C1 与 AISC 不可直接比（是否含副产品抵扣、权益口径、含不含资本开支）',
      '权益产量 vs 100% 合并口径；品位单位 %/g/t/ppm 混用；现货 vs 长协/结算价不同',
      '库存口径（交易所 vs 社会库存）不一',
      '商品价格对利润的敏感度随产量结构、套保比例与副产品收入变化——不同公司弹性与符号不一',
    ],
  },

  'energy-chemicals': {
    key: 'energy-chemicals',
    label: '油气化工',
    drivers: '油气/化工品价格 × 产量 × 价差（原料-产品）；炼化与化工看价差，上游看绝对价格',
    anchors: [
      { kind: 'price', name: '原油（Brent/WTI）', unit: '美元/桶' },
      { kind: 'price', name: '天然气/LNG', unit: '美元/百万英热、美元/吨' },
      { kind: 'price', name: '成品油价差（crack spread）', unit: '美元/桶' },
      { kind: 'price', name: '化工品价格（MDI/纯碱/化肥/农药等）', unit: '元/吨、美元/吨' },
      { kind: 'price', name: '煤价（火电/煤化工成本侧）', unit: '元/吨' },
      { kind: 'data', name: '产量/销量与实现价格', unit: '桶/日、万吨、美元/桶' },
      { kind: 'data', name: '库存（原油/成品油/化工品）与产能利用率', unit: '桶、万吨、%' },
      { kind: 'data', name: '资本开支与探明储量', unit: '亿元、百万桶油当量' },
    ],
    calendarTypes: ['月度产量与出口数据（OPEC/海关）', '季度财报与产量/成本指引', 'EIA/INE 库存周报', '政策与配额（限产/出口/关税）、装置检修与投产窗口'],
    evidenceTypes: ['交易所公告（产量/储量/装置变动）', '官方库存与产量统计、海关进出口数据', '行业价格与价差数据、政策与监管文件'],
    ambiguities: [
      '实现价格口径（含税/不含税、离岸/到岸、长约/现货）不一，跨公司不可直接比',
      '价差口径（原料-产品对应关系、炼化 vs 化工分部）随业务结构变化',
      '储量口径（探明/控制/推测、权益 vs 合并）与产量口径（油气当量换算）混用',
      '化工品产能口径（名义 vs 有效）与检修影响的处理方式不一',
    ],
  },

  financials: {
    key: 'financials',
    label: '银行证券保险',
    drivers: '净息差 × 生息资产规模 × 信用成本；证券看经纪/投行/自营，保险看保费与投资收益',
    anchors: [
      { kind: 'data', name: '净息差 NIM', unit: '%' },
      { kind: 'data', name: '不良率与拨备覆盖率', unit: '%' },
      { kind: 'data', name: '资本充足率（总风险加权/Tier 1）', unit: '%' },
      { kind: 'data', name: '存款增速与结构（活期占比）、贷存比', unit: '%' },
      { kind: 'data', name: '净利息收入与非息收入占比', unit: '亿元、%' },
      { kind: 'data', name: '证券：经纪与两融份额、投行承销规模', unit: '%、亿元' },
      { kind: 'data', name: '保险：保费增速、新业务价值、投资收益率', unit: '亿元、%' },
      { kind: 'price', name: '政策利率与国债收益率曲线', unit: '%' },
    ],
    calendarTypes: ['季报/年报（监管报表季后发布）', '央行议息与监管资本/拨备规则', '分红除净与回购窗口', 'IPO/再融资与并购审批、保费月度数据'],
    evidenceTypes: ['监管报表（FDIC/UBPR 等同源口径）', '交易所公告与定期报告、央行与监管文件', '评级报告、月度经营数据（部分机构披露）'],
    ambiguities: [
      '利率变动对净息差的方向取决于资产负债重定价时滞与结构——不同机构符号可能相反，本框架不预设方向',
      'NIM 口径（FTE/应计调整/主体层级）在 GAAP 与监管报表间不可直接比',
      '不良率分母（贷款总额 vs 总资产）与「逾期/非应计」口径混用；资本充足率总额 vs Tier 1 口径不一',
      '保费口径（原保费 vs 规模保费）、投资收益是否含浮盈、新业务价值假设差异',
    ],
  },

  pharma: {
    key: 'pharma',
    label: '医药',
    drivers: '大单品销售 × 管线里程碑（临床/审批）× 专利悬崖；研发投入与现金跑道决定节奏',
    anchors: [
      { kind: 'data', name: '临床终点（HR/OS/PFS/ORR）与入组人数', unit: '比值、人' },
      { kind: 'data', name: '临床分期与主完成日期', unit: 'Phase 1/2/3、日期' },
      { kind: 'data', name: '药品销售额与增速', unit: '亿元、%' },
      { kind: 'data', name: '专利/独占到期日', unit: '日期' },
      { kind: 'data', name: '集采/医保谈判价格与降幅', unit: '元、%' },
      { kind: 'data', name: '研发费用率与现金跑道', unit: '%、年' },
      { kind: 'data', name: '器械：注册证/适应症、装机与耗材比', unit: '台、元' },
      { kind: 'price', name: '同类药/竞品定价与准入价格', unit: '元、美元' },
    ],
    calendarTypes: ['临床数据读出（顶线/学术会议）', '监管审批决定（受理/发补/批准）', '医保目录与集采窗口', '财报与销售指引、专利到期与仿制药申报'],
    evidenceTypes: ['公司公告与顶线数据', '监管公示与批件、临床试验注册库', '医保/集采文件、学术会议摘要与期刊'],
    ambiguities: [
      '临床终点与统计口径（HR 及格线随适应症/对照臂/期中分析变化）存在分歧，本框架不预设及格线',
      '销售额口径（出厂 vs 终端）、集采降幅基数、专利到期日（含儿科独占/延长期）不一',
      '许可授权首付款/里程碑的确认时点与总额口径不同',
      '器械注册证与适应症范围、装机与耗材收入的归集口径不一',
    ],
  },

  'new-energy': {
    key: 'new-energy',
    label: '新能源',
    drivers: '出货量/装机量 × 单位价格 × 单位成本（硅料/锂盐等原料传导）；产能利用率与库存周期',
    anchors: [
      { kind: 'price', name: '硅料/硅片/电池片/组件价格', unit: '元/W、美元/W' },
      { kind: 'price', name: '碳酸锂/氢氧化锂价格', unit: '元/吨' },
      { kind: 'price', name: '风电招标价与机组价格', unit: '元/kW' },
      { kind: 'price', name: '上网电价与绿证/CCER 价格', unit: '元/千瓦时' },
      { kind: 'data', name: '电池装机与出货量', unit: 'GWh' },
      { kind: 'data', name: '产能/在建产能与开工率', unit: 'GW、GWh、%' },
      { kind: 'data', name: '库存天数与出口量', unit: '天、GW、GWh' },
      { kind: 'data', name: '发电量/利用小时/来水、弃风弃光率', unit: '亿千瓦时、小时、%' },
    ],
    calendarTypes: ['月度装机与出口数据', '行业价格周报/月报', '政策与招标窗口（竞价/补贴/集采）', '财报与出货指引、产能投产/检修与技术路线切换'],
    evidenceTypes: ['行业协会与第三方价格数据', '公司公告（出货/产能/订单）、招标与中标公告', '海关出口数据、月度装机统计与政策文件'],
    ambiguities: [
      '出货 vs 确认收入口径（含代工/贸易）、装机（交流侧 vs 直流侧）不一',
      '价格口径（含税/不含税、单瓦/单吨）与碳酸锂（电碳/工碳）口径混用',
      '产能利用率分母（名义 vs 有效产能）、项目并网与吊装口径差异导致收入确认时点不一',
      '电池装机口径（动力/储能、装车量 vs 产量）不一',
    ],
  },

  tech: {
    key: 'tech',
    label: '科技',
    drivers: '芯片/设备/终端出货 × 单价 × 产能利用率；下游资本开支与库存周期决定景气位置',
    anchors: [
      { kind: 'price', name: '存储/面板/元件合约价与现货价', unit: '美元/颗、美元/片' },
      { kind: 'price', name: '晶圆代工价格与稼动率', unit: '美元/片、%' },
      { kind: 'data', name: '设备订单/出货（台数、金额）', unit: '台、亿美元' },
      { kind: 'data', name: '库存周转天数与渠道库存', unit: '天' },
      { kind: 'data', name: '半导体月度销售额与同比', unit: '亿美元、%' },
      { kind: 'data', name: '出口数据（韩国/台湾月度）', unit: '亿美元、%' },
      { kind: 'data', name: '终端出货（手机/PC/服务器）', unit: '亿台、万台' },
      { kind: 'data', name: '研发费用率、毛利率、资本开支指引', unit: '%、亿元' },
    ],
    calendarTypes: ['月度行业销售与出口数据', '季度财报与业绩指引', '新品发布与量产时间表', '出口管制与许可、行业展会（CES/MWC/Computex）'],
    evidenceTypes: ['公司公告与法说会', '第三方价格与出货数据、海关进出口数据', '行业协会月度统计、政策与出口管制文件'],
    ambiguities: [
      '出货/确认收入与渠道库存口径不一；合约价 vs 现货价、含税/不含税混用',
      '行业统计口径（销售额 vs 出货量）与 AI 相关收入的分部归集口径不同',
      '设备订单（book-to-bill）与收入确认存在时滞，订单口径各公司不一',
      '产能利用率与资本开支口径（含/不含在建工程、含/不含封测）不一',
    ],
  },

  consumer: {
    key: 'consumer',
    label: '消费零售',
    drivers: '客流/销量 × 客单价 × 毛利率；同店增长、渠道结构与库存周转决定盈利弹性',
    anchors: [
      { kind: 'data', name: '同店销售增速', unit: '%' },
      { kind: 'data', name: '客单价与客流', unit: '元、人次' },
      { kind: 'data', name: '毛利率与库存周转天数', unit: '%、天' },
      { kind: 'data', name: '门店/渠道数量与单店收入', unit: '家、万元' },
      { kind: 'data', name: '社零与品类增速', unit: '亿元、%' },
      { kind: 'data', name: '线上 GMV 与转化率', unit: '亿元、%' },
      { kind: 'price', name: '原材料/包材成本与汇率', unit: '元/吨、汇率' },
      { kind: 'price', name: '免税/旅游零售客单价与额度', unit: '元、元/人' },
    ],
    calendarTypes: ['月度社零与品类数据', '季度财报与同店指引', '节假日与旺季窗口、新品/新店开业', '平台大促（618/双 11）、免税政策与额度调整'],
    evidenceTypes: ['公司公告与经营数据', '统计局与行业协会月度数据、渠道调研', '海关与旅游数据、平台披露'],
    ambiguities: [
      '同店口径（开业满 12 个月/含改造）与 GMV vs 收入（含/不含退货）不一',
      '含税/不含税、汇率折算口径混用；客单价与客流的分母口径不同',
      '促销折扣率与毛利率的对应关系（返利/补贴确认时点）不一',
      '免税「有税/免税」收入归集与旅游零售客流统计口径不一',
    ],
  },

  auto: {
    key: 'auto',
    label: '汽车整车',
    drivers: '交付/销量 × 单车均价 × 单车毛利；产品周期与渠道库存决定盈利节奏',
    anchors: [
      { kind: 'data', name: '月度交付/产销', unit: '辆' },
      { kind: 'data', name: '同比/环比增速', unit: '%' },
      { kind: 'data', name: '新能源销量与渗透率', unit: '辆、%' },
      { kind: 'data', name: '出口量与在手订单/交付周期', unit: '辆、周' },
      { kind: 'data', name: '单车 ASP 与单车毛利', unit: '元/辆' },
      { kind: 'data', name: '渠道库存系数与终端折扣', unit: '系数、%' },
      { kind: 'data', name: '产能利用率', unit: '%' },
      { kind: 'price', name: '电池成本（碳酸锂价格传导）', unit: '元/吨、元/kWh' },
    ],
    calendarTypes: ['月度交付/产销快报（次月初）', '季度财报与交付指引', '新车发布与交付启动', '购置税/补贴与牌照政策、行业月度批发/零售数据'],
    evidenceTypes: ['交易所自愿公告（交付/产销快报）', '公司交付更新、行业协会月度数据（批发/零售）', '上险量与渠道调研、海关出口数据'],
    ambiguities: [
      '交付（终端交付）vs 产销/批发（厂家口径）不可直接比——跨公司比较须用同口径子集',
      '新能源口径（纯电 vs 插混/增程、乘用车 vs 含商用车）不一',
      '上险量与批发量、单车 ASP/毛利口径（含/不含电池、积分与补贴）不一',
      '累计交付（历史累计）vs 当年累计口径不同',
    ],
  },
}

// ── 行业字符串 → 桶（小写全等精确匹配）──────────────────────────────────────
// 值域钉死在实测 `SELECT DISTINCT json_extract(metadata,'$.industry') FROM
// entities WHERE type='company' AND tracked=1`（97 个值）+ 明确的未来同义词（现库零行，
// 保守预收，与 limits.mjs PRICE_REVIEW_MINING_INDUSTRIES 同款纪律——不做子串匹配：
// 'gold' 子串会误中非矿行业）。中文粗标签（材料/工业/科技/通讯/金融/能源/医疗保健/
// 日常消费/可选消费/计算机）是 datapro 源口径，按「该标签下多数实体的收入驱动」归桶，
// 个别误标由下方 PROFILE_TICKER_OVERRIDES 修正。
export const INDUSTRY_PROFILE_MAP = {
  // 矿业有色
  'copper': 'mining', 'gold': 'mining', 'silver': 'mining', 'aluminum': 'mining',
  'steel': 'mining', 'zinc': 'mining', 'nickel': 'mining', 'lithium': 'mining',
  'uranium': 'mining', 'thermal coal': 'mining', 'coking coal': 'mining', 'coal': 'mining',
  'iron': 'mining', 'iron ore': 'mining', 'mining': 'mining', 'metals': 'mining',
  'rare earth': 'mining', 'rare-earth': 'mining',
  'other industrial metals & mining': 'mining', 'other precious metals & mining': 'mining',
  '材料': 'mining',
  // 油气化工
  'oil & gas e&p': 'energy-chemicals', 'oil & gas integrated': 'energy-chemicals',
  'oil & gas refining & marketing': 'energy-chemicals', 'oil & gas equipment & services': 'energy-chemicals',
  'oil & gas midstream': 'energy-chemicals', 'chemicals': 'energy-chemicals',
  'specialty chemicals': 'energy-chemicals', 'agricultural inputs': 'energy-chemicals',
  'phosphates': 'energy-chemicals',
  'utilities - regulated electric': 'energy-chemicals', 'utilities - independent power producers': 'energy-chemicals',
  '能源': 'energy-chemicals',
  // 银行证券保险
  'banks - diversified': 'financials', 'banks - regional': 'financials',
  'insurance - life': 'financials', 'insurance - diversified': 'financials',
  'insurance - property & casualty': 'financials', 'capital markets': 'financials',
  'asset management': 'financials', 'financial conglomerates': 'financials',
  'financial data & stock exchanges': 'financials',
  '金融': 'financials',
  // 医药
  'drug manufacturers - general': 'pharma', 'drug manufacturers - specialty & generic': 'pharma',
  'biotechnology': 'pharma', 'medical devices': 'pharma', 'diagnostics & research': 'pharma',
  'medical care facilities': 'pharma', 'health information services': 'pharma',
  'pharmaceutical retailers': 'pharma',
  '医疗保健': 'pharma',
  // 新能源
  'solar': 'new-energy', 'utilities - renewable': 'new-energy',
  'electrical equipment & parts': 'new-energy',
  '工业': 'new-energy',
  // 科技
  'semiconductors': 'tech', 'semiconductor equipment & materials': 'tech',
  'electronic components': 'tech', 'communication equipment': 'tech', 'computer hardware': 'tech',
  'software - application': 'tech', 'software - infrastructure': 'tech',
  'information technology services': 'tech', 'electronic gaming & multimedia': 'tech',
  'scientific & technical instruments': 'tech',
  '科技': 'tech', '计算机': 'tech', '通讯': 'tech',
  // 消费零售
  'internet retail': 'consumer', 'specialty retail': 'consumer',
  'internet content & information': 'consumer', 'entertainment': 'consumer',
  'leisure': 'consumer', 'travel services': 'consumer', 'education & training services': 'consumer',
  'packaged foods': 'consumer', 'beverages - wineries & distilleries': 'consumer',
  'furnishings, fixtures & appliances': 'consumer', 'apparel manufacturing': 'consumer',
  'farm products': 'consumer', 'recreational vehicles': 'consumer',
  '日常消费': 'consumer', '可选消费': 'consumer',
  // 汽车整车
  'auto manufacturers': 'auto', 'auto parts': 'auto',
}

// ── ticker 级覆盖（已核实的旗舰误标；只收对 7 位分析师行业样本/旗舰票有实质影响者）──
// 判定优先级：本表 > ticker 白名单（industry-templates）> 行业字符串映射。
// 纪律：每条须写 reason（来源可回验）；不做全库普查式纠错——其余误标由桶内通用框架兜底。
export const PROFILE_TICKER_OVERRIDES = [
  { ticker: '601012.SS', profile: 'new-energy', reason: '隆基绿能：光伏硅片/组件（Yahoo GICS 误标 Semiconductor Equipment & Materials）' },
  { ticker: '002129.SZ', profile: 'new-energy', reason: 'TCL中环：光伏硅片（同上误标）' },
  { ticker: '300751.SZ', profile: 'new-energy', reason: '迈为股份：光伏电池设备（同上误标）' },
  { ticker: '600309.SS', profile: 'energy-chemicals', reason: '万华化学：MDI/化工（粗标签「材料」下的化工旗舰）' },
  { ticker: '600989.SS', profile: 'energy-chemicals', reason: '宝丰能源：煤化工（粗标签「材料」）' },
  { ticker: '002008.SZ', profile: 'tech', reason: '大族激光：工业激光设备（粗标签「工业」下非新能源设备）' },
  { ticker: '688333.SS', profile: 'tech', reason: '铂力特：金属 3D 打印设备（粗标签「工业」）' },
  { ticker: '688836.SS', profile: 'tech', reason: '宇树科技-W：机器人/具身智能（粗标签「工业」）' },
  { ticker: '2498.HK', profile: 'tech', reason: '速腾聚创：激光雷达（粗标签「可选消费」）' },
  { ticker: '002241.SZ', profile: 'tech', reason: '歌尔股份：消费电子零组件（粗标签「可选消费」）' },
]

// ticker 白名单 → 桶（industry-templates.mjs 单一真源；顺序=优先级）
const TICKER_WHITELISTS = [
  { profile: 'mining', tickers: T01_TICKERS },
  { profile: 'energy-chemicals', tickers: T04_TICKERS },
  { profile: 'financials', tickers: T05_TICKERS },
  { profile: 'auto', tickers: T11_TICKERS },
  { profile: 'pharma', tickers: T12_TICKERS },
  { profile: 'pharma', tickers: T13_TICKERS },
]

const OVERRIDE_BY_TICKER = new Map(PROFILE_TICKER_OVERRIDES.map((o) => [o.ticker, o.profile]))

/** 行业字符串 → 桶 key（小写全等；未知返回 null——调用方据此不注入）。 */
export function profileKeyForIndustry(industry) {
  if (typeof industry !== 'string') return null
  const key = industry.trim().toLowerCase()
  if (!key) return null
  return INDUSTRY_PROFILE_MAP[key] ?? null
}

/**
 * 行业判定：ticker 覆盖 > ticker 白名单 > 行业字符串映射 > null（不猜）。
 * @param {{ticker?: string|null, industry?: string|null}} input
 * @returns {object|null} profile 对象（INDUSTRY_FORECAST_PROFILES 的值）或 null
 */
export function resolveIndustryProfile({ ticker = null, industry = null } = {}) {
  const t = typeof ticker === 'string' ? ticker.trim() : ''
  if (t) {
    const ov = OVERRIDE_BY_TICKER.get(t)
    if (ov) return INDUSTRY_FORECAST_PROFILES[ov] ?? null
    for (const wl of TICKER_WHITELISTS) if (wl.tickers.has(t)) return INDUSTRY_FORECAST_PROFILES[wl.profile] ?? null
  }
  const key = profileKeyForIndustry(industry)
  return key ? (INDUSTRY_FORECAST_PROFILES[key] ?? null) : null
}

// ── prompt 渲染 ────────────────────────────────────────────────────────────
// 每桶 13 行（1 头 + 1 驱动变量 + 价格/数据锚各 1 行 + 日历/证据各 2 行 + 分歧 4 行 + 1 使用纪律），
// 单次预测只注入命中桶一个（≈700 字符 / ~450 token）。空 profile / 空 ticker → ''（不注入）。
const chunk = (arr, n) => {
  const out = []
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n))
  return out
}
const fmtAnchor = (a) => (a.unit ? `${a.name}（${a.unit}）` : a.name)

/**
 * 行业驱动框架注入块。ticker 仅作守卫（无标的/无 profile → 空串，静默降级）。
 * 输出以 '\n' 结尾（与 marketBlock/proxyBlock 同款拼接约定）。
 */
export function buildIndustryProfilePrompt(ticker, profile) {
  if (!ticker || !profile) return ''
  const lines = [
    `【行业驱动框架·${profile.label}】（通用背景框架：只列驱动变量与观察锚，不构成方向判断，不得作为依据事件）`,
    `- 收入驱动变量：${profile.drivers}`,
  ]
  for (const [kind, label] of [['price', '价格锚'], ['data', '数据锚']]) {
    const items = (profile.anchors ?? []).filter((a) => a.kind === kind)
    for (const c of chunk(items, 4)) lines.push(`- ${label}：${c.map(fmtAnchor).join('、')}`)
  }
  for (const c of chunk(profile.calendarTypes ?? [], 2)) lines.push(`- 典型硬日历：${c.join('；')}`)
  for (const c of chunk(profile.evidenceTypes ?? [], 2)) lines.push(`- 典型证据形态：${c.join('；')}`)
  for (const a of (profile.ambiguities ?? [])) lines.push(`- 已知定义分歧：${a}`)
  lines.push('- 使用纪律：本框架只用于自查「这条预测的钱从哪来、锚在哪」；框架里的变量是待观察的指标，不是已发生的事件，不得作为依据事件引用。')
  return `${lines.join('\n')}\n`
}
