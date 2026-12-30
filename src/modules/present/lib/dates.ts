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
/** 读者版长日期：`2026年12月14日`。纯日期保持日历语义；带时间的 ISO/Date/时间戳按读者本地时区取日。 */
export function fmtDateCN(raw: string | number | Date | null | undefined): string {
  const d = fmtDate(raw)
  if (!d) return ''
  return `${d.slice(0, 4)}年${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`
}

/** 读者版短日期：`12月14日`。用于列表与元信息。 */
export function fmtDateCNShort(raw: string | number | Date | null | undefined): string {
  const d = fmtDate(raw)
  if (!d) return ''
  return `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`
}

/** 读者版本地时间：`12月14日 23:20`。无有效时间时退回空串。 */
export function fmtDateTimeCN(raw: string | number | Date | null | undefined): string {
  if (raw == null || raw === '') return ''
  const d = raw instanceof Date ? raw : new Date(raw as string | number)
  if (!Number.isFinite(+d)) return ''
  const day = todayLocal(d)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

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
