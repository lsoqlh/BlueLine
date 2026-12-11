// 从当前事件流重建管理层结构化表态旁路表。
// 运行：node scripts/sync-management-statements.mjs
import { syncManagementStatementsFromEvents } from '../server/modules/predict/management-statements.mjs'

const res = syncManagementStatementsFromEvents({ windowDays: 365 })
console.log(`[management-statements] synced ${res.added} rows`)
