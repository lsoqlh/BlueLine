import { Link, useParams } from 'react-router'
import TopNav from '@/modules/present/components/TopNav'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import HeaderActions from '@/modules/present/components/HeaderActions'
import IndexTape from '@/modules/present/components/terminal/IndexTape'

/**
 * 全站统一报头（Header 单一实现；PageShell / TerminalShell / StockTerminal 共用）：
 * 品牌行（logo + 站名，右接全局工具）→ 一级导航 TopNav，顺序与首页/快讯/专题页一致。
 * 报头内容与正文共用居中的 max-w-5xl 轴线、左右 px-4；窄屏品牌行可折行，导航横向滚动。
 * 语义为 <header>（全站上层路由各渲染且仅渲染一个 <header>）。
 * 一级导航词表由 TopNav 单点维护；macro 下自选行情与指数条不渲染（行情面已下线）。
 */
export default function TerminalHeader() {
  // 首屏压缩：指数条从股票详情页（terminal/:cat/stock/:ticker）移除；其余页面保留。
  // V2 终端（V2TerminalFull）直接引用 IndexTape 自管，不经本组件，不受影响。
  const params = useParams()
  return (
    <header className="shrink-0 border-b-2 border-ink bg-paper">
      <div className="mx-auto w-full max-w-5xl px-4">
        <div className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 py-1 sm:gap-x-3">
          <Link
            to="/"
            className="inline-flex min-h-11 shrink-0 items-center gap-1.5 text-ink2 transition hover:text-ink"
            title="Blue Line 专题总览（首页）"
          >
            <span className="bl-wordmark">Blue Line</span>
          </Link>
          <span
            className="hidden text-[12px] text-ink2 md:inline"
            title="预测记录包含待验证和已复盘的判断，仅供研究参考。"
          >
            AI 预测 · 仅供参考
          </span>
          {/* macro：自选/行情入口软下线（/terminal/watch 会落 /），不显示死链。 */}
          {!MACRO_MODE && <Link to="/terminal/watch" className="text-sm text-blue transition hover:underline">自选行情</Link>}
          <HeaderActions />
        </div>
        {/* 宏观指数条（仅 full 回滚态）：整行随报头容器居中，失败/无数据整条不渲染。 */}
        {!MACRO_MODE && !params.ticker && <IndexTape />}
        {/* 一级导航：品牌与全局工具之后；-mx-4 让上下边线贯穿报头内容区，导航项仍从 px-4 起排。 */}
        <div className="-mx-4 border-t border-rule">
          <TopNav />
        </div>
      </div>
    </header>
  )
}
