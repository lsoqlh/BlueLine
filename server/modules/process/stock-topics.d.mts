export interface StockTopicInfo {
  name: string
  nameEn: string
  place: string
  lat: number
  lon: number
  tags: string[]
  ipo: string
}

export const STOCK_TOPICS: Record<string, StockTopicInfo>

export function storyKindOf(story: { kind?: string; id?: string; marketPrimary?: boolean; tickers?: string[] }): 'stock' | 'topic'

export function makeStockTopicStory(ticker: string, info: StockTopicInfo, id: string): Record<string, unknown>

export function marketSuffixOfTicker(ticker: string): string | null

/** 是否核心市场 ticker（默认 .ss/.sz/.ax/.hk；BLUE_LINE_CORE_MARKETS 可覆盖）。 */
export function isCoreMarketTicker(ticker: string): boolean
