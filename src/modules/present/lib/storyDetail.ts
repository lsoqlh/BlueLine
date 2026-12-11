// storyDetail —— story「按需补取」的**纯函数真源**。
//
// 背景（第二半）：服务端 `GET /api/state?detail=omit` 经
// `server/db/access.mjs` 的 `stripStoryDetailForClient` 剥掉服务端只读派生字段——
// analysis（entities.analysis，只有个股 story 有）
// record（forecast_events 事件战绩聚合）
// 前端要在这两段缺席时**按需补回**：
// · 全站战绩 record → 一次 `GET /api/records`（逐 story map，不是标量）
// · 单个 story 的两段 → 进该 story 页/终端面板时 `GET /api/story/:id/detail`
// 本文件只放**判据与贴回**（纯函数，零 React / 零 fetch），取数编排在
// `src/modules/present/store/newsStore.tsx` 的 detailOverrides（与 eventsOverrides 同构）。
//
// 为什么判据要独立成文件并可机检：它是「`defaultDetail='full'` 下零行为变化」这条不变式的
// 唯一承重点——两段齐全的 story 必须判为「不需要补取」，否则 full 形态下也会白发请求
// （机检见 `scripts/test-story-detail-overrides.mjs`）。
//
// ⚠ `import type` 必须写成 type-only：Node 26 的原生类型擦除加载（机检脚本直接 import
// 本文件）靠它把类型导入擦掉，否则运行时会去解析 `../types/news` 的运行时模块。
import type { ForecastRecord, StockAnalysis, Story } from '../../../types/news'

/** `GET /api/story/:id/detail` 的响应形状（顶层键 id/analysis/record）。
 * 服务端语义：某段不下发 = 该 story 本就没有那一段（个股才有 analysis；没落账本就没有
 * record）——**键缺席不代表被剥掉**，但「补取」的判据只能落在键缺席上（见 storyNeedsDetail）。
 * `id` 只作回执标识，不参与贴回（story.id 是权威）。 */
export interface StoryDetailPayload {
  id?: string
  analysis?: StockAnalysis
  record?: ForecastRecord
}

/** `GET /api/records` 的响应形状。**只消费 records 逐 story 映射**：
 * `totals`（全账本口径）与「逐 story 投影求和」**口径不同、数值必然不等**。
 * **实测**（12:29Z，omit 实例实跑，三个口径同一时点）：
 * · ① 遍历 `records` 键（账本表里一切有行的 story_id）求和 → `pending` 会高于前端口径
 * · ② **从 `stories` 出发取 `records[s.id]` 求和** ← 前端口径
 * · ③ `records.totals` 自带；④ `meta.ledgerTotals` —— 两个全账本口径
 * ⇒ ② vs ③ 存在差额；差额来自「无 story 视图的账本键」（事件行仍在、页面无对应 story）。
 * ⚠ **方法论红线**（本节两次踩过，务必看清）：**「对 `records` 的键求和 == `totals`」是恒真式**
 * （① 与 ③ 是同一个集合），**不能**拿它当证据去否定上述口径差异——要比重的是 **② vs ③**。
 * **本文件永不读它**：页面每一格要显示的是**该 story 自己的**战绩，`totals` 是**全站聚合**，
 * 拿聚合值去填某一行是**语义错误**（会把每一行都填成同一个数）——这是**语义**理由，
 * 与上面「数值不等」的口径事实**并存**，二者不互斥。 */
export interface StoryRecordsPayload {
  records?: Record<string, ForecastRecord>
  storyCount?: number
}

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key)

/** 该 story 是否**缺**两段中的任意一段 —— 需要补取的判据。
 *
 * 逐键 presence 判断（`in`/hasOwnProperty，不看真值）：空对象也是「在」。
 * 任一段缺席即 true：
 * · analysis 只有个股 story 才有（专题/商品/指数天然没有，服务端行为正确）；
 * · record 只有落过账本（forecast_events）的 story 才有。
 * ⇒ 判据本身**不能**单独用来决定发请求（「天然没有」与「被剥掉」同形不可分）：
 * newsStore 里另有一道服务端下发形态闸（`/api/health` 的 stateSize.defaultVariant ===
 * 'omit' 才可能被剥），两者同时成立才取数——`full` 形态下本函数的结果一律不使用，
 * 故 full 下**零详情请求**（零行为变化判据）。 */
export function storyNeedsDetail(story: Story): boolean {
  if (!hasOwn(story, 'analysis')) return true
  if (!hasOwn(story, 'record')) return true
  return false
}

/** 该 story 是否缺「全量战绩」record —— `/api/records` 补取的判据（与 storyNeedsDetail 分开：
 * 账本页要的是 record 这一段）。 */
export function storyNeedsRecord(story: Story): boolean {
  return !hasOwn(story, 'record')
}

/** 把 detail 贴回 story —— **纯函数，绝不就地改入参**（入参可能是 newsStore 的活对象，
 * 也可能是 assembleState 的共享缓存引用）。
 *
 * 语义（两处**只补不删**，与 `eventsOverrides` 的「覆盖贴回」同精神）：
 * · detail 里有的段 → 覆盖 story 上对应字段；
 * · detail 里没有的段 → story 上的原值原样保留（不做「以缺席为准」的删除：服务端
 * detail 的缺席语义是「该 story 本就没有」，删本地值没有依据）；
 * · 两段全无改动 → **原样返回入参 story**（引用相等），避免无谓的重渲染与 map 抖动。 */
export function applyStoryDetail(story: Story, detail?: StoryDetailPayload | null): Story {
  if (!detail) return story
  const hasAnalysis = detail.analysis !== undefined
  const hasRecord = detail.record !== undefined
  if (!hasAnalysis && !hasRecord) return story

  const next: Story = { ...story }
  if (hasAnalysis) next.analysis = detail.analysis
  if (hasRecord) next.record = detail.record
  return next
}

/** 把覆盖表贴回一组 story（覆盖里没有的 story 原样返回；空覆盖表直接返回入参数组）。 */
export function applyStoryDetailOverrides(
  stories: Story[],
  overrides: Map<string, StoryDetailPayload>,
): Story[] {
  if (!overrides.size) return stories
  return stories.map((s) => {
    const detail = overrides.get(s.id)
    return detail ? applyStoryDetail(s, detail) : s
  })
}

/** `GET /api/records` 的响应 → story 覆盖表。
 *
 * ⚠ **方向必须是「从 stories 出发、用 `records[s.id]` 取值」**（本函数即该口径的字面实现：
 * 遍历入参 `stories`，**绝不遍历 `records` 的键**）。依据（omit 实跑）：
 * ① **计数不等**：`records` 的键集与 `state.stories` 不同；
 * ② **`records` 里有"孤儿 story id"**（`records` 有、`state.stories` 里没有）：
 * 均为**无 story 视图的账本行**（未 tracked / 退市实体，账本行仍在）。**反过来遍历
 * `records` 的键去造行，就会凭空多渲染幽灵专题**；它们也正是「全账本口径 − 投影口径」
 * pending 差额的来源。
 * ③ `state.stories` 里有 story 取不到 `records[s.id]`（undefined） —— 属**正常**
 * （它们没有账本行）。这类 story **保持"没有 record 键"**，**绝不伪造 0**
 * （伪造 0 会把"无账本行"显示成"0 笔战绩"——signals.record 函数族的 JSON 兜底才是正解）。
 *
 * **绝不读 `payload.totals`**：那是**全账本口径**（与「逐 story 投影求和」口径不同、数值不等），
 * 且页面每格要显示的是**该 story 自己的**战绩，拿全站聚合填某一行是**语义错误**。 */
export function detailOverridesFromRecords(
  payload: StoryRecordsPayload | null | undefined,
  stories: Story[],
): Map<string, StoryDetailPayload> {
  const out = new Map<string, StoryDetailPayload>()
  const records = payload?.records
  if (!records) return out
  for (const s of stories) {
    const rec = records[s.id]
    if (rec) out.set(s.id, { record: rec })
  }
  return out
}
