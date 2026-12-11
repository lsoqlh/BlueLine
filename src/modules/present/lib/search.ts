/** 查询分词：按空白/逗号等切分，CJK 连续串与英文单词各自成词。 */
export function searchTokens(q: string): string[] {
  return q.toLowerCase().split(/[\s,，、/|]+/).map((t) => t.trim()).filter(Boolean)
}

/**
 * 软匹配：所有分词各自在文本中出现（AND）即算命中。
 * - CJK 连续串无词边界概念，子串匹配；
 * - 纯数字词（股票代码片段如 2142）也走子串——用户按代码片段搜票时，
 * "02142" 必须能被 "2142" 命中，词边界在这里是反直觉的；
 * - 含字母的 ASCII 词按整词匹配（词边界），否则 "rio" 会命中 senior/priority、"ax" 命中 tax。 */
export function tokenMatches(hay: string, token: string): boolean {
  if (!/^[\x21-\x7e]+$/.test(token)) return hay.includes(token)
  if (/^\d+$/.test(token)) return hay.includes(token)
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(hay)
}

/** 预编译一组分词的匹配器（正则只建一次）。首页大列表过滤用；语义与 tokenMatches 完全一致。 */
export function compileSearchMatchers(q: string): Array<(hay: string) => boolean> {
  return searchTokens(q).map((t) => {
    if (!/^[\x21-\x7e]+$/.test(t) || /^\d+$/.test(t)) return (hay: string) => hay.includes(t)
    const re = new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`, 'i')
    return (hay: string) => re.test(hay)
  })
}

export function textIncludes(parts: Array<string | undefined | null>, tokens: string[]) {
  const hay = parts.filter(Boolean).join(' ').toLowerCase()
  return tokens.every((t) => tokenMatches(hay, t))
}
