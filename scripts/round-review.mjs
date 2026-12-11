#!/usr/bin/env node
// 轮次复核（round-review）—— 六面机检 · 只读 · 可复跑 · 零依赖。
//
// 纪律：
//   ① 不采信文档自述 —— 全部读数直查库 / 代码 / 进程 / 网络（形态备忘录取证纪律的制度化）。
//   ② 读数不手写 —— 人只写两样东西：「与上轮差值的判断」和「结论（含活指针推进项）」。
// ③ 复核分级 —— 本脚本 = 全量轮；轻量轮（单点修复）只需 changelog + 心跳确认，不跑本脚本。
//
// 用法：
// node scripts/round-review.mjs # 全量轮，写
//   node scripts/round-review.mjs --json         # 只打印 metrics JSON（调试用）
//   node scripts/round-review.mjs --out <dir>    # 改输出目录
// node scripts/round-review.mjs --no-server # 跳过 localhost:8787 实测项（api/state 体积、/api/health）
//
// 与上轮差值：从输出目录里上一份 round-*.md 的 metrics 块机算（同日复跑覆盖当日文件，差值仍对上一份）。
// 安全：DB 全程 readOnly；网络只打本地只读端点；git 只读；除写出报告文件外零写入。

import { DatabaseSync } from 'node:sqlite'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DB_PATH = path.join(ROOT, 'server', 'blueline.sqlite')
const DEFAULT_OUT = path.join(ROOT, 'depts', '00-chief', 'active', 'round-reviews')

const args = process.argv.slice(2)
const OPT = {
  json: args.includes('--json'),
  noServer: args.includes('--no-server'),
  out: args.includes('--out') ? args[args.indexOf('--out') + 1] : DEFAULT_OUT,
}

const TODAY = new Date().toLocaleDateString('sv-SE') // 本地时区 YYYY-MM-DD
const NOW_MS = Date.now()
const DAY_MS = 86_400_000
const daysAgo = (iso) => Math.floor((NOW_MS - new Date(iso).getTime()) / DAY_MS)
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) + '%' : '—')
const pp = (x) => (x == null ? '—' : (x >= 0 ? '+' : '') + x.toFixed(1) + 'pp')

// ── 安全执行 helpers（任何一项检查失败只降级为报告里的一行 ⚠，不炸全稿）─────────
const failures = []
function guard(label, fn, fallback = null) {
  try { return fn() } catch (err) { failures.push([label, String(err?.message ?? err)]); return fallback }
}
function sh(cmd) { return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() }
function readJson(file) { return JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8')) }
async function fetchLocal(url, timeoutMs = 4000) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const t0 = Date.now()
    const res = await fetch(url, { signal: ac.signal })
    const buf = Buffer.from(await res.arrayBuffer())
    return { ok: res.ok, status: res.status, bytes: buf.length, ms: Date.now() - t0, body: buf }
  } finally { clearTimeout(t) }
}

const db = new DatabaseSync(DB_PATH, { readOnly: true })
const q = (sql, ...p) => db.prepare(sql).all(...p)
const q1 = (sql, ...p) => db.prepare(sql).get(...p)

// payload 尾部截取正则：不解析整段 JSON 就能拿到最后一根 bar（大表体检的省内存手段）
function lastBarOf(payload) {
  const tail = payload.slice(-400)
  const dates = [...tail.matchAll(/"date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/g)]
  const closes = [...tail.matchAll(/"(?:close|price)"\s*:\s*([\d.]+)/g)]
  if (!dates.length) return null
  return { date: dates[dates.length - 1][1], close: closes.length ? Number(closes[closes.length - 1][1]) : null }
}

// 二项分布单尾 P(X ≥ k)（log 空间，n 可到数千）
function binomTail(n, k, p) {
  if (k <= 0) return 1
  if (p <= 0) return 0
  if (p >= 1) return 1
  const logC = (n, r) => {
    let s = 0
    for (let i = 0; i < r; i++) s += Math.log(n - i) - Math.log(i + 1)
    return s
  }
  let sum = 0
  for (let i = k; i <= n; i++) sum += Math.exp(logC(n, i) + i * Math.log(p) + (n - i) * Math.log(1 - p))
  return Math.min(1, sum)
}

const M = { date: TODAY, generatedAt: new Date().toISOString() } // metrics（嵌入报告供下轮差值）
const out = [] // markdown 行
const findings = [] // [sev, area, text]
const P = (sev, area, text) => findings.push([sev, area, text])

/* ════════════════════════ 面 1：事实读数（直查库 + 台账） ════════════════════════ */
function face1() {
  out.push('## 1. 事实读数（直查库，不采信任何文档自述）\n')

  // 账本
  const ledger = guard('账本总览', () => ({
    total: q1(`select count(*) c from forecast_events`).c,
    graded: q1(`select count(*) c from forecast_events where verdict is not null`).c,
    pending: q1(`select count(*) c from forecast_events where verdict is null and superseded_at is null`).c,
    backlogByMonth: q(`select substr(date,1,7) m, count(*) n from forecast_events where verdict is null and superseded_at is null group by m order by m`).slice(-6),
  }))
  M.ledger = { total: ledger.total, graded: ledger.graded, pending: ledger.pending }
  out.push(`**账本**：总行 ${ledger.total.toLocaleString()} · 已裁决 ${ledger.graded.toLocaleString()} · 在途 ${ledger.pending.toLocaleString()}`)
  out.push(`（在途积压近月：${ledger.backlogByMonth.map((r) => `${r.m}月 ${r.n}`).join(' / ') || '无'}）\n`)

  // 内容资产
  const content = guard('内容资产', () => ({
    events: q1(`select count(*) c from events`).c,
    enriched: q1(`select count(*) c from events where enriched=1`).c,
    last7d: q1(`select count(*) c from events where substr(date,1,10) >= date('now','-7 day')`).c,
    last30d: q1(`select count(*) c from events where substr(date,1,10) >= date('now','-30 day')`).c,
    stories: q1(`select count(*) c from stories where kind='topic'`).c,
    companies: q1(`select count(*) c from entities where type='company'`).c,
    tracked: q1(`select count(*) c from entities where tracked=1`).c,
    sources: q1(`select count(*) c from sources`).c,
  }))
  M.content = content
  out.push(`**内容资产**：事件 ${content.events.toLocaleString()}（已富化 ${pct(content.enriched, content.events)}）· 近 7 天新增 ${content.last7d} · 近 30 天 ${content.last30d}`)
  out.push(`专题 ${content.stories} · 公司实体 ${content.companies}（tracked ${content.tracked}）· 信源 ${content.sources.toLocaleString()}\n`)

  // 事件流心跳：各专题最后事件
  const heart = guard('专题心跳', () =>
    q(`select se.story_id id, count(*) n, max(substr(e.date,1,10)) last
       from story_events se join events e on e.id=se.event_id group by se.story_id order by last asc`))
  const stalled = heart.filter((r) => daysAgo(r.last) > 14).map((r) => ({ ...r, days: daysAgo(r.last) }))
  const shells = guard('空壳专题', () =>
    q(`select id from stories where kind='topic' and not exists(select 1 from story_events se where se.story_id=stories.id) order by id`)
      .map((r) => r.id))
  M.stalledStories = Object.fromEntries(stalled.map((r) => [r.id, r.days]))
  M.shells = shells
  out.push(`**专题事件流心跳**（>14 天未更新 = 停更）：`)
  if (stalled.length) {
    for (const r of stalled) out.push(`- ⚠ \`${r.id}\` — 最后事件 ${r.last}（**停更 ${r.days} 天**，累计 ${r.n} 条）`)
    P('P0', '事件流', `${stalled.length} 个专题事件流停更 >14 天：${stalled.map((r) => `${r.id}(${r.days}d)`).join('、')}`)
  } else out.push('- ✓ 全部在更')
  out.push(`- 空壳专题（0 事件，${shells.length} 个）：${shells.map((s) => `\`${s}\``).join('、') || '无'}`)
  if (shells.length) P('P1', '产品形态', `${shells.length} 个 0 事件空壳专题仍在线（r2  开机最小集第 4 条要求下架）`)
  out.push('')

  // 行情心跳：spot-daily 与 stock history 最后 bar（payload 尾部正则，不解析整段）
  const spotStale = guard('商品日线心跳', () => {
    const rows = q(`select symbol, kind, substr(payload,-400) tail from commodity_market where kind like 'spot-daily%'`)
    const seen = new Map()
    for (const r of rows) {
      const b = lastBarOf(r.tail)
      if (!b) continue
      const key = r.symbol
      if (!seen.has(key) || b.date > seen.get(key)) seen.set(key, b.date)
    }
    return [...seen.entries()].filter(([, d]) => daysAgo(d) > 5).map(([s, d]) => ({ symbol: s, last: d, days: daysAgo(d) }))
  })
  M.spotStale = spotStale.map((r) => r.symbol)
  if (spotStale.length) {
    out.push(`**商品现货日线**（>5 天未更新）：`)
    for (const r of spotStale) out.push(`- ⚠ \`${r.symbol}\` 最后 bar ${r.last}（${r.days} 天）`)
    P('P1', '行情管线', `商品现货日线断更：${spotStale.map((r) => `${r.symbol}(${r.days}d)`).join('、')}`)
    out.push('')
  }

  const stockStale = guard('个股日线心跳', () => {
    const rows = q(`select ticker, substr(payload,-400) tail from stock_market where kind='history'`)
    let stale = 0, total = 0, newest = ''
    for (const r of rows) {
      const b = lastBarOf(r.tail)
      if (!b) continue
      total++
      if (b.date > newest) newest = b.date
      if (daysAgo(b.date) > 7) stale++
    }
    return { stale, total, newest }
  })
  M.stockHistory = stockStale
  out.push(`**个股日线**：${stockStale.total} 只有历史，最新 bar ${stockStale.newest || '—'}；>7 天未更新 ${stockStale.stale} 只`)
  if (stockStale.total && stockStale.stale / stockStale.total > 0.3) {
    P('P1', '行情管线', `个股日线大面积断更（${stockStale.stale}/${stockStale.total} 只 >7 天）`)
  }
  out.push('')

  // 任务队列与 cron 游标
  guard('任务队列', () => {
    const tq = q(`select status, count(*) n from task_queue group by status`)
    const staleLease = q1(`select count(*) c from task_queue where status='running' and lease_until < ?`, NOW_MS).c
    out.push(`**任务队列**：${tq.map((r) => `${r.status} ${r.n}`).join(' / ') || '空'}${staleLease ? ` · ⚠ 租约过期仍在 running ${staleLease} 行` : ''}`)
    if (staleLease) P('P1', '任务队列', `${staleLease} 行租约过期仍挂 running（10-10 僵尸行事故同类前兆）`)
    const meta = q1(`select value from meta where key='app'`)
    if (meta) {
      const app = JSON.parse(meta.value)
      const cron = app?.serverCron ?? {}
      if (cron.lastError) out.push(`**cron 最近错误**：${cron.lastError}（${cron.lastErrorAt ? new Date(cron.lastErrorAt).toLocaleString('sv-SE') : '—'}）`)
      if (cron.lastSkipped) out.push(`**cron 最近跳过**：${cron.lastSkipped}`)
      // 兜底通道失效探测：Doubao 401 = LLM 兜底死（DeepSeek 故障时将无备援）；错误虽陈旧，
      // 但只要 key 没换过就仍然成立——复核纪律是把它亮出来让人确认，不是替人判断。
      if (/Doubao 401|AuthenticationError/i.test(String(cron.lastError ?? ''))) {
        P('P1', 'LLM 兜底', `Doubao 兜底鉴权失败（${cron.lastErrorAt ? new Date(cron.lastErrorAt).toLocaleDateString('sv-SE') : '—'} 的错误，未见恢复证据）——DeepSeek 一旦故障将无备援，核对 ARK_API_KEY`)
      }
      if (cron.lastErrorAt && NOW_MS - cron.lastErrorAt < 3 * DAY_MS) {
        P('P1', 'cron', `cron 最近 3 天内有错误：${String(cron.lastError).slice(0, 100)}`)
      }
    }
    out.push('')
  })

  // 成本台账（当日快照 + datapro 最近错误）
  guard('成本台账', () => {
    const um = guard('usage-meter', () => readJson('server/usage-meter.json'), null)
    const dp = guard('datapro', () => readJson('server/datapro-usage.json'), null)
    const eo = guard('eodhd', () => readJson('server/eodhd-usage.json'), null)
    M.costs = {
      day: um?.day, deepseekCalls: um?.usage?.deepseek?.calls, deepseekCny: +(um?.usage?.deepseek?.costCny ?? 0).toFixed(2),
      mediastackReq: um?.usage?.mediastack?.requests ?? um?.mediastackRequestsToday, mediastackCny: +(um?.usage?.mediastack?.costCny ?? 0).toFixed(2),
      dataproCalls: dp?.calls, eodhdCalls: eo?.calls,
    }
    out.push(`**成本（台账日期 ${um?.day ?? '—'}）**：DeepSeek ${um?.usage?.deepseek?.calls ?? '—'} 次 ≈ ¥${(um?.usage?.deepseek?.costCny ?? 0).toFixed(2)} · Doubao ${um?.usage?.doubao?.calls ?? 0} 次 · mediastack ${um?.usage?.mediastack?.requests ?? um?.mediastackRequestsToday ?? '—'} 次 ≈ ¥${(um?.usage?.mediastack?.costCny ?? 0).toFixed(2)} · datapro ${dp?.calls ?? '—'} 次 · EODHD ${eo?.calls ?? '—'} 次`)
    if (um && (um.usage?.mediastack?.requests ?? 0) >= 300) out.push(`- ⚠ mediastack 已触及软日配额 300（免费链兜底中）`)
    if (dp?.lastError) {
      const dpDays = daysAgo(dp.lastError.at)
      out.push(`- ⚠ datapro 最近错误（${dp.lastError.at?.slice(0, 10)}，${dpDays} 天前）：${String(dp.lastError.error).slice(0, 120)}`)
      if (dpDays <= 2) P('P1', '数据源', `datapro 兜底源 ${dpDays} 天前仍在报错：${String(dp.lastError.error).slice(0, 80)}——行情兜底通道不可用`)
    }
    out.push('')
  })
}

/* ════════════════════════ 面 2：前后端架构 ════════════════════════ */
function face2(prev) {
  out.push('## 2. 前后端架构\n')

  // git：提交分类 + 在制品
  const gitHead = guard('git HEAD', () => sh('git rev-parse --short HEAD'), 'unknown')
  M.gitHead = gitHead
  const sinceRef = prev?.gitHead && prev.gitHead !== gitHead ? `${prev.gitHead}..HEAD` : '--since=2026-09-01'
  const commits = guard('git log', () => sh(`git log --oneline ${sinceRef}`).split('\n').filter(Boolean), [])
  const cls = { fix: 0, feat: 0, docs: 0, perf: 0, other: 0 }
  for (const c of commits) {
    const m = c.match(/^[0-9a-f]+ (\w+)/)
    const t = m?.[1]
    if (t === 'fix') cls.fix++
    else if (t === 'feat') cls.feat++
    else if (t === 'docs') cls.docs++
    else if (t === 'perf') cls.perf++
    else cls.other++
  }
  const total = commits.length
  const fixRatio = total ? cls.fix / total : 0
  M.git = { head: gitHead, commits: total, ...cls, fixRatio: +fixRatio.toFixed(3) }
  out.push(`**提交**（基线 ${sinceRef}，HEAD \`${gitHead}\`）：${total} 个 —— fix ${cls.fix} / feat ${cls.feat} / docs ${cls.docs} / perf ${cls.perf} / other ${cls.other}；**fix 占比 ${pct(cls.fix, total)}**（G3 阈值 <30%）`)
  if (total && fixRatio >= 0.3) P('P1', 'G3 闸门', `修复类提交占比 ${pct(cls.fix, total)} ≥ 30%（G3 不达标）`)

  const dirty = guard('git status', () => sh('git status --porcelain').split('\n').filter(Boolean), [])
  M.uncommitted = dirty.length
  if (dirty.length) {
    const stat = guard('diff stat', () => sh('git diff --stat').split('\n').pop()?.trim() ?? '', '')
    out.push(`- ⚠ **在制品未入库：${dirty.length} 个文件**（${stat}）——跨会话在制品是"校验结论烂在工作区"的高危态`)
    P('P1', '工程纪律', `${dirty.length} 个文件的在制品未提交（含 server/ 改动）——一轮校验结束时工作区应为净`)
  }
  out.push('')

  // 表清单 diff
  const tables = guard('表清单', () => q(`select name from sqlite_master where type='table' order by name`).map((r) => r.name), [])
  M.tables = tables
  if (prev?.tables) {
    const added = tables.filter((t) => !prev.tables.includes(t))
    const dropped = prev.tables.filter((t) => !tables.includes(t))
    out.push(`**表结构**：${tables.length} 张${added.length ? ` · 新增 ${added.map((t) => `\`${t}\``).join('、')}` : ''}${dropped.length ? ` · 删除 ${dropped.join('、')}` : ''}（相对上轮）`)
    if (added.length) P('P2', '架构', `新增表 ${added.join('、')}——确认已登记进 CLAUDE.md 数据模型节`)
  } else out.push(`**表结构**：${tables.length} 张（首轮，无基线）`)

  const dbSize = guard('DB 体积', () => fs.statSync(DB_PATH).size, 0)
  M.dbBytes = dbSize
  out.push(`**DB 体积**：${(dbSize / 1048576).toFixed(1)} MB\n`)

  // （api/state 体积与 /api/health 为异步实测，在 face2b 执行）
}

async function face2b() {
  if (OPT.noServer) { out.push('_（--no-server：跳过 /api/state 与 /api/health 实测）_\n'); return }
  // 异步实测不能用同步 guard()（拒绝的 Promise 会穿透成未捕获异常）；本地 13MB 级
  // 大包裹在服务繁忙时可能超过 10s，超时给足 30s，失败降级为 而不是整轮失败。
  let st = null
  try { st = await fetchLocal('http://localhost:8787/api/state', 30000) }
  catch (err) { failures.push(['state 实测', String(err?.message ?? err)]) }
  if (st?.ok) {
    M.stateBytes = st.bytes
    const mb = st.bytes / 1048576
    out.push(`**/api/state 实测**：${mb.toFixed(2)} MB · ${st.ms}ms（r2  阈值 <2.1MB）`)
    if (st.bytes > 2.1 * 1048576) P('P1', '性能', `/api/state ${mb.toFixed(2)}MB 超 2.1MB 阈值`)
    else out.push('- ✓ 状态体积达标')
  } else {
    out.push(`- ⚠ /api/state 未取到（本地服务未起？）：${st ? 'HTTP ' + st.status : '连接失败'}`)
    P('P2', '实测', '本地服务不可达，/api/state 体积与 /api/health 未测')
  }
  let hl = null
  try { hl = await fetchLocal('http://localhost:8787/api/health', 8000) }
  catch (err) { failures.push(['health 实测', String(err?.message ?? err)]) }
  if (hl?.ok) {
    const h = JSON.parse(hl.body.toString('utf8'))
    const llm = h?.llm ?? h?.budget ?? {}
    const bits = []
    if (llm.balanceCny != null) bits.push(`LLM 余额 ¥${Number(llm.balanceCny).toFixed(2)}`)
    if (llm.runwayDays != null) bits.push(`跑道 ${llm.runwayDays} 天`)
    if (h?.mediastack?.requestsToday != null) bits.push(`mediastack 今日 ${h.mediastack.requestsToday}`)
    if (bits.length) out.push(`**/api/health**：${bits.join(' · ')}`)
  }
  out.push('')
}

/* ════════════════════════ 面 3：产品形态 ════════════════════════ */
function face3(prev) {
  out.push('## 3. 产品形态（对照 r2  路由表与 ）\n')

  const routes = guard('路由清单', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'App.tsx'), 'utf8')
    return [...src.matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]).sort()
  }, [])
  M.routes = routes
  // r2 登记口径：新建 /news；保留 /story /event /forecast /terminal/*；次级不扩张 /today /markets /map /watchlist /v2/*
  const sanctioned = /^(\/|\/feed|\/stock\/.*|\/about|\/methodology|\/privacy|\*|\/news|\/story\/.*|\/event\/.*|\/forecast|\/terminal.*|\/today|\/markets|\/map|\/watchlist|\/v2.*)$/
  const unregistered = routes.filter((r) => !sanctioned.test(r))
  out.push(`**路由**（${routes.length} 条）：`)
  out.push(`- r2  未登记：${unregistered.length ? unregistered.map((r) => `\`${r}\``).join('、') : '无'}`)
  if (unregistered.includes('/portfolio/virtual')) out.push
  if (unregistered.length) P('P2', '产品形态', `未登记路由 ${unregistered.join('、')}——确认是有意扩张还是漂移（/portfolio/virtual 在冻结清单候选）`)
  out.push(`- \`/news\` 前台：${routes.includes('/news') ? '✓ 已上线' : '✗ 未建（W4 排期，符合预期）'}`)
  if (prev?.routes) {
    const added = routes.filter((r) => !prev.routes.includes(r))
    const removed = prev.routes.filter((r) => !routes.includes(r))
    if (added.length || removed.length) out.push(`- 与上轮 diff：新增 ${added.join('、') || '无'}；移除 ${removed.join('、') || '无'}`)
    if (added.some((r) => !sanctioned.test(r))) P('P1', '产品形态', `上轮后新增未过闸门的路由：${added.filter((r) => !sanctioned.test(r)).join('、')}`)
  }

  // 交付面三件套（H1 的门）
  const pre = guard('prerender', () => fs.readFileSync(path.join(ROOT, 'scripts', 'prerender-pages.mjs'), 'utf8'), '')
  const prePages = pre.match(/const PAGES = \[([^\]]*)\]/)?.[1] ?? ''
  const hasStoryPre = /\/story|\/event/.test(prePages)
  const sitemap = fs.existsSync(path.join(ROOT, 'public', 'sitemap.xml'))
  const robots = fs.existsSync(path.join(ROOT, 'public', 'robots.txt'))
  const idx = guard('index.html', () => fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), '')
  const og = /property="og:/.test(idx)
  M.trio = { prerender: hasStoryPre, sitemap, robots, og }
  out.push(`\n**交付面三件套**（H1「专题页可被检索」的门，W2 排期）：`)
  out.push(`- story/event 预渲染：${hasStoryPre ? '✓' : '✗ 未接入（PAGES 仍只有静态页）'}`)
  out.push(`- sitemap.xml：${sitemap ? '✓' : '✗ 不存在'} · robots.txt：${robots ? '✓' : '✗ 不存在'} · OG 卡片：${og ? '✓' : '✗ index.html 零 og 标签'}`)
  if (!hasStoryPre || !sitemap || !robots || !og) P('P1', 'H1 闸门', '交付面三件套未齐（预渲染/sitemap/robots/OG）——专题页对爬虫仍是空白壳，H1 无法验证')
  out.push('')
}

/* ════════════════════════ 面 4：合规面 ════════════════════════ */
function face4(prev) {
  out.push('## 4. 合规面（r2 ）\n')

  guard('信源 diff', () => {
    const srcCols = q(`select * from sources limit 1`)[0] ?? {}
    const nameCol = ['name', 'title', 'label', 'id'].find((c) => c in srcCols) ?? 'id'
    const total = q1(`select count(*) c from sources`).c
    out.push(`**信源**：${total.toLocaleString()} 个`)
    const prevList = typeof prev?.sourcesSample === 'string' ? prev.sourcesSample.split('|') : prev?.sourcesSample
    if (prevList) {
      const cur = new Set(q(`select ${nameCol} n from sources`).map((r) => r.n))
      const added = [...cur].filter((s) => !prevList.includes(s))
      if (added.length) {
        out.push(`- 上轮后新增 ${added.length} 个信源：${added.slice(0, 10).join('、')}${added.length > 10 ? ' …' : ''}`)
        P('P1', '合规', `新增 ${added.length} 个信源——逐个过  再分发授权与  新闻属性敞口`)
      } else out.push('- 无新增信源')
    }
    M.sourcesSample = q(`select ${nameCol} n from sources order by ${nameCol}`).map((r) => r.n).join('|') // 全量快照（单行紧凑）做下轮基线
    // 部委/监管源命中（r2 部委 0 命中是既有缺口）
    const ministry = q1(`select count(distinct es.event_id) c from event_sources es join sources s on s.id=es.source_id
                        where s.${nameCol} like '%发改委%' or s.${nameCol} like '%工信部%' or s.${nameCol} like '%海关%'
                           or s.${nameCol} like '%统计局%' or s.${nameCol} like '%能源局%' or s.${nameCol} like '%自然资源部%'
                           or s.${nameCol} like '%生态环境部%' or s.${nameCol} like '%商务部%'`).c
    out.push(`- 部委/监管源事件命中：${ministry} 条（r2  缺口：L1 源接入前基线 = 0 附近）`)
  })

  // AI 生成内容标识（第一层：显式角标 / 协议条款 / OG 元数据）
  const aiLabel = guard('AI 标识', () => {
    const hits = sh(`grep -rl "AI 生成\\|AI生成\\|AIGC\\|生成合成" src/ 2>/dev/null || true`).split('\n').filter(Boolean)
    const legal = fs.existsSync(path.join(ROOT, 'src', 'pages', 'Legal.tsx'))
      ? /标识|生成合成|人工智能生成/.test(fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Legal.tsx'), 'utf8')) : false
    return { hits, legal }
  }, { hits: [], legal: false })
  M.aiLabel = { files: aiLabel.hits.length, legalClause: aiLabel.legal }
  out.push(`\n**AI 生成内容标识**（《标识办法》2025-09-01 施行，W2 排期）：`)
  out.push(`- 显式标识代码痕迹：${aiLabel.hits.length ? aiLabel.hits.map((f) => `\`${f}\``).join('、') : '✗ src/ 零命中'} · 协议条款：${aiLabel.legal ? '✓' : '✗ Legal 页无相关条款'}`)
  if (!aiLabel.hits.length || !aiLabel.legal) P('P1', '合规', 'AI 生成内容显式标识与协议条款未落地（已生效义务， 第一层）')
  out.push('')
}

/* ════════════════════════ 面 5：闸门状态 ════════════════════════ */
function face5() {
  out.push('## 5. 闸门状态（r2  逐条）\n')

  // G1：按方向分层 vs 同方向基率（新口径），p 值 = 二项单尾
  const g1 = guard('G1 方向分层', () => {
    const rows = q(`select story_id, direction, actual_pct, verdict, generation_version v from forecast_events
                    where kind='price' and pred_type='result' and verdict in ('hit','miss')
                      and direction is not null and actual_pct is not null`)
    const bucket = (x) => (x >= 1 ? 'up' : x <= -1 ? 'down' : 'flat')
    const isNew = (v) => v && v >= '2026-09-11'
    const split = { all: rows, legacy: rows.filter((r) => !isNew(r.v)), new: rows.filter((r) => isNew(r.v)) }
    // flat 条件化（r2 / G1b 纪律：flat 必须用**标的自身**基率——池化基率是 DXY 式基率谬误）
    // 按 story 分组，每个 story 的 flat 超额 = flat 命中率 − 该 story 自身 flat 基率，再按 flat call 数加权。
    const flatConditioned = (pool) => {
      const byStory = {}
      for (const r of pool) {
        const s = (byStory[r.story_id] ??= { n: 0, flatBase: 0, call: 0, hit: 0 })
        s.n++
        if (bucket(r.actual_pct) === 'flat') s.flatBase++
        if (r.direction === 'flat') { s.call++; if (r.verdict === 'hit') s.hit++ }
      }
      let wSum = 0, wN = 0
      for (const s of Object.values(byStory)) {
        if (!s.call || !s.n) continue
        wSum += s.call * (s.hit / s.call - s.flatBase / s.n)
        wN += s.call
      }
      return wN ? { excess: +((wSum / wN) * 100).toFixed(1), calls: wN } : null
    }
    const res = {}
    for (const [k, pool] of Object.entries(split)) {
      const base = { up: 0, down: 0, flat: 0 }
      for (const r of pool) base[bucket(r.actual_pct)]++
      res[k] = { n: pool.length, dirs: {}, flatCond: flatConditioned(pool) }
      for (const d of ['up', 'down', 'flat']) {
        const sub = pool.filter((r) => r.direction === d)
        if (!sub.length) continue
        const hits = sub.filter((r) => r.verdict === 'hit').length
        const hitRate = hits / sub.length
        const baseRate = pool.length ? base[d] / pool.length : 0
        res[k].dirs[d] = {
          n: sub.length, hits, hitRate: +hitRate.toFixed(4), baseRate: +baseRate.toFixed(4),
          excess: +((hitRate - baseRate) * 100).toFixed(1),
          p: +binomTail(sub.length, hits, baseRate).toFixed(4),
        }
      }
    }
    return res
  })
  M.g1 = g1 ? { n: g1.all.n, newN: g1.new.n, newExcess: Object.fromEntries(Object.entries(g1.new.dirs).map(([d, r]) => [d, r.excess])), flatCondExcess: g1.new.flatCond?.excess } : null
  if (g1) {
    out.push(`**G1 账本技能**（按方向分层 vs 同方向基率；p 为二项单尾，三方向需多重比较校正；flat 另附条件化口径）：`)
    out.push(`| 样本 | n | 方向 | 条数 | 命中 | 同方向基率 | 超额 | p |`)
    out.push(`|---|---|---|---|---|---|---|---|`)
    for (const [label, s] of [['全样本', g1.all], ['legacy', g1.legacy], ['新版 ≥09-11', g1.new]]) {
      for (const d of ['up', 'down', 'flat']) {
        const r = s.dirs[d]
        if (!r) continue
        out.push(`| ${label} | ${s.n} | ${d} | ${r.n} | ${(r.hitRate * 100).toFixed(1)}% | ${(r.baseRate * 100).toFixed(1)}% | ${pp(r.excess)} | ${r.p} |`)
      }
    }
    // 判定：up/down 用池化同方向基率（G1 sanction 口径）；flat 必须看条件化超额（教训）
    // 条件化 ≥+5pp 且 call ≥30 才计为"需复核"，否则池化显著一律按基率谬误处理。
    const sigUpDown = ['up', 'down'].filter((d) => { const r = g1.new.dirs[d]; return r && r.p * 3 < 0.05 && r.excess > 0 })
    const fc = g1.new.flatCond
    const fp = g1.new.dirs.flat
    out.push(`\n- flat 条件化（标的自身基率，call 加权）：池化超额 ${fp ? pp(fp.excess) : '—'} → **条件化 ${fc ? pp(fc.excess) : '—'}**（n_call=${fc?.calls ?? 0}）${fp && fp.p * 3 < 0.05 && (!fc || fc.excess < 5) ? ' ⇒ 池化显著是基率谬误，不计' : ''}`)
    const flatAlarm = fc && fc.excess >= 5 && fc.calls >= 30
    const alarm = sigUpDown.length > 0 || flatAlarm
    out.push(`- 多重比较（×3）后仍显著：${alarm ? [...sigUpDown, ...(flatAlarm ? ['flat(条件化)'] : [])].join('、') : '**无**'} ⇒ G1 当前判定：**本样本内方向技能 ≈ 0**（r2  结论${alarm ? '**被动摇，需人工复核**' : '仍成立'}）`)
    if (alarm) P('P2', 'G1 闸门', `方向超额机检报警（${[...sigUpDown, ...(flatAlarm ? ['flat 条件化 ' + pp(fc.excess)] : [])].join('、')}）——人工复核 G1 判定`)
  }

  // regime 覆盖
  guard('regime 覆盖', () => {
    const months = q(`select substr(date,1,7) m, count(*) n, round(avg(actual_pct),2) avg_pct,
                      round(100.0*sum(case when actual_pct<-1 then 1 else 0 end)/count(*),1) down_pct
                      from forecast_events where kind='price' and verdict in ('hit','miss') and actual_pct is not null
                      group by m order by m desc limit 12`)
    out.push(`\n**regime 覆盖**（近 12 个生成月：均值 / 下跌占比——G1 要求跨 regime，全阴 = 等不到上行窗）：`)
    out.push(months.map((r) => `${r.m}：${r.avg_pct}% / 跌${r.down_pct}%（n=${r.n}）`).join(' · '))
    // 上行窗机检（G1 定义：沪深300 或等价物连续 60 交易日 >+8%）
    const csi = q(`select ticker, payload from stock_market where kind='history' and (ticker like '000300%' or ticker like '%CSI300%') limit 3`)
    if (csi.length) {
      const bars = (JSON.parse(csi[0].payload).bars ?? []).map((b) => b.close).filter(Boolean)
      let found = null
      for (let i = 60; i < bars.length; i++) {
        const ret = (bars[i] / bars[i - 60] - 1) * 100
        if (ret > 8) { found = { ret: +ret.toFixed(1) } }
      }
      out.push(`- 上行窗机检（沪深300 60 日 >+8%）：${found ? `存在（最大 ${found.ret}%）` : '**样本内不存在**——G1 跨 regime 条件当前不可满足'}`)
    } else out.push(`- 上行窗机检：未找到沪深300 日线 [未测]`)
  })

  // G1b：区间覆盖 + flat 条件化
  guard('G1b', () => {
    const iv = q(`select price10, price90, actual_pct from forecast_events where kind='price' and verdict in ('hit','miss')
                  and price10 is not null and price90 is not null and actual_pct is not null`)
    const cov = iv.filter((r) => r.actual_pct >= r.price10 && r.actual_pct <= r.price90).length
    out.push(`\n**G1b 区间技能**：[price10, price90] 覆盖 ${pct(cov, iv.length)}（n=${iv.length}，理论 80%）`)
    // flat 条件化（标的自身基率，防 DXY 基率谬误重演）
    const flat = q(`select story_id, direction, actual_pct, verdict from forecast_events
                    where kind='price' and verdict in ('hit','miss') and direction is not null and actual_pct is not null`)
    const byStory = {}
    for (const r of flat) {
      const s = (byStory[r.story_id] ??= { flatBase: 0, n: 0, flatCall: 0, flatHit: 0 })
      s.n++
      if (Math.abs(r.actual_pct) < 1) s.flatBase++
      if (r.direction === 'flat') { s.flatCall++; if (r.verdict === 'hit') s.flatHit++ }
    }
    const traps = Object.entries(byStory)
      .filter(([, s]) => s.flatCall >= 5 && s.flatBase / s.n >= 0.8)
      .map(([id, s]) => ({ id, ...s, cond: +( (s.flatHit / s.flatCall - s.flatBase / s.n) * 100 ).toFixed(1) }))
    if (traps.length) {
      out.push(`- ⚠ flat 高基率标的（自身 flat 基率 ≥80% 且 flat call ≥5）：${traps.map((t) => `\`${t.id}\` 条件化超额 ${pp(t.cond)}`).join('；')}`)
    } else out.push(`- ✓ 无 DXY 式基率谬误陷阱（flat call ≥5 且自身基率 ≥80% 的标的：0）`)
  })

  // 口径是否可测
  guard('G2 口径', () => {
    const cols = q(`PRAGMA table_info(analytics_sessions)`).map((c) => c.name)
    const hasHost = cols.includes('host') || cols.includes('self')
    const sess = q1(`select count(*) c from analytics_sessions where first_seen >= ?`, new Date(NOW_MS - 28 * DAY_MS).toISOString()).c
    M.g2 = { hostColumn: hasHost, sessions28d: sess }
    if (hasHost) {
      // 起 host/self 口径生效；此前的历史行默认 self=0（external 上偏），解读注意口径起点。
      const split = q1(`select count(distinct case when self=0 then session_id end) ext, count(distinct case when self=1 then session_id end) self from analytics_sessions where last_seen >= ?`, new Date(NOW_MS - 28 * DAY_MS).toISOString())
      M.g2.external28d = split.ext
      M.g2.self28d = split.self
      out.push(`\n**G2 触达**：近 28 天会话 ${sess}（外部 ${split.ext} / 自测 ${split.self}，口径自 2026-10-15 起有效）· host/self 口径列：✓`)
    } else {
      out.push(`\n**G2 触达**：近 28 天会话 ${sess} · host/self 口径列：**✗ 未埋**（ 要求物理隔离口径，须在 /news 上线前埋好）`)
      P('P1', 'G2 闸门', 'analytics 无 host/self 列——自测与外部不可区分，G2 与  四周对照都测不出')
    }
  })

  // G3：心跳与告警（排期）
  guard('G3 心跳', () => {
    const hb = q(`select name from sqlite_master where type='table' and (name like '%heartbeat%' or name like '%source_health%')`).map((r) => r.name)
    const hasDailySummary = guard('健康摘要', () => /健康摘要|daily.?health|heartbeat/.test(fs.readFileSync(path.join(ROOT, 'server', 'pipeline.mjs'), 'utf8')), false)
    M.heartbeat = { table: hb.length > 0, dailySummary: hasDailySummary }
    out.push(`\n**G3 可维护性**：fix 占比见  · 心跳表：${hb.length ? `✓ ${hb.join('、')}` : '**✗ 未建（W1 排期）**'} · 每日健康摘要推送：${hasDailySummary ? '✓' : '**✗ 未建（W1 排期）**'} · 静默停摆：见  停更清单（${Object.keys(M.stalledStories ?? {}).length} 个专题停更 = 正在发生）`)
    if (!hb.length) P('P1', 'G3 闸门', '信源/管线心跳与每日健康摘要未建（W1）——停更类故障仍靠人发现')
  })

  // H1
  const t = M.trio ?? {}
  out.push(`\n**H1 前台形态假设**：专题页可检索 = ${t.prerender && t.sitemap && t.robots ? '✓ 可验证' : '**✗ 不可验证**（三件套未齐，H1 证据无法产生）'}；/news 未上线，4 周对照未计时`)
  out.push('')
}

/* ════════════════════════ 面 6：账本质量 ════════════════════════ */
function face6() {
  out.push('## 6. 账本质量\n')

  // 分版本（r2 同款口径）
  const vers = guard('分版本', () => q(`select coalesce(generation_version,'legacy') v, count(*) n,
      sum(case when verdict='hit' then 1 else 0 end) hit,
      sum(benchmark_yesterday_hit) by_, sum(benchmark_ma5_hit) bm5,
      sum(case when direction='up' then 1 else 0 end) up, sum(case when direction='down' then 1 else 0 end) dn,
      sum(case when direction='flat' then 1 else 0 end) fl
      from forecast_events where kind='price' and pred_type='result' and verdict in ('hit','miss')
        and benchmark_yesterday_hit is not null and benchmark_ma5_hit is not null
      group by generation_version order by n desc`))
  if (vers) {
    out.push(`**分版本战绩**（同分母基准对照，口径同 r2 ；库在增长、数字随时点漂移）：`)
    out.push(`| version | n | AI 命中 | 昨日动量 | MA5 | up/down/flat |`)
    out.push(`|---|---|---|---|---|---|`)
    for (const r of vers) out.push(`| ${r.v} | ${r.n} | ${pct(r.hit, r.n)} | ${pct(r.by_, r.n)} | ${pct(r.bm5, r.n)} | ${r.up}/${r.dn}/${r.fl} |`)
    out.push('')
  }

  // pending 站错边（在途预测的最新价 vs 基期价，逆方向 >1% = 站错边）
  guard('pending 站错边', () => {
    const pend = q(`select id, story_id, direction, baseline_price, tickers, date from forecast_events
                    where kind='price' and verdict is null and superseded_at is null
                      and baseline_price is not null and direction in ('up','down')`)
    // 最新价快照：stock_market / commodity_market 尾部正则各扫一遍
    const lastClose = new Map()
    for (const r of q(`select ticker, substr(payload,-400) tail from stock_market where kind='history'`)) {
      const b = lastBarOf(r.tail); if (b?.close) lastClose.set(r.ticker, b)
    }
    for (const r of q(`select symbol, substr(payload,-400) tail from commodity_market where kind like 'spot-daily%'`)) {
      const b = lastBarOf(r.tail)
      if (b?.close && (!lastClose.has(r.symbol) || b.date > lastClose.get(r.symbol).date)) lastClose.set(r.symbol, b)
    }
    let checked = 0, wrong = 0
    const worst = []
    for (const r of pend) {
      let px = null
      if (r.story_id?.startsWith('commodity-')) px = lastClose.get(r.story_id.replace('commodity-', ''))
      if (!px) { try { const t = JSON.parse(r.tickers ?? '[]')[0]; if (t) px = lastClose.get(t) } catch {} }
      if (!px?.close) continue
      checked++
      const move = (px.close / r.baseline_price - 1) * 100
      const against = r.direction === 'up' ? -move : move
      if (against < -1) { wrong++; worst.push({ id: r.story_id, d: r.direction, move: +move.toFixed(1), against: +against.toFixed(1), date: r.date }) }
    }
    worst.sort((a, b) => b.against - a.against)
    M.pendingWrong = { checked, wrong }
    out.push(`**pending 站错边**：可核对 ${checked} 笔，逆方向 >1% 的 ${wrong} 笔（${pct(wrong, checked)}）`)
    for (const w of worst.slice(0, 8)) out.push(`- \`${w.id}\` ${w.d} 基期 ${w.date} 以来实际 ${w.move > 0 ? '+' : ''}${w.move}%`)
    out.push('')
  })

  // 校准：自称概率 vs 实际命中
  guard('校准', () => {
    const rows = q(`select probability p, count(*) n, sum(case when verdict='hit' then 1 else 0 end) h
                    from forecast_events where kind='price' and verdict in ('hit','miss') and probability is not null
                    group by p order by p`)
    out.push(`**概率校准**（自称概率 → 实际命中）：`)
    out.push(rows.map((r) => `p=${r.p} → ${pct(r.h, r.n)}（n=${r.n}）`).join(' · '))
    out.push('')
  })
}

/* ════════════════════════ 汇总：差值 + 发现 + 人工区 ════════════════════════ */
function faceDelta(prev) {
  out.push('## 0. 与上轮差值（机算；判断写在  人工区）\n')
  if (!prev) { out.push('_首轮，无基线。下轮起本表自动产出。_\n'); return }
  const rows = []
  const add = (label, a, b, fmt = (x) => x) => { if (a != null && b != null && a !== b) rows.push(`| ${label} | ${fmt(a)} | ${fmt(b)} | ${fmt(b - a)} |`) }
  add('账本总行', prev.ledger?.total, M.ledger?.total)
  add('已裁决', prev.ledger?.graded, M.ledger?.graded)
  add('在途', prev.ledger?.pending, M.ledger?.pending, (x) => x.toLocaleString())
  add('事件总量', prev.content?.events, M.content?.events)
  add('近 7 天新增事件', prev.content?.last7d, M.content?.last7d)
  add('信源数', prev.content?.sources, M.content?.sources)
  add('表数量', prev.tables?.length, M.tables?.length)
  add('/api/state MB', prev.stateBytes, M.stateBytes, (x) => (x / 1048576).toFixed(2))
  add('fix 占比', prev.git?.fixRatio, M.git?.fixRatio, (x) => (x * 100).toFixed(1) + '%')
  add('停更专题数', Object.keys(prev.stalledStories ?? {}).length, Object.keys(M.stalledStories ?? {}).length)
  if (rows.length) {
    out.push(`| 指标 | 上轮（${prev.date}） | 本轮 | Δ |`)
    out.push(`|---|---|---|---|`)
    out.push(...rows)
  } else out.push('_关键指标零变化——这本身值得在  写一句判断。_')
  // G1 超额差值单列
  if (prev.g1?.newExcess && M.g1?.newExcess) {
    out.push(`\n**G1 新版方向超额**：${['up', 'down', 'flat'].map((d) => {
      const a = prev.g1.newExcess[d], b = M.g1.newExcess[d]
      return b != null ? `${d} ${a != null ? pp(a) : '—'} → ${pp(b)}` : null
    }).filter(Boolean).join(' · ')}`)
  }
  out.push('')
}

function faceFindings() {
  out.push('## 6.5 发现清单（机检候选；人可升降级）\n')
  const order = { P0: 0, P1: 1, P2: 2, P3: 3 }
  const dedup = [...new Map(findings.map((f) => [f[2], f])).values()].sort((a, b) => order[a[0]] - order[b[0]])
  if (!dedup.length) { out.push('_本轮机检零发现。_\n'); return }
  for (const [sev, area, text] of dedup) out.push(`- **${sev}**〔${area}〕${text}`)
  out.push('')
}

function faceHuman(roundNo, prev) {
  out.push(`## 7. 人工区（校验纪律：人只写这三样——差值的判断、结论、活指针推进项）\n`)
  out.push(`> 本轮 = 第 ${roundNo} 轮全量校验。机检读数如上，以下由校验人填写（写不满 = 校验没做完）。\n`)
  out.push(`### 7.1 差值判断（对  每一行：为什么会变？是预期内还是异常？）`)
  out.push(`\n- （待填）\n`)
  out.push
  out.push(`\n- （待填）\n`)
  out.push(`### 7.3 活指针推进项（**每轮最后一项动作**：本轮哪些结论必须回写 CLAUDE.md / 部门 PROMPT / 计划书？不回写的理由？）`)
  out.push(`\n- （待填）\n`)
  out.push(`### 7.4 下轮重点\n\n- （待填）\n`)
  if (!prev) out.push(`> 首轮提醒：本稿全部数字为基线；差值表自下轮起自动产出。`)
}

/* ════════════════════════ main ════════════════════════ */
async function main() {
  fs.mkdirSync(OPT.out, { recursive: true })
  const files = fs.readdirSync(OPT.out).filter((f) => /^round-\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort()
  const todayFile = `round-${TODAY}.md`
  const prevFiles = files.filter((f) => f !== todayFile)
  let prev = null
  if (prevFiles.length) {
    const txt = fs.readFileSync(path.join(OPT.out, prevFiles[prevFiles.length - 1]), 'utf8')
    const m = txt.match(/<!--round-review-metrics\n([\s\S]*?)\n-->/)
    if (m) { try { prev = JSON.parse(m[1]) } catch { /* 上一份损坏就当首轮 */ } }
  }
  const roundNo = files.length + (files.includes(todayFile) ? 0 : 1)

  // 先跑六个面（写满 M 与 findings），再算差值，最后拼装：头部 + 差值 + 六面 + 发现 + 人工区
  face1()
  face2(prev)
  await face2b()
  face3(prev)
  face4(prev)
  face5()
  face6()
  faceFindings()
  const bodyMd = out.join('\n')
  out.length = 0

  faceDelta(prev)
  const deltaMd = out.join('\n')
  out.length = 0

  faceHuman(roundNo, prev)
  const humanMd = out.join('\n')
  out.length = 0

  const header = [
    `# 轮次校验 · ${TODAY}（第 ${roundNo} 轮 · 全量）`, ``,
    `> 生成：\`node scripts/round-review.mjs\`（只读、可复跑；r2  纪律）· 数据时点 ${new Date().toLocaleString('sv-SE')}`,
    `> 基线：${prev ? `上轮 ${prev.date}（HEAD \`${prev.gitHead ?? '?'}\`）` : '首轮，无基线'}`, ``,
  ].join('\n')

  const failuresMd = failures.length
    ? `\n## 附：本轮机检失败项（这些格子没测成，结论覆盖不到）\n\n` + failures.map(([l, e]) => `- ⚠ ${l}：${e}`).join('\n') + '\n'
    : ''

  const report = header + '\n' + deltaMd + '\n' + bodyMd + '\n' + humanMd + failuresMd
    + `\n<!--round-review-metrics\n${JSON.stringify(M, null, 1)}\n-->\n`

  if (OPT.json) { console.log(JSON.stringify(M, null, 2)); return }
  fs.writeFileSync(path.join(OPT.out, todayFile), report)
  console.log(`✓ 第 ${roundNo} 轮校验报告：${path.join(OPT.out, todayFile)}`)
  console.log(`  发现：P0 ${findings.filter((f) => f[0] === 'P0').length} · P1 ${findings.filter((f) => f[0] === 'P1').length} · P2 ${findings.filter((f) => f[0] === 'P2').length} · 机检失败项 ${failures.length}`)
}

main().catch((err) => { console.error('round-review 失败：', err); process.exit(1) })
