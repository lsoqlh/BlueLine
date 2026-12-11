/** 运维面板格式化工具（从旧 OpsPanel.tsx 抽出）。 */

export function fmtTime(value?: number | string | null): string {
  if (!value) return '无'
  const t = typeof value === 'number' ? value : +new Date(value)
  if (!Number.isFinite(t)) return '无'
  return new Date(t).toLocaleString('zh-CN')
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

export function fmtMoney(n?: number | null, currency = 'CNY'): string {
  if (n == null || !Number.isFinite(n)) return '待配置'
  return currency === 'CNY' ? `¥${n.toFixed(2)}` : `$${n.toFixed(2)}`
}

export function fmtRunway(days?: number | null): string {
  if (days == null || !Number.isFinite(days)) return '待配置'
  if (days >= 30) return `${(days / 30).toFixed(1)} 个月`
  if (days >= 1) return `${days.toFixed(1)} 天`
  return `${Math.max(0, days * 24).toFixed(1)} 小时`
}

export function fmtTokens(n?: number | null): string {
  const v = Number(n ?? 0)
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`
  if (v >= 1000) return `${(v / 1000).toFixed(1)}K`
  return String(v)
}

export function fmtPct(n?: number | null): string {
  if (n == null || !Number.isFinite(n)) return '无'
  return `${(n * 100).toFixed(1)}%`
}

export function countryName(code?: string) {
  if (!code || code === 'unknown') return '未知'
  try {
    return new Intl.DisplayNames(['zh-CN'], { type: 'region' }).of(code) ?? code
  } catch {
    return code
  }
}

export function deviceName(device?: string) {
  if (device === 'mobile') return '手机'
  if (device === 'tablet') return '平板'
  if (device === 'desktop') return '桌面'
  return device ?? '未知'
}
