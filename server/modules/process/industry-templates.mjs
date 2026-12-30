// 行业要素模板引擎——TEMPLATES 注册表 + T01 公司→商品映射 + 商品价格分位计算。
//
// 第一版建议落地
//  1. TEMPLATES 注册表：每个模板组 = 同构驱动变量的公司集合，要素按 L1-L4 分级
//     （L1 催化剂日历 > L2 阈值触发器 > L3 领先指标 > L4 状态因子）。
//  2. T01 基本金属与贵金属矿（~45 家，站内最大组）：驱动链 = 商品价格 × 产量 × 成本曲线位置。
// 第一版要素 = 商品价格分位（live，本批落地）+ 储量寿命/成本曲线（todo，b年报LLM抽取）。
//  3. T01_COMPANY_RELATIONS（entity_relations 行形状，顺序=主次）：T01 公司→主营商品映射，
//     手写种子——GICS「Other Industrial Metals & Mining」混有锂/稀土/铀（T02），模板分配必须
// ticker 级白名单（设计文档明示）。商品价格分位取每家公司第一个（主营）商品。
// 另含 T04 大宗能源预置边（补链清单：BHP/CVX/FCX/NEM 等最大宗公司无商品链接是
//     最便宜的存量修复，一并落 entity_relations）。
//
// 依赖约定：本模块零 import——纯数据 + 纯函数 + 接收外部 db 句柄的读函数，
// 被 entity-relations.mjs（启动播种）与 scripts/build-company-factors.mjs（旁路构建）共同引用。
// 数据红线：要素/价格快照只进 company_factors 旁路表，绝不进 assembleState 的 story 视图
// （价格进 story 会触发前端签名→回传循环，stock_market 同款教训）。

// ── 商品 symbol → Pink Sheet 主序列名（月度长历史 1960+，import-commodity-history.mjs 同口径）──
// 只有 T01/T04 当前用到的品种；每品种主序列唯一。缺月度序列的品种（锂/稀土/锑等）不在此表，
// computeCommodityPricePercentile 返回 no-monthly-data。
export const COMMODITY_PRIMARY_SERIES = {
  'SPOT-CU': 'Copper',
  'SPOT-AL': 'Aluminum',
  'SPOT-ZN': 'Zinc',
  'SPOT-IO': 'Iron ore, cfr spot',
  'SPOT-AU': 'Gold',
  'SPOT-AG': 'Silver',
  'SPOT-PT': 'Platinum',
  'SPOT-OIL': 'Crude oil, Brent',
  'SPOT-NG': 'Natural gas, US',
  'SPOT-JM': 'Coal, Australian',
  // 动力煤：与焦煤代理同序列（同内容，分位同值）——独立 ref 行、独立实体/专题口径
  'SPOT-THERMAL': 'Coal, Australian',
  // 钾盐接入（唯一序列，防 [0] 兜底隐式；Jansen 投产边建立 T01 后分位即生效）
  'SPOT-POTASH': 'Potassium chloride',
}

// ── 深研项目参数·矿种字段族注册表（修批A）────────────────────────
// 用途：① extract-project-params.mjs 的参数字典/提示词语义来源（下一轮抽取即生效）；
//   ② 报告层「该矿种哪些字段可用」的单一语义表。
// 旁路纪律（零 schema 变更）：全部为 params 级新字段族——只落 project_asset_params 行，
//   project_assets 无对应数字列（PARAM_FIELD_TO_COLUMN 不收录），主表聚合缓存不覆盖。
// 取名约定：含度量的字段名自带宽/口（_pct/_tpa/_kg/_lb），单位见 unit；通用产量/成本
//   （annual_output_amt / cash_cost_usd_unit）用字段名 + unit 列双轨表意（Mt/kt/t、
//   US$/lb、US$/t、US$/wmt），避免每矿种各造一名。
// 本注册表只做「字段-语义-单位」登记（零 LLM 零写库）；具体值落库走
//   extract-project-params.mjs（LLM 抽取）或核对公告后手工播种（seed 脚本，URL 落库纪律）。
export const PROJECT_PARAM_COMMODITY_FIELDS = {
  'SPOT-REE': [
    { field: 'resource_treo_pct', label: '矿产资源量 TREO（稀土氧化物总量）品位（%）', unit: '%' },
    { field: 'resource_p2o5_pct', label: '矿产资源量 P₂O₅ 品位（%）', unit: '%' },
    { field: 'reserve_treo_pct', label: '矿石储量 TREO 品位（%）', unit: '%' },
    { field: 'reserve_p2o5_pct', label: '矿石储量 P₂O₅ 品位（%）', unit: '%' },
    { field: 'ndpr_pct_of_treo', label: 'NdPr（镨钕）占 TREO 比例（%）', unit: '%' },
    { field: 'aisc_full_cost_kg', label: '全成本（C1/AISC，US$/kg 产品；净副产品抵扣口径在 value_text 注明）', unit: 'US$/kg' },
    { field: 'plant_capacity_tpa', label: '年产能（t/a；产能口径在 value_text 注明，如 NdPr 氧化物 tpa）', unit: 't/a' },
    { field: 'wpa_capacity_tpa', label: '副产湿法磷酸（WPA）年产能（t/a）', unit: 't/a' },
    { field: 'wpa_p2o5_pct', label: '副产磷酸（WPA）P₂O₅ 装碱浓度（%）', unit: '%' },
    { field: 'annual_output_amt', label: '年产量（实际产出；Mt/kt/t 见 unit）', unit: 'Mt|kt|t' },
  ],
  'SPOT-CU': [
    { field: 'plant_capacity_tpa', label: '年产能（t/a；铜精矿/阴极铜口径注明）', unit: 't/a' },
    { field: 'annual_output_amt', label: '年产量（实际产出，kt/Mt 见 unit）', unit: 'Mt|kt|t' },
    { field: 'cash_cost_usd_unit', label: 'C1/单位现金成本（US$/lb 或 US$/t，口径注明；含库存口径调整注）', unit: 'US$/lb|US$/t' },
  ],
  'SPOT-IO': [
    { field: 'plant_capacity_tpa', label: '年产能（t/a；铁精矿/权益 100% 口径注明）', unit: 't/a' },
    { field: 'annual_output_amt', label: '年产量（实际产出，Mt/kt 见 unit；权益/100% 口径注明）', unit: 'Mt|kt|t' },
    { field: 'cash_cost_usd_unit', label: 'C1/单位现金成本（US$/t 或 US$/wmt，口径注明）', unit: 'US$/t|US$/wmt' },
  ],
  'SPOT-POTASH': [
    { field: 'plant_capacity_tpa', label: '年产能（t/a；S1/S2 阶段口径注明）', unit: 't/a' },
    { field: 'annual_output_amt', label: '年产量（实际产出，Mt/kt 见 unit）', unit: 'Mt|kt|t' },
    { field: 'cash_cost_usd_unit', label: '单位现金成本（US$/t，口径注明）', unit: 'US$/t' },
  ],
}

/** 注册表展平：字段 → 首个登记的语义（供 extract-project-params.mjs 提示词拼接去重）。 */
export function projectParamHintFor(field) {
  for (const list of Object.values(PROJECT_PARAM_COMMODITY_FIELDS)) {
    for (const it of list) if (it.field === field) return it
  }
  return null
}

// ── T01 金属矿业公司→商品映射（entity_relations 行形状）────────────────────────────
// kind='output'：公司是商品的生产者（商品涨价 → 收入利好）。数组顺序 = 主次：
// 每家公司的边是「主营商品」，商品价格分位按它算（BHP 商品分位锚
// 已按 FY26 收入结构改为铜——铜 290.31 亿美元 > 铁矿石 238.83 亿美元，见 BHP 边注）。
// note/evidence_url 二选一即可（与 entity-relations.mjs 种子同约定）。
// 与既有 32 条种子不重叠（SCCO/SFR.AX 已有 SPOT-CU output 边，此处不重复）。
export const T01_ENTITY_RELATIONS = [
  // 白名单已对齐四类宇宙（港股/ASX/A股 + SPOT 商品）——全库清洗后美股/日股等
  // 非核心实体已剔除，其种子边（BHP/FCX/NEM/CVX/TECK 等）一并移除，防启动播种 re-assert 悬空边。
  // ── 铜 SPOT-CU · BHP 主锚（改序，本数组首条）────────────────────
  // FY26 铜收入>铁矿石，商品分位锚以铜为主。
  // 首边=主营商品口径（build-company-factors.mjs primaryCommodity 取每家公司首条边），
  // 故本行必须排在下方 SPOT-IO→BHP.AX 之前；收入结构依据见铁矿石段 FY26 校注。
  { from_ref: 'SPOT-CU', to_ref: 'BHP.AX', kind: 'output', note: 'Escondida 57.5% 参股 + Pampa Norte', evidence_url: 'https://www.bhp.com' },
  // ── 铁矿石 SPOT-IO ────────────────────────────────────────────────────
  // FY26 收入结构校（来源=BHP FY26年报p21法定口径）：
  // 铜 290.31 亿美元 > 铁矿石 238.83 亿美元——旧句「铁矿石是最大收入来源（WAIO）」
  // 系 FY25 及以前口径，已过时。note 落库值同步更新（builtAt 注 = 本行校时）。
  { from_ref: 'SPOT-IO', to_ref: 'BHP.AX', kind: 'output', note: 'FY26 法定口径：铜 290.31 亿美元 > 铁矿石 238.83 亿美元（来源=FY26 报 21 页）', evidence_url: 'https://www.bhp.com' },
  { from_ref: 'SPOT-IO', to_ref: 'RIO.AX', kind: 'output', note: '铁矿石最大收入来源（Pilbara），另有铜与铝业务', evidence_url: 'https://www.riotinto.com' },
  // ── 铜 SPOT-CU ────────────────────────────────────────────────────────
  
  { from_ref: 'SPOT-CU', to_ref: 'RIO.AX', kind: 'output', note: 'Oyu Tolgoi 66% + Escondida 30% 参股', evidence_url: 'https://www.riotinto.com' },
  { from_ref: 'SPOT-CU', to_ref: '000737.SZ', kind: 'output', note: '北方铜业：铜矿采选冶一体' },
  { from_ref: 'SPOT-CU', to_ref: '0358.HK', kind: 'output', note: '江西铜业：中国最大铜生产商（德兴铜矿）' },
  { from_ref: 'SPOT-CU', to_ref: '600362.SS', kind: 'output', note: '江西铜业 A 股（德兴铜矿）' },
  { from_ref: 'SPOT-CU', to_ref: '0661.HK', kind: 'output', note: '中国大冶有色：铜冶炼与精炼' },
  { from_ref: 'SPOT-CU', to_ref: '1208.HK', kind: 'output', note: '五矿资源 MMG：Las Bambas（秘鲁，全球最大铜矿之一）', evidence_url: 'https://www.mmg.com' },
  { from_ref: 'SPOT-CU', to_ref: '601168.SS', kind: 'output', note: '西部矿业：铜铅锌矿' },
  { from_ref: 'SPOT-CU', to_ref: '2899.HK', kind: 'output', note: '紫金矿业：卡莫阿-卡库拉/巨龙铜业——铜产量全球前列', confidence: 'medium' },
  { from_ref: 'SPOT-CU', to_ref: '601899.SS', kind: 'output', note: '紫金矿业 A 股：卡莫阿-卡库拉/巨龙铜业', confidence: 'medium' },
  // ── 金 SPOT-AU ────────────────────────────────────────────────────────
  { from_ref: 'SPOT-AU', to_ref: 'NEM.AX', kind: 'output', note: 'Newmont CDI（与 NEM 同一公司）', evidence_url: 'https://www.newmont.com' },
  { from_ref: 'SPOT-AU', to_ref: '2899.HK', kind: 'output', note: '紫金矿业：金铜为主（中国最大黄金生产商）', evidence_url: 'https://www.zjky.cn' },
  { from_ref: 'SPOT-AU', to_ref: '601899.SS', kind: 'output', note: '紫金矿业 A 股：金铜为主', evidence_url: 'https://www.zjky.cn' },
  { from_ref: 'SPOT-AU', to_ref: 'LRV.AX', kind: 'output', note: 'Larvotto：Hillgrove 金锑矿（金为主、锑副产）', confidence: 'medium' },
  // ── 银 SPOT-AG（深研「SVL级」缺口补链）──────────────────────
  // 深研样板票 SVL.AX（Silver Mines，Bowdens银矿极东NSW，DFS：储量升至93.5Moz银）。
  // 同品类可比票 ASL.AX（Andean Silver）/SS1.AX（Sun Silver，Maverick Springs）尚未建实体
  // （entities 无行——可比公司行有先例：SS1/ASL 若已 tracked 直接引 company_ref，
  // 建实体后加边即自动入 T01_TICKERS 分位计算）；ADT（Adriatic Metals）已被 Dundee Precious
  // Metals 收购退市（tracked=0 先例档，无持仓视角，不加边）——防启动播种 re-assert 悬空边。
  { from_ref: 'SPOT-AG', to_ref: 'SVL.AX', kind: 'output', note: 'Bowdens 银矿是 Silver Mines 核心资产（2026-07-22 DFS：储量升至 93.5Moz 银）', evidence_url: 'https://www.silvermines.com.au' },
  // ── 铝 SPOT-AL ────────────────────────────────────────────────────────
  { from_ref: 'SPOT-AL', to_ref: 'S32.AX', kind: 'output', note: 'South32：Hillside 铝冶炼/Worsley 氧化铝为主', evidence_url: 'https://www.south32.net' },
  { from_ref: 'SPOT-AL', to_ref: 'RIO.AX', kind: 'output', note: '力拓铝业务（BC Works/Kitimat 等）', evidence_url: 'https://www.riotinto.com' },
  // ── 锌 SPOT-ZN ────────────────────────────────────────────────────────
  { from_ref: 'SPOT-ZN', to_ref: '000688.SZ', kind: 'output', note: '国城矿业：锌铅矿（东升庙）' },
]

// ── T04 大宗能源预置边（设计文档补链清单，四类宇宙内）───────────────
// 批 4b 修复（v2已知问题）：此前混在 T01_ENTITY_RELATIONS 尾部，
// 导致成员判定「to_ref 去重」把 0857.HK/601857.SS 两只石油股误标 template=''。
// 拆为独立集合：T04 模板未建，两只暂不标 template（其油价分位计算不受影响——
// 商品映射仍正确，价格分位照常按 SPOT-OIL 算）。
export const T04_ENTITY_RELATIONS = [
  { from_ref: 'SPOT-OIL', to_ref: '0857.HK', kind: 'output', note: '中国石油：油气勘探生产' },
  { from_ref: 'SPOT-OIL', to_ref: '601857.SS', kind: 'output', note: '中国石油 A 股：油气勘探生产' },
]

// ── 模板成员判定（ticker 级白名单）────────────────────────────────────────
// T01 成员 = T01_ENTITY_RELATIONS 的 to_ref 去重；T04 同理。脚本侧（build-company-factors.mjs /
// build-company-factors-4b.mjs）一律消费这两个 Set，不得再自己遍历数组去重——单一口径
// 防再犯「T04 预置边混入」类错误。
export const T01_TICKERS = new Set(T01_ENTITY_RELATIONS.map((r) => r.to_ref))
export const T04_TICKERS = new Set(T04_ENTITY_RELATIONS.map((r) => r.to_ref))

// ── T12/T13 医药生物科技：ClinicalTrials.gov sponsor 映射────────
// 依据 v1 设计文档 （T12 制药大药企 / T13 生物科技与器械诊断）落地第一个要素：
// 管线催化日历（L1·live，ClinicalTrials.gov API v2 免费无 key，JSON 直接映射零 LLM）；
// 现金跑道/财务健康/价格动量/事件密度继承通用四要素（inheritsGeneral）。
// 专利悬崖（FDA 橙皮书）留 todo（免费下载接入后填）。
//
// API 实测口径：
//  - 参数名是 query.spons（不是 query.sponsor——后者 400 「unknown parameter」）；
//    检索词匹配 sponsor/collaborator 名称（含片段匹配），https://clinicaltrials.gov/api/v2/studies
//  - pageSize=1000 单页全量（实测 Hengrui 911 / Dizal 45 / Tasly 70 / Huadong 108 /
//    Bloomage 3 / China Resources 12，均无 nextPageToken）；本次逐公司 1 请求/1 天
//  - fields 用短名（NCTId/BriefTitle/OverallStatus/Phase/StudyType/EnrollmentInfo/
//    PrimaryCompletionDate）与点路径混用均可；Phase 短名落 designModule.phases 数组
//
// 宇宙口径：站内 tracked 医药票全为 A 股/港股。sponsor 检索词用 ClinicalTrials 注册的
// 英文 sponsor 名碎片（如 000739.SZ 库名「APELOA PHARMA」实际注册名「Huadong Medicine」）
// ——映射必须 ticker 级手写白名单，不能按库名/行业猜（T01 同款纪律）。
//
// ── sponsor 词族实测（医药深研批A：6家 → 11家）──────────────────
// 检索参数 query.spons 是**片段匹配**（命中 sponsor 或 collaborator 名），故单一检索词
// 即可覆盖族内全部主体；sponsorFamily 记录该 ticker 的**注册主体名实测值**（报告/复核用），
// sponsor 字段仍是脚本消费的单一检索词（不改下游 build-company-factors-clinicaltrials.mjs）。
//  - 存量 6 家词族 = company_factors.industry.clinicalCatalystCalendar 的 leadSponsor 实测
//    （零新增请求；3320.HK 例外见其 familyNote）。
//  - 新增 5 家逐家 1 次 CT.gov query.spons GET（本批共 6 次公开 GET，含 1 次反例）：
//      CSPC=365 / Akeso=184 / Baili=135 / Kelun=73 / Harbour BioMed=17 / Biocytogen=0
//  - **反例（注册名 ≠ 库名，禁止按库名猜）**：
//      688506.SS 库名「SICHUAN BIOKIN PHARMACEUTICAL C」→ "Sichuan Biokin"=0，
//      实测注册名「Sichuan Baili Pharmaceutical Co., Ltd.」=135（须用 Baili）；
//      2315.HK 百奥赛图 "Biocytogen"=0 命中 → **本批不进白名单**（0 命中加进去只产空日历，
//      注册名待下批 1 次 GET 补测，候选 "Eucure"）。
//  - A+H 同主体去重：600276.SS ↔ 1276.HK（恒瑞医药 A/H 同一 sponsor，只留 A 股一条）；
//    1093.HK 石药为 H 股单主体（无同名 A 股上市主体）。
//  - CXO/流通/器械（2359.HK/2269.HK/2268.HK/0241.HK/6618.HK/600055.SS 等）无自有管线，不进。
//  - codePrefixes = 该 ticker 药物代码前缀（CT.gov/公告标题实测），供 pipeline_assets 抽取
//    与公告标题解析用；[] = 尚未观察到代码（该票暂不产管线资产行）。
export const T12T13_TRIAL_SPONSORS = [
  {
    ticker: '600276.SS', sponsor: 'Hengrui', template: 'T12', nameCn: '恒瑞医药',
    codePrefixes: ['SHR', 'HRS', 'HR'],
    sponsorFamily: ['Jiangsu HengRui Medicine Co., Ltd.', 'Shanghai Hengrui Pharmaceutical Co., Ltd.', 'Guangdong Hengrui Pharmaceutical Co., Ltd'],
    familyTotalCount: 911, familySource: 'company_factors live 2026-09-09',
    note: '恒瑞医药（Jiangsu Hengrui Medicine）；A+H 同主体去重：H 股 1276.HK 同 sponsor，不另列',
  },
  {
    ticker: '600535.SS', sponsor: 'Tasly', template: 'T12', nameCn: '天士力',
    codePrefixes: ['TSL'],
    sponsorFamily: ['Tasly Pharmaceutical Group Co., Ltd', 'Tasly Biopharmaceuticals Co., Ltd.', 'Tasly Pharmaceuticals, Inc.'],
    familyTotalCount: 70, familySource: 'company_factors live 2026-09-09',
    note: '天士力（Tasly Pharmaceutical Group）',
  },
  {
    ticker: '000739.SZ', sponsor: 'Huadong', template: 'T12', nameCn: '华东医药',
    codePrefixes: ['HDM', 'QL'],
    sponsorFamily: ['Hangzhou Zhongmei Huadong Pharmaceutical Co., Ltd.'],
    familyTotalCount: 108, familySource: 'company_factors live 2026-09-09',
    note: '华东医药（Huadong Medicine；datapro 库名 APELOA PHARMA）',
  },
  {
    ticker: '3320.HK', sponsor: 'China Resources', template: 'T12', nameCn: '华润医药',
    codePrefixes: [],
    sponsorFamily: [],
    familyTotalCount: 12, familySource: 'company_factors live 2026-09-09',
    familyNote: '活跃日历切片仅见医院/研究者（12 条系 collaborator 命中），控股集团主体注册名未观察到——下批 1 次 CT.gov GET 复核',
    note: '华润医药（China Resources Pharmaceutical Group，控股；子公司试验或漏检）',
  },
  {
    ticker: '688192.SS', sponsor: 'Dizal', template: 'T13', nameCn: '迪哲医药',
    codePrefixes: ['DZD'],
    sponsorFamily: ['Dizal Pharmaceuticals', 'Dizal (Jiangsu) Pharmaceutical Co., Ltd.'],
    familyTotalCount: 45, familySource: 'company_factors live 2026-09-09',
    note: '迪哲医药（Dizal Pharmaceuticals）',
  },
  {
    ticker: '688363.SS', sponsor: 'Bloomage', template: 'T13', nameCn: '华熙生物',
    codePrefixes: [],
    sponsorFamily: ['Bloomage Biotechnology Corp., Ltd.'],
    familyTotalCount: 3, familySource: 'company_factors live 2026-09-09',
    note: '华熙生物（Bloomage Biomedical；GICS 标 Specialty Chemicals，实为生物材料）',
  },
  // ── 新增 5 家（CT.gov 逐家实测，见上方词族实测注）────────────────
  {
    ticker: '1093.HK', sponsor: 'CSPC', template: 'T12', nameCn: '石药集团',
    codePrefixes: ['SYH', 'SYS', 'HB', 'JMT', 'DP'],
    sponsorFamily: [
      'CSPC ZhongQi Pharmaceutical Technology Co., Ltd.',
      'CSPC Megalith Biopharmaceutical Co.,Ltd.',
      'CSPC Ouyi Pharmaceutical Co., Ltd.',
      'CSPC Zhongnuo Pharmaceutical (Shijiazhuang) Co., Ltd.',
      'CSPC Baike (Shandong) Biopharmaceutical Co., Ltd.',
    ],
    familyTotalCount: 365, familySource: 'CT.gov query.spons=CSPC 2026-09-09',
    familyNote: '族外 collaborator 命中：Shanghai JMT-Bio Inc.(5) / Conjupro Biotherapeutics, Inc.(5)——不含 CSPC 字样，靠 collaborator 匹配进 365',
    drugAliases: [
      { key: 'SYS6090', aliases: ['JMT108'], note: '公告原文「SYS6090（JMT108）」同资产双代码' },
      { key: '安尼妥单抗', aliases: ['安尼妥单抗'], note: '无英文代码，以中文名做键（公告原文）' },
    ],
    note: '石药集团（CSPC Pharmaceutical Group，H 股单主体）',
  },
  {
    ticker: '9926.HK', sponsor: 'Akeso', template: 'T13', nameCn: '康方生物',
    codePrefixes: ['AK'],
    sponsorFamily: ['Akeso', 'Akesobio Australia Pty Ltd'],
    familyTotalCount: 184, familySource: 'CT.gov query.spons=Akeso 2026-09-09',
    note: '康方生物（Akeso Inc.）',
  },
  {
    ticker: '688506.SS', sponsor: 'Baili', template: 'T13', nameCn: '百利天恒',
    codePrefixes: ['BL', 'SI'],
    sponsorFamily: ['Sichuan Baili Pharmaceutical Co., Ltd.'],
    familyTotalCount: 135, familySource: 'CT.gov query.spons=Baili 2026-09-09',
    familyNote: '库名 SICHUAN BIOKIN → "Sichuan Biokin"=0 反例；注册名须用 Baili',
    note: '百利天恒（Sichuan Baili Pharmaceutical；US 子主体 SystImmune 未在 135 条内出现，留观察）',
  },
  {
    ticker: '6990.HK', sponsor: 'Kelun', template: 'T13', nameCn: '科伦博泰',
    codePrefixes: ['KL', 'SKB'],
    sponsorFamily: [
      'Sichuan Kelun-Biotech Biopharmaceutical Co., Ltd.',
      'Hunan Kelun Pharmaceutical Co., Ltd.',
      'Sichuan Kelun Pharmaceutical Research Institute Co., Ltd.',
      'Sichuan Kelun Pharmaceutical Co.,Ltd.',
      'Klus Pharma Inc.',
    ],
    familyTotalCount: 73, familySource: 'CT.gov query.spons=Kelun 2026-09-09',
    note: '科伦博泰（Kelun-Biotech；母体科伦药业 002422.SZ 为另一主体，不并入）',
  },
  {
    ticker: '2142.HK', sponsor: 'Harbour BioMed', template: 'T13', nameCn: '和铂医药',
    codePrefixes: ['HBM'],
    sponsorFamily: ['Harbour BioMed (Guangzhou) Co. Ltd.', 'Harbour BioMed US, Inc.'],
    familyTotalCount: 17, familySource: 'CT.gov query.spons=Harbour BioMed 2026-09-09',
    note: '和铂医药（Harbour BioMed）',
  },
]
export const T12_TICKERS = new Set(T12T13_TRIAL_SPONSORS.filter((s) => s.template === 'T12').map((s) => s.ticker))
export const T13_TICKERS = new Set(T12T13_TRIAL_SPONSORS.filter((s) => s.template === 'T13').map((s) => s.ticker))

const CLINICAL_CATALYST_FACTOR = {
  id: 'clinicalCatalystCalendar', name: '管线催化日历（临床）', layer: 'L1', status: 'live',
  source: 'ClinicalTrials.gov API v2（query.spons 按 sponsor 名检索，免费无 key）',
  algo: 'sponsor 全试验 → 活跃（RECRUITING 等）且干预型（INTERVENTIONAL）过滤 → 阶段（Phase 2/3 readout）与主完成日期映射为催化类型；未来 12 月内主完成日期 → 日历（催化剂类型：phase3-readout > phase2-readout > phase1-readout > other）',
  predicts: '正/负 readout → 二值股价事件（±20-50%）；III 期失败 → 砍管线/裁员/出售资产连锁；PDUFA 临近 → 波动率抬升',
  update: '每日增量重跑 scripts/build-company-factors-clinicaltrials.mjs（免费，成本近零；幂等整字段覆盖）',
}
export const CLINICAL_CATALYST_FACTOR_DEF = CLINICAL_CATALYST_FACTOR

const PATENT_CLIFF_FACTOR = {
  id: 'patentCliff', name: '专利悬崖日历', layer: 'L2', status: 'todo',
  source: 'FDA 橙皮书（免费下载）+ 年报披露',
  algo: '主要产品专利/独占期到期日 → 到期前 12 月仿制药冲击预期',
  predicts: '仿制药冲击、M&A 补管线（buy to replace）',
  update: 'todo：橙皮书接入后（免费单文件下载，留待下一批）',
}

// ── T05 银行：FFIEC UBPR 银行绩效（第二版模板组·第三组；backlog 已定案）──────
// 依据 backlog：银行（JPM）无 T05 要素时预测注入稀薄、模型正确缄默——银行预测
// 的质与量都卡在 T05；FFIEC UBPR（Uniform Bank Performance Report）免费结构化、一次覆盖
// 80% 美国银行。零 LLM：UBPR 是监管结构化指标，直接映射。
//
// 数据源实测与路径定案（09-07/09-08，data-pipeline逐通道curl实测）：
// - C：FFIEC PWS 注册 token——无法完成注册（关闭，弃用为前置；脚本与
//    mapUbprDataToFactors 保留作备用）。
// - B：**FDIC Call Report 公开批量（主源）**：
//    https://www.fdic.gov/foia/ris/risdata/csv/ris2403-ris2606-csv.zip（186.7MB，无注册无 key，
//    覆盖 2024Q1–2026Q2；每季度 RAT*.CSV = FDIC 出版比值 NIMY/DEPY1/LNLSDEPR/RBCRWAJ/
//    RBC1RWAJ/RBCT1CER/NPERFV——UBPR 同源派生，五要素全量出版值、零计算。构建脚本
// scripts/build-company-factors-banks-fdic.mjs。
// - B'：FDIC BankFind API（api.fdic.gov/banks/financials）——此后公告需 data.gov
//    API key（UI 横幅；keyless 宽限期内字段同 B，脚本 --api 分支留作备用）。
// - A：SEC EDGAR XBRL（scripts/build-company-factors-banks-xbrl.mjs）——
//    实测**不能**一次覆盖五要素（JPM 2/5、BAC 3/5、WFC 1/5、C 0/5：us-gaap 无净息差/实际
//    资本充足率概念；JPM 10-Q MD&A 披露 avg EEA + FTE net yield 2.40% 但未打 XBRL 标签）——
//    留作 GAAP 补充口径，不作主源（口径差异见各脚本头注）。
//  - www.ffiec.gov（UBPR Hub/每银行报告页/ubprdata 目录）→ 403：F5 WAF 拦非美 IP；
//    cdr.ffiec.gov BulkData/Institution Reports → PWS 登录会话，无静态 URL。
//
// 成员判定（ticker 级白名单，T01 同款纪律）：按「受保存存款机构级 UBPR」覆盖——仅四大行
// 保险银行存款集团（JPM/BAC/C/WFC——GS/MS 无可保银行子公司，无 UBPR 行，不入白名单）。
// bankName = UBPR 报告主体名（PWS 按名检索，cert/RSSD 以检索结果为准，不手写硬编码 ID）。
export const T05_US_BANKS = [
  { ticker: 'JPM', bankName: 'JPMorgan Chase Bank', note: 'JPMorgan Chase & Co. 保险银行子公司' },
  { ticker: 'BAC', bankName: 'Bank of America', note: 'Bank of America Corporation 保险银行子公司' },
  { ticker: 'C', bankName: 'Citibank', note: 'Citigroup Inc. 保险银行子公司' },
  { ticker: 'WFC', bankName: 'Wells Fargo Bank', note: 'Wells Fargo & Company 保险银行子公司' },
]
export const T05_TICKERS = new Set(T05_US_BANKS.map((b) => b.ticker))

/**
 * UBPR 规范记录 → 银行五要素 payload（纯函数，零 import；同输入同输出，幂等）。
 * record（脚本侧适配层已归一化）：{
 *   quarter: '2026Q2', bankName: 'JPMorgan Chase Bank',
 *   netInterestMarginPct: 2.5,          // 净息差 %（年化，净利息收入 ÷ 平均生息资产）
 *   nonperformingLoanPct: 0.61,         // 不良率 %（非应计 + 90 天以上逾期 ÷ 贷款总额）
 *   totalRiskBasedCapitalPct: 15.6,     // 总资本充足率 %（风险加权资本）
 *   depositsCurrent: 2500000,           // 期末存款（千美元，UBPR 原始单位）——单位以适配层归一
 *   depositsYoyAgo: 2400000,            // 上年同期存款
 *   netLoansAndLeases: 1300000,         // 净贷款与租赁
 *   totalDeposits: 2500000,             // 存款总额（贷存比分母）
 * }
 * 返回 company_factors.payload.industry.bankFactors 的 payload 形状。数值同为 %（
 * depositGrowthYoy 与 loanToDepositRatio 由原始值算出后转 %）。任何字段缺失 → 该字段
 * status='missing'（合法结果不是失败，下个季度报告自动补齐）。
 */
export function mapUbprDataToFactors(record, asOf) {
  const base = {
    quarter: record?.quarter ?? null, asOf, status: 'ok',
    source: 'FFIEC UBPR (cdr.ffiec.gov PWS)',
  }
  if (!record || !record.quarter) return { ...base, status: 'no-data', note: '无 UBPR 规范记录（记录未取到或结构不符）' }
  // ⚠ Number(null) === 0 陷阱（同族第七处，修）：旧实现只判 `Number.isFinite(Number(v))`
  // → null/undefined 变 0 且有限 → 该字段被渲染成 **0%**（status='ok'）而不是 status='missing'
  // ——「无数据」冒充「零值」。且**调用点的算术更毒**：`Number(record.depositsCurrent)` 遇 null
  // 得 0 → `0/上年同期 - 1 = -100%` → 写进要素的**假增长率 -100%**（下游 prompt 按事实渲染）。
  // 修法：val 先判空（与本文件另两份同形实现 mapXbrl/mapFdic 对齐——那两份本就带空值判断），
  // 且两处算术**先判输入在场再算**（同 mapXbrl 的写法），不靠「NaN/Infinity 恰好不是有限值」兜底。
  // 注：本文件三份同形 val 建议后续收敛为一份（只修漏判的这份，不扩大改动面）。
  const val = (v, round = 2) => {
    if (v == null || v === '') return null
    if (!Number.isFinite(Number(v))) return null
    return Math.round(Number(v) * 10 ** round) / 10 ** round
  }
  const depositGrowthYoy = record.depositsCurrent != null && record.depositsYoyAgo != null
    ? val((Number(record.depositsCurrent) / Number(record.depositsYoyAgo) - 1) * 100)
    : null
  const loanToDepositRatio = record.netLoansAndLeases != null && record.totalDeposits != null
    ? val((Number(record.netLoansAndLeases) / Number(record.totalDeposits)) * 100)
    : null
  const ratio = (v, key, label, note) => {
    const value = val(v)
    if (value == null) return { key, label, status: 'missing', note: `${label}：UBPR 该字段缺失` }
    return { key, label, valuePct: value, unit: '%', status: 'ok', ...(note ? { note } : {}) }
  }
  return {
    ...base,
    name: record.bankName ?? null,
    ratios: {
      netInterestMargin: ratio(record.netInterestMarginPct, 'netInterestMargin', '净息差', '连续 3 季下行 → 盈利承压（信贷定价/负债成本）'),
      nonPerformingRatio: ratio(record.nonperformingLoanPct, 'nonPerformingRatio', '不良率', '>1.5% → 信用压力抬升，拨备侵蚀利润'),
      totalCapitalRatio: ratio(record.totalRiskBasedCapitalPct, 'totalCapitalRatio', '资本充足率', '<10.5% → 资本压力，融资/停回购概率上升'),
      depositGrowthYoy: ratio(depositGrowthYoy, 'depositGrowthYoy', '存款增速（同比）', '显著负增长 → 资金成本上升/流动性收紧'),
      loanToDepositRatio: ratio(loanToDepositRatio, 'loanToDepositRatio', '贷存比', '高位 → 扩张激进/流动性依赖批发性资金'),
    },
    note: 'UBPR = Uniform Bank Performance Report（FFIEC 监管公开报告）。单位：金额千美元（适配层归一）；比值一律 %。',
  }
}

/**
 * SEC EDGAR XBRL 派生记录 → 银行五要素 payload（纯函数，零 import；同输入同输出，幂等）。
 * 与 mapUbprDataToFactors 同一输出契约（同键名/同比值语义），仅来源与缺失原因各自标注。
 * record（脚本侧适配层已归一化，金额单位：美元——UBPR 路径为千美元，适配层归一）：{
 *   quarter: '2026Q2', bankName: 'JPMorgan Chase Bank',
 *   netInterestMarginPct: null,          // XBRL 恒 null（us-gaap 无该概念，原因走 _missing）
 *   nonperformingLoanPct: 0.63,          // 非应计 + 90 天以上逾期 ÷ 毛贷款（BeforeAllowance）
 * totalRiskBasedCapitalPct: null, // 标准概念公司后停用（陈旧不可用）
 *   depositsCurrent: 2713700000000,      // us-gaap:Deposits 期末瞬时（美元）
 *   depositsYoyAgo: 2562380000000,       // 上年同期
 *   netLoansAndLeases: 1516310000000,    // 净贷款（AfterAllowance，与资产负债表净额行一致）
 *   totalDeposits: 2713700000000,
 *   _missing: { netInterestMargin: '缺失原因（SEC 未打标/概念无标签）', ... },
 * }
 * 字段缺失（null/undefined）→ 对应 ratio status='missing'（合法结果不是失败），
 * note 取 _missing 上的原因（脚本侧按银行/概念实测记录）。
 */
export function mapXbrlDataToFactors(record, asOf) {
  const base = {
    quarter: record?.quarter ?? null, asOf, status: 'ok',
    source: 'SEC EDGAR XBRL (data.sec.gov, us-gaap)', sourceKind: 'sec-xbrl',
  }
  if (!record || !record.quarter) return { ...base, status: 'no-data', note: '无 XBRL 数据（该期未打标，见构建脚本头注矩阵）' }
  const val = (v, round = 2) => {
    if (v == null || !Number.isFinite(Number(v))) return null
    return Math.round(Number(v) * 10 ** round) / 10 ** round
  }
  const missNote = (key) => record._missing?.[key] ?? `${key}：SEC XBRL 未打标`
  const ratio = (v, key, label, note) => {
    const value = val(v)
    if (value == null) return { key, label, status: 'missing', note: missNote(key) }
    return { key, label, valuePct: value, unit: '%', status: 'ok', ...(note ? { note } : {}) }
  }
  const depositGrowthYoy = record.depositsCurrent != null && record.depositsYoyAgo != null
    ? val((Number(record.depositsCurrent) / Number(record.depositsYoyAgo) - 1) * 100)
    : null
  const loanToDepositRatio = record.netLoansAndLeases != null && record.totalDeposits != null
    ? val((Number(record.netLoansAndLeases) / Number(record.totalDeposits)) * 100)
    : null
  return {
    ...base,
    name: record.bankName ?? null,
    ratios: {
      netInterestMargin: ratio(record.netInterestMarginPct, 'netInterestMargin', '净息差', '连续 3 季下行 → 盈利承压（信贷定价/负债成本）'),
      nonPerformingRatio: ratio(record.nonperformingLoanPct, 'nonPerformingRatio', '不良率', '>1.5% → 信用压力抬升，拨备侵蚀利润'),
      totalCapitalRatio: ratio(record.totalRiskBasedCapitalPct, 'totalCapitalRatio', '资本充足率', '<10.5% → 资本压力，融资/停回购概率上升'),
      depositGrowthYoy: ratio(depositGrowthYoy, 'depositGrowthYoy', '存款增速（同比）', '显著负增长 → 资金成本上升/流动性收紧'),
      loanToDepositRatio: ratio(loanToDepositRatio, 'loanToDepositRatio', '贷存比', '高位 → 扩张激进/流动性依赖批发性资金'),
    },
    note: `SEC EDGAR XBRL 派生（GAAP/披露口径）：不良率=非应计+90 天以上逾期÷毛贷款；贷存比=净贷款÷存款；存款增速=期末÷上年同期−1。与 FFIEC UBPR 监管口径差异（UBPR 含监管调整）见 scripts/build-company-factors-banks-xbrl.mjs 头注；金额单位美元${record._freq ? `；${record._freq}` : ''}。`,
  }
}

/**
 * FDIC Call Report（公开批量，RIS/RAT 出版比值）记录 → 银行五要素 payload（纯函数，零 import）。
 * 与 mapUbprDataToFactors/mapXbrlDataToFactors 同一输出契约（五键 ratios + source/sourceKind/
 * note），仅来源与口径各自标注——FDIC Call Report 与 UBPR 同源（监管报表派生），但 NPERFV 为
 * FDIC「非现行资产率」口径（分母=总资产），与 UBPR 贷款口径不良率不同，note 必须明示。
 * record（脚本侧适配层已归一化；数值全部 FDIC 出版值，零站点计算）：{
 *   quarter: '2026Q2', bankName: 'JPMorgan Chase Bank',
 *   netInterestMarginPct: 2.88,           // RAT.NIMY——净息差 %（UBPR 同门：NII 年化 ÷ 平均生息资产，含应计调整）
 *   nonperformingPct: 0.32,               // RAT.NPERFV——非应计+逾期 90 天+OREO ÷ 总资产 %（FDIC 口径）
 *   totalRiskBasedCapitalPct: 16.21,      // RAT.RBCRWAJ——总风险加权资本 ÷ 风险加权资产 %
 *   tier1RiskBasedCapitalPct: 15.03,      // RAT.RBC1RWAJ——Tier 1（注记用，不进 ratios 五键）
 *   depositGrowthYoyPct: 5.66,            // RAT.DEPY1——存款总额同比 %（FDIC 出版）
 *   loansToDepositPct: 54.45,             // RAT.LNLSDEPR——净贷款与租赁 ÷ 存款总额 %（FDIC 出版）
 *   _missing: { key: '缺失原因' },        // 语义同 mapXbrl：缺失是合法结果，not 失败
 * }
 */
export function mapFdicDataToFactors(record, asOf) {
  const base = {
    quarter: record?.quarter ?? null, asOf, status: 'ok',
    source: 'FDIC Call Report（公开）', sourceKind: 'fdic-call-report',
  }
  if (!record || !record.quarter) return { ...base, status: 'no-data', note: '无 FDIC Call Report 数据（该期未出版或无行）' }
  const val = (v, round = 2) => {
    if (v == null || !Number.isFinite(Number(v))) return null
    return Math.round(Number(v) * 10 ** round) / 10 ** round
  }
  const missNote = (key) => record._missing?.[key] ?? `${key}：FDIC Call Report 该期缺失`
  const ratio = (v, key, label, note) => {
    const value = val(v)
    if (value == null) return { key, label, status: 'missing', note: missNote(key) }
    return { key, label, valuePct: value, unit: '%', status: 'ok', ...(note ? { note } : {}) }
  }
  const tier1 = val(record.tier1RiskBasedCapitalPct)
  return {
    ...base,
    name: record.bankName ?? null,
    ratios: {
      netInterestMargin: ratio(record.netInterestMarginPct, 'netInterestMargin', '净息差',
        'FDIC 监管口径（UBPR 同源，含应计调整，非 GAAP/FTE——与 10-Q MD&A FTE net yield 差异属口径差）；连续 3 季下行 → 盈利承压（信贷定价/负债成本）'),
      nonPerformingRatio: ratio(record.nonperformingPct, 'nonPerformingRatio', '不良率',
        'FDIC 口径 NPERFV=非应计+逾期 90 天及以上+OREO ÷ 总资产（非贷款分母，与 XBRL/UBPR 贷款口径不良率不可直接比）；>1.5% → 信用压力抬升'),
      totalCapitalRatio: ratio(record.totalRiskBasedCapitalPct, 'totalCapitalRatio', '资本充足率（总风险加权）',
        `总额口径（RBCRWAJ${tier1 != null ? `；Tier 1 ${tier1}%` : ''}）；<10.5% → 资本压力，融资/停回购概率上升`),
      depositGrowthYoy: ratio(record.depositGrowthYoyPct, 'depositGrowthYoy', '存款增速（同比）',
        '显著负增长 → 资金成本上升/流动性收紧'),
      loanToDepositRatio: ratio(record.loansToDepositPct, 'loanToDepositRatio', '贷存比',
        '高位 → 扩张激进/流动性依赖批发性资金'),
    },
    note: `FDIC/FFIEC Call Report 监管报表公开数据（银行子公司口径，UBPR 同源；数值为 FDIC 出版比值 RAT.NIMY/DEPY1/LNLSDEPR/RBCRWAJ，金额单位千美元——与 GAAP 合并口径不同：JPM 10-Q MD&A FTE net yield 2.40% vs FDIC NIMY 2.88% 属主体层级+FTE/应计口径差）。NPERFV 分母=总资产（FDIC 非现行资产率，非贷款口径）。`,
  }
}

// ── 汽车 T11：月度交付（产销）要素族（第二版模板组·最后一项）──────────────────

// （调研已结案：汽车主路径 = 已在库公告源的**月度交付公告正文抽取**——A 股 巨潮/东财
// 产销快报（002594.SZ 等）、港股 HKEX 自愿公告（2015.HK 等）；行业级（中汽协
// auto-stats.org.cn / 乘联会 cpcaauto.com）免费替代但**本机（墨尔本）不可达**——
// 实测：auto-stats 000 超时、cpcaauto.com 403 → 待线上（香港 ECS）实测
// 收口，未承诺；零采购。）
//
// 公司级成员判定（T01 纪律：ticker 级手写白名单，按已有 automotive entities 可证者，
// 不猜）：白名单依据 = 站内 entities 表已有实体（type=company、tracked=1）+ 东财
// 公告列表/内容 API 实测可达可全文（data-pipeline逐一验证）。
// 排除（有实体不入 T11，理由各注）：
//   - 0285.HK 比亚迪电子：电子制造（GICS Electronic Components，苹果链代工），非整车；
//   - 1810.HK 小米集团：消费电子为主，月度交付走公司媒体渠道（微博/新闻稿），非
// 交易所公告路径——本批公告抽取无源（不入，留待媒体回填/ 评估）；
//   - TSLA：featured 非 tracked；美股季度制 press release，不在站内四类宇宙公告源；
//   - 600557.SS 康缘药业：名称误配（KANION 含 NIO 子串命中检索），非汽车实体。
//
// 口径诚实标注（跨公司比较注意）：LiAuto/NIO/XPeng 为「交付」（终端交付口径）；
// BYD/GWM/JAC/SERES/Geely 为「产销快报/销量」（厂家产销或批发口径）——measure 字段
// 明示，跨公司集合用同口径子集。
export const T11_AUTO_COMPANIES = [
  { company: 'BYD', canonical: '002594.SZ', altTickers: ['1211.HK'], measure: 'sales', note: '比亚迪：A 股 002594.SZ 月度「产销快报」（实测 2026-08 快报 2026-09-02 东财全文可解析，10 值表=产量/销量×本月/去年同期/本年累计/去年累计/累计同比 + 出口句）；1211.HK 为 H 股同公司（「自愿公告…产销快报」同源，列为 alt 兜底）' },
  { company: 'Geely', canonical: '0175.HK', altTickers: [], measure: 'sales', note: '吉利汽车：HKEX「未经审核之二零二六年八月销量」月销量公告（东财 H 列表 5 位补零 00175/02015 有效；表尾总行 6 值 + 纯电/插混/出口子行）' },
  { company: 'LiAuto', canonical: '2015.HK', altTickers: [], measure: 'delivery', note: '理想汽车：HKEX 自愿公告「交付更新资料」（调研档明示主路径；实测 2026-08 公告 2026-09-01，正文「交付新車X輛」+累计交付量；中文版无同比句，同比由历史序列派生）' },
  { company: 'NIO', canonical: '9866.HK', altTickers: [], measure: 'delivery', note: '蔚来：HKEX 自愿公告「交付更新资料」（实测含「交付X輛汽車，同比增長Y%」）' },
  { company: 'XPeng', canonical: '9868.HK', altTickers: [], measure: 'delivery', note: '小鹏汽车：HKEX 自愿公告「智能车交付数据」（实测含「共交付新車X輛，同比增長Y%」）' },
  { company: 'GWM', canonical: '2333.HK', altTickers: [], measure: 'sales', note: '长城汽车：HKEX 自愿公告「2026年8月产销快报」（A 股 601633.SS 同源、未 tracked——公告快报含 12 值产销表（销量 6 + 产量 6）+「8月新能源車銷售X台」句）' },
  { company: 'JAC', canonical: '600418.SS', altTickers: [], measure: 'sales', note: '江淮汽车：A 股「产、销快报」（站内事件已见 7 月快报；产量/销量两组 6 值合计块 + 新能源乘用车子行——新能源口径=乘用车）' },
  { company: 'SERES', canonical: '601127.SS', altTickers: ['9927.HK'], measure: 'sales', note: '赛力斯：A 股「2026年8月份产销快报」（站内事件已见；8 值表=产量/销量×本月/本月同比/本年累计/累计同比；9927.HK 为 H 股同源 alt）' },
]
export const T11_TICKERS = new Set(T11_AUTO_COMPANIES.flatMap((c) => [c.canonical, ...c.altTickers]))

export const AUTO_SIDECAR = 'industry-auto.json' // 相对 server/ 目录（与 industry-semi.json 同乡）

// T11 公司级要素（L3 公司营运景气；装配进 TEMPLATES.T11，数据 = 公告正文抽取的月度序列）
export const AUTO_MONTHLY_DELIVERY_FACTOR = {
  id: 'monthlyDelivery',
  name: '月度交付/产销景气',
  layer: 'L3',
  status: 'live',
  source: '月度交付公告正文抽取（东财公告内容 API：A 股产销快报 + 港股 HKEX 自愿公告；零 LLM 纯函数解析，全年免费）',
  algo: '月度交付/产销总量（辆）+ 同比（公告明示或去年同期绝对值推算）+ 环比（历史序列派生，旁路 JSON 按月累积）+ 新能源销量/占比（快报新能源行或「新能源車銷售X台」句；JAC 口径=新能源乘用车）+ 累计销量及增速 + 出口量/电池装机（视公司披露）；环比/累计由 history 派生——单月无环比是合法状态',
  predicts: '交付下滑（环比/同比转负）→ 库存/价格战/渠道事件、产能利用率下调；交付超预期 → 扩产/新车交付爬坡；新能源占比抬升 → 结构/ASP 面变化（行业级渗透率待 T11_AUTO_BENCHMARK_FACTOR）',
  update: '月度（快报公告后）重跑 scripts/build-company-factors-auto.mjs --yes（幂等：月键 upsert 旁路 JSON；月序列到 12 期后可派生分位）',
}

// 行业级（中汽协/乘联会）——与 SEMI_BENCHMARK_FACTOR 同构的「行业景气基准层 L3 口径」，
// 但 status=todo：数据源本机不可达（实测 auto-stats.org.cn 000 / cpcaauto.com
// 403），线上（香港 ECS）未实测前不承诺——落定前公司级口径（上文）独立可用。
export const T11_AUTO_BENCHMARK_FACTOR = {
  id: 'autoIndustryBenchmark',
  name: '中国汽车行业月度景气（中汽协批发/乘联会零售 + NEV 渗透率）',
  layer: 'L3',
  status: 'todo',
  source: '中汽协 auto-stats.org.cn / 乘联会 cpcaauto.com（免费官方；本机墨尔本不可达——待线上香港 ECS 实测，见 scripts/build-company-factors-auto.mjs 行业探测段）',
  algo: '行业月度批发/零售量 + NEV 渗透率 + 同比/环比；「待线上实测」未落地前该要素保持 todo（不假装成功）',
  predicts: '行业景气下行/渗透率放缓 → 全行业价格战/库存事件；上行 → 供给扩产/新品周期（L3 注入预测 prompt，批 6）',
  update: '线上实测可达后接线：与公司级脚本同一 sidecar（industry-auto.json#industry 段）',
}

// ── TEMPLATES 注册表 ──────────────────────────────────────────────────────
// 判定标准（设计文档）：同组公司「驱动其股价与行为的核心变量」相同。
// 第一版只有 （金属矿业最大组且商品价格已在库，要素链最短）。
export const TEMPLATES = {
  T01: {
    id: 'T01',
    name: '基本金属与贵金属矿',
    drivers: '商品价格 × 产量 × 成本曲线位置；储量寿命决定并购/勘探行为',
    gics: {
      sector: 'Basic Materials',
      industries: ['Copper', 'Gold', 'Other Precious Metals & Mining', 'Aluminum', 'Other Industrial Metals & Mining'],
    },
    // GICS 二级行业不可直接用作分配：OIM&M 混有锂/稀土/铀（T02）、且 ETF/退市股需剔除
    // （设计文档）——本批以 T01_TICKERS（T01_ENTITY_RELATIONS 的 to_ref 去重，
    // 不含 T04 预置边）为成员判定。
    membership: 'T01_TICKERS（T01_ENTITY_RELATIONS 的 to_ref 去重集合，ticker 级白名单；T04 预置边在 T04_ENTITY_RELATIONS）',
    inheritsGeneral: true,
    factors: [
      {
        id: 'commodityPricePercentile', name: '商品价格分位', layer: 'L2', status: 'live',
        source: 'commodity_market history-monthly（World Bank Pink Sheet 1960+，已在库）',
        algo: '主营商品当前月价在最近 10 年（120 个月）月度序列中的分位（≤当前价的占比，0-100）',
        predicts: '价格 > 高位分位持续 → 扩产/复产；价格 < 低位分位 → 减产/维护关停/减值（阈值 → 事件映射见设计文档 ）',
        update: 'import-commodity-history 月度刷新后重跑 scripts/build-company-factors.mjs（幂等覆盖）',
      },
      {
        id: 'reserveLife', name: '储量寿命', layer: 'L2', status: 'live',
        source: '年报/业绩公告 LLM 抽取（scripts/build-company-factors-4b.mjs：东财公告内容 API 文本 + EODHD 新闻降级；ASX/cninfo/HKEX 正文 PDF 无解析能力）',
        algo: '储量 ÷ 年产量 → 可采年数；<10 年 → 并购动机/勘探支出上升；no-disclosure（未披露）是合法结果',
        predicts: '并购（买方动机）、增储公告',
        update: '60 天 TTL 重抽（脚本幂等覆盖两字段）；财报/并购事件触发重抽',
      },
      {
        id: 'costCurve', name: '成本曲线位置（C1/AISC）', layer: 'L4', status: 'live',
        source: '年报摘要/半年报/中期业绩 LLM 抽取（同 reserveLife 管线，单次调用双字段）',
        algo: '铜 C1（$/lb）/金 AISC（$/oz）对比同业成本曲线分位 → 供给出清顺序；其他口径（元/吨等）如实标注',
        predicts: '价格跌破成本档 → 按成本位置顺序的减产/停产/并购标的名单',
        update: '同 reserveLife（60 天 TTL + 事件触发）',
      },
    ],
  },
  // ── T12/（backlog第二版模板组第一组： 排第一优先）────
  // 第一波只落「管线催化日历」（live，ClinicalTrials 免费零 LLM）+ 专利悬崖（todo）。
  // 现金跑道等通用要素继承（T13 生物科技现金跑道权重最高——倒计时，但口径同通用）。
  T12: {
    id: 'T12',
    name: '制药（药企）',
    drivers: '管线催化日历 × 专利悬崖 × 大单品销售趋势；现金跑道（通用）',
    gics: {
      sector: 'Healthcare',
      industries: ['Drug Manufacturers - General', 'Drug Manufacturers - Specialty & Generic'],
    },
    membership: 'T12_TICKERS（T12T13_TRIAL_SPONSORS 中 template=T12 的 ticker 白名单；库内行业元数据「Drug Manufacturers - Specialty & Generic」已核对）',
    inheritsGeneral: true,
    factors: [CLINICAL_CATALYST_FACTOR_DEF, PATENT_CLIFF_FACTOR],
  },
  T13: {
    id: 'T13',
    name: '生物科技与器械诊断',
    drivers: '临床催化日历（二值事件）× 现金跑道（倒计时）× 融资/授权',
    gics: {
      sector: 'Healthcare',
      industries: ['Biotechnology', 'Medical Devices', 'Diagnostics & Research'],
    },
    membership: 'T13_TICKERS（T12T13_TRIAL_SPONSORS 中 template=T13 的 ticker 白名单；库内 688363.SS GICS 标 Specialty Chemicals，按主营归生物科技）',
    inheritsGeneral: true,
    factors: [CLINICAL_CATALYST_FACTOR_DEF, PATENT_CLIFF_FACTOR],
  },
  // ── T05 银行（backlog第二版模板组第三组： 已定案）──────
  // 五要素全为 UBPR 结构化指标；status todo：数据管道依赖 cdr PWS 注册 token——
  // token 未注入前 fetch 不可达；模板定义与映射纯函数本批先行落地，可随时接线（见 T12 批）。
  T05: {
    id: 'T05',
    name: '银行（美国）',
    drivers: '净息差 × 信用周期（不良率）× 资本充足率 × 存款增速 × 贷存比',
    gics: {
      sector: 'Financial Services',
      industries: ['Banks - Diversified', 'Banks - Regional'],
    },
    membership: 'T05_TICKERS（T05_US_BANKS 的 ticker 白名单；保险银行集团为主要主体——GS/MS 无保险银行子公司不入）',
    inheritsGeneral: true,
    factors: [
      {
        id: 'netInterestMargin', name: '净息差', layer: 'L3', status: 'todo',
        source: 'FDIC Call Report 公开批量（ris*.csv.zip，零注册零 key）；cdr PWS token 备用',
        algo: '净利息收入 ÷ 平均生息资产（年化 %）；连续 3 季下行 → 信贷定价或负债成本问题',
        predicts: '盈利承压 → 信贷策略调整/成本传导事件',
        update: '季度（Call Report 季后发布）重跑 scripts/build-company-factors-banks-fdic.mjs',
      },
      {
        id: 'nonPerformingRatio', name: '不良率', layer: 'L2', status: 'todo',
        source: 'FDIC Call Report 公开批量（同上）',
        algo: '非应计 + 90 天以上逾期贷款 ÷ 贷款总额（%）；>1.5% → 信用压力抬升',
        predicts: '拨备上升/盈利指引下调、信用事件链',
        update: '同净息差（季度）',
      },
      {
        id: 'totalCapitalRatio', name: '资本充足率（总风险加权）', layer: 'L2', status: 'todo',
        source: 'FDIC Call Report 公开批量（同上）',
        algo: '总风险加权资本 ÷ 风险加权资产（%）；<10.5% → 资本压力融资/停回购',
        predicts: '融资/稀释、分红与回购冻结、监管行动',
        update: '同净息差（季度）',
      },
      {
        id: 'depositGrowthYoy', name: '存款增速（同比）', layer: 'L3', status: 'todo',
        source: 'FDIC Call Report 公开批量（同上）',
        algo: '期末存款 ÷ 上年同期存款 − 1（%）；显著负增长 → 资金成本上升/流动性收紧',
        predicts: '负债端成本事件、外币余额与 NIM 联动',
        update: '同净息差（季度）',
      },
      {
        id: 'loanToDepositRatio', name: '贷存比', layer: 'L4', status: 'todo',
        source: 'FDIC Call Report 公开批量（同上）',
        algo: '净贷款与租赁 ÷ 存款总额（%）；高位 → 扩张激进/依赖批发性资金',
        predicts: '流动性事件、利率敏感度',
        update: '同净息差（季度）',
      },
    ],
  },
  // ── T11 汽车（第二版模板组·最后一项，backlog已定案）────
  // 要素 = 月度交付/产销景气（L3，公告正文抽取零 LLM）；行业级（中汽协/乘联会）
  // 待线上实测（T11_AUTO_BENCHMARK_FACTOR，status todo——未落地前不装配进预测）。
  T11: {
    id: 'T11',
    name: '汽车（整车）',
    drivers: '月度交付/产销景气 × 新能源占比结构 × 锂价成本侧（站内已有）',
    gics: {
      sector: 'Consumer Discretionary',
      industries: ['Auto Manufacturers'],
    },
    membership: 'T11_TICKERS（T11_AUTO_COMPANIES 的 canonical+altTickers 白名单；依据=站内已有 automotive entities + 东财公告列表实测可达可全文；排除项见段注释——0285.HK 比亚迪电子/1810.HK 小米/TSLA 均不入）',
    inheritsGeneral: true,
    factors: [AUTO_MONTHLY_DELIVERY_FACTOR],
  },
}

// ── 行业景气基准层（L3 行业级要素档：非公司票，官方结构化直映零 LLM）──────────

// （调研已结案：半导体先于汽车落地；零采购——SIA 月度 = WSTS 数据的免费发布面）。
// 第二版模板组总纲「零 LLM：监管/官方结构化指标直接映射」——SIA 月度新闻稿即此类：
// 免费、官方、数值直接映射，无任何 LLM 抽取。
//
// 数据载体口径：行业级要素没有公司票，company_factors（ticker PK）
// 装不了；站内 commodity_market 是商品旁路（symbol=SPOT-*/nf_*），semi 行业指标不属
// 商品家族、不并入（避免污染商品表 kind 语义）。按调研档「行业景气基准（L3）」口径：
//   - 定义（本段）：纯函数 + 常量，零 import（模块既约）。
//   - 数据：旁路 JSON server/industry-semi.json（与 eodhd-usage/backfill-cache 等
//     旁路 JSON 同模式；gitignored；零 schema 变更），由
//     scripts/build-company-factors-semi.mjs 拉取归档（幂等：month 键 upsert）。
//   - 消费点：批 6 预测 prompt 一行式注入（industry 层 L3，T-Semi 成员公司随模板装配
//     ——半导体公司 ticker 白名单未核验，本批不猜（T01 纪律：ticker 级手写白名单）。
//
// 数据源实测（本机墨尔本UA化curl）：
//   - `https://www.semiconductors.org/global-semiconductor-sales/` 首跳 301 指到的是
//     2014 年旧稿（站点 slug 重定向残留）——「当期月度新闻稿」正确入口是新闻中心索引
//     /news-events/latest-news/（列表按日期倒序，首条 = 当期月度新闻稿）。
//   - 月度新闻稿正文含全部所需数值（月度销售额 $B / 环比% / 同比% / 环比连增月数 /
//     分区域 yoy+mom）；「XX 月 chart and graph」数据表是图片附件（Screenshot-*.png），
//     数值主源正文已覆盖，不做图像 OCR（零 LLM 纪律）。
//   - WSTS（wsts.org）季度预测是 PDF 新闻稿（FC-Release-YYYY-Mon.pdf）；TrendForce
//     免费新闻稿面（/presscenter/news）200 可达——两者本批仅抓取+标题/链接归档（定性档，
//     不做 LLM 语义化）。
//   - 台积电月营收（tsmc.com 官方 403 反爬）：调研结论「非必需」（SIA 已给行业景气），
//     不实施（本批仅为注释——若未来要领先指标，路径 = TWSE 官方月营收表，待实施前实测）。

export const SEMI_SIA_NEWS_INDEX = 'https://www.semiconductors.org/news-events/latest-news/'
export const SEMI_WSTS_INDEX = 'https://www.wsts.org/76/Recent-News-Release'
export const SEMI_TRENDFORCE_INDEX = 'https://www.trendforce.com/presscenter/news/'

// T-Semi 行业级要素定义（L3 领先指标）；不进 TEMPLATES（那是公司模板注册表），
// 单列行业段——上表注释已述载体口径。
export const SEMI_BENCHMARK_FACTOR = {
  id: 'semiIndustryBenchmark',
  name: '全球半导体月度销售额（行业景气基准）',
  layer: 'L3',
  status: 'live',
  source: 'SIA（semiconductors.org）全球半导体月度销售新闻稿——WSTS 三周滚动均值口径，免费官方、零 LLM 直接映射',
  algo: '最新月份销售额（$B）+ 同比（%）+ 环比（%）+ 环比连增月数（新闻稿明示 consecutive month）+ 分区域 yoy/mom；周期位置（yoy 分位）留待历史月序列积累后算（旁路 JSON history 段按月累积，T01 分位纪律同款）',
  predicts: '行业景气上行（yoy 转正/连增月数攀升）→ 半导体公司报价/资本开支/供给事件；下行（yoy 转负）→ 裁员/库存出清/+OEM 砍单（批 6 预测 prompt 一行式注入）',
  update: '月度（SIA 新闻稿发布后）重跑 scripts/build-company-factors-semi.mjs --yes（幂等：month 键 upsert 旁路 JSON）',
}

/** 标准化 SIA 月度新闻稿 → 行业基准 payload（纯函数；同输入同输出，幂等）。
 * html：新闻稿原始 HTML；meta：{ reportUrl, reportTitle, publishedAt, asOf } 可选覆盖。
 * 返回 status 'ok' | 'parse-failed'（后者带 note 与定位片段，诚实不假装成功）。
 */
export function parseSiaMonthlyPressRelease(html, meta = {}) {
  const plain = (s) => String(s ?? '')
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#0?38;|&amp;/gi, '&')
    .replace(/&#8217;/g, '’')
    .replace(/&#822(?:0|1);/g, '"')
    .replace(/&#821[12];/g, '-')
    .replace(/&#160;|&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const text = plain(html)
  const title = (meta.reportTitle
    ?? (html.match(/<meta property="og:title" content="([^"]*)"/i)?.[1]
      ?? html.match(/"headline"\s*:\s*"([^"]*)"/i)?.[1]
      ?? null))?.replace(/\s*[-–]\s*Semiconductor Industry Association\s*$/i, '') ?? null
  const publishedAt = meta.publishedAt
    ?? ((html.match(/datePublished"\s*:\s*"([^"]*)"/i)?.[1] ?? '').slice(0, 10) || null)

  const fail = (note, snippet) => ({
    status: 'parse-failed', reportUrl: meta.reportUrl ?? null, reportTitle: title,
    publishedAt, note, snippet: (snippet ?? '').replace(/\s+/g, ' ').slice(0, 240),
  })

  // 1) 月度目标句定位 + 销售额（'$146.8 billion during the month of July 2026' 直连）
  const monthM = text.match(/during the month of ([A-Z][a-z]+) (\d{4})/)
  if (!monthM) return fail('未找到「during the month of <Month> <Year>」月度句（文章变体？）', text)
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
  const MM = MONTHS.indexOf(monthM[1]) + 1
  if (!MM) return fail(`无法识别月份名「${monthM[1]}」`, text)
  const YYYY = Number(monthM[2])
  const monthKey = `${YYYY}-${String(MM).padStart(2, '0')}`
  const salesM = text.match(/\$([\d.,]+) billion during the month of [A-Z][a-z]+ \d{4}/)
  if (!salesM) return fail('未提取到目标月销售额（$X billion during the month of …）', text)
  const num = (s) => Number(String(s ?? '').replace(/,/g, ''))
  const salesB = num(salesM[1])
  if (!Number.isFinite(salesB)) return fail(`销售额不可解析「${salesM[1]}」`, text)

  // 2) 同比/环比短语（两种行文：A「increase of X% compared to the <M> <Y> total of $Z」
  //    与「and X% more than the <M> <Y> total of $Z」；B「increase of X% compared to <M> <Y>」
  //    「and X% more than sales in <M> <Y>」）——按对比月份角色（上年同月=同比 / 上个月=环比）
  // 归类，位置无关（2026稿实测：两种短语先后相反）。
  const near = text.slice(Math.max(0, text.indexOf('during the month of') - 650), text.indexOf('during the month of') + 700)
  const prevMonthOf = { m: MM === 1 ? 12 : MM - 1, y: MM === 1 ? YYYY - 1 : YYYY }
  const isYoy = (m, y) => MONTHS.indexOf(m) + 1 === MM && Number(y) === YYYY - 1
  const isMom = (m, y) => MONTHS.indexOf(m) + 1 === prevMonthOf.m && Number(y) === prevMonthOf.y
  const classOf = (m, y) => isYoy(m, y) ? 'yoy' : isMom(m, y) ? 'mom' : null
  let yoyPct = null, momPct = null, yearAgoMonth = null, yearAgoSalesB = null, prevMonth = null, prevSalesB = null
  for (const [, dir, val, m, y, total] of near.matchAll(/(increase|decrease) of ([\d.,]+)% compared to (?:the )?([A-Z][a-z]+) (\d{4})(?: total of \$([\d.,]+) billion)?/g)) {
    const role = classOf(m, y); if (!role) continue
    const v = num(val) * (dir === 'decrease' ? -1 : 1)
    if (role === 'yoy') { yoyPct = v; yearAgoMonth = `${y}-${String(MONTHS.indexOf(m) + 1).padStart(2, '0')}`; yearAgoSalesB = total ? num(total) : null }
    else { momPct = v; prevMonth = `${y}-${String(MONTHS.indexOf(m) + 1).padStart(2, '0')}`; prevSalesB = total ? num(total) : null }
  }
  for (const [, val, dir, m, y, total] of near.matchAll(/([\d.,]+)% (more|less) than (?:the )?(?:sales in )?([A-Z][a-z]+) (\d{4})(?: total of \$([\d.,]+) billion)?/g)) {
    const role = classOf(m, y); if (!role) continue
    const v = num(val) * (dir === 'less' ? -1 : 1)
    if (role === 'yoy') { yoyPct = v; yearAgoMonth = `${y}-${String(MONTHS.indexOf(m) + 1).padStart(2, '0')}`; yearAgoSalesB = total ? num(total) : null }
    else { momPct = v; prevMonth = `${y}-${String(MONTHS.indexOf(m) + 1).padStart(2, '0')}`; prevSalesB = total ? num(total) : null }
  }
  if (yoyPct == null && momPct == null) return fail('未提取到同比/环比百分比', near)

  // 3) 环比连增月数（'for the 17 th consecutive month'——17 与 th 可被标签致空格）
  const streakM = text.match(/for the (\d+)\s*(?:st|nd|rd|th)?\s*consecutive month/i)
  const momStreakMonths = streakM ? Number(streakM[1]) : null

  // 4) 分区域 yoy（句式稳定：Americas → Asia Pacific → China → Europe → Japan）
  const regions = { americas: null, asiaPacific: null, china: null, europe: null, japan: null }
  const yoyR = text.match(/up in the Americas \(([\d.,]+)%\), Asia Pacific(?:\/All Other)? \(([\d.,]+)%\), China \(([\d.,]+)%\), Europe \(([\d.,]+)%\), and Japan \(([\d.,]+)%\)/)
  if (yoyR) {
    ;['americas', 'asiaPacific', 'china', 'europe', 'japan'].forEach((k, i) => { regions[k] = { yoyPct: num(yoyR[i + 1]) } })
  }
  // 5) 分区域 mom（句式与顺序每期可变：按区域名在句内逐对匹配——区域名每句唯一，
  //    免疫句首引导词吞并；实测两种行文顺序相反均归位）
  const momSentI = text.search(/Month-to-month sales /)
  if (momSentI >= 0) {
    const momSent = text.slice(momSentI, momSentI + 420)
    const REGION_PATTERNS = [
      ['americas', /(?:the )?Americas \(([\d.,]+)%\)/],
      ['asiaPacific', /Asia Pacific(?:\/All Other)? \(([\d.,]+)%\)/],
      ['china', /China \(([\d.,]+)%\)/],
      ['europe', /Europe \(([\d.,]+)%\)/],
      ['japan', /Japan \(([\d.,]+)%\)/],
    ]
    for (const [k, re] of REGION_PATTERNS) {
      const mm = momSent.match(re)
      if (mm) regions[k] = { ...(regions[k] ?? {}), momPct: num(mm[1]) }
    }
  }

  // 6) 自洽性校验：同比与基线推算值（未取整口径）偏差 >1pp 时记 note（不翻案）
  let note = null
  if (yoyPct != null && yearAgoSalesB != null && Number.isFinite(yearAgoSalesB) && yearAgoSalesB > 0) {
    const imputed = (salesB / yearAgoSalesB - 1) * 100
    if (Math.abs(imputed - yoyPct) > 1) note = `同比自洽性偏差 ${Math.round(Math.abs(imputed - yoyPct) * 10) / 10}pp（基线推算 ${Math.round(imputed * 10) / 10}% vs 稿称 ${yoyPct}%——首期数字未取整口径差异，以稿称值为准）`
  }

  return {
    status: 'ok',
    month: monthKey,
    monthLabel: `${monthM[1]} ${YYYY}`,
    salesB,
    momPct, prevMonth, prevSalesB,
    yoyPct, yearAgoMonth, yearAgoSalesB,
    momStreakMonths,
    regions,
    reportUrl: meta.reportUrl ?? null,
    reportTitle: title,
    publishedAt,
    ...(note ? { note } : {}),
  }
}

// ── 汽车 T11：月度交付（产销）要素族（第二版模板组·最后一项）──────────────────

// （调研已结案：汽车主路径 = 已在库公告源的**月度交付公告正文抽取**——A 股 巨潮/东财
// 产销快报（002594.SZ 等）、港股 HKEX 自愿公告（2015.HK 等）；行业级（中汽协
// auto-stats.org.cn / 乘联会 cpcaauto.com）免费替代但**本机（墨尔本）不可达**——
// 实测：auto-stats 000 超时、cpcaauto.com 403 → 待线上（香港 ECS）实测
// 收口，未承诺；零采购。）
//
// 公司级成员判定（T01 纪律：ticker 级手写白名单，按已有 automotive entities 可证者，
// 不猜）：白名单依据 = 站内 entities 表已有实体（type=company、tracked=1）+ 东财
// 公告列表/内容 API 实测可达可全文（data-pipeline逐一验证）。
// 排除（有实体不入 T11，理由各注）：
//   - 0285.HK 比亚迪电子：电子制造（GICS Electronic Components，苹果链代工），非整车；
//   - 1810.HK 小米集团：消费电子为主，月度交付走公司媒体渠道（微博/新闻稿），非
// 交易所公告路径——本批公告抽取无源（不入，留待媒体回填/ 评估）；
//   - TSLA：featured 非 tracked；美股季度制 press release，不在站内四类宇宙公告源；
//   - 600557.SS 康缘药业：名称误配（KANION 含 NIO 子串命中检索），非汽车实体。
//
// 口径诚实标注（跨公司比较注意）：LiAuto/NIO/XPeng 为「交付」（终端交付口径）；
// BYD/GWM/JAC/SERES/Geely 为「产销快报/销量」（厂家产销或批发口径）——measure 字段
// 明示，跨公司集合用同口径子集。
// （注：T11 常量定义已前移至 TEMPLATES 注册表之前——const 求值先于 TEMPLATES 对象
//  （TDZ）；本位置仅留下方注释说明与解析纯函数。zhDigits/zhMonthToNum/解析器为
//  函数声明（hoist），位置与求值无关。）

/** 中文数字（年份/月份）→ 阿拉伯：'二零二六' → '2026'；月 '十一' → 11。纯函数零 import。 */
function zhDigits(s) {
  const d = { 零: '0', 〇: '0', 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' }
  return [...String(s ?? '')].map((c) => d[c] ?? c).join('')
}
function zhMonthToNum(s) {
  const d = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const str = String(s ?? '')
  if (str === '十') return 10
  const m = str.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/)
  if (m) return 10 + (m[2] ? d[m[2]] : 0)
  return d[str] ?? null
}

/**
 * 月度交付公告纯函数解析（零 LLM；同输入同输出，幂等）。
 * 输入 { title, text, noticeDate }——text 为东财内容 API 全文（HTML 已去标签）。
 * 覆盖格式（逐公司实测校准）：
 *   A) 10 值合计行（BYD）：合计/總計 + 产量[本月,去年同期,本年累计,去年累计,累计同比%] × 销量同序
 *   B) 12 值總計行（GWM）：總計 + 销量[本月,去年同期,同比%,累计,去年累计,同比%] × 产量同序
 *   C) 8 值合计行（SERES）：合计 + 产量[本月,本月同比%,累计,累计同比%] × 销量同序
 *   D) 6 值双合计块（JAC）：产量合计 / 销量合计 两个 6 值块（本月,去年同期,增减%,累计,去年同累计,增减%）
 *   E) 交付句（LiAuto/NIO/XPeng）：「…年…月…交付X輛」，NIO/XPeng 带「同比增長/下降Y%」
 *   F) Geely 月销量表：总行 6 值后紧跟「其中」（純電動/插電式混動/出口子行）
 * 返回 { status:'ok'|'parse-failed', month, measure, production?, vehicles, nev, …
 *        ytd, export, batteryGwh?, yoyPct（公告口）… }；parse-failed 带 note + snippet（诚实不假装成功）。
 */
export function parseAutoDeliveryAnnouncement({ title = '', text = '', noticeDate = null } = {}) {
  const ti = String(title ?? '')
  const t = String(text ?? '')
  const n = (s) => { const v = Number(String(s ?? '').replace(/,/g, '')); return Number.isFinite(v) ? v : null }
  const fail = (note, snippet) => ({ status: 'parse-failed', note, snippet: String(snippet ?? '').replace(/\s+/g, ' ').slice(0, 300), month: null })
  if (!t) return fail('正文为空（无文本化内容？）', ti)

  // ── 月份：标题优先（\d{4}年M月 / 中文数字年月），正文「…年…月…交付」兜底 ──
  let month = null
  let mAr = ti.match(/(\d{4})年(\d{1,2})月/)
  let mZh = ti.match(/([零〇一二三四五六七八九]{4})年([一二三四五六七八九十]+)月/)
  if (mAr) month = `${mAr[1]}-${String(mAr[2]).padStart(2, '0')}`
  else if (mZh) {
    const mo = zhMonthToNum(mZh[2])
    if (mo) month = `${zhDigits(mZh[1])}-${String(mo).padStart(2, '0')}`
  }
  if (!month) {
    const mc = t.match(/(\d{4})年(\d{1,2})月[^。\n]{0,48}交付/)
    if (mc) month = `${mc[1]}-${String(mc[2]).padStart(2, '0')}`
  }
  if (!month) return fail('月份无法确定（标题/正文无 YYYY年M月 或中文数字年月）', `${ti} | ${t.slice(0, 120)}`)

  const vals = { month, prodMonth: null, prodYoyPct: null, vehicles: null, vehiclesYa: null, vehiclesYoyPct: null, nev: null, nevYoyPct: null, ytdSales: null, ytdSalesYoyPct: null, export: null, batteryGwh: null, cumulativeDelivered: null, parsedAs: null }
  // A) 10 值行（BYD）：产量 5 + 销量 5（% 带后缀）
  const rowA = t.match(/(?:^|\s)(?:合计|合計|總計|总計)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+%)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+%)/)
  if (rowA && !vals.vehicles) {
    vals.parsedAs = 'cn-table-10x (BYD 口径)'
    vals.prodMonth = n(rowA[1]); vals.vehicles = n(rowA[6]); vals.vehiclesYa = n(rowA[7])
    vals.ytdSales = n(rowA[8]); vals.ytdSalesYoyPct = n(rowA[10].replace('%', ''))
    if (vals.vehiclesYa > 0) vals.vehiclesYoyPct = Math.round(((vals.vehicles / vals.vehiclesYa) - 1) * 1000) / 10
    const nevRow = t.match(/(?:^|\s)新能源汽车\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+%)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+%)/)
    if (nevRow) { vals.nev = n(nevRow[6]); vals.nevYoyPct = vals.vehiclesYa ? Math.round(((n(nevRow[6]) / n(nevRow[7])) - 1) * 1000) / 10 : null }
    const exp = t.match(/注[：:][^\n]{0,16}?(\d{4})\s*年\s*(\d{1,2})\s*月?出口新能源汽车(?:合计)?\s*([\d,]+)\s*辆/)
    if (exp) vals.export = n(exp[3])
  }
  // B) 12 值總計行（GWM）：销量 6 + 产量 6（% 无后缀，同比语列即增減%）
  if (!vals.vehicles) {
    const rowB = t.match(/(?:總計|总計)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+)/)
    if (rowB) {
      vals.parsedAs = 'cn-table-12x (GWM 口径)'
      vals.vehicles = n(rowB[1]); vals.vehiclesYa = n(rowB[2]); vals.vehiclesYoyPct = n(rowB[3])
      vals.ytdSales = n(rowB[4]); vals.ytdSalesYoyPct = n(rowB[6])
      vals.prodMonth = n(rowB[7]); vals.prodYoyPct = n(rowB[9])
      const nevS = t.match(/(\d{1,2})月新能源(?:車|车)銷售\s*([\d,]+)\s*台/)
      if (nevS) vals.nev = n(nevS[2])
      const expS = t.match(/(\d{1,2})月海外銷售\s*([\d,]+)\s*台/)
      if (expS) vals.export = n(expS[2])
    }
  }
  // C) 8 值合计行（SERES）：产量[本月,本月同比%,累计,累计同比%] × 销量同序
  if (!vals.vehicles) {
    const rowC = t.match(/(?:^|\s)(?:合计|合計)\s+([\d,]+)\s+(-?[\d.]+%)\s+([\d,]+)\s+(-?[\d.]+%)\s+([\d,]+)\s+(-?[\d.]+%)\s+([\d,]+)\s+(-?[\d.]+%)/)
    if (rowC) {
      vals.parsedAs = 'cn-table-8x (SERES 口径)'
      vals.prodMonth = n(rowC[1]); vals.prodYoyPct = n(rowC[2].replace('%', ''))
      vals.vehicles = n(rowC[5]); vals.vehiclesYoyPct = n(rowC[6].replace('%', ''))
      vals.ytdSales = n(rowC[7]); vals.ytdSalesYoyPct = n(rowC[8].replace('%', ''))
      const nevRow = t.match(/(?:^|\s)新能源汽车\s+([\d,]+)\s+(-?[\d.]+%)\s+([\d,]+)\s+(-?[\d.]+%)\s+([\d,]+)\s+(-?[\d.]+%)\s+([\d,]+)\s+(-?[\d.]+%)/)
      if (nevRow) { vals.nev = n(nevRow[5]); vals.nevYoyPct = n(nevRow[6].replace('%', '')) }
    }
  }
  // D) 6 值双合计块（JAC）：产量合计 与 销量合计（首个=产量，次个=销量）；新能源乘用车同构双块
  if (!vals.vehicles) {
    const sixes = [...t.matchAll(/(?:合计|合計)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+)/g)]
    if (sixes.length >= 2) {
      vals.parsedAs = 'cn-table-6x-pair (JAC 口径)'
      const prod = sixes[0], sales = sixes[1]
      vals.prodMonth = n(prod[1]); vals.prodYoyPct = n(prod[3])
      vals.vehicles = n(sales[1]); vals.vehiclesYa = n(sales[2]); vals.vehiclesYoyPct = n(sales[3])
      vals.ytdSales = n(sales[4]); vals.ytdSalesYoyPct = n(sales[6])
      const nevs = [...t.matchAll(/新能源乘用车\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+)\s+([\d,]+)\s+([\d,]+)\s+(-?[\d.]+)/g)]
      if (nevs.length >= 2) { vals.nev = n(nevs[1][1]); vals.nevYoyPct = n(nevs[1][3]) }
    }
  }
  // F) Geely 月销量表：总行 6 值（本月/去年同期/增減%/本年累计/去年累计/增減%）+ 紧邻「其中」
  //     ——取**最后一个** 其中锚定匹配：品牌行（吉利 216,186…其中：銀河…）也过此锚，
  //      真正组总行（270,194…其中：純電動…）在最后（实测 2026-08 文本：首个锚=吉利品牌行，
  //      末个锚=集团总计行——子行（BEV/PHEV）之间无裸「其中+6 值」锚定，免除干扰）。
  if (!vals.vehicles) {
    const glm = [...t.matchAll(/([\d,]+)\s+([\d,]+)\s+(-?\d{1,3})\s+([\d,]+)\s+([\d,]+)\s+(-?\d{1,3})\s+其中/g)]
    if (glm.length) {
      const g = glm[glm.length - 1]
      vals.parsedAs = 'geely-sales-table (6x+其中锚定)'
      vals.vehicles = n(g[1]); vals.vehiclesYa = n(g[2]); vals.vehiclesYoyPct = n(g[3])
      vals.ytdSales = n(g[4]); vals.ytdSalesYoyPct = n(g[6])
      const bev = t.match(/純電動汽車\(BEVs\)\s*([\d,]+)\s+([\d,]+)\s+(-?\d+)\s+([\d,]+)\s+([\d,]+)\s+(-?\d+)/)
      const phev = t.match(/插電式混動汽車\s*([\d,]+)\s+([\d,]+)\s+(-?\d+)\s+([\d,]+)\s+([\d,]+)\s+(-?\d+)/)
      if (bev && phev) vals.nev = n(bev[1]) + n(phev[1])
      const exp = t.match(/出口注1\s*([\d,]+)\s+([\d,]+)\s+(-?\d+)\s+([\d,]+)\s+([\d,]+)\s+(-?\d+)/)
      if (exp) vals.export = n(exp[1])
    }
  }
  // E) 交付句（LiAuto/NIO/XPeng）：「…交付…X輛」+ 可选「同比增長/下降Y%」+ 累计交付量
  if (!vals.vehicles) {
    const dv = t.match(/(\d{4})年(\d{1,2})月[^。]{0,48}?交付[^0-9]{0,12}([\d,]+)\s*(?:辆|輛|台|units|vehicles)/i)
      ?? t.match(/交付[^0-9]{0,12}([\d,]+)\s*(?:辆|輛|台|units|vehicles)/i)
    if (dv) {
      vals.parsedAs = 'hk-delivery-text (LiAuto/NIO/XPeng 口径)'
      vals.vehicles = n(dv[dv.length - 1])
      const up = t.match(/同比(?:增長|增长)([\d.]+)%/)
      const down = t.match(/同比(?:下降|减少|減少|下滑)([\d.]+)%/)
      vals.vehiclesYoyPct = up ? n(up[1]) : down ? -n(down[1]) : null
      const ctd = t.match(/(?:歷史|历史)?累計?交付量(?:為|为|達|达|：|:)?([\d,]+)(?:辆|輛|台)/)
      if (ctd) vals.cumulativeDelivered = n(ctd[1]) // 累计交付量=历史累计（非当年累计——与 A 股 ytdSales 口径不同，独立字段）
    }
  }
  if (!vals.vehicles || vals.vehicles <= 0) {
    return fail('总量未解析（已知格式均未命中——表结构变体或非交付类公告）', `${ti} | ${t.slice(0, 240)}`)
  }
  return { status: 'ok', ...vals, noticeDate, measure: null }
}

// ── 临床催化日历映射（纯函数，零 import）────────────────────────────────────
// 输入 = ClinicalTrials.gov API v2 studies 数组（protocolSection 已 parse 的 JSON 对象），
// 输出 = company_factors.industry.clinicalCatalystCalendar 的 payload 形状。
// 纯函数：today/asOf 由调用方传入，同输入同输出（幂等；脚本重跑整字段覆盖）。
const ACTIVE_TRIAL_STATUSES = new Set(['RECRUITING', 'NOT_YET_RECRUITING', 'ACTIVE_NOT_RECRUITING', 'ENROLLING_BY_INVITATION', 'AVAILABLE'])
const PHASE_RANK = { PHASE3: 3, PHASE2: 2, PHASE1: 1, NA: 0 } // 催化价值：Phase 3 > Phase 2 > Phase 1

export function mapClinicalTrialCalendar(studies, sponsorQuery, asOf, today) {
  const base = { sponsorQuery, asOf, source: 'ClinicalTrials.gov API v2 (query.spons)', total: 0 }
  const zeroCounts = { total: 0, activeInterventional: 0, phase3: 0, phase2: 0, phase1: 0, observational: 0, next12m: 0 }
  if (!Array.isArray(studies) || !studies.length) {
    return { ...base, status: 'no-trials', counts: zeroCounts, activeCalendar: [], next12m: [], note: '该 sponsor 检索无试验（sponsor 名写法或库名不一致？）' }
  }
  const mapped = studies.map((s) => {
    const ps = s?.protocolSection ?? {}
    const idm = ps.identificationModule ?? {}
    const stm = ps.statusModule ?? {}
    const dm = ps.designModule ?? {}
    const phases = Array.isArray(dm.phases) ? dm.phases : []
    const pcd = stm.primaryCompletionDateStruct
    return {
      nctId: idm.nctId ?? null,
      title: idm.briefTitle ?? '',
      status: stm.overallStatus ?? 'UNKNOWN',
      phase: phases[0] ?? 'NA',
      phaseRank: phases.reduce((r, p) => Math.max(r, PHASE_RANK[p] ?? 0), 0),
      studyType: dm.studyType ?? null,
      conditions: Array.isArray(ps.conditionsModule?.conditions) ? ps.conditionsModule.conditions : [],
      primaryCompletionDate: pcd?.date ?? null,
      completionDateType: pcd?.type ?? null,
      sponsor: ps.sponsorCollaboratorsModule?.leadSponsor?.name ?? null,
      enrollment: Number(dm.enrollmentInfo?.count) || null,
      statusActive: ACTIVE_TRIAL_STATUSES.has(stm.overallStatus),
    }
  })
  const active = mapped.filter((t) => t.statusActive && t.studyType === 'INTERVENTIONAL')
  const toCalendar = (t) => ({
    nctId: t.nctId, title: t.title, phase: t.phase, status: t.status,
    conditions: t.conditions.slice(0, 5),
    primaryCompletionDate: t.primaryCompletionDate, completionDateType: t.completionDateType,
    sponsor: t.sponsor, enrollment: t.enrollment,
    catalystType: t.phaseRank >= 3 ? 'phase3-readout' : t.phaseRank === 2 ? 'phase2-readout' : t.phaseRank === 1 ? 'phase1-readout' : 'other',
  })
  // 活跃日历排序：催化价值（> 2 > 1）降序 → 日期升序 → nctId（确定性，幂等）
  // 注意：必须在 map(toCalendar) 之前 sort——toCalendar 产出不含 phaseRank。
  const byValue = (a, b) => (b.phaseRank - a.phaseRank)
    || (a.primaryCompletionDate ?? '9999-99-99').localeCompare(b.primaryCompletionDate ?? '9999-99-99')
    || (a.nctId ?? '').localeCompare(b.nctId ?? '')
  const activeCalendar = [...active].sort(byValue).map(toCalendar).slice(0, 30)
  // 未来 12 个月内主完成日期 → 催化日历（含未定日期提示：无日期 = 暂无排期）
  const end = new Date(`${today}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + 365)
  const endStr = end.toISOString().slice(0, 10)
  const next12m = active
    .filter((t) => t.primaryCompletionDate && t.primaryCompletionDate >= today && t.primaryCompletionDate <= endStr)
    .sort((a, b) => (a.primaryCompletionDate ?? '').localeCompare(b.primaryCompletionDate ?? '') || (a.nctId ?? '').localeCompare(b.nctId ?? ''))
    .map(toCalendar).slice(0, 30)
  const counts = {
    total: mapped.length,
    activeInterventional: active.length,
    phase3: active.filter((t) => t.phaseRank === 3).length,
    phase2: active.filter((t) => t.phaseRank === 2).length,
    phase1: active.filter((t) => t.phaseRank === 1).length,
    observational: mapped.filter((t) => !t.statusActive || t.studyType !== 'INTERVENTIONAL').length,
    next12m: next12m.length,
  }
  return {
    ...base, status: 'ok', total: mapped.length, counts, activeCalendar, next12m,
    note: `sponsor 检索口径 query.spons=${sponsorQuery}（含 collaborator 试验；控股集团子公司注册名可能漏检）`,
  }
}

// ── 医药管线资产（pipeline_assets）纯映射（医药深研批A+B+C）────────

// （一行一候选药）/（T0/T1 分层）/（红线）。落库表见 server/db/access.mjs v29。
//
// 姿态（红线，写死）：
//  - CT.gov → **纯映射零 LLM**（本段 mapCtStudiesToPipelineAssets）；
//  - 公告 → **确定性规则映射**（代码族 + 里程碑关键词 → 枚举，mapAnnouncementEventsToPipelineAssets），
//    **无片段不落库**（标题无药物代码/别名 → 跳过并计数）；LLM 富化（原文片段→枚举字段，
//    输出必带 context_snippet + evidence_url）留待下一批，本段零 LLM；
//  - **不得推断靶点/成功率/竞品**——target/moa 恒 NULL（缺 = NULL + verified='partial'），
// 本模块不产出任何成功率/竞品字段（设计红线）。
// 全部纯函数：同输入同输出（幂等），无网络、无时钟（asOf 由调用方传入）。
export const PIPELINE_PHASES = ['preclinical', 'IND', 'P1', 'P2', 'P3', 'filed', 'approved']
export const PIPELINE_STATUSES = ['active', 'halted', 'terminated', 'withdrawn', 'approved']
// 阶段序数（合并多源时取最高；preclinical 最低）
const PHASE_ORDINAL = { preclinical: 0, IND: 1, P1: 2, P2: 3, P3: 4, filed: 5, approved: 6 }
// CT.gov phases[] → 管线阶段（PHASE4=上市后研究 → approved；NA/空 → null 不猜）
const CT_PHASE_BY_RANK = { 1: 'P1', 2: 'P2', 3: 'P3', 4: 'approved' }
const CT_PHASE_RANK = { EARLY_PHASE1: 1, PHASE1: 1, PHASE2: 2, PHASE3: 3, PHASE4: 4 }
// CT.gov overallStatus → 资产 status（UNKNOWN 不映射为 active——留 NULL 如实未知）
const CT_STATUS_MAP = {
  RECRUITING: 'active', NOT_YET_RECRUITING: 'active', ACTIVE_NOT_RECRUITING: 'active',
  ENROLLING_BY_INVITATION: 'active', COMPLETED: 'active', AVAILABLE: 'active',
  SUSPENDED: 'halted', TERMINATED: 'terminated', WITHDRAWN: 'withdrawn',
}
const EU_COUNTRIES = new Set([
  'Germany', 'France', 'Spain', 'Italy', 'Netherlands', 'Belgium', 'Poland', 'Sweden',
  'United Kingdom', 'Ireland', 'Denmark', 'Austria', 'Finland', 'Portugal', 'Czechia',
  'Hungary', 'Greece', 'Romania', 'Bulgaria', 'Croatia', 'Slovakia', 'Slovenia', 'Estonia',
  'Latvia', 'Lithuania', 'Norway', 'Switzerland', 'Iceland', 'Serbia', 'Ukraine',
])
const REGION_ORDER = ['CN', 'US', 'EU', 'JP', 'global']
// 剂型词：单独出现时不算适应症（多事件合并时让位给真适应症；仅剂型时保留原文）
const DOSAGE_FORMS = new Set(['注射液', '片', '片剂', '胶囊', '颗粒', '滴眼液', '口服液', '喷雾剂', '软膏', '乳膏', '凝胶', '栓剂'])
// 合作方中文名 → id slug（交易行键用；未收录者用小写原名）
const PARTNER_SLUG = { 阿斯利康: 'astrazeneca', 默沙东: 'msd', 礼来: 'lilly', 辉瑞: 'pfizer', 罗氏: 'roche', 诺华: 'novartis', 强生: 'jnv', 葛兰素史克: 'gsk', 百时美施贵宝: 'bms', 武田: 'takeda', 安进: 'amgen' }

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

/** 药物代码前缀 → 代码正则片段（前缀缺省时用空模式——不猜代码）。 */
function codePattern(codePrefixes) {
  if (!Array.isArray(codePrefixes) || !codePrefixes.length) return null
  const alts = [...codePrefixes].sort((a, b) => b.length - a.length).map(escapeRe).join('|')
  // (?!\d)：代码尾部不得再接数字——防回溯出「SYS603」这类截断代码（曾致适应症捕获「37」）
  return `(?:${alts})[-\\s]?[A-Z]?\\d{2,6}(?:[A-Z]\\d*)?(?!\\d)`
}

/**
 * 从文本抽取药物代码（按公司前缀族；无前缀 → 返回 []，**不猜**）。
 * 归一：去空白、大写、保留连字符（SHR-1210 / SYH2092 / BL-B01D1）。
 */
export function extractDrugCodes(text, codePrefixes) {
  const cp = codePattern(codePrefixes)
  if (typeof text !== 'string' || !text || !cp) return []
  const re = new RegExp(`\\b${cp}\\b`, 'gi')
  const out = []
  for (const m of text.match(re) ?? []) {
    const norm = m.replace(/\s+/g, '').toUpperCase()
    if (!out.includes(norm)) out.push(norm)
  }
  return out
}

/** pipeline_assets.id 键法：'<ref>:<key 小写>'（设计 project_id 同构）。 */
export function buildPipelineAssetId(ref, key) {
  return `${ref}:${String(key ?? '').trim().toLowerCase()}`
}

/** 文本 → 阶段（Ib/II 取高者；IV/4 期 → approved；无期数 → null）。 */
export function parsePhaseFromText(text) {
  if (typeof text !== 'string' || !text) return null
  const roman = { I: 1, II: 2, III: 3, IV: 4, 1: 1, 2: 2, 3: 3, 4: 4 }
  const re = /(I{1,3}V?|IV|\d)\s*[bB]?\s*(?:\/\s*(I{1,3}V?|IV|\d)\s*[bB]?)?\s*期/g
  let best = 0
  let raw = null
  for (const m of text.matchAll(re)) {
    for (const g of [m[1], m[2]]) {
      const v = g ? roman[String(g).toUpperCase()] : 0
      if (v && v > best) { best = v; raw = m[0].trim() }
    }
  }
  if (!best) return null
  return { phase: best === 4 ? 'approved' : `P${best}`, phaseText: raw, rank: best }
}

// 里程碑关键词 → 枚举（顺序敏感：先具体后宽泛）。phase=null 表示「由文本期数推导」。
const MILESTONE_RULES = [
  { re: /(?:新药)?上市申请(?:已)?获受理|上市许可申请(?:已)?获受理|NDA(?:已)?获受理/, type: 'nda-accepted', phase: 'filed' },
  { re: /(?:主要终点|主要研究终点)(?:已)?(?:达成|达到)|达(?:到)?主要终点/, type: 'primary-endpoint-met', phase: null },
  { re: /(?:纳入|获)[^，。；]{0,16}突破性治疗|突破性治疗(?:品种|疗法|药物)?(?:名单|认定)/, type: 'btd-designation', phase: null },
  { re: /快速通道(?:资格|认定|指定)/, type: 'fda-fast-track', phase: null },
  { re: /(?:获|获得|获批|取得)[^，。；]{0,18}?临床试验(?:批准|许可)|获批临床|临床试验(?:已)?获(?:批|批准)|获批开展临床试验/, type: 'ind-approval', phase: 'IND' },
  { re: /(?:临床)?(?:试验)?(?:已)?(?:正式)?启动/, type: 'trial-start', phase: null },
]

/** 公告标题 → 里程碑（{milestoneType, phase, phaseText}；无里程碑关键词 → null）。 */
export function parseAnnouncementMilestone(title) {
  if (typeof title !== 'string' || !title) return null
  for (const rule of MILESTONE_RULES) {
    if (!rule.re.test(title)) continue
    const p = parsePhaseFromText(title)
    return { milestoneType: rule.type, phase: rule.phase ?? p?.phase ?? null, phaseText: p?.phaseText ?? null }
  }
  return null
}

/** 公告标题 → 适应症原文片段（无命中 → null；不推断）。 */
export function extractIndication(title, entry = {}) {
  if (typeof title !== 'string' || !title) return null
  const cp = codePattern(entry.codePrefixes)
  const rules = [
    /(?:用于治疗|一线治疗|治疗)([^，。；（）()]{2,30}?)(?:的)?(?:I{1,3}V?|IV|\d)\s*[bB]?\s*(?:\/\s*(?:I{1,3}V?|IV|\d)\s*[bB]?)?\s*期/,
    /(?:一线治疗|用于治疗|治疗)([^，。；（）()]{2,30}?)(?:新药)?(?:上市申请|NDA)/,
    /（(?:用于治疗|用于|治疗)([^）]{2,30})）/,
  ]
  if (cp) {
    // 代码在前（优先）：CODE + 剂型? + 适应症 + 期数? + 临床? + 在/获
    rules.push(new RegExp(`${cp}(?:注射液|片|胶囊|颗粒|滴眼液|喷雾剂|口服液)?([^，。；（）()在获于]{2,24}?)(?:(?:I{1,3}V?|IV|\\d)\\s*[bB]?\\s*(?:\\/\\s*(?:I{1,3}V?|IV|\\d)\\s*[bB]?)?\\s*期)?(?:临床(?:试验)?)?(?:在(?:中国|华|美国)|获)`))
    // 代码在后（兜底）：适应症/疫苗名 + CODE + 在/获
    rules.push(new RegExp(`([^，。；（）()在获于]{2,30}?)${cp}[^，。；（）()]{0,10}?(?:在(?:中国|华|美国)|获)`))
  }
  for (const re of rules) {
    const m = re.exec(title)
    if (!m) continue
    let v = String(m[1] ?? '').trim()
    if (entry.nameCn && v.startsWith(entry.nameCn)) v = v.slice(entry.nameCn.length).trim()
    v = v.replace(/^(?:集团|股份|公司)/, '').trim()
    if (v.length >= 2) return v
  }
  return null
}

/** 公告标题 → 地区（CN/US/EU/JP，多个 '/' 连接；无 → null）。 */
export function regionFromText(text) {
  if (typeof text !== 'string' || !text) return null
  const found = []
  if (/中国|在华|国内|国家药监局|NMPA/.test(text)) found.push('CN')
  if (/美国|FDA/.test(text)) found.push('US')
  if (/欧盟|欧洲|EMA/.test(text)) found.push('EU')
  if (/日本|PMDA/.test(text)) found.push('JP')
  return found.length ? found.join('/') : null
}

/** 公告标题 → status（原文照记：暂停≠失败、终止≠失败，歧义不判定）。 */
function statusFromText(text) {
  if (/获批上市|批准上市|上市许可(?:已)?批准/.test(text)) return 'approved'
  if (/终止|停止(?:开发|临床)/.test(text)) return 'terminated'
  if (/撤回|撤销/.test(text)) return 'withdrawn'
  if (/暂停|中止/.test(text)) return 'halted'
  return 'active'
}

/** 公告标题 → 交易条款（首付/里程碑/合作方；非交易标题 → null）。 */
export function parseDealFromTitle(title) {
  if (typeof title !== 'string' || !/首付款|里程碑付款|合资|授权|许可协议|合作协议/.test(title)) return null
  const partner = (title.match(/与([^，。；]{2,12}?)(?:签署|达成|签订)/) ?? title.match(/收到([^，。；]{2,12}?)(?=\d|siRNA|达成)/) ?? [])[1] ?? null
  if (!partner) return null
  const amount = (m) => {
    if (!m) return null
    const n = Number(String(m[1]).replace(/,/g, ''))
    if (!Number.isFinite(n)) return null
    return Math.round(n * (m[2] === '万' ? 1e4 : m[2] === '亿' ? 1e8 : 1))
  }
  const upfrontUsd = amount(title.match(/([\d,.]+)(万|亿)?美元首付款/))
  const milestoneUsd = amount(title.match(/([\d,.]+)(万|亿)?美元里程碑付款/))
  const program = /siRNA/i.test(title) ? 'sirna' : null
  return { partner, partnerSlug: PARTNER_SLUG[partner] ?? partner.toLowerCase(), upfrontUsd, milestoneUsd, program, dealType: 'license' }
}

function dateOnly(d) { return typeof d === 'string' && d.length >= 10 ? d.slice(0, 10) : null }

function pickIndication(candidates) {
  const clean = candidates.filter((c) => typeof c === 'string' && c.trim())
  return clean.find((c) => !DOSAGE_FORMS.has(c.trim())) ?? clean[0] ?? null
}

/** 公告 URL 优先披露易（官方披露），其次首个直链。 */
function pickSourceUrl(urls = []) {
  const direct = (urls ?? []).filter(isDirectPipelineUrl)
  return direct.find((u) => /hkexnews\.hk/i.test(u)) ?? direct[0] ?? null
}

function regionOfCountries(countries) {
  const out = []
  for (const c of countries ?? []) {
    const r = c === 'China' ? 'CN' : c === 'United States' ? 'US' : c === 'Japan' ? 'JP' : EU_COUNTRIES.has(c) ? 'EU' : 'global'
    if (!out.includes(r)) out.push(r)
  }
  return out.length ? out.sort((a, b) => REGION_ORDER.indexOf(a) - REGION_ORDER.indexOf(b)).join('/') : null
}

/**
 * 公告事件 → pipeline_assets 行（确定性映射，零 LLM）。
 * events: [{ id, date, title, urls: string[] }]（脚本侧从 events/event_entities/event_sources 读出）。
 * 返回 { rows, stats }；无药物代码/别名、或无可识别里程碑的事件**跳过并计数**（无片段不落库）。
 */
export function mapAnnouncementEventsToPipelineAssets(events, ref, entry = {}, asOf) {
  const rows = []
  const stats = { events: 0, skippedNoDrug: 0, skippedNoMilestone: 0, dealRows: 0 }
  const aliasMap = new Map()
  for (const a of entry.drugAliases ?? []) for (const n of a.aliases ?? []) aliasMap.set(String(n).toUpperCase(), a.key)
  const sorted = [...(events ?? [])].sort((a, b) => String(a.date ?? '').localeCompare(String(b.date ?? '')))
  // 交易行按合作方聚合：同一合作方的多事件（首付款/里程碑付款/合资合同）合到一行，
  // program 由组内任一事件提供（如 siRNA），避免「合资合同」事件缺 program 时裂成两行。
  const dealPrograms = new Map()
  for (const ev of sorted) {
    const d = parseDealFromTitle(String(ev?.title ?? ''))
    if (!d) continue
    if (!dealPrograms.has(d.partnerSlug)) dealPrograms.set(d.partnerSlug, new Set())
    if (d.program) dealPrograms.get(d.partnerSlug).add(d.program)
  }
  for (const ev of sorted) {
    stats.events++
    const title = String(ev?.title ?? '')
    const url = pickSourceUrl(ev?.urls)
    const deal = parseDealFromTitle(title)
    if (deal) {
      const program = [...(dealPrograms.get(deal.partnerSlug) ?? [])][0] ?? null
      const key = `deal-${deal.partnerSlug}${program ? `-${program}` : ''}`
      rows.push({
        id: buildPipelineAssetId(ref, key), ref,
        drug_code: null,
        drug_name: `${deal.partner}${program ? ` ${program.toUpperCase()}` : ''} 协议`,
        target: null, moa: null, indication: null,
        phase: null, status: 'active', region: null,
        milestone_date: dateOnly(ev.date), milestone_type: 'license-deal',
        source_type: 'announcement', source_url: url,
        detail: {
          eventIds: [ev.id].filter(Boolean),
          deal: { dealType: deal.dealType, partner: deal.partner, upfrontUsd: deal.upfrontUsd, milestoneUsd: deal.milestoneUsd, program: deal.program ?? program },
          sources: [{ type: 'announcement', url, eventId: ev.id ?? null }],
        },
      })
      stats.dealRows++
      continue
    }
    const codes = extractDrugCodes(title, entry.codePrefixes).map((c) => aliasMap.get(c) ?? c)
    const aliasKeys = (entry.drugAliases ?? []).filter((a) => (a.aliases ?? []).some((n) => title.includes(n))).map((a) => a.key)
    const keys = [...new Set([...codes, ...aliasKeys])]
    if (!keys.length) { stats.skippedNoDrug++; continue }
    const milestone = parseAnnouncementMilestone(title)
    if (!milestone) { stats.skippedNoMilestone++; continue }
    const indication = extractIndication(title, entry)
    const region = regionFromText(title)
    for (const key of keys) {
      const isCode = /\d/.test(key)
      rows.push({
        id: buildPipelineAssetId(ref, key), ref,
        drug_code: isCode ? key.toUpperCase() : null,
        drug_name: key,
        target: null, moa: null, indication,
        phase: milestone.phase, status: statusFromText(title), region,
        milestone_date: dateOnly(ev.date), milestone_type: milestone.milestoneType,
        source_type: 'announcement', source_url: url,
        detail: {
          eventIds: [ev.id].filter(Boolean),
          milestones: [{ date: dateOnly(ev.date), type: milestone.milestoneType, title }],
          phaseText: milestone.phaseText,
          sources: [{ type: 'announcement', url, eventId: ev.id ?? null }],
        },
      })
    }
  }
  return { rows, stats }
}

/**
 * ClinicalTrials.gov studies → pipeline_assets 行（纯映射零 LLM）。
 * 代码取自 interventions[].name + briefTitle（按 entry.codePrefixes）；同一代码多研究合并为
 * 一行（主研究 = 期数最高 → PCD 最早 → NCT 号），nctIds 全量入 detail。
 */
export function mapCtStudiesToPipelineAssets(studies, ref, entry = {}, asOf) {
  const byCode = new Map()
  const stats = { studies: 0, skippedNoCode: 0 }
  for (const s of studies ?? []) {
    stats.studies++
    const ps = s?.protocolSection ?? {}
    const idm = ps.identificationModule ?? {}
    const stm = ps.statusModule ?? {}
    const dm = ps.designModule ?? {}
    const nctId = idm.nctId ?? null
    if (!nctId) { stats.skippedNoCode++; continue }
    const ivNames = (ps.armsInterventionsModule?.interventions ?? []).map((i) => i?.name).filter(Boolean)
    const codes = new Set([
      ...extractDrugCodes(ivNames.join(' | '), entry.codePrefixes),
      ...extractDrugCodes(idm.briefTitle ?? '', entry.codePrefixes),
    ])
    if (!codes.size) { stats.skippedNoCode++; continue }
    const phases = Array.isArray(dm.phases) ? dm.phases : []
    const rank = phases.reduce((r, p) => Math.max(r, CT_PHASE_RANK[p] ?? 0), 0)
    const rec = {
      nctId,
      title: idm.briefTitle ?? '',
      phase: CT_PHASE_BY_RANK[rank] ?? null,
      ctPhase: phases[0] ?? 'NA',
      status: CT_STATUS_MAP[stm.overallStatus] ?? null,
      ctStatus: stm.overallStatus ?? null,
      conditions: Array.isArray(ps.conditionsModule?.conditions) ? ps.conditionsModule.conditions : [],
      pcd: stm.primaryCompletionDateStruct?.date ?? null,
      startDate: stm.startDateStruct?.date ?? null,
      sponsor: ps.sponsorCollaboratorsModule?.leadSponsor?.name ?? null,
      countries: [...new Set((ps.contactsLocationsModule?.locations ?? []).map((l) => l?.country).filter(Boolean))],
      interventions: ivNames,
    }
    for (const code of codes) {
      if (!byCode.has(code)) byCode.set(code, [])
      byCode.get(code).push(rec)
    }
  }
  const rows = []
  for (const [code, group] of byCode) {
    const sorted = [...group].sort((a, b) => (PHASE_ORDINAL[b.phase] ?? -1) - (PHASE_ORDINAL[a.phase] ?? -1)
      || (a.pcd ?? '9999-99-99').localeCompare(b.pcd ?? '9999-99-99')
      || a.nctId.localeCompare(b.nctId))
    const primary = sorted[0]
    const future = group.map((g) => g.pcd).filter((d) => d && asOf && d >= asOf).sort()
    const indication = [...new Set(group.flatMap((g) => g.conditions))].slice(0, 4).join(' / ') || null
    const named = primary.interventions.find((n) => n && n.toUpperCase() !== code)
      ?? group.flatMap((g) => g.interventions).find((n) => n && n.toUpperCase() !== code)
    rows.push({
      id: buildPipelineAssetId(ref, code), ref,
      drug_code: code,
      drug_name: named ?? code,
      target: null, moa: null,
      indication,
      phase: primary.phase, status: primary.status,
      region: regionOfCountries([...new Set(group.flatMap((g) => g.countries))]),
      milestone_date: future[0] ?? primary.pcd ?? null,
      milestone_type: (future[0] ?? primary.pcd) ? 'ct-pcd-estimate' : null,
      source_type: 'ctgov',
      source_url: `https://clinicaltrials.gov/study/${primary.nctId}`,
      detail: {
        nctIds: group.map((g) => g.nctId).sort(),
        ctStatuses: [...new Set(group.map((g) => g.ctStatus).filter(Boolean))],
        ctPhases: [...new Set(group.map((g) => g.ctPhase).filter(Boolean))],
        ctPcds: [...new Set(group.map((g) => g.pcd).filter(Boolean))].sort(),
        ctStartDates: [...new Set(group.map((g) => g.startDate).filter(Boolean))].sort(),
        ctSponsors: [...new Set(group.map((g) => g.sponsor).filter(Boolean))],
        ctCountries: [...new Set(group.flatMap((g) => g.countries))],
        ctInterventions: [...new Set(group.flatMap((g) => g.interventions))].slice(0, 12),
      },
    })
  }
  return { rows, stats }
}

/**
 * 同 id 多源行合并（公告 + CT.gov → 一行一候选药）。
 * 规则：phase 取最高序数；milestone 取日期最新；indication 优先非剂型词；region 取并集；
 * source_url 取首个直链（公告优先）；detail 各键并集。
 */
export function mergePipelineAssetRows(rows = []) {
  const byId = new Map()
  for (const r of rows) {
    if (!r?.id) continue
    if (!byId.has(r.id)) byId.set(r.id, [])
    byId.get(r.id).push(r)
  }
  const merged = []
  for (const [id, group] of byId) {
    const pick = (f) => group.find((g) => g[f] != null && g[f] !== '')?.[f] ?? null
    const phase = group.map((g) => g.phase).filter(Boolean).sort((a, b) => (PHASE_ORDINAL[b] ?? -1) - (PHASE_ORDINAL[a] ?? -1))[0] ?? null
    // 里程碑：已披露事实（公告）优先于 CT.gov 主完成日期估计（估计值不得盖过真里程碑）
    const real = group.filter((g) => g.milestone_date && g.milestone_type && g.milestone_type !== 'ct-pcd-estimate')
    const dated = (real.length ? real : group.filter((g) => g.milestone_date)).sort((a, b) => b.milestone_date.localeCompare(a.milestone_date))
    const withUrl = group.find((g) => isDirectPipelineUrl(g.source_url))
    const drugCode = pick('drug_code')
    const nameCand = group.map((g) => g.drug_name).find((n) => n && String(n).toUpperCase() !== String(drugCode ?? '').toUpperCase())
    // 适应症：公告原文优先（可多适应症 '/' 连接，最多 3）；无公告行 → CT.gov conditions
    const annInd = [...new Set(group.filter((g) => g.source_type === 'announcement').map((g) => g.indication).filter(Boolean))]
    const annNonDosage = annInd.filter((c) => !DOSAGE_FORMS.has(c.trim()))
    const regions = [...new Set(group.flatMap((g) => String(g.region ?? '').split('/').filter(Boolean)))]
    const detail = { nctIds: [], eventIds: [], milestones: [], sources: [], deal: null, ct: {}, phaseText: null }
    for (const g of group) {
      const d = g.detail ?? {}
      for (const k of ['nctIds', 'eventIds']) for (const v of d[k] ?? []) if (!detail[k].includes(v)) detail[k].push(v)
      for (const m of d.milestones ?? []) detail.milestones.push(m)
      // 来源台账：公告行即使无 URL 也留痕（url=null → 报告标「待补」，不伪造）
      for (const s of d.sources ?? []) {
        if (!detail.sources.some((x) => x.type === s?.type && x.url === (s?.url ?? null))) detail.sources.push(s)
      }
      if (g.source_url && !detail.sources.some((x) => x.url === g.source_url)) {
        detail.sources.push({ type: g.source_type, url: g.source_url })
      }
      if (d.deal) detail.deal = { ...(detail.deal ?? {}), ...Object.fromEntries(Object.entries(d.deal).filter(([, v]) => v != null)) }
      if (d.phaseText && !detail.phaseText) detail.phaseText = d.phaseText
      for (const [k, v] of Object.entries(d.ct ?? {})) detail.ct[k] = v
      for (const [k, v] of Object.entries(d)) {
        if (!['nctIds', 'eventIds', 'milestones', 'sources', 'deal', 'ct', 'phaseText'].includes(k) && !(k in detail)) detail[k] = v
      }
    }
    const asset = {
      id, ref: pick('ref'),
      drug_code: drugCode,
      drug_name: nameCand ?? drugCode,
      target: pick('target'), moa: pick('moa'),
      indication: annNonDosage.length ? annNonDosage.slice(0, 3).join(' / ')
        : (annInd[0] ?? pickIndication(group.map((g) => g.indication))),
      phase,
      status: pick('status'),
      region: regions.length ? regions.sort((a, b) => REGION_ORDER.indexOf(a) - REGION_ORDER.indexOf(b)).join('/') : null,
      milestone_date: dated[0]?.milestone_date ?? null,
      milestone_type: dated[0]?.milestone_type ?? null,
      source_type: withUrl?.source_type ?? pick('source_type'),
      source_url: withUrl?.source_url ?? null,
      detail,
    }
    asset.verified = assessPipelineAssetConfidence(asset)
    merged.push(asset)
  }
  return merged.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * 置信三态（设计）：'1'=直源全量（直链 + 阶段/适应症/里程碑齐全且靶点或机制有原文依据）；
 * 'partial'=有源但缺项（无 URL「待补」/ 缺靶点机制 / 代码由别名推定）；'0'=无任何源
 * （**写侧过滤，不落库**）。
 */
export function assessPipelineAssetConfidence(asset = {}) {
  const detail = asset.detail ?? {}
  const hasSource = Boolean(asset.source_url)
    || (Array.isArray(detail.eventIds) && detail.eventIds.length > 0)
    || (Array.isArray(detail.sources) && detail.sources.some((s) => s?.url))
  if (!hasSource) return '0'
  const full = Boolean(asset.source_url) && Boolean(asset.phase) && Boolean(asset.indication)
    && Boolean(asset.milestone_date) && Boolean(asset.target || asset.moa)
  return full ? '1' : 'partial'
}

/** 直链判定（设计：无 URL 不展示；检索页/聚合页不算直链）。 */
export function isDirectPipelineUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false
  if (/(?:\?|&)(?:q|query|search|keyword)=/i.test(url)) return false
  if (/\/(?:search|query)\b/i.test(url)) return false
  return true
}

// ── 商品价格分位（T01 专属要素，纯函数 + 读函数）──────────────────────────────
function jsonParse(s, dflt) {
  try { return JSON.parse(s) } catch { return dflt }
}

/**
 * 月度 bars（升序）→ 最新值在最近 10 年窗口的分位。
 * bars: [{date:'YYYY-MM', value:number}]（commodity_market history-monthly 口径）。
 * 返回 { latestDate, latestValue, windowMonths, percentile10y }；分位 = ≤最新值的占比（0-100，1 位小数）。
 */
export function monthlyPercentile10y(bars) {
  if (!Array.isArray(bars)) return { latestDate: null, latestValue: null, windowMonths: 0, percentile10y: null }
  const win = bars.slice(-120)
  const vals = win.map((b) => Number(b?.value)).filter((v) => Number.isFinite(v))
  const last = win[win.length - 1]
  const latest = Number(last?.value)
  if (!vals.length || !Number.isFinite(latest)) {
    return { latestDate: last?.date ?? null, latestValue: null, windowMonths: vals.length, percentile10y: null }
  }
  const le = vals.filter((v) => v <= latest).length
  return {
    latestDate: last.date,
    latestValue: latest,
    windowMonths: vals.length,
    percentile10y: Math.round((le / vals.length) * 1000) / 10,
  }
}

/**
 * 读 commodity_market 的 history-monthly，算主营商品当前价 10 年分位。
 * db：node:sqlite 连接句柄（由调用方传入，本模块零 import）。
 * commodityRef：SPOT-* 品种（T01 公司主营商品）。无月度序列的品种（锂/稀土/锑等）返回 no-monthly-data。
 * 返回 { status:'ok'|'no-monthly-data'|'no-series-bars', commodityRef, seriesName, unit,
 *         latestDate, latestValue, windowMonths, percentile10y, note }。
 */
export function computeCommodityPricePercentile(db, commodityRef) {
  const out = { commodityRef }
  if (!commodityRef) return { ...out, status: 'no-commodity' }
  const row = db.prepare(`SELECT payload FROM commodity_market WHERE symbol = ? AND kind = 'history-monthly'`).get(commodityRef)
  if (!row) return { ...out, status: 'no-monthly-data' }
  const doc = jsonParse(row.payload, null)
  const want = COMMODITY_PRIMARY_SERIES[commodityRef]
  const series = (doc?.series ?? []).find((s) => s.name === want) ?? (doc?.series ?? [])[0]
  if (!series || !Array.isArray(series.bars) || series.bars.length < 12) return { ...out, status: 'no-series-bars' }
  const pct = monthlyPercentile10y(series.bars)
  return {
    status: 'ok', ...out,
    seriesName: series.name, unit: series.unit ?? null, note: series.note ?? null,
    ...pct,
  }
}
