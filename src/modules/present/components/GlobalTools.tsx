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
      <div data-block="global-tools" className="ml-auto flex flex-wrap items-center justify-end gap-1 whitespace-nowrap">
        <a
          href="/about"
          title="关于 Blue Line：这是什么站、怎样核对来源"
          className="bl-tool"
        >
          关于
        </a>
        <SearchButton documentNavigation={documentNavigation} />
        <AccountButton />
        <button
          type="button"
          onClick={() => setShowFeedback(true)}
          className="bl-tool"
        >
          反馈
        </button>
      </div>
      {showFeedback && <FeedbackModal onClose={() => setShowFeedback(false)} />}
    </>
  )
}
