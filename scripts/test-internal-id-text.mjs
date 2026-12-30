#!/usr/bin/env node
// 内部 ID 文本清洗单测（CI 机检脚本，纯函数、零库零网）
//
// 覆盖：复核）`、`（证据事件 …）`
// `（动态…）`、`（事件-…）`、`（eventId：…）`、`（[<epoch>]…）`、`（id …）`、`（id 4）`、
// `（动态、SPOT-CU-…）`、截断残片 `（事件 id …7890934951-0）`、`-0、<epoch>-<epoch>-1` 等）
// + 负控（干净正文/日期/金额/普通括号/「事件 173 起」必须逐字不变）
// + 幂等 + 审计检测器负控（确认 CI 能在同类回归时再次抓住）。
//
// 运行：node scripts/test-internal-id-text.mjs   （exit 0 = 全过）

import {
  stripInternalIdText,
  splitInternalIdTextParts,
  hasInternalIdText,
  INTERNAL_ID_AUDIT_PATTERNS,
} from '../server/shared/internal-id-text.mjs'

let checks = 0
let failed = 0
const failures = []

function ok(cond, label) {
  checks++
  if (!cond) {
    failed++
    failures.push(label)
    console.log(`  ✖ ${label}`)
  }
}

const eq = (actual, expected, label) => ok(actual === expected, `${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
const noInternalId = (text, label) => {
  for (const [name, re] of Object.entries(INTERNAL_ID_AUDIT_PATTERNS)) {
    re.lastIndex = 0
    ok(!re.test(String(text)), `${label} 仍含 ${name}`)
  }
}
const noJunk = (text, label) => {
  ok(!/[（(]\s*[、，,；;：:]/.test(String(text)), `${label} 仍有残缺引文（（、）`)
  ok(!/[（(]\s*[）)]/.test(String(text)), `${label} 仍有空括号`)
  ok(!/[（(]\s*(?:事件|动态|证据事件|事件ID|事件id|动态ID|动态id|eventId|evidence|id)\s*[）)]/.test(String(text)), `${label} 仍只剩引用词`)
}

/*** 真实泄漏形态（取自复核证据 + 当前库 offenders）→ 期望：清洗后无内部 id、无残缺引文。 */
const LEAKED = [
  '双方随后确认12月1日举行对话（、1795732121090-0），通常意味着对话窗口打开。',
  '俄外交部11月23日召见爱方外交官提出抗议（、-1795192437000-0），通常对等反制。',
  '峰会因争端推迟秘书长选举一年（、1794845302137-2、1794845302137-3），通常组织会设特使。',
  '管理层推进百亿扩产（证据事件 1788099091673-5），通常管理层表态会披露项目。',
  '美伊在联合国接触停滞（动态1790244106270-1、1790244106269-0），通常风险溢价维持。',
  '关闭口岸（事件-1795364428615-1），通常对等反制。',
  '俄方称“接近公开战争”（-1795453121256-1），通常边境争端会升级。',
  '领导人仅约定三周后再谈（[1795803739101-0][1795818841661-0]），通常谈判延后。',
  '白宫新规落地（eventId：1790777848656-0），通常定向执法跟随。',
  '产线持续爬坡（id 1787805578365-0、1787763179989-1），通常盈利预期改善。',
  '成本承压（id 4），通常中报利润下滑。',
  '对华政策（evidence: 1790417032334-1、1790676935789-2），通常分歧拖慢节奏。',
  '铜矿资产出售（事件 id …7890934951-0），通常投行受托流程在数月内推进。',
  '镓锗项目为历史事实锚，1789078412792-1），通常供给扰动持续。',
  '失去的权利-0、1794836097254-1795732223199-1），以及11月22日披露的共识。',
  '因素交织（：、、，通常多空并存。',
  '援引 srv-ai-story-1785842139894-1-1792756988662-0 作为依据。',
  '动态、SPOT-CU-1790345247420-0，通常铜价上行。',
  '（事件 1788150488832-3）显示工期延误。',
]

for (let i = 0; i < LEAKED.length; i++) {
  const src = LEAKED[i]
  const out = stripInternalIdText(src)
  noInternalId(out, `LEAKED#${i + 1}`)
  noJunk(out, `LEAKED#${i + 1}`)
  ok(out.length > 0, `LEAKED#${i + 1} 清洗后不应为空（只许删引用，不许删正文）`)
  ok(!/动态、|事件\s*$|证据事件\s*$/.test(out), `LEAKED#${i + 1} 不应留下孤立引用词：${JSON.stringify(out)}`)
  eq(stripInternalIdText(out), out, `LEAKED#${i + 1} 幂等`)
}

// 报告里最典型的样本：残缺引文必须整组消失，且正文因果链仍可读。
eq(
  stripInternalIdText('双方随后确认12月1日举行对话（、1795732121090-0），通常对话会在数周内举行。'),
  '双方随后确认12月1日举行对话，通常对话会在数周内举行。',
  '残缺引文样本清洗结果',
)

/** 负控：干净正文必须逐字不变（否则会把医疗/财务数字误当内部 id）。 */
const CLEAN = [
  '根据2026年中期税后利润同比降89.6%（同比+3.2%），通常盈利预期下调，所以方向 down。',
  '收盘1,234,567,890元，成交量12,345,678股，同比+3.2%，环比-0.8%。',
  '（事件 173 起）（见附录2）（A股+港股）事件2026年、2026-11-28、11月28日。',
  '反面证据：无明显反向信号。主要风险：审批延迟。',
  '根据 2026-09-09 澳交所批准豁免上市规则 6.23.3 与 7.25（价格敏感）。',
  'EV/EBITDA 为 8.2 倍，PE 15.6 倍，GDP 增速 5.2%，CPI 同比 0.7%。',
  '（公司要素摘要）与（历史事实锚）不是引用编号，保留原文。',
]
for (let i = 0; i < CLEAN.length; i++) {
  eq(stripInternalIdText(CLEAN[i]), CLEAN[i], `CLEAN#${i + 1} 干净正文逐字不变`)
}

/** 审计检测器负控：清洗前必须能抓到，清洗后必须为 0（防「把闸门关掉还报绿」）。 */
const NEGATIVE_CONTROL = '双方确认对话（、1795732121090-0），通常。'
let detectedBefore = 0
for (const re of Object.values(INTERNAL_ID_AUDIT_PATTERNS)) {
  re.lastIndex = 0
  if (re.test(NEGATIVE_CONTROL)) detectedBefore++
}
eq(detectedBefore, 2, '负控：清洗前残缺引文/事件编号两类检测器都抓到')
INTERNAL_ID_AUDIT_PATTERNS.internalSrvId.lastIndex = 0
ok(INTERNAL_ID_AUDIT_PATTERNS.internalSrvId.test('援引 srv-ai-story-1-2-3 作为依据'), '负控：srv-* 前缀检测器能抓到')
const cleaned = stripInternalIdText(NEGATIVE_CONTROL)
let detectedAfter = 0
for (const re of Object.values(INTERNAL_ID_AUDIT_PATTERNS)) {
  re.lastIndex = 0
  if (re.test(cleaned)) detectedAfter++
}
eq(detectedAfter, 0, '负控：清洗后检测器 0 命中')

/** 锚点分段：只有 srv-/ev-/ai- 前缀 id 可作为锚点候选；裸编号不转锚点（否则 404 链接）。 */
const parts = splitInternalIdTextParts('依据（事件ID：srv-ai-story-1-2-3），另有（、1795732121090-0）。')
const srvParts = parts.filter((p) => p.type === 'srv')
eq(srvParts.length, 1, 'split：仅前缀 id 保留为锚点段')
eq(srvParts[0]?.text, 'srv-ai-story-1-2-3', 'split：锚点 id 本体正确')
eq(parts.filter((p) => p.type === 'text').map((p) => p.text).join(''), '依据另有。', 'split：文本段已剥引用包裹与裸编号')

const numericOnly = splitInternalIdTextParts('依据（、1795732121090-0）说明')
eq(numericOnly.filter((p) => p.type === 'srv').length, 0, 'split：裸 epoch 不生成锚点')
eq(numericOnly.map((p) => p.text).join(''), '依据说明', 'split：裸 epoch 整段剥除')

/** hasInternalIdText：有引用痕迹为 true；干净正文（含普通数字）为 false。 */
ok(hasInternalIdText('（、1795732121090-0）'), 'has：裸 epoch 命中')
ok(hasInternalIdText('（事件ID：）'), 'has：引用词命中')
ok(hasInternalIdText('（id 4）'), 'has：短编号引用命中')
ok(!hasInternalIdText(CLEAN[0]), 'has：干净正文不命中（1）')
ok(!hasInternalIdText(CLEAN[2]), 'has：干净正文不命中（2）')

console.log(`\n内部 ID 文本清洗：${checks - failed}/${checks} 项通过${failed ? `，${failed} 项失败` : ''}`)
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log('  ·', f)
  process.exitCode = 1
} else {
  console.log('All internal-id-text checks passed')
}
