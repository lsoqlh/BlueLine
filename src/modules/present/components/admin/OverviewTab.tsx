import type { OpsData } from './useOpsData'
import { fmtMoney, fmtPct, fmtRunway, fmtTime, fmtTokens, countryName, deviceName } from './fmt'
import { Bar, KpiTile, SectionCard } from './ui'

/** 总览：健康第一屏（KPI 四件套 + 自动任务状态 + 预算保护线）+ 用户反馈 + 折叠详情。 */
export default function OverviewTab({ data }: { data: OpsData }) {
  const cost = data.live.cost
  const budget = cost?.budget
  const balance = cost?.balanceCny ?? cost?.balanceUsd
  const estimatedDaily = cost?.estimatedDailyCny ?? cost?.estimatedDailyUsd
  const runwayDays = cost?.remainingDays

  // 跑道按剩余天数分级着色：<1 天转红（告急）、<7 天黄铜（预警）、否则墨绿（健康）。
  const runwayAccent = runwayDays == null ? undefined : runwayDays < 1 ? 'up' : runwayDays < 7 ? 'brass' : 'down'

  // 预算门卡两行 x/cap（带 mini 进度条，越接近上限越红）+ 跑道保护线一行
  // （mediastack 行已随退订删除）。
  const gates = [
    { label: 'LLM 调用', value: budget?.llmCallsToday ?? 0, cap: budget?.autoDailyLlmCallCap ?? 0 },
    { label: '变量成本', value: budget?.variableCostCnyToday ?? 0, cap: budget?.autoDailyVariableCnyCap ?? 0, money: true },
  ]

  return (
    <div className="space-y-3">
      {/* 第一屏：KPI 四件套 */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <KpiTile
          label="当前余额"
          value={fmtMoney(balance)}
          sub={cost?.configured ? '已配置价格' : '待配置价格'}
          accent="blue"
        />
        <KpiTile label="剩余跑道" value={fmtRunway(runwayDays)} accent={runwayAccent} />
        <KpiTile label="预计日成本" value={fmtMoney(estimatedDaily)} />
        <KpiTile label="今日变量消耗" value={fmtMoney(cost?.today.totalVariableCostCny)} sub={`LLM ${fmtMoney(cost?.today.llmCostCny)}`} />
      </div>

      {/* 自动任务状态条 + 预算门卡 */}
      <div className="grid gap-2 md:grid-cols-2">
        <SectionCard
          title="服务器自动任务"
          right={
            <span className={`border px-1.5 py-0.5 text-[11px] font-bold ${data.live.serverCron.enabled ? 'border-down/40 text-down' : 'border-rule text-ink2'}`}>
              {data.live.serverCron.enabled ? '已启用' : '已关闭'}
            </span>
          }
        >
          <div className="space-y-1 text-xs text-ink2">
            <div>上次运行：{fmtTime(data.cron.lastRunAt)} · {data.cron.lastReason ?? '无'}</div>
            <div>上次发现：{fmtTime(data.cron.lastDiscoverAt ?? data.cron.lastBootstrapAt)}</div>
            <div>扫描上限：每轮 {data.live.serverCron.maxSweeps} 个专题 · 当前 {data.live.serverCron.busy ? '运行中' : '空闲'}</div>
            {data.cron.lastSkipped && <div>最近跳过：{fmtTime(data.cron.lastSkippedAt)} · {data.cron.lastSkipped}</div>}
            {data.cron.lastError && <div className="text-up">最近错误：{fmtTime(data.cron.lastErrorAt)} · {data.cron.lastError}</div>}
          </div>
        </SectionCard>

        <SectionCard title="预算保护线">
          <div className="space-y-2">
            {gates.map((g) => (
              <div key={g.label}>
                <div className="flex items-center justify-between text-xs text-ink2">
                  <span>{g.label}</span>
                  <span className="tabular-nums">{g.money ? fmtMoney(g.value) : `${g.value} / ${g.cap}`}</span>
                </div>
                <div className="mt-0.5"><Bar value={g.value} cap={g.cap} /></div>
              </div>
            ))}
            <div className="flex items-center justify-between text-xs text-ink2">
              <span>跑道保护线</span>
              <span className="tabular-nums">≥ {budget?.autoMinRunwayDays ?? 0} 天</span>
            </div>
          </div>
        </SectionCard>
      </div>

      {/* 用户反馈：常驻卡（单人运营者的用户之声，不折叠、不降级） */}
      <SectionCard title="用户反馈" right={<span className="text-[11px] text-ink2">{data.feedback?.total ?? 0} 条</span>}>
        {(data.feedback?.recent ?? []).length ? (
          <div className="space-y-2">
            {data.feedback?.recent.slice(0, 5).map((fb) => (
              <div key={fb.id} className="border border-rule bg-paper2/40 p-2">
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink2">
                  <span>{fmtTime(fb.createdAt)}</span>
                  {fb.contact && <span className="text-blue">{fb.contact}</span>}
                  {fb.page && <span className="max-w-full truncate" title={fb.page}>{fb.page}</span>}
                </div>
                <div className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-ink">{fb.message}</div>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-ink2">暂无反馈。</div>
        )}
      </SectionCard>

      {/* 折叠详情 */}
      <details className="group border border-rule bg-paper2/30">
        <summary className="cursor-pointer select-none px-3 py-2 text-xs font-semibold text-ink2 transition hover:text-ink">
          详情：用量明细 · 成本构成 · 访客与受访页面
        </summary>
        <div className="space-y-3 border-t border-rule p-3">
          <SectionCard title="API 用量诊断">
            <div className="space-y-1 text-xs text-ink2">
              <div>LLM：今日 {cost?.usageDiagnostics?.llm.calls ?? 0} 次 · 平均 {fmtMoney(cost?.usageDiagnostics?.llm.avgCostCnyPerCall)}/次 · 剩余 {cost?.usageDiagnostics?.llm.capRemaining ?? '无限'} 次 · 成本余量 {fmtMoney(cost?.usageDiagnostics?.llm.variableBudgetRemainingCny)}</div>
              <div>DeepSeek：平均 {fmtMoney(cost?.usageDiagnostics?.deepseek.avgCostCnyPerCall)}/次 · 缓存命中率 {fmtPct(cost?.usageDiagnostics?.deepseek.cacheHitRate)} · 缓存 {fmtTokens(cost?.usageDiagnostics?.deepseek.cacheHitTokens)} hit / {fmtTokens(cost?.usageDiagnostics?.deepseek.cacheMissTokens)} miss</div>
              <div>豆包：{cost?.usageDiagnostics?.doubao.enabled ? `已启用 ${cost?.usageDiagnostics?.doubao.model}` : '未启用'} · 平均 {fmtMoney(cost?.usageDiagnostics?.doubao.avgCostCnyPerCall)}/次</div>
              <div>模型：{data.live.model}{data.live.fallback ? ` · 兜底 ${data.live.fallback}` : ''} · 保存时间 {fmtTime(data.stats.savedAt)}</div>
            </div>
          </SectionCard>

          <SectionCard title="成本构成">
            <div className="space-y-1 text-xs text-ink2">
              <div>固定日成本：{fmtMoney(cost?.fixedDailyCny)} · 变量日化速率 {fmtMoney(cost?.estimatedVariableDailyCny)}</div>
              <div>固定项：服务器 ¥{cost?.serverMonthlyCny ?? 56}/月 · 域名 ¥{cost?.domainYearlyCny ?? 18}/年</div>
              <div>余额来源：DeepSeek {fmtMoney(cost?.balanceSources?.deepseekCny)} · Ark {fmtMoney(cost?.balanceSources?.arkManualCny)} · 手动 {fmtMoney(cost?.balanceSources?.manualCny)}</div>
              <div>DeepSeek：{cost?.usage.deepseek.calls ?? 0} 次 · {fmtTokens(cost?.usage.deepseek.inputTokens)} in / {fmtTokens(cost?.usage.deepseek.outputTokens)} out</div>
              <div>豆包：{cost?.usage.doubao.calls ?? 0} 次 · {fmtTokens(cost?.usage.doubao.inputTokens)} in / {fmtTokens(cost?.usage.doubao.outputTokens)} out</div>
            </div>
          </SectionCard>

          <SectionCard title="访客">
            <div className="space-y-1 text-xs text-ink2">
              <div>今日：{data.analytics?.today?.visitors ?? 0} 位访客 · {data.analytics?.today?.pageviews ?? 0} 次浏览 · 在线 {data.analytics?.onlineNow ?? 0}</div>
              <div>设备：{(data.analytics?.devices ?? []).length ? data.analytics?.devices?.map((d) => `${deviceName(d.device)} ${d.visitors}`).join(' · ') : '暂无'}</div>
              <div>地域：{(data.analytics?.countries ?? []).slice(0, 6).map((c) => `${countryName(c.country)} ${c.visitors} 访客·${c.pageviews} 浏览`).join(' · ') || '暂无'}</div>
            </div>
          </SectionCard>

          <SectionCard title="热门受访页面">
            <div className="grid gap-1 sm:grid-cols-2">
              {(data.analytics?.topPages ?? []).length ? (
                (data.analytics?.topPages ?? []).slice(0, 10).map((p) => (
                  <div key={p.path} className="flex items-center justify-between gap-3 border border-rule bg-paper2/40 px-2 py-1">
                    <span className="truncate text-xs text-ink" title={p.path}>{p.path}</span>
                    <span className="shrink-0 tabular-nums text-xs text-ink2">{p.pageviews} / {p.visitors}</span>
                  </div>
                ))
              ) : (
                <div className="text-xs text-ink2">暂无访问数据</div>
              )}
            </div>
          </SectionCard>
        </div>
      </details>
    </div>
  )
}
