import { useMemo, useRef, useState } from 'react'
import { useNews } from '@/modules/present/store/newsStore'
import { isDuplicateTitle } from '@/data/mockData'
import { storyKindOf } from '../../../../../server/modules/process/stock-topics.mjs'
import { adminHeaders } from '@/modules/present/lib/api'
import type { OpsData } from './useOpsData'
import { fmtBytes, fmtTime } from './fmt'
import { AdminButton, DangerZone, SectionCard, StatCard, TypedConfirm } from './ui'

/** 数据：内容库存 + 下载备份 + 恢复备份（危险区，键入确认 + 备份摘要）+ 数据维护（合并重复专题，自 CollectionTab 迁入）。 */
export default function DataTab({ data }: { data: OpsData }) {
  const { stories, mergeDuplicateStories } = useNews()
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [mergeMsg, setMergeMsg] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<{ stories: number; events: number; sources: number; savedAt: string | null } | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  // 重复专题检测：列出标题高相似的对（个股页按 ticker 标识，不参与标题判重）。
  // 供危险区展示「将合并哪些专题」；实际保留哪个由 mergeDuplicateStories 内部裁决。
  const dupPairs = useMemo(() => {
    const pairs: [string, string][] = []
    const topicStories = stories.filter((s) => storyKindOf(s) !== 'stock')
    for (let i = 0; i < topicStories.length; i++) {
      for (let j = i + 1; j < topicStories.length; j++) {
        if (isDuplicateTitle(topicStories[i].title, [topicStories[j].title])) {
          pairs.push([topicStories[i].title, topicStories[j].title])
        }
      }
    }
    return pairs
  }, [stories])
  const dupCount = dupPairs.length

  // 选择文件后解析备份，显示「含多少专题/事件/信源 + 导出时间」摘要——键入确认前先看清选的是不是旧备份。
  const pickFile = async (f: File | null) => {
    setFile(f)
    setPreview(null)
    if (!f) return
    try {
      const parsed = JSON.parse(await f.text())
      if (Array.isArray(parsed?.stories)) {
        setPreview({
          stories: parsed.stories.length,
          events: parsed.stories.reduce((n: number, s: { events?: unknown[] }) => n + (Array.isArray(s.events) ? s.events.length : 0), 0),
          sources: Array.isArray(parsed.sources) ? parsed.sources.length : 0,
          savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : null,
        })
      } else {
        setPreview({ stories: 0, events: 0, sources: 0, savedAt: null })
      }
    } catch {
      setPreview(null)
      setMsg('该文件不是有效 JSON，无法预览备份内容')
    }
  }

  const downloadBackup = async () => {
    setBusy(true)
    try {
      const res = await fetch('/api/admin/backup', { headers: adminHeaders() })
      if (!res.ok) throw new Error('备份下载失败')
      const blob = await res.blob()
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `blueline-backup-${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      URL.revokeObjectURL(a.href)
      setMsg('备份已下载')
    } catch (err) {
      setMsg(String((err as Error).message ?? err))
    } finally {
      setBusy(false)
    }
  }

  const restoreBackup = async () => {
    if (!file) return
    setBusy(true)
    setMsg('正在恢复备份…（若后台任务在运行，会等当前轮跑完，最多约 1 分钟）')
    try {
      const parsed = JSON.parse(await file.text())
      if (!Array.isArray(parsed?.stories) || !Array.isArray(parsed?.sources)) {
        throw new Error('备份格式不正确：缺少 stories 或 sources')
      }
      const res = await fetch('/api/admin/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders() },
        body: JSON.stringify({ ...parsed, confirm: 'RESTORE' }),
      })
      const out = await res.json()
      if (!res.ok) throw new Error(out.error ?? '恢复失败')
      setMsg(`恢复完成：${out.stats?.stories ?? 0} 个专题，页面即将刷新`)
      setFile(null)
      setPreview(null)
      if (fileInputRef.current) fileInputRef.current.value = ''
      setTimeout(() => window.location.reload(), 800)
    } catch (err) {
      setMsg(String((err as Error).message ?? err))
    } finally {
      setBusy(false)
    }
  }

  // 清空全部预测（推倒重来 Phase 1）：服务端先全量备份，再删 forecast_events 表 +
  // 清 stories/entities 的 forecast 列。成功后整页 reload，避免旧 forecast 经
  // mergeStatePayload 回传「复活」。
  const resetForecasts = async () => {
    setBusy(true)
    setMsg('正在清空全部预测…（服务端会先做全量备份）')
    try {
      const res = await fetch('/api/admin/reset-forecasts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders() },
        body: JSON.stringify({ confirm: 'RESET-FORECASTS' }),
      })
      const out = await res.json().catch(() => null)
      if (!res.ok) throw new Error(out?.error ?? '清空失败')
      setMsg(`已清空 ${out?.removedForecastEvents ?? 0} 条预测记录，备份：${out?.backup ?? '已生成'}。页面即将刷新`)
      setTimeout(() => window.location.reload(), 800)
    } catch (err) {
      setMsg(String((err as Error).message ?? err))
    } finally {
      setBusy(false)
    }
  }

  const s = data.stats
  return (
    <div className="space-y-3">
      <SectionCard title="内容库存" right={<span className="text-[11px] text-ink2">保存于 {fmtTime(s.savedAt)}</span>}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <StatCard label="专题" value={s.stories} />
          <StatCard label="事件" value={`${s.events}（重大 ${s.majorEvents}）`} />
          <StatCard label="图片覆盖" value={`${s.imageEvents}/${s.events} · ${s.imageCoveragePct}%`} />
          <StatCard label="提及股票" value={s.tickers} />
          <StatCard label="个股页" value={s.stockStories ?? 0} />
          <StatCard label="信源" value={s.sources} />
          <StatCard label="数据大小" value={fmtBytes(s.bytes)} />
          <StatCard label="模型" value={data.live.model} />
        </div>
      </SectionCard>

      <SectionCard title="备份">
        <div className="flex flex-wrap items-center gap-2">
          <AdminButton level="neutral" disabled={busy} onClick={() => void downloadBackup()}>下载备份</AdminButton>
          <span className="text-xs text-ink2">下载完整 JSON 备份（专题 + 动态 + 信源）。</span>
        </div>
      </SectionCard>

      <DangerZone
        title="恢复备份（覆盖现有数据）"
        description="用该 JSON 备份覆盖当前专题、动态和信源数据。服务器会先自动生成 data.json.bak 兜底，但这一步不可逆，请确认备份无误。"
      >
        <div className="space-y-3">
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => void pickFile(e.currentTarget.files?.[0] ?? null)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <AdminButton level="neutral" disabled={busy} onClick={() => fileInputRef.current?.click()}>选择备份文件</AdminButton>
            <span className="text-xs text-ink2">{file ? `已选：${file.name}（${fmtBytes(file.size)}）` : '尚未选择文件'}</span>
          </div>
          {preview && (
            <div className="border border-brass/40 bg-brass/5 p-2 text-xs text-ink2">
              此备份含 <span className="font-semibold text-ink">{preview.stories}</span> 专题 · <span className="font-semibold text-ink">{preview.events}</span> 事件 · <span className="font-semibold text-ink">{preview.sources}</span> 信源
              {preview.savedAt ? ` · 导出时间 ${fmtTime(preview.savedAt)}` : ''}
              {preview.stories === 0 && <span className="text-up">（缺少 stories，无法恢复）</span>}
            </div>
          )}
          <TypedConfirm
            keyword="RESTORE"
            label="输入确认词以启用恢复"
            confirmLabel="确认恢复"
            onConfirm={() => void restoreBackup()}
            disabled={!file || !preview || preview.stories === 0 || busy}
          />
        </div>
      </DangerZone>

      <DangerZone
        title="清空全部预测"
        description="删除全部 AI 预测（forecast_events 表 + 各专题/个股的预测 JSON），清空前自动生成全量备份。清空后需在「任务与采集」tab 重新「回填全部动态」+「批量预测」重建预测系统。不可逆，请确认。"
      >
        <TypedConfirm
          keyword="RESET-FORECASTS"
          label="输入确认词以启用清空"
          confirmLabel="确认清空全部预测"
          onConfirm={() => void resetForecasts()}
          disabled={busy}
        />
      </DangerZone>

      {dupCount > 0 && (
        <DangerZone
          title={`合并重复专题（${dupCount} 组）`}
          description="以下标题高度相似的专题将被两两合并（保留事件更多/已置顶的一个，事件去重合并、标签/股票取并集）。这是删除数据的不可逆操作，请先看清清单。"
        >
          <div className="max-h-48 space-y-1 overflow-y-auto border border-rule bg-paper p-2">
            {dupPairs.map(([a, b], i) => (
              <div key={i} className="flex items-center gap-2 border-b border-rule/50 pb-1 text-xs last:border-b-0 last:pb-0">
                <span className="min-w-0 flex-1 truncate text-ink" title={a}>{a}</span>
                <span className="shrink-0 text-ink2">≈</span>
                <span className="min-w-0 flex-1 truncate text-ink" title={b}>{b}</span>
              </div>
            ))}
          </div>
          <div className="mt-3">
            <TypedConfirm
              keyword="MERGE"
              label="输入确认词以启用合并"
              confirmLabel="确认合并"
              level="high"
              onConfirm={() => {
                const n = mergeDuplicateStories()
                setMergeMsg(n > 0 ? `已合并 ${n} 组` : '无可合并项')
                setTimeout(() => setMergeMsg(''), 4000)
              }}
            />
            {mergeMsg && <div className="mt-2 text-xs text-ink2">{mergeMsg}</div>}
          </div>
        </DangerZone>
      )}

      {msg && <div className="text-xs text-ink2">{msg}</div>}
    </div>
  )
}
