import { useMemo } from 'react'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate, fmtDateMD } from '@/modules/present/lib/dates'
import { DIRECTION_META, directionOfDisplayValue, toDisplayValue } from '@/modules/present/lib/direction'
import { useQuotes, staleLabel } from '@/modules/present/lib/quoteStore'
import { useStockCloses } from '@/modules/present/lib/stockCloseStore'
import { MISSING_ABSENT, MISSING_UNAVAILABLE } from '@/modules/present/lib/emptyCopy'
import { snapshotAsofState } from '@/modules/present/lib/marketAsof'
import { fmtPrice } from '@/modules/present/components/portfolio/format'

export interface TapeItem {
  symbol: string
  /** 有辨识度的显示名（如「标普500」「苹果」）；缺省用接口返回的短名称 */
  label?: string
}

/**
 * 纽交所式行情灯带：右向左无缝滚动，60 秒自动刷新；悬停暂停。
 * 调用方传入静态清单（首页=商品期货，专题页=相关股票）。
 * 显示股票名称而非代码：名称由 label 或 Yahoo 短名称提供。
 * 传 onSymbolClick 时每个行情格变成按钮（专题页用作进入/创建个股页的入口）。
 *
 * 双价格口径统一：
 * - source='live'（默认）：/api/quotes 实时行情（商品期货/全球品种）；
 * - source='close'：/api/stock/snapshot 最近收盘价（站内个股 .HK/.AX/.SS/.SZ），
 * 与四栏终端第二/三列同源同口径（useStockCloses 共享缓存）。
 * 角落徽标两模式同款同词法——「口径 · 数据时点」：live =「实时」+ 陈旧标注
 * （>3 分钟未刷新时追加「最后更新 X 分钟前」）；close =「收盘」+ 数据日（全部可见票
 * 收盘日一致时显 MM/DD，缺失/不一致回退「日更」）。口径区分保留（诚实原则），视觉同构。
 *任一条目 isFinalClose=false（盘中/延迟快照）→ 口径词降为「盘中」，
 * 不把盘中价标成收盘价（同 lib/marketAsof.ts 单一真源口径）。
 * 空数据诚实态（+ 晚）：全无价 → 徽标不声称口径，按
 * **两种缺数据事实**分别措辞（措辞真源 lib/emptyCopy，可见文字不得混用）——
 * 取数失败（429/超时/网络，store 的 failed）＝类②「行情暂不可用（会自动重试）」，
 * 数据源确认未收录＝类①「暂无行情数据（等也不会变）」；两者并存各自成套并出；
 * 有价但部分缺 → 口径徽标后补「N 只…」注记。仍在拉取的票不下结论（防首帧假空态）。
 *
 *条目涨跌件的「箭头 + 数字 + 颜色 + 正负号」判据同源收口到
 * src/modules/present/lib/direction.ts 的两个纯函数——先按展示精度（2 位）折算展示值，再由展示值定方向；
 * 0 与「四舍五入成 0.00」走 DIRECTION_META.flat（text-ink2 / 箭头），不再按 `>= 0` 着红。 */
export default function TickerTape({ items, onSymbolClick, source = 'live' }: { items: TapeItem[]; onSymbolClick?: (symbol: string) => void; source?: 'live' | 'close' }) {
  // 按 symbol 去重：专题页 story.tickers 偶发同一只票两条代码
  // （实体名归一前的重复），实测 Coca-Cola/Credo 同屏各出现两次；此处前端兜底去重。
  // 注意：下方轨道渲染两份（a-/b）是无缝循环的有意复制，不在去重范围。
  const uniqueItems = useMemo(() => {
    const seen = new Set<string>()
    return items.filter((it) => {
      if (seen.has(it.symbol)) return false
      seen.add(it.symbol)
      return true
    })
  }, [items])
  const isClose = source === 'close'
  const wantNames = uniqueItems.some((i) => !i.label)
  // live：价格/涨跌/名称全部来自实时行情。close：价格/涨跌读收盘口径（stockCloseStore
  // 与终端同源）；未带 label 的品种名称仍借 quoteStore 的 Yahoo 短名称解析——名称不是
  // 价格口径，不影响「收盘价」真相。quoteStore 订阅始终打开（close 模式缺名时要用）。
  const { quotes, fetchedAt, failed: liveFailed } = useQuotes(wantNames ? uniqueItems.map((i) => i.symbol) : [], { names: wantNames })
  const { closes, refreshing, failed } = useStockCloses(isClose ? uniqueItems.map((i) => i.symbol) : [])
  const stale = isClose ? null : staleLabel(fetchedAt)

  // 收盘口径的数据日（徽标后缀）：全部可见票数据日一致时显示 MM/DD——与 live 的
  // 「最后更新 X 分钟前」同构（口径 + 数据时点）；缺失（未加载/未收录）或不一致回退「日更」。
  // 收盘标签口径：① 数据日先经 fmtDate 归一——盘中 asof 是市场本地
  // 带偏移 ISO（如 +08:00），直接入 Set 会因时分秒不同而永远不一致
  // ② 任一条目按 snapshotAsofState 判为盘中/收市待确认（asof 带时间且未确认收盘 / 当日
  // bars 未回填）→ 口径词降为「盘中」/「收市待确认」，不把盘中/未回填价标成收盘价
  // （单一真源 lib/marketAsof.ts 同口径）。词与 title 同优先级，不出现「词说盘中、title 说待确认」。
  const closeBadge = useMemo(() => {
    if (!isClose) return null
    const days = new Set<string>()
    let anyIntraday = false
    let anyPending = false
    for (const it of uniqueItems) {
      const c = closes[it.symbol]
      if (!c?.asof) continue
      days.add(fmtDate(c.asof))
      const st = snapshotAsofState(c.asof, c.isFinalClose, c.dailyPending)
      if (st === 'intraday') anyIntraday = true
      else if (st === 'pending') anyPending = true
    }
    return { day: days.size === 1 ? [...days][0] : null, anyIntraday, anyPending }
  }, [isClose, uniqueItems, closes])

  if (!uniqueItems.length) return null

  // 空数据诚实态（修复 晚）：专题 tickers 全部无行情时
  // （实测 MACRO-FED 的 GS/C/MS/UBS/BAC —— /api/stock/snapshots 逐只回 null + errors「未知个股」，
  // 站点无这些美股实体），旧实现仍渲染「收盘 · 日更」徽标 + 一串只有名字没有数字的条目——
  // 实测用户等了两轮刷新以为页面坏了。有数据才声称口径：一件价格都拿不到时徽标改空数据态
  // 条目保留（名字本身是专题关联公司信息，不因缺行情消失）。
  //
  // ⚠ 两类事实不得混用（措辞真源 lib/emptyCopy）：徽标此前只判「一件价格都拿不到」
  // 把**取数失败**（429/超时/网络，两个 store 的 `failed`）也渲染成「暂无行情数据」——后者是
  // 类①「本来就没有（数据源确认未收录，等也不会变）」，前者是类②「暂时取不到（会自动重试）」。
  // 实测实报：SPOT-OIL 页显示「暂无行情数据」，而同票在 /api/stock/snapshots 的 TTL 内有价
  // （SVM.AX 0.515 / 600989.SS 23.97 / ANZ.AX 37.27）——把「取不到」说成了「站点没收录」。
  // 现按 failed 逐票分类：全失败→类②短式；全未收录→类①；两类并存→各自成套并出（不合并成一个词）；
  // 有价但部分缺→口径徽标 + 「N 只…」补注（部分缺是最常见形态，此前完全不覆盖）。
  //
  // 「加载中」不算空数据，且**不下任何结论**：仍在拉取的票（close：refreshing；live：从未成功
  // 拉过）既不算缺、也不进徽标。另加「零结论」守卫：一件缓存条目都没有、且没有任何失败
  // → 是「还没拉到」而非「没有」（首帧订阅即预取，防闪一下假空态—— a3cf7e3 同款）。
  const failedNow = new Set(isClose ? failed : liveFailed)
  const pendingSyms = new Set<string>(isClose ? refreshing : [])
  const priceOf = (sym: string) => (isClose ? closes[sym] : quotes[sym])?.price ?? null
  const missing = uniqueItems.filter((it) => priceOf(it.symbol) == null && !pendingSyms.has(it.symbol))
  const missUnavailable = missing.filter((it) => failedNow.has(it.symbol))
  const missAbsent = missing.filter((it) => !failedNow.has(it.symbol))
  const anyPrice = uniqueItems.some((it) => priceOf(it.symbol) != null)
  const stillLoading = isClose
    ? refreshing.length > 0 || (Object.keys(closes).length === 0 && failed.length === 0)
    : fetchedAt == null && liveFailed.length === 0
  const showNoData = !anyPrice && !stillLoading
  // 缺票摘要（类①/类②各自成套措辞，可见文字不混用；只列非零项，计数前缀只为把「几只」说清）
  const missNote = [
    missUnavailable.length ? `${missUnavailable.length} 只${MISSING_UNAVAILABLE.quoteShort}` : '',
    missAbsent.length ? `${missAbsent.length} 只${MISSING_ABSENT.quote}` : '',
  ].filter(Boolean).join(' · ')
  const allFailed = missUnavailable.length > 0 && missAbsent.length === 0
  const allAbsent = missAbsent.length > 0 && missUnavailable.length === 0
  // 口径徽标的 title 原文（有价时既有口径渲染；缺票注记以 missSuffix 追加，不改口径词）
  const baseTitle = isClose
    ? closeBadge?.anyIntraday
      ? (closeBadge.day ? `盘中快照 · 数据日 ${fmtDate(closeBadge.day)} · 交易时段每 15 分钟刷新` : '盘中快照 · 交易时段每 15 分钟刷新')
      : closeBadge?.anyPending
        ? `收市待确认 · 当日 bars 未回填，显示最近可用；将自动补拉/次日确认${closeBadge.day ? ` · 数据日 ${fmtDate(closeBadge.day)}` : ''}`
        : (closeBadge?.day ? `收盘价 · 数据日 ${fmtDate(closeBadge.day)} · 每日刷新` : '收盘价 · 每日刷新')
    : '实时行情 · 每 60 秒刷新'
  // title 补注只解释**在场的那一类**（两类原因不同：一个会自动重试、一个等也不会变）
  const missWhy = [
    missUnavailable.length ? '请求失败会自动重拉' : '',
    missAbsent.length ? '未收录需等数据源覆盖' : '',
  ].filter(Boolean).join('，')
  const missSuffix = missNote ? ` · 另有 ${missNote}（${missWhy}）` : ''
  // 徽标文字与 title 同优先级（不许文字说一件事、悬停说另一件）
  const badgeText = showNoData
    ? allFailed
      ? MISSING_UNAVAILABLE.quoteShort
      : allAbsent
        ? MISSING_ABSENT.quote
        : missNote
    : isClose
      ? `${closeBadge?.anyIntraday ? '盘中' : closeBadge?.anyPending ? '收市待确认' : '收盘'} · ${closeBadge?.day ? fmtDateMD(closeBadge.day) : '日更'}${missNote ? ` · ${missNote}` : ''}`
      : `实时${stale ? ` · ${stale}` : ''}${missNote ? ` · ${missNote}` : ''}`
  const badgeTitle = showNoData
    ? allFailed
      ? `行情请求失败（限流/超时/网络），暂无可显示的价格——条目保留为关联公司名单；无需操作，${isClose ? '收盘价每 15 分钟自动重拉' : '实时行情每 60 秒自动重拉'}`
      : allAbsent
        ? '本专题标的暂未被行情源覆盖（未建档或未收录价格）——条目保留为关联公司名单，数字需等站点收录该市场'
        : `${missNote}：前者为行情请求失败（限流/超时/网络，会自动重试），后者为数据源确认未收录该标的（等也不会变）——条目保留为关联公司名单`
    : `${baseTitle}${missSuffix}`

  const renderItem = (it: TapeItem, key: string) => {
    const liveQ = quotes[it.symbol] // 名称/短名称解析来源（两种模式共用）
    const q = isClose ? closes[it.symbol] : liveQ
    // 判据同源：先按展示精度（下方 toFixed(2)）折算展示值，再由
    // 展示值定方向/箭头/颜色/正负号——`>= 0` 曾把 0 渲染成红色 `▲ +0.00%`、把 −0.001 渲染成
    // 绿色 `▼ -0.00%`（负零）。0 与「四舍五入成 0.00」一律走 DIRECTION_META.flat 中性档。
    const chgDv = q?.changePct == null ? null : toDisplayValue(q.changePct, 2)
    const chgDir = chgDv == null ? null : directionOfDisplayValue(chgDv)
    const display = it.label ?? liveQ?.name ?? it.symbol
    const inner = (
      <>
        <span className="max-w-36 truncate text-[12px] font-bold tracking-wide text-ink">{display}</span>
        {q?.price != null && (
          <span className="tabular-nums text-[12px] text-ink2">
            {fmtPrice(q.price)}
          </span>
        )}
        {q?.changePct != null && chgDv != null && chgDir != null && (
          <span className={cn('tabular-nums text-[12px] font-semibold', DIRECTION_META[chgDir].color)}>
            {DIRECTION_META[chgDir].arrow} {chgDir === 'up' ? '+' : ''}{chgDv.toFixed(2)}%
          </span>
        )}
      </>
    )
    const cls = 'flex shrink-0 items-center gap-2 border-r border-rule/80 px-4 py-1.5 transition hover:bg-paper2'
    if (onSymbolClick) {
      return (
        <button key={key} type="button" title={`${it.symbol} · 点击进入个股专题`} onClick={() => onSymbolClick(it.symbol)} className={cn(cls, 'cursor-pointer')}>
          {inner}
        </button>
      )
    }
    return (
      <span key={key} title={it.symbol} className={cls}>
        {inner}
      </span>
    )
  }

  return (
    <div className="ticker-tape relative overflow-hidden border-y border-rule bg-paper2">
      <div
        className="ticker-tape-track flex w-max"
        style={{ animationDuration: `${Math.max(40, uniqueItems.length * 4)}s` }}
      >
        {/* 两份内容首尾相接，配合 -50% 平移实现无缝循环 */}
        <div className="flex">{uniqueItems.map((it) => renderItem(it, `a-${it.symbol}`))}</div>
        <div className="flex" aria-hidden="true">{uniqueItems.map((it) => renderItem(it, `b-${it.symbol}`))}</div>
      </div>
      {/* 口径徽标：两模式同款同词法「口径 · 数据时点」——
 live「实时」+ 陈旧标注 / close「收盘」+ 数据日；口径区分保留（诚实原则）。
 缺行情时不再冒充口径：文字/title 由上方状态机给出（类①「暂无…」/类②「…不可用」，
 有价但部分缺时口径词后补「N 只…」注记）。 */}
      <span
        className="pointer-events-none absolute right-1 top-1 z-10 rounded bg-paper2/90 px-1.5 py-px text-[11px] text-ink2"
        title={badgeTitle}
      >
        {badgeText}
      </span>
    </div>
  )
}
