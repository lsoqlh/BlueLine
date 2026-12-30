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
        className={`bl-tool bl-search ${className}`}
      >
        {label}
      </button>
      {open && <GlobalSearch onClose={() => setOpen(false)} documentNavigation={documentNavigation} />}
    </>
  )
}
