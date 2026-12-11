import { useRef, useState } from 'react'
import { Send, X } from 'lucide-react'
import { cn } from '@/modules/present/lib/utils'
import Modal from '@/modules/present/components/Modal'

export default function FeedbackModal({ onClose }: { onClose: () => void }) {
  const [message, setMessage] = useState('')
  const [contact, setContact] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const messageRef = useRef<HTMLTextAreaElement>(null)
  const canSubmit = message.trim().length >= 2 && !busy

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    setStatus('')
    try {
      const res = await fetch('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: message.trim(),
          contact: contact.trim(),
          page: window.location.href,
        }),
      })
      const out = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(out.error ?? '反馈发送失败')
      setMessage('')
      setContact('')
      setStatus('已发送，感谢反馈')
      window.setTimeout(onClose, 900)
    } catch (err) {
      setStatus(String((err as Error).message ?? err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      onClose={onClose}
      labelledBy="feedback-modal-title"
      initialFocusRef={messageRef}
      busy={busy}
      panelClassName="animate-pop-in max-w-md p-5"
    >
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 id="feedback-modal-title" className="text-base font-bold text-ink">反馈</h2>
          <p className="mt-1 text-xs text-ink2">问题、建议、想追踪的专题都可以直接发给服务器。</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-none border border-rule text-ink2 transition active:scale-95 hover:text-ink"
          aria-label="关闭反馈"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>

      <label className="mt-4 block text-[12px] font-semibold text-ink2">
        反馈内容
        <textarea
          ref={messageRef}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          rows={6}
          maxLength={3000}
          placeholder="哪里不好用、缺什么专题、看到什么错误，都可以写在这里。"
          className="mt-1 w-full resize-none rounded-none border border-rule bg-paper2 px-3 py-2 text-sm font-normal leading-relaxed text-ink outline-none transition placeholder:text-ink2 focus:border-blue/60"
        />
      </label>
      <div className="mt-1 text-right text-[11px] text-ink2">{message.length}/3000</div>

      <label className="mt-3 block text-[12px] font-semibold text-ink2">
        联系方式（可选）
        <input
          value={contact}
          onChange={(e) => setContact(e.target.value)}
          maxLength={200}
          placeholder="邮箱、微信、Telegram 等"
          className="mt-1 w-full rounded-none border border-rule bg-paper2 px-3 py-2 text-sm font-normal text-ink outline-none transition placeholder:text-ink2 focus:border-blue/60"
        />
      </label>

      <div className="mt-4 flex items-center gap-2">
        <button
          type="button"
          disabled={!canSubmit}
          onClick={submit}
          className={cn(
            'inline-flex min-h-11 items-center gap-1.5 rounded-none border px-4 py-2 text-sm font-semibold transition active:scale-95',
            canSubmit
              ? 'border-blue/50 bg-blue/10 text-blue hover:bg-blue/20'
              : 'cursor-not-allowed border-rule text-ink2',
          )}
        >
          <Send className="h-4 w-4" aria-hidden />
          {busy ? '发送中...' : '发送反馈'}
        </button>
        {status && <span role="status" aria-live="polite" className="text-xs text-ink2">{status}</span>}
      </div>
    </Modal>
  )
}
