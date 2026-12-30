// storySignature —— story 变更检测签名的**单一真源**。
//
// 为什么值得单独成文件：签名决定「哪些 story 会被 1.5s debounce 回传 POST /api/state」。
// 服务端 `GET /api/state?detail=omit` 会剥掉若干**服务端只读派生字段**
// `server/db/access.mjs` 的 `stripStoryDetailForClient`）。只要这些字段还参与签名，
// 一旦 omit 成为默认，每个 story 的签名字符串都会变 → 前端误判「自己变了」→
// 全站回传风暴。所以**排除集必须与服务端的剥离集严格同构**，并且这条
// 不变性要能被机检（`scripts/test-story-signature.mjs`，E4 接 CI）。
//
// 排除集（全部是服务端生成、浏览器只搬运、从不本地生成的值——与 `record` 同源理由，
// 参与变更检测在语义上本来就是错的）：
// record（forecast_events 全量战绩）
// analysis（/api/story/analysis 落 entities.analysis）
//
// `events` 仍映射为 id 数组（只认事件集合的增删改，不认事件内容）——语义未动。
//
// ⚠ `import type` 必须写成 type-only：Node 26 的原生类型擦除加载
// （`node scripts/test-story-signature.mjs` 直接 import 本文件）靠它把类型导入擦掉，
// 否则运行时会去解析 `../types/news` 的运行时模块。
import type { Story } from '../../../types/news'

export function storySignature(story: Story): string {
  const copy: Record<string, unknown> = { ...story }
  delete copy.eventRevision
  delete copy.eventConflicts
  delete copy.nextRefreshIn
  delete copy.record // 全量战绩是服务端只读计算值（forecast_events），不参与变更检测、不回传
  delete copy.analysis // 基本面备忘录同样是服务端只读计算值（entities.analysis），同上
  // ★ -b口径重定义：`events` 不再随 `/api/state` 的列表下发（两种 `?detail`
// 形态一致）⇒ 服务端 story 对象**没有 `events` 键**，由 newsStore 的唯一入口
// `applyLocalOverrides` 补齐为 `[]`；展开过的 story 其 `events` 就是本地全量覆盖。
// ⇒ 本函数保持"**事件 id 数组**"的语义**逐字不变**（只认事件集合的增删改，不认事件内容）：
// · 展开 / 本地编辑 / 合并产生的事件id 变化照旧计入（本地变更该回传的仍然回传）；
// · 服务端侧的增删改由**既有计数位 `eventTotal`** 承载（b 起逐 story 全量下发
// 它随增删变化）⇒ **不会漏掉"服务端新增了事件"这件事**（轮询据此重渲）；
// · 列表形态下未展开的 story 其 events 项恒为 `[]`（常量）⇒ **不可能出现"每次轮询
// 签名都不同"的回传风暴**（a 立的那条 红线在这里仍成立）。
// ⚠ 因此**不得**把 `events` 从签名里整条删掉：那会让"本地编辑/合并事件"不再被判脏，
// 经 `persistNow` 的上传集合会被判空 ⇒ 编辑静默丢失（本次实测过的失败模式）。
// ⚠ 防御：旧服务端/异常载荷可能根本没有 `events` 数组，一律按空数组处理（绝不抛异常——
// 抛异常会让整个 hydrate/轮询路径崩掉，比签名不准更严重）。
copy.events = Array.isArray(story.events) ? story.events.map((ev) => ev.id) : []
  return JSON.stringify(copy)
}
