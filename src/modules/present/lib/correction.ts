/**
 * 更正贯穿展示层纯函数（5 端）。
 *
 * 数据契约（backend v30，`events.correction` / `hasCorrection`）：
 * · `correction` = 官方更正摘要原文，如「[已被中期财报更正：归母净利 87.53 亿元]」；
 * · `hasCorrection` = 存在性标记，与 correction 同进同出（无更正的行两个键都不带）；
 * · **原文数字一律不改**——title/summary/keywords.amounts 保持原报道口径（事实记录），
 * 更正只加标记 + 正确值，由展示层呈现。本模块只做「把更正摘要里的正确值取出来、
 * 与既有金额行对照」的展示层派生，**零数据写入、零改写原文**。
 *
 * 消费方：CorrectionMarks（事件卡 badge/更正行）、EventPage（金额行尾缀）、
 * ForecastLedger / StoryPage / BilibiliTimeline（翻案徽标判据）。 */
import type { AmountKeyword, NewsEvent } from '@/types/news'

/** 事件是否带官方更正（契约两键同进同出；只认 hasCorrection，不解析字符串）。 */
export function hasCorrection(ev: Pick<NewsEvent, 'hasCorrection' | 'correction'> | null | undefined): boolean {
  return Boolean(ev?.hasCorrection && ev.correction)
}

/** 更正行展示文案（「已更正：{correction}」）——原文照录，不裁不改（诚实：显示什么标什么）。 */
export function correctionLineText(ev: Pick<NewsEvent, 'correction'> | null | undefined): string {
  const c = String(ev?.correction ?? '').trim()
  return c ? `已更正：${c}` : ''
}

/**
 * 摘要展示文本（去重更正前缀）。
 * 背景：运维窗口曾把更正串**临时写进 summary 前缀**（数据标注，早于 correction 列）；
 * correction 列落库后，同一串会既在摘要前缀、又在更正行出现。展示层去重：summary 以
 * correction 串开头时剥掉该前缀（更正行紧随其后呈现，信息一字不丢）。
 * 无 correction 列（列未落库/未执行脚本）→ 原样返回，摘要前缀仍可见（兜底不丢更正）。 */
export function summaryForDisplay(ev: Pick<NewsEvent, 'summary' | 'hasCorrection' | 'correction'>): string {
  const s = String(ev?.summary ?? '')
  if (!hasCorrection(ev)) return s
  const c = String(ev.correction ?? '').trim()
  if (!c) return s
  const t = s.replace(/^\s+/, '')
  return t.startsWith(c) ? t.slice(c.length).replace(/^\s+/, '') : s
}

// ── 金额行更正（金额列表里「776」→「776（已更正为 87.53 亿元）」）──────────────────
// 口径：更正摘要给出的是「正确值」（数字 + 单位），金额行给出的是「原报道值」。
// 展示层只做同单位族对照——同单位、数字不同 → 该金额行尾挂「（已更正为 X）」。
// 单位族不同（如更正=人民币亿元、金额行=美元）不挂：无法证明指向同一笔钱，宁缺勿错。
// 多笔同单位金额并存时也不挂（无法判定更正指向哪一笔）——诚实优先于覆盖。

/** 金额单位族（万亿/亿/万 只按中文量级归族；货币单位按币种归族，'元' 归 CNY）。 */
type MoneyUnitFamily = '万亿' | '亿' | '万' | 'USD' | 'HKD' | 'AUD' | 'EUR' | 'CNY' | 'other'

/** 单位词表按「长词优先」排列（亿元 先于 亿；亿美元 先于 美元）——正则交替顺序即优先级。 */
const MONEY_RE = /(\d[\d,]*(?:\.\d+)?)\s*(万亿|亿美元|亿港元|亿澳元|亿欧元|亿元|万元|亿|万|美元|港元|澳元|欧元|元|USD|HKD|CNY|AUD|EUR)/

const UNIT_FAMILY: Record<string, MoneyUnitFamily> = {
  万亿: '万亿',
  亿美元: 'USD',
  亿港元: 'HKD',
  亿澳元: 'AUD',
  亿欧元: 'EUR',
  亿元: '亿',
  万元: '万',
  亿: '亿',
  万: '万',
  美元: 'USD',
  USD: 'USD',
  港元: 'HKD',
  HKD: 'HKD',
  澳元: 'AUD',
  AUD: 'AUD',
  欧元: 'EUR',
  EUR: 'EUR',
  元: 'CNY',
  CNY: 'CNY',
}

interface ParsedMoney {
  num: number
  unit: string
  family: MoneyUnitFamily
  /** 规范化展示串（数字原文 + 空格 + 单位原文，如「87.53 亿元」） */
  text: string
}

/** 从任意文本里取第一个「数字 + 单位」金额（无单位/无数字 → null）。 */
export function parseMoney(text: string | null | undefined): ParsedMoney | null {
  const m = String(text ?? '').match(MONEY_RE)
  if (!m) return null
  const num = Number(m[1].replace(/,/g, ''))
  if (!Number.isFinite(num)) return null
  return {
    num,
    unit: m[2],
    family: UNIT_FAMILY[m[2]] ?? 'other',
    text: `${m[1]} ${m[2]}`,
  }
}

/** 更正摘要里的正确金额（无「数字+单位」可解析 → null；不发明值）。 */
export function correctedMoneyOf(ev: Pick<NewsEvent, 'correction'> | null | undefined): ParsedMoney | null {
  return parseMoney(ev?.correction)
}

/**
 * 金额行的更正尾缀（不适用 → null）：
 * · 事件无更正 / 更正里解析不出正确值 → null；
 * · 金额行解析不出「数字+单位」或单位族与更正不同 → null；
 * · 金额行数字与更正数字相同（该行本就是正确值）→ null；
 * · 同单位族金额行不唯一（无法判定更正指向哪一笔）→ null。
 * 返回形如「（已更正为 87.53 亿元）」。 */
export function amountCorrectionSuffix(
  amount: AmountKeyword | null | undefined,
  amounts: AmountKeyword[] | null | undefined,
  ev: Pick<NewsEvent, 'hasCorrection' | 'correction'> | null | undefined,
): string | null {
  if (!hasCorrection(ev)) return null
  const corrected = correctedMoneyOf(ev)
  if (!corrected) return null
  const target = parseMoney(amount?.raw ?? (amount ? `${amount.value} ${amount.currency}` : ''))
  if (!target || target.family !== corrected.family) return null
  if (target.num === corrected.num) return null
  const sameFamily = (amounts ?? []).filter((a) => {
    const p = parseMoney(a?.raw ?? `${a?.value ?? ''} ${a?.currency ?? ''}`)
    return p != null && p.family === corrected.family
  })
  if (sameFamily.length !== 1) return null
  return `（已更正为 ${corrected.text}）`
}

// ── 翻案历史（战绩/复盘卡）────────────────────────────────────────────────────
// 服务端翻案行的 note 前缀固定为「[翻案 …]」（如「[翻案 GPT4·内容方向族] …」）。
// 展示层据此加「已翻案」微型徽标（不新色），完整 note 进 title——不隐藏、不重写。

/** note 是否翻案行（缀判据，与 forecast_events.verdict_note 写入口径同源）。 */
export function isReversalNote(note: string | null | undefined): boolean {
  return /^\s*\[翻案/.test(String(note ?? ''))
}
