import { useMemo, useRef, useState } from 'react'
import { geoEqualEarth, geoPath } from 'd3-geo'
import { feature } from 'topojson-client'
import type { Topology } from 'topojson-specification'
import type { FeatureCollection } from 'geojson'
import worldTopo from 'world-atlas/countries-110m.json'
import type { Story } from '@/types/news'
import { useNavigate } from 'react-router'
import { shortTitle } from '@/data/mockData'
import { cn } from '@/modules/present/lib/utils'
import { MapZoomControls, MAP_VIEW_STEP, useContainerSize, useMapDragPan, useTipHeight, zoomMapView, type MapView } from './map/mapView'

const WIDTH = 960
const HEIGHT = 520

/** 12px 字体下 CJK ≈ 12px/字，拉丁 ≈ 7px/字。仅用于 tooltip 翻转方向的初判
 * （HTML tooltip 自适应宽 + truncate 兜底，不再参与矩形宽度计算）。 */
function estTextWidth(text: string): number {
  let w = 0
  for (const ch of text) w += /[⺀-鿿豈-﫿︰-﹏＀-￠]/.test(ch) ? 12 : 7
  return w
}

export default function WorldMap({
  stories, focusId, freshIds, freshStoryIds, sweepingIds, relatedIdsOverride,
}: {
  stories: Story[]
  focusId?: string
  /** events recently added by the AI — only these make a dot pulse */
  freshIds?: Set<string>
  /** ★ -b：新鲜度脉冲环的**新数据源**——"本会话真的落了新事件的专题 id"。
 * 为什么必须换：列表不再下发 `stories[].events` ⇒ 下面那条 `s.events.some(...)` 判据恒为 false。
 * ⚠ 不传时仍走旧判据（列表带事件的老形态 / v2 页面），两条路都不会显示误导性内容——
 * 新源缺席时**只是不亮环**（区别于"显示成陈旧"：这里从不显示"陈旧"这种断言）。 */
  freshStoryIds?: Set<string>
  /** stories with an AI sweep in flight */
  sweepingIds?: Set<string>
  /** 聚焦模式下外部计算的关联专题 id（由 relatedStoriesOf 启发式推导） */
  relatedIdsOverride?: string[]
}) {
  const navigate = useNavigate()
  const [hovered, setHovered] = useState<string | null>(null)
  // 视图态（scale/tx/ty）：marker 一律以「投影坐标 → 视变换后屏幕像素坐标」渲染，
  // 即 marker 尺寸/文字不随缩放变化；仅地理线包 <g transform>。
  const [view, setView] = useState<MapView>({ scale: 1, tx: 0, ty: 0 })
  const containerRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const touchMode = useRef(false)
  const size = useContainerSize(containerRef)
  const pan = useMapDragPan({ view, setView, size, mapWidth: WIDTH, mapHeight: HEIGHT })
  // tooltip 实际高度测量（HTML overlay 恒定 px，换算成 SVG 单位决定上/下方，防出视口裁剪）
  const { tipPxH, tipRef } = useTipHeight()

  const { paths, project } = useMemo(() => {
    const fc = feature(
      worldTopo as unknown as Topology,
      (worldTopo as unknown as Topology).objects.countries,
    ) as unknown as FeatureCollection
    const projection = geoEqualEarth().fitExtent(
      [[10, 10], [WIDTH - 10, HEIGHT - 10]],
      { type: 'Sphere' } as never,
    )
    const pathGen = geoPath(projection)
    return {
      paths: fc.features.map((f, i) => ({ d: pathGen(f as never) ?? '', key: i })),
      project: (lon: number, lat: number): [number, number] =>
        (projection([lon, lat]) as [number, number]) ?? [0, 0],
    }
  }, [])

  // 聚焦模式（故事页）：关联专题连线 + 高亮，其余专题变淡垫底
  const focusStory = focusId ? stories.find((s) => s.id === focusId) : undefined
  const relatedIds = useMemo(
    () => new Set(relatedIdsOverride ?? []),
    [relatedIdsOverride],
  )
  // 无地理坐标的专题/实体（如非白名单小票）不绘制到地图
  const withCoords = useMemo(() => stories.filter((s) => s.location?.lat != null && s.location?.lon != null), [stories])
  const linkPairs = useMemo(() => {
    // 无坐标专题（如商品 SPOT-*，location={lat:undefined,lon:undefined}）不能画连线起点
    if (focusStory?.location?.lat == null || focusStory?.location?.lon == null) return []
    const [x1, y1] = project(focusStory.location.lon, focusStory.location.lat)
    return withCoords
      .filter((s) => relatedIds.has(s.id))
      .map((s) => {
        const [x2, y2] = project(s.location!.lon, s.location!.lat)
        const mx = (x1 + x2) / 2
        const my = Math.min(y1, y2) - Math.max(24, Math.abs(x2 - x1) * 0.18)
        return { id: s.id, d: `M ${x1} ${y1} Q ${mx} ${my} ${x2} ${y2}` }
      })
  }, [focusStory, withCoords, relatedIds, project])

  // tooltip 单一显隐：hover 优先；无 hover 时聚焦专题的 tooltip 常驻（互斥——同屏只有一个）
  const tooltipStory = hovered
    ? withCoords.find((s) => s.id === hovered)
    : (focusId ? withCoords.find((s) => s.id === focusId) : undefined)

  const zoomBy = (factor: number) =>
    setView(zoomMapView(view, WIDTH / 2, HEIGHT / 2, view.scale * factor, WIDTH, HEIGHT))

  return (
    <div ref={containerRef} className="relative cursor-grab" style={{ touchAction: 'none' }} {...pan} onPointerDown={(e) => { touchMode.current = e.pointerType === 'touch'; pan.onPointerDown(e) }}>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="h-auto w-full"
        role="img"
        aria-label={`世界地图：${withCoords.length} 个有地理坐标的专题打点`}
        onDoubleClick={(e) => {
          // 双击仅在空白处缩放（marker 双击保持原有单击行为——导航），触屏双击不缩放
          // （保移动端 tap-tap 两段式选中→进详情）
          const target = e.target as Element
          if (target.closest?.('[data-marker]')) return
          if (touchMode.current) return
          const box = svgRef.current?.getBoundingClientRect()
          if (!box || box.width === 0) return
          const ax = ((e.clientX - box.left) / box.width) * WIDTH
          const ay = ((e.clientY - box.top) / box.height) * HEIGHT
          setView(zoomMapView(view, ax, ay, view.scale * MAP_VIEW_STEP, WIDTH, HEIGHT))
        }}
      >
        <defs>
          <radialGradient id="ocean" cx="50%" cy="40%" r="80%">
            <stop offset="0%" stopColor="#F6F1E4" />
            <stop offset="100%" stopColor="#EFE8D6" />
          </radialGradient>
        </defs>
        {/* 海洋底色固定（不随缩放/平移，pan 边界 clamp 在视域内），地理线与打点层随视图变换 */}
        <rect width={WIDTH} height={HEIGHT} fill="url(#ocean)" rx="12" />
        <g transform={`translate(${view.tx} ${view.ty}) scale(${view.scale})`}>
          {paths.map((p) => (
            <path
              key={p.key}
              d={p.d}
              className="fill-paper2 stroke-rule"
              strokeWidth={0.5}
              vectorEffect="non-scaling-stroke"
            />
          ))}

          {/* 关联专题连线（聚焦模式） */}
          {linkPairs.map((l) => (
            <path key={l.id} d={l.d} fill="none" className="stroke-blue/60" strokeWidth={1.2} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
          ))}
        </g>

        {/* marker 用视变换后的屏幕坐标渲染（尺寸恒定，不随缩放放大） */}
        {withCoords.map((s) => {
          const [rx, ry] = project(s.location!.lon, s.location!.lat)
          const x = rx * view.scale + view.tx
          const y = ry * view.scale + view.ty
          // 仅在有真实更新（AI 新增事件 / 正在扫描）时播放脉冲动画
          // -b：优先用 story 级新源；没有则退回旧的事件级判据（见 freshStoryIds 注释）。
          const hasFresh = freshStoryIds
            ? freshStoryIds.has(s.id)
            : freshIds ? s.events.some((e) => freshIds.has(e.id)) : false
          const isUpdating = sweepingIds?.has(s.id) ?? false
          const isFocus = focusId === s.id
          const isRelated = relatedIds.has(s.id)
          const dimmed = Boolean(focusId) && !isFocus && !isRelated
          const isHovered = hovered === s.id
          return (
            <g
              key={s.id}
              data-marker={s.id}
              transform={`translate(${x}, ${y})`}
              className={cn('cursor-pointer transition-opacity', dimmed && !isHovered && 'opacity-25')}
              onMouseEnter={() => setHovered(s.id)}
              onMouseLeave={() => setHovered(null)}
              onClick={() => navigate(`/story/${s.id}`)}
            >
              {/* 静态高亮环：有新事件/正在扫描/聚焦时显示。
 不再用 animate-ping——SVG circle 的 CSS transform 原点是画布左上角而非圆心，
 缩放动画会让脉冲看起来往左上角飘移。 */}
              {(hasFresh || isUpdating || isFocus) && (
                <circle r={12} className="fill-up/15" />
              )}
              <circle
                r={isHovered || isFocus ? 9 : dimmed ? 4 : 6}
                className={cn(
                  'transition-all stroke-paper',
                  s.urgency >= 4
                    ? 'fill-up'
                    : s.urgency === 3
                      ? 'fill-brass'
                      : 'fill-blue',
                )}
                strokeWidth={1.5}
              />
              <circle r={16} className="fill-transparent" />
            </g>
          )
        })}
      </svg>

      {/* 缩放控件：左上角（StoryPage 右上角是「收起地图」按钮，避开） */}
      <MapZoomControls
        scale={view.scale}
        onZoomIn={() => zoomBy(MAP_VIEW_STEP)}
        onZoomOut={() => zoomBy(1 / MAP_VIEW_STEP)}
        onReset={() => setView({ scale: 1, tx: 0, ty: 0 })}
      />

      {/* tooltip：HTML overlay（absolute 定位，不随 SVG 缩放——字号恒定；自适配宽+truncate，
 取代原 SVG 矩形+estTextWidth 组合（分析：估算宽与长题错位））。右缘翻转同 EventMap。 */}
      {tooltipStory && (() => {
        const [rx, ry] = project(tooltipStory.location!.lon, tooltipStory.location!.lat)
        const vx = rx * view.scale + view.tx
        const vy = ry * view.scale + view.ty
        // 视口外的常驻 tooltip（pan 走后）不渲染
        if (vx < 0 || vx > WIDTH || vy < 0 || vy > HEIGHT) return null
        const label = shortTitle(tooltipStory.title, 12)
        const estW = estTextWidth(label) + 38
        const vxPx = size.width > 0 ? (vx / WIDTH) * size.width : vx
        // 右缘翻转 + 左缘 clamp（与 EventMap 同款）
        const flipX = size.width > 0 && vxPx + 14 + estW > size.width - 4
        const tx = flipX ? `${Math.max(-estW - 14, 4 - vxPx)}px` : '14px'
        // 上/下方按 tooltip 实际高度（SVG 单位）判定
        const tipHUnits = size.height > 0 && tipPxH > 0 ? (tipPxH / size.height) * HEIGHT : 48
        const canAbove = vy - tipHUnits >= 4
        const ty = canAbove ? 'calc(-100% - 14px)' : '14px'
        return (
          <div
            ref={tipRef}
            className="pointer-events-none absolute z-20 max-w-[300px] border border-ink2 bg-ink/95"
            style={{ left: `${(vx / WIDTH) * 100}%`, top: `${(vy / HEIGHT) * 100}%`, transform: `translate(${tx}, ${ty})` }}
          >
            <div className="flex min-w-0 items-center gap-2 px-2.5 py-1.5">
              <span
                aria-hidden
                className={cn('h-2 w-2 shrink-0', tooltipStory.urgency >= 4 ? 'bg-up' : tooltipStory.urgency === 3 ? 'bg-brass' : 'bg-blue')}
              />
              <span className="truncate text-[12px] font-medium text-paper">{label}</span>
            </div>
          </div>
        )
      })()}
    </div>
  )
}
