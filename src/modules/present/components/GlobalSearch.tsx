import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Link, useNavigate } from 'react-router'
import { fetchV2Search, type V2SearchHit } from '@/modules/present/lib/v2Api'
import { fmtDate } from '@/modules/present/lib/dates'
import { stockCategoryOf } from '@/modules/present/components/terminal/terminalData'
import { stockNameOf } from '@/modules/present/components/terminal/terminalData'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import Modal from '@/modules/present/components/Modal'

/** macro 搜索兜底过滤（「/api/v2/search 不含个股」）：服务端已过滤，
 * 前端再挡一道——kind='stock' 的结果不展示（个股页已软下线、点进去只会落回 `/`）。
 * full 回滚态返回原样。 */
const keepHit = (s: V2SearchHit): boolean => !MACRO_MODE || s.type === 'event' || s.kind !== 'stock'

/** 搜索状态机——初始 / 输入待检索 / 加载中 / 有结果 / 无结果 / 失败。
 * 只有「当前查询的请求已完成且结果为空」才允许显示「没有匹配结果」；防抖窗口内
 * 绝不能用上一次查询的空状态冒充当前查询。 */
type SearchPhase = 'idle' | 'debouncing' | 'loading' | 'ready' | 'error'

const TYPE_LABEL = { event: '事件', story: '专题' } as const

export default function GlobalSearch({ onClose, documentNavigation = false }: { onClose: () => void; documentNavigation?: boolean }) {
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [items, setItems] = useState<V2SearchHit[]>([])
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [phase, setPhase] = useState<SearchPhase>('idle')
  /** 已经拿到响应的查询词（成功或失败都算「已完成」）——与输入框当前词分开，
 * 用来阻止旧请求的进度/空态被当成新查询的结果。 */
  const [settledQuery, setSettledQuery] = useState('')
  const [loadingMore, setLoadingMore] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [truncated, setTruncated] = useState(false)
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const requestGenerationRef = useRef(0)
  const currentQueryRef = useRef('')
  const loadingMoreRef = useRef(false)
  const needle = q.trim()
  const settled = needle.length > 0 && settledQuery === needle
  const busy = needle.length > 0 && !settled
  const showError = settled && phase === 'error'

  useEffect(() => {
    // 首页与分页共用请求代次；新查询、清空和关闭都会让旧响应失效。
    const generation = ++requestGenerationRef.current
    loadingMoreRef.current = false
    setLoadingMore(false)
    if (!needle) {
      setItems([])
      setNextOffset(null)
      setTruncated(false)
      setPhase('idle')
      setSettledQuery('')
      return
    }
    let alive = true
    const isCurrent = () => alive && requestGenerationRef.current === generation && currentQueryRef.current === needle
    setPhase('debouncing')
    const timer = setTimeout(() => {
      if (!isCurrent()) return
      setPhase('loading')
      fetchV2Search(needle, { limit: 8 })
        .then((out) => {
          if (!isCurrent()) return
          setItems((out.items ?? []).filter(keepHit))
          setNextOffset(out.nextOffset ?? null)
          setTruncated(out.truncated ?? false)
          setSettledQuery(needle)
          setPhase('ready')
        })
        .catch(() => {
          if (!isCurrent()) return
          setItems([])
          setNextOffset(null)
          setTruncated(false)
          setSettledQuery(needle)
          setPhase('error')
        })
    }, 200)
    return () => {
      alive = false
      clearTimeout(timer)
      if (requestGenerationRef.current === generation) requestGenerationRef.current += 1
      loadingMoreRef.current = false
    }
  }, [needle])

  const expanded = settled && phase === 'ready' && items.length > 0
  const activeId = expanded && items[activeIndex] ? `${listId}-${activeIndex}` : undefined
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  const resultHref = (s: V2SearchHit): string => {
    if (s.type === 'event') return `/event/${s.id}`
    // macro：个股入口（/terminal/*、/stock/:id）已软下线 ⇒ 一律回专题页
    if (MACRO_MODE) return `/story/${s.id}`
    const t = s.tickers?.[0] ?? ''
    const c = t ? stockCategoryOf(t) : null
    return c ? `/terminal/${c}/stock/${t}` : `/story/${s.id}`
  }
  const openHref = (href: string) => {
    onClose()
    // 独立 /news 入口没有 App 路由表；整页跳转才能打开专题或事件详情。
    if (documentNavigation) window.location.assign(href)
    else navigate(href)
  }
  const openAt = (idx: number) => {
    const s = items[idx]
    if (!s) return
    openHref(resultHref(s))
  }
  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // 加载中列表不渲染：禁止方向键/回车选中上一查询的隐藏结果。
    if (!expanded || e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex((prev) => Math.min(items.length - 1, prev + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex((prev) => Math.max(-1, prev - 1))
    } else if (e.key === 'Enter' && activeIndex >= 0) {
      e.preventDefault()
      openAt(activeIndex)
    }
  }

  const loadMore = () => {
    const offset = nextOffset
    const query = needle
    if (offset == null || loadingMoreRef.current || !settled || phase !== 'ready') return
    const generation = requestGenerationRef.current
    loadingMoreRef.current = true
    setLoadingMore(true)
    const isCurrent = () => requestGenerationRef.current === generation && currentQueryRef.current === query
    fetchV2Search(query, { offset, limit: 8 })
      .then((out) => {
        if (!isCurrent()) return
        setItems((prev) => {
          const seen = new Set(prev.map((s) => `${s.type}:${s.id}`))
          return [...prev, ...(out.items ?? []).filter((s) => keepHit(s) && !seen.has(`${s.type}:${s.id}`))]
        })
        setNextOffset(out.nextOffset ?? null)
        setTruncated(out.truncated ?? false)
      })
      .catch(() => { /* 当前查询保留已有结果；旧查询错误不覆盖新状态。 */ })
      .finally(() => {
        if (!isCurrent()) return
        loadingMoreRef.current = false
        setLoadingMore(false)
      })
  }


  return (
    <Modal
      onClose={onClose}
      label="全局搜索"
      initialFocusRef={inputRef}
      busy={busy}
      overlayClassName="pt-[10vh]"
      panelClassName="max-w-xl"
    >
        <div className="border-b border-rule p-3">
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={expanded}
            aria-controls={expanded ? listId : undefined}
            aria-activedescendant={activeId}
            value={q}
            onChange={(e) => {
              setActiveIndex(-1)
              currentQueryRef.current = e.target.value.trim()
              setQ(e.target.value)
            }}
            onKeyDown={onInputKeyDown}
            aria-label={MACRO_MODE ? '搜索专题与事件' : '搜索股票、专题与事件'}
            placeholder={MACRO_MODE ? '搜索专题、事件关键词' : '搜索股票、专题、事件关键词'}
            className="w-full rounded-none border border-rule bg-paper px-3 py-2 text-sm text-ink outline-none placeholder:text-ink2/70 focus:border-blue"
          />
          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-ink2">
            {/* 跨市场搜索提示（terminal-ux-review）：结果本就是全站融合（fetchV2Search），
 轻量一句话让普通用户知道港股分类之外也搜得到（如「贵州茅台」→ A 股） */}
            <span className="min-w-0 leading-4">
              {MACRO_MODE ? '全局搜索 · 专题与事件（不含个股）' : '全局搜索 · 支持跨市场（如搜「贵州茅台」可找到 A 股）'}
            </span>
            <button type="button" onClick={onClose} className="shrink-0 text-ink2 hover:text-ink">关闭 Esc</button>
          </div>
        </div>
        <div className="max-h-[60vh] overflow-y-auto">
          {/* 加载态与空态互斥——请求完成且当前查询确实为空，才显示「没有匹配结果」。
 busy 期间不渲染上一查询的条目，避免旧结果冒充新查询。 */}
          {busy && (
            <div role="status" aria-live="polite" className="px-4 py-3 text-[12px] text-ink2">
              搜索中…
            </div>
          )}
          {showError && (
            <p role="status" className="px-4 py-3 text-[12px] text-ink2">
              搜索暂时失败，请稍后重试。
            </p>
          )}
          {settled && phase === 'ready' && (
            <p role="status" aria-live="polite" className="px-4 py-1.5 text-[11px] text-ink2">
              {items.length > 0
                ? `已显示 ${items.length} 条结果${truncated ? ' · 还有更多' : ''}`
                : '没有匹配结果'}
            </p>
          )}
          {expanded && (
            <ul id={listId} role="listbox" aria-label="搜索结果">
              {items.map((s, idx) => {
                const option = {
                  id: `${listId}-${idx}`,
                  role: 'option',
                  'aria-selected': idx === activeIndex,
                  'aria-posinset': idx + 1,
                  'aria-setsize': items.length,
                  tabIndex: -1,
                }
                if (s.type === 'event') {
                  return (
                    <li role="presentation" key={`event-${s.id}`} className="border-b border-rule/60 last:border-b-0">
                      <Link
                        {...option}
                        to={`/event/${s.id}`}
                        onClick={(e) => {
                          if (!documentNavigation) return onClose()
                          e.preventDefault()
                          openHref(`/event/${s.id}`)
                        }}
                        className={`block px-4 py-2 transition hover:bg-paper2 ${idx === activeIndex ? 'bg-paper2' : ''}`}
                      >
                        <div className="text-[13px] font-medium text-ink">{s.title}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-ink2">
                          <span className="border border-rule px-1 font-mono leading-4">{TYPE_LABEL.event}</span>
                          <span>{fmtDate(s.date)}</span>
                          <span className="min-w-0 truncate">来自：{s.storyTitle}</span>
                        </div>
                      </Link>
                    </li>
                  )
                }
                const t = s.tickers?.[0] ?? ''
                const c = t ? stockCategoryOf(t) : null
                const href = MACRO_MODE ? `/story/${s.id}` : c ? `/terminal/${c}/stock/${t}` : `/story/${s.id}`
                // macro：不确定股名（个股已下线，标题即专题名）
                const name = !MACRO_MODE && s.tickers?.[0]
                  ? stockNameOf({ ...s, title: s.title, kind: s.kind, tickers: s.tickers } as never)
                  : s.title
                return (
                  <li role="presentation" key={s.id} className="border-b border-rule/60 last:border-b-0">
                    <Link
                      {...option}
                      to={href}
                      onClick={(e) => {
                        if (!documentNavigation) return onClose()
                        e.preventDefault()
                        openHref(href)
                      }}
                      className={`block px-4 py-2 transition hover:bg-paper2 ${idx === activeIndex ? 'bg-paper2' : ''}`}
                    >
                      <div className="text-[13px] font-medium text-ink">{name || s.title}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-ink2">
                        {/* 默认不暴露 commodity-… 这类内部技术标识；只给类型/事件数。 */}
                        <span className="border border-rule px-1 font-mono leading-4">{TYPE_LABEL.story}</span>
                        {!MACRO_MODE && <span className="font-mono">{t || s.id}</span>}
                        {!MACRO_MODE && s.category && <span>{s.category}</span>}
                        <span>{s.eventTotal} 条事件</span>
                      </div>
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
          {settled && phase === 'ready' && nextOffset != null && (
            <button
              type="button"
              onClick={loadMore}
              disabled={loadingMore}
              className="block w-full border-t border-rule px-4 py-2 text-center text-[12px] text-blue transition hover:bg-paper2 disabled:opacity-50"
            >
              {loadingMore ? '加载中…' : '加载更多结果'}
            </button>
          )}
        </div>
    </Modal>
  )
}
