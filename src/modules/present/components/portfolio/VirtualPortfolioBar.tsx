import { useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import { useMediaQuery } from '@/modules/present/hooks/useMediaQuery'
import { useVirtualPortfolio } from './useVirtualPortfolio'
import { ACCOUNT_LABELS, acctSuffix, marketOf, slotEntryDate, slotShares, type PfMarket, type PfAccount, type PfSlot, type PfTrade, type PortfolioState } from './types'
import { arrowOf, displayName, fmtDateMD, fmtMoney, fmtNum, fmtPct, fmtPrice, fmtSignedAmt, gateClauseOf, markLagOf, pnlCls } from './format'

/**
 * 虚拟盘顶部成绩条（方案：TopNav 之下、内容区之上独立单行 ≤36px； 恒显「A 主盘」；A11 无 brass、
 * text-blue 只用于指向面板/预测页的链接）。
 * 三阶段 形态①：双行槽 = 行1 名称 + 收益率% + 盈亏额（¥）；
 * 行2「入场 X → 现价 Y」显式标签；min-w 150→160 防挤；h-[35px] 预算维持。
 * 首屏压缩 A3（firstscreen-compress）：槽区 35 → 18 紧凑单行——
 * 行2「入场→现价」撤出 bar（信息保留在单元格 title/tooltip），「▾ 看跌信号」缩为行尾小标
 * （title 保全文）；随后端 ≤36 断言只紧不松（36 → 19）。同日 修复：min-w-160×5+gaps
 * = 832 超槽条可用宽 → 经典滚动条压槽；槽格改 flex-1 min-w-0（自适应分宽，见 SlotStrip 注）。
 * （扩市场）：bar 随终端市场 tab 切换——market prop（默认 hk 后向兼容）
 * 进入 hook（槽位/净值/基准/链接全市场化：币符按账户 currency ?? 市场本币，vs 基准名按市场，
 * 槽位链接 /terminal/{market}/stock/{ticker}）；商品/自选等无对应市场分类 → 回落 hk（维持既有行为）。
 * - 盈亏额：契约 slot.pnlAmount 优先（后端派生）；无字段时按台账 open 仓同公式派生
 * （(现价−入场)×股数， 断言两择等价）；两者皆无 → 不显数字（无假数）。
 * - 着色：盈亏/环比/vs基准 = 行情色 text-up/text-down（红涨绿跌）；周环比 0 = ink2 中性无箭头。
 * 判据由 format.ts 统一收口到 @/lib/direction 的「真值 → 展示值 → 方向」——
 * 着色/箭头/正负号同源于**展示值**，故「四舍五入后为 0」与「恰为 0」同档中性（不再出现红着的 +0.00%）。
 * - 空仓：恒 5 槽固定槽位，空槽虚线钳 +「空仓」。
 * - 首周（起账当周，weekChange.sufficient=false）→「起始周 · —」。
 * - <1024px 降级方案 收合态（后为两行栅格，tap 展开槽条；Link 放按钮外，
 * 无嵌套交互元素）：行1 账户/净值/周环比/收盘、行2 vs 基准/命中/折叠钮——旧单行横滚实现
 * 在 390px 下条目被压扁折断（「A 主盘」竖排）、右簇截出屏外。分行按 390px 实测宽度分配
 * （行1 ≈315px、行2 ≈256px ≤ 可用 ~332px），375px 仍两行、更窄时条目整块换行。
 * - 端点失败/加载中整条不渲染（IndexTape 先例）；记录 init → 诚实等待态。 */

/** 浮盈额 = slot.pnlAmount ?? 台账派生（open 仓 × 股数）；无源 → null（不显） */
function slotPnlAmount(s: PfSlot, trades: PfTrade[], accountId: string): number | null {
  if (s.pnlAmount != null && Number.isFinite(s.pnlAmount)) return s.pnlAmount
  const t = trades.find(
    (x) => acctSuffix(x.accountId) === acctSuffix(accountId) && x.status === 'open' && x.ticker === s.ticker,
  )
  const shares = t?.entry?.shares
  if (shares == null || !Number.isFinite(shares)) return null
  return shares * (s.markPrice - s.entryPrice)
}

function SlotStrip({ slots, trades, accountId, market = 'hk' }: { slots: PfSlot[] | undefined; trades: PfTrade[]; accountId: string; market?: string }) {
  const filled = slots?.slice(0, 5) ?? []
  const cells: (PfSlot | null)[] = Array.from({ length: 5 }, (_, i) => filled[i] ?? null)
  // 高度三处协同（首屏压缩 A3：内容 18 + section border-b 1 = 19 ≤ 旧口径 36）
  // ① 容器 h-[18px]：overflow-x-auto 容器自身不跨轴拉伸、只钉 18（同 35px 版防幻影）；
  // ② 单元格 h-[18px]：Scroll 容器内 flex item 不随容器拉伸——单元格显式 18，
  // 单行内容 11px/leading-[14px] + py-px×2 + border×2 恰好闭合；
  // ③ 空槽 h-[18px] 同高，占用时槽位顶部对齐。
  // 宽度（首屏压缩 修复）：min-w-160×5 + gap-8×4 = 832 > 槽条可用宽 ~800
  // → 内层横向滚动条（经典滚动条占高 15px）把 18px 槽压到 3px 不可读。修复：桌面
  // （≥lg=1024， 断言所在分支）槽格 flex-1 min-w-0 自适应分宽（最小总宽只剩 gap →
  // 任何可用宽都无内滚）；min-w-0 允许收缩到内容溢出，故单元格 overflow-hidden 钳制
  // （同时防最后一格 pnl 溢柄拖出横向滚动条）；较宽视口无溢出 → 无可见裁剪，悬停
  // title 保留完整信息。<lg 移动支线（B8 既有断言：槽条 overflow-x-auto 可横滚）维持
  // min-w-160 原样——不被桌面修复牵连。
  return (
    // 槽区可视标签：本条的「名称 ▲+1.17% +140」与行情带同形
    // 实测用户读成指数行情条（横条 小米集团-W ▼-1.27% -204 vs 左侧列表 1810.HK +1.7%），
    // 反推到面板持仓表才知是**持仓浮盈（自入场价）**。加 4 字可见标签 + 口径 title——
    // 不靠悬停。标签在槽条内左侧、不随槽滚动。
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <span
        className="shrink-0 text-[11px] leading-[14px] text-ink2"
        title="5 个持仓槽位的浮动盈亏（自入场价起算，不是当日涨跌）；金额为本币浮盈额 · 悬停单个槽位看入场价/现价/股数"
      >
        持仓浮盈
      </span>
      <div className="flex h-[18px] min-w-0 flex-1 gap-2 overflow-x-auto">
        {cells.map((s, i) => {
        if (!s) {
          return (
            <div
              key={i}
              data-slot={i + 1}
              className="flex h-[18px] min-w-[160px] flex-1 items-center justify-center overflow-hidden border border-dashed border-rule px-2 lg:min-w-0"
              title="无合格可执行信号（无信号不造单）"
            >
              <span className="text-[11px] leading-[14px] text-ink2">空仓</span>
            </div>
          )
        }
        const amt = slotPnlAmount(s, trades, accountId)
        const shares = slotShares(s, trades, accountId)
        const entryDate = slotEntryDate(s, trades, accountId)
        // 槽位名按市场口径（ax → 代码；hk/cn → name_zh ?? name），与持仓表/历史交易同规则
        const d = displayName(s, market)
        const dFull = d === s.ticker ? d : `${d}（${s.ticker}）`
        return (
          <div
            key={i}
            data-slot={i + 1}
            className="flex h-[18px] min-w-[160px] flex-1 items-center justify-between gap-1 overflow-hidden border border-rule bg-paper2 px-2 py-px lg:min-w-0"
            title={`${dFull}· 入场 ${entryDate ? `${fmtDateMD(entryDate)} ` : ''}${fmtPrice(s.entryPrice)} · 股数 ${shares != null ? fmtNum(shares, 0) : '—'} 股 · 现价 ${fmtPrice(s.markPrice)} · ${
              amt != null ? `浮盈 ${fmtSignedAmt(amt)}（本币）` : '浮盈额待数据就绪'
            }${s.earlyDownSignal ? ' · 持仓期看跌预测信号' : ''}`}
          >
            {/* 槽位股票名 → 个股页（bar 随终端市场，market prop；面板持仓表按 tab） */}
            <Link
              to={`/terminal/${market}/stock/${s.ticker}`}
              className="min-w-0 truncate text-[11px] font-bold leading-[14px] text-ink transition hover:underline"
              title={dFull}
            >
              {d}
            </Link>
            {s.earlyDownSignal && (
              <span
                className="shrink-0 text-[11px] leading-[13px] text-down"
                title="持仓期间该股新出看跌预测 → 按计划在下一个交易日以开盘价提前卖出"
              >
                ▾
              </span>
            )}
            <span className={cn('shrink-0 whitespace-nowrap text-[11px] font-semibold leading-[13px] tabular-nums', pnlCls(s.pnlPct))}>
              {arrowOf(s.pnlPct)} {fmtPct(s.pnlPct)}
              {amt != null && <span className="ml-0.5">{fmtSignedAmt(amt)}</span>}
            </span>
          </div>
        )
        })}
      </div>
    </div>
  )
}

interface ClusterCtx {
  A: PfAccount
  data: PortfolioState
  hit: number
  closed: number
  /** 市场（币符/基准名随市场；由 marketOf 解析，默认 hk） */
  meta: ReturnType<typeof marketOf>
}

function leftClusterText({ A, data, hit, closed, meta }: ClusterCtx) {
  const wc = A.weekChange
  const ccy = A.currency ?? meta.ccy
  // 条目自带 key（UG-05：此前 items.map 直接吐 node、无 key → React 警告
  // 元素自身带 key 即满足数组渲染的唯一 key 要求，零额外包裹节点）。
  // row：移动端两行栅格的分行归属（1=账户/净值/周环比/vs 基准；2=收盘/命中）。
  const items: { key: string; row: 1 | 2; node: ReactNode }[] = []
  items.push({
    key: 'label',
    row: 1,
    node: (
      <span
        key="label"
        className="text-[11px] text-ink2"
        // S14：悬停层白化——「paper trading/观察档/三线图」内部词删；防误导句保留。
        // 用户测评：补 A 主盘口径（信号门槛/入场/出场三要素， + E1）。
        // 口径与措辞变更（口径词真源 server/caliber-words.json）
        // ① 口径： 候选集筛选由绝对概率 confidenceMin=0.65 → 当日相对分位 P72（词表新条目
        // selection.relative_rank「排名前」）。真源 = 总表 口径表 「-P72」
        // 池定义/入选规则以该行为准，本处不复制公式。设计意图 ≈ 前 (1−P) 放行率 → 文案不得再暗示绝对水平
        // （「可信度较高」类词排除：相对排名只说明池内位次，不说明把握程度）。
        // ② 度量词：原句借用了「置信」——该词已被钉给事件预测的模型自报档位（词表条目 source.self_reported
        // 「改字后此词只指这一个来源」），而本处排的是涨跌预测的 probability；站内既有正确词 =「方向概率」
        // （类型契约早已分家：v2Api.ts 事件条目=自报档位 / 涨跌条目=方向概率 0-1），故改用「方向概率」。
        // ③ 被推翻的原句（`≥65%` 绝对阈值 + 跨轴借用的档位词）不复录于此，逐字原文见 git 历史（上一版 :158）。
        // 追加（复核）：本组件只渲染 A 账户（唯一调用点传 A；槽位/aria-label 亦全为 A）
        // 原 `B ? B句 : A句` 的三元里 B =「记录存在 B 账户」（三市场恒真）→ B 分支是**死代码且恒错**：
        // A 主盘标签的 tooltip 一直挂的是 B 盘规则。已删三元恒用 A 句；**不**改成 acctSuffix(A.id)==='B'
        // 式判断（那只是把恒真错判换成恒假判断，仍留不可达分支）。
        // 口径可见载体（「口径词不得只存在于 title」）= VirtualPortfolioPanel 免责区「口径说明」折叠项。
        // 口径数字改为**读契约**：原字面量
        // 「当日方向概率排名前 N%」写死在本 title 与面板「口径说明」两处（N 为旋钮派生值）——
        // 改旋钮忘改文案即 UI 静默变假陈述（损害已既遂过一次，见 :163-166 的 B 句恒真事故）。
        // 现由 gateClauseOf（format.ts 单点）按契约下发字段渲染，**本文件不再持有该数字、也不重算**；
        // gate 缺省 → 不渲染口径数字；绝对态 → 走阈值口径（服务端在该态把 topPercent 置 null 正是为此）。
        title={`A 主盘 = ${gateClauseOf(data.gate)}，次日开盘买入、第 5 个交易日收盘卖出（T+5）；B 观察盘信息见面板`}
      >
        {ACCOUNT_LABELS[acctSuffix(A.id)] ?? A.name}
      </span>
    ),
  })
  items.push({
    key: 'nav',
    row: 1,
    node: (
      <span
        key="nav"
        // 首屏压缩 A3：leading-4（行高 16px）——左簇最高行从 20 收到 18 内，
        // bar section（含槽 18 + border 1）= 19 ≤ 断言 20（字号仍 text-sm 不变）
        className="text-sm font-bold leading-4 tabular-nums text-ink"
        title={`模拟盘净值 · 每天收盘后计算 · 非投资建议（已平仓 ${closed} 笔）`}
      >
        {fmtMoney(A.equity.value, ccy)}
      </span>
    ),
  })
  if (wc.sufficient) {
    items.push({
      key: 'week',
      row: 1,
      node: (
        <span
          key="week"
          className={cn('text-[12px] font-semibold tabular-nums', pnlCls(wc.pct))}
          title="本周最新净值对比上周收盘净值，0 表示与上周持平"
        >
          {arrowOf(wc.pct)} {fmtPct(wc.pct)}（{fmtSignedAmt(wc.amount)}）
        </span>
      ),
    })
  } else {
    items.push({
      key: 'week',
      row: 1,
      node: (
        <span key="week" className="text-[12px] font-semibold text-ink2" title="2026-09-04 起账第一周，暂无上周快照可对比">
          起始周 · —
        </span>
      ),
    })
  }
  items.push({
    key: 'vs',
    row: 2,
    node: (
      <span
        key="vs"
        className={cn('border border-rule px-1.5 text-[11px] tabular-nums', pnlCls(A.vsBenchmarkPct))}
        title={`与${meta.bench}同期买入持有的收益差（同起 2026-09-04）· 已平仓 ${closed} 笔`}
      >
        vs {meta.benchShort} {arrowOf(A.vsBenchmarkPct ?? 0)} {fmtPct(A.vsBenchmarkPct, 2, 'pct')}
      </span>
    ),
  })
  // C：快照日 ≠ 持仓定价日时并标（markLagOf 单点收口，与面板账户卡同源）
  const mark = markLagOf(A.equity)
  items.push({
    key: 'time',
    row: 1,
    node: (
      <span key="time" className="text-[11px] text-ink2" title={mark.title}>
        收盘 · {fmtDateMD(A.equity.barDate)}{mark.suffix}
      </span>
    ),
  })
  // 已平仓 <5 笔不显示百分比（样本稀不宣称）；≥5 才显示命中率
  // D-10：0 笔态与 title「已平仓笔数」语义统一（暂无已平仓 = 已平仓 0 笔）
  // S13：「样本期」内部文档词 →「样本不足」（与全站空态/记录词一致）
  const hitLabel = closed <= 0
    ? '暂无已平仓'
    : closed < 5
      ? `命中 ${hit}/${closed} 笔 · 样本不足`
      : `命中 ${hit}/${closed} 笔 · ${((hit / closed) * 100).toFixed(0)}%`
  items.push({
    key: 'hit',
    row: 2,
    node: (
      <span key="hit" className="text-[11px] text-ink2" title="已平仓笔数；样本够多才显示命中率">
        {hitLabel}
      </span>
    ),
  })
  return items
}

export default function VirtualPortfolioBar({ market = 'hk' }: { market?: PfMarket }) {
  const { data, loading } = useVirtualPortfolio(market)
  const meta = marketOf(market)
  const desktop = useMediaQuery('(min-width: 1024px)')
  const [mobileOpen, setMobileOpen] = useState(false)
  if (loading || !data) return null

  const A = data.accounts.find((a) => acctSuffix(a.id) === 'A')
  if (!A) {
    // 记录 0 行（线上刚建 schema 未同步）：诚实等待态，不显示任何净值/槽（AC-6 精神）
    return (
      <section aria-label="AI 虚拟盘 · A 主盘" className="shrink-0 border-b border-rule bg-paper">
        <div className="flex items-center gap-2 px-3 py-1">
          <span className="text-[11px] text-ink2">A 主盘</span>
          <span className="text-[11px] text-ink2">数据尚未生成 · 等待首次记录同步（2026-09-04 起账）</span>
        </div>
      </section>
    )
  }

  const closed = A.closedCount || 0
  const hit = data.trades.filter((t) => acctSuffix(t.accountId) === 'A' && t.status === 'closed' && t.signal.verdict?.status === 'hit').length
  const items = leftClusterText({ A, data, hit, closed, meta })

  const linkEl = (
    <Link
      to="/portfolio/virtual"
      className="shrink-0 text-[11px] text-blue transition hover:underline"
      aria-label="进入 AI 虚拟盘公开面板"
    >
      面板
    </Link>
  )

  return desktop ? (
    <section aria-label="AI 虚拟盘 · A 主盘" className="shrink-0 border-b border-rule bg-paper">
      <div className="flex items-center gap-3 px-3">
        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
          {items.map((i) => i.node)}
          {linkEl}
        </div>
        <SlotStrip slots={A.slots} trades={data.trades} accountId={A.id} market={meta.id} />
      </div>
    </section>
  ) : (
    <section aria-label="AI 虚拟盘 · A 主盘" className="shrink-0 border-b border-rule bg-paper">
      <div className="flex items-center gap-2 px-3 py-1">
        {/* 修复（390×844 实机截图：「A 主盘」竖排折断、右簇「▸ 5 槽 面板」
 被截出屏外）：单行横滚 → 两行栅格。行1 = 账户+净值+周环比+vs 基准（flex-wrap，
 条目 whitespace-nowrap 整块换行——旧实现条目可被压扁折断成竖排）；行2 = 收盘+命中+
 折叠钮。整簇仍是同一个 button（tap 展开槽条，D-14 语义不变）；面板 Link 在 button
 外（无嵌套交互元素）。360px 以下收起「收盘」（最低信息量项，完整值在 title/宽屏）。 */}
        <button
          type="button"
          aria-expanded={mobileOpen}
          onClick={() => setMobileOpen((v) => !v)}
          className="flex min-w-0 flex-1 flex-col items-stretch text-left leading-[14px]"
        >
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            {items.filter((i) => i.row === 1).map((i) => (
              <span key={i.key} className="whitespace-nowrap">{i.node}</span>
            ))}
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            {items.filter((i) => i.row === 2).map((i) => (
              <span key={i.key} className={cn('whitespace-nowrap', i.key === 'time' && 'max-[359px]:hidden')}>{i.node}</span>
            ))}
            <span className="ml-auto shrink-0 whitespace-nowrap text-[11px] text-ink2">
              {mobileOpen ? '▾ 收合' : '▸ 5 档'}
            </span>
          </span>
        </button>
        <span className="flex shrink-0 items-center">{linkEl}</span>
      </div>
      {mobileOpen && (
        <div className="border-t border-rule px-3 py-1">
          <SlotStrip slots={A.slots} trades={data.trades} accountId={A.id} market={meta.id} />
        </div>
      )}
    </section>
  )
}
