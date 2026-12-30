import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react'

/** 地图视图态：scale≥1；tx/ty = 内容相对视口的平移（单位=SVG 视口坐标，非 CSS px）。
 * WorldMap / EventMap 共用同一套数学与交互。 */
export interface MapView { scale: number; tx: number; ty: number }
export const MAP_VIEW_RESET: MapView = { scale: 1, tx: 0, ty: 0 }
/** 缩放下限 1（全球视图，等价复位）；上限 4 防止国界线糊成一团、tooltip 反复翻转。 */
export const MAP_VIEW_MIN_SCALE = 1
export const MAP_VIEW_MAX_SCALE = 4
/** 每级缩放倍率（按钮/双击共用）：1.6/2.56/4.0 ≈ 3 级到底。 */
export const MAP_VIEW_STEP = 1.6

/** pan 边界=当前视域：内容包裹视口（scale≥1 恒成立），平移 clamp 到 [w*(1-scale), 0]；
 * scale=1 时退化为 0（全球视图不可平移、复位）。 */
export function clampMapView(v: MapView, width: number, height: number): MapView {
  const scale = Math.min(MAP_VIEW_MAX_SCALE, Math.max(MAP_VIEW_MIN_SCALE, v.scale))
  const maxTx = width * (1 - scale)
  const maxTy = height * (1 - scale)
  return {
    scale,
    tx: Math.min(0, Math.max(maxTx, v.tx)),
    ty: Math.min(0, Math.max(maxTy, v.ty)),
  }
}

/** 以视口内某点（SVG 坐标 atX/atY）为锚缩放：锚点下的地图内容保持不动。
 * 按钮缩放以视口中心为锚，双击以点击点为锚，均走此函数。 */
export function zoomMapView(v: MapView, atX: number, atY: number, targetScale: number, width: number, height: number): MapView {
  const next = clampMapView({ ...v, scale: targetScale }, width, height)
  const k = next.scale / v.scale
  return clampMapView(
    { ...next, tx: atX - (atX - v.tx) * k, ty: atY - (atY - v.ty) * k },
    width,
    height,
  )
}

/** 容器像素尺寸（ViewBox 96×52 单位 → CSS px 换算用；ResizeObserver 跟随窗口）。 */
export function useContainerSize(ref: RefObject<HTMLDivElement | null>) {
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => {
      const r = el.getBoundingClientRect()
      setSize({ width: r.width, height: r.height })
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return size
}

/** tooltip 实际像素高测量（HTML overlay 恒定 px 高，换算 SVG 单位用于上/下方放置判定）。
 * callback ref 方案：tooltip 元素「挂载→卸载→重挂」各时机都重测（deps 稳定的 effect 观测不到元素出生）。 */
export function useTipHeight() {
  const [h, setH] = useState(0)
  const ref = useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    setH(el.offsetHeight)
    const ro = new ResizeObserver(() => setH(el.offsetHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return { tipPxH: h, tipRef: ref }
}

/** 单指（鼠标左键 / 触摸）拖拽平移（pointer 事件统一；多指 pinch 后置：非首个 pointer 不追踪）。
 * 拖拽超过阈值（6 CSS px）后抑制下一次 click——防止「拖完松手」误触发 marker 点击/背景清除。
 * 返回可直接 spread 到地图容器 div 的事件 props；需容器 style={{ touchAction: 'none' }}。 */
export function useMapDragPan(opts: {
  view: MapView
  setView: (v: MapView) => void
  size: { width: number; height: number }
  mapWidth: number
  mapHeight: number
}) {
  const { view, setView, size, mapWidth, mapHeight } = opts
  const drag = useRef<{ startX: number; startY: number; base: MapView; pointerId: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    if (e.pointerType === 'touch' && !e.isPrimary) return
    // 已有拖拽在进行（第二指）：取消追踪（pinch 后置），避免单指数学被多指污染
    if (drag.current) { drag.current = null; return }
    drag.current = { startX: e.clientX, startY: e.clientY, base: view, pointerId: e.pointerId, moved: false }
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || e.pointerId !== d.pointerId) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    if (!d.moved && Math.hypot(dx, dy) > 6) {
      d.moved = true
      suppressClick.current = true
      // 仅真正拖拽后捕获指针；down 即捕获会把后续 click 重定向到容器，吞掉缩放按钮与标记点击
      try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* noop */ }
    }
    if (!d.moved) return
    if (size.width <= 0 || size.height <= 0) return
    const ux = (dx / size.width) * mapWidth
    const uy = (dy / size.height) * mapHeight
    setView(clampMapView({ ...d.base, tx: d.base.tx + ux, ty: d.base.ty + uy }, mapWidth, mapHeight))
  }
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current || drag.current.pointerId !== e.pointerId) return
    drag.current = null
    // click 紧随 pointerup 同步派发；若拖后没有 click（松手在地图外），定时器兜底复位
    setTimeout(() => { suppressClick.current = false }, 0)
  }
  const onPointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === e.pointerId) drag.current = null
  }
  const onClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (suppressClick.current) {
      suppressClick.current = false
      e.preventDefault()
      e.stopPropagation()
    }
  }
  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onClickCapture }
}

/** 地图缩放控件（左上角 +/−/复位，纸色方角零新色值）。 */
export function MapZoomControls({ scale, onZoomIn, onZoomOut, onReset }: {
  scale: number
  onZoomIn: () => void
  onZoomOut: () => void
  onReset: () => void
}) {
  return (
    <div className="absolute left-2 top-2 z-10 flex flex-col overflow-hidden rounded border border-rule bg-paper/95" role="group" aria-label="地图缩放">
      <button type="button" aria-label="放大地图" className="h-7 w-9 border-b border-rule text-[13px] leading-none text-ink2 transition hover:text-ink disabled:opacity-40" onClick={onZoomIn} disabled={scale >= MAP_VIEW_MAX_SCALE}>
        ＋
      </button>
      <button type="button" aria-label="缩小地图" className="h-7 w-9 border-b border-rule text-[13px] leading-none text-ink2 transition hover:text-ink disabled:opacity-40" onClick={onZoomOut} disabled={scale <= MAP_VIEW_MIN_SCALE}>
        －
      </button>
      <button type="button" aria-label="复位视图" className="h-7 w-9 text-[11px] leading-none text-ink2 transition hover:text-ink disabled:opacity-40" onClick={onReset} disabled={scale <= MAP_VIEW_MIN_SCALE}>
        复位
      </button>
    </div>
  )
}
