#!/usr/bin/env node
// 银样板供需行 + 外部引注种子。
//
// 落库：
//   supply_demand_facts 4 行（2025 industrial_demand / 2026 deficit / byproduct_share /
//     定性行 native_asset_scarcity）+ external_views 引注（机构 300 美元/30:1、
//     Warkworth(Bulga)、Rosia Montana——行业规律「败诉 NPV 损失 15-20%」无真实可核 URL，
//     按诚实优先不录）。
//
// 纪律：
//   - source_url 必须真实可打开（本机 curl HTTP 200 + 内容比对，见 VERIFIED_SOURCES）；
// 找不到真实 URL 的值不录（诚实优先于好看——既定 原则 3）
// 零付费源（World Silver Survey 公开 PDF/新闻稿；既定 硬规则：付费需另审批
//     脚本不采购任何源）；
//   - 多源冲突时 note 留痕（byproduct_share：报告引 74%（WSS 2026 口径）但无公开可核
//     URL，属实录 72%（2024，WSS 2025 PDF 可核））；
//   - 幂等：upsertSupplyDemandFact / upsertExternalView 全部 ON CONFLICT DO UPDATE；
//   - 零 npm 依赖；dry-run 默认（--yes 才写库）。
//
// 用法：
//   node scripts/backfill-supply-demand.mjs          # dry-run：预览行（不写库）
//   node scripts/backfill-supply-demand.mjs --yes    # 幂等落库
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { upsertSupplyDemandFact, upsertExternalView } from '../server/modules/process/project-db.mjs'
import { isExternalViewStance } from '../server/modules/process/project-meta.mjs'

const yes = process.argv.includes('--yes')
const now = new Date().toISOString()

// ── 人工核验过的来源（本机 curl HTTP 200 + 内容比对）──────────────
// Silver Institute（世界白银协会）官方新闻稿（GlobeNewswire 官方分发）
//   正文核验 "silver industrial demand declined by 3 percent to 657.4 Moz in 2025"、
//   "we expect the structural market deficit to widen to 46.3 Moz"。
//   ——用作 industrial_demand(2025) 与 deficit(2026) 的引用（WSS 2026 版公开摘要）
// WSS 2025 全量 PDF（官方域名，12.9MB，HTTP 200）：pdftotext 抽文核验
//   "the share of global silver output derived as a by-product reached a record 72% in
//    2024" / "This growing reliance on by-product output further weakens silver's
//    direct price influence on supply"。
//   ——用作 byproduct_share(72%, 2024) 与定性行 native_asset_scarcity 的引用
const WSS_2026_PR_URL = 'https://www.globenewswire.com/en/news-release/2026/04/15/3274456/0/en/Elevated-Lease-Rates-Regional-Liquidity-Tightness-and-Robust-Investor-Interest-Resulted-in-Record-Silver-Prices-in-2025.html'
const WSS_2026_PR_TITLE = 'Silver Institute: Elevated Lease Rates, Regional Liquidity Tightness, and Robust Investor Interest Resulted in Record Silver Prices in 2025（World Silver Survey 2026 官方新闻稿，2026-04-15）'
const WSS_2025_PDF_URL = 'https://silverinstitute.org/wp-content/uploads/2025/04/World_Silver_Survey-2025.pdf'
const WSS_2025_PDF_TITLE = 'World Silver Survey 2025（Silver Institute 官方免费 PDF，2025-04-14）'
// AuAg Funds《Silver And Silver Miners Outlook 2026》：正文核验 "This next major target
//    corresponds to a gold-to-silver ratio (GSR) of 30:1"（其前一语为银下一目标
//   USD 300/oz —— "USD 300 per troy ounce"）。
const AUAG_URL = 'https://www.auagfunds.com/research-centre/publications/silver-silver-miners-outlook-2026'
const AUAG_TITLE = 'AuAg Funds: Silver and Silver Miners Outlook 2026'
// Ecolex（UN 法律数据库）Bulga（Warkworth）判例页 200：[2013] NSWLEC 48
//   拒绝 Warkworth 扩建批准（2014 NSWCA 105 上诉维持）——矿业获批被法院推翻的 NSW 先例。
const WARKWORTH_URL = 'https://www.ecolex.org/details/court-decision/bulga-milbrodale-progress-association-inc-v-minister-for-planning-and-infrastructure-and-warkworth-mining-ltd-54c7a0fa-65c2-4bef-8416-5375d7332ec8/'
const WARKWORTH_TITLE = 'Ecolex: Bulga Milbrodale Progress Association Inc v Minister for Planning and Warkworth Mining Ltd [2013] NSWLEC 48'
// AP News（ICSID 裁决转载）200：罗马尼亚胜讼，Gabriel Resources 索赔
//   ~$4.4B 全遭驳回并被令承担仲裁费——长期法律争议终结项目的先例。
const ROSIA_URL = 'https://apnews.com/article/romania-rosia-montana-gold-mine-4886f02098b57eb7a17bd532d916c3e7'
const ROSIA_TITLE = 'AP News: Romania wins legal battle against a Canadian miner over failed plans to open a gold mine（2024-03-08 ICSID 裁决）'

const SPOT_AG = 'SPOT-AG'

// ── supply_demand_facts（年度低频档规范化）───────────────────────────
const sdfRows = [
  {
    commodity_ref: SPOT_AG,
    metric: 'industrial_demand',
    year: 2025,
    value: 657.4,
    unit: 'Moz',
    note: 'WSS 2026：2025 工业需求 -3% 至 657.4 Moz（光伏 TOPCon 与电动车驱动后的新高回落；2026E 预测继续 -3% 至 639.6 Moz）',
    source_url: WSS_2026_PR_URL,
    source_title: WSS_2026_PR_TITLE,
    as_of: '2026-04-15',
  },
  {
    commodity_ref: SPOT_AG,
    metric: 'deficit',
    year: 2026,
    value: 46.3,
    unit: 'Moz',
    note: 'WSS 2026：2026 连续第六年结构性短缺，缺口预测扩大至 46.3 Moz（2025 缺口 40.3 Moz，第五年；累计短缺 762.1 Moz，市场进入「库存减少时代」）',
    source_url: WSS_2026_PR_URL,
    source_title: WSS_2026_PR_TITLE,
    as_of: '2026-04-15',
  },
  {
    commodity_ref: SPOT_AG,
    metric: 'byproduct_share',
    year: 2024,
    value: 72,
    unit: '%',
    note: '副产品银占全球矿产银产量 72%（2024，WSS 2025 创纪录口径）。注意：报告引用 74%（2025 口径，WSS 2026 正文）——WSS 2026 官方新闻稿未披露该数、66 年版 PDF 无公开可核 URL，按诚实优先未录 74%，此处以可核的 72%（2024）落行，多源冲突留痕',
    source_url: WSS_2025_PDF_URL,
    source_title: WSS_2025_PDF_TITLE,
    as_of: '2025-04-14',
  },
  {
    commodity_ref: SPOT_AG,
    metric: 'native_asset_scarcity',
    year: null,
    value: null,
    unit: null,
    is_qualitative: 1,
    note: '原生银矿稀缺（定性）：原生矿银产量十年持续下滑，矿产银对副产品依赖创新高（2024 年 72%）——"This growing reliance on by-product output further weakens silver’s direct price influence on supply, as mining economics are increasingly driven by gold, copper, and lead/zinc markets"',
    source_url: WSS_2025_PDF_URL,
    source_title: WSS_2025_PDF_TITLE,
    as_of: '2025-04-14',
  },
]

// ── external_views（外部引注与站内判断分道；硬规则：机构价/类比只进此表）──
const evRows = [
  {
    category: 'institutional_price_target',
    quote: '"This next major target corresponds to a gold-to-silver ratio (GSR) of 30:1"——AuAg Funds 2026 Outlook：银下一大目标位 USD 300/troy oz，对应金银比 30:1（其 2026 中期目标 USD 133，GSR 45:1）',
    source_url: AUAG_URL,
    source_title: AUAG_TITLE,
    as_of: '2026',
    stance: 'bullish',
    note: '机构设定价引注（报告口径 "30:1 / 300 美元"）。仅引注，非站内判断；不进 project_scenarios.price_value（ 硬规则）',
  },
  {
    category: 'analog_precedent',
    quote: 'Warkworth 煤矿扩建（NSW Part 3A）批准被 [2013] NSWLEC 48 否决（Bulga 社区上诉），[2014] NSWCA 105 上诉维持——矿业重大批准被法院推翻并延期的 NSW 先例（Bowdens SSD 同款风险口径）',
    source_url: WARKWORTH_URL,
    source_title: WARKWORTH_TITLE,
    as_of: '2013-04-15',
    stance: 'factual',
    note: '类比引注（报告 Warkworth/EDO NSW 口径），非站内判断',
  },
  {
    category: 'analog_precedent',
    quote: 'Rosia Montana：Gabriel Resources（加拿大）2015-2024 ICSID 仲裁索赔 ~$4.4B，2024-03-08 裁决全遭驳回并负担罗马尼亚费用——社区/监管挑战可永久终结整个项目的先例',
    source_url: ROSIA_URL,
    source_title: ROSIA_TITLE,
    as_of: '2024-03-08',
    stance: 'factual',
    note: '类比引注（报告 Rosia Montana 口径），非站内判断',
  },
  // 【未录】行业规律「法庭败诉单次延误→初级开发商 NPV 损失 15-20%」（industry_rule）：
  //   多轮检索未找到可打开的第二来源（仅报告自身陈述）——诚实优先，不录不编造。
]
for (const r of evRows) {
  if (!isExternalViewStance(r.stance)) throw new Error(`[supply-demand] 非法 stance: ${JSON.stringify(r.stance)}`)
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000')

const p = (label, v) => console.log(`  ${label.padEnd(30)} ${v}`)
if (!yes) {
  console.log(`[supply-demand] dry-run：以下为将要 upsert 的行（--yes 才写库；upsert 键幂等，重复运行零增量）`)
  console.log(`[supply-demand] supply_demand_facts（${sdfRows.length} 行）:`)
  for (const r of sdfRows) p(`${r.metric}${r.year ? ` ${r.year}` : ' 定性'}`, `${r.value ?? ''}${r.unit ?? ''} ｜ ${r.note.slice(0, 60)}…`)
  console.log(`[supply-demand] external_views（${evRows.length} 行）:`)
  for (const r of evRows) p(r.category, `${r.stance} ｜ ${r.quote.slice(0, 60)}…`)
  db.close()
  process.exit(0)
}

console.log('[supply-demand] 落库中（--yes）...')
for (const r of sdfRows) upsertSupplyDemandFact(db, { ...r, is_qualitative: r.is_qualitative ?? 0, created_at: now, updated_at: now })
for (const r of evRows) upsertExternalView(db, { ...r, created_at: now, updated_at: now })
const f = String(db.prepare(`SELECT COUNT(*) AS c FROM supply_demand_facts WHERE commodity_ref = ?`).get(SPOT_AG).c)
const v = String(db.prepare(`SELECT COUNT(*) AS c FROM external_views`).get().c)
console.log(`[supply-demand] 完成。SPOT-AG 事实行 ${f}；external_views 引注 ${v}`)
db.close()
