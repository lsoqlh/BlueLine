/** 事件级置信度（传言治理）：不新增 DB 字段，按信源 tier 组合推导。
 * 高 = 官方/通讯社，或至少两个独立非传言来源；中 = 主流/国家媒体单一来源；
 * 低 = 只有 OSINT / rumor（或没有来源）。低置信事件不再进主时间线，移入 Rumor Watch。 */
import type { NewsEvent } from '@/types/news'
import { getSource } from '@/data/mockData'

export type EventConfidence = 'confirmed' | 'reported' | 'unverified'
const tiersOf = (ev: NewsEvent) => ev.sourceIds.map((id) => getSource(id)?.tier).filter(Boolean)
export function eventConfidence(ev: NewsEvent): EventConfidence {
  const tiers = tiersOf(ev)
  if (!tiers.length) return 'unverified'
  if (tiers.includes('official') || tiers.includes('wire')) return 'confirmed'
  const nonRumor = tiers.filter((t) => t !== 'rumor' && t !== 'osint')
  if (nonRumor.length >= 2) return 'confirmed'
  if (nonRumor.length === 1) return 'reported'
  return 'unverified'
}
export function isRumorOnly(ev: NewsEvent): boolean {
  const tiers = tiersOf(ev)
  // 只有**已知** OSINT/rumor 且没有任何更高层来源时才隔离；来源未注册（前端 registry 缺 id）
  // 不等于传言，不能把 204 条普通事件误关进 Rumor Watch。
  return tiers.length > 0 && tiers.every((t) => t === 'rumor' || t === 'osint')
}
export const CONFIDENCE_LABEL: Record<EventConfidence, string> = {
  confirmed: '已确认',
  reported: '报道中',
  unverified: '未经证实',
}
