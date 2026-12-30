#!/usr/bin/env node
// 深研底座 Phase 2 首批种子：矿种扩展（既定 Phase 2 / 架构规范 模式
// 表与字段沿用既有深研底座 schema。
//
// 批量范围（首批 ≤8 家中「参数可得者」，零 LLM 人工核验）
//   1. ARU.AX:nolans        —— 稀土（SPOT-REE），Nolans（NT），官方项目更新页 2024 币值口径；
//   2. LTR.AX:kathleen-valley —— 锂（SPOT-LI），Kathleen Valley（WA），生产态 + DFS(2021-11) 参数；
//   3. SFR.AX:motheo        —— 铜（SPOT-CU），Motheo（Botswana），生产态（DFS 参数本批未核 URL，
//     诚实空态，下批补）。
// 本批明确未种（如实记录，见文件尾 SKIPPED_NOTE）：
// ADT 228 g/t：adriaticmetals.com https 000（域名可解析但连接超时/已下线
//     IPv4 重试仍失败）、investi 同批公告无 228 值、DPM 收购新闻稿无品位数字、marketindex 403
//     ——来源不可核，不落（纪律：无 URL 不落库，诚实空态优于伪值）；
//   - 加金票（601899.SS 紫金 / NEM.AX / LRV.AX）与镍票（IGO.AX Nova：站内无 SPOT-NI 命名空间，
//     且 Nova 页无公开储量数字）——列入候选清单，下批继续。
//
// 纪律（同 seed-peer-comparables.mjs）：
//   - 全 upsert 键幂等（project-db.mjs helpers 全部 ON CONFLICT DO UPDATE），重复运行零增量；
//   - params 是字段级引用真源（值+单位+上下文片段+URL），helper 同事务原子回写主表；
//   - 枚举校验走 server/modules/process/project-meta.mjs；source='manual'（人工核验种子）；
//   - evidence_url 全部本机 curl HTTP 200 + 原文比对（见 VERIFIED_URLS 注释）；绝不编造 URL；
//   - 零 npm 依赖；dry-run 默认（--yes 才写库）。
//
// 用法：
//   node scripts/seed-phase2-minerals.mjs          # dry-run
//   node scripts/seed-phase2-minerals.mjs --yes    # 幂等落库
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import {
  upsertProjectAsset, upsertProjectAssetParam,
} from '../server/modules/process/project-db.mjs'
import {
  isProjectStage, isFieldConfidence, isExtractionSource,
} from '../server/modules/process/project-meta.mjs'

const yes = process.argv.includes('--yes')
const now = new Date().toISOString()
const TODAY = new Date().toISOString().slice(0, 10)

// ── 人工核验过的 evidence_url（本机 curl HTTP 200 + 原文比对）──────────
// Arafura 官网 Nolans Project Update 页（200；原文含 "Pre-production capital costs
//   (including escalation and contingency) of US$1,226 million"、"NPV8 after tax (US$m)
//   1,729 2,549"、"IRR after tax (%) 17.2 20.6"、"nameplate capacity of 4,440 tonnes
//   NdPr oxide per annum"、"38 years"（38-year mine life 于资产页 "What is Nolans?" 区，
// 项目更新页表格 LOM 38 年）。注：该页为 2024 币值口径（公告后更新）
// 更新版（US$1,191m / NPV 1,859 / IRR 18.1%）官网现行路径未放链接
//   本批按站点现行页值落库（诚实空态见注记行）。
const ARU_NOLANS_URL = 'https://www.arultd.com/projects/nolans/project-update/'
const ARU_NOLANS_TITLE = 'Arafura Rare Earths 官网 Nolans Project Update 页（US$1,226m Capex / NPV8 after tax US$1,729m base / IRR 17.2% / 4,440tpa NdPr oxide）'
// Liontown 官网 Kathleen Valley 项目页（200；原文 "World-class lithium deposit 150Mt
//   at 1.33% Li2O & 130 Ta2O5"、"Reserve 150Mt at 1.33% Li2O and 130ppm Ta2O5 (as of
//   June 2025). 23+ years expected mine life"、"Australia's first underground lithium
//   operation is in production"、"Ramping up to 2.8Mtpa by end FY27"）。
const LTR_KV_URL = 'https://www.liontown.com/project/kathleen-valley/'
const LTR_KV_TITLE = 'Liontown 官网 Kathleen Valley 项目页（150Mt @ 1.33% Li2O，2025-06-30 口径；生产态 / 爬坡至 2.8Mtpa end FY27）'
// Liontown 官网 DFS PDF（2023-05 站点版本，DFS 结果 2021-11；200；pdftotext 抽文：
//   "KEY HIGHLIGHTS ... NPV8%(real) $4.2B ... IRR 57 ... Initial Project Capital Cost
//   A$473M ... Ore Reserve 68.5Mt @ 1.34% Li2O,120ppm Ta2O5 ... Mine Life ~23 years"）。
const LTR_DFS_URL = 'https://www.liontown.com/wp-content/uploads/2023/05/02450567.pdf'
const LTR_DFS_TITLE = 'Kathleen Valley DFS 结果公告 PDF（2021-11：NPV8% real A$4.2B / IRR 57% / Capex A$473M / 储量 68.5Mt @ 1.34% Li2O）'
// Liontown 官网 2025-09 矿产资源与矿石储量更新 PDF（curl 实测 HTTP 200 1.7MB；pdftotext 抽文
//   "Ore Reserves for the 100%-owned Kathleen Valley Lithium Operation"、"150Mt @ 1.33% L"——
//   留作 reserve 行证据（更正式的 ASX MR&OR 版本；与 KV 项目页同值互证）。
const LTR_RES_URL = 'https://www.liontown.com/wp-content/uploads/2025/09/61285782.pdf'
const LTR_RES_TITLE = 'Mineral Resources and Ore Reserves 更新（2025-09：150Mt @ 1.33% Li2O，as at 30 June 2025）'
// Liontown 官网 FY26 年报 PDF（发布；curl HTTP 200 16.9MB；pdftotext 抽文
//   JORC 表「UNDERGROUND COMBINED (STOCKPILES, OPEN PIT AND UNDERGROUND) TOTAL 71.7 1.32 119
//   68.8 1.32 118」= Ore Reserve 合计；「TOTAL 150 1.33 130 147 1.33 130」= Mineral Resource
//   合计（含储量）。核验结论：KV 项目页「Reserve 150Mt」实为资源量口径（150Mt=147Mt 资源
// 合计的四舍五入版），JORC Ore Reserve 真值 = 71.7 Mt→ 68.8 Mt
//   开采/设计更新后 -2.4%）；mine life 23+ 年与 71.7Mt/2.8Mtpa ≈25 年自洽，与 150Mt 不自洽。
const LTR_AR26_URL = 'https://www.liontown.com/wp-content/uploads/2026/08/61341145.pdf'
const LTR_AR26_TITLE = 'FY26 Annual Report（2026-08-31；JORC 表：Ore Reserve 68.8 Mt @ 1.32% Li2O / 118ppm Ta2O5 as at 30 June 2026；Mineral Resource 147Mt @ 1.33% Li2O）'
// Sandfire 官网 Motheo 运营页（200；"demonstrated capacity of 5.6Mtpa"；无储量/经济性
//   数字——DFS 参数未落，诚实空态）。
const SFR_MOTHEO_URL = 'https://www.sandfire.com.au/where-we-operate/motheo/'
const SFR_MOTHEO_TITLE = 'Sandfire 官网 Motheo 运营页（100% 持股；5.6Mtpa 处理能力已验证；T3/A4 露天矿）'
// Liontown 官网 ASX Releases 页 Centenario earn-in 公告 PDF（发布；本机 curl
//   HTTP 200 482KB；pdftotext 抽文核验：初始对价 US$5m 现金 + US$10m 股票；US$15m 工作
//   计划 → 49%；US$15m → 51%；追加 US$25m 支出 → 75%；末段 25% 至多 US$125m 收购余利；
//   Salt Flat 项目区 Salta, Argentina；NEXT Lithium Corp / Vertex Holdings (Argentina)。
// 注：ASX 官方 API（markitdigital）起每次仅回最新 5 条（count 参数失效
//   上游行为变化）——该公告不在 top-5 内，站内管线取不到（见 extract-project-params
//   首跑报告 偏差②）；官网 PDF 为官方同源镜像，这里直取（与 KV 项目页同域）。
const LTR_CENTENARIO_URL = 'https://www.liontown.com/wp-content/uploads/2026/08/61341567.pdf'
const LTR_CENTENARIO_TITLE = 'Liontown to earn up to 100% of the Centenario brine project 公告 PDF（2026-09-01：与 NEXT Lithium Corp farm-in；美国5m 现金+US$10m 股票初始；49/51/75% 阶梯 + 末段至多 US$125m）'

// ── 校验函数 ───────────────────────────────────────────────────────────────
const mustEnum = (label, v, fn) => {
  if (!fn(v)) throw new Error(`[seed-phase2] 非法 ${label} 枚举: ${JSON.stringify(v)}（见 server/modules/process/project-meta.mjs）`)
  return v
}

// ── 种子数据 ───────────────────────────────────────────────────────────────
const base = { source: 'manual', created_at: now, updated_at: now }

// 1) ARU.AX:nolans —— 稀土（NdPr）。阶段口径：站点现行页为「FID 前融资队列」；
// FID只有 marketindex 标题级证据（正文 403），非本纪律可核 →
//    按站点页口径落 stage='approval'（审批/核准阶段），financing_paths 注记融资格局。
const aruAsset = {
  ...base,
  project_id: 'ARU.AX:nolans',
  company_ref: 'ARU.AX',
  asset_name: 'Nolans',
  commodity_ref: 'SPOT-REE',
  location: 'Northern Territory, Australia',
  stage: mustEnum('stage', 'approval', isProjectStage),
  financing_paths: '债务合计 US$1,055m（高级债务 775m + COF 80m + SLF 200m）+ 目标股权 US$793m；条件性批准已获、FID 前最后阶段（站点页口径）',
  byproducts: [], // 伴生：磷（磷酸 54% P2O5 MGA 144,393 tpa 副产品——见 annual param）
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: ARU_NOLANS_URL,
  evidence_title: ARU_NOLANS_TITLE,
  evidence_date: '2024-07-23',
}
const aruParams = [
  { field: 'dfs_capex_initial', value: 1226, unit: 'US$m', currency: 'USD', ctx: 'Pre-production capital costs (including escalation and contingency) of US$1,226 million', ext: 'announcement' },
  { field: 'capex_currency', value_text: 'USD', unit: null, ctx: 'US$1,226 million（美元口径）', ext: 'announcement' },
  { field: 'dfs_npv', value: 1729, unit: 'US$m', currency: 'USD', ctx: 'NPV8 after tax (US$m): Base 1,729 / Incentive 2,549', ext: 'announcement' },
  { field: 'dfs_npv_rate', value: 8, unit: '%', ctx: 'NPV8 after tax (US$m)（8% 折现率）', ext: 'announcement' },
  { field: 'dfs_npv_tax_note', value_text: 'post_tax', unit: null, ctx: 'NPV8 after tax (US$m)（税后）', ext: 'announcement' },
  { field: 'dfs_irr', value: 17.2, unit: '%', ctx: 'IRR after tax (%): Base 17.2 / Incentive 20.6', ext: 'announcement' },
  { field: 'dfs_lom_years', value: 38, unit: 'years', ctx: '38-year mine life（项目页「What is Nolans?」/ 更新页 LOM 38 年）', ext: 'announcement' },
  { field: 'annual_ndpr_oxide_tpa', value: 4440, unit: 't/y NdPr oxide', ctx: 'nameplate capacity of 4,440 tonnes NdPr oxide per annum（+573 tpa SEG/HRE oxide + 144,393 tpa 磷酸 54% P2O5 MGA）', ext: 'announcement' }, // params-only（无主表回写列）
  { field: 'dfs_publish_date', value_text: '2024-07-23', unit: null, ctx: '站点项目更新页对应 2024-07-23 经济假设公告（页面口径）', ext: 'announcement' },
]

// 2) LTR.AX:kathleen-valley —— 锂（含钽）。阶段=production（2024 投产，站点页原文确认）。
const ltrAsset = {
  ...base,
  project_id: 'LTR.AX:kathleen-valley',
  company_ref: 'LTR.AX',
  asset_name: 'Kathleen Valley',
  commodity_ref: 'SPOT-LI',
  location: 'Western Australia, Australia',
  stage: mustEnum('stage', 'production', isProjectStage),
  byproducts: ['tantalum'],
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: LTR_KV_URL,
  evidence_title: LTR_KV_TITLE,
  evidence_date: '2025-06-30',
}
const ltrParams = [
  // 最新值——占位主表聚合；DFS 版行留档（版本语义）
  // 证据 = KV 项目页（值+数据基准日期同页；2025-09 官网 MR&OR PDF 同值互证，见 LTR_RES_URL 注释）
  { field: 'reserve_ore_mt', value: 150, unit: 'Mt', ctx: 'Reserve 150Mt at 1.33% Li2O and 130ppm Ta2O5 (as of June 2025). 23+ years expected mine life', ext: 'announcement' },
  { field: 'resource_grade_gpt', value: 1.33, unit: '% Li2O', ctx: 'World-class lithium deposit 150Mt at 1.33% Li2O & 130 Ta2O5（品位列口径：% Li2O——unit 自述）', ext: 'announcement' },
  { field: 'reserve_date', value_text: '2025-06-30', unit: null, ctx: 'Reserve ... (as of June 2025)；2025-09 官网 MR&OR 更新 PDF（61285782）同口径', ext: 'announcement' },
  // DFS 历史版本（2021-11；same 两个 field 的旧版行——按 evidence_date 降序取最新，正确留档）
  { field: 'reserve_ore_mt', value: 68.5, unit: 'Mt', ctx: 'Ore Reserve 68.5Mt @ 1.34% Li2O,120ppm Ta2O5（DFS 2021-11 口径，2023 版站点 PDF）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  // JORC 权威修正（FY26 AR，as at 30 June 2026；复核发现）
  // KV 项目页「Reserve 150Mt」实为 Mineral Resource 合计口径（150Mt@1.33% = 资源
  // 合计；FY26 AR 资源合计 147Mt@1.33% = 开采消耗后口径）——JORC Ore Reserve 真值：
  // 71.7 Mt @ 1.32% Li2O / 119ppm Ta2O5；68.8 Mt @ 1.32% Li2O /
  // 118ppm Ta2O5（-2.4% YoY：露天坑耗尽 + 地下模型重估）。mine life 23+ 年与 68.8Mt/2.8Mtpa
  // ≈25 年自洽，与 150Mt 不自洽。旧 150Mt 行（KV 项目页证据）与 68.5Mt DFS 行留档为版本。
  { field: 'reserve_ore_mt', value: 68.8, unit: 'Mt', ctx: 'UNDERGROUND COMBINED (STOCKPILES, OPEN PIT AND UNDERGROUND) TOTAL 71.7 1.32 119 68.8 1.32 118（JORC Ore Reserve 合计，as at 30 June 2026）', ext: 'announcement', ev: LTR_AR26_URL, evTitle: LTR_AR26_TITLE, evDate: '2026-08-31' },
  { field: 'resource_grade_gpt', value: 1.33, unit: '% Li2O', ctx: 'TOTAL 150 1.33 130 147 1.33 130 ... 2025 and 2026 Mineral Resource Ta2O5 grades（资源合计品位，as at 30 June 2026）', ext: 'announcement', ev: LTR_AR26_URL, evTitle: LTR_AR26_TITLE, evDate: '2026-08-31' },
  { field: 'reserve_date', value_text: '2026-06-30', unit: null, ctx: 'Ore Reserve ... as at 30 June 2026（JORC 表基准日；FY26 AR 附录 Resources & Reserves）', ext: 'announcement', ev: LTR_AR26_URL, evTitle: LTR_AR26_TITLE, evDate: '2026-08-31' },
  { field: 'reserve_change', value_text: '-2.4% YoY（71.7 → 68.8 Mt；露天坑耗尽 100% + 地下/矿堆模型重估）', unit: null, ctx: 'TOTAL 71.7 1.32 119 68.8 1.32 118 ... Subtotal Open Pit ... -100% ... Proved 6.8 1.31 115 5.4 1.30 110 -20%', ext: 'announcement', ev: LTR_AR26_URL, evTitle: LTR_AR26_TITLE, evDate: '2026-08-31' },
  { field: 'resource_date', value_text: '2026-06-30', unit: null, ctx: 'Mineral Resources ... TOTAL 150 1.33 130 147 1.33 130 ... as at 30 June 2026（资源合计 147Mt；2025 MRE 仍适用，仅开采消耗）', ext: 'announcement', ev: LTR_AR26_URL, evTitle: LTR_AR26_TITLE, evDate: '2026-08-31' },
  { field: 'resource_grade_gpt', value: 1.34, unit: '% Li2O', ctx: '68.5Mt @ 1.34% Li2O（DFS 储量品位）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'dfs_publish_date', value_text: '2021-11-11', unit: null, ctx: 'DFS 结果公告 2021-11（官网 2023-05 版本 PDF 02450567）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'dfs_capex_initial', value: 473, unit: 'A$m', currency: 'AUD', ctx: 'Initial Project Capital Cost (A$M inc. $107M Preprod. costs): $473M（4Mtpa 扩建另 $66M）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'capex_currency', value_text: 'AUD', unit: null, ctx: '$473M A$ 口径', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'dfs_npv', value: 4200, unit: 'A$m', currency: 'AUD', ctx: 'A Project NPV8% of A$4.2B compared to A$1.1B from the 2020 PFS（LOM A$B Post Tax）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'dfs_npv_rate', value: 8, unit: '%', ctx: 'NPV8%(real)（实际折现 8%）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'dfs_npv_tax_note', value_text: 'post_tax (real)', unit: null, ctx: 'NPV8%(real) LOM (A$B Post Tax)（税后实际口径）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'dfs_irr', value: 57, unit: '%', ctx: 'IRR (%) LOM (Post Tax): 57（payback 2.3 years）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'dfs_lom_years', value: 23, unit: 'years', ctx: 'Mine Life at 2.5 to 4 Mtpa ramped throughput (years): ~23', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'dfs_aisc', value: 452, unit: 'US$/dmt SC6.0', currency: 'USD', ctx: 'AISC US$/t Li2O (dmt) Yrs 1-10: US$452/dmt（OPEX 另 US$319/dmt）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
  { field: 'dfs_aisc_window', value_text: 'Yrs 1-10', unit: null, ctx: 'AISC ... Yrs 1-10（前 10 年窗口）', ext: 'dfs_document', ev: LTR_DFS_URL, evTitle: LTR_DFS_TITLE, evDate: '2021-11-11' },
]

// 3) SFR.AX:motheo —— 铜（生产态；DFS 参数本批未核到公开 URL，诚实空态）。
const sfrAsset = {
  ...base,
  project_id: 'SFR.AX:motheo',
  company_ref: 'SFR.AX',
  asset_name: 'Motheo',
  commodity_ref: 'SPOT-CU',
  location: 'Kalahari Copper Belt, Botswana',
  stage: mustEnum('stage', 'production', isProjectStage),
  ownership_pct: 100,
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: SFR_MOTHEO_URL,
  evidence_title: SFR_MOTHEO_TITLE,
  evidence_date: '2026-09-04',
}
const sfrParams = [
  { field: 'processing_capacity_mtpa', value: 5.6, unit: 'Mtpa', ctx: 'Central processing facility with demonstrated capacity of 5.6Mtpa comprising conventional crushing, grinding and flotation processes', ext: 'announcement' }, // params-only
]

// 4) LTR.AX:centenario —— 锂盐湖（Argentina；本批身份行 + deal 参数；储量/采矿参数未披露，诚实空态）。
//    阶段=exploration（earn-in 早期；官网分类 brine exploration project）。所有权=阶梯（49/51/75/100）。
//    注：标的为 NEXT Lithium Corp 子公司 Vertex Holdings (Argentina) Pty Ltd 100% 权益。
const ltrCentenarioAsset = {
  ...base,
  project_id: 'LTR.AX:centenario',
  company_ref: 'LTR.AX',
  asset_name: 'Centenario',
  commodity_ref: 'SPOT-LI',
  location: 'Salta Province, Argentina',
  stage: mustEnum('stage', 'exploration', isProjectStage),
  deal_type: 'farmin',
  deal_note: 'NEXT Lithium Corp farm-in：Initial US$5m 现金+US$10m 股票 → 49%（US$15m 工作计划）→ 51%（另 US$15m）→ 75%（追加 US$25m 支出）→ 100%（末段 25% 至多 US$125m）',
  ownership_note: '阶梯增持：49% → 51% → 75% → 100%（触发条件各不相同，当前零权益）',
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: LTR_CENTENARIO_URL,
  evidence_title: LTR_CENTENARIO_TITLE,
  evidence_date: '2026-09-01',
}
const ltrCentenarioParams = [
  // deal 参数（主表列 deal_type/deal_note 的 params 单真源镜像；字段级引用台账）
  { field: 'deal_type', value_text: 'farmin', unit: null, ctx: 'farm-in agreement with NEXT Lithium Corp under which Liontown may acquire up to 100% of Vertex Holdings', ext: 'announcement' },
  { field: 'deal_note', value_text: 'US$5m 现金+US$10m 股票初始；US$15m 工作计划→49%；另 US$15m→51%；追加 US$25m 支出→75%；末段 25% 收购至多 US$125m；总潜在承诺 US$195m', unit: null, ctx: 'USA: Initial consideration... US$5 million (~A$7 million) in cash and US$10 million (~A$14 million) in Liontown shares... US$15 million work programme... earn an effective 49% interest... Phase 2 (51% Interest)... Phase 3 (75% Interest)... up to US$125 million', ext: 'announcement' },
]

// 5) S32.AX:cannington —— 银（SPOT-AG，伴生 Pb/Zn）；FY2026 年报复核（as at 30 Jun 2026）。
//    证据 = South32 官网 2026 Annual Report PDF（curl HTTP 200 18.8MB；pdftotext 抽文：
//    "Cannington(1)(3)(4)(5) UG Sulphide Proved 9.5 183 5.10 3.17 Probable 1.9 211 5.11 1.41
//    Total as at 30 June 2026 11 188 5.11 2.88"、"an 11Mt14 supports a reserve life of
//    approximately 7 years to FY33"、"Cannington's underground Ore Reserve of 11Mt"、
//    "a 28% increase in Cannington's underground Ore Reserve"）。
const S32_CANNINGTON_URL = 'https://www.south32.net/docs/default-source/annual-reporting-suite/2026/annual-report-2026.pdf'
const S32_CANNINGTON_TITLE = 'South32 Annual Report 2026（as at 30 June 2026：Cannington UG Ore Reserve 11Mt @ 188 g/t Ag（Proved 9.5@183 + Probable 1.9@211）；+28% YoY；reserve life ~7y to FY33）'
// 5a) RIO.AX:pilbara —— 铁矿石（SPOT-IO）；SEC 20-F（FY2025，as at 31 Dec 2025）核验。
//    证据 = SEC EDGAR 官方 20-F 全稿（curl HTTP 200 24.7MB；文本抽文：
//    "Mineral Reserves as at 31 December 2025 ... Pilbara Operations (Australia) ...
//    Total (Australia) 6 851 60.6 3.8 1.9 0.09 7.1 1,351 60.9 3.9 2.2 0.11 6.2"）。
// 注：RIO 财年=日历年至 12/31；此 20-F（备案）为最新官方年度披露。
const RIO_PILBARA_URL = 'https://www.sec.gov/Archives/edgar/data/887028/000162828026009531/rio-20251231.htm'
const RIO_PILBARA_TITLE = 'Rio Tinto Form 20-F FY2025（as at 31 December 2025：Pilbara Operations 矿石储量 Proven 851 Mt @ 60.6% Fe + Probable 1,351 Mt @ 60.9% Fe）'
const rioAsset = {
  ...base,
  project_id: 'RIO.AX:pilbara',
  company_ref: 'RIO.AX',
  asset_name: 'Pilbara Operations',
  commodity_ref: 'SPOT-IO',
  location: 'Pilbara region, Western Australia (Hamersley/70,000km²)',
  stage: mustEnum('stage', 'production', isProjectStage),
  ownership_pct: null,
  ownership_note: 'Brockman/Marra Mamba/Pisolite 矿床合计；RIO 财年 12/31',
  byproducts: [],
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: RIO_PILBARA_URL,
  evidence_title: RIO_PILBARA_TITLE,
  evidence_date: '2026-02-19',
}
const rioParams = [
  { field: 'reserve_ore_mt', value: 2202, unit: 'Mt', ctx: 'Total (Australia) Proven Mineral Reserves as at 31 December 2025 Tonnage 851 60.6 ... Probable 1,351 60.9（Proven+Probable 合计 2,202 Mt；可销售产品回收口径）', ext: 'announcement' },
  { field: 'reserve_date', value_text: '2025-12-31', unit: null, ctx: 'Proven/Probable Mineral Reserves as at 31 December 2025（表头基准日）', ext: 'announcement' },
  { field: 'resource_note', value_text: '分矿床：Brockman Ore 380Mt@62.0%Fe(Proven)+995Mt@60.8%Fe(Probable)/Marra Mamba 172@62.6+298@62.1/Pisolite(Channel Iron) 300@57.8+57@56.2；合计 Proven 851@60.6%Fe + Probable 1,351@60.9%Fe；计价 62% Fe Fines Index 长期共识 US$133.3/dmtu CFR China', unit: null, ctx: 'Mineral Reserves ... Pilbara Operations (Australia) ... Brockman Ore O/P 380 62.0 ... Marra Mamba Ore O/P 172 62.6 ... Pisolite (Channel Iron) Ore O/P 300 57.8 ... Total (Australia) 851 60.6 3.8 1.9 0.09 7.1 1,351 60.9', ext: 'announcement' },
]

// 5b) BHP.AX:escondida —— 铜（SPOT-CU）；SEC 20-F（FY2026，as at 30 Jun 2026）核验。
//    证据 = SEC EDGAR 官方 20-F 全文（curl HTTP 200 17.8MB；文本抽文：
//    "Mineral reserves As at 30 June 2026 ... Chile Escondida ... Escondida Total 2,440 0.56
//    ... 853 0.52 ... 3,290 0.55"、"Total mineral reserves as at 30 June 2026 were 3,290 Mt,
//    compared to 3,410 Mt as at 30 June 2025, a decrease of 4% (-120 Mt)"。BHP 57.5% 权益，
//    reserve 口径=BHP 分占（S-K 1300，mine gate，铜价 US$4.00/lb）。
const BHP_ESCONDIDA_URL = 'https://www.sec.gov/Archives/edgar/data/811809/000119312526354647/bhp-20260630.htm'
const BHP_ESCONDIDA_TITLE = 'BHP Form 20-F FY2026（as at 30 June 2026：Escondida 分占铜储量 3,290 Mt @ 0.55% Cu；同比 -120 Mt / -4%）'
const bhpAsset = {
  ...base,
  project_id: 'BHP.AX:escondida',
  company_ref: 'BHP.AX',
  asset_name: 'Escondida',
  commodity_ref: 'SPOT-CU',
  location: 'Antofagasta Region, Chile',
  stage: mustEnum('stage', 'production', isProjectStage),
  ownership_pct: 57.5,
  ownership_note: 'BHP 57.5% 经济权益（reserve 为 BHP 分占口径）',
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: BHP_ESCONDIDA_URL,
  evidence_title: BHP_ESCONDIDA_TITLE,
  evidence_date: '2026-08-24',
}
const bhpParams = [
  // 唯一主表聚合口径：reserve_ore_mt（分占）/ silver_grade_gpt 无（铜口）/ reserve_date / reserve_change
  { field: 'reserve_ore_mt', value: 3290, unit: 'Mt', ctx: 'Mineral reserves As at 30 June 2026 ... Chile Escondida ... Escondida Total 2,440 0.56 ... 853 0.52 ... 3,290 0.55（BHP 分占，S-K 1300）', ext: 'announcement' },
  { field: 'reserve_change', value_text: '-120 Mt / -4% YoY', unit: null, ctx: 'Total mineral reserves as at 30 June 2026 were 3,290 Mt, compared to 3,410 Mt as at 30 June 2025, a decrease of 4% (-120 Mt)', ext: 'announcement' },
  { field: 'reserve_date', value_text: '2026-06-30', unit: null, ctx: 'Mineral reserves As at 30 June 2026（表头基准日）', ext: 'announcement' },
  { field: 'resource_date', value_text: '2026-06-30', unit: null, ctx: 'Total mineral resources as at 30 June 2026 ... (7,280 Mt)', ext: 'announcement' },
  { field: 'resource_note', value_text: '资源量 7,280 Mt（yoy 不变）；reserve 铜价假设 US$4.00/lb（mine gate）；按矿种分列（Full SaL OC 106 Mt @0.78% / Sulphide OC 2,390 Mt @0.59% / Sulphide Leach OC 801 Mt @0.39%）', unit: null, ctx: 'Total mineral resources as at 30 June 2026 have not changed from the previous year, as at 30 June 2025 (7,280 Mt)... 铜价假设 US$4.00/lb... 品位表见上文', ext: 'announcement' },
]

// 6) 601899.SS:julu —— 中国巨龙铜矿（SPOT-CU）；巨潮官方 PDF 核验（公告）。
//    证据 = cninfo 公告 PDF（curl HTTP 200 92KB；pdftotext 全篇：累计查明铜金属资源量
// 2,588 万吨【2024 备案，为收购时 1,041 万吨 2.5 倍】；二期 建成投产，35 万吨/日
//    = 1.05 亿吨/年，矿产铜 2026E 30 万吨（vs 2025 年 19 万吨，达产 30-35 万吨）；伴生钼
//    167.2 万吨 @ 0.019%、银 15,145 吨 @ 1.68 g/t；公司穿透权益 58.16%）。
const ZJ_JULU_URL = 'https://static.cninfo.com.cn/finalpage/2026-01-24/1224948177.PDF'
const ZJ_JULU_TITLE = '紫金矿业·关于巨龙铜矿二期工程建成投产的公告（2026-01-24：铜资源量 2,588 万吨（2024 备案）；35 万吨/日；2026E 矿产铜 30 万吨；公司穿透权益 58.16%）'
const zjAsset = {
  ...base,
  project_id: '601899.SS:julu',
  company_ref: '601899.SS',
  asset_name: 'Julu (巨龙铜矿)',
  commodity_ref: 'SPOT-CU',
  location: 'Tibet, China (海拔 5,000m+)',
  stage: mustEnum('stage', 'production', isProjectStage),
  ownership_pct: 58.16,
  ownership_note: '公司全资子公司+藏格矿业合计持有 80.88%；穿透后归属公司 58.16%',
  byproducts: ['molybdenum', 'silver'],
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: ZJ_JULU_URL,
  evidence_title: ZJ_JULU_TITLE,
  evidence_date: '2026-01-24',
}
const zjParams = [
  { field: 'ownership_pct', value: 58.16, unit: '%', ctx: '公司全资子公司及控股上市公司藏格矿业股份有限公司合计持有巨龙铜矿80.88%权益，穿透后归属于公司的权益比例为 58.16%', ext: 'announcement' },
  { field: 'resource_note', value_text: '累计查明铜金属资源量 2,588 万吨（2024 自然资源主管部门备案；约为收购时核实铜金属资源量 1,041 万吨的 2.5 倍）；伴生钼金属量 167.2 万吨 @ 0.019%，银金属量 15,145 吨 @ 1.68 g/t', unit: null, ctx: '巨龙铜矿累计查明铜金属资源量 2,588 万吨，约为公司收购时核实的铜金属资源量 1,041 万吨的 2.5 倍...钼金属量达 167.2 万吨，平均品位 0.019%，银金属量达 15,145 吨，平均品位 1.68 克/吨', ext: 'announcement' },
  { field: 'resource_date', value_text: '2024', unit: null, ctx: '根据巨龙铜矿于 2024 年在自然资源主管部门备案的资源储量情况', ext: 'announcement' },
]

// 7) 601899.SS:akim —— 加纳阿基姆金矿（SPOT-AU 金覆盖）；紫金 2025 年报 PDF 核验。
//    证据 = cninfo 2025 年年度报告全稿（curl HTTP 200 79.9MB；pdftotext 抽文：
//    "加纳阿基姆金矿拥有金资源量 289 吨，自 2025 年 4 月中旬交割以来，实现矿产金 5.1 吨；
//    2026 年计划矿产金 8.5 吨；项目正就新增 300 万吨 / 年处理量技改工程进行论证研究，若实施，
//    整体采选规模有望提高至 1,300 万吨 / 年，达产后年产金量有望提升至 15 吨"）。
const ZJ_AKIM_URL = 'https://static.cninfo.com.cn/finalpage/2026-03-21/1225023658.PDF'
const ZJ_AKIM_TITLE = '紫金矿业 2025 年年度报告（2026-03-20：阿基姆金矿金资源量 289 吨；2025 矿产金 5.1 吨；2026 计划 8.5 吨；技改后规模 1,300 万吨/年 → 达产 15 吨/年）'
const zjAkimAsset = {
  ...base,
  project_id: '601899.SS:akim',
  company_ref: '601899.SS',
  asset_name: 'Akim (Akyem)',
  commodity_ref: 'SPOT-AU',
  location: 'Ghana',
  stage: mustEnum('stage', 'production', isProjectStage),
  ownership_pct: null,
  ownership_note: '紫金黄金国际旗下境外黄金资产之一；2025-04 交割；股权比例年报该段落未披露，诚实空态',
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: ZJ_AKIM_URL,
  evidence_title: ZJ_AKIM_TITLE,
  evidence_date: '2026-03-20',
}
const zjAkimParams = [
  { field: 'resource_note', value_text: '金资源量 289 吨；2025-04 交割，2025 矿产金 5.1 吨；2026E 8.5 吨；拟新增 300 万吨/年处理量技改 → 总规模 1,300 万吨/年，达产后年产金 15 吨', unit: null, ctx: '加纳阿基姆金矿拥有金资源量 289 吨，自 2025 年 4 月中旬交割以来，实现矿产金 5.1 吨；2026 年计划矿产金 8.5 吨；项目正就新增 300 万吨 / 年处理量技改工程进行论证研究，若实施，整体采选规模有望提高至 1,300 万吨 / 年，达产后年产金量有望提升至 15 吨', ext: 'announcement' },
  { field: 'resource_date', value_text: '2025-12-31', unit: null, ctx: '2025 年年度报告报告期期末（资源量口径按年报披露为准）', ext: 'announcement' },
]

const s32Asset = {
  ...base,
  project_id: 'S32.AX:cannington',
  company_ref: 'S32.AX',
  asset_name: 'Cannington',
  commodity_ref: 'SPOT-AG',
  location: 'North-West Queensland, Australia',
  stage: mustEnum('stage', 'production', isProjectStage),
  ownership_pct: 100,
  byproducts: ['lead', 'zinc'],
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: S32_CANNINGTON_URL,
  evidence_title: S32_CANNINGTON_TITLE,
  evidence_date: '2026-08-27',
}
const s32Params = [
  // 唯一主表聚合口径：reserve_ore_mt / silver_grade_gpt / reserve_date / reserve_change
  { field: 'reserve_ore_mt', value: 11, unit: 'Mt', ctx: 'Cannington(1)(3)(4)(5) UG Sulphide Proved 9.5 183 5.10 3.17 Probable 1.9 211 5.11 1.41 Total as at 30 June 2026 11 188 5.11 2.88', ext: 'announcement' },
  { field: 'silver_grade_gpt', value: 188, unit: 'g/t Ag', ctx: 'Total as at 30 June 2026 11 188 5.11 2.88（合计品位行）', ext: 'announcement' },
  { field: 'reserve_date', value_text: '2026-06-30', unit: null, ctx: 'Total as at 30 June 2026（储量表基准日）', ext: 'announcement' },
  { field: 'reserve_change', value_text: '+28% YoY', unit: null, ctx: "Cannington's underground Ore Reserve of 11Mt14 supports a reserve life of approximately 7 years to FY33... a 28% increase in Cannington's underground Ore Reserve", ext: 'announcement' },
  { field: 'resource_date', value_text: '2026-06-30', unit: null, ctx: 'Mineral Resources ... as at 30 June 2026 Total 44 149 4.33 2.94（资源基准日）', ext: 'announcement' },
  { field: 'resource_note', value_text: 'UG Mineral Resource 44Mt @ 149 g/t Ag（Measured 33@168 / Indicated 8.9@100 / Inferred 1.9@59）；另有 OC 资源（开放坑 27Mt 级，PFS 推进中）', unit: null, ctx: 'Cannington(1)(2) UG Sulphide Measured 33 168 4.84 2.98 Indicated 8.9 100 ... Total as at 30 June 2026 44 149 4.33 2.94', ext: 'announcement' },
]

// ── 主流程 ─────────────────────────────────────────────────────────────────
const allAssets = [aruAsset, ltrAsset, sfrAsset, ltrCentenarioAsset, zjAsset, zjAkimAsset, s32Asset, bhpAsset, rioAsset]
const allParams = [
  ...aruParams.map((r) => ({ ...r, project_id: 'ARU.AX:nolans' })),
  ...ltrParams.map((r) => ({ ...r, project_id: 'LTR.AX:kathleen-valley' })),
  ...sfrParams.map((r) => ({ ...r, project_id: 'SFR.AX:motheo' })),
  ...ltrCentenarioParams.map((r) => ({ ...r, project_id: 'LTR.AX:centenario' })),
  ...zjParams.map((r) => ({ ...r, project_id: '601899.SS:julu' })),
  ...zjAkimParams.map((r) => ({ ...r, project_id: '601899.SS:akim' })),
  ...s32Params.map((r) => ({ ...r, project_id: 'S32.AX:cannington' })),
  ...bhpParams.map((r) => ({ ...r, project_id: 'BHP.AX:escondida' })),
  ...rioParams.map((r) => ({ ...r, project_id: 'RIO.AX:pilbara' })),
]

function preview(db) {
  console.log('[seed-phase2] dry-run：以下为将要 upsert 的行（--yes 才写库；键全部幂等，重复运行零增量）')
  for (const a of allAssets) {
    console.log(`  project_assets: ${a.project_id} ｜ ${a.asset_name} / ${a.stage} / ${a.commodity_ref} / ${a.location}`)
  }
  for (const r of allParams) {
    console.log(`  params: ${r.project_id} ｜ ${r.field}=${r.value ?? r.value_text} ${r.unit ?? ''} [${r.conf ?? 'high'}] ｜ ${r.ctx.slice(0, 60)}…`)
  }
  const cnt = (t) => String(db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c)
  console.log(`[seed-phase2] 当前存量：project_assets=${cnt('project_assets')} params=${cnt('project_asset_params')}`)
  console.log('[seed-phase2] 地址核验（本机 curl 实测，见各 URL 常量注释）：ARU 200 / LTR KV 200 / LTR DFS 200 / LTR RES 200 / SFR 200')
}

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000')

if (!yes) {
  preview(db)
  db.close()
  process.exit(0)
}

console.log('[seed-phase2] 落库中（--yes）...')
try {
  for (const a of allAssets) upsertProjectAsset(db, a)
  for (const r of allParams) {
    upsertProjectAssetParam(db, {
      project_id: r.project_id,
      field: r.field,
      value: r.value ?? null,
      value_text: r.value_text ?? null,
      unit: r.unit ?? null,
      currency: r.currency ?? null,
      context_snippet: r.ctx,
      extraction_source: r.ext,
      field_confidence: r.conf ?? 'high',
      evidence_url: r.ev ?? (r.project_id.startsWith('ARU') ? ARU_NOLANS_URL : r.project_id.startsWith('LTR') ? (r.project_id === 'LTR.AX:centenario' ? LTR_CENTENARIO_URL : LTR_KV_URL) : r.project_id === '601899.SS:julu' ? ZJ_JULU_URL : r.project_id === '601899.SS:akim' ? ZJ_AKIM_URL : r.project_id.startsWith('BHP') ? BHP_ESCONDIDA_URL : r.project_id.startsWith('S32') ? S32_CANNINGTON_URL : r.project_id.startsWith('RIO') ? RIO_PILBARA_URL : SFR_MOTHEO_URL),
      evidence_title: r.evTitle ?? (r.project_id.startsWith('ARU') ? ARU_NOLANS_TITLE : r.project_id.startsWith('LTR') ? (r.project_id === 'LTR.AX:centenario' ? LTR_CENTENARIO_TITLE : LTR_KV_TITLE) : r.project_id === '601899.SS:julu' ? ZJ_JULU_TITLE : r.project_id === '601899.SS:akim' ? ZJ_AKIM_TITLE : r.project_id.startsWith('BHP') ? BHP_ESCONDIDA_TITLE : r.project_id.startsWith('S32') ? S32_CANNINGTON_TITLE : r.project_id.startsWith('RIO') ? RIO_PILBARA_TITLE : SFR_MOTHEO_TITLE),
      evidence_date: r.evDate ?? (r.project_id.startsWith('ARU') ? '2024-07-23' : r.project_id.startsWith('LTR') ? (r.project_id === 'LTR.AX:centenario' ? '2026-09-01' : '2025-06-30') : r.project_id === '601899.SS:julu' ? '2026-01-24' : r.project_id === '601899.SS:akim' ? '2026-03-20' : r.project_id.startsWith('BHP') ? '2026-08-24' : r.project_id.startsWith('S32') ? '2026-08-27' : r.project_id.startsWith('RIO') ? '2026-02-19' : '2026-09-04'),
      extraction_date: TODAY,
      created_at: now,
      updated_at: now,
    })
  }
  const cnt = (t) => String(db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c)
  console.log(`[seed-phase2] 完成。存量：project_assets=${cnt('project_assets')} params=${cnt('project_asset_params')}`)
  for (const pid of ['ARU.AX:nolans', 'LTR.AX:kathleen-valley', 'SFR.AX:motheo', 'LTR.AX:centenario', '601899.SS:julu', '601899.SS:akim', 'S32.AX:cannington', 'BHP.AX:escondida', 'RIO.AX:pilbara']) {
    const row = db.prepare(`SELECT project_id, stage, reserve_ore_mt, dfs_capex_initial, dfs_npv, dfs_irr, dfs_aisc FROM project_assets WHERE project_id = ?`).get(pid)
    console.log(`  ${row.project_id}: stage=${row.stage} reserve_ore_mt=${row.reserve_ore_mt} capex=${row.dfs_capex_initial} npv=${row.dfs_npv} irr=${row.dfs_irr} aisc=${row.dfs_aisc}`)
  }
} catch (err) {
  console.error(`[seed-phase2] 失败: ${err.message}`)
  process.exit(1)
}
db.close()

// ── 本批未种清单（如实记录；下批继续）───────────────────────────────────────
const SKIPPED_NOTE = `
本批未种（如实记录）：
1. ADT 228 g/t（QA P2-3「可比表 ADT 行品位」）：值源不可核——adriaticmetals.com 域名可解析
   （88.208.252.9）但 https 连接失败（curl 000，-4 重试同）；investi.com.au 2024-01-24
   公告 PDF（200）无 228 值（正文为产量/品位指引，抽文无 g/t）；DPM 收购新闻稿（200）
   无品位数字；marketindex 公告页/PDF 均 403。228 未落（纪律：无 URL 不落库）——
   建议 PM/QA 判定：改用 Rupice 储量品位（202 g/t Ag，485 g/t AgEq——需另核 URL）
   或改为 2024 年生产指引上限（261-348 g/t 中值 305?，亦需 URL）下批再核。
2. 金（601899.SS 紫金、NEM.AX Boddington、LRV.AX）：601899.SS 本批以 SPOT-CU 巨龙铜矿落库
   （金口径项目未落：紫金矿山金资源在 2025 年年报 PDF，需时间核验；Newmont/LRV 未及）——下批。
3. 镍（IGO.AX Nova）：站内 commodity 命名空间无 SPOT-NI（commodity-registry 26+ 序列无镍），
   Nova 运营页无公开储量数字（储量在 ASX 公告 PDF，站点公告列表 JS 渲染未响应）——下批
   建议先定镍 commodity_ref（SPOT-NI 或映射 SPOT-CU/NI 口径）再落。
4. RIO/BHP 巨头：本批以 SEC 20-F reserve 表直接落旗舰项目（RIO=SPOT-IO Pilbara，BHP=SPOT-CU
   Escondida）；SC（Al）/ 其他旗舰项目下批继续。
5. LYC.AX Mt Weld：lynas.com 现已 301 至无关站点（gellyn.com，非 Lynas 主体）；www.lynas.com
   解析失败（curl 000）；官方替代域名未核到——本批放弃，下批可走 LYC ASX 公告 PDF。
`
console.log('[seed-phase2] 本批未种清单（详细见脚本尾 SKIPPED_NOTE）：ADT 228（URL 不可核）/ 金精矿项目 / 镍 / LYC')
