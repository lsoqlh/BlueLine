import { useEffect, type ReactNode } from 'react'
import TerminalHeader from '@/modules/present/components/terminal/TerminalHeader'
import SiteFooter from '@/modules/present/components/SiteFooter'

/** 一级页面共享外壳：统一报头（TerminalHeader， ——全网单一
 * header 实现，旧三行式 SiteHeader 已删除）+ 页面标题（内容区顶部）+ 内容 + 全局页脚（SiteFooter）。
 * 品牌标语迁至 SiteFooter 与 /about（不再占 header 两行）。 */
export default function PageShell({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  // 路由级 title（此前这些页停在默认品牌句）。
  useEffect(() => {
    const prev = document.title
    document.title = `${title} · Blue Line`
    return () => { document.title = prev }
  }, [title])
  return (
    <div data-shell="page" className="mx-auto min-w-0 max-w-7xl px-3 pb-16 text-ink sm:px-4">
      <TerminalHeader />
      <main id="main-content" className="mt-4">
        <div className="mb-3 border-b border-rule pb-2">
          <h1 className="font-serif text-xl font-bold tracking-wide text-ink">{title}</h1>
          {sub && <p className="mt-0.5 text-[12px] leading-5 text-ink2">{sub}</p>}
        </div>
        {children}
      </main>
      <SiteFooter />
    </div>
  )
}
