// 可配置的真实邮件通道（留存闭环）。
//
// 需要有效站点地址、RESEND_API_KEY 和 BLUE_LINE_MAIL_FROM；未配置返回 configured:false，
// 调用方必须如实显示“未配置”，不得伪装已送达。不引入 SMTP 依赖（零依赖 Node）。
// 收件人来自 accounts.email（用户主动填写）；邮件只含站内链接，不内嵌事件全文。
import { siteOrigin } from './site-origin.mjs'

const API = 'https://api.resend.com/emails'

export function mailConfigured() {
  return Boolean(siteOrigin() && (process.env.RESEND_API_KEY ?? '').trim() && (process.env.BLUE_LINE_MAIL_FROM ?? '').trim())
}

export async function sendMail({ to, subject, html, text }) {
  if (!mailConfigured()) return { ok: false, configured: false, error: 'MAIL_NOT_CONFIGURED' }
  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.BLUE_LINE_MAIL_FROM.trim(),
        to: [to],
        subject,
        html,
        text,
      }),
      signal: AbortSignal.timeout(10_000),
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) return { ok: false, configured: true, error: body?.message ?? `HTTP ${res.status}` }
    return { ok: true, configured: true, id: body?.id ?? null }
  } catch (err) {
    return { ok: false, configured: true, error: err instanceof Error ? err.message : 'SEND_FAILED' }
  }
}
