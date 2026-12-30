// Blue Line — 产品模式单开关（宏观新闻形态切换，v0.4）。
//
// 唯一口径：`process.env.BLUE_LINE_PRODUCT_MODE` ∈ {macro, full}（大小写不敏感，缺省 macro；
// 非法值一律回退 macro——宁可少开功能，不可在宏观形态下误下发个股/行情）。
//
// 纪律（「单开关」）：
//   · 本文件是**叶子模块**：只读 process.env，不 import 任何 server/* 模块（db/access、
//     v2-api、pipeline、worker、heartbeat 都导入它，反向依赖会成环）。
//   · 各调用点只读本文件的 `isMacro()` / `isFull()` / `isHiddenStoryId()`，
//     禁止在业务文件里散落 `process.env.BLUE_LINE_PRODUCT_MODE === ...` 判断。
//   · `full` = 旧行为逐字节不变（回滚只需改环境变量 + 重启，代码/表/数据都不删）。
//   · 本文件**不改数据**：隐藏是读路径过滤 + 写路径/管线 gate，不是删除。

// .env 加载（与 limits.mjs 同款）：本模块可能在 index.mjs 主体 loadEnv() 之前被求值
// （import 图顺序），自己先加载一遍——已有环境变量不覆盖，systemd 注入值始终优先。
// 少了这一步，`server/.env` 里的 BLUE_LINE_PRODUCT_MODE=full 会在启动早期被读丢。
import { loadEnv } from './env.mjs'
loadEnv()

export const PRODUCT_MODE = (() => {
  const raw = String(process.env.BLUE_LINE_PRODUCT_MODE ?? 'macro').trim().toLowerCase()
  return raw === 'macro' || raw === 'full' ? raw : 'macro'
})()

/** 8 个下线的 IDX 专题：软隐藏——停止新事件/不出现在 API/搜索/feed，历史保留。 */
export const HIDDEN_STORY_IDS = Object.freeze([
  'IDX-CSI300',
  'IDX-HSI',
  'IDX-HSTECH',
  'IDX-US',
  'IDX-SSE',
  'IDX-HSCEI',
  'IDX-HXC',
  'IDX-VHSI',
])

const HIDDEN_STORY_ID_SET = new Set(HIDDEN_STORY_IDS)

// ── 宏观红线（详细：只挡报价/交易语言，不按宏观指标名词删内容）──
// 这是词表、正则和读写谓词的唯一真源。不要用另一份 BANNED 列表复制口径。
// 注意：不要加 g 标志（test 会带 lastIndex 状态）；String.raw 防止 \d 被字符串层吃掉。
export const MACRO_REDLINE_TERMS = Object.freeze([
  '涨跌', '涨停', '跌停', '股价', '收盘', '点位', '目标价', '市值',
  '买入评级', '卖出评级', '建议买入', '建议卖出', '做多', '做空', '仓位', '止损',
  '看多', '看空', '多空', '抄底', '上车', '选股指南', '荐股', '资金出逃', '资金流', '主力抢筹',
  '技术位', 'K线', '均线', '阻力位', '箱体上沿', '箱体下沿', '升水', '贴水', '崩跌',
])
const MACRO_REDLINE_BASE = MACRO_REDLINE_TERMS.join('|')
// “价格 / 收益率 / 美元指数”等是明确市场主语；裸商品名单独走资产分支，
// 免得把央行储备、库存、产量和进出口数量当成行情。
const MACRO_PRICE_SUBJECT = String.raw`股价|金价|银价|铜价|铝价|油价|气价|锌价|镍价|锂价|锑价|钨价|矿价|煤价|钢价|稀土价格|现货价|期货价|期价|成交价|收盘价|报价|均价|价格|布伦特|WTI|美元指数|美元汇率|人民币汇率|人民币中间价|汇率|美债收益率|国债收益率|美股|港股|A股`
const MACRO_ASSET_SUBJECT = String.raw`黄金|白银|原油|天然气|LNG|六氟磷酸锂|磷酸铁锂|碳酸锂|铁矿石|焦煤|焦炭|小麦|玉米|大豆|钯金|铂金|氧化铝|氧化钇|锗锭|稀土|美元|人民币|铜|铝|锌|镍|锂|锑|钨|锗|镓|铟`
const MACRO_NUMERIC_MOVE = String.raw`收涨|收跌|上涨|下跌|大涨|大跌|涨约|跌约|涨超|跌超|涨至|跌至|涨破|跌破|升破|突破|升至|降至|回落|反弹|飙升|暴涨|暴跌|急升|急跌|跳水|跳升|跳涨|跳跌|下挫|下滑|上扬|冲高|微涨|微跌|狂飙|涨幅|跌幅|涨|跌|报|报价|收报|收于`
const MACRO_GENERIC_MOVE = String.raw`上涨|下跌|大涨|大跌|走强|走弱|走高|回落|反弹|新高|新低|涨价|跌价|飙升|暴涨|暴跌|急升|急跌|跳水|跳升|跳涨|跳跌|下挫|下滑|下探|升至|降至|整固|走软|上扬|上行|下行|冲高|升值|贬值|微涨|微跌|抬升|狂飙|破纪录|崩盘|上移|涨|跌`
// 只有明确的分析关系才豁免无数值方向句；“预期、央行、或”等主题词本身不够。
// 一旦带明确报价数值（如“金价涨1%”），仍由 numeric 分支拦截，不受此白语境影响。
const MACRO_ANALYTIC_CONTEXT = String.raw`利润|支撑|难抵|逻辑|机制|改革|方案|同比|环比|推动|重塑|市场认为|分析称|带动|拖累|约束|脱钩|或(?:推动|影响|带动|拖累|提振|支撑)`
const MACRO_QUANTITY_CONTEXT = String.raw`官方储备|储备|库存|持仓|产量|产能|储量|进口|出口|贸易量|压榨|销量|消费|供应|需求|增持|减持|购金|售金|发货|货运|采矿|采购|销售|投放|开采|加工量`
const MACRO_PRICE_CONTEXT = String.raw`价格|金价|银价|铜价|铝价|油价|气价|锌价|镍价|锂价|锑价|钨价|矿价|煤价|钢价|期货|现货|合约|指数|汇率|ETF|股票|股市|行情|交易员|主力|买盘|卖盘|报价|收盘|周线|日线|美元|美元指数|每(?:吨|桶|盎司|磅|克)|(?:元|美元)\s*\/\s*(?:吨|桶|盎司|磅|克)`
const MACRO_RMB_POLICY_CONTEXT = String.raw`央行|货币政策|LPR|政策利率|汇率政策|形成机制`
const quoteBetween = String.raw`[^。！？；，\n]`
const numericBetween = String.raw`[^。！？；\n]`
const numericTail = String.raw`\s*(?:每(?:吨|桶|盎司|磅|克))?\s*(?:高达|达到|约为|约|近|超|逾|达|至|为)?\s*-?\d`
const numericQuote = (subject) => String.raw`(?:${subject})${numericBetween}{0,20}?(?:${MACRO_NUMERIC_MOVE})${numericTail}`
const stableQuote = (subject, move) => String.raw`(?:${subject})${quoteBetween}{0,12}(?:${move})(?:运行|为主)?`
const genericQuote = (subject, move = MACRO_GENERIC_MOVE, limit = 16) => String.raw`(?:${subject})${quoteBetween}{0,${limit}}(?:${move})`
const MACRO_NUMERIC_QUOTE = numericQuote(MACRO_PRICE_SUBJECT)
const MACRO_STABLE_QUOTE = stableQuote(MACRO_PRICE_SUBJECT, String.raw`暂稳|持稳|企稳|平稳|稳定`)
const MACRO_GENERIC_QUOTE = genericQuote(MACRO_PRICE_SUBJECT, `${MACRO_GENERIC_MOVE}|最高|最低|突破`, 28)
const MACRO_ASSET_NUMERIC_QUOTE = numericQuote(MACRO_ASSET_SUBJECT)
const MACRO_ASSET_STABLE_QUOTE = stableQuote(MACRO_ASSET_SUBJECT, String.raw`暂稳|持稳|企稳|平稳`)
const MACRO_ASSET_GENERIC_QUOTE = genericQuote(MACRO_ASSET_SUBJECT)
const MACRO_UNIT_QUOTE = String.raw`每吨|每桶|每盎司|每磅|元/吨|美元/吨|美元/桶|美元/盎司`
// 英文明确美元报价：主语必须是价格/合约/收益率，不因普通宏观名词或数量事实误伤。
const MACRO_ENGLISH_PRICE_QUOTE = String.raw`\b(?:WTI|Brent|(?:crude\s+)?oil\s+prices?|gold\s+prices?|silver\s+prices?|copper\s+prices?|natural\s+gas\s+prices?|lithium\s+prices?|iron\s+ore\s+prices?|coal\s+prices?|wheat\s+prices?|corn\s+prices?|soybean\s+prices?|DXY|US\s+\d{1,2}Y\s+yields?)\b[^。！？；\n]{0,100}?\$\s*\d`
// 文本内的明确上市证券代码属于个股/公告内容；仅识别交易所后缀，不把 U.N. / U.S. 当代码。
const MACRO_SECURITY_CODE = String.raw`\b(?:\d{6}\.(?:SS|SZ|SH)|\d{4,5}\.HK|[A-Z][A-Z0-9]{0,5}\.(?:AX|HK|SS|SZ|SH|US|TW|KS|KQ|JP|TO|DE|PA|AS|MI|MC|SW|ST|HE|CO|OS|SG|IN|SA))\b`
// 主权/债券信用评级不在此列；这里只匹配个股研投评级措辞。
const MACRO_STOCK_RATING = String.raw`(?:增持|减持|买入|卖出|超配|低配|优于大市|跑输大盘)[”"'’」]?\s*评级`
const MACRO_BASE_RE = new RegExp(MACRO_REDLINE_BASE, 'i')
const MACRO_NUMERIC_RE = new RegExp(MACRO_NUMERIC_QUOTE, 'i')
const MACRO_STABLE_RE = new RegExp(MACRO_STABLE_QUOTE, 'i')
const MACRO_GENERIC_RE = new RegExp(MACRO_GENERIC_QUOTE, 'i')
const MACRO_ASSET_NUMERIC_RE = new RegExp(MACRO_ASSET_NUMERIC_QUOTE, 'i')
const MACRO_ASSET_STABLE_RE = new RegExp(MACRO_ASSET_STABLE_QUOTE, 'i')
const MACRO_ASSET_GENERIC_RE = new RegExp(MACRO_ASSET_GENERIC_QUOTE, 'i')
const MACRO_ANALYTIC_RE = new RegExp(MACRO_ANALYTIC_CONTEXT, 'i')
const MACRO_QUANTITY_RE = new RegExp(MACRO_QUANTITY_CONTEXT, 'i')
const MACRO_PRICE_CONTEXT_RE = new RegExp(MACRO_PRICE_CONTEXT, 'i')
const MACRO_RMB_POLICY_RE = new RegExp(MACRO_RMB_POLICY_CONTEXT, 'i')
const MACRO_UNIT_RE = new RegExp(MACRO_UNIT_QUOTE, 'i')
const MACRO_ENGLISH_PRICE_RE = new RegExp(MACRO_ENGLISH_PRICE_QUOTE, 'i')
const MACRO_SECURITY_CODE_RE = new RegExp(MACRO_SECURITY_CODE, 'i')
const MACRO_STOCK_RATING_RE = new RegExp(MACRO_STOCK_RATING, 'i')

// 诊断与旧脚本兼容用的候选正则；完整判定必须走 isMacroRedlineText，
// 因为裸商品名还需要结合匹配片段的数量事实与局部分句的分析关系消歧。
export const MACRO_REDLINE_RE = new RegExp([
  MACRO_REDLINE_BASE,
  MACRO_NUMERIC_QUOTE,
  MACRO_STABLE_QUOTE,
  MACRO_GENERIC_QUOTE,
  MACRO_ASSET_NUMERIC_QUOTE,
  MACRO_ASSET_STABLE_QUOTE,
  MACRO_ASSET_GENERIC_QUOTE,
  MACRO_UNIT_QUOTE,
  MACRO_ENGLISH_PRICE_QUOTE,
  MACRO_SECURITY_CODE,
  MACRO_STOCK_RATING,
].join('|'), 'i')

// 数量词必须在匹配片段内，或紧跟在方向词之后（如“黄金升至第二大储备资产”）。
// 只有前置分句出现“库存”不能豁免“碳酸锂定价反弹”；ETF / 期货 / 美元报价仍优先拦截。
const macroQuantityExempt = (match, sentence) => {
  if (MACRO_PRICE_CONTEXT_RE.test(match[0])) return false
  if (MACRO_QUANTITY_RE.test(match[0])) return true
  const start = Number(match.index ?? 0) + match[0].length
  const after = sentence.slice(start, start + 16)
  return MACRO_QUANTITY_RE.test(after) && !MACRO_PRICE_CONTEXT_RE.test(after)
}
const macroRmbPolicyStable = (match, sentence) => (
  /人民币/.test(match[0]) && MACRO_RMB_POLICY_RE.test(sentence)
)

function macroAssetHardRedline(sentence) {
  const numeric = sentence.match(MACRO_ASSET_NUMERIC_RE)
  if (numeric && !macroQuantityExempt(numeric, sentence)) return true
  return sentence.split('，').some((segment) => {
    const stable = segment.match(MACRO_ASSET_STABLE_RE)
    return Boolean(stable && !macroQuantityExempt(stable, segment) && !macroRmbPolicyStable(stable, sentence))
  })
}

function macroExplicitStableRedline(sentence) {
  return sentence.split('，').some((segment) => {
    const stable = segment.match(MACRO_STABLE_RE)
    return Boolean(stable && !macroRmbPolicyStable(stable, sentence))
  })
}

function macroGenericRedline(segment) {
  if (MACRO_GENERIC_RE.test(segment) && !MACRO_ANALYTIC_RE.test(segment)) return true
  const match = segment.match(MACRO_ASSET_GENERIC_RE)
  return Boolean(match && !macroQuantityExempt(match, segment) && !MACRO_ANALYTIC_RE.test(segment))
}

function macroSegmentHasRedline(sentence) {
  if (
    MACRO_BASE_RE.test(sentence) ||
    MACRO_UNIT_RE.test(sentence) ||
    MACRO_ENGLISH_PRICE_RE.test(sentence) ||
    MACRO_SECURITY_CODE_RE.test(sentence) ||
    MACRO_STOCK_RATING_RE.test(sentence)
  ) return true
  // 数值行情允许跨逗号找主语，例如“10年期美债收益率极限，或升至6%”。
  if (MACRO_NUMERIC_RE.test(sentence) || macroExplicitStableRedline(sentence)) return true
  if (macroAssetHardRedline(sentence)) return true
  // 分析豁免只看局部分句，不能由摘要另一端的一句“推动 / 支撑”放行整段。
  return sentence.split('，').some((segment) => segment.trim() && macroGenericRedline(segment))
}

/** 任一文本片段命中红线即 true（空值安全）；数值与无数值方向句分别按适当粒度判断。 */
export function isMacroRedlineText(...parts) {
  return parts.some((p) => String(p ?? '').split(/[。！？；\n]+/).some((segment) => (
    segment.trim() && macroSegmentHasRedline(segment)
  )))
}

/** 宏观事件的单一可见性谓词：旧写侧标记与当前文本闸都必须放行。 */
export function isVisibleMacroEvent(ev) {
  const hidden = ev?.macro_hidden ?? ev?.macroHidden ?? 0
  return !(hidden === 1 || hidden === true) && !isMacroRedlineText(ev?.title, ev?.summary)
}

/** 宏观预测的单一可见性谓词；resolution_source 与写侧硬闸同样参与检查。 */
export function isVisibleMacroForecast(f) {
  return !isMacroRedlineText(f?.title, f?.rationale, f?.resolutionSource ?? f?.resolution_source)
}

export function visibleEventPredicate(ev) {
  return !isMacro() || isVisibleMacroEvent(ev)
}

export function visibleForecastPredicate(f) {
  return !isMacro() || isVisibleMacroForecast(f)
}

// 拒收只报计数与阶段，不把标题、正文或来源正文写进健康面。
const macroGateStartedAt = new Date().toISOString()
const macroGateRejected = Object.create(null)
export function recordMacroGateRejection(stage, count = 1) {
  const key = String(stage ?? 'unknown').slice(0, 60) || 'unknown'
  const n = Math.max(0, Math.floor(Number(count) || 0))
  macroGateRejected[key] = (macroGateRejected[key] ?? 0) + n
}
export function macroGateStatus() {
  const byStage = Object.fromEntries(Object.entries(macroGateRejected).sort(([a], [b]) => a.localeCompare(b)))
  return {
    since: macroGateStartedAt,
    rejectedTotal: Object.values(byStage).reduce((a, n) => a + n, 0),
    rejectedByStage: byStage,
  }
}


export function isMacro() {
  return PRODUCT_MODE === 'macro'
}

export function isFull() {
  return PRODUCT_MODE === 'full'
}

/**
 * 是否为隐藏 story（宏观形态下不该出现在任何读面）。
 * 口径：8 个下线 IDX + 全部个股虚拟 story（`stock-*`，软下线个股）。
 * `full` 模式调用方应自行跳过本判断（本函数只回答"是不是"，不读模式）。
 */
export function isHiddenStoryId(id) {
  const s = String(id ?? '').trim()
  if (!s) return false
  if (HIDDEN_STORY_ID_SET.has(s)) return true
  return s.startsWith('stock-')
}

/** health / meta 用：一眼看清当前模式与隐藏清单（不含任何密钥/路径）。 */
export function productModeInfo() {
  return {
    mode: PRODUCT_MODE,
    macro: isMacro(),
    hiddenStoryIds: [...HIDDEN_STORY_IDS],
    hiddenStockStories: true,
    contentGate: macroGateStatus(),
  }
}
