import { useState } from 'react'
import { cn } from '@/modules/present/lib/utils'
import { useAuth } from '@/modules/present/hooks/useAuth'
import { useNews } from '@/modules/present/store/newsStore'
import AccountModal from '@/modules/present/components/AccountModal'
import FeedbackModal from '@/modules/present/components/FeedbackModal'
import AdminConsole from '@/modules/present/components/admin/AdminConsole'
import GlobalSearch from '@/modules/present/components/GlobalSearch'

function formatRunway(days: number | null | undefined) {
  if (days == null || !Number.isFinite(days)) return '待配置'
  if (days >= 30) return `${(days / 30).toFixed(1)} 个月`
  if (days >= 1) return `${days.toFixed(1)} 天`
  return `${Math.max(0, days * 24).toFixed(1)} 小时`
}

function runwayLabel(cost: { configured?: boolean; remainingDays?: number | null } | null | undefined) {
  if (!cost) return ''
  return cost.configured ? `可运行 ${formatRunway(cost.remainingDays)}` : '运营时长待配置'
}

function money(value: number | null | undefined, currency = 'CNY') {
  if (value == null || !Number.isFinite(value)) return '待配置'
  return currency === 'CNY' ? `¥${value.toFixed(2)}` : `$${value.toFixed(2)}`
}

/**
 * 全局 header 操作区（五页共享）：账号 / 反馈 + 管理员运维（LIVE AI 状态 / 余额跑道 / 运行控制台）。
 * 抽成独立组件让首页与关注/预测/市场/地图的顶部元素一致——此前这些按钮只在首页，
 * 其余页想登录账号或进控制台都得先回首页。
 * compact：终端顶栏（TerminalHeader）窄屏单行用——按钮改小号，
 * 运维类（LIVE AI/余额/运行控制台）sm 以下折叠（375px 主行预算：logo+三链接+账号/反馈
 * ≈ 304px，塞不下运维三件套；管理员移动端运维入口折叠，桌面可用）。PageShell 页不传。 */
export default function HeaderActions({ compact = false }: { compact?: boolean }) {
  const { isAdmin } = useAuth()
  const { liveStatus } = useNews()
  const [showConsole, setShowConsole] = useState(false)
  const [showAccount, setShowAccount] = useState(false)
  const [showFeedback, setShowFeedback] = useState(false)
  const [showSearch, setShowSearch] = useState(false)
  const runway = runwayLabel(liveStatus?.cost)
  // LIVE AI 徽章 10px→11px（全站「字号 ≥11px」承诺，admin 态可见）
  const adminHidden = compact ? 'hidden sm:inline-flex' : 'shrink-0'

  return (
    <>
      <div className={cn('flex flex-wrap items-center', compact ? 'gap-1.5' : 'gap-2 sm:ml-auto')}>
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
              compact ? 'min-h-11 px-2 py-1 text-[12px]' : 'px-3 py-1.5 text-xs',
              liveStatus?.cost?.configured
                ? 'border-blue/50 bg-blue/10 text-blue'
                : 'border-brass/50 bg-brass/10 text-brass-deep',
            )}
            title={
              liveStatus?.cost?.configured
                ? `余额 ${money(liveStatus.cost.balanceCny ?? liveStatus.cost.balanceUsd)}，预计每日 ${money(liveStatus.cost.estimatedDailyCny ?? liveStatus.cost.estimatedDailyUsd)}`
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
              compact ? 'min-h-11 px-2 py-1 text-[12px]' : 'px-3 py-1.5 text-xs',
            )}
            title="运行控制台：个股管理、总览、任务与采集、数据、告警"
          >
            运行控制台
          </button>
        )}
          <button
            type="button"
            onClick={() => setShowSearch(true)}
            className={cn(
              'shrink-0 rounded-none border border-rule text-ink transition active:scale-95 hover:border-ink2',
              compact ? 'min-h-11 px-2 py-1 text-[12px]' : 'px-3 py-1.5 text-xs',
            )}
            title="全局搜索：股票、专题、事件"
          >
            搜索
          </button>

        <button
          type="button"
          onClick={() => setShowAccount(true)}
          className={cn(
            'shrink-0 rounded-none border border-rule text-ink transition active:scale-95 hover:border-ink2',
            compact ? 'min-h-11 px-2 py-1 text-[12px]' : 'px-3 py-1.5 text-xs',
          )}
          title="本地账号：保存关注与偏好，无需邮箱"
        >
          账号
        </button>
        <button
          type="button"
          onClick={() => setShowFeedback(true)}
          className={cn(
            'shrink-0 rounded-none border border-rule text-ink transition active:scale-95 hover:border-ink2',
            compact ? 'min-h-11 px-2 py-1 text-[12px]' : 'px-3 py-1.5 text-xs',
          )}
        >
          反馈
        </button>
      </div>
      {showAccount && <AccountModal onClose={() => setShowAccount(false)} />}
      {showSearch && <GlobalSearch onClose={() => setShowSearch(false)} />}

      {showFeedback && <FeedbackModal onClose={() => setShowFeedback(false)} />}
      {showConsole && <AdminConsole onClose={() => setShowConsole(false)} />}
    </>
  )
}
