// Browser-safe title matching shared by ingestion and reader-side merges.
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
export const ENGLISH_STOP_WORDS = new Set([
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

export function chineseLongTokens(title) {
  const runs = String(title).match(/\p{Script=Han}+/gu) ?? []
  const out = new Set()
  for (const run of runs) {
    let seg = run
    for (const sw of CHINESE_STOP_WORDS) seg = seg.split(sw).join('\u0001')
    for (const piece of seg.split('\u0001')) {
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
