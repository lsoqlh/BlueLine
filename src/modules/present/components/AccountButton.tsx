import { useState } from 'react'
import AccountModal from '@/modules/present/components/AccountModal'

/** 全站统一的「账号」入口。此组件不依赖 NewsProvider，
 * 因此首页 / 专题 / 事件这类非终端壳页面也能与终端壳保持同一组全局操作：
 * 搜索 · 账号 · 反馈 · 关于。 */
export default function AccountButton({ className = '' }: { className?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`bl-tool ${className}`}
        title="账号与偏好设置，可选邮箱登录"
      >
        账号
      </button>
      {open && <AccountModal onClose={() => setOpen(false)} />}
    </>
  )
}
