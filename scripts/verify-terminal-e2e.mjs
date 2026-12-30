#!/usr/bin/env node
// 终端核心流程自动化测试（复查报告，既定实施）：真实浏览器（headless Chrome）
// 覆盖七类核心交互，每个用例独立断言 + 失败输出期望/实际，总退出码 0/1。
// CDP 层迁移（同 verify-ui）：原手写 WebSocket CDP 客户端（spawn Chrome
// --remote-debugging-port=9334 + /json/new + 手动 id 关联）三轮修复不稳定（unsettled
// top-level await exit 13 / Log.enable 无响应），整体换成 puppeteer-core 25：
//   - puppeteer.launch 自己拉起系统 headless Chrome，userDataDir = BL_E2E_PROFILE
//     （缺省 /tmp/bl-terminal-e2e-profile，每次启动即清）；
// Chrome 路径 BL_E2E_CHROME 继续生效；缺省 macOS 路径
//     找不到时用 PATH 里的 google-chrome；
//   - BL_E2E_CDP_PORT：puppeteer 自己管理调试通道（浏览器进程内 pipe），该 env 在新架构下
//     无意义——向后兼容容忍其存在（读取但不使用，第三方环境的旧调用不报错）；
//   - console 错误/未捕获异常仍经 page.createCDPSession() 订阅 Log.entryAdded /
//     Runtime.exceptionThrown 收集（同旧口径，429 限流豁免保留）；eval 保留硬超时竞速；
//   - 兼容性改造语义全部保留：top-level await 折入 main()、连接错误带可读信息退出、
//     全局硬看门狗（8 分钟，unref）兜底未知挂起路径。
//
// 七类用例：
//   1. 路由重定向   /terminal → /terminal/hk；/terminal/unknown → /terminal/hk
//   2. 无效 ticker  /terminal/hk/stock/ZZZZ.HK → 「未找到该股票」提示可见 + URL 诚实保留
//   3. 跨市场搜索   港股搜「宁德时代」→ 「其他分类中有 N 只匹配」（关键词与期望数从 /api/state 实算）
//   4. 自选添加/移除 点 ＋ → 自选计数 +1 → 点 ✓ → 计数 -1（独立测试 profile，结束还原初始集合）
//   5. 预测筛选     选中个股 → 点预测 chip → 第四列「已过滤」提示出现 → 取消恢复
//                  （库中无带依据 pending 事件预测时跳过并报告）
//   6. 移动端三段   375px 模拟 → 列表/概览/事件线 tab 互斥切换（同一时刻恰一段可见）
//   7. 商品列选择   /terminal/commodity?ref=SPOT-AL → 标题「铝（SPOT-AL）· Blue Line」；
//                  ref=BAD 自动修正为合法品种（修正目标 = 修正瞬间列表首行，随现货数据动态，
//                  断言 URL 与选中行/标题三者一致而非硬编码品种）
//
// 用法：
//   node scripts/verify-terminal-e2e.mjs            # 全部用例
//   node scripts/verify-terminal-e2e.mjs --case=4   # 只跑第 4 个用例（迭代调试用）
// 前置：本地 vite dev (3000) 与 server (8787) 已启动；Chrome 已安装。
// 无残留：游客态（不注入 token）；自选用例结束把清单还原为初始集合；profile 目录每次启动即清。
import puppeteer from 'puppeteer-core'
import { rmSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BASE = 'http://localhost:3000'
// 第三方环境兼容（复查报告 Node/Chrome 环境跑不通）：Chrome 二进制 /
// profile 目录仍可经环境变量覆盖（BL_E2E_CHROME / BL_E2E_PROFILE）。缺省值仍是本机开发形态。
// BL_E2E_CDP_PORT 在新架构（puppeteer 自管调试通道）下无意义，向后兼容容忍（见头注释）。
const CDP_PORT_LEGACY = Number(process.env.BL_E2E_CDP_PORT ?? '9334')
void CDP_PORT_LEGACY
const PROFILE = process.env.BL_E2E_PROFILE ?? '/tmp/bl-terminal-e2e-profile'
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const CHROME = process.env.BL_E2E_CHROME ?? (existsSync(MAC_CHROME) ? MAC_CHROME : 'google-chrome')
// 单次 CDP 会话请求无响应超时：任何一条 send 都会在 30s 内结算，不会把整个套件挂死
const SEND_TIMEOUT_MS = 30_000
// 全局硬看门狗（unref）：即使出现未知挂起路径（第三方 Node/Chrome 组合的握手差异），
// 也会在 8 分钟内带着可读错误退出，绝不再出现「Detected unsettled top-level await / exit 13」
const HARD_TIMEOUT_MS = 8 * 60_000

const arg = (name, dflt) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? dflt
const onlyCase = arg('case', '')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 数据准备（与前端同口径的谓词，期望值全部从 /api/state 实算，不硬编码库内容）──────
// stocks 模块级（caseInvalidTicker/crossMarketSample/predFilterSample 引用）；值在 main() 内填充。
let stocks = []
const nameOf = (s) => ((s.title ?? '').replace(/（[^（）]*）个股动态$/, '').replace(/个股动态$/, '').trim())
// 与 terminalData.stockCategoryOf / exchangeOf 同口径
const catOf = (t) => {
  const u = (t ?? '').toUpperCase()
  if (u.endsWith('.HK')) return 'hk'
  if (u.endsWith('.AX')) return 'ax'
  if (u.endsWith('.SS') || u.endsWith('.SZ')) return 'cn'
  return null
}
// 与 StockListPane.kwMatches 同口径（ticker / 中文名，小写包含）
const kwMatches = (s, kw) => (s.tickers?.[0] ?? '').toLowerCase().includes(kw) || nameOf(s).toLowerCase().includes(kw)

// 跨市场搜索样本（用例 3）：优先「宁德时代」，库中无则跳过该用例（环境依赖，见用例函数）。
function crossMarketSample() {
  const hkStocks = stocks.filter((s) => catOf(s.tickers?.[0]) === 'hk')
  const others = stocks.filter((s) => catOf(s.tickers?.[0]) !== 'hk')
  for (const kw of ['宁德时代', '贵州茅台', '比亚迪']) {
    if (hkStocks.some((s) => kwMatches(s, kw))) continue
    const n = others.filter((s) => kwMatches(s, kw)).length
    if (n > 0) return { kw, expected: n }
  }
  return null
}

// 预测筛选样本（用例 5）：带依据（evidenceEventIds）的 pending 事件预测的个股。
function predFilterSample() {
  for (const s of stocks) {
    const t = s.tickers?.[0]
    if (!catOf(t)) continue
    const pred = (s.forecast?.events ?? []).find((e) => !e.verdict && (e.evidenceEventIds?.length ?? 0) > 0)
    if (pred) return { story: s, pred }
  }
  return null
}

// ── Chrome + puppeteer harness（迁移；语义对齐旧手写 WS CDP 层）──────────
// browser 在 main() 内 launch（模块级启动会在第三方环境 chrome 缺失时留下半初始化状态）。
let browser = null
async function stopBrowser() {
  if (!browser) return
  await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 15_000))]).catch(() => {})
  try { browser.process()?.kill('SIGKILL') } catch { /* 已退出 */ }
}

// eval 硬超时竞速（同 verify-ui：eval 请求在大状态渲染卡死时可能永远排队）
function evalIn(page, expr, timeoutMs = 20000) {
  return Promise.race([
    page.evaluate(expr),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`eval timeout ${timeoutMs}ms`)), timeoutMs)),
  ])
}

// 导航：渲染等待全部交给 waitFor 轮询（等价旧实现 Page.navigate 立即返回的语义）；
// 导航失败（连接错误等）不抛——由用例断言经 waitFor 超时暴露，与旧行为一致。
async function goto(page, url) {
  try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }) } catch { /* 用例断言兜底 */ }
}

// CDP 会话请求硬超时：任何一条 send 都会在 30s 内结算，不会把整个套件挂死
async function cdpSend(cdp, method, params = {}, timeoutMs = SEND_TIMEOUT_MS) {
  return Promise.race([
    cdp.send(method, params),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${method} 无响应（${timeoutMs}ms 超时）`)), timeoutMs)),
  ])
}

// 页面级事件收集：等价旧 cdp.events（Log.entryAdded / Runtime.exceptionThrown）。
async function attachPage(page) {
  const cdp = await page.createCDPSession()
  await cdpSend(cdp, 'Log.enable')
  await cdpSend(cdp, 'Runtime.enable')
  const logEntries = []
  const exceptions = []
  cdp.on('Log.entryAdded', (p) => logEntries.push(p?.entry ?? {}))
  cdp.on('Runtime.exceptionThrown', (p) => exceptions.push(p))
  return { logEntries, exceptions }
}

// 轮询等待条件成立（大状态渲染固定 sleep 不可靠）；返回耗时 ms，超时 -1。
async function waitFor(page, expr, timeoutMs = 30000, intervalMs = 800) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const v = await evalIn(page, expr, Math.min(10000, timeoutMs)).catch(() => false)
    if (v) return Date.now() - t0
    await sleep(intervalMs)
  }
  return -1
}

// 浏览器健康检查（同 verify-ui 口径；429 限流豁免——测量环境冲突而非页面缺陷）
function browserChecks(env) {
  const exceptions = env.exceptions
  const consoleErrors = env.logEntries.filter((e) => e.level === 'error')
  const realErrors = consoleErrors.filter((e) => !/429/.test(e.text ?? ''))
  const rateLimited = consoleErrors.length - realErrors.length
  return [
    { name: '未捕获异常', ok: exceptions.length === 0, detail: `${exceptions.length} 个（${exceptions[0]?.exceptionDetails?.text ?? ''}）` },
    {
      name: '控制台错误',
      ok: realErrors.length === 0,
      detail: realErrors.slice(0, 3).map((e) => e.text?.slice(0, 80) ?? '?').join(' | '),
      note: rateLimited ? `429 限流 ${rateLimited} 条已豁免` : '',
    },
  ]
}

// ── 用例 1：路由重定向 ─────────────────────────────────────────────────────────
// /terminal/hk 的瞬态窗口只有一次 React 提交（随后默认选中第一名的 replace 立刻覆盖），
// 轮询根本抓不到——用 pushState/replaceState 插桩记录每次路径变化再断言（确定性）。
// puppeteer 的 evaluateOnNewDocument 注册一次即对后续所有导航生效（旧实现每次导航前
// addScript 一次，同一脚本重复注入无害——新实现等效且更干净）。
/* global window, location, history */
const NAV_LOG_FN = () => {
  window.__navLog = []
  const rec = () => window.__navLog.push(location.pathname)
  const origPush = history.pushState.bind(history)
  const origReplace = history.replaceState.bind(history)
  history.pushState = function (...a) { const r = origPush(...a); rec(); return r }
  history.replaceState = function (...a) { const r = origReplace(...a); rec(); return r }
  window.addEventListener('popstate', rec)
  rec()
}
async function caseRoutes(page) {
  const checks = []
  await page.evaluateOnNewDocument(NAV_LOG_FN)
  for (const [from, expect] of [['/terminal', '/terminal/hk'], ['/terminal/unknown', '/terminal/hk']]) {
    await goto(page, BASE + from)
    // 先等落定（客户端 Navigate 是挂载后异步触发，过早读 log 会漏掉重定向记录），
    // 再读全量路径历史断言。落定后可能已自动选中第一名个股（默认选中 replace），属设计行为。
    const settled = await waitFor(page, `/^\\/terminal\\/hk(\\/stock\\/[A-Z0-9.]+)?$/.test(location.pathname)`, 30000)
    const log = await evalIn(page, 'window.__navLog')
    // 断言：初始 URL 如实记录（log[0]）+ 重定向目标随后出现。
    // 注意 log 前部有同路径重复记录（注入 rec() + React Router 初始化时对同一 URL 的
    // replaceState 归一），属插桩噪声，故不用「前 N 条」窗口而用「log[0] + 其后出现过目标」。
    const i0 = Array.isArray(log) && log[0] === from
    const redirected = Array.isArray(log) && log.slice(1).includes(expect)
    checks.push({
      name: `重定向 ${from} → ${expect}`,
      ok: settled >= 0 && i0 && redirected,
      detail: `实际路径记录 [${(log ?? []).slice(0, 6).join(' → ')}]${settled < 0 ? '（30s 未落定）' : ''}`,
      note: '',
    })
    checks.push({
      name: `${from} 落地港股域`,
      ok: settled >= 0,
      detail: `实际 ${await evalIn(page, 'location.pathname')}`,
      note: settled >= 0 ? '港股列表或默认选中股' : '',
    })
  }
  const rendered = await waitFor(page, `document.querySelector('nav[aria-label="大类"]') !== null`, 30000)
  checks.push({ name: '终端渲染', ok: rendered >= 0, detail: '重定向后四栏终端未渲染', note: rendered >= 0 ? '四栏终端已渲染' : '' })
  return checks
}

// ── 用例 2：无效 ticker ────────────────────────────────────────────────────────
async function caseInvalidTicker(page) {
  const checks = []
  const bad = stocks.some((s) => (s.tickers?.[0] ?? '').toUpperCase() === 'ZZZZ.HK') ? 'ZZZZZ.HK' : 'ZZZZ.HK'
  await goto(page, BASE + `/terminal/hk/stock/${bad}`)
  const shown = await waitFor(page, `document.body.innerText.includes('未找到该股票')`, 30000)
  const path = await evalIn(page, 'location.pathname')
  const named = await evalIn(page, `document.body.innerText.includes(${JSON.stringify(`未找到该股票 ${bad}`)})`)
  const backLink = await evalIn(page, `[...document.querySelectorAll('a')].some((a) => a.getAttribute('href') === '/terminal/hk' && /返回/.test(a.textContent))`)
  checks.push({ name: '「未找到该股票」提示可见', ok: shown >= 0, detail: shown < 0 ? `30s 超时未见提示（路径 ${path}）` : '', note: `${shown}ms` })
  checks.push({ name: 'URL 诚实保留', ok: path === `/terminal/hk/stock/${bad}`, detail: `期望 /terminal/hk/stock/${bad}，实际 ${path}` })
  checks.push({ name: '提示含 ticker 名', ok: Boolean(named), detail: `文案未含「未找到该股票 ${bad}」` })
  checks.push({ name: '返回列表入口', ok: Boolean(backLink), detail: '未找到「返回…列表」链接' })
  return checks
}

// ── 用例 3：跨市场搜索 ─────────────────────────────────────────────────────────
async function caseCrossMarket(page) {
  const sample = crossMarketSample()
  if (!sample) return [{ name: '跨市场搜索', skip: true, ok: true, detail: '', note: '跳过：本地库无跨市场样本（无任何名称/代码只存在于其他分类的个股）' }]
  const { kw, expected } = sample
  const expectedLinks = Math.min(stocks.filter((s) => catOf(s.tickers?.[0]) !== 'hk' && kwMatches(s, kw) && catOf(s.tickers?.[0])).length, 5)
  const checks = []
  await goto(page, BASE + '/terminal/hk')
  await waitFor(page, `document.querySelector('input[aria-label="搜索个股（代码或名称）"]') !== null`)
  // React 受控输入：原生 setter + input 事件（直接赋 value 不触发 onChange）
  await evalIn(page, `(() => {
    const input = document.querySelector('input[aria-label="搜索个股（代码或名称）"]')
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(kw)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  const hint = await waitFor(page, `document.body.innerText.includes('其他分类中有')`, 15000)
  const info = await evalIn(page, `(() => {
    const m = document.body.innerText.match(/其他分类中有\\s*(\\d+)\\s*只匹配/)
    // 跨市场直达链接：过滤掉当前分类(hk)列表行链接——页面上同时挂载三套布局实例
    // （桌面/中宽/移动），隐藏实例的搜索框为空不产生跨市场链接，但列表行链接全在，
    // 必须排除否则会把列表行误计入。
    const cross = [...document.querySelectorAll('section[aria-label="个股列表"] a[href*="/stock/"]')]
      .filter((a) => !a.getAttribute('href').includes('/hk/stock/')).length
    return {
      count: m ? +m[1] : -1,
      noMatch: document.body.innerText.includes('没有匹配的个股'),
      links: cross,
    }
  })()`)
  checks.push({ name: `跨市场提示出现（搜「${kw}」）`, ok: hint >= 0, detail: hint < 0 ? '15s 超时未见「其他分类中有 N 只匹配」' : '', note: `${hint}ms` })
  checks.push({ name: '匹配数等于实算值', ok: info.count === expected, detail: `期望 ${expected}，实际 ${info.count}`, note: `state 实算 ${expected} 只` })
  checks.push({ name: '当前分类空态', ok: info.noMatch, detail: '未见「没有匹配的个股」' })
  checks.push({ name: '直达链接渲染', ok: info.links >= 1 && info.links === expectedLinks, detail: `期望 ${expectedLinks} 条，实际 ${info.links} 条`, note: '列表只展示前 5 条' })
  // 清空搜索还原（同 tab 内后续无步骤，防御性）
  await evalIn(page, `(() => { const i = document.querySelector('input[aria-label="搜索个股（代码或名称）"]'); const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; s.call(i, ''); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  return checks
}

// ── 用例 4：自选添加/移除（计数 +1 → -1，结束还原初始集合）──────────────────────
// 行身份必须按 ticker 钉住：列表按收盘涨跌排序，异步 closes 数据到达会重排，「第一行」
// 会在两次点击之间换股——一切点击/读取都走「含 /stock/<T> 链接的行」定位。
const readWatchExpr = `(() => {
  const lists = JSON.parse(localStorage.getItem('blueline.watchlists') ?? '[]')
  const active = localStorage.getItem('blueline.watchlists.active')
  const list = lists.find((l) => l.id === active) ?? lists[0] ?? null
  return list ? list.tickers.map((t) => String(t).toUpperCase()) : []
})()`
const watchTotalExpr = `(() => {
  const a = document.querySelector('nav[aria-label="大类"] a[href="/terminal/watch"]')
  if (!a) return -1
  const parts = a.innerText.replace(/\\s+/g, '').split('/')
  const num = (parts[1] ?? parts[0]).match(/\\d+/)
  return num ? +num[0] : -1
})()`
const starBtnOf = (T) => `document.querySelector('section[aria-label="个股列表"] a[href$="/stock/${T}"]')?.closest('li')?.querySelector('button[aria-pressed]')`
const firstRowExpr = `(() => {
  const li = document.querySelector('section[aria-label="个股列表"] li')
  if (!li) return null
  const link = li.querySelector('a[href*="/stock/"]')
  const star = li.querySelector('button[aria-pressed]')
  return {
    ticker: link ? link.getAttribute('href').split('/').pop() : null,
    pressed: star ? star.getAttribute('aria-pressed') === 'true' : null,
    text: star ? star.textContent.trim() : null,
  }
})()`

async function caseWatch(page) {
  const checks = []
  await goto(page, BASE + '/terminal/hk')
  await waitFor(page, `document.querySelector('nav[aria-label="大类"]') !== null && document.querySelector('section[aria-label="个股列表"] li button[aria-pressed]') !== null`)
  const w0 = await evalIn(page, readWatchExpr)
  const ui0 = await evalIn(page, watchTotalExpr)
  checks.push({ name: '初始计数与本地自选一致', ok: ui0 === w0.length, detail: `UI 计数 ${ui0} ≠ localStorage ${w0.length}`, note: `初始自选 ${w0.length} 只` })

  const row = await evalIn(page, firstRowExpr)
  if (!row?.ticker || row.pressed == null) {
    checks.push({ name: '自选按钮定位', ok: false, detail: '首行未找到 ticker 或自选按钮' })
    return checks
  }
  const T = row.ticker
  const initiallyIn = row.pressed

  // 归一化：先确保目标不在清单（若初始在清单，点 ✓ 移除——本身即「✓ → 计数 -1」路径的实拍）
  if (initiallyIn) {
    await evalIn(page, `(${starBtnOf(T)})?.click(); true`)
    const off = await waitFor(page, `(${starBtnOf(T)})?.getAttribute('aria-pressed') === 'false'`, 10000)
    if (off < 0) checks.push({ name: '归一化移除', ok: false, detail: '点击 ✓ 后 10s 未变未选态' })
  }
  const base = w0.length - (initiallyIn ? 1 : 0)

  // 点 ＋ → 计数 +1（以 localStorage 与 UI 计数收敛为准，pressed 态随后）
  const starTextBefore = await evalIn(page, `(${starBtnOf(T)})?.textContent.trim() ?? ''`)
  await evalIn(page, `(${starBtnOf(T)})?.click(); true`)
  const added = await waitFor(page, `(${readWatchExpr}).includes(${JSON.stringify(T)})`, 10000)
  const on = await waitFor(page, `(${starBtnOf(T)})?.getAttribute('aria-pressed') === 'true'`, 10000)
  await waitFor(page, `(${watchTotalExpr}) === ${base + 1}`, 10000)
  const w1 = await evalIn(page, readWatchExpr)
  const ui1 = await evalIn(page, watchTotalExpr)
  checks.push({ name: `点 ＋（${T}）自选计数 +1`, ok: added >= 0 && on >= 0 && w1.length === base + 1 && w1.includes(T) && ui1 === base + 1, detail: `pressed=${on >= 0} · localStorage ${w1.length}（期望 ${base + 1}）· UI 计数 ${ui1}`, note: `按钮符号「${starTextBefore}」→「✓」` })

  // 点 ✓ → 计数 -1
  await evalIn(page, `(${starBtnOf(T)})?.click(); true`)
  const removed = await waitFor(page, `!(${readWatchExpr}).includes(${JSON.stringify(T)})`, 10000)
  const off2 = await waitFor(page, `(${starBtnOf(T)})?.getAttribute('aria-pressed') === 'false'`, 10000)
  await waitFor(page, `(${watchTotalExpr}) === ${base}`, 10000)
  const w2 = await evalIn(page, readWatchExpr)
  const ui2 = await evalIn(page, watchTotalExpr)
  checks.push({ name: `点 ✓（${T}）自选计数 -1`, ok: removed >= 0 && off2 >= 0 && w2.length === base && !w2.includes(T) && ui2 === base, detail: `pressed=${off2 >= 0} · localStorage ${w2.length}（期望 ${base}）· UI 计数 ${ui2}`, note: '按钮符号「✓」→「＋」' })

  // 还原初始集合（初始在清单的补回；初始不在则已还原）
  if (initiallyIn) {
    await evalIn(page, `(${starBtnOf(T)})?.click(); true`)
    await waitFor(page, `(${readWatchExpr}).includes(${JSON.stringify(T)})`, 10000)
  }
  const w3 = await evalIn(page, readWatchExpr)
  const same = [...w3].sort().join(',') === [...w0].sort().join(',')
  checks.push({ name: '结束还原初始集合', ok: same, detail: `期望 [${w0.join(',')}]，实际 [${w3.join(',')}]`, note: initiallyIn ? '原在清单，已补回' : '原本不在，已移出' })
  return checks
}

// ── 用例 5：预测筛选（第四列过滤提示出现 → 取消恢复）──────────────────────────
async function casePredFilter(page) {
  const sample = predFilterSample()
  if (!sample) return [{ name: '预测筛选', skip: true, ok: true, detail: '', note: '跳过：本地库无带依据（evidenceEventIds）的 pending 事件预测' }]
  const { story, pred } = sample
  const t = story.tickers[0]
  const checks = []
  // 期望过滤条数 = 依据事件 ∩ 当前加载的事件（与 EventsPane matchedCount 同口径，前端在裁剪后数组上算）
  const evIds = new Set((story.events ?? []).map((e) => e.id))
  const expectedN = (pred.evidenceEventIds ?? []).filter((id) => evIds.has(id)).length

  await goto(page, BASE + `/terminal/${catOf(t)}/stock/${t}`)
  const chips = await waitFor(page, `document.querySelector('section[aria-label="依据与事件线"] button[aria-pressed]') !== null`, 30000)
  if (chips < 0) {
    checks.push({ name: '预测筛选 chip 渲染', ok: false, detail: `30s 未找到可过滤 chip（${t} 应有 pending 预测 ${pred.title.slice(0, 30)}…）` })
    return checks
  }
  await evalIn(page, `document.querySelector('section[aria-label="依据与事件线"] button[aria-pressed]').click(); true`)
  const hintShown = await waitFor(page, `document.body.innerText.includes('已过滤：只看预测')`, 10000)
  // chip 标题与提示行文本在同一个 DOM 快照内提取对比：服务端 cron 可能在用例运行中途
  // 重新生成预测（Node 侧采样与页面加载之间存在秒级竞态），跨快照比字符串会假失败；
  // 「提示行引用的就是被点中的预测」这个 UI 不变量只在同一快照内成立。
  const filtered = await evalIn(page, `(() => {
    const sec = document.querySelector('section[aria-label="依据与事件线"]')
    const chip = sec.querySelector('button[aria-pressed]')
    const chipTitle = chip ? ((chip.querySelector('span.truncate') ?? chip).innerText || '').trim() : ''
    const row = [...sec.querySelectorAll('button')].find((b) => b.innerText.includes('✕ 取消'))
    const hintText = row ? row.innerText : ''
 // 新文案兼容：预测过滤行条件性带「当前显示 M 条」（仅当 M < 依据数时），
    // 双过滤叠加另带「当前时间线显示交集 M 条」；两条都不出现时（常见：M == 依据数）
    // 改读时间线容器实际渲染事件行数（BilibiliTimeline ol li；无 ol = 空态 0 条）——
    // 渲染计数恒成立，不再依赖条件性文案。
    const m = row ? row.innerText.match(/当前显示\\s*(\\d+)\\s*条|当前时间线显示交集\\s*(\\d+)\\s*条/) : null
    const hasList = sec.querySelector('ol') !== null
    const rendered = sec.querySelectorAll('ol li').length
    return {
      chipTitle, hintText,
      count: m ? +((m[1] ?? m[2])) : -1,
      rendered: hasList ? rendered : 0,
      chipPressed: chip ? chip.getAttribute('aria-pressed') : null,
    }
  })()`)
  const norm = (s) => (s ?? '').replace(/\s+/g, '')
  checks.push({ name: `点预测 → 第四列过滤提示（${t}）`, ok: hintShown >= 0, detail: hintShown < 0 ? `10s 未见「已过滤」提示（预测「${pred.title.slice(0, 40)}」）` : '', note: `${hintShown}ms` })
  checks.push({ name: 'chip 选中态', ok: filtered.chipPressed === 'true', detail: `aria-pressed=${filtered.chipPressed}` })
  checks.push({ name: '提示行引用被点预测', ok: filtered.chipTitle.length > 0 && norm(filtered.hintText).includes(norm(filtered.chipTitle)), detail: `hint「${filtered.hintText.slice(0, 60)}」vs chip「${filtered.chipTitle.slice(0, 60)}」` })
  if (norm(filtered.chipTitle) === norm(pred.title)) {
    const countOk = filtered.count === expectedN || (filtered.count < 0 && filtered.rendered === expectedN)
    checks.push({ name: '过滤条数=实算值', ok: countOk, detail: `期望 ${expectedN} 条，实际 ${filtered.count >= 0 ? `${filtered.count} 条（提示行文案）` : `${filtered.rendered} 条（时间线渲染计数）`}`, note: `依据 ${pred.evidenceEventIds.length} 条 ∩ 已加载 ${evIds.size} 条` })
  } else {
    checks.push({ name: '过滤条数=实算值', ok: true, note: `跳过实算比对：页面预测「${filtered.chipTitle.slice(0, 30)}…」≠ 采样「${pred.title.slice(0, 30)}…」（运行中数据更新，属预期竞态）` })
  }
  // 取消恢复（点 ✕ 取消整行）
  await evalIn(page, `[...document.querySelector('section[aria-label="依据与事件线"]').querySelectorAll('button')].find((b) => b.innerText.includes('✕ 取消')).click(); true`)
  const gone = await waitFor(page, `!document.body.innerText.includes('已过滤：只看预测')`, 10000)
  const after = await evalIn(page, `document.querySelector('section[aria-label="依据与事件线"] button[aria-pressed]').getAttribute('aria-pressed')`)
  checks.push({ name: '取消 → 过滤恢复', ok: gone >= 0 && after === 'false', detail: `提示消失=${gone >= 0} · aria-pressed=${after}`, note: '「✕ 取消」整行可点' })
  return checks
}

// ── 用例 6：移动端三段互斥切换（375px）─────────────────────────────────────────
// 页面同时挂载三套布局实例（桌面/中宽/移动），document.querySelector 会命中 DOM 里
// 最靠前的隐藏实例——可见性查询必须限定在移动端容器内（底部 tab 导航的父容器）。
const paneVisExpr = `(() => {
  const root = document.querySelector('nav[aria-label="栏目切换（移动端）"]')?.parentElement
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.height > 0 && r.width > 0 }
  if (!root) return { list: false, overview: false, events: false }
  return {
    list: vis(root.querySelector('section[aria-label="个股列表"]')),
    overview: vis(root.querySelector('section[aria-label*="概览"]')),
    events: vis(root.querySelector('section[aria-label="依据与事件线"]')),
  }
})()`

async function caseMobile(page) {
  const checks = []
  await goto(page, BASE + '/terminal/hk')
  const tabs = await waitFor(page, `document.querySelector('nav[aria-label="栏目切换（移动端）"]') !== null`, 30000)
  if (tabs < 0) { checks.push({ name: '移动端底部 tab', ok: false, detail: '30s 未见「栏目切换（移动端）」导航' }); return checks }
  // 等默认选中第一名个股完成（概览/事件线 tab 解锁）
  await waitFor(page, `[...document.querySelector('nav[aria-label="栏目切换（移动端）"]').querySelectorAll('button')].every((b) => !b.disabled)`, 20000)
  const labels = await evalIn(page, `[...document.querySelector('nav[aria-label="栏目切换（移动端）"]').querySelectorAll('button')].map((b) => b.textContent.trim())`)
  checks.push({ name: '三段 tab 齐全', ok: labels.join(',') === '列表,概览,事件线', detail: `实际 [${labels.join(',')}]` })

  // 每段点击后断言：aria-current 迁移 + 恰一段可见（互斥）
  const expectPane = { 列表: 'list', 概览: 'overview', 事件线: 'events' }
  let prevVis = null
  for (const label of ['列表', '事件线', '概览']) {
    await evalIn(page, `[...document.querySelector('nav[aria-label="栏目切换（移动端）"]').querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click(); true`)
    const cur = await waitFor(page, `document.querySelector('nav[aria-label="栏目切换（移动端）"] button[aria-current="page"]')?.textContent.trim() === ${JSON.stringify(label)}`, 10000)
    const vis = await evalIn(page, paneVisExpr)
    const visible = Object.entries(vis).filter(([, v]) => v).map(([k]) => k)
    const expected = expectPane[label]
    const mutual = visible.length === 1 && visible[0] === expected
    checks.push({
      name: `切「${label}」段互斥可见`,
      ok: cur >= 0 && mutual,
      detail: cur < 0 ? `aria-current 未迁移（${label}）` : `可见段 [${visible.join(',')}]（期望仅 ${expected}）`,
      note: `prev [${prevVis?.join(',') ?? '-'}] → now [${visible.join(',')}]`,
    })
    prevVis = visible
  }
  return checks
}

// ── 用例 7：商品列选择（标题 + ref 自动修正）───────────────────────────────────
// 同样有三套布局实例，全部查询限定在可见的 section[aria-label="大宗商品"] 内。
// 选中行的第一个 span 是 aria-hidden 的选中指示条（无文本），取文本时须排除。
const commodityVisSec = `[...document.querySelectorAll('section[aria-label="大宗商品"]')].find((s) => s.getBoundingClientRect().width > 0)`
async function caseCommodity(page) {
  const checks = []
  // 7a：SPOT-AL 直达 → 动态标题
  await goto(page, BASE + '/terminal/commodity?ref=SPOT-AL')
  await waitFor(page, `${commodityVisSec} !== undefined`)
  const titleOk = await waitFor(page, `document.title === '铝（SPOT-AL）· Blue Line'`, 20000)
  const selA = await evalIn(page, `(() => {
    const sec = ${commodityVisSec}
    if (!sec) return null
    const cur = sec.querySelector('li button[aria-current="page"]')
    const spans = cur ? [...cur.querySelectorAll('span')].filter((s) => !s.hasAttribute('aria-hidden')) : []
    const chip = [...sec.querySelectorAll('span')].find((s) => s.textContent.trim() === 'SPOT-AL')
    return { label: spans[0]?.innerText ?? '', shortRef: spans[1]?.innerText ?? '', headerChip: chip?.textContent.trim() ?? '' }
  })()`)
  checks.push({ name: '标题「铝（SPOT-AL）· Blue Line」', ok: titleOk >= 0, detail: `实际标题「${await evalIn(page, 'document.title')}」`, note: `${titleOk}ms` })
  checks.push({ name: '选中行与 URL 一致', ok: selA?.shortRef === 'AL' && selA?.label === '铝', detail: `选中行 label=${selA?.label} shortRef=${selA?.shortRef}`, note: 'aria-current=page' })
  checks.push({ name: '概览头 ref chip', ok: selA?.headerChip === 'SPOT-AL', detail: `实际「${selA?.headerChip}」` })

  // 7b：ref=BAD → 自动修正为合法品种（URL/选中行/标题三者一致；修正目标是修正瞬间的
  // 列表首行，随现货数据动态——不硬编码品种名，断言三者一致 + 非 BAD）
  await goto(page, BASE + '/terminal/commodity?ref=BAD')
  const fixed = await waitFor(page, `location.search.includes('ref=SPOT-') && !location.search.includes('ref=BAD')`, 20000)
  // 修正后 URL/选中行/标题三者一致是异步收敛的（URL 先修、标题 effect 随后 flush）——
  // 在页面内轮询到一致态再取样，避免读在渲染间隙。
  const consistentOk = await waitFor(page, `(() => {
    const sec = ${commodityVisSec}
    const cur = sec && sec.querySelector('li button[aria-current="page"]')
    if (!cur) return false
    const spans = [...cur.querySelectorAll('span')].filter((s) => !s.hasAttribute('aria-hidden'))
    const m = location.search.match(/ref=(SPOT-[A-Z]+)/)
    return Boolean(m && spans[0] && document.title === spans[0].innerText + '（' + m[1] + '）· Blue Line')
  })()`, 20000)
  const after = await evalIn(page, `(() => {
    const sec = ${commodityVisSec}
    const cur = sec ? sec.querySelector('li button[aria-current="page"]') : null
    const spans = cur ? [...cur.querySelectorAll('span')].filter((s) => !s.hasAttribute('aria-hidden')) : []
    const m = location.search.match(/ref=(SPOT-[A-Z]+)/)
    return {
      urlRef: m ? m[1] : null,
      curLabel: spans[0]?.innerText ?? '',
      curShort: spans[1]?.innerText ?? '',
      title: document.title,
    }
  })()`)
  const urlValid = after.urlRef != null && after.urlRef !== 'BAD'
  const consistent = urlValid && after.urlRef === `SPOT-${after.curShort}` && after.title === `${after.curLabel}（${after.urlRef}）· Blue Line`
  checks.push({ name: 'ref=BAD 自动修正', ok: fixed >= 0 && urlValid, detail: fixed < 0 ? `20s 未修正（search=${await evalIn(page, 'location.search')}）` : `修正为 ${after.urlRef}`, note: 'URL 不再含 BAD' })
  checks.push({ name: 'URL/选中行/标题一致', ok: consistentOk >= 0 && consistent, detail: `urlRef=${after.urlRef} · 选中 ${after.curLabel}(${after.curShort}) · 标题「${after.title}」` })
  return checks
}

// ── 主流程 ─────────────────────────────────────────────────────────────────────
const cases = [
  { id: '1', name: '路由重定向', width: 1440, height: 900, run: caseRoutes },
  { id: '2', name: '无效 ticker', width: 1440, height: 900, run: caseInvalidTicker },
  { id: '3', name: '跨市场搜索', width: 1440, height: 900, run: caseCrossMarket },
  { id: '4', name: '自选添加/移除', width: 1440, height: 900, run: caseWatch },
  { id: '5', name: '预测筛选', width: 1440, height: 900, run: casePredFilter },
  { id: '6', name: '移动端三段切换', width: 375, height: 667, run: caseMobile },
  { id: '7', name: '商品列选择', width: 1440, height: 900, run: caseCommodity },
].filter((c) => !onlyCase || c.id === onlyCase)

// ── 主流程（main() 包装：全部顶层 await 收敛进显式 Promise 链，任何失败都带着
// 可读错误调用 process.exit——复查报告 top-level await / exit 13」
//    的根因是脚本退出时仍有未结算的顶层 await，修复后所有路径都会显式退出）────────
async function main() {
  // 数据准备：/api/state 实算期望值（带 60s 超时；服务未启动给出可读错误而非挂起/裸异常）
  let state
  try {
    const r = await fetch(BASE + '/api/state', { signal: AbortSignal.timeout(60_000) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    state = await r.json()
  } catch (err) {
    throw new Error(`无法读取 ${BASE}/api/state（vite dev 3000 / server 8787 未启动，或响应超时）：${err?.message ?? err}`)
  }
  stocks = (state.stories ?? []).filter((s) => s.kind === 'stock')
  console.log(`/api/state: ${state.stories.length} 专题/个股视图 · 个股 ${stocks.length} 只`)

  // Chrome 冷启动（独立 profile，每次启动即清：游客态 + 自选零残留）
  rmSync(PROFILE, { recursive: true, force: true })
  try {
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      userDataDir: PROFILE,
      args: ['--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check'],
    })
  } catch (err) {
    throw new Error(`Chrome 启动失败（${CHROME}）：${err?.message ?? err}。可用 BL_E2E_CHROME 环境变量指定浏览器路径。`)
  }
  for (const p of await browser.pages()) await p.close().catch(() => {})

  let totalFails = 0
  let totalSkips = 0
  for (const c of cases) {
    const tab = await browser.newPage()
    const env = await attachPage(tab)
    await tab.setViewport({ width: c.width, height: c.height, deviceScaleFactor: 1, isMobile: false })
    let checks = []
    try {
      checks = await c.run(tab)
    } catch (err) {
      checks = [{ name: '用例执行', ok: false, detail: String(err?.message ?? err) }]
    }
    await sleep(600) // 让挂起的异步请求落地再采 console（避免晚到的网络错误污染后续）
    checks.push(...browserChecks(env))
    const fails = checks.filter((x) => !x.ok)
    const skips = checks.filter((x) => x.skip)
    totalFails += fails.length
    totalSkips += skips.length
    const status = fails.length ? '❌' : (skips.length ? '⏭' : '✅')
    console.log(`\n[${status}] 用例${c.id} ${c.name} @ ${c.width}x${c.height}`)
    for (const f of fails) console.log(`   ✗ ${f.name}: ${f.detail}`)
    for (const s of skips) console.log(`   ⏭ ${s.name}: ${s.note}`)
    for (const x of checks.filter((x) => x.ok && !x.skip && (x.note || x.detail))) console.log(`   · ${x.name}: ${x.note || x.detail}`)
    await tab.close().catch(() => {})
    await sleep(1500) // 导航降速：snapshot/quotes 本地限流桶回血（同 verify-ui 429 豁免配套）
  }

  console.log(`\n总计 ${cases.length} 个用例，失败 ${totalFails} 项，跳过 ${totalSkips} 项`)
  return totalFails ? 1 : 0
}

// 硬看门狗（unref：正常流程不阻塞退出；仅在仍有挂起物时强制兜底）
const watchdog = setTimeout(() => {
  console.error(`\n[E2E 超时] 全局硬超时（${Math.round(HARD_TIMEOUT_MS / 60_000)} 分钟）——测试挂起，强制退出（退出码 2）`)
  try { browser?.process()?.kill('SIGKILL') } catch { /* 已退出 */ }
  process.exit(2)
}, HARD_TIMEOUT_MS)
watchdog.unref?.()

main()
  .then((code) => stopBrowser().finally(() => process.exit(code)))
  .catch((err) => {
    console.error(`\n[E2E 失败] ${err?.stack ?? err}`)
    stopBrowser().finally(() => process.exit(1))
  })
