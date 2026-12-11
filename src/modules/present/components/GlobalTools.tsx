import { useState } from 'react'
import SearchButton from '@/modules/present/components/SearchButton'
import AccountButton from '@/modules/present/components/AccountButton'
import FeedbackModal from '@/modules/present/components/FeedbackModal'

/**
 * 不依赖 NewsProvider 的全局操作组：关于 / 搜索 / 账号 / 反馈。
 * 首页、专题详情与独立快讯入口共用；顺序与 TerminalHeader 保持一致。
 * documentNavigation 用于独立 /news 入口：搜索结果必须整页跳转到 App 路由。 */
export default function GlobalTools({ documentNavigation = false }: { documentNavigation?: boolean }) {
  const [showFeedback, setShowFeedback] = useState(false)
  return (
    <>
      <div data-block="global-tools" className="ml-auto flex items-center gap-1 whitespace-nowrap">
        <a href="/about" className="inline-flex min-h-11 items-center text-[12px] text-blue hover:underline">关于</a>
        <SearchButton documentNavigation={documentNavigation} />
        <AccountButton />
        <button
          type="button"
          onClick={() => setShowFeedback(true)}
          className="inline-flex min-h-11 shrink-0 items-center rounded-none border border-rule px-2 text-[12px] text-ink transition hover:border-ink2"
        >
          反馈
        </button>
      </div>
      {showFeedback && <FeedbackModal onClose={() => setShowFeedback(false)} />}
    </>
  )
}
