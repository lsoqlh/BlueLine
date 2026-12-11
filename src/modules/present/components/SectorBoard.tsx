/**
 * 板块层（SectorBoard）：GET /api/sectors —— 把按 entities.metadata.industry 归并出的 ~25 个板块
 * 摆成一张可排序的板：一行一个板块（板块名 · 成员数 · 5 日 / 20 日中位涨跌 · 涨跌家数 ·
 * 领涨 / 领跌）。契约真源 = 后端接口，字段名 / 类型 /
 * 可空性一律以接口为准；本文件把这些类型就近定义（该契约目前只有本组件一个消费方）。
 *
 * 三条纪律（都是本仓踩过的老病防线，不是新规矩）：
 * ① **默认顺序 = 后端顺序（按成员数）**—— 明写「不要」默认按 5 日排。板块中位涨跌是
 * 结果，成员数才是板块体量；默认按涨跌排，读者会把「今天涨得多的板块」误读成后端口径。
 * 「5日 / 20日」两个按钮只做**本地排序**（不重排请求、不打端点），再点一次回到默认。
 * ② **涨跌的数字与颜色同源**（lib/direction 的判据链：真值 → 展示值 → 方向 / 正负号 / 着色）。
 * 各自内联三元会让 +0.004% 显示成 `+0.00%` 却着红（的老病）。
 * ③ **失败 ≠ 没有**：端点不可用 / 解析失败写「板块数据暂时不可用」（带重试），绝不写
 * 「暂无板块数据」——后者只留给后端明确回了**空数组**（前端约定：不假装有数据，
 * 也不把「取不到」说成「本来就没有」）。
 *
 * 取数：模块级 60s 缓存 + in-flight 去重（同站内既有取数器约定）——本组件会随
 * 路由切走切回，重复挂载不该反复打端点。**失败不进缓存**（否则点「重试」后 60s 内读回的还是
 * 那条失败记录，等于把一次网络抖动显示成持续故障）；成功（含合法的空数组）才进缓存。 */
import { useEffect, useMemo, useState } from 'react'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate } from '@/modules/present/lib/dates'
import { DIRECTION_META, directionOfDisplayValue, toDisplayValue } from '@/modules/present/lib/direction'

// ── 契约类型（接口契约；就近定义，暂不进 src/types）──────────────────

/** 领涨 / 领跌成员（d5 单位：%）。 */
interface SectorLeader {
  ticker: string
  name: string
  d5: number
}

/** 一个板块（后端按 n 降序给出；d1/d5/d20 为**中位数**，单位 %，样本不足即为 null）。 */
interface SectorRow {
  /** 稳定英文键（如 'industrial-metals'） */
  key: string
  /** 中文板块名（如 '工业金属'） */
  label: string
  /** 粗粒度板块标记（后端每行已给：材料/工业/科技/可选消费/通讯/金融/医疗保健/其他 8 个
 * 粗标签板块为 true）。缺席 → false（不标）。行名旁渲染「粗粒度」小徽标。 */
  coarse: boolean
  /** 板块内有日线的成员数 */
  n: number
  /** 板块中位「最近一日」涨跌 % */
  d1: number | null
  /** 板块中位 5 日涨跌 % */
  d5: number | null
  /** 板块中位 20 日涨跌 % */
  d20: number | null
  /** 上涨家数（最近一日 > +0.2%） */
  adv: number
  /** 下跌家数（最近一日 < -0.2%） */
  dec: number
  /** 平盘家数 */
  flat: number
  /** 按 d5 降序，最多 3（本组件只渲染前 2，见下方窄屏折叠注释） */
  leaders: SectorLeader[]
  /** 按 d5 升序，最多 3 */
  laggards: SectorLeader[]
}

/** 端点自述的覆盖面（meta；缺席 → null，脚注少写一句而已，不编数字）。 */
interface SectorsMeta {
  /** 参与归并的成员总数 */
  total: number
  /** 板块数（端口径；与 sectors.length 不一致时脚注如实并显两个数） */
  sectors: number
  /** 无细分行业归属的成员数（**已归入**「其他/未分类」等粗粒度板块，并非未计入任何板块—— 文案对齐） */
  unclassified: number
  /** 日线数据的滞后小时数（stock_market 最新一根 bar 距现在） */
  historyStaleHours: number
}

interface SectorsPayload {
  /** YYYY-MM-DD */
  asof: string
  sectors: SectorRow[]
  meta: SectorsMeta | null
}

// ── 取数（模块级缓存 + in-flight 去重；见文件头）────────────────────────────────

/** 缓存 TTL：60s。板块层是日线派生（stock_market 每日现算），60s 足够「切页回来不重复拉」，
 * 又让当日新收盘在 1 分钟内自然可。 */
const SECTORS_TTL_MS = 60_000

let sectorsCache: { at: number; payload: SectorsPayload } | null = null
let sectorsInflight: Promise<SectorsPayload | null> | null = null

/** 同步读缓存（TTL 内）——首帧就能渲染，不留「载入中」闪跳；未命中 / 过期 → null。 */
function cachedSectors(): SectorsPayload | null {
  return sectorsCache && Date.now() - sectorsCache.at < SECTORS_TTL_MS ? sectorsCache.payload : null
}

/**
 * 取数：TTL 内先读缓存，其次共享 in-flight promise，最后才真打端点。
 * 失败（非 200 / 网络 / 解析不出来）→ null，由消费方渲染诚实不可用态；**不写缓存**。 */
function loadSectors(): Promise<SectorsPayload | null> {
  const cached = cachedSectors()
  if (cached) return Promise.resolve(cached)
  if (sectorsInflight) return sectorsInflight
  const p = fetch('/api/sectors', { headers: { Accept: 'application/json' } })
    .then(async (r) => {
      if (!r.ok) return null
      const body = await r.json().catch(() => null)
      const payload = normSectors(body)
      if (payload) sectorsCache = { at: Date.now(), payload }
      return payload
    })
    .catch(() => null)
    .finally(() => { sectorsInflight = null })
  sectorsInflight = p
  return p
}

// ── 宽容归一化（字段别名不猜，只做「类型对不上就当缺」）──────────────────────────

/** 有限数值（number，或会被 JSON 序列化成字符串的数字）；其余 → null（**不拿 0 冒充缺值**）。 */
function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** 计数（家数）：非负整数，缺省 0（只用于 tooltip 与「>0 才显示」的档位）。 */
function count(v: unknown): number {
  return Math.max(0, Math.round(num(v) ?? 0))
}

const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null)

/** 领涨 / 领跌数组：既无名字又无代码、或 d5 非数的条目无法展示 → 整条跳过（不编一个 0.0%）。 */
function normMovers(raw: unknown): SectorLeader[] {
  if (!Array.isArray(raw)) return []
  const out: SectorLeader[] = []
  for (const item of raw) {
    const o = asRecord(item)
    if (!o) continue
    const d5 = num(o.d5)
    const ticker = typeof o.ticker === 'string' ? o.ticker : ''
    const name = typeof o.name === 'string' ? o.name : ''
    if (d5 == null || (!ticker && !name)) continue
    out.push({ ticker, name, d5 })
  }
  return out
}

/**
 * 端点响应 → 前端载荷。识别不出形状 → null（消费方写「暂时不可用」）。
 * 行级判据：label（或 key）+ 契约里**非空**的计数（n / adv / dec）齐了才认这一行；
 * d1/d5/d20 按契约可空，缺就渲染「—」。**数组非空却一行都认不出 = 契约漂移**，
 * 按解析失败处理——不能把「后端换了字段名」显示成「本站没有板块」（那是假陈述）。 */
function normSectors(body: unknown): SectorsPayload | null {
  const root = asRecord(body)
  if (!root || !Array.isArray(root.sectors)) return null
  const rows: SectorRow[] = []
  for (const item of root.sectors) {
    const o = asRecord(item)
    if (!o) continue
    const key = typeof o.key === 'string' ? o.key.trim() : ''
    const label = typeof o.label === 'string' ? o.label.trim() : ''
    const n = num(o.n)
    const adv = num(o.adv)
    const dec = num(o.dec)
    if ((!label && !key) || n == null || adv == null || dec == null) continue
    rows.push({
      key: key || label,
      // label 缺席时退回英文键：透出后端原值，好过编一个中文名
      label: label || key,
      // 粗粒度徽标：白名单化（仅显式 true 才标），缺席/未知 → false
      coarse: o.coarse === true,
      n: Math.max(0, Math.round(n)),
      d1: num(o.d1),
      d5: num(o.d5),
      d20: num(o.d20),
      adv: count(adv),
      dec: count(dec),
      flat: count(o.flat),
      leaders: normMovers(o.leaders),
      laggards: normMovers(o.laggards),
    })
  }
  if (root.sectors.length > 0 && rows.length === 0) return null
  const m = asRecord(root.meta)
  return {
    asof: typeof root.asof === 'string' ? root.asof : '',
    sectors: rows,
    meta: m
      ? {
          total: count(m.total),
          sectors: count(m.sectors),
          unclassified: count(m.unclassified),
          historyStaleHours: count(m.historyStaleHours),
        }
      : null,
  }
}

// ── 展示格式化 ────────────────────────────────────────────────────────────────

/**
 * 涨跌百分数（文案 + 颜色**单函数收口**，：正数带 `+`、1-2 位小数、后缀 `%`）。
 * 小数位按量级分档：|v| ≥ 1 → 1 位（板块中位涨跌多在 ±5% 内，一位够读），否则 2 位
 * （0.04% 若恒按 1 位会显示成 0.0%，读作「没动」，而它其实有方向）。
 * 负数由 toFixed 自带负号；四舍五入到 0（含负零）落 DIRECTION_META.flat 中性档——
 * 不出现「+0.00% 着红」这类自相矛盾的读数。 */
function fmtPct(v: number | null): { text: string; cls: string } {
  if (v == null || !Number.isFinite(v)) return { text: '—', cls: 'text-ink2' }
  const digits = Math.abs(v) >= 1 ? 1 : 2
  const dv = toDisplayValue(v, digits)
  const dir = directionOfDisplayValue(dv)
  return {
    text: `${dv > 0 ? '+' : ''}${dv.toFixed(digits)}%`,
    cls: cn('tabular-nums font-semibold', DIRECTION_META[dir].color),
  }
}

/** 「5日 +1.2%」小件：标签 ink2、数字带色（与方向同源，见文件头纪律②）。 */
function MedianCell({ label, value, title }: { label: string; value: number | null; title: string }) {
  const p = fmtPct(value)
  return (
    <span className="shrink-0 whitespace-nowrap text-[11px] text-ink2" title={title}>
      {label} <span className={cn('text-[12px]', p.cls)}>{p.text}</span>
    </span>
  )
}

/** 领涨 / 领跌条目（`名称 +5.2%`）。d5 **逐条**着色：全板块下跌时「领涨」本身也是跌的，
 * 按它自己的 d5 着色才不会出现「领涨却是绿字 / 正数却是红字」这类错配。 */
function Movers({ items }: { items: SectorLeader[] }) {
  if (!items.length) return <span className="text-ink2">—</span>
  return (
    <>
      {items.map((m, i) => {
        const p = fmtPct(m.d5)
        return (
          <span key={`${m.ticker}-${i}`} className="whitespace-nowrap">
            {i > 0 && <span className="text-ink2"> · </span>}
            <span className="text-ink" title={m.ticker}>{m.name || m.ticker}</span>{' '}
            <span className={p.cls}>{p.text}</span>
          </span>
        )
      })}
    </>
  )
}

/** 窄屏（<sm）单条「领涨/领跌」：整组占半行（flex-1）。
 * 组内**名称**是唯一可截断项（长基金名兜底，title 悬停看全）；**百分比 shrink-0**，
 * 永远落在容器内、不被祖先 overflow 裁掉（缺陷 ②：原一行 truncate 会把
 * 行尾的「领跌 -45.8%」整段顶出容器）。名称缺席 = 「—」，与 Movers 同款。 */
function MoverCompact({ label, m }: { label: string; m: SectorLeader | undefined }) {
  const p = m ? fmtPct(m.d5) : null
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-1">
      <span className="shrink-0 text-ink2">{label}</span>
      {m && p ? (
        <>
          <span className="min-w-0 flex-1 truncate text-ink" title={`${m.name || m.ticker}（${m.ticker}）`}>
            {m.name || m.ticker}
          </span>
          <span className={cn('shrink-0 tabular-nums', p.cls)}>{p.text}</span>
        </>
      ) : (
        <span className="text-ink2">—</span>
      )}
    </span>
  )
}

/** 排序档：default = 后端顺序（成员数），d5 / d20 = 本地排序（表头两个钮，本地排序即可）。 */
const SORTS = [
  { id: 'd5', label: '5日' },
  { id: 'd20', label: '20日' },
] as const
type SortKey = 'default' | (typeof SORTS)[number]['id']

type LoadState = { status: 'loading' | 'ok' | 'empty' | 'error'; payload: SectorsPayload | null }

/** 成功载荷 → 状态：空板块数组是「暂无板块数据」（合法成功态），不是失败。 */
function statusOf(payload: SectorsPayload): LoadState {
  return { status: payload.sectors.length ? 'ok' : 'empty', payload }
}

/** 顶部汇总口径说明（同一份文字进可见 title 与脚注，防「悬停说一套、正文说另一套」）。 */
const MEDIAN_NOTE =
  '中位数口径：板块涨跌 = 板块内成员各自涨跌的中位数（非市值加权——单只权重股不主导板块读数）。'

export default function SectorBoard() {
  const [state, setState] = useState<LoadState>(() => {
    const c = cachedSectors()
    return c ? statusOf(c) : { status: 'loading', payload: null }
  })
  const [sort, setSort] = useState<SortKey>('default')
  // 重试凭据：失败不进缓存（见文件头），故重跑 effect 即真重拉；成功后重试只命中缓存、不发请求
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    let alive = true
    const c = cachedSectors()
    if (c) {
      setState(statusOf(c))
      return () => { alive = false }
    }
    setState({ status: 'loading', payload: null })
    void loadSectors().then((payload) => {
      if (!alive) return
      setState(payload ? statusOf(payload) : { status: 'error', payload: null })
    })
    return () => { alive = false }
  }, [nonce])

  const payload = state.payload
  const rows = useMemo(() => {
    const list = payload?.sectors ?? []
    // 默认 = 后端顺序（按成员数）——**不重排**（明写「不要」默认 5 日）
    if (sort === 'default') return list
    const key = sort
    return [...list].sort((a, b) => {
      const va = a[key]
      const vb = b[key]
      // 缺值（该板块成员不足 5 / 20 根 bar）恒排最后：null 不是 0，不参与比较、也不当成最差
      if (va == null && vb == null) return 0
      if (va == null) return 1
      if (vb == null) return -1
      // 降序；相等返回 0 —— Array#sort 自 ES2019 稳定，同值行保持后端顺序，切来切去不抖
      return vb - va
    })
  }, [payload, sort])

  // 顶部汇总（`n 个板块 · 上涨 x / 下跌 y`）。口径 = 板块中位**最近一日**涨跌（d1）
  // 「上涨 / 下跌」读作「今天有多少个板块在涨」，与行内「涨/跌家数」（成员口径的 d1 分档）同一天
  // 5 日 / 20 日是行内展示的中期读数，不拿来数家数（否则顶部数字会随排序按钮的含义漂移）。
  const upSectors = rows.filter((r) => r.d1 != null && r.d1 > 0).length
  const downSectors = rows.filter((r) => r.d1 != null && r.d1 < 0).length
  const meta = payload?.meta ?? null
  const asof = payload ? fmtDate(payload.asof) || payload.asof : ''
  const staleNote = meta && meta.historyStaleHours > 0 ? `日线滞后 ${meta.historyStaleHours} 小时` : null
  // 与界面实态对齐——无细分行业归属的成员**计入了**「其他/未分类」等
  // 粗粒度板块行（页面可见），旧文案「未计入任何板块」与可见行矛盾，按实改写
  const unclassifiedNote = meta && meta.unclassified > 0 ? `${meta.unclassified} 只成员无细分行业归属，已归入『其他/未分类』等粗粒度板块` : null
  // 后端自述板块数与实到行数不一致 = 契约漂移信号（切片/过滤/坏行），如实并显两个数，不静默
  const countMismatch = meta && meta.sectors > 0 && meta.sectors !== rows.length ? `后端自述 ${meta.sectors} 个板块，本页渲染 ${rows.length} 行` : null
  const sortLabel = sort === 'default' ? null : SORTS.find((s) => s.id === sort)?.label ?? sort

  return (
    <section className="border border-rule bg-paper2/30 p-4" aria-label="板块层">
      <h2 className="mb-2 border-b border-rule pb-1.5 whitespace-nowrap font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">板 块 层</h2>

      {state.status === 'ok' && payload && (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-[12px] text-ink" title={`板块数 = 本页渲染的板块行数；板块中位「最近一日」涨跌 > 0 记上涨、< 0 记下跌（d1 缺失的板块不计入，共 ${rows.length - upSectors - downSectors} 个）`}>
            <span className="tabular-nums font-semibold">{rows.length}</span> 个板块 · 上涨 <span className="tabular-nums">{upSectors}</span> / 下跌 <span className="tabular-nums">{downSectors}</span>
          </span>
          <span className="text-[11px] text-ink2" title={[staleNote, countMismatch].filter(Boolean).join(' · ') || undefined}>
            数据截至 {asof || '—'}
          </span>
          <span className="whitespace-nowrap text-[11px] text-ink2" title={MEDIAN_NOTE}>中位数口径（非市值加权）</span>
          {/* 排序控件（表头两个按钮，本地排序；再点一次回后端默认顺序——与站内
 「点已选中项取消」的 chips 交互同款，不给第三个「恢复默认」按钮添乱） */}
          <span className="ml-auto flex shrink-0 items-center gap-1" role="group" aria-label="板块排序（本地排序）">
            <span className="text-[11px] text-ink2">中位涨跌排序</span>
            {SORTS.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={sort === s.id}
                onClick={() => setSort((cur) => (cur === s.id ? 'default' : s.id))}
                title={`按板块中位 ${s.label}涨跌降序（仅本地排序，不改后端返回顺序、不重新请求）；再点一次恢复默认（按成员数）`}
                className={cn(
                  'border px-1.5 py-px text-[11px] transition',
                  sort === s.id ? 'border-brass font-semibold text-brass' : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
                )}
              >
                {s.label}
              </button>
            ))}
          </span>
        </div>
      )}

      {state.status === 'loading' ? (
        <p className="py-4 text-center text-[11px] text-ink2">载入中…</p>
      ) : state.status === 'error' ? (
        // 端点不可用 / 解析失败： 前端约定写「暂时不可用」——**不写**「暂无板块数据」
        <p className="py-4 text-center text-[11px] text-ink2">
          板块数据暂时不可用
          <button
            type="button"
            onClick={() => setNonce((n) => n + 1)}
            className="ml-2 font-semibold text-blue transition hover:underline"
          >
            重试
          </button>
        </p>
      ) : state.status === 'empty' ? (
        <p className="py-4 text-center text-[11px] text-ink2">暂无板块数据</p>
      ) : (
        <>
          <ul className="border-t border-rule">
            {rows.map((r, i) => (
              <li key={`${r.key}-${i}`} className="border-b border-rule/60 px-2 py-1.5 last:border-b-0">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                  <span className="min-w-0 truncate text-[13px] font-semibold text-ink" title={r.label}>{r.label}</span>
                  {/* 粗粒度徽标：后端 `coarse:true` 的 8 个粗标签板块在板块名旁
 标出——它们的成员是直接挂在粗标签下的（含无细分行业归属者），中位读数与
 细分行业板块不完全是同一颗粒度，读者应能分辨。中性灰小胶囊，零新色 */}
                  {r.coarse && (
                    <span
                      className="shrink-0 whitespace-nowrap rounded-full border border-rule px-1.5 py-px text-[11px] leading-4 text-ink2"
                      title="粗粒度板块：按一级行业标签归并（含无细分行业归属的成员），颗粒度粗于细分行业板块"
                    >
                      粗粒度
                    </span>
                  )}
                  <span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-ink2" title="板块内有日线的成员数">{r.n} 只</span>
                  <MedianCell label="5日" value={r.d5} title="板块成员 5 日涨跌的中位数（成员不足 5 根日线则为 —）" />
                  <MedianCell label="20日" value={r.d20} title="板块成员 20 日涨跌的中位数（成员不足 20 根日线则为 —）" />
                  <span
                    className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-ink2"
                    title={`成员最近一日涨跌家数：>+0.2% 记涨、<-0.2% 记跌${r.flat > 0 ? `、其余 ${r.flat} 只记平` : ''}`}
                  >
                    涨 {r.adv} / 跌 {r.dec}
                  </span>
                </div>
                {/* 领涨 / 领跌（各 1-2 个，形如 `名称 +5.2%`）。
 ≥sm：两件并排；<sm：两件各占半行、百分比永不裁（375px 硬约束）。
 缺陷 ②：原来窄屏是**一条 truncate 文本**（`领涨 … · 领跌 …`），
 长基金名（南方东英SK海力士2倍杠杆产品 / 江苏龙蟠科技集团股份有限公司）把
 整行撑到 420px，容器只有 301px → 排在行尾的「领跌 -45.8%」落在 x=416..457，
 被 overflow:hidden 整段吃掉（截断 = 没显示）。现改为两个 flex-1 组：组宽由
 容器均分（真实放得下，不靠隐藏掩盖），组内**名称**可 truncate 兜底（长名，
 title 可悬停看全），**百分比 shrink-0 永不被裁**。保留中间「·」分隔以维持
 「领涨 … · 领跌 …」的读法。 */}
                <div className="mt-0.5 flex items-baseline gap-x-1.5 text-[11px] text-ink2 sm:hidden">
                  <MoverCompact label="领涨" m={r.leaders[0]} />
                  <span className="shrink-0 text-ink2">·</span>
                  <MoverCompact label="领跌" m={r.laggards[0]} />
                </div>
                <div className="mt-0.5 hidden flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[11px] text-ink2 sm:flex">
                  <span className="min-w-0"><span className="text-ink2">领涨</span> <Movers items={r.leaders.slice(0, 2)} /></span>
                  <span className="min-w-0"><span className="text-ink2">领跌</span> <Movers items={r.laggards.slice(0, 2)} /></span>
                </div>
              </li>
            ))}
          </ul>
          {/* 口径脚注（asof + 「中位数口径」提示）：行内数字怎么来的、顶部家数按哪个口径，
 就地答完——读者不该为了核一个数去翻端点契约。 */}
          <p className="mt-1 border-t border-rule pt-1 text-[11px] leading-4 text-ink2">
            {MEDIAN_NOTE}
            行内「涨 / 跌」为成员家数（最近一日 &gt;+0.2% 记涨、&lt;-0.2% 记跌）；顶部「上涨 / 下跌」按板块中位最近一日涨跌（d1）计，非 5 日。
            领涨 / 领跌按成员 5 日涨跌取头尾各 1-2 个（窄屏各 1 个），后端的 d5 单位已为 %。
            {sortLabel && ` 当前按 ${sortLabel} 中位涨跌降序（本地排序），再点按钮恢复默认（成员数）。`}
            {asof && ` 数据截至 ${asof}${staleNote ? `（${staleNote}）` : ''}。`}
            {unclassifiedNote && ` ${unclassifiedNote}。`}
            {countMismatch && ` ${countMismatch}。`}
          </p>
        </>
      )}
    </section>
  )
}
