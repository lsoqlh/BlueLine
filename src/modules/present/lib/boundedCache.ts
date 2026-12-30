/** 小型 LRU：容量在每次写入时执行，不依赖同一 key 再次访问。受保护项绝不淘汰。 */
export class BoundedCache<K, V> {
  private map = new Map<K, V>()
  private limit: number
  private canEvict?: (key: K, value: V) => boolean
  private onEvict?: (key: K, value: V) => void

  constructor(
    limit: number,
    options: {
      canEvict?: (key: K, value: V) => boolean
      onEvict?: (key: K, value: V) => void
    } = {},
  ) {
    this.limit = Math.max(1, Math.floor(limit))
    this.canEvict = options.canEvict
    this.onEvict = options.onEvict
  }

  get size(): number {
    return this.map.size
  }

  has(key: K): boolean {
    return this.map.has(key)
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined
    const value = this.map.get(key) as V
    this.map.delete(key)
    this.map.set(key, value)
    return value
  }

  set(key: K, value: V): this {
    this.map.delete(key)
    this.map.set(key, value)
    this.evictToLimit()
    return this
  }

  delete(key: K): boolean {
    return this.map.delete(key)
  }

  /** 脏项解除保护后可主动恢复容量；仍有未保存项时继续保留。 */
  trim(): void {
    this.evictToLimit()
  }

  clear(): void {
    this.map.clear()
  }

  keys(): IterableIterator<K> {
    return this.map.keys()
  }

  values(): IterableIterator<V> {
    return this.map.values()
  }

  entries(): IterableIterator<[K, V]> {
    return this.map.entries()
  }

  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entries()
  }

  forEach(callback: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown): void {
    this.map.forEach((value, key) => callback.call(thisArg, value, key, this.map))
  }

  readonly [Symbol.toStringTag] = 'Map'

  private evictToLimit(): void {
    if (this.map.size <= this.limit) return
    for (const [key, value] of this.map) {
      if (this.map.size <= this.limit) break
      if (this.canEvict && !this.canEvict(key, value)) continue
      this.map.delete(key)
      this.onEvict?.(key, value)
    }
  }
}

/** 仅 dirty 时写；连续变更合并成一次 trailing write，空轮询不会触碰存储。
 * 可选有限指数退避：失败后无需等待下一次变更也能恢复；达到上限后停住并保留 dirty，
 * 后续真实变更或显式 flush（例如 pagehide）仍可再试，不会形成失败死循环。 */
export function createDebouncedDirtyWriter(
  write: () => void,
  debounceMs: number,
  options: { maxRetries?: number; retryBaseMs?: number; retryMaxMs?: number } = {},
) {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 0))
  const retryBaseMs = Math.max(0, options.retryBaseMs ?? 1000)
  const retryMaxMs = Math.max(0, options.retryMaxMs ?? 30_000)
  let dirty = false
  let failedAttempts = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  const flush = (): boolean => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!dirty) return false
    dirty = false
    try {
      write()
      failedAttempts = 0
      return true
    } catch {
      dirty = true
      if (failedAttempts < maxRetries) {
        const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** failedAttempts)
        failedAttempts += 1
        timer = setTimeout(() => {
          timer = null
          flush()
        }, delay)
      }
      return false
    }
  }

  return {
    markDirty() {
      dirty = true
      failedAttempts = 0
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        flush()
      }, debounceMs)
    },
    flush,
    isDirty: () => dirty,
  }
}
