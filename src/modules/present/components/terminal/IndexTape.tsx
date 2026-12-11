import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import { useMediaQuery } from '@/modules/present/hooks/useMediaQuery'
import { fmtPrice } from '@/modules/present/components/portfolio/format'
import { DIRECTION_META, directionOfDisplayValue, toDisplayValue } from '@/modules/present/lib/direction'

/** /api/index/quotes 单项（服务端 quotes.mjs fetchIndexQuotes 输出形状）。 */
type IndexQuote = {
  symbol: string
  name: string
  price: number | null
  changePct: number | null
  currency?: string | null
  asof: string | null
}

// 价格格式化收口（总表 v1）：本组件原先私有 fmtPrice（固定 2 位）删除
// 改用真源 fmtPrice（portfolio/format.ts：|x|<1 → 4 位、≥1 → 2 位+千分位——虚拟盘同规则）；
// fmtPct 仍私有—— 更名为
// pctView（返回「文案 + 着色档」两件，见下段）。
//
// 涨跌幅展示与方向同源：原实现 `fmtPct` 只拿数字（`v > 0 ? '+' : ''`）
// 着色判据另算（`>0`/`<0` 取**原始真值**）——数字与颜色分家：`0.001 → '+0.00%'` 按 up 着红、
// `-0.001 → '-0.00%'`（负零）按 down 着绿。现数值与配色由**同一展示值**派生
// （toDisplayValue(2) → directionOfDisplayValue），0（含四舍五入成 0）走 DIRECTION_META.flat
// 中性档（text-ink2），文案不带正负号；非零档与旧行为逐字相同。
const pctView = (v: number | null): { text: string; cls: string } => {
  if (v == null || !Number.isFinite(v)) return { text: '—', cls: 'text-ink2' }
  const dv = toDisplayValue(v, 2)
  const dir = directionOfDisplayValue(dv)
  return { text: `${dir === 'up' ? '+' : ''}${dv.toFixed(2)}%`, cls: DIRECTION_META[dir].color }
}
// 最近一个有成交时间戳的指数，压缩成 HH:MM（本地时区）作「更新时间」标注
const latestAsOf = (quotes: IndexQuote[]) => {
  const ts = quotes.map((q) => (q.asof ? Date.parse(q.asof) : NaN)).filter((t) => Number.isFinite(t))
  if (!ts.length) return null
  const d = new Date(Math.max(...ts))
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * 终端顶栏指数条：8 个宏观指数常驻一行。
 * 数据：GET /api/index/quotes（游客可读；服务端 60s 进程缓存，本组件 60s 轮询）。
 * 失败保留旧值照常显示（上游单只失败 price:null 显示）；从未成功则整条不渲染
 * （诚实：不显示假数据，也不占版面）。
 * 红涨绿跌规则：text-up（朱砂红涨）/ text-down（墨绿跌）——与 direction.ts 全站同源。
 * 375px：左侧指数区单行横向滚动（whitespace-nowrap + overflow-x-auto），右侧
 * 「市场日历」chip 固定不参与滚动，不折行不破布局。
 * 移动端首屏减负（terminal-ux-review）：<768px 默认收起为一行
 * 摘要（首个指数 + 「+N ▾」展开开关），点开展开完整行情条（含「收起 ▴」）；桌面端
 * 恒完整渲染。市场日历 chip 两种形态都在（折叠不吞入口）。
 * 点任一指数跳 /markets 市场日历条；chip 带 #macro-calendar 前端锚点直达（零后端）。 */
export default function IndexTape() {
  const [quotes, setQuotes] = useState<IndexQuote[] | null>(null)
  // 移动端首屏减负（terminal-ux-review /）：<768px 默认收起为一行摘要
  // （首个指数 + 「+N」），点开展开完整行情条；桌面端不受影响（恒完整渲染）。
  const isNarrow = useMediaQuery('(max-width: 767px)')
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    let stop = false
    const load = async () => {
      try {
        const r = await fetch('/api/index/quotes', { cache: 'no-store' })
        const d = await r.json().catch(() => null)
        if (stop) return
        if (r.ok && Array.isArray(d?.quotes) && d.quotes.length) setQuotes(d.quotes)
      } catch {
        /* 网络失败：保留旧值；无旧值继续不渲染 */
      }
    }
    void load()
    const timer = setInterval(load, 60_000) // 与服务端 60s 缓存同节奏
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [])

  if (!quotes) return null
  const asof = latestAsOf(quotes)

  if (isNarrow) {
    // 摘要行：首个指数名+价+涨跌 + 展开开关 + 「市场日历」chip 保留（入口不因折叠消失）。
    const first = quotes[0]
    const firstView = pctView(first.changePct)
    return (
      <div className="flex shrink-0 items-stretch border-b border-rule bg-paper" aria-label="宏观指数行情">
        {!expanded && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            aria-expanded={false}
            className="flex min-w-0 flex-1 items-center gap-x-2 whitespace-nowrap px-2 py-1 font-mono text-[11px] leading-4 text-ink2 transition hover:text-ink"
            title={`展开全部 ${quotes.length} 个宏观指数行情`}
          >
            <span className="shrink-0">宏观指数</span>
            <span className="flex min-w-0 shrink items-baseline gap-1 overflow-hidden">
              <span className="shrink-0 text-ink2">{first.name}</span>
              <span className="shrink-0 text-ink tabular-nums">{fmtPrice(first.price)}</span>
              <span className={cn('shrink-0 tabular-nums', firstView.cls)}>{firstView.text}</span>
            </span>
            <span className="ml-auto shrink-0">+{quotes.length - 1} ▾</span>
          </button>
        )}
        {expanded && (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-x-3 overflow-x-auto whitespace-nowrap px-2 py-1 font-mono text-[11px] leading-4">
              <button
                type="button"
                onClick={() => setExpanded(false)}
                aria-expanded={true}
                className="mr-1 shrink-0 text-ink2 transition hover:text-ink"
                title="收起指数行情（只显示摘要行）"
              >
                收起 ▴
              </button>
              {quotes.map((q) => {
                const view = pctView(q.changePct)
                return (
                  <Link
                    key={q.symbol}
                    to="/markets"
                    className="flex shrink-0 items-baseline gap-1 transition hover:text-ink"
                    title={`${q.name}（${q.symbol}）· 行情 ${q.asof ?? '未知'} · 点击看市场日历`}
                  >
                    <span className="text-ink2">{q.name}</span>
                    <span className="text-ink tabular-nums">{fmtPrice(q.price)}</span>
                    <span className={cn(view.cls, 'tabular-nums')}>{view.text}</span>
                  </Link>
                )
              })}
              {asof && (
                <span className="ml-auto shrink-0 text-[11px] text-ink2" title="最近一笔行情时间（本地时区）">
                  更新 {asof}
                </span>
              )}
            </div>
          </>
        )}
        <Link
          to="/markets#macro-calendar"
          className="flex shrink-0 items-center border-l border-rule px-2 text-[11px] text-blue transition hover:underline"
          title="未来 7 天市场日历（FOMC/CPI/OPEC/交割日/矿商财报日）"
        >
          市场日历
        </Link>
      </div>
    )
  }

  return (
    <div className="flex shrink-0 items-stretch border-b border-rule bg-paper" aria-label="宏观指数行情">
      <div className="flex min-w-0 flex-1 items-center gap-x-3 overflow-x-auto whitespace-nowrap px-2 py-1 font-mono text-[11px] leading-4">
        {quotes.map((q) => {
          const view = pctView(q.changePct)
          return (
            <Link
              key={q.symbol}
              to="/markets"
              className="flex shrink-0 items-baseline gap-1 transition hover:text-ink"
              title={`${q.name}（${q.symbol}）· 行情 ${q.asof ?? '未知'} · 点击看市场日历`}
            >
              <span className="text-ink2">{q.name}</span>
              <span className="text-ink tabular-nums">{fmtPrice(q.price)}</span>
              <span className={cn(view.cls, 'tabular-nums')}>{view.text}</span>
            </Link>
          )
        })}
        {asof && (
          <span className="ml-auto shrink-0 text-[11px] text-ink2" title="最近一笔行情时间（本地时区）">
            更新 {asof}
          </span>
        )}
      </div>
      <Link
        to="/markets#macro-calendar"
        className="flex shrink-0 items-center border-l border-rule px-2 text-[11px] text-blue transition hover:underline"
        title="未来 7 天市场日历（FOMC/CPI/OPEC/交割日/矿商财报日）"
      >
        市场日历
      </Link>
    </div>
  )
}
