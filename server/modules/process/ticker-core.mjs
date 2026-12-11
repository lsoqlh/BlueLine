// ticker 符号归一化单一真源（server结构审计 -A-1收敛：三份逐字同口径副本）。
//
// 收敛前副本：
//   - server/db/access.mjs 的 normalizeTicker（模块内函数，只收 string）
//   - server/materialize.mjs 的 normalizeTickerServer（导出，仅本文件消费，兼容 {symbol} 对象）
//   - src/modules/present/store/newsStore.tsx 的 normalizeTicker（前端；本次未动——待前端收敛单，届时 import 本模块）
//
// 分工（保证行为逐字节等价，零行为变化）：
//   - 本模块只承载「规范形态」本身：trim → 大写 → 长度/字符集校验 → 港股 5 位补零归一到 4 位；
//   - 入参提取口径留在调用点（access 只收 string；materialize/newsStore 兼容 {symbol} 对象），
//     用 normalizeTickerInput 统一该形态差异，不让提取语义渗进核心核。
//
// 规则：零 import（含零 node: 内建）——前端可直接 import（传递闭包干净，审计实测口径）。

/** 规范 ticker（trim/大写/长度与字符集校验/港股 5→4 位补零）；不可用返回 null。
 *  raw = 已提取的原始值（string | null | undefined；非 string 按 String(raw ?? '') 语义）。 */
export function normalizeTickerCore(raw) {
  let sym = String(raw ?? '').trim().toUpperCase()
  if (!sym || sym.length > 16) return null
  if (!/^[A-Z0-9.^=-]+(?:\.[A-Z]{1,4})?$/.test(sym)) return null
  // 港股权息 5 位（datapro 01211.HK）漏进库会与 Yahoo 4 位（1211.HK）重复成两个实体——
  // 剥前导零归一。只处理 >4 位数字基，不碰 0700.HK/0001.HK 这类本来就 4 位的。
  const hk = /^(\d+)\.HK$/.exec(sym)
  if (hk && hk[1].length > 4) sym = `${hk[1].replace(/^0+/, '').padStart(4, '0')}.HK`
  return sym
}

/** 兼容「string | { symbol }」两种历史入参形态的归一（materialize/newsStore 口径）。 */
export function normalizeTickerInput(t) {
  return normalizeTickerCore(typeof t === 'string' ? t : t?.symbol)
}
