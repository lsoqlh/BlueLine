// 用户可见词表（宏观 / 完整模式）——**单一出处**
//
// 背景：宏观模式已把产品术语收敛为「预测复盘 / 待验证 /
// 判断依据 / 预测验证」，但今日页与宏观日历条仍混用旧词（「本页待验证」「仅示待验证」
// 「预测复盘」「预测依据」「预测命中率」）——同一实体在不同页面两个名字，且 0 验证快照下
// 「预测命中率」像已有统计结果。统一词表 + 加文案契约测试，防止旧词回潮。
//
// 设计：
//   · 本文件是**唯一出处**；页面/组件只从这里取词，不再写字面量（`scripts/check-web-review.mjs`
//     的 BL-WEB-016 静态契约会扫描 TodayPage / MacroCalendarStrip 的非注释文本，
//     出现旧词即 CI 红）。
//   · `full` 变体保留回滚态（`VITE_PRODUCT_MODE=full`）的历史措辞，逐字不变；
//     改词只动 `macro` 一侧。
//   · 该模块是零依赖叶子（server/ 下前后端共享模块，前端经 `src/server-modules.d.ts` 声明导入）：
// `server/product-copy.mjs` 可被纯 node 机检直接 import（见check-web- BL-WEB-016），
//     也让「词表」本身可机检、不靠人眼。

/** 术语对：`macro` = 宏观模式当前口径；`full` = 完整模式回滚态历史措辞。 */
export const PRODUCT_TERMS = Object.freeze({
  /** 预测复盘（一级页名） */
  ledger: Object.freeze({ macro: '预测复盘', full: '预测复盘' }),
  /** 待验证状态（徽标/计数前缀） */
  pending: Object.freeze({ macro: '待验证', full: '待验证' }),
  /** 待验证条目名词 */
  pendingNoun: Object.freeze({ macro: '待验证预测', full: '待验证预测' }),
  /** 依据徽标 */
  evidence: Object.freeze({ macro: '判断依据', full: '预测依据' }),
  /** 台账参与口径（日历/事实条用） */
  verdictScope: Object.freeze({ macro: '预测验证', full: '预测命中率' }),
})

/** 取术语（未知 key 直接抛错——防止拼写错误静默退化成 undefined 文本）。 */
export function term(key, macro) {
  const pair = PRODUCT_TERMS[key]
  if (!pair) throw new Error(`product-copy: unknown term "${key}"`)
  return macro ? pair.macro : pair.full
}

/** 取文案对的一侧（同上：未知 key 抛错）。 */
export function pick(pair, macro) {
  if (!pair || typeof pair !== 'object' || !('macro' in pair) || !('full' in pair)) {
    throw new Error('product-copy: pick() expects {macro, full} pair')
  }
  return macro ? pair.macro : pair.full
}

/** 占位符替换：`fmt('共 {total} 条', { total: 3 })` → `共 3 条`（缺 key 保留原样，不静默空串）。 */
export function fmt(template, vars = {}) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match
  ))
}

/** 今日页文案（点名的6处 + 徽章/说明）。 */
export const TODAY_COPY = Object.freeze({
  sub: Object.freeze({
    macro: '打开先看：本页待验证的预测判断 + 近 48 小时政策/供给/地缘事实',
    full: '打开先看：全站高价值待验证预测 + 近 48 小时全站动态',
  }),
  heroBadge: Object.freeze({
    macro: '本页待验证 · 榜首',
    full: '本页待验证 · 榜首',
  }),
  listHintTitle: Object.freeze({
    macro: '仅示本页可见的待验证预测；排序=重要度优先、同档按时效',
    full: '仅示本页可见的待验证预测；排序=重要度优先、同档按时效',
  }),
  listHint: Object.freeze({
    macro: '仅示待验证 · 已显示 {shown} / 共 {total} 条',
    full: '仅示待验证 · 已显示 {shown} / 共 {total} 条',
  }),
  listHintEmpty: Object.freeze({
    macro: '仅示待验证预测',
    full: '仅示待验证预测',
  }),
  emptyAll: Object.freeze({
    macro: '今日无待验证预测',
    full: '今日无待验证预测',
  }),
  emptyOthers: Object.freeze({
    macro: '今日主预测之外暂无其他待验证预测',
    full: '今日主预测之外暂无其他待验证预测',
  }),
  groupFootnote: Object.freeze({
    macro: '本组 = 全站第 2 名起（榜首见上方主预测卡）；其余待验证预测去预测复盘查看',
    full: '本组 = 全站第 2 名起（榜首见上方主预测卡）；其余待验证预测去预测复盘查看',
  }),
  groupFootnoteAll: Object.freeze({
    macro: '本组已全部列出 · 共 {total} 条待验证预测（仅示前 {shown} 名）· 更早/已验证去预测复盘',
    full: '本组已全部列出 · 共 {total} 条待验证预测（仅示前 {shown} 名）· 更早/已验证去预测复盘',
  }),
  footerFeed: Object.freeze({
    macro: '更新流 = 服务端 /api/feed 跨专题近 48 小时（已去重）；专题页时间线按需加载全量 · 见更早→预测复盘',
    full: '更新流 = 服务端 /api/feed 跨专题近 48 小时（已去重）；专题页/个股页时间线按需加载全量 · 见更早→预测复盘',
  }),
  feedEvidenceBadge: Object.freeze({
    macro: '判断依据',
    full: '预测依据',
  }),
  feedEvidenceTitle: Object.freeze({
    macro: '该动态正被一条待验证预测用作依据',
    full: '该动态正被一条待验证预测用作依据',
  }),
})

/** 宏观日历条文案（日历事实不参与验证，宏观模式不出现「预测命中率」）。 */
export const MACRO_CALENDAR_COPY = Object.freeze({
  strip: Object.freeze({
    macro: '日程事实 · 不参与预测验证',
    full: '日程事实 · 不参与预测命中率',
  }),
  stripTitle: Object.freeze({
    macro: 'FOMC/CPI/OPEC/交割日为提前公布的确定性日程，矿商财报日为 EODHD 已公布日程——均只展示，不参与预测验证',
    full: 'FOMC/CPI/OPEC/交割日为提前公布的确定性日程，矿商财报日为 EODHD 已公布日程——均只展示，不参与预测命中率验证',
  }),
})

/** 专题证据头（StoryEvidenceHeader）词表（专题页仍出现「待验证」）。 */
export const STORY_EVIDENCE_COPY = Object.freeze({
  nextEmpty: Object.freeze({ macro: '暂无待验证预测', full: '暂无待验证预测' }),
  nextFootnote: Object.freeze({ macro: '按预计日期升序 · 仅待验证条目', full: '按预计日期升序 · 仅未复盘条目' }),
  ledgerPendingLabel: Object.freeze({ macro: '待验证', full: '待验证' }),
})

/** 事件页「关联预测」（EventPage ForecastSection）词表。 */
export const EVENT_FORECAST_COPY = Object.freeze({
  primaryCount: Object.freeze({ macro: '主专题 · 待验证 {n} 条', full: '主专题 · 待验证 {n} 条' }),
  relatedCount: Object.freeze({ macro: '关联专题 · 待验证 {n} 条', full: '关联专题 · 待验证 {n} 条' }),
  promotedNote: Object.freeze({
    macro: '主专题「{title}」暂无待验证预测，先看该事件另一关联专题的预测',
    full: '主专题「{title}」暂无待验证预测，先看该事件另一关联专题的预测',
  }),
  restCount: Object.freeze({ macro: '{title} · 待验证 {n} 条', full: '{title} · 待验证 {n} 条' }),
})

/** 事件页空态（宏观模式）：与 FORECAST_EMPTY_TEXT 同键，措辞统一为「预测/待验证」。 */
export const EVENT_EMPTY_TEXT_MACRO = Object.freeze({
  gated: 'AI 评估过近期动态，暂未给出预测——没把握就不出，不代表看空。',
  insufficient: '该专题动态还少，暂不生成预测。',
  'not-evaluated': 'AI 尚未评估当前动态。',
  'no-pending': '预测均已到期验证，暂无待验证条目。',
  'no-event': '本专题暂无待验证预测——当前没有等待观察的后续判断，不代表看空。',
})
