/**
 * 专题证据头：四段式「零 LLM」证据摘要（读者版）。
 *
 * 放置约定：标题/日期之后、时间线之前（专题页与个股页两条布局都挂同一个组件）。
 * 各段带 `data-evidence-block`（机检锚点，顺序固定）：
 * what 发生了什么 = 最新 major（无则最新已发生事件）摘要首句 + /event/:id 链接
 * why 最近动态 = 最新事件日期 + 本月/近 30 天事件数 + 近 12 个月密度位次（可算才算）
 * next 接下来关注 · AI 预测 = forecast.events 里 pending 的最近 2–3 条；无则「暂无待验证预测」
 * tickers 相关标的 = story.tickers（复用既有 ticker chip 样式；点击进个股页）
 * ⚠ macro下**整段不渲染**（个股软下线），见文件内注释
 * ledger 预测验证 = **只读 record.event**（hit/miss/partial/unverifiable/pending），
 * n = hit + miss；n=0「尚无已验证记录」、n<5「样本少」；价格账不出现。
 *
 * 数据纪律：全部来自 `/api/view/story/:id` 已下发的 events/forecast/record，本组件不发请求、
 * 不引入图表库、不造统计量。深链事件与预测标题都在 title 属性里保留全文。 */
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import type { Story } from '@/types/news'
import { CorrectionLine } from '@/modules/present/components/CorrectionMarks'
import { summaryForDisplay } from '@/modules/present/lib/correction'
import { periodOfForecast } from '@/modules/present/lib/historyPeriods'
import { articleSources } from '@/modules/present/lib/articleSources'
import { fmtDateCN } from '@/modules/present/lib/dates'
import { cn } from '@/modules/present/lib/utils'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
// 词表单一出处：专题证据头不再出现「待验证」以外的旧词。
import { pick, STORY_EVIDENCE_COPY } from '../../../../server/modules/present/product-copy.mjs'
import { stripSrvText } from '@/modules/present/lib/cleanText'
import {
  eventDensity, eventLedger, firstSentence, headlineEvent, pendingForecasts, sourceTierCounts,
} from '@/modules/present/lib/storyEvidence'

function BlockHead({ children }: { children: ReactNode }) {
  return <h2 className="font-serif text-[16px] font-bold leading-snug text-ink">{children}</h2>
}

/** 来源评级（来源自身的评分，不是事件概率）：只用读者词，不出现 T0/T1/T2。 */
function sourceRatingLine(counts: ReturnType<typeof sourceTierCounts>): string {
  if (!counts.total) return '来源 —'
  const parts = [`来源 ${counts.total} 家`]
  const rated = counts.high + counts.mid + counts.low
  if (rated > 0) {
    const tiers: string[] = []
    if (counts.high) tiers.push(`较高 ${counts.high} 家`)
    if (counts.mid) tiers.push(`一般 ${counts.mid} 家`)
    if (counts.low) tiers.push(`偏低 ${counts.low} 家`)
    parts.push(`来源评级：${tiers.join('、')}`)
  }
  if (counts.unresolved) parts.push(`${counts.unresolved} 家未评级`)
  return parts.join(' · ')
}

export default function StoryEvidenceHeader({
  story, onTickerClick, className,
}: {
  story: Story
  /** 点 ticker 进个股页（专题页/个股页都已有这个动作；缺省时渲染为不可点 chip） */
  onTickerClick?: (symbol: string) => void
  className?: string
}) {
  const headline = headlineEvent(story.events.filter((event) => Date.parse(event.date) <= Date.now()))
  const density = eventDensity(story.events, {
    total: story.eventTotal ?? null,
    truncated: Boolean(story.eventsTruncated),
  })
  const pending = pendingForecasts(story.forecast, 3)
  const ledger = eventLedger(story.record)
  const sources = sourceTierCounts(story.events)
  const tickers = story.tickers ?? []
  const ownTicker = storyKindOf(story) === 'stock' ? story.tickers?.[0] : undefined
  const sentence = headline.event ? (firstSentence(summaryForDisplay(headline.event), 120) || headline.event.title) : ''
  const sourceLine = sourceRatingLine(sources)
  const leadSources = headline.event ? articleSources(headline.event) : []
  const decided = (story.forecast?.graded ?? []).filter((row) => row.verdict && row.predType !== 'calendar')
  const overdue = (story.forecast?.graded ?? []).filter((row) => !row.verdict && row.predType !== 'calendar')

  return (
    <div
      data-block="story-evidence"
      className={cn('mt-5 max-w-3xl overflow-hidden rounded-none border border-rule bg-paper2/40', className)}
    >
      <div className="grid gap-px bg-rule/70 sm:grid-cols-2">
        <section data-evidence-block="what" className="min-w-0 bg-paper p-4 sm:col-span-2 sm:p-5">
          <BlockHead>发生了什么</BlockHead>
          {headline.event ? (
            <>
              <p
                className="mt-1.5 max-w-[68ch] text-[15px] leading-[1.65] text-ink"
                title={headline.event.summary || headline.event.title}
              >
                {sentence}
              </p>
              <CorrectionLine ev={headline.event} />
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] leading-5 text-ink2">
                <time className="tabular-nums" dateTime={headline.event.date}>{fmtDateCN(headline.event.date)}</time>
                <span>{headline.kind === 'major' ? '关键节点' : '最新动态'}</span>
                <span>{leadSources.length} 家来源 · {leadSources.filter((source) => source.url).length} 家有原文链接</span>
                {leadSources.some((source) => source.tier === 'official') && <span>含官方来源</span>}
                <span className="min-w-0 max-w-full truncate" title={headline.event.title}>{headline.event.title}</span>
                <Link
                  to={`/event/${headline.event.id}`}
                  className="inline-flex min-h-11 shrink-0 items-center text-[13px] text-blue transition hover:underline"
                  data-unit="headline-event-link"
                >
                  事件详情 →
                </Link>
              </div>
            </>
          ) : (
            <p className="mt-1.5 text-[15px] leading-[1.65] text-ink2">暂无可引用事件（时间线还没有可读的事件条目）。</p>
          )}
        </section>

        <section data-evidence-block="why" className="min-w-0 bg-paper p-4 sm:p-5">
          <BlockHead>最近动态</BlockHead>
          <p className="mt-1.5 text-[14px] leading-6 text-ink">
            {density.latestDate
              ? <>最新事件 <span className="tabular-nums">{fmtDateCN(density.latestDate)}</span></>
              : '暂无事件日期'}
          </p>
          <p className="mt-0.5 text-[13px] leading-6 text-ink2">
            本月 <span className="tabular-nums text-ink">{density.thisMonth}</span> 条 ·
            近 30 天 <span className="tabular-nums text-ink">{density.last30}</span> 条
          </p>
          {density.rank12 != null && (
            <p
              className="text-[12px] leading-5 text-ink2"
              title="按事件日期所在自然月计数，本月截至今日（已发生事件）。位次只在近 12 个月内有可比月份时给出。"
            >
              {density.rank12 === 1 ? '本月为近 12 个月最多' : `本月在近 12 个月中排第 ${density.rank12} 高`}
            </p>
          )}
          <p
            className="mt-1.5 text-[12px] leading-5 text-ink2"
            title="来源评级按来源自身评分分档（较高 ≥70，一般 ≥50，偏低 <50），不代表事件已被证实。"
          >
            {sourceLine}
          </p>
          {density.truncated && density.basedOnTotal != null && density.basedOn < density.basedOnTotal && (
            <details className="mt-1 text-[12px] leading-5 text-ink2">
              <summary className="inline-flex min-h-6 cursor-pointer items-center">计数范围说明</summary>
              <p className="mt-1 max-w-[68ch]">当前按已收录的 {density.basedOn} / {density.basedOnTotal} 条事件统计，补全后会自动更新计数。</p>
            </details>
          )}
        </section>

        <section data-evidence-block="next" className="min-w-0 bg-paper p-4 sm:p-5">
          <div className="flex flex-wrap items-center gap-2">
            <BlockHead>接下来关注 · AI 预测</BlockHead>
            {pending.length > 0 && <span className="rounded border border-rule px-1.5 py-0.5 text-[12px] leading-4 text-ink2">尚未验证</span>}
          </div>
          {pending.length ? (
            <ul className="mt-2 space-y-1.5 text-[13px] leading-6">
              {pending.map((p) => (
                <li key={`${p.date}::${p.title}`} className="flex min-w-0 flex-wrap gap-x-2" title={stripSrvText(p.rationale || p.title)}>
                  <span className="tabular-nums text-ink2">{periodOfForecast(p)}</span>
                  <span className="min-w-0 text-ink">{p.title}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1.5 text-[13px] leading-6 text-ink2">{overdue.length > 0 ? '仅有已到期的待验证预测。' : pick(STORY_EVIDENCE_COPY.nextEmpty, MACRO_MODE)}</p>
          )}
          {pending.length > 0 && (
            <p className="mt-1.5 text-[12px] leading-5 text-ink2">AI 预测，尚未验证，不构成投资建议。</p>
          )}
        </section>

        {/* macro：撤下「相关标的」段（个股已软下线、ticker 入口只会落回 `/`）；
 what/why/next/ledger 四段原样保留（UI/UX 清单 「保留 StoryEvidenceHeader」）。
 组件与 full 态布局一行未删。 */}
        {!MACRO_MODE && (
        <section data-evidence-block="tickers" className="min-w-0 bg-paper p-4 sm:col-span-2 sm:p-5">
          <BlockHead>相关标的</BlockHead>
          {tickers.length ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {tickers.slice(0, 10).map((sym) => {
                const isSelf = sym === ownTicker
                const cls = cn(
                  'inline-flex min-h-6 items-center rounded border px-1.5 py-0.5 text-[12px] font-bold transition',
                  isSelf
                    ? 'border-brass/40 bg-brass/10 text-brass-deep'
                    : 'border-brass/40 bg-brass/10 text-brass-deep hover:border-brass hover:bg-brass/15',
                )
                if (!onTickerClick || isSelf) {
                  return (
                    <span key={sym} data-evidence-ticker={sym} className={cls} title={isSelf ? `${sym} · 当前页` : sym}>
                      {sym}
                    </span>
                  )
                }
                return (
                  <button
                    key={sym}
                    type="button"
                    data-evidence-ticker={sym}
                    onClick={() => onTickerClick(sym)}
                    className={cn(cls, 'active:scale-95')}
                    title={`${sym} · 进入个股专题`}
                  >
                    {sym}
                  </button>
                )
              })}
            </div>
          ) : (
            <p className="mt-1.5 text-[13px] leading-6 text-ink2">暂无关联标的</p>
          )}
          {tickers.length > 10 && (
            <p className="mt-1 text-[12px] leading-5 text-ink2">另有 {tickers.length - 10} 只未列出</p>
          )}
        </section>
        )}

        <section data-evidence-block="ledger" className="min-w-0 bg-paper p-4 sm:col-span-2 sm:p-5">
          <BlockHead>预测验证</BlockHead>
          {MACRO_MODE ? (
            <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 text-[13px] leading-6 text-ink2">
              <span>
                {decided.length ? `可查看近期 ${decided.length} 条验证记录` : '暂无可查看的验证记录'}
                {overdue.length > 0 && ` · 另有 ${overdue.length} 条已到期，待验证`}
              </span>
              <a href="#forecast" className="inline-flex min-h-11 items-center font-semibold text-blue hover:underline">查看依据与结果 →</a>
            </div>
          ) : ledger.n === 0 ? (
            <p className="mt-1.5 text-[13px] leading-6 text-ink2" data-ledger-n={0}>
              尚无已验证记录{ledger.pending > 0 ? ` · ${ledger.pending} 条待验证` : ''}
            </p>
          ) : (
            <>
              <dl className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[13px] leading-6">
                {([
                  ['命中', ledger.hit],
                  ['未中', ledger.miss],
                  ['部分', ledger.partial],
                  ['无法验证', ledger.unverifiable],
                  [pick(STORY_EVIDENCE_COPY.ledgerPendingLabel, MACRO_MODE), ledger.pending],
                ] as const).map(([label, value]) => (
                  <div key={label} className="flex items-baseline gap-1">
                    <dt className="text-ink2">{label}</dt>
                    <dd className="tabular-nums text-ink" data-ledger-count={label}>{value}</dd>
                  </div>
                ))}
              </dl>
              <p
                className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-5 text-ink2"
                data-ledger-n={ledger.n}
                title="命中率 = 命中 ÷（命中 + 未中）；部分命中与无法验证单独计数、不进分母；只统计事件预测。"
              >
                <span>
                  命中率 <span className="tabular-nums text-ink">{ledger.rate}%</span>
                  （命中 {ledger.hit} ÷ 已判定 {ledger.n} 条）
                </span>
                {ledger.sparse && (
                  <span
                    data-ledger-flag="sparse"
                    className="rounded border border-rule px-1.5 py-0.5 font-semibold text-ink2"
                    title="已验证样本少于 5 条，命中率参考价值有限"
                  >
                    样本少
                  </span>
                )}
                <span>仅统计事件预测</span>
              </p>
            </>
          )}
        </section>
      </div>
    </div>
  )
}
