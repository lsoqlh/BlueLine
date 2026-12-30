#!/usr/bin/env node
// verify-ui 断言负控库（随 verify-ui 同批可跑）。
//
// 目的：证明 verify-ui 的关键断言**能红**——负控（目标缺席/扫描面塌陷/违规值）必红、
// 正控（合规样本）必绿。防止再次出现「看起来在跑、实则恒绿」的空转断言（今晨 childNodes
// 五处 + 本批 A1-A9 同型）。
//
// 规则：判定逻辑与提取表达式**从 scripts/verify-ui.mjs import 同一份**（judge* / scanColorText /
// CHIPS_EXTRACT_JS / SEL_*），绝不复制——复制品的负控通过不代表真断言能红（二次空转）。
//
// 两态取证：
//   · 纯函数段：合成输入（负控=空集/违规值，正控=合规值）——零浏览器，永远可跑；
//   · 真实页段：真页提取 → 内存 DOM 抹除 → 同一提取表达式复取 → 判定必须翻红（--live=0 跳过，
//     页面未启动时如实报 skip，不静默通过）。
//
// flaky 治本：真实页段五条臂原先各自 `sleep(4000/4500/6000/8000)` 判就绪
// 而就绪真门 = `GET /api/state`（实测 14,990,253B）水合 + React 提交，负载敏感（同一 URL 同一份
// 代码 0.8s ~ >5s 抖动）⇒ 失败项每轮轮换。现统一走共享 helper `scripts/lib/ready.mjs#waitForLiveReady`
// （水合已发生 ∧ 调用方 marker 成立，截止 generously）——**禁止再用固定 sleep 判就绪**。
// 记账：`live.ran` = 产出判定（含判红）；`live.skipped` = 未产出判定（夹具为空/环境不可用）并写明原因。
//
// 用法：node scripts/verify-ui-negctl.mjs [--live=0] [--ready-ms=30000] [--expand-ms=20000]
import puppeteer from 'puppeteer-core'
import { writeFileSync, mkdirSync, rmSync, existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
// 真实页就绪判据（共享 helper；语义与规则见该文件注释——marker 不得用被测表达式自身）
import { waitForLiveReady, observeStateHydration } from './lib/ready.mjs'
import {
  judgeTitle, judgeBrokenImages, judgeF14, judgeFeatured, judgeGroupCells,
  judgeBannedWords, judgeCrossRail, judgeAdjacency, judgeScanFaces, classifyRgbTriple,
  judgeM15Clipping, judgeM15Coverage, judgeM15ScanFloor, judgeM15Debt, judgeM15GateDeadline,
  judgeDesktopOnlyScope, judgeM15DesktopOnlyRoute, DESKTOP_ONLY_SCOPE,
  judgeC1aPercent, c1aExpectedPercent, C1A_FACES_JS, C1A_DISCLAIMER_SEL, judgeV2DetailRendered, V2_DETAIL_PANE_SEL,
  // 第二批-7：`/news` 判定的纯函数 —— 与 verify-ui 运行路径同一份实现
  judgeStreamVisible, judgeStreamSlots, judgeStreamBudget, judgeStreamReadability,
  judgeStreamProvenance, judgeStreamNoInline, STREAM_SLOTS,
  scanColorText, checkColorTokens, scanFace, __resetScanFacesForTest,
  CHIPS_EXTRACT_JS, SEL_FEATURED_CONTAINER, SEL_GROUP_CELLS, M15_SCAN_JS, ppPickFeatured,
  M15_COVERAGE_BASELINE, M15_COVERAGE_BASELINE_MACRO, M15_DARK_BASELINE, M15_SCAN_FLOOR_RATIO,
  m15Routes, macroM15Routes, macroOffFallback, m15CoverageBaseline,
} from './verify-ui.mjs'
// C1-a：真源与 verify-ui 同源同文件（同一份 LIMITS，不是复制品——负控里的 p 必须是真的那个旋钮）
import { LIMITS } from '../server/shared/limits.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BASE = 'http://localhost:3000'
const API = 'http://localhost:8787'
const CHROME = process.env.BL_UI_CHROME ?? (existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome') ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome')
const LIVE = !process.argv.includes('--live=0')

const cases = []
// 一条负控用例：负控必须红、正控必须绿（两者缺一即失败——只红不绿=断言过严，只绿不红=断言空转）
function negctl(name, negOk, posOk, detail) {
  cases.push({ name, ok: negOk === true && posOk === true, neg: negOk, pos: posOk, detail })
}

// ── 一、A1 标题 ────────────────────────────────────────────────────────────────
{
  const negEmpty = judgeTitle('', '/terminal/hk')            // 空 title
  const negBare = judgeTitle('Blue Line · 新闻历史 · 事件来源 · 可追溯', '/terminal/hk')    // 应设标题的路由停在裸壳
  const posSpecific = judgeTitle('汇丰控股（0005.HK）· Blue Line', '/terminal/hk')
  const posBareAllowed = judgeTitle('Blue Line', '/today')   // 已知不设页面级标题的路由
  negctl('A1 标题', !negEmpty.ok && !negBare.ok, posSpecific.ok && posBareAllowed.ok,
    `负控 空=${negEmpty.ok} 裸壳=${negBare.ok}（应均 false）· 正控 具体=${posSpecific.ok} 允许裸壳=${posBareAllowed.ok}`)
}

// ── 二、A5 坏图 ────────────────────────────────────────────────────────────────
{
  const negBroken = judgeBrokenImages(['http://x/a.png'], 2, '/')
  const negNoImg = judgeBrokenImages([], 0, '/markets')      // 预期有图的路由 0 图
  const posOk = judgeBrokenImages([], 2, '/')
  const posExempt = judgeBrokenImages([], 0, '/watchlist')   // 登记的无图页
  // 新登记的两条无图路由（源码无 img + 实测 img=0）——一并锁住登记意图
  const posExemptV2Markets = judgeBrokenImages([], 0, '/v2/markets')
  const posExemptV2Forecasts = judgeBrokenImages([], 0, '/v2/forecasts')
  negctl('A5 坏图', !negBroken.ok && !negNoImg.ok, posOk.ok && posExempt.ok && posExemptV2Markets.ok && posExemptV2Forecasts.ok,
    `负控 坏图=${negBroken.ok} 零图=${negNoImg.ok}（应均 false）· 正控 有图无坏=${posOk.ok} 豁免页=${posExempt.ok}`
    + ` 新登记 /v2/markets=${posExemptV2Markets.ok} /v2/forecasts=${posExemptV2Forecasts.ok}`)
}

// ── 二·B、`/news` 薄壳判据（第二批-7）──────────────────────────────
// 动机（反方 B5 / 主审复核）：这 6 条判据原先全内联在 checkNewsRiver 里、未导出，
// `verify-ui-negctl.mjs` 覆盖不到 ⇒ 判据恒绿也不构成证据。此处补负控（负控必红 + 正控必绿）。
const streamSlotsAll = (n) => Object.fromEntries(STREAM_SLOTS.map((s) => [s, n]))
{
  const posSlots = judgeStreamSlots({ clusters: 30, slotCounts: streamSlotsAll(30) })
  const negOneShort = judgeStreamSlots({ clusters: 30, slotCounts: { ...streamSlotsAll(30), dek: 29 } })
  const negEmpty = judgeStreamSlots({ clusters: 0, slotCounts: streamSlotsAll(0) })
  negctl('W1 流水五槽位', !negOneShort.ok && !negEmpty.ok, posSlots.ok,
    `负控 dek 少 1=${negOneShort.ok} 空 clusters=${negEmpty.ok}（应均 false）· 正控 五槽位各 30=${posSlots.ok}`)
}
{
  const pos = judgeStreamVisible({ clusters: 30 })
  const neg = judgeStreamVisible({ clusters: 5 })
  negctl('W2 爬虫可见条目', !neg.ok, pos.ok, `负控 5 条=${neg.ok}（应 false）· 正控 30 条=${pos.ok}`)
}
{
  const posN1 = judgeStreamBudget({ totalBytes: 89_681 })
  const negN1 = judgeStreamBudget({ totalBytes: 600_000 })
  const posReal = judgeStreamBudget({ totalBytes: 89_681, extraBytes: 147_968, real: true })
  const negReal = judgeStreamBudget({ totalBytes: 400_000, extraBytes: 147_968, real: true })
  negctl('W3 产物预算(N1/DS-P1b)', !negN1.ok && !negReal.ok, posN1.ok && posReal.ok,
    `负控 单口径 586KB=${negN1.ok} · 真实口径 535KB=${negReal.ok}（应均 false）· 正控 87.6KB=${posN1.ok} 真实 232KB=${posReal.ok}`)
}
{
  const good = judgeStreamReadability({ dekRatioMin: 1.7, dekClampMax: 2, minFontPx: 12, visibleClusters: 6 })
  const bad = judgeStreamReadability({ dekRatioMin: 1.5, dekClampMax: 0, minFontPx: 11, visibleClusters: 5 })
  negctl('W4 可读性与密度(DS-R1..R4)', !bad.r1.ok && !bad.r2.ok && !bad.r3.ok && !bad.r4.ok,
    good.r1.ok && good.r2.ok && good.r3.ok && good.r4.ok,
    `负控 行高1.5=${bad.r1.ok} clamp0=${bad.r2.ok} 字号11=${bad.r3.ok} 首屏5=${bad.r4.ok}（应均 false）· 正控 字号12=${good.r3.ok} · ${good.r1.ok}/${good.r2.ok}/${good.r3.ok}/${good.r4.ok}`)
}
{
  const pos = judgeStreamProvenance({ hasBlock: true, hasText: true })
  const neg = judgeStreamProvenance({ hasBlock: true, hasText: false })
  negctl('W5 口径注脚在 DOM', !neg.ok, pos.ok, `负控 有块无文案=${neg.ok}（应 false）· 正控=${pos.ok}`)
}
{
  const pos = judgeStreamNoInline({ inlineScripts: 0, inlineStyles: 0 })
  const neg = judgeStreamNoInline({ inlineScripts: 1, inlineStyles: 0 })
  negctl('W6 产物零内联', !neg.ok, pos.ok, `负控 1 个内联 script=${neg.ok}（应 false）· 正控=${pos.ok}`)
}

// ── 三、A2 F14 ticker 实体守卫 ────────────────────────────────────────────────
{
  const known = new Set(['BHP.AX'])
  const good = { tag: 'a', href: '/terminal/ax/stock/BHP.AX', text: 'BHP.AX', title: '' }
  const badEnt = { tag: 'a', href: '/terminal/ax/stock/ZZZ.AX', text: 'ZZZ.AX', title: '' }
  const badSpan = { tag: 'span', href: '', text: 'QQQ.AX', title: '' }
  const negEmpty = judgeF14([], true, known)                 // 有预测内容但 chip 扫描面为 0（原缺陷）
  const negUnknown = judgeF14([badEnt], true, known)         // 非实体 ticker 可点
  const negNoTitle = judgeF14([badSpan], true, known)        // 不可点 span 缺「档案待建」
  const posHasChip = judgeF14([good], true, known)
  const posEmptyFeed = judgeF14([], false, known)            // 无预测内容的空 feed——允许 0
  negctl('A2 F14 ticker 守卫', !negEmpty.ok && !negUnknown.ok && !negNoTitle.ok,
    posHasChip.ok && posEmptyFeed.ok,
    `负控 空扫描面=${negEmpty.ok} 非实体=${negUnknown.ok} 缺提示=${negNoTitle.ok}（应均 false）· 正控 合规=${posHasChip.ok} 空feed=${posEmptyFeed.ok}`)
}

// ── 四、A4 深度档案精选格 + A3 全参数格 ─────────────────────────────────────
{
  const cells = (n) => Array.from({ length: n }, (_, i) => ({ label: `p${i}`, val: 'v', href: 'https://x' }))
  const bare = [{ label: 'p', val: 'v', href: null }]
  // A4 精选格守卫 —— **曾停用，撤销停用并恢复（本块即恢复后状态）**。
  // 当时的停用理由是「收起态『精选』行已随 UI 改版移除（实测 feat=0）」；该理由被实测证伪：
  //   · 卡内确实已无「精选」二字，但容器仍在渲染：SVL.AX 2 格（储量·品位）、BHP.AX / RIO.AX 各 1 格；
  // 命中 0 的样本全是 `profile.projects=0`（按 整卡不渲染）= 合法空集，不是元素被移除
  //   · 「feat=0」的读数来源是**固定 `sleep(9000)` 判就绪**（复现：固定 sleep 1/3 轮读到 0，轮询 3/3 轮读到 2 格）。
  // 证据：历史记录,featured-selector-probe}.mjs 与
  // 判据纪律（原样保留）：DOM 精选格 0 必须由「期望也为空 **且** payload 无参数」共同解释。
  const negFeatEmpty = judgeFeatured([], [], 28)             // DOM 0 而 payload 有 28 参 → 塌陷
  const negFeatMismatch = judgeFeatured([], cells(2), 28)    // DOM 0 而期望 2 格 → 计数不符
  const posFeat = judgeFeatured(cells(2), cells(2), 28)      // 计数一致 → 绿
  const posFeatNa = judgeFeatured([], [], 0)                 // payload 本就无参 → 合法空
  negctl('A4 精选格守卫', !negFeatEmpty.ok && !negFeatMismatch.ok, posFeat.ok && posFeatNa.ok,
    `负控 空DOM有参=${negFeatEmpty.ok} 计数不符=${negFeatMismatch.ok}（应均 false）· 正控 匹配=${posFeat.ok} payload无参=${posFeatNa.ok}`)
  // A3：原 `length >= 0` 死守卫 + 空数组 every 恒真
  const negGroupEmpty = judgeGroupCells([], 28)
  const negGroupBare = judgeGroupCells(bare, 28)
  const posGroup = judgeGroupCells(cells(3), 28)
  negctl('A3 全参数格守卫', !negGroupEmpty.ok && !negGroupBare.ok, posGroup.ok,
    `负控 空DOM有参=${negGroupEmpty.ok} 裸值格=${negGroupBare.ok}（应均 false）· 正控 全锚=${posGroup.ok}`)
}

// ── 五、A6 黑话零命中 / A7 跨品类互斥 ────────────────────────────────────────
{
  const banned = ['价值池', '全序']
  const negHit = judgeBannedWords('本页含价值池字样', banned)
  const negEmpty = judgeBannedWords('', banned)              // 正文空 = 扫描面塌陷
  const posClean = judgeBannedWords('干净正文', banned)
  negctl('A6 黑话零命中', !negHit.ok && !negEmpty.ok, posClean.ok,
    `负控 命中=${negHit.ok} 空正文=${negEmpty.ok}（应均 false）· 正控 干净=${posClean.ok}`)
  const agri = ['stock-2714-hk']; const metal = ['stock-bhp-ax']
  const negCross = judgeCrossRail(new Set(agri), new Set(metal), agri, metal)   // 双向误挂
  const negEmptySets = judgeCrossRail(new Set(), new Set(), agri, metal)        // 两侧扫描面 0
  const posCross = judgeCrossRail(new Set(metal), new Set(agri), agri, metal)
  negctl('A7 跨品类互斥', !negCross.ok && !negEmptySets.ok, posCross.ok,
    `负控 误挂=${negCross.ok} 空扫描面=${negEmptySets.ok}（应均 false）· 正控 互斥=${posCross.ok}`)
}

// ── 六、L2 邻距解耦（原与 strength==='none' 耦合 + payload=null 恒绿）─────────
{
  const negPayloadNull = judgeAdjacency(null, [])                     // API 无响应——原实现恒绿
  const negAdjPresent = judgeAdjacency({ strength: 'strong' }, [{ ref: 'adj-1' }])
  const posNoAdj = judgeAdjacency({ strength: 'strong', channel: '白银传导' }, [])  // 他通道点亮不误红
  negctl('L2 邻距解耦', !negPayloadNull.ok && !negAdjPresent.ok, posNoAdj.ok,
    `负控 载荷null=${negPayloadNull.ok} 有adj=${negAdjPresent.ok}（应均 false）· 正控 他通道点亮=${posNoAdj.ok}`)
}

// ── 七、A8 白名单自我包含 + M9 中性 rgba ─────────────────────────────────────
{
  // M9 分类（设计约定）
  const m9neg = classifyRgbTriple(128, 128, 128) === 'strict'          // 中间灰阶不豁免
  const m9pos = classifyRgbTriple(0, 0, 0) === 'exempt' && classifyRgbTriple(255, 255, 255) === 'exempt'
  negctl('M9 中性 rgba 分类', m9neg, m9pos, `负控 中间灰阶=strict:${m9neg} · 正控 黑白豁免:${m9pos}`)
  // A8：白名单只从 tailwind.config.js 提取——index.css 里新造的 hex 必须仍被判违规
  const wl = new Set()
  for (const m of '#1A1A1A'.matchAll(/#[0-9a-fA-F]{6}\b/g)) wl.add(m[0].toUpperCase())
  const negSelfWl = scanColorText('src/index.css', ':root { --x: #FF00FF; }', wl)
  const negPalette = scanColorText('src/a.tsx', 'className="bg-red-500"', wl)
  const posToken = scanColorText('src/a.tsx', 'className="text-ink" /* #1A1A1A */', wl)
  const posM9 = scanColorText('src/a.tsx', 'shadow: rgba(0,0,0,0.15)', wl)
  negctl('A8 白名单解耦 + 色值扫描',
    negSelfWl.bad.length > 0 && negPalette.bad.length > 0,
    posToken.bad.length === 0 && posM9.bad.length === 0 && posM9.exemptM9 === 1,
    `负控 index.css新hex=${negSelfWl.bad.length} 默认色板=${negPalette.bad.length}（应 >0）· 正控 token=${posToken.bad.length} M9豁免=${posM9.exemptM9}`)
  // 端到端：checkColorTokens 指向临时仓库根——index.css 新造 hex 必须报违规
  const tmp = join('/tmp', `bl-negctl-${process.pid}`)
  try {
    mkdirSync(join(tmp, 'src'), { recursive: true })
    writeFileSync(join(tmp, 'tailwind.config.js'), 'export default { theme: { extend: { colors: { ink: "#1A1A1A" } } } }\n')
    writeFileSync(join(tmp, 'src/index.css'), ':root { --x: #FF00FF; }\n')
    writeFileSync(join(tmp, 'src/Bad.tsx'), 'export const A = () => <div className="text-[#FF00FF]" />\n')
    __resetScanFacesForTest()
    const neg = checkColorTokens(tmp)[0]
    writeFileSync(join(tmp, 'src/Bad.tsx'), 'export const A = () => <div className="text-ink" />\n')
    writeFileSync(join(tmp, 'src/index.css'), ':root { --x: #1A1A1A; }\n')
    __resetScanFacesForTest()
    const pos = checkColorTokens(tmp)[0]
    negctl('A8 端到端（checkColorTokens 临时根）', !neg.ok, pos.ok,
      `负控 index.css 新 hex → 断言红:${!neg.ok} · 正控 全 token → 绿:${pos.ok}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 八、扫描面健康元断言（item 4）────────────────────────────────────────────
{
  __resetScanFacesForTest()
  const negNoFace = judgeScanFaces()                          // 一个 face 都没注册
  __resetScanFacesForTest()
  scanFace('F-空转面', 0)
  const negDead = judgeScanFaces()                            // 有样本但全 0
  __resetScanFacesForTest()
  scanFace('F-正常面', 5)
  const pos = judgeScanFaces()
  negctl('扫描面健康元断言', !negNoFace.ok && !negDead.ok, pos.ok,
    `负控 零注册=${negNoFace.ok} 全0样本=${negDead.ok}（应均 false）· 正控 非空样本=${pos.ok}`)
}

// ── 八之二、M15 裁剪判定 + 覆盖度元断言（口径落位范式）────────
{
  const mk = (c3, s3, c12, s12, gate) => judgeM15Clipping({ clipped375: c3, scanned375: s3, clipped1280: c12, scanned1280: s12, gate })
  // 闸门开：有裁剪必红、零裁剪必绿；扫描面为 0 必红（空转守卫——半渲染态绝不当「零裁剪」放行）
  const negClipped = mk(3, 500, 0, 500, true)
  const negEmpty = mk(0, 0, 0, 500, true)
  const negClipped1280 = mk(0, 500, 2, 500, true)
  const posClean = mk(0, 500, 0, 500, true)
  negctl('M15 裁剪判定', !negClipped.ok && !negEmpty.ok && !negClipped1280.ok, posClean.ok,
    `负控 375裁剪=${negClipped.ok} 扫描面0=${negEmpty.ok} 1280裁剪=${negClipped1280.ok}（应均 false）· 正控 零裁剪=${posClean.ok}`)
  // 闸门关（report-only）：计数照报但不计失败（c3 必须原样带出——静默丢弃=掩盖）
  const ro = mk(1110, 2336, 0, 2357, false)
  negctl('M15 report-only 语义', ro.ok === true && ro.reportOnly === true && ro.c3 === 1110 && ro.c12 === 0,
    mk(0, 500, 0, 500, false).note === '零裁剪',
    `负控（应保持 ok 但带出计数）ok=${ro.ok} reportOnly=${ro.reportOnly} c3=${ro.c3} · 正控 零裁剪注记`)
  // 覆盖度元断言：覆盖跌破水位必红、暗角新增必红、版式债三件套缺失必红、正好水位必绿
  const darkOf = (n) => Array.from({ length: n }, (_, i) => ({ kind: 'not-yet-scanned', route: `/dark${i}` }))
  const cov = (n, d) => judgeM15Coverage(Array.from({ length: n }, (_, i) => `/p${i}`), [], d)
  const negCover = cov(M15_COVERAGE_BASELINE - 1, darkOf(M15_DARK_BASELINE))
  const negDark = cov(M15_COVERAGE_BASELINE, darkOf(M15_DARK_BASELINE + 1))
  const negDebtBare = judgeM15Coverage(Array.from({ length: M15_COVERAGE_BASELINE }, (_, i) => `/p${i}`), [], [...darkOf(M15_DARK_BASELINE), { kind: 'known-layout-debt', route: '/x' }])
  const negFailed = judgeM15Coverage(Array.from({ length: M15_COVERAGE_BASELINE }, (_, i) => `/p${i}`), [{ route: '/x', why: '渲染失败' }], darkOf(M15_DARK_BASELINE))
  const posCov = cov(M15_COVERAGE_BASELINE, darkOf(M15_DARK_BASELINE))
  const posDebt = judgeM15Coverage(Array.from({ length: M15_COVERAGE_BASELINE }, (_, i) => `/p${i}`), [], [...darkOf(M15_DARK_BASELINE), { kind: 'known-layout-debt', route: '/y', ticket: 't', release: 'r', until: '2026-09-30' }])
  negctl('M15 覆盖度元断言', !negCover.ok && !negDark.ok && !negDebtBare.ok && negFailed.ok,
    posCov.ok && posDebt.ok,
    `负控 覆盖少1=${negCover.ok} 暗角多1=${negDark.ok} 版式债缺三件套=${negDebtBare.ok}（应均 false）· 边界 本次未覆盖页不判失败（如实列名）=${negFailed.ok} · 正控 正好水位=${posCov.ok} 版式债三件套齐=${posDebt.ok}`)
  // 叶数自检（判定：低于基线比例 → 判失败，宁可假红不可假绿）——用前端实测的假绿数 627/726 做负控
  const negFloor = judgeM15ScanFloor(627, Math.round(726 * M15_SCAN_FLOOR_RATIO), 726)
  const posFloor = judgeM15ScanFloor(726, Math.round(726 * M15_SCAN_FLOOR_RATIO), 726)
  const negFloorZero = judgeM15ScanFloor(0, 100, 100)
  negctl('M15 叶数自检（假绿案 627/726）', !negFloor.ok && !negFloorZero.ok, posFloor.ok,
    `负控 半渲染 627 < 水位 ${Math.round(726 * M15_SCAN_FLOOR_RATIO)} → ok:${negFloor.ok}（应 false）· 扫描面 0 → ok:${negFloorZero.ok}（应 false）· 正控 良态 726 → ok:${posFloor.ok}`)
  // 版式债：预算冻结（超预算=新缺陷必红）+ 到期强制 + 三件套缺失必红
  const debtOk = { kind: 'known-layout-debt', budget375: 4, budget1280: 0, ticket: 't', release: 'r', until: '2026-09-30' }
  const now = Date.parse('2026-09-13T12:00:00')
  const negDebtOver = judgeM15Debt({ clipped375: 5, clipped1280: 0, debt: debtOk, now })
  const negDebtOver12 = judgeM15Debt({ clipped375: 4, clipped1280: 1, debt: debtOk, now })
  const negDebtNoTicket = judgeM15Debt({ clipped375: 4, clipped1280: 0, debt: { ...debtOk, ticket: '' }, now })
  const negDebtExpired = judgeM15Debt({ clipped375: 4, clipped1280: 0, debt: debtOk, now: Date.parse('2026-10-01T12:00:00') })
  const posDebtShrunk = judgeM15Debt({ clipped375: 2, clipped1280: 0, debt: debtOk, now })
  negctl('M15 版式债（预算冻结 + 到期 + 三件套）',
    !negDebtOver.ok && !negDebtOver12.ok && !negDebtNoTicket.ok && !negDebtExpired.ok,
    posDebtShrunk.ok,
    `负控 超预算375=${negDebtOver.ok} 超预算1280=${negDebtOver12.ok} 缺ticket=${negDebtNoTicket.ok} 已到期=${negDebtExpired.ok}（应均 false）· 正控 债收缩=绿:${posDebtShrunk.ok}`)
  // 闸门到期强制
  const negGate = judgeM15GateDeadline(false, '2026-09-20', Date.parse('2026-09-25T12:00:00'))
  const posGate = judgeM15GateDeadline(true, '2026-09-20', Date.parse('2026-09-25T12:00:00'))
  const posGateWait = judgeM15GateDeadline(false, '2026-09-20', Date.parse('2026-09-13T12:00:00'))
  negctl('M15 闸门到期强制', !negGate.ok, posGate.ok && posGateWait.ok,
    `负控 report-only 过期未开闸 → ok:${negGate.ok}（应 false）· 正控 已开闸=${posGate.ok} 期内未到期=${posGateWait.ok}`)
}

// ── 八之二之一、M15 形态双水位（T5）──────────────────────────────
// 要证明的是「macro 适配 ≠ 放宽」：① macro/full 两套水位**互不替代**；
// ② macro 水位仍保留「只增不减」语义（少 1 页必红、正好水位必绿）——不是把水位当摆设；
// ③ macro 路由表条数 ≡ macro 水位，且表内**不含**任何软下线路由（否则又是测量对象错位）；
// ④ full 路由表条数仍 = 16（macro 适配没有动 full 表）。
{
  const stockState = { stories: [{ id: 'stock-x', kind: 'stock', tickers: ['0661.HK'] }] }
  const fullRoutes = m15Routes(stockState, 'ev-1')
  const macroRoutes = macroM15Routes(stockState, 'ev-1')
  const macroOffInMacro = macroRoutes.filter((r) => macroOffFallback(r.route))
  // 覆盖度判定（新建的正式 judge 路径，不复制）：macro 水位少 1 必红、正好必绿
  const dark = Array.from({ length: M15_DARK_BASELINE }, (_, i) => ({ kind: 'not-yet-scanned', route: `/dark${i}` }))
  const covWith = (n, baseline) => judgeM15Coverage(Array.from({ length: n }, (_, i) => `/m${i}`), [], dark, [], baseline)
  const negMacroBelow = covWith(M15_COVERAGE_BASELINE_MACRO - 1, M15_COVERAGE_BASELINE_MACRO)
  const posMacroExactly = covWith(M15_COVERAGE_BASELINE_MACRO, M15_COVERAGE_BASELINE_MACRO)
  // 同一覆盖数在两套水位下语义不同：macro 水位下正好、full 水位下必然跌破（证明不是同一套数）
  const macroCountUnderFull = covWith(M15_COVERAGE_BASELINE_MACRO, M15_COVERAGE_BASELINE)
  const baselineSwitch = m15CoverageBaseline(true) === M15_COVERAGE_BASELINE_MACRO && m15CoverageBaseline(false) === M15_COVERAGE_BASELINE
  // 软下线路由识别（闭集测试）：命中项必须是 macro 下线语义，macro 安全路由必须不命中
  const offHits = ['/terminal/hk', '/terminal', '/terminal/hk/stock/0661.HK', '/markets', '/watchlist', '/portfolio/virtual', '/v2', '/v2/markets', '/v2/terminal/hk', '/v2/forecasts', '/stock/xyz']
    .map((r) => macroOffFallback(r))
  const offSafe = ['/', '/today', '/forecast', '/about', '/map', '/story/commodity-SPOT-SB', `/event/ev-1`, '/not-found-xyz'].map((r) => macroOffFallback(r))
  const negAll = !negMacroBelow.ok && !macroCountUnderFull.ok && baselineSwitch
    && offHits.every(Boolean) && offSafe.every((x) => x === '')
    && macroOffInMacro.length === 0 && fullRoutes.length === 16
    && macroRoutes.length === M15_COVERAGE_BASELINE_MACRO
  negctl('M15 形态双水位（macro 适配≠放宽）',
    negAll,
    posMacroExactly.ok,
    `负控 macro少1页=${negMacroBelow.ok}（应 false）· macro数按full水位判=${macroCountUnderFull.ok}（应 false）· 水位切换=${baselineSwitch} · 软下线命中=${offHits.filter(Boolean).length}/${offHits.length} · macro安全路由误判=${offSafe.filter(Boolean).length}（应 0）· macro表含软下线=${macroOffInMacro.length}（应 0）· 路由条数 full=${fullRoutes.length}（应 16）/ macro=${macroRoutes.length}（应 ${M15_COVERAGE_BASELINE_MACRO}）· 正控 正好${M15_COVERAGE_BASELINE_MACRO}页=${posMacroExactly.ok}`)
}

// ── 八之二之二、v2 终端「桌面专属」范围声明（约定）──────────────────────
// 这一块要证明的是「**声明不是放宽**」：豁免面必须闭集（只许 375 裁切）、桌面档一条不放、
// 且「桌面专属」本身必须可红（提示块丢失/不可见/无 /news 去向 → 判红）。
// 负控逐项把这几条**故意弄坏**，正控把 375（提示在场）与 1280（提示不渲染）两边都对上。
{
  const sc = DESKTOP_ONLY_SCOPE
  const colsOf = (ws) => ws.map((w, i) => ({ tag: `c${i}`, w, h: 600 }))
  const wide = colsOf([100, 220, 480.5, 479.5])
  const narrow = colsOf([100, 220, 28, 27])
  const noticeOn = { present: true, rendered: true, display: 'block', text: '本页为桌面终端视图（四栏）。手机请用 快讯 或 专题页。', anchors: [{ href: '/news', text: '快讯' }, { href: '/story/stock-0005-hk', text: '专题页' }] }
  const noticeOff = { present: true, rendered: false, display: 'none', text: '本页为桌面终端视图（四栏）。手机请用 快讯。', anchors: [{ href: '/news', text: '快讯' }] }
  const pos375 = judgeDesktopOnlyScope({ scope: sc, width: 375, notice: noticeOn, columns: narrow })
  const pos1023 = judgeDesktopOnlyScope({ scope: sc, width: 1023, notice: noticeOn, columns: narrow })
  const pos1280 = judgeDesktopOnlyScope({ scope: sc, width: 1280, notice: noticeOff, columns: wide })
  const negMissing = judgeDesktopOnlyScope({ scope: sc, width: 375, notice: { present: false, rendered: false, text: '' }, columns: narrow })
  const negHidden375 = judgeDesktopOnlyScope({ scope: sc, width: 375, notice: noticeOff, columns: narrow })
  const negNoLink = judgeDesktopOnlyScope({ scope: sc, width: 375, notice: { ...noticeOn, anchors: [{ href: '/today', text: '今日' }, { href: '/story/x', text: '专题' }] }, columns: narrow })
  const negNoWord = judgeDesktopOnlyScope({ scope: sc, width: 375, notice: { ...noticeOn, text: '四栏视图，手机请用快讯。' }, columns: narrow })
  const negThreeCols = judgeDesktopOnlyScope({ scope: sc, width: 375, notice: noticeOn, columns: colsOf([100, 220, 55]) })
  const negZeroCol = judgeDesktopOnlyScope({ scope: sc, width: 375, notice: noticeOn, columns: colsOf([100, 220, 0, 55]) })
  const negLeak1280 = judgeDesktopOnlyScope({ scope: sc, width: 1280, notice: noticeOn, columns: wide })
  const negNoRef = judgeDesktopOnlyScope({ scope: { ...sc, decisionRef: '' }, width: 375, notice: noticeOn, columns: narrow })
  const negExemptLeak = judgeDesktopOnlyScope({ scope: { ...sc, exempt: ['clipping375', 'clipping1280'] }, width: 375, notice: noticeOn, columns: narrow })
  negctl('v2 桌面专属（范围声明：豁免面闭集 + 提示可红 + 桌面零差异）',
    !negMissing.ok && !negHidden375.ok && !negNoLink.ok && !negNoWord.ok && !negThreeCols.ok
      && !negZeroCol.ok && !negLeak1280.ok && !negNoRef.ok && !negExemptLeak.ok,
    pos375.ok && pos1023.ok && pos1280.ok,
    `负控 无提示=${negMissing.ok} 提示不可见=${negHidden375.ok} 无/news=${negNoLink.ok} 未说桌面=${negNoWord.ok} 三栏=${negThreeCols.ok} 零宽列=${negZeroCol.ok} 1280泄漏=${negLeak1280.ok} 缺依据=${negNoRef.ok} 豁免面越界=${negExemptLeak.ok}（应均 false）· 正控 375=${pos375.ok} 1023=${pos1023.ok} 1280=${pos1280.ok}`)
  // 路由级：375 裁切豁免但叶数必须够、1280 裁切一天不放
  const rPos = judgeM15DesktopOnlyRoute({ clipped375: 6, scanned375: 957, clipped1280: 0, scanned1280: 1066, floor: 653, scope: sc })
  const rNeg12 = judgeM15DesktopOnlyRoute({ clipped375: 6, scanned375: 957, clipped1280: 1, scanned1280: 1066, floor: 653, scope: sc })
  const rNegFloor375 = judgeM15DesktopOnlyRoute({ clipped375: 6, scanned375: 600, clipped1280: 0, scanned1280: 1066, floor: 653, scope: sc })
  const rNegFloor1280 = judgeM15DesktopOnlyRoute({ clipped375: 6, scanned375: 957, clipped1280: 0, scanned1280: 400, floor: 653, scope: sc })
  const rNegNoRef = judgeM15DesktopOnlyRoute({ clipped375: 6, scanned375: 957, clipped1280: 0, scanned1280: 1066, floor: 653, scope: { ...sc, declaredAt: '' } })
  negctl('M15 桌面专属路由判定（1280 不放宽 + 豁免仍需叶数）',
    !rNeg12.ok && !rNegFloor375.ok && !rNegFloor1280.ok && !rNegNoRef.ok, rPos.ok && rPos.exempt === true && rPos.c3 === 6,
    `负控 1280裁1=${rNeg12.ok} 375叶600=${rNegFloor375.ok} 1280叶400=${rNegFloor1280.ok} 缺判定日期=${rNegNoRef.ok}（应均 false）· 正控 375裁6豁免且绿=${rPos.ok}（c3=${rPos.c3} c12=${rPos.c12}）`)
  // 读数表达式不在此另设负控：verify-ui 的 PAGE_EXPR_CONSTANTS 已在**加载期**对
  // DESKTOP_SCOPE_JS 做类型/长度/哨兵自检（截断即 throw），复制一份到这里只会变成第二个真源。
}

// ── 八之三、C1-a 闸配置派生数字（数值真源；C1-a）──────────────────
// 负控 = 要求的「**故意把 LIMITS.portfolio.candidatePercentile 改成 0.5 而文案不动**」
// 判定吃的是**旋钮值**与**渲染出的数字**两个独立输入——把 p 换成 0.5 而 faces 里的 28% 不动，
// 必须变红。正控把两边对齐 → 必绿。另加两组空转负控（载体缺失 / 数字缺席）与浮点正控
// （1 − 0.72 = 28.000000000000004 必须被 round 吸收，不得因浮点尾巴假红）。
{
  const foldFaces = (nums, folds = 1) => ({
    residence: [], reach: nums, folds: Array.from({ length: folds }, () => ({ summary: '口径说明', open: false, numbers: nums })),
    titleHits: [], titleScanned: 30, disclaimerCount: 1,
  })
  const titleFaces = (nums) => ({
    residence: [], reach: [], folds: [], titleHits: [{ tag: 'SPAN', numbers: nums, title: `A 主盘 = 当日方向概率排名前 ${nums[0]}% 的看涨信号` }],
    titleScanned: 30, disclaimerCount: 0,
  })
  // ① 负控：旋钮 0.5、文案仍 28%
  const negKnobFold = judgeC1aPercent({ faces: foldFaces([28]), p: 0.5, carrier: 'fold' })
  const negKnobTitle = judgeC1aPercent({ faces: titleFaces([28]), p: 0.5, carrier: 'title' })
  // ② 空转负控：判定面没有「排名前 N%」→ 判失败（不是「没有即通过」）
  const negEmptyFold = judgeC1aPercent({ faces: foldFaces([]), p: 0.72, carrier: 'fold' })
  const negEmptyTitle = judgeC1aPercent({ faces: { ...titleFaces([]), titleHits: [], titleScanned: 0 }, p: 0.72, carrier: 'title' })
  // ③ 载体缺失负控：免责声明容器不在 / 折叠不合格（F1 入口不自证 → 不入可达面）
  const negNoCarrier = judgeC1aPercent({ faces: { ...foldFaces([28]), disclaimerCount: 0, folds: [], reach: [] }, p: 0.72, carrier: 'fold' })
  // ④ 部分失配负控：可见面 28 而 title 面 30（两句文案各写一份 → 逐个都要查）
  const negPartlyStale = judgeC1aPercent({ faces: titleFaces([50]), p: 0.72, carrier: 'title' })
  // 正控：真源 0.72 → 期望 28（含浮点尾巴 case：p=0.72 的 1−p 实测 28.000000000000004）
  const posFold = judgeC1aPercent({ faces: foldFaces([28]), p: 0.72, carrier: 'fold' })
  const posTitle = judgeC1aPercent({ faces: titleFaces([28]), p: 0.72, carrier: 'title' })
  negctl('C1-a 闸派生数字（旋钮 0.5 而文案 28%）',
    !negKnobFold.ok && !negKnobTitle.ok && !negEmptyFold.ok && !negEmptyTitle.ok && !negNoCarrier.ok && !negPartlyStale.ok,
    posFold.ok && posTitle.ok,
    `负控 旋钮0.5/文案28 可见面=${negKnobFold.ok} title面=${negKnobTitle.ok}（应均 false）· 空转 可见面=${negEmptyFold.ok} title面=${negEmptyTitle.ok}（应均 false）`
    + ` · 载体缺失=${negNoCarrier.ok}（应 false）· 数字失配=${negPartlyStale.ok}（应 false）· 正控 p=0.72→期望 ${c1aExpectedPercent(0.72)}：可见面=${posFold.ok} title面=${posTitle.ok}`
    + `（浮点 1−0.72=${1 - 0.72} 已被 round 吸收）`)
  // 前置判定（v2 路由「详情已渲染」）：负控三型 + 正控一型
  const negNoDetail = judgeV2DetailRendered({ route: '/v2/terminal/hk', labels: [], title: 'hk · Blue Line', category: 'hk' })
  const negPlaceholder = judgeV2DetailRendered({ route: '/v2/terminal/hk', labels: ['概览'], title: 'hk · Blue Line', category: 'hk' })
  const negTitleFallback = judgeV2DetailRendered({ route: '/v2/terminal/hk', labels: ['0005.HK 概览'], title: 'hk · Blue Line', category: 'hk' })
  const posDetail = judgeV2DetailRendered({ route: '/v2/terminal/hk', labels: ['0005.HK 概览'], title: '汇丰控股（0005.HK）· Blue Line', category: 'hk' })
  negctl('P2 v2 375 详情已渲染前置',
    !negNoDetail.ok && !negPlaceholder.ok && !negTitleFallback.ok,
    posDetail.ok,
    `负控 详情列缺席=${negNoDetail.ok} 标签无票名=${negPlaceholder.ok} title 回落「hk · Blue Line」=${negTitleFallback.ok}（应均 false）· 正控 详情在场=${posDetail.ok}`)
}

// ── 九、真实页两态（提取表达式与 verify-ui 同一份；--live=0 跳过）────────────
// 治本（本段五条臂）：就绪判定**统一**走 `scripts/lib/ready.mjs#waitForLiveReady`
// 语义 = 「`/api/state` 水合已发生（宿主侧可观测量）∧ 调用方 marker 成立」，截止 generously（默认 30s）。
// 原先五条臂各自 `sleep(4000/4500/6000/8000)` + 内联轮询 —— 根因是真实页就绪挂在 15MB
// `/api/state` 水合 + React 提交上，**实测同一 URL 同一份代码 0.8s ~ >5s 抖动**
// （读数见 历史记录），固定 sleep 必然 flaky。
//
// 三条纪律（本段改动的边界，别越）：
//   ① 就绪 marker **不得**用被测表达式自身（否则选择器一漂移就变成"没就绪→跳过"，判据自我豁免）；
//   ② 就绪超时**不是跳过**：页面在该截止内没渲染出来 ⇒ 判红并带出读数（`liveReadyFail`）；
//   ③ 只有**夹具本身为空**（水合完成后数据确实没有）才跳过，且必须写在 `live.notes` 里——
//      「跳过不等于通过」；判据门限一律不动（既不放宽也不在本次里加严）。
//
// 记账口径：`live.ran` = 真的产出了判定（含判红）；`live.skipped` = 未产出判定（夹具为空 /
// 环境不可用：浏览器启动失败、导航异常），一律写明原因。
const live = { ran: 0, skipped: 0, notes: [] }
if (LIVE) {
  const argNum = (n, d) => {
    const a = process.argv.find((x) => x.startsWith(`--${n}=`))
    const v = a ? Number(a.slice(n.length + 3)) : NaN
    return Number.isFinite(v) && v > 0 ? v : d
  }
  const READY_MS = argNum('ready-ms', 30_000)   // 页面就绪截止（水合受负载影响，给足）
  const EXPAND_MS = argNum('expand-ms', 20_000) // 展开态夹具轮询截止
  // `/v2/terminal/hk` 专用截止：实测详情列冷 profile 空载 18.2s 才首现（该路由 ~100 个
  // /api/stock/logo 等请求），30s 在负载下不够 ⇒ 单独给 60s（就绪早到就早退，截止宽不花钱）。
  const P2_MS = argNum('p2-ms', 60_000)
  // 每轮一个**全新 profile**：原固定 `/tmp/bl-negctl-profile` 会跨轮残留
  // `blueline:ia-open:v1` 折叠记忆（探针实测第二轮深档卡未点已展开、groupCells=21）——
  // 那是「同一份代码不同轮次结果不同」的独立污染源，与就绪轮询一并治掉。
  const PROFILE = mkdtempSync(join(tmpdir(), 'bl-negctl-profile-'))
  let browser = null
  try {
    browser = await puppeteer.launch({
      executablePath: CHROME, headless: true, userDataDir: PROFILE,
      args: ['--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check'],
    })
    // 每臂独立 tab + 独立 `/api/state` 水合观测器（宿主侧事实，页面内表达不出来）
    const liveTab = async (w, h) => {
      const p = await browser.newPage()
      await p.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: false })
      return { p, hyd: observeStateHydration(p) }
    }
    const livePass = (name, negOk, posOk, detail) => { negctl(name, negOk, posOk, detail); live.ran++ }
    const liveSkip = (why) => { live.skipped++; live.notes.push(why) }
    // 就绪超时 = 页面级失败（**不是**跳过）：判红并把就绪读数带出去，供定位是载荷慢还是渲染坏
    const liveReadyFail = (name, label, r, extra = '') => {
      negctl(name, false, false,
        `就绪超时 ${r.elapsedMs}ms（${label}：${r.reason}，轮询 ${r.polls} 次，${r.hydration ?? '未挂水合观测'}${extra}）`
        + `——页面在该截止内未渲染：页面级失败，不是夹具空（跳过不等于通过的反面同样成立）`
        + (r.lastError ? `；lastError=${r.lastError}` : ''))
      live.ran++
    }
    // 实体集（与 verify-ui knownTickers 同口径：kind=stock + core 市场后缀）
    let knownTickers = new Set()
    try {
      const st = await (await fetch(API + '/api/state', { signal: AbortSignal.timeout(60_000) })).json()
      for (const s of st.stories ?? []) {
        if (s.kind !== 'stock') continue
        for (const t of s.tickers ?? []) {
          const u = String(t).toUpperCase()
          if (/\.(HK|AX|SS|SZ)$/.test(u)) knownTickers.add(u)
        }
      }
    } catch { /* 无 API 时实体集为空——F14 正控会红，如实报 */ }
    // 档案载荷期望（只读 GET，零 LLM/零写）：用来把「夹具空」与「选择器塌陷」分开——
    // 两者都不许读成通过，但性质不同，必须在报告里分得清。
    const profileExpect = async (ticker) => {
      try {
        const r = await fetch(`${API}/api/stock/project-profile?ticker=${encodeURIComponent(ticker)}`, { signal: AbortSignal.timeout(20_000) })
        if (!r.ok) return { ok: false, why: `HTTP ${r.status}` }
        const p = await r.json()
        const projects = p.projects ?? []
        // 主项目口径与 verify-ui:2711 逐字同口径：params_total 最大；平手 project_id 升序
        const main = projects.length
          ? projects.slice(1).reduce((b, x) => ((Number(x.params_total ?? 0) > Number(b.params_total ?? 0))
            || (Number(x.params_total ?? 0) === Number(b.params_total ?? 0) && String(x.project_id) < String(b.project_id)) ? x : b), projects[0])
          : null
        const allParams = main?.params ?? []
        return {
          ok: true, projects: projects.length,
          paramsTotal: projects.reduce((m, x) => Math.max(m, Number(x.params_total ?? 0)), 0),
          paramsN: allParams.length,
          // 精选挑选规则**从 verify-ui import 同一份**（ppPickFeatured），不复制
          featExpectN: ppPickFeatured(allParams).length,
        }
      } catch (e) { return { ok: false, why: String(e?.message ?? e).slice(0, 60) } }
    }
    const expectStr = (e) => (e.ok
      ? `载荷 projects=${e.projects} · params_total=${e.paramsTotal} · 主项目参数 ${e.paramsN} · 精选期望 ${e.featExpectN} 格`
      : `载荷查询失败（${e.why}）`)

    // 9.1 F14：真页 chip 两态
    {
      const ARM = '真实页·F14 chip 抹除两态'
      let tab = null
      try {
        const t = await liveTab(1280, 800); tab = t.p
        await tab.goto(BASE + '/today', { waitUntil: 'domcontentloaded', timeout: 30_000 })
        // 就绪 marker **不含 chips**（纪律①）：新今日页「AI 预测区已渲染标题卡 **或** 明示空态」
        const FEED_JS = `(() => {
          const hero = document.querySelector('section[aria-label="今日主预测"]')
          const t = document.body.innerText || ''
          return {
            heroPresent: !!hero,
            predCards: hero ? hero.querySelectorAll('[data-prediction-title]').length : 0,
            emptyText: !!hero && (hero.innerText || '').includes('目前没有待验证的 AI 预测'),
            bodyLen: t.trim().length,
          }
        })()`
        const ready = await waitForLiveReady(tab, {
          hydration: t.hyd, label: 'F14/today', timeoutMs: READY_MS,
          markers: [{ id: 'today-ai-predictions', expr: FEED_JS, ok: (v) => v && (v.predCards > 0 || v.emptyText) }],
        })
        const feed = ready.values['today-ai-predictions'] ?? {}
        // 新结构的预测区始终挂载（无 pending 时显示空态），能否判 F14 只看是否真有预测标题卡。
        const feedHasPred = (feed.predCards ?? 0) > 0
        if (!ready.ready) {
          liveReadyFail(ARM, '预测区就绪', ready,
            `；predCards=${feed.predCards ?? '-'} hero=${feed.heroPresent ?? '-'} 空态文案=${feed.emptyText ?? '-'} bodyLen=${feed.bodyLen ?? '-'}`)
        } else if (!feedHasPred) {
          liveSkip(`F14 真实页段跳过：就绪 ${ready.elapsedMs}ms（${t.hyd.stat()}）后今日无预测内容`
            + `（predCards=${feed.predCards} hero=${feed.heroPresent} 空态文案在场）——夹具为空，跳过不等于通过`)
        } else {
          const posChips = await tab.evaluate(CHIPS_EXTRACT_JS)
          if (!posChips.length) {
            liveSkip(`F14 真实页段跳过：就绪 ${ready.elapsedMs}ms（${t.hyd.stat()}）后预测区有卡但无 ticker chip`
              + '（可读性改造后 macro 预测卡不渲染 ticker；data 面也可能无 ticker）——合法空集，不算通过')
          } else {
          const posJudge = judgeF14(posChips, true, knownTickers)
          const negChips = await tab.evaluate(`(() => {
            for (const el of document.querySelectorAll('section[aria-label="今日主预测"] a[href^="/terminal/"], section[aria-label="今日主预测"] a[href^="/stock/"], section[aria-label="今日主预测"] [data-ticker-no-entity]')) {
              if (el.tagName === 'A') el.removeAttribute('href')
              else el.removeAttribute('data-ticker-no-entity')
            }
            return ${CHIPS_EXTRACT_JS}
          })()`)
          const negJudge = judgeF14(negChips, true, knownTickers)
          // 负控加**变异守卫**：抹除前必须真有 chip 可抹——chips=0 时「抹除后为空」是空转红，不算证据
          livePass(ARM, !negJudge.ok && posChips.length > 0, posJudge.ok,
            `就绪 ${ready.elapsedMs}ms（${t.hyd.stat()}）· 正控 chip=${posChips.length} → ok:${posJudge.ok}`
            + ` · 负控 抹除后 chip=${negChips.length} → ok:${negJudge.ok}（应 false；变异守卫 ${posChips.length > 0 ? `通过（可抹 ${posChips.length} 个）` : '未通过——无可抹对象，负控空转'}）`)
          }
        }
      } catch (e) { liveSkip(`F14 真实页段跳过（浏览器/导航异常）：${String(e?.message ?? e).slice(0, 90)}`) }
      finally { try { await tab?.close() } catch { /* 已关 */ } }
    }

    // 9.2 深度档案：**两相位**——① 收起态「精选格」（2 参行）② 展开态「全参数格」，各自两态（抹除必红）。
    // ⚠ 相位① 必须在展开前测：展开后头行换成项目选择条，精选容器即消失（旧臂注释里已记过这一点）。
    // 记账：相位① 曾在 以「精选行随 UI 改版移除、选择器命中 0」为由停用
    // **该依据已被实测证伪**（容器仍在：SVL.AX 2 格 / BHP.AX·RIO.AX 各 1 格；命中 0 的样本全是
    // `profile.projects=0` ⇒ 按 整卡不渲染）⇒ 依运行环境指令恢复两相位。见本文件 A4 处注释。
    {
      const ARM = '真实页·精选格/全参数格 抹除两态'
      const TICKER = 'SVL.AX'
      let tab = null
      try {
        // 先取载荷期望（只读 GET，零 LLM/零写）：① 空盒短路（projects=0 ⇒ 整卡不渲染 = 夹具空）
        // ② 给相位① 提供**同一份**精选挑选规则的结果（`ppPickFeatured` 从 verify-ui import，不复制）
        const expect = await profileExpect(TICKER)
        const CARD_STATE_JS = `(() => {
          const card = document.querySelector('section[aria-label="深度档案"]')
          const b = card ? card.querySelector('button') : null
          return { card: card ? 1 : 0, chars: card ? (card.innerText || '').length : 0, btnDisabled: b ? !!b.disabled : null }
        })()`
        const FEAT_COUNT_JS = `(() => {
          const card = document.querySelector('section[aria-label="深度档案"]')
          if (!card) return -1
          return [...card.querySelectorAll(${JSON.stringify(SEL_FEATURED_CONTAINER)})].reduce((n, c) => n + c.querySelectorAll(':scope > div').length, 0)
        })()`
        // 抹除用「改类名使选择器失配」而非删节点/innerHTML=''——后者破坏 React 子节点记账（实测整卡卸载）
        const FEAT_ERASE_JS = `(() => {
          const card = document.querySelector('section[aria-label="深度档案"]')
          if (!card) return { erased: 0, after: -1 }
          const nodes = [...card.querySelectorAll(${JSON.stringify(SEL_FEATURED_CONTAINER)})]
          for (const n of nodes) n.className = 'feat-renamed'
          const after = [...card.querySelectorAll(${JSON.stringify(SEL_FEATURED_CONTAINER)})].reduce((k, c) => k + c.querySelectorAll(':scope > div').length, 0)
          return { erased: nodes.length, after }
        })()`
        const BTN_JS = `(() => {
          const b = document.querySelector('section[aria-label="深度档案"] button')
          return { present: !!b, disabled: b ? !!b.disabled : null, expanded: b ? b.getAttribute('aria-expanded') : null }
        })()`
        const CLICK_JS = `(() => {
          const card = document.querySelector('section[aria-label="深度档案"]')
          const btn = card ? card.querySelector('button') : null
          if (btn && !btn.disabled && btn.getAttribute('aria-expanded') !== 'true') btn.click()
          return true
        })()`
        // 轮询时自愈补点（按钮已可用且仍未展开 → 再点一次；防 React 重渲染把首次点击吃掉）
        const CELLS_CLICK_JS = `(() => {
          const card = document.querySelector('section[aria-label="深度档案"]')
          if (!card) return -1
          const n = card.querySelectorAll(${JSON.stringify(SEL_GROUP_CELLS)}).length
          if (n > 0) return n
          const b = card.querySelector('button')
          if (b && !b.disabled && b.getAttribute('aria-expanded') !== 'true') b.click()
          return 0
        })()`
        if (expect.ok && expect.projects === 0) {
          // 唯一被授权跳过的情况（设计：无 project 行整卡不渲染）
          liveSkip(`精选格/全参数格真实页段跳过：${TICKER} ${expectStr(expect)}——按 P2-9 设计「无 project 行整卡不渲染」⇒ 夹具为空（不是渲染失败），跳过不等于通过`)
        } else {
          const t = await liveTab(1280, 800); tab = t.p
          await tab.goto(`${BASE}/terminal/ax/stock/${TICKER}`, { waitUntil: 'domcontentloaded', timeout: 30_000 })
          // 两相位共用就绪：水合完成 ∧ 档案卡在场 ∧ **按钮已可用**（= project-profile 载荷已到）。
          // 实测：卡片先渲染（1550ms，按钮 disabled，卡内 7 字），载荷到后按钮才 enabled（2363ms）——
          // 在 disabled 窗口里读精选/点展开都会拿到空（这就是「同夹具 21 格 / 0 格跳变」的真因）。
          const card = await waitForLiveReady(tab, {
            hydration: t.hyd, label: 'prof/ready', timeoutMs: READY_MS,
            markers: [{ id: 'prof-ready', expr: CARD_STATE_JS, ok: (v) => v && v.card > 0 && v.btnDisabled === false }],
          })
          const st0 = card.values['prof-ready'] ?? {}
          if (!card.ready) {
            liveReadyFail(ARM, '深度档案卡+按钮就绪', card,
              `；${expectStr(expect)}（读数 card=${st0.card ?? '-'} chars=${st0.chars ?? '-'} 按钮禁用=${st0.btnDisabled ?? '-'}）`)
          } else {
            // ── 相位①：收起态精选格（**必须在展开前**）──
            const featN = Number(await tab.evaluate(FEAT_COUNT_JS))
            const featExpectN = expect.ok ? expect.featExpectN : featN
            const paramsN = expect.ok ? expect.paramsN : featN
            const posFeat = judgeFeatured(Array.from({ length: featN }, () => ({ href: 'https://x' })), Array.from({ length: featExpectN }, () => ({})), paramsN)
            const erase = await tab.evaluate(FEAT_ERASE_JS)
            const negFeat = judgeFeatured([], Array.from({ length: featExpectN }, () => ({})), paramsN)
            // ── 相位②：展开态全参数格 ──
            const expandAndCount = async (tag) => {
              const bReady = await waitForLiveReady(tab, {
                label: `cells/btn-ready${tag}`, timeoutMs: EXPAND_MS,
                markers: [{ id: 'prof-btn', expr: BTN_JS, ok: (v) => v && v.present && v.disabled === false }],
              })
              if (bReady.ready) await tab.evaluate(CLICK_JS)
              const cReady = await waitForLiveReady(tab, {
                label: `cells/expand${tag}`, timeoutMs: EXPAND_MS,
                markers: [{ id: 'group-cells', expr: CELLS_CLICK_JS, ok: (n) => Number(n) > 0 }],
              })
              return { bReady, cReady, cells: Number(cReady.ready ? cReady.value : (cReady.values['group-cells'] ?? 0)) }
            }
            let r = { bReady: null, cReady: null, cells: 0 }
            let phase = '未展开'
            r = await expandAndCount('')
            phase = r.cReady.ready ? '首访' : '首访 0 格'
            if (!r.cReady.ready) {
              // 纪律保留：0 格 → **重载重试一次**；仍 0 ⇒ 如实跳过（不制造 flaky 红，也绝不读成通过）
              t.hyd.reset()
              await tab.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 })
              const card2 = await waitForLiveReady(tab, {
                hydration: t.hyd, label: 'cells/card-reload', timeoutMs: READY_MS,
                markers: [{ id: 'prof-ready', expr: CARD_STATE_JS, ok: (v) => v && v.card > 0 && v.btnDisabled === false }],
              })
              if (card2.ready) {
                r = await expandAndCount('-reload')
                phase = r.cReady.ready ? '重载后' : '重载后仍 0'
              } else { phase = '重载后卡片未就绪'; r = { bReady: card2, cReady: card2, cells: 0 } }
            }
            const cellsN = r.cells
            const btnLog = r.bReady ? `按钮就绪 ${r.bReady.ready ? `${r.bReady.elapsedMs}ms` : `${EXPAND_MS}ms 超时/仍禁用`}` : '按钮未探测'
            const expLog = r.cReady ? `展开 ${r.cReady.ready ? `${r.cReady.elapsedMs}ms` : `${EXPAND_MS}ms 超时`}` : '展开未执行'

            // ── 组合判定 ──
            const posCells = judgeGroupCells(Array.from({ length: cellsN }, () => ({ href: 'https://x' })), cellsN)
            let cellsAfter = -1
            let negCells = judgeGroupCells([], cellsN)
            if (cellsN > 0) {
              cellsAfter = await tab.evaluate(`(() => {
                const card = document.querySelector('section[aria-label="深度档案"]')
                if (!card) return -1
                for (const c of card.querySelectorAll(${JSON.stringify(SEL_GROUP_CELLS)})) c.className = 'cell-renamed'
                return card.querySelectorAll(${JSON.stringify(SEL_GROUP_CELLS)}).length
              })()`)
              negCells = judgeGroupCells([], cellsN)
            }
            // 跳过只在「夹具确实为空」时发生，且必须写明是哪半边、载荷说什么：
            //   · 精选半边空 ⇐ 载荷本就挑不出精选参（featExpectN=0）= 合法空 ⇒ 跳过
            //   · 精选半边空而载荷有精选期望 ⇒ **不跳过**：让 judgeFeatured 判红（塌陷要被看见）
            // 全参数格半边 0 格 ⇒ 按 纪律跳过（已做重载重试）
            const featLegitEmpty = featN === 0 && featExpectN === 0
            const cellsEmpty = cellsN <= 0
            if ((featLegitEmpty || cellsEmpty) && !(featN === 0 && featExpectN > 0)) {
              liveSkip(`精选格/全参数格真实页段跳过：${TICKER} 就绪 ${card.elapsedMs}ms（${t.hyd.stat()}）·`
                + ` 精选格=${featN}（载荷期望 ${featExpectN}）· 全参数格 ${phase}（${btnLog} → ${expLog}，载荷参数 ${expect.ok ? expect.paramsN : '?'}）；${expectStr(expect)}`
                + (cellsEmpty ? '——全参数格半边 0 格（已重载重试一次）：按既有纪律记为跳过，但这不是通过' : '——载荷无精选参 ⇒ 精选半边夹具为空，跳过不等于通过'))
            } else {
              const featColored = featN === 0 && featExpectN > 0
              livePass(ARM,
                !negFeat.ok && (erase.after === 0) && !negCells.ok && (cellsAfter === 0),
                posFeat.ok && posCells.ok,
                `就绪 ${card.elapsedMs}ms（${t.hyd.stat()}）· **相位① 收起态精选格**=${featN} 格（载荷精选期望 ${featExpectN}，参数 ${paramsN}）`
                + ` → 正控 ok:${posFeat.ok}${featColored ? '（⚠ 载荷有精选期望而 DOM 0 格：判红为**塌陷信号**，非夹具空）' : ''}`
                + ` · 负控 抹除 ${erase.erased} 个容器后 ${erase.after} → ok:${negFeat.ok}（应 false）`
                + ` ‖ **相位② 展开态全参数格** ${phase}：${btnLog} → ${expLog} → 夹具 ${cellsN} 格 → 正控 ok:${posCells.ok}`
                + ` · 负控 抹除后 ${cellsAfter} → ok:${negCells.ok}（应 false）`)
            }
          }
        }
      } catch (e) { liveSkip(`深度档案真实页段跳过（浏览器/导航异常）：${String(e?.message ?? e).slice(0, 90)}`) }
      finally { try { await tab?.close() } catch { /* 已关 */ } }
    }

    // 9.3 M15：真页注入两态——**不依赖真实缺陷是否已修**（缺陷修完后负控仍可复现），
    // 同时机械控制两条实现纪律与「干净内容不误报」：负控（裸超宽元素）必红、
    // 纪律①（overflow-x:auto 容器内）必绿、纪律②（无限动画驱动）必绿、正常宽元素必绿。
    // 用同一份 M15_SCAN_JS（不复制），注入后立刻移除，不污染后续段落。
    {
      const ARM = '真实页·M15 注入两态（含两条纪律）'
      let tab = null
      try {
        const t = await liveTab(375, 667); tab = t.p
        await tab.goto(BASE + '/about', { waitUntil: 'domcontentloaded', timeout: 30_000 })
        // 就绪 marker：水合完成 ∧ 正文落屏且非 Suspense 兜底（与 M15 判据无关，纪律①）
        const ABOUT_JS = `(() => ({
          bodyLen: document.body.innerText.trim().length,
          elements: document.querySelectorAll('*').length,
          suspense: /^\\s*加载中/.test(document.body.innerText || ''),
        }))()`
        const ready = await waitForLiveReady(tab, {
          hydration: t.hyd, label: 'M15/about', timeoutMs: READY_MS,
          markers: [{ id: 'about-content', expr: ABOUT_JS, ok: (v) => v && !v.suspense && v.bodyLen >= 400 && v.elements >= 60 }],
        })
        const ab = ready.values['about-content'] ?? {}
        if (!ready.ready) {
          liveReadyFail(ARM, '/about 内容就绪', ready, `；bodyLen=${ab.bodyLen ?? '-'} elements=${ab.elements ?? '-'} suspense=${ab.suspense ?? '-'}`)
        } else {
          const posScan = await tab.evaluate(M15_SCAN_JS)
          const negScan = await tab.evaluate(`(() => {
            const box = document.createElement('div')
            box.id = 'm15-neg'
            box.style.cssText = 'position:absolute;top:0;left:0;z-index:9999;background:#fff'
            const mk = (w, t) => { const d = document.createElement('div'); d.style.cssText = 'width:' + w + 'px;height:20px'; d.textContent = t; return d }
            const wide = mk(3000, 'M15NEG超宽')                       // ① 负控：祖先只有根 clip → 必须判裁剪
            const scrollWrap = document.createElement('div')          // ② 纪律①：横滚可达 → 不判失败
            scrollWrap.style.cssText = 'overflow-x:auto;width:200px'
            scrollWrap.appendChild(mk(3000, 'M15NEG横滚'))
            const animWrap = document.createElement('div')            // ③ 纪律②：无限动画 → 剔除
            animWrap.style.cssText = 'overflow:hidden;width:200px'
            const track = document.createElement('div')
            track.id = 'm15-neg-track'
            track.style.cssText = 'width:3000px'
            const item = document.createElement('span')
            item.textContent = 'M15NEG动画'
            track.appendChild(item)
            animWrap.appendChild(track)
            const st = document.createElement('style')
            st.textContent = '@keyframes m15neg{from{transform:translateX(0)}to{transform:translateX(-50%)}}#m15-neg-track{animation:m15neg 1s linear infinite}'
            document.head.appendChild(st)
            const normal = mk(100, 'M15NEG正常')                      // ④ 正控：正常宽 → 不判失败
            box.append(wide, scrollWrap, animWrap, normal)
            document.body.appendChild(box)
            const scan = ${M15_SCAN_JS}
            box.remove()
            st.remove()
            return scan
          })()`)
          const has = (s, k) => (s.clipped ?? []).some((c) => String(c.t).includes(k))
          const negOk = has(negScan, 'M15NEG超宽')
          const disc1Ok = !has(negScan, 'M15NEG横滚')
          const disc2Ok = !has(negScan, 'M15NEG动画')
          const posOk = !has(negScan, 'M15NEG正常') && posScan.scanned > 3
          livePass(ARM, negOk && disc1Ok && disc2Ok, posOk,
            `就绪 ${ready.elapsedMs}ms（${t.hyd.stat()}）· 负控 裸超宽必红=${negOk}（应 true）`
            + ` · 纪律① 横滚容器不判失败=${disc1Ok} 纪律② 动画不判失败=${disc2Ok}（应 true）`
            + ` · 正控 正常宽不误报=${posOk}（页基线 裁 ${posScan.clippedN} 扫 ${posScan.scanned}）`)
        }
      } catch (e) { liveSkip(`M15 真实页段跳过（浏览器/导航异常）：${String(e?.message ?? e).slice(0, 90)}`) }
      finally { try { await tab?.close() } catch { /* 已关 */ } }
    }

    // 9.4 C1-a：**真实页**口径说明折叠 —— 同一份 C1A_FACES_JS（不复制）取真值，
    // 再用「旋钮改成 0.5」的判定跑一遍，必须由绿转红。这一步是「负控不是拿复制品自证」的关键：
    // faces 来自真页 DOM，只有 p 这一个输入被换掉。
    {
      const ARM = '真实页·C1-a 口径说明折叠（旋钮改 0.5 两态）'
      let tab = null
      try {
        const t = await liveTab(1280, 800); tab = t.p
        await tab.goto(BASE + '/portfolio/virtual', { waitUntil: 'domcontentloaded', timeout: 30_000 })
        // 就绪 marker：水合完成 ∧（免责声明载体在场 **或** 账本空态文案在场）。
        // ⚠ 不把「载体在场」单独当就绪：那会让「免责声明被删/改名」这类**合规缺陷**变成"没就绪→跳过"
        //   而被自己的失败豁免（纪律①）。空态 → 载体按设计不渲染 ⇒ 走夹具空跳过分支。
        const C1A_READY_JS = `(() => {
          const sec = document.querySelector(${JSON.stringify(C1A_DISCLAIMER_SEL)})
          const txt = document.body.innerText || ''
          return {
            carrier: sec ? 1 : 0,
            emptyState: txt.includes('暂无交易 · 账本已起算'),
            bodyLen: txt.trim().length,
          }
        })()`
        const ready = await waitForLiveReady(tab, {
          hydration: t.hyd, label: 'C1-a/portfolio', timeoutMs: READY_MS,
          markers: [{ id: 'c1a-carrier-or-empty', expr: C1A_READY_JS, ok: (v) => v && (v.carrier > 0 || v.emptyState) }],
        })
        const st0 = ready.values['c1a-carrier-or-empty'] ?? {}
        if (!ready.ready) {
          liveReadyFail(ARM, '免责声明载体/空态就绪', ready, `；carrier=${st0.carrier ?? '-'} emptyState=${st0.emptyState ?? '-'} bodyLen=${st0.bodyLen ?? '-'}`)
        } else if (!(st0.carrier > 0)) {
          liveSkip(`C1-a 真实页段跳过：就绪 ${ready.elapsedMs}ms（${t.hyd.stat()}）后为账本空态（「暂无交易 · 账本已起算」在场）`
            + `⇒ 免责声明/口径说明载体按设计不渲染，夹具为空——跳过不等于通过（载体在**非空态**下缺失仍判红）`)
        } else {
          const faces = await tab.evaluate(C1A_FACES_JS)
          const posReal = judgeC1aPercent({ faces, p: LIMITS.portfolio.candidatePercentile, carrier: 'fold' })
          const negReal = judgeC1aPercent({ faces, p: 0.5, carrier: 'fold' })
          livePass(ARM, !negReal.ok, posReal.ok,
            `就绪 ${ready.elapsedMs}ms（${t.hyd.stat()}）· 真页取数 常驻 ${(faces.residence ?? []).length} + 可达 ${(faces.reach ?? []).length} 处 · 合格折叠 ${(faces.folds ?? []).length} 个`
            + ` · 正控 真源 p=${LIMITS.portfolio.candidatePercentile} → 期望 ${posReal.expected}% → ok:${posReal.ok}`
            + ` · 负控 旋钮改 0.5 → 期望 50% 而页面仍 ${[...new Set(negReal.observed)].join('/')}% → ok:${negReal.ok}（应 false）`)
        }
      } catch (e) { liveSkip(`C1-a 真实页段跳过（浏览器/导航异常）：${String(e?.message ?? e).slice(0, 90)}`) }
      finally { try { await tab?.close() } catch { /* 已关 */ } }
    }

    // 9.5 **真实页**复现「详情未渲染完」——拦截详情接口（`/api/v2/stories/<id>`）使其缺席
    // 复现 S4 体检记录的那一档（标题回落「hk · Blue Line」+ 375 判绿）。两态同路由：
    // 拦截态必须判红（前置不满足即失败），放行态必须判绿——证明前置真的可红，不是空转。
    {
      const ARM = '真实页·v2 375 详情前置（拦详情接口两态）'
      let ctrl = null
      let okPage = null
      try {
        const READ_STATE_JS = `(() => ({
          labels: [...document.querySelectorAll(${JSON.stringify(V2_DETAIL_PANE_SEL)})].map((e) => e.getAttribute('aria-label')),
          title: document.title,
          bodyLen: document.body.innerText.length,
        }))()`
        // 相位 1（负控）：拦截详情接口 → 详情缺席。就绪只等「外壳渲染出来」（bodyLen>200），不等详情。
        // ⚠ 本臂**不挂 `/api/state` 水合前置**（与另外四条臂不同）：实测 `/v2/terminal/hk` 是 lean v2
        //   路由，**整轮不请求 `/api/state`**（30s 窗口内 state 响应数 = 0，只走 /api/v2/* 与
        // /api/stock/*；取证）。把水合当必过前置
        //   会把这条臂变成恒定 30s 超时假红——就绪前置必须与路由的实际加载路径对齐。
        //   另：该路由详情列**实测 18.2s 才首现**（冷 profile、空载），故本臂给足 P2_MS 截止。
        const negT = await liveTab(1280, 800); ctrl = negT.p
        let blocked = 0
        await ctrl.setRequestInterception(true)
        ctrl.on('request', (r) => {
          if (/\/api\/v2\/stories\/[^/?]+/.test(r.url())) { blocked++; r.abort().catch(() => {}) } else r.continue().catch(() => {})
        })
        await ctrl.goto(BASE + '/v2/terminal/hk', { waitUntil: 'domcontentloaded', timeout: 30_000 })
        const negReady = await waitForLiveReady(ctrl, {
          label: 'P2/拦截态外壳', timeoutMs: READY_MS,
          markers: [{ id: 'shell', expr: READ_STATE_JS, ok: (s) => s && s.bodyLen > 200 }],
        })
        const negState = negReady.values.shell ?? { labels: [], title: '', bodyLen: 0 }
        const negJudge = judgeV2DetailRendered({ route: '/v2/terminal/hk', labels: negState.labels, title: negState.title, category: 'hk' })
        // 相位 2（正控）：**新开一个干净 tab**——实测同一 tab 关掉拦截再 reload 仍停在回落 title
        //（该 tab 已被拦截过），故正控必须换 tab，否则测的是残留态而非「放行后会不会好」。
        // 就绪 = 轮询到「详情列出现」（不设固定 sleep；原 sleep(8000) 是本臂 flaky 根因）。
        const posT = await liveTab(1280, 800); okPage = posT.p
        await okPage.goto(BASE + '/v2/terminal/hk', { waitUntil: 'domcontentloaded', timeout: 30_000 })
        const posReady = await waitForLiveReady(okPage, {
          label: 'P2/放行态详情列', timeoutMs: P2_MS,
          markers: [{ id: 'detail-pane', expr: READ_STATE_JS, ok: (s) => s && s.labels.length > 0 }],
        })
        const posState = posReady.values['detail-pane'] ?? { labels: [], title: '', bodyLen: 0 }
        const posJudge = judgeV2DetailRendered({ route: '/v2/terminal/hk', labels: posState.labels, title: posState.title, category: 'hk' })
        // 拦截态还须「外壳在渲染」（bodyLen > 200）——否则测到的是白屏而非 S4 那一档
        livePass(ARM,
          !negJudge.ok && negState.bodyLen > 200,
          posJudge.ok && posState.bodyLen > 200,
          `负控 拦掉 ${blocked} 个详情请求 → 就绪 ${negReady.elapsedMs}ms（${negReady.ready ? '外壳在场' : `就绪超时/${negReady.reason}`}，${negT.hyd.stat()}）`
          + ` · 详情列 ${negState.labels.length} 个 · title「${negState.title}」· 正文 ${negState.bodyLen} 字 → ok:${negJudge.ok}（应 false，理由：${negJudge.detail}）`
          + ` · 正控 干净 tab → 就绪 ${posReady.elapsedMs}ms/${P2_MS}ms 截止（${posReady.ready ? '详情列在场' : `就绪超时/${posReady.reason}`}，${posT.hyd.stat()}）`
          + ` → 详情列 ${posState.labels.join('/')} · title「${posState.title}」→ ok:${posJudge.ok}`)
      } catch (e) { liveSkip(`P2 详情前置真实页段跳过（浏览器/导航异常）：${String(e?.message ?? e).slice(0, 90)}`) }
      finally {
        try { await ctrl?.close() } catch { /* 已关 */ }
        try { await okPage?.close() } catch { /* 已关 */ }
      }
    }
  } catch (e) {
    // `liveSkip` 是**同层 try 块内**的 const（block scope），catch 看不见它
    // 原写法在这个分支会抛 ReferenceError，把真正的启动失败原因吞掉（eslint no-undef 早在 HEAD
    // 就报了）。改用与 `--live=0` 分支同一份账本写法：跳过原因必须如实入账。
    live.skipped++
    live.notes.push(`浏览器启动失败（真实页段全跳过）：${String(e?.message ?? e).slice(0, 90)}`)
  } finally {
    try { await browser?.close() } catch { /* 已退出 */ }
    try { rmSync(PROFILE, { recursive: true, force: true }) } catch { /* 临时 profile 残留可忽略 */ }
  }
} else {
  // --live=0：liveSkip 定义在 if(LIVE) 分支内（故意，真实页段专用）——这里直接用 live 账
  live.skipped++
  live.notes.push('--live=0：真实页段按参数跳过')
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────
console.log('=== verify-ui 断言负控库（负控必红 + 正控必绿）===')
for (const c of cases) {
  console.log(`${c.ok ? '✅' : '❌'} ${c.name}: ${c.ok ? '负控红/正控绿' : `负控=${c.neg} 正控=${c.pos}`}`)
  console.log(`   · ${c.detail}`)
}
for (const n of live.notes) console.log(`   ⚠ ${n}`)
const fails = cases.filter((c) => !c.ok)
console.log(`\n负控用例 ${cases.length} 条，失败 ${fails.length} 条；真实页段 运行 ${live.ran} / 跳过 ${live.skipped}`)
if (live.skipped > 0) console.log('（真实页段需本地 vite dev:3000 + server:8787 同启；跳过不等于通过）')
process.exit(fails.length ? 1 : 0)
