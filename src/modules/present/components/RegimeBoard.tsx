/**
 * 今日市场环境（接口契约）：
 * 四行固定顺序——利率 → 美元与汇率 → 商品 → 风险偏好，每行 2-4 个小格
 * （`名称 值(单位) 5日变化`），顶部一句后端代码生成的 summary + asof。
 *
 * 数据源：GET /api/regime（游客可读，后端按行给 coverage）。取数器照抄站内既有
 * 形态（接口件是本站「模块级缓存 + in-flight 去重」的既有范式），但本面板目前只有一个消费方，
 * 故缓存留在文件内、不新开 lib 文件（并行改动期少碰一个共享文件）。
 * 模块级 60s TTL + in-flight 去重：同屏/同页挂两块只打一次端点，TTL 内拿到同一个对象引用
 * （同屏同名数字不打架的结构保证）；**失败不缓存**——一次网络抖动不该被钉死 60s。
 *
 * 诚实态（前端约定「失败态文案要诚实」）：
 * · 端点不可用 / 响应形状不对 → 「市场环境数据暂时不可用」+ 重试按钮（照抄 SectorBoard
 * 的失败态范式），**不写**「暂无数据」（那等于说接口通了、只是没内容，是假话）；
 * · `meta.coverage` 是**静态集成状态**（契约修订：该行是否配置了数据源
 * 序列，四行当前恒 true，不再由本轮 items 多少派生）——`coverage[key] === false` →
 * 该行「该行数据源尚未接入」（面向未来新增未接入的行），不摆空表格、不摆 0；
 * · 已接入但本轮取数失败 / 条目被新鲜度剔除（items 为空）→ 该行「该行数据暂时不可用」
 * （与「尚未接入」分开说：一个是没配置源，一个是源在本轮没取到）；
 * · `value === null` → 「—」（不美化、不猜一个数出来）。
 *
 * 方向（数字/颜色/箭头/正负号）：**不直接吃 payload.dir**，而按本站 收口的硬规则
 * （src/modules/present/lib/direction.ts）先按展示精度折算展示值、再由展示值定方向——「数字四舍五入后与颜色
 * 打架」（`+0.001%` 渲染成 `+0.00%` 却着红）是已修事故，不在这里重犯。d5 缺席时只出「—」，
 * 不拿 dir 编一个没有数字的方向。dir 保留为契约字段，仅不驱动着色。
 * 箭头字形用 ↑↓（明写）；DIRECTION_META.arrow 的 ▲▼ 属其它面板既有字形，此处按，
 * 但方向与颜色同源（同一个 PriceDirection 派生），不是两套判据。
 *
 * 量纲（**正确性要求，别顺手改**）：`d5Kind === 'abs'`（利率类）= 绝对变化，单位同 item.unit，
 * 展示为带符号绝对数 + 该单位（`+0.12%` 即 +12 个基点）；`d5Kind === 'pct'`（价格类）才是
 * 百分比变化（`+1.24%`）。**绝不做百分数折叠**（不做 `v > 1 → /100` 这类隐式折叠）——
 * 0.12 个百分点的利率变化折叠后会变成 12%，量纲错两个数量级。
 *
 * 375px：行名在上、条目网格在下，恒两列（grid-cols-2）；格子内部 flex-wrap，长名/长单位换行，
 * 无固定宽度故零横向溢出（也不做横向滚动——四行信息量小，滚起来反而看不见）。 */
import { useEffect, useState } from 'react'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate } from '@/modules/present/lib/dates'
import { DIRECTION_META, directionOfDisplayValue, toDisplayValue, type PriceDirection } from '@/modules/present/lib/direction'

// ── 契约类型（**本文件局部定义**：/api/regime 与 /api/sectors 同批并行接入，不进共享 type
// 文件，免得两个工程师改同一处；字段名/可空性逐字对齐）────────────────────────
type RegimeKey = 'rates' | 'fx' | 'commodity' | 'risk'
/** d5 的量纲：pct = 百分比变化（价格类）；abs = 绝对变化（利率类，**单位同 unit**）。 */
type RegimeD5Kind = 'pct' | 'abs'
/** 对风险资产的含义（后端给，前端只翻词：不重算、不落成对单只资产的投资建议措辞）。 */
type RegimeStance = 'tightening' | 'easing' | 'neutral'
type RegimeDir = 'up' | 'down' | 'flat'

interface RegimeItem {
  name: string
  value: number | null
  unit: string
  d5: number | null
  d20: number | null
  /** 归一化后允许为 null = 契约外的未知量纲：宁可不显示变化，也不用错的量纲说一遍假话 */
  d5Kind: RegimeD5Kind | null
  d5Unit?: string | null
  /** 后端按 d5 派生；本面板不使用（见文件头「方向」段），保留以对齐契约 */
  dir: RegimeDir
  /** 归一化后允许为 null = 契约外的未知用词：不显示标签（不默认成「中性」——那是编的） */
  stance: RegimeStance | null
  note?: string
}

interface RegimeRow {
  key: RegimeKey
  label: string
  items: RegimeItem[]
}

interface RegimePayload {
  asof: string
  rows: RegimeRow[]
  summary: string
  /** coverage = **静态集成状态**（该行是否配置了数据源序列，四行当前恒 true；
 * 本轮取数失败不再反映为 coverage=false，而是 items 为空 + meta.note 列明不可用序列）。
 * 恒四键；此处按契约形状声明，缺失在归一化层已补成 true（只有显式 false 才算未接入） */
  meta: { coverage: Record<RegimeKey, boolean>; note?: string }
}

// ── 展示常量（词与色全部取现有 token/既有词表；零新色值）────────────────────────────
/** 四行固定顺序 + 兜底行名（行名以 payload.label 为准，后端可改词；缺席时用兜底，不留空标题）。 */
const ROWS: { key: RegimeKey; label: string }[] = [
  { key: 'rates', label: '利率' },
  { key: 'fx', label: '美元与汇率' },
  { key: 'commodity', label: '商品' },
  { key: 'risk', label: '风险偏好' },
]

/** stance 用词与颜色（指定：偏紧红 / 偏松绿 / 中性灰）。只出用词，不写「利好/利空某资产」。 */
const STANCE_META: Record<RegimeStance, { label: string; cls: string }> = {
  tightening: { label: '中性偏紧', cls: 'text-up' },
  easing: { label: '偏松', cls: 'text-down' },
  neutral: { label: '中性', cls: 'text-ink2' },
}

/** 变化箭头（指定 ↑↓）；flat 不出箭头，与既有 arrowOf「0 不出箭头」同档。 */
const ARROW: Record<PriceDirection, string> = { up: '↑', down: '↓', flat: '' }

/** 展示小数位（前端约定「保留 1-2 位」）：现值与变化都取 2 位（利率变化 +0.12 = 12bp 可读）。 */
const DIGITS = 2

const fmtNum = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: DIGITS, maximumFractionDigits: DIGITS })

/** 带符号数字（0 不带号：`+0.00` 是假精度，与 fmtPct/fmtSignedAmt 同口径）。 */
const signed = (v: number) => (v > 0 ? `+${fmtNum(v)}` : v < 0 ? `-${fmtNum(-v)}` : fmtNum(v))

/** 值 + 单位：`%` 紧贴（5.01%），其余单位空格分隔（480.20 元/克）——`5.01 %` 是错的，
 * 量纲词（元/克、美元/桶）留一个空格才读得开，与 CommodityPane 的 `${v} ${unit}` 同款。 */
function withUnit(v: number, unit: string): string {
  if (!unit) return fmtNum(v)
  return unit === '%' ? `${fmtNum(v)}%` : `${fmtNum(v)} ${unit}`
}

/** 一个条目的变化展示三件（数字 / 颜色 / 箭头全派生自同一个**展示值**，禁各自判方向）。 */
function changeView(it: RegimeItem): { text: string; cls: string; arrow: string; title: string } {
  const none = { text: '—', cls: 'text-ink2', arrow: '', title: '5 日变化：无数据' }
  if (it.d5 == null || !Number.isFinite(it.d5)) return none
  // 契约外的量纲（后端字段变更？）：不显示优于用错量纲显示（abs/pct 差两个数量级）
  if (it.d5Kind == null) return { ...none, title: '5 日变化：量纲未知（d5Kind 非 pct/abs），不展示' }
  const dv = toDisplayValue(it.d5, DIGITS)
  const dir = directionOfDisplayValue(dv)
  // 变化量单位：优先服务端给的 d5Unit（利率类 = pp，与水平值单位 % 区分开）；
  // 老载荷没有该字段时回落按 d5Kind 推导（abs 沿用水平单位，pct 恒 %）。
  const d5Unit = it.d5Unit ?? (it.d5Kind === 'abs' ? (it.unit === '%' ? '%' : it.unit ?? '') : '%')
  const body = d5Unit === '%' ? `${signed(dv)}%` : `${signed(dv)}${d5Unit ? ` ${d5Unit}` : ''}`
  return {
    text: body,
    cls: DIRECTION_META[dir].color,
    arrow: ARROW[dir],
    // 绝对变化与百分比变化在屏幕上可能都是 `+0.12%`（利率 unit 就是 %）——用 title 把量纲讲明，
    // 否则读者会把 12 个基点读成 12% 的涨幅（这正是 要求 d5Kind 的原因）。
    title: it.d5Kind === 'abs'
      ? `5 日变化 ${body}：绝对变化（单位同前，利率类为百分点变化，不是涨跌幅）`
      : `5 日变化 ${body}：百分比变化`,
  }
}

function ItemCell({ item }: { item: RegimeItem }) {
  const chg = changeView(item)
  const stance = item.stance ? STANCE_META[item.stance] : null
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className="text-[11px] text-ink2">{item.name}</span>
        <span className="font-mono text-[12px] tabular-nums text-ink">
          {item.value == null || !Number.isFinite(item.value) ? '—' : withUnit(item.value, item.unit)}
        </span>
        <span className={cn('font-mono text-[11px] tabular-nums', chg.cls)} title={chg.title}>
          {chg.arrow ? `${chg.arrow} ` : ''}
          {chg.text}
        </span>
      </div>
      {(stance || item.note) && (
        <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5">
          {stance && (
            <span className={cn('shrink-0 text-[11px]', stance.cls)} title="对风险资产的含义（后端给定，非对单只资产的建议）">
              {stance.label}
            </span>
          )}
          {item.note && (
            <span className="min-w-0 truncate text-[11px] text-ink2" title={item.note}>
              {item.note}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

// ── 取数（模块级 60s 缓存 + in-flight 去重；形态照抄站内既有取数器）──────────────
/** 缓存 TTL：60s。只管前端重挂载 / 同屏双挂的去重（切页回来不重复打端点）；
 * 与服务端读缓存**不同档**——/api/regime 服务端读缓存是 5 分钟（修正：
 * 此前注释写「与服务端同档」不实），前端这 60s 只是客户端一层短窗，叠加在其上。 */
const TTL_MS = 60_000

let cache: { at: number; payload: RegimePayload } | null = null
let inflight: Promise<RegimePayload | null> | null = null

/** 响应 → 前端载荷；形状不对（非对象 / rows 不是数组）→ null = 取数失败（渲染诚实不可用态）。
 * 宽容只做在**枚举与可空性**上：未识别的 stance / d5Kind / 行键落 null 或跳过，
 * 绝不用默认值顶替——顶替出来的「中性」「百分比变化」都是编的。 */
function normPayload(body: unknown): RegimePayload | null {
  if (!body || typeof body !== 'object') return null
  const o = body as Record<string, unknown>
  if (!Array.isArray(o.rows)) return null
  const num = (v: unknown): number | null => {
    if (v == null || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const isKey = (v: unknown): v is RegimeKey => v === 'rates' || v === 'fx' || v === 'commodity' || v === 'risk'
  const itemsOf = (v: unknown): RegimeItem[] => {
    const arr: unknown[] = Array.isArray(v) ? v : []
    return arr.flatMap((raw) => {
      if (!raw || typeof raw !== 'object') return []
      const it = raw as Record<string, unknown>
      const name = str(it.name).trim()
      if (!name) return [] // 无名条目归不了属，跳过（不摆一行没有名字的数）
      return [{
        name,
        value: num(it.value),
        unit: str(it.unit).trim(),
        d5: num(it.d5),
        d20: num(it.d20),
        d5Kind: it.d5Kind === 'abs' || it.d5Kind === 'pct' ? it.d5Kind : null,
        // 变化量单位（服务端给；利率类 = pp）：白名单化，未知按 null（由渲染侧按 d5Kind 推导）
        d5Unit: str(it.d5Unit).trim() || null,
        dir: it.dir === 'up' || it.dir === 'down' ? it.dir : 'flat',
        stance: it.stance === 'tightening' || it.stance === 'easing' || it.stance === 'neutral' ? it.stance : null,
        note: str(it.note).trim() || undefined,
      }]
    })
  }
  const rowArr: unknown[] = o.rows
  const rows = rowArr.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return []
    const r = raw as Record<string, unknown>
    if (!isKey(r.key)) return [] // 四行固定：契约外的行键不渲染（版面按四行设计）
    return [{ key: r.key, label: str(r.label).trim(), items: itemsOf(r.items) }]
  })
  const meta = (o.meta && typeof o.meta === 'object' ? o.meta : {}) as Record<string, unknown>
  const cov = (meta.coverage && typeof meta.coverage === 'object' ? meta.coverage : {}) as Record<string, unknown>
  const coverage = {} as Record<RegimeKey, boolean>
  for (const k of ['rates', 'fx', 'commodity', 'risk'] as const) coverage[k] = cov[k] !== false
  return {
    asof: str(o.asof),
    rows,
    summary: str(o.summary).trim(),
    meta: { coverage, note: str(meta.note).trim() || undefined },
  }
}

/** 同步读缓存（TTL 内）——首帧就渲染，不留「加载中」闪跳；未命中/过期 → null。 */
function cachedRegime(): RegimePayload | null {
  return cache && Date.now() - cache.at < TTL_MS ? cache.payload : null
}

/** 取数（TTL 内先读缓存 + in-flight 去重）。失败/非 200/形状不对 → null；**失败不入缓存**。 */
function loadRegime(): Promise<RegimePayload | null> {
  const c = cachedRegime()
  if (c) return Promise.resolve(c)
  if (inflight) return inflight
  const p = fetch('/api/regime')
    .then(async (r) => {
      if (!r.ok) return null
      const body = await r.json().catch(() => null)
      const payload = normPayload(body)
      if (payload) cache = { at: Date.now(), payload }
      return payload
    })
    .catch(() => null)
    .finally(() => { inflight = null })
  inflight = p
  return p
}

/** 三态（payload 只在 ok 态存在——判别联合让渲染层免掉非空断言）。 */
type LoadState =
  | { status: 'loading'; payload: null }
  | { status: 'error'; payload: null }
  | { status: 'ok'; payload: RegimePayload }

function BoardView({ payload }: { payload: RegimePayload }) {
  return (
    <>
      {payload.summary && (
        <p className="border-b border-rule px-3 py-1.5 text-[13px] font-semibold leading-5 text-ink">{payload.summary}</p>
      )}
      {ROWS.map(({ key, label }) => {
        const row = payload.rows.find((r) => r.key === key)
        const items = row?.items ?? []
        // coverage = 静态集成状态：只有**显式 false** 才算未接入（缺失/未给 = 不声称
        // 未接入；此时有数就照常渲染）。本轮取数失败不再落到这个分支，而是下面的空 items 分支。
        const covered = payload.meta.coverage[key] !== false
        return (
          <div key={key} className="border-b border-rule px-3 py-2">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-3">
              <h3 className="shrink-0 font-serif text-[12px] font-bold tracking-[0.2em] text-ink sm:w-20">{row?.label || label}</h3>
              {!covered ? (
                <p className="text-[11px] leading-4 text-ink2">该行数据源尚未接入</p>
              ) : items.length === 0 ? (
                // 已接入但本轮没有条目（取数失败 / 条目被新鲜度剔除，meta.note 列明）：诚实写
                // 「暂时不可用」——**不写**「暂无数据」（那是在声称源正常、只是恰好没内容）。
                // 与 coverage=false 的「尚未接入」分开说，两个分支不混用文案。
                <p className="text-[11px] leading-4 text-ink2">该行数据暂时不可用</p>
              ) : (
                /* 窄屏两列（375px 零溢出）；宽屏四列 = 的「2-4 个小格」上限，跨行同列对齐便于扫读 */
                <div className="grid min-w-0 flex-1 grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-4">
                  {items.map((it, i) => <ItemCell key={`${it.name}-${i}`} item={it} />)}
                </div>
              )}
            </div>
          </div>
        )
      })}
      {/* 量纲图例：绝对/百分比两种变化在屏幕上可能同形（利率 unit 就是 %），一句话讲清读法 */}
      <p className="px-3 py-1 text-[11px] leading-4 text-ink2">
        变化 = 5 日变化；利率类为绝对变化（单位同前），价格类为百分比变化。
        {payload.meta.note && ` · ${payload.meta.note}`}
      </p>
      {/* 口径脚注：本面板是日线读数，页首磁带（IndexTape）是盘中实时报价，
 两者同一时刻数字不同是正常时差而非矛盾——不改数据源、不强行同数，就地标注口径 */}
      <p className="border-t border-rule/60 px-3 py-1 text-[11px] leading-4 text-ink2">
        口径：日线读数（各项标注截至日期），与页首磁带的盘中实时报价存在正常时差。
      </p>
    </>
  )
}

export default function RegimeBoard({ className }: { className?: string }) {
  const [state, setState] = useState<LoadState>(() => {
    const c = cachedRegime()
    return c ? { status: 'ok', payload: c } : { status: 'loading', payload: null }
  })
  // 重试凭据（照抄 SectorBoard）：失败不进缓存（见文件头），故重跑 effect
  // 即真重拉；成功后重试只命中缓存、不发请求
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    let alive = true
    const c = cachedRegime()
    if (c) {
      setState({ status: 'ok', payload: c })
      return () => { alive = false }
    }
    setState({ status: 'loading', payload: null })
    void loadRegime().then((payload) => {
      if (!alive) return
      setState(payload ? { status: 'ok', payload } : { status: 'error', payload: null })
    })
    return () => { alive = false }
  }, [nonce])

  // asof 只在此处折算一次（fmtDate 是全站日期格式单点：ISO 串也归一成 YYYY-MM-DD）
  const asof = state.status === 'ok' ? fmtDate(state.payload.asof) : ''

  return (
    <section className={cn('border border-rule bg-paper2/30', className)} aria-label="今日市场环境">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-rule px-3 py-1.5">
        <h2 className="whitespace-nowrap font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">今 日 市 场 环 境</h2>
        {asof && (
          <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-ink2" title="数据截至日">
            {asof}
          </span>
        )}
      </div>
      {state.status === 'ok' ? (
        <BoardView payload={state.payload} />
      ) : state.status === 'error' ? (
        // 失败不写「暂无数据」：那是在假装接口通了（前端约定）。
        // 失败文案 + 重试按钮：范式照抄 SectorBoard——重试经 nonce 重跑取数 effect
        // 失败态随之重置回 loading（失败不进缓存，故必发新请求）
        <p className="px-3 py-3 text-[11px] leading-4 text-ink2">
          市场环境数据暂时不可用。
          <button
            type="button"
            onClick={() => setNonce((n) => n + 1)}
            className="ml-2 font-semibold text-blue transition hover:underline"
          >
            重试
          </button>
        </p>
      ) : (
        <p className="px-3 py-3 text-[11px] leading-4 text-ink2">加载中…</p>
      )}
    </section>
  )
}
