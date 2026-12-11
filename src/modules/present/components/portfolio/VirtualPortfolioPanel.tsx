import { useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { useSearchParams } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import { useMediaQuery } from '@/modules/present/hooks/useMediaQuery'
import { DIRECTION_META } from '@/modules/present/lib/direction'
import EquityCurveChart from './EquityCurveChart'
import FutureOpsSection from './FutureOpsSection'
import { useVirtualPortfolio } from './useVirtualPortfolio'
import {
  ACCOUNT_LABELS, INITIAL_CASH, PF_MARKETS, acctSuffix, bySuffix, marketOf, slotBaseline, slotEntryDate, slotShares,
  type PfAccount, type PfAttribution, type PfCurve, type PfGate, type PfMarket, type PfMarketMeta,
  type PfSlot, type PfTrade, type PfWeekMetrics, type PortfolioState,
} from './types'
import { arrowOf, displayName, fmtDateMD, fmtNum, fmtPct, fmtPrice, fmtSignedAmt, gateClauseOf, markLagOf, pnlCls, recoverAmountOf, whitenReason } from './format'

/**
 * 虚拟盘公开面板 — 三阶段信息架构：
 * 当前持仓：A/B 汇总卡（账户右侧入口规则小字；B 达标率已删）+ 持仓贡献表（入场 MM/DD+价/现价/
 * 收益率/盈亏额，股票名链接个股页；占浮盈列已删）+ 净值含入场差价贡献的诚实说明行；
 * 历史交易 · 收益归因与记录：本周收益分解（已实现+未实现按股拆，后端 attribution 派生，缺失诚实空态）
 * + 已平仓交易（closed 簇，含裁决对照）+ 其余记录（N 条嵌套折叠）+ 买入价 vs 信号价（缺口统计，n=1 诚实态）；
 * 后续计划 · 操作队列：pendingOps 确定项（用户语言默认行 + [A]/[B] 徽标 + 账户分组）——
 * O-1 契约：pendingOps 只含买/卖计划，pendingCheck/expireB 在 observations（前端不渲染；
 * 原「B 盘观察中的信号」恒空折叠块已删， 收尾）。
 * 布局：桌面 ≥1024 两行两列——行1 左「当前持仓」右「三线净值」、
 * 行2 左「后续计划」右「历史交易」；移动单列按原序（曲线 → 当前持仓 → 历史交易 → 后续计划）。
 * 带间规则：<1024px 历史/后续默认折叠、带标题 tap 展开（恒可见）；≥1024 全展开。
 * 目录层：sticky 三带锚点行恒可。
 * 文案规则：队列默认行用户化、机制全折叠、金额「约」前缀、「估算」只进 tooltip。
 * 归属不变量：缺口统计归「历史交易」；免责声明固定页脚；红涨绿跌/零新色值。 */

/** 免责声明（固定文案，端静态、不进端点）：面板可见区域常驻。
 * 文案清扫：删「AI 预测的虚拟盘模拟记录（paper trading）」（英文黑话无意义，
 * 「模拟盘」已承载语义）；合规词保留；明细下沉「口径说明」details（见 Disclaimer）。 */
const DISCLAIMER = 'AI 模拟盘 · 非投资建议，不构成任何买入卖出推荐。'

// 内部条款码（P4/P7/E5/ 等）不暴露给用户：一律用户语言（白化收紧——动作结果说清楚、机制简写）
const SKIP_LABELS: Record<string, string> = {
  'position-exists': '这只股票已有持仓，不重复加仓',
  'max-positions': '持仓已达 5 只上限',
  'insufficient-cash': '现金不足',
  // 现金池填不满半个袖套 → 诚实跳过（不建残仓；与「现金不足」分桶）
  'partial-sleeve-cash': '当日现金池余额不足半个仓位',
  'data-gap': '当日数据缺失，跳过不猜测',
  'floor-not-triggered': '连续 3 天未满足买入条件',
  'freshness-expired': '信号超 3 天',
  'superseded-signal': '信号已作废', // -B：账本 waiting 行信号被裁决/撤单 → 定案 expired
}

const STATUS_LABELS: Record<string, string> = {
  closed: '已平仓', open: '持仓中', expired: '作废', skipped: '跳过', waiting: '等待入场',
}

/**
 * 币符（按市场本币）：format.ts 的 fmtMoney 恒 HK$ 属单市场遗留，
 * 面板内展示统一走本函数——账户 currency（每账户带）优先，市场元数据兜底。 */
const CCY_SYMBOL: Record<string, string> = { HKD: 'HK$', CNY: '¥', AUD: 'A$' }
function fmtMoneyIn(v: number | null | undefined, ccy: string): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${CCY_SYMBOL[ccy] ?? `${ccy} `}${fmtNum(v, 2)}`
}

/** 浮盈额 = 契约 slot.pnlAmount ?? 台账派生（(现价−入场)×股数）；两者皆无 → null（不显假数） */
function slotPnlAmount(s: PfSlot, trades: PfTrade[], accountId: string): number | null {
  if (s.pnlAmount != null && Number.isFinite(s.pnlAmount)) return s.pnlAmount
  const t = trades.find(
    (x) => acctSuffix(x.accountId) === acctSuffix(accountId) && x.status === 'open' && x.ticker === s.ticker,
  )
  const shares = t?.entry?.shares
  if (shares == null || !Number.isFinite(shares)) return null
  return shares * (s.markPrice - s.entryPrice)
}

/**
 * A：基准线图注改成事实。
 * 旧文「恒指基准 = 期初 100,000 HKD 买入持有」与图上首点（100,529.59）互斥——BENCH 序列是
 * 起账日【开盘】买入口径（100,000 × 收盘 / 开盘），首点 = 起账日收盘，故非 100,000；读者按
 * 100,000 反推会把 09-04 开盘→收盘那段算成基准的亏损。追加一句说明卡片「vs 基准」比的是
 * 两线【涨幅】差而非点位差（点位差含首点偏移，端点相减会得到另一个数）。
 * 数值全部取自契约（benchmark.baselineDate/baselineOpen + BENCH 曲线首点），零硬编码。
 * 口径批（后端 712aa15/2db610f：曲线末点 / 周环比当前锚点 / vs 基准两腿 / 累计盈亏
 * 四处同源取读时值；BENCH 末点亦改读时折算）：原第 2 句「与账户卡净值同源」漏了基准腿，
 * 原第 3 句「按冻结周快照算」整句成假话（两腿现都取当前值）→ 重写，并补一段基准末点现状：
 * 由契约 benchmark.current.live 分支——live=false = 当日无可用折算 → 回退冻结末点，
 * 此时措辞不得说成读时重算（本项目红线：假陈述比信息不足严重）。本函数零算术，只拼文案。 */
function benchCaptionOf(data: PortfolioState, meta: PfMarketMeta): string {
  const b = data.benchmark
  const first = data.curves.find((c) => acctSuffix(c.accountId) === 'BENCH')?.points?.[0]
  const parts: string[] = []
  if (b) {
    parts.push(
      `${meta.benchLabel} = ${fmtNum(INITIAL_CASH, 0)} ${meta.ccy} 按 ${b.baselineDate} 开盘 ${fmtNum(b.baselineOpen, 2)} 买入持有`
      + (first && Number.isFinite(first.equity) ? `（首点 ${fmtNum(first.equity)} = ${fmtDateMD(first.date)} 收盘）` : ''),
    )
  } else {
    // 契约 benchmark 缺失（正常不出现：曲线有 BENCH 点即带基准）→ 只报事实，不编买入价
    parts.push(`${meta.benchLabel} 基准线（买入点未就绪）`)
  }
  parts.push('每周最后一个交易日收盘记录一个点：中间点为当日冻结快照（不回溯）；末点 = 读时重算（A/B 取账户卡净值、基准按最近收盘折算），尚未到最新收盘日的末点保持该日冻结快照')
  // 基准末点现状（契约 benchmark.current， 新增）：与图上 BENCH 线末点、vs 基准的基准腿
  // 同一个值（服务端一处三用）——live=false 时该点是当日写入的冻结快照，措辞不得说成读时折算。
  const cur = b?.current
  if (cur && cur.value != null && cur.date) {
    parts.push(cur.live
      ? `基准末点 ${fmtNum(cur.value)} = ${fmtDateMD(cur.date)} 收盘折算（读时重算，非当日写入快照）`
      : `基准末点 ${fmtNum(cur.value)} = ${fmtDateMD(cur.date)} 冻结快照（当前日无可用折算，未做读时重算）`)
  }
  parts.push(`卡片「vs ${meta.benchShort}」= 本账户本周涨幅 − 基准线同期涨幅（两腿都取当前值：账户为读时重算净值、基准为最近收盘折算；未到最新收盘日的腿取该日冻结快照；各保留 2 位小数后相减，故与两线直接相除可差 0.01pct）——不是末点点位差`)
  return parts.join(' · ')
}

/**
 * 末点读时重算（「末点本来就代表现在，不是历史」）。
 * 曲线点原是**当日收盘写下的冻结快照**；引擎按指数收盘推进快照、不要求当日个股 bar，写入时
 * 个股 bar 未入库 → 该点用的是前一日 mark，事后重算与冻结快照**永久**不同（实测实测三市场：
 * 港股 97,977 vs 97,366、A股 102,518 vs 102,071、澳股 100,339.74 vs 97,352.09）。
 * 修法 = 末点**直接取账户卡那个值** `account.equity.value`（服务端 equityOfAccount 展示口径重算，
 *）——零算式复制、零二次取整：前端不做任何算术，只是把同一个数搬到末点上（本项目第一号
 * bug 类是「同一逻辑多份实现」，这里从源头上不存在第二份实现）。
 * **只动末点**：其余冻结点保持原值。
 * 生效条件：末点日期 === 该账户 equity.barDate（即该点就是「当前已处理日」）。末点若是更早的
 * 周快照（如周中尚未出周点）→ 不重算：那一点是历史，不是「现在」。
 * BENCH 无账户卡，本函数对它零动作—— 起由服务端按同一条规则直接产出（benchAnchorOf，
 * 契约 benchmark.current 同值），故此处不再需要「BENCH 保持冻结快照」的旧兜底说明。 */
function curvesForChart(data: PortfolioState): PfCurve[] {
  return data.curves.map((c) => {
    const id = acctSuffix(c.accountId)
    const eq = data.accounts.find((a) => acctSuffix(a.id) === id)?.equity
    const last = c.points.at(-1)
    const v = eq?.value
    if (!last || !eq || v == null || !Number.isFinite(v) || last.date !== eq.barDate) {
      return { ...c, accountId: id }
    }
    return { ...c, accountId: id, points: [...c.points.slice(0, -1), { ...last, equity: v }] }
  })
}

/** 三带标题（只留主词；TOC/aria/折叠头同源消费，副语全删） */
const BANDS = [
  { id: 'now', title: '当前持仓' },
  { id: 'past', title: '历史交易' },
  { id: 'future', title: '后续计划' },
] as const

/** 目录层：三带标题恒可见锚点行（sticky）—— 首屏标题可 */
function BandToc() {
  return (
    <nav aria-label="面板分带导航" className="sticky top-0 z-10 flex items-center gap-1 border-b border-rule bg-paper">
      {BANDS.map((b, i) => (
        // 锚点用纯 hash <a>（不丢 ?market/?mock= 查询参数；Link 会整路径跳转丢 query）
        <a
          key={b.id}
          href={`#${b.id}`}
          className="flex items-baseline gap-1 px-3 py-1.5 text-[11px] text-ink2 transition hover:text-ink"
        >
          {i > 0 && <span className="text-[11px] text-ink2">·</span>}
          <span aria-label={b.title}>{b.title}</span>
        </a>
      ))}
    </nav>
  )
}

/**
 * 三带容器：≥1024 全展开（div 头，无收起语义）；<1024 带标题 button tap 展开/收起
 * （aria-expanded 切换，标题行恒可见——触屏 hover 等价）。 */
function Band({
  band, defaultOpen = false, children,
}: { band: (typeof BANDS)[number]; defaultOpen?: boolean; children: ReactNode }) {
  const desktop = useMediaQuery('(min-width: 1024px)')
  const [open, setOpen] = useState(defaultOpen)
  const isOpen = desktop ? true : open
  return (
    <section id={band.id} aria-label={band.title} className="border border-rule bg-paper2/50">
      {desktop ? (
        <h3 className="px-3 py-2 text-[12px] font-bold text-ink">{band.title}</h3>
      ) : (
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left"
        >
          <h3 className="text-[12px] font-bold text-ink">{band.title}</h3>
          <span className="shrink-0 text-[11px] text-ink2">{isOpen ? '▾ 收起' : '▸ 展开'}</span>
        </button>
      )}
      {isOpen && <div className="border-t border-rule px-3 pb-3">{children}</div>}
    </section>
  )
}

function MetricCell({ label, weeks }: { label: string; weeks: PfWeekMetrics }) {
  // AC-13 三档判定全部读后端字段：annualizedPct null = 后端判「样本不足」
  // note 非空 = 后端标「样本外推」→ 显示外推标注（阈值归后端，前端零硬编码）。
  // 占格收敛（D-15）：长注文 truncate + title 全文，不撑破 5 列网格。
  const geo = weeks.geoMeanPct == null
    ? { text: '—', cls: 'text-ink2', title: weeks.note || '数据不足' }
    : { text: fmtPct(weeks.geoMeanPct), cls: pnlCls(weeks.geoMeanPct), title: weeks.note || '' }
  const annotated = Boolean(weeks.note)
  const annual = weeks.annualizedPct == null
    ? { text: '样本不足', cls: 'text-ink2', title: weeks.note || '样本不足' }
    : {
        text: fmtPct(weeks.annualizedPct) + (annotated ? `（外推自 ${weeks.count} 周）` : ''),
        cls: pnlCls(weeks.annualizedPct),
        title: annotated ? weeks.note : '',
      }
  const shown = label === '平均周收益率' ? geo : annual
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-ink2">{label}</dt>
      <dd className={cn('mt-0.5 truncate text-[12px] font-semibold tabular-nums', shown.cls)} title={shown.title || undefined}>
        {shown.text}
      </dd>
    </div>
  )
}

/** 账户右侧入口规则小字（A 生成预测次日开盘买入 / B 跌破预测区间后买入） */
const ACCT_DESC: Record<string, string> = { A: '生成预测次日开盘买入', B: '跌破预测区间后买入' }

function AccountCard({ acct, state, meta }: { acct: PfAccount; state: PortfolioState; meta: PfMarketMeta }) {
  const cum = acct.equity.value - INITIAL_CASH
  const wc = acct.weekChange
  const ccy = acct.currency ?? meta.ccy
  // 指标键由后端以 'A'|'B' 命名；账户 id 可能带市场前缀→ 后缀归一取键
  const m = bySuffix(state.metrics as unknown as Record<string, { weeks: PfWeekMetrics }> | null, acct.id)
  const label = ACCOUNT_LABELS[acctSuffix(acct.id)] ?? acct.name
  const desc = ACCT_DESC[acctSuffix(acct.id)] ?? null
  // C：快照日与持仓定价日不同时并标（markLagOf 单点收口，与顶部 bar 同源）
  const mark = markLagOf(acct.equity)
  // 基准起账日：从契约取，替代「vs 基准」title 里硬编码的 （缺省只报「起账日」）
  const bDate = state.benchmark?.baselineDate
  return (
    <section className="border border-rule bg-paper p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <h3 className="text-[12px] font-bold text-ink">{label}</h3>
        {desc && <span className="text-[11px] text-ink2">{desc}</span>}
        <span className="text-[11px] text-ink2" title={mark.title}>
          {ccy} · 收盘 {fmtDateMD(acct.equity.barDate)}{mark.suffix}
        </span>
      </div>
      <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-lg font-bold tabular-nums text-ink" title={`模拟盘净值 · 每天收盘后计算 · 本币 ${ccy}`}>
          {fmtMoneyIn(acct.equity.value, ccy)}
        </span>
        {wc.sufficient ? (
          // 可见窗口标注「（本周）」+ title 说明本行取值的两个口径。缘起：实测复核把本行读成
          // 「当日」（卡片上并排四个百分数没有就近标注）。 口径批（后端 712aa15，当前锚点改
          // 读时重算）：原 title 三句（快照口径 / 与末点读时重算不同源 / 可差零点几个百分点）全部成假话
          // ——本行现在的当前腿与账户卡净值、图上末点、累计盈亏是同一个数，周窗口内的图上末段涨跌逐元
          // 等于本行；故重写为「当前净值对比上周收盘锚点」，末点尚未到最新收盘日时的冻结回退一并写明。
          <span
            className={cn('text-[12px] font-semibold tabular-nums', pnlCls(wc.pct))}
            title="本周环比 = 当前净值（读时重算，与账户卡净值、图上末点同源；末点尚未到最新收盘日时为该日冻结快照）对比上周收盘锚点（该锚点为当日冻结快照、不回溯）；0 表示与上周持平"
          >
            {arrowOf(wc.pct)} {fmtPct(wc.pct)}（{fmtSignedAmt(wc.amount)}）
            <span className="ml-1 text-[11px] font-normal text-ink2">（本周）</span>
          </span>
        ) : (
          <span className="text-[12px] font-semibold text-ink2" title="2026-09-04 起账第一周，暂无上周快照可对比">起始周 · —</span>
        )}
        <span
          className={cn('border border-rule px-1.5 text-[11px] tabular-nums', pnlCls(cum))}
          title={`累计盈亏 = 当前权益 − 期初本金 100,000 ${ccy}（费用忽略）`}
        >
          {arrowOf(cum)} 累计 {fmtSignedAmt(cum)}（{fmtPct((cum / INITIAL_CASH) * 100)}）
        </span>
      </div>
      <p className="mt-1 text-[11px] leading-4 text-ink2">
        现金 {fmtMoneyIn(acct.equity.cash, ccy)} · 持仓市值 {fmtMoneyIn(acct.equity.positionsValue, ccy)}
      </p>
      <dl className={cn('mt-2 grid grid-cols-2 gap-x-2 gap-y-1 border-t border-rule pt-2', m && 'sm:grid-cols-4')}>
        <div className="min-w-0">
          <dt className="text-[11px] text-ink2">vs {meta.benchShort}</dt>
          {/* A：原 title「同期买入持有的收益差（同起）」易读成两线
 点位差（读者把图上两端点相减会得另一个数）。口径实为【同一对周锚点】的涨幅差——基准按起账日
 开盘买入（首点非 100,000，见图注），且两端各按 2 位小数取整后相减，故与「两线直接相除」可差
 0.01pct（读者复算时要能对上这一步）。
 窗口标注常驻可见（先例：「（本周 · 周初→现价）」）——实测实测：不标窗口时读者会拿旁边
 的「累计盈亏」去比基准的起账日至今涨幅，算出另一个数（+0.15 vs 卡片 +1.31）。
 口径批（后端 712aa15）：两腿不再取冻结周快照——账户腿 = 读时重算净值、基准腿 =
 最近收盘折算（未到最新收盘日的腿才回退该日冻结快照），原「同一对周快照」措辞随之作废；基准
 买入日也从硬编码 改读契约（换市场/换起账日不再留死日期）。 */}
          <dd
            className={cn('mt-0.5 text-[12px] font-semibold tabular-nums', pnlCls(acct.vsBenchmarkPct))}
            title={`本周净值涨幅 − ${meta.bench}同期涨幅（同一对周锚点：本账户为读时重算净值、基准为最近收盘折算，未到最新收盘日的腿取该日冻结快照；两者各保留 2 位小数后相减，故与两线直接相除可差 0.01pct；基准按${bDate ? ` ${bDate} ` : '起账日'}开盘买入，首点非 100,000——见三线净值图注）`}
          >
            {arrowOf(acct.vsBenchmarkPct ?? 0)} {fmtPct(acct.vsBenchmarkPct, 2, 'pct')}
            <span className="ml-1 text-[11px] font-normal text-ink2">（本周）</span>
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[11px] text-ink2">已平仓</dt>
          <dd className="mt-0.5 text-[12px] font-semibold tabular-nums text-ink">{acct.closedCount} 笔</dd>
        </div>
        {/* B 买入达标率指标删除（机制数据对扫读者低价值，入口规则小字已承载 B 盘语义） */}
        {m && (
          <>
            <MetricCell label="平均周收益率" weeks={m.weeks} />
            <MetricCell label="年化收益率" weeks={m.weeks} />
          </>
        )}
      </dl>
    </section>
  )
}

/** 当前持仓 · 持仓贡献表（只对开放仓，A/B 同表分组；占浮盈列移除——分母混算正负抵消，
 * 合计行保留全部开放仓浮盈合计；表加入场日（合并进「入场」列：MM/DD + 价格）；股票名链接个股页。
 * 用户实报（持股数不透明）：加「股数」独立列（入场之后/现价之前，千分位整数股））。 */
function PositionTable({ state, market }: { state: PortfolioState; market: string }) {
  const A = state.accounts.find((a) => acctSuffix(a.id) === 'A')
  const B = state.accounts.find((a) => acctSuffix(a.id) === 'B')
  const aSlots = (A?.slots ?? []).slice(0, 5)
  const bSlots = (B?.slots ?? []).slice(0, 5)
  const bOpenNoSlot = state.trades.filter(
    (t) => acctSuffix(t.accountId) === 'B' && t.status === 'open' && !bSlots.some((s) => s.ticker === t.ticker),
  )
  // 行：A/B 槽位（端 slotOf 通用，B 同结构）→ 前端 bRows 不再是 null 硬编码
  // B 开放仓但槽位缺失的兜底行：现价/盈亏额诚实显「—」不造假数。
  const rows = aSlots.map((s) => {
    const base = slotBaseline(s, state.trades, A!.id)
    return {
      acct: 'A', ticker: s.ticker, name: s.name,
      entry: s.entryPrice, mark: s.markPrice, entryDate: slotEntryDate(s, state.trades, A!.id),
      shares: slotShares(s, state.trades, A!.id),
      baseClose: base.close, baseDate: base.date,
      pct: s.pnlPct, amt: slotPnlAmount(s, state.trades, A!.id),
    } as const
  })
  const bRows = [
    ...bSlots.map((s) => {
      const base = slotBaseline(s, state.trades, B!.id)
      return {
        acct: 'B', ticker: s.ticker, name: s.name,
        entry: s.entryPrice, mark: s.markPrice, entryDate: slotEntryDate(s, state.trades, B!.id),
        shares: slotShares(s, state.trades, B!.id),
        baseClose: base.close, baseDate: base.date,
        pct: s.pnlPct, amt: slotPnlAmount(s, state.trades, B!.id),
      } as const
    }),
    ...bOpenNoSlot.map((t) => ({
      acct: 'B', ticker: t.ticker, name: t.name ?? t.ticker,
      entry: t.entry?.price ?? null, mark: null, entryDate: t.entry?.barDate ?? null,
      shares: t.entry?.shares ?? null,
      baseClose: t.signal?.baselinePrice ?? null, baseDate: t.signal?.baselineDate ?? null, pct: null, amt: null,
    } as const)),
  ]
  const all = [...rows, ...bRows]
  // 占浮盈列移除（分母混算正负抵消，展示误导；A+B 开放仓浮盈合计仍保留在合计行）
  const floats = all.map((r) => r.amt).filter((v): v is number => v != null)
  const sumF = floats.reduce((a, b) => a + b, 0)

  if (!all.length) {
    // S18：「空仓本身是发现」卖点话术从可见层删除；「无信号不造单」诚实骨架保留进 tooltip。
    return <p className="border border-rule bg-paper2/50 px-2.5 py-2 text-[11px] text-ink2" title="无合格信号不造单">暂无持仓</p>
  }
  return (
    <div className="mt-1.5">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[700px] border-collapse text-[11px]">
          <thead>
            <tr className="border-b border-rule text-left text-[11px] text-ink2">
              <th className="py-1 pr-2 font-normal">账户</th>
              <th className="py-1 pr-2 font-normal">名称</th>
              {/* D11：列内值 = baseline_date + 参考价 → 表头与数据对齐为
 「参考日」（原「预测日」与 baseline_date 语义错位） */}
              <th className="py-1 pr-2 font-normal" title="信号生成于信号参考日（baseline_date）——列内为该日期与参考价（= 信号价，与裁决同源）">参考日</th>
              <th className="py-1 pr-2 font-normal" title="入场日 + 当日成交价（复权口径）">入场</th>
              <th className="py-1 pr-2 font-normal" title="买入股数（整数股；港股已含每手乘数，A股按买入整手）">股数</th>
              <th className="py-1 pr-2 font-normal">现价</th>
              <th className="py-1 pr-2 font-normal">收益率</th>
              <th className="py-1 pr-2 font-normal" title="现价相对预测价的涨跌（与「入场」无关，反映预测方向兑现程度）">预测至今</th>
              <th className="py-1 pr-2 font-normal">盈亏额（本币）</th>
            </tr>
          </thead>
          <tbody>
            {all.map((r, i) => {
              const amt = r.amt
              // 预测至今 = (现价 − 预测价) / 预测价；预测价缺失 → null（不显假数）
              const sinceBase = r.mark != null && r.baseClose != null
                ? ((r.mark - r.baseClose) / r.baseClose) * 100
                : null
              // 名称列按市场口径（ax → 代码；hk/cn → name_zh ?? name），与 bar 槽位/历史交易同规则
              const d = displayName(r, market)
              return (
                <tr key={`${r.acct}-${r.ticker}-${i}`} className="border-b border-rule last:border-b-0">
                  <td className="py-1 pr-2 font-semibold text-ink2">{r.acct === 'A' ? '[A]' : '[B]'}</td>
                  <td className="max-w-[10rem] py-1 pr-2 font-semibold">
                    <Link
                      to={`/terminal/${market}/stock/${r.ticker}`}
                      className="block truncate text-ink transition hover:underline"
                      title={d === r.ticker ? `${r.ticker} → 个股页` : `${d}（${r.ticker}）→ 个股页`}
                    >
                      {d}
                    </Link>
                  </td>
                  <td className="py-1 pr-2 tabular-nums text-ink2">
                    {r.baseClose != null ? `${r.baseDate ? `${fmtDateMD(r.baseDate)} ` : ''}${fmtPrice(r.baseClose)}` : '—'}
                  </td>
                  <td className="py-1 pr-2 tabular-nums text-ink2">
                    {r.entry != null ? `${r.entryDate ? `${fmtDateMD(r.entryDate)} ` : ''}${fmtPrice(r.entry)}` : '—'}
                  </td>
                  <td className="py-1 pr-2 tabular-nums text-ink2">
                    {r.shares != null && Number.isFinite(r.shares) ? fmtNum(r.shares, 0) : '—'}
                  </td>
                  <td className="py-1 pr-2 tabular-nums text-ink2">{r.mark != null ? fmtPrice(r.mark) : '—'}</td>
                  <td className={cn('py-1 pr-2 tabular-nums', r.pct == null ? 'text-ink2' : pnlCls(r.pct))}>
                    {r.pct == null ? '—' : `${arrowOf(r.pct)} ${fmtPct(r.pct)}`}
                  </td>
                  <td className={cn('py-1 pr-2 tabular-nums', sinceBase == null ? 'text-ink2' : pnlCls(sinceBase))}>
                    {sinceBase == null ? '—' : `${arrowOf(sinceBase)} ${fmtPct(sinceBase)}`}
                  </td>
                  <td className={cn('py-1 pr-2 tabular-nums', amt == null ? 'text-ink2' : pnlCls(amt))}>
                    {amt == null ? '—' : `${arrowOf(amt)} ${fmtSignedAmt(amt)}`}
                  </td>
                </tr>
              )
            })}
            {floats.length > 0 && (
              <tr className="border-t border-rule">
                <td className="py-1 pr-2 text-[11px] text-ink2" colSpan={8}>全部开放仓</td>
                {/* 原此处内联 `sumF >= 0 ? '+' : ''` 是第四处自成一套的符号判定
 （真值式），已收口到 fmtSignedAmt（展示值判据）——合计恰为 0 时不再多打一个 + 号。 */}
                <td className={cn('py-1 pr-2 tabular-nums font-semibold', pnlCls(sumF))}>{arrowOf(sumF)} {fmtSignedAmt(sumF, 2, 2)}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {/* B：表注说清「展示价 / 原始价」两个口径——原页底那句讲的是
 「入场价 − 信号价」，与读者在此核对的「逐账户合计 ≠ 该账户累计盈亏」（差额全来自展示价
 舍入，如 6,000 股 × 半位 = 数元）无关。合计行含 A+B，故不与单个账户「累计盈亏」对应
 （读者拿合计行减单账户会算出错位的差额——表注里写明，避免又一处解释错对象）。 */}
      <p
        className="mt-1 text-[11px] leading-4 text-ink2"
        title="本表金额 = 股数 ×（展示现价 − 展示入场价），现价/入场价按展示精度舍入（≥1 元 2 位、<1 元 4 位）；净值与收益分解 = Σ 股数 ×（原始现价 − 原始入场价），不按展示舍入。核对法：按账户把本表各行相加，与该账户卡「累计盈亏」比——差额 = 股数 × 舍入差（低单价、大股数放大）；合计行是 A+B 全部开放仓，不等于单个账户的「累计盈亏」。"
      >
        盈亏额按展示价（≥1 元 2 位小数、低于 1 元 4 位）计算；净值与收益分解按未舍入原始价计算——同一账户两处对不上时，差额 = 股数 × 价格舍入差（数元级）；合计行含 A+B 两账户，不与单个账户「累计盈亏」对应。
      </p>
    </div>
  )
}

function VerdictBadge({ v }: { v: PfTrade['signal']['verdict'] }) {
  if (!v?.status) return <span className="text-[11px] text-ink2">待裁决</span>
  const label = v.status === 'hit' ? '命中' : v.status === 'partial' ? '部分' : '未中'
  // .seal 三档（index.css 印章：hit brass / partial ink2 / miss ink）——裁决族只落在交易行
  return <span className={cn('seal', v.status)}>{label}</span>
}

function TradeRow({ t, market }: { t: PfTrade; market: string }) {
  const st = STATUS_LABELS[t.status] ?? t.status
  const sig = t.signal
  const dir = DIRECTION_META[sig.direction as 'up' | 'down' | 'flat'] ?? DIRECTION_META.up
  const exitRule = t.exit?.rule === 'early-down' ? '提前平仓（看跌信号次日开盘）' : t.exit?.rule === 't5-close' ? '按计划卖出（持有第 5 个交易日收盘）' : (t.exit?.rule ?? '—')
  const b = t.B
  // 名称按市场口径（ax → 代码；hk/cn → name_zh ?? name）；ax 时名称=代码，只显一次避免重复
  const d = displayName(t, market)
  const dTicker = d === t.ticker
  return (
    <details className="border border-rule bg-paper2/50 px-2.5 py-1.5">
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
        <span className="border border-rule px-1 text-[11px] leading-4 text-ink2">{st}</span>
        {/* 历史交易股票名/ticker 可点进个股页（同持仓表口径，market tab） */}
        <Link
          to={`/terminal/${market}/stock/${t.ticker}`}
          className="font-semibold text-ink transition hover:underline"
          title={dTicker ? `${t.ticker} → 个股页` : `${d} → 个股页`}
        >
          {d}
        </Link>
        {!dTicker && (
          <Link
            to={`/terminal/${market}/stock/${t.ticker}`}
            className="text-[11px] tabular-nums text-ink2 transition hover:underline"
            title={`${d}（${t.ticker}）→ 个股页`}
          >
            {t.ticker}
          </Link>
        )}
        {t.pnl && t.pnl.amount != null ? (
          <span
            className={cn('text-[12px] font-semibold tabular-nums', pnlCls(t.pnl.pct))}
            title="全程收益（入场 → 平仓，含上周浮亏）——与「本周收益分解」的周窗口口径不同"
          >
            {arrowOf(t.pnl.pct!)} {fmtPct(t.pnl.pct)}（{fmtSignedAmt(t.pnl.amount)}）
            {/* ：窗口标签紧贴主数字——与「本周收益分解」
 的周窗口互斥标注（ink2 / 10px / 不占粗体，标注不抢主数字） */}
            <span className="ml-1 whitespace-nowrap text-[11px] font-normal text-ink2">（全程 · 入场→平仓）</span>
          </span>
        ) : t.status === 'open' ? (
          <span className="text-[11px] text-ink2">持仓中 · 盈亏待出场</span>
        ) : null}
        {t.gap != null && <span className="text-[11px] tabular-nums text-ink2">入场偏差 {fmtPct(t.gap)}</span>}
        {b && (
          b.triggerDay != null
            ? <span className="text-[11px] text-ink2">第 {b.triggerDay} 天触发</span>
            : <span className="text-[11px] text-ink2">未触发作废</span>
        )}
        {t.skipReason && <span className="text-[11px] text-ink2">{SKIP_LABELS[t.skipReason] ?? whitenReason(t.skipReason) ?? t.skipReason}</span>}
      </summary>
      <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-rule pt-1.5 sm:grid-cols-3">
        <div>
          <span className="text-[11px] text-ink2">信号</span>
          <div className="text-[11px] leading-4 text-ink">
            <span className={cn('mr-1 border px-1 py-px text-[11px] font-bold', dir.cls)}>{dir.label}</span>
            参考价 {fmtPrice(sig.baselinePrice)}（{fmtDateMD(sig.baselineDate)}）· 生成 {sig.generatedAt.slice(5, 10).replace('-', '/')} · {sig.horizonDays ?? '—'} 日
          </div>
        </div>
        <div>
          <span className="text-[11px] text-ink2">裁决</span>
          <div className="flex items-center gap-1.5 text-[11px] leading-4 text-ink">
            <VerdictBadge v={sig.verdict} />
            {sig.verdict?.gradedAt && (
              <span className="text-ink2">{fmtDateMD(sig.verdict.gradedAt)} · {fmtPct(sig.verdict.actualPct)}</span>
            )}
          </div>
        </div>
        {t.entry?.barDate ? (
          <div>
            <span className="text-[11px] text-ink2">入场</span>
            <div className="text-[11px] leading-4 text-ink">
              {fmtDateMD(t.entry.barDate)} {t.entry.field === 'open' ? '开盘' : t.entry.field} {fmtPrice(t.entry.price)} · {fmtNum(t.entry.shares, 0)} 股 / {fmtNum(t.entry.budget, 0)}
            </div>
          </div>
        ) : (
          <div>
            <span className="text-[11px] text-ink2">入场</span>
            <div className="text-[11px] leading-4 text-ink2">未入场（{SKIP_LABELS[t.skipReason ?? ''] ?? whitenReason(t.skipReason) ?? t.skipReason ?? t.status}）</div>
          </div>
        )}
        {t.exit?.barDate ? (
          <div>
            <span className="text-[11px] text-ink2">出场</span>
            <div className="text-[11px] leading-4 text-ink">
              {fmtDateMD(t.exit.barDate)} · {exitRule} · {fmtPrice(t.exit.price)}
            </div>
          </div>
        ) : (
          <div>
            <span className="text-[11px] text-ink2">出场</span>
            <div className="text-[11px] leading-4 text-ink2">{t.status === 'closed' ? '—' : '待到期/触发'}</div>
          </div>
        )}
        {b && (
          <div>
            <span className="text-[11px] text-ink2">B 档触发日</span>
            <div className="text-[11px] leading-4 text-ink">
              {b.triggerDay != null ? `信号出现后第 ${b.triggerDay} 个交易日触发买入` : '未满足买入条件 → 信号作废，不参与'}
            </div>
          </div>
        )}
      </div>
    </details>
  )
}

/** 过去带 · 收益归因（本周分解；端 attribution 派生——缺失显「归因数据生成中」，B11 无假数） */
function AttributionSection({ attr, state, meta, market }: { attr: PfAttribution | null | undefined; state: PortfolioState; meta: PfMarketMeta; market: string }) {
  const ccyOf = (acctId: string) => state.accounts.find((a) => acctSuffix(a.id) === acctSuffix(acctId))?.currency ?? meta.ccy
  if (!attr || !attr.accounts.length) {
    return (
      <p className="border border-dashed border-rule bg-paper2/50 px-2.5 py-2 text-[11px] leading-5 text-ink2">
        归因数据生成中：本周收益按股分解将在后端派生完成后显示（无近似推算）。
      </p>
    )
  }
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-x-3 gap-y-0.5">
        {attr.accounts.map((a) => {
          const label = ACCOUNT_LABELS[acctSuffix(a.id)] ?? a.id
          const ccy = ccyOf(a.id)
          return (
            <span key={a.id} className="text-[11px] leading-5 text-ink">
              {label}：本周{' '}
              <span className={cn('tabular-nums font-semibold', pnlCls(a.total))}>{arrowOf(a.total)} {fmtMoneyIn(a.total, ccy)}</span>
              {' '}· 已实现 <span className={cn('tabular-nums', pnlCls(a.realized))}>{arrowOf(a.realized)} {fmtMoneyIn(a.realized, ccy)}</span>
              {' '}· 未实现 <span className={cn('tabular-nums', pnlCls(a.unrealized))}>{arrowOf(a.unrealized)} {fmtMoneyIn(a.unrealized, ccy)}</span>
            </span>
          )
        })}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] border-collapse text-[11px]">
          <thead>
            <tr className="border-b border-rule text-left text-[11px] text-ink2">
              <th className="py-1 pr-2 font-normal" title={attr.week ? `本周窗口 ${attr.week.from} → ${attr.week.to}（周初 → 平仓/现价；与「已成交交易」的全程收益不同口径）` : undefined}>账户</th>
              <th className="py-1 pr-2 font-normal">ticker</th>
              <th className="py-1 pr-2 font-normal" title="本周窗口（周初 → 平仓）内的已实现盈亏——与「已成交交易」的全程收益（入场 → 平仓）不同口径">已实现</th>
              <th className="py-1 pr-2 font-normal" title="本周窗口内的浮动变动（周初 → 现价；本周新开仓按入场价起算）——与「已成交交易」的全程收益不同口径">未实现</th>
              <th className="py-1 pr-2 font-normal" title="本周窗口合计 = 已实现 + 未实现（周初 → 平仓/现价）——不是入场以来的全程收益，两者口径不同">合计</th>
              <th className="py-1 pr-2 font-normal" title="占本周 = 该股归因额 ÷ Σ|全部归因额|（分母为绝对权重合计，非周净变动——周净变动被同日再投资回撤抵消时不为其分母；每账户独立计数）；归因额本身是本周窗口变化，非全程收益">
                占本周
                {/* ：分母口径紧贴列名（<640px 降 脚注） */}
                <span className="ml-1 hidden whitespace-nowrap text-[11px] text-ink2 sm:inline">分母=Σ|归因|</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {attr.accounts.flatMap((a) => {
              // W-3 占本周（总表 v1 W-3； 用户实报修复）
              // 原分母 = a.total（周净变动）——净变动被同日再投资回撤吞噬时荒谬值
              // （AX-A：ILU 353.88 / 43.95 = 805%）。现分母 = Σ|全部归因额|（Σ|realized|+Σ|unrealized|，
              // 绝对权重；每账户独立分母），分子带符号——表达「该股对本周归因总谱的相对重要性」；
              // 分母 ≤ 0/异常 → 「—」（不顿 NaN）；净贡献类表述在列头 title 消歧（分母非周净变动）。
              const denomAbs = a.rows.reduce((s, r) => s + Math.abs(r.realized ?? 0) + Math.abs(r.unrealized ?? 0), 0)
              return a.rows.map((r, i) => {
                const relz = r.realized
                const unrlz = r.unrealized
                const tot = (relz ?? 0) + (unrlz ?? 0)
                const share = denomAbs > 0 ? (tot / denomAbs) * 100 : null
                // 名称按市场口径（ax → 只显代码；hk/cn → 代码+中文名），与持仓表/历史交易同规则
                const d = displayName(r, market)
                return (
                  <tr
                    key={`${a.id}-${r.ticker}-${i}`}
                    className="border-b border-rule last:border-b-0"
                    title={`${r.ticker} · 本周窗口（${attr.week ? `${attr.week.from} → ${attr.week.to}` : '周初 → 平仓/现价'}）内的盈亏变化——与「已成交交易」的全程收益（入场 → 平仓）不同口径`}
                  >
                    <td className="py-1 pr-2 font-semibold text-ink2">{acctSuffix(a.id)}</td>
                    <td className="py-1 pr-2 tabular-nums text-ink">{r.ticker}{d !== r.ticker ? ` ${d}` : ''}</td>
                    {/* 判据已收口进 pnlCls（按展示值判方向），原 `relz === 0 ? 'text-ink2'`
 的第二重 `=== 0` 判定冗余且只覆盖「恰为 0」（漏「四舍五入后为 0」）——删去。 */}
                    <td className={cn('py-1 pr-2 tabular-nums', relz == null ? 'text-ink2' : pnlCls(relz))}>
                      {relz == null ? '—' : fmtSignedAmt(relz)}
                    </td>
                    <td className={cn('py-1 pr-2 tabular-nums', unrlz == null ? 'text-ink2' : pnlCls(unrlz))}>
                      {unrlz == null ? '—' : fmtSignedAmt(unrlz)}
                    </td>
                    <td className={cn('py-1 pr-2 tabular-nums', pnlCls(tot))}>
                      {arrowOf(tot)} {fmtSignedAmt(tot)}
                      {/* 窗口标签（<640px 降 ——表体 min-w-[520px] 已横滚，标注让位主数字，
 区块脚注常驻承载同一口径） */}
                      <span className="ml-1 hidden whitespace-nowrap text-[11px] font-normal text-ink2 sm:inline">（本周 · 周初→现价）</span>
                    </td>
                    {/* digits=1：本列数字按 fmtPct(share, 1) 渲染 → 着色/箭头必须同取 1 位展示值（同源同档） */}
                    <td className={cn('py-1 pr-2 tabular-nums', share == null ? 'text-ink2' : pnlCls(share, 1))}>
                      {share == null ? '—' : `${arrowOf(share, 1)} ${fmtPct(share, 1)}`}
                    </td>
                  </tr>
                )
              })
            })}
          </tbody>
        </table>
      </div>
      {/* ：占本周分母口径常驻可见——「不是收益率」
 一句直接拦截 805% 类误读；hairline 与表体分隔。守恒明细（±0.01）留 title。 */}
      <p
        className="mt-1 border-t border-rule pt-1 text-[11px] leading-4 text-ink2"
        title="口径：已实现 = 本周平仓笔盈亏按股分组；未实现 = 持仓浮动变动（本周新开仓按入场价起算）；复权口径；Σ已实现 + Σ未实现 = 该账户本周变动（±0.01 舍入）；占本周分母 = Σ|归因额|（绝对权重，非周净变动）"
      >
        未实现含本周新开仓（按入场价起算）· 复权口径{attr.week ? ` · ${attr.week.from} → ${attr.week.to}` : ''} · 占本周分母 = Σ|归因|（绝对权重，非周净变动，不是收益率）
      </p>
    </div>
  )
}

function GapStatsCard({ id, g }: { id: 'A' | 'B'; g: PortfolioState['gapStats']['A'] }) {
  // S11：46 字机制说明从常驻行下沉 title——卡面只留数字
  // 「执行滑点」内部词同步白化；防误导口径（B 盘规则）保留进 title（诚实不删削减）。
  const meaning = id === 'A'
    ? '口径：买入价相对信号当天参考价的偏离——正值 = 买贵了，负值 = 买便宜了'
    : '口径：B 盘按「收盘价低于 AI 预估下限才买入、次日开盘价成交」，价差可正可负'
  return (
    <div className="border border-rule bg-paper2/50 p-2.5">
      <h4 className="text-[11px] font-semibold text-ink">{ACCOUNT_LABELS[id]}</h4>
      {g ? (
        <>
          <p className="mt-1 text-[12px] tabular-nums text-ink" title={meaning}>
            笔数 {g.count} · 平均 <span className="text-ink2">{fmtPct(g.avg)}</span> · 中位 <span className="text-ink2">{fmtPct(g.median)}</span>
          </p>
          {/* n=1 样本诚实态——单笔不做统计故事 */}
          {g.count === 1 && <p className="mt-1 text-[11px] leading-4 text-ink2">仅 1 笔，统计意义弱</p>}
        </>
      ) : (
        <p className="mt-1 text-[11px] text-ink2" title={meaning}>暂无已入场笔数</p>
      )}
    </div>
  )
}

/**
 * 当日操作汇总行（用户三连问「获利去向」治本展示——三带区上方一行，空态不渲染）：
 * 口径 = 最近一个存在交易的交易日（opDay = max(entry/exit barDate ≤ asOf)；asOf 之后
 * 无新交易时行内带日期，绝不把旧日数据冒充「今日」）。全部字段来自现有契约，零后端改动：
 * - 卖出 = status closed 且 exit.barDate == opDay；回收 = Σ(入场 budget + pnl.amount)
 * （同一笔资金回流两端可直加；budget 缺失退 shares × exit.price）；盈亏 = Σ pnl.amount；
 * - 买入 = entry.barDate == opDay；投入 = Σ entry.budget；
 * - 新仓当日浮动 W = Σ (槽位 markPrice − entry.price) × shares，只对「今日入场且仍持仓、
 * 槽位带现价」的笔（其余不猜、不显假数——与持仓贡献表同源口径）；
 * - V（合计权益变化）需前一 barDate 快照，契约未携 → 不在此行展示（权益总变见三线净值曲线）。 */
function TodayOpsRow({ data, ccy }: { data: PortfolioState; ccy: string }) {
  const asOf = String(data.asOf ?? '')
  let opDay: string | null = null
  for (const t of data.trades) {
    const cs: string[] = []
    if (t.status === 'closed' && t.exit?.barDate) cs.push(t.exit.barDate)
    if (t.entry?.barDate) cs.push(t.entry.barDate)
    for (const c of cs) if (c && c <= asOf && (!opDay || c > opDay)) opDay = c
  }
  if (!opDay) return null
  const sells = data.trades.filter((t) => t.status === 'closed' && t.exit?.barDate === opDay)
  const buys = data.trades.filter((t) => t.entry?.barDate === opDay)
  const sellPnl = sells.reduce((s, t) => s + (Number.isFinite(Number(t.pnl?.amount)) ? Number(t.pnl!.amount) : 0), 0)
  // （总表 X-3）：回收 = 实际投入（股数 × 入场价）+ 已实现盈亏。
  // 旧实现用 entry.budget（= min(20,000, 当日开盘前现金) 的【计划上限】，通常 ≥ 实际投入）→ 回收虚高。
  const recover = sells.reduce((s, t) => s + recoverAmountOf(t), 0)
  const invest = buys.reduce((s, t) => s + (Number.isFinite(Number(t.entry?.budget)) ? Number(t.entry!.budget) : 0), 0)
  const markOf = new Map<string, number>()
  for (const a of data.accounts) {
    for (const s of a.slots ?? []) {
      if (Number.isFinite(s.markPrice)) markOf.set(`${acctSuffix(a.id)}:${s.ticker}`, s.markPrice)
    }
  }
  let floatAmt = 0
  let floatCount = 0
  for (const t of buys) {
    if (t.status !== 'open') continue
    const mark = markOf.get(`${acctSuffix(t.accountId)}:${t.ticker}`)
    const sh = Number(t.entry?.shares)
    const ep = Number(t.entry?.price)
    if (mark == null || !(sh > 0) || !Number.isFinite(ep)) continue
    floatAmt += (mark - ep) * sh
    floatCount++
  }
  const hasFloat = floatCount > 0
  // D3：浮动价 = 最新完整收盘 bar（≤asOf）——opDay < asOf 时该价并非
  // opDay 当日收盘，加窗口标注（不把 later 收盘冒充当日）。
  const floatWindow = opDay < asOf ? `（按 ${fmtDateMD(asOf)} 收盘）` : ''
  return (
    <p
      className="border border-rule bg-paper2/50 px-2.5 py-1.5 text-[11px] leading-5 text-ink2"
      title={`口径：按最近一个有交易的交易日（${opDay}）汇总已成交记录；回收 = 实际投入（股数 × 入场价）+ 已实现盈亏；计划投入 = 当日买入的计划上限（实际成交金额 ≤ 计划，按开盘价 × 股数）；新仓当日浮动 =（现价 − 入场价）× 股数，与持仓贡献表同源`}
    >
      <span className="font-semibold text-ink">当日（{fmtDateMD(opDay)}）</span>
      <span className="mx-1">：</span>
      {sells.length > 0 && (
        <span className="tabular-nums">
          卖出 <span className="font-semibold text-ink">{sells.length} 笔</span> · 回收 <span className="text-ink">{fmtMoneyIn(recover, ccy)}</span> · 盈亏{' '}
          <span className={cn('font-semibold tabular-nums', pnlCls(sellPnl))}>{arrowOf(sellPnl)} {fmtSignedAmt(sellPnl)}</span>
        </span>
      )}
      {sells.length > 0 && buys.length > 0 && <span className="mx-1 whitespace-pre text-ink2">{' ｜ '}</span>}
      {buys.length > 0 && (
        <span className="tabular-nums">
          买入 <span className="font-semibold text-ink">{buys.length} 笔</span> · 计划投入 <span className="text-ink">{fmtMoneyIn(invest, ccy)}</span>
        </span>
      )}
      {(sells.length > 0 || buys.length > 0) && hasFloat && <span className="mx-1 whitespace-pre text-ink2">{' ｜ '}</span>}
      {hasFloat && (
        <span className="tabular-nums">
          新仓当日浮动{floatWindow} <span className={cn('font-semibold tabular-nums', pnlCls(floatAmt))}>{arrowOf(floatAmt)} {fmtSignedAmt(floatAmt)}</span>
        </span>
      )}
    </p>
  )
}

export default function VirtualPortfolioPanel() {
  const [sp, setSp] = useSearchParams()
  // 市场 tab（AC-15）：URL ?market=hk|cn|ax 持久分享（URL 即状态）；未知/缺省 = 默认港股
  const meta = marketOf(sp.get('market'))
  const { data, loading, mock } = useVirtualPortfolio(meta.id)
  const setMarket = (id: PfMarket) => {
    setSp((prev) => {
      const next = new URLSearchParams(prev)
      if (id === 'hk') next.delete('market')
      else next.set('market', id)
      return next
    })
  }

  return (
    <div className="space-y-3 px-4 py-4">
      {/* 市场切换：三 tab 默认港股；切换 = 换 ?market= 整视图重取（曲线/清单/指标/队列/触发率全随市场，
 不做跨市场混合/汇总；顶部 bar 恒 hk 与当前 tab 无关） */}
      <nav aria-label="市场切换" className="flex flex-wrap items-center gap-1.5">
        {PF_MARKETS.map((mm) => {
          const active = mm.id === meta.id
          return (
            <button
              key={mm.id}
              type="button"
              onClick={() => setMarket(mm.id)}
              aria-pressed={active}
              title={`切换到${mm.label}（本币 ${mm.ccy} · 基准 ${mm.bench}）`}
              className={cn(
                // 选中态去 bg-brass/20 底（brass 文字于纸底对比 4.12→5.40
                // C.3 定案）——选中语义由 border-brass + 字重承载
                'rounded-full border px-3 py-1 text-[12px] transition',
                active ? 'border-brass font-semibold text-brass' : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
              )}
            >
              {mm.label}
            </button>
          )
        })}
      </nav>

      {loading ? (
        <p className="py-6 text-[12px] text-ink2">正在读取{meta.label}虚拟盘…</p>
      ) : !data ? (
        // S19：删「端点未就绪/契约形状」开发黑话与「自动恢复」承诺；mock 链接只留 token。
        <div className="py-2">
          <p className="border border-rule bg-paper2/50 p-3 text-[12px] leading-5 text-ink2">
            虚拟盘数据暂不可用，请稍后重试。
            <span className="ml-1 text-[11px]">本地预览
              <Link to="/portfolio/virtual?mock=full" className="text-blue"> ?mock=full </Link>
            </span>
          </p>
        </div>
      ) : data.status === 'init' || data.accounts.length === 0 ? (
        <>
          {/* 新市场空账本诚实态（首月零笔属预期，不伪造曲线/净值） */}
          <p className="border border-rule bg-paper2/50 p-3 text-[12px] leading-5 text-ink2">
            暂无交易 · 账本已起算（2026-09-04 起账 · 本币 {meta.ccy}）：首次记录生成后随数据同步上线，不显示伪造曲线/净值。
          </p>
          <Disclaimer gate={data.gate} />
        </>
      ) : (
        <>
          {mock && (
            <p className="border border-rule bg-paper2/50 px-2.5 py-1.5 text-[11px] text-ink2">
              演示数据（URL 带 ?mock=full|sparse）：接口接入前的预览数据，非真实账本；去掉参数即读真实数据。
            </p>
          )}

          <BandToc />

          {/* 当日操作汇总：三带区上方恒显行（当天无交易不渲染；行内带日期）
 ——透明化「获利去向」，先于净值口径说明行（者是持仓口径注，不在事件流里） */}
          <TodayOpsRow data={data} ccy={meta.ccy} />

          {/* ── 桌面 ≥1024：左「当前持仓」右「三线净值」grid-cols-2；移动单列：三线净值 → 当前持仓（原序）──
 B：原说明行讲「入场价 − 信号价」，而读者在此核对的是
 「持仓贡献合计 ≠ 累计盈亏」——差额全部来自展示价舍入（见表注），原句解释错对象
 （比不解释更糟）→ 改写为净值构成口径；入场价/信号价的关系原文保留进 title（改正措辞）。 */}
          <p
            className="border border-rule bg-paper2/50 px-2.5 py-1.5 text-[11px] leading-4 text-ink2"
            title={`口径：净值 = 现金 + 持仓市值（持仓按未舍入原始价累加）；累计盈亏 = 净值 − 期初本金 ${fmtNum(INITIAL_CASH, 0)}，已平仓盈亏体现在现金里（见「已成交交易」）。持仓收益率按实际入场价算（非信号参考价）——入场价与参考价之差只反映在「收益率」与「预测至今」两列的差上，不是净值里的额外项。持仓贡献表只含未平仓且按展示价计算，与净值的舍入差见表注。`}
          >
            净值 = 现金 + 持仓市值（原始价）·「累计盈亏」= 净值 − 期初本金（含现金里的已平仓盈亏）· 持仓贡献表只含未平仓（按展示价，见表注）
          </p>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {/* 曲线卡 h-full（与左列当持仓等高，消灭行内下方空白；图表区 flex-1 吃满余高） */}
            <div className="h-full lg:order-2">
              <section aria-label="三线净值" className="flex h-full flex-col border border-rule bg-paper2/50 p-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {/* 末点读时重算：中间点=冻结快照、末点=当前值（A/B 取账户卡净值、
 基准按最近收盘折算—— 后端 2db610f 起 BENCH 同规则，图注同源）；
 A/B 首点 = 起账日收盘（当日已建仓，故 CN/AX 首点非 100,000——卡片「累计盈亏」
 锚在期初本金，两者差 = 首日已实现/浮动，读数时按此对照） */}
                  <h4
                    className="text-[12px] font-semibold text-ink"
                    title="每周最后一个交易日收盘记录一个点：中间点 = 当日冻结快照（不回溯）；末点 = 读时重算（A/B 取账户卡净值、基准按最近收盘折算，含最新收盘价），尚未到最新收盘日的末点保持该日冻结快照。A/B 线首点 = 起账日收盘净值（当日已建仓，故可能非 100,000）；卡片「累计盈亏」锚在期初本金 100,000——两者之差即首日建仓当日的结果。"
                  >
                    三线净值
                  </h4>
                  {(['A', 'B', 'BENCH'] as const).map((id) => (
                    <span key={id} className="flex items-center gap-1 text-[11px] text-ink2">
                      <span className="inline-block h-[3px] w-4" style={{ background: id === 'A' ? '#201D16' : id === 'B' ? '#5C5647' : '#D9D0BA' }} />
                      {id === 'BENCH' ? meta.benchLabel : ACCOUNT_LABELS[id]}
                    </span>
                  ))}
                </div>
                {/* benchLabel 传**短名**（恒指/沪深300/ASX）：右留白 PAD.r 只容得下 ~90 单位，
 长名（沪深300基准 97,833.15 = 95）实测越界被裁（见 EquityCurveChart PAD 注）；
 图例在上方已用全名（meta.benchLabel），此处不丢信息 */}
                <EquityCurveChart className="lg:min-h-0 lg:flex-1" curves={curvesForChart(data)} benchLabel={meta.benchShort} />
                <p className="mt-2 text-[11px] leading-4 text-ink2">
                  {benchCaptionOf(data, meta)}
                </p>
              </section>
            </div>
            <div className="lg:order-1">
            <Band band={BANDS[0]} defaultOpen>
              <div className="grid gap-3">
                {(['A', 'B'] as const).map((sfx) => {
                  const acct = data.accounts.find((a) => acctSuffix(a.id) === sfx)
                  return acct ? <AccountCard key={sfx} acct={acct} state={data} meta={meta} /> : null
                })}
              </div>
              <div className="mt-2">
                <h4 className="text-[11px] font-semibold text-ink" title="开放仓每仓：成本 = 股数×入场价；浮盈 = 股数×(现价−入场价)；现价 = 最近收盘（复权，与裁决同源）">
                  持仓贡献
                </h4>
                <PositionTable state={data} market={meta.id} />
              </div>
            </Band>
            </div>
          </div>

          {/* ── 历史交易 / 后续计划：桌面（≥1024）左右两列（左计划右历史）；移动单列按 DOM 序保持原顺序（先历史后计划）── */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="lg:order-2">
          {/* ── 历史交易 · 收益归因与记录（<1024 默认折叠）── */}
          <Band band={BANDS[1]}>
            <div className="space-y-3">
              <div>
                {/* 用户实报（中科曙光口径）：收益分解是「本周窗口」变化（周初→平仓/现价），
 与下方「已成交交易」的全程收益（入场→平仓，含上周浮亏）不同口径——两处表头与
 行 title 均标注窗口，中间加一行可见说明（触屏零 hover 可达）。 */}
                <h4
                  className="text-[11px] font-semibold text-ink"
                  title={`本周窗口（${data.attribution?.week ? `${data.attribution.week.from} → ${data.attribution.week.to}` : '周初 → 平仓/现价'}）内的盈亏变化——与「已成交交易」的全程收益（入场→平仓，含上周浮亏）不同口径`}
                >
                  本周收益分解
                </h4>
                <AttributionSection attr={data.attribution} state={data} meta={meta} market={meta.id} />
                {/* ：常驻可见（非 title/非折叠）——直接消解
 「同一只票一负一正」的误读（全程亏、本周赚可同时成立） */}
                <p className="mt-1 text-[11px] leading-4 text-ink2">
                  已成交 = 全程收益（入场 → 平仓，含上周浮亏）；收益分解 = 本周变化（周初 → 平仓/现价）。两者口径不同，全程亏、本周赚可同时成立。
                </p>
              </div>

              {/* 已成交记录（closed 簇：信号/裁决/入场出场对照）；只渲染已成交——等待入场/open/
 expired/skipped 不占历史段（用户实报「历史交易出现等待入场行」
 修复：历史交易 = 已成交记录；open 在「当前持仓」，waiting/expired/skipped 属
 排队/核对信息，不留展示面） */}
              <div className="space-y-1.5">
                <h4
                  className="text-[11px] font-semibold text-ink"
                  title="全程收益（入场→平仓，含上周浮亏）——每笔收益率 = 该笔入场到平仓的完整盈亏，与上方「本周收益分解」（周初→平仓/现价）口径不同"
                >
                  已成交交易（每笔可展开信号/裁决/入场出场对照）
                </h4>
                {(() => {
                  const closed = data.trades.filter((t) => t.status === 'closed')
                  if (!closed.length) return <p className="border border-rule bg-paper2/50 px-2.5 py-2 text-[11px] text-ink2">暂无已成交记录</p>
                  return (
                    <>
                      {(['A', 'B'] as const).map((id) => {
                        const rows = closed.filter((t) => acctSuffix(t.accountId) === id)
                        if (!rows.length) return null
                        return (
                          <div key={id}>
                            <h5 className="mb-1 text-[11px] font-semibold text-ink2">{ACCOUNT_LABELS[id]}</h5>
                            <div className="space-y-1.5">
                              {rows.map((t) => <TradeRow key={t.tradeId} t={t} market={meta.id} />)}
                            </div>
                          </div>
                        )
                      })}
                    </>
                  )
                })()}
              </div>

              {/* 缺口统计；用户化：改名 + 说明句 + n=1 诚实态 */}
              <section>
                <h4 className="text-[11px] font-semibold text-ink">买入价 vs 信号价</h4>
                <p className="mt-1 text-[11px] leading-4 text-ink2" title="缺口 = 买入价 − 信号价；正值 = 买贵了，负值 = 买便宜了（B 盘按收盘价低于 AI 预估下限才买入、次日开盘价成交，价差可正可负）">
                  买入价低于信号价=买便宜了（负值）；持有盈亏见持仓收益率
                </p>
                <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
                  <GapStatsCard id="A" g={data.gapStats?.A ?? null} />
                  <GapStatsCard id="B" g={data.gapStats?.B ?? null} />
                </div>
              </section>
            </div>
          </Band>
          </div>

          {/* ── 后续计划 · 操作队列（<1024 默认折叠）── */}
          <div className="lg:order-1">
          <Band band={BANDS[2]}>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-[11px] text-ink2" title="计划队列按记账引擎规则排期，非建议；执行以当日实际行情/信号为准（顺延/作废规则见交易清单）">
                计划队列 · 非建议 · 以当日实际数据为准
              </span>
            </div>
            <FutureOpsSection ops={data.pendingOps ?? []} asOf={data.asOf} ccy={meta.ccy} market={meta.id} />
          </Band>
          </div>
          </div>

          <Disclaimer gate={data.gate} />
        </>
      )}
    </div>
  )
}

function Disclaimer({ gate }: { gate?: PfGate }) {
  return (
    <section aria-label="免责声明" className="border border-rule bg-paper2/50 p-3">
      <p className="text-[12px] font-semibold leading-5 text-ink">{DISCLAIMER}</p>
      <details className="mt-1.5 text-[11px] leading-4 text-ink2">
        <summary className="cursor-pointer font-semibold">口径说明</summary>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          {/*A 主盘筛选口径的**可见载体**——「口径词不得只存在于 title=」。
 落位依据 caliber-placement--：加进既有「口径说明」折叠（零新布局，
 不碰顶部 bar 的 19px 高度预算与 375 断点；触屏可点开，title 在触屏不可达）。
 措辞 = bar 的 A 主盘 tooltip 前缀句（逐字同源，不产生第二份说法）；度量词用「方向概率」
 （涨跌预测的 probability，站内既有词），不用事件预测档位词「置信」——跨轴借用与
 v2Api.ts 类型契约打架（词表 source.self_reported：「改字后此词只指这一个来源」）。
 注：闭合态 details 的内容不在范围容器 innerText 内（词表 selection.relative_rank 的
 known_hit 已记此实测）—— 若只读 innerText 须先展开本 details。
：本行原为写死的分位字面量（「排名前」+ 旋钮派生数字）——现与 bar
 同源读**契约** gate（gateClauseOf 单点派生，两处不再各写一份）：分位态渲染服务端
 topPercent；绝对态渲染阈值口径（服务端在该态把 topPercent 置 null）；gate 缺省 →
 不渲染口径数字。 */}
          <li>A 主盘 = {gateClauseOf(gate)}</li>
          {/* 明细从常驻行下沉「口径说明」：机制词/内部措辞不再占可见层，
 防误导句原文保留——诚实底线不因收敛让步。 */}
          <li>首月样本 0-2 笔（A）/个位数到 0 笔（B）属预期，命中率/跑赢跑输不做单笔故事。</li>
          <li>费用忽略；按开盘/收盘价计算（除权会略有偏差）。</li>
          <li>整数股；缺数据跳过不补算。</li>
          <li>大盘整体上涨时赚钱可能只是跟涨——只有「跑赢本市场基准」且「样本足够」两者齐备，才谈得上超额收益。</li>
        </ul>
      </details>
    </section>
  )
}
