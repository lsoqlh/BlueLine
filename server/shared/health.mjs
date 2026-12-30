// /api/health 的匿名视图（第三方评测，「最小离危」）。
//
// 背景：/api/health 原本全量匿名返回，第三方评测指摘四类信息外泄：
//   ① 服务器绝对路径/文件名（delisted.candidatesFile 曾回 /var/www/... 与 /Users/...；
//      persistence.dbFile 回 blueline.sqlite）
//   ② 上游模型 id（deepseek-v4-flash / deepseek-v4-flash-ga-260731）
//   ③ 第三方配额用量（eodhd/datapro 的 callsToday/dailyCap 等）
//   ④ 上游报错原文（datapro.lastError 含候选标的清单与内部锚点）
//
// 本批口径（最小改动面）：匿名只保留健康概要，去掉 ①②④ 三类；
// ③ 用量/成本字段**保留**——公共 HeaderActions 的「余额/跑道」徽标与
// src/modules/present/store/newsStore.tsx 的 LiveStatus 契约依赖 cost.balanceCny/estimatedDailyCny/
// remainingDays（写死在匿名响应里，属产品决策，非本次安全项；如需收紧另立项）。
// 管理员（x-admin-token 经 adminOk）仍拿全量，见 index.mjs 的 /api/health 路由。
//
// 脱敏手法（键保留、形状稳定，只换值/置 null）：
//   model/fallback → provider 级标签（DeepSeek / Volcano Ark），不含版本号
//   datapro.lastError → { at, code }（最近错误时间 + code 类别，正文不回传）
//   任何 filesystem 路径/文件名 → null
//   cost.balanceSources.deepseekError → 泛化文案（原文可能带上游 host）
//
// 新增字段注意：本函数按「敏感字段白名单」逐项脱敏，新增健康字段默认原样透出——
// 若新字段含路径/模型 id/上游报错原文，必须在此登记。

const DATAPRO_CODE_RE = /\bcode\s+(\d{2,6})\b/i

/** 上游报错 → 「时间 + code 类别」；无数字 code 时归为 'upstream-error'。 */
function redactUpstreamError(lastError) {
  if (!lastError || typeof lastError !== 'object') return lastError ?? null
  const raw = String(lastError.error ?? '')
  const m = raw.match(DATAPRO_CODE_RE)
  return {
    at: lastError.at ?? null,
    code: m ? `code ${m[1]}` : (raw ? 'upstream-error' : null),
  }
}

/**
 * 匿名 /api/health 视图。`full` = index.mjs 组装的全量健康对象；
 * `modelLabel`/`fallbackLabel` 由调用方按 key 配置给 provider 级标签（路由处已就绪）。
 */
export function redactHealthForAnonymous(full, { modelLabel = 'LLM', fallbackLabel = null } = {}) {
  if (!full || typeof full !== 'object') return full
  const out = { ...full }

  // ② 模型 id → provider 级标签（不含版本号）
  out.model = modelLabel
  out.fallback = fallbackLabel

  // ④ 上游报错原文 → 时间 + code 类别
  if (out.datapro && typeof out.datapro === 'object') {
    out.datapro = { ...out.datapro, lastError: redactUpstreamError(out.datapro.lastError) }
  }

  // ① filesystem 路径/文件名 → null（storage 是枚举值，保留）
  if (out.persistence && typeof out.persistence === 'object') {
    out.persistence = { ...out.persistence, dbFile: null, sqliteBin: null, fallbackFile: null }
  }
  if (out.delisted && typeof out.delisted === 'object') {
    out.delisted = { ...out.delisted, candidatesFile: null }
  }

  // 余额查询失败原因可能带上游 host（如「fetch timeout ... (api.deepseek.com)」）→ 泛化
  if (out.cost && typeof out.cost === 'object') {
    const cost = { ...out.cost }
    if (cost.balanceSources && typeof cost.balanceSources === 'object') {
      cost.balanceSources = {
        ...cost.balanceSources,
        deepseekError: cost.balanceSources.deepseekError ? 'balance fetch failed' : null,
      }
    }
    if (cost.usageDiagnostics && typeof cost.usageDiagnostics === 'object' && cost.usageDiagnostics.doubao) {
      cost.usageDiagnostics = {
        ...cost.usageDiagnostics,
        doubao: { ...cost.usageDiagnostics.doubao, model: fallbackLabel },
      }
    }
    out.cost = cost
  }

  return out
}
