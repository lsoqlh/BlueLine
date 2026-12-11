// 主题标签字典（单一事实来源）。
//
// 历史上这份字典在三处各写了一份：src/data/mockData.ts 的 TAG_TAXONOMY/TAG_LABELS、
// server/index.mjs 的 SERVER_TAXONOMY。三者容易漂移（例如服务端出现 security.legal，
// 前端没有对应中文）。本文件合并它们，供服务端、迁移脚本、前端共享。
//
// 标签是点路径，parent 由路径前缀隐式表达：'medical.device' 的 parent 是 'medical'。
// 一级标签 parent=null。

/** @type {{industry:string,label:string,tags:string[]}[]} */
export const TAG_GROUPS = [
  { industry: 'geopolitics', label: '地缘政治与安全', tags: ['security', 'diplomacy', 'humanitarian', 'middle-east', 'europe'] },
  { industry: 'politics', label: '政治与公共事务', tags: ['politics', 'politics.election', 'politics.policy', 'politics.law'] },
  { industry: 'finance', label: '金融', tags: ['finance', 'finance.banking', 'finance.crypto', 'finance.macro'] },
  { industry: 'markets', label: '经济与市场', tags: ['markets', 'markets.resources', 'markets.index'] },
  { industry: 'energy', label: '能源与大宗商品', tags: ['energy', 'fuels'] },
  { industry: 'logistics', label: '贸易与物流', tags: ['trade', 'shipping', 'aviation'] },
  { industry: 'manufacturing', label: '制造业', tags: ['manufacturing', 'manufacturing.supply-chain', 'manufacturing.autos'] },
  // 注：'education.research' 只挂 education 组（去重——原 tech/education 两组各一次，
  // 使 TAXONOMY 出现重复项；归属按 slug 根 education，前端 TAG_TAXONOMY 副本待收敛单同步）。
  { industry: 'tech', label: '科技科研', tags: ['tech', 'tech.ai', 'tech.chips', 'tech.quantum', 'tech.robotics', 'tech.space', 'tech.cyber', 'science', 'science.ai', 'science.physics', 'science.bio', 'science.climate'] },
  { industry: 'medical', label: '医药与健康', tags: ['medical', 'medical.device', 'medical.device.diabetes', 'medical.device.cgm', 'medical.device.insulin-pump', 'medical.pharma', 'medical.regulation'] },
  { industry: 'sports', label: '体育', tags: ['sports', 'sports.football', 'sports.basketball', 'sports.tennis', 'sports.motorsport', 'sports.esports'] },
  { industry: 'society', label: '社会与民生', tags: ['society', 'society.livelihood', 'society.labor', 'society.crime', 'society.transport'] },
  { industry: 'realestate', label: '地产与城市', tags: ['realestate', 'realestate.housing', 'realestate.infrastructure', 'realestate.city'] },
  { industry: 'consumer', label: '消费与零售', tags: ['consumer', 'consumer.retail', 'consumer.food', 'consumer.luxury'] },
  { industry: 'agriculture', label: '农业', tags: ['agriculture', 'agriculture.food', 'agriculture.commodities'] },
  { industry: 'education', label: '教育', tags: ['education', 'education.policy', 'education.research'] },
  { industry: 'climate', label: '气候与环境', tags: ['climate'] },
  { industry: 'travel', label: '旅行与生活方式', tags: ['travel', 'travel.tourism', 'travel.hospitality', 'lifestyle', 'lifestyle.wealth'] },
  { industry: 'culture', label: '娱乐文化', tags: ['culture', 'culture.animation', 'culture.film', 'culture.games', 'culture.games.live', 'culture.variety', 'culture.music'] },
  // 地域/层级维度：与题材域正交的第四个维度——宏观/国家/区域/地方四档。
  // 这里只登记四个**档位**标签（closed set）；具体产地/区域节点走下方独立导出 GEO_REGIONS，
  // 不混进本结构——节点的形状是 { label_zh, aliases, scope, parent }，与题材分组不同构，
  // 塞进来会让 tagLabel / isAcceptedEventTag / 迁移脚本对 'geo.*' 的语义失去定义。
  { industry: 'scope', label: '地域层级', tags: ['scope.macro', 'scope.national', 'scope.regional', 'scope.local'] },
]

/** 扁平标签路径数组（LLM taxonomy 提示用）。 */
export const TAXONOMY = TAG_GROUPS.flatMap((g) => g.tags)

/** 中文标签。 */
export const TAG_LABELS = {
  security: '安全', diplomacy: '外交', humanitarian: '人道', 'middle-east': '中东', europe: '欧洲',
  politics: '政治', 'politics.election': '选举', 'politics.policy': '公共政策', 'politics.law': '法律司法',
  finance: '金融', 'finance.banking': '银行', 'finance.crypto': '加密', 'finance.macro': '宏观政策',
  markets: '市场', 'markets.resources': '矿产资源', 'markets.index': '股指', energy: '能源', fuels: '燃油',
  trade: '贸易', shipping: '航运', aviation: '航空',
  manufacturing: '制造', 'manufacturing.supply-chain': '供应链', 'manufacturing.autos': '汽车',
  tech: '科技', 'tech.ai': 'AI', 'tech.chips': '芯片', 'tech.quantum': '量子', 'tech.robotics': '机器人', 'tech.space': '航天', 'tech.cyber': '网络安全',
  science: '科学', 'science.ai': 'AI 研究', 'science.physics': '物理', 'science.bio': '生命科学', 'science.climate': '气候科学',
  medical: '医疗', 'medical.device': '医疗器械', 'medical.device.diabetes': '糖尿病器械', 'medical.device.cgm': 'CGM', 'medical.device.insulin-pump': '胰岛素泵', 'medical.pharma': '制药', 'medical.regulation': '医药监管',
  sports: '体育', 'sports.football': '足球', 'sports.basketball': '篮球', 'sports.tennis': '网球', 'sports.motorsport': '赛车', 'sports.esports': '电竞',
  society: '社会', 'society.livelihood': '民生', 'society.labor': '就业劳工', 'society.crime': '司法治安', 'society.transport': '交通',
  realestate: '地产城市', 'realestate.housing': '住房', 'realestate.infrastructure': '基建', 'realestate.city': '城市治理',
  consumer: '消费', 'consumer.retail': '零售', 'consumer.food': '食品消费', 'consumer.luxury': '奢侈品',
  agriculture: '农业', 'agriculture.food': '粮食', 'agriculture.commodities': '农产品',
  education: '教育', 'education.policy': '教育政策', 'education.research': '科研',
  climate: '气候',
  travel: '旅行', 'travel.tourism': '旅游', 'travel.hospitality': '酒店航旅', lifestyle: '生活方式', 'lifestyle.wealth': '财富生活',
  culture: '娱乐文化', 'culture.animation': '动漫', 'culture.film': '影视', 'culture.games': '游戏', 'culture.games.live': '游戏直播', 'culture.variety': '综艺', 'culture.music': '音乐',
  // 地域/层级四档：与上表题材标签同构，是 TAG_GROUPS 的 scope 组。
  'scope.macro': '宏观', 'scope.national': '国家', 'scope.regional': '区域', 'scope.local': '地方',
}

/**
 * 已知但未在 TAG_GROUPS 中正式列出的存量/AI 新叶子标签——保留并翻译，迁移时入库。
 * 这些是线上 LLM 实际生成过的标签，未及时回写到 TAG_GROUPS。后续会建立新叶子审核流程；
 * 在此之前先把它们登记为已知，避免迁移时被当成未知标签丢弃。
 */
export const EXTRA_TAG_LABELS = {
  'security.legal': '安全·法律司法',
  'security.crime': '安全·司法治安',
  'security.elections': '安全·选举',
  'security.judicial': '安全·司法',
  'tech.law': '科技·法律司法',
  'finance.law': '金融·法律司法',
  'finance.gambling': '金融·博彩',
  'medical.law': '医疗·法律司法',
  'medical.epidemiology': '流行病学',
  'medical.infectious-disease': '传染病',
  'aviation.space': '航空航天',
  'climate.flood': '气候·洪水',
  'diplomacy.elections': '外交·选举',
  'humanitarian.disaster': '人道·灾害',
  'manufacturing.infrastructure': '制造·基建',
  'markets.entertainment': '市场·娱乐',
}

/** 一段是否属于已知标签路径（含历史存量标签）。 */
export function isKnownTag(tag) {
  return typeof tag === 'string' && (TAG_LABELS[tag] != null || EXTRA_TAG_LABELS[tag] != null || TAXONOMY.includes(tag))
}

/** 已知的一级根标签集合（新叶子必须挂在这些根下，不允许新造顶层根）。 */
const KNOWN_ROOTS = new Set(
  [
    ...TAG_GROUPS.flatMap((g) => g.tags),
    ...Object.keys(EXTRA_TAG_LABELS),
  ].map((t) => t.split('.')[0]),
)

/**
 * 事件入库时接受的标签：已知标签，或形如 root[.…].new-leaf 的新叶子——
 * 只要第一段是已知一级根（discover/bootstrap 提示词允许 LLM 提新子标签，但禁止新顶层根）。
 * 这样消除了"专题标签不过滤、事件标签硬过滤"导致新叶子在事件层被丢弃的不一致。
 */
export function isAcceptedEventTag(tag) {
  if (typeof tag !== 'string' || !tag) return false
  if (isKnownTag(tag)) return true
  if (!tag.includes('.')) return false
  const root = tag.split('.')[0]
  return KNOWN_ROOTS.has(root)
}

/** 返回标签的父路径（一级标签返回 null）。 */
export function parentTag(tag) {
  if (typeof tag !== 'string' || !tag.includes('.')) return null
  return tag.slice(0, tag.lastIndexOf('.'))
}

/** 展示名：已知用中文，未知返回原 slug。 */
export function tagLabel(tag) {
  return TAG_LABELS[tag] ?? EXTRA_TAG_LABELS[tag] ?? tag
}

// ── 地域/层级词典─────────────────────────────────────
// 为什么独立成导出、不并进 TAG_GROUPS/TAXONOMY：地域节点的形状是
// { label_zh, aliases, scope, parent }（要承载别名与父链，供检索词表与事件打标用），
// 与题材标签的 { industry, label, tags } 不同构；混进去会让 isKnownTag/tagLabel/
// 迁移脚本对 'geo.*' 的处理失去明确语义，并给既有消费方（TAXONOMY.includes 过滤链）
// 引入非题材路径。层级**档位**本身仍然是正式标签（TAG_GROUPS 的 scope 组，四档 closed set）。
//
// 覆盖范围（本次只做 5 个试点品种的产业带，不做全国行政区全量字典）：
//   稀土 SPOT-REE 包头/赣州/凉山 · 锂 SPOT-LI 宜春/青海盐湖/四川锂辉石 ·
//   锑 SPOT-SB 娄底（冷水江·锡矿山）· 焦煤 SPOT-JM 吕梁/临汾 · 铁矿石 SPOT-IO 唐山/日照/连云港
//
// 不变式（临时校验脚本已断言）：
//   ① 每个节点的 scope ∈ SCOPE_TAGS；② parent 非空时必在 GEO_REGIONS 内（父链可解析）；
//   ③ COMMODITY_REGIONS 的每个 value 元素必在 GEO_REGIONS 内；
//   ④ 别名不做单字（'晋' 会命中福建晋江），避免误匹配。

/** 地域四档 scope 标签（顺序 = 由宏观到地方；与 TAG_GROUPS 的 scope 组同源）。 */
export const SCOPE_TAGS = ['scope.macro', 'scope.national', 'scope.regional', 'scope.local']

/**
 * 地域节点词典：id → { label_zh, aliases, scope, parent }。
 * id 形态 `geo.<国家>.<省>.<市>`（local 档四段；区域档到省；国家级三段；宏观档为 geo.global）。
 * @type {Record<string, {label_zh:string, aliases:string[], scope:string, parent:string|null}>}
 */
export const GEO_REGIONS = {
  // ── macro 档（宏观/全球）：唯一锚点，让"全球视角"也有可引用的节点 id ──
  'geo.global': { label_zh: '全球', aliases: ['全球', '国际市场', '海外'], scope: 'scope.macro', parent: null },

  // ── national 档（国家/部委）──
  'geo.cn': { label_zh: '中国', aliases: ['中国', '全国', '国内'], scope: 'scope.national', parent: 'geo.global' },

  // ── regional 档（区域/省）──
  'geo.cn.inner-mongolia': { label_zh: '内蒙古', aliases: ['内蒙古自治区', '内蒙'], scope: 'scope.regional', parent: 'geo.cn' },
  'geo.cn.jiangxi': { label_zh: '江西', aliases: ['江西省'], scope: 'scope.regional', parent: 'geo.cn' },
  'geo.cn.sichuan': { label_zh: '四川', aliases: ['四川省'], scope: 'scope.regional', parent: 'geo.cn' },
  'geo.cn.qinghai': { label_zh: '青海', aliases: ['青海省'], scope: 'scope.regional', parent: 'geo.cn' },
  'geo.cn.hunan': { label_zh: '湖南', aliases: ['湖南省'], scope: 'scope.regional', parent: 'geo.cn' },
  'geo.cn.shanxi': { label_zh: '山西', aliases: ['山西省'], scope: 'scope.regional', parent: 'geo.cn' },
  'geo.cn.hebei': { label_zh: '河北', aliases: ['河北省'], scope: 'scope.regional', parent: 'geo.cn' },
  'geo.cn.shandong': { label_zh: '山东', aliases: ['山东省'], scope: 'scope.regional', parent: 'geo.cn' },
  'geo.cn.jiangsu': { label_zh: '江苏', aliases: ['江苏省'], scope: 'scope.regional', parent: 'geo.cn' },

  // ── local 档（地方/市·县·矿区）：本次 5 个试点品种的 13 个产业带节点 ──
  // 稀土
  'geo.cn.inner-mongolia.baotou': { label_zh: '包头', aliases: ['包头市', '包头稀土高新区', '白云鄂博', '白云鄂博矿区'], scope: 'scope.local', parent: 'geo.cn.inner-mongolia' },
  'geo.cn.jiangxi.ganzhou': { label_zh: '赣州', aliases: ['赣州市', '赣南', '赣州稀土', '龙南'], scope: 'scope.local', parent: 'geo.cn.jiangxi' },
  'geo.cn.sichuan.liangshan': { label_zh: '凉山', aliases: ['凉山州', '凉山彝族自治州', '冕宁', '牦牛坪'], scope: 'scope.local', parent: 'geo.cn.sichuan' },
  // 锂
  'geo.cn.jiangxi.yichun': { label_zh: '宜春', aliases: ['宜春市', '宜春锂电', '宜丰', '奉新'], scope: 'scope.local', parent: 'geo.cn.jiangxi' },
  'geo.cn.qinghai.golmud': { label_zh: '格尔木', aliases: ['格尔木市', '察尔汗', '察尔汗盐湖', '东台吉乃尔'], scope: 'scope.local', parent: 'geo.cn.qinghai' },
  'geo.cn.sichuan.ganzi': { label_zh: '甘孜', aliases: ['甘孜州', '甘孜藏族自治州', '甲基卡', '康定', '雅江'], scope: 'scope.local', parent: 'geo.cn.sichuan' },
  'geo.cn.sichuan.aba': { label_zh: '阿坝', aliases: ['阿坝州', '阿坝藏族羌族自治州', '可尔因', '马尔康', '金川'], scope: 'scope.local', parent: 'geo.cn.sichuan' },
  // 锑
  'geo.cn.hunan.loudi': { label_zh: '娄底', aliases: ['娄底市', '冷水江', '冷水江市', '锡矿山'], scope: 'scope.local', parent: 'geo.cn.hunan' },
  // 焦煤
  'geo.cn.shanxi.lvliang': { label_zh: '吕梁', aliases: ['吕梁市', '孝义', '柳林', '离石'], scope: 'scope.local', parent: 'geo.cn.shanxi' },
  'geo.cn.shanxi.linfen': { label_zh: '临汾', aliases: ['临汾市', '洪洞', '乡宁', '霍州'], scope: 'scope.local', parent: 'geo.cn.shanxi' },
  // 铁矿石（产地 + 接卸港）
  'geo.cn.hebei.tangshan': { label_zh: '唐山', aliases: ['唐山市', '唐山港', '京唐港', '曹妃甸', '迁安'], scope: 'scope.local', parent: 'geo.cn.hebei' },
  'geo.cn.shandong.rizhao': { label_zh: '日照', aliases: ['日照市', '日照港', '岚山'], scope: 'scope.local', parent: 'geo.cn.shandong' },
  'geo.cn.jiangsu.lianyungang': { label_zh: '连云港', aliases: ['连云港市', '连云港港', '赣榆'], scope: 'scope.local', parent: 'geo.cn.jiangsu' },
}

/**
 * 品种 → 产地映射（键 = 站内商品实体 ref，value = GEO_REGIONS 的 id 列表）。
 * 口径 = 该品种的**主产地/主接卸地**（生产端与物流端并列），不是"凡是这个省都算"。
 * @type {Record<string, string[]>}
 */
export const COMMODITY_REGIONS = {
  // 稀土：包头（轻稀土·白云鄂博）/ 赣州（中重稀土·离子型）/ 凉山（冕宁牦牛坪）
  'SPOT-REE': ['geo.cn.inner-mongolia.baotou', 'geo.cn.jiangxi.ganzhou', 'geo.cn.sichuan.liangshan'],
  // 锂：宜春（锂云母）/ 青海格尔木·察尔汗（盐湖）/ 四川甘孜·甲基卡、阿坝·可尔因（锂辉石）
  'SPOT-LI': ['geo.cn.jiangxi.yichun', 'geo.cn.qinghai.golmud', 'geo.cn.sichuan.ganzi', 'geo.cn.sichuan.aba'],
  // 锑：娄底冷水江·锡矿山（全球最大锑矿带）
  'SPOT-SB': ['geo.cn.hunan.loudi'],
  // 焦煤：吕梁（孝义/柳林）/ 临汾（乡宁/洪洞）
  'SPOT-JM': ['geo.cn.shanxi.lvliang', 'geo.cn.shanxi.linfen'],
  // 铁矿石：唐山（迁安/曹妃甸接卸）/ 日照港 / 连云港港
  'SPOT-IO': ['geo.cn.hebei.tangshan', 'geo.cn.shandong.rizhao', 'geo.cn.jiangsu.lianyungang'],
}

// ── 标签占比投票（治幻觉）────────────────────────────────────────────────────
// 频道归类之前用「story.tags + 全部事件 tags 做 OR」，导致 1 条事件被 LLM 误标
// finance.crypto 就把 87 条 sports 事件的 UFC 专题拖进金融频道。改为「占比投票」：
// 统计二级标签（tag.split('.')[0]，即根标签）占比，top1 >= 50% 取 {top1}，否则取
// 所有占比 >= 20% 的根（数量不限）。纯函数、前后端同口径。

/**
 * 计算一个专题/个股的「主属性集合」（根标签集合，占优投票）。
 * @param {{tags?: string[], events?: {tags?: string[]}[]}} story 兼容 Story 形状的对象。
 * @returns {Set<string>} 占优的根标签集合；无标签时返回空集合。
 */
export function storyTagAttributes(story) {
  const counts = new Map()
  let total = 0
  const tally = (t) => {
    if (typeof t !== 'string' || !t) return
    const root = t.split('.')[0]
    counts.set(root, (counts.get(root) ?? 0) + 1)
    total += 1
  }
  for (const t of story?.tags ?? []) tally(t)
  for (const ev of story?.events ?? []) for (const t of ev?.tags ?? []) tally(t)
  if (!total) return new Set()
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1])
  const out = new Set()
  if (ranked[0][1] / total >= 0.5) {
    out.add(ranked[0][0])
  } else {
    for (const [root, n] of ranked) if (n / total >= 0.2) out.add(root)
  }
  return out
}

/** 不可预测的顶层根标签：体育/娱乐文化/生活方式类消费内容不生成预测（纯代码闸门，不耗 LLM）。 */
export const NON_FORECASTABLE_ROOTS = new Set(['sports', 'culture', 'lifestyle', 'entertainment'])

/**
 * 「公司/行业」根标签白名单（比亚迪F1案治本）：封禁判据改为「只封
 * 纯赛事/纯娱乐事件」——事件带 banned 根标签（sports/culture/lifestyle/entertainment）
 * 时，若同时带任何公司/行业根标签（事件核心是公司投资/参与/布局/涉足某领域的行为），
 * 不计入封禁（公司类事件有可预测的后续——资本/产能/合作动向，不该因话题标签被封）。
 * 白名单口径：TAG_GROUPS 中 industry 语义的根；不含 politics/security/society/climate/
 * humanitarian/diplomacy 等社会/政治/环境根（这些不算公司行为语义）。
 */
export const COMPANY_INDUSTRY_ROOTS = new Set([
  'finance', 'markets', 'energy', 'fuels', 'trade', 'shipping', 'aviation',
  'manufacturing', 'tech', 'science', 'medical', 'realestate', 'consumer',
  'agriculture', 'travel', 'education',
])

// ── 自然灾害闸门 ──────────────────────────────────────────────────────────────
// 地震/飓风/台风/野火/洪水/干旱等自然灾害结果不可预测（地震无法预测），不该进预测系统。
// 站内没有独立的「自然灾害」顶层根——它挂在两个宽根下：
//   climate（气候）：既含极端天气（洪水/野火/热浪），也含可预测的碳市场/能源转型商业事件；
//   humanitarian（人道）：既含地震/灾害伤亡，也含战争伤亡/移民/工业事故。
// 因此不能把整个 climate/humanitarian 根加入 NON_FORECASTABLE_ROOTS（会误伤商业预测）。
// 改用两层判据：① 明确的灾害子标签叶子（如 climate.flood / humanitarian.disaster）；
// ② 标题/摘要命中灾害关键词，且专题挂在 climate/humanitarian 根下——后者用来排除
// 「美国联邦裁员削弱野火扑救能力」这类标题提及野火、但核心是政策/劳工（根是 science.climate）
// 的可预测专题。个股（kind='stock'）标题是「XX（代码）个股动态」，不会命中关键词，价格预测不受影响。

/** 自然灾害子标签叶子（路径最后一段），未来 LLM 细分出 climate.flood 等标签时直接命中。 */
const NATURAL_DISASTER_LEAFS = new Set([
  'disaster', 'earthquake', 'tsunami', 'hurricane', 'typhoon', 'cyclone', 'tornado',
  'wildfire', 'bushfire', 'flood', 'drought', 'volcano', 'eruption', 'landslide', 'mudslide', 'storm',
])

/**
 * 标题/摘要里明确表示自然灾害的关键词（中英文）。不含「高温/热浪」——它们常与商业/体育
 * 事件混合（高温冲击奶酪融资、网球高温退赛），且不在用户列出的自然灾害类型内。
 */
const NATURAL_DISASTER_TERMS = [
  '地震', '海啸', '飓风', '台风', '热带风暴', '热带气旋', '龙卷风', '野火', '山火', '森林大火',
  '洪水', '洪灾', '暴雨', '强降雨', '干旱', '旱灾', '火山', '山体滑坡', '泥石流',
  'earthquake', 'tsunami', 'hurricane', 'typhoon', 'cyclone', 'tornado', 'tropical storm',
  'wildfire', 'bushfire', 'flood', 'drought', 'volcano', 'eruption', 'landslide', 'mudslide',
]

/** 灾害/天气根：标题命中灾害关键词时，只有专题挂在这些根下才判不可预测（排除政策/商业误伤）。 */
const DISASTER_ROOTS = new Set(['climate', 'humanitarian'])

function hasNaturalDisasterLeaf(tag) {
  if (typeof tag !== 'string' || !tag.includes('.')) return false
  return NATURAL_DISASTER_LEAFS.has(tag.slice(tag.lastIndexOf('.') + 1))
}

function titleHasNaturalDisaster(story) {
  const text = `${story?.title ?? ''} ${story?.dek ?? ''}`.toLowerCase()
  return NATURAL_DISASTER_TERMS.some((term) => text.includes(term))
}

/**
 * 事件级封禁标签判据（比亚迪F1案治本）：只封「纯赛事/纯娱乐」事件——
 * 任一标签根命中不可预测根 且 无任何公司/行业根标签 → 封禁；带公司/行业标签的
 * （事件核心是公司投资/参与/布局/涉足体育或娱乐领域的行为）不计入封禁。
 * 灾害类判据不变：命中自然灾害子标签叶子仍无条件封禁（与公司标签无关，灾害结果不可预测）。
 * 注意：必须扫完整个 tags 数组再判定——公司标签可能出现在 banned 标签之后。
 */
function eventHasBannedTag(ev) {
  const tags = (ev?.tags ?? []).filter((t) => typeof t === 'string' && t)
  let hasBannedRoot = false
  let hasCompanyRoot = false
  for (const t of tags) {
    if (hasNaturalDisasterLeaf(t)) return true
    const root = t.split('.')[0]
    if (NON_FORECASTABLE_ROOTS.has(root)) hasBannedRoot = true
    else if (COMPANY_INDUSTRY_ROOTS.has(root)) hasCompanyRoot = true
  }
  return hasBannedRoot && !hasCompanyRoot
}

/**
 * story.tags 顶层（tag.split('.')[0]）是否命中不可预测根，或是否属自然灾害。
 * 只看专题层标签，不做占比投票。
 *
 * 公司/行业标签豁免（比亚迪F1案治本，事件级判据同口径）：banned 根
 * 标签（sports/culture/lifestyle/entertainment）只有在「无任何公司/行业根标签」时
 * 才封禁——公司类事件即使涉及赛事/娱乐话题也可预测。
 *
 * 个股（kind='stock'）钝化（多行业试跑缺陷修复）：个股 tags 是事件标签并集，
 * 单条历史错标（实锤：BAC 一条 2026-02「美林顾问入选榜单」标 lifestyle.wealth 冻结整行
 * 历史预测）不应永久冻结整个公司的预测。个股改为事件级判据：封禁标签需 ≥2 条事件，
 * 或出现在近 30 天；topic 判定不变。个股标题是「XX（代码）个股动态」，标题灾害关键词
 * 检查对个股本就无意义（个股事件级灾害叶子标签仍按同一钝化口径计数）。
 * kind 判据与 stock-topics.mjs storyKindOf 同口径（不引 import，避免模块间新依赖）。
 * @param {{kind?: string, id?: string, tags?: string[], title?: string, dek?: string, events?: {date?: string, tags?: string[]}[]}} story 兼容 Story 形状的对象。
 * @returns {boolean}
 */
export function isNonForecastable(story) {
  const isStock = story?.kind === 'stock' || (typeof story?.id === 'string' && story.id.startsWith('stock-'))
  if (isStock && Array.isArray(story.events) && story.events.length > 0) {
    let banned = 0
    for (const ev of story.events) {
      if (!eventHasBannedTag(ev)) continue
      banned += 1
      if (banned >= 2) return true
      const d = +new Date(ev?.date)
      if (Number.isFinite(d) && Date.now() - d <= 30 * 86_400_000) return true
    }
    return false
  }
  const tags = (story?.tags ?? []).filter((t) => typeof t === 'string')
  let hasBannedRoot = false
  let hasCompanyRoot = false
  for (const t of tags) {
    if (hasNaturalDisasterLeaf(t)) return true
    const root = t.split('.')[0]
    if (NON_FORECASTABLE_ROOTS.has(root)) hasBannedRoot = true
    if (COMPANY_INDUSTRY_ROOTS.has(root)) hasCompanyRoot = true
  }
  if (hasBannedRoot && !hasCompanyRoot) return true
  const onDisasterRoot = tags.some((t) => DISASTER_ROOTS.has(t.split('.')[0]))
  if (onDisasterRoot && titleHasNaturalDisaster(story)) return true
  return false
}
