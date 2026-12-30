#!/usr/bin/env node
// 预渲染产物 ↔ Caddy 接线的机检（E11-a；全量专题覆盖改造）。
//
// 五组断言：
//   A 接线一致性（**无产物也能跑**，CI 形态）：
//     A1 `scripts/prerender-pages.mjs` 的 `const PAGES = [...]`（静态页清单）可解析；
//     A2 静态页 `@pp_<name> path <route>` + `rewrite @pp_<name> /prerendered/<file>` 成对且指向对的文件；
//     A3 每条静态接线都在 PAGES 里（不接"不会产出的页"）；
//     A4 **静态接入集合必须恰好 = APPROVED_WIRED（6 页）**——多接/少接都红；
//     A5 **动态族规则**（`@pp_* path_regexp` + `rewrite ... {re.<name>.1}`）覆盖 /story/* 与 /event/*，
//        目标与命名约定一致、且**排在 try_files 之前**（排后面=死规则）；
//     A6 部署链：`npm run prerender` 串了 gen-sitemap、upload.sh 与定时重建脚本都跑 `--require-artifacts`
//        前置门，且 build 不在 prerender 之后（顺序陷阱会清空 dist/prerendered）。
//   B 产物断言（需 dist/prerendered/）：字节/哈希与 manifest 一致、零内联 script/style（CSP Enforce 前置）、
//     入口资源非陈旧、根节点非空、内容页体积下限、**页面里真的有该页数据**（期望文本命中）、
//     SEO 头齐全且 description 逐页不同、**Caddy 会把该 URL 映射到该产物**（wiredFileFor）。
//   C 未接入清单（只报告，不判红）：有产物但 Caddy 不接的页。
//   D sitemap / robots / OG 图（新增）：URL 集合 == manifest 的 sitemap 页集合、
//     lastmod 不是构建时间冒充、robots 指向 sitemap 且不误封静态资源、og:image 的站内图存在。
//   E 运行时探针（**默认关**，`--probe=<origin>` 开）：真 Caddy 上的 3 条行为——
//     有产物 URL 直出静态页、缺产物 URL 回落 SPA（200 + SPA 壳）、sitemap Content-Type 正确。
//     CI/无 Caddy 环境不跑，故不作为 --require-artifacts 的必要条件。
//
// 「降级」的诚实口径：无产物时 B/D 组**不静默跳过**——打印明确 SKIP 行与所缺口径，并用
// `--require-artifacts` 让部署路径（upload.sh / rebuild-prerendered.sh）把它变成硬失败。
//
// 用法：
//   node scripts/check-prerender-wiring.mjs                       # 接线 + 有产物则查产物
//   node scripts/check-prerender-wiring.mjs --require-artifacts    # 无产物/缺页/缺 sitemap 即红（部署门）
//   node scripts/check-prerender-wiring.mjs --probe=http://127.0.0.1:8099   # 另跑真 Caddy 运行时探针
//   node scripts/check-prerender-wiring.mjs --root=<dir>           # 换仓库根（负控副本用）
// 退出码：0 = 通过；1 = 有断言失败。
import { readFileSync, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SITEMAP_STATIC_ROUTES, SITE_ORIGIN } from './lib/site-data.mjs'
import { readHeadTags } from './lib/seo.mjs'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : dflt
}
// 自身指纹：本脚本会被他人在不同时刻反复执行，"行号会漂、哈希不会"（铁律 12 配套做法）。
const SELF = fileURLToPath(import.meta.url)
const selfSha = createHash('sha256').update(readFileSync(SELF)).digest('hex').slice(0, 16)

const REPO = resolve(opt('root', join(SELF, '..', '..')))
const PRERENDER_SCRIPT = join(REPO, 'scripts', 'prerender-pages.mjs')
const SITEMAP_SCRIPT = join(REPO, 'scripts', 'gen-sitemap.mjs')
const CADDYFILE = join(REPO, 'deploy', 'Caddyfile')
const UPLOAD_SH = join(REPO, 'deploy', 'upload.sh')
const REBUILD_SH = join(REPO, 'deploy', 'local-launchd', 'rebuild-prerendered.sh')
const PACKAGE_JSON = join(REPO, 'package.json')
const DIST = join(REPO, 'dist')
const PRERENDER_DIR = join(DIST, 'prerendered')
const MANIFEST = join(PRERENDER_DIR, 'manifest.json')
const SITEMAP = join(DIST, 'sitemap.xml')
const ROBOTS = join(DIST, 'robots.txt')
const REQUIRE_ARTIFACTS = flag('--require-artifacts')
const PROBE = opt('probe', '')
// 首页：静态页里唯一一个"文件名不带路由前缀"的页（产物 = index.html）。
// 收尾起 `/` 已接入 Caddy + sitemap；本常量供 A4/B/D 三处共用。
const HOME_ROUTE = '/'

const errors = []
const warns = []
const pass = (m) => console.log(`  ✔ ${m}`)
const fail = (m) => { errors.push(m); console.log(`  ✘ ${m}`) }
const skip = (m) => console.log(`  ⊘ SKIP ${m}`)

console.log(`check-prerender-wiring.mjs  sha256=${selfSha}…（对不上 = 你跑的不是冻结版）`)
console.log(`  root=${REPO}  require-artifacts=${REQUIRE_ARTIFACTS ? 'yes' : 'no'}  probe=${PROBE || '(off)'}`)

/** 文本规范化（与 scripts/lib/ready.mjs 的 marker 比对同口径）：去空白/标点、小写。 */
const norm = (s) => String(s ?? '')
  .replace(/[\s\u3000]+/g, '')
  .replace(/[，。、；：？！“”‘’（）《》【】·—…,.;:?!"'()\[\]{}<>|/\\+*=_~`^%$#@&]/g, '')
  .toLowerCase()

const htmlText = (html) => html
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()

// ── A 组：接线一致性（不需要产物）────────────────────────────────────────────
console.log('\n[A] 接线一致性（PAGES ↔ Caddyfile ↔ 部署链）')

// A1 PAGES（唯一真源声明在本脚本里；解析失败一律判红——绝不"解析不到就当通过"）
let pages = null
{
  const src = readFileSync(PRERENDER_SCRIPT, 'utf8')
  const m = src.match(/^const PAGES = (\[[^\]]*\])/m)
  if (!m) {
    fail(`${PRERENDER_SCRIPT}：解析不到 \`const PAGES = [...]\`（格式变了？本检查不能靠"猜不到就放行"）`)
  } else {
    try {
      pages = JSON.parse(m[1].replace(/'/g, '"'))
      pass(`PAGES 解析到 ${pages.length} 条（静态页清单）：${pages.join(' ')}`)
    } catch (e) {
      fail(`${PRERENDER_SCRIPT}：PAGES 解析失败（${e.message}）`)
    }
  }
}

// A2/A5 解析 Caddyfile：matcher（path 或 path_regexp）+ 配对 rewrite
const caddySrc = readFileSync(CADDYFILE, 'utf8')
const matchers = new Map() // name -> {kind, route?|regex?|reName?, line}
for (const m of caddySrc.matchAll(/^[ \t]*@(pp_\S+)[ \t]+(path|path_regexp)[ \t]+(.+?)[ \t]*$/gm)) {
  const line = caddySrc.slice(0, m.index).split('\n').length
  if (m[2] === 'path') matchers.set(m[1], { kind: 'path', route: m[3], line })
  else {
    const parts = m[3].split(/\s+/)
    matchers.set(m[1], { kind: 'path_regexp', reName: parts[0], regex: parts.slice(1).join(' '), line })
  }
}
const rewriteOf = new Map()
for (const m of caddySrc.matchAll(/^[ \t]*rewrite[ \t]+@(pp_\S+)[ \t]+(\S+)[ \t]*$/gm)) {
  rewriteOf.set(m[1], { target: m[2], line: caddySrc.slice(0, m.index).split('\n').length })
}

// A2 静态接线：route → 产物文件
const staticWired = new Map()
for (const [name, mt] of matchers) {
  if (mt.kind !== 'path') continue
  const rw = rewriteOf.get(name)
  if (!rw) { fail(`${CADDYFILE}：@${name}（path ${mt.route}）没有配对的 \`rewrite\``); continue }
  staticWired.set(mt.route, rw.target)
}
if (staticWired.size === 0) fail(`${CADDYFILE}：一条静态预渲染接线都解析不到（@pp_* / rewrite 段不见了？）`)
else pass(`Caddyfile 静态接入 ${staticWired.size} 页：${[...staticWired].map(([r, f]) => `${r}→${f}`).join(' ')}`)

// A3 静态接线必须都在 PAGES 里，且文件名符合命名约定
const expectFile = (route) => (route === '/' ? 'index.html' : `${route.replace(/^\//, '').replace(/\//g, '-')}.html`)
if (pages) {
  for (const [route, file] of staticWired) {
    if (!pages.includes(route)) fail(`${CADDYFILE} 接了 ${route}，但它不在 prerender 的 PAGES 里（接了一个不会产出的页）`)
    else if (file !== `/prerendered/${expectFile(route)}`) {
      fail(`${CADDYFILE} 的 ${route} → ${file}，与命名约定 /prerendered/${expectFile(route)} 不符`)
    } else pass(`静态接线自洽 ${route} → ${file}`)
  }
}

// A3b 首页映射硬断言：`/` 必须落到 /prerendered/index.html（wiredFileFor('/') 的静态半边）。
// 这条单列出来，是因为首页产物文件名不符合 `route→文件名` 的通用约定（其它页都是 <route>.html）。
{
  const homeFile = staticWired.get(HOME_ROUTE)
  if (homeFile === '/prerendered/index.html') pass(`wiredFileFor('${HOME_ROUTE}') → ${homeFile}（首页直出 index.html）`)
  else fail(`${CADDYFILE}：wiredFileFor('${HOME_ROUTE}') = ${homeFile ?? '(无接线)'}，期望 /prerendered/index.html`)
}

// A4 ★ 静态接入集合硬断言：必须**恰好等于**批准集合（双向咬——多接一页、少接一页都红）。
// 批准集合沿革：项目判定 4 页；加 /news（T1 薄壳）与 3 个专题页；
// 起专题页/事件页改由**动态族规则**接入（见 A5），本静态集合回到 5 页；
// 同日收尾：`/` 从"重定向页、故意不接"改为**专题总览**（commit 56d319e 之后旧理由已过期）
// ⇒ 首页接入，静态集合 = 6 页。本数组是判定的机检副本，改这里 = 改判定，
// 必须同步改 Caddyfile 注释、scripts/prerender-pages.mjs 的 PAGES/OPTIONAL_PAGES 与本文件文案。
const APPROVED_WIRED = ['/', '/about', '/methodology', '/privacy', '/v2', '/news']
{
  const got = [...staticWired.keys()].sort()
  const want = [...APPROVED_WIRED].sort()
  const extra = got.filter((r) => !want.includes(r))
  const missing = want.filter((r) => !got.includes(r))
  if (extra.length) {
    fail(`Caddyfile 静态多接了 ${extra.length} 页：${extra.join(' ')} ⇒ 不在批准的 ${want.length} 页集合内（` +
      '见 Caddyfile 注释与 APPROVED_WIRED；多接的页会绕过判定直接对外直出）')
  }
  if (missing.length) fail(`Caddyfile 静态少接了 ${missing.length} 页：${missing.join(' ')} ⇒ 它们已获批准接入（页面会退回 SPA 壳）`)
  if (!extra.length && !missing.length) pass(`静态接入集合恰好 = 批准的 ${want.length} 页：${want.join(' ')}`)
}

// A5 动态族规则（/story/* 与 /event/*）
// 期望形态（与 Caddyfile 注释、prerender 的 fileOf 三处一致）：
//   @pp_story_dyn path_regexp pp_story_id ^/story/([A-Za-z0-9][A-Za-z0-9._-]*)/?$
//   rewrite @pp_story_dyn /prerendered/story-{re.pp_story_id.1}.html
const EXPECTED_FAMILY = {
  story: { pathPrefix: '/story/', target: (cap) => `/prerendered/story-${cap}.html` },
  event: { pathPrefix: '/event/', target: (cap) => `/prerendered/event-${cap}.html` },
}
const dynRules = []
for (const [name, mt] of matchers) {
  if (mt.kind !== 'path_regexp') continue
  const rw = rewriteOf.get(name)
  if (!rw) { fail(`${CADDYFILE}：@${name}（path_regexp）没有配对的 \`rewrite\``); continue }
  const family = Object.keys(EXPECTED_FAMILY).find((f) => mt.regex.startsWith(`^${EXPECTED_FAMILY[f].pathPrefix}`))
  if (!family) { fail(`${CADDYFILE}：@${name} 的 path_regexp 不以 /story/ 或 /event/ 开头（${mt.regex}）⇒ 未知族，本检查不支持`); continue }
  const wantTarget = new RegExp(`^/prerendered/${family}-\\{re\\.${mt.reName}\\.(\\d+)\\}([^/]*)$`)
  const tm = rw.target.match(wantTarget)
  if (!tm) {
    fail(`${CADDYFILE}：@${name}（${family}）的 rewrite 目标 ${rw.target} 不符合约定 /prerendered/${family}-{re.${mt.reName}.1}.html ⇒ 与产物命名不符`)
    continue
  }
  if (tm[1] !== '1') fail(`${CADDYFILE}：@${name} 用了 {re.${mt.reName}.${tm[1]}}，约定是第 1 个捕获组（${family} id）`)
  // 正则必须只放行 ASCII 安全 id（与 scripts/lib/site-data.mjs 的 SAFE_ID 同口径）：否则 id 可拼出越界路径
  if (!/\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\*/.test(mt.regex)) {
    fail(`${CADDYFILE}：@${name} 的正则不限制为 ASCII 安全 id（${mt.regex}）⇒ 可能被拼成越界/异常路径`)
  }
  dynRules.push({ family, name, reName: mt.reName, regex: new RegExp(mt.regex), target: rw.target, line: rw.line })
}
for (const family of Object.keys(EXPECTED_FAMILY)) {
  const hits = dynRules.filter((r) => r.family === family)
  if (hits.length === 0) fail(`${CADDYFILE}：缺少 ${family} 的动态族规则（@pp_${family}_dyn …）⇒ /${family}/* 会全部退回 SPA 壳`)
  else if (hits.length > 1) fail(`${CADDYFILE}：${family} 有 ${hits.length} 条动态族规则（${hits.map((h) => '@' + h.name).join(' ')}）⇒ 重复/遮蔽，只允许一条`)
  else pass(`动态族规则 ${hits[0].name}：${family} URL → ${hits[0].target}`)
}
// A5b 顺序：静态/动态 rewrite 都必须在 `try_files` 之前（route{} 内是字面顺序；排后面 = 永远匹配不到）
{
  const tryIdx = caddySrc.search(/^[ \t]*try_files[ \t]/m)
  if (tryIdx < 0) fail(`${CADDYFILE}：找不到 \`try_files\`（SPA 回退没了？缺产物时会把 404 直接抛给爬虫）`)
  tryIdx > -1 && pass(`try_files SPA 回退存在（第 ${caddySrc.slice(0, tryIdx).split('\n').length} 行）`)
  // 静态页（含 `/`）逐条检查：@pp_home 若排在 try_files 后面就是死规则，首页仍会落 SPA 壳。
  for (const [name, mt] of matchers) {
    if (mt.kind !== 'path') continue
    const rwIdx = caddySrc.indexOf(`rewrite @${name} `)
    if (rwIdx < 0) continue // 缺 rewrite 已由 A2 判红
    if (tryIdx > -1 && rwIdx > tryIdx) fail(`${CADDYFILE}：@${name}（path ${mt.route}）的 rewrite 排在 try_files **之后** ⇒ 死规则（产物永远不会被直出）`)
    else if (tryIdx > -1) pass(`@${name}（${mt.route}）的 rewrite 在 try_files 之前（顺序正确）`)
  }
  for (const r of dynRules) {
    const rwIdx = caddySrc.indexOf(`rewrite @${r.name} `)
    if (tryIdx > -1 && rwIdx > tryIdx) fail(`${CADDYFILE}：@${r.name} 的 rewrite 排在 try_files **之后** ⇒ 死规则（产物永远不会被直出）`)
    else if (tryIdx > -1) pass(`@${r.name} 的 rewrite 在 try_files 之前（顺序正确）`)
  }
}
// A5c 旧的逐条专题接线必须清干净（留着会遮蔽动态族规则、且随专题集合漂移）
for (const route of staticWired.keys()) {
  if (/^\/story\//.test(route)) fail(`${CADDYFILE}：还留着逐条专题接线 ${route} ⇒ 与动态族规则重复，删掉它（专题集合由数据决定）`)
}

// A6 部署链
{
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'))
  const pre = pkg.scripts?.prerender ?? ''
  ;/gen-sitemap\.mjs/.test(pre)
    ? pass(`package.json：npm run prerender 串联 gen-sitemap（${pre}）`)
    : fail(`package.json：npm run prerender 没串 gen-sitemap.mjs（sitemap/robots 不会随构建产出）⇒ 现在=${pre}`)

  const sh = readFileSync(UPLOAD_SH, 'utf8')
  const hasPrerender = /^\s*[^#\n]*npm run prerender\b/m.test(sh)
  const hasGate = /check-prerender-wiring\.mjs\s+--require-artifacts/.test(sh)
  hasPrerender ? pass('upload.sh 会跑 `npm run prerender`（产物随部署生成）') : fail('upload.sh 里找不到生效的 `npm run prerender`（产物不会生成）')
  hasGate ? pass('upload.sh 会在上传前跑 `check-prerender-wiring.mjs --require-artifacts`（产物缺失即中断部署）') : fail('upload.sh 缺少 `check-prerender-wiring.mjs --require-artifacts` 前置门')
  // 顺序陷阱：prerender/build 的先后 —— build 在 prerender 之后会清掉产物
  const iPre = sh.search(/^\s*[^#\n]*npm run prerender\b/m)
  const iBuild = sh.search(/^\s*[^#\n]*npm run build\b/m)
  if (iPre > -1 && iBuild > -1 && iBuild > iPre) {
    fail(`upload.sh：\`npm run build\`（第 ${sh.slice(0, iBuild).split('\n').length} 行）排在 \`npm run prerender\`（第 ${sh.slice(0, iPre).split('\n').length} 行）之后 ⇒ vite build 会清空 dist/ 删掉产物`)
  }

  // 定时重建（launchd 每 6 小时）也必须过同一道门 + 同轮发布 sitemap
  if (existsSync(REBUILD_SH)) {
    const rb = readFileSync(REBUILD_SH, 'utf8')
    ;/^\s*[^#\n]*npm run prerender\b/m.test(rb) ? pass('rebuild-prerendered.sh 会跑 `npm run prerender`') : fail('rebuild-prerendered.sh 里找不到生效的 `npm run prerender`')
    ;/check-prerender-wiring\.mjs\s+--require-artifacts/.test(rb) ? pass('rebuild-prerendered.sh 也过 `--require-artifacts` 前置门（定时重建不绕过门）') : fail('rebuild-prerendered.sh 缺少 `--require-artifacts` 前置门')
    ;/sitemap\.xml/.test(rb) ? pass('rebuild-prerendered.sh 会发布 sitemap.xml（与产物同轮）') : fail('rebuild-prerendered.sh 没发布 sitemap.xml ⇒ 线上 sitemap 会停在旧 URL 集合')
  } else warns.push(`${REBUILD_SH} 不存在（定时重建脚本被移走了？）`)

  existsSync(SITEMAP_SCRIPT) ? pass('scripts/gen-sitemap.mjs 存在') : fail('scripts/gen-sitemap.mjs 不存在（sitemap/robots 无产出点）')
}

/** Caddy 会把该路由映射到哪个产物文件（静态优先，其次动态族）；未接线返回 null。
 *  这份「接线模型」是 A/B 两组共用的唯一口径：B8 用它断言"清单里的页真的会被直出"。 */
function wiredFileFor(route) {
  if (staticWired.has(route)) return staticWired.get(route)
  for (const r of dynRules) {
    const m = route.match(r.regex)
    if (!m) continue
    return r.target.replace(new RegExp(`\\{re\\.${r.reName}\\.(\\d+)\\}`, 'g'), (_, n) => m[Number(n)] ?? '')
  }
  return null
}

// ── B 组：产物断言 ───────────────────────────────────────────────────────────
console.log('\n[B] 产物断言（需 dist/prerendered/）')
const haveArtifacts = existsSync(PRERENDER_DIR) && existsSync(MANIFEST)
// 每页内容下限（B5）：防"再次把页面拍成空壳"。实测：薄专题（IDX-VHSI 1 条事件）33,209B、
// 事件页 18,228B；富专题 632KB~900KB。下限压在实测值下方一档，只为抓"几 KB 的空壳"，不设内容长度门槛。
const CONTENT_MIN_BYTES = { story: 20_000, event: 10_000 }
const STATIC_MIN_BYTES = { '/': 20_000, '/news': 30_000, '/about': 8_000, '/methodology': 8_000, '/privacy': 8_000, '/v2': 8_000 }
if (!haveArtifacts) {
  const why = !existsSync(PRERENDER_DIR) ? 'dist/prerendered/ 不存在' : 'dist/prerendered/manifest.json 不存在'
  if (REQUIRE_ARTIFACTS) fail(`${why} ⇒ 本环境要求产物存在（--require-artifacts）：先跑 \`npm run prerender\`（串联 build，需后端在线）`)
  else skip(`${why} ⇒ B/D 组未验证（本次只跑了 A 组接线断言；产物断言需 --require-artifacts）`)
} else {
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'))
  const mPages = manifest.pages ?? []
  const mFail = manifest.failures ?? []
  pass(`manifest：${mPages.length} 页成功 / ${mFail.length} 页失败，生成于 ${manifest.generatedAt}（来源 ${manifest.source}，取数 ${manifest.dataSource?.dbPath ?? '?'}）`)
  if (mFail.length) fail(`manifest 记录了 ${mFail.length} 页未就绪：${mFail.map((f) => f.route).join(' ')} ⇒ 这些页会回落 SPA 壳（预渲染脚本本身已 exit 1）`)
  const byKind = mPages.reduce((acc, p) => ((acc[p.kind] = (acc[p.kind] ?? 0) + 1), acc), {})
  pass(`产物构成：${Object.entries(byKind).map(([k, v]) => `${k}=${v}`).join(' ')}`)

  // B0 覆盖：数据真源声明的专题/事件数必须全部有产物；PAGES 里每一页也要有产物
  {
    const ds = manifest.dataSource ?? {}
    const storyPages = mPages.filter((p) => p.kind === 'story')
    const eventPages = mPages.filter((p) => p.kind === 'event')
    ds.storyCount === storyPages.length
      ? pass(`专题覆盖：数据源 ${ds.storyCount} 个专题 → ${storyPages.length} 个产物（100%）`)
      : fail(`专题覆盖不全：数据源 ${ds.storyCount} 个，产物只有 ${storyPages.length} 个 ⇒ 有专题仍对爬虫是空壳`)
    ds.eventCount === eventPages.length
      ? pass(`事件覆盖：数据源选中 ${ds.eventCount} 个头部事件 → ${eventPages.length} 个产物（100%，窗口 ${ds.eventWindow?.since}~${ds.eventWindow?.until}，上限 ${ds.eventWindow?.max}）`)
      : fail(`事件覆盖不全：数据源 ${ds.eventCount} 个，产物 ${eventPages.length} 个`)
    if (pages) {
      const missing = pages.filter((r) => !mPages.some((p) => p.route === r))
      missing.length ? fail(`PAGES 里有 ${missing.length} 页没有产物：${missing.join(' ')}`) : pass(`PAGES ${pages.length} 页全部有产物`)
    }
  }

  // 当前构建的入口资源（做"产物 vs 构建"新鲜度比对）
  const entryOf = (html) => {
    const m = html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/)
    return m ? m[1] : null
  }
  const shellOf = (route) => (route === '/news' ? 'news.html' : 'index.html')
  const shellEntryCache = new Map()
  const wantEntryFor = (route) => {
    const shell = shellOf(route)
    if (!shellEntryCache.has(shell)) {
      const p = join(DIST, shell)
      shellEntryCache.set(shell, existsSync(p) ? entryOf(readFileSync(p, 'utf8')) : null)
    }
    return { shell, entry: shellEntryCache.get(shell) }
  }

  const descriptions = new Map() // description → [route]
  const sitemapPages = []
  let checkedPages = 0 // 实际读到文件的页数（缺产物时不把"少一页"误报成"文案重复"）
  for (const page of mPages) {
    const file = join(PRERENDER_DIR, page.file)
    const tag = `${page.route}（${page.file}）`
    if (!existsSync(file)) { fail(`产物缺失：${page.file}（manifest 声明有、磁盘上没有）`); continue }
    checkedPages++
    const buf = readFileSync(file)
    const html = buf.toString('utf8')
    const size = statSync(file).size
    const sha = createHash('sha256').update(buf).digest('hex')

    // B1 字节/哈希与 manifest 一致（manifest 是声明，这里是核对）
    if (size !== page.bytes) fail(`${tag}：磁盘 ${size}B ≠ manifest ${page.bytes}B`)
    if (sha !== page.sha256) fail(`${tag}：sha256 ${sha.slice(0, 12)}… ≠ manifest ${page.sha256.slice(0, 12)}…`)
    if (size === page.bytes && sha === page.sha256) pass(`${tag} ${size}B sha256=${sha.slice(0, 12)}…（与 manifest 一致）`)

    // B2 零内联 script / 零内联 style —— E12（CSP 转 Enforce）的前置断言
    const scripts = html.match(/<script\b[^>]*>/gi) ?? []
    // JSON-LD 是 data script（type=application/ld+json），不执行；CSP 的 script-src 不拦它。
    // 其余内联 script 仍然零容忍。
    const jsonLdScripts = scripts.filter((s) => /application\/ld\+json/i.test(s))
    const inlineScripts = scripts.filter((s) => !/\bsrc\s*=/i.test(s) && !/application\/ld\+json/i.test(s))
    const styleTags = html.match(/<style\b[^>]*>/gi) ?? []
    if (!jsonLdScripts.length) fail(`${tag}：缺少 JSON-LD（NewsArticle/WebSite）`)
    if (inlineScripts.length || styleTags.length) {
      fail(`${tag}：可执行内联 <script> ${inlineScripts.length} 个、内联 <style> ${styleTags.length} 个 ⇒ script-src 'self' 的 Enforce 会拦掉（E12 前置断言不成立）`)
    } else pass(`${tag}：JSON-LD ${jsonLdScripts.length} 个 · 可执行内联 <script> 0 · 内联 <style> 0 · 外部 <script> ${scripts.length} 个（CSP Enforce 前置断言成立）`)

    // B3 新鲜度：产物入口资源必须是**当前**构建中该页外壳的入口
    const entry = entryOf(html)
    const { shell, entry: wantEntry } = wantEntryFor(page.route)
    if (!wantEntry) warns.push(`${shell} 里读不到入口 <script src="/assets/...">，${page.route} 的 B3 新鲜度比对跳过`)
    else if (entry !== wantEntry) {
      fail(`${tag}：入口资源 ${entry ?? '(无)'} ≠ ${shell} 当前构建 ${wantEntry} ⇒ 产物是上一次构建的（在 prerender 之后又跑过 \`npm run build\`？）`)
    } else pass(`${page.route}：入口资源 ${entry} 与 ${shell} 当前构建一致（产物非陈旧）`)

    // B4 渲染非空：`<div id="root"></div>` 是**没渲染上**的壳 ⇒ 这种"产物"毫无意义
    const bodyText = htmlText(html)
    if (/<div id="root">\s*<\/div>/i.test(html)) {
      fail(`${tag}：根节点 <div id="root"> 为空 ⇒ 页面没渲染出内容（抓取时前端未起来？）`)
    } else pass(`${page.route}：根节点非空（可见文本 ${bodyText.length} 字）`)

    // B5 体积下限
    const floor = page.kind === 'story' ? CONTENT_MIN_BYTES.story : page.kind === 'event' ? CONTENT_MIN_BYTES.event : STATIC_MIN_BYTES[page.route]
    if (floor && size < floor) {
      fail(`${tag}：${size}B < 下限 ${floor}B ⇒ 疑似又拍成空壳（先查 scripts/lib/ready.mjs 的 marker 判据、后端 8787 是否在线）`)
    } else if (floor) pass(`${page.route}：${size}B ≥ 下限 ${floor}B（非空壳）`)

    // B6 ★ 页面里真的有该页数据：期望文本（专题最新事件标题 / 事件标题）必须出现在产物正文里。
    //    这是"没有固定 sleep、等 marker 才落盘"这条设计的效果证据；空壳/串页都会在这里变红。
    if (page.expectText) {
      const hit = norm(bodyText).includes(norm(page.expectText).slice(0, 24))
      hit ? pass(`${page.route}：正文命中该页数据「${page.expectText.slice(0, 18)}…」`) : fail(`${tag}：正文里找不到该页的数据「${page.expectText.slice(0, 24)}」⇒ 产物不是这一页/内容没渲染出来`)
    }

    // B7 SEO 头：title/description/og:*/twitter:card 必须齐全，og:image 必须站内，description 逐页不同
    const seo = readHeadTags(html)
    const need = ['title', 'description', 'ogTitle', 'ogDescription', 'ogUrl', 'ogImage', 'ogType', 'twitterCard', 'twitterImage', 'canonical', 'marker']
    const missingSeo = need.filter((k) => !seo[k])
    if (missingSeo.length) fail(`${tag}：SEO 头缺 ${missingSeo.join(',')}`)
    else if (!/^(https:\/\/blueline\.xin|[A-Za-z0-9.-]+)/.test(seo.ogImage)) fail(`${tag}：og:image=${seo.ogImage} 不是可解析地址`)
    else if (!seo.ogImage.startsWith(SITE_ORIGIN)) fail(`${tag}：og:image=${seo.ogImage} 不是站内资源（禁止热链媒体图）`)
    else if (!seo.ogUrl.startsWith(SITE_ORIGIN)) fail(`${tag}：og:url=${seo.ogUrl} 不是本站绝对地址`)
    else pass(`${tag}：SEO 头齐全（${need.length} 项），og:image=${seo.ogImage.replace(SITE_ORIGIN, '')}`)
    if (seo.description) {
      if (!descriptions.has(seo.description)) descriptions.set(seo.description, [])
      descriptions.get(seo.description).push(page.route)
    }
    // B7c ★ 首页产物标题必须是「专题总览」，不能再是旧站品牌文案。
    // 收尾：prerender-pages.mjs 已加 `/` 的 seo override；产物重建前这里会红，
    // 这是**预期中的待重建项**（主会话统一 build/prerender 后转绿），不是放宽其他断言。
    if (page.route === HOME_ROUTE) {
      const wantHomeTitle = '专题总览 · Blue Line'
      seo.title === wantHomeTitle
        ? pass(`${page.route}：<title> 与运行时标题一致（${wantHomeTitle}）`)
        : fail(`${tag}：<title>=「${seo.title}」≠ 期望「${wantHomeTitle}」⇒ 产物未按新 SEO override 重建（代码已就位，待重建后复验）`)
    }
    if (seo.marker !== `${page.kind}:${page.data?.id ?? page.route}` && page.kind !== 'static') {
      // marker 只做信息提示：它是产物来源标记（B/E 组判"直出 vs SPA 回退"用）
      warns.push(`${tag}：bl:page marker=${seo.marker} 与期望 ${page.kind}:${page.data?.id} 不一致`)
    }

    // B8 ★ 接线模型：Caddy 必须把这个 URL 映射到**这个**产物文件（否则产物躺在那儿没人直出）
    // `/` 在本次产物重建前 manifest 仍可能写着 sitemap=false（旧清单），但代码侧已把首页
    // 声明为 sitemap 页（gen-sitemap 的静态清单 + prerender 的 sitemap 赋值）⇒ 这里按
    // `page.sitemap === true || page.route === HOME_ROUTE` 视为 sitemap 页，不等旧清单。
    const wiredTo = wiredFileFor(page.route)
    if (page.sitemap === true || page.route === HOME_ROUTE) {
      sitemapPages.push(page)
      if (!wiredTo) fail(`${tag}：声明进 sitemap，但 Caddyfile 没有把它映射到任何产物 ⇒ sitemap 指向 SPA 壳`)
      else if (wiredTo !== `/prerendered/${page.file}`) fail(`${tag}：Caddy 会映射到 ${wiredTo}，与产物文件名 /prerendered/${page.file} 不符`)
      else pass(`${page.route}：接线模型命中 ${wiredTo}（sitemap 页必须可直出）`)
    }
  }

  {
    const dup = [...descriptions.entries()].filter(([, routes]) => routes.length > 1)
    if (descriptions.size < checkedPages) {
      fail(`${checkedPages} 页只有 ${descriptions.size} 条不同 description ⇒ 存在通用文案复用（${dup.map(([, r]) => r.join('|')).slice(0, 3).join(' ')}）`)
    } else pass(`${checkedPages} 页 description 全部互不相同（${descriptions.size} 条）`)
  }

  // ── D 组：sitemap / robots / OG 图 ──────────────────────────────────────────
  console.log('\n[D] sitemap / robots.txt / OG 图')
  const sitemapOk = existsSync(SITEMAP)
  const robotsOk = existsSync(ROBOTS)
  if (!sitemapOk && REQUIRE_ARTIFACTS) fail('dist/sitemap.xml 不存在（--require-artifacts）⇒ 先跑 `node scripts/gen-sitemap.mjs`（npm run prerender 已串联）')
  else if (!sitemapOk) skip('dist/sitemap.xml 不存在 ⇒ D 组未验证')
  if (!robotsOk && REQUIRE_ARTIFACTS) fail('dist/robots.txt 不存在（--require-artifacts）⇒ 先跑 `node scripts/gen-sitemap.mjs`')
  else if (!robotsOk) skip('dist/robots.txt 不存在 ⇒ D 组未验证')

  if (sitemapOk) {
    const xml = readFileSync(SITEMAP, 'utf8')
    // 逐 <url> 块解析（不能再用"loc 后只允许 lastmod"的窄正则：首页带 changefreq/priority，
    // 窄正则会把整行漏掉 ⇒ sitemap 计数假少一页）。
    const rows = [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)]
      .map((m) => {
        const pick = (tag) => (m[1].match(new RegExp(`<${tag}>([^<]*)</${tag}>`)) ?? [])[1] ?? null
        return { loc: pick('loc'), lastmod: pick('lastmod'), changefreq: pick('changefreq'), priority: pick('priority') }
      })
      .filter((r) => r.loc)
    pass(`sitemap.xml：${rows.length} 个 URL（${statSync(SITEMAP).size}B）`)
    // 首页必须进 sitemap，且 priority/changefreq 按 收尾判定写死。
    const homeRow = rows.find((r) => r.loc === `${SITE_ORIGIN}${HOME_ROUTE}`)
    if (!homeRow) fail(`sitemap.xml 缺首页根 URL（${SITE_ORIGIN}${HOME_ROUTE}）⇒ 首页已接入，必须收录`)
    else {
      homeRow.priority === '1.0' ? pass('sitemap 首页 priority=1.0') : fail(`sitemap 首页 priority=${homeRow.priority ?? '(缺)'} ≠ 1.0`)
      homeRow.changefreq === 'daily' ? pass('sitemap 首页 changefreq=daily') : fail(`sitemap 首页 changefreq=${homeRow.changefreq ?? '(缺)'} ≠ daily`)
    }
    if (!/^<\?xml[^>]*\?>\s*<urlset[^>]+sitemaps\.org\/schemas\/sitemap\/0\.9/.test(xml.trim())) fail('sitemap.xml 头部/命名空间不合法（不是 urlset 0.9 文档）')
    if (rows.length !== sitemapPages.length) {
      fail(`sitemap URL 数 ${rows.length} ≠ manifest 里声明进 sitemap 的 ${sitemapPages.length} 页 ⇒ 两者不同源（sitemap 必须由同一份产物清单生成）`)
    } else pass(`sitemap URL 集合与产物清单同源（${rows.length} == ${sitemapPages.length}）`)
    const locSet = new Set(rows.map((r) => r.loc))
    const missingUrl = sitemapPages.filter((p) => !locSet.has(p.url))
    if (missingUrl.length) fail(`sitemap 漏了 ${missingUrl.length} 个产物页：${missingUrl.slice(0, 5).map((p) => p.route).join(' ')}`)
    const extraUrl = rows.filter((r) => !sitemapPages.some((p) => p.url === r.loc))
    if (extraUrl.length) fail(`sitemap 多了 ${extraUrl.length} 个没有产物的 URL：${extraUrl.slice(0, 5).map((r) => r.loc).join(' ')}`)
    // lastmod：数据真源，不得是构建时间
    const lm = rows.map((r) => r.lastmod).filter(Boolean)
    const buildDay = (manifest.generatedAt ?? '').slice(0, 10)
    pass(`lastmod：${lm.length}/${rows.length} 条有值，${new Set(lm).size} 个不同日期（分布 ${[...new Set(lm)].sort().slice(-3).join(' ')} …）`)
    if (new Set(lm).size === 1 && lm.length > 1) fail(`sitemap 全部 lastmod 相同（${lm[0]}）⇒ 疑似用构建时间冒充内容时间`)
    if (buildDay && lm.every((d) => d === buildDay)) fail(`sitemap 全部 lastmod == 构建日 ${buildDay} ⇒ 拿构建时间冒充 lastmod（调度禁止）`)
    else if (buildDay) pass(`lastmod 不全是构建日（构建日 ${buildDay}；有 lastmod 的页 ${lm.filter((d) => d !== buildDay).length}/${lm.length} 条与构建日不同）`)
    // 静态页刻意不写 lastmod（没有数据真源日期）
    const staticWithLastmod = sitemapPages.filter((p) => p.kind === 'static' && rows.find((r) => r.loc === p.url)?.lastmod)
    if (staticWithLastmod.length) warns.push(`${staticWithLastmod.length} 个静态页写了 lastmod（约定：静态页无数据真源日期，不写以免冒充）`)
    // story lastmod 必须等于 manifest 里该页的 lastmod（再核一次"同一口径"）
    const lmMismatch = sitemapPages.filter((p) => p.lastmod && rows.find((r) => r.loc === p.url)?.lastmod !== p.lastmod)
    lmMismatch.length ? fail(`${lmMismatch.length} 个 URL 的 lastmod 与 manifest 不一致（例：${lmMismatch[0].route}）`) : pass('专题/事件 lastmod 与 manifest 逐条一致（同一真源）')
    // sitemap 里每个 URL 都必须真能直出
    const notWired = rows.filter((r) => { const path = r.loc.replace(SITE_ORIGIN, ''); return !wiredFileFor(path) })
    notWired.length ? fail(`sitemap 有 ${notWired.length} 个 URL 在 Caddyfile 里无接线（爬虫会拿到 SPA 壳）：${notWired.slice(0, 3).map((r) => r.loc).join(' ')}`) : pass('sitemap 全部 URL 都有 Caddy 接线（不会指向 SPA 壳）')
  }
  if (robotsOk) {
    const rb = readFileSync(ROBOTS, 'utf8')
    rb.includes(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`) ? pass(`robots.txt 指向 sitemap（${SITE_ORIGIN}/sitemap.xml）`) : fail('robots.txt 没写 `Sitemap: <origin>/sitemap.xml`')
    ;/User-agent:\s*\*/.test(rb) ? pass('robots.txt 有 User-agent: *') : fail('robots.txt 缺 User-agent: *')
    const bad = rb.match(/Disallow:\s*\/(assets|logo\.jpeg|og-default\.png)/)
    bad ? fail(`robots.txt 误封静态资源：${bad[0]}`) : pass('robots.txt 未误封静态资源（/assets、/logo.jpeg、/og-default.png 可抓）')
    ;/Disallow:\s*\/api\//.test(rb) ? pass('robots.txt 封了 /api/（无 HTML 内容的接口）') : warns.push('robots.txt 没封 /api/')
  }
  {
    const og = join(DIST, 'og-default.png')
    if (existsSync(og)) pass(`OG 默认图存在：dist/og-default.png（${statSync(og).size}B）`)
    else (REQUIRE_ARTIFACTS ? fail : skip)('dist/og-default.png 不存在 ⇒ 所有 og:image 会 404（公开资源缺失）')
  }

  // ── C 组：未接入清单（只报告，不判红）─────────────────────────────────────
  console.log('\n[C] 未接入清单（产出 ≠ 接入；不判红）')
  // 已知的"故意不接"理由（与 deploy/Caddyfile 同段注释、APPROVED_WIRED 三处一致）：
  // `/` 已于 收尾接入（专题总览 + sitemap 根 URL），不再出现在本表。
  const UNWIRED_REASON = {
    '/v2/markets': '数据重页（257KB/正文 16k 字，含数据时间戳）⇒ 最易变的数据冻进首屏',
    '/v2/forecasts': '数据极重页（405KB/正文 92,194 字，含 300 条预测快照）⇒ 同上',
  }
  const unwired = mPages.filter((p) => !wiredFileFor(p.route))
  if (unwired.length) {
    console.log(`  ⓘ 有产物但 Caddyfile 未接入的 ${unwired.length} 页（仍走 SPA 回退）：`)
    for (const p of unwired) console.log(`      ${p.route}  (${p.file}, ${p.bytes}B)${UNWIRED_REASON[p.route] ? ' —— 故意不接：' + UNWIRED_REASON[p.route] : ' —— 未判定'}`)
  } else console.log('  ⓘ 无：产物与接入页一一对应')
  const wiredNoArtifact = [...staticWired.keys()].filter((r) => !mPages.some((p) => p.route === r))
  for (const r of wiredNoArtifact) fail(`Caddyfile 接了 ${r}，但本次产物里没有它 ⇒ 线上会静默退回 SPA 壳`)
}

// ── E 组：运行时探针（真 Caddy；默认关）─────────────────────────────────────
if (PROBE) {
  console.log(`\n[E] 运行时探针（${PROBE}）`)
  const get = async (path) => {
    const res = await fetch(PROBE + path, { redirect: 'manual' })
    const body = await res.text()
    return { status: res.status, ct: res.headers.get('content-type') ?? '', body }
  }
  const artifact = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')).pages ?? [] : []
  const story = artifact.find((p) => p.kind === 'story')
  const missingId = '__prerender_probe_missing__'
  try {
    if (story) {
      const r = await get(story.route)
      const marker = /name="bl:page"/.test(r.body)
      r.status === 200 && /text\/html/.test(r.ct) && marker
        ? pass(`${story.route}：200 + ${r.ct} + 产物标记（直出静态页）`)
        : fail(`${story.route}：期望 200 + text/html + 产物标记，实得 ${r.status} / ${r.ct} / marker=${marker}`)
    }
    const miss = await get(`/story/${missingId}`)
    const isSpa = /<div id="root">/.test(miss.body) && !/name="bl:page"/.test(miss.body)
    miss.status === 200 && isSpa
      ? pass(`/story/${missingId}（无产物）：200 + SPA 壳（回落正确，未变成空壳/404）`)
      : fail(`/story/${missingId}（无产物）：期望 200 + SPA 壳，实得 ${miss.status} / marker=${/name="bl:page"/.test(miss.body)}`)
    const sm = await get('/sitemap.xml')
    ;/xml/.test(sm.ct) && /<urlset/.test(sm.body)
      ? pass(`/sitemap.xml：200 + ${sm.ct}（Content-Type 正确）`)
      : fail(`/sitemap.xml：期望 XML Content-Type，实得 ${sm.status} / ${sm.ct}`)
    const rb = await get('/robots.txt')
    ;/text\/plain/.test(rb.ct) && /Sitemap:/.test(rb.body)
      ? pass(`/robots.txt：200 + ${rb.ct}（Content-Type 正确）`)
      : fail(`/robots.txt：期望 text/plain，实得 ${rb.status} / ${rb.ct}`)
    const og = await get('/og-default.png')
    ;/image\/png/.test(og.ct) ? pass(`/og-default.png：200 + ${og.ct}`) : fail(`/og-default.png：期望 image/png，实得 ${og.status} / ${og.ct}`)
  } catch (e) {
    fail(`探针请求失败（${PROBE} 没起？）：${e.message}`)
  }
} else {
  console.log('\n[E] 运行时探针：未启用（--probe=<origin> 打开；需要真 Caddy 在跑，CI 不跑）')
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────
for (const w of warns) console.log(`  ⚠ ${w}`)
console.log('\n' + '─'.repeat(64))
if (errors.length) {
  console.log(`check-prerender-wiring: FAIL（${errors.length} 项）`)
  for (const e of errors) console.log(`  - ${e}`)
  process.exit(1)
}
console.log('check-prerender-wiring: PASS ✅' + (haveArtifacts ? '（含产物/sitemap 断言）' : '（B/D 组未验证，见上）'))
