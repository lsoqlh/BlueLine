// 品种 → 商品专题（commodity-SPOT-*）钻取映射。
// 用途：让市场页（/markets）的期货/现货报价行在「有明确对应」时点进站内商品实体页。
// 数据干净优先：只列真正同义的品种，映射不上的保持不可点（不瞎链）。
// 易错点：Yahoo 的 SB=F 是白糖（Sugar），与站内锑实体 SPOT-SB（Antimony）撞缩写但不同物，不可映射。
// 专题 id 与 scripts/backfill-commodity-history.mjs 的 story.id 同口径（commodity-<ref>）。

/** 期货品种 symbol（src/data/quotes.ts COMMODITY_QUOTES）→ 商品实体 ref（server/ticker-entities.mjs COMMODITY_ENTITY_TERMS 键）。 */
export const COMMODITY_REF_BY_QUOTE_SYMBOL: Record<string, string> = {
  // ── 国内期货（新浪 nf_ 前缀）──
  'nf_JM0': 'SPOT-JM', // 焦煤
  'nf_J0': 'SPOT-JT', // 焦炭（避开 JM 撞车，ref 用 JT）
  'nf_I0': 'SPOT-IO', // 铁矿石
  'nf_RB0': 'SPOT-RB', // 螺纹钢
  'nf_LC0': 'SPOT-LI', // 碳酸锂 → 锂
  'nf_SI0': 'SPOT-SI', // 工业硅
  'nf_ZN0': 'SPOT-ZN', // 锌
  // ── 国际期货（Yahoo，COMEX 金属 + 能源/农产品）──
  'GC=F': 'SPOT-AU', // 黄金（GC 撞镓 GA，实体 ref 用元素符号 AU）
  'SI=F': 'SPOT-AG', // 白银（SI 撞工业硅，实体 ref 用元素符号 AG）
  'PL=F': 'SPOT-PT', // 铂金
  'PA=F': 'SPOT-PD', // 钯金
  'HG=F': 'SPOT-CU', // 铜
  'ALI=F': 'SPOT-AL', // 铝
  'CL=F': 'SPOT-OIL', // 原油
  'NG=F': 'SPOT-NG', // 天然气
  'ZC=F': 'SPOT-CORN', // 玉米
  'ZS=F': 'SPOT-SOY', // 大豆
  'ZW=F': 'SPOT-WH', // 小麦（ZW 撞钨 W，实体 ref 用 WH）
  'SB=F': 'SPOT-SUGAR', // 白糖（SB 撞锑，实体 ref 用 SUGAR）
  'CT=F': 'SPOT-COTTON', // 棉花
  'KC=F': 'SPOT-COFFEE', // 咖啡
}

/** 现货品种 name（server/quotes.mjs CCMN_SPOT_ITEMS 的 productSortName / 三大新源
 * COMMODITY_SPOT_SOURCES 的 label）→ 商品实体 ref。
 * 只列真正同义且 server 已定映射的品种（与 CCMN_SPOT_REF_BY_LABEL +
 * COMMODITY_SPOT_SOURCES 同口径）；专题页是否真实存在由调用方
 * （commodityStoryLinks）决定——映射只声明"同名同物"，无页自然不生成链接。
 * 刻意不映射：动力型磷酸铁锂（是锂的下游产品，SPOT-LI 负向排除词）、1#钴（无实体）、
 * 553#硅/441#硅（SPOT-SI 主序列由生意社工业硅独喂、ccmn 硅双口径混线纪律）。 */
export const COMMODITY_REF_BY_SPOT_NAME: Record<string, string> = {
  '金属锂': 'SPOT-LI',
  '电池级碳酸锂99.5%': 'SPOT-LI',
  '氧化镝': 'SPOT-REE',
  '氧化钕': 'SPOT-REE',
  '金属镨': 'SPOT-REE',
  '1#锑': 'SPOT-SB',
  '三氧化二锑99.8%': 'SPOT-SB',
  '1#铜': 'SPOT-CU',
  '钨粉': 'SPOT-W', // ccmn 钨粉
  '镓': 'SPOT-GA',
  '锗': 'SPOT-GE',
  '铟': 'SPOT-IN',
  'A00铝': 'SPOT-AL',
  '1#锌': 'SPOT-ZN',
  '0#锌': 'SPOT-ZN', // 同 ref 双标（与 server CCMN_SPOT_REF_BY_LABEL 同口径）
  '1#白银': 'SPOT-AG',
  '黄金': 'SPOT-AU',
  '钯金': 'SPOT-PD',
  // 三大品种新现货源（接入，与 server quotes.mjs COMMODITY_SPOT_SOURCES 同口径）
  '低硫主焦煤': 'SPOT-JM', // Mysteel 炼焦煤指数 LJM_DLZJM
  '铁矿石(澳)': 'SPOT-IO', // 生意社基准价（澳矿 61% 湿吨）
  'WTI 现货': 'SPOT-OIL', // FRED DCOILWTICO（Cushing 现货，滞后数日）
  '焦炭(市场价)': 'SPOT-JT', // 生意社基准价（焦炭）
  '螺纹钢(市场价)': 'SPOT-RB', // 生意社基准价（螺纹钢）
  '玉米(市场价)': 'SPOT-CORN', // 生意社基准价（玉米）
  '大豆(市场价)': 'SPOT-SOY', // 生意社基准价（大豆）
  '白糖(市场价)': 'SPOT-SUGAR', // 生意社基准价（白糖）
  '棉花(市场价)': 'SPOT-COTTON', // 生意社基准价（棉花）
  '工业硅(市场价)': 'SPOT-SI', // 生意社基准价（工业硅）
  'Henry Hub 现货': 'SPOT-NG', // FRED DHHNGSP
  'LBMA 铂金': 'SPOT-PT',
  'LBMA 黄金': 'SPOT-AU', // 美元第二序列（ccmn 人民币口径之外）
  'LBMA 白银': 'SPOT-AG',
  'LBMA 钯金': 'SPOT-PD',
  '咖啡(阿拉比卡期货)': 'SPOT-COFFEE', // Yahoo KC=F 期货锚
  '小麦(CBOT 期货)': 'SPOT-WH', // Yahoo ZW=F 期货锚
  '动力煤(市场价)': 'SPOT-THERMAL', // 生意社基准价（动力煤，uk prodetail-369）
}

/** ref → 商品专题 id。 */
export function commodityStoryId(ref: string): string {
  return `commodity-${ref}`
}

/** 期货和现货报价只链接到实际存在的商品专题。 */
export function commodityStoryLinks(stories: readonly { id: string }[]) {
  const ids = new Set(stories.map((s) => s.id).filter((id) => id.startsWith('commodity-SPOT-')))
  function href(ref?: string) {
    if (!ref) return null
    const id = commodityStoryId(ref)
    return ids.has(id) ? `/story/${id}` : null
  }
  return {
    quoteHref: (symbol: string) => href(COMMODITY_REF_BY_QUOTE_SYMBOL[symbol]),
    spotHref: (name: string) => href(COMMODITY_REF_BY_SPOT_NAME[name]),
  }
}
