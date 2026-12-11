import { useState } from 'react'
import { adminHeaders } from '@/modules/present/lib/api'
import type { OpsData } from './useOpsData'
import { AdminButton, SectionCard, StatCard } from './ui'

/** 告警：通道健康 + 测试告警 + 浏览器推送。SMTP 已移除，只保留飞书 webhook。 */
export default function AlertsTab({ data, reload }: { data: OpsData; reload: () => Promise<unknown> }) {
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [notifPerm, setNotifPerm] = useState<string>(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
  )

  const a = data.live.alerting
  const webhookOk = Boolean(a?.webhookConfigured)

  const testAlert = async () => {
    setBusy(true)
    setMsg('')
    try {
      const res = await fetch('/api/admin/test-alert', { method: 'POST', headers: adminHeaders() })
      const out = await res.json().catch(() => null)
      if (!res.ok) throw new Error(out?.error ?? '发送失败')
      setMsg('测试告警已触发（飞书 webhook）。')
      await reload()
    } catch (err) {
      setMsg(String((err as Error).message ?? err))
    } finally {
      setBusy(false)
    }
  }

  const requestNotif = async () => {
    if (typeof Notification === 'undefined') return
    const p = await Notification.requestPermission()
    setNotifPerm(p)
  }

  return (
    <div className="space-y-3">
      <SectionCard title="告警通道健康">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-2">
          <StatCard label="飞书 webhook" value={webhookOk ? '已配置' : '未配置'} title={webhookOk ? 'webhook 已配置，告警会推送到飞书群' : '未配置 BLUE_LINE_ALERT_WEBHOOK_URL'} />
          <StatCard label="节流间隔" value={a?.minIntervalMs != null ? `${a.minIntervalMs / 1000}s` : '—'} title="告警最小触发间隔，避免风暴" />
        </div>
      </SectionCard>

      <SectionCard title="测试告警">
        <div className="flex flex-wrap items-center gap-2">
          <AdminButton level="low" disabled={busy} onClick={() => void testAlert()}>发送测试告警</AdminButton>
          <span className="text-xs text-ink2">触发一条「[Blue Line] 测试告警」，验证飞书 webhook 真实送达（服务端有节流兜底）。</span>
        </div>
      </SectionCard>

      <SectionCard title="浏览器推送">
        <div className="flex flex-wrap items-center gap-2">
          <AdminButton
            level={notifPerm === 'granted' ? 'neutral' : 'low'}
            onClick={() => void requestNotif()}
            title={notifPerm === 'granted' ? '重大事件浏览器推送已开启' : notifPerm === 'denied' ? '通知被浏览器拒绝，请在浏览器设置中开启' : '开启后，AI 扫描到重大事件时推送浏览器通知'}
          >
            {notifPerm === 'granted' ? '通知已开' : notifPerm === 'denied' ? '通知被拒' : notifPerm === 'unsupported' ? '本环境不支持' : '开启通知'}
          </AdminButton>
          <span className="text-xs text-ink2">本机偏好，只影响当前浏览器。</span>
        </div>
      </SectionCard>

      {msg && <div className="text-xs text-ink2">{msg}</div>}
    </div>
  )
}
