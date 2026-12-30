// Never send sign-in links or publish canonical URLs with placeholder hosts.
export function siteOrigin(raw = process.env.BLUE_LINE_SITE_URL) {
  if (!raw?.trim()) return null
  try {
    const url = new URL(raw.trim())
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
    if (/(^|\.)example\.(com|org|net)\.?$|\.(invalid|example)\.?$/i.test(url.hostname)) return null
    return url.origin
  } catch {
    return null
  }
}
