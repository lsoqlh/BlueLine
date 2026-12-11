import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import SearchButton from '@/modules/present/components/SearchButton'
import { useV2Query } from '@/modules/present/hooks/useV2Query'
import { useV2Stream } from '@/modules/present/hooks/useV2Stream'
import { fetchV2Forecasts, type V2ForecastItem } from '@/modules/present/lib/v2Api'
import { fmtDate } from '@/modules/present/lib/dates'
import { CleanText } from '@/modules/present/lib/cleanText'

/** 页签 → 服务端查询参数（服务端 `a9f78ad` 起支持 kind/status 组合过滤；非法值
 * 400，不再静默回空集）。**筛选一律交给服务端**——本地不再筛一遍（旧实现在客户端
 * `items.filter(...)` 上跑，分母是切片长，正是「假空态/数字对不上」的病灶）。
 * key 必须带页签（见下方 useV2Query 调用）：否则切页签会命中上一档的 60s 缓存。 */
const FILTERS = [
  { id: 'event', label: '事件预测', params: { kind: 'event' } },
  { id: 'pending', label: '待验证', params: { kind: 'event', status: 'pending' } },
  { id: 'graded', label: '已复盘', params: { kind: 'event', status: 'graded' } },
] as const

/** 页签标签旁的计数：与服务端 `counts` 同源（全站真值，不随当前筛选/切片变化）。
 * 只有「事件预测」页签的计数是准确的：服务端的 pending/graded 计数不分 kind，
 * 而本页只列事件预测——宁可不显示，也不拿含其它类的总数冒充事件数。 */
const COUNT_KEY: Record<string, 'event'> = { event: 'event' }

/** 单页条数（「加载更多」按同尺寸续取）。 */
const PAGE_SIZE = 300

/** 列表项去重键（主查询每次刷新 + 追加页可能重叠）：story+标题/日期三元组。 */
function itemKey(it: V2ForecastItem): string {
  return `${it.storyId}|${it.kind}|${it.title ?? ''}|${it.date ?? ''}`
}

function titleOf(item: V2ForecastItem): string {
  return item.title ? String(item.title) : '(未命名预测)'
}

function linkFor(item: V2ForecastItem): string {
  const tickers = Array.isArray(item.tickers) ? item.tickers : []
  const t = tickers[0]
  if (t && /\.(HK|AX|SS|SZ)$/i.test(t)) return `/v2/terminal/${t.includes('.HK') ? 'hk' : t.includes('.AX') ? 'ax' : 'cn'}/stock/${t}`
  return `/story/${item.storyId}`
}

export default function V2ForecastPage() {
  const [filter, setFilter] = useState<string>('event')
  const [more, setMore] = useState<V2ForecastItem[]>([]) // 「加载更多」的追加页（按页签隔离）
  const [loadingMore, setLoadingMore] = useState(false)
  const active = FILTERS.find((f) => f.id === filter) ?? FILTERS[0]

  useEffect(() => {
    document.title = '分析层（可选）· 预测账本 · Blue Line'
    return () => { document.title = 'Blue Line' }
  }, [])

  // ⚠ key 带页签：切页签不会命中上一档缓存（缓存按页签各存一份，60s TTL 内来回切零闪烁）
  const forecasts = useV2Query(`v2-forecasts:${filter}`, () => fetchV2Forecasts({ ...active.params, limit: PAGE_SIZE }))
  useV2Stream(() => {
    void forecasts.refetch()
  })

  // 切页签清空追加页（不同筛选的追加页不能混在同一列表里）；filterRef 供在飞的续页判定归属
  const filterRef = useRef(filter)
  useEffect(() => {
    filterRef.current = filter
    setMore([])
  }, [filter])

  // 续页游标：首屏取主查询的 nextOffset，之后由每个追加页推进（**不能一直读主查询的
  // nextOffset**——它是首页的续页指针，追加后不变，会反复请求同一页、按钮永不消失）。
  const [cursor, setCursor] = useState<number | null>(null)
  useEffect(() => {
    if (more.length === 0) setCursor(forecasts.data?.nextOffset ?? null)
  }, [forecasts.data, more.length])

  const page = forecasts.data
  const counts = page?.counts

  // items = 主查询结果 + 追加页（去重：主查询会随 SSE 刷新，与追加页可能重叠）
  const items = useMemo(() => {
    const head = page?.items ?? []
    if (more.length === 0) return head
    const seen = new Set(head.map(itemKey))
    return [...head, ...more.filter((x) => !seen.has(itemKey(x)))]
  }, [page, more])

  const total = page?.total ?? 0
  // 已显示数 ≥ 全量 = 没有更多（防陈旧游标空转；也是「按钮该消失」的唯一判据）
  const canLoadMore = items.length < total && cursor != null

  const loadMore = async () => {
    if (cursor == null || loadingMore || items.length >= total) return
    const forFilter = filter // 本次续页所属页签（响应回来时据此判定是否已被切走）
    setLoadingMore(true)
    try {
      const next = await fetchV2Forecasts({ ...active.params, offset: cursor, limit: PAGE_SIZE })
      // 竞态守卫（自测实测到过）：请求在飞期间用户切了页签 → **丢弃**这批续页，
      // 否则上一档的后半页会混进新页签的列表（「当前筛选 1679 · 已显示 544」这种串数据）。
      if (forFilter !== filterRef.current) return
      setCursor(next.nextOffset ?? null)
      setMore((prev) => [...prev, ...(next.items ?? [])])
    } catch {
      // 失败不谎报「已加载」：按钮留在原地（计数行始终显示「已显示 N / 共 total」，可再点）
    } finally {
      setLoadingMore(false)
    }
  }

  return (
    <div className="min-h-screen bg-paper text-ink">
      <header className="border-b border-rule px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <Link to="/terminal/hk" className="font-serif text-lg font-bold text-blue">Blue Line</Link>
          <span className="text-[11px] text-ink2">分析层（可选）· 预测账本</span>
          <SearchButton />
          <Link to="/v2" className="text-[12px] text-blue hover:underline">终端 →</Link>
          <Link to="/v2/markets" className="text-[12px] text-blue hover:underline">市场 →</Link>
          <div className="ml-auto flex items-center gap-2">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                className={`rounded-none border px-2 py-1 text-[12px] transition ${filter === f.id ? 'border-ink bg-ink text-paper' : 'border-rule text-ink2 hover:border-ink2'}`}
              >
                {f.label}
                {/* 计数 = 服务端 counts（全站真值）；无准确口径的页签不显示数字 */}
                {counts && COUNT_KEY[f.id] ? ` ${counts[COUNT_KEY[f.id]]}` : ''}
              </button>
            ))}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl p-4">
        {/* 计数口径：**当前筛选 = 服务端 `total`**（该筛选下的全量，与切片无关）；
 **全站 = `counts.event`**（事件预测全站真值）。旧实现写 `items.length`（切片长）
 且拿它当全站数——切页签/翻页时数字就自相矛盾。已显示数只在真的被切片时分外标出。 */}
        <p className="mb-3 text-[12px] text-ink2">
          当前筛选 {total} 条 · 全站事件预测共 {counts?.event ?? 0} 条
          {items.length < total ? ` · 已显示 ${items.length} 条` : ''}
        </p>
        {/* S21（sitewide-copy-cleanup）：可见行压成一句、细则下沉 details——
 细则不改变用户决策（三问①②皆否）；合规词「仅供参考·不构成投资建议」保留在可见层。 */}
        <div className="mb-4 border border-rule bg-paper2/30 px-3 py-2 text-[12px] leading-5 text-ink2">
          <p>
            可选分析层，不是本站目的：历史判断的留痕与裁决记录（演示「可裁决」设计）· 不构成投资建议 · 完整口径见
            <Link to="/methodology" className="text-blue hover:underline">方法论</Link>
          </p>
          <details>
            <summary className="cursor-pointer text-ink2">口径说明</summary>
            <p className="mt-1 text-ink2">
              本页是可选分析层，不是本站目的：内容为历史判断的留痕与裁决记录，用于演示「可裁决」设计，不构成投资建议。部分命中与无法证实不计入命中率分母；事件依据发生变化时旧预测会被新预测替换：被替换的事件预测不进入命中率战绩（不裁决）；已确认日程不纳入命中率；公告原文级管理表态抽取以 A 股（东财正文级）为主，港股与澳股暂无原文级覆盖、由标题级来源兜底，其表态主要依赖事件流归纳；所有 AI 生成预测仅供参考，不构成投资建议。
            </p>
          </details>
        </div>

        {forecasts.loading && <p className="text-sm text-ink2">加载中…</p>}
        <div className="space-y-3">
          {items.map((item, idx) => (
            <section key={`${item.storyId}-${item.title ?? item.date}-${idx}`} className="border border-rule p-4">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink2">
                <span className="rounded-none border border-rule px-1.5 py-0.5">事件预测</span>
                {item.date && <span>{fmtDate(item.date)}</span>}
                {item.confidence != null && <span>置信 {String(item.confidence)}</span>}
                {item.verdict ? (
                  <span className="rounded-none border border-rule px-1.5 py-0.5">
                    已复盘：{String(item.verdict.status ?? '')}
                  </span>
                ) : (
                  <span className="rounded-none border border-blue/40 bg-blue/10 px-1.5 py-0.5 text-blue">待验证</span>
                )}
              </div>
              <h2 className="mt-2 text-[15px] font-semibold leading-6">{titleOf(item)}</h2>
              {/* 断句修复：原 line-clamp-3 无展开入口（截断即丢失，
 触屏零可达）——去截断完整显示（口径=完整可复核）。 */}
              {Boolean(item.rationale) && <p className="mt-1 text-[12px] leading-5 text-ink2"><CleanText text={String(item.rationale)} /></p>}
              <div className="mt-2 text-[11px] text-ink2">
                <Link to={linkFor(item)} className="text-blue hover:underline">{item.storyTitle}</Link>
              </div>
            </section>
          ))}
          {!forecasts.loading && items.length === 0 && (
            /* .2 弃权外显：整页空态用长版（短版不得单独用于整页空态）；
 筛选空态说清原因是筛选，不冒充「没有预测」——空态文案按**服务端 total** 分叉，
 不是按切片（切片为空但 total>0 属加载/竞态，不该说「暂无」）。 */
            <p className="py-8 text-center text-sm leading-6 text-ink2">
              {total > 0
                ? '本页暂无条目——数据仍在加载，请稍候或切换页签。'
                : filter === 'event'
                  ? '暂无事件预测记录——该层为可选，新闻事件收集与更新流不受影响。'
                  : '当前筛选下暂无事件预测记录。'}
            </p>
          )}
          {canLoadMore && (
            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={loadingMore}
                className="rounded-none border border-rule px-3 py-1.5 text-[12px] text-ink2 transition hover:border-ink2 hover:text-ink disabled:cursor-default disabled:text-ink2"
              >
                {loadingMore ? '加载中…' : `加载更多（已显示 ${items.length} / 共 ${total} 条）`}
              </button>
            </div>
          )}
        </div>
      </main>
    </div>
  )
}
