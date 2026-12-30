/** 服务端内部 ID 泄漏清洗（单一真源收敛）：
 * 历史：本文件曾与 `server/util.mjs` 各持一份「必须一字不差同步」的正则，两份都只认
 * `srv-/ev-/ai-`、`事件id/id + 数字` 等少数形态 ⇒ DR- 实测模型写出的
 * `（1795732121090-0）` / `（证据事件 …）` / `（动态…）` / `（事件-…）` / `（eventId：…）`
 * 等 5 类全部漏网（当前库 275/281 条泄漏正由此而来）。
 * 现在**唯一实现** = `server/internal-id-text.mjs`（不变量式识别 + 标点收尾 + 幂等）：
 * 服务端写库/读库边界与本文件共用同一函数，不再有第二份正则要同步。
 * 职责分工：
 * - `stripInternalIdText`：整段剥除（纯文本语境，如 title 属性）；
 * - `splitInternalIdTextParts`：`srv-/ev-/ai-` 这类可用 id 保留为锚点候选，其余引用剥除；
 * - `CleanText`：把锚点候选渲染成「相关事件」链接（跳 /event/:id）。
 * 说明：13 位 epoch 数字（内部事件 id 的数值形状）一律按内部 id 剥除、不再转锚点——
 * 它们单独出现时不是可解析的事件 id（长数字编号不是可理解、可点击、可验证的引用）。 */
import { useMemo } from 'react'
import { Link } from 'react-router'
import {
  splitInternalIdTextParts,
  stripInternalIdText,
} from '../../../../server/shared/internal-id-text.mjs'

export type TextPart = { type: 'text' | 'srv'; text: string }

/** 方向词中文化（用户实报「方向偏 down」）：LLM 文本会写出「方向偏down」
 * （提示词以 up/down/flat 表达方向，模型把英文词混进中文句子）。展示层统一为中文——
 * 「偏 down/up/flat」→「偏下行/偏上行/偏横盘」。只动这三个方向词（\b 词边界，不碰
 * downstream 等其它英文）；服务端 prompt 侧根治另单跟进，本层是展示兜底。 */
const DIR_WORD_RE = /偏\s*(down|up|flat)\b/gi
const DIR_WORD_CN: Record<string, string> = { down: '下行', up: '上行', flat: '横盘' }
export function normalizeDirWords(text: string): string {
  return text.replace(DIR_WORD_RE, (_, w: string) => `偏${DIR_WORD_CN[w.toLowerCase()]}`)
}

/** 分段：无锚点候选时返回单段（零成本路径）；有 `srv-/ev-/ai-` id 时返回可渲染锚点的分段，
 * 其余内部编号（裸 epoch、关键词+编号、残缺括号等）由共享实现整段剥除。 */
export function splitSrvText(raw: string | null | undefined): TextPart[] {
  return splitInternalIdTextParts(raw).map((part) =>
    part.type === 'text' ? { type: 'text' as const, text: normalizeDirWords(part.text) } : part,
  )
}

/** 纯文本版（title 属性/非 JSX 上下文用）：内部 id 与引用包裹符整个剥除，不留锚点。 */
export function stripSrvText(raw: string | null | undefined): string {
  return normalizeDirWords(stripInternalIdText(raw))
}

/** 渲染层清洗组件：LLM 文本原位渲染，可用内部 id 段转换为事件锚点。 */
export function CleanText({ text, className }: { text?: string | null; className?: string }) {
  const parts = useMemo(() => splitSrvText(text), [text])
  if (parts.length === 0) return null
  if (parts.length === 1 && parts[0].type === 'text') return <>{parts[0].text}</>
  return (
    <>
      {parts.map((p, i) =>
        p.type === 'srv' ? (
          <Link
            key={i}
            to={`/event/${encodeURIComponent(p.text)}`}
            className={className ?? 'inline text-blue underline decoration-blue/50 underline-offset-2 hover:text-ink'}
          >
            相关事件
          </Link>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  )
}

/** 快速判定文本是否含内部 id / 引用痕迹（测试/兜底用）。 */
export function hasSrvText(raw: string | null | undefined): boolean {
  return splitInternalIdTextParts(raw).some((p) => p.type === 'srv')
}
