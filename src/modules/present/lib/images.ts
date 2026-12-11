/**
 * 广告/自媒体图片域判断（与服务端 server/util.mjs 的 AD_IMAGE_HOSTS 同口径，改口径两边同步）。
 * itc.cn = 搜狐图片 CDN（媒体号/公众号广告图源头）；mmbiz.qpic.cn / mp.weixin.qq.com = 微信；
 * sogoucdn = 搜狗。封面是门面，广告图代价 > 少一张图——事件时间线原图保留，仅封面选择跳过。 */
const AD_IMAGE_HOSTS = ['itc.cn', 'mmbiz.qpic.cn', 'mp.weixin.qq.com', 'sogoucdn.com']

export function isAdImageHost(url: string | undefined | null): boolean {
  if (!url) return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return AD_IMAGE_HOSTS.some((h) => host === h || host.endsWith('.' + h))
  } catch {
    return AD_IMAGE_HOSTS.some((h) => url.toLowerCase().includes(h))
  }
}
