import { useState, type ReactNode } from 'react'
import { cn } from '@/modules/present/lib/utils'

/** 危险等级 → 账本配色。四级：neutral(无害/只读) low(低危) medium(中危) high(高危)。 */
export type DangerLevel = 'neutral' | 'low' | 'medium' | 'high'

const DANGER_CLASSES: Record<DangerLevel, string> = {
  neutral: 'border-rule text-ink hover:border-ink2',
  low: 'border-blue/50 bg-blue/10 text-blue hover:bg-blue/20',
  medium: 'border-brass/50 bg-brass/10 text-brass-deep hover:bg-brass/20',
  high: 'border-up/50 bg-up/10 font-semibold text-up hover:bg-up/20',
}

/** 按危险等级着色的按钮（纸张零圆角规则：不写 rounded-*）。 */
export function AdminButton({
  level = 'neutral',
  disabled,
  busy,
  onClick,
  children,
  title,
  className,
}: {
  level?: DangerLevel
  disabled?: boolean
  busy?: boolean
  onClick?: () => void
  children: ReactNode
  title?: string
  className?: string
}) {
  const blocked = disabled || busy
  return (
    <button
      type="button"
      disabled={blocked}
      onClick={onClick}
      title={title}
      className={cn(
        'border px-3 py-1.5 text-xs transition active:scale-95',
        blocked ? 'cursor-not-allowed border-rule text-ink2' : DANGER_CLASSES[level],
        className,
      )}
    >
      {busy ? '处理中…' : children}
    </button>
  )
}

/** 分区卡片：标题 + 可选右侧槽位（badge/操作）。 */
export function SectionCard({
  title,
  right,
  children,
  className,
  tone = 'default',
}: {
  title: ReactNode
  right?: ReactNode
  children: ReactNode
  className?: string
  tone?: 'default' | 'danger'
}) {
  return (
    <div
      className={cn(
        'border bg-paper2/50 p-3',
        tone === 'danger' ? 'border-up/40 bg-up/5' : 'border-rule',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className={cn('font-semibold text-sm', tone === 'danger' ? 'text-up' : 'text-ink')}>{title}</span>
        {right}
      </div>
      <div className="mt-2">{children}</div>
    </div>
  )
}

/** 统计小卡（窄标签 + 值）。 */
export function StatCard({ label, value, title }: { label: string; value: ReactNode; title?: string }) {
  return (
    <div className="border border-rule bg-paper2/50 p-2">
      <div className="text-[11px] text-ink2">{label}</div>
      <div className="mt-0.5 truncate font-medium text-ink" title={title ?? String(value)}>
        {value}
      </div>
    </div>
  )
}

/** KPI 大数字瓦片（总览第一屏四件套）。 */
export function KpiTile({ label, value, sub, accent }: { label: string; value: ReactNode; sub?: ReactNode; accent?: 'up' | 'down' | 'brass' | 'blue' }) {
  const accentText = accent === 'up' ? 'text-up' : accent === 'down' ? 'text-down' : accent === 'brass' ? 'text-brass' : accent === 'blue' ? 'text-blue' : 'text-ink'
  return (
    <div className="border border-rule bg-paper2/40 p-3">
      <div className="text-[11px] tracking-wide text-ink2">{label}</div>
      <div className={cn('mt-1 font-mono text-xl font-semibold tabular-nums', accentText)}>{value}</div>
      {sub != null && <div className="mt-0.5 text-[11px] text-ink2">{sub}</div>}
    </div>
  )
}

/** 迷你进度条（预算门卡：越接近上限越红）。 */
export function Bar({ value, cap, warnAt = 0.85 }: { value: number; cap: number; warnAt?: number }) {
  const ratio = cap > 0 ? Math.min(1, value / cap) : 0
  const over = cap > 0 && value / cap >= warnAt
  return (
    <div className="h-1.5 w-full overflow-hidden bg-paper2" title={`${value} / ${cap}`}>
      <div
        className={cn('h-full transition-all', over ? 'bg-up' : 'bg-blue')}
        style={{ width: `${ratio * 100}%` }}
      />
    </div>
  )
}

/** 危险区：红色描边、默认折叠，点开才显示子内容（高危操作统一隔离在此）。 */
export function DangerZone({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="border border-up/50 bg-up/5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3 py-2.5 text-left transition active:scale-[0.99]"
      >
        <span className="font-bold text-up">⚠ {title}</span>
        <span className="text-xs text-up/80">{open ? '收起 ▲' : '展开 ▼'}</span>
      </button>
      {open && (
        <div className="border-t border-up/30 px-3 py-3">
          {description && <p className="mb-3 text-xs leading-relaxed text-ink2">{description}</p>}
          {children}
        </div>
      )}
    </div>
  )
}

/** 键入确认：必须输入指定关键词才能点确定（复用服务端 confirm 门，替代裸 confirm 弹窗）。 */
export function TypedConfirm({
  keyword,
  label = '输入确认词以启用',
  confirmLabel,
  onConfirm,
  disabled,
  level = 'high',
}: {
  keyword: string
  label?: string
  confirmLabel: string
  onConfirm: () => void
  disabled?: boolean
  level?: DangerLevel
}) {
  const [value, setValue] = useState('')
  const ready = value === keyword && !disabled
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={`${label}：${keyword}`}
        className="min-w-40 flex-1 border border-rule bg-paper px-2.5 py-1.5 font-mono text-xs text-ink placeholder:text-ink2 focus:border-up/60 focus:outline-none"
      />
      <button
        type="button"
        disabled={!ready}
        onClick={() => {
          onConfirm()
          setValue('')
        }}
        className={cn(
          'border px-3 py-1.5 text-xs transition active:scale-95',
          ready ? DANGER_CLASSES[level] : 'cursor-not-allowed border-rule text-ink2',
        )}
      >
        {confirmLabel}
      </button>
    </div>
  )
}
