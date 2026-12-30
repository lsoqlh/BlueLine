// 生成 dist/rss.xml（分发层）：最近 20 条可索引事件 + 全部专题列表。
// 只读 site-data（与 sitemap/prerender 同源）；不新增数据源，不发外链请求。
import { writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { loadSiteData, SITE_ORIGIN } from './lib/site-data.mjs'

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
const rfc = (d) => {
  const t = new Date(`${String(d).slice(0, 10)}T00:00:00Z`)
  return Number.isFinite(+t) ? t.toUTCString() : new Date().toUTCString()
}

const data = loadSiteData()
const items = [
  ...data.stories.slice(0, 10).map((s) => ({
    title: s.title, link: s.url, date: s.lastmod,
    desc: `${s.title}｜${s.eventCount} 条事件，${s.firstDate || '—'} 至 ${s.lastDate || '—'}`,
  })),
  ...data.events.map((e) => ({
    title: e.title, link: e.url, date: e.date,
    desc: e.summary || e.title,
  })),
].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 20)

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Blue Line · 专题与事件</title>
    <link>${SITE_ORIGIN}/</link>
    <description>Blue Line · 战略商品情报 · 公开复盘账本：专题、事件与公开预测复盘。</description>
    <language>zh-CN</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <atom:link href="${SITE_ORIGIN}/rss.xml" rel="self" type="application/rss+xml" />
    ${items.map((it) => `<item>
      <title>${esc(it.title)}</title>
      <link>${esc(it.link)}</link>
      <guid isPermaLink="true">${esc(it.link)}</guid>
      <pubDate>${rfc(it.date)}</pubDate>
      <description>${esc(it.desc)}</description>
    </item>`).join('\n    ')}
  </channel>
</rss>
`
mkdirSync(join('dist'), { recursive: true })
writeFileSync(join('dist', 'rss.xml'), xml)
console.log(`rss -> dist/rss.xml（${items.length} 条）`)
