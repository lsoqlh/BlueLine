#!/usr/bin/env node
// 项目参数抽取。
//
// 候选：复用 announcement-statements.mjs 的 announcementCandidatesForTicker（站点内
//   公告轮转同源，零新检索面）；正文富化经 server/shared/pdf-parse.mjs extractPdfText（ASX
//   pdfUrl=cmfyapp 官方文件端点 / cninfo / HKEX PDF 直链；扫描件视觉 OCR 走 takeLlm）。
//   候选清单只做触发过滤（数量词+关键动词：DFS/储量更新/许可裁决/融资），不触发零成本
// 跳过。
//
// 联调状态（如实声明）
//   - toCandidates 的 pdfUrl 携带：已就绪（retrieval fetchAsxAnnouncements 已挂
//     pdfUrl=cmfyapp 官方文件端点，toCandidates 以 a.pdfUrl ?? a.url 取 URL）。
//   - enrichCandidateText：未导出（模块内部函数）——本脚本以等价逻辑自研富化
//     （extractPdfText + takeLlm 日帽，共享既有 fetch/LLM 台账）。
//   - 结构性缺口：announcementCandidatesForTicker 经 toCandidates 的 ANN_TITLE_RE 过滤
//     只收「资本运作/业绩维度」标题（回购/增持/业绩公告…）——参数密度文档（DFS/
//     储量更新/许可裁决类公告标题如 "Bowdens DFS Confirms Robust Economics…"）
//     被该过滤器结构性排除（实测 SVL 近期 5 条公告返回 0 候选）。本脚本增补
//     rawCandidatesForTicker：同一批 retrieval 导出源直取（零新检索面），不做
//     ANN_TITLE_RE 过滤，由本脚本的触发过滤器（数量词+参数关键词）承接。
//   - ASX PDF 正文级路径当前被上游卡住：cmfyapp 与 markitdigital 的 file 端点对
// 近期 documentKey 均返回 404（实测）→ 富化将降级为标题级
//     SVL DFS 官网自托管 PDF（silvermines.com.au）200 可达但不在 pdf-parse.mjs
// host 白名单（server 边界，本脚本不改）——DFS 值以 script 1 人工种子闭环
// （source='manual'，规范 既定降级路径）。
//
// LLM schema 抽取 → project_asset_params（字段级引用台账）+ license_events 变体。
// 规则：LLM 不产 URL——evidence_url 只取候选既有 URL（无 URL 不落库，既定）。
//
// 置信三态闸：值+单位+原文片段三者齐 → field_confidence 用 LLM 判定
//   （high/medium；缺片段或单位歧义 → 'low' 落库并在值侧标注「低置信」）；片段缺失且
//   来源不可核 → 不落库。
//
// 幂等：UNIQUE(project_id, field, evidence_url, extraction_date) 经 upsertProjectAssetParam
//   （同日同文档重跑 DO UPDATE 覆盖；隔日重抽=版本留档）。
// 预算：LIMITS.paramExtract.dailyLlmCap（默认 10
//   **未改动**）是**跨进程日账本层面的帽**——判据真源 = metering.paramExtractStatus()
//   （callsToday / dailyLlmCap，与 /api/health 的 paramExtract 段同函数同字段），
//   参数 + license 变体合计计入同一池，**手动 --yes 与 --cron 同域共帽**。
//   覆写口径：
//     - 手动 `--yes`：启动时前置复核一次（不过即报错退出，exit 3；零 LLM 零写库、不联网），
//       循环内每次 LLM 调用前再复核一次（账本满即停）；
//     - `--cron` 自动轮转：每次 LLM 调用前受 autoBudgetGate 门控（自动任务日预算）
//       + 同一账本复核；
//     - `--yes` 与 `--cron` **都不再**用「本轮局部计数」当判据——旧实现每票重置局部池帽，
//       多票单次调用可烧 N × cap（本次一并收口，见 paramExtractCapBlocked 注释）；
//     - 手动任务**仍不受 autoBudgetGate（自动任务日预算）门控**——该纪律不变（CLAUDE.md
//       「手动任务恒不受日预算门控」）；本次只把手动路径接上跨进程日账本这一条闸。
//   maxDocsPerTicker 默认 8；LLM 用量经 onUsage → metering recordLLMUsage（并入既有日计数/
//   花费台账，/api/health 可观察）。
//
// 用法：
//   node scripts/extract-project-params.mjs                       # dry-run：候选清单+触发判定（零 LLM 零写）
// node scripts/extract-project-params.mjs --tickers=SVL.AX --yes # 抽取并落库（试跑用）
//   node scripts/extract-project-params.mjs --tickers=SVL.AX --window-days=120 --yes
//   node scripts/extract-project-params.mjs --cron --tickers=A,B  # 自动轮转（pipeline.mjs 低峰批每日调用）：
//       --cron 与 --yes 同为 抽取+落库，门控差异见上「预算」段（手动 = 前置复核 + 循环内账本复核；
//       自动 = 额外叠 autoBudgetGate 日预算门控）。
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { LIMITS } from '../server/shared/limits.mjs'
import { llmJSON } from '../server/shared/llm.mjs'
import { extractPdfText } from '../server/shared/pdf-parse.mjs'
import { autoBudgetGate, recordLLMUsage, bumpParamExtractCalls, paramExtractStatus } from '../server/shared/metering.mjs'
import {
  announcementCandidatesForTicker, takeLlm,
} from '../server/modules/predict/announcement-statements.mjs'
import {
  fetchAsxAnnouncements, fetchEastmoneyAnnouncements, fetchHkexAnnouncements,
  fetchCninfoAnnouncements, fetchCninfoOrgId, fetchEastmoneyAnnouncementContent,
  annualReportTitleScore,
} from '../server/modules/collect/retrieval.mjs'
import {
  upsertProjectAssetParam, upsertLicenseEvent, applyParamVersionAuthority,
} from '../server/modules/process/project-db.mjs'
import { PROJECT_PARAM_COMMODITY_FIELDS, projectParamHintFor } from '../server/modules/process/industry-templates.mjs'

const yes = process.argv.includes('--yes')
const cron = process.argv.includes('--cron') // 自动轮转模式（尾项，接线）：同 --yes 提取能力 + 预算/跨日帽门控
const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const TICKERS = (tickersArg ? tickersArg.split('=')[1] : 'SVL.AX').split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)
const windowDays = Number((process.argv.find((a) => a.startsWith('--window-days=')) ?? '--window-days=365').split('=')[1])
const now = new Date().toISOString()
// 北京日界（+8 偏移，修复）：extraction_date 是「当日/当时」语义——UTC 日界
// 在 08:00 之前落前一日（北京 09-05 00:00-07:59 时 UTC 仍在 09-04），旧 `toISOString().slice(0,10)`
// 会让北京日间抽取的 extraction_date 落后一天，且与 evidence_date（源站本地日）日界错位。
// 同一偏移同时作用于检索窗口的 start/end（runTicker 内复用本函数）。
const bjDateStr = (ms = Date.now()) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
const TODAY = bjDateStr()

// ── 触发过滤（既定 + 关键动词；不触发零成本跳过）──────────────
// TRIGGER_HEAD_CHARS：扫正文头段落字符窗。历史沿革：3000 → 30000（ARU 年报 782K
// 字符、参数密度区在 20K 之后，3000 尾窗是首跑 0 触发唯一阻断因）。再看
// 提额：BHP 20-F（1028 页，pdf-parse 已分段提取全文）的参数表（储量/成本）在
// 650K+ 字符处，30K 窗仍结构性漏检——触发判定只是零成本筛选（命中后 LLM 抽取才烧
// 配额），正则扫全文档代价毫秒级，误阳性成本 = 1 次 LLM 判定（LLM 判无参数 → 空输出，
// 诚实空态）。0 = 全文档扫描。
const TRIGGER_HEAD_CHARS = 0
// 中文正文触发修正：原 \b(...) 整体包裹把 CJK 备选（矿/储量/资源量…）
// 一并套进 ASCII 词边界——中文句内无 \b（CJK 非 \w），「矿产资源量」这类词永远不命中，
// 紫金半年报/年报摘要正文（已可富化）仍 0 触发。现按语言拆分：拉丁备选保留 \b，CJK 裸词。
const TRIGGER_NUM = /(\d[\d,\.]*\s*(Mt|Moz|koz|g\/t|%|A\$m|A\$|US\$|USD\/oz|oz|Mw|kV)|阶段|提高|增长|\b(million|bn)\b|(US\$|A\$|USD)\s*\d)/i
const TRIGGER_KEYWORDS = /(\b(dfs|feasibility|scoping|resource|reserve|approval|consent|court|judgment|judgement|nswca|permitting|permit|licen[cs]e|redetermination|funding|raise|placement|capex|npv|irr|aisc|lom|annual report|investor briefing|investor presentation|technical report|mineral resource|mineral reserve)\b|矿|储量|资源量|许可|判决|审批|融资)/i
// 触发 = 数量词命中（数字+矿业单位或量词）且 矿业参数/法律关键词命中
const isTriggered = (title, text) => {
  const head = TRIGGER_HEAD_CHARS > 0 ? (text ?? '').slice(0, TRIGGER_HEAD_CHARS) : String(text ?? '')
  const blob = `${title ?? ''} ${head}`
  return TRIGGER_NUM.test(blob) && TRIGGER_KEYWORDS.test(blob)
}

// ── license 变体门（深研收窄 + CJK \b 修复）─────────────────────
// 上文的 TRIGGER_KEYWORDS 已按「拉丁组保留 \b、CJK 组裸词」拆分（87-89 注释）
// 但 license 变体门（下方 runTicker 内的原单条正则）仍把 CJK 词（驳回|判决|许可|
// 批准）套在 \b(...)\b 内——JS \b 只在 ASCII \w 与非词字符之间成立，纯 CJK 文本无
// 任何边界位置，「法院判决书」类中文通知/判决文书对该正则**永不命中**（现状 = 功能
// 缺失，非误报）。
// 修复（同顶层做法）：拉丁组保留 \b（court/judgment/… + 案号形态 case No.|number|reference），
// CJK 组拆出按裸词匹配；**保守共现口径**：CJK 组词须与 license 语境词（案号/证书/法院/
// 机构/决定书其一）同文共现——防「许可」（普通经营文/生产许可）在无司法/许可文书语境时
// 误触发白耗 LLM 调用（== 收窄白耗的同一类问题）。已知代价：纯中文「取得采矿
// 许可证」类无案号/法院上下文的 docs 不触发（宁漏不误；ASX/英文 docs 走拉丁组不受影响）。
const LICENSE_LATIN_RE = /\b(court|judgment|judgement|consent|approval|redetermination)\b|case\s+(number|no\.?|reference)\b/i
const LICENSE_CJK_WORD_RE = /(判决|驳回|许可|批准)/
const LICENSE_CJK_CONTEXT_RE = /(案号|证书|法院|机构|决定书)/
const isLicenseTrigger = (blob) =>
  LICENSE_LATIN_RE.test(blob) || (LICENSE_CJK_WORD_RE.test(blob) && LICENSE_CJK_CONTEXT_RE.test(blob))

// ── LLM prompts（schema 抽取；LLM 不产 URL——evidence_url 由脚本回填候选 URL）──
// ④：参数字典 = 银链基字段 + industry-templates.mjs 的矿种字段族注册表
// （PROJECT_PARAM_COMMODITY_FIELDS——RE 品位/成本/产能 + 铜/铁/钾产量成本；零 schema 变更，
//   params 级落行）；提示词语义段自动拼接注册表 label，下一轮抽取即生效。
const BASE_PARAM_FIELD_KEYS = [
  'reserve_ore_mt', 'silver_grade_gpt', 'contained_silver_moz', 'resource_oz_aeq',
  'resource_grade_gpt', 'resource_confidence', 'resource_date', 'resource_note',
  'reserve_date', 'reserve_change', 'dfs_publish_date', 'dfs_capex_initial',
  'capex_currency', 'dfs_npv', 'dfs_npv_rate', 'dfs_npv_tax_note', 'dfs_irr',
  'dfs_lom_years', 'dfs_lom_phases', 'dfs_aisc', 'dfs_aisc_window',
  'dfs_payable_silver_moz', 'dfs_operating_profit', 'dfs_silver_price_assumption',
  'dfs_silver_price_unit', 'dfs_recovery_pct', 'metallurgy_note', 'assessment_unit',
  'ownership_pct', 'license_stage', 'deal_type', 'deal_note', 'financing_paths',
]
const COMMODITY_FIELD_HINTS = Object.values(PROJECT_PARAM_COMMODITY_FIELDS)
  .flat().map((f) => projectParamHintFor(f.field)).filter(Boolean)
  .reduce((m, f) => ((m[f.field] = `${f.label}（单位 ${f.unit ?? '-'}）`), m), {})
const PARAM_FIELD_KEYS = [...BASE_PARAM_FIELD_KEYS, ...Object.keys(COMMODITY_FIELD_HINTS)]
  .filter((f, i, a) => a.indexOf(f) === i)
const LICENSE_ACTIONS = ['approved', 'appeal_filed', 'judgment', 'redetermination_requested', 'rejection', 'other']

const PARAM_SYS = `你是矿业项目公告参数抽取器。给定一段（可能来自 PDF/HTML 文本化的）公司公告正文，
输出 JSON 数组，每个元素：{"field":"<下面列出的字段名之一，必须精确匹配，不得自造字段名>",
"value":<数值或 null>,"value_text":<非数值原文或 null>,
"unit":"<单位如 Mt/g/t/Moz/%/A\$m/USD/oz>或 null","currency":"<AUD|USD 或 null>",
"context_snippet":"<含该值的原文片段，必须逐字摘录，缺失填 null>","field_confidence":"high|medium|low",
"reason":"<一句话依据>"}。
合法字段名（只许取下列之一）：
${PARAM_FIELD_KEYS.join('、')}
字段语义说明：reserve_ore_mt 为矿石储量吨位（Mt，任何矿种通用，稀土/锂项目取矿石储量）;
resource_oz_aeq 仅当存在可换算的当量金属盎司时填，否则该条不输出（value/value_text 均 null 不输出）;
dfs_* 为项目经济性参数：dfs_capex_initial=资本开支（US$m）、dfs_npv=净现值（US$m）、dfs_irr=内部收益率（%）、
dfs_lom_years=矿山寿命（年）、dfs_recovery_pct=回收率（%）、dfs_operating_profit=年利润（US$m）;
financing_paths 为融资路径描述（如 "A\$475m placement + A\$50m SPP"，value_text 填原文）;
license_stage 为许可阶段现状; 单位优先用原文单位（US$m / A$m / Mt / % 等），数字保留原文精度（47.9 / 18.1 / 1191）。
矿种字段族（稀土/铜/铁/钾等，值只取正文明确出现的披露数；单位按原文，不得换算）：
${Object.entries(COMMODITY_FIELD_HINTS).map(([f, hint]) => `${f}=${hint}`).join('；')}
规则：
1. 只抽取正文明确出现的参数；没有宁可不抽（空数组合法）。
2. 绝不编造 URL——你不需要也禁止输出 URL 字段；来源 URL 由调用方回填。
3. context_snippet 必须逐字摘录原文片段；缺失时 field_confidence 强制 "low"。
4. 数字保留原文精度（47.9 / 31.5 / 1470 等），不要四舍五入或换算单位。
只输出 JSON 数组，不要解释。`

const LICENSE_SYS = `你是矿业项目许可证/法律事件抽取器。给定公告正文，输出 JSON 数组，
每个元素：{"date":"YYYY-MM-DD","action":"approved|appeal_filed|judgment|redetermination_requested|rejection|other",
"authority":"<机关>","case_reference":"<案号或空>","outcome":"<短结语>","note":"<法律影响一句话>"}。
只抽与本项目许可/判例相关的事件（批准/上诉/判决/重审请求/驳回）；无关输出空数组。只输出 JSON 数组。`

// ── LLM 正文构建：大文档按参数表标记分段（截断放宽 12000 → 80000）────
// 背景：ARU 2026 年报（805K 字符文本化），项目经济性参数表（资本开支 1,191 / IRR 18.1 /
//   NPV8 1,859 / 回收率 46.4）在正文 ~85-96K、JORC 储量/品位表（29.5Mt / TREO 2.9% /
//   P2O5 11 / 26.4）在 ~96-120K——12000 头截断（及 60000 头截断）下对 LLM 完全不可见，
// 即「触发已放行但抽取拿不到参数」的直接原因（首跑 10 文档 0 行取证）。
// 方案：小文档（≤ LLM_BODY_MAX）全文可见，行为不变；大文档按 8K 块扫描，先按文档序全收
//   「含参数表标记词」的块（NPV/IRR/capex/recovery/TREO/JORC/…——参数表所在），
//   余量再按密度（重词×3 + 情境词×1）补高分块，最后按文档序拼接。
//   marker 驱动而非纯密度：风险/法律长段（ore/reserve/approval 泛词密集）会被密度误选
//   挤掉参数表（8K/16K 粒度、多种权重组合实测）；标记词直接定位参数表，布局无关。
// token 预算：80000 字符 ≈ 8-21k token（DeepSeek 英文数字表 ~10 字符/token、纯文本
//   3-4 字符/token；中文上界估算 ~50k），仍远低于单次输入上限（128K 级上下文）。
// 正则必须带 g：非全局 match 只返回第一个命中（评分塌成平局、选段退化为顺序头块——首跑 bug）。
// 分段份额修正（BHP 20-F 类大文档）：pass1 按文档序收所有含标记词的块
// 年度报告前部（摘要/前瞻/管理讨论页）普遍含 capex/reserve/grade 泛词，pass1 会在
// 前 80K 字符内填满预算，深层参数表（储量/成本表在 650K+ 字符处）被结构性挤出；
// pass1 封顶 70% 预算，余量留给 pass2 密度高分窗（参数表块多为裸数字+单位密集，密度
// 分高），保证大文档的深表可达。
const LLM_BODY_MAX = 80000
const PASS1_BUFFER_CAP = Math.floor(LLM_BODY_MAX * 0.7)
const DENSITY_BLOCK_CHARS = 8000
const DENSITY_MARKER_RE = /\b(NPV|IRR|AISC|LOM|recovery|capital cost|operating cost|cut-off|payable|Feasibility|Scoping|JORC|TREO|P2O5|capex|mining costs|processing costs|EBITDA|Ore Reserves|Mineral Resources|grade)\b/gi
const DENSITY_HEAVY_RE = /\b(US\$|A\$m|million|Moz|koz|Mt|g\/t|NPV|IRR|AISC|LOM|recovery|DFS|Feasibility|Scoping|payable|JORC|capital cost|operating cost|cut-off|convertible|facility|placement|financing|funding)\b/gi
const DENSITY_LIGHT_RE = /\b(ore|reserve|Resource|mineral|approval|granting|court|judgment|licen[cs]e|raise)\b/gi

function paramBlobFor(text) {
  const t = String(text ?? '')
  if (t.length <= LLM_BODY_MAX) return t
  const segs = []
  for (let i = 0; i < t.length; i += DENSITY_BLOCK_CHARS) {
    segs.push({ s: i, e: Math.min(t.length, i + DENSITY_BLOCK_CHARS) })
  }
  const hit = (re, seg) => (t.slice(seg.s, seg.e).match(re) ?? []).length
  const markOf = segs.map((seg) => hit(DENSITY_MARKER_RE, seg))
  const scoreOf = segs.map((seg) => 3 * hit(DENSITY_HEAVY_RE, seg) + hit(DENSITY_LIGHT_RE, seg))
  const picked = new Set([0]) // 头段锚定：公司/项目总览与日期上下文
  let used = segs[0].e - segs[0].s
  for (let i = 1; i < segs.length; i++) { // pass 1：标记块（参数表）按文档序全收（封顶 PASS1_BUFFER_CAP）
    if (markOf[i] < 1) continue
    if (used + (segs[i].e - segs[i].s) > PASS1_BUFFER_CAP) continue
    picked.add(i)
    used += segs[i].e - segs[i].s
  }
  const order = [...segs.keys()].filter((i) => !picked.has(i))
  order.sort((a, b) => scoreOf[b] - scoreOf[a] || a - b) // pass 2：余量按密度降序补（同分文档序）
  for (const i of order) {
    if (used + (segs[i].e - segs[i].s) > LLM_BODY_MAX) continue
    picked.add(i)
    used += segs[i].e - segs[i].s
  }
  return [...picked].sort((a, b) => segs[a].s - segs[b].s)
    .map((i) => t.slice(segs[i].s, segs[i].e)).join('\n')
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000')

// ── 多项目归属（兜底规则，我定，此处注明）──────────────────
// 一票多项目（LTR.AX: Centenario/Kathleen Valley；601899.SS: Akim/Julu）的触发文档
// 归属匹配序：
//   1) 单项目票 → 直接归属；
//   2) asset_name 子串命中（标题含项目名）；
//   3) 兜底：标题属「公司级报告/活动/演示」类（年度/半年度/季度报告、annual report、
//      quarterly activities、results、investor presentation、AGM 等——无资产名、
//      全公司口径的文档，参数通常含多项目全景）→ 按「日期窗单一归属」映射给主项目。
//      规则：阶段优先 production(3) > approval/dfs(2) > exploration(1)；同阶段按
//      project_id 字典序取最小（先建项目）。Liontown FY26 Annual Report → Kathleen
//      Valley（production）；紫金 年报 → 601899.SS:akim（同 production，akim < julu）。
//   4) 项目专项标题但未命中资产名 → 仍返回 null 跳过：宁缺毋滥，防业绩/储量参数
//      误归属到未提及项目、污染另一项目参数台账。
// 归属可回溯：evidence_url/evidence_title 全文照存原文；兜底归属日志标注
// （公司级→主项目兜底），任何一行可在台账中复核归属依据。
const PROJECT_STAGE_RANK = { production: 3, approval: 2, dfs: 2, exploration: 1 }
const COMPANY_LEVEL_RE = /\b(annual report|annual review|full[- ]year|half[- ]year|interim report|quarterly( activities)? report|activities report|operations report|results( announcement| briefing| presentation| overview)?|investor( briefing| presentation| day)?|presentation|briefing|general meeting|agm)\b|年报|年度报告|半年报|中期报告|季度报告|业绩公告|业绩|投资者|演示/i

function projectCandidatesFor(ticker) {
  const rows = db.prepare(`SELECT project_id, asset_name, stage FROM project_assets WHERE company_ref = ? ORDER BY project_id`).all(ticker)
  const mainProject = (arr) =>
    arr
      .map((r) => ({ r, rank: PROJECT_STAGE_RANK[String(r.stage ?? '').toLowerCase().trim()] ?? 0 }))
      .sort((a, b) => b.rank - a.rank || a.r.project_id.localeCompare(b.r.project_id))[0]?.r ?? null
  const matches = (title) => {
    if (rows.length === 1) return rows[0]
    const t = String(title ?? '')
    const hit = rows.find((r) => t.toLowerCase().includes(String(r.asset_name ?? '').toLowerCase()))
    if (hit) return hit
    if (COMPANY_LEVEL_RE.test(t)) {
      const main = mainProject(rows)
      return main ? { ...main, fallback: 'company-level' } : null
    }
    return null
  }
  return { rows, matches }
}

// 正文富化（dry-run 视觉禁用零 LLM；--yes 走 takeLlm 日帽）
async function enrich(cands, { vision = false, llmQuotaReset = () => false } = {}) {
  const cap = LIMITS.paramExtract
  // 东财 artCode 正文（增补）：A/H 股公告全文走既有
  // fetchEastmoneyAnnouncementContent 分页内容 API——入 emCache + 共用 EM_DAILY_CAP
  // 日软帽（零新配额面，announcement-statements.mjs 同款路由）。
  // 选篇序 = 参数密度优先级（annualReportTitleScore：年报摘要 6 > 年报 5 > 半年报 > 业绩 >
  // 季度/储量类）→ 同分按日期 desc；封顶 maxDocsPerTicker。此前 artCode 全标题级，
  // 紫金 601899.SS 年报/储量类公告（标题无数字）被触发过滤器结构性漏检（0 触发实测）。
  const withArt = cands
    .filter((c) => c.artCode)
    .sort((a, b) => {
      const sa = annualReportTitleScore(a.title)
      const sb = annualReportTitleScore(b.title)
      if (sb !== sa) return sb - sa
      return String(b.date ?? '').localeCompare(String(a.date ?? ''))
    })
    .slice(0, cap.maxDocsPerTicker)
  for (const c of withArt) {
    try {
      const r = await fetchEastmoneyAnnouncementContent(c.artCode, {
        maxPages: 12, maxChars: 60000, pauseMs: 250,
      })
      c.textParse = { status: r?.ok ? 'content' : String(r?.error ?? 'failed'), source: 'eastmoney', chars: r?.text?.length ?? 0 }
      if (r?.ok && r.text) c.text = String(r.text)
    } catch (err) {
      c.textParse = { status: 'error', source: 'eastmoney', chars: 0 }
      console.log(`[param-extract] content ${c.sourceKey} failed (non-fatal): ${err.message}`)
    }
  }
  const withPdf = cands
    .filter((c) => !c.artCode && (/\.pdf(\?|$)/i.test(String(c.url ?? '')) || /asx\.api\.cmfyapp\.com/.test(String(c.url ?? ''))))
    .slice(0, cap.maxDocsPerTicker)
  for (const c of withPdf) {
    try {
      const r = await extractPdfText(c.url, { visionAllowed: vision ? () => takeLlm() : () => false })
      c.textParse = { status: r.status, source: r.source, cached: !!r.cached, chars: r.text?.length ?? 0 }
      if (r.ok && r.text) c.text = String(r.text) // 缓存放宽：全文保留（截断移到 paramBlobFor 按密度分段）
    } catch (err) {
      c.textParse = { status: 'error', source: 'fetch', chars: 0 }
      console.log(`[param-extract] pdf ${c.sourceKey} failed (non-fatal): ${err.message}`)
    }
  }
  return cands
}

function paramRowsFromLlm(out, candidate) {
  const rows = []
  for (const it of Array.isArray(out) ? out : []) {
    const field = it?.field
    if (!PARAM_FIELD_KEYS.includes(field)) continue // 字段白名单：不在字典的丢弃
    if (it.value == null && (it.value_text == null || it.value_text === '')) continue // 无值不落
    if (!candidate.url) continue // 无 URL 不落库（来源不可核——纪律）
    const hasSnippet = typeof it.context_snippet === 'string' && it.context_snippet.length > 0
    const conf = hasSnippet && it.field_confidence === 'high' ? 'high' : (hasSnippet && it.field_confidence === 'medium' ? 'medium' : 'low')
    rows.push({
      project_id: candidate.projectId,
      field,
      value: typeof it.value === 'number' ? it.value : null,
      value_text: it.value_text != null ? String(it.value_text) : null,
      unit: it.unit ?? null,
      currency: it.currency ?? null,
      context_snippet: hasSnippet ? it.context_snippet : null,
      extraction_source: candidate.url.match(/\.pdf(\?|$)/i) ? 'dfs_document' : 'announcement',
      field_confidence: conf,
      evidence_url: candidate.url,
      evidence_title: candidate.title ?? null,
      evidence_date: candidate.date ?? null,
      extraction_date: TODAY,
      created_at: now,
      updated_at: now,
    })
  }
  return rows
}

function licenseRowsFromLlm(out, candidate) {
  const rows = []
  for (const it of Array.isArray(out) ? out : []) {
    if (!it?.date || !LICENSE_ACTIONS.includes(it.action)) continue
    if (!candidate.url) continue
    rows.push({
      project_id: candidate.projectId,
      date: String(it.date).slice(0, 10),
      action: it.action,
      authority: it.authority ?? null,
      case_reference: it.case_reference ?? null,
      outcome: it.outcome ?? null,
      note: it.note ?? null,
      evidence_url: candidate.url,
      evidence_title: candidate.title ?? null,
      evidence_date: String(it.date).slice(0, 10),
      extraction_source: 'announcement',
      field_confidence: 'high',
      created_at: now,
      updated_at: now,
    })
  }
  return rows
}

// 增补直取路径（与 announcementCandidatesForTicker 同一批 retrieval 导出源；不做
// ANN_TITLE_RE 资本运作维度过滤——参数密度文档命中由本脚本触发过滤器承接）。
async function rawCandidatesForTicker(ticker, { startDate, endDate }) {
  const upper = String(ticker ?? '').toUpperCase()
  const clip = (v) => String(v ?? '').slice(0, 10)
  const out = []
  try {
    if (upper.endsWith('.SS') || upper.endsWith('.SZ')) {
      const secCode = upper.slice(0, -3)
      let em = []
      try { em = await fetchEastmoneyAnnouncements(upper, { from: startDate, to: endDate }) } catch { em = [] }
      for (const a of em ?? []) {
        if (!a?.artCode) continue
        out.push({ sourceKey: `em-${a.artCode}`, date: clip(a.seendate), title: String(a.title ?? ''), url: a.url ?? null, text: null, artCode: a.artCode })
      }
      if (!out.length) {
        const orgId = upper.endsWith('.SS') ? await fetchCninfoOrgId(secCode) : null
        const cn = await fetchCninfoAnnouncements(secCode, upper.endsWith('.SS') ? 'sse' : 'szse', { startDate, endDate, orgId })
        for (const a of cn ?? []) {
          if (!a?.announcementId) continue
          out.push({ sourceKey: `cninfo-${a.announcementId}`, date: clip(a.seendate), title: String(a.title ?? ''), url: a.url ?? null, text: null, artCode: null })
        }
      }
    } else if (upper.endsWith('.HK')) {
      let em = []
      try { em = await fetchEastmoneyAnnouncements(upper, { from: startDate, to: endDate }) } catch { em = [] }
      for (const a of em ?? []) {
        if (!a?.artCode) continue
        out.push({ sourceKey: `em-${a.artCode}`, date: clip(a.seendate), title: String(a.title ?? ''), url: a.url ?? null, text: null, artCode: a.artCode })
      }
      if (!out.length) {
        const hk = await fetchHkexAnnouncements(upper.slice(0, -3), { startDate, endDate, max: 30 })
        for (const a of hk ?? []) {
          const key = String(a?.url ?? '').split('/').pop() || null
          if (!key) continue
          out.push({ sourceKey: `hkex-${key}`, date: clip(a.seendate), title: String(a.title ?? ''), url: a.url ?? null, text: null, artCode: null })
        }
      }
    } else if (upper.endsWith('.AX')) {
      const ax = await fetchAsxAnnouncements(upper.slice(0, -3), { startDate, endDate, count: 20 })
      for (const a of ax ?? []) {
        if (!a?.documentKey) continue
        out.push({ sourceKey: `asx-${a.documentKey}`, date: clip(a.seendate), title: String(a.title ?? '').replace(/^\[ASX公告\]\s*/, ''), url: a.pdfUrl ?? a.url ?? null, text: null, artCode: null })
      }
    }
  } catch (err) {
    console.log(`[param-extract] raw candidates ${upper} failed (non-fatal): ${err.message}`)
  }
  return out.filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.date) && c.title)
}

// ── 日帽判据（单一真源，收口）──────────────────────────────────
// 判据 = metering.paramExtractStatus() 的 callsToday / dailyLlmCap（跨进程日账本 + 帽值，
// 与 /api/health 的 paramExtract 段同函数，**不在本脚本另写阈值/另读 LIMITS**——
// 本项目反复出「同一事实两处判」的账，故此处是全脚本唯一的日帽判据处，三个调用点共用：
//   ① 手动 `--yes` 启动前置复核（不过即报错 exit 3）
//   ② 循环内每次 LLM 调用前复核（手动与自动共用）
//   ③ autoGateFor()（--cron：autoBudgetGate + 本判据）
// 历史缺口
//   - 缺口①：手动 --yes 分支**完全不复核**跨进程日账本（旧注释「手动 --yes 恒不受门控」）；
//   - 缺口②：循环内的旧判据是 runTicker 局部计数 usedCap() = nParamCalls + nLicenseCalls，
//     每票各有一份（文件末尾 TICKERS 循环逐票调用 runTicker）⇒ 单次调用可烧 N × cap。
// 返回 null = 放行；字符串 = 阻断原因。
function paramExtractCapBlocked() {
  const st = paramExtractStatus()
  return st.callsToday >= st.dailyLlmCap
    ? `paramExtract 当日日帽已满：callsToday ${st.callsToday}/${st.dailyLlmCap}（跨进程日账本，手动/自动同域共帽）`
    : null
}

// ── 自动轮转门控（--cron 专用）────────────────────────────────────────────
// 职责：自动任务受日预算门控（autoBudgetGate：全局 LLM 调用数 / 变量成本 / 余额跑道）
// + paramExtract 跨进程日账本复核（paramExtractCapBlocked；手动/自动同域共帽）。
// 手动 --yes 不走本函数（不叠 autoBudgetGate 自动日预算门控，保持手动任务既有纪律），
// 但复核**同一条**账本判据（paramExtractCapBlocked）。
// 返回 null = 放行；字符串 = 跳过原因。
async function autoGateFor(ticker) {
  const g = await autoBudgetGate(`paramExtract 自动轮转 ${ticker}`)
  if (!g.ok) return `${g.reason}（零 LLM 零写库）`
  const blocked = paramExtractCapBlocked()
  if (blocked) return `${blocked}（零 LLM 零写库）`
  return null
}

async function runTicker(ticker) {
  const { rows, matches } = projectCandidatesFor(ticker)
  if (!rows.length) {
    console.log(`[param-extract] ${ticker}: project_assets 无项目行（先跑 seed-peer-comparables），跳过`)
    return { candidates: 0, llmCalls: 0, params: 0, licenses: 0 }
  }
  const start = bjDateStr(Date.now() - windowDays * 86400_000)
  const end = bjDateStr()
  // 主路径（复用 announcementCandidatesForTicker）+ 增补路径（同源直取，补参数密度文档）
  const generic = await announcementCandidatesForTicker(ticker, { startDate: start, endDate: end })
  const raw = await rawCandidatesForTicker(ticker, { startDate: start, endDate: end })
  const byKey = new Map()
  for (const c of generic) if (!byKey.has(c.sourceKey)) byKey.set(c.sourceKey, c)
  for (const c of raw) if (!byKey.has(c.sourceKey)) byKey.set(c.sourceKey, c)
  const cands = [...byKey.values()]
  console.log(`[param-extract] ${ticker}: 通用路径 ${generic.length} 篇 + 增补直取 ${raw.length} 篇（去重后 ${cands.length}；窗口 ${start} ~ ${end}）`)
  if (!cands.length) {
    console.log(`[param-extract] ${ticker}: 无候选公告`)
    return { candidates: 0, llmCalls: 0, params: 0, licenses: 0 }
  }
  await enrich(cands, { vision: yes || cron })
  const triggered = cands.filter((c) => isTriggered(c.title, c.text))
  console.log(`[param-extract] ${ticker}: 候选 ${cands.length} 篇（触发判定 ${triggered.length} 篇）` +
    `——${cands.map((c) => `${c.date} ${c.textParse ? `<${c.textParse.status} ${c.textParse.chars}chars>` : '<标题级>'} ${String(c.title).slice(0, 52)}`).join(' | ')}`)
  if (!yes && !cron) {
    for (const c of triggered) {
      const proj = matches(c.title)
      console.log(`    [触发] ${c.date} ${c.title.slice(0, 60)} → ${proj ? `${proj.project_id}${proj.fallback ? '（公司级→主项目兜底）' : ''}` : '（无项目归属，跳过）'}`)
    }
    return { candidates: cands.length, llmCalls: 0, params: 0, licenses: 0 }
  }
  // --yes/--cron：LLM 抽取。日帽判据一律 paramExtractCapBlocked()（跨进程日账本层，
  // 参数 + license 同池）——**不再用局部 usedCap() 判**（缺口②：局部池帽每票重置，
  // 多票单次调用可烧 N × cap）。下列 nParamCalls/nLicenseCalls/callsThisRun 只作本轮
  // 报告计数（非判据），跨票合计以账本为准。
  let nParamCalls = 0
  let nLicenseCalls = 0
  let nParams = 0
  let nLicenses = 0
  const projectsTouched = new Set() // ①：本轮抽取过的项目（供版本权威后处理标记）
  const cap = LIMITS.paramExtract.dailyLlmCap // 仅用于日志展示；判据在 paramExtractCapBlocked()
  const callsThisRun = () => nParamCalls + nLicenseCalls // 本轮计数（报告用，非判据）
  for (const c of triggered) {
    const capBlocked = paramExtractCapBlocked()
    if (capBlocked) { console.log(`[param-extract] ${ticker}: ${capBlocked}，停止（本轮已跑 ${callsThisRun()}）`); break }
    const proj = matches(c.title)
    if (!proj) continue
    projectsTouched.add(proj.project_id)
    const blob = (c.text ?? '').length >= 500 ? c.text : `（公告标题级，无正文文本化）${c.title}`
    if (cron) {
      const blocked = await autoGateFor(ticker)
      if (blocked) { console.log(`[param-extract] ${ticker} ${c.date} ${c.title.slice(0, 40)}…：${blocked}`); break }
    }
    nParamCalls++
    bumpParamExtractCalls() // 独立日账本（api/health paramExtract 段；LLM 成本仍走 recordLLMUsage）
    try {
      const out = await llmJSON(PARAM_SYS, `公告标题：${c.title}\n公告日期：${c.date}\n正文：\n${paramBlobFor(blob)}`, null, {
        onUsage: (provider, usage) => recordLLMUsage(provider, usage),
      })
      const prows = paramRowsFromLlm(out, { ...c, projectId: proj.project_id })
      for (const r of prows) upsertProjectAssetParam(db, r)
      nParams += prows.length
      console.log(`[param-extract] ${ticker} ${c.date} ${c.title.slice(0, 40)}… → params ${prows.length} 行`)
      // license 变体（同一 doc，仅当含法律关键词）——计入同一日帽池
      // 深研收窄：裸 `\bcase\b` 命中常词（分红/股息文档 "in any case"/"as is the
      // case" 白耗 3 次 LLM 调用 ≈¥0.03）——改只认案号形态 `case\s+(number|no\.?|reference)`
      //（"Case No. [2024] NSWCA 205"/"case number SSD-5765" 类真命中不丢）；其余法律词
      //（court/judgment/consent/approval/redetermination/…）保持原样——真实判例/许可文档
      // 不依赖裸 case 也能命中。
      // CJK \b 修复（见上 LICENSE_* 三正则注释）：CJK 组拆出裸词 + 保守语境共现。
      if (isLicenseTrigger(blob)) {
        const licCapBlocked = paramExtractCapBlocked()
        if (licCapBlocked) {
          console.log(`[param-extract] ${ticker} ${c.date} 命中法律关键词但日帽已满（${licCapBlocked}），跳过 license 变体`)
        } else {
          if (cron) {
            const blocked = await autoGateFor(ticker)
            if (blocked) { console.log(`[param-extract] ${ticker} ${c.date} license 变体：${blocked}`); break }
          }
          nLicenseCalls++
          bumpParamExtractCalls() // 独立日账本（license 变体同记，与日帽判据同池）
          const lout = await llmJSON(LICENSE_SYS, `公告标题：${c.title}\n公告日期：${c.date}\n正文：\n${paramBlobFor(blob)}`, null, {
            onUsage: (provider, usage) => recordLLMUsage(provider, usage),
          })
          const lrows = licenseRowsFromLlm(lout, { ...c, projectId: proj.project_id })
          for (const r of lrows) upsertLicenseEvent(db, r)
          nLicenses += lrows.length
          console.log(`[param-extract] ${ticker} ${c.date} → license_events ${lrows.length} 行`)
        }
      }
    } catch (err) {
      console.log(`[param-extract] ${ticker} ${c.date} LLM 抽取失败（上抛非致命）: ${err.message}`)
    }
  }
  // ①：版本权威后处理。本轮触达的项目统一跑 applyParamVersionAuthority
  // （幂等：同 (project,field) 多值 → 来源类型优先+最新证据日 → 标记权威行 params_version=
  // 'latest-v1' / 历史行 superseded=1；不删除留档）。
  let nVersioned = 0
  for (const pid of projectsTouched) {
    try { nVersioned += applyParamVersionAuthority(db, pid) } catch (err) { console.log(`[param-extract] ${pid} 权威标记失败（非致命）: ${err.message}`) }
  }
  // 汇总口径：合计 = 跨进程日账本当日用量（paramExtractStatus().callsToday，与判据同源；
  // 多票调用下每票各自读账本，累计值随 bump 递增）；本轮计数另列（仅报告）。
  const ledgerToday = paramExtractStatus().callsToday
  console.log(`[param-extract] ${ticker}: 参数 ${nParamCalls} / license ${nLicenseCalls} / 本轮合计 ${callsThisRun()} / 帽 ${cap}（跨进程账本当日 ${ledgerToday}） → params ${nParams} 行 / licenses ${nLicenses} 行 / 权威标记 ${nVersioned} 字段`)
  return { candidates: cands.length, llmCalls: callsThisRun(), params: nParams, licenses: nLicenses, versioned: nVersioned }
}

// ── 执行 ──────────────────────────────────────────────────────────────────
;(async () => {
  // 手动 --yes 前置复核：判据与 --cron 同源
  // （paramExtractCapBlocked → metering.paramExtractStatus），不另写阈值。
  // 行为边界（本次选定，理由见 changelog）：**明确报错退出（exit 3）**，不降级静默跳过——
  // 静默跳过会让调用方以为「今日已跑完」，而参数台账缺行是不可见的（下一个观察者
  // 只能从 project_asset_params 的行数差异倒推）。报错信息带当日已用量（callsToday/cap），
  // 且在任何联网/LLM/写库之前判——零 LLM 零写库零上游请求。
  // 不进 --cron 路径：cron 由 pipeline.mjs 另做前置判 + autoGateFor 逐次判，退出码语义
  // 被父进程用于「标记进度/重试」，本次不改（cron 路径行为不变）。
  if (yes && !cron) {
    const blocked = paramExtractCapBlocked()
    if (blocked) {
      console.error(`[param-extract] 拒绝执行：${blocked}`)
      console.error('[param-extract] 手动 --yes 与 --cron 同域共帽（跨进程日账本，按 metering 时区翻日）；本次零 LLM 零写库、未联网。')
      console.error('[param-extract] 处置：等跨日自动翻新；或显式上调 PARAM_EXTRACT_DAILY_CAP（旋钮，非本脚本默认值）；dry-run（不带 --yes）不受影响。')
      db.close()
      process.exit(3)
    }
  }
  let tot = { candidates: 0, llmCalls: 0, params: 0, licenses: 0 }
  for (const t of TICKERS) {
    const r = await runTicker(t)
    tot.candidates += r.candidates; tot.llmCalls += r.llmCalls; tot.params += r.params; tot.licenses += r.licenses
  }
  console.log(`[param-extract] 汇总: ${JSON.stringify(tot)}${yes ? '（--yes：手动抽取；前置复核 + 循环内复核跨进程日账本）' : cron ? '（--cron：自动轮转，每次 LLM 前过 autoBudgetGate + 跨日帽；触达即止）' : '（dry-run：零 LLM 零写库；--yes 才抽取写库）'}`)
  db.close()
  process.exit(0)
})()
