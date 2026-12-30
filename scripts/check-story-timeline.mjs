#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// 专题页时间线机检闸（R1–R8）
//
// 唯一事实来源：
// `` ** 专题页落地清单 R1–R8**
//     （含 P7 撤销说明：**不许做双把手时间轴**）
// + 文本主证据 `evidence-专题时间线取证-/readings.txt`
// ``（视觉真源：纸墨 token、圆角 0、字阶）
//
// ── 两组判据（分工写死，防"两套实现"）──────────────────────────────────────────
//   A 组 **静态**（默认跑，零 DB / 零网 / 零浏览器）：只读 3 个改动文件 + tailwind.config.js。
//      ⇒ 接进 `scripts/ci.mjs` 的 MANDATED_CHECKS 后**每次 CI 真跑**，不靠标记判据兜底。
//   B 组 **联机 DOM**（`--live=<baseUrl>` 门控，**默认不跑**）：用仓库自带 puppeteer-core +
//      本机 Chrome 打开 `/story/<id>`，验 A 组那几条在**真实 DOM** 里成立（A 组是源码级代理，
//      B 组才是 DOM 事实）。纪律同既有 `--live=` 口：**只读 GET，绝不触发 sweep/forecast/
//      analysis/discover 等写操作**。
//
// ── 本闸的 8 条判据 ───────────────────────────────────────────────────────────
//   ST-1 R2 条目做瘦：折叠态**只有**「日期 + 标题」，摘要/信源不在折叠态里
//   ST-2 R3 信源列表区：`[data-block="event-sources"]` + `[data-unit="source-link"]`（原文标题槽位，
//        两态都在）+ `[data-unit="source-names"]`（信源名，多信源 `/` 连接）
//   ST-3 R4 外链属性：`SourceChip` 外链分支必带 `target="_blank" rel="noopener noreferrer"`
//   ST-4 R4 降级契约：无 URL ⇒ 纯文本 chip，**两态都带 `[data-source-chip]`**；只认 http(s)，
// **绝不回退注册表 `s.url`**（源头级 URL，已确定禁用）
//   ST-5 R6 口径注脚：`[data-block="chart-provenance"]` 在专题页 DOM，含「数据来源 / 更新频率 /
//        事件计数口径」，且结构与 `NewsRiver.tsx` 的同名块**同口径**（border-t border-rule +
//        text-[13px] leading-6 + text-ink2；可读性改造后正文不小于 12px）
//   ST-6 R5 事件要素行：`[data-block="story-meta"]` 在专题页顶部，含「时间」（eventDateSpan）与
//        「地点」（`story.location?.place`，无值不渲染）
//   ST-7 R1/R8 确认不改：日期粒度仍 `fmtDate`（YYYY-MM-DD）+ 月分组；章节导航**恰为**
//        `#timeline/#forecast/#related` 三锚点；**无 UI 分页控件**（分页语义已由
//        `eventTotal/eventsTruncated` + `/api/story/:id/events` 承担）；**无双把手时间轴**
//        （P7 撤销：`input[type=range]` / `role="slider"` 零命中）
//   ST-8 零新造色值（范围 = 本次 3 文件）：十六进制色值必须 ∈ `tailwind.config.js` 的 token；
//        rgba 只允许无色相黑白。⚠ 全树范围的同一判据**仍以 `verify-ui.mjs` 的
//        「色值白名单（零新造色值）」为唯一真源**——本组只把范围收到本次文件，不造第二套全树实现。
//
// ── 负控（每次运行都跑，写在文件内、可复核）────────────────────────────────────
//   8 条判据各带 1 组**内存负控**：把真源字符串按"最可能的悄悄失效方式"改一处，
//   断言判据**必须报红**。负控不击穿 ⇒ 判据是空转的（"清单为空即绿"那类缺陷）⇒ 本闸判红。
//
// 用法：
//   node scripts/check-story-timeline.mjs                       # A 组（CI 口径）
//   node scripts/check-story-timeline.mjs --live=http://localhost:3000
//   node scripts/check-story-timeline.mjs --live=http://localhost:3000 --story=commodity-SPOT-CU
// ─────────────────────────────────────────────────────────────────────────────
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// 色值判据的**唯一内核**从 verify-ui.mjs 复用（与 verify-ui-negctl.mjs 同一纪律：
// 负控必须测真判定，不许测复制品）。→ 本闸不造第二套色值实现；全树范围仍以 verify-ui 的
// 「色值白名单（零新造色值）」为真源，本闸只把范围收到本次 3 文件。
// ⚠ 耦合如实声明：verify-ui.mjs 语法坏了 ⇒ 本闸**显式判红**（不静默跳过，见下方 import 兜底）。
import { buildColorWhitelist, scanColorText } from './verify-ui.mjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(REPO, rel), 'utf8')

const F_STORY = 'src/modules/present/pages/StoryPage.tsx'
const F_TIMELINE = 'src/modules/present/components/Timeline.tsx'
const F_CHIPS = 'src/modules/present/components/chips.tsx'
const F_RIVER = 'src/modules/present/pages/NewsRiver.tsx'
const F_TAILWIND = 'tailwind.config.js'

// ── 工具 ─────────────────────────────────────────────────────────────────────
/*** 注释感知（与 `check-state-freeze.mjs` 同一纪律）：**判据只看代码，不看注释散文**。
 * 起因（本闸首跑实测）：StoryPage 的 `// 有站内上一页就回上一页…` 是一句说明「这里不造分页」
 * 的注释，却被"含「上一页」即红"的空判据判红 —— 判散文会**逼作者为了过闸去删文档**。
 *
 * 剥两类：① **块注释**（`/`+`*` 起、`*`+`/` 止，字符串外全剥）；② **整行行注释**（行首可有
 * 空白，其后紧接两个斜杠的那一行）。
 * ⚠ **行内尾随 `// …` 有意不剥**：首跑踩到的坑是正则字面量 `/^https?:\/\//` 结尾的 `\/` + `/`
 * 被朴素扫描器读成 `//`，把**整行真代码吃掉** ⇒ 假绿，而假绿是最危险的方向。
 * 代价：尾随注释里的散文仍计入 ⇒ 只会**假红**、不会假绿。要改这条，先证明能正确识别正则字面量。
 * 另一条防假绿：ST-3 的 `target`/`rel` 断言只在 `href={href}` 之后的**窄窗口**里取（JSX 属性区
 * 里不可能夹注释），与剥注释策略解耦。 */
export function stripComments(src) {
  let out = ''
  let i = 0
  const n = src.length
  let mode = null // null | "'" | '"' | '`'
  while (i < n) {
    const c = src[i]
    const d = src[i + 1]
    if (mode) {
      out += c
      if (c === '\\') { out += d ?? ''; i += 2; continue }
      if (c === mode) mode = null
      i++
      continue
    }
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
      continue
    }
    // ★ 整行行注释才剥（行首可有空白）。**行内尾随 `//` 有意不剥**：首跑踩到的坑是
    //   正则字面量 `/^https?:\/\//` 结尾的 `\/` + `/` 被朴素扫描器读成 `//`，把整行真代码
    //   吃掉 ⇒ 假绿（最危险方向）。代价 = 尾随注释里的散文仍计入（只假红不假绿）。
    if (c === '/' && d === '/' && /^[ \t]*$/.test(out.slice(out.lastIndexOf('\n') + 1))) {
      const end = src.indexOf('\n', i)
      i = end < 0 ? n : end
      continue
    }
    if (c === "'" || c === '"' || c === '`') { mode = c; out += c; i++; continue }
    out += c
    i++
  }
  return out
}

/** 取两个锚点之间的片段；任一锚点缺失返回 null（调用方据此判「扫描面塌了」= 红，不是静默通过）。 */
function between(src, startAnchor, endAnchor, from = 0) {
  const a = src.indexOf(startAnchor, from)
  if (a < 0) return null
  const b = endAnchor ? src.indexOf(endAnchor, a + startAnchor.length) : -1
  if (endAnchor && b < 0) return null
  return b < 0 ? src.slice(a) : src.slice(a, b)
}
const countOccurrences = (src, needle) => src.split(needle).length - 1

/*** 从某个 `export function …(` 声明起，到下一个 `export function ` 之前的片段。
 * ⚠ 不能用「下一个块注释」当结束锚点——判据跑在**已剥注释**的代码上，注释锚点必然找不到
 * （首跑实测：ST-3 因此恒报「扫描面塌了」）。锚点塌了 ⇒ null ⇒ 调用方判红，不静默。 */
function fromDecl(src, declStart) {
  const a = src.indexOf(declStart)
  if (a < 0) return null
  const b = src.indexOf('\nexport function ', a + declStart.length)
  return b < 0 ? src.slice(a) : src.slice(a, b)
}

// ── ST-1 R2：条目做瘦 ────────────────────────────────────────────────────────
/*** 折叠态 = `EventItem` 里 `if (!open) { … }` 到紧随其后的展开态 `return (` 之间那一段。
 * 该段里**只许**有：日期（`fmtDate(ev.date)`）+ 标题（`{ev.title}`）+ 状态徽标/计数/展开入口；
 * 摘要（`summaryForDisplay` / `ev.summary`）、信源（`SourcesAndTags` / `EventSourceList` /
 * `SourceChip`）、配图（`EventImage`）一律不许出现——它们只有一个归属地：展开态。 */
export function judgeR2CollapsedThin(timeline) {
  const v = []
  const collapsed = between(timeline, '  if (!open) {', '\n  return (\n    <div')
  if (collapsed == null) {
    v.push('扫描面塌了：定位不到 EventItem 的折叠分支（`if (!open) {` … 展开态 `return (`）——判据空转，按红处理')
    return v
  }
  for (const [what, needle] of [
    ['摘要（summaryForDisplay）', 'summaryForDisplay'],
    ['摘要（ev.summary）', 'ev.summary'],
    ['信源/标签块（SourcesAndTags）', 'SourcesAndTags'],
    ['R3 信源列表区（EventSourceList）', 'EventSourceList'],
    ['信源 chip（SourceChip）', 'SourceChip'],
    ['配图（EventImage）', 'EventImage'],
  ]) {
    if (collapsed.includes(needle)) v.push(`折叠态里出现${what} —— R2 要求条目 = 日期 + 标题，摘要与信源移出条目`)
  }
  if (!collapsed.includes('fmtDate(ev.date)')) v.push('折叠态里找不到日期槽位 `fmtDate(ev.date)`（R2 的"日期"半边没了）')
  if (!collapsed.includes('{ev.title}')) v.push('折叠态里找不到标题槽位 `{ev.title}`（R2 的"标题"半边没了）')
  // 详情区必须存在且承载摘要 —— 否则"移出条目"变成"删掉"
  if (!timeline.includes('data-unit="event-summary"')) v.push('找不到详情区摘要槽位 `data-unit="event-summary"`（摘要被删了，不是被移出）')
  return v
}

// ── ST-2 R3：信源列表区 ──────────────────────────────────────────────────────
export function judgeR3SourceList(timeline) {
  const v = []
  if (!timeline.includes('data-block="event-sources"')) v.push('找不到 R3 信源列表区的 DOM 锚点 `data-block="event-sources"`')
  if (countOccurrences(timeline, 'data-unit="source-link"') < 2) {
    v.push('「原文标题」槽位 `data-unit="source-link"` 必须**外链态与降级态各一处**（现在 <2）——两态槽位都在才算 DOM 契约不随数据面变化')
  }
  if (!timeline.includes('data-unit="source-names"')) v.push('找不到 R3 的「信源名」槽位 `data-unit="source-names"`')
  if (!timeline.includes(".join('/')")) v.push('信源名没有按 R3 的 `/` 连接（找不到 `.join(\'/\')`）')
  if (!timeline.includes('<EventSourceList ev={ev} />')) v.push('信源列表区没有被详情区渲染（`<EventSourceList ev={ev} />` 不在 EventDetailBody 里）')
  const detail = between(timeline, 'function EventDetailBody({', '\nfunction ')
  if (detail == null) v.push('扫描面塌了：定位不到 `EventDetailBody` —— 判据空转，按红处理')
  else if (!detail.includes('<EventSourceList')) v.push('R3 信源列表区不在 `EventDetailBody` 内（离开详情区 = 又会回到条目里）')
  return v
}

// ── ST-3 / ST-4 R4：chip 外链 + 优雅降级 ─────────────────────────────────────
export function judgeR4ChipExternal(chips) {
  const v = []
  const chip = fromDecl(chips, 'export function SourceChip(')
  if (chip == null) {
    v.push('扫描面塌了：定位不到 `export function SourceChip(` —— 判据空转，按红处理')
    return v
  }
  if (!chip.includes('href={href}')) {
    v.push('SourceChip 没有接上事件级外链（找不到 `href={href}`）')
    return v
  }
  // ★ 只在 `href={href}` 之后的窄窗口里取 target/rel：JSX 属性区里不可能夹注释 ⇒ 与剥注释策略
  //   解耦，杜绝"注释里写了一句 rel=…"就判绿。
  const at = chip.indexOf('href={href}')
  const attrs = chip.slice(at, at + 400)
  if (!attrs.includes('target="_blank"')) v.push('SourceChip 外链缺 `target="_blank"`（X8：出站必须新开标签页）')
  if (!attrs.includes('rel="noopener noreferrer"')) v.push('SourceChip 外链缺 `rel="noopener noreferrer"`（X5 红线：不许无 rel 外链）')
  if (!chip.includes('safeSourceUrl')) v.push('SourceChip 没有走 `safeSourceUrl` 协议校验（可能直接吃任意字符串）')
  return v
}

export function judgeR4Degrade(chips) {
  const v = []
  if (countOccurrences(chips, 'data-source-chip=') < 2) {
    v.push('`data-source-chip` 必须**外链态与降级态各一处**（现在 <2）——降级态不得改 DOM 契约')
  }
  const safe = fromDecl(chips, 'export function safeSourceUrl(')
  if (safe == null) v.push('扫描面塌了：定位不到 `safeSourceUrl` —— 判据空转，按红处理')
  else if (!safe.includes('/^https?:\\/\\//i')) v.push('`safeSourceUrl` 没有做 http(s) 协议白名单（伪协议/协议相对地址会变成可点外链）')
  // 禁用项：回退注册表 url（源头级首见 URL）——盲测「林甸事件挂锑旧文」的显示端主因
  const chip = between(chips, 'export function SourceChip(') ?? ''
  if (/\bsafeSourceUrl\(\s*s\.url\s*\)/.test(chip) || /href=\{\s*s\.url\s*\}/.test(chip)) {
    v.push('⚠ 回退了注册表 `s.url`——只许用调用方传入的事件级 url')
  }
  return v
}

// ── ST-5 R6：口径注脚 ───────────────────────────────────────────────────────
export function judgeR6Provenance(story, river) {
  const v = []
  const storyFoot = between(story, '<footer data-block="chart-provenance"', '</footer>')
  const riverFoot = between(river, '<footer data-block="chart-provenance"', '</footer>')
  if (storyFoot == null) {
    v.push('专题页找不到口径注脚 `<footer data-block="chart-provenance" …>`（DS-P3：注脚必须在 DOM 文本内）')
    return v
  }
  if (riverFoot == null) v.push('扫描面塌了：NewsRiver 的同名注脚块不见了（无法证明"原样复用"）—— 按红处理')
  // 可读性改造后：口径注脚正文抬到 13px（不再用 font-mono 11px 小字当正文），
  // 但 Story 与 NewsRiver 两个入口仍必须复用同一块根级版式签名。
  for (const [cls, why] of [
    ['border-t border-rule', 'rule 上边框'],
    ['text-[13px]', '读者可读字号（13px，不低于 12px 地板）'],
    ['leading-6', '正文行高'],
    ['text-ink2', 'ink2 次级文字'],
  ]) {
    if (!storyFoot.includes(cls)) v.push(`注脚缺 ${cls}（${why}）——R6 要求**结构与样式原样复用** NewsRiver 的块`)
    if (riverFoot && !riverFoot.includes(cls)) v.push(`NewsRiver 的同名注脚块也不再含 ${cls}（真源漂移）`)
  }
  for (const word of ['数据来源', '更新频率', '事件计数口径']) {
    if (!storyFoot.includes(word)) v.push(`注脚缺「${word}」——R6 明列的三段（数据来源 / 更新频率 / 事件计数口径）`)
  }
  if (!storyFoot.includes('data-block="source-note"')) v.push('注脚里没有 `<span data-block="source-note">`（数据来源的具体口径行）')
  return v
}

// ── ST-6 R5：事件要素行 ─────────────────────────────────────────────────────
export function judgeR5StoryMeta(story) {
  const v = []
  const row = between(story, '<dl data-block="story-meta"', '</dl>')
  if (row == null) {
    v.push('专题页顶部找不到事件要素行 `<dl data-block="story-meta">`（R5：时间/地点独立成行）')
    return v
  }
  if (!row.includes('时间')) v.push('事件要素行缺「时间」格')
  if (!row.includes('地点')) v.push('事件要素行缺「地点」格')
  if (!row.includes('eventDateSpan(story)')) v.push('「时间」不是取自 `eventDateSpan(story)`（R5 的取值口径）')
  if (!row.includes('story.location?.place')) v.push('「地点」不是取自 `story.location?.place`（R5 的取值口径）')
  if (!story.includes('function eventDateSpan(')) v.push('找不到 `eventDateSpan` 实现（时间格的单一真源）')
  return v
}

// ── ST-7 R1/R8：确认不改 ────────────────────────────────────────────────────
export function judgeR1R8Unchanged(story, timeline) {
  const v = []
  // R8：章节导航恰为三锚点（多了 = 加章节、少了 = 丢章节，两向都红）
  const nav = between(story, 'aria-label="本页章节"', '</nav>')
  if (nav == null) {
    v.push('扫描面塌了：找不到 `aria-label="本页章节"` 的章节导航 —— 判据空转，按红处理')
  } else {
    const anchors = [...nav.matchAll(/\['(#[a-z-]+)',\s*'[^']+'\]/g)].map((m) => m[1])
    const want = ['#timeline', '#forecast', '#related']
    if (anchors.join(',') !== want.join(',')) {
      v.push(`章节导航必须**恰为** ${want.join('/')} 三锚点，实测 [${anchors.join(', ')}]（R8：不抄 BBC 真分页，也不加章节）`)
    }
  }
  // R8：不得加 UI 分页（分页语义已由 eventTotal/eventsTruncated + /api/story/:id/events 承担）。
  // 只识别真正的分页控件/参数，不能把「返回上一页」这种历史导航误当分页。
  for (const [file, src] of [[F_STORY, story], [F_TIMELINE, timeline]]) {
    for (const bad of ['data-pagination', '?page=']) {
      if (src.includes(bad)) v.push(`${file} 出现 UI 分页痕迹「${bad}」——R8 明确不抄真分页`)
    }
    if (/<(?:button|a|Link)\b[^>]*>\s*(?:上一页|下一页)\s*<\/(?:button|a|Link)>/.test(src)) {
      v.push(`${file} 出现「上一页／下一页」分页按钮或链接——R8 明确不抄真分页`)
    }
    if (/\b(?:aria-label|title)=["'](?:上一页|下一页)["']/.test(src)) {
      v.push(`${file} 出现精确命名为「上一页／下一页」的分页控件——R8 明确不抄真分页`)
    }
  }
  // R7/P7 撤销：不得出现双把手/拖动时间轴
  if (/input[^>]*type="range"|role="slider"/.test(timeline)) {
    v.push('Timeline 出现 `input[type="range"]` / `role="slider"` —— P7 已撤销（17 个参考 URL 该控件零命中），不做双把手时间轴')
  }
  // R1：粒度保持"日"、分组保持"月"，不得硬造时分
  if (!timeline.includes('const fmtDate = (iso: string) => libFmtDate(iso)')) v.push('Timeline 的日期格式不再是单点 `libFmtDate`（R1：粒度保持日、不许本地自造格式）')
  if (!/const fmtMonth = \(iso: string\) => libFmtDate\(iso\)\.slice\(0, 7\)/.test(timeline)) v.push('Timeline 的月分组标签不再取 `YYYY-MM`（R1：分组保持月）')
  return v
}

// ── ST-8：零新造色值（范围 = 本次 3 文件）────────────────────────────────────
/*** 直接复用 `verify-ui.mjs` 的色值内核（`buildColorWhitelist` + `scanColorText`）：
 * 白名单 = `tailwind.config.js` 的 token；六/八位 hex 与"含字母的三位 hex"计入（纯数字三位
 * 如 `#114` 是 issue 引用，不误报）；rgb 三元组必须 ∈ token（M9 只额外豁免无色相黑白）。
 * ⚠ 这不是"第二套全树实现"：全树范围仍以 verify-ui 的「色值白名单（零新造色值）」为唯一真源，
 * 本组只把**范围**收到本次 3 文件，用于回答「本次有没有偷偷加一档色」。 */
export function judgeColorWhitelist(files, wl) {
  const v = []
  let literals = 0
  for (const [rel, src] of files) {
    const r = scanColorText(rel, src, wl)
    literals += r.literals
    for (const b of r.bad) v.push(`${b.f}:${b.line} ${b.tok}（${b.why}）`)
  }
  if (literals === 0) v.push('三文件一个色值字面量都没扫到 —— 扫描面塌了（判据空转），按红处理')
  return v
}

// ── A 组：静态判据 + 负控 ────────────────────────────────────────────────────
const raw = {
  [F_STORY]: read(F_STORY),
  [F_TIMELINE]: read(F_TIMELINE),
  [F_CHIPS]: read(F_CHIPS),
  [F_RIVER]: read(F_RIVER),
}
// 判据一律跑在**去注释后的代码**上（见 stripComments 的起因）；色值判据跑原始文本
// （与 verify-ui 同口径：注释里的新色值同样计入 —— 它是口径漂移源）。
const code = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, stripComments(v)]))
const wl = buildColorWhitelist(read(F_TAILWIND))

const GROUPS = [
  { id: 'ST-1', name: 'R2 条目做瘦（折叠态 = 日期 + 标题）', fn: () => judgeR2CollapsedThin(code[F_TIMELINE]) },
  { id: 'ST-2', name: 'R3 信源列表区（原文标题槽位 + 信源名 `/` 连接）', fn: () => judgeR3SourceList(code[F_TIMELINE]) },
  { id: 'ST-3', name: 'R4 信源 chip 接外链（target + rel）', fn: () => judgeR4ChipExternal(code[F_CHIPS]) },
  { id: 'ST-4', name: 'R4 优雅降级（两态同 DOM 契约 · 不回退注册表 url）', fn: () => judgeR4Degrade(code[F_CHIPS]) },
  { id: 'ST-5', name: 'R6 口径注脚在 DOM（原样复用 NewsRiver 块）', fn: () => judgeR6Provenance(code[F_STORY], code[F_RIVER]) },
  { id: 'ST-6', name: 'R5 事件要素行（时间/地点）', fn: () => judgeR5StoryMeta(code[F_STORY]) },
  { id: 'ST-7', name: 'R1/R8 确认不改（日粒度·月分组·三锚点·零分页·零双把手）', fn: () => judgeR1R8Unchanged(code[F_STORY], code[F_TIMELINE]) },
  { id: 'ST-8', name: '零新造色值（范围 = 本次 3 文件，内核复用 verify-ui）', fn: () => judgeColorWhitelist([[F_STORY, raw[F_STORY]], [F_TIMELINE, raw[F_TIMELINE]], [F_CHIPS, raw[F_CHIPS]]], wl) },
]

// 负控：每条判据一份"应当被判红"的变体（内存里改、不落盘、不碰真源）。
// ★ 变异必须落在**判据真正读的那段**（首跑教训：ST-3 的 `rel=` 在文件头注释里也有一份，
//   全局 replace 只改到注释 ⇒ 负控空转、判据其实没被测到）。
const mutateAfter = (src, anchor, from, to) => {
  const i = src.indexOf(anchor)
  if (i < 0) return src
  const j = src.indexOf(from, i)
  if (j < 0) return src
  return src.slice(0, j) + to + src.slice(j + from.length)
}
const NEG = [
  {
    id: 'ST-1', file: F_TIMELINE, why: '把摘要搬回折叠态',
    mutate: (s) => mutateAfter(s, '  if (!open) {', '{ev.title}', '{ev.title}{summaryForDisplay(ev)}'),
    run: (s) => judgeR2CollapsedThin(s),
  },
  {
    id: 'ST-2', file: F_TIMELINE, why: '去掉信源名 `/` 连接',
    mutate: (s) => s.replace(".join('/')", ".join('、')"),
    run: (s) => judgeR3SourceList(s),
  },
  {
    id: 'ST-3', file: F_CHIPS, why: 'SourceChip 外链去掉 rel',
    mutate: (s) => mutateAfter(s, 'export function SourceChip(', 'rel="noopener noreferrer"', ''),
    run: (s) => judgeR4ChipExternal(s),
  },
  {
    id: 'ST-4', file: F_CHIPS, why: '降级态丢掉 data-source-chip',
    mutate: (s) => mutateAfter(s, 'export function SourceChip(', '<span data-source-chip={s.id}', '<span'),
    run: (s) => judgeR4Degrade(s),
  },
  {
    id: 'ST-5', file: F_STORY, why: '注脚删掉「更新频率」',
    mutate: (s) => s.replace(/更新频率/g, '刷新节奏'),
    run: (s) => judgeR6Provenance(s, code[F_RIVER]),
  },
  {
    id: 'ST-6', file: F_STORY, why: '事件要素行去掉「地点」格',
    mutate: (s) => s.replace('<dt className="text-ink2">地点</dt>', '<dt className="text-ink2">位置</dt>'),
    run: (s) => judgeR5StoryMeta(s),
  },
  {
    id: 'ST-7', file: F_STORY, why: '加入真实的「下一页」分页按钮（「返回上一页」不得误伤）',
    mutate: (s) => `${s}\n<button>下一页</button>`,
    run: (s) => judgeR1R8Unchanged(s, code[F_TIMELINE]),
  },
  {
    id: 'ST-8', file: F_CHIPS, why: '塞一个非 token 十六进制色值',
    mutate: (s) => `const x = '#123456'\n${s}`,
    run: (s) => judgeColorWhitelist([['<mutant>', s]], wl),
  },
]

console.log('════ 专题页时间线机检（R1–R8）════')
console.log(`  仓库 ${REPO}`)
console.log(`  被测文件 ${F_STORY} · ${F_TIMELINE} · ${F_CHIPS}（对照 ${F_RIVER}）`)
console.log(`  token 色值表 ${wl.size} 个（源自 ${F_TAILWIND}）`)
console.log('')
console.log('── A 组：静态判据（零 DB / 零网 / 零浏览器）──')

const results = GROUPS.map((g) => ({ ...g, violations: g.fn() }))
for (const r of results) {
  if (r.violations.length) {
    console.log(`  ✖ ${r.id} ${r.name}`)
    for (const x of r.violations) console.log(`      · ${x}`)
  } else {
    console.log(`  ✔ ${r.id} ${r.name}`)
  }
}

console.log('')
console.log('── 负控（每条判据必须能被击穿；不击穿 = 判据空转）──')
let negOk = 0
for (const n of NEG) {
  const src = code[n.file]
  const mutated = n.mutate(src)
  const changed = mutated !== src
  const hit = changed && n.run(mutated).length > 0
  if (hit) {
    negOk++
    console.log(`  ✔ ${n.id} 负控击穿：${n.why}`)
  } else {
    console.log(`  ✖ ${n.id} 负控**未**击穿（${changed ? '判据对该变体视而不见' : '变异没生效——负控自身失效'}）：${n.why}`)
  }
}

// ── B 组：联机 DOM（--live=<baseUrl> 门控）────────────────────────────────────
const liveArg = process.argv.find((a) => a.startsWith('--live='))
const storyArg = process.argv.find((a) => a.startsWith('--story='))
let liveFail = 0
let liveRun = 0

if (liveArg) {
  const BASE = liveArg.slice('--live='.length).replace(/\/$/, '')
  const storyId = storyArg ? storyArg.slice('--story='.length) : 'commodity-SPOT-CU'
  console.log('')
  console.log(`── B 组：联机 DOM（${BASE}/story/${storyId}，1280×800；只读 GET）──`)
  const CHROME = process.env.BL_UI_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const PROFILE = process.env.BL_UI_PROFILE ?? '/tmp/bl-story-timeline-check-profile'
  try {
    const puppeteer = (await import('puppeteer-core')).default
    const browser = await puppeteer.launch({
      executablePath: CHROME, headless: true, userDataDir: PROFILE,
      args: ['--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check'],
    })
    try {
      for (const p of await browser.pages()) await p.close().catch(() => {})
      const page = await browser.newPage()
      await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false })
      await page.goto(`${BASE}/story/${storyId}`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForFunction(`document.querySelectorAll('[id^="ev-"]').length > 0`, { timeout: 60_000 })
      await new Promise((r) => setTimeout(r, 2000))

      const dom = await page.evaluate(`(() => {
        const txt = (el) => el ? (el.textContent || '').replace(/\\s+/g, ' ').trim() : null
        const srcBlock = document.querySelector('[data-block="event-sources"]')
        const names = document.querySelector('[data-unit="source-names"]')
        const link = document.querySelector('[data-unit="source-link"]')
        const prov = document.querySelector('[data-block="chart-provenance"]')
        const meta = document.querySelector('[data-block="story-meta"]')
        const ext = [...document.querySelectorAll('a[href]')].filter((a) => /^https?:/i.test(a.getAttribute('href') || ''))
        return {
          items: document.querySelectorAll('[id^="ev-"]').length,
          summaries: document.querySelectorAll('[data-unit="event-summary"]').length,
          srcBlocks: document.querySelectorAll('[data-block="event-sources"]').length,
          sourceNames: txt(names), sourceLinkTag: link ? link.tagName : null, sourceLinkTxt: txt(link),
          chips: document.querySelectorAll('[data-source-chip]').length,
          provText: txt(prov), provTag: prov ? prov.tagName : null,
          metaText: txt(meta),
          navHrefs: [...document.querySelectorAll('nav[aria-label="本页章节"] a')].map((a) => a.getAttribute('href')),
          ext: ext.map((a) => ({ href: a.getAttribute('href'), rel: a.getAttribute('rel'), target: a.getAttribute('target') })),
          rangeInputs: document.querySelectorAll('input[type="range"], [role="slider"]').length,
        }
      })()`)

      const say = (ok, name, detail, soft = false) => {
        liveRun++
        if (ok === null) { console.log(`  ⊘ ${name} —— ${detail}`); return }
        if (ok) console.log(`  ✔ ${name} —— ${detail}`)
        else if (soft) { console.log(`  ⊘ ${name} —— ${detail}`) }
        else { liveFail++; console.log(`  ✖ ${name} —— ${detail}`) }
      }

      say(dom.items > 0, 'B-1 时间线条目已渲染', `${dom.items} 条`)
      // R2：默认摊开 ≤1 条，其余是瘦条目
      say(dom.summaries >= 1 && dom.summaries <= 1,
        'B-2 R2 条目做瘦（DOM 里摘要区 ≤1 处 = 仅默认摊开的那条）',
        `摘要区 ${dom.summaries} 处 / 条目 ${dom.items} 条`)
      // R3：信源列表区在 DOM，且"原文标题"槽位 + "信源名"槽位都在
      say(dom.srcBlocks >= 1 && dom.sourceLinkTag != null && dom.sourceNames,
        'B-3 R3 信源列表区在 DOM（原文标题槽位 + 信源名槽位）',
        `区块 ${dom.srcBlocks} · 槽位 <${dom.sourceLinkTag}> · 信源名「${dom.sourceNames}」`)
      // R4：有外链就必须带 rel；0 条 ⇒ 如实打印"数据面未下发"，不判绿也不判红
      if (dom.ext.length === 0) {
        say(null, 'B-4 R4 外链属性（target+rel）', '⊘ 不适用：本页 0 条 http(s) 外链——事件级 URL 未在该取数通路下发（实测依据见报告）；判据本体由 ST-3 静态判 + 负控看守')
      } else {
        const bad = dom.ext.filter((a) => a.target !== '_blank' || !/noopener/.test(a.rel ?? ''))
        say(bad.length === 0, 'B-4 R4 外链属性（target+rel）', `${dom.ext.length} 条外链，缺属性 ${bad.length} 条`)
      }
      // R4 降级：chip 在 DOM（两态都带 data-source-chip）
      say(dom.chips >= 1, 'B-5 R4 信源 chip 带 data-source-chip（降级态契约）', `${dom.chips} 枚`)
      // R6
      say(dom.provTag === 'FOOTER' && /数据来源/.test(dom.provText ?? '') && /更新频率/.test(dom.provText ?? '') && /事件计数口径/.test(dom.provText ?? ''),
        'B-6 R6 口径注脚在 DOM（数据来源 / 更新频率 / 事件计数口径）',
        `<${dom.provTag}>「${(dom.provText ?? '').slice(0, 72)}…」`)
      // R5：时间格必须渲染；**地点格按数据面条件判**——有 `story.location.place` 就必须渲染，
      // 没有就不许凭空造一个（"值 != null 才渲染"是本仓元信息行的既有口径）。
      let place = null
      try {
        const st = await (await fetch(`${BASE}/api/state`, { headers: { accept: 'application/json' } })).json()
        place = (st.stories ?? []).find((s) => s.id === storyId)?.location?.place ?? null
      } catch {
        place = undefined // 取不到 → 只判时间半边，并如实打印（不静默当通过）
      }
      const hasShiJian = /时间/.test(dom.metaText ?? '')
      const hasDiDian = /地点/.test(dom.metaText ?? '')
      if (place === undefined) {
        say(hasShiJian, 'B-7 R5 事件要素行（时间格）', `「${dom.metaText}」· 地点条件未判（/api/state 取不到）`)
      } else {
        say(hasShiJian && (place ? hasDiDian : true),
          'B-7 R5 事件要素行（时间格 + 地点按数据面条件渲染）',
          place
            ? `「${dom.metaText}」· story.location.place =「${place}」`
            : `「${dom.metaText}」· 该专题 location.place 为空 ⇒ 地点格不渲染（不发明占位值），地点半边本次「不适用」`)
      }
      // R8
      say(dom.navHrefs.join(',') === '#timeline,#forecast,#related', 'B-8 R8 章节导航三锚点', `[${dom.navHrefs.join(', ')}]`)
      // P7
      say(dom.rangeInputs === 0, 'B-9 P7 无双把手时间轴', `input[type=range]/role=slider ${dom.rangeInputs} 个`)
    } finally {
      await browser.close()
    }
  } catch (err) {
    liveFail++
    console.log(`  ✖ B 组无法运行：${err?.message ?? err}`)
    console.log('      （若为 Chrome 启动/连接失败：用 BL_UI_CHROME 指定浏览器路径，或先起 dev server）')
  }
} else {
  console.log('')
  console.log('── B 组：联机 DOM —— ⊘ 未跑（需 `--live=<baseUrl>` 门控；CI 口径默认不跑）──')
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────
const staticFail = results.filter((r) => r.violations.length).length
const failed = staticFail > 0 || negOk !== NEG.length || liveFail > 0
console.log('')
console.log('──── 汇总 ────')
console.log(`  A 组静态判据 通过 ${results.length - staticFail} / ${results.length}，失败 ${staticFail}`)
console.log(`  负控 击穿 ${negOk} / ${NEG.length}`)
console.log(liveArg ? `  B 组联机判据 跑 ${liveRun} 条，失败 ${liveFail}` : '  B 组联机判据 未跑（--live 未给）')
console.log('  本闸覆盖 R1/R2/R3/R4/R5/R6/R8 + P7 撤销；R7（按天胶囊）本次**未做**，无判据')
if (failed) {
  console.error('\n专题页时间线机检 FAIL ❌')
  console.error('  修法：按上面每条判据的红字修被测文件；**绝不为了让本闸变绿去删判据或改口径**。')
  console.error('  若某条判据确已过时（设计清单变更/参考站取证推翻），须先改  R1–R8 的规格文本再改本闸，')
  console.error('  并在 `历史记录` 登记「删了哪条、为什么、被哪条取代」。')
  process.exit(1)
}
console.log('\n专题页时间线机检 PASS ✅（A 组 8/8 + 负控 8/8' + (liveArg ? ' + B 组联机全绿' : '') + '）')
