import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { Story } from '@/types/news'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import {
  type Watchlist,
  hasAccount,
  loadCachedWatchlists,
  onWatchlistsChanged,
  getActiveWatchlistId,
  setActiveWatchlist,
  createWatchlist,
  renameWatchlist,
  deleteWatchlist,
  toggleTickerInWatchlist,
  syncWatchlistsFromServer,
} from '@/modules/present/lib/watchlists'
import { cn, todayLocal } from '@/modules/present/lib/utils'
import { fmtDateMD } from '@/modules/present/lib/dates'
import { stockStoryIdOf } from '@/modules/present/lib/follows'
import { useNews } from '@/modules/present/store/newsStore'

interface MorningBriefItem {
  facts: string[]
  summary?: string
  level?: 'high' | 'normal'
  quote?: { price: number | null; changePct: number | null } | null
}

/** ★ 本面板对「每票最新动态」的补取并发上限（补令第 2 批 (1) 要求"别 N 行同时打 N 个请求"）。
 * 取 3 = 「串行」与「N 并发」之间的显式折中：最坏 3 条时间线同时在途，其余排队；
 * 改这个值必须同时改本注释（它是判据的一部分，不是随口写的数）。 */
const WATCH_EVENTS_CONCURRENCY = 3

/** 侧栏自选面板（独立元素，位于热门专题下方）：多清单切换 + 晨报异动 + 每票最新动态/最近预测。
 * 需要本地账号（凭证哈希即服务端 key）；未登录时给引导。
 * ★ -b′ 补令第 2 批 (1) 选案 **A：面板自持取数**。首版我选的是"B 的变体"（只显示加载态、
 * 不取数）——**那是错的**：该面板与宿主 `WatchlistPage` 都不发起事件补取
 * ⇒ `phase` 恒 `undefined`、每一行**永久**显示"动态加载中…"，而**没有任何请求在途**
 * ⇒ 只是把"假陈述：没有"换成了另一种"假陈述：在取"。现改为：**本面板自己补取**
 * （从 newsStore 取 `ensureStoryEvents`——store 内按 id 去重 + 会话级只取一次 + `eventsOverrides` 贴回），
 * 于是**每一处加载/未加载文案都由各自的在途请求（或"真的没在取"的措辞）背书**。
 * ⚠ 「本面板刻意不从 newsStore 取上下文」这条早先的自辩**已被推翻**：取数相位只有 store 有
 * ⇒ 从 newsStore 取上下文是本面板的**必要**依赖，不是顺手加的：由走冻结令 F3 例外通道收口
 * （加允许清单行 + 变更说明）；本次**不碰 `scripts/**`**。 */
export default function WatchlistPanel({ stories, hydrated, onRequireAccount }: { stories: Story[]; hydrated: boolean; onRequireAccount: () => void }) {
  const { ensureStoryEvents, storyEventsPhase } = useNews()
  const [, setTick] = useState(0)
  const [brief, setBrief] = useState<{ day: string | null; items: Record<string, MorningBriefItem> } | null>(null)
  const rerender = () => setTick((n) => n + 1)

  useEffect(() => onWatchlistsChanged(rerender), [])
  useEffect(() => {
    void syncWatchlistsFromServer()
  }, [])
  useEffect(() => {
    fetch('/api/brief/morning')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d?.day) return
        setBrief(d)
        // 网页端推送：新一天的简报到达且已授权通知 → 系统通知一条
        const seen = localStorage.getItem('blueline.brief-seen')
        if (d.day !== seen) {
          localStorage.setItem('blueline.brief-seen', d.day)
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            const n = Object.keys(d.items ?? {}).length
            if (n) new Notification('Blue Line 晨报', { body: `你的自选股有 ${n} 条异动，点击查看` })
          }
        }
      })
      .catch(() => null)
  }, [])

  const lists = loadCachedWatchlists()
  const activeId = getActiveWatchlistId()
  const active: Watchlist | null = lists.find((l) => l.id === activeId) ?? lists[0] ?? null
  const loggedIn = hasAccount()

  const byTicker = useMemo(() => {
    const m = new Map<string, Story>()
    for (const s of stories) {
      if (storyKindOf(s) !== 'stock') continue
      const t = s.tickers?.[0]
      if (t) m.set(t, s)
    }
    return m
  }, [stories])

  const today = todayLocal()

  // 晨报过期标记：day 是服务端 meterToday（墨尔本）落库日期；距今 >1 天视为过期，
  // 显式标「已过期」而非继续当作「今晨简报」静默展示。
  const briefExpired = useMemo(() => {
    const d = brief?.day
    if (!d) return false
    return Math.round((+new Date(`${today}T00:00:00`) - +new Date(`${d}T00:00:00`)) / 86400000) > 1
  }, [brief, today])
  const rows = (active?.tickers ?? []).map((t) => {
    const s = byTicker.get(t)
    const latest = s?.events?.length ? [...s.events].sort((a, b) => +new Date(b.date) - +new Date(a.date))[0] : null
    const next = (s?.forecast?.events ?? []).filter((e) => e.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0] ?? null
    // ★ -b′：本行原来的 `<latest? title : '暂无动态'>`
    // 是**假陈述**——-b 起 `/api/state` 的列表**不再下发 `stories[].events`**（events 占 omit 载荷
    // 75.8%）⇒ `s.events` 恒空 ⇒ 每一行都被说成"暂无动态"，真相是"**未加载**"。
    // 本面板**自持取数**（补令选案 A）：见下方 `ensureStoryEvents` 补取 effect —— 每一行的取数态都由
    // **各自的在途请求**背书（`storyEventsPhase[id]`），**绝不出现"没有任何请求在途"的加载态**。
    // 七态判据（每态都有可证伪的依据；**唯一允许出现"加载中"的两档都必须有真实在途请求背书**）：
    // latest 本地已有事件（覆盖表或服务端带下来的）⇒ 显示最新一条标题
    // confirmed-empty `eventTotal === 0`（服务端逐 story 全量下发的计数）⇒ **只有这一态能说"暂无动态"**
    // hydrating 首载未水合（`!hydrated`）⇒ 全站状态载荷**确在途** ⇒ 这一档才允许写"加载中…"
    // loading store 里该 id 的 phase === 'loading' ⇒ **本条时间线**在途
    // failed phase === 'error' ⇒ 外显失败 + 重试（`ensureStoryEvents(id,{force:true})`）
    // not-loaded 已入队但还没轮到 / 未发起 ⇒ 用**服务端确认的条数**给结论（"共 N 条动态 · 待加载"），
    // **绝不写"加载中"**（补令判词：没有任何请求在途时不许有"在取"措辞）
    // unlisted 水合完成、**标的列表非空**、且该 ticker 不在列表里 ⇒ 才能说"未收录"
    // no-data 水合完成但**标的列表为空**（首载失败/空库）⇒ 此时"查无此标的"是**未经确认的结论**，
    // 必须与 unlisted 分开说（`stories.length === 0` 是唯一可判据的信号；store 的 60s
    // 只读轮询会自动重试，故这一档会自愈）
    const eventTotal = s?.eventTotal ?? 0
    const phase = s ? storyEventsPhase[s.id] : undefined
    const listNonEmpty = stories.length > 0
    const state: 'latest' | 'confirmed-empty' | 'hydrating' | 'loading' | 'failed' | 'not-loaded' | 'unlisted' | 'no-data' = latest
      ? 'latest'
      : !s
        ? (hydrated ? (listNonEmpty ? 'unlisted' : 'no-data') : 'hydrating')
        : eventTotal === 0
          ? 'confirmed-empty'
          : phase === 'loading'
            ? 'loading'
            : phase === 'error'
              ? 'failed'
              : 'not-loaded'
    return { ticker: t, story: s, latest, next, state, eventTotal }
  }).sort((a, b) => (a.next?.date ?? '9999').localeCompare(b.next?.date ?? '9999') || a.ticker.localeCompare(b.ticker))

  // ── 补取 effect（选案 A 的核心）：对"服务端确认有事件、但本地还没拿到"的行调 store 的
  // `ensureStoryEvents` —— store 内已按 id 去重（phase==='loading' 直接返回）+ 已全量不重取
  // （本地条数 ≥ eventTotal 即跳过）⇒ 与专题页/终端 EventsPane 的补取**共用同一条通道**，
  // 命中时不会产生第二个请求；取回经 `eventsOverrides` 贴回 ⇒ `stories` 重渲 ⇒ `latest` 真的出现。
  // ★ 并发上限 `WATCH_EVENTS_CONCURRENCY = 3`（补令要求"别 N 行同时打 N 个请求"；取 3 是
  // 「串行」与「N 并发」之间的显式折中：最坏 3 条时间线同时在途，其余排队）。
  // ★ 失败**不自动重试**（`startedRef` 记下已发起过的 id）⇒ 不会打请求风暴；失败外显为
  // `failed` 行 + 显式「重试」按钮（`{force:true}` 绕过 store 的"已全量不重取"闸）。
  const startedRef = useRef<Set<string>>(new Set())
  const needIds = useMemo(
    () => rows.filter((r) => r.state === 'not-loaded' && r.story).map((r) => r.story!.id).filter((id) => !startedRef.current.has(id)),
    // rows 每次渲染新建 ⇒ 用内容键（id 序列）做依赖，避免 effect 每帧重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows.map((r) => `${r.ticker}:${r.state}`).join('|')],
  )
  const needKey = needIds.join(',')
  useEffect(() => {
    const queue = needIds.filter((id) => !startedRef.current.has(id))
    if (!queue.length) return
    for (const id of queue) startedRef.current.add(id)
    let cancelled = false
    let cursor = 0
    const worker = async () => {
      while (!cancelled && cursor < queue.length) {
        const id = queue[cursor++]
        await ensureStoryEvents(id)
      }
    }
    void Promise.all(Array.from({ length: Math.min(WATCH_EVENTS_CONCURRENCY, queue.length) }, worker))
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needKey, ensureStoryEvents])
  /** 本面板此刻是否有**真实的在途请求**——「正在补取」类文案只许在它为真时出现。 */
  const anyInflight = rows.some((r) => r.state === 'loading')

  const briefItems = brief?.items ?? {}
  const activeBriefs = (active?.tickers ?? []).filter((t) => briefItems[t]).sort((a, b) => (briefItems[b].level === 'high' ? 1 : 0) - (briefItems[a].level === 'high' ? 1 : 0))

  if (!loggedIn) {
    // 未登录：本地清单照常用（localStorage），只提示不可跨设备同步
  }

  return (
    <section>
      <h2 className="flex items-center gap-2 border-b-2 border-blue bg-paper pb-2 text-sm font-bold tracking-widest text-ink">
        自选 Watchlist
        <span className="font-normal text-ink2">{rows.length} 只</span>
        {!loggedIn && (
          <button type="button" onClick={onRequireAccount} className="rounded border border-dashed border-rule px-1.5 py-px text-[11px] font-normal text-ink2 transition hover:border-blue/50 hover:text-blue" title="登录本地账号后清单可跨设备同步">
            仅本机 · 登录同步
          </button>
        )}
        <button
          type="button"
          title="新建清单"
          onClick={() => {
            const name = window.prompt('新清单名称', `清单 ${lists.length + 1}`)
            if (name) createWatchlist(name)
          }}
          className="ml-auto rounded border border-rule px-1.5 py-px text-[11px] text-ink2 transition hover:border-blue/50 hover:text-blue"
        >
          ＋清单
        </button>
      </h2>

      {/* 清单切换 tabs */}
      <div className="mt-1.5 flex flex-wrap gap-1">
        {lists.map((l) => (
          <button
            key={l.id}
            type="button"
            onClick={() => setActiveWatchlist(l.id)}
            onDoubleClick={() => {
              const name = window.prompt('重命名清单', l.name)
              if (name) renameWatchlist(l.id, name)
            }}
            className={cn(
              'rounded border px-2 py-0.5 text-[11px] transition',
              l.id === active?.id ? 'border-blue/60 bg-blue/10 text-blue' : 'border-rule text-ink2 hover:text-ink',
            )}
            title="单击切换，双击重命名"
          >
            {l.name}
          </button>
        ))}
        {active && lists.length > 1 && (
          <button
            type="button"
            title="删除当前清单"
            onClick={() => {
              if (window.confirm(`删除清单「${active.name}」？`)) deleteWatchlist(active.id)
            }}
            className="rounded border border-rule px-1.5 py-0.5 text-[11px] text-ink2 transition hover:text-down"
          >
            删
          </button>
        )}
      </div>

      {/* 晨报卡：今日篮内异动 */}
      {activeBriefs.length > 0 && (
        <div className="mt-2 rounded-none border border-blue/25 bg-blue/5 p-2.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-blue">
            <span>{briefExpired ? '晨报' : '今晨简报'} · {brief!.day}</span>
            {briefExpired && (
              <span className="rounded border border-ink2/50 px-1 py-px text-[11px] font-bold text-ink2">已过期</span>
            )}
          </div>
          <ul className="mt-1 space-y-1">
            {activeBriefs.slice(0, 5).map((t) => (
              <li key={t} className="text-[11px] leading-snug text-ink2">
                <span className={cn('mr-1 rounded border px-1 py-px text-[11px] font-bold', briefItems[t].level === 'high' ? 'border-up/50 text-up' : 'border-rule text-ink2')}>
                  {briefItems[t].level === 'high' ? '重' : '·'}
                </span>
                <b className="text-ink">{t}</b> {briefItems[t].summary ?? briefItems[t].facts[0]}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 票行 */}
      <div className="mt-1 divide-y divide-rule/70">
        {rows.map(({ ticker, story, latest, next, state, eventTotal }) => (
          <div key={ticker} className="group flex items-center gap-2 py-1.5">
            <Link to={`/story/${story?.id ?? stockStoryIdOf(ticker)}`} className="flex min-w-0 flex-1 items-center gap-2">
              <span className="shrink-0 rounded border border-blue/40 bg-blue/10 px-1.5 py-px text-[11px] font-bold text-blue">{ticker}</span>
              <span className="min-w-0 flex-1">
                {/* 七态（判据见上方 rows 计算）——**每一处"加载中"都由真实在途请求背书**：
 · latest → 最新一条动态标题
 · confirmed-empty → 「暂无动态」（**唯一**允许说"没有"的一态：eventTotal === 0）
 · hydrating → 「加载中…」（全站状态载荷首载在途，唯一允许的"加载中"之一）
 · loading → 「动态加载中…」（phase==='loading'，本条的补取在途）
 · failed → 「动态加载失败」+ 重试按钮（force 重取）
 · not-loaded → 「共 N 条动态 · 待加载」（N = 服务端确认的 eventTotal，可核实），
 **不写"加载中"**；仅在面板内确有在途请求时追加「（本页正在补取…）」
 · unlisted → 「站点未收录该标的数据」（列表非空才可下这个结论）
 · no-data → 「数据未加载」（列表为空 = 首载失败/空库 ⇒ **不下"未收录"结论**） */}
                <span className="block truncate text-[12px] text-ink group-hover:text-blue">
                  {latest
                    ? latest.title
                    : state === 'confirmed-empty'
                      ? '暂无动态'
                      : state === 'hydrating'
                        ? '加载中…'
                        : state === 'loading'
                          ? '动态加载中…'
                          : state === 'failed'
                            ? '动态加载失败'
                            : state === 'unlisted'
                              ? '站点未收录该标的数据'
                              : state === 'no-data'
                                ? '数据未加载（标的列表为空）· 每分钟自动重试'
                                : `共 ${eventTotal} 条动态 · 待加载${anyInflight ? '（本页正在补取…）' : ''}`}
                </span>
                {next && <span className="block truncate font-mono text-[11px] text-blue">{fmtDateMD(next.date)} {next.title}</span>}
              </span>
            </Link>
            {state === 'failed' && story && (
              <button
                type="button"
                title="重新拉取该标的完整时间线"
                onClick={() => void ensureStoryEvents(story.id, { force: true })}
                className="shrink-0 rounded border border-rule px-1.5 py-px text-[11px] text-blue transition hover:border-blue/50"
              >
                重试
              </button>
            )}
            <button
              type="button"
              title="移出清单"
              onClick={() => active && toggleTickerInWatchlist(ticker, active.id)}
              className="shrink-0 text-ink2 transition hover:text-down"
            >
              ✕
            </button>
          </div>
        ))}
        {!rows.length && <p className="py-3 text-center text-[12px] text-ink2">清单为空——在个股页点 ＋ 自选加入</p>}
      </div>
    </section>
  )
}
