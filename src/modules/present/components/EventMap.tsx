import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useNavigate } from 'react-router'
import { buildGeo, estTextWidth, MAP_WIDTH, MAP_HEIGHT } from './map/geo'
import { GEO_ENTITIES, KIND_LABELS, NODE_LAYER_LABEL, REGION_IDS, type GeoEntity } from '@/data/geoEntities'
import { distKm } from '@/modules/present/lib/relations'
import { shortTitle } from '@/data/mockData'
import { cn } from '@/modules/present/lib/utils'
import { clampMapView, MapZoomControls, MAP_VIEW_STEP, useContainerSize, useMapDragPan, useTipHeight, zoomMapView, type MapView } from './map/mapView'

/** 事件级地图打点：一条事件一个点（不是专题锚点）。多地点叙事不再被压成单点。
 * 按屏幕像素网格聚类：重叠点合成「N」计数气泡（按成员最高紧急度着色）。
 * 叠加「关键地点」静态图层（菱形 marker）：港口/矿区/海峡·运河（点状基础设施），
 * 海域·盆地（面状）默认不画点、仅参与「最近节点」距离计算。
 * 交互统一（桌面 hover 与移动端 tap 同源）：hover 预览 tooltip；click/tap 选中（显示完整
 * tooltip 含最近距离/簇成员清单），再次 click/tap 进事件详情页。 */
export interface MapEventPoint {
  id: string
  lat: number
  lon: number
  date: string
  title: string
  major: boolean
  urgency: number // 所属专题的紧急度，决定颜色
  storyId: string
  storyTitle: string
  /** 坐标精度： 设施/矿区精确 / 城市 / 州省（决定透明度与描边，不决定颜色） */
  precision?: 'T0' | 'T1' | 'T2'
}

const CLUSTER_GRID = 22 // 屏幕像素聚类网格（视变换后——缩放时簇随屏幕密度在视口内重新合并/拆分）
const NEAR_RADIUS_KM = 500 // 选中节点后高亮附近事件的固定半径（原 200/500/1000 三档是半死控件，砍掉）

// 节点统一单色（墨色）：菱形形状本身已与事件圆点区分，不再按类型分 4 色——
// 否则红/黄铜/蓝会与事件紧急度三色撞车，让「颜色=严重度」的本能被打断（地图难懂的头号元凶）。
// 类型信息放进 tooltip 文字和图例。
const NODE_FILL = 'fill-ink2'
const NODE_HALO = 'fill-ink2/15'

function fmtKm(d: number): string {
  return `${Math.round(d).toLocaleString('en-US')}km`
}

/** 事件点 → 最近供应链节点（运行时算，不落库）。 */
function nearestEntityOf(lat: number, lon: number): { e: GeoEntity; d: number } | null {
  let best: GeoEntity | null = null
  let bd = Infinity
  for (const e of GEO_ENTITIES) {
    const d = distKm({ lat, lon }, { lat: e.lat, lon: e.lon })
    if (d < bd) {
      bd = d
      best = e
    }
  }
  return best ? { e: best, d: bd } : null
}

function markerKeyOf(pts: MapEventPoint[]): string {
  return pts.length > 1
    ? `cluster:${pts.map((p) => p.id).sort().join('|')}`
    : `event:${pts[0]?.id ?? ''}`
}

export default function EventMap({ points }: { points: MapEventPoint[] }) {
  const navigate = useNavigate()
  const keyboardHelpId = useId()
  // hover 预览态与 click 锁定态分离：onMouseEnter/Leave 只改 hoverId，onClick 只改 selectedId。
  // 否则触屏 tap 会先合成 mouseenter 再 click，hover 污染 selected，导致节点 tap 被 toggle 抵消、
  // 事件 tap 首击即 navigate（移动端两段式失效）。tooltip 显示 selectedId ?? hoverId。
  const [hoverEventId, setHoverEventId] = useState<string | null>(null)
  const [hoverEntityId, setHoverEntityId] = useState<string | null>(null)
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null)
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null)
  const [showEntities, setShowEntities] = useState(true)
  const [activeMarkerKey, setActiveMarkerKey] = useState<string | null>(null)
  // 视图态（scale/tx/ty）：marker 以视变换后屏幕像素坐标渲染（尺寸/文字恒定），
  // 仅地理线包 <g transform>。聚类必须按视变换后的坐标重算——CLUSTER_GRID
  // 是屏幕像素网格：缩放后原本挤在一起的簇在屏幕上拉开，应重新合并/拆分。
  const [view, setView] = useState<MapView>({ scale: 1, tx: 0, ty: 0 })
  const containerRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const markerRefs = useRef(new Map<string, SVGGElement>())
  const mapFocusWithinRef = useRef(false)
  const touchMode = useRef(false)
  const size = useContainerSize(containerRef)
  // 320px 级窄屏采用 3:2 地图比例；底图纵向适配，标记和文字仍保持原形。
  const mapHeight = size.width > 0 && size.width < 360 ? 640 : MAP_HEIGHT
  const projectionYScale = mapHeight / MAP_HEIGHT
  const pan = useMapDragPan({ view, setView, size, mapWidth: MAP_WIDTH, mapHeight })
  // tooltip 实际高度测量（HTML overlay 恒定 px，换算成 SVG 单位决定上/下方，防出视口裁剪）
  const { tipPxH, tipRef } = useTipHeight()

  const geo = useMemo(() => buildGeo(), [])

  useLayoutEffect(() => {
    setView((current) => {
      const next = clampMapView(current, MAP_WIDTH, mapHeight)
      return next.scale === current.scale && next.tx === current.tx && next.ty === current.ty ? current : next
    })
  }, [mapHeight])

  // 关键地点投影（静态，仅投影一次）。海域·盆地（面状 region）默认不画点——用中心点代表
  // 一片水域会让「离它 500km」的邻近计算失真，只保留点状基础设施（港/矿/海峡）。
  const entityGeo = useMemo(
    () =>
      GEO_ENTITIES.filter((e) => !REGION_IDS.has(e.id)).map((e) => {
        const [x, y] = geo.project(e.lon, e.lat)
        return { e, x, y }
      }),
    [geo],
  )

  // 投影 → 视变换 → 屏幕像素网格聚类：cell 内 >1 点合成簇，锚点取 cell 内所有点投影的质心
  // （单点落真实投影位，多点落质心——不再 snap 到网格角导致 ±11px 漂移）。
  // 紧急事件（urgency≥4）不聚类、单独保点：被聚进气泡等于吞掉最重要的信号。
  const clusters = useMemo(() => {
    const cells = new Map<string, MapEventPoint[]>()
    const urgentSingles: { x: number; y: number; pts: MapEventPoint[] }[] = []
    for (const p of points) {
      const [rx, ry] = geo.project(p.lon, p.lat)
      const vx = rx * view.scale + view.tx
      const vy = ry * projectionYScale * view.scale + view.ty
      if (p.urgency >= 4) {
        urgentSingles.push({ x: vx, y: vy, pts: [p] })
        continue
      }
      const cx = Math.round(vx / CLUSTER_GRID)
      const cy = Math.round(vy / CLUSTER_GRID)
      const key = `${cx}:${cy}`
      if (!cells.has(key)) cells.set(key, [])
      cells.get(key)!.push(p)
    }
    const regular = [...cells.entries()].map(([, pts]) => {
      let sx = 0
      let sy = 0
      for (const p of pts) {
        const [rx, ry] = geo.project(p.lon, p.lat)
        sx += rx * view.scale + view.tx
        sy += ry * projectionYScale * view.scale + view.ty
      }
      return { x: sx / pts.length, y: sy / pts.length, pts }
    })
    return [...regular, ...urgentSingles].sort((a, b) => b.pts.length - a.pts.length)
  }, [points, geo, view, projectionYScale])

  const markerKeys = useMemo(() => [
    ...(showEntities ? entityGeo.map(({ e }) => `entity:${e.id}`) : []),
    ...clusters.map((c) => markerKeyOf(c.pts)),
  ], [showEntities, entityGeo, clusters])
  const currentMarkerKey = activeMarkerKey && markerKeys.includes(activeMarkerKey) ? activeMarkerKey : markerKeys[0] ?? null

  // 数据或图层变化令当前标记消失时，把焦点交给同组有效标记，不丢到文档根节点。
  useLayoutEffect(() => {
    if (!mapFocusWithinRef.current || !currentMarkerKey) return
    if (document.activeElement?.getAttribute('data-map-key') === currentMarkerKey) return
    markerRefs.current.get(currentMarkerKey)?.focus({ preventScroll: true })
  }, [currentMarkerKey])

  // tooltip 显示优先级：click 锁定 > hover 预览
  const activeEventId = selectedEventId ?? hoverEventId
  const activeEntityId = selectedEntityId ?? hoverEntityId

  const focusedEntity = useMemo(
    () => GEO_ENTITIES.find((e) => e.id === activeEntityId) ?? null,
    [activeEntityId],
  )

  // 选中节点 → 半径内事件 id 集合（运行时算，不落库）
  const nearbyIds = useMemo(() => {
    if (!focusedEntity) return new Set<string>()
    const s = new Set<string>()
    for (const p of points) {
      const d = distKm({ lat: p.lat, lon: p.lon }, { lat: focusedEntity.lat, lon: focusedEntity.lon })
      if (d <= NEAR_RADIUS_KM) s.add(p.id)
    }
    return s
  }, [focusedEntity, points])

  const focusMarker = (key: string) => {
    setActiveMarkerKey(key)
    markerRefs.current.get(key)?.focus({ preventScroll: true })
  }
  const onMarkerKeyDown = (event: ReactKeyboardEvent<SVGGElement>, key: string, activate: () => void) => {
    const index = markerKeys.indexOf(key)
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % markerKeys.length
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + markerKeys.length) % markerKeys.length
    if (event.key === 'Home') nextIndex = 0
    if (event.key === 'End') nextIndex = markerKeys.length - 1
    if (nextIndex !== null && index >= 0 && markerKeys.length > 0) {
      event.preventDefault()
      focusMarker(markerKeys[nextIndex])
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      activate()
    }
  }

  // 点击节点：选中/取消（只改 selected，不被 hover 污染）
  const toggleEntity = (id: string) => {
    setSelectedEntityId((prev) => (prev === id ? null : id))
    setSelectedEventId(null)
  }
  // 点击事件/簇：首次选中看 tooltip，再点进事件详情页（只改 selected，导航只看 selected）
  const clickEvent = (id: string) => {
    setSelectedEntityId(null)
    if (selectedEventId === id) {
      setSelectedEventId(null)
      navigate(`/event/${id}`)
    } else {
      setSelectedEventId(id)
    }
  }
  // 点背景空白：清除所有选中 + hover 态（触屏 tap 无 mouseleave，hover 会残留）
  const clearFocus = () => {
    setSelectedEventId(null)
    setSelectedEntityId(null)
    setHoverEventId(null)
    setHoverEntityId(null)
  }

  const zoomBy = (factor: number) =>
    setView(zoomMapView(view, MAP_WIDTH / 2, mapHeight / 2, view.scale * factor, MAP_WIDTH, mapHeight))

  return (
    <div className="relative min-w-0">
      <div
        ref={containerRef}
        data-map-canvas
        className="relative cursor-grab"
        style={{ touchAction: 'none' }}
        {...pan}
        onPointerDown={(e) => { touchMode.current = e.pointerType === 'touch'; pan.onPointerDown(e) }}
      >
      <svg
        ref={svgRef}
        viewBox={`0 0 ${MAP_WIDTH} ${mapHeight}`}
        className="h-auto w-full"
        role="group"
        aria-label={`事件地图：${points.length} 个有坐标的事件`}
        aria-describedby={keyboardHelpId}
        onFocusCapture={() => { mapFocusWithinRef.current = true }}
        onBlurCapture={(event) => {
          const next = event.relatedTarget as Node | null
          if (!next || !event.currentTarget.contains(next)) mapFocusWithinRef.current = false
        }}
        onDoubleClick={(e) => {
          // 双击仅在空白处缩放（marker 双击保持原有两段式点击行为），触屏双击不缩放
          // （保移动端 tap-tap 两段式选中→进详情）
          const target = e.target as Element
          if (target.closest?.('[data-marker]')) return
          if (touchMode.current) return
          const box = svgRef.current?.getBoundingClientRect()
          if (!box || box.width === 0) return
          const ax = ((e.clientX - box.left) / box.width) * MAP_WIDTH
          const ay = ((e.clientY - box.top) / box.height) * mapHeight
          setView(zoomMapView(view, ax, ay, view.scale * MAP_VIEW_STEP, MAP_WIDTH, mapHeight))
        }}
      >
        <defs>
          <radialGradient id="ocean-event" cx="50%" cy="40%" r="80%">
            <stop offset="0%" stopColor="#F6F1E4" />
            <stop offset="100%" stopColor="#EFE8D6" />
          </radialGradient>
        </defs>
        {/* 海洋底色固定（不随缩放/平移，pan 边界 clamp 在视域内），地理线与节点层随视图变换 */}
        <rect width={MAP_WIDTH} height={mapHeight} fill="url(#ocean-event)" onClick={clearFocus} />
        <g transform={`translate(${view.tx} ${view.ty}) scale(${view.scale})`}>
          <g transform={`scale(1 ${projectionYScale})`}>
            {geo.paths.map((p) => (
              <path key={p.key} d={p.d} className="fill-paper2 stroke-rule" strokeWidth={0.5} vectorEffect="non-scaling-stroke" />
            ))}
          </g>
        </g>

        {/* 供应链节点图层（底座，画在事件之下；不参与聚类，始终显示）。
 与事件 marker 同级：view 坐标渲染，尺寸/文字不随缩放变化（校验坐标勿再入 g transform，会双平移+文字放大） */}
        {showEntities &&
          entityGeo.map(({ e, x: rx, y: ry }) => {
            const x = rx * view.scale + view.tx
            const y = ry * projectionYScale * view.scale + view.ty
            const markerKey = `entity:${e.id}`
            const isFocused = activeEntityId === e.id
            const s = isFocused ? 7 : 5
            const label = `${e.nameZh} · ${KIND_LABELS[e.kind]}${e.commodity ? ` · ${e.commodity}` : ''}`
            const estW = estTextWidth(label) + 34
            // 右缘翻转同事件 tooltip（估算初判；label 由短标题截断，一般不出界）
            const flipX = size.width > 0 && (x / MAP_WIDTH) * size.width + 14 + estW > size.width - 4
            const tipX = flipX ? Math.max(-estW - 10, 10 - x) : 10
            return (
              <g
                key={markerKey}
                ref={(node) => { if (node) markerRefs.current.set(markerKey, node); else markerRefs.current.delete(markerKey) }}
                data-marker={e.id}
                data-map-marker="entity"
                data-map-key={markerKey}
                transform={`translate(${x}, ${y})`}
                className="cursor-pointer outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue"
                tabIndex={markerKey === currentMarkerKey ? 0 : -1}
                role="button"
                aria-label={`${label}。按 Enter 或空格查看或收起附近事件`}
                aria-pressed={selectedEntityId === e.id}
                onMouseEnter={() => setHoverEntityId(e.id)}
                onMouseLeave={() => setHoverEntityId((prev) => (prev === e.id ? null : prev))}
                onFocus={() => { setActiveMarkerKey(markerKey); setHoverEntityId(e.id) }}
                onBlur={() => setHoverEntityId((prev) => (prev === e.id ? null : prev))}
                onClick={() => { setActiveMarkerKey(markerKey); toggleEntity(e.id) }}
                onKeyDown={(event) => onMarkerKeyDown(event, markerKey, () => toggleEntity(e.id))}
              >
                {/* 44px 透明命中区；菱形仅负责视觉，不缩小触控目标。 */}
                <circle data-map-hit-area r={22} fill="transparent" />
                <rect x={-s} y={-s} width={s * 2} height={s * 2} transform="rotate(45)" className={cn(NODE_FILL, 'stroke-paper transition-all')} strokeWidth={1.5} />
                {isFocused && (
                  <g transform={`translate(${tipX}, ${y < 60 ? 12 : -56})`}>
                    <rect width={estW} height={58} className="fill-ink/95 stroke-ink2" />
                    <g transform="translate(13, 13)">
                      <rect x={-4} y={-4} width={8} height={8} transform="rotate(45)" className={NODE_FILL} />
                    </g>
                    <text x={24} y={17} className="fill-paper" style={{ fontSize: 12 }}>
                      {label}
                    </text>
                    <text x={24} y={34} className="fill-paper/80" style={{ fontSize: 11 }}>
                      附近 {NEAR_RADIUS_KM}km 内 {nearbyIds.size} 个事件
                    </text>
                    <text x={24} y={49} className="fill-paper/60" style={{ fontSize: 11 }}>
                      再点收起
                    </text>
                  </g>
                )}
              </g>
            )
          })}

        {clusters.map((c) => {
          const count = c.pts.length
          const top = c.pts[0]
          const isCluster = count > 1
          // 成员最高紧急度：簇着色与单点同口径（>=4 红 / 3 黄铜 / 其余蓝）
          const maxUrg = c.pts.reduce((m, p) => Math.max(m, p.urgency), 0)
          const nearCount = focusedEntity ? c.pts.filter((p) => nearbyIds.has(p.id)).length : 0
          const isNear = nearCount > 0
          // 节点选中时：邻近事件保持，其余事件变淡垫底（聚光灯）
          const dimmed = Boolean(focusedEntity) && !isNear
          const r = isCluster ? Math.min(18, 8 + Math.sqrt(count) * 3) : top.major ? 7 : 5
          const isFocused = activeEventId === top.id || (isCluster && c.pts.some((p) => p.id === activeEventId))
          const markerLabel = isCluster
            ? `${count} 个同区域事件，${top.storyTitle}。按 Enter 或空格预览，再次操作进入首个事件详情`
            : `${top.title}，所属专题 ${top.storyTitle}。按 Enter 或空格预览，再次操作进入详情`
          const markerKey = markerKeyOf(c.pts)
          return (
            <g
              key={markerKey}
              ref={(node) => { if (node) markerRefs.current.set(markerKey, node); else markerRefs.current.delete(markerKey) }}
              data-marker={c.pts[0]?.id ?? ''}
              data-map-marker={isCluster ? 'cluster' : 'event'}
              data-map-key={markerKey}
              transform={`translate(${c.x}, ${c.y})`}
              className={cn('cursor-pointer outline-none transition-opacity focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue', dimmed && 'opacity-25')}
              tabIndex={markerKey === currentMarkerKey ? 0 : -1}
              role="button"
              aria-label={markerLabel}
              aria-pressed={selectedEventId === top.id}
              onMouseEnter={() => setHoverEventId(top.id)}
              onMouseLeave={() => setHoverEventId((prev) => (prev === top.id ? null : prev))}
              onFocus={() => { setActiveMarkerKey(markerKey); setHoverEventId(top.id) }}
              onBlur={() => setHoverEventId((prev) => (prev === top.id ? null : prev))}
              onClick={() => { setActiveMarkerKey(markerKey); clickEvent(top.id) }}
              onKeyDown={(event) => onMarkerKeyDown(event, markerKey, () => clickEvent(top.id))}
            >
              {/* 视觉圆点再小，事件与簇也保留 44px 透明触控命中区。 */}
              <circle data-map-hit-area r={22} fill="transparent" />
              {/* 键盘聚焦与 hover/选中均有清晰可见的焦点环。 */}
              {isFocused && <circle data-map-focus-ring r={r + 4} className="fill-none stroke-blue" strokeWidth={2} />}
              {/* 邻近高亮 halo（节点选中时，半径内事件/簇） */}
              {isNear && focusedEntity && <circle r={isCluster ? r + 5 : 11} className={NODE_HALO} />}
              {isCluster ? (
                <>
                  {/* 簇按成员最高紧急度着色（原先硬编码蓝，紧急事件被聚类吞掉紧急度信号） */}
                  <circle r={r} className={cn('stroke-ink2', maxUrg >= 4 ? 'fill-up/20 stroke-up' : maxUrg === 3 ? 'fill-brass/20 stroke-brass' : 'fill-ink2/20 stroke-ink2')} strokeWidth={1} />
                  <text y={r * 0.32} textAnchor="middle" className={maxUrg >= 4 ? 'fill-up' : maxUrg === 3 ? 'fill-brass' : 'fill-ink2'} fontFamily="monospace" fontWeight="semibold" style={{ fontSize: Math.max(10, r) }}>
                    {count}
                  </text>
                </>
              ) : (
                <circle
                  r={r}
                  className={cn(
                    'transition-all',
                    top.urgency >= 4 ? 'fill-up' : top.urgency === 3 ? 'fill-brass' : 'fill-ink2',
                    // 精度用透明度/描边表达（颜色已归紧急度独占）： 州省半透明+虚线描边
                    // 表示「区域级、不那么精确」； 城市实心+深描边； 设施实心无描边。
                    top.precision === 'T2' ? 'opacity-60 stroke-ink2' : top.precision === 'T1' ? 'stroke-ink2' : 'stroke-paper',
                  )}
                  strokeWidth={top.precision === 'T2' ? 1 : 1.5}
                  strokeDasharray={top.precision === 'T2' ? '3 3' : undefined}
                />
              )}
            </g>
          )
        })}
      </svg>
      <p id={keyboardHelpId} className="sr-only">
        地图标记共用一个 Tab 停靠点。使用方向键切换标记，Home 和 End 移到首尾；Enter 或空格预览，再次操作进入详情。
      </p>

      {/* 缩放控件：左上角（右下角是图例，右上角 StoryPage 形制另有按钮，避开） */}
      <MapZoomControls
        scale={view.scale}
        onZoomIn={() => zoomBy(MAP_VIEW_STEP)}
        onZoomOut={() => zoomBy(1 / MAP_VIEW_STEP)}
        onReset={() => setView({ scale: 1, tx: 0, ty: 0 })}
      />

      {/* 事件/簇 tooltip：HTML overlay（absolute 定位，不随 SVG 缩放，字号恒定）。
 flex 行布局根治分析「nearestY 公式单点 16px 与标题 17px 基线差 7px 重叠」——
 HTML 行距由流式布局保证，不再手算基线。 */}
      {clusters.map((c) => {
        const top = c.pts[0]
        const isCluster = c.pts.length > 1
        const isEventFocused = activeEventId === top.id || (isCluster && c.pts.some((p) => p.id === activeEventId))
        if (!isEventFocused) return null
        const nearest = nearestEntityOf(c.pts[Math.floor(c.pts.length / 2)].lat, c.pts[Math.floor(c.pts.length / 2)].lon)
        const members = isCluster && isEventFocused ? c.pts.slice(0, 3) : []
        const label = shortTitle(top.storyTitle, 12)
        const titleW = estTextWidth(isCluster ? `${c.pts.length} 个事件` : label)
        const memberW = members.length ? Math.max(...members.map((m) => estTextWidth(shortTitle(m.title, 20)))) : 0
        const nearestW = nearest ? estTextWidth(`${nearest.e.nameZh} · ${fmtKm(nearest.d)}`) : 0
        const estW = Math.max(titleW, memberW, nearestW) + 44
        const vxPx = size.width > 0 ? (c.x / MAP_WIDTH) * size.width : c.x
        // 右缘翻转 + 左缘 clamp：右侧不足放左侧（含左缘 clamp，同 SVG 版 Math.max 语义）
        const flipX = size.width > 0 && vxPx + 14 + estW > size.width - 4
        const tx = flipX ? `${Math.max(-estW - 14, 4 - vxPx)}px` : '14px'
        // 上/下方按 tooltip 实际高度（SVG 单位）判定：上方放不下（接近顶缘）才放下方
        const tipHUnits = size.height > 0 && tipPxH > 0 ? (tipPxH / size.height) * mapHeight : 96
        const canAbove = c.y - tipHUnits >= 4
        const ty = canAbove ? 'calc(-100% - 14px)' : '14px'
        return (
          <div
            key={`tip-${top.id}`}
            ref={tipRef}
            className="pointer-events-none absolute z-20 max-w-[320px] border border-ink2 bg-ink/95"
            style={{ left: `${(c.x / MAP_WIDTH) * 100}%`, top: `${(c.y / mapHeight) * 100}%`, transform: `translate(${tx}, ${ty})` }}
          >
            <div className="flex min-w-0 items-center gap-2 px-2.5 pt-1.5">
              <span
                aria-hidden
                className={cn('h-2 w-2 shrink-0', top.urgency >= 4 ? 'bg-up' : top.urgency === 3 ? 'bg-brass' : 'bg-ink2')}
              />
              <span className="truncate text-[12px] text-paper">
                {isCluster ? `${c.pts.length} 个事件` : label}
              </span>
            </div>
            {nearest && (
              <div className="flex min-w-0 items-center gap-1.5 px-2.5 pt-1">
                <span aria-hidden className="inline-block h-1.5 w-1.5 shrink-0 bg-ink2" style={{ transform: 'rotate(45deg)' }} />
                <span className="truncate text-[11px] text-paper/90">
                  {nearest.e.nameZh} · {fmtKm(nearest.d)}
                </span>
              </div>
            )}
            {members.map((m) => (
              <div key={m.id} className="flex min-w-0 items-center gap-1 px-2.5 pt-1">
                <span aria-hidden className="shrink-0 text-[11px] text-paper/70">·</span>
                <span className="truncate text-[11px] text-paper/70">{shortTitle(m.title, 20)}</span>
              </div>
            ))}
            <div className="px-2.5 py-1.5 text-[11px] leading-none text-paper/60">再点进入事件详情</div>
          </div>
        )
      })}

      </div>

      {/* 手机端图例在地图后的正常文档流，sm 起恢复右下角覆盖；两种形态都不遮死图层开关。 */}
      <div data-map-legend className="mt-2 border border-rule bg-paper/95 px-2.5 py-2 text-[11px] leading-relaxed text-ink2 sm:pointer-events-none sm:absolute sm:bottom-2 sm:right-2 sm:z-10 sm:mt-0">
        <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium text-ink">事件</span>
          <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full bg-ink2" />常规</span>
          <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full bg-brass" />关注</span>
          <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full bg-up" />紧急</span>
          <span className="flex items-center gap-1"><span className="inline-block rounded border border-blue bg-blue/20 px-1 text-[11px] font-mono text-blue">N</span>同区域 N 个事件</span>
        </div>
        <div className={cn('mb-1 flex flex-wrap items-center gap-x-2 gap-y-1', !showEntities && 'opacity-40')}>
          <span className="font-medium text-ink">{NODE_LAYER_LABEL}</span>
          <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 bg-ink2" style={{ transform: 'rotate(45deg)' }} />{['海峡·运河', '港口', '矿区'].join(' / ')}</span>
          <button
            type="button"
            onClick={() => { setShowEntities((v) => !v); setSelectedEntityId(null) }}
            className={cn('pointer-events-auto min-h-11 min-w-11 border px-2 py-1 transition', showEntities ? 'border-ink bg-ink font-semibold text-paper' : 'border-rule text-ink2 hover:text-ink')}
          >
            {showEntities ? '隐藏' : '显示'}
          </button>
        </div>
        <div className="text-ink2">点标记预览，再点进详情 · 关键地点看附近 {NEAR_RADIUS_KM}km 事件</div>
        <div className="text-ink2">键盘：Tab 进入 · 方向键切换 · Enter／空格预览，再按进详情</div>
      </div>
    </div>
  )
}
