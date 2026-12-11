// 幽灵实体归并的写路径治本映射（「裸代码要删/合并」的代码防线）。
// 数据层归并脚本只清存量，LLM 后续仍会输出幽灵代码——本映射在建实体/挂链/裁决前
// 把幽灵 ticker 重定向到真身 ref，杜绝复活。
//
// 归并来源：
//   第一批 scripts/merge-ghost-entities-20260827.mjs（BHP/RIO/NEM/BYDDF/FSUGY/LYSDY → 真身）
//   第二批 scripts/merge-ghost-entities-20260827-b2.mjs（BHP.JO/RIO.L/ELVR → 真身）
// 第三批 data-governance 归并（VMM.AX → VAU.AX）
// SFR.V 特例：与 SRAFF 同一公司（Sandfire Resources America Inc.，TSX-V 正身 /
// OTC 双代码）。两行数据层都保留 untrack 作链接 sink，写路径统一落 SRAFF——单一 sink
// 落点（「留一行 untrack 作链接 sink」）；配套 SRAFF 补 'SFR.V' 别名（否则映射后
// linkVerdict 对文本 "SFR.V" 判 reject、链接丢失）。
//
// 使用点（access.mjs 实体创建收口）：persistStockEntity / ensureCompanyEntity /
// writeEvent ticker 与 companies 通道。映射表只收录已由归并的幽灵对，新增
// 归并批次须同步在此登记。
export const TICKER_CANONICAL = {
  // ── 第一批（merge-ghost-entities-20260827）────────────────────────────────
  BHP: 'BHP.AX',
  RIO: 'RIO.AX',
  NEM: 'NEM.AX',
  BYDDF: '1211.HK',
  FSUGY: 'FMG.AX',
  LYSDY: 'LYC.AX',
  // ── 第二批（merge-ghost-entities-20260827-b2）─────────────────────────────
  'BHP.JO': 'BHP.AX',
  'RIO.L': 'RIO.AX',
  ELVR: 'ELV.AX',
  'SFR.V': 'SRAFF',
  // ── 第三批（data-governance归并）─────────────────────────────
  'VMM.AX': 'VAU.AX',
  // ── 第四批（data-governance归并）──────────────────────────
  '002008.SS': '002008.SZ', // 大族激光：002008 为深市票，.SS 后缀为错后缀幽灵
  //（08-31 fix-wrong-suffix 批的漏网行，本批并回 002008.SZ；深市 002xxx 一律无 .SS）
}

/** 幽灵 ticker → 真身 ref；无映射原样返回（幂等：真身再映射一次仍是自身）。 */
export function canonicalTicker(ticker) {
  if (typeof ticker !== 'string') return ticker
  const up = ticker.toUpperCase()
  return TICKER_CANONICAL[up] ?? ticker
}
