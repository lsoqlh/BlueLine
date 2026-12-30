import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { cn } from '@/modules/present/lib/utils'

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter((el) => el.offsetParent !== null || el === document.activeElement)
}

/** 全站共享模态基础：可访问名称、初始焦点、焦点循环、Escape、滚动锁定与焦点恢复。 */
export default function Modal({
  onClose,
  label,
  labelledBy,
  initialFocusRef,
  busy = false,
  overlayClassName,
  panelClassName,
  children,
}: {
  onClose: () => void
  label?: string
  labelledBy?: string
  initialFocusRef?: RefObject<HTMLElement | null>
  busy?: boolean
  overlayClassName?: string
  panelClassName?: string
  children: ReactNode
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const target = initialFocusRef?.current ?? (panelRef.current ? focusableWithin(panelRef.current)[0] : null)
    target?.focus()
    return () => {
      document.body.style.overflow = previousOverflow
      const trigger = returnFocusRef.current
      if (trigger && document.contains(trigger)) trigger.focus()
    }
  }, [initialFocusRef])

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const trapTab = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const root = panelRef.current
    if (!root) return
    const nodes = focusableWithin(root)
    if (nodes.length === 0) {
      event.preventDefault()
      return
    }
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    const active = document.activeElement
    if (event.shiftKey && (active === first || !root.contains(active))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (active === last || !root.contains(active))) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      data-modal-overlay
      className={cn('fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink/30 px-3', overlayClassName ?? 'py-[6vh]')}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-labelledby={labelledBy}
        aria-busy={busy}
        className={cn('max-h-[88vh] w-full overflow-y-auto border border-rule bg-paper shadow-xl', panelClassName)}
        onKeyDown={trapTab}
      >
        {children}
      </div>
    </div>
  )
}
