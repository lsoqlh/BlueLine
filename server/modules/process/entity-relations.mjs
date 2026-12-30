// 产业链关系表——个股预测的「上游信号」静态边字典。
//
// 目的：个股 AI 预测目前只吃 event_entities 里「文本明确提及该股」的事件，导致
// 「伊以冲突→原油涨→光伏/储能订单涨」这类跨实体间接传导不被纳入。本表提供
// 「有据可查的静态边」（手写种子 + 证据 URL），预测现场只读表里已存在的边，
// 绝不现场让 LLM 编传导链——减少幻觉的关键约束。
//
// kind 语义（方向 = from_ref 涨价对 to_ref 的影响）：
//   output     —— from 是 to 的产品/收入来源 → to 收入升（利好）
//   input      —— from 是 to 的上游成本 → to 成本升（利空）
//   substitute —— from 是 to 的替代品 → to 需求升（利好）
//   complement —— 互补，方向不定
//
// 落库：ensureSchemaExtras（server/db/access.mjs）建表 + 幂等 upsert 本数组。
// 读取：readUpstreamSignals（access.mjs）JOIN event_entities/events 取上游近期事件。
// 注入：forecastStoryEvents（index.mjs）→ buildUpstreamPrompt 拼进个股预测 prompt。
// 红线：上游事件只进 forecast prompt，绝不写 story.events（否则触发前端签名→回传循环）。
//
// 扩链：T01/T04 公司→商品映射（四类宇宙内 21 条）单一来源在
// server/industry-templates.mjs 的 T01_ENTITY_RELATIONS，此处展开并入种子数组——
// 启动播种与 scripts/build-company-factors.mjs 写同一边集，新库重建不丢链。

// T01 金属矿业 + T04 大宗能源扩链边（单一来源：industry-templates.mjs，顺序=主营商品在前）
import { T01_ENTITY_RELATIONS } from './industry-templates.mjs'

// kind → 中文语义（prompt 注入用，方向由语义隐含）
// （五层归因）：扩展公司↔公司五枚举（与商品四类互斥
// RELATION_KIND_ZH 增词方向语义见下：supplier/customer/competitor/partner/indirect
// 「from 侧异动 → to 侧」映射表，l2Signal 消费）。
export const RELATION_KIND_ZH = {
  input: '上游成本',
  output: '产品/收入来源',
  substitute: '替代品',
  complement: '互补品',
  supplier: '上游供应商',
  customer: '下游客户',
  competitor: '竞争对手',
  partner: '合作方',
  indirect: '间接传导',
}

// 两套 kind 白名单（互斥，判别唯一依据）。
// 商品边四类是 Phase 0 既有语义（一字不动）；公司边五枚举为抽取落库（source='llm-extract'）
// 与读侧分流（l2Signal 公司边分支）共用——data-pipeline 抽取脚本 import 本常量，名字必须
// 规范完全一致，禁止更名。
export const COMMODITY_RELATION_KINDS = ['input', 'output', 'substitute', 'complement']
export const COMPANY_RELATION_KINDS = ['supplier', 'customer', 'competitor', 'partner', 'indirect']

// 商品 ref → 中文短名（prompt 行首标签用；与 COMMODITY_ENTITY_TERMS 的合成代码对应）
const COMMODITY_LABEL = {
  'SPOT-SB': '锑',
  'SPOT-REE': '稀土',
  'SPOT-LI': '锂',
  'SPOT-CU': '铜',
  'SPOT-OIL': '原油',
  'SPOT-W': '钨',
  'SPOT-GA': '镓',
  'SPOT-GE': '锗',
  'SPOT-IN': '铟',
}

// 手写种子边（四类宇宙内 10 条）。from_ref 目前都是商品实体（SPOT-*，其近期事件经 linkVerdict 挂上），
// to_ref 是公司 ticker（Yahoo 式，与 entities.ticker/event_entities.entity_ref 同口径）。
// 每条边必须带 evidence_url（官方/权威出处）或可查证 note（二选一即可，均给更稳）。
// confidence：high = 有官方产品/成本披露背书；medium = 产业常识级传导，方向上成立但幅度不定。
export const ENTITY_RELATIONS = [
  // ── 稀土 SPOT-REE ──────────────────────────────────────────────────────
  { from_ref: 'SPOT-REE', to_ref: 'LYC.AX', kind: 'output', note: '镨钕/氧化镨钕是 Lynas 核心产品', evidence_url: 'https://lynasrareearths.com' },
  { from_ref: 'SPOT-REE', to_ref: 'ARU.AX', kind: 'output', note: 'Arafura 的 Nolans 项目主产钕镨氧化物', evidence_url: 'https://arultd.com' },
  { from_ref: 'SPOT-REE', to_ref: 'NTU.AX', kind: 'output', note: 'Northern Minerals 的 Browns Range 是重稀土（镝/铽）项目', confidence: 'medium', evidence_url: 'https://northernminerals.com.au' },
  { from_ref: 'SPOT-REE', to_ref: 'ILU.AX', kind: 'output', note: 'Iluka 的 Eneabba 独居石/稀土冶炼项目是新增稀土来源', confidence: 'medium', evidence_url: 'https://iluka.com' },

  // ── 锂 SPOT-LI ────────────────────────────────────────────────────────
  { from_ref: 'SPOT-LI', to_ref: 'PLS.AX', kind: 'output', note: '锂精矿是 Pilbara Minerals 核心产品', evidence_url: 'https://pilbaraminerals.com.au' },
  { from_ref: 'SPOT-LI', to_ref: 'MIN.AX', kind: 'output', note: 'Mineral Resources 的 Mt Marion/Wodgina 产锂精矿', evidence_url: 'https://www.minres.com.au' },
  { from_ref: 'SPOT-LI', to_ref: 'IGO.AX', kind: 'output', note: 'IGO 参股 Greenbushes 锂矿（与天齐/雅保合资）', evidence_url: 'https://www.igo.com.au' },
  { from_ref: 'SPOT-LI', to_ref: 'LTR.AX', kind: 'output', note: 'Liontown 的 Kathleen Valley 锂矿', confidence: 'medium', evidence_url: 'https://liontown.com' },
  { from_ref: 'SPOT-LI', to_ref: 'CXO.AX', kind: 'output', note: 'Core Lithium 的 Finniss 锂矿', evidence_url: 'https://corelithium.com.au' },

  // ── 铜 SPOT-CU ────────────────────────────────────────────────────────
  { from_ref: 'SPOT-CU', to_ref: 'SFR.AX', kind: 'output', note: 'Sandfire 的 DeGrussa/Motheo 铜矿是核心资产', evidence_url: 'https://www.sandfire.com.au' },

  // 注：原油/锑段的美股下游边（TSLA/BYDDF/NIO/DAL/UAL/XPEV 等）已随
  // 全库清洗（美股实体全量剔除）移除。

  // ── T01 金属矿业 + T04 大宗能源扩链（~49条）──────────
  // 单一来源 industry-templates.mjs：启动播种与 build-company-factors 脚本同源。
  ...T01_ENTITY_RELATIONS,
]

/**
 * 把上游信号数组拼成个股预测 prompt 注入块。
 * sigs: readUpstreamSignals 的返回项 [{from_ref, commodity_ref, kind, confidence, note, date, title, summary}]
 * opts: { upstreamMaxChars } 单条摘要截断长度（默认 120）
 */
export function buildUpstreamPrompt(sigs, opts = {}) {
  const maxChars = Math.max(40, Number(opts?.upstreamMaxChars) || 120)
  const lines = (sigs ?? []).map((s) => {
    const label = COMMODITY_LABEL[s.from_ref] ?? s.commodity_ref ?? s.from_ref
    const kindZh = RELATION_KIND_ZH[s.kind] ?? s.kind
    const date = String(s.date ?? '').slice(0, 10)
    const title = String(s.title ?? '').trim().slice(0, 80)
    const summary = String(s.summary ?? '').replace(/\s+/g, ' ').slice(0, maxChars)
    const note = s.note ? `（${s.note}）` : ''
    // 弱关联边（产业常识级、无单一权威出处）显式标「弱关联，可忽略」，避免 LLM 把无据断言当高置信事实外推。
    const weak = s.confidence === 'medium' ? '〔弱关联，可忽略〕' : ''
    return `- [${kindZh}·${label}] ${date} ${title}：${summary}${note}${weak}`
  })
  return (
    `\n【产业链上游信号】以下不是本股自身动态，而是上游商品/行业的近期事件，仅供判断成本与需求方向；` +
    `若与本股无关可忽略，严禁据此虚构本股动态，预测落点必须回到本股自身可观察量。\n${lines.join('\n')}\n`
  )
}
