// BlueLine — 本地 .env 加载器（零依赖，收敛）。
//
// 原实现同一段解析逻辑在 index/limits/alerting/datapro/eodhd/market-cache/metering/
// pipeline/state-store/retrieval 等模块各复制一份（行为逐字节相同，但易漂移）。
// 收敛为单一实现：各模块 import 后仍在自己模块顶层调用一次 loadEnv()——调用点
// 与旧实现位置一致，保持「模块求值时加载」的时机语义（ESM import 先于 index.mjs
// 主体的 loadEnv() 求值，模块级 env 读取需要自带加载）。
//
// 解析规则（与旧实现逐字节一致）：
//   - KEY=VALUE 一行一条；值两端剥一层引号（" 或 '）。
//   - 已有环境变量不覆盖：线上由 systemd EnvironmentFile 注入的值始终优先。
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))

export function loadEnv() {
  const p = join(__dirname, '..', '.env')
  if (!existsSync(p)) return
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}
