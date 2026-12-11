/**
 * 快照时点标签（「收盘标签」前端口径单一真源，；
 * 「收市待确认」档 4）。
 *
 * 背景：stock_market 快照缓存里可能是盘中/延迟值（eodLive 每 15min 写库，
 * asof=上游 ISO 时戳），旧前端一律按 asof 切日期标「收盘 MM/DD」——中金 21.28 vs 真收盘
 * 19.86、BHP +0.22% vs -0.60%，方向都反。（commit 065da55）在 /api/stock/snapshot|
 * snapshots 响应边界补 isFinalClose（该 asof 是否已确认为当日最终收盘）并把盘中 asof 归一为
 * 市场本地带偏移 ISO；前端据此分叉（全部消费点走本函数，不得各自切位）：
 *
 * dailyPending === true → 「收市待确认 · MM/DD」（当日 bars 未回填，最高优先）
 * isFinalClose === true → 「收盘 MM/DD」（fmtDateMD 取日期部分）
 * isFinalClose === false 且带时间 → 「盘中 HH:mm」（asof.slice(11,16) = 市场本地时间）
 * asof 为纯日期（罕见回退形态） → 「收盘 MM/DD」
 * asof 缺失 → null（调用方自行兜底，不编造）
 *
 * dailyPending（契约 additive 字段）：市场已收市但当日 bars 尚未回填——快照显示的是
 * 最近可用（通常是上一交易日），系统将自动补拉/次日确认。该档优先于其余判定：后端说未
 * 回填就不谎报「收盘」，即使 asof 是日期串（那天确实收过盘，但**今天**的还没确认）。
 * 字段缺省（旧进程/旧缓存）→ 现逻辑不变。
 *
 * isFinalClose 缺省（旧进程/字段未上线）按「未确认收盘」处理：带时间戳的 asof 一律
 * 「盘中」——宁可标时点，不谎报收盘（日期串形态不受影响，语义与旧口径一致）。
 * marketState 不参与判定：它只描述「此刻市场开没开」，不描述「这个价是哪一刻的」，
 * 作标签主判据会再犯一次「用错字段」的错（红线：marketState 不决定标签）。
 *
 * 除息注记与 asof 标签同域（都是**价格区的时点标注**）：
 * 0883.HK 09-10 除净 HKD 0.94，页面零标注，价格基准仍挂除息前收盘 25.82——25.82 − 0.94
 * = 24.88 恰等于站点基线，从除净日开盘起「相对基线」的读数被机械除息抹平，读者无从判断。
 * 本组函数只把**除息事实换算成人话**（今日除息 / N 日前除息），事实本身来自分红日历注入行
 * （见 latestPastExDividendDate），前端不猜、不补、不涉方向（红涨绿跌纪律不适用——除息是
 * 机械调整而非涨跌信号，注记一律中性 ink2 族）。
 *
 * 除息相位不可判：上面那组的事实源是**事件流**里的日历
 * 注入行；日历没收录（但公司近期确有分红线索）时事件流里没有行、旧行为整行不渲染——
 * 「沉默」被读成「无除息」（0883.HK 真除息当日 −3.10% 零标注）。该档走服务端载荷
 * actionContext.exDividend（status='uncovered'），渲染函数 exDividendUncoveredLabel/Title
 * 同在本文件（同一行、同一族、同一「机械调整」口径）。 */
import { fmtDateMD } from '@/modules/present/lib/dates'

/** 快照时点三态（标签/标题/聚合徽标都从这一个状态派生，避免各处各写一套条件）。 */
export type SnapshotAsofState = 'pending' | 'intraday' | 'close'

export function snapshotAsofState(
  asof: string | null | undefined,
  isFinalClose?: boolean | null,
  dailyPending?: boolean | null,
): SnapshotAsofState | null {
  const s = String(asof ?? '').trim()
  if (!s) return null
  // 收市待确认优先：即使 asof 是已确认收盘的日期串，今日 bars 未回填就不标「收盘」
  if (dailyPending === true) return 'pending'
  // 纯日期（日线快照 asof 原样透传形态）：数据日即已确认收盘日
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return 'close'
  if (isFinalClose === true) return 'close'
  return /^\d{2}:\d{2}$/.test(s.slice(11, 16)) ? 'intraday' : 'close'
}

/** 可见标签（容量优先，只出「口径 + 时点」）。 */
export function snapshotAsOfLabel(
  asof: string | null | undefined,
  isFinalClose?: boolean | null,
  dailyPending?: boolean | null,
): string | null {
  const s = String(asof ?? '').trim()
  const st = snapshotAsofState(s, isFinalClose, dailyPending)
  if (!st) return null
  if (st === 'pending') return `收市待确认 · ${fmtDateMD(s)}`
  return st === 'intraday' ? `盘中 ${s.slice(11, 16)}` : `收盘 ${fmtDateMD(s)}`
}

/** ticker 后缀 → 市场本地时区英文名（title 标注用；可见文字不变——容量）。
 * 与 的 asof 归一（市场本地带偏移 ISO）同源，只覆盖有会话表的核心三市场：
 * .HK→HKT / .AX→AEST(AEDT) / .SS|.SZ→CST；其余后缀或裸码 → null（诚实省略，不猜）。 */
const MARKET_TZ_NAME: Record<string, string> = {
  HK: 'Hong Kong time',
  AX: 'Australian Eastern time',
  SS: 'China Standard Time',
  SZ: 'China Standard Time',
}

function marketTzNameOf(ticker?: string | null): string | null {
  const sym = String(ticker ?? '').trim().toUpperCase()
  const dot = sym.lastIndexOf('.')
  if (dot <= 0 || dot === sym.length - 1) return null
  return MARKET_TZ_NAME[sym.slice(dot + 1)] ?? null
}

/** asof 是否带市场本地偏移（盘中归一形态 'YYYY-MM-DDTHH:mm:ss+08:00'）。 */
function hasLocalOffset(s: string): boolean {
  return /T\d{2}:\d{2}/.test(s) && /[+-]\d{2}:\d{2}$/.test(s)
}

/** title 文案（单一真源，与 snapshotAsOfLabel 同源分叉）：asof 带市场本地偏移时追加时区
 * 标注（如「（Hong Kong time）」）——时区只进 title，可见文字保持紧凑。
 * 返回 null = 无 asof（调用方自行兜底）。 */
export function snapshotAsOfTitle(
  asof: string | null | undefined,
  isFinalClose?: boolean | null,
  dailyPending?: boolean | null,
  ticker?: string | null,
): string | null {
  const s = String(asof ?? '').trim()
  const st = snapshotAsofState(s, isFinalClose, dailyPending)
  if (!st) return null
  if (st === 'pending') return '收市后当日 bars 未回填，显示最近可用；将自动补拉/次日确认'
  const tz = hasLocalOffset(s) ? marketTzNameOf(ticker) : null
  const tzSuffix = tz ? `（${tz}）` : ''
  return st === 'intraday'
    ? `盘中快照 · 交易时段每 15 分钟刷新${tzSuffix}`
    : `行情数据每日刷新${tzSuffix}`
}

/* ── 除息注记────────────────────────────────
 * 事实源 = **分红日历注入行**（event id 前缀，EODHD 日历直写；与 server/company-action-
 * context.mjs 的 ex-dividend 判据同源）：srv-div-<TICKER>-<除净日>（已发生）与
 * srv-cal-<TICKER>-dividend-<除净日>（未来日历）。**刻意不用事件正文关键词**——
 * 正文出现「除息/派息」的**新闻**会把旧闻当除息事实（BHP 08-25 那条陈旧派息报道
 * 「必和必拓9月4日除息 1.98 美元」正属此类，实测与官方口径互斥）。 */
const DAY_MS = 86_400_000
const EXDIV_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** 除净日注入行的 id 前缀判据（与 server 侧同一条正则口径）。 */
const EXDIV_ID_RE = /^srv-(div|cal-[a-z0-9.-]+-dividend)-/i

/**
 * 除净日历行的「属主上市地」（相位误锚修）——与 server/
 * company-action-context.mjs 的 `dividendCalendarOwnerOf` **逐字同口径**（同一 id 语法，
 * 改一处必须同步另一处）：
 * `srv-div-<TICKER>-<YYYY-MM-DD>`（已发生）
 * `srv-cal-<TICKER>-dividend-<YYYY-MM-DD>`（未来日历）
 * 为什么必须看属主：A/H 双上市的**两个上市地各有自己的除净日**（实测 2318.HK 09-02 与
 * 601318.SS 09-10；0728.HK 09-02 与 601728.SS 09-10），两条日历行经实体链接**同时挂在
 * 两个页面上**——旧实现只取「最近已过」，本上市地的行被兄弟上市地的行顶掉：2318.HK /
 * 0728.HK 页会把 A 股的 09-10 报成自己的「1 日前除息」，**展示一个用户会当真的错误日期**
 * （价格可证：2318.HK 09-02 当日 −2.29% ≈ 机械幅度 1.14395/56.75 = 2.02%，09-10 仅 −1.08%）。
 * 纪律（与服务端同款）：错误信息比信息不足更严重 → 相位只认本上市地的行；解析失败返回
 * null = **视为本上市地**（不因 id 格式漂移把真实的本币行丢掉——宁可保留旧行为）。
 * 比较用**精确相等**（同服务端 `isOwnListingCalendarRow`）：站内 id 全为规范化大写 ticker
 * （实测库内 136 条日历行零反例），大小写漂移形态若出现，退化方向是「按本上市地处理」而非丢行。 */
export function dividendCalendarOwnerOf(id: string | null | undefined): string | null {
  const s = String(id ?? '')
  const m = /^srv-div-(.+)-(\d{4}-\d{2}-\d{2})$/.exec(s)
  if (m) return m[1]
  const c = /^srv-cal-(.+?)-dividend-(\d{4}-\d{2}-\d{2})$/.exec(s)
  return c ? c[1] : null
}

/** 该日历行是否属于本站 ticker（属主不可解析 → 视为本上市地；与 server 同款退化）。 */
function isOwnListingCalendarRow(id: string, own: string): boolean {
  const o = dividendCalendarOwnerOf(id)
  return !o || o === own
}

/** 注记窗口（天）：与 server/company-action-context.mjs EXDIV_LOOKBACK_DAYS 同口径
 * （10 天）。超出窗口 = 机械调整已是旧事，价格区不再挂（卡头「除息期」徽标同窗口）。 */
export const EXDIV_NOTE_WINDOW_DAYS = 10

const dayDiff = (a: string, b: string): number =>
  Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS)

const isoDay = (v: unknown): string => {
  const s = String(v ?? '').slice(0, 10)
  return EXDIV_DATE_RE.test(s) ? s : ''
}

/**
 * 事件流 → 最近一个**已过（≤ 今日）**的除净日（YYYY-MM-DD；无 → null）。
 * - 只认分红日历注入行（id 前缀），不认正文关键词——见文件段注；
 * - **只认本上市地的行**：id 内嵌属主 ticker 必须 == `own`；
 * 属主解析失败按本上市地处理（见 dividendCalendarOwnerOf）。`own` 缺省/空 = 不过滤
 * （旧行为，仅供无 ticker 上下文的代价场景——价格区必须传，否则又会报出兄弟上市地的日期）；
 * - 取「最近已过」而非「日历最大值」：同股可能有未来除净日（srv-cal-*），
 * 而价格区要回答的是「**这个价**刚被哪一次除净机械调整过」，未来除净日
 * 归卡头「除息期」徽标（另有其渲染）；
 * - events 为个股 story 事件（api/state 大库裁剪后仍含近 40 条，10 天窗口内的
 * 除净行必在其中——除净行是日历注入，不依赖新闻抓取量）。 */
export function latestPastExDividendDate(
  events: { id?: string | null; date?: string | null }[] | null | undefined,
  today?: string | null,
  own?: string | null,
): string | null {
  const t = isoDay(today)
  if (!t) return null
  const ownKey = String(own ?? '').trim()
  let best: string | null = null
  for (const ev of events ?? []) {
    const id = String(ev?.id ?? '')
    if (!EXDIV_ID_RE.test(id)) continue
    if (ownKey && !isOwnListingCalendarRow(id, ownKey)) continue // 兄弟上市地的行不参与相位
    const d = isoDay(ev?.date)
    if (!d || d > t) continue
    if (best == null || d > best) best = d
  }
  return best
}

/**
 * 注记态三态（同 snapshotAsofState 惯例：状态 → 标签/标题同源派生）：
 * 'today' 除净日 = 今日（价格自今日开盘起已含机械调整）
 * 'recent' 1–10 天前除净
 * null 非日历行/日期缺失/未来除净日/超出窗口 → 不渲染（诚实零噪音） */
export type ExDividendNoteState = 'today' | 'recent'

export function exDividendNoteState(
  exDate: string | null | undefined,
  today?: string | null,
): ExDividendNoteState | null {
  const d = isoDay(exDate)
  const t = isoDay(today)
  if (!d || !t) return null
  const since = dayDiff(t, d)
  if (since === 0) return 'today'
  if (since > 0 && since <= EXDIV_NOTE_WINDOW_DAYS) return 'recent'
  return null // 未来除净日（since<0）与超窗旧除净：价格区不注记
}

/** 可见标签：「今日除息」/「N 日前除息」（口径见：不含动机、不含方向）。 */
export function exDividendNoteLabel(
  exDate: string | null | undefined,
  today?: string | null,
): string | null {
  const d = isoDay(exDate)
  const t = isoDay(today)
  const st = exDividendNoteState(d, t)
  if (!st) return null
  if (st === 'today') return '今日除息'
  return `${dayDiff(t, d)} 日前除息`
}

/** 标题（桌面悬停补充；可见文字已自足）：除净日 + 为什么这行注记存在（机械调整口径）。 */
export function exDividendNoteTitle(
  exDate: string | null | undefined,
  today?: string | null,
): string | null {
  const d = isoDay(exDate)
  if (!exDividendNoteState(d, today)) return null
  return `除净日 ${fmtDateMD(d)} · 现金分红除净，价格含机械调整成分（与基本面变化无关）`
}

/* ── 除息相位不可判（uncovered）诚实降级句──────────
 * 事实源 = 服务端 actionContext.exDividend（company-action-context.mjs exDividendState）：
 * 近 30 天有分红线索（如 0883.HK「中期股息分配方案」、688363.SS「年度权益分派实施公告」）
 * 但除净日历无记录 —— EODHD /div/ 未收录或除净日未公布，**除净日不可判**（不猜不伪造）。
 *
 * 为什么必须渲染：0883.HK 真除息 HKD 0.94、当日 −3.10%，页面
 * 零标注 → 读者把它读成动能转弱（用户原话「我会因为这个 -3.10% 做出完全错误的动能判断」）。
 * 旧行为是 status='uncovered' 时整行不渲染（前端不读该字段）——「沉默」被读成「无除息」。
 *
 * 口径（与既有 exDividendNote* 同一行同族，中性 ink2、零方向、零红绿）：
 * · 只认 status='uncovered'（active 走「今日除息/N 日前除息」既有注记、none 不渲染）；
 * · **零金额**：线索里没有金额就不写金额（源头本就没有可核验的每股派息数）；
 * · 线索日期只作「有分红线索」的旁证，绝不当相位——相位以日历为准；
 * · 完整说明句（含最近线索标题）由服务端 note 提供，收进 title；可见文字自足（触屏等价）。 */
/** exDividend 载荷的最小消费域（结构类型：不引入 layerSignals 运行时依赖，避免环）。 */
export interface ExDividendLike {
  status?: string | null
  clueCount?: number | null
  clueLatestDate?: string | null
  clueLatestTitle?: string | null
  clueExDate?: string | null
  note?: string | null
}

/** 可见降级句：「除息不可判（除净日历未收录该股；近期有 N 条分红线索，最近 MM/DD）」；
 * 非 uncovered / 无线索 → null（调用方据此不渲染——诚实零噪音）。 */
export function exDividendUncoveredLabel(div: ExDividendLike | null | undefined): string | null {
  if (String(div?.status ?? '') !== 'uncovered') return null
  const n = Number(div?.clueCount)
  const count = Number.isFinite(n) && n > 0 ? n : 0
  const latest = isoDay(div?.clueLatestDate)
  const basis = count > 0
    ? `近期有 ${count} 条分红线索${latest ? `，最近 ${fmtDateMD(latest)}` : ''}`
    : '近期有分红线索'
  return `除息不可判（除净日历未收录该股；${basis}）`
}

/** title（桌面悬停补充；可见文字已自足）：服务端完整说明句 + 最近一条线索标题。 */
export function exDividendUncoveredTitle(div: ExDividendLike | null | undefined): string | null {
  if (String(div?.status ?? '') !== 'uncovered') return null
  const note = String(div?.note ?? '').trim()
  const clue = String(div?.clueLatestTitle ?? '').trim()
  const why = '现金分红除净会使价格机械下移（与基本面变化无关）——除净日未确认前，本期是否除息不可判'
  return [note, why, clue ? `最近线索：${clue}` : ''].filter(Boolean).join(' · ')
}
