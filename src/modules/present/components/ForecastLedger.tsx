import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { useNews } from '@/modules/present/store/newsStore'
import { cn } from '@/modules/present/lib/utils'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import { fmtDate } from '@/modules/present/lib/dates'
import { CleanText } from '@/modules/present/lib/cleanText'
import type { Story } from '@/types/news'
import { eventRecord, eventRecordBySensitivity, eventRecordByPrecision, RATE_MIN, verdictCountLabel, type TrackRecord } from '@/modules/present/lib/signals'
import { DUE_RULE_NOTE } from '@/modules/present/lib/predictions-ui'
import { ReversalTag } from '@/modules/present/components/CorrectionMarks'
import { terminalStockUrlOf } from '@/modules/present/components/terminal/terminalData'

/** 「样本少」阈值：命中率的可证实分母（命中+未中）< 30 笔时
 * 必须加「样本少」标记——23 笔算出的 43% 不能被读成稳定胜率。
 * （RATE_MIN=5 是「是否显示百分比」的门槛；本阈值是「显示了也得标注不稳」的门槛，两者不互替。） */
const SAMPLE_LOW = 30

/** 可证实分母（命中 + 未中）——命中率唯一的分母；部分/无法验证永不计入。 */
const verifiableOf = (r: TrackRecord) => r.hit + r.miss

/** 命中率文案的诚实三态（口径：不许没有分母的 43%）：
 * · done=0 → 空态文案（绝不渲染 0%）；
 * · done>0 但 <RATE_MIN → 只给分母、不显示百分比（沿用 signals 的最小样本门槛）；
 * · 其余 → 「43%（10/23 可证实）」，done<SAMPLE_LOW 再追加「样本少」。
 * ⚠ 任何态都带分母或明说没有样本——分母永远与百分比同屏。 */
function rateWithDenominator(r: TrackRecord): string {
  const done = verifiableOf(r)
  if (done === 0) return '暂无已验证样本'
  if (r.rate == null) return `—（${r.hit}/${done} 可证实，不足 ${RATE_MIN} 笔）`
  const base = `${Math.round(r.rate * 100)}%（${r.hit}/${done} 可证实）`
  return done < SAMPLE_LOW ? `${base} · 样本少` : base
}

/** 待验证排序的价值分（与 /today 统一口径）：逐项镜像 src/modules/present/lib/feed.ts 的
 * `feedValueScore`——价值池（valueTotal≥6 压过池外）→ 置信 high/medium/low → 日期敏感
 * 到期近度（观察期不加）→ 可投资标的 → valueTotal tiebreak。只定次序、不展示分数，
 * 所以文案写「按价值分排序」不是新的量化指标。 */
function pendingValueScore(s: SealEntry, now: number): number {
  const conf = s.confidence ?? 'low'
  let score = conf === 'high' ? 2_000_000 : conf === 'medium' ? 1_000_000 : 0
  if (s.sensitivity !== 'date_insensitive') {
    const due = Date.parse(`${(s.at ?? '').slice(0, 10)}T00:00:00Z`)
    if (Number.isFinite(due)) {
      const daysAhead = Math.max(0, Math.ceil((due - now) / 86_400_000))
      score += Math.max(0, 100_000 - daysAhead * 1_000)
    }
  }
  if (s.tickers?.length) score += 10_000
  if (s.valueTotal != null) {
    score += Math.min(6, Math.max(0, s.valueTotal)) * 1_000
    if (s.valueTotal >= 6) score += 10_000_000 // 价值池整体压过池外
  }
  return score
}

/** 命中率口径说明（诚实标注 tooltip 化）：正文只留计数，
 * 口径大段收进「命中率」字样 hover（与 Methodology 页同口径，站内不再二重平铺）。 */
const RATE_NOTE = '命中率 = 命中 ÷（命中 + 未中），部分命中与无法验证单独计数、均不计入分母，可证实（命中+未中）满 5 笔才显示。已确认日程（已公告的财报日/政策生效日等，非推测）另栏标注、不计入命中率。预测到期后用实际动态核对：对了盖「命中」、核心进展已发生但未完全达成盖「部分」、错了盖「未中」、查无任何证据盖「无法验证」、未到期显示「待验证」。'

/** 主数字的「?」口径 tooltip——与 RATE_NOTE 同源，按行列明分子分母含义与排除项。 */
const EVENT_RATE_NOTE = `事件预测命中率 = 命中 ÷（命中 + 未中）。部分命中与无法验证单独计数、均不计入分母；已确认日程（已公告的财报日/政策生效日等，非推测）另栏标注、不计入；可证实（命中+未中）满 ${RATE_MIN} 笔才显示百分比，未满只展示真实计数；低于 ${SAMPLE_LOW} 笔另标「样本少」——小样本百分比波动大，不要当稳定胜率。命中率旁边永远同时给出「命中/可证实」的分子分母。`

/** 条目链接：个股（核心市场）→ 四栏终端视图；专题/非核心市场个股 → 原专题页 /story/:id。 */
function sealLinkOf(story: Story): string {
  return terminalStockUrlOf(story) ?? `/story/${story.id}`
}

export type LedgerTab = 'all' | 'watch' | 'cat'

interface SealEntry {
  story: Story
  comm: string
  at: string
  text: string
  verdict: 'hit' | 'partial' | 'miss' | 'unverifiable' | null
  note?: string
  confidence?: 'high' | 'medium' | 'low'
  /** 预测生成时 LLM 给出的推测依据（rationale），记录条目以淡墨灰小字展示 */
  rationale?: string
  /** 可验证 rubric：验证来源 / 证伪条件；缺失时页面不渲染这两行。 */
  resolutionSource?: string
  falsification?: string
  /** 事件预测生成时分类：date_sensitive（硬日期）| date_insensitive（观察期）。 */
  sensitivity?: 'date_sensitive' | 'date_insensitive'
  /** 预测类型：calendar=确认型（已公告的日历事实：财报日/政策生效日，命中率高但零信息量，
   * 不计入命中率）；result=前瞻型（未发生前瞻）。缺失默认 result（前瞻型）。 */
  predType?: 'calendar' | 'result'
  /** 预测自带的标的代码（价值分排序的「可投资标的 +10k」项；与 feed.PendingItem.tickers 同源）。 */
  tickers?: string[]
  /** 总价值 = 时间 + 内容（生成时锁定，0-6；≥6 进价值池）。待验证排序的价值分输入，
   * 与 /today 的 feedValueScore 同口径（只定次序、不展示）。 */
  valueTotal?: number
}

/** 从一组专题里聚合所有预测凭证（已验证事件预测 → 章；进行中 → 待验证）。 */
function collectSeals(stories: Story[]): SealEntry[] {
  const out: SealEntry[] = []
  for (const s of stories) {
    const f = s.forecast
    if (!f) continue
    // 宏观故事（IDX-*/MACRO-*）品类标注「宏观」前缀——与个股/商品分桶统计。
    const isMacroSeal = typeof s.id === 'string' && /^(IDX-|MACRO-)/.test(s.id)
    const comm = isMacroSeal ? `宏观 · ${s.title}` : s.title
    for (const e of f.events ?? []) {
      if (!e.verdict) out.push({ story: s, comm, at: e.date, text: e.title, verdict: null, confidence: e.confidence, rationale: e.rationale, resolutionSource: e.resolutionSource, falsification: e.falsification, sensitivity: e.dateSensitivity ?? 'date_sensitive', predType: e.predType ?? 'result', tickers: e.tickers ?? [], valueTotal: e.valueTotal })
    }
    for (const g of f.graded ?? []) {
      if (!g.verdict) {
        out.push({ story: s, comm, at: g.date, text: g.title, verdict: null, confidence: g.confidence, rationale: g.rationale, resolutionSource: g.resolutionSource, falsification: g.falsification, sensitivity: g.dateSensitivity ?? 'date_sensitive', predType: g.predType ?? 'result', tickers: g.tickers ?? [], valueTotal: g.valueTotal })
      } else {
        out.push({ story: s, comm, at: g.verdict.gradedAt ?? g.date, text: g.title, verdict: g.verdict.status, note: g.verdict.note, rationale: g.rationale, resolutionSource: g.resolutionSource, falsification: g.falsification, predType: g.predType ?? 'result', tickers: g.tickers ?? [], valueTotal: g.valueTotal })
      }
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at))
}

/**
 * 记录右栏「预测复盘」：全站签名模块。每一笔已验证预测落一枚印章（命中=黄铜金 /
 * 未中=淡墨灰），未到期只有淡墨「待验证」。tabs：全部 / 我的关注 / 当前品类。
 * 统计口径复用 src/modules/present/lib/signals.ts 的 eventRecord 函数族。
 */
export default function ForecastLedger({
  stories, followedIds, categoryIds, compact = false, tab, onTabChange,
}: {
  stories: Story[]; followedIds: Set<string>; categoryIds: Set<string>; compact?: boolean
  tab?: LedgerTab; onTabChange?: (t: LedgerTab) => void
}) {
  const [innerTab, setInnerTab] = useState<LedgerTab>('all')
  // 已复盘区默认收起（terminal-ux-review）：汇总行 + 点开展开——记录文字量极大
  // 首屏先看汇总与待验证；历史明细不删，展开即完整。待验证区保持展开（信任主视觉）。
  const [showGraded, setShowGraded] = useState(false)
  const activeTab = tab ?? innerTab
  const setActiveTab = (t: LedgerTab) => { if (onTabChange) onTabChange(t); else setInnerTab(t) }
  // 记录面的战绩表头读 story.record（服务端只读聚合）。服务端以 `?detail=omit`
  // 形态下发时 record 不在 /api/state 里 → 本组件挂载时补取一次 GET /api/records，按
  // **stories 出发取 records[s.id]** 贴回（不得遍历 records 键=会多渲染幽灵专题；不得读
  // 全记录口径的 totals=与投影求和数值不等、且用聚合填某一行是语义错误
  // 见 src/modules/present/lib/storyDetail.ts）。defaultDetail='full' 时该调用是 no-op，一个请求都不发。
  const { ensureStoryRecords } = useNews()
  useEffect(() => {
    void ensureStoryRecords()
  }, [ensureStoryRecords])

  const allSeals = useMemo(() => collectSeals(stories), [stories])
  // 同类历史：同专题标签 + 同 sensitivity 的已验证样本；n>=5 才展示
  // 不让单条预测看起来像有统计支撑。不是 regime 分层，只是最小可核对参照。
  const historyByKey = useMemo(() => {
    const out = new Map<string, { hit: number; miss: number; n: number }>()
    for (const s of allSeals) {
      if (s.verdict !== 'hit' && s.verdict !== 'miss') continue
      const key = `${(s.story.tags ?? []).slice(0, 2).sort().join('|')}|${s.sensitivity ?? ''}`
      const cur = out.get(key) ?? { hit: 0, miss: 0, n: 0 }
      if (s.verdict === 'hit') cur.hit += 1
      else cur.miss += 1
      cur.n += 1
      out.set(key, cur)
    }
    return out
  }, [allSeals])
  const scopedStories = useMemo(() => {
    if (activeTab === 'watch') return stories.filter((s) => followedIds.has(s.id))
    if (activeTab === 'cat') return stories.filter((s) => categoryIds.has(s.id))
    return stories
  }, [stories, activeTab, followedIds, categoryIds])

  const seals = useMemo(() => collectSeals(scopedStories), [scopedStories])
  const graded = useMemo(() => seals.filter((s) => s.verdict), [seals])
  // 汇总行的分项计数从 graded 列表自算（与展开后的列表严格一致；不用 rec——
  // rec 走 forecast_events 全量真源，JSON 有 20 条封顶，两者在深记录故事上会错位）
  const gradedHit = graded.filter((s) => s.verdict === 'hit').length
  const gradedMiss = graded.filter((s) => s.verdict === 'miss').length
  const gradedPartial = graded.filter((s) => s.verdict === 'partial').length
  const gradedUnverifiable = graded.filter((s) => s.verdict === 'unverifiable').length
  // 待验证排序：按**价值分**（与 /today 的 feedValueScore
  // 同口径：价值池 → 置信 → 到期近度 → 标的 → valueTotal），不再按「把握度」——置信度
  // 不是量化胜率，旧文案把 high/medium/low 包装成「有把握」是伪量化。同分保持时间倒序。
  // 待验证不再一次全渲染：先 20，按 40 递增。
  const [visiblePending, setVisiblePending] = useState(20)
  const pending = useMemo(() => {
    const now = Date.now()
    return seals
      .filter((s) => !s.verdict)
      .sort((a, b) => pendingValueScore(b, now) - pendingValueScore(a, now) || (b.at ?? '').localeCompare(a.at ?? ''))
  }, [seals])
  const eventRec = useMemo(() => eventRecord(scopedStories), [scopedStories])
  // 事件预测按 date_sensitivity 拆两本子账：日期敏感 / 持续观察，各沿用 ≥5 笔门槛。
  const sensRecs = useMemo(
    () => ({
      date_sensitive: eventRecordBySensitivity(scopedStories, 'date_sensitive'),
      date_insensitive: eventRecordBySensitivity(scopedStories, 'date_insensitive'),
    }),
    [scopedStories],
  )
  // 公共命中率按 date_precision 拆分（价值模型）：day/week/month 三列
  // 各自独立命中率，沿用同一 ≥5 笔门槛（signals 统一验证，partial 不进分母）。
  const precRecs = useMemo(
    () => ({
      day: eventRecordByPrecision(scopedStories, 'day'),
      week: eventRecordByPrecision(scopedStories, 'week'),
      month: eventRecordByPrecision(scopedStories, 'month'),
    }),
    [scopedStories],
  )
  // 确认型/前瞻型分栏计数：确认型 = predType 'calendar'
  // （已公告的日历事实，命中率高但零信息量，signals.isResultPrediction 同源不计入命中率）；
  // 主行「事件预测」口径即前瞻型（result）。确认型条目到期不验证、永不移出待验证
  // （服务端验证选题过滤 pred_type='result'，实锤），故子行只报待验证数
  // 不设「已验证」位（结构性恒 0 的数字不展示）。计数与记录列表同口径（前端可
  // 条目），非全库记录真源——tooltip 如实标注。
  const confirmSeals = useMemo(() => seals.filter((s) => s.predType === 'calendar'), [seals])
  const confirmPending = confirmSeals.filter((s) => !s.verdict).length
  const pct = eventRec.rate == null ? '—' : `${Math.round(eventRec.rate * 100)}%`
  // 事件账的分母：eventDone = 可证实（命中+未中）。
  const eventDone = verifiableOf(eventRec)
  // 确认型日历事实到期日判定（本地历日）：已过期的条目展示「事实已到期」章替代
  // 「待验证」——它不会被验证，诚实标注避免暗示将来会盖「命中/未中」。
  const nowD = new Date()
  const todayStr = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`
  const expiredCalendar = (s: SealEntry) =>
    s.predType === 'calendar' && ((s.at ?? '').slice(0, 10) <= todayStr)
  // 最早到期的事件预测日期（冷启动预告用）：取待验证里 date_sensitive 的最小未来日期
  // （date_insensitive 无固定日期，不参与"最早到期"统计）。
  const earliestDue = useMemo(() => {
    const dates = pending
      .filter((s) => s.sensitivity !== 'date_insensitive')
      .map((s) => (s.at ?? '').slice(0, 10)) // 无 date 的遗留预测 at 可能为 undefined，渲染期 TypeError 整页崩
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
    return dates[0] ?? '待定'
  }, [pending])

  // 宏观形态：验证依据覆盖不足时只展示待验证预测，不把小样本统计包装成公开战绩。
  // 放在所有 hooks 之后、compact/full 渲染之前，保证两种布局共用同一套筛选与分页状态。
  if (MACRO_MODE) {
    const scenarios = pending.filter((s) => s.predType !== 'calendar')
    const shown = scenarios.slice(0, compact ? 3 : visiblePending)
    return (
      <section data-ledger-mode="scenario" data-scenario-count={scenarios.length} aria-label="待验证预测" className="border border-ink px-3 py-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="font-serif text-[15px] font-bold tracking-[0.12em] text-ink">待验证预测</h2>
          <span className="font-mono text-[11px] tabular-nums text-ink2">当前预测 {scenarios.length} 条</span>
        </div>
        <p className="mt-1 text-[11px] leading-5 text-ink2">
          这些是尚未验证的预测。每条都写清判断依据、来源，以及什么情况下算错。
        </p>
        {!compact && (
          <div className="mb-2 mt-3 flex gap-0 border-b border-rule" aria-label="预测范围">
            {([['all', '全部'], ['watch', '我的关注'], ['cat', '当前分类']] as [LedgerTab, string][]).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={activeTab === id}
                onClick={() => setActiveTab(id)}
                className={cn('min-h-11 px-3 py-1 text-[11px] tracking-[0.15em] text-ink2 transition', activeTab === id ? 'border-b-2 border-ink font-bold text-ink' : 'border-b-2 border-transparent hover:text-ink')}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {shown.length === 0 ? (
          <p data-scenario-empty className="mt-3 border-t border-rule pt-3 text-[12px] leading-5 text-ink2">当前范围暂无待验证预测。</p>
        ) : (
          <ol className={cn(!compact && 'mt-2 border-t border-rule')}>
            {shown.map((s, i) => (
              <li key={`scenario-${s.story.id}-${s.at}-${i}`} className="border-b border-rule py-2.5 last:border-b-0">
                <div className="flex items-start gap-2.5">
                  <span className="shrink-0 rounded-none border border-ink2/40 px-1.5 py-0.5 text-[10px] leading-4 text-ink2">待验证</span>
                  <div className="min-w-0 flex-1">
                    <Link to={sealLinkOf(s.story)} className="block text-[13px] font-semibold leading-6 text-ink hover:underline">{s.text}</Link>
                    {s.rationale && (
                      <p className="mt-1 max-w-[78ch] text-[11px] leading-5 text-ink2"><span className="font-semibold text-brass">依据：</span><CleanText text={s.rationale} /></p>
                    )}
                    {s.resolutionSource && <p className="mt-0.5 max-w-[78ch] text-[11px] leading-5 text-ink2"><span className="font-semibold">来源：</span>{s.resolutionSource}</p>}
                    {s.falsification && <p className="mt-0.5 max-w-[78ch] text-[11px] leading-5 text-ink2"><span className="font-semibold">什么情况下算错：</span>{s.falsification}</p>}
                    <p className="mt-1 text-[11px] leading-4 text-ink2">
                      {s.sensitivity === 'date_insensitive' ? '观察窗口：持续观察' : `预测日期：${fmtDate(s.at)}`} · {s.story.title}
                    </p>
                  </div>
                </div>
              </li>
            ))}
          </ol>
        )}
        {!compact && scenarios.length > visiblePending && (
          <button
            type="button"
            onClick={() => setVisiblePending((n) => n + 40)}
            className="mt-2 min-h-11 w-full rounded-none border border-rule px-3 py-2 text-[12px] text-ink2 transition hover:border-ink2 hover:text-ink"
          >
            显示更多预测（剩余 {scenarios.length - visiblePending} 条）
          </button>
        )}
      </section>
    )
  }

  // 移动端精简版：只显示汇总 + 最近 3 笔带章（核心卖点在小屏也不消失）。
  // 空态也保留标题 + 三零 + 命中率脚注——不能让"暂无凭证"把卖点整个短路掉
  // （口径大段已收进「命中率」hover，诚实标注）。
  if (compact) {
    const done = eventRec.hit + eventRec.miss // 命中率分母：partial 与 unverifiable 不进分母（可证实数）
    const decided = done + eventRec.partial + eventRec.unverifiable
    return (
      <div className="border border-ink px-3 py-2">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="shrink-0 whitespace-nowrap font-serif text-[13px] font-bold tracking-[0.2em] text-ink">预测复盘</span>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">待验证 {pending.length}</span>
        </div>
        {/* 命中率脚注化：诚实注脚而非招牌大数字（可证实分母满 5 才显示率，用墨色不用朱砂红）。
 实测修正：未满 5 时真实计数「命中/未中/部分/无法验证」永远可见，
 不再只写「已复盘 N 笔」藏拆分。 */}
        <p className="mt-1 text-[11px] leading-5 text-ink2">
          {done < RATE_MIN ? (
            <span>已公开复盘 {decided} 笔 · {verdictCountLabel(eventRec)} · 满 {RATE_MIN} 笔可证实后显示<span className="cursor-help underline decoration-rule underline-offset-2" title={RATE_NOTE}>命中率</span> · 本条到期后如实验证</span>
          ) : (
            <span>命中率 <span className="font-mono tabular-nums text-ink">{pct}</span>（{eventRec.hit}/{done}）{eventRec.partial > 0 ? ` · 部分 ${eventRec.partial}` : ''}{eventRec.unverifiable > 0 ? ` · 无法验证 ${eventRec.unverifiable}` : ''} · 已公开复盘 {decided} 笔</span>
          )}
        </p>
        {seals.length > 0 && (
          <div className="mt-1.5">
            {seals.slice(0, 3).map((s, i) => (
              <div key={`c-${s.story.id}-${s.at}-${i}`} className="seal-item flex items-start gap-2.5 border-b border-rule py-1.5 last:border-b-0">
                {s.verdict === 'hit' ? (
                  <span className="seal hit press">命中</span>
                ) : s.verdict === 'partial' ? (
                  <span className="seal partial press">部分</span>
                ) : s.verdict === 'miss' ? (
                  <span className="seal miss press">未中</span>
                ) : s.verdict === 'unverifiable' ? (
                  <span className="seal unverifiable press">无法验证</span>
                ) : expiredCalendar(s) ? (
                  <span className="seal-pending" title="已确认日程已到期——不作预测验证、不计入命中率">事实已到期</span>
                ) : (
                  <span className="seal-pending">待验证</span>
                )}
                <div className="min-w-0 flex-1">
                  <Link to={sealLinkOf(s.story)} className="block min-w-0 truncate text-[12px] leading-[1.75] text-ink hover:underline">{s.text}</Link>
                  {s.rationale && (
                    /* 断句修复：原 `truncate` 会把 compact 版依据截成
  一行省略号、且无展开入口（触屏零可达）——去截断完整显示（口径=完整可复核）。 */
                    <p className="mt-0.5 text-[11px] leading-5 text-ink2">
                      <span className="font-semibold text-brass">依据：</span><CleanText text={s.rationale} />
                    </p>
                  )}
                  {s.resolutionSource && <p className="mt-0.5 text-[11px] leading-5 text-ink2"><span className="font-semibold text-ink2">验证来源：</span>{s.resolutionSource}</p>}
                  {s.falsification && <p className="mt-0.5 text-[11px] leading-5 text-ink2"><span className="font-semibold text-ink2">证伪条件：</span>{s.falsification}</p>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  if (!allSeals.length) {
    return (
      <div className="border border-ink px-3 py-3">
        {/* 空态只留零计数骨架（诚实标注核对：删口径平铺大段与过时「数据库刚重建」，
 口径收进本行 hover） */}
        <div className="flex items-baseline gap-3" title={RATE_NOTE}>
          <span className="font-mono text-[20px] font-semibold tabular-nums text-ink">—</span>
          <span className="font-mono text-[12px] tabular-nums text-ink2">命中 0</span>
          <span className="font-mono text-[12px] tabular-nums text-ink2">未中 0</span>
          <span className="font-mono text-[12px] tabular-nums text-ink2">部分 0</span>
          <span className="font-mono text-[12px] tabular-nums text-ink2">无法验证 0</span>
          <span className="ml-auto font-mono text-[11px] tracking-[0.2em] text-ink2">待验证 0</span>
        </div>
      </div>
    )
  }

  return (
    <div>
      {/* 常驻收起按钮：sticky 顶栏——展开态下挂在记录根容器（包含
已复盘 + 待验证全部滚动范围），滑到任意位置都保持在滚动区顶部可点（sticky 吸附
相对 TerminalShell main 滚动容器；collapsed 时不渲染、无占位）。 */}
      {showGraded && graded.length > 0 && (
        <div className="sticky top-0 z-10 flex items-center justify-end border-b border-rule bg-paper/95 px-1 py-1 backdrop-blur">
          <button
            type="button"
            onClick={() => setShowGraded(false)}
            className="rounded-none border border-ink px-2.5 py-0.5 text-[11px] font-semibold text-ink transition hover:border-ink2 hover:bg-paper2"
            title={`收起已复盘明细（已复盘 ${graded.length} 笔展开中，滑到哪里都能收）`}
          >
            收起已复盘 ▴
          </button>
        </div>
      )}
      <div className="mb-2 flex gap-0 border-b border-rule">
        {([['all', '全部'], ['watch', '我的关注'], ['cat', '当前分类']] as [LedgerTab, string][]).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setActiveTab(id)}
            className={cn('px-3 py-1 text-[11px] tracking-[0.15em] text-ink2 transition', activeTab === id ? 'border-b-2 border-ink font-bold text-ink' : 'border-b-2 border-transparent hover:text-ink')}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="mb-3 border border-ink px-3 py-2">
        <div className={cn('grid gap-3', 'grid-cols-1')}>
          <div>
            <div className="text-[11px] tracking-wide text-ink2">事件预测</div>
            {/* 首屏先回答「有多少有效样本 / 命中率是否值得参考」。
 主状态 = 样本不足（<30 笔可证实）/ 有结论；日期敏感、精度、确认日程等
 分项收进下方折叠「分项与口径」，不再同时铺陈。 */}
            <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-1 font-mono tabular-nums text-ink">
              <span className="text-[11px] text-ink2">命中率</span>
              {eventDone === 0 ? (
                <span className="text-[15px] font-semibold">样本不足 · 暂无已验证样本</span>
              ) : eventDone < SAMPLE_LOW ? (
                <>
                  <span
                    className="rounded-none border border-ink2/40 px-1 py-px text-[12px] font-semibold leading-4 text-ink"
                    title={`可证实样本 ${eventDone} 笔 < ${SAMPLE_LOW} 笔：命中率波动大，请当小样本读数，不要当稳定胜率`}
                  >
                    样本不足
                  </span>
                  <span className="whitespace-nowrap text-[13px] font-semibold text-ink">
                    {eventRec.rate == null ? `暂不计命中率（${eventRec.hit}/${eventDone} 可证实）` : `${Math.round(eventRec.rate * 100)}%（${eventRec.hit}/${eventDone} 可证实 · 小样本）`}
                  </span>
                </>
              ) : (
                <span className="whitespace-nowrap">
                  <span className="text-[20px] font-semibold">{eventRec.rate == null ? '—' : `${Math.round(eventRec.rate * 100)}%`}</span>
                  <span className="text-[11px] text-ink2">（{eventRec.hit}/{eventDone} 可证实）</span>
                </span>
              )}
              <span className="cursor-help text-[11px] text-ink2 underline decoration-rule underline-offset-2" title={EVENT_RATE_NOTE}>?</span>
            </div>
            <p className="mt-0.5 text-[12px] leading-5 text-ink2" data-ledger-headline>
              已复盘 {graded.length} 笔 · 可证实 {eventDone} 笔
              {eventDone < SAMPLE_LOW ? ` · 满 ${SAMPLE_LOW} 笔才谈稳定命中率` : ''}
              {eventRec.partial + eventRec.unverifiable > 0 ? ` · 部分/无法验证 ${eventRec.partial + eventRec.unverifiable} 笔不计入分母` : ''}
            </p>
            <details data-block="ledger-breakdown" className="mt-1 border-t border-rule pt-1">
              <summary className="min-h-11 cursor-pointer list-inside text-[11px] leading-4 text-ink2">
                分项与口径（日期敏感 / 精度 / 已确认日程）
              </summary>
              <div className="mt-1">
                {/* 按日期敏感性拆两本子账：日期敏感（硬日期验证）vs 持续观察（观察期验证）。
 各自独立命中率，沿用同一 ≥5 笔门槛（由 signals 统一验证，partial/unverifiable 不进分母）。 */}
                {([['date_sensitive', '日期敏感'], ['date_insensitive', '持续观察']] as const).map(([key, label]) => {
                  const r = sensRecs[key]
                  return (
                    <div key={key} className="mt-1 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 border-t border-rule pt-1 font-mono text-[11px] tabular-nums text-ink2">
                      <span className="shrink-0 tracking-wide text-ink2">{label}</span>
                      {/* 子账同样带分母（口径不许只修头条）：命中率永远写成
  「43%（10/23 可证实）」；<30 笔由 rateWithDenominator 追加「样本少」。 */}
                      <span className="text-ink">命中率 {rateWithDenominator(r)}</span>
                      <span>命中 {r.hit} · 未中 {r.miss}{r.partial > 0 ? ` · 部分 ${r.partial}` : ''}{r.unverifiable > 0 ? ` · 无法验证 ${r.unverifiable}` : ''}</span>
                    </div>
                  )
                })}
                {/* 公共命中率按日期精度拆分（价值模型）：day/week/month 分列——「日期越模糊
 命中率越高但价值越低」的取舍在这里如实可。窗口口径与验证同源（month=当月最后一天）。 */}
                {([['day', '当日'], ['week', '当周'], ['month', '当月']] as const).map(([key, label]) => {
                  const r = precRecs[key]
                  return (
                    <div key={key} className="mt-1 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 border-t border-rule pt-1 font-mono text-[11px] tabular-nums text-ink2">
                      <span className="shrink-0 tracking-wide text-ink2">精度·{label}</span>
                      <span className="text-ink">命中率 {rateWithDenominator(r)}</span>
                      <span>命中 {r.hit} · 未中 {r.miss}{r.partial > 0 ? ` · 部分 ${r.partial}` : ''}{r.unverifiable > 0 ? ` · 无法验证 ${r.unverifiable}` : ''}</span>
                    </div>
                  )
                })}
                {/* 确认型/前瞻型分栏：确认型=已公告的日历事实
  （财报日/回购计划等），命中率高但零信息量——单独标注、不计入任何命中率；
  主行「事件预测」口径即前瞻型。到期不验证故只报待验证数。
  计数为本页记录列表可见条目（非全库记录真源）。 */}
                <div
                  className="mt-1 flex flex-wrap items-baseline gap-1.5 border-t border-rule pt-1 font-mono text-[11px] tabular-nums text-ink2"
                  title="已确认日程=已公告的日历日程（财报日/政策生效日/回购计划等，非推测），命中率高但零信息量——单独标注、不计入命中率；已确认日程到期后不作验证。主行「事件预测」即前瞻型（未发生前瞻）。计数为本页记录列表可见条目，非全库记录真源。"
                >
                  <span className="shrink-0 cursor-help tracking-wide text-ink2 underline decoration-rule underline-offset-2">已确认的日程（非推测）</span>
                  <span className="text-ink">待验证 {confirmPending}</span>
                  <span>不计入命中率</span>
                </div>
              </div>
            </details>
          </div>
        </div>
        <div className="mt-2 flex items-baseline gap-2 border-t border-rule pt-2 text-[11px] text-ink2">
          <span className="ml-auto whitespace-nowrap font-mono tracking-[0.2em]">待验证 {pending.length}</span>
          <span className="font-normal tracking-normal tabular-nums text-ink2">
            · 本页可见待验证（事件预测）
          </span>
        </div>
        {/* 口径脚注（trader 「页脚补一句口径说明」）：
  确认型/前瞻型分栏的记录口径一行说明——定义正文内联（触屏零 hover 可达），细节全文进 title hover。 */}
        <p
          className="mt-1 cursor-help border-t border-rule pt-1 text-[11px] leading-4 text-ink2 underline decoration-rule underline-offset-2"
          title="命中率只含事实锚定型前瞻预测：命中 ÷（命中+未中），部分命中与无法验证单独计数、均不计入分母，可证实满 5 笔才显示。已确认日程到期后不作验证（日历日程已过，无需预测对错）。"
        >
          口径：命中率只含事实锚定型前瞻预测——已确认日程（已公告的日历日程，非推测）另栏标注、不计入；部分 / 无法验证不计入分母。
        </p>
      </div>

      {/* 冷启动预告：0 已验证但有待验证时，把「满屏 —」转成「命中率将如何产生」的可预期预告。
  否则访客以为「公开复盘」还没工作（卖点落空）。
  诚实标注核对 B15 精简：只留「命中率尚未产生」+「最早到期」，
  验证机制大段与「首批验证…」承诺删除（口径 hover 与 Methodology 页已有）。 */}
      {eventRec.hit + eventRec.miss === 0 && pending.length > 0 && (
        <div className="mb-3 border border-rule bg-paper2/30 px-3 py-2 text-[11px] leading-5 text-ink2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-ink">命中率尚未产生</span>
            <span className="font-mono tabular-nums text-ink">最早到期：{earliestDue}</span>
          </div>
        </div>
      )}

      <div>
        {/* 已复盘区：有已验证行 → 汇总行 + 明细；确实 0 行 → 不渲染本区
  （"真的没有"是事实，与"没取到"不同）。 */}
        {graded.length > 0 && (
          <>
            {/* 已复盘区汇总行（terminal-ux-review）：默认收起，点开展开明细——
  首屏降负不删信息。分项计数与下方列表同源自算。 */}
            <button
              type="button"
              aria-expanded={showGraded}
              onClick={() => setShowGraded((v) => !v)}
              className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-rule py-1.5 text-[11px] tracking-[0.2em] text-ink2 transition hover:text-ink"
            >
              <span className="shrink-0">已复盘 {graded.length} 笔</span>
              <span className="font-normal tracking-normal tabular-nums">
                命中 {gradedHit} · 未中 {gradedMiss}{gradedPartial > 0 ? ` · 部分 ${gradedPartial}` : ''}{gradedUnverifiable > 0 ? ` · 无法验证 ${gradedUnverifiable}` : ''}
              </span>
              <span className="ml-auto shrink-0 font-normal tracking-normal">{showGraded ? '收起 ▴' : '展开 ▾'}</span>
            </button>
            {showGraded && (
              <div className="relative">
                {/* A：按验证分组（命中 → 部分 → 未中 → 无法验证），组内时间轴倒序
  （graded 全局已按 at 倒序，分组投影保持其序）；6 条硬顶已删——全部可回看 */}
                {([['hit', '命中'], ['partial', '部分'], ['miss', '未中'], ['unverifiable', '无法验证']] as const).map(([key, label]) => {
                  const rows = graded.filter((s) => s.verdict === key)
                  if (rows.length === 0) return null
                  return (
                    <div key={key}>
                      <div className="flex items-baseline gap-2 px-3 pb-1 pt-2 text-[11px] font-bold tracking-wider text-ink2">
                        <span className="shrink-0">{label}</span>
                        <span className="font-normal tracking-normal tabular-nums">{rows.length} 笔</span>
                      </div>
                      {rows.map((s, i) => (
                        <div key={`g-${s.story.id}-${s.at}-${i}`} className="seal-item flex items-start gap-3 border-b border-rule py-2.5 last:border-b-0">
                          <span className={cn('seal', key === 'hit' ? 'hit press' : key === 'partial' ? 'partial press' : key === 'miss' ? 'miss press' : 'unverifiable press')}>
                            {label}
                          </span>
                          <div className="min-w-0 flex-1">
                            <Link to={sealLinkOf(s.story)} className="block text-[13px] leading-6 text-ink hover:underline">
                              {s.text}
                            </Link>
                            {s.rationale && (
                              <p className="mt-0.5 text-[11px] leading-5 text-ink2">
                                <span className="font-semibold text-brass">依据：</span><CleanText text={s.rationale} />
                              </p>
                            )}
                            {s.resolutionSource && <p className="mt-0.5 text-[11px] leading-5 text-ink2"><span className="font-semibold text-ink2">验证来源：</span>{s.resolutionSource}</p>}
                            {s.falsification && <p className="mt-0.5 text-[11px] leading-5 text-ink2"><span className="font-semibold text-ink2">证伪条件：</span>{s.falsification}</p>}
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-ink2">
                              <span>事件预测 · {fmtDate(s.at)}
                                {/* 翻案历史：note 前缀「[翻案 …]」→ 「已翻案」徽标（不新色） */}
                                {s.note ? <> · <ReversalTag note={s.note} className="align-middle" /> <CleanText text={s.note} /></> : ''}
                              </span>
                              {s.predType === 'calendar' && (
                                <span className="rounded-none border border-ink2/40 px-1 py-px text-[11px] leading-4" title="已确认日程：已公告的日程（财报日/政策生效日等，非推测），命中率高但零信息量——不计入命中率">已确认日程</span>
                              )}
                            </div>
                            {/* 品类行：原 `.slice(0, 12)` 硬切会切在词中
  （「焦煤：黑色系供给与安监博」），改 CSS truncate + 全文进 title——
  主体已上提到标题行，本行只作分类注记，不再承担「告诉读者这是谁」。 */}
                            <div className="mt-0.5 truncate text-[11px] tracking-wide text-brass" title={`品类 · ${s.comm}`}>品类 · {s.comm}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
        {pending.length > 0 && (
          <div className="mt-2 border-t border-rule pt-1.5">
            <div className="mb-1 flex items-center gap-2 text-[11px] tracking-[0.2em] text-ink2">
              待验证 {pending.length}
              {/* 头计数为前瞻型（result-only，signals 经 isResultPrediction 排 calendar），
  下列列表混入确认型日历事实条目——如实标注其数量，不 double count、
  不改服务端计数口径。 */}
              {confirmPending > 0 && (
                <span className="font-normal tracking-normal text-ink2">· 另有已确认日程 {confirmPending} 条（不计入）</span>
              )}
              <span className="font-normal tracking-normal text-ink2" title="待验证按重要度排序（专题价值/置信/到期近度/可投资标的）；只定次序，不是胜率指标">· 按重要度排序</span>
              {(() => {
                const end = Date.now() + 7 * 86400000
                const n = pending.filter((s) => { const t = Date.parse(s.at ?? ''); return Number.isFinite(t) && t >= Date.now() - 86400000 && t <= end }).length
                // macro：`/watchlist` 已软下线（落到 `/`）⇒ 不再给死链，只留计数；
                // full 回滚态保留原「到期提醒」入口。
                if (n <= 0) return null
                return MACRO_MODE
                  ? <span className="font-normal tracking-normal text-ink2">· 未来 7 天到期 {n}</span>
                  : <a href="/watchlist" className="font-normal tracking-normal text-blue underline decoration-rule underline-offset-2">· 未来 7 天到期 {n} →</a>
              })()}
            </div>
            {pending.slice(0, visiblePending).map((s, i) => (
              <div key={`p-${s.story.id}-${s.at}-${i}`} className="seal-item flex items-start gap-3 border-b border-rule py-1.5 last:border-b-0">
                {expiredCalendar(s) ? (
                  <span className="seal-pending" title="已确认日程已到期——不作预测验证、不计入命中率">事实已到期</span>
                ) : (
                  <span className="seal-pending">待验证</span>
                )}
                <div className="min-w-0 flex-1">
                  <Link to={sealLinkOf(s.story)} className="block text-[12px] leading-[1.75] text-ink hover:underline">{s.text}</Link>
                  {!s.resolutionSource && (
                    <span className="ml-1 inline-block rounded-none border border-ink2/40 px-1 py-px text-[10px] leading-4 text-ink2" title="未提供验证来源/证伪条件，按预测展示；不冒充可验证预测">预测</span>
                  )}
                  {s.rationale && (
                    <p className="mt-0.5 text-[11px] leading-5 text-ink2">
                      <span className="font-semibold text-brass">依据：</span><CleanText text={s.rationale} />
                    </p>
                  )}
                  {s.resolutionSource && <p className="mt-0.5 text-[11px] leading-5 text-ink2"><span className="font-semibold text-ink2">验证来源：</span>{s.resolutionSource}</p>}
                  {s.falsification && <p className="mt-0.5 text-[11px] leading-5 text-ink2"><span className="font-semibold text-ink2">证伪条件：</span>{s.falsification}</p>}
                  <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[11px] text-ink2">
                    {/* 期限验证规则：事件预测两态挂同款 title（口径见 DUE_RULE_NOTE） */}
                    <span title={!expiredCalendar(s) ? DUE_RULE_NOTE : undefined}>
                      {expiredCalendar(s) ? `事件预测 · 已确认日程 ${fmtDate(s.at)} 已到期（不验证）` : s.sensitivity === 'date_insensitive' ? '事件预测 · 无固定日期 · 持续观察' : `事件预测 · 预计 ${fmtDate(s.at)} 发生`}
                      {/* 读预测前该知道的一件事：同类历史（同标签+同期限的已验证样本）。 */}
                      {(() => {
                        const h = historyByKey.get(`${(s.story.tags ?? []).slice(0, 2).sort().join('|')}|${s.sensitivity ?? ''}`)
                        return h && h.n >= 5 ? (
                          <span className="ml-2 text-[11px] text-ink2" title="同专题标签 + 同期限的已验证样本；仅作参照，不是本条胜率">
                            · 同类 {h.hit}/{h.n}
                          </span>
                        ) : null
                      })()}
                    </span>
                    {s.predType === 'calendar' && (
                      <span className="rounded-none border border-ink2/40 px-1 py-px text-[11px] leading-4" title="已确认日程：已公告的日程（财报日/政策生效日等，非推测），命中率高但零信息量——不计入命中率">已确认日程</span>
                    )}
                  </div>
                </div>
              </div>
            ))}
            {pending.length > visiblePending && (
              <button
                type="button"
                onClick={() => setVisiblePending((n) => n + 40)}
                className="mt-2 w-full rounded-none border border-rule px-3 py-2 text-[12px] text-ink2 transition hover:border-ink2 hover:text-ink"
              >
                显示更多（剩余 {pending.length - visiblePending} 条）
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
