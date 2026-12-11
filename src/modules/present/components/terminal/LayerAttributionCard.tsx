/**
 * 五层归因卡片（+ five-layer-attribution-default-state- 方案）。
 *
 * 位置：个股概览第三列，AI 分析之后、待验证预测列表（#forecast）之前，
 * 由 OverviewPane 挂载（本组件只做渲染与旁路 fetch）。
 *
 * - 默认态：头行（整行可点，min-h 36px）+ 基准排序
 * top-1 精选行（只显最强一层 rank-1），rank-1 行首挂「首要驱动」brass 徽标
 * （不加行高）；第二 SELECTED 行（弱/中信号）移入「展开全部五层」。
 * 对齐：徽标可见性由服务端 mainTension 决定（方向层 |score| 最高；
 * 层间信源均弱 → null）——null 时不挂徽标，改出诚实空态短句「暂无首要驱动（层间信源均弱）」。
 * L2 席位：L2 eligible 且 strong/moderate 且非 seat1 必占 seat2（展开态含）。
 * 全空态（eligible=0）：「暂无足够依据」+ 查看五层按钮，不堆叠空行。
 * - 展开态：mainTension 完整句引导行 + 固定 L1→L5 五行；无信号层走
 * **最小可见缺省态**（层名 + 灰点，无徽章/无强度档/无占位句——，
 * 「暂无依据」整句只留 sr-only 供读屏）；direction=unknown 但 strength≠none 的层显示
 * 强度档 + 摘要、不显示徽章；行可点展开传导说明（channel）与 ≤2 条依据。
 * - 规则 1：数据来自旁路端点 /api/stock/layer-signals（组件内 fetch，同
 * StockMarketPanel 惯例），不进 newsStore、不碰 /api/state 消费链。
 * - C8：加载态双行占位（与真实行同构，消除切股 CLS 0-33px）；
 * 失败态补「重试」按钮（同 OverviewPane 行情失败态样式）。
 * - C9：模块级 TTL 缓存（10 分钟 + in-flight 去重，仿 screener），
 * 避免逐次切股重拉；失败不写缓存。
 * -：头行「五层归因」后挂公司行动语境徽标（载荷 actionContext，
 * 只读字段）：M&A→重组/并购期 / cap-action→股本交易期 / suspension→停复牌期 /
 * ex-dividend→除息期，多 kind 以 · 连接、语序=服务端传入序；零颜色编码（定性语境
 * 非方向，中性 ink2 族）；无字段/空命中不渲染。映射与 title 文案见 lib/layerSignals.ts。
 * - 方向/强度视觉分离：方向词（利好/利空/交织）是**唯一**
 * 语义色来源（DirectionBadge，up/down/ink2 三态）；强度词降为 10px 中性 ink2
 * （StrengthText），方向未判定时出「密度·强」等依据词 + title（strengthDisplay）。
 * 实测「L3 产业 强」被读成强烈看多的靶点在此收口——强度绝不沾红绿。
 * - 硬规则：零新造色值（class 全部出自 tailwind.config.js 现有 token）；375px 零溢出
 * （min-w-0 truncate 结构）；展开/折叠不写 URL、刷新回默认态（局部 useState）。 */
import { useEffect, useState } from 'react'
import { cn } from '@/modules/present/lib/utils'
import { adminHeaders } from '@/modules/present/lib/api'
import { MISSING_UNAVAILABLE } from '@/modules/present/lib/emptyCopy'
import { useAuth } from '@/modules/present/hooks/useAuth'
import {
  actionContextBadgeText, actionContextTitle, basisCount, clippedSummary, evidenceSummaryOf,
  LAYER_DIRECTION_META, LAYER_ORDER, LAYER_USER_LABEL, maLineText,
  pickTop2, strengthDisplay, zhEnumText,
} from '@/modules/present/lib/layerSignals'
import type { CompanyActionContext, LayerDirection, LayerEvidence, LayerKey, LayerSignal, LayerSignalsPayload, MaSignal, MotiveReviewApi } from '@/modules/present/lib/layerSignals'
// 载荷读取（fetch + C9 TTL 缓存 + in-flight 去重）已提取共享 feed：除息诚实降级
// 要由概览价格区同读 actionContext.exDividend——两处消费同一缓存同一语义
// 见 lib/layerSignalsFeed.ts 文件头。
import { useLayerSignals } from '@/modules/present/lib/layerSignalsFeed'

// ── 并购视角综述（呈现面，backend-dev 端点）────
// 契约：GET /api/stock/motive-review?ticker=（游客可读）→ {review|null, meta.status}；
// POST ?ticker=&force=1（x-admin-token）→ 200 {review, meta{status:generated,
// cached, checksum}} / 502 {review:null, meta{status:failed}, error, violations,
// contract}。旁路叙述面（阶段 1 纪律）——不进 newsStore、不碰 /api/state 消费链。
// C9 同款模块级 TTL + in-flight 去重（10 分钟窗口兜同一标签页反复切股/反复展开；
// 失败不写缓存、错误不固化）。
const MOTIVE_REVIEW_TTL_MS = 10 * 60_000
const motiveReviewCache = new Map<string, { at: number; data: MotiveReviewApi }>()
const motiveReviewInFlight = new Map<string, Promise<MotiveReviewApi>>()

/** TTL 内缓存命中（同步；POST 生成成功也会写入——重复点击/二次展开零重拉）。 */
function getMotiveReviewCached(ticker: string): MotiveReviewApi | null {
  const hit = motiveReviewCache.get(ticker)
  return hit && Date.now() - hit.at < MOTIVE_REVIEW_TTL_MS ? hit.data : null
}

async function fetchMotiveReview(ticker: string): Promise<MotiveReviewApi> {
  const hit = getMotiveReviewCached(ticker)
  if (hit) return hit
  const running = motiveReviewInFlight.get(ticker)
  if (running) return running
  const p = fetch(`/api/stock/motive-review?ticker=${encodeURIComponent(ticker)}`)
    .then((r) => { if (!r.ok) throw new Error(`motive-review ${r.status}`); return r.json() as Promise<MotiveReviewApi> })
    .then((data) => { motiveReviewCache.set(ticker, { at: Date.now(), data }); return data })
  motiveReviewInFlight.set(ticker, p)
  p.finally(() => motiveReviewInFlight.delete(ticker)).catch(() => {})
  return p
}

/** 依据日期短格式：ISO/长串防御裁剪 → MM/DD。 */
function fmtEvDate(date: string): string {
  return (date ?? '').slice(0, 10).replace(/-/g, '/').slice(5)
}

/**
 * 卡片内方向徽章（本地覆盖已于 撤除）：
 * 原 为规避 bg-up/10、bg-down/10 叠卡片 paper2/40 复合底
 * 对比度 4.34/4.40 < 4.5，在本组件内覆盖 up/down 样式。 该组合在
 * 源头收口（DIRECTION_META 全族去同色低透明底，样式规范，②），
 * 本地覆盖与共享样式逐字相同 → 删除，直接复用 LAYER_DIRECTION_META.cls
 * （positive→up、negative→down、mixed→flat、unknown→null 不渲染）。 */
function DirectionBadge({ direction }: { direction: LayerDirection }) {
  const meta = LAYER_DIRECTION_META[direction]
  if (!meta) return null
  return (
    <span className={cn('shrink-0 rounded-none border px-1 py-px text-[11px] font-semibold', meta.cls)}>
      {meta.label}
    </span>
  )
}

/**
 * 强度档文字（方向/强度视觉分离）：
 * - 10px 中性 ink2（比层名 11px 更小一档）——强度是档位、不是方向，**绝不沾红绿**
 * （红涨绿跌语义色只归方向徽章：利好=up / 利空=down / 交织=ink2）；
 * - 方向未判定（direction='unknown'）时由 strengthDisplay 出「密度·强」等
 * （依据词 + 强度）， title 载「该层方向未判定（仅事件密度）」——实测
 * 「L3 产业 强」被读成强烈看多的靶点：强度词不再单独出现冒充方向；
 * - strength='none' → 不渲染（调用方已按「暂无依据」分叉，此处判空兜底）。 */
function StrengthText({ s }: { s: Pick<LayerSignal, 'layer' | 'direction' | 'strength'> }) {
  const d = strengthDisplay(s)
  if (!d) return null
  return (
    <span className="shrink-0 text-[11px] text-ink2" title={d.title ?? undefined}>
      {d.text}
    </span>
  )
}

/** 「首要驱动」brass 徽标（bg-brass/10 text-brass-deep，
 * 同 ticker 章样式族）；visible=false 时同 class + invisible 占位保持列对齐
 * （visibility:hidden 保留布局空间、连边框一并隐藏——不加行高、不读屏，
 * 也不引入 brass 之外任何色值，M3 机检零例外）。 */
function MainTensionBadge({ visible }: { visible: boolean }) {
  return (
    <span
      aria-hidden={!visible}
      className={cn(
        'shrink-0 rounded-none border border-brass/40 bg-brass/10 px-1 py-px text-[11px] font-bold text-brass-deep',
        !visible && 'invisible',
      )}
    >
      首要驱动
    </span>
  )
}

/**
 * 公司行动语境徽标：归因卡头行「五层归因」之后。
 * - 数据：载荷 actionContext（只读字段；null/空 → 渲染 null，不占位、不堆叠空态）；
 * - 文案：M&A→重组/并购期、cap-action→股本交易期、suspension→停复牌期、
 * ex-dividend→除息期（取舍理由见 layerSignals.ts ACTION_KIND_BADGE 注释）；
 * 多 kind 以 · 连接、语序 = 服务端传入序（ACTION_KINDS 序）；
 * - 零颜色编码：定性语境非方向信号，红涨绿跌纪律不适用——中性 ink2 字 +
 * border-rule + bg-paper2/60（同 MaSignalRow「并购动机」标签族），零新造色值/字号；
 * - 375px：min-w-0 truncate 兜底（卡片头行 min-h 36px 不变，A1 卡高闸 ≤125px 不动）；
 * title 为桌面端悬停说明，触屏等价 = 徽标字面本身在卡头可。 */
function ActionContextBadge({ ctx }: { ctx: CompanyActionContext | null | undefined }) {
  const text = actionContextBadgeText(ctx)
  if (!text) return null
  return (
    <span
      className="min-w-0 truncate border border-rule bg-paper2/60 px-1 py-px text-[11px] font-bold text-ink2"
      title={actionContextTitle(ctx)}
    >
      {text}
    </span>
  )
}

/**
 * 加载态占位：切股 CLS 根因是
 * 加载态单行「…」→ 完成态多行。修法按 建议「占位行与完成态同构」：复刻 DefaultRows
 * 的完整行结构（badge 槽 + mono Ln + 层短名 + 强度档 + 12px 摘要），内容 invisible 只留
 * 「加载中…」提示——B2 后默认态是 rank-1 单行，占位同步单行才同构（CLS≈0）；
 * 零新色值（text-ink2 族），aria-hidden 不读屏；摘要槽 min-w-0 flex-1 truncate 同 DefaultRows。 */
function LoadingBody() {
  return (
    <ul aria-hidden className="select-none">
      <li className="flex items-center gap-1.5 py-0.5">
        <MainTensionBadge visible={false} />
        <span className="invisible shrink-0 text-[11px] text-ink2">公司本体</span>
        <span className="invisible shrink-0 text-[11px] text-ink2">强</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink2">加载中…</span>
      </li>
    </ul>
  )
}

/** 默认态精选行：首要驱动徽标列 → 方向徽章 → L{n}（mono）+ 层短名 →
 * 强度档 → 依据摘要（text-ink 12px truncate，title 存全文）。375px 零溢出：
 * 固定件全部 shrink-0、摘要 min-w-0 flex-1 truncate。
 * showBadge=false（服务端 mainTension=null， 对齐）：全行徽标占位 invisible——
 * 列宽保留、不出现「悬空徽标」（徽标只跟服务端判定走，绝不自挂）。
 * C 档收尾：默认行 py-1 → py-0.5——默认态行非交互（点击只作用头行按钮），
 * A2 行距压缩同款（形状/内容不动）；aC 档实测差 1px 达标而调。 */
function DefaultRows({ signals, showBadge }: { signals: LayerSignal[]; showBadge: boolean }) {
  return (
    <ul>
      {signals.map((s, i) => (
        /* data-layer：机器可读层键（实测 去掉了用户可见的 L{n} 前缀，
 verify-ui 的层序/挑选断言改读本属性——技术键只进属性，不进文案）。 */
        <li key={s.layer} data-layer={s.layer} className="flex items-center gap-1.5 py-0.5">
          <MainTensionBadge visible={showBadge && i === 0} />
          <DirectionBadge direction={s.direction} />
          <span className="shrink-0 text-[11px] text-ink2">{LAYER_USER_LABEL[s.layer]}</span>
          <StrengthText s={s} />
          <span className="min-w-0 flex-1 truncate text-[12px] text-ink" title={zhEnumText(evidenceSummaryOf(s))}>
            {clippedSummary(s)}
          </span>
        </li>
      ))}
    </ul>
  )
}

/** 空态：eligible=0 分叉——
 * basisCount=0（全空）→「暂无足够依据」；basisCount>0（有依据但方向暂不可判）
 * →「有依据但方向暂不可判，展开查看」，口径诚实：这些层在展开态有强度档与依据可看。
 * basisCount 口径与头行「N/5 层有数据」同源（strength≠none 层数），不列空行、不编造。
 * 口径文案：n 统计的是**有数据的层数**（含 direction=unknown 的层），并不等于
 * 「方向有依据」——故头行由「N/5 层有依据」改为「N/5 层有数据（可展开）」，判据与计数不变。 */
function EmptyBody({ n }: { n: number }) {
  return (
    <p className="py-1 text-[11px] leading-4 text-ink2">
      {n > 0 ? '有依据但方向暂不可判，展开查看' : '暂无足够依据'}
    </p>
  )
}

/** 展开态单层行：
 * 层级全名 / 方向徽章（可计算时）/ 强度档 / ≤2 条依据摘要（truncate）；
 * direction=unknown 但 strength≠none：显示强度档+摘要、不显示徽章；
 * 无信号层：最小可见缺省态（层名 + 灰点 + title），无徽章/无强度档/无占位句
 * （原句「暂无依据」仅留 sr-only，见上）。
 * 有 channel 或依据的行可点开传导说明与依据（≤2 条；L2 除外—— 邻距可
/**
 * L2 依据可见性（邻距可见性）：L2 证据服务端拼装为 [er-边×2, adj-邻距×1]，
 * adj 保底追加在第 3 位——原 slice(0,2) 会把邻距剪掉。改「边类 er-* 前 2 + 邻距类
 * adj-* 前 1」（共 ≤3 条）；无 adj-*（同公司/无邻据票）时退回前 2 条，行为不变。
 * 其余层依据为 event-/factor-/quote- 前缀，无 er/adj 匹配 → 仍按前 2 条，零变化。 */
function evidenceVisible(evs: LayerEvidence[]): LayerEvidence[] {
  const er = evs.filter((e) => e.ref.startsWith('er-')).slice(0, 2)
  const adj = evs.filter((e) => e.ref.startsWith('adj-')).slice(0, 1)
  if (er.length === 0 && adj.length === 0) return evs.slice(0, 2)
  return [...er, ...adj]
}

function ExpandedRow({ layerKey, signal }: { layerKey: LayerKey; signal: LayerSignal | undefined }) {
  const [open, setOpen] = useState(false)
  if (!signal || signal.strength === 'none') {
    return (
      /* 原渲染整句「暂无依据」，与证据行同一排版档位——一句无内容的
 占位被读成「这层有东西」。
 改**最小可见缺省态**：层名保留（读者需要知道这层被核查过、不是漏渲染）+ 一个灰点
 （`·`，ink2 token，零新造色值），行距降到 py-0.5 与证据行拉开档位，原因进 title。
 **不删成沉默**：sr-only 保留原句给读屏（视觉删、语义不删）；该句同时是 verify-ui
 M5/L5 断言的判定串（innerText 含 sr-only 文本，实测 Chrome 成立）——断言不失效。
 机检锚点：`data-empty="1"`（比字符串匹配稳，新断言建议改读此属性）。 */
      <li
        data-layer={layerKey}
        data-empty="1"
        className="flex items-center gap-1.5 py-0.5"
        title="该层暂无可展示依据（已核查：无信号）"
      >
        <span className="shrink-0 text-[11px] text-ink2">{LAYER_USER_LABEL[layerKey]}</span>
        <span aria-hidden="true" className="text-[11px] leading-none text-ink2">·</span>
        <span className="sr-only">暂无依据</span>
      </li>
    )
  }
  const s = signal
  // 英文枚举中文化后再拼接（L3 channel「密度档：strong」等）
  const titles = (s.evidence ?? []).slice(0, 2).map((e) => zhEnumText(e.title))
  const evidenceText = titles.join('；')
  const expandable = Boolean(s.channel || (s.evidence?.length ?? 0) > 0)
  const inner = (
    <>
      <span className="shrink-0 text-[11px] text-ink2">{LAYER_USER_LABEL[layerKey]}</span>
      <DirectionBadge direction={s.direction} />
      <StrengthText s={s} />
      {evidenceText && (
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink" title={evidenceText}>
          {evidenceText}
        </span>
      )}
      {expandable && (
        <span className="shrink-0 text-[11px] font-bold text-ink2">{open ? '▴' : '▾'}</span>
      )}
    </>
  )
  if (!expandable) {
    return <li data-layer={layerKey} className="flex w-full items-center gap-1.5 py-1">{inner}</li>
  }
  return (
    <li data-layer={layerKey}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={open ? '点击收起传导说明' : '点击展开传导说明与依据'}
        className="flex w-full items-center gap-1.5 py-1 text-left"
      >
        {inner}
      </button>
      {open && (
        <div className="border-l border-rule pb-1 pl-6 pr-1">
          {s.channel && (
            <p className="text-[11px] leading-4 text-ink">
              <span className="font-semibold text-ink2">传导：</span>
              {zhEnumText(s.channel)}
            </p>
          )}
          {evidenceVisible(s.evidence ?? []).map((e) => (
            <p key={e.ref} className="truncate text-[11px] leading-4 text-ink2" title={`${e.date.slice(0, 10)} ${zhEnumText(e.title)}`}>
              依据 · {fmtEvDate(e.date)} · {zhEnumText(e.title)}
              {/* 因子注记：factor-* 证据来自量化因子引擎（company_factors），
 非事件/公告原文——标注来源性质，避免被读成「又一条新闻」 */}
              {e.ref.startsWith('factor-') && <span className="ml-1 text-[11px] text-ink2">量化因子</span>}
            </p>
          ))}
        </div>
      )}
    </li>
  )
}

/**
 * 并购动机信号标签行（ma-prediction-reassessment- 阶段 1，
 * 个股页/L2 信号位标签行——状态性信号，不进 forecast 账本，不进默认态 top-2 席位）。
 * - 位置：五层展开态 L2 关联方层行正下方（「L2 关联方层加标签行」；默认态不收行——
 * A1 增量回归闸 五层卡高 ≤125px 硬约束，默认态 +1 行 ≈ +24px 即破闸 103→127）；
 * - 诚实零噪音：无 maSignal 或判定文案为空 → 渲染 null，不留空行；
 * - 样式同 L2 行族：text-[11px] 骨架 + gap-1.5 + py-1、依据块复现 ExpandedRow 的
 * border-l border-rule 结构；中性 ink2 族——状态信号不是涨跌，不用 up/down 色
 * （红涨绿跌纪律不适用，原话「零新造色值/中性 ink2」）；
 * - 可点开依据（evidence ≤2 条，同 ExpandedRow 摘要口径）；依据空则整行不可点。 */
function MaSignalRow({ ma }: { ma: MaSignal | null | undefined }) {
  const [open, setOpen] = useState(false)
  const line = maLineText(ma)
  if (!line) return null
  const evs = (ma?.evidence ?? []).slice(0, 2)
  const inner = (
    <>
      <span className="shrink-0 border border-rule bg-paper2/60 px-1 py-px text-[11px] font-bold text-ink2">
        并购动机
      </span>
      <span className="min-w-0 flex-1 truncate text-[12px] text-ink" title={line}>
        {line}
      </span>
      {evs.length > 0 && (
        <span className="shrink-0 text-[11px] font-bold text-ink2">{open ? '▴' : '▾'}</span>
      )}
    </>
  )
  if (evs.length === 0) {
    return <li className="flex w-full items-center gap-1.5 py-1">{inner}</li>
  }
  return (
    <li className="w-full">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={open ? '点击收起依据' : '点击展开并购动机依据'}
        className="flex w-full items-center gap-1.5 py-1 text-left"
      >
        {inner}
      </button>
      {open && (
        <div className="border-l border-rule pb-1 pl-6 pr-1">
          {evs.map((e) => (
            <p key={e.ref} className="truncate text-[11px] leading-4 text-ink2" title={`${e.date ? e.date.slice(0, 10) + ' ' : ''}${e.title}`}>
              依据{e.date ? ` · ${fmtEvDate(e.date)}` : ''} · {e.title}
            </p>
          ))}
        </div>
      )}
    </li>
  )
}

/**
 * 并购视角综述折叠区（呈现面，* 方案：信号位折叠区——承接已有 maSignal 标签行，无信号不显示；默认收起，
 * 展开见 title+全文）。
 * - 位置：五层展开态 L2 → MaSignalRow（并购动机标签行）正下方；仅在
 * payload.maSignal 存在时渲染（MaReviewRow 内部门控——与 MaSignalRow 同源：
 * mapMaSignals 非 null ⇒ label 非空 ⇒ MaSignalRow 必渲染，无悬挂入口）。
 * - 状态徽标 small（badge）：已生成 / 未生成 / 加载中（GET in-flight）/ 生成中（POST）；
 * 状态性叙述——不放方向徽章/强度档/不碰 up/down 行情色（红涨绿跌纪律不适用，
 * 中性 ink2 族）。
 * - 展开内容：title 粗体一行 + text 正文段落（首段恒定等于 title → 分离渲染避免
 * 重复；段内「依据链：/缺口与边界：」子段 \n 经 whitespace-pre-line 保留）；
 * 无 review → 诚实空态「暂无并购视角综述」+ 能力边界固定句（与后端
 * MOTIVE_BOUNDARY_SENTENCE 逐字一致）。
 * - 管理员（localStorage x-admin-token）：未生成 → 「生成综述」（POST 非 force）；
 * 已生成 → 「重新生成」（POST force=1）；生成中 disabled「生成中…」；502 →
 * 一行 violations 类型摘要（不堆原文 snippet）。
 * - 数据流：GET 在行首次挂载时发起（展开态内），C9 同款模块级 TTL 缓存（含
 * POST 成功写回——重复展开/二次点击零重拉）；GET 失败按未生成态渲染（诚实
 * 空态，管理员仍可走 POST 显形错误）；POST 成功后写缓存并就地更新。
 * - 375px 零溢出：chip/badge/▾ 全 shrink-0，标题 min-w-0 flex-1 truncate；正文
 * 段自然换行（whitespace-pre-line 不引入 nowrap）。 */
function MaReviewRow({ ticker }: { ticker: string }) {
  const { isAdmin } = useAuth()
  const [data, setData] = useState<MotiveReviewApi | null>(null)
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [genError, setGenError] = useState<string | null>(null)

  useEffect(() => {
    if (!ticker) return
    let stop = false
    const cached = getMotiveReviewCached(ticker)
    if (cached) {
      setData(cached); setLoading(false); setGenError(null)
      return () => { stop = true }
    }
    setData(null); setLoading(true); setGenError(null)
    void fetchMotiveReview(ticker)
      .then((d) => { if (!stop) setData(d) })
      .catch(() => {
        // GET 失败（网络/限流/500）：按未生成态渲染——诚实空态，不谎报已生成；
        // 管理员仍可走 POST 路径生成（错误在 POST 路径显形）。
        if (!stop) setData({ ticker, review: null, meta: { status: 'not-generated' } })
      })
      .finally(() => { if (!stop) setLoading(false) })
    return () => { stop = true }
  }, [ticker])

  const review = data?.review ?? null
  const generated = Boolean(review) && data?.meta.status === 'generated'
  const badge = busy ? '生成中' : loading ? '加载中' : generated ? '已生成' : '未生成'
  // text 首段恒等于 title（server reviewOf 拼装 [title, overview, ...]）→ 分离渲染
  // 避免 title 重复；段内 \n（依据链/缺口子段）交 whitespace-pre-line 保留。
  const bodyParas = review ? (() => {
    const paras = review.text.split('\n\n').filter(Boolean)
    return paras.length > 0 && paras[0].trim() === review.title.trim() ? paras.slice(1) : paras
  })() : null

  const generate = async (force: boolean) => {
    if (busy) return
    setBusy(true); setGenError(null)
    try {
      const enc = encodeURIComponent(ticker)
      const res = await fetch(`/api/stock/motive-review?ticker=${enc}${force ? '&force=1' : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders() },
      })
      const out = (await res.json().catch(() => null)) as MotiveReviewApi | null
      if (res.ok && out?.meta.status === 'generated') {
        motiveReviewCache.set(ticker, { at: Date.now(), data: out })
        setData(out)
      } else {
        const v = out?.violations ?? []
        const msg = v.length > 0
          ? `生成失败：${v.length} 处契约违规（${v.map((x) => x.type).join('、')}）`
          : `生成失败：${out?.error ?? out?.meta?.error ?? `HTTP ${res.status}`}`
        setGenError(msg)
      }
    } catch {
      setGenError('生成失败：网络错误')
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="w-full">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={open ? '点击收起并购视角综述' : '点击展开并购视角综述'}
        className="flex w-full items-center gap-1.5 py-1 text-left"
      >
        <span className="shrink-0 border border-rule bg-paper2/60 px-1 py-px text-[11px] font-bold text-ink2">
          并购视角综述
        </span>
        <span className="shrink-0 text-[11px] text-ink2">{badge}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink" title={review?.title ?? ''}>
          {review?.title ?? ''}
        </span>
        <span className="shrink-0 text-[11px] font-bold text-ink2">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="border-l border-rule pb-1 pl-6 pr-1">
          {loading ? (
            <p className="text-[11px] leading-4 text-ink2">加载中…</p>
          ) : review && bodyParas ? (
            <>
              <p className="whitespace-pre-line text-[12px] font-semibold leading-5 text-ink">{review.title}</p>
              {bodyParas.map((p, i) => (
                <p key={i} className="whitespace-pre-line text-[12px] leading-5 text-ink">{p}</p>
              ))}
            </>
          ) : (
            <>
              <p className="text-[12px] leading-5 text-ink2">
                暂无并购视角综述：站内并购动机信号尚未生成叙述性综述
              </p>
              <p className="text-[11px] leading-4 text-ink2">
                本综述基于站内动机信号，不构成 A→B 配对判断
              </p>
            </>
          )}
          {isAdmin && (
            <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] leading-4">
              <button
                type="button"
                disabled={busy}
                onClick={() => void generate(generated)}
                className="font-semibold text-blue transition hover:underline disabled:cursor-default disabled:text-ink2"
              >
                {busy ? '生成中…' : generated ? '重新生成' : '生成综述'}
              </button>
              {genError && (
                <span className="min-w-0 flex-1 truncate text-ink2" title={genError}>
                  {genError}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  )
}

/** 展开态主体：mainTension 完整句引导行（无可拼装句则不渲染，
 * 不编造）+ 固定 L1→L5 五行（signals 缺某层时该层按「暂无依据」呈现）；
 * L2 行后挂并购动机信号标签行（maSignal 存在时，MaSignalRow 内部门控）+
 * 并购视角综述折叠区（maSignal 存在时渲染，MaReviewRow 内部门控）。 */
function ExpandedBody({ payload, ticker }: { payload: LayerSignalsPayload; ticker: string }) {
  const byLayer = new Map(payload.signals.map((s) => [s.layer, s]))
  return (
    <>
      {payload.mainTension && (
        /* 主矛盾句由服务端拼自「层名 + 最强层证据标题」，标题里的英文枚举同样要中文化
 （实测：「当主要矛盾在公司本体层：财务健康：stretched」）。 */
        <p className="border-b border-rule py-1.5 text-[12px] leading-5 text-ink" title={zhEnumText(payload.mainTension)}>
          {zhEnumText(payload.mainTension)}
        </p>
      )}
      <ul>
        {/* flatMap 而非 Fragment：kimi-plugin-inspect-react 会给 JSX 注 code-path，
 React 禁止给 Fragment 传非 key/children 属性（dev 告警 + L4 展开断言干扰）；
 flatMap 产出纯 li 序列，与 L4 序断言（ul > li span.font-mono）兼容。 */}
        {LAYER_ORDER.flatMap((lk) => {
          const rows = [<ExpandedRow key={lk} layerKey={lk} signal={byLayer.get(lk)} />]
          if (lk === 'L2') {
            rows.push(<MaSignalRow key="ma" ma={payload.maSignal} />)
            // 折叠区承接已有 maSignal 标签行（无信号不显示）
            if (payload.maSignal) rows.push(<MaReviewRow key="ma-review" ticker={ticker} />)
          }
          return rows
        })}
      </ul>
    </>
  )
}

export default function LayerAttributionCard({ ticker }: { ticker: string }) {
  // 载荷与缓存走共享 feed（lib/layerSignalsFeed：切股重拉 + TTL 命中零闪烁 + 失败重试）
  const { payload, loaded, failed, retry } = useLayerSignals(ticker)
  const [expanded, setExpanded] = useState(false)

  // 切股重置回默认态（原实现在取数 effect 内一并重置；取数移出后单独一条）
  useEffect(() => { setExpanded(false) }, [ticker])

  if (!ticker) return null
  const signals = payload?.signals ?? []
  // B2（首屏压缩 C 档，清单）：默认态 top-2 → top-1——只显最强 1 层
  // （rank-1），第二 SELECTED 行移入「展开全部五层」；expandable 占位/头行交互不动。
  const picked = pickTop2(signals).slice(0, 1)
  const n = basisCount(signals)
  // 对齐：服务端 mainTension 改按方向层 |score| 最高、层间信源均弱
  // → null。徽标是「这行是首要驱动」的断言，必须与服务端判定同源——null 时不挂徽标
  // 改出诚实空态短句显式消解；非 null 时维持既有
  // rank-1 落位。空态短句只在有行时渲染（0 行走 EmptyBody 分叉，不叠两套空态）。
  const hasMainTension = Boolean((payload?.mainTension ?? '').trim())
  const headerAction = !loaded || failed
    ? null
    : expanded
      ? '收起五层 ▴'
      : picked.length > 0
        ? `展开全部五层 · ${n}/5 层有数据（可展开）▾`
        : '查看五层 ▾'

  return (
    /* 首屏压缩 A5：基本面→五层 mt-3 → mt-2（12 → 8；不在 A1 链式断言 [12,20] 内）
：默认收起（默认态矩阵 L2「能解释、不改动作」）——
 data-block="layers" 机检锚点（M12：头行钮 ≥36px 可点； 只查决策行不查本卡）。 */
    <section data-block="layers" data-state={expanded ? 'expanded' : 'collapsed'} aria-label="五层归因" className="mt-2 border border-rule bg-paper2/40">
      {/* 头行整行可点（触屏命中区 min-h 36px，不依赖 hover）；加载/失败态右侧无按钮文案。 */}
      <button
        type="button"
        aria-expanded={expanded}
        disabled={!loaded || failed}
        onClick={() => setExpanded((v) => !v)}
        className="flex min-h-[36px] w-full items-center justify-between gap-2 px-2.5 text-left disabled:cursor-default"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-[11px] font-bold tracking-wider text-ink2">五层归因</span>
          {/* 公司行动语境徽标（载荷 actionContext，无则 null——不占位） */}
          <ActionContextBadge ctx={payload?.actionContext} />
        </span>
        {headerAction && <span className="shrink-0 text-[11px] text-ink2">{headerAction}</span>}
      </button>
      <div className="px-2.5 pb-2">
        {failed ? (
          // C8 失败态补重试（定级：同 pane 行情失败态有重试——按钮为手动
          // 重拉唯一入口，样式与 OverviewPane 行情失败态同款：text-blue + hover:underline）。
          <p className="flex items-center gap-2 py-1 text-[11px] leading-4 text-ink2">
            <span>{MISSING_UNAVAILABLE.layer}</span>
            <button
              type="button"
              onClick={retry}
              className="font-semibold text-blue transition hover:underline"
            >
              重试
            </button>
          </p>
        ) : !loaded ? (
          <LoadingBody />
        ) : expanded ? (
          <ExpandedBody payload={payload!} ticker={ticker} />
        ) : picked.length === 0 ? (
          <EmptyBody n={n} />
        ) : (
          <>
            {!hasMainTension && (
              /* 诚实空态短句：mainTension=null = 层间信源均弱/无可拼装句，
 显式说明「为什么这行没有首要驱动徽标」——实测「首要驱动弱→读起来自相矛盾」
 的消解点。中性 ink2 族（状态说明非方向信号），11px 同空态文案档。 */
              <p className="py-0.5 text-[11px] leading-4 text-ink2">暂无首要驱动（层间信源均弱）</p>
            )}
            <DefaultRows signals={picked} showBadge={hasMainTension} />
          </>
        )}
      </div>
    </section>
  )
}
