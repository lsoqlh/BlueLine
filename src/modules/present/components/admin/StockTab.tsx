/**
 * 个股管理：
 * 单股操作区——查找/添加跟踪个股 + 三动作（回填 / 事件预测 / 基本面分析）
 * + 一键全流程（回填→事件预测→基本面分析，回填走 SSE 实时进度）。
 * 多股批量化——批量添加（换行/逗号/空格分隔，逐条校验 SITE_TICKER_RE + 核心市场）、
 * 搜索结果 checkbox 多选 + 全选、多股一键全流程（自动含添加 + 409 锁重试；
 * worker pool 并发 4 路—— 原全并行无上限 → 对齐
 * scripts/pipeline-batch-*.mjs 的 pool 模式）。
 * 「任务与采集」tab 已精简为纯后台任务状态。
 * opsData 可选注入（api/admin/ops）：选中个股的服务器任务状态对齐 tasks.active/recent，
 * 与 SSE 进度互补；ops 端点故障时缺失降级，本 tab 不依赖它。
 *
 * 端点契约（前端只消费）：
 * - 回填复用 newsStore.sweepStory（与时间线手动补全同一条路：SSE 进度、前端去重合并、
 * 持久化、活动日志），只是附加 onProgress 进度回显 + skipAutoForecast 防双份预测花费。
 * - /api/story/forecast（同步端点）：事件预测生成。
 * - /api/story/analysis（同步端点）：基本面分析备忘录。
 * - /api/admin/add-stock（幂等）：仅核心市场 ticker（.SS/.SZ/.AX/.HK），
 * 非核心市场由服务端 400 code=TICKER_NOT_CORE_MARKET 裁决。
 *
 * 口径红线：
 * - 选中股守卫：动作运行中允许切股浏览，但状态/进度只写给发起时的
 * 那只股；一键全流程切股后中止剩余步骤（防无人认领的 LLM 花费）；在飞计数
 * （inflight）跨切股保持，防旧流水线在飞时并发启动第二条流水线。
 * - 多股全流程与单股动作互斥（batchBusy 与 anyRunning 双向守卫），不写单股选中状态。 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNews } from '@/modules/present/store/newsStore'
import { storyKindOf, isCoreMarketTicker } from '../../../../../server/modules/process/stock-topics.mjs'
import { adminHeaders } from '@/modules/present/lib/api'
import { stockCategoryOf, stockNameOf } from '@/modules/present/components/terminal/terminalData'
import { cn } from '@/modules/present/lib/utils'
import type { Story, StoryForecast } from '@/types/news'
import { fmtTime } from './fmt'
import { AdminButton, SectionCard } from './ui'
import type { OpsData } from './useOpsData'

type ActionKey = 'backfill' | 'forecast' | 'analysis'
type ActionStatus = { status: 'idle' | 'running' | 'done' | 'error' | 'skipped'; text: string }
const IDLE: ActionStatus = { status: 'idle', text: '' }
const ACTION_LABELS: Record<ActionKey, string> = {
  backfill: '回填',
  forecast: '事件预测',
  analysis: '基本面分析',
}
/** 预测/分析同步端点无 SSE 通道（Cloudflare 100s 上限）：90s 客户端超时主动放弃等待。 */
const SYNC_FETCH_TIMEOUT_MS = 90_000

const MARKET_LABELS: Record<string, string> = { hk: '港股', ax: 'ASX', cn: 'A股' }

type AddMsg = { tone: 'error' | 'success' | 'info'; text: string }

/** 回填 SSE phase → 一行中文进度文案（与 newsStore.runSweepStory 的 pushLog 同款措辞）。 */
function sweepProgressText(p: { phase: string } & Record<string, unknown>): string {
  switch (p.phase) {
    case 'retrieve':
      if (typeof p.window === 'number' && p.window > 0) return `检索窗口 ${p.window}/${p.total}（${p.range}），累计 ${p.found} 篇`
      return `正在检索新闻（${p.range}）…`
    case 'retrieve-done':
      return `检索完成：${p.found} 篇文章，交给 AI 提取事件…`
    case 'cache':
      return `命中回填缓存：复用 ${p.reused} 篇，仅从 ${p.since} 起增量抓取`
    case 'structure':
      if (typeof p.chunk === 'number' && p.chunk > 0) return `结构化批次 ${p.chunk}/${p.total}，新增 ${p.added} 条（累计 ${p.events} 条）`
      return '结构化提取中…'
    case 'retry':
      return `AI 服务繁忙，${Math.round(Number(p.waitMs) / 1000)} 秒后重试（第 ${p.attempt}/${p.max} 次）…`
    default:
      return ''
  }
}

/** 带 90s 超时的 fetch（预测/分析同步端点无 SSE，Cloudflare 100s 上限前主动放弃）。 */
function fetchWithTimeout(input: string, init: RequestInit): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), SYNC_FETCH_TIMEOUT_MS)
  return fetch(input, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer))
}

const TIMEOUT_TEXT = '请求超时（90s）：服务器仍在后台处理，可稍后刷新查看结果'

// ── 多股批量化（修订）────────────────
// 批量添加 + 多股一键全流程。409 锁重试模式参考 scripts/pipeline-batch-*.mjs
// （同款四步链路）； 起并发改为 worker pool 上限 4（原 Promise.all 全并行
// 无上限，预测/分析同步端点 90s 超时 + 回填 LLM 并发闸会被打满）。

/** 与服务端 index.mjs SITE_TICKER_RE 同口径。 */
const SITE_TICKER_RE = /^[A-Z0-9.^=-]{1,16}(?:\.[A-Z]{1,4})?$/
/** 核心市场第二关直接复用服务端 isCoreMarketTicker（与 /api/admin/add-stock 裁决同源，浏览器内无 env 覆盖）。 */

/** 输入串 → 去重 ticker 列表（换行/逗号/空格/中文分隔符均可）。 */
function parseTickerList(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const tok of raw.split(/[\s,，;；、]+/)) {
    const t = tok.trim().toUpperCase()
    if (!t || seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out
}

function validCoreTicker(t: string): boolean {
  return SITE_TICKER_RE.test(t) && isCoreMarketTicker(t)
}

type StepState = { status: 'idle' | 'running' | 'done' | 'error' | 'skipped'; text: string }
const STEP_IDLE: StepState = { status: 'idle', text: '' }
type BatchStepKey = 'add' | 'backfill' | 'forecast' | 'analysis'
const BATCH_STEP_LABELS: Record<BatchStepKey, string> = { add: '添加', backfill: '回填', forecast: '预测', analysis: '分析' }
type BatchRowState = {
  ticker: string
  add: StepState
  backfill: StepState
  forecast: StepState
  analysis: StepState
  overall: 'pending' | 'running' | 'done' | 'aborted'
}
const newBatchRow = (t: string): BatchRowState => ({
  ticker: t,
  add: STEP_IDLE,
  backfill: STEP_IDLE,
  forecast: STEP_IDLE,
  analysis: STEP_IDLE,
  overall: 'pending',
})
/** 批量添加汇总（成功新建 / 已存在 / 失败 / 校验失败逐条列出）。 */
type AddSummary = {
  created: { t: string; name: string }[]
  exists: { t: string; name: string }[]
  errors: { t: string; error: string }[]
  invalid: string[]
}
/** 409 锁忙错误文案（服务端 beginTask / per-story 锁），命中才退避重试。 */
const isLockBusy = (err?: string) => Boolean(err && /正在被后台任务刷新|任务已在运行/.test(err))

/** 并发上限：原全并行 Promise.all 无并发上限 →
 * worker pool 4 路，与 pipeline-batch 脚本 --concurrency 默认档对齐。 */
const BATCH_CONCURRENCY = 4

/** 简单 worker pool：并发上限内逐条消费（与 scripts/pipeline-batch-*.mjs
 * worker 同款模式；fn 内部自吞异常，pool 不因单条失败整批 reject）。 */
async function runPool<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const item = items[cursor++]
      if (item === undefined) return
      await fn(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, items.length) }, () => worker()))
}

export default function StockTab({ opsData }: { opsData?: OpsData | null }) {
  const { stories, sweepStory, refreshState, ensureStoryDetail } = useNews()

  // 搜索选股（全部 tracked 个股；未跟踪的 ticker 在空态提示先添加）
  const [q, setQ] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = useMemo(
    () => stories.find((s) => s.id === selectedId && storyKindOf(s) === 'stock') ?? null,
    [stories, selectedId],
  )
  // -b：本 tab 的选中股信息行读 story.analysis（基本面分析时间）与 story.record（战绩）
  // 服务端 `?detail=omit` 形态下这两段不在 /api/state 里（会误显示「无基本面分析」）→
  // 选中股变化时按需补取一次该 story 详情。defaultDetail='full' 时是 no-op（零请求）。
  useEffect(() => {
    if (selectedId) void ensureStoryDetail(selectedId)
  }, [selectedId, ensureStoryDetail])
  // 选中股守卫：动作运行中允许切股浏览，但状态/进度只写给发起时的那只股
  // （否则进行中/完成状态会串台渲染到新选中的股名下）。
  const selectedIdRef = useRef<string | null>(null)
  const selectStock = (id: string | null) => {
    selectedIdRef.current = id
    setSelectedId(id)
    resetActions()
    setPipeline(null)
  }
  /** 发起时选中的股仍是当前选中股时，才允许写状态（防止跨股串台）。 */
  const writesFor = (storyId: string) => selectedIdRef.current === storyId

  // 添加新股（POST /api/admin/add-stock，幂等；支持多只批量粘贴）
  const [addTicker, setAddTicker] = useState('')
  const [addBusy, setAddBusy] = useState(false)
  const [addMsg, setAddMsg] = useState<AddMsg | null>(null)
  const [addSummary, setAddSummary] = useState<AddSummary | null>(null)

  // 多股选择（搜索结果 checkbox 多选 + 全选；ticker 为单位，与单股选中互不干扰）
  const [selectedTickers, setSelectedTickers] = useState<Set<string>>(new Set())
  const [batchRows, setBatchRows] = useState<Record<string, BatchRowState>>({})
  const [batchBusy, setBatchBusy] = useState(false)

  // 三动作状态 + 一键流水线 + 在飞计数（inflight 跨切股保持，防并发双流水线）
  const [actions, setActions] = useState<Record<ActionKey, ActionStatus>>({
    backfill: IDLE,
    forecast: IDLE,
    analysis: IDLE,
  })
  const [pipeline, setPipeline] = useState<{ step: number; stepLabel: string; detail: string } | null>(null)
  const [inflight, setInflight] = useState(0)

  const stockStories = useMemo(() => stories.filter((s) => storyKindOf(s) === 'stock'), [stories])
  const kw = q.trim().toLowerCase()
  const matches = useMemo(() => {
    if (!kw) return []
    return stockStories
      .filter((s) => (s.tickers?.[0] ?? '').toLowerCase().includes(kw) || stockNameOf(s).toLowerCase().includes(kw))
      .slice(0, 10)
  }, [kw, stockStories])

  // 后端任务状态对齐（/api/admin/ops tasks，key 形如 `sweep:<storyId>`/`forecast:<storyId>`）：
  // 与 SSE 进度互补——SSE 断开或同步端点（预测/分析）无 SSE 通道时，仍能从
  // tasks.active/recent 恢复「服务器正在/刚完成什么」。opsData 缺失（ops 端点故障）时静默降级。
  const opsActiveForSelected = useMemo(
    () => (selectedId ? (opsData?.tasks?.active ?? []).filter((t) => t.key.includes(selectedId)) : []),
    [opsData, selectedId],
  )
  const opsRecentForSelected = useMemo(
    () => (selectedId ? (opsData?.tasks?.recent ?? []).filter((t) => t.key.includes(selectedId)).slice(0, 3) : []),
    [opsData, selectedId],
  )

  const anyRunning = inflight > 0

  // ── 多股选择（checkbox 多选 + 全选，ticker 为单位）──────────────────────────
  const toggleTicker = (t: string) => {
    setSelectedTickers((prev) => {
      const next = new Set(prev)
      if (next.has(t)) next.delete(t)
      else next.add(t)
      return next
    })
  }
  const allMatchesSelected = matches.length > 0 && matches.every((s) => selectedTickers.has(s.tickers?.[0] ?? ''))
  const toggleAllMatches = () => {
    setSelectedTickers((prev) => {
      const next = new Set(prev)
      if (allMatchesSelected) matches.forEach((s) => next.delete(s.tickers?.[0] ?? ''))
      else matches.forEach((s) => { const t = s.tickers?.[0] ?? ''; if (t) next.add(t) })
      return next
    })
  }
  const clearSelectedTickers = () => setSelectedTickers(new Set())

  // 批量添加按钮文案：合法只数（逐条校验后）。
  const parsedAdd = useMemo(() => {
    const tokens = parseTickerList(addTicker)
    return { tokens, valid: tokens.filter(validCoreTicker) }
  }, [addTicker])

  const setAction = (key: ActionKey, s: ActionStatus) => setActions((prev) => ({ ...prev, [key]: s }))
  const resetActions = () => setActions({ backfill: IDLE, forecast: IDLE, analysis: IDLE })
  /** 动作入口/出口在飞计数（对称增减；跨切股保持 true 防并发重入）。 */
  const beginAction = () => setInflight((n) => n + 1)
  const endAction = () => setInflight((n) => Math.max(0, n - 1))

  /** 单只 POST /api/admin/add-stock（幂等），批量添加逐只复用。 */
  const postAddStock = async (ticker: string): Promise<{ ok: boolean; alreadyExists?: boolean; name?: string; error?: string }> => {
    try {
      const res = await fetch('/api/admin/add-stock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders() },
        body: JSON.stringify({ ticker }),
      })
      const out = await res.json().catch(() => null)
      if (res.status === 401) return { ok: false, error: '无权限' }
      if (!res.ok) {
        return {
          ok: false,
          error: out?.code === 'TICKER_NOT_CORE_MARKET'
            ? '仅支持 A股(.SS/.SZ)/ASX(.AX)/港股(.HK)'
            : String(out?.error ?? `添加失败（HTTP ${res.status}）`),
        }
      }
      return { ok: true, alreadyExists: Boolean(out?.alreadyExists), name: out?.name_zh ?? out?.name ?? ticker }
    } catch {
      return { ok: false, error: '网络错误，添加失败' }
    }
  }

  const addStock = async () => {
    const t = addTicker.trim().toUpperCase()
    if (!t || addBusy) return
    setAddBusy(true)
    setAddMsg(null)
    setAddSummary(null)
    try {
      const r = await postAddStock(t)
      if (!r.ok) { setAddMsg({ tone: 'error', text: r.error ?? '添加失败' }); return }
      if (r.alreadyExists) {
        setAddMsg({ tone: 'info', text: `「${t}」已在跟踪（${r.name}）` })
        // 已存在 → 直接定位到该股搜索结果，方便选中操作
        setQ(t)
      } else {
        setAddMsg({ tone: 'success', text: `已添加 ${r.name}（${t}），开始跟踪。在左侧搜索框选中后即可操作。` })
        setAddTicker('')
        setQ(t)
      }
      // 立即同步 /api/state，新个股进列表（与轮询同口径防脏合并）。
      // evenIfDirty：添加是管理员刚写的库，拉取失败时退化为当前列表（仍可搜索已存在个股）。
      await refreshState({ evenIfDirty: true })
    } catch {
      setAddMsg({ tone: 'error', text: '网络错误，添加失败' })
    } finally {
      setAddBusy(false)
    }
  }

  /** 批量添加多只：逐条校验（SITE_TICKER_RE + 核心市场）→ 逐只幂等 POST，汇总逐条列出。 */
  const addBatch = async () => {
    const tokens = parseTickerList(addTicker)
    const valid = tokens.filter(validCoreTicker)
    const invalid = tokens.filter((t) => !validCoreTicker(t))
    if (!valid.length) {
      setAddMsg({ tone: 'error', text: '没有合法 ticker（仅 A股 .SS/.SZ、ASX .AX、港股 .HK）' })
      return
    }
    setAddBusy(true)
    setAddMsg(null)
    setAddSummary(null)
    try {
      const results = await Promise.all(valid.map(async (t) => ({ t, ...(await postAddStock(t)) })))
      const created = results.filter((r) => r.ok && !r.alreadyExists).map((r) => ({ t: r.t, name: r.name ?? r.t }))
      const exists = results.filter((r) => r.ok && r.alreadyExists).map((r) => ({ t: r.t, name: r.name ?? r.t }))
      const errors = results.filter((r) => !r.ok).map((r) => ({ t: r.t, error: r.error ?? '未知错误' }))
      setAddSummary({ created, exists, errors, invalid })
      setAddMsg({
        tone: errors.length ? 'error' : 'success',
        text: `批量添加完成：新建 ${created.length} 只、已存在 ${exists.length} 只${errors.length ? `、失败 ${errors.length} 只` : ''}${invalid.length ? `、校验失败 ${invalid.length} 条` : ''}`,
      })
      setAddTicker('')
      await refreshState({ evenIfDirty: true })
    } catch {
      setAddMsg({ tone: 'error', text: '网络错误，批量添加失败' })
    } finally {
      setAddBusy(false)
    }
  }

  /** 输入框提交路由：单只走旧交互（定位搜索结果），多只走批量添加。 */
  const submitAdd = () => {
    const tokens = parseTickerList(addTicker)
    if (tokens.length <= 1) void addStock()
    else void addBatch()
  }

  // 回填：走 newsStore.sweepStory（SSE 进度、去重合并、持久化同一条路）。
  // 始终 skipAutoForecast：本 tab 三钮设计中预测是显式步骤（事件预测按钮），
  // 若沿用扫后静默自动预测，用户再手动点一次会双份 LLM 花费。
  const runBackfill = async (story: Story, inPipeline: boolean) => {
    beginAction()
    try {
      if (!writesFor(story.id)) return { ok: false, error: '已切换个股，操作中止' } as const
      setAction('backfill', { status: 'running', text: '回填进行中…' })
      const outcome = await sweepStory(story.id, {
        backfill: true,
        skipAutoForecast: true,
        onProgress: (p) => {
          const text = sweepProgressText(p)
          if (!text || !writesFor(story.id)) return
          if (inPipeline) setPipeline((prev) => (prev ? { ...prev, detail: text } : prev))
          else setAction('backfill', { status: 'running', text })
        },
      })
      if (!writesFor(story.id)) return outcome
      if (outcome.ok) {
        await refreshState({ evenIfDirty: true })
        if (!writesFor(story.id)) return outcome
        setAction('backfill', {
          status: 'done',
          text: outcome.added != null ? `回填完成：新增 ${outcome.added} 条事件` : '回填完成（无新增事件）',
        })
      } else {
        setAction('backfill', { status: 'error', text: `回填失败：${outcome.error ?? '未知错误'}` })
      }
      return outcome
    } finally {
      endAction()
    }
  }

  // 事件预测：/api/story/forecast（同步端点）。
  const runForecast = async (story: Story): Promise<{ ok: boolean; forecast: StoryForecast | null }> => {
    beginAction()
    try {
      if (!writesFor(story.id)) return { ok: false, forecast: null }
      setAction('forecast', { status: 'running', text: '事件预测生成中…' })
      const res = await fetchWithTimeout('/api/story/forecast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders() },
        body: JSON.stringify({ storyId: story.id }),
      })
      const out = await res.json().catch(() => null)
      if (!res.ok) {
        if (writesFor(story.id)) {
          const err = String(out?.error ?? `HTTP ${res.status}`)
          setAction('forecast', {
            status: out?.code === 'FORECAST_THRESHOLD' ? 'skipped' : 'error',
            text: `事件预测：${err}`,
          })
        }
        return { ok: false, forecast: null }
      }
      await refreshState({ evenIfDirty: true })
      if (!writesFor(story.id)) return { ok: true, forecast: (out?.forecast ?? null) as StoryForecast | null }
      const forecast = (out?.forecast ?? null) as StoryForecast | null
      if (!forecast) {
        setAction('forecast', { status: 'skipped', text: '事件预测未落库：全部条目被置信/价值闸门拦截（预测已清空）' })
        return { ok: true, forecast: null }
      }
      const n = forecast.events?.length ?? 0
      setAction('forecast', {
        status: 'done',
        text: n > 0
          ? `完成：生成 ${n} 条后续动向预测`
          : '完成：模型未给出有把握的事件预测',
      })
      return { ok: true, forecast }
    } catch (err) {
      if (writesFor(story.id)) {
        const aborted = err instanceof DOMException && err.name === 'AbortError'
        setAction('forecast', { status: 'error', text: `事件预测失败：${aborted ? TIMEOUT_TEXT : String(err)}` })
      }
      return { ok: false, forecast: null }
    } finally {
      endAction()
    }
  }

  // 基本面分析：/api/story/analysis（同步端点，仅个股页适用）。
  const runAnalysis = async (story: Story) => {
    beginAction()
    try {
      if (!writesFor(story.id)) return
      setAction('analysis', { status: 'running', text: '基本面分析生成中…' })
      const res = await fetchWithTimeout('/api/story/analysis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders() },
        body: JSON.stringify({ storyId: story.id }),
      })
      const out = await res.json().catch(() => null)
      if (!res.ok) {
        if (writesFor(story.id)) setAction('analysis', { status: 'error', text: `基本面分析失败：${String(out?.error ?? `HTTP ${res.status}`)}` })
        return
      }
      await refreshState({ evenIfDirty: true })
      if (!writesFor(story.id)) return
      setAction('analysis', {
        status: 'done',
        text: `完成：${out?.analysis?.sections?.length ?? 0} 个章节${out?.analysis?.summary ? '（含总评）' : ''}`,
      })
    } catch (err) {
      if (writesFor(story.id)) {
        const aborted = err instanceof DOMException && err.name === 'AbortError'
        setAction('analysis', { status: 'error', text: `基本面分析失败：${aborted ? TIMEOUT_TEXT : String(err)}` })
      }
    } finally {
      endAction()
    }
  }

  // 一键全流程：回填 → 事件预测 → 基本面分析。
  // 切股（writesFor 失效）或回填失败→ 中止剩余步骤，不再烧 LLM。
  const runPipeline = async (story: Story) => {
    beginAction()
    try {
      resetActions()
      setPipeline({ step: 0, stepLabel: '回填', detail: '启动…' })
      const bf = await runBackfill(story, true)
      if (!writesFor(story.id)) return // 切股：中止，剩余步骤不执行
      if (!bf.ok) {
        // 回填失败：时间线未补齐，继续预测质量打折，中止并明示
        setAction('forecast', { status: 'skipped', text: '回填失败，已中止' })
        setAction('analysis', { status: 'skipped', text: '回填失败，已中止' })
        setPipeline(null)
        return
      }
      setPipeline({ step: 1, stepLabel: '事件预测', detail: '' })
      await runForecast(story)
      if (!writesFor(story.id)) return
      setPipeline({ step: 2, stepLabel: '基本面分析', detail: '' })
      await runAnalysis(story)
      if (!writesFor(story.id)) return
      setPipeline(null)
    } finally {
      endAction()
    }
  }

  // ── 多股一键全流程（并发收敛）──────────
  // 参考 scripts/pipeline-batch-*.mjs：worker pool（并发 4 路）+ 409 锁忙退避
  // 重试（5 次，8s→30s 递增）。每只独立跑 添加(幂等)→回填(sweepStory)→事件预测
  // (/api/story/forecast)→基本面分析(/api/story/analysis)，互不等待。
  // 与单股「一键全流程」同口径：回填始终 skipAutoForecast（预测是显式步骤）
  // 回填失败中止后续、预测 400 FORECAST_THRESHOLD 视为跳过（不烧配额）
  // 单只异常自吞（abortRow 只写本行）、SSE 进度连接中断不计为回填失败。

  const patchRow = (t: string, patch: Partial<BatchRowState>) => {
    setBatchRows((prev) => (prev[t] ? { ...prev, [t]: { ...prev[t], ...patch } } : prev))
  }

  /** 回填（走 newsStore.sweepStory 同一条路：SSE 进度、去重合并、持久化），409 锁忙退避重试。 */
  const sweepWithLockRetry = async (story: Story, ticker: string): Promise<{ ok: boolean; added?: number; error?: string }> => {
    let last: { ok: boolean; added?: number; error?: string } = { ok: false, error: '未知错误' }
    for (let attempt = 1; attempt <= 5; attempt++) {
      const outcome = await sweepStory(story.id, {
        backfill: true,
        skipAutoForecast: true,
        onProgress: (p) => {
          const text = sweepProgressText(p)
          if (text) patchRow(ticker, { backfill: { status: 'running', text } })
        },
      })
      if (outcome.ok || !isLockBusy(outcome.error)) return outcome
      last = outcome
      const wait = attempt === 1 ? 8000 : Math.min(30_000, 8000 * attempt)
      patchRow(ticker, { backfill: { status: 'running', text: `服务器锁忙（第 ${attempt} 次重试），${Math.round(wait / 1000)}s 后重试…` } })
      await new Promise((r) => setTimeout(r, wait))
    }
    return last
  }

  /** 同步端点（forecast/analysis）带 90s 超时 + 409 锁忙退避重试。 */
  const fetchWithLockRetry = async (
    path: string,
    body: unknown,
    onRetry?: (waitMs: number, attempt: number) => void,
  ): Promise<Response> => {
    let last: Response | null = null
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await fetchWithTimeout(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders() },
        body: JSON.stringify(body),
      })
      if (res.status !== 409) return res
      last = res
      const wait = attempt === 1 ? 8000 : Math.min(30_000, 8000 * attempt)
      onRetry?.(wait, attempt)
      await new Promise((r) => setTimeout(r, wait))
    }
    return last as Response
  }

  /** 单只异常中止：单只异常只 patchRow 本行，绝不
 * reject 整批。只把 running/idle 的步骤标 error，已完成的
 * 保留原状；函数式 setState 读当前行，避免闭包旧值覆盖。 */
  const abortRow = (t: string, msg: string) => {
    setBatchRows((prev) => {
      const row = prev[t]
      if (!row) return prev
      const mark = (s: StepState): StepState => (s.status === 'running' || s.status === 'idle' ? { status: 'error', text: msg } : s)
      return {
        ...prev,
        [t]: { ...row, add: mark(row.add), backfill: mark(row.backfill), forecast: mark(row.forecast), analysis: mark(row.analysis), overall: 'aborted' },
      }
    })
  }

  /** 单只全流程（worker 单元；story 缺失时跳过并给原因）。
 *整段 try/catch 单只异常隔离；SSE「进度连接中断」
 * 不计为回填失败（任务仍在服务器后台跑）——如实标注为已启动、跳过后续步骤。 */
  const runOneBatch = async (t: string, story: Story | undefined) => {
    try {
      if (!story) {
        patchRow(t, { overall: 'aborted', backfill: { status: 'skipped', text: '未找到个股视图（添加后未生成），跳过' } })
        return
      }
      patchRow(t, { overall: 'running', backfill: { status: 'running', text: '回填进行中…' } })
      const bf = await sweepWithLockRetry(story, t)
      if (!bf.ok) {
        // 进度连接中断/看门狗超时（newsStore 同款文案「服务器仍在后台处理」）
        // ≠ 回填失败——任务在服务器后台继续，结果稍后刷新可见。后续步骤跳过：
        // 结果未确认时预测/分析会与后台回填抢 per-story 锁（409 重试白烧）且基线是旧时间线。
        if (/服务器仍在后台处理/.test(bf.error ?? '')) {
          patchRow(t, {
            backfill: { status: 'done', text: '回填已启动：进度连接中断，服务器仍在后台处理（结果稍后刷新可见）' },
            forecast: { status: 'skipped', text: '回填结果未确认（任务后台继续），跳过' },
            analysis: { status: 'skipped', text: '回填结果未确认（任务后台继续），跳过' },
            overall: 'done',
          })
          return
        }
        patchRow(t, {
          backfill: { status: 'error', text: `回填失败：${bf.error ?? '未知错误'}` },
          forecast: { status: 'skipped', text: '回填失败，已中止' },
          analysis: { status: 'skipped', text: '回填失败，已中止' },
          overall: 'aborted',
        })
        return
      }
      patchRow(t, { backfill: { status: 'done', text: bf.added != null ? `完成：新增 ${bf.added} 条事件` : '完成（无新增事件）' } })

      // 事件预测（与单股流水线同口径）
      patchRow(t, { forecast: { status: 'running', text: '预测生成中…' } })
      const fc = await fetchWithLockRetry('/api/story/forecast', { storyId: story.id }, (wait, attempt) =>
        patchRow(t, { forecast: { status: 'running', text: `服务器锁忙（第 ${attempt} 次重试），${Math.round(wait / 1000)}s 后重试…` } }),
      )
      const fcOut = await fc.json().catch(() => null)
      if (fc.status === 400) {
        // FORECAST_THRESHOLD：事件数不足/不可预测，跳过不烧配额
        patchRow(t, { forecast: { status: 'skipped', text: `跳过：${String(fcOut?.error ?? '事件数不足')}` } })
      } else if (!fc.ok) {
        patchRow(t, { forecast: { status: 'error', text: `失败：${String(fcOut?.error ?? `HTTP ${fc.status}`)}` } })
      } else {
        const f = fcOut?.forecast as StoryForecast | null
        const n = f?.events?.length ?? 0
        patchRow(t, { forecast: { status: 'done', text: `完成：${n} 条事件预测` } })
      }

      // 基本面分析（预测 400 跳过不阻断分析，与 pipeline-batch 脚本同口径）
      patchRow(t, { analysis: { status: 'running', text: '基本面分析生成中…' } })
      const an = await fetchWithLockRetry('/api/story/analysis', { storyId: story.id }, (wait, attempt) =>
        patchRow(t, { analysis: { status: 'running', text: `服务器锁忙（第 ${attempt} 次重试），${Math.round(wait / 1000)}s 后重试…` } }),
      )
      const anOut = await an.json().catch(() => null)
      if (!an.ok) {
        patchRow(t, { analysis: { status: 'error', text: `失败：${String(anOut?.error ?? `HTTP ${an.status}`)}` } })
      } else {
        patchRow(t, { analysis: { status: 'done', text: `完成：${anOut?.analysis?.sections?.length ?? 0} 个章节${anOut?.analysis?.summary ? '（含总评）' : ''}` } })
      }
      patchRow(t, { overall: 'done' })
    } catch (err) {
      // 单只异常只写本行 error，不 reject 整批
      abortRow(t, `异常中断：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const runBatchPipeline = async () => {
    if (batchBusy || !selectedTickers.size) return
    const tickers = [...selectedTickers].sort()
    setBatchBusy(true)
    setBatchRows(Object.fromEntries(tickers.map((t) => [t, newBatchRow(t)])))
    try {
      // 阶段 1（worker pool 4 路）：未添加的 ticker 先自动 POST /api/admin/add-stock（幂等）。
      const trackedByTicker = new Map(stockStories.map((s) => [s.tickers?.[0] ?? '', s]))
      await runPool(tickers, async (t) => {
        if (trackedByTicker.has(t)) {
          patchRow(t, { add: { status: 'skipped', text: '已在跟踪' } })
          return
        }
        patchRow(t, { add: { status: 'running', text: '未跟踪，自动添加…' } })
        const r = await postAddStock(t)
        if (r.ok) patchRow(t, { add: { status: 'done', text: r.alreadyExists ? `已存在（${r.name}）` : `新建（${r.name}）` } })
        else patchRow(t, { add: { status: 'error', text: r.error ?? '添加失败' } })
      })
      // 刷新一次拿最新 /api/state（新添加个股的 kind:'stock' 视图由服务端组装），
      // 同步前端 context（sweepStory 依赖 storiesRef 现查）。
      await refreshState({ evenIfDirty: true })
      const fresh = await fetch('/api/state').then((r) => (r.ok ? r.json() : null))
      const storyByTicker = new Map<string, Story>(
        ((fresh?.stories ?? []) as Story[])
          .filter((s) => storyKindOf(s) === 'stock')
          .map((s) => [s.tickers?.[0] ?? '', s]),
      )
      // 阶段 2（worker pool 4 路）：每只独立跑四步，互不等待
      // runOneBatch 内部自吞异常，单只失败不中断整批。
      await runPool(tickers, (t) => runOneBatch(t, storyByTicker.get(t)))
      await refreshState({ evenIfDirty: true })
    } finally {
      setBatchBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      {/* 顶部：查找跟踪个股 + 添加新股 */}
      <div className="grid gap-3 md:grid-cols-2">
        <SectionCard
          title="查找跟踪个股"
          right={<span className="text-[11px] text-ink2">共 {stockStories.length} 只</span>}
        >
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="按 ticker 或名称搜索（如 0175.HK / 吉利）"
            aria-label="搜索跟踪个股（ticker 或名称）"
            className="w-full border border-rule bg-paper px-2.5 py-1.5 text-xs text-ink placeholder:text-ink2 focus:border-blue/60 focus:outline-none"
          />
          {kw && (
            matches.length > 0 ? (
              <div className="mt-2">
                <div className="flex items-center justify-between px-0.5 pb-1 text-[11px] text-ink2">
                  <label className="inline-flex cursor-pointer items-center gap-1" title="勾选本次搜索结果的全部个股">
                    <input type="checkbox" checked={allMatchesSelected} onChange={toggleAllMatches} disabled={batchBusy} className="accent-blue" />
                    全选
                  </label>
                  {selectedTickers.size > 0 && (
                    <button
                      type="button"
                      disabled={batchBusy}
                      onClick={clearSelectedTickers}
                      className="text-ink2 transition hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                      title="清除多选"
                    >
                      ✕ 清除（{selectedTickers.size}）
                    </button>
                  )}
                </div>
                <ul className="max-h-56 space-y-1 overflow-y-auto">
                  {matches.map((s) => {
                    const t = s.tickers?.[0] ?? ''
                    const nm = stockNameOf(s)
                    const sel = s.id === selectedId
                    const cat = stockCategoryOf(t)
                    const picked = selectedTickers.has(t)
                    return (
                      <li key={s.id} className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={picked}
                          onChange={() => toggleTicker(t)}
                          disabled={batchBusy}
                          aria-label={`多选 ${t}`}
                          title="勾选后可在下方「多股一键全流程」批量操作"
                          className="shrink-0 accent-blue"
                        />
                        <button
                          type="button"
                          onClick={() => selectStock(s.id)}
                          aria-pressed={sel}
                          className={cn(
                            'flex min-w-0 flex-1 items-center gap-2 border px-2 py-1.5 text-left text-xs transition active:scale-[0.99]',
                            sel ? 'border-brass bg-brass/20' : 'border-rule hover:bg-paper2',
                          )}
                        >
                          <span className="shrink-0 font-mono font-semibold text-ink">{t}</span>
                          <span className="min-w-0 flex-1 truncate text-ink2" title={nm}>{nm}</span>
                          <span className="shrink-0 text-[11px] text-ink2">
                            {cat ? MARKET_LABELS[cat] : ''} · {s.eventTotal ?? s.events.length} 条
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ) : (
              <p className="mt-2 break-words text-xs text-ink2">
                未找到跟踪中的个股「{q}」。先在「添加新股」添加（仅 A股 .SS/.SZ、ASX .AX、港股 .HK），或检查拼写。
              </p>
            )
          )}
        </SectionCard>

        <SectionCard
          title="添加新股"
          right={<span className="text-[11px] text-ink2">仅 A股/ASX/港股</span>}
        >
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={addTicker}
              onChange={(e) => setAddTicker(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void submitAdd() }}
              placeholder="输入 ticker（如 6680.HK；支持多只粘贴，换行/逗号/空格分隔）"
              aria-label="新增跟踪个股 ticker（支持批量粘贴）"
              autoCapitalize="characters"
              className="min-w-0 flex-1 border border-rule bg-paper px-2.5 py-1.5 font-mono text-xs text-ink placeholder:text-ink2 focus:border-blue/60 focus:outline-none"
            />
            <AdminButton
              level="low"
              disabled={addBusy || !parsedAdd.valid.length}
              busy={addBusy}
              onClick={() => void submitAdd()}
              title="POST /api/admin/add-stock（幂等）；仅支持 A股(.SS/.SZ)/ASX(.AX)/港股(.HK)，多只自动逐条校验批量添加"
            >
              {parsedAdd.tokens.length > 1 ? `批量添加（${parsedAdd.valid.length} 只）` : '添加'}
            </AdminButton>
          </div>
          {addMsg && (
            <p
              className={cn(
                'mt-1.5 break-words text-[11px] leading-4',
                addMsg.tone === 'error' ? 'text-up' : addMsg.tone === 'success' ? 'font-semibold text-down' : 'text-ink2',
              )}
              role={addMsg.tone === 'error' ? 'alert' : undefined}
            >
              {addMsg.text}
            </p>
          )}
          {addSummary && (addSummary.created.length > 0 || addSummary.exists.length > 0 || addSummary.errors.length > 0 || addSummary.invalid.length > 0) && (
            <div className="mt-1.5 space-y-0.5 text-[11px] leading-4">
              {addSummary.created.map((r) => (
                <p key={r.t} className="text-down">✓ 新建 {r.name}（{r.t}）</p>
              ))}
              {addSummary.exists.map((r) => (
                <p key={r.t} className="text-ink2">已在跟踪 {r.name}（{r.t}）</p>
              ))}
              {addSummary.errors.map((r) => (
                <p key={r.t} className="text-up">✗ {r.t}：{r.error}</p>
              ))}
              {addSummary.invalid.map((t) => (
                <p key={t} className="text-up">✗ {t}：格式校验失败（仅 A股 .SS/.SZ、ASX .AX、港股 .HK）</p>
              ))}
            </div>
          )}
        </SectionCard>
      </div>

      {/* 多股一键全流程（并发 4 路）：勾选搜索结果后出现 */}
      {selectedTickers.size > 0 && (
        <SectionCard
          title={`多股一键全流程（${selectedTickers.size} 只）`}
          right={
            <button
              type="button"
              disabled={batchBusy}
              onClick={clearSelectedTickers}
              className="border border-rule px-2 py-0.5 text-xs text-ink2 transition hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
              title="清除多选"
            >
              ✕ 清除
            </button>
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={batchBusy || anyRunning}
              onClick={() => void runBatchPipeline()}
              className={cn(
                'border px-3 py-1.5 text-xs font-semibold transition active:scale-95',
                batchBusy || anyRunning ? 'cursor-not-allowed border-rule text-ink2' : 'border-ink bg-ink text-paper hover:bg-ink2',
              )}
              title="对勾选的每只个股并发 4 路执行 添加(幂等)→回填→事件预测→基本面分析；预测/分析 409 锁忙自动退避重试（最多 5 次）"
            >
              {batchBusy ? '批量执行中…' : `一键全流程（${selectedTickers.size} 只）`}
            </button>
            <span className="text-xs text-ink2">
              并发 4 路：每只独立跑 添加→回填→事件预测→分析，互不等待；409 锁忙退避重试（5 次，8s→30s）。
            </span>
            {batchBusy && (
              <span className="text-xs text-ink2">
                进度 {Object.values(batchRows).filter((r) => r.overall === 'done' || r.overall === 'aborted').length}/{selectedTickers.size}
              </span>
            )}
          </div>
          {Object.keys(batchRows).length > 0 && (
            <div className="mt-2 space-y-1">
              {[...selectedTickers].sort().map((t) => {
                const r = batchRows[t] ?? newBatchRow(t)
                return (
                  <div key={t} className="border border-rule bg-paper2/40 px-2 py-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0 font-mono font-semibold text-ink">{t}</span>
                      <span
                        className={cn(
                          'shrink-0',
                          r.overall === 'done' ? 'text-down' : r.overall === 'aborted' ? 'text-up' : r.overall === 'running' ? 'text-brass' : 'text-ink2',
                        )}
                      >
                        {r.overall === 'done' ? '完成' : r.overall === 'aborted' ? '中止' : r.overall === 'running' ? '运行中' : '待开始'}
                      </span>
                    </div>
                    <div className="mt-1 grid gap-x-3 gap-y-0.5 sm:grid-cols-2">
                      {(Object.keys(BATCH_STEP_LABELS) as BatchStepKey[]).map((k) => {
                        const s = r[k]
                        return (
                          <div key={k} className="flex gap-1.5">
                            <span className="shrink-0 text-ink2">{BATCH_STEP_LABELS[k]}</span>
                            <span
                              className={cn(
                                'min-w-0 break-words',
                                s.status === 'done' ? 'text-down' : s.status === 'error' ? 'text-up' : s.status === 'running' ? 'text-brass' : 'text-ink2',
                              )}
                              title={s.text}
                            >
                              {s.text || '—'}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </SectionCard>
      )}

      {/* 选中个股信息条 + 操作区 */}
      {!selected ? (
        <SectionCard title="单股操作">
          <div className="text-xs text-ink2">
            搜索并选中一只跟踪个股后，这里显示该股信息与三个独立动作（回填 / 事件预测 / 基本面分析）+ 一键全流程。
          </div>
        </SectionCard>
      ) : (() => {
        const t = selected.tickers?.[0] ?? ''
        const evCount = selected.eventTotal ?? selected.events.length
        const pending = selected.forecast?.events?.length ?? 0
        const gated = !selected.forecast && selected.forecastGatedAt
        const cat = stockCategoryOf(t)
        return (
          <>
            <SectionCard
              title="选中个股"
              right={
                <button
                  type="button"
                  onClick={() => { selectStock(null); setQ('') }}
                  className="border border-rule px-2 py-0.5 text-xs text-ink2 transition hover:text-ink"
                  title="清除选择"
                >
                  ✕ 清除
                </button>
              }
            >
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink">
                <span className="font-mono font-semibold">{t}</span>
                <span className="max-w-full truncate" title={selected.title}>{stockNameOf(selected)}</span>
                {cat && <span className="text-ink2">{MARKET_LABELS[cat]}</span>}
                <span className="text-ink2">{evCount} 条事件</span>
                <span className="text-ink2">
                  {pending > 0 ? `${pending} 条进行中事件预测` : gated ? '预测被闸门清空（冷却中）' : '无事件预测'}
                </span>
                <span className="text-ink2">
                  {selected.analysis ? `基本面分析：${fmtTime(selected.analysis.at)}` : '无基本面分析'}
                </span>
              </div>
            </SectionCard>

            <SectionCard title="单股操作" right={<span className="text-[11px] text-ink2">预测/分析消耗 LLM 配额</span>}>
              <div className="flex flex-wrap items-center gap-2">
                <AdminButton
                  level="medium"
                  disabled={anyRunning || batchBusy}
                  onClick={() => void runBackfill(selected, false)}
                  title="按时间线回填该股历史动态（检索 + AI 结构化，SSE 实时进度）"
                >
                  回填
                </AdminButton>
                <AdminButton
                  level="low"
                  disabled={anyRunning || batchBusy}
                  onClick={() => void runForecast(selected)}
                  title="让 AI 根据时间线推测后续动向（会覆盖现有预测）"
                >
                  事件预测
                </AdminButton>
                <AdminButton
                  level="low"
                  disabled={anyRunning || batchBusy}
                  onClick={() => void runAnalysis(selected)}
                  title="生成贝莱德式基本面备忘录（行业/竞争/上下游/核心资产/财务/宏观敏感）"
                >
                  基本面分析
                </AdminButton>
                <button
                  type="button"
                  disabled={anyRunning || batchBusy}
                  onClick={() => void runPipeline(selected)}
                  className={cn(
                    'border px-3 py-1.5 text-xs font-semibold transition active:scale-95',
                    anyRunning ? 'cursor-not-allowed border-rule text-ink2' : 'border-ink bg-ink text-paper hover:bg-ink2',
                  )}
                  title="按 回填→事件预测→基本面分析 顺序执行，SSE 实时进度"
                >
                  一键全流程
                </button>
              </div>

              {/* 各动作执行状态（进行中/完成/失败/跳过原因） */}
              <div className="mt-3 space-y-1">
                {(Object.keys(actions) as ActionKey[]).map((k) => {
                  const a = actions[k]
                  if (a.status === 'idle') return null
                  return (
                    <div key={k} className="flex items-start gap-2 text-xs">
                      <span className="shrink-0 text-ink2">{ACTION_LABELS[k]}</span>
                      <span
                        className={cn(
                          'min-w-0 flex-1 break-words',
                          a.status === 'done' ? 'text-down' : a.status === 'error' ? 'text-up' : 'text-ink2',
                        )}
                      >
                        {a.text}
                      </span>
                    </div>
                  )
                })}
              </div>

              {/* 服务器任务状态（/api/admin/ops tasks，与 SSE 进度互补）：
 运行中 = 黄铜（同 pipeline「当前进行中段 = 黄铜」语义）、失败 = 红。 */}
              {(opsActiveForSelected.length > 0 || opsRecentForSelected.length > 0) && (
                <div className="mt-3 space-y-1 border-t border-rule pt-2">
                  {opsActiveForSelected.map((t) => (
                    <div key={t.id} className="flex items-center justify-between gap-3 text-xs">
                      <span className="shrink-0 font-semibold text-brass">服务器任务运行中</span>
                      <span className="min-w-0 flex-1 truncate text-ink" title={t.label}>{t.label}</span>
                      <span className="shrink-0 tabular-nums text-ink2">{fmtTime(t.startedAt)}</span>
                    </div>
                  ))}
                  {opsRecentForSelected.map((t) => (
                    <div key={t.id} className="flex items-center justify-between gap-3 text-xs">
                      <span className="shrink-0 text-ink2">最近完成</span>
                      <span className="min-w-0 flex-1 truncate" title={t.detail || t.label}>
                        <span className={t.status === 'error' || t.status === 'failed' ? 'text-up' : 'text-ink'}>{t.status}</span>
                        <span className="text-ink2"> · {t.label}</span>
                      </span>
                      <span className="shrink-0 tabular-nums text-ink2">{fmtTime(t.finishedAt ?? t.startedAt)}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* 一键流水线：当前步骤 + 该步骤 SSE 进度。
 进度段语义：已完成段 = 墨、当前进行中段 = 黄铜、未开始 = 纸。 */}
              {pipeline && (
                <div className="mt-3 border border-rule bg-paper2/40 p-2">
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <span className="shrink-0 font-semibold text-ink">一键全流程 · 步骤 {pipeline.step + 1}/3 · {pipeline.stepLabel}</span>
                    {pipeline.detail && (
                      <span className="min-w-0 flex-1 truncate text-right text-ink2" title={pipeline.detail}>{pipeline.detail}</span>
                    )}
                  </div>
                  <div className="mt-1.5 flex gap-1">
                    {[0, 1, 2].map((i) => (
                      <div key={i} className={cn('h-1 flex-1', i < pipeline.step ? 'bg-ink' : i === pipeline.step ? 'bg-brass' : 'bg-paper2')} />
                    ))}
                  </div>
                </div>
              )}
            </SectionCard>
          </>
        )
      })()}
    </div>
  )
}
