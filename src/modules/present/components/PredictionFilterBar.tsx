import { currentPendingEvents, PRED_KEY } from '@/modules/present/lib/signals'
import { useState } from 'react'
import type { ForecastEvent, Story } from '@/types/news'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateMD } from '@/modules/present/lib/dates'
import { stripSrvText } from '@/modules/present/lib/cleanText'
import { dueBadgeTitle } from '@/modules/present/lib/predictions-ui'

/**
 * 个股页「预测 ↔ 时间线相辅相成」filter 条（任务）：
 * 时间线上方列出该股 pending 事件预测，点一条 → 时间线只渲染其依据动态
 * （ForecastEvent.evidenceEventIds，生成时由服务端白名单钳制、1-6 条）；
 * 再点同一条取消过滤恢复全量。多条时是单选（点别的切换、点当前选中取消）。
 * - 旧预测无 evidenceEventIds = 依据未记录：弱化显示、不可点（注释见下）。
 * - pending 事件预测为 0 时整条不渲染（不占位， 3）。 */

/** 预测身份键（ForecastEvent 无稳定 id，date+title 在 story 内唯一性足够；
 * forecast 重生成后键自然失配 → 过滤自动回落全量，不会错挂到别的预测上）。 */
export { PRED_KEY }

/** 日期精度徽章（与 ForecastLedger 三列同口径：day=当日/week=当周/month=当月）。
 * day 是默认且旧数据全按 day，逐条都挂「当日」是噪声，故 day 不显示、week/month 显示。 */
const PRECISION_LABEL: Record<string, string> = { week: '当周', month: '当月' }

/** 直接可见条数上限；超出折叠为「还有 N 条」（点击展开、可收起）。 */
const MAX_VISIBLE = 5

export default function PredictionFilterBar({
  story, pending, selectedKey, onSelect,
}: {
  story: Story
  pending?: ForecastEvent[]
  /** 选中预测的身份键（PRED_KEY）；null = 未过滤 */
  selectedKey: string | null
  onSelect: (key: string | null) => void
}) {
  const [expanded, setExpanded] = useState(false)
  // pending 事件预测 = forecast.events 里待验证的（与 ForecastCard 主列表同源）。
  // graded（已到期归档，展示在复盘 details 里）与 price（涨跌）都不进本条。
  const preds = pending ?? currentPendingEvents(story.forecast)
  if (preds.length === 0) return null
  const hasFilterable = preds.some((e) => (e.evidenceEventIds?.length ?? 0) > 0)
  const shown = expanded ? preds : preds.slice(0, MAX_VISIBLE)
  const hiddenCount = preds.length - MAX_VISIBLE

  return (
    <div className="mb-3 rounded-none border border-rule bg-paper2/60 px-3 py-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-[11px] font-bold tracking-wider text-ink2">预测筛选</span>
        <span className="text-[11px] text-ink2">点一条预测，时间线只看支撑它的动态；再点一次取消</span>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {shown.map((e) => {
          const key = PRED_KEY(e.date, e.title)
          const hasEvidence = (e.evidenceEventIds?.length ?? 0) > 0
          const selected = selectedKey === key
          const prec = e.datePrecision ? PRECISION_LABEL[e.datePrecision] : undefined
          const inner = (
            <>
              {/* 观察期预测（date_insensitive）显示「持续观察」而非
 参考日 MM/DD——与预测复盘「无固定日期 · 持续观察」同口径（真源 =
 forecast_events.date_sensitivity，见 OverviewPane.PendingList 同款注释）。 */}
              {e.dateSensitivity === 'date_insensitive' ? (
                /* 期限验证规则：徽标 title 统一走 dueBadgeTitle（两态同款口径） */
                <span className="shrink-0 text-[11px] text-ink2" title={dueBadgeTitle({ at: e.date, sensitivity: 'date_insensitive' })}>持续观察</span>
              ) : (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2" title={dueBadgeTitle({ at: e.date, sensitivity: 'date_sensitive' })}>
                  {fmtDateMD(e.date)}
                </span>
              )}
              <span className="min-w-0 truncate text-[12px]">{e.title}</span>
              {prec && (
                <span className="shrink-0 rounded border border-rule px-1 py-px text-[11px] leading-4 text-ink2">{prec}</span>
              )}
              {!hasEvidence && (
                <span className="shrink-0 rounded border border-ink2/40 px-1 py-px text-[11px] leading-4 text-ink2">依据未记录</span>
              )}
            </>
          )
          if (!hasEvidence) {
            // 无依据：弱化显示、不可点。用 span（非 button）避免暗示可交互；
            // 弱化靠「依据未记录」徽章 + 淡边框 + 无 hover 表达，文字保持 ink2 全对比度（可读性底线）。
            return (
              <span
                key={key}
                title="这条预测生成时没有记录支撑它的动态，无法用于过滤时间线"
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-rule/70 bg-paper/50 px-2 py-1 text-ink2"
              >
                {inner}
              </span>
            )
          }
          return (
            <button
              key={key}
              type="button"
              aria-pressed={selected}
              // title 里原样塞 e.rationale 会泄漏内部 id——
              // stripSrvText 剥除（hover 纯文本语境，不做锚点）
              title={`依据 ${e.evidenceEventIds!.length} 条动态${selected ? ' · 点击取消过滤' : ' · 点击只看这些动态'}${e.rationale ? `\n${stripSrvText(e.rationale)}` : ''}`}
              onClick={() => onSelect(selected ? null : key)}
              className={cn(
                'inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-left transition',
                // 选中态不用 bg-brass/20：brass on 该底仅 3.83:1（实测）——
                // 纯 paper 底 + brass 边框 + brass 加粗文字（≥4.9:1），语义再配 aria-pressed/tooltip。
                selected
                  ? 'border-brass bg-paper font-semibold text-brass'
                  : 'border-rule bg-paper/50 text-ink hover:border-ink2',
              )}
            >
              {inner}
            </button>
          )
        })}
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="rounded-md px-1.5 py-1 text-[11px] text-blue transition hover:underline"
          >
            {expanded ? '收起 ▴' : `还有 ${hiddenCount} 条 ▾`}
          </button>
        )}
      </div>
      {!hasFilterable && (
        <p className="mt-1.5 text-[11px] text-ink2">
          这批预测生成时未记录支撑动态，暂不能按预测过滤时间线。
        </p>
      )}
    </div>
  )
}
