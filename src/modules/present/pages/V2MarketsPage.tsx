import { useEffect } from 'react'
import { Link } from 'react-router'
import SearchButton from '@/modules/present/components/SearchButton'
import MacroCalendarStrip from '@/modules/present/components/terminal/MacroCalendarStrip'
import QuotesBoard from '@/modules/present/components/QuotesBoard'
import SpotBoard from '@/modules/present/components/SpotBoard'
import { COMMODITY_QUOTES } from '@/data/quotes'
import { useV2Query } from '@/modules/present/hooks/useV2Query'
import { useV2Stream } from '@/modules/present/hooks/useV2Stream'
import { fetchV2Indices } from '@/modules/present/lib/v2Api'

interface IndexQuote {
  symbol: string
  name: string
  price: number
  changePct?: number
  currency?: string
  asof?: string
}

export default function V2MarketsPage() {
  useEffect(() => {
    document.title = '市场 · Blue Line'
    return () => { document.title = 'Blue Line' }
  }, [])

  const indices = useV2Query('v2-indices', () => fetchV2Indices())
  useV2Stream(() => {
    void indices.refetch()
  })
  return (
    <div className="min-h-screen bg-paper text-ink">
      <header className="border-b border-rule px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <Link to="/terminal/hk" className="font-serif text-lg font-bold text-blue">Blue Line</Link>
          <span className="text-[11px] text-ink2">市场行情</span>
          <div className="ml-auto flex items-center gap-2">
            <SearchButton />
            <Link to="/v2" className="text-[12px] text-blue hover:underline">终端 →</Link>
            <Link to="/v2/terminal/hk" className="text-[12px] text-blue hover:underline">完整终端 →</Link>
            <Link to="/v2/forecasts" className="text-[12px] text-blue hover:underline">预测账本 →</Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl p-4">
        <MacroCalendarStrip />
        <h1 className="mb-3 mt-3 text-lg font-bold">全球指数</h1>
        {indices.loading && <p className="text-sm text-ink2">加载中…</p>}
        <div className="border border-rule">
          {(indices.data?.quotes ?? []).map((q) => {
            const item = q as IndexQuote
            const pct = item.changePct
            return (
              <div key={item.symbol} className="flex items-center justify-between border-b border-rule/60 px-3 py-2 last:border-b-0">
                <div>
                  <div className="text-[13px] font-medium">{item.name}</div>
                  <div className="font-mono text-[11px] text-ink2">{item.symbol} · {item.currency ?? ''}</div>
                </div>
                <div className="text-right">
                  <div className="font-mono text-[13px] tabular-nums">{item.price?.toLocaleString()}</div>
                  {pct != null && (
                    <div className={`font-mono text-[11px] tabular-nums ${pct >= 0 ? 'text-up' : 'text-down'}`}>
                      {pct >= 0 ? '+' : ''}{pct.toFixed(2)}%
                    </div>
                  )}
                </div>
              </div>
            )
          })}
          {!indices.loading && !(indices.data?.quotes ?? []).length && (
            <p className="px-4 py-6 text-center text-sm text-ink2">暂无指数数据</p>
          )}
        </div>
        {indices.data?.asof && <p className="mt-2 text-[11px] text-ink2">数据时间：{indices.data.asof}</p>}

        <div className="mt-5 grid gap-4 lg:grid-cols-2">
          <section className="border border-rule bg-paper2/30 p-4">
            <h2 className="mb-2 border-b border-rule pb-1.5 font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">期 货 实 时</h2>
            <QuotesBoard items={COMMODITY_QUOTES} />
          </section>
          <section className="border border-rule bg-paper2/30 p-4">
            <h2 className="mb-2 border-b border-rule pb-1.5 font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">现 货 报 价</h2>
            <SpotBoard />
          </section>
        </div>

      </main>
    </div>
  )
}
