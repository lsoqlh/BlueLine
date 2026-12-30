import { useState } from 'react'
import type { NewsEvent } from '@/types/news'
import logoUrl from '@/modules/present/lib/logo'
import { approvedImageUrl } from '@/modules/present/lib/imagePolicy'

/** 事件图 + 破图兜底（EventPage 与 Timeline 共用）。
 * 从前端核对 的两处私有实现收敛：原 EventPage 用 mt-4/bg-paper2、
 * Timeline 用 mt-3/bg-paper，视觉已漂移。统一口径 mt-4 + bg-paper2（paper2 =
 * 模块面纸色，事件图框作为模块面与两侧摘要框 bg-paper/60 内嵌形成一致对比）。 */
export function EventImage({ ev }: { ev: NewsEvent }) {
  const [broken, setBroken] = useState(false)
  const src = approvedImageUrl(ev.imageUrl)
  if (!src) return null
  return (
    <div className="mt-4 flex aspect-[16/7] w-full items-center justify-center overflow-hidden rounded-none border border-rule bg-paper2">
      {broken ? (
        <img src={logoUrl} alt="" className="h-6 w-6 rounded opacity-60" />
      ) : (
        <img
          src={src}
          alt={ev.title}
          loading="lazy"
          onError={() => setBroken(true)}
          className="block h-full w-full object-cover"
        />
      )}
    </div>
  )
}
