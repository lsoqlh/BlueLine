// 数据新鲜度（配套治理：把"停摆"从静默变成可见事件）。
//
// 背景（实测）：出于「生产数据由本地验证后上传、线上 cron 永久关闭」的工作流
// 把线上 `SERVER_CRON_ENABLED` 设为 0。这是**刻意的**，但代价此前完全不可见：
// 本次体检发现线上内容已停更 **61 小时**（`stories`/`entities.last_refreshed_ms` 最新值），
// 期间首页仍在展示"高置信 + 已过期"的预测，而**没有任何东西会告警** ——
// 从外部看站点 200、健康面全绿，停摆 2.5 天无人察觉。
//
// ★ 口径为什么用 `last_refreshed_ms` 而**不是** `savedAt`（这条最容易搞错）：
//   `savedAt`（`state_info.savedAt`）在**任何**写库路径上都会刷新，包括与"内容是否更新"
//   无关的那些 —— 部署时的 `rebuild-derived-state.mjs` / `backfill-entity-names.mjs`、
//   浏览器的一次回传、行情旁路写。实测：线上 `savedAt` 显示"2 小时前"，而真实内容
//   刷新停在 61 小时前。用 `savedAt` 做新鲜度判据会**永远报绿**，正是要避免的假信号。
//   `last_refreshed_ms` 只在真正 sweep/编辑某专题或个股时推进，才是"内容有没有人在更"。
//
// 判据对象：`stories.last_refreshed_ms` ∪ `entities(tracked=1).last_refreshed_ms` 的**最大值**
//   （任一路径在更新即视为内容在流动）；`last_refreshed_ms = 0` 表示"从未刷新过"，
//   建站初期/新库大量为 0 属正常，故取最大值、不参与占比计算。
//
// 阈值来源：线上真实停摆 61h 时，站点已明显不对（首页有过期预测）。
//   取 36h 为警戒线（保守：跨一个昼夜仍无更新即提醒）、72h 为严重线。
import { LIMITS } from './limits.mjs'

const HOUR = 3600_000

/** 数据新鲜度读数。纯函数，便于机检与在健康面复用。
 *  @param {{ newestRefreshMs: number|null, nowMs?: number }} p
 *  @returns {{ ageMs: number|null, ageHours: number|null, level: 'ok'|'stale'|'critical'|'unknown', newestRefreshIso: string|null }} */
export function freshnessOf({ newestRefreshMs, nowMs = Date.now() } = {}) {
  const ms = Number(newestRefreshMs)
  if (!Number.isFinite(ms) || ms <= 0) {
    // 从未刷新过：新库/空库的正常形态，不判红（避免建站第一天就误报）
    return { ageMs: null, ageHours: null, level: 'unknown', newestRefreshIso: null }
  }
  const ageMs = Math.max(0, nowMs - ms)
  const warn = LIMITS.freshness.warnAfterHours * HOUR
  const critical = LIMITS.freshness.criticalAfterHours * HOUR
  const level = ageMs >= critical ? 'critical' : ageMs >= warn ? 'stale' : 'ok'
  return { ageMs, ageHours: ageMs / HOUR, level, newestRefreshIso: new Date(ms).toISOString() }
}

/** 从库读「最近一次内容刷新」时间（毫秒）。表不存在/查询失败时返回 null（调用方按 unknown 处理）。 */
export function readNewestContentRefreshMs(db) {
  try {
    const row = db.prepare(`
      SELECT MAX(last_refreshed_ms) AS newest FROM (
        SELECT last_refreshed_ms FROM stories
        UNION ALL
        SELECT last_refreshed_ms FROM entities WHERE tracked = 1
      )
    `).get()
    return Number(row?.newest) || null
  } catch {
    return null
  }
}

/** 供 health 面/维护脚本复用的一行中文描述（口径写清，避免读者误用 savedAt）。 */
export function describeFreshness(f, { staleNote = '' } = {}) {
  if (f.level === 'unknown') return '内容新鲜度：未知（库内暂无刷新记录）'
  const h = f.ageHours.toFixed(1)
  const head = f.level === 'ok'
    ? `内容新鲜度：正常（最近刷新 ${h} 小时前）`
    : f.level === 'stale'
      ? `内容新鲜度：⚠ 已 ${h} 小时无更新（警戒线 ${LIMITS.freshness.warnAfterHours}h）`
      : `内容新鲜度：🔴 已 ${h} 小时无更新（严重线 ${LIMITS.freshness.criticalAfterHours}h）`
  return staleNote ? `${head} —— ${staleNote}` : head
}
