/**
 * 全站预测展示口径唯一源（收拢自 WatchForecast.tsx，组件壳已停用）：
 * extractPending / CONF_LABEL / CONF_COLOR / heroConfidence / dueLabel /
 * dueCountdownLabel / generationSlice。
 * heroValueScore / pickHero（hero 置顶槽双门槛口径）已于 删除——零消费者
 * 孤儿（观察-3 走向②，git 历史可查）；heroConfidence 保留（EventPage 消费）。
 * 「今日」页：PendingItem 依 重建比较器（src/modules/present/lib/feed.ts）之需
 * 重新携带 valueTotal/evidenceEventIds（原 hero 置顶槽字段随函数删除——新消费者≠复活死函数）。
 * 消费方：四栏终端概览（OverviewPane）、商品面板（CommodityPane）、
 * 事件详情页关联预测（EventPage）。纯函数、零 React 依赖；口径变更只改这里。
 */
import { forecastHistory } from '@/modules/present/lib/signals'
import type { EventStorySummary, NewsEvent, StoryForecast } from '@/types/news'
import { todayLocal } from '@/modules/present/lib/utils'

/** extractPending 消费的最小专题形状（事件详情页的 EventStorySummary 也满足）。 */
export interface ForecastSource {
  id: string
  title: string
  kind?: 'topic' | 'stock'
  tickers?: string[]
  forecast?: StoryForecast | null
}

export interface PendingItem {
  story: ForecastSource
  kind: 'event'
  at: string
  text: string
  confidence?: 'high' | 'medium' | 'low'
  /** 推测依据（LLM 生成的 rationale） */
  rationale?: string
  /** 可验证 rubric：验证来源 / 证伪条件 */
  resolutionSource?: string
  falsification?: string
  /** 事件预测生成时分类：date_sensitive（硬日期）| date_insensitive（观察期） */
  sensitivity?: 'date_sensitive' | 'date_insensitive'
  /** 该预测关联的可投资股票代码（事件预测自带 tickers） */
  tickers?: string[]
  /** 总价值 = 时间 + 内容（生成时锁定，0-6）。≥6 进价值池（feed 页排序口径）。
 * 随 heroValueScore 删除、同日 「今日」页引入新消费者——值随
 * extractPending 同源流出（与 types/news.ts 服务端契约同名同型），展示层不另读。 */
  valueTotal?: number
  /** 支撑本预测的时间线事件 id 并集（生成时 1-6 条，旧预测缺失）：今日页行级
 * 「预测依据」徽章/段内置顶证据集口径源（与事件线同口径）。 */
  evidenceEventIds?: string[]
  /** 预测类型：calendar=已宣布的日历事实（零信息量，服务端价值门已否决写入）；
 * result=结果预测 */
  predType?: 'calendar' | 'result'
}

/** 从一组专题里提取待验证事件预测。
 * 事件条目按置信度（high→medium→low）再按日期排序。
 * 口径与 signals.recordOf / ForecastLedger.collectSeals 一致：待验证 =
 * events + graded（无 verdict）。 */
export function extractPending(list: ForecastSource[]): PendingItem[] {
  const out: PendingItem[] = []
  for (const story of list) {
    if (!story.forecast) continue
    for (const e of forecastHistory(story.forecast)) {
      if (e.verdict) continue
      out.push({
        story, kind: 'event', at: e.date, text: e.title, confidence: e.confidence,
        rationale: e.rationale, resolutionSource: e.resolutionSource, falsification: e.falsification,
        sensitivity: e.dateSensitivity ?? 'date_sensitive', tickers: e.tickers ?? [],
        valueTotal: e.valueTotal, evidenceEventIds: e.evidenceEventIds ?? [], predType: e.predType,
      })
    }
  }
  // 事件预测按置信度 high→medium→low，再按日期。
  const confRank = { high: 0, medium: 1, low: 2 } as const
  return out.sort((a, b) => {
    const ac = confRank[a.confidence ?? 'low']
    const bc = confRank[b.confidence ?? 'low']
    if (ac !== bc) return ac - bc
    return a.at.localeCompare(b.at)
  })
}

/** Keep the event's primary topic for navigation even when another topic supplies the predictions. */
export function eventForecastTopics(stories: EventStorySummary[]) {
  const topics = stories.filter(story => story.kind === 'topic')
  if (!topics.length) return null
  const groups = topics.map(story => ({ story, pending: extractPending([story]) }))
  const primary = groups.find(group => group.story.isPrimary) ?? groups[0]
  const promoted = primary.pending.length === 0
    ? groups.find(group => group.story.id !== primary.story.id && group.pending.length > 0)
    : undefined
  const display = promoted ?? primary
  return {
    topics,
    primary: primary.story,
    otherTopics: topics.filter(story => story.id !== primary.story.id),
    display: display.story,
    displayPending: display.pending,
    promoted: Boolean(promoted),
    hasPending: groups.some(group => group.pending.length > 0),
    rest: groups.filter(group => group.story.id !== display.story.id && group.pending.length > 0),
  }
}

/** 模型把握徽章：纸墨记录语义色——模型把握较高=黄铜、模型把握一般=墨、模型把握较低=淡墨。
 * 只表达模型自评的把握档位，不是概率、命中率或投资建议。 */
export const CONF_LABEL: Record<'high' | 'medium' | 'low', string> = { high: '模型把握较高', medium: '模型把握一般', low: '模型把握较低' }
export const CONF_COLOR: Record<'high' | 'medium' | 'low', string> = {
  high: 'border-brass text-brass',
  medium: 'border-ink text-ink',
  low: 'border-rule text-ink2',
}

/** 模型把握徽章悬停说明（去伪量化）：模型把握是**模型自评**，不是概率或胜率；
 * 页面不显示概率百分数，读者不该把「模型把握较高」读成「高胜率」。今日页 hero 与列表徽章共用。
 * 用 title 承载解释（不占可见文字），可见面只留「模型把握较高/一般/较低」三档。 */
export const CONF_TITLE_NOTE = '模型把握为模型自评，不是概率或胜率'

/** 置信档（事件预测无自评置信时按 low）。 */
export function heroConfidence(p: PendingItem): 'high' | 'medium' | 'low' {
  return p.confidence ?? 'low'
}

/** 期限验证规则：事件预测两种到期语义的一句话口径。
 * 消费位 = 预测卡的日期/「持续观察」徽标 title + 待验证列表脚注（触屏等价 = 脚注常驻可见）。
 * 与记录「日期敏感/持续观察」子账、服务端验证选题（date_sensitivity）同口径。 */
export const DUE_RULE_NOTE = '有具体期限→到期按期限验证；持续观察→无固定日期不验证（持续复核）'

/** 事件预测期限徽标 title（有期限 / 持续观察两态；含「9月14日前」式标题文本场景——
 * 期限说明挂在日期徽标上，不依赖标题措辞）。 */
export function dueBadgeTitle(p: Pick<PendingItem, 'at' | 'sensitivity'>): string {
  if (p.sensitivity === 'date_insensitive') {
    return `观察期预测：不设固定到期日（参考日 ${p.at} 仅为最早可能发生日，不参与到期验证）· ${DUE_RULE_NOTE}`
  }
  return `到期日 ${p.at}：到期后按实际动态核对 · ${DUE_RULE_NOTE}`
}

/** 右上角到期日：事件按日期见分晓（观察期无固定日期）。 */
export function dueLabel(p: PendingItem): string {
  return p.sensitivity === 'date_insensitive' ? '持续观察' : `${p.at.slice(5).replace('-', '/')} 见分晓`
}

/** 带倒计时的到期文案（叙事表徽章行右侧）：
 * 「08/24 见分晓 · 距今 4 天」；到期日当天「今日见分晓」；逾期「已到期 · 待验证」；
 * date_insensitive「持续观察」不加倒计时。日粒度与叙事表 dueBucketOf 同口径（UTC 日界）。
 * 新增函数而非改 dueLabel——dueLabel 仍服务更新流钩子带/事件详情页等既有消费位。 */
export function dueCountdownLabel(p: PendingItem, now = Date.now()): string {
  if (p.sensitivity === 'date_insensitive') return '持续观察'
  const due = Date.parse(`${(p.at ?? '').slice(0, 10)}T00:00:00Z`)
  if (!Number.isFinite(due)) return dueLabel(p)
  // 本地日切片（与 utils.todayLocal 同口径）：UTC 切片在 UTC+8/10 每天凌晨会错标昨天
  const todayT = Date.parse(`${todayLocal(new Date(now))}T00:00:00Z`)
  const days = Math.round((due - todayT) / 86_400_000)
  if (days < 0) return '已到期 · 待验证'
  if (days === 0) return '今日见分晓'
  return `${p.at.slice(5).replace('-', '/')} 见分晓 · 距今 ${days} 天`
}

// ── .2 弃权外显（A 档：零端改动）──────────
// 「为什么没有预测」用用户语言原位外显——判据全部前端可得（forecastGatedAt / 事件数门槛 /
// forecast 有无）。措辞红线：零内部黑话（价值门/置信闸门/校准/阈值/门槛/gated）
// 零伪动作词（正在扫描/正在生成）、零概率或阈值数字、零红绿着色。
// 两档长度：长版用于卡片/整页空态；短版用于终端 11px 密集列（完整句进 title）。

export type ForecastEmptyKind = 'gated' | 'insufficient' | 'not-evaluated' | 'no-pending' | 'no-event'

/** 事件数门槛（输入不足判据）：专题 3 / 个股 5。 */
export function forecastEventFloor(kind?: 'topic' | 'stock'): number {
  return kind === 'stock' ? 5 : 3
}

export interface ForecastEmptySource {
  forecast?: StoryForecast | null
  forecastGatedAt?: string
  kind?: 'topic' | 'stock'
  /** 专题/个股总事件数（EventStorySummary.eventTotal 同名字段直接可用） */
  eventTotal?: number
  events?: unknown[]
}

/** 判态（状态机）：弃权 / 输入不足 / 尚未评估 / 已评估无待验证 / 已评估无可预测事件。 */
export function forecastEmptyKind(s: ForecastEmptySource): ForecastEmptyKind {
  const f = s.forecast
  if (f) {
    const hasAny = (f.events?.length ?? 0) > 0 || (f.graded?.length ?? 0) > 0
    return hasAny ? 'no-pending' : 'no-event'
  }
  if (s.forecastGatedAt) return 'gated'
  const n = s.eventTotal ?? s.events?.length ?? 0
  return n < forecastEventFloor(s.kind) ? 'insufficient' : 'not-evaluated'
}

export const FORECAST_EMPTY_TEXT: Record<ForecastEmptyKind, { long: string; short: string }> = {
  gated: {
    long: 'AI 评估过近期动态，暂未给出预测——没把握就不出。',
    short: '暂无预测（没把握就不出）',
  },
  insufficient: {
    long: '该标的动态还少，暂不生成预测。',
    short: '动态还少，暂不生成预测。',
  },
  'not-evaluated': {
    long: 'AI 尚未评估当前动态。',
    short: 'AI 尚未评估当前动态。',
  },
  'no-pending': {
    long: '预测均已到期验证，暂无待验证条目。',
    short: '暂无待验证预测（均已到期验证）',
  },
  // 实测：原句「AI 暂未从现有动态推测出可预期的后续事件」
  // 及其短版「现有动态没有可预期的落点」是**对外部世界的断言**——601318 页同屏还挂着
  // 「10/28 财报日」与 3 条催化，系统无从知道"没有落点"。改成关于系统自身的状态句
  // （记录里没有待验证条目），零动机、零世界断言。
  'no-event': {
    long: '本股暂无待验证预测——当前没有等待验证的后续判断。',
    short: '暂无待验证预测',
  },
}

/** 空态文案统一入口。 */
export function forecastEmptyText(s: ForecastEmptySource): { long: string; short: string } {
  return FORECAST_EMPTY_TEXT[forecastEmptyKind(s)]
}

/* ── 推理文本的「存量截断」判据与文案 ────────────
 * 背景：旧管线把 rationale 硬切在 160 / 200 字符（`.slice(0, 160|200)`，无省略号），
 * 原文从未入库、取不回来。这类行展示展开入口时写「点击展开推理**全文**」是空承诺：
 * 点开还是那半句。
 * 写路径已改为 `rationaleMaxChars=400` + `clampVisibleText` 留「…」——新行不会再被
 * 无声切断；本判据只服务存量行的诚实标注。
 *
 * 判据（两条，任一命中即「截断」；保守优先，见下「误判风险」）：
 * ① 服务端自证标记：以「…」结尾且长度 ≥200 —— `clampVisibleText` 超限即回「…」收尾
 * （现上限 400；阈值取 200 而非 400 是为了在旋钮调整后仍然成立）。
 * ② 旧硬切签名：长度**恰为** 160 或 200（= 当时 slice 的 JS code-unit 口径）**且**
 * 末字符不是句末标点（。！？…）) ”" 】]）。
 *
 * **误判风险与取舍（宁可漏判，不误判）**：
 * · 判据②的误判形态 = 合法文本恰好 160/200 且末字符非句末标点。实测同库 159 长度
 * 22 条中 **21 条以「。」收尾**（自然文本几乎总以句末标点结束），而 160 长度的 160 条
 * 里只有 13 条如此——即「恰在边界且不收句」几乎只可能来自硬切。回收到自然密度
 * （边界邻域每长度 ~15–22 条）估算，残存误判 **≤2 条/全库**。
 * · 取舍方向与任务一致（**宁可漏判也不误判**），理由：① 误判是**假陈述**——把完整文本
 * 标成「截断版」；本批纪律是「假陈述比信息不足严重」。② 误判砸在**好数据**上：
 * 读者一旦发现标注不可信，真截断的 302 条一起失去信号。③ 漏判的代价有界且自限——
 * 被漏掉的正是「以句末标点收尾」的那些（13+7 条），它们的「全文」承诺**读起来自洽**
 * （不断在半句话上），本项要消掉的观感伤害在它们身上不存在。 */
export const RATIONALE_EXPAND_TITLE = '点击展开推理全文'
export const RATIONALE_COLLAPSE_TITLE = '点击收起推理'
/** 截断行的展开入口：不承诺「全文」（这是可核验的事实差异，不是措辞降级）。 */
export const RATIONALE_EXPAND_TITLE_TRUNCATED = '点击展开推理（原文较长，此处为截断版）'
/** 展开态尾注（可见、触屏可达）：点开就能看到「这条是截断的」——空承诺的可核验依据。 */
export const RATIONALE_TRUNCATED_MARK = '（原文较长，此处为截断版）'

const RATIONALE_SENTENCE_END_RE = /[。！？…）)”"】\]]$/

/** 该推理文本是否**存量截断**（判据与风险见上；纯函数、零依赖，供各展示点共用）。 */
export function isTruncatedRationale(text: string | null | undefined): boolean {
  const t = String(text ?? '')
  if (!t) return false
  if (t.length >= 200 && t.endsWith('…')) return true // ① 服务端自证标记
  if (t.length !== 160 && t.length !== 200) return false // ② 旧硬切签名
  return !RATIONALE_SENTENCE_END_RE.test(t)
}

/** 「生成时依据事件」切片重建（零 schema）：
 * 生成时喂给模型的 = 该专题事件按 date 降序的前 20 条。事件只有日精度，比较在日粒度上进行；
 * 输入不要求已排序（内部按 date 升序稳定排序后取最后 20 条）。
 * 口径标注为「生成时最近 20 条（近似）」——生成后回填的老事件可能挤进切片（偏差方向是多算证据）。 */
export function generationSlice(events: NewsEvent[], at: string): NewsEvent[] {
  const atDay = (at ?? '').slice(0, 10)
  return [...events]
    .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''))
    .filter((ev) => (ev.date ?? '').slice(0, 10) <= atDay)
    .slice(-20)
}
