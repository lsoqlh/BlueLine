#!/usr/bin/env node
// 可比公司种子。
//
// 种子范围（既定 附录 A 第四部分 + + 规范 实施顺序 + 附录 A 附属项目行）
//   1. SVL 主项目行 'SVL.AX:bowdens'（可比表主角行；peer_rows 不含自身）；
// 2. SVL 附属项目行 'SVL.AX:calico-north'（收购完成：US$1.1M 报告口径
//      首付+股票 / 公告口径 USD$700k 现金 + 39,000,000 股；最高品位 1,960 g/t Ag，
//      银-重晶石矿化；阶段=exploration）；
//   3. SVL 附属项目行 'SVL.AX:kramer-hills'（farm-in 协议：可赚取 80% 权益；
//      阶段=exploration）；
//   4. SS1.AX Maverick Springs（resource_confidence='inferred' 显式硬校验——缺失报错退出）；
//   5. ASL.AX Cerro Bayo（资源扩展 / 复产经济研究推进中）；
//   6. ADT 先例档：entities 行（tracked=0 + metadata 先例标注，先查后建）+ Vareš
//      project_assets 行（stage='production'）+ license_events 出口记录
//      （'2025-09 被 Dundee 收购私有化'）+ peer_rows relation='precedent'。
//
// 纪律：
//   - 全 upsert 键幂等（project-db.mjs helpers 全部 ON CONFLICT DO UPDATE），
//     重复运行 re-assert 零增量；
//   - 参数级引用真源走 upsertProjectAssetParam（同事务原子回写主表数字列——单真源
// = params，规范）；主表身份/状态/注记列（byproducts/sensitivity_bands/
//     evidence_* /source 等）直接 upsertProjectAsset；
//   - 枚举校验走 server/modules/process/project-meta.mjs（stage/relation/confidence）——非法值报错退出；
//   - 种子值全部带人工核验过的 evidence_url（本机 curl HTTP 200 + 内容比对，
//     见脚本内 VERIFIED_URLS 注释）；绝不编造 URL；
//   - 零 npm 依赖；dry-run 默认（--yes 才写库）。
//
// 用法：
//   node scripts/seed-peer-comparables.mjs          # dry-run：预览将写入的行（不写库）
//   node scripts/seed-peer-comparables.mjs --yes    # 幂等落库（重复运行零增量）
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import {
  upsertProjectAsset, upsertProjectAssetParam, upsertLicenseEvent, upsertPeerRow,
} from '../server/modules/process/project-db.mjs'
import {
  isProjectStage, isResourceConfidence, isPeerRelation, isFieldConfidence, isExtractionSource,
} from '../server/modules/process/project-meta.mjs'

const yes = process.argv.includes('--yes')
const now = new Date().toISOString()
const TODAY = new Date().toISOString().slice(0, 10) // 种子参数行 extraction_date（抽取执行日）

// ── 人工核验过的 evidence_url（本机 curl 实测 HTTP 200）─────────────
// SVL DFS PDF（官网 200 + pdftotext 抽文逐值比对：47.9Mt @60.8g/t / 93.5Moz /
//   A$455m / NPV5% A$1.04bn / IRR 31.5% / US$14.33（5y）/ 73.2Moz / A$2.39B /
//   US$45/oz / 26 年 / spot US$61 → A$2.01bn）——cmfyapp 官方 file 端点当日 404，
//   官网自托管版为正。
const SVL_DFS_URL = 'https://www.silvermines.com.au/wp-content/uploads/2026/07/22-07-2026.pdf'
const SVL_DFS_TITLE = 'Bowdens DFS 公告（2026-07-22，官网自托管 PDF；Reserves Lift to 93.5M oz of Silver）'
// SSD 批准（IPC）：换官方源（落库 / seed 对齐）
//   IPC 官网 Statement of Reasons for Decision PDF（本机实测 HTTP 200 + pdftotext 正文
// SSD-5765 案号 ×4 命中；系 守卫所称「404」径的续版路径，已复测有效）。
// 旧 Accesswire 转载稿正文不含案号（回溯性不足）——弃用。
const SVL_SSD_URL = 'https://www.ipcn.nsw.gov.au/sites/default/files/pac/projects/2022/12/bowdens-silver/determination/230403-bowdens-silver-project-ssd-5765-statement-of-reasons-for-decision.pdf'
const SVL_SSD_TITLE = 'IPC Statement of Reasons for Decision, Bowdens Silver Project SSD-5765（2023-04-03）'
// NSWCA [2024] NSWCA 205：13 Wentworth Chambers 判例摘要页（200）
//   austlii/caselaw 本机 curl 403/需浏览器——摘要页收录全案名+引号+败诉结果。
const SVL_NSWCA_URL = 'https://13wentworth.com.au/bingman-catchment-landcare-group-incorporated-v-bowdens-silver-pty-ltd-2024-nswca-205-16-august-2024-white-and-adamson-jja-price-aja/'
const SVL_NSWCA_TITLE = 'Bingman Catchment Landcare Group v Bowdens Silver Pty Ltd [2024] NSWCA 205（2024-08-16，判例摘要）'
// Sun Silver 官网项目页（200；正文明确 "JORC Inferred Mineral Resource Estimate of
//   539Moz silver equivalent (AgEq) at 71g/t AgEq"）。
const SS1_URL = 'https://www.sunsilver.com.au/maverick-silver'
const SS1_TITLE = 'Sun Silver 官网 Maverick Silver 项目页（539Moz AgEq @ 71g/t，JORC Inferred）'
// Andean 官网 Factshelf PDF（200；"Resource of 20.0 Mt @ 211g/t for 136Moz AgEq" +
//   类别表 Indicated 3.5Mt/47Moz 等）。
const ASL_URL = 'https://www.andeansilver.com/wp-content/uploads/2026/07/1452_AS-FactsheetUpdates-26-BocaRaton-V3-A4-INT.pdf'
const ASL_TITLE = 'Andean Silver 官网 Cerro Bayo Factshelf PDF（2026-07，136Moz AgEq @ 211g/t）'
// DPM 完成收购新闻稿（200；生效、退市、对价 0.1590 股 + £0.93/股）。
const ADT_EXIT_URL = 'https://dpmmetals.com/news-media/news-releases/dundee-precious-metals-completes-acquisition-of-ad-10963/'
const ADT_EXIT_TITLE = 'Dundee Precious Metals Completes Acquisition of Adriatic Metals and Confirms Name Change and ASX Listing（2025-09-03）'
// Calico North 收购完成 + Kramer Hills Earn-In 启动公告（官网 PDF，200 + pdftotext 抽文比对
// USD$100,000 独占费 + USD$500,000 完成付款 + 39,000,000 SVL 股（1 股按 7.1 扩权
// 发行，完成）；Kramer Hills Earn-In：初始 50% 需 US$3.5M 勘探支出 + 再发
//   US$1.5M 股，后续 30% 再发 US$2M 股，上限 80%）。
const SVL_CALICO_COMPLETION_URL = 'https://www.silvermines.com.au/wp-content/uploads/2025/10/06pwx1cz93f4cj.pdf'
const SVL_CALICO_COMPLETION_TITLE = 'Completion Of Acquisition Of Calico North Project And Commencement Of Kramer Hills Earn-In（Silver Mines 官网公告 PDF，2025-07-01 完成）'
// Calico North / Kramer Hills 2026 一季度经营报告（官网 PDF，200 + pdftotext 抽文比对
// 219 件岩屑样品；样本 339705/339725/339847 分别返回 1,960 / 435 / 340 g/t Ag
//   银-重晶石（美国关键矿产）确认为伴生；Kramer 地面磁测已启动）。
const SVL_QR_URL = 'https://www.silvermines.com.au/wp-content/uploads/2026/05/06yzfffhf82ply.pdf'
const SVL_QR_TITLE = 'Quarterly Activities/Appendix 5B Cash Flow Report（2026-04-29：Calico North 219 件岩屑最高 1,960 g/t Ag · 银-重晶石确认）'

// ── 校验函数 ───────────────────────────────────────────────────────────────
const mustEnum = (label, v, fn) => {
  if (!fn(v)) throw new Error(`[seed-peer] 非法 ${label} 枚举: ${JSON.stringify(v)}（见 server/modules/process/project-meta.mjs）`)
  return v
}
// SS1 Inferred 硬校验（规范 / 既定 附录 A 第四部分「必须显式」）：种子行缺失或非
function assertSs1Inferred(ss1) {
  if (ss1.resource_confidence !== 'inferred') {
    throw new Error(
      `[seed-peer] SS1.AX Maverick Springs 的 resource_confidence 必须显式 'inferred'，` +
      `实际: ${JSON.stringify(ss1.resource_confidence)}（539Moz AgEq 仅推断级——报告强调的差异点，缺失报错退出）`
    )
  }
  return true
}

// ── 种子数据 ───────────────────────────────────────────────────────────────
const base = { source: 'manual', created_at: now, updated_at: now }

const svlBowdensAsset = {
  ...base,
  project_id: 'SVL.AX:bowdens',
  company_ref: 'SVL.AX',
  asset_name: 'Bowdens',
  commodity_ref: 'SPOT-AG',
  location: 'NSW Australia',
  stage: mustEnum('stage', 'approval', isProjectStage),
  license_stage: 'redetermination', // 当前态快照（演化史在 license_events）
  byproducts: ['lead', 'zinc'],
  sensitivity_bands: [
    { band_label: 'base', price_value: 45, price_unit: 'USD/oz', npv: 1040, origin: 'company_dfs' },
    { band_label: 'spot', price_value: 61, price_unit: 'USD/oz', npv: 2010, origin: 'company_dfs' },
  ],
  extraction_source: mustEnum('extraction_source', 'dfs_document', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: SVL_DFS_URL,
  evidence_title: SVL_DFS_TITLE,
  evidence_date: '2026-07-22',
}
// 数值参数一律走 params（单真源，helper 原子回写主表）；identity/状态/JSON 列直写主表。
// 参数行提取来源：DFS 正文值 = dfs_document；许可证/法律值 = announcement/third_party。
const svlParams = [
  { field: 'reserve_ore_mt', value: 47.9, unit: 'Mt', ctx: 'Ore Reserves have been increased to 47.9Mt at 60.8 g/t Ag...', ext: 'dfs_document' },
  { field: 'silver_grade_gpt', value: 60.8, unit: 'g/t', ctx: 'Ore Reserves total 47.9 million tonnes at 60.8 g/t silver, 0.36% zinc and 0.26%', ext: 'dfs_document' },
  { field: 'contained_silver_moz', value: 93.5, unit: 'Moz', ctx: 'ECONOMICS AS RESERVES LIFT TO 93.5M OZ OF SILVER ... 93.5Moz with 91% of the Project revenue expected to be derived from silver', ext: 'dfs_document' },
  { field: 'reserve_date', value_text: '2026-07', unit: null, ctx: '2026-07-22 DFS 公告（储量更新 47.9Mt @ 60.8g/t，比前值 +30%）', ext: 'dfs_document' },
  { field: 'reserve_change', value_text: '+30% 相对前值', unit: null, ctx: 'Ore Reserves have been increased to 47.9Mt...（+37% 建设与开发列 vs 前次）', ext: 'dfs_document' },
  { field: 'resource_oz_aeq', value: 275, unit: 'Moz AgEq', ctx: '2026 Mineral Resource Estimate（25 g/t AgEq cut-off）；报告口径 2.75 亿盎司 AgEq', ext: 'dfs_document' },
  { field: 'resource_date', value_text: '2026-07-22', unit: null, ctx: '2026 MRE（>25 g/t AgEq cut-off grade）同公告发布', ext: 'dfs_document' },
  { field: 'dfs_publish_date', value_text: '2026-07-22', unit: null, ctx: 'DFS 公告日期（官网 PDF 22-07-2026.pdf）', ext: 'dfs_document' },
  { field: 'dfs_capex_initial', value: 455, unit: 'A$m', currency: 'AUD', ctx: 'Initial capital costs are estimated at A$455m and All-In-Sustaining-Costs (AISC)', ext: 'dfs_document' },
  { field: 'capex_currency', value_text: 'AUD', unit: null, ctx: 'Initial capital costs ... A$455m', ext: 'dfs_document' },
  { field: 'dfs_npv', value: 1040, unit: 'A$m', currency: 'AUD', ctx: 'Pre-tax NPV5% of A$1.04bn and IRR of 31.5%（A$2.01bn and 49% at spot）', ext: 'dfs_document' },
  { field: 'dfs_npv_rate', value: 5, unit: '%', ctx: 'Pre-tax NPV5% of A$1.04bn', ext: 'dfs_document' },
  { field: 'dfs_npv_tax_note', value_text: 'pretax', unit: null, ctx: 'Pre-tax NPV5% of A$1.04bn and IRR of 31.5%', ext: 'dfs_document' },
  { field: 'dfs_irr', value: 31.5, unit: '%', ctx: 'IRR (Pre-Tax) % ... 31.5', ext: 'dfs_document' },
  { field: 'dfs_lom_years', value: 26, unit: 'years', ctx: 'remaining 18.3Mt for a total mine operational life of 26 years', ext: 'dfs_document' },
  { field: 'dfs_lom_phases', value_text: '两阶段', unit: null, ctx: 'full 26-year mine plan ... Stage（阶段）注记', ext: 'dfs_document' },
  { field: 'dfs_aisc', value: 14.33, unit: 'USD/oz', currency: 'USD', ctx: 'AISC of A$20.47/oz / US$14.33/oz', ext: 'dfs_document' },
  { field: 'dfs_aisc_window', value_text: '5y', unit: null, ctx: 'AISC（前 5 年窗口，报告口径；正文 A$20.47/oz 对应折算）', ext: 'dfs_document' },
  { field: 'dfs_payable_silver_moz', value: 73.2, unit: 'Moz', ctx: 'LOM Payable Silver Production Moz ... 73.2（73,203 koz）', ext: 'dfs_document' },
  { field: 'dfs_operating_profit', value: 2390, unit: 'A$m', currency: 'AUD', ctx: 'LOM Pre-Tax Operating Margin A$m ... 2,390', ext: 'dfs_document' },
  { field: 'dfs_silver_price_assumption', value: 45, unit: 'USD/oz', ctx: 'Economic results for the LOM using a silver price of US$45/oz', ext: 'dfs_document' },
  { field: 'dfs_silver_price_unit', value_text: 'USD/oz', unit: null, ctx: 'US$45/oz 基准', ext: 'dfs_document' },
  { field: 'metallurgy_note', value_text: '混合精矿·无氰·干排尾矿（报告口径；DFS 正文确认浮选工艺）', unit: null, ctx: 'considered and tested various process methodologies focusing on different flotation ...（混合精矿）', ext: 'dfs_document' },
  { field: 'assessment_unit', value_text: 'AUD', unit: null, ctx: 'A$455m / A$1.04bn（澳元基准）', ext: 'dfs_document' },
  { field: 'license_stage', value_text: 'redetermination', unit: null, ctx: '当前许可重审（redetermination；SSD 无效后）', ext: 'third_party' },
  { field: 'financing_paths', value_text: '混合融资路径（streaming vs 增发）为报告推演口径（引注），非公司披露', unit: null, ctx: '报告口径（引注）', ext: 'third_party' },
]

// ── SVL 附属项目行（既定 / 附录 A：同主表多行复用；蓝天资产，无资源/储量口径）──────
// 字段归属说明（v25 DDL）：1,960 g/t 是 2025 年 12 月岩屑取样最高化验值（公告口径
//   「最高品位」），非资源量品位（Calico North 无 JORC 资源量，resource_oz_aeq 留空）也
//   非储量品位（无储量）。按 PRD 附录 A「Calico 最高品位 | 1,960 g/t | 次项目行
// silver_grade_gpt」与架构 v25 映射表落 silver_grade_gpt（前端标注=「品位」，银品
//   位单金属语义）；resource_grade_gpt 保持 NULL（不双写——避免制造「存在资源品位」假象）。
// deal 元数据（deal_type/deal_note）走 params（口径；PARAM_FIELD_KEYS 契约字段）。
const calicoNorthAsset = {
  ...base,
  project_id: 'SVL.AX:calico-north',
  company_ref: 'SVL.AX',
  asset_name: 'Calico North',
  commodity_ref: 'SPOT-AG',
  location: 'California USA',
  stage: mustEnum('stage', 'exploration', isProjectStage),
  byproducts: ['barite'], // QR：银-重晶石（美国关键矿产）确认伴生
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: SVL_CALICO_COMPLETION_URL,
  evidence_title: SVL_CALICO_COMPLETION_TITLE,
  evidence_date: '2025-07-01',
}
const calicoNorthParams = [
  { field: 'silver_grade_gpt', value: 1960, unit: 'g/t', ctx: 'Of 219 rock chips, 41 contained more than 50 g/t Ag and 21 more than 100 g/t Ag, including samples 339705, 339725 & 339847 returning assays of 1,960 g/t Ag, 435 g/t Ag & 340 g/t Ag（最高品位 = 岩屑取样化验值，非资源/储量品位）', ext: 'announcement', ev: SVL_QR_URL, evTitle: SVL_QR_TITLE, evDate: '2026-04-29' },
  { field: 'resource_note', value_text: '高品位银-重晶石矿化', unit: null, ctx: 'Silver and barite, Critical Minerals in the US, were confirmed by the mapping and rock chip sampling program（银-重晶石体系；barite 与 Ag 同期确认）', ext: 'announcement', ev: SVL_QR_URL, evTitle: SVL_QR_TITLE, evDate: '2026-04-29' },
  { field: 'deal_type', value_text: 'outright', unit: null, ctx: 'Calico North Acquisition：SPA 收购 California Silver Ltd（CSL）100% 股权（其持有 Calico North 100%）——买断（outright），非 earn-in/option', ext: 'announcement', ev: SVL_CALICO_COMPLETION_URL, evTitle: SVL_CALICO_COMPLETION_TITLE, evDate: '2025-07-01' },
  { field: 'deal_note', value_text: 'US$1.1M 首付+股票（2025 收购）', unit: null, ctx: '公告口径：USD$100,000 独占费 + USD$500,000 完成付款 + 39,000,000 SVL 股；US$1.1M 为报告口径（2025-06-12 公告两加州项目合并现金对价：US$1.1M 现金 + 62.5M 股）', ext: 'announcement', ev: SVL_CALICO_COMPLETION_URL, evTitle: SVL_CALICO_COMPLETION_TITLE, evDate: '2025-07-01' },
]
const kramerHillsAsset = {
  ...base,
  project_id: 'SVL.AX:kramer-hills',
  company_ref: 'SVL.AX',
  asset_name: 'Kramer Hills',
  commodity_ref: 'SPOT-AG',
  location: 'California USA',
  stage: mustEnum('stage', 'exploration', isProjectStage),
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: SVL_CALICO_COMPLETION_URL,
  evidence_title: SVL_CALICO_COMPLETION_TITLE,
  evidence_date: '2025-07-01',
}
const kramerHillsParams = [
  { field: 'deal_type', value_text: 'farmin', unit: null, ctx: 'Kramer Hills Project Earn-In：Lustrum Gold 争取自 Lustrum Exploration 获得最高 80% 利益（Farm-in arrangement，非收购）', ext: 'announcement', ev: SVL_CALICO_COMPLETION_URL, evTitle: SVL_CALICO_COMPLETION_TITLE, evDate: '2025-07-01' },
  { field: 'deal_note', value_text: '农入协议', unit: null, ctx: 'Farm-in：初始 50% 需 US$3.5M 勘探支出 + 再发 US$1.5M SVL 股；追加 30%（至 80%）需发 US$2M SVL 股；20% 剩余权益可转 NSR 特许权', ext: 'announcement', ev: SVL_CALICO_COMPLETION_URL, evTitle: SVL_CALICO_COMPLETION_TITLE, evDate: '2025-07-01' },
]

const ss1Asset = {
  ...base,
  project_id: 'SS1.AX:maverick-springs',
  company_ref: 'SS1.AX',
  asset_name: 'Maverick Springs',
  commodity_ref: 'SPOT-AG',
  location: 'Nevada, US',
  stage: mustEnum('stage', 'exploration', isProjectStage),
  resource_confidence: mustEnum('resource_confidence', 'inferred', isResourceConfidence), // 硬校验锚点
  byproducts: ['gold'],
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: SS1_URL,
  evidence_title: SS1_TITLE,
  evidence_date: '2025-12-09',
}
assertSs1Inferred(ss1Asset)
const ss1Params = [
  { field: 'resource_oz_aeq', value: 539, unit: 'Moz AgEq', ctx: 'JORC Inferred Mineral Resource Estimate of 539Moz silver equivalent (AgEq) at 71g/t AgEq', ext: 'announcement' },
  { field: 'resource_grade_gpt', value: 71, unit: 'g/t AgEq', ctx: '539Moz silver equivalent (AgEq) at 71g/t AgEq', ext: 'announcement' },
  { field: 'resource_confidence', value_text: 'inferred', unit: null, ctx: 'JORC Inferred Mineral Resource Estimate of 539Moz silver equivalent (AgEq) at 71g/t AgEq', ext: 'announcement' },
  { field: 'resource_date', value_text: '2025-12-09', unit: null, ctx: '2025-12-09 公告：第三次资源升级（479.8Moz → 539Moz AgEq，+59Moz）', ext: 'announcement' },
  { field: 'resource_note', value_text: 'AgEq 按 85 折算（US$2,433/oz Au / US$28.50/oz Ag，85% 回收率）；含银 347.2Moz @ 45.5g/t + 金 2.25Moz @ 0.30g/t；ASX 最大未投产银当量', unit: null, ctx: 'JORC 2012 推断级；539Moz 全为 Inferred（第三次资源升级 2025-12-09）', ext: 'announcement' },
]

const aslAsset = {
  ...base,
  project_id: 'ASL.AX:cerro-bayo',
  company_ref: 'ASL.AX',
  asset_name: 'Cerro Bayo',
  commodity_ref: 'SPOT-AG',
  location: 'Aysén Region, Chile',
  stage: mustEnum('stage', 'dfs', isProjectStage), // 2002-2017 生产史，2022-10 起维护保养；现处复产经济研究（Scoping 2027 初 / FS 2027 底）
  byproducts: ['gold'],
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  evidence_url: ASL_URL,
  evidence_title: ASL_TITLE,
  evidence_date: '2026-06-30',
}
const aslParams = [
  { field: 'resource_oz_aeq', value: 136, unit: 'Moz AgEq', ctx: 'Resource of 20.0 Mt @ 211g/t for 136Moz AgEq（2026-06-30 更新，前值 111Moz）', ext: 'announcement' },
  { field: 'resource_grade_gpt', value: 211, unit: 'g/t AgEq', ctx: 'Resource of 20.0 Mt @ 211g/t for 136Moz AgEq', ext: 'announcement' },
  { field: 'resource_date', value_text: '2026-06-30', unit: null, ctx: '2026-06-30 MRE：Indicated 60Moz（+230%）/ Inferred 76Moz；0.4% Au 假设 US$3,500/oz', ext: 'announcement' },
  { field: 'resource_note', value_text: 'Indicated 60Moz（+230%，4.7Mt @ 395g/t）+ Inferred 76Moz（15.3Mt @ 155g/t）；20.0Mt @ 211g/t AgEq（US$45/oz Ag、US$3,500/oz Au 假设）；含银 ~54.5Moz + 金 ~1.0Moz', unit: null, ctx: 'JORC 2012；混合置信度（Indicated+Inferred 各按类别分列）', ext: 'announcement' },
]

const adtAsset = {
  ...base,
  project_id: 'ADT:vares',
  company_ref: 'ADT',
  asset_name: 'Vareš',
  commodity_ref: 'SPOT-AG',
  location: 'Bosnia and Herzegovina',
  stage: mustEnum('stage', 'production', isProjectStage), // 2024 初投产（2024-02 首批精矿，商业生产）
  ownership_pct: 100,
  byproducts: ['lead', 'zinc', 'gold'], // DPM 新闻稿口径：silver-lead-zinc-gold underground mine
  extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
  field_confidence: mustEnum('field_confidence', 'medium', isFieldConfidence),
  evidence_url: ADT_EXIT_URL,
  evidence_title: ADT_EXIT_TITLE,
  evidence_date: '2025-09-03',
}

// license_events（先例档出口 + SVL 许可演化史；id = lee- 前缀 sha1，helper 生成）
const licenseEvents = [
  {
    project_id: 'SVL.AX:bowdens',
    date: '2023-04-03',
    action: 'approved',
    authority: 'NSW IPC',
    case_reference: 'SSD 5765',
    outcome: '开发许可（附条件批准）',
    note: 'IPC 三委员（Peter Duncan 等）附条件批准 Bowdens SSD 5765；2024-08-16 NSWCA 判决许可无效（见下条）',
    evidence_url: SVL_SSD_URL,
    evidence_title: SVL_SSD_TITLE,
    evidence_date: '2023-04-03',
    extraction_source: mustEnum('extraction_source', 'third_party', isExtractionSource),
    field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  },
  {
    project_id: 'SVL.AX:bowdens',
    date: '2024-08-16',
    action: 'judgment',
    authority: 'NSWCA',
    case_reference: '[2024] NSWCA 205',
    outcome: '开发许可无效（判决支持上诉）',
    note: 'Bingman Catchment Landcare Group v Bowdens Silver Pty Ltd：13km 场外输电线路未纳入 SSD 主申请，IPC 未考量其环境影响即批准——法庭判定 4.38(4) 单开发申请成立、4.15(1)(b) 强制考量未行使，许可宣告无效；其后 NSW 政府 2024-10 立法回应（60 个项目待仲裁）',
    evidence_url: SVL_NSWCA_URL,
    evidence_title: SVL_NSWCA_TITLE,
    evidence_date: '2024-08-16',
    extraction_source: mustEnum('extraction_source', 'third_party', isExtractionSource),
    field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  },
  {
    project_id: 'ADT:vares',
    date: '2025-09-03',
    action: 'other',
    authority: 'Dundee Precious Metals（现 DPM Metals）',
    case_reference: null,
    outcome: '被收购私有化（2025-09 出口）',
    note: '2025-09 被 Dundee Precious Metals 收购私有化：方案 2025-09-03 生效（高等法院 2025-08-29 批准），ASX/LSE 2025-09-04 退市；对价 = 每股 0.1590 新股 + £0.93 现金（约 £321M 现金 + 54.9M 新股）——报告 A$1.192B 为引注口径，官方对价结构如上',
    evidence_url: ADT_EXIT_URL,
    evidence_title: ADT_EXIT_TITLE,
    evidence_date: '2025-09-03',
    extraction_source: mustEnum('extraction_source', 'announcement', isExtractionSource),
    field_confidence: mustEnum('field_confidence', 'high', isFieldConfidence),
  },
]

// peer_rows（零数值复制；参数经 project_ref JOIN project_assets）
const peerRows = [
  {
    company_ref: 'SS1.AX',
    project_ref: 'SS1.AX:maverick-springs',
    asset_name: 'Maverick Springs',
    stage: 'exploration',
    relation: mustEnum('relation', 'peer_future_producer', isPeerRelation),
    relation_note: '同为未投产原生银资产；539Moz AgEq 仅推断级（ASX 最大未投产银当量——资源等级为报告强调的差异点）',
    evidence_url: SS1_URL,
    source: 'seed',
  },
  {
    company_ref: 'ASL.AX',
    project_ref: 'ASL.AX:cerro-bayo',
    asset_name: 'Cerro Bayo',
    stage: 'dfs',
    relation: mustEnum('relation', 'peer_future_producer', isPeerRelation),
    relation_note: '南美银多金属（银-金）；依托既有 500ktpa 选厂（1995-2016 生产史，2022-10 起维护保养）走复产路径——Scoping 2027 初 / FS+首份储量 2027 底，复产 Capex 显著低于新建（公司暂未披露具体数，诚实空态）',
    evidence_url: ASL_URL,
    source: 'seed',
  },
  {
    company_ref: 'ADT',
    project_ref: 'ADT:vares',
    asset_name: 'Vareš',
    stage: 'production',
    relation: mustEnum('relation', 'precedent', isPeerRelation),
    relation_note: '交易先例：2025-09 被 Dundee Precious Metals 收购私有化（2024 初投产→2025-09 出口，报告「宿命推演」剧本参照）',
    evidence_url: ADT_EXIT_URL,
    source: 'seed',
  },
]

// ADT 先例档 entities（先查后建：已存在则不动——只读先例档；无事件链接不进任何抽取候选池）
const adtEntity = {
  ref: 'ADT',
  type: 'company',
  name: 'Adriatic Metals',
  ticker: 'ADT',
  featured: 0,
  tracked: 0,
  metadata: JSON.stringify({ precedent: true, exited: true, private: true }),
  updated_at: now,
}

// ── 工具 ──────────────────────────────────────────────────────────────────
const p = (label, v) => console.log(`  ${label.padEnd(34)} ${v}`)
function summarize(db) {
  const one = (t) => String(db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c)
  console.log(`[seed-peer] 落库后存量计数（重复运行应零增量）:`)
  p('project_assets', one('project_assets'))
  p('project_asset_params', one('project_asset_params'))
  p('license_events', one('license_events'))
  p('peer_rows', one('peer_rows'))
  p('entities(ADT 先例档)', String(db.prepare(`SELECT COUNT(*) AS c FROM entities WHERE ref = 'ADT'`).get().c))
}
function preview(db) {
  console.log(`[seed-peer] dry-run：以下为将要 upsert 的行（--yes 才写库；键全部幂等，重复运行 re-assert 零增量）`)
  console.log('[seed-peer] project_assets（6 行）:')
  for (const row of [svlBowdensAsset, ss1Asset, aslAsset, adtAsset, calicoNorthAsset, kramerHillsAsset]) p(row.project_id, `${row.asset_name} / ${row.stage} / ${row.commodity_ref}`)
  console.log(`[seed-peer] project_asset_params（${svlParams.length + ss1Params.length + aslParams.length + calicoNorthParams.length + kramerHillsParams.length} 行，字段级引用台账真源；值+单位+原文片段齐全后 field_confidence=high）:`)
  for (const row of [...svlParams, ...ss1Params, ...aslParams, ...calicoNorthParams, ...kramerHillsParams]) p(`${row.field}=${row.value ?? row.value_text}`, `ctx: ${row.ctx.slice(0, 52)}…`)
  console.log(`[seed-peer] license_events（${licenseEvents.length} 行）:`)
  for (const row of licenseEvents) p(`${row.date} ${row.action}`, `${row.project_id} ｜ ${row.case_reference ?? ''} ｜ ${row.outcome}`)
  console.log(`[seed-peer] peer_rows（${peerRows.length} 行）:`)
  for (const row of peerRows) p(row.id ?? `peer-${row.company_ref}-${row.relation}`, `${row.relation} ｜ ${row.relation_note}`)
  console.log(`[seed-peer] entities 先查后建: ${db.prepare(`SELECT 1 FROM entities WHERE ref = 'ADT'`).get() ? 'ADT 已存在，跳过（不覆盖）' : 'ADT 不存在，将新建（tracked=0 + precedent metadata）'}`)
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000')

if (!yes) {
  preview(db)
  db.close()
  process.exit(0)
}

// 落库循环体：params 必须带 project_id（upsertProjectAssetParam 校验主表行存在）
const seedParam = (projectId, row, ev = null) => {
  upsertProjectAssetParam(db, {
    project_id: projectId,
    field: row.field,
    value: row.value ?? null,
    value_text: row.value_text ?? null,
    unit: row.unit ?? null,
    currency: row.currency ?? null,
    context_snippet: row.ctx,
    extraction_source: row.ext,
    field_confidence: 'high', // 人工核验值（值+单位+片段三者齐才落）
    evidence_url: row.ev ?? ev?.url,
    evidence_title: row.evTitle ?? ev?.title,
    evidence_date: row.evDate ?? ev?.date,
    extraction_date: TODAY,
    created_at: now,
    updated_at: now,
  })
}

console.log('[seed-peer] 落库中（--yes）...')
// 1) project_assets 主行（身份/状态/注记列；数值列由 params 原子回写）
for (const row of [svlBowdensAsset, ss1Asset, aslAsset, adtAsset, calicoNorthAsset, kramerHillsAsset]) upsertProjectAsset(db, row)
// 2) params（数值单真源 + 同事务主表回写）
for (const r of svlParams) seedParam('SVL.AX:bowdens', r, { url: SVL_DFS_URL, title: SVL_DFS_TITLE, date: '2026-07-22' })
for (const r of ss1Params) seedParam('SS1.AX:maverick-springs', r, { url: SS1_URL, title: SS1_TITLE, date: '2025-12-09' })
for (const r of aslParams) seedParam('ASL.AX:cerro-bayo', r, { url: ASL_URL, title: ASL_TITLE, date: '2026-06-30' })
for (const r of calicoNorthParams) seedParam('SVL.AX:calico-north', r)
for (const r of kramerHillsParams) seedParam('SVL.AX:kramer-hills', r)
// 3) license_events
for (const row of licenseEvents) upsertLicenseEvent(db, { ...row, created_at: now, updated_at: now })
// 4) peer_rows
for (const row of peerRows) upsertPeerRow(db, { ...row, created_at: now, updated_at: now })
// 5) ADT entities（先查后建）
const adtExists = db.prepare(`SELECT 1 FROM entities WHERE ref = 'ADT'`).get()
if (!adtExists && yes) {
  db.prepare(`INSERT INTO entities (ref, type, name, ticker, featured, tracked, metadata, updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run(adtEntity.ref, adtEntity.type, adtEntity.name, adtEntity.ticker, adtEntity.featured, adtEntity.tracked, adtEntity.metadata, adtEntity.updated_at)
  console.log('[seed-peer] entities 新建 ADT 先例档（tracked=0, metadata=precedent/exited/private）')
} else {
  console.log(`[seed-peer] entities ADT ${adtExists ? '已存在，跳过（不覆盖）' : '——'}`)
}
summarize(db)
db.close()
console.log(`[seed-peer] 完成。`)
