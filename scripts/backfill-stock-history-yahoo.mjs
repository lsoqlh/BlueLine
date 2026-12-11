#!/usr/bin/env node
// 个股 5 年日线历史换源 Yahoo chart v8（range=5y&interval=1d）：免费、无 key、无日配额
// 单请求回全 5 年 ~1250 根日线（含复权收盘 adjClose，分红/拆股已计入）。取代 datapro
// 分段深挖 5 年方案（同覆盖要 ~1.26 万次付费调用、13 天），333+ 只一次性 ~333 请求。
// 存储：stock_market 旁路表 kind='history-5y'（payload {source,bars,meta}，不进
// assembleState 的 story 视图——与 snapshot/history 同旁路模式，价格进 story 会触发
// 前端签名回传循环）。
//   ★ 为什么不用现有 'history' kind：server cron 每日 refreshStockMarketDaily 会把
// history 系列 mergeBars(datapro 近 11 根) 后 slice(-260)（~1 年交易日防膨胀）
//   /api/stock/history 过期补新同款 slice——5 年序列放 history kind 会在 24h 内被
//   截断成 260 根（生产当前运行代码无任何长序列守卫，且本批不部署）。history-5y
// 无任何现有路径触碰，数据耐久；前端 90 日走势图继续吃 datapro history（天然保底
// Yahoo 挂了也不影响展示），5 年序列供要素引擎直读。升格进 history kind
//   需先在 index.mjs 两处 slice(-260)（refreshStockMarketDaily、/api/stock/history）
//   加长序列守卫并随部署上线，再重跑本脚本（幂等，免费）。
// 整段替换：每次成功拉取整段覆盖（5 年窗口自然包含旧数据，无需 mergeBars）。
// 幂等：history-5y 已有 ≥1000 bars 且最新 bar 距今天 <7 天跳过；年轻标的（IPO 不足
// 5 年、bars 恒 <1000）以 fetched_at 7 天新鲜度跳过（否则每跑必重拉）。失败不落库
// 下次重跑（免费无配额）。
// 与生产 server 进程共存：WAL + busy_timeout 15s，只写 stock_market 旁路表
// （backfill-stock-history 同款）；DDL 内联自建（仿 backfill-company-fundamentals
// 生产磁盘 access.mjs 可能滞后于本脚本，不依赖服务端文件版本）。
//
// 用法
// node scripts/backfill-stock-history-yahoo.mjs # dry-run 看缺多少
// node scripts/backfill-stock-history-yahoo.mjs --yes # 全量执行
// node scripts/backfill-stock-history-yahoo.mjs --yes --max=30 # 限数（幂等，可分批）
// node scripts/backfill-stock-history-yahoo.mjs --verify # 抽样验 bars≥1200/日期连续/adjClose
//   node scripts/backfill-stock-history-yahoo.mjs --yes --concurrency=8
import { DatabaseSync } from 'node:sqlite'
import { fetchYahooChart5y } from '../server/modules/collect/quotes.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (m == null) return dflt
  const v = m.split('=')[1]
  return /^\d+$/.test(v) ? Number(v) : dflt
}
const MAX = arg('max', Infinity)
const CONCURRENCY = Math.min(8, Math.max(1, arg('concurrency', 6)))
const KIND = 'history-5y'
const MIN_BARS = 1000 // 5 年 ≈ 1250 交易日；<1000 视为年轻标的（IPO 不足 5 年）
const FRESH_MS = 7 * 24 * 3600_000
const RETRIES = 2
const RETRY_BACKOFF_MS = [800, 2000]

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
// DDL 与 access.mjs ensureSchemaExtras v5 一致（生产磁盘 access.mjs 可能滞后，脚本自确保）
db.exec(`CREATE TABLE IF NOT EXISTS stock_market (
  ticker     TEXT NOT NULL REFERENCES entities(ticker) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (ticker, kind)
)`)

const rowByTicker = db.prepare(`SELECT payload, fetched_at FROM stock_market WHERE ticker = ? AND kind = ?`)
const writeRow = db.prepare(`INSERT INTO stock_market (ticker, kind, payload, fetched_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(ticker, kind) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)

const stocks = db.prepare(`
  SELECT ticker, name, name_zh FROM entities
  WHERE type='company' AND tracked = 1 AND ticker IS NOT NULL ORDER BY featured DESC, ticker`).all()
  .map((r) => ({ ticker: r.ticker, name: r.name_zh ?? r.name ?? r.ticker }))

// ── 幂等护栏 ──────────────────────────────────────────────────────────────
// ≥1000 bars 且最新 bar <7 天 → 跳过（满 5 年且新鲜）；年轻标的（>0 但 <1000 bars
// 永久满足不了第一条）以 fetched_at 7 天新鲜度跳过。
function isFresh(ticker) {
  const row = rowByTicker.get(ticker, KIND)
  if (!row) return false
  let bars = []
  try { bars = JSON.parse(row.payload)?.bars ?? [] } catch { return false }
  if (!bars.length) return false
  const last = bars[bars.length - 1]?.date
  const lastMs = typeof last === 'string' ? new Date(`${last}T00:00:00Z`).getTime() : 0
  if (bars.length >= MIN_BARS) return Number.isFinite(lastMs) && Date.now() - lastMs < FRESH_MS
  return Date.now() - Number(row.fetched_at) < FRESH_MS
}

// ── 抽样验证（--verify）：3 只点名标的 bars 数/日期连续性/adjClose 覆盖率 ──────
// 日期连续判定：严格递增且相邻最大间隔 ≤ 20 自然日（最长闭市：2020 春节 A 股 11 天
// 自然日；真断档/停牌数月会显著超过 20 天被抓住）。
if (verify) {
  const named = ['AAPL', 'BHP.AX', '600519.SS']
  const total = db.prepare(`SELECT COUNT(*) AS n FROM stock_market WHERE kind = ?`).get(KIND).n
  console.log(`stock_market kind='${KIND}' 共 ${total} 行`)
  const seen = new Set()
  const printOne = (ticker) => {
    seen.add(ticker)
    const row = rowByTicker.get(ticker, KIND)
    if (!row) { console.log(`${ticker}: 无数据`); return }
    let p = {}
    try { p = JSON.parse(row.payload) } catch { console.log(`${ticker}: payload 损坏`); return }
    const bars = p?.bars ?? []
    let sorted = true
    let maxGap = 0
    for (let i = 1; i < bars.length; i++) {
      if (bars[i].date <= bars[i - 1].date) sorted = false
      const gap = (new Date(`${bars[i].date}T00:00:00Z`) - new Date(`${bars[i - 1].date}T00:00:00Z`)) / 86400_000
      if (gap > maxGap) maxGap = gap
    }
    const adjOk = bars.filter((b) => b.adjClose != null).length
    console.log(
      `${ticker}: bars=${bars.length}（≥1200: ${bars.length >= 1200 ? 'PASS' : 'FAIL'}）, ` +
      `日期${sorted ? '严格递增' : '乱序/重复!'}（最大间隔 ${maxGap.toFixed(0)} 天）, ` +
      `adjClose ${adjOk}/${bars.length}, ` +
      `区间 ${p.meta?.firstDate} → ${p.meta?.lastDate}（currency=${p.meta?.currency}）`,
    )
  }
  for (const t of named) printOne(t)
  if (named.every((t) => !rowByTicker.get(t, KIND))) {
    // 点名标的全缺（未 tracked 等）：随机抽 5 只有数据的补验
    console.log('点名标的全缺，改随机抽样：')
    const rows = db.prepare(`SELECT ticker FROM stock_market WHERE kind = ? ORDER BY random() LIMIT 5`).all(KIND)
    for (const r of rows) printOne(r.ticker)
  }
  if (!yes) process.exit(0)
}

const work = stocks.filter((s) => !isFresh(s.ticker)).slice(0, MAX)
console.log(
  `${stocks.length} 只 tracked 个股，${work.length} 只需要回填（≥${MIN_BARS} bars 且最新 bar <7 天，` +
  `或 fetched_at <7 天，跳过）`,
)
if (!yes) {
  for (const s of work.slice(0, 30)) console.log(`  待回填：${s.ticker}${s.name !== s.ticker ? `（${s.name}）` : ''}`)
  if (work.length > 30) console.log(`  …等 ${work.length - 30} 只`)
  console.log('dry-run（加 --yes 执行）')
  process.exit(0)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let done = 0, ok = 0, short = 0
const failed = [] // { ticker,err }

async function fetchOne(s) {
  let lastErr = null
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const { bars, meta } = await fetchYahooChart5y(s.ticker)
      if (!bars?.length) throw new Error('empty bars')
      writeRow.run(s.ticker, KIND, JSON.stringify({ source: 'yahoo', bars, meta }), Date.now())
      if (bars.length < MIN_BARS) short++
      ok++
      return
    } catch (err) {
      lastErr = err
      if (attempt < RETRIES) await sleep(RETRY_BACKOFF_MS[attempt])
    }
  }
  failed.push({ ticker: s.ticker, err: lastErr?.message ?? String(lastErr) })
}

const queue = [...work]
const worker = async () => {
  while (queue.length) {
    const s = queue.shift()
    await fetchOne(s)
    done++
    if (done % 25 === 0) console.log(`  进度 ${done}/${work.length}（成功 ${ok}，失败 ${failed.length}）`)
    await sleep(150) // 礼貌间隔：免费接口无配额，也避免连打触发 429
  }
}
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, work.length)) }, worker))

console.log(`完成：${work.length} 只中成功 ${ok}（其中 <${MIN_BARS} bars 的年轻/退市标的 ${short}）、失败 ${failed.length}`)
if (failed.length) {
  console.log(`失败清单（${failed.length}）：`)
  const list = failed.length <= 50 ? failed : failed.slice(0, 20)
  for (const f of list) console.log(`  ${f.ticker} — ${f.err}`)
  if (failed.length > 50) console.log(`  …等 ${failed.length - 20} 只`)
}
