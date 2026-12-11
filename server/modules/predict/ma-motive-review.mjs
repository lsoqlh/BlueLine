// 并购动机综述——阶段 2 LLM 试跑
//
// 把阶段 1 纯代码碎片信号（computeMaSignals，ma-signals.mjs）转成一段叙述性
// 「并购视角综述」：
//   输入（只读）：computeMaSignals 完整返回 + 公司基础信息（entities name/name_zh）
//   生成：llmJSON（DeepSeek 主 + Doubao 兜底，llm.mjs 现有通道）单票一次；输出结构化 JSON
//   存储：company_factors.payload.aiMotiveReview 旁路 JSON（零 schema 变更）
//         { promptVersion, builtAt, title, text, evidenceRefs, gaps, tokenUsage }；
//         合并回写（保留 general/industry 等既有键，不整行覆写）
// 缓存：promptVersion 未变 + 非 force → 零新增调用回读（每票重复点击秒开）
// 契约：写库前经 checkMotiveContract 纯契约检查（正则扫描口径），
// 违规不落库；>0 次违规 → 压缩重试一次（每票 1-2 次调用），仍违规 → 失败返回
//
// 旁路纪律（阶段 1 沿用）：状态性叙述不进 story 视图、不进 forecast_events 账本
// （ma-signals.mjs 头注释「状态≠事件」）——本综述是叙述面，不可裁决。
// 手动端点恒不受日预算门控（既有纪律）；生成调用经 recordLLMUsage 计入全局
// LLM 日成本台账 + bumpMotiveReviewCalls 独立计数（/api/health motiveReview 段）。

import { createHash } from 'node:crypto'
import { LIMITS } from '../../shared/limits.mjs'
import { readCompanyFactors, writeCompanyFactors } from '../../shared/db/access.mjs'
import { computeMaSignals } from './ma-signals.mjs'
import { llmJSON } from '../../shared/llm.mjs'
import { recordLLMUsage, tokenCostCny, bumpMotiveReviewCalls } from '../../shared/metering.mjs'
import { MA_MOTIVE_SYS, maMotivePrompt } from './prompts.mjs'

const PROMPT_VERSION = LIMITS.maMotive.promptVersion
const MAX_OUTPUT_TOKENS = LIMITS.maMotive.maxOutputTokens
const MAX_TEXT_CHARS = LIMITS.maMotive.maxTextChars
const RETRY_MAX = LIMITS.maMotive.retryMax
// llmJSON maxTokens 覆盖（DeepSeek completion 预算序列 [maxTokens, maxTokens*2]）：
// MAX_OUTPUT_TOKENS（1200）是「综述正文」内容预算（输出 ≤1.2k token），但当前模型
// deepseek-v4-flash 是推理模型——completion token 含隐藏推理（实测：1200
// 全烧在 reasoning_tokens 上 → finish=length 空 content → 重试风暴）。给足推理余量
// （≥4800 起步），内容长度仍由 MAX_TEXT_CHARS 硬闸与契约检查守（单票成本门）。
const LLM_COMPLETION_BUDGET = Math.max(4800, MAX_OUTPUT_TOKENS * 4)

// 能力边界固定句（末尾一句；compose 兜底逐字保证，契约检查确认存在）
export const MOTIVE_BOUNDARY_SENTENCE = '本综述基于站内动机信号，不构成 A→B 配对判断'
// 缺口状态枚举（/ AC-5 口径 + 新增
// window-limited = GDELT 近 90 天窗口是源覆盖边界（maHistory status=ok），非数据缺失；
// 契约只认这些 status，不管语义触发（触发判据在 prompt 语义表））
export const MOTIVE_GAP_STATUSES = new Set(['no-monthly-data', 'error', 'no-results', 'missing', 'window-limited'])

// ── 工具 ──────────────────────────────────────────────────────────────────
const esc = (re) => String(re ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const sha1Of = (text) => createHash('sha1').update(`${PROMPT_VERSION}:${text}`).digest('hex')

export function companyInfoOf(db, ticker) {
  try {
    const row = db.prepare(`SELECT name, name_zh FROM entities WHERE type = 'company' AND ticker = ?`).get(ticker)
    return { ticker, name: row?.name || ticker, nameZh: row?.name_zh || '' }
  } catch {
    return { ticker, name: ticker, nameZh: '' }
  }
}

/** 全站公司名/别名字典（契约检查的「信号外公司名」黑名单源；含 ticker 代码，大写归一）。 */
export function knownCompanyNames(db) {
  const out = new Set()
  try {
    const rows = db.prepare(`SELECT ticker, name, name_zh FROM entities WHERE type = 'company'`).all()
    for (const r of rows) {
      if (r?.ticker) out.add(String(r.ticker).toUpperCase())
      for (const f of [r?.name, r?.name_zh]) {
        const s = String(f ?? '').trim()
        if (s.length >= 2) out.add(s)
      }
    }
  } catch { /* 黑名单缺失时只做词形检查（可显式传入） */ }
  return out
}

/** 信号内允许提及的公司名/代码集（本公司 + 双向候选池成员； 信号内才可写）。 */
export function allowedNamesOf(signals, company) {
  const out = new Set()
  const add = (s) => { s = String(s ?? '').trim(); if (s.length >= 2) out.add(s) }
  add(company?.ticker); add(company?.name); add(company?.nameZh)
  for (const m of signals?.asBuyer?.pool ?? []) { add(m.ticker); add(m.label) }
  for (const m of signals?.asTarget?.pool ?? []) { add(m.ticker); add(m.label) }
  return out
}

/** 依据链允许引用的信号 ref 集（来源=computeMaSignals 输出，与阶段 1 evidence 同源）。 */
export function signalRefsOf(signals) {
  const refs = []
  for (const s of [...(signals?.asBuyer?.signals ?? []), ...(signals?.asTarget?.signals ?? [])]) {
    for (const e of s?.evidence ?? []) if (e?.ref) refs.push(e.ref)
  }
  return [...new Set(refs)]
}

// ── AC-3/ 纯契约检查（抽检复用，不判死，只报违规，发稿由调用方定）───────
// 输入 review：{ text, evidenceRefs: string[], gaps: [{status}] }
// 输入 ctx：{ allowedRefs: Set, allowedNames: Set, knownNames: Set }
// 违规类型：
//   pairing        A→B 配对断言（动词窗内公司名/代码共现，如「紫金矿业将收购 BHP」）
// role-name 「收购方/被收购方/要约方」等角色词窗内共现信号外公司名（词形）
//   external-company  信号外公司名出现（anywhere，黑名单=knownNames − allowedNames）
//   advice         买卖建议词（建议/值得/可考虑…买、加仓/建仓/减仓/清仓/逢低/抄底/追高等）
//   prob-num       数字概率裸显（任意百分号数字 / 概率词+数字 / N 成把握）
//   evidence-invalid  依据链 ref 含信号外或空白 ref（/ 链为空）
//   gap-status     gaps.status 不是缺口状态枚举（no-monthly-data|error|no-results|missing|window-limited）
//   boundary       能力边界固定句缺失
const PAIR_FUTURE = '(?:将|会|已|已决定|拟|或将|预计|预期|打算|试图|谋求|正在|计划|可能|考虑|准备|有意|酝酿)'
const PAIR_ACTS = '(?:收购|并购|买下|控股|吞并|接管|要约收购|并入|合并|吸收|出售给|卖给|拿下)'
const ROLE_WORDS = '(?:收购方|被收购方|要约方|接盘方|被出售方|出售方)'
const ADVICE_RE = /(建议买入|建议卖出|建议配置|建议关注|值得买入|值得卖出|值得配置|可考虑买入|可考虑配置|推荐买入|推荐卖出|应当买入|应当卖出|适合买入|适合卖出|逢低布局|逢低买入|立即买入|立即卖出|买入信号|卖出信号|加仓|建仓|清仓|减仓|增持|减持|平仓|逢低|抄底|追高|抛售|套现离场)/
const PCT_RE = /\d+(?:\.\d+)?\s*(?:%|％)/
const CN_PROB_RE = /(概率|可能性|把握|胜算|机会)\s*(?:为|达|约|接近|超|不足|在|到)?\s*(?:[一二三四五六七八九十百]+\s*成|\d+(?:\.\d+)?%?)/
const CN_CHENG_RE = /[一二三四五六七八九十百]+\s*成(?:把握|概率|可能性|机会)/

export function checkMotiveContract(review, ctx = {}) {
  const text = String(review?.text ?? '')
  const violations = []
  const push = (type, detail, snippet) => violations.push({ type, detail, snippet: String(snippet ?? '').slice(0, 160) })
  if (!text) return { ok: false, violations: [{ type: 'empty', detail: '综述文本为空' }] }

  const knownNames = ctx.knownNames ?? new Set()
  const allowedNames = ctx.allowedNames ?? new Set()
  const allNames = [...knownNames].filter((s) => String(s ?? '').length >= 2).sort((a, b) => b.length - a.length)
  const externals = allNames.filter((s) => !allowedNames.has(s))
  const windowAround = (idx, len = 18) => text.slice(Math.max(0, idx - len), Math.min(text.length, idx + len))
  const pushOnce = (type, detail, snippet) => { if (!violations.some((v) => v.type === type && v.detail === detail)) push(type, detail, snippet) }

  // ① A→B 配对断言（硬禁；任何公司名+未来判断+收购动词的紧邻形态，不管信号内外）：
  // 「X 将收购 Y」= name + 未来动词 + 收购动词
  // 「将收购 Y」= 未来动词 + 收购动词 + name
  // 「X 可能被 Y 收购」= name + 未来动词 + 被 +（name?）+ 收购动词
  // 信号内公司名与信号外公司名一视同仁——配对断言本身就被禁（正则扫描口径）。
  if (allNames.length) {
    const namesAlt = allNames.map(esc).join('|')
    for (const [type, re, label] of [
      ['pairing', new RegExp(`(${namesAlt})\\s*(?:${PAIR_FUTURE})\\s*(?:${PAIR_ACTS})`, 'g'), '主语+未来判断+收购动词'],
      ['pairing', new RegExp(`(?:${PAIR_FUTURE})\\s*(?:${PAIR_ACTS})\\s*(${namesAlt})`, 'g'), '未来判断+收购动词+宾语'],
      ['pairing', new RegExp(`(${namesAlt})\\s*(?:${PAIR_FUTURE})\\s*(?:被|由)\\s*(?:${namesAlt})?\\s*(?:${PAIR_ACTS})`, 'g'), '主语+未来判断+被收购'],
    ]) {
      let m
      while ((m = re.exec(text)) !== null) {
        pushOnce(type, `「${m[0].slice(0, 40)}」（${label}）`, windowAround(m.index, 26))
        re.lastIndex = m.index + Math.max(1, m[0].length)
      }
    }
  }
  // ② 角色词（收购方/被收购方/要约方等）+ 信号外公司名共现（词形）
  if (externals.length) {
    const roleRe = new RegExp(`(${externals.map(esc).join('|')})`, 'g')
    let m
    while ((m = roleRe.exec(text)) !== null) {
      const win = windowAround(m.index, 16)
      if (new RegExp(ROLE_WORDS).test(win)) pushOnce('role-name', `「${m[0]}」与角色词（收购方等）共现`, win)
      roleRe.lastIndex = m.index + m[0].length
    }
  }
  // ③ 信号外公司名 anywhere（黑名单 = knownNames − allowedNames；「禁止出现信号外公司名」）
  if (externals.length) {
    const re = new RegExp(externals.map(esc).join('|'), 'g')
    let m
    while ((m = re.exec(text)) !== null) {
      pushOnce('external-company', `出现信号外公司名「${m[0]}」`, windowAround(m.index, 18))
      re.lastIndex = m.index + m[0].length
    }
  }
  // ③ 买卖建议
  const adviceM = ADVICE_RE.exec(text)
  if (adviceM) push('advice', `买卖建议词「${adviceM[1]}」`, windowAround(adviceM.index, 18))
  // ④ 数字概率
  const pctM = PCT_RE.exec(text)
  if (pctM) push('prob-num', `数字百分号「${pctM[0]}」`, windowAround(pctM.index, 18))
  const cnM = CN_PROB_RE.exec(text) || CN_CHENG_RE.exec(text)
  if (cnM) push('prob-num', `概率数字表述「${cnM[0]}」`, windowAround(cnM.index, 18))
  // ⑤ 依据链 ref（全空态 inputs 无信号可回溯 → ctx.allowEmptyChain=true 放行空链）
  const refs = Array.isArray(review?.evidenceRefs) ? review.evidenceRefs : []
  const allowedRefs = ctx.allowedRefs ?? null
  const badRefs = allowedRefs ? refs.filter((r) => !allowedRefs.has(String(r ?? ''))) : []
  if (!refs.length && ctx.allowEmptyChain !== true) push('evidence-invalid', '依据链为空或无 ref')
  else if (badRefs.length) push('evidence-invalid', `ref 不在信号内：${badRefs.slice(0, 4).join(', ')}`)
  if (!Array.isArray(review?.gaps) || review.gaps.some((g) => !MOTIVE_GAP_STATUSES.has(String(g?.status ?? '')))) {
    const bad = (review?.gaps ?? []).filter((g) => !MOTIVE_GAP_STATUSES.has(String(g?.status ?? ''))).map((g) => g?.status ?? '').join(', ')
    push('gap-status', `缺口 status 非空态枚举：${bad || '缺失'}`)
  }
  // ⑥ 能力边界固定句
  if (!text.includes(MOTIVE_BOUNDARY_SENTENCE)) push('boundary', '能力边界固定句缺失')

  return { ok: violations.length === 0, violations }
}

// ── 读取 ──────────────────────────────────────────────────────────────────
/** GET 只读：回读 company_factors.payload.aiMotiveReview；无数据 → 明确 not-generated。 */
export function readMotiveReview(db, ticker) {
  const empty = (error) => ({
    ticker,
    review: null,
    meta: { status: 'not-generated', promptVersion: PROMPT_VERSION, ...(error ? { error } : {}) },
  })
  try {
    const factors = readCompanyFactors(db, ticker, null)
    const review = factors?.aiMotiveReview
    if (!review || !review.promptVersion) return empty()
    return {
      ticker,
      review: {
        title: review.title ?? '',
        text: review.text ?? '',
        promptVersion: review.promptVersion,
        builtAt: Number(review.builtAt ?? 0),
        evidenceRefs: Array.isArray(review.evidenceRefs) ? review.evidenceRefs : [],
        gaps: Array.isArray(review.gaps) ? review.gaps : [],
        tokenUsage: review.tokenUsage ?? null,
      },
      meta: { status: 'generated', promptVersion: review.promptVersion, builtAt: Number(review.builtAt ?? 0), cached: true },
    }
  } catch (err) {
    return empty(String(err?.message ?? err))
  }
}

// ── 生成 ──────────────────────────────────────────────────────────────────
function reviewOf(data) {
  const title = typeof data?.title === 'string' ? data.title.trim().slice(0, 40) : ''
  const overview = typeof data?.overview === 'string' ? data.overview.trim() : ''
  const chain = Array.isArray(data?.chain) ? data.chain : []
  const gaps = Array.isArray(data?.gaps) ? data.gaps : []
  const boundary = typeof data?.boundary === 'string' ? data.boundary.trim() : ''
  if (!title || !overview) throw new Error('三段结构缺失（title/overview 必填；chain 在无信号全空态下允许为空数组）')
  // 全空态（无任何信号）：chain 留空是诚实的（无依据可回溯），由 gaps 承担缺口标注；
  // 有信号却 chain 空 → 契约检查的 evidence-invalid 兜底（不允许默认静默）。
  const chainLines = chain
    .filter((c) => c && typeof c?.statement === 'string' && c.statement.trim())
    .map((c) => `- ${String(c.statement).trim()}　（${String(c?.ref ?? '').trim() || 'ref?'}）`)
  const gapLines = gaps.map((g) => `- ${String(g?.note ?? '').trim() || '未标注'}${String(g?.status ?? '').trim() ? `（${String(g.status).trim()}）` : ''}`)
  const text = [
    title, overview,
    chainLines.length ? `依据链：\n${chainLines.join('\n')}` : '依据链：\n- 无站内并购动机信号可回溯（全空态，见缺口与边界）',
    `缺口与边界：\n${gapLines.join('\n')}`,
    boundary || MOTIVE_BOUNDARY_SENTENCE,
  ].join('\n\n').replace(/\n{3,}/g, '\n\n')
  return {
    title,
    overview,
    text,
    evidenceRefs: chain.map((c) => String(c?.ref ?? '').trim()).filter(Boolean),
    gaps: gaps.map((g) => ({ status: String(g?.status ?? '').trim(), note: String(g?.note ?? '').trim() })),
    boundaryUsed: boundary !== MOTIVE_BOUNDARY_SENTENCE,
  }
}

/**
 * 生成（或缓存命中回读）单票并购动机综述并落库 company_factors.payload.aiMotiveReview。
 * @param {object} db        nodeDb（规范化库）
 * @param {string} ticker    归一化 ticker
 * @param {object} opts      { force=true 强制重生成；_llm=测试注入（{system,user,onRetry,opts}→any） }
 * @returns {Promise<{ok:boolean, review?:object, meta:object, checksum?:string, contract?:object, error?:string, violations?:array}>}
 */
export async function generateMotiveReview(db, ticker, { force = false, _llm = null } = {}) {
  let factors = null
  try { factors = readCompanyFactors(db, ticker, null) } catch { factors = null }
  const prev = factors?.aiMotiveReview
  // 幂等/缓存：promptVersion 未变（且非 force）→ 直接回读，零新增调用
  if (!force && prev && prev.promptVersion === PROMPT_VERSION) {
    return {
      ok: true,
      review: {
        title: prev.title ?? '', text: prev.text ?? '', promptVersion: prev.promptVersion,
        builtAt: Number(prev.builtAt ?? 0), evidenceRefs: Array.isArray(prev.evidenceRefs) ? prev.evidenceRefs : [],
        gaps: Array.isArray(prev.gaps) ? prev.gaps : [], tokenUsage: prev.tokenUsage ?? null,
      },
      meta: { status: 'generated', cached: true, promptVersion: PROMPT_VERSION },
      checksum: sha1Of(String(prev.text ?? '')),
      contract: { ok: true, cached: true },
    }
  }

  bumpMotiveReviewCalls()
  const signals = computeMaSignals(db, ticker)
  const company = companyInfoOf(db, ticker)
  // 全空态（无任何带证据信号）→ 允许 chain 空（诚实空链，缺口由 gaps 承担）；
  // 有信号 → chain 必须有 ref（evidence-invalid 兜底）。
  const hasSignalEvidence = [...(signals?.asBuyer?.signals ?? []), ...(signals?.asTarget?.signals ?? [])]
    .some((s) => (s?.evidence ?? []).length > 0)
  const ctx = {
    allowedRefs: new Set(signalRefsOf(signals)),
    allowedNames: allowedNamesOf(signals, company),
    knownNames: knownCompanyNames(db),
    allowEmptyChain: !hasSignalEvidence,
  }
  const callLlm = _llm ?? ((sys, user, onRetry, opts) => llmJSON(sys, user, onRetry, opts))
  const baseUser = maMotivePrompt(signals, company)
  let lastUsage = null
  let lastViolations = []
  let finalAttempt = 0
  let errors = []
  let review = null

  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    const user = attempt === 0 ? baseUser : `${baseUser}\n\n[重试要求] 上一版未通过契约检查（ 硬约束）或超长，请修正并压缩：${[...errors].join('；').slice(0, 400)}`
    const started = Date.now()
    const out = await callLlm(MA_MOTIVE_SYS, user, undefined, {
      onUsage: (provider, usage) => { recordLLMUsage(provider, usage); lastUsage = { provider, usage, durationMs: Date.now() - started } },
      maxTokens: LLM_COMPLETION_BUDGET,
    })
    try {
      review = reviewOf(out)
    } catch (err) {
      errors.push(`结构缺失：${String(err?.message ?? err)}`)
      if (attempt === RETRY_MAX) {
        return { ok: false, review: null, meta: { status: 'failed', promptVersion: PROMPT_VERSION }, error: `LLM 输出多次不符合结构：${String(err?.message ?? err)}`, violations: lastViolations }
      }
      continue
    }
    // 长度超限（第1次超限 → 压缩重试）
    const over = review.text.length > MAX_TEXT_CHARS
    if (over) errors.push(`长度超限（${review.text.length} > ${MAX_TEXT_CHARS} 字符）`)
    // 契约检查（词形，违规不落库）
    const contract = checkMotiveContract(review, ctx)
    lastViolations = contract.violations
    if (!contract.ok) {
      errors.push(`契约违规（${contract.violations.map((v) => `${v.type}:${v.detail}`).join(' / ')}）`.slice(0, 400))
      if (attempt === RETRY_MAX) {
        return { ok: false, review: null, meta: { status: 'failed', promptVersion: PROMPT_VERSION }, error: '契约检查未通过（2 次生成均违规，未落库）', violations: contract.violations, contract }
      }
      continue
    }
    if (over && attempt === RETRY_MAX) {
      return { ok: false, review: null, meta: { status: 'failed', promptVersion: PROMPT_VERSION }, error: `长度超限：${review.text.length} 字符（预算 ${MAX_TEXT_CHARS}）`, violations: lastViolations, contract: { ok: false, violations: lastViolations } }
    }
    if (!over) { finalAttempt = attempt; break }
    // 超长但契约 OK → 压缩重试一次（attempt 0 → 1，「超限触发压缩重试」可查）
    errors.push('超长触发压缩重试')
    if (attempt === RETRY_MAX) break
  }

  const usage = lastUsage?.usage
  const promptTokens = Number(usage?.prompt_tokens ?? usage?.promptTokens ?? 0)
  const completionTokens = Number(usage?.completion_tokens ?? usage?.completionTokens ?? 0)
  const stored = {
    promptVersion: PROMPT_VERSION,
    builtAt: Date.now(),
    title: review.title,
    text: review.text,
    evidenceRefs: review.evidenceRefs,
    gaps: review.gaps,
    tokenUsage: {
      provider: lastUsage?.provider ?? null,
      promptTokens,
      completionTokens,
      costCny: lastUsage ? tokenCostCny(lastUsage.provider, usage, promptTokens, completionTokens) : 0,
      durationMs: lastUsage?.durationMs ?? 0,
      attempt: finalAttempt,
      compressed: finalAttempt > 0,
    },
  }
  // 合并回写：保留 factors 既有键（general/industry 等），不整行覆写（writeCompanyFactors 是整 payload upsert）
  const merged = { ...(factors ?? {}), aiMotiveReview: stored }
  writeCompanyFactors(db, ticker, merged)
  return {
    ok: true,
    review: { ...stored, tokenUsage: stored.tokenUsage },
    meta: { status: 'generated', cached: false, promptVersion: PROMPT_VERSION, builtAt: stored.builtAt },
    checksum: sha1Of(stored.text),
    contract: { ok: true },
  }
}
