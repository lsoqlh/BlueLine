// 官方公告前瞻除净日（阶段1影子模式）。
// 设计文档（逐条实现依据，含冲突裁决 –）：

//
// 做什么：用**交易所公告里的显式除净日字段**（港股 HKEX 表单 EF001「除淨日」；
//   A 股权益分派实施公告「除权除息日」），在「除净日临近（≤7 天）且分红日历仍无该股行」
//   时补一行前瞻事件进个股时间线——补的是 EODHD 日历**晚到**造成的空窗（实测 HK 76% 晚到），
// 不是第二套判据源（日历一到即转「已确认」）。
//
// 纪律（改动前先读，逐条对应设计文档）：
//   ① 补位而非并行：只在「除净日 ∈ [today, today+补位窗口] 且该股无近邻日历行」时产行；
// 正常标的上（日历已覆盖）一行都不多产 → 「单一路径」在绝大多数标的上逐字不变。
//   ② 阶段 1 影子模式：本模块产出的行**不参与相位判定**（company-action-context.mjs 里
//      该前缀的识别由 DIVIDEND_LOOKAHEAD_PHASE 开关控制，默认关）——影子期绝不改变
// 用户可见的相位/徽标/价格区注记。对账一致率 ≥95% 才进阶段 2（09-11）。
//   ③ 三闸（错日期是本件唯一实质风险）：字段闸（只认显式标签，不做散文推断；抽不到=不产行）
//      + 窗口闸（日期 ∈ [today, today+45d]；同一 (ticker, 事件) 唯一，冲突丢弃并记台账）
// + 交叉闸（日历到达后逐日对账，影子期只记录不参与相位）。
//   ④ 零 LLM、零新付费源、零 schema 变更；写行形状与 pipeline.mjs 的 srv-div 段同款
//      （旁路直写 events + event_entities，origin='corporate-action'，不进 story 签名链）。
// ⑤ 只写自己的前缀（srv-ann-div-*）：删除动作同样只碰自己的行（确认/影子期/
// 修订/ 撤回），绝不触 EODHD 日历行与新闻事件。
//
// 数据源（已实测，站内已接线、零新依赖）：
//   · 港股：东财公告列表（ann_type=H，5 位补零）+ 内容 API 全文 → EF001 正文纯文本
// 逐行标签「除淨日」（繁体；标签与日期之间可能有大量填充空格）。
//   · A 股：东财公告列表（ann_type=A）+ 内容 API 全文 → 权益分派实施公告。两种形态：
// 叙事式「除权除息日为」；表头+数据行式（按表头列序取「除权（息）日」
//     那一列）。**已知坑（实测）**：① 叙事式里「股权登记日」先于「除权除息日」出现——
//     正则必须**标签在前、日期紧跟**（开宽窗口会把登记日当除净日）；② 表格式的日期可能是
// `` 斜杠形且含「－」空列——按列序取而非「第几个日期」；③ 标题里不一定有
//     「权益分派」（601728 那期叫「A股利润分配实施公告」）——用宽标题闸 + 字段闸兜底。
//
// 预算（本地旋钮，**待另一条线落地后并入 limits.mjs**；设计文档已列该项）：
//   全量候选 ≈ 41 只（近 120 天有派息记录的 .SS/.SZ/.HK）→ 1 列表 + ≤contentPerTicker 正文
//   ≈ 80–140 请求/日，与 announcement-statements.mjs 共享东财日软配额（300）+ 本模块
//   自设日帽 dailyFetchCap 双闸。
import { readFileSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DAY_MS, fmtDay, titleSimScore, shareNonTrivialToken } from '../process/util.mjs'
import { writeAtomicJson } from '../../shared/file-lock.mjs'
import { nodeDb, DB_FILE } from '../../shared/state-store.mjs'
import { invalidateStateCache, stockStoryId, readMarket } from '../../shared/db/access.mjs'
import { fetchEastmoneyAnnouncements, fetchEastmoneyAnnouncementContent } from './retrieval.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ── 旋钮（本地默认值 + 同名环境变量覆盖；待 limits.mjs 合并后迁入）──────────────
const num = (k, d, min) => {
  const v = Number(process.env[k])
  return Number.isFinite(v) ? Math.max(min, v) : d
}
export const LOOKAHEAD_CFG = {
  // 补位窗口（天）：除净日 ∈ [today, today+N] 才产行（设计文档窗口闸；/ 的
  // 「窗口外」判据同此）。**刻意小于日历注入的 +30d**：本行是补位不是前瞻产品面
  // （主动前瞻是阶段 3，需单独立项）。
  lookaheadDays: num('DIVIDEND_LOOKAHEAD_DAYS', 7, 1),
  // 公告回看窗口（天）：实测公告日 → 除净日 lead = HK 11–34 天 / A 股 ~7 天 → 45 天覆盖。
  annLookbackDays: num('DIVIDEND_LOOKAHEAD_ANN_DAYS', 45, 7),
  // 每轮最多扫描票数（最久未查优先；「有洞」的票优先——见 sortPool）。
  scanBatch: num('DIVIDEND_LOOKAHEAD_SCAN_BATCH', 48, 1),
  // 每票拉正文的公告数上限（列表按日期倒序取最新几条；EF001 与实施公告都在最新之列）。
  contentPerTicker: num('DIVIDEND_LOOKAHEAD_CONTENT_PER_TICKER', 2, 1),
  contentMaxPages: num('DIVIDEND_LOOKAHEAD_CONTENT_PAGES', 2, 1),
  contentMaxChars: num('DIVIDEND_LOOKAHEAD_CONTENT_CHARS', 6000, 500),
  // 本模块日请求软帽（列表 + 正文；跨日归零，进程内计数 + 台账水合同 announcement 模式）。
  // 东财硬帽在 retrieval（EM_DAILY_CAP=300，与搜索/公告轮转共享）——本帽是**礼貌分账**，
  // 防止本模块把共享配额吃光。
  dailyFetchCap: num('DIVIDEND_LOOKAHEAD_DAILY_FETCH_CAP', 140, 1),
  // 每票刷新间隔（≤ 间隔内不重扫；worker 重启不重头烧配额）。
  tickerRefreshMs: num('DIVIDEND_LOOKAHEAD_TICKER_REFRESH_MS', 20 * 3600_000, 3600_000),
  // 「同一事件」的日历侧近邻判据（天）：公告日期 vs 日历行日期差 ≤ 该值才认为两源在说
  // 同一次分派（同日 / 不同日）。超出 = 不同事件，不比对。
  nearDays: num('DIVIDEND_LOOKAHEAD_NEAR_DAYS', 10, 1),
  // 对账样本保留期（天）：exDate 早于 today−N 的已裁决样本清出台账（防台账无界增长）。
  sampleRetentionDays: num('DIVIDEND_LOOKAHEAD_SAMPLE_RETENTION_DAYS', 180, 30),
}

// ── 行 id 契约（与 pipeline.mjs 的 srv-div-* 同族，日期内嵌 → 幂等）─────────────
// srv-ann-div-<TICKER>-<YYYY-MM-DD>；company-action-context.mjs 与前端 marketAsof.ts
// 各持一份同口径正则（前者由 DIVIDEND_LOOKAHEAD_PHASE 开关控制生效，后者待阶段 2 实现）。
export const ANN_DIV_ID_PREFIX = 'srv-ann-div-'
export function annDivRowId(ticker, exDate) {
  return `${ANN_DIV_ID_PREFIX}${String(ticker ?? '').trim()}-${String(exDate ?? '').slice(0, 10)}`
}
/** 前瞻行 id 解析（非本前缀 → null；用于删除动作只碰自己的行）。 */
export function annDivRowPartsOf(id) {
  const m = /^srv-ann-div-(.+)-(\d{4}-\d{2}-\d{2})$/.exec(String(id ?? ''))
  return m ? { ticker: m[1], exDate: m[2] } : null
}

// ── 台账（dividend-lookahead-sync.json，路径口径同announcement-statements.mjs）──
// 主库沿用 server/ 下固定路径；副本库（本地）台账随库派生 → 副本 worker 不污染主台账。
function resolveLedgerPath() {
  const env = process.env.BLUE_LINE_DIVIDEND_LOOKAHEAD_LEDGER
  if (env) return env.startsWith('/') ? env : join(__dirname, '..', '..', env)
  if (DB_FILE === join(__dirname, '..', '..', 'blueline.sqlite')) return join(__dirname, '..', '..', 'dividend-lookahead-sync.json')
  return join(dirname(DB_FILE), `${basename(DB_FILE)}.dividend-lookahead-sync.json`)
}
export const LEDGER_PATH = resolveLedgerPath()

// 空台账**每次新建**（工厂函数，不是共享常量）：共享常量会被浅拷贝带出共享的
// checked/samples/counters 引用，调用方就地改写（ledger.checked[t]=…）会污染模块级对象——
// 实测踩中：台账文件删除后 readLedger 仍返回上一批 checked → 整轮被「20h 内不重扫」跳过。
const emptyLedger = () => ({ version: 1, lastRoundAt: null, checked: {}, samples: {}, counters: {}, day: '', fetch: 0 })

export function readLedger() {
  try {
    const l = JSON.parse(readFileSync(LEDGER_PATH, 'utf8'))
    return {
      ...emptyLedger(),
      ...l,
      checked: l?.checked && typeof l.checked === 'object' ? l.checked : {},
      samples: l?.samples && typeof l.samples === 'object' ? l.samples : {},
      counters: l?.counters && typeof l.counters === 'object' ? l.counters : {},
    }
  } catch { return emptyLedger() }
}
function saveLedger(ledger) {
  // 写失败非致命（writeAtomicJson 返回 false 不抛）：台账只影响轮转与对账统计。
  // 顺带把当日 fetch 计数写进去（跨日归零、同日重启水合——同 announcement 模式）。
  writeAtomicJson(LEDGER_PATH, { ...ledger, day: fetchDay.day, fetch: fetchDay.count, lastRoundAt: new Date().toISOString() })
}

// 日请求计数（进程内；跨日归零；同日重启从台账水合）
let fetchDay = { day: '', count: 0 }
function rollFetchDay(ledger) {
  const d = fmtDay(new Date())
  if (fetchDay.day === d) return
  fetchDay = { day: d, count: ledger?.day === d ? Number(ledger.fetch ?? 0) || 0 : 0 }
}
function takeFetch(ledger) {
  rollFetchDay(ledger)
  if (fetchDay.count >= LOOKAHEAD_CFG.dailyFetchCap) return false
  fetchDay.count++
  return true
}

// ── 标题闸（宽）：LLM 之前的廉价闸，只挡明显无关的公告，**真正的判据是字段闸** ──────
// 为什么宽：① 实测 601728 那期叫「A股利润分配实施公告」（不含「权益分派」）；
// ② HK EF001 标题是「股票发行人现金股息公告」/「截至止六个月之中期股息」

// ③ 宽闸的代价只是多拉几次正文（字段闸兜底，抽不到不产行）。
export const ANN_DIV_TITLE_RE = /股息|分红|派息|派發|派发|分派|利润分配|利润分配|权益分派|除权除息|除息|除權除息|红利|紅利|dividend|distribution/i
// 程序性/无关噪声（命中即排除；这些标题会带上「股息」字样但正文无除净日字段）：
// 货币选择表格/通知信函/月报表/翌日披露/证券变动/通函/股东周年大会通告。
// 另含「海外监管公告/海外監管公告」：A+H 双上市公司的**另一上市地交叉引用文件**
// （00实测：06099 招商证券的港股列表里混进 A 股口径的「权益分派实施公告」、
// 0883 的港股列表里有「海外监管公告 2026年中期股息分配方案」）——它们描述的不是本上市地
// 的除净日（A 股口径与 H 股除净日本就不同天），排除以省正文请求与误抽风险。
export const ANN_DIV_NOISE_RE = /货币选择|貨幣選擇|通知信函|回条|回條|月报表|月報表|翌日披露|证券变动|證券變動|通函|股东周年大会|股東周年大會|委托投票|委託投票|海外监管公告|海外監管公告|representative|proxy form/i

/** 宽标题闸：命中分红词族且非程序性噪声。 */
export function dividendAnnouncementTitleGate(title) {
  const t = String(title ?? '')
  return ANN_DIV_TITLE_RE.test(t) && !ANN_DIV_NOISE_RE.test(t)
}

// ── 抽取（纯函数；全部在**空白归一**后的文本上工作）────────────────────────────
// 归一：所有空白（含全角空格、换行）压成单空格。填空型表单（EF001）的「大量填充空格」
// 因此不再是问题；同时保证跨行日期（标签与日期被换行分开）能被 `\s*` 吃到。
const normWs = (s) => String(s ?? '').replace(/[ 　﻿]/g, ' ').replace(/\s+/g, ' ').trim()

// 日期字面量（年月日形 + 斜杠/横杠形；年份必需——无年份形不产行，宁缺勿错）：

const CN_DATE_SRC = '(\\d{4})\\s*年\\s*(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*日|(\\d{4})[/-](\\d{1,2})[/-](\\d{1,2})'
const H_KEY_EXDATE = /除\s*[淨净]\s*日(?:期)?\s*[:：]?\s*(?:[（(][^）)]{0,12}[）)])?\s*/ // 标签与日期之间只许空白/冒号/一个短括号注（防跨到「記錄日期」的值）
const CN_LABEL_EXDATE = /除权(?:除息)?日|除权[（(]息[）)]日|除息日/ // 标签在前、日期紧跟（防「股权登记日」陷阱）

/** 从位置 idx 解析一个日期字面量（年月日形/斜杠形）→ 'YYYY-MM-DD'；失败 null。 */
function dateAt(text, idx) {
  const s = text.slice(idx, idx + 24)
  const m = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(s)
  if (m) return isoFromYmd(m[1], m[2], m[3])
  const m2 = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?!\d)/.exec(s)
  return m2 ? isoFromYmd(m2[1], m2[2], m2[3]) : null
}
function isoFromYmd(y, mo, d) {
  const yy = Number(y); const mm = Number(mo); const dd = Number(d)
  if (!(yy >= 2000 && yy <= 2100) || !(mm >= 1 && mm <= 12) || !(dd >= 1 && dd <= 31)) return null
  const iso = `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`
  const back = new Date(`${iso}T00:00:00Z`)
  // 回读校验（2月30日这类非法日期由 Date 归一后回读不等 → 拒绝）
  return back.getUTCFullYear() === yy && back.getUTCMonth() + 1 === mm && back.getUTCDate() === dd ? iso : null
}

/**
 * 港股 EF001「股票發行人現金股息公告」除淨日（纯函数）。
 * 正例：`除淨日 ` / `除淨日：` / `除淨日 (星期三) `；
 * 反例（不产行）：`除淨日 不適用`、标签后接的是「記錄日期」的值、`除淨日將另行公佈`。
 * @returns {{exDate:string, form:string, evidence:string}|null}
 */
export function extractHkAnnouncementExDate(text) {
  const t = normWs(text)
  const re = new RegExp(`${H_KEY_EXDATE.source}(?:${CN_DATE_SRC})`, 'g')
  for (const m of t.matchAll(re)) {
    const iso = m[1] ? isoFromYmd(m[1], m[2], m[3]) : isoFromYmd(m[4], m[5], m[6])
    if (!iso) continue
    return { exDate: iso, form: 'hk-ef001', evidence: t.slice(Math.max(0, m.index - 8), m.index + 40) }
  }
  return null
}

/**
 * A 股权益分派实施公告「除权除息日」（纯函数）。
 * 两种形态：① 叙事式（标签在前、日期紧跟）——`除权除息日为：`；
 * ② 表头 + 数据行式——按表头列序取「除权（息）日」列（支持 ` ` 与「－」空列）。
 * **不做散文推断**（「除权除息日」与日期之间出现其他词一律不认）；抽不到 → null。
 * @returns {{exDate:string, form:string, evidence:string}|null}
 */
export function extractCnAnnouncementExDate(text) {
  const t = normWs(text)
  // ① 叙事式
  const re = new RegExp(`(?:${CN_LABEL_EXDATE.source})\\s*(?:为|是|即)?\\s*[:：]?\\s*(?:${CN_DATE_SRC})`, 'g')
  for (const m of t.matchAll(re)) {
    const iso = m[1] ? isoFromYmd(m[1], m[2], m[3]) : isoFromYmd(m[4], m[5], m[6])
    if (!iso) continue
    return { exDate: iso, form: 'cn-narrative', evidence: t.slice(Math.max(0, m.index - 6), m.index + 42) }
  }
  // ② 表头 + 数据行式
  return extractCnTableExDate(t)
}

// 表头列名（按出现顺序即列序；与数据行按「第一个日期/空值格」对齐）
const CN_COL_RE = /^(?:股份类别|股票类别|股权登记日|最后交易日|除权除息日|除权[（(]息[）)]日|除息日|除权日|现金红利发放日|红利发放日|派息日|发放日|到账日)$/
const CN_EX_COL_RE = /^(?:除权除息日|除权[（(]息[）)]日|除息日|除权日)$/
const CN_CELL_DATE_OR_DASH_RE = /^(?:\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}[/-]\d{1,2}[/-]\d{1,2}|[－—–\-]{1,2}|不适用|不適用)$/

/** 表头 + 数据行式（内部函数，纯函数）：按列序取「除权（息）日」列的日期。 */
export function extractCnTableExDate(text) {
  const t = normWs(text)
  for (let at = t.indexOf('股权登记日'); at >= 0; at = t.indexOf('股权登记日', at + 1)) {
    const tokens = t.slice(at).split(' ').slice(0, 40)
    // 表头簇：从「股权登记日」起连续命中列名（含可能的「最后交易日」等）
    const head = []
    for (const tk of tokens) {
      if (!CN_COL_RE.test(tk)) break
      head.push(tk)
    }
    if (head.length < 2) continue
    const exIdx = head.findIndex((h) => CN_EX_COL_RE.test(h))
    const regIdx = head.indexOf('股权登记日')
    if (exIdx < 0 || regIdx < 0 || exIdx <= regIdx) continue
    // 数据行：表头簇之后第一个日期/空值格 = 第 0 列（股权登记日的值）；跨过「Ａ股」类行首标签
    const rest = tokens.slice(head.length)
    const off = rest.findIndex((tk) => CN_CELL_DATE_OR_DASH_RE.test(tk))
    if (off < 0) continue
    const cells = rest.slice(off, off + Math.max(head.length, exIdx + 2))
    if (cells.length <= exIdx) continue
    const exDate = dateAt(cells[exIdx], 0)
    if (!exDate) continue
    const regDate = dateAt(cells[regIdx] ?? '', 0)
    // 交叉校验：登记日在先、且与除净日相隔 ≤10 天（列序对齐错误的兜底闸）。
    // 登记日格为空值/缺失 → 不校验（仍接受）；解析出但次序不对 → 判表头对齐错，丢弃。
    if (regDate) {
      const gap = (+new Date(`${exDate}T00:00:00Z`) - +new Date(`${regDate}T00:00:00Z`)) / DAY_MS
      if (!(gap >= 0 && gap <= 10)) continue
    }
    return { exDate, form: 'cn-table', evidence: `${head.join(' ')} | ${cells.join(' ')}` }
  }
  return null
}

/**
 * 按市场分派抽取器（**市场严格**：港股只认 EF001「除淨日」，A 股只认「除权除息日」）。
 * 什么不能跨市场通用（真实链路实测踩中）：东财的港股公告列表会混进**A 股口径**
 * 的公告（实测 06099 招商证券的列表里有「…2026年半年度权益分派实施公告」），其「除权除息日」
 * 是 **A 股上市地**的除净日（09-15），与 H 股自己的除净日（09-07）**不是同一天**——用 A 股
 * 抽取器读它会给 H 股页写出一个**错日期**（正是本件头号风险）。同理 A 股列表里的「海外监管公告」
 * 多为 H 股口径文件（标题闸已排除）。市场不匹配（ADR/美股等）→ null（不猜）。
 */
export function extractAnnouncementExDate({ ticker, text }) {
  const t = String(ticker ?? '').toUpperCase()
  if (t.endsWith('.HK')) return extractHkAnnouncementExDate(text)
  if (t.endsWith('.SS') || t.endsWith('.SZ')) return extractCnAnnouncementExDate(text)
  return null
}

/** 修订/撤回标记（内容级：EF001「公告狀態 修訂公告」；A 股「（更新）」「更正」等）。 */
export function revisionMarkOf({ title, text }) {
  const ti = normWs(title)
  if (/更新|修訂|修订|更正|重發|重发|補充|补充/.test(ti)) return 'revision'
  const t = normWs(text)
  if (/公告狀態\s*(?:\S{0,4})?(?:修訂|修订|更新|更正)/.test(t)) return 'revision'
  return null
}
// 撤回/改期标记——**必须与分红词共现**（真实链路实测踩中：A 股权益分派公告的
// 模板句「…将另行公告具体调整情况」曾把一份正常的分派公告判成 withdrawn，白丢一个事实）。
// 判据（三档，全部要求上下文相邻，不做全篇关键词扫描）：
//   ① 标题同时含「撤回/终止/取消类词」与「股息/分派类词」（「…之中期股息(撤回)」）；
//   ② 正文里「撤回/终止/取消类词」与「股息/分派类词」在 ≤16 字内相邻（「取消本次利润分配」）；
//   ③ 「除淨日」后 ≤12 字出现「另行公佈/待定/推迟」等（「除淨日將另行公佈」）——EF001 专用。
const RETRACT_RE = /撤回|撤銷|撤销|取消|終止|终止|不派發|不派发|不予派發|不予派发|暫緩|暂缓|押後|推迟|推遲/
const DIVIDEND_WORD_RE = /股息|分红|分派|派發|派发|派息|红利|紅利|股利|利润分配|利潤分配/
export function retractionMarkOf({ title, text }) {
  const ti = normWs(title)
  if (RETRACT_RE.test(ti) && DIVIDEND_WORD_RE.test(ti)) return true
  const t = normWs(text).slice(0, 6000)
  const near1 = new RegExp(`(?:${RETRACT_RE.source})[^。；;]{0,16}(?:${DIVIDEND_WORD_RE.source})`).test(t)
  const near2 = new RegExp(`(?:${DIVIDEND_WORD_RE.source})[^。；;]{0,16}(?:${RETRACT_RE.source})`).test(t)
  const exTbd = /除(?:淨|净)日[^。；;]{0,12}(?:另行公佈|另行公布|另行公告|待定|暫緩|暂缓|押後|推迟|推遲)/.test(t)
  return near1 || near2 || exTbd
}

// ── 候选宇宙与写行 ─────────────────────────────────────────────────────────
const CORE_MARKET_RE = /\.(SS|SZ|HK)$/

/**
 * 前瞻候选集：近 120 天有除净日历行的票（= 有派息记录的票，天然前瞻候选集）
 * ∪ 已有本模块前瞻行的票（保持对账与刷新不中断）。只保留核心三市场（有公告正文语料）。
 * 排除缺 entities 行的 ref（写 event_entities 有外键，缺行必失败）。
 */
export function lookaheadUniverse(db, today) {
  const lo = new Date(+new Date(`${today}T00:00:00Z`) - 120 * DAY_MS).toISOString().slice(0, 10)
  try {
    return db.prepare(`
      SELECT ent.ticker AS ticker, ent.name AS name, ent.name_zh AS name_zh
      FROM entities ent
      WHERE ent.type = 'company' AND ent.ticker IS NOT NULL AND (
        EXISTS (
          SELECT 1 FROM event_entities ee JOIN events e ON e.id = ee.event_id
          WHERE ee.entity_ref = ent.ticker AND e.date >= ?
            AND (e.id LIKE 'srv-div-%' OR e.id LIKE 'srv-cal-%-dividend-%')
        ) OR EXISTS (
          SELECT 1 FROM event_entities ee2 WHERE ee2.entity_ref = ent.ticker AND ee2.event_id LIKE 'srv-ann-div-%'
        )
      )`).all(lo).map((r) => r.ticker).filter((t) => CORE_MARKET_RE.test(t))
  } catch { return [] }
}

/**
 * 日历行的「属主上市地」（id 内嵌；与 company-action-context.mjs dividendCalendarOwnerOf、
 * 前端 marketAsof.ts **逐字同口径**，改一处必须同步另两处）：
 *   `srv-div-<TICKER>-<YYYY-MM-DD>` / `srv-cal-<TICKER>-dividend-<YYYY-MM-DD>`。
 * 什么必须看属主（- 同款纪律，真实链路实测再证）：A/H 双上市公司的两个
 * 上市地**各有自己的除净日**，两条日历行经同一实体链接**同时挂在两个页面上**——实测
 * 601857.SS 页上的 `srv-div-0857.HK-`、601600.SS 页上的 `srv-div-2600.HK-`、
 * 600999.SS 页上的 `srv-div-6099.HK-`：只看「有没有日历行」会把兄弟上市地的行
 * 当作本上市地已覆盖（挡住本该补位的票），对账时又会把它当作不同日冲突（假冲突）。
 * 解析失败 → 视为本上市地（宁可保留旧行为，不因 id 格式漂移把真实行丢掉）。
 */
export function calendarRowOwnerOf(id) {
  const s = String(id ?? '')
  const m = /^srv-div-(.+)-(\d{4}-\d{2}-\d{2})$/.exec(s)
  if (m) return m[1]
  const c = /^srv-cal-(.+?)-dividend-(\d{4}-\d{2}-\d{2})$/.exec(s)
  return c ? c[1] : null
}
const isOwnListingRow = (id, own) => { const o = calendarRowOwnerOf(id); return !o || o === own }

/** 该票的**本上市地**「近邻」日历行（近邻判据 = 与给定日期差 ≤ nearDays；不传日期则问
 *  「未来补位窗内是否有行」）。兄弟上市地的行不参与（见 calendarRowOwnerOf）。 */
function calendarRowsNear(db, ticker, { date = null, today, days }) {
  try {
    const own = (rows) => rows.filter((r) => isOwnListingRow(r.id, ticker))
    if (date) {
      const lo = new Date(+new Date(`${date}T00:00:00Z`) - LOOKAHEAD_CFG.nearDays * DAY_MS).toISOString().slice(0, 10)
      const hi = new Date(+new Date(`${date}T00:00:00Z`) + LOOKAHEAD_CFG.nearDays * DAY_MS).toISOString().slice(0, 10)
      return own(db.prepare(`
        SELECT e.id, e.date, e.title FROM event_entities ee JOIN events e ON e.id = ee.event_id
        WHERE ee.entity_ref = ? AND e.date >= ? AND e.date <= ?
          AND (e.id LIKE 'srv-div-%' OR e.id LIKE 'srv-cal-%-dividend-%' OR e.id LIKE 'srv-ann-div-%')
        ORDER BY e.date`).all(ticker, lo, hi))
    }
    const hi = new Date(+new Date(`${today}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
    return own(db.prepare(`
      SELECT e.id, e.date, e.title FROM event_entities ee JOIN events e ON e.id = ee.event_id
      WHERE ee.entity_ref = ? AND e.date >= ? AND e.date <= ?
        AND (e.id LIKE 'srv-div-%' OR e.id LIKE 'srv-cal-%-dividend-%')
      ORDER BY e.date`).all(ticker, today, hi))
  } catch { return [] }
}

// 数据注入伪信源（note 含「非新闻文章」→ 前端既有 isDataInjectSource 判据不渲染芯片，
// 与 srv-data 同款；url 落 event_sources.url 供「可追溯」——这是本件判据正当性的核心）。
const ANN_DIV_SOURCE_ID = 'srv-ann-div'
function ensureAnnDivSource(db, eventId, url) {
  db.prepare(`INSERT OR IGNORE INTO sources (id, name, tier, score, note) VALUES (?, ?, ?, ?, ?)`)
    .run(ANN_DIV_SOURCE_ID, '交易所公告（除净日前瞻）', 'official', 60, '交易所公告原文注入（除净日前瞻），非新闻文章，无独立媒体 URL')
  db.prepare(`INSERT OR IGNORE INTO event_sources (event_id, source_id, url) VALUES (?, ?, ?)`)
    .run(eventId, ANN_DIV_SOURCE_ID, String(url ?? ''))
}

/** 写一行前瞻事件（旁路直写；形状对齐 pipeline.mjs:4942-4955 的 srv-div 段）。幂等。 */
function writeLookaheadRow(db, { ticker, name, exDate, annTitle, url }) {
  const eid = annDivRowId(ticker, exDate)
  const title = `${name}公告除净日：${exDate.slice(5)}`
  const summary = `${name}（${ticker}）据交易所公告《${String(annTitle ?? '').slice(0, 80)}》，除净日为 ${exDate}。行情源日历尚未收录，以前瞻行补位（日历到达后自动确认）。`
  const nowIso = new Date().toISOString()
  const ins = db.prepare(`INSERT OR IGNORE INTO events (id, date, title, summary, major, image_url, lat, lon, place, from_story_id, from_story_title, created_at, updated_at, enriched, keywords) VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?, ?, 1, NULL)`)
    .run(eid, exDate, title, summary, stockStoryId(ticker), `${name}个股动态`, nowIso, nowIso)
  if (ins.changes > 0) ensureAnnDivSource(db, eid, url)
  db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, origin) VALUES (?, ?, 'corporate-action')`).run(eid, ticker)
  return ins.changes > 0
}
/** 删一行本模块的前瞻行（只碰自己的前缀；返回是否真的删了）。 */
function removeLookaheadRow(db, ticker, exDate) {
  const eid = annDivRowId(ticker, exDate)
  const r = db.prepare(`DELETE FROM events WHERE id = ?`).run(eid)
  return r.changes > 0
}

// ── 价格机械缺口复核（纯代码、无 LLM；只记录、不翻转）─────────────────────────
// 设计文档：（两源不同日）发生时，用 stock_market 日频 bar 看**哪一天有除净日的
// 机械缺口签名**。两种口径：给得出每股派息（从日历行标题「每股 X CUR」取）→ 归一化残差
// |(open−prevClose)/prevClose + div/prevClose|；给不出 → 只比开盘跳空方向（弱口径）。
// 纪律：只降级不翻转（阶段 2 的处置）、影子期只记录（本函数只算不判、只写台账）。
export function priceGapCheck(db, ticker, { dates = [], div = null } = {}) {
  const out = { basis: div ? 'div-normalized' : 'gap-only', checks: [], verdict: 'no-bars' }
  let bars = null
  try { bars = readMarket(db, ticker, 'history', null)?.bars ?? null } catch { bars = null }
  if (!Array.isArray(bars) || bars.length < 2) return out
  for (const d of dates) {
    const i = bars.findIndex((b) => String(b?.date ?? '').slice(0, 10) === d)
    const prev = i > 0 ? bars[i - 1] : null
    const b = i >= 0 ? bars[i] : null
    const prevClose = Number(prev?.close)
    const open = Number(b?.open)
    if (!b || !prev || !Number.isFinite(prevClose) || !Number.isFinite(open) || prevClose <= 0) {
      out.checks.push({ date: d, ok: false })
      continue
    }
    const gap = open / prevClose - 1
    const expected = Number.isFinite(Number(div)) && Number(div) > 0 ? -(Number(div) / prevClose) : null
    out.checks.push({ date: d, ok: true, prevClose, open, gap: +gap.toFixed(5), expected: expected == null ? null : +expected.toFixed(5), residual: expected == null ? null : +Math.abs(gap - expected).toFixed(5) })
  }
  const ok = out.checks.filter((c) => c.ok)
  if (ok.length < 2) { out.verdict = ok.length === 1 ? 'single-date' : 'no-bars'; return out }
  if (out.basis === 'div-normalized') {
    const [a, b] = ok
    const base = dates[0] === a.date ? 'first' : 'second'
    if (Math.abs(a.residual - b.residual) < 0.01) { out.verdict = 'inconclusive'; return out }
    out.verdict = a.residual < b.residual ? `points-to-${base}` : `points-to-${base === 'first' ? 'second' : 'first'}`
    return out
  }
  const neg = ok.filter((c) => c.gap < -0.002)
  if (neg.length === 1) out.verdict = `points-to-${dates[0] === neg[0].date ? 'first' : 'second'}`
  else out.verdict = 'inconclusive'
  return out
}

// 日历行标题里的每股派息（「每股0.94 HKD」形，给用，取不到 → null）
export function divAmountFromCalendarTitle(title) {
  const m = /每股\s*([0-9]+(?:\.[0-9]+)?)\s*([A-Z]{3}|[港美欧英澳新]?[元币])/.exec(String(title ?? ''))
  return m ? { value: Number(m[1]), currency: m[2] } : null
}

// ── 对账（纯DB + 台账，零网络）────────────────────────────────────
/**
 * 逐样本对账：把台账里每个「公告侧日期」样本与日历行比对（近邻 ±nearDays）。
 * - 同日 → match：日历已确认 → 删前瞻行（幂等；可追溯性留在台账）
 * - 不同日 → conflict：影子期（默认）删前瞻行（无标注的第二行=纯噪声）并记台账
 *    阶段 2（keepOnConflict）保留行 + 冲突标注（company-action-context 渲染）
 * - 无日历行且除净日已过 sampleRetentionDays 的 30 天 → calendar-missing（覆盖缺口记账）
 * 返回本轮统计。**只读+删自己的行**，绝不碰日历行。
 * @returns {{matched:number, conflicted:number, pending:number, missing:number, removed:number}}
 */
export function reconcileDividendLookahead(db, ledger, { today, keepOnConflict = false, now = Date.now() } = {}) {
  const st = { matched: 0, conflicted: 0, pending: 0, missing: 0, removed: 0 }
  for (const [key, s] of Object.entries(ledger.samples ?? {})) {
    if (!s || typeof s !== 'object' || !s.exDate || !s.ticker) continue
    const near = calendarRowsNear(db, s.ticker, { date: s.exDate, today })
    const own = near.filter((r) => String(r.id).startsWith(ANN_DIV_ID_PREFIX))
    const cal = near.filter((r) => !String(r.id).startsWith(ANN_DIV_ID_PREFIX))
    let verdict = null
    if (cal.some((r) => String(r.date).slice(0, 10) === s.exDate)) verdict = 'match'
    else if (cal.length) verdict = 'conflict'
    else verdict = 'pending'
    // 日历长期未到：除净日过去 30 天仍无日历行 → 覆盖缺口（不是抽取错误）
    if (verdict === 'pending') {
      const since = (+new Date(`${today}T00:00:00Z`) - +new Date(`${s.exDate}T00:00:00Z`)) / DAY_MS
      if (since > 30) verdict = 'calendar-missing'
    }
    const rowExists = own.some((r) => String(r.date).slice(0, 10) === s.exDate)
    // 行已不在（人工清理/回滚过）但样本在 → 台账自愈：标记 rowWritten=false
    if (s.rowWritten && !rowExists) { s.rowWritten = false; s.rowRemovedReason = s.rowRemovedReason ?? 'row-missing' }
    if (verdict === 'match') {
      st.matched++
      if (rowExists) { removeLookaheadRow(db, s.ticker, s.exDate); s.rowWritten = false; s.rowRemovedReason = 'confirmed-by-calendar'; st.removed++ }
      s.verdict = 'match'; s.calendarDate = s.exDate; s.calendarEventId = cal.find((r) => String(r.date).slice(0, 10) === s.exDate)?.id ?? null
    } else if (verdict === 'conflict') {
      st.conflicted++
      const row = cal.find((r) => String(r.date).slice(0, 10) !== s.exDate) ?? cal[0]
      s.verdict = 'conflict'
      s.calendarDate = String(row?.date ?? '').slice(0, 10) || null
      s.calendarEventId = row?.id ?? null
      s.conflict = { calendarDate: s.calendarDate, announcementDate: s.exDate, evidenceIds: [row?.id ?? null].filter(Boolean), at: new Date(now).toISOString() }
      // 客观复核（只记录；阶段 2 的「降 uncovered」由相位侧读本字段）
      try {
        const div = divAmountFromCalendarTitle(row?.title)?.value ?? null
        s.priceCheck = { ...priceGapCheck(db, s.ticker, { dates: [s.exDate, s.calendarDate].filter(Boolean), div }), at: new Date(now).toISOString() }
      } catch { /* 复核失败非致命 */ }
      if (rowExists && !keepOnConflict) { removeLookaheadRow(db, s.ticker, s.exDate); s.rowWritten = false; s.rowRemovedReason = 'conflict-shadow-mode'; st.removed++ }
    } else if (verdict === 'calendar-missing') {
      st.missing++; s.verdict = 'calendar-missing'
    } else {
      st.pending++
      s.verdict = s.verdict === 'match' ? 'match' : (s.rowWritten || rowExists) ? 'pending' : (s.verdict ?? 'pending')
    }
    s.reconciledAt = new Date(now).toISOString()
  }
  return st
}

/** 对账报表（一致率判据的唯一实现；供日志与 scripts/dividend-lookahead-report.mjs）。 */
export function lookaheadReport(ledger) {
  const byVerdict = {}
  const byMarket = {}
  const conflicts = []
  for (const [key, s] of Object.entries(ledger?.samples ?? {})) {
    if (!s?.ticker || !s?.exDate) continue
    const v = String(s.verdict ?? 'unknown')
    byVerdict[v] = (byVerdict[v] ?? 0) + 1
    const mk = /\.HK$/.test(s.ticker) ? 'HK' : /\.(SS|SZ)$/.test(s.ticker) ? 'CN' : 'other'
    byMarket[mk] = byMarket[mk] ?? { match: 0, conflict: 0, other: 0 }
    if (v === 'match') byMarket[mk].match++
    else if (v === 'conflict') byMarket[mk].conflict++
    else byMarket[mk].other++
    if (v === 'conflict') conflicts.push({ key, ticker: s.ticker, announcementDate: s.exDate, calendarDate: s.calendarDate ?? null, calendarEventId: s.calendarEventId ?? null, annTitle: s.annTitle ?? null, priceCheck: s.priceCheck?.verdict ?? null })
  }
  const matched = byVerdict.match ?? 0
  const conflicted = byVerdict.conflict ?? 0
  const judged = matched + conflicted
  return {
    samples: Object.keys(ledger?.samples ?? {}).length,
    matched, conflicted, judged,
    crossChecked: judged, // 两侧都有日期的样本数（一致率分母）
    agreement: judged ? +(matched / judged).toFixed(4) : null,
    byVerdict, byMarket, conflicts,
  }
}

// ── 一轮（网络 + 写行 + 对账）────────────────────────────────────────────────
/**
 * worker 每日一轮：轮转扫描候选票 → 东财列表 + 正文 → 三闸 → 写前瞻行 → 对账。
 * @param {{now?:number, today?:string, dryRun?:boolean, tickers?:string[]|null,
 *   deps?:{list?:Function, content?:Function}, keepOnConflict?:boolean}} [opts]
 * @returns {Promise<object>} 统计（供 worker 日志与测试断言）
 */
export async function runDividendLookahead(opts = {}) {
  const now = Number(opts.now ?? Date.now())
  const today = String(opts.today ?? fmtDay(new Date(now))).slice(0, 10)
  const dryRun = opts.dryRun === true
  const list = opts.deps?.list ?? fetchEastmoneyAnnouncements
  const content = opts.deps?.content ?? fetchEastmoneyAnnouncementContent
  const db = nodeDb()
  const ledger = readLedger()
  rollFetchDay(ledger)
  const summary = {
    today, universe: 0, due: 0, scanned: 0, skippedFresh: 0, listFailed: 0,
    candidates: 0, contents: 0, facts: 0, written: 0, superseded: 0, retracted: 0,
    blockedCalendar: 0, outOfWindow: 0, ambiguous: 0, capped: false, fetchUsed: fetchDay.count,
    reconcile: null,
  }
  const cfg = LOOKAHEAD_CFG
  const lo = new Date(+new Date(`${today}T00:00:00Z`) - cfg.annLookbackDays * DAY_MS).toISOString().slice(0, 10)
  const hiWindow = new Date(+new Date(`${today}T00:00:00Z`) + cfg.lookaheadDays * DAY_MS).toISOString().slice(0, 10)
  const universe = opts.tickers ?? lookaheadUniverse(db, today)
  summary.universe = universe.length
  const dueAll = universe.filter((t) => {
    const last = ledger.checked?.[t]
    return !last || now - +new Date(last) >= cfg.tickerRefreshMs
  })
  summary.skippedFresh = universe.length - dueAll.length
  // 排序：① 「有洞」（未来补位窗内无日历行）的票优先——那是本件唯一要补的场景；
  // ② 同档按最久未查（轮转公平，配额耗尽时下一轮补上）。
  const holeOf = new Map()
  const hasHole = (t) => {
    if (!holeOf.has(t)) holeOf.set(t, calendarRowsNear(db, t, { today, days: cfg.lookaheadDays }).length === 0)
    return holeOf.get(t)
  }
  const pool = [...dueAll].sort((a, b) => {
    const ha = hasHole(a) ? 0 : 1
    const hb = hasHole(b) ? 0 : 1
    if (ha !== hb) return ha - hb
    return (+new Date(ledger.checked?.[a] ?? 0)) - (+new Date(ledger.checked?.[b] ?? 0))
  })
  summary.due = pool.length
  const nameOf = new Map()
  try {
    for (const r of db.prepare(`SELECT ticker, name, name_zh FROM entities WHERE ticker IS NOT NULL`).all()) {
      nameOf.set(r.ticker, (r.name_zh || r.name || r.ticker).trim())
    }
  } catch { /* 名字缺失退化为 ticker */ }

  for (const ticker of pool) {
    if (summary.scanned >= cfg.scanBatch) break
    if (fetchDay.count >= cfg.dailyFetchCap) { summary.capped = true; break }
    summary.scanned++
    const name = nameOf.get(ticker) ?? ticker
    const perTicker = []
    try {
      if (!takeFetch(ledger)) { summary.capped = true; break }
      const anns = await list(ticker, { from: lo, to: today })
      const cands = (anns ?? [])
        .filter((a) => dividendAnnouncementTitleGate(a?.title))
        .filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(String(a?.seendate ?? '').slice(0, 10)))
        .sort((a, b) => String(b.seendate).localeCompare(String(a.seendate)))
        .slice(0, cfg.contentPerTicker)
      summary.candidates += cands.length
      for (const c of cands) {
        if (fetchDay.count >= cfg.dailyFetchCap) { summary.capped = true; break }
        if (!takeFetch(ledger)) { summary.capped = true; break }
        let r = null
        try {
          r = await content(c.artCode, { maxPages: cfg.contentMaxPages, maxChars: cfg.contentMaxChars, pauseMs: 250 })
        } catch (err) {
          console.log(`[div-lookahead] content ${c.artCode} failed (non-fatal): ${err?.message ?? err}`)
          continue
        }
        summary.contents++
        const text = r?.ok ? String(r.text ?? '') : ''
        const ex = extractAnnouncementExDate({ ticker, text })
        const annDate = String(c.seendate).slice(0, 10)
        const rec = {
          annDate, annTitle: String(c.title ?? '').replace(/^\[东财公告\]\s*/, ''), artCode: c.artCode ?? null, url: c.url ?? null,
          exDate: ex?.exDate ?? null, form: ex?.form ?? null, evidence: ex?.evidence ?? null,
          revision: revisionMarkOf({ title: c.title, text }) === 'revision',
          retraction: retractionMarkOf({ title: c.title, text }),
        }
        perTicker.push(rec)
      }
    } catch (err) {
      summary.listFailed++
      console.log(`[div-lookahead] ${ticker} list failed (non-fatal): ${err?.message ?? err}`)
    }
    // ── 分组定事件：同票内按「同事实」聚合公告，最新版生效 ──
    const withDate = perTicker.filter((x) => x.exDate)
    const noDate = perTicker.filter((x) => !x.exDate)
    summary.facts += withDate.length
    const groups = groupAnnouncements(withDate)
    const effective = []
    for (const g of groups) {
      const sorted = [...g].sort((a, b) => b.annDate.localeCompare(a.annDate))
      const latest = sorted[0]
      // 组内有更晚的「撤回/改期另行公告」版本 → 撤行（只删自己的）
      const laterNoDate = noDate.find((x) => x.annDate > latest.annDate && x.retraction && sameAnnouncementEvent(x, latest))
      if (laterNoDate) {
        summary.retracted++
        markRetracted(db, ledger, ticker, sorted)
        continue
      }
      const dates = [...new Set(sorted.map((x) => x.exDate))]
      if (dates.length > 1 && !latest.revision) {
        // ②：同一 (ticker, 事件) 出现多个日期且非「更新」版 → 丢弃并记台账（宁缺勿错）
        summary.ambiguous++
        for (const x of sorted) recordSample(ledger, ticker, x, { verdict: 'ambiguous', rowWritten: false })
        continue
      }
      const chosen = latest.revision ? latest : sorted.find((x) => x.exDate === dates[0])
      // 旧日期行（若写过）作废——只删自己的前缀
      for (const x of sorted) {
        if (x.exDate === chosen.exDate) continue
        if (removeLookaheadRow(db, ticker, x.exDate)) { summary.superseded++; invalidateStateCache() }
        recordSample(ledger, ticker, x, { verdict: 'superseded', rowWritten: false, rowRemovedReason: 'superseded-by-revision' })
      }
      effective.push(chosen)
    }
    // ── 窗口闸 + 日历闸 → 写行 ──
    for (const fact of effective) {
      if (!(fact.exDate >= today && fact.exDate <= hiWindow)) {
        summary.outOfWindow++
        recordSample(ledger, ticker, fact, { verdict: 'out-of-window', rowWritten: false })
        continue
      }
      const near = calendarRowsNear(db, ticker, { date: fact.exDate, today })
      const calRow = near.find((r) => !String(r.id).startsWith(ANN_DIV_ID_PREFIX))
      if (calRow) {
        summary.blockedCalendar++
        // 日历已有行（同日=已确认 / 不同日=冲突）→ 不产行；台账交给 reconcile 逐日对账
        recordSample(ledger, ticker, fact, { verdict: String(calRow.date).slice(0, 10) === fact.exDate ? 'match' : 'conflict', rowWritten: false, calendarDate: String(calRow.date).slice(0, 10), calendarEventId: calRow.id })
        continue
      }
      const sample = recordSample(ledger, ticker, fact, { verdict: 'pending', rowWritten: false })
      if (dryRun) continue
      const inserted = writeLookaheadRow(db, { ticker, name, exDate: fact.exDate, annTitle: fact.annTitle, url: fact.url })
      sample.rowWritten = true
      sample.rowWrittenAt = new Date(now).toISOString()
      if (inserted) summary.written++
    }
    ledger.checked[ticker] = new Date(now).toISOString()
    saveLedger(ledger) // 票级即时落盘（worker 中断不丢本批进度；同 announcement 模式）
  }
  // ── 对账：纯 DB，每轮全量样本 ──
  const reconcile = reconcileDividendLookahead(db, ledger, { today, keepOnConflict: opts.keepOnConflict === true, now })
  summary.reconcile = reconcile
  if (reconcile.removed > 0) invalidateStateCache()
  // 样本保留期清理（防台账无界）
  const keepLo = new Date(+new Date(`${today}T00:00:00Z`) - LOOKAHEAD_CFG.sampleRetentionDays * DAY_MS).toISOString().slice(0, 10)
  for (const [k, s] of Object.entries(ledger.samples)) {
    if (s?.exDate && s.exDate < keepLo && ['match', 'conflict', 'calendar-missing', 'superseded', 'ambiguous', 'out-of-window'].includes(String(s.verdict))) delete ledger.samples[k]
  }
  ledger.counters = {
    ...ledger.counters,
    rounds: Number(ledger.counters?.rounds ?? 0) + 1,
    rowsWritten: Number(ledger.counters?.rowsWritten ?? 0) + summary.written,
    lastRunAt: new Date(now).toISOString(),
  }
  saveLedger(ledger)
  summary.fetchUsed = fetchDay.count
  summary.report = lookaheadReport(ledger)
  return summary
}

// 同票公告的「同一事件」分组（复用 company-action-context 事实面口径的最小实现：
// 分红主题词族命中两侧 + 标题近重复（非平凡 token 共享 或 Jaccard ≥0.35）+ 公告日近邻）。
function sameAnnouncementEvent(a, b) {
  const ta = String(a?.annTitle ?? ''); const tb = String(b?.annTitle ?? '')
  if (!ta || !tb) return false
  if (Math.abs(+new Date(`${a.annDate}T00:00:00Z`) - +new Date(`${b.annDate}T00:00:00Z`)) / DAY_MS > 30) return false
  return shareNonTrivialToken(ta, tb) || titleSimScore(ta, tb) >= 0.35
}
function groupAnnouncements(list) {
  const groups = []
  for (const x of list) {
    const hit = groups.find((g) => g.some((y) => sameAnnouncementEvent(x, y)))
    if (hit) hit.push(x)
    else groups.push([x])
  }
  return groups
}
// 台账样本键 = ticker|exDate（同票同日多份公告收敛一行，改期会生成新键）
function sampleKey(ticker, exDate) { return `${ticker}|${exDate}` }
function recordSample(ledger, ticker, fact, { verdict, rowWritten, calendarDate = null, calendarEventId = null, rowRemovedReason = null }) {
  const key = sampleKey(ticker, fact.exDate)
  const prev = ledger.samples[key]
  const s = prev ?? { ticker, exDate: fact.exDate, firstSeenAt: new Date().toISOString() }
  s.ticker = ticker
  s.exDate = fact.exDate
  s.annDate = fact.annDate
  s.annTitle = fact.annTitle
  s.artCode = fact.artCode
  s.url = fact.url
  s.form = fact.form
  s.evidence = fact.evidence
  s.verdict = verdict
  s.updatedAt = new Date().toISOString()
  if (rowWritten) s.rowWritten = true
  if (rowWritten === false && !s.rowWritten) s.rowWritten = false
  if (calendarDate) s.calendarDate = calendarDate
  if (calendarEventId) s.calendarEventId = calendarEventId
  if (rowRemovedReason) { s.rowWritten = false; s.rowRemovedReason = rowRemovedReason }
  ledger.samples[key] = s
  return s
}
// 撤回：把该组各日期对应的行撤掉（只删自己的）
function markRetracted(db, ledger, ticker, group) {
  for (const x of group) {
    if (removeLookaheadRow(db, ticker, x.exDate)) invalidateStateCache()
    recordSample(ledger, ticker, x, { verdict: 'retracted', rowWritten: false, rowRemovedReason: 'retracted-by-announcement' })
  }
}

/** 单票抽取（测试/脚本入口；不发写、不落台账）。 */
export async function extractForTicker(ticker, { from, to, deps } = {}) {
  const list = deps?.list ?? fetchEastmoneyAnnouncements
  const content = deps?.content ?? fetchEastmoneyAnnouncementContent
  const out = []
  const anns = await list(ticker, { from, to })
  for (const a of (anns ?? []).filter((x) => dividendAnnouncementTitleGate(x?.title)).slice(0, LOOKAHEAD_CFG.contentPerTicker)) {
    const r = await content(a.artCode, { maxPages: LOOKAHEAD_CFG.contentMaxPages, maxChars: LOOKAHEAD_CFG.contentMaxChars, pauseMs: 0 })
    out.push({ annDate: String(a.seendate).slice(0, 10), annTitle: String(a.title ?? ''), artCode: a.artCode ?? null, ex: r?.ok ? extractAnnouncementExDate({ ticker, text: r.text }) : null })
  }
  return out
}
