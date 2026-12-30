import { useEffect, useRef, useState } from 'react'
import Modal from '@/modules/present/components/Modal'
import { createAccount, restoreAccount, verifyCredential, clearAccount, loadAuth, type AuthRecord } from '@/modules/present/lib/auth'
import {
  accountHeaders,
  fetchAccountSettings,
  getAdminToken,
  saveAccountSettings,
  setAdminToken,
  verifyAdminToken,
  type AccountPrefs,
} from '@/modules/present/lib/api'
import { importGuestFollows } from '@/modules/present/lib/follows'
import { importGuestWatchlists } from '@/modules/present/lib/watchlists'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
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
  const [savedEmail, setSavedEmail] = useState('')
  const [prefs, setPrefs] = useState<AccountPrefs>({ dueReminders: true, weeklyDigest: false })
  const [registered, setRegistered] = useState(false)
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
    setSettingsMsg('')
    fetchAccountSettings()
      .then((data) => {
        if (cancelled) return
        setRegistered(data.exists)
        setEmail(data.email ?? '')
        setSavedEmail(data.email ?? '')
        setPrefs(data.prefs)
        setSettingsLoaded(true)
      })
      .catch(() => {
        if (cancelled) return
        setSettingsMsg('暂时无法读取账号设置，请稍后重新打开账号。')
      })
    return () => { cancelled = true }
  }, [accountHash])

  useEffect(() => {
    const check = (event: StorageEvent) => {
      if (event.key === 'blueline.auth' || event.key === null) onClose()
    }
    window.addEventListener('storage', check)
    return () => window.removeEventListener('storage', check)
  }, [onClose])

  const create = async () => {
    setBusy(true)
    try {
      const { credential: created, record: rec } = await createAccount()
      setRecord(rec)
      setFreshCredential(created)
      setCredential(created)
      setMsg('')
    } catch {
      setMsg('创建账号失败，请检查网络并确认浏览器允许保存网站数据。')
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
        const restored = await restoreAccount(value)
        setCredential(value)
        setRecord(restored)
        setLoginInput('')
        setMsg('已恢复账号')
        return
      }
      const ok = await verifyAdminToken(value)
      if (ok) {
        setAdminToken(value)
        setIsAdmin(true)
        setLoginInput('')
        setMsg('管理员已登录，本浏览器可执行刷新、补全和发现')
      } else {
        setMsg('无法登录，请核对账号凭证。')
      }
    } catch (error) {
      setMsg(error instanceof Error && /^(凭证格式不正确|未找到该凭证)/.test(error.message)
        ? error.message : '暂时无法登录，请检查网络后重试。')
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
      '请妥善保管此文件，勿转发。换设备或清除网站数据后，在「账号」中粘贴凭证即可恢复关注和提醒设置。\n',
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
      if (out?.configured === false) setRecoverMsg('暂时无法发送邮件，请使用已保存的凭证登录。')
      else if (res.status === 429) setRecoverMsg('请求过于频繁，请稍后再试。')
      else if (res.status === 400) setRecoverMsg('请核对邮箱地址后重试。')
      else if (res.ok && out?.ok) setRecoverMsg('如果该邮箱已绑定账号，请查收登录链接。链接在 15 分钟内有效。')
      else setRecoverMsg('暂时无法申请登录链接，请稍后重试。')
    } catch {
      setRecoverMsg('无法连接，请检查网络后重试。')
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
      setRegistered(data.exists)
      setEmail(data.email ?? '')
      setSavedEmail(data.email ?? '')
      setPrefs(data.prefs)
      setSettingsLoaded(true)
      setSettingsMsg(data.hasEmail ? '已保存邮箱和提醒设置。' : '已保存设置，未绑定邮箱。')
    } catch {
      setSettingsMsg('无法保存设置，请检查邮箱地址和网络后重试。')
    } finally {
      setSettingsBusy(false)
    }
  }

  const sendDigest = async () => {
    if (!savedEmail || email.trim() !== savedEmail || mailBusy || settingsBusy) return
    setMailBusy(true)
    setMailMsg('')
    try {
      const res = await fetch('/api/account/digest/send', { method: 'POST', headers: { ...accountHeaders() } })
      const out = await res.json().catch(() => null)
      if (out?.configured === false) setMailMsg('暂时无法发送邮件，周报链接未发送。')
      else if (res.status === 429) setMailMsg('发送过于频繁，请稍后再试。')
      else if (res.ok && out?.ok) setMailMsg('周报链接已发送，请查收邮件。')
      else setMailMsg('周报链接发送失败，请稍后重试。')
    } catch {
      setMailMsg('无法连接，请检查网络后重试。')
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
            <p className="text-sm font-semibold text-brass">已注册，凭证原文仅显示一次</p>
            <div className="mt-2 break-all border border-brass/50 bg-brass/5 p-3 font-mono text-[13px] text-brass-deep">
              {freshCredential}
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-ink2">
              请保存凭证，勿与他人分享。换设备或清除网站数据后，可用它找回关注和偏好。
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
                我已保存，隐藏凭证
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
              <div className="mt-1 text-ink2">本机登录时间：{fmtDate(record.createdAt)} {new Date(record.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</div>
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
                  setSavedEmail('')
                  setMailMsg('')
                  setSettingsMsg('')
                  setPrefs({ dueReminders: true, weeklyDigest: false })
                  setSettingsLoaded(false)
                  setMsg('已退出登录')
                }}
                className="min-h-11 rounded-none border border-rule px-3 py-1.5 text-xs text-ink2 transition active:scale-95 hover:text-ink"
              >
                退出登录
              </button>
              <button type="button" className="min-h-11 text-xs text-blue hover:underline"
                onClick={() => setMsg(importGuestFollows() ? '已添加，联网后同步。' : '未导入新的关注。')}>
                导入本机关注
              </button>
              {!MACRO_MODE && <button type="button" className="min-h-11 border border-rule px-3 text-xs"
                onClick={() => setMsg(importGuestWatchlists() ? '已添加，联网后同步。' : '未导入游客自选清单。')}>
                导入游客自选
              </button>}
            </div>
            <p className="text-[11px] leading-5 text-ink2">
              {settingsLoaded && !registered && '旧账号尚未注册，请先用原凭证解锁并保存设置，否则退出后无法恢复。'}
              退出前请确认已保存最新凭证。{settingsLoaded && savedEmail ? '邮件服务可用时，也可用绑定邮箱申请登录链接。' : '若没有可用的绑定邮箱，只能使用已注册的凭证恢复。'}
            </p>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <p className="text-[13px] leading-relaxed text-ink2">
              服务器会保存你的关注和提醒偏好，方便换设备后继续使用。创建账号无需邮箱。
              你可以选择绑定邮箱，用于找回账号和接收周报链接。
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
              <p className="text-[11px] leading-4 text-ink2">凭证丢失？可用绑定邮箱申请一次性登录链接。通过链接登录后，旧凭证失效，关注和偏好保留。</p>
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
                savedEmail ? 'border-blue/40 bg-blue/10 text-blue' : 'border-rule text-ink2',
              )}>
                {!settingsLoaded ? (settingsMsg ? '读取失败' : '读取中…') : savedEmail ? '已绑定邮箱' : '未绑定邮箱'}
              </span>
            </div>
            <p className="mt-1 text-[11px] leading-4 text-ink2">
              这里可以保存提醒偏好。自动邮件提醒尚未开放，邮件服务可用时可手动发送周报链接。
            </p>
            {!credential ? (
              <div className="mt-2 space-y-2">
                <p className="text-[11px] leading-5 text-ink2">
                  请输入账号凭证，解锁后可修改邮箱和提醒设置。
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
                    onChange={(e) => { setEmail(e.target.value); setMailMsg(''); setSettingsMsg('') }}
                    placeholder="请输入邮箱地址"
                    className="mt-1 w-full rounded-none border border-rule bg-paper2 px-3 py-1.5 text-xs text-ink placeholder-ink2 focus:border-blue/60 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] leading-4 text-ink2">
                    保存后，服务器会记录此邮箱。清空邮箱并保存即可解除绑定。
                  </p>
                </div>
                <label className="flex items-start gap-2 text-[12px] text-ink">
                  <input
                    type="checkbox"
                    checked={prefs.dueReminders}
                    onChange={(e) => setPrefs((p) => ({ ...p, dueReminders: e.target.checked }))}
                    className="mt-0.5"
                  />
                  <span>到期提醒<span className="block text-[11px] text-ink2">关注未来 7 天内到期的预测</span></span>
                </label>
                <label className="flex items-start gap-2 text-[12px] text-ink">
                  <input
                    type="checkbox"
                    checked={prefs.weeklyDigest}
                    onChange={(e) => setPrefs((p) => ({ ...p, weeklyDigest: e.target.checked }))}
                    className="mt-0.5"
                  />
                  <span>每周回顾<span className="block text-[11px] text-ink2">关注最近 7 天的记录摘要</span></span>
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
                    disabled={mailBusy || settingsBusy || !savedEmail || email.trim() !== savedEmail}
                    onClick={() => void sendDigest()}
                    className="min-h-11 rounded-none border border-rule px-3 py-1.5 text-xs text-ink2 transition hover:border-ink2 hover:text-ink disabled:opacity-50"
                    title={savedEmail && email.trim() === savedEmail ? '发送周报链接到已绑定的邮箱' : '请先填写邮箱并保存'}
                  >
                    {mailBusy ? '发送中…' : '发送周报链接'}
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
