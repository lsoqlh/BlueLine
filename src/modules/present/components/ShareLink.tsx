import { useState } from 'react'
import { Check, Share2 } from 'lucide-react'
import { cn } from '@/modules/present/lib/utils'

/** 分享当前专题/事件（分发）：优先系统分享面板，降级复制 canonical URL。
 * 不生成图片、不写第三方脚本；分享卡由构建侧 OG 提供。 */
type ShareState = 'idle' | 'shared' | 'copied' | 'cancelled' | 'failed'

export default function ShareLink({ title, url, className }: { title: string; url?: string; className?: string }) {
  const [state, setState] = useState<ShareState>('idle')
  const status = {
    idle: '',
    shared: '系统分享已完成',
    copied: '链接已复制',
    cancelled: '已取消分享，未复制链接',
    failed: '分享未完成，请手动复制地址栏链接',
  }[state]
  const share = async () => {
    const href = url || (typeof window !== 'undefined' ? window.location.href.split('#')[0] : '')
    setState('idle')
    let next: ShareState
    try {
      if (typeof navigator !== 'undefined' && navigator.share) {
        await navigator.share({ title, url: href })
        next = 'shared'
      } else {
        await navigator.clipboard.writeText(href)
        next = 'copied'
      }
    } catch (error) {
      next = (error as { name?: string })?.name === 'AbortError' ? 'cancelled' : 'failed'
    }
    setState(next)
    window.setTimeout(() => setState('idle'), next === 'failed' ? 3000 : 2200)
  }
  return (
    <span className="inline-flex min-w-0 items-center">
      <button
        type="button"
        data-action="share"
        onClick={() => void share()}
        className={cn(
          'inline-flex min-h-11 items-center gap-1 rounded-none border border-rule px-2.5 py-1 text-xs text-ink2 transition hover:border-ink2 hover:text-ink active:scale-95',
          className,
        )}
        title={status || '分享此页（系统分享或复制链接）'}
      >
        {state === 'copied' || state === 'shared' ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Share2 className="h-3.5 w-3.5" aria-hidden />}
        {state === 'shared' ? '已分享' : state === 'copied' ? '已复制' : state === 'cancelled' ? '已取消' : state === 'failed' ? '请手动复制' : '分享'}
      </button>
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">{status}</span>
    </span>
  )
}
