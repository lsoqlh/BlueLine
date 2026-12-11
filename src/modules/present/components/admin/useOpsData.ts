import { useCallback, useEffect, useState } from 'react'
import { adminHeaders } from '@/modules/present/lib/api'

/** 告警通道健康度（server/alerting.mjs alertHealth + minIntervalMs）。SMTP 已移除，只保留 webhook。 */
export interface OpsAlerting {
  webhookConfigured: boolean
  minIntervalMs?: number
}

/** /api/admin/ops 响应形状（与 server/index.mjs 的 ops 端点一致）。 */
export interface OpsData {
  stats: {
    stories: number
    events: number
    majorEvents: number
    imageEvents: number
    imageCoveragePct: number
    sources: number
    tickers: number
    stockStories?: number
    savedAt: string | null
    bytes: number
  }
  analytics?: {
    enabled: boolean
    onlineNow?: number
    onlineCountries?: { country: string; visitors: number }[]
    today?: { visitors: number; pageviews: number }
    daily?: { day: string; visitors: number; pageviews: number }[]
    topPages?: { path: string; visitors: number; pageviews: number }[]
    countries?: { country: string; visitors: number; pageviews: number }[]
    devices?: { device: string; visitors: number; pageviews: number }[]
  }
  feedback?: {
    enabled: boolean
    total: number
    recent: { id: string; createdAt: string; message: string; contact: string; page: string }[]
  }
  cron: {
    lastRunAt?: number
    lastReason?: string
    lastDiscoverAt?: number
    lastBootstrapAt?: number
    lastErrorAt?: number
    lastError?: string
    lastSkippedAt?: number
    lastSkipped?: string
  }
  tasks?: {
    active: { id: string; key: string; type: string; label: string; source: string; startedAt: number }[]
    recent: { id: string; key: string; type: string; label: string; source: string; status: string; detail?: string; startedAt: number; finishedAt?: number; durationMs?: number }[]
  }
  live: {
    configured: boolean
    model: string
    fallback: string | null
    alerting?: OpsAlerting
    serverCron: { enabled: boolean; tickMs: number; discoverMs: number; maxSweeps: number; busy?: boolean; maintenance?: boolean }
    cost?: {
      configured: boolean
      currency?: string
      balanceCny?: number | null
      balanceUsd: number | null
      balanceSources?: {
        deepseekCny: number
        deepseekAvailable: boolean
        deepseekError: string | null
        arkManualCny: number
        manualCny: number
      }
      fixedDailyCny?: number | null
      serverMonthlyCny?: number | null
      domainYearlyCny?: number | null
      estimatedVariableDailyCny?: number | null
      estimatedDailyCny?: number | null
      estimatedDailyUsd: number | null
      remainingDays: number | null
      remainingHours: number | null
      today: { llmCostCny?: number; totalVariableCostCny?: number; llmCostUsd?: number; totalVariableCostUsd?: number }
      usage: {
        deepseek: { calls: number; inputTokens: number; outputTokens: number; cacheHitTokens?: number; cacheMissTokens?: number; costCny?: number; costUsd?: number }
        doubao: { calls: number; inputTokens: number; outputTokens: number; costCny?: number; costUsd?: number }
      }
      usageDiagnostics?: {
        llm: { calls: number; costCny: number; avgCostCnyPerCall: number; capRemaining: number | null; variableBudgetRemainingCny: number | null }
        deepseek: { cacheHitRate: number | null; cacheHitTokens: number; cacheMissTokens: number; avgCostCnyPerCall: number }
        doubao: { enabled: boolean; model: string; avgCostCnyPerCall: number }
      }
      ratesConfigured: { deepseek: boolean; doubao: boolean }
      budget?: {
        day: string
        autoDailyLlmCallCap: number
        autoDailyVariableCnyCap: number
        autoMinRunwayDays: number
        llmCallsToday: number
        variableCostCnyToday: number
      }
    }
  }
}

/** 拉取运维状态 + 15s 轮询（仅 active=true 时启用，避免后台空转）。
 * 起 60s→15s：面板头部任务徽标与个股动作后端任务状态对齐 tasks.active，
 * 需要更细粒度刷新（仅面板打开时轮询，useOpsData 全局共享、影响所有 tab——管理员工具可接受）。 */
export function useOpsData(active: boolean) {
  const [data, setData] = useState<OpsData | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    const res = await fetch('/api/admin/ops', { headers: adminHeaders() })
    const out = await res.json()
    if (!res.ok) throw new Error(out.error ?? '运维状态读取失败')
    // 形状护栏：非 ops 契约的 200 响应（如透传的错误 JSON）按失败处理，
    // 防止 OverviewTab 等消费方拿到缺 live 的对象后整面板崩（实测暴露）。
    if (!out || typeof out !== 'object' || !out.live) throw new Error('运维状态响应形状异常')
    setData(out)
    return out as OpsData
  }, [])

  useEffect(() => {
    if (!active) return
    load().catch((err) => setError(String(err.message ?? err)))
    const timer = setInterval(() => load().catch(() => null), 15_000)
    return () => clearInterval(timer)
  }, [active, load])

  return { data, error, reload: load }
}
