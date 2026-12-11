import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import VirtualList from '@/modules/present/components/VirtualList'
import SearchButton from '@/modules/present/components/SearchButton'
import { useV2Query, invalidateV2Query } from '@/modules/present/hooks/useV2Query'
import { useV2Stream } from '@/modules/present/hooks/useV2Stream'
import { fetchV2Terminal, fetchV2Story, fetchV2StoryEvents, type V2StorySummary } from '@/modules/present/lib/v2Api'
import { fmtDate } from '@/modules/present/lib/dates'

const CATEGORIES = [
  { id: 'hk', label: '港股' },
  { id: 'ax', label: 'ASX' },
  { id: 'cn', label: 'A股' },
  { id: 'commodity', label: '大宗商品' },
] as const

function storyName(s: V2StorySummary) {
  const t = s.tickers?.[0] ?? ''
  const n = s.title.replace(/（[^）]*）个股动态$/, '').replace(/个股动态$/, '').trim()
  return n && n.toUpperCase() !== t ? n : t || s.title
}

export default function V2Page() {
  const [category, setCategory] = useState<string>('hk')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [q, setQ] = useState('')

  // limit 500 = `/api/v2/terminal/*` 接口上限（服务端钳位，**单次取不全**）。当前最大类
  // A股 306 < 500 未触发；涨过 500 时由下方计数行用 `total` 对账——如实标注
  // 「已显示 N / 共 M 只」，不静默截断（与 /v2/markets、完整终端同族）。
  // 不在前端加翻页循环：该接口单页上限由服务端定，「取全」属服务端能力，先保证不撒谎。
  // 加 `fields=lean` —— 列表项不再回 `forecast`/`analysis`/`record` 三个重字段
  // （实测每项 ~24KB ⇒ limit=500 达 4.6MB；详情仍由 /api/v2/stories/:id 另取）。
  const terminal = useV2Query(`v2-terminal-${category}`, () => fetchV2Terminal(category, { limit: 500, fields: 'lean' }))
  const fetchedStocks = terminal.data?.items?.length ?? 0
  const totalStocks = terminal.data?.total ?? 0
  const items = useMemo(() => {
    const list = terminal.data?.items ?? []
    const keyword = q.trim().toLowerCase()
    if (!keyword) return list
    return list.filter((s) =>
      s.tickers?.some((t) => t.toLowerCase().includes(keyword)) ||
      s.title.toLowerCase().includes(keyword),
    )
  }, [terminal.data, q])

  const selected = items.find((s) => s.id === selectedId) ?? items[0] ?? null
  useEffect(() => {
    if (selected && !selectedId) setSelectedId(selected.id)
  }, [selected, selectedId])

  useEffect(() => {
    document.title = '新闻终端 · Blue Line'
    return () => { document.title = 'Blue Line' }
  }, [])

  const story = useV2Query(
    selected ? `v2-story-${selected.id}` : 'v2-story-empty',
    () => fetchV2Story(selected!.id, { includeEvents: false }),
    { enabled: Boolean(selected) },
  )
  const events = useV2Query(
    selected ? `v2-events-${selected.id}` : 'v2-events-empty',
    () => fetchV2StoryEvents(selected!.id, { limit: 30 }),
    { enabled: Boolean(selected) },
  )

  // v2 SSE（全局单例连接，useV2Stream ref 转发保持 category/selected 闭包最新）：
  // 服务端有变更时，让所有 v2 query 在下次读取时重新拉取。
  useV2Stream(() => {
    invalidateV2Query(`v2-terminal-${category}`)
    if (selected) invalidateV2Query(`v2-story-${selected.id}`)
    if (selected) invalidateV2Query(`v2-events-${selected.id}`)
    void terminal.refetch()
    void story.refetch()
    void events.refetch()
  })

  return (
    <div className="min-h-screen bg-paper text-ink">
      <header className="border-b border-rule px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <Link to="/terminal/hk" className="font-serif text-lg font-bold text-blue">Blue Line</Link>
          {/* S29：「按需加载」性能实现描述无用户行动 → 进 title；「预览版」诚实保留 */}
          <span className="text-[11px] text-ink2" title="时间线按需加载">预览版</span>
          <SearchButton />
          <Link to="/v2/terminal/hk" className="ml-auto text-[12px] text-blue hover:underline">完整终端 →</Link>
          <Link to="/v2/markets" className="text-[12px] text-blue hover:underline">市场 →</Link>
          <Link to="/v2/forecasts" className="text-[12px] text-blue hover:underline">预测账本 →</Link>
          <div className="flex items-center gap-2">
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => { setCategory(c.id); setSelectedId(null) }}
                className={`rounded-none border px-2 py-1 text-[12px] transition ${category === c.id ? 'border-ink bg-ink text-paper' : 'border-rule text-ink2 hover:border-ink2'}`}
              >
                {c.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      <div className="mx-auto flex min-h-[calc(100vh-60px)] max-w-7xl flex-col gap-0 md:flex-row">
        <aside className="w-full border-b border-rule p-3 md:w-64 md:border-b-0 md:border-r">
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索代码或名称"
            className="mb-2 w-full rounded-none border border-rule px-2 py-1.5 text-sm outline-none focus:border-blue"
          />
          {/* 计数口径：无截断 = 现有「共 N 只」（当前视图数，含搜索过滤）；列表被切片咬到
 （取回 < 服务端 total，终端接口单次上限 500）则改报名单口径——不静默截断。 */}
          <p className="mb-2 text-[11px] text-ink2">
            {totalStocks > fetchedStocks
              ? `列表已显示 ${fetchedStocks} / 共 ${totalStocks} 只${q.trim() ? `（当前筛选 ${items.length} 只）` : ''}`
              : `共 ${items.length} 只`}
          </p>
            <VirtualList
              items={items}
              itemHeight={48}
              className="max-h-[70vh]"
              getKey={(s) => s.id}
              renderItem={(s) => {
                const t = s.tickers?.[0] ?? ''
                return (
                  <button
                    type="button"
                    onClick={() => setSelectedId(s.id)}
                    className={`flex h-full w-full items-center justify-between gap-2 px-2 text-left transition ${selected?.id === s.id ? 'bg-paper2' : 'hover:bg-paper2/60'}`}
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] font-medium">{storyName(s)}</span>
                      <span className="block font-mono text-[11px] text-ink2">{t || s.title}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-ink2">{s.eventTotal} 条</span>
                  </button>
                )
              }}
            />
        </aside>

        <main className="min-w-0 flex-1 p-4">
          {selected && story.data ? (
            <div className="grid gap-4 lg:grid-cols-2">
              <section className="border border-rule p-4">
                <h2 className="text-lg font-bold">{storyName(selected)}</h2>
                <p className="mt-1 text-[12px] text-ink2">{selected.tickers?.join(' / ') ?? ''}</p>
                <dl className="mt-4 grid grid-cols-2 gap-3 text-[13px]">
                  <div><dt className="text-ink2">状态</dt><dd>{story.data.status}</dd></div>
                  <div><dt className="text-ink2">紧急度</dt><dd>{story.data.urgency}</dd></div>
                  <div><dt className="text-ink2">事件总数</dt><dd>{story.data.eventTotal}</dd></div>
                  <div><dt className="text-ink2">待验证预测</dt><dd>{story.data.pendingForecastCount}</dd></div>
                  <div><dt className="text-ink2">最近事件</dt><dd>{story.data.latestEventDate ?? '—'}</dd></div>
                  <div><dt className="text-ink2">AI 分析</dt><dd>{story.data.hasAnalysis ? '有' : '无'}</dd></div>
                </dl>
                <div className="mt-4 border-t border-rule pt-3 text-[12px]">
                  <Link to={`/v2/terminal/${category}/stock/${selected.tickers?.[0] ?? ''}`} className="text-blue hover:underline">
                    在完整终端中打开 →
                  </Link>
                </div>
              </section>

              <section className="border border-rule p-4">
                <h3 className="mb-2 text-sm font-bold">事件时间线</h3>
                {events.loading && <p className="text-[12px] text-ink2">加载中…</p>}
                <ul className="max-h-[70vh] space-y-2 overflow-y-auto">
                  {(events.data?.items ?? []).slice().reverse().map((ev) => (
                    <li key={ev.id} className="border-b border-rule/60 pb-2 last:border-b-0">
                      <div className="text-[11px] text-ink2">{fmtDate(ev.date)}</div>
                      <Link to={`/event/${ev.id}`} className="text-[13px] leading-5 hover:text-blue hover:underline">
                        {ev.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          ) : (
            <div className="p-8 text-center text-ink2">请选择一只股票，或等待数据加载。</div>
          )}
        </main>
      </div>
    </div>
  )
}
