// 商品回填的负向排除词表（零副作用纯数据模块，供回填脚本 + 噪音清理脚本共享）。
// 避免把 NEGATIVE_TERMS 定义在 backfill-commodity-history.mjs 里——那个文件主流程是顶层代码，
// scrub 一 import 就会连带执行整轮回填（blocking bug，终验发现）。
//
// 负向排除语义：标题命中这些下游/生活/盘面词时，视为「与该品种产业/投资/供需无关」，
// 直接判 irrelevant 摘除，不依赖 LLM 对「混合标题」（如「印度股市高开…原油跌 81.5」）的判断。

export const NEGATIVE_TERMS = {
  'SPOT-LI': ['锂离子电池', '锂电池', '充电宝', '移动电源', '磷酸铁锂', '固态电池', '电池火灾', '电池起火', '促销', 'ETF', '持仓', '路演', '演示材料'],
  'SPOT-CU': ['ETF', '持仓', '荐股', '值得关注', '买入', '盗窃', '失窃', '股市', '盘面', '股票'],
  'SPOT-OIL': ['印度股市', 'Sensex', 'Nifty', '卢比', '股市', 'GDP', '道指', '美股', '开盘', '盘面'],
  // 期货专题高频词护栏：gold/silver/coke 是普通英文词，
  // 标题命中这些生活/体育语境时判无关，省 LLM 富化预算。
  'SPOT-AU': ['金牌', 'gold medal', '奥运'],
  'SPOT-AG': ['银牌', 'silver medal'],
  'SPOT-JT': ['coca', 'cola', '可乐', '可口可乐'],
}

/** 标题是否命中该品种的负向词（成簇噪音）。 */
export function isNegativeHit(ref, title) {
  const terms = NEGATIVE_TERMS[ref] ?? []
  if (!terms.length) return false
  const t = String(title ?? '').toLowerCase()
  return terms.some((term) => t.includes(term.toLowerCase()))
}
