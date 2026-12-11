#!/usr/bin/env node
// ci-exempt: 需 DB：拷 server/blueline.sqlite 副本作数据源（真实专题/事件文本喂抽取器）；CI 无该库 ⇒ 退化为空库、断言段无意义
// 「分析卡已核实财务锚」离线回归。
//
// 覆盖：
//   ① 抽取 —— extractFinancialQuantities：主体就近归属 / 亏损取负 / 降向取负 / 每股口径跳过 /
//              万头万份不误判万元 / 跨句不继承主体
//   ② 消歧 —— disambiguateFinancialGroup：中位数中枢 / 互证众数 / 舍入合并 / 量级离群 /
//              并列裁决（信息完整度→tier→日期）
//              空态逐字节 ''、跨报告期只留最新、噪音（批发价/回购/每 10 股派息）不注入
//   ④ prompt —— analysisPrompt：anchors 缺省/空串与改动前**逐字节一致**；有锚块时插在时间线后
//   ⑤ 端到端 —— analyzeStockEntity(_llmJSON 注入缝) 捕获真实 user prompt：含锚块与冲突行，
//              无财务事件时逐字节等于无锚形态；fetch 守卫恒 0 次网络调用
//   ⑥ 口径隔离 —— 预测 prompt 不含本块（forecastStoryEvents 的 golden 集不在本脚本内，
//              由 scripts/test-forecast-input-density.mjs 单独守）
//
// 零真实 LLM：analyzeStockEntity 的 _llmJSON 注入缝（生产调用不传，行为不变）。
// 零网络：globalThis.fetch 守卫，任何调用即抛错并计数，断言计数恒 0。
// 零生产库写入：BLUE_LINE_DB_FILE 指向 /tmp 副本（默认从 server/blueline.sqlite 拷贝，
//   只读用途；副本缺失时退化为空库——本脚本全部断言用合成样本，不依赖生产数据）。
//
// 用法：
//   node scripts/test-forecast-analysis-anchors.mjs
//   node scripts/test-forecast-analysis-anchors.mjs --db=/path/to/other.sqlite

import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const dbArg = process.argv.find((a) => a.startsWith('--db='))
const SRC_DB = dbArg ? dbArg.slice(5) : join(REPO, 'server/blueline.sqlite')

const TMP = join(tmpdir(), `bl-anchors-${process.pid}`)
mkdirSync(TMP, { recursive: true })
const TMP_DB = join(TMP, 'copy.sqlite')
for (const suf of ['', '-wal', '-shm']) {
  if (existsSync(TMP_DB + suf)) rmSync(TMP_DB + suf)
  if (existsSync(SRC_DB + suf)) copyFileSync(SRC_DB + suf, TMP_DB + suf)
}
if (!existsSync(TMP_DB)) writeFileSync(TMP_DB, '') // 空库兜底：nodeDb 会建 schema
process.env.BLUE_LINE_DB_FILE = TMP_DB

let netCalls = 0
globalThis.fetch = async (url) => { netCalls++; throw new Error(`离线测试禁止网络：${String(url).slice(0, 60)}`) }

let fail = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok    ${name}`)
  else { fail++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const { extractFinancialQuantities, disambiguateFinancialGroup, buildFinancialAnchorBlock, analyzeStockEntity } =
  await import(pathToFileURL(join(REPO, 'server/pipeline.mjs')).href)
const { analysisPrompt } = await import(pathToFileURL(join(REPO, 'server/modules/predict/prompts.mjs')).href)

// ── 合成样本（与生产数据无关）────────────────────────────────────────────────
const 半年报句 = '五粮液披露2026年半年度报告，上半年实现营业收入284.17亿元，同比增长20.87%；归母净利润87.53亿元，同比增长89.30%。'
const 错报低 = 'Moomoo报道，五粮液上半年净利润达8.75亿元，同比增长89.30%，受春节旺季销售强劲带动。'
const 错报高 = '富途牛牛报道，五粮液净利达776亿元，发布上半年业绩。'
const 校验样本 = [
  { id: 'e1', date: '2026-08-28T00:00:00Z', title: '五粮液2026年上半年营收284.17亿元，同比增长20.87%', summary: 半年报句 },
  { id: 'e2', date: '2026-08-28T11:53:12Z', title: '五粮液上半年净利8.75亿元，同比增89.30%', summary: 错报低 },
  { id: 'e3', date: '2026-08-28T12:55:07Z', title: '富途牛牛关注五粮液净利达776亿元的半年报数据', summary: 错报高 },
]

console.log('① 抽取（extractFinancialQuantities）')
{
  const q = extractFinancialQuantities(半年报句)
  check('半年报句 → 营收/净利 + 两个同比（4 条）',
    q.length === 4
    && q.some((x) => x.subject === 'revenue' && x.kind === 'money' && x.value === 284.17 && x.unit === '亿元')
    && q.some((x) => x.subject === 'profit' && x.kind === 'money' && x.value === 87.53)
    && q.some((x) => x.subject === 'profit' && x.kind === 'percent' && x.value === 89.3 && x.yoy)
    && q.some((x) => x.subject === 'revenue' && x.kind === 'percent' && x.value === 20.87), JSON.stringify(q))
  const bg = extractFinancialQuantities('碧桂园发布2026年上半年业绩，营业收入440.8亿元，开发物业营业额423.6亿元，净亏损收窄至156.2亿元、同比减亏16.3%。')
  check('一句多指标就近归属 + 亏损取负（440.8/423.6 营收、-156.2 净利）',
    bg.filter((x) => x.kind === 'money' && x.subject === 'revenue').map((x) => x.value).join(',') === '440.8,423.6'
    && bg.some((x) => x.subject === 'profit' && x.kind === 'money' && x.value === -156.2), JSON.stringify(bg))
  const my = extractFinancialQuantities('牧原股份发布8月销售简报：当月销售商品猪703.0万头，同比增长0.42%；商品猪销售收入92.54亿元，同比下降21.9%。')
  check('万头不误判万元 + 跨句不继承主体（无 703 万 / 无 +0.42%）',
    !my.some((x) => x.value === 703) && !my.some((x) => x.value === 0.42)
    && my.some((x) => x.subject === 'revenue' && x.value === 92.54)
    && my.some((x) => x.subject === 'revenue' && x.kind === 'percent' && x.value === -21.9), JSON.stringify(my))
  const md = extractFinancialQuantities('美的集团上半年扣非净利润同比下滑25% 应收账款半年增加215亿元')
  check('隔太远的科目不并入（215 亿元不入利润组）',
    !md.some((x) => x.value === 215) && md.some((x) => x.kind === 'percent' && x.value === -25), JSON.stringify(md))
  check('每股口径跳过（每 10 股派 4.15 元）',
    extractFinancialQuantities('华润三九披露2026年半年度分红预案：每10股派4.15元').length === 0)
  check('价格/回购噪音跳过（批价下跌 6 元 / 回购 1470.74 万股）',
    extractFinancialQuantities('五粮液普五八代批价下跌6元，1618零售均价维持在830元。').length === 0
    && extractFinancialQuantities('五粮液累计回购股份1470.74万股，耗资约11亿元。').length === 0)
}

console.log('② 消歧（disambiguateFinancialGroup）')
{
  const mk = (value, unit, extra = {}) => ({ value, unit, kind: unit === '%' ? 'percent' : 'money', base: value * (unit === '亿元' ? 1e8 : 1), subject: 'profit', ...extra })
  const r = disambiguateFinancialGroup([mk(87.53, '亿元'), mk(8.75, '亿元'), mk(776, '亿元')])
  check('校验三值 → 锚 87.53，冲突 [8.75, 776]（偏离降序：0.1× 最离谱在前），无离群',
    r.anchor.base === 87.53e8 && eq(r.conflicts.map((c) => c.base), [8.75e8, 776e8]) && r.outliers.length === 0,
    JSON.stringify({ a: r.anchor?.base, c: r.conflicts.map((x) => x.base), o: r.outliers.map((x) => x.base) }))
  const r2 = disambiguateFinancialGroup([mk(87.53, '亿元', { anchorCount: 4 }), mk(8.75, '亿元', { anchorCount: 2 })])
  check('两值并列 → 信息完整度高者胜（87.53）', r2.anchor.base === 87.53e8 && r2.conflicts.length === 1)
  const r3 = disambiguateFinancialGroup([mk(81.77, '%'), mk(82, '%')])
  check('舍入合并（81.77% / 82% 同组，锚取更精确者）', r3.anchor.count === 2 && r3.anchor.rep.value === 81.77 && r3.conflicts.length === 0)
  const r4 = disambiguateFinancialGroup([mk(87.53, '亿元'), mk(0.0875, '亿元')])
  check('量级离群（0.0875 亿 vs 87.53 亿 → outliers，不进冲突）', r4.outliers.length === 1 && r4.conflicts.length === 0)
  const r5 = disambiguateFinancialGroup([mk(87.53, '亿元'), mk(9.12, '%')])
  check('同量级差异（0.87×）不标冲突', r5.conflicts.length === 0)
}

console.log('③ 锚块（buildFinancialAnchorBlock）')
{
  const block = buildFinancialAnchorBlock(校验样本)
  check('校验样本：锚=87.53 亿元（带来源标注）', block.includes('- 净利润（2026中报）：87.53亿元（来源：'))
  check('校验样本：冲突清单=8.75 / 776（各带比值）',
    block.includes('另有报道「净利润（2026中报） 8.75亿元」（0.1×）、「净利润（2026中报） 776亿元」（8.9×）'))
  check('校验样本：87.53 只作为「已核实」出现一次（不重复列进冲突）',
    (block.match(/87\.53亿元/g) ?? []).length === 1)
  check('空态逐字节 ""（无事件 / 无财务事件 / null）',
    buildFinancialAnchorBlock([]) === ''
    && buildFinancialAnchorBlock(null) === ''
    && buildFinancialAnchorBlock([{ id: 'x', date: '2026-09-08', title: '批价下跌6元', summary: '无财务数字。' }]) === '')
  const cross = buildFinancialAnchorBlock([
    ...校验样本,
    { id: 'q1', date: '2026-04-30', title: '五粮液一季度净利81亿元同比增83%', summary: '五粮液一季度净利81亿元同比增83%。' },
  ])
  check('跨报告期只留最新（一季报 81 亿不注入）', !cross.includes('81亿元') && cross.includes('87.53亿元'))
  const noisy = buildFinancialAnchorBlock([
    ...校验样本,
    { id: 'p1', date: '2026-09-08', title: '五粮液普五八代批价下跌6元', summary: '批价下跌6元，1618零售均价维持在830元。' },
    { id: 'b1', date: '2026-09-02', title: '五粮液累计回购股份1470.74万股，耗资约11亿元', summary: '累计回购股份1470.74万股，耗资约11亿元。' },
  ])
  check('噪音（批价/回购）不进锚块', !noisy.includes('830') && !noisy.includes('1470'))
  check('无冲突时不出现「冲突提示」', !buildFinancialAnchorBlock([校验样本[0]]).includes('冲突提示'))
}

console.log('④ prompt 组装（analysisPrompt）')
{
  const base = { company: '测试公司', ticker: 'TEST.SS', tags: ['x'], recent: '- 2026-08-28 标题', factors: null }
  const noAnchor = analysisPrompt(base)
  check('anchors 缺省 == 空串 == 空白串（逐字节一致）',
    noAnchor === analysisPrompt({ ...base, anchors: '' }) && noAnchor === analysisPrompt({ ...base, anchors: '   ' }))
  const withAnchor = analysisPrompt({ ...base, anchors: '【已核实财务锚】X' })
  const lines = withAnchor.split('\n')
  check('锚块插在时间线之后、指令之前', lines[3] === '- 2026-08-28 标题' && lines[4] === '【已核实财务锚】X')
  check('锚块不影响后续指令文本', withAnchor.replace('【已核实财务锚】X\n', '') === noAnchor)
}

console.log('⑤ 端到端（analyzeStockEntity + _llmJSON 注入缝）')
{
  const captured = []
  const stub = async (system, user) => {
    captured.push({ system, user })
    return { summary: '总评', sections: { financials: '财务状况正文' } }
  }
  const story = { id: 'stock-TEST.SS', title: '测试公司（TEST.SS）个股动态', tickers: ['TEST.SS'], tags: [], events: 校验样本 }
  const out = await analyzeStockEntity(story, { _llmJSON: stub })
  check('注入缝生效（1 次 LLM 调用，0 次网络）', captured.length === 1 && netCalls === 0, `llm=${captured.length} net=${netCalls}`)
  check('user prompt 含【已核实财务锚】+ 87.53 亿元 + 冲突行',
    captured[0].user.includes('【已核实财务锚】') && captured[0].user.includes('87.53亿元') && captured[0].user.includes('另有报道'))
  check('时间线 12 条行格式未变（仍是「- date 标题」）',
    captured[0].user.includes('- 2026-08-28 富途牛牛关注五粮液净利达776亿元的半年报数据'))
  check('返回结构不变（at/summary/sections）',
    typeof out.at === 'string' && out.summary === '总评' && out.sections[0].key === 'financials')

  const captured2 = []
  const stub2 = async (system, user) => { captured2.push(user); return { summary: 's', sections: { financials: 'f' } } }
  const noFin = { ...story, events: [{ id: 'n1', date: '2026-09-08', title: '批价下跌6元', summary: '批价下跌6元。' }] }
  await analyzeStockEntity(noFin, { _llmJSON: stub2 })
  check('无财务事件时 prompt 逐字节 == 无锚形态（诚实空态保持原型）',
    captured2[0] === analysisPrompt({ company: '测试公司', ticker: 'TEST.SS', tags: [], recent: '- 2026-09-08 批价下跌6元', factors: null }))
  check('全程零网络调用', netCalls === 0, String(netCalls))
}

console.log('⑥ 口径隔离（预测 prompt 不含本块）')
{
  const src = (await import('node:fs')).readFileSync(join(REPO, 'server/pipeline.mjs'), 'utf8')
  const calls = src.match(/buildFinancialAnchorBlock\(/g) ?? []
  const callIdx = src.lastIndexOf('buildFinancialAnchorBlock(')
  const analysisIdx = src.indexOf('async function analyzeStockEntity(')
  const forecastIdx = src.indexOf('async function forecastStoryEvents(')
  check('buildFinancialAnchorBlock 只有 1 处调用，且落在 analyzeStockEntity 内、forecastStoryEvents 之后',
    calls.length === 2 /* 定义 export function + 1 次调用 */ && callIdx > analysisIdx && analysisIdx > forecastIdx,
    `calls=${calls.length} callIdx=${callIdx} analysisIdx=${analysisIdx}`)
  const anchorSectionIdx = src.indexOf('// ── 分析卡「已核实财务锚」块')
  const forecastBody = src.slice(forecastIdx, anchorSectionIdx)
  check('forecastStoryEvents 主体不引用锚块（预测 prompt 逐字节不受影响）',
    anchorSectionIdx > forecastIdx && !forecastBody.includes('buildFinancialAnchorBlock') && !forecastBody.includes('已核实财务锚'))
}

rmSync(TMP, { recursive: true, force: true })
console.log(fail ? `\n${fail} 项失败` : '\n全部通过')
process.exit(fail ? 1 : 0)
