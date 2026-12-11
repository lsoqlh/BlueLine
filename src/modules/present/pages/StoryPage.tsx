import { useEffect, useMemo, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { ArrowLeft, ArrowUp, ChevronDown, MapPinned, Pencil, Pin, Save, Sparkles, X } from 'lucide-react'
import { storyEventsNeedFetch, useNews } from '@/modules/present/store/newsStore'
import Timeline from '@/modules/present/components/Timeline'
import BilibiliTimeline from '@/modules/present/components/BilibiliTimeline'
import PredictionFilterBar, { PRED_KEY } from '@/modules/present/components/PredictionFilterBar'
import WorldMap from '@/modules/present/components/WorldMap'
import TickerTape from '@/modules/present/components/TickerTape'
import WatchStar from '@/modules/present/components/WatchStar'
import StockMarketPanel from '@/modules/present/components/StockMarketPanel'
import TopNav from '@/modules/present/components/TopNav'
import GlobalTools from '@/modules/present/components/GlobalTools'
import logoUrl from '@/modules/present/lib/logo'
import ShareLink from '@/modules/present/components/ShareLink'
import RumorWatch from '@/modules/present/components/RumorWatch'
import { isRumorOnly } from '@/modules/present/lib/confidence'
import SiteFooter from '@/modules/present/components/SiteFooter'
import { RefreshCountdown, TagChip, UrgencyDots, CredibilityBadge } from '@/modules/present/components/chips'
import { storyCredibility, getSource, TIER_META, tagLabel } from '@/data/mockData'
import StoryEvidenceHeader from '@/modules/present/components/StoryEvidenceHeader'
import EventPriceChart from '@/modules/present/components/EventPriceChart'
import { REFRESH_PRIORITY_TITLE, isLikelyImageUrl, refreshPriorityText, sourceTierCounts, sourceTierSummary } from '@/modules/present/lib/storyEvidence'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import StockTerminalView from '@/modules/present/components/terminal/StockTerminalView'
import DecisionStrip from '@/modules/present/components/terminal/DecisionStrip'
import FinancialTable from '@/modules/present/components/terminal/FinancialTable'
import { stockCategoryOf } from '@/modules/present/components/terminal/terminalData'
import { exchangeOf, withCurrency } from '@/modules/present/lib/exchange'
import type { GeoPoint, NewsEvent, SourceTier, StockSnapshot, Story, StoryForecast } from '@/types/news'
import { cn, todayLocal } from '@/modules/present/lib/utils'
import { fmtDate, fmtDateMD } from '@/modules/present/lib/dates'
import { approvedStoryCover } from '@/modules/present/lib/imagePolicy'
import { snapshotAsOfLabel, snapshotAsOfTitle } from '@/modules/present/lib/marketAsof'
import { CleanText, stripSrvText } from '@/modules/present/lib/cleanText'
import { relatedStoriesOf, sharedTagsOf } from '@/modules/present/lib/relations'
import { isFollowedStory, toggleFollowedStory } from '@/modules/present/lib/follows'
import SpotBoard from '@/modules/present/components/SpotBoard'
import { spotItemForRef } from '@/modules/present/components/terminal/CommodityPane'
import { useSpot } from '@/modules/present/lib/quoteStore'
import { COMMODITY_REF_BY_SPOT_NAME, commodityStoryId } from '@/data/commodityLinks'
import { adminHeaders } from '@/modules/present/lib/api'
import { useAuth } from '@/modules/present/hooks/useAuth'
import { eventRecord } from '@/modules/present/lib/signals'
import { DIRECTION_META, directionOfDisplayValue, fmtSpotPrice, spotChangeDisplay, toDisplayValue } from '@/modules/present/lib/direction'
import { dueBadgeTitle, forecastEmptyText } from '@/modules/present/lib/predictions-ui'
import { ReversalTag } from '@/modules/present/components/CorrectionMarks'
import { MACRO_MODE } from '@/modules/present/lib/productMode'

const TIER_ORDER: SourceTier[] = ['official', 'wire', 'mainstream', 'state_media', 'osint', 'rumor']

function ReliabilityBreakdown({ story }: { story: Story }) {
  const [open, setOpen] = useState(false)
  const perTier = useMemo(() => {
    const counts = new Map<SourceTier, { n: number; scores: number[] }>()
    for (const ev of story.events) {
      for (const id of ev.sourceIds) {
        const s = getSource(id)
        if (!s) continue
        const entry = counts.get(s.tier) ?? { n: 0, scores: [] }
        entry.n += 1
        entry.scores.push(s.score)
        counts.set(s.tier, entry)
      }
    }
    return counts
  }, [story])

  return (
    <div className="mt-3 border-t border-rule pt-3">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="text-xs text-blue hover:text-blue"
      >
        {open ? '▾' : '▸'} 可信度如何计算？
      </button>
      {open && (
        <div className="mt-2 space-y-1.5 text-[12px]">
          <p className="text-ink2">
            每个信源都有分级评分；事件可信度 = 其信源评分的平均值，故事可信度 = 全部事件的汇总平均。
            官方背景媒体与未经证实的信源会拉低评分。
          </p>
          {TIER_ORDER.filter((t) => perTier.has(t)).map((t) => {
            const entry = perTier.get(t)!
            const avg = Math.round(entry.scores.reduce((a, b) => a + b, 0) / entry.scores.length)
            return (
              <div key={t} className="flex items-center gap-2">
                <span className={cn('h-2 w-2 rounded-full', TIER_META[t].dot)} />
                <span className="flex-1 text-ink2">{TIER_META[t].label}</span>
                <span className="text-ink2">×{entry.n}</span>
                <span className="w-8 text-right text-ink">{avg}</span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** 导出专题完整时间线为 Markdown 文件。 */
function exportTimelineMd(story: Story) {
  const lines = [
    `# ${story.title}`,
    '',
    `> ${story.dek}`,
    '',
    `- 行业标签：${story.tags.map(tagLabel).join('、')}`,
    `- 事件数量：${story.events.length}`,
    `- 导出时间：${new Date().toLocaleString('zh-CN')}`,
    '',
    '---',
    '',
  ]
  for (const ev of story.events) {
    lines.push(`## ${new Date(ev.date).toLocaleDateString('zh-CN')} · ${ev.title}`)
    lines.push('')
    lines.push(ev.summary)
    lines.push('')
    const srcs = ev.sourceIds.map((id) => getSource(id)).filter(Boolean)
    if (srcs.length) {
      lines.push(`信源：${srcs.map((s) => (s!.url ? `[${s!.name}](${s!.url})` : s!.name)).join(' · ')}`)
      lines.push('')
    }
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `${story.title.replace(/[\\/:*?"<>|]/g, '_')}-时间线.md`
  a.click()
  URL.revokeObjectURL(a.href)
}

function csvToList(value: string) {
  return value.split(',').map((x) => x.trim()).filter(Boolean)
}

/** `<input type="date">` 的回填值。**必须用本地历日**（修复， 全面）：
 * 原实现取 `toISOString.slice(0,10)`（**UTC 历日**），而写回侧是
 * `new Date(`${startedAt}T00:00:00`).toISOString`——`YYYY-MM-DDT00:00:00` 无偏移量，
 * 按 ES2016+ 语义以**本地时区**解析，再转 UTC。在 UTC+8/+10 环境里 ``
 * 保存成 ``，下次打开本函数读回 **``** ⇒
 * **每编辑保存一次就回退一天**（且 startedAt 还喂给 timespanForStart 决定回填窗口，
 * `newsStore.tsx` 的 startDate 会跟着漂）。读侧改用 todayLocal（与全站本地历日同口径，
 * 本文件已 import）⇒ 读写同帧，往返幂等。 */
function dateOnlyInputValue(iso?: string) {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(+d)) return ''
  return todayLocal(d)
}

function dateTimeInputValue(iso: string) {
  const d = new Date(iso)
  if (!Number.isFinite(+d)) return ''
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}

function parseLocation(place: string, lat: string, lon: string): GeoPoint | undefined | null {
  const cleanPlace = place.trim()
  if (!cleanPlace && !lat.trim() && !lon.trim()) return undefined
  // 修复（全面）：守卫问的是「空白」（`lat.trim`），转换却用
  // `Number` —— 而 **`Number('') === 0`** ⇒ 「填了地点、经纬度留空」会通过
  // `Number.isFinite` 判定、返回 **{lat:0, lon:0}** 而不是 null。后果：调用方的
  // `location === null` 警告（只在 null 时弹）永不触发，0/0 被持久化，WorldMap 把
  // 标记与关系线画到**几内亚湾**，而「地点」一栏仍显示真实地名（静默错误数据）。
  // 空串显式转 NaN，让下面的 isFinite 判定按原意拦下。
  const la = lat.trim() === '' ? NaN : Number(lat)
  const lo = lon.trim() === '' ? NaN : Number(lon)
  if (!cleanPlace || !Number.isFinite(la) || !Number.isFinite(lo)) return null
  return { place: cleanPlace, lat: la, lon: lo }
}

function AdminTextField({
  label, value, onChange, placeholder, type = 'text',
}: {
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  type?: string
}) {
  return (
    <label className="block text-[12px] font-semibold text-ink2">
      {label}
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="mt-1 w-full rounded-none border border-rule bg-paper px-3 py-2 text-sm font-normal text-ink placeholder-ink2 outline-none transition focus:border-blue/60"
      />
    </label>
  )
}

function StoryEditForm({
  story, onCancel, onSave,
}: {
  story: Story
  onCancel: () => void
  onSave: (patch: Partial<Pick<Story, 'title' | 'dek' | 'urgency' | 'tags' | 'tickers' | 'imageUrl' | 'startedAt' | 'location' | 'query' | 'queryEn'>>) => void
}) {
  const [title, setTitle] = useState(story.title)
  const [dek, setDek] = useState(story.dek)
  const [urgency, setUrgency] = useState(String(story.urgency))
  const [tags, setTags] = useState(story.tags.join(', '))
  const [tickers, setTickers] = useState((story.tickers ?? []).join(', '))
  const [imageUrl, setImageUrl] = useState(story.imageUrl ?? '')
  const [startedAt, setStartedAt] = useState(dateOnlyInputValue(story.startedAt))
  const [query, setQuery] = useState(story.query ?? '')
  const [queryEn, setQueryEn] = useState(story.queryEn ?? '')
  const [place, setPlace] = useState(story.location?.place ?? '')
  const [lat, setLat] = useState(String(story.location?.lat ?? ''))
  const [lon, setLon] = useState(String(story.location?.lon ?? ''))

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        const location = parseLocation(place, lat, lon)
        if (location === null) {
          window.alert('地点需要同时填写名称、纬度和经度。')
          return
        }
        onSave({
          title,
          dek,
          urgency: Number(urgency),
          tags: csvToList(tags),
          tickers: csvToList(tickers),
          imageUrl: imageUrl.trim() || undefined,
          // 与 dateOnlyInputValue 成对：`T00:00:00` 无偏移量
          // ⇒ 按本地时区解析，再转成 UTC 瞬间落库。配合读侧的 todayLocal 回填，
          // 「打开→保存」往返幂等（改前每存一次回退一天）。
          startedAt: startedAt ? new Date(`${startedAt}T00:00:00`).toISOString() : undefined,
          query,
          queryEn,
          ...(location ? { location } : {}),
        })
      }}
      className="mt-5 rounded-none border border-blue/40 bg-blue/5 p-4"
    >
      <div className="grid gap-3 md:grid-cols-2">
        <AdminTextField label="标题" value={title} onChange={setTitle} />
        <AdminTextField label="封面图片 URL" value={imageUrl} onChange={setImageUrl} />
        <label className="block text-[12px] font-semibold text-ink2 md:col-span-2">
          副标题
          <textarea
            value={dek}
            onChange={(e) => setDek(e.target.value)}
            rows={3}
            className="mt-1 w-full rounded-none border border-rule bg-paper px-3 py-2 text-sm font-normal text-ink outline-none transition focus:border-blue/60"
          />
        </label>
        <AdminTextField label="标签代码（逗号分隔）" value={tags} onChange={setTags} />
        <AdminTextField label="股票代码（逗号分隔）" value={tickers} onChange={setTickers} />
        <AdminTextField label="中文检索词" value={query} onChange={setQuery} />
        <AdminTextField label="英文检索词" value={queryEn} onChange={setQueryEn} />
        <AdminTextField label="起始日" type="date" value={startedAt} onChange={setStartedAt} />
        <AdminTextField label="更新优先级 1-5（决定扫描频率）" type="number" value={urgency} onChange={setUrgency} />
        <AdminTextField label="地点" value={place} onChange={setPlace} />
        <AdminTextField label="纬度" type="number" value={lat} onChange={setLat} />
        <AdminTextField label="经度" type="number" value={lon} onChange={setLon} />
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="submit" className="inline-flex items-center gap-1.5 rounded-none border border-blue/50 bg-blue/10 px-3 py-2 text-xs font-semibold text-blue transition hover:bg-blue/20">
          <Save className="h-4 w-4" aria-hidden />
          保存专题
        </button>
        <button type="button" onClick={onCancel} className="inline-flex items-center gap-1.5 rounded-none border border-rule px-3 py-2 text-xs text-ink2 transition hover:border-ink2 hover:text-ink">
          <X className="h-4 w-4" aria-hidden />
          取消
        </button>
      </div>
    </form>
  )
}

function EventEditForm({
  event, onCancel, onSave,
}: {
  event: NewsEvent
  onCancel: () => void
  onSave: (patch: Partial<Pick<NewsEvent, 'date' | 'title' | 'summary' | 'major' | 'tags' | 'imageUrl' | 'location'>>) => void
}) {
  const [date, setDate] = useState(dateTimeInputValue(event.date))
  const [title, setTitle] = useState(event.title)
  const [summary, setSummary] = useState(event.summary)
  const [major, setMajor] = useState(event.major)
  const [tags, setTags] = useState(event.tags.join(', '))
  const [imageUrl, setImageUrl] = useState(event.imageUrl ?? '')
  const [place, setPlace] = useState(event.location?.place ?? '')
  const [lat, setLat] = useState(event.location ? String(event.location.lat) : '')
  const [lon, setLon] = useState(event.location ? String(event.location.lon) : '')

  return (
    <form
      id="event-edit-panel"
      onSubmit={(e) => {
        e.preventDefault()
        const location = parseLocation(place, lat, lon)
        if (location === null) {
          window.alert('地点需要同时填写名称、纬度和经度；全部留空可清除事件地点。')
          return
        }
        onSave({
          date: date ? new Date(date).toISOString() : event.date,
          title,
          summary,
          major,
          tags: csvToList(tags),
          imageUrl: imageUrl.trim() || undefined,
          location: location ?? undefined,
        })
      }}
      className="mb-5 rounded-none border border-blue/40 bg-blue/5 p-4"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="text-sm font-semibold text-ink">编辑动态</div>
        <button type="button" onClick={onCancel} className="rounded-md p-1 text-ink2 hover:bg-paper2 hover:text-ink" title="关闭">
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <AdminTextField label="时间" type="datetime-local" value={date} onChange={setDate} />
        <AdminTextField label="图片 URL" value={imageUrl} onChange={setImageUrl} />
        <AdminTextField label="标题" value={title} onChange={setTitle} />
        <AdminTextField label="标签代码（逗号分隔）" value={tags} onChange={setTags} />
        <label className="flex items-center gap-2 rounded-none border border-rule bg-paper px-3 py-2 text-sm text-ink">
          <input type="checkbox" checked={major} onChange={(e) => setMajor(e.target.checked)} className="accent-blue" />
          主干事件
        </label>
        <AdminTextField label="地点" value={place} onChange={setPlace} />
        <AdminTextField label="纬度" type="number" value={lat} onChange={setLat} />
        <AdminTextField label="经度" type="number" value={lon} onChange={setLon} />
        <label className="block text-[12px] font-semibold text-ink2 md:col-span-2">
          摘要
          <textarea
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            rows={4}
            className="mt-1 w-full rounded-none border border-rule bg-paper px-3 py-2 text-sm font-normal text-ink outline-none transition focus:border-blue/60"
          />
        </label>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="submit" className="inline-flex items-center gap-1.5 rounded-none border border-blue/50 bg-blue/10 px-3 py-2 text-xs font-semibold text-blue transition hover:bg-blue/20">
          <Save className="h-4 w-4" aria-hidden />
          保存动态
        </button>
        <button type="button" onClick={onCancel} className="rounded-none border border-rule px-3 py-2 text-xs text-ink2 transition hover:border-ink2 hover:text-ink">
          取消
        </button>
      </div>
    </form>
  )
}

const FORECAST_CONFIDENCE = {
  high: { label: '高置信', cls: 'border-brass/40 bg-brass/10 text-brass-deep' },
  medium: { label: '中置信', cls: 'border-ink/40 bg-ink/10 text-ink' },
  low: { label: '低置信', cls: 'border-rule bg-paper2/60 text-ink2' },
} as const

/** AI 后续动向预测卡片：管理员可生成/重新推测，结果持久化后所有人可。 */
function ForecastCard({
  story, isAdmin, llmReady, onGenerated, onTickerClick,
}: {
  story: Story
  isAdmin: boolean
  llmReady: boolean
  onGenerated: (forecast: StoryForecast) => void
  /** 点击预测事件里标注的股票代码：进入/创建个股专题 */
  onTickerClick?: (symbol: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const forecast = story.forecast
  // 本卡战绩 = 事件口径：`eventRecord([story])`，与 /forecast 的事件账本同源同门槛。
  const rec = useMemo(() => (forecast ? eventRecord([story]) : null), [forecast, story])
  // 游客也看到预测卡片（含空态说明），而不是无预测时整卡消失——核心卖点不该对游客隐藏
  if (!forecast && !story.analysis && !isAdmin && story.kind === 'stock') return null

  const generate = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await fetch('/api/story/forecast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders() },
        body: JSON.stringify({ storyId: story.id }),
      })
      const out = await res.json().catch(() => null)
      if (!res.ok) throw new Error(out?.error ?? `HTTP ${res.status}`)
      if (out?.forecast) onGenerated(out.forecast)
    } catch (err) {
      setError(String((err as Error)?.message ?? err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section id="forecast" className="mt-6 scroll-mt-16 rounded-none border border-blue/30 bg-blue/5 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="inline-flex items-center gap-1.5 text-sm font-semibold text-blue">
          <Sparkles className="h-4 w-4" aria-hidden />
          后续动向预测
        </h2>
        <span className="text-[11px] text-ink2">AI 根据已有动态推测，仅供参考</span>
        {rec && (
          <span className="font-mono text-[11px] tabular-nums text-ink2">
            {rec.rate == null
              ? (rec.hit + rec.miss >= 5 ? '本专题命中率 —' : '本专题样本不足')
              : `本专题命中率 ${Math.round(rec.rate * 100)}%`}
            {/* 本数为事件预测。分母仍是可证实（命中+未中）≥5 才显示百分比，
 未满只给真实计数（RATE_MIN 纪律）。 */}
            {(rec.hit + rec.partial + rec.miss > 0) && `（命中 ${rec.hit} · 部分 ${rec.partial} · 未中 ${rec.miss}）`}
          </span>
        )}
        {/* 跨专题战绩说明：个股形态常驻微行（本页无高度闸）；
 本块只计该股直接关联的事件预测，跨专题（如恒指）在分析账本另计。 */}
        {rec && storyKindOf(story) === 'stock' && (
          <span className="w-full text-[11px] leading-4 text-ink2">
            仅计个股直接关联的事件预测（本股共 {rec.total} 笔）；跨专题（如恒指）另计——见分析账本
          </span>
        )}
        {isAdmin && (
          <button
            type="button"
            disabled={!llmReady || busy}
            onClick={generate}
            className={cn(
              'ml-auto rounded-none border px-2.5 py-1 text-[12px] transition active:scale-95',
              llmReady
                ? 'border-blue/50 bg-blue/10 text-blue hover:bg-blue/20'
                : 'cursor-not-allowed border-rule text-ink2',
            )}
            title={llmReady ? '让 DeepSeek 根据时间线已有动态推测后续可能发生的事件与日期' : '需要配置 DeepSeek 密钥的 AI 桥接服务器'}
          >
            {busy ? '推测中...' : forecast ? '重新推测' : '生成预测'}
          </button>
        )}
      </div>
      {error && <p className="mt-2 text-xs text-up">{error}</p>}
      {/* 基本面分析备忘录（个股页，置顶）：行业/竞争/上下游/核心资产/财务/宏观敏感 */}
      {story.analysis && (
        <div className="mt-3 rounded-none border border-blue/25 bg-paper/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-blue">基本面分析</span>
            <span className="text-[11px] text-ink2">更新于 {fmtDate(story.analysis.at)}</span>
          </div>
          {story.analysis.summary && (
            <p className="mt-1.5 text-[13px] leading-relaxed text-ink">{story.analysis.summary}</p>
          )}
          <dl className="mt-2 space-y-1.5">
            {story.analysis.sections.map((sec) => (
              <div key={sec.key} className="flex gap-2 text-[12px] leading-relaxed">
                <dt className="shrink-0 font-medium text-blue/80">{sec.title}</dt>
                <dd className="min-w-0 text-ink2">{sec.text}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {/* .2 弃权外显：裸「暂无预测」→ 按前端可得判据分四态给原因。
 弃权（评估过没把握）≠ 输入不足 ≠ 尚未评估——三种结论对应三种用户动作。 */}
      {!forecast && (
        <p className="mt-3 text-[13px] leading-6 text-ink2">{forecastEmptyText(story).long}</p>
      )}
      {forecast && forecast.events.length > 0 && (
        <ol className="mt-3 space-y-2.5">
          {forecast.events.map((ev, i) => {
            const conf = FORECAST_CONFIDENCE[ev.confidence ?? 'medium']
            const expired = ev.date < todayLocal()
            return (
              <li key={`${ev.date}-${i}`} className="flex items-start gap-3">
                {/* （实测批，与 OverviewPane.PendingList / PredictionFilterBar
 同口径）：观察期预测（date_insensitive）的 date 只是「最早可能发生日」参考，
 不显示 MM/DD，改「持续观察」——与分析账本「无固定日期 · 持续观察」一致。 */}
                {ev.dateSensitivity === 'date_insensitive' ? (
                  /* 期限裁决规则：两态徽标 title 统一走 dueBadgeTitle */
                  <span className="mt-0.5 shrink-0 rounded-md border border-blue/40 bg-blue/10 px-1.5 py-0.5 text-[11px] text-blue" title={dueBadgeTitle({ at: ev.date, sensitivity: 'date_insensitive' })}>
                    持续观察
                  </span>
                ) : (
                  <span className="mt-0.5 shrink-0 rounded-md border border-blue/40 bg-blue/10 px-1.5 py-0.5 font-mono text-[11px] text-blue" title={dueBadgeTitle({ at: ev.date, sensitivity: 'date_sensitive' })}>
                    {fmtDateMD(ev.date)}
                  </span>
                )}
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 text-sm text-ink">
                    {ev.title}
                    <span className={cn('rounded border px-1 py-px text-[11px]', conf.cls)}>{conf.label}</span>
                    {expired && !ev.verdict && (
                      <span className="rounded border border-ink2 px-1 py-px text-[11px] text-ink2" title="日期已过，等待每日复盘评分">待复盘</span>
                    )}
                    {ev.verdict && (
                      <span
                        className={cn(
                          'rounded border px-1 py-px text-[11px]',
                          ev.verdict.status === 'hit' ? 'border-brass/60 bg-brass/10 font-bold text-brass-deep'
                            : ev.verdict.status === 'partial' ? 'border-ink/50 bg-ink/5 text-ink'
                            : ev.verdict.status === 'miss' ? 'border-ink2/50 text-ink2'
                            : 'border-rule text-ink2',
                        )}
                        title={stripSrvText(ev.verdict.note)}
                      >
                        {ev.verdict.status === 'hit' ? '✓ 命中' : ev.verdict.status === 'partial' ? '− 部分' : ev.verdict.status === 'miss' ? '✗ 未中' : '? 无法证实'}
                      </span>
                    )}
                    {onTickerClick && (ev.tickers ?? []).map((sym) => (
                      <button
                        key={sym}
                        type="button"
                        title={`${sym} · 进入个股专题`}
                        onClick={() => onTickerClick(sym)}
                        className="rounded border border-blue/40 bg-blue/10 px-1.5 py-px text-[11px] font-bold text-blue transition hover:border-blue hover:text-blue"
                      >
                        {sym}
                      </button>
                    ))}
                  </div>
                  {ev.rationale && <div className="mt-0.5 text-[12px] text-ink2"><CleanText text={ev.rationale} /></div>}
                  {ev.verdict?.note && (
                    /* 翻案历史：note 前缀「[翻案 …]」→ 「已翻案」徽标（不新色） */
                    <div className="mt-0.5 text-[12px] text-ink2">
                      复盘：<ReversalTag note={ev.verdict.note} className="mr-1 align-middle" /><CleanText text={ev.verdict.note} />
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      )}
      {forecast && forecast.events.length === 0 && (
        <p className="mt-2 text-[13px] text-ink2">AI 暂未从现有动态推测出可预期的后续事件。</p>
      )}
      {!forecast && !busy && isAdmin && (
        <p className="mt-2 text-[13px] text-ink2">尚未生成预测。</p>
      )}
      {(forecast?.graded?.length ?? 0) > 0 && (
        <details className="mt-3 border-t border-blue/20 pt-2.5">
          <summary className="cursor-pointer text-[12px] text-ink2 transition hover:text-ink">
            预测复盘记录（{forecast!.graded!.filter((g) => g.verdict?.status === 'hit').length} 命中 / {forecast!.graded!.filter((g) => g.verdict?.status === 'partial').length} 部分{forecast!.graded!.filter((g) => g.verdict?.status === 'unverifiable').length > 0 ? ` / ${forecast!.graded!.filter((g) => g.verdict?.status === 'unverifiable').length} 无法证实` : ''} / {forecast!.graded!.length} 条已到期）
          </summary>
          <ol className="mt-2 space-y-1.5">
            {forecast!.graded!.map((g, i) => (
              <li key={`${g.date}-g${i}`} className="flex items-start gap-2 text-[12px]">
                <span
                  className={cn(
                    'mt-px shrink-0 rounded border px-1 py-px text-[11px]',
                    g.verdict?.status === 'hit' ? 'border-brass/60 bg-brass/10 font-bold text-brass-deep'
                      : g.verdict?.status === 'partial' ? 'border-ink/50 bg-ink/5 text-ink'
                      : g.verdict?.status === 'miss' ? 'border-ink2/50 text-ink2'
                      : 'border-rule text-ink2',
                  )}
                  title={stripSrvText(g.verdict?.note)}
                >
                  {g.verdict?.status === 'hit' ? '✓ 命中' : g.verdict?.status === 'partial' ? '− 部分' : g.verdict?.status === 'miss' ? '✗ 未中' : g.verdict ? '? 无法证实' : '待复盘'}
                </span>
                <span className="text-ink2">
                  <span className="font-mono text-ink2">{fmtDateMD(g.date)}</span> {g.title}
                  {g.verdict?.note && (
                    <span className="text-ink2"> — <ReversalTag note={g.verdict.note} className="mr-1 align-middle" /><CleanText text={g.verdict.note} /></span>
                  )}
                </span>
              </li>
            ))}
          </ol>
        </details>
      )}
      {forecast && (
        <p className="mt-3 text-[11px] text-ink2">生成于 {fmtDate(forecast.at)} {new Date(forecast.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</p>
      )}
    </section>
  )
}

/** 专题封面图（C 视觉修）：**不是图片 URL / 加载失败 ⇒ 整块不渲染**。
 * 旧形态：非图片 URL 也占 176px 空框（h-44）并回退 24px logo，在窄屏等于一块纯空白；
 * 现在先过 `isLikelyImageUrl`（扩展名或 /assets），onError 直接返回 null——
 * 不留空框、不留 logo 占位。`mt-4` 收进本组件，保证隐藏时连外边距一起消失。 */
function StoryCover({ imageUrl, title }: { imageUrl: string; title: string }) {
  const safeImage = approvedStoryCover(imageUrl)
  const [broken, setBroken] = useState(false)
  useEffect(() => { setBroken(false) }, [imageUrl])
  if (broken || !safeImage) return null
  return (
    <div className="mt-4 flex h-44 w-full items-center justify-center overflow-hidden rounded-none border border-rule bg-paper2">
      <img
        src={safeImage}
        alt={title}
        loading="lazy"
        onError={() => setBroken(true)}
        className="block h-full w-full object-cover"
      />
    </div>
  )
}

// ── 抽出的共用区块：时间线节 / 相关专题列表 / 个股元信息卡 / 自选卡 ──

type EventPatch = Partial<Pick<NewsEvent, 'date' | 'title' | 'summary' | 'major' | 'tags' | 'imageUrl' | 'location'>>

/** 时间线节：节标题行（管理员操作按钮）+ 事件编辑表单 + Timeline + 大库「加载全部」+ 空态占位。
 * 个股页与专题页两套布局共用。 */
function TimelineSection({
  story, isAdmin, aiReady, sweeping, backfilling, freshEventIds, activeTags,
  onTagClick, onClearTags, onDeleteEvent, onEditEvent, editingEvent, onEditEventSave, onEditEventCancel,
  onBackfill, onBackfillImages, onDeleteStory, onTickerClick, loadedAll, loadingAll, onLoadAll, eventsPhase,
}: {
  story: Story
  isAdmin: boolean
  aiReady: boolean
  sweeping: boolean
  backfilling: boolean
  freshEventIds: Set<string>
  activeTags: string[]
  onTagClick: (t: string) => void
  onClearTags: () => void
  onDeleteEvent: (id: string) => void
  onEditEvent: (id: string) => void
  editingEvent?: NewsEvent
  onEditEventSave: (patch: EventPatch) => void
  onEditEventCancel: () => void
  onBackfill: () => void
  onBackfillImages: () => void
  onDeleteStory: () => void
  onTickerClick?: (symbol: string) => void
  loadedAll: boolean
  loadingAll: boolean
  onLoadAll: () => void
  /** -b：该专题完整时间线的取数态（loading/loaded/error；未请求过 = undefined）。 */
  eventsPhase?: 'loading' | 'loaded' | 'error'
}) {
  // 传言治理——只有 OSINT/rumor 来源的事件不进主时间线，单独放 Rumor Watch。
  const rumorEvents = useMemo(() => story.events.filter((e) => isRumorOnly(e)), [story.events])
  const mainStory = useMemo(
    () => (rumorEvents.length ? { ...story, events: story.events.filter((e) => !isRumorOnly(e)) } : story),
    [story, rumorEvents.length],
  )

  // ── 预测 ↔ 时间线相辅相成 filter（任务，个股页）─────────────────────────
  // 选中态存预测身份键（date::title，见 PredictionFilterBar.PRED_KEY）而非数组下标：
  // forecast 重生成后键失配自动回落全量，不会把旧选择错挂到别的预测上。
  const stockKind = storyKindOf(story) === 'stock'
  // 时间线默认只展示近 90 天，避免读者一进来面对多年旧闻
  // 显式「全部」可展开完整历史（数据不删，只是默认视图收窄）。
  const [showAllRange, setShowAllRange] = useState(false)
  const cutoff90 = Date.now() - 90 * 86400_000
  const timelineStory = useMemo(() => {
    if (showAllRange) return mainStory
    return { ...mainStory, events: mainStory.events.filter((e) => {
      const t = +new Date(e.date)
      return !Number.isFinite(t) || t >= cutoff90
    }) }
  }, [mainStory, showAllRange, cutoff90])
  const [filterKey, setFilterKey] = useState<string | null>(null)
  useEffect(() => { setFilterKey(null) }, [story.id]) // 切专题（A→B 导航）重置过滤
  const pendingPreds = useMemo(
    () => (story.forecast?.events ?? []).filter((e) => !e.verdict),
    [story.forecast],
  )
  const selectedPred = filterKey
    ? pendingPreds.find((e) => PRED_KEY(e.date, e.title) === filterKey)
    : undefined
  const filterIds = useMemo(
    () => (selectedPred && (selectedPred.evidenceEventIds?.length ?? 0) > 0
      ? new Set(selectedPred.evidenceEventIds)
      : null),
    [selectedPred],
  )
  // 过滤后命中条数（以当前可见时间线计——大库裁剪时依据事件可能不在已加载范围内，
  // 注文里带「当前时间线」披露；加载全部后本计数随 story.events 自动重算）。
  const matchedCount = filterIds ? story.events.filter((e) => filterIds.has(e.id)).length : 0

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">
          故事时间线
        </h2>
        <button
          type="button"
          onClick={() => setShowAllRange((v) => !v)}
          className="min-h-11 rounded-none border border-rule px-2.5 py-1 text-[11px] text-ink2 transition hover:border-ink2 hover:text-ink"
          title={showAllRange ? '收窄到近 90 天' : '展开完整历史'}
        >
          {showAllRange ? '近 90 天' : '全部历史'}
        </button>
        <button
          type="button"
          onClick={() => exportTimelineMd(story)}
          className="rounded-none border border-rule px-2.5 py-1 text-[12px] text-ink2 transition active:scale-95 hover:border-ink2 hover:text-ink"
          title="把完整时间线导出为 Markdown 文件"
        >
          导出
        </button>
        {isAdmin && (
          /* 时间线的管理操作（补全/补图/删除）收进「管理」，与阅读操作分离；
 删除保留 up 色 + window.confirm，不因折叠而降低危险提示。 */
          <details className="w-full">
            <summary className="inline-flex cursor-pointer list-none items-center border border-rule px-2.5 py-1 text-[11px] text-ink2 transition hover:border-ink2 hover:text-ink">
              管理
            </summary>
            <div className="mt-1 flex flex-wrap items-center gap-2 border border-rule bg-paper2/60 p-2">
              <button
                type="button"
                disabled={!aiReady || sweeping}
                onClick={onBackfill}
                className={cn(
                  'rounded-none border px-2.5 py-1 text-[12px] transition active:scale-95',
                  aiReady
                    ? 'border-blue/50 bg-blue/10 text-blue hover:bg-blue/20'
                    : 'cursor-not-allowed border-rule text-ink2',
                )}
                title={aiReady ? '从专题起始日分段检索，由 DeepSeek 补全时间线上缺失的历史事件' : '需要启动 AI 桥接服务器'}
              >
                {backfilling ? '自动补全中...' : '自动补全时间线'}
              </button>
              <button
                type="button"
                onClick={onBackfillImages}
                className="rounded-none border border-brass/50 bg-brass/10 px-2.5 py-1 text-[12px] text-brass-deep transition active:scale-95 hover:bg-brass/20"
                title="对无图旧事件按信源再查询封面图"
              >
                补旧图
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!window.confirm(`删除专题「${story.title}」及其全部事件？`)) return
                  onDeleteStory()
                }}
                className="rounded-none border border-up/40 px-2.5 py-1 text-[12px] text-up transition active:scale-95 hover:bg-up/10"
                title="删除该专题及其全部事件，随后同步到服务器数据文件"
              >
                删除专题
              </button>
            </div>
          </details>
        )}
      </div>
      {isAdmin && editingEvent && (
        <EventEditForm
          key={editingEvent.id}
          event={editingEvent}
          onCancel={onEditEventCancel}
          onSave={onEditEventSave}
        />
      )}
      {stockKind && !MACRO_MODE ? (
        /* 个股页：B 站式时间线节点（子步 2）；专题页保留卡片式 Timeline（无回归面）。
 macro：个股页已整支软下线，BilibiliTimeline 不再挂载（组件与代码保留）。 */
        <>
          {/* 预测 filter 条（任务）：pending 事件预测为 0 时组件内自隐藏（不占位） */}
          {pendingPreds.length > 0 && (
            <PredictionFilterBar
              key={story.id}
              story={story}
              selectedKey={filterKey}
              onSelect={setFilterKey}
            />
          )}
          {/* 过滤态提示行：一行小字 + 点击取消（整行可点， 口径） */}
          {filterIds && selectedPred && (
            <button
              type="button"
              onClick={() => setFilterKey(null)}
              title="点击取消过滤，恢复全量时间线"
              className="mb-2 flex w-full items-center gap-2 rounded-md border border-brass/50 bg-paper2/60 px-2.5 py-1.5 text-left text-[11px] text-ink transition hover:border-brass"
            >
              <span className="min-w-0 truncate">
                已过滤：只看预测「{selectedPred.title}」的依据动态（当前时间线 {matchedCount} 条）
              </span>
              <span className="ml-auto shrink-0 font-semibold text-brass">✕ 取消</span>
            </button>
          )}
          <BilibiliTimeline
            story={mainStory}
            freshIds={freshEventIds}
            activeTags={activeTags}
            onTagClick={onTagClick}
            canDelete={isAdmin}
            onDeleteEvent={onDeleteEvent}
            canEdit={isAdmin}
            onTickerClick={onTickerClick}
            onEditEvent={onEditEvent}
            filterIds={filterIds}
          />
        </>
      ) : (
        <Timeline
          story={timelineStory}
          freshIds={freshEventIds}
          activeTags={activeTags}
          onTagClick={onTagClick}
          onClearTags={onClearTags}
          canDelete={isAdmin}
          onDeleteEvent={onDeleteEvent}
          canEdit={isAdmin}
          onTickerClick={onTickerClick}
          onEditEvent={onEditEvent}
        />
      )}
      <RumorWatch events={rumorEvents} />
      {story.eventsTruncated && !loadedAll && (
        <button
          type="button"
          disabled={loadingAll}
          onClick={() => void onLoadAll()}
          className="mt-3 w-full border border-blue/40 bg-blue/5 py-2 text-center text-[12px] text-blue transition hover:bg-blue/10 disabled:cursor-not-allowed disabled:opacity-60"
          title={story.events.length === 0
            ? `点击加载完整 ${story.eventTotal ?? ''} 条时间线`
            : `当前仅显示最近 ${story.events.length} 条，点击加载完整 ${story.eventTotal ?? ''} 条时间线`}
        >
          {loadingAll ? '加载中…' : `加载全部 ${story.eventTotal ?? ''} 条事件`}
        </button>
      )}
      {/* ★ -b 三态分明（绝不把"未加载"说成"没有事件"）：
 · 未加载（列表形态下 eventsTruncated=true ⇒ 事件不随列表下发）⇒ **加载态 / 失败态**；
 · 真没有（eventTotal === 0，服务端逐 story 下发计数）⇒ 原「证据积累中」占位。
 判据只认服务端下发的 eventsTruncated/eventTotal，不做时间推断。 */}
      {storyKindOf(story) === 'stock' && story.events.length === 0 && story.eventsTruncated && (
        <p role="status" className="mt-4 rounded-none border border-rule bg-paper/70 px-4 py-6 text-center text-[13px] text-ink2">
          {eventsPhase === 'error'
            ? `完整时间线加载失败（共 ${story.eventTotal ?? '若干'} 条）· 点上方按钮重试`
            : `正在加载完整时间线（共 ${story.eventTotal ?? '若干'} 条）…`}
        </p>
      )}
      {storyKindOf(story) === 'stock' && story.events.length === 0 && !story.eventsTruncated && (
        <p className="mt-4 rounded-none border border-rule bg-paper/70 px-4 py-6 text-center text-[13px] text-ink2">
          证据积累中，有新动态会更新。
        </p>
      )}
      {storyKindOf(story) === 'stock' && story.events.length > 0 && story.events.length < 5 && (
        <p className="mt-3 text-[12px] text-ink2">
          目前证据还不多，AI 会持续扫描补全这只股票的时间线。
        </p>
      )}
    </div>
  )
}

/** 相关专题列表（Jaccard 启发式，src/modules/present/lib/relations.ts；只归位不改造算法）。 */
function RelatedStoriesList({ story, related }: { story: Story; related: Story[] }) {
  return (
    <div className="space-y-3">
      {related.map((r) => {
        const shared = sharedTagsOf(story, r)
        const sharedTickers = (r.tickers ?? []).filter((t) => story.tickers?.includes(t))
        return (
          <Link
            key={r.id}
            to={`/story/${r.id}`}
            className="block rounded-none border border-rule bg-paper2/60 p-4 transition hover:border-ink2"
          >
            <div className="font-medium text-ink">{r.title}</div>
            <div className="mt-1.5 flex items-center gap-2.5 text-[11px] text-ink2">
              <UrgencyDots level={r.urgency} />
              <span>{r.eventTotal ?? r.events.length} 条事件</span>
              <CredibilityBadge score={storyCredibility(r)} />
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-ink2">
              关联
              {shared.map((t) => (
                <span key={t} className="rounded bg-paper2 px-1.5 py-0.5 text-ink">#{tagLabel(t)}</span>
              ))}
              {sharedTickers.map((t) => (
                <span key={t} className="rounded bg-paper2 px-1.5 py-0.5 text-brass">{t}</span>
              ))}
              {shared.length === 0 && sharedTickers.length === 0 && (
                <span className="rounded bg-paper2 px-1.5 py-0.5 text-ink2">地缘邻近</span>
              )}
            </div>
          </Link>
        )
      })}
      {related.length === 0 && <p className="text-sm text-ink2">暂无关联故事。</p>}
    </div>
  )
}

/** 大数缩写（亿/万），与 StockMarketPanel 同口径。 */
function fmtBig(v?: number | null) {
  if (v == null || !Number.isFinite(v)) return null
  const abs = Math.abs(v)
  if (abs >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
  if (abs >= 1e4) return `${(v / 1e4).toFixed(1)} 万`
  return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
}

/** 专题事件时间跨度（事件要素行）：**已加载事件**的最小/最大日期，走全站日期单点 `fmtDate`。
 * 无事件时返回 null（要素行只渲「地点」，或整行不渲染）——不臆造日期。
 * ⚠ 口径限制如实写在这里：只读 `story.events`（= 页面当前已加载窗口）。大库裁剪下该窗口是
 * 「最近 N 条」，跨度会被截短；`ensureStoryEvents` 拉全量后自动变准。 */
function eventDateSpan(story: Story): string | null {
  // 全量口径：服务端 firstEventDate/lastEventDate 来自 storyEventsFull
  // 不再用已加载 300 条窗口冒充整个专题；无全量字段时才回退并明确标“已加载”。
  if (story.firstEventDate && story.lastEventDate) {
    return `${fmtDate(story.firstEventDate)} — ${fmtDate(story.lastEventDate)}`
  }
  const ts = story.events.map((e) => +new Date(e.date)).filter((t) => Number.isFinite(t))
  if (!ts.length) return null
  return `${fmtDate(new Date(Math.min(...ts)).toISOString())} — ${fmtDate(new Date(Math.max(...ts)).toISOString())}（已加载）`
}

/** 个股侧栏元信息卡（Metaculus 侧栏首位）：行业/市值/PE 等 + 追踪统计 + 刷新倒计时 + 管理员操作。
 * 市值/PE/52 周高低来自行情快照（StockMarketPanel onSnapshot 回传，同一份 fetch）；
 * entities.metadata 不下发前端，行业用事件聚合标签（与服务端组装个股 tags 同源）。 */
function StockMetaCard({
  story, snapshot, isAdmin, aiReady, sweeping, onSweep,
}: {
  story: Story
  snapshot: StockSnapshot | null
  isAdmin: boolean
  aiReady: boolean
  sweeping: boolean
  onSweep: () => void
}) {
  const rows: { label: string; value: string | null }[] = [
    { label: '行业', value: story.tags.map(tagLabel).join(' · ') || null },
    // 市值按市场标币种（.SS/.SZ→CNY、.HK→HKD、.AX→AUD、裸码→USD）
    { label: '总市值', value: withCurrency(fmtBig(snapshot?.marketCap), story.tickers?.[0]) },
    { label: 'PE TTM', value: snapshot?.pe != null ? snapshot.pe.toFixed(1) : null },
    {
      label: '52周高低',
      value: snapshot?.fiftyTwoWeekHigh != null && snapshot?.fiftyTwoWeekLow != null
        ? `${snapshot.fiftyTwoWeekLow.toLocaleString('en-US', { maximumFractionDigits: 2 })} ~ ${snapshot.fiftyTwoWeekHigh.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
        : null,
    },
    { label: '地点', value: story.location?.place ?? null },
    { label: '追踪事件', value: `${story.eventTotal ?? story.events.length} 条` },
    // 去伪量化：原「平均可信度 78/100」删除——那是信源评分的平均值
    // 与概率/胜率读感冲突。改报**可核对的信源分层**（高 ≥70 / 中 ≥50 / 低 <50），
    // 无信源显「—」；数字直接来自 events.sourceIds × 信源注册表，零推断。
    { label: '信源', value: story.sourceTotal != null ? `${story.sourceTotal} 家（全量）· ${sourceTierSummary(sourceTierCounts(story.events)) ?? '分层暂缺'}（已加载分层）` : sourceTierSummary(sourceTierCounts(story.events)) ?? '—' },
  ].filter((r) => r.value != null)

  return (
    <aside className="rounded-none border border-rule bg-paper2/60 p-4">
      <div className="text-xs font-bold uppercase tracking-widest text-ink2">公司概况</div>
      <dl className="mt-3 space-y-2 text-[13px]">
        {rows.map((r) => (
          <div key={r.label} className="flex justify-between gap-2">
            <dt className="shrink-0 text-ink2">{r.label}</dt>
            <dd className="min-w-0 truncate text-right text-ink" title={r.value ?? ''}>{r.value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-3 border-t border-rule pt-3">
        <RefreshCountdown seconds={story.nextRefreshIn} lastRefreshed={story.lastRefreshed} urgency={story.urgency} />
      </div>
      {isAdmin && (
        <button
          type="button"
          disabled={!aiReady || sweeping}
          onClick={onSweep}
          className={cn(
            'mt-3 w-full rounded-none border px-3 py-2 text-xs font-semibold transition active:scale-[0.98]',
            aiReady
              ? 'border-brass/50 bg-brass/10 text-brass-deep hover:bg-brass/20'
              : 'cursor-not-allowed border-rule text-ink2',
          )}
          title={aiReady ? '检索最新新闻，由 DeepSeek 提取新的时间线事件' : '需要配置 DeepSeek 密钥的 AI 桥接服务器'}
        >
          {sweeping ? '刷新中...' : '刷新'}
        </button>
      )}
      <ReliabilityBreakdown story={story} />
    </aside>
  )
}

/** 个股侧栏自选卡：一个页面一个收藏动作（个股页 = 自选，WatchStar 从标题移入侧栏）。 */
function WatchCard({ tickers }: { tickers: string[] }) {
  return (
    <aside className="rounded-none border border-rule bg-paper2/60 p-4">
      <div className="text-xs font-bold uppercase tracking-widest text-ink2">自选清单</div>
      <div className="mt-2.5 flex items-center gap-2.5">
        <WatchStar tickers={tickers} size="md" />
        <p className="text-[12px] leading-snug text-ink2">加入自选清单，首页「我的」快速查看</p>
      </div>
    </aside>
  )
}

/** 专题页侧栏·相关个股：从本专题事件里提到的股票（事件级 tickers ∪ 专题级 tickers）聚合，
 * 按出现次数排序；点击进入个股页。数据现成（服务端实体证据标注），零新算法。 */
function RelatedTickersCard({ story, stories, onTickerClick }: {
  story: Story
  stories: Story[]
  onTickerClick: (symbol: string) => void
}) {
  const counts = useMemo(() => {
    const m = new Map<string, number>()
    for (const ev of story.events) {
      for (const t of ev.tickers ?? []) m.set(t, (m.get(t) ?? 0) + 1)
    }
    for (const t of story.tickers ?? []) if (!m.has(t)) m.set(t, 0)
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
  }, [story])
  // 公司名：从 kind='stock' 视图标题取（跳过「个股动态」后缀）
  const nameOf = (t: string) => {
    const s = stories.find((x) => storyKindOf(x) === 'stock' && x.tickers?.[0] === t)
    const title = s?.title ?? ''
    return title.replace(/（[^）]*）个股动态$/, '').replace(/个股动态$/, '') || t
  }

  if (!counts.length) return null
  return (
    <aside className="rounded-none border border-rule bg-paper2/60 p-4">
      <h2 className="text-xs font-bold uppercase tracking-widest text-ink2">相关个股</h2>
      <ul className="mt-2.5 space-y-1">
        {counts.map(([t, n]) => (
          <li key={t}>
            <button
              type="button"
              onClick={() => onTickerClick(t)}
              className="flex w-full items-baseline gap-2 rounded-md px-1.5 py-1 text-left transition hover:bg-paper2"
              title={`${nameOf(t)} · 进入个股页`}
            >
              {/* 列表识别类一律 ink2：相关个股/同行 ticker 是中性标识，
 无命中章/强调语义，brass 只留给选中/新/依据/章。ink2 对 paper2 5.97、
 对 paper2/60 6.19（原 brass 4.99 / 5.17），达标且不抢红涨绿跌。 */}
              <span className="shrink-0 font-mono text-[12px] font-bold text-ink2">{t}</span>
              <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{nameOf(t)}</span>
              {n > 0 && <span className="shrink-0 text-[11px] text-ink2">{n} 次</span>}
            </button>
          </li>
        ))}
      </ul>
      {/* 计数口径披露——基于当前显示的事件；加载全部后数字会变。
 ★ -b′：原文写「大库裁剪后为最近 40 条」，而 -b 起列表**一条事件都不带**
 （`eventsTruncated` 语义已改为"本形态未携带事件全集"）⇒ 该句在未加载时是**假陈述**（说"最近
 40 条"而实际 0 条）。按真实状态分两句写。 */}
      <p className="mt-2 border-t border-rule pt-2 text-[11px] leading-snug text-ink2">
        提及次数按当前显示的事件统计
        {story.eventsTruncated
          ? story.events.length === 0
            ? '（完整时间线未加载，加载后重算）'
            : `（按已加载的 ${story.events.length} 条统计，加载全部后重算）`
          : ''}
        。
      </p>
    </aside>
  )
}

/** 专题页侧栏·现货行情卡：SpotBoard 归位（getHref 与市场页同口径——只对站内确实有
 * 商品专题的品种给钻取链接，映射不上的保持不可点）。商品专题页（commodity-SPOT-*）显示，
 * 其他专题页该卡跳过（无品种语义）。
 * 页面品种不在 /api/spot 列表时，卡内显式说明
 * 「本品种现货暂未收录，以下为相关品种」——保留相关品种列表（用户可见行情），
 * 但不假装有本品种报价。治本（现货源补铜）已排期数据管线岗，不属本批。
 * 商品错位修复：补「本品种日频收盘」行——直读 /api/spot/daily 真源
 * （commodity_market spot-daily，与终端商品面板同口径）。有源显示最新收盘/日期/
 * 根数；无源明确写「该品种暂无日频价格源」，替代此前整卡无本品种价格的静默。 */
function SpotCard({ story, stories }: { story: Story; stories: Story[] }) {
  const { items } = useSpot()
  // 页面品种 ref（仅 commodity-SPOT-* 页面）：commodity-SPOT-AU → SPOT-AU
  const pageRef = story.id.startsWith('commodity-SPOT-') ? story.id.slice('commodity-'.length) : null
  const [daily, setDaily] = useState<{ date: string; close: number }[] | null>(null)
  const [dailyLoaded, setDailyLoaded] = useState(false)
  useEffect(() => {
    if (!pageRef) return
    let stop = false
    setDaily(null)
    setDailyLoaded(false)
    fetch(`/api/spot/daily?refs=${encodeURIComponent(pageRef)}`)
      // 服务端 bar 形状 {date, price}（price→close 与 CommodityPane 同口径映射）
      .then(async (r) => { const d = await r.json(); if (!stop) setDaily((d?.daily?.[pageRef]?.bars ?? []).map((b: { date: string; price: number }) => ({ date: b.date, close: b.price })) ?? []) })
      .catch(() => { /* 静默：下方按未加载处理 */ })
      .finally(() => { if (!stop) setDailyLoaded(true) })
    return () => { stop = true }
  }, [pageRef])
  const commodityStoryIds = useMemo(
    () => new Set(stories.map((s) => s.id).filter((id) => id.startsWith('commodity-SPOT-'))),
    [stories],
  )
  const spotHref = (name: string) => {
    const ref = COMMODITY_REF_BY_SPOT_NAME[name]
    if (!ref) return null
    const id = commodityStoryId(ref)
    return commodityStoryIds.has(id) ? `/story/${id}` : null
  }
  // 页面品种名：商品专题标题「铜：…」的冒号前缀（commodity-SPOT-* 页面标题约定）
  const pageCommodity = story.title.split(/[：:]/)[0] ?? ''
  const hasPageCommodity = Boolean(pageCommodity) && items.some((i) => (i.label ?? i.name).includes(pageCommodity))
  const lastBar = daily?.at(-1)
  const prevBar = daily && daily.length > 1 ? daily[daily.length - 2] : null
  const spotFallback = pageRef ? spotItemForRef(items, pageRef) : null
  // 现货兜底行涨跌件：判据同源（精度口径）——展示位（量纲档 + 极小值
  // 升位保底，上限锁死 1 位）→ 展示值 → 方向/箭头/颜色/正负号，与上面的 SpotBoard 及
  // /terminal/commodity 的 CommodityPane 共用 spotChangeDisplay（三面逐字同源）。
  // 此前本行按**原始符号**判方向、按 **0 位**取绝对值（无正负号）⇒ 与 SpotBoard 读数不自洽。
  const spotFallbackChg = spotFallback?.change == null ? null : spotChangeDisplay(spotFallback.change, spotFallback.unit)
  // 现货价格（兜底行的 `/api/spot` 价 + 日频收盘 bar 价）：判据同源（精度口径收口·
  // 价格面）——位数由 `fmtSpotPrice(value, unit)` 一支决定（量纲基准档，见 direction.ts）。
  // 此前本组件价格恒 2 位（`fmtDaily`），与 SpotBoard（恒 0 位）/CommodityPane（量纲档）
  // 三面各一个读数（`铁矿石`：694.22 / 694 / 694）；现三面逐字同源。
  const spotUnit = spotFallback?.unit ?? null
  // 日频收盘涨跌件（同族残留收口）：本行**保留既有 2 位精度**（`fmtDaily`），只把方向判据
  // 从**原始符号**（`lastBar.close > prevBar.close`）改为**展示值**（`toDisplayValue(…, 2)`）——
  // 否则差额四舍五入成 `0.00` 时仍会着红/绿（数字说 0、颜色说涨跌）。展示值为 0 不出该件。
  const dailyDiffDv = prevBar && lastBar ? toDisplayValue(lastBar.close - prevBar.close, 2) : null
  const dailyDiffDir = dailyDiffDv == null ? null : directionOfDisplayValue(dailyDiffDv)
  const fmtDaily = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 2 })
  return (
    <aside className="rounded-none border border-rule bg-paper2/60 p-4">
      <h2 className="text-xs font-bold uppercase tracking-widest text-ink2">现货行情</h2>
      {!hasPageCommodity && pageCommodity && (
        <p className="mt-2 rounded-md border border-rule bg-paper/60 px-2 py-1.5 text-[11px] leading-snug text-ink2">
          「{pageCommodity}」现货报价暂未收录，以下为相关品种。
        </p>
      )}
      <SpotBoard getHref={spotHref} />
      {pageRef && (
        <div className="mt-3 border-t border-rule pt-2">
          <p className="text-[11px] font-bold uppercase tracking-widest text-ink2">本品种日频收盘</p>
          {!dailyLoaded ? (
            <p className="mt-1 text-[11px] text-ink2">加载中…</p>
          ) : !daily?.length ? (
            spotFallback?.price != null ? (
              <p className="mt-1 flex flex-wrap items-baseline gap-x-2 text-[12px] leading-5">
                <span className="font-semibold tabular-nums text-ink">{fmtSpotPrice(spotFallback.price, spotUnit)}</span>
                <span className="text-[11px] text-ink2">{spotFallback.date ?? ''}</span>
                {spotFallbackChg && (
                  <span className={`tabular-nums text-[11px] font-semibold ${DIRECTION_META[spotFallbackChg.direction].color}`}>
                    {spotFallbackChg.text}
                  </span>
                )}
                <span className="text-[11px] text-ink2">现货最新（非日频收盘）</span>
              </p>
            ) : (
              <p className="mt-1 rounded-md border border-rule bg-paper/60 px-2 py-1.5 text-[11px] leading-snug text-ink2">
                该品种暂无日频价格源（spot-daily 未覆盖），现货数据源未收录本品种报价。
              </p>
            )
          ) : (
            <p className="mt-1 flex flex-wrap items-baseline gap-x-2 text-[12px] leading-5">
              <span className="font-semibold tabular-nums text-ink">{fmtSpotPrice(lastBar!.close, spotUnit)}</span>
              <span className="text-[11px] text-ink2">{lastBar!.date}</span>
              {prevBar && dailyDiffDv != null && dailyDiffDv !== 0 && dailyDiffDir != null && (
                <span className={`tabular-nums text-[11px] font-semibold ${DIRECTION_META[dailyDiffDir].color}`}>
                  {DIRECTION_META[dailyDiffDir].arrow} {fmtDaily(Math.abs(lastBar!.close - prevBar.close))}（{((lastBar!.close - prevBar.close) / prevBar.close * 100).toFixed(1)}%）
                </span>
              )}
              <span className="text-[11px] text-ink2">共 {daily!.length} 根 · 与终端商品面板同源</span>
            </p>
          )}
        </div>
      )}
    </aside>
  )
}

/** 专题页“近期主线”（内容判断）：在五段头之下给 3–5 条带 event id
 * 的事件依据，读者能直接点回原文；这是**证据 brief**，不冒充 LLM 判断。 */
function StoryBriefs({ story }: { story: Story }) {
  const briefs = useMemo(
    () => [...story.events]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, 5),
    [story.events],
  )
  if (briefs.length < 2) return null
  return (
    <section data-block="story-briefs" aria-label="近期主线" className="mx-auto mt-5 max-w-3xl">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-1.5">
        <h2 className="font-serif text-[15px] font-bold text-ink">近期主线</h2>
        <span className="font-mono text-[11px] text-ink2">事件依据 · 点击回原文/证据</span>
      </div>
      <ol className="mt-2 divide-y divide-rule/60">
        {briefs.map((ev, i) => (
          <li key={ev.id} className="flex min-w-0 items-center gap-2 py-1 text-[13px] leading-[1.65]">
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{String(i + 1).padStart(2, '0')}</span>
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{fmtDateMD(ev.date)}</span>
            <Link
              to={`/event/${encodeURIComponent(ev.id)}`}
              data-brief-event-id={ev.id}
              className="flex min-h-11 min-w-0 flex-1 items-center text-ink hover:text-blue hover:underline hover:decoration-rule hover:underline-offset-2"
            >
              {ev.title}
            </Link>
            <span className="ml-auto shrink-0 font-mono text-[11px] text-ink2">{ev.sourceIds?.length ?? 0} 源</span>
          </li>
        ))}
      </ol>
      <p className="mt-1 text-[11px] leading-4 text-ink2">只列已加载事件中的最近 5 条；不是 AI 判断，判断见上方五段头。</p>
    </section>
  )
}

/** 专题级信源列表（读者层）：把事件内散落的 sourceIds 汇总成
 * “本专题信源 N 家”，优先给有事件级 URL 的信源外链；没有 URL 的明确标注。
 * 只使用已加载事件，避免为了列表再发一次全量请求。 */
function StorySourceSummary({ story }: { story: Story }) {
  const rows = useMemo(() => {
    const map = new Map<string, { id: string; name: string; n: number; url: string | null; tier: SourceTier | null }>()
    for (const ev of story.events) {
      const linked = (ev as NewsEvent & { sources?: { id?: string; url?: string }[] }).sources
      for (const id of ev.sourceIds ?? []) {
        const source = getSource(id)
        if (!source || id.startsWith('srv-')) continue
        const cur = map.get(id) ?? { id, name: source.name, n: 0, url: null, tier: source.tier ?? null }
        cur.n += 1
        if (!cur.url) cur.url = linked?.find((s) => s?.id === id)?.url ?? null
        map.set(id, cur)
      }
    }
    return [...map.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).slice(0, 10)
  }, [story.events])
  if (!rows.length) return null
  const linkedCount = rows.filter((r) => r.url).length
  return (
    <section data-block="story-sources" aria-label="本专题信源" className="mx-auto mt-5 max-w-3xl border-y border-rule py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-serif text-[15px] font-bold text-ink">本专题信源</h2>
        <span className="font-mono text-[11px] text-ink2">
          {story.sourceTotal ?? rows.length} 家（全量）· 下列 Top {rows.length} 按已加载事件统计 · T0 官方 {rows.filter((r) => r.tier === 'official').length} · T1 媒体 {rows.filter((r) => r.tier === 'wire' || r.tier === 'mainstream' || r.tier === 'state_media').length} · T2 雷达 {rows.filter((r) => r.tier === 'osint' || r.tier === 'rumor').length} · 有链接 {linkedCount}
        </span>
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5 text-[12px] leading-5">
        {rows.map((r) => (
          <li key={r.id} className="flex items-center gap-1.5">
            <span className="font-mono text-[11px] text-ink2">{r.tier === 'official' ? 'T0' : r.tier === 'wire' || r.tier === 'mainstream' || r.tier === 'state_media' ? 'T1' : 'T2'}</span>
            {r.url ? (
              <a href={r.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-6 items-center text-blue hover:underline">
                {r.name} ↗
              </a>
            ) : (
              <span className="text-ink2" title="该信源在本专题已加载事件中没有原文 URL">{r.name}</span>
            )}
            <span className="font-mono text-[11px] tabular-nums text-ink2">{r.n}</span>
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-[11px] leading-4 text-ink2">
        只列 Top 10；无链接是“该事件未收录 URL”，不是“没有来源”。外链均指向原文，不在站内转载全文。
      </p>
    </section>
  )
}

export default function StoryPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const { stories, hydrated, freshEventIds, freshStoryIds, liveStatus, sweepingIds, backfillingIds, sweepStory, ensureStockTopic, togglePin, deleteStory, deleteEvent, updateStory, updateEvent, setStoryForecast, backfillMissingImages, ensureStoryDetail, ensureStoryEvents, storyEventsPhase } = useNews()
  const story = stories.find((s) => s.id === id)
  const latestEventDate = useMemo(() => {
    const ts = (story?.events ?? []).map((e) => +new Date(e.date)).filter((t) => Number.isFinite(t))
    return ts.length ? fmtDate(new Date(Math.max(...ts)).toISOString()) : ''
  }, [story?.events])
  const staleTopic = Boolean(latestEventDate && Date.now() - Date.parse(latestEventDate) > 90 * 86400000)
  // -b：本页要读的两段（analysis 基本面备忘录 / record 事件战绩）
  // 在服务端 `?detail=omit` 形态下不在 /api/state 里 → 进本页时按需补取一次该 story 的详情。
  // defaultDetail='full' 或四段齐全时该调用是 no-op（一个请求都不发）。
  const storyId = story?.id
  useEffect(() => {
    if (storyId) void ensureStoryDetail(storyId)
  }, [storyId, ensureStoryDetail])
  // 股票入口：点击进入/创建个股专题（跑马灯、动态、预测三处共用）。
  // （游客可看个股页只读）：stock-xxx 虚拟 story 本来就在 /api/state 里
  // 直接 navigate，不走 ensureStockTopic（游客 persistNow 401 静默 + sweep 无 token → 内存空壳页）。
  // 仅管理员在 story 缺失时才 ensureStockTopic 建壳；游客缺失时落到规范的「未找到该故事」页（带回程链接）。
  const openTicker = (symbol: string) => {
    const target = stories.find((s) => storyKindOf(s) === 'stock' && s.tickers?.[0] === symbol)
    if (target) {
      navigate(`/story/${target.id}`)
      return
    }
    if (isAdmin) {
      void ensureStockTopic(symbol).then((targetId) => {
        if (targetId) navigate(`/story/${targetId}`)
      })
      return
    }
    navigate(`/story/stock-${symbol.toLowerCase()}`)
  }
  const [activeTags, setActiveTags] = useState<string[]>([])
  const [showTopButton, setShowTopButton] = useState(false)
  const [isFollowed, setIsFollowed] = useState(() => (id ? isFollowedStory(id) : false))
  const [editingStory, setEditingStory] = useState(false)
  const [editingEventId, setEditingEventId] = useState<string | null>(null)
  const [showMobileMap, setShowMobileMap] = useState(false)
  // 桌面地图默认折叠：原高 ~420px 把「后续动向预测」框挤出首屏
  // （断裂点 2），默认收成「展开地图」按钮把预测框拉近首屏；移动端沿用既有折叠按钮。
  const [showDesktopMap, setShowDesktopMap] = useState(false)
  // 行情快照（StockMarketPanel onSnapshot 回传）：个股头部现价/涨跌 + 侧栏元信息卡市值/PE 用
  const [stockSnap, setStockSnap] = useState<StockSnapshot | null>(null)
  // 个股头部涨跌%（`%` 类）的判据同源（精度口径·同族残留）：**保留本处既有
  // 精度 2 位**（不套用现货量纲档，见 「不改 `%` 类涨跌口径」），只把方向判据
  // 从**原始符号**（`changePct >= 0`）改为**展示值**（`toDisplayValue(…, 2)` →
  // `directionOfDisplayValue`）。此前 `changePct = 0`（含四舍五入成 `0.00`）会渲染成
  // **红色 `▲ +0.00%`**（数字说 0、颜色说涨）——与今日已收口的 QuotesBoard / IndexTape /
  // TickerTape 同款病根，本处为最后残留。flat 走 `DIRECTION_META.flat`
  // 中性档（`text-ink2` + `—`），与 IndexTape 的 flat 形态一致（0 不出数字）。
  const snapPctDv = stockSnap?.changePct == null ? null : toDisplayValue(stockSnap.changePct, 2)
  const snapPctDir = snapPctDv == null ? null : directionOfDisplayValue(snapPctDv)
  const { isAdmin } = useAuth()
  const goBack = () => {
    // 有站内上一页就回上一页；直达链接进入（无站内历史）兜底回首页。
    // 不用 replace：保留个股页的 history 记录，浏览器后退栈才自然。
    // location.key='default' 表示直达/首载（无站内导航历史）。不能用 window.history.length>1：
    // 同 tab 此前访问过外部站点时 history 里有站外记录，navigate(-1) 会直接把用户带离本站。
    if (location.key !== 'default') navigate(-1)
    else navigate('/')
  }

  useEffect(() => {
    if (!id || window.location.pathname === `/story/${id}`) return
    window.history.replaceState(window.history.state, '', `/story/${id}${window.location.hash}`)
  }, [id])

  const related = useMemo(
    () => (story ? relatedStoriesOf(story, stories) : []),
    [stories, story],
  )

  // 个股页 = 实体视图：服务端已从 event_entities 查询并填好 story.events，
  // 每条事件带 fromStoryId/fromStoryTitle 标注来源专题。前端不再做全站扫描。

  useEffect(() => {
    const onScroll = () => setShowTopButton(window.scrollY > 520)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  // 从首页「主预测 hero」点入：hash 锚到后续动向预测区块（#forecast）。
  // 预测对象（ForecastEvent）没有指向时间线事件的 id（预测是未来事件、时间线是过去事件），
  // 故退而求其次锚到预测区块本身，而非某个具体事件。
  useEffect(() => {
    if (window.location.hash !== '#forecast') return
    const timer = setTimeout(() => {
      document.getElementById('forecast')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 400)
    return () => clearTimeout(timer)
  }, [story?.id])

  // 大库防线：/api/state 里该专题只带最近 N 条事件。默认不自动拉全量（避免 942 条全量渲染
  // 击穿裁剪防线，专题页是首页列表之外最该守住的长期稳定缺口），改为显式「加载全部」按钮。
  const [loadingAll, setLoadingAll] = useState(false)
  const [loadedAll, setLoadedAll] = useState(false)
  // react-router 切参不重挂组件，A→B 导航时清空快照与「加载全部」标记
  // 防 B 头部短暂（行情失败时永久）显示 A 的现价（loadedAll 重置是 旧债顺手修）。
  // 位置必须在 loadedAll 声明之后（react-hooks 规则：effect 不能访问后声明的绑定）。
  //
  // ★ 全面体检 扩表：**所有按「当前专题」初始化的页面级状态都要在这里复位**。
  // 这些状态原先只在挂载时初始化（`useState(init)`），A→B 不重挂载 ⇒ 它们带着 A 的值留在屏幕上：
  // · editingStory / editingEventId：编辑器开着跳到 B ⇒ 面板显示 A 的字段，保存却写 B（与
  // StoryEditForm 缺 key 是同一事故的两个入口，两处都已修）；
  // · isFollowed：「已关注 A」的状态带到 B，用户点「取消关注」实际调
  // toggleFollowedStory(B) ⇒ **把 B 加进关注**（写错 localStorage，且首页「我的关注」会体现）；
  // · activeTags：A 上设的标签筛选带到 B，而 B 的标签 chips 多半不显示这些标签为选中
  // ⇒ B 的时间线被一个**看不见的筛选**过滤成空，且「清除标签筛选」按钮只在 B 也带这些标签时才出现。
  // 注：TimelineSection 内部另有自己的 `[story.id]` 复位（同款纪律），两处都要保持。
  useEffect(() => {
    setStockSnap(null)
    setLoadedAll(false)
    setEditingStory(false)
    setEditingEventId(null)
    setActiveTags([])
    setIsFollowed(id ? isFollowedStory(id) : false)
  }, [id])
  // per-page title（SEO 单点）：与预渲染产物 `<title>` **同源同串**——`scripts/lib/seo.mjs`
  // 的 `storySeo` 就是 `${story.title} · Blue Line`（站点名带空格 = `SITE_NAME`），
  // 故此处**不截断、不改写** title，否则 SPA 内导航与静态 HTML 的标签会各说一套。
  // 未就绪/无标题回落站名；清理回站名 ⇒ A 专题标题不会残留到 B 专题或非专题页。
  // deps 只取 id/title：store 每 60s 轮询会换 story 对象引用，不应因此重设标题。
  useEffect(() => {
    document.title = story?.title?.trim() ? `${story.title} · Blue Line` : 'Blue Line'
    return () => { document.title = 'Blue Line' }
  }, [story?.id, story?.title])
  // ★ -b：取数走 store 的统一入口 `ensureStoryEvents`（同一取数态 + 同一去重/失败外显语义）
  // 页面只负责"点了按钮 ⇒ 标记本会话已加载"。原实现自带一份 fetch（与 EventsPane 里那份重复）。
  const loadAllEvents = async () => {
    if (!story || loadingAll) return
    setLoadingAll(true)
    try {
      await ensureStoryEvents(story.id, { force: true })
      setLoadedAll(true)
    } finally { setLoadingAll(false) }
  }

  // ★ -b：列表不再下发事件 ⇒ 进入专题/个股页时**自动**补全完整时间线（原口径是"超 40 条才给钮"）。
  // ★★ -b 回归修复：判据从"未加载"（`eventsTruncated && events.length === 0`）
  // 换成 **`storyEventsNeedFetch(story)`** —— 即「**服务端确认的计数增长**：`eventTotal > 本地有效条数`」
  // （判据单一真源在 `newsStore.tsx` 该函数，此处不再各写一份条件）。
  // 病灶：展开过一次后 `applyEventOverrides` 把该 story 归一切成 `eventsTruncated: false`，
  // 旧判据恒假 ⇒ 时间线**停在展开那一刻**（轮询带来的更大 `eventTotal` 只重渲不重取）。
  // 新判据同时覆盖两档：① 一条都没加载（`eventTotal > 0` ⇒ 取）② 已加载但服务端又长了
  // （`eventTotal > 已有条数` ⇒ 重取；store 内按 id 去重 + 在飞去重，且**无增长时一个请求都不发**）。
  // "部分可见"的旧形态仍保留显式按钮——维持 1327-1328 那条"不满屏渲染击穿裁剪防线"的取舍。
  useEffect(() => {
    if (!story) return
    if (storyEventsNeedFetch(story)) void ensureStoryEvents(story.id)
  }, [story?.id, story?.eventsTruncated, story?.events.length, story?.eventTotal, story, ensureStoryEvents])

  if (!story && !hydrated) {
    return (
      <main id="main-content" className="mx-auto max-w-3xl px-4 py-20 text-center text-ink2">
        正在加载专题...
      </main>
    )
  }

  if (!story) {
    return (
      <main id="main-content" className="mx-auto max-w-3xl px-4 py-20 text-center text-ink2">
        未找到该故事。 <Link to="/" className="text-blue underline">返回专题总览</Link>
      </main>
    )
  }

  // ★ 宏观形态：个股页整支软下线（UI/UX 清单）。
  // `story.kind==='stock'`（实体视图）与 `storyKindOf(story)==='stock'`（服务端个股判定）
  // 任一成立即 `<Navigate replace to="/" />`：最终 URL = `/`，后退栈不留个股页。
  // **代码保留**：下方个股分支（StockMarketPanel/TickerTape/个股元信息卡/B 站时间线/
  // 财务表/决策行…）一行未删，回滚 `VITE_PRODUCT_MODE=full` 即整支复活。
  // 位置在所有 hooks 之后、首个 JSX 之前（不破坏 hooks 顺序）。
  if (MACRO_MODE && (story.kind === 'stock' || storyKindOf(story) === 'stock')) {
    return <Navigate to="/" replace />
  }

  const toggleTag = (t: string) =>
    setActiveTags((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]))
  const editingEvent = editingEventId ? story.events.find((ev) => ev.id === editingEventId) : undefined

  return (
    <div data-shell="story" className="mx-auto max-w-7xl px-4 pb-16">
      {/* 返回条保留页内行内按钮，不使用会遮挡品牌的 fixed 浮层。 */}
      {showTopButton && (
        <button
          type="button"
          onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          className="fixed bottom-5 right-5 z-50 inline-flex h-11 w-11 items-center justify-center rounded-full border border-blue/50 bg-paper/90 text-blue shadow-lg backdrop-blur transition hover:bg-blue/15"
          title="回到顶部"
        >
          <ArrowUp className="h-5 w-5" aria-hidden />
        </button>
      )}
      <header className="flex items-center justify-between gap-2 py-2">
        <Link to="/" className="flex min-h-11 shrink-0 items-center gap-1.5" aria-label="Blue Line 专题总览" title="专题总览">
          <img src={logoUrl} alt="Blue Line 标志" className="h-5 w-5" />
          <span className="hidden whitespace-nowrap text-[13px] font-semibold tracking-wide text-ink sm:inline">Blue Line</span>
        </Link>
        <button
          type="button"
          onClick={goBack}
          className="inline-flex min-h-[44px] items-center gap-1 rounded-none border border-rule px-2 py-2 text-xs font-semibold text-ink transition active:scale-95 hover:border-ink2 hover:bg-paper2"
          title="返回上一页"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          返回
        </button>
        <GlobalTools />
      </header>
      {/* 与其他核心页面一致，一级导航紧随品牌和全局操作。 */}
      <TopNav className="-mx-4 mb-3 border-y border-rule px-4 sm:-mx-0 sm:px-0" />

      {/* 详情页唯一主内容地标。页头（logo/返回/搜索/关于/反馈）留在 header，
 正文、章节、相关专题与口径脚注都在 main 内。 */}
      <main id="main-content" tabIndex={-1}>

      {/* ⚠ macro 下本支个股分支由上方 `<Navigate to="/" replace/>` 短路 ⇒ 永不渲染
 （组件代码保留：StockMarketPanel / TickerTape / 决策行 / 财务表 / 个股侧栏元信息卡）。 */}
      {storyKindOf(story) === 'stock' ? (
        story.tickers?.[0] && stockCategoryOf(story.tickers[0]) == null && exchangeOf(story.tickers[0]) === 'us' ? (
          /* ── 美股个股页：终端双面板形态（「美股页面形态对齐终端」）。
 OverviewPane + EventsPane 直接复用，与 /terminal 单股视图同视觉同交互；
 路由仍是 /story/:id（搜索命中等既有链接不变），不新增美股品类。
 分流只收美股裸代码（exchangeOf==='us'，SPOT-* 现货码与
 .T/.PA/.KS 等其他交易所后缀不是美股，不上美股 chrome，保持旧个股页
 既有行为）；核心市场个股（港股/ASX/A股）仍走下方旧个股页形态，专题页形态不动。 ── */
          <StockTerminalView key={story.id} story={story} freshIds={freshEventIds} onPickTicker={openTicker} />
        ) : (
        /* ── 个股页 IBKR 式双栏（子步 1）：主栏 48rem(768) + 侧栏 20rem(320)，居中 ── */
        <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,48rem)_20rem] lg:justify-center">
          <div className="min-w-0">
            {/* 个股头部：ticker/名称/现价涨跌（快照未就绪时省略价格，布局不塌） */}
            <div className="border-b border-rule pb-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded border border-brass/40 bg-brass/10 px-1.5 py-0.5 font-mono text-[12px] font-bold text-brass-deep">
                  {story.tickers?.[0]}
                </span>
                {/* 去伪量化：旧「紧急度 3/5」读感像风险/看涨强度，实为后台刷新频率。
 改为「更新优先级」，保留扫描间隔，tooltip 明确它不代表方向判断。 */}
                <span className="text-xs text-ink2" title={REFRESH_PRIORITY_TITLE}>
                  {refreshPriorityText(story)}
                </span>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => togglePin(story.id)}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-0.5 rounded border px-1.5 py-0.5 text-[11px] transition active:scale-90',
                      story.pinned ? 'border-brass/40 bg-brass/10 font-semibold text-brass-deep' : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
                    )}
                    title={story.pinned ? '取消置顶' : '置顶此专题'}
                  >
                    <Pin className={cn('h-3.5 w-3.5', story.pinned && 'fill-current')} aria-hidden />
                    置顶
                  </button>
                )}
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => setEditingStory((v) => !v)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-none border px-2.5 py-1 text-xs transition active:scale-95',
                      editingStory
                        ? 'border-blue/50 bg-blue/10 font-semibold text-blue'
                        : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
                    )}
                    title="编辑专题标题、标签、股票、图片和地点"
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden />
                    编辑专题
                  </button>
                )}
              </div>
              <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h1 className="text-3xl font-bold tracking-tight text-ink">{story.title}</h1>
                {stockSnap?.price != null && (
                  <span className="tabular-nums text-2xl font-bold text-ink">
                    {stockSnap.price.toLocaleString('en-US', { maximumFractionDigits: 2 })}
                  </span>
                )}
                {snapPctDv != null && snapPctDir != null && (
                  <span className={cn('tabular-nums text-sm font-semibold', DIRECTION_META[snapPctDir].color)}>
                    {DIRECTION_META[snapPctDir].arrow}{snapPctDir === 'flat' ? '' : ` ${snapPctDir === 'up' ? '+' : ''}${snapPctDv.toFixed(2)}%`}
                  </span>
                )}
                {stockSnap && (
                  /* 收盘标签口径（收市待确认）：
 isFinalClose/dailyPending 判「收盘 MM/DD」/「盘中 HH:mm」/「收市待确认 · MM/DD」
 （单一真源 lib/marketAsof.ts）。title 带时区标注（可见文字不变）。 */
                  <span
                    className="text-[11px] text-ink2"
                    title={snapshotAsOfTitle(stockSnap.asof, stockSnap.isFinalClose, stockSnap.dailyPending, story.tickers?.[0]) ?? undefined}
                  >
                    {[snapshotAsOfLabel(stockSnap.asof, stockSnap.isFinalClose, stockSnap.dailyPending), '同花顺数据'].filter(Boolean).join(' · ')}
                  </span>
                )}
              </div>
              <p className="mt-2 max-w-2xl text-ink2">{story.dek}</p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {story.tags.map((t) => (
                  <TagChip key={t} tag={t} active={activeTags.includes(t)} onClick={() => toggleTag(t)} />
                ))}
              </div>
              {activeTags.length > 0 && (
                <button type="button" onClick={() => setActiveTags([])} className="mt-2 text-xs text-ink2 underline hover:text-ink">
                  清除标签筛选
                </button>
              )}
              {isAdmin && editingStory && (
                <StoryEditForm
                  /* key 必须有（修复， 全面）：/story/:id → /story/:id
 是同一组件实例，id 变化**不重挂载**；而 StoryEditForm 的字段状态是
 `useState(story.title)` 式「挂载时初始化一次」（见该组件定义）。
 缺 key 时的后果：在专题 A 上打开编辑器 → 点任一相关专题/个股链接跳到 B →
 面板仍显示 A 的字段，而 onSave 用 `story.id`（此时已是 B）
 ⇒ **把 A 的标题/dek/标签/tickers/urgency 覆盖写入 B 并落库**。
 本文件其余同类子组件都已带 key（EventEditForm/PredictionFilterBar/StockTerminalView/
 StoryCover），StoryEditForm 是唯一漏掉的一处。 */
                  key={story.id}
                  story={story}
                  onCancel={() => setEditingStory(false)}
                  onSave={(patch) => {
                    updateStory(story.id, patch)
                    setEditingStory(false)
                  }}
                />
              )}
            </div>

            {/* 五段式证据头：标题/价格头之后、决策行与时间线之前。
 零 LLM、零新请求——what/why/next/tickers/ledger 全部由本页已下发的
 events/forecast/record 现算（见 components/StoryEvidenceHeader.tsx）。 */}
            <StoryEvidenceHeader story={story} onTickerClick={openTicker} />

            {/* 决策行（trader-first IA， 案；375 主战场）：
 行情头之后、其余块之前——四块五件（定位/预测含反面/催化/战绩），
 收拢原「分析 summary + 战绩行」的默认可见性。 */}
            <DecisionStrip
              story={story}
              onMoreAnalysis={() => document.getElementById('forecast')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            />

            {/* 价格图：行情面板恒渲染历史收盘走势。 */}
            {story.tickers?.[0] && (
              <StockMarketPanel
                symbol={story.tickers[0]}
                onSnapshot={setStockSnap}
              />
            )}

            {/* 时间线（B 站式节点，子步 2 落位） */}
            <section id="timeline" className="mt-6 scroll-mt-20">
              <TimelineSection
                story={story}
                isAdmin={isAdmin}
                aiReady={Boolean(liveStatus?.configured)}
                sweeping={sweepingIds.has(story.id)}
                backfilling={backfillingIds.has(story.id)}
                freshEventIds={freshEventIds}
                activeTags={activeTags}
                onTagClick={toggleTag}
                onClearTags={() => setActiveTags([])}
                onDeleteEvent={(eventId) => deleteEvent(story.id, eventId)}
                onEditEvent={(eventId) => {
                  setEditingEventId(eventId)
                  window.setTimeout(() => document.getElementById('event-edit-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50)
                }}
                editingEvent={editingEvent}
                onEditEventSave={(patch) => {
                  if (!editingEvent) return
                  updateEvent(story.id, editingEvent.id, patch)
                  setEditingEventId(null)
                }}
                onEditEventCancel={() => setEditingEventId(null)}
                onBackfill={() => sweepStory(story.id, { backfill: true })}
                onBackfillImages={() => backfillMissingImages(story.id)}
                onDeleteStory={() => {
                  deleteStory(story.id)
                  navigate('/')
                }}
                onTickerClick={openTicker}
                loadedAll={loadedAll}
                loadingAll={loadingAll}
                onLoadAll={loadAllEvents}
                eventsPhase={storyEventsPhase[story.id]}
              />
            </section>

            {/* 预测/裁决区块（现有组件不动，归位到时间线之后） */}
            <ForecastCard
              story={story}
              isAdmin={isAdmin}
              llmReady={Boolean(liveStatus?.configured)}
              onGenerated={(f) => setStoryForecast(story.id, f)}
              onTickerClick={openTicker}
            />

            {/* 财务数字（5 端）：与终端个股页同一组件（默认收起；
 位置对齐终端——预测区块之后，事实数字不与预测口径混排）。 */}
            {story.tickers?.[0] && <FinancialTable ticker={story.tickers[0]} />}
            <div className="mt-4 lg:hidden">
              <button
                type="button"
                onClick={() => setShowMobileMap((v) => !v)}
                className="flex w-full items-center justify-between rounded-none border border-rule bg-paper2/60 px-4 py-3 text-sm font-semibold text-ink"
                aria-expanded={showMobileMap}
              >
                <span className="inline-flex items-center gap-2">
                  <MapPinned className="h-4 w-4 text-blue" aria-hidden />
                  地图关系
                </span>
                <ChevronDown className={cn('h-4 w-4 text-ink2 transition', showMobileMap && 'rotate-180')} aria-hidden />
              </button>
              {showMobileMap && (
                <div className="mt-3 overflow-hidden rounded-none border border-rule">
                  <WorldMap stories={stories} focusId={story.id} freshIds={freshEventIds} freshStoryIds={freshStoryIds} sweepingIds={sweepingIds} relatedIdsOverride={related.map((r) => r.id)} />
                </div>
              )}
            </div>
          </div>

          {/* 侧栏（Metaculus 次序）：元信息卡 → 相关专题 → 自选 */}
          <aside className="min-w-0 space-y-4 lg:sticky lg:top-6 lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto">
            <StockMetaCard
              story={story}
              snapshot={stockSnap}
              isAdmin={isAdmin}
              aiReady={Boolean(liveStatus?.configured)}
              sweeping={sweepingIds.has(story.id)}
              onSweep={() => sweepStory(story.id)}
            />
            <aside className="rounded-none border border-rule bg-paper2/60 p-4">
              <h2 className="text-xs font-bold uppercase tracking-widest text-ink2">相关专题</h2>
              <div className="mt-3">
                <RelatedStoriesList story={story} related={related} />
              </div>
            </aside>
            {(story.tickers?.length ?? 0) > 0 && <WatchCard tickers={story.tickers!} />}
          </aside>
        </div>
        )
      ) : (
      <>
      {/* ── 专题页媒体式（子步 3）：banner → 锚点 nav → 756/364 双栏 ── */}
      {/* banner 区：标题 + 简介（媒体式，封面图全宽铺底） */}
      <div className="mt-6">
        <div className="flex flex-wrap items-center gap-2">
          {!MACRO_MODE && (
            <span className="text-xs text-ink2" title={REFRESH_PRIORITY_TITLE}>
              {refreshPriorityText(story)}
            </span>
          )}
          <ShareLink title={story.title} url={typeof window !== 'undefined' ? `${window.location.origin}/story/${story.id}` : undefined} />
          <button
            type="button"
            onClick={() => setIsFollowed(toggleFollowedStory(story.id).includes(story.id))}
            className={cn(
              'rounded-none border px-2.5 py-1 text-xs transition active:scale-95',
              isFollowed
                ? 'border-blue/50 bg-blue/10 font-semibold text-blue hover:bg-blue/20'
                : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
            )}
            title={isFollowed ? '取消关注' : '关注后可在首页「我的关注」快速查看'}
          >
            {isFollowed ? '已关注' : '关注专题'}
          </button>
          {isAdmin && (
            /* 阅读操作（分享/关注）与管理操作分层——编辑、置顶收进「管理」，
 危险操作（删除专题）仍留在时间线管理区并保持 up 色。 */
            <details className="relative">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-none border border-rule px-2.5 py-1 text-xs text-ink2 transition hover:border-ink2 hover:text-ink">
                管理
              </summary>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 border border-rule bg-paper2/60 p-2">
                <button
                  type="button"
                  onClick={() => setEditingStory((v) => !v)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-none border px-2.5 py-1 text-xs transition active:scale-95',
                    editingStory
                      ? 'border-blue/50 bg-blue/10 font-semibold text-blue'
                      : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
                  )}
                  title="编辑专题标题、标签、股票、图片和地点"
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden />
                  编辑专题
                </button>
                <button
                  type="button"
                  onClick={() => togglePin(story.id)}
                  className={cn(
                    'inline-flex items-center gap-0.5 rounded-none border px-2 py-1 text-xs transition active:scale-90',
                    story.pinned ? 'border-brass/40 bg-brass/10 font-semibold text-brass-deep' : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
                  )}
                  title={story.pinned ? '取消置顶' : '置顶此专题'}
                >
                  <Pin className={cn('h-3.5 w-3.5', story.pinned && 'fill-current')} aria-hidden />
                  置顶
                </button>
              </div>
            </details>
          )}
        </div>
        {/* h1 只包含专题标题——置顶按钮已移出标题（可访问名称不再被“置顶”污染）。 */}
        <h1 className="mt-2 font-serif text-2xl font-bold tracking-tight text-ink sm:text-3xl">
          {story.title}
        </h1>
        <p data-block="story-updated" className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-4 text-ink2">
          <span>
            最后更新：
            <span className="font-mono tabular-nums text-ink">
              {story.lastRefreshed ? fmtDate(story.lastRefreshed) : '尚未扫描'}
            </span>
          </span>
          {latestEventDate ? (
            <span>
              数据截至：<span className="font-mono tabular-nums text-ink">{latestEventDate}</span>
            </span>
          ) : null}
          {!MACRO_MODE && <span>下次扫描：{Math.max(0, Math.round((story.nextRefreshIn ?? 0) / 60))} 分钟后</span>}
          {staleTopic && <span className="border border-brass/50 px-1 text-brass">停更 · 近 90 天无新事件</span>}
        </p>
        {/* 事件要素行（抄新浪专题体例：「时间：… 地点：…」独立成行，
 进页 3 秒知道「这是哪件事、什么时候、在哪」）。行结构复用下方元信息行的
 label/value 口径（label = ink2、value = ink），不新增样式、不新增色值。
 取值：时间 = 已加载事件窗口（eventDateSpan）；地点 = story.location?.place ——
 与 StockMetaCard 同口径，**无值即不渲染该格**（不发明占位值）。 */}
        <dl data-block="story-meta" className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
          {eventDateSpan(story) && (
            <div className="flex items-center gap-1.5">
              <dt className="text-ink2">时间</dt>
              <dd className="font-mono tabular-nums text-ink">{eventDateSpan(story)}</dd>
            </div>
          )}
          {story.location?.place && (
            <div className="flex items-center gap-1.5">
              <dt className="text-ink2">地点</dt>
              <dd className="text-ink">{story.location.place}</dd>
            </div>
          )}
        </dl>
        <p className="mt-2 max-w-3xl text-[15px] leading-relaxed text-ink2">{story.dek}</p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {story.tags.map((t) => (
            <TagChip key={t} tag={t} active={activeTags.includes(t)} onClick={() => toggleTag(t)} />
          ))}
        </div>
        {activeTags.length > 0 && (
          <button type="button" onClick={() => setActiveTags([])} className="mt-2 text-xs text-ink2 underline hover:text-ink">
            清除标签筛选
          </button>
        )}
        {isAdmin && editingStory && (
          <StoryEditForm
            key={story.id} /* 同上（移动端形态）：缺 key ⇒ A 的编辑内容写进 B */
            story={story}
            onCancel={() => setEditingStory(false)}
            onSave={(patch) => {
              updateStory(story.id, patch)
              setEditingStory(false)
            }}
          />
        )}
        {story.imageUrl && isLikelyImageUrl(story.imageUrl) && (
          <StoryCover key={story.id} imageUrl={story.imageUrl} title={story.title} />
        )}
      </div>

      {/* 五段式证据头：banner（标题/时间/地点/简介/标签）之后、
 锚点 nav 与时间线之前。what/why/next/tickers/ledger 五段各自带
 data-evidence-block，全部由已下发数据现算，不发请求。 */}
      <StoryEvidenceHeader story={story} onTickerClick={openTicker} />

      <StoryBriefs story={story} />

      <StorySourceSummary story={story} />

      {/* 锚点章节 nav（网易「横排章节导航」同构）：桌面 sticky；移动端不 sticky——
 无条件 sticky 会被 z-40 回首页顶栏整条遮死（代码与注释原矛盾，修实） */}
      <nav
        className="-mx-4 mt-4 border-y border-rule bg-paper/95 px-4 py-2 backdrop-blur lg:sticky lg:top-0 lg:z-30 lg:mx-0 lg:px-0"
        aria-label="本页章节"
      >
        <div className="flex items-center gap-1">
          {[
            ['#timeline', '时间线'],
            ['#forecast', '预测'],
            ['#related', '相关'],
          ].map(([href, label]) => (
            <a
              key={href}
              href={href}
              className="rounded-md px-2.5 py-1 text-[13px] text-ink2 transition hover:bg-paper2 hover:text-ink"
            >
              {label}
            </a>
          ))}
        </div>
      </nav>

      {/* 双栏 756/364（网易实测值 47.25rem/22.75rem，居中与 PageShell 协调） */}
      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,47.25rem)_22.75rem] lg:justify-center">
        {/* 主栏：灯带 → 地图折叠 → 时间线 → 预测 */}
        <div className="min-w-0">
          {/* macro：不挂行情灯带 TickerTape（UI/UX 清单 「不渲染 TickerTape」；
 组件与代码保留，回滚 full 即复活）。 */}
          {!MACRO_MODE && story.tickers && story.tickers.length > 0 && (
            <div className="-mx-4 lg:mx-0">
              {/* 双价格口径统一（说明）：专题页灯带展示站内个股 → 收盘口径
 （source='close'，与四栏终端同源同数字），不再与终端收盘价并存两套真相 */}
              <TickerTape
                items={story.tickers.map((t) => ({ symbol: t }))}
                onSymbolClick={openTicker}
                source="close"
              />
            </div>
          )}

          {/* 事件 × 现货图：只对 commodity-SPOT-* 专题挂载；
 非商品专题或无日频数据时组件自身返回 null（整块不渲染）。
 与侧栏「现货行情」不重复：那边是报价表/最新收盘，这里是收盘走势 + 事件日期分布。 */}
          {/* macro：事件×现货收盘价图 = 行情图，撤下（组件与代码保留；商品专题因此只剩时间线） */}
          {!MACRO_MODE && <EventPriceChart story={story} />}

          <div className="mt-5 hidden lg:block">
            {showDesktopMap ? (
              <div className="relative overflow-hidden rounded-none border border-rule">
                <WorldMap stories={stories} focusId={story.id} freshIds={freshEventIds} freshStoryIds={freshStoryIds} sweepingIds={sweepingIds} relatedIdsOverride={related.map((r) => r.id)} />
                <button
                  type="button"
                  onClick={() => setShowDesktopMap(false)}
                  className="absolute right-2 top-2 rounded-none border border-rule bg-paper/90 px-2.5 py-1 text-[11px] text-ink2 backdrop-blur transition hover:border-ink2 hover:text-ink"
                >
                  收起地图
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setShowDesktopMap(true)}
                className="flex w-full items-center justify-between rounded-none border border-rule bg-paper2/60 px-4 py-3 text-sm font-semibold text-ink transition hover:border-ink2"
                aria-expanded={showDesktopMap}
              >
                <span className="inline-flex items-center gap-2">
                  <MapPinned className="h-4 w-4 text-blue" aria-hidden />
                  地图关系
                </span>
                <span className="text-[11px] font-normal text-ink2">展开地图</span>
              </button>
            )}
          </div>

          <section id="timeline" className="mt-8 scroll-mt-20">
            <TimelineSection
              story={story}
              isAdmin={isAdmin}
              aiReady={Boolean(liveStatus?.configured)}
              sweeping={sweepingIds.has(story.id)}
              backfilling={backfillingIds.has(story.id)}
              freshEventIds={freshEventIds}
              activeTags={activeTags}
              onTagClick={toggleTag}
              onClearTags={() => setActiveTags([])}
              onDeleteEvent={(eventId) => deleteEvent(story.id, eventId)}
              onEditEvent={(eventId) => {
                setEditingEventId(eventId)
                window.setTimeout(() => document.getElementById('event-edit-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50)
              }}
              editingEvent={editingEvent}
              onEditEventSave={(patch) => {
                if (!editingEvent) return
                updateEvent(story.id, editingEvent.id, patch)
                setEditingEventId(null)
              }}
              onEditEventCancel={() => setEditingEventId(null)}
              onBackfill={() => sweepStory(story.id, { backfill: true })}
              onBackfillImages={() => backfillMissingImages(story.id)}
              onDeleteStory={() => {
                deleteStory(story.id)
                navigate('/')
              }}
              onTickerClick={openTicker}
              loadedAll={loadedAll}
              loadingAll={loadingAll}
              onLoadAll={loadAllEvents}
              eventsPhase={storyEventsPhase[story.id]}
            />
          </section>

          <ForecastCard
            story={story}
            isAdmin={isAdmin}
            llmReady={Boolean(liveStatus?.configured)}
            onGenerated={(f) => setStoryForecast(story.id, f)}
            onTickerClick={openTicker}
          />
          <div className="mt-4 lg:hidden">
            <button
              type="button"
              onClick={() => setShowMobileMap((v) => !v)}
              className="flex w-full items-center justify-between rounded-none border border-rule bg-paper2/60 px-4 py-3 text-sm font-semibold text-ink"
              aria-expanded={showMobileMap}
            >
              <span className="inline-flex items-center gap-2">
                <MapPinned className="h-4 w-4 text-blue" aria-hidden />
                地图关系
              </span>
              <ChevronDown className={cn('h-4 w-4 text-ink2 transition', showMobileMap && 'rotate-180')} aria-hidden />
            </button>
            {showMobileMap && (
              <div className="mt-3 overflow-hidden rounded-none border border-rule">
                <WorldMap stories={stories} focusId={story.id} freshIds={freshEventIds} freshStoryIds={freshStoryIds} sweepingIds={sweepingIds} relatedIdsOverride={related.map((r) => r.id)} />
              </div>
            )}
          </div>
        </div>

        {/* 侧栏（网易同构）：实时状态 → 相关个股 → 现货行情 → 相关专题 */}
        <aside id="related" className="min-w-0 space-y-4 lg:sticky lg:top-12 lg:max-h-[calc(100vh-3rem)] lg:overflow-y-auto">
          <aside className="rounded-none border border-rule bg-paper2/60 p-4 text-sm">
            <div className="flex items-center justify-between">
              <div className="text-xs font-bold uppercase tracking-widest text-ink2">实时状态</div>
              {isAdmin && (liveStatus?.configured ? (
                <span className="rounded border border-brass/40 bg-brass/10 px-1.5 py-0.5 text-[11px] font-bold text-brass-deep">
                  LIVE AI · {liveStatus.model}
                </span>
              ) : (
                <span className="rounded border border-ink2 px-1.5 py-0.5 text-[11px] font-bold text-ink2" title="启动桥接服务器并配置 DEEPSEEK_API_KEY 以启用真实扫描">
                  AI 离线
                </span>
              ))}
            </div>
            <dl className="mt-3 space-y-2 text-[13px]">
              <div className="flex justify-between"><dt className="text-ink2">已追踪事件</dt><dd className="text-ink">{story.eventTotal ?? story.events.length} 条</dd></div>
              {/* 去伪量化：原「平均可信度 N/100」删除，改报信源分层家数（见 lib/storyEvidence）。 */}
              <div className="flex justify-between" title="去重后的入库信源家数，按信源评分分档：高 ≥70 / 中 ≥50 / 低 <50">
                <dt className="text-ink2">信源</dt>
                <dd className="text-ink">{story.sourceTotal != null ? `${story.sourceTotal} 家（全量）` : sourceTierSummary(sourceTierCounts(story.events)) ?? '—'}</dd>
              </div>
              <div className="flex justify-between"><dt className="text-ink2">上次 AI 扫描</dt><dd className="text-ink">{new Date(story.lastRefreshed).toLocaleTimeString('zh-CN')}</dd></div>
            </dl>
            <div className="mt-3 border-t border-rule pt-3">
              <RefreshCountdown seconds={story.nextRefreshIn} lastRefreshed={story.lastRefreshed} urgency={story.urgency} />
            </div>
            {isAdmin && (
              <button
                type="button"
                disabled={!liveStatus?.configured || sweepingIds.has(story.id)}
                onClick={() => sweepStory(story.id)}
                className={cn(
                  'mt-3 w-full rounded-none border px-3 py-2 text-xs font-semibold transition active:scale-[0.98]',
                  liveStatus?.configured
                    ? 'border-brass/50 bg-brass/10 text-brass-deep hover:bg-brass/20'
                    : 'cursor-not-allowed border-rule text-ink2',
                )}
                title={liveStatus?.configured ? '检索最新新闻，由 DeepSeek 提取新的时间线事件' : '需要配置 DeepSeek 密钥的 AI 桥接服务器'}
              >
                {sweepingIds.has(story.id) && !backfillingIds.has(story.id) ? '刷新中...' : '刷新'}
              </button>
            )}
            <ReliabilityBreakdown story={story} />
          </aside>
          {/* macro：相关个股侧栏（ticker chips + 个股入口）与现货卡 SpotBoard 均不渲染
 （UI/UX 清单）；组件与代码保留，回滚 full 即复活。 */}
          {!MACRO_MODE && <RelatedTickersCard story={story} stories={stories} onTickerClick={openTicker} />}
          {!MACRO_MODE && story.id.startsWith('commodity-SPOT-') && <SpotCard story={story} stories={stories} />}
          <aside className="rounded-none border border-rule bg-paper2/60 p-4">
            <h2 className="text-xs font-bold uppercase tracking-widest text-ink2">相关专题</h2>
            <div className="mt-3">
              <RelatedStoriesList story={story} related={related} />
            </div>
          </aside>
        </aside>
      </div>

      {/* 口径注脚：**结构与样式原样复用** `NewsRiver.tsx:256` 的
 `data-block="chart-provenance"` 块（rule 上边框 + font-mono 11px + ink2 + tabular-nums），
 只补专题页该有的三段：更新频率 / 事件计数口径 / 数据来源。
 第三批已把「图表统计块的来源·口径·单位必须在 DOM 文本内」立为硬要求（DS-P3），
 本块是那条硬要求在专题页的落点——**不许改成只有 title/aria 的悬浮提示**。 */}
      <footer data-block="chart-provenance" className="mt-6 border-t border-rule pt-2 font-mono text-[11px] leading-5 tabular-nums text-ink2">
        数据来源：站内事件账本（<span data-block="source-note">/api/story/{story.id}/events 全量 {story.eventTotal ?? story.events.length} 条</span>）；
        事件计数口径：一条事件一条账目，按 story_events 关联去重后计数（检索覆盖决定下限，≠ 全网真实发生次数）；
        更新频率：有新事件且预测超 24h 时刷新（AI 扫描间隔由更新优先级 {story.urgency}/5 决定，不代表看涨/看跌）；
        信源数=入库信源计数。地点/时间为已收录事件的锚点，非事件全集的统计口径。非投资建议。
      </footer>
      </>
      )}
      </main>

      <SiteFooter />
    </div>
  )
}
