import { useEffect, useRef, useState } from 'react'

interface LiveVersion {
  ok?: boolean
  version?: { startedAt?: number; startedAtIso?: string }
}

export default function AppUpdateWatcher() {
  const initialVersionRef = useRef<number | null>(null)
  const [updateAvailable, setUpdateAvailable] = useState(false)

  useEffect(() => {
    let cancelled = false
    const check = async () => {
      try {
        // 只打极轻的 `/api/live`（~90 B，零 I/O）而非 30 KB 的重健康检查 `/api/health`：
        // 本组件只读 `version.startedAt` 一个字段。`startedAt` 与 `/api/health` 同源
        // （服务端同一 `processStartedAt`），故重启检测语义不变。
        // server/index.mjs 的 `/api/live` 路由注释。
        const res = await fetch('/api/live', { cache: 'no-store' })
        if (!res.ok) return
        const live: LiveVersion = await res.json()
        const version = Number(live.version?.startedAt ?? 0)
        if (!version || cancelled) return
        if (!initialVersionRef.current) {
          initialVersionRef.current = version
          return
        }
        if (version !== initialVersionRef.current) {
          if (document.visibilityState === 'hidden') {
            window.location.reload()
            return
          }
          setUpdateAvailable(true)
        }
      } catch {
        /* update checks are best-effort */
      }
    }
    check()
    const timer = window.setInterval(check, 60_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  if (!updateAvailable) return null

  return (
    <div className="fixed inset-x-3 bottom-3 z-[80] mx-auto flex max-w-md items-center gap-3 rounded-none border border-blue/60 bg-paper2 p-3 text-xs text-ink shadow-2xl backdrop-blur">
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-blue">新版本已部署</div>
        <div className="mt-0.5 text-ink2">刷新后可加载最新代码，避免旧页面打开专题时加载失败。</div>
      </div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="shrink-0 rounded-md border border-blue/50 bg-blue/10 px-3 py-1.5 font-semibold text-blue transition hover:bg-blue/20"
      >
        刷新
      </button>
    </div>
  )
}
