import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import PageShell from '@/modules/present/components/PageShell'
import { adoptCredential } from '@/modules/present/lib/auth'

// 开发环境的 StrictMode 会重放 effect。一次性链接只交换一次，重用同一响应。
const exchanges = new Map<string, Promise<string>>()
function consume(token: string): Promise<string> {
  const pending = exchanges.get(token)
  if (pending) return pending
  const request = fetch('/api/account/magic/consume', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  }).then(async (res) => {
    const out = await res.json().catch(() => null)
    if (!res.ok || !out?.credential) throw new Error(out?.error ?? '登录失败，请重新获取链接')
    return String(out.credential)
  }).finally(() => exchanges.delete(token))
  exchanges.set(token, request)
  return request
}

/** magic-link 落地页：用邮箱一次性令牌换新凭证，保留关注/偏好。
 * 页面不渲染 token 以外的任何输入；成功后明文凭证只显示一次，并提供复制/下载。 */
export default function MagicLinkPage() {
  const [sp] = useSearchParams()
  const token = sp.get('token') ?? ''
  const [phase, setPhase] = useState<'loading' | 'ok' | 'error'>('loading')
  const [credential, setCredential] = useState('')
  const [msg, setMsg] = useState('')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!token) { setPhase('error'); setMsg('链接缺少令牌'); return }
    let alive = true
    consume(token).then(async (fresh) => {
      if (!alive) return
      await adoptCredential(fresh)
      if (!alive) return
      window.history.replaceState(window.history.state, '', window.location.pathname)
      setCredential(fresh)
      setPhase('ok')
    }).catch((err) => { if (alive) { setPhase('error'); setMsg(err instanceof Error ? err.message : '登录失败') } })
    return () => { alive = false }
  }, [token])
  const copy = async () => { try { await navigator.clipboard.writeText(credential); setCopied(true) } catch { setMsg('复制失败，请手动保存') } }
  const download = () => {
    const blob = new Blob([`Blue Line 账号恢复凭证\n\n${credential}\n`], { type: 'text/plain;charset=utf-8' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'blueline-recovery.txt'; a.click(); URL.revokeObjectURL(a.href)
  }
  return (
    <PageShell title="登录 / 找回" sub="邮箱一次性链接 · 15 分钟有效">
      <div className="mx-auto max-w-lg border border-rule bg-paper2/40 p-4 text-[13px] leading-6 text-ink">
        {phase === 'loading' && <p>正在验证链接…</p>}
        {phase === 'error' && <p className="text-up">{msg}；<Link to="/" className="text-blue underline">回专题总览</Link></p>}
        {phase === 'ok' && (
          <>
            <p className="font-semibold text-blue">已登录，旧凭证已失效。</p>
            <p className="mt-1 text-ink2">请立即保存下面这串新凭证；关闭后不再显示。</p>
            <div className="mt-2 break-all border border-brass/50 bg-brass/5 p-3 font-mono text-[13px] text-brass-deep">{credential}</div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => void copy()} className="border border-blue/50 bg-blue/10 px-3 py-1.5 text-xs font-semibold text-blue">{copied ? '已复制' : '复制凭证'}</button>
              <button type="button" onClick={download} className="border border-rule px-3 py-1.5 text-xs text-ink2">下载恢复文件</button>
              <Link to="/" className="border border-rule px-3 py-1.5 text-xs text-ink2">去专题总览</Link>
            </div>
          </>
        )}
      </div>
    </PageShell>
  )
}
