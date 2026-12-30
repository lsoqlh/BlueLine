import { useEffect, useState } from 'react'
import { TIER_META, colorForTag, getSource, formatInterval, tagLabel } from '@/data/mockData'
import { SOURCE_SCORE_TOOLTIP } from '@/modules/present/components/CorrectionMarks'
import type { Source } from '@/types/news'
import { cn } from '@/modules/present/lib/utils'
import { EXCHANGE_OPTIONS, type Exchange } from '@/modules/present/lib/exchange'

/** 来源 chip 的外链口径：**只认调用方传入的事件级 URL**
 * （服务端 `event_sources.url` —— 该事件该源的真实文章外链）。
 *
 * ⚠ 两条红线，改这里前先读：
 * ① **绝不回退注册表 `source.url`**：那是 last-write-wins 的源头级元数据（该源在站内首见时的
 * URL），不是事件级原文链接，点开只会跳到与该事件无关的旧文（实测「林甸事件挂锑旧文」的
 * 显示端主因，次禁用）。与 `EventPage.eventSourceUrl` 逐条同口径。
 * ② **无 url 时优雅降级、不得凭空造链接**：纯文本 chip（本函数下方 span 分支），DOM 契约
 * `[data-source-chip]` 两态一致 —— 机检脚本按属性取 chip，不按标签名。 */
export function safeSourceUrl(url?: string | null): string | null {
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null
}

export function TagChip({ tag, onClick, active }: { tag: string; onClick?: () => void; active?: boolean }) {
  const cls = colorForTag(tag)
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex min-h-6 items-center rounded-full border px-2.5 py-0.5 text-[12px] font-medium transition',
        cls,
        onClick && 'cursor-pointer hover:brightness-125',
        active && 'ring-1 ring-ink2',
      )}
    >
      #{tagLabel(tag)}
    </button>
  )
}

/** 供应商/数据注入伪来源判定：srv-data（EODHD/datapro/同花顺
 * 日历数据端点注入）在 sources 注册表里是「数据注入标记」而非媒体来源——note 写明
 * 「非新闻文章」——不进来源区（芯片/详情/列表一律不渲染；数据不动、仅展示层分流）。
 * 判定按注册表区分：id 前缀 'srv-data' 兜底 + note 含「非新闻文章」（前缀变化时防漏）。 */
export function isDataInjectSource(s: { id?: string; note?: string; name?: string } | null | undefined): boolean {
  if (!s) return false
  return String(s.id ?? '').startsWith('srv-data') || String(s.note ?? '').includes('非新闻文章')
}

/** 交易所过滤 chips（首页/市场页/预测页共用）：单选，点已选中项取消回「全部」。
 * 样式与 Home 地区 chips 同源（rounded-full + 选中 border-brass text-brass；去同色低透明底，
 * 见 样式规范，禁用组合）。 */
export function ExchangeChips({ value, onChange, className }: { value: Exchange | null; onChange: (v: Exchange | null) => void; className?: string }) {
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', className)}>
      <span className="mr-1 text-xs font-medium text-ink2">交易所：</span>
      {EXCHANGE_OPTIONS.map((ex) => {
        const active = value === ex.id
        return (
          <button
            key={ex.id}
            type="button"
            onClick={() => onChange(active ? null : ex.id)}
            aria-pressed={active}
            title={active ? `取消${ex.label}过滤` : `只看${ex.label}个股`}
            className={cn(
              'rounded-full border px-3 py-1 text-xs transition',
              active
                ? 'border-brass font-semibold text-brass'
                : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
            )}
          >
            {ex.label}
          </button>
        )
      })}
    </div>
  )
}

/** 来源戳（P12）：来源名 + 权威分级。
 * `url` = **事件级**原文外链（`event_sources.url`）；给了且是 http(s) ⇒ 可点外链
 * （`target="_blank" rel="noopener noreferrer"`，照 `EventPage.ResolvedSourceChip`），
 * 没给/为空 ⇒ 纯文本 chip。**两态都带 `data-source-chip`**，DOM 契约不随数据面变化。 */
export function SourceChip({ sourceId, url, linkable = true }: { sourceId: string; url?: string | null; linkable?: boolean }) {
  const s: Source | undefined = getSource(sourceId)
  // 供应商/数据注入标记（srv-data）不是媒体来源——渲染层过滤，返回 null
  if (!s || isDataInjectSource(s)) return null
  const meta = TIER_META[s.tier]
  const inner = (
    <>
      <span className={cn('h-1.5 w-1.5 rounded-full', meta.dot)} />
      {s.name}
      <span className="whitespace-nowrap text-ink2">来源评级 {s.score}/100</span>
    </>
  )
  const cls = cn(
    'inline-flex min-h-6 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[12px]',
    meta.color,
  )
  // 源评分口径注：chip 上的数字 = 该源自身的权威分；同事件多源各按各自来源标
  const title = `${meta.description}${s.note ? ` — ${s.note}` : ''} · ${SOURCE_SCORE_TOOLTIP}`
  const href = linkable ? safeSourceUrl(url) : null
  if (href) {
    return (
      <a
        data-source-chip={s.id}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={`${title} · 打开${s.name}原文（新窗口）`}
        className={cn(cls, 'transition hover:border-ink2 hover:brightness-95')}
      >
        {inner}
      </a>
    )
  }
  return (
    <span data-source-chip={s.id} title={`${title} · 源未收录 URL（该事件该源暂无原文外链）`} className={cls}>
      {inner}
    </span>
  )
}

/**
 * 可信度标记：单个彩色圆点区分档位（蓝=高 / 黄铜=中 / 灰=偏低）。
 * 去分数：**不再显示 0–100 数字**（伪量化口径），只说档位与算法来源；
 * 同一句文案同时给 `title`（悬停可见）与 `aria-label`（读屏可见），两者逐字一致。
 * 组件的 `score` 入参保留（调用方传的是 0–100 综合分，仅用于分档）——导出签名不变。 */
export function CredibilityBadge({ score }: { score: number }) {
  const tier = score >= 70 ? 'high' : score >= 50 ? 'mid' : 'low'
  const dot = tier === 'high' ? 'bg-blue' : tier === 'mid' ? 'bg-brass' : 'bg-ink2'
  const label = tier === 'high' ? '高' : tier === 'mid' ? '中' : '偏低'
  const text = `来源评级：${label}（由各来源自身评分平均得出，反映来源本身，不代表事件已被证实）`
  return (
    <span role="img" aria-label={text} title={text} className="inline-flex items-center">
      <span className={cn('h-2 w-2 rounded-full', dot)} />
    </span>
  )
}

export function RefreshCountdown({
  seconds,
  lastRefreshed,
  urgency,
}: {
  /** 下一次扫描的间隔（秒） */
  seconds: number
  /** 上次扫描的 epoch ms；在窗口内时用来算出精确剩余，过期则忽略 */
  lastRefreshed?: number
  urgency: number
}) {
  // 组件内部每秒自 tick 并循环显示，避免父级 store 每秒 setStories 导致整树重渲染。
  // 若 lastRefreshed 落在最近一个间隔窗口内，用它算出精确剩余；否则（如本地旧数据
  // lastRefreshed 已过期）从完整间隔开始倒计时，到 0 后循环——与旧版全局倒计时行为一致。
  const initialRemaining = () => {
    if (lastRefreshed) {
      const elapsed = Math.floor((Date.now() - lastRefreshed) / 1000)
      if (elapsed >= 0 && elapsed < seconds) return seconds - elapsed
    }
    return seconds
  }
  const [remaining, setRemaining] = useState(initialRemaining)
  useEffect(() => {
    setRemaining(initialRemaining())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seconds, lastRefreshed])
  useEffect(() => {
    const timer = setInterval(() => {
      setRemaining((r) => (r > 0 ? r - 1 : seconds))
    }, 1000)
    return () => clearInterval(timer)
  }, [seconds])
  const label = `AI 将于 ${formatInterval(remaining)}后扫描`
  return (
    <span
      className="inline-flex items-center gap-1.5 text-[12px] text-ink2"
      title={`AI 扫描节奏由紧急度 ${urgency}/5 决定`}
    >
      <span className="relative flex h-2 w-2">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-blue opacity-60" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-blue" />
      </span>
      {label}
    </span>
  )
}

/** 紧急度（热度）柱状点：5 根递增柱子，越高越醒目（朱砂红=高紧急）。 */
export function UrgencyDots({ level }: { level: number }) {
  return (
    <span className="flex items-end gap-0.5" title={`紧急度 ${level}/5`}>
      {[1, 2, 3, 4, 5].map((i) => (
        <span
          key={i}
          className={cn(
            'w-1 rounded-sm',
            i <= level ? (level >= 4 ? 'bg-up' : level === 3 ? 'bg-brass' : 'bg-ink2') : 'bg-ink2/40',
          )}
          style={{ height: 4 + i * 3 }}
        />
      ))}
    </span>
  )
}
