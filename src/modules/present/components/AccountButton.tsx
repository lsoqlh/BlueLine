import { useState } from 'react'
import AccountModal from '@/modules/present/components/AccountModal'

/** 全站统一的「账号」入口。账号是纯本地凭证，不依赖 NewsProvider，
 * 因此首页 / 专题 / 事件这类非终端壳页面也能与终端壳保持同一组全局操作：
 * 搜索 · 账号 · 反馈 · 关于。 */
export default function AccountButton({ className = '' }: { className?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`inline-flex min-h-11 shrink-0 items-center rounded-none border border-rule px-2 text-[12px] text-ink transition hover:border-ink2 ${className}`}
        title="本地账号：保存关注与偏好，无需邮箱"
      >
        账号
      </button>
      {open && <AccountModal onClose={() => setOpen(false)} />}
    </>
  )
}
