#!/usr/bin/env node
// 商品历史事件库分层回填：把 GDELT/Wayback 免费历史锁进本地库，
// 之后 GDELT 对已回填窗口只做增量。
//
// 分层：
//   T0 里程碑：手写种子 + Wikipedia 词条 LLM 提取（任意年份深度）
//   T1 近期：GDELT DOC API 月窗口（每请求 ≥6s 限速 + 窗口磁盘缓存；疑似截断自动拆子窗口）
//   T2 深度：Wayback CDX 站点扫描 + 快照页标题提取（1 req/s 礼貌限速）
// 去重：dedupeEvents（bigram Jaccard，与全站同口径）对既有库 + 本轮。
// 两级事件存储：raw 层（summary=标题、major=0、enriched=0）零 LLM 成本批量入；
//   top-N 经 LLM 原位富化（同一事件 id 补中文标题/摘要/标签/实体链接，enriched=1）。
// 落库：persistState 增量 upsert + linkVerdict 证据裁决（商品实体标题 span 规则）。
//
// 幂等：窗口结果缓存进 server/backfill-cache.json（键 commodity:<ref>:<source>:<window>，
//   retrieval.mjs 的 stories 键不受影响）；事件 id = ev-<sha1(url)> 确定性生成，重跑不重复。
// 配额预算制（参照 backfill-stock-history.mjs）：
//   node scripts/backfill-commodity-history.mjs                                # dry-run 看计划
//   node scripts/backfill-commodity-history.mjs --yes                           # 执行
//   node scripts/backfill-commodity-history.mjs --yes --commodities=SPOT-SB,SPOT-REE \
//     --months=14 --max-gdelt-requests=250 --max-enrich=40 --budget-cny=10 \
//     --t1-source=mediastack   # GDELT IP 封禁时用 mediastack dated 分窗（both 默认）
//
// 红线：本脚本与本地 server 进程互斥（同一 SQLite）；GDELT 请求间隔 ≥6s（突发即封）——
// 实测：预检连续探测（<5s 间隔 ×5）触发 IP 级封禁，30min+ 内 429/丢连接不恢复
//   之后任何 GDELT 探测/回填都必须保持 ≥6s 间隔；ccmn 抓取低频礼貌；生产库上未验证前不要跑。
// 竞态：离线脚本不涉及 cron 合并协议；若未来把本管线并入服务端 cron，写回必须遵守
// runServerCron 尾部同款协议。
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { ensureSchemaExtras, assembleState, persistState } from '../server/shared/db/access.mjs'
import { gdeltArticles, mediastackNews } from '../server/modules/collect/retrieval.mjs'
import { isDupEvent, DAY_MS, fmtDay, usableImage } from '../server/modules/process/util.mjs'
import { llmJSON } from '../server/shared/llm.mjs'
import { recordLLMUsage, tokenCostCny } from '../server/shared/metering.mjs'
import { SYS, commodityMilestonesPrompt, commodityEnrichPrompt } from '../server/modules/predict/prompts.mjs'
import { COMMODITY_ENTITY_TERMS, commodityTitleEvidence, evidenceTickersWith, buildDynamicEntityTerms } from '../server/modules/process/ticker-entities.mjs'
import { STOCK_TOPICS } from '../server/modules/process/stock-topics.mjs'
import { TAXONOMY } from '../server/modules/process/taxonomy.mjs'
import { LIMITS } from '../server/shared/limits.mjs'
import { isNegativeHit } from '../server/modules/collect/commodity-terms.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

const yes = process.argv.includes('--yes')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (m == null) return dflt
  const v = m.split('=')[1]
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v
}
const MONTHS = arg('months', 14)
const MAX_GDELT_REQUESTS = arg('max-gdelt-requests', LIMITS.retrieval.gdeltDocDailyCap)
const MAX_MEDIASTACK_REQUESTS = arg('max-mediastack-requests', 120) // T1 替代源：GDELT IP 封禁时用它（¥0.03/次，dated 实测 14 个月可达）
const T1_SOURCE = String(arg('t1-source', 'both'))   // gdelt | mediastack | both
const MAX_ENRICH = arg('max-enrich', 40)          // 每品种 LLM 富化条数上限
const BUDGET_CNY = arg('budget-cny', 10)          // 本次运行 LLM 花费上限（0=不限）
const MAX_WAYBACK_PAGES = arg('max-wayback-pages', 12) // 每 host 快照页抓取上限
const GDELT_MAX_RECORDS = 250                      // GDELT artlist 单请求上限
// 并发：mediastack 并发窗口数（实测免费 key 并发 20 全 200；品种间始终并发，此参数控 T1 窗口级并发）
const CONCURRENCY = arg('concurrency', 8)
// GDELT 显式日期范围窗口独立于 mediastack：实测 7 天显式范围即报
// "TIMESPAN is too large"（且本机 IP 封禁后任何请求 429），GDELT 窗口用 7 天
//（与交接文档实测的"一周窗口 75 篇封顶"一致）；mediastack 保持 30 天窗口省请求数。
const GDELT_WINDOW_DAYS = 7
const MS_WINDOW_DAYS = 30                          // mediastack T1 月窗口
const UA = 'Mozilla/5.0 (compatible; blueline-commodity-backfill/0.1)'
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
// 与 materialize.mjs refreshSecondsForServer 同口径（urg 1-5 → 6h/3h/1h/30m/15m）
const REFRESH_SECONDS = [0, 21600, 10800, 3600, 1800, 900]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex')

// 简单信号量：控制 I/O 并发（mediastack/LLM fetch 并发，同步代码 Node 单线程天然安全）。
function semaphore(n) {
  let count = 0
  const queue = []
  const acquire = () => new Promise((resolve) => {
    if (count < n) { count++; resolve() }
    else queue.push(resolve)
  })
  const release = () => {
    count--
    const next = queue.shift()
    if (next) { count++; next() }
  }
  return { acquire, release }
}
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, (i + 1) * n))
const slugForSource = (name) => String(name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40) || 'unknown'

// ── 品种注册表：已抽到 server/modules/collect/commodity-registry.mjs──
// 该模块含全部品种元数据/story 定义/种子事件，并被 cron 商品专题保障（index.mjs）与
// scripts/ensure-commodity-stories.mjs 共享——改品种/story 定义只改那一处。
import { COMMODITIES } from '../server/modules/collect/commodity-registry.mjs'

// ── 磁盘缓存（扩展 backfill-cache.json，键 commodity:<ref>:<source>:<window>）──
const CACHE_FILE = join(__dirname, '../server/backfill-cache.json')
let cache = { stories: {}, commodity: {} }
try {
  const loaded = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
  cache = { ...loaded, stories: loaded.stories ?? {}, commodity: loaded.commodity ?? {} }
} catch { /* 首次运行 */ }
function saveCache() {
  const tmp = `${CACHE_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify({ ...cache, savedAt: new Date().toISOString() }))
  renameSync(tmp, CACHE_FILE)
}
const cacheGet = (key) => cache.commodity[key] ?? null
const cacheSet = (key, value) => { cache.commodity[key] = value; saveCache() }

// ── 速率与预算 ──────────────────────────────────────────────────────────────
let gdeltRequests = 0
let lastGdeltAt = 0
async function gdeltRateLimited(query, span, maxrecords) {
  const wait = lastGdeltAt + LIMITS.retrieval.gdeltDocMinIntervalMs - Date.now()
  if (wait > 0) await sleep(wait)
  lastGdeltAt = Date.now()
  gdeltRequests++
  return gdeltArticles(query, { startdatetime: span.startdatetime, enddatetime: span.enddatetime, maxrecords })
}
let lastWaybackAt = 0
async function waybackRateLimited() {
  const interval = 1000 / LIMITS.retrieval.waybackCdxRps
  const wait = lastWaybackAt + interval - Date.now()
  if (wait > 0) await sleep(wait)
  lastWaybackAt = Date.now()
}
let runSpendCny = 0
function onUsage(provider, usage) {
  recordLLMUsage(provider, usage)
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens ?? 0)
  const output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens ?? 0)
  runSpendCny += tokenCostCny(provider, usage, input, output)
}
const overBudget = () => BUDGET_CNY > 0 && runSpendCny >= BUDGET_CNY

const gdeltTs = (d) => `${fmtDay(d).replace(/-/g, '')}000000`
// GDELT 日期窗口：独立 startdatetime/enddatetime 参数（GDELT DOC 2.0 不支持单参数区间；
// 原 "YYYYMMDD000000-YYYYMMDD000000" 拼进 timespan 会被拒绝（"The TIMESPAN is too large."）；
// 商品 T1 全量回填曾中招，已修复。
const spanFor = (start, end) => ({ startdatetime: gdeltTs(start), enddatetime: gdeltTs(end) })
function isoFromGdelt(seendate) {
  const s = String(seendate ?? '')
  if (/^\d{8}T\d{6}Z$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`
  const t = +new Date(s)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}
function isoFromWaybackTs(ts) {
  const s = String(ts ?? '')
  if (!/^\d{14}$/.test(s)) return null
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T00:00:00Z`
}
function normDateOnly(d) {
  const s = String(d ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  // 未来日期护栏：里程碑是已发生事件，date 必须 ≤ 今天（本地时区）。
  // 曾把「将于 生效」的禁令生效日误当事件发生日落库，污染首页流水账。
  const now = new Date()
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  if (s > today) return null
  return s
}

// ── 信源注册（与 materialize.registerStateSources 同口径：id = live:<outlet slug>）──
const registeredSources = new Map()
function registerSource(a) {
  const domain = String(a?.domain ?? '').trim()
  if (!domain) return null
  const id = `live:${slugForSource(domain)}`
  if (!registeredSources.has(id)) registeredSources.set(id, { id, name: domain, tier: 'mainstream', score: 50, url: a?.url ?? null })
  return id
}

// ── T0：Wikipedia 词条 → LLM 里程碑提取 ─────────────────────────────────────
async function fetchWikiText(page, lang) {
  const host = lang === 'zh' ? 'zh.wikipedia.org' : 'en.wikipedia.org'
  const url = `https://${host}/w/api.php?action=parse&page=${encodeURIComponent(page)}&prop=wikitext&format=json&formatversion=2&origin=*`
  try {
    await waybackRateLimited()
    const res = await fetch(url, { headers: { 'User-Agent': UA } })
    if (!res.ok) return ''
    const body = await res.json()
    return String(body?.parse?.wikitext ?? '')
      .replace(/\{\{[\s\S]*?\}\}/g, ' ')
      .replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1')
      .replace(/<ref[\s\S]*?<\/ref>/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
  } catch (err) {
    console.log(`[t0] wiki(${lang}) ${page} failed: ${err.message}`)
    return ''
  }
}

async function t0Milestones(c) {
  const seeds = c.seeds.map((s) => ({
    id: `ev-${sha1(`${c.ref}:seed:${s.title}`).slice(0, 20)}`,
    date: s.date,
    title: s.title,
    summary: s.summary ?? '',
    major: true,
    enriched: true,
    tags: ['markets.resources'],
    tickers: [c.ref],
    sourceIds: [],
  }))
  let wikiText = ''
  for (const [lang, page] of Object.entries(c.wikiPages)) {
    wikiText += await fetchWikiText(page, lang)
    if (wikiText.length > 24000) break
  }
  if (!wikiText.trim() || overBudget()) return seeds
  console.log(`[t0] ${c.ref} wiki text ${wikiText.length} chars → LLM 里程碑提取`)
  try {
    const out = await llmJSON(SYS, commodityMilestonesPrompt({ nameZh: c.nameZh, nameEn: c.nameEn, seeds, wikiText }), undefined, { onUsage })
    const evs = (out?.events ?? []).map((e) => {
      const date = normDateOnly(e?.date)
      if (!date || !e?.title) return null
      const tags = (Array.isArray(e?.tags) ? e.tags : []).filter((t) => TAXONOMY.includes(t))
      return {
        id: `ev-${sha1(`${c.ref}:wiki:${date}:${e.title}`).slice(0, 20)}`,
        date,
        title: String(e.title).slice(0, 240),
        summary: String(e?.summary ?? '').slice(0, 600),
        major: true,
        enriched: true,
        tags: tags.length ? tags : ['markets.resources'],
        tickers: [c.ref],
        sourceIds: [],
      }
    }).filter(Boolean)
    console.log(`[t0] ${c.ref} wiki → ${evs.length} 条里程碑`)
    return [...seeds, ...evs]
  } catch (err) {
    console.log(`[t0] ${c.ref} LLM 失败（非致命，退回种子）：${err.message}`)
    return seeds
  }
}

// ── T1：GDELT DOC 7 天窗口（限速 + 缓存 + 截断拆窗 + IP 封禁熔断）──────────
let gdeltFailsInARow = 0
let gdeltDead = false
const GDELT_CIRCUIT_BREAK = 3 // 连续失败 N 次判 IP 封禁，本运行禁用 GDELT（省重试时间+不维持封禁）

// 预检探针：一次最小请求判 GDELT 可用性（本机 IP 封禁实锤）。
// 不可用时本运行直接全走 mediastack——用户确认：商品种类少（~20），两年回填
// 也只需几十次 dated 请求（¥0.03/次），成本可忽略。探针用裸 fetch 不重试，
// 20s 超时，避免 gdeltArticles 的 8/16/24s 退避白等一分钟。
async function gdeltPreflight() {
  if (T1_SOURCE === 'mediastack') { gdeltDead = true; return }
  try {
    const url = 'https://api.gdeltproject.org/api/v2/doc/doc?mode=artlist&format=json' +
      '&query=china&timespan=7d&maxrecords=5&sort=datedesc'
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) })
    const data = await res.json()
    gdeltDead = !(Array.isArray(data?.articles) && data.articles.length > 0)
    console.log(`[t1] GDELT 预检${gdeltDead ? '失败' : `通过（${data.articles.length} 条）`}${gdeltDead ? ' → 本运行只用 mediastack' : ''}`)
  } catch (err) {
    gdeltDead = true
    console.log(`[t1] GDELT 预检失败（${err.message.slice(0, 60)}）→ 本运行只用 mediastack`)
  }
}

async function t1Window(c, query, start, end) {
  const key = `commodity:${c.ref}:gdelt:${query}:${fmtDay(start)}`
  const cached = cacheGet(key)
  if (cached) return { articles: cached, cached: true }
  if (gdeltRequests >= MAX_GDELT_REQUESTS) return { articles: [], budgetStop: true }
  let arts = []
  try {
    arts = await gdeltRateLimited(query, spanFor(start, end), GDELT_MAX_RECORDS)
    gdeltFailsInARow = 0
  } catch (err) {
    gdeltFailsInARow++
    console.log(`[t1] ${c.ref} gdelt "${query}" ${fmtDay(start)} failed (non-fatal): ${err.message.slice(0, 100)}`)
    if (gdeltFailsInARow >= GDELT_CIRCUIT_BREAK) {
      console.log(`[t1] ${c.ref} GDELT 连续失败 ${gdeltFailsInARow} 次 → 本运行禁用 GDELT（IP 封禁？mediastack 继续）`)
      return { articles: [], budgetStop: true, circuitBroken: true }
    }
    return { articles: [], cached: false }
  }
  // 疑似截断（返回打满上限）：拆 3×10 天子窗口重拉，各自独立缓存
  if (arts.length >= GDELT_MAX_RECORDS) {
    console.log(`[t1] ${c.ref} "${query}" ${fmtDay(start)} 打满 ${GDELT_MAX_RECORDS} 条，拆子窗口重拉`)
    const sub = []
    for (let i = 0; i < 3; i++) {
      const s = new Date(+start + i * 10 * DAY_MS)
      const e = new Date(Math.min(+start + (i + 1) * 10 * DAY_MS, +end))
      const r = await t1Window(c, query, s, e)
      if (r.budgetStop) return { articles: [], budgetStop: true }
      sub.push(...r.articles)
    }
    arts = sub
  }
  cacheSet(key, arts)
  return { articles: arts, cached: false }
}

async function t1Gdelt(c, months) {
  if (gdeltDead) {
    console.log(`[t1] ${c.ref} GDELT 已禁用（预检失败），跳过——mediastack 全量覆盖`)
    return []
  }
  const end = new Date()
  const start = new Date(Date.now() - months * 30 * DAY_MS)
  const seen = new Set()
  const articles = []
  let budgetStop = false
  for (let t = +start; t < +end; t += GDELT_WINDOW_DAYS * DAY_MS) {
    const ws = new Date(t)
    const we = new Date(Math.min(t + GDELT_WINDOW_DAYS * DAY_MS, +end))
    for (const q of c.gdeltQueries) {
      if (budgetStop) break
      const r = await t1Window(c, q, ws, we)
      if (r.budgetStop) { budgetStop = true; console.log(`[t1] ${c.ref} GDELT 请求预算用完（${MAX_GDELT_REQUESTS}），剩余窗口下次再跑（幂等）`); break }
      for (const a of r.articles) {
        const key = a.url ?? a.title
        if (!key || seen.has(key)) continue
        seen.add(key)
        articles.push(a)
      }
      if (r.articles.length) console.log(`[t1] ${c.ref} "${q}" ${fmtDay(ws)}→${fmtDay(we)} +${r.articles.length}${r.cached ? ' (cache)' : ''}`)
    }
  }
  return articles
}

// ── T1 替代源：mediastack dated 分窗（GDELT IP 封禁时的退路；深度实测 48 个月+可达）──
// GDELT+mediastack 双源成本优化：GDELT 免费先拉（7 天窗口），mediastack 只补
// "该 30 天窗口内 GDELT 覆盖 < N 篇"的缺口（--t1-ms-skip-covered 默认 30）。
// 覆盖统计读 GDELT 窗口缓存（键 commodity:<ref>:gdelt:*），GDELT 被封禁时缓存空 → mediastack 全量。
const MS_SKIP_COVERED = arg('t1-ms-skip-covered', 30)
let msRequests = 0
function gdeltCoveredCount(ref, ws, we) {
  let n = 0
  for (const [key, val] of Object.entries(cache.commodity ?? {})) {
    const m = key.match(new RegExp(`^commodity:${ref}:gdelt:.*:(\\d{4}-\\d{2}-\\d{2})$`))
    if (!m || !Array.isArray(val)) continue
    if (m[1] >= ws && m[1] < we) n += val.length
  }
  return n
}

async function t1Mediastack(c, months) {
  const end = new Date()
  const start = new Date(Date.now() - months * 30 * DAY_MS)
  const seen = new Set()
  const articles = []
  // 先收集所有窗口×查询任务，再并发跑（semaphore 控并发；窗口独立可并发，mediastack 实测并发 20 全 200）
  const tasks = []
  for (let t = +start; t < +end; t += MS_WINDOW_DAYS * DAY_MS) {
    const ws = fmtDay(new Date(t))
    const we = fmtDay(new Date(Math.min(t + MS_WINDOW_DAYS * DAY_MS, +end)))
    if (gdeltCoveredCount(c.ref, ws, we) >= MS_SKIP_COVERED) {
      console.log(`[t1-ms] ${c.ref} ${ws}→${we} GDELT 已覆盖，跳过 mediastack（省配额）`)
      continue
    }
    for (const q of c.gdeltQueries) tasks.push({ ws, we, q })
  }
  const sem = semaphore(CONCURRENCY)
  let budgetStop = false
  await Promise.all(tasks.map(async ({ ws, we, q }) => {
    await sem.acquire()
    try {
      if (budgetStop || msRequests >= MAX_MEDIASTACK_REQUESTS) return
      const lang = /[一-鿿]/.test(q) ? 'zh' : 'en'
      const key = `commodity:${c.ref}:mediastack:${lang}:${ws}`
      const cached = cacheGet(key)
      let arts
      if (cached) {
        arts = cached
      } else {
        try {
          arts = await mediastackNews({ keywords: q, languages: lang, dateFrom: ws, dateTo: we, limit: 100 }, { force: true })
          msRequests++
          cacheSet(key, arts)
        } catch (err) {
          console.log(`[t1-ms] ${c.ref} "${q}" ${ws} failed (non-fatal): ${err.message.slice(0, 100)}`)
          arts = []
        }
      }
      for (const a of arts) {
        const k = a.url || a.title
        if (!k || seen.has(k)) continue
        seen.add(k)
        articles.push(a)
      }
      if (arts.length) console.log(`[t1-ms] ${c.ref} "${q}" ${ws}→${we} +${arts.length}${cached ? ' (cache)' : ''}`)
    } finally {
      sem.release()
    }
  }))
  if (msRequests >= MAX_MEDIASTACK_REQUESTS) console.log(`[t1-ms] ${c.ref} mediastack 预算用完（${MAX_MEDIASTACK_REQUESTS}），剩余窗口下次再跑（幂等）`)
  return articles
}

// ── T2：Wayback CDX 路径扫描 + 快照页标题（ccmn 文章页可抓、频道页 403）──────
async function t2Wayback(c, fromTs, toTs) {
  if (!c.wayback?.length) return []
  const out = []
  for (const { urlPrefix } of c.wayback) {
    const cdx = `https://web.archive.org/cdx/search/cdx?url=${urlPrefix}&matchType=prefix&output=json&fl=timestamp,original,statuscode&filter=statuscode:200&collapse=urlkey&from=${fromTs}&to=${toTs}&limit=80`
    let rows = null
    for (let attempt = 0; attempt < 3 && rows == null; attempt++) {
      try {
        await waybackRateLimited()
        const res = await fetch(cdx, { headers: { 'User-Agent': UA } })
        if (res.status === 503) throw new Error('CDX 503')
        const body = await res.json().catch(() => null)
        rows = Array.isArray(body) ? body.slice(1) : []
      } catch (err) {
        if (attempt === 2) { console.log(`[t2] ${urlPrefix} CDX failed, skip (non-fatal): ${err.message}`); rows = [] }
        else await sleep(2000 * (attempt + 1))
      }
    }
    if (!rows.length) { console.log(`[t2] ${urlPrefix}: 无可用快照，跳过`); continue }
    console.log(`[t2] ${urlPrefix}: ${rows.length} 条快照索引，取最近 ${MAX_WAYBACK_PAGES} 页`)
    const recent = rows.slice(-MAX_WAYBACK_PAGES).reverse()
    for (const [ts, orig] of recent) {
      if (overBudget()) break
      try {
        await waybackRateLimited()
        const page = await fetch(`https://web.archive.org/web/${ts}id_/${orig}`, { headers: { 'User-Agent': BROWSER_UA } })
        if (!page.ok) continue
        const html = await page.text()
        const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
          ?.replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
          // 站点后缀清理："7月28日锑市行情评述-长江有色金属网" → 前半段
          ?.split(/[-_|｜]/)[0]?.trim()
        if (!title) continue
        const date = isoFromWaybackTs(ts)
        // 商品标题 span 预检：标题不提品种的页面不进该品种时间线（与 linkVerdict 同口径）
        if (!commodityTitleEvidence(c.ref, title)) continue
        out.push({ title, url: orig, domain: urlPrefix.split('/')[0], seendate: date, image: null })
      } catch (err) {
        console.log(`[t2] ${urlPrefix} ${ts} fetch failed: ${err.message.slice(0, 80)}`)
      }
    }
  }
  return out
}

// ── 组装：raw 事件 + 富化 top-N ────────────────────────────────────────────
// 垃圾域名黑名单（mediastack 检索的电商/聚合垃圾站，标题命中关键词但语义无关）。
const DOMAIN_BLACKLIST = new Set([
  'elperiodicodelecuador.com', // 电商/零件站（校验实测混入）
])

function toRawEvents(articles, c, tickerDict, companySymbols) {
  const out = []
  for (const a of articles) {
    const url = a?.url ?? ''
    const date = isoFromGdelt(a?.seendate) ?? isoFromWaybackTs(a?.seendate)
    if (!url || !date || !a?.title) continue
    // 域名黑名单 + 负向排除（如锂的「锂离子电池/充电宝」下游词，成簇噪音）
    try {
      const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase()
      if (DOMAIN_BLACKLIST.has(host)) continue
    } catch { /* 非法 URL 继续走 */ }
    if (isNegativeHit(c.ref, a.title)) continue
    out.push({
      id: `ev-${sha1(url).slice(0, 20)}`,
      date,
      title: String(a.title).slice(0, 240),
      summary: '', // raw 层：富化时补写
      major: false,
      enriched: false,
      tags: [],
      tickers: [
        ...(commodityTitleEvidence(c.ref, a.title) ? [c.ref] : []),
        // 纯代码标题匹配：明确点名的矿企 ticker 一并挂上（零 LLM），
        // 落库时经 linkVerdict 复裁，仅 evidence 链接进该公司的个股页。
        ...evidenceTickersWith({ title: a.title }, tickerDict, companySymbols),
      ],
      sourceIds: registerSource(a) ? [registerSource(a)] : [],
      ...(usableImage(a.image) ? { imageUrl: usableImage(a.image) } : {}),
    })
  }
  return out
}

// 负向排除（isNegativeHit 从 server/modules/collect/commodity-terms.mjs 导入）：标题命中下游/生活/盘面词视为无关。

async function enrichTopN(c, events, maxEnrich) {
  const raw = events.filter((e) => e.enriched === false).sort((a, b) => +new Date(b.date) - +new Date(a.date))
  const n = Math.min(maxEnrich, raw.length)
  if (!n) return events
  console.log(`[enrich] ${c.ref} 富化 ${n}/${raw.length} 条 raw（预算 ¥${BUDGET_CNY}，已用 ¥${runSpendCny.toFixed(2)}）`)
  for (const batch of chunk(raw.slice(0, n), 12)) {
    if (overBudget()) { console.log(`[enrich] ${c.ref} LLM 预算用完，剩余 raw 保持未富化（幂等，下次再跑）`); break }
    try {
      const res = await llmJSON(SYS, commodityEnrichPrompt({ nameZh: c.nameZh, nameEn: c.nameEn, taxonomy: TAXONOMY, events: batch.map((e) => ({ id: e.id, date: e.date, title: e.title, url: '' })) }), undefined, { onUsage })
      const rows = Array.isArray(res?.events) ? res.events : []
      // 索引对齐守卫：prompt 回传无 id、纯按输入顺序一一对应
      // 条数不齐即位置不可信，整批跳过（不部分采信，防错位误标富化）。
      if (rows.length !== batch.length) {
        console.log(`[enrich] ${c.ref} 批次返回 ${rows.length}/${batch.length} 条，整批跳过（不部分采信）`)
        continue
      }
      rows.forEach((row, i) => {
        // 对齐语义：prompt 回传按输入 events 索引对齐（row.id 分支已废）
        const target = batch[i]
        if (!target || target.enriched) return
        // 相关性否决：LLM 判 relevant=false 的无关事件（电商/生活/电池火灾/盘面综述等）标记丢弃，
        // 不入专题时间线。target.irrelevant 会被后续主流程用来从 story.events 剔除。
        if (row.relevant === false) { target.irrelevant = true; return }
        if (row.title) target.title = String(row.title).slice(0, 240)
        if (row.summary) target.summary = String(row.summary).slice(0, 600)
        if (row.major) target.major = true
        const tags = (Array.isArray(row.tags) ? row.tags : []).filter((t) => TAXONOMY.includes(t)).slice(0, 3)
        if (tags.length) target.tags = tags
        const tickers = [...new Set([...(target.tickers ?? []), ...(Array.isArray(row.tickers) ? row.tickers : [])])].slice(0, 8)
        if (tickers.length) target.tickers = tickers
        for (const s of Array.isArray(row.sources) ? row.sources : []) {
          // 重构后 LLM 产 src（文章索引）不产 url；商品富化输入无文章索引，src 全 null，
          // 信源 url 留 null（商品历史事件的"信源"是检索源域名，不是具体文章链接）
          const sid = registerSource({ domain: s?.name, url: null })
          if (sid && !(target.sourceIds ?? []).includes(sid)) target.sourceIds = [...(target.sourceIds ?? []), sid]
        }
        if (row.title && row.summary) target.enriched = true
      })
    } catch (err) {
      console.log(`[enrich] ${c.ref} 批次失败（非致命）：${err.message.slice(0, 120)}`)
    }
  }
  return events
}

// ── 窗口化去重（实测优化：dedupeEvents 全池扫描在 83k 存量上每品种阻塞
//    事件循环 5-20 分钟——1000 候选 vs 83k 存量实测 >300s。阻塞期间 LLM/检索的超时
//    定时器积压，解阻后 timers 相位先于 poll 相位执行，已到达的响应被过期 abort 抢先
// 丢弃 → 假超时风暴（三次 exit 13 死亡 + 的成簇 [retrieval] timeout
// 都是它）。候选只对「同月 + 前后 2/1 个月」窗口内的存量与本轮已留事件去重
//    isDupEvent 全部带日期规则（≤45 天）被覆盖；>60 天的跨期重发极少，且时间线里
//    隔年同题事件更可能是两个真事件，窗口化语义反而更稳。）──
function dedupeWindowed(candidates, existing) {
  const buckets = new Map()
  const monthOf = (d) => { const m = String(d ?? '').slice(0, 7); return /^\d{4}-\d{2}$/.test(m) ? m : null }
  const push = (map, e) => { const m = monthOf(e?.date); if (m) { if (!map.has(m)) map.set(m, []); map.get(m).push(e) } }
  for (const e of existing ?? []) push(buckets, e)
  const keptMap = new Map()
  const kept = []
  for (const e of candidates ?? []) {
    if (!e?.title || !e?.date) continue
    const m = monthOf(e.date)
    const months = []
    if (m) {
      const [y, mo] = m.split('-').map(Number)
      for (let dm = -2; dm <= 1; dm++) {
        const d = new Date(Date.UTC(y, mo - 1 + dm, 15))
        months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`)
      }
    } else {
      months.push(...buckets.keys())
    }
    const pool = []
    for (const mm of months) {
      for (const o of buckets.get(mm) ?? []) pool.push(o)
      for (const o of keptMap.get(mm) ?? []) pool.push(o)
    }
    if (isDupEvent(e, pool)) continue
    kept.push(e)
    push(keptMap, e)
  }
  return kept
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
ensureSchemaExtras(db) // 幂等：补 events.enriched 等增量列

// 防 Node 26 退出码 13（unsettled top-level await）：实测三次——DeepSeek/mediastack
// 超时风暴期间事件循环被清空，顶层 await 未决直接干净退出（exit code 13，无信号无异常，
// wrap 探针证实），整批已完成品种全丢。挂一个 ref'd 心跳把循环钉住：超时退避/重试的
// 定时器照常触发，run 缓慢但完整地穿过上游故障窗口；正常运行不受影响（结束时清除）。
const loopKeepalive = setInterval(() => {}, 30000)
process.on('exit', (code) => console.log(`[exit] code ${code}`))

const picks = String(arg('commodities', COMMODITIES.map((c) => c.ref).join(','))).split(',').map((s) => s.trim().toUpperCase())
const selected = COMMODITIES.filter((c) => picks.includes(c.ref))
if (!selected.length) { console.error(`未知品种：${picks.join(',')}（可选 ${COMMODITIES.map((c) => c.ref).join(',')}）`); process.exit(1) }

const windowCount = Math.ceil((MONTHS * 30) / GDELT_WINDOW_DAYS)
const msWindowCount = Math.ceil((MONTHS * 30) / MS_WINDOW_DAYS)
console.log(`商品历史回填${yes ? '' : '（dry-run，加 --yes 执行）'}：${selected.map((c) => c.ref).join(' + ')} · ${MONTHS} 个月 · T1 源=${T1_SOURCE}（GDELT ${GDELT_WINDOW_DAYS}d×${windowCount} 窗 / mediastack ${MS_WINDOW_DAYS}d×${msWindowCount} 窗，GDELT 覆盖≥${MS_SKIP_COVERED} 篇的窗跳过 mediastack）· GDELT 预算 ${MAX_GDELT_REQUESTS} 次（≥${LIMITS.retrieval.gdeltDocMinIntervalMs / 1000}s 间隔）· LLM 预算 ¥${BUDGET_CNY}`)

const existingEvents = db.prepare(`SELECT id, date, title, summary FROM events`).all()
const state = assembleState(db)
const sourceIds = new Set(state.sources.map((s) => s.id))

// raw 层挂公司实体（零 LLM，纯代码标题匹配）：与 persistState 同口径构建动态证据字典
// （种子 ∪ entities 表名称 ∪ STOCK_TOPICS 白名单名），只对标题跑 evidenceTickersWith 命中
// 的公司 ticker 一并挂上——persistState 的 writeEvent 会再经 linkVerdict 复裁，仅 evidence 落链。
const entityRows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases FROM entities`).all()
const tickerDict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)
const companySymbols = Object.keys(tickerDict).filter((sym) => !Object.prototype.hasOwnProperty.call(COMMODITY_ENTITY_TERMS, sym))

// GDELT 预检一次（本机 IP 封禁时整个运行直接走 mediastack，不浪费重试时间）
if (yes && T1_SOURCE !== 'mediastack') await gdeltPreflight()

// 品种间并发：各品种 I/O（mediastack/LLM/wiki）并发，同步代码（db 写入/state 修改）Node 单线程串行安全。
// 每个品种改的是不同 story.id，state.stories 并集安全；existingEvents 是共享去重池，push 同步原子。
let runLinkStats = { evidence: 0, rejected: 0, unverified: 0 }
await Promise.all(selected.map(async (c) => {
  console.log(`\n── ${c.ref} ${c.nameZh} ──`)
  // 商品实体（type='commodity'，ticker=合成代码；persistState 的实体 upsert 硬编码 'company'，这里直写）
  db.prepare(`
    INSERT OR IGNORE INTO entities (ref, type, name, name_zh, aliases, ticker, featured, tracked, metadata, status, urgency, query, query_en, started_at, last_refreshed_ms, next_refresh_in, updated_at)
    VALUES (?, 'commodity', ?, ?, ?, ?, 1, 1, ?, 'active', 3, ?, ?, ?, 0, 0, ?)
  `).run(c.ref, c.nameEn, c.nameZh, JSON.stringify(c.aliases), c.ref,
    JSON.stringify({ tags: c.story.tags }), c.story.query, c.story.queryEn, c.story.startedAt, new Date().toISOString())

  if (yes && !overBudget()) {
    const t0 = await t0Milestones(c)
    const t1 = [
      ...(T1_SOURCE !== 'gdelt' ? await t1Mediastack(c, MONTHS) : []),
      ...(T1_SOURCE !== 'mediastack' ? await t1Gdelt(c, MONTHS) : []),
    ]
    const toTs = new Date().toISOString().slice(0, 8).replace(/-/g, '')
    const fromTs = new Date(Date.now() - MONTHS * 30 * DAY_MS).toISOString().slice(0, 8).replace(/-/g, '')
    const t2 = await t2Wayback(c, fromTs, toTs)
    const raw = [...toRawEvents(t1, c, tickerDict, companySymbols), ...toRawEvents(t2, c, tickerDict, companySymbols)]
    console.log(`[summary] ${c.ref} T0 ${t0.length} 条 · T1 ${t1.length} 篇 · T2 ${t2.length} 篇 → raw ${raw.length} 条`)

    const fresh = dedupeWindowed([...t0, ...raw], existingEvents)
    if (fresh.length < t0.length + raw.length) console.log(`[dedupe] ${t0.length + raw.length} → ${fresh.length} 条（含既有库去重 ${t0.length + raw.length - fresh.length}）`)
    for (const e of fresh) existingEvents.push({ id: e.id, date: e.date, title: e.title, summary: e.summary ?? '' })

    const enriched = await enrichTopN(c, fresh, MAX_ENRICH)

    // 专题（kind='topic'）：已有则按 id 并集事件，无则新建追加在 state 末尾
    const prevIds = new Set((state.stories.find((s) => s.id === c.story.id)?.events ?? []).map((e) => e.id))
    const story = state.stories.find((s) => s.id === c.story.id) ?? {
      id: c.story.id, kind: 'topic', ...c.story, events: [], lastRefreshed: 0, nextRefreshIn: 0,
    }
    // 相关性否决：LLM 判 relevant=false 的事件从专题时间线剔除（不入 story.events，但仍留在 events 表供全局检索）。
    const relevantEvents = enriched.filter((e) => !e.irrelevant)
    const irrelevantCount = enriched.length - relevantEvents.length
    if (irrelevantCount) console.log(`[relevant] ${c.ref} 剔除 ${irrelevantCount} 条无关事件（电商/生活/盘面综述等）`)
    story.events = dedupeWindowed([...story.events, ...relevantEvents], [])
      .sort((a, b) => +new Date(a.date) - +new Date(b.date))
    story.lastRefreshed = Date.now()
    story.nextRefreshIn = REFRESH_SECONDS[story.urgency] ?? 3600
    story.updatedByAgent = 'backfill-commodity-history'
    story.tags = (Array.isArray(story.tags) ? story.tags : []).filter((t) => TAXONOMY.includes(t))
    if (!state.stories.some((s) => s.id === story.id)) state.stories.push(story)
    const newCount = story.events.filter((e) => !prevIds.has(e.id)).length
    console.log(`[persist] ${c.ref} 专题「${story.title}」事件总数 ${story.events.length}（本次新增 ${newCount}，富化 ${relevantEvents.filter((e) => e.enriched).length} 条）`)
    // 每品种完成即落库：persistState 若只在脚本末尾跑一次，进程中途异常退出会丢掉全部
    // 已完成品种（实测：DeepSeek 超时窗口期两次把 offline 脚本打穿
    // 顶层 await 未决直接退出，两次中断、全部品种零落库）。persistState 幂等全量
    // upsert，state 由 assembleState 全量组装、不会误删 server 并发新建的专题；多调只多
    // 几秒全量写，换已完成品种落袋为安。
    for (const s of registeredSources.values()) if (!sourceIds.has(s.id)) { state.sources.push(s); sourceIds.add(s.id) }
    const { linkStats } = persistState(db, state)
    runLinkStats.evidence += linkStats.evidence
    runLinkStats.rejected += linkStats.rejected
    runLinkStats.unverified += linkStats.unverified
    console.log(`[persist-now] ${c.ref} 已即时落库（累计裁决 evidence ${runLinkStats.evidence} / rejected ${runLinkStats.rejected} / unverified ${runLinkStats.unverified}）`)
  } else {
    const story = state.stories.find((s) => s.id === c.story.id)
    console.log(`[plan] ${c.ref}：T0 种子 ${c.seeds.length} + wiki 提取 · T1 源=${T1_SOURCE}（GDELT ${windowCount} 窗 / mediastack ≤${msWindowCount} 窗）×${c.gdeltQueries.length} 查询 · T2 [${(c.wayback ?? []).map((w) => w.urlPrefix).join(', ') || '无'}] · 富化 ≤${MAX_ENRICH} 条${story ? `（既有专题 ${story.events.length} 条事件，将按 id 并集）` : '（新专题）'}`)
  }
}))

// 信源并入 state（只增不删，与前端契约一致）——每品种 persist-now 已同步新增信源，
// 此处兜底同步一次并做最终落库（幂等）。
for (const s of registeredSources.values()) if (!sourceIds.has(s.id)) state.sources.push(s)

if (yes) {
  const { linkStats } = persistState(db, state)
  runLinkStats.evidence += linkStats.evidence
  runLinkStats.rejected += linkStats.rejected
  runLinkStats.unverified += linkStats.unverified
  console.log(`\n已落库：${state.stories.length} 个专题视图 · 信源 ${state.sources.length} · 链接裁决 evidence ${runLinkStats.evidence} / rejected ${runLinkStats.rejected} / unverified ${runLinkStats.unverified}`)
  console.log(`本次花费：GDELT ${gdeltRequests} 次请求 · LLM ¥${runSpendCny.toFixed(3)}${BUDGET_CNY > 0 ? `（预算 ¥${BUDGET_CNY}）` : ''}`)
} else {
  console.log(`\ndry-run 未执行。用 --yes 执行（--months / --max-gdelt-requests / --max-enrich / --budget-cny 可调）。`)
}
clearInterval(loopKeepalive)
db.close()
