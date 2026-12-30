import { useState } from 'react'
import { cn } from '@/modules/present/lib/utils'
import { useAuth } from '@/modules/present/hooks/useAuth'
import { useNews } from '@/modules/present/store/newsStore'
import GlobalTools from '@/modules/present/components/GlobalTools'
import AdminConsole from '@/modules/present/components/admin/AdminConsole'
import { fmtRunway, fmtMoney } from './admin/fmt'

function runwayLabel(cost: { configured?: boolean; remainingDays?: number | null } | null | undefined) {
  if (!cost) return ''
  return cost.configured ? `可运行 ${fmtRunway(cost.remainingDays)}` : '运营时长待配置'
}

// Only this header has a NewsProvider and the administrative console.
export default function HeaderActions() {
  const { isAdmin } = useAuth()
  const { liveStatus } = useNews()
  const [showConsole, setShowConsole] = useState(false)
  const runway = runwayLabel(liveStatus?.cost)
  const adminHidden = 'hidden sm:inline-flex'

  return (
    <>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
        {isAdmin && (
          liveStatus?.configured ? (
            <span className={cn(adminHidden, 'rounded-none border border-brass/40 bg-brass/10 px-2 py-1 text-[11px] font-bold text-brass-deep')} title={`模型 ${liveStatus.model}`}>
              LIVE AI · {liveStatus.model}
            </span>
          ) : (
            <span className={cn(adminHidden, 'rounded-none border border-rule px-2 py-1 text-[11px] font-bold text-ink2')}>AI 离线</span>
          )
        )}
        {isAdmin && runway && (
          <span
            className={cn(
              'rounded-none border font-semibold',
              adminHidden,
              'min-h-11 px-2 py-1 text-[12px]',
              liveStatus?.cost?.configured
                ? 'border-blue/50 bg-blue/10 text-blue'
                : 'border-brass/50 bg-brass/10 text-brass-deep',
            )}
            title={
              liveStatus?.cost?.configured
                ? `余额 ${fmtMoney(liveStatus.cost.balanceCny ?? liveStatus.cost.balanceUsd)}，预计每日 ${fmtMoney(liveStatus.cost.estimatedDailyCny ?? liveStatus.cost.estimatedDailyUsd)}`
                : '需要 DeepSeek 余额接口可用，或在服务器 .env 配置 BLUE_LINE_BALANCE_CNY / ARK_BALANCE_CNY'
            }
          >
            {runway}
          </span>
        )}
        {isAdmin && (
          <button
            type="button"
            onClick={() => setShowConsole(true)}
            className={cn(
              'rounded-none border border-blue/50 bg-blue/10 font-semibold text-blue transition active:scale-95 hover:bg-blue/20',
              adminHidden,
              'min-h-11 px-2 py-1 text-[12px]',
            )}
            title="运行控制台：个股管理、总览、任务与采集、数据、告警"
          >
            运行控制台
          </button>
        )}
        <GlobalTools />
      </div>
      {showConsole && <AdminConsole onClose={() => setShowConsole(false)} />}
    </>
  )
}
