import { cn } from '@/modules/present/lib/utils'
import { Link } from 'react-router'
import { displayName, fmtDateMD, fmtMoney, whitenReason } from './format'
import type { PfPendingAction, PfPendingOp } from './types'
/**
 * 未来操作：端点 pendingOps 的计划队列展示。
 * 动词先行：默认行动作词只有 买入/卖出/作废/待定；
 * 默认行五元素：MM/DD 动作 代码（价格口径）[约 金额]——机制/依据/内部词零常驻；
 * 机制折叠：为什么 → <details> 展开行/tooltip；折叠层文案同样白化；
 * 金额近似：默认行「约」前缀；「估算」二字只进 tooltip/展开层；
 * 全量白化：reason/status 先过 whitenReason（新内部码失效不裸显）。
 * 账户区分：每行行首 [A]/[B] 徽标（border-rule 10px）；账户组（A 主盘/B 观察盘）之上
 * 再按日期锚分组；缺 account 字段的旧行：虚线框「账户?」+ 页顶提示条（诚实不臆断）。
 * 着色：计划非盈亏——只用 ink/ink2/rule（不涉及红涨绿跌）。 */

/** R1：默认行动作词（四个动词，无「到期出场/提前平仓/条件满足」名词） */
const DEFAULT_ACTION_LABELS: Record<PfPendingAction, string> = {
  entryA: '买入',
  entryB: '买入',
  exitDue: '卖出',
  earlyExit: '卖出',
  expireB: '作废',
  pendingCheck: '待定',
}

/** 默认行「」短标签：机制不展开，只留价格/对象口径 */
function shortBasis(o: PfPendingOp): string {
  if (o.action === 'pendingCheck') return '等当日收盘'
  if (o.action === 'expireB') return '信号超 3 天'
  if (o.priceBasis === 'close') return '按收盘价'
  if (o.priceBasis === 'open') return '按开盘价'
  return '按计划'
}

/** 金额为计划估算（exit/earlyExit 按当前持仓市值）→ 默认行「约」前缀 */
const ESTIMATED_ACTIONS: ReadonlySet<string> = new Set(['exitDue', 'earlyExit'])
/** amount 的 tooltip 文案（允许含「估算」——B12：展开层/tooltip 允许） */
function amountHint(o: PfPendingOp, ccy: string): string {
  if (o.amount == null) return ''
  if (ESTIMATED_ACTIONS.has(o.action)) {
    return `金额按今日收盘市值估算，以当日收盘为准（${fmtMoney(o.amount, ccy)}）`
  }
  return `计划投入约 ${fmtMoney(o.amount, ccy)}（按计划执行）`
}

/** pendingCheck 后端只带 checkDate（无执行日）——展示/排序/分组统一 date ?? checkDate 兜底 */
const dayOf = (o: PfPendingOp): string => (o.date ?? o.checkDate ?? '').slice(0, 10)

function OpRow({ o, ccy, market }: { o: PfPendingOp; ccy: string; market: string }) {
  const pending = o.action === 'pendingCheck'
  const title = whitenReason(o.reason)
  const amountText = o.amount != null ? `约 ${fmtMoney(o.amount, ccy)}` : null
  // 代码位按市场口径统一走 displayName（pendingOps 无 name 字段 → 各市场恒代码；口径与持仓表/历史交易一致）
  const d = displayName(o, market)
  // 默认行（summary）= 五元素；有依据 → <details> 展开层放白化后机制
  const summary = (
    <>
      <span
        className={cn('shrink-0 border px-1 text-[11px] leading-4 font-semibold text-ink2', o.account ? 'border-rule' : 'border-dashed border-rule')}
        aria-label={o.account ? `账户 ${o.account}` : '账户未标注'}
      >
        {o.account ? `[${o.account}]` : '账户?'}
      </span>
      <span className="shrink-0 text-[11px] tabular-nums text-ink2">{fmtDateMD(dayOf(o))}</span>
      <span
        className={cn(
          'shrink-0 border px-1 py-px text-[11px] leading-4',
          pending ? 'border-dashed border-rule text-ink2' : o.action === 'expireB' ? 'border-rule text-ink2' : 'border-rule text-ink',
        )}
      >
        {DEFAULT_ACTION_LABELS[o.action]}
      </span>
      {/* 队列股票名/ticker 可点进个股页（同持仓表口径，market tab） */}
      <Link
        to={`/terminal/${market}/stock/${o.ticker}`}
        className="shrink-0 text-[11px] font-semibold tabular-nums text-ink transition hover:underline"
        title={`${d} → 个股页`}
      >
        {d}
      </Link>
      <span className="shrink-0 text-[11px] leading-4 text-ink2">（{shortBasis(o)}）</span>
      {amountText && (
        <span className="shrink-0 text-[11px] tabular-nums text-ink" title={amountHint(o, ccy)}>
          {amountText}
        </span>
      )}
    </>
  )

  // B2 机检桥：data-default-row = 去掉 [A]/[B] 徽标前缀的纯默认行文本；
  // 视觉上徽标在行首（定死），两处并存互不冲突。
  const defaultRow = `${fmtDateMD(dayOf(o))} ${DEFAULT_ACTION_LABELS[o.action]} ${d}（${shortBasis(o)}）${amountText ? ` 约 ${amountText.replace(/^约 /, '')}` : ''}`

  if (title) {
    return (
      <details className="border-b border-rule py-1.5 last:border-b-0">
        <summary data-default-row={defaultRow} className="flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
          {summary}
        </summary>
        <p className="mt-1 border-t border-rule pt-1 text-[11px] leading-4 text-ink2">{title}</p>
      </details>
    )
  }
  return (
    <div
      data-default-row={defaultRow}
      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-rule py-1.5 last:border-b-0 text-[12px]"
    >
      {summary}
    </div>
  )
}

export default function FutureOpsSection({ ops, asOf, ccy = 'HKD', market = 'hk' }: { ops: PfPendingOp[]; asOf: string; ccy?: string; market?: string }) {
  // 「后续计划」只显确定操作（买入/卖出）。O-1 契约（三问题修复）
  // 之后 pendingOps 只含 entryA/entryB/exitDue/earlyExit——pendingCheck/expireB 在 observations
  // （前端不接收），故原「B 盘观察中的信号 N 条」折叠块恒空（死码）→ 收尾 删除。
  const sorted = [...ops].sort((a, b) => (dayOf(a) < dayOf(b) ? -1 : dayOf(a) > dayOf(b) ? 1 : 0))
  const anchor = sorted.find((o) => dayOf(o) > asOf)?.date ?? sorted.find((o) => dayOf(o) > asOf)?.checkDate ?? null
  const dayGroup = (o: PfPendingOp) => {
    const d = dayOf(o)
    return !anchor || d <= asOf ? '今日判定' : d === anchor ? '下一交易日' : '后续'
  }
  // 账户分组：A 主盘 / B 观察盘 → 未知账户统一「账户?」组；组内再按日期锚
  const acctGroup = (o: PfPendingOp): string => {
    if (o.account === 'A') return 'A 主盘'
    if (o.account === 'B') return 'B 观察盘'
    return '账户?'
  }
  const unknown = sorted.filter((o) => !o.account).length
  const groupLocs = ['A 主盘', 'B 观察盘', '账户?']
  const dayLocs = ['今日判定', '下一交易日', '后续']

  return (
    <section className="space-y-2.5">
      {unknown > 0 && (
        <p className="border border-dashed border-rule bg-paper2/50 px-2.5 py-1.5 text-[11px] leading-4 text-ink2">
          {unknown} 条操作未标注账户（数据同步中）
        </p>
      )}
      {!sorted.length ? (
        <p className="border border-rule bg-paper2/50 px-2.5 py-2 text-[11px] text-ink2">暂无已确定操作</p>
      ) : (
        groupLocs.map((g) => {
          const rows = sorted.filter((o) => acctGroup(o) === g)
          if (!rows.length) return null
          return (
            <div key={g}>
              <h4 className="text-[11px] font-semibold leading-4 text-ink2">{g === '账户?' ? '账户?' : g}</h4>
              {dayLocs.map((d) => {
                const inDay = rows.filter((o) => dayGroup(o) === d)
                if (!inDay.length) return null
                return (
                  <div key={d} className="mt-1">
                    <span className="text-[11px] leading-4 text-ink2">{d}</span>
                    <div className="mt-0.5">
                      {inDay.map((o, i) => (
                        <OpRow key={`${g}-${d}-${o.ticker}-${dayOf(o)}-${i}`} o={o} ccy={ccy} market={market} />
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          )
        })
      )}
    </section>
  )
}
