// ─── 供应链节点静态参考数据 ────────────────────────────────────────────────
// 「供应链风险地图」底座：把新闻事件与供应链节点（产地/港口/咽喉要道/产区）
// 钉在同一坐标系，回答「这件事离我的货/矿/航线有多近」。
//
// 硬编码前端常量，不落库、不参与事件聚类、不进 GET /api/state 契约。
// 坐标为公开常识的近似值（"坐标约"），精度到 ~0.1° 级别，用于空间邻近高亮足够；
// 需要更精确坐标时再逐点核实。kind 分色（tailwind 语义色，见 EventMap）：
// chokepoint = up 红 / port = blue 钢印蓝 / mine = brass 黄铜 / region = down 墨绿。

export interface GeoEntity {
  id: string
  name: string
  nameZh: string
  kind: 'chokepoint' | 'port' | 'mine' | 'region'
  lat: number
  lon: number
  country?: string
  /** 关联商品中文名，如 '锑'/'稀土'/'锂'/'铜'/'原油' */
  commodity?: string
}

export const GEO_ENTITIES: GeoEntity[] = [
  // ── 咽喉要道 chokepoint（全球航运/能源命脉） ──
  { id: 'strait-hormuz', name: 'Strait of Hormuz', nameZh: '霍尔木兹海峡', kind: 'chokepoint', lat: 26.57, lon: 56.25, country: '伊朗/阿曼', commodity: '原油' },
  { id: 'strait-malacca', name: 'Strait of Malacca', nameZh: '马六甲海峡', kind: 'chokepoint', lat: 1.5, lon: 102.5, country: '新加坡/印尼', commodity: '原油' },
  { id: 'bab-el-mandeb', name: 'Bab-el-Mandeb', nameZh: '曼德海峡', kind: 'chokepoint', lat: 12.6, lon: 43.3, country: '也门/吉布提', commodity: '原油' },
  { id: 'suez-canal', name: 'Suez Canal', nameZh: '苏伊士运河', kind: 'chokepoint', lat: 30.4, lon: 32.5, country: '埃及', commodity: '原油' },
  { id: 'panama-canal', name: 'Panama Canal', nameZh: '巴拿马运河', kind: 'chokepoint', lat: 9.1, lon: -79.7, country: '巴拿马' },
  { id: 'bosphorus', name: 'Bosphorus Strait', nameZh: '博斯普鲁斯海峡', kind: 'chokepoint', lat: 41.1, lon: 29.0, country: '土耳其', commodity: '谷物' },
  { id: 'taiwan-strait', name: 'Taiwan Strait', nameZh: '台湾海峡', kind: 'chokepoint', lat: 24.0, lon: 119.5, country: '中国', commodity: '半导体' },
  { id: 'cape-good-hope', name: 'Cape of Good Hope', nameZh: '好望角', kind: 'chokepoint', lat: -34.36, lon: 18.47, country: '南非' },
  { id: 'strait-gibraltar', name: 'Strait of Gibraltar', nameZh: '直布罗陀海峡', kind: 'chokepoint', lat: 36.0, lon: -5.35, country: '直布罗陀/摩洛哥', commodity: '原油' },

  // ── 大宗港口 port（干散/液散/集装箱枢纽） ──
  { id: 'port-singapore', name: 'Port of Singapore', nameZh: '新加坡港', kind: 'port', lat: 1.26, lon: 103.84, country: '新加坡', commodity: '原油' },
  { id: 'port-shanghai', name: 'Port of Shanghai', nameZh: '上海港', kind: 'port', lat: 30.6, lon: 122.1, country: '中国', commodity: '铁矿石' },
  { id: 'port-ningbo', name: 'Ningbo-Zhoushan Port', nameZh: '宁波舟山港', kind: 'port', lat: 29.87, lon: 121.55, country: '中国', commodity: '铁矿石' },
  { id: 'port-qingdao', name: 'Port of Qingdao', nameZh: '青岛港', kind: 'port', lat: 36.07, lon: 120.38, country: '中国', commodity: '原油' },
  { id: 'port-tianjin', name: 'Port of Tianjin', nameZh: '天津港', kind: 'port', lat: 38.97, lon: 117.72, country: '中国', commodity: '铁矿石' },
  { id: 'port-rotterdam', name: 'Port of Rotterdam', nameZh: '鹿特丹港', kind: 'port', lat: 51.92, lon: 4.48, country: '荷兰', commodity: '原油' },
  { id: 'port-hedland', name: 'Port Hedland', nameZh: '黑德兰港', kind: 'port', lat: -20.32, lon: 118.58, country: '澳大利亚', commodity: '铁矿石' },
  { id: 'port-dampier', name: 'Port of Dampier', nameZh: '丹皮尔港', kind: 'port', lat: -20.66, lon: 116.71, country: '澳大利亚', commodity: '铁矿石' },
  { id: 'port-darwin', name: 'Port of Darwin', nameZh: '达尔文港', kind: 'port', lat: -12.46, lon: 130.84, country: '澳大利亚', commodity: '天然气' },
  { id: 'port-houston', name: 'Port of Houston', nameZh: '休斯顿港', kind: 'port', lat: 29.75, lon: -95.0, country: '美国', commodity: '原油' },
  { id: 'port-santos', name: 'Port of Santos', nameZh: '桑托斯港', kind: 'port', lat: -23.96, lon: -46.3, country: '巴西', commodity: '大豆' },

  // ── 主产地 mine（关键矿种/能源主产区） ──
  { id: 'mine-xikuangshan', name: 'Xikuangshan Antimony Mine', nameZh: '锡矿山锑矿', kind: 'mine', lat: 27.7, lon: 111.5, country: '中国', commodity: '锑' },
  { id: 'mine-bayan-obo', name: 'Bayan Obo Mine', nameZh: '白云鄂博稀土矿', kind: 'mine', lat: 41.8, lon: 109.97, country: '中国', commodity: '稀土' },
  { id: 'mine-jiangxi-ree', name: 'Jiangxi Ion-Adsorption REE', nameZh: '江西离子型稀土', kind: 'mine', lat: 25.8, lon: 115.0, country: '中国', commodity: '稀土' },
  { id: 'mine-mount-weld', name: 'Mount Weld REE', nameZh: '韦尔德山稀土矿', kind: 'mine', lat: -28.86, lon: 122.17, country: '澳大利亚', commodity: '稀土' },
  { id: 'mine-pilbara', name: 'Pilbara Iron Ore', nameZh: '皮尔巴拉铁矿', kind: 'mine', lat: -21.5, lon: 118.5, country: '澳大利亚', commodity: '铁矿石' },
  { id: 'mine-carajas', name: 'Carajás Iron Ore', nameZh: '卡拉加斯铁矿', kind: 'mine', lat: -6.1, lon: -50.3, country: '巴西', commodity: '铁矿石' },
  { id: 'mine-escondida', name: 'Escondida Copper Mine', nameZh: '埃斯康迪达铜矿', kind: 'mine', lat: -24.27, lon: -69.07, country: '智利', commodity: '铜' },
  { id: 'mine-chuquicamata', name: 'Chuquicamata Copper Mine', nameZh: '丘基卡马塔铜矿', kind: 'mine', lat: -22.3, lon: -68.9, country: '智利', commodity: '铜' },
  { id: 'mine-las-bambas', name: 'Las Bambas Copper Mine', nameZh: '拉斯班巴斯铜矿', kind: 'mine', lat: -14.1, lon: -72.3, country: '秘鲁', commodity: '铜' },
  { id: 'mine-cerro-verde', name: 'Cerro Verde Copper Mine', nameZh: '塞罗维德铜矿', kind: 'mine', lat: -16.53, lon: -71.6, country: '秘鲁', commodity: '铜' },
  { id: 'mine-grasberg', name: 'Grasberg Mine', nameZh: '格拉斯伯格铜金矿', kind: 'mine', lat: -4.05, lon: 137.11, country: '印度尼西亚', commodity: '铜' },
  { id: 'mine-copperbelt', name: 'Zambian Copperbelt', nameZh: '赞比亚铜带', kind: 'mine', lat: -12.8, lon: 28.2, country: '赞比亚', commodity: '铜' },
  { id: 'mine-guinea-bauxite', name: 'Boké Bauxite', nameZh: '几内亚博凯铝土矿', kind: 'mine', lat: 10.93, lon: -14.3, country: '几内亚', commodity: '铝' },
  { id: 'mine-congo-cobalt', name: 'Kolwezi Cobalt', nameZh: '科卢韦齐钴矿', kind: 'mine', lat: -10.7, lon: 25.5, country: '刚果(金)', commodity: '钴' },
  { id: 'mine-greenbushes', name: 'Greenbushes Lithium', nameZh: '格林布什锂矿', kind: 'mine', lat: -33.86, lon: 116.06, country: '澳大利亚', commodity: '锂' },
  { id: 'mine-pilgangoora', name: 'Pilgangoora Lithium', nameZh: '皮尔甘古拉锂矿', kind: 'mine', lat: -21.1, lon: 118.9, country: '澳大利亚', commodity: '锂' },
  { id: 'mine-atacama', name: 'Salar de Atacama', nameZh: '阿塔卡马锂盐湖', kind: 'mine', lat: -23.5, lon: -68.25, country: '智利', commodity: '锂' },
  { id: 'mine-sulawesi-nickel', name: 'Sulawesi Nickel', nameZh: '苏拉威西镍矿', kind: 'mine', lat: -2.5, lon: 121.0, country: '印度尼西亚', commodity: '镍' },

  // ── 关键产区 region（海域/盆地，宽域锚点） ──
  { id: 'region-persian-gulf', name: 'Persian Gulf', nameZh: '波斯湾', kind: 'region', lat: 26.5, lon: 51.5, commodity: '原油' },
  { id: 'region-south-china-sea', name: 'South China Sea', nameZh: '南海', kind: 'region', lat: 12.0, lon: 113.5, commodity: '油气' },
  { id: 'region-red-sea', name: 'Red Sea', nameZh: '红海', kind: 'region', lat: 18.0, lon: 39.5, commodity: '原油' },
  { id: 'region-gulf-of-mexico', name: 'Gulf of Mexico', nameZh: '墨西哥湾', kind: 'region', lat: 26.0, lon: -91.0, commodity: '原油' },
  { id: 'region-north-sea', name: 'North Sea', nameZh: '北海', kind: 'region', lat: 57.5, lon: 2.5, commodity: '天然气' },
]

/** 节点类型 → 中文标签（tooltip / 图例共用）。具体化文案避免行话：「咽喉要道」→「海峡·运河」、
 * 「产区」→「海域·盆地」，让访客一眼知道点的是「一个过路通道」还是「一片水域」。 */
export const KIND_LABELS: Record<GeoEntity['kind'], string> = {
  chokepoint: '海峡·运河',
  port: '港口',
  mine: '矿区',
  region: '海域·盆地',
}

/** 图层名：不再叫「供应链节点」（图论/供应链行话），改「关键地点」——访客能懂「这些是重要地点」。 */
export const NODE_LAYER_LABEL = '关键地点'

/** 面状「海域·盆地」节点 id：它们是宽域锚点（一片水域用中心点代表），邻近计算意义弱、
 * 且与海峡·运河语义重叠（波斯湾 vs 霍尔木兹海峡紧挨），默认不画成点，仅参与「最近节点」距离计算。 */
export const REGION_IDS = new Set(['region-persian-gulf', 'region-south-china-sea', 'region-red-sea', 'region-gulf-of-mexico', 'region-north-sea'])
