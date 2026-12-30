import type { Story, EventKeywords } from '../../../types/news'
import { adminHeaders, classifyHttpError, isTaskBusy } from './api.ts'

export interface SweepResult {
  committed?: { storyId: string; addedIds: string[]; revision: string; merged: number; replaced: number }
  skipped?: boolean
  unconfirmed?: boolean
  busy?: boolean
  events?: {
    date: string
    title: string
    summary: string
    major: boolean
    tags: string[]
    location: { lat: number; lon: number; place: string } | null
    image?: string | null
    sources: { name: string; tier: string; url?: string }[]
    /** 服务端实体证据标注：本事件明确提及的公司代码 */
    tickers?: string[]
    /** 公司名连接锚：LLM 逐字照抄的公司名（name 原文 + 可选 ticker），透传不丢，服务端 writeEvent 精确查表 */
    companies?: { name: string; ticker?: string | null }[]
    /** LLM 结构化关键词（原始，前端归一后用于去重与落库） */
    keywords?: EventKeywords
  }[]
  urgency?: number
  urgencyReason?: string
  relatedTickers?: string[]
  /** LLM 判定：专题本身是否是股市/公司新闻 */
  marketPrimary?: boolean
  /** 回填因 DeepSeek 连续故障被熔断中止时为 true（结果不完整） */
  aborted?: boolean
  note?: string
  articlesChecked?: number
  error?: string
}

export interface SweepOpts {
  /** 检索窗口，如 7d / 1m / 3m */
  timespan?: string
  /** 回填模式：为新故事重建从起始日至今的时间线 */
  backfill?: boolean
  /** 手动指定回填起始日，用于深度补全更早历史 */
  startDate?: string
  /** SSE 进度回调（retrieve/structure/retry 等 phase 原样透传，运维面板进度条用） */
  onProgress?: (p: { phase: string } & Record<string, unknown>) => void
  /** 个股回填不生成预测。 */
  skipAutoForecast?: boolean
}
const interrupted = (): SweepResult => ({
  events: [], unconfirmed: true, error: '进度连接中断，结果未确认。请刷新查看服务器状态。',
})

// 异步任务只查询已受理的任务，绝不重发 POST。
async function followJob(jobId: string, signal: AbortSignal, onProgress: SweepOpts['onProgress']): Promise<SweepResult> {
  while (!signal.aborted) {
    const res = await fetch(`/api/admin/jobs/${encodeURIComponent(jobId)}`, { headers: adminHeaders(), signal, cache: 'no-store' })
    if (!res.ok) return interrupted()
    const job = await res.json()
    if (job.id !== jobId && job.requestId !== jobId) return interrupted()
    if (job.status === 'done') return job.result ?? interrupted()
    if (job.status === 'skipped') return { events: [], skipped: true }
    if (job.status !== 'queued' && job.status !== 'running') {
      return { events: [], error: String(job.error || '服务器任务中止') }
    }
    if (job.progress?.phase) onProgress?.(job.progress)
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  return interrupted()
}

export async function submitSweep(story: Story, taxonomy: string[], opts: SweepOpts = {}): Promise<SweepResult> {
  const progressId = `bp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const source = new EventSource(`/api/progress?id=${progressId}`)
  const controller = new AbortController()
  const { signal } = controller
  const result = new Promise<SweepResult | null>(resolve => {
    source.onmessage = m => {
      try {
        const p = JSON.parse(m.data)
        if (p.phase === 'result') resolve(p.error ? { events: [], error: String(p.error) } : p.result ?? null)
        else opts.onProgress?.(p)
      } catch { /* 忽略无效进度消息。 */ }
    }
    source.onerror = () => { source.close(); resolve(null) }
    signal.addEventListener('abort', () => resolve(null), { once: true })
  })
  // 同时限制受理请求和进度通道，防止代理挂起导致永远无法释放按钮。
  const watchdog = setTimeout(() => controller.abort(), 15 * 60_000)
  try {
    const res = await fetch('/api/sweep', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders() },
      signal,
      body: JSON.stringify({
        canonical: true,
        skipAutoForecast: opts.skipAutoForecast ?? false,
        query: story.query ?? story.title, queryEn: story.queryEn ?? null, storyId: story.id,
        timespan: opts.timespan ?? '7d', backfill: opts.backfill ?? false,
        startDate: opts.backfill ? (opts.startDate ?? story.startedAt ?? null) : undefined,
        progressId, taxonomy,
        story: { title: story.title, dek: story.dek, urgency: story.urgency, tickers: story.tickers ?? [] },
        existing: story.events.map(({ date, title, summary, keywords, tickers }) => ({ date, title, summary, keywords, tickers })),
      }),
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) return { busy: isTaskBusy(res.status, body?.code), error: body?.error ?? classifyHttpError(res.status).message }
    if (res.status !== 202) return body ?? interrupted()
    if (body?.jobId) {
      source.close()
      return await followJob(body.jobId, signal, opts.onProgress)
    }
    return (await result) ?? interrupted()
  } catch {
    // The POST or first GET may have lost its reply. Look up by the original
    // request key. The server alone decides whether this operation exists.
    source.close()
    return await followJob(`sweep:${progressId}`, signal, opts.onProgress).catch(interrupted)
  } finally {
    clearTimeout(watchdog)
    source.close()
  }
}
