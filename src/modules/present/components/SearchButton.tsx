import { useState } from 'react'
import GlobalSearch from '@/modules/present/components/GlobalSearch'

export default function SearchButton({ label = '搜索', className = '', documentNavigation = false }: { label?: string; className?: string; documentNavigation?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        className={`inline-flex min-h-11 shrink-0 items-center rounded-none border border-rule px-2 text-[12px] text-ink transition hover:border-ink2 ${className}`}
      >
        {label}
      </button>
      {open && <GlobalSearch onClose={() => setOpen(false)} documentNavigation={documentNavigation} />}
    </>
  )
}
