// Blue Line — 内部 ID 文本清洗（**单一真源**，server + 共用）
//
// 背景
// 预测/裁决正文（rationale / verdict note / note）会回引内部事件编号；旧实现
//   （`server/util.mjs` 的 STRIP_ID_TOKEN 与 `src/modules/present/lib/cleanText.tsx` 的 ID_SRC 两份手写正则，
//   靠注释约束"必须一字不差同步"）只认 `srv-/ev-/ai-` 前缀、`事件id/id + 数字` 等少数形态，
//   对模型实际写出的 `（、1795732121090-0）`、`（证据事件 1788099091673-5）`、
//   `（动态1795474355608-0）`、`（事件-1795364428615-1）`、`（[1795803739101-0]…）`、
//   `（eventId：…）`、`（/1788886845049-0/…）` 等 5 类形态**完全不匹配**：实测当前库
//   11,707 条事件 rationale 中 281 条带内部编号，其中 275 条（98%）现行函数原样放过；
//   当前 /today 可见的 474 条待裁决里 33 条命中（16 个专题），且全部产生于 2026-11
//   —— 不是存量脏数据，是识别口径缺口，还在持续新增。
//
// 设计原则（本文件 = 唯一实现，别在调用方再写一份）：
//   1. **不变量，不枚举**：内部事件编号的数值部分是 13 位 epoch 毫秒（2014–2046），
//      任何该形态的数字（可带 `-<n>` 序号后缀、可带前导 `-`、可带字母前缀如 `SPOT-CU-`）
//      一律视为内部 ID；引用还可以带关键词（事件id/事件ID/历史事实锚id/id/eventId/
//      evidence/证据事件/动态ID）与分隔符（顿号/逗号/括号/斜杠/省略号）。
//      新形态不需要再改正则——这是旧实现反复漏的根因。
//   2. **只删 ID，不编内容**：剥除后做标点/括号收尾（空括号、悬挂顿号、重复标点、
//      未配对括号），但绝不补写来源、不改原意；无法解析的引用直接去掉。
//   3. **风险边界**：13 位数字只在 epoch 区间内才算 ID（日期 20261128、金额 1,234,567,890
//      等 8/10 位数字不受影响）；`事件`/`动态` 这类常用词只有在紧跟 ID 时随引用一起删。
//   4. 读侧（`server/db/access.mjs` 的 eventRowToForecastEvent）与写侧（pipeline/access
//      入库边界）共用本函数；前端 `src/modules/present/lib/cleanText.tsx` 也委托本模块（不再维护第二份正则）。

/** 13 位 epoch 毫秒（~ 2046）：内部事件 id 的数值形状。 */
const EPOCH = '(?:(?:1[4-9]|2[0-3])\\d{11})'

/** 数字 ID 前的字母前缀段（ticker / 市场后缀 / 实体 ref + 连字符，如 `SPOT-CU-`、`-ss-`、`-hk-`）。 */
const ALPHA_PREFIX = '(?:[A-Za-z][A-Za-z0-9.]*[-–—])+'

/** 被截断的 ID 残片：省略号 + 尾部若干位数字 + 可选 `-序号`（如 `…7890934951-0`）。 */
const TRUNC_ID = '(?:…|\\.{2,})\\s*\\d{6,}(?:[-–—]\\d{1,4})?'

/** 单个 ID 序列：可选前导连字符 + 可选字母前缀 + epoch（可连 epoch）+ 可选 `-序号` 后缀；或截断残片。 */
const ID_SEQ = `(?:${TRUNC_ID}|[-–—]?(?:${ALPHA_PREFIX})?${EPOCH}(?:[-–—]${EPOCH})*(?:[-–—]\\d{1,4})?)`

/** 引用内部的分隔符（不含中文正文字符、数字、字母；包含 id 常用的方括号/书名号形态）。 */
const INNER_SEP = '[\\s、,，;；:：\\-–—/\\\\|·…\\[\\]【】]+'

/** 引用前的分隔符（可为空；不含 `（`/`)`，括号交给收尾清理处理）。 */
const LEAD_SEP = '[\\s、,，;；:：\\-–—/\\\\|·…\\[\\]【】]*'

/** 引用关键词（长词在前；`id` 需词边界，避免吃掉 paid/video 之类英文词）。 */
const KEYWORD = '(?:证据事件|历史事实锚id|事件ID|事件id|动态ID|动态id|eventId|event_id|evidence|事件|动态|(?<![A-Za-z])id(?![A-Za-z]))'

/** 强引用关键词（不含常用词「事件/动态」）：只有它们才允许后接短编号（如 `id 4`）。 */
const STRONG_KEYWORD = '(?:证据事件|历史事实锚id|事件ID|事件id|动态ID|动态id|eventId|event_id|evidence|(?<![A-Za-z])id(?![A-Za-z]))'

/** 短编号（非 epoch）：`id 4` / `事件ID 7-2` 这类引用——只在强关键词后成立，避免误伤「事件 173 起」。 */
const SHORT_CITE = `${STRONG_KEYWORD}${LEAD_SEP}\\d{1,9}(?:[-–—]\\d{1,4})?`

/** 引用簇：可选关键词 + 一个或多个 ID 序列（分隔符连接）；或强关键词 + 短编号。全局匹配，一次性剥除。 */
const CITE_CLUSTER_RE = new RegExp(`${LEAD_SEP}(?:(?:${KEYWORD}${LEAD_SEP})?${ID_SEQ}(?:${INNER_SEP}${ID_SEQ})*|${SHORT_CITE})`, 'g')

/** 带前缀的内部 id（`srv-*` / `ev-*` / `ai-*`）：引用锚点候选；纯文本语境整段剥除。 */
const PREFIX_ID_RE = /(?:srv|ev|ai)-[A-Za-z0-9_.-]+/g

/** 需要清洗的最小判据：没有任何内部 ID / 引用痕迹的干净文本原样返回（不做标点归一）。 */
const NEEDS_CLEAN_RE = new RegExp([
  PREFIX_ID_RE.source,
  '-?(?:1[4-9]|2[0-3])\\d{11}',
  '…\\d{6,}',
  '[（(]\\s*[、，,；;：:]',
  '[（(]\\s*[）)]',
  '[（(]\\s*(?:事件|动态|证据事件|事件ID|事件id|动态ID|动态id|eventId|event_id|evidence|id)[\\s：:，、,。\\-–—]*[）)]',
  `${STRONG_KEYWORD}[\\s：:，、,。\\-–—]*\\d{1,9}`,
].join('|'))

/** 锚点提取：`srv-/ev-/ai-` id 连同紧邻的引用包裹（括号+关键词）一起匹配，组 1 = id 本体。 */
const ANCHOR_CITE_RE = new RegExp(
  `(?:[（(\\[【]\\s*)?(?:${STRONG_KEYWORD}\\s*[：:，、,。\\-–—]*\\s*)?((?:srv|ev|ai)-[A-Za-z0-9_.-]+)(?:\\s*[）)\\]】])?`,
  'g',
)

/** 残留的中文引用关键词（其后的 ID 已被剥除）：仅这些词是引用标记，不含常用词「事件/动态」。 */
const KEY_ONLY_ZH_RE = /(?:证据事件|历史事实锚id|事件ID|事件id|动态ID|动态id)(?![A-Za-z])[\s：:，、,。\-–—]*/g

/** 残留的英文引用关键词：只在其引用载荷已被剥除（后面紧跟闭括号/句末）时才删。 */
const KEY_ONLY_EN_RE = /(?<![A-Za-z])(?:eventId|event_id|evidence|id)(?![A-Za-z])[\s：:，、,。\-–—]*(?=[）)\]】\s]|$)/g

/**
 * 收尾清理：空括号、悬挂顿号/逗号、重复标点、未配对括号、孤立 `-数字` 残片。
 * @param {string} input
 * @returns {string}
 */
function cleanupPunctuation(input) {
  let s = input
  // 开括号后直接挂分隔符（`（、…` → `（…`）／闭括号前挂分隔符（`…，）` → `…）`）
  s = s.replace(/([（(\[【])\s*[、，,；;：:]+/g, '$1')
  s = s.replace(/[、，,；;：:]+\s*([）)\]】])/g, '$1')
  // 空括号 / 仅剩分隔符或裸引用词的括号（如 `（事件）`、`（动态）`、`（id）`）
  s = s.replace(/[（(]\s*(?:事件|动态|证据事件|事件ID|事件id|动态ID|动态id|eventId|event_id|evidence|id|…)[\s：:，、,。\-–—]*[）)]/g, '')
  s = s.replace(/[（(]\s*[）)]/g, '')
  s = s.replace(/[（(]\s*[、，,；;：:\-–—/\\|·…\s]*[）)]/g, '')
  s = s.replace(/[\[【]\s*[\]】]/g, '')
  // 孤立 `-数字` 残片（引用序号 `-0` 被留在中文后）：只删中文后、且后接标点/空白/括号的情形
  s = s.replace(/(?<=[\u4e00-\u9fff])[-–—]\d{1,4}(?=[\s、，,。；;：:）)\]】]|$)/g, '')
  // 相邻分隔符归一（`，、` / `、、` 等）
  s = s.replace(/[、，,；;：:]{2,}/g, (m) => (m.includes('，') || m.includes(',') ? '，' : m.includes('；') || m.includes(';') ? '；' : m.includes('：') || m.includes(':') ? '：' : '、'))
  // 分隔符紧贴句末标点 → 去掉分隔符
  s = s.replace(/[、，,；;：:]\s*(?=[。！？!?])/g, '')
  // 空白归一
  s = s.replace(/[ \t]{2,}/g, ' ')
  return s
}

/**
 * 去掉未配对的括号（``／`()`）：引用簇剥除常留下半截括号，
 * 配对正常的括号（正文里的 `（…）`）原样保留。
 * @param {string} input
 * @returns {string}
 */
function dropUnmatchedParens(input) {
  const src = String(input)
  const drop = new Set()
  const stack = []
  const open = new Set(['（', '('])
  const close = new Set(['）', ')'])
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (open.has(ch)) stack.push(i)
    else if (close.has(ch)) {
      if (stack.length) stack.pop()
      else drop.add(i)
    }
  }
  for (const i of stack) drop.add(i)
  if (!drop.size) return src
  let out = ''
  for (let i = 0; i < src.length; i++) if (!drop.has(i)) out += src[i]
  return out
}

/**
 * 剥除文本里的内部 ID（写库/展示/API 下发前的统一清洗）。
 * 幂等：对已清洗文本重复调用结果不变。
 * @param {unknown} raw
 * @returns {string}
 */
export function stripInternalIdText(raw) {
  let s = String(raw ?? '')
  if (!s) return ''
  // 干净文本原样返回：不因标点归一改动任何无引用痕迹的正文（避免误伤历史行）。
  NEEDS_CLEAN_RE.lastIndex = 0
  if (!NEEDS_CLEAN_RE.test(s)) return s
  // 最多迭代 3 次：本轮的剥除/收尾可能产生下一轮才匹配的空括号或重复标点（幂等收敛）。
  for (let i = 0; i < 3; i++) {
    const before = s
    s = s.replace(PREFIX_ID_RE, '')
    s = s.replace(CITE_CLUSTER_RE, '')
    s = s.replace(KEY_ONLY_ZH_RE, '')
    s = s.replace(KEY_ONLY_EN_RE, '')
    s = cleanupPunctuation(s)
    if (s === before) break
  }
  s = dropUnmatchedParens(s)
  return s.replace(/^[、，,；;：:\s]+/, '').replace(/[、，,；;：:\s]+$/, '')
}

/**
 * 分段：内部 id（`srv-/ev-/ai-`）可作为「相关事件」锚点保留，其余引用一律剥除。
 * 供前端 `CleanText` 渲染锚点使用；纯文本语境请直接用 stripInternalIdText。
 * @param {unknown} raw
 * @returns {{type: 'text'|'srv', text: string}[]}
 */
export function splitInternalIdTextParts(raw) {
  const text = String(raw ?? '')
  if (!text) return []
  const parts = []
  let last = 0
  const re = new RegExp(ANCHOR_CITE_RE.source, 'g')
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const before = stripInternalIdText(text.slice(last, m.index))
    if (before) parts.push({ type: 'text', text: before })
    parts.push({ type: 'srv', text: m[1] })
    last = m.index + m[0].length
  }
  const after = stripInternalIdText(text.slice(last))
  if (after) parts.push({ type: 'text', text: after })
  return parts
}

/** 是否含内部 ID（检测器只认内部 ID 形态；不含「需要收尾标点」这类普通规范化）。 */
export function hasInternalIdText(raw) {
  const text = String(raw ?? '')
  if (!text) return false
  NEEDS_CLEAN_RE.lastIndex = 0
  return NEEDS_CLEAN_RE.test(text)
}

/** 审计用检测器（报告同口径，供scripts/forecast-text-audit.mjs复用）。 */
export const INTERNAL_ID_AUDIT_PATTERNS = Object.freeze({
  /** 残缺引文：括号后直接挂顿号（`（、…`） */
  brokenCitationComma: /[（(]\s*、/g,
  /** 模型写进正文的 13 位 epoch 事件编号（可带前导负号/序号后缀） */
  generatedEventNumber: /-?\d{10,}-\d+/g,
  /** 带前缀的内部 id（`srv-*` / `ev-*` / `ai-*`） */
  internalSrvId: /\b(?:srv|ev|ai)-[A-Za-z0-9_.-]+/g,
})
