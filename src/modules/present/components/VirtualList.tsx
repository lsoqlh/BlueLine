import { useEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '@/modules/present/lib/utils'

export default function VirtualList<T>({
  items,
  itemHeight = 48,
  overscan = 6,
  getKey,
  renderItem,
  className,
}: {
  items: T[]
  itemHeight?: number
  overscan?: number
  getKey: (item: T, index: number) => string
  renderItem: (item: T, index: number) => ReactNode
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(600)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => setViewH(el.clientHeight || 600)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 列表内容变化时把滚动位置归零（修复， 全面）。
  // 为什么必须有：`scrollTop` 是本组件的 state，**不会**随 items 变短而自动复位。
  // 典型触发是可搜索的列表（V2Page 的股票列表）：滚到第 300 行附近再输入一个只匹配
  // 3 行的查询 ⇒ 容器内容变矮、浏览器把 scrollTop 夹到新下限，但若夹取后仍大于 0，
  // 下面的 start 就会越过列表尾部。直接把位置归零最符合直觉（用户换了个筛选条件，
  // 理应从结果顶部开始看），同时让 viewState 与真实 DOM 重新一致。
  // 依赖用 `items` 引用：调用方每次筛选/取数都会给出新数组（本仓无就地改动数组的写法）。
  useEffect(() => {
    const el = ref.current
    if (el && el.scrollTop !== 0) el.scrollTop = 0
    setScrollTop(0)
  }, [items])

  // 注意 start/end 都要夹在 [0, items.length] 内：原实现只夹了 start 的下界
  // 列表变短而 scrollTop 偏大时会出现 start > end ⇒ `slice(start, end)` 返回 **[]**
  // ⇒ 列表画成**空白**，而页面上方的计数文案仍声称有数据（自相矛盾的假陈述）。
  // 实测复现：itemHeight=48, overscan=6, viewH=700, 剩 3 条而 scrollTop=2000
  // ⇒ start=35, end=3 ⇒ slice(35,3)=[]。
  const start = Math.min(items.length, Math.max(0, Math.floor(scrollTop / itemHeight) - overscan))
  const end = Math.min(items.length, Math.max(start, Math.ceil((scrollTop + viewH) / itemHeight) + overscan))
  const slice = items.slice(start, end)

  return (
    <div
      ref={ref}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      className={cn('overflow-y-auto', className)}
    >
      <div style={{ height: items.length * itemHeight, position: 'relative' }}>
        <div style={{ position: 'absolute', top: start * itemHeight, left: 0, right: 0 }}>
          {slice.map((item, i) => (
            <div key={getKey(item, start + i)} style={{ height: itemHeight }}>
              {renderItem(item, start + i)}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
