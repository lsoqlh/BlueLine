import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import PageShell from '@/modules/present/components/PageShell'
import WatchlistPanel from '@/modules/present/components/WatchlistPanel'
import SpotBoard from '@/modules/present/components/SpotBoard'
import QuotesBoard from '@/modules/present/components/QuotesBoard'
import { COMMODITY_QUOTES } from '@/data/quotes'
import { useNews } from '@/modules/present/store/newsStore'
import { useFollows } from '@/modules/present/lib/useFollows'
import { useAuth } from '@/modules/present/hooks/useAuth'
import {
  fetchReminders,
  fetchWeeklyDigest,
  type ReminderItem,
  type WeeklyDigest,
} from '@/modules/present/lib/api'
import AccountModal from '@/modules/present/components/AccountModal'

/** 我的：个人中心聚合——
 * 专题 follows / 个股 watchlists / 行情 quoteWatchlist。
 * 数据模型统一（一个「关注对象」type = topic/stock/quote）留作后续，本页先聚合展示。 */
export default function WatchlistPage() {
  const { stories, hydrated } = useNews()
  const followedIds = useFollows()
  const { account } = useAuth()
  const accountHash = account?.hash ?? ''
  const [showAccount, setShowAccount] = useState(false)
  const [accountVersion, setAccountVersion] = useState(0)
  const [reminders, setReminders] = useState<{ loading: boolean; error: string; items: ReminderItem[] }>({
    loading: false,
    error: '',
    items: [],
  })
  const [digest, setDigest] = useState<WeeklyDigest | null>(null)
  const [digestError, setDigestError] = useState('')

  const followedStories = stories.filter((s) => followedIds.has(s.id))

  // 到期提醒：登录后读服务端（follows ∪ 自选个股 推导出的 story 集合）。
  useEffect(() => {
    if (!accountHash) {
      setReminders({ loading: false, error: '', items: [] })
      return
    }
    let cancelled = false
    setReminders((prev) => ({ ...prev, loading: true, error: '' }))
    fetchReminders()
      .then((out) => {
        if (cancelled) return
        setReminders({ loading: false, error: '', items: out.items })
      })
      .catch((err) => {
        if (cancelled) return
        setReminders({ loading: false, error: err instanceof Error ? err.message : '到期提醒读取失败', items: [] })
      })
    return () => { cancelled = true }
  }, [accountHash, accountVersion])

  // 本周回顾：登录且有关注专题/自选个股时读账号口径（follows ∪ watchlist）
  // 没有可收敛的 story 集合时退回全站口径（避免"开了周报却一片 0"）。
  useEffect(() => {
    let cancelled = false
    setDigestError('')
    const load = async () => {
      try {
        let out: WeeklyDigest | null = null
        if (accountHash) {
          out = await fetchWeeklyDigest(accountHash)
          if (!out.storyCount) out = await fetchWeeklyDigest()
        } else {
          out = await fetchWeeklyDigest()
        }
        if (!cancelled) setDigest(out)
      } catch (err) {
        if (!cancelled) setDigestError(err instanceof Error ? err.message : '周报读取失败')
      }
    }
    void load()
    return () => { cancelled = true }
  }, [accountHash, accountVersion])

  return (
    <PageShell title="我的" sub="账本 · 专题 · 个股 · 行情">
      {showAccount && (
        <AccountModal onClose={() => {
          setShowAccount(false)
          setAccountVersion((v) => v + 1)
        }} />
      )}
      <div className="mx-auto max-w-4xl space-y-6">
        {/* ① 关注的专题（follows，localStorage） */}
        <section className="border border-rule bg-paper2/30 p-4">
          <h2 className="mb-2 flex items-center gap-2 border-b border-rule pb-1.5 font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">
            关注的专题
            <span className="font-normal text-ink2">{followedStories.length}</span>
          </h2>
          {followedStories.length ? (
            <div className="divide-y divide-rule/70">
              {followedStories.map((s) => (
                <Link key={s.id} to={`/story/${s.id}`} className="flex items-center gap-2 py-2 transition hover:bg-paper2/40">
                  <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{s.title}</span>
                  <span className="shrink-0 text-[11px] text-ink2">{s.eventTotal ?? s.events.length} 事件</span>
                </Link>
              ))}
            </div>
          ) : (
            /* ★ -b′ Q4：原文「关注专题功能将在专题列表上线后开放。」是**假陈述**——
 follows 早已在线（专题页 `StoryPage.tsx:1695` 就有「关注专题 / 已关注」按钮，本页 `useFollows`
 读的正是它）。这里的真相是**空集**（用户还没关注过任何专题）⇒ 说清"怎么让它非空"；
 **不要写成加载态**（它不是未加载，是**已确认为空**）。 */
            <p className="py-3 text-center text-[12px] text-ink2">还没有关注的专题 —— 在专题页点「关注专题」，该专题就会出现在这里。</p>
          )}
        </section>

        {/* ①′ 到期提醒（留存闭环 MVP）：只读服务端 /api/reminders；不落库、不发真实邮件 */}
        <section className="border border-rule bg-paper2/30 p-4">
          <h2 className="mb-2 flex items-center gap-2 border-b border-rule pb-1.5 font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">
            到期提醒
            <span className="font-normal text-ink2">未来 7 天 · 站内</span>
          </h2>
          <p className="mb-2 text-[11px] leading-4 text-ink2">
            邮件通道未配置：以下为站内提醒，服务端只写 dry-run 日志，不会发送真实邮件。
          </p>
          {!account ? (
            <p className="py-3 text-center text-[12px] text-ink2">登录后查看你关注的到期预测。</p>
          ) : reminders.loading ? (
            <p className="py-3 text-center text-[12px] text-ink2">正在读取到期预测…</p>
          ) : reminders.error ? (
            <p className="py-3 text-center text-[12px] text-ink2">{reminders.error}</p>
          ) : reminders.items.length ? (
            <div className="divide-y divide-rule/70">
              {reminders.items.map((item) => (
                <Link
                  key={`${item.storyId}-${item.date}-${item.forecastTitle}`}
                  to={`/story/${item.storyId}`}
                  className="block py-2 transition hover:bg-paper2/40"
                >
                  <div className="flex items-baseline gap-2">
                    <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{item.title}</span>
                    <span className="shrink-0 text-[11px] text-brass">{item.daysLeft} 天</span>
                  </div>
                  <div className="mt-0.5 truncate text-[12px] text-ink2">预测：{item.forecastTitle}</div>
                  <div className="mt-0.5 text-[11px] text-ink2">
                    {item.date} 到期 · 到期回来看裁决 →
                  </div>
                </Link>
              ))}
            </div>
          ) : (
            <p className="py-3 text-center text-[12px] text-ink2">未来 7 天无到期预测</p>
          )}
        </section>

        {/* ①″ 本周回顾（留存闭环 MVP）：最近 7 天全站账本摘要 */}
        <section className="border border-rule bg-paper2/30 p-4">
          <h2 className="mb-2 flex items-center gap-2 border-b border-rule pb-1.5 font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">
            本周回顾
            <span className="font-normal text-ink2">
              最近 7 天{digest?.scope === 'account' && digest.storyCount ? ' · 你关注的专题' : ''}
            </span>
          </h2>
          {digestError ? (
            <p className="py-3 text-center text-[12px] text-ink2">{digestError}</p>
          ) : !digest ? (
            <p className="py-3 text-center text-[12px] text-ink2">正在汇总本周账本…</p>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="border border-rule/70 bg-paper/60 px-2 py-2">
                  <div className="text-lg font-bold text-ink">{digest.newEvents}</div>
                  <div className="text-[11px] text-ink2">新增事件</div>
                </div>
                <div className="border border-rule/70 bg-paper/60 px-2 py-2">
                  <div className="text-lg font-bold text-ink">{digest.graded.total}</div>
                  <div className="text-[11px] text-ink2">已裁决预测</div>
                </div>
                <div className="border border-rule/70 bg-paper/60 px-2 py-2">
                  <div className="text-lg font-bold text-ink">{digest.pending}</div>
                  <div className="text-[11px] text-ink2">待验证</div>
                </div>
              </div>
              <p className="text-[11px] text-ink2">
                已裁决：hit {digest.graded.hit} · miss {digest.graded.miss} · partial {digest.graded.partial}
              </p>
              <div>
                <div className="mb-1 text-[11px] font-semibold text-ink2">Top 5 专题</div>
                {digest.topStories.length ? (
                  <ol className="divide-y divide-rule/60">
                    {digest.topStories.map((s) => (
                      <li key={s.storyId} className="flex items-center gap-2 py-1.5">
                        <Link to={`/story/${s.storyId}`} className="min-w-0 flex-1 truncate text-[12px] text-ink hover:text-blue">
                          {s.title}
                        </Link>
                        <span className="shrink-0 text-[11px] text-ink2">{s.eventCount} 条事件</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="text-[12px] text-ink2">最近 7 天没有新增专题事件。</p>
                )}
              </div>
            </div>
          )}
        </section>

        {/* ② 个股自选（watchlists，多清单 + 晨报） */}
        <section className="border border-rule bg-paper2/30 p-4">
          <WatchlistPanel stories={stories} hydrated={hydrated} onRequireAccount={() => setShowAccount(true)} />
        </section>

        {/* ③ 行情收藏（只看 ★ 收藏的品种，不再与市场页全量重复） */}
        <section className="border border-rule bg-paper2/30 p-4">
          <h2 className="mb-2 flex items-center gap-2 border-b border-rule pb-1.5 font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">
            收藏的期货
            <span className="font-normal text-ink2">★ 只看收藏</span>
          </h2>
          <QuotesBoard items={COMMODITY_QUOTES} onlyWatched />
        </section>
        <section className="border border-rule bg-paper2/30 p-4">
          <h2 className="mb-2 flex items-center gap-2 border-b border-rule pb-1.5 font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">
            收藏的现货
            <span className="font-normal text-ink2">★ 只看收藏</span>
          </h2>
          <SpotBoard onlyWatched />
        </section>
      </div>
    </PageShell>
  )
}
