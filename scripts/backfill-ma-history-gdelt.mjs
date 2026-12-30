#!/usr/bin/env node
// 要素引擎：公司并购史回填（GDELT DOC 免费档，零 LLM）。
// （按公司名 "acquisition OR merger"
//   分窗口检索；复用 server/modules/collect/retrieval.mjs 既有 gdeltArticles——零新检索源）。
//
// 范围：/ 模板白名单 ∪ project_assets 项目档案公司（深研矿票）∪ 可扩展
//   --companies= 显式名单（ticker 逗号分隔）。全部 tracked 口径，名字取 entities.name。
// 窗口：GDELT DOC artlist 日期窗口用独立 startdatetime/enddatetime 参数
//   （YYYYMMDDHHMMSS；先例 backfill_images_from_sources.mjs dayWindow。注意不能再把
//   "YYYYMMDD000000-YYYYMMDD000000" 拼进 timespan——会被确定性拒绝
// "The TIMESPAN is too large."，首跑 19 家全中招，已修）
//   默认近 90 天分 3 窗（每窗 1 月），
//   每窗 maxrecords=60；跨窗 URL 去重。GDELT 索引只覆盖约近 3 个月——「并购史」= 近期
//   并购/收购相关报道快照，非公司全史（诚实口径，note 内标注窗口）。
// 查询："{公司名}" AND (acquisition OR merger OR acquire OR acquiring OR takeover OR merged)
//   按 dispatch "acquisition OR merger" 展开若干动词形态，未加公司别名（只查官方名，
//   防误链他司——实体名由 backfill-entity-names 管线维护）。
//
// 落库：company_factors 旁路表 payload.industry.maHistory（GDELT 只是 fetch 层回流，
// 不进 story 视图——与 同款旁路纪律；幂等键：同 asOf 日 + 同窗口 → 跳过，不重复烧
//   GDELT 日配额）。行不存在时建最小行 {ticker, industry:{maHistory}, builtAt}，已有行合并
//   industry 各字段不动。URL 全部来自 GDELT API 返回（零编造 URL——无 LLM 参与）。
//
// 预算：LIMITS.retrieval.gdeltDocDailyCap（默认 150 请求/日）+ min interval 6s 限速；
//   --max-requests= 硬防呆；超帽停止并如实报告已完成/未完成。
//
// 用法：
//   node scripts/backfill-ma-history-gdelt.mjs                        # dry-run：只列公司+预计请求数
//   node scripts/backfill-ma-history-gdelt.mjs --yes                  # 执行回填
//   node scripts/backfill-ma-history-gdelt.mjs --yes --companies=SFR.AX,BHP.AX
//   node scripts/backfill-ma-history-gdelt.mjs --yes --days=180 --windows=6
//   node scripts/backfill-ma-history-gdelt.mjs --yes --force          # 无视同日 TTL 强制重跑
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { LIMITS } from '../server/shared/limits.mjs'
import { T01_TICKERS, T04_TICKERS } from '../server/modules/process/industry-templates.mjs'
import { gdeltArticles } from '../server/modules/collect/retrieval.mjs'

const yes = process.argv.includes('--yes')
const force = process.argv.includes('--force')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (m == null) return dflt
  const v = m.split('=')[1]
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v
}
const DAYS = arg('days', 90)
const WINDOWS = arg('windows', 3)
const MAX_RECORDS = arg('max-records', 60)
const MAX_REQUESTS = Math.max(1, arg('max-requests', LIMITS.retrieval.gdeltDocDailyCap))
const TTL_MS = 24 * 3600_000 // 同日同窗跳过（幂等：不重复烧 GDELT 日配额）
const companiesArg = process.argv.find((a) => a.startsWith('--companies='))
const ONLY = companiesArg ? new Set(companiesArg.split('=')[1].split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)) : null

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
db.exec(`CREATE TABLE IF NOT EXISTS company_factors (
  ticker     TEXT NOT NULL REFERENCES entities(ticker) ON DELETE CASCADE,
  payload    TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (ticker)
)`)

const jsonParse = (s, dflt) => { try { return JSON.parse(s) } catch { return dflt } }
const readRow = db.prepare(`SELECT payload FROM company_factors WHERE ticker = ?`)
const writeRow = db.prepare(`INSERT INTO company_factors (ticker, payload, fetched_at) VALUES (?, ?, ?)
  ON CONFLICT(ticker) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 范围：/ ∪ project_assets ∪ --companies= ──────────────────────────
const tracked = db.prepare(`SELECT ticker, name FROM entities WHERE type='company' AND tracked = 1 AND ticker IS NOT NULL`).all()
const trackedMap = new Map(tracked.map((r) => [String(r.ticker).toUpperCase(), String(r.name ?? r.ticker)]))
const projRefs = db.prepare(`SELECT DISTINCT company_ref FROM project_assets`).all().map((r) => r.company_ref)
const scope = ONLY
  ? [...ONLY]
  : [...new Set([...T01_TICKERS, ...T04_TICKERS, ...projRefs])]
const companies = scope
  .map((t) => t.toUpperCase())
  .filter((t) => trackedMap.has(t))
  .sort()

const fmtDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }).format // YYYY-MM-DD
const gdeltTs = (d) => `${String(d).slice(0, 10).replace(/-/g, '')}000000`

// windows: 近 DAYS 天切 WINDOWS 窗（升序），返回 [{start,end}]（UTC date）
function buildWindows() {
  const now = new Date(Date.now() - WINDOWS * 0) // 立即对齐
  const endD = new Date(now.getTime())
  const stepMs = Math.floor((DAYS * 86400_000) / WINDOWS)
  const out = []
  for (let i = WINDOWS - 1; i >= 0; i--) {
    const start = new Date(endD.getTime() - stepMs)
    out.push({
      start: fmtDay(start),
      end: fmtDay(new Date(endD.getTime() - 1000)), // 与下一窗无缝不重叠
    })
    endD.setTime(start.getTime())
  }
  return out.reverse().slice(-WINDOWS)
}

// ── GDELT 限速 + 请求计数（与 backfill-commodity-history 同口径）───────────
let gdeltRequests = 0
let lastGdeltAt = 0
async function gdeltRateLimited(query, { start, end }) {
  const wait = lastGdeltAt + LIMITS.retrieval.gdeltDocMinIntervalMs - Date.now()
  if (wait > 0) await sleep(wait)
  lastGdeltAt = Date.now()
  gdeltRequests++
  if (gdeltRequests > MAX_REQUESTS) throw new Error(`GDELT 日请求超帽（>${MAX_REQUESTS}）`)
  // 窗口必须用独立 startdatetime/enddatetime 参数（GDELT DOC 2.0 没有「区间」单参数；
  // 原 "YYYYMMDD000000-YYYYMMDD000000" 拼进 timespan 被确定性拒绝
  // "The TIMESPAN is too large."——首跑 19 家 × 3 窗全中招，已修）。
  return gdeltArticles(query, {
    startdatetime: gdeltTs(start),
    enddatetime: gdeltTs(end),
    maxrecords: MAX_RECORDS,
  })
  // 注：retrieval 层 gdeltArticles 自带 429 重试（6/12/24s 退避 ×4）+ 限速页识别；
  // 200-非 JSON 错误文本（TIMESPAN/error 类）现在直抛原文，不再按限速白烧 42s。
  // 全失败上抛——caller 如实转 status:'error'，绝不吞成空覆盖（retrieval 同款纪律）。
}

// ── 单公司窗口检索 → 行 ────────────────────────────────────────────────────
async function fetchCompany(ticker, name, windows) {
  const span = `${windows[0].start}~${windows[windows.length - 1].end}`
  const items = []
  let lastError = null
  for (const w of windows) {
    const q = `"${name}" AND (acquisition OR merger OR acquire OR acquiring OR takeover OR merged)`
    let arts = null
    try {
      arts = await gdeltRateLimited(q, w)
    } catch (err) {
      if (String(err?.message ?? '').includes('超帽')) throw err
      lastError = String(err?.message ?? err)
      console.log(`  [gdelt] ${ticker} ${w.start}~${w.end} 窗口检索失败（非致命）：${lastError}`)
      continue
    }
    for (const a of arts ?? []) items.push({
      title: String(a?.title ?? '').trim(),
      url: String(a?.url ?? '').trim(),
      domain: String(a?.domain ?? '').trim(),
      seendate: String(a?.seendate ?? ''), // 20260730T143000Z
      language: String(a?.language ?? '').trim(),
    })
    await sleep(300)
  }
  // 诚实纪律（retrieval.mjs 同款）：请求失败/限速 ≠ 无覆盖——绝不把 API 错误当
  // no-results 落库（首跑 19 家全 429 曾误写 no-results，已修正）。
  if (lastError && !items.length) {
    return {
      status: 'error', asOf: new Date().toISOString(), windowDays: DAYS, windowSpan: span,
      windows: windows.map((w) => `${w.start}~${w.end}`),
      query: `"${name}" AND (acquisition OR merger OR acquire OR acquiring OR takeover OR merged)`,
      items: [], urlOk: true,
      error: lastError,
      note: `GDELT 检索失败：${lastError}——窗口未取回，非「无数据」结论；下次运行自动重试（TTL 跳过只看 ok/no-results）`,
    }
  }
  const seen = new Set()
  const merged = []
  for (const it of items) {
    if (!it.url || seen.has(it.url)) continue
    seen.add(it.url)
    merged.push(it)
  }
  merged.sort((a, b) => (b.seendate ?? '').localeCompare(a.seendate ?? ''))
  const urlOk = merged.every((it) => /^https?:\/\//.test(it.url)) // 零编造 URL（全部 GDELT 返回）
  return {
    status: merged.length ? 'ok' : 'no-results',
    asOf: new Date().toISOString(),
    windowDays: DAYS,
    windowSpan: span,
    windows: windows.map((w) => `${w.start}~${w.end}`),
    query: `"${name}" AND (acquisition OR merger OR acquire OR acquiring OR takeover OR merged)`,
    items: merged.slice(0, 80),
    urlOk,
    note: merged.length
      ? `GDELT 近 ${DAYS} 天并购/收购相关报道 ${merged.length} 条（窗口跨度 ${span}；GDELT 免费档只索引近 3 个月，非公司全史）`
      : `GDELT 近 ${DAYS} 天无 "acquisition OR merger" 命中（窗口跨度 ${span}；中文源/小众公司覆盖有限，不作结论）`,
  }
}

// ── 落库：合并写 industry.maHistory，其他字段不动 ────────────────────────
function writeHistory(ticker, maHistory) {
  const row = readRow.get(ticker)
  const payload = row ? jsonParse(row.payload, null) ?? { ticker } : { ticker }
  const industry = payload.industry ?? {}
  industry.maHistory = maHistory
  payload.industry = industry
  payload.builtAt = payload.builtAt ?? new Date().toISOString()
  writeRow.run(ticker, JSON.stringify(payload), Date.now())
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
;(async () => {
  const windows = buildWindows()
  const span = `${windows[0].start}~${windows[windows.length - 1].end}`
  console.log(`范围 ${companies.length} 家公司（T01/T04 ∪ project_assets${ONLY ? ' ∪ 显式名单' : ''}）；窗口 ${WINDOWS} 个 × ~${Math.round(DAYS / WINDOWS)} 天（${span}）；每窗 maxrecords=${MAX_RECORDS}`)
  console.log(`预计 GDELT 请求 ${companies.length * windows.length} 次（日配额 ${LIMITS.retrieval.gdeltDocDailyCap}）；模式：${yes ? '执行' : 'dry-run（加 --yes 才检索写库）'}\n`)

  const stats = { ok: 0, noResults: 0, skipped: 0, ttlSkip: 0, failed: 0, requests: 0, items: 0 }
  for (const ticker of companies) {
    const name = trackedMap.get(ticker)
    const prev = jsonParse(readRow.get(ticker)?.payload ?? null, null)?.industry?.maHistory
    // 幂等 TTL 跳过只对 ok/no-results（真实取回过结果）；status:'error' 下一轮自动重试。
    if (!force && prev?.status !== 'error' && prev?.asOf && Date.now() - +new Date(prev.asOf) < TTL_MS && prev.windowSpan === span) {
      console.log(`[${ticker}] ${name} → 同日已回填（asOf=${String(prev.asOf).slice(0, 10)}）→ 跳过（幂等，零请求）`)
      stats.ttlSkip++
      continue
    }
    if (!yes) {
      console.log(`[${ticker}] ${name} → dry-run（预计 ${windows.length} 次请求）`)
      stats.skipped++
      continue
    }
    try {
      const r = await fetchCompany(ticker, name, windows)
      writeHistory(ticker, r)
      stats.requests += windows.length
      stats.items += r.items.length
      if (r.status === 'ok') stats.ok++
      else if (r.status === 'error') stats.failed++
      else stats.noResults++
      console.log(`[${ticker}] ${name} → ${r.status}（${r.items.length} 条${r.items.length ? '：' + r.items.slice(0, 3).map((i) => String(i.title).slice(0, 44)).join(' / ') : ''}）`)
    } catch (err) {
      if (String(err?.message ?? '').includes('超帽')) {
        console.error(`\n[停止] GDELT 日请求超帽（已发 ${gdeltRequests} 次，cap ${MAX_REQUESTS}）——本批完成 ${stats.ok + stats.noResults} 家，剩余未跑；次日续跑幂等续接`)
        break
      }
      console.log(`[${ticker}] ${name} → 失败：${err.message}`)
      stats.failed++
    }
  }
  console.log(`\n── 汇总 ──\n公司 ${companies.length} 家：ok ${stats.ok} / no-results ${stats.noResults} / 失败 ${stats.failed} / TTL 跳过 ${stats.ttlSkip} / dry-run ${stats.skipped}`)
  console.log(`GDELT 请求 ${gdeltRequests} 次（本次运行计数；cap ${MAX_REQUESTS}），并购史条目 ${stats.items} 条`)
  db.close()
  process.exit(0)
})()
