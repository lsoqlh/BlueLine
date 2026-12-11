#!/usr/bin/env node
// ci-exempt: 需 DB：拷 server/blueline.sqlite 副本当数据源（BHP.AX 基本面命中样本），再自起 server 子进程打 /api/stock/fundamentals；CI 无该库 ⇒ 副本为空、必然假红
// GET /api/stock/fundamentals 端点回归。
//
// 覆盖（真实 server/index.mjs + /tmp 副本库 + 子进程 fetch 守卫）：
//   A 纯函数：buildFundamentalsSummary 白名单/空态/逐年回退（零 DB 零网络）
//   B 端点：命中（BHP.AX 4 财年 + TTM 白名单 + fetchedAt + source）/ 大小写归一 /
//     无行诚实空态（fundamentals:null）/ 400 非法 ticker / 429 限流（既有 stock-market 桶）
//
// 红线：零真实 LLM、零外部网络（子进程 fetch 守卫，仅放行 127.0.0.1）、零主库写入
//       （BLUE_LINE_DB_FILE 指向 /tmp 副本）。
// 用法：node scripts/test-stock-fundamentals-endpoint.mjs
//       node scripts/test-stock-fundamentals-endpoint.mjs --db=/path/to/other.sqlite
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import {
  buildFundamentalsSummary, FUNDAMENTALS_TTM_KEYS, FUNDAMENTALS_UNVERIFIED_TTM_KEYS,
  ROA_CLOSURE_LIMIT, BASIS_UNVERIFIED_REASON,
} from '../server/modules/collect/stock-fundamentals.mjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const dbArg = process.argv.find((a) => a.startsWith('--db='))
const SRC_DB = dbArg ? dbArg.slice(5) : join(REPO, 'server/blueline.sqlite')
const TMP = join(tmpdir(), `bl-stock-fund-${process.pid}`)
mkdirSync(TMP, { recursive: true })
const TMP_DB = join(TMP, 'copy.sqlite')

let fail = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok    ${name}`)
  else { fail++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// ── A 纯函数 ─────────────────────────────────────────────────────────────────
console.log('A 纯函数（buildFundamentalsSummary）')
{
  const payload = {
    financial: { totalRevenue: 100, grossMargins: 0.5, currency: 'USD', somethingElse: 999 },
    incomeHistory: [{ year: '2025', revenue: 90, netIncome: 9 }, { year: '2026', revenue: 100, netIncome: 10 }],
    valuation: { marketCap: 123 },
  }
  const s = buildFundamentalsSummary(payload, 1700000000000)
  check('A1 source/fetchedAt 落位', s.source === 'yahoo-quoteSummary' && s.fetchedAt === new Date(1700000000000).toISOString())
  check('A2 years 只含 收入/净利（不发明逐年毛利率/现金流）',
    s.years.length === 2 && JSON.stringify(s.years[1]) === JSON.stringify({ year: '2026', revenue: 100, netIncome: 10 }), JSON.stringify(s.years))
  check('A3 TTM 白名单外键不透出（valuation/somethingElse 被丢）',
    s.ttm.totalRevenue === 100 && s.ttm.currency === 'USD' && s.ttm.somethingElse === undefined && s.ttm.marketCap === undefined, JSON.stringify(s.ttm))
  check('A4 白名单键表存在且含核心字段',
    ['totalRevenue', 'grossMargins', 'freeCashflow', 'debtToEquity', 'currency'].every((k) => FUNDAMENTALS_TTM_KEYS.includes(k)))
  const legacy = buildFundamentalsSummary({ financial: { totalRevenue: 1 }, earnings: { yearly: [{ date: 2024, revenue: 8, earnings: 2 }] } }, null)
  check('A5 存量行回退 earnings.yearly（year 取 date、netIncome 取 earnings）',
    legacy.years.length === 1 && legacy.years[0].year === '2024' && legacy.years[0].netIncome === 2, JSON.stringify(legacy.years))
  check('A6 空 payload/全空 → null（诚实空态）',
    buildFundamentalsSummary(null, null) === null && buildFundamentalsSummary({}, null) === null)
}

// ── A2 段：R5-3 增速口径 + 金融业/ROA 抑制 ───────────────────────────────────
console.log('A2 段 R5-3（增速口径不可核 / 金融业抑制 / ROA 闭合筛查）')
{
  // A7 增速键不进 ttm 白名单，原值保留在 unverifiedTtm
  const p = {
    financial: { totalRevenue: 100, revenueGrowth: 0.256, earningsGrowth: 0.429, profitMargins: 0.3 },
    incomeHistory: [{ year: '2024', revenue: 420, netIncome: 138 }, { year: '2025', revenue: 398, netIncome: 122 }],
  }
  const s = buildFundamentalsSummary(p, null)
  check('A7 增速键移出 ttm 白名单（逐年表同屏不再自相矛盾）',
    s.ttm.revenueGrowth === undefined && s.ttm.earningsGrowth === undefined && s.ttm.totalRevenue === 100 && s.ttm.profitMargins === 0.3,
    JSON.stringify(s.ttm))
  check('A8 增速原值保留在 unverifiedTtm（不删数据、不改写）',
    s.unverifiedTtm?.revenueGrowth === 0.256 && s.unverifiedTtm?.earningsGrowth === 0.429, JSON.stringify(s.unverifiedTtm))
  check('A9 白名单定义不含增速键 / 未核实键表含两者 + 原因非空',
    !FUNDAMENTALS_TTM_KEYS.includes('revenueGrowth') && !FUNDAMENTALS_TTM_KEYS.includes('earningsGrowth') &&
    FUNDAMENTALS_UNVERIFIED_TTM_KEYS.includes('revenueGrowth') && FUNDAMENTALS_UNVERIFIED_TTM_KEYS.includes('earningsGrowth') &&
    typeof BASIS_UNVERIFIED_REASON === 'string' && BASIS_UNVERIFIED_REASON.includes('基期'), BASIS_UNVERIFIED_REASON)
  check('A10 无增速键时 unverifiedTtm=null（不发明空对象）',
    buildFundamentalsSummary({ financial: { totalRevenue: 5 } }, null).unverifiedTtm === null)

  // A11 金融业：毛利率/流动/速动 进 suppressed（值仍在 ttm 里供审计）
  const ins = buildFundamentalsSummary({
    profile: { industry: 'Insurance - Life' },
    financial: { grossMargins: 0.38911, currentRatio: 0.889, quickRatio: 0.827, returnOnEquity: 0.13105, totalRevenue: 9859 },
  }, null)
  check('A11 寿险：毛利率/流动比率/速动比率 → suppressed（ttm 内值保留）',
    ins.suppressed?.grossMargins && ins.suppressed?.currentRatio && ins.suppressed?.quickRatio &&
    ins.ttm.grossMargins === 0.38911 && ins.ttm.currentRatio === 0.889 && ins.industry === 'Insurance - Life',
    JSON.stringify({ sup: ins.suppressed, ttm: ins.ttm }))

  // A12 券商/交易所不误杀（Capital Markets 有真实营收成本口径；数值取 3908.HK 实库原值）
  const broker = buildFundamentalsSummary({
    profile: { industry: 'Capital Markets' },
    financial: { grossMargins: 0.52904, currentRatio: 1.088, quickRatio: 1.088, returnOnEquity: 0.105059996, returnOnAssets: 0.01619, debtToEquity: 285.418 },
  }, null)
  check('A12 券商（Capital Markets, 3908.HK 实值）不套金融抑制 —— 只有 Insurance/Banks/Reinsurance/Mortgage 命中',
    !broker.suppressed, JSON.stringify(broker.suppressed))

  // A13 ROA 不闭合 → 抑制 returnOnAssets（688363 实测：ROE 3.15% / ROA 0.557% / D-E 6.768 → q=5.3）
  const bad = buildFundamentalsSummary({
    profile: { industry: 'Specialty Chemicals' },
    financial: { returnOnEquity: 0.0315, returnOnAssets: 0.00557, debtToEquity: 6.768, totalRevenue: 36.9 },
  }, null)
  check(`A13 ROA 闭合因子 ≥${ROA_CLOSURE_LIMIT}x → 抑制 returnOnAssets（ROE/负债率自洽、仅 ROA 出列）`,
    !!bad.suppressed?.returnOnAssets && bad.ttm.returnOnEquity === 0.0315 && bad.ttm.returnOnAssets === 0.00557,
    JSON.stringify({ sup: bad.suppressed, ttm: bad.ttm }))

  // A14 闭合（1208 实测：ROE 21.256% / ROA 12.598% / D-E 40.928 → q=1.34）不抑制
  const ok = buildFundamentalsSummary({
    profile: { industry: 'Copper' },
    financial: { returnOnEquity: 0.21256, returnOnAssets: 0.12597999, debtToEquity: 40.928 },
  }, null)
  check('A14 闭合因子 <4x → 不抑制（防误杀）', !ok.suppressed, JSON.stringify(ok.suppressed))

  // A15 银行不套 ROA 闭合筛查（银行权益乘数天然 12–18x）
  const bank = buildFundamentalsSummary({
    profile: { industry: 'Banks - Diversified' },
    financial: { returnOnEquity: 0.131, returnOnAssets: 0.00782, debtToEquity: null },
  }, null)
  check('A15 银行 ROE 13.1%/ROA 0.78%（乘数 16.8x）不触发 ROA 抑制',
    !bank.suppressed?.returnOnAssets, JSON.stringify(bank.suppressed))
}

// ── A3 段：逐年档「0 = 上游空洞」（R4- 派生项）──────────────────
// 判据只砍「前后都还有非零年」夹着的 0（2628.HK 2024 实锤：2023 6,321.41 / 2025 7,298.87
// 夹着一个 0，而 TTM 收入 4,569.34 亿）；开发期/壳票的前缀 0 与整列 0 **刻意保留**（反例见
// server/modules/collect/stock-fundamentals.mjs 的 revenueZeroIsUpstreamHole 注释）。
console.log('A3 段 逐年档 0 值（上游空洞 vs 真实零收入）')
{
  const m = (rows, fin = {}) => buildFundamentalsSummary({ financial: { totalRevenue: 1, ...fin }, incomeHistory: rows }, null)
  // A16 夹在非零年之间的 0（2628.HK 形态）→ 置 null + 年份进 zeroAsMissingYears
  const holed = m([
    { year: '2022', revenue: 607825000000, netIncome: 32082000000 },
    { year: '2023', revenue: 632141000000, netIncome: 21110000000 },
    { year: '2024', revenue: 0, netIncome: 106935000000 },
    { year: '2025', revenue: 729887000000, netIncome: 154078000000 },
  ], { totalRevenue: 456934000000 })
  check('A16 夹在非零年之间的 revenue=0 → 判上游空洞置 null（净利照常）',
    holed.years.find((y) => y.year === '2024')?.revenue === null && holed.years.find((y) => y.year === '2024')?.netIncome === 106935000000 &&
    JSON.stringify(holed.zeroAsMissingYears) === '["2024"]', JSON.stringify({ years: holed.years, z: holed.zeroAsMissingYears }))
  // A17 前缀 0（其后非零）保留源值 —— 开发期/未投产公司真实存在（688192.SS 2022 / ELV.AX 2023 实测）
  const leading = m([
    { year: '2022', revenue: 0, netIncome: -736003090 },
    { year: '2023', revenue: 91288640, netIncome: -1107713250 },
  ])
  check('A17 序列首年 0（其后非零）→ 保留 0（开发期零收入真实存在）',
    leading.years[0].revenue === 0 && leading.zeroAsMissingYears === null, JSON.stringify(leading.years))
  // A18 连续前缀 0、末尾才出现极小值（A11.AX 实测）→ 全部保留
  const shell = m([
    { year: '2022', revenue: 0 }, { year: '2023', revenue: 0 }, { year: '2024', revenue: 0 }, { year: '2025', revenue: 10645 },
  ])
  check('A18 壳票连续前缀 0（末尾才 1.06 万）→ 前缀 0 全部保留、末尾真值照显',
    shell.years.slice(0, 3).every((y) => y.revenue === 0) && shell.years[3].revenue === 10645 && shell.zeroAsMissingYears === null,
    JSON.stringify(shell.years))
  // A19 整列全 0 而 TTM 非零（1733.HK 实测 4/4 年 0 / TTM 26.6 亿）→ 本轮刻意不自动置空（登记观察项）
  const hollow = m([{ year: '2020', revenue: 0 }, { year: '2023', revenue: 0 }], { totalRevenue: 26556289024 })
  check('A19 整列全 0 + TTM 非零 → 不自动置空（离线不可区分，登记观察项）',
    hollow.years.every((y) => y.revenue === 0) && hollow.zeroAsMissingYears === null, JSON.stringify(hollow.years))
  // A20 净利 0 不动（盈亏平衡的 0 是真实取值；全库 0 行命中）
  const be = m([{ year: '2024', revenue: 100, netIncome: 0 }, { year: '2025', revenue: 200, netIncome: 0 }])
  check('A20 netIncome=0 不置空（本条只作用于 revenue）',
    be.years.every((y) => y.netIncome === 0) && be.zeroAsMissingYears === null, JSON.stringify(be.years))
  // A21 序列倒序（新→旧）同样按「前后非零」判定（判据对称，不依赖数组顺序）
  const desc = m([{ year: '2025', revenue: 729887000000 }, { year: '2024', revenue: 0 }, { year: '2023', revenue: 632141000000 }])
  check('A21 倒序序列同样置空（判据对称）',
    desc.years.find((y) => y.year === '2024')?.revenue === null && JSON.stringify(desc.zeroAsMissingYears) === '["2024"]', JSON.stringify(desc.years))
}

// ── A4 段：口径注（项 A 逐年档 / 项 B 自由现金流；批「标注」）──────
// 纪律：加法字段（不删不改现有值）· 命中才输出（无命中 → null）· 判据走行业不硬编码 ticker ·
// 措辞不得断言「已按…重述」、不得把「无法核对」写成「错误/可疑」（A26 机器守卫）。
console.log('A4 段 口径注（金融业逐年档 IFRS17 混列 / 金融股自由现金流）')
{
  const fin = (industry, extra = {}) => buildFundamentalsSummary({
    profile: { industry, sector: 'Financial Services' },
    financial: { totalRevenue: 985973981184, freeCashflow: 2501504925696, returnOnEquity: 0.13104999, ...extra },
    incomeHistory: [
      { year: '2023', revenue: 913789000000, netIncome: 85665000000 },
      { year: '2024', revenue: 551186000000, netIncome: 126607000000 },
    ],
  }, null)
  const ins = fin('Insurance - Life')
  check('A22 寿险：逐年档口径注 + freeCashflow 口径注在场（形状 {note,detail}，两层文字不同）',
    !!ins.yearlyBasisNote?.note && !!ins.yearlyBasisNote?.detail && ins.yearlyBasisNote.note !== ins.yearlyBasisNote.detail &&
    !!ins.ttmKeyNotes?.freeCashflow?.note && !!ins.ttmKeyNotes?.freeCashflow?.detail,
    JSON.stringify({ y: ins.yearlyBasisNote, t: ins.ttmKeyNotes }))
  check('A22b 加法性：注在场时既有值一律不动（ttm.freeCashflow / years 原样）',
    ins.ttm.freeCashflow === 2501504925696 && ins.years.length === 2 && ins.years[0].revenue === 913789000000, JSON.stringify(ins.ttm.freeCashflow))
  const bank = fin('Banks - Regional')
  check('A23 银行：口径注在场但**不含** IFRS17 提示（对银行说 IFRS17 是错提示）',
    !!bank.yearlyBasisNote?.note && !/IFRS17/.test(bank.yearlyBasisNote.note) && !/IFRS17/.test(bank.yearlyBasisNote.detail) &&
    /IFRS17/.test(ins.yearlyBasisNote.detail), JSON.stringify(bank.yearlyBasisNote.note))
  const nonfin = fin('Copper')
  check('A24 非金融（Copper）：两条注都不发（命中才输出）',
    nonfin.yearlyBasisNote === null && nonfin.ttmKeyNotes === null, JSON.stringify({ y: nonfin.yearlyBasisNote, t: nonfin.ttmKeyNotes }))
  const oneYear = buildFundamentalsSummary({
    profile: { industry: 'Insurance - Life' }, financial: { freeCashflow: 5 },
    incomeHistory: [{ year: '2025', revenue: 100 }],
  }, null)
  check('A25a 寿险但逐年仅 1 行 → 不发逐年注（无「混列」可言）；FCF 注仍发（该行在场）',
    oneYear.yearlyBasisNote === null && !!oneYear.ttmKeyNotes?.freeCashflow,
    JSON.stringify({ y: oneYear.yearlyBasisNote, t: oneYear.ttmKeyNotes }))
  const noFcf = fin('Insurance - Life', { freeCashflow: null })
  check('A25b 寿险但无 freeCashflow → 不发 FCF 注（逐年注照发）',
    noFcf.ttmKeyNotes === null && !!noFcf.yearlyBasisNote?.note,
    JSON.stringify({ y: noFcf.yearlyBasisNote?.note, t: noFcf.ttmKeyNotes }))
  const all = [ins.yearlyBasisNote, bank.yearlyBasisNote, ins.ttmKeyNotes.freeCashflow]
  const texts = all.map((x) => `${x.note}|${x.detail}`).join('｜')
  check('A26 措辞守卫：零「错误/可疑」、零「已按…重述」断言、含 hedge「可能」与「不作仲裁/无法核对」',
    !/错误|可疑/.test(texts) && !/已按[^，。]{0,12}重述/.test(texts) &&
    (texts.match(/可能/g) ?? []).length >= 3 && /不作口径仲裁/.test(texts) && /无法核对|没有该股/.test(texts),
    texts.slice(0, 120))
}

// ── B 端点（真实 index.mjs + /tmp 副本）──────────────────────────────────────
console.log('B 端点（真实 server/index.mjs + /tmp 副本库）')
for (const suf of ['', '-wal', '-shm']) {
  if (existsSync(TMP_DB + suf)) rmSync(TMP_DB + suf)
  if (existsSync(SRC_DB + suf)) copyFileSync(SRC_DB + suf, TMP_DB + suf)
}
if (!existsSync(TMP_DB)) writeFileSync(TMP_DB, '')

// 副本里找一个「有实体行、无 fundamentals 行」的 ticker（空态样本；缺则跳过该项）
let noDataTicker = null
try {
  const db = new DatabaseSync(TMP_DB, { readOnly: true })
  noDataTicker = db.prepare(`
    SELECT e.ticker FROM entities e LEFT JOIN company_fundamentals f ON f.ticker = e.ticker
    WHERE e.type='company' AND e.ticker IS NOT NULL AND f.ticker IS NULL LIMIT 1`).get()?.ticker ?? null
  db.close()
} catch { /* 缺表忽略 */ }

const port = await new Promise((resolve) => {
  const s = http.createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const guardPath = join(TMP, 'fetch-guard.mjs')
writeFileSync(guardPath, `
const real = globalThis.fetch
globalThis.fetch = (url, init) => {
  const u = String(url)
  if (u.startsWith('http://127.0.0.1:') || u.startsWith('http://localhost:')) return real(url, init)
  throw new Error('offline test: blocked non-loopback fetch ' + u.slice(0, 80))
}
`)
const env = {
  ...process.env,
  BLUE_LINE_PORT: String(port),
  BLUE_LINE_DB_FILE: TMP_DB,
  ADMIN_TOKEN: 'e2e-token',
  SERVER_CRON_ENABLED: '0',
  DEEPSEEK_API_KEY: '',
  ARK_API_KEY: '',
  EODHD_API_KEY: '',
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(guardPath).href}`.trim(),
}
const child = spawn(process.execPath, ['server/index.mjs'], { cwd: REPO, env, stdio: ['ignore', 'ignore', 'ignore'] })
const base = `http://127.0.0.1:${port}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

try {
  let up = false
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`${base}/api/health`)).ok } catch { up = false }
    if (!up) await sleep(400)
  }
  if (!up) throw new Error('server 未在 24s 内就绪')
  const get = async (t) => {
    const r = await fetch(`${base}/api/stock/fundamentals?ticker=${encodeURIComponent(t)}`)
    return { status: r.status, body: await r.json().catch(() => null) }
  }

  // B1 命中
  const hit = await get('BHP.AX')
  const f = hit.body?.fundamentals
  check('B1 命中 200 + source=yahoo-quoteSummary + fetchedAt ISO',
    hit.status === 200 && f?.source === 'yahoo-quoteSummary' && /^\d{4}-\d{2}-\d{2}T/.test(String(f?.fetchedAt)),
    `status=${hit.status} body=${JSON.stringify(hit.body).slice(0, 200)}`)
  check('B2 命中：years 为 4 财年（收入/净利两列）',
    Array.isArray(f?.years) && f.years.length >= 4 && f.years.every((y) => 'year' in y && 'revenue' in y && 'netIncome' in y), JSON.stringify(f?.years))
  check('B3 命中：TTM 白名单含收入/毛利率/现金流/负债率',
    f?.ttm?.totalRevenue > 0 && f?.ttm?.grossMargins != null && f?.ttm?.freeCashflow != null && f?.ttm?.debtToEquity != null, JSON.stringify(f?.ttm).slice(0, 200))
  check('B3b 端点不解出增速键（R5-3：增速不进 ttm）/ 原值在 unverifiedTtm',
    f?.ttm?.revenueGrowth === undefined && f?.ttm?.earningsGrowth === undefined &&
    (f?.unverifiedTtm == null || (f.unverifiedTtm.revenueGrowth !== undefined || f.unverifiedTtm.earningsGrowth !== undefined)),
    JSON.stringify({ ttm: f?.ttm, unverified: f?.unverifiedTtm }))
  const lower = await get('bhp.ax')
  check('B4 ticker 大小写归一（bhp.ax = BHP.AX）', lower.status === 200 && lower.body?.fundamentals?.ttm?.totalRevenue === f?.ttm?.totalRevenue)

  // B5 无行诚实空态
  const emptyTicker = noDataTicker ?? 'ZZZZ.AX'
  const empty = await get(emptyTicker)
  check(`B5 无行（${emptyTicker}）→ 200 + fundamentals:null + 诚实错误串`,
    empty.status === 200 && empty.body?.fundamentals === null && /暂无财务数据/.test(String(empty.body?.error)), JSON.stringify(empty.body))

  // B6 非法 ticker
  const bad = await get('bad ticker!!')
  check('B6 非法 ticker → 400', bad.status === 400, `status=${bad.status} body=${JSON.stringify(bad.body)}`)

  // B8/B9 R5-3 实库样本（存量库有该行才断言，缺则跳过——库覆盖变化不误报）
  const hasRow = (t) => {
    try {
      const db = new DatabaseSync(TMP_DB, { readOnly: true })
      const r = db.prepare(`SELECT 1 AS x FROM company_fundamentals WHERE ticker = ?`).get(t)
      db.close()
      return !!r
    } catch { return false }
  }
  if (hasRow('601318.SS')) {
    const ins = await get('601318.SS')
    const tf = ins.body?.fundamentals
    check('B8 601318.SS（寿险）：毛利率/流动比率/速动比率 被抑制，ROE/TTM 收入仍在，行业已透出',
      tf?.suppressed?.grossMargins != null && tf?.suppressed?.currentRatio != null && tf?.suppressed?.quickRatio != null &&
      tf?.ttm?.grossMargins != null && tf?.ttm?.returnOnEquity != null && tf?.industry === 'Insurance - Life',
      JSON.stringify({ sup: tf?.suppressed, industry: tf?.industry }))
  } else console.log('  skip  B8（库中无 601318.SS 行）')
  if (hasRow('601318.SS')) {
    const tf2 = (await get('601318.SS')).body?.fundamentals
    check('B10 601318.SS 端到端：逐年注（保险版含 IFRS17 提示）+ freeCashflow 注在场，源值未被改写',
      !!tf2?.yearlyBasisNote?.detail?.includes('IFRS17') && !!tf2?.ttmKeyNotes?.freeCashflow?.note &&
      tf2?.ttm?.freeCashflow === 2501504925696,
      JSON.stringify({ y: tf2?.yearlyBasisNote?.note, t: tf2?.ttmKeyNotes?.freeCashflow?.note, fcf: tf2?.ttm?.freeCashflow }))
  } else console.log('  skip  B10（库中无 601318.SS 行）')
  if (hasRow('688363.SS')) {
    const hy = await get('688363.SS')
    check('B9 688363.SS（非金融）：ROA 不闭合被抑制，非金融不触发金融抑制',
      hy.body?.fundamentals?.suppressed?.returnOnAssets != null && hy.body?.fundamentals?.suppressed?.grossMargins === undefined,
      JSON.stringify(hy.body?.fundamentals?.suppressed))
  } else console.log('  skip  B9（库中无 688363.SS 行）')

  // B7 限流（既有 stock-market 桶 60/min）：打满 → 429 + fundamentals:null
  let got429 = null
  for (let i = 0; i < 80 && !got429; i++) {
    const r = await get('BHP.AX')
    if (r.status === 429) got429 = r
  }
  check('B7 限流命中 429（stock-market 桶）', !!got429 && got429.body?.fundamentals === null && /Too many/.test(String(got429.body?.error)),
    got429 ? JSON.stringify(got429.body) : '80 次请求未触发 429')
} catch (err) {
  fail++
  console.error(`  FAIL  B 段异常 — ${err?.message ?? err}`)
} finally {
  child.kill()
  rmSync(TMP, { recursive: true, force: true })
}

console.log(fail ? `\n${fail} 项失败` : '\n全部通过')
process.exit(fail ? 1 : 0)
