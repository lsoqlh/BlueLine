/** 日线/现货序列的近期趋势（纯函数，export 供离线单测）。
 *  priceKey 指定取值字段（商品 spot-daily 用 'price'）；缺省走个股口径 adjustedClose||close。
 *  返回 null = 有效 bar 不足 2 根；d5/d20 = 最近 bar 相对 5/20 根之前的涨跌幅（%）。 */
export function trendOfBars(bars, { short = 5, long = 20, priceKey = null } = {}) {
  const val = (b) => {
    const v = priceKey ? Number(b?.[priceKey]) : Number(b?.adjustedClose ?? b?.close)
    return Number.isFinite(v) && v > 0 ? v : null
  }
  const valid = (Array.isArray(bars) ? bars : [])
    .map((b) => ({ date: String(b?.date ?? '').slice(0, 10), v: val(b) }))
    .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date) && x.v != null)
    .sort((a, b) => a.date.localeCompare(b.date))
  if (valid.length < 2) return null
  const last = valid.at(-1)
  const back = (k) => (valid.length > k ? valid[valid.length - 1 - k].v : null)
  const pct = (v) => (v == null || v <= 0 ? null : ((last.v - v) / v) * 100)
  return { last: last.v, lastDate: last.date, n: valid.length, d5: pct(back(short)), d20: pct(back(long)) }
}
