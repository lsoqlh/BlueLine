/**
 * 美股（裸代码）个股页 = 终端双面板组合（「美股页面形态对齐终端」）。
 *
 * StoryPage 的 stock 分支按 ticker 分流：核心市场（港股/ASX/A股）沿用旧个股页形态，
 * 美股裸代码（exchangeOf==='us'，如 NVDA/AAPL/TSLA）渲染本组件——OverviewPane
 * （行情头/价格图/预测列表/战绩）+ EventsPane（依据过滤/事件线）直接复用，与
 * /terminal 单股视图同视觉同交互。
 * 其他后缀（.T/.PA/.KS 等）与 SPOT-* 现货码（exchangeOf==='other'）不走本形态
 * （非股票码/非美股不上美股 chrome，保持旧个股页既有行为）。
 *
 * 边界：不新增「美股」品类（四类宇宙宪法不动）；路由仍是 /story/:id
 * （搜索命中、Watchlist、预测账本等既有链接不变）；server/ 零改动（行情走既有
 * /api/stock/snapshot|history 旁路，EODHD 收盘懒写）。
 *
 * 布局：两列自然流动、整页单滚动条——概览列不再 sticky/内部滚动
 * （短页 sticky 行程为零且 max-h 藏内容、长页制造滚动链冲突，实测实证「怎么滚都
 * 带不出面板底部」）。桌面 lg 起两列 460px + 660px（同终端第三/四列宽度），外框 +
 * hairline 分缝与终端同款；移动端单列堆叠（概览在上，同终端移动端三段次序）。
 * 预测 filter 联动：OverviewPane 待验证预测 ↔ EventsPane 依据过滤共享
 * selectedPredKey（与 StockTerminal 同口径；父级用 key={story.id} 重挂保证切股重置）。
 * 移动端选中预测后自动滚到事件线区（过滤结果提示行在概览墙之下首屏外，
 * 不滚用户以为「点了没反应」）。 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNews } from '@/modules/present/store/newsStore'
import { storyKindOf } from '../../../../../server/modules/process/stock-topics.mjs'
import type { Story } from '@/types/news'
import OverviewPane from './OverviewPane'
import EventsPane from './EventsPane'
import { stockNameOf } from './terminalData'

export default function StockTerminalView({
  story, freshIds, onPickTicker,
}: {
  story: Story
  /** 新刷事件高亮集合（newsStore freshEventIds，与终端 EventsPane 同源） */
  freshIds: Set<string>
  /** 相关个股/跨股 chip 点击 → 进入对应个股页（StoryPage.openTicker 口径） */
  onPickTicker: (symbol: string) => void
}) {
  const { stories } = useNews()
  const stockStories = useMemo(() => stories.filter((s) => storyKindOf(s) === 'stock'), [stories])
  // 第三/四列联动 state（与 StockTerminal 同口径：选中态存预测身份键 PRED_KEY）
  const [selectedPredKey, setSelectedPredKey] = useState<string | null>(null)
  const handleSelectPred = (k: string) => setSelectedPredKey(k || null)
  const eventsColRef = useRef<HTMLDivElement>(null)
  // 移动端单列下点预测过滤，过滤结果提示行在概览墙之后的首屏外
  // 用户只看到按钮选中态变化以为失灵——选中预测后滚到事件线区顶（提示行就在区内顶部，
  // 紧随其后是过滤条与过滤后的时间线）。桌面两列并排过滤结果同屏可见，不滚。
  useEffect(() => {
    if (!selectedPredKey) return
    if (window.matchMedia('(min-width: 1024px)').matches) return
    const t = setTimeout(() => {
      eventsColRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 150) // 等 EventsPane 渲染出过滤提示行再滚（key 变化 → 重挂 + 内容更新）
    return () => clearTimeout(t)
  }, [selectedPredKey])
  return (
    <div className="mt-6 grid gap-4 lg:mx-auto lg:w-fit lg:grid-cols-[minmax(0,460px)_minmax(0,660px)] lg:justify-center lg:gap-0 lg:border lg:border-rule">
      {/* sr-only h1：站名式机器腔标题不进视觉层（与终端 h1 sr-only 同构）；用 stockNameOf
 去「（TICKER）个股动态」后缀 */}
      <h1 className="sr-only">{stockNameOf(story)}</h1>
      {/* 概览列：桌面外框内的左列 + 右侧 hairline（终端第三列同款）；自然流动不锁滚动 */}
      <div className="min-w-0 rounded-none border border-rule bg-paper lg:rounded-none lg:border-0 lg:border-r">
        <OverviewPane
          story={story}
          stories={stockStories}
          selectedPredKey={selectedPredKey}
          onSelectPred={handleSelectPred}
          onPickTicker={onPickTicker}
        />
      </div>
      {/* 事件线列：整页滚动（时间线是主阅读流）；scroll-mt 防移动端 sticky 回首页顶栏盖住 */}
      <div ref={eventsColRef} className="min-w-0 scroll-mt-16 rounded-none border border-rule bg-paper lg:rounded-none lg:border-0">
        <EventsPane
          story={story}
          freshIds={freshIds}
          selectedPredKey={selectedPredKey}
          onSelectPred={handleSelectPred}
          onTickerClick={onPickTicker}
        />
      </div>
    </div>
  )
}
