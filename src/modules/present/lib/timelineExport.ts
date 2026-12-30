import type { NewsEvent, Story } from '../../../types/news'

// 单次快照覆盖完整时间线。内容和来源都来自该回执，避免将网页中的旧行混入导出。
export async function fetchTimelineSnapshot(id: string, signal?: AbortSignal) {
  const r = await fetch(`/api/story/${encodeURIComponent(id)}/events`, { cache: 'no-store', signal })
  if (!r.ok) throw new Error(`时间线读取失败（HTTP ${r.status}）`)
  const data = await r.json()
  const events: NewsEvent[] = data?.events
  if (data?.id !== id || !data.eventRevision || !Array.isArray(events) ||
      data.eventTotal !== events.length || new Set(events.map((e) => e.id)).size !== events.length) {
    throw new Error('时间线不完整，已停止导出，请重试。')
  }
  return { events, revision: String(data.eventRevision) }
}

function text(value: string) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/([\\`*_[\]<>])/g, '\\$1')
}

function link(name: string, url?: string) {
  const label = text(name)
  if (!url || !/^https?:\/\//i.test(url)) return label
  try {
    const href = new URL(url).href.replace(/\(/g, '%28').replace(/\)/g, '%29')
    return `[${label}](${href})`
  } catch { return label }
}

export function timelineMarkdown(story: Story, events: NewsEvent[], revision: string,
  tagLabel: (id: string) => string, sourceName: (id: string) => string | undefined) {
  const lines = [
    `# ${text(story.title)}`, '', `> ${text(story.dek)}`, '',
    `- 行业标签：${story.tags.map(tagLabel).map(text).join('、')}`,
    `- 事件数量：${events.length}`,
    `- 时间线版本：${text(revision)}`,
    `- 导出时间：${new Date().toISOString()}`, '', '---', '',
  ]
  for (const ev of events) {
    lines.push(`## ${text(ev.date)} · ${text(ev.title)}`, '', `事件编号：${text(ev.id)}`, '', text(ev.summary), '')
    if (ev.correction) lines.push(`已更正：${text(ev.correction)}`, '')
    const sources = ev.sources?.length ? ev.sources : ev.sourceIds.map((id) => ({ id, name: sourceName(id) ?? id, url: undefined }))
    if (sources.length) lines.push(`来源：${sources.map((s) => link(s.name || sourceName(s.id) || s.id, s.url)).join(' · ')}`, '')
  }
  return lines.join('\n')
}
