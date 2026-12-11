/**
 * 情景账本首屏「近期事件情景」选择口径（DR-L-01）。
 *
 * 背景：`ForecastPage` 原实现把所有未裁决、非日历情景按日期**升序**取前 3，
 * 标题却写「近期事件情景」——当次首屏因此出现 11-09 / 11-16 这类更早日期，
 * 「近期」名不副实（建议：改名「最早到期」或明确并修正排序口径）。
 *
 * 本函数取后者：**未来日期优先**（>= today 的按日期升序，最近的先看），
 * 其余未裁决情景（已过期但尚未裁决 / date_insensitive 观察窗）按日期升序排在后面——
 * 它们仍是「还没裁决」的真实积压，不隐藏；但不再抢占「近期」位。
 *
 * 纯函数（零 import），便于 `scripts/test-top-claims.mjs` 在纯 node 下直接 import 做机检。 */

export type ClaimLike = {
  event?: {
    date?: string | null
    verdict?: unknown
    predType?: string | null
  } | null
}

/**
 * @param rows 候选（story + event）
 * @param opts.today 浏览器本地日（`todayLocal`，与预测到期判断同口径）
 * @param opts.macro 宏观模式：排除日历事实（predType === 'calendar'，不参与裁决/不属于事件情景）
 * @param opts.limit 取前 N 条 */
export function selectTopPendingClaims<T extends ClaimLike>(
  rows: readonly T[],
  opts: { today: string; macro: boolean; limit: number },
): T[] {
  const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : 0
  if (!limit) return []
  const dayOf = (row: T) => String(row.event?.date ?? '').slice(0, 10)
  const upcoming: T[] = []
  const rest: T[] = []
  for (const row of rows) {
    const event = row.event
    if (!event || event.verdict) continue
    if (opts.macro && event.predType === 'calendar') continue
    // 无日期的情景无法判断「近期」，归入积压组（稳定排序保序）
    if (dayOf(row) && dayOf(row) >= opts.today) upcoming.push(row)
    else rest.push(row)
  }
  const byDate = (a: T, b: T) => dayOf(a).localeCompare(dayOf(b))
  return [...upcoming.sort(byDate), ...rest.sort(byDate)].slice(0, limit)
}
