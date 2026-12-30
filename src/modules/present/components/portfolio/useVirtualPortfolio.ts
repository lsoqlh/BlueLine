/**
 * 虚拟盘数据挂载（旁路规则：组件内 fetch，不进 newsStore）。
 * - 真实端点：GET /api/portfolio/virtual?market=hk|cn|ax（游客可读， /；
 * 默认 hk = 后向兼容现状）。失败/404 → data=null → bar 整条不渲染、面板诚实空态
 * （IndexTape 先例：不静默假数据）。
 * - market 参数化（扩市场）：调用方按需要传市场；默认 'hk'——顶部 bar（恒 hk）不传，
 * 面板传当前 tab 市场（整视图重取，不做跨市场混合；URL ?market= 持久分享）。
 * - mock 开关点：URL 带 `?mock=full|sparse|1`（CDP 实测钩子；生产无此参即纯真实端点）；
 * mock 按市场解析（mockFor：hk full/sparse，cn/ax sparse 形态）。 */
import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import type { PfMarket, PortfolioState } from './types'
import { mockFor } from './mock'

export interface PortfolioLoad {
  data: PortfolioState | null
  loading: boolean
  /** true = 当前展示的是 mock 演示数据（仅 ?mock=* 显式开启） */
  mock: boolean
}

/** 同市场 in-flight 请求共享（UG-06 排查）：StrictMode 开发期双挂载会
 * 立刻 abort 首请求，Network 面板留下 ERR_ABORTED 噪音（9 个 terminal 系页面）；
 * 且 bar 与面板同页各自 fetch 同一 market 时会打两次端点。共享「进行中」的 promise 后
 * 第二次挂载/第二个消费者复用同一条请求——只共享在途、不缓存结果，每次挂载仍取新数据。 */
const inflight = new Map<PfMarket, Promise<PortfolioState | null>>()

function fetchPortfolio(market: PfMarket): Promise<PortfolioState | null> {
  const hit = inflight.get(market)
  if (hit) return hit
  const p = fetch(`/api/portfolio/virtual?market=${market}`, { headers: { Accept: 'application/json' } })
    .then((r) => (r.ok ? r.json().catch(() => null) : null))
    .catch(() => null)
    .finally(() => { inflight.delete(market) }) as Promise<PortfolioState | null>
  inflight.set(market, p)
  return p
}

export function useVirtualPortfolio(market: PfMarket = 'hk'): PortfolioLoad {
  const [sp] = useSearchParams()
  const mockKey = sp.get('mock')
  const forceMock = mockKey === 'full' || mockKey === 'sparse' || mockKey === '1'
  const [s, setS] = useState<PortfolioLoad>({ data: null, loading: true, mock: false })

  useEffect(() => {
    let alive = true
    if (forceMock) {
      setS({ data: mockFor(market, mockKey === 'sparse' ? 'sparse' : 'full'), loading: false, mock: true })
      return () => { alive = false }
    }
    setS((p) => ({ ...p, loading: true }))
    void fetchPortfolio(market).then((d) => {
      if (alive) setS({ data: d, loading: false, mock: false })
    })
    return () => { alive = false }
  }, [market, forceMock, mockKey])

  return s
}
