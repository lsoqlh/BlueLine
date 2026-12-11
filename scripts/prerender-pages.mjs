// 静态预渲染（SSG 雏形）：用 headless Chrome 渲染关键页面并保存 HTML。
// 运行：npm run prerender（内部已串联 npm run build 与 gen-sitemap，无需手动先构建）。
// 依赖顺序（脚本自检/自起，不要求外部进程）：
//   1. dist/ 构建产物已存在（缺失即报错退出，提示先跑 npm run build）；
//   2. 后端 server 8787 需在线（页面数据依赖 /api；本脚本用 vite preview 伺服 dist，
//      其继承 vite.config 的 server.proxy，/api 照常转发 8787）。
// 抓取源是 vite preview（构建产物）而非 vite dev：dev 会注入 /@vite/client、
// /@react-refresh 等 dev 脚本，进产物后在生产侧 404、页面交互半残（R9）。
// preview 的 HTML 即生产形态，无 dev 标记。
// Chrome 路径可用 BL_UI_CHROME 环境变量指定（缺省 macOS Chrome），与 verify-ui 同口径。
//
// ── 「全量专题覆盖」改造（prerender-full-coverage）─────────────────
// 改造前：PAGES 硬编码 11 条 = 5 静态页 + 3 个专题（事件数 Top-3）+ 3 个数据重页。
//   实测 34 个专题里只有 3 个对爬虫有静态正文，其余 31 个（以及全部事件页）是 SPA 空壳；
//   sitemap/robots/OG 卡全部缺失。
// 改造后：同一支脚本三段产出——
//   ① 静态页（PAGES，逐字保留：check-prerender-wiring 的 A1 用单行字面量正则解析它）；
//   ② **全部专题**：由 `scripts/lib/site-data.mjs` 只读枚举库里的 `stories(kind='topic')`
//      （当前 34 个）→ `dist/prerendered/story-<id>.html`；
//   ③ **头部事件页**：最近 7 天（排除未来日历事件）按「重大优先 + 有专题归属」取前 20
//      → `dist/prerendered/event-<id>.html`。
// 产物 ↔ Caddy 接线：/story/* 与 /event/* 由 Caddy 的 `path_regexp + rewrite` 整族映射，
//   **存在性在请求时由 try_files 判定**（有产物→直出；无产物→回落 SPA 壳，与接入前一致），
//   因此新增/下线专题**不需要**改 Caddyfile，也不会把 404 变 200 空壳。
//
// 就绪判据（不固定 sleep）：静态页沿用 `waitForReady`（字数 + 稳定 + 无 Suspense 兜底）；
//   数据页用 `waitForMarkers`——**按该页真实数据指名的 marker**（专题页 = `[data-block="story-meta"]`
//   + 最新一条事件的标题；事件页 = <h1> + 该事件标题）。判据不成立**就不落盘**（宁可少一页 +
//   退出码 1，也不产出一份「有标题没内容」的空壳发上线）。
import puppeteer from 'puppeteer-core'
import { preview } from 'vite'
import { mkdirSync, writeFileSync, existsSync, readFileSync, statSync, readdirSync, renameSync, mkdtempSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { waitForReady, waitForMarkers } from './lib/ready.mjs'
import { loadSiteData, fileOf, SITEMAP_STATIC_ROUTES } from './lib/site-data.mjs'
import { injectSeo, staticSeo, storySeo, eventSeo } from './lib/seo.mjs'

const BASE = 'http://localhost:4173'
const OUT_DIR = 'dist/prerendered'
const STAGE_DIR = 'dist/prerendered.next'
const PREVIOUS_DIR = 'dist/prerendered.previous'
// PAGES = **静态页**产物清单；**被服务**的页由 deploy/Caddyfile 的「URL → 产物文件」段声明
//（静态页逐条 @pp_*；/story/* 与 /event/* 走整族 path_regexp 规则）。
// 两者 + 磁盘产物 + 动态页清单（manifest）的一致性由 scripts/check-prerender-wiring.mjs 机检。
// ⚠ 顺序陷阱：`vite build` 会清空 dist/（emptyOutDir）⇒ 任何在 prerender **之后**跑的
// `npm run build` 都会删掉 dist/prerendered/，线上静默退回 SPA 壳。故 prerender 必须是
// 最后一次构建（upload.sh 已按此顺序串接，并在上传前跑机检拦截）。
const PAGES = ['/', '/about', '/methodology', '/privacy', '/v2', '/v2/markets', '/v2/forecasts', '/news']
// ⚠ PAGES 必须是**单行字面量数组**：scripts/check-prerender-wiring.mjs 的 A1 用正则解析它，
//   改成计算式（如 map/filter/读库）会让接线门失效（宁可解析失败判红，也不许动态生成）。
// 原来手工列的 3 个专题页（commodity-SPOT-REE/OIL/SB）**已从 PAGES 移出**
//   它们现在由动态枚举覆盖，而 PAGES 是"静态页 + 显式就绪覆盖"的清单，留着会随专题集合漂移
//   （专题一旦下线，A1 清单就指向一个不会产出的页 ⇒ 机检假红）。静态清单回到 8 条纯静态页。
// 不含 /v2/terminal/*：终端页数据依赖较重、预渲染意义低（留待 SSR/SSG 形态决策）。
// 纯文案页（正文天然 < minChars）白名单：只有它们允许"短而稳定即就绪"的就绪放行分支；
// 数据页一律走 minChars 硬判据（防把空骨架当产物——见 scripts/lib/ready.mjs 注释）。
const SHORT_PAGES = new Set(['/about', '/methodology', '/privacy', '/v2'])
// 路由级就绪覆盖：静态页目前**不需要**（纯文案页走 allowShort；/v2/markets、/v2/forecasts 走
// 默认字数门槛）。专题页改用更强的 marker 判据（见 storySpec：`[data-block="story-meta"]` +
// 最新一条事件的标题）——原来那条「N/N 条动态」计数锚点只对事件数够多的专题成立（薄专题
// 不渲染该计数行，实测 /story/IDX-VHSI 永不就绪），已随静态清单一起移除。
const READY_OVERRIDES = {}

// `/` 的 SEO 覆盖（收尾，A4）：`scripts/lib/seo.mjs` 的 STATIC_COPY['/']
// 仍是旧站品牌文案（「Blue Line · 公开复盘的人工智能新闻账本」/「以专题聚合全球财经…」），
// 而 `/` 自 commit 56d319e 起是「专题总览」，运行时 document.title 也是
// 「专题总览 · Blue Line」⇒ 产物 title/description 必须与运行时对齐，不能给爬虫一张旧名片。
// seo.mjs 不在本次改动范围，故在 spec 层显式覆盖（url/marker/type/image 仍沿用 staticSeo）。
const SEO_OVERRIDES = {
  '/': {
    title: '专题总览 · Blue Line',
    description: '34 个专题总览（首屏前 24 个）：27 个月事件密度、本周更新、最近一件大事与账本战绩（仅事件账；价格账已停用不计入）。',
  },
}

// 「有产物但**没人直出**」的静态页（与 deploy/Caddyfile 的"故意不接"清单一一对应）：
//   `/v2/markets`、`/v2/forecasts`（数据重页）。
// 它们**不在 sitemap 里、也没有 Caddy 接线** ⇒ 抓取失败不影响线上任何一条 serving 路径。
// 故失败只**记账**（manifest.optionalFailures + 退出码不红），但产物仍然"不就绪就不落盘"——
// 绝不把一屏陈旧行情/空壳留在 dist 里给人手工打开。
// ⚠ `/` 自 收尾起已接入（Caddy `@pp_home` → /prerendered/index.html + sitemap 根 URL）
//   它**不再是可选页**——首页产物没就绪必须按必需页判失败，不能让部署门静默放行一版缺首页的构建。
const OPTIONAL_PAGES = new Set(['/v2/markets', '/v2/forecasts'])

const CHROME = process.env.BL_UI_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
// 每次运行一个**全新 profile**（不跨轮复用）：复用 profile 会带浏览器 HTTP 缓存，
// 有把上一轮的 /api 响应烤进产物的风险（站点数据每 6 小时变一次，缓存命中即产出陈旧页）。
const PROFILE = mkdtempSync(join(tmpdir(), 'bl-prerender-'))

// 产物清单（-a）：把"本次产出了哪些路由、哪个文件、多大、什么哈希"写成机读件
// 供 scripts/check-prerender-wiring.mjs 与 deploy/upload.sh 的部署前置门核对。
// 起 manifest 还承载动态页清单（kind/lastmod/seo/expectText）——它是
// gen-sitemap.mjs 的输入，也是机检「覆盖是否完整」的唯一断言基准。
// 注意：manifest 是**声明**，不是证据——机检脚本会重新读 HTML 自行解析并与之比对。
const MANIFEST = join(OUT_DIR, 'manifest.json')
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

if (!existsSync(join('dist', 'index.html'))) {
  console.error('dist/index.html 不存在：先跑 npm run build（npm run prerender 已串联，单独跑本脚本时需手动先构建）。')
  process.exit(1)
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

/** 静态页 spec（沿用老判据，行为与改造前逐字一致）。 */
function staticSpec(route) {
  const baseSeo = staticSeo(route)
  return {
    kind: 'static',
    route,
    file: fileOf(route),
    // `/` 用本文件的显式覆盖（专题总览），其余静态页走 seo.mjs 的逐页文案表。
    seo: SEO_OVERRIDES[route] ? { ...baseSeo, ...SEO_OVERRIDES[route] } : baseSeo,
    ready: 'page',
    // 超时：接入页 60s（本机/CI 可能同时有别的构建在跑，实测同一页 2s~>40s 都有）；
    // 可选页（无人直出）只给 30s/1 次——它们失败只记账，不该占用关键路径的时间。
    readyOpts: { allowShort: SHORT_PAGES.has(route), timeoutMs: OPTIONAL_PAGES.has(route) ? 30000 : 60000, ...(READY_OVERRIDES[route] ?? {}) },
    // `/` 已接入且进 sitemap（收尾）；其余静态页沿用 SITEMAP_STATIC_ROUTES。
    sitemap: route === '/' || SITEMAP_STATIC_ROUTES.includes(route),
    lastmod: null,
    expectText: null,
  }
}

/**
 * 专题页 spec：marker = 元信息块 + **最新一条事件的标题**（真数据）。
 * 为什么必须带上事件标题：`GET /api/state` 已不内联事件，时间线是二次 fetch 才到的；
 * 只等元信息块会产出"有标题没事件"的半截页（实测 /story/IDX-VHSI 元信息块早于事件出现）。
 */
function storySpec(s) {
  return {
    kind: 'story',
    route: s.route,
    file: s.file,
    seo: storySeo(s),
    ready: 'markers',
    readyOpts: {
      selectors: ['[data-block="story-meta"]'],
      textIncludes: [s.expectText],
      minChars: 500,
      // 薄专题（IDX-VHSI 只有 1 条事件）事件少、DOM 小；正常 2~10s 就绪。
      timeoutMs: 45000,
    },
    sitemap: !s.stale,
    lastmod: s.lastmod,
    expectText: s.expectText,
    data: { id: s.id, eventCount: s.eventCount, firstDate: s.firstDate, lastDate: s.lastDate },
  }
}

/** 事件页 spec：marker = <h1>（详情已到位）+ 该事件标题。 */
function eventSpec(e) {
  return {
    kind: 'event',
    route: e.route,
    file: e.file,
    seo: eventSeo(e),
    ready: 'markers',
    readyOpts: { selectors: ['h1'], textIncludes: [e.expectText], minChars: 300, timeoutMs: 35000 },
    sitemap: true,
    lastmod: e.lastmod,
    expectText: e.expectText,
    data: { id: e.id, date: e.date, major: e.major, storyId: e.storyId },
  }
}

// ── 取数（只读）──────────────────────────────────────────────────────────────
const data = loadSiteData()
// 静态清单里的 3 个专题页若在动态枚举里出现，**只产一次**（动态 spec 更强：带事件标题 marker）。
const dynamicRoutes = new Set([...data.stories, ...data.events].map((x) => x.route))
const allSpecs = [
  ...PAGES.filter((r) => !dynamicRoutes.has(r)).map(staticSpec),
  ...data.stories.map(storySpec),
  ...data.events.map(eventSpec),
]
// 调试用子集：BL_PRERENDER_ONLY=<kind|route,...>。**子集模式不写 manifest、不做清理**
// （否则一次调试运行会把 54 页的清单覆盖成 2 页、并把其余产物当"陈旧"删掉）。
const ONLY = process.env.BL_PRERENDER_ONLY
  ? new Set(process.env.BL_PRERENDER_ONLY.split(',').map((s) => s.trim()).filter(Boolean))
  : null
// 全量模式只写 staging；子集调试才直接更新指定的正式页面，不碰清单和其它页面。
const WORK_DIR = ONLY ? OUT_DIR : STAGE_DIR
const WORK_MANIFEST = join(WORK_DIR, 'manifest.json')
// 可选页（无人直出）排到最后：关键页先产出，中途被打断也不影响线上 serving 的那批。
const isOptional = (s) => s.kind === 'static' && OPTIONAL_PAGES.has(s.route)
const orderedSpecs = [...allSpecs.filter((s) => !isOptional(s)), ...allSpecs.filter(isOptional)]
const specs = ONLY ? orderedSpecs.filter((s) => ONLY.has(s.kind) || ONLY.has(s.route)) : orderedSpecs
if (ONLY) console.log(`⚠ BL_PRERENDER_ONLY 子集模式：只渲染 ${specs.length} 页，且不写 manifest / 不清理陈旧产物`)

// strictPort：4173 被占（例如本机已跑着另一个 `vite preview`）时立即报错，避免抓到别人的伺服内容。
const previewServer = await preview({ preview: { port: 4173, strictPort: true } })
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox'],
  userDataDir: PROFILE,
})

const t0All = Date.now()
// 并发度：默认 3。页数从 11 涨到 65（静态 11 + 专题 34 + 事件 20）后，串行实测 ~9 分钟、
// 且**并发 npm run build 的窗口期越长越容易被清空 dist**（本次实测被清空过一次）。
// 3 路并发把窗口压到 ~3 分钟；产物写入仍按 specs 顺序串行落盘（日志与 manifest 确定性不变）。
const CONCURRENCY = Math.max(1, Number(process.env.BL_PRERENDER_CONCURRENCY ?? 3))
const entriesByIndex = new Array(specs.length)
const failures = []
const optionalFailures = []
const shellEntryAtStart = (() => {
  try { return (readFileSync(join('dist', 'index.html'), 'utf8').match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/) ?? [])[1] ?? null } catch { return null }
})()
try {
  if (!ONLY) rmSync(STAGE_DIR, { recursive: true, force: true })
  mkdirSync(WORK_DIR, { recursive: true })

  /*** 给任意 puppeteer await 加硬超时：单页卡死不许拖垮整轮。
 * ⚠ 定时器必须 clear + unref：只 Promise.race 而不清定时器，会让**每次调用**都留一个
 * 悬着的 setTimeout ⇒ 工作早就干完了、进程还要等最后一个定时器到点才退出
 * （实测：2 页实际工作 13s，`real` 却是 1m30s = hardCap 90s）。 */
  const RACE = (p, ms, label) => {
    let timer = null
    const guard = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`${label} 超时 ${ms}ms`)), ms)
      timer.unref?.()
    })
    return Promise.race([p, guard]).finally(() => clearTimeout(timer))
  }

  /*** 渲染一页。返回 {html,ready,chars,ms} 或抛错。 */
  async function render(spec) {
    const page = await RACE(browser.newPage(), 30000, 'newPage')
    // 浏览器缓存**保持开启**（实测调整）：65 页每页都重下 `/api/state`（实测 11~15MB）
    // 会把后端压到排队（实测 /api/state 从 0.4s 涨到 11s+）。开着缓存 ⇒ 同一轮内各页共享
    // 同一份 /api/state 快照（ETag 复用/304），既快又保证"同一轮产物出自同一数据快照"。
    // 跨轮陈旧由**每轮全新 profile** 兜住（见 PROFILE：mkdtemp 每次新建）。
    const t0 = Date.now()
    try {
      await page.goto(BASE + spec.route, { waitUntil: 'domcontentloaded', timeout: 60000 })
      const ready = spec.ready === 'markers'
        ? await waitForMarkers(page, spec.readyOpts)
        : await waitForReady(page, spec.readyOpts)
      const html = await RACE(page.content(), 30000, 'page.content')
      return { html, ready, chars: ready.chars, ms: Date.now() - t0 }
    } finally {
      await RACE(page.close(), 15000, 'page.close').catch(() => {})
    }
  }

  /** 渲染 + 重试（数据页给一次重试：首次失败多半是水合慢；重试比放宽超时更诚实）。 */
  async function renderWithRetry(spec) {
    // 每次重试之间歇 3s —— 比"整轮重跑"便宜得多）。
    const attempts = spec.kind === 'static' && OPTIONAL_PAGES.has(spec.route) ? 1 : 3
    let last = null
    // 整页硬上限 = 就绪超时 + 30s 余量：即便页面主线程卡死（evaluate 不返回）也只损失这一页。
    const hardCap = (spec.readyOpts?.timeoutMs ?? 60000) + 30000
    for (let i = 1; i <= attempts; i++) {
      try {
        last = await RACE(render(spec), hardCap, `${spec.route} 整页渲染`)
      } catch (e) {
        last = { error: String(e?.message ?? e) }
      }
      if (last.ready?.ready) return last
      if (i < attempts) {
        console.log(`  ↻ 重试 ${spec.route}（第 ${i} 次未就绪：${last.ready?.reason ?? last.error}）`)
        await new Promise((r) => setTimeout(r, 3000))
      }
    }
    return last
  }

  /** 渲染成功才写入本轮工作目录；失败页不删除任何已发布的旧产物。 */
  async function persistOne(i, spec, last) {
    if (!last?.ready?.ready) {
      const rec = { kind: spec.kind, route: spec.route, file: spec.file, reason: last?.ready?.reason ?? last?.error ?? 'unknown', missing: last?.ready?.missing ?? [], chars: last?.ready?.chars ?? 0 }
      const optional = spec.kind === 'static' && OPTIONAL_PAGES.has(spec.route)
      ;(optional ? optionalFailures : failures).push(rec)
      console.log(`prerender ${optional ? 'SKIPPED(optional)' : 'FAILED'} ${spec.route}（${spec.file}）：${rec.reason}${rec.missing.length ? ' 缺 ' + rec.missing.join(',') : ''}`)
      return
    }
    // SEO 头在**落盘前**注入：替换 title、写 og/twitter/canonical（见 scripts/lib/seo.mjs）。
    const html = injectSeo(last.html, spec.seo)
    mkdirSync(WORK_DIR, { recursive: true })
    const outFile = join(WORK_DIR, spec.file)
    writeFileSync(outFile, html)
    const buf = readFileSync(outFile)
    const bytes = statSync(outFile).size
    entriesByIndex[i] = {
      kind: spec.kind,
      route: spec.route,
      file: spec.file,
      url: spec.seo.url,
      bytes,
      sha256: sha256(buf),
      ready: true,
      chars: last.chars,
      ms: last.ms,
      sitemap: spec.sitemap,
      lastmod: spec.lastmod,
      expectText: spec.expectText,
      seo: { title: spec.seo.title, description: spec.seo.description, image: spec.seo.image, type: spec.seo.type, marker: spec.seo.marker },
      ...(spec.data ? { data: spec.data } : {}),
    }
    console.log(`prerendered ${spec.route} -> ${spec.file} (${bytes} bytes, ${last.ms}ms, chars=${last.chars})`)
  }

  // 并发渲染：worker 池顺序领任务；每页渲染完**立刻落盘**（顺序由 manifest 下标保证）。
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const i = cursor++
      if (i >= specs.length) return
      const spec = specs[i]
      const last = await renderWithRetry(spec)
      await persistOne(i, spec, last)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, specs.length) }, worker))
  const entries = entriesByIndex.filter(Boolean)

  // 并发构建检测：中途有 `npm run build` 跑过 ⇒ 入口资源换名、本轮产物引用的 assets 已被删，
  // 产物整体陈旧（B3 新鲜度门会红）。这里直接判失败并说明，避免把一批"引用已删除资源"的页发上线。
  {
    const nowEntry = (() => {
      try { return (readFileSync(join('dist', 'index.html'), 'utf8').match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/) ?? [])[1] ?? null } catch { return null }
    })()
    if (shellEntryAtStart && nowEntry && nowEntry !== shellEntryAtStart) {
      failures.push({ kind: 'env', route: '(dist/index.html)', file: '-', reason: `并发构建：入口资源 ${shellEntryAtStart} → ${nowEntry}`, missing: [], chars: 0 })
      console.log(`  ✘ 检测到并发构建（入口 ${shellEntryAtStart} → ${nowEntry}）：本轮产物引用的 assets 已被删，判失败（请重跑）`)
    }
  }


  // 必需页失败时只记录失败清单。全量新页面留在 staging，不删除、不覆盖正式产物。
  if (failures.length) {
    if (!ONLY) {
      mkdirSync(OUT_DIR, { recursive: true })
      writeFileSync(join(OUT_DIR, 'manifest.failed.json'), JSON.stringify({
        generatedAt: new Date().toISOString(),
        failures,
        optionalFailures,
        rendered: entries.length,
        keptPreviousArtifacts: existsSync(MANIFEST),
        note: '本轮有必需页失败：正式产物与 manifest 未改动；新页面仅写入 staging，失败清单供排查。',
      }, null, 2) + '\n')
    }
    console.error(`\n✘ ${failures.length} 个必需页未就绪 ⇒ 保留上一轮正式产物与 manifest，本次构建判定失败。`)
    for (const f of failures.slice(0, 10)) console.error(`  - ${f.route}：${f.reason}${f.missing?.length ? ' 缺 ' + f.missing.join(',') : ''}`)
    process.exit(1)
  }

  // `/news` 是 Vite 独立入口（dist/news.html），不走 prerender 的 spec 列表；
  // 但它是 sitemap 里的正式 URL，必须和其余页一样有 OG/Twitter/canonical/JSON-LD。
  const newsHtml = join(OUT_DIR, '..', 'news.html')
  if (existsSync(newsHtml)) {
    const raw = readFileSync(newsHtml, 'utf8')
    writeFileSync(newsHtml, injectSeo(raw, staticSeo('/news')))
    console.log('injected SEO/JSON-LD -> dist/news.html')
  }

  if (ONLY) {
    console.log(`子集模式：${entries.length} 页渲染成功（未写 manifest、未清理其它页面）`)
  } else {
    const produced = new Set(entries.map((e) => e.file))
    const removed = existsSync(OUT_DIR)
      ? readdirSync(OUT_DIR).filter((f) => /^(story|event)-.+\.html$/.test(f) && !produced.has(f)).length
      : 0
    writeFileSync(WORK_MANIFEST, JSON.stringify({
      schemaVersion: 2,
      source: 'scripts/prerender-pages.mjs',
      generatedAt: new Date().toISOString(),
      outDir: OUT_DIR,
      siteOrigin: data.siteOrigin,
      dataSource: {
        dbPath: data.dbPath,
        today: data.today,
        eventWindow: data.eventWindow,
        staticPages: PAGES.length,
        storyCount: data.stories.length,
        eventCount: data.events.length,
        skipped: data.skipped,
      },
      pages: entries,
      failures,
      optionalFailures,
      removedStale: removed,
      durationMs: Date.now() - t0All,
    }, null, 2) + '\n')

    // 全部必需页和清单就绪后才切换；任一步失败都恢复旧目录，不留下半套正式产物。
    rmSync(PREVIOUS_DIR, { recursive: true, force: true })
    const hadPrevious = existsSync(OUT_DIR)
    if (hadPrevious) renameSync(OUT_DIR, PREVIOUS_DIR)
    try {
      renameSync(STAGE_DIR, OUT_DIR)
    } catch (error) {
      if (hadPrevious && !existsSync(OUT_DIR)) renameSync(PREVIOUS_DIR, OUT_DIR)
      throw error
    }
    rmSync(PREVIOUS_DIR, { recursive: true, force: true })
    console.log(`manifest -> ${MANIFEST}（${entries.length} 页成功 / ${optionalFailures.length} 页可选页跳过 / 清理 ${removed} 个陈旧产物 / 总耗时 ${((Date.now() - t0All) / 1000).toFixed(1)}s）`)
    if (data.skipped.length) console.log(`  ⚠ 跳过 ${data.skipped.length} 个 id（详见 manifest.dataSource.skipped）`)
  }
} finally {
  await browser.close()
  await previewServer.close()
  rmSync(PROFILE, { recursive: true, force: true })
  if (!ONLY) rmSync(STAGE_DIR, { recursive: true, force: true })
}

