import type { Source, SourceTier, Story, NewsEvent } from '@/types/news'
// 标签字典单一真源 = server/taxonomy.mjs
// TAG_GROUPS（分组字典，含 education.research 去重后的版本）+ TAG_LABELS（中文名）直接共享，
// 前端不再持有副本；EXTRA_TAG_LABELS 是存量/AI 新叶子补译（前端核对 C1 双写漂移收敛，
// ——此前 security.legal 前端渲染「安全·legal」，服务端是「安全·法律司法」）。
import { TAG_GROUPS, TAG_LABELS, EXTRA_TAG_LABELS } from '../../server/modules/process/taxonomy.mjs'

// ─── Sources & reliability tiers ────────────────────────────────────────────

export const TIER_META: Record<
  SourceTier,
  { label: string; color: string; dot: string; description: string }
> = {
  official: {
    label: '官方信源',
    color: 'text-down border-down/40',
    dot: 'bg-down',
    description: '政府、国际组织或事件直接当事方',
  },
  wire: {
    label: '通讯社',
    color: 'text-blue border-blue/40 bg-blue/10',
    dot: 'bg-blue',
    description: '路透社 / 美联社 / 法新社 — 核实标准最高',
  },
  mainstream: {
    label: '主流媒体',
    color: 'text-ink border-rule bg-paper2',
    dot: 'bg-ink2',
    description: '有编辑流程的成熟媒体，但立场框架各异',
  },
  state_media: {
    label: '官方背景媒体',
    color: 'text-brass border-brass/40',
    dot: 'bg-brass',
    description: '编辑立场受政府影响',
  },
  osint: {
    label: '开源情报/数据',
    color: 'text-blue border-blue/40 bg-blue/10',
    dot: 'bg-blue',
    description: '开源调查机构与数据追踪平台',
  },
  rumor: {
    label: '未经证实',
    color: 'text-up border-up/40',
    dot: 'bg-up',
    description: '匿名频道与社交传言 — 谨慎对待',
  },
}

export const SOURCES: Record<string, Source> = {
  idf: { id: 'idf', name: 'Israel Defense Forces', tier: 'official', score: 92, note: 'Directly involved party — claims require corroboration' },
  irna: { id: 'irna', name: 'IRNA (Iran)', tier: 'state_media', score: 50, note: 'Iranian state news agency' },
  whitehouse: { id: 'whitehouse', name: 'The White House', tier: 'official', score: 92 },
  pentagon: { id: 'pentagon', name: 'US Dept. of Defense', tier: 'official', score: 92 },
  iaea: { id: 'iaea', name: 'IAEA', tier: 'official', score: 94, note: 'UN nuclear watchdog — technical verification' },
  reuters: { id: 'reuters', name: 'Reuters', tier: 'wire', score: 88 },
  ap: { id: 'ap', name: 'Associated Press', tier: 'wire', score: 88 },
  bbc: { id: 'bbc', name: 'BBC', tier: 'mainstream', score: 80 },
  aljazeera: { id: 'aljazeera', name: 'Al Jazeera', tier: 'mainstream', score: 76 },
  toi: { id: 'toi', name: 'Times of Israel', tier: 'mainstream', score: 74 },
  bellingcat: { id: 'bellingcat', name: 'Bellingcat (OSINT)', tier: 'osint', score: 72 },
  tankertrackers: { id: 'tankertrackers', name: 'TankerTrackers', tier: 'osint', score: 70, note: 'Satellite/AIS tanker tracking' },
  kpler: { id: 'kpler', name: 'Kpler', tier: 'osint', score: 72, note: 'Commodity flows data' },
  telegram: { id: 'telegram', name: 'Telegram channels', tier: 'rumor', score: 20, note: 'Unverified anonymous channels' },
  x_posts: { id: 'x_posts', name: 'Viral X posts', tier: 'rumor', score: 18 },
  ft: { id: 'ft', name: 'Financial Times', tier: 'mainstream', score: 82 },
  usgs: { id: 'usgs', name: 'USGS', tier: 'official', score: 95 },
  eu_comm: { id: 'eu_comm', name: 'European Commission', tier: 'official', score: 92 },
  nikkei: { id: 'nikkei', name: 'Nikkei Asia', tier: 'mainstream', score: 80 },
  bloomberg: { id: 'bloomberg', name: 'Bloomberg', tier: 'mainstream', score: 80 },
  un: { id: 'un', name: 'United Nations', tier: 'official', score: 92 },
  fda: { id: 'fda', name: 'US FDA', tier: 'official', score: 94 },
  lilly: { id: 'lilly', name: 'Eli Lilly (company)', tier: 'official', score: 82, note: 'Directly involved party — commercial interest' },
  novo: { id: 'novo', name: 'Novo Nordisk (company)', tier: 'official', score: 82, note: 'Directly involved party — commercial interest' },
  statnews: { id: 'statnews', name: 'STAT News', tier: 'mainstream', score: 78, note: 'Specialist medical outlet' },
}

// ─── Runtime source registry ────────────────────────────────────────────────
// Static mock sources plus anything the live AI sweeps register at runtime.

export const TIER_DEFAULT_SCORE: Record<SourceTier, number> = {
  official: 92, wire: 88, mainstream: 78, state_media: 50, osint: 70, rumor: 20,
}

const SOURCE_SCORE_RULES: { score: number; note?: string; patterns: RegExp[] }[] = [
  {
    score: 94,
    note: 'Regulator or official primary source',
    patterns: [
      /\bfda\b|fda\.gov|openfda|clinicaltrials\.gov|nmpa|国家药监局|药监局/i,
      /\bwho\b|who\.int|un\.org|sec\.gov|asx\.com\.au|gov\.uk|europa\.eu/i,
    ],
  },
  { score: 89, note: 'Global wire service', patterns: [/\breuters\b|apnews|associated press|afp|法新社|美联社|路透/i] },
  { score: 84, note: 'High-trust business or policy outlet', patterns: [/\bbloomberg\b|financial times|\bft\b|wall street journal|wsj|财新|nikkei|economist/i] },
  { score: 82, note: 'Established national outlet', patterns: [/\bbbc\b|abc\.net\.au|afr|new york times|washington post|guardian|pbs|france 24|nhk/i] },
  { score: 80, note: 'Specialist industry outlet', patterns: [/stat news|massdevice|medical device network|medtech|endpoints|fierce|medical xpress|clinical leader|mining\.com|mining weekly/i] },
  { score: 72, note: 'Specialist data or trade source', patterns: [/kpler|tankertrackers|bellingcat|citeline|lexology|globenewswire|pr newswire/i] },
  { score: 58, note: 'State-backed or official-background media', patterns: [/xinhua|新华|cctv|央视|人民网|people's daily|chinadaily|中国日报|中新网|环球时报|global times|观察者/i] },
  { score: 45, note: 'Aggregator or thinly attributed repost', patterns: [/news\.google\.com|google news|yahoo news|msn\.com|新浪军事|手机新浪网/i] },
  { score: 22, note: 'Social or unverified channel', patterns: [/telegram|reddit|x posts|twitter|weibo|微博|rumor|爆料/i] },
]

function sourceFingerprint(name: string, url?: string): string {
  let host = ''
  let urlText = url ?? ''
  try {
    host = url ? new URL(url).hostname.replace(/^www\./, '') : ''
    if (host === 'news.google.com') urlText = ''
  } catch {
    host = ''
  }
  return `${name} ${host === 'news.google.com' ? '' : host} ${urlText}`.toLowerCase()
}

function scoreSource(name: string, tier: SourceTier, url?: string): { score: number; note?: string } {
  const base = TIER_DEFAULT_SCORE[tier] ?? 50
  const text = sourceFingerprint(name, url)
  const matched = SOURCE_SCORE_RULES.find((rule) => rule.patterns.some((pattern) => pattern.test(text)))
  if (!matched) return { score: base }
  if (tier === 'rumor') return { score: Math.min(base, matched.score), note: matched.note }
  if (tier === 'official' && matched.score < 80) return { score: base, note: matched.note }
  return { score: matched.score, note: matched.note }
}

const registry = new Map<string, Source>(Object.values(SOURCES).map((s) => [s.id, s]))

export function getSource(id: string): Source | undefined {
  return registry.get(id)
}

export function registerSources(
  incoming: { name: string; tier: SourceTier; url?: string }[],
): string[] {
  return incoming.map((s) => {
    // Keep unicode letters (e.g. Chinese outlet names) so ids don't collapse to 'live:'
    const slug = s.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40)
    const id = 'live:' + (slug || 'unknown')
    if (!registry.has(id)) {
      const scored = scoreSource(s.name, s.tier, s.url)
      registry.set(id, { id, name: s.name, tier: s.tier, score: scored.score, note: scored.note, url: s.url })
    }
    return id
  })
}

/** Live (AI-registered) sources, for persistence across restarts. */
export function snapshotSources(): Source[] {
  return [...registry.values()].filter((s) => s.id.startsWith('live:'))
}

/** Restore previously persisted live sources into the registry. */
export function hydrateSources(list: Source[] | undefined | null) {
  for (const s of list ?? []) {
    if (s && s.id && !registry.has(s.id)) {
      const scored = scoreSource(s.name, s.tier, s.url)
      registry.set(s.id, { ...s, score: scored.score, note: s.note ?? scored.note })
    }
  }
}

// ─── Near-duplicate event detection ─────────────────────────────────────────
// Catches AI-swept events that re-report an existing development with reworded
// titles: normalized equality, containment, then char-bigram Jaccard ≥ 0.5.

function normalizeTitle(t: string): string {
  return t.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>()
  if (s.length === 1) out.add(s)
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
  return out
}

// ─── 去重增强规则 A：标题级共享精确数字指纹（与服务端 util.mjs 同口径）───
// 金额是唯一共性的改写 bigram Jaccard 会漏；规则 A 从原始 title 提取精确数字
// （normalizeTitle 会剥小数点，故不走它），配合「共享非数字 token」双重条件压误杀。
// 事件 NewsEvent.date 一直存在：titlesSimilar 接受可选日期做「同日（≤1 天）」护栏，
// 与服务端 isDupEvent 的 days<=1 同口径，防跨月误合并；无日期时（如专题标题合并）退回双条件。

const NUMBER_UNITS = [
  '万亿', '亿', '万',
  '美元', '韩元', '日元', '欧元', '英镑', '港元', '港币', '人民币', '台币', '新台币',
  '澳元', '加元', '纽元', '新加坡元', '卢布', '卢比', '泰铢', '印尼盾', '越南盾',
  '比索', '菲律宾比索', '里亚尔', '迪拉姆', '瑞郎', '克朗', '林吉特', '雷亚尔', '兰特', '%',
]
const NUMBER_UNIT_ALT = NUMBER_UNITS.join('|')
const CURRENCY_UNIT_ALT = NUMBER_UNITS.filter((u) => u !== '%').join('|')

export function extractNumberTokens(title: string): Set<string> {
  const s = String(title ?? '')
  const out = new Set<string>()
  for (const m of s.matchAll(new RegExp(`\\d+\\.\\d+\\s*(?:${NUMBER_UNIT_ALT})`, 'gu'))) {
    out.add(m[0].replace(/\s+/g, ''))
  }
  for (const m of s.matchAll(/\$\s*\d+(?:\.\d+)?\s*(?:million|billion|mn?|bn?)?/giu)) {
    out.add(normMoneyToken(m[0]))
  }
  for (const m of s.matchAll(new RegExp(`\\d{4,}\\s*(?:${CURRENCY_UNIT_ALT})`, 'gu'))) {
    out.add(m[0].replace(/\s+/g, ''))
  }
  return out
}

function normMoneyToken(tok: string): string {
  const t = tok.toLowerCase().replace(/\s+/g, '')
  const num = (t.match(/\d+(?:\.\d+)?/) ?? [''])[0]
  const rest = t.replace(/^\$/, '').slice(num.length)
  let mag = ''
  if (/^(million|m)/.test(rest)) mag = 'm'
  else if (/^(billion|b)/.test(rest)) mag = 'b'
  return `$${num}${mag}`
}

export function sharedSpecificNumber(a: string, b: string): boolean {
  const A = extractNumberTokens(a)
  if (A.size === 0) return false
  const B = extractNumberTokens(b)
  for (const t of A) if (B.has(t)) return true
  return false
}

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
// 「Meta posts $2 billion loss」仅共享 $2b + posts/billion 就被误判 dup。与服务端 util.mjs 同口径。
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

function romanTokens(title: string): Set<string> {
  const out = new Set<string>()
  for (const w of String(title).toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    if (!ENGLISH_STOP_WORDS.has(w)) out.add(w)
  }
  return out
}

function chineseLongTokens(title: string): Set<string> {
  const runs = String(title).match(/\p{Script=Han}+/gu) ?? []
  const out = new Set<string>()
  for (const run of runs) {
    let seg = run
    for (const sw of CHINESE_STOP_WORDS) seg = seg.split(sw).join('')
    for (const piece of seg.split('')) {
      if (piece.length >= 4) out.add(piece)
    }
  }
  return out
}

export function shareNonTrivialToken(a: string, b: string): boolean {
  const ra = romanTokens(a)
  const rb = romanTokens(b)
  for (const w of ra) if (rb.has(w)) return true
  const ca = chineseLongTokens(a)
  const cb = chineseLongTokens(b)
  for (const w of ca) if (cb.has(w)) return true
  return false
}

function daysApart(a: string, b: string): number | null {
  const ta = +new Date(a)
  const tb = +new Date(b)
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return null
  return Math.abs(ta - tb) / 86400000
}

export function titlesSimilar(a: string, b: string, dateA?: string | null, dateB?: string | null): boolean {
  const na = normalizeTitle(a)
  const nb = normalizeTitle(b)
  if (!na || !nb) return false
  // 规则 A：共享精确数字 + 共享非数字 token + 同日（≤1 天，与服务端 isDupEvent 的 days<=1 同口径）。
  // 传入双方日期时加同日护栏防跨月误合并；无日期（专题标题合并）或日期无效时退回双条件。
  if (sharedSpecificNumber(a, b) && shareNonTrivialToken(a, b)) {
    const days = dateA != null && dateB != null ? daysApart(dateA, dateB) : null
    if (days == null || days <= 1) return true
    // days > 1（跨天）：规则 A 不触发，继续走下方 bigram 判定
  }
  if (na === nb) return true
  if (na.length >= 8 && nb.includes(na)) return true
  if (nb.length >= 8 && na.includes(nb)) return true
  const A = bigrams(na)
  const B = bigrams(nb)
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  const union = A.size + B.size - inter
  return union > 0 && inter / union >= 0.5
}

export function isDuplicateTitle(
  title: string,
  existing: Array<string | { title: string; date?: string | null }>,
  date?: string | null,
): boolean {
  return existing.some((t) => {
    const et = typeof t === 'string' ? t : t.title
    const ed = typeof t === 'string' ? undefined : t.date
    return titlesSimilar(title, et, date, ed)
  })
}

export function eventCredibility(ev: NewsEvent): number {
  if (ev.sourceIds.length === 0) return 0
  const sum = ev.sourceIds.reduce((acc, id) => acc + (getSource(id)?.score ?? 50), 0)
  return Math.round(sum / ev.sourceIds.length)
}

// ─── Topic tags ─────────────────────────────────────────────────────────────

// 标签配色（账本纸墨体系：深色文字 + 同色描边；去同色低透明底——text-X + bg-X/NN 禁用组合
// 对比度随容器漂移，见 样式规范，；不再用深色主题的 text-*-300 浅字）
export const TAG_COLORS: Record<string, string> = {
  security: 'text-up border-up/40',
  politics: 'text-blue border-blue/40',
  society: 'text-down border-down/40',
  fuels: 'text-brass border-brass/40',
  shipping: 'text-blue border-blue/40',
  aviation: 'text-blue border-blue/40',
  markets: 'text-down border-down/40',
  realestate: 'text-ink2 border-ink2/40',
  consumer: 'text-up border-up/40',
  sports: 'text-blue border-blue/40',
  travel: 'text-down border-down/40',
  lifestyle: 'text-blue border-blue/40',
  tech: 'text-blue border-blue/40',
  diplomacy: 'text-blue border-blue/40',
  humanitarian: 'text-up border-up/40',
  energy: 'text-brass border-brass/40',
  'middle-east': 'text-brass border-brass/40',
  europe: 'text-blue border-blue/40',
  trade: 'text-down border-down/40',
  climate: 'text-down border-down/40',
  medical: 'text-down border-down/40',
  logistics: 'text-blue border-blue/40',
  geopolitics: 'text-up border-up/40',
  finance: 'text-brass border-brass/40',
  education: 'text-blue border-blue/40',
  agriculture: 'text-down border-down/40',
  manufacturing: 'text-ink2 border-ink2/40',
}

// ─── Hierarchical topic taxonomy ────────────────────────────────────────────
// Tags are dot-separated paths: industry[.sector[.topic]]. Events carry the
// most specific tag; filtering by a parent matches all descendants, so
// "medical" catches "medical.pharma" and "medical.oncology.car-t" alike.
// This scales to hundreds of sub-industries without a flat-tag explosion.
// In production the AI agent proposes new leaf tags; editors approve them.
//
// 字典单一真源 = server/taxonomy.mjs
// - TAG_GROUPS → 本地别名 TAG_TAXONOMY（消费方：newsStore 的 sweep taxonomy 载荷）。
// 服务端 已删 tech 组内重复的 education.research（保留 education 组）——
// 共享后前端视图自然一致，本文件不再持有任何标签字典副本。
// - TAG_LABELS → 直接 re-export（前端展示层唯一差异见下方 tagLabel：AI 新造子标签
// 按段翻译，服务端只做整串回落）。
// 地域维度落点说明：新增的四档 scope 标签（scope.macro/national/
// regional/local）与中文名随上面这条共享**自动生效**，本文件无需改动（双份副本已于
// 收敛，不存在"第二份待同步"）。地域词典 GEO_REGIONS / COMMODITY_REGIONS
// 目前只在服务端导出——前端若要消费需先在 src/server-modules.d.ts 补类型声明（独立单）。
export const TAG_TAXONOMY = TAG_GROUPS

/** Chinese display labels for tags (slugs stay as identifiers). */
export { TAG_LABELS }

/** Display label for a tag: Chinese when known, slug otherwise. */
export function tagLabel(tag: string): string {
  if (TAG_LABELS[tag]) return TAG_LABELS[tag]
  // 服务端登记过的存量/AI 新叶子标签（单一来源 server/taxonomy.mjs，避免双写漂移）
  if (EXTRA_TAG_LABELS[tag]) return EXTRA_TAG_LABELS[tag]
  // AI 生成的新子标签（如 climate.disaster）：按段翻译，已知段用中文
  if (tag.includes('.')) {
    const parts = tag.split('.').map((p) => TAG_LABELS[p] ?? EXTRA_TAG_LABELS[p] ?? SEG_LABELS[p] ?? p)
    if (parts.some((p, i) => p !== tag.split('.')[i])) return parts.join('·')
  }
  return SEG_LABELS[tag] ?? tag
}

/** 标签片段词典：用于翻译 AI 新造子标签的各段。 */
export const SEG_LABELS: Record<string, string> = {
  disaster: '灾害', conflict: '冲突', sanctions: '制裁', election: '选举', protest: '抗议',
  ai: 'AI', chips: '芯片', semiconductors: '半导体', regulation: '监管', policy: '政策',
  'central-banks': '央行', rates: '利率', inflation: '通胀', oil: '石油', gas: '天然气',
  oncology: '肿瘤', vaccine: '疫苗', pharma: '制药', device: '器械', outbreak: '疫情',
  'supply-chain': '供应链', autos: '汽车', ev: '电动车', battery: '电池',
  crypto: '加密', banking: '银行', markets: '市场', resources: '资源', mining: '矿业', minerals: '矿产', stocks: '股市', forex: '外汇',
  storm: '风暴', earthquake: '地震', flood: '洪水', wildfire: '山火', drought: '干旱',
  defense: '防务', nuclear: '核', trade: '贸易', tariffs: '关税', shipping: '航运',
  space: '航天', cyber: '网络安全', data: '数据', layoffs: '裁员', earnings: '财报',
  science: '科学', physics: '物理', bio: '生命科学', quantum: '量子', robotics: '机器人',
  politics: '政治', law: '法律', society: '社会', livelihood: '民生', labor: '劳工', crime: '治安',
  transport: '交通', housing: '住房', infrastructure: '基建', city: '城市', retail: '零售',
  consumer: '消费', food: '食品', luxury: '奢侈品', travel: '旅行', tourism: '旅游',
  hospitality: '酒店航旅', lifestyle: '生活方式', wealth: '财富',
  sports: '体育', football: '足球', basketball: '篮球', tennis: '网球', motorsport: '赛车', esports: '电竞',
  culture: '文化', animation: '动漫', film: '影视', games: '游戏', live: '直播', streaming: '流媒体', streamer: '主播', variety: '综艺', music: '音乐',
}

/**
 * 专题名的展示用省略：超长时优先在标点处截断（保留前面的专名，如
 * "巴以冲突：停火谈判…" → "巴以冲突"），否则硬截断加省略号。 */
export function shortTitle(title: string, max = 14): string {
  const t = title.trim()
  if (t.length <= max) return t
  const cut = t.search(/[：:，,。；;—–\-·|（(「]/)
  if (cut >= 3 && cut <= max) return t.slice(0, cut)
  return `${t.slice(0, max - 1)}…`
}

/** Color resolves from the top-level segment so sub-tags inherit their industry color. */
export function colorForTag(tag: string): string {
  const root = tag.split('.')[0]
  return (
    TAG_COLORS[tag] ??
    TAG_COLORS[root] ??
    'text-ink2 border-ink2/40'
  )
}

/** Hierarchical match: parent filters match descendants; child filters do not match parents. */
export function tagMatches(filter: string, tag: string): boolean {
  return tag === filter || tag.startsWith(filter + '.')
}

// ─── Derived helpers ─────────────────────────────────────────────────────────

// 个股固定 8h 刷新；专题按紧急度映射（与服务端 materialize.mjs refreshSecondsForServer 同口径）。
// urgency 5 → 30m · 4 → 2h · 3 → 6h · 2 → 12h · 1 → 24h
export const STOCK_REFRESH_SECONDS = 8 * 3600

export function refreshSecondsFor(urgency: number, kind?: string): number {
  if (kind === 'stock') return STOCK_REFRESH_SECONDS
  return [0, 86400, 43200, 21600, 7200, 1800][urgency] ?? 21600
}

export function formatInterval(seconds: number): string {
  // 中文时间单位，与筛选器「24小时/7天/30天」口径一致（不再混用 min/h/d 英文缩写）。
  if (seconds < 90) return `${Math.round(seconds)} 秒`
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`
  let h = Math.floor(seconds / 3600)
  let m = Math.round((seconds % 3600) / 60)
  // 分钟四舍五入进位（如 2h + 59.6min → 「2 小时 60 分」），进位后归零（1h59m40s → 「2 小时」）。
  if (m >= 60) { h += 1; m = 0 }
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`
}

export function timeAgo(isoOrMs: string | number): string {
  const t = typeof isoOrMs === 'string' ? +new Date(isoOrMs) : isoOrMs
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return '刚刚'
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`
  return `${Math.floor(s / 86400)} 天前`
}

export function storyCredibility(story: Story): number {
  const all = story.events.flatMap((e) => e.sourceIds)
  if (!all.length) return 0
  return Math.round(all.reduce((a, id) => a + (getSource(id)?.score ?? 50), 0) / all.length)
}
