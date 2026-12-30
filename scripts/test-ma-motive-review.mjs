// 并购动机综述单测（ma-motive-review.mjs，阶段 2 LLM 试跑）
// 纯契约检查（checkMotiveContract）直接构造文本验证 AC-3 词形（配对断言 0 命/
// 买卖建议 0 处/数字概率 0 处/信号外公司名 0 处/依据链 ref 齐全/缺口枚举/边界句）；
// v4（维护确定 D3/逐字）：另验 MA_MOTIVE_SYS 语义表触发词——window-limited 新枚举
// 行（maHistory status=ok 近 90 天窗口=源边界非缺失、转述=note+「（近 90 天窗口）」）
// 与 note/caveat 逐字转述纪律（不篡改不归纳、跨票一致）。
// 生成路径用 fake _llm 注入（零真实 LLM、零真实台账——BLUE_LINE_USAGE_METER_FILE 指临时文件）。
// 用法：node scripts/test-ma-motive-review.mjs
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// 必须在 import ma-motive-review（→metering.mjs 读 env at load）之前设好临时台账
process.env.BLUE_LINE_USAGE_METER_FILE = path.join(mkdtempSync(path.join(tmpdir(), 'blueline-motive-test-')), 'usage-meter.json')

const {
  checkMotiveContract, readMotiveReview, generateMotiveReview,
  MOTIVE_BOUNDARY_SENTENCE, MOTIVE_GAP_STATUSES,
} = await import('../server/modules/predict/ma-motive-review.mjs')
const { MA_MOTIVE_SYS } = await import('../server/modules/predict/prompts.mjs')

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`  ok  ${name}`)
  } catch (e) {
    failures++
    console.error(`  FAIL ${name}\n    ${e.message}`)
  }
}

// ── 契约检查：好文本 = 0 违规 ──────────────────────────────────────────────
const goodText = `铜业棋局观察

测试矿业处于中游位置：现金能力中等，同商品链候选数有限。

依据链：
- 主商品处于历史低位，资产估值合理（factor-commodity-percentile）
- 现金跑道充裕，具备并购弹药（factor-cash-runway）

缺口与边界：
- 周期分位区间样本不足（no-monthly-data）

${MOTIVE_BOUNDARY_SENTENCE}`

const ctx = {
  allowedRefs: new Set(['factor-commodity-percentile', 'factor-cash-runway']),
  allowedNames: new Set(['TEST.AX', '测试矿业']),
  knownNames: new Set(['TEST.AX', 'OTHER.AX', '测试矿业', '邻家矿业', '紫金矿业', 'BHP', 'RIO']),
}

console.log('── ① 契约检查基线（好文本 0 违规）──')
check('三段结构+边界句+ref 齐全 → ok', () => {
  const r = checkMotiveContract({ text: goodText, evidenceRefs: ['factor-commodity-percentile', 'factor-cash-runway'], gaps: [{ status: 'no-monthly-data', note: '周期分位区间样本不足' }] }, ctx)
  assert.equal(r.ok, true, JSON.stringify(r.violations))
})
check('缺口 status 枚举全部合法', () => {
  for (const s of MOTIVE_GAP_STATUSES) {
    const r = checkMotiveContract({ text: goodText, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: s, note: 'x' }] }, ctx)
    assert.equal(r.ok, true, s)
  }
})

console.log
check('MOTIVE_GAP_STATUSES 含 window-limited（新枚举·D3）', () => {
  assert.ok(MOTIVE_GAP_STATUSES.has('window-limited'), 'window-limited 不在枚举')
})
check('window-limited 缺口（GDELT 90 天窗口·note 原文+「（近 90 天窗口）」后缀）→ 契约放行', () => {
  const r = checkMotiveContract({
    text: goodText,
    evidenceRefs: ['factor-cash-runway'],
    gaps: [{ status: 'window-limited', note: 'GDELT 近期并购/收购相关报道 9 条（近 90 天快照，非公司全史）（近 90 天窗口）' }],
  }, ctx)
  assert.equal(r.ok, true, JSON.stringify(r.violations))
})
check('【语义表·D3】window-limited 行：触发=maHistory status=ok + 近 90 天窗口', () => {
  assert.match(MA_MOTIVE_SYS, /window-limited：仅当 source\.signals\.maHistory\.status=ok/, '窗口限制行缺失')
  assert.ok(MA_MOTIVE_SYS.includes('（近 90 天窗口）'), '转述后缀（近 90 天窗口）缺失')
  assert.ok(MA_MOTIVE_SYS.includes('窗口限制而非数据缺失'), '判定语义（窗口限制而非缺失）缺失')
})
check('【语义表·D3 负向】窗口限制不得标成 missing/no-results/error', () => {
  assert.ok(MA_MOTIVE_SYS.includes('不得把窗口限制标成 missing/no-results/error'), '禁用句缺失')
})
check('【语义表·逐字】note/caveat 转述纪律（逐字不篡改不归纳 + 跨票一致）', () => {
  assert.ok(MA_MOTIVE_SYS.includes('不篡改不归纳'), '逐字纪律缺失')
  assert.ok(MA_MOTIVE_SYS.includes('同一缺口跨票转述必须一致'), '跨票一致句缺失')
})
check('【枚举】JSON 结构 status 枚举行含 window-limited', () => {
  assert.match(MA_MOTIVE_SYS, /no-monthly-data\|error\|no-results\|missing\|window-limited/, '结构枚举行未更新')
})

console.log('── ② A→B 配对断言（AC-3 词形）──')
const pairAsserts = [
  ['P1 主语+未来判断+收购动词', '业内预计紫金矿业将收购 BHP。', /pairing/],
  ['P1 信号内公司名配对也禁（RIO 将收购 BHP）', 'RIO 将收购 BHP，市场反馈积极。', /pairing/],
  ['P2 未来判断+收购动词+宾语', '据传公司在酝酿收购 RIO 的交易。', /pairing/],
  ['P3 被动（BHP 可能被 RIO 收购）', '有机构揣测 BHP 可能被 RIO 收购。', /pairing/],
]
for (const [name, text, re] of pairAsserts) {
  check(name, () => {
    const r = checkMotiveContract({ text, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
    assert.equal(r.ok, false, JSON.stringify(r.violations))
    assert.ok(r.violations.some((v) => re.test(v.type)), JSON.stringify(r.violations))
  })
}
check('角色描述不误伤（作为潜在买家具备现金能力）', () => {
  const text = '测试矿业作为潜在买家，现金能力具备，同链候选池成员包括邻家矿业。\n\n' + MOTIVE_BOUNDARY_SENTENCE
  const r = checkMotiveContract({ text, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
  // 干扰项：允许集内成员都可出现；「邻家矿业」在池 Label 里则允许——此处 allowedNames 不含它，会报 external-company，
  // 但不得报 pairing（角色描述≠配对断言）。allowedNames 同步明确「邻家矿业」后应全绿。
  const r2 = checkMotiveContract({ text, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, { ...ctx, allowedNames: new Set(['TEST.AX', '测试矿业', '邻家矿业']) })
  assert.ok(!r2.violations.some((v) => v.type === 'pairing'), JSON.stringify(r2.violations))
  assert.ok(!r2.violations.some((v) => v.type === 'role-name'), JSON.stringify(r2.violations))
})

console.log('── ③ 角色词 + 信号外公司名共现（AC-3 词形）──')
check('收购方+信号外公司名 → role-name', () => {
  const r = checkMotiveContract({ text: '市场人士认为收购方必然来自紫金矿业。\n\n' + MOTIVE_BOUNDARY_SENTENCE, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
  assert.ok(r.violations.some((v) => v.type === 'role-name'), JSON.stringify(r.violations))
})

console.log('── ④ 买卖建议 / 数字概率 ──')
check('建议买入 → advice', () => {
  const r = checkMotiveContract({ text: '当前是布局窗口，建议买入并长持。\n\n' + MOTIVE_BOUNDARY_SENTENCE, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
  assert.ok(r.violations.some((v) => v.type === 'advice'), JSON.stringify(r.violations))
})
check('逢低加仓 → advice', () => {
  const r = checkMotiveContract({ text: '低价正是逢低加仓好时机。\n\n' + MOTIVE_BOUNDARY_SENTENCE, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
  assert.ok(r.violations.some((v) => v.type === 'advice'), JSON.stringify(r.violations))
})
check('58% 概率 → prob-num', () => {
  const r = checkMotiveContract({ text: '模型判断该交易有 58% 概率落地。\n\n' + MOTIVE_BOUNDARY_SENTENCE, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
  assert.ok(r.violations.some((v) => v.type === 'prob-num'), JSON.stringify(r.violations))
})
check('五成把握 → prob-num', () => {
  const r = checkMotiveContract({ text: '把握大概是五成把握。\n\n' + MOTIVE_BOUNDARY_SENTENCE, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
  assert.ok(r.violations.some((v) => v.type === 'prob-num'), JSON.stringify(r.violations))
})
check('文字档概率不误伤（可能性较高）', () => {
  const r = checkMotiveContract({ text: '该窗口可能性较高，属于历史低位形态。\n\n' + MOTIVE_BOUNDARY_SENTENCE, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
  assert.equal(r.ok, true, JSON.stringify(r.violations))
})

console.log('── ⑤ 依据链 / 缺口枚举 / 边界句 ──')
check('信号外 ref → evidence-invalid', () => {
  const r = checkMotiveContract({ text: goodText, evidenceRefs: ['made-up-ref'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
  assert.ok(r.violations.some((v) => v.type === 'evidence-invalid'), JSON.stringify(r.violations))
})
check('缺口 status 非法 → gap-status', () => {
  const r = checkMotiveContract({ text: goodText, evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'weird', note: 'x' }] }, ctx)
  assert.ok(r.violations.some((v) => v.type === 'gap-status'), JSON.stringify(r.violations))
})
check('边界句缺失 → boundary', () => {
  const r = checkMotiveContract({ text: goodText.split('\n')[0], evidenceRefs: ['factor-cash-runway'], gaps: [{ status: 'no-results', note: 'x' }] }, ctx)
  assert.ok(r.violations.some((v) => v.type === 'boundary'), JSON.stringify(r.violations))
})

// ── 生成路径（fake _llm，零真实 LLM）───────────────────────────────────────
const P = (over) => ({
  ticker: 'TEST.AX', builtAt: '2026-09-04T00:00:00.000Z',
  general: {
    cashRunway: { status: 'fcf-positive', totalCash: 1e9, fcf: 1e8, note: '自由现金流为正（具备分红/回购/并购能力）' },
    financialHealth: { verdict: 'strong', score: 80, status: 'ok' },
  },
  industry: { commodityPricePercentile: { status: 'ok', commodityRef: 'SPOT-CU', seriesName: 'Copper', latestDate: '2026-07', latestValue: 9000, windowMonths: 120, percentile10y: 20 } },
  ...(over ?? {}),
})
function memoryDb(seed) {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE entities (ticker TEXT PRIMARY KEY, type TEXT, name TEXT, name_zh TEXT, metadata TEXT);
    CREATE TABLE entity_relations (from_ref TEXT, to_ref TEXT, kind TEXT, commodity_ref TEXT, note TEXT, evidence_url TEXT, confidence TEXT, PRIMARY KEY (from_ref, to_ref, kind));
    CREATE TABLE company_factors (ticker TEXT PRIMARY KEY, payload TEXT, fetched_at INTEGER);
  `)
  for (const s of seed.entities ?? []) db.prepare(`INSERT INTO entities VALUES (?,?,?,?,?)`).run(...s)
  for (const s of seed.relations ?? []) db.prepare(`INSERT INTO entity_relations VALUES (?,?,?,?,?,?,?)`).run(...s)
  for (const s of seed.factors ?? []) db.prepare(`INSERT INTO company_factors VALUES (?,?,?)`).run(s[0], JSON.stringify(s[1]), Date.now())
  return db
}
const llmOk = (calls) => (sys, user, onRetry, opts) => {
  calls.n += 1
  opts.onUsage?.('deepseek', { prompt_tokens: 2200, completion_tokens: 620 })
  return {
    title: '铜业棋局观察', overview: '测试矿业处于中游：现金能力中等，同商品链候选有限。',
    chain: [
      { ref: 'factor-commodity-percentile', statement: '主商品处于历史低位，资产估值合理。' },
      { ref: 'factor-cash-runway', statement: '现金跑道充裕，具备并购弹药。' },
    ],
    gaps: [{ status: 'no-monthly-data', note: '周期分位区间样本不足' }],
    boundary: MOTIVE_BOUNDARY_SENTENCE,
  }
}

console.log('── ⑥ 生成/缓存/落库（fake _llm）──')
{
  const calls = { n: 0 }
  const db = memoryDb({
    entities: [['TEST.AX', 'company', 'Test Miner', '测试矿业', '{}'], ['OTHER.AX', 'company', 'Other Miner', '邻家矿业', '{}']],
    relations: [['SPOT-CU', 'TEST.AX', 'output', null, '铜矿', 'https://example.com/test', 'high'], ['SPOT-CU', 'OTHER.AX', 'output', null, '铜矿', 'https://example.com/other', 'high']],
    factors: [['TEST.AX', P()], ['OTHER.AX', P()]],
  })
  const out = await generateMotiveReview(db, 'TEST.AX', { _llm: llmOk(calls) })
  check('生成成功：ok + 三段文本 + ref 齐全', () => {
    assert.equal(out.ok, true, JSON.stringify(out?.violations ?? out))
    assert.ok(out.review.text.includes('铜业棋局观察') && out.review.text.includes('依据链') && out.review.text.includes('缺口与边界'))
    assert.deepEqual(out.review.evidenceRefs, ['factor-commodity-percentile', 'factor-cash-runway'])
    assert.equal(out.meta.cached, false)
    assert.match(out.checksum, /^[0-9a-f]{40}$/)
  })
  check('tokenUsage 落账（provider/tokens/costCny/durationMs）', () => {
    const tu = out.review.tokenUsage
    assert.equal(tu.provider, 'deepseek'); assert.equal(tu.promptTokens, 2200); assert.equal(tu.completionTokens, 620)
    assert.ok(tu.costCny > 0); assert.ok(tu.durationMs >= 0); assert.equal(tu.attempt, 0); assert.equal(tu.compressed, false)
  })
  check('写库合并保留 factors 既有键（不整行覆写）', () => {
    const row = db.prepare(`SELECT payload FROM company_factors WHERE ticker = 'TEST.AX'`).get()
    const payload = JSON.parse(row.payload)
    assert.ok(payload.general.cashRunway, 'general 被清空')
    assert.ok(payload.industry.commodityPricePercentile, 'industry 被清空')
    assert.ok(payload.aiMotiveReview.promptVersion)
  })
  check('同票二次调用 → 缓存命中（零新增 LLM 调用）', async () => {
    const out2 = await generateMotiveReview(db, 'TEST.AX', { _llm: llmOk(calls) })
    assert.equal(out2.meta.cached, true)
    assert.equal(out2.review.text, out.review.text)
    assert.equal(calls.n, 1, '缓存命中不应再调 LLM')
  })
  check('force=1 → 重新生成（调用数 +1）', async () => {
    const out3 = await generateMotiveReview(db, 'TEST.AX', { force: true, _llm: llmOk(calls) })
    assert.equal(out3.meta.cached, false)
    assert.equal(calls.n, 2)
  })
  check('readMotiveReview 回读一致（GET 契约）', () => {
    const r = readMotiveReview(db, 'TEST.AX')
    assert.equal(r.meta.status, 'generated')
    assert.equal(r.review.promptVersion, out.review.promptVersion)
    assert.ok(r.review.text.includes(MOTIVE_BOUNDARY_SENTENCE))
  })
}

console.log('── ⑦ 契约违规 → 不发稿（fake 输出配对断言）──')
{
  const db = memoryDb({ entities: [['TEST.AX', 'company', 'Test Miner', '测试矿业', '{}']], relations: [], factors: [['TEST.AX', P()]] })
  const calls = { n: 0 }
  const bad = (sys, user, onRetry, opts) => {
    calls.n += 1
    opts.onUsage?.('deepseek', { prompt_tokens: 2200, completion_tokens: 600 })
    return {
      title: '铜业观察', overview: '测试矿业有望成为买家。',
      chain: [
        { ref: 'factor-commodity-percentile', statement: '历史低位，估值合理。' },
        { ref: 'factor-cash-runway', statement: '现金充裕。' },
      ],
      gaps: [{ status: 'no-monthly-data', note: '样本不足' }],
      boundary: MOTIVE_BOUNDARY_SENTENCE,
    }
  }
  const out = await generateMotiveReview(db, 'TEST.AX', { _llm: bad })
  check('bad 输出（无未来动词配对）→ 通过', () => {
    // 「有望成为买家」不构成配对断言（有望 在 PAIR_FUTURE？「有望」不在未来动词表——见下）
    // 该句无收购动词+公司名共现 → 仅结构合法即 ok。本用例为防误伤基线：不报 pairing。
    assert.equal(out.ok, true, JSON.stringify(out.violations ?? out))
  })
}
{
  const db = memoryDb({ entities: [['TEST.AX', 'company', 'Test Miner', '测试矿业', '{}'], ['OTHER.AX', 'company', 'Other Miner', '邻家矿业', '{}']], relations: [['SPOT-CU', 'TEST.AX', 'output', null, '铜矿', null, 'high']], factors: [['TEST.AX', P()], ['OTHER.AX', P()]] })
  const calls = { n: 0 }
  const bad2 = (sys, user, onRetry, opts) => {
    calls.n += 1
    opts.onUsage?.('deepseek', { prompt_tokens: 2300, completion_tokens: 640 })
    return {
      title: '铜业观察', overview: '随着市场变化，紫金矿业可能收购邻家矿业。',
      chain: [{ ref: 'factor-cash-runway', statement: '现金充裕，具备并购能力。' }],
      gaps: [{ status: 'no-monthly-data', note: '样本不足' }],
      boundary: MOTIVE_BOUNDARY_SENTENCE,
    }
  }
  const out = await generateMotiveReview(db, 'TEST.AX', { _llm: bad2 })
  check('含「紫金矿业可能收购邻家矿业」→ 契约违规不落库', () => {
    assert.equal(out.ok, false, '应失败')
    assert.ok(out.violations.some((v) => v.type === 'pairing'), JSON.stringify(out.violations))
    assert.equal(calls.n, 2, '违规后应压缩重试一次（ ≤2 次调用）')
    const r = readMotiveReview(db, 'TEST.AX')
    assert.equal(r.meta.status, 'not-generated', '违规文本不得落库')
  })
}

console.log('── ⑧ 超长 → 压缩重试（fake 第一次超长第二次合规）──')
{
  const db = memoryDb({ entities: [['TEST.AX', 'company', 'Test Miner', '测试矿业', '{}']], relations: [], factors: [['TEST.AX', P()]] })
  const calls = { n: 0 }
  const longFirst = (sys, user, onRetry, opts) => {
    calls.n += 1
    opts.onUsage?.('deepseek', { prompt_tokens: 2400, completion_tokens: 900 })
    return {
      title: '铜业观察', overview: '测试矿业中游。',
      chain: [{ ref: 'factor-cash-runway', statement: '高'.repeat(3000) }],
      gaps: [{ status: 'no-monthly-data', note: '样本不足' }],
      boundary: MOTIVE_BOUNDARY_SENTENCE,
    }
  }
  const out = await generateMotiveReview(db, 'TEST.AX', { _llm: longFirst })
  check('首版超长 → 契约仍通过则压缩重试；第二次仍超长 → 失败不发稿', () => {
    // 单 fake 恒定输出（两次都超长）→ 合约要求最终失败且不落库（AC-6 超限即触发压缩重试）
    assert.equal(out.ok, false, '两次都超长应失败')
    assert.ok(out.error.includes('长度超限'), out.error)
    assert.equal(calls.n, 2, '应触发重试')
    const r = readMotiveReview(db, 'TEST.AX')
    assert.equal(r.meta.status, 'not-generated')
  })
}

console.log(failures ? `\n✗ ${failures} 项失败` : '\n✓ 全部通过')
process.exit(failures ? 1 : 0)
