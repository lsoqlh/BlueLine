import { useEffect, useState } from 'react'

/**
 * matchMedia 响应式订阅：返回查询当前是否命中，断点变化实时更新。
 * Tailwind 的 min-[1024px] 与 (min-width: 1024px) 是同一 CSS 媒体查询语义，
 * 用本 hook 按需渲染与用 CSS 隐藏的断点判定不会漂移。
 * 用于终端三档按需渲染（复查说明）：只挂当前档位，替代三套 DOM 同时挂载 + CSS 隐藏。
 * useState 初始化器同步读 matchMedia，首帧即渲染正确档位（无闪烁、无 SSR 不适用问题）。 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia(query).matches : false,
  )
  useEffect(() => {
    const mql = window.matchMedia(query)
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches)
    setMatches(mql.matches) // 兜底同步（初始值已同步，此处覆盖极端竞态）
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [query])
  return matches
}
