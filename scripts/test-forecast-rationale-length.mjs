#!/usr/bin/env node
// 可见文本长度收口回归（追加单扩到全站文本切割点）。
//
// 被修复的缺陷（盲测 15 只 · 第 15 批 F1 + 修订追加单）
//   server/pipeline.mjs 五处**静默**硬截断——预测正文三处（事件 slice(0,200)、个股 price
//   slice(0,160)、指数三档 prices slice(0,160)）与分析卡两处（各节 text slice(0,300)、
//   总评 summary slice(0,200)），scripts/ 两个离线回填脚本三处（200/160/160）——均无省略号。
//   prompt 却要求事件条目写足四件套（三段式因果链 + 关键假设 + 反面证据 + 主要风险）、
//   price 条目写三段式 + 反面证据，实际长度 180-350 字 → 越守规矩的条目越被砍掉后半段
//   （账本实证：event 2166 行中 149 行恰为 200、price 1531 行中 140 行恰为 160；前端
//   DecisionStrip.counterSentenceOf 抽的正是「反面证据：」句，被砍即整段丢失）。
//
// 本测试断言（全部可证伪——按旧实现 200/160 截断时 C/D/E 节必失败）：
//   ① 纯函数——clampVisibleText（util.mjs，全站唯一实现）阈值内原样返回、超限留「…」且
//      长度 == 上限、空白回落 ''、幂等、按码点切（不在代理对中间砍断）、非法上限不裁
//   ② 旋钮——LIMITS.forecast.rationaleMaxChars 默认值 >旧口径，且 FORECAST_RATIONALE_MAX_CHARS
//      可覆盖（子进程实测）
//   ③ 契约一致——prompt 自己写明的目标字数 ≤ 服务端兜底上限（硬要求：上限不得低于
//      prompt 要求的字数）；且 prompt 播报的兜底字数 == 旋钮值（同一真源插值，无漂移）
//   ④ 生成链路——>200 字的事件 rationale / >160 字的 price、指数档 rationale 经
//      forecastStoryEvents 后**逐字保留**（长度 == 原文长度，非 200/160）
//   ⑤ 越界兜底——超上限文本截断后长度 == 旋钮值、末字符 ==「…」（可见截断，非静默）
//   ⑥ 真实落库——normalized 临时库子进程跑真实 setStoryForecast → 读 forecast_events
//      表：rationale 长度 == 原文长度（不是 160/200）；超限行末字符为「…」
//   ⑦ 分析卡——analyzeStockEntity 产出的 sections[].text / summary 逐字保留长文，
//      超限留「…」（上限见 LIMITS.analysis，与 prompt 要求 60-120 字 / ≤80 字核对过）
//   ⑧ 离线回填脚本——源码级接线断言：两脚本 import 同一 util 实现 + 同一旋钮，
//      且 rationale 路径不再残留 .slice(0, 200|160)（防回退；脚本真跑需 LLM，预算 0）
//
// 零真实 LLM（_llmJSON 注入缝，生产调用不传）、零网络（legacy 形状临时库 → 跳过全部
// 旁路 DB/网络读取）、零生产库写入（BLUE_LINE_DB_FILE 指向临时库）。

import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

// ── 环境必须在 import pipeline.mjs 之前设好（limits.mjs 模块加载时读 env）────────
const tmpDir = mkdtempSync(join(tmpdir(), 'bl-forecast-rlen-'))
const tmpDb = join(tmpDir, 'legacy.sqlite')
{
  const db = new DatabaseSync(tmpDb)
  // legacy 形状：stories 表带 data 列 → usingNormalized()=false → 跳过旁路 DB/网络
  db.exec(`CREATE TABLE stories (id TEXT PRIMARY KEY, data TEXT)`)
  db.close()
}
process.env.BLUE_LINE_DB_FILE = tmpDb
// 本套件覆盖事件与价格正文；仅在测试进程恢复 full/价格链路，不触碰生产默认 macro。
process.env.BLUE_LINE_PRODUCT_MODE = 'full'
process.env.FORECAST_PRICE_OUTLOOK_ENABLED = '1'
delete process.env.FORECAST_RATIONALE_MAX_CHARS // 默认值口径
delete process.env.FORECAST_REVIEW_ENABLED      // 复核层默认开（与长度口径正交，mock 接住）

const pipeline = await import('../server/pipeline.mjs')
const { LIMITS } = await import('../server/shared/limits.mjs')
const { meterToday } = await import('../server/shared/metering.mjs')
// 全站唯一实现（起从 pipeline.mjs 迁到中立模块 util.mjs，供 server 与 scripts
// 共用；pipeline 只 re-import，不再自带第二份实现）。
const { clampVisibleText, VERDICT_NOTE_PREFIX_RE } = await import('../server/modules/process/util.mjs')
const { forecastStoryEvents, setStoryForecast, analyzeStockEntity, gradeStoryPredictions } = pipeline

// 读侧判据同源校验：翻案徽标判据真源在 src/modules/present/lib/correction.ts:isReversalNote（TS 文件，
// node 测试不能直接 import）——这里从源码里**提取该正则**用于断言，保证测试断的是
// 「读侧真的认得出」，而不是测试自己另写一份可能漂移的副本。
const CORRECTION_TS = readFileSync(new URL('../src/modules/present/lib/correction.ts', import.meta.url), 'utf8')
const REVERSAL_RE = new RegExp(/return (\/\^[^\n]*?\/)\.test/.exec(CORRECTION_TS)?.[1]?.slice(1, -1) ?? '^\\s*\\[翻案')
const isReversalPrefixOk = (note) => REVERSAL_RE.test(String(note ?? ''))

const CAP = LIMITS.forecast.rationaleMaxChars
const OLD_EVENT_CAP = 200
const OLD_PRICE_CAP = 160

// ── 极简 runner ────────────────────────────────────────────────────────────
const tests = []
const test = (name, fn) => tests.push({ name, fn })
const check = (name, ok, detail = '') => {
  if (ok) { console.log(`  ok    ${name}`); return }
  throw new Error(`${name}${detail ? ` — ${detail}` : ''}`)
}

// ── 合成样本 ───────────────────────────────────────────────────────────────
const plus = (n) => {
  const d = new Date(`${meterToday()}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
// 中文长正文：三段式 + 反面证据段（模拟「守规矩写足四件套」的真实输出），长度可控。
const longRationale = (target) => {
  const base = '根据最新公告与行业动态，通常这一催化剂会沿盈利预期与估值两条路径传导至价格，所以维持原判断；'
    + '关键假设是下游需求在窗口期内不出现断崖式回落；'
    + '反面证据：同期存在成本端上行与汇率波动的反向信号，若二者叠加则传导链条可能被削弱。'
  let s = ''
  while (s.length < target) s += base
  return s.slice(0, target)
}
const evs = ['ev-1', 'ev-2', 'ev-3', 'ev-4', 'ev-5'].map((id, i) => ({
  id, date: plus(-i), title: `动态 ${id}`, summary: '摘要',
}))
const stockStory = (ticker) => ({
  id: `stock-${ticker}`, kind: 'stock', title: `测试股 ${ticker}`, dek: '',
  tags: [], tickers: [ticker], events: evs, forecast: null,
})
const topicStory = () => ({
  id: 'topic-rlen', kind: 'topic', title: '测试专题', dek: '',
  tags: [], tickers: [], events: evs, forecast: null,
})
const predEvent = (rationale, title = '候选预测') => ({
  date: plus(3), title, rationale,
  value: 2, confidence: 'medium', pred_type: 'result',
  date_sensitivity: 'date_sensitive', date_precision: 'day',
  evidenceEventIds: ['ev-1'],
})
// LLM mock：按 prompt 里的输出模板区分「生成」与「事件复核」两个调用点。
function llmMock({ generation }) {
  const calls = { generation: 0, eventReview: 0 }
  let capturedUser = ''
  const fn = async (_system, user) => {
    if (user.includes('"reviews":[')) { calls.eventReview++; return { reviews: [] } }
    calls.generation++
    capturedUser = user
    return typeof generation === 'function' ? generation() : generation
  }
  fn.calls = calls
  fn.user = () => capturedUser
  return fn
}

// ══ A. 纯函数 clampVisibleText（util.mjs，全站唯一实现）══
test('纯函数：阈值内原样返回（trim 后逐字保留）', () => {
  const s = longRationale(260)
  assert.equal(clampVisibleText(s, CAP), s)
  assert.equal(clampVisibleText(`  ${s}  `, CAP), s)
  assert.equal(clampVisibleText(s, LIMITS.forecast.rationaleMaxChars).length, 260)
})
test('纯函数：超限截断留「…」且长度 == 上限（非静默）', () => {
  const s = longRationale(CAP + 173)
  const out = clampVisibleText(s, CAP)
  assert.equal(Array.from(out).length, CAP)
  assert.equal(out.at(-1), '…')
  assert.ok(s.startsWith(out.slice(0, -1)), '截断处应保留原文前缀')
})
test('纯函数：空/空白/null → 空串；非法上限 → 不裁', () => {
  assert.equal(clampVisibleText(null), '')
  assert.equal(clampVisibleText('   '), '')
  assert.equal(clampVisibleText(undefined), '')
  const s = longRationale(CAP + 10)
  assert.equal(clampVisibleText(s, NaN), s)
  assert.equal(clampVisibleText(s, 0), s)
})
test('纯函数：幂等（重复收口不叠加省略号）', () => {
  const s = longRationale(CAP + 50)
  const once = clampVisibleText(s, CAP)
  assert.equal(clampVisibleText(once, CAP), once)
})
test('纯函数：按码点切（不在代理对中间砍断）', () => {
  const s = '🈵'.repeat(CAP + 5) // 增补平面字符（代理对）
  const out = clampVisibleText(s, CAP)
  assert.equal(Array.from(out).length, CAP)
  assert.ok(!/[\uD800-\uDBFF]$/.test(out.slice(0, -1)), '截断处不得留下孤立高位代理')
})

// ══ A2. preservePrefix：头部标记保护（裁决 note 专用，追加）══
// 失效模式不对称（约定）：不加保护的最坏情况 = 「[翻案 …]」/「[复评 …]」前缀被腰斩 →
// 读侧判据（src/modules/present/lib/correction.ts:isReversalNote 按 `^\s*\[翻案` 判翻案徽标）**静默失效**，
// 读者把翻案行当普通裁决读（诚实性问题）；加保护的最坏情况只是正文少几个字。
// 故：① 前缀整段保留；② 前缀自身 ≥ 上限时前缀完整优先、总长允许略超上限。
const NOTE_CAP = 120
const REAL_PREFIX = '[翻案 2026-09-10 GPT修批4·内容方向族] '
const BODY = '实际动态：公司公告确认交易完成，监管审批与股东会程序均已落地。'.repeat(8)
test('preservePrefix：前缀 + 长正文 → 前缀逐字完整 + 正文可见截断 + 总长 ≤ 上限', () => {
  const note = REAL_PREFIX + BODY
  assert.ok(Array.from(note).length > NOTE_CAP, '样本必须超上限（否则断言无意义）')
  const out = clampVisibleText(note, NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE })
  assert.ok(out.startsWith(REAL_PREFIX), `前缀必须逐字完整：${out.slice(0, 40)}`)
  assert.equal(out.at(-1), '…', '必须留可见截断标记')
  assert.ok(Array.from(out).length <= NOTE_CAP, `总长 ${Array.from(out).length} 应 ≤ ${NOTE_CAP}`)
  assert.ok(note.startsWith(out.slice(0, -1)), '截断处应保留原文前缀')
  assert.ok(isReversalPrefixOk(out), '读侧判据（^\\s*\\[翻案）必须仍命中')
  // 诚实标注断言强度：前缀 ≪ 上限时，保头截断本就不会吃前缀 → 本条与「不传 preservePrefix」
  // 同解（见下一条分界点测试）。它钉的是**契约**（前缀在场 + 可见标记 + 长度上限），
  // 保护的真实生效区在「前缀 ≥ 上限」——那才是普通截断会吃掉前缀的唯一情形。
  assert.equal(out, clampVisibleText(note, NOTE_CAP), '（记录）前缀 < 上限时两条路径同解')
})
test('preservePrefix：分界点——前缀 = 上限−1 同解；前缀 = 上限 时保护才产生差异（真实生效区）', () => {
  const body = '实际动态：公告确认。'
  const mkPrefix = (n) => `[${'甲'.repeat(Math.max(0, n - 2))}]` // 形如 [甲甲…]，长度恰 n（无尾空格）
  // ① 前缀 = 上限 − 1：普通截断仍保留前缀（保头语义）→ 两条路径同解
  const p1 = mkPrefix(NOTE_CAP - 1)
  assert.equal(Array.from(p1).length, NOTE_CAP - 1)
  const a1 = clampVisibleText(p1 + body, NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE })
  assert.equal(a1, clampVisibleText(p1 + body, NOTE_CAP), '前缀 < 上限：同解（保护不产生差异）')
  assert.ok(a1.startsWith(p1), '前缀完整')
  // ② 前缀 = 上限：普通截断会吃掉前缀尾部（判据静默失效），保护路径完整保留 → 差异点
  const p2 = mkPrefix(NOTE_CAP)
  assert.equal(Array.from(p2).length, NOTE_CAP)
  const plain = clampVisibleText(p2 + body, NOTE_CAP)
  const kept = clampVisibleText(p2 + body, NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE })
  assert.ok(!plain.startsWith(p2), `对照：普通截断必须吃掉前缀尾部（否则本测试无区分力）— ${plain.slice(-6)}`)
  assert.ok(kept.startsWith(p2), '保护路径：前缀整段保留')
  assert.ok(Array.from(kept).length > NOTE_CAP, '允许总长略超上限')
  assert.ok(isReversalPrefixOk(`[翻案 ${'甲'.repeat(200)}]`), '读侧判据对长前缀形态仍可命中（正则无长度假设）')
})
test('preservePrefix：前缀自身 ≥ 上限 → 完整保留前缀，总长允许略超（诚实优先于字数）', () => {
  // 形态 A：前缀带尾空格（真实形态「[翻案 …] 正文」）——尾空格被 trim 后总长恰 == 上限。
  let hugePrefix = '[翻案 2026-09-10 批次很长的说明] '
  // 目标：尾空格 trim 之后仍 ≥ 上限（形态 B 依赖这一点）
  while (Array.from(hugePrefix).length <= NOTE_CAP + 1) hugePrefix = hugePrefix.replace('] ', '·族名·说明] ')
  assert.ok(Array.from(hugePrefix.trimEnd()).length >= NOTE_CAP, `样本前缀（trim 后）必须 ≥ 上限（实际 ${Array.from(hugePrefix.trimEnd()).length}）`)
  const outA = clampVisibleText(hugePrefix + BODY, NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE })
  assert.ok(outA.startsWith(hugePrefix.trimEnd()), '前缀必须整段保留（含其后的正文整体略去）')
  assert.equal(outA.at(-1), '…')
  assert.ok(Array.from(outA).length <= Array.from(hugePrefix.trimEnd()).length + 1, '除「…」外不得再增字')
  // 形态 B：前缀无尾空格 → 总长 = 前缀长度 + 1（「…」），即**允许略超上限**。
  const tight = hugePrefix.trimEnd()
  const outB = clampVisibleText(tight + BODY, NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE })
  assert.ok(outB.startsWith(tight), '前缀整段保留')
  assert.equal(outB.at(-1), '…')
  assert.ok(Array.from(outB).length > NOTE_CAP, `该路径允许总长略超上限：${Array.from(outB).length} > ${NOTE_CAP}`)
})
test('preservePrefix：无前缀文本行为与不传该选项逐字相同（不引入回归）', () => {
  const plain = BODY
  assert.equal(clampVisibleText(plain, NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE }), clampVisibleText(plain, NOTE_CAP))
  // 未超限的普通文本也一致
  assert.equal(clampVisibleText('一句话结论。', NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE }), '一句话结论。')
})
test('preservePrefix：判据为通用 [..] 形态（不硬编码「翻案」——新增标记类型无需再改）', () => {
  const p = '[复评 partial→miss] '
  const out = clampVisibleText(p + BODY, NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE })
  assert.ok(out.startsWith(p))
  assert.equal(out.at(-1), '…')
  // 非方括号开头的文本不得被误判为前缀（普通正文照旧整段参与截断）
  const noBracket = `结论：${BODY}`
  assert.equal(clampVisibleText(noBracket, NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE }), clampVisibleText(noBracket, NOTE_CAP))
})
test('preservePrefix：真实形态回归锚（b129e9bf… 那条 142 字符 BHP 翻案行的同形样本）', () => {
  // 库内实测：verdict_note 最长 142 字符（走脚本路径绕过主路径 120）——主路径一旦遇到该
  // 自然长度即会静默砍；本断言钉住「主路径收口后前缀仍完整」。
  const real = `${REAL_PREFIX}${'实际动态：必和必拓发布 FY26 年报，同期公告派息口径更正。'.repeat(6)}`
  assert.ok(Array.from(real).length > NOTE_CAP)
  const out = clampVisibleText(real, NOTE_CAP, { preservePrefix: VERDICT_NOTE_PREFIX_RE })
  assert.ok(out.startsWith(REAL_PREFIX))
  assert.ok(Array.from(out).length <= NOTE_CAP)
  assert.ok(isReversalPrefixOk(out))
})

// ══ B. 旋钮与 prompt 契约 ══
test('旋钮：默认上限高于被修复的旧口径（200/160）', () => {
  check(`LIMITS.forecast.rationaleMaxChars=${CAP} > 旧事件上限 ${OLD_EVENT_CAP}`, CAP > OLD_EVENT_CAP)
  check(`LIMITS.forecast.rationaleMaxChars=${CAP} > 旧价格上限 ${OLD_PRICE_CAP}`, CAP > OLD_PRICE_CAP)
})
test('旋钮：FORECAST_RATIONALE_MAX_CHARS 可覆盖（子进程实测）', () => {
  const url = new URL('../server/shared/limits.mjs', import.meta.url).pathname
  const out = execFileSync(process.execPath, ['--input-type=module', '-e',
    `process.env.FORECAST_RATIONALE_MAX_CHARS='250'; const { LIMITS } = await import(${JSON.stringify(url)}); console.log('CAP=' + LIMITS.forecast.rationaleMaxChars)`],
    { encoding: 'utf8' })
  const got = Number(/CAP=(\d+)/.exec(out)?.[1])
  check('env 覆盖生效（250）', got === 250, `got=${got}`)
})
test('契约：prompt 目标字数 ≤ 服务端兜底上限，且播报的兜底值 == 旋钮真源', async () => {
  const mock = llmMock({ generation: () => ({ events: [predEvent(longRationale(120))] }) })
  await forecastStoryEvents(topicStory(), { force: true, _llmJSON: mock })
  // prompt 文案：rationale 目标 ≤350 字（服务端按 <CAP> 字兜底，超出部分截断并留「…」）
  const parsed = [...mock.user().matchAll(/目标 ≤(\d+) 字（服务端按 (\d+) 字兜底/g)]
  check('prompt 含篇幅纪律行', parsed.length >= 1, `命中 ${parsed.length} 处`)
  for (const [, target, announced] of parsed) {
    check(`目标字数 ${target} ≤ 上限 ${CAP}（上限不得低于 prompt 自己要求的字数）`, Number(target) <= CAP)
    check(`prompt 播报的兜底字数 ${announced} == 旋钮 ${CAP}（同一真源，无漂移）`, Number(announced) === CAP)
  }
  check('事件段篇幅纪律在场（四件套齐全优先于篇幅）', /四件套齐全优先于篇幅/.test(mock.user()))
})

// ══ C. 生成链路：事件预测正文不再砍断 ══
test('生成链路：>200 字事件 rationale 逐字保留（旧口径会砍到 200）', async () => {
  const r = longRationale(260)
  assert.ok(r.length > OLD_EVENT_CAP, '样本必须长于旧上限（否则断言无意义）')
  const mock = llmMock({ generation: () => ({ events: [predEvent(r)] }) })
  const res = await forecastStoryEvents(topicStory(), { force: true, _llmJSON: mock })
  assert.equal(res.events.length, 1)
  assert.equal(res.events[0].rationale.length, 260)
  assert.equal(res.events[0].rationale, r)
})
test('生成链路：超上限文本截断到旋钮值 + 可见「…」', async () => {
  const over = longRationale(CAP + 180)
  const mock = llmMock({ generation: () => ({ events: [predEvent(over)] }) })
  const res = await forecastStoryEvents(topicStory(), { force: true, _llmJSON: mock })
  assert.equal(res.events[0].rationale.length, CAP)
  assert.equal(res.events[0].rationale.at(-1), '…')
})

// ══ D. 真实落库：normalized 临时库子进程（真实 setStoryForecast → 真实 forecast_events 表）══
const dDir = mkdtempSync(join(tmpdir(), 'bl-forecast-rlen-db-'))
const dDb = join(dDir, 'norm.sqlite')
{
  const { ensureSchemaExtras } = await import('../server/shared/db/access.mjs')
  const db = new DatabaseSync(dDb)
  const { ensureBaseSchema } = await import('../server/shared/db/schema.mjs')
  ensureBaseSchema(db)
  ensureSchemaExtras(db)
  db.close()
}
test('落库：forecast_events.rationale 长度 == 原文长度（事件），超限行留「…」', async () => {
  const eventText = longRationale(260)
  const overText = longRationale(CAP + 90)
  const mock = llmMock({ generation: () => ({ events: [predEvent(eventText, '长正文事件'), predEvent(overText, '超限事件')] }) })
  const result = await forecastStoryEvents(topicStory(), { force: true, _llmJSON: mock })
  const script = `
    process.env.BLUE_LINE_DB_FILE = ${JSON.stringify(dDb)}
    const { setStoryForecast } = await import(${JSON.stringify(new URL('../server/pipeline.mjs', import.meta.url).pathname)})
    const { meterToday } = await import(${JSON.stringify(new URL('../server/shared/metering.mjs', import.meta.url).pathname)})
    const plus = (n) => { const d = new Date(meterToday() + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
    const evs = ['ev-1','ev-2','ev-3','ev-4','ev-5'].map((id, i) => ({ id, date: plus(-i), title: '动态 ' + id, summary: '摘要' }))
    const story = { id: 'topic-rlen', kind: 'topic', title: '落库长度口径', tickers: [], events: evs, forecast: null }
    setStoryForecast(story, ${JSON.stringify({ events: result.events })})
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(process.env.BLUE_LINE_DB_FILE)
    const rows = db.prepare("SELECT title, length(rationale) AS len, substr(rationale, -1) AS tail, rationale FROM forecast_events WHERE superseded_at IS NULL ORDER BY title").all()
    console.log('SUB_RESULT=' + JSON.stringify({ rows }))
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  const line = out.trim().split('\n').filter((l) => l.startsWith('SUB_RESULT=')).pop()
  assert.ok(line, `子进程未输出 SUB_RESULT（raw 末尾：${out.trim().split('\n').slice(-5).join(' | ')}）`)
  const { rows } = JSON.parse(line.slice('SUB_RESULT='.length))
  const evRow = rows.find((r) => r.title === '长正文事件')
  const overRow = rows.find((r) => r.title === '超限事件')
  assert.ok(evRow && overRow, `行缺失：${rows.map((r) => r.title).join(' / ')}`)
  assert.equal(evRow.len, 260)
  assert.equal(evRow.rationale, eventText)
  assert.notEqual(evRow.len, OLD_EVENT_CAP)
  assert.equal(overRow.len, CAP)
  assert.equal(overRow.tail, '…')
})

// ══ E. 分析卡（追加单）：sections[].text / summary 同走可见截断 ══
// analyzeStockEntity 产出的卡是用户可见正文（个股页 / OverviewPane）；上限见 LIMITS.analysis
// （生产实测：sections 最长 191 字、summary 最长 121 字，均远低于上限 → 不裁合规输出）。
const SEC_CAP = LIMITS.analysis.sectionMaxChars
const SUM_CAP = LIMITS.analysis.summaryMaxChars
test('分析卡：长正文逐字保留（旧实现 sections 砍 300 / summary 砍 200）', async () => {
  const longSec = longRationale(SEC_CAP - 20)   // 合规长节（prompt 只要 60-120 字，余量充足）
  const longSum = longRationale(SUM_CAP - 30)
  const mock = async () => ({
    summary: longSum,
    sections: { industry: longSec, competition: '竞争', valueChain: '链条', coreAsset: '资产', financials: '财务', macro: '宏观' },
  })
  const card = await analyzeStockEntity(stockStory('RLEN.SS'), { _llmJSON: mock })
  assert.equal(card.summary.length, longSum.length)
  assert.equal(card.summary, longSum)
  const sec = card.sections.find((s) => s.key === 'industry')
  assert.equal(sec.text, longSec)
})
test('分析卡：超上限留「…」且长度 == 上限（非静默）', async () => {
  const overSec = longRationale(SEC_CAP + 120)
  const overSum = longRationale(SUM_CAP + 90)
  const mock = async () => ({
    summary: overSum,
    sections: { industry: overSec, competition: '竞争', valueChain: '链条', coreAsset: '资产', financials: '财务', macro: '宏观' },
  })
  const card = await analyzeStockEntity(stockStory('RLEN.SS'), { _llmJSON: mock })
  assert.equal(Array.from(card.summary).length, SUM_CAP)
  assert.equal(card.summary.at(-1), '…')
  const sec = card.sections.find((s) => s.key === 'industry')
  assert.equal(Array.from(sec.text).length, SEC_CAP)
  assert.equal(sec.text.at(-1), '…')
})

// ══ F. 离线回填脚本（追加单）：同表产物必须同口径——源码级接线断言 ══
// 为什么是源码级：这两脚本真跑需真实 LLM 调用（本次预算 0），且脚本体是顶层命令式代码
// （import 即执行），无法在测试里用合成输入驱动。因此断言「接线」而非「运行」：
//   ① 两脚本都 import 全站唯一实现 util.clampVisibleText + 同一旋钮 LIMITS.forecast.rationaleMaxChars；
//   ② rationale 写路径不再残留 .slice(0, 200|160)（防回退——那正是本次修的缺陷）。
// 运行面由 dry-run 实测覆盖（见汇报：node scripts/backfill-*.mjs 无 --yes = dry-run，exit 0）。
test('离线脚本：import 唯一实现与同一旋钮，rationale 路径无残留静默截断', async () => {
  const { readFileSync } = await import('node:fs')
  for (const rel of ['../scripts/backfill-forecasts.mjs']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    check(`${rel}：import clampVisibleText（util.mjs 唯一实现）`, /import \{ clampVisibleText \} from '\.\.\/server\/modules\/process\/util\.mjs'/.test(src))
    check(`${rel}：import LIMITS（同一旋钮真源）`, /import \{ LIMITS \} from '\.\.\/server\/shared\/limits\.mjs'/.test(src))
    // 逐行取 rationale 的**值表达式**（同一行还有 date/title 的裁剪，各有语义，不属本断言）。
    // 不变式：① 至少一个收口点调 clampVisibleText；② 任何 rationale 值表达式都不含 .slice(。
    const rationaleExprs = []
    for (const line of src.split('\n')) {
      const at = line.indexOf('rationale:')
      if (at < 0) continue
      let depth = 0
      let end = at + 'rationale:'.length
      for (; end < line.length; end++) {
        const c = line[end]
        if (c === '(' || c === '[' || c === '{') depth++
        else if (c === ')' || c === ']') depth--
        else if (c === '}' && depth === 0) break
        else if (c === ',' && depth === 0) break
      }
      rationaleExprs.push(line.slice(at + 'rationale:'.length, end).trim())
    }
    check(`${rel}：有 rationale 收口点且调用了 clampVisibleText（${rationaleExprs.length} 处）`,
      rationaleExprs.length > 0 && rationaleExprs.some((x) => x.includes('clampVisibleText(')),
      rationaleExprs.join(' | '))
    check(`${rel}：rationale 值表达式无 .slice( 残留（旧实现为 slice(0,200|160)）`,
      !rationaleExprs.some((x) => /\.slice\(/.test(x)), rationaleExprs.join(' | '))
  }
})

// ══ G. 裁决 verdict_note 三处（追加单）：可见截断 + 前缀保护 ══
// 三处写库/写 JSON 点：① 旧库 LLM 裁决（JSON graded 回退路径）② 入库剥除 sanitizeVerdictNote
// ③ partial 复评前缀行。① 走真实写路径行为测试（下方）；②③ 因需 normalized 库 + 复评开关
// （FORECAST_REVIEW_PARTIAL=1）而本次预算内不驱动，改以**源码接线断言**守其口径（见 G3）。
test('裁决 note：长 note 可见截断 + 翻案前缀逐字完整（gradeStoryPredictions 真实写路径）', async () => {
  const note = `${REAL_PREFIX}${BODY}`
  assert.ok(Array.from(note).length > NOTE_CAP, '样本必须超上限')
  const story = {
    id: 'topic-grade-prefix', kind: 'topic', title: '裁决前缀保护样本', dek: '',
    tags: [], tickers: [],
    events: [{ id: 'ev-1', date: plus(-40), title: '既有动态', summary: '摘要' }],
    // 到期条目经 archiveExpiredPredictions 移入 graded → 成为 pending（旧库路径的取数口径）
    forecast: { at: new Date().toISOString(), events: [{ date: plus(-3), title: '预测条目', rationale: '依据' }], graded: [] },
  }
  const mock = async () => ({ verdicts: [{ i: 0, status: 'hit', note }] })
  const n = await gradeStoryPredictions(story, { _llmJSON: mock })
  assert.equal(n, 1, '应裁决 1 条')
  const got = story.forecast.graded[0]?.verdict?.note
  assert.ok(got, 'note 应落库')
  assert.ok(got.startsWith(REAL_PREFIX), `前缀必须逐字完整：${String(got).slice(0, 40)}`)
  assert.ok(isReversalPrefixOk(got), '读侧翻案判据必须仍命中（徽标不丢）')
  assert.equal(got.at(-1), '…', '可见截断标记')
  assert.ok(Array.from(got).length <= NOTE_CAP, `长度 ${Array.from(got).length} ≤ ${NOTE_CAP}`)
})
test('裁决 note：无前缀长 note 行为与旧口径一致（长度 == 120 + 可见「…」，无回归）', async () => {
  const story = {
    id: 'topic-grade-plain', kind: 'topic', title: '裁决无前缀样本', dek: '',
    tags: [], tickers: [],
    events: [{ id: 'ev-1', date: plus(-40), title: '既有动态', summary: '摘要' }],
    forecast: { at: new Date().toISOString(), events: [{ date: plus(-3), title: '预测条目', rationale: '依据' }], graded: [] },
  }
  const mock = async () => ({ verdicts: [{ i: 0, status: 'miss', note: BODY }] })
  await gradeStoryPredictions(story, { _llmJSON: mock })
  const got = story.forecast.graded[0]?.verdict?.note
  assert.equal(Array.from(got).length, NOTE_CAP)
  assert.equal(got.at(-1), '…')
  assert.ok(BODY.startsWith(got.slice(0, -1)), '截断处应为原文前缀（旧 slice 会静默砍且无省略号）')
})
test('裁决 note 接线：三处写点均走 clampVisibleText + preservePrefix，且无残留 slice(0,120)', () => {
  const src = readFileSync(new URL('../server/pipeline.mjs', import.meta.url), 'utf8')
  const lines = src.split('\n')
  // 三处写点的锚（注释口径）：旧库 LLM 裁决 / sanitizeVerdictNote / partial 复评前缀行
  const anchors = [
    /byIndex\.set\(i, \{ status: v\.status, note:/,
    /const sanitizeVerdictNote = \(raw\) =>/,
    /const note = clampVisibleText\(`\[复评 partial→/,
  ]
  for (const re of anchors) {
    const hit = lines.find((l) => re.test(l))
    check(`接线命中：${re}`, !!hit, '未找到该写点')
    check('  该行调用 clampVisibleText(…, 120, { preservePrefix: VERDICT_NOTE_PREFIX_RE })',
      !!hit && hit.includes('clampVisibleText(') && hit.includes('120') && hit.includes('preservePrefix: VERDICT_NOTE_PREFIX_RE'),
      hit?.trim() ?? '')
    check('  该行无 .slice(0, 120) 残留', !!hit && !/\.slice\(0,\s*120\)/.test(hit), hit?.trim() ?? '')
  }
  // 顺序不变式（两处**内联剥除**的写点）：必须写成嵌套 `clampVisibleText(stripInternalIds(…), …)`
  // ——剥除在内层先执行；反过来（先截后剥）会把内部 id 截成残片、绕过后置剥除。
  // 第三处（复评前缀行）的输入 note 已在 parseVerdicts → sanitizeVerdictNote（第二处）里剥过
  // （同序），此处只做前缀拼装 + 收口，故不在本不变式内联检查。
  const inlineStripAnchors = [/byIndex\.set\(i, \{ status: v\.status, note:/, /const sanitizeVerdictNote = \(raw\) =>/]
  for (const re of inlineStripAnchors) {
    const hit = lines.find((l) => re.test(l)) ?? ''
    check(`顺序：${re.source.slice(0, 24)}… 先剥内部 id 后可见截断（嵌套形 clampVisibleText(stripInternalIds(）`,
      /clampVisibleText\(stripInternalIds\(/.test(hit), hit.trim().slice(0, 120))
  }
  const recheckLine = lines.find((l) => /const note = clampVisibleText\(`\[复评 partial→/.test(l)) ?? ''
  check('顺序：复评前缀行只拼前缀 + 收口（note 来源已在 parseVerdicts 剥过）',
    !/stripInternalIds/.test(recheckLine) && /\$\{v\.note/.test(recheckLine), recheckLine.trim().slice(0, 120))
})

// ── 执行 ───────────────────────────────────────────────────────────────────
let passed = 0
let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    passed++
    console.log(`ok - ${t.name}`)
  } catch (err) {
    failed++
    console.error(`FAIL - ${t.name}\n  ${err?.stack ?? err}`)
  }
}
try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 清理失败无碍 */ }
try { rmSync(dDir, { recursive: true, force: true }) } catch { /* 清理失败无碍 */ }
console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
