// BlueLine — image discovery and backfill for events/stories. Resolves og:image
// from source articles and supplements via mediastack. One-directional imports
// only (no cycle back into index/cron/structuring/router).

import { DAY_MS, fmtDay, usableImage, titleSimScore } from '../process/util.mjs'
import { MEDIASTACK_KEY, mediastackNews } from './retrieval.mjs'
import { MS_IMAGE_BACKFILL_ENABLED, msUnderSoftCap } from '../../shared/metering.mjs'
import { resolveArticleUrl, fetchReadable } from './quotes.mjs'

export async function enrichArticleImages(articles, { max = 24 } = {}) {
  const targets = (articles ?? [])
    .filter((a) => a?.url && !usableImage(a.image))
    .slice(0, max)
  let cursor = 0
  let filled = 0
  async function worker() {
    while (cursor < targets.length) {
      const a = targets[cursor++]
      try {
        a.browserUrl ??= a.url
        const resolved = await resolveArticleUrl(a.url)
        const out = await fetchReadable(resolved)
        const img = usableImage(out.image)
        if (img) {
          a.image = img
          filled++
        }
      } catch {
        /* image enrichment is best-effort */
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, () => worker()))
  const existing = (articles ?? []).filter((a) => usableImage(a.image)).length
  console.log(`[images] enriched ${filled}/${targets.length}; usable images now ${existing}/${articles?.length ?? 0}`)
  return articles
}

export async function imageForEvent({ title, date, sourceUrls = [], query, queryEn, useMediastack = true }) {
  for (const u of sourceUrls) {
    try {
      const resolved = await resolveArticleUrl(u)
      const out = await fetchReadable(resolved)
      const img = usableImage(out.image)
      if (img) return img
    } catch {
      /* try next source */
    }
  }
  const t = +new Date(date)
  const dateFrom = Number.isFinite(t) ? fmtDay(new Date(t - 3 * DAY_MS)) : undefined
  const dateTo = Number.isFinite(t) ? fmtDay(new Date(t + 4 * DAY_MS)) : undefined
  const terms = [title, queryEn, query].filter(Boolean).slice(0, 3)
  let best = null
  if (!useMediastack || !MEDIASTACK_KEY || !MS_IMAGE_BACKFILL_ENABLED || !msUnderSoftCap()) return null
  for (const term of terms) {
    try {
      const rows = await mediastackNews({
        keywords: String(term).split(/\s+/).slice(0, 8).join(' '),
        languages: 'zh,en',
        dateFrom,
        dateTo,
        limit: 50,
      })
      for (const r of rows) {
        const img = usableImage(r.image)
        if (!img) continue
        const score = titleSimScore(title, r.title)
        if (!best || score > best.score) best = { image: img, score }
      }
      if (best?.score >= 0.25) return best.image
    } catch {
      /* non-fatal */
    }
  }
  return best?.image ?? null
}
