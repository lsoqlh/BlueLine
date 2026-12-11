import { useEffect, useState } from 'react'
import { useAuth } from '@/modules/present/hooks/useAuth'
import { cn } from '@/modules/present/lib/utils'
import { useOpsData } from './useOpsData'
import StockTab from './StockTab'
import OverviewTab from './OverviewTab'
import TasksTab from './TasksTab'
import DataTab from './DataTab'
import AlertsTab from './AlertsTab'

// 个股管理为首 tab（默认进入，单股三动作 + 一键全流程）。
// 内容采集 tab 已并入「任务与采集」（CollectionTab 删除、mediastack 信息删除）。
type TabKey = 'stocks' | 'overview' | 'tasks' | 'data' | 'alerts'

const TABS: { key: TabKey; label: string }[] = [
  { key: 'stocks', label: '个股管理' },
  { key: 'overview', label: '总览' },
  { key: 'tasks', label: '任务与采集' },
  { key: 'data', label: '数据' },
  { key: 'alerts', label: '告警' },
]

/** 运行控制台：全屏覆盖层，5 tab 承载全部管理员工具与运维信息。 */
export default function AdminConsole({ onClose }: { onClose: () => void }) {
  const { isAdmin } = useAuth()
  const [tab, setTab] = useState<TabKey>(() => {
    // 记住上次停留的 tab，避免每次打开都重置（单人运营者高频操作直达）。
    // 键名 v2：本次重构后强制落到新的默认首 tab「个股管理」一次，此后继续记忆。
    try {
      const v = localStorage.getItem('blueline:admin-tab-v2')
      return (TABS.some((t) => t.key === v) ? v : 'stocks') as TabKey
    } catch {
      return 'stocks'
    }
  })
  const [refreshing, setRefreshing] = useState(false)
  const { data, error, reload } = useOpsData(isAdmin)

  const changeTab = (t: TabKey) => {
    setTab(t)
    try { localStorage.setItem('blueline:admin-tab-v2', t) } catch { /* ignore */ }
  }

  const manualReload = async () => {
    setRefreshing(true)
    try { await reload() } catch { /* error 由 useOpsData 外显 */ }
    setRefreshing(false)
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 bg-black/70 p-2 backdrop-blur-sm sm:p-4" onClick={onClose}>
      <div
        className="animate-pop-in mx-auto flex h-full max-w-6xl flex-col border border-rule bg-paper shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="flex items-center justify-between border-b-2 border-ink px-4 py-3">
          <div>
            <h2 className="font-serif text-lg font-bold text-ink">运行控制台</h2>
            <p className="text-[11px] text-ink2">管理员工具 · 运维状态 · 后台任务 · 数据备份</p>
          </div>
          <div className="flex items-center gap-2">
            {data && (data.tasks?.active.length ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => changeTab('tasks')}
                className="border border-brass/40 bg-brass/10 px-2.5 py-1 text-xs font-semibold text-brass-deep transition active:scale-95 hover:bg-brass/20"
                title="点击跳转「任务与采集」查看运行中任务"
              >
                {data.tasks!.active.length} 个任务运行中
              </button>
            )}
            <button
              type="button"
              onClick={() => void manualReload()}
              disabled={refreshing}
              className="border border-rule px-2.5 py-1 text-xs text-ink transition active:scale-95 hover:border-ink2 disabled:cursor-not-allowed disabled:text-ink2"
            >
              {refreshing ? '刷新中…' : '刷新状态'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="border border-rule px-2.5 py-1 text-xs text-ink2 transition active:scale-95 hover:text-ink"
            >
              ✕ 关闭
            </button>
          </div>
        </div>

        {/* tab 栏（移动端横向滚动） */}
        <nav className="flex gap-0 overflow-x-auto border-b border-rule bg-paper2/50">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => changeTab(t.key)}
              className={cn(
                'shrink-0 border-r border-rule px-4 py-2.5 text-sm transition',
                tab === t.key
                  ? 'bg-ink font-semibold text-paper'
                  : 'text-ink2 hover:bg-paper2 hover:text-ink',
              )}
            >
              {t.label}
            </button>
          ))}
        </nav>

        {/* 内容 */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {!isAdmin ? (
            <div className="mt-4 text-sm text-ink2">请先在账号弹窗中登录管理员身份。</div>
          ) : tab === 'stocks' ? (
            // 个股管理不依赖 /api/admin/ops：ops 端点故障/慢时
            // 默认首 tab 仍可达——恰恰后端异常时最需要它。opsData 仅作增强
            // （对齐 tasks.active/recent 的服务器任务状态，缺失时正常降级）。
            <StockTab opsData={data} />
          ) : error ? (
            <div className="mt-4 text-sm text-up">{error}</div>
          ) : !data ? (
            <div className="mt-4 text-sm text-ink2">正在读取运维状态…</div>
          ) : (
            <>
              {tab === 'overview' && <OverviewTab data={data} />}
              {tab === 'tasks' && <TasksTab data={data} reload={reload} />}
              {tab === 'data' && <DataTab data={data} />}
              {tab === 'alerts' && <AlertsTab data={data} reload={reload} />}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
