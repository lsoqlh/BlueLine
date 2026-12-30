/**
 * 「深度档案」项目档案卡 + 可比公司表。
 *
 * 位置：个股概览第三列，五层归因卡之后、待验证预测（#forecast）之前，由 OverviewPane 挂载。
 *
 * - 默认态：头行（整行可点 min-h-[36px]）+ 主角行（主项目自动选中，params_total max）
 * + 精选 4 参数 2×2 网格（FIELDS_T1/ 纯函数，<4 显示实有，禁止空行凑数）。
 * - 展开态：项目选择条（tab 式，选中 border-brass bg-paper）+ 全参数分组网格
 * （资源→储量→DFS 经济→融资→许可，固定组序）+ 许可时间线（每行 <a> 整行可点）+ 可比段（行卡片）。
 * - 规则 1：数据来自旁路端点 GET /api/stock/project-profile / peer-table（组件内 fetch，
 * LayerAttributionCard 模式），不进 newsStore、不碰 /api/state 消费链（架构）。
 * - 诚实：参数值一律 <a href=evidence_url>（无 URL 不渲染链接）；low → 值 ink2 + 「低置信」小标；
 * inferred →「推断级」显式；空态三句（暂无项目档案/暂无参数数据/暂无可比公司）；
 * 不展示 schema/rows:0 内部状态。
 * - 硬规则：零新造色值（全 class 出自 tailwind.config.js 现有 token）；红涨绿跌不新增行情着色
 * （stage/relation/许可 chip 中性 ink2 族；市值/现金纯数值不着色—— 结论）；
 * 375px 零溢出（min-w-0 truncate 结构）；展开/折叠不写 URL、刷新回默认态（局部 useState）。 */
import { useEffect, useState } from 'react'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate } from '@/modules/present/lib/dates'
import {
  exitNoteCite, exitNoteLead, fetchProjectProfileCached, fmtBigCN, foldedParams, labelOfParam,
  LICENSE_ACTION_LABELS, LICENSE_STAGE_LABELS, mainProjectOf, ownershipText, PARAM_GROUPS,
  PARAM_GROUP_ORDER, peerParamCells, PEER_RELATION_LABELS, pickFeaturedParams,
  PROJECT_STAGE_LABELS, STAGE_ABBREV_TITLE, subjectPeerRow, valueOfParam,
  type LicenseEventItem, type PeerRowItem, type PeerTablePayload, type ProjectAssetItem,
  type ProjectParam, type ProjectProfilePayload,
} from '@/modules/present/lib/projectProfile'
// 现金金额格式化与「财务数字」块同源（fmtFinBig：0/负值照显、亿/万缩写）——同页同额同写法，
// 消除 实测看到的「财务表有现金、深度档案现金 —」同页矛盾。
import { fmtFinBig } from '@/modules/present/lib/fundamentals'
import { fetchStockSnapshot } from '@/modules/present/lib/stockCloseStore'
import { MISSING_UNAVAILABLE } from '@/modules/present/lib/emptyCopy'
import { EXTERNAL_LINK_NOTE } from '@/modules/present/components/CorrectionMarks'
import { withCurrency } from '@/modules/present/lib/exchange'
import type { StockSnapshot } from '@/types/news'

/**
 * 空盒税·快照降频：可比段行卡市值 = /api/stock/snapshot 旁路
 * 注记（行 2 尾段次要信息），原实现每行 useStockSnapshot（并发 3 发 + 5min 轮询），
 * 退市/未知票（先例行 ADT 等）首发即确认必败 → 之后每次展开/轮询都空烧一发。
 * 修法（组件内，不改 useStockSnapshot 消费面）：
 * - 串行化：展开态 3 路 snapshot 按行序单发（模块级 promise 链），峰在飞 = 1；
 * - 降频：不做 5min interval 轮询——捕获时注记新鲜度足够（行情侧「快照」语义）；
 * - 死票抑制：首发从 body.error 确认「已退市/未知个股/永久无数据」→ 入死票表，
 * DEAD_TTL 内不再发（30min 后自然恢复再试一次，数据修好能自愈）。
 * 共享 fetchStockSnapshot 单飞（与概览/列表同 ticker 并发仍 1 发， 不退化）。 */
const DEAD_SNAPSHOT_TTL_MS = 30 * 60_000
const deadSnapshotAt = new Map<string, number>()
let snapshotChain: Promise<unknown> = Promise.resolve()

function isDeadSnapshot(symbol: string): boolean {
  const at = deadSnapshotAt.get(symbol)
  if (at == null) return false
  if (Date.now() - at >= DEAD_SNAPSHOT_TTL_MS) {
    deadSnapshotAt.delete(symbol)
    return false
  }
  return true
}

function enqueueSnapshot<T>(task: () => Promise<T>): Promise<T> {
  const run = snapshotChain.then(task, task) // 前序无论成败都接续
  snapshotChain = run.then(() => undefined, () => undefined)
  return run
}

/** 可比行专用快照 hook：串行 + 死票抑制 + 无轮询（对比行市值非主信息）。 */
function usePeerSnapshot(symbol: string): { snap: StockSnapshot | null; loaded: boolean; failed: boolean } {
  const [snap, setSnap] = useState<StockSnapshot | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!symbol) return
    let stop = false
    if (isDeadSnapshot(symbol)) {
      setSnap(null)
      setLoaded(true)
      setFailed(true)
      return
    }
    setLoaded(false)
    setFailed(false)
    void enqueueSnapshot(async () => {
      try {
        const r = await fetchStockSnapshot(symbol)
        if (stop) return
        const d = r.body as ({ snapshot?: StockSnapshot | null; error?: string } | null)
        if (d?.snapshot) {
          setSnap(d.snapshot)
          setFailed(false)
        } else if (d?.error && /已退市|未知个股|永久无数据/.test(String(d.error))) {
          deadSnapshotAt.set(symbol, Date.now()) // 必败票：TTL 内不再发
          setFailed(true)
        } else if (!r.ok) {
          setFailed(true) // 429/5xx：暂不可用，下次展开再试
        }
        // 200 + snapshot null（行情未收录但非死票）→ loaded 显示 —，不标死
      } catch {
        if (!stop) setFailed(true)
      } finally {
        if (!stop) setLoaded(true)
      }
    }).catch(() => {
      if (!stop) {
        setFailed(true)
        setLoaded(true)
      }
    })
    return () => { stop = true }
  }, [symbol])
  return { snap, loaded, failed }
}

async function fetchPeers(ticker: string): Promise<PeerTablePayload> {
  const res = await fetch(`/api/stock/peer-table?ticker=${encodeURIComponent(ticker)}`)
  if (!res.ok) throw new Error(`peer-table ${res.status}`)
  return (await res.json()) as PeerTablePayload
}

/** stage chip（中性式样：非预测非涨跌；S27 白化词缩写解释进 title）。 */
function StageChip({ stage }: { stage?: string | null }) {
  if (!stage) return null
  return (
    <span
      className="shrink-0 rounded-none border border-rule bg-paper/60 px-1 py-px text-[11px] text-ink2"
      title={STAGE_ABBREV_TITLE[stage as string] ?? undefined}
    >
      {PROJECT_STAGE_LABELS[stage] ?? stage}
    </span>
  )
}

/** relation chip：同类可比/先例/同区；一句话依据进 title（删行化 title 口径）。 */
function RelationChip({ relation, note }: { relation: string; note?: string | null }) {
  return (
    <span
      className="shrink-0 rounded-none border border-rule bg-paper/60 px-1 py-px text-[11px] text-ink2"
      title={note ?? undefined}
    >
      {PEER_RELATION_LABELS[relation] ?? relation}
    </span>
  )
}

/** 单枚参数值锚：值 = text-blue（全链接化）；low → 值 ink2 + 「低置信」；无 URL 不渲染链接。 */
function ParamAnchor({ param, text, low }: { param: ProjectParam; text: string; low: boolean }) {
  const url = param.evidence?.url
  const t = param.evidence?.title
  const d = param.evidence?.date
  const titleParts = [t, d ? fmtDate(d) : ''].filter(Boolean)
  // 外链诚实标注：源链接失效（下线/改版/存档过期）是常态，统一声明；
  // 不主动 fetch 探测（零网络成本，如实标注而非假可用）。
  const evidenceTitle = [titleParts.join('（') + (titleParts.length > 1 ? '）' : ''), EXTERNAL_LINK_NOTE]
    .filter(Boolean).join(' · ')
  const value = (
    <>
      {text}
      {low && <span className="ml-1 align-baseline text-[11px] font-normal text-ink2">低置信</span>}
    </>
  )
  if (!url) {
    // 无 URL（契约 evidence_url NOT NULL，此为防御）：不渲染链接，诚实裸值。
    return <span className={cn('min-w-0 truncate text-[12px] font-semibold', low ? 'text-ink2' : 'text-ink')}>{value}</span>
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={evidenceTitle}
      className={cn(
        'min-w-0 truncate text-[12px] font-semibold hover:underline',
        low ? 'text-ink2' : 'text-blue',
      )}
    >
      {value}
    </a>
  )
}

/** 单枚参数格（组网格/精选网格共用）：标签（11px ink2）+ 值锚。 */
function ParamCell({ param, allParams }: { param: ProjectParam; allParams: ProjectParam[] }) {
  return (
    <div className="flex min-w-0 items-baseline gap-1.5">
      <span className="shrink-0 text-[11px] text-ink2">{labelOfParam(param, allParams)}</span>
      <ParamAnchor param={param} text={valueOfParam(param, allParams)} low={param.field_confidence === 'low'} />
    </div>
  )
}

/** 主角行：资产名 + stage chip + 许可当前态 + （location · 权属），全部 truncate。
 * C 档收尾：py-1 → py-0.5——默认态信息行非交互（整卡可点区=头行按钮），
 * A2 行距压缩同款；C 档实测差 1px 达标而调。 */
function MainRow({ project }: { project: ProjectAssetItem }) {
  const loc = project.location
  const own = ownershipText(project.ownership_pct)
  const meta = [loc, own].filter(Boolean).join(' · ')
  const lic = project.license_stage
  return (
    <div className="flex min-w-0 items-baseline gap-1.5 py-0.5">
      <span className="shrink-0 text-[12px] font-semibold text-ink">{project.asset_name}</span>
      <StageChip stage={project.stage} />
      {lic && (
        <span
          className="shrink-0 text-[11px] text-ink2"
          title="许可当前态"
        >
          · {LICENSE_STAGE_LABELS[lic] ?? lic}
        </span>
      )}
      {meta && <span className="min-w-0 flex-1 truncate text-[11px] text-ink2" title={meta}>{`（${meta}）`}</span>}
    </div>
  )
}

/** 参数分组网格（全参数，固定组序）；非折叠参数按组呈现。 */
function ParamGroups({ params }: { params: ProjectParam[] }) {
  const rows = foldedParams(params)
  if (!rows.length) {
    return <p className="py-1 text-[11px] leading-4 text-ink2">暂无参数数据</p>
  }
  const groups = new Map<string, ProjectParam[]>()
  for (const p of rows) {
    // 未知 field（未来新列）归入「其他」——不静默丢数据。
    const g = PARAM_GROUPS[p.field] ?? '其他'
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g)!.push(p)
  }
  const showGroups: string[] = []
  for (const g of PARAM_GROUP_ORDER) {
    if ((groups.get(g)?.length ?? 0) > 0) showGroups.push(g)
  }
  if (groups.has('其他')) showGroups.push('其他')
  return (
    <div className="py-1">
      {showGroups.map((g) => (
        <div key={g} className="mt-1.5 first:mt-0">
          <div className="text-[11px] font-bold text-ink2">{g}</div>
          <div className="space-y-1">
            {groups.get(g)!.map((p) => (
              <ParamCell key={p.field} param={p} allParams={params} />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

/** 许可时间线：每行整行 <a>（date/action/authority/case 案号 mono/outcome）；note 进 title。 */
function LicenseTimeline({ events }: { events: LicenseEventItem[] }) {
  if (!events.length) return null
  const sorted = [...events].sort((a, b) => String(a.date).localeCompare(String(b.date)))
  return (
    <div className="py-1">
      <div className="text-[11px] font-bold text-ink2">许可时间线</div>
      <div className="space-y-0.5 pt-0.5">
        {sorted.map((e) => {
          const label = LICENSE_ACTION_LABELS[e.action] ?? e.action
          const titleParts = [
            e.note,
            `${e.evidence?.title ?? ''}${e.evidence?.date ? `（${fmtDate(e.evidence.date)}）` : ''}`,
          ].filter(Boolean)
          const inner = (
            <>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{String(e.date).slice(0, 7)}</span>
              <span className="shrink-0 text-[11px] text-ink2">{label}</span>
              {e.authority && <span className="shrink-0 text-[11px] text-ink2">{e.authority}</span>}
              {e.case_reference && <span className="shrink-0 font-mono text-[11px] text-ink2">{e.case_reference}</span>}
              {e.outcome && <span className="min-w-0 flex-1 truncate text-[11px] text-ink" title={e.outcome}>{e.outcome}</span>}
            </>
          )
          if (!e.evidence?.url) {
            return (
              <div key={`${e.date}-${e.action}`} className="flex min-w-0 items-baseline gap-1.5">
                {inner}
              </div>
            )
          }
          return (
            <a
              key={`${e.date}-${e.action}`}
              href={e.evidence.url}
              target="_blank"
              rel="noopener noreferrer"
              title={[titleParts.join('；'), EXTERNAL_LINK_NOTE].filter(Boolean).join(' · ')}
              className="flex min-w-0 items-baseline gap-1.5 text-blue hover:underline"
            >
              {inner}
            </a>
          )
        })}
      </div>
    </div>
  )
}

/** 可比行卡片（行 = <li>）：行1 mono ink2 ticker + 资产名 + stage chip + relation chip；
 * 行2 参数组（min-w-0 truncate；值全部 <a href=行 evidence_url>，缺省）+ 市值/现金（shrink-0 ink2 tabular，
 * 两者都是旁路最新值——市值走行情快照、现金走 company_fundamentals，缺值才显示「—」，见下注释）。
 * relation_note 一句话依据不渲染（三问结论：删，进 title）；exit_note 出口注记为行 2 尾段可点。
 * self：本司行保留渲染，但 chip 槽改挂「本司」，**不**与可比行混同
 * ——比较完整性需要主角行在列，读者却常把它当成「第 N 家可比公司」。 */
function PeerRow({ row, self = false }: { row: PeerRowItem; self?: boolean }) {
  const { snap, loaded, failed } = usePeerSnapshot(row.company_ref)
  const cells = peerParamCells(row)
  // 市值 = 行情侧快照（useStockSnapshot 兜底，与基本面卡同源）。
  // 市值按市场标币种（.SS/.SZ→CNY、.HK→HKD、.AX→AUD、裸码→USD）
  // 值缺失（…/）不标——币种只在有真值时出现。
  const mcText = !loaded ? '…' : (!failed && snap?.marketCap != null ? withCurrency(fmtBigCN(snap.marketCap), row.company_ref) : '—')
  const snapNote = '行情旁路快照，非项目档案参数'
  // 现金 = company_fundamentals 旁路（服务端 读时合并进 dynamic_views，**随载荷到达
  // 零额外请求**：本司行取 project-profile 的 dynamic_views.cash、可比行取 peer-table 的同名字段）。
  // 原实现硬编码「现金 —」+ 注释「本阶段无前端读取端点」——值其实一直在
  // 载荷里（LTR.AX 实测 5.61 亿 AUD，与同页财务表「现金及等价物」逐字同源同额），前端未消费。
  // 口径：金额用与财务表同一格式化器（fmtFinBig，0/负值照显不折缺失）；币种用**源报表币种**
  // （cash.currency，如 0857.HK 财务为 CNY 而上市计价 HKD）——**不**用 currencyOf 按市场推断。
  const cashView = row.dynamic_views?.cash
  const cashValue = typeof cashView?.value === 'number' && Number.isFinite(cashView.value) ? cashView.value : null
  const cashAmount = cashValue == null ? null : fmtFinBig(cashValue)
  const cashText = cashAmount == null ? '—' : (cashView?.currency ? `${cashAmount} · ${cashView.currency}` : cashAmount)
  const cashDay = cashView?.as_of ? String(cashView.as_of).slice(0, 10) : null
  const cashTitle = cashValue == null
    ? '现金来源 company_fundamentals 无该票行——数据源未收录（非项目档案参数）'
    : `公司财务旁路（Yahoo quoteSummary）TTM 现金及等价物，非项目档案参数${cashDay ? ` · 更新 ${cashDay}` : ''}`
  const rowTitle = [row.relation_note, row.exit_note].filter(Boolean).join('；') || undefined
  // exit_note 主句可见 + 引注口径第二行小注（原实现 150 字整段
  // truncate + title，触屏零可达）。主句 = 首分句（出口事件本身），完整段仍进 title 锚。
  const exitLead = row.exit_note ? exitNoteLead(row.exit_note) : ''
  const exitCite = row.exit_note ? exitNoteCite(row.exit_note) : null
  return (
    <li className="border border-rule bg-paper/50 px-2 py-1.5">
      <div className="flex min-w-0 items-baseline gap-1.5">
        {/* 列表识别类一律 ink2：同行/可比行 ticker 是中性标识，
 无命中章/强调语义（同相关个股列表收口）。 */}
        <span className="shrink-0 font-mono text-[11px] font-bold text-ink2">{row.company_ref}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink" title={row.asset_name ?? undefined}>
          {row.asset_name ?? row.company_ref}
        </span>
        <StageChip stage={row.stage} />
        {self ? (
          /* 本司章：与 relation chip 同式样同槽位（零新造色值），词面即语义——本司没有
 「同类可比/先例/同区」关系（subjectPeerRow 的 relation 为空串），此前该槽留空，
 读者只能靠缺章去猜「这行是谁」。 */
          <span
            className="shrink-0 rounded-none border border-rule bg-paper/60 px-1 py-px text-[11px] text-ink"
            title="本司（当前标的）——非可比公司行"
          >
            本司
          </span>
        ) : row.relation ? <RelationChip relation={row.relation} note={row.relation_note} /> : null}
      </div>
      {/* 行 2：参数组 + 市值/现金尾段。**可折行**（现金补齐后 375px 实测：
 尾段由 1 项变 2 项 ≈ +105px，单行会把参数组挤到 78px 触发截断——「只显一两个
 参数」比「多一行」更伤）。`min-w-[7rem]`（112px）是折行判据：参数组仍能拿到
 ≥7rem 时并排（桌面实测 162px 不折、不截断），拿不到就整组下沉一行（375px 实测
 参数组取满整行）。尾段 shrink-0 不动：折行永远发生在「整组」粒度，不会内部劈开。 */}
      <div className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="min-w-[7rem] flex-1 truncate text-[11px] leading-4" title={rowTitle}>
          {cells.map((c, i) => {
            if (c.text == null) return <span key={i} className="text-ink2">— </span>
            return (
              <span key={i}>
                <a
                  href={c.href ?? undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={[rowTitle, EXTERNAL_LINK_NOTE].filter(Boolean).join(' · ')}
                  className="text-blue hover:underline"
                >
                  {c.text}
                </a>
                {c.confidence && (
                  <span
                    className="ml-1 rounded-none border border-rule bg-paper/60 px-1 py-px text-[11px] text-ink2"
                    title="资源置信档（JORC 三级：推断级/指示级/实测级）"
                  >
                    {c.confidence}
                  </span>
                )}
                <span className="text-ink2"> </span>
              </span>
            )
          })}
        </span>
        {/* ml-auto：折行时尾段仍贴行右缘（与不折行态同视觉），并排态无自由空间 → 无效无副作用 */}
        <span className="ml-auto flex shrink-0 items-baseline gap-2 text-[11px] tabular-nums text-ink2">
          <span title={`${snapNote}；${row.dynamic_views?.market_cap?.source ?? 'stock_market'}`}>市值 {mcText}</span>
          <span title={cashTitle}>现金 {cashText}</span>
        </span>
      </div>
      {exitLead && (
        <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-[11px] leading-4">
          <a
            href={row.evidence_url ?? undefined}
            target="_blank"
            rel="noopener noreferrer"
            title={[row.exit_note, EXTERNAL_LINK_NOTE].filter(Boolean).join(' · ') || undefined}
            className="shrink-0 text-blue hover:underline"
          >
            {exitLead}
          </a>
          {exitCite && (
            <span className="min-w-0 truncate text-[11px] text-ink2" title={row.exit_note ?? undefined}>
              {exitCite}
            </span>
          )}
        </div>
      )}
    </li>
  )
}

/** 可比段（展开态内）：head 计数 + 口径注（市值/现金来源）+ 行卡片。
 * 零同类行不另起空态句——计数「0 家」即最小可见缺省态。
 * subjectRow = 主角行（本司行）补首位。
 *
 * **计数口径**：计数 = 同类可比家数（不含本司）= payload.rows.length。
 * 把本司行计入会让零同类可比时显示「可比公司: 1 家」，而那 1 家就是本司自己，
 * 语义与事实相反。故本司行照渲染并恒挂「本司」章，家数只数同类行；
 * 零同类行 → 计数 0 家（「0 家」与「暂无同类可比公司」信息等价，后者只占版面）。 */
function PeerSection({ payload, failed, subjectRow }: {
  payload: PeerTablePayload | null
  failed: boolean
  subjectRow?: PeerRowItem | null
}) {
  if (failed) return <p className="py-1 text-[11px] leading-4 text-ink2">可比暂不可用</p>
  if (!payload) return <p className="py-1 text-[11px] text-ink2">…</p>
  const peerRows = payload.rows ?? []
  return (
    <div className="mt-1">
      <div className="flex items-baseline justify-between gap-2 border-b border-rule pb-1">
        <span className="text-[11px] font-bold text-ink2">可比公司: {peerRows.length} 家</span>
        {/* 口径注：现金不再来自行情快照——改读 company_fundamentals 旁路
 （载荷 dynamic_views.cash 读时合并），市值仍走行情快照；两者都是「最新值」。 */}
        <span className="shrink-0 text-[11px] text-ink2">市值 = 行情快照 · 现金 = 公司财务</span>
      </div>
      {/* 零同类行不再补一句「暂无同类可比公司」：计数「0 家」已把这件事
 说完，追加句占一行零信息（原则：低信息量诚实标注=噪声）。**缺省态仍在**——计数是
 最小可见缺省态（且只在载荷到达后渲染，不是加载态），本司行照旧在下并带「本司」章，
 读者不会把空段读成「没看」或「误把本司当可比」。 */}
      {(subjectRow || peerRows.length > 0) && (
        <ul className="mt-1.5 space-y-1.5">
          {subjectRow && <PeerRow key="peer-self" row={subjectRow} self />}
          {peerRows.map((r) => <PeerRow key={`${r.company_ref}-${r.relation}`} row={r} />)}
        </ul>
      )}
    </div>
  )
}

export default function ProjectProfileCard({
  ticker, open: openProp, onToggle,
}: {
  ticker: string
  /** 受控展开态 + 记忆（lib/iaOpen）；缺省 = 内部 useState（未接线消费方） */
  open?: boolean
  onToggle?: (v: boolean) => void
}) {
  const [profile, setProfile] = useState<ProjectProfilePayload | null>(null)
  const [peers, setPeers] = useState<PeerTablePayload | null>(null)
  const [profileState, setProfileState] = useState<'loading' | 'ok' | 'fail'>('loading')
  const [peerState, setPeerState] = useState<'loading' | 'ok' | 'fail'>('loading')
  const [innerExpanded, setInnerExpanded] = useState(false)
  const expanded = openProp ?? innerExpanded
  const setExpanded = (v: boolean) => { if (onToggle) onToggle(v); else setInnerExpanded(v) }
  const [selProjectId, setSelProjectId] = useState<string | null>(null)

  useEffect(() => {
    if (!ticker) {
      setProfile(null); setPeers(null); setProfileState('loading'); setPeerState('loading')
      setSelProjectId(null)
      return
    }
    let stop = false
    setProfile(null); setPeers(null); setProfileState('loading'); setPeerState('loading')
    // 切股只重置项目选择；展开态归受控记忆（analysis/profile 两处例外——relaunch
    // 后状态不变，切股不抹掉用户的阅读偏好）
    setSelProjectId(null)
    void fetchProjectProfileCached(ticker)
      .then((p) => {
        if (stop) return
        setProfile(p)
        // 空盒税：无 project 行 = 无档案（整卡不渲染），且不再白拉 peer-table——
        // 可比段依赖主项目（main 为 null 时 peer 段不可达），466 只空盒票省整条请求。
        if (p.projects.length > 0) {
          void fetchPeers(ticker)
            .then((q) => { if (!stop) setPeers(q) })
            .catch(() => { if (!stop) setPeerState('fail') })
            .finally(() => { if (!stop) setPeerState((s) => (s === 'fail' ? s : 'ok')) })
        } else {
          setPeers(null)
          setPeerState('ok')
        }
      })
      .catch(() => { if (!stop) setProfileState('fail') })
      .finally(() => { if (!stop) setProfileState((s) => (s === 'fail' ? s : 'ok')) })
    return () => { stop = true }
  }, [ticker])

  const projects = profile?.projects ?? []
  // 空盒税：端点确认 projects 为空 → 整卡不渲染（原「暂无项目档案」
  // 头行+空态 ≈65px/票；466 只无 project 行票占据浏览面）。渲染决策前置：不再有
  // 「档案暂不可用」与「暂无项目档案」两种空态分支 —— 后者整个消失。
  if (profileState === 'ok' && projects.length === 0) return null
  const main = mainProjectOf(projects)
  const sel = projects.find((p) => p.project_id === selProjectId) ?? main
  const params = sel?.params ?? []
  // B3（首屏压缩 C 档，清单）：精选参数 4 参 → 2 参——默认页更薄
  // 展开态全参数不变；pickFeaturedParams 本身仍是精选排序（只取前 2，其余留展开态）。
  const featured = main ? pickFeaturedParams(main.params).slice(0, 2) : []
  // 主角行（本司行）——本体取 peer-table subject，参数取项目档案主项目（同源，不重复取 subject 字段值）；
  // 现金取 project-profile 载荷自身的 dynamic_views.cash（同一响应同一源，零额外请求）。
  const subjectRow = subjectPeerRow(peers?.subject, main, profile?.dynamic_views?.cash ?? null)
  // 家数 = 同类可比行数（**不含本司行**——实测 6：原口径含本司，零同类行时
  // 全站显示「1 家可比」而那 1 家是本司自己）。本司行仍渲染并标「本司」，只是不计数。
  const peerTotal = peers ? peers.rows.length : null
  // 头行计数改「可渲染参数数」——params_total 含折叠字段
  // （capex_currency/assessment_unit/dfs_silver_price_unit 3 个 unit 字段 + 4 个并入主行的
  // 率/窗口字段），展开可见行 = foldedParams 过滤后；计数与展开态一致（原 26 vs 19 高报 37%）。
  const visibleCount = main ? foldedParams(main.params ?? []).length : 0
  const countText = main
    ? `${visibleCount} 项参数 · ${projects.length} 项目 · ${peerTotal ?? '…'} 家可比`
    : null
  const canExpand = !(profileState === 'fail' || main == null)

  return (
    /* 首屏压缩 C2：五层→档案 mt-3 → mt-2（12 → 8；A1 链式 gap 口径
 [12,20] → [8,20]，清单）。
：data-block="profile" 机检锚点——默认精选 2 参常驻
 （「深档（项目档案）收起（精选 2 参常驻）」）；展开态受控 + 记忆（lib/iaOpen）。 */
    <section data-block="profile" data-state={expanded ? 'expanded' : 'collapsed'} aria-label="深度档案" className="mt-2 border border-rule bg-paper2/40">
      <button
        type="button"
        aria-expanded={expanded}
        disabled={!canExpand}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-[36px] w-full items-center gap-2 px-2.5 text-left disabled:cursor-default"
      >
        <span className="shrink-0 text-[11px] font-bold tracking-wider text-ink2">深度档案</span>
        {canExpand && countText && (
          /* 口径常驻：计数与展开态一致、不随折叠消失、不 truncate */
          <span data-lineage className="inline-block min-w-0 flex-1 text-[11px] text-ink2">{countText}</span>
        )}
        {canExpand && <span className="shrink-0 text-[11px] text-ink2">{expanded ? '收起 ▴' : '展开 ▾'}</span>}
      </button>
      <div className="px-2.5 pb-2">
        {profileState === 'fail' ? (
          <p className="py-1 text-[11px] leading-4 text-ink2">{MISSING_UNAVAILABLE.profile}</p>
        ) : profileState === 'loading' ? (
          <p className="py-1 text-[11px] text-ink2">…</p>
        ) : main == null ? (
          <p className="py-1 text-[11px] leading-4 text-ink2">暂无项目档案</p>
        ) : (
          <>
            <MainRow project={main} />
            {expanded ? (
              <>
                {/* 项目选择条（tab 式；选中 border-brass bg-paper；「主」=默认主项目标注；
 渲染数 = 项目数，含单项目——断言） */}
                <div className="flex flex-wrap gap-1 py-1">
                    {projects.map((p) => {
                      const active = sel?.project_id === p.project_id
                      const isMain = main.project_id === p.project_id
                      return (
                        <button
                          key={p.project_id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setSelProjectId(p.project_id)}
                          className={cn(
                            'flex min-h-[36px] items-center gap-1.5 rounded-none border px-2 py-1 text-[11px]',
                            active ? 'border-brass bg-paper' : 'border-rule bg-paper/40 text-ink2',
                          )}
                        >
                          <span className={active ? 'font-semibold text-ink' : 'text-ink2'}>{p.asset_name}</span>
                          <StageChip stage={p.stage} />
                          {isMain && <span className="text-[11px] text-ink2" title="参数最多的主项目">主</span>}
                        </button>
                      )
                    })}
                  </div>
                <ParamGroups params={params} />
                <LicenseTimeline events={sel?.license_events ?? []} />
                <div className="mt-2 border-t border-rule pt-2">
                  <PeerSection payload={peers} failed={peerState === 'fail'} subjectRow={subjectRow} />
                </div>
              </>
            ) : (main.params ?? []).length === 0 ? (
              <p className="py-1 text-[11px] leading-4 text-ink2">暂无参数数据</p>
            ) : (
              <>
                {/* 精选 2 参数单行（B3 压缩 4 参 2×2 网格 → 2 参单行，展开态全参数不变）。
 单行 = 同排并置（flex-wrap 窄屏自然换行，375px 零溢出）；精选为空显示实有
 0 行（禁止空行凑数） */}
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1">
                  {featured.map((p) => <ParamCell key={p.field} param={p} allParams={main.params ?? []} />)}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </section>
  )
}
