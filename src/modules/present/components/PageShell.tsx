import { useEffect, type ReactNode } from 'react'
import TerminalHeader from '@/modules/present/components/terminal/TerminalHeader'
import SiteFooter from '@/modules/present/components/SiteFooter'

/** 一级页面共享外壳：统一报头（TerminalHeader ——全网单一 header 实现）+
 * 页面标题 + 内容 + 全局页脚（SiteFooter）。
 * 报头与正文共用居中的 max-w-5xl 内容轴（内边距 px-4），页头导航、标题块和页脚不再错位。 */
export default function PageShell({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  // 路由级 title（此前这些页停在默认品牌句）。
  useEffect(() => {
    const prev = document.title
    document.title = `${title} · Blue Line`
    return () => { document.title = prev }
  }, [title])
  return (
    <div data-shell="page" className="min-w-0 bg-paper pb-16 text-ink">
      <TerminalHeader />
      <main id="main-content" className="mx-auto mt-5 w-full max-w-5xl px-4">
        <div className="mb-3 border-b border-rule pb-3">
          <h1 className="font-serif text-[26px] font-bold leading-[1.3] tracking-wide text-ink sm:text-[30px]">{title}</h1>
          {sub && <p className="mt-1 max-w-[68ch] text-sm leading-[1.65] text-ink2">{sub}</p>}
        </div>
        {children}
      </main>
      <div className="mx-auto w-full max-w-5xl px-4">
        <SiteFooter />
      </div>
    </div>
  )
}
