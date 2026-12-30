#!/usr/bin/env node
// 独立复核阻断项回归：执行真实 scheduler / NewsProvider / stockCloseStore 源码。
// 所有网络、存储、React hooks 均为内存夹具；零服务、零真实网络、零数据库、零写库。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { BoundedCache, createDebouncedDirtyWriter } from '../src/modules/present/lib/boundedCache.ts'
import { storySignature } from '../src/modules/present/lib/storySignature.ts'

const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const newsSource = readFileSync(new URL('../src/modules/present/store/newsStore.tsx', import.meta.url), 'utf8')
const querySource = readFileSync(new URL('../src/modules/present/hooks/useV2Query.ts', import.meta.url), 'utf8')
const closeSource = readFileSync(new URL('../src/modules/present/lib/stockCloseStore.ts', import.meta.url), 'utf8')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const section = (name) => console.log(`\n── ${name} ──`)
const pass = (name) => console.log(`  ok  ${name}`)
const dataUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
const transpile = (source, jsx = false) => ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    jsx: jsx ? ts.JsxEmit.ReactJSX : undefined,
  },
}).outputText
const extract = (source, start, end) => {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, `源码锚点失效：${start}`)
  return source.slice(from, to)
}
const replaceModule = (source, specifier, url) => source
  .replaceAll(`'${specifier}'`, `'${url}'`)
  .replaceAll(`"${specifier}"`, `"${url}"`)
const jsxStubUrl = dataUrl(`
  export const Fragment = 'Fragment'
  export const jsx = (type, props) => ({ type, props })
  export const jsxs = jsx
`)
const importSource = async (source, jsx = false) => {
  let js = transpile(source, jsx)
  if (jsx) js = replaceModule(js, 'react/jsx-runtime', jsxStubUrl)
  return import(dataUrl(js))
}

section('A. StrictMode setup→cleanup→setup 后调度恢复')
const schedulerUrl = dataUrl(transpile(extract(
  querySource,
  'export interface SingleFlightContext',
  '// 轻量服务端查询缓存',
)))
const { createTrailingSingleFlight } = await import(schedulerUrl)
{
  let runs = 0
  const scheduler = createTrailingSingleFlight(async () => { runs++ }, 2)
  const setup = () => {
    scheduler.restart()
    return () => scheduler.cancel()
  }
  let cleanup = setup()
  cleanup()
  cleanup = setup()
  await scheduler.request()
  assert.equal(runs, 1, '第二次 setup 后 request 不得空操作')
  cleanup()
  await scheduler.request()
  assert.equal(runs, 1, '真实卸载 cancel 后不得再执行请求')
  pass('调度器支持重启，取消后不再接收请求')
}

// ── 一个极小的 hook/effect 运行器：直接调用真实 NewsProvider，并重放 effect ──
const reactStubUrl = dataUrl(`
  export const createContext = () => ({ Provider: 'NewsContext.Provider' })
  export const useContext = () => null
  export const useRef = (...args) => globalThis.__reviewHooks.useRef(...args)
  export const useState = (...args) => globalThis.__reviewHooks.useState(...args)
  export const useMemo = (...args) => globalThis.__reviewHooks.useMemo(...args)
  export const useCallback = (fn, deps) => globalThis.__reviewHooks.useMemo(() => fn, deps)
  export const useEffect = (...args) => globalThis.__reviewHooks.useEffect(...args)
  export const useLayoutEffect = (...args) => globalThis.__reviewHooks.useLayoutEffect(...args)
`)
const sameDeps = (a, b) => Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])))
function createHookRuntime() {
  const slots = []
  let cursor = 0
  let pending = []
  const hooks = {
    useRef(initial) {
      const i = cursor++
      if (!slots[i]) slots[i] = { current: initial }
      return slots[i]
    },
    useState(initial) {
      const i = cursor++
      if (!slots[i]) {
        const slot = { value: typeof initial === 'function' ? initial() : initial }
        slot.set = (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next }
        slots[i] = slot
      }
      return [slots[i].value, slots[i].set]
    },
    useMemo(factory, deps) {
      const i = cursor++
      const slot = slots[i]
      if (!slot || !sameDeps(slot.deps, deps)) slots[i] = { value: factory(), deps }
      return slots[i].value
    },
    useLayoutEffect(effect, deps) {
      hooks.useEffect(effect, deps, true)
    },
    useEffect(effect, deps, layout = false) {
      const i = cursor++
      if (!slots[i]) slots[i] = { kind: 'effect', layout, mounted: false, cleanup: null }
      const slot = slots[i]
      if (!slot.mounted || !sameDeps(slot.deps, deps)) pending.push(slot)
      slot.effect = effect
      slot.deps = deps
    },
  }
  const setup = (slot) => {
    slot.cleanup?.()
    const cleanup = slot.effect()
    slot.cleanup = typeof cleanup === 'function' ? cleanup : null
    slot.mounted = true
  }
  const commit = (strict) => {
    // 先更新提交后的 ref 和调度器。后续 render 只运行布局钩子，避免启动真实轮询。
    const effects = [...new Set(pending)].filter(slot => strict || slot.layout)
      .sort((a, b) => Number(b.layout) - Number(a.layout))
    pending = []
    for (const slot of effects) setup(slot)
    if (strict) {
      for (const slot of effects) slot.cleanup?.()
      for (const slot of effects) setup(slot)
    }
  }
  return {
    hooks,
    render(strict = false) {
      globalThis.__reviewHooks = hooks
      cursor = 0
      pending = []
      const element = NewsProvider({ children: null, scope: { kind: 'lite' } })
      commit(strict)
      return element.props.value
    },
    unmount() {
      for (const slot of slots) {
        if (slot?.kind === 'effect' && slot.mounted) {
          slot.cleanup?.()
          slot.mounted = false
        }
      }
    },
  }
}

const sourceState = { current: [], applied: [] }
const mockDataUrl = dataUrl(`
  export const refreshSecondsFor = () => 60
  export const STOCK_REFRESH_SECONDS = 60
  export const registerSources = () => []
  export const snapshotSources = () => globalThis.__reviewSources.current
  export const hydrateSources = (sources) => {
    if (!Array.isArray(sources)) return
    globalThis.__reviewSources.current = sources
    globalThis.__reviewSources.applied.push(sources)
  }
  export const isDuplicateTitle = (title, candidates) => candidates.some((candidate) =>
    (typeof candidate === 'string' ? candidate : candidate.title) === title)
  export const TAG_TAXONOMY = []
  export const getSource = () => undefined
`)
globalThis.__reviewSources = sourceState
const routerStubUrl = dataUrl(`export const useLocation = () => ({ pathname: '/today' })`)
const apiStubUrl = dataUrl(`
  export const adminHeaders = () => ({})
  export const classifyHttpError = (status) => ({ message: 'HTTP ' + status })
  export const endStartupApiGate = () => {}
  export const installStartupApiGate = () => {}
`)
const imageStubUrl = dataUrl(`export const isAdImageHost = () => false`)
const stateViewStubUrl = dataUrl(`export const stateViewUrl = () => '/api/view/lite'`)
const writeFaceStubUrl = dataUrl(`
  export const flushWriteFace = async () => ({ mode: 'legacy', reason: 'capability-off' })
`)
const storyDetailStubUrl = dataUrl(`
  export const applyStoryDetailOverrides = (stories) => stories
  export const detailOverridesFromLedgerRows = () => new Map()
  export const detailOverridesFromRecords = () => new Map()
  export const storyNeedsDetail = () => false
  export const storyNeedsRecord = () => false
`)
const serverStubUrl = dataUrl(`
  export const STOCK_TOPICS = {}
  export const storyKindOf = (story) => story.kind ?? 'topic'
  export const isAcceptedEventTag = () => true
  export const normalizeTickerInput = (value) => {
    const raw = typeof value === 'string' ? value : value?.symbol
    return typeof raw === 'string' ? raw.trim().toUpperCase() : ''
  }
  export const normalizeKeywords = (value) => value
  export const isDupByKeywords = () => false
  export const isDupByFingerprint = () => false
`)
const boundedUrl = new URL('../src/modules/present/lib/boundedCache.ts', import.meta.url).href
const storySignatureUrl = new URL('../src/modules/present/lib/storySignature.ts', import.meta.url).href
let transformedNews = newsSource
for (const [specifier, url] of [
  ['react', reactStubUrl],
  ['react-router', routerStubUrl],
  ['@/modules/present/hooks/useV2Query', schedulerUrl],
  ['@/modules/present/lib/boundedCache', boundedUrl],
  ['@/modules/present/lib/stateView', stateViewStubUrl],
  ['@/modules/present/lib/api', apiStubUrl],
  ['@/modules/present/lib/images', imageStubUrl],
  ['@/modules/present/lib/storySignature', storySignatureUrl],
  ['@/modules/present/lib/writeFace', writeFaceStubUrl],
  ['@/modules/present/lib/sweep', new URL('../src/modules/present/lib/sweep.ts', import.meta.url).href],
  ['@/modules/present/lib/storyDetail', storyDetailStubUrl],
  ['../../../../server/modules/process/stock-topics.mjs', serverStubUrl],
  ['../../../../server/modules/process/taxonomy.mjs', serverStubUrl],
  ['../../../../server/modules/process/ticker-core.mjs', serverStubUrl],
  ['../../../../server/modules/process/util.mjs', serverStubUrl],
  ['@/data/mockData', mockDataUrl],
]) transformedNews = replaceModule(transformedNews, specifier, url)
// 仅测试副本导出内部表，用来构造 LRU 受保护超容和“dirty 标记缺席”的历史状态。
transformedNews += '\nexport { dirtyEventStoryIds, eventsOverrides }\n'
const {
  NewsProvider,
  dirtyEventStoryIds,
  eventsOverrides,
} = await importSource(transformedNews, true)

const localValues = new Map()
globalThis.localStorage = {
  getItem: (key) => localValues.get(key) ?? null,
  setItem: (key, value) => { localValues.set(key, String(value)) },
  removeItem: (key) => { localValues.delete(key) },
}
globalThis.window = {
  location: { pathname: '/today' },
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
}
const makeResponse = ({ status = 200, body = null, etag = null }) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (name.toLowerCase() === 'etag' ? etag : null) },
  json: async () => body,
})
let currentState
let postStatus = 500
const stateRequests = []
const postBodies = []
globalThis.fetch = async (url, options = {}) => {
  const method = options.method ?? 'GET'
  if (url === '/api/view/lite' && method === 'GET') {
    stateRequests.push({ etag: options.headers?.['If-None-Match'] ?? null })
    return makeResponse(currentState)
  }
  if (url === '/api/state' && method === 'POST') {
    postBodies.push(JSON.parse(options.body))
    return makeResponse({ status: postStatus })
  }
  throw new Error(`测试收到意外请求：${method} ${url}`)
}

const event = (id, title = id) => ({
  id,
  title,
  date: '2026-12-01T00:00:00.000Z',
  summary: `${title}摘要`,
  major: false,
  tags: [],
  sourceIds: [],
})
const story = (id, title, events, analysis = { summary: '旧分析' }) => ({
  id,
  kind: 'topic',
  title,
  dek: '',
  status: 'active',
  urgency: 3,
  tags: [],
  tickers: [],
  events,
  eventTotal: events.length,
  eventsTruncated: false,
  startedAt: '2026-11-01T00:00:00.000Z',
  lastRefreshed: 1,
  nextRefreshIn: 60,
  analysis,
})
const totals = (pending) => ({ pending, hit: 0, partial: 0, miss: 0, unverifiable: 0 })
let activeRuntime = null
async function mountNews(stories, status = 200) {
  activeRuntime?.unmount()
  dirtyEventStoryIds.clear()
  eventsOverrides.clear()
  sourceState.current = []
  sourceState.applied = []
  currentState = {
    status,
    etag: 'v1',
    body: { stories, sources: [{ id: 'source-old' }], meta: { ledgerTotals: totals(1) } },
  }
  activeRuntime = createHookRuntime()
  activeRuntime.render(true) // 真实 effect 源码经历 setup→cleanup→setup。
  await sleep(10)
  const getContext = () => activeRuntime.render(false)
  const context = getContext()
  assert.equal(context.hydrated, true)
  return getContext
}

section('A2. 真实 Provider 重放后可刷新，卸载后旧回调不发请求')
{
  const getContext = await mountNews([story('strict', '严格模式', [event('e-strict')])])
  const refresh = getContext().refreshState
  const count = stateRequests.length
  currentState = { status: 304, etag: null, body: null }
  await refresh()
  assert.equal(stateRequests.length, count + 1, '重新挂载后一次刷新应发出一次请求')
  activeRuntime.unmount()
  await refresh()
  assert.equal(stateRequests.length, count + 1, '卸载后旧回调不得再发请求')
  pass('真实 Provider 重放和卸载均符合预期')
}

section('B. 同签名 200 完整应用后才推进 ETag；随后 304 不丢更新')
{
  const original = story('story-etag', 'ETag 专题', [event('e-etag')])
  const getContext = await mountNews([original])
  const analysisChanged = {
    ...original,
    analysis: { summary: '仅 analysis 更新' },
  }
  assert.equal(storySignature(original), storySignature(analysisChanged), '测试臂必须命中同 persistenceSignature')
  currentState = {
    status: 200,
    etag: 'v2-analysis',
    body: { stories: [analysisChanged], sources: [{ id: 'source-old' }], meta: { ledgerTotals: totals(1) } },
  }
  await getContext().refreshState()
  assert.equal(getContext().stories[0].analysis.summary, '仅 analysis 更新')
  currentState = { status: 304, etag: null, body: null }
  await getContext().refreshState()
  assert.equal(getContext().stories[0].analysis.summary, '仅 analysis 更新')
  assert.equal(stateRequests.at(-1).etag, 'v2-analysis')

  currentState = {
    status: 200,
    etag: 'v3-sources-meta',
    body: {
      stories: [analysisChanged],
      sources: [{ id: 'source-new' }],
      meta: { ledgerTotals: totals(9) },
    },
  }
  await getContext().refreshState()
  assert.deepEqual(getContext().ledgerTotals, totals(9))
  assert.deepEqual(sourceState.current, [{ id: 'source-new' }])
  currentState = { status: 304, etag: null, body: null }
  await getContext().refreshState()
  assert.deepEqual(getContext().ledgerTotals, totals(9))
  assert.deepEqual(sourceState.current, [{ id: 'source-new' }])
  assert.equal(stateRequests.at(-1).etag, 'v3-sources-meta')
  pass('仅 analysis、仅 sources/meta 两臂均落地；ETag 依次推进 v2→v3，304 保持更新')
}

section('C. updateEvent 在受保护超容 LRU 中先标脏再写')
{
  const target = story('story-update', '编辑专题', [event('e-update', '编辑前')])
  const getContext = await mountNews([target])
  const beforePosts = postBodies.length
  getContext().updateEvent('missing-story', 'missing-event', { title: '不得写入' })
  assert.equal(postBodies.length, beforePosts, '目标不存在不得触发保存')
  assert.equal(dirtyEventStoryIds.size, 0)

  // 受保护项可让 LRU 合法超过容量。测试副本直接摆出 48 个 dirty + 当前 clean 的快照，
  // 再调用真实 updateEvent；旧顺序会先淘汰当前项，新顺序必须保留。
  const internal = eventsOverrides.map
  assert.ok(internal instanceof Map)
  internal.clear()
  internal.set(target.id, target.events)
  for (let i = 0; i < 48; i++) {
    internal.set(`dirty-${i}`, [event(`dirty-event-${i}`)])
    dirtyEventStoryIds.set(`dirty-${i}`, 1)
  }
  assert.equal(eventsOverrides.size, 49)
  postStatus = 500
  getContext().updateEvent(target.id, 'e-update', { title: '编辑后' })
  assert.equal(eventsOverrides.has(target.id), true, '当前编辑项不得在标脏前被 LRU 淘汰')
  assert.equal(eventsOverrides.get(target.id)[0].title, '编辑后')
  assert.equal(dirtyEventStoryIds.has(target.id), true)
  await sleep(5)
  pass('真实 updateEvent 路径在 48 个受保护项超容时仍保留当前 override；无效目标零写入')
}

section('D. 合并→保存失败→展开→轮询重试仍发送 keep')
{
  const keepEvent = event('e-keep', '保留事件')
  const dropEvent = event('e-drop', '并入事件')
  const keep = story('story-keep', '重复专题', [keepEvent])
  const drop = story('story-drop', '重复专题', [dropEvent])
  const getContext = await mountNews([keep, drop])
  postStatus = 500
  const beforePosts = postBodies.length
  assert.equal(getContext().mergeDuplicateStories(), 1)
  assert.deepEqual(eventsOverrides.get(keep.id).map((e) => e.id), ['e-keep', 'e-drop'])
  assert.equal(dirtyEventStoryIds.has(keep.id), true, '合并 keep 必须先进入 dirty 防护')
  await sleep(5)
  assert.equal(postBodies.length, beforePosts + 1)
  assert.deepEqual(postBodies.at(-1).stories[0].events.map((e) => e.id), ['e-keep', 'e-drop'])

  // 模拟旧会话/异常路径中 dirty Map 标记已经缺席：persistFailed + persistedSigs 仍必须
  // 让 expand 走只增不减，不能把并入事件替换掉或标成已保存。
  dirtyEventStoryIds.delete(keep.id)
  getContext().expandStoryEvents(keep.id, [keepEvent])
  assert.deepEqual(getContext().stories[0].events.map((e) => e.id), ['e-keep', 'e-drop'])

  postStatus = 200
  currentState = { status: 304, etag: null, body: null }
  await getContext().refreshState()
  assert.equal(postBodies.length, beforePosts + 2, '轮询先重试失败保存')
  const retry = postBodies.at(-1)
  const retryKeep = retry.stories.find((item) => item.id === keep.id)
  assert.ok(retryKeep, '重试载荷必须仍包含 keep，而不是只发删除 hint')
  assert.deepEqual(retryKeep.events.map((e) => e.id), ['e-keep', 'e-drop'])
  assert.ok(retry.removeStoryIds.includes(drop.id))
  pass('keep override 经受保存失败与 dirty 标记缺席；展开不丢并入事件，重试仍上传完整 keep')
}

section('E. macro 顶层纯重定向保持全部路径目标')
{
  const snippet = extract(appSource, 'function macroRedirectForPath', '\n\nexport default function App')
    .replace('function macroRedirectForPath', 'export function macroRedirectForPath')
  const previousMode = globalThis.MACRO_MODE
  globalThis.MACRO_MODE = true
  try {
    const { macroRedirectForPath } = await importSource(snippet)
    const targets = {
      '/macro': '/today',
      '/macro/': '/today',
      '/v2/forecasts': '/forecast',
      '/v2': '/',
      '/v2/': '/',
      '/terminal': '/',
      '/terminal/hk': '/',
      '/terminal/hk/stock/0005.HK': '/',
      '/v2/terminal': '/',
      '/v2/terminal/hk': '/',
      '/v2/markets': '/',
      '/markets': '/',
      '/watchlist': '/',
      '/portfolio/virtual': '/',
      '/stock/0005.HK': '/',
    }
    for (const [path, target] of Object.entries(targets)) assert.equal(macroRedirectForPath(path), target, path)
    for (const path of ['/', '/today', '/forecast', '/story/s1', '/event/e1', '/about', '/methodology', '/map', '/v2/unknown', '/stock/0005.HK/extra']) {
      assert.equal(macroRedirectForPath(path), null, path)
    }
    globalThis.MACRO_MODE = false
    assert.equal(macroRedirectForPath('/macro'), null)
    const redirectAt = appSource.indexOf('if (macroRedirect) return')
    const scopeAt = appSource.indexOf('const scope = scopeForPath')
    const providerAt = appSource.indexOf('<NewsProvider')
    assert.ok(redirectAt >= 0 && redirectAt < scopeAt && scopeAt < providerAt, '重定向必须先于 scope 计算与 Provider')
    pass('15 个软下线路径目标不变；full 模式不拦截；重定向先于 Provider 水合')
  } finally {
    if (previousMode === undefined) delete globalThis.MACRO_MODE
    else globalThis.MACRO_MODE = previousMode
  }
}

section('F. dirty writer 失败恢复、有界退避与真实 pagehide flush')
{
  let attempts = 0
  const recover = createDebouncedDirtyWriter(() => {
    attempts++
    if (attempts === 1) throw new Error('第一次失败')
  }, 100, { maxRetries: 2, retryBaseMs: 5, retryMaxMs: 10 })
  recover.markDirty()
  assert.equal(recover.flush(), false)
  assert.equal(recover.isDirty(), true)
  await sleep(20)
  assert.equal(attempts, 2, '无后续变更也应自动恢复')
  assert.equal(recover.isDirty(), false)

  let failedAttempts = 0
  const bounded = createDebouncedDirtyWriter(() => {
    failedAttempts++
    throw new Error('持续失败')
  }, 100, { maxRetries: 2, retryBaseMs: 2, retryMaxMs: 4 })
  bounded.markDirty()
  bounded.flush()
  await sleep(25)
  assert.equal(failedAttempts, 3, '首次 + 两次重试后必须停住')
  assert.equal(bounded.isDirty(), true)
  await sleep(10)
  assert.equal(failedAttempts, 3, '达到上限不得失败死循环')

  const previousWindow = globalThis.window
  const previousStorage = globalThis.localStorage
  const previousFetch = globalThis.fetch
  const listeners = new Map()
  const stored = new Map()
  let writeAttempts = 0
  let failuresRemaining = 0
  globalThis.window = {
    addEventListener: (type, fn) => { listeners.set(type, fn) },
    removeEventListener: (type) => { listeners.delete(type) },
    dispatchEvent() {},
  }
  globalThis.localStorage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => {
      writeAttempts++
      if (failuresRemaining > 0) {
        failuresRemaining--
        throw new Error('模拟配额失败')
      }
      stored.set(key, String(value))
    },
    removeItem: (key) => { stored.delete(key) },
  }
  globalThis.fetch = async () => makeResponse({
    body: {
      snapshots: {
        '0005.HK': { price: 10, changePct: 1, asof: '2026-12-08' },
        '0700.HK': { price: 20, changePct: 2, asof: '2026-12-08' },
      },
    },
  })
  try {
    // 仅缩短测试副本的退避时间；生产重试次数、writer 和 pagehide 接线均执行真实源码。
    const testCloseSource = closeSource
      .replace('const CLOSE_PERSIST_RETRY_BASE_MS = 1000', 'const CLOSE_PERSIST_RETRY_BASE_MS = 5')
      .replace('const CLOSE_PERSIST_RETRY_MAX_MS = 4000', 'const CLOSE_PERSIST_RETRY_MAX_MS = 10')
    const withReactStub = replaceModule(testCloseSource, 'react', dataUrl(`
      export const useEffect = () => {}
      export const useState = (initial) => [typeof initial === 'function' ? initial() : initial, () => {}]
    `))
    const withBounded = replaceModule(withReactStub, '@/modules/present/lib/boundedCache', boundedUrl)
    const stock = await importSource(withBounded)
    const batchFetch = globalThis.fetch
    const requests = []
    globalThis.fetch = async (url) => {
      requests.push(url)
      return makeResponse({ status: 429 })
    }
    const single = stock.fetchStockSnapshot('0005.hk')
    assert.equal(single, stock.fetchStockSnapshot('0005.HK'))
    const batch = stock.fetchStockSnapshotsBatch(['0700.HK', '0005.hk', '0700.hk'])
    assert.equal(batch, stock.fetchStockSnapshotsBatch(['0005.HK', '0700.HK']))
    assert.deepEqual(requests, ['/api/stock/snapshot?symbol=0005.hk', '/api/stock/snapshots?tickers=0005.HK%2C0700.HK'])
    assert.equal((await single).status, 429)
    assert.equal((await batch).status, 429)
    globalThis.fetch = async () => { throw new Error('offline') }
    assert.deepEqual(await stock.fetchStockSnapshot('0005.HK'), { ok: false, status: 0, body: null })
    globalThis.fetch = batchFetch
    assert.equal((await stock.fetchStockSnapshotsBatch(['0005.HK', '0700.HK'])).ok, true)
    stock.prefetchStockCloses(['0005.HK'])
    await sleep(20)
    assert.equal(writeAttempts, 0, '600ms 防抖尚未到期')
    assert.ok(listeners.has('pagehide'))
    listeners.get('pagehide')()
    assert.equal(writeAttempts, 1, 'pagehide 必须同步 flush')
    assert.ok(JSON.parse(stored.get('blueline:stock-close-cache:v2')).entries['0005.HK'])

    stock.prefetchStockCloses(['0700.HK'])
    await sleep(20)
    failuresRemaining = 1
    listeners.get('pagehide')()
    assert.equal(writeAttempts, 2, 'pagehide 的同步写尝试失败')
    await sleep(30)
    assert.equal(writeAttempts, 3, '没有新变更也由有限退避恢复')
    const snapshot = JSON.parse(stored.get('blueline:stock-close-cache:v2'))
    assert.ok(snapshot.entries['0005.HK'] && snapshot.entries['0700.HK'])
    pass('失败后无新变更仍恢复；持续失败限 3 次；真实 stockClose pagehide 同步保住快照')
  } finally {
    globalThis.window = previousWindow
    globalThis.localStorage = previousStorage
    globalThis.fetch = previousFetch
  }
}

section('G. 首次加载失败后重试恢复读取和保存')
{
  const getContext = await mountNews([story('recover', '恢复测试', [])], 503)
  assert.ok(getContext().loadError)
  currentState.status = 200
  await getContext().refreshState()
  assert.equal(getContext().loadError, null)
  const writes = postBodies.length
  postStatus = 200
  getContext().updateStory('recover', { title: '恢复后修改' })
  await sleep(10)
  assert.equal(postBodies.length, writes + 1)
  pass('重试成功后可继续保存')
}

section('H. 持久任务只查任务端点，扫描回执只刷新当前视图，断线不重发')
{
  const existing = [event('a'), event('b'), event('c')]
  const getContext = await mountNews([story('saved', '已保存', existing)])
  const before = postBodies.length
  const requests = []
  const originalFetch = globalThis.fetch
  const originalTimeout = globalThis.setTimeout
  const originalSource = globalThis.EventSource
  let stream
  let mode = 'job'
  globalThis.EventSource = class {
    constructor() { stream = this }
    close() { this.closed = true }
  }
  globalThis.setTimeout = (fn, ms, ...args) => {
    const timer = originalTimeout(fn, ms, ...args)
    if (ms === 30_000) timer.unref()
    return timer
  }
  globalThis.fetch = async (url, options = {}) => {
    if (url === '/api/view/lite') return originalFetch(url, options)
    requests.push({ url, options })
    if (url === '/api/sweep') {
      if (mode === 'busy') return makeResponse({ status: 409, body: { code: 'JOB_BUSY', error: 'Target busy' } })
      if (mode === 'lost-post') throw new Error('Reply lost after acceptance')
      if (mode === 'job') return makeResponse({ status: 202, body: { jobId: 'job/a' } })
      if (mode === 'disconnected') stream.onerror()
      else stream.onmessage({ data: JSON.stringify({ phase: 'result', result: { skipped: true } }) })
      return makeResponse({ status: 202, body: { accepted: true } })
    }
    if (url.startsWith('/api/admin/jobs/sweep%3A')) {
      const requestId = 'sweep:' + JSON.parse(requests.at(-2).options.body).progressId
      assert.equal(decodeURIComponent(url.split('/').at(-1)), requestId)
      assert.equal(options.headers['x-admin-token'], 'offline-admin')
      return makeResponse({ body: { id: 'job/b', requestId, status: 'done', result: {
        committed: { storyId: 'saved', addedIds: [], revision: 'v3', merged: 1, replaced: 0 },
      } } })
    }
    if (url === '/api/admin/jobs/job%2Fa') {
      assert.equal(stream.closed, true)
      assert.equal(options.method ?? 'GET', 'GET')
      assert.equal(options.headers['x-admin-token'], 'offline-admin')
      const committed = { storyId: 'saved', addedIds: ['accepted'], revision: 'v2', merged: 0, replaced: 0 }
      return makeResponse({ body: { id: 'job/a', status: 'done', result: { committed, events: [event('raw')] } } })
    }
    return originalFetch(url, options)
  }
  try {
    localValues.set('blueline.admin', 'offline-admin')
    currentState.etag = 'v2'
    currentState.body.stories = [story('saved', '服务端更新', [...existing, event('accepted')])]
    const receipt = await getContext().sweepStory('saved', { backfill: true, skipAutoForecast: true })
    assert.deepEqual(receipt, { ok: true, added: 1 })
    assert.equal(getContext().stories[0].title, '服务端更新')
    assert.deepEqual([...getContext().freshEventIds], ['accepted'])
    const payload = JSON.parse(requests[0].options.body)
    assert.equal(payload.canonical, true)
    assert.equal(payload.skipAutoForecast, true)
    for (mode of ['disconnected', 'skipped']) {
      const reads = stateRequests.length
      const result = await getContext().sweepStory('saved')
      assert.equal(result.ok, false)
      assert.equal(stateRequests.length, reads + 1)
    }
    mode = 'busy'
    assert.equal((await getContext().sweepStory('saved')).busy, true)
    assert.deepEqual(requests.map(r => r.url), ['/api/sweep', '/api/admin/jobs/job%2Fa', '/api/sweep', '/api/sweep', '/api/sweep'])
    mode = 'lost-post'
    assert.deepEqual(await getContext().sweepStory('saved'), { ok: true, added: 0 })
    assert.equal(requests.length, 7)
    assert.equal(requests.at(-1).options.method ?? 'GET', 'GET')
    assert.equal(postBodies.length, before)
    pass('服务端回执不回写、不再次预测，跳过与断线只重新读取')
  } finally {
    localValues.delete('blueline.admin')
    globalThis.EventSource = originalSource
    globalThis.setTimeout = originalTimeout
    globalThis.fetch = originalFetch
  }
}

section('I. v2 部分写入成功后禁止回放旧协议')
{
  const { flushWriteFace } = await import('../src/modules/present/lib/writeFace.ts')
  const originalFetch = globalThis.fetch
  const writes = []
  globalThis.fetch = async (url) => {
    if (url === '/api/v2/meta') return makeResponse({ body: { writeFace: { enabled: true, version: 1, legacyMerge: true } } })
    writes.push(url)
    if (url.endsWith('/b')) throw new Error('连接中断')
    return makeResponse({ status: 200 })
  }
  try {
    const result = await flushWriteFace({
      changed: [], removeStoryIds: ['a', 'b'], removeEventIds: {},
      sendSources: false, sources: [], prevSourcesSig: '', merges: [],
    })
    assert.deepEqual(writes, ['/api/v2/stories/a', '/api/v2/stories/b'])
    assert.equal(result.mode, 'blocked')
    pass('提交后连接中断不会触发旧协议回放')
  } finally {
    globalThis.fetch = originalFetch
  }
}

activeRuntime?.unmount()
console.log('\nPASS：独立校验前端阻断修复回归全部通过（零真实网络、零数据库）')
