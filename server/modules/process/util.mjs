// 无状态纯工具函数（从 index.mjs 抽出）。不依赖任何模块级可变状态，可被任意层 import。

import { normalizeAction } from '../present/actions.mjs'
import { COMMODITY_ENTITY_TERMS, normalizeEntity } from './ticker-entities.mjs'
// 内部 ID 文本清洗单一真源（server + 共用，见该文件头注释）。
import { stripInternalIdText } from '../../shared/internal-id-text.mjs'

// 实体 started_at 统一 clamp 下限（b1+a'' 治本）：上市日缺失或
// 早于（含等于）该日期 → 填 ENTITY_STARTED_AT_CLAMP（EODHD /news 可回溯下限，与
// limits.eodhd.newsEarliestDate 同源同值）；否则用归一化真实上市日。
// 引用方：access.mjs（b1 INSERT 默认 + a'' 读路径兜底）、index.mjs add-stock、
// scripts/backfill-entity-start-dates.mjs（同口径）。
export const ENTITY_STARTED_AT_CLAMP = '2021-01-01'
export function clampStartDate(raw) {
  const s = String(raw ?? '').replace(/\//g, '-').trim()
  let d = null
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) d = s
  else if (/^\d{8}$/.test(s)) d = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
  if (!d || d <= ENTITY_STARTED_AT_CLAMP) return ENTITY_STARTED_AT_CLAMP
  return d
}

export function compactText(...parts) {
  const out = parts.filter(Boolean).map((s) => String(s).replace(/\s+/g, ' ').trim()).filter(Boolean).join(' · ')
  return out.length > 320 ? `${out.slice(0, 317)}...` : out
}

// ── 地理坐标校验 ──────────────────────────────────────────────────────────
// 坐标是 LLM 猜的，且历史上有三类假坐标（数据审计发现）：
//   1. Null Island：抽象地名（全球/未知）被强配 lat=0, lon=0（几内亚湾外海）
//   2. Global 兜底：materialize.mjs 曾用 {lat:20, lon:0, place:'Global'} 作无坐标兜底
//   3. 抽象地名质心：place 是「欧洲/亚洲/中东」等大范围词时，LLM 猜的质心（欧洲→50,10）
// 这些假坐标会在地图上钉出「非洲海岸/大西洋神秘事件」，判为无坐标进「未定位」更诚实。
const ABSTRACT_PLACES = /^(全球|世界|国际|未知|新兴市场|欧洲|亚洲|非洲|美洲|北美|南美|大洋洲|中东|东南亚|东亚|南亚|拉丁美洲|亚太|全球市场|国际市场)$/

export function isValidCoord(lat, lon, place) {
  if (lat == null || lon == null) return false
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false
  if (lat === 0 && lon === 0) return false // Null Island
  if (lat === 20 && lon === 0) return false // materialize Global 兜底
  if (typeof place === 'string') {
    const p = place.trim()
    if (p && ABSTRACT_PLACES.test(p)) return false // 抽象地名，坐标是猜的质心
  }
  return true
}

// ── 地名精度分层（地图「只打可信坐标」的地基）──────────────────────────
// 精度从隐式噪声提升为坐标第一公民属性：同一「美国」被 LLM 钉在 3 个不同城市（地理中心/
// 华盛顿/丹佛），不打分层就会把国家级事件当成「发生在堪萨斯玉米地」。五级：
//   T0 点精确（设施/矿区/机场，<10km）
//   T1 城市（10-50km）
//   T2 州省（50-300km）
//   T3 国家（>300km 且质心不稳定 → 不打点，改国家着色/进区域列表）
//   T4 大洲/海域/无坐标（不可定义 → 进区域级/未定位列表）
// 文本后缀启发式是回退（Nominatim boundingbox 是未来真源）；纯国家名集合硬编码更稳。
const COUNTRY_SET = new Set([
  '美国', '英国', '中国', '澳大利亚', '法国', '德国', '日本', '韩国', '印度', '加拿大', '巴西', '俄罗斯',
  '西班牙', '意大利', '荷兰', '瑞士', '瑞典', '挪威', '芬兰', '丹麦', '葡萄牙', '希腊', '土耳其', '墨西哥',
  '阿根廷', '智利', '秘鲁', '哥伦比亚', '南非', '埃及', '沙特', '伊朗', '伊拉克', '印尼', '马来西亚',
  '新加坡', '泰国', '越南', '菲律宾', '乌克兰', '波兰', '奥地利', '比利时', '爱尔兰', '新西兰', '巴基斯坦',
  '孟加拉国', '尼日利亚', '肯尼亚', '埃塞俄比亚', '坦桑尼亚', '安哥拉', '赞比亚', '刚果', '加纳', '摩洛哥',
  '阿尔及利亚', '委内瑞拉', '古巴', '哈萨克斯坦', '乌兹别克斯坦', '蒙古', '以色列', '阿联酋', '卡塔尔', '科威特',
  '阿曼', '约旦', '黎巴嫩', '叙利亚', '也门', '苏丹', '利比亚', '突尼斯', '朝鲜', '缅甸', '柬埔寨', '老挝',
])

// 设施后缀 → （点精确）。注意「港」单独排除香港/连云港等地名（那是城市不是港口）。
const FACILITY_SUFFIX = /(机场|交易所|法院|监狱|大厦|总部|基地|核电站|水坝|油田|气田|炼油厂|冶炼厂|矿|工厂)$/

export function placePrecision(place) {
  if (typeof place !== 'string') return 'T4'
  const p = place.trim()
  if (!p) return 'T4'
  // T4：大洲/抽象词
  if (ABSTRACT_PLACES.test(p)) return 'T4'
  // T4：海域/边境/附近（不可定位的空间描述）
  if (/海域|附近|周边|一带|空域|边境|上空|沿海|群岛$/.test(p)) return 'T4'
  // T3：纯国家名
  if (COUNTRY_SET.has(p)) return 'T3'
  // T0：设施级（点精确）。排除「香港」这类含港字的地名
  if (FACILITY_SUFFIX.test(p) && !/(香港|连云港|防城港|湛江港|张家港|秦皇岛港|贵港|连云)/.test(p)) return 'T0'
  // T2：纯州省（以州/省/共和国/自治区结尾）。「XX州YY市」结尾不是州，是城市级 T1。
  if (/(州|省|共和国|特别行政区|自治区)$/.test(p)) return 'T2'
  // T1：城市及更具体地名（「州+城市」组合实际精度到城市）
  return 'T1'
}

// ── 时间 ──────────────────────────────────────────────────────────────────
export const DAY_MS = 86_400_000
export const fmtDay = (d) => d.toISOString().slice(0, 10) // YYYY-MM-DD

export function eventTime(e) {
  const t = +new Date(e?.date)
  return Number.isFinite(t) ? t : null
}

export function sortedValidEvents(events) {
  return (events ?? [])
    .filter((e) => e?.title && e?.date && eventTime(e) != null)
    .sort((a, b) => eventTime(a) - eventTime(b))
}

export function timelineIntervals(events, fallbackStart, fallbackEnd) {
  const anchors = sortedValidEvents(events)
  const points = [
    { date: new Date(fallbackStart).toISOString(), title: '专题起点' },
    ...anchors,
    { date: new Date(fallbackEnd).toISOString(), title: '当前时间' },
  ]
  const out = []
  for (let i = 0; i < points.length - 1; i++) {
    const start = eventTime(points[i])
    const end = eventTime(points[i + 1])
    if (start == null || end == null || end - start < 2 * DAY_MS) continue
    out.push({ start, end, anchors: [points[i], points[i + 1]] })
  }
  return out
}

// ── 信源 tier（单一来源：materialize.mjs 的信源评分复用本表）───────────────
// 去重保留最高 tier：official > wire > mainstream >
// osint/state_media > rumor。数值即优先级分——去重比较与信源评分同口径，
// 不再依赖「先到先得」。
export const TIER_DEFAULT_SCORE_SERVER = {
  official: 92, wire: 88, mainstream: 78, state_media: 50, osint: 70, rumor: 20,
}

// 未知 tier（存量行只有 sourceIds 且调用方未提供 sourceTiers 映射时）的兜底分：
// 按 mainstream 基准处理——防新事件凭「无信息」随意替换存量行，同时允许
// official/wire 升格替换存量行。
export const TIER_UNKNOWN_SCORE = TIER_DEFAULT_SCORE_SERVER.mainstream

export function tierScoreOfTier(tier) {
  const t = typeof tier === 'string' ? tier.trim().toLowerCase() : ''
  return TIER_DEFAULT_SCORE_SERVER[t] ?? null
}

// 事件级 tier 得分：取 sources 里最高的 tier 分；无 sources 时经 opts.sourceTiers
// （sourceId → tier 映射，调用方从 sources 注册表构建）解析 sourceIds；
// 仍无信息 → TIER_UNKNOWN_SCORE。
export function eventTierScore(ev, opts) {
  let best = -1
  for (const s of Array.isArray(ev?.sources) ? ev.sources : []) {
    const sc = tierScoreOfTier(s?.tier)
    if (sc != null && sc > best) best = sc
  }
  if (best < 0 && Array.isArray(ev?.sourceIds) && opts?.sourceTiers) {
    for (const id of ev.sourceIds) {
      const sc = tierScoreOfTier(opts.sourceTiers.get(id))
      if (sc != null && sc > best) best = sc
    }
  }
  return best >= 0 ? best : TIER_UNKNOWN_SCORE
}

// 同事件两副本谁保留：>0 保留 a（tier 更高；同 tier 日期更新）；≤0 保留 b。
// 两者皆不可比（无日期）时返回 0 → 维持旧行为（旧行保留、新副本并入）。
export function compareEventPreference(a, b, opts) {
  const ta = eventTierScore(a, opts)
  const tb = eventTierScore(b, opts)
  if (ta !== tb) return ta - tb
  const da = eventTime(a)
  const db = eventTime(b)
  if (da != null && db != null && da !== db) return da - db
  return 0
}

// 交易所/监管公告文章（ASX/cninfo/东财公告/HKEX/NSE/SEC EDGAR）——官方一手来源。
// 分层回填 L1 采样免采样直进（信源优先级）；fillSourceUrls
// 以公告文章为证据锚的事件信源升格 official。判定双通道：source 后缀（检索层
// 统一标注）优先，domain 兜底（SEC EDGAR 等无 source 字段的老形状）。
const ANNOUNCEMENT_DOMAIN_RE = /asx announcements|cninfo|巨潮|hkex|披露易|nse corporate announcements|sec edgar|东方财富公告/i
export function isAnnouncementArticle(a) {
  const src = String(a?.source ?? '').trim().toLowerCase()
  if (src.endsWith('-announcements') || src === 'sec-edgar') return true
  return ANNOUNCEMENT_DOMAIN_RE.test(String(a?.domain ?? ''))
}

// ── 图片 URL 判定（纯函数） ───────────────────────────────────────────────
export function usableImage(url) {
  if (!url || typeof url !== 'string') return null
  const u = url.trim()
  // HTTPS pages cannot display http images reliably; fetchReadable often finds
  // the canonical https og:image from the article page instead.
  if (!/^https:\/\//i.test(u)) return null
  if (isGoogleHostedImage(u)) return null
  if (/^https?:\/\/[^/]+\/.*https?:\/\//i.test(u)) return null
  if (/\b(apple-touch-icon|sprite|placeholder|blank)\b/i.test(u)) return null
  if (/(^|[/?&._-])favicon\d*([/?&._-]|$)/i.test(u)) return null
  if (/(^|[/?&._-])logo([/?&._-]|$)/i.test(u)) return null
  if (/(^|[/?&._-])share\.(png|jpe?g|webp)([?&]|$)/i.test(u)) return null
  if (/(^|[/?&._-])(img-default|default-rfi)([/?&._-]|$)/i.test(u)) return null
  if (/defaultPromoCrop/i.test(u)) return null
  if (/(?:resize,w_|[?&](?:w|width)=)([12]\d{2})(?:\D|$)/i.test(u)) return null
  return u
}

// 广告/自媒体图片域（封面选择要跳过，但事件时间线原图保留）：
// itc.cn = 搜狐图片 CDN（媒体号/公众号广告图源头，虽也存真实新闻图，但作封面宁缺毋滥）；
// mmbiz.qpic.cn / mp.weixin.qq.com = 微信；sogoucdn = 搜狗。封面是门面，广告图代价 > 少一张图。
const AD_IMAGE_HOSTS = ['itc.cn', 'mmbiz.qpic.cn', 'mp.weixin.qq.com', 'sogoucdn.com']

export function isAdImageHost(url) {
  if (!url || typeof url !== 'string') return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return AD_IMAGE_HOSTS.some((h) => host === h || host.endsWith('.' + h))
  } catch {
    return AD_IMAGE_HOSTS.some((h) => String(url).toLowerCase().includes(h))
  }
}

// 封面图选择（前后端同口径）：日期倒序里跳过广告域，优先 major 主干事件图；
// 全跳过则退回任意 usableImage（此时没得选，宁有图不空窗）。
export function preferredStoryImage(events, fallbackUrl) {
  const list = [...(events ?? [])].sort((a, b) => +new Date(b.date) - +new Date(a.date))
  const major = list.find((e) => e.major && e.imageUrl && !isAdImageHost(e.imageUrl))
  const any = list.find((e) => e.imageUrl && !isAdImageHost(e.imageUrl))
  return major?.imageUrl ?? any?.imageUrl ?? fallbackUrl ?? null
}

export function isGoogleHostedImage(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase()
    return host === 'googleusercontent.com' ||
      host.endsWith('.googleusercontent.com') ||
      host === 'gstatic.com' ||
      host.endsWith('.gstatic.com') ||
      host === 'google.com' ||
      host.endsWith('.google.com')
  } catch {
    return /(^|\/\/|\.)(googleusercontent|gstatic|google)\.com/i.test(String(url))
  }
}

// ── 事件去重（标题 bigram Jaccard + 信号词，与前端同口径） ────────────────
export function normTitle(t) {
  return String(t ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function bigramsOf(s) {
  const out = new Set()
  if (s.length === 1) out.add(s)
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
  return out
}

export function titleSimScore(a, b) {
  const na = normTitle(a)
  const nb = normTitle(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if ((na.length >= 8 && nb.includes(na)) || (nb.length >= 8 && na.includes(nb))) return 0.9
  const A = bigramsOf(na)
  const B = bigramsOf(nb)
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  const union = A.size + B.size - inter
  return union > 0 ? inter / union : 0
}

// ── 去重增强规则 A：标题级共享精确数字指纹 ────────────────────────────────
// 金额是唯一共性的改写（「…向Niron磁业提供1.5亿美元」vs「Niron Magnetics获…1.5亿美元」）
// bigram Jaccard 只有 0.295 会漏。规则 A 从原始 title 提取精确数字（normTitle 会剥
// 小数点，故不走 normTitle），配合「共享非数字 token」双重条件压误杀。是 isDupEvent
// 里新增的 OR 分支，现有 5 个判定全部保留（加法不替换）。前端 mockData.ts 同口径。

// 数量/货币单位。顺序敏感：万亿/亿/万必须按此顺序（「1.5万亿」不能被截成「1.5万」）；
// % 只参与「小数+单位」模式（整十百分比如 80%/50% 因无小数点天然不入）。
const NUMBER_UNITS = [
  '万亿', '亿', '万',
  '美元', '韩元', '日元', '欧元', '英镑', '港元', '港币', '人民币', '台币', '新台币',
  '澳元', '加元', '纽元', '新加坡元', '卢布', '卢比', '泰铢', '印尼盾', '越南盾',
  '比索', '菲律宾比索', '里亚尔', '迪拉姆', '瑞郎', '克朗', '林吉特', '雷亚尔', '兰特', '%',
]
const NUMBER_UNIT_ALT = NUMBER_UNITS.join('|')
const CURRENCY_UNIT_ALT = NUMBER_UNITS.filter((u) => u !== '%').join('|')

export function extractNumberTokens(title) {
  const s = String(title ?? '')
  const out = new Set()
  // ① 小数 + 单位（亿/万/美元/%/万亿/韩元…），保留小数点
  for (const m of s.matchAll(new RegExp(`\\d+\\.\\d+\\s*(?:${NUMBER_UNIT_ALT})`, 'gu'))) {
    out.add(m[0].replace(/\s+/g, ''))
  }
  // ② $数字（million/billion 简写或全拼）
  for (const m of s.matchAll(/\$\s*\d+(?:\.\d+)?\s*(?:million|billion|mn?|bn?)?/giu)) {
    out.add(normMoneyToken(m[0]))
  }
  // ③ 整数金额 ≥1000 + 货币单位（不带单位的小整数不入；% 非货币不入）
  for (const m of s.matchAll(new RegExp(`\\d{4,}\\s*(?:${CURRENCY_UNIT_ALT})`, 'gu'))) {
    out.add(m[0].replace(/\s+/g, ''))
  }
  return out
}

function normMoneyToken(tok) {
  const t = String(tok).toLowerCase().replace(/\s+/g, '')
  const num = (t.match(/\d+(?:\.\d+)?/) ?? [''])[0]
  const rest = t.replace(/^\$/, '').slice(num.length)
  let mag = ''
  if (/^(million|m)/.test(rest)) mag = 'm'
  else if (/^(billion|b)/.test(rest)) mag = 'b'
  return `$${num}${mag}`
}

export function sharedSpecificNumber(a, b) {
  const A = extractNumberTokens(a)
  if (A.size === 0) return false
  const B = extractNumberTokens(b)
  for (const t of A) if (B.has(t)) return true
  return false
}

// 中文新闻停用词（函数词 + 高频黏连动词）：拆分后剩下的 ≥4 字片段近似实体短语。
const CHINESE_STOP_WORDS = [
  '提供', '承诺', '宣布', '表示', '声称', '透露', '报道', '消息', '据悉', '称',
  '获得', '获取', '获批', '批准', '通过', '达成', '签署', '签约', '投资', '收购',
  '并购', '融资', '增持', '减持', '发布', '推出', '上线', '召开', '计划', '拟向',
  '有意', '有望', '预计', '预期', '有条件', '无条件', '以及', '并于', '用于',
  '这一', '这项', '的', '了', '和', '与', '及', '向', '为', '在', '是', '有',
  '对', '被', '从', '到', '而', '但', '或', '获', '将', '将于', '将向', '据', '拟', '该',
].sort((x, y) => y.length - x.length)

// 英文停用词（函数词 + 高频新闻动词/量词）：规则 A 的「共享非数字 token」必须锚定到实体词，
// the/and/for/posts/billion 这类泛词不能当锚点，否则「Apple posts $2 billion profit」vs
// 「Meta posts $2 billion loss」仅共享 $2b + posts/billion 就被误判 dup。中文侧已由
// CHINESE_STOP_WORDS 处理（拆词后取 ≥4 字片段）；英文侧在此过滤 [a-z]{3,} 的泛词。
const ENGLISH_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'over', 'after',
  'before', 'under', 'about', 'between', 'against', 'during', 'through', 'while',
  'will', 'would', 'could', 'should', 'might', 'must', 'shall', 'may', 'can',
  'are', 'was', 'were', 'has', 'have', 'had', 'does', 'did', 'doing', 'been',
  'not', 'but', 'its', 'their', 'they', 'them', 'his', 'her', 'you', 'your',
  'what', 'which', 'who', 'whom', 'where', 'when', 'why', 'how',
  'all', 'any', 'both', 'each', 'few', 'most', 'other', 'some', 'such', 'only',
  'own', 'same', 'too', 'very', 'more', 'than', 'then', 'now', 'here', 'there',
  'also', 'just', 'out', 'off', 'per', 'via', 'our', 'once',
  'say', 'says', 'said', 'saying', 'report', 'reports', 'reported', 'reportedly',
  'post', 'posts', 'posted', 'announce', 'announces', 'announced', 'unveil',
  'unveils', 'unveiled', 'launch', 'launches', 'launched', 'plan', 'plans',
  'planned', 'set', 'sets', 'get', 'gets', 'take', 'takes', 'make', 'makes',
  'made', 'sign', 'signs', 'signed', 'reach', 'reaches', 'reached', 'agree',
  'agrees', 'agreed', 'seek', 'seeks', 'sought', 'aim', 'aims', 'aimed',
  'expect', 'expects', 'expected', 'add', 'adds', 'added', 'new', 'hit',
  'hits', 'rise', 'rises', 'rose', 'fall', 'falls', 'fell', 'gain', 'gains',
  'gained', 'drop', 'drops', 'dropped', 'cut', 'cuts',
  'million', 'billion', 'trillion', 'percent',
])

function romanTokens(title) {
  const out = new Set()
  for (const w of String(title).toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    if (!ENGLISH_STOP_WORDS.has(w)) out.add(w)
  }
  return out
}

function chineseLongTokens(title) {
  const runs = String(title).match(/\p{Script=Han}+/gu) ?? []
  const out = new Set()
  for (const run of runs) {
    let seg = run
    for (const sw of CHINESE_STOP_WORDS) seg = seg.split(sw).join('')
    for (const piece of seg.split('')) {
      if (piece.length >= 4) out.add(piece)
    }
  }
  return out
}

export function shareNonTrivialToken(a, b) {
  const ra = romanTokens(a)
  const rb = romanTokens(b)
  for (const w of ra) if (rb.has(w)) return true
  const ca = chineseLongTokens(a)
  const cb = chineseLongTokens(b)
  for (const w of ca) if (cb.has(w)) return true
  return false
}

export const EVENT_SIGNAL_TERMS = [
  'omnipod', 'insulet', '和淳', 'hechun', 'dexcom', 'abbott', 'medtronic', 'tandem', 'cgm', 'fda', 'nmpa',
  'maude', 'recall', 'clearance', 'approval', '510k', 'pma', 'udi', 'death', 'died',
  'nearly died', 'near death', 'hospital', 'lawsuit', 'warning', 'adverse', 'malfunction',
  '召回', '获批', '批准', '许可', '备案', '注册', '不良事件', '故障', '死亡', '险丧命',
  '差点丧命', '几乎死亡', '住院', '警告', '诉讼', '风险', '澳媒', '胰岛素泵', '血糖',
]

export function eventSignalSet(ev) {
  const raw = `${ev?.title ?? ''} ${ev?.summary ?? ''}`
  const text = raw.toLowerCase()
  const out = new Set()
  for (const term of EVENT_SIGNAL_TERMS) {
    if (text.includes(term)) out.add(term)
  }
  const caps = raw.match(/\b[A-Z0-9][A-Z0-9-]{2,}\b/g) ?? []
  for (const c of caps.slice(0, 12)) out.add(c.toLowerCase())
  return out
}

export function overlapCount(a, b) {
  let n = 0
  for (const x of a) if (b.has(x)) n++
  return n
}

export function isDupEvent(ev, others) {
  return findDupIn(ev, others) != null
}

// ── 多维事件指纹（去重升级）──
// 自动档三组合 C1a/C1b/（+C6 dormant 安全网）作为 findDupIn 的新 OR 分支，加法不替换
// 现有 K/A/J1/J2/J3// 判据全保留。实测校准：本地 2805 事件快照 121,116 配对中自动档
// 9/9 人工核对全对零误杀。
// 实体来源：tickers（ev.tickers = 公司型实体链接）+ commodityRefs（商品 SPOT-* ref——
// 由调用方经 opts.scopeCommodityRefs 传入，商品专题页 sweep 的域身份）。绝不从标题猜
// 商品（防「lithium battery fire」类误挂），标题-only 事件（materialize 提案去重）不触发。

// 自动档开关：C6 实为 dormant 安全网（实测 0 命中，误杀风险高于 C1/C3），
// 默认不启用——需要时把 '' 加回本集合即可。
const FINGERPRINT_TIERS = new Set(['C1a', 'C1b', 'C3'])

// 数量 token 扩展（规则 A 的 extractNumberTokens 保持原样不动，指纹另走此路）
const FINGERPRINT_QUANT_RE = /(\d+(?:\.\d+)?\s*(?:%|％|倍|点|吨|万股?|亿股|批|件|台|架|艘|家|人|个|起|次|户|gb|gbps|gb\/s|nm|kwh|兆瓦))/giu
// 量级/单位后缀（强数值 = C1b 自动档；裸价格/小百分比 = 审阅档，不进生产）。
// 注意 extractNumberTokens 的货币 token 是「主体+单位」截断形态（15万元→15万、8000亿元→8000亿）。
const FINGERPRINT_MAG_RE = /(?:万亿|亿|万|股|美元|港元|港币|人民币|欧元|英镑|韩元|日元|澳元|加元|元|million|billion|trillion|\bm\b|\bb\b)$/i

export function fpNumberTokens(title) {
  const out = new Set(extractNumberTokens(title))
  for (const m of String(title ?? '').matchAll(FINGERPRINT_QUANT_RE)) {
    out.add(m[0].replace(/\s+/g, '').toLowerCase())
  }
  return out
}

// 数值指纹：$ 前缀剥离（否则 $-money token 静默丢失——Apple/MP $500m 实测漏过）、
// 小整数百分比剔除（1%/9.7% 行情模板跨公司撞车，v1 实测两个误杀源）、纯小整数无单位剔除。
// strong = 量级单位或数值 ≥1000（自动档可用）；weak = 裸价格/大百分比（只入审阅档）。
function fpNumberFingerprint(title) {
  const strong = new Set()
  const weak = new Set()
  for (const t of fpNumberTokens(title)) {
    const s = String(t).replace(/^\$/, '')
    const m = s.match(/^(\d+(?:\.\d+)?)(.*)$/)
    if (!m) continue
    const num = Number(m[1])
    const unit = m[2]
    if (!unit && num < 100) continue
    if ((unit === '%' || unit === '％') && num < 10) continue
    if (FINGERPRINT_MAG_RE.test(unit) || num >= 1000) strong.add(m[1])
    else weak.add(m[1])
  }
  return { strong, weak }
}

// 泛化内容 token（行情/宏观措辞）：C3 内容维剔除（v1 实测该族词是商品页误杀主源）
const FINGERPRINT_GENERIC_CN = /股价|上涨|大涨|下跌|大跌|走强|走高|回升|反弹|收涨|收跌|涨幅|跌幅|涨跌|行情|市值|资金|流出|流入|风险偏好|情绪|乐观|信心|提振|普涨|领涨|板块|市场|指数|股市|大盘|交易|成交|主力|北向|南向|净买|净卖|涨超|跌超|跌宕|波动|震荡|牛市|熊市|回调|冲高|回落|异动|停牌|复牌|涨停|跌停|出口管制|供应链|中美|关税|贸易战|贸易|制裁|禁令|产量|需求|供给|库存|产能|开工|复产|停产|新能源|电动车|电池|储能|材料|矿产|矿业|矿山|开采|勘探|品位|储量|资源|项目|公司|集团|公告|同意|批准|计划|预期|预计|有望|或将|可能|展望|前景|布局|扩产|扩链|签约|合作|合资|收购|并购|出售|增资|融资|股权|股份|股票|债券|基金|期货|现货|走势|表现|影响|波及|传导|利好|利空|受益|承压|挑战|风险|机遇|危机|升级|缓解|加剧|持续|推进|进展|动态|情况|事件|消息|报告|分析|观点|评论|预测|预判|展望/

// 英文行情模板词（在 ENGLISH_STOP_WORDS 之外追加；不改共享集合——规则 A 的
// shareNonTrivialToken 行为必须保持原样）。"Trading X% Higher - Still a Buy?" 族。
const FINGERPRINT_EN_STOP = new Set([
  ...ENGLISH_STOP_WORDS,
  'shares', 'trading', 'higher', 'lower', 'buy', 'whats', 'next', 'stocks', 'stock',
  'insider', 'insiders', 'holdings', 'corp', 'inc', 'ltd', 'group', 'quarterly',
  'fiscal', 'estimates', 'estimate', 'analysts', 'analyst', 'earnings', 'price',
  'prices', 'market', 'markets', 'week', 'weeks', 'month', 'months', 'amid',
  'despite', 'review', 'reviews', 'first', 'second', 'third', 'fourth',
  'surge', 'surges', 'surged', 'plunge', 'plunges', 'plunged', 'spike', 'spikes',
  'spiked', 'rally', 'rallies', 'rallied', 'extend', 'extends', 'extended',
  'holds', 'held', 'firm', 'support', 'fresh', 'fades', 'fading', 'tops', 'topping',
  'edge', 'edges', 'boost', 'boosts', 'boosted', 'buoy', 'buoys', 'slump', 'slumps',
  'slumped', 'soar', 'soars', 'soared', 'climb', 'climbs', 'climbed', 'ease',
  'eases', 'eased', 'dive', 'dives', 'advance', 'advances', 'retreat', 'retreats',
])

// 商品主题词（COMMODITY_ENTITY_TERMS 全体成员词）：内容 token 若命中即剔除——
// 「同商品 + 同商品词」不算内容重叠（每个商品页事件都含），v2 实测 1652→123 误杀主源。
const COMMODITY_MEMBER_WORDS = new Set()
for (const terms of Object.values(COMMODITY_ENTITY_TERMS)) {
  for (const term of terms) {
    for (const w of String(term).toLowerCase().split(/[\s-]+/)) if (w) COMMODITY_MEMBER_WORDS.add(w)
  }
}

function fpRomanTokens(title) {
  const out = new Set()
  for (const w of String(title).toLowerCase().match(/[a-z0-9][a-z0-9.]{2,}/g) ?? []) {
    if (FINGERPRINT_EN_STOP.has(w)) continue
    if (COMMODITY_MEMBER_WORDS.has(w)) continue
    out.add(w)
  }
  return out
}

function fpChineseTokens(title) {
  const out = new Set()
  for (const c of chineseLongTokens(title)) {
    if (FINGERPRINT_GENERIC_CN.test(c)) continue
    let hitCommodity = false
    for (const m of COMMODITY_MEMBER_WORDS) {
      if (/\p{Script=Han}/u.test(m) && m.length >= 2 && c.includes(m)) { hitCommodity = true; break }
    }
    if (hitCommodity) continue
    out.add(c)
  }
  return out
}

// 事件自身实体名（ticker/公司名）：内容 token 若包含实体名即剔除——否则「金力永磁」
// 公司名 token + ticker 共享会把同公司同日两条不同公告误杀（v2 实测已发生，v3 拦下）。
function fpNamesOf(ev) {
  const out = new Set()
  for (const t of ev?.tickers ?? []) out.add(String(t).toLowerCase())
  for (const c of ev?.companies ?? []) if (c?.name) out.add(String(c.name).toLowerCase())
  return out
}

// 内容 token（三重过滤：实体名 / 商品主题词 / 泛词正则 + 动态域内 IDF）。
// opts.tokenDf = 域内 token 文档频率（Map token→count，调用方一次性算好）；
// 无 opts.tokenDf 时不做 IDF 过滤（零成本路径）。
function fpContentTokens(ev, opts) {
  const names = fpNamesOf(ev)
  const out = new Set()
  const dfTotal = opts?.tokenDfTotal ?? 0
  for (const t of [...fpRomanTokens(ev?.title), ...fpChineseTokens(ev?.title)]) {
    if (t.length >= 3 && [...names].some((n) => n && t.includes(n))) continue
    if (dfTotal > 0 && ((opts?.tokenDf?.get(t) ?? 0) / dfTotal) >= 0.3) continue
    out.add(t)
  }
  return out
}

// 包含式内容交集：token 相等或一方包含另一方（中文分词边界漂移——「月交付数据」⊂
// 「月交付数据强劲」必须算共享，纯精确匹配会漏掉 ground truth 交付对）。
function fpContentInter(a, b) {
  const out = []
  for (const x of a) {
    for (const y of b) {
      if (x === y || (x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x)))) out.push(x)
    }
  }
  return out
}

// 从实体链接构建指纹域（缓存 key = 事件对象引用）。
const fpCache = new WeakMap()
function fingerprintOf(ev, opts) {
  let fp = fpCache.get(ev)
  if (!fp) {
    fp = {
      tickers: new Set((ev?.tickers ?? []).map((t) => String(t).toUpperCase())),
      commodityRefs: new Set((ev?.commodityRefs ?? []).map((r) => String(r).toUpperCase())),
    }
    fpCache.set(ev, fp)
  }
  // 域级商品 ref（商品专题页 sweep）：opts.scopeCommodityRefs 对双方事件都成立
  const commRefs = opts?.scopeCommodityRefs?.length ? new Set([...fp.commodityRefs, ...opts.scopeCommodityRefs.map((r) => String(r).toUpperCase())]) : fp.commodityRefs
  return {
    ...fp,
    commodityRefs: commRefs,
    numbers: fpNumberFingerprint(ev?.title),
    content: fpContentTokens(ev, opts),
  }
}

// 单对指纹判定：返回 tier（C1a/C1b/C3/C6）或 null。
export function fingerprintTierOf(a, b, opts) {
  const ta = +new Date(a?.date)
  const tb = +new Date(b?.date)
  const days = Number.isFinite(ta) && Number.isFinite(tb) ? Math.abs(ta - tb) / DAY_MS : Infinity
  const fa = fingerprintOf(a, opts)
  const fb = fingerprintOf(b, opts)
  const sharedTkr = overlapCount(fa.tickers, fb.tickers)
  if (sharedTkr === 0 && fa.commodityRefs.size === 0) return null // 无任何实体信号：指纹组合不触发
  const sharedStrong = overlapCount(fa.numbers.strong, fb.numbers.strong)
  const sharedComm = overlapCount(fa.commodityRefs, fb.commodityRefs)
  // C1a 公司+数值 ≤3d：同公司同数值（金额/量级），高特异（实测 2/2 全对）
  if (FINGERPRINT_TIERS.has('C1a') && sharedTkr >= 1 && sharedStrong >= 1 && days <= 3) return 'C1a'
  // C1b 商品+量级数值 ≤2d：同商品页同数值（15万元/12000美元/2600%），6/6 全对；
  // 裸价格/小百分比（weak）不进自动档（EIA 87美元 vs 布伦特87美元实测误杀）
  if (FINGERPRINT_TIERS.has('C1b') && sharedComm >= 1 && sharedStrong >= 1 && days <= 2) return 'C1b'
  // C3 双公司+内容 ≤1d：两只股票同日共现 + 共享内容 token（ground truth 交付对）
  if (FINGERPRINT_TIERS.has('C3') && sharedTkr >= 2 && fpContentInter(fa.content, fb.content).length >= 1 && days <= 1) return 'C3'
  // C6 公司+内容3 ≤3d：dormant 安全网（默认不启用，实测 0 命中）
  if (FINGERPRINT_TIERS.has('C6') && sharedTkr >= 1 && fpContentInter(fa.content, fb.content).length >= 3 && days <= 3) return 'C6'
  return null
}

// 域内 token 文档频率（内容维 IDF 用，一次性算好供成对判定共享）。
export function buildFingerprintTokenDf(pool) {
  const df = new Map()
  for (const ev of pool ?? []) {
    for (const t of new Set([...fpRomanTokens(ev?.title), ...fpChineseTokens(ev?.title)])) {
      df.set(t, (df.get(t) ?? 0) + 1)
    }
  }
  return df
}

// 指纹组合的去重扫描（isDupByKeywords 同款 API，前端/脚本复用）。
export function isDupByFingerprint(ev, others, opts) {
  const t1 = +new Date(ev?.date)
  if (!Number.isFinite(t1)) return false
  const pool = opts?.tokenDfPool ?? others
  const fpOpts = opts?.tokenDf ? opts : { ...(opts ?? {}), tokenDf: buildFingerprintTokenDf(pool), tokenDfTotal: pool?.length ?? 0 }
  for (const o of others ?? []) {
    if (!o?.title || !o?.date) continue
    if (fingerprintTierOf(ev, o, fpOpts)) return true
  }
  return false
}

// 在 others 中找 ev 命中的重复（判据与 isDupEvent 完全同源逐条相同），无命中返回 null。
// B 治本：去重命中后需要知道「命中了哪条旧行」，才能把新副本的
// tickers/companies 并入旧行而非整体丢弃（旧行因此补回新副本携带的实体链接）。
// opts（可选）：{ scopeCommodityRefs, tokenDf, tokenDfTotal, tokenDfPool }（指纹组合用）。
export function findDupIn(ev, others, opts) {
  const aKw = kwNormalized(ev)
  const aSignals = eventSignalSet(ev)
  const t1 = +new Date(ev.date)
  const pool = opts?.tokenDfPool ?? others
  const fpOpts = opts?.tokenDf
    ? opts
    : { ...(opts ?? {}), tokenDf: buildFingerprintTokenDf(pool), tokenDfTotal: pool?.length ?? 0 }
  for (const o of others) {
    if (!o?.title || !o?.date) continue
    if (pairDupRule(aKw, aSignals, ev, o, t1, fpOpts)) return o
  }
  return null
}

// 单对判定（与 findDupIn 逐条同源，规则顺序一致）：返回命中规则标签或 null。
// 脚本/前端/测试的 pairwise 入口（实体域聚类的 union-find 用）。
export function eventPairDup(a, b, opts) {
  if (!a?.title || !a?.date || !b?.title || !b?.date) return null
  return pairDupRule(kwNormalized(a), eventSignalSet(a), a, b, +new Date(a.date), opts)
}

function pairDupRule(aKw, aSignals, a, b, t1, opts) {
  const t2 = +new Date(b.date)
  const days = Number.isFinite(t1) && Number.isFinite(t2) ? Math.abs(t1 - t2) / DAY_MS : Infinity
  // 规则 K：结构化关键词四档判据（实体/金额/动作/国家锚定，绝不只靠 action/country/
  // amount/tag/ticker 单独触发——标题 Jaccard 仍保留回退）。
  // opts.skipRules（审计用，如存量清理脚本跳过 K）：规则级排除，命中仍继续尝试后续规则。
  if (!opts?.skipRules?.has('K') && kwPairDup(aKw, b, t1)) return 'K'
  // 规则 F（D 路新增，加法不替换）：多维指纹自动档 C1a/C1b/（+C6 dormant）
  const tier = fingerprintTierOf(a, b, opts)
  if (tier) return `F-${tier}`
  // 规则 A：标题级共享精确数字 + 同日 + 共享非数字 token
  if (!opts?.skipRules?.has('A') && sharedSpecificNumber(a.title, b.title) && days <= 1 && shareNonTrivialToken(a.title, b.title)) return 'A'
  const evText = `${a.title ?? ''} ${a.summary ?? ''}`
  const score = titleSimScore(a.title, b.title)
  // ★ 收紧型变更（v0.4不变量E「同题不同期不合并」）：
  // J1/J2 此前**无日期闸**——标题相似度 ≥0.48/0.44 即合并，不看相隔多久；月度 FOMC/CPI/LPR、
  // OPEC 例会这类"标题几乎一样、期期不同"的事件会被误合并成一条。
  // 新判据：J1/J2 只在相隔 ≤7 天时成立（J3 保持 ≤3 天不变）；>7 天一律不合并，
  // 持续性议题由 story 层承载（多期事件挂在同一专题下，而不是合成一条）。
  // 边界（诚实记录）：日期不可解析（days=Infinity）时 J1/J2 同样不触发——这是收紧的
  // 预期方向（宁可不合并，不可误合并），不是 bug。
  // 该改动只影响"是否合并"，不删任何行、不改阈值本身；两种产品模式同口径生效
  // （去重是账本可信度问题，不属于形态开关）。
  if (days <= 7 && score >= 0.48) return 'J1'
  const fullScore = titleSimScore(evText, `${b.title ?? ''} ${b.summary ?? ''}`)
  if (days <= 7 && fullScore >= 0.44) return 'J2'
  if (score >= 0.35 && days <= 3) return 'J3'
  const sharedSignals = overlapCount(aSignals, eventSignalSet(b))
  if (sharedSignals >= 2 && fullScore >= 0.22 && days <= 14) return 'S1'
  if (sharedSignals >= 3 && days <= 45) return 'S2'
  return null
}

// ── 去重合并的「来源并集」（v0.4不变量D）──────────────
// 旧行为：去重命中只并 tickers/companies，**sources/URLs 丢弃** → 多源报道退化成单源证据链。
// 新口径：合并时并集 sources（按 url 去重；无 url 时按 name 去重），不丢证据；
// 主源取 tier 最高（official > wire > mainstream > state_media > osint > rumor），
// 同级保持原相对顺序（稳定排序，输出确定性 —— 前端签名/组装哈希依赖这一点）。
// 纯函数、不 mutate 入参；entry 形状兼容两种来源：
//   · LLM 结构化输出：{ name, tier, url }
//   · 组装态回传：    { id, url }（id 由调用方经 registerStateSources 补齐）
export const SOURCE_TIER_RANK = { official: 6, wire: 5, mainstream: 4, state_media: 3, osint: 2, rumor: 1 }

export function mergeSourceLists(into, incoming) {
  const base = Array.isArray(into) ? into : []
  const add = Array.isArray(incoming) ? incoming : []
  if (!add.length) return base
  const keyOf = (s) => {
    const url = String(s?.url ?? '').trim()
    if (url) return `url:${url}`
    const name = String(s?.name ?? '').trim().toLowerCase()
    return name ? `name:${name}` : ''
  }
  const out = base.map((s) => ({ ...s }))
  const index = new Map()
  for (const s of out) { const k = keyOf(s); if (k) index.set(k, s) }
  for (const s of add) {
    if (!s || typeof s !== 'object') continue
    const k = keyOf(s)
    const hit = k ? index.get(k) : null
    if (hit) {
      // 同源补全：已有行缺 url/id/tier 时从新副本补齐（只补不减，绝不覆盖已有非空值）。
      if (!hit.url && s.url) hit.url = s.url
      if (!hit.id && s.id) hit.id = s.id
      if (!hit.name && s.name) hit.name = s.name
      if (!hit.tier && s.tier) hit.tier = s.tier
      continue
    }
    const copy = { ...s }
    out.push(copy)
    if (k) index.set(k, copy)
  }
  // 主源 = tier 最高（稳定：同级按原顺序）。只有真正需要时才排序，且排序不改变集合。
  return out
    .map((s, i) => ({ s, i }))
    .sort((a, b) => ((SOURCE_TIER_RANK[b.s?.tier] ?? 0) - (SOURCE_TIER_RANK[a.s?.tier] ?? 0)) || (a.i - b.i))
    .map((x) => x.s)
}

// ── 输入密度：sourceQuote 留用 + 非货币量化锚（forecast岗）───
// 背景：——
// ① LLM 抽到的 sourceQuote 校验后被 delete，不落库不回流；② 唯一量化槽 keywords.amounts
// 只收货币（17.9% 填充），吨/品位/回收率/比率类锚无槽可放（14.1% 事件含此类数字）。
// 本批把两者落成事件级字段（events.source_quote / events.quantities），供预测注入
// （FORECAST_SOURCE_QUOTE / FORECAST_QUANT_INJECT，默认关）。
// 纪律：解析一律「只降不升」——非法值静默丢弃，绝不编造单位/数值；keywords.amounts
// 原样不动（去重口径不变）。

/** sourceQuote 存库上限（字）。审计建议 ≤120：主时间线每行已有 160 字 summary 截断，
 *  quote 是独立追加段，120 足够容纳一句公告数字句，防 prompt 膨胀。 */
export const SOURCE_QUOTE_MAX_CHARS = 120

/** sourceQuote 归一（空白折叠）+ 截断；空/非字符串 → undefined（调用方 delete 字段）。 */
export function clampSourceQuote(raw, max = SOURCE_QUOTE_MAX_CHARS) {
  if (typeof raw !== 'string') return undefined
  const t = raw.replace(/\s+/g, ' ').trim()
  if (!t) return undefined
  return t.slice(0, Math.max(1, max))
}

/** quantities 单位白名单（单一真源，扩展只改这里）。只收「数值 + 物理/比率/计数单位」
 *  的非货币锚：货币金额仍走 keywords.amounts（去重口径不动），二者互不替代。
 *  变体（吨/年、USD/t 等）在 normalizeUnit 里收敛到规范形；表外单位一律丢弃
 *  （只降不升：宁可少一个锚，也不要让模型自造单位污染注入块）。 */
export const QUANTITY_UNIT_ALLOWLIST = [
  // 质量 / 重量
  '吨', '万吨', '百万吨', '亿吨', '千克', '公斤', '克', '盎司', '磅', '克拉',
  // 单价（金属/矿产品常用口径）
  '美元/吨', '元/吨', '美元/盎司', '元/克', '美元/磅', '元/千克',
  // 能量 / 电力 / 规模
  'GW', 'MW', 'GWh', 'MWh', 'kWh', '亿度',
  // 体积 / 容量
  '桶', '桶/日', '立方米', '万立方米', '升',
  // 产能 / 产量口径
  '吨/日', '万吨/年', '吨/年', '万部', '万台', '万辆', '万架',
  // 比率 / 浓度 / 倍数
  '%', '个百分点', '倍', '比例', 'ppm', 'ppb', 'g/t', '%/吨',
  // 计数 / 其他可核验锚
  '人', '次', '个', '家', '台', '辆', '架', '艘', '只', '项', '平方米', '公里', '海里', '自由度',
]

const QUANTITY_UNIT_SET = new Set(QUANTITY_UNIT_ALLOWLIST)
// 常见变体 → 规范形（大小写/斜杠/中英混写差异，避免因排版差异丢锚）
const QUANTITY_UNIT_ALIASES = new Map([
  ['吨/年', '吨/年'], ['万吨/年', '万吨/年'], ['usd/t', '美元/吨'], ['美元/t', '美元/吨'],
  ['usd/oz', '美元/盎司'], ['美元/oz', '美元/盎司'], ['克/吨', 'g/t'], ['g/t', 'g/t'],
  ['百分比', '%'], ['百分之', '%'], ['百分点', '个百分点'],
])

function normalizeUnit(raw, unitSet = QUANTITY_UNIT_SET) {
  if (typeof raw !== 'string') return null
  const t = raw.replace(/\s+/g, '').trim()
  if (!t || t.length > 12) return null
  const aliased = QUANTITY_UNIT_ALIASES.get(t) ?? QUANTITY_UNIT_ALIASES.get(t.toLowerCase()) ?? t
  return unitSet.has(aliased) ? aliased : null
}

/**
 * quantities 归一化（LLM 输出 → 落库/注入用的干净数组）。规则：
 *  - 输入须为数组；每条须 { value: 有限数, unit: 白名单内 }，否则静默丢弃该条；
 *  - raw 为原文串（≤40 字，缺省回落 `${value}${unit}`）；
 *  - 去重（同 value+unit），封顶 max 条（默认 8：存库上限；注入侧只展示 4 条 + 省略号，
 *    「多了截断+省略号」的展示口径在 buildInputDensitySuffix）；
 *  - 空数组/全非法 → undefined（调用方 delete 字段，DB 落 NULL）。
 *  - extraUnits（可选，默认 null = 零行为变化）：追加到白名单的单位集合，**只对本次调用生效**。
 *    用途=货币/股数类锚（亿元/万元/万股…）不在商品量化锚白名单里，分析卡财务锚块需要同一套
 *    归一化契约（有限数/去重/封顶/raw 截断）却又不能把货币单位塞进写路径白名单
 *    （events.quantities 的落库白名单影响预测注入，改它属跨岗口径变更）。
 */
export function normalizeQuantities(raw, { max = 8, extraUnits = null } = {}) {
  if (!Array.isArray(raw)) return undefined
  const unitSet = extraUnits ? new Set([...QUANTITY_UNIT_SET, ...extraUnits]) : QUANTITY_UNIT_SET
  const out = []
  for (const q of raw.slice(0, 20)) {
    const value = typeof q?.value === 'string' ? Number(q.value.replace(/[,，\s]/g, '')) : Number(q?.value)
    if (!Number.isFinite(value) || Math.abs(value) > 1e15) continue
    const unit = normalizeUnit(q?.unit, unitSet)
    if (!unit) continue
    const rawText = String(q?.raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || `${value}${unit}`
    if (out.some((o) => o.value === value && o.unit === unit)) continue
    out.push({ value, unit, raw: rawText })
    if (out.length >= Math.max(1, max)) break
  }
  return out.length ? out : undefined
}

/** 单条锚的展示形：`{value}{unit}`（数值去尾零；比例/倍数类单位贴数字，其余留空格更可读）。 */
export function formatQuantityAnchor(q) {
  if (!q || !Number.isFinite(Number(q.value)) || !q.unit) return ''
  const v = Number(q.value)
  const num = Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000)
  const tight = ['%', '个百分点', '倍', '比例', 'ppm', 'ppb'].includes(q.unit)
  return tight ? `${num}${q.unit}` : `${num} ${q.unit}`
}

// ── 每股派息展示值─────────────────────
/**
 * 每股派息金额的展示口径（**只用于展示层拼句，不改任何数据行数值口径**）：
 *   · ≥1 的金额 → 四舍五入到 2 位小数（BHP 官方最终 1.3798871 AUD → 展示 1.38；
 *     EODHD 日历早期值 1.39 属 provider 两位小数近似，非官方最终口径）；
 *   · <1 的金额 → 至多 4 位小数（港股小额派息 0.1223 HKD 压成 0.12 会丢有效数字）。
 * 反例纪律：本函数不做货币换算、不判断「哪个源更权威」——口径修正由更正脚本
 * （scripts/apply-event-corrections.mjs）在数据行上落实，本函数只负责显示形。
 */
export function formatDividendValue(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return ''
  const r = n >= 1 ? Math.round(n * 100) / 100 : Math.round(n * 10000) / 10000
  return String(r)
}

// ── 结构化关键词：归一化 + 去重判据 ───────────────────────────────────
// LLM 在生成事件时顺带输出 keywords（actions/amounts/countries/entities/commodities），
// 下游用这些「LLM 已看懂的字段」做去重，替代标题 bigram 猜语义。keywords 稀疏可选：
// 缺字段/类型错/超长一律静默丢弃子字段，绝不炸整条事件。keywords 只进匹配（去重），
// 不进挂载（建实体/个股页）——上市公司仍走 tickers + linkVerdict 验证闸。

// 实体规范化（权威版已移到 ticker-entities.mjs，与 stripLegalSuffixes 同源——查表键与
// 证据键用同一份剥后缀逻辑，杜绝漂移）。此处 re-export 供去重匹配（normalizeKeywords）与
// 外部（access.mjs 的 writeEvent 查表）共用。
export { normalizeEntity }

// 解析防御：raw 可能是 null/非对象/字段类型错/超长，全部静默丢弃坏子字段，返回 undefined 表示「无关键词」。
export function normalizeKeywords(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}

  const actions = []
  const freeActions = []
  for (const w of (Array.isArray(raw.actions) ? raw.actions : []).slice(0, 20)) {
    if (typeof w !== 'string') continue
    const canon = normalizeAction(w)
    if (canon) {
      if (!actions.includes(canon)) actions.push(canon)
      if (actions.length >= 4) break
    } else {
      const t = w.trim().slice(0, 40)
      if (t && !freeActions.includes(t)) freeActions.push(t)
    }
  }
  if (actions.length) out.actions = actions
  if (freeActions.length) out.freeActions = freeActions.slice(0, 8)

  const amounts = []
  for (const a of (Array.isArray(raw.amounts) ? raw.amounts : []).slice(0, 8)) {
    const v = Number(a?.value)
    const cur = typeof a?.currency === 'string' ? a.currency.trim().toUpperCase() : ''
    if (!Number.isFinite(v) || v <= 0 || !/^[A-Z]{3}$/.test(cur)) continue
    amounts.push({ value: v, currency: cur, raw: String(a?.raw ?? '').slice(0, 40) })
    if (amounts.length >= 2) break
  }
  if (amounts.length) out.amounts = amounts

  const countries = []
  for (const c of (Array.isArray(raw.countries) ? raw.countries : []).slice(0, 10)) {
    if (typeof c !== 'string') continue
    const cc = c.trim().toUpperCase()
    if (!/^[A-Z]{2}$/.test(cc)) continue
    if (!countries.includes(cc)) countries.push(cc)
    if (countries.length >= 4) break
  }
  if (countries.length) out.countries = countries

  const entities = []
  for (const n of (Array.isArray(raw.entities) ? raw.entities : []).slice(0, 8)) {
    const norm = normalizeEntity(n)
    if (norm && !entities.includes(norm)) entities.push(norm)
    if (entities.length >= 3) break
  }
  if (entities.length) out.entities = entities

  const commodities = []
  for (const c of (Array.isArray(raw.commodities) ? raw.commodities : []).slice(0, 8)) {
    const code = String(c ?? '').trim().toUpperCase()
    if (!Object.prototype.hasOwnProperty.call(COMMODITY_ENTITY_TERMS, code)) continue
    if (!commodities.includes(code)) commodities.push(code)
    if (commodities.length >= 3) break
  }
  if (commodities.length) out.commodities = commodities

  return Object.keys(out).length ? out : undefined
}

// 去重匹配用的归一视图：keywords 各字段 + tickers（sharedCompany 来源）都转成 Set。
// 事件无 keywords/tickers 时返回全空 Set，kwPairDup 会立刻判 false（零成本）。
function kwNormalized(ev) {
  const k = normalizeKeywords(ev?.keywords)
  return {
    actions: new Set(k?.actions ?? []),
    entities: new Set(k?.entities ?? []),
    countries: new Set(k?.countries ?? []),
    amounts: new Set((k?.amounts ?? []).map((x) => `${x?.currency}:${x?.value}`)),
    tickers: new Set((ev?.tickers ?? []).map((t) => String(t).toUpperCase())),
  }
}

function intersect(a, b, exclude) {
  for (const x of a) {
    if (exclude && exclude.has(x)) continue
    if (b.has(x)) return true
  }
  return false
}

// 高频泛化动作：本身不锚定具体事件（任何消息都可被「宣布/发布/上涨/下跌」概括）。
// 若仅凭「同公司/实体 + 同泛化动作」即判 dup，会在个股页（ticker 恒同，sharedCompany 恒真）
// 把两天内两条不同动态（如 NVDA 两条 announce）误合并。纯动作档 T2/T3 排除它们——宁可漏网；
// 有金额时仍由 （公司+金额 ≤45 天）兜底，T4 三因子（国家+动作+实体）不受影响。
const GENERIC_ACTIONS = new Set([
  'announce', 'report', 'rise', 'fall', 'launch', 'cut', 'release', 'sign',
])

// 四档判据（a = 已归一化的 ev 视图，o = 候选其他事件，t1 = ev 的时间戳）。
function kwPairDup(a, o, t1) {
  const t2 = +new Date(o?.date)
  const days = Number.isFinite(t1) && Number.isFinite(t2) ? Math.abs(t1 - t2) / DAY_MS : Infinity
  const b = kwNormalized(o)
  const sharedCompany = intersect(a.tickers, b.tickers)
  const sharedEntity = intersect(a.entities, b.entities)
  const sharedAmount = intersect(a.amounts, b.amounts)
  const sharedAction = intersect(a.actions, b.actions)
  const sharedAnchorAction = intersect(a.actions, b.actions, GENERIC_ACTIONS) // 排除泛化动作
  const sharedCountry = intersect(a.countries, b.countries)
  // T1：(公司||实体) + 金额，≤45 天
  if ((sharedCompany || sharedEntity) && sharedAmount && days <= 45) return true
  // T2：公司 + 非泛化动作，≤2 天（announce/report/rise/fall 等高频词不触发，见 GENERIC_ACTIONS）
  if (sharedCompany && sharedAnchorAction && days <= 2) return true
  // T3：私有实体 + 非泛化动作，≤3 天（Niron 这档）
  if (sharedEntity && sharedAnchorAction && days <= 3) return true
  // T4：国家 + 动作 + 实体，≤3 天（三因子已够具体，动作仍用原始档）
  if (sharedCountry && sharedAction && sharedEntity && days <= 3) return true
  return false
}

/** 结构化关键词去重（四档判据）。独立导出供前端/脚本复用，isDupEvent 内已作为 OR 分支调用。 */
export function isDupByKeywords(ev, others) {
  const t1 = +new Date(ev?.date)
  if (!Number.isFinite(t1)) return false
  const a = kwNormalized(ev)
  for (const o of others ?? []) {
    if (kwPairDup(a, o, t1)) return true
  }
  return false
}

export function dedupeEvents(events, existing, opts) {
  return dedupeEventsDetailed(events, existing, opts).kept
}

// dedupeEvents 详细版：kept = 保留的新事件（与 dedupeEvents 完全同源同序）；
// merged = [{event, into}] 被去重丢弃的副本及其命中的旧行（prior 优先于 kept，
// 旧 isDupEvent 短路顺序一致）。B 治本：调用方把 merged 的
// tickers/companies 并入 into（链接 INSERT OR IGNORE 取并集），不整体丢弃。
// replaced = [{event, into}] 新副本 tier 更高、胜出替换旧行（信源优先级
// 同事件多源保留 tier 最高 official>wire>mainstream>其余；同 tier 保留
// 日期更新的）。旧行在 kept 内则原位换；旧行在 prior（调用方的 existing 数组）
// 时新副本进 kept + replaced 记录旧行，由持有该数组的调用方原位替换（
// applySweepResult 换 story.events 槽位、structureLayeredBackfill 换本地 existing
// 槽位）；不处理 replaced 的调用方只是保留胜者追加（旧行仍在，最终由下游
// applySweepResult 对库内旧行的再次去重裁决收敛）。
export function dedupeEventsDetailed(events, existing, opts) {
  const kept = []
  const merged = []
  const replaced = []
  const prior = (existing ?? []).filter((e) => e?.title && e?.date)
  for (const e of events ?? []) {
    if (!e?.title || !e?.date) continue
    let hit = findDupIn(e, prior, opts)
    if (!hit) hit = findDupIn(e, kept, opts)
    if (!hit) { kept.push(e); continue }
    if (compareEventPreference(e, hit, opts) > 0) {
      const kIdx = kept.indexOf(hit)
      if (kIdx >= 0) {
        kept[kIdx] = e // 批内旧副本原位换新胜者
      } else {
        kept.push(e)
        replaced.push({ event: e, into: hit }) // 旧行在 prior：胜者保留 + 通知调用方换旧行
      }
      merged.push({ event: hit, into: e }) // 旧行的 tickers/companies 并入胜者，不丢失链接
      continue
    }
    merged.push({ event: e, into: hit })
  }
  return { kept, merged, replaced }
}

// ── 预测日期精度（date_precision：day|week|month）─────────────────────────
// date 语义从「精确日」改为「精度窗口起点」：
//   day   = 当天（窗口 = 当天）
//   week  = 当周（窗口 = date 起 7 天内任一天）
//   month = 当月（窗口 = date 所在日历月内任一天）
// 返回「窗口最后一天」（YYYY-MM-DD）。裁决到期判定：窗口最后一天 < 今天 → 到期。
// 无效日期原样返回（调用方字符串比较行为与旧版 date<today 同口径，不因脏数据抛错）。
export function forecastWindowEnd(date, precision = 'day') {
  const d = String(date ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return d
  if (precision === 'week') {
    const t = +new Date(`${d}T00:00:00Z`)
    if (!Number.isFinite(t)) return d
    return new Date(t + 6 * 86400_000).toISOString().slice(0, 10)
  }
  if (precision === 'month') {
    const [y, m] = d.split('-').map(Number)
    if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return d
    return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) // 当月最后一天
  }
  return d
}

// ── 预测价值闸门（加法模型）─
// 纯函数：setStoryForecast 价值闸门与冒烟测试共用同一口径。
// 总价值 = 时间价值 + 内容价值（并行加分）；content=0 单独否决（加法下 0+3=3 会过门，必须显式否决）。
// 时间价值 = min(精度上限, 距离档)，生成时锁定；date_insensitive 单独固定档（旋钮，默认 2）。
// 内容价值 = LLM value 字段 + 代码校验（显式低分按其声明不升格、缺失默认 2、calendar 强制 0、
// value=3 需外部锚——ticker 证据或量化数字，不引用自生成 rationale 自查）。

// 量化数字锚（%/幅度/数量单位——value=3 硬校验用；「300 人」「210 万」「30%」都算）。
const VALUE_QUANT_RE = /(\d+(?:\.\d+)?\s*(?:%|％)|\d+(?:\.\d+)?\s*(?:万|亿|万亿|吨|元|美元|港元|人民币|欧元|英镑|倍|点|基点|bp|人|家|个|项|次|起|户|家))/i

const VALUE_PRECISION_CAP = { day: 3, week: 2, month: 1 }

/** 到期距离（天，date=窗口起点 − today）；无日期/非法日期返回 null（宽容，按精度上限）。 */
function valueDaysAhead(date, today) {
  const d = String(date ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null
  const base = today && /^\d{4}-\d{2}-\d{2}$/.test(String(today).slice(0, 10)) ? String(today).slice(0, 10) : null
  const a = +new Date(`${d}T00:00:00Z`)
  const b = base ? +new Date(`${base}T00:00:00Z`) : Date.now()
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return Math.round((a - b) / 86_400_000)
}

/** 时间价值 0-3。opts: { strict, insensitiveTime }（LIMITS.forecast.value*）。 */
export function forecastTimeValue(e, today = null, opts = {}) {
  if ((e?.dateSensitivity ?? 'date_sensitive') === 'date_insensitive') {
    return Math.min(3, Math.max(0, Number(opts.insensitiveTime ?? 2)))
  }
  const precision = ['day', 'week', 'month'].includes(e?.datePrecision) ? e.datePrecision : 'day'
  const days = valueDaysAhead(e?.date, today)
  if (opts.strict) {
    // 用户 sketch 严档：day≤7=3 否则 0；week≤14=2 否则 0；month≤60=1 否则 0。
    if (days == null) return 0
    if (precision === 'day') return days <= 7 ? 3 : 0
    if (precision === 'week') return days <= 14 ? 2 : 0
    return days <= 60 ? 1 : 0
  }
  const cap = VALUE_PRECISION_CAP[precision] ?? 3
  if (days == null) return cap
  const dist = days <= 7 ? 3 : days <= 30 ? 2 : days <= 90 ? 1 : 0
  return Math.min(cap, dist)
}

/** 内容价值 0-3（只降不升）。返回 { value, reason }（reason：calendar / value3-unverified）。 */
export function forecastContentValue(e) {
  if ((e?.predType ?? 'result') === 'calendar') return { value: 0, reason: 'calendar' }
  const raw = e?.value
  const num = Number(raw)
  let value
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(num)) {
    value = 2 // 缺失默认 2（不因缺字段误杀；系统性缺失由校准发现）
  } else if (![0, 1, 2, 3].includes(num)) {
    value = 2 // 白名单收敛
  } else {
    value = num // 显式低分按其声明处理（不升格）
  }
  if (value === 3) {
    const hasTicker = Array.isArray(e?.tickers) && e.tickers.length > 0
    const hasQuant = VALUE_QUANT_RE.test(`${e?.title ?? ''} ${e?.rationale ?? ''}`)
    if (!hasTicker && !hasQuant) return { value: 2, reason: 'value3-unverified' }
  }
  return { value, reason: null }
}

/** 价值闸门（生成后、落库前）：content=0 否决；总价值 < threshold 丢弃。
 *  kept 条目带 contentValue/valueTotal（生成时锁定，随 JSON 落库）；
 *  dropped 条目带 valueGate={content,time,total,reason} 供日志。 */
export function valueGateForecastEvents(events, opts = {}) {
  const threshold = Math.max(1, Number(opts.threshold ?? 4))
  const today = String(opts.today ?? '').slice(0, 10)
  const kept = []
  const dropped = []
  for (const e of events ?? []) {
    const { value: content, reason } = forecastContentValue(e)
    const time = forecastTimeValue(e, today, opts)
    const total = time + content
    if (content === 0) {
      dropped.push({ ...e, valueGate: { content, time, total, reason: reason ?? 'content-zero' } })
      continue
    }
    if (total < threshold) {
      // 词典降档（value3-unverified）造成的拦截与纯算术拦截分开记：
      // 此前降档原因被 below-threshold 覆盖，日志无法区分「词典误杀」与
      // 「算术拦截」，排查只能靠 raw 对比。组合 reason 供调用方日志区分。
      dropped.push({
        ...e,
        valueGate: { content, time, total, reason: reason === 'value3-unverified' ? 'below-threshold:value3-unverified' : 'below-threshold' },
      })
      continue
    }
    kept.push({ ...e, contentValue: content, valueTotal: total })
  }
  return { kept, dropped }
}

// ── 专题关联启发式（服务端版，与前端 src/modules/present/lib/relations.ts 同口径）─────────
// 预测传导信号注入用：标签加权 Jaccard + 相同标的 + 地理邻近，得分 ≥2 视为相关。
// 前端版本还做「精确子标签 +2/个」等展示微调，这里只复刻核心评分，阈值/上限一致。

/** 大圆球面距离（km），haversine。与前端 relations.ts 同款。 */
function distKm(a, b) {
  if (!a?.lat || !b?.lat) return Infinity
  const R = 6371
  const dLat = ((b.lat - a.lat) * Math.PI) / 180
  const dLon = ((b.lon - a.lon) * Math.PI) / 180
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** 聚合专题的标签权重：major 事件的标签计 2 次，普通事件计 1 次；无事件时回落到 story.tags。 */
function tagWeightsOf(story) {
  const w = new Map()
  for (const ev of story?.events ?? []) {
    const inc = ev?.major ? 2 : 1
    for (const t of ev?.tags ?? []) w.set(t, (w.get(t) ?? 0) + inc)
  }
  if (w.size === 0) {
    for (const t of story?.tags ?? []) w.set(t, 1)
  }
  return w
}

export function relationScoreOf(a, b) {
  let score = 0
  const wa = tagWeightsOf(a)
  const wb = tagWeightsOf(b)
  const aTags = new Set(wa.keys())
  let sharedWeight = 0
  let unionWeight = 0
  for (const w of wa.values()) unionWeight += w
  for (const [t, w] of wb) {
    unionWeight += w
    if (aTags.has(t)) sharedWeight += Math.min(w, wa.get(t))
  }
  if (sharedWeight > 0) {
    const jaccard = sharedWeight / Math.max(1, unionWeight - sharedWeight)
    score += sharedWeight * 2
    score += jaccard * 2 // 标签集合整体相似的额外加成（0–2）
  } else {
    const aRoots = new Set([...wa.keys()].map((t) => String(t).split('.')[0]))
    if ([...wb.keys()].some((t) => aRoots.has(String(t).split('.')[0]))) score += 0.5
  }
  const aTickers = new Set(a?.tickers ?? [])
  score += (b?.tickers ?? []).filter((t) => aTickers.has(t)).length * 3
  if (a?.location && b?.location) {
    const d = distKm(a.location, b.location)
    if (d < 500) score += 1.5
    else if (d < 1500) score += 0.5
  }
  return score
}

/** top N 相关专题（预测传导信号用）。与前端 relatedStoriesOf 同口径：≥2 才相关。max=0 关闭。 */
export function relatedStoriesForForecast(story, stories, max = 4) {
  if (!story) return []
  const n = Number(max)
  const limit = Number.isFinite(n) ? Math.max(0, n) : 4
  return (stories ?? [])
    .filter((s) => s?.id && s.id !== story.id)
    // Phase B：宏观故事（IDX-*/MACRO-*）不进个股预测的
    // relatedStories 注入候选（个股预测的相关专题注入保持
    // 个股/商品/主题宇宙；宏观事件的传导由宏观故事自己的预测消化）。
    .filter((s) => !(typeof s?.id === 'string' && /^(IDX-|MACRO-)/.test(s.id)))
    .map((s) => ({ s, score: relationScoreOf(story, s) }))
    .filter((x) => x.score >= 2)
    .sort((x, y) => y.score - x.score)
    .slice(0, limit)
    .map((x) => x.s)
}

/**
 * 可见文本长度收口（**全站唯一实现**）。
 *
 * 背景：站内多处以 `.slice(0, N)` 静默砍断面向用户的正文（预测正文 rationale 三处
 * 200/160、分析卡 summary 200 / 各节 text 300、离线回填脚本两处）。静默截断让读者以为
 * 模型话说一半——「反面证据：」段被砍掉时，前端 DecisionStrip.counterSentenceOf 抽不到
 * 反面句、读侧完全无法判断文本是否完整。本函数是唯一收口：超限时**留可见省略号**。
 *
 * 语义：
 *  - 上限是**病态输出兜底**，不是常规裁剪线（各调用点的 prompt 自己写明目标字数；
 *    调低上限不得超过 prompt 要求的字数——见 scripts/test-forecast-rationale-length.mjs 断言）；
 *  - 空白/空串 → `''`（与调用点原 `.trim()` 同口径）；非法上限（NaN/≤0）→ 原样返回不裁；
 *  - 按**码点**切（Array.from）而非 UTF-16 码元：不在代理对（emoji/增补平面字）中间砍断；
 *  - 幂等：对已收口文本重复调用结果不变（不会叠加省略号）。
 *
 * `preservePrefix`（可选，默认 null = 现行为逐字节不变）：头部结构化标记保护。
 * 文本以 `[...]` 形态的标记开头时（如裁决翻案行「[翻案 GPT修批4·内容方向族] …」、
 *  复评行「[复评 partial→miss] …」），**标记段整段保留、只截标记之后的正文**。理由（失效
 *  模式不对称）：标记是读侧判据（src/modules/present/lib/correction.ts:isReversalNote 按 `^\s*\[翻案` 判翻案
 *  徽标），被腰斩 = 徽标**静默消失**、读者把翻案行当普通裁决读（诚实性问题）；而保护的最坏
 *  代价只是正文少几个字（信息量小损）。故前缀本身长到 ≥ 上限时，**前缀完整优先、总长允许
 *  略超上限**（诚实优先于死守字数）。判据用通用 `[...]`，不硬编码任何标记词——日后新增
 *  前缀类型无需再改。仅裁决 note 三处传入（见 server/pipeline.mjs），其余调用点不受影响。
 *
 * 调用点（改动前均为静默 slice）：
 *  - server/pipeline.mjs forecastStoryEvents 三条写库路径（事件 rationale / 个股 price /
 *    指数 prices 三档），上限 LIMITS.forecast.rationaleMaxChars；
 *  - server/pipeline.mjs analyzeStockEntity（分析卡 summary / 各节 text），上限
 *    LIMITS.analysis.summaryMaxChars / sectionMaxChars；
 *  - server/pipeline.mjs 裁决 verdict_note 三处（LLM 裁决 / 入库剥除 / partial 复评），
 *    上限 120 且传 preservePrefix（翻案/复评前缀是读侧判据）；
 *  - server/pipeline.mjs 晨报摘要；
 *  - scripts/backfill-forecasts.mjs、scripts/backfill-stock-forecasts.mjs（离线回填，
 *    产物与主路径同进 forecast_events 表，必须同口径）。
 *
 * @param {unknown} raw 原始文本（null/undefined → ''）
 * @param {number} maxChars 上限（字符数，按码点计）
 * @param {{preservePrefix?: RegExp|null}} [opts] preservePrefix：头部标记保护正则（需带 ^ 锚；
 *   用 VERDICT_NOTE_PREFIX_RE，即「行首方括号组 + 其后空白」形态）
 * @returns {string} 收口后的文本
 */
export function clampVisibleText(raw, maxChars, { preservePrefix = null } = {}) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  const limit = Number(maxChars)
  if (!Number.isFinite(limit) || limit <= 0) return s
  // 头部标记切分（preservePrefix 未传时 head=''、body=s → 下方与旧行为逐字节同 path）。
  let head = ''
  let body = s
  if (preservePrefix) {
    const m = preservePrefix.exec(s)
    if (m?.[0]) { head = m[0]; body = s.slice(head.length) }
  }
  const headLen = Array.from(head).length
  const bodyLen = Array.from(body).length
  if (headLen + bodyLen <= limit) return s
  const budget = limit - headLen
  // 前缀自身已 ≥ 上限：标记整段保留，正文整体略去 + 留「…」昭示未完（总长允许略超上限）。
  if (budget < 1) return bodyLen ? `${head.trimEnd()}…` : head
  // 正文额度恰为 1：只能放下「…」本身（不放正文字符）——否则会超出 maxChars
  // （原 `Math.max(1, budget-1)` 守卫在 budget=1 时会输出「1 字 + …」= 2 字，破上限）。
  if (budget < 2) return `${head}…`
  const chars = Array.from(body)
  return head + `${chars.slice(0, budget - 1).join('')}…`
}

/**
 * 裁决 note 的头部标记判据（通用 `[...]`，不绑定具体标记词）：`[翻案 …]` / `[复评 partial→X]`
 * 等读侧判据前缀整段保留，只截其后正文。供 clampVisibleText 的 preservePrefix 选项使用。
 */
export const VERDICT_NOTE_PREFIX_RE = /^\[[^\]]*\]\s*/

// 内部事件 id 剥除（保留历史导出名，实现唯一真源 = server/internal-id-text.mjs）。
// 前的实现在本文件内维护一份 STRIP_ID_WRAP_RE、前端 cleanText.tsx
// 再维护一份「必须一字不差同步」的副本——两份都只认少数前缀/关键词形态，实测漏掉
// `（、<epoch>-0）`/`（证据事件 …）`/`（动态…）`/`（事件-…）`/`（eventId：…）` 等 5 类，
// 当前库 275/281 条泄漏正是被它原样放过的。现统一到 internal-id-text.mjs（不变量式识别 +
// 标点收尾 + 幂等），本函数只做兼容转发；写边界（pipeline/access）与读边界调用点不变。
export function stripInternalIds(raw) {
  return stripInternalIdText(raw)
}
