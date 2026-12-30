import type { Story } from '@/types/news'
import { tagMatches } from '@/data/mockData'
import { globalRecord, type TrackRecord } from '@/modules/present/lib/signals'

/** 商品品类（战略商品钻取脊柱）——独立于 TAG_TAXONOMY（通用新闻行业字典），专注目标用户品类。
 * 品类映射一组 taxonomy 标签；点击钻取到 /forecast 按品类过滤预测。
 * 命中口径：kind='topic' 的 story（按故事自身 tags）
 * + 品类显式白名单（人工种子，见 AGRI_STOCKS）——见 categoryStoryIds 注释。
 * 注：贵金属与金属矿产共用 markets.resources 标签，暂不单独成类（数据模型缺品种级字段，
 * 品种级钻取需后端补「商品品种」字段，见 历史记录 ——该
 * docs 重组删除（fd4d590），本条仅为历史出处注记）。 */
export interface CommodityCategory {
  id: string
  label: string
  tags: string[]
}

export const COMMODITY_CATEGORIES: CommodityCategory[] = [
  { id: 'energy', label: '能源', tags: ['energy', 'fuels'] },
  { id: 'metals', label: '金属矿产', tags: ['markets.resources'] },
  { id: 'agriculture', label: '农产品', tags: ['agriculture', 'agriculture.commodities', 'agriculture.food'] },
  { id: 'geopolitics', label: '地缘', tags: ['security', 'diplomacy', 'humanitarian', 'middle-east', 'europe'] },
  { id: 'shipping', label: '航运物流', tags: ['trade', 'shipping', 'aviation'] },
  { id: 'finance', label: '金融', tags: ['finance', 'finance.banking', 'finance.crypto'] },
]

/** 农业品类显式白名单：
 * kind='stock' 的 story.tags 是服务端 assembleState 的事件标签聚合（实体无独立主体标签），
 * 按 tags 判定会把「事件提及农业」的非农业主体拉进品类—— 口径下 16 只命中里有 14 只
 * 是误挂（必和必拓/港交所/中国联通/联想/苏宁易购/藏格矿业/东航物流等，分析 实测）。
 * 农业语义明确的个股人工登记兜底；story id 为键（ticker/名称在注释）。
 * 选定与依据（以「故事/entities 农业语义明确」为准）：
 * - stock-002714-sz 牧原股份（002714.SZ）：生猪养殖——勾选候选，库内在册
 * - stock-2714-hk 牧原股份（2714.HK）：同一实体港股视图——保留两市场视图
 * - stock-600096-ss 云南云天化（600096.SS）：化肥（磷肥/尿素），农业投入品链
 * - stock-300268-sz 佳沃食品（300268.SZ）：水产/农渔食品加工（agriculture.food 自身标签）
 * - stock-2411-hk 百果园（2411.HK）：水果零售，农产品流通端（agriculture 自身标签）
 *勾选候选落地：牧原股份 002714.SZ 在库 ✓；隆平高科 000998.SZ 库内无该股（✗）——
 * 依兜底规则改选库内农业股（上述 3-6 家，云天化/佳沃/百果园为库内实际在册者）。
 * 明确排除（主体非农业，分析 误挂样例）：stock-bhp-ax（矿业）、stock-000408-sz（藏格矿业
 * =钾锂矿业主体）、stock-601156-ss（东航物流=航空物流主体）、IDX- 与 MACRO- 指数量类。
 * 守则：新增/删除白名单股必须同步 scripts/verify-ui.mjs 的 AGRI_STOCKS 副本（双真源防回归）。 */
export const AGRI_STOCKS: string[] = [
  'stock-002714-sz',
  'stock-2714-hk',
  'stock-600096-ss',
  'stock-300268-sz',
  'stock-2411-hk',
]

/** 金属品类显式白名单（人工种子，「配」——与 AGRI_STOCKS 同机制）：
 * kind='stock' 的 story.tags 是事件标签聚合（见 AGRI_STOCKS 注释），按 tags 判定会把
 * 「事件提及金属」的非金属主体拉进品类——local /api/state 实测：非 topic × markets.resources
 * 标签 ≈ 200 只，含腾讯/阿里/港交所等金融主体（与农产品误挂同症状），故个股人工登记兜底。
 * 选定与依据（「库内 + 大宗链显著性」）：
 * - stock-bhp-ax 必和必拓（BHP.AX）：铁/铜全球双巨头，40 事件/4 待验证——链锚
 * - stock-rio-ax 力拓（RIO.AX）：铁矿石龙头（commodity-SPOT-IO 同链），40 事件/10 待验证
 * - stock-601899-ss 紫金矿业（601899.SS）：铜/金全球龙头，40 事件/6 待验证
 * - stock-1208-hk 五矿资源（1208.HK）：铜矿运营商（拉斯邦巴斯事故/暂停营运/中期业绩/
 * 锌精矿长协等矿端运营事件直供铜定价），12 事件/8 待验证
 * 排除（库内亦在册）：stock-000737-sz 北方铜业（000737.SZ）22 事件/6 待验证——实况取样
 * 均为董事会决议/计提减值/股东户数/募集资金说明等申报披露型，非矿端/定价信号，
 * 大宗链显著性不足；其余 ~200 只带 markets.resources 标签个股（含金融主体）一律白名单收窄。
 * 守则：新增/删除白名单股必须同步 scripts/verify-ui.mjs 的 METALS_STOCKS 副本（双真源防回归）。 */
export const METALS_STOCKS: string[] = [
  'stock-bhp-ax',
  'stock-rio-ax',
  'stock-601899-ss',
  'stock-1208-hk',
]

/** 品类显式个股白名单（人工种子）：key = 品类 id。agriculture + metals 已有种子
 *其余品类待补：
 * stock 视图按 tags 误挂情况能源（炼化/油运）/金融（券商/交易所）同一症状按同一机制——
 * 未补种品类先「专题-only」收窄。 */
const CATEGORY_STOCK_WHITELIST: Record<string, string[]> = {
  agriculture: AGRI_STOCKS,
  metals: METALS_STOCKS,
}

/** 某品类命中的专题/个股 id 集合：
 * 分类集合 = kind='topic' 的 story（专题类，按故事自身 tags 判定）∪ 品类显式白名单。
 * kind='stock' 一律不再按 tags 判定——stock.tags 是事件标签聚合（见 AGRI_STOCKS 注释），
 * 事件提及型降级为「相关」不计入品类命中。
 * 预期清理（农产品实况）： 16 只（14 只个股，其中 9 只误挂）→ 本口径 7 只
 * （2 专题 + 5 白名单股）；必和必拓/藏格矿业/港交所/联通/联想/苏宁易购/东航物流等 9 只出局
 * （上证指数 IDX-SSE 已随事件级标签并入排除出局——无自身农业标签）。
 * 副产品（如实播报）：其它品类 rail 数字同步收窄——金属 14 专题 + 4 白名单股
 * （METALS_STOCKS）、地缘 0 只、金融仅 IDX-DXY/MACRO-CN/MACRO-FED
 * （kind='topic' 的金融标签命中）。
 * 旧书签 /forecast?category=* 不命中 = 诚实降级（拾起即见空态/错位，不加重定向）。 */
export function categoryStoryIds(category: CommodityCategory, stories: Story[]): Set<string> {
  const whitelist = CATEGORY_STOCK_WHITELIST[category.id] ?? []
  const ids = new Set<string>()
  for (const s of stories) {
    if (s.kind === 'topic' && (s.tags ?? []).some((t) => category.tags.some((f) => tagMatches(f, t)))) {
      ids.add(s.id)
    }
  }
  for (const s of stories) {
    if (whitelist.includes(s.id)) ids.add(s.id)
  }
  return ids
}

/** 某品类的预测战绩（待验证 + 命中率），供品类 rail 徽章。 */
export function categoryRecord(category: CommodityCategory, stories: Story[]): TrackRecord {
  const ids = categoryStoryIds(category, stories)
  return globalRecord(stories.filter((s) => ids.has(s.id)))
}
