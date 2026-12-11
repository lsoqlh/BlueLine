import { useState } from 'react'
import { adminHeaders } from '@/modules/present/lib/api'
import type { OpsData } from './useOpsData'
import { fmtTime } from './fmt'
import { AdminButton, SectionCard } from './ui'

/** 任务与采集（精简）：只保留后台任务状态（run-cron + active/recent）。
 * 通用采集/回填时间线/关键词定向/定向频道/个股批量/预测重建已删除（对应端点
 * /api/discover、/api/admin/backfill-stocks|batch-forecast|backfill-all、images/backfill-missing
 * 一并下线，见 agent-changelog）；批量操作入口收敛到「个股管理」tab 的多股一键全流程。 */
export default function TasksTab({ data, reload }: { data: OpsData; reload: () => Promise<unknown> }) {
  const [msg, setMsg] = useState('')

  const runCron = async () => {
    setMsg('正在提交后台任务…')
    try {
      const res = await fetch('/api/admin/run-cron', { method: 'POST', headers: adminHeaders() })
      const out = await res.json().catch(() => null)
      if (!res.ok) throw new Error(out?.error ?? '运行失败')
      setMsg(out?.queued ? '后台任务正在运行，已排队，当前轮结束后自动执行（重复点击会合并）' : '后台任务已开始（一轮约数分钟），进度见下方任务列表')
      await reload()
    } catch (err) {
      setMsg(String((err as Error).message ?? err))
    }
  }

  const active = data.tasks?.active ?? []
  const recent = data.tasks?.recent ?? []

  return (
    <div className="space-y-3">
      <SectionCard title="后台任务" right={<span className="text-[11px] text-ink2">{active.length} 个运行中</span>}>
        <div className="flex flex-wrap items-center gap-2">
          <AdminButton level="medium" onClick={() => void runCron()}>运行后台任务</AdminButton>
          <span className="text-xs text-ink2">长任务经 SSE <code className="font-mono">/api/progress</code> 实时推进，可开着本页观察。</span>
        </div>
      </SectionCard>

      <SectionCard title={`运行中（${active.length}）`}>
        {active.length ? (
          <div className="space-y-1">
            {active.map((t) => (
              <div key={t.id} className="flex items-center justify-between gap-3 border border-rule bg-paper2/40 px-2 py-1.5 text-xs">
                <span className="truncate text-ink" title={t.label}>{t.label}</span>
                <span className="shrink-0 text-ink2">{fmtTime(t.startedAt)}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-ink2">当前无运行任务。</div>
        )}
      </SectionCard>

      <SectionCard title={`最近完成（${recent.length}）`}>
        {recent.length ? (
          <div className="space-y-1">
            {recent.map((t) => (
              <div key={t.id} className="flex items-center justify-between gap-3 border border-rule bg-paper2/40 px-2 py-1.5 text-xs">
                <span className="min-w-0 truncate" title={t.detail || t.label}>
                  <span className={t.status === 'error' || t.status === 'failed' ? 'text-up' : 'text-ink'}>{t.status}</span>
                  <span className="text-ink2"> · {t.label}</span>
                  {t.detail ? <span className="text-ink2"> · {t.detail}</span> : ''}
                </span>
                <span className="shrink-0 tabular-nums text-ink2">
                  {t.durationMs != null ? `${(t.durationMs / 1000).toFixed(1)}s` : ''} {fmtTime(t.startedAt)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-ink2">暂无最近任务。</div>
        )}
      </SectionCard>

      {msg && <div className="text-xs text-ink2">{msg}</div>}
    </div>
  )
}
