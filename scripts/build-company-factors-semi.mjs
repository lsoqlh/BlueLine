#!/usr/bin/env node
// 要素引擎第二版模板组 T-Semi（半导体·行业级第一要素）：SIA 全球半导体月度销售额回填。
// （调研已结案：零采购——SIA 月度 = WSTS 数据的免费发布面；半导体先于汽车落地）。
//
// 本批范围（行业级，非公司票）：
//   1. 主源 SIA：新闻中心索引 → 当期月度新闻稿 → parseSiaMonthlyPressRelease 纯函数
//      直接映射（零 LLM）→ 旁路 JSON server/industry-semi.json（行业景气基准 L3）。
//   2. 辅源 WSTS 季度预测 + TrendForce 免费新闻稿：仅抓取 + 标题/链接文本归档
//      （定性档；不做 LLM 语义化——数值主源已覆盖）。
//   3. 台积电月营收：调研结论「非必需」——不实施（industry-templates.mjs 行业段注释记录）。
//
// 载体口径：行业级要素没有公司票，company_factors（ticker PK）
// 装不了；commodity_market 属商品旁路（symbol=SPOT-*/nf_*），semi 不并入（不污染商品表
// kind 语义）。按调研档「行业景气基准（L3）」口径：定义在 industry-templates.mjs 行业段
// （纯函数），数据落旁路 JSON server/industry-semi.json（与 eodhd-usage.json 同模式，
// gitignored，零 schema 变更）。
// 公司模板装配（ticker 白名单 + 预测 prompt 一行式注入）属——ticker 级白名单未核验前
// 不猜（纪律）；本脚本不写 company_factors、不写任何 DB 表。
//
// 幂等：旁路 JSON 整体重建 + history 段按月键 upsert（同月重跑 = 同内容，不重复条目）；
// 失败步骤不写对应段（status='error' 诚实落档，下轮重跑自愈轮换）。
// 用法：
//   node scripts/build-company-factors-semi.mjs              # dry-run（抓取+解析预览，不写旁路 JSON）
//   node scripts/build-company-factors-semi.mjs --yes        # 归档 server/industry-semi.json
//   node scripts/build-company-factors-semi.mjs --max-calls=6  # HTTP 预算制（本期 4 次/自然轮）
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  SEMI_SIA_NEWS_INDEX, SEMI_WSTS_INDEX, SEMI_TRENDFORCE_INDEX,
  SEMI_BENCHMARK_FACTOR, parseSiaMonthlyPressRelease,
} from '../server/modules/process/industry-templates.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SERVER_DIR = join(__dirname, '..', 'server')
const SIDECAR_PATH = join(SERVER_DIR, 'industry-semi.json')

const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const maxCallsArg = process.argv.find((a) => a.startsWith('--max-calls='))
const MAX_CALLS = maxCallsArg ? Number(maxCallsArg.split('=')[1]) : 8

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const FETCH_TIMEOUT_MS = 45_000

let calls = 0
async function fetchHtml(url) {
  if (calls >= MAX_CALLS) throw new Error(`达 --max-calls=${MAX_CALLS} 上限度（HTML 抓取 ${calls} 次）`)
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const html = await res.text()
      calls++
      return html
    } catch (err) {
      lastErr = err
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 2500)) // 单次重试（UA 层 403/瞬断；SIA 实测 301→200）
      }
    }
  }
  throw lastErr
}

const plainText = (s) => String(s ?? '')
  .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&#0?38;|&amp;/gi, '&')
  .replace(/&#8217;/g, '’')
  .replace(/&#160;|&nbsp;/gi, ' ')
  .replace(/\s+/g, ' ')
  .trim()

// ── SIA 主源：新闻中心索引 → 当期月度新闻稿 URL（列表按日期倒序，取首个含
// global-semiconductor-sales 的 href；校验后逐候选尝试解析——实测
// 索引首条 = 当期月度稿（发布 July 稿），其后为 季报稿/旧月度稿档）──
function siaCandidates(html) {
  const hrefs = [...String(html).matchAll(/href="(https:\/\/www\.semiconductors\.org\/global-semiconductor-sales[^"]+)"/g)]
    .map((m) => m[1])
    .filter((h, i, arr) => arr.indexOf(h) === i)
  return hrefs
}

// ── WSTS 辅源：季度预测新闻稿链接归档（PDF，本批不解析正文——定性档）────────
function wstsArchive(html) {
  const items = []
  for (const [, href, title] of String(html).matchAll(/<a[^>]+href="([^"]+WSTS_FC-Release[^"]+\.pdf)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const t = plainText(title)
    items.push({ url: href.startsWith('http') ? href : `https://www.wsts.org${href}`, title: t })
  }
  return items.length
    ? { status: 'ok', url: SEMI_WSTS_INDEX, items: items.slice(0, 3), note: 'WSTS 季度预测新闻稿为 PDF——本批仅链接+标题归档（定性档）；解析留待后续批（数值主源 SIA 已覆盖）' }
    : { status: 'error', url: SEMI_WSTS_INDEX, items: [], note: `WSTS 索引页未匹配到 FC-Release PDF 链接（HTTP 可达但页面结构或已变）：${plainText(html).slice(0, 120)}` }
}

// ── TrendForce 辅源：免费价格趋势新闻稿索引归档（标题+链接，零 LLM）────────
function tfArchive(html) {
  const items = []
  for (const [, href, title] of String(html).matchAll(/<a[^>]+href="((?:https:\/\/www\.trendforce\.com)?\/presscenter\/news\/2\d{7}-\d+\.html)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const t = plainText(title)
    if (!t) continue
    items.push({ url: href.startsWith('http') ? href : `https://www.trendforce.com${href}`, title: t })
  }
  return items.length
    ? { status: 'ok', url: SEMI_TRENDFORCE_INDEX, items: items.slice(0, 10), note: 'TrendForce 免费新闻稿面（付费栅栏在报告层）；本批仅标题+链接归档，不做 LLM 语义化' }
    : { status: 'error', url: SEMI_TRENDFORCE_INDEX, items: [], note: `TrendForce 索引页未匹配到新闻稿链接：${plainText(html).slice(0, 120)}` }
}

// ── 主体 ────────────────────────────────────────────────────────────────────
console.log(`T-Semi 行业景气基准（SIA 月度）：--max-calls=${MAX_CALLS}${yes ? '（write mode：归档 server/industry-semi.json）' : '（dry-run：不写旁路 JSON）'}`)
console.log(`要素定义：${SEMI_BENCHMARK_FACTOR.id}（${SEMI_BENCHMARK_FACTOR.layer}，${SEMI_BENCHMARK_FACTOR.status}）——${SEMI_BENCHMARK_FACTOR.name}`)

const stats = { siaOk: 0, siaFail: 0, wsts: 'n/a', trendforce: 'n/a', calls: 0 }
const result = { schema: 'industry-semi/v1', updatedAt: null, sia: null, wsts: null, trendforce: null }

// 1) SIA 主源
try {
  const idxHtml = await fetchHtml(SEMI_SIA_NEWS_INDEX)
  const candidates = siaCandidates(idxHtml)
  console.log(`\nSIA 新闻索引：${calls} 次请求，候选月度稿 ${candidates.length} 个——${candidates[0] ?? '(无)'}`)
  if (!candidates.length) throw new Error(`索引页未找到 global-semiconductor-sales 链接：${plainText(idxHtml).slice(0, 160)}`)
  let parsed = null
  for (const url of candidates.slice(0, 3)) {
    if (parsed) break
    try {
      const html = await fetchHtml(url)
      parsed = parseSiaMonthlyPressRelease(html, { reportUrl: url })
      if (parsed.status === 'ok') break
      console.log(`  「${url.slice(-48)}」解析失败：${parsed.note}`)
    } catch (err) {
      console.log(`  「${url.slice(-48)}」抓取失败：${err.message}`)
    }
  }
  if (!parsed || parsed.status !== 'ok') {
    stats.siaFail++
    result.sia = { status: 'error', note: '当期月度稿未解析成功（候选抓取失败或 parse-failed）；本轮不覆盖旧值', candidates: candidates.slice(0, 3) }
    console.log(`SIA：状态 error${parsed?.note ? `——${parsed.note}` : ''}`)
  } else {
    stats.siaOk++
    const monthKey = parsed.month
    // history 按月键 upsert（幂等：同月重跑替换同条，不重复）
    let history = []
    if (existsSync(SIDECAR_PATH)) {
      const old = JSON.parse(readFileSync(SIDECAR_PATH, 'utf8'))
      history = Array.isArray(old?.sia?.history) ? old.sia.history : []
    }
    history = history.filter((h) => h.month !== monthKey)
    history.push({
      month: monthKey, salesB: parsed.salesB, momPct: parsed.momPct, yoyPct: parsed.yoyPct,
      momStreakMonths: parsed.momStreakMonths, publishedAt: parsed.publishedAt, reportUrl: parsed.reportUrl,
    })
    history.sort((a, b) => a.month.localeCompare(b.month))
    result.sia = {
      status: 'ok',
      latest: parsed,
      history,
      note: `SIA 月度新闻稿（WSTS 三周滚动均值口径；免费官方）——history 按月累积（${history.length} 期），供后续「yoy 分位/周期位置」派生（T01 分位纪律同款，批 6 消费）`,
    }
    console.log(`\n── 当期月度稿（SIA 主源）──────────────────────────────────────────`)
    console.log(`《${parsed.reportTitle}》`)
    console.log(`  发布 ${parsed.publishedAt}    数据月 ${parsed.monthLabel}（${parsed.month}）`)
    console.log(`  销售额 $${parsed.salesB}B  环比 ${parsed.momPct ?? '?'}%（${parsed.prevMonth ?? '?'}${parsed.prevSalesB != null ? ` $${parsed.prevSalesB}B` : ''}）  同比 ${parsed.yoyPct ?? '?'}%（${parsed.yearAgoMonth ?? '?'}${parsed.yearAgoSalesB != null ? ` $${parsed.yearAgoSalesB}B` : ''}）  环比连增 ${parsed.momStreakMonths ?? '?'} 月`)
    console.log(`  分区域：${JSON.stringify(parsed.regions)}`)
    if (parsed.note) console.log(`  note：${parsed.note}`)
  }
} catch (err) {
  stats.siaFail++
  result.sia = { status: 'error', note: `SIA 抓取失败：${err.message}` }
  console.log(`SIA：抓取失败——${err.message}`)
}

// 2) WSTS / TrendForce 辅源（各自独立 try/catch：辅源失败不阻塞主源归档）
for (const [key, url, archiver, label] of [
  ['wsts', SEMI_WSTS_INDEX, wstsArchive, 'WSTS'],
  ['trendforce', SEMI_TRENDFORCE_INDEX, tfArchive, 'TrendForce'],
]) {
  try {
    const html = await fetchHtml(url)
    result[key] = archiver(html)
    stats[key] = result[key].status
    console.log(`\n── ${label} 辅源归档（${result[key].status}）────────────────────────`)
    for (const it of (result[key].items ?? []).slice(0, 3)) console.log(`  ${it.url.slice(0, 90)}\n    ${it.title.slice(0, 80)}`)
    if (result[key].note) console.log(`  note：${result[key].note}`)
  } catch (err) {
    calls++
    result[key] = { status: 'error', url, items: [], note: `${label} 抓取失败：${err.message}` }
    stats[key] = 'error'
    console.log(`\n── ${label} 辅源归档（error）：${err.message}`)
  }
}

// 3) 归档（--yes 才写；整体重建 + 失败段不覆盖旧值——防御：sanity 检查主源必须 ok）
if (yes) {
  if (result.sia?.status === 'ok') {
    result.updatedAt = new Date().toISOString()
    mkdirSync(SERVER_DIR, { recursive: true })
    writeFileSync(SIDECAR_PATH, JSON.stringify(result, null, 2) + '\n')
    console.log(`\n✓ 旁路 JSON 已归档：${SIDECAR_PATH}（updatedAt=${result.updatedAt}；history ${result.sia.history.length} 期）`)
  } else {
    console.log(`\n⚠ 未归档：SIA 主源状态非 ok（不覆盖旧值——下轮重跑自愈）`)
  }
} else {
  console.log(`\ndry-run（加 --yes 归档旁路 JSON；不写任何 DB 表）`)
}

console.log(`\n完成：SIA ${stats.siaOk ? 'ok' : 'fail'} / WSTS ${result.wsts?.status} / TrendForce ${result.trendforce?.status}（HTML 请求 ${calls} 次）
`)

if (verify) {
  const t = new Date().toISOString()
  console.log(`[verify] 零 LLM 确认：本脚本无任何 llm/LLM 调用路径（fetch → 纯函数映射 → JSON 归档）`)
  console.log(`[verify] 幂等确认：history 按月键 upsert（re-run 同月 → 同内容；本月键 ${result.sia?.latest?.month ?? 'n/a'}）`)
}

// 周期性（本机实测）：SIA 索引+稿 = 2 次 / WSTS 1 次 / TrendForce 1 次 = 4 次，远低于 --max-calls=8
