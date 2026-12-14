/**
 * 专题证据头：五段式「零 LLM」证据摘要。
 *
 * 放置约定：标题/日期之后、时间线之前（专题页与个股页两条布局都挂同一个组件）。
 * 五段各带 `data-evidence-block`（机检锚点，顺序固定）：
 * what 发生了什么 = 最新 major（无则最新已发生事件）摘要首句 + /event/:id 链接
 * why 为什么现在 = 最新事件日期 + 本月/近 30 天事件数 + 近 12 个月密度位次（可算才算）
 * next 接下来看什么 = forecast.events 里 pending 的最近 2–3 条；无则「暂无待验证预测」
 * tickers 相关标的 = story.tickers（复用既有 ticker chip 样式；点击进个股页）
 * ⚠ macro下**整段不渲染**（个股软下线），见文件内注释
 * ledger 预测战绩 = **只读 record.event**（hit/miss/partial/unverifiable/pending），
 * n = hit + miss；n=0「暂无样本」、n<5「样本少」；价格账不出现。
 *
 * 数据纪律：全部来自 `/api/view/story/:id` 已下发的 events/forecast/record，本组件不发请求、
 * 不引入图表库、不造统计量。深链事件与预测标题都在 title 属性里保留全文。 */
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import type { Story } from '@/types/news'
import { fmtDate } from '@/modules/present/lib/dates'
import { cn } from '@/modules/present/lib/utils'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
// 词表单一出处：专题证据头不再出现「待验证」。
import { pick, STORY_EVIDENCE_COPY } from '../../../../server/modules/present/product-copy.mjs'
import { stripSrvText } from '@/modules/present/lib/cleanText'
import {
  eventDensity, eventLedger, firstSentence, headlineEvent, pendingForecasts, sourceSummary, sourceTierCounts,
} from '@/modules/present/lib/storyEvidence'

function BlockHead({ children }: { children: ReactNode }) {
  return <h2 className="text-[11px] font-bold uppercase tracking-widest text-ink2">{children}</h2>
}

export default function StoryEvidenceHeader({
  story, onTickerClick, className,
}: {
  story: Story
  /** 点 ticker 进个股页（专题页/个股页都已有这个动作；缺省时渲染为不可点 chip） */
  onTickerClick?: (symbol: string) => void
  className?: string
}) {
  const headline = headlineEvent(story.events)
  const density = eventDensity(story.events, {
    total: story.eventTotal ?? null,
    truncated: Boolean(story.eventsTruncated),
  })
  const pending = pendingForecasts(story.forecast, 3)
  const ledger = eventLedger(story.record)
  const sources = sourceTierCounts(story.events)
  const tickers = story.tickers ?? []
  const ownTicker = storyKindOf(story) === 'stock' ? story.tickers?.[0] : undefined
  const sentence = headline.event ? (firstSentence(headline.event.summary, 120) || headline.event.title) : ''
  // 来源口径放在「为什么现在」脚注（本组件不新增第六块，保持五段固定）
  // 它同时承担旧「平均可信度 78/100」的替换语义（那个数字是来源评分的平均值，容易读成概率）。
  const sourceLine = `${sourceSummary(sources)}${sources.unresolved ? ` · ${sources.unresolved} 家未评级` : ''}`

  return (
    <div
      data-block="story-evidence"
      className={cn('mt-4 overflow-hidden rounded-none border border-rule bg-paper2/40', className)}
    >
      <div className="grid gap-px bg-rule/70 sm:grid-cols-2">
        <section data-evidence-block="what" className="min-w-0 bg-paper p-3 sm:col-span-2">
          <BlockHead>发生了什么</BlockHead>
          {headline.event ? (
            <>
              <p className="mt-1 text-[13px] leading-5 text-ink" title={headline.event.summary || headline.event.title}>
                {sentence}
              </p>
              <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink2">
                <span className="font-mono tabular-nums">{fmtDate(headline.event.date)}</span>
                <span>{headline.kind === 'major' ? '关键节点' : '最新动态'}</span>
                <span className="min-w-0 truncate" title={headline.event.title}>{headline.event.title}</span>
                <Link
                  to={`/event/${headline.event.id}`}
                  className="inline-flex min-h-11 shrink-0 items-center text-blue transition hover:underline"
                  data-unit="headline-event-link"
                >
                  事件详情 →
                </Link>
              </p>
            </>
          ) : (
            <p className="mt-1 text-[13px] leading-5 text-ink2">暂无可引用事件（时间线还没有可读的事件条目）。</p>
          )}
        </section>

        <section data-evidence-block="why" className="min-w-0 bg-paper p-3">
          <BlockHead>为什么现在</BlockHead>
          <p className="mt-1 text-[13px] leading-5 text-ink">
            {density.latestDate
              ? <>最新事件 <span className="font-mono tabular-nums">{density.latestDate}</span></>
              : '暂无事件日期'}
          </p>
          <p className="text-[12px] leading-5 text-ink2">
            本月 <span className="font-mono tabular-nums text-ink">{density.thisMonth}</span> 条 ·
            近 30 天 <span className="font-mono tabular-nums text-ink">{density.last30}</span> 条
          </p>
          {density.hint && (
            <p
              className="text-[11px] leading-4 text-ink2"
              title="按事件日期所在自然月计数，本月截至今日（已发生事件）。位次只在近 12 个月内有可比月份时给出。"
            >
              {density.hint}
            </p>
          )}
          <p className="mt-0.5 text-[11px] leading-4 text-ink2">{sourceLine}</p>
          {density.truncated && density.basedOnTotal != null && density.basedOn < density.basedOnTotal && (
            <p className="text-[11px] leading-4 text-ink2">
              计数基于已加载 {density.basedOn}/{density.basedOnTotal} 条（加载全部后自动重算）
            </p>
          )}
        </section>

        <section data-evidence-block="next" className="min-w-0 bg-paper p-3">
          <BlockHead>接下来看什么</BlockHead>
          {pending.length ? (
            <ul className="mt-1 space-y-0.5 text-[12px] leading-5">
              {pending.map((p) => (
                <li key={`${p.date}::${p.title}`} className="flex min-w-0 gap-1.5" title={stripSrvText(p.rationale || p.title)}>
                  <span className="shrink-0 font-mono tabular-nums text-ink2">{fmtDate(p.date)}</span>
                  <span className="min-w-0 text-ink">{p.title}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-[12px] leading-5 text-ink2">{pick(STORY_EVIDENCE_COPY.nextEmpty, MACRO_MODE)}</p>
          )}
          {pending.length > 0 && (
            <p className="mt-1 text-[11px] leading-4 text-ink2">{pick(STORY_EVIDENCE_COPY.nextFootnote, MACRO_MODE)}</p>
          )}
        </section>

        {/* macro：撤下「相关标的」段（个股已软下线、ticker 入口只会落回 `/`）；
 what/why/next/ledger 四段原样保留（UI/UX 清单 「保留 StoryEvidenceHeader」）。
 组件与 full 态布局一行未删。 */}
        {!MACRO_MODE && (
        <section data-evidence-block="tickers" className="min-w-0 bg-paper p-3 sm:col-span-2">
          <BlockHead>相关标的</BlockHead>
          {tickers.length ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {tickers.slice(0, 10).map((sym) => {
                const isSelf = sym === ownTicker
                const cls = cn(
                  'rounded border px-1.5 py-0.5 text-[11px] font-bold transition',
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
            <p className="mt-1 text-[12px] leading-5 text-ink2">暂无关联标的</p>
          )}
          {tickers.length > 10 && (
            <p className="mt-1 text-[11px] leading-4 text-ink2">另有 {tickers.length - 10} 只未列出</p>
          )}
        </section>
        )}

        <section data-evidence-block="ledger" className="min-w-0 bg-paper p-3 sm:col-span-2">
          <BlockHead>预测结果</BlockHead>
          {ledger.n === 0 ? (
            <p className="mt-1 text-[12px] leading-5 text-ink2" data-ledger-n={0}>
              暂无已验证预测{ledger.pending > 0 ? ` · ${ledger.pending} 条待验证` : ''}
            </p>
          ) : (
            <>
              <dl className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[12px] leading-5">
                {([
                  ['命中', ledger.hit],
                  ['未中', ledger.miss],
                  ['部分', ledger.partial],
                  ['无法验证', ledger.unverifiable],
                  [pick(STORY_EVIDENCE_COPY.ledgerPendingLabel, MACRO_MODE), ledger.pending],
                ] as const).map(([label, value]) => (
                  <div key={label} className="flex items-baseline gap-1">
                    <dt className="text-ink2">{label}</dt>
                    <dd className="font-mono tabular-nums text-ink" data-ledger-count={label}>{value}</dd>
                  </div>
                ))}
              </dl>
              <p
                className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4 text-ink2"
                data-ledger-n={ledger.n}
                title="命中率 = 命中 ÷（命中 + 未中）；部分命中与无法验证单独计数、不进分母；只统计事件预测。"
              >
                <span>
                  命中率 <span className="font-mono tabular-nums text-ink">{ledger.rate}%</span>
                  （n={ledger.n}）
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
