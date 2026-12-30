import { stockStoryIdOfTicker } from './stateView.ts'
import type { Story } from '@/types/news'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import type { Watchlist } from './watchlists'

import { getStoredAccountHash, fetchAccountSettings, saveAccountFollows } from './api.ts'

// 缓存键只使用账号摘要前缀，不在登出后保留完整的登录令牌。
const key = (owner: string) => 'blueline.followedStories.' + (owner.slice(0, 24) || 'guest')
const notify = () => window.dispatchEvent(new CustomEvent('blueline:follows-changed'))
type Edit = { id: string; follow: boolean }
type Snapshot = { ids: string[]; edits: Edit[] }
function read(owner: string): Snapshot {
  try {
    const data = JSON.parse(localStorage.getItem(key(owner)) ?? 'null')
    if (Array.isArray(data?.ids) && Array.isArray(data.edits)) return data
  } catch { /* 私密模式 */ }
  return { ids: [], edits: [] }
}
function write(owner: string, data: Snapshot) {
  try { localStorage.setItem(key(owner), JSON.stringify(data)) } catch { return }
  notify()
}
function apply(ids: string[], edits: Edit[]) {
  const next = new Set(ids)
  for (const { id, follow } of edits) {
    if (follow) next.add(id)
    else next.delete(id)
  }
  return [...next]
}
export function loadFollows(): string[] {
  const { ids, edits } = read(getStoredAccountHash())
  return apply(ids, edits)
}

let timer: ReturnType<typeof setTimeout> | undefined
let active: AbortController | undefined
export function cancelFollowSync() {
  clearTimeout(timer)
  active?.abort()
  active = undefined
  notify()
}

// 只重放实际点击产生的逐项变更。首次登录、换设备或离线重连不会用空缓存覆盖服务器。
export async function syncFollows() {
  const owner = getStoredAccountHash()
  if (!owner) return
  active?.abort()
  const controller = new AbortController()
  active = controller
  const current = () => !controller.signal.aborted && owner === getStoredAccountHash()
  try {
    for (let retry = 0; retry < 2; retry++) {
      const remote = await fetchAccountSettings(owner, controller.signal)
      if (!current() || remote.accountHash !== owner || !Array.isArray(remote.follows)) return
      const state = read(owner)
      if (!state.edits.length) {
        write(owner, { ids: remote.follows, edits: [] })
        return
      }
      // 同账号多标签页并发时，以服务器版本为条件写入；冲突后重新读取再合并。
      if (remote.updatedAt === undefined) return
      const saved = await saveAccountFollows(owner, apply(remote.follows, state.edits), remote.updatedAt, controller.signal)
      if (!current()) return
      if (!saved) continue
      if (saved.accountHash !== owner || !Array.isArray(saved.follows)) return
      const after = read(owner)
      const pending = after.edits.filter((edit) => !state.edits.some((e) => e.id === edit.id && e.follow === edit.follow))
      write(owner, { ids: saved.follows, edits: pending })
      return
    }
  } catch { /* 未确认的逐项编辑保留到下次联网或重新登录 */ }
}

// 旧版缓存没有所有者。仅在用户明确确认后导入，绝不覆盖远端已有关注。
export function importGuestFollows(): boolean {
  const owner = getStoredAccountHash()
  if (!owner) return false
  const guest = read('')
  const candidates = new Set(apply(guest.ids, guest.edits))
  try {
    const old = JSON.parse(localStorage.getItem('blueline.followedStories') ?? '[]')
    if (Array.isArray(old)) for (const id of old) if (typeof id === 'string' && id) candidates.add(id)
  } catch { /* 旧缓存格式不正确 */ }
  if (!candidates.size || !window.confirm('确认将本机的游客和旧版关注添加到当前账号？共享设备的旧关注可能属于其他人。')) return false
  const state = read(owner)
  const have = new Set(apply(state.ids, state.edits))
  const additions = [...candidates].filter(id => !have.has(id) && !state.edits.some(e => e.id === id))
  if (!additions.length) return false
  write(owner, { ids: state.ids, edits: [...state.edits, ...additions.map(id => ({ id, follow: true }))] })
  void syncFollows()
  return true
}

export function toggleFollowedStory(id: string): string[] {
  const owner = getStoredAccountHash()
  const { ids, edits } = read(owner)
  const next = [...edits.filter((edit) => edit.id !== id), { id, follow: !apply(ids, edits).includes(id) }]
  const result = apply(ids, next)
  write(owner, owner ? { ids, edits: next } : { ids: result, edits: [] })
  if (owner) {
    clearTimeout(timer)
    timer = setTimeout(() => { if (getStoredAccountHash() === owner) void syncFollows() }, 800)
  }
  return result
}

export const stockStoryIdOf = stockStoryIdOfTicker

/**
 * 读时并入：follows 的「关注专题」∪ watchlists 自选个股 → 统一的「我的关注」id 集合。
 * 个股收藏已迁入自选清单、不再进 follows，但「我的关注」「预测复盘」仍要看到自选个股的
 * 预测（信息收集效率不倒退），故读时把自选 ticker 反查成个股专题 id 并入。
 * 只读不写：不写回 follows，也不碰 story 状态——绝不进 storySignature 回传循环。 */
export function followedStoryIdsWithWatchlists(stories: Story[], follows: string[], watchlists: Watchlist[]): Set<string> {
  const ids = new Set(follows.filter((id) => !id.startsWith('stock-')))
  const byTicker = new Map<string, string>()
  for (const s of stories) {
    if (storyKindOf(s) === 'stock' && s.tickers?.[0]) byTicker.set(s.tickers[0].toUpperCase(), s.id)
  }
  for (const l of watchlists) {
    for (const t of l.tickers) {
      const key = t.toUpperCase()
      ids.add(byTicker.get(key) ?? stockStoryIdOf(t))
    }
  }
  return ids
}
