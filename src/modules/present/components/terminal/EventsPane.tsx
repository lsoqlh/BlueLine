/**
 * 四栏终端·第四列（660px）·依据 + 事件线：
 * PredictionFilterBar（预测 filter，选中态与第三列预测列表双向联动）+ BilibiliTimeline
 * 直接归位。filterIds = 选中预测的 evidenceEventIds（白名单）。
 * 选中预测时过滤提示行下方挂 rationale 卡片（FilterRationaleCard：标题+推理+依据数，
 *「过滤条加 rationale 卡片」）。
 * 
 * - 加载全部就地追加：默认 40 条（大库裁剪）+ 截断提示；「加载全部」用 expandStoryEvents
 * 拉 /api/story/:id/events 全量就地合并进时间线，提示行更新「已加载全部 N 条」——
 * 不再指向旧个股页 /story/（旧页不再是入口）。
 * - 4A 跨股链接：事件标题右侧小 ticker 按钮（event.tickers 里其他核心市场个股，
 * 点击切到那只股的 /terminal 视图），经 rowChips 回调注入 BilibiliTimeline 行。
 * C2：大库 40 条截断披露；C8a：events=0 空态白话文案。
 *
 * 专题过滤二次改版（否决上一版「专题自身时间线」的两个后果：
 * 预测过滤消失、动态与个股无关）——语义：专题 chip = 个股时间线的过滤器，
 * 预测过滤与专题过滤共存叠加（预测依据 ∩ 专题相交）。
 * 三信号（只对 commodity-SPOT-* 商品专题生效，见 topicIntersectionIds）：
 * a) 个股事件 id ∈ 该专题的 story_events（重叠：事件同时属于该股与该商品专题）
 * b) 事件 tickers 与专题 tickers 有交集，且命中 ticker 非本股自身（产业链关联：
 * 该股动态涉及产业链其他公司，如赣锋事件提到天齐锂业）
 * 候选 chips：只保留 commodity-SPOT-* 专题（IDX-*／MACRO-* 不再进个股第四栏，保留在
 * 终端自身视图）；逐个算精确交集、为 0 的候选不进 chips（点进去必空的不给 chip）。
 * 如实局限：候选 gate 用专题在 /api/state 的可见事件（大库裁剪 40 条）+ 个股渲染窗
 * （≤500 条）；选中后显示阶段经 /api/story/:id/events + expandStoryEvents 复用既有
 * 展开机制（不触发回传、不被 60s 轮询缩回），用展开后的完整专题事件 id 集重算——
 * 与个股 loadAll 同机制。
 * 与预测过滤的关系：专题模式下 PredictionFilterBar 照常渲染，两维叠加作用于个股
 * 时间线（各自独立清除）；「全部」chip = 只看个股自身全部动态（预测过滤单维度生效）。
 * 双过滤提示行沿用 分报模式：各自维度条数两行 + 一行交集汇总。
 * 保留项（正复核辩论）：①选中项 sticky——Top 4 重排不再静默
 * 蒸发已选专题（跌出 Top 4 保留为追加 chip，真删除才回落全量）；②空态主语用 {subj}
 * 不硬编码「该股」。 保留项（「都派」）：可发现性（brass 标题
 * + 左侧竖条 + 一次性「试试」提示）、relations.ts M×N 白烧收敛（模块级签名缓存）、
 * radiogroup 单选语义（roving tabindex 遗留，台账记）、移动端 flex-wrap 折行。 */
import { useEffect, useMemo, useState } from 'react'
import type { ForecastEvent, NewsEvent, Story } from '@/types/news'
import { storyEventsNeedFetch, useNews } from '@/modules/present/store/newsStore'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateMD } from '@/modules/present/lib/dates'
import { CleanText } from '@/modules/present/lib/cleanText'
// 推理展开入口的文案与「存量截断」判据（单一真源：lib/predictions-ui，与 OverviewPane/
// TodayPage 三处同口径——截断行不得承诺「全文」）
import { isTruncatedRationale, RATIONALE_COLLAPSE_TITLE, RATIONALE_EXPAND_TITLE, RATIONALE_EXPAND_TITLE_TRUNCATED, RATIONALE_TRUNCATED_MARK } from '@/modules/present/lib/predictions-ui'
import { relatedStoriesOf } from '@/modules/present/lib/relations'
import { storyKindOf } from '../../../../../server/modules/process/stock-topics.mjs'
import BilibiliTimeline from '@/modules/present/components/BilibiliTimeline'
import PredictionFilterBar, { PRED_KEY } from '@/modules/present/components/PredictionFilterBar'
import { stockCategoryOf, stockNameOf } from './terminalData'

/** 一次性「试试」提示已见标记（可发现性）：全站只提示一次，点任一 chip 视同已。
 * 键名沿用站内 blueline.* 约定（api.ts/auth.ts 同款）。 */
const TOPIC_HINT_KEY = 'blueline.topicPaneHint'

/** FNV-1a 32 位哈希：事件 id 集合的紧凑指纹。缓存签名里不放全量 id 列表（个股可达
 * 数百条），但精确交集 gate 依赖「事件集合」而非首尾——首尾 id 相同的集合中间变化
 * （合并/重排）会让旧签名漏判，故用全集合指纹替代首尾 id。碰撞概率可忽略
 * （仅影响一次缓存命中，最坏是漏用缓存重算一轮）。 */
function fnv1a(ids: string[]): number {
  let h = 0x811c9dc5
  for (const id of ids) {
    for (let i = 0; i < id.length; i++) {
      h ^= id.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
  }
  return h >>> 0
}

/** relations.ts 调用侧缓存（M×N 白烧收敛）。relatedStoriesOf 对候选专题逐对算
 * relationScore，60s 轮询/任何 story 变化都会换 stories 数组身份 → 每轮重算全量。
 * 这里按「输入签名」缓存：个股 + 各候选专题的 id/事件数/事件 id 集指纹/tickers/
 * 坐标/tags，签名不变直接复用上次结果。计算逻辑不动 relations.ts（任务硬边界），
 * 只收敛调用侧开销。 */
let relatedTopicsCache: { sig: string; result: Story[] } | null = null

const storySig = (s: Story) =>
  `${s.id}|${s.events?.length ?? 0}|${fnv1a((s.events ?? []).map((e) => e.id))}|${(s.tickers ?? []).join('~')}|${s.location?.lat ?? ''}~${s.location?.lon ?? ''}|${(s.tags ?? []).join('~')}`

function cachedRelatedTopics(stock: Story, topics: Story[]): Story[] {
  const sig = `${storySig(stock)}#${topics.map(storySig).join(',')}`
  if (relatedTopicsCache && relatedTopicsCache.sig === sig) return relatedTopicsCache.result
  const result = relatedStoriesOf(stock, topics, 4) // max 4：零交集候选在下方精确交集 gate 剔除
  relatedTopicsCache = { sig, result }
  return result
}

/** 精确交集判定：个股事件命中商品专题的两条信号
 * a) 事件 id ∈ 专题事件 id 集（story_events 重叠——事件同时属于该股与该商品专题）
 * b) 事件 tickers 与专题 tickers 有交集，且命中 ticker 非本股自身（产业链关联：
 * 该股动态涉及产业链其他公司，如赣锋事件提到天齐锂业；排除自身避免「事件只
 * 提本股、专题 tickers 恰好含本股」误判成相交）
 * 返回命中事件 id 集合。调用方决定传「可见事件」还是「展开后完整事件」：
 * - 候选 gate（筛选阶段）：传专题在 /api/state 的可见 40 条（大库裁剪）——如实局限，
 * 隐藏部分若有相交会被低估（点进去必空的剔除规则可能过杀，但不会误给必空 chip 反向
 * 是安全的：选中的专题显示阶段拉全量后重算）
 * - 显示阶段：传展开后的完整专题事件 id 集（选中即 /api/story/:id/events +
 * expandStoryEvents；未截断的专题 events 本就是全量） */
function topicIntersectionIds(events: NewsEvent[], topic: Story, ownTickers: Set<string>): Set<string> {
  const topicEventIds = new Set(topic.events.map((e) => e.id))
  const topicTickers = new Set(topic.tickers ?? [])
  const ids = new Set<string>()
  for (const e of events) {
    if (topicEventIds.has(e.id)) {
      ids.add(e.id)
      continue
    }
    if ((e.tickers ?? []).some((tk) => !ownTickers.has(tk) && topicTickers.has(tk))) ids.add(e.id)
  }
  return ids
}

/** 过滤条 rationale 卡片（「过滤条加 rationale 卡片」）：
 * 选中预测过滤时挂在提示行下方，只含标题 + 推理 + 依据数三样（不加其他标注）。
 * 「推理」一词与 OverviewPane RationalePreview 同口径（brass 标签 + ink2 正文），
 * 展开/收起交互同款（line-clamp-3 可点击展开全文）。rationale 为空不渲染。
 *推理经 CleanText 渲染——内部 id（srv-stock-* 等存量泄漏）
 * 原位转为「相关事件」锚点（与 ForecastLedger/StoryPage 同防线）。
 * key 用 PRED_KEY 换预测时重置展开态，避免展开状态错挂到下一条预测。 */
function FilterRationaleCard({ pred }: { pred: ForecastEvent }) {
  const [open, setOpen] = useState(false)
  const truncated = isTruncatedRationale(pred.rationale)
  const evidenceCount = pred.evidenceEventIds?.length ?? 0
  return (
    <div className="mb-2 border border-brass/50 bg-paper2/60">
      <div className="flex items-baseline gap-2 border-b border-rule px-2.5 py-1.5">
        <p className="min-w-0 flex-1 truncate text-[12px] font-semibold leading-4 text-ink" title={pred.title}>
          {pred.title}
        </p>
        {/* 标题行同加生成日（克制：只加生成日小字，不重复挂预计发生日） */}
        {pred.created && (
          <span className="shrink-0 text-[11px] font-normal text-ink2">生成 {fmtDateMD(pred.created)}</span>
        )}
      </div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        // 存量截断行不承诺「全文」（判据/误判取舍见 lib/predictions-ui.isTruncatedRationale）；
        // 展开态尾注同一句，点开即可核验
        title={open ? RATIONALE_COLLAPSE_TITLE : (truncated ? RATIONALE_EXPAND_TITLE_TRUNCATED : RATIONALE_EXPAND_TITLE)}
        className="block w-full px-2.5 pb-1 pt-1.5 text-left"
      >
        <p className={cn('text-[11px] leading-4 text-ink2', !open && 'line-clamp-3')}>
          <span className="font-semibold text-brass">判断依据：</span>
          <CleanText text={pred.rationale} />
          {open && truncated && <span className="text-ink2">{RATIONALE_TRUNCATED_MARK}</span>}
        </p>
      </button>
      {evidenceCount > 0 && (
        <p className="px-2.5 pb-1.5 text-[11px] leading-4 text-ink2">依据 {evidenceCount} 条动态</p>
      )}
    </div>
  )
}

export default function EventsPane({
  story, freshIds, selectedPredKey, onSelectPred, onTickerClick, kindLabel,
}: {
  story: Story
  freshIds: Set<string>
  /** 当前选中预测键（PRED_KEY），null = 未过滤。与第三列预测列表共享同一状态。 */
  selectedPredKey: string | null
  onSelectPred: (key: string) => void
  /** 4A：跨股 ticker 点击 → 切到那只股的 /terminal 视图 */
  onTickerClick: (ticker: string) => void
  /** 主语词（商品列复用）：默认「该股」，商品列传「该品种」——空态文案不写死个股。 */
  kindLabel?: string
}) {
  const subj = kindLabel ?? '该股'
  const { stories, expandStoryEvents, ensureStoryEvents, storyEventsPhase } = useNews()
  const pendingPreds = useMemo(
    () => (story.forecast?.events ?? []).filter((e) => !e.verdict),
    [story.forecast],
  )
  const selectedPred = selectedPredKey
    ? pendingPreds.find((e) => PRED_KEY(e.date, e.title) === selectedPredKey)
    : undefined
  const filterIds = useMemo(
    () => (selectedPred && (selectedPred.evidenceEventIds?.length ?? 0) > 0
      ? new Set(selectedPred.evidenceEventIds)
      : null),
    [selectedPred],
  )
  // 渲染上限（商品列 978 条 DOM 炸弹防线）：时间线最多渲染 MAX_RENDER_EVENTS 条
  // （取最近端，时间线语义=最新优先），超限给提示行。全量数据仍在，只是 DOM 有顶；
  // 专题过滤与预测依据计数也全部在 displayStory 这个「渲染窗」上算，与时间线
  // 实际渲染同源（BilibiliTimeline 收到的就是 displayStory 派生的故事）。
  const MAX_RENDER_EVENTS = 500
  const displayStory = useMemo(() => {
    if (story.events.length <= MAX_RENDER_EVENTS) return story
    const sorted = [...story.events].sort((a, b) => +new Date(b.date) - +new Date(a.date))
    return { ...story, events: sorted.slice(0, MAX_RENDER_EVENTS) }
  }, [story])

  // ── 专题过滤（二次改版：chip = 个股时间线过滤器，语义见文件头）──
  // 选中态为 EventsPane 本地 state（不影响第三列）；切股重置（story.id 变化）。
  const [topicStoryId, setTopicStoryId] = useState<string | null>(null)
  useEffect(() => { setTopicStoryId(null) }, [story.id])
  // 一次性「试试」提示（可发现性）：localStorage 记已。点选任一 chip 也视同已
  const [topicHintSeen, setTopicHintSeen] = useState(() => {
    try { return localStorage.getItem(TOPIC_HINT_KEY) === '1' } catch { return true }
  })
  const dismissTopicHint = () => {
    try { localStorage.setItem(TOPIC_HINT_KEY, '1') } catch { /* 隐私模式等非致命 */ }
    setTopicHintSeen(true)
  }
  // 候选 = commodity-SPOT-* 商品专题（IDX-*／MACRO-* 大盘/宏观不再进
  // 个股第四栏，保留在终端自身视图；个股不是 topic 天然排除自己）。「先取候选再过滤
  // 只剩商品专题」与「先收窄输入再取 Top 4」等价——relationScore 逐对独立，输入收窄
  // 不改变剩余候选的相对得分与门槛——后者 M×N 白烧更少，故在调用侧收窄输入。
  // 旧 的标签交集前置过滤随标签口径一并废除（标签粗颗粒是上一版错乱根因）
  // 新的候选 gate 是精确交集条数（见 topicMatches）。
  const relatedTopics = useMemo(
    () => (storyKindOf(story) === 'stock'
      ? cachedRelatedTopics(
          story,
          stories.filter((s) =>
            storyKindOf(s) !== 'stock' && s.id.startsWith('commodity-SPOT-'),
          ),
        )
      : []),
    [story, stories],
  )
  // 候选 gate：逐个候选算精确交集条数，为 0 的候选不进 chips（点进去必空的不给 chip）。
  // 如实局限：筛选阶段用专题可见事件（/api/state 40 条裁剪）与个股渲染窗（≤500 条）
  // 的 id 集——隐藏部分若有相交会被低估（可能漏 chip），选中后的显示阶段拉全量重算
  // （见 topicFilteredIds）。个股 load-all 展开后渲染窗变宽 → 交集可能变多 → chips
  // 集合可能变化（行为合理：数据更多、交集更全）。
  const topicMatches = useMemo(() => {
    const own = new Set(story.tickers ?? [])
    const res = new Map<string, number>()
    for (const t of relatedTopics) {
      res.set(t.id, topicIntersectionIds(displayStory.events, t, own).size)
    }
    return res
  }, [relatedTopics, displayStory, story.tickers])
  // 选中项 sticky：60s 轮询/后台 sweep 使分数重排后，已选专题若跌出
  // Top 4 仍保留为追加 chip（不静默蒸发选中态/提示行/过滤）；选中专题从 stories
  // 消失（真删除）才回落全量。sticky 复挂不受精确交集 gate 约束——保留用户选中态
  // 优先；若其交集已为空，空态文案如实呈现（「暂无相交动态」+ ✕ 可退）。
  const chipTopics = useMemo(() => {
    const visible = relatedTopics.filter((t) => (topicMatches.get(t.id) ?? 0) > 0)
    if (!topicStoryId || visible.some((t) => t.id === topicStoryId)) return visible
    const sel = stories.find((s) =>
      s.id === topicStoryId && storyKindOf(s) !== 'stock' && s.id.startsWith('commodity-SPOT-'))
    return sel ? [...visible, sel] : visible
  }, [topicStoryId, relatedTopics, topicMatches, stories])
  // 选中专题（sweep 后 stories 变化导致选中 id 消失时视同未选中，不留悬挂选中态——
  // activeTopic 判空之外同步清除 topicStoryId，否则专题删后复活时选中态
  // 静默复挂；合并/轮询不会删 story，本 effect 只在真删除时触发）
  useEffect(() => {
    if (topicStoryId && !stories.some((s) => s.id === topicStoryId)) setTopicStoryId(null)
  }, [topicStoryId, stories])
  const activeTopic = topicStoryId ? chipTopics.find((s) => s.id === topicStoryId) ?? null : null
  // ── 显示阶段的专题过滤数据源 ────────────────────────────────────────────────
  // 时间线源 = store 里该专题的最新 story（expandStoryEvents 后带全量 events；
  // chipTopics 里的对象可能是缓存快照，events 可能还是裁剪态，故以 stories 为准）。
  const topicSource = useMemo(
    () => (activeTopic ? (stories.find((s) => s.id === activeTopic.id) ?? activeTopic) : null),
    [activeTopic, stories],
  )
  // 专题全量展开（大库防线）：eventsTruncated（/api/state 40 条裁剪）时经
  // /api/story/:id/events 拉全量并 expandStoryEvents 本地展开——与个股 loadAll 同机制
  // （不触发回传、不被 60s 轮询缩回）。attempted 按选中会话记（切回「全部」再选同专题
  // 会重试；拉取失败不无限重试）。失败降级：继续用裁剪后的可见事件算相交 + 提示行
  // 如实标注。展开后 topicSource.events 变全量 → 下方 topicFilteredIds 重算（交集
  // 可能变多），显示阶段的口径即「完整 story_events 重叠」。
  const [topicExpandedId, setTopicExpandedId] = useState<string | null>(null)
  useEffect(() => { if (!topicStoryId) setTopicExpandedId(null) }, [topicStoryId])
  useEffect(() => {
    if (!topicSource || !topicSource.eventsTruncated || topicExpandedId === topicSource.id) return
    let cancelled = false
    fetch(`/api/story/${encodeURIComponent(topicSource.id)}/events`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { events?: NewsEvent[] } | null) => {
        if (cancelled || !d || !Array.isArray(d.events) || d.events.length === 0) return
        expandStoryEvents(topicSource.id, d.events)
      })
      .catch(() => { /* 降级：按可见事件算相交，提示行如实标注 */ })
      .finally(() => {
        if (!cancelled) setTopicExpandedId(topicSource.id)
      })
    return () => { cancelled = true }
  }, [topicSource, topicExpandedId, expandStoryEvents])
  // 加载中 = 已选中且仍截断且本次选中会话尚未尝试展开（纯派生，切专题无悬挂态）
  const topicExpanding = Boolean(topicSource && topicSource.eventsTruncated && topicExpandedId !== topicSource.id)
  // 显示阶段的精确相交 id 集（个股渲染窗 × 展开后的专题事件 id 集）：作用对象 =
  // displayStory（≤500 渲染窗，与预测依据同一窗口口径）；预测过滤在此基础上再叠加。
  const topicFilteredIds = useMemo(() => {
    if (!topicSource) return null
    const own = new Set(story.tickers ?? [])
    return topicIntersectionIds(displayStory.events, topicSource, own)
  }, [topicSource, displayStory, story.tickers])
  // 最终时间线事件：专题相交 ∩ 预测依据（两维叠加）。无专题过滤时
  // 返回 null——时间线走既有路径（filterIds 传给 BilibiliTimeline 内部过滤）。
  const finalEvents = useMemo(() => {
    if (!topicFilteredIds) return null
    let evs = displayStory.events.filter((e) => topicFilteredIds.has(e.id))
    if (filterIds) evs = evs.filter((e) => filterIds.has(e.id))
    return evs
  }, [topicFilteredIds, displayStory, filterIds])
  // 预测依据落在当前渲染窗内的实际可见条数（计数对齐：证据在 40 裁剪/500 渲染
  // 窗之外时「依据 N 条」与时间线头对不上——提示行分报「依据 N 条，当前显示 M 条」；
  // 专题模式下实际显示条数由双过滤交集汇总行报，本行不再重复）
  const visibleEvidenceCount = useMemo(
    () => (filterIds ? displayStory.events.reduce((n, e) => n + (filterIds.has(e.id) ? 1 : 0), 0) : 0),
    [filterIds, displayStory],
  )

  // 加载全部（就地追加，不进旧个股页）：expandStoryEvents 本地展开全量，不触发回传、
  // 不被 60s 轮询缩回（大库防线同款机制）。专题模式下同样可用（时间线始终是
  // 个股自身动态被过滤，个股截断窗口越宽相交越全）。
  const [loadingAll, setLoadingAll] = useState(false)
  const [loadedAll, setLoadedAll] = useState(false)
  useEffect(() => { setLoadedAll(false) }, [story.id])
  // ★ -b：取数走 store 的统一入口（与专题侧同一份去重/失败外显语义；原实现自带一份 fetch）。
  const loadAll = async () => {
    if (loadingAll || loadedAll) return
    setLoadingAll(true)
    try {
      await ensureStoryEvents(story.id, { force: true })
      setLoadedAll(true)
    } finally { setLoadingAll(false) }
  }

  // ★ -b：列表不再下发事件 ⇒ **进入该面板即自动补全**该 story 的完整时间线（原为"超 40 条给按钮"）。
  // ★★ -b 回归修复：判据从"未加载"（`eventsTruncated && events.length === 0`）
  // 换成 **`storyEventsNeedFetch(story)`** =「**服务端确认的计数增长**：`eventTotal > 本地有效条数`」
  // （单一真源在 `newsStore.tsx`；本面板不另写条件）。
  // 病灶：展开过一次后 `applyEventOverrides` 把该 story 归一切成 `eventsTruncated: false` ⇒ 旧判据
  // 恒假 ⇒ **本面板的时间线停在展开那一刻**（轮询带来的更大 `eventTotal` 只重渲不重取）。
  // 新判据覆盖两档：① 一条都没加载（`eventTotal > 0`）② 已加载但服务端又长了 ⇒ 重取走既有
  // `ensureStoryEvents`（store 内按 id 去重 + 在飞去重 + 覆盖表贴回；**无增长时零请求**）。
  // ⚠ 反向臂（不丢本地未保存编辑）在 store 内部：见 `storyHasUnsavedLocalChanges`。
  useEffect(() => {
    if (storyEventsNeedFetch(story)) void ensureStoryEvents(story.id)
  }, [story.id, story.eventsTruncated, story.events.length, story.eventTotal, story, ensureStoryEvents])

  /** 4A：事件标题右侧跨股 chip——event.tickers 里其他核心市场 ticker（排除本股）。
 * 无跨股链接返回空数组（行不渲染任何 chip）。
 *
 * 实测 （A-4）：**同一家公司的另一上市地**（A/H 双重上市）不是
 * 「其他个股」——601318.SS 页 13 条动态全标 `2318.HK`（中国平安的 H 股），读者按 A 股
 * 代码找不到自己，而那条 chip 点进去是同一批动态的另一上市地页面。判据用现成的故事名
 * （stockNameOf：标题去「（TICKER）个股动态」后缀）：名字相同即同一家公司（2318.HK 与
 * 601318.SS 都是「中国平安」）。**宁可漏杀不可错杀**——取不到名字（实体未 track）时
 * 照旧渲染，绝不猜；名字确实不同的同名实体（如 0883.HK「中海油」/ 600938.SS「中国海油」）
 * 不在此判据内（属实体命名归并，数据侧另单）。 */
  const rowChips = useMemo(() => {
    const own = story.tickers?.[0]
    // 公司名反查表：**只收个股 story**（专题 story 的 tickers 是「涉及的公司」，
    // 拿它的标题当公司名会把同一家公司在别的专题下的定位串进来）；名 = ticker 的
    // （标题没带「（TICKER）个股动态」后缀）视为无名，不参与判据。
    const ownName0 = stockNameOf(story)
    const ownName = own && ownName0 && ownName0 !== own ? ownName0 : ''
    const nameByTicker = new Map<string, string>()
    for (const s of stories) {
      if (s.kind !== 'stock') continue
      const t = s.tickers?.[0]
      if (!t) continue
      const n = stockNameOf(s)
      if (n && n !== t) nameByTicker.set(t.toUpperCase(), n)
    }
    return (ev: NewsEvent) => (ev.tickers ?? []).filter((t) => {
      if (t === own || stockCategoryOf(t) == null) return false
      const name = nameByTicker.get(t.toUpperCase())
      return !(ownName && name && name === ownName)
    })
  }, [story, stories])

  return (
    /* px-3 pt-3 pb-4：滚动链——滚动区底留白 16px（页签栏上方），
 末条事件不被底部 tab 遮挡；py-3 改 pt-3 pb-4 保持顶部间距不变 */
    <section aria-label="依据与事件线" className="min-h-0 flex-1 overflow-y-auto bg-paper px-3 pt-3 pb-4">
      {/* 大库截断披露 + 加载全部（就地追加；不再指向旧个股页）。专题过滤模式下同样
 生效——时间线始终是「个股自身动态被过滤」，截断窗口外若还有相交动态，
 需先加载全部才能看到（与预测依据同口径）。 */}
      {(story.eventsTruncated || loadedAll) && (
        <div className="mb-2 flex items-start gap-2 rounded-none border border-rule bg-paper2/40 px-2.5 py-1.5">
          <p className="min-w-0 flex-1 text-[11px] leading-4 text-ink2">
            {loadedAll
              ? `已加载全部 ${story.events.length} 条`
              : story.events.length === 0
                ? `${subj}共 ${story.eventTotal ?? '若干'} 条动态，正在加载完整时间线…`
                : `当前只显示最近 ${story.events.length} 条动态（${subj}共 ${story.eventTotal ?? '更多'} 条）· 预测依据或专题相交若在更早的动态里，这里可能看不到`}
          </p>
          {!loadedAll && (
            <button
              type="button"
              disabled={loadingAll}
              onClick={() => void loadAll()}
              className="shrink-0 rounded-none border border-blue/50 bg-blue/5 px-2 py-0.5 text-[11px] text-blue transition hover:bg-blue/10 disabled:cursor-not-allowed disabled:opacity-60"
              title={`加载完整 ${story.eventTotal ?? ''} 条时间线（就地追加）`}
            >
              {loadingAll ? '加载中…' : '加载全部'}
            </button>
          )}
        </div>
      )}
      {/* 渲染上限提示（只在真正超限时出现；专题过滤也在此渲染窗上算） */}
      {story.events.length > MAX_RENDER_EVENTS && (
        <p className="mb-2 rounded-none border border-rule bg-paper2/40 px-2.5 py-1.5 text-[11px] leading-4 text-ink2">
          时间线较长（共 {story.events.length} 条），此处只渲染最近 {MAX_RENDER_EVENTS} 条。
        </p>
      )}
      {/* 预测过滤条两种模式都渲染（专题过滤不再吞掉预测过滤）：
 选中预测后 filterIds 与专题相交叠加（先专题后依据，见 finalEvents）。 */}
      {pendingPreds.length > 0 && (
        <PredictionFilterBar
          key={story.id}
          story={story}
          selectedKey={selectedPredKey}
          onSelect={(key) => onSelectPred(key ?? '')}
        />
      )}
      {/* 专题视角 chips 行（二次改版）：个股页显示、商品页（kind='topic'）
 不渲染；候选只留 commodity-SPOT-* 且精确交集 >0，无可用专题整行不渲染。
 可发现性：标题 brass 加粗 + 容器左侧 brass 2px 竖条与预测条区分（同
 容器、不喧宾夺主）；说明句动作化；一次性「试试」提示。
 选中态与预测条同口径（实测：不用 bg-brass/20，纯 paper 底 +
 brass 边框 + brass 加粗文字 ≥4.9:1）。chips 组 role="radiogroup" +
 各 chip role="radio"/aria-checked（单选语义，替代 aria-pressed；
 roving tabindex/方向键键盘模式为遗留，台账记）。 */}
      {chipTopics.length > 0 && (
        <div className="mb-3 rounded-none border border-rule border-l-2 border-l-brass bg-paper2/60 px-3 py-2.5">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-[11px] font-bold tracking-wider text-brass">专题视角</span>
            <span className="text-[11px] text-ink">点选商品专题，只看{subj}与该专题相交的动态</span>
          </div>
          {!topicHintSeen && (
            <p className="mt-1.5 flex items-start gap-2 rounded-none border border-brass/50 bg-paper px-2 py-1 text-[11px] leading-4 text-ink">
              <span className="min-w-0 flex-1">试试：点选一个商品专题，时间线过滤为该股与该专题相交的动态</span>
              <button
                type="button"
                onClick={dismissTopicHint}
                aria-label="关闭专题视角提示"
                title="关闭提示"
                className="shrink-0 -mr-1 p-2 font-semibold text-brass"
              >
                ✕
              </button>
            </p>
          )}
          <div role="radiogroup" aria-label="按商品专题过滤时间线" className="mt-2 flex flex-wrap gap-1.5">
            <button
              type="button"
              role="radio"
              aria-checked={!activeTopic}
              onClick={() => { dismissTopicHint(); setTopicStoryId(null) }}
              title={`显示${subj}全部动态（清除专题过滤）`}
              className={cn(
                'inline-flex items-center rounded-md border px-2 py-1 text-[12px] transition',
                !activeTopic
                  ? 'border-brass bg-paper font-semibold text-brass'
                  : 'border-rule bg-paper/50 text-ink hover:border-ink2',
              )}
            >
              全部
            </button>
            {chipTopics.map((t) => {
              const sel = t.id === activeTopic?.id
              const matchCount = topicMatches.get(t.id) ?? 0
              return (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={sel}
                  onClick={() => { dismissTopicHint(); setTopicStoryId(sel ? null : t.id) }}
                  title={`${t.title}：相交 ${matchCount} 条动态`}
                  className={cn(
                    'inline-flex max-w-[220px] items-center rounded-md border px-2 py-1 text-left text-[12px] transition',
                    sel
                      ? 'border-brass bg-paper font-semibold text-brass'
                      : 'border-rule bg-paper/50 text-ink hover:border-ink2',
                  )}
                >
                  <span className="min-w-0 truncate">{t.title}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
      {/* 预测过滤提示行：一行小字 + 点击取消（整行可点，与 StoryPage TimelineSection
 同款口径）；下方挂选中预测的 rationale 卡片（标题 + 推理 + 依据数）。
 专题模式下照常渲染（两维独立清除：本行只清预测过滤，专题过滤保留）。 */}
      {filterIds && selectedPred && (
        <>
          <button
            type="button"
            onClick={() => onSelectPred('')}
            title="点击取消过滤，恢复全量时间线"
            className="mb-2 flex w-full items-center gap-2 rounded-none border border-brass/50 bg-paper2/60 px-2.5 py-1.5 text-left text-[11px] text-ink transition hover:border-brass"
          >
            <span className="min-w-0 truncate">
              已过滤：只看预测「{selectedPred.title}」的依据动态（依据 {filterIds.size} 条
              {!topicFilteredIds && visibleEvidenceCount < filterIds.size ? `，当前显示 ${visibleEvidenceCount} 条` : ''}）
            </span>
            <span className="ml-auto shrink-0 font-semibold text-brass">✕ 取消</span>
          </button>
          {selectedPred.rationale && (
            <FilterRationaleCard
              key={PRED_KEY(selectedPred.date, selectedPred.title)}
              pred={selectedPred}
            />
          )}
        </>
      )}
      {/* 专题过滤提示行（N = 过滤条数）。加载中/失败如实标注：
 展开前按可见事件算、展开后自动重算（交集变宽）。本行只清专题过滤。 */}
      {topicFilteredIds && activeTopic && topicSource && (
        <button
          type="button"
          onClick={() => setTopicStoryId(null)}
          title="点击取消专题过滤，恢复个股全部动态（或点「全部」chip）"
          className="mb-2 flex w-full items-center gap-2 rounded-none border border-brass/50 bg-paper2/60 px-2.5 py-1.5 text-left text-[11px] text-ink transition hover:border-brass"
        >
          <span
            className="min-w-0 truncate"
            title={`专题「${activeTopic.title}」相交 ${topicFilteredIds.size} 条动态${topicExpanding ? '（正在加载专题完整时间线，加载后重算）' : ''}${!topicExpanding && topicSource.eventsTruncated ? `（按已加载的 ${topicSource.events.length} 条专题动态计算；完整时间线共 ${topicSource.eventTotal ?? '更多'} 条，加载失败）` : ''}`}
          >
            专题「{activeTopic.title}」相交 {topicFilteredIds.size} 条动态
            {topicExpanding ? '；正在加载专题完整时间线…' : ''}
            {!topicExpanding && topicSource.eventsTruncated
              ? `；按已加载的 ${topicSource.events.length} 条专题动态计算（完整时间线加载失败）`
              : ''}
          </span>
          <span className="ml-auto shrink-0 font-semibold text-brass">✕ 取消</span>
        </button>
      )}
      {/* 双过滤叠加时的交集汇总行（分报模式沿用：两行各报各自维度条数，
 本行一行给叠加后的实际显示条数） */}
      {filterIds && selectedPred && topicFilteredIds && activeTopic && (
        <p className="mb-2 rounded-none border border-ink2/40 bg-paper2/40 px-2.5 py-1 text-[11px] leading-4 text-ink2">
          两维叠加：当前时间线显示交集 {finalEvents?.length ?? 0} 条
        </p>
      )}
      {/* 时间线 / 空态。C8a：events=0 空态（BilibiliTimeline 对 0 事件返回 null，这里
 补占位。诚实标注核对 B24：只留「暂无事件」骨架词，删「AI 扫描
 补齐」解释句）。专题过滤空态（白话文案，ink2）；双过滤叠加
 空态与旧口径一致。 */}
      {story.events.length === 0 && story.eventsTruncated ? (
        /* ★ -b：列表形态不下发事件 ⇒ "本地 0 条"是**未加载**，不是"没有事件"。
 与真没有（eventTotal === 0）分开：判据只用服务端下发的 eventsTruncated/eventTotal。 */
        <p role="status" className="rounded-none border border-rule bg-paper/70 px-4 py-8 text-center text-[12px] text-ink2">
          {storyEventsPhase[story.id] === 'error'
            ? `完整时间线加载失败（${subj}共 ${story.eventTotal ?? '若干'} 条）· 点上方「加载全部」重试`
            : `正在加载${subj}的完整时间线（共 ${story.eventTotal ?? '若干'} 条）…`}
        </p>
      ) : story.events.length === 0 ? (
        <p className="rounded-none border border-rule bg-paper/70 px-4 py-8 text-center text-[12px] text-ink2">
          {subj}暂无事件
        </p>
      ) : topicFilteredIds && activeTopic ? (
        topicFilteredIds.size === 0 ? (
          /* 专题相交空态：个股渲染窗内两信号都不命中（候选 gate 阶段本已剔除
 零交集候选；sticky 复挂或 load-all 收缩后可能出现此态，如实呈现） */
          <p className="rounded-none border border-rule bg-paper/70 px-4 py-8 text-center text-[12px] text-ink2">
            {subj}暂无与「{activeTopic.title}」相关的动态
          </p>
        ) : finalEvents && finalEvents.length === 0 ? (
          /* 双过滤叠加空态：专题与该股有交集，但均不在选中预测的依据里 */
          <p className="rounded-none border border-rule bg-paper/70 px-4 py-8 text-center text-[12px] text-ink2">
            预测「{selectedPred?.title ?? ''}」的依据与专题「{activeTopic.title}」没有交集的动态——可清除任一筛选
          </p>
        ) : (
          <BilibiliTimeline
            story={{ ...displayStory, events: finalEvents ?? [] }}
            freshIds={freshIds}
            activeTags={[]}
            onTagClick={() => {}}
            onTickerClick={onTickerClick}
            rowChips={rowChips}
            filterIds={null}
          />
        )
      ) : (
        <BilibiliTimeline
          story={displayStory}
          freshIds={freshIds}
          activeTags={[]}
          onTagClick={() => {}}
          onTickerClick={onTickerClick}
          rowChips={rowChips}
          filterIds={filterIds}
        />
      )}
    </section>
  )
}
