import { useEffect, useRef, type ReactNode } from 'react'
import TerminalHeader from '@/modules/present/components/terminal/TerminalHeader'
import SiteFooter from '@/modules/present/components/SiteFooter'

/**
 * 四栏终端同款页面外壳（分析账本（可选） / 关于共用；批⑤）。
 * 壳从 PageShell 的居中 max-w 改为终端风格：纸色 / border-rule 边线 / 终端顶栏
 * （起为 TerminalHeader 单一实现，与 StockTerminal 同源——
 * logo + 分析账本/自选/关于 + AI 披露 + HeaderActions 账号/反馈/运维 + TopNav
 * 关注/市场/地图），主体 = 可选左 rail + 滚动主区。功能不做重排——旧 PageShell
 * 报头的全部入口原样保留（HeaderActions 是 verify-ui 管理员面依赖入口，
 * TopNav 是一级页入口，SiteFooter 是方法论文档/隐私政策入口 + 免责声明）。
 *
 * 定位 v3.0：本壳只是外壳，不新增入口；`/forecast` 等分析页面的
 * 标题文案由各页传参，降级为「可选分析层」后仍沿用本壳，不改布局。 */
export default function TerminalShell({
  title, sub, rail, scrollKey, children,
}: {
  /** 主区顶部标题（h1，与旧 PageShell 的页标题同角色） */
  title: string
  /** 标题行副题（可选，一句话说明） */
  sub?: string
  /** 左 rail（品类/分类钻取；无 rail 的页面不传） */
  rail?: ReactNode
  /** 变化时主区滚回顶部（品类/筛选切换等 URL 驱动状态；缺省不重置） */
  scrollKey?: string
  children: ReactNode
}) {
  // 路由级 title（Today/Forecast/Macro/About/Methodology 共用本壳）。
  useEffect(() => {
    const prev = document.title
    document.title = `${title} · Blue Line`
    return () => { document.title = prev }
  }, [title])
  const mainRef = useRef<HTMLElement>(null)
  useEffect(() => {
    mainRef.current?.scrollTo(0, 0)
    // 移动端改为文档滚动（见下方 md: 断点），scrollKey 变化时同步回到页首。
    if (typeof window !== 'undefined') window.scrollTo(0, 0)
  }, [scrollKey])

  // <md 用文档滚动（移动浏览器地址栏/滚动链更自然，也避免 main 内滚动
  // 与页面底部固定条形成双滚动）；≥md 保留终端式固定视口 + 主区内部滚动。
  return (
    <div
      data-shell="terminal"
      className="flex min-h-[100dvh] w-full flex-col bg-paper text-ink md:h-[100dvh] md:overflow-hidden"
    >
      <TerminalHeader />

      <div className="flex min-h-0 min-w-0 flex-1">
        {rail}
        <main ref={mainRef} className="min-h-0 min-w-0 flex-1 md:overflow-y-auto">
          {/* 页标题行：与旧 PageShell 的 border-b 标题块同角色，纸色/边线 token 不变 */}
          <div className="border-b border-rule px-4 pb-2 pt-3">
            <h1 className="font-serif text-xl font-bold tracking-wide text-ink">{title}</h1>
            {sub && <p className="mt-0.5 text-[12px] leading-5 text-ink2">{sub}</p>}
          </div>
          {children}
          <div className="px-4 pb-8">
            <SiteFooter />
          </div>
        </main>
      </div>
    </div>
  )
}
