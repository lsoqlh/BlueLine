// 专题历史事件统计（`GET /api/story/:id/stats`）——**纯只读聚合：零 LLM、零网络、零写库**。
//
// 用途：前台「专题事件统计」模块（事件密度与构成随时间变化）的**唯一取数口**。
//
// 口径：
// · 面板形状 = 月密度柱 + major 叠加 + 来源构成 + 标签构成；
// · **密度口径必须诚实标注**：曲线形状 = 回填深度 × 检索 query，
//       不是真实事件发生量……图上一律标『我们检索到的报道量』⇒ 本端点原样下发 `caveat`，
//       由前台如实标注（端点是数据源，不是标注层；删掉该字段 = 把诚实口径丢在服务端）。
// 契约（**已冻结**）：字段名/形状固定；200 形状 = { storyId, generatedAt, caveat,
//   range, totals, allTime, monthly, bySource, byTag, byTier }；404 = story 不存在
//   （与 `/api/story/:id/events`、`/detail` 同口径）。
//
// ── 三条容易踩的口径（都在此写死，改动前先读）────────────────────────────────
// ① **事件归属**：`events.from_story_id` 对历史回填事件全为 NULL ⇒ **不能用它判断"事件属于哪个
//    专题"**（实测：稀土按该列计数 = 0，真值 579）。本模块与 `db/access.mjs
//    storyEventsFull`（`/api/story/:id/events` 的真源）**逐字同款**：`stock-*` → `event_entities`
//    （个股实体视图，用 entities.ref 正变换反解，因为 `stockStoryId` 是有损折叠）；其余
//    （topic / `commodity-SPOT-*` / `IDX-*` —— 它们在 `stories` 表里都是 `kind='topic'`）→
//    `story_events`。**不得新造第三种归属口径**。
// ② **byTag 不按 `is_primary` 过滤**：与 `storyEventsFull.build()` 的逐事件 tags 读取同款
//    （`SELECT tag FROM event_subject_tags WHERE event_id=?`，无 is_primary 条件）。实测依据：
//    本库 `event_subject_tags` 33,015 行 **`is_primary` 全为 0** ⇒ 按它过滤会让 `byTag` 恒为空；
//    且 `byTag` 在契约样例里是有值的。⚠ 该列在专题侧（`story_events.is_primary`）语义不同，
//    不要混用。
// ③ **`state_media` 与 `mainstream` 不合并**：六个 tier 桶在 `monthly.byTier`
//    里**逐月全量输出（含 0）**，键序沿用契约样例，前台可直接当图例序列用。
//
// ── 三种"构成"计数的口径**互不相同**（必须写清三者的区别）────────────
//   · `byTier`   = **分区**（partition）：每个事件按"信源档位优先级"**只归一个** tier
//                  ⇒ `ΣbyTier === totals.events`，且逐月 `ΣbyTier === monthly[i].total`。
//                  这是构成图（饼图/堆叠柱）的核心不变量——前端**不需要**自己归一化。
//   · `byTag`    = **多标签**（multi-label）：一个事件天然可属多个主题标签
//                  ⇒ `ΣbyTag ≥ totals.events` 是**正确**语义，它**不是分区**（不得按它算占比）。
//   · `bySource` = **多源**（multi-source）：一个事件可被多家信源报道
//                  ⇒ `ΣbySource ≥ totals.events`，同样**不是分区**（不得按它算占比）。
//   ⚠ 三者不可互相求和、不可互相折算（口径不同、数值必然不等）。
//
// ── tier 优先级的来源（先复用既有口径，不得新造）────────────────────
// 复用 `server/util.mjs:118-152`（**信源 tier 的单一来源**，materialize.mjs
// 的信源评分亦复用同表）：
//   `TIER_DEFAULT_SCORE_SERVER = { official: 92, wire: 88, mainstream: 78, state_media: 50,
//                                  osint: 70, rumor: 20 }` —— 该文件注释原文「**数值即优先级分**」；
//   同文件注释原文的顺序：「去重保留最高 tier：official > wire > mainstream > osint/state_media
//   > rumor」（即按分数降序；osint 70 > state_media 50）。
//   `TIER_UNKNOWN_SCORE = mainstream 分` —— 无信源 / 无 tier 信息时的**既有**兜底档。
//   `eventTierScore()`（同文件 :139-152）即「事件级 tier = 其信源里最高分的那个 tier」——
//   本模块的分区规则与它**同源同义**，只是改在 SQL 侧做（集合式，不逐事件取行）。
// ⇒ **分区优先级 = 按该分数降序**：official > wire > mainstream > osint > state_media > rumor。
//   ⚠ 与既定的"默认序"（official > wire > state_media > mainstream > osint > rumor）
// **不同**（`state_media` 的位置不同）—— 明令"有既有口径一律复用"，故取既有序
// 两序的实测差量见台账条目与 汇报（未自行调和两套序，只按取用既有那套）。
//   实现上 `STATS_TIER_PRIORITY` 由 `TIER_DEFAULT_SCORE_SERVER` **排序生成**、SQL 的 `CASE` 亦
//   由同一对象生成 ⇒ 本文件**不重抄一份分数表**（重抄 = 造第二真源，改分时必漂移）。
//   ⚠ **无信源事件**（实测：topic 侧 story 内 0 条；stock 侧存在）按上述既有兜底语义归入
//   `mainstream` 桶（`TIER_UNKNOWN_SCORE === mainstream` 分）⇒ 分区闭合（Σ === total）恒成立。
//   这是**仓库既有约定**，不是本次新造；受影响的条数在实现里按"分区余量"精确闭合、可复核。
//
// 计数的诚实边界（写进实现，不靠前台猜）：
//   · 一条事件的月度计数 = **我们检索到并落了库的报道量**，≠ 真实世界事件发生频次
//     （早期月份密度取决于回填深度）——这正是 `caveat` 要传达的，端点不做任何"真实频次"推断。
//   · `allTime` 是**全史**（不受 `months` 影响）：前端要能同时说「近 36 个月 370 条 · 全史 375 条」；
//     只给窗口值会让用户以为看到的是全貌。`totals` / `range` / `monthly` / 三张构成表仍是
//     **窗口内**口径（与 `months` 一致、彼此自洽）。

import { stockStoryId } from '../../shared/db/access.mjs'
import { TIER_DEFAULT_SCORE_SERVER, TIER_UNKNOWN_SCORE } from './util.mjs'

/** 诚实口径文案（契约字段，**原文不得改动**——前台按此标注"检索到的报道量"）。 */
export const STATS_CAVEAT = 'counts = retrieved coverage, not real-world event frequency'
/** `?months=` 缺省窗口（契约：默认 36）。 */
export const STATS_DEFAULT_MONTHS = 36
/** `?months=` 上限（契约：超出钳位、**不报错**）。 */
export const STATS_MAX_MONTHS = 120
/** 六档信源 tier 的**下发键序**（契约样例键序：monthly.byTier 的对象键就按这个顺序输出）。 */
export const STATS_TIERS = ['official', 'mainstream', 'wire', 'state_media', 'osint', 'rumor']
/**
 * **分区优先级**（高 → 低）= `util.mjs` 的分数表降序（不重抄分数，只排序）。
 * 见文件头「tier 优先级的来源」：official > wire > mainstream > osint > state_media > rumor。
 */
export const STATS_TIER_PRIORITY = Object.entries(TIER_DEFAULT_SCORE_SERVER)
  .sort((a, b) => b[1] - a[1])
  .map(([tier]) => tier)
const TIER_RANK = new Map(STATS_TIER_PRIORITY.map((tier, i) => [tier, i]))
/** 无信源 / 无 tier 信息事件的归属档 = `TIER_UNKNOWN_SCORE` 对应的档（既有口径 = mainstream）。 */
const UNKNOWN_TIER = STATS_TIER_PRIORITY.find((t) => TIER_DEFAULT_SCORE_SERVER[t] === TIER_UNKNOWN_SCORE) ?? 'mainstream'
const UNKNOWN_RANK = TIER_RANK.get(UNKNOWN_TIER)
/** SQL 侧 tier → 优先级序号的 CASE 片段（由分数表生成，避免第二真源）。 */
const TIER_CASE_SQL = STATS_TIER_PRIORITY.map((tier, i) => `WHEN '${tier}' THEN ${i}`).join(' ')

/** `?months=` 解析：缺省/非数字 → 36；超出 [1, 120] → 钳位（**不报错**，契约语义）。 */
export function clampStatsMonths(raw) {
  const n = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n)) return STATS_DEFAULT_MONTHS
  return Math.min(STATS_MAX_MONTHS, Math.max(1, n))
}

/** `YYYY-MM` 合法性（月轴只收这一种形态；`events.date` 实测 5 种写法都带该前缀）。 */
const MONTH_RE = /^\d{4}-\d{2}$/
const monthIndex = (m) => Number(m.slice(0, 4)) * 12 + (Number(m.slice(5, 7)) - 1)
const monthKeyFromIndex = (i) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`
/** 该月最后一天（`YYYY-MM-DD`）：`range.last` / `allTime.last` 用（契约样例 ` `）。 */
const lastDayOfMonth = (m) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10)

/**
 * 事件归属 scope（见文件头）：返回 `{ sql, params }`，`sql` 是产出单列 `event_id` 的 SELECT，
 * 调用方一律包成 `WITH scope(event_id) AS (...)` 复用（集合式 SQL，避免逐事件子查询）。
 * 未解析到实体/无此类 story ⇒ 空集（`= NULL` 永不成立，无需特判分支）。
 */
function scopeSqlFor(db, storyId) {
  const id = String(storyId ?? '')
  if (id.startsWith('stock-')) {
    const refs = db.prepare(`SELECT ref FROM entities`).all()
    const ref = refs.find((r) => stockStoryId(r.ref) === id)?.ref ?? null
    return { sql: `SELECT event_id FROM event_entities WHERE entity_ref = ?`, params: [ref] }
  }
  return { sql: `SELECT event_id FROM story_events WHERE story_id = ?`, params: [id] }
}

/**
 * 组装一个 story 的事件统计载荷（**只读**：4 条 SELECT，无写、无网络、无 LLM）。
 * story 是否存在**不在这里判**——路由层与 `/api/story/:id/events` 用同一个存在性判据
 * （`payload.totals.events === 0 && !storyDetailFull(db, id)` ⇒ 404），避免两个读口各造一套。
 *
 * @param {import('node:sqlite').DatabaseSync} db 规范化库句柄（调用方给 `nodeDb()`）
 * @param {string} storyId 专题/个股 id（`stock-*` / `commodity-SPOT-*` / `IDX-*` / 其它 topic）
 * @param {{ months?: string|number|null, now?: Date }} [opts] `months` 原样收原始入参（钳位在本函数内做）
 * @returns 契约载荷（见文件头）；`max(窗口起点, 最早事件月) → 最新事件月` 为返回月轴，
 *          窗口内**逐月零填充**（密度图需要连续轴，缺月不外推）。
 *          `totals`/`range`/`monthly`/三张构成表 = **窗口内**；`allTime` = **全史**（不受 months 影响）。
 */
export function storyStats(db, storyId, opts = {}) {
  const months = clampStatsMonths(opts.months)
  const generatedAt = new Date(opts.now ?? Date.now()).toISOString()
  const scope = scopeSqlFor(db, storyId)
  const cte = `WITH scope(event_id) AS (${scope.sql})`
  const p = scope.params

  // ① 月度事件数（total / major）——一次 GROUP BY，不逐事件取行。**不加月窗口过滤**：
  //    全史的 min/max 月与总量都从这份结果里取（`allTime`），窗口只在 JS 侧切（同一份数据、
  //    两条口径 = 同一真源，不可能漂移）。
  const byMonth = new Map()
  for (const r of db.prepare(`${cte}
    SELECT substr(e.date, 1, 7) AS month,
           COUNT(*) AS n,
           SUM(CASE WHEN e.major = 1 THEN 1 ELSE 0 END) AS major
      FROM scope JOIN events e ON e.id = scope.event_id
     GROUP BY month`).all(...p)) {
    // 防御：日期不可解析（无 `YYYY-MM` 前缀）的行不上月轴。现库 20,790 条事件全部可解析
    // （实测），故该分支当前恒不命中；留着是为了不让脏行静默变成一个月轴上的假月份。
    if (!MONTH_RE.test(String(r.month ?? ''))) continue
    byMonth.set(r.month, { total: Number(r.n), major: Number(r.major) })
  }

  // 月轴：右端 = 最新事件所在月（契约：截取区间以最新事件所在月为右端）；
  // 左端 = max(最新月 - (months-1), 最早事件月) ⇒ 窗口超出库内跨度时自然截到最早事件月
  // （稀土默认 36 个月 ⇒ 27 个月，与契约样例 `range.months = 27` 一致）。
  const monthKeys = [...byMonth.keys()].sort()
  const earliest = monthKeys[0] ?? null
  const latest = monthKeys.at(-1) ?? null
  const axis = []
  if (latest) {
    const latestIdx = monthIndex(latest)
    const firstIdx = Math.max(latestIdx - (months - 1), monthIndex(earliest))
    for (let i = firstIdx; i <= latestIdx; i++) axis.push(monthKeyFromIndex(i))
  }
  const inWindow = new Set(axis)

  // ② 三张构成表（tier / tag / source）：同一 scope、同一 `GROUP BY month`，
  //    月窗口在 JS 侧用**同一份** `inWindow` 过滤 ⇒ 三者与 monthly 的窗口判据不可能漂移。
  //
  // tier 表 = **分区**：先把每个事件压成**一个**优先级序号
  // （`MIN(CASE tier …)` = 该事件信源里优先级最高的档，与 `util.mjs eventTierScore` 同义），
  // 再按 (月, 序号) 计数 ⇒ 同一事件在结果里只出现一次。
  const tierByMonth = new Map() // month -> Map<tier, n>（分区，已含无信源事件的兜底档）
  for (const r of db.prepare(`${cte},
    ev_tier AS (
      SELECT e.id AS eid, substr(e.date, 1, 7) AS month,
             MIN(CASE s.tier ${TIER_CASE_SQL} ELSE ${UNKNOWN_RANK} END) AS rank
        FROM scope
        JOIN events e ON e.id = scope.event_id
        JOIN event_sources es ON es.event_id = e.id
        JOIN sources s ON s.id = es.source_id
       GROUP BY e.id
    )
    SELECT month, rank, COUNT(*) AS n FROM ev_tier GROUP BY month, rank`).all(...p)) {
    if (!inWindow.has(r.month)) continue
    const tier = STATS_TIER_PRIORITY[Number(r.rank)] ?? UNKNOWN_TIER
    const m = tierByMonth.get(r.month) ?? new Map()
    m.set(tier, (m.get(tier) ?? 0) + Number(r.n))
    tierByMonth.set(r.month, m)
  }
  // 分区闭合：**无信源事件**（不进上面的 JOIN）按既有兜底语义（`TIER_UNKNOWN_SCORE`
  // = mainstream 基准）归入 `UNKNOWN_TIER`，使逐月 `ΣbyTier === monthly[i].total` 恒成立。
  // 余量用「该月总事件数 − 已分配数」精确算出（不另发一条COUNT查询 ⇒ 不会与漂移）；
  // 实测该余量恰等于无信源事件数（topic 侧 0 / stock 侧 >0，见台账条目）。
  for (const month of axis) {
    const total = byMonth.get(month)?.total ?? 0
    let assigned = 0
    for (const n of tierByMonth.get(month)?.values() ?? []) assigned += n
    // `> 0` 守卫：余量为负只可能来自数据自相矛盾（同一事件被计两次），此处不静默吞、
    // 也不凭空造负数——负数会立刻破坏分区不变量的下游断言，故让它表现为"不补"。
    if (total > assigned) {
      const m = tierByMonth.get(month) ?? new Map()
      m.set(UNKNOWN_TIER, (m.get(UNKNOWN_TIER) ?? 0) + (total - assigned))
      tierByMonth.set(month, m)
    }
  }

  const tagByMonth = new Map() // month -> Map<tag, n>（**多标签**，非分区）
  const tagTotals = new Map() // tag -> n（窗口内）
  for (const r of db.prepare(`${cte}
    SELECT substr(e.date, 1, 7) AS month, t.tag AS tag, COUNT(DISTINCT e.id) AS n
      FROM scope
      JOIN events e ON e.id = scope.event_id
      JOIN event_subject_tags t ON t.event_id = e.id
     GROUP BY month, tag`).all(...p)) {
    if (!inWindow.has(r.month)) continue
    const m = tagByMonth.get(r.month) ?? new Map()
    m.set(r.tag, (m.get(r.tag) ?? 0) + Number(r.n))
    tagByMonth.set(r.month, m)
    tagTotals.set(r.tag, (tagTotals.get(r.tag) ?? 0) + Number(r.n))
  }

  // bySource 的身份 = 契约给出的 `(name, tier)` 二元组（无 id 字段）⇒ 按 (name, tier) 归并，
  // 否则同名同 tier 的两行在载荷里不可区分（本库确有同名信源：`Benchmark/媒体报道` ×2）。
  const sourceTotals = new Map() // `${name}\u0000${tier}` -> { name, tier, count }（**多源**，非分区）
  for (const r of db.prepare(`${cte}
    SELECT substr(e.date, 1, 7) AS month, s.name AS name, s.tier AS tier, COUNT(DISTINCT e.id) AS n
      FROM scope
      JOIN events e ON e.id = scope.event_id
      JOIN event_sources es ON es.event_id = e.id
      JOIN sources s ON s.id = es.source_id
     GROUP BY month, s.name, s.tier`).all(...p)) {
    if (!inWindow.has(r.month)) continue
    const key = `${r.name}\u0000${r.tier}`
    const cur = sourceTotals.get(key) ?? { name: r.name, tier: r.tier, count: 0 }
    cur.count += Number(r.n)
    sourceTotals.set(key, cur)
  }

  // ③ 契约载荷（键序 = B 单契约样例顺序 + 插在 `totals` 之后的 `allTime`）。
  const monthly = axis.map((month) => {
    const m = byMonth.get(month) ?? { total: 0, major: 0 }
    const mt = tierByMonth.get(month) ?? new Map()
    const byTier = {}
    for (const t of STATS_TIERS) byTier[t] = mt.get(t) ?? 0
    const byTag = {}
    for (const [tag, n] of [...(tagByMonth.get(month) ?? new Map())].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
      byTag[tag] = n
    }
    return { month, total: m.total, major: m.major, byTier, byTag }
  })

  const totals = monthly.reduce((acc, r) => ({ events: acc.events + r.total, major: acc.major + r.major }), { events: 0, major: 0 })

  // allTime = **全史**：不受 `months` 影响，直接由 ① 的全量月度表求和/取端点。
  // 空壳 story（有 story 行、零事件）⇒ 0/0/null/null（形状不变，值置空）。
  const allTime = {
    events: monthKeys.reduce((s, m) => s + byMonth.get(m).total, 0),
    major: monthKeys.reduce((s, m) => s + byMonth.get(m).major, 0),
    first: earliest ? `${earliest}-01` : null,
    last: latest ? lastDayOfMonth(latest) : null,
  }

  // 顶层 byTier = 窗口内逐月分区桶的**求和**（不另算一遍 ⇒ 与 monthly[].byTier 逐值自洽，
  // `ΣbyTier === totals.events` 由构造保证）。
  const tierTotals = new Map()
  for (const month of axis) {
    for (const [tier, n] of tierByMonth.get(month) ?? new Map()) {
      tierTotals.set(tier, (tierTotals.get(tier) ?? 0) + n)
    }
  }

  const bySource = [...sourceTotals.values()]
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const byTag = [...tagTotals.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : 1))

  // 六档全量输出（含 0，**state_media 与 mainstream 不合并**）：按 count 降序、同数按契约样例键序。
  const byTier = STATS_TIERS
    .map((tier) => ({ tier, count: tierTotals.get(tier) ?? 0 }))
    .sort((a, b) => b.count - a.count || STATS_TIERS.indexOf(a.tier) - STATS_TIERS.indexOf(b.tier))

  return {
    storyId: String(storyId ?? ''),
    generatedAt,
    caveat: STATS_CAVEAT,
    range: {
      first: axis.length ? `${axis[0]}-01` : null,
      last: axis.length ? lastDayOfMonth(axis[axis.length - 1]) : null,
      months: axis.length,
    },
    totals,
    allTime,
    monthly,
    bySource,
    byTag,
    byTier,
  }
}
