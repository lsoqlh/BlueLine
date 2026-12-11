/**
 * 折叠态记忆。
 *
 * 判据：单块、无跨块联动、无需跨刷新记忆 → `<details>`；需 localStorage 记忆
 * 或与外部状态联动 → 受控 state。**唯一例外**：`analysis`（AI 分析全文）与 `profile`
 * （深档）用受控 state + 记忆（解释型内容、会反复回看）；其余块每次回默认态
 * （防陈旧展开态撑开首屏）。
 *
 * 记忆键：`blueline:ia-open:v1` → `{"analysis":1,"profile":1}`（单键 JSON + 版本后缀，
 * 与 `blueline:stock-close-cache:v2` 同款）；读取失败按全收起。 */
import { useCallback, useState } from 'react'

export type IaBlockKey = 'analysis' | 'profile'

const KEY = 'blueline:ia-open:v1'
const BLOCK_KEYS: IaBlockKey[] = ['analysis', 'profile']

/** 读取记忆（失败/缺失 → 空对象 = 全收起）。 */
export function readIaOpen(): Partial<Record<IaBlockKey, boolean>> {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const out: Partial<Record<IaBlockKey, boolean>> = {}
    for (const k of BLOCK_KEYS) {
      if (parsed[k] === 1 || parsed[k] === true) out[k] = true
    }
    return out
  } catch {
    return {} // 读取失败按全收起
  }
}

/** 写回单块状态（保留另一块；写失败静默——隐私模式下降级为「无记忆」）。 */
export function writeIaOpen(k: IaBlockKey, open: boolean): void {
  try {
    const cur = readIaOpen()
    const next: Record<string, number> = {}
    for (const key of BLOCK_KEYS) {
      const v = key === k ? open : cur[key] === true
      if (v) next[key] = 1
    }
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    /* 隐私模式：记忆不可用，本会话内仍按内存态 */
  }
}

/** 受控折叠态 + 记忆（首访全收起；每次切换即写回单键 JSON）。 */
export function useIaOpen(k: IaBlockKey): [boolean, (v: boolean) => void] {
  const [open, setOpen] = useState(() => readIaOpen()[k] === true)
  const set = useCallback((v: boolean) => {
    setOpen(v)
    writeIaOpen(k, v)
  }, [k])
  return [open, set]
}
