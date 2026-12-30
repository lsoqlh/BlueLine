// 预渲染页的 SEO 头（title / description / OG / Twitter / canonical）单点生成 + 注入。
//
// 为什么在**产物落盘时**注入而不是改 React 页面（全量预渲染单）
//   ① `src/modules/present/pages/StoryPage.tsx`、`src/modules/present/components/Timeline.tsx` 是另一单的在改文件（本次禁改）；
// ② 专题页曾**不设** `document.title`（已补：StoryPage/EventPage 各自设置，且与产物逐字一致）
//      本模块仍按数据注入，因为**静态产物**不执行 React，逐页 title 只能由构建侧拼进 <head>；
//   ③ 注入发生在 `page.content()` 之后、落盘之前，纯字符串拼 `<head>`，不引入内联 script/style
//      （check-prerender-wiring 的 CSP 前置断言「零内联」仍成立）。
//
// 纪律（C 段）
//   · description 必须是**该页真实数据**（专题标题 + 事件条数 + 首末日期 + 最新事件标题），
//     不许全站一句通用文案 ⇒ 每页 description 由数据生成，机检断言「distinct 数 == 页数」；
//   · og:image 只允许**站内**可访问资源（默认 /og-default.png，随 build 进 dist）——
//     不热链媒体图（外链图会随源站防盗链/过期而烂掉，且把第三方域名写进自家 OG 卡）。
import { isMacro } from '../../server/shared/mode.mjs'
import { SITE_ORIGIN } from './site-data.mjs'

export const SITE_NAME = 'Blue Line'
export const DEFAULT_OG_IMAGE = '/og-default.png'
export const OG_IMAGE_SIZE = { width: 1200, height: 630 }

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c])

/** 折空白 + 按码点截断（不切坏 emoji/生僻字），超长补省略号。 */
export function clampText(s, max = 150) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  const cp = [...t]
  return cp.length <= max ? t : cp.slice(0, max - 1).join('').trimEnd() + '…'
}

const isoDay = (d) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '')

// ── 静态页文案（每页一条，非通用模板；文案取自页面自身的标题/副标题） ──────────────
const STATIC_COPY = {
  '/': { title: '专题总览 · Blue Line', desc: '按专题追踪财经事件，区分最新动态与重大事件，查看历史时间线、可用来源、更正与预测复盘。' },
  '/about': { title: '关于 Blue Line · 新闻历史 · 事件来源 · 可追溯', desc: '了解 Blue Line 如何整理财经事件、标记来源并记录更正。' },
  '/methodology': { title: '方法论文档 · Blue Line', desc: '数据从哪来、事件怎么结构化、可追溯怎么判，以及已知局限的如实说明。' },
  '/privacy': { title: '隐私政策与联系方式 · Blue Line', desc: '了解账号、可选邮箱、反馈与访问统计的数据用途、保留期、删除方式和联系方式。' },
  '/v2': { title: '新闻终端 · Blue Line', desc: '四栏新闻终端：按标的与专题浏览事件账本、预测与证据。' },
  '/v2/markets': { title: '市场 · Blue Line', desc: '全球指数与商品行情读数（含数据时间戳与来源标注）。' },
  '/v2/forecasts': { title: '分析层 · Blue Line', desc: '可选分析层：历史预测的生成、到期与裁决记录，作为可审计设计案例保留。' },
  '/news': { title: '快讯 · Blue Line', desc: isMacro() ? '浏览近 7 天宏观快讯、相关专题与可用来源。' : '浏览近 72 小时跨专题快讯和可用来源。' },
}

/** 专题页 SEO：标题 + 真实数据描述（条数 / 首末事件日期 / 最新事件标题）。 */
export function storySeo(story) {
  const span = story.firstDate && story.lastDate
    ? (story.firstDate === story.lastDate ? story.firstDate : `${story.firstDate} 至 ${story.lastDate}`)
    : story.startedAt || ''
  const bits = [`共 ${story.eventCount} 条事件`, span, story.latestEvent?.title ? `最新：${story.latestEvent.title}` : ''].filter(Boolean)
  const desc = clampText(`${story.title}｜${bits.join('，')}`, 150)
  return {
    title: `${story.title} · ${SITE_NAME}`,
    description: desc,
    url: story.url,
    // 构建脚本 scripts/gen-share-cards.mjs 先产出这张逐专题卡；Caddy 直接托管 dist/share。
    image: `/share/${story.id}.png`,
    type: 'article',
    datePublished: story.firstDate || undefined,
    dateModified: story.lastDate || undefined,
    marker: `story:${story.id}`,
  }
}

/** 事件页 SEO：日期 + 事件标题 + 所属专题 + 摘要（摘要放最后——超长时先截摘要，不截掉标题/归属）。 */
export function eventSeo(ev) {
  const parts = [`${ev.date}`, ev.title]
  if (ev.storyTitle) parts.push(`所属专题：${ev.storyTitle}`)
  if (ev.summary) parts.push(ev.summary)
  return {
    title: `${ev.title} · ${SITE_NAME}`,
    description: clampText(parts.join('｜'), 150),
    url: ev.url,
    image: DEFAULT_OG_IMAGE,
    type: 'article',
    datePublished: ev.date || undefined,
    dateModified: ev.date || undefined,
    marker: `event:${ev.id}`,
  }
}

/** 静态页 SEO（文案表；表外路由回落到标题 + 站点名，但**不**用一句通用 description）。 */
export function staticSeo(route) {
  const copy = STATIC_COPY[route]
  if (!copy) throw new Error(`静态页缺少 SEO 文案：${route}（新增接入页必须在本表补一条，禁止套通用文案）`)
  return {
    title: copy.title,
    description: copy.desc,
    url: `${SITE_ORIGIN}${route === '/' ? '/' : route}`,
    image: DEFAULT_OG_IMAGE,
    type: 'website',
    marker: `static:${route}`,
  }
}

/*** JSON-LD：专题/事件用 NewsArticle，静态页用 WebSite；不执行、只给爬虫读。
 * 用 data script（type=application/ld+json），不是可执行内联脚本。 */
function jsonLd(seo, imageAbs, url) {
  const base = {
    '@context': 'https://schema.org',
    '@type': seo.type === 'article' ? 'NewsArticle' : 'WebSite',
    name: SITE_NAME,
    url,
    description: seo.description,
    inLanguage: 'zh-CN',
  }
  if (seo.type === 'article') {
    return {
      ...base,
      '@type': 'NewsArticle',
      headline: seo.title,
      image: [imageAbs],
      mainEntityOfPage: { '@type': 'WebPage', '@id': url },
      ...(seo.datePublished ? { datePublished: seo.datePublished } : {}),
      ...(seo.dateModified ? { dateModified: seo.dateModified } : {}),
      publisher: {
        '@type': 'Organization',
        name: SITE_NAME,
        url: SITE_ORIGIN,
        logo: { '@type': 'ImageObject', url: `${SITE_ORIGIN}${DEFAULT_OG_IMAGE}` },
      },
      isAccessibleForFree: true,
    }
  }
  return {
    ...base,
    '@type': 'WebSite',
    name: SITE_NAME,
    publisher: { '@type': 'Organization', name: SITE_NAME, url: SITE_ORIGIN },
  }
}

/** 生成 <head> 注入块。已存在的同名标签先删（防 React/旧产物留下重复 og:*）。 */
export function renderHeadTags(seo) {
  const imageAbs = /^https?:\/\//i.test(seo.image) ? seo.image : `${SITE_ORIGIN}${seo.image}`
  const t = escapeHtml(seo.title)
  const d = escapeHtml(seo.description)
  const u = escapeHtml(seo.url)
  const img = escapeHtml(imageAbs)
  return [
    `<meta name="description" content="${d}" />`,
    `<meta name="bl:render" content="prerender" />`,
    `<meta name="bl:page" content="${escapeHtml(seo.marker)}" />`,
    `<link rel="canonical" href="${u}" />`,
    `<link rel="alternate" type="application/rss+xml" title="Blue Line RSS" href="${SITE_ORIGIN}/rss.xml" />`,
    `<meta property="og:type" content="${escapeHtml(seo.type)}" />`,
    `<meta property="og:site_name" content="${SITE_NAME}" />`,
    `<meta property="og:locale" content="zh_CN" />`,
    `<meta property="og:title" content="${t}" />`,
    `<meta property="og:description" content="${d}" />`,
    `<meta property="og:url" content="${u}" />`,
    `<meta property="og:image" content="${img}" />`,
    `<meta property="og:image:width" content="${OG_IMAGE_SIZE.width}" />`,
    `<meta property="og:image:height" content="${OG_IMAGE_SIZE.height}" />`,
    `<meta property="og:image:alt" content="${t}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${t}" />`,
    `<meta name="twitter:description" content="${d}" />`,
    `<meta name="twitter:image" content="${img}" />`,
    `<script type="application/ld+json">${JSON.stringify(jsonLd(seo, imageAbs, u)).replace(/</g, '\\u003c')}</script>`,
  ].join('\n    ')
}

/** 把 SEO 头写进产物 HTML：替换 <title>、清掉旧 og/twitter/description/canonical、插到 </head> 前。 */
export function injectSeo(html, seo) {
  if (!/<head[\s>]/i.test(html) || !/<\/head>/i.test(html)) throw new Error('产物没有 <head>，无法注入 SEO 头')
  let out = html
  // 1) <title>：替换首个（没有则补一个）
  const titleTag = `<title>${escapeHtml(seo.title)}</title>`
  if (/<title>[\s\S]*?<\/title>/i.test(out)) out = out.replace(/<title>[\s\S]*?<\/title>/i, titleTag)
  else out = out.replace(/<\/head>/i, `  ${titleTag}\n  </head>`)
  // 2) 清掉可能由页面/旧产物写入的同名标签（只删 SEO 命名空间，不碰页面自己的 meta）
  out = out
    .replace(/<meta[^>]+property="(?:og|article|twitter):[^"]*"[^>]*>\s*/gi, '')
    .replace(/<meta[^>]+name="twitter:[^"]*"[^>]*>\s*/gi, '')
    .replace(/<meta[^>]+name="(?:description|bl:render|bl:page)"[^>]*>\s*/gi, '')
    .replace(/<link[^>]+rel="canonical"[^>]*>\s*/gi, '')
  // 3) 注入
  out = out.replace(/<\/head>/i, `    ${renderHeadTags(seo)}\n  </head>`)
  return out
}

/** 从产物 HTML 里回读 SEO 头（机检用；不信任 manifest 的声明）。 */
export function readHeadTags(html) {
  const pick = (re) => (html.match(re) ?? [])[1] ?? null
  return {
    title: findTitle(html),
    description: pick(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i),
    canonical: pick(/<link[^>]+rel="canonical"[^>]+href="([^"]*)"/i),
    ogTitle: pick(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i),
    ogDescription: pick(/<meta[^>]+property="og:description"[^>]+content="([^"]*)"/i),
    ogUrl: pick(/<meta[^>]+property="og:url"[^>]+content="([^"]*)"/i),
    ogImage: pick(/<meta[^>]+property="og:image"[^>]+content="([^"]*)"/i),
    ogType: pick(/<meta[^>]+property="og:type"[^>]+content="([^"]*)"/i),
    twitterCard: pick(/<meta[^>]+name="twitter:card"[^>]+content="([^"]*)"/i),
    twitterImage: pick(/<meta[^>]+name="twitter:image"[^>]+content="([^"]*)"/i),
    marker: pick(/<meta[^>]+name="bl:page"[^>]+content="([^"]*)"/i),
    jsonLd: (html.match(/<script[^>]+application\/ld\+json/i) ?? []).length,
  }
}

function findTitle(html) {
  const m = html.match(/<title>([\s\S]*?)<\/title>/i)
  return m ? m[1].trim() : null
}
