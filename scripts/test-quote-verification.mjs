// scripts/test-quote-verification.mjs
// sourceQuote 原文级校验离线回归（R5 + R6，retrieval 岗）。
// 纯函数直测（normalizeQuoteText/quoteMatchScore/titleQuoteOverlap/isHighRiskActionEvent）
// + verifyEventQuotes 三态（verified / rejected / unchecked / missing + R6 标题闸
// titleGateRejected）——公告正文拉取经 fetchContent 依赖注入 mock，
// 零真实网络、零真实 LLM、零库写入。
//
// 覆盖场景：
//   1. 归一化子串命中（空白/标点差异）→ score 1
//   2. CJK bigram 宽松通过（个别措辞出入）→ ≥0.8
//   3. 英文词级宽松通过（个别词差异）→ ≥0.8
//   4. 完全无关正文 → <0.8（拒收前提）
//   5. 完整正文 + quote 检索不到 → 拒收（quote-unverifiable）
//   6. 截断正文 + quote 检索不到 → 降级保留（unchecked，尾部误杀防线）
//   7. 无正文路径（无 content/artCode）+ 标题即事实（quote≈标题）→ 降级保留（unchecked）
//   8. 东财公告 artCode 路径（注入 fetcher 命中）→ verified
//   9. 东财公告 fetcher 失败 → 降级保留（unchecked）
//  10. 缺 sourceQuote → 保留 + stats.missing
// 11. kept 事件上 sourceQuote 留用（归一 + 截断 ≤120 字后落库
//      不再「校验即删」；校验三态判定逐字未变）
// 12. 混合批量：kept+rejected 全量守恒 + 并发处理无漏
// R6 无正文源标题闸
//  13. 无正文源 + quote 与标题完全无关（普通事件）→ 拒收（titleGateRejected）
//  14. 无正文源 + 标题即事实（quote 与标题同指一事）→ 降级保留
//  15. 高风险动作类 + 无正文源 + 缺 quote → 拒收
//  16. 高风险动作类 + 无正文源 + quote 过闸 → 保留
//  17. 普通事件 + 无正文源 + 缺 quote → 过渡期保留（missing）
//  18. 高风险动作类 + 正文可得 + 缺 quote → 过渡期保留（不误收紧）
//  19. 跨脚本（中文标题 + 英文 quote）→ 保留不误杀

import { strict as assert } from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ── 环境必须在 import structuring.mjs 之前设好（其传递依赖 limits/state-store
//    在模块加载时读取环境；env.mjs 已有环境变量不覆盖，先设的值优先）──
const tmpDir = mkdtempSync(join(tmpdir(), 'bl-quote-verify-test-'))
process.env.BLUE_LINE_DB_FILE = join(tmpDir, 'unused.sqlite')

const { normalizeQuoteText, quoteMatchScore, titleQuoteOverlap, isHighRiskActionEvent, verifyEventQuotes } = await import('../server/modules/process/structuring.mjs')

let passed = 0
let failed = 0
const t = (name, fn) => {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL - ${name}: ${err.message}`)
  }
}

// ── 纯函数直测 ──────────────────────────────────────────────────────────────
t('normalizeQuoteText 去空白与标点', () => {
  assert.equal(normalizeQuoteText('  The company, announced: a "buyback" of $1.5B!  '), 'thecompanyannouncedabuybackof15b')
  assert.equal(normalizeQuoteText('  公司宣布：回购 10 亿元股份！  '), '公司宣布回购10亿元股份')
  assert.equal(normalizeQuoteText(null), '')
})

t('1. 归一化子串命中（空白/标点差异）→ score 1', () => {
  const q = 'The company announced a buyback of up to $1.5 billion.'
  const body = 'SINGAPORE — In a filing late Tuesday, the company announced a buyback of up to $1.5 billion, citing strong cash flow.'
  assert.equal(quoteMatchScore(q, body), 1)
})

t('2. CJK bigram 宽松通过（个别措辞出入）→ ≥0.8', () => {
  const q = '公司宣布股票回购计划'
  const body = '本公司宣布了股票回购计划，并于下周开始执行。'
  const s = quoteMatchScore(q, body)
  assert.ok(s >= 0.8, `score=${s}`)
  assert.ok(s < 1, '不应是精确子串')
})

t('3. 英文词级宽松通过（个别词差异）→ ≥0.8', () => {
  const q = 'The company announced a stock buyback program'
  const body = 'the company has announced a stock buyback programme for 2026'
  const s = quoteMatchScore(q, body)
  assert.ok(s >= 0.8, `score=${s}`)
  assert.ok(s < 1)
})

t('4. 完全无关正文 → <0.8', () => {
  const s = quoteMatchScore('公司宣布股票回购计划', '公司发布第三季度财报显示营收同比增长百分之十，净利润创新高。')
  assert.ok(s < 0.8, `score=${s}`)
})

t('quote 过短 / 正文缺失 → score 0', () => {
  assert.equal(quoteMatchScore('回购', '公司宣布回购'), 0) // 归一化后 <12 字符
  assert.equal(quoteMatchScore('公司宣布股票回购计划', ''), 0)
})

// ── verifyEventQuotes 三态 ──────────────────────────────────────────────────
const anchorOf = (a, e) => { e.__sourceArticle = a; return e } // 模拟 validateEventSourceAnchors 挂的临时字段

t('5. 完整正文 + quote 检索不到 → 拒收', async () => {
  const articles = [{ title: 'T1', content: '本公司发布财报，营收同比增长百分之十，净利润创历史新高。' }]
  const ev = anchorOf(articles[0], { title: '测试事件', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T1' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 0)
  assert.equal(res.rejected.length, 1)
  assert.equal(res.stats.rejected, 1)
  assert.match(res.rejected[0].reason, /未在锚文章正文中检索到/)
})

t('6. 截断正文 + quote 检索不到 → 降级保留（尾部误杀防线）', async () => {
  const articles = [{ title: 'T1', content: '本公司发布财报，营收同比增长百分之十。', contentTruncated: true }]
  const ev = anchorOf(articles[0], { title: '测试事件', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T1' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.unchecked, 1)
  assert.equal(res.kept[0].sourceQuote, '公司宣布回购10亿元股份') // 留用
})

t('7. 无正文路径（无 content/artCode）+ 标题即事实 → 降级保留', async () => {
  const articles = [{ title: 'T2', url: 'https://example.com/a' }]
  const ev = anchorOf(articles[0], { title: '公司宣布回购10亿元股份', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T2' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.unchecked, 1)
  assert.equal(res.kept[0].sourceQuote, '公司宣布回购10亿元股份') // 留用
})

t('8. 东财公告 artCode 路径（fetcher 命中）→ verified', async () => {
  const fetcher = async (art) => ({ ok: true, artCode: art, text: '公司宣布回购10亿元股份，用于注销。' })
  const articles = [{ title: 'T3', source: 'eastmoney-announcements', artCode: 'AN123456' }]
  const ev = anchorOf(articles[0], { title: '测试事件', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T3' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test', fetchContent: fetcher })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.verified, 1)
  assert.equal(res.kept[0].sourceQuote, '公司宣布回购10亿元股份') // 留用
})

t('9. 东财公告 fetcher 失败 → 降级保留', async () => {
  const fetcher = async () => ({ ok: false, error: 'daily cap' })
  const articles = [{ title: 'T3', source: 'eastmoney-announcements', artCode: 'AN123456' }]
  const ev = anchorOf(articles[0], { title: '公司宣布回购10亿元股份', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T3' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test', fetchContent: fetcher })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.unchecked, 1)
})

t('10. 缺 sourceQuote → 保留 + stats.missing', async () => {
  const articles = [{ title: 'T1', content: '本公司发布财报。' }]
  const ev = anchorOf(articles[0], { title: '测试事件', sourceArticleTitle: 'T1' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.missing, 1)
})

t('11. 完整正文 + quote 命中 → verified 且 sourceQuote 留用（截断 ≤120 字）', async () => {
  const articles = [{ title: 'T1', content: '公司宣布回购10亿元股份，用于注销。' }]
  const ev = anchorOf(articles[0], { title: '测试事件', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T1' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.stats.verified, 1)
  assert.equal(res.kept[0].sourceQuote, '公司宣布回购10亿元股份')
  // 超长 → 截断到 120 字（上限）
  const longQ = `公司宣布回购10亿元股份，${'用于注销并减少注册资本。'.repeat(20)}`
  const ev2 = anchorOf({ title: 'T1', content: longQ }, { title: '测试事件', sourceQuote: longQ, sourceArticleTitle: 'T1' })
  const res2 = await verifyEventQuotes([ev2], [{ title: 'T1', content: longQ }], { logTag: 'test' })
  assert.equal(res2.kept[0].sourceQuote.length, 120)
})

t('12. 混合批次守恒 + 并发处理无漏', async () => {
  let calls = 0
  const fetcher = async (art) => { calls++; return { ok: true, artCode: art, text: '公司宣布回购10亿元股份' } }
  const ann = { title: 'T3', source: 'eastmoney-announcements', artCode: `AN${calls}` }
  const good = { title: 'T1', content: '公司宣布回购10亿元股份' }
  const bad = { title: 'T2', content: '完全无关的正文内容，讲的是旅游行业复苏。' }
  const bare = { title: 'T4' }
  const events = [
    anchorOf(ann, { title: 'a', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T3' }),
    anchorOf(good, { title: 'b', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T1' }),
    anchorOf(bad, { title: 'c', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T2' }),
    anchorOf(bare, { title: '公司宣布回购10亿元股份', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T4' }),
    anchorOf(good, { title: 'e', sourceArticleTitle: 'T1' }),
  ]
  const res = await verifyEventQuotes(events, [ann, good, bad, bare], { logTag: 'test', fetchContent: fetcher, concurrency: 3 })
  assert.equal(res.kept.length, 4)
  assert.equal(res.rejected.length, 1)
  assert.equal(res.kept.length + res.rejected.length, events.length)
  assert.equal(res.stats.verified, 2)
  assert.equal(res.stats.unchecked, 1)
  assert.equal(res.stats.missing, 1)
  assert.equal(res.stats.rejected, 1)
  assert.equal(res.stats.titleGateRejected, 0)
  assert.equal(calls, 1)
})

// ── R6 无正文源标题闸 ────────────────────────────────────────────────────
t('titleQuoteOverlap 纯函数：子串/改写/无关/跨脚本/短标题', () => {
  assert.equal(titleQuoteOverlap('公司宣布回购10亿元股份', '公司宣布回购10亿元股份，用于注销。'), 1)
  const s = titleQuoteOverlap('必和必拓启动50亿美元回购计划', '必和必拓宣布一项50亿美元的回购计划')
  assert.ok(s >= 0.25 && s < 1, `改写级应通过且非精确子串，score=${s}`)
  const u = titleQuoteOverlap('公司发布第三季度财报', '公司宣布回购10亿元股份')
  assert.ok(u < 0.25, `无关应低于阈值，score=${u}`)
  assert.equal(titleQuoteOverlap('必和必拓宣布50亿美元回购', 'BHP announces US$5B buyback'), null) // 跨脚本
  assert.equal(titleQuoteOverlap('', '公司宣布回购10亿元股份'), null)
})

t('isHighRiskActionEvent 动作词判定（标题/摘要）', () => {
  assert.equal(isHighRiskActionEvent({ title: '公司宣布回购10亿元股份' }), true)
  assert.equal(isHighRiskActionEvent({ title: '公司发布第三季度财报', summary: '营收同比增长10%' }), false)
  assert.equal(isHighRiskActionEvent({ title: '公司披露重大事项', summary: '拟进行重大资产重组' }), true)
  assert.equal(isHighRiskActionEvent({}), false)
})

t('13. 无正文源 + quote 与标题完全无关（普通事件）→ 拒收', async () => {
  const articles = [{ title: 'T2', url: 'https://example.com/a' }]
  const ev = anchorOf(articles[0], { title: '公司发布第三季度财报', sourceQuote: '公司宣布回购10亿元股份', sourceArticleTitle: 'T2' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 0)
  assert.equal(res.rejected.length, 1)
  assert.equal(res.stats.rejected, 1)
  assert.equal(res.stats.titleGateRejected, 1)
  assert.match(res.rejected[0].reason, /与事件标题无关/)
})

t('14. 无正文源 + 标题即事实（quote 与标题同指一事）→ 降级保留', async () => {
  const articles = [{ title: 'T2', url: 'https://example.com/a' }]
  const ev = anchorOf(articles[0], { title: '公司宣布回购10亿元股份', sourceQuote: '公司宣布回购10亿元股份，用于注销。', sourceArticleTitle: 'T2' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.unchecked, 1)
  assert.equal(res.stats.titleGateRejected, 0)
  assert.equal(res.kept[0].sourceQuote, '公司宣布回购10亿元股份，用于注销。') // 留用
})

t('15. 高风险动作类 + 无正文源 + 缺 quote → 拒收', async () => {
  const articles = [{ title: 'T2', url: 'https://example.com/a' }]
  const ev = anchorOf(articles[0], { title: '公司宣布回购10亿元股份', sourceArticleTitle: 'T2' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 0)
  assert.equal(res.rejected.length, 1)
  assert.equal(res.stats.titleGateRejected, 1)
  assert.match(res.rejected[0].reason, /高风险动作类/)
})

t('16. 高风险动作类 + 无正文源 + quote 过闸 → 保留', async () => {
  const articles = [{ title: 'T2', url: 'https://example.com/a' }]
  const ev = anchorOf(articles[0], { title: '公司拟减持不超过2%股份', sourceQuote: '公司拟减持不超过2%的股份', sourceArticleTitle: 'T2' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.unchecked, 1)
  assert.equal(res.stats.titleGateRejected, 0)
})

t('17. 普通事件 + 无正文源 + 缺 quote → 过渡期保留（missing）', async () => {
  const articles = [{ title: 'T2', url: 'https://example.com/a' }]
  const ev = anchorOf(articles[0], { title: '公司发布第三季度财报', sourceArticleTitle: 'T2' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.missing, 1)
  assert.equal(res.stats.titleGateRejected, 0)
})

t('18. 高风险动作类 + 正文可得 + 缺 quote → 过渡期保留（不误收紧）', async () => {
  const articles = [{ title: 'T1', content: '公司宣布回购10亿元股份，用于注销。' }]
  const ev = anchorOf(articles[0], { title: '公司宣布回购10亿元股份', sourceArticleTitle: 'T1' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.missing, 1)
})

t('19. 跨脚本（中文标题 + 英文 quote）→ 保留不误杀', async () => {
  const articles = [{ title: 'BHP announces US$5B buyback', url: 'https://example.com/a' }]
  const ev = anchorOf(articles[0], { title: '必和必拓宣布50亿美元回购', sourceQuote: 'BHP announces US$5B buyback', sourceArticleTitle: 'BHP announces US$5B buyback' })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.stats.unchecked, 1)
  assert.equal(res.kept[0].sourceQuote, 'BHP announces US$5B buyback') // 留用
})

// ── 输入密度：quantities 归一 + 空白折叠（同一 keepFields 收口）─────────────
t('20. quantities 归一（白名单/非法丢弃/去重/封顶 8）+ sourceQuote 空白折叠', async () => {
  const articles = [{ title: 'T1', content: '公司宣布回购10亿元股份。' }]
  const ev = anchorOf(articles[0], {
    title: '测试事件',
    sourceQuote: '  公司宣布   回购10亿元股份。 ',
    sourceArticleTitle: 'T1',
    quantities: [
      { value: '14,000', unit: '美元/吨', raw: '14,000 美元/吨' }, // 千分位字符串 → 14000
      { value: 3.2, unit: '%', raw: '3.2%' },
      { value: 5, unit: '光年', raw: '5 光年' },        // 表外单位 → 丢弃
      { value: 'abc', unit: '吨', raw: 'abc 吨' },       // 非数值 → 丢弃
      { value: 1, unit: '吨', raw: '1 吨' },
      { value: 1, unit: '吨', raw: '重复项' },            // 去重
      { value: 2, unit: '吨', raw: '2 吨' },
      { value: 3, unit: '吨', raw: '3 吨' },              // 第 4 行起封顶
      { value: 4, unit: '吨', raw: '4 吨' },
    ],
  })
  const res = await verifyEventQuotes([ev], articles, { logTag: 'test' })
  assert.equal(res.kept.length, 1)
  assert.equal(res.kept[0].sourceQuote, '公司宣布 回购10亿元股份。') // 空白折叠为单空格
  const qs = res.kept[0].quantities
  assert.equal(qs.length, 6) // 合法 6 条（非法/重复已丢弃；存库上限 8，展示上限 4+省略号）
  assert.deepEqual(qs[0], { value: 14000, unit: '美元/吨', raw: '14,000 美元/吨' })
  assert.deepEqual(qs[1], { value: 3.2, unit: '%', raw: '3.2%' })
  // 全非法 → 字段删除（不写空数组）
  const ev2 = anchorOf(articles[0], { title: '测试事件', sourceQuote: '公司宣布回购10亿元股份。', sourceArticleTitle: 'T1', quantities: [{ value: 1, unit: '未知单位' }] })
  const res2 = await verifyEventQuotes([ev2], articles, { logTag: 'test' })
  assert.equal(res2.kept[0].quantities, undefined)
})

// ── 汇总 ────────────────────────────────────────────────────────────────────
console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
