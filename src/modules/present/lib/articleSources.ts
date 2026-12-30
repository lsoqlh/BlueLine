import { getSource } from '@/data/mockData'
import { isDataInjectSource, safeSourceUrl } from '@/modules/present/components/chips'
import type { NewsEvent } from '@/types/news'

/** Registry supplies metadata only. A URL belongs to one event and one source. */
export function articleSources(event: NewsEvent) {
  return [...new Set(event.sourceIds)].flatMap((id) => {
    const source = getSource(id)
    const article = event.sources?.find((entry) => entry.id === id)
    if (isDataInjectSource(source ?? { id })) return []
    return [{
      id, name: article?.name || source?.name || '名称未记录',
      tier: source?.tier ?? null, url: safeSourceUrl(article?.url),
    }]
  })
}

export function articleCoverage(event: NewsEvent) {
  const sources = articleSources(event)
  return {
    linked: sources.some((source) => source.url),
    official: sources.some((source) => source.tier === 'official'),
  }
}
