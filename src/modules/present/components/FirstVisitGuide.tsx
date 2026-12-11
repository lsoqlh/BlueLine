/**
 * 首访引导条（「落地页缺第一眼引导」）：
 * `/` 重定向到终端（terminal/hk 后自动选中个股），新访客第一眼是一屏行情，没有
 * 「这是什么站」的说明。本组件在终端顶栏下方给一行轻量引导：一句话定位 + 「关于」锚点，
 * 可关闭。
 * - 触发面：只在**落地路径**（`/` 或 `/terminal` 重定向，App.LandingRedirect 打
 * `blueline:landed` 标记）出现——直达个股/列表深链（分享链接/书签）不弹，用户带着
 * 目的来，也不需要它。首屏压缩 闸（#forecast 顶 ≤800）在深链上因此不受影响。
 * - 频次：每 session 一次（关闭即写 `blueline:guide-dismissed`，本次会话不再出现；
 * 新会话再看一次）——不做长期记忆，避免老用户永远看不到、也避免新用户刷新后被反复弹。
 * - 布局：单行 flex，文本 min-w-0 换行、右侧链接与关闭钮 shrink-0，375px 不溢出；
 * 纸色/rule 边线 token，零新色值；占自身一行（首访用户可接受），关闭即消失。
 * - 文案（定位 v3.0）：品牌句只认全站唯一版本
 * 「Blue Line · 新闻历史 · 事件证据 · 可追溯」，破折号后先讲**可追溯本体**——
 * 每条事件带来源与时间、可回溯到原文；再补一句「分析层为可选」。
 * 旧版自造 tagline（AI 情报站系列）已删，不另起第二版品牌句，也不把预测写成主卖点。 */
import { useEffect, useState } from 'react'
import { Link } from 'react-router'

const DISMISS_KEY = 'blueline:guide-dismissed'
const LANDED_KEY = 'blueline:landed'

export default function FirstVisitGuide() {
  const [show, setShow] = useState(false)

  useEffect(() => {
    try {
      setShow(sessionStorage.getItem(LANDED_KEY) === '1' && !sessionStorage.getItem(DISMISS_KEY))
    } catch {
      setShow(false)
    }
  }, [])

  if (!show) return null

  const dismiss = () => {
    try {
      sessionStorage.setItem(DISMISS_KEY, '1')
    } catch {
      /* 隐私模式下不可写：仅隐藏本次渲染 */
    }
    setShow(false)
  }

  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-rule bg-paper2/60 px-3 py-1.5">
      <p className="min-w-0 flex-1 text-[11px] leading-4 text-ink">
        Blue Line · 新闻历史 · 事件证据 · 可追溯——每条事件带来源与时间，可回溯到原文；分析层为可选。
      </p>
      <Link to="/about" className="shrink-0 text-[11px] text-blue transition hover:underline">
        了解我们 →
      </Link>
      <button
        type="button"
        onClick={dismiss}
        aria-label="关闭引导"
        title="关闭引导（本次会话不再显示）"
        className="shrink-0 px-1 text-[11px] text-ink2 transition hover:text-ink"
      >
        ✕
      </button>
    </div>
  )
}
