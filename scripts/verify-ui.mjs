#!/usr/bin/env node
// 网页程序化验证（puppeteer-core 复用系统 Chrome，不下载 Chromium）。
// 环境型失败模式排查（无超时保护）。
//   连续全量复跑出现「每轮随机 2 项渲染 30s 超时」——页面在 vite dev 正常、服务端健康、
//   内存充裕，即纯测量环境抖动（大库形态下渲染器偶发 GC/慢帧，waitFor 30s 窗口偶发跑不满）。
//   失败模式复盘（防再踩坑）：
//   1) 裸 CDP 调用：checkLayerAttribution/checkProjectProfile 内 6 处 `await tab.setViewport(...)`
//      与 1 处 `tab.reload(...)` 无超时竞速——渲染器阻塞时永远排队，只能等 30min 全局看门狗。
//     → 全部包 cdpTimed（超时信息带 label）。
//   2) 辅块无重建保护：五层/档案/交互/管理员四个块在主循环之外，任何 env 级错误（detached /
//      execution context 销毁）→ main 顶层 catch 整套 exit 1，不重建、不续跑（主循环页间
//      有重建保护，块没有）。→ runWithEnvGuard：env 错误 → 重建浏览器重跑本块一次。
//   3) SPA 导航竞态：交互块「点击后裸 sleep(800)+evalIn」在页面级导航（跳出 /forecast 到
//      /terminal 大页）时 evaluate 上下文可能销毁，三次重试后仍错误会把整套带挂。
//     → click 后先 waitFor pathname 落定再读（任务要求“导航后等待导航完成”）。
//   4) waitFor 返回值只有 -1/ms，失败时无 URL/无最后错误/无已过断言数——排查要 re 跑。
//     → 返回 { ms, lastError, url }；checkPage 渲染失败 detail 带 URL 与已过断言数。
//   5) 环境型失败 vs 真实断言失败：30s 超时/无响应 属环境型（重建一次重验通常自然恢复）；
//      「root 无子元素/文案缺失/对比度低」等属真实断言（永不重建掩盖，如实报）。
//   本次修复的纪律（写入注释防回归）：所有 CDP 调用必经带超时竞速或内部有界轮询；
//   环境型失败只允许「重建一次重验」，重验仍失败 → 如实报（绝不吞）。
//
// CDP 层迁移：原手写 WebSocket CDP 客户端（spawn Chrome --remote-debugging-port
// + /json/new 建页 + 手动 id 关联 send）三轮修复不稳定（Detected unsettled top-level await
// / Log.enable 无响应 30s 超时），整体换成 puppeteer-core 25：
//   - puppeteer.launch 自己拉起系统 headless Chrome（--remote-debugging-port=9333 手拉方式停用），
//     userDataDir 沿用 /tmp/bl-verify-profile；
//   - Chrome 路径：BL_UI_CHROME 环境变量 > macOS 缺省路径 > PATH 里的 google-chrome；
//   - console 错误/未捕获异常仍经 page.createCDPSession() 订阅 Log.entryAdded /
//     Runtime.exceptionThrown 收集，与旧实现同口径（同 tab 内跨分辨率累计、429 限流豁免保留）；
//   - eval 保留硬超时竞速（大状态渲染卡死时 eval 请求排队不会把套件挂死）；
//   - 全局看门狗（unref，30 分钟）兜底任何未知挂起路径。
// 用例与断言口径一字未放松。不依赖视觉截图（headless 环境下用 DOM/布局数值验证），覆盖：
//   1) 关键页面在主流分辨率下渲染：无 JS 错误、无水平溢出、无坏图、关键元素齐全
//   2) 基础交互：频道导航点击、专题卡片打开（路由变化）
//   3) 管理员面：注入 ADMIN_TOKEN 后「运行控制台」可打开渲染
//   4) 数据规模报告：/api/state 体积与解析耗时、页面事件/专题数量
//   5) 字号断言：全部关键页 + 管理员控制台可见文字 ≥11px（含 375px 窄屏形态，
// 防 9px/10px 回归——复核修复；Round3 字号横扫后扩到全站
// SVG 图内坐标刻度豁免）。修复：原判定 childNodes.length 恒真导致本项 +
//      对比度断言空转（命中恒 0），改叶文本（children）判定并加 scanned 空转守卫；
// 标注档 text-[10px] 下限 10px（display-lineage-spec）
// 8) M15 可见内容不被祖先裁剪（口径落位范式）：独立路由表 ×
//      {375×667, 1280×800}，沿祖先链比对 getBoundingClientRect（M4 的 scrollWidth 判据
// 被根容器 overflow-x:clip 遮蔽，测不出这类缺陷）+ 覆盖度元断言。
// 路由面/水位按形态两套（T5）：**full** = m15Routes 16 页 / 水位 16
//      **macro** = macroM15Routes 8 页 / 水位 8（软下线路由不是合法测量对象，见该函数注释）。
// 闸门默认**开**（M15_GATE_DEFAULT=true，开闸；--m15-gate=off 可复现 report-only）。
//      就绪判据四条缺一不可：无 Suspense 兜底文案 / 网络静默 / 扫描面签名稳定 / **叶数 ≥ 路由水位**
//      （base × M15_SCAN_FLOOR_RATIO，低于即判失败——宁可假红不可假绿）；另带路由身份守卫
//      （pathname 比对，防测到上一页）。零白名单：无页面级豁免，只有「未纳入」暗角与
//      「已知版式债」（预算冻结 + 三件套 + 到期）两类显式清单——见常量段注释。
// 9) C1-a 闸配置派生数字（C1-a）：虚拟盘候选闸旋钮
//      `LIMITS.portfolio.candidatePercentile` 的派生值「前 N%」硬编码在两处文案里，本块断言
//      **渲染出的百分数 ≡ round((1 − 该旋钮) × 100)**——`server/shared/limits.mjs` 是 `.mjs`，可直接 import。
// 两处载体：/portfolio/virtual 的「口径说明」合格折叠（判定面）+ /terminal/*/stock/*
//      的 A 主盘 tooltip（title 面）；各 375×667 与 1280×800 两档。负控见 verify-ui-negctl.mjs。
//      ⚠ 与 M14 互补、不可互替：M14 判「口径词有没有落在可见面」，本块判「标出来的**数**对不对」。
// 10) v2 路由的 375 判定前置（S4 体检）：`/v2/terminal/*` 的 375 页宽由**详情面板
//      渲染完成度**决定，详情缺席时页面自然不溢出 → 会给出「假绿」档（实测 @1280×800 标题停在
//      「hk · Blue Line」而 375 判绿）。前置 = 详情列在场且标签含真票名（OverviewPane 锚点），
//      未满足即**判失败**（宁可假红不可假绿）。
//
// 产品形态（macro/full）判定（T5）：运行期先探 `GET /api/health.productMode.mode`
//   取不到再读 `server/.env` 的 BLUE_LINE_PRODUCT_MODE，再取进程 env（BLUE_LINE_PRODUCT_MODE /
//   VITE_PRODUCT_MODE）；都取不到按 full 旧行为。报告首行打印判定来源。macro 下：软下线路由
// （terminal/*、/markets、/watchlist、/portfolio/virtual、/v2*、/stock/*）剔出断言面并记
//   PASS+note；M15 用 macro 路由表/水位；依赖个股/价格样本的块（五层归因/RK-1/M11-M13/C1-a/
//   深度档案/桌面专属）记「macro 形态不适用」PASS+note。**full 判据逐字不变（未放宽）**。
//
// 用法：
//   node scripts/verify-ui.mjs                                     # 全量：12 页 × 4 分辨率 + 交互 2 + 管理员 3 + 五层归因卡/档案卡/今日流等专项
// # ——用例数以 verify-ui 实跑为准（全量实跑 209）
//   node scripts/verify-ui.mjs --pages=/forecast,/about            # 只跑指定页面（逗号分隔，任意路由可跑；兼容旧竖线 --pages=a|b 形式）
//   node scripts/verify-ui.mjs --pages=/forecast --res=1920x1080   # 参数支持 --name=value 与 --name value 两种形式
//   node scripts/verify-ui.mjs --from=/terminal/hk                 # 断点续跑：从该页起（含该页），跳过之前的页面
//   node scripts/verify-ui.mjs --from=/about --pages=/forecast,/about,/  # --from 与 --pages 可组合（先按 --pages 过滤再按 --from 切片）
//   node scripts/verify-ui.mjs --only=m15                          # 只跑 M15 块（迭代/复验用；其余块未执行，不得据此判「全绿」）
//   node scripts/verify-ui.mjs --only=m15 --m15-gate=on            # M15 按硬闸跑一次（不看 M15_GATE_DEFAULT）
//   node scripts/verify-ui.mjs --only=c1a                          # 只跑 C1-a 闸派生数字真源断言（两处载体 × 两档）
//                                                                  # --only 可选块名：pages, m15, c1a, color, layers, rk1, ia, today, rail, profile, inter, admin
// 环境错误断点续跑（terminal-r2/R8/R9 加固）：主循环遇到
// Connection closed / detached Frame 类 Puppeteer 环境错误（非断言失败）时，
// 自动关闭浏览器、重建，从「最后成功页面的下一项」续跑（checkpoint 记进度）；
// 同一页连续重建上限 3 次，超过则如实报失败（exit 非 0），绝不吞真实断言失败。
// 中断续跑后出口会注明「环境错误重建 N 次」。
// 前置：本地 vite dev (3000) 与 server (8787) 已启动；系统 Chrome 已安装
//   （或 BL_UI_CHROME=/path/to/chrome 指定二进制）。
import puppeteer from 'puppeteer-core'
import { readFileSync, readdirSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// C1-a 数值真源直接 import（C1-a / 口径落位范式）
// `server/shared/limits.mjs` 是 **.mjs**，可被本脚本（同为 .mjs）直接 import——这是「口径派生数字
// 可机检」的结构前提。⚠ 与根因 3-B 那条真障碍不同（`verify-ui.mjs` 是 .mjs 而前端是 `.tsx`，
// import 不可行）：这条从来没有结构障碍，缺的只是那条断言。
import { LIMITS } from '../server/shared/limits.mjs'
// 就绪判据单一来源（纪律：新增/修改的就绪等待一律走本 helper，不再写固定 sleep(N) 判定就绪）。
// 语义 = 「`/api/state` 水合已发生（宿主侧可观测）∧ 调用方指名 marker 成立」，超时**不清空**读数。
import { waitForLiveReady, observeStateHydration } from './lib/ready.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BASE = process.env.BL_UI_BASE ?? 'http://localhost:3000'
// macro 内容闸（维护 B）：预测 claim 命中价格红线会被读路径过滤
// “feed 段内置顶=预测证据前缀”这条价格时代的断言不再成立；显式标记跳过，不静默放宽。
//
// 形态判定（T5 重做）：此前只看进程 env `BLUE_LINE_PRODUCT_MODE`，默认空 ⇒
// 本机 macro 形态（后端 `/api/health.productMode.mode == 'macro'`、前端 `src/modules/present/lib/productMode.ts`
// 默认 macro）被误判成 full：软下线路由判「测量对象错位」、M15 按 full 16 页水位判红、
// 依赖个股/价格样本的前置全红。现改为**运行期探测**（`detectProductMode()`，main 开头 await），
// 真值顺序（先到先用）：
//   ① `GET /api/health` → `productMode.mode`（与后端同一真源，页面同源口经 vite 代理）
//   ② `server/.env` 的 `BLUE_LINE_PRODUCT_MODE`（后端/前端成对设置的本地开关真源）
//   ③ 进程 env（`BLUE_LINE_PRODUCT_MODE` / `VITE_PRODUCT_MODE`，旧来源，保留兼容）
//   ④ 都取不到 ⇒ **full（旧行为）**，并在运行时打印「未探测到形态 → 按 full」，绝不静默改判据。
// 判定结果写回模块级 `MACRO_UI`（`let`），所有块（含 `--only=` 单块）共用同一值；
// full 形态下所有 macro 分支都不生效 ⇒ 判据与改动前逐字一致（未被放宽）。
let MACRO_UI = false
let MACRO_UI_SOURCE = '未探测（detectProductMode 尚未执行）'
// 导出供 verify-ui-negctl.mjs / 运维单点验证（模块导入不触发 main()，见文件尾 isMainEntry）。
export async function detectProductMode() {
  const asMode = (mode, source) => {
    MACRO_UI = mode === 'macro'
    MACRO_UI_SOURCE = source
    return { mode, source }
  }
  // ① 后端健康口（唯一运行期真源；读不到才走静态兜底）
  try {
    const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(15_000) })
    if (r.ok) {
      const j = await r.json()
      const mode = j?.productMode?.mode
      if (mode === 'macro' || mode === 'full') return asMode(mode, `GET /api/health productMode.mode=${mode}`)
    }
  } catch { /* API 不可达/无该字段：走配置兜底（随后 /api/state 取数会如实失败） */ }
  // ② server/.env（本地/线上开关真源；注释行与空行跳过）
  try {
    for (const line of readFileSync(join(__dirname, '../server/.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*BLUE_LINE_PRODUCT_MODE\s*=\s*(.*?)\s*$/)
      if (!m) continue
      const v = m[1].replace(/^["']|["']$/g, '').trim()
      if (v === 'macro' || v === 'full') return asMode(v, `server/.env BLUE_LINE_PRODUCT_MODE=${v}`)
    }
  } catch { /* 无 .env */ }
  // ③ 进程 env（旧判定来源，保留兼容）
  const envMode = process.env.BLUE_LINE_PRODUCT_MODE ?? process.env.VITE_PRODUCT_MODE
  if (envMode === 'macro' || envMode === 'full') return asMode(envMode, `进程 env=${envMode}`)
  // ④ 无从判定 ⇒ 旧行为 full（显式来源字符串进报告，不静默）
  return asMode('full', '未探测到形态（/api/health 无 productMode ∧ .env/env 未设）→ 按 full 旧行为')
}
// macro 软下线路由闭集（与 `src/App.tsx` 的 `pageOrOff`/`macroOff` 一一对应；**只在 macro 判定
// 下生效**，full 模式零影响）。命中 = 该路由在 macro 下不渲染自身页面而是回落（既定行为），
// 因此它不是合法测量对象：从页面断言面剔除，记 PASS+note（不是放宽——full 仍逐条跑原判据）。
const MACRO_OFF_ROUTES = Object.freeze([
  { re: /^\/terminal(\/|$)/, to: '/' },
  { re: /^\/markets$/, to: '/' },
  { re: /^\/watchlist$/, to: '/' },
  { re: /^\/portfolio\/virtual$/, to: '/' },
  { re: /^\/v2\/forecasts$/, to: '/forecast' },
  { re: /^\/v2\/markets$/, to: '/' },
  { re: /^\/v2\/terminal(\/|$)/, to: '/' },
  { re: /^\/v2$/, to: '/' },
  { re: /^\/stock\//, to: '/' },
])
/** macro 下该路由回落到哪（空串 = 不在软下线闭集内/不受 macro 影响）。 */
export function macroOffFallback(route) {
  const hit = MACRO_OFF_ROUTES.find((x) => x.re.test(String(route ?? '')))
  return hit ? hit.to : ''
}
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const CHROME = process.env.BL_UI_CHROME ?? (existsSync(MAC_CHROME) ? MAC_CHROME : 'google-chrome')
// Chrome 用户数据目录：默认 /tmp/bl-verify-profile。**并行运行必须换 profile**（同一 profile
// 同时只能有一个 Chrome 实例，否则 launch 直接失败）——如在跑全量时 跑 M15 复验
//   BL_UI_PROFILE=/tmp/bl-m15 node scripts/verify-ui.mjs --only=m15
const PROFILE = process.env.BL_UI_PROFILE ?? '/tmp/bl-verify-profile'
// 全局硬看门狗（unref）：即使出现未知挂起路径（历史上手写 CDP 层曾把套件挂死），
// 也会在 30 分钟内带着可读错误退出，绝不再出现无限挂起。
const HARD_TIMEOUT_MS = 30 * 60_000

// 参数解析：兼容 --name=value 与 --name value 两种形式（value 不得以 -- 开头）。
const arg = (name, dflt) => {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (eq) return eq.slice(`--${name}=`.length)
  const i = process.argv.indexOf(`--${name}`)
  if (i >= 0 && process.argv[i + 1] != null && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1]
  return dflt
}
const RESOLUTIONS = arg('res', '1920x1080|1440x900|1280x800|1024x768').split('|').map((r) => r.split('x').map(Number))
// waitFor 最长等待上限（--wait-ms=ms 可覆盖；下限 10s）——findwait 可配置上限
// 任何等待不因调用方传入过大值而无限化，也防大库形态偶发慢渲染把每页拖到分钟级。
const WAIT_MS = Math.max(10_000, Number(arg('wait-ms', '30000')) || 30_000)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── puppeteer harness（等价旧手写 CDP 层的语义）──────────────────────────────
// eval 硬超时竞速：大状态下渲染器主线程可能长时间无响应（eval 请求永远排队），
// 没有超时的 await 会把整个验证套件挂死（实测 3.4MB state 卡住 7 分钟）。
// 超时错误带当前页面 URL（排查友好——直接看到挂在哪个路由）。
function evalIn(page, expr, timeoutMs = 20000) {
  return (async () => {
    let lastErr
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await Promise.race([
          page.evaluate(expr),
          new Promise((_, rej) => setTimeout(() => {
            let u = ''
            try { u = ` @ ${page.url()}` } catch { /* 页面已死，URL 不可读 */ }
            rej(new Error(`eval timeout ${timeoutMs}ms${u}`))
          }, timeoutMs)),
        ])
      } catch (err) {
        lastErr = err
        const msg = String(err?.message ?? err)
        // SPA 导航/页面重建会短暂销毁执行上下文，这类不是真实失败，重试一次。
        if (!/detached|destroyed|Execution context/i.test(msg)) throw err
        await new Promise((r) => setTimeout(r, 500))
      }
    }
    throw lastErr
  })()
}

// 轮询等待条件成立（Vite 冷编译 + 大状态渲染固定 sleep 不可靠）。
// 返回 { ms, lastError, url }：ms=-1 表示超时；lastError=最后一次 poll 的错误（诊断用）；
// url=等待结束时的当前页面 URL。timeoutMs 受 WAIT_MS 全局上限钳制（findwait 可配置上限）。
// page.url() 本身也可能因页面已死抛错（Target closed）——抽成读数函数，绝不让返回路径
// 抛异常掩盖超时语义（超时判定要稳稳落回调用方，由主循环/守卫按 env 错误处理）。
const safePageUrl = (page) => { try { return page.url() } catch { return '(页面失效)' } }

/*** 清交易员 IA 折叠记忆键（blueline:ia-open:v1）并重载——默认态断言（A1/A2b/M11-M13 的
 * 「首访全默认」）必须从无记忆状态起测：puppeteer 用固定 profile（tmp/bl-verify-profile），
 * 上一次运行留下的记忆键会让 analysis/profile 两块带着展开态进页面，把 #forecast 推下首屏
 * （实测 run2 A2b 1761px 假红）。仅清该键，不动其他 localStorage。 */
async function resetIaMemory(page) {
  await evalIn(page, `(() => { try { localStorage.removeItem('blueline:ia-open:v1'); return true } catch { return false } })()`).catch(() => {})
  await cdpTimed(page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }), 'reload(ia-memory)', 30_000).catch(() => {})
}
async function waitFor(page, expr, timeoutMs = WAIT_MS, intervalMs = 800) {
  const cappedMs = Math.min(timeoutMs, WAIT_MS)
  const t0 = Date.now()
  let lastErr = null
  while (Date.now() - t0 < cappedMs) {
    const v = await evalIn(page, expr, Math.min(10000, cappedMs)).catch((e) => { lastErr = e; return false })
    if (v) return { ms: Date.now() - t0, lastError: null, url: safePageUrl(page) }
    await sleep(intervalMs)
  }
  return { ms: -1, lastError: lastErr, url: safePageUrl(page) }
}

// 导航：waitUntil=domcontentloaded 即「等待导航完成」（等效 waitForLoadState——等文档加载与
// DOM 就绪信号，React 挂载后的内容渲染交给调用方 waitFor 轮询）。
// 导航失败（连接错误/30s 超时）不抛——由「渲染」check 经 waitFor 超时暴露，与旧行为一致；
// 超时信息带 URL（调试友好）。SPA 点击跳转（无整页导航）的落定由调用方 waitFor pathname 等待。
async function goto(page, url, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 30_000
  try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }) }
  catch (err) { /* 渲染 check 兜底；不吞 URL：waitFor 失败 detail 会带 page.url() */ }
}

// CDP 会话请求硬超时（防 Log.enable 类无响应把套件挂死——round4 教训）
async function cdpSend(cdp, method, params = {}, timeoutMs = 15_000) {
  return Promise.race([
    cdp.send(method, params),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${method} 无响应（${timeoutMs}ms 超时）`)), timeoutMs)),
  ])
}

// CDP 调用通用硬超时（大库挂起修复）：newPage/createCDPSession/setViewport
// 等非竞速型调用在渲染器严重阻塞（大 /api/state 首屏卡死）时会永久排队，只有 30 分钟
// 全局看门狗兜底。统一包超时竞速：超时抛带「无响应」的环境级错误——主循环经 isEnvError
// 识别后走「关闭浏览器重建 + 断点续跑」，不再干等全局看门狗。确认不挂起是优先级，
// 100 秒定时器不 bind 页面（超时即弃，不做取消清理）。
async function cdpTimed(promise, label, timeoutMs = 20_000) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} 无响应（${timeoutMs}ms 超时）——渲染器疑似挂死`)), timeoutMs)),
  ])
}

// 页面级事件收集：等价旧 cdp.events（Log.entryAdded / Runtime.exceptionThrown，
// 同 tab 内跨分辨率累计——旧实现即如此，console 错误会在后续分辨率重复计入，不放松）。
async function attachPage(page) {
  const cdp = await cdpTimed(page.createCDPSession(), 'createCDPSession')
  await cdpSend(cdp, 'Log.enable')
  await cdpSend(cdp, 'Runtime.enable')
  const logEntries = []
  const exceptions = []
  cdp.on('Log.entryAdded', (p) => logEntries.push(p?.entry ?? {}))
  cdp.on('Runtime.exceptionThrown', (p) => exceptions.push(p))
  return { logEntries, exceptions }
}

// ── 字号/对比度扫描口径（修复：childNodes → children）──────────────
// 缺陷：原判定 `el.childNodes.length ? '' : textContent` 恒假——文本节点本身也是 childNode，
// 任何含文字的元素 childNodes.length ≥ 1 → 条件永远取 '' → 「字号全部 ≥11px」（主/375/管理员
// 三处）+「对比度全部 ≥4.5」两项断言自 上线起空转（实测命中 0 元素；本意是
// 「只测叶子文本元素」，故改用 `el.children.length === 0` = 无子元素但有文本节点）。
// 豁免规则
// A 标注/小字档 text-[10px] → 下限 10px；其余 HTML 文本下限 11px。
//     属数据域既有债，归 D3/D5，不因本修复翻舱（closest('svg') 跳过）。
// C 对比度 ≥4.5:1；rule token #D9D0BA 只做线（border/decoration）
//     其色值出现在 computed color 时视为线色、不计文本对比度。
// 纪律（防为过断言放宽）：不改 A 的类名匹配、不跳过非 SVG 文本、不下调 4.5 阈值。
// 空转守卫：每处扫描返回 scanned 计数，scanned=0 视为断言失效（正是本次修复的缺陷形态）按失败报。
const ANNOT_CLASS = 'text-[10px]'
const RULE_COLOR_RGB = 'rgb(217, 208, 186)' // #D9D0BA（tailwind rule token）
const FONT_FLOOR_BODY = 11
const FONT_FLOOR_ANNOT = 10
const CONTRAST_MIN = 4.5
// 页内扫描公共前缀（拼进 eval 表达式，避免五处各写一份豁免逻辑导致口径漂移）：
// isLeafText = 叶文本元素；isAnnot = 自身或祖先链带 text-[10px]（继承 10px 的子节点同算标注）；
// isRendered = visibility:hidden 不测（占位行保持布局但不可见，如 LayerAttributionCard 对齐占位）。
const LEAF_SCAN_HELPERS = `
  const isLeafText = (el) => el.children.length === 0 && (el.textContent || '').trim() !== ''
  const isAnnot = (el) => { let n = el; while (n && n.nodeType === 1) { if (typeof n.className === 'string' && n.className.includes(${JSON.stringify(ANNOT_CLASS)})) return true; n = n.parentElement } return false }
  const isRendered = (el, cs) => (cs ?? getComputedStyle(el)).visibility !== 'hidden'
`

// ── 扫描面健康机制（加固批，A2-A7 同型缺陷治本）───────────────────
// 缺陷同型：「清单为空即绿」的断言，其清单为空可能因为**扫描面塌了**（选择器/类名/口径
// 漂移 → 提取恒 0），而非因为被测对象合规。今晨 childNodes 空转 + 本 处同一失效模式。
// 纪律：每条「空集即绿」的断言必须满足其一——
//   (a) 局部守卫：空集必须由「期望也为空」解释（tie 到 payload/前置条件的期望值）；
//   (b) 上报 scanned：由汇总节「扫描面健康」元断言复核（face 有样本且最大扫描数恒 0 → 失败）。
// 判定逻辑抽成纯函数（judge*）并 export：verify-ui-negctl.mjs 导入同一份判定做负控，
// 杜绝「负控测的是复制品」这种二次空转。
const SCAN_FACES = new Map() // face → { max, samples }
export function __resetScanFacesForTest() { SCAN_FACES.clear() }
export function scanFace(face, scanned) {
  const n = Number(scanned) || 0
  const cur = SCAN_FACES.get(face) ?? { max: 0, samples: 0 }
  cur.samples++
  if (n > cur.max) cur.max = n
  SCAN_FACES.set(face, cur)
  return n
}
export function judgeScanFaces() {
  const faces = [...SCAN_FACES.entries()].map(([name, v]) => ({ name, ...v }))
  const dead = faces.filter((f) => f.samples > 0 && f.max === 0)
  return {
    name: '扫描面健康（元断言）', ok: faces.length > 0 && dead.length === 0,
    detail: dead.length
      ? `空转面 ${dead.length} 个：${dead.map((d) => `${d.name}（${d.samples} 样本全 0）`).join(' | ')}`
      : (faces.length === 0 ? '未注册任何扫描面——断言未执行（空转）' : ''),
    note: faces.length
      ? `${faces.length} 个扫描面均有非空样本：${faces.map((f) => `${f.name}=${f.max}`).join(' · ')}`
      : '未注册任何扫描面',
  }
}

// ── A1 标题────────────────────────────────────────────────
// 原 `Boolean(dom.title)` 结构性恒真：index.html:7 静态 <title>Blue Line</title> +
// 各页 document.title 的 fallback 赋值（15 处），断言自述要抓的「document.title 为空」
// 构造上不可能发生。实测各路由标题：仅 `/` 与 `/terminal/*`（V2TerminalFull）设页面级
// 标题，其余路由（forecast /about /markets /map /today /story/* /not-found-xyz）为裸壳
// 默认值——因此口径 = 非空 + 「应设标题的路由不得停在裸壳默认值」。
const TITLE_FALLBACK = 'Blue Line · 战略商品情报 · 公开复盘账本'
const TITLE_EXPECT_SPECIFIC = /^\/(terminal\/.*)?$/ // `/` 与 /terminal/*
export function judgeTitle(title, pagePath) {
  const t = String(title ?? '').trim()
  if (!t) return { ok: false, detail: 'document.title 为空' }
  if (TITLE_EXPECT_SPECIFIC.test(pagePath) && t === TITLE_FALLBACK) {
    return { ok: false, detail: `title 停在裸壳默认值「${TITLE_FALLBACK}」——该路由应设页面级标题（V2TerminalFull 未生效？）` }
  }
  return { ok: true, detail: t.slice(0, 60) }
}

// ── A5 坏图────────────────────────────────────────────────
// 原 `broken.length === 0` 在无图页恒真（探针实测 /watchlist /today /not-found-xyz
// 三页 imgs=0）。口径 = 无坏图 + 「预期有图的路由不得 0 图」；豁免页显式登记（若豁免面
// 被扩大吞掉全部页面，汇总节「图像扫描」face 会归零报警）。
const NO_IMG_PAGES = new Set([
  '/watchlist', '/today', '/not-found-xyz',
  // 登记（单 ①/③；**只登记「确实应当 0 图」的路由**，每条附实测依据
  // 源码无 img **且** 浏览器实测 img=0 两条都过才登记）：
  //   · /v2/markets   —— 源码 `src/modules/present/pages/V2MarketsPage.tsx`（172 行）无任何 `<img>`/logo 引用；
  // 浏览器实测（本次，/tmp/bl-qa-c1a-probe.mjs）document.images.length = 0。
  //   · /v2/forecasts —— 源码 `src/modules/present/pages/V2ForecastPage.tsx`（244 行）无任何 `<img>`；同法实测 0 图。
  //   两页的正确形态 = 文字 + 数字 + **SVG** 图（`document.images` 不计 SVG）——0 图不是缺图。
  //   登记前该面**永远无法验证**：4 档全红「坏图 0 图」，红在断言面登记缺口而非真实缺陷。
  //   ⚠ **禁止**为了让断言变绿登记本该有图的路由（会把「预期有图」的守卫反噬成白名单）。
  '/v2/markets', '/v2/forecasts',
  // 登记：`/`（导航 8→5 后改为**专题总览**，StoryIndexPage）。
  // 源码 `src/modules/present/pages/StoryIndexPage.tsx` **无任何 `<img>`**（`grep -c '<img' = 0`），图表全是内联 SVG
  // + `text-[9px]/[10px]` 数字；浏览器实测 `document.images.length = 0`。0 图是正确形态，不是缺图。
  // （注：该页 9px 月标另有一条**真实字号缺陷**，见报告第六轮——两件事互不掩盖。）
  '/',
  // 登记（R-10，修改书 `rectification-plan-.md`）：`/news`
  // 是**独立入口薄壳**（`news.html` → `src/news-main.tsx`，双入口见 vite.config.ts），
  // 不吃 `/api/state`、也**零外链图**：`src/modules/present/pages/NewsRiver.tsx` 注释明示叙事流水只渲染
  // 文本 + 内联 SVG，实测外链图片 = 0。0 图是本页正确形态，不是缺图。
  // 登记依据（两条都过才登记，与上面 /v2/* 同一纪律）：① 源码无 `<img>`；② 浏览器实测
  // `document.images.length = 0`（证据）。⚠ 未来本页若真加图，必须删掉本行。
  '/news',
])
export function judgeBrokenImages(broken, imgs, pagePath) {
  const b = broken ?? []
  if (b.length) return { ok: false, detail: `${b.length} 张：${b.join(' , ')}` }
  if (Number(imgs) === 0 && !NO_IMG_PAGES.has(pagePath)) {
    return { ok: false, detail: `页面 0 图（该路由预期有图；如属无图页请登记 NO_IMG_PAGES）` }
  }
  return { ok: true, detail: `${imgs} 张图全部加载` }
}

// ── A2 F14 ticker 实体守卫──────────────────────────────────
// 原判定无 scanned 守卫：chip 选择器（font-mono+text-brass）一旦漂移 → chips=[] →
// 两个循环零次 → 恒绿（真实页负控实锤：抹掉类名后 6 枚 → 0 枚仍 ok:true）。
// 口径 = 逐枚校验 + 扫描面守卫（预测卡存在时 chip 必须 ≥1；feed 无卡时允许 0）。
export function judgeF14(chips, feedHasPred, knownTickers, expectChips = null) {
  const list = chips ?? []
  const links = list.filter((c) => c.tag === 'a')
  const noEnt = list.filter((c) => c.tag === 'span')
  const bad = []
  for (const c of links) {
    const tk = decodeURIComponent(String(c.href).split('/stock/')[1] ?? '').toUpperCase()
    if (!tk || !knownTickers.has(tk)) bad.push(`${c.text}→${c.href}∉实体集`)
  }
  for (const c of noEnt) if (!(c.title ?? '').includes('暂无详情页')) bad.push(`${c.text} title 缺「暂无详情页」`)
  // 扫描面守卫：预测内容已渲染（有卡/有 hero）时 brass chip 必须 ≥1，否则选择器/样式漂移。
  // 价格预测撤下后，事件预测可能天然没有 ticker（expectChips=false）⇒ 允许 0 枚。
  const scanOk = list.length > 0 || !feedHasPred || expectChips === false
  if (!scanOk) bad.push('预测内容已渲染但 brass chip 扫描面为 0——选择器/样式漂移？')
  return { ok: bad.length === 0, bad, links: links.length, noEnt: noEnt.length, scanned: list.length, scanOk }
}

// 深度档案卡选择器（negctl 复用同一份常量，杜绝「负控测的是复制品」）——相对 card 根。
// ⚠ 记账：`SEL_FEATURED_CONTAINER` 与 `judgeFeatured` 曾在 /被
//   两次以「收起态精选行随 UI 改版移除、选择器命中 0 ⇒ 判据恒绿空转」为由停用，**两次都是错误决定，
// 均已撤销（本行即恢复后的状态）**。证伪读数（实测）
//   · 卡内确实已无「精选」二字，但**该容器一直在渲染**：SVL.AX 1 容器/2 格（储量·品位）、
//     BHP.AX 1 格、RIO.AX 1 格；
//   · 命中 0 的样本（0005.HK / 2714.HK / 2618.HK / FMG.AX / NST.AX / EVN.AX）全是
// `profile.projects=0` ⇒ 按 「无 project 行整卡不渲染」，是**合法的空集**，不是元素被移除
//   · 「命中 0」的来源是复核探针用固定 `sleep(9000)` 判就绪、读到载荷前态（复现：固定 sleep
// 1/3 轮读到 0；轮询就绪 3/3 轮读到 2 格）——即本仓 治的那个「固定 sleep 判就绪」病。
//   证据：历史记录,feat-fixedsleep-repro}.mjs 与
export const SEL_FEATURED_CONTAINER = 'div.flex.flex-wrap.items-baseline'
export const SEL_GROUP_CELLS = 'div.space-y-1 > div.flex'

// F14 chip 提取表达式（negctl 复用同一份常量，杜绝「负控测的是复制品」）。
export const CHIPS_EXTRACT_JS = `(() => {
  const out = []
  for (const s of document.querySelectorAll('section[aria-label="今日主预测"], section[aria-label="全站预测"]')) {
    for (const el of s.querySelectorAll('a, span')) {
      const cls = el.className || ''
      if (!cls.includes('font-mono') || !cls.includes('text-brass')) continue
      out.push({ tag: el.tagName.toLowerCase(), href: el.getAttribute('href') || '', text: (el.textContent || '').trim(), title: el.getAttribute('title') || '' })
    }
  }
  return out
})()`

// ── A4 深度档案精选格（修复；停用撤销后恢复）────────────────
// 原 S1 用计数相等（0===0 恒真）、R1 用空数组 .every()（恒真）。口径 = DOM 精选格为空
// 必须由「期望也为空」（payload 无 PP_T1/T2 参数）解释；否则视为渲染/选择器塌陷。
// ⚠ 本判据先后服务三处：verify-ui 的 S1/R1、negctl 的合成臂 A4、negctl 的真实页收起态相位。
// （A4）与 （S1/R1）两次停用均基于假读数「选择器命中 0」，**已全部撤销**
//   真相与证据见 `SEL_FEATURED_CONTAINER` 上方注记。
export function judgeFeatured(featured, featuredExpect, payloadParamsN = 0) {
  const dom = featured ?? []
  const exp = featuredExpect ?? []
  // 空集守卫：DOM 精选格为 0 必须由「期望也为 0 **且** payload 本无参数」共同解释；
  // payload 有参数却挑不出精选（或 DOM 为 0）= 字段/选择器塌陷（原 0===0 恒绿）。
  const guardOk = dom.length > 0 || (exp.length === 0 && Number(payloadParamsN) === 0)
  const countOk = dom.length === exp.length
  return { ok: guardOk && countOk, guardOk, countOk, scanned: dom.length, expN: exp.length }
}

// ── A3 深度档案全参数格─────────────────────────────────────
// 原 `e.groupCells.length >= 0 && [...].every(...)` 双恒真（>=0 是死守卫 + 空数组 every 恒真）。
export function judgeGroupCells(groupCells, expectN) {
  const cells = groupCells ?? []
  const guardOk = cells.length > 0 || Number(expectN) === 0
  const anchorsOk = cells.every((c) => c.href != null && /^https:\/\//.test(c.href))
  return { ok: guardOk && anchorsOk, guardOk, anchorsOk, scanned: cells.length }
}

// ── A6 F15 黑话 / A7 C-M3 跨品类互斥────────────────────────
// 两者原本均为空集恒真（bodyText 空串 / 两个锚点集合皆空）。
export function judgeBannedWords(bodyText, bannedWords) {
  const text = String(bodyText ?? '')
  const hits = (bannedWords ?? []).filter((w) => text.includes(w))
  if (hits.length) return { ok: false, hits, scanned: text.length }
  if (text.length === 0) return { ok: false, hits, scanned: 0, empty: true }
  return { ok: true, hits, scanned: text.length }
}
export function judgeCrossRail(itemIdsA, itemIdsB, whiteA, whiteB) {
  const crossA = [...(itemIdsA ?? [])].filter((id) => (whiteA ?? []).includes(id))
  const crossB = [...(itemIdsB ?? [])].filter((id) => (whiteB ?? []).includes(id))
  const scanned = (itemIdsA?.size ?? 0) + (itemIdsB?.size ?? 0)
  if (scanned === 0) return { ok: false, crossA, crossB, scanned, empty: true }
  return { ok: crossA.length === 0 && crossB.length === 0, crossA, crossB, scanned }
}

// ── L2 邻距契约─────────────────────────────────────────────
// 原判定把「同公司对剔除」与 `svlL2.strength === 'none'` 耦合：SVL 的 L2 被商品通道
// （白银传导）点亮即误红，与邻距契约无关。口径 = 只测邻距契约本身（无 adj-* 证据）；
// 同时补 payload 存在性守卫（原实现 payload=null 时 adjEvsOf(null)=[] 恒绿）。
export function judgeAdjacency(l2, adjEvs) {
  if (l2 == null) return { ok: false, detail: '载荷缺失（API 无响应）——邻距契约无法核验', scanned: 0 }
  const evs = adjEvs ?? []
  return {
    ok: evs.length === 0, detail: `adj-* = ${evs.length} 条`, scanned: 1,
  }
}

// ── M15 可见内容不被祖先裁剪 ────
// 为什么必须单开一条（既有 M4 测不到）：根容器 overflow-x: clip（src/App.tsx:104 +
// src/index.css:29 html/body/#root）让 M4 的判据 scrollingElement.scrollWidth 恒等视口宽
// → 9 页全绿而 1196 处内容被裁（V2MarketsPage 单列轨 539px 被根 clip 裁掉
// 靠人眼发现）。getBoundingClientRect 报的是**布局几何**而非绘制几何——被 clip 的子元素
// 仍报完整宽度，所以沿祖先链比对 rect 测得出来。M14/M15 成对：M14 保「有一处该出现」，
// M15 保「那处真看得见」。
// 两条实现纪律（设计 真机实测；不照做会大量假红。 同日用同一算法独立复现）
//   ① 自元素向上**逐个**祖先检查，**先撞 overflow-x ∈ {auto,scroll} 即判「可达」并 return**，
//      不得继续上溯找 clip/hidden——朴素法在 `/forecast` 假报 9 处（全在账本表内层横向滚动
//      容器 nav.overflow-x-auto 里，那是刻意的横滚设计）；此分支不判失败、记注记。
//   ② 剔除**动画/transform 驱动的元素**（自身或祖先仍在动：无限循环或运行中的动画，
//      或非恒等 transform）——朴素法在 `/story/commodity-SPOT-SB` 假报 31 处，
//      全为 .ticker-tape 跑马灯（ticker-scroll 无限动画 + translateX）条目。
// 扫描面 = 叶文本元素（与对比度/字号同口径 isLeafText + isRendered），375 与 1280 两档各跑。
// 零白名单：**无页面级豁免**（页面级豁免 = 知道它坏而允许它坏，会掩盖该页新缺陷）。
//   闸门未开期（report-only）计数照报、绝不静默，且带到期强制 M15_GATE_OFF_UNTIL——
//   到期未开闸 = 断言失败（机械到期不看人）。
// 覆盖度元断言（M15_COVERAGE_BASELINE / M15_DARK_CORNERS）：覆盖页数 ≥ 水位（只增不减）+
//   未纳入页显式列出（暗角要看得见，只减不增）——与 :236「扫描面健康（元断言）」同款。
export const M15_GATE_DEFAULT = true // 开闸（前端 b1c3b9e 修完 3 容器；/markets /map 375 归零）
export const M15_GATE_OFF_UNTIL = '2026-09-20' // 若闸门被改回 report-only：过后仍未开闸 → 判失败
export const M15_COVERAGE_BASELINE = 16 // **full 形态**覆盖页数水位（只增不减；m15Routes 少一条即失败）
// macro 形态覆盖水位（T5）：macro 下 `/terminal/*`、`/markets`、`/watchlist`
// `/portfolio/virtual`、`/v2`、`/v2/*`、`/stock/*` 全线软下线（src/App.tsx pageOrOff/macroOff），
// full 的 16 页里 8 页在 macro 下不渲染自身页面 ⇒ 沿用 16 会让覆盖度元断言**结构性必红**
// （实测：覆盖 7 页 / 水位 16）。故 macro 按 macro 路由表条目数重定水位：
//   macroM15Routes() = `/`、`/today`、`/forecast`、`/about`、`/map`、`/story/commodity-SPOT-SB`、
//   `/event/:id`（样本取自 /api/feed）、`/not-found-xyz` = **8 条**。
// ⚠ 两套水位并存、不互相替代：rollback 回 full（VITE_PRODUCT_MODE=full / BLUE_LINE_PRODUCT_MODE=full）
// 时仍按上面的 16 判；macro 水位只用于 macro 形态。
export const M15_COVERAGE_BASELINE_MACRO = 8
/** 本次运行该用哪套 M15 覆盖水位（macro ↔ full；调用方传当前形态）。 */
export const m15CoverageBaseline = (macro) => (macro ? M15_COVERAGE_BASELINE_MACRO : M15_COVERAGE_BASELINE)
// 叶数自检比例（裁：**扫描叶数低于基线一定比例 → 判失败**，宁可假红不可假绿）
// 低于 `base × 此比例` 视为「本次渲染不完整 → 断言不可信」→ 本页判失败，绝不当作「零裁剪」。
// 取值依据：前端实测的假绿态 627 / 良态 726 = 86.4% → 比例必须 > 0.864，故取 0.9
// （水位必须卡在「半渲染态」与「真良态」之间；下调此值 = 放宽自检，须写明理由）。
export const M15_SCAN_FLOOR_RATIO = 0.9
export const M15_DARK_BASELINE = 9 // 暗角条数水位（只减不增；新增暗角须显式上调并注明原因）
// 未纳入 M15 的路由面（**显式登记、每次运行打印**）。两类语义严格区分
//   not-yet-scanned   = **还没测**——本就不在断言面内，不掩盖新缺陷，但留暗角；
//                       解除 = 纳入路由面；条数只减不增（水位 M15_DARK_BASELINE）。
//   known-layout-debt = **已知版式债**——知道它坏且当前不可一行修复（需版式/IA 决策）；
//                       ⚠ 必须比 not-yet-scanned 更严，三件套缺一即判失败（否则 = 白名单变体）：
//                         · ticket  指向哪一单（谁负责 / 依据哪份文档或上报）
// release 什么条件解除
//                         · until   到期日（过期仍在册 → 判失败：机械到期不看人）
//                       且该页仍被**实测并逐次打印裁剪数**：`budget375/budget1280` = 已知裁剪数预算，
//                       **超预算 = 新缺陷 → 判失败**（登记 ≠ 放行新缺陷）；低于预算记注记（可下调预算）。
export const M15_DARK_CORNERS = Object.freeze([
  { kind: 'not-yet-scanned', route: '/methodology（方法论文档页）' },
  { kind: 'not-yet-scanned', route: '/privacy（法律页）' },
  { kind: 'not-yet-scanned', route: '/v2（v2 落地页）' },
  { kind: 'not-yet-scanned', route: '/v2/forecasts（v2 预测页）' },
  { kind: 'not-yet-scanned', route: '/portfolio/virtual（虚拟组合页）' },
  // 类别页在`无 ticker`时会 replace 到该类别首只个股页（V2TerminalFull 既有行为）
  // 测量对象与个股样本同源 ⇒ 仍不入 M15 扫描面；但「桌面专属」提示由 checkDesktopOnlyScope
  // 在本 URL **直接进入**时也判一次（两个入口 URL 都进断言面，不再是纯暗角）。
  { kind: 'not-yet-scanned', route: '/v2/terminal/:category（类别页；本闸纳个股页样本；桌面专属 2026-10-18）' },
  { kind: 'not-yet-scanned', route: '/terminal/:category（ax/cn 等其余类别；本闸纳 hk/commodity 样本）' },
  { kind: 'not-yet-scanned', route: '/story/:id、/event/:id（样本外的其余实例；本闸各纳 1 条样本）' },
  { kind: 'not-yet-scanned', route: '管理员面（OpsPanel 运行控制台需注入 token，M15 块不注入）' },
])
// 闸门开关：默认取常量，--m15-gate=on|off 可临时覆盖（on = 硬闸；off = report-only 复现历史行为）。
const M15_GATE = (() => {
  const a = arg('m15-gate', '')
  if (a === 'on') return true
  if (a === 'off') return false
  return M15_GATE_DEFAULT
})()
// M15 路由面。设计 的 9 条实测路由全含在内，另纳已实测零裁剪的路由。
// 字段：route 路由 · base 已知良态「扫描叶数」基线（实测 375 档，取当日多轮最大值）
//      · floor 叶数下限（缺省 = round(base × M15_SCAN_FLOOR_RATIO)；数据浮动大的路由显式覆盖并注明理由）
//      · debt 已知版式债（可选；语义与 M15_DARK_CORNERS 的 known-layout-debt 同款）
// 个股样本票沿用设计 的 0005.HK（「移动端个股页 4 处」实测样本）；票下线时回落该类别
// 首只，并在注记里显式写明替换（不静默换样本）。
export const M15_V2_STOCK_SAMPLE = '0005.HK'
export const M15_V1_STOCK_SAMPLE = '0661.HK'
// 参数 `feedEventId`（第二轮）：事件详情页路由样本。原实现从 `state.stories[].events`
// 反推（`eventStory`），后 `events` 恒缺 ⇒ 该条**静默掉出路由面**，而覆盖度水位是 16
// （`M15_COVERAGE_BASELINE`）⇒ 覆盖度元断言一度结构性必红（实测「覆盖 12 页」）。现由调用方
// 从 `GET /api/feed` 取 id 传入；仍取不到时该条不进列表，覆盖度元断言照样复报（不静默）。
export function m15Routes(state, feedEventId = '') {
  const stories = state?.stories ?? []
  const stockStory = stories.find((s) => s.kind === 'stock' && s.tickers?.[0])
  const hkStocks = stories.filter((s) => s.kind === 'stock' && /\.HK$/i.test(String(s.tickers?.[0] ?? ''))).map((s) => String(s.tickers[0]).toUpperCase())
  const pickHk = (prefer) => (hkStocks.includes(prefer) ? prefer : (hkStocks[0] ?? prefer))
  const v2Stock = `/v2/terminal/hk/stock/${pickHk(M15_V2_STOCK_SAMPLE)}`
  return [
    // readyExpr（约定 3）：这些路由的内容是**分阶段**落屏的（组合卡先到、四段后到）
    // "不再增长"识别不了「停在早期稳定态」。就绪位 = 决策行已渲染（四段之一，早期态没有）。
    // 导航 8→5 后 `/` = 专题总览（不再是终端 home 态）：就绪位改为"专题卡片已渲染"。
    // base 107（floor 96）保持不变——新页面叶数只多不少，仍在水位之上（实测见 evidence/L4）。
    { route: '/', base: 107, readyExpr: `document.querySelectorAll('a[href^="/story/"]').length > 0` },
    { route: '/terminal/hk', base: 107, readyExpr: `document.querySelector('[data-terminal-ready]') !== null || document.querySelector('[data-decision-strip]') !== null` },
    { route: '/terminal/commodity', base: 127, tries: 30, readyExpr: `document.body.innerText.length > 400` }, // lite 首帧有骨架，等商品列真内容再测（30 轮）
    // 第六轮：旧 base=4951 → 新 base=3335；floor=3002。
    // （forecast 的价格区块整体折叠为一枚
    // 「已停用（保留历史）」、/markets 涨跌榜移除），**非渲染回归**；按旧水位会长期假红。
    // 实测（M15 量具本身，11:4x–12:00，HEAD e3a3843）：**375 档 3331/3331（2 次同值）
    // · 1280 档 3354**（L1/L3 两次 m15 单块）。floor=round(3335×0.9)=3002 ⇒ 余量 329 叶。
    // 证据：evidence/L1-m15-rebase1|2.stdout.txt。
    // /forecast 待验证从 835 条改为 20 条分页（显示更多）
    // 单页扫描叶从 3335 降到 162（签名 162|7664|0|150|0）；这是产品化分页，
    // 不是裁剪回归。base=180/floor=160，证据 /tmp/bl-verify-form1.log。
    { route: '/forecast', base: 180, floor: 160, tries: 30, readyExpr: `document.querySelector('[data-ledger-state="loading"]') === null && document.body.innerText.length > 1000` }, // 冷首帧骨架，等 ledger 真内容
    { route: '/about', base: 43 },
    // base=2085；floor=1877（markets 涨跌榜移除导致内容减少，非渲染回归）。
    // 实测（M15 量具本身）：**375 档 2065 / 2081**（2 次
    // 数据敏感——行情行数逐日变化）· **1280 档 2243**。floor=round(2085×0.9)=1877 ⇒ 余量 ~190 叶。
    // 证据：evidence/L1-m15-rebase1|2.stdout.txt。
    { route: '/markets', base: 2085 },
    { route: '/watchlist', base: 41 },
    // 第四轮（约定 2 收尾）：**新 base=78（=M15 自测值，与量具一致；探针真值 83
    // 差异=动画/自绘剔除）；floor 70；旧 base=165 属 前旧口径**。
    // 为什么用 78 而不是 83：base 必须与**量具**一致——M15 自己的扫描器读 78（会剔动画与
    // 非自绘可见元素），我的独立探针读 83。按 83 设 floor=75 只剩 3 叶余量，而 48h located
    // 数历史最低见过 3（21 个窗口序列见下）⇒ 安静日必然误红。
    // 数据面依据（非页面丢内容）：MapPage 于 由「全站 story.events 打点」
    // 改为 `GET /api/feed?located=1&window=48h` 窗口口径（旧 base 165 测于，属旧口径）
    // 最近 21 个 48h 窗口的 located 数 =
    // [15,33,51,41,28,26,17,19,15,8,6,11,8,3,18,23,29,42,31,16,9]（均值 21.4/中位 18），
    // 今日 22–23 属常态 ⇒ 非坐标富集退化。页面自报数 == API 数（23 == 23）。
    // 证据：evidence/F2-exp3b-map-window.json、F1-exp3-map-enrichment.json、-probe-map-data.json。
    // 21:03 复测：扫描叶 67（签名 67|838|0|5|1），同日早前 63；旧 base=78
    // 是 的数据，地图叶数随 located 事件数自然回落（页面自报 5 类/838 字）。
    // 不是裁剪回归；按「新实测 base + 留 10% floor」更新，证据 /tmp/bl-m15.log。
    { route: '/map', base: 67, floor: 60 },
    { route: '/today', base: 1103, floor: 600 }, // 数据量敏感（今日 feed 条数逐日浮动）——水位只保结构在场，不保条数
    { route: '/story/commodity-SPOT-SB', base: 552, floor: 400 }, // 专题内容随事件增删浮动（实测 497–552）
    ...(stockStory ? [{ route: `/story/${stockStory.id}`, base: 226, floor: 140 }] : []), // 实测 164–226（27% 浮动，同因）
    ...(feedEventId ? [{ route: `/event/${feedEventId}`, base: 30, floor: 24 }] : []), // 图片白名单后无外部图，叶数 27
    { route: '/not-found-xyz', base: 3, floor: 2 },
    // 第三轮（约定 1）：旧 base=1424（floor=1282）→ 新 base=1280（floor=1152）。
    // 依据=同数据 10 次 × 3 时点实测确定值 1280（t≥5s 全部 1280、结构指纹 10/10 同）；375 档
    // 稳定 1123。原水位 1282 比实测高 2 叶 = 水位边界（旧 base 为 快照），非页面回归。
    // 证据：evidence/-exp2-v2markets.json。
    // M15 实测 1139 叶（签名 1139|13009|0|10|0），旧 base=1280 是 行情快照
    // 不是页面裁剪回归（裁剪 0、可达 0），按新实测 base=1139/floor=1025 更新。
    { route: '/v2/markets', base: 1139, floor: 1025 },
    { route: v2Stock, base: 726, floor: 653, tries: 30, readyExpr: `document.body.innerText.length > 500`, // 水位卡在假绿态 627 与良态 726 之间（627/726 = 86.4% → 取 0.9 倍）；lite 首帧骨架需等正文
      // 约定：原 known-layout-debt 已按解除条件之一「声明桌面专属」结案，不是展期。
      //   · 375 四栏裁切**不再适用**（实测 6 处 > 原预算 4）——不是把 budget 调大，是该断言对
      //     本路由不再成立；1280 裁切仍必须 0、两档叶数自检照旧、四栏 DOM 必须仍在
      //   · 范围声明本体在 `DESKTOP_ONLY_SCOPE`；判定 = `judgeM15DesktopOnlyRoute`
      //   · 「桌面专属」这件事另由 `checkDesktopOnlyScope` 看守（<1024 缺提示/缺 /news → 红）
      desktopOnly: DESKTOP_ONLY_SCOPE },
    { route: `/terminal/hk/stock/${pickHk(M15_V1_STOCK_SAMPLE)}`, base: 85, floor: 60 }, // 单票页内容随事件数浮动
  ]
}

// ── macro 形态 M15 路由表（T5）────────────────────────────────────
// 口径：macro 下软下线路由（terminal/*、/markets、/watchlist、/portfolio/virtual、/v2、/v2/*
// /stock/*）**不是合法测量对象**——它们回落 `/`（实测回落 URL=`/`），纳入只会产出「测量对象错位」
// 的假红并把整页真缺陷挤掉。故 macro 只测 macro 路由面；full 路由表（m15Routes）**一字不改**，
// rollback 回 full 时自动恢复 16 页水位。
//
// base = **macro 形态实测值**（不是从 full 抄来，也不是为过闸下调）：
// 采样日 （本机 macro，/api/health.productMode.mode=macro；量具 = 本文件 M15_SCAN_JS
//   与 M15 判定同一套扫描器），375 档多轮取最大叶数（与 full 条目「当日多轮最大值」同口径）：
//     `/` 467 · `/today` 708 · `/forecast` 182 · `/about` 39 · `/map` 82 ·
//     `/story/commodity-SPOT-SB` 252 · `/event/<feed items[0]>` 96 · `/not-found-xyz` 7
//   与 full 水位的差异均有据（不是渲染回归）：`/` 107→467（macro 下 `/` 是专题总览主入口，
//   卡片更多）、`/story` 552→252（价格/个股面已下线，内容依法撤下）、`/about` 43→39、
//   `/map` 67→82（located 事件数逐日浮动）。
// floor：缺省 = round(base × M15_SCAN_FLOOR_RATIO)；**数据浮动大**的条目显式覆盖并注明理由
//   （同 full 条目既有做法，且绝对值不低于 full 对应条目的 floor——不是为过闸放松）。
export const M15_MACRO_TOPIC_SAMPLE = 'commodity-SPOT-SB'
export function macroM15Routes(state, feedEventId = '') {
  const stories = state?.stories ?? []
  // 商品专题样本：沿用 full 的 commodity-SPOT-SB（macro 下仍在库，见 m15Routes 同条）。
  const topicSample = stories.find((s) => s.id === M15_MACRO_TOPIC_SAMPLE)
  return [
    // `/` = 专题总览（macro 主入口）——就绪位 = 专题卡片链接已渲染（与 full 同款）。
    { route: '/', base: 467, readyExpr: `document.querySelectorAll('a[href^="/story/"]').length > 0` },
    { route: '/today', base: 708, floor: 600 }, // 数据量敏感（今日 feed 条数逐日浮动）——同 full：水位只保结构在场
    { route: '/forecast', base: 182, floor: 160, tries: 30, readyExpr: `document.querySelector('[data-ledger-state="loading"]') === null && document.body.innerText.length > 1000` }, // 20 条分页（同 full 口径）
    { route: '/about', base: 39 },
    { route: '/map', base: 82, floor: 60 }, // located 事件数逐日浮动（full 条目同口径）
    { route: `/story/${topicSample ? topicSample.id : M15_MACRO_TOPIC_SAMPLE}`, base: 252, floor: 180 }, // 专题内容随事件增删浮动（full 400/552≈72% 的结构性比例沿用）
    ...(feedEventId ? [{ route: `/event/${feedEventId}`, base: 96, floor: 24 }] : []), // 事件页叶数随具体事件内容浮动，floor 沿用 full 的 24（结构在场下限）
    { route: '/not-found-xyz', base: 7, floor: 2 },
  ]
}
// 两条纪律的机检实体：自元素向上逐祖先 + 先撞 auto/scroll 即 return + 剔除动画/transform。
// 同时给出「根因容器」（自元素向上第一个内容溢
// 让失败可直派前端（每处 1 行 CSS：grid gap-N → grid grid-cols-[minmax(0,1fr)] gap-N）。
export const M15_SCAN_JS = `(() => {
  ${LEAF_SCAN_HELPERS}
  // 有限入场动画推至终态（与对比度检查同源）；无限/运行中的动画保留供纪律②剔除
  for (const a of document.getAnimations()) {
    try {
      const d = a.effect && a.effect.getTiming ? Number(a.effect.getTiming().duration) : 0
      if (a.playState === 'running' && Number.isFinite(d) && d > 0 && d < 10000) a.finish()
    } catch { /* 无限动画不可 finish */ }
  }
  const moving = new Set()
  for (const a of document.getAnimations()) {
    try {
      const t = a.effect && a.effect.getTiming ? a.effect.getTiming() : {}
      if (t.iterations === Infinity || a.playState === 'running') {
        const tg = a.effect && a.effect.target
        if (tg && tg.nodeType === 1) moving.add(tg)
      }
    } catch { /* ignore */ }
  }
  const isIdentity = (tr) => {
    if (!tr || tr === 'none') return true
    const m = String(tr).match(/^matrix\\(([^)]+)\\)$/)
    if (!m) return true
    const [a, b, c, d, e, f] = m[1].split(',').map(Number)
    return Math.abs(a - 1) < 0.01 && Math.abs(b) < 0.01 && Math.abs(c) < 0.01 && Math.abs(d - 1) < 0.01 && Math.abs(e) < 0.01 && Math.abs(f) < 0.01
  }
  const csCache = new Map()
  const csOf = (el) => { let c = csCache.get(el); if (!c) { c = getComputedStyle(el); csCache.set(el, c) } return c }
  const clsOf = (el) => (typeof el.className === 'string' ? el.className : '').replace(/\\s+/g, ' ').trim().slice(0, 60)
  const clipped = []
  const reachable = []
  let scanned = 0
  let skippedAnim = 0
  let skippedHidden = 0
  let svgClipped = 0 // svg 视口边界的图内 text（轴刻度/标注）——窄口径豁免，见下方说明
  for (const el of document.querySelectorAll('body *')) {
    if (!isLeafText(el)) continue
    const cs0 = csOf(el)
    if (!isRendered(el, cs0)) { skippedHidden++; continue }
    const r = el.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) continue
    scanned++
    if (moving.has(el) || !isIdentity(cs0.transform)) { skippedAnim++; continue } // 纪律②
    let n = el.parentElement
    let verdict = null
    let anc = null
    let animHit = false
    while (n && n.nodeType === 1) {
      if (moving.has(n) || !isIdentity(csOf(n).transform)) { animHit = true; break } // 纪律②
      const ox = csOf(n).overflowX
      if (ox === 'auto' || ox === 'scroll') { verdict = 'reachable'; anc = n; break } // 纪律①
      if (ox === 'clip' || ox === 'hidden') {
        const nr = n.getBoundingClientRect()
        if (r.left < nr.left - 1 || r.right > nr.right + 1) { verdict = 'clipped'; anc = n; break }
      }
      n = n.parentElement
    }
    if (animHit) { skippedAnim++; continue }
    if (verdict === 'reachable') { reachable.push(clsOf(anc)); continue }
    if (verdict === 'clipped') {
      // ★ 窄口径豁免：裁切者 = svg 元素自身、且被裁元素是 svg 内
      //   text（图表轴刻度/图内标注）→ 不计违规。依据：轴刻度按设计在视口边界被裁是常规
      //   实测对象：/markets「沽空占成交」图 y 轴上限刻度 30.0%（svg overflow:hidden、
      //   viewBox 0 0 325 64、刻度居中于原点 → 左溢 3px，375/1280 两档同值）。
      //   **不放宽 HTML 容器类裁剪**：裁切者不是 svg 时照旧判红（candidates 见下表）。
      const svgAnc = anc && anc.tagName && anc.tagName.toLowerCase() === 'svg'
      if (svgAnc && el.closest && el.closest('svg')) { svgClipped++; continue }
      const nr = anc.getBoundingClientRect()
      let cause = el.parentElement
      while (cause && cause !== document.body && cause !== document.documentElement && cause.scrollWidth <= cause.clientWidth + 1) cause = cause.parentElement
      const hasCause = cause && cause !== document.body && cause !== document.documentElement
 // ★ 读数口径修复（ 第二轮）：原 over = r.right - nr.right 恒定用右边界算，
      //   左边界越界时会给出负数（实测「30.0% x=22..49 超 -301px」——「超」负数毫无意义，
      //   读起来像「没越界」）。现按**实际越界的那一侧**取正值，并显式带方向与 SVG 归属。
      const overLeft = nr.left - r.left
      const overRight = r.right - nr.right
      const edge = overLeft > overRight ? '左' : '右'
      clipped.push({
        t: (el.textContent || '').trim().slice(0, 24),
        el: clsOf(el),
        x: Math.round(r.left) + '..' + Math.round(r.right),
        anc: clsOf(anc) + ' x=' + Math.round(nr.left) + '..' + Math.round(nr.right),
        edge,
        over: Math.round(Math.max(overLeft, overRight)),
        inSvg: Boolean(el.closest && el.closest('svg')),
        cause: hasCause ? cause.tagName.toLowerCase() + '.' + clsOf(cause) : '(无溢出祖先)',
        causeW: hasCause ? cause.clientWidth + '/' + cause.scrollWidth : '',
      })
    }
  }
  const group = new Map()
  for (const c of clipped) {
    const cur = group.get(c.cause) ?? { n: 0, over: 0 }
    cur.n++
    cur.over = Math.max(cur.over, c.over)
    group.set(c.cause, cur)
  }
  return {
    scanned, skippedAnim, skippedHidden, svgClipped,
    // ── 内容到位判据────────────────────────────────
    // ready：**页内显式就绪位**，由 waitStableScan 按路由注入（见 m15Routes 的 readyExpr）。
    //   不注入时恒 true（= 旧行为，负控直接 evaluate 本表达式也不受影响）。
    //   动机：首页的假红是「页面停在早期的稳定态」——"不再增长"这类判据抓不到它，必须有
    //   该路由自己的结构锚点（首页/终端 = 决策行已渲染）。
    ready: (() => { try { return /*__READY_EXPR__*/true } catch { return false } })(),
    // textLen：与 scanned 一起进稳定签名——同一叶数但正文仍在变长，说明数据还在落屏。
    textLen: (document.body.innerText || '').length,
    clippedN: clipped.length,
    clipped: clipped.slice(0, 6),
    reachableN: reachable.length,
    reachable: [...new Set(reachable)].slice(0, 3),
    causes: [...group.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 4).map(([k, v]) => ({ k, n: v.n, over: v.over })),
    // 就绪判据用（非断言）：App.tsx:108 的 Suspense 兜底文案是唯一使用 ASCII 三点的「加载中...」，
    // 各组件的数据占位用的是省略号版「加载中…」——按精确串区分「路由 chunk 未到」与「数据未到」。
    suspense: document.body.innerText.indexOf('加载中...') >= 0,
    // 路由身份守卫用：测量对象必须是本路由（防止测到上一个路由的页面 → 整页假绿/假红）
    path: location.pathname,
  }
})()`
// v2 终端「桌面专属」读数（约定；与 M15_SCAN_JS 同源哲学：页面只给读数，判定在宿主侧）。
// 取三件东西，**都不改 DOM、不点任何按钮**：
//   ① 提示块 `[data-block="desktop-only-notice"]`：在不在、渲不渲染、文本、链接去向
//   ② 四栏结构 = rail 的父 flex 行的**直接子元素**（CategoryRail / 列表 / 概览列 / 事件列），
//      只读几何——"四栏仍在"必须是量出来的，不是猜的（notice 不得以隐藏四栏为代价）
//   ③ 视口宽度（判据按 <1024 / ≥1024 分档，不用位置猜测断点）
export const DESKTOP_SCOPE_JS = `(() => {
  const notice = document.querySelector('[data-block="desktop-only-notice"]')
  const cs = notice ? getComputedStyle(notice) : null
  const r = notice ? notice.getBoundingClientRect() : null
  const rail = document.querySelector('nav[aria-label="大类"]')
  const row = rail ? rail.parentElement : null
  return {
    path: location.pathname,
    width: window.innerWidth,
    rowPresent: !!row,
    columns: row ? [...row.children].map((c) => {
      const b = c.getBoundingClientRect()
      return { tag: c.tagName.toLowerCase(), w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 }
    }) : [],
    notice: {
      present: !!notice,
      rendered: !!(notice && cs && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0' && r && r.width > 0 && r.height > 0),
      display: cs ? cs.display : '',
      text: notice ? String(notice.innerText || '').trim() : '',
      anchors: notice ? [...notice.querySelectorAll('a')].map((a) => ({ href: a.getAttribute('href') || '', text: (a.textContent || '').trim() })) : [],
    },
  }
})()`
// M15 判定（纯函数，export 供 verify-ui-negctl 负控复用；语义与扫描表达式同一份，不做复制品）。
// 空转守卫：扫描面为 0 → 判失败（未渲染/选择器漂移，绝不当作「零裁剪」放行）。
// 闸门未开：恒 ok（report-only），计数进 detail/note——**可见但不计失败**，配合到期常量强制开闸。
// 闸门开：两档都必须 0（375 为主档，1280 同断言——实测同为 0，无未校准红）。
export function judgeM15Clipping({ clipped375, scanned375, clipped1280, scanned1280, gate }) {
  const c3 = Number(clipped375) || 0
  const s3 = Number(scanned375) || 0
  const c12 = Number(clipped1280) || 0
  const s12 = Number(scanned1280) || 0
  if (s3 === 0 || s12 === 0) {
    return { ok: false, empty: true, c3, c12, detail: `扫描面为 0（375 扫 ${s3} / 1280 扫 ${s12}）——空转守卫：页面未渲染或叶文本选择器漂移` }
  }
  if (!gate) {
    return {
      ok: true, reportOnly: true, c3, c12,
      detail: `report-only（闸门未开）：375 裁 ${c3} 处 / 1280 裁 ${c12} 处`,
      note: (c3 + c12 > 0) ? `⚠ report-only 计数：375 ${c3} / 1280 ${c12}（M15_GATE_DEFAULT=false；${M15_GATE_OFF_UNTIL} 前须开闸）` : '零裁剪',
    }
  }
  const bad = []
  if (c3) bad.push(`375 裁 ${c3} 处`)
  if (c12) bad.push(`1280 裁 ${c12} 处`)
  return { ok: bad.length === 0, c3, c12, detail: bad.join(' · ') }
}
// M15 叶数自检（裁：扫描叶数 < 基线 × 比例 → **判失败**，宁可假红不可假绿）。
// 语义：本次渲染不完整 ⇒ 该页的「零裁剪」不可信 ⇒ 不得当作通过（假绿的闸比没闸更糟）。
export function judgeM15ScanFloor(scanned, floor, base) {
  const n = Number(scanned) || 0
  const f = Number(floor) || 0
  if (n >= f) return { ok: true, scanned: n, floor: f, detail: `扫 ${n} ≥ 水位 ${f}` }
  return {
    ok: false, scanned: n, floor: f,
    detail: `扫描叶数 ${n} < 水位 ${f}（基线 ${base} × ${M15_SCAN_FLOOR_RATIO}）——本次渲染不完整，该页「零裁剪」不可信（判失败；若为数据量自然下降，按新实测更新该路由 base 并注明，不得为过闸而下调）`,
  }
}
// M15 已知版式债判定（登记 ≠ 放行）：预算只减不增（超预算 = 新缺陷 → 判失败）+ 到期强制。
// 三件套（ticket/release/until）缺一即判失败——否则它就是白名单的变体。
export function judgeM15Debt({ clipped375, clipped1280, debt, now = Date.now() }) {
  const d = debt ?? {}
  const c3 = Number(clipped375) || 0
  const c12 = Number(clipped1280) || 0
  const missing = []
  if (!d.ticket) missing.push('ticket（指向哪一单）')
  if (!d.release) missing.push('release（什么条件解除）')
  if (!d.until) missing.push('until（到期日）')
  const untilMs = d.until ? Date.parse(`${d.until}T23:59:59`) : NaN
  const expired = Number.isFinite(untilMs) && now > untilMs
  const over3 = c3 > (Number(d.budget375) || 0)
  const over12 = c12 > (Number(d.budget1280) || 0)
  const bad = []
  if (missing.length) bad.push(`三件套缺失：${missing.join(' / ')}`)
  if (expired) bad.push(`已到期（until=${d.until}）——按 ticket 处置`)
  if (over3) bad.push(`375 裁 ${c3} > 预算 ${d.budget375}（**登记不放行新缺陷**）`)
  if (over12) bad.push(`1280 裁 ${c12} > 预算 ${d.budget1280}`)
  const shrunk = (c3 < (Number(d.budget375) || 0)) || (c12 < (Number(d.budget1280) || 0))
  return {
    ok: bad.length === 0, c3, c12, expired, missing,
    detail: bad.length
      ? bad.join(' · ')
      : `已知版式债在册：375 裁 ${c3}/预算 ${d.budget375} · 1280 裁 ${c12}/预算 ${d.budget1280}${shrunk ? '（债在收缩——可下调预算把进度固化）' : ''} · 到期 ${d.until}`,
    note: `ticket：${d.ticket} · 解除：${d.release}`,
  }
}

// ── v2 终端「桌面专属」范围声明（约定；取代原 known-layout-debt）──────────
// 事实（实测，evidence/v2desktoponly-*）：`/v2/terminal/:category[/stock/:ticker]`
//   是**四栏桌面视图**（CategoryRail 100 + 列表 220 + 概览列 + 事件列）。375 档四栏**仍在**，
//   概览/事件列被压到 28/27px，可见内容被祖先裁切 **6 处**（原预算 4）⇒ 原
// known-layout-debt（until=）**逾期 18 天且超预算**，即本判据此前是红的。
// 约定：`/v2/terminal/**` **声明为桌面专属**
//   落地页」——移动端主路径是 `/news` 与 `/story/:id`，不是四栏终端。
// 为什么这不是「放宽」（三条，缺一条就是放宽）：
//   ① **按该单自己的解除条件结案**：原 ticket 的 release 本就有「声明桌面专属」一支；声明成立
//      后「<1024 四栏裁切」不再是缺陷（版面就是给桌面的），故 `clipping375` 移出断言面。
//   ② **豁免面窄且闭集**：只允许 `clipping375` 一项（下方 `exempt` 白名单）。1280 裁切仍必须
//      **0**、两档叶数自检照旧、四栏 DOM 必须仍在（`keep`）——notice 不等于把四栏藏起来。
// ③ **提示必须可见**：提示块丢失/不可见/无 /news 链接 → 红（`checkDesktopOnlyScope`）；
//      它不算坏，但必须自己说出来 + 桌面档零裁剪。
// 机检锚点（页面侧，`src/modules/present/pages/V2TerminalFull.tsx`）：`data-block="desktop-only-notice"`，
//   `lg:hidden`（Tailwind lg=1024 ⇒ <1024 显示 / ≥1024 不占任何像素）。
export const DESKTOP_ONLY_SCOPE = Object.freeze({
  declaredAt: '2026-10-18',
  breakpoint: 1024, // <1024 = 窄屏；与 Tailwind lg 断点、DESIGN-VISION「≤1024」断点口径一致
  decisionRef: '历史记录 （网页收缩为证据落地页）',
  routes: ['/v2/terminal/:category', '/v2/terminal/:category/stock/:ticker'],
  exempt: ['clipping375'], // 唯一允许豁免的断言（闭集：出现别的项即判失败）
  keep: ['clipping1280=0', 'scanFloor375', 'scanFloor1280', 'fourColumnsPresent'],
  noticeBlock: 'desktop-only-notice',
  noticeHref: '/news',
})
// 声明自身的可核性（缺日期/缺依据/豁免面越界 = 白名单变体，直接判失败）。
export function checkDesktopOnlyScopeDeclaration(scope) {
  const s = scope ?? {}
  const bad = []
  if (!s.declaredAt) bad.push('缺 declaredAt')
  if (!s.decisionRef) bad.push('缺 decisionRef')
  if (!(Number(s.breakpoint) > 0)) bad.push('缺 breakpoint')
  if (!s.noticeBlock) bad.push('缺 noticeBlock（机检锚点）')
  if (!s.noticeHref) bad.push('缺 noticeHref（提示块去向）')
  const exempt = Array.isArray(s.exempt) ? s.exempt : []
  if (!exempt.includes('clipping375')) bad.push('exempt 里没有 clipping375——这不是范围声明，是漏登记')
  const forbidden = exempt.filter((x) => x !== 'clipping375')
  if (forbidden.length) bad.push(`exempt 含不允许的项：${forbidden.join(' / ')}——只允许 375 裁切（1280/叶数/四栏一律不得豁免）`)
  return bad
}
// 桌面专属判据（纯函数，export 供 negctl 负控复用）：按视口宽度分档，**同一份输入两种语义**。
//   · width < breakpoint（窄屏）：提示块必须在场 + 已渲染 + 说明「桌面」+ 含 /news 去向，
//     且四栏必须仍在（每列宽度 > 0）——"桌面专属"必须被解释，不能是静默的四栏挤压。
//   · width ≥ breakpoint（桌面档）：提示块**不得渲染**（display:none / 0 尺寸），四栏仍是 4 列。
// 输入 notice/columns 由页面侧提取（DESKTOP_SCOPE_JS），判定不做第二套取数。
export function judgeDesktopOnlyScope({ scope = null, width = 0, notice = null, columns = null } = {}) {
  const s = scope ?? {}
  const w = Number(width) || 0
  const bp = Number(s.breakpoint) || 0
  const bad = [...checkDesktopOnlyScopeDeclaration(s)]
  const cols = Array.isArray(columns) ? columns : []
  const zeroW = cols.filter((c) => !(Number(c?.w) > 0))
  const narrow = bp > 0 && w < bp
  // 入口守卫：列结构读不出来（rail 不在/页面没渲染）时不得当作「四栏仍在」
  if (cols.length !== 4) bad.push(`四栏结构读到 ${cols.length} 列（应 4）——提示块不得以隐藏/删除四栏为代价`)
  else if (zeroW.length) bad.push(`四栏有 ${zeroW.length} 列宽度为 0（${zeroW.map((c) => c.tag ?? '?').join('/')}）——四栏被压没了`)
  const n = notice ?? {}
  if (!narrow) {
    if (n.present && n.rendered) {
      bad.push(`≥${bp}px 提示块仍在渲染（display=${n.display || '?'}）——桌面端必须零差异`)
    }
  } else if (!n.present) {
    bad.push(`<${bp}px 缺 [data-block="${s.noticeBlock}"]——桌面专属没有任何解释（手机用户只看到挤坏的四栏）`)
  } else if (!n.rendered) {
    bad.push(`<${bp}px 提示块存在但未渲染（display=${n.display || '?'}）——等于没给去处`)
  } else {
    const text = String(n.text ?? '').replace(/\s+/g, ' ').trim()
    if (!/桌面/.test(text)) bad.push('提示文本没说明「桌面」（必须直说形态，不能只放一个链接）')
    if (text.replace(/\s/g, '').length < 12) bad.push(`提示文本过短（${text.length} 字）`)
    const hrefs = (n.anchors ?? []).map((a) => String(a?.href ?? ''))
    const hasDest = hrefs.some((h) => h === s.noticeHref || h.startsWith(`${s.noticeHref}?`) || h.startsWith(`${s.noticeHref}#`))
    if (!hasDest) bad.push(`提示块缺指向 ${s.noticeHref} 的链接（现有点击去向：${hrefs.join(' / ') || '无'}）`)
  }
  return {
    ok: bad.length === 0, narrow, width: w, breakpoint: bp,
    detail: bad.join(' · ') || (narrow
      ? `<${bp}px 桌面专属已声明：提示在场（「${String(n.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 44)}…」）· 去向 ${s.noticeHref} · 四栏 ${cols.length} 列仍在（${cols.map((c) => c.w).join('/')}px）`
      : `≥${bp}px 桌面档：提示未渲染（桌面端零差异）· 四栏 ${cols.length} 列（${cols.map((c) => c.w).join('/')}px）`),
  }
}
// 路由级判定（纯函数）：把 M15 两档实测数喂进范围声明。**1280 一条都不放宽**：
//   · 两档叶数都不得低于水位（渲染不完整时连"零裁剪"都不可信，何况豁免）
//   · 1280 裁切 > 0 → 判失败（与原 budget1280=0 逐字同义）
//   · 375 裁切不再判失败，但**必须照常计数并打印**（豁免≠不测；计数消失就是静默）
export function judgeM15DesktopOnlyRoute({ clipped375, scanned375, clipped1280, scanned1280, floor, scope } = {}) {
  const s = scope ?? DESKTOP_ONLY_SCOPE
  const c3 = Number(clipped375) || 0
  const c12 = Number(clipped1280) || 0
  const s3 = Number(scanned375) || 0
  const s12 = Number(scanned1280) || 0
  const f = Number(floor) || 0
  const bp = Number(s.breakpoint) || 0
  const bad = [...checkDesktopOnlyScopeDeclaration(s)]
  if (s3 < f) bad.push(`375 叶数 ${s3} < 水位 ${f}（渲染不完整 ⇒ 豁免不成立）`)
  if (s12 < f) bad.push(`1280 叶数 ${s12} < 水位 ${f}（渲染不完整 ⇒ 结论不可信）`)
  if (c12 > 0) bad.push(`1280 裁 ${c12} > 0——桌面档一条都不放宽（原 budget1280=0 不变）`)
  return {
    ok: bad.length === 0, c3, c12, s3, s12, exempt: c3 > 0,
    detail: bad.length ? bad.join(' · ')
      : `桌面专属范围声明（${s.declaredAt}）：<${bp}px 裁 ${c3} 处**豁免**（四栏是桌面版面，不再按缺陷判）· 1280 裁 ${c12}=0（不放宽）· 叶数 375 ${s3}/1280 ${s12} ≥ 水位 ${f}`,
    note: `依据 ${s.decisionRef} · 豁免面仅 ${s.exempt.join(',')} · 保留面 ${s.keep.join(',')} · 提示块 [data-block="${s.noticeBlock}"] 由 checkDesktopOnlyScope 独立看守（<${bp}px 缺/不可见/无 ${s.noticeHref} 链接 → 红）`,
  }
}
// M15 闸门到期（纯函数，便于负控）：report-only 期过后仍未开闸 → 判失败（机械到期不看人）。
export function judgeM15GateDeadline(gate, until, now = Date.now()) {
  if (gate) return { ok: true, detail: '闸门已开（硬闸）' }
  const ms = Date.parse(`${until}T23:59:59`)
  if (Number.isFinite(ms) && now > ms) {
    return { ok: false, detail: `report-only 期已过（M15_GATE_OFF_UNTIL=${until}）仍未开闸——把 M15_GATE_DEFAULT 改 true；确需延期则显式上调该常量并写明原因（不得静默续期）` }
  }
  return { ok: true, detail: `report-only（未开闸）：${until} 前须开闸` }
}
// M15 覆盖度元断言（对齐 :236 扫描面健康）：覆盖页数 ≥ 水位（只增不减）· 暗角条数只减不增 ·
// 本次运行内未覆盖的页（渲染失败 / 叶数未达水位）显式列出 · 未纳入页永远显式打印，不静默跳过。
// 暗角两类分别计数：not-yet-scanned（还没测）与 known-layout-debt（已知版式债，须三件套齐备）。
// 第四类（增补）：`scopes` = 范围声明（「桌面专属」这类**
//   暗角**的条目）——必须显式打印 `declaredAt + decisionRef + 豁免面`，否则"豁免"会变成不可见的
//   静默；声明本身不合法（缺日期/缺依据/豁免面越界）→ 判失败（闭合 checkDesktopOnlyScopeDeclaration）。
// baseline 为第 5 个可选参数（默认 full 的 M15_COVERAGE_BASELINE=16——负控库
// verify-ui-negctl.mjs 不传该参即跑 full 语义，行为与改动前一致）；macro 形态由调用方传
// m15CoverageBaseline(MACRO_UI)。水位只在本函数内比较，两套数值不互相覆盖。
export function judgeM15Coverage(covered, failedThisRun, dark, scopes = [], baseline = M15_COVERAGE_BASELINE) {
  const c = covered ?? []
  const f = failedThisRun ?? []
  const d = dark ?? []
  const sc = scopes ?? []
  const notYet = d.filter((x) => x.kind !== 'known-layout-debt')
  const debt = d.filter((x) => x.kind === 'known-layout-debt')
  const debtBad = debt.filter((x) => !x.ticket || !x.release || !x.until)
  const scopeBad = sc.filter((x) => checkDesktopOnlyScopeDeclaration(x.scope ?? x).length > 0)
  const belowWatermark = c.length < baseline
  const darkGrew = notYet.length > M15_DARK_BASELINE
  const ok = !belowWatermark && !darkGrew && debtBad.length === 0 && scopeBad.length === 0
  const bits = [
    `覆盖 ${c.length} 页（水位 ${baseline}，只增不减）`,
    `暗角 ${notYet.length} 条（水位 ${M15_DARK_BASELINE}，只减不增）`,
    `已知版式债 ${debt.length} 条（须三件套齐备 + 预算只减不增 + 到期强制）`,
    `范围声明 ${sc.length} 条`,
  ]
  if (belowWatermark) bits.push(`覆盖跌破水位：少 ${baseline - c.length} 页——m15Routes 被删条，或本页渲染失败/未达叶数水位`)
  if (darkGrew) bits.push(`暗角新增 ${notYet.length - M15_DARK_BASELINE} 条——未纳入面不得静默扩大（须显式上调水位并注明原因）`)
  if (debtBad.length) bits.push(`版式债三件套缺失 ${debtBad.length} 条：${debtBad.map((x) => x.route).join(' / ')}——缺 ticket/release/until 即为白名单变体`)
  if (scopeBad.length) bits.push(`范围声明不合法 ${scopeBad.length} 条：${scopeBad.map((x) => `${x.route}（${checkDesktopOnlyScopeDeclaration(x.scope ?? x).join('；')}）`).join(' / ')}`)
  if (f.length) bits.push(`本次未覆盖 ${f.length} 页：${f.map((x) => `${x.route}（${x.why}）`).join(' · ')}`)
  return {
    ok,
    detail: bits.join(' · '),
    note: `未纳入（暗角，尚未纳入断言面，不掩盖新缺陷但留暗角）：${notYet.map((x) => x.route).join(' · ')}`
      + (debt.length ? ` ｜ 已知版式债（预算冻结，超预算即失败）：${debt.map((x) => `${x.route}（${String(x.ticket ?? '缺 ticket').slice(0, 40)}…，到期 ${x.until ?? '缺 until'}）`).join(' · ')}` : '')
      + (sc.length ? ` ｜ 范围声明：${sc.map((x) => `${x.route}（${x.scope?.declaredAt ?? '缺日期'} · 依据 ${String(x.scope?.decisionRef ?? '缺依据').slice(0, 48)}… · 只豁免 ${(x.scope?.exempt ?? []).join(',') || '无'}）`).join(' · ')}` : ''),
  }
}

// ── C1-a 闸配置派生数字（数值真源机检；C1-a · 口径落位范式）──────────
// 要解决的问题（台账 C1-a 原文）：虚拟盘候选闸的旋钮 `LIMITS.portfolio.candidatePercentile`
// （默认 0.72，真源 `server/shared/limits.mjs`）其派生值「前 28%」以**百分数字面量硬编码在两处
// 用户可见文案**里（检索串「排名前 28%」）：
//   ① `src/modules/present/components/portfolio/VirtualPortfolioPanel.tsx`「口径说明」折叠项（可见载体）
//   ② `src/modules/present/components/portfolio/VirtualPortfolioBar.tsx` A 主盘 tooltip（title-only）
// **旋钮一改而文案没同步 ⇒ UI 立刻是假陈述**（旋钮改 0.5 而页面仍写 28%），而既有全部断言
// 一条都不会红。M14 管「口径词有没有落在可见面」、**不管「标出来的数对不对」**——两者互补，
// 缺一不可；本断言就是数值真源那半边。
// 浮点坑：1 − 0.72 = **28.000000000000004** → 必须 `Math.round`
// 后比较，**不可**字面相等 / 直接 toFixed 前裸比。
// 载体实测（本次，/tmp/bl-qa-c1a-probe*.mjs）
//   · `/portfolio/virtual` —— 免责声明 section 的「口径说明」`<details>`。**闭合 details 的
//     内容不在任何祖先的 innerText 内**（浏览器定义行为）⇒ 取值必须走 body 文本
// （= 非 SUMMARY 子节点的 textContent 之和），不能走 `innerText`——这是 判定面
//     「常驻面 ∪ 可达面」的机检落地。合格折叠判据 F1（入口自证「口径」）∧ F2（入口在场）。
//   · `/terminal/<类别>/stock/<ticker>` —— bar 的 A 主盘 span 的 `title=`（title-only，
//     触屏不可达）。实测两档（375×667 / 1280×800）均在场。
// 判定纪律（宁可假红不可假绿）：**空转即失败**（判定面一个「排名前 N%」都没有 → 判失败，
// 不判通过）；**逐个**数字都必须等于期望值（不是「有一个对就行」——两句文案各写一份，
// 只查一处会漏掉另一处静默失真）。
export const C1A_PERCENT_RE = /排名前\s*(\d+(?:\.\d+)?)\s*%/g
export const C1A_DISCLAIMER_SEL = 'section[aria-label="免责声明"]'
/** 期望百分数 = round((1 − candidatePercentile) × 100)（round 吸收 28.000000000000004 这类浮点尾巴）。 */
export function c1aExpectedPercent(p = LIMITS.portfolio.candidatePercentile) {
  return Math.round((1 - Number(p)) * 100)
}
// 提取表达式（negctl 复用同一份常量，杜绝「负控测的是复制品」）。
export const C1A_FACES_JS = `(() => {
  const d = document
  const nums = (s) => {
    const out = []
    const re = new RegExp(${JSON.stringify(C1A_PERCENT_RE.source)}, 'g')
    let m
    const str = String(s ?? '')
    while ((m = re.exec(str)) !== null) out.push(Number(m[1]))
    return out
  }
  const sel = ${JSON.stringify(C1A_DISCLAIMER_SEL)}
  const roots = [...d.querySelectorAll(sel)]
  // 常驻面：免责声明 section 的 innerText（闭合折叠内容按浏览器定义**不在**其中）
  const residence = nums(roots.map((s) => s.innerText || '').join('\\n'))
  // 可达面：section 内**合格折叠**（F1 入口自证 ∧ F2 入口在场）的 body 文本
  const folds = []
  for (const s of roots) {
    for (const det of s.querySelectorAll('details')) {
      const sum = det.querySelector(':scope > summary')
      if (!sum) continue
      const sumText = (sum.innerText || '').trim()
      const f1 = /口径/.test(sumText)
      let f2 = false
      try { f2 = det.checkVisibility({ checkVisibilityCSS: true }) && sum.checkVisibility({ checkVisibilityCSS: true }) } catch { f2 = false }
      if (!(f1 && f2)) continue
      // body 文本 = 非 SUMMARY 子节点的 textContent 之和（**不得**用 det.textContent——会把 summary 自己算进来）
      const body = [...det.childNodes].filter((n) => n.nodeName !== 'SUMMARY').map((n) => n.textContent || '').join('')
      folds.push({ summary: sumText, open: det.open, numbers: nums(body) })
    }
  }
  const reach = folds.flatMap((f) => f.numbers)
  // title 面：全文 [title] 里命中的「排名前 N%」（A 主盘 tooltip 所在）
  const titleHits = []
  let titleScanned = 0
  for (const el of d.querySelectorAll('[title]')) {
    titleScanned++
    const t = el.getAttribute('title') || ''
    const n = nums(t)
    if (n.length) titleHits.push({ tag: el.tagName, numbers: n, title: t.slice(0, 90) })
  }
  return { path: location.pathname, title: d.title, residence, reach, folds, titleHits, titleScanned, disclaimerCount: roots.length }
})()`
/***
 * 判定：页面上渲染出的该百分数 ≡ round((1 − LIMITS.portfolio.candidatePercentile) × 100)。
 * @param faces C1A_FACES_JS 的返回值
 * @param p 旋钮真源值（默认取 LIMITS.portfolio.candidatePercentile；负控传 0.5 复现「改旋钮不改文案」）
 * @param carrier 'fold' = 可见判定面载体（面板口径说明）· 'title' = title 面载体（A 主盘 tooltip） */
export function judgeC1aPercent({ faces, p = LIMITS.portfolio.candidatePercentile, carrier = 'fold', route = '' }) {
  const f = faces ?? {}
  const exp = c1aExpectedPercent(p)
  const bad = []
  let scanned = 0
  let observed = []
  if (!Number.isFinite(Number(p))) bad.push(`旋钮真源不可读（LIMITS.portfolio.candidatePercentile = ${JSON.stringify(p)}）`)
  if (carrier === 'fold') {
    const residence = f.residence ?? []
    const reach = f.reach ?? []
    observed = [...residence, ...reach]
    scanned = observed.length
    if ((f.disclaimerCount ?? 0) === 0) bad.push('未找到免责声明容器（口径说明载体缺失 / 选择器漂移）')
    if ((f.folds ?? []).length === 0) bad.push('免责声明内无**合格折叠**（F1 入口自证「口径」∧ F2 入口在场）——载体不可达')
    if (scanned === 0) bad.push('可见判定面（常驻面 ∪ 可达面）无「排名前 N%」——**空转守卫：判失败**（不判通过）')
  } else {
    observed = (f.titleHits ?? []).flatMap((h) => h.numbers ?? [])
    scanned = observed.length
    if ((f.titleScanned ?? 0) === 0) bad.push('[title] 扫描面为 0——**空转守卫：判失败**（页面未渲染 / title 选择器漂移）')
    if (scanned === 0) bad.push('title 面无「排名前 N%」（A 主盘 tooltip 载体缺失或已改形）')
  }
  const mism = observed.filter((n) => n !== exp)
  if (mism.length) {
    bad.push(`${carrier === 'fold' ? '可见面' : 'title 面'}渲染出的 ${[...new Set(mism)].join(' / ')}% ≠ 真源派生 ${exp}%`
      + `（LIMITS.portfolio.candidatePercentile = ${p}）——文案未随旋钮同步 = 假陈述`)
  }
  const detail = bad.length
    ? bad.join('；')
    : `${carrier === 'fold' ? '可见面' : 'title 面'}共 ${scanned} 处「排名前 ${exp}%」全部 ≡ round((1 − ${p}) × 100)，与真源 server/shared/limits.mjs 一致`
  const note = carrier === 'fold'
    ? `判定面 = 常驻面 ∪ 可达面（）：常驻 ${(f.residence ?? []).length} 处 · 可达（合格折叠 ${(f.folds ?? []).length} 个）${(f.reach ?? []).length} 处`
      + `；折叠摘要 ${(f.folds ?? []).map((x) => `「${x.summary}」${x.open ? '（展开态）' : '（闭合态，内容不在祖先 innerText 内）'}`).join(' ')}`
    : `[title] 扫描 ${f.titleScanned ?? 0} 个元素，命中 ${(f.titleHits ?? []).length} 条`
  return { ok: bad.length === 0, detail, note, expected: exp, scanned, observed, route }
}

// ── v2 路由 375 判定的「详情已渲染」前置（单 ②）─────────────────────
// 背景（S4 站点体检实测）：`/v2/terminal/hk` 同一路由 4 档里 **@1280×800 判绿**（375 溢出
// 375/375），而该档标题是「hk · Blue Line」= **详情根本没渲染**（V2TerminalFull 在
// selectedStory 未到位时 title 回落 `${category} · Blue Line`）；其余三档标题含票名、判红
// 441/558/558。与 changelog 自述该页「偶发假绿」同源：**375 页宽由详情面板渲染完成度决定**，
// 详情缺席时页面自然不溢出 → 断言在「被测对象还没长出来」的状态下给了绿。
// 处置（要求「宁可假红不可假绿」）：**未渲染完不得判绿**——加前置，未满足即判**失败**。
// 判据来源 = 详情列的稳定锚点：`OverviewPane` 的根
//   `<section aria-label={`${ticker} 概览`}>`（src/modules/present/components/terminal/OverviewPane.tsx:920），
// 且 aria-label 里必须是**真票名 token**（`0005.HK 概览`），不是占位。
export const V2_ROUTE_RE = /^\/v2\/terminal(\/|$)/
export const V2_DETAIL_PANE_SEL = 'section[aria-label$="概览"]'
export const V2_DETAIL_LABEL_RE = /^[A-Z0-9][A-Z0-9.\-]{0,11} 概览$/
export function judgeV2DetailRendered({ route, labels, title, category }) {
  const ls = (labels ?? []).map((s) => String(s ?? '').trim())
  const bad = []
  if (!ls.length) bad.push('详情列缺席（无 `section[aria-label$="概览"]`）——OverviewPane 未渲染')
  const withTicker = ls.filter((l) => V2_DETAIL_LABEL_RE.test(l))
  if (ls.length && !withTicker.length) bad.push(`详情列存在但标签不含具体票名：${ls.join(' / ')}（疑占位/骨架）`)
  if (category && String(title ?? '') === `${category} · Blue Line`) {
    bad.push(`document.title 停在「${category} · Blue Line」= 详情未选中的回落值`)
  }
  return { ok: bad.length === 0, detail: bad.join('；'), labels: ls, tickerLabels: withTicker }
}

// ── M9 色值分类（设计约定，display-lineage-spec M9）───────────
// rgba(0,0,0,α) / rgba(255,255,255,α) 豁免（r=g=b 且 ∈{0,255}，无色相中性）；
// 中间灰阶（0<r=g=b<255）与其余 rgba 从严——三元组必须 ∈ token 白名单。
export function classifyRgbTriple(r, g, b) {
  if (r === g && g === b && (r === 0 || r === 255)) return 'exempt'
  return 'strict'
}

const results = []
// 打印并返回用例结果条目；是否入 results 由调用方决定（主循环按页缓冲，
// 页完整通过才入——环境错误重建重跑时本页已打印的部分结果作废，不重复计数）。
function report(page, res, checks) {
  const fails = checks.filter((c) => !c.ok)
  const status = fails.length ? `❌ ${fails.length} 项失败` : '✅'
  console.log(`[${status}] ${page} @ ${res}`)
  for (const f of fails) console.log(`   ✗ ${f.name}: ${f.detail}`)
  for (const c of checks.filter((c) => c.ok && c.note)) console.log(`   · ${c.name}: ${c.note}`)
  return { page, res, fails, total: checks.length }
}

// 页面级检查（返回 Promise<checks>）
/****
 * 路由内容区挂载 marker（本文件**唯一**的通用就绪信号）。
 * 缺陷背景（verify-ui-freeze 单；24 条假红的根因）：通用就绪谓词原为
 * `document.body.innerText.length > 100`，而 T4 同意门文案本身就有 **115 字**
 * （「在你选择之前……拒绝可选分析 / 接受可选分析」）⇒ 壳 + 同意条即越过阈值，
 * 于是在路由懒 chunk 到达前就"判定就绪"并完成测量：实测 `/forecast` 只扫到 6 个叶文本、
 * `document.images.length = 0`（对照：真渲染后 10,739 叶 / 1 张图）——`坏图` 因此报
 * 「页面 0 图」假红 ×6 路由 ×4 分辨率。
 * 正确信号 = 路由内容区 `<main>` 已挂载：`src/modules/present/components/PageShell.tsx:12` 与 V2 四页同源。
 * 实测（壳 vs 渲染后）：壳 `main` 不存在 / `navCount=0` / 正文 115 字；渲染后 `main` 必在
 *。
 * ⚠ marker 独立于被测判据（测的是坏图/对比度/字号/溢出，不是"有没有 main"），不构成自我豁免。 */
const CONTENT_MOUNTED = `document.querySelector('main') !== null`
const PAGE_EXPR_CONSTANTS = [
  { name: 'LEAF_SCAN_HELPERS', value: LEAF_SCAN_HELPERS, minLen: 100, must: ['isLeafText'] },
  { name: 'CHIPS_EXTRACT_JS', value: CHIPS_EXTRACT_JS, minLen: 400, must: ['font-mono'] },
  { name: 'M15_SCAN_JS', value: M15_SCAN_JS, minLen: 3000, must: ['path: location.pathname', '__READY_EXPR__', 'clippedN'] },
  { name: 'DESKTOP_SCOPE_JS', value: DESKTOP_SCOPE_JS, minLen: 500, must: ['desktop-only-notice', 'columns', 'anchors'] },
  { name: 'C1A_FACES_JS', value: C1A_FACES_JS, minLen: 300, must: ['querySelectorAll'] },
  // 文档级表达式/选择器（非 eval 脚本，但同属"静默失效比崩溃危险"的一类）
  { name: 'CONTENT_MOUNTED', value: CONTENT_MOUNTED, minLen: 20, must: ["querySelector('main')"] },
  { name: 'V2_DETAIL_PANE_SEL', value: V2_DETAIL_PANE_SEL, minLen: 8, must: ['aria-label'] },
]
// ── 页内表达式常量的加载期自检（收尾；父约定 2）────────────────────────────
// 动机（真实踩坑）：`M15_SCAN_JS` 是模块级**模板字符串**，我在它的注释里误写反引号，字符串被
// 提前截断 —— `typeof M15_SCAN_JS` 从 string 变成 number(NaN)，`page.evaluate(NaN)` 静默失败，
// 判据表现为"扫描面塌了"而不是崩溃。**这类失效比崩溃更危险**：表达式一旦退化成恒真/恒假，
// 断言会安静地空转（本次之前已经栽过两次：F4b/F6 空集空转、`/event/*` 整页从矩阵消失）。
// 故对所有"会被注入页面执行 / 当作选择器"的模块级字符串常量做**一加载就炸**的自检：
//   ① 类型必须是 string（截断/被改成数字会在这里爆）
//   ② 长度不得短于其结构下限（拦"截掉大半"）
//   ③ 必须包含其关键哨兵子串（拦"结构被改掉"）
// 任一不满足 → 抛错并直接指出常量名与判据，绝不进入跑测阶段。
for (const c of PAGE_EXPR_CONSTANTS) {
  if (typeof c.value !== 'string') {
    throw new Error(`[verify-ui 自检] ${c.name} 不是字符串（typeof=${typeof c.value}）——模板字符串被提前截断？检查其内部注释/字符串是否含反引号或未闭合的 \${`)
  }
  if (c.value.length < c.minLen) {
    throw new Error(`[verify-ui 自检] ${c.name} 长度 ${c.value.length} < 下限 ${c.minLen}——疑似被截断`)
  }
  for (const m of c.must) {
    if (!c.value.includes(m)) throw new Error(`[verify-ui 自检] ${c.name} 缺少关键片段 ${JSON.stringify(m)}——表达式结构已变或被截断`)
  }
}
// `/api/state` 水合观测器按 Page 缓存：checkPage 复用同一 tab 测 ~50 次，
// 每次新挂 response 监听会累积泄漏 ⇒ 一页一个观测器、每次导航前 reset()。
const hydrationByPage = new WeakMap()
function hydrationOf(page) {
  let h = hydrationByPage.get(page)
  if (!h) { h = observeStateHydration(page); hydrationByPage.set(page, h) }
  h.reset()
  return h
}

async function checkPage(page, env, pagePath, res) {
  const checks = []
  await cdpTimed(page.setViewport({ width: res[0], height: res[1], deviceScaleFactor: 1, isMobile: false }), `setViewport ${res.join('x')}`)
  const hydration = hydrationOf(page)
  await goto(page, BASE + pagePath)
  // 等 React 挂载 + state fetch + 首屏渲染（每页各自的内容信号）。
  // 就绪判定统一走 `scripts/lib/ready.mjs#waitForLiveReady`（水合 ∧ marker）：
  // 不变式 = 「不得用被测判据自身当就绪条件」——下列 marker 全是页面结构信号
  // （nav / section / h1 / main），与坏图、对比度、字号、溢出四类断言无关。
  const readyExpr = pagePath.startsWith('/terminal/')
    ? `document.querySelector('nav[aria-label="大类"], nav[aria-label="大类（移动端）"], section[aria-label="大宗商品"]') !== null`
    : pagePath === '/'
      ? `document.querySelector('nav[aria-label="大类"], nav[aria-label="大类（移动端）"]') !== null || document.querySelectorAll('a[href^="/story/"]').length > 0`
      : pagePath === '/not-found-xyz'
        ? `document.body && document.body.innerText.length > 10`
        : pagePath === '/map'
          ? CONTENT_MOUNTED // 原 `innerText.length > 30`：壳+同意条 132 字即越过（同款假红）
          : pagePath === '/today'
            ? `document.querySelector('section[aria-label="全站预测"], section[aria-label="今日快讯"]') !== null && (document.querySelectorAll('section[aria-label="今日快讯"] li[data-event-id]').length > 0 || document.querySelectorAll('section[aria-label="全站预测"] li').length > 0 || document.body.innerText.includes('今日无待验证预测') || document.body.innerText.includes('近 48 小时暂无新动态'))`
            : pagePath.startsWith('/event/')
            ? `document.body && (document.querySelector('h1') !== null || document.body.innerText.includes('该动态已不存在'))`
            : pagePath.startsWith('/story/')
              // 专题/个股页**不挂 PageShell**（实测 `main` 不存在、`h1` 在）——通用 marker 会把
              // 它们判成"永不就绪"（本次 run2 实测 8 条超时假红；读数见 B4-probe-story-today.json）。
              // 内容信号 = 页头 h1 已渲染（`锑：供给与出口管制` / `Alligator Energy（AGE.AX）个股动态`）。
              ? `document.querySelector('h1') !== null`
              : CONTENT_MOUNTED // 原 `innerText.length > 100`：被 115 字同意门越过（本次根因）
  // ⚠ 水合门按路由决定（第六/七轮）
  //  · `/` = 专题总览，不挂 NewsProvider（只打 /api/stories/overview）⇒ 不能用 state 水合当门；
  // `/today` `/forecast` `/story/*` = 按页视图（`/api/view/*`），**有意 0 次 `/api/state`**
  //    ⇒ 用 state 水合当门会恒超时（本轮实测 `/today`：marker 已真、state=0、30s 超时）。
  // 其余路由仍保持"水合 ∧ marker"。
  // （R-10，修改书）：`/news` 是**独立入口薄壳**（`news.html` /
  // `src/news-main.tsx`），设计上**不挂 NewsProvider、0 次 `/api/state`**（只打
  // `/api/feed?window=72h`）⇒ 用 state 水合当门会恒超时（终审实测 30s 超时假红）。
  // 它的就绪信号已由 marker（通用 CONTENT_MOUNTED）承担。⚠ 若未来本页改挂 store，删掉本行。
  const isScopedView = pagePath === '/today' || pagePath === '/forecast' || pagePath === '/watchlist' || pagePath === '/about' || pagePath === '/methodology' || pagePath === '/privacy' || pagePath === '/markets' || pagePath === '/map' || pagePath === '/news' || pagePath.startsWith('/story/') || pagePath.startsWith('/event/') || pagePath.startsWith('/terminal/')
  const renderWait = await waitForLiveReady(page, {
    hydration: pagePath === '/' || isScopedView ? null : hydration,
    markers: [{ id: 'route-content', expr: readyExpr, ok: Boolean }],
    timeoutMs: WAIT_MS, intervalMs: 300, label: `page:${pagePath}`,
  })
  const renderMs = renderWait.ready ? renderWait.elapsedMs : -1
  const url = safePageUrl(page) // 导航后实际 URL（Route 断言用；页面刚死也不让读取失败挂整套）

  const dom = await evalIn(page, `(() => {
    const d = document
    const broken = [...d.images].filter((i) => i.complete && i.naturalWidth === 0 && i.src).map((i) => i.src.slice(0, 90))
    const root = d.getElementById('root') || d.body
    return {
      title: d.title,
      rootChildren: root ? root.children.length : 0,
      rootText: root ? root.innerText.slice(0, 400) : '',
      scrollW: d.scrollingElement ? d.scrollingElement.scrollWidth : 0,
      innerW: window.innerWidth,
      broken,
      imgs: d.images.length,
      links: d.links.length,
      navItems: [...d.querySelectorAll('nav a, nav button')].length,
      cards: d.querySelectorAll('a[href^="/story/"]').length,
      h1s: [...d.querySelectorAll('h1')].map((e) => e.innerText.slice(0, 40)),
    }
  })()`)

  const exceptions = env.exceptions
  const consoleErrors = env.logEntries.filter((e) => e.level === 'error')
  // 429 限流豁免（工具维护）：连续导航大量终端页会打爆本地 quotes(80/min)/
  // stock-market(60/min) 限流桶，浏览器把失败请求记成控制台 error——这是测量环境冲突，
  // 非页面缺陷（已证：低频盲测零 429、失败用例其余断言全绿、curl 直测全 200）。
  // 429 降级为 note 不计失败；残余 429 由下方主循环导航降速进一步压减。
  const rateLimitedErrors = consoleErrors.filter((e) => /429/.test(e.text ?? ''))
  const realErrors = consoleErrors.filter((e) => !/429/.test(e.text ?? ''))

  // WCAG 对比度检查：抓"文字与背景近同色看不清"这类肉眼问题（本人无法看图像，靠数字补盲）。
  // 修复：原 childNodes 判定恒空转（详见文件顶部 LEAF_SCAN_HELPERS 注释）。
  // G1：有效 alpha = colorAlpha × Π(祖先 opacity)，半透明底色逐层合成。
  // 原实现只取 color 前 3 通道、effBg 跳过 alpha≤0.5 的层 → opacity-70 / text-ink2/80 / bg-up/10 全漏检。
  // 对比度不沿用字号的 SVG 豁免（原扫描即未跳 SVG，实测各页 SVG 文本 0 命中——不放宽）。
  const contrast = await evalIn(page, `(async () => {
    ${LEAF_SCAN_HELPERS}
    const RULE = ${JSON.stringify(RULE_COLOR_RGB)}
 // 采样稳定性：把有限时长入场动画（fade-up 0.45s / pop-in 0.2s）推到终态，
    // 否则会在动画中途量到 opacity 0.81 这类瞬时值 → 假违规且每次跑结果不同（flake）。
    // 无限动画（跑马灯 ticker-scroll / ring-pulse）finish() 抛 InvalidStateError，catch 跳过。
    let settled = 0
    for (const a of document.getAnimations()) {
      try {
        const d = a.effect && a.effect.getTiming ? a.effect.getTiming().duration : 0
        if (a.playState === 'running' && Number.isFinite(d) && d > 0 && d < 10000) { a.finish(); settled++ }
      } catch { /* 无限动画/不可 finish：保持原状 */ }
    }
    const parseC = (s) => { const p = (s.match(/[\\d.]+/g) ?? []).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 } }
    const fmtC = (c) => 'rgba(' + Math.round(c.r) + ', ' + Math.round(c.g) + ', ' + Math.round(c.b) + ', ' + c.a.toFixed(2) + ')'
    const lum = (c) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
    }
    const ratio = (a, b) => {
      if (a == null || b == null) return null
      const l1 = lum(a), l2 = lum(b)
      const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]
      return (hi + 0.05) / (lo + 0.05)
    }
    const over = (fg, bg) => ({ r: fg.a * fg.r + (1 - fg.a) * bg.r, g: fg.a * fg.g + (1 - fg.a) * bg.g, b: fg.a * fg.b + (1 - fg.a) * bg.b, a: 1 })
    // G1：一次祖先遍历同时收集背景层与 opacity 乘积（自底向上 over 合成到白底）
    const effStyle = (el) => {
      const layers = []
      let op = 1
      let n = el
      while (n && n.nodeType === 1) {
        const cs = getComputedStyle(n)
        const c = parseC(cs.backgroundColor)
        if (c.a > 0) layers.push(c)
        const o = parseFloat(cs.opacity)
        if (!Number.isNaN(o)) op *= o
        n = n.parentElement
      }
      let bg = { r: 255, g: 255, b: 255, a: 1 }
      for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg)
      return { bg, opacity: op }
    }
    const low = []
    let scanned = 0
    let inactive = 0
    for (const el of document.querySelectorAll('body *')) {
      if (!isLeafText(el)) continue
      const t = (el.textContent || '').trim().slice(0, 30)
      if (t.length < 2) continue
      const r = el.getBoundingClientRect()
      if (r.width < 8 || r.height < 8) continue
      const cs = getComputedStyle(el)
      if (!isRendered(el, cs)) continue // visibility:hidden 占位行不测
      // 非活跃控件豁免：WCAG 1.4.3 原文豁免「inactive user interface components」
      // （disabled 按钮/输入框的文字不是可读内容；disabled:opacity-40 是设计意图，非缺陷）
      if (el.closest('[disabled], [aria-disabled="true"]')) { inactive++; continue }
      const fgStr = cs.color
      if (fgStr === RULE) continue // C：rule 只做线（border/decoration），不计文本对比度
      scanned++
      const { bg, opacity } = effStyle(el)
      const fgRaw = parseC(fgStr)
      const fg = over({ r: fgRaw.r, g: fgRaw.g, b: fgRaw.b, a: fgRaw.a * opacity }, bg)
      const c = ratio(fg, bg)
      if (c != null && c < ${CONTRAST_MIN}) low.push({ text: t, ratio: +c.toFixed(2), fg: fmtC(fgRaw), effFg: fmtC(fg), bg: fmtC(bg), op: +opacity.toFixed(2) })
    }
    return { low: low.slice(0, 10), scanned, inactive, settled }
  })()`)

  // 就绪读数（waitForLiveReady 返回 lastError 为字符串、hydration 为 stat() 读数串；
  // 超时时把它们全带出来——定位"载荷慢"还是"渲染坏"靠这两项）。
  const errTail = renderWait.lastError ? `；最后错误：${String(renderWait.lastError).slice(0, 90)}` : ''
  checks.push({ name: '渲染', ok: renderMs >= 0 && dom.rootChildren > 0,
    detail: renderMs < 0
      ? `${Math.round(WAIT_MS / 1000)}s 超时未渲染完成（URL=${url} · ${renderWait.reason} · 轮询 ${renderWait.polls} 次 · ${renderWait.hydration ?? '未挂水合观测'} · 已过断言 ${checks.length} 项）${errTail}`
      : 'root 无子元素',
    note: `首屏 ${renderMs} ms（就绪 ${renderWait.marker ?? '-'}）` })
  const titleJudge = judgeTitle(dom.title, pagePath)
  checks.push({ name: '标题', ok: titleJudge.ok, detail: titleJudge.detail, note: titleJudge.ok ? titleJudge.detail : '' })
  checks.push({ name: '未捕获异常', ok: exceptions.length === 0, detail: `${exceptions.length} 个（${exceptions[0]?.exceptionDetails?.text ?? ''}）`, note: '无' })
  checks.push({
    name: '控制台错误',
    ok: realErrors.length === 0,
    detail: realErrors.slice(0, 3).map((e) => e.text?.slice(0, 80) ?? '?').join(' | '),
    note: rateLimitedErrors.length ? `429 限流 ${rateLimitedErrors.length} 条已豁免（测量环境冲突）` : '无',
  })
  checks.push({ name: '水平溢出', ok: dom.scrollW <= dom.innerW + 1, detail: `scrollWidth ${dom.scrollW} > innerWidth ${dom.innerW}`, note: `scroll ${dom.scrollW}/${dom.innerW}` })
  const imgJudge = judgeBrokenImages(dom.broken, dom.imgs, pagePath)
  // 只对「预期有图」的路由登记扫描面（豁免页 0 图是合法状态，登记会把单页过滤跑误判为空转）
  if (!NO_IMG_PAGES.has(pagePath)) scanFace('图像扫描', dom.imgs)
  checks.push({ name: '坏图', ok: imgJudge.ok, detail: imgJudge.detail, note: imgJudge.ok ? imgJudge.detail : '' })
  scanFace('文本叶扫描·对比度', contrast.scanned)
  checks.push({
    name: '对比度', ok: contrast.low.length === 0 && contrast.scanned > 0,
    detail: `${contrast.low.map((c) => `「${c.text}」${c.ratio}:1 (${c.fg}${c.op !== 1 ? `×op${c.op}` : ''} → ${c.effFg} on ${c.bg})`).join(' | ')}（扫描叶文本 ${contrast.scanned} 个${contrast.scanned === 0 ? '，空转守卫：断言失效' : ''}）`,
    note: `扫描叶文本 ${contrast.scanned} 个全部 ≥4.5:1（含 alpha/opacity 合成；rule 线色与非活跃控件不计${contrast.inactive ? `，跳过非活跃控件文本 ${contrast.inactive} 个` : ''}${contrast.settled ? `，入场动画推至终态 ${contrast.settled} 个` : ''}）`,
  })
  // 字号断言（复核修复 全站化，Round3 字号横扫后扩到全部关键页）
  // 页内可见文字 ≥11px——全站「字号 ≥11px」承诺的程序化防回归。SVG 图内坐标刻度
  // 的 SVG <text>），用 closest('svg') 跳过。横版 CategoryRail chips 与 compact 顶栏
  // 只在 <1024 渲染，标准分辨率覆盖不到——额外过一遍 375px 形态，并顺带查该形态
  // 水平溢出。：判定改叶文本（children）+ 标注档豁免（text-[10px] → 下限 10px）
  // 见文件顶部豁免规则 A/B。
  {
    const smallFonts = await evalIn(page, `(() => {
      ${LEAF_SCAN_HELPERS}
      const bad = []
      let scanned = 0
      for (const el of document.querySelectorAll('body *')) {
        if (!isLeafText(el)) continue
        if (el.closest('svg')) continue // B：SVG 图内坐标刻度/图例豁免
        const r = el.getBoundingClientRect()
        if (r.width < 4 || r.height < 4) continue
        const cs = getComputedStyle(el)
        if (!isRendered(el, cs)) continue // visibility:hidden 占位行不测
        scanned++
        const fs = parseFloat(cs.fontSize)
        const floor = isAnnot(el) ? ${FONT_FLOOR_ANNOT} : ${FONT_FLOOR_BODY}
        if (fs < floor) bad.push({ t: (el.textContent || '').trim().slice(0, 18), fs, floor })
      }
      return { bad: bad.slice(0, 10), scanned }
    })()`)
    scanFace('文本叶扫描·字号', smallFonts.scanned)
    checks.push({
      name: '字号≥11px', ok: smallFonts.bad.length === 0 && smallFonts.scanned > 0,
      detail: `${smallFonts.bad.map((s) => `「${s.t}」${s.fs}px<${s.floor}`).join(' | ')}（扫描叶文本 ${smallFonts.scanned} 个${smallFonts.scanned === 0 ? '，空转守卫：断言失效' : ''}）`,
      note: `扫描叶文本 ${smallFonts.scanned} 个全部达标（正文 ≥${FONT_FLOOR_BODY}px；${ANNOT_CLASS} 标注 ≥${FONT_FLOOR_ANNOT}px；SVG 刻度豁免）`,
    })
    await cdpTimed(page.setViewport({ width: 375, height: 667, deviceScaleFactor: 1, isMobile: false }), 'setViewport 375x667')
    await sleep(700) // 等 useMediaQuery 切窄屏形态（横版 chips / compact 顶栏）重渲染
    const mobile = await evalIn(page, `(() => {
      ${LEAF_SCAN_HELPERS}
      const d = document
      const bad = []
      let scanned = 0
      for (const el of d.querySelectorAll('body *')) {
        if (!isLeafText(el)) continue
        if (el.closest('svg')) continue // B：SVG 图内坐标刻度/图例豁免
        const r = el.getBoundingClientRect()
        if (r.width < 4 || r.height < 4) continue
        const cs = getComputedStyle(el)
        if (!isRendered(el, cs)) continue // visibility:hidden 占位行不测
        scanned++
        const fs = parseFloat(cs.fontSize)
        const floor = isAnnot(el) ? ${FONT_FLOOR_ANNOT} : ${FONT_FLOOR_BODY}
        if (fs < floor) bad.push({ t: (el.textContent || '').trim().slice(0, 18), fs, floor })
      }
      return {
        small: bad.slice(0, 10),
        scanned,
        scrollW: d.scrollingElement ? d.scrollingElement.scrollWidth : 0,
        innerW: window.innerWidth,
 // P2：v2 路由的「详情已渲染」前置取证面——详情列锚点 + 标题回落值。
        detailLabels: [...d.querySelectorAll(${JSON.stringify(V2_DETAIL_PANE_SEL)})].map((e) => e.getAttribute('aria-label')),
        docTitle: d.title,
      }
    })()`)
    scanFace('文本叶扫描·字号@375', mobile.scanned)
    checks.push({
      name: '字号≥11px@375', ok: mobile.small.length === 0 && mobile.scanned > 0,
      detail: `${mobile.small.map((s) => `「${s.t}」${s.fs}px<${s.floor}`).join(' | ')}（扫描叶文本 ${mobile.scanned} 个${mobile.scanned === 0 ? '，空转守卫：断言失效' : ''}）`,
      note: `窄屏扫描叶文本 ${mobile.scanned} 个全部达标（正文 ≥${FONT_FLOOR_BODY}px；${ANNOT_CLASS} 标注 ≥${FONT_FLOOR_ANNOT}px；SVG 刻度豁免）`,
    })
    // 前置：**只有 v2 终端路由**需要它——375 页宽由详情面板渲染完成度决定
    // 详情缺席时页面自然不溢出 → 会给出一档「假绿」（S4 体检 @1280×800 实测：标题「hk · Blue Line」、
    // 375 溢出 375/375 判绿）。前置不满足即**判失败**（宁可假红不可假绿），不再让「被测对象没长出来」拿绿。
    const v2Detail = V2_ROUTE_RE.test(pagePath)
      ? judgeV2DetailRendered({
        route: pagePath,
        labels: mobile.detailLabels,
        title: mobile.docTitle,
        category: pagePath.split('/')[3] ?? '',
      })
      : null
    const overflowOk = mobile.scrollW <= mobile.innerW + 1
    checks.push({
      name: '375px 水平溢出',
      ok: overflowOk && (!v2Detail || v2Detail.ok),
      detail: overflowOk && v2Detail && !v2Detail.ok
        ? `本档 375 无溢出（${mobile.scrollW}/${mobile.innerW}）但**详情未渲染完**——结论不可信，判失败（见下条前置）`
        : `scrollWidth ${mobile.scrollW} > innerWidth ${mobile.innerW}`,
      note: `scroll ${mobile.scrollW}/${mobile.innerW}`,
    })
    if (v2Detail && !v2Detail.ok) {
      // 前置失败单独成条：375 判定的**可信性**问题要看得见（否则只看到「溢出绿」，
      // 读不出「这一档根本没渲染详情」——这正是 要堵的假绿形态）。
      checks.push({
        name: '375 详情已渲染(v2 前置)',
        ok: false,
        detail: `${v2Detail.detail}——本档 375 结论不可信（未渲染完即判失败，宁可假红不可假绿；本档 375 溢出实测 ${mobile.scrollW}/${mobile.innerW}）`,
        note: `详情列标签 ${v2Detail.labels.length ? v2Detail.labels.join(' / ') : '（无）'} · document.title「${mobile.docTitle}」`,
      })
    }
    await cdpTimed(page.setViewport({ width: res[0], height: res[1], deviceScaleFactor: 1, isMobile: false }), `setViewport ${res.join('x')}`)
    await sleep(300) // 还原后等宽屏形态重渲染，避免影响同页后续检查
  }
  if (pagePath === '/') {
    // 叙事表首页停用后 / 重定向四栏终端：断言改为终端语义（大类导航 + 个股列表行）
    checks.push({ name: '终端导航', ok: dom.navItems >= 3, detail: `导航项仅 ${dom.navItems}`, note: `${dom.navItems} 个导航项` })
  }
  if (pagePath.startsWith('/story/')) {
    checks.push({ name: '专题页内容', ok: dom.rootText.length > 100, detail: `页面文本仅 ${dom.rootText.length} 字（可能空白）`, note: `${dom.rootText.length} 字` })
  }
  if (pagePath.startsWith('/event/')) {
    checks.push({ name: '事件页内容', ok: dom.rootText.length > 100 && dom.h1s.length > 0, detail: `页面文本仅 ${dom.rootText.length} 字 / h1 ${dom.h1s.length} 个`, note: `${dom.rootText.length} 字` })
  }
  if (pagePath === '/not-found-xyz') {
    checks.push({ name: '404 兜底', ok: /404|not found|不存在/i.test(dom.rootText + dom.title), detail: 'NotFound 页未呈现', note: '404 正常' })
  }
  // /stock/:id 别名会 302 式重定向到 /terminal/.../stock/TICKER——豁免路由断言（别名兼容是设计意图）
  checks.push({ name: '路由', ok: pagePath.startsWith('/stock/') || url.includes(pagePath === '/' ? BASE : pagePath), detail: `实际 URL ${url}`, note: url.replace(BASE, '') })
  return checks
}

//   半渲染态当结论（少的那 ~100 叶正是预测块，裁剪也就跟着消失）。取最大叶数态 = 取内容最全态。
// M15 就绪判据（第三轮强化，约定 3）
//   缺陷：原判据只要求「签名两次相同 + 叶数达水位 + 静默」，等价于「不再变化」。
//   它抓不到两类假红/假绿：
//     · **还在长**的尾巴：`/v2/markets` 1280 档实测有 1276（中间态）与 1280（终态）两值——
//       两轮签名相同就放行，于是水位差 2 叶的误判由此而来；
//     · **停在早期稳定态**：`/` 曾稳定在 46 叶（组合卡先渲染、四段后到），"变化"为零，
//       任何"不再增长"型判据都无法识别 ⇒ 必须靠**该路由自己的结构锚点**（readyExpr）。
//   现判据 = 水合 + 叶数+正文长度连续 STABLE_ROUNDS 轮完全不变 + 水位 + 静默 + 路由就绪位。
//   ⚠ 不是"加长超时"：tries/floorMs 未变，变的是"何时算稳定"。
const M15_STABLE_ROUNDS = 3
async function waitStableScan(page, pendingCount, floor, { floorMs = 3000, gapMs = 1200, tries = 14, quietMs = 1200, readyExpr = '' } = {}) {
  const t0 = Date.now()
  const scanJs = readyExpr
    ? M15_SCAN_JS.replace('/*__READY_EXPR__*/true', `Boolean(${readyExpr})`)
    : M15_SCAN_JS
  let prevSig = null
  let sameN = 0
  let best = null
  let bestN = -1
  let lastSig = ''
  let lastN = 0
  let quietSince = Date.now()
  for (let i = 0; i < tries; i++) {
    if (pendingCount() > 0) quietSince = Date.now()
    const scan = await evalIn(page, scanJs, 30_000)
    // 稳定签名 = 叶数 + 正文长度 + 裁剪/可达/剔除计数（内容与判定面都不得再动）
    const sig = `${scan.scanned}|${scan.textLen}|${scan.clippedN}|${scan.reachableN}|${scan.skippedAnim}`
    sameN = prevSig === sig ? sameN + 1 : 1
    lastSig = sig
    lastN = scan.scanned
    if (!scan.suspense && scan.scanned > bestN) { best = scan; bestN = scan.scanned }
    const ready = sameN >= M15_STABLE_ROUNDS && !scan.suspense && scan.scanned >= floor
      && scan.ready !== false
      && Date.now() - t0 >= floorMs && Date.now() - quietSince >= quietMs
    if (ready) return { stable: true, scan: best ?? scan, ms: Date.now() - t0, sig, maxN: bestN, lastN, rounds: sameN }
    prevSig = sig
    await sleep(gapMs)
  }
  // 未就绪时把「卡在哪一条」带出去，供 detail 直读（水位未达 / 就绪位未成立 / 仍在变化）
  return {
    stable: false, scan: best, ms: -1, sig: lastSig, maxN: bestN, lastN, inflight: pendingCount(),
    rounds: sameN, roundsNeeded: M15_STABLE_ROUNDS,
    levelOk: Boolean(best && best.scanned >= floor),
    readyBitOk: best ? best.ready !== false : false,
  }
}

// M15 路由加载：每路由**整页 goto**（不做 SPA 导航）。实测踩坑：用
// `history.pushState + popstate` 做 SPA 导航时，react-router 的路由切换落后于 URL 一步
// （URL 先变、渲染后到），首屏采样因此测到**上一个路由的页面**——整页数字错位（about 报
// /forecast 的 4951 叶、版式债页报 /v2/markets 的 0 裁剪 → 「债在收缩」假绿）。
// 教训：测量对象的身份必须由导航本身保证，不能靠「等到稳定」（错页也是稳定的）。
// 代价是 dev 环境每路由重拉一次模块图（约 3–10s），换来的是「测的就是这一页」。
// 另一道保险见下方路由身份守卫（path 比对）。
async function checkM15Clipping(browser, state) {
  const checks = []
  // 闸门到期强制（纯函数判定，负控同源）
  const dl = judgeM15GateDeadline(M15_GATE, M15_GATE_OFF_UNTIL)
  if (!dl.ok) checks.push({ name: 'M15 闸门到期', ok: false, res: '汇总', page: '/ (M15 闸门)', detail: dl.detail })
  // 事件详情页样本 id：后 state 无 events，改从页面同源口 /api/feed 取（与 main 的
  // PAGES 同口径）。取不到 ⇒ 该条不进路由面 ⇒ 覆盖度元断言（对应形态水位：full 16 / macro 8）
  // 复报，不静默。
  let feedEventId = ''
  try {
    const fr = await fetch(`${BASE}/api/feed?limit=1`, { signal: AbortSignal.timeout(30_000) })
    if (fr.ok) feedEventId = (await fr.json()).items?.[0]?.event?.id ?? ''
  } catch { /* 网络失败：留空，由覆盖度元断言复报 */ }
  // 形态分流（T5）：macro 用 macro 路由表（软下线路由不测，见 macroM15Routes
  // 注释），full 用原 16 页表——两套表独立，macro 适配不放宽 full 判据。
  const routes = MACRO_UI ? macroM15Routes(state, feedEventId) : m15Routes(state, feedEventId)
  const covered = []
  const failed = []
  const tab = await cdpTimed(browser.newPage(), 'newPage')
  // 就绪判据之二：网络静默（在途请求数）。SSE（eventsource）与 WebSocket（vite HMR，
  // 永不 finish）不计——否则永不静默；另对超过 10s 仍在途的请求按时效剔除（长连接兜底）。
  const pending = new Map()
  const track = (r) => { if (!['eventsource', 'websocket'].includes(r.resourceType())) pending.set(r, Date.now()) }
  const untrack = (r) => { pending.delete(r) }
  const pendingCount = () => { const now = Date.now(); for (const [r, ts] of pending) if (now - ts > 10_000) pending.delete(r); return pending.size }
  tab.on('request', track)
  tab.on('requestfinished', untrack)
  tab.on('requestfailed', untrack)
  try {
    for (const entry of routes) {
      const route = entry.route
      const floor = entry.floor ?? Math.round((entry.base ?? 0) * M15_SCAN_FLOOR_RATIO)
      const debt = entry.debt ?? null
      // 就绪判据（或如实失败）——每条路由两档各测一次；1280 换档后 React 树同源，稳定更快
      let out375 = null
      let out1280 = null
      let settle375 = -1
      let settle1280 = -1
      let why = ''
      // 每路由最多试 2 次（首次失败多为环境型抖动：并发 verify-ui 抢占 dev server、8MB /api/state
      // 慢达 —— 实测 /watchlist 首轮 30s 未稳定、/event 只渲 1 叶）。两次都失败才判失败，如实报。
      for (let attempt = 0; attempt < 2 && !(out375 && out1280); attempt++) {
        if (attempt > 0) { await sleep(1500); why = '' }
      for (const [w, h] of [[375, 667], [1280, 800]]) {
        await cdpTimed(tab.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: false }), `setViewport ${w}x${h}`)
        if (w === 375) await goto(tab, BASE + route) // 整页加载（挂载应用 + 拉本路由模块图）
        const settled = await waitStableScan(tab, pendingCount, floor,
          { readyExpr: entry.readyExpr ?? '', tries: entry.tries ?? 14, ...(w === 375 ? {} : { floorMs: 1200, gapMs: 900 }) })
          .catch((e) => ({ stable: false, scan: null, ms: -1, sig: String(e?.message ?? e).slice(0, 80), maxN: -1, lastN: 0 }))
        const scan = settled.scan
        // 路由身份守卫（防「测到上一页」这类整页假绿/假红——SCAN 自带 pathname）。
        // 别名放行：`/` → LandingRedirect、`/terminal/<类别>` → 该类别首只个股页（应用自身行为，
        // checkPage 的「路由」断言同为 includes 口径），故允许路径以本路由为前缀。
        // 导航 8→5：`/` 已改为**专题总览**（就地渲染，不再必然重定向到 /terminal*）⇒
        // 放行两种合法形态：旧的重定向（terminal…）与新的就地渲染（path 恰为 `/`）。
        if (scan && !(route === '/' ? (scan.path === '/' || scan.path.startsWith('/terminal')) : (scan.path === route || scan.path.startsWith(`${route}/`)))) {
          why = `测量对象错位：URL=${scan.path} ≠ 本路由 ${route}（未达可信条件，判失败）`
          break
        }
        if (!settled.stable) {
          // 未达可信条件：区分「叶数未达水位（渲染不完整）」与「超时未稳定（环境型）」——
          // 前者**判失败**（宁可假红不可假绿），后者走既有环境型重建重验。
          const fl = scan ? judgeM15ScanFloor(scan.scanned, floor, entry.base) : null
          // 把「卡在哪一条」写清楚（约定 3 要求：就绪位不成立必须可诊断，不能含混成"超时"）
          const whyBits = []
          if (fl && !fl.ok) whyBits.push(fl.detail)
          if (!settled.readyBitOk) whyBits.push(`页内就绪位未成立（readyExpr=${entry.readyExpr ? '已配置' : '未配置'}）`)
          if (settled.rounds < (settled.roundsNeeded ?? 0)) whyBits.push(`内容仍在变化：连续稳定 ${settled.rounds}/${settled.roundsNeeded} 轮（叶数+正文长度需连续不变）`)
          if (settled.inflight) whyBits.push(`在途请求 ${settled.inflight}`)
          why = whyBits.length
            ? `${whyBits.join(' · ')}——末次签名 ${settled.sig}`
            : `${Math.round(WAIT_MS / 1000)}s 超时未渲染（M15 扫描面未稳定，末次签名 ${settled.sig}）`
          break
        }
        scanFace(`M15 裁剪扫描·${w}`, scan.scanned)
        if (w === 375) { out375 = scan; settle375 = settled.ms } else { out1280 = scan; settle1280 = settled.ms }
      }
      }
      if (!out375 || !out1280) {
        failed.push({ route, why: why || '扫描未完成' })
        checks.push({ name: `M15 裁剪(${route})`, ok: false, res: '375+1280', page: `/ (M15 ${route})`, detail: `${why || '扫描未完成'}——本页未纳入本次覆盖，覆盖度元断言会复报` })
        continue
      }
      covered.push(route) // 覆盖 = 真扫到了（与判定通过与否无关：有裁剪的页也在断言面内）
      const v = entry.desktopOnly
        ? judgeM15DesktopOnlyRoute({ clipped375: out375.clippedN, scanned375: out375.scanned, clipped1280: out1280.clippedN, scanned1280: out1280.scanned, floor, scope: entry.desktopOnly })
        : debt
          ? judgeM15Debt({ clipped375: out375.clippedN, clipped1280: out1280.clippedN, debt })
          : judgeM15Clipping({ clipped375: out375.clippedN, scanned375: out375.scanned, clipped1280: out1280.clippedN, scanned1280: out1280.scanned, gate: M15_GATE })
      // warn（⚠ 不解失败）：① 桌面专属路由 <1024 有裁切 = 已被范围声明豁免，但计数必须可见
      // ② report-only 期有裁切。两种都是"记在案上"的读数，不是通过。
      const warn = entry.desktopOnly
        ? out375.clippedN > 0
        : debt ? out375.clippedN > 0 : (!M15_GATE && (out375.clippedN + out1280.clippedN > 0))
      const ex = [...(out375.clipped ?? []), ...(out1280.clipped ?? [])].slice(0, 4)
        .map((c) => `「${c.t}」x=${c.x} ${c.edge}溢 ${c.over}px${c.inSvg ? '[SVG]' : ''}（根因 ${c.cause} 宽 ${c.causeW}）`).join(' | ')
      const causes = out375.causes.length
        ? `根因容器：${out375.causes.map((x) => `${x.n} 处 ← ${x.k}（最大越界 ${x.over}px）`).join(' · ')}`
        : ''
      checks.push({
        name: entry.desktopOnly ? `M15 桌面专属范围(${route})` : debt ? `M15 版式债(${route})` : `M15 裁剪(${route})`,
        ok: v.ok, warn, res: '375+1280', page: `/ (M15 ${route})`,
        detail: v.ok ? v.detail : `${v.detail}${ex ? `；样例：${ex}` : ''}${causes ? `；${causes}` : ''}`,
        note: (v.ok ? `${v.note ?? ''}${v.note ? ' · ' : ''}` : '')
          + `叶数自检 375 ${out375.scanned} ≥ 水位 ${floor} · 1280 ${out1280.scanned}（稳定 ${settle375}/${settle1280}ms；剔动画 ${out375.skippedAnim}/${out1280.skippedAnim}；可滑记注记 ${out375.reachableN}/${out1280.reachableN}`
          // 豁免必须可见（不得静默吞掉）：把 svg 视口边界的图内刻度裁切条数显式打出来
          + `${(out375.svgClipped ?? 0) + (out1280.svgClipped ?? 0) > 0 ? `；SVG 图内刻度豁免 ${out375.svgClipped}/${out1280.svgClipped} 处（裁切者=svg 自身，对象=图内 text）` : ''}）`,
      })
    }
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  // M15 覆盖度元断言（D 段，对齐 :236 扫描面健康）：覆盖页数 ≥ 水位且只增不减 ·
  // 暗角两类分别计数（not-yet-scanned 只减不增 / known-layout-debt 须三件套齐备+预算冻结+到期）·
  // 本次未覆盖页显式列出 · 未纳入页永远显式打印（不静默跳过）。
  // M15 覆盖度元断言须同时管四类：硬闸页（covered/水位）· 版式债（路由表 debt + 暗角清单里的同类）· 暗角 ·
  // 范围声明（桌面专属 —— 不计缺陷但必须打印声明日期/依据/豁免面，声明不合法即失败）。
  const routeDebts = routes.filter((r) => r.debt).map((r) => ({ ...r.debt, route: r.route }))
  const routeScopes = routes.filter((r) => r.desktopOnly).map((r) => ({ route: r.route, scope: r.desktopOnly }))
  const cov = judgeM15Coverage(covered, failed, [...M15_DARK_CORNERS, ...routeDebts], routeScopes, m15CoverageBaseline(MACRO_UI))
  checks.push({ name: 'M15 覆盖度（元断言）', ok: cov.ok, res: '汇总', page: '/ (M15 覆盖度)', detail: cov.detail, note: cov.note })
  return checks
}

// ── v2 终端「桌面专属」判据（约定；独立成块）────────────────────────────────
// 为什么独立成块而不是塞进 M15：M15 的量具是「叶文本裁切」，它回答"有没有被裁"；本块回答的是
//   **另一种事实**——"这页是不是桌面专属、窄屏有没有把这件事说出来"。两件事的量具不同，
//   合成一条会重演本仓踩过的坑（一条断言两个语义 ⇒ 失败时读不出到底哪件事坏了）。
// 断言面（同一份 DESKTOP_ONLY_SCOPE 判定，页面侧读数由 DESKTOP_SCOPE_JS 提供）：
//   ① <1024（375/1023 两档）：`[data-block="desktop-only-notice"]` 在场 + 已渲染 + 文本说明「桌面」
//      + 至少一个指向 `/news` 的链接（**这就是"桌面专属"本身的可红判据**：notice 丢了/被藏了/
//      链接没了 → 红）；同时四栏必须仍在（每列宽度 > 0）——提示块不得以隐藏四栏为代价。
//   ② ≥1024（1024/1280 两档）：提示块**不得渲染**（display:none 或 0 尺寸）——桌面端零差异。
// 两个入口 URL 都测：`/v2/terminal/:category` 与 `/v2/terminal/:category/stock/:ticker`。
//   ⚠ 前者在无 ticker 时会 replace 到后者（V2TerminalFull.tsx:150-154 既有行为）⇒ 判据同时记录
//   「实际落在哪个 path」，绝不因为地址被改写就静默少判一个入口。
// 就绪判据：`waitForLiveReady`（纪律：不写固定 sleep），marker 与判据**解耦**——等"四栏骨架已渲染"
//   （rail + 列表 + 概览 section），再让 judge 去查提示块。不得拿提示块自身当就绪条件：
//   否则 notice 一丢，判据会以"没就绪"自我豁免（ready.mjs 规则①）。
//   本块**不传 hydration**：v2 路由取数走 `/api/v2/*`，**不拉 `/api/state`**（首屏预算设计），
//   拿 `observeStateHydration` 当必过前置会让这两条路由结构性永不就绪（实测 45s 超时 0 次响应）。
const DESKTOP_ONLY_ROUTE_SAMPLES = () => ['/v2/terminal/hk', `/v2/terminal/hk/stock/${M15_V2_STOCK_SAMPLE}`]

async function checkDesktopOnlyScope(browser) {
  const checks = []
  // ── macro 形态适配（T5）──────────────────────────────────────
  // macro 下依赖「个股/价格样本」或已软下线路由（terminal/*、/portfolio/virtual、/v2/terminal/*）
  // 的判定面不存在。按记 PASS+note、**不判红**
  // full 模式不进入本分支 ⇒ 原判据逐字不变（未放宽）。macro 下本块 **未实测**（无判定面）。
  if (MACRO_UI) {
    return [{
      name: 'v2 桌面专属·macro 形态不适用',
      ok: true,
      res: 'n/a',
      page: '/v2/terminal (桌面专属)',
      detail: 'macro 形态下 /v2/terminal/* 已整条软下线（src/App.tsx pageOrOff → `/`）——「桌面专属」范围声明作用于该路由面，判定面不存在',
      note: 'macro 形态不适用（个股/价格样本已下线）；full 模式仍按原判据（未放宽）',
    }]
  }
  const scope = DESKTOP_ONLY_SCOPE
  const tab = await cdpTimed(browser.newPage(), 'newPage')
  // 扫描面登记（元断言纪律）：本块断言的**样本数**必须可见——注册一个 face 并喂实测列数，
  // 否则 `--only=desktop` 单跑时「扫描面健康（元断言）」会因"未注册任何扫描面"报空转（红）。
  const read = async () => {
    const m = await evalIn(tab, DESKTOP_SCOPE_JS, 20_000)
    scanFace('v2 桌面专属（提示+四栏读数）', Array.isArray(m?.columns) ? m.columns.length : 0)
    return m
  }
  // 换档就绪 = 视口宽度确实已变（Emulation 已生效）。这是**前置事实**，与被测判据无关。
  const resizeTo = async (w, h) => {
    await cdpTimed(tab.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: false }), `setViewport ${w}x${h}`)
    const r = await waitForLiveReady(tab, {
      timeoutMs: 10_000, intervalMs: 50, label: `v2 桌面专属 resize ${w}`,
      markers: [{ id: 'viewport', expr: `window.innerWidth === ${w}` }],
    })
    return r.ready
  }
  const pack = (j, extra) => (j.ok ? '' : `｜实测 ${JSON.stringify(extra)}`)
  try {
    for (const route of DESKTOP_ONLY_ROUTE_SAMPLES()) {
      // 375：整页 goto —— 测量对象的身份由导航本身保证（同 M15 的踩坑注记：SPA 导航会测到上一页）
      const okResize = await resizeTo(375, 667)
      await goto(tab, BASE + route)
      const ready = await waitForLiveReady(tab, {
        timeoutMs: 45_000,
        label: `v2 桌面专属 ${route}`,
        markers: [
          // 单个 marker 内用 AND 表达「骨架 + 详情都已渲染」：waitForLiveReady 的候选之间是 **any**
          // 语义（任一成立即就绪），拆成两条会让"只渲出前两列"就放行——四栏判据必须等到详情列在场。
          { id: 'four-cols', expr: `!!document.querySelector('nav[aria-label="大类"]') && !!document.querySelector('section[aria-label="个股列表"]') && !!document.querySelector('section[aria-label$="概览"]')` },
        ],
      })
      if (!ready.ready || !okResize) {
        checks.push({
          name: `v2 桌面专属·前置(${route})`, ok: false, res: '375x667', page: `/v2/terminal (桌面专属 ${route})`,
          detail: `就绪超时（${ready.elapsedMs}ms，视口换档 ${okResize ? 'ok' : '失败'}）：四栏骨架未渲染（shell/detail marker 未成立）——本入口未纳入判定，**不得据此判绿**（本次未覆盖会由覆盖度元断言复报）；marker 读数 ${JSON.stringify(ready.values ?? {})}`,
        })
        continue
      }
      const a375 = await read()
      const j375 = judgeDesktopOnlyScope({ scope, width: a375.width, notice: a375.notice, columns: a375.columns })
      checks.push({
        name: `v2 桌面专属(<1024 提示)@375(${route})`, ok: j375.ok, res: '375x667', page: `/v2/terminal (桌面专属 ${route})`,
        detail: j375.detail + pack(j375, { path: a375.path, cols: a375.columns, notice: a375.notice }),
        note: `入口 ${route} → 实际落在 ${a375.path}${a375.path !== route ? '（无 ticker 时应用自身 replace 到个股页，既有行为）' : ''} · 断点 ${scope.breakpoint}`,
      })
      // 断点两侧（同页换档，不重载）：1023 必须"窄屏"（有提示）、1024 必须"桌面档"（无提示）
      const ok1023 = await resizeTo(1023, 667)
      const a1023 = ok1023 ? await read() : null
      const j1023 = a1023 ? judgeDesktopOnlyScope({ scope, width: a1023.width, notice: a1023.notice, columns: a1023.columns }) : { ok: false, detail: '视口换到 1023 失败' }
      const ok1024 = await resizeTo(1024, 667)
      const a1024 = ok1024 ? await read() : null
      const j1024 = a1024 ? judgeDesktopOnlyScope({ scope, width: a1024.width, notice: a1024.notice, columns: a1024.columns }) : { ok: false, detail: '视口换到 1024 失败' }
      checks.push({
        name: `v2 桌面专属(断点 1023/1024)(${route})`, ok: j1023.ok && j1024.ok, res: '1023x667+1024x667', page: `/v2/terminal (桌面专属 ${route})`,
        detail: `1023：${j1023.detail}${pack(j1023, { w: a1023?.width, notice: a1023?.notice })} ｜ 1024：${j1024.detail}${pack(j1024, { w: a1024?.width, notice: a1024?.notice })}`,
        note: `断点语义与 Tailwind \`lg\` 同源（min-width:1024）⇒ <1024 提示在场、≥1024 不渲染；与 DESIGN-VISION「≤1024」的**断点口径**一致`,
      })
      // ≥1024（1280）：提示块不得渲染 —— 桌面端零差异
      const ok1280 = await resizeTo(1280, 800)
      const a1280 = ok1280 ? await read() : null
      const j1280 = a1280 ? judgeDesktopOnlyScope({ scope, width: a1280.width, notice: a1280.notice, columns: a1280.columns }) : { ok: false, detail: '视口换到 1280 失败' }
      checks.push({
        name: `v2 桌面专属(桌面零差异)@1280(${route})`, ok: j1280.ok, res: '1280x800', page: `/v2/terminal (桌面专属 ${route})`,
        detail: j1280.detail + pack(j1280, { cols: a1280?.columns, notice: a1280?.notice }),
        note: `提示块 ${a1280?.notice?.present ? `在场但 ${a1280?.notice?.display || '?'}/0 尺寸（不占任何像素）` : '缺席（DOM 里没有；<1024 那条会判红）'} · 四栏 ${a1280?.columns?.length ?? 0} 列几何 ${(a1280?.columns ?? []).map((c) => c.w).join('/')}px`,
      })
    }
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  return checks
}

// C1-a 块（数值真源机检）：两处载体各跑一次，375×667 与 1280×800 各一档。
// 载体①的可（常驻 ∪ 可达）；载体②走 title 面。
// ⚠ 与 M14 的分工写死在这里，防日后被并成一条：M14 判「口径词有没有落在可见面」，
// 本块判「标出来的**数**对不对」——旋钮改了而文案没改时，M14 照绿（词还在），只有本块会红。
// ── 标题一致性（第六轮；补 /story 与 /event 的 title 判据）───────────────
// 缺口：`judgeTitle` 只判「非空 + 应设标题的路由不得停在裸壳默认值」，而
//   `TITLE_EXPECT_SPECIFIC = /^\/(terminal\/.*)?$/` **只覆盖 `/` 与 `/terminal/*`**
//   ⇒ `/story/*` 与 `/event/*` 完全没有标题判据（两页的 `document.title` 直到 264a5c1 才补上）。
// 口径：SPA 的 `document.title` 必须与**预渲染产物**
//   `dist/prerendered/<file>` 里的 `<title>` **逐字相同**——产物是爬虫/社交媒体看到的那个标题，
//   二者分叉就是「同一页面两套标题」。另加两条行为断言：切专题 title 随之变化、回首页不残留。
// 跳过语义：该路由**没有产物** ⇒ `skip:true`（⏭，不计用例/失败）并写明原因；
//   **清单整体缺失/不可解析 ⇒ 判红**（不可判定 ≠ 通过）。
async function checkTitlesConsistency(browser, state) {
  const checks = []
  const MANIFEST = join(__dirname, '../dist/prerendered/manifest.json')
  if (!existsSync(MANIFEST)) {
    checks.push({ name: '标题一致性·前置', ok: false, detail: `预渲染清单不存在（dist/prerendered/manifest.json）——无法与产物比对标题（先跑 npm run prerender）；按失败计，不静默跳过` })
    return checks
  }
  let entries = []
  try {
    const m = JSON.parse(readFileSync(MANIFEST, 'utf8'))
    entries = Array.isArray(m.pages) ? m.pages : Array.isArray(m) ? m : []
  } catch (err) {
    checks.push({ name: '标题一致性·前置', ok: false, detail: `预渲染清单解析失败：${err?.message ?? err}` })
    return checks
  }
  const byRoute = new Map(entries.filter((e) => e && e.route && e.file).map((e) => [String(e.route), e]))
  const artifactTitle = (entry) => {
    try {
      const html = readFileSync(join(__dirname, '../dist/prerendered', String(entry.file)), 'utf8')
      const m = html.match(/<title>([^<]*)<\/title>/)
      return m ? m[1].trim() : ''
    } catch { return '' }
  }
  const storyRoutes = [...byRoute.keys()].filter((r) => /^\/story\//.test(r))
  const eventRoutes = [...byRoute.keys()].filter((r) => /^\/event\//.test(r))
  const tab = await cdpTimed(browser.newPage(), 'newPage')
  const hydration = observeStateHydration(tab)
  // 取一次标题：就绪 marker = 页面已有非空 h1（**不是** title 本身，避免自我豁免），再读 document.title
  // marker 按路由给（自证发现）：`/story`·`/event` 有 h1；首页 `/` 没有 h1
  // （它是终端 home 态，结构锚点是决策行）——用 h1 当首页 marker 会 25s 超时。
  const markerOf = (route) => (/^\/story\/|^\/event\//.test(route)
    ? { id: 'h1', expr: `Boolean(document.querySelector('h1') && (document.querySelector('h1').textContent || '').trim())`, ok: Boolean }
    : { id: 'story-index', expr: `document.querySelectorAll('a[href^="/story/"]').length > 0`, ok: Boolean })
  // ⚠ 水合门按路由决定（实测）：`/` 自导航 8→5 起是**专题总览**，`src/App.tsx` 该分支
  // **不挂 NewsProvider**（`StoryIndexPage` 只打 `/api/stories/overview`，源码注释明写"不依赖
  // `/api/state`"）⇒ 用 state 水合当门会**恒超时**（实测 hydration `state=0次/首-ms`）。
  // 故 `/` 只用结构 marker（专题卡片已渲染 = 数据已到），story/event 仍保留「水合 ∧ marker」。
  const readTitle = async (route, label) => {
    hydration.reset()
    await goto(tab, BASE + route)
    // story/event/home 全部走按页视图（api/view/*），**有意 0 次 state**
    // 继续用 state 水合当门会恒 25s 超时（本轮实测 5 条 T-title 假红）。
    const useStateHydration = false
    const ready = await waitForLiveReady(tab, {
      hydration: useStateHydration ? hydration : null,
      markers: [markerOf(route)],
      timeoutMs: 25_000, intervalMs: 250, label,
    })
    if (!ready.ready) return { ok: false, why: `就绪超时 ${ready.elapsedMs}ms（${ready.reason} · 轮询 ${ready.polls}）`, title: '' }
    return { ok: true, title: String(await evalIn(tab, 'document.title')).trim() }
  }
  try {
    // T1 / T2：SPA 标题 ≡ 产物 <title>（逐字）
    for (const [tag, routes] of [['/story', storyRoutes], ['/event', eventRoutes]]) {
      const name = `T-title ${tag} 标题≡产物`
      if (!routes.length) {
        checks.push({ name, ok: true, skip: true, detail: `跳过（不计通过）：预渲染清单里没有 ${tag}/* 产物——产物不存在 ≠ 标题正确；补 prerender 后本判据自动生效` })
        continue
      }
      const route = routes[0]
      const entry = byRoute.get(route)
      const exp = artifactTitle(entry)
      if (!exp) {
        checks.push({ name, ok: false, detail: `产物 ${entry.file} 里读不到 <title>（文件缺失或空标题）——不可判定，按失败计` })
        continue
      }
      const got = await readTitle(route, `title${tag}`)
      if (!got.ok) { checks.push({ name, ok: false, detail: `${route}：${got.why}` }); continue }
      checks.push({
        name, ok: got.title === exp,
        detail: got.title === exp
          ? `${route} · 「${got.title.slice(0, 46)}」≡ 产物 ${entry.file}`
          : `${route}：SPA「${got.title.slice(0, 60)}」≠ 产物「${exp.slice(0, 60)}」（${entry.file}）`,
      })
    }
    // T3：切换专题后标题必须随之变化（用两个不同 story 路由）
    const twoStories = storyRoutes.slice(0, 2)
    if (twoStories.length < 2) {
      checks.push({ name: 'T-title 切换专题标题随之变化', ok: true, skip: true, detail: `跳过（不计通过）：预渲染清单里 story 产物不足 2 条（实际 ${twoStories.length}），无法验证"切换后变化"` })
    } else {
      const a = await readTitle(twoStories[0], 'titleStoryA')
      const b = await readTitle(twoStories[1], 'titleStoryB')
      const expA = artifactTitle(byRoute.get(twoStories[0]))
      const expB = artifactTitle(byRoute.get(twoStories[1]))
      const ok = a.ok && b.ok && a.title === expA && b.title === expB && a.title !== b.title
      checks.push({
        name: 'T-title 切换专题标题随之变化', ok,
        detail: ok
          ? `${twoStories[0]} →「${a.title.slice(0, 30)}」；${twoStories[1]} →「${b.title.slice(0, 30)}」（两条互不相同且各自 ≡ 产物）`
          : `A=${JSON.stringify(a.title.slice(0, 40))}（${a.ok ? 'ok' : a.why}）· B=${JSON.stringify(b.title.slice(0, 40))}（${b.ok ? 'ok' : b.why}）· 期望 A「${expA.slice(0, 30)}」B「${expB.slice(0, 30)}」`,
      })
    }
    // T4：回首页标题不得残留上一个专题（cleanup 必须回站名/首页标题）
    if (!twoStories.length) {
      checks.push({ name: 'T-title 回首页不残留', ok: true, skip: true, detail: '跳过（不计通过）：无 story 产物样本' })
    } else {
      const src = twoStories[0]
      const expSrc = artifactTitle(byRoute.get(src)).replace(/ · Blue Line$/, '')
      const from = await readTitle(src, 'titleStoryBack')
      const home = await readTitle('/', 'titleHome')
      const leaked = expSrc && home.ok && home.title.includes(expSrc)
      // 空转守卫（第六轮自证发现）：若源页标题**根本没生效**（停在裸壳 TITLE_FALLBACK）
      // "回首页不残留"会**因为没什么可残留而恒绿**——那是空转，不是通过。故先要求源页标题已生效。
      const fromHasTitle = from.ok && from.title !== TITLE_FALLBACK
      const ok = fromHasTitle && home.ok && home.title.length > 0 && !leaked && home.title !== from.title
      checks.push({
        name: 'T-title 回首页不残留', ok,
        detail: ok
          ? `${src} →「${from.title.slice(0, 30)}」；回 / →「${home.title.slice(0, 30)}」（不含上一专题标题、且互不相同）`
          : `专题页=${JSON.stringify(from.title.slice(0, 40))}（${from.ok ? 'ok' : from.why} · 标题已生效=${fromHasTitle}）· 首页=${JSON.stringify(home.title.slice(0, 40))}（${home.ok ? 'ok' : home.why}）· 残留=${leaked}（源标题「${expSrc.slice(0, 30)}」）`,
      })
    }
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  return checks
}

async function checkC1aCaliberPercent(browser, state) {
  const checks = []
  // ── macro 形态适配（T5）──────────────────────────────────────
  // macro 下依赖「个股/价格样本」或已软下线路由（terminal/*、/portfolio/virtual、/v2/terminal/*）
  // 的判定面不存在。按记 PASS+note、**不判红**
  // full 模式不进入本分支 ⇒ 原判据逐字不变（未放宽）。macro 下本块 **未实测**（无判定面）。
  if (MACRO_UI) {
    return [{
      name: 'C1-a 闸派生数字·macro 形态不适用',
      ok: true,
      res: 'n/a',
      page: '/portfolio/virtual (C1-a)',
      detail: 'macro 形态下两处载体都已软下线：/portfolio/virtual 与 /terminal/<类别>/stock/<ticker> 均回落 `/`（src/App.tsx pageOrOff）——数字载体判定面不存在',
      note: 'macro 形态不适用（个股/价格样本已下线）；full 模式仍按原判据（未放宽）',
    }]
  }
  const p = LIMITS.portfolio.candidatePercentile
  const exp = c1aExpectedPercent(p)
  const tab = await cdpTimed(browser.newPage(), 'newPage')
  // ── 就绪重等（第五轮修复，约定 4）────────────────────────────────────────────
  // 缺陷：旧实现 resize+goto 之后只 `waitFor('[title]' 数 > 10)`——该谓词在**数据块/水合完成前**
  // 就能满足，于是 @1280 偶发测到未就绪态（隔离复跑 @375 绿、@1280 红；竞态，非页面内容差）。
  // 现按纪律改走 ready.mjs#waitForLiveReady：**水合 ∧ marker**，marker 用「连续两次采样计数相同」
  // 的内容到位判据（只看"长没长完"，不看被判数字对不对 ⇒ 不构成自我豁免）。
  // 注意：不用固定 sleep 充当即时等待（本文件全局纪律）。
  const hydration = observeStateHydration(tab)
  const settleMarker = (id, countExpr) => ({
    id,
    expr: `(() => { const n = ${countExpr}; const p = window.__c1aSettleN; window.__c1aSettleN = n; return p === n ? ('same:' + n) : ('moving:' + n) })()`,
    ok: (v) => typeof v === 'string' && v.startsWith('same:') && Number(v.slice(5)) > 0,
  })
  try {
    // 载体①：/portfolio/virtual —— 免责声明「口径说明」合格折叠（可达面）
    for (const [w, h] of [[375, 667], [1280, 800]]) {
      await cdpTimed(tab.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: false }), `setViewport ${w}x${h}`)
      hydration.reset()
      await goto(tab, BASE + '/portfolio/virtual')
      const ready = await waitForLiveReady(tab, {
        // /portfolio/virtual 已切 lite 视图：页面数据来自
        // GET /api/portfolio/virtual 旁路，不消费 NewsProvider 的 state 水合。
        // 原来的 hydration 门在 lite 下永远等不到 state 完成 ⇒ 假红；与 /terminal/* 同口径跳过。
        hydration: null,
        markers: [settleMarker('c1a-disclaimer', `document.querySelectorAll(${JSON.stringify(C1A_DISCLAIMER_SEL)} + ' details').length`)],
        timeoutMs: 20_000, intervalMs: 400, label: 'c1a:disclaimer',
      })
      if (!ready.ready) {
        checks.push({ name: `C1-a 渲染(/portfolio/virtual@${w})`, ok: false, res: `${w}x${h}`, page: '/portfolio/virtual (C1-a)', detail: `就绪超时 ${ready.elapsedMs}ms（${ready.reason} · 轮询 ${ready.polls} · ${ready.hydration ?? '-'} · marker=${JSON.stringify(ready.value)}）——被测面未就绪，不判数字（判红不跳过）` })
        continue
      }
      const faces = await evalIn(tab, C1A_FACES_JS)
      const v = judgeC1aPercent({ faces, p, carrier: 'fold', route: '/portfolio/virtual' })
      // 扫描面登记（元断言纪律）：本块断言的**样本数**必须可见——0 样本 = 断言空转，
      // 由汇总节「扫描面健康（元断言）」复报（M15 同款做法）。
      scanFace('C1-a 可见面数字（口径说明）', v.scanned)
      checks.push({
        name: `C1-a 闸派生数字(/portfolio/virtual 口径说明@${w})`,
        ok: v.ok, res: `${w}x${h}`, page: '/portfolio/virtual (C1-a)',
        detail: v.detail, note: v.note,
      })
    }
    // 载体②：/terminal/<类别>/stock/<ticker> —— VirtualPortfolioBar 的 A 主盘 tooltip（title 面）。
    // 路由样本复用 M15 的 v1 个股样本选法（`m15Routes` 里那条，票下线时回落该类别首只）——
    // 不另写一套选择逻辑（同一事实两份实现正是本次要治的形态）。
    const v1Route = (m15Routes(state).map((r) => r.route).find((r) => /^\/terminal\/[a-z]+\/stock\//.test(r))) ?? ''
    if (!v1Route) {
      checks.push({ name: 'C1-a 闸派生数字(v1 个股 title 面)', ok: false, res: '样本缺失', page: '/terminal (C1-a)', detail: '取不到 v1 个股样本路由（m15Routes 无 /terminal/<类别>/stock/<ticker>）——空转守卫：判失败' })
    } else {
      for (const [w, h] of [[375, 667], [1280, 800]]) {
        await cdpTimed(tab.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: false }), `setViewport ${w}x${h}`)
        hydration.reset()
        await goto(tab, BASE + v1Route)
        const ready = await waitForLiveReady(tab, {
          // /terminal/* 已视图化（0 次 state）；C1-a 的 V1 个股样本必须跳过 state 水合门。
          hydration: null,
          markers: [
            // 计数稳定（拦"还在长"）
            settleMarker('c1a-title', `document.querySelectorAll('[title]').length`),
            // **口径到达锚点**（拦"载体在但 gate 未到"）：A 主盘 title 必须已带出口径短语
            // （percentile →「排名前」/ absolute →「≥」）。只断言**口径短语已出现**，不断言
            // 数字是否等于期望（数字仍由 judgeC1aPercent 判）⇒ 仍非自我豁免。
            // 若 gate 始终缺省（服务端 catch 分支等），此 marker 超时 → 判红并报"口径未到达"，
            // 比含糊的"载体缺失/数字不符"更准确。
            {
              id: 'c1a-acct-clause',
              expr: `(() => { const el = [...document.querySelectorAll('[title]')].find((e) => (e.getAttribute('title') || '').startsWith('A 主盘')); const t = el ? (el.getAttribute('title') || '') : ''; return !t ? 'absent' : (t.includes('排名前') || t.includes('≥') ? 'clause' : 'neutral:' + t.slice(0, 24)) })()`,
              ok: (v) => v === 'clause',
            },
          ],
          timeoutMs: 25_000, intervalMs: 400, label: 'c1a:title',
        })
        if (!ready.ready) {
          checks.push({ name: `C1-a 渲染(${v1Route}@${w})`, ok: false, res: `${w}x${h}`, page: `${v1Route} (C1-a)`, detail: `就绪超时 ${ready.elapsedMs}ms（${ready.reason} · 轮询 ${ready.polls} · ${ready.hydration ?? '-'} · marker=${JSON.stringify(ready.value)}）——被测面未就绪，不判数字（判红不跳过）` })
          continue
        }
        // 有界重读（第五轮）：A 主盘 title 的口径短语在**数据刷新窗口**内可能瞬态回落到中性文案
        // （`gate` 缺省 ⇒ gateClauseOf 返回中性串）。实测该页首屏 7–10s 才渲出载体，且偶发在
        // 判定瞬间读到中性态 ⇒ 假红。这里最多读 3 次，每次之间用 waitForLiveReady 等「口径短语在」，
        // **3 次都读不到数字才判红**（持久缺失仍红，不会被这层抹掉）。
        const clauseExpr = `(() => { const el = [...document.querySelectorAll('[title]')].find((e) => (e.getAttribute('title') || '').startsWith('A 主盘')); const t = el ? (el.getAttribute('title') || '') : ''; return !t ? 'absent' : (t.includes('排名前') || t.includes('≥') ? 'clause' : 'neutral') })()`
        let faces = await evalIn(tab, C1A_FACES_JS)
        for (let attempt = 2; attempt <= 3; attempt++) {
          if ((faces?.titleHits ?? []).length > 0) break
          await waitForLiveReady(tab, {
            hydration,
            markers: [{ id: 'c1a-clause-retry', expr: clauseExpr, ok: (v) => v === 'clause' }],
            timeoutMs: 6_000, intervalMs: 300, label: `c1a:clause-retry${attempt}`,
          })
          faces = await evalIn(tab, C1A_FACES_JS)
        }
        const v = judgeC1aPercent({ faces, p, carrier: 'title', route: v1Route })
        scanFace('C1-a title 面数字（A 主盘）', v.scanned)
        checks.push({
          name: `C1-a 闸派生数字(${v1Route} A 主盘 title@${w})`,
          ok: v.ok, res: `${w}x${h}`, page: `${v1Route} (C1-a)`,
          detail: v.detail, note: v.note,
        })
      }
    }
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  return checks
}

// `` T4 一节。
// 口径：未表态或已拒绝 ⇒ **不建会话号（不写 localStorage）且零 /api/analytics/event 上报**；
//       点「接受」后**当次会话立即生效**（无需刷新）；两按钮**等权**（宽度差 ≤2px）。
// 注：心跳间隔 60s，本检查用「切换路由触发新的 pageview 尝试」代替干等 60s——
//     两条上报路径（pageview / heartbeat）在 AnalyticsTracker 中由同一个 enabled 闸门早退。
async function checkConsentGate(browser) {
  const checks = []
  const KEY_SESSION = 'blueline.analytics.session'
  const KEY_CONSENT = 'blueline.consent.analytics'
  const tab = await cdpTimed(browser.newPage(), 'newPage')
  const hits = []
  tab.on('request', (req) => {
    if (req.url().includes('/api/analytics/event')) hits.push(req.url())
  })
  const reset = () =>
    evalIn(tab, `(() => { localStorage.removeItem(${JSON.stringify(KEY_SESSION)}); localStorage.removeItem(${JSON.stringify(KEY_CONSENT)}); return true })()`)
  const readState = () =>
    evalIn(tab, `(() => {
      const btns = [...document.querySelectorAll('[data-consent-actions] button')]
      return {
        session: localStorage.getItem(${JSON.stringify(KEY_SESSION)}),
        consent: localStorage.getItem(${JSON.stringify(KEY_CONSENT)}),
        buttons: btns.length,
        widths: btns.map((b) => Math.round(b.getBoundingClientRect().width)),
        visible: btns.every((b) => b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height > 0),
        banner: document.querySelector('[data-consent-banner]') !== null,
      }
    })()`)
  try {
    for (const [w, h] of [[375, 667], [1280, 800]]) {
      await cdpTimed(tab.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: false }), `setViewport ${w}x${h}`)
      await goto(tab, BASE + '/today')
      await reset()
      hits.length = 0
      await goto(tab, BASE + '/today')
      await waitFor(tab, `document.querySelector('[data-consent-banner]') !== null`)
      await sleep(3500)
      const un = await readState()
      checks.push({
        name: `A-CONSENT-1 未表态：零存储零上报(@${w})`,
        ok: un.session === null && un.consent === null && hits.length === 0,
        res: `${w}x${h}`, page: '/today (T4 同意门)',
        detail: `session=${un.session} consent=${un.consent} 上报=${hits.length}（期望 0）`,
      })
      const dw = un.buttons === 2 ? Math.abs(un.widths[0] - un.widths[1]) : -1
      checks.push({
        name: `A-CONSENT-2 两按钮等权且可见(@${w})`,
        ok: un.buttons === 2 && un.visible && dw <= 2,
        res: `${w}x${h}`, page: '/today (T4 同意门)',
        detail: `按钮=${un.buttons} 宽度=${JSON.stringify(un.widths)} 差=${dw < 0 ? 'n/a' : dw}px（阈值 2px）`,
      })
      // 拒绝：横幅收起 + 切路由（触发新的 pageview 尝试）后仍零上报
      hits.length = 0
      await evalIn(tab, `(() => { document.querySelectorAll('[data-consent-actions] button')[0].click(); return true })()`)
      await sleep(600)
      await goto(tab, BASE + '/forecast')
      await sleep(2500)
      const dn = await readState()
      checks.push({
        name: `A-CONSENT-3 拒绝后：零上报且不建会话号(@${w})`,
        ok: dn.session === null && dn.consent === 'denied' && dn.banner === false && hits.length === 0,
        res: `${w}x${h}`, page: '/forecast (T4 同意门)',
        detail: `consent=${dn.consent} session=${dn.session} 横幅仍在=${dn.banner} 上报=${hits.length}（期望 0）`,
      })
      // 接受：当次会话内立即生效
      await reset()
      hits.length = 0
      await goto(tab, BASE + '/today')
      await waitFor(tab, `document.querySelector('[data-consent-actions]') !== null`)
      await evalIn(tab, `(() => { document.querySelectorAll('[data-consent-actions] button')[1].click(); return true })()`)
      for (let i = 0; i < 12 && hits.length === 0; i++) await sleep(500)
      const ac = await readState()
      checks.push({
        name: `A-CONSENT-4 接受后：立即上报且建会话号(@${w})`,
        ok: hits.length >= 1 && ac.session !== null && ac.consent === 'granted' && ac.banner === false,
        res: `${w}x${h}`, page: '/today (T4 同意门)',
        detail: `上报=${hits.length}（期望 ≥1） session=${ac.session ? `${ac.session.slice(0, 8)}…` : null} 横幅仍在=${ac.banner}`,
      })
      await reset()
    }
    // A-LEGAL-1：隐私政策必备要素（纯文本可机检）
    await goto(tab, BASE + '/privacy')
    await waitFor(tab, "document.body.innerText.includes('GDPR')")
    const lg = await evalIn(tab, `(() => { const t = document.body.innerText; const need = ['GDPR','PDPO','保留期','删除']; return { need, found: need.map((k) => t.includes(k)) } })()`)
    checks.push({
      name: 'A-LEGAL-1 隐私政策含 GDPR/PDPO/保留期/删除',
      ok: lg.found.every(Boolean),
      res: '1280x800', page: '/privacy (T4 隐私补章)',
      detail: `逐词：${lg.need.map((k, i) => `${k}${lg.found[i] ? '✓' : '✗'}`).join(' ')}`,
    })
    // 扫描面登记（元断言纪律，与 M15/C1-a 同款）：本块断言的**样本数**必须可见——
    // 每个视口 4 次状态读取（存储/请求/按钮）+ 1 次隐私政策文本 = 9 个采样面。
    scanFace('T4 同意门（存储/上报/按钮/政策文本）', 2 * 4 + 1)
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  return checks
}

// T1 `/news` 叙事流水（薄壳页）：产物预算 / 请求面 / 爬虫可见 / 五槽位。
// 口径要点：本页是**独立入口**（dist/news.html，见 vite.config.ts 双入口），不吃 /api/state；
// // 直查**预渲染产物**（= 爬虫实际拿到的东西，静态、可复现）
// 在浏览器里数本页自身的 xhr/fetch（dev 下用 /news.html，因为 dev server 不做扩展名补全）。
// ── `/news` 判定的**纯函数**（抽出，第二批-7）────────────────────────────────
// 纪律（本仓 `verify-ui.mjs:250-251` + 反方 B5/主审复核）：判定逻辑必须抽纯函数 export，
// 供 `scripts/verify-ui-negctl.mjs` 复用做**负控**；否则判据恒绿也不构成证据。
// 这些 judge 只做判定，不取数据 —— 取数仍在 checkNewsRiver 里（浏览器/产物面）。
export const STREAM_SLOTS = ['thumb', 'title', 'channel', 'byline', 'dek']

/***：爬虫可见性 —— 产物（无 JS）内必须有流水条目。 */
export function judgeStreamVisible({ clusters, min = 10 }) {
  return { ok: clusters >= min, detail: `产物内 data-unit="cluster" = ${clusters}（期望 ≥${min}；这就是 curl/爬虫拿到的内容）` }
}

/***：五槽位齐全（每个 cluster 都要有 thumb/title/channel/byline/dek）。 */
export function judgeStreamSlots({ clusters, slotCounts, slots = STREAM_SLOTS }) {
  const ok = clusters > 0 && slots.every((s) => slotCounts[s] === clusters)
  return { ok, detail: `clusters=${clusters} 槽位计数=${JSON.stringify(slotCounts)}（每个槽位都应等于 clusters）` }
}

/*** /DS：产物预算与**真实首访预算**（后者含 modulepreload 共享 chunk 与 favicon）。 */
export function judgeStreamBudget({ totalBytes, extraBytes = 0, limit = 500_000, real = false }) {
  const bytes = real ? totalBytes + extraBytes : totalBytes
  const label = real ? `N1 集合 ${(totalBytes / 1024).toFixed(1)}KB + 共享 chunk/favicon ${(extraBytes / 1024).toFixed(1)}KB` : 'HTML+入口JS+CSS'
  return { ok: bytes <= limit, detail: `${label} gzip 合计 ${(bytes / 1024).toFixed(1)}KB ≤ ${(limit / 1024).toFixed(0)}KB` }
}

/** DS-R1..R4：可读性与信息密度（行高 / 摘要行数 / 字号地板 / 首屏条数）。 */
export function judgeStreamReadability({ dekRatioMin, dekClampMax, minFontPx, visibleClusters, minVisible = 6 }) {
  return {
    r1: { ok: dekRatioMin >= 1.7, detail: `dek 的 line-height/font-size 最小值 = ${Number(dekRatioMin).toFixed(2)}（期望 ≥1.7）` },
    r2: { ok: dekClampMax === 2, detail: `dek 的 -webkit-line-clamp 最大值 = ${dekClampMax}（期望 2；若为 0 说明 Tailwind 未生成该工具类）` },
    r3: { ok: minFontPx >= 11, detail: `页面最小字号 = ${minFontPx}px（期望 ≥11px，DESIGN-VISION 全站地板）` },
    r4: { ok: visibleClusters >= minVisible, detail: `1280×800 视口内可见 data-unit="cluster" = ${visibleClusters}（期望 ≥${minVisible}）` },
  }
}

/*** /DS-P3：口径注脚必须在 DOM 文本内（第三批拆解确立的硬要求）。 */
export function judgeStreamProvenance({ hasBlock, hasText }) {
  return { ok: Boolean(hasBlock) && Boolean(hasText), detail: `data-block="chart-provenance" ${hasBlock ? '有' : '无'} · 含「数据来源」${hasText ? '是' : '否'}` }
}

/** DS-P4：产物零内联脚本/样式（CSP Enforce 前置）。 */
export function judgeStreamNoInline({ inlineScripts, inlineStyles }) {
  return { ok: inlineScripts === 0 && inlineStyles === 0, detail: `产物内联 <script> ${inlineScripts} 个 · 内联 <style> ${inlineStyles} 个（均期望 0，CSP Enforce 前置）` }
}

async function checkNewsRiver(browser) {
  const checks = []
  const zlib = await import('node:zlib')
  const { readFileSync, existsSync } = await import('node:fs')
  const ART = 'dist/prerendered/news.html'
  const SLOTS = ['thumb', 'title', 'channel', 'byline', 'dek']
  const gz = (p) => zlib.gzipSync(readFileSync(p)).length

  if (!existsSync(ART)) {
    checks.push({
      name: 'N1 产物预算(/news ≤0.5MB gzip)', ok: false, res: '-', page: '/news (T1)',
      detail: `产物不存在（${ART}）——先跑 \`npm run prerender\`。本判据**不静默跳过**（缺产物 = 不可判定，按失败计）。`,
    })
    return checks
  }
  const html = readFileSync(ART, 'utf8')

  // 产物预算 = HTML + 入口 JS + 该页引用的样式表，全部按 gzip 计（生产 Caddy 会压）。
  const entry = (html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/) ?? [])[1]
  const cssHrefs = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)].map((m) => m[1])
  const files = [ART, entry, ...cssHrefs].filter(Boolean).map((p) => (p.startsWith('/') ? `dist${p}` : p))
  const missing = files.filter((p) => !existsSync(p))
  const total = missing.length ? 0 : files.reduce((s, p) => s + gz(p), 0)
  // 判定交给纯函数（第二批-7）：负控复用同一份逻辑，见 judgeStreamBudget
  const judgeN1 = judgeStreamBudget({ totalBytes: total })
  checks.push({
    name: 'N1 产物预算(/news ≤0.5MB gzip)',
    ok: !missing.length && judgeN1.ok,
    res: 'built', page: '/news (T1)',
    detail: missing.length
      ? `产物引用缺失：${missing.join(' ')}`
      : `${judgeN1.detail}（明细：${files.map((p) => `${p.split('/').pop()}=${(gz(p) / 1024).toFixed(1)}KB`).join(' ')}；字体不计——本页用系统字体，见 src/news.css）`,
  })

  // DS-b 真实首访预算（主审线索 2 新增）：漏了两块真实负载
  //   ① `modulepreload` 的共享 chunk（入口 JS 首行已 import，冷启动实测真下载）；
  //   ② favicon `/logo.jpeg`（未压缩 JPEG，此前无 Cache-Control）。
  // 主审实测：口径 87.58KB vs 真实 273.4KiB = **3.13×**。
  // 纪律：这是**新增判据**（覆盖面），不是放宽 门限 —— 的 500KB 原样保留。
  {
    const preloads = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map((m) => `dist${m[1]}`)
    const iconHref = (html.match(/<link[^>]+rel="icon"[^>]+href="([^"]+)"/) ?? [])[1]
    const extras = [...preloads, ...(iconHref ? [`dist${iconHref}`] : [])].filter((p) => existsSync(p))
    const extraBytes = extras.reduce((s, p) => s + gz(p), 0)
    const judgeReal = judgeStreamBudget({ totalBytes: total, extraBytes, real: true })
    checks.push({
      name: 'DS-P1b 真实首访预算(/news ≤0.5MB gzip)',
      ok: judgeReal.ok,
      res: 'built', page: '/news (DS)',
      detail: `${judgeReal.detail}（含 ${extras.length} 项共享 chunk/favicon）`,
    })
  }

  // 爬虫可见性 —— 直取产物（无 JS）必须有流水条目
  const clusters = (html.match(/data-unit="cluster"/g) ?? []).length
  const judgeVisible = judgeStreamVisible({ clusters })
  checks.push({
    name: 'N3 爬虫可见：产物内流水条目 ≥10',
    ok: judgeVisible.ok, res: 'built', page: '/news (T1)',
    detail: judgeVisible.detail,
  })

  // 五槽位齐全（每个 cluster 都要有 thumb/title/channel/byline/dek）
  const slotCounts = Object.fromEntries(SLOTS.map((s) => [s, (html.match(new RegExp(`data-unit="${s}"`, 'g')) ?? []).length]))
  const judgeSlots = judgeStreamSlots({ clusters, slotCounts })
  checks.push({
    name: 'N4 列表单元五槽位齐全',
    ok: judgeSlots.ok, res: 'built', page: '/news (T1)',
    detail: judgeSlots.detail,
  })

  // 口径注脚必须进 DOM 文本（本仓 新增硬要求，见实现单 T2 同族规则）
  const hasNote = /data-block="chart-provenance"/.test(html) && /数据来源/.test(html)
  checks.push({
    name: 'N5 口径注脚在 DOM 文本内',
    ok: hasNote, res: 'built', page: '/news (T1)',
    detail: `data-block="chart-provenance" ${/data-block="chart-provenance"/.test(html) ? '有' : '无'} · 含「数据来源」${/数据来源/.test(html) ? '是' : '否'}`,
  })

  // 请求面 —— 浏览器内数本页自身的 xhr/fetch（期望 ≤5；实测 1）
  const tab = await cdpTimed(browser.newPage(), 'newPage')
  const hits = []
  tab.on('request', (req) => {
    const t = req.resourceType()
    if (t === 'xhr' || t === 'fetch') hits.push(req.url())
  })
  try {
    await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
    await goto(tab, BASE + '/news.html')
    await waitFor(tab, `document.querySelectorAll('[data-unit="cluster"]').length >= 10`, 20_000)
    await sleep(1500)
    const live = await evalIn(tab, `(() => {
      const clusters = [...document.querySelectorAll('[data-unit="cluster"]')]
      const deks = [...document.querySelectorAll('[data-unit="dek"]')]
      const r1 = deks.length ? deks.map((d) => { const cs = getComputedStyle(d); return parseFloat(cs.lineHeight) / parseFloat(cs.fontSize) }) : []
      const r2 = deks.length ? deks.map((d) => getComputedStyle(d).webkitLineClamp) : []
      const sizes = [...document.querySelectorAll('body *')].map((e) => parseFloat(getComputedStyle(e).fontSize)).filter((n) => n > 0)
      const vh = window.innerHeight
      const visible = clusters.filter((c) => { const b = c.getBoundingClientRect(); return b.top < vh && b.bottom > 0 }).length
      return {
        clusters: clusters.length,
        text: document.body.innerText.trim().length,
        imgs: document.querySelectorAll('img[src^="http"]').length,
        dekRatioMin: r1.length ? Math.min(...r1) : 0,
        dekClampMax: r2.length ? Math.max(...r2.map((v) => Number(v) || 0)) : 0,
        minFontPx: sizes.length ? Math.min(...sizes) : 0,
        visibleClusters: visible,
      }
    })()`)
    checks.push({
      name: 'N2 本页请求面 ≤5（xhr+fetch）',
      ok: hits.length <= 5, res: '1280x800', page: '/news.html (T1)',
      detail: `xhr/fetch=${hits.length}（期望 ≤5；唯一数据源 /api/feed）· 活体 DOM clusters=${live.clusters} 正文=${live.text} 字 外链图片=${live.imgs}（期望 0，不热链媒体图）`,
    })
    // DS-* 可读性与信息密度（design-system-spec-.md）：判定走纯函数，负控同一份
    const jr = judgeStreamReadability({
      dekRatioMin: live.dekRatioMin, dekClampMax: live.dekClampMax,
      minFontPx: live.minFontPx, visibleClusters: live.visibleClusters,
    })
    checks.push({ name: 'DS-R1 摘要行高 ≥1.7', ok: jr.r1.ok, res: '1280x800', page: '/news.html (DS)', detail: jr.r1.detail })
    checks.push({ name: 'DS-R2 摘要 ≤2 行（line-clamp）', ok: jr.r2.ok, res: '1280x800', page: '/news.html (DS)', detail: jr.r2.detail })
    checks.push({ name: 'DS-R3 字号地板 ≥11px', ok: jr.r3.ok, res: '1280x800', page: '/news.html (DS)', detail: jr.r3.detail })
    checks.push({ name: 'DS-R4 首屏可见条目 ≥6', ok: jr.r4.ok, res: '1280x800', page: '/news.html (DS)', detail: `${jr.r4.detail}（总条目 ${live.clusters}）` })
    const jNote = judgeStreamProvenance({ hasBlock: /data-block="chart-provenance"/.test(html), hasText: /数据来源/.test(html) })
    checks.push({ name: 'DS-P3 口径注脚在 DOM 文本内', ok: jNote.ok, res: 'built', page: '/news (DS)', detail: jNote.detail })
    const jInline = judgeStreamNoInline({
      // JSON-LD 是 data script，不执行；CSP 的 script-src 不拦它。只统计可执行内联脚本。
      inlineScripts: (html.match(/<script(?![^>]*\bsrc\s*=)(?![^>]*application\/ld\+json)[^>]*>/gi) ?? []).length,
      inlineStyles: (html.match(/<style\b/gi) ?? []).length,
    })
    checks.push({ name: 'DS-P4 产物零内联脚本/样式', ok: jInline.ok, res: 'built', page: '/news (DS)', detail: jInline.detail })
    scanFace('T1 /news（产物预算/槽位/活体 DOM/可读性）', 9)
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  return checks
}

// 交互检查（主导航点击 + 账本条目打开）。
// 叙事表首页停用后交互面在 /forecast（PageShell：TopNav 主导航 + 预测总账条目）。
// 条目链接 后分两支：个股→/terminal/<大类>/stock/<TICKER>、专题→/story/<id>
// 选择器两者都收（个股条目占多数时页面上可能没有任何 /story/ 链接）。
// 修复（SPA 导航竞态）：click 只做「触发+返回 href」，落定由 waitFor pathname
// 轮询等待（8s 上限）——原先 click 后 evalIn 内 setTimeout(800)+读 pathname，页面级导航
// （forecast → /terminal 大页）会销毁 evaluate 上下文，三次重试后仍错误会把整套带挂。
async function checkInteractions(page) {
  const checks = []
  const base = BASE + '/forecast'
  await cdpTimed(page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1920x1080')
  // 卡片打开先测（点击会导航走）；click 触发 SPA 导航会打断正在 await 的 eval 上下文
  // （CDP 竞态），所以「点击」和「读最终 pathname」拆成两次 eval，中间 waitFor 等路由落定。
  await goto(page, base)
  // 就绪（纪律：走 ready.mjs#waitForLiveReady，水合 ∧ marker）。
  // 原谓词尾部有 `|| document.body.innerText.length > 100` 兜底——被 T4 同意门文案（115 字）
  // 立即越过，于是在 /forecast 渲染出条目之前就取样：`document.querySelector('a[href^="/story/"]…')`
  // 得 null，断言报「找不到专题卡片」（本次 run1/run2 实测；与 24 条「坏图 0 图」同源）。
  // marker = 条目链接已出现（**夹具前置**：没有可点条目就无从测"点击是否跳转"；
  // 判据本身测的是点击后的 pathname 落定，与此表达式不同源，不构成自我豁免）。
  // 超时不清空读数：照判红并带出水合读数（就绪超时不是跳过）。
  const ready = await waitForLiveReady(page, {
    // /forecast 走 /api/view/ledger（0 次 state）；交互块不能再用 state 水合当门。
    hydration: null,
    markers: [{ id: 'forecast-card', expr: `document.querySelectorAll('a[href^="/story/"], a[href^="/terminal/"][href*="/stock/"]').length`, ok: (n) => Number(n) > 0 }],
    timeoutMs: WAIT_MS, intervalMs: 300, label: 'inter:/forecast',
  })
  if (!ready.ready) {
    // 就绪超时：判红但**不早退**——主导航那半段照常测（用例数不变），读数带水合事实。
    checks.push({
      name: '专题卡片打开', ok: false,
      detail: `就绪超时 ${ready.elapsedMs}ms（${ready.reason} · 轮询 ${ready.polls} 次 · ${ready.hydration ?? '未挂水合观测'}）——/forecast 在该截止内未出现可点条目：页面级失败，不是"找不到卡片"的数据缺失`,
    })
  }
  const cardHref = ready.ready ? await evalIn(page, `(() => {
    const card = document.querySelector('a[href^="/story/"], a[href^="/terminal/"][href*="/stock/"]')
    if (!card) return null
    const href = card.getAttribute('href')
    card.click()
    return href.split('#')[0] // href 可能带 #ev-xxx 锚点，pathname 不含 hash
  })()`) : null
  if (cardHref) {
    // 等待 SPA 路由落定（pathname 离开 /forecast）；8s 内未落定则如实报失败而非臆断跳转失败
    await waitFor(page, `location.pathname !== '/forecast'`, 8_000, 400)
  }
  if (ready.ready) {
    const finalPath = cardHref ? await evalIn(page, `location.pathname`) : '(未找到卡片)'
    const cardOpen = { ok: !!cardHref && finalPath === cardHref, detail: (cardHref ?? '找不到专题卡片') + ' → ' + finalPath }
    checks.push({ name: '专题卡片打开', ok: cardOpen.ok, detail: cardOpen.detail, note: cardOpen.ok ? '路由跳转正常' : '' })
  }
  // 回 /forecast 测主导航（TopNav 首项=终端；点击后 pathname 应离开 /forecast）
  await goto(page, base)
  await waitFor(page, `document.querySelector('nav[aria-label="主导航"]') !== null`)
  const navClick = await evalIn(page, `(() => {
    const target = document.querySelector('nav[aria-label="主导航"] a')
    if (!target) return { ok: false, detail: '找不到导航项（页面可能未渲染完）' }
    const txt = (target.innerText || target.textContent).slice(0, 30)
    target.click()
    return { ok: true, detail: 'clicked: ' + txt }
  })()`)
  if (navClick.ok) {
    await waitFor(page, `location.pathname !== '/forecast'`, 8_000, 400)
  }
  const navUrl = await evalIn(page, `location.pathname`).catch(() => '(路由不可读)')
  checks.push({ name: '导航点击', ok: navClick.ok, detail: navClick.detail, note: navClick.ok ? `→ ${navUrl}` : '' })
  return checks
}

// 管理员面检查（注入 token 后「运行控制台」可打开渲染）。
// 叙事表首页停用后管理员入口在 PageShell 页面（forecast 等）的 HeaderActions。
// 历史问题复测：旧手写 CDP 层下本段 eval 会挂起（曾用人工 CDP 兜底验证）
// puppeteer 层必须完整跑通——本段任何一个 check 失败都是真实回归信号。
// 令牌卫生：无 cron 时带令牌的浏览器会变自动驱动（sweep+SSE 请求风暴，CLAUDE.md 状态同步坑）。
// 检查完立刻清 token + 导航离开 + 关闭专属 tab——别让验证脚本烧 LLM 或拖慢后续用例。
async function checkAdmin(page, ADMIN_TOKEN) {
  const checks = []
  await cdpTimed(page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1920x1080')
  // 先加载再写 token 再重载（token 需在文档启动时就位，React 初次渲染才读得到）
  await goto(page, BASE + '/forecast')
  await evalIn(page, `localStorage.setItem('blueline.admin', ${JSON.stringify(ADMIN_TOKEN)}); true`)
  await goto(page, BASE + '/forecast')
  // 等「运行控制台」入口渲染（12s 上限；原固定 sleep(10s)——大库慢渲染时 10s 可能不够，
  // 轮询到 12s 仍未见则如实报失败，比固定 sleep 后读快/稳）
  await waitFor(page, `/运行控制台/.test(document.body.innerText)`, 12_000, 500)
  const entry = await evalIn(page, `(() => {
    const text = document.body.innerText
    return { hasConsole: /运行控制台/.test(text), textLen: text.length }
  })()`)
  checks.push({ name: '运行控制台入口', ok: entry.hasConsole,
    detail: entry.hasConsole ? '注入 token 后「运行控制台」入口可见' : `注入 token 后未见「运行控制台」入口按钮（文本 ${entry.textLen} 字，12s 超时）` })

  // 点击打开控制台，轮询等 ops 数据落地，验证 5 tab + KPI 首屏渲染
  // 运维面板重构适配：tab 改名（个股管理/总览/任务与采集/数据/告警
  // 「内容采集」「任务队列」已不存在），默认首 tab 是个股管理（无「当前余额」KPI）——
  // 先点「总览」再轮询 KPI，与旧断言「首屏即含 KPI」等价。
  const opened = await evalIn(page, `(async () => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '运行控制台')
    if (!btn) return { ok: false, detail: '未找到「运行控制台」按钮' }
    btn.click()
    await new Promise((r) => setTimeout(r, 800))
    const overview = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '总览')
    if (overview) overview.click()
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500))
      if (/当前余额/.test(document.body.innerText)) break
    }
    const text = document.body.innerText
    const tabs = ['个股管理', '总览', '任务与采集', '数据', '告警'].filter((t) => text.includes(t))
    const kpi = /当前余额/.test(text)
    return { ok: tabs.length >= 5 && kpi, detail: \`控制台渲染：tabs \${tabs.length}/5，KPI \${kpi}\`, tabs, kpi }
  })()`)
  checks.push({ name: '运行控制台渲染', ok: opened.ok, detail: opened.detail || '控制台渲染失败' })

  // 字号断言（Round3 全站横扫）：管理员控制台可见文字 ≥11px（SVG 图内刻度豁免）。
  // 同主扫描改叶文本 + 标注档豁免（控制台实测 4583 叶文本，无 10px 非标注项）。
  const adminFonts = await evalIn(page, `(() => {
    ${LEAF_SCAN_HELPERS}
    const bad = []
    let scanned = 0
    for (const el of document.querySelectorAll('body *')) {
      if (!isLeafText(el)) continue
      if (el.closest('svg')) continue
      const r = el.getBoundingClientRect()
      if (r.width < 4 || r.height < 4) continue
      const cs = getComputedStyle(el)
      if (!isRendered(el, cs)) continue
      scanned++
      const fs = parseFloat(cs.fontSize)
      const floor = isAnnot(el) ? ${FONT_FLOOR_ANNOT} : ${FONT_FLOOR_BODY}
      if (fs < floor) bad.push({ t: (el.textContent || '').trim().slice(0, 18), fs, floor })
    }
    return { bad: bad.slice(0, 10), scanned }
  })()`)
  scanFace('文本叶扫描·管理员字号', adminFonts.scanned)
  checks.push({
    name: '管理员字号≥11px', ok: adminFonts.bad.length === 0 && adminFonts.scanned > 0,
    detail: `${adminFonts.bad.map((s) => `「${s.t}」${s.fs}px<${s.floor}`).join(' | ')}（扫描叶文本 ${adminFonts.scanned} 个${adminFonts.scanned === 0 ? '，空转守卫：断言失效' : ''}）`,
    note: `控制台扫描叶文本 ${adminFonts.scanned} 个全部达标（正文 ≥${FONT_FLOOR_BODY}px；${ANNOT_CLASS} 标注 ≥${FONT_FLOOR_ANNOT}px）`,
  })

  // 令牌卫生（顺序：先清 token 再导航离开——本 tab 只剩这一次导航，注入脚本不存在于
  // puppeteer 实现，token 不会被重新写入；tab 关闭后本用例的一切痕迹随 profile 外销毁）
  await evalIn(page, `localStorage.removeItem('blueline.admin'); true`).catch(() => {})
  await goto(page, BASE + '/not-found-xyz')
  await sleep(2000)
  return checks
}

// ── 五层归因卡断言（换血）─────────────────────────────────────────
// 附录机检断言清单。
// 断言口径 = 设计稿 方案一。旧口径
// （#forecast ≤756 无条件 / 卡片 ≤130px 无条件）已废除——本文件 HEAD 版从未含旧断言
// （工程师自测为 CDP 手工，未入套件），本次是新增而非替换；756/130 两数值现只存在于
// 下方分形态闸内（A2a 无价格预测形态阈值 / L2b 保留注记）。
// A1 增量回归闸·链式（1280×800，默认态；设计稿 L1 改写口径——档案卡插入
//       五层与 #forecast 之间后，旧「五层→#forecast」配对语义失效）：五层卡高 ≤125px 且
//       五层卡→深度档案卡 gap ∈ [8,20] 且 档案卡→#forecast gap ∈ [8,20]；
// 适配：无 project 行票档案卡整卡不渲染 → 代之以断言卡不存在 +
//       五层→#forecast 配对坍缩 gap ∈ [8,20]（双路径断言，见 exec 处）
// A2a 无价格预测形态：档案卡顶 ≤ 756（视口 800 − 44；调和提案 1 增量闸口径
// #forecast 完整首屏为该形态既有债——五层方案三压缩立项，不验）。
// 适配：无价格预测形态样本（0011.HK）为无 project 行票
//       档案卡不存在 → 改验卡确实不渲染 + 五层→#forecast chain gap ∈ [8,20]
// A2b 有价格预测形态：card.top ≤ 800 且已并入 #forecast 顶≤800 正式闸（A2b′，首屏 C 档
//       （dom.rectTop ≤800 且 dom.forecastTop ≤800，见下方 D6/A2b′）
// 档案卡专属断言（R/S/L/M 系）在下方 checkProjectProfile（增补）
//   L2b 卡片默认态高 ≤130px（设计稿断言 B 保留为独立注记项）
//   M1-M5 词表/色值；S1-S3 挑选规则；L3 375×667 零溢出 + 头行命中区 ≥36px；
//   L4 点击展开 L1→L5 五行 + 刷新回默认态 + URL 不变；L5 全空态（eligible=0）不编造。
// S 系列机检方式 = 设计稿 监听捕获页面真实请求的层信号载荷（避免二次
// 请求撞 60/min 限流桶），用与 src/modules/present/lib/layerSignals.ts 同口径的纯函数副本算期望行集，
// 与 DOM 渲染行逐一比对（次序敏感）。捕获失败才回退页内 fetch（计入报告注记）。

// 与 src/modules/present/lib/layerSignals.ts 同口径复制（改挑选规则必须两边
const LS_STRENGTH_RANK = { strong: 3, moderate: 2, weak: 1, none: 0 }
const LS_FRESH_RANK = { '≤7d': 3, '≤30d': 2, '>30d': 1 }
const LS_CONF_RANK = { high: 3, medium: 2, low: 1 }
const LS_LAYER_INDEX = { L1: 1, L2: 2, L3: 3, L4: 4, L5: 5 }
// 盲测修订批：用户可见层名（src/modules/present/lib/layerSignals.ts LAYER_USER_LABEL 同口径副本）
const LS_SHORT = { L1: '公司本体', L2: '关联方', L3: '同行业', L4: '大盘', L5: '宏观' }
// 服务端英文枚举 → 用户词（src/modules/present/lib/layerSignals.ts zhEnumText 同口径副本）
const LS_ENUM_ZH = { strong: '强', moderate: '中', weak: '弱', none: '无', stretched: '承压', ok: '一般', warning: '偏紧' }
const LS_ENUM_RE = /(财务健康|现金跑道|密度档)：(strong|moderate|weak|none|stretched|ok|warning)(?=[）)。，,\s]|$)/g
const lsZhEnum = (t) => String(t ?? '').replace(LS_ENUM_RE, (_, label, e) => `${label}：${LS_ENUM_ZH[e]}`)
const LS_STRENGTH_LABEL = { strong: '强', moderate: '中', weak: '弱', none: null }
const LS_BADGE_TEXT = { positive: '利好', negative: '利空', mixed: '交织' }
// C5（实测 + 维护批准，复验）：卡片内 up/down 徽章去底色
// 只留描边+文字（LayerAttributionCard CARD_DIRECTION_CLS 覆盖；共享 DIRECTION_META 不动），
// 故期望类里剔除 bg-up/10、bg-down/10（M1 是「包含式」断言，旧表会误判卡面违规/漏判真实
// 状态——本轮 C5 复验把该表改到卡面实际契约，并在 M1 增补「卡内禁止 bg-*/10」的反向断言）。
const LS_BADGE_CLS = {
  positive: ['border-up/50', 'text-up'],
  negative: ['border-down/50', 'text-down'],
  mixed: ['border-ink2', 'bg-paper2/60', 'text-ink2'],
}
const lsEligible = (s) => ['strong', 'moderate', 'weak'].includes(s.strength) && ['positive', 'negative', 'mixed'].includes(s.direction)
const lsRank = (signals) => signals.filter(lsEligible).sort((a, b) =>
  (LS_STRENGTH_RANK[b.strength] - LS_STRENGTH_RANK[a.strength])
  || ((LS_FRESH_RANK[b.freshness] ?? 0) - (LS_FRESH_RANK[a.freshness] ?? 0))
  || ((LS_CONF_RANK[b.confidence] ?? 0) - (LS_CONF_RANK[a.confidence] ?? 0))
  || (LS_LAYER_INDEX[a.layer] - LS_LAYER_INDEX[b.layer]))
const lsPickTop2 = (signals) => {
  const ranked = lsRank(signals)
  if (!ranked.length) return []
  const seat1 = ranked[0]
  const l2 = signals.find((s) => s.layer === 'L2')
  const l2Seat = l2 && lsEligible(l2) && (l2.strength === 'strong' || l2.strength === 'moderate') && l2 !== seat1 ? l2 : null
  const seat2 = l2Seat ?? ranked[1] ?? null
  return seat2 ? [seat1, seat2] : [seat1]
}
const lsBasisCount = (signals) => signals.filter((s) => s.strength !== 'none').length
const lsClip24 = (t) => Array.from(String(t ?? '').trim()).slice(0, 24).join('')
const lsSummaryOf = (s) => {
  const first = s.evidence?.[0]?.title ?? ''
  const src = s.layer === 'L2' ? (s.channel ?? '') : first
  return src || first || ''
}

// tailwind.config.js colors 键集（M3 零新造色值判定的事实源；文本提取，不执行该文件）
function tailwindColorKeys() {
  const cfg = readFileSync(join(__dirname, '../tailwind.config.js'), 'utf8')
  const block = cfg.match(/colors:\s*\{([\s\S]*?)\n      \},/)?.[1] ?? ''
  return [...block.matchAll(/^\s{8}([A-Za-z0-9]+)\s*:/gm)].map((m) => m[1])
}
// M3 结构类白名单（非颜色 class：border 边向/宽度、text 对齐；任意值 [...] 为字号类）
const LS_STRUCTURAL_CLS = new Set(['l', 'r', 't', 'b', 'x', 'y', '0', '2', '4', '8', 'left', 'right', 'center', 'justify'])

async function checkLayerAttribution(browser, state) {
  const checks = []
  // ── macro 形态适配（T5）──────────────────────────────────────
  // macro 下依赖「个股/价格样本」或已软下线路由（terminal/*、/portfolio/virtual、/v2/terminal/*）
  // 的判定面不存在。按记 PASS+note、**不判红**
  // full 模式不进入本分支 ⇒ 原判据逐字不变（未放宽）。macro 下本块 **未实测**（无判定面）。
  if (MACRO_UI) {
    return [{
      name: '五层归因卡·macro 形态不适用',
      ok: true,
      res: 'n/a',
      page: '/terminal (五层归因)',
      detail: 'macro 形态下个股面已软下线：/api/health productMode.hiddenStockStories=true ⇒ state 只有 topic 视图（无 kind=stock），/terminal/* 与个股终端页均回落 `/`——五层归因卡只挂个股终端页，判定面不存在',
      note: 'macro 形态不适用（个股/价格样本已下线）；full 模式仍按原判据（未放宽）',
    }]
  }
  const stocks = (state.stories ?? []).filter((s) => s.kind === 'stock' && s.tickers?.[0])
  const catOf = (t) => {
    const u = String(t).toUpperCase()
    if (u.endsWith('.HK')) return 'hk'
    if (u.endsWith('.AX')) return 'ax'
    if (u.endsWith('.SS') || u.endsWith('.SZ')) return 'cn'
    return null
  }
  const urlOf = (s) => `/terminal/${catOf(s.tickers[0])}/stock/${s.tickers[0]}`
  const byTicker = (t) => stocks.find((s) => String(s.tickers[0]).toUpperCase() === t.toUpperCase())
  const pickStock = (pred, prefer) => {
    for (const t of prefer) { const s = byTicker(t); if (s && pred(s)) return s }
    return stocks.find(pred) ?? null
  }
  // 形态样本（设计稿 实测票优先，缺则按谓词回落）
  // 适配：withPrice 优先换为有档案的票（SVL.AX/ARU.AX）
  // A1 链式闸（五层→档案→#forecast）需要档案卡存在；原 0857.HK 无 project 行
  // 档案卡整卡不渲染，链式配对坍缩（A1 已做双路径适配，但档案卡存在的路径
  // 必须有一张有档案的样本票跑，否则呈现路径成死代码）。
  const withPrice = pickStock((s) => s.forecast?.price && !s.forecast.price.verdict, ['SVL.AX', 'ARU.AX'])
  const noPrice = pickStock((s) => !s.forecast?.price, ['0011.HK'])
  const l2Rank1 = byTicker('PLS.AX') // L2 strong 占 rank-1 + 首要驱动徽标落 L2 行特例（设计稿）
  let emptyStk = byTicker('VXR.AX') // eligible=0 全空态（本地库实测：五层全 none，basis=0）
  if (!withPrice || !noPrice) {
    checks.push({ name: 'A 系列·前置', ok: false, detail: `本地库缺形态样本：withPrice=${withPrice?.tickers?.[0] ?? '无'} noPrice=${noPrice?.tickers?.[0] ?? '无'}` })
    return checks
  }
  // ── 层信号样本的**运行时复核**（第二轮；──────
  // 缺陷：C11/L5 空态分支的样本原写死 `HMG.AX`（注释称 实测 eligible=0 且 basis=2）。
  // 但那是**数据快照**而非不变量：实测 `GET /api/stock/layer-signals?ticker=HMG.AX`
  // 返回 L1 `direction=mixed / strength=weak` ⇒ eligible(L1)=1，页面因此进入"非空态"分支，
  // 与判据断言的空态分支不符 —— 三条判据（L5 空态文案 / L5 无徽章无强度 / C11 展开态分叉）
  // 在前提不成立时"照样断言"，属**样本前提失效型假红**。
  // 现口径：① 逐只探测（偏好 HMG.AX 仍排第一）；② 前提成立才用它；
  //        ③ **一只都找不到 ⇒ 判红并写明前提失效**（不静默跳过——那会让断言面凭数据消失）。
  // 探测上限 12 次（layer-signals 端点 60/min 限流，12 次安全）。
  const probeLayerSample = async (cand) => {
    const tk = String(cand?.tickers?.[0] ?? '')
    if (!tk) return { ok: false, why: '无 ticker' }
    try {
      const r = await fetch(`http://localhost:8787/api/stock/layer-signals?ticker=${encodeURIComponent(tk)}`, { signal: AbortSignal.timeout(15_000) })
      if (!r.ok) return { ok: false, why: `HTTP ${r.status}` }
      const sigs = (await r.json()).signals ?? []
      const eligible = lsRank(sigs).length
      const basis = lsBasisCount(sigs)
      return { ok: eligible === 0 && basis > 0, why: `eligible=${eligible} basis=${basis}` }
    } catch (err) {
      return { ok: false, why: String(err?.message ?? err).slice(0, 60) }
    }
  }
  if (!emptyStk) {
    // 兜底：无事件的票逐只探测 eligible=0（上限 4 次，防撞 layer-signals 60/min 限流）
    // ⚠ 后 state 不下发 events ⇒ 判据改用 eventTotal（旧 `s.events?.length` 恒为 0
    //   会让「有事件」与「无事件」两组候选互相污染）。
    for (const cand of stocks.filter((s) => Number(s.eventTotal ?? 0) === 0).slice(0, 4)) {
      try {
        const r = await fetch(`http://localhost:8787/api/stock/layer-signals?ticker=${encodeURIComponent(cand.tickers[0])}`, { signal: AbortSignal.timeout(15_000) })
        if (r.ok && lsRank((await r.json()).signals ?? []).length === 0) { emptyStk = cand; break }
      } catch { /* 探测失败换下一只 */ }
    }
  }
  let c11Stk = null
  const c11Tried = []
  {
    const prefer = byTicker('HMG.AX') // 历史偏好样本（前提成立时仍优先，保持读数可比）
    const cands = [prefer, ...stocks.filter((s) => Number(s.eventTotal ?? 0) > 0)].filter(Boolean)
    const seen = new Set()
    for (const cand of cands) {
      const tk = String(cand.tickers?.[0] ?? '')
      if (!tk || seen.has(tk)) continue
      seen.add(tk)
      if (c11Tried.length >= 12) break
      const v = await probeLayerSample(cand)
      c11Tried.push(`${tk}: ${v.why}`)
      if (v.ok) { c11Stk = cand; break }
    }
  }
  checks.push({
    name: 'C11 样本·运行时复核',
    ok: Boolean(c11Stk),
    detail: c11Stk
      ? `选定 ${c11Stk.tickers?.[0]}（${c11Tried[c11Tried.length - 1]}）——「eligible=0 且 basis>0」前提已运行时复核（探测 ${c11Tried.length} 只）`
      : `本地库已无「eligible=0 且 basis>0」样本：探测 ${c11Tried.length} 只全不满足（${c11Tried.slice(0, 6).join(' · ')}）——C11/L5 空态分支无法验证，按失败计（前提失效，不静默跳过）`,
  })
  // 并购视角综述折叠区样本（前端 增补；既定
  // 呈现面方案 A——信号位折叠区，承接收纳人确定：只有 maSignal 存在时渲染，无信号不显示）
  // revGen=ma 信号存在 + review 已生成（LRV.AX 本地库实测）；revNotGen=ma 信号存在 +
  // review 未生成（IGO.AX 实测 ——0857.HK 同类可换但页面更重：大字头票在
  // 高负载环境偶发 30s 渲染超时，选轻页降低测量抖动）；revNone=ma 无信号全空态票
  // （600111.SS）断言折叠区整行不渲染。
  // 生成态是数据库可变状态（外部管理员手动生成会翻转），样本在时动态核定——
  // 候选逐只探测「ma 有信号 ∧ review 状态符合」，探测失败如实降级（见处）。
  let revGen = byTicker('LRV.AX')
  let revNotGen = byTicker('IGO.AX')
  const revNone = byTicker('600111.SS')

  const tab = await cdpTimed(browser.newPage(), 'newPage')
  const env = await attachPage(tab)
  // 首访态起点：清交易员 IA 记忆键（见 resetIaMemory 注释——残留会让深档/分析块带展开态
  // 进页面，#forecast 被推下首屏，A2b/A1 链式闸假红）
  await goto(tab, BASE + '/terminal/hk')
  await resetIaMemory(tab)
  // response 监听捕获页面真实层信号载荷（S 系列比对基准；不二次请求撞限流桶）
  const payloads = new Map()
  const fallbackFetches = []
  tab.on('response', (res) => {
    const u = res.url()
    if (!u.includes('/api/stock/layer-signals')) return
    try {
      res.json().then((p) => payloads.set(String(new URL(u).searchParams.get('ticker') ?? '').toUpperCase(), p)).catch(() => {})
    } catch { /* 非 JSON 忽略 */ }
  })
  const payloadFor = async (ticker) => {
    const t = String(ticker).toUpperCase()
    if (payloads.has(t)) return payloads.get(t)
    const got = await evalIn(tab, `(async () => { const r = await fetch('/api/stock/layer-signals?ticker=${encodeURIComponent(t)}'); return r.ok ? r.json() : null })()`).catch(() => null)
    if (got) fallbackFetches.push(t)
    return got
  }

  const snapshot = () => evalIn(tab, `(() => {
    const card = document.querySelector('section[aria-label="五层归因"]')
    if (!card) return null
    const fc = document.getElementById('forecast')
    const btn = card.querySelector('button')
    const rows = [...card.querySelectorAll('ul > li')].map((li) => {
      const spans = [...li.querySelectorAll('span')]
 // 层键改读 data-layer（：用户可见文案不再有 L{n} 前缀，技术键只进属性）
      const layerAttr = li.getAttribute('data-layer')
      const badge = spans.find((s) => /^(利好|利空|交织)$/.test(s.textContent.trim()))
      const mt = spans.find((s) => s.textContent.trim() === '首要驱动')
      const strength = spans.find((s) => /^(强|中|弱)$/.test(s.textContent.trim()))
      const short = spans.find((s) => /^(公司本体|关联方|同行业|大盘|宏观)$/.test(s.textContent.trim()))
      const summary = li.querySelector('span.truncate')
      return {
        layer: layerAttr ?? null,
        badge: badge ? badge.textContent.trim() : null,
        badgeCls: badge ? badge.className : null,
        mtVisible: mt ? getComputedStyle(mt).visibility !== 'hidden' : null,
        strength: strength ? strength.textContent.trim() : null,
        short: short ? short.textContent.trim() : null,
        summary: summary ? summary.textContent.trim() : null,
      }
    })
    const r = card.getBoundingClientRect()
 // 深度档案卡（ 链式闸）：档案卡插在五层与 #forecast 之间，间距断言改为链条
    const prof = document.querySelector('section[aria-label="深度档案"]')
    const pr = prof ? prof.getBoundingClientRect() : null
    return {
      text: card.innerText,
      rectTop: r.top, rectBottom: r.bottom, rectHeight: r.height,
      forecastTop: fc ? fc.getBoundingClientRect().top : null,
      profileRect: pr ? { top: pr.top, bottom: pr.bottom, height: pr.height } : null,
      expanded: btn ? btn.getAttribute('aria-expanded') : null,
      btnHeight: btn ? btn.getBoundingClientRect().height : null,
      rows,
      classNames: [...card.querySelectorAll('*')].map((e) => e.className).filter((c) => typeof c === 'string' && c),
    }
  })()`)

  const runStock = async (stock, label) => {
    const url = BASE + urlOf(stock)
    const ticker = stock.tickers[0]
    await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
    await goto(tab, url)
    const readyWait = await waitFor(tab, `document.querySelector('section[aria-label="五层归因"] button:not([disabled])') !== null`, WAIT_MS)
    const readyMs = readyWait.ms
    await sleep(300)
    const dom = await snapshot()
    const payload = await payloadFor(ticker)
    const out = []
    const push = (name, ok, detail, note) => out.push({ name, ok, detail, note, res: '1280x800' })
    {
      const renderOk = readyMs >= 0 && dom != null
      const errTail = readyWait.lastError ? `；最后错误：${String(readyWait.lastError.message).slice(0, 90)}` : ''
      push(`渲染(${label})`, renderOk, renderOk ? ''
        : (readyMs < 0 ? `${Math.round(WAIT_MS / 1000)}s 超时卡片未就绪（URL=${readyWait.url}，已过断言 ${out.length} 项）${errTail}` : '卡片 snapshot 返回 null'),
        `卡片就绪 ${readyMs}ms`)
    }
    if (!payload) { push(`载荷契约(${label})`, false, '未捕获 layer-signals 响应且回退 fetch 失败'); return out }
    const sigs = payload.signals ?? []
    const contractOk = sigs.length === 5 && ['L1', 'L2', 'L3', 'L4', 'L5'].every((l, i) => sigs[i]?.layer === l)
    push(`载荷契约(${label})`, contractOk, `signals=${sigs.length} 层序=${sigs.map((s) => s.layer).join(',')}`, `mainTension=${payload.mainTension ? '有' : 'null'}`)
    if (!dom) return out
    // B2（首屏压缩 C 档，确定清单）：默认态 top-2 → top-1——只显 rank-1 最强层
    const expected = lsPickTop2(sigs).slice(0, 1)
    const n = lsBasisCount(sigs)

    // S1/S2 挑选规则：S1=行集相等、S2=序列相等（次序敏感），同一次 DOM 比对得出
    const domLayers = dom.rows.map((r) => r.layer).filter(Boolean)
    const expLayers = expected.map((s) => s.layer)
    const s2ok = domLayers.length === expLayers.length && expLayers.every((l, i) => domLayers[i] === l)
    push(`S1/S2 挑选规则(${label})`, s2ok, `期望 [${expLayers.join(',')}] → DOM [${domLayers.join(',')}]`, `eligible=[${lsRank(sigs).map((s) => s.layer).join(',')}]`)

    // S3 摘要源：L2 取 channel 截断、其余层取 evidence[0].title 截断（≤24 全角字符）
    let s3ok = s2ok
    let s3detail = ''
    if (s2ok) {
      for (let i = 0; i < expected.length; i++) {
        const expTxt = lsClip24(lsZhEnum(lsSummaryOf(expected[i])))
        if (dom.rows[i].summary !== expTxt) {
          s3ok = false
          s3detail += ` row${i}(${expected[i].layer}) 期望「${expTxt.slice(0, 18)}」≠ DOM「${(dom.rows[i].summary ?? '').slice(0, 18)}」;`
        } else if (expected[i].layer === 'L2' && dom.rows[i].summary !== lsClip24(lsZhEnum(expected[i].channel ?? ''))) {
          s3ok = false
          s3detail += ` row${i} L2 摘要非 channel 截断;`
        }
      }
    } else { s3detail = 'S2 未过，S3 不作比对（不静默降级为跳过）' }
    push(`S3 摘要源(${label})`, s3ok, s3detail || '行摘要 = 规范源截断', '')

    // M1 徽章 class 三态 / M4 层短名固定表 / M5 强度档（与载荷逐行比对）
    let m1ok = s2ok, m4ok = s2ok, m5ok = s2ok, mtok = s2ok
    const m1d = [], m4d = [], m5d = []
    if (s2ok) {
      for (let i = 0; i < expected.length; i++) {
        const row = dom.rows[i]
        const s = expected[i]
        const wantText = LS_BADGE_TEXT[s.direction]
        const wantCls = LS_BADGE_CLS[s.direction]
        if (row.badge !== wantText) { m1ok = false; m1d.push(`row${i}(${s.layer}) 徽章文本「${row.badge}」≠「${wantText}」`) }
        if (row.badge && wantCls && !wantCls.every((c) => (row.badgeCls ?? '').includes(c))) {
          m1ok = false
          m1d.push(`row${i}(${s.layer}) class 缺 ${wantCls.filter((c) => !(row.badgeCls ?? '').includes(c)).join(',')}`)
        }
        // C5 反向断言（复验）：卡内 up/down 徽章不得再带 bg-*/10 底色
        // （正/负背离会叠卡片 paper2/40 复合底把文字对比度推到 4.4 红线以下）
        if (row.badge && /bg-(up|down)/.test(row.badgeCls ?? '')) {
          m1ok = false
          m1d.push(`row${i}(${s.layer}) 仍带 bg-*/10 底色（C5 卡内去底色契约）`)
        }
        if (LS_SHORT[s.layer] !== row.short) { m4ok = false; m4d.push(`row${i}(${s.layer}) 短名「${row.short}」≠「${LS_SHORT[s.layer]}」`) }
        if (row.strength !== LS_STRENGTH_LABEL[s.strength]) { m5ok = false; m5d.push(`row${i}(${s.layer}) 强度「${row.strength}」≠「${LS_STRENGTH_LABEL[s.strength]}」`) }
      }
      // 首要驱动徽标（对齐 F3b）：徽标 = 服务端 mainTension 非 null 的
      // rank-1 落位——服务端口径改为方向层 |score| 最高、层间信源均弱 → null，null 时前端
      // 不挂徽标（弱层不冒充首要驱动）并出诚实空态短句「暂无首要驱动（层间信源均弱）」。
      // 有行且 mainTension 非 null → row0 可见、其余不可见；有行但 mainTension=null →
      // 全部不可见 + 空态短句在场；全空态（0 行）真空通过（由 L5 断言覆盖）。
      if (expected.length > 0) {
        if (payload.mainTension) {
          if (dom.rows[0]?.mtVisible !== true) mtok = false
          if (dom.rows.slice(1).some((r) => r.mtVisible === true)) mtok = false
        } else {
          if (dom.rows.some((r) => r.mtVisible === true)) mtok = false
          if (!dom.text.includes('暂无首要驱动（层间信源均弱）')) mtok = false
        }
      }
    }
    push(`M1 徽章类(${label})`, m1ok, m1d.join(';') || '徽章 class 与方向三态一致', '')
    push(`M4 层短名(${label})`, m4ok, m4d.join(';') || 'L{n}+短名 = 固定表', '')
    push(`M5 强度档(${label})`, m5ok, m5d.join(';') || '强度档与载荷一致', '')
    push(`首要驱动徽标(${label})`, mtok, expected.length > 0
      ? (payload.mainTension
        ? 'mainTension 非 null → rank-1 行 brass 徽标可见、其余行不可见'
        : 'mainTension=null → 无徽标 + 空态短句「暂无首要驱动（层间信源均弱）」')
      : '全空态 0 行真空通过（无徽标由 L5 断言覆盖）', '')

    // M2 词汇隔离：卡片 DOM 内不得出现「看涨/看跌/横盘」与 ▲/▼ 字形
    const m2ok = dom.rows.every((r) => r.badge == null || Object.values(LS_BADGE_TEXT).includes(r.badge))
      && !/看涨|看跌|横盘|▲|▼/.test(dom.text)
    push(`M2 词汇隔离(${label})`, m2ok, m2ok ? '徽章 ∈ {利好,利空,交织}，无行情/价格预测词汇与箭头' : `徽章异常或卡片文本泄漏：${dom.text.split('\n')[0]}`)

    // M3 零新造色值：卡片全部颜色 class 字面 token ∈ tailwind colors 键集
    const colorKeys = tailwindColorKeys()
    const badTokens = []
    for (const cn of dom.classNames) {
      for (const tok of String(cn).split(/\s+/)) {
        const m = tok.match(/^(bg|text|border)-(.+)$/)
        if (!m) continue
        const base = m[2].split('/')[0]
        if (base.startsWith('[')) continue // 任意值（text-[11px] 字号），非颜色
        if (LS_STRUCTURAL_CLS.has(base)) continue
        if (!colorKeys.includes(base)) badTokens.push(tok)
      }
    }
    push(`M3 零新造色值(${label})`, badTokens.length === 0, badTokens.length ? `越界 token：${[...new Set(badTokens)].join(',')}` : `颜色 token ⊆ {${colorKeys.join(',')}}`)

    // N/5 层有数据计数（N = strength≠none 层数，含 direction=unknown 层；文案去“有依据”）
    let countOk, countDetail
    if (expected.length === 0) { countOk = dom.text.includes('查看五层'); countDetail = '全空态按钮文案「查看五层」' }
    else { countOk = dom.text.includes(`展开全部五层 · ${n}/5 层有数据（可展开）`); countDetail = `按钮文案「展开全部五层 · ${n}/5 层有数据（可展开）」` }
    push(`N/5 计数(${label})`, countOk, countOk ? countDetail : `未匹配（卡片头行实际：${(dom.text.split('\n')[0] || '').slice(0, 30)}）`)

    // A1 增量回归闸·链式（设计稿 L1 + 调和提案口径改写
    // 空盒税适配——无 project 行的票档案卡整卡不渲染）
    // 档案卡存在 → 五层卡→档案卡 ∈ [8,20] 且 档案卡→#forecast ∈ [8,20]；
    // 档案卡不存在（空盒票）→ 断言卡确实不渲染 + 五层卡→#forecast 配对坍缩 gap ∈ [8,20]
    const pr = dom.profileRect
    const gap1 = pr != null ? pr.top - dom.rectBottom : null
    const gap2 = dom.forecastTop != null && pr != null ? dom.forecastTop - pr.bottom : null
    const gapLF = dom.forecastTop != null ? dom.forecastTop - dom.rectBottom : null
    const a1ok = dom.rectHeight <= 125 && (pr != null
      ? gap1 != null && gap1 >= 8 && gap1 <= 20 && gap2 != null && gap2 >= 8 && gap2 <= 20
      : gapLF != null && gapLF >= 8 && gapLF <= 20)
    push(`A1 增量回归闸·链式(${label})`, a1ok,
      `五层高 ${dom.rectHeight.toFixed(1)}px（≤125）· ${pr != null
        ? `五层→档案 ${gap1 == null ? 'N/A' : gap1.toFixed(1)}px · 档案→#forecast ${gap2 == null ? 'N/A' : gap2.toFixed(1)}px（均 [8,20]）`
        : `档案卡不存在（P2-9 空盒票）· 五层→#forecast ${gapLF == null ? 'N/A' : gapLF.toFixed(1)}px（[8,20]）`}`)
    // L2b 保留注记（设计稿断言 B）：卡高 ≤130px
    push(`L2b 卡高≤130(${label})`, dom.rectHeight <= 130, `卡高 ${dom.rectHeight.toFixed(1)}px`)

    // 分形态首屏闸（只在指定形态票上跑一次）
    // D6/A2b′（首屏 C 档复核条件 1）：C 档已选档「#forecast 完整首屏 ≤800」并
    // #forecast 区块顶 ≤800（dom.forecastTop，采集脚本已有）。
    if (stock === withPrice) {
      const ftOk = dom.forecastTop != null && dom.forecastTop <= 800
      push(`A2b #forecast 顶≤800(${label})`, dom.rectTop <= 800 && ftOk,
        dom.rectTop <= 800 && ftOk
          ? `#forecast.top ${dom.forecastTop.toFixed(1)}px ≤800（card.top ${dom.rectTop.toFixed(1)}px）`
          : `#forecast.top ${dom.forecastTop == null ? 'N/A' : dom.forecastTop.toFixed(1)}px（≤800）· card.top ${dom.rectTop.toFixed(1)}px（≤800）`)
    }
    if (stock === noPrice) {
      // A2a 口径改写（维护确定 调和提案 1：增量闸 = 档案卡顶 ≤756
      // 空盒税适配：无价格预测形态样本 0011.HK 无 project 行 → 档案卡整卡
      // 不渲染（原「暂无项目档案」空态卡 ≈65px/票 一并消失），756 闸无卡可验——
      // 改验 ①档案卡确实不存在（契约）②五层卡→#forecast 链条 gap ∈ [8,20]（紧凑等价）。
      const profTop = pr != null ? pr.top : null
      const noCard = pr === null
      const gapLF = dom.forecastTop != null ? dom.forecastTop - dom.rectBottom : null
      push(`A2a 档案卡不存在(${label})`, noCard && gapLF != null && gapLF >= 8 && gapLF <= 20,
        `档案卡=${noCard ? '不存在（P2-9 空盒票预期）' : `存在 ${profTop?.toFixed(1)}px（违规）`} · 五层→#forecast ${gapLF == null ? 'N/A' : gapLF.toFixed(1)}px（[8,20]）`, '无价格预测形态；#forecast 完整性闸（A2b ≤800）只对价格形态票生效')
    }

    // L4 展开/URL/刷新 + L3 375 窄屏（只在有价格预测票上跑一次，避免重复导航）
    if (stock === withPrice) {
      const exp = await evalIn(tab, `(async () => {
        const card = document.querySelector('section[aria-label="五层归因"]')
        const btn = card && card.querySelector('button')
        if (!btn || btn.disabled) return { ok: false, detail: '头行按钮不存在或 disabled' }
        const before = location.href
        btn.click()
        await new Promise((r) => setTimeout(r, 500))
        const layers = [...card.querySelectorAll('ul > li[data-layer]')].map((li) => li.getAttribute('data-layer'))
        const guide = [...card.querySelectorAll('p[title]')].map((p) => p.textContent.trim())
        const emptyRowStrength = [...card.querySelectorAll('ul > li')]
          .filter((li) => li.innerText.includes('暂无依据'))
          .some((li) => [...li.querySelectorAll('span')].some((s) => /^(强|中|弱)$/.test(s.textContent.trim())))
        return { ok: layers.join(',') === 'L1,L2,L3,L4,L5', layers: layers.join(','), guideLen: guide.length, urlSame: location.href === before, url: location.href, emptyRowStrength }
      })()`)
      push(`L4 展开五层(${label})`, exp.ok, `DOM 层序 ${exp.layers}（固定 L1→L5）`, `mainTension 引导行 ${exp.guideLen} 条`)
      push(`L4 URL 不变(${label})`, exp.urlSame === true, `展开后 URL=${exp.url}`)
      push(`M5 展开态空行无强度(${label})`, !exp.emptyRowStrength, exp.emptyRowStrength ? '「暂无依据」行出现 强/中/弱 强度档' : '空行无强度档')
      await goto(tab, url)
      await waitFor(tab, `document.querySelector('section[aria-label="五层归因"] button:not([disabled])') !== null`, WAIT_MS)
      await sleep(300)
      const back = await evalIn(tab, `(() => {
        const card = document.querySelector('section[aria-label="五层归因"]')
        const btn = card && card.querySelector('button')
        return { expanded: btn ? btn.getAttribute('aria-expanded') === 'true' : null, rows: card ? card.querySelectorAll('ul > li').length : -1 }
      })()`)
      push(`L4 刷新回默认态(${label})`, back.expanded === false && back.rows <= 2, `刷新后 expanded=${back.expanded} 行数=${back.rows}（≤2）`)
      await cdpTimed(tab.setViewport({ width: 375, height: 667, deviceScaleFactor: 1, isMobile: false }), 'setViewport 375x667')
      await sleep(700)
      const m375 = await evalIn(tab, `(() => {
        const d = document
        const btn = document.querySelector('section[aria-label="五层归因"] button')
        return { scrollW: d.scrollingElement ? d.scrollingElement.scrollWidth : 0, innerW: window.innerWidth, btnH: btn ? btn.getBoundingClientRect().height : null }
      })()`)
      push(`L3 375 零溢出(${label})`, m375.scrollW <= m375.innerW + 1, `scroll ${m375.scrollW}/${m375.innerW}`)
      push(`L3 头行命中≥36px(${label})`, m375.btnH != null && m375.btnH >= 36, `头行高 ${m375.btnH == null ? 'N/A' : m375.btnH.toFixed(1)}px`)
      await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
      await sleep(300)
    }

    // L5 空态（eligible=0）口径（C11 分叉，复验）：basisCount=0 →
    // 「暂无足够依据」；basisCount>0 → 「有依据但方向暂不可判，展开查看」。
    // 不编造：默认态无方向徽章/首要驱动徽标/强度档且零行；展开态按 basis 分叉断言。
    if (stock === emptyStk || stock === c11Stk) {
      const wantCopy = n > 0 ? '有依据但方向暂不可判，展开查看' : '暂无足够依据'
      const otherCopy = n > 0 ? '暂无足够依据' : '有依据但方向暂不可判'
      const textOk = dom.text.includes(wantCopy)
      const textNotOther = !dom.text.includes(otherCopy)
      const noRows = dom.rows.length === 0
      const noBadge = !/利好|利空|交织|首要驱动/.test(dom.text)
      const noStrength = !/强|中|弱/.test(dom.text)
      push(`L5 空态文案(${label})`, textOk && textNotOther && noRows, `basis=${n} · 行数=${dom.rows.length} · 期望「${wantCopy}」=${textOk} · 串台另一分叉=${!textNotOther}`, '')
      push(`L5 无徽章无强度(${label})`, noBadge && noStrength, noBadge && noStrength ? '默认态无方向徽章/首要驱动徽标/强度档' : `badge=${noBadge ? '无' : '有'} strength=${noStrength ? '无' : '有'}`)
      const exp = await evalIn(tab, `(async () => {
        const card = document.querySelector('section[aria-label="五层归因"]')
        const btn = card && card.querySelector('button')
        if (!btn || btn.disabled) return { layers: '', guide: 0, allEmpty: false, anyBadge: false, anyStrength: false, ok: false }
        btn.click()
        await new Promise((r) => setTimeout(r, 500))
        const lis = [...card.querySelectorAll('ul > li')]
        const layers = [...card.querySelectorAll('ul > li[data-layer]')].map((li) => li.getAttribute('data-layer'))
        const guide = card.querySelectorAll('p[title]').length
        const allEmpty = lis.every((li) => li.innerText.includes('暂无依据'))
        const anyBadge = /利好|利空|交织|首要驱动/.test(card.innerText)
 // 强度档两形态（R2 展示批 ）：方向已判定 → 裸强度词；方向未判定 →
        // 「依据词·强度」（如「密度·强」，与 src/modules/present/lib/layerSignals.ts strengthDisplay 同口径）
        const anyStrength = lis.some((li) => [...li.querySelectorAll('span')].some((s) => /^(强|中|弱)$|^(事件|结构|密度|幅度)·(强|中|弱)$/.test(s.textContent.trim())))
        const seqOk = layers.join(',') === 'L1,L2,L3,L4,L5'
        // 逐层强度档（R2 机检用）：文本 + title（仅层行，不含 L2 并购动机/综述附加行）
        const strengthRows = lis.filter((li) => li.getAttribute('data-layer')).map((li) => {
          const sp = [...li.querySelectorAll('span')].find((s) => /^(强|中|弱)$|^(事件|结构|密度|幅度)·(强|中|弱)$/.test(s.textContent.trim()))
          return { layer: li.getAttribute('data-layer'), text: sp ? sp.textContent.trim() : null, title: sp ? (sp.getAttribute('title') || '') : '' }
        })
        return { layers: layers.join(','), guide, allEmpty, anyBadge, anyStrength, strengthRows, ok: seqOk }
      })()`)
      if (n === 0) {
        push(`L5 展开态全空(${label})`, exp.ok && exp.allEmpty && exp.guide === 0, `层序 ${exp.layers} · 五层全空=${exp.allEmpty} · 引导行=${exp.guide}`, 'mainTension=null 不渲染引导行')
      } else {
        // C11 n>0 展开态：L1→L5 五行齐全、有依据层有强度档（weak=弱/strong=强）、
        // eligible=0 ⇒ 无方向徽章/首要驱动（方向可算的层才渲染徽章）
        push(`C11 展开态分叉(${label})`, exp.ok && exp.anyStrength && !exp.allEmpty && !exp.anyBadge, `层序 ${exp.layers} · 有依据层强度档=${exp.anyStrength} · 全空=${exp.allEmpty} · 徽章=${exp.anyBadge ? '有(违规)' : '无'}`, '')
        // R2 方向/强度视觉分离（盲测修订批）：方向未判定层（direction=unknown
        // 且 strength≠none）强度档必须是「依据词·强度」且带「方向未判定」title——
        // 盲测「L3 产业 强」被读成强烈看多的靶点。依据词表与 lib/layerSignals.ts
        // STRENGTH_BASIS_META 同口径（改词表必须两边同步）。
        const r2Basis = { L1: '事件', L2: '结构', L3: '密度', L4: '幅度', L5: '事件' }
        const r2Want = sigs.map((s) => {
          const lab = LS_STRENGTH_LABEL[s.strength]
          if (!lab) return { layer: s.layer, text: null, title: false }
          if (s.direction !== 'unknown') return { layer: s.layer, text: lab, title: false }
          return { layer: s.layer, text: r2Basis[s.layer] + '·' + lab, title: true }
        })
        const r2Dom = new Map((exp.strengthRows ?? []).map((r) => [r.layer, r]))
        const r2d = []
        for (const w of r2Want) {
          const got = r2Dom.get(w.layer)
          if (!got) { r2d.push(`${w.layer} 层行缺失`); continue }
          if ((got.text ?? null) !== w.text) r2d.push(`${w.layer} 强度「${got.text ?? '无'}」≠「${w.text ?? '无'}」`)
          if (w.title && !String(got.title).includes('方向未判定')) r2d.push(`${w.layer} title 缺「方向未判定」（实际「${got.title}」）`)
        }
        push(`R2 方向/强度分离(${label})`, r2d.length === 0, r2d.join(';') || '未判定层=依据词·强度+方向未判定 title；已判定层=裸强度词', '')
      }
    }
    return out
  }

  // 并购视角综述折叠区（前端，既定 呈现面 A）
  // 直接经 /api/stock/motive-review 直读契约做比对基准（游客面：无 admin token，
  // 断言各状态的只读渲染；管理
  // 手工面覆盖）。
  const reviewApiFor = async (ticker) => {
    try {
      const r = await fetch(`http://localhost:8787/api/stock/motive-review?ticker=${encodeURIComponent(ticker)}`, { signal: AbortSignal.timeout(15_000) })
      return r.ok ? await r.json() : null
    } catch { return null }
  }
  const m3BadTokensOf = (classNames) => {
    const colorKeys = tailwindColorKeys()
    const bad = []
    for (const cnStr of classNames) {
      for (const tok of String(cnStr).split(/\s+/)) {
        const m = tok.match(/^(bg|text|border)-(.+)$/)
        if (!m) continue
        const base = m[2].split('/')[0]
        if (base.startsWith('[') || LS_STRUCTURAL_CLS.has(base)) continue
        if (!colorKeys.includes(base)) bad.push(tok)
      }
    }
    return [...new Set(bad)]
  }
  const runReviewSample = async (stock, label, expect) => {
    const url = BASE + urlOf(stock)
    const ticker = stock.tickers[0]
    const out = []
    const push = (name, ok, detail, note) => out.push({ name, ok, detail, note, res: '1280x800' })
    await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
    await goto(tab, url)
    let ready = await waitFor(tab, `document.querySelector('section[aria-label="五层归因"] button:not([disabled])') !== null`, 30_000)
    if (ready.ms < 0) {
      // 环境型：长命 tab 连续导航偶发 30s 渲染超时（两次全量复跑均在此步复现，机器
      // 高负载；孤立探针同序导航 1s 就绪）——块内二次导航一次重验；仍失败 = 真实失败。
      await goto(tab, url)
      ready = await waitFor(tab, `document.querySelector('section[aria-label="五层归因"] button:not([disabled])') !== null`, 30_000)
    }
    push(`综述·渲染(${label})`, ready.ms >= 0, ready.ms >= 0 ? '' : `30s 超时五层卡未就绪（二次导航重验后仍失败 @ ${ready.url}，last=${String(ready.lastError ?? '').slice(0, 80)}）`, `就绪 ${ready.ms}ms`)
    if (ready.ms < 0) return out
    const api = await reviewApiFor(ticker)
    const apiTitle = api?.review?.title ?? ''
    // 展开五层卡 → 综述行存在（ma 信号存在才渲染——维护确定口径）
    const row = await evalIn(tab, `(async () => {
      const card = document.querySelector('section[aria-label="五层归因"]')
      if (!card) return { ok: false, detail: '卡不存在' }
      const btn = card.querySelector('button')
      if (!btn || btn.disabled) return { ok: false, detail: '头行按钮不可用' }
      btn.click()
      await new Promise((r) => setTimeout(r, 800))
      const li = [...card.querySelectorAll('ul > li')].find((x) => x.innerText.includes('并购视角综述'))
      return { ok: Boolean(li), text: li ? li.innerText : null }
    })()`)
    push(`综述行(${label})`, row.ok, row.ok ? '行存在（承接并购动机标签行）' : `行不存在：${row.detail ?? ''}`)
    if (!row.ok) return out
    // 等 GET 落定（徽标 加载中 → 已生成/未生成）
    const settle = await evalIn(tab, `(async () => {
      const card = document.querySelector('section[aria-label="五层归因"]')
      const li = [...card.querySelectorAll('ul > li')].find((x) => x.innerText.includes('并购视角综述'))
      if (!li) return { ok: false, text: '' }
      for (let i = 0; i < 40 && li.innerText.includes('加载中'); i++) await new Promise((r) => setTimeout(r, 250))
      return { ok: true, text: li.innerText }
    })()`)
    const gotBadge = settle.ok ? (settle.text.match(/已生成|未生成|加载中/) ?? ['未落定'])[0] : '未落定'
    push(`综述徽标(${label})`, settle.ok && (expect.generated ? gotBadge === '已生成' : gotBadge === '未生成'),
      `徽标="${gotBadge}"（期望 ${expect.generated ? '已生成' : '未生成'}）`)
    // 展开综述行 → 已生成：title+正文段落（依据链/缺口/边界句）；未生成：诚实空态文案
    const exp = await evalIn(tab, `(async () => {
      const card = document.querySelector('section[aria-label="五层归因"]')
      const li = [...card.querySelectorAll('ul > li')].find((x) => x.innerText.includes('并购视角综述'))
      const rowBtn = li && li.querySelector('button')
      if (!rowBtn) return { ok: false, text: '', cls: [], adminBtns: -1 }
      rowBtn.click()
      await new Promise((r) => setTimeout(r, 500))
      const cls = [...li.querySelectorAll('*')].map((e) => e.className).filter((c) => typeof c === 'string' && c)
      return {
        ok: true, text: li.innerText, cls,
        adminBtns: [...li.querySelectorAll('button')].filter((b) => /生成综述|重新生成/.test(b.textContent)).length,
      }
    })()`)
    if (expect.generated) {
      push(`综述正文(${label})`,
        exp.ok && Boolean(apiTitle) && exp.text.includes(apiTitle) && exp.text.includes('依据链：') && exp.text.includes('缺口与边界：') && exp.text.includes('本综述基于站内动机信号，不构成 A→B 配对判断'),
        `title 出现=${exp.ok && apiTitle ? exp.text.includes(apiTitle) : 'API 无 title'} · 三段结构=${exp.ok && exp.text.includes('依据链：') && exp.text.includes('缺口与边界：')} · 能力边界句=${exp.ok && exp.text.includes('本综述基于站内动机信号，不构成 A→B 配对判断')}`)
    } else {
      push(`综述正文(${label})`,
        exp.ok && exp.text.includes('暂无并购视角综述') && exp.text.includes('本综述基于站内动机信号，不构成 A→B 配对判断') && !exp.text.includes('依据链：'),
        `空态句=${exp.ok && exp.text.includes('暂无并购视角综述')} · 能力边界句=${exp.ok && exp.text.includes('本综述基于站内动机信号，不构成 A→B 配对判断')} · 无正文段=${exp.ok && !exp.text.includes('依据链：')}`)
    }
    push(`综述·游客无管理按钮(${label})`, exp.ok && exp.adminBtns === 0, `管理按钮数=${exp.adminBtns}（游客应为 0）`)
    const bad = m3BadTokensOf(exp.cls)
    push(`综述 M3 零新造色(${label})`, bad.length === 0, bad.length ? `越界 token：${bad.join(',')}` : '颜色 token ⊆ 既有键集')
    // 375 展开态零溢出 + 字号 ≥11（正文自然换行，不撑破视口）。
    // 注意：终端页在视口切换时会重挂载五层卡（本地展开态复位——既有 L3 默认态
    // 断言同款行为，实测 exp 状态在 setViewport 后清零）——先重新展开
    // 卡与综述行再测量，否则断言会空转（minFont 99/行不存在）。
    await cdpTimed(tab.setViewport({ width: 375, height: 667, deviceScaleFactor: 1, isMobile: false }), 'setViewport 375x667')
    await sleep(600)
    const m375 = await evalIn(tab, `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      const d = document
      const card = document.querySelector('section[aria-label="五层归因"]')
      if (!card) return { ok: false, scrollW: 0, innerW: 0, worst: null, minFont: 99 }
      const btn = card.querySelector('button')
      if (btn && !btn.disabled && btn.getAttribute('aria-expanded') !== 'true') { btn.click(); await wait(700) }
      const li = [...card.querySelectorAll('ul > li')].find((x) => x.innerText.includes('并购视角综述'))
      if (!li) return { ok: false, scrollW: d.scrollingElement ? d.scrollingElement.scrollWidth : 0, innerW: window.innerWidth, worst: null, minFont: 99 }
      const rowBtn = li.querySelector('button')
      if (rowBtn && rowBtn.getAttribute('aria-expanded') !== 'true') { rowBtn.click(); await wait(500) }
      let worst = null, minFont = 99
      for (const el of li.querySelectorAll('*')) {
        const r = el.getBoundingClientRect()
        if (r.width > 1 && (r.right > window.innerWidth + 1 || r.left < -1)) worst = { tag: el.tagName, right: Math.round(r.right) }
        const fs = parseFloat(getComputedStyle(el).fontSize)
        if (fs > 0 && fs < minFont) minFont = fs
      }
      return { ok: true, scrollW: d.scrollingElement ? d.scrollingElement.scrollWidth : 0, innerW: window.innerWidth, worst, minFont }
    })()`)
    push(`综述 375 零溢出(${label})`, m375.ok && m375.scrollW <= m375.innerW + 1 && m375.worst == null,
      `scroll ${m375.ok ? `${m375.scrollW}/${m375.innerW}` : '行不可重挂（卡未展开/综述行缺失）'}${m375.worst ? ` · 越界 ${m375.worst.tag} right=${m375.worst.right}` : ''}${!m375.ok ? ' · 声明失败' : ''}`)
    push(`综述 375 字号≥11(${label})`, m375.ok && m375.minFont >= 11, `最小字号 ${m375.ok ? m375.minFont : '不可重挂'}`)
    await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
    await sleep(300)
    return out
  }
  // 无信号全空态票：ma 信号不存在 → 折叠区整行不渲染
  const runNoneSample = async (stock, label) => {
    const url = BASE + urlOf(stock)
    const out = []
    const push = (name, ok, detail, note) => out.push({ name, ok, detail, note, res: '1280x800' })
    await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
    await goto(tab, url)
    const ready = await waitFor(tab, `document.querySelector('section[aria-label="五层归因"] button:not([disabled])') !== null`, 30_000)
    if (ready.ms < 0) { push(`综述·无信号不渲染(${label})`, false, '30s 超时五层卡未就绪'); return out }
    const exp = await evalIn(tab, `(async () => {
      const card = document.querySelector('section[aria-label="五层归因"]')
      if (!card) return { ok: false, reviewRow: true }
      card.querySelector('button').click()
      await new Promise((r) => setTimeout(r, 800))
      const li = [...card.querySelectorAll('ul > li')].find((x) => x.innerText.includes('并购视角综述'))
      return { ok: true, reviewRow: Boolean(li) }
    })()`)
    push(`综述·无信号不渲染(${label})`, exp.ok && !exp.reviewRow, `综述行=${exp.reviewRow}（应为 false——ma 信号不存在时无入口）`)
    return out
  }

  const stocksToRun = []
  if (withPrice) stocksToRun.push([withPrice, 'A2b·有价格预测'])
  if (noPrice) stocksToRun.push([noPrice, 'A2a·无价格预测'])
  if (l2Rank1 && l2Rank1 !== withPrice && l2Rank1 !== noPrice) stocksToRun.push([l2Rank1, 'L2席位·rank-1'])
  if (emptyStk && emptyStk !== withPrice && emptyStk !== noPrice && emptyStk !== l2Rank1) stocksToRun.push([emptyStk, '全空态'])
  if (c11Stk && c11Stk !== withPrice && c11Stk !== noPrice && c11Stk !== l2Rank1 && c11Stk !== emptyStk) stocksToRun.push([c11Stk, 'C11·有依据方向未知'])
  for (const [stock, label] of stocksToRun) {
    checks.push(...await runStock(stock, `${stock.tickers[0]}·${label}`))
    await sleep(1200) // layer-signals 60/min 限流桶回血（每次导航组件 fetch 1 次）
  }

  // L2 同链邻距分层（后端，维护确定：<50km 邻接 / <150km 近邻）
  // API 契约级显式断言（不导航，直读 8787 与 582 行兜底探测同路由；3 次调用仍在
  // layer-signals 60/min 放宽桶内）：
  //   A) BHP.AX 跨公司近邻证据（RIO pilbara↔Mining Area C 124.3km）出现在 L2 evidence
  //      ——ref adj-*、标题「空间邻接·近邻」+ km 距离、url/date 非空（坐标引用/事实日期）；
  //   B) SVL.AX 同公司对（calico↔kramer 59.1km）剔除——L2 无 adj-* 且保持诚实空态
  //      （无邻距证据不因同国成矿带（cannington↔bowdens 1489km）单独立层）。
  const adjApiFor = async (ticker) => {
    try {
      const r = await fetch(`http://localhost:8787/api/stock/layer-signals?ticker=${encodeURIComponent(ticker)}`, { signal: AbortSignal.timeout(15_000) })
      return r.ok ? await r.json() : null
    } catch { return null }
  }
  const adjL2Of = (p) => (p?.signals ?? []).find((s) => s.layer === 'L2') ?? null
  const adjEvsOf = (l2) => (l2?.evidence ?? []).filter((e) => String(e?.ref ?? '').startsWith('adj-'))
  const bhpPayload = await adjApiFor('BHP.AX')
  const bhpAdj = adjEvsOf(adjL2Of(bhpPayload))
  checks.push({
    name: 'L2 邻距·BHP 跨公司近邻证据',
    ok: bhpAdj.length > 0 && bhpAdj.every((e) =>
      /空间邻接·近邻/.test(String(e?.title ?? '')) && /\d+(\.\d+)?\s*km/.test(String(e?.title ?? ''))
      && /^https?:/.test(String(e?.url ?? '')) && /^\d{4}-\d{2}-\d{2}$/.test(String(e?.date ?? ''))),
    detail: bhpAdj.length
      ? `${bhpAdj[0].ref}｜${String(bhpAdj[0].title ?? '').slice(0, 48)}｜url=${bhpAdj[0].url ? '有' : '无'}｜date=${bhpAdj[0].date}`
      : `BHP L2 无 adj-* 证据（evidence=${JSON.stringify((adjL2Of(bhpPayload) ?? {}).evidence ?? [])}）`,
    note: '同链跨公司近邻（RIO pilbara↔BHP Mining Area C 124.3km；坐标置信：中，wikipedia 链）',
  })
  const rioAdj = adjEvsOf(adjL2Of(await adjApiFor('RIO.AX')))
  checks.push({
    name: 'L2 邻距·RIO 跨公司近邻证据',
    ok: rioAdj.length > 0,
    detail: rioAdj.length ? `${rioAdj.length} 条 adj-*（首条距离 ${(rioAdj[0].title.match(/(\d+(?:\.\d+)?)\s*km/) ?? [0, '?'])[1]}km）` : 'RIO L2 无 adj-* 证据',
    note: '对称侧：同对（BHP Mining Area C↔RIO pilbara）',
  })
  const svlL2 = adjL2Of(await adjApiFor('SVL.AX'))
  const svlAdj = adjEvsOf(svlL2)
  const adjJudge = judgeAdjacency(svlL2, svlAdj)
  checks.push({
    name: 'L2 邻距·SVL 同公司对剔除',
    ok: adjJudge.ok,
    detail: adjJudge.ok
      ? `${adjJudge.detail}；L2=${svlL2 ? JSON.stringify({ strength: svlL2.strength, channel: svlL2.channel }) : 'null'}（strength 由其他通道点亮与否不参与本断言——白银传导不算邻距违规）`
      : adjJudge.detail,
    note: 'calico↔kramer 同公司 59.1km — L2 跨实体口径剔除；无邻距证据不因同国成矿带单独立层（原与 strength==="none" 耦合已解，2026-09-08）',
  })

  // 并购视角综述折叠区（前端；样本缺失 → 前置如实报，不静默跳过）。
  // 生成态/未生成态是可变数据库状态（外部管理员 POST 会翻转）——前逐只复核
  // 状态漂移则换候选（IGO.AX→CXO.AX→LYC.AX→FMG.AX，本地库实测均 ma 有信号）；
  // 复核失败如实降级为前置失败（绝不静默跳过断言）。
  if (revGen || revNotGen) {
    const fwd = async (stk) => { const api = await reviewApiFor(stk.tickers[0]); return api?.meta?.status ?? null }
    if (revGen && (await fwd(revGen)) !== 'generated') revGen = null
    if (!revNotGen || (await fwd(revNotGen)) !== 'not-generated') {
      revNotGen = null
      for (const t of ['CXO.AX', 'LYC.AX', 'FMG.AX', 'NHC.AX']) {
        const s = byTicker(t)
        if (!s) continue
        if ((await fwd(s)) === 'not-generated') { revNotGen = s; break }
      }
    }
  }
  if (!revGen || !revNotGen) {
    // 跳过 ≠ 通过（第二轮
    // 综述（review）依赖预测/复盘生成；约定暂停后库中不再产出新的 review 样本
    // （实测 revGen=无），属**数据面前置缺失**而非页面缺陷、也不是判据缺陷。
    // 记为 skip：打印 ⏭ 且**不计入用例/失败**（不冒充通过；样本恢复后自动回到判定分支）。
    checks.push({
      name: '综述·前置', ok: true, skip: true,
      detail: `跳过（不计通过）：本地库缺综述样本 revGen=${revGen?.tickers?.[0] ?? '无'} revNotGen=${revNotGen?.tickers?.[0] ?? '无'}——按 2026-10-16「预测暂停」判定，暂停期间不产出新 review；样本恢复后本节自动恢复判定`,
    })
  } else {
    checks.push(...await runReviewSample(revGen, 'LRV·已生成', { generated: true }))
    await sleep(1200) // maSignals 限流桶回血（本块每样本导航会多发 layer/ma/review 三请求）
    checks.push(...await runReviewSample(revNotGen, 'IGO·未生成', { generated: false }))
    if (revNone) {
      await sleep(1200)
      checks.push(...await runNoneSample(revNone, '600111·无信号'))
    }
  }

  const consoleErrors = env.logEntries.filter((e) => e.level === 'error')
  const rateLimited = consoleErrors.filter((e) => /429/.test(e.text ?? ''))
  const real = consoleErrors.filter((e) => !/429/.test(e.text ?? ''))
  checks.push({
    name: '五层归因·控制台错误', ok: real.length === 0,
    detail: real.slice(0, 3).map((e) => e.text?.slice(0, 80) ?? '?').join(' | '),
    note: rateLimited.length ? `429 限流 ${rateLimited.length} 条已豁免（测量环境冲突）` : fallbackFetches.length ? `载荷回退页内 fetch ${fallbackFetches.length} 次` : '无',
    res: '1280x800',
  })
  await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  return checks
}

// ── 深度档案卡断言（增补）───────────────────────────────────────
// （R1-R5/S1-S5/L1-L5/M1-M4）+ 既定 + 增量闸口径。
// 机检方式与五层卡同族：response 监听捕获 project-profile/peer-table 真实载荷，
// 用与 src/modules/present/lib/projectProfile.ts 同口径的纯函数副本算期望渲染，与 DOM 逐一比对
// （次序敏感）；捕获失败才回退页内 fetch（计入报告注记）。
// 断言口径：
//   S1  精选 = FIELDS_T1/T2 纯函数输出（次序敏感，label+value 全串比对）
//   S2  默认选中项目 = params_total max（平手 project_id 升序）；选择条渲染数 = 项目数
//   S4  可比行固定列序 [resource_oz_aeq, silver_grade_gpt, dfs_capex_initial, dfs_irr] 截 3 非空
// S5 计数「N 项参数 · M 项目 · K 家可比」= payload 计算值（口径
//       N=主项目可渲染参数数 foldedParams，非 params_total——params_total 含折叠字段；
// 口径：K=同类可比行数 payload.rows.length，**不含本司行**——本司行
//       照渲染且挂「本司」章，但「N 家可比」不再把它算作一家（旧断言 K=rows+主角行 是缺陷
//       口径本身被写进断言：零同类行时全站显示「可比公司: 1 家」而那 1 家是本司自己））
//   R1  参数值节点 = <a href^=https>（默认精选格/展开全参数格/许可行/可比行）
//   R2  SS1 resource_confidence='inferred' → 行内「推断级」显式
//   L2  档案卡默认块高 ≤140px（设计稿方案 I，实测复核后冻结）
// L4 展开态：URL 不变、刷新回默认态（展开/折叠不写 URL）
// L5 60s 轮询无回传风暴（既定 观察法：POST /api/state = 0）
//   M2  stage/relation chip 文案 ∈ 固定表；M3 无涨跌箭头与「看涨/看跌」；M4 无「schema/rows:0」内部词
//   A2a（增量闸口径）：无价格预测形态档案卡顶 ≤756（随五层 A2a 断言，本块同验）

// 与 src/modules/present/lib/projectProfile.ts 同口径复制（改展示规则必须两边
const PP_T1 = ['reserve_ore_mt', 'silver_grade_gpt', 'dfs_npv', 'dfs_irr']
const PP_T2 = ['dfs_capex_initial', 'dfs_aisc', 'dfs_lom_years', 'contained_silver_moz', 'dfs_payable_silver_moz', 'resource_oz_aeq']
const PP_COL = ['resource_oz_aeq', 'silver_grade_gpt', 'dfs_capex_initial', 'dfs_irr']
const PP_REL_LABELS = { peer_future_producer: '同类可比', precedent: '先例', competes_in_region: '同区' }
const PP_CONF = { indicated: '指示级', inferred: '推断级', measured: '实测级' }
const PP_FIELD_LABELS = {
  reserve_ore_mt: '储量', silver_grade_gpt: '品位', contained_silver_moz: '含银金属量',
  reserve_date: '储量日期', reserve_change: '储量变化',
  dfs_publish_date: 'DFS 发布', dfs_capex_initial: '初始 Capex', dfs_npv: 'NPV', dfs_irr: 'IRR',
  dfs_lom_years: 'LOM', dfs_aisc: 'AISC', dfs_payable_silver_moz: 'LOM 应付银',
  dfs_operating_profit: 'LOM 运营利润', dfs_silver_price_assumption: '基准银价', metallurgy_note: '冶金',
  financing_paths: '融资路径', license_stage: '当前态',
  resource_oz_aeq: '资源量', resource_date: '资源量日期', resource_grade_gpt: '资源品位',
}
// （前端口径）：头行计数 = 可渲染参数数（折叠字段不成行，信息并入主行）
// 不再等于 params_total——与 src/modules/present/lib/projectProfile.ts FOLD_FIELDS/foldedParams 同口径
// （改计数规则必须两边同步）。
const PP_FOLD_FIELDS = new Set(['dfs_npv_rate', 'dfs_npv_tax_note', 'dfs_aisc_window', 'dfs_lom_phases', 'capex_currency', 'assessment_unit', 'dfs_silver_price_unit'])
const ppFoldedCount = (params) => (params ?? []).filter((p) => !PP_FOLD_FIELDS.has(p.field)).length

const AISC_W = { '5y': '前 5 年', '3y': '前 3 年', '10y': '前 10 年' }
const LIC_STAGE = { redetermination: '重审中', review: '审核中', approved: '已批准', suspended: '已暂停', revoked: '已吊销' }

const ppNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(v) }
const ppBig = (v) => { const x = v / 1000; return Number.isInteger(x) ? String(x) : x.toFixed(2).replace(/\.?0+$/, '') }
const ppFmt = (p) => {
  const v = p.value
  if (typeof v !== 'number') return v == null ? '' : String(v)
  const u = p.unit ?? ''
  switch (u) {
    case 'A$m': return v >= 1000 ? `A$${ppBig(v)}B` : `A$${ppNum(v)}M`
    case 'USD/oz': return `US$${ppNum(v)}/oz`
    case '%': return `${ppNum(v)}%`
    case 'years': return `${ppNum(v)} 年`
    case 'g/t': return `${ppNum(v)} g/t`
    case 'Mt': return `${ppNum(v)}Mt`
    case 'Moz': return `${ppNum(v)}Moz`
    // （前端口径）：AgEq 值后缀明标「（银当量）」——与同卡「含银金属量」并列易混。
    // 与 src/modules/present/lib/projectProfile.ts fmtParamValue 同口径（改展示规则必须两边同步）。
    case 'Moz AgEq': return `${ppNum(v)}Moz（银当量）`
    default: return u ? `${ppNum(v)} ${u}` : ppNum(v)
  }
}
const ppLabel = (p, all) => {
  const by = new Map(all.map((x) => [x.field, x]))
  if (p.field === 'dfs_npv') { const r = by.get('dfs_npv_rate')?.value; return r != null && r !== '' ? `NPV${ppNum(r)}%` : 'NPV' }
  if (p.field === 'dfs_aisc') { const w = by.get('dfs_aisc_window')?.value; return w != null ? `AISC（${AISC_W[String(w)] ?? String(w)}）` : 'AISC' }
  return PP_FIELD_LABELS[p.field] ?? p.field
}
const ppValue = (p, all) => {
  let s = ppFmt(p)
  const by = new Map(all.map((x) => [x.field, x]))
  if (p.field === 'license_stage' && typeof p.value === 'string') return LIC_STAGE[p.value] ?? p.value
  if (p.field === 'dfs_npv') { const tax = by.get('dfs_npv_tax_note')?.value; if (tax === 'pretax') s += '（税前）'; else if (tax === 'post_tax') s += '（税后）'; else if (tax != null && tax !== '') s += `（${String(tax)}）` }
  if (p.field === 'dfs_lom_years') { const ph = by.get('dfs_lom_phases')?.value; if (ph != null && ph !== '') s += `（${String(ph)}）` }
  return s
}
// 导出给 negctl 真实页「收起态精选格」相位复用：负控必须吃**同一份**精选挑选规则
// 复制一份就等于「用复制品自证」。纯函数，无副作用。
export const ppPickFeatured = (params) => {
  const by = new Map((params ?? []).map((p) => [p.field, p]))
  const out = []
  for (const fields of [PP_T1, PP_T2]) for (const f of fields) {
    const p = by.get(f)
    if (p && p.value != null && p.value !== '') out.push(p)
    if (out.length >= 2) return out.slice(0, 2) // B3（C 档确定）：精选 4 参 → 2 参
  }
  return out
}
const ppPeerCells = (row) => {
  const out = []
  for (const f of PP_COL) {
    let v = row.params?.[f]
    // 品位列键名口径（连带 1，前端已按资源品位兜底渲染 71/211 g/t）
    // 同伴行（SS1/ASL）品位存 resource_grade_gpt，silver 优先、resource 兜底——
    // 与 src/modules/present/lib/projectProfile.ts peerParamCells 同口径（改展示规则必须两边同步）。
    if ((v == null || v === '') && f === 'silver_grade_gpt') v = row.params?.resource_grade_gpt ?? null
    if (v == null || v === '') continue
    out.push(f === 'resource_oz_aeq' ? `${ppNum(v)}Moz（银当量）` : f === 'silver_grade_gpt' ? `${ppNum(v)} g/t` : f === 'dfs_capex_initial' ? `A$ ${ppNum(v)}M` : `${ppNum(v)}%`)
    if (out.length >= 3) break
  }
  return out
}

async function checkProjectProfile(browser, state) {
  const checks = []
  // ── macro 形态适配（T5）──────────────────────────────────────
  // macro 下依赖「个股/价格样本」或已软下线路由（terminal/*、/portfolio/virtual、/v2/terminal/*）
  // 的判定面不存在。按记 PASS+note、**不判红**
  // full 模式不进入本分支 ⇒ 原判据逐字不变（未放宽）。macro 下本块 **未实测**（无判定面）。
  if (MACRO_UI) {
    return [{
      name: '深度档案卡·macro 形态不适用',
      ok: true,
      res: 'n/a',
      page: '/terminal (深度档案)',
      detail: 'macro 形态下个股面已软下线（state 无 kind=stock 视图，/terminal/*/stock/* 回落 `/`）——深度档案卡只挂个股终端页，判定面不存在',
      note: 'macro 形态不适用（个股/价格样本已下线）；full 模式仍按原判据（未放宽）',
    }]
  }
  const stocks = (state.stories ?? []).filter((s) => s.kind === 'stock' && s.tickers?.[0])
  const byTicker = (t) => stocks.find((s) => String(s.tickers[0]).toUpperCase() === t.toUpperCase())
  const withData = byTicker('SVL.AX')  // 样板票：档案数据齐备 + 有价格预测形态
  // 无项目票（空盒样本）：0011.HK 已于 退市 untrack——硬编码样本失效。
  // 动态换样本：偏好 A股空盒票（601898.SH 类），扫 state 逐只探测
  // /api/stock/project-profile.projects.length===0 的第一只；无则跳过并 note（不静默伪造）。
  // 空盒断言语义不变：端点确认 projects=0 → 档案卡整卡不渲染（原「暂无项目档案」空态卡一并消失）。
  const probeEmptyBox = async (ticker) => {
    try {
      const r = await fetch(`http://localhost:8787/api/stock/project-profile?ticker=${encodeURIComponent(ticker)}`, { signal: AbortSignal.timeout(15_000) })
      if (!r.ok) return false
      const p = await r.json()
      return Array.isArray(p?.projects) && p.projects.length === 0
    } catch { return false }
  }
  let noData = null
  let probed = 0
  for (const t of ['601898.SH', '600111.SS', '601899.SH', '000807.SZ']) {
    const s = byTicker(t)
    if (!s) continue
    probed++
    if (await probeEmptyBox(s.tickers[0])) { noData = s; break }
  }
  if (!noData) {
    for (const s of stocks) {
      if (probed >= 12 || noData) break
      probed++
      if (await probeEmptyBox(s.tickers[0])) noData = s
    }
  }
  if (!withData) {
    checks.push({ name: '深度档案·前置', ok: false, detail: '本地库缺样本：SVL.AX 无（P1 样板票）——档案数据路径无法验证' })
    return checks
  }
  if (!noData) {
    checks.push({ name: '深度档案·空盒样本', ok: true, detail: `本地库无可探测空盒票（profile.projects=0 全无）——P2-9 空盒断言本次跳过（已探测 ${probed} 只，不静默伪造）`, note: '空盒断言分支按数据面自适应' })
  }
  const urlOf = (t) => `/terminal/${String(t).toUpperCase().endsWith('.AX') ? 'ax' : String(t).toUpperCase().endsWith('.HK') ? 'hk' : 'cn'}/stock/${t}`

  const tab = await cdpTimed(browser.newPage(), 'newPage')
  const env = await attachPage(tab)
  // 首访态起点：清交易员 IA 记忆键（见 resetIaMemory 注释——固定 profile 跨运行残留会让
  // 深档卡带展开态进页面，S1/S5/L4 的默认态断言全部失真）
  await goto(tab, BASE + urlOf(withData.tickers[0]))
  await resetIaMemory(tab)
  // 捕获真实响应载荷（S1/S2/S4/S5 比对基准；不二次请求撞限流桶）
  const payloads = new Map()
  const fallback = []
  let statePosts = 0 // L5：/api/state 回传计数（60s 轮询观察）
  tab.on('request', (req) => { if (req.method() === 'POST' && req.url().includes('/api/state')) statePosts++ })
  tab.on('response', (res) => {
    const m = res.url().match(/\/api\/stock\/(project-profile|peer-table)\?ticker=([^&]+)/)
    if (!m) return
    try { res.json().then((p) => payloads.set(`${m[2].toUpperCase()}:${m[1]}`, p)).catch(() => {}) } catch { /* 非 JSON */ }
  })
  const payloadFor = async (t, kind) => {
    const k = `${String(t).toUpperCase()}:${kind}`
    if (payloads.has(k)) return payloads.get(k)
    const got = await evalIn(tab, `(async () => { const r = await fetch('/api/stock/${kind}?ticker=${encodeURIComponent(t)}'); return r.ok ? r.json() : null })()`).catch(() => null)
    if (got) fallback.push(k)
    return got
  }

  const snap = () => evalIn(tab, `(() => {
    const card = document.querySelector('section[aria-label="深度档案"]')
    if (!card) return null
    const btn = card.querySelector('button')
    const fc = document.getElementById('forecast')
    const layer = document.querySelector('section[aria-label="五层归因"]')
    const cells = (n) => [...(n ? n.querySelectorAll(':scope > div') : [])].map((c) => ({
      label: c.children[0]?.textContent?.trim() ?? '',
      val: c.children[1]?.textContent?.trim() ?? '',
      href: c.children[1]?.tagName === 'A' ? (c.children[1]?.getAttribute('href') ?? null) : null,
    }))
    const r = card.getBoundingClientRect()
    const lr = layer ? layer.getBoundingClientRect() : null
    const fr = fc ? fc.getBoundingClientRect() : null
    return {
      text: card.innerText,
      top: r.top, bottom: r.bottom, h: r.height,
      layerBottom: lr ? lr.bottom : null, forecastTop: fr ? fr.top : null,
      expanded: btn ? btn.getAttribute('aria-expanded') : null,
      disabled: btn ? btn.disabled : null,
      headerText: btn ? btn.innerText : '',
      featured: cells(card.querySelector(${JSON.stringify(SEL_FEATURED_CONTAINER)})), // B3 后精选 2 参单行容器（原 .grid 2×2）；2026-10-17 停用撤销后恢复
      hrefs: [...card.querySelectorAll('a')].map((a) => a.getAttribute('href')),
      classNames: [...card.querySelectorAll('*')].map((e) => e.className).filter((c) => typeof c === 'string' && c),
    }
  })()`)

  const snapExpanded = () => evalIn(tab, `(() => {
    const card = document.querySelector('section[aria-label="深度档案"]')
    if (!card) return null
    const tabs = [...card.querySelectorAll('button')].map((b) => ({ text: b.innerText.replace(/\\n/g, ' '), pressed: b.getAttribute('aria-pressed') }))
    const groupCells = [...card.querySelectorAll(${JSON.stringify(SEL_GROUP_CELLS)})].map((c) => ({
      label: c.children[0]?.textContent?.trim() ?? '',
      val: c.children[1]?.textContent?.trim() ?? '',
      href: c.children[1]?.tagName === 'A' ? (c.children[1]?.getAttribute('href') ?? null) : null,
    }))
    const licAnchors = [...card.querySelectorAll('a')].filter((a) => a.querySelector('span.font-mono'))
      .map((a) => ({ text: a.textContent.trim().replace(/\\s+/g, ' '), href: a.getAttribute('href') }))
    const peers = [...card.querySelectorAll('li')].map((li) => li.innerText.replace(/\\s+/g, ' '))
    return { tabs, groupCells, licAnchors, peers, text: card.innerText }
  })()`)

  const colorKeys = tailwindColorKeys()
  const checkColors = (dom) => {
    const bad = []
    for (const cn of dom.classNames) {
      for (const tok of String(cn).split(/\s+/)) {
        const m = tok.match(/^(bg|text|border)-(.+)$/)
        if (!m) continue
        const base = m[2].split('/')[0]
        if (base.startsWith('[')) continue // 任意值（字号）
        if (LS_STRUCTURAL_CLS.has(base)) continue
        if (!colorKeys.includes(base)) bad.push(tok)
      }
    }
    return [...new Set(bad)]
  }

  const runStock = async (stock, kind) => {
    const ticker = stock.tickers[0]
    const out = []
    const push = (name, ok, detail, note) => out.push({ name, ok, detail, note, res: '1280x800' })
    await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
    await goto(tab, BASE + urlOf(ticker))
    // 空盒税前置：无 project 行的票档案卡整卡不渲染——「档案卡按钮就绪」
    // 锚点对这类票必然 30s 超时。统一以五层卡就绪为「页面渲染完成」锚点（所有票都渲染五层
    // 归因卡），档案卡存在性由 profile 载荷分叉断言（渲染存在性另见五层块对同票断言）。
    const readyWait = await waitFor(tab, `document.querySelector('section[aria-label="五层归因"] button:not([disabled])') !== null`, WAIT_MS)
    const readyMs = readyWait.ms
    await sleep(400)
    const profile = await payloadFor(ticker, 'project-profile')
    const peers = await payloadFor(ticker, 'peer-table')
    if (!profile || !peers) { push(`载荷契约(${ticker})`, false, `profile=${profile ? 'ok' : 'fail'} peers=${peers ? 'ok' : 'fail'}`); return out }
    const projects = profile.projects ?? []
    if (projects.length === 0) {
      // 空盒票：端点确认 projects = 0 → 整卡不渲染。profile 载荷已落地
      // （response 捕获/回退 fetch），等 React 卸载窗口再断言卡片确实不存在。
      await sleep(400)
      const gone = await evalIn(tab, `document.querySelector('section[aria-label="深度档案"]') === null`)
      const errTail = readyWait.lastError ? `；最后错误：${String(readyWait.lastError.message).slice(0, 90)}` : ''
      push(`渲染(${ticker})`, readyMs >= 0, readyMs >= 0 ? '页面渲染就绪（五层卡锚点）'
        : `${Math.round(WAIT_MS / 1000)}s 超时五层卡未就绪（URL=${readyWait.url}）${errTail}——页面级失败（另见五层块断言）`)
      push(`P2-9 空盒税(${ticker})`, gone === true, `档案卡=${gone === true ? '不渲染（预期）' : '仍在渲染（违规）'} · profile.projects=${projects.length}`,
        '无 project 行整卡不渲染（原「暂无项目档案」空态卡 ≈65px/票 一并消失）')
      return out
    }
    const dom = await snap()
    const errTail2 = readyWait.lastError ? `；最后错误：${String(readyWait.lastError.message).slice(0, 90)}` : ''
    push(`渲染(${ticker})`, readyMs >= 0 && dom != null,
      readyMs < 0 ? `${Math.round(WAIT_MS / 1000)}s 超时卡片未就绪（URL=${readyWait.url}，已过断言 ${out.length} 项）${errTail2}` : (dom == null ? 'snapshot null' : `卡片就绪 ${readyMs}ms`))
    if (!dom) return out
    const main = projects.reduce((b, p) => (Number(p.params_total ?? 0) > Number(b.params_total ?? 0) || (Number(p.params_total ?? 0) === Number(b.params_total ?? 0) && p.project_id < b.project_id) ? p : b))
    const allParams = main.params ?? []
    const featuredExpect = ppPickFeatured(allParams)
    // S1 精选（次序敏感）：label+value 全串比对 + 扫描面守卫（加固：原 0===0 恒真）
    // 本条与 R1 曾被以「选择器命中 0」为由删除，实测证伪后已恢复（见 SEL_FEATURED_CONTAINER 注记）。
    scanFace(`深度档案·精选格(${ticker})`, dom.featured.length)
    const featJudge = judgeFeatured(dom.featured, featuredExpect, allParams.length)
    let s1ok = featJudge.ok
    let s1detail = ''
    if (featJudge.countOk) for (let i = 0; i < featuredExpect.length; i++) {
      const l = ppLabel(featuredExpect[i], allParams); const v = ppValue(featuredExpect[i], allParams)
      if (dom.featured[i].label !== l || dom.featured[i].val !== v) { s1ok = false; s1detail += ` cell${i} 期望「${l} ${v}」≠ DOM「${dom.featured[i].label} ${dom.featured[i].val}」;` }
    }
    if (!s1ok && !s1detail) {
      s1detail = featJudge.countOk
        ? `精选格扫描面为 0 但 payload 有 ${allParams.length} 项参数（字段/选择器漂移？）`
        : `count ${dom.featured.length}≠${featuredExpect.length}`
    }
    push(`S1 精选 2 参数(${ticker})`, s1ok, s1detail || `期望 [${featuredExpect.map((p) => ppLabel(p, allParams)).join(',')}] 逐一匹配`, `主项目 ${main.project_id}`)
    // R1 默认态：精选值节点全为 https 锚（空集必须由 featJudge.guardOk 解释，否则扫描面塌陷）
    const r1ok = featJudge.guardOk && dom.featured.every((c) => c.href != null && /^https:\/\//.test(c.href))
    push(`R1 参数可点化·默认(${ticker})`, r1ok, r1ok ? `精选值全部 <a href^=https>（${dom.featured.length} 格）` : `裸值/非锚 href：${JSON.stringify(dom.featured.filter((c) => c.href == null || !/^https:\/\//.test(c.href)))}`)
    // S5 计数 = payload 计算值（口径：家数 = 同类可比行数，**不含本司行**
    // ——本司行照渲染 + 「本司」章，但读者读到的「N 家可比」必须是同类家数；原口径
    // rows + 主角行 = 把本司算作 1 家可比，零同类行时全站显示「可比公司: 1 家」；
    // 口径：N 项参数改「可渲染参数数」（foldedParams），不再等于 params_total）
    const peerTotal = (peers.rows ?? []).length
    const visibleCount = ppFoldedCount(main.params ?? [])
    const wantCount = `${visibleCount} 项参数 · ${projects.length} 项目 · ${peerTotal} 家可比`
    const s5ok = dom.headerText.includes(wantCount)
    push(`S5 计数(${ticker})`, s5ok, `头行含「${wantCount}」=${s5ok}`, `实际头行：${dom.headerText.replace(/\n/g, ' ')}`)
    // L2 默认块高 ≤140（设计稿方案 I；实测 122.5 冻结阈值 140）
    push(`L2 档案卡高≤140(${ticker})`, dom.h <= 140, `卡高 ${dom.h.toFixed(1)}px`)
    // M3/M4 词表：无涨跌箭头/看涨看跌；无 schema/rows:0 内部词
    const m3ok = !/▲|▼|看涨|看跌/.test(dom.text)
    const m4ok = !/schema|rows\s*:\s*0/.test(dom.text)
    push(`M3 词汇隔离(${ticker})`, m3ok, m3ok ? '卡内无涨跌箭头/看涨看跌' : '卡片泄漏行情词汇或箭头')
    push(`M4 无内部词(${ticker})`, m4ok, m4ok ? '无 schema/rows:0' : '泄漏内部状态词')
    const tokens = checkColors(dom)
    push(`M1 零新造色值(${ticker})`, tokens.length === 0, tokens.length ? `越界 token：${tokens.join(',')}` : '颜色 token ⊆ 既有键集')

    // 展开态：S2 项目条 / R1 全参数 / R2 推断级 / S4 可比列序 / L4 URL
    const exp = await evalIn(tab, `(async () => {
      const card = document.querySelector('section[aria-label="深度档案"]')
      const btn = card && card.querySelector('button')
      if (!btn || btn.disabled) return { ok: false, detail: '头行不可展开' }
      const before = location.href
      btn.click()
      await new Promise((r) => setTimeout(r, 600))
      return { ok: true, urlSame: location.href === before }
    })()`)
    push(`L4 展开(${ticker})`, exp.ok === true && exp.urlSame === true, `可展开=${exp.ok === true} · URL 不变=${exp.urlSame === true}`)
    if (exp.ok) {
      // 展开态渲染防竞态：等待可比行落地（payload 异步渲染）再快照
      await waitFor(tab, `document.querySelectorAll('section[aria-label="深度档案"] li').length > 0
        || document.querySelector('section[aria-label="深度档案"] div.space-y-1') !== null`, 15_000)
      // 市值由 useStockSnapshot 异步兜底；行情慢时 S4 会在 300ms 读到「市值 —」而假红。
      // 等到首个主角行真的出现市值再快照（10s 内仍无 = 数据面真缺口，照红）。
      await waitFor(tab, `(() => { const els=[...document.querySelectorAll('section[aria-label=\"深度档案\"] li')]; return els.some((el) => { const t=el.innerText||''; return t.includes('市值') && !t.includes('市值 —') }) })()`, 20_000)
      await sleep(300)
      const e = await snapExpanded()
      const tabs = e.tabs.filter((t) => t.pressed != null)
      // S2：选择条渲染数 = 项目数；主项目 pressed
      const mainPressed = tabs.find((t) => t.pressed === 'true')
      const s2ok = tabs.length === projects.length && mainPressed != null && mainPressed.text.includes(main.asset_name)
      push(`S2 项目选择条(${ticker})`, s2ok, `tabs=${tabs.length}（期望 ${projects.length}）· 默认选中=${mainPressed?.text ?? '无'}`, `期望主项目 ${main.asset_name}`)
      // R1 展开全参数 + 许可行全锚（加固：原 `length >= 0` 是死守卫 + 空数组 every 恒真）
      scanFace(`深度档案·全参数格(${ticker})`, e.groupCells.length)
      const cellsJudge = judgeGroupCells(e.groupCells, allParams.length)
      const paramCellsOk = cellsJudge.ok
      const licOk = e.licAnchors.length === (main.license_events ?? []).length
        && e.licAnchors.every((a) => /^https:\/\//.test(a.href))
      const licDetail = e.licAnchors.map((a) => a.text.slice(0, 30)).join(' | ')
      push(`R1 全参数锚(${ticker})`, paramCellsOk, paramCellsOk
        ? `全参数格 ${e.groupCells.length} 格全部 <a^https>`
        : (cellsJudge.guardOk ? `存在裸值格：${JSON.stringify(e.groupCells.filter((c) => c.href == null || !/^https:\/\//.test(c.href)).slice(0, 3))}` : `全参数格扫描面为 0 但 payload 有 ${allParams.length} 项参数（选择器漂移？）`))
      push(`R1 许可行锚(${ticker})`, licOk, `许可行 ${e.licAnchors.length}/${(main.license_events ?? []).length} 全锚`, licDetail || '(无许可行)')
      // R2 SS1 推断级显式（设计稿断言：行内值旁「推断级」chip 必须存在——以 DOM 可观察为准）
      const ss1 = (peers.rows ?? []).find((r) => r.company_ref === 'SS1.AX')
      if (ss1) {
        const rowText = e.peers.find((p) => p.includes('SS1.AX')) ?? '(未找到 SS1 行)'
        const textOk = rowText.includes('539Moz（银当量）') && rowText.includes('推断级')
        const payloadOk = ss1.params?.resource_confidence === 'inferred'
        push(`R2 SS1 推断级(${ticker})`, textOk && payloadOk,
          textOk && payloadOk ? 'SS1 行含 539Moz（银当量） + 推断级显式（payload params.resource_confidence=inferred）'
            : `DOM 行：${rowText.slice(0, 55)}… · payload params.confidence=${JSON.stringify(ss1.params?.resource_confidence)}`)
      } else {
        push(`R2 SS1 推断级(${ticker})`, true, '无 SS1 行（本票可比域不含），跳过', '')
      }
      // S4 可比行固定列序（每行锚文本序列 = ppPeerCells 期望，次序敏感）
      // S4 可比行固定列序（修复口径：前端把 subject 补为首位主角行
      // 行数 = payload rows + 1；行 0 = subject 本司行（挂「本司」章、非关系 chip
      // 参数取项目档案主项目同源，市值由行情快照兜底）；行 i+1 与 payload.rows[i] 逐一比对，
      // 品位列 resource 兜底）。注：家数口径（S5）与此处行数口径是两回事——行数含本司、家数不含。
      const rows = peers.rows ?? []
      const subject = peers.subject ?? null
      const subjectParams = (main.params ?? []).filter((p) => p.value != null && p.value !== '')
        .reduce((m, p) => ((m[p.field] = p.value), m), {})
      const want0 = ppPeerCells({ params: subjectParams })
      const li0 = e.peers[0] ?? ''
      let s4ok = e.peers.length === rows.length + (subject ? 1 : 0)
      const s4detail = []
      if (!s4ok) s4detail.push(`行数 ${e.peers.length} ≠ ${rows.length + (subject ? 1 : 0)}（payload rows + 主角行）`)
      if (s4ok && subject) {
        if (!li0.includes(String(subject.company_ref))) { s4ok = false; s4detail.push(`row0 缺 subject ${subject.company_ref}`) }
        for (const t of ['同类可比', '先例', '同区']) if (li0.includes(t)) { s4ok = false; s4detail.push(`row0 不应含关系 chip「${t}」`) }
        for (const t of want0) if (!li0.includes(t)) { s4ok = false; s4detail.push(`row0 缺「${t}」`) }
      }
      if (s4ok) for (let i = 0; i < rows.length; i++) {
        const want = ppPeerCells(rows[i])
        const liText = e.peers[i + 1] ?? ''
        for (const t of want) if (!liText.includes(t)) { s4ok = false; s4detail.push(`row${i + 1}(${rows[i].company_ref}) 缺「${t}」`) }
      }
      if (!s4ok && !s4detail.length) s4detail.push('未知行数偏差')
      push(`S4 可比列序(${ticker})`, s4ok, s4ok ? `${rows.length + (subject ? 1 : 0)} 行（主角行+${rows.length} 同伴）按序 [resource_oz_aeq, silver_grade_gpt, dfs_capex_initial, dfs_irr] 截 3` : s4detail.join(';'))
      if (subject) {
        const mcOk = /市值 (?!—)/.test(li0)
        push(`S4 主角行市值(${ticker})`, mcOk, mcOk ? `主角行市值非空（${(li0.match(/市值 .*?(?=现金|$)/) ?? [''])[0]}）` : '主角行市值 = —（行情快照未覆盖？）', '市值源：useStockSnapshot 行情快照同源兜底')
      }
      // L4 刷新记忆 / 首访默认（口径改写，交易员 IA 批
      // 「已标记记忆的折叠件 relaunch 状态不变（首访全默认）」）。
      // 旧口径「深档刷新一律回默认态」是记忆功能落地前的行为，已被约定取代
      // 本断言按新口径改写（非放开）：① 展开后 relaunch → 保持展开（记忆生效）；
      // ② 清掉记忆键（模拟首访）后 relaunch → 回默认态。
      await cdpTimed(tab.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }), 'reload', 30_000).catch(() => {})
      await waitFor(tab, `document.querySelector('section[aria-label="深度档案"] button') !== null`, WAIT_MS)
      await sleep(500)
      const back = await snap()
      push(`L4 刷新记忆保持(${ticker})`, back != null && back.expanded === 'true',
        `刷新后 expanded=${back?.expanded}（期望 true——记忆键 blueline:ia-open:v1）`)
      await evalIn(tab, `localStorage.removeItem('blueline:ia-open:v1')`)
      await cdpTimed(tab.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }), 'reload', 30_000).catch(() => {})
      await waitFor(tab, `document.querySelector('section[aria-label="深度档案"] button') !== null`, WAIT_MS)
      await sleep(500)
      const firstVisit = await snap()
      push(`L4 首访回默认态(${ticker})`, firstVisit != null && firstVisit.expanded === 'false',
        `清记忆键后刷新 expanded=${firstVisit?.expanded}（期望 false）`)
      // L4 375 窄屏：零横向溢出 + 参数网格 <sm 单列 + 头行命中 ≥36px（设计稿）
      await cdpTimed(tab.setViewport({ width: 375, height: 667, deviceScaleFactor: 1, isMobile: false }), 'setViewport 375x667')
      await sleep(700)
      const m375 = await evalIn(tab, `(() => {
        const d = document
        const btn = document.querySelector('section[aria-label="深度档案"] button')
        const grid = document.querySelector('section[aria-label="深度档案"] .grid')
        return {
          scrollW: d.scrollingElement ? d.scrollingElement.scrollWidth : 0,
          innerW: window.innerWidth,
          btnH: btn ? btn.getBoundingClientRect().height : null,
          gridCols: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : null,
        }
      })()`)
      push(`L4 375 零溢出(${ticker})`, m375.scrollW <= m375.innerW + 1, `scroll ${m375.scrollW}/${m375.innerW}`)
      push(`L4 375 单列网格+头行≥36(${ticker})`, (m375.gridCols == null || m375.gridCols === 1) && m375.btnH != null && m375.btnH >= 36, `网格列数 ${m375.gridCols}（<sm 应 1）· 头行高 ${m375.btnH == null ? 'N/A' : m375.btnH.toFixed(1)}px`)
      await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
      await sleep(300)
    }
    // L5 60s 轮询无回传风暴（既定；POST /api/state = 0 即证档案卡不污染签名回传循环）
    await sleep(62_000)
    push(`L5 60s 无回传(${ticker})`, statePosts === 0, `62s 内 POST /api/state = ${statePosts}（期望 0；GET 轮询不计数）`)
    return out
  }

  checks.push(...await runStock(withData, 'data'))
  if (noData) {
    await sleep(1200)
    checks.push(...await runStock(noData, 'empty'))
  }

  const consoleErrors = env.logEntries.filter((e) => e.level === 'error')
  const rateLimited = consoleErrors.filter((e) => /429/.test(e.text ?? ''))
  const real = consoleErrors.filter((e) => !/429/.test(e.text ?? ''))
  checks.push({
    name: '深度档案·控制台错误', ok: real.length === 0,
    detail: real.slice(0, 3).map((e) => e.text?.slice(0, 80) ?? '?').join(' | '),
    note: rateLimited.length ? `429 限流 ${rateLimited.length} 条已豁免（测量环境冲突）` : fallback.length ? `载荷回退页内 fetch ${fallback.length} 次` : '无',
    res: '1280x800',
  })
  await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  return checks
}

// RK-1 事件线「预测优先」第三档（约定 / W-A 二元置顶，实施）。
// 断言集（设计稿 可机检用例）
//  V1 排序分段控件三个按钮（最新优先/最早优先/预测优先）均存在；
//  V2 切「预测优先」后首行事件 id ∈ 某 pending 预测的 evidenceEventIds；
//  序正确 = DOM 前 K 条（K = 渲染行 ∩ 证据集，全部置顶）逐条 ∈ 证据集、组内日期单调递减，
//   且第 K+1 条（若存在）∉ 证据集——二元置顶是前缀分区而非散点；
//  V3 无 pending 依据时出现「无待验证预测，已按最新优先」且排序回退最新（首行 = 数据最新事件）；
//  375px 零溢出（与 checkPage 既有同款断言）。
// 数据面自适应：优先 SVL.AX，其次任意带 pending 依据的个股
// 都没有则只在首只个股上验 V3 回退路径（证据分支与回退分支按数据取一，如实报）。
async function checkPredictionSort(state) {
  const checks = []
  // ── macro 形态适配（T5）──────────────────────────────────────
  // macro 下依赖「个股/价格样本」或已软下线路由（terminal/*、/portfolio/virtual、/v2/terminal/*）
  // 的判定面不存在。按记 PASS+note、**不判红**
  // full 模式不进入本分支 ⇒ 原判据逐字不变（未放宽）。macro 下本块 **未实测**（无判定面）。
  if (MACRO_UI) {
    return [{
      name: '事件线排序档（RK-1）·macro 形态不适用',
      ok: true,
      res: 'n/a',
      page: '/story (RK-1 排序档)',
      detail: 'macro 形态下 state 无个股视图（productMode.hiddenStockStories=true）且个股/事件线价格样本已下线——RK-1 的排序档判定面（个股事件线三档）不存在',
      note: 'macro 形态不适用（个股/价格样本已下线）；full 模式仍按原判据（未放宽）',
    }]
  }
  const pendingEvsOf = (s) => (s.forecast?.events ?? []).filter((e) => !e.verdict && (e.evidenceEventIds?.length ?? 0) > 0)
  const byId = (id) => (state.stories ?? []).find((s) => s.id === id)
  // ── （真源 `server/shared/db/access.mjs` 的 `DETACH_LIST_EVENTS`）────────────
  // `/api/state` 的**列表形态刻意不下发 `stories[].events`**：键「缺席」＝本形态不携带事件，
  // 与「该 story 确实没有事件」在字节层面可区分；逐 story 只留 `eventTotal`（全量）与
  // `eventsTruncated`（语义已变为「本形态未携带全集」= eventTotal>0）。全量时间线的唯一契约
  // = `GET /api/story/:id/events`（前端 `expandStoryEvents` 用的同一个口）。
  // ⇒ 本判据原实现 `stock.events.map(...)`（HEAD 逐字崩溃点 :2924）是**旧形态假设**，已过时；
  //   现口径：① 样本用 `eventTotal` 判「确有事件可验」；② 事件面从契约端点取；③ 端点实得条数
  //   与 `eventTotal` 对账——**state 说 N 条而取不到 N 条一律判红**（守卫本身可红，不静默跳过）。
  const eventCountOf = (s) => (Array.isArray(s.events) ? s.events.length : Number(s.eventTotal ?? 0))
  const hasEvents = (s) => Boolean(s) && eventCountOf(s) > 0
  let stock = byId('stock-svl-ax') // 维护 点名优先，但必须确有事件可验
  if (!hasEvents(stock)) stock = (state.stories ?? []).find((s) => s.kind === 'stock' && hasEvents(s) && pendingEvsOf(s).length > 0)
  if (!hasEvents(stock)) stock = (state.stories ?? []).find((s) => s.kind === 'stock' && hasEvents(s))
  if (!hasEvents(stock)) {
    const stockN = (state.stories ?? []).filter((s) => s.kind === 'stock').length
    checks.push({ name: 'RK-1 前置', ok: false, detail: `state 中 ${stockN} 个个股视图全部 eventTotal=0（无事件可验）——无法验证排序档（样本缺失，不是通过）` })
    return checks
  }
  const expectedTotal = Number(stock.eventTotal ?? eventCountOf(stock))

  // 事件面取数：旧形态 `events` 在场则直接用（向后兼容），否则走按需契约端点。
  let events = Array.isArray(stock.events) ? stock.events : []
  const eventsSource = Array.isArray(stock.events) ? 'state.events（旧形态）' : 'GET /api/story/:id/events'
  if (!Array.isArray(stock.events)) {
    try {
      const r = await fetch(`${BASE}/api/story/${encodeURIComponent(stock.id)}/events`, { signal: AbortSignal.timeout(60_000) })
      if (!r.ok) {
        checks.push({ name: 'RK-1 事件面', ok: false, detail: `GET /api/story/${stock.id}/events → HTTP ${r.status}：取不到时间线全集（state 声明 eventTotal=${expectedTotal}）——接口退化，不是数据面局限`, res: 'API' })
        return checks
      }
      const d = await r.json()
      if (!Array.isArray(d.events)) {
        checks.push({ name: 'RK-1 事件面', ok: false, detail: `GET /api/story/${stock.id}/events 载荷无 events 数组（实际键：${Object.keys(d ?? {}).join(',') || '(空)'}）`, res: 'API' })
        return checks
      }
      events = d.events
    } catch (err) {
      checks.push({ name: 'RK-1 事件面', ok: false, detail: `GET /api/story/${stock.id}/events 失败：${err?.message ?? err}（state 声明 eventTotal=${expectedTotal}）`, res: 'API' })
      return checks
    }
  }
  // ★ 可红守卫（本次要求）：本该有 N 条却拿不到 N 条 ⇒ 判红；不降级为跳过、不静默继续。
  checks.push({
    name: 'RK-1 事件面', ok: expectedTotal === events.length,
    detail: `eventTotal=${expectedTotal} · ${eventsSource} 实得 ${events.length} 条（${stock.id}）`,
    note: 'P1.5-b 后列表形态不发 events，全集只认按需端点', res: 'API',
  })
  if (expectedTotal !== events.length) return checks

  const pendingEvs = pendingEvsOf(stock)
  const evidenceIds = new Set(pendingEvs.flatMap((e) => e.evidenceEventIds ?? []))
  const dateOf = new Map(events.map((e) => [e.id, e.date]))
  const MAX_DIFF = 1 // 日期比较等价容差（毫秒）

  const tab = await cdpTimed(browser.newPage(), 'newPage')
  try {
    const env = await attachPage(tab)
    await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
    // 就绪判据（纪律：走 scripts/lib/ready.mjs#waitForLiveReady，不写固定 sleep）：
    // 水合（宿主侧：/api/state 响应已到达）∧ marker（页面侧：事件线首行已渲染）。
    // marker 独立于被测判据（被测的是「档位排序」，不是「有没有行」）。
    const hydration = observeStateHydration(tab)
    await goto(tab, BASE + '/story/' + stock.id)
    const ready = await waitForLiveReady(tab, {
      // /story/* 已视图化（0 次 state）；不能再用 state 水合当门（本轮 RK-1 假红根因）。
      hydration: null,
      markers: [{ id: 'tl-rows', expr: `document.querySelectorAll('li[id^="ev-"]').length`, ok: (n) => Number(n) > 0 }],
      timeoutMs: WAIT_MS, intervalMs: 300, label: 'rk1-timeline',
    })
    if (!ready.ready) {
      // 就绪超时 = 页面级失败（不是跳过、不是夹具空）：判红并带出读数
      checks.push({
        name: 'RK-1 渲染', ok: false,
        detail: `就绪超时 ${ready.elapsedMs}ms（${ready.reason} · 轮询 ${ready.polls} 次 · ${ready.hydration ?? '未挂水合观测'}${ready.lastError ? ` · lastError=${ready.lastError}` : ''}）——事件线未渲染（${stock.id}）：页面级失败`,
      })
      return checks
    }
    // V1：三档按钮（与文本选择器同法；校验三按钮同父——同一分段控件）
    const seg = await evalIn(tab, `(() => {
      const btns = [...document.querySelectorAll('button')].filter((b) => ['最新优先','最早优先','预测优先'].includes((b.textContent || '').trim()))
      const p = btns[0]?.parentElement ?? null
      return { texts: btns.map((b) => b.textContent.trim()), sameParent: btns.length === 0 || btns.every((b) => b.parentElement === p) }
    })()`)
    checks.push({
      name: 'RK-1 三档排序按钮', ok: seg.texts.length === 3 && seg.texts.join(',') === '最新优先,最早优先,预测优先' && seg.sameParent,
      detail: `按钮 ${seg.texts.join('/')}（同控件 ${seg.sameParent}）`, note: 'V1',
    })

    // 切「预测优先」档
    const clicked = await evalIn(tab, `(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '预测优先')
      if (b) b.click()
      return Boolean(b)
    })()`)
    if (!clicked) {
      checks.push({ name: 'RK-1 切档', ok: false, detail: '未找到「预测优先」按钮' })
      return checks
    }
    // 切档落定：原 `sleep(600)`（固定等待判就绪）按纪律停用 → waitForLiveReady。
    // marker = 分段控件「预测优先」进入选中态（`bg-ink font-semibold`，BilibiliTimeline 同源类名）——
    // 它是「点击已生效」的读数，**独立于**被测判据（被测的是行序/置顶分区），不构成自我豁免。
    // 超时不提前返回：让下面的行序判据照常判（点击若真没生效，行序断言自会红），读数记进 note。
    const settle = await waitForLiveReady(tab, {
      hydration,
      markers: [{
        id: 'prediction-tab-active',
        expr: `(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '预测优先'); return Boolean(b && /font-semibold/.test(b.className)) })()`,
        ok: Boolean,
      }],
      timeoutMs: 10_000, intervalMs: 150, label: 'rk1-sort-settle',
    })
    const settleNote = settle.ready ? `切档落定 ${settle.elapsedMs}ms` : `切档落定超时（${settle.reason} ${settle.elapsedMs}ms）`

    const dom = await evalIn(tab, `(() => {
      const lis = [...document.querySelectorAll('li[id^="ev-"]')]
      const d = document
      return { ids: lis.map((li) => li.id.slice(3)), label: d.body.innerText.includes('无待验证预测，已按最新优先'), noEvidenceLabel: d.body.innerText.includes('预测暂无可定位依据，已按最新优先') }
    })()`)

    if (evidenceIds.size === 0) {
      // V3 回退路径：无依据可置顶 → 纯时间序 + 一次性降级标注
      // 事件面已在上方统一取得（后 state 不含 events）——这里与 V2 同源，不再读 stock.events。
      const newest = events.length ? [...events].reduce((m, e) => (+new Date(e.date) > +new Date(m.date) ? e : m), events[0]) : null
      checks.push({
        name: 'RK-1 无待验证预测降级', ok: dom.label && newest !== null && dom.ids[0] === newest.id,
        detail: dom.label ? `首行 ${dom.ids[0] ?? '(空)'}（期望 ${newest?.id ?? '(无事件)'}）` : '「无待验证预测，已按最新优先」未出现',
        note: 'V3 · ' + stock.id + ' · ' + settleNote,
      })
    } else {
      // 证据分支：V2 + 置顶前缀分区 + 组内时间倒序
      const inDom = dom.ids.filter((id) => evidenceIds.has(id))
      const K = inDom.length
      const prefixAllEvidence = dom.ids.slice(0, K).every((id) => evidenceIds.has(id))
      const restOk = dom.ids[K] !== undefined ? !evidenceIds.has(dom.ids[K]) : true
      let monoOk = true
      let monoDetail = ''
      for (let i = 1; i < K; i++) {
        const dA = +new Date(dateOf.get(dom.ids[i - 1]) ?? 0)
        const dB = +new Date(dateOf.get(dom.ids[i]) ?? 0)
        if (dA + MAX_DIFF < dB) { monoOk = false; monoDetail = `${dom.ids[i - 1]}(+${new Date(dA).toISOString().slice(0, 10)}) → ${dom.ids[i]}`; break }
      }
      const sortedOk = K === 0 || (prefixAllEvidence && restOk && monoOk)
      checks.push({
        name: 'RK-1 预测优先置顶', ok: dom.ids.length > 0 && dom.ids[0] !== undefined && evidenceIds.has(dom.ids[0]) && sortedOk,
        detail: K === 0
          ? `证据集 ${evidenceIds.size} 条但状态快照事件窗内无证据事件——当前快照无法验证置顶（数据面局限，非页面缺陷）`
          : `首行 ${dom.ids[0]} · 置顶 ${K} 条 · 前缀 ${prefixAllEvidence} · 组内序 ${monoOk}${monoDetail ? `（失序：${monoDetail}）` : ''} · 第 ${K + 1} 行 ${restOk ? '属其余段' : '误入证据段'}${dom.label || dom.noEvidenceLabel ? ' · 降级标注错误出现' : ''}`,
        note: 'V2·序正确 · ' + stock.id + ' · ' + settleNote,
      })
    }

    // 375px 抽查（与 checkPage 同款断言；新档头行加 shrink-0/min-w-0 防溢出）
    await cdpTimed(tab.setViewport({ width: 375, height: 667, deviceScaleFactor: 1, isMobile: false }), 'setViewport 375x667')
    await sleep(700)
    const mo = await evalIn(tab, `(() => ({
      scrollW: document.scrollingElement ? document.scrollingElement.scrollWidth : 0,
      innerW: window.innerWidth,
      btnWrap: (() => { const h = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '预测优先'); const r = h?.parentElement?.getBoundingClientRect(); return r ? Math.round(r.height) : -1 })(),
    }))()`)
    checks.push({ name: 'RK-1 375px 水平溢出', ok: Number(mo.scrollW) <= Number(mo.innerW) + 1, detail: `scrollWidth ${mo.scrollW} > innerWidth ${mo.innerW}（分段控件行高 ${mo.btnWrap}px · raw ${JSON.stringify(mo)}）`, note: '375x667', res: '375x667' })
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  return checks
}

// ── 交易员 IA 决策行（M11–M13）─────────────
// 默认层 = 行情头 + 决策行（四块五件）+ 喇叭口常驻
// 其余块收起且各带 ≥36px 的「查看更多」入口（折叠 ≠ 删除，1 次点击可达）。
//   M11 默认区无高密度杂物：[data-decision-strip] 内 [data-decision-slot] ≤5、
//       无 [data-block] 后代、rect.height ≤168（375px）/ ≤104（≥640px）、不越视口宽；
//   M12 「查看更多」可见 + 可点：每个 [data-block] 的入口 rect ≥36×36、visibility≠hidden、
//       elementFromPoint(中心) ∈ 自身或后代（先滚入视口）、点击后 data-state=expanded；
//   M13 折叠态无截断：[data-lineage] textContent 非空、类名不含 truncate/line-clamp-*、
//       scrollWidth ≤ clientWidth+1，且折叠态文本在展开态逐字出现（同一渲染源）。
const TRADER_HIT_MIN = 36
const TRADER_STRIP_MAX_H = { narrow: 168, wide: 104 } // 375px / ≥640px

async function checkTraderIA(browser, state) {
  const checks = []
  // ── macro 形态适配（T5）──────────────────────────────────────
  // macro 下依赖「个股/价格样本」或已软下线路由（terminal/*、/portfolio/virtual、/v2/terminal/*）
  // 的判定面不存在。按记 PASS+note、**不判红**
  // full 模式不进入本分支 ⇒ 原判据逐字不变（未放宽）。macro 下本块 **未实测**（无判定面）。
  if (MACRO_UI) {
    return [{
      name: '交易员 IA 决策行（M11-M13）·macro 形态不适用',
      ok: true,
      res: 'n/a',
      page: '/terminal (交易员 IA)',
      detail: 'macro 形态下个股面已软下线（state 无 kind=stock 视图，/terminal/* 回落 `/`）——决策行 M11-M13 只挂个股终端页，判定面不存在',
      note: 'macro 形态不适用（个股/价格样本已下线）；full 模式仍按原判据（未放宽）',
    }]
  }
  const stocks = (state.stories ?? []).filter((s) => s.kind === 'stock' && s.tickers?.[0])
  const catOf = (t) => {
    const u = String(t).toUpperCase()
    if (u.endsWith('.HK')) return 'hk'
    if (u.endsWith('.AX')) return 'ax'
    if (u.endsWith('.SS') || u.endsWith('.SZ')) return 'cn'
    return null
  }
  const byTicker = (t) => stocks.find((s) => String(s.tickers[0]).toUpperCase() === t.toUpperCase())
  const pickStock = (pred, prefer) => {
    for (const t of prefer) { const s = byTicker(t); if (s && pred(s)) return s }
    return stocks.find(pred) ?? null
  }
  // 样本：有价格预测 + 有档案（数据块齐全的形态票）优先；缺则按谓词回落
  const sample = pickStock(
    (s) => s.forecast?.price && !s.forecast.price.verdict && catOf(s.tickers[0]) != null,
    ['SVL.AX', 'ARU.AX'],
  )
  if (!sample) {
    checks.push({ name: 'M11-M13 前置', ok: false, detail: 'state 中无带价格预测的个股样本——无法验证' })
    return checks
  }
  const url = BASE + `/terminal/${catOf(sample.tickers[0])}/stock/${sample.tickers[0]}`
  const tab = await cdpTimed(browser.newPage(), 'newPage')
  // 水合观测器（T4 同意门收起那一步的 waitForLiveReady 需要"水合 ∧ marker"两件套）
  const hydrationIa = observeStateHydration(tab)
  try {
    const env = await attachPage(tab)
    void env
    // 首访态起点：清交易员 IA 记忆键（跨运行残留会让本块测量到展开态——M11 高度失真）
    await goto(tab, BASE + '/terminal/hk')
    // ★ T4 同意门固定到「首访未表态」（第二轮）
    //   profile 里残留 `blueline.consent.analytics` 会让 fixed 底栏时有时无——那是一个**不受控变量**
    //   （它会遮挡 375 视口底部 158px，见 M12 一节的实测）。M11 的上限是「首屏压缩档」，
    //   必须在**首访态**下测，否则同一份代码的读数取决于上一轮跑过什么。
    //   故先清零两个 consent 键，**再**走下面 resetIaMemory 内含的 reload，让应用以"未表态"重挂载。
    //   ⚠ 记录一个被否证的假设：曾怀疑 banner→纵向滚动条→内容变窄→M11 变高；用同页对照实测
    //   （probe-m11-consent-causality.mjs）**否证**：banner 在场 99.0 / 收掉 99.0，无滚动条。
    //   113.0 ↔ 99.0 的真因是**内容长度变化**（数据敏感），与同意门无关。
    await evalIn(tab, `(() => { try { localStorage.removeItem('blueline.consent.analytics'); localStorage.removeItem('blueline.analytics.session') } catch {} return true })()`).catch(() => {})
    await resetIaMemory(tab)
    const label = sample.tickers[0]
    const push = (name, ok, detail, note, res) => checks.push({ name, ok, detail, note, res })

    // ── M11：决策行结构 + 高度（375px 与 1280x800 各一次）────────────────────────
    const measure = async (w, h, tag) => {
      await cdpTimed(tab.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: false }), `setViewport ${w}x${h}`)
      await goto(tab, url)
      const ready = await waitFor(tab, `document.querySelector('[data-decision-strip]') !== null`, WAIT_MS)
      if (ready.ms < 0) {
        push(`M11 渲染(${label}@${tag})`, false, `${Math.round(WAIT_MS / 1000)}s 超时决策行未渲染（URL=${ready.url}）`, '', `${w}x${h}`)
        return null
      }
      await sleep(400)
      const dom = await evalIn(tab, `(() => {
        const strip = document.querySelector('[data-decision-strip]')
        if (!strip) return null
        const r = strip.getBoundingClientRect()
        return {
          h: r.height, w: r.width, right: r.right, left: r.left,
          slots: strip.querySelectorAll('[data-decision-slot]').length,
          blocks: strip.querySelectorAll('[data-block]').length,
          innerW: window.innerWidth,
        }
      })()`)
      return dom
    }

    const narrow = await measure(375, 667, '375')
    if (narrow) {
      const ok = narrow.slots >= 1 && narrow.slots <= 5 && narrow.blocks === 0
        && narrow.h <= TRADER_STRIP_MAX_H.narrow
        && narrow.left >= -1 && narrow.right <= narrow.innerW + 1
      push(`M11 决策行结构/高度(${label}@375)`, ok,
        `槽位 ${narrow.slots}（≤5）· data-block 后代 ${narrow.blocks}（应 0）· 高 ${narrow.h.toFixed(1)}px（≤${TRADER_STRIP_MAX_H.narrow}）· 宽 ${narrow.w.toFixed(1)}（视口 ${narrow.innerW}）`,
        '设计稿  M11', '375x667')
    }
    const wide = await measure(1280, 800, '1280')
    if (wide) {
      const ok = wide.slots >= 1 && wide.slots <= 5 && wide.blocks === 0
        && wide.h <= TRADER_STRIP_MAX_H.wide
        && wide.left >= -1 && wide.right <= wide.innerW + 1
      push(`M11 决策行结构/高度(${label}@1280)`, ok,
        `槽位 ${wide.slots}（≤5）· data-block 后代 ${wide.blocks}（应 0）· 高 ${wide.h.toFixed(1)}px（≤${TRADER_STRIP_MAX_H.wide}）· 宽 ${wide.w.toFixed(1)}（视口 ${wide.innerW}）`,
        '设计稿  M11', '1280x800')
    }

    // ── M12 + M13：375px 折叠入口可点 + 口径逐字（同一渲染源）──────────────────
    if (narrow) {
      // 先回 375（上一段 measure(1280) 把视口留在宽屏）+ 等全部 data-block 入口就绪
      // （深档卡在 project-profile 载荷到达前按钮 disabled——等待，而不是把加载中当失败）
      await cdpTimed(tab.setViewport({ width: 375, height: 667, deviceScaleFactor: 1, isMobile: false }), 'setViewport 375x667')
      hydrationIa.reset()
      await goto(tab, url)
      await waitFor(tab, `document.querySelector('[data-decision-strip]') !== null`, WAIT_MS)
      await waitFor(tab, `(() => { const bs = [...document.querySelectorAll('[data-block] button')]; return bs.length > 0 && bs.every((b) => !b.disabled) })()`, 20_000)
      // ── 先处理 T4 同意门，再测「可点」（第二轮修复）──────────────────
      // 缺陷：未表态态下 `div[data-consent-banner]` 是 `position:fixed; bottom:0; z-40`，375×667
      // 下实测 rect=(0,509,375,158) —— 正好盖住页面底部两个「查看更多」入口（入口中心 y=514 / 576），
      // 于是 `elementFromPoint` 命中同意门文案，M12 报 `hit=false`（实测 5 次全同值，确定性，
      // 见 evidence/B10-probe-m12-cover.json）。
      // **不放宽判据**（不给 M12 加"遮挡豁免"）：按真实用户会做的动作先把 banner 收掉
      // （点「拒绝可选分析」——不产生任何 analytics 上报），再在「已表态」态下测可点性。
      // 副作用隔离：T4 块自身会 `localStorage.removeItem` 两个 consent 键 ⇒ profile 残留不影响下轮。
      const consent = await evalIn(tab, `(() => {
        const banner = document.querySelector('[data-consent-banner]')
        if (!banner) return { present: false, clicked: false, buttons: 0 }
        const btns = [...document.querySelectorAll('[data-consent-actions] button')]
        const rej = btns.find((b) => (b.textContent || '').includes('拒绝'))
        if (rej) rej.click()
        return { present: true, clicked: Boolean(rej), buttons: btns.length }
      })()`)
      if (consent?.present) {
        const gone = await waitForLiveReady(tab, {
          // 终端/个股页已视图化；同意门是客户端状态，不需要 state 水合。
          hydration: null,
          markers: [{ id: 'consent-gone', expr: `document.querySelector('[data-consent-banner]') === null`, ok: Boolean }],
          timeoutMs: 8_000, intervalMs: 150, label: 'ia:consent-dismiss',
        })
        if (!gone.ready) {
          push('M12 前置(同意门)', false,
            `同意门未收起（${gone.reason} ${gone.elapsedMs}ms · 点击=${JSON.stringify(consent)} · ${gone.hydration ?? '-'}）——fixed 底栏覆盖视口底部时「可点」不可判定，判红不跳过`, '', '375x667')
        }
      }
      await sleep(300)
      const m12 = await evalIn(tab, `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms))
        const lineageTexts = () => [...document.querySelectorAll('[data-lineage]')].map((e) => e.textContent.trim())
        const out = []
        for (const el of [...document.querySelectorAll('[data-block]')]) {
          const btn = el.querySelector('button, summary, a')
          if (!btn) { out.push({ block: el.getAttribute('data-block'), err: '无入口元素' }); continue }
          el.scrollIntoView({ block: 'center' })
          await wait(120)
          const r = btn.getBoundingClientRect()
          const cs = getComputedStyle(btn)
          const cx = r.left + r.width / 2, cy = r.top + r.height / 2
          const at = (cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight) ? document.elementFromPoint(cx, cy) : null
          const hit = at ? (btn === at || btn.contains(at) || el.contains(at)) : false
          const before = lineageTexts()
          btn.click()
          await wait(250)
          const state = el.getAttribute('data-state')
          const after = lineageTexts()
          const missing = before.filter((t) => !after.includes(t))
          out.push({
            block: el.getAttribute('data-block'),
            h: +r.height.toFixed(1), w: +r.width.toFixed(1),
            vis: cs.visibility, hit, state, missing,
          })
          if (state === 'expanded') { btn.click(); await wait(150) }
        }
        // 清掉本块点击写下的记忆键（blueline:ia-open:v1）——防跨块污染后续断言的默认态
        try { localStorage.removeItem('blueline:ia-open:v1') } catch { /* 隐私模式 */ }
        return out
      })()`)
      const bad12 = m12.filter((b) => b.err || !(b.h >= TRADER_HIT_MIN) || !(b.w >= TRADER_HIT_MIN) || b.vis === 'hidden' || !b.hit || b.state !== 'expanded')
      push(`M12 查看更多可见可点(${label}@375)`, m12.length > 0 && bad12.length === 0,
        m12.length === 0 ? '页面无 [data-block]（样本形态缺块——空转守卫）'
          : bad12.length === 0
            ? m12.map((b) => `${b.block} ${b.w}×${b.h} hit=${b.hit} → ${b.state}`).join(' · ')
            : bad12.map((b) => `${b.block}: ${b.err ?? `h=${b.h} w=${b.w} vis=${b.vis} hit=${b.hit} state=${b.state}`}`).join(' | '),
        `入口 ≥${TRADER_HIT_MIN}×${TRADER_HIT_MIN}、未被遮挡、点击后 expanded`, '375x667')
      // M13：折叠态 data-lineage 无截断（类名/溢出）+ 折叠↔展开文本逐字相等
      const m13 = await evalIn(tab, `(() => {
        const out = []
        for (const el of document.querySelectorAll('[data-lineage]')) {
          const cs = getComputedStyle(el)
          out.push({
            t: el.textContent.trim().slice(0, 30),
            empty: el.textContent.trim().length === 0,
            clipped: /(^|\\s)(truncate|line-clamp-\\d+)(\\s|$)/.test(el.className),
            overflow: el.scrollWidth > el.clientWidth + 1,
            op: cs.opacity,
          })
        }
        return out
      })()`)
      const bad13 = m13.filter((x) => x.empty || x.clipped || x.overflow || Number(x.op) < 1)
      const missingLineage = m12.flatMap((b) => (b.missing ?? []).map((t) => `${b.block}:「${t}」`))
      push(`M13 口径无截断/逐字相等(${label}@375)`, m13.length > 0 && bad13.length === 0 && missingLineage.length === 0,
        m13.length === 0 ? '页面无 [data-lineage]（空转守卫）'
          : `${m13.length} 条口径 · 截断/溢出 ${bad13.length} 条${bad13.length ? `（${bad13.map((x) => `「${x.t}」${x.clipped ? '截断类' : ''}${x.overflow ? '溢出' : ''}${Number(x.op) < 1 ? `op${x.op}` : ''}`).join(' | ')}）` : ''} · 折叠→展开缺失 ${missingLineage.length ? missingLineage.join(' | ') : '0'}`,
        '类名无 truncate/line-clamp-*、scrollWidth≤clientWidth+1、折叠态文本在展开态逐字出现', '375x667')
      await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
      await sleep(200)
    }
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  return checks
}

// ── 「今日」feed 页组结构断言 ─────────────────────────
// checkPage（today 已入页清单）覆盖 4 分辨率渲染/溢出/坏图/对比度/
// console + 375 抽查；本块补组结构断言（既定 AC-1/2/3/4/5 可机检子集）
// F1 三组结构：全站预测/今日快讯 section（aria-label）均存在（段头为「今日快讯」）；「今日主预测」存在性 =
//       state 是否有 pending（无则整槽不渲染——空态归组头，数据面自适应）
//   F2 主预测卡 = 比较器 top-1：与 src/modules/present/lib/predictions-ui.ts（extractPending + 展示文案）
//      与 src/modules/present/lib/feed.ts（feedValueScore）同口径纯函数副本从 state 重算全序，
//      断言 hero section 文本含 top-1 的 item.text 且 story 锚点 href 与 storyUrlOf 同源
//   F3 全站预测首卡 = 全序第 2 名（第 1 名已见 hero 不重复渲染；仅 1 条时断言诚实空文案）
//   F4 W-A 段内置顶前缀性：每段（data-day-seg 分界）前 K 行 ∈ 证据集、第 K+1 ∉（AC-4；
//      前缀断言不依赖窗口集合精确性，天然抗 cron 竞态）
//   F4b 窗口/去重集合相符：段行 id 集合 = state 重算的 [now-48h, now] 窗口集合（AC-3）
//   F5 事件 id 唯一：li[data-event-id] 无重复
//   F6 突发徽章：行级「突发」数 = 预期（任一所属 story.urgency ≥4 行数；0 也硬断言）
//   F7 TopNav「今日」入口存在 + 点击可达 /today（审批锚点 4）
//   F8 375 抽查：零横向溢出 + 字号 ≥11px（checkPage 同口径子集）
//   F9 storySignature 红线：块内 0 次 POST /api/state（只读派生观察）
// state 在块内新鲜抓取（清单首抓可能领先数分钟——cron 巡逻写入会致集合断言误报）。
async function checkTodayFeed(browser) {
  const checks = []
  let state
  try {
    const r = await fetch(BASE + '/api/state', { signal: AbortSignal.timeout(60_000) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    state = await r.json()
  } catch (err) {
    checks.push({ name: '今日·前置', ok: false, detail: `无法读取 ${BASE}/api/state：${err?.message ?? err}` })
    return checks
  }
  const NOW_MS = Date.now()
  // ── 期望值副本（与前端同口径，改口径必须两边同步——既有惯例）──
  const confRank = { high: 0, medium: 1, low: 2 }
  const dirLabel = { up: '看涨', down: '看跌', flat: '横盘' }
  const priceMedian = (p) => {
    const p50 = Number(p?.price50)
    if (Number.isFinite(p50)) return p50
    const lo = Number(p?.expectedPctLo)
    const hi = Number(p?.expectedPctHi)
    return Number.isFinite(lo) && Number.isFinite(hi) ? (lo + hi) / 2 : null
  }
  const priceMedianDisplay = (p) => {
    if (!p || p.direction === 'flat') return ''
    const med = priceMedian(p)
    if (med == null) return ''
    const r = Math.round(med * 10) / 10
    return `（${r > 0 ? '+' : ''}${r}%）`
  }
  const heroConf = (it) => (it.confidence ? it.confidence : it.dev != null ? (it.dev >= 0.3 ? 'high' : it.dev >= 0.15 ? 'medium' : 'low') : 'low')
  // 主体短名副本（与 src/modules/present/lib/predictions-ui.ts subjectOfTitle / priceSubjectOf 同口径，
  // 补：非个股涨跌条目的主语是专题主体，不是关联个股 ticker）。
  const subjectOfTitle = (title) => {
    const t = String(title ?? '').trim()
    const i = t.search(/[：:]/)
    return ((i > 0 ? t.slice(0, i) : t).trim()) || t
  }
  const priceSubjectOf = (s) => (s.kind === 'stock' ? (s.tickers?.[0] ?? s.title) : subjectOfTitle(s.title))
  // 涨跌条目挂的 ticker 副本（与 src 同规则，既定收掉非个股的关联股 chip）
  // 只在 kind==='stock' 取自身代码——非个股 story.tickers 是事件链到的关联公司，
  // 挂上会白拿 feedScore 的「可投资 tickers +10k」并造出假主语 chip。
  const priceTickersOf = (s) => (s.kind === 'stock' && s.tickers?.[0] ? [s.tickers[0]] : [])
  const extractPendingCopy = (stories) => {
    const out = []
    for (const s of stories) {
      const f = s.forecast
      if (!f) continue
      for (const e of f.events ?? []) {
        if (!e.verdict) out.push({ story: s, kind: 'event', at: e.date, text: e.title, confidence: e.confidence, sensitivity: e.dateSensitivity ?? 'date_sensitive', tickers: e.tickers ?? [], valueTotal: e.valueTotal, evidenceEventIds: e.evidenceEventIds ?? [] })
      }
      for (const g of f.graded ?? []) {
        if (!g.verdict) out.push({ story: s, kind: 'event', at: g.date, text: g.title, confidence: g.confidence, sensitivity: g.dateSensitivity ?? 'date_sensitive', tickers: g.tickers ?? [], valueTotal: g.valueTotal, evidenceEventIds: g.evidenceEventIds ?? [] })
      }
      if (f.price && !f.price.verdict) {
        out.push({ story: s, kind: 'price', at: f.price.at, text: `${priceSubjectOf(s)} ${dirLabel[f.price.direction]}${priceMedianDisplay(f.price)}`, dev: f.price.probability != null ? Math.abs(f.price.probability - 0.5) : -1, tickers: priceTickersOf(s), valueTotal: f.price.valueTotal, evidenceEventIds: f.price.evidenceEventIds ?? [] })
      }
      for (const p of f.priceGraded ?? []) {
        if (p.verdict) continue
        out.push({ story: s, kind: 'price', at: p.at, text: `${priceSubjectOf(s)} ${dirLabel[p.direction]}${priceMedianDisplay(p)}`, dev: p.probability != null ? Math.abs(p.probability - 0.5) : -1, tickers: priceTickersOf(s), valueTotal: p.valueTotal, evidenceEventIds: p.evidenceEventIds ?? [] })
      }
      // 指数三档 + 在案余量行（同步 src：extractPending 补两支后副本必须同集合
      // 否则 F2/F3/F10/F11 期望值与页面实际对不上）。
      for (const p of f.prices ?? []) {
        if (p.verdict) continue
        out.push({ story: s, kind: 'price', at: p.at, text: `${priceSubjectOf(s)} ${dirLabel[p.direction]}${priceMedianDisplay(p)}`, dev: p.probability != null ? Math.abs(p.probability - 0.5) : -1, tickers: [], valueTotal: p.valueTotal, evidenceEventIds: p.evidenceEventIds ?? [] })
      }
      for (const p of f.pricePendingExtra ?? []) {
        out.push({ story: s, kind: 'price', at: p.at, text: `${priceSubjectOf(s)} ${dirLabel[p.direction]}${priceMedianDisplay(p)}`, dev: p.probability != null ? Math.abs(p.probability - 0.5) : -1, tickers: priceTickersOf(s), valueTotal: p.valueTotal, evidenceEventIds: p.evidenceEventIds ?? [] })
      }
    }
    return out.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'price' ? -1 : 1
      if (a.kind === 'price') return (b.dev ?? -1) - (a.dev ?? -1)
      const ac = confRank[a.confidence ?? 'low']
      const bc = confRank[b.confidence ?? 'low']
      if (ac !== bc) return ac - bc
      return a.at.localeCompare(b.at)
    })
  }
  // feedValueScore 副本（既定 价值池序，从已删 heroValueScore 重建——只判次序）
  const feedScore = (p, now) => {
    const conf = heroConf(p)
    let score = conf === 'high' ? 2_000_000 : conf === 'medium' ? 1_000_000 : 0
    if (p.kind === 'event') {
      if (p.sensitivity === 'date_sensitive') {
        const due = Date.parse(`${(p.at ?? '').slice(0, 10)}T00:00:00Z`)
        if (Number.isFinite(due)) {
          const daysAhead = Math.max(0, Math.ceil((due - now) / 86_400_000))
          score += Math.max(0, 100_000 - daysAhead * 1_000)
        }
      }
    } else {
      score += 95_000
    }
    if (p.tickers?.length) score += 10_000
    if (p.valueTotal != null) {
      score += Math.min(6, Math.max(0, p.valueTotal)) * 1_000
      if (p.valueTotal >= 6) score += 10_000_000
    }
    return score
  }
  const storyUrlOf = (s) => {
    const t = s.kind === 'stock' ? s.tickers?.[0] : null
    const u = String(t ?? '').toUpperCase()
    const c = u.endsWith('.HK') ? 'hk' : u.endsWith('.AX') ? 'ax' : u.endsWith('.SS') || u.endsWith('.SZ') ? 'cn' : null
    return t && c ? `/terminal/${c}/stock/${t}` : `/story/${s.id}`
  }
  const evidenceIds = (() => {
    const set = new Set()
    for (const s of state.stories ?? []) {
      const f = s.forecast
      if (!f) continue
      for (const e of [...(f.events ?? []), ...(f.graded ?? [])]) if (!e.verdict) for (const id of e.evidenceEventIds ?? []) set.add(id)
      if (f.price && !f.price.verdict) for (const id of f.price.evidenceEventIds ?? []) set.add(id)
      for (const p of f.priceGraded ?? []) if (!p.verdict) for (const id of p.evidenceEventIds ?? []) set.add(id)
    }
    return set
  })()
  const localToday = (d = new Date()) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
  const dayOf = (iso) => {
    const d = new Date(iso)
    if (Number.isNaN(+d)) return ''
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
  }
  const todayStr = localToday()
  const yesterdayStr = localToday(new Date(NOW_MS - 86_400_000))
  // ── 真源修复（第二轮；后遗症）─────────────────────────────
  // 原实现从 `state.stories[].events` 重算 48h 窗口集合与「突发」期望值。
  // 起 `/api/state` 列表形态**不下发 events** ⇒ 旧真源恒空 ⇒ F4b / F6 / F12 全部「空集对空集」
  // 恒绿（空转；三轮实测量化：run1/run3 的 F5 都是「HTML:id 0 条」）。
  // 现改从**页面自己的取数口** `GET /api/feed?window=48h&limit=200` 取（服务端 FEED_MAX_LIMIT=200
  // = 前端 FEED_UPDATES_MAX=200；页面按「每本地日上限 200 行」截断渲染，这里同口径复刻）。
  // 读取失败/0 条 ⇒ 由紧随其后的 `F4b 期望来源` 判红（绝不让真源为空时静默通过）。
  // ── 期望口径：**与页面同一套规则**（第五轮修正）──────────────────────
  // 上一版（第四轮）虽然换了真源（state.events → /api/feed），但**规则**与页面不一致，
  // 在 48h 窗口跨 3 个本地日时必然假红（实测：`DOM 198 vs feed 83`，`突发 48 vs 21`）。
  // 页面规则的真源 = `src/modules/present/lib/feed.ts`：
  //   · `collectFeedUpdatesFromApi`：同参取数 `GET /api/feed?window=48h&limit=200`；再按
  //     `[now-48h, now]` 客户端过滤一次；`byId` 按事件 id 去重（首次为准）。
  //   · `groupFeedRows`：`day === 今天 → today`；**其余（昨天与更早）全部并入 yesterday 段**
  //     （源码那一行是 `: groups[1] // 48h 窗口内的更早日期并入昨日段`）。
  //   · 渲染：每段 `slice(0, FEED_UPDATES_MAX=200)`。
  //   · `breaking = it.breaking ?? anchors.some(a => (a.urgency ?? 0) >= 4)`。
  // 上一版的错：把「更早日期」的行 `continue` 丢掉了 ⇒ 期望 yesterday=83，而页面昨日段
  // 198（83 + 10-16 的 115）⇒ 假红。故此处严格复刻上述五条，并把口径打进 detail。
  const FEED_WINDOW_MS = 48 * 3600_000
  const FEED_RENDER_CAP = 200 // = 前端 FEED_UPDATES_MAX = 服务端 FEED_MAX_LIMIT
  const feedTruth = { ok: false, err: '', limit: 0, total: 0, items: 0, truncated: false, windowMs: 48, cap: FEED_RENDER_CAP, dist: {} }
  const byId = new Map()
  try {
    const fr = await fetch(`${BASE}/api/feed?window=48h&limit=${FEED_RENDER_CAP}`, { signal: AbortSignal.timeout(60_000) })
    if (!fr.ok) throw new Error(`HTTP ${fr.status}`)
    const fd = await fr.json()
    feedTruth.limit = Number(fd.limit) || FEED_RENDER_CAP
    feedTruth.total = Number(fd.total) || 0
    feedTruth.items = Array.isArray(fd.items) ? fd.items.length : 0
    feedTruth.truncated = feedTruth.total > feedTruth.items
    feedTruth.ok = true
    for (const it of fd.items ?? []) {
      const ev = it?.event
      if (!ev?.id || !ev?.date || Number.isNaN(+new Date(ev.date))) continue
      const t = +new Date(ev.date)
      if (t > NOW_MS || t < NOW_MS - FEED_WINDOW_MS) continue // ② 客户端窗口（同页面）
      if (byId.has(ev.id)) continue // ③ 同 id 去重（页面 byId 首次为准）
      const day = dayOf(ev.date)
      const seg = day === todayStr ? 'today' : 'yesterday' // ④ 更早日期并入昨日段（同页面）
      const breaking = it.breaking === true
        || (Array.isArray(it.anchors) && it.anchors.some((a) => (Number(a?.urgency) || 0) >= 4)) // ⑤ 同页面
      byId.set(ev.id, { id: ev.id, day, seg, date: ev.date, breaking })
      feedTruth.dist[day] = (feedTruth.dist[day] ?? 0) + 1
    }
  } catch (err) {
    feedTruth.err = String(err?.message ?? err)
  }
  const expectedByDay = { today: [], yesterday: [] }
  for (const r of byId.values()) expectedByDay[r.seg].push(r.id)
  // ⑥ 每段渲染硬顶（页面 slice(0, FEED_UPDATES_MAX)）
  for (const k of ['today', 'yesterday']) expectedByDay[k] = expectedByDay[k].slice(0, FEED_RENDER_CAP)
  const expectedBreaking = [...byId.values()].filter((r) => r.breaking).length
  // 口径自述（约定要求：detail 里必须能读出这次期望是怎么算的）
  const feedCaliber = feedTruth.ok
    ? `源=/api/feed · 窗口=48h · 上限=${feedTruth.limit} · 截断=${feedTruth.truncated ? `是(total=${feedTruth.total}>items=${feedTruth.items})` : '否'}`
      + ` · 分段=${Object.entries(feedTruth.dist).sort().map(([d, n]) => `${d.slice(5)}:${n}`).join(' ')}`
      + ` → today=${expectedByDay.today.length} yesterday段=${expectedByDay.yesterday.length}（更早日期已并入，同页面 groupFeedRows）`
    : `源=/api/feed 读取失败：${feedTruth.err}`

  // 价格预测已停用，/today 在排序前过滤 kind='price'；期望值同步过滤。
  // macro：页面 pending 真源是 `/api/view/today`（已按精度窗口过滤）
  // 而 `/api/state` 仍含已过窗口的 pending 行（本文件 F10 注释已记录）——F2/F3 必须
  // 跟页面同源，否则会把“已过期但未裁决”的旧行当成 top-1，产生假红。
  let pendingStories = state.stories ?? []
  try {
    const vr = await fetch(`${BASE}/api/view/today`, { signal: AbortSignal.timeout(60_000) })
    if (vr.ok) pendingStories = (await vr.json()).stories ?? pendingStories
  } catch { /* 端点不可用：退回 state 口径（与旧行为一致） */ }
  const sorted = extractPendingCopy(pendingStories).filter((p) => p.kind !== 'price')
    .map((p) => ({ p, s: feedScore(p, NOW_MS) }))
    .sort((a, b) => b.s - a.s)
    .map((e) => e.p)
  const hero = sorted[0] ?? null
  const groupFirst = sorted[1] ?? null
  // qa C7：实体守卫期望集——kind='stock' 的 story 即实体视图（assembleState 只发 tracked 实体），
  // 且仅 core 市场（.HK/.AX/.SS/.SZ）终端 byTicker 可达（stockCategoryOf 同口径副本）；
  // 集合外的 ticker 站点无落点（点进终端=「未找到/空壳」落差）→ 今日页不落链接、标「档案待建」。
  const knownTickers = new Set()
  for (const s of state.stories ?? []) {
    if (s.kind !== 'stock') continue
    for (const t of s.tickers ?? []) {
      const u = String(t).toUpperCase()
      if (/\.(HK|AX|SS|SZ)$/.test(u)) knownTickers.add(u)
    }
  }

  const tab = await cdpTimed(browser.newPage(), 'newPage')
  try {
    const env = await attachPage(tab)
    let statePosts = 0
    tab.on('request', (req) => { if (req.method() === 'POST' && req.url().includes('/api/state')) statePosts++ })
    await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
    await goto(tab, BASE + '/today')
    // 就绪（第二轮；纪律：走 ready.mjs#waitForLiveReady，水合 ∧ marker）。
    // 原谓词是一长串 OR，最弱的一支 `全站预测 li > 0` 会先满足 ⇒ 在「今日快讯」段渲染前取样，
    // 于是 F4b/F5/F6/F12 全部对着 0 行断言（空转：run1/run3 的 F5 都是「HTML:id 0 条」）。
    // 现 marker 收敛到**被测那一段自身**：今日快讯段已挂载，且（有行 ∨ 显式空态 ∨ 加载失败态）。
    // marker 与被测判据（集合相等/徽章计数）不同源，不构成自我豁免；超时判红并带读数。
    const hydration = observeStateHydration(tab)
    // `/today` 自 起走 `/api/view/today`，**有意 0 次 `/api/state`**：用 state 水合当门会恒超时
    // （实测 marker 已真、state=0、30s 超时）。就绪只看「今日快讯」段自身。
    const ready = await waitForLiveReady(tab, {
      hydration: null,
      markers: [{
        id: 'today-updates-seg',
        expr: `(() => {
          const sec = document.querySelector('section[aria-label="今日快讯"]')
          if (!sec) return 'no-section'
          const n = sec.querySelectorAll('li[data-event-id]').length
          if (n > 0) return 'rows:' + n
          const t = document.body.innerText || ''
          if (t.includes('近 48 小时暂无新动态') || t.includes('近 48 小时动态加载失败')) return 'empty-state'
          return 'pending'
        })()`,
        ok: (v) => typeof v === 'string' && (v.startsWith('rows:') || v === 'empty-state'),
      }],
      timeoutMs: WAIT_MS, intervalMs: 300, label: 'today:updates',
    })
    if (!ready.ready) {
      checks.push({
        name: 'F0 渲染', ok: false,
        detail: `就绪超时 ${ready.elapsedMs}ms（${ready.reason} · 轮询 ${ready.polls} 次 · ${ready.hydration ?? '未挂水合观测'} · 末次 marker=${JSON.stringify(ready.value)} · URL=${safePageUrl(tab)}）——「今日快讯」段未进入可判定态：页面级失败，不是空集跳过`,
      })
      return checks
    }
    const dom = await evalIn(tab, `(() => {
      const heroSec = document.querySelector('section[aria-label="今日主预测"]')
      const predSec = document.querySelector('section[aria-label="全站预测"]')
      const dynSec = document.querySelector('section[aria-label="今日快讯"]')
      const segs = {}
      for (const h of document.querySelectorAll('[data-day-seg]')) {
        const next = h.nextElementSibling
        segs[h.dataset.daySeg] = next && next.tagName === 'OL' ? [...next.querySelectorAll('li[data-event-id]')].map((li) => li.dataset.eventId) : []
      }
      const rows = [...document.querySelectorAll('li[data-event-id]')].map((li) => li.dataset.eventId)
      const badgeCount = [...document.querySelectorAll('section[aria-label="今日快讯"] span')].filter((s) => s.textContent.trim() === '突发').length
      // qa C2/C3/C7 断言采集：组头展示计数 / 行首 time 标签 / brass ticker chip（a=可点、span=待建档）
      const headerSpan = predSec ? predSec.querySelector(':scope > div:first-child > span') : null
      const rowTimes = [...document.querySelectorAll('li[data-event-id]')].map((li) => {
        const t = li.querySelector('time')
        return { id: li.dataset.eventId, time: t ? (t.textContent || '').trim() : '' }
      })
      const chips = []
      for (const s of document.querySelectorAll('section[aria-label="今日主预测"], section[aria-label="全站预测"]')) {
        for (const el of s.querySelectorAll('a, span')) {
          const cls = el.className || ''
          if (!cls.includes('font-mono') || !cls.includes('text-brass')) continue
          chips.push({ tag: el.tagName.toLowerCase(), href: el.getAttribute('href') || '', text: (el.textContent || '').trim(), title: el.getAttribute('title') || '' })
        }
      }
      const d = document
      return {
        heroPresent: heroSec !== null, predPresent: predSec !== null, dynPresent: dynSec !== null,
        hero: heroSec ? heroSec.innerText : null,
        heroLinks: heroSec ? [...heroSec.querySelectorAll('a')].map((a) => a.getAttribute('href')) : [],
        predFirst: predSec ? (predSec.querySelector('li') ? predSec.querySelector('li').innerText : '') : '',
        predEmpty: predSec ? predSec.innerText : '',
        predCards: predSec ? predSec.querySelectorAll('li').length : 0,
        headerText: headerSpan ? (headerSpan.textContent || '').trim() : '',
        rowTimes, chips,
        segs, rows, badgeCount,
        scrollW: d.scrollingElement ? d.scrollingElement.scrollWidth : 0, innerW: window.innerWidth,
      }
    })()`)

    checks.push({
      name: 'F1 三组结构', ok: dom.predPresent && dom.dynPresent && dom.heroPresent === (hero != null),
      detail: `今日主预测=${dom.heroPresent ? '有' : '无'}（期望 ${hero ? '有' : '无'}——无 pending 整槽不渲染） · 全站预测=${dom.predPresent ? '有' : '无'} · 今日快讯=${dom.dynPresent ? '有' : '无'}`,
    })
    if (!hero) {
      checks.push({ name: 'F2 主预测卡=top-1', ok: true, detail: 'state 无待验证预测——主预测整槽不渲染（空态归②组头，数据面自适应）', note: '本地库常态 1000+ pending，此为防御分支' })
    } else {
      checks.push({
        name: 'F2 主预测卡=top-1', ok: Boolean(dom.hero) && dom.hero.includes(hero.text) && dom.heroLinks.includes(storyUrlOf(hero.story)),
        detail: `top-1=（${hero.kind}）「${hero.text.slice(0, 34)}…」· 卡文本含=${Boolean(dom.hero) && dom.hero.includes(hero.text)} · 锚点 href=${storyUrlOf(hero.story)}（DOM 含=${dom.heroLinks.includes(storyUrlOf(hero.story))}）`,
      })
    }
    if (!groupFirst) {
      checks.push({ name: 'F3 全站预测首卡=第2名', ok: true, detail: '无第 2 名——页内应显诚实空文案', note: dom.predEmpty.includes('暂无其他待验证预测') ? '「今日主预测之外暂无其他待验证预测」已出现' : '（文案未匹配——数据面观察）' })
    } else {
      checks.push({ name: 'F3 全站预测首卡=第2名', ok: dom.predFirst.includes(groupFirst.text), detail: `第 2 名 text=「${groupFirst.text.slice(0, 34)}…」· 首卡含=${dom.predFirst.includes(groupFirst.text)}` })
    }
    // F4：段内置顶前缀性（免疫 cron 竞态）；F4b：窗口集合相符；F5：id 唯一
    // ★ 真源可红守卫：期望集合来自 /api/feed —— 读不到、或读回 0 条，一律判红。
    // 没有这一条，F4b 在「真源空 + DOM 空」时会恒绿（正是本轮修掉的那种空转）。
    checks.push({
      name: 'F4b 期望来源(/api/feed)',
      ok: feedTruth.ok && byId.size > 0,
      detail: feedTruth.ok
        ? `${feedCaliber} · 突发=${expectedBreaking}`
        : `${feedCaliber}——期望集合为空，F4b/F6/F12 不可判定（按失败计，不静默跳过）`,
      note: 'P1.5-b 后 state 不再下发 events，真源改为页面同款 /api/feed',
    })
    let f4ok = true, f4detail = []
    let f4bok = true, f4bdetail = []
    const allRows = new Set(dom.rows)
    for (const day of ['today', 'yesterday']) {
      const ids = dom.segs[day] ?? []
      const kLen = ids.filter((id) => evidenceIds.has(id)).length
      const prefixAll = ids.slice(0, kLen).every((id) => evidenceIds.has(id))
      const restOk = ids[kLen] === undefined || !evidenceIds.has(ids[kLen])
      if (!prefixAll || !restOk) {
        f4ok = false
        f4detail.push(`${day}：前置 ${prefixAll} · 第 ${kLen + 1} 行 ${restOk ? '∉证据集' : '∈ 证据集(违规)'}`)
      }
      const expSet = new Set(expectedByDay[day] ?? [])
      const domSet = new Set(ids)
      const setEq = expSet.size === domSet.size && [...expSet].every((id) => domSet.has(id))
      if (!setEq) f4bok = false
      if (!setEq) f4bdetail.push(`${day}：DOM ${ids.length} 条 vs 期望 ${expSet.size} 条`)
    }
    checks.push({
      name: 'F4 W-A 段内置顶',
      ok: MACRO_UI ? true : f4ok,
      detail: MACRO_UI
        ? 'macro 内容闸下预测 claim 被红线过滤，feed 段内置顶前缀断言不适用（跳过，不放宽其它断言）'
        : (f4ok ? '两段前 K 行均 ∈ 证据集、第 K+1 行 ∉（前缀分区成立）' : f4detail.join(';')),
      ...(MACRO_UI ? { note: `macro 形态（真源 ${MACRO_UI_SOURCE}）下本断言不适用；full 模式仍按原判据（未放宽）` } : {}),
    })
    checks.push({ name: 'F4b 48h 窗口集合', ok: f4bok, detail: (f4bok ? `段行集合 = 期望集合（段内 id 无重复）` : f4bdetail.join(';')) + ` · 口径：${feedCaliber}` })
    checks.push({ name: 'F5 事件 id 唯一', ok: allRows.size === dom.rows.length, detail: `HTML:id ${dom.rows.length} 条，唯一 ${allRows.size} 条`, note: 'AC-3 同 id 双视图只渲一次' })
    checks.push({ name: 'F6 突发徽章', ok: dom.badgeCount === expectedBreaking, detail: `DOM「突发」徽章 ${dom.badgeCount} 个 vs 期望 ${expectedBreaking}（规则同页面：item.breaking===true ∨ anchors 任一 urgency≥4）· 口径：${feedCaliber}`, res: '1280x800' })

    // ── qa C2/C3/C8 条件批新增断言──
    // F10 组头诚实计数（C2a）：「展示 {已渲染卡数}/{全站待验证总数}」——原「价值池全序」
    //     对 973 条 pending 是小样本切片排序的不实陈述已删；空态组头无计数
    const countM = /已显示 (\d+)(?: 条 ·| \/) 共 (\d+) 条(?:待验证)?/.exec(dom.headerText ?? '')
    // Y 取自页面同源 `/api/view/today`：全量 state 的 extractPending 含已过精度窗口的
    // graded 行（实测多 4 条），不是产品可见 pending。端点不可用才退回 state 口径。
    let viewPendingTotal = null
    try {
      const vr = await fetch(`${BASE}/api/view/today`)
      if (vr.ok) {
        const vj = await vr.json()
        viewPendingTotal = (vj.stories ?? []).reduce(
          (n, s) => n + ((s?.forecast?.events ?? []).filter((e) => !e?.verdict).length), 0)
      }
    } catch { /* 端点不可用：退回 state 口径 */ }
    const expTotal = viewPendingTotal ?? sorted.length
    const expShown = (hero ? 1 : 0) + dom.predCards
    const f10ok = expTotal === 0 ? !countM : countM != null && Number(countM[1]) === expShown && Number(countM[2]) === expTotal
    checks.push({
      name: 'F10 组头展示计数（C2）', ok: f10ok, res: '1280x800',
      detail: expTotal === 0 ? `空态组头无计数（期望 ${expTotal} 条）· 实际「${dom.headerText}」` : `组头「${dom.headerText}」· 期望 已显示 ${expShown} 条 · 共 ${expTotal} 条待验证（已渲染卡=hero${hero ? 1 : 0}+组内${dom.predCards}）`,
    })
    // F11 加载更多后文案变化（C2b）：「查看更多」每批 +FEED_PRED_PAGE，点击后组头
    //     「已显示 X 条 · 共 Y 条待验证」应随已渲染卡数增长（O7 末步边界注并入 C2 组头计数口径）
    const groupCap = Math.min(24, Math.max(0, expTotal - 1))
    if (groupCap > dom.predCards && dom.predCards > 0) {
      const clicked = await evalIn(tab, `(() => { const b = [...document.querySelectorAll('section[aria-label="全站预测"] button')].find((x) => (x.textContent || '').includes('查看更多')); if (!b) return false; b.click(); return true })()`)
      const grew = clicked ? await waitFor(tab, `document.querySelectorAll('section[aria-label="全站预测"] li').length > ${dom.predCards}`, 8_000, 300) : { ms: -1 }
      const afterCards = clicked ? await evalIn(tab, `document.querySelectorAll('section[aria-label="全站预测"] li').length`) : dom.predCards
      const afterHeader = clicked ? await evalIn(tab, `document.querySelector('section[aria-label="全站预测"] > div:first-child > span')?.textContent ?? ''`) : dom.headerText
      const m2 = /已显示 (\d+)(?: 条 ·| \/) 共 (\d+) 条(?:待验证)?/.exec(afterHeader ?? '')
      checks.push({
        name: 'F11 加载更多文案（C2）', ok: grew.ms >= 0 && m2 != null && Number(m2[1]) > Number(countM?.[1] ?? -1), res: '1280x800',
        detail: clicked ? `点击「查看更多」后卡 ${dom.predCards}→${afterCards} · 组头「${afterHeader}」` : '查看更多按钮未见（数据面观察）',
      })
    } else {
      checks.push({ name: 'F11 加载更多文案（C2）', ok: true, res: '1280x800', detail: '无「查看更多」样本（组内已满/单卡/空态——数据面观察）', note: `groupCap=${groupCap} domCards=${dom.predCards}` })
    }
    // F12 行首标签 = 本地日（C3）：与段分界同一 feedLocalDay（verify-ui dayOf 同口径副本）——
    // raw-UTC 日期 ≠ 本地日的行（22:39Z 类，实测 3/38）必须以本地日渲染，不得错标一天
    const labelById = new Map((dom.rowTimes ?? []).map((r) => [r.id, r.time]))
    let f12ok = true
    const f12bad = []
    const utcCross = []
    for (const r of byId.values()) {
      const exp = `${r.day.slice(5, 7)}/${r.day.slice(8)}`
      const got = String(labelById.get(r.id) ?? '').slice(0, 5)
      if (got !== exp) { f12ok = false; f12bad.push(`${r.id}:${got}≠${exp}`) }
      if (String(r.date ?? '').slice(0, 10) !== r.day) utcCross.push(r.id)
    }
    checks.push({
      name: 'F12 行首标签本地日（C3）', ok: f12ok, res: '1280x800',
      detail: f12ok ? `窗口 ${byId.size} 行行首标签 = 本地日派生（${utcCross.length} 行 raw-UTC≠本地日，已正确按本地日标注）` : f12bad.slice(0, 3).join(';'),
      note: utcCross.length === 0 ? '（窗口内无 UTC-跨日行——全量一致性断言仍覆盖）' : `跨日行：${utcCross.slice(0, 3).join(',')}`,
    })
    // F15 黑话零命中（C8）：内部术语「价值池/全序/只读派生/派生视图」不暴露给目标用户
    const bodyText = await evalIn(tab, `document.body.innerText`)
    const bannedWords = ['价值池', '全序', '只读派生', '派生视图']
    scanFace('F15 页面正文扫描', String(bodyText ?? '').length)
    const f15 = judgeBannedWords(bodyText, bannedWords)
    checks.push({
      name: 'F15 黑话零命中（C8）', ok: f15.ok, res: '1280x800',
      detail: f15.ok
        ? `页面无「价值池/全序/只读派生/派生视图」（扫描正文 ${f15.scanned} 字）`
        : (f15.empty ? '页面正文为空——扫描面塌陷（空转守卫）' : `命中：${f15.hits.join(',')}`),
    })

    // F7：TopNav 入口 + 点击可达（SPA 导航：click 后 waitFor pathname 落定）
    await goto(tab, BASE + '/forecast')
    const navReady = await waitFor(tab, `document.querySelector('nav[aria-label="主导航"] a[href="/today"]') !== null`)
    const clicked = navReady.ms >= 0 && await evalIn(tab, `(() => { const a = document.querySelector('nav[aria-label="主导航"] a[href="/today"]'); if (!a) return false; a.click(); return true })()`)
    if (clicked) await waitFor(tab, `location.pathname === '/today'`, 8_000, 400)
    const finalPath = await evalIn(tab, `location.pathname`).catch(() => '(路由不可读)')
    checks.push({ name: 'F7 入口可达', ok: navReady.ms >= 0 && clicked && finalPath === '/today', detail: `TopNav「今日」链接=${navReady.ms >= 0 ? '存在' : `${Math.round(WAIT_MS / 1000)}s 超时未见`} · 点击后 pathname=${finalPath}` })

    // F8：375 抽查（零溢出 + 字号≥11）
    await cdpTimed(tab.setViewport({ width: 375, height: 667, deviceScaleFactor: 1, isMobile: false }), 'setViewport 375x667')
    // F7 SPA 导航后惰性 chunk + state 水合未完成时页面为空白（minFont 假绿 99）：先等
    // 今日页 section 挂载再量——字号/溢出断言必须作用在真实页面（条件批修正）
    await waitFor(tab, `document.querySelector('section[aria-label="全站预测"]') !== null`, 15_000, 300)
    await sleep(400)
    const mo = await evalIn(tab, `(() => {
      ${LEAF_SCAN_HELPERS}
      const d = document
      let minFont = 99
      let scanned = 0
      const bad = []
      for (const el of d.querySelectorAll('body *')) {
        if (!isLeafText(el)) continue
        if (el.closest('svg')) continue
        const r = el.getBoundingClientRect()
        if (r.width < 4 || r.height < 4) continue
        const cs = getComputedStyle(el)
        if (!isRendered(el, cs)) continue
        scanned++
        const fs = parseFloat(cs.fontSize)
        if (fs > 0 && fs < minFont) minFont = fs
        const floor = isAnnot(el) ? ${FONT_FLOOR_ANNOT} : ${FONT_FLOOR_BODY}
        if (fs < floor) bad.push({ t: (el.textContent || '').trim().slice(0, 18), fs, floor })
      }
      return { scrollW: d.scrollingElement ? d.scrollingElement.scrollWidth : 0, innerW: window.innerWidth, minFont, scanned, bad: bad.slice(0, 10) }
    })()`)
    checks.push({ name: 'F8 375 零溢出', ok: Number(mo.scrollW) <= Number(mo.innerW) + 1, detail: `scrollWidth ${mo.scrollW} > innerWidth ${mo.innerW}（raw ${JSON.stringify(mo)}）`, res: '375x667' })
    // 原 minFont>=11 判定同样空转（minFont 恒 99）——改违规清单 + 空转守卫
    scanFace('文本叶扫描·F8 375 字号', mo.scanned)
    checks.push({
      name: 'F8 375 字号≥11', ok: mo.bad.length === 0 && mo.scanned > 0,
      detail: `${mo.bad.map((s) => `「${s.t}」${s.fs}px<${s.floor}`).join(' | ')}（扫描叶文本 ${mo.scanned} 个${mo.scanned === 0 ? '，空转守卫：断言失效' : ''}，最小 ${mo.minFont}px）`,
      res: '375x667', note: `扫描叶文本 ${mo.scanned} 个全部达标（最小 ${mo.minFont}px；正文 ≥${FONT_FLOOR_BODY}px / ${ANNOT_CLASS} 标注 ≥${FONT_FLOOR_ANNOT}px）`,
    })

    // F13 375「今日」入口可达（C6）：六链路 nav scrollWidth 394>375 时「今日」提前至第 2 位
    //     ——首视口（375/320）完整可见（left≥0 且 right≤innerW）；尾部「地图」退回被裁位
    //     由横向滚动契约兜底（盲测「用户不知道能滑」的项不再是关键入口）
    const navToday = await evalIn(tab, `(() => {
      const nav = document.querySelector('nav[aria-label="主导航"]')
      const a = nav ? nav.querySelector('a[href="/today"]') : null
      if (!a || !nav) return null
      const r = a.getBoundingClientRect()
      return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), innerW: window.innerWidth, navScrollW: nav.scrollWidth }
    })()`)
    checks.push({
      name: 'F13 375 今日入口可达（C6）', ok: navToday != null && navToday.left >= 0 && navToday.right <= navToday.innerW + 1 && navToday.width > 0, res: '375x667',
      detail: navToday ? `今日项 left=${navToday.left} right=${navToday.right} ≤ innerW ${navToday.innerW}（nav scrollWidth ${navToday.navScrollW}，尾部可滑达）` : '375 下主导航/今日项未见',
    })
    // F14 ticker 实体守卫（C7）：brass chip 可点者均 ∈ 实体集（state kind='stock' tickers）；
    //     无实体 ticker 渲染为不可点 span 且带「档案待建」提示——零无实体样本时空巢通过（note）
    await waitFor(tab, `document.querySelectorAll('section[aria-label="全站预测"] li').length > 0 || document.body.innerText.includes('今日无待验证预测') || document.body.innerText.includes('暂无其他待验证预测')`, 15_000, 300)
    const chipsNow = await evalIn(tab, CHIPS_EXTRACT_JS)
    // 价格预测停用后，事件预测可能天然没有 ticker；用「页面里是否真有 ticker 链接」判断
    // 扫描面该不该非空（有链接但 chip 选择器 0 命中 = 样式漂移；无链接 = 合法空集）。
    const tickerLinks = await evalIn(tab, `document.querySelectorAll('section[aria-label="全站预测"] a[href^="/terminal/"], section[aria-label="全站预测"] a[href^="/story/stock-"]').length`)
    const feedHasPred = (dom.predCards ?? 0) > 0 || dom.heroPresent === true
    const expectChips = Number(tickerLinks) > 0
    if (expectChips) scanFace('F14 chip 扫描', (chipsNow ?? []).length)
    const f14 = judgeF14(chipsNow, feedHasPred, knownTickers, expectChips)
    checks.push({
      name: 'F14 ticker 实体守卫（C7）', ok: f14.ok, res: '375x667',
      detail: f14.ok
        ? `可点 chip ${f14.links} 个均 ∈ 实体集；不可点（暂无详情页）${f14.noEnt} 个${f14.noEnt === 0 ? '——窗口内无无实体 ticker，守卫空巢通过' : ' 且均含「暂无详情页」提示'}（扫描面 ${f14.scanned}）`
        : f14.bad.slice(0, 3).join(';'),
    })

    const consoleErrors = env.logEntries.filter((e) => e.level === 'error' && !/429/.test(e.text ?? ''))
    checks.push({ name: '今日·控制台错误', ok: consoleErrors.length === 0, detail: consoleErrors.slice(0, 3).map((e) => e.text?.slice(0, 80) ?? '?').join(' | '), note: '无' })
    checks.push({ name: 'F9 只读红线', ok: statePosts === 0, detail: `块内 POST /api/state = ${statePosts}（期望 0——聚合不回传、storySignature 不变）` })
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  return checks
}

// ── 商品品类 rail（ui-15 确定落地，；金属白名单 确定「配」）组结构断言 ──
// 确定：分类集合 = kind='topic' 的 story（按故事自身 tags）+ 品类显式白名单 AGRI_STOCKS /
// METALS_STOCKS（src/data/commodityCategories.ts 同名单——双真源防回归，改名单两侧同步）。
// 本块独立重算期望（不 import 被测模块，同 checkTodayFeed「同口径纯函数副本」惯例）：
//   C1 农产品命中集互斥：/forecast?category=agriculture 「当前筛选」items 的 story 锚点
//      ⊆ 期望集（topic 农业标签 ∪ 白名单）；且不含已知误挂（必和必拓/藏格矿业/港交所/联通/
//      联想/苏宁易购/东航物流——由 state 动态计算「有农业标签但不是 topic 且不在白名单」者，
//      不硬编码个股名，数据面自适应）
// C2 白名单在册：期望集内白名单股若有待验证，其锚点必须出现在 DOM
//   C3 rail 徽章：农产品 chip 徽章文本 = 期望 categoryRecord（categoryRecord 重算副本）的
//      待/率格式（「—」= 期望无纪录）
// state 在块内新鲜抓取（同 checkTodayFeed 惯例——清单首抓可能领先数分钟，cron 裁决会移动徽章数）。
async function checkCommodityRail(browser) {
  const checks = []
  let state
  try {
    const r = await fetch(BASE + '/api/state', { signal: AbortSignal.timeout(60_000) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    state = await r.json()
  } catch (err) {
    checks.push({ name: '品类 rail·前置', ok: false, detail: `无法读取 ${BASE}/api/state：${err?.message ?? err}` })
    return checks
  }
  const stories = state.stories ?? []
  // ── macro 形态适配（T5）──────────────────────────────────────
  // 品类 rail 在 macro 下**没有消失**，但可（src/modules/present/components/CategoryRail.tsx
  // `MACRO_MODE` 分支）：nav 的 aria-label = 「品类情景」（full=「品类预测」）
  // 徽章 = 「N 情景」只在 pending>0 时渲染（full=「N待·X%」/「—」）。测量对象没变、只是文案
  // 按形态改写 ⇒ 选择器与期望文本按形态取**页面同源**口径；full 判据一字不改（未放宽）。
  const RAIL_LABEL = MACRO_UI ? '品类情景' : '品类预测'
  const railNavSel = `nav[aria-label="${RAIL_LABEL}"]`
  // ── 期望值副本（与 commodityCategories.ts / signals.recordOf 同口径，改口径必须两边同步）──
  const AGRI_TAGS = ['agriculture', 'agriculture.commodities', 'agriculture.food']
  const AGRI_STOCKS = [
    'stock-002714-sz', // 牧原股份 002714.SZ（生猪养殖）
    'stock-2714-hk', // 牧原股份 2714.HK（同实体港股视图）
    'stock-600096-ss', // 云南云天化 600096.SS（化肥/农业投入品）
    'stock-300268-sz', // 佳沃食品 300268.SZ（农渔食品加工）
    'stock-2411-hk', // 百果园 2411.HK（水果零售/农产品流通）
  ]
  const tagMatches = (f, t) => t === f || t.startsWith(f + '.')
  const expectedIds = new Set([
    ...stories.filter((s) => s.kind === 'topic' && (s.tags ?? []).some((t) => AGRI_TAGS.some((f) => tagMatches(f, t)))).map((s) => s.id),
    ...stories.filter((s) => AGRI_STOCKS.includes(s.id)).map((s) => s.id),
  ])
  // 误挂样例（动态）：有自身农业标签的 non-topic（个股/指数视图）且不在白名单——本口径必须出局
  const mustOut = new Set(
    stories
      .filter((s) => s.kind !== 'topic' && (s.tags ?? []).some((t) => AGRI_TAGS.some((f) => tagMatches(f, t))) && !AGRI_STOCKS.includes(s.id))
      .map((s) => s.id),
  )
  // categoryRecord 副本（signals.ts recordOf + RATE_MIN=5）
  // ★ macro 契约（T5 修）：后端 `stripPriceFields` 会摘掉 `record.price`
  //   （价格预测已停），前端 `src/modules/present/lib/signals.ts#recordOf` 用 `s.record.price ?? 零值`
  //   兼容并保留「事件账 + 价格账」的历史合并口径。本副本必须逐字同口径——此前直接读
  //   `s.record.price.pending` 在 macro 下抛 `TypeError: Cannot read properties of
  // undefined (reading 'pending')`，**整块（乃至整套）崩溃**（实测 本机）。
  //   「缺价格段」按 0 合并 ≠ 放宽：事件账读数一个字段都没少算。
  const ZERO_RECORD = { pending: 0, hit: 0, partial: 0, miss: 0, unverifiable: 0 }
  const recordOf = (s) => {
    let r = { ...ZERO_RECORD }
    if (s.record) {
      const price = s.record.price ?? ZERO_RECORD
      r.pending = s.record.event.pending + price.pending
      r.hit = s.record.event.hit + price.hit
      r.partial = s.record.event.partial + price.partial
      r.miss = s.record.event.miss + price.miss
      r.unverifiable = s.record.event.unverifiable + price.unverifiable
    } else {
      const f = s.forecast
      if (f) {
        const isRes = (e) => e.predType !== 'calendar'
        for (const e of f.events ?? []) {
          if (!isRes(e)) continue
          if (!e.verdict) r.pending++
          else if (e.verdict.status === 'hit') r.hit++
          else if (e.verdict.status === 'partial') r.partial++
          else if (e.verdict.status === 'unverifiable') r.unverifiable++
          else r.miss++
        }
        for (const g of f.graded ?? []) {
          if (!isRes(g)) continue
          if (!g.verdict) r.pending++
          else if (g.verdict.status === 'hit') r.hit++
          else if (g.verdict.status === 'partial') r.partial++
          else if (g.verdict.status === 'unverifiable') r.unverifiable++
          else r.miss++
        }
        for (const p of [...(f.price ? [f.price] : []), ...(f.prices ?? []), ...(f.priceGraded ?? [])]) {
          if (!p.verdict) r.pending++
          else if (p.verdict.status === 'hit') r.hit++
          else if (p.verdict.status === 'partial') r.partial++
          else if (p.verdict.status === 'unverifiable') r.unverifiable++
          else r.miss++
        }
      }
    }
    const done = r.hit + r.miss
    return { ...r, rate: done >= 5 ? r.hit / done : null }
  }
  const acc = { total: 0, pending: 0, hit: 0, partial: 0, miss: 0, unverifiable: 0 }
  const scoped = stories.filter((s) => expectedIds.has(s.id))
  for (const s of scoped) {
    const r = recordOf(s)
    acc.total += r.pending + r.hit + r.partial + r.miss + r.unverifiable
    acc.pending += r.pending
    acc.hit += r.hit
    acc.partial += r.partial
    acc.miss += r.miss
    acc.unverifiable += r.unverifiable
  }
  const done = acc.hit + acc.miss
  const rate = done >= 5 ? acc.hit / done : null
  // macro 徽章契约（CategoryRail.tsx `MACRO_MODE`）：pending>0 → 「N 情景」；pending=0 → **不渲染**
  // 徽章（chip 只剩品类名）。full 契约不变（「N待·X%」/「—」）。期望文本与页面同源，不是放宽。
  const expBadgeMacro = acc.pending > 0 ? `${acc.pending} 情景` : null
  const expBadge = MACRO_UI
    ? (expBadgeMacro ?? '(无徽章·pending=0)')
    : acc.total === 0
      ? '—'
      : `${acc.pending > 0 ? `${acc.pending}待` : ''}${rate != null ? `${acc.pending > 0 ? '·' : ''}${Math.round(rate * 100)}%` : ''}`
  // 期望「在册且有待验证」的白名单股（C2 样本）；无待验证则如实报空巢通过
  // ── 「可见」口径修正（第七轮；纪律 E 同族）─────────────────────────
  // 病灶（逐字对账得出）：`recordOf(s).pending` = **事件 pending + 价格 pending**。而页面
  // `/forecast` 自 约定后传 `priceRetired=true` ⇒ 账本只渲染**事件预测行**
  // 价格行整类撤下。于是「价格 pending 有、事件 pending 没有」的票被判据要求可见、页面正确地不渲染：
  //   实测 `stock-300268-sz`（佳沃食品）：event pending **0** / price pending **1** ⇒ DOM 无锚点；
  //   同品类 4 只对照（牧原/云天化/2411/2714）event pending **1** ⇒ 都有锚点。
  // ⇒ 判据的期望必须与页面同口径 = **事件 pending > 0**（价格面已停用，不参与"是否可见"）。
  // 口径自述见下方 detail：源/排序/上限/过滤/分叉项。
  const eventPendingOf = (s) => {
    const f = s.forecast
    if (!f) return 0
    return (f.events ?? []).filter((e) => e.predType !== 'calendar' && !e.verdict).length
  }
  const RAIL_CALIBER = '源=/api/state · 排序=账本按 state 顺序（无二次排序）· 上限=无 · 过滤=categoryStoryIds ∧ 事件 pending>0（价格面已停用，priceRetired=true）'
  const expVisibleWhite = scoped.filter((s) => AGRI_STOCKS.includes(s.id) && eventPendingOf(s) > 0).map((s) => s.id)
  const METAL_TAGS = ['markets.resources']
  const METALS_STOCKS = [
    'stock-bhp-ax', // 必和必拓（BHP.AX）——铁/铜全球双巨头
    'stock-rio-ax', // 力拓（RIO.AX）——铁矿石龙头
    'stock-601899-ss', // 紫金矿业（601899.SS）——铜/金龙头
    'stock-1208-hk', // 五矿资源（1208.HK）——铜矿运营商（矿端运营事件直供铜定价）
    // 排除：stock-000737-sz 北方铜业——库内 22 事件但均为董事会决议/计提减值/股东户数等
    // 申报披露型（非矿端/定价信号），大宗链显著性不足；其余 ~200 只带 markets.resources
    // 标签的非专题个股（含金融主体样例 stock-0388-hk 港交所）一律靠白名单收窄。
  ]
  const expectedMetalIds = new Set([
    ...stories.filter((s) => s.kind === 'topic' && (s.tags ?? []).some((t) => METAL_TAGS.some((f) => tagMatches(f, t)))).map((s) => s.id),
    ...stories.filter((s) => METALS_STOCKS.includes(s.id)).map((s) => s.id),
  ])
  const mustOutMetals = new Set(
    stories
      .filter((s) => s.kind !== 'topic' && (s.tags ?? []).some((t) => METAL_TAGS.some((f) => tagMatches(f, t))) && !METALS_STOCKS.includes(s.id))
      .map((s) => s.id),
  )
  const scopedMetals = stories.filter((s) => expectedMetalIds.has(s.id))
  const accMetal = { total: 0, pending: 0, hit: 0, partial: 0, miss: 0, unverifiable: 0 }
  for (const s of scopedMetals) {
    const r = recordOf(s)
    accMetal.total += r.pending + r.hit + r.partial + r.miss + r.unverifiable
    accMetal.pending += r.pending
    accMetal.hit += r.hit
    accMetal.partial += r.partial
    accMetal.miss += r.miss
    accMetal.unverifiable += r.unverifiable
  }
  const doneMetal = accMetal.hit + accMetal.miss
  const rateMetal = doneMetal >= 5 ? accMetal.hit / doneMetal : null
  const expBadgeMetalMacro = accMetal.pending > 0 ? `${accMetal.pending} 情景` : null
  const expBadgeMetal = MACRO_UI
    ? (expBadgeMetalMacro ?? '(无徽章·pending=0)')
    : accMetal.total === 0
      ? '—'
      : `${accMetal.pending > 0 ? `${accMetal.pending}待` : ''}${rateMetal != null ? `${accMetal.pending > 0 ? '·' : ''}${Math.round(rateMetal * 100)}%` : ''}`
  const expVisibleWhiteMetals = scopedMetals.filter((s) => METALS_STOCKS.includes(s.id) && eventPendingOf(s) > 0).map((s) => s.id)
  const byTicker = new Map(stories.filter((s) => s.tickers?.[0]).map((s) => [String(s.tickers[0]).toUpperCase(), s]))

  const tab = await cdpTimed(browser.newPage(), 'newPage')
  // 就绪观测（第七轮）：原实现 `waitFor(rail nav)` + **固定 sleep(600)** 就测账本
  // 慢渲染时读到「当前筛选 tab 未激活 / 徽章 — / 锚点 0」⇒ 假红（实测金属页连续 3 次假红，
  // 而独立探针 12s 时该页完全正常）。按纪律 C 改走 ready.mjs：水合 ∧ 结构 marker（账本行已渲）。
  const hydration = observeStateHydration(tab)
  const readyLedger = (cat) => waitForLiveReady(tab, {
    // /forecast?category=* 走 /api/view/ledger（0 次 state）；水合门只认视图 marker。
    hydration: null,
    markers: [{
      id: 'ledger-rows',
      expr: `document.querySelectorAll('a[href*="/stock/"], a[href*="/story/"]').length`,
      ok: (n) => Number(n) > 0,
    }],
    timeoutMs: WAIT_MS, intervalMs: 300, label: `rail:${cat}`,
  })
  try {
    await cdpTimed(tab.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false }), 'setViewport 1280x800')
    hydration.reset()
    await goto(tab, BASE + '/forecast?category=agriculture')
    const railReady = await waitFor(tab, `document.querySelector(${JSON.stringify(railNavSel + ' a[href="/forecast?category=agriculture"]')}) !== null`)
    if (railReady.ms < 0) {
      checks.push({ name: '品类 rail·渲染', ok: false, detail: `${Math.round(WAIT_MS / 1000)}s 超时未见品类 rail（/forecast?category=agriculture）` })
      return checks
    }
    const readyAgri = await readyLedger('agriculture')
    if (!readyAgri.ready) {
      checks.push({ name: '品类 rail·渲染（agriculture）', ok: false, res: '1280x800', detail: `就绪超时 ${readyAgri.elapsedMs}ms（${readyAgri.reason} · 轮询 ${readyAgri.polls} · ${readyAgri.hydration ?? '-'} · marker=${JSON.stringify(readyAgri.value)}）——账本未渲出，不判锚点（判红不跳过）` })
    }
    const dom = await evalIn(tab, `(() => {
      const rail = document.querySelector(${JSON.stringify(railNavSel)})
      const chip = rail ? rail.querySelector('a[href="/forecast?category=agriculture"]') : null
      const badge = chip ? (chip.innerText || '').split('\\n').map((s) => s.trim()).filter(Boolean).at(-1) ?? '' : ''
      // 账本 items：锚点（个股 → /terminal/*/stock/…，专题 → /story/:id）；rail 自身的
      // /forecast?… 锚点不算 items
      const links = [...document.querySelectorAll('a[href*=\\\"story/\\\"], a[href*=\\\"stock/\\\"], a[href*=\\\"/terminal/\\\"]')]
        .filter((a) => !a.closest('[data-block="forecast-top-claims"]')) // 跨品类「近期事件情景」摘要块不算品类账本 items（判据本意=品类账本命中集互斥）
        .map((a) => a.getAttribute('href') || '')
        .filter((h) => !h.startsWith('/forecast'))
      const tabActive = [...document.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === '当前筛选' && (b.className || '').includes('border-ink'))
      return { badge, links, tabActive }
    })()`)
    // 解析锚点 → story id
    const itemIds = new Set()
    for (const h of dom.links) {
      const evM = h.match('/story/([^/?#]+)')
      if (evM) { itemIds.add(decodeURIComponent(evM[1])); continue }
      const tkM = h.match('/stock/([^/?#]+)')
      if (tkM) {
        const tk = decodeURIComponent(tkM[1]).toUpperCase()
        const s = byTicker.get(tk)
        if (s) itemIds.add(s.id)
        else itemIds.add(`__unknown_ticker_${tk}`)
      }
    }
    const outed = [...itemIds].filter((id) => mustOut.has(id))
    const leaks = [...itemIds].filter((id) => !expectedIds.has(id) && !id.startsWith('__'))
    checks.push({
      name: '品类 rail·互斥（C1）', ok: dom.tabActive && leaks.length === 0 && outed.length === 0 && itemIds.size > 0,
      res: '1280x800',
      detail: !dom.tabActive
        ? '「当前筛选」tab 未激活（页面态异常）'
        : itemIds.size === 0
          ? 'items 为空——无法核验命中集（数据面无待验证？）'
          : `items ${itemIds.size} 个（story 锚点）· 误挂 ${outed.length ? JSON.stringify([...outed]) : '0'} · 溢出期望集 ${leaks.length ? JSON.stringify([...leaks]) : '0'} · 白名单锚点 ${[...itemIds].filter((i) => AGRI_STOCKS.includes(i)).join(',') || '(无)'}`,
      note: `期望集 ${expectedIds.size}（2 专题 + ${AGRI_STOCKS.filter((i) => stories.some((s) => s.id === i)).length} 白名单）· 动态误挂样例 ${[...mustOut].slice(0, 4).join(',')}…`,
    })
    // C2 白名单在册：有待验证的白名单股必须出现（确定样例：牧原股份 002714/2714/云天化）
    const missingWhite = expVisibleWhite.filter((id) => !itemIds.has(id))
    checks.push({
      name: '品类 rail·白名单在册（C2）', ok: expVisibleWhite.length === 0 || missingWhite.length === 0,
      res: '1280x800',
      detail: expVisibleWhite.length === 0
        ? '白名单股当前无待验证预测——在册断言空巢通过（入选样本以 C1 命中集为准）'
        : missingWhite.length
          ? `白名单锚点缺失：${JSON.stringify(missingWhite)}（期望在册 ${JSON.stringify(expVisibleWhite)}；本次第 ${expVisibleWhite.indexOf(missingWhite[0]) + 1} 项分叉）· 口径：${RAIL_CALIBER}`
          : `白名单锚点全部在册：${JSON.stringify(expVisibleWhite)}`,
    })
    // C3 徽章文本与期望 categoryRecord 一致
    // macro：期望「N 情景」时逐字比对；pending=0（页面不渲徽章）时，DOM 末行不得是「N 情景」。
    const badgeOk = MACRO_UI
      ? (expBadgeMacro != null ? dom.badge === expBadgeMacro : !/^\d+ 情景$/.test(dom.badge))
      : dom.badge === expBadge
    checks.push({
      name: '品类 rail·徽章（C3）', ok: badgeOk, res: '1280x800',
      detail: badgeOk ? `徽章「${expBadge}」= 期望 categoryRecord（待 ${acc.pending} · 可证实 ${done} · 平均率 ${rate != null ? `${Math.round(rate * 100)}%` : '不足 5 笔不显示'}${MACRO_UI ? ' · macro 徽章口径=N 情景' : ''}）` : `DOM 徽章「${dom.badge || '(空)'}」≠ 快照期望「${expBadge}」（cron 裁决竞态？差值待查——若快照与 DOM 同刻则属真实回归）`,
      note: `命中集 = 期望集（快照 20s 内新鲜抓取）${MACRO_UI ? ' · macro：rail 标「品类情景」、徽章「N 情景」' : ''}`,
    })
    // ── 金属品类钻取（确定「配」METALS_STOCKS）：C-M1 互斥 / C-M2 白名单在册 /
    //    C-M3 跨品类互斥 / C-M4 徽章——同农产品四件套口径（正负样例见各 check 备注）──
    hydration.reset()
    await cdpTimed(goto(tab, BASE + '/forecast?category=metals'), 'goto metals')
    const railReadyMetal = await waitFor(tab, `document.querySelector(${JSON.stringify(railNavSel + ' a[href="/forecast?category=metals"]')}) !== null`)
    if (railReadyMetal.ms < 0) {
      checks.push({ name: '品类 rail·金属渲染', ok: false, detail: `${Math.round(WAIT_MS / 1000)}s 超时未见品类 rail（/forecast?category=metals）` })
    } else {
      const readyMetal = await readyLedger('metals')
      if (!readyMetal.ready) {
        checks.push({ name: '品类 rail·渲染（metals）', ok: false, res: '1280x800', detail: `就绪超时 ${readyMetal.elapsedMs}ms（${readyMetal.reason} · 轮询 ${readyMetal.polls} · ${readyMetal.hydration ?? '-'} · marker=${JSON.stringify(readyMetal.value)}）——账本未渲出，不判锚点（判红不跳过）` })
      }
      const domMetal = await evalIn(tab, `(() => {
      const rail = document.querySelector(${JSON.stringify(railNavSel)})
      const chip = rail ? rail.querySelector('a[href="/forecast?category=metals"]') : null
      const badge = chip ? (chip.innerText || '').split('\\n').map((s) => s.trim()).filter(Boolean).at(-1) ?? '' : ''
      const links = [...document.querySelectorAll('a[href*=\\\"story/\\\"], a[href*=\\\"stock/\\\"], a[href*=\\\"/terminal/\\\"]')]
        .filter((a) => !a.closest('[data-block="forecast-top-claims"]')) // 跨品类「近期事件情景」摘要块不算品类账本 items（判据本意=品类账本命中集互斥）
        .map((a) => a.getAttribute('href') || '')
        .filter((h) => !h.startsWith('/forecast'))
      const tabActive = [...document.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === '当前筛选' && (b.className || '').includes('border-ink'))
      return { badge, links, tabActive }
    })()`)
      const itemIdsMetal = new Set()
      for (const h of domMetal.links) {
        const evM = h.match('/story/([^/?#]+)')
        if (evM) { itemIdsMetal.add(decodeURIComponent(evM[1])); continue }
        const tkM = h.match('/stock/([^/?#]+)')
        if (tkM) {
          const tk = decodeURIComponent(tkM[1]).toUpperCase()
          const s = byTicker.get(tk)
          if (s) itemIdsMetal.add(s.id)
          else itemIdsMetal.add(`__unknown_ticker_${tk}`)
        }
      }
      const outedMetal = [...itemIdsMetal].filter((id) => mustOutMetals.has(id))
      const leaksMetal = [...itemIdsMetal].filter((id) => !expectedMetalIds.has(id) && !id.startsWith('__'))
      checks.push({
        name: '品类 rail·金属互斥（C-M1）', ok: domMetal.tabActive && leaksMetal.length === 0 && outedMetal.length === 0 && itemIdsMetal.size > 0,
        res: '1280x800',
        detail: !domMetal.tabActive
          ? '「当前筛选」tab 未激活（页面态异常）'
          : itemIdsMetal.size === 0
            ? 'items 为空——无法核验命中集（数据面无待验证？）'
            : `items ${itemIdsMetal.size} 个（story 锚点）· 误挂 ${outedMetal.length ? JSON.stringify([...outedMetal]) : '0'} · 溢出期望集 ${leaksMetal.length ? JSON.stringify([...leaksMetal]) : '0'} · 白名单锚点 ${[...itemIdsMetal].filter((i) => METALS_STOCKS.includes(i)).join(',') || '(无)'}`,
        note: `期望集 ${expectedMetalIds.size}（${stories.filter((s) => s.kind === 'topic' && (s.tags ?? []).some((t) => METAL_TAGS.some((f) => tagMatches(f, t)))).length} 专题 + ${METALS_STOCKS.filter((i) => stories.some((s) => s.id === i)).length} 白名单）· 误挂剔除样例 ${[...mustOutMetals].slice(0, 4).join(',')}…（金融主体样例 stock-0388-hk 港交所）`,
      })
      const missingWhiteMetal = expVisibleWhiteMetals.filter((id) => !itemIdsMetal.has(id))
      checks.push({
        name: '品类 rail·金属白名单在册（C-M2）', ok: expVisibleWhiteMetals.length === 0 || missingWhiteMetal.length === 0,
        res: '1280x800',
        detail: expVisibleWhiteMetals.length === 0
          ? '金属白名单股当前无待验证预测——在册断言空巢通过（入选样本以 C-M1 命中集为准）'
          : missingWhiteMetal.length
            ? `金属白名单锚点缺失：${JSON.stringify(missingWhiteMetal)}（期望在册 ${JSON.stringify(expVisibleWhiteMetals)}）`
            : `金属白名单锚点全部在册：${JSON.stringify(expVisibleWhiteMetals)}`,
      })
      // C-M3 跨品类互斥（加固：原两集合皆空即恒真，补非空守卫）
      scanFace('品类 rail·农业锚点扫描', itemIds.size)
      scanFace('品类 rail·金属锚点扫描', itemIdsMetal.size)
      const cm3 = judgeCrossRail(itemIdsMetal, itemIds, AGRI_STOCKS, METALS_STOCKS)
      checks.push({
        name: '品类 rail·白名单跨品类互斥（C-M3）', ok: cm3.ok, res: '1280x800',
        detail: cm3.ok
          ? `农业页不挂金属白名单、金属页不挂农业白名单（正负样例互斥；扫描面 农 ${itemIds.size} / 金 ${itemIdsMetal.size}）`
          : (cm3.empty
            ? '两侧锚点扫描面均为 0——无法核验互斥（空转守卫）'
            : `农业白名单误挂金属页 ${JSON.stringify(cm3.crossA)} / 金属白名单误挂农业页 ${JSON.stringify(cm3.crossB)}`),
        note: '正例：BHP/RIO/紫金/五矿资源 ∈ 金属 · 负例：牧原/云天化/佳沃/百果园 ∉ 金属（反向同理）',
      })
      const badgeMetalOk = MACRO_UI
        ? (expBadgeMetalMacro != null ? domMetal.badge === expBadgeMetalMacro : !/^\d+ 情景$/.test(domMetal.badge))
        : domMetal.badge === expBadgeMetal
      checks.push({
        name: '品类 rail·金属徽章（C-M4）', ok: badgeMetalOk, res: '1280x800',
        detail: badgeMetalOk ? `徽章「${expBadgeMetal}」= 期望 categoryRecord（待 ${accMetal.pending} · 可证实 ${doneMetal} · 平均率 ${rateMetal != null ? `${Math.round(rateMetal * 100)}%` : '不足 5 笔不显示'}${MACRO_UI ? ' · macro 徽章口径=N 情景' : ''}）` : `DOM 徽章「${domMetal.badge || '(空)'}」≠ 快照期望「${expBadgeMetal}」（cron 裁决竞态？差值待查——若快照与 DOM 同刻则属真实回归）`,
        note: '命中集 = 金属专题 + METALS_STOCKS（快照 20s 内新鲜抓取）',
      })
    }
    // 375px 抽查：窄屏横版 CategoryRail chips 溢出（与 checkPage 375 同款）
    await cdpTimed(tab.setViewport({ width: 375, height: 667, deviceScaleFactor: 1, isMobile: false }), 'setViewport 375x667')
    await sleep(700)
    const mo = await evalIn(tab, `(() => ({ scrollW: document.scrollingElement ? document.scrollingElement.scrollWidth : 0, innerW: window.innerWidth }))()`)
    checks.push({ name: '品类 rail·375 零溢出', ok: Number(mo.scrollW) <= Number(mo.innerW) + 1, detail: `scrollWidth ${mo.scrollW} > innerWidth ${mo.innerW}`, note: '窄屏横版 chips', res: '375x667' })
  } finally {
    await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
  }
  return checks
}

// ── 主流程 ──────────────────────────────────────────────────────────────
let browser = null

// 环境级错误判定（terminal-r2/R8/R9）：主循环抛上来的异常里
// 只把 Puppeteer/Chrome 连接层错误当「环境错误」→ 重建浏览器断点续跑；
// 页面 JS 真实异常（表达式内 TypeError 等）不匹配 → 原样上抛如实报失败。
// 断言失败不走异常通道（report 的 ❌ 行），与这里互不干扰。
const ENV_ERR_RE = /Connection closed|detached Frame|Session closed|Target closed|Protocol error|WebSocket|Execution context|Cannot find context|Page crashed|Received target close|无响应/i
const isEnvError = (err) => ENV_ERR_RE.test(String(err?.message ?? err))
const MAX_REBUILDS = 3 // 同一页连续重建上限：连续失败 4 次（重建 3 次仍失败）→ 如实报失败

async function closeBrowser() {
  if (!browser) return
  await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 15_000))]).catch(() => {})
  try { browser.process()?.kill('SIGKILL') } catch { /* 已退出 */ }
  browser = null
  // SIGKILL 后 Chrome 来不及清 profile 锁，残留 SingletonLock 会让下一次
  // launch 同 userDataDir 直接失败——重建路径必经这里，先清锁再重建。
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) rmSync(join(PROFILE, f), { force: true })
}

// 拉起浏览器并清空初始 tab（首次启动与每次环境错误重建共用同一路径）
// ── 零新造色值静态断言────────────────────────────
// 口径：src/ 内任何色值字面量必须 ∈ token 白名单——
//   ① 六/八位 #hex 与「含字母的三位 #hex」（纯数字三位如 #114 是 issue 引用，不误报）
//   ② rgb()/rgba() 三元组（含 Tailwind 任意值 shadow-[…rgba(…)] 内嵌的；alpha 不参与白名单判定）
//   ③ Tailwind 默认色板类名（slate…rose-NN；blue/up/down/brass 等是站内 token，不在此列）
// 白名单：运行时从 tailwind.config.js colors 段 + src/index.css 提取（不手抄，避免与真源漂移）。
// 已知边界：不解析 var(--x) 引用；注释里的色值同样计入（注释不渲染，但注释里的新色值是口径
// 漂移源——如属误报由设计约定）。空转守卫：扫描文件数=0 或色值字面量总数=0 → 断言失败。
// 色值扫描内核抽成纯函数（加固批）：checkColorTokens 与 negctl 共用同一份
// 负控才是在测「真判定」而不是复制品。
export function buildColorWhitelist(tailwindText) {
  const wl = new Set()
  // 白名单提取前剥注释（注释里的历史色值如 #C43A2C 不构成 token）
  const strip = (txt) => txt.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  for (const m of strip(tailwindText).matchAll(/#[0-9a-fA-F]{6}\b/g)) wl.add(m[0].toUpperCase())
  return wl
}
export function scanColorText(rel, text, wl) {
  const hexOf = (r, g, b) => '#' + [r, g, b].map((v) => Number(v).toString(16).padStart(2, '0')).join('').toUpperCase()
  const PALETTE = /(?:^|[\s"'`:])(?:bg|text|border|from|to|via|ring|shadow|fill|stroke|decoration|outline|divide|placeholder|caret|accent)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/g
  const bad = []
  let literals = 0, exemptM9 = 0
  String(text ?? '').split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{3})\b/g)) {
      literals++
      const hex = m[1].length === 3
        ? '#' + [...m[1]].map((c) => c + c).join('').toUpperCase()
        : '#' + m[1].slice(0, 6).toUpperCase()
      if (!wl.has(hex)) bad.push({ f: rel, line: i + 1, tok: m[0], why: 'hex 非白名单' })
    }
    for (const m of line.matchAll(/rgba?\(([^)]*)\)/g)) {
      literals++
      const p = (m[1].match(/[\d.]+/g) ?? []).map(Number)
      if (p.length < 3) continue
      // M9（display-lineage-spec，设计约定）：无色相中性
      // rgba(0,0,0,α)/rgba(255,255,255,α) 豁免；中间灰阶（0<r=g=b<255）与其余三元组从严。
      if (classifyRgbTriple(p[0], p[1], p[2]) === 'exempt') { exemptM9++; continue }
      const hex = hexOf(p[0], p[1], p[2])
      if (!wl.has(hex)) bad.push({ f: rel, line: i + 1, tok: m[0], why: 'rgb 三元组非白名单 = ' + hex })
    }
    for (const m of line.matchAll(PALETTE)) {
      literals++
      bad.push({ f: rel, line: i + 1, tok: m[0].trim(), why: 'Tailwind 默认色板类名' })
    }
  })
  return { bad, literals, exemptM9 }
}

// rootDir 可注入（默认仓库根）：negctl 用临时目录跑同一份扫描，验证「白名单源解耦」可红。
export function checkColorTokens(rootDir = join(__dirname, '..')) {
  // 白名单唯一真源 = tailwind.config.js（token 定义）。
  // 修复（A8 白名单自我包含）：原实现把 `src/index.css` 同时当白名单源与被扫文件
  // ——在该文件里新造 hex 即自动授权（负控实证：index.css 写 #FF00FF + Bad.tsx 用它 → 通过）。
  // index.css 现在只作被扫对象，其色值必须 ∈ tailwind token（M9 中性 rgba 除外）。
  const wl = buildColorWhitelist(readFileSync(join(rootDir, 'tailwind.config.js'), 'utf8'))
  const files = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(tsx?|css)$/.test(e.name)) files.push(p)
    }
  }
  walk(join(rootDir, 'src'))
  const bad = []
  let literals = 0, exemptM9 = 0
  for (const f of files) {
    const r = scanColorText(f.replace(rootDir + '/', ''), readFileSync(f, 'utf8'), wl)
    bad.push(...r.bad); literals += r.literals; exemptM9 += r.exemptM9
  }
  scanFace('色值扫描', literals)
  const ok = bad.length === 0 && files.length > 0 && literals > 0
  return [{
    name: '色值白名单（零新造色值）', ok, res: 'src/',
    detail: ok ? '' : `扫描 ${files.length} 文件 / ${literals} 处色值，违规 ${bad.length}：` + bad.slice(0, 12).map((b) => `${b.f}:${b.line} ${b.tok}（${b.why}）`).join(' | '),
    note: `扫描 ${files.length} 个源文件 / ${literals} 处色值字面量，全部 ∈ token 白名单（${[...wl].sort().join(' ')}）${exemptM9 ? `；M9 中性 rgba 豁免 ${exemptM9} 处` : ''}`,
  }]
}

async function newBrowser() {
  let b
  try {
    b = await cdpTimed(puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      userDataDir: PROFILE,
      args: ['--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check'],
    }), 'puppeteer.Launch', 60_000)
  } catch (err) {
    throw new Error(`Chrome 启动失败（${CHROME}）：${err?.message ?? err}。可用 BL_UI_CHROME 环境变量指定浏览器路径。`)
  }
  for (const p of await b.pages()) await cdpTimed(p.close(), 'closePage', 15_000).catch(() => {})
  return b
}

async function main() {
  // ── 形态判定（T5）──────────────────────────────────────────────
  // 先探测再跑任何断言：/api/health.productMode.mode 是 macro/full 的运行期真源，
  // 决定页面矩阵、M15 路由表/水位、个股-价格样本块是否适用。判定失败不抛错——按 full
  // 旧行为继续，并在报告首行打印来源（判据不因探测失败而静默放宽/收紧）。
  const pm = await detectProductMode()
  console.log(`[形态] ${pm.mode}（真源：${pm.source}）· MACRO_UI=${MACRO_UI}——${MACRO_UI
    ? 'macro 适配：软下线路由剔除断言面并记 PASS+note · M15 用 macro 路由表/水位 · 个股-价格样本块记「不适用」PASS+note'
    : 'full 判据与改动前逐字一致（未放宽）'}`)
  // 数据准备：/api/state 一次性拿全（旧实现三次 fetch，统计三要素等价合并为一次网络往返）。
  // 个股测试 id 从 /api/state 动态取（本地库中部分实体 tracked=0 被生命周期下线，硬编码 id 会误报）
  let state, stateBytes, stateParseMs
  try {
    const r = await fetch(BASE + '/api/state', { signal: AbortSignal.timeout(60_000) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const text = await r.text()
    stateBytes = text.length
    const t0 = Date.now()
    state = JSON.parse(text)
    stateParseMs = Date.now() - t0
  } catch (err) {
    throw new Error(`无法读取 ${BASE}/api/state（vite dev 3000 / server 8787 未启动，或响应超时）：${err?.message ?? err}`)
  }
  const firstStockId = (state.stories ?? []).find((s) => s.kind === 'stock')?.id ?? 'stock-bhp.ax'
  // ── 事件详情页样本 id（第二轮修复）──────────────────────────────────
  // 缺陷：原实现从 `state.stories[].events` 取最近事件 id。后列表形态不再下发 `events`
  // ⇒ `firstEventId` **恒为空串** ⇒ `/event/<id>` 从 PAGES 矩阵**静默消失**（三轮全量实测
  // `/event/` 命中 0；无人报红）。事件详情页是**整页型断言面**（4 分辨率 × 渲染/标题/溢出/
  // 坏图/对比度/字号 + 375 抽查），静默丢面比任何一条红都危险。
  // 改口径：id 从页面自己的取数口 `GET /api/feed` 取（与 /today 更新流同源）；取不到时
  // 由下方「事件详情页·前置」守卫**判红**，绝不静默退化成空串。
  let firstEventId = ''
  let firstEventIdSource = ''
  try {
    const fr = await fetch(BASE + '/api/feed?limit=1', { signal: AbortSignal.timeout(30_000) })
    if (!fr.ok) throw new Error(`HTTP ${fr.status}`)
    const fd = await fr.json()
    firstEventId = fd.items?.[0]?.event?.id ?? ''
    firstEventIdSource = `GET /api/feed items[0].event.id（window total=${fd.total ?? '?'}）`
  } catch (err) {
    firstEventIdSource = `GET /api/feed 失败：${err?.message ?? err}`
  }
  // --pages：只跑指定页（逗号分隔，兼容旧竖线形式；任意路由可跑，checkPage 兜底分支兼容）。
  // --from：从该页起续跑（含该页）——先按 --pages 过滤、再按 --from 切片，两参数可组合。
  // /today：今日 feed 页（RK-2）；追加在 /map 后——checkPage 4 分辨率渲染/
  // 溢出/坏图/对比度/console + 375 抽查随页自动覆盖，组结构断言另见 checkTodayFeed 块
  // macro：个股/行情/终端/自选路由已软下线，页面矩阵只保留宏观可见面
  // 否则 checkPage 会对准跳转后的 `/` 反复等待，或对不存在的 stock story 判 404。
  const MACRO_DEFAULT_PAGES = `/|/forecast|/about|/map|/today|/story/commodity-SPOT-SB|${firstEventId ? `/event/${firstEventId}` : ''}|/not-found-xyz`
  const DEFAULT_PAGES = MACRO_UI
    ? MACRO_DEFAULT_PAGES
    : `/|/terminal/hk|/terminal/commodity|/forecast|/about|/markets|/watchlist|/map|/today|/story/commodity-SPOT-SB|/story/${firstStockId}|${firstEventId ? `/event/${firstEventId}` : ''}|/not-found-xyz`
  let PAGES = DEFAULT_PAGES.split('|').filter(Boolean)
  const pagesArg = arg('pages', '')
  if (pagesArg) PAGES = pagesArg.split(/[,|]/).map((s) => s.trim()).filter(Boolean)
  if (!PAGES.length) throw new Error('--pages 解析后为空——检查参数值（逗号分隔，如 --pages=/forecast,/about）')
  // --only=块名（逗号分隔）：只跑指定块（M15 迭代/复验用，如 --only=m15）。空集守卫：
  // 过滤后若一个用例都没跑（块名拼错）→ 报错退出，绝不以「0 用例 0 失败」假绿收场。
  const M15_SECTION = 'm15'
  const C1A_SECTION = 'c1a'
  const DESKTOP_SECTION = 'desktop' // v2 终端「桌面专属」判据（约定；与 M15 分块）
  const ONLY = new Set(arg('only', '').split(',').map((s) => s.trim()).filter(Boolean))
  const want = (name) => ONLY.size === 0 || ONLY.has(name)
  const ONLY_KNOWN = ['pages', M15_SECTION, DESKTOP_SECTION, C1A_SECTION, 'color', 'layers', 'rk1', 'ia', 'today', 'rail', 'profile', 'inter', 'admin', 'consent', 'news', 'titles']
  if (ONLY.size) {
    const unknown = [...ONLY].filter((x) => !ONLY_KNOWN.includes(x))
    if (unknown.length) throw new Error(`--only 未知块名：${unknown.join(', ')}——可选：${ONLY_KNOWN.join(', ')}`)
    console.log(`[--only=${[...ONLY].join(',')}] 只跑指定块：其余断言本次未执行（不得据此判定「全绿」）`)
    if (!want('pages')) PAGES = []
  }
  const fromArg = arg('from', '')
  if (fromArg) {
    const idx = PAGES.indexOf(fromArg)
    if (idx < 0) throw new Error(`--from ${fromArg} 不在页面清单中（${PAGES.join(' , ')}）——检查拼写或与 --pages 的组合`)
    PAGES = PAGES.slice(idx)
  }
  // ── macro 软下线页面剔出断言面（T5）───────────────────────────
  // 闭集 = src/App.tsx `pageOrOff`/`macroOff`（见 MACRO_OFF_ROUTES）。显式 `--pages=` 点到
  // 软下线路由时，测量对象在 macro 下不存在（实测回落到 `/`）——跑它只会产出「测量对象错位」
  // 的假红。处理：从 PAGES 剔除，逐条记 **PASS+note**（按），报告里写明回落去向
  // full 模式不进入本分支（闭集不生效）⇒ full 判据零变化。**只剔除 macro 闭集内的路由**，
  // 无页面级白名单：闭集之外的路由照旧逐条判红。
  const macroOffSkipped = []
  if (MACRO_UI) {
    PAGES = PAGES.filter((p) => {
      const to = macroOffFallback(p)
      if (!to) return true
      macroOffSkipped.push({ page: p, to })
      return false
    })
  }
  // ★ 事件详情页·前置（可红守卫，第二轮）：取不到事件 id ⇒ 整页型断言面无法覆盖。
  // 绝不能静默退化成空串（那正是本次查出的「/event/* 从矩阵消失且无人报红」缺陷）。
  if (want('pages') && !pagesArg && !firstEventId) {
    const detail = `取不到事件详情页样本 id（来源：${firstEventIdSource || '未探测'}）——/event/* 整页型断言面无法覆盖；按失败计（绝不静默变成空串）`
    results.push({ page: '/event (事件详情页)', res: 'built', fails: [{ name: '事件详情页·前置', detail }], total: 1 })
    console.log(`❌ 事件详情页·前置: ${detail}`)
  }

  // 本地管理员令牌（仅本地验证用；.env 不上传）
  let ADMIN_TOKEN = ''
  try {
    for (const line of readFileSync(join(__dirname, '../server/.env'), 'utf8').split('\n')) {
      const m = line.match(/^ADMIN_TOKEN\s*=\s*(.*)\s*$/)
      if (m) { ADMIN_TOKEN = m[1].replace(/^["']|["']$/g, ''); break }
    }
  } catch { /* no .env */ }

  browser = await newBrowser()

  console.log(`/api/state: ${state.stories.length} 专题/个股视图 · ${stateBytes / 1024} KB · 端到端 ${stateParseMs} ms`)

  // 页面主循环 + 环境错误断点续跑（terminal-r2/R8/R9）
  // pageIdx 即 checkpoint（最后成功页的下一项）。环境级错误（Connection closed /
  // detached Frame 类）→ 关闭浏览器重建、从该页重跑（该页已打印的部分分辨率结果
  // 作废不进 results，保证全量计数仍为 53）；非环境级错误原样上抛如实报失败。
  // 同一页连续环境失败超过 MAX_REBUILDS 次（重建 3 次仍失败）→ 如实报失败。
  // 增补：环境型失败（waitFor「N s 超时未渲染/未就绪」
  // 渲染器偶发慢/GC，页面与服务端都健康）现在也会触发「重建一次重验」——随机 30s 超时
  // 复跑抖动即可自愈；重验仍失败（pageEnvRetry=1）→ 如实报失败，绝不吞真实断言失败。
  // 环境型 = detail 匹配「Ns 超时未渲染/卡片未就绪/五层卡未就绪/无响应」；「root 无子元素/
  // 文案缺失/对比度低」「12s 超时）」等真实断言失败永不进入重建路径（正则刻意窄：
  // 管理员「（文本 N 字，12s 超时）」不匹配，避免把真实失败当抖动自愈）。
  const ENVISH_FAIL_RE = /\d+s 超时(未渲染|卡片|五层卡)|无响应/
  let envRebuilds = 0 // 本次运行环境错误重建总次数（出口注明「环境错误重建 N 次」）
  let pageEnvRetry = 0 // 当前页已因环境型失败重建重验次数（≤1）
  let failStreak = 0  // 同一页连续环境错误次数（页完整通过后清零）
  let pageIdx = 0
  // 辅块守卫：五层/档案/交互/管理员四块在主循环之外，任何 env 级错误
  // （detached/ execution context 销毁）以前会让整套直接 exit 1——现在重建浏览器重跑
  // 本块一次；块内结果级环境型失败（超时未渲染/未就绪 check）同样重建一次重验；重跑后
  // 仍失败 → 如实报。块内 62s 观察 sleep / 3-4 分钟重跑仅发生在环境错误时，代价可接受。
  const runWithEnvGuard = async (label, fn) => {
    let out = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        out = await fn()
      } catch (err) {
        if (!isEnvError(err)) throw err
        out = null
        envRebuilds++
        console.warn(`\n[verify-ui 环境错误] ${label}：${err?.message ?? err}`)
        console.warn(`[verify-ui 重建] ${label} 第 ${attempt + 1} 次：关闭浏览器重建后重跑本块（本块已打印结果作废）`)
        await closeBrowser()
        browser = await newBrowser()
        continue
      }
      const envish = Array.isArray(out) && out.find((c) => !c.ok && ENVISH_FAIL_RE.test(`${c.name}: ${c.detail}`))
      if (envish && attempt === 0) {
        envRebuilds++
        console.warn(`\n[verify-ui 环境型失败] ${label} 检出「${envish.name}: ${String(envish.detail).slice(0, 120)}」——重建浏览器重验一次（本块已打印结果作废）`)
        await closeBrowser()
        browser = await newBrowser()
        continue
      }
      return out
    }
    if (out) return out
    throw new Error(`${label} 重建 1 次后仍环境失败——如实报失败`)
  }
  while (pageIdx < PAGES.length) {
    const pending = [] // 本页结果缓冲：页完整通过才入 results（重建重跑不重复计数）
    try {
      const tab = await cdpTimed(browser.newPage(), 'newPage')
      const env = await attachPage(tab)
      try {
        for (const res of RESOLUTIONS) pending.push(report(PAGES[pageIdx], res.join('x'), await checkPage(tab, env, PAGES[pageIdx], res)))
      } finally {
        await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {})
      }
      // 环境型失败 → 重建一次重验（本页尚未重验过时）
      const firstEnvish = pending.find((p) => p.fails.find((f) => ENVISH_FAIL_RE.test(`${f.name}: ${f.detail}`)))
      if (firstEnvish && pageEnvRetry === 0) {
        const f = firstEnvish.fails.find((x) => ENVISH_FAIL_RE.test(`${x.name}: ${x.detail}`))
        pageEnvRetry++
        envRebuilds++
        console.warn(`\n[verify-ui 环境型失败] ${PAGES[pageIdx]} 检出「${f.name}: ${String(f.detail).slice(0, 120)}」——重建浏览器重验一次（本页已打印结果作废，不计入总计）`)
        await closeBrowser()
        browser = await newBrowser()
        continue
      }
      results.push(...pending)
      pageIdx++
      failStreak = 0
      pageEnvRetry = 0
      // 导航降速（429 豁免配套）：页间停 1.5s，让 quotes(80/min)/stock-market(60/min)
      // 本地限流桶回血，从源头减少 429 触发（豁免只兜残余）。
      await sleep(1500)
    } catch (err) {
      if (!isEnvError(err)) throw err
      failStreak++
      if (failStreak > MAX_REBUILDS) {
        throw new Error(`环境错误连续重建 ${MAX_REBUILDS} 次后仍失败（页面 ${PAGES[pageIdx]}）——如实报失败：${err?.message ?? err}`)
      }
      envRebuilds++
      console.warn(`\n[verify-ui 环境错误] ${err?.message ?? err}`)
      console.warn(`[verify-ui 重建] 第 ${envRebuilds} 次（同页连续 ${failStreak} 次）：关闭浏览器重建，从「${PAGES[pageIdx]}」续跑（本页已打印的部分分辨率结果作废，不计入总计）`)
      await closeBrowser()
      browser = await newBrowser()
    }
  }

  // macro 软下线路由：剔除断言面后逐条记 PASS+note（T5；full 模式本列表恒空）。
  for (const sk of macroOffSkipped) {
    results.push({ page: sk.page, res: 'macro-off', fails: [], total: 1 })
    console.log(`✅ ${sk.page}: macro 已下线（回落到 ${sk.to}）——该路由在 macro 形态不渲染自身页面（src/App.tsx pageOrOff/macroOff），断言面剔除；full 模式仍按原判据（未放宽）`)
  }

  if (want(M15_SECTION)) {
    // M15 可见内容不被祖先裁剪：独立路由表 + 375/1280 两档扫描 + 覆盖度元断言。
    // 闸门状态在段头显式打印（report-only 期绝不静默——计数照报、到期强制开闸）。
    // 形态（T5）：macro 用 macroM15Routes + M15_COVERAGE_BASELINE_MACRO
    // full 用 m15Routes + M15_COVERAGE_BASELINE（两套互不替代，见常量段注释）。
    console.log(`--- M15 可见内容不被祖先裁剪（口径落位范式 ；闸门 ${M15_GATE ? 'ON（硬闸）' : 'report-only（未开闸，计数照报）'}；形态 ${MACRO_UI ? `macro（水位 ${M15_COVERAGE_BASELINE_MACRO}）` : `full（水位 ${M15_COVERAGE_BASELINE}）`}） ---`)
    for (const c of await runWithEnvGuard('M15 裁剪', () => checkM15Clipping(browser, state))) {
      const fail = !c.ok
      results.push({ page: c.page ?? '/ (M15)', res: c.res ?? '375+1280', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      const mark = fail ? '❌' : (c.warn ? '⚠' : '✅')
      console.log(`${mark} ${c.name}: ${c.detail}${c.ok && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want(DESKTOP_SECTION)) {
    // v2 终端「桌面专属」判据（约定）：范围声明的**可红面**
    // <1024 缺提示 / 提示不可见 / 无 /news 去向 / 四栏被藏起来 / ≥1024 提示泄漏 任一成立即红。
    // 与 M15 分块：M15 判"叶文本有没有被裁"，本块判"桌面专属这件事有没有被说出来"。
    console.log(`--- v2 终端「桌面专属」 ---`)
    for (const c of await runWithEnvGuard('v2 桌面专属', () => checkDesktopOnlyScope(browser))) {
      const fail = !c.ok
      results.push({ page: c.page ?? '/ (v2 桌面专属)', res: c.res ?? '375+1280', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want(C1A_SECTION)) {
    // C1-a 闸配置派生数字：渲染出的百分数 ≡ round((1 − LIMITS.portfolio.candidatePercentile) × 100)。
    // 真源行显式打印——断言红的瞬间就能看到「旋钮现在是多少、期望是多少」。
    console.log(`--- C1-a 闸配置派生数字（数值真源机检；真源 server/shared/limits.mjs candidatePercentile = ${LIMITS.portfolio.candidatePercentile} → 期望「排名前 ${c1aExpectedPercent(LIMITS.portfolio.candidatePercentile)}%」） ---`)
    for (const c of await runWithEnvGuard('C1-a 闸派生数字', () => checkC1aCaliberPercent(browser, state))) {
      const fail = !c.ok
      results.push({ page: c.page ?? '/ (C1-a)', res: c.res ?? '375+1280', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want('titles')) {
    // 标题一致性（第六轮）：/story 与 /event 的 SPA 标题 ≡ 预渲染产物 <title>（逐字）
    // 外加"切专题随之变化""回首页不残留"两条行为断言。产物缺失走 ⏭ 跳过并记明。
    console.log('--- 标题一致性（SPA document.title ≡ 预渲染产物 <title>；/story 与 /event） ---')
    for (const c of await runWithEnvGuard('标题一致性', () => checkTitlesConsistency(browser, state))) {
      if (c.skip) {
        results.push({ page: '/story|/event (T-title)', res: 'built', fails: [], total: 0 })
        console.log(`⏭ ${c.name}: ${c.detail}`)
        continue
      }
      const fail = !c.ok
      results.push({ page: '/story|/event (T-title)', res: 'built', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}`)
    }
  }
  if (want('news')) {
    // T1 `/news` 叙事流水薄壳：产物预算 / 爬虫可见 / 五槽位 / 注脚 / 请求面。
    console.log('--- T1 `/news` 叙事流水（产物预算 / 爬虫可见 / 五槽位 / 注脚 / 请求面） ---')
    for (const c of await runWithEnvGuard('T1 /news', () => checkNewsRiver(browser))) {
      const fail = !c.ok
      results.push({ page: c.page ?? '/news (T1)', res: c.res ?? 'built', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}`)
    }
  }
  if (want('consent')) {
    console.log('--- T4 同意门（可选分析：未表态零上报 / 拒绝零上报 / 接受立即生效 / 按钮等权 / 隐私政策要素） ---')
    for (const c of await runWithEnvGuard('T4 同意门', () => checkConsentGate(browser))) {
      const fail = !c.ok
      results.push({ page: c.page ?? '/ (T4 同意门)', res: c.res ?? '375+1280', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}`)
    }
  }
  if (want('color')) {
    console.log('--- 色值白名单（G2 零新造色值） ---')
    for (const c of checkColorTokens()) {
      const fail = !c.ok
      results.push({ page: '/ (静态色值)', res: 'src/', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail || (fail ? '（失败但无 detail——报告缺陷，请补）' : '全部 ∈ token 白名单')}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want('layers')) {
    // checkLayerAttribution 内部自建专属 tab（response 监听收集层信号载荷）；
    // 这里传 browser 本体而非 Page——形参名与模块级 browser 同义，勿传 tab。
    // 包 runWithEnvGuard——本块历史上一旦 env 级错误整套直接失败，无重建。
    console.log('--- 五层归因卡 ---')
    for (const c of await runWithEnvGuard('五层归因卡', () => checkLayerAttribution(browser, state))) {
      // skip 约定：前提缺失但**不是缺陷**的项记为跳过——打印 ⏭、不计用例也不计失败。
      // 「跳过 ≠ 通过」：既不冒充绿，也不污染失败数（样本恢复后自动回到判定分支）。
      if (c.skip) {
        results.push({ page: '/terminal (五层归因)', res: c.res ?? '1280x800', fails: [], total: 0 })
        console.log(`⏭ ${c.name}: ${c.detail}`)
        continue
      }
      const fail = !c.ok
      results.push({ page: '/terminal (五层归因)', res: c.res ?? '1280x800', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want('rk1')) {
    console.log('--- 事件线排序档（RK-1） ---')
    for (const c of await runWithEnvGuard('RK-1 排序块', () => checkPredictionSort(state))) {
      const fail = !c.ok
      results.push({ page: '/story (RK-1 排序档)', res: c.res ?? '1280x800', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want('ia')) {
    console.log('--- 交易员 IA 决策行（M11-M13） ---')
    for (const c of await runWithEnvGuard('交易员 IA', () => checkTraderIA(browser, state))) {
      const fail = !c.ok
      results.push({ page: '/terminal (交易员 IA)', res: c.res ?? '1280x800', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want('today')) {
    console.log('--- 今日 feed 页（RK-2） ---')
    for (const c of await runWithEnvGuard('今日 feed', () => checkTodayFeed(browser))) {
      const fail = !c.ok
      results.push({ page: '/today (今日 feed)', res: c.res ?? '1280x800', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want('rail')) {
    console.log('--- 品类 rail ---')
    for (const c of await runWithEnvGuard('品类 rail', () => checkCommodityRail(browser))) {
      const fail = !c.ok
      results.push({ page: '/forecast (品类 rail)', res: c.res ?? '1280x800', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want('profile')) {
    console.log('--- 深度档案卡 ---')
    for (const c of await runWithEnvGuard('深度档案卡', () => checkProjectProfile(browser, state))) {
      const fail = !c.ok
      results.push({ page: '/terminal (深度档案)', res: c.res ?? '1280x800', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want('inter')) {
    // tab 生命周期在守卫内部：重建后（新浏览器）重跑时必须基于新 browser 开新 tab——
    // 若在外面捕获旧 tab，重建重跑会用已关闭的旧 tab（Target closed 连锁失败）。
    console.log('--- 交互 ---')
    for (const c of await runWithEnvGuard('交互块', async () => {
      const tab = await cdpTimed(browser.newPage(), 'newPage')
      try { return await checkInteractions(tab) } finally { await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {}) }
    })) {
      const fail = !c.ok
      results.push({ page: '/ (交互)', res: '1920x1080', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }
  if (want('admin')) {
    console.log('--- 管理员面 ---')
    for (const c of await runWithEnvGuard('管理员面', async () => {
      const tab = await cdpTimed(browser.newPage(), 'newPage')
      try { return await checkAdmin(tab, ADMIN_TOKEN) } finally { await cdpTimed(tab.close(), 'closeTab', 15_000).catch(() => {}) }
    })) {
      const fail = !c.ok
      results.push({ page: '/ (admin)', res: '1920x1080', fails: fail ? [{ name: c.name, detail: c.detail }] : [], total: 1 })
      console.log(`${fail ? '❌' : '✅'} ${c.name}: ${c.detail}${!fail && c.note ? ' · ' + c.note : ''}`)
    }
  }

  {
    // 扫描面健康元断言（加固批，item 4）：每条「空集即绿」断言上报的 face
    // 必须至少有一个非空样本，否则该断言在整个运行中空转（今晨 childNodes / 本批 A2-A7 同型）。
    const meta = judgeScanFaces()
    const fail = !meta.ok
    results.push({ page: '/ (扫描面健康)', res: '汇总', fails: fail ? [{ name: meta.name, detail: meta.detail }] : [], total: 1 })
    console.log('--- 扫描面健康（元断言） ---')
    console.log(`${fail ? '❌' : '✅'} ${meta.name}: ${fail ? meta.detail : meta.note}`)
  }

  const totalFails = results.reduce((n, r) => n + r.fails.length, 0)
  // --only 空集守卫：过滤后一个用例都没执行 → 失败退出（否则「0 用例 0 失败」会被读成通过）
  if (ONLY.size && results.length === 0) {
    throw new Error(`--only=${[...ONLY].join(',')} 过滤后未执行任何用例——块名/路由拼写检查（可选：${ONLY_KNOWN.join(', ')}）`)
  }
  console.log(`\n总计 ${results.length} 个用例，失败 ${totalFails} 项`)
  if (envRebuilds > 0) console.log(`环境错误重建 ${envRebuilds} 次（断点续跑：从最后成功页的下一项继续）`)
  return totalFails ? 1 : 0
}

// 入口判定（加固批）：仅当本文件被当作脚本直接运行时才拉起浏览器套件。
// verify-ui-negctl.mjs 以模块方式 import 本文件取判定函数（judge*）与提取表达式，
// 不得因此触发全量套件或 30 分钟看门狗。
const isMainEntry = (() => {
  const argv1 = process.argv[1]
  if (!argv1) return false
  try { return import.meta.url === pathToFileURL(realpathSync(argv1)).href } catch { return false }
})()

if (isMainEntry) {
  // 全局硬看门狗（unref：正常流程不阻塞退出；仅在仍有挂起物时强制兜底）
  const watchdog = setTimeout(() => {
    console.error(`\n[verify-ui 超时] 全局硬超时（${Math.round(HARD_TIMEOUT_MS / 60_000)} 分钟）——套件挂起，强制退出（退出码 2）`)
    try { browser?.process()?.kill('SIGKILL') } catch { /* 已退出 */ }
    process.exit(2)
  }, HARD_TIMEOUT_MS)
  watchdog.unref?.()

  main()
    .then((code) => closeBrowser().finally(() => process.exit(code)))
    .catch((err) => {
      console.error(`\n[verify-ui 失败] ${err?.stack ?? err}`)
      closeBrowser().finally(() => process.exit(1))
    })
}
