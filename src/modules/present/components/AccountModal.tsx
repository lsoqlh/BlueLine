import { useEffect, useRef, useState } from 'react'
import Modal from '@/modules/present/components/Modal'
import { createAccount, verifyCredential, clearAccount, loadAuth, type AuthRecord } from '@/modules/present/lib/auth'
import {
  accountHeaders,
  fetchAccountSettings,
  getAdminToken,
  saveAccountSettings,
  setAdminToken,
  verifyAdminToken,
  type AccountPrefs,
} from '@/modules/present/lib/api'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate } from '@/modules/present/lib/dates'

/**
 * 账号弹窗：随机凭证（bl1_…）即账号。
 * 创建后明文只显示一次；本地仅存 SHA-256 哈希用于登录校验。 */
export default function AccountModal({ onClose }: { onClose: () => void }) {
  const [record, setRecord] = useState<AuthRecord | null>(() => loadAuth())
  const [freshCredential, setFreshCredential] = useState<string | null>(null)
  const [loginInput, setLoginInput] = useState('')
  const [isAdmin, setIsAdmin] = useState(() => Boolean(getAdminToken()))
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  // 提醒/周报设置（MVP）：明文凭证**只留在本组件 state**（创建/解锁的那一次），
  // 绝不写 localStorage/sessionStorage；页面刷新后回到"解锁设置"输入框。
  // 读设置用本地哈希即可（服务端 GET 接受 64-hex），写设置才需要这里的明文。
  const [credential, setCredential] = useState('')
  const [email, setEmail] = useState('')
  const [prefs, setPrefs] = useState<AccountPrefs>({ dueReminders: true, weeklyDigest: false })
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsMsg, setSettingsMsg] = useState('')
  const [mailBusy, setMailBusy] = useState(false)
  const [mailMsg, setMailMsg] = useState('')
  const [unlockInput, setUnlockInput] = useState('')
  const [recoverEmail, setRecoverEmail] = useState('')
  const [recoverBusy, setRecoverBusy] = useState(false)
  const [recoverMsg, setRecoverMsg] = useState('')
  const primaryActionRef = useRef<HTMLButtonElement>(null)

  // 登录态变化后拉取服务端账号设置（不存在则返回默认 prefs）；读路径只用本地哈希。
  const accountHash = record?.hash ?? ''
  useEffect(() => {
    if (!accountHash) {
      setSettingsLoaded(false)
      return
    }
    let cancelled = false
    setSettingsLoaded(false)
    fetchAccountSettings()
      .then((data) => {
        if (cancelled) return
        setEmail(data.email ?? '')
        setPrefs(data.prefs)
        setSettingsLoaded(true)
      })
      .catch((err) => {
        if (cancelled) return
        setSettingsMsg(err?.message ?? '账号设置读取失败')
      })
    return () => { cancelled = true }
  }, [accountHash])

  const create = async () => {
    setBusy(true)
    try {
      const { credential: created, record: rec } = await createAccount()
      setRecord(rec)
      setFreshCredential(created)
      setCredential(created)
      setMsg('')
    } finally {
      setBusy(false)
    }
  }

  const login = async () => {
    const value = loginInput.trim()
    if (!value) return
    setBusy(true)
    try {
      if (value.startsWith('bl1_')) {
        const ok = await verifyCredential(value)
        setMsg(ok ? '普通账号已登录' : '普通账号凭证不匹配')
        if (ok) {
          setCredential(value)
          setRecord(loadAuth())
          setLoginInput('')
        }
        return
      }
      const ok = await verifyAdminToken(value)
      if (ok) {
        setAdminToken(value)
        setIsAdmin(true)
        setLoginInput('')
        setMsg('管理员已登录，本浏览器可执行刷新、补全和发现')
      } else {
        setMsg('登录失败：不是本地普通账号凭证，也不是有效管理员令牌')
      }
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    if (!freshCredential) return
    try {
      await navigator.clipboard.writeText(freshCredential)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setMsg('复制失败，请手动选择复制')
    }
  }

  const downloadCredential = () => {
    if (!freshCredential) return
    const blob = new Blob([
      'Blue Line 账号恢复凭证\n\n' + freshCredential + '\n\n' +
      '保存好此文件；换设备/清缓存后在「账号」里粘贴这串 bl1_ 凭证即可恢复关注与提醒设置。\n',
    ], { type: 'text/plain;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'blueline-recovery.txt'
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const requestMagicLink = async () => {
    if (!recoverEmail.trim() || recoverBusy) return
    setRecoverBusy(true)
    setRecoverMsg('')
    try {
      const res = await fetch('/api/account/magic/request', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: recoverEmail.trim() }),
      })
      const out = await res.json().catch(() => null)
      if (!res.ok) throw new Error(out?.error ?? `请求失败（HTTP ${res.status}）`)
      setRecoverMsg(out?.configured === false ? '邮件通道未配置，暂时无法发送链接' : '如果该邮箱匹配账号，登录链接已发送（15 分钟有效）')
    } catch (err) {
      setRecoverMsg(err instanceof Error ? err.message : '请求失败')
    } finally {
      setRecoverBusy(false)
    }
  }

  const unlockSettings = async () => {
    const value = unlockInput.trim()
    if (!value) return
    setSettingsBusy(true)
    setSettingsMsg('')
    try {
      if (await verifyCredential(value)) {
        setCredential(value)
        setUnlockInput('')
      } else {
        setSettingsMsg('凭证不匹配，无法管理提醒设置')
      }
    } finally {
      setSettingsBusy(false)
    }
  }

  const saveSettings = async () => {
    if (!credential) return
    const trimmed = email.trim()
    if (trimmed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setSettingsMsg('邮箱格式不正确')
      return
    }
    setSettingsBusy(true)
    setSettingsMsg('')
    try {
      const data = await saveAccountSettings(credential, trimmed || null, prefs)
      setEmail(data.email ?? '')
      setPrefs(data.prefs)
      setSettingsLoaded(true)
      setSettingsMsg(
        data.hasEmail
          ? (data.prefs.dueReminders ? '站内提醒已开启' : '已保存；站内提醒未开启')
          : '未设置邮箱',
      )
    } catch (err) {
      setSettingsMsg(err instanceof Error ? err.message : '保存失败')
    } finally {
      setSettingsBusy(false)
    }
  }

  const sendDigest = async () => {
    if (!email || mailBusy) return
    setMailBusy(true)
    setMailMsg('')
    try {
      const res = await fetch('/api/account/digest/send', { method: 'POST', headers: { ...accountHeaders() } })
      const out = await res.json().catch(() => null)
      if (!res.ok) throw new Error(out?.error ?? `发送失败（HTTP ${res.status}）`)
      setMailMsg(out?.configured === false ? '邮件通道未配置，已保留站内周报' : '周报已发送到邮箱')
    } catch (err) {
      setMailMsg(err instanceof Error ? err.message : '发送失败')
    } finally {
      setMailBusy(false)
    }
  }

  return (
    <Modal
      onClose={onClose}
      labelledBy="account-modal-title"
      initialFocusRef={primaryActionRef}
      busy={busy}
      panelClassName="animate-pop-in max-w-md p-5"
    >
      <div className="flex items-center justify-between">
        <h2 id="account-modal-title" className="text-base font-bold text-ink">账号</h2>
        <button type="button" onClick={onClose} className="min-h-11 rounded-none border border-rule px-3 py-1 text-xs text-ink2 transition active:scale-95 hover:text-ink">
          ✕ 关闭
        </button>
      </div>

        {freshCredential ? (
          <div className="mt-4">
            <p className="text-sm font-semibold text-brass">已生成，已自动保存到本浏览器</p>
            <div className="mt-2 break-all border border-brass/50 bg-brass/5 p-3 font-mono text-[13px] text-brass-deep">
              {freshCredential}
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-ink2">
              本浏览器已登录。建议保存这串凭证：换设备或清除浏览器后，靠它找回你的关注和偏好。
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                ref={primaryActionRef}
                type="button"
                onClick={copy}
                className="min-h-11 rounded-none border border-blue/50 bg-blue/10 px-3 py-1.5 text-xs font-semibold text-blue transition active:scale-95 hover:bg-blue/20"
              >
                {copied ? '已复制 ✓' : '复制凭证'}
              </button>
              <button
                type="button"
                onClick={downloadCredential}
                className="min-h-11 rounded-none border border-rule px-3 py-1.5 text-xs text-ink2 transition active:scale-95 hover:border-ink2 hover:text-ink"
              >
                下载恢复文件
              </button>
              <button
                type="button"
                onClick={() => setFreshCredential(null)}
                className="min-h-11 rounded-none border border-rule px-3 py-1.5 text-xs text-ink2 transition active:scale-95 hover:text-ink"
              >
                我已保存，关闭
              </button>
            </div>
          </div>
        ) : record ? (
          <div className="mt-4 space-y-3">
            <div className="border border-rule bg-paper2/50 p-3 text-[13px] text-ink">
              <div>
                状态：
                <span className="font-semibold text-blue">
                  {isAdmin ? '管理员' : '已登录'}
                </span>
              </div>
              <div className="mt-1 text-ink2">创建时间：{fmtDate(record.createdAt)} {new Date(record.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                ref={primaryActionRef}
                type="button"
                onClick={() => {
                  clearAccount()
                  setCredential('')
                  setRecord(null)
                  setEmail('')
                  setPrefs({ dueReminders: true, weeklyDigest: false })
                  setSettingsLoaded(false)
                  setMsg('已退出登录')
                }}
                className="min-h-11 rounded-none border border-rule px-3 py-1.5 text-xs text-ink2 transition active:scale-95 hover:text-ink"
              >
                退出登录
              </button>
            </div>
            <p className="text-[11px] leading-5 text-ink2">
              换设备时，用下方「创建账号」时保存的凭证在未登录态输入恢复。
            </p>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <p className="text-[13px] leading-relaxed text-ink2">
              一键创建本地账号，用来保存你的关注与偏好。创建无需邮箱；可选绑定邮箱，用于凭证恢复与提醒。
            </p>
            <button
              ref={primaryActionRef}
              type="button"
              disabled={busy}
              onClick={create}
              className={cn(
                'min-h-11 rounded-none border px-4 py-2 text-sm font-semibold transition active:scale-95',
                'border-blue/50 bg-blue/10 text-blue hover:bg-blue/20',
              )}
            >
              创建账号
            </button>
            <div>
              <label htmlFor="account-login" className="mb-1 block text-[11px] text-ink2">账号凭证</label>
              <input
                id="account-login"
                type="password"
                value={loginInput}
                onChange={(e) => setLoginInput(e.target.value)}
                placeholder="输入凭证恢复登录"
                className="w-full rounded-none border border-rule bg-paper2 px-3 py-1.5 font-mono text-xs text-ink placeholder-ink2 focus:border-blue/60 focus:outline-none"
              />
              <button
                type="button"
                disabled={busy || !loginInput.trim()}
                onClick={login}
                className="mt-2 min-h-11 rounded-none border border-rule px-3 py-1.5 text-xs text-ink transition active:scale-95 hover:border-ink2"
              >
                登录
              </button>
            </div>
            <div className="border-t border-rule pt-3">
              <p className="text-[11px] leading-4 text-ink2">凭证丢失？用账号邮箱收一次性登录链接（会签发新凭证，关注/偏好保留）。</p>
              <label htmlFor="account-recover-email" className="mt-2 block text-[11px] text-ink2">恢复邮箱</label>
              <div className="mt-1.5 flex flex-wrap gap-2">
                <input
                  id="account-recover-email"
                  type="email"
                  value={recoverEmail}
                  onChange={(e) => setRecoverEmail(e.target.value)}
                  placeholder="账号邮箱"
                  className="min-w-0 flex-1 rounded-none border border-rule bg-paper2 px-3 py-1.5 text-xs text-ink placeholder-ink2 focus:border-blue/60 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={recoverBusy || !recoverEmail.trim()}
                  onClick={() => void requestMagicLink()}
                  className="min-h-11 rounded-none border border-rule px-3 py-1.5 text-xs text-ink2 transition hover:border-ink2 hover:text-ink disabled:opacity-50"
                >
                  {recoverBusy ? '发送中…' : '发送登录链接'}
                </button>
              </div>
              {recoverMsg && <p role="status" aria-live="polite" className="mt-1 text-[11px] text-ink2">{recoverMsg}</p>}
            </div>
          </div>
        )}

        {record && (
          <div className="mt-5 border-t border-rule pt-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[12px] font-bold tracking-wide text-ink">提醒与周报</h3>
              <span className={cn(
                'rounded-full border px-2 py-0.5 text-[11px] font-semibold',
                email ? 'border-blue/40 bg-blue/10 text-blue' : 'border-rule text-ink2',
              )}>
                {!settingsLoaded ? '读取中…' : !email ? '未设置邮箱' : prefs.dueReminders ? '站内提醒已开启' : '已设置邮箱'}
              </span>
            </div>
            <p className="mt-1 text-[11px] leading-4 text-ink2">
              邮件通道未配置：保存后只开启站内提醒（服务端写 dry-run 日志），不会发送真实邮件。
            </p>
            {!credential ? (
              <div className="mt-2 space-y-2">
                <p className="text-[11px] leading-5 text-ink2">
                  为保护凭证，页面刷新后需重新输入 <span className="font-mono">bl1_</span> 凭证才能修改邮箱/提醒（只读设置仍按账号哈希加载）。
                </p>
                <label htmlFor="account-unlock" className="block text-[11px] text-ink2">提醒设置凭证</label>
                <div className="flex gap-2">
                  <input
                    id="account-unlock"
                    type="password"
                    value={unlockInput}
                    onChange={(e) => setUnlockInput(e.target.value)}
                    placeholder="输入凭证解锁提醒设置"
                    className="min-w-0 flex-1 rounded-none border border-rule bg-paper2 px-3 py-1.5 font-mono text-xs text-ink placeholder-ink2 focus:border-blue/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={settingsBusy || !unlockInput.trim()}
                    onClick={unlockSettings}
                    className="min-h-11 rounded-none border border-rule px-3 py-1.5 text-xs text-ink transition active:scale-95 hover:border-ink2 disabled:opacity-50"
                  >
                    解锁
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-2 space-y-2.5">
                <div>
                  <label htmlFor="account-email" className="text-[11px] text-ink2">邮箱（可选）</label>
                  <input
                    id="account-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    className="mt-1 w-full rounded-none border border-rule bg-paper2 px-3 py-1.5 text-xs text-ink placeholder-ink2 focus:border-blue/60 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] leading-4 text-ink2">
                    可选：配置邮件通道后可发送周报；未配置时仍可在「我的」页查看到期提醒与周报。
                  </p>
                </div>
                <label className="flex items-start gap-2 text-[12px] text-ink">
                  <input
                    type="checkbox"
                    checked={prefs.dueReminders}
                    onChange={(e) => setPrefs((p) => ({ ...p, dueReminders: e.target.checked }))}
                    className="mt-0.5"
                  />
                  <span>到期提醒<span className="block text-[11px] text-ink2">未来 7 天有预测到期时提醒我回来看裁决</span></span>
                </label>
                <label className="flex items-start gap-2 text-[12px] text-ink">
                  <input
                    type="checkbox"
                    checked={prefs.weeklyDigest}
                    onChange={(e) => setPrefs((p) => ({ ...p, weeklyDigest: e.target.checked }))}
                    className="mt-0.5"
                  />
                  <span>每周回顾<span className="block text-[11px] text-ink2">每周一早上收到最近 7 天账本摘要</span></span>
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={settingsBusy || !settingsLoaded}
                    onClick={saveSettings}
                    className="min-h-11 rounded-none border border-blue/50 bg-blue/10 px-3 py-1.5 text-xs font-semibold text-blue transition active:scale-95 hover:bg-blue/20 disabled:opacity-50"
                  >
                    {settingsBusy ? '保存中…' : '保存提醒设置'}
                  </button>
                  <button
                    type="button"
                    disabled={mailBusy || !email}
                    onClick={() => void sendDigest()}
                    className="min-h-11 rounded-none border border-rule px-3 py-1.5 text-xs text-ink2 transition hover:border-ink2 hover:text-ink disabled:opacity-50"
                    title={email ? '把最近 7 天周报发送到该邮箱' : '先填写邮箱'}
                  >
                    {mailBusy ? '发送中…' : '发送周报到邮箱'}
                  </button>
                </div>
                {settingsMsg && <p role="status" aria-live="polite" className="text-[11px] text-ink2">{settingsMsg}</p>}
                {mailMsg && <p role="status" aria-live="polite" className="text-[11px] text-ink2">{mailMsg}</p>}
              </div>
            )}
            {!credential && settingsMsg && <p role="status" aria-live="polite" className="mt-2 text-[11px] text-ink2">{settingsMsg}</p>}
          </div>
        )}

        {msg && <p role="status" aria-live="polite" className="mt-3 text-xs text-ink2">{msg}</p>}

        {isAdmin && (
          <div className="mt-5 border-t border-rule pt-4">
            <div className="text-[11px] font-bold uppercase tracking-widest text-blue">管理员身份已启用</div>
            <button
              type="button"
              onClick={() => {
                setAdminToken('')
                setIsAdmin(false)
                setMsg('已退出管理员身份')
              }}
              className="mt-2 rounded-none border border-rule px-3 py-1.5 text-xs text-ink transition active:scale-95 hover:border-ink2"
            >
              退出管理员
            </button>
          </div>
        )}
    </Modal>
  )
}
