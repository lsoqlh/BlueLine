import { useEffect, useMemo } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import PageShell from '@/modules/present/components/PageShell'
import QuotesBoard from '@/modules/present/components/QuotesBoard'
import SpotBoard from '@/modules/present/components/SpotBoard'
import { COMMODITY_QUOTES } from '@/data/quotes'
import { COMMODITY_REF_BY_QUOTE_SYMBOL, COMMODITY_REF_BY_SPOT_NAME, commodityStoryId } from '@/data/commodityLinks'
import { useNews } from '@/modules/present/store/newsStore'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import { ExchangeChips } from '@/modules/present/components/chips'
import MacroCalendarStrip from '@/modules/present/components/terminal/MacroCalendarStrip'
// 宏观内容补强：① 板块层 ② 今日市场环境（两者自带取数与卡片外框）
import RegimeBoard from '@/modules/present/components/RegimeBoard'
import SectorBoard from '@/modules/present/components/SectorBoard'
// 港股资金与筹码：港交所每日市场说明——成交额/涨跌家数/沽空比率/沽空榜
import HkFlowBoard from '@/modules/present/components/HkFlowBoard'
import { exchangeOf, exchangeLabel, EXCHANGE_OPTIONS, type Exchange } from '@/modules/present/lib/exchange'

/** 市场（一级页）：商品期货报价 + 现货价 + 个股索引。
 * 不再挂顶部跑马灯/品类 rail——跑马灯与「期货实时」二刷（同 21 品种），
 * 品类 rail 是预测钻取脊柱，放在行情页会跳走突兀。
 *
 * 个股区是一份**纯个股索引**（ticker + 名称，点进个股页）——导航入口，
 * 不展示任何预测内容。 */
export default function MarketsPage() {
  const { stories, refreshState } = useNews()
  const location = useLocation()
  // 命名批：IndexTape「市场日历」chip 带 #macro-calendar 锚点直达。
  // SPA 客户端导航不触发浏览器默认锚点滚动——落页后手动滚到日历条（零后端，前端锚点）。
  useEffect(() => {
    if (location.hash !== '#macro-calendar') return
    document.getElementById('macro-calendar')?.scrollIntoView({ block: 'start' })
  }, [location.hash])
  // 交易所过滤：单选，点已选中项取消回全部（与 Home 交易所 chips 同交互）。
  // 走 URL query：从个股页返回时筛选不丢，浏览器 back 自然恢复（与预测页同款）。
  const [searchParams, setSearchParams] = useSearchParams()
  const urlExchange = searchParams.get('exchange')
  const exchange: Exchange | null = EXCHANGE_OPTIONS.some((o) => o.id === urlExchange)
    ? (urlExchange as Exchange)
    : null
  const setExchange = (ex: Exchange | null) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (ex) next.set('exchange', ex)
      else next.delete('exchange')
      return next
    })
  }

  // 已存在的商品专题 id 集合（commodity-SPOT-*，kind='topic'）。只对「专题页确实存在」的品种给钻取链接，
  // 避免链到尚未回填/不存在的商品页；映射不上的品种（如白糖 SB=F、焦煤、贵金属等）保持不可点。
  const commodityStoryIds = useMemo(() => new Set(stories.map((s) => s.id).filter((id) => id.startsWith('commodity-SPOT-'))), [stories])

  const quoteHref = (symbol: string) => {
    const ref = COMMODITY_REF_BY_QUOTE_SYMBOL[symbol]
    if (!ref) return null
    const id = commodityStoryId(ref)
    return commodityStoryIds.has(id) ? `/story/${id}` : null
  }
  const spotHref = (name: string) => {
    const ref = COMMODITY_REF_BY_SPOT_NAME[name]
    if (!ref) return null
    const id = commodityStoryId(ref)
    return commodityStoryIds.has(id) ? `/story/${id}` : null
  }

  // 个股索引：只留 ticker + 名称做导航入口，按 ticker 稳定序。
  const stockRows = useMemo(() => {
    return stories
      .filter((s) => storyKindOf(s) === 'stock')
      .map((s) => ({ s, ticker: s.tickers?.[0] ?? s.title }))
      .sort((a, b) => a.ticker.localeCompare(b.ticker))
  }, [stories])

  // 交易所过滤：个股行按 ticker（tickers[0]，不反推 id）判定交易所。
  const exchangeRows = useMemo(
    () => (exchange ? stockRows.filter((r) => exchangeOf(r.ticker) === exchange) : stockRows),
    [stockRows, exchange],
  )

  return (
    <PageShell title="市场" sub="商品期货 · 现货 · 个股索引">
      {/* 宏观日历条：未来 7 天 FOMC/CPI/OPEC/交割日/
 矿商财报日；日历事实只展示不参与预测命中率。指数条点击落点。
 id=macro-calendar：IndexTape「市场日历」chip 前端锚点。 */}
      <div id="macro-calendar" className="mx-auto max-w-5xl">
        <MacroCalendarStrip />
      </div>

      {/* 今日市场环境：利率 → 美元/汇率 → 商品 → 风险偏好
 四条腿，放在商品与个股之前——分析结论是这几条腿此前在站点完全缺席（利率零数据源、
 汇率只有跑马灯报价、都没有日线与专题），而它们正是这轮下跌的定价主因。
 组件自带取数（api/regime，60s 缓存）与卡片外框，故本层不再套 section/标题。 */}
      <div className="mx-auto mt-4 max-w-5xl">
        <RegimeBoard />
      </div>

      {/* 港股资金与筹码：港交所每日市场说明。放在板块层之前——
 研报对港股这轮反弹的核心论证是「空头踩踏 + 放量」，而这一层此前完全缺席。
 ⚠ 面板**不含南向资金**（三个免费源均不可用，见实施记录「阻塞说明」）。 */}
      <div className="mx-auto mt-4 max-w-5xl">
        <HkFlowBoard />
      </div>

      {/* 板块层：把 590 只个股按行业归并成 ~28 个板块，
 给出中位收益 / 涨跌家数 / 领涨领跌 / 板块内预测分布。分析实证：20 笔最差 miss
 有 13 笔是「同周 + 同板块 + 同方向」的簇——缺这一层，读者与模型都看不
 「整个板块在系统性下跌」。组件自带取数（api/sectors，5 分钟缓存）。 */}
      <div className="mx-auto mt-4 max-w-5xl">
        <SectorBoard />
      </div>

      <div className="mx-auto mt-4 grid max-w-5xl gap-4 lg:grid-cols-2">
        <section className="border border-rule bg-paper2/30 p-4">
          <h2 className="mb-2 border-b border-rule pb-1.5 whitespace-nowrap font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">期 货 实 时</h2>
          <QuotesBoard items={COMMODITY_QUOTES} getHref={quoteHref} />
        </section>
        <section className="border border-rule bg-paper2/30 p-4">
          <h2 className="mb-2 border-b border-rule pb-1.5 whitespace-nowrap font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">现 货 报 价</h2>
          <SpotBoard getHref={spotHref} />
        </section>
      </div>

      {/* 个股索引：行只有 ticker + 名称，点进个股页——导航索引，不含预测内容。 */}
      <section className="mx-auto mt-4 max-w-5xl border border-rule bg-paper2/30 p-4">
        <h2 className="mb-2 flex items-center gap-2 border-b border-rule pb-1.5 whitespace-nowrap font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">
          个 股
          <span className="font-normal text-ink2">{stockRows.length} 只</span>
        </h2>
        <ExchangeChips value={exchange} onChange={setExchange} className="mb-2" />
        {exchangeRows.length ? (
          /* base 轨必须是 minmax(0,1fr)，不能留 grid 默认的 auto——auto 轨按 max-content 定宽，
 375 下整列被撑到 501px、行右侧被根 clip 裁掉，而 读 scrollWidth 恒绿看不。
 同款配方见 V2MarketsPage.tsx:146。 */
          <div className="grid grid-cols-[minmax(0,1fr)] gap-1 sm:grid-cols-2">
            {exchangeRows.map(({ s, ticker }) => (
              <Link
                key={s.id}
                to={`/story/${s.id}`}
                /* 折行口径沿旧实现：<lg 允许换行（ticker 章 + 标题各得所需），≥lg 一行不折。
 行内只剩两件固定内容（章 + 标题）。 */
                className="flex flex-wrap items-center gap-x-2 gap-y-1 border border-rule bg-paper2/40 px-2 py-1.5 transition hover:bg-paper2/80 lg:flex-nowrap"
              >
                <span className="shrink-0 border border-blue/40 bg-blue/10 px-1.5 py-px text-[11px] font-bold text-blue">{ticker}</span>
                {/* grow + basis-36：flex-basis 决定折行点（basis 0 会让 flex-wrap 永不折行、标题被压到 0px）。 */}
                <span className="min-w-0 grow basis-36 truncate text-[12px] text-ink" title={s.title}>{s.title}</span>
              </Link>
            ))}
          </div>
        ) : (
          /* 实测：裸「暂无个股页」补因——区分「全库未加载/加载失败」
 （可重试）与「该过滤面下确无跟踪个股」，不再让空列表读成页面坏了。 */
          <p className="py-3 text-center text-[12px] text-ink2">
            {exchange
              ? `暂无${exchangeLabel(exchange)}个股（该交易所暂无跟踪中的个股页）。`
              : stories.length === 0
                ? '暂无个股数据（数据尚未加载或加载失败）'
                : '暂无跟踪中的个股页'}
            {!exchange && stories.length === 0 && (
              <button
                type="button"
                onClick={() => void refreshState()}
                className="ml-2 font-semibold text-blue transition hover:underline"
              >
                重试
              </button>
            )}
          </p>
        )}
      </section>
    </PageShell>
  )
}
