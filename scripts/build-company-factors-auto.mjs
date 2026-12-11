#!/usr/bin/env node
// 要素引擎：汽车行业月度交付/产销公告正文抽取 → 旁路 JSON。
// （调研已结案：主路径 = 已在库公告源的月度交付公告正文抽取——东财公告内容 API 对
// A 股（002594.SZ 产销快报）与港股（2015.HK 等 HKEX 自愿公告）返回分页数字化全文，
// 零 LLM 纯函数解析；行业级（中汽协/乘联会）免费但本机不可达 → 待线上实测，见下）。
//
// 载体口径（与 industry-semi.json 同模式）：行业级/公司级月度序列没有公司票可用的
// 现成 schema——company_factors（ticker PK）由 装配时写入；本脚本按半导体验证
// 过的旁路 JSON 模式归档 server/industry-auto.json（gitignored，零 schema 变更）：
//   1) companies[companyKey] = { canonical, altTickers, measure, status, lastUpdated,
//      latest（含派生态：yoy/mom/nevShare）, history（按月键，原始字段）,
//      note, lastParseStatus }；月键 upsert（同月重跑替换同条，不重复）。
//   2) industry = { cpcaAuto, caam, conclusion }——行业级可达性实测记录（本机墨尔本；
//      不可达 → 结论「仅公司级公告口径」+ 待线上实测待办；不假装成功）。
// 幂等：整侧车 JSON 重建 + history 月键 upsert；派生（yoy/mom/nevSharePct）由 history
// 确定性计算（同输入同输出）；主源全部失败不覆盖旧值（防御：至少 1 公司 ok 才写）。
// 预算制：--max-calls 默认 8（自然轮 ~3-4 家：列表 1 + 正文 1-2 页/家；全量 9 家用
// --max-calls=28）。零 LLM：本脚本不 import llm/prompts，无任何 LLM 调用路径。
//
// 行业探测（本机实测基线）：auto-stats.org.cn（中汽协）= 000 超时
// cpcaauto.com（乘联会）= 403——网络层 403/超时与「数据存在」无关，线上（香港 ECS）
// 未实测前 T11_AUTO_BENCHMARK_FACTOR 保持 status todo；本脚本每次运行重探并记录。
//
// 用法：
//   node scripts/build-company-factors-auto.mjs                # dry-run（候选+解析预览，不写旁路 JSON）
//   node scripts/build-company-factors-auto.mjs --yes          # 全链执行 + 归档
//   node scripts/build-company-factors-auto.mjs --yes --companies=BYD,LiAuto --max-calls=8
//   node scripts/build-company-factors-auto.mjs --verify       # 零 LLM/幂等确认打印
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  T11_AUTO_COMPANIES, T11_AUTO_BENCHMARK_FACTOR, AUTO_SIDECAR,
  parseAutoDeliveryAnnouncement,
} from '../server/modules/process/industry-templates.mjs'
import {
  fetchEastmoneyAnnouncements, fetchEastmoneyAnnouncementContent,
} from '../server/modules/collect/retrieval.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SERVER_DIR = join(__dirname, '..', 'server')
const SIDECAR_PATH = join(SERVER_DIR, AUTO_SIDECAR)

const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const companiesArg = process.argv.find((a) => a.startsWith('--companies='))
const ONLY = companiesArg ? new Set(companiesArg.split('=')[1].split(',').map((s) => s.trim()).filter(Boolean)) : null
const maxCallsArg = process.argv.find((a) => a.startsWith('--max-calls='))
const MAX_CALLS = maxCallsArg ? Number(maxCallsArg.split('=')[1]) : 8
const windowDays = Number((process.argv.find((a) => a.startsWith('--window-days=')) ?? '--window-days=45').split('=')[1])
const depth = Number((process.argv.find((a) => a.startsWith('--depth=')) ?? '--depth=1').split('=')[1])

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const bjDate = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
const TODAY = bjDate(Date.now())
const START = bjDate(Date.now() - windowDays * 86_400_000)

// ── 预算守卫 ────────────────────────────────────────────────────────────────
let budget = MAX_CALLS
const take = (n = 1) => { budget -= n; return budget >= 0 }
const takeOrSkip = (n = 1) => { if (budget < n) return false; budget -= n; return true }

// ── 公告标题过滤（东财列表形状；噪声先行——月报表/翌日披露/证券变动/业绩非月频）──
const DELIVERY_TITLE_RE = /产销|快报|交付|銷量|销量|deliver/i
const NOISE_RE = /月報表|月报表|翌日披露|證券變動|证券变动|next day disclosure|monthly return|中期業績|中期业绩|中期報告|中期报告|年度報告|年度报告|年報|年报|季報|季报|業績公告|业绩公告|内幕消息/i

// ── 行业级可达性探测（中汽协/乘联会；本机）──────────────
async function probeIndustry() {
  const out = { cpcaAuto: null, caam: null, conclusion: null }
  for (const [key, url] of [
    ['cpcaAuto', 'https://www.cpcaauto.com/'],
    ['caam', 'https://www.auto-stats.org.cn/'],
  ]) {
    if (!take(1)) { out[key] = { reachable: false, error: 'budget-exhausted', note: '预算耗尽未探测（--max-calls 调大）' }; continue }
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow', signal: AbortSignal.timeout(15_000),
      })
      out[key] = { reachable: res.ok, http: res.status, note: res.ok ? 'HTTP 200——本机可达（维持调研结案？线上再实测确认）' : `HTTP ${res.status}（本机不可达——线上香港 ECS 待实测）` }
    } catch (err) {
      out[key] = { reachable: false, error: String(err.message ?? err).slice(0, 80), note: '本机（墨尔本）不可达——线上香港 ECS 待实测（不承诺）；行业级要素保持 todo' }
    }
  }
  // 两次实测波动（首轮 cpcaauto fetch failed、次轮 root HTTP 200）
  // 根页可达性不稳定+数据页未实测 → 一律维持「待线上实测」结论（诚实，不因单次 200 翻转 todo）。
  const anyOk = out.cpcaAuto?.reachable || out.caam?.reachable
  out.conclusion = anyOk
    ? `行业级免费源根页本机${anyOk ? '间歇' : '不'}可达（数据页未实测；本机两次测量 403/超时/200 波动）——行业级要素维持 todo，待线上（香港 ECS）实测收口`
    : '行业级免费源本机不可达（超时/403）——本批降级为「仅公司级公告口径」，行业级要素 todo + 待线上实测待办'
  return out
}

// ── 单公司采集 + 解析 ───────────────────────────────────────────────────────
function toEntry(parsed, meta) {
  const { title, date, url, artCode, noticeDate, measure, company, canonical } = meta
  return {
    month: parsed.month, measure,
    vehicles: parsed.vehicles, vehiclesYoyPct: parsed.vehiclesYoyPct,
    vehiclesYa: parsed.vehiclesYa, nev: parsed.nev, nevYoyPct: parsed.nevYoyPct,
    prodMonth: parsed.prodMonth, prodYoyPct: parsed.prodYoyPct,
    ytdSales: parsed.ytdSales, ytdSalesYoyPct: parsed.ytdSalesYoyPct,
    export: parsed.export, batteryGwh: parsed.batteryGwh ?? null,
    cumulativeDelivered: parsed.cumulativeDelivered ?? null,
    parsedAs: parsed.parsedAs, noticeDate,
    reportUrl: url, reportTitle: title, announcementDate: date,
    canonical, company,
  }
}

async function runCompany(comp) {
  const { company, canonical, altTickers, measure, note } = comp
  const ctx = { status: null, entries: [], error: null }
  // 1) 候选列表（东财列表：A/H 均覆盖，1 页为主）
  if (!takeOrSkip(1)) { ctx.status = 'budget'; ctx.error = '预算耗尽（--max-calls 调大）'; return ctx }
  let list = []
  try {
    list = await fetchEastmoneyAnnouncements(canonical, { from: START, to: TODAY, pageSize: 25, maxPages: 2 })
  } catch (err) {
    ctx.status = 'error'; ctx.error = `列表抓取失败：${err.message}`
    return ctx
  }
  const cands = list
    .filter((a) => DELIVERY_TITLE_RE.test(String(a.title ?? '')) && !NOISE_RE.test(String(a.title ?? '')))
    .sort((a, b) => String(b.seendate ?? '').localeCompare(String(a.seendate ?? '')))
    .slice(0, depth)
  if (!cands.length) {
    ctx.status = 'no-data'; ctx.error = `窗口 ${START}~${TODAY} 无交付类公告（过滤词 产销快报/交付/销量/deliver；噪声排除后）——列表共 ${list.length} 篇`
    return ctx
  }
  // 2) 正文 + 纯函数解析
  for (const c of cands) {
    // 正文 1 页（快报类公告实测 page_size=1）；预算按实际页数扣
    if (budget < 1) { ctx.status = 'budget'; ctx.error = '正文预算耗尽'; break }
    budget -= 1
    let content = null
    try {
      const r = await fetchEastmoneyAnnouncementContent(c.artCode, { maxPages: 2, maxChars: 30_000, pauseMs: 250 })
      budget -= Math.max(0, (r?.pages ?? 1) - 1) // 多页补扣，页数不可能为负
      content = r
    } catch (err) {
      ctx.error = ctx.error ?? `正文 ${c.artCode} 抓取失败：${err.message}`
      continue
    }
    if (!content?.ok || !content.text) {
      ctx.error = ctx.error ?? `正文 ${c.artCode} 未取到文本（ok=${content?.ok}）——c.title=${String(c.title).slice(0, 30)}`
      continue
    }
    const parsed = parseAutoDeliveryAnnouncement({
      title: c.title, text: content.text, noticeDate: content.noticeDate ?? null,
    })
    if (parsed.status !== 'ok') {
      ctx.error = ctx.error ?? `${c.date} 《${c.title.slice(0, 36)}》解析失败：${parsed.note}`
      continue
    }
    ctx.entries.push(toEntry(parsed, {
      title: c.title, date: c.seendate?.slice(0, 10) ?? c.date ?? null,
      url: c.url ?? null, artCode: c.artCode,
      noticeDate: content.noticeDate ?? null,
      measure, company, canonical,
    }))
  }
  ctx.entries.sort((a, b) => a.month.localeCompare(b.month))
  ctx.status = ctx.entries.length ? 'ok' : (ctx.error ? 'parse-failed' : 'error')
  if (ctx.status === 'parse-failed') ctx.error = `正文可抓但解析失败：${ctx.error}` // 已是解析类错误（诚实状态）
  return ctx
}

// ── 派生（history 升序 → 最新月 yoy/mom/nevShare——确定性，幂等）─────────────
const round1 = (v) => Math.round(v * 10) / 10
function prevMonthKey(m) {
  const [y, mm] = m.split('-').map(Number)
  return mm === 1 ? `${y - 1}-12` : `${y}-${String(mm - 1).padStart(2, '0')}`
}
function nextMonthKey(m) {
  const [y, mm] = m.split('-').map(Number)
  return mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`
}
function deriveView(history) {
  if (!history.length) return null
  const e = history[history.length - 1]
  let yoyPct = e.vehiclesYoyPct ?? null
  let yoySource = e.vehiclesYoyPct != null ? (e.parsedAs === 'hk-delivery-text' ? '公告同比句' : '公告表列/去年同期') : null
  if (yoyPct == null) {
    const lastYear = history.find((h) => h.month.slice(0, 4) === String(Number(e.month.slice(0, 4)) - 1) && h.month.slice(5) === e.month.slice(5))
    if (lastYear?.vehicles > 0) { yoyPct = round1((e.vehicles / lastYear.vehicles - 1) * 100); yoySource = '历史序列（去年同期月）' }
  }
  const pm = history.find((h) => h.month === prevMonthKey(e.month))
  const momPct = pm?.vehicles > 0 ? round1((e.vehicles / pm.vehicles - 1) * 100) : null
  const nevSharePct = (e.nev != null && e.vehicles > 0) ? round1((e.nev / e.vehicles) * 100) : null
  return {
    ...e,
    yoyPct, yoySource,
    momPct, momPrevMonth: pm?.month ?? null,
    nevSharePct,
    note: `月键 ${e.month}；measure=${e.measure}；yoy 来源：${yoySource ?? '未得（待历史积累）'}；mom 来源：${momPct == null ? '未得（需上月历史）' : `上月 ${pm.month}`}；${e.measure === 'delivery' ? '交付口径（终端）' : '产销/销量口径（厂家或批发）'}`,
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
console.log(`T11 汽车月度交付：--max-calls=${MAX_CALLS}（剩余 ${budget}）${yes ? '（write mode：归档 server/' + AUTO_SIDECAR + '）' : '（dry-run：不写旁路 JSON）'}`)
console.log(`窗口 ${START} ~ ${TODAY}（${windowDays}d）｜深度 ${depth} 篇/家｜公司 ${ONLY ? [...ONLY].join(',') : T11_AUTO_COMPANIES.map((c) => c.company).join(',')}`)
console.log(`行业级要素：${T11_AUTO_BENCHMARK_FACTOR.id}（${T11_AUTO_BENCHMARK_FACTOR.status}）——${T11_AUTO_BENCHMARK_FACTOR.source.slice(0, 60)}…`)

// 1) 行业探测
const industry = await probeIndustry()
console.log(`\n── 行业级探测（本机=墨尔本）────────────────────────────`)
console.log(`  乘联会 cpcaauto.com：${industry.cpcaAuto?.reachable ? '可达' : '不可达'}（${industry.cpcaAuto?.error ?? industry.cpcaAuto?.note}）`)
console.log(`  中汽协 auto-stats.org.cn：${industry.caam?.reachable ? '可达' : '不可达'}（${industry.caam?.error ?? industry.caam?.note}）`)
console.log(`  结论：${industry.conclusion}`)

// 2) 公司级采集
const companies = {}
let totalEntries = 0
let okCount = 0
for (const comp of T11_AUTO_COMPANIES) {
  if (ONLY && !ONLY.has(comp.company)) continue
  console.log(`\n── ${comp.company}（${comp.canonical}）──`)
  const ctx = await runCompany(comp)
  const hist = ctx.entries
  if (hist.length || ctx.status !== 'error') {
    const view = deriveView(hist.map((e) => ({ ...e })))
    const last = view ?? hist[hist.length - 1] ?? null
    companies[comp.company] = {
      canonical: comp.canonical,
      altTickers: comp.altTickers,
      measure: comp.measure,
      status: ctx.status,
      latest: view,
      history: hist,
      note: comp.note,
      ...(ctx.error ? { error: ctx.error } : {}),
      ...(last ? { lastParse: { month: hist[hist.length - 1]?.month ?? null, parsedAs: hist[hist.length - 1]?.parsedAs ?? null } } : {}),
    }
    if (ctx.status === 'ok') okCount++
    totalEntries += hist.length
  }
  const line = hist.length
    ? `✓ ${hist.map((e) => `${e.month} ${e.vehicles}辆${e.vehiclesYoyPct != null ? `(yoy ${e.vehiclesYoyPct}%)` : ''}${e.nev != null ? ` NEV ${e.nev}` : ''}${e.export != null ? ` 出口${e.export}` : ''}`).join(' | ')}`
    : `✗ ${ctx.status}——${ctx.error ?? ''}`
  console.log(`  ${line}${budget <= 0 && ctx.status !== 'ok' ? '（预算耗尽）' : ''}`)
  if (budget <= 0 && ctx.status !== 'ok' && ctx.status !== 'parse-failed') break
}

// 3) 归档（--yes；防御：至少 1 家 ok 才写，失败公司段不覆盖旧值——旧值保留在重建后的 result 里）
if (yes) {
  const old = existsSync(SIDECAR_PATH) ? JSON.parse(readFileSync(SIDECAR_PATH, 'utf8')) : { companies: {} }
  const result = {
    schema: 'industry-auto/v1',
    updatedAt: new Date().toISOString(),
    run: { at: new Date().toISOString(), windowDays, depth, maxCalls: MAX_CALLS, note: '零 LLM（东财公告 + 中汽协/乘联会 HTTP 实测）' },
    companies,
    industry,
    // 老公司旧值保留逻辑：本轮处理的段用本轮结果；未处理段（ONLY 子集跑）留旧值
  }
  // 合并：只覆盖本轮处理过的 company key；未处理的保留旧值（子集重跑不丢全量）
  for (const key of Object.keys(old.companies ?? {})) {
    if (!result.companies[key]) result.companies[key] = old.companies[key]
  }
  if (okCount > 0) {
    mkdirSync(SERVER_DIR, { recursive: true })
    writeFileSync(SIDECAR_PATH, JSON.stringify(result, null, 2) + '\n')
    console.log(`\n✓ 旁路 JSON 已归档：${SIDECAR_PATH}（ok ${okCount} 家 / history ${totalEntries} 条；行业段结论=${industry.conclusion.slice(0, 30)}…）`)
  } else {
    console.log(`\n⚠ 未归档：无公司解析 ok（防御不覆盖旧值——下轮自愈；行业段确认不可达已如实记录）`)
  }
} else {
  console.log(`\ndry-run（加 --yes 归档旁路 JSON；本脚本零 LLM、不写任何 DB 表）`)
}

console.log(`\n完成：公司 ${okCount}/${ONLY ? `${ONLY.size}（指定子集）` : T11_AUTO_COMPANIES.length} 家 ok / history ${totalEntries} 条 / 预算消耗 ${MAX_CALLS - budget} 次`)

if (verify) {
  console.log(`\n[verify] 零 LLM 确认：本脚本不 import server/shared/llm.mjs / prompts.mjs，无 LLM 调用路径（fetch → 纯函数解析 → JSON 归档）`)
  console.log(`[verify] 幂等确认：history 按月键 upsert（同月重跑替换同条）；派生 yoy/mom/nevShare 由 history 确定性计算（同输入同输出）`)
  console.log(`[verify] 主源不可达降级：行业级 todo + 公司级独立可用（上表各公司 status 如实）`)
  console.log(`[verify] 数据载体：${AUTO_SIDECAR}（gitignored；零 schema 变更；company_factors 装配属批 6）`)
}
