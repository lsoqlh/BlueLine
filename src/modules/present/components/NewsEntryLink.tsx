import type { AnchorHTMLAttributes } from 'react'

export const NEWS_ENTRY_PATH = '/news'

/** `/news` 是独立 HTML 入口，不在 App 路由表内；所有入口统一使用整页导航。 */
export default function NewsEntryLink({ children, ...props }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'>) {
  return <a href={NEWS_ENTRY_PATH} {...props}>{children}</a>
}
