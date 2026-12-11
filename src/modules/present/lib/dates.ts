/** 日期格式化单点（全站日期格式统一）：
 * 渲染层只允许两种形态——YYYY-MM-DD（fmtDate）与 MM/DD（fmtDateMD）。
 * raw 可为 YYYY-MM-DD、带 T 的 ISO 串（如，取其日期部分——
 * 修复此前 .slice(5)/.replace 直接作用于 ISO 串产生的「09/04T05:18:00.000Z」拼接 bug）、
 * Date 对象；不可解析返回空串。时间/日子轴语义不得用本层（另有 各自的格式化器）。 */
import { todayLocal } from '@/modules/present/lib/utils'

export function fmtDate(raw: string | number | Date | null | undefined): string {
  if (raw == null || raw === '') return ''
  if (raw instanceof Date) return Number.isFinite(+raw) ? todayLocal(raw) : ''
  if (typeof raw === 'number') return Number.isFinite(raw) ? todayLocal(new Date(raw)) : ''
  const s = String(raw)
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]|$)/.exec(s)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  const d = new Date(s)
  return Number.isFinite(+d) ? d.toISOString().slice(0, 10) : ''
}

/** MM/DD（零填充）。纯日期保留日历语义；带时间的 ISO、Date 与时间戳按读者本地时区取日。 */
export function fmtDateMD(raw: string | number | Date | null | undefined): string {
  if (raw == null || raw === '') return ''
  let d = ''
  if (raw instanceof Date) {
    d = Number.isFinite(+raw) ? todayLocal(raw) : ''
  } else if (typeof raw === 'number') {
    d = Number.isFinite(raw) ? todayLocal(new Date(raw)) : ''
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    d = raw
  } else if (/^\d{4}-\d{2}-\d{2}[T ]/.test(raw)) {
    const instant = new Date(raw)
    d = Number.isFinite(+instant) ? todayLocal(instant) : ''
  } else {
    d = fmtDate(raw)
  }
  return d ? `${d.slice(5, 7)}/${d.slice(8)}` : ''
}
