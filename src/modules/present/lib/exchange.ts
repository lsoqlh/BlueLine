/**
 * 交易所判定：Yahoo 式 ticker → 交易所（前端三页面共用：首页 / 市场页 / 预测页）。
 * 站内 DB/API 永远只存 Yahoo 式 ticker（datapro 的 .SS/.SH 映射只发生在 server 边界），
 * 因此这里的后缀口径与后端一致。绝不要从 stock-<slug> id 反推 ticker（有损）——
 * 个股 story 的 tickers[0] 就是自己。 */

export type Exchange = 'us' | 'hk' | 'cn' | 'au' | 'other'

/** 交易所选项（展示顺序：四大交易所 + 其他；id 即判定函数输出）。 */
export const EXCHANGE_OPTIONS: { id: Exchange; label: string }[] = [
  { id: 'us', label: '美股' },
  { id: 'hk', label: '港股' },
  { id: 'cn', label: 'A股' },
  { id: 'au', label: '澳股' },
  { id: 'other', label: '其他' },
]

export function exchangeLabel(ex: Exchange): string {
  return EXCHANGE_OPTIONS.find((o) => o.id === ex)?.label ?? ex
}

/**
 * Yahoo 式 ticker → 交易所。
 * - 无点后缀（bare，如 TSLA / NVDA）：美股
 * - .HK：港股；.SS / .SZ：A股（合并一档）；.AX：澳股
 * - 其余点后缀（.T/.L/.TO/.NS/.KS/.DE/.PA/.V/.ST/.A/.B 等）：其他
 * - 容错：空值返回 null；含 -、=、空格、_ 的非股票码（SPOT-XX 现货码、GC=F 期货、nf_ 等）返回 'other'，不误判为美股 */
export function exchangeOf(ticker: string | null | undefined): Exchange | null {
  if (!ticker) return null
  const t = ticker.trim().toUpperCase()
  if (!t) return null
  if (/[^A-Z0-9.]/.test(t)) return 'other' // 期货/现货/复合码，不是单一股票
  const dot = t.lastIndexOf('.')
  if (dot === -1) return 'us'
  const suffix = t.slice(dot + 1)
  if (suffix === 'HK') return 'hk'
  if (suffix === 'SS' || suffix === 'SZ') return 'cn'
  if (suffix === 'AX') return 'au'
  return 'other'
}

export type CurrencyCode = 'CNY' | 'HKD' | 'AUD' | 'USD'

/**
 * ticker → 计价币种（市值等金额缀）。
 * 与 exchangeOf 同源后缀口径（不另立映射表）：.SS/.SZ→CNY、.HK→HKD、.AX→AUD、
 * 裸码→USD（站内无 .US 后缀；裸码按美股口径——行情源 Yahoo/datapro 对裸码的市值
 * 本就是美元计价，标 USD 与数据源一致）、其余后缀（.T/.L/.TO/.NS 等）→ null。
 * 返回 null = 不标币种（诚实：站内无该市场币种映射，不猜）。
 * 非股票码（SPOT-* 现货、nf_ 期货）→ null（exchangeOf 归 'other'；这类 ref 无市值展示）。 */
export function currencyOf(ticker: string | null | undefined): CurrencyCode | null {
  switch (exchangeOf(ticker)) {
    case 'cn': return 'CNY'
    case 'hk': return 'HKD'
    case 'au': return 'AUD'
    case 'us': return 'USD'
    default: return null
  }
}

/**
 * 金额文本后追加计价币种（市值三处/可比行共用单点）：
 * `2781.17 亿` → `2781.17 亿 · CNY`。分隔用「 · 」带 gap（不改字号/字体/着色——
 * 调用方原样保留自身 class）；值缺失（null/空串）或市场无币种映射 → 原样返回
 * （不猜、不占位：'.T/.L' 等其他市场与 SPOT-* 商品 ref 不标币种）。 */
export function withCurrency(
  text: string | null | undefined,
  ticker: string | null | undefined,
): string | null {
  if (text == null || text === '') return null
  const ccy = currencyOf(ticker)
  return ccy ? `${text} · ${ccy}` : text
}
