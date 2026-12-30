/**
 * 更正/翻案标记（5 端）——事件卡与战绩卡共用的三枚中性标记。
 *
 * 语义边界（红线）：
 * · 「已更正」= 该事件已被官方口径更正（events.correction，原文数字不改，只加标记）；
 * · 「已翻案」= 该条战绩/复盘结论被服务端翻案重判（note 前缀「[翻案 …]」）；
 * · 二者都是**状态标记**、不是涨跌/方向信号——零颜色语义：ink2/rule 中性族，
 * 不用 up/down/blue/brass（红涨绿跌纪律与链接蓝都不适用）。
 *
 * 触屏等价：徽标字面本身可见（不靠 hover）；完整原文进 title（桌面悬停可读全文）。 */
import { cn } from '@/modules/present/lib/utils'
import { correctionLineText, hasCorrection, isReversalNote } from '@/modules/present/lib/correction'
import type { NewsEvent } from '@/types/news'

/** 来源评分口径注·常驻行：分数 = 该源自身的权威分；内容被更正不改变源分。 */
export const SOURCE_SCORE_NOTE = '来源评级反映来源本身，不代表事件已被证实；若内容已被更正见上'
/** 来源分数 tooltip 口径：chip 上的数字含义 + 多源各自独立标注。 */
export const SOURCE_SCORE_TOOLTIP = '来源评级是各来源自身的评分；同事件多来源各自独立标注'
/** 外链诚实标注：源链接失效（下线/改版/存档过期）是常态，title 统一声明。 */
export const EXTERNAL_LINK_NOTE = '若无法打开=源可能已下线'

/** 「已更正」标题行尾徽标（11px 中性小字；title = 完整更正摘要）。 */
export function CorrectionTag({ ev, className }: { ev: Pick<NewsEvent, 'hasCorrection' | 'correction'>; className?: string }) {
  if (!hasCorrection(ev)) return null
  return (
    <span
      className={cn(
        'shrink-0 whitespace-nowrap rounded-none border border-ink2/40 px-1 py-px text-[12px] leading-4 text-ink2',
        className,
      )}
      title={correctionLineText(ev)}
    >
      已更正
    </span>
  )
}

/** 卡内「已更正：{correction}」整行（中性纸底；原文照录，不裁不改）。 */
export function CorrectionLine({ ev, className }: { ev: Pick<NewsEvent, 'hasCorrection' | 'correction'>; className?: string }) {
  const text = hasCorrection(ev) ? correctionLineText(ev) : ''
  if (!text) return null
  return (
    <p
      className={cn(
        'mt-2 rounded-none border border-rule bg-paper/60 px-2 py-1 text-[12px] leading-5 text-ink',
        className,
      )}
      title={String(ev.correction ?? '')}
    >
      <span className="font-bold text-ink2">已更正：</span>
      {String(ev.correction ?? '')}
    </p>
  )
}

/** 「已翻案」微型徽标（战绩/复盘行；不新色，完整 note 进 title）。 */
export function ReversalTag({ note, className }: { note: string | null | undefined; className?: string }) {
  if (!isReversalNote(note)) return null
  return (
    <span
      className={cn(
        'shrink-0 whitespace-nowrap rounded-none border border-ink2/40 px-1 py-px text-[12px] leading-4 text-ink2',
        className,
      )}
      title={String(note ?? '')}
    >
      已翻案
    </span>
  )
}
