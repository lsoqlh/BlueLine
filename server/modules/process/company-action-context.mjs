// 公司行动语境层（forecast-dev）——纯代码检测，零 LLM、零网络、只读。
//
// 动机（用户实例=中金换股吸收合并）：个股处于「特殊定价机制期」时，价格由交易结构
// 生成而非利润函数——换股比例/换股价格/要约条款/审批时点、停牌与复牌、除息机械调整。
// 分析师的「除净剥离」是同一母题：把这类期间的价格与常规供需/盈利驱动混为一谈，
// 会让模型给出结构上不成立的判断。本模块只把**语境**（不是结论）算出来交给模型，
// 方向判断仍归模型自己（校准纪律：代码不写死概率/方向）。
//
// 纪律（四条，改动前先读）：
//   ① 命中才输出、不猜：无命中返回空 kinds（诚实空态），绝不为了「有输出」硬造语境。
// ② 只给语境、不给方向：注入段禁词扫描 ACTION_FORBIDDEN_RE（词表：
//      看多|看空|涨|跌|利好|利空|买|卖），静态文案零命中；事件标题原样引用前也过滤
//      （标题含禁词 → 不进样例，事实仍由 kind/日期/事件 id 承载）。
//   ③ 数据源 = 该股在 event_entities 上的事件（=个股页时间线本身，模型看到的同一批）。
//      刻意不引 story_events：专题事件会带进个股页看不到的行，语境与时间线不一致
//      （且个股页根本不是 story 行，见 access.mjs 组装口径）。
//   ④ 只读旁路：绝不写库、绝不进 /api/state 的 story 视图（前端签名→回传循环红线，
//      stock_market/layer-signals 同款）。
//
// 消费方（两处，同一函数，口径不分叉）：
//   · server/pipeline.mjs forecastStoryEvents —— FORECAST_ACTION_CONTEXT=1 时注入
//     「公司行动定价语境」段（默认关）。
//   · server/layer-signals.mjs computeLayerSignals —— 返回值附 actionContext（数据字段，
//     前端 badge 渲染是下一单的事；本次只保证字段可读、只读、零副作用）。

import { DAY_MS, extractNumberTokens, shareNonTrivialToken, titleSimScore } from './util.mjs'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const isoOf = (v) => { const s = String(v ?? '').slice(0, 10); return DATE_RE.test(s) ? s : null }
const dayDiff = (a, b) => Math.round((+new Date(`${a}T00:00:00Z`) - +new Date(`${b}T00:00:00Z`)) / DAY_MS)

/** 注入段禁词（同款口径，静态文案与标题样例都必须零命中）。 */
export const ACTION_FORBIDDEN_RE = /看多|看空|涨|跌|利好|利空|买|卖/

/** 四类公司行动（输出顺序即此顺序）。 */
export const ACTION_KINDS = ['M&A', 'cap-action', 'suspension', 'ex-dividend']

/** 中文标签 + 每类的「为什么价格机制不同」一句提示（只讲机制，不给方向）。 */
export const ACTION_KIND_META = {
  'M&A': { label: '并购重组协商期', hint: '换股比例/换股价格/要约条款/审批时点可能主导价格形成' },
  'cap-action': { label: '股本/除权类公司行动', hint: '股本变动与除权使每股指标与价格发生机械变化' },
  suspension: { label: '停牌/复牌', hint: '停牌期间无连续交易，复牌首日价格含信息一次性释放' },
  'ex-dividend': { label: '除净（分红机械调整）', hint: '除净日前后价格含机械调整成分（与基本面变化无关）' },
}

// ── 关键词族（注释即规则；负向防区见各自注释）───────────────────────────────
// M&A 强信号：语义无歧义，命中即判并购重组语境。
// 「要约」加 (?!束) 防「重要约束」类子串误命中（中文无词边界，短词必须带邻字防区）。
const MA_STRONG = [
  /吸收合并/, /并购/, /重组/, /要约(?!束)/, /私有化/, /分拆/, /注资/, /借壳/, /收购/,
]
// M&A 弱信号：「合并」「换股」在非并购语境里高频出现，必须配负向防区。
// 实测（生产库近90天）：
//   · 「合并」→ ①财报口径：合并营收/合并报表/合并利润/合并口径/合并净利润/合并范围
//     （2 条实锤，如「鹏鼎控股8月合并营收38.1亿元 同比增长18.44%」）；②组织动作：
//     合并成立/合并部门/合并团队/合并事业部（实锤「腾讯混元合并成立基础模型部」——
//     内部组织调整，非并购）。两类都靠负向 lookahead 排除；不排除「合并及收购」这类
//     真实并购表述（后接「及」不命中负向表）。代价：真实「合并成立合资公司」会被漏掉
//     （可接受：宁可漏，不可误报——语境段的成本是模型的注意力）。
//   · 「换股」→ 可换股债券/换股债/债券加速换股（转债转股，6 条实锤）——前置「可」与后置「债」
//     排除；另设债券语境整条否决（见 MA_BOND_CONVERT_RE），防「债券加速换股交易」漏网。
const MA_WEAK = [
  /合并(?!报表|营收|利润|口径|净利润|范围|数据|数|成立|部门|团队|事业部|办公|账户|股)/,
  /(?<!可)换股(?!债)/,
]
// 转债语境：整条不作 M&A（换股/合并两弱信号作废；强信号如「收购」仍单独成立）。
const MA_BOND_CONVERT_RE = /可换股|换股债|债券[^，。；]{0,6}换股|加速换股/

// cap-action（股本/除权类）：与「除净剥离」呼应，也是分析师 06 的 CNOOC 类母题。
// 纪律：只收「股本结构真的变了」的词——裸「回购」不收（腾讯/小米类每日回购公告高频，
// 属常规资本返还，不构成特殊定价机制期；要收的是「回购注销」这种股本缩减）。
// 短词子串防区（中文无词边界，实测踩坑）：
//   「供股」→「供股东决策参考」（本次实测误命中中金独立财务顾问报告）→ (?!东)
//   「合股」→「合并股份」→ (?!份)；「并股」→「合并股份」→ (?<!合)
const CAP_PATTERNS = [
  /除权/, /拆股/, /合股(?!份)/, /(?<!合)并股/, /供股(?!东)/, /配股/, /增发/, /转增/, /送股/,
  /合并股份/, // 反向拆股（「合并股份并注销」）——被合并的负向表排除出 M&A，在独收
  /股本变动|股本变更|总股本变更/,
  /回购注销|注销回购|注销[^，。；]{0,12}回购/,
]

// suspension（停牌/复牌）：无连续交易 → 价格发现中断，复牌首日一次性释放。
const SUSPENSION_PATTERNS = [/停牌/, /复牌/, /停复牌/]

// ex-dividend（除净/除息）——**分红日历单一路径**。
// 判据只认日历注入行：id 前缀 srv-div-* / srv-cal-*-dividend-*，或 event_entities.origin
// ='corporate-action'（三者互为冗余，防 id 格式漂移）。
//
// 为什么删掉「正文关键词」这条路（原 /除净|除息|派息/ 三词命中即判 ex-dividend）：
//   ① 覆盖不一致的观感来源（盲测实锤）：BHP/PLS 有「除息期」徽标、0883 没有，读者以为
//      同一机制漏判——实际是**新闻口径**（哪只票恰好有带「派息」字样的事件）**≠ 日历口径**
//      （EODHD /div/ 是否收录该股）。判据混用两种来源，徽标就变成「有没有恰好抓到关键词」
//      的抽样结果，无法解释、也无法用一句话向读者交代。
//   ② 相位语义是「价格含机械调整成分」——除净日是可**核验**的日历事实（有日期的机械事件），
//      不是「某条新闻提到分红」。关键词路径会把「公司分红政策说明」「差异化分红法律意见书」
//      这类**非除净日**事件判成除息期（688363 实测：其权益分派公告不命中关键词 → 徽标
//      完全缺失；同期别的票命中 → 徽标在场）。
//   ③ 删除关键词路径的代价（诚实记账）：不覆盖 core 市场日历范围外的票（ADR/欧股等），
//      以及 EODHD **晚到**的除净日（0883.HK 09-10 实锤）。二者由 exDividend.status
//      ='uncovered'/线索字段**显式降级**（见 detectCompanyActionContext 的 exDividend 段），
//      而不是靠关键词猜一个日期出来。
// ⚠ 用词修正（实库实测，- 根因调查）：0883.HK 那条**不是「源未收录」**
// ——`srv-div-0883.HK-`（中海油派息 0.94 HKD，除净日 09-10）已于
// T22:34:15Z（= 09-11 06:34 HKT）由同一轮轮巡、**完全相同的调用**
//      （fetchDividends('0883.HK') + eid=srv-div-<ticker>-<exDate>）落库，同 key 今天能取到。
//      夹逼证据：上一轮查该票是 09-10 05:00–06:37 HKT（HK 开盘前）→ 上游当时没有该条；
//      本轮 09-11 06:34 HKT 有 → 是**上游发布时点晚于除息日**（轮巡本身 24h 才查一次该票，
//      见 pipeline.mjs dividend sync 段），不是未收录、不是 key 错、不是归一化错。
//      正确措辞是「晚到」——照「未收录」写会让后人据此判定该股无覆盖而做出错误决策
//      （如另建关键词兜底/把该票移出日历路径）。同类还有 SS/SZ 覆盖稀疏与 HK 普遍为
//      「除息日当天/之后才有行」：实测 62 条日历行的 lead 分布 = AX 23 提前/1 当日/3 滞后、
//      HK 1/12/10、SS 3/0/0、SZ 0/0/5（含跨市场口径差异，A/H 同日公司除净日本就不同）。
const DIV_CAL_DIVIDEND_ID_RE = /^srv-cal-.*-dividend-/
// 官方公告前瞻除净行（阶段1影子模式）：id 前缀 srv-ann-div-<TICKER>-<YYYY-MM-DD>，
// 由 server/dividend-lookahead.mjs 写（形状与 srv-div-* 同族、同「日期内嵌 id」语法）。
// **阶段 1（影子）不参与相位**：该前缀的识别由 LOOKAHEAD_PHASE_ENABLED 开关控制（默认关），
// 开启前本模块行为与现状逐字相同（见 detectCompanyActionContext 的 lookaheadPhase）。
// 记录理由（设计文档）：EODHD 港股行连 declarationDate/recordDate/paymentDate 实测
// 全为 null、无自证能力；静默改日期 = 用户看到日期跳变，比晚到更严重 → 两源不同日时采用
// 公告日期 + 可见冲突标注，绝不静默切换。开关与三态枚举的关系见 exDividendState。
const ANN_DIV_ID_RE = /^srv-ann-div-/
// 「同一事件」近邻窗（天）：公告行与日历行日期相差 ≤ 该值却不同 → 判两源冲突（采用公告日期
// + 可见标注）；相差更大 = 两次不同分派，不算冲突。与 dividend-lookahead.mjs 的
// LOOKAHEAD_CFG.nearDays 同口径（默认 10；改一处同步另一处）。
const ANN_DIV_CONFLICT_NEAR_DAYS = 10
/** 瞻除净行是否参与相位（阶段2开关，09-11 「一致率 ≥95% 才进阶段2」）。
 *  可用 opts.lookaheadPhase 覆盖（测试用）；env DIVIDEND_LOOKAHEAD_PHASE=1 为全局开启。
 *  待另一条线落地后随旋钮一并迁入 limits.mjs（本线红线：不碰 limits.mjs）。 */
const LOOKAHEAD_PHASE_ENABLED = /^(1|true|on)$/i.test(String(process.env.DIVIDEND_LOOKAHEAD_PHASE ?? '').trim())
// 分红线索词（仅用于「日历覆盖探针」的旁证判定，**不参与相位判定**）。收窄三档（实测校准）：
//   ① 只收「已落地/已宣派」的动作词（派息/派现/除息/除权/除净日/宣派/分派方案/…实施/股息分配），
//      不收裸「分红」「利润分配方案」「预案」——A 股半年报季（8 月下旬）预普发「中期利润分配
//      方案/预案」公告而除净日尚远，收进来会把 18% 的票标成「除息不可判」（噪声）。
//   ② 实测：宽口径 98/542 → 本口径 44/542，且 44 条均含「实施/宣派/明确除净日」语义
//      （如 0883.HK「中期股息分配方案」、688363.SS「年度权益分派实施公告」）。
const DIV_CLUE_RE = /派息|派现|除息|除权|除净日|宣派|权益分派实施|分红实施|股息分配|派发股息|分派方案|利润分配实施|分配方案实施/
// 线索里的除净日提示（同**不参与**相位判定，只在日历无行时透出给渲染层）：
// 收「显式月日 + 除权除息/除净」两种形态（新闻口径），年份按与线索事件日最近的同年日期推定。
const CLUE_EXDATE_MD_RE = /(?:(\d{4})\s*年)?\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:除权除息|除息|除净)/
const CLUE_EXDATE_MD2_RE = /除(?:净|息)日\s*(\d{1,2})-(\d{1,2})/

/**
 * 单条事件的语境分类（纯函数，无 IO——离线单测入口）。
 * 一条事件可同时属多类（如「重大资产重组推进 股票复牌」= M&A + suspension），
 * 分类结果按 ACTION_KINDS 顺序返回。
 * @param {{id?:string, date?:string, title?:string, summary?:string, origin?:string}} ev
 * @param {{lookaheadPhase?:boolean}} [opts] lookaheadPhase=true 时前瞻除净行（srv-ann-div-*）
 *   计入 ex-dividend（阶段 2 语义）；缺省跟随 DIVIDEND_LOOKAHEAD_PHASE（默认关=影子期）。
 * @returns {string[]} 命中的 kind 数组（无命中为 []）
 */
export function classifyCompanyActionEvent(ev, opts = {}) {
  const id = String(ev?.id ?? '')
  const text = `${ev?.title ?? ''} ${ev?.summary ?? ''}`
  const kinds = new Set()
  // 数据源标记（与 id 前缀互为冗余，防 id 格式漂移）：
  //   event_entities.origin='corporate-action' = srv-div-* 分红除净注入（33 条实测全是）
  //   srv-cal-*-dividend-* / srv-cal-*-split-* = 未来日历注入（origin='calendar'）
  const isCorpAction = ev?.origin === 'corporate-action'
  const isSrvDiv = id.startsWith('srv-div-')
  const isCalDividend = DIV_CAL_DIVIDEND_ID_RE.test(id)
  const isCalSplit = /^srv-cal-.*-split-/.test(id)
  // 前瞻除净行（srv-ann-div-*）：**origin 同样是 'corporate-action'**（与 srv-div 同款写入），
  // 故必须用「排除」收口——影子期（开关关）前瞻行绝不进 ex-dividend，否则 origin 标记会
  // 静默绕过开关（这正是「影子期不参与相位」红线的破口）。
  const lookaheadPhase = opts?.lookaheadPhase ?? LOOKAHEAD_PHASE_ENABLED
  const isAnnDiv = ANN_DIV_ID_RE.test(id)
  const isCorpActionCal = isCorpAction && !isAnnDiv
  // 分红日历单一路径：关键词不再参与 ex-dividend 判定（理由见上方常量注释）。
  // 阶段 2（lookaheadPhase=true）扩源：官方公告前瞻行与日历行同等参与（设计文档）。
  if (isCorpActionCal || isSrvDiv || isCalDividend || (isAnnDiv && lookaheadPhase)) kinds.add('ex-dividend')
  if (isCalSplit || CAP_PATTERNS.some((re) => re.test(text))) kinds.add('cap-action')
  if (SUSPENSION_PATTERNS.some((re) => re.test(text))) kinds.add('suspension')
  if (MA_STRONG.some((re) => re.test(text)) || (!MA_BOND_CONVERT_RE.test(text) && MA_WEAK.some((re) => re.test(text)))) kinds.add('M&A')
  return ACTION_KINDS.filter((k) => kinds.has(k))
}

// 各类的观察窗口（天）：M&A/cap-action/suspension 只回看（未来日期的事件不存在）；
// ex-dividend 要前瞻（除净日是未来日历，EODHD 注入窗口 [-3d,+30d]）——
// 回看 10 天（除净刚过仍有机械调整余波）+ 前瞻 lookaheadDays。
const EXDIV_LOOKBACK_DAYS = 10
// 分红线索回看窗口（天）：只作「日历覆盖探针」的旁证——更久远的分红公告与当前窗口无关。
const DIV_CLUE_LOOKBACK_DAYS = 30
// 数据字段截断上限（count 恒为真实条数；见 detectCompanyActionContext 注释）
const MAX_EVENT_IDS = 20
const MAX_TITLES = 5

// 覆盖探针回看窗口（天）：只看**近月**是否有除净日历行。历史上有过一行（如 4 个月前的
// 上一次派息）不足以证明「当前这次没被漏」——但足以证明数据源认得这只票（覆盖正常），
// 因此 120 天内的行即判「源覆盖本股」。120 天 ≈ 多数市场的分红周期上界（半年派/年派）。
const DIV_COVER_LOOKBACK_DAYS = 120

/** 该股近 DIV_COVER_LOOKBACK_DAYS 天是否有过除净日历行（数据源覆盖探针；异常 → false）。 */
function dividendCalendarRecentlyCovered(db, sym, today) {
  try {
    const lo = new Date(+new Date(`${today}T00:00:00Z`) - DIV_COVER_LOOKBACK_DAYS * DAY_MS).toISOString().slice(0, 10)
    const r = db.prepare(`
      SELECT 1 AS x FROM event_entities ee JOIN events e ON e.id = ee.event_id
      WHERE ee.entity_ref = ? AND e.date >= ? AND (e.id LIKE 'srv-div-%' OR e.id LIKE 'srv-cal-%-dividend-%')
      LIMIT 1`).get(sym, lo)
    return Boolean(r?.x)
  } catch {
    return false
  }
}

/** 线索标题里的除净日提示（新闻口径；取不到 → null）。年份按与线索事件日最近的同年日推定。 */
function clueExDateOf(title, clueDate) {
  const t = String(title ?? '')
  let mo = null
  let day = null
  const m1 = CLUE_EXDATE_MD_RE.exec(t)
  if (m1) { mo = Number(m1[2]); day = Number(m1[3]) }
  else {
    const m2 = CLUE_EXDATE_MD2_RE.exec(t)
    if (m2) { mo = Number(m2[1]); day = Number(m2[2]) }
  }
  if (!Number.isFinite(mo) || !Number.isFinite(day) || mo < 1 || mo > 12 || day < 1 || day > 31) return null
  const baseYear = Number(String(clueDate).slice(0, 4))
  if (!Number.isFinite(baseYear)) return null
  const cand = [baseYear - 1, baseYear, baseYear + 1]
    .map((y) => `${y}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(+new Date(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).getUTCDate() === day)
  if (!cand.length) return null
  const base = +new Date(`${clueDate}T00:00:00Z`)
  return cand.sort((a, b) => Math.abs(+new Date(`${a}T00:00:00Z`) - base) - Math.abs(+new Date(`${b}T00:00:00Z`) - base))[0]
}

// ── 除净日历行的「属主上市地」（- 相位误锚修）───────────────────
// 分红日历行的 id 内嵌该行的属主 ticker（写路径 pipeline.mjs 同构，与 calendarRowTicker
// 同一形状，本函数额外认 srv-cal-*-dividend-* 的未来日历行）：
//   srv-div-<TICKER>-<YYYY-MM-DD>（已发生）/ srv-cal-<TICKER>-dividend-<YYYY-MM-DD>（未来）。
// 为什么必须看属主：A/H 双上市公司的**两个上市地各有自己的除净日**（实测 2318.HK 09-02
// vs 601318.SS 09-10；价格可证：2318.HK 09-02 −2.29% ≈ 机械 1.14395/56.75 = 2.02%，而它
// 09-10 只有 −1.08%），两条日历行经同一实体链接同时挂在两个页面上。旧实现只按「|since|
// 最近」取行 → 本上市地的行被兄弟上市地的行顶掉：实测 2318.HK / 0728.HK 两页把 A 股的
// 除净日 09-10 报成自己的「1 日前除息」——**展示了一个用户会当真的错误日期**。
// 纪律：错误信息比信息不足更严重 → 相位只认本上市地的行；本上市地无行时**不得**拿兄弟
// 上市地的日期顶上（退化为 uncovered 诚实降级 + sibling 标注，见 exDividendState）。
// 属主解析失败（id 格式漂移/未知来源）→ 返回 null，调用方按**本上市地**处理（宁可保留旧
// 行为，也不因解析失败把真实的本币行丢掉）。
function dividendCalendarOwnerOf(id) {
  const s = String(id ?? '')
  const m = /^srv-div-(.+)-(\d{4}-\d{2}-\d{2})$/.exec(s)
  if (m) return m[1]
  const c = /^srv-cal-(.+?)-dividend-(\d{4}-\d{2}-\d{2})$/.exec(s)
  if (c) return c[1]
  // 前瞻除净行（阶段 2 才参与相位；解析本身无副作用——影子期这些行根本不进 calRows）。
  // 与 server/dividend-lookahead.mjs annDivRowPartsOf、前端 marketAsof.ts 同口径（改一处同步）。
  const a = /^srv-ann-div-(.+)-(\d{4}-\d{2}-\d{2})$/.exec(s)
  return a ? a[1] : null
}

/** 该日历行是否属于本站 ticker（属主不可解析 → 视为本上市地，见上）。 */
function isOwnListingCalendarRow(id, own) {
  const o = dividendCalendarOwnerOf(id)
  return !o || o === own
}

/**
 * 除息相位状态（分红日历驱动，- 加「属主上市地」判据）——
 * 把「无除息」与「除息不可判」分开：
 *   active    窗口内存在**本上市地**的除净日历行（[today−10d, today+lookaheadDays]）→
 *             相位成立，给出 exDate/since。兄弟上市地的行不参与相位（见 dividendCalendarOwnerOf）。
 *   none      窗口内无日历行（含仅有兄弟上市地行之外的「真无行」），且近期无分红线索 →
 *             如实「无除息相位」。calendarEver 标记该股近 120 天是否被日历覆盖过
 *             （true=源覆盖且确无；false=近月无行，可能是不分红股）。
 *   uncovered 两种入口，都是「除净日**不可判**」：
 *             ① 近期有分红线索（近 30 天事件标题命中 DIV_CLUE_RE，如 0883.HK「中期股息分配方案」
 *                / 688363.SS「年度权益分派实施公告」）但窗口内无日历行：EODHD /div/
 *                **尚未发布该条（晚到）**或除净日未公布。**不以线索日期充当相位**（不猜不伪造）；
 *                线索标题若自带明确除净日（如「9月10日除权除息」），只作 clueExDate 提示透出，
 * 相位仍由日历决定（盲测实锤：0883.HK 除息 HKD 0.94，除息当日无
 *                日历行 → 走本档；该行 09-11 06:34 HKT 才落库——**是发布时点晚，不是源未收录**，
 *                见文件头 ③ 的用词修正注；同源覆盖 BHP/PLS/平安）。
 *             ② 本上市地无行、窗口内**只有兄弟上市地行**（sibling 非空）：公司确在分派，但那是
 *                另一上市地的机械调整日（两上市地除净日实测相差 8 天，各自的价格只在各自除净日
 *                下移）→ 既不能报 active（那是错日期），也不能报 none（「无除息相位」是假陈述；
 *                公司确在分派）→ 走本档 + sibling 标注，note 写明「另一上市地（ticker）除净日 X」。
 * @returns {{status:'active'|'none'|'uncovered', calendarEver:boolean, exDate:string|null,
 *   since:number|null, clueCount:number, clueLatestDate:string|null, clueLatestTitle:string|null,
 *   clueExDate:string|null, sibling:{ticker:string|null,exDate:string,since:number,count:number}|null,
 *   source:'both'|'dividend-calendar'|'announcement'|null, conflict:object|null, note:string}}
 *   sibling = 窗口内**兄弟上市地**（同一公司的另一上市地）的除净日（加法字段；无 → null）。
 *   它只作标注，**永不**充当相位。
 *   source/conflict = 前瞻除净行（阶段 2）引入的加法字段：影子期恒为 'dividend-calendar'/null
 *   （该前缀不进 calRows，见 classifyCompanyActionEvent 的 lookaheadPhase）。conflict 非空 =
 * 两源不同日（{calendarDate, calendarEventId, announcementDate, announcementEventId}）
 *   此时 exDate 采用**公告日期**，note 带可见冲突标注——绝不静默切换日期。
 */
function exDividendState({ calRows, clueRows, calendarEver, lookaheadDays, today, own, lookaheadPhase = false }) {
  const fmtWhen = (since) => (since >= 0 ? `${since} 天前` : `${-since} 天后`)
  const ownRows = calRows.filter((r) => isOwnListingCalendarRow(r.id, own))
  const sibRows = calRows.filter((r) => !isOwnListingCalendarRow(r.id, own))
  const sibling = sibRows.length
    ? (() => {
        const n = [...sibRows].sort((a, b) => Math.abs(a.since) - Math.abs(b.since))[0]
        return { ticker: dividendCalendarOwnerOf(n.id), exDate: n.date, since: n.since, count: sibRows.length }
      })()
    : null
  // 前瞻除净行（阶段 2；影子期 calRows 里根本没有该前缀 → 下面两段恒为「无」，
  // 本函数返回值与现状逐字相同）。
  const annRows = ownRows.filter((r) => ANN_DIV_ID_RE.test(String(r.id)))
  const calOnlyRows = ownRows.filter((r) => !ANN_DIV_ID_RE.test(String(r.id)))
  const sourceOf = annRows.length ? (calOnlyRows.length ? 'both' : 'announcement') : 'dividend-calendar'
  if (ownRows.length) {
    // 相位相关的行 = 离今天最近的**本上市地**除净日（|since| 最小；kinds 的「最近」按日期倒序，两者不同）
    let nearest = [...ownRows].sort((a, b) => Math.abs(a.since) - Math.abs(b.since))[0]
    // （设计文档）：两源**不同日**时采用**公告日期** + 可见冲突标注，**绝不静默切换**。
    // 「同一事件」判据 = 两侧日期在 ±ANN_DIV_CONFLICT_NEAR_DAYS 天内却不同（与
    // dividend-lookahead.mjs 的 nearDays 同口径）；相差超过该窗 = 两次不同分派，不算冲突。
    let conflict = null
    if (lookaheadPhase && annRows.length && calOnlyRows.length) {
      for (const a of annRows) {
        const c = calOnlyRows.find((x) => x.date !== a.date && Math.abs(dayDiff(x.date, a.date)) <= ANN_DIV_CONFLICT_NEAR_DAYS)
        if (c) { conflict = { calendarDate: c.date, calendarEventId: c.id, announcementDate: a.date, announcementEventId: a.id }; nearest = a; break }
      }
    }
    const tail = sibling ? `；另有另一上市地（${sibling.ticker}）除净日 ${sibling.exDate}，非本上市地` : ''
    const note = conflict
      ? `交易所公告除净日 ${nearest.date}（${fmtWhen(nearest.since)}）；数据商日历为 ${conflict.calendarDate}——两源不一致，采用公告日期${tail}`
      : sourceOf === 'announcement'
        ? `前瞻除净日（交易所公告）：${nearest.date}（${fmtWhen(nearest.since)}）· 数据商日历尚未收录`
        : `除净日历：${nearest.date}（${fmtWhen(nearest.since)}）${tail}`
    return {
      status: 'active',
      calendarEver: true,
      exDate: nearest.date,
      since: nearest.since,
      clueCount: clueRows.length,
      clueLatestDate: clueRows[0]?.date ?? null,
      clueLatestTitle: clueRows[0]?.title ?? null,
      clueExDate: null,
      sibling,
      source: sourceOf,
      conflict,
      note,
    }
  }
  if (sibling) {
    return {
      status: 'uncovered',
      calendarEver,
      exDate: null,
      since: null,
      clueCount: clueRows.length,
      clueLatestDate: clueRows[0]?.date ?? null,
      clueLatestTitle: clueRows[0]?.title ?? null,
      clueExDate: null,
      sibling,
      source: null,
      conflict: null,
      note: `本上市地（${own}）无除净日历行；另有另一上市地（${sibling.ticker}）除净日 ${sibling.exDate}（${fmtWhen(sibling.since)}）——非本上市地除净日，本上市地除净日不可判`,
    }
  }
  if (clueRows.length) {
    const latest = clueRows[0]
    const hint = clueExDateOf(latest.title, latest.date)
    return {
      status: 'uncovered',
      calendarEver,
      exDate: null,
      since: null,
      clueCount: clueRows.length,
      clueLatestDate: latest.date,
      clueLatestTitle: latest.title,
      clueExDate: hint,
      sibling: null,
      source: null,
      conflict: null,
      note: hint
        ? `近期有分红线索（${clueRows.length} 条，最近 ${latest.date}，线索含除净日 ${hint}）但除净日历无记录：数据源未覆盖——相位以日历为准，线索日期仅供参考`
        : `近期有分红线索（${clueRows.length} 条，最近 ${latest.date}）但除净日历无记录：数据源未覆盖或除净日未公布——除息相位不可判`,
    }
  }
  return {
    status: 'none',
    calendarEver,
    exDate: null,
    since: null,
    clueCount: 0,
    clueLatestDate: null,
    clueLatestTitle: null,
    clueExDate: null,
    sibling: null,
    source: null,
    conflict: null,
    note: calendarEver
      ? `除息日历覆盖本股，窗口内（回看 ${EXDIV_LOOKBACK_DAYS} 天 / 前瞻 ${lookaheadDays} 天）无除净日`
      : `窗口内无除净日，且无分红线索（该股可能不分红，或数据源未覆盖）`,
  }
}

/**
 * 检测单只个股的公司行动语境（只读；任何异常/缺表 → 诚实空态，绝不抛穿）。
 * @param {import('node:sqlite').DatabaseSync} db 规范化库连接（只读）
 * @param {string} ticker 站内 ticker（如 '601995.SS'）
 * @param {{days?:number, today?:string, lookaheadDays?:number, limit?:number}} [opts]
 * @returns {{ticker:string, windowDays:number, lookaheadDays:number, hit:boolean,
 *   kinds:Array<{kind:string,label:string,eventIds:string[],titles:string[],count:number,
 *     latestDate:string|null, since:number|null, notes:string[]}>, notes:string[],
 *   exDividend:{status:'active'|'none'|'uncovered', calendarEver:boolean, exDate:string|null,
 *     since:number|null, clueCount:number, clueLatestDate:string|null, note:string}|null}}
 *   since = 今天 − 最近事件日（天）：≥0 过去 / <0 尚未发生（如未来除净日）。
 */
export function detectCompanyActionContext(db, ticker, opts = {}) {
  // ⚠ Number(null) === 0 陷阱（同族第八处，修）：旧实现只判 `Number.isFinite(Number(v))`
  // → null/undefined 变 0 且有限 → `Math.max(min, 0)` 得 **min 而不是 fb**：
  // `{days: null}` → 窗口 1 天（应 90）、`{lookaheadDays: null}` → 0 天（应 30）、
  // `{limit: null}` → 1 条（应 200）。
  // 影响面（调用点普查）：**今天无用户可见影响**——两个生产调用方都不传 null：
  // layer-signals.mjs:1606 传算好的 `Math.max(1, Number(...) || 90)`；pipeline.mjs:3510 只传
  // `{today}` → 三参皆 undefined → Number(undefined)=NaN → 走 fb ✓。属**潜伏**缺陷：将来任何
  // 调用方传 `{days: null}`（如 JSON body 的显式 null 字段）会把线索窗从 90 天静默缩到 1 天
  // → 窗口过窄 → 误判「无公司行动」。修法：空值先回 fb，再判有限性（与 numOrNull 家族同款）。
  const numOr = (v, fb, min) => (v == null || v === '' ? fb : (Number.isFinite(Number(v)) ? Math.max(min, Number(v)) : fb))
  const days = numOr(opts?.days, 90, 1)
  const lookaheadDays = numOr(opts?.lookaheadDays, 30, 0) // 0 = 不前瞻（显式传 0 生效）
  const limit = numOr(opts?.limit, 200, 1)
  // 阶段 2 开关（前瞻除净行是否参与相位）：缺省跟随 env DIVIDEND_LOOKAHEAD_PHASE（默认关）。
  // 影子期（关）下，本函数返回值与现状**逐字相同**（该前缀不进 calRows、不进 kinds
  // 不进徽标）——这是「影子期不改变用户可见输出」红线的实现位。
  const lookaheadPhase = opts?.lookaheadPhase ?? LOOKAHEAD_PHASE_ENABLED
  const sym = String(ticker ?? '').trim()
  const today = isoOf(opts?.today ?? new Date().toISOString())
  // exDividend 空态恒在（退市/缺参/异常路径）——消费方无需判 undefined。
  const out = { ticker: sym, windowDays: days, lookaheadDays, hit: false, kinds: [], notes: [], exDividend: null }
  if (!db || !sym || !today) return out
  // 非公司 ref（商品/指数等）→ 诚实空态：公司行动语境对它们无意义（- 派生项）。
  // 实例：`GET /api/stock/layer-signals?ticker=SPOT-AL` 曾返回 exDividend.status='active'
  // （锚到 2600.HK 的 09-09 除净日）——商品指标没有除净/换股/停牌机制，那是埋在管线里的
  // **错误答案**（今天无消费方，等将来长出消费方就会变成「甲醇在除息」）。判据：
  //   ① id 前缀 SPOT-*（商品 ref 约定，零 DB 兜底；与 commodity-registry 同前缀）
  //   ② entities.type（权威，非 'company' 一律拦）
  // 刻意保留的边界：entities 无该行时**不**拦——库内确有 event_entities 有链而无实体行的
  // ref（历史残留），不能因缺行把已有语境也一并丢掉。
  if (/^SPOT-/i.test(sym)) return out
  try {
    // 实体行一次读齐（type 供非公司闸 + metadata 供退市闸）。type 列缺失（极简/旧 schema）
    // → 退化为只读 metadata：绝不因 schema 漂移把全部标的判成空态（诚实空态≠假空态）。
    let ent = null
    try { ent = db.prepare(`SELECT type, metadata FROM entities WHERE ticker = ?`).get(sym) ?? null } catch { ent = null }
    if (ent?.type && String(ent.type) !== 'company') return out
    if (!ent) {
      const legacy = db.prepare(`SELECT metadata FROM entities WHERE ticker = ?`).get(sym)
      if (legacy) ent = { type: null, metadata: legacy.metadata }
    }
    // 退市标的已无有效定价机制，语境无意义（entities.metadata.delisted）。
    const meta = ent?.metadata
    if (meta) {
      let m = null
      try { m = JSON.parse(meta) } catch { /* 损坏行忽略 */ }
      if (m && m.delisted) return out
    }
    const lo = new Date(+new Date(`${today}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10)
    const hi = new Date(+new Date(`${today}T00:00:00Z`) + lookaheadDays * DAY_MS).toISOString().slice(0, 10)
    const rows = db.prepare(`
      SELECT e.id, e.date, e.title, e.summary, ee.origin
      FROM event_entities ee JOIN events e ON e.id = ee.event_id
      WHERE ee.entity_ref = ? AND e.date >= ? AND e.date <= ?
      ORDER BY e.date DESC LIMIT ?`).all(sym, lo, hi, limit)
    const byKind = new Map()
    const calRows = []   // 除净日历行（窗口内，相位判据）
    // 分红线索事件（近 30 天，仅供覆盖探针——不参与相位判定）。**排除本模块的前瞻行**
    // （srv-ann-div-*）：它是我们自己注入的公司行动行、标题含「除净日」必命中 DIV_CLUE_RE，
    // 影子期若当线索吃进来，会让「无除息相位」的票被翻成「除息不可判」——那是**用户可见的输出变化**，
    // 违反「影子期不改变任何用户可见输出」红线（测试实测踩中）。语义上也应排除：线索 = 外部
    // 新闻/公告信号，不是本功能自己的产物（阶段 2 开关打开时它走 ex-dividend 分支，天然不经此处）。
    const clueRows = []
    for (const r of rows) {
      const date = isoOf(r.date)
      if (!date) continue
      const kinds = classifyCompanyActionEvent({ id: r.id, title: r.title, summary: r.summary, origin: r.origin }, { lookaheadPhase })
      const since = dayDiff(today, date)
      if (kinds.includes('ex-dividend')) {
        calRows.push({ id: String(r.id), date, title: String(r.title ?? ''), since })
      } else if (!ANN_DIV_ID_RE.test(String(r.id)) && since <= DIV_CLUE_LOOKBACK_DAYS && DIV_CLUE_RE.test(`${r.title ?? ''} ${r.summary ?? ''}`)) {
        clueRows.push({ id: String(r.id), date, title: String(r.title ?? ''), since })
      }
      if (!kinds.length) continue
      // ex-dividend 窗口独立（回看 10 天 + 前瞻），其余三类只回看 days。
      for (const kind of kinds) {
        if (kind === 'ex-dividend' && since > EXDIV_LOOKBACK_DAYS) continue
        if (!byKind.has(kind)) byKind.set(kind, [])
        byKind.get(kind).push({ id: String(r.id), date, title: String(r.title ?? ''), since })
      }
    }
    // 除息相位状态（分红日历驱动 + 覆盖降级 + 属主上市地）：active/none/uncovered 三态，
    // 供渲染层区分「无相位」与「相位不可判」（前端批消费）——加法字段，旧消费方读不到不影响。
    out.exDividend = exDividendState({
      calRows: calRows.filter((x) => x.since <= EXDIV_LOOKBACK_DAYS),
      clueRows,
      calendarEver: dividendCalendarRecentlyCovered(db, sym, today),
      lookaheadDays,
      today,
      own: sym, // 相位只认本上市地的行（兄弟上市地的行只作sibling标注）
      lookaheadPhase,
    })
    for (const kind of ACTION_KINDS) {
      const raw = byKind.get(kind)
      // ex-dividend 徽标同口径：只认本上市地的除净行——徽标文案是「除净日前后价格含机械调整
      // 成分」，锚在兄弟上市地的日期上就是同一类错误（实测 2318.HK 徽标「最近 09-10」= A 股
      // 除净日）。其余三类（M&A/股本/停牌）是**公司级**事实、与上市地无关，全量保留。
      const list = kind === 'ex-dividend' ? raw?.filter((x) => isOwnListingCalendarRow(x.id, sym)) : raw
      if (!list?.length) continue
      const latest = list[0] // SQL 已按 date DESC
      const when = latest.since >= 0 ? `${latest.since} 天前` : `${-latest.since} 天后`
      out.kinds.push({
        kind,
        label: ACTION_KIND_META[kind].label,
        // eventIds/titles 按日期倒序截断（count 是真实条数）——数据字段会被端点/前端消费，
        // 不因某只票 90 天 100+ 条并购动态把响应撑爆；注入段只用前 ≤2 条标题。
        eventIds: list.slice(0, MAX_EVENT_IDS).map((x) => x.id),
        titles: list.slice(0, MAX_TITLES).map((x) => x.title),
        count: list.length,
        latestDate: latest.date,
        since: latest.since,
        notes: [`${ACTION_KIND_META[kind].label}：${list.length} 条，最近 ${latest.date}（${when}）`],
      })
    }
    out.hit = out.kinds.length > 0
    out.notes = out.kinds.flatMap((k) => k.notes)
    return out
  } catch {
    return out // 缺表/库损坏 → 诚实空态（非致命）
  }
}

/**
 * 渲染注入段（FORECAST_ACTION_CONTEXT=1 时进预测 prompt；无命中 → 空串，prompt 逐字节不变）。
 * 禁词纪律：静态文案零禁词；事件标题含禁词 → 不进样例（不净化/不改写，只省略——
 * 事实仍由 kind/日期/事件 id 承载）。整体渲染结果保证 ACTION_FORBIDDEN_RE 零命中。
 * @param {ReturnType<typeof detectCompanyActionContext>} ctx
 * @param {{maxTitles?:number, maxTitleChars?:number}} [opts]
 * @returns {string}
 */
export function buildActionContextPrompt(ctx, opts = {}) {
  const kinds = ctx?.kinds ?? []
  if (!kinds.length) return ''
  const maxTitles = Math.max(0, Number(opts?.maxTitles ?? 2))
  const maxTitleChars = Math.max(8, Number(opts?.maxTitleChars ?? 40))
  const lines = []
  for (const k of kinds) {
    const meta = ACTION_KIND_META[k.kind] ?? { label: k.kind, hint: '' }
    const when = k.since == null ? '' : k.since >= 0 ? `${k.since} 天前` : `${-k.since} 天后`
    const titles = (k.titles ?? [])
      .filter((t) => t && !ACTION_FORBIDDEN_RE.test(t))
      .slice(0, maxTitles)
      .map((t) => (t.length > maxTitleChars ? `${t.slice(0, maxTitleChars)}…` : t))
    const head = `- ${meta.label}（${k.kind}，${k.count} 条，最近 ${k.latestDate}${when ? `，${when}` : ''}）：`
    lines.push(`${head}${titles.length ? `${titles.join('；')}｜` : ''}${meta.hint}`)
  }
  return (
    `\n【公司行动定价语境（代码检测，非方向判断）】\n` +
    `该股近 ${ctx.windowDays} 天存在公司行动，价格形成机制与常规时期不同：\n` +
    `${lines.join('\n')}\n` +
    `提示：处于上述期间时，价格可能由交易结构、停复牌时点或除净机械调整主导，` +
    `供需与盈利驱动的解释力下降——请把这一语境纳入情境判断，不要据此推断方向。\n`
  )
}

// ── 同事实互斥探测────────────────────────────
// 背景（盲测实锤，2 例）：① BHP 派息——08/25 新闻「必和必拓9月4日除息 每股派息1.98美元」
// 与 09-03 日历行（官方口径 1.3798871 AUD / 除净 09-03）并存，两者互斥且前者的数值/日期
// 均为错；② SVL DFS——07-21「确认 Bowdens 项目经济性稳健，银储量升至 9350 万盎司」（= 成果）
// 与 08-28「发布 Bowdens 银矿 DFS」（= 二次报道）同事实两条（38 天间隔），且 08-28 已污染
// 下游推理。共同根因：事件入库只有「标题相似度/指纹」去重（util.mjs isDupEvent 族），
// **没有「同实体 + 同事实主题 + 近邻日期」的互斥判定**——38 天间隔、标题改写的同事实可
// 安然双入库。
//
// 本函数只做**探测**（纯函数、零 IO）：返回互斥候选（含冲突维度与两侧数值/日期），
// 供 ① 写路径告警（pipeline.mjs 注入/合并时打印）② 体检报告（scripts/db-audit.mjs）
// 使用。**绝不自动合并/删除/改写**——数据处置需确认。
//
// 判据（保守三闸，避免把「同公司两件不同的分红」误报成互斥）：
//   ① 主题词族命中（SAME_FACT_THEMES）+ 日期差 ≤ 该主题窗口（快主题 30 天 / 慢主题 45 天）；
//   ② 特异性：非平凡 token 共享（shareNonTrivialToken，util.mjs 单一真源）或标题相似度
//      ≥ 0.35（J3 阈值，同源）；
//   ③ 或事实面直接冲突：两侧都带数值且集合不同（value-conflict）/ 两侧都带显式日期且不同
//      （date-conflict）。③ 与 ② 取或——任一成立即入候选（宁可漏，不可误报的代价是候选里
//      混入少量「同公司不同分红」，故只报告不处置）。
export const SAME_FACT_THEMES = [
  {
    key: 'dividend', windowDays: 30,
    re: /派息|派现|分红|股息|除息|除权|除净|权益分派|利润分配|分派/,
    note: '分红/除净类（同一票 30 天内的分派口径应一致）',
  },
  {
    key: 'study', windowDays: 45,
    re: /可行性研究|预可行性|概略研究|\bDFS\b|\bPFS\b|经济性(评价|研究|稳健)/i,
    note: '可行性研究/经济性评价类（成果与二次报道常相隔数周）',
  },
]

// 事实面 token（只取**标题**；summary 是正文体、杂日期多，实测会把「同公司两件不同的
// 分红事项」大量误报成互斥——62 对 → 标题口径 + 标注口径后 6 对）：
//   ① 除净日（标注过的「除净日/除息日 MM-DD」或「M月D日除息/除权除息」）——两侧不同
//      即 exdate-conflict（BHP 真案：9月4日除息 vs 除净日 09-03）；
//   ② 每股金额（「每股 X 货币」）——两侧都有值且集合不相交即 amount-conflict（同币种比较；
//      跨币种同事实（YAL 0.07 AUD vs 0.39356 HKD）也会命中，报告层人工判读）。
// 裸日期（期限日/财年日）不作冲突判据——「截至6月30日止六个月的中期股息」是期间描述，
// 不是除净日。
function factExDateTokens(text) {
  const out = new Set()
  const t = String(text ?? '')
  for (const m of t.matchAll(/(?:(\d{4})\s*年)?\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:除权除息|除息|除净|除权)/g)) {
    const mo = Number(m[2]); const da = Number(m[3])
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) out.add(`${mo}-${da}`)
  }
  for (const m of t.matchAll(/除(?:净|息|权)日\s*(\d{1,2})-(\d{1,2})/g)) {
    const mo = Number(m[1]); const da = Number(m[2])
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) out.add(`${mo}-${da}`)
  }
  return out
}
const FACT_AMOUNT_RE = /每股\s*(?:派息|派現|派现|分派|股息)?\s*([0-9]+(?:\.[0-9]+)?)\s*(AUD|USD|HKD|CNY|RMB|SGD|GBP|EUR|港币|港元|美元|人民币|新加坡元|澳大利亚元|澳元|英镑|欧元|元)/gi
// 币种归一（多字词在前，防「澳元」被「元」抢先匹配）：同币种同金额的不同写法不算冲突
// （实测误报源：「每股0.04澳元」vs「每股 0.04 AUD」、「每股0.0026港元」vs「每股 0.0026 HKD」）。
const FACT_CURRENCY_CANON = {
  AUD: 'AUD', 澳大利亚元: 'AUD', 澳元: 'AUD',
  USD: 'USD', 美元: 'USD',
  HKD: 'HKD', 港元: 'HKD', 港币: 'HKD',
  CNY: 'CNY', RMB: 'CNY', 人民币: 'CNY', 元: 'CNY',
  SGD: 'SGD', 新加坡元: 'SGD',
  GBP: 'GBP', 英镑: 'GBP',
  EUR: 'EUR', 欧元: 'EUR',
}
function factAmountTokens(text) {
  const out = new Set()
  for (const m of String(text ?? '').matchAll(FACT_AMOUNT_RE)) {
    const canon = FACT_CURRENCY_CANON[String(m[2]).toUpperCase()] ?? String(m[2]).toUpperCase()
    out.add(`${m[1]}${canon}`)
  }
  return out
}

/**
 * 单条候选事件 vs 既有事件的同事实互斥探测（纯函数）。
 * @param {{id?:string,date?:string,title?:string,summary?:string}} candidate
 * @param {Array<{id?:string,date?:string,title?:string,summary?:string}>} others 既有事件（同实体集）
 * @param {{windowScale?:number}} [opts] windowScale 缩放主题窗口（审计放宽/收紧用）
 * @returns {Array<{id:string,title:string,date:string,theme:string,days:number,reason:string,
 *   aNumbers:string[],bNumbers:string[],aDates:string[],bDates:string[]}>}
 */
// 除净日历行的内嵌 ticker（id 派生，与写路径 pipeline.mjs 同构）：srv-div-<TICKER>-<YYYY-MM-DD>。
function calendarRowTicker(id) {
  const m = /^srv-div-(.+)-(\d{4}-\d{2}-\d{2})$/.exec(String(id ?? ''))
  return m ? m[1] : null
}

export function sameFactConflicts(candidate, others, opts = {}) {
  const out = []
  const a = candidate ?? {}
  if (!a.title || !a.date) return out
  const scale = Number.isFinite(Number(opts?.windowScale)) && Number(opts.windowScale) > 0 ? Number(opts.windowScale) : 1
  const aText = `${a.title} ${a.summary ?? ''}`
  const aNums = factAmountTokens(a.title)
  const aDates = factExDateTokens(a.title)
  const t1 = +new Date(a.date)
  if (!Number.isFinite(t1)) return out
  const aCalTk = calendarRowTicker(a.id)
  for (const b of others ?? []) {
    if (!b?.title || !b?.date || (a.id && b.id && a.id === b.id)) continue
    // 双上市同次分派：两条**日历行**分属不同 ticker（srv-div-2318.HK vs srv-div-601318.SS）
    // 经同一实体链接到本页 —— A/H 两种披露口径必然并存，不是互斥（实测 4 对噪声源）。
    const bCalTk = calendarRowTicker(b.id)
    if (aCalTk && bCalTk && aCalTk !== bCalTk) continue
    const t2 = +new Date(b.date)
    if (!Number.isFinite(t2)) continue
    const days = Math.abs(t1 - t2) / DAY_MS
    const bText = `${b.title} ${b.summary ?? ''}`
    for (const th of SAME_FACT_THEMES) {
      if (days > th.windowDays * scale) continue
      if (!th.re.test(aText) || !th.re.test(bText)) continue
      const bNums = factAmountTokens(b.title)
      const bDates = factExDateTokens(b.title)
      const numsDiffer = aNums.size > 0 && bNums.size > 0 && ![...aNums].some((x) => bNums.has(x))
      const datesDiffer = aDates.size > 0 && bDates.size > 0 && ![...aDates].some((x) => bDates.has(x))
      // 币种差异型（fx-variant）：两侧金额币种完全不交集（双上市同一次分派的两种披露口径，
      // 实测：中国平安 A/H 0.98 CNY vs 1.14395 HKD、中国电信 0.1606 CNY vs 0.18563 HKD）。
      // 与真数值冲突（BHP 1.98 USD vs 官方 1.38 AUD，同属 fx-variant 但事实错讹）无法自动
      // 区分 → 单列一档交人工判读，不混入「同币种金额不符」的强冲突档。
      const aCcy = new Set([...aNums].map((x) => x.replace(/^[\d.]+/, '')))
      const bCcy = new Set([...bNums].map((x) => x.replace(/^[\d.]+/, '')))
      const fxVariant = aNums.size > 0 && bNums.size > 0 && ![...aCcy].some((c) => bCcy.has(c))
      const nearDup = shareNonTrivialToken(a.title, b.title) || titleSimScore(a.title, b.title) >= 0.35
      if (!numsDiffer && !datesDiffer && !nearDup) continue
      out.push({
        id: String(b.id ?? ''), title: String(b.title), date: String(b.date).slice(0, 10),
        theme: th.key, days: Math.round(days),
        // 优先级：除净日冲突（同日历事实两个日期，最硬）> 同币种金额不符 > 币种差异（fx-variant，
        // 双上市两种披露口径与真错讹混装，须人工判读）> 同主题并存。
        reason: datesDiffer ? 'exdate-conflict' : (numsDiffer && !fxVariant) ? 'amount-conflict' : fxVariant ? 'fx-variant' : 'same-subject',
        aNumbers: [...aNums], bNumbers: [...bNums], aDates: [...aDates], bDates: [...bDates],
      })
      break // 同一对只报一次（主题按 SAME_FACT_THEMES 序）
    }
  }
  return out
}
