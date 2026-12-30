import { useEffect, useRef } from 'react'

/**
 * 订阅 V2 SSE 状态更新流：
 * - 模块级共享一条 EventSource：第一个订阅者建立连接，最后一个退订关闭
 * （ref-counted）——多页面组件同时挂载/快速切换页面时 Network 面板只应
 * 看到一条 /api/v2/stream 连接；
 * - react-router 切路由时旧页先卸载、新页后挂载，中间存在零订阅者瞬间——
 * 最后一个退订后留 CLOSE_GRACE_MS 宽限再关：宽限内有新订阅者（切页场景）
 * 复用同一连接，宽限满（真正离开 V2 页面组）才关闭；
 * - 每个 hook 实例注册一个稳定的 trampoline 闭包进模块级 Set，trampoline
 * 经 ref 转发到调用方最新 listener（组件每次渲染新建内联箭头函数也只在
 * ref 层更新，不重注册、不重建连接、无陈旧闭包）；
 * - 收到 state.updated 后逐个通知订阅者；单个页面函数异常只吞该回调，
 * 不影响其他订阅者与流连接；
 * - 多标签页共享连接是浏览器天然隔离（每标签页各一条），不做跨标签方案。
 * 调用方（V2Page/V2ForecastPage/V2MarketsPage/V2TerminalFull 等）签名不变。
 *
 * ── 失败兜底──────────────────────────────────────────────
 * 背景（架构单实测）：EventSource 握手收到非 200 会**永久失败且不自动重连**（探针
 * readyState=2 CLOSED、14s 内仅 1 次请求）；而 v2 页的 `isV2Page` 让 newsStore 跳过
 * hydrate 与 60s 只读轮询 → 刷新只剩 SSE 一条路，**第 51 个并发订阅者起页面静默停更
 * 直到手动刷新**（同域 HTTP/1.1 常驻连接限 6 条）。兜底（**只在本文件内**，不动
 * `isV2Page`、不动 `/api/progress` 那条流）：
 * · 连接进入 CLOSED → 启动**模块级共享轮询**（POLL_MS=60s，落在 60–90s 档）：每个
 * tick 调一遍订阅者（= 各 v2 页既有的 refetch 回调），并顺带重试建立 SSE
 * （失败时 sharedSource 已置空 → 重新连；服务端恢复即 onopen → 自动停轮询回 SSE）；
 * · error 但 readyState 仍 CONNECTING（网络抖动，浏览器自愈中）→ 先给 OPEN_GRACE_MS
 * 宽限，宽限满仍未 OPEN 才启兜底（覆盖「一直重连中」的静默停更形态）；
 * · 最后一个订阅者退订 → 关连接**并停轮询**（不留无主的 setInterval 空转请求）。
 * 红线：本文件的定时器/状态只服务 `/api/v2/stream` 这一条流。`/api/progress` 的
 * EventSource 在 newsStore.runSweepStory 内独立创建、独立 onmessage（`phase:'result'`
 * 帧由那里的 settleResult 消费）——与本文件零交集，本文件的 dispatch 只通知 V2 页注册进
 * `listeners` 的回调，不可能吞掉 progress 帧。 */
const listeners = new Set<() => void>()
let sharedSource: EventSource | null = null
let closeTimer: ReturnType<typeof setTimeout> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let openGraceTimer: ReturnType<typeof setTimeout> | null = null
const CLOSE_GRACE_MS = 5_000
/** 兜底轮询间隔（60–90s 档；v2 页没有 newsStore 那条 60s 只读轮询） */
const POLL_MS = 60_000
/** error 后宽限：仍没 OPEN 就启兜底（防「浏览器一直 CONNECTING 重连」的静默停更） */
const OPEN_GRACE_MS = 15_000

/** 逐个通知订阅者；单个页面函数异常只吞该回调（与 state.updated 分派同语义）。 */
function dispatch(): void {
  for (const fn of [...listeners]) {
    try {
      fn()
    } catch {
      /* 页面函数异常不应影响流连接 */
    }
  }
}

function startPolling(): void {
  if (pollTimer || listeners.size === 0) return
  pollTimer = setInterval(() => {
    dispatch()
    // 顺带重试真连接（失败时 sharedSource 已置空）：成功即 onopen → stopPolling 回 SSE
    if (!sharedSource) ensureSource()
  }, POLL_MS)
  dispatch() // 立刻补一发：不让页面干等到下一个 tick（失败不在推送边界上时尤其重要）
}

function stopPolling(): void {
  if (!pollTimer) return
  clearInterval(pollTimer)
  pollTimer = null
}

function clearOpenGrace(): void {
  if (!openGraceTimer) return
  clearTimeout(openGraceTimer)
  openGraceTimer = null
}

/** 连接判死（CLOSED）：置空共享连接 + 起轮询兜底（旧连接 error 迟到者由 sharedSource 同一性守卫挡掉）。 */
function markClosed(es: EventSource): void {
  if (sharedSource !== es) return
  sharedSource = null
  clearOpenGrace()
  try {
    es.close() // CLOSED 上 close 幂等
  } catch {
    /* 无所谓 */
  }
  startPolling()
}

function ensureSource(): EventSource {
  if (closeTimer) {
    clearTimeout(closeTimer)
    closeTimer = null
  }
  if (sharedSource) return sharedSource
  const es = new EventSource('/api/v2/stream')
  es.addEventListener('state.updated', () => dispatch())
  es.addEventListener('open', () => {
    if (sharedSource !== es) return
    clearOpenGrace()
    stopPolling() // 回到 SSE：轮询退场
  })
  es.addEventListener('error', () => {
    if (sharedSource !== es) return
    if (es.readyState === EventSource.CLOSED) {
      markClosed(es)
      return
    }
    // CONNECTING：浏览器自愈中——宽限后仍未 OPEN 才判死（防无限重连期的静默停更）
    if (!openGraceTimer) {
      openGraceTimer = setTimeout(() => {
        openGraceTimer = null
        if (sharedSource === es && es.readyState !== EventSource.OPEN) markClosed(es)
      }, OPEN_GRACE_MS)
    }
  })
  sharedSource = es
  return es
}

function releaseSource(): void {
  if (closeTimer) clearTimeout(closeTimer)
  closeTimer = setTimeout(() => {
    closeTimer = null
    if (listeners.size > 0) return // 宽限期内又有人订阅（切页场景）：连接与轮询都留着
    sharedSource?.close()
    sharedSource = null
    clearOpenGrace()
    stopPolling() // 无订阅者的轮询 = 空转请求，必须停
  }, CLOSE_GRACE_MS)
}

export function useV2Stream(listener: () => void) {
  // 经 ref 保持最新：内联箭头每次渲染变化只更新 ref，不触发订阅重建
  const listenerRef = useRef(listener)
  useEffect(() => {
    listenerRef.current = listener
  }, [listener])

  useEffect(() => {
    const trampoline = () => {
      try {
        listenerRef.current()
      } catch {
        /* 单页回调异常不冒泡到分发循环 */
      }
    }
    listeners.add(trampoline)
    ensureSource()
    return () => {
      listeners.delete(trampoline)
      if (listeners.size === 0) releaseSource()
    }
  }, [])
}
