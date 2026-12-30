import type { Story } from '../../../types/news'

/**
 * 专题关联启发式计算。
 * 关联不在数据层持久化，根据多维信号实时推导：
 * - 标签重合（主信号）：**story.tags**（服务端规范聚合列）的字面集合；
 * 按 Jaccard 相似度衡量（两专题标签集合交集/并集），再叠加精确子标签匹配 +2/个
 * - 相同相关股票：每个 +3 —— 资本市场视角的直接关联（**只能加分，不能独自建边**，见下）
 * - 地理邻近：<500km +1.5，<1500km +0.5 —— 区域事件涟漪（同上）
 * ★★ **标签承重规则**：**无共同标签 ⇒ 不成边**——
 * ticker 与地理只能**加分**，不能独自把一条边建起来。原「仅同行业（同一一级标签）+0.5」只存在于
 * "无共同精确标签"那一支 ⇒ 按本规则该支整体不再能建边，故随之下线（实测全站只有 1 条边依赖它：
 * `IDX-DXY → commodity-SPOT-AL`，见变更说明）。
 * 得分 ≥2 视为关联，最多保留 6 个。派生数据，随扫描自动刷新。 */

/** 大圆球面距离（km），haversine。供专题关联启发式 + 地图供应链节点邻近高亮共用。 */
export function distKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371
  const dLat = ((b.lat - a.lat) * Math.PI) / 180
  const dLon = ((b.lon - a.lon) * Math.PI) / 180
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

/**
 * 标签权重：**唯一真源 = `story.tags`**（服务端 JSON 缓存列，从其 `is_primary=1` 的事件聚合，
 * 见 CLAUDE文档「`tags`/`tickers` 是 JSON 缓存列」）。
 *
 * ★ 口径变更——**这是口径变更，不是降级**：
 * 改前 = 「**全部事件**的标签 Jaccard」（聚合 `story.events` 里每条事件的标签，major 计 2 次）；
 * 改后 = 「**主事件（`is_primary=1`）**的标签 Jaccard」（读服务端已经聚合好的 `story.tags`）。
 * 为什么这样定（四条，均为原文的理由）：
 * ① `story.tags` **不是"降级替代"**，它是服务端**为同一目的维护的规范聚合列**——同源数据的
 * 服务端聚合，比"前端扫全站事件"更省、更稳；
 * ② 替代方案 (a)「服务端预聚合标签权重随列表下发」= 为一个前端展示面给 v1 加字段，
 * 方向与冻结令相反；
 * ③ 替代方案 (b)「按需拉候选 story 的事件」= 候选是全站 592 ⇒ **592 次请求**，
 * 与主核对 判掉的那条路同量级；
 * ④ 本函数必须**两臂同源**：-b 起列表不再下发 `story.events`，而**当前 story** 在
 * 专题页会被 `ensureStoryEvents` 补全 ⇒ 若继续"有事件走事件、无事件回落 tags"，
 * 就会出现「a 侧读全事件、b 侧读 tags」的**不对称口径**（拿宽集合与窄集合算 Jaccard，
 * 得分被系统性压低）。故此处**恒定**读 `story.tags`，与列表形态无关。
 *
 * 实测（本次，真实例 + 生产库只读，592 story；``）：
 * · 关联条数分布：改前 0/1/2–3/4+ = **0/0/0/592**；改后 **0/0/0/592**（两臂都饱和到上限 6 条）；
 * · 得分来源分解（3552 条关联）：仅靠 ticker 命中（无共同标签）**改前 0 条 → 改后 4 条**（0.11%）；
 * · 成员稳定性：每个 story 的 6 个关联里平均只有 **1.44 个**与改前相同（0 个相同的 story 153 个）；
 * · 去掉标签信号（只留 ticker+地理）⇒ 481/592 个 story **零关联** ⇒ 标签仍然是承重信号。
 * ⇒ 计数分布没变、承重结构没变，变的是**换成谁**（详见变更说明 与口径登记表）。
 *
 * ⚠ 不得改回"读 `story.events`"：那会让分数取决于**该 story 的事件是否已被按需补取**（同一屏
 * 两个 story 两种口径），正是上一版的行为。 */
function tagWeights(story: Story): Map<string, number> {
  const w = new Map<string, number>()
  for (const t of story.tags ?? []) w.set(t, 1)
  return w
}

/**
 * ★ 标签承重阈值：共同标签权重 < 本值 ⇒ **不成边**。
 * 为什么是 1（= 至少有 1 个精确共同标签）：① 它**精确复现改前行为**（改前"全部事件标签 Jaccard"
 * 口径下，纯 ticker 边实测 = **0** 条），不是新口径的发明；② 它治的是「原油 ↔ 美联储 / 沪深300」
 * 这类**人读为错**的关联——那几条边的唯一依据是共同 ticker，而共同项只是券商代码 `GS/C/MS` 的巧合
 * （长期偏好"少展示无效信息"）。
 * ⚠ 本常量是**口径本体**，与下面的闸行一起被 C10 的两条机检断言锁住（负控：改成 0 或删掉闸 ⇒ 红）。 */
const MIN_SHARED_TAG_WEIGHT = 1

export function relationScore(a: Story, b: Story): number {
  let score = 0
  const wa = tagWeights(a)
  const wb = tagWeights(b)
  const aTags = new Set(wa.keys())
  // 精确子标签重合（按两边权重最小值累加，鼓励多次共同出现）
  let sharedWeight = 0
  let unionWeight = 0
  for (const w of wa.values()) unionWeight += w
  for (const [t, w] of wb) {
    unionWeight += w
    if (aTags.has(t)) sharedWeight += Math.min(w, wa.get(t) as number)
  }
  // ★★ 标签承重（Q2）：**无共同标签 ⇒ 不成边**——ticker(+3) 与地理(+1.5/+0.5) 只能加分，不能独自建边。
  // （改前无此闸时，一条共同 ticker 即可越过下面的 `score >= 2` 阈值 ⇒ 4 条纯 ticker 噪声边。）
  if (sharedWeight < MIN_SHARED_TAG_WEIGHT) return 0
  const jaccard = sharedWeight / Math.max(1, unionWeight - sharedWeight)
  score += sharedWeight * 2
  score += jaccard * 2 // 标签集合整体相似的额外加成（0–2）
  const aTickers = new Set(a.tickers ?? [])
  score += (b.tickers ?? []).filter((t) => aTickers.has(t)).length * 3
  if (a.location && b.location) {
    const d = distKm(a.location, b.location)
    if (d < 500) score += 1.5
    else if (d < 1500) score += 0.5
  }
  return score
}

/** 两个专题共同拥有的精确子标签（用于"关联 #标签"展示），取 `story.tags`（服务端规范聚合列，
 * 口径见 `tagWeights` 的注释——与得分用的是**同一份**标签集，展示与排序不可能漂移）。 */
export function sharedTagsOf(a: Story, b: Story): string[] {
  const aTags = new Set(tagWeights(a).keys())
  return [...tagWeights(b).keys()].filter((t) => aTags.has(t))
}

/**
 * ★ 同一公司（不同上市地）只占一个槽。
 * 取个股 story 标题里「（TICKER）」**之前**的部分、去空白后**逐字相同**才算同一家公司——
 * **刻意不做后缀归一（`股份有限公司/有限公司/集团/控股/股份`）、不做简称/子串推断**：
 * 前者对「华润集团 vs 华润股份」这类**可能是不同主体**的名字有误并风险，后者正是 -CJK 误链的形态
 * （「中国石油」⊂「中国石油化工股份」）。专题 story 返回 `null` ⇒ 永不参与归并。
 * 实测（本次）：关联列表里的重复槽 **584 个**，其中**逐字同名 562 个**（本函数吃掉）、
 * 仅"后缀归一后相同"的 **22 个**（刻意不吃，留作残量上报）。 */
function companyKeyOfStory(s: Story): string | null {
  if (s.kind !== 'stock') return null
  const t = String(s.title ?? '')
  const m = /^(.*?)（/.exec(t)
  const name = (m ? m[1] : t).replace(/\s+/g, '').trim()
  return name || null
}

export function relatedStoriesOf(story: Story, stories: Story[], max = 6): Story[] {
  const taken = new Set<string>()
  const ownKey = companyKeyOfStory(story)
  if (ownKey) taken.add(ownKey) // story 自己的公司先在座 ⇒ 其孪生上市地不再作为"相关"占槽
  const ranked = stories
    .filter((s) => s.id !== story.id)
    .map((s) => ({ s, score: relationScore(story, s) }))
    .filter((x) => x.score >= 2)
    .sort((x, y) => y.score - x.score)
  const picked: Story[] = []
  for (const x of ranked) {
    const k = companyKeyOfStory(x.s)
    if (k && taken.has(k)) continue
    if (k) taken.add(k)
    picked.push(x.s)
    if (picked.length >= max) break
  }
  return picked
}
