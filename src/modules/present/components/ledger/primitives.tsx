/**
 * 设计系统原语（–P3 / P9 / P10）—— 依据 ``。
 *
 * 三条硬约束（与 设计规范 一致，勿破）：
 * ① 只用既有 token（paper/paper2/ink/ink2/rule/up/down/blue/brass），**零新造色值**；
 * ② `border-radius: 0`（纸张不圆角）；
 * ③ **零内联样式**——需要"高度/宽度"时用堆叠格或 Tailwind 类，
 * 不用 `style={{...}}`。
 *
 * 每个原语自带 `data-*` DOM 契约（供 `scripts/verify-ui.mjs` 的 `DS-*` 判据机检）。
 * 页面**不得**直接写布局细节：一律用这些原语组合。 */
import type { ReactNode } from 'react'

/** 重要程度刻度：1–5（真源 `server/prompts.mjs`「urgency 1-5」）。语义=重要程度，**不是**涨跌方向。
 * ⚠ 复核线索 3（归属错位）：一个事件可挂多个专题，而本行的栏目/标的/链接都取 `anchors[0]`。
 * 若刻度取"全部专题的最高值"而不标口径，就会出现**显示的是别的专题的重要程度**（实测 144 条多 anchor 中 17 条、11.8%）。
 * ⇒ 保留 max（与服务端「快讯」章同口径：任一 anchor≥4），但**把口径写在标签里**，消除归属歧义。 */
export function UrgencyTicks({ value, label = '重要程度' }: { value: number; label?: string }) {
  const v = Math.min(5, Math.max(1, Number.isFinite(value) ? value : 3))
  return (
    <span
      data-unit="urgent"
      data-urgency-value={v}
      className="flex flex-col items-start gap-1"
      title="全部关联专题最高 urgency（最高重要程度，1–5）；非涨跌方向、非投资建议。"
    >
      {/* 重复同值刻度不再占据每条新闻的固定区域；只有高重要程度保留视觉强调。 */}
      {v >= 4 && (
        <span data-urgency-ticks className="flex gap-0.5" aria-hidden>
          {[1, 2, 3, 4, 5].map((i) => (
            <span key={i} className={`h-3 w-1.5 border border-rule ${i <= v ? 'bg-ink' : 'bg-transparent'}`} />
          ))}
        </span>
      )}
      <span className="font-mono text-[11px] tabular-nums text-ink2">
        {label} {v}/5
      </span>
    </span>
  )
}

/** P3 栏目标签：中文主 + 英文辅（财新「最新 Latest」做法：只翻标签，不翻正文）。 */
export function ChannelTag({ zh, en, extra }: { zh: string; en?: string; extra?: string[] }) {
  return (
    <span data-channel className="font-mono text-[11px] tabular-nums text-brass">
      {zh}
      {en ? <span className="text-ink2"> {en}</span> : null}
      {extra?.length ? <span className="text-ink2">{extra.map((t) => ` · ${t}`).join('')}</span> : null}
    </span>
  )
}

/** P9 密度条：**已读条目**的按天分布（**不是**服务端逐日总量）。
 * ⚠ 两边核对的诚实性缺陷：早前标签写「近七日每天**入库**的账目条数」，
 * 但数值实际是"当前已加载页面按天分桶" ⇒ 翻页即变（实测：10-15 由 0→10、今天由 30→50），
 * 而服务端真实逐日总量为 149/42/190/251/228/266/78。**标签必须与数值相符**，故改为「已读」措辞。
 * 要显示真实逐日总量需服务端补一个逐日计数面。
 * ⚠ 实测双报修正：A/B 都把它当可按天筛选的日期条 ⇒ 明确标注"示意，非筛选器"，消除假可供性。 */
export function DensityStrip({ keys, counts, peak, labelOf }: { keys: string[]; counts: Map<string, number>; peak: number; labelOf: (k: string) => string }) {
  return (
    <div className="mt-2" data-block="river-density">
      <p className="font-mono text-[11px] tabular-nums text-ink2" title="当前已读条目的按天分布，随翻页变化；仅作节奏示意，本页不支持按天筛选">
        已读条目按天分布 <span className="text-ink2">（示意，非筛选器；随翻页变化）</span>
      </p>
      <div className="mt-1 flex items-end gap-2">
        {keys.map((k) => {
          const n = counts.get(k) ?? 0
          const cells = peak > 0 ? Math.round((n / peak) * 4) : 0
          return (
            <div key={k} className="flex w-10 flex-col items-center gap-0.5" title={`${k}（已读）：${n} 条`}>
              <span className="font-mono text-[11px] tabular-nums text-ink2">{n || ''}</span>
              <span className="flex w-6 flex-col-reverse gap-px" aria-hidden>
                {[1, 2, 3, 4].map((i) => (
                  <span key={i} className={`h-1 w-6 border border-rule ${i <= cells ? 'bg-ink2' : 'bg-transparent'}`} />
                ))}
              </span>
              <span className="font-mono text-[11px] tabular-nums text-ink2">{labelOf(k)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** P10 空态：记录语气（设计规范）——「本账暂无流水」而不是「暂无数据」。 */
export function EmptyState({ tone, hint, action }: { tone: 'loading' | 'error' | 'empty'; hint?: ReactNode; action?: ReactNode }) {
  const text =
    tone === 'loading' ? '正在读记录…' : tone === 'error' ? '记录暂时读不到——稍后重试。' : '本账暂无流水——已排队回填。'
  return (
    <p data-empty={tone} className="py-8 text-center text-[14px] leading-[1.7] text-ink2">
      {text}
      {hint ? <> {hint}</> : null}
      {action ? <span className="ml-1">{action}</span> : null}
    </p>
  )
}

/**
 * 账目行（列表单元四件套）：图位 · 标题+栏目 · 署名行 · 两行摘要。
 * 五槽位 DOM 契约：`[data-unit="cluster"]` ⊃ `thumb/title/channel/byline/dek`（缺一即机检判红）。
 * `major` 用左侧双线高亮（台账红字分录的等价物）；**thumb 位不放媒体配图**（合规：不热链）。 */
export function LedgerRow({
  thumb,
  title,
  href,
  channel,
  byline,
  dek,
  major,
}: {
  thumb: ReactNode
  title: string
  href: string
  channel: ReactNode
  byline: ReactNode
  dek?: string
  major?: boolean
}) {
  return (
    <article data-unit="cluster" className={`grid grid-cols-[64px_1fr] gap-3 py-3 ${major ? 'border-l-2 border-ink pl-2' : ''}`}>
      <div data-unit="thumb" className="flex flex-col items-start gap-1 pt-0.5">
        {thumb}
      </div>
      <div className="min-w-0">
        <h2 data-unit="title" className="font-serif text-[16px] font-bold leading-[1.35]">
          <a className="text-ink hover:underline" href={href}>
            {title}
          </a>
        </h2>
        {dek ? (
          <p data-unit="dek" className="mt-0.5 line-clamp-2 text-[14px] leading-[1.7] text-ink2">
            {dek}
          </p>
        ) : null}
        {/* 栏目与署名并成一行：密度实测（1280×800）每省一行 ≈ 20px ⇒ 首屏多一条。
 两个 data-unit 仍各自独立存在（机检 槽位计数）。 */}
        <p className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
          <span data-unit="channel">{channel}</span>
          <span data-unit="byline" className="font-mono text-[11px] tabular-nums text-ink2">
            {byline}
          </span>
        </p>
      </div>
    </article>
  )
}
