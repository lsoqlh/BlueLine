/**
 * 「财务数字」第二层折叠件（5 端）。
 *
 * 位置：终端个股概览（OverviewPane，待验证预测 #forecast 之后、相关个股之前）+
 * StoryPage 个股形态（预测卡之后）。与「基本面卡」（概况/AI 分析）并列但语义不同：
 * 本表 = 数字（逐年 收入/净利 + TTM 白名单行），只做事实陈列，零叙述零推断。
 *
 * 规则 1（旁路）：数据来自 GET /api/stock/fundamentals（lib/fundamentals 模块级 TTL
 * 缓存 + in-flight 去重），组件内 fetch，不进 newsStore、不碰 /api/state 消费链。
 * 组件卸载后结果丢弃（stop 标志；共享 in-flight 不 abort——去重语义优先）。
 *
 * 取数时机：**首次展开才 fetch**（默认收起 + 懒取数，空盒税口径）——
 * 收起态不发起任何请求：本块在 #forecast 之后、多数访问者不展开，且 ETF/未覆盖标的
 * 白拉必空；缓存命中（TTL 内二次挂载）则展开即见零闪烁。无行（ETF/未覆盖）→
 * 展开态「该股暂无财务数据（ETF/未覆盖）」；请求失败 → 静默不渲染（不谎报「暂无数据」），
 * 且不自动重试（一次 fetch 定生死）。
 *
 * 诚实规则：
 * · 显示什么标什么——金额按源字段（亿/万亿缩写），比率源为小数（85.92%）、
 * debtToEquity 源为百分数（不 ×100，见 lib/fundamentals 注释）；
 * · **null 键不显示**（源字段缺失不补零）；逐年缺失列显示「—」；
 * · 「0 视同缺失」的既有键（EBITDA/自由现金流）按缺失处理不显示（见 ZERO_AS_MISSING）；
 * · 逐年档 `zeroAsMissingYears` 命中的**收入**年份按缺失处理（前后非零夹着的 0 = 上游
 * 空洞，不得渲染成「0」；说明进 title）——只作用于收入行，净利 0 是真实盈亏平衡；
 * · -3两条降级（契约见 lib/fundamentals 文件头）：
 * ① `suppressed` 按 key **整行隐藏**（金融业毛利率/流动比率/速动比率、ROA 不闭合），
 * 原因短语进脚注行 title，行内只留「已隐藏 N 项」计数（可发现、不占版面）；
 * ② `unverifiedTtm`（增速）**不渲染**——不在 TTM_ROWS、不并进 ttm（默认不显示）；
 * · 单位 = 源字段 currency（如 USD/CNY）；源缺 currency → 表头标「币种按市场」；
 * · freeCashflow 行内注明「非经营现金流」（Yahoo 口径自由现金流，≠ OCF）。
 *
 * 硬规则：零新造色值（class 全出自现有 token）；375px 零溢出（min-w-0 / tabular-nums）；
 * 默认收起（与其余第二层一致）；data-block / data-state 机检锚点 + 头行 data-lineage
 * 口径常驻（非空、不 truncate、折叠↔展开逐字相等——故口径行是**静态**描述，
 * 不随取数结果变化，避免折叠↔展开比对窗口内翻字）。 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  fmtFinBig, fmtTtmValue, getFundamentalsCached, loadFundamentals, TTM_ROWS, ttmCurrency,
  type FundamentalsResult,
} from '@/modules/present/lib/fundamentals'

/** 头行口径描述（静态：内容清单，不随取数/折叠变化—— 逐字相等）。 */
const HEADER_LINEAGE = '逐年营收/净利 + TTM 财务行'

/**
 * 「0 视同缺失」的 TTM 键：这些键上 0 不是有意义的取值
 * ——公司 EBITDA/自由现金流**恰好**为 0 不成立（负值照显，见 fmtFinBig）；增速恰好 0.00%
 * 是源侧无数据的占位。实测 C 组 4/5 只命中（石药「自由现金流 0」、康方/药明「增速 0.00%」、
 * 中国生物制药「EBITDA 0」），读者会读成「真的是零」。
 * **刻意不含** totalDebt / debtToEquity（「零负债」是真实状态，不能与缺数据混同）、
 * totalRevenue（临床期零收入公司真实存在）、totalCash 与各比率（0 与缺失无法在前端区分，
 * 不扩大误杀面）。命中即整行不渲染——与既有「null 键不显示」同口径。
 * 背景（上报项）：实测这些 0 来自端点把源 null 折成 0（server/stock-fundamentals.mjs 的
 * numOrNull：Number(null)===0），治本在服务端；本守卫是展示层兜底，二者可并存（源侧修好后
 * 仅剩「Yahoo 真回 0」的键仍需要它）。
 *增速两键已随白名单移出 TTM_ROWS（默认不渲染），本集合中的两条
 * 当前不可达；**保留**为纵深防御（源基期确认后若复位白名单，守卫即恢复生效）。 */
const ZERO_AS_MISSING = new Set(['ebitda', 'freeCashflow', 'revenueGrowth', 'earningsGrowth'])

/** 单元格（缺失显示「—」；负值照显——净利可为负）。 */
function yearCell(v: number | null): string {
  return fmtFinBig(v) ?? '—'
}

/**
 * 逐年档「上游空洞」年份的单元格说明（派生项）——桌面悬停可发现，
 * 不占版面（同 `suppressed` 的处理口径）。为什么值得说：读者会问「为什么相邻年份有数、
 * 中间一年是空的」——不解释就与「源未收录」不可区分。 */
const ZERO_HOLE_YEAR_TITLE = '源字段该年回 0（同一序列前后年份均有非零收入）——判为上游空洞，按缺失展示（非真实零收入）'

/** TTM 值取数：0 视同缺失的键（ZERO_AS_MISSING）折成 null，其余原样透传。 */
function ttmValueOf(ttm: Record<string, number | string> | null | undefined, key: string): number | string | null | undefined {
  const v = ttm?.[key]
  return ZERO_AS_MISSING.has(key) && v === 0 ? null : v
}

export default function FinancialTable({ ticker }: { ticker: string }) {
  const [result, setResult] = useState<FundamentalsResult | null>(() => (ticker ? getFundamentalsCached(ticker) : null))
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const stopRef = useRef(false)

  useEffect(() => {
    stopRef.current = false
    setOpen(false)
    setResult(ticker ? getFundamentalsCached(ticker) : null)
    setLoading(false)
    return () => { stopRef.current = true }
  }, [ticker])

  /** 首次展开才取数（懒取数：收起态零请求；缓存命中即同步落地）。 */
  const toggle = () => {
    const next = !open
    setOpen(next)
    if (!next || result || loading || !ticker) return
    const cached = getFundamentalsCached(ticker)
    if (cached) { setResult(cached); return }
    setLoading(true)
    void loadFundamentals(ticker)
      .then((r) => { if (!stopRef.current) setResult(r) })
      .catch(() => { if (!stopRef.current) setResult({ state: 'error' }) })
      .finally(() => { if (!stopRef.current) setLoading(false) })
  }

  if (!ticker) return null

  const header = (
    <button
      type="button"
      aria-expanded={open}
      onClick={toggle}
      title={open ? '收起财务数字：逐年收入/净利与 TTM 财务行收起' : '展开财务数字：逐年收入/净利 + TTM 财务行（源字段口径）'}
      className="flex min-h-[36px] w-full items-center gap-2 px-2.5 text-left"
    >
      <span className="shrink-0 text-[11px] font-bold tracking-wider text-ink2">财务数字</span>
      {/* 口径常驻：静态描述——非空、不 truncate、折叠↔展开逐字相等 */}
      <span data-lineage className="inline-block min-w-0 flex-1 text-[11px] text-ink2">{HEADER_LINEAGE}</span>
      <span className="shrink-0 text-[11px] text-ink2">{open ? '收起 ▴' : '展开 ▾'}</span>
    </button>
  )
  const shell = (body: ReactNode, expanded: boolean) => (
    <section
      data-block="fundamentals-table"
      data-state={expanded ? 'expanded' : 'collapsed'}
      aria-label="财务数字"
      className="mt-2 border border-rule bg-paper2/40"
    >
      {header}
      {body}
    </section>
  )

  if (!open) return shell(null, false)
  if (loading) return shell(<p className="px-2.5 pb-2 text-[11px] text-ink2">…</p>, true)
  // 失败静默：不渲染内容（不谎报空态、不自动重试——空盒税防线）
  if (!result || result.state === 'error') return shell(null, true)
  if (result.state === 'empty') {
    return shell(<p className="px-2.5 pb-2 text-[11px] leading-4 text-ink2">该股暂无财务数据（ETF/未覆盖）</p>, true)
  }

  const d = result.data
  const currency = ttmCurrency(d.ttm)
  // -3 展示抑制：服务端按 key 给出「建议整行隐藏」的原因短语（金融业
  // 无语义比率 + ROA 不闭合）。按 key 过滤 TTM_ROWS——整行不渲染（值仍在载荷里，
  // 只是不展示）；原因短语不换写成可见长句，进下方脚注行 title（可发现、不占版面）。
  const suppressed = d.suppressed ?? {}
  const suppressedRows = TTM_ROWS.filter((def) => suppressed[def.key])
  const rows = TTM_ROWS
    .filter((def) => !suppressed[def.key])
    .map((def) => ({ def, text: fmtTtmValue(def, ttmValueOf(d.ttm, def.key)) }))
    .filter((r): r is { def: typeof TTM_ROWS[number]; text: string } => r.text != null)
  const years = d.years.filter((y) => y.revenue != null || y.netIncome != null)
  // 逐年档「0 = 上游空洞」（派生项）：服务端已把命中年份的 revenue 置 null
  // （真源在 server/stock-fundamentals.mjs 的 revenueZeroIsUpstreamHole），本集合是**展示层
  // 纵深防御**——服务端换判据/旧进程未部署时，命中年份也不许渲染成「0」（0 是值、缺失是没有
  // 值； 实测实锤 2628.HK 某年收入 0.00 会被读成真实零收入）。**只作用于收入行**：该判据
  // 服务端口径即只收 revenue（净利 0 = 盈亏平衡是真实取值，不得误杀）——与 ZERO_AS_MISSING
  // 同族但更窄，两者互不替代（后者只护 TTM 行、且刻意不含 totalRevenue）。
  const zeroAsMissingYears = new Set(d.zeroAsMissingYears ?? [])
  const fetchedDay = d.fetchedAt ? String(d.fetchedAt).slice(0, 10) : null

  return shell(
    <div className="px-2.5 pb-2">
      {years.length > 0 && (
        <table className="w-full table-fixed text-[11px] tabular-nums">
          <thead>
            <tr>
              <th className="w-14 text-left font-normal text-ink2" aria-label="科目" />
              {years.map((y) => (
                <th key={y.year} scope="col" className="text-right font-normal text-ink2">{y.year}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="border-t border-rule/50">
              <th scope="row" className="py-0.5 text-left font-normal text-ink2">收入</th>
              {years.map((y) => {
                // 上游空洞年份强制走缺省态（「—」）——不因源端 0 渲染成「0」；说明进 title
                const hole = zeroAsMissingYears.has(y.year)
                return (
                  <td
                    key={y.year}
                    title={hole ? ZERO_HOLE_YEAR_TITLE : undefined}
                    className="py-0.5 text-right font-semibold text-ink"
                  >
                    {yearCell(hole ? null : y.revenue)}
                  </td>
                )
              })}
            </tr>
            <tr className="border-t border-rule/50">
              <th scope="row" className="py-0.5 text-left font-normal text-ink2">净利</th>
              {years.map((y) => (
                <td key={y.year} className="py-0.5 text-right font-semibold text-ink">{yearCell(y.netIncome)}</td>
              ))}
            </tr>
          </tbody>
        </table>
      )}
      {rows.length > 0 && (
        <dl className={years.length > 0 ? 'mt-1.5 border-t border-rule pt-1' : ''}>
          {rows.map(({ def, text }) => (
            <div key={def.key} className="flex items-baseline justify-between gap-3 border-b border-rule/30 py-0.5 last:border-b-0">
              <dt className="shrink-0 text-[11px] text-ink2">
                {def.label}
                {def.note && <span className="ml-1 text-[11px] text-ink2">（{def.note}）</span>}
              </dt>
              <dd className="min-w-0 text-right text-[12px] font-semibold text-ink">{text}</dd>
            </div>
          ))}
        </dl>
      )}
      {/* 单位 + 来源（诚实：显示什么标什么；源缺 currency → 「币种按市场」） */}
      <p className="mt-1 border-t border-rule pt-1 text-[11px] leading-4 text-ink2">
        单位 {currency ?? '币种按市场'}
        {!currency && <span className="ml-1" title="源字段未提供币种——按该股上市市场推断展示，非源字段">（推断）</span>}
        {' · '}来源 Yahoo quoteSummary{fetchedDay ? ` · 更新 ${fetchedDay}` : ''}
        {/* -3：被抑制的行不静默消失——同一行内留可发现入口（计数可见、原因悬停），
 不加行高（本行是既有脚注）。无抑制时本段不渲染，脚注逐字与旧版一致。 */}
        {suppressedRows.length > 0 && (
          <>
            {' · '}
            <span
              className="underline decoration-dotted underline-offset-2"
              title={`${suppressedRows.map((r) => `${r.label}：${suppressed[r.key]}`).join('；')}。源字段在该口径下无语义/不自洽——整行不展示（服务端 suppressed 清单，值仍保留供审计）`}
            >
              已隐藏 {suppressedRows.length} 项不适用指标
            </span>
          </>
        )}
      </p>
    </div>,
    true,
  )
}
