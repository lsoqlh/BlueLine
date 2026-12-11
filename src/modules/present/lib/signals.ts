/**
 * 预测战绩口径（账本「命中率如实公开」的唯一统计源）。
 * 纯函数，无 React 依赖，方便将来挪到服务端而口径不变。
 *
 * 口径：命中率 = 命中 ÷（命中 + 未中）；partial（核心进展已发生但未完全达成）与
 * unverifiable（无法证实，查无任何证据）单独计数、都不进命中率分母；
 * 最小样本门槛 RATE_MIN=5 笔——门槛语义为「可证实（hit+miss）满 5 笔才显示率」。
 * 事件预测（events/graded）的账本口径。
 *
 * 注：历史上这里还有 buildSignals/latestPredictions（"信号流 v2" 排序公式），
 * 设计后从未接线，属死代码 + 第三套口径隐患，已随 清理删除。 */
import type { Story } from '@/types/news'

export interface TrackRecord {
  total: number
  pending: number
  hit: number
  partial: number
  miss: number
  unverifiable: number
  rate: number | null
}

/** 是否计入命中率账本：日历事实（predType='calendar'，已宣布的财报/生效日）命中率高但零信息量，
 * 不计入命中率，避免系统性抬高公开战绩。存量无 predType 的旧预测默认按 result 计。 */
function isResultPrediction(e: { predType?: string }): boolean {
  return e.predType !== 'calendar'
}

/** 单个专题/个股的战绩：待验证 + 命中 + 部分 + 未中 + 无法证实（事件预测口径）。
 * partial 与 unverifiable 不进命中率分母（分母=hit+miss），但均计入 total（已裁决总数）。 */
export function recordOf(s: Story): TrackRecord {
  let pending = 0
  let hit = 0
  let partial = 0
  let miss = 0
  let unverifiable = 0
  // 全量战绩（forecast_events 落表，历史无上限）优先——forecast.graded JSON 封顶 20 条，
  // 超过 20 条后命中率会变成滚动窗口、失真。record 缺失（该专题从未落表）才回退 JSON。
  if (s.record) {
    const r = s.record.event
    pending = r.pending
    hit = r.hit
    partial = r.partial
    miss = r.miss
    unverifiable = r.unverifiable
  } else {
    const f = s.forecast
    if (f) {
      for (const e of f.events ?? []) {
        if (!isResultPrediction(e)) continue
        if (!e.verdict) pending++
        else if (e.verdict.status === 'hit') hit++
        else if (e.verdict.status === 'partial') partial++
        else if (e.verdict.status === 'unverifiable') unverifiable++
        else miss++
      }
      for (const g of f.graded ?? []) {
        if (!isResultPrediction(g)) continue
        if (!g.verdict) pending++ // 归档但缺结论：计入待验证，保证 总=待+中+部分+未中+无法证实
        else if (g.verdict.status === 'hit') hit++
        else if (g.verdict.status === 'partial') partial++
        else if (g.verdict.status === 'unverifiable') unverifiable++
        else miss++
      }
    }
  }
  const done = hit + miss // 命中率分母：partial 与 unverifiable 不进分母
  // 最小样本门槛 RATE_MIN=5 笔：可证实（hit+miss）不足不显示命中率
  // 避免 1 笔命中就 100% 误导。
  return { total: pending + done + partial + unverifiable, pending, hit, partial, miss, unverifiable, rate: done >= RATE_MIN ? hit / done : null }
}

/** 全站战绩（右栏分析账本） */
export function globalRecord(stories: Story[]): TrackRecord {
  const acc = { total: 0, pending: 0, hit: 0, partial: 0, miss: 0, unverifiable: 0, rate: null as number | null }
  for (const s of stories) {
    const r = recordOf(s)
    acc.total += r.total
    acc.pending += r.pending
    acc.hit += r.hit
    acc.partial += r.partial
    acc.miss += r.miss
    acc.unverifiable += r.unverifiable
  }
  const done = acc.hit + acc.miss
  // 与 recordOf 同门槛：全局命中率也须可证实分母（hit+miss）≥5 才显示（如实公开，不拿小样本充数）。
  acc.rate = done >= RATE_MIN ? acc.hit / done : null
  return acc
}

/** 全库账本聚合（meta.ledgerTotals）不再并入前端战绩。
 * 分析账本修复：此前与 ledgerTotals 逐字段取 max，会把「命中来自全库账本、
 * 未中来自 stories 投影」的两套口径拼成一条自相矛盾的记录（ledgerTotals 含无页面
 * 视图的商品行 type='commodity'）。
 * 命中率单一真源 = 下方 record 函数族（stories 投影），事件口径恒自洽；
 * 无页面视图的商品行只存在于账本表，不进本页展示口径。 */

/** 只统计事件预测（events/graded）——「事件会不会发生」这一类账。日历事实（calendar）不计入。 */
export function eventRecord(stories: Story[]): TrackRecord {
  const acc = { total: 0, pending: 0, hit: 0, partial: 0, miss: 0, unverifiable: 0, rate: null as number | null }
  for (const s of stories) {
    if (s.record) {
      const r = s.record.event
      acc.total += r.hit + r.partial + r.miss + r.unverifiable + r.pending
      acc.hit += r.hit
      acc.partial += r.partial
      acc.miss += r.miss
      acc.unverifiable += r.unverifiable
      acc.pending += r.pending
      continue
    }
    const f = s.forecast
    if (!f) continue
    for (const e of f.events ?? []) {
      if (!isResultPrediction(e)) continue
      acc.total++
      if (!e.verdict) acc.pending++
      else if (e.verdict.status === 'hit') acc.hit++
      else if (e.verdict.status === 'partial') acc.partial++
      else if (e.verdict.status === 'unverifiable') acc.unverifiable++
      else acc.miss++
    }
    for (const g of f.graded ?? []) {
      if (!isResultPrediction(g)) continue
      acc.total++
      if (!g.verdict) acc.pending++
      else if (g.verdict.status === 'hit') acc.hit++
      else if (g.verdict.status === 'partial') acc.partial++
      else if (g.verdict.status === 'unverifiable') acc.unverifiable++
      else acc.miss++
    }
  }
  const done = acc.hit + acc.miss
  acc.rate = done >= RATE_MIN ? acc.hit / done : null
  return acc
}

/** 事件预测按 date_sensitivity 拆账——「日期敏感」（硬日期裁决）与「持续观察」
 * （date_insensitive，观察期裁决）各自命中率。口径与 eventRecord 一致（只计 result、
 * 满 5 笔才显示率）；record.eventBySensitivity 缺失时回退 JSON 按 dateSensitivity 过滤。 */
export function eventRecordBySensitivity(
  stories: Story[],
  sensitivity: 'date_sensitive' | 'date_insensitive',
): TrackRecord {
  const acc = { total: 0, pending: 0, hit: 0, partial: 0, miss: 0, unverifiable: 0, rate: null as number | null }
  for (const s of stories) {
    if (s.record) {
      const r = s.record.eventBySensitivity?.[sensitivity]
      if (!r) continue
      acc.total += r.hit + r.partial + r.miss + r.unverifiable + r.pending
      acc.hit += r.hit
      acc.partial += r.partial
      acc.miss += r.miss
      acc.unverifiable += r.unverifiable
      acc.pending += r.pending
      continue
    }
    const f = s.forecast
    if (!f) continue
    for (const e of f.events ?? []) {
      if (!isResultPrediction(e)) continue
      if ((e.dateSensitivity ?? 'date_sensitive') !== sensitivity) continue
      acc.total++
      if (!e.verdict) acc.pending++
      else if (e.verdict.status === 'hit') acc.hit++
      else if (e.verdict.status === 'partial') acc.partial++
      else if (e.verdict.status === 'unverifiable') acc.unverifiable++
      else acc.miss++
    }
    for (const g of f.graded ?? []) {
      if (!isResultPrediction(g)) continue
      if ((g.dateSensitivity ?? 'date_sensitive') !== sensitivity) continue
      acc.total++
      if (!g.verdict) acc.pending++
      else if (g.verdict.status === 'hit') acc.hit++
      else if (g.verdict.status === 'partial') acc.partial++
      else if (g.verdict.status === 'unverifiable') acc.unverifiable++
      else acc.miss++
    }
  }
  const done = acc.hit + acc.miss
  acc.rate = done >= RATE_MIN ? acc.hit / done : null
  return acc
}

/** 事件预测按 date_precision 拆账（价值模型，公共命中率拆分展示）——day/week/month
 * 各自命中率。口径与 eventRecordBySensitivity 一致（只计 result、满 5 笔才显示率、
 * partial/unverifiable 不进分母）；record.eventByPrecision 缺失时回退 JSON 按 datePrecision 过滤。 */
export function eventRecordByPrecision(
  stories: Story[],
  precision: 'day' | 'week' | 'month',
): TrackRecord {
  const acc = { total: 0, pending: 0, hit: 0, partial: 0, miss: 0, unverifiable: 0, rate: null as number | null }
  for (const s of stories) {
    if (s.record) {
      const r = s.record.eventByPrecision?.[precision]
      if (!r) continue
      acc.total += r.hit + r.partial + r.miss + r.unverifiable + r.pending
      acc.hit += r.hit
      acc.partial += r.partial
      acc.miss += r.miss
      acc.unverifiable += r.unverifiable
      acc.pending += r.pending
      continue
    }
    const f = s.forecast
    if (!f) continue
    for (const e of f.events ?? []) {
      if (!isResultPrediction(e)) continue
      if ((e.datePrecision ?? 'day') !== precision) continue
      acc.total++
      if (!e.verdict) acc.pending++
      else if (e.verdict.status === 'hit') acc.hit++
      else if (e.verdict.status === 'partial') acc.partial++
      else if (e.verdict.status === 'unverifiable') acc.unverifiable++
      else acc.miss++
    }
    for (const g of f.graded ?? []) {
      if (!isResultPrediction(g)) continue
      if ((g.datePrecision ?? 'day') !== precision) continue
      acc.total++
      if (!g.verdict) acc.pending++
      else if (g.verdict.status === 'hit') acc.hit++
      else if (g.verdict.status === 'partial') acc.partial++
      else if (g.verdict.status === 'unverifiable') acc.unverifiable++
      else acc.miss++
    }
  }
  const done = acc.hit + acc.miss
  acc.rate = done >= RATE_MIN ? acc.hit / done : null
  return acc
}

/** 命中率最小样本门槛（用户； 修正统一两端口径）：
 * 可证实分母（hit+miss）满 RATE_MIN 笔才显示百分比；未满只显示真实计数
 * 「命中 x · 未中 y · 部分 z · 无法证实 w」（z/w 为 0 时省略），
 * 附「满 N 笔可证实后显示命中率」说明。真实数字永远可见（0/2 就是 0/2），不编造百分比、也不藏计数。
 * 此前展示位（叙事表表头 / 移动端 LedgerBottomPill）另设 20 笔门槛，与总账 ≥5 门槛打架，
 * 且总账摘要只写「已公开复盘 N 笔」把命中/未中拆分藏掉——已统一为同一套。 */
export const RATE_MIN = 5

/** 真实计数平铺（设计 verdict-three-state）：
 * 「命中 x · 未中 y · 部分 z · 无法证实 w」——命中/未中恒显；部分、无法证实为 0 时省略该段。
 * 「命中率如实公开」底线——所有展示位（叙事表表头 / 移动端 pill / 总账摘要）共用，
 * 保证 0/2 就是 0/2。 */
export function verdictCountLabel(rec: Pick<TrackRecord, 'hit' | 'partial' | 'miss' | 'unverifiable'>): string {
  const seg = [`命中 ${rec.hit}`, `未中 ${rec.miss}`]
  if (rec.partial > 0) seg.push(`部分 ${rec.partial}`)
  if (rec.unverifiable > 0) seg.push(`无法证实 ${rec.unverifiable}`)
  return seg.join(' · ')
}


