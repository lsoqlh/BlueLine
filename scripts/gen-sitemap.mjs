#!/usr/bin/env node
// sitemap.xml + robots.txt 生成器（唯一产出点；全量预渲染单）。
//
// 输入 = `dist/prerendered/manifest.json`（由 scripts/prerender-pages.mjs 落盘）——
// **不是**"再读一遍库"。原因：sitemap 里的每个 URL 都必须**真的有静态产物**，
// 否则等于把爬虫引向 SPA 空壳。manifest 是"本次真的产出成功了哪些页"的唯一清单；
// 以它为唯一输入，sitemap ⊆ 预渲染产物 这个不变式由构造保证，机检再独立复核一遍。
//
// lastmod 口径（B 段，硬要求）
//   · 专题页 = 该专题**最近一条事件日期**（库里的数据真源，由 prerender 写进 manifest.lastmod）；
//   · 事件页 = 该事件自身的发生日期；
//   · 静态页 = **不写 lastmod**——静态页没有"数据真源日期"可依，写构建时间就是冒充内容更新时间
//     （Google 明确会因此降低 lastmod 的可信度），宁缺勿假。
//   未来日（MACRO-* 日历条目）已在 prerender 侧压到今天。
//
// 输出：
//   dist/sitemap.xml   （Caddy file_server 直出；Content-Type 由扩展名决定）
//   dist/robots.txt    （同上；含 Sitemap: 绝对地址）
//
// 用法：node scripts/gen-sitemap.mjs [--root=<dir>]
// 退出码：0 = 生成成功；1 = 输入缺失/为空/自检不过（部署前置门会拦）。
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SITE_ORIGIN, SITEMAP_STATIC_ROUTES } from './lib/site-data.mjs'

const args = process.argv.slice(2)
const opt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : dflt
}
const SELF = fileURLToPath(import.meta.url)
const REPO = resolve(opt('root', join(SELF, '..', '..')))
const MANIFEST = join(REPO, 'dist', 'prerendered', 'manifest.json')
const SITEMAP = join(REPO, 'dist', 'sitemap.xml')
const ROBOTS = join(REPO, 'dist', 'robots.txt')

const die = (msg) => { console.error(`gen-sitemap: ✘ ${msg}`); process.exit(1) }

if (!existsSync(MANIFEST)) die(`缺少 ${MANIFEST} —— 先跑 npm run prerender（本脚本只消费它的产物清单）`)
const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'))
const allPages = manifest.pages ?? []
if (!allPages.length) die('manifest 里没有任何产物页（预渲染没产出？）')

// ── URL 集合 ────────────────────────────────────────────────────────────────
// 静态页 = **本脚本声明的固定清单**（`/` + SITEMAP_STATIC_ROUTES），逐条要求 manifest 里有产物；
// 动态页 = manifest 里 sitemap=true 的专题/事件页。
// 为什么静态页不靠 manifest 的 sitemap 标志：收尾把 `/` 接入时，旧清单里 `/` 还是
// sitemap=false；静态清单是约定声明，manifest 只负责"这一页真的产出了"，两者职责分开才不会
// 因为一份旧 manifest 静默漏掉首页。动态页集合仍完全由 manifest 决定（专题/事件由数据枚举）。
const HOME_ROUTE = '/'
const STATIC_ROUTES = [HOME_ROUTE, ...SITEMAP_STATIC_ROUTES]
const byRoute = new Map(allPages.map((p) => [p.route, p]))

// 静态页必须**全部**在产物清单里：漏一页说明预渲染失败/接线漂移，直接报错（不静默少列）。
const missingStatic = STATIC_ROUTES.filter((r) => !byRoute.has(r))
if (missingStatic.length) die(`sitemap 静态页缺产物：${missingStatic.join(' ')}`)
// 反向：manifest 声明 sitemap=true 的静态页必须在本脚本的静态清单里，否则会被本脚本静默漏掉。
const undeclaredStatic = allPages.filter((p) => p.kind === 'static' && p.sitemap === true && !STATIC_ROUTES.includes(p.route))
if (undeclaredStatic.length) die(`manifest 里 sitemap=true 的静态页未在 STATIC_ROUTES 声明：${undeclaredStatic.map((p) => p.route).join(' ')}`)

// 首页的 sitemap 提示（收尾约定）：priority 1.0 + changefreq daily。
// 其余页保持原样（不写 priority/changefreq，避免给爬虫制造无依据的优先级信号）。
const SITEMAP_HINTS = {
  [HOME_ROUTE]: { changefreq: 'daily', priority: '1.0' },
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const staticPages = STATIC_ROUTES.map((r) => byRoute.get(r))
const dynamicPages = allPages.filter((p) => p.sitemap === true && (p.kind === 'story' || p.kind === 'event'))
const order = [
  ...staticPages,
  ...dynamicPages.filter((p) => p.kind === 'story').sort((a, b) => cmp(b.lastmod ?? '', a.lastmod ?? '') || cmp(a.route, b.route)),
  ...dynamicPages.filter((p) => p.kind === 'event').sort((a, b) => cmp(b.lastmod ?? '', a.lastmod ?? '') || cmp(a.route, b.route)),
]
// 去重（同一 URL 只出现一次；重复 <loc> 会被 Search Console 判为 sitemap 噪声）
const seen = new Set()
const urls = order.filter((p) => (seen.has(p.url) ? false : (seen.add(p.url), true)))

const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const body = urls
  .map((p) => {
    const hints = SITEMAP_HINTS[p.route] ?? {}
    const parts = [`<loc>${escXml(p.url)}</loc>`]
    if (p.lastmod) parts.push(`<lastmod>${escXml(p.lastmod)}</lastmod>`)
    if (hints.changefreq) parts.push(`<changefreq>${hints.changefreq}</changefreq>`)
    if (hints.priority) parts.push(`<priority>${hints.priority}</priority>`)
    return `  <url>${parts.join('')}</url>`
  })
  .join('\n')
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${body}
</urlset>
`

const robots = `# Blue Line — ${SITE_ORIGIN}
# 生成器：scripts/gen-sitemap.mjs（sitemap 与本文件同源同轮产出，勿手改 dist 里的副本）
User-agent: *
Allow: /
# API 无 HTML 内容；/prerendered/ 是产物目录（同一内容已在 /story、/event 等 canonical URL 上），
# 放开会让同一页以两个 URL 被抓（重复内容）。
Disallow: /api/
Disallow: /prerendered/
# magic-link/账号页含一次性令牌，不应被抓取。
Disallow: /account/
# 静态资源（/assets/ 带内容哈希）、/logo.jpeg、/og-default.png 必须可抓：
# 爬虫与社交卡片都要取它们，误封会让 OG 卡与页面样式在抓取侧缺失。
Allow: /assets/
Allow: /logo.jpeg
Allow: /og-default.png
Sitemap: ${SITE_ORIGIN}/sitemap.xml
`

writeFileSync(SITEMAP, xml)
writeFileSync(ROBOTS, robots)

// ── 自检（生成即验，不把判断留给下游）─────────────────────────────────────────
const lastmods = urls.map((p) => p.lastmod).filter(Boolean)
const dist = {}
for (const d of lastmods) dist[d] = (dist[d] ?? 0) + 1
const top = Object.entries(dist).sort((a, b) => b[1] - a[1]).slice(0, 6)
const buildDay = (manifest.generatedAt ?? '').slice(0, 10)
console.log(`gen-sitemap: ${urls.length} 个 URL（静态 ${STATIC_ROUTES.length} + 专题 ${urls.filter((p) => p.kind === 'story').length} + 事件 ${urls.filter((p) => p.kind === 'event').length}）`)
console.log(`  sitemap -> ${SITEMAP}（${xml.length}B）`)
console.log(`  robots  -> ${ROBOTS}（${robots.length}B）`)
console.log(`  lastmod：${lastmods.length} 条有值 / ${urls.length - lastmods.length} 条无值（静态页刻意不写）`)
console.log(`  lastmod 分布（top）：${top.map(([d, n]) => `${d}×${n}`).join('  ')}`)
if (lastmods.length) {
  const allSame = new Set(lastmods).size === 1
  if (allSame && lastmods.length > 1) die(`全部 lastmod 相同（${lastmods[0]}）⇒ 疑似用构建时间冒充内容时间`)
  if (buildDay && lastmods.every((d) => d === buildDay)) die(`lastmod 全部等于构建日（${buildDay}）⇒ 调度禁止用构建时间冒充 lastmod`)
}
// 首页必须真的在 sitemap 里，且带约定要求的 priority/changefreq（收尾）。
const homeUrl = `${SITE_ORIGIN}${HOME_ROUTE}`
if (!urls.some((p) => p.route === HOME_ROUTE && p.url === homeUrl)) die(`sitemap 缺首页根 URL（${homeUrl}）`)
if (!xml.includes(`<loc>${escXml(homeUrl)}</loc>`)) die('sitemap 根 URL 的 <loc> 与 SITE_ORIGIN 不一致')
if (!/<priority>1\.0<\/priority>/.test(xml)) die('sitemap 首页缺 priority=1.0')
if (!/<changefreq>daily<\/changefreq>/.test(xml)) die('sitemap 首页缺 changefreq=daily')
if (!robots.includes(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`)) die('robots.txt 没写进 sitemap 绝对地址')
if (/Disallow:\s*\/(assets|logo\.jpeg|og-default\.png)/.test(robots)) die('robots.txt 误封了静态资源')
