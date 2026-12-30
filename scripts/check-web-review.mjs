#!/usr/bin/env node
// 本文件只读源码，不访问数据库、网络或浏览器，因此在默认 CI 中每次执行。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => readFileSync(join(ROOT, file), 'utf8')
const src = {
  newsEntry: read('src/modules/present/components/NewsEntryLink.tsx'),
  topNav: read('src/modules/present/components/TopNav.tsx'),
  today: read('src/modules/present/pages/TodayPage.tsx'),
  search: read('src/modules/present/components/GlobalSearch.tsx'),
  modal: read('src/modules/present/components/Modal.tsx'),
  feedback: read('src/modules/present/components/FeedbackModal.tsx'),
  account: read('src/modules/present/components/AccountModal.tsx'),
  map: read('src/modules/present/components/EventMap.tsx'),
  index: read('src/modules/present/pages/StoryIndexPage.tsx'),
  prose: read('src/modules/present/components/ProseSection.tsx'),
  primitives: read('src/modules/present/components/ledger/primitives.tsx'),
  river: read('src/modules/present/pages/NewsRiver.tsx'),
  event: read('src/modules/present/pages/EventPage.tsx'),
  story: read('src/modules/present/pages/StoryPage.tsx'),
  timeline: read('src/modules/present/components/Timeline.tsx'),
  evidence: read('src/modules/present/components/StoryEvidenceHeader.tsx'),
  chips: read('src/modules/present/components/chips.tsx'),
  readerHeader: read('src/modules/present/components/ReaderHeader.tsx'),
  globalTools: read('src/modules/present/components/GlobalTools.tsx'),
  eslint: read('eslint.config.js'),
  pkg: read('package.json'),
  ci: read('scripts/ci.mjs'),
  app: read('src/App.tsx'),
  shell: read('src/modules/present/components/PageShell.tsx'),
  notFound: read('src/modules/present/pages/NotFound.tsx'),
  macroCalendar: read('src/modules/present/components/terminal/MacroCalendarStrip.tsx'),
  storyEvidence: read('src/modules/present/components/StoryEvidenceHeader.tsx'),
  eventPage: read('src/modules/present/pages/EventPage.tsx'),
  viewsApi: read('server/modules/present/views-api.mjs'),
  access: read('server/shared/db/access.mjs'),
  productCopy: read('server/modules/present/product-copy.mjs'),
  predUi: read('src/modules/present/lib/predictions-ui.ts'),
  forecastPage: read('src/modules/present/pages/ForecastPage.tsx'),
  forecastLedger: read('src/modules/present/components/ForecastLedger.tsx'),
  categoryRail: read('src/modules/present/components/CategoryRail.tsx'),
  footer: read('src/modules/present/components/SiteFooter.tsx'),
  terminalHeader: read('src/modules/present/components/terminal/TerminalHeader.tsx'),
  routeLoad: read('src/modules/present/components/RouteLoadIndicator.tsx'),
  about: read('src/modules/present/pages/About.tsx'),
  methodology: read('src/modules/present/pages/Methodology.tsx'),
}

// 词表单一出处（复核）：纯 node 可直接 import，让「宏观模式不得出现旧词」成为
// 可执行断言而不是靠人眼。`full` 变体（回滚态）保留旧词，用于负控（证明检测器非永真）。
const copyMod = await import('../server/modules/present/product-copy.mjs')
const LEGACY_TERMS = /未裁决|情景账本|情景依据|情景裁决|预测总账/
// 读者词表（macro 默认，docs/09 §2）：历史词只允许留在 full 回滚分支。
// ⚠ 不能并入上面的 LEGACY_TERMS：后者同时扫 .macro 与 .full（rollback 仍可保留旧词）。
const MACRO_BANNED_TERMS = [
  '预测复盘', '分析账本', '今日更新', '今日重点', '本页待验证',
  '预测依据', '判断依据', '情景依据', '故事时间线', '证据数', '证据量',
  '未裁决', '可信度较高', '中置信', '低置信', '来源可信度',
  '情景账本', '情景裁决', '预测总账',
]
/** 宏观读者面的源码（去注释后）不得再出现旧读者词。full 分支的历史文案不在这张表里扫。 */
const MACRO_READER_SOURCES = [
  ['今日页', 'today'],
  ['专题总览', 'index'],
  ['专题页', 'story'],
  ['事件页', 'event'],
  ['快讯', 'river'],
  ['预测记录页', 'forecastPage'],
  ['预测记录', 'forecastLedger'],
  ['品类 rail', 'categoryRail'],
  ['专题证据头', 'storyEvidence'],
  ['日历条', 'macroCalendar'],
  ['快讯原语', 'primitives'],
  ['读者日期/词表', 'predUi'],
  ['页脚', 'footer'],
  ['全局页头', 'terminalHeader'],
  ['路由加载提示', 'routeLoad'],
  ['关于页', 'about'],
  ['方法论文档', 'methodology'],
]
/** 去掉块注释与整行注释（只检查源码文本，不误伤注释里对旧词的引用）。 */
const stripSourceComments = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|\n)[ \t]*\/\/[^\n]*/g, '$1')

const results = []
const need = (source, token, label) => assert(source.includes(token), `${label}：缺少 ${token}`)
const absent = (source, token, label) => assert(!source.includes(token), `${label}：仍存在 ${token}`)

function group(id, fn) {
  try {
    fn()
    results.push({ id, ok: true })
    console.log(`ok   ${id}`)
  } catch (error) {
    results.push({ id, ok: false, error: String(error?.message ?? error) })
    console.error(`FAIL ${id}: ${error?.message ?? error}`)
  }
}

group('BL-WEB-001', () => {
  need(src.newsEntry, "export const NEWS_ENTRY_PATH = '/news'", '独立快讯入口')
  need(src.newsEntry, '<a href={NEWS_ENTRY_PATH}', '独立快讯入口')
  need(src.today, "import NewsEntryLink from '@/modules/present/components/NewsEntryLink'", '今日')
  need(src.topNav, '<NewsEntryLink', '主导航')
  absent(src.today + src.topNav, 'to="/news"', 'App 内错误路由')
})

group('BL-WEB-002', () => {
  for (const token of ['requestGenerationRef', 'currentQueryRef', 'loadingMoreRef', 'const isCurrent = () =>', 'if (!isCurrent()) return']) need(src.search, token, '搜索请求代次')
  need(src.search, 'const generation = ++requestGenerationRef.current', '首页查询')
  need(src.search, 'const generation = requestGenerationRef.current', '分页查询')
  need(src.search, 'if (offset == null || loadingMoreRef.current || !settled || phase !== \'ready\') return', '分页互斥')
  need(src.search, 'const seen = new Set(prev.map', '分页去重')
})

group('BL-WEB-003', () => {
  for (const token of ['role="dialog"', 'aria-modal="true"', 'returnFocusRef', 'focusableWithin', "event.key === 'Escape'", "document.body.style.overflow = 'hidden'"]) need(src.modal, token, '共享模态')
  for (const [name, source] of [['搜索', src.search], ['反馈', src.feedback], ['账号', src.account]]) need(source, '<Modal', name)
  need(src.feedback, 'initialFocusRef={messageRef}', '反馈初始焦点')
  need(src.account, 'htmlFor="account-login"', '账号凭证标签')
  need(src.account, 'htmlFor="account-recover-email"', '恢复邮箱标签')
})

group('BL-WEB-004', () => {
  need(src.today, 'data-prediction-title', '主预测标题')
  need(src.today, 'order-last mt-1 min-h-11 w-full', '小屏双行标题')
  need(src.today, 'sm:order-none sm:mt-0 sm:min-h-0 sm:w-auto sm:flex-1', '桌面标题')
  need(src.today, 'sm:flex-nowrap', '桌面紧凑横排')
})

group('BL-WEB-005', () => {
  for (const token of ['data-map-canvas', 'data-map-legend', 'role="group"', 'data-map-marker="entity"', "data-map-marker={isCluster ? 'cluster' : 'event'}", 'role="button"', 'onFocus=', 'onKeyDown=', "event.key === 'Enter' || event.key === ' '", 'data-map-focus-ring', 'aria-describedby={keyboardHelpId}']) need(src.map, token, '地图键盘与结构')
  need(src.map, 'mt-2 border border-rule', '手机正常文档流图例')
  need(src.map, 'sm:absolute sm:bottom-2 sm:right-2', '桌面图例')
})

group('BL-WEB-006', () => {
  need(src.eslint, "'.review-tmp/'", '审计目录忽略')
  need(src.eslint, "'no-undef': 'error'", '未定义变量质量闸')
  need(src.eslint, "'scripts/test-web-review.mjs'", '浏览器脚本 globals 边界')
  need(src.pkg, '"test:web": "node scripts/test-web-review.mjs"', '浏览器校验命令')
  need(src.ci, "'check-web-review.mjs'", 'CI 离线契约登记')
})

group('BL-WEB-007', () => {
  need(src.today, 'data-top-news-link', '顶部快讯整行链接')
  need(src.today, 'flex min-h-11 items-baseline w-full', '顶部快讯触控区')
  need(src.today, 'block min-h-11 w-full px-2', '快讯展开按钮')
  need(src.today, 'inline-flex min-h-11 items-center text-[13px] font-semibold text-blue', '事件详情次级链接')
  need(src.index, 'data-brief-event-id', '推荐证据链接')
  need(src.index, 'data-latest-event-link', '最近事件链接')
})

group('BL-WEB-008', () => {
  need(src.index, 'data-lead-title', '推荐标题')
  need(src.index, 'min-h-11 break-words py-1 text-balance', '受控平衡换行')
  absent(src.index, '西藏那曲发生强震', '新闻专用硬编码换行')
})

group('BL-WEB-009', () => {
  need(src.prose, 'level = 2', '默认二级标题')
  need(src.prose, 'level?: 2 | 3', '显式标题级别')
  need(src.prose, "const Heading = level === 3 ? 'h3' : 'h2'", '标题语义')
  need(src.prose, '<Heading className="font-serif text-base', '视觉类保持')
})

group('BL-WEB-010', () => {
  need(src.primitives, "label = '重要程度'", '可见指标名')
  need(src.primitives, '全部关联专题最高 urgency（最高重要程度，1–5）', '完整口径')
  need(src.primitives, 'data-urgency-value={v}', '数值 DOM 契约')
  need(src.primitives, '{v >= 4 && (', '高紧迫度刻度')
  need(src.river, '重要程度 = 全部关联专题最高 urgency（最高重要程度，1–5）', '页脚口径')
  absent(src.primitives + src.river, '专题热度', '旧指标名')
  absent(src.primitives + src.river, '专题当前关注度', '错误解释')
})

group('BL-WEB-011', () => {
  for (const page of [src.event, src.story]) need(page, '<ReaderHeader onBack=', '共享阅读页头')
  need(src.readerHeader, "import GlobalTools from '@/modules/present/components/GlobalTools'", '统一全局操作')
  need(src.readerHeader, '<GlobalTools />', '统一全局操作')
  need(src.readerHeader, 'flex flex-wrap items-center justify-between', '小屏换行页头')
  absent(src.event, "import SearchButton from", '单独搜索入口')
  absent(src.event, "import AccountButton from", '单独账号入口')
  for (const label of ['关于', '搜索', '账号', '反馈']) need(src.globalTools, label, '全局操作清单')
})

group('BL-WEB-012', () => {
  need(src.evidence, 'inline-flex min-h-11 shrink-0 items-center', '证据头主目标')
  need(src.story, 'flex min-h-11 min-w-0 flex-1 items-center', '近期主线连续主目标')
  need(src.story, 'inline-flex min-h-6 items-center text-blue hover:underline', '专题信源次级目标')
  need(src.timeline, 'relative ml-5 min-h-11 w-[calc(100%-1.25rem)]', '时间线整行主目标')
  need(src.timeline, 'inline-flex min-h-6 min-w-0 items-center text-blue hover:underline', '展开原文次级目标')
  need(src.chips, 'inline-flex min-h-6 items-center gap-1.5', '信源 chip 次级目标')
})

group('BL-WEB-013', () => {
  for (const token of [
    'const markerKeys = useMemo',
    'const currentMarkerKey =',
    'tabIndex={markerKey === currentMarkerKey ? 0 : -1}',
    "event.key === 'ArrowRight' || event.key === 'ArrowDown'",
    "event.key === 'ArrowLeft' || event.key === 'ArrowUp'",
    "event.key === 'Home'",
    "event.key === 'End'",
    'markerRefs.current.get(key)?.focus({ preventScroll: true })',
    'data-map-key={markerKey}',
    'size.width > 0 && size.width < 360 ? 640 : MAP_HEIGHT',
    'const projectionYScale = mapHeight / MAP_HEIGHT',
    '地图标记共用一个 Tab 停靠点',
  ]) need(src.map, token, '地图漫游焦点与窄屏比例')
  absent(src.map, 'tabIndex={0}', '地图旧全量 Tab 停靠')
})

group('BL-WEB-014', () => {
  for (const token of [
    'const desiredCount = Math.min(12, Math.max(4, events.length * 2))',
    'const fitCount = trackWidth > 0 ? Math.max(1, Math.floor((trackWidth + 4) / 48)) : 4',
    'new ResizeObserver(update)',
    'role="toolbar"',
    'aria-label="专题全景时间段"',
    'tabIndex={i === currentIndex ? 0 : -1}',
    "event.key === 'ArrowRight' || event.key === 'ArrowDown'",
    "event.key === 'ArrowLeft' || event.key === 'ArrowUp'",
    "event.key === 'Home'",
    "event.key === 'End'",
    'setFocusTime(buckets[next].start)',
    'segmentRefs.current[next]?.focus({ preventScroll: true })',
    'flex h-11 min-w-0 flex-1 items-end',
    'data-overview-segment={i}',
    'data-overview-count={b.count}',
    'data-overview-status',
    'aria-live="polite"',
    'mb-2 flex flex-col gap-1',
    'sm:flex-row sm:items-center sm:justify-between',
    'data-overview-title className="text-balance"',
    'data-overview-range className="whitespace-nowrap tabular-nums"',
    'data-overview-clear',
    '全景时间段共用一个 Tab 停靠点',
    // 复核
    // 焦点仍在有效分段上时只同步 focusTime、不抢焦点；仅丢失/越界才兜底恢复。
    'const activeRaw = active && track?.contains(active) ? active.getAttribute(\'data-overview-segment\') : null',
    'const activeSegment = activeRaw == null ? null : Number(activeRaw)',
    'if (activeSegment != null && Number.isInteger(activeSegment) && activeSegment >= 0 && activeSegment < buckets.length) {',
    'if (activeSegment !== currentIndex) setFocusTime(buckets[activeSegment].start)',
    'segmentRefs.current[currentIndex]?.focus({ preventScroll: true })',
  ]) need(src.timeline, token, '全景大目标与漫游焦点')
  absent(src.timeline, 'Math.min(48,', '全景 48 段旧上限')
  absent(src.timeline, 'min-w-1 flex-1 rounded-sm transition-all hover:brightness-150 active:scale-90', '全景旧密集小按钮')
  absent(src.timeline, '=== String(currentIndex)) return', '全景旧强制对齐焦点实现')
})

group('BL-WEB-015', () => {
  // 404 页面语义与恢复入口（复核）：统一外壳（main/h1/独立标题）+ 主行动直达 /
  need(src.notFound, "import PageShell from '@/modules/present/components/PageShell'", '404 统一外壳')
  need(src.notFound, 'title="页面不存在"', '404 一级标题文案')
  need(src.notFound, 'to="/"', '404 主行动目标')
  need(src.notFound, '返回专题总览', '404 主行动文案')
  need(src.notFound, 'data-notfound-primary', '404 主行动标识')
  absent(stripSourceComments(src.notFound), '/terminal/hk', '404 旧信息架构链接')
  need(src.shell, 'id="main-content"', '页面外壳 main 语义')
  need(src.shell, '<h1', '页面外壳一级标题')
  need(src.shell, 'document.title = `${title} · Blue Line`', '页面外壳独立文档标题')
  need(src.app, "import NotFound from './modules/present/pages/NotFound'", '404 路由注册')
  need(src.app, '<Route path="*" element={<NotFound />}', '404 兜底路由')
})

group('BL-WEB-016', () => {
  // 宏观词表契约（复核）：宏观侧不得出现旧词；full 回滚侧保留旧词作负控。
  need(src.today, "from '../../../../server/modules/present/product-copy.mjs'", '今日页词表出处')
  need(src.macroCalendar, "from '../../../../../server/modules/present/product-copy.mjs'", '日历条词表出处')
  const pairs = [
    ...Object.entries(copyMod.TODAY_COPY),
    ...Object.entries(copyMod.MACRO_CALENDAR_COPY),
    ...Object.entries(copyMod.PRODUCT_TERMS),
    ...Object.entries(copyMod.STORY_EVIDENCE_COPY),
    ...Object.entries(copyMod.EVENT_FORECAST_COPY),
  ]
  for (const [name, pair] of pairs) {
    assert(!LEGACY_TERMS.test(pair.macro), `${name}.macro 仍含旧词：${pair.macro}`)
  }
  for (const [name, pair] of pairs) {
    assert(!LEGACY_TERMS.test(pair.full), `${name}.full 仍含旧词：${pair.full}`)
  }
  // 宏观事件页空态（EVENT_EMPTY_TEXT_MACRO）：字符串表，逐条断言无旧词。
  for (const [kind, text] of Object.entries(copyMod.EVENT_EMPTY_TEXT_MACRO)) {
    assert(!LEGACY_TERMS.test(text), `事件页宏观空态 ${kind} 仍含旧词：${text}`)
  }
  // 页面/组件源码（去注释后）不得再出现旧词字面量：词表改了但页面没接会在这里红。
  for (const [name, source] of [
    ['今日页', src.today],
    ['日历条', src.macroCalendar],
    ['专题证据头', src.storyEvidence],
    ['事件页', src.eventPage],
  ]) {
    assert(!LEGACY_TERMS.test(stripSourceComments(source)), `${name}非注释文本仍含旧词`)
  }
  // 专题证据头/事件页必须真的接进词表（不是只改了一处字面量）。
  need(src.storyEvidence, "from '../../../../server/modules/present/product-copy.mjs'", '专题证据头词表出处')
  need(src.storyEvidence, 'STORY_EVIDENCE_COPY', '专题证据头使用词表')
  need(src.eventPage, "from '../../../../server/modules/present/product-copy.mjs'", '事件页词表出处')
  need(src.eventPage, 'EVENT_FORECAST_COPY', '事件页使用词表')
  // 双向负控：旧词样本必须被检出、新词样本必须放行。
  assert(LEGACY_TERMS.test('本页未裁决 · 榜首'), '旧词负控未击穿')
  assert(!LEGACY_TERMS.test('本页待验证 · 榜首'), '新词被误判为旧词')
})

group('BL-WEB-017', () => {
  // 内部编号展示边界（复核）：专题证据头的悬停原文标题必须剥内部编号
  // 读边界（DB 投影 + full 回滚 JSON 缓存）必须仍在位——防「展示层改一处、读边界被删」。
  need(src.storyEvidence, 'stripSrvText(p.rationale || p.title)', '专题证据头 title 文本清洗')
  need(src.storyEvidence, "import { stripSrvText } from '@/modules/present/lib/cleanText'", '专题证据头清洗导入')
  need(src.viewsApi, 'function cleanForecastEventForRead(e)', '视图 JSON 读边界清洗')
  need(src.viewsApi, "typeof out.rationale === 'string'", '视图读边界覆盖 rationale')
  need(src.access, 'const cleanText = (v) => (v == null ? v : stripInternalIds(v))', 'DB 投影读边界清洗')
  need(src.access, "rationale: cleanText(r.rationale)", 'DB 投影 rationale 清洗')
  need(src.viewsApi, "'Server-Timing'", '视图端点分段计时仍在位')
})

group('BL-WEB-018', () => {
  // 读者词表（macro 默认）：新增读者词必须来自单一出处；旧词不得回到宏观读者面。
  const bannedHits = []
  for (const [name, key] of MACRO_READER_SOURCES) {
    const code = stripSourceComments(src[key])
    for (const term of MACRO_BANNED_TERMS) {
      if (code.includes(term)) bannedHits.push(`${name}：${term}`)
    }
  }
  assert.deepEqual(bannedHits, [], `宏观读者源码仍含旧词：${bannedHits.join(' | ')}`)
  const copyBanned = []
  for (const [tableName, table] of Object.entries(copyMod)) {
    if (!table || typeof table !== 'object') continue
    for (const [key, val] of Object.entries(table)) {
      const samples = []
      if (val && typeof val === 'object' && 'macro' in val) samples.push(String(val.macro))
      else if (typeof val === 'string') samples.push(val)
      for (const text of samples) for (const term of MACRO_BANNED_TERMS) {
        if (text.includes(term)) copyBanned.push(`${tableName}.${key}.macro：${term}`)
      }
    }
  }
  assert.deepEqual(copyBanned, [], `product-copy macro 仍含旧词：${copyBanned.join(' | ')}`)

  // 模型把握档：读者只看到「模型把握较高/一般/较低」，旧「可信度/中置信/低置信」不得回潮。
  need(src.predUi, "high: '模型把握较高', medium: '模型把握一般', low: '模型把握较低'", '模型把握档位词')
  for (const old of ['可信度较高', '中置信', '低置信']) {
    absent(stripSourceComments(src.predUi), old, '旧模型把握词')
  }

  // 今日页新版结构（旧三组结构不得回潮；DOM 细节由 verify-ui 检查）。
  need(src.today, 'data-block="today-feed"', '近 48 小时进展锚点')
  need(src.today, 'data-block="today-ai-predictions"', 'AI 预测简版区块')
  need(src.today, 'data-event-title', '进展标题直链事件')
  need(src.today, '加载更多进展', '进展分页入口')
  need(src.today, 'data-block="today-top-news"', '今日要闻区块')
  absent(stripSourceComments(src.today), '全站预测', '今日页旧三组结构')
  absent(stripSourceComments(src.today), '今日快讯', '今日页旧快讯区块')

  // 预测记录的读者交互契约（搜索 / 排序 / 展开 / 分页）。
  for (const attr of ['data-scenario-search', 'data-scenario-sort', 'data-scenario-expand', 'data-scenario-item', 'data-scenario-load-more']) {
    need(src.forecastLedger, attr, '预测记录交互锚点')
  }

  // 双向负控：旧词样本必须被检出、新读者词必须放行（防词表检查变成永真）。
  assert(MACRO_BANNED_TERMS.some((term) => '本页预测复盘'.includes(term)), '旧词负控未击穿')
  assert(!MACRO_BANNED_TERMS.some((term) => '预测记录 / 依据 / 模型把握较高'.includes(term)), '新读者词被误判为旧词')
})

// 负控：证明上面的 includes 判据不是永真空转。
let negativeControlled = false
try {
  need('', '__BL_WEB_INTENTIONALLY_MISSING__', '负控')
} catch {
  negativeControlled = true
}
group('NEGATIVE-CONTROL', () => assert(negativeControlled, 'includes 负控未击穿'))

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过（${results.length - 1} 项源码契约 + 1 组负控）`)
if (failed.length > 0) process.exitCode = 1
else console.log('PASS: Blue Line 网页详细校验离线契约全部通过')
