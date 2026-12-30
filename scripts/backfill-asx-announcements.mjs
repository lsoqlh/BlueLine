#!/usr/bin/env node
// ASX 公告深回填首批执行器（零 LLM）。
//
// 背景：的「官方翻页机制出现后补历史」条件已满足——retrieval.mjs
//   fetchAsxAnnouncements 带 startDate 时走 statistics 全历史路径
//   （asx/v2/statistics/announcements.do 按 code×year 全量 + 最新 12 条两步
// resolveAsxPdfUrl 直链。
//
// 本脚本作用：批量深回填目标矿业票的公告候选（近 1 年窗口），候选经既有缓存
//   server/backfill-cache.json（asxStat / asxPdf，24h TTL）入站——announce 轮转
//   （announcement-statements.mjs 的 announcementCandidatesForTicker）与参数抽取
//   （extract-project-params.mjs 的 rawCandidatesForTicker）与 retrieval 同源消费，
//   重跑零新增请求（幂等：列表/直链缓存命中即不再发网络请求）。
//
//   成功数、线路判定（statistics=announcements.asx.com.au 直链 / mmd=cmfyapp 直链）、
//   缓存新增 vs 命中（新增=网络请求数）。
//
// 用法：
//   node scripts/backfill-asx-announcements.mjs                        # 目标宇宙（见下）
//   node scripts/backfill-asx-announcements.mjs --tickers=PLS.AX,LYC.AX
//   node scripts/backfill-asx-announcements.mjs --window-days=365      # 默认 365
//   node scripts/backfill-asx-announcements.mjs --concurrency=3        # 票级并行（默认 3）
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchAsxAnnouncements } from '../server/modules/collect/retrieval.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CACHE_FILE = join(__dirname, '..', 'server', 'backfill-cache.json')
const DAY_MS = 24 * 3600_000

// 目标宇宙：任务显式 10 票（PLS/LYC/MIN/RIO/BHP/FMG/IGO/ARU/LTR/SFR）+ 深研底座
// project_assets 澳矿 4 票（ASL/S32/SS1/SVL）+ 其余主要 track 矿业票 6 票。全部
// tracked=1 已核对（entities 表）。
const DEFAULT_TICKERS = [
  'PLS.AX', 'LYC.AX', 'MIN.AX', 'RIO.AX', 'BHP.AX', 'FMG.AX', 'IGO.AX',
  'ARU.AX', 'LTR.AX', 'SFR.AX', // 任务显式
  'ASL.AX', 'S32.AX', 'SS1.AX', 'SVL.AX', // 深研底座 project_assets（澳股，另有 601899.SS/ADT 非 .AX 不属本批）
  'EVN.AX', 'NST.AX', 'NEM.AX', 'ILU.AX', 'CXO.AX', 'PDN.AX', // 主要矿商补足 15-20 量级
]

const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const TICKERS = (tickersArg ? tickersArg.split('=')[1] : DEFAULT_TICKERS.join(','))
  .split(',').map((t) => String(t).trim().toUpperCase()).filter(Boolean)
const windowDays = Number((process.argv.find((a) => a.startsWith('--window-days=')) ?? '--window-days=365').split('=')[1])
const concurrency = Math.max(1, Math.min(6, Number((process.argv.find((a) => a.startsWith('--concurrency=')) ?? '--concurrency=3').split('=')[1])))

const today = new Date()
const endDate = today.toISOString().slice(0, 10)
const startMs = Date.now() - windowDays * DAY_MS
const startDate = new Date(startMs).toISOString().slice(0, 10)

function cacheCounts() {
  try {
    const c = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
    return {
      asxStat: Object.keys(c.asxStat ?? {}).length,
      asxPdf: Object.keys(c.asxPdf ?? {}).length,
      asxStatKeys: new Set(Object.keys(c.asxStat ?? {})),
      asxPdfKeys: new Set(Object.keys(c.asxPdf ?? {})),
    }
  } catch { return { asxStat: 0, asxPdf: 0, asxStatKeys: new Set(), asxPdfKeys: new Set() } }
}

const before = cacheCounts()
const newStatKeys = new Set()
const newPdfKeys = new Set()
let newestMissingCritical = null

async function runTicker(ticker) {
  const code = ticker.slice(0, -3)
  const t0 = Date.now()
  let articles = []
  let err = null
  try {
    articles = await fetchAsxAnnouncements(code, { startDate, endDate, count: 20 })
  } catch (e) {
    err = e
  }
  const statsSnap = cacheCounts()
  const nStat = [...statsSnap.asxStatKeys].filter((k) => !before.asxStatKeys.has(k) && !newStatKeys.has(k) && k.startsWith(`${code}|`)).map((k) => { newStatKeys.add(k); return k })
  const nPdf = [...statsSnap.asxPdfKeys].filter((k) => !before.asxPdfKeys.has(k) && !newPdfKeys.has(k) && k.startsWith(`${code}|`)).map((k) => { newPdfKeys.add(k); return k })
  const pdfResolved = articles.filter((a) => a?.pdfUrl).length
  // 线路判定：statistics 两步路径的直链 host = announcements.asx.com.au；markitdigital
  // 快路径直链 host = asx.api.cmfyapp.com
  const hostOf = (u) => { try { return new URL(u).hostname } catch { return '?' } }
  const hosts = [...new Set(articles.map((a) => hostOf(a.pdfUrl ?? a.url)).filter((h) => /asx/.test(h)))]
  const path = hosts.some((h) => h.endsWith('announcements.asx.com.au')) ? 'statistics'
    : hosts.some((h) => h.endsWith('cmfyapp.com')) ? 'mmd-5快路径' : 'mixed/未知'
  const ids = new Set(articles.map((a) => String(a.url ?? '').split('#ann-')[1] ?? '').filter(Boolean))
  console.log(`[asx-backfill] ${ticker.padEnd(8)} ${path.padEnd(14)} 条数=${String(articles.length).padStart(3)} (唯一ids=${String(ids.size).padStart(3)}) 候选PDF解析=${String(pdfResolved).padStart(2)} 列表请求=新增${nStat.length}/命中${2 - nStat.length < 0 ? 0 : 2 - nStat.length} 直链请求=新增${nPdf.length}/命中${Math.max(0, 12 - nPdf.length)} 耗时=${((Date.now() - t0) / 1000).toFixed(1)}s${err ? ` 错误=${err.message}` : ''}`)
  if (articles.length === 0 && err) newestMissingCritical = { ticker, msg: err.message }
  return { ticker, count: articles.length, pdfResolved, path, err: err?.message ?? null }
}

const queue = [...TICKERS]
const results = []
let cursor = 0
async function worker() {
  while (cursor < queue.length) {
    const t = queue[cursor++]
    results.push(await runTicker(t))
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, TICKERS.length) }, worker))

const end = cacheCounts()
console.log('─'.repeat(90))
console.log(`[asx-backfill] 窗口 ${startDate} ~ ${endDate}，目标 ${TICKERS.length} 票`)
for (const r of results) console.log(`[asx-backfill]   汇总 ${r.ticker}: ${r.count} 条（PDF ${r.pdfResolved}）${r.err ? `（${r.err}）` : ''}`)
console.log(`[asx-backfill] 缓存: asxStat 新增 ${newStatKeys.size} / 总 ${end.asxStat}；asxPdf 新增 ${newPdfKeys.size} / 总 ${end.asxPdf}`)
const totalDocs = results.reduce((s, r) => s + r.count, 0)
const totalPdf = results.reduce((s, r) => s + r.pdfResolved, 0)
console.log(`[asx-backfill] 合计: 公告候选 ${totalDocs} 条（唯一 idsId 近似），两步 PDF 直链解析 ${totalPdf} 条；网络新增请求 ${newStatKeys.size + newPdfKeys.size} 次（列表+条款页）`)
const statFail = results.filter((r) => r.path === 'mmd-5快路径' || r.count <= 5)
if (statFail.length) console.log(`[asx-backfill] ⚠ ${statFail.map((r) => r.ticker).join(', ')} 落在 5 条快路径（statistics 降级/空窗），见上` )
if (newestMissingCritical) console.log(`[asx-backfill] ⚠ ${newestMissingCritical.ticker} 完全失败: ${newestMissingCritical.msg}`)
console.log('[asx-backfill] 完成（重跑 24h 内应全部缓存命中=零新增请求）')
