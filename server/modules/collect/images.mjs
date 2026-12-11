// BlueLine — image discovery and backfill for events/stories. Resolves og:image
// from source articles and supplements via mediastack. One-directional imports
// only (no cycle back into index/cron/structuring/router).

import { DAY_MS, fmtDay, usableImage, titleSimScore, preferredStoryImage } from '../process/util.mjs'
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

export function imageBackfillWindowKey(date) {
  const t = +new Date(date)
  if (!Number.isFinite(t)) return 'unknown'
  const bucket = Math.floor(t / (30 * DAY_MS))
  return String(bucket)
}

export function imageBackfillWindowRange(events) {
  const times = events.map((ev) => +new Date(ev.date)).filter(Number.isFinite)
  if (!times.length) return {}
  return {
    dateFrom: fmtDay(new Date(Math.min(...times) - 3 * DAY_MS)),
    dateTo: fmtDay(new Date(Math.max(...times) + 4 * DAY_MS)),
  }
}

export async function fillImagesFromMediastackBatch(jobs, results) {
  if (!MEDIASTACK_KEY || !MS_IMAGE_BACKFILL_ENABLED || !msUnderSoftCap()) return { checked: 0, filled: 0, requests: 0 }
  const remaining = jobs.filter((job) => !results.has(job.ev.id))
  const groups = new Map()
  for (const job of remaining) {
    const key = `${job.story.id}:${imageBackfillWindowKey(job.ev.date)}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(job)
  }
  let checked = 0
  let filled = 0
  let requests = 0
  for (const groupJobs of groups.values()) {
    if (!msUnderSoftCap()) break
    const story = groupJobs[0].story
    const terms = [
      { kw: story.queryEn || story.title, languages: 'en' },
      { kw: story.query || story.title, languages: 'zh' },
    ].filter((x, i, arr) => x.kw && arr.findIndex((y) => String(y.kw).toLowerCase() === String(x.kw).toLowerCase()) === i)
    const { dateFrom, dateTo } = imageBackfillWindowRange(groupJobs.map((job) => job.ev))
    const candidates = []
    for (const term of terms) {
      if (!msUnderSoftCap()) break
      try {
        const rows = await mediastackNews({
          keywords: String(term.kw).split(/\s+/).slice(0, 10).join(' '),
          languages: term.languages,
          dateFrom,
          dateTo,
          limit: 100,
        })
        requests++
        candidates.push(...rows.filter((row) => usableImage(row.image)))
      } catch {
        /* batch image lookup is best-effort */
      }
    }
    if (!candidates.length) continue
    for (const job of groupJobs) {
      if (results.has(job.ev.id)) continue
      checked++
      let best = null
      for (const row of candidates) {
        const image = usableImage(row.image)
        if (!image) continue
        const score = titleSimScore(job.ev.title, row.title)
        const dateScore = Math.abs(+new Date(job.ev.date) - +new Date(row.seendate ?? 0)) <= 7 * DAY_MS ? 0.08 : 0
        const total = score + dateScore
        if (!best || total > best.score) best = { image, score: total }
      }
      if (best && best.score >= 0.18) {
        results.set(job.ev.id, best.image)
        filled++
      }
    }
  }
  return { checked, filled, requests }
}

export function storyLatestImage(story) {
  return preferredStoryImage(story.events ?? [], null) ?? [...(story.events ?? [])]
    .sort((a, b) => +new Date(b.date) - +new Date(a.date))
    .find((e) => usableImage(e.imageUrl))?.imageUrl ?? null
}
