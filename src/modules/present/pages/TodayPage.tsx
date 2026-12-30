import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import type { NewsEvent } from '@/types/news'
import { useNews } from '@/modules/present/store/newsStore'
import TerminalShell from '@/modules/present/components/terminal/TerminalShell'
import NewsEntryLink from '@/modules/present/components/NewsEntryLink'
import MacroCalendarStrip from '@/modules/present/components/terminal/MacroCalendarStrip'
import { isDataInjectSource, SourceChip } from '@/modules/present/components/chips'
import { getSource } from '@/data/mockData'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateCNShort } from '@/modules/present/lib/dates'
import { stripSrvText } from '@/modules/present/lib/cleanText'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
// 宏观/完整模式词表单一出处：页面不写字面量，旧词回潮由 拦。
import { pick, TODAY_COPY } from '../../../../server/modules/present/product-copy.mjs'
import { stockCategoryOf } from '@/modules/present/components/terminal/terminalData'
import { fetchReminders, getStoredAccountHash, type ReminderItem } from '@/modules/present/lib/api'
// 今日市场环境 / 板块层：仅 full 回滚分支保留（macro 下整块不渲染）。
import RegimeBoard from '@/modules/present/components/RegimeBoard'
import SectorBoard from '@/modules/present/components/SectorBoard'
import {
  CONF_COLOR,
  CONF_LABEL,
  CONF_TITLE_NOTE,
  extractPending,
  heroConfidence,
  isTruncatedRationale,
  RATIONALE_COLLAPSE_TITLE,
  RATIONALE_EXPAND_TITLE,
  RATIONALE_EXPAND_TITLE_TRUNCATED,
  RATIONALE_TRUNCATED_MARK,
  type PendingItem,
} from '@/modules/present/lib/predictions-ui'
import {
  collectEvidenceIds,
  collectFeedUpdatesFromApi,
  FEED_UPDATES_MAX,
  feedDueText,
  feedLocalDay,
  feedTimeOf,
  sortFeedPredictions,
  storyDisplayName,
  storyUrlOf,
  tickerUrlOf,
  type FeedApiItem,
  type FeedUpdateDay,
  type FeedUpdateRow,
} from '@/modules/present/lib/feed'

/**
 * 今日速览（`/today`）阅读顺序：
 *   今日要闻（≤5 条，标题直链事件）→ 临近日程 → 近 48 小时进展（初始 20 条，加载更多）
 *   → AI 预测 · 尚未验证（榜首 + 2 条 + 去预测记录看全部）。
 *
 * 数据：预测来自 NewsProvider 已水合的 /api/state；进展来自服务端 `GET /api/feed`
 * （window=48h；按 nextCursor 取完窗口内的全部页，避免「共 200 条」其实被截断）。
 * 进展初始只渲染 20 行，其余由「加载更多」增量显示。
 *
 * 纪律：AI 摘要/预测显式标注；预测只展示「待验证」与模型自评的把握档，不显示概率/胜率；
 * 不出现行情数值；每行标题直链事件，展开摘要是独立按钮（不再让整行按钮只负责展开）。 */

const TODAY_FEED_PAGE = 20
const TODAY_TOP_NEWS = 5
const TODAY_PRED_PREVIEW = 2

function readableSourceIds(ev: NewsEvent): string[] {
  return (ev.sourceIds ?? []).filter((id) => {
    const s = getSource(id)
    return Boolean(s) && !isDataInjectSource(s)
  })
}

function sourceNamesOf(ids: string[]): string[] {
  const names: string[] = []
  for (const id of ids) {
    const s = getSource(id)
    if (s && s.name && !names.includes(s.name)) names.push(s.name)
  }
  return names
}

function newsTime(iso: string): string {
  const tm = feedTimeOf(iso)
  const d = fmtDateCNShort(iso)
  return tm ? `${d} ${tm}` : d
}

export default function TodayPage() {
  const { stories } = useNews()
  // 只读派生：extractPending（全站唯一展示口径源）→ sortFeedPredictions（比较器零改动）。
  const pending = useMemo(() => extractPending(stories), [stories])
  const order = useMemo(() => sortFeedPredictions(pending), [pending])
  const hero = order[0] ?? null
  const evidenceIds = useMemo(() => collectEvidenceIds(stories), [stories])

  const [reminders, setReminders] = useState<ReminderItem[]>([])
  useEffect(() => {
    const account = getStoredAccountHash()
    if (!account) return
    let alive = true
    fetchReminders().then((r) => { if (alive) setReminders(r.items ?? []) }).catch(() => { /* 未登录/网络失败不打扰今日页 */ })
    return () => { alive = false }
  }, [])

  const [feedItems, setFeedItems] = useState<FeedApiItem[]>([])
  const [feedPhase, setFeedPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [feedReloadKey, setFeedReloadKey] = useState(0)
  const [feedLimit, setFeedLimit] = useState(TODAY_FEED_PAGE)
  const [feedTruncated, setFeedTruncated] = useState(false)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setFeedPhase('loading')
      try {
        // 服务端 /api/feed 返回 { items, total, nextCursor }；按游标把 48h 窗口内全部取回，
        // 再在客户端按本地日分段 + 每次只渲染 20 行。避免「共 200 条」把真实条数说小。
        const all: FeedApiItem[] = []
        const seen = new Set<string>()
        let cursor: string | null = null
        let capped = false
        for (let page = 0; page < 20; page++) {
          const qs = new URLSearchParams({ window: '48h', limit: String(FEED_UPDATES_MAX) })
          if (cursor) qs.set('cursor', cursor)
          const res = await fetch(`/api/feed?${qs.toString()}`)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const body = (await res.json()) as { items?: FeedApiItem[]; nextCursor?: string | null }
          for (const it of body.items ?? []) {
            const id = it?.event?.id
            if (!id || seen.has(id)) continue
            seen.add(id)
            all.push(it)
          }
          cursor = body.nextCursor ?? null
          if (!cursor) break
          if (page === 19) capped = true
        }
        if (cancelled) return
        setFeedItems(all)
        setFeedTruncated(capped)
        setFeedLimit(TODAY_FEED_PAGE)
        setFeedPhase('ready')
      } catch {
        if (!cancelled) setFeedPhase('error') // 外显失败态；绝不静默显示「暂无进展」
      }
    }
    void load()
    return () => { cancelled = true }
  }, [feedReloadKey])

  const days = useMemo(() => collectFeedUpdatesFromApi(feedItems, evidenceIds), [feedItems, evidenceIds])
  const totalFeed = useMemo(() => days.reduce((n, d) => n + d.rows.length, 0), [days])

  // 首屏只展示 20 行（按日分段切片，段内保持服务端/证据集顺序）。
  const visibleDays = useMemo(() => {
    let remaining = feedLimit
    const out: { day: FeedUpdateDay; rows: FeedUpdateRow[] }[] = []
    for (const day of days) {
      if (remaining <= 0) break
      const rows = day.rows.slice(0, remaining)
      remaining -= rows.length
      if (rows.length > 0) out.push({ day, rows })
    }
    return out
  }, [days, feedLimit])
  const shownFeed = useMemo(() => visibleDays.reduce((n, g) => n + g.rows.length, 0), [visibleDays])

  // 今日要闻：服务端 feed 前 5 条（按时间倒序，不另造「重要性」判断）。
  const topNews = useMemo(() => feedItems.slice(0, TODAY_TOP_NEWS), [feedItems])

  // AI 预测只给简版：榜首 + 2 条，其余去预测记录看。
  const previewRest = order.slice(1, 1 + TODAY_PRED_PREVIEW)

  const knownTickers = useMemo(() => {
    const set = new Set<string>()
    for (const s of stories) if (s.kind === 'stock') for (const t of s.tickers ?? []) set.add(t.toUpperCase())
    return set
  }, [stories])

  return (
    <TerminalShell
      title="今日速览"
      sub={pick(TODAY_COPY.sub, MACRO_MODE)}
      scrollKey="today"
    >
      <div className="mx-auto w-full max-w-5xl px-4 py-4">
        <div className="w-full max-w-3xl">
          {reminders.length > 0 && (
            <div data-block="today-reminders" className="mb-3 flex flex-wrap items-center justify-between gap-2 border border-brass/40 bg-brass/5 px-3 py-2 text-[13px] leading-5 text-ink">
              <span>未来 7 天有 <strong className="text-brass">{reminders.length}</strong> 条关注预测到期</span>
              <Link
                to={MACRO_MODE ? '/forecast' : '/watchlist'}
                className="inline-flex min-h-11 items-center text-[13px] text-blue underline decoration-rule underline-offset-2 hover:decoration-blue"
              >
                {MACRO_MODE ? '查看预测记录 →' : '去关注列表 →'}
              </Link>
            </div>
          )}

          {/* ① 今日要闻：标题直链事件页 + 一句摘要 + 来源/时间。 */}
          <section data-block="today-top-news" aria-label="今日要闻" className="mb-5">
            <div className="mb-1.5 flex items-baseline justify-between gap-2 border-b-2 border-ink pb-1">
              <h2 className="font-serif text-[20px] font-bold text-ink">今日要闻</h2>
              <NewsEntryLink className="inline-flex min-h-11 items-center text-[13px] text-blue underline decoration-rule underline-offset-2 hover:decoration-blue">
                看全部快讯 →
              </NewsEntryLink>
            </div>
            {feedPhase === 'loading' ? (
              <p role="status" className="py-2 text-[14px] leading-[1.7] text-ink2">正在加载今日要闻…</p>
            ) : feedPhase === 'error' ? (
              <p role="status" className="py-2 text-[14px] leading-[1.7] text-ink2">今日要闻暂时取不到——不是「今天没有新闻」，请刷新重试。</p>
            ) : topNews.length === 0 ? (
              <p className="py-2 text-[14px] leading-[1.7] text-ink2">过去 48 小时暂无已收录的新闻。</p>
            ) : (
              <ol>
                {topNews.map((it) => {
                  const ev = it.event
                  const names = sourceNamesOf(readableSourceIds(ev))
                  const summary = stripSrvText(ev.summary ?? '')
                  return (
                    <li key={ev.id} className="border-b border-rule/60 py-2 last:border-b-0">
                      <Link
                        to={`/event/${encodeURIComponent(ev.id)}`}
                        data-top-news-link
                        className="flex min-h-11 items-baseline w-full gap-2 py-1 text-ink hover:underline hover:decoration-rule hover:underline-offset-2"
                      >
                        <span className="shrink-0 text-[13px] tabular-nums text-ink2">{newsTime(ev.date)}</span>
                        <span className="min-w-0 flex-1 text-balance font-serif text-[17px] font-bold leading-snug">
                          {stripSrvText(ev.title)}
                        </span>
                      </Link>
                      {summary ? (
                        <p className="line-clamp-1 text-[14px] leading-[1.65] text-ink2">{summary}</p>
                      ) : null}
                      {names.length > 0 ? (
                        <p className="mt-0.5 text-[13px] leading-5 text-ink2">来源：{names.join('、')}</p>
                      ) : null}
                    </li>
                  )
                })}
              </ol>
            )}
          </section>

          {/* ② 临近日程（原 /macro 并入 /today） */}
          <div className="mb-5">
            <MacroCalendarStrip />
          </div>

          {/* ③ 近 48 小时进展：初始 20 行 + 加载更多，标题直链事件、摘要独立展开。 */}
          <section aria-label="近 48 小时进展" data-block="today-feed" className="mb-5">
            <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 border-b-2 border-ink pb-1">
              <h2 className="font-serif text-[20px] font-bold text-ink">近 48 小时进展</h2>
              {feedPhase === 'ready' && totalFeed > 0 ? (
                <span className="text-[13px] tabular-nums text-ink2">共 {totalFeed} 条</span>
              ) : null}
            </div>
            {feedPhase === 'loading' ? (
              <div role="status" className="border border-rule bg-paper2/40 px-3 py-6 text-center">
                <p className="text-[14px] text-ink2">正在加载近 48 小时进展…</p>
              </div>
            ) : feedPhase === 'error' ? (
              <div role="status" className="border border-rule bg-paper2/40 px-3 py-5 text-center">
                <p className="text-[14px] text-ink2">近 48 小时进展暂时读取失败——不是「今天没有新消息」。请稍后重试。</p>
                <button
                  type="button"
                  onClick={() => setFeedReloadKey((k) => k + 1)}
                  className="mt-2 min-h-11 border border-ink px-4 text-[14px] font-semibold text-ink transition hover:bg-paper2"
                >
                  重试
                </button>
              </div>
            ) : totalFeed === 0 ? (
              <div className="border border-rule bg-paper2/40 px-3 py-5 text-center">
                <p className="text-[14px] text-ink2">过去 48 小时暂无收录的新进展。</p>
                <p className="mt-1 text-[13px] leading-5 text-ink2">
                  {MACRO_MODE ? (
                    <>
                      去 <Link to="/" className="text-blue hover:underline">专题总览</Link> 或{' '}
                      <Link to="/map" className="text-blue hover:underline">地图</Link> 看全站
                    </>
                  ) : (
                    <>
                      去 <Link to="/terminal/hk" className="text-blue hover:underline">终端</Link> 或{' '}
                      <Link to="/map" className="text-blue hover:underline">地图</Link> 看全站
                    </>
                  )}
                </p>
              </div>
            ) : (
              <>
                {visibleDays.map(({ day, rows }) => (
                  <div key={day.key} className="mb-3">
                    <h3 data-day-seg={day.key} className="mb-1 flex flex-wrap items-baseline gap-x-2 text-[14px] font-semibold text-ink2">
                      <span>{day.label}</span>
                      <span className="text-[13px] font-normal tabular-nums">{fmtDateCNShort(rows[0].event.date)}</span>
                      <span className="text-[13px] font-normal tabular-nums">共 {day.rows.length} 条</span>
                    </h3>
                    <ol className="border border-rule bg-paper/40">
                      {rows.map((row) => (
                        <FeedRow key={row.event.id} row={row} />
                      ))}
                    </ol>
                  </div>
                ))}
                {shownFeed < totalFeed ? (
                  <div className="mt-1 flex flex-col items-start gap-1">
                    <button
                      type="button"
                      onClick={() => setFeedLimit((n) => n + TODAY_FEED_PAGE)}
                      className="block min-h-11 w-full px-2 border border-ink text-[14px] font-semibold text-ink transition hover:bg-paper2 sm:w-auto"
                    >
                      加载更多进展
                    </button>
                    <span className="text-[13px] tabular-nums text-ink2">
                      已显示 {shownFeed} / 共 {totalFeed} 条
                    </span>
                  </div>
                ) : (
                  <p className="text-[13px] tabular-nums text-ink2">
                    已显示 {shownFeed} / 共 {totalFeed} 条{feedTruncated ? '（窗口内更多进展暂未取完）' : '，已全部显示'}。
                  </p>
                )}
              </>
            )}
          </section>

          {/* ④ AI 预测 · 尚未验证：简版（榜首 + 2 条），其余引导到预测记录。
              aria-label 保留「今日主预测」作为既有锚点（可见标题用新词表）。 */}
          <section aria-label="今日主预测" data-block="today-ai-predictions" className="mb-5">
            <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 border-b-2 border-ink pb-1">
              <h2 className="font-serif text-[20px] font-bold text-ink">AI 预测 · 尚未验证</h2>
              <span className="text-[13px] text-ink2">
                {order.length > 0
                  ? `共 ${order.length} 条待验证预测 · 仅显示前 ${(hero ? 1 : 0) + previewRest.length} 条`
                  : '暂无待验证预测'}
              </span>
            </div>
            <p className="mb-2 max-w-[68ch] text-[13px] leading-[1.7] text-ink2">
              「模型把握」是模型的自评，不是概率或胜率。AI 预测尚未验证。
            </p>
            {order.length === 0 ? (
              <p className="border border-rule bg-paper2/50 px-3 py-4 text-center text-[14px] text-ink2">
                目前没有待验证的 AI 预测。
              </p>
            ) : (
              <>
                {hero ? (
                  <div className="border border-brass">
                    <PredictionCard p={hero} emphasized knownTickers={knownTickers} />
                  </div>
                ) : null}
                {previewRest.length > 0 ? (
                  <ul className="mt-1.5 space-y-1.5">
                    {previewRest.map((p) => (
                      <li key={predKey(p)}>
                        <PredictionCard p={p} knownTickers={knownTickers} />
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div className="mt-2">
                  <Link
                    to="/forecast"
                    className="inline-flex min-h-11 items-center text-[14px] font-semibold text-blue underline decoration-rule underline-offset-2 hover:decoration-blue"
                  >
                    在预测记录查看全部待验证预测 →
                  </Link>
                </div>
              </>
            )}
          </section>

          {/* full 回滚分支：行情环境 / 板块层（macro 下不渲染，避免与无行情红线冲突） */}
          {!MACRO_MODE && (
            <aside className="mt-4 flex flex-col gap-4">
              <RegimeBoard />
              <SectorBoard />
            </aside>
          )}

          {/* 页脚说明（可折叠）；API/口径细节不进入主阅读路径。 */}
          <footer className="mt-5 border-t border-rule pt-2">
            <details className="text-[13px] leading-[1.7] text-ink2">
              <summary className="inline-flex min-h-11 cursor-pointer items-center font-semibold text-ink">
                关于这些数字
              </summary>
              <div className="pb-1">
                <p>「今日要闻」取过去 48 小时内时间最近的 5 条已收录新闻，不代表重要性排名。</p>
                <p>「近 48 小时进展」按事件去重，只纳入已收录的事件；「加载更多」会继续显示同一窗口内的其余进展。</p>
                <p>AI 预测汇总自各专题，均为待验证判断；「模型把握」为模型自评，不是概率或胜率。</p>
                <p>预测数据随账号状态定时刷新；事件与来源来自公开报道，点开事件可见完整来源与原文链接。</p>
              </div>
            </details>
          </footer>
        </div>
      </div>
    </TerminalShell>
  )
}

/** 预测卡片稳定 key（与 OverviewPane PRED_KEY 同法：日期+标题，避免重复渲染串 key） */
function predKey(p: PendingItem): string {
  return `${p.kind}|${p.at}|${p.text}`
}

/** 预测卡：待验证徽标 + 标题（链接所属专题）+ 到期 + 模型自评把握 +
 * 显式的「展开依据 / 收起依据」按钮（不靠 hover title 承载关键含义）。 */
function PredictionCard({ p, emphasized = false, knownTickers }: {
  p: PendingItem
  emphasized?: boolean
  knownTickers: Set<string>
}) {
  const [openRationale, setOpenRationale] = useState(false)
  const truncated = isTruncatedRationale(p.rationale)
  const conf = heroConfidence(p)
  const anchor = storyUrlOf(p.story)
  const title = storyDisplayName(p.story)
  const due = feedDueText(p)
  const rationale = p.rationale ? stripSrvText(p.rationale) : ''
  return (
    <div className={cn('bg-paper/50', emphasized ? 'px-3 pb-2 pt-2.5' : 'border border-rule px-3 pb-2 pt-2')}>
      <div className={cn('flex flex-wrap items-center gap-1.5 sm:flex-nowrap', emphasized && 'gap-2')}>
        <span className="shrink-0 text-[13px] tabular-nums text-ink2">{fmtDateCNShort(p.at)}</span>
        <span className="shrink-0 border border-brass/50 px-1.5 text-[12px] leading-5 text-ink2">待验证</span>
        <Link
          to={anchor}
          title={p.text}
          data-prediction-title
          className={cn(
            'order-last mt-1 min-h-11 w-full min-w-0 break-words py-2 text-ink hover:underline sm:order-none sm:mt-0 sm:min-h-0 sm:w-auto sm:flex-1 sm:py-0',
            emphasized ? 'flex items-center text-[16px] font-semibold leading-snug sm:text-[17px]' : 'line-clamp-2 text-[15px] leading-snug',
          )}
        >
          {p.text}
        </Link>
        {/* 模型自评档位（非校准概率）：新模型用词来自 predictions-ui.CONF_LABEL，不显示百分数。 */}
        <span title={CONF_TITLE_NOTE} className={cn('ml-auto shrink-0 border px-1.5 py-0.5 text-[13px] font-semibold sm:ml-0', CONF_COLOR[conf])}>
          {CONF_LABEL[conf]}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
        <Link
          to={anchor}
          className="inline-flex min-h-11 max-w-full min-w-0 items-center truncate border border-blue/40 bg-blue/10 px-2 text-[13px] font-semibold leading-5 text-blue transition hover:border-blue sm:min-h-6"
          title={p.story.kind === 'stock' ? `${title} · 进入专题` : `${title} · 进入专题时间线`}
        >
          {title}
        </Link>
        {!MACRO_MODE && (p.tickers?.length ?? 0) > 0 && (
          <span className="flex shrink-0 flex-wrap gap-1">
            {p.tickers!.map((t) => {
              const chipCls = 'inline-flex min-h-6 items-center rounded-none border border-brass/40 bg-brass/10 px-1.5 text-[12px] font-bold leading-5 text-brass-deep'
              const linkable = knownTickers.has(t.toUpperCase()) && stockCategoryOf(t) !== null
              return linkable ? (
                <Link key={t} to={tickerUrlOf(t)} title={`${t} · 跨股锚点`} className={cn(chipCls, 'transition hover:border-brass')}>
                  {t}
                </Link>
              ) : (
                <span key={t} data-ticker-no-entity title={`${t} · 暂无详情页（站点暂无该标的详情）`} className={chipCls}>
                  {t} 暂无详情页
                </span>
              )
            })}
          </span>
        )}
        <span className="ml-auto shrink-0 text-[13px] text-ink2">{due}</span>
      </div>
      {rationale && (
        <div className="mt-1">
          <p className={cn('max-w-[68ch] text-[14px] leading-[1.65] text-ink2', !openRationale && 'line-clamp-2')}>
            <span className="font-semibold text-brass">依据：</span>
            {rationale}
            {openRationale && truncated && <span className="text-ink2">{RATIONALE_TRUNCATED_MARK}</span>}
          </p>
          <button
            type="button"
            onClick={() => setOpenRationale((v) => !v)}
            aria-expanded={openRationale}
            title={openRationale ? RATIONALE_COLLAPSE_TITLE : (truncated ? RATIONALE_EXPAND_TITLE_TRUNCATED : RATIONALE_EXPAND_TITLE)}
            className="inline-flex min-h-11 items-center text-[13px] font-semibold text-blue underline decoration-rule underline-offset-2 hover:decoration-blue"
          >
            {openRationale ? '收起依据' : '展开依据'}
          </button>
        </div>
      )}
    </div>
  )
}

/** 更新流行：标题直链事件页；「展开摘要」是独立的可访问按钮；
 * 展开后才显示完整摘要、所属专题锚点、来源与事件详情入口。 */
function FeedRow({ row }: { row: FeedUpdateRow }) {
  const [open, setOpen] = useState(false)
  const ev: NewsEvent = row.event
  const tm = feedTimeOf(ev.date)
  // 行首日期与段分界统一本地日（同一 feedLocalDay 纯函数）。
  const localDay = feedLocalDay(ev.date)
  const dayTitle = `${localDay ? fmtDateCNShort(localDay) : ''}${tm ? ' ' + tm : ''}`
  // srv-data（供应商数据注入标记）不在来源区渲染——未知源随 SourceChip 自身返回 null
  const visibleSourceIds = readableSourceIds(ev)
  const sourceNames = sourceNamesOf(visibleSourceIds)
  const summary = ev.summary ? stripSrvText(ev.summary) : ''
  return (
    <li
      id={`feed-ev-${ev.id}`}
      data-event-id={ev.id}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 border-b border-rule px-2 last:border-b-0"
    >
      <div className="min-w-0 py-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <time className="text-[13px] tabular-nums leading-5 text-ink2" title={dayTitle}>
            {localDay ? fmtDateCNShort(localDay) : ''}
            {tm ? ` ${tm}` : ''}
          </time>
          {row.isEvidence && (
            <span
              className="shrink-0 border border-brass px-1 text-[12px] leading-5 font-bold text-brass"
              title={pick(TODAY_COPY.feedEvidenceTitle, MACRO_MODE)}
            >
              {pick(TODAY_COPY.feedEvidenceBadge, MACRO_MODE)}
            </span>
          )}
          {row.breaking && (
            <span className="shrink-0 border border-up px-1 text-[12px] leading-5 font-bold text-up" title="所属专题紧急度 ≥4">
              突发
            </span>
          )}
        </div>
        <Link
          to={`/event/${encodeURIComponent(ev.id)}`}
          data-event-title
          className="block min-h-11 break-words py-1 font-serif text-[16px] font-bold leading-snug text-ink hover:text-blue hover:underline hover:decoration-rule hover:underline-offset-2"
        >
          {stripSrvText(ev.title)}
        </Link>
        {summary ? (
          <p className={cn('max-w-[68ch] text-[14px] leading-[1.65] text-ink2', !open && 'line-clamp-2')}>{summary}</p>
        ) : open ? (
          <p className="text-[13px] leading-5 text-ink2">该事件暂无摘要。</p>
        ) : null}
        {sourceNames.length > 0 ? (
          <p className="mt-0.5 text-[13px] leading-5 text-ink2">来源：{sourceNames.join('、')}</p>
        ) : null}
      </div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={`feed-more-${ev.id}`}
        className="my-2 inline-flex min-h-11 min-w-[72px] items-center justify-center border border-rule px-2 text-[13px] font-semibold text-ink transition hover:bg-paper2"
      >
        {open ? '收起摘要' : '展开摘要'}
      </button>
      {open && (
        <div id={`feed-more-${ev.id}`} className="col-span-2 border-t border-rule/70 pb-2 pt-2">
          {row.anchors.length > 0 ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span className="text-[13px] font-semibold text-ink2">所属专题</span>
              {row.anchors.map((a) => (
                <Link
                  key={a.story.id}
                  to={a.url}
                  className="inline-flex min-h-11 items-center text-[13px] text-blue underline-offset-2 hover:underline"
                  title={a.story.kind === 'stock' ? `${storyDisplayName(a.story)} · 进入专题` : `${storyDisplayName(a.story)} · 进入专题时间线`}
                >
                  {a.story.kind === 'stock' ? `个股 · ${storyDisplayName(a.story)}` : `专题 · ${storyDisplayName(a.story)}`} →
                </Link>
              ))}
            </div>
          ) : null}
          {visibleSourceIds.length > 0 && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span className="text-[13px] font-semibold text-ink2">来源</span>
              {visibleSourceIds.map((id) => <SourceChip key={id} sourceId={id} />)}
            </div>
          )}
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[13px] text-ink2">{ev.tags.length > 0 ? `标签：${ev.tags.slice(0, 4).join('、')}` : ''}</span>
            <Link
              to={`/event/${ev.id}`}
              className="inline-flex min-h-11 items-center text-[13px] font-semibold text-blue hover:underline"
              title={MACRO_MODE ? '打开事件详情页（完整来源/摘要/所属专题）' : '打开事件详情页（完整来源/摘要/相关标的）'}
            >
              事件详情 →
            </Link>
          </div>
        </div>
      )}
    </li>
  )
}
