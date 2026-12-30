#!/usr/bin/env node
// 前端长期运行核心回归：纯内存/短定时器，零网络、零服务、零数据库、零写库。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { BoundedCache, createDebouncedDirtyWriter } from '../src/modules/present/lib/boundedCache.ts'

const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const newsSource = readFileSync(new URL('../src/modules/present/store/newsStore.tsx', import.meta.url), 'utf8')
const querySource = readFileSync(new URL('../src/modules/present/hooks/useV2Query.ts', import.meta.url), 'utf8')
const closeSource = readFileSync(new URL('../src/modules/present/lib/stockCloseStore.ts', import.meta.url), 'utf8')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const pass = (name) => console.log(`  ok  ${name}`)
const section = (name) => console.log(`\n── ${name} ──`)
const extract = (source, start, end) => {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, `源码锚点失效：${start}`)
  return source.slice(from, to)
}
const importTs = async (snippet) => {
  const js = ts.transpileModule(snippet, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
}

section('A. 懒加载一次性刷新标记（动态）')
{
  const snippet = extract(appSource, 'function lazyPage', '/**\n * 终端落地重定向')
    .replace('function lazyPage', 'export function lazyPage')
  const previous = Object.fromEntries(['lazy', 'beginRouteLoad', 'endRouteLoad', 'sessionStorage', 'window'].map((k) => [k, globalThis[k]]))
  const store = new Map()
  let reloads = 0
  globalThis.lazy = (loader) => loader
  globalThis.beginRouteLoad = () => {}
  globalThis.endRouteLoad = () => {}
  globalThis.sessionStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, value) },
    removeItem: (key) => { store.delete(key) },
  }
  globalThis.window = { location: { reload: () => { reloads++ } } }
  try {
    const { lazyPage } = await importTs(snippet)
    const failure = new Error('chunk missing')
    const failing = lazyPage(() => Promise.reject(failure))
    await assert.rejects(failing(), /chunk missing/)
    assert.equal(reloads, 1)
    assert.equal(store.get('blueline:chunk-reload'), '1')
    await assert.rejects(failing(), /chunk missing/)
    assert.equal(reloads, 1, '同会话第二次失败不得再次整页刷新')
    const succeeding = lazyPage(() => Promise.resolve({ default: () => null }))
    await succeeding()
    assert.equal(store.has('blueline:chunk-reload'), false, '只有动态 import 成功才清标记')
    await assert.rejects(failing(), /chunk missing/)
    assert.equal(reloads, 2, '成功加载后才重新获得一次自动刷新机会')
    assert.equal((appSource.match(/sessionStorage\.removeItem\('blueline:chunk-reload'\)/g) ?? []).length, 1,
      'App mount 不得另有清标记路径')
    pass('首次失败刷新一次、二次失败不刷新、import 成功才清标记')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
}

section('B. scoped 同步与主状态统一调度（静态接线）')
{
  const polling = extract(newsSource, '// scoped view 与全量页', '// ── -b')
  assert.ok(polling.includes('if (!hydrated || isV2Page) return'))
  assert.ok(!polling.includes('liveStatus'))
  assert.ok(polling.includes('void requestStateSync()'))
  const sse = extract(newsSource, '// v2 SSE 与健康检查解耦', '// Save (debounced)')
  assert.ok(sse.includes("new EventSource('/api/v2/stream')"))
  assert.ok(sse.includes('if (!hydrated || isV2Page) return'))
  assert.ok(!sse.includes('liveStatus'))
  assert.ok(sse.includes('void requestStateSync()'))
  const lifecycle = extract(newsSource, 'const scheduler = useRef', '/** 手动、60s')
  assert.match(lifecycle, /useLayoutEffect[\s\S]*createTrailingSingleFlight[\s\S]*scheduler.current = stateSync/)
  assert.match(lifecycle, /return \(\) => \{\s*scheduler.current = null\s*stateSync.cancel\(\)/)
  assert.ok(lifecycle.includes('scheduler.current?.request(options)'))
  const sync = extract(newsSource, 'const syncState = useCallback', 'const scheduler = useRef')
  assert.ok(sync.includes('signal,'))
  assert.ok(sync.includes('if (!isCurrent()'))
  assert.ok(sync.includes("pushLog(options?.manual"))
  pass('health 不闸 scoped 轮询/SSE；/v2 排除保留；取消与响应序号接线在位')
}

section('C. single-flight + trailing-run + 取消迟到响应（动态）')
{
  const schedulerSnippet = extract(querySource, 'export interface SingleFlightContext', '// 轻量服务端查询缓存')
  const { createTrailingSingleFlight } = await importTs(schedulerSnippet)
  const runs = []
  const gates = []
  let active = 0
  let maxActive = 0
  const scheduler = createTrailingSingleFlight(async (options) => {
    runs.push(options)
    active++
    maxActive = Math.max(maxActive, active)
    const gate = deferred()
    gates.push(gate)
    await gate.promise
    active--
  }, 5, (previous, next) => ({ force: Boolean(previous?.force || next?.force) }))
  const first = scheduler.request({ force: false })
  await sleep(15)
  assert.equal(runs.length, 1)
  const second = scheduler.request({ force: false })
  const third = scheduler.request({ force: true })
  await sleep(15)
  assert.equal(runs.length, 1, '在飞期间只登记尾随，不并发发请求')
  gates[0].resolve()
  await sleep(15)
  assert.equal(runs.length, 2, '多个在飞期触发合并成一次 trailing-run')
  assert.deepEqual(runs[1], { force: true })
  gates[1].resolve()
  await Promise.all([first, second, third])
  assert.equal(maxActive, 1)
  assert.equal(runs.length, 2)
  pass('在飞请求最多 1 个；触发合并；尾随结束后等待方才完成')

  const state = []
  const gate = deferred()
  let context
  const cancellable = createTrailingSingleFlight(async (_options, ctx) => {
    context = ctx
    await gate.promise
    if (ctx.isCurrent()) state.push('旧响应')
  }, 1)
  const pending = cancellable.request()
  await sleep(10)
  assert.ok(context)
  cancellable.cancel()
  state.push('新状态')
  assert.equal(context.signal.aborted, true)
  assert.equal(context.isCurrent(), false)
  gate.resolve()
  await pending
  await sleep(0)
  assert.deepEqual(state, ['新状态'])
  pass('卸载取消 AbortController；旧响应守卫阻止覆盖新状态')
}

section('D. 有界缓存不丢脏覆盖（动态 + 静态接线）')
{
  const dirty = new Set(['dirty'])
  const cache = new BoundedCache(2, { canEvict: (key) => !dirty.has(key) })
  cache.set('dirty', { events: ['本地未保存编辑'] })
  cache.set('clean-1', { events: ['可重取 1'] })
  cache.set('clean-2', { events: ['可重取 2'] })
  assert.equal(cache.has('clean-1'), false)
  assert.deepEqual(cache.get('dirty'), { events: ['本地未保存编辑'] })
  cache.set('clean-3', { events: ['可重取 3'] })
  assert.equal(cache.has('dirty'), true)
  assert.equal(cache.has('clean-3'), true)
  assert.equal(cache.size, 2)
  dirty.add('also-dirty')
  cache.set('also-dirty', { events: ['删除 tombstone'] })
  assert.equal(cache.has('dirty'), true)
  assert.equal(cache.has('also-dirty'), true)
  const pinnedDirty = new Set(['pinned-a', 'pinned-b'])
  const pinnedCache = new BoundedCache(1, { canEvict: (key) => !pinnedDirty.has(key) })
  pinnedCache.set('pinned-a', ['A'])
  pinnedCache.set('pinned-b', ['B'])
  assert.equal(pinnedCache.size, 2, '全部脏时安全优先于容量')
  pinnedDirty.delete('pinned-a')
  pinnedCache.trim()
  assert.equal(pinnedCache.size, 1)
  assert.equal(pinnedCache.has('pinned-b'), true)
  pass('全局容量淘汰真实发生；脏项全保留，保存后 trim 立即恢复上限')

  const requested = new Set(['a', 'b', 'c'])
  const details = new BoundedCache(2, { onEvict: (key) => requested.delete(key) })
  details.set('a', { detail: 1 })
  details.set('b', { detail: 2 })
  details.set('c', { detail: 3 })
  assert.equal(details.has('a'), false)
  assert.equal(requested.has('a'), false)
  assert.equal(details.size, 2)
  pass('详情淘汰同步清 requested，可重取而非永久封锁')

  assert.ok(newsSource.includes('canEvict: (storyId) => !dirtyEventStoryIds.has(storyId)'))
  assert.ok(newsSource.includes('onEvict: (storyId) => { detailRequestedRef.delete(storyId) }'))
  assert.ok(newsSource.includes('if (dirtyEventStoryIds.get(id) === version) dirtyEventStoryIds.delete(id)'))
  assert.ok(querySource.includes('new BoundedCache<string, CacheEntry<unknown>>(V2_QUERY_CACHE_LIMIT)'))
  pass('events/detail/useV2Query 均接入同一容量机制；保存版本核对在位')
}

section('E. 股票订阅引用计数（动态）')
{
  const refSnippet = extract(closeSource, 'export function createSymbolRefCounts()', '// ── 模块级缓存')
  const { createSymbolRefCounts } = await importTs(refSnippet)
  const refs = createSymbolRefCounts()
  const releaseList = refs.subscribe(['0005.HK', '0700.HK'])
  const releaseOverview = refs.subscribe(['0005.HK'])
  releaseList()
  assert.equal(refs.wanted.has('0005.HK'), true, '另一订阅者仍持有 0005.HK')
  assert.equal(refs.wanted.has('0700.HK'), false)
  releaseList()
  assert.equal(refs.wanted.has('0005.HK'), true, '重复释放不得扣成负数')
  releaseOverview()
  assert.equal(refs.wanted.size, 0)
  pass('同 symbol 多订阅者按计数求并集；任一卸载不误删其他订阅')
}

section('F. dirty 才持久化且防抖（动态 + 静态接线）')
{
  let writes = 0
  const writer = createDebouncedDirtyWriter(() => { writes++ }, 5)
  assert.equal(writer.flush(), false)
  assert.equal(writes, 0, '空轮询不得写')
  writer.markDirty()
  writer.markDirty()
  await sleep(15)
  assert.equal(writes, 1, '连续 dirty 合并为一次写入')
  assert.equal(writer.flush(), false)
  assert.equal(writes, 0 + 1)
  writer.markDirty()
  assert.equal(writer.flush(), true)
  assert.equal(writes, 2)
  writer.flush()
  assert.equal(writes, 2)
  const runQueue = extract(closeSource, 'async function runQueue()', '/** 手动重试')
  assert.ok(!runQueue.includes('persistCloses()'), 'runQueue 空收尾不得全量写快照')
  assert.ok(closeSource.includes('const closePersistWriter = createDebouncedDirtyWriter'))
  assert.ok(closeSource.includes('new BoundedCache<string, CloseEntry>(CLOSE_HISTORY_LIMIT)'))
  assert.ok(closeSource.includes('new BoundedCache<string, number>(CLOSE_HISTORY_LIMIT)'))
  pass('无 dirty 写入为 0；连续变更多次标脏只写一次；历史容器有界')
}

console.log('\nPASS：前端长期运行核心回归全部通过（零网络、零数据库）')
