/**
 * 事件/专题图片来源白名单（版权）。
 *
 * 现状：库里有 4,739 张事件图，host 以媒体 CDN 为主；1,189 张是同一张 ASX 官网
 * 占位横幅（`company.thumb.1000.1000.png`），稀土专题首屏就是它——既无版权说明，
 * 也不是该专题的图。前端直接 `<img src>` 热链，属于说明点名的“生死线”。
 *
 * 策略（保守优先）：**只渲染站内相对路径 / 本站域名**；外部媒体图一律不渲染，
 * 不猜授权、不做图片代理。这样专题首屏不再被占位图占据，也不会因防盗链烂图。
 * 后续接入官方素材时，只需把 host 加进 ALLOWED_HOSTS，并在 figure 里补 credit。 */
// 站点域名不写死：构建期用 VITE_SITE_HOSTS（逗号分隔）声明，运行期自动并入当前域。
const ENV_HOSTS = (import.meta.env.VITE_SITE_HOSTS ?? '')
  .split(',')
  .map((h: string) => h.trim().toLowerCase())
  .filter(Boolean)
const CURRENT_HOST =
  typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : ''
const ALLOWED_HOSTS = new Set([...ENV_HOSTS, CURRENT_HOST].filter(Boolean))
const SITE_ORIGIN =
  typeof window !== 'undefined' ? window.location.origin : 'https://example.com'
const BLOCKED_PATH = [
  /company\.thumb\.1000\.1000\.png/i, // ASX 通用占位横幅
  /fallback[-_/]/i,
  /news-story\.jpg/i,
  /twitter_(?:MS|ZB)_fd(?:blanc|noir)\.png/i,
]

export function approvedImageUrl(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim()
  if (!value) return null
  // 站内相对路径是唯一默认放行的形态（构建/部署后同源）
  if (value.startsWith('/') && !value.startsWith('//')) {
    return BLOCKED_PATH.some((re) => re.test(value)) ? null : value
  }
  let u: URL
  try {
    u = new URL(value, SITE_ORIGIN)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) return null
  if (BLOCKED_PATH.some((re) => re.test(u.pathname))) return null
  return u.toString()
}

/** 专题封面：没有合规图时整块不渲染，绝不回退媒体占位图。 */
export function approvedStoryCover(raw: string | null | undefined): string | null {
  return approvedImageUrl(raw)
}
