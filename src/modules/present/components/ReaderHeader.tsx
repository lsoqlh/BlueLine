import { ArrowLeft } from 'lucide-react'
import { Link } from 'react-router'
import GlobalTools from '@/modules/present/components/GlobalTools'
import TopNav from '@/modules/present/components/TopNav'

type ReaderHeaderProps = {
  onBack: () => void
  backTitle?: string
  primary?: { id: string; title: string }
}

export default function ReaderHeader({ onBack, backTitle = '返回上一页', primary }: ReaderHeaderProps) {
  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-2 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Link to="/" className="bl-wordmark min-h-11" aria-label="Blue Line 专题总览">Blue Line</Link>
          <button type="button" onClick={onBack} title={backTitle}
            className="bl-tool shrink-0 border-l border-rule">
            <ArrowLeft className="h-4 w-4" aria-hidden />
            返回
          </button>
          {primary && (
            <Link to={`/story/${encodeURIComponent(primary.id)}`} className="min-h-11 min-w-0 content-center truncate text-xs text-ink2 hover:text-ink sm:max-w-60" title={`主专题：${primary.title}`}>
              {primary.title}
            </Link>
          )}
        </div>
        <GlobalTools />
      </header>
      <TopNav className="-mx-4 mb-3 border-y border-rule px-4 sm:-mx-0 sm:px-0" />
    </>
  )
}
