import { useEffect, useState } from 'react'
import { getConsent, setConsent } from '@/modules/present/lib/consent'

/**
 * 可选分析同意横幅。
 *
 * 规范依据：`` （色）· （字）· （圆角 0）。
 * 两条硬约束（实现单）：
 * ① **两个按钮等权**——同为 `border-ink` 透明底，不得「接受实心 / 拒绝描边」不对称；
 * ② **不使用 brass**（语义=命中章/金属点缀）与 **blue**；
 * 全站零新造色值，只用 paper / paper2 / ink / ink2 / rule。
 * 参考范式：OWID（拒绝与接受等权 + 大白话说明）· Metaculus（三键式，本项目取两键最简形）。 */
export default function ConsentBanner() {
  const [state, setState] = useState(() => getConsent())
  // 横幅固定时给页面留出底部空间，避免遮住页脚/最后一行内容。
  useEffect(() => {
    if (state !== 'unset') return
    document.body.classList.add('consent-open')
    return () => document.body.classList.remove('consent-open')
  }, [state])
  if (state !== 'unset') return null

  const btn =
    'min-h-11 min-w-[88px] rounded-none border border-ink bg-transparent px-3 py-1.5 text-[12px] font-semibold text-ink transition hover:bg-paper'

  const decide = (v: 'granted' | 'denied') => {
    setConsent(v)
    setState(v)
  }


  return (
    <div data-consent-banner role="region" aria-label="可选分析数据同意设置" className="fixed inset-x-0 bottom-0 z-40 border-t-2 border-ink bg-paper2">
      <div className="mx-auto flex max-w-5xl flex-col gap-1.5 px-3 py-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <p className="min-w-0 text-[12px] leading-5 text-ink2">
          <span className="text-ink">不记录访问统计，除非你同意。</span>{' '}
          <span className="hidden sm:inline">可选统计只记录匿名会话（随机编号、设备类型、语言、时区、来源站点），不含姓名、邮箱或精确位置；不投放广告、不售卖数据。详见 </span>
          <a href="/privacy" className="text-ink underline">隐私政策</a>。
        </p>
        <div className="flex shrink-0 gap-2" data-consent-actions>
          <button type="button" className={btn} onClick={() => decide('denied')}>
            拒绝
          </button>
          <button type="button" className={btn} onClick={() => decide('granted')}>
            接受
          </button>
        </div>
      </div>
    </div>
  )
}
