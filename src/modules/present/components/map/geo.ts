import { geoEqualEarth, geoPath } from 'd3-geo'
import { feature } from 'topojson-client'
import type { Topology } from 'topojson-specification'
import type { FeatureCollection } from 'geojson'
import worldTopo from 'world-atlas/countries-110m.json'

export const MAP_WIDTH = 960
export const MAP_HEIGHT = 520

/** 共享投影 + 底图（从 WorldMap 抽出，供事件级地图 / 专题地图共用）。
 * 等地球投影（equal-earth）：全球供应链视角下高纬不变形，比 Web Mercator 更适合商品产地/航线。
 * 底图用打包进 bundle 的 world-atlas（离线、国内可用）。 */
export function buildGeo() {
  const fc = feature(
    worldTopo as unknown as Topology,
    (worldTopo as unknown as Topology).objects.countries,
  ) as unknown as FeatureCollection
  const projection = geoEqualEarth().fitExtent(
    [[10, 10], [MAP_WIDTH - 10, MAP_HEIGHT - 10]],
    { type: 'Sphere' } as never,
  )
  const pathGen = geoPath(projection)
  return {
    paths: fc.features.map((f, i) => ({ d: pathGen(f as never) ?? '', key: i })),
    project: (lon: number, lat: number): [number, number] =>
      (projection([lon, lat]) as [number, number]) ?? [0, 0],
  }
}

/** 12px 字体下 CJK ≈ 12px/字，拉丁 ≈ 7px/字（tooltip 标签宽度估算）。 */
export function estTextWidth(text: string): number {
  let w = 0
  for (const ch of text) w += /[⺀-鿿豈-﫿︰-﹏＀-￠]/.test(ch) ? 12 : 7
  return w
}
