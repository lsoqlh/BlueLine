import { type QuoteItem } from '@/modules/present/components/QuotesBoard'

/** 行情带：大宗商品期货主力连续。国内黑色系/新能源走新浪期货（nf_ 前缀，免费无 key），
 * 国际品种走 Yahoo（GC=F 等）。国内期货排前面——目标用户是中文期货散户/产业链，
 * 焦煤/碳酸锂/铁矿是最关心的品种，不应被折叠藏到"展开全部"里。 */
export const COMMODITY_QUOTES: QuoteItem[] = [
  // 国内期货（新浪免费 API）：Yahoo 无这些品种代码，走 hq.sinajs.cn
  { symbol: 'nf_JM0', label: '焦煤' },
  { symbol: 'nf_J0', label: '焦炭' },
  { symbol: 'nf_I0', label: '铁矿石' },
  { symbol: 'nf_RB0', label: '螺纹钢' },
  { symbol: 'nf_LC0', label: '碳酸锂' },
  { symbol: 'nf_SI0', label: '工业硅' },
  // 锌改走沪锌连续（SHFE，新浪 nf_ 前缀）：Yahoo 的 ZNC=F 是 已退市的死合约（僵尸价 2530），
  // 且 LME 锌在 Yahoo 已无挂牌（COMEX 亦无锌期货），沪锌是仍可拿到的实时锌价。
  { symbol: 'nf_ZN0', label: '锌' },
  // 国际期货（Yahoo，COMEX 金属 + 能源/农产品）
  { symbol: 'GC=F', label: '黄金' },
  { symbol: 'SI=F', label: '白银' },
  { symbol: 'PL=F', label: '铂金' },
  { symbol: 'PA=F', label: '钯金' },
  { symbol: 'HG=F', label: '铜' },
  { symbol: 'ALI=F', label: '铝' },
  { symbol: 'CL=F', label: '原油' },
  { symbol: 'NG=F', label: '天然气' },
  { symbol: 'ZC=F', label: '玉米' },
  { symbol: 'ZS=F', label: '大豆' },
  { symbol: 'ZW=F', label: '小麦' },
  { symbol: 'SB=F', label: '白糖' },
  { symbol: 'CT=F', label: '棉花' },
  { symbol: 'KC=F', label: '咖啡' },
  // 战略小金属现货（锑/稀土/钨/铀）无期货代码，待 ccmn 现货序列接入
]
