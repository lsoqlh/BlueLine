// 项目/矿业参数枚举单一字典（深度研究数据底座规范）。
//
// 独立于 taxonomy.mjs（事件主题标签字典）——两者语义域不同：taxonomy 职责是「事件主题
// 标签」（TAG_GROUPS），这里是矿业生命周期/参数抽取枚举；混入会破坏 isAcceptedEventTag
// 的白名单校验前提，且让事件管线知道矿业概念（耦合）。独立模块与 project-db.mjs 写路径
// 共进退，符合「新增职能优先进对应模块」红线。
//
// 导出内容：8 组 slug 枚举 + 中文 label（余 3 组：PROJECT_STAGE/RESOURCE_CONFIDENCE/PEER_RELATION）
// + 校验函数；供 backend-dev 建（project-db.mjs 写路径与 seed 脚本校验落库值）、前端消费（展示）。
// 死导出清理（结构审计）：5 组 label + isScenarioPath/isScenarioPriceLabel 零引用已删。

export const PROJECT_STAGE_VALUES = ['exploration','dfs','approval','construction','production','care_maintenance','suspended']
export const RESOURCE_CONFIDENCE_VALUES = ['indicated','inferred','measured']
export const EXTRACTION_SOURCE_VALUES = ['announcement','dfs_document','third_party']
export const FIELD_CONFIDENCE_VALUES = ['high','medium','low']
export const PEER_RELATION_VALUES = ['peer_future_producer','precedent','competes_in_region']
export const EXTERNAL_VIEW_STANCE_VALUES = ['bullish','neutral','bearish','factual']
export const SCENARIO_PATH_VALUES = ['approved','delayed','acquired','standalone_development']
export const SCENARIO_PRICE_LABEL_VALUES = ['base','spot','consensus_low','consensus_high']

export const PROJECT_STAGE_LABELS = { exploration: '勘探', dfs: 'DFS', approval: '审批', construction: '建设', production: '生产', care_maintenance: '维护保养', suspended: '暂停' }
// 资源置信档/可比关系：展示文案单一事实源 = 前端（src/modules/present/lib/projectProfile.ts，与设计稿
// 同值）——本字典仅供 seed 校验/打印，对齐口径零展示消费方（QA
// 「推定」为 JORC 错误译法，indicated=指示级；inferred=推断级；measured=实测级）。
export const RESOURCE_CONFIDENCE_LABELS = { indicated: '指示级', inferred: '推断级', measured: '实测级' }
export const PEER_RELATION_LABELS = { peer_future_producer: '同类可比', precedent: '先例', competes_in_region: '同区' }

const has = (values, v) => typeof v === 'string' && values.includes(v)

export const isProjectStage = (v) => has(PROJECT_STAGE_VALUES, v)
export const isResourceConfidence = (v) => has(RESOURCE_CONFIDENCE_VALUES, v)
export const isExtractionSource = (v) => has(EXTRACTION_SOURCE_VALUES, v)
export const isFieldConfidence = (v) => has(FIELD_CONFIDENCE_VALUES, v)
export const isPeerRelation = (v) => has(PEER_RELATION_VALUES, v)
export const isExternalViewStance = (v) => has(EXTERNAL_VIEW_STANCE_VALUES, v)
