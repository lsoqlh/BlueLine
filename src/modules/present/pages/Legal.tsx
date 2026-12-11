import { useEffect } from 'react'
import { useLocation } from 'react-router'
import PageShell from '@/modules/present/components/PageShell'
import ProseSection from '@/modules/present/components/ProseSection'

/** 隐私政策 + 版权/联系方式（合并一页）：新闻索引与摘要口径、本地凭证、不收集个人信息、联系方式。 */
export default function Legal() {
  const { hash } = useLocation()

  useEffect(() => {
    if (hash) {
      const el = document.getElementById(hash.slice(1))
      if (el) el.scrollIntoView({ block: 'start' })
    } else {
      window.scrollTo(0, 0)
    }
  }, [hash])

  return (
    <PageShell title="隐私政策与联系方式" sub="本地凭证 · 不收集个人信息">
      <div className="mx-auto max-w-3xl">
        <ProseSection title="账号是本地凭证">
          <p>
            本站没有服务端账号库，不需要邮箱与密码。「账号」是一个本地生成的随机凭证（bl1_ 前缀、
            192 位随机数），明文只在创建时展示一次，浏览器里只保存它的 SHA-256 哈希，由你自己保管。
          </p>
        </ProseSection>

        <ProseSection title="我们不收集什么">
          <p>
            阅读无需注册、无需登录。本站不投放广告，不使用第三方追踪或分析服务，不售卖任何数据。
          </p>
          <p className="mt-1.5">
            访问统计属于<strong>可选分析</strong>：在你于页面底部横幅上选择「接受」之前，
            我们不创建会话号、不写入任何分析用本地存储、也不发送任何统计请求。选择「拒绝」后同样不会记录。
          </p>
        </ProseSection>

        <ProseSection title="我们记录什么（仅用于运行）">
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              访客统计：随机会话号、由 IP 粗略归属的国家/地区、设备类型、语言、时区与来源站点
              ——不含姓名、邮箱或精确位置。
            </li>
            <li>本地偏好：关注、收藏等仅存于你的浏览器 localStorage。</li>
            <li>
              反馈：只有当你主动提交反馈时，才记录反馈内容、你选填的联系方式、页面地址、
              IP 与浏览器标识（用于排障与防滥用）。
            </li>
          </ul>
        </ProseSection>

        <ProseSection title="数据保留期">
          <ul className="list-disc space-y-1.5 pl-5">
            <li>会话级访问记录：<strong>30 天</strong>，到期由每日清理任务删除。</li>
            <li>聚合统计（日访问量、路径、国家/地区、设备类型）：<strong>120 天</strong>，到期同样删除。</li>
            <li>
              反馈记录：<strong>目前没有自动清理</strong>（如实说明）——如需删除请按下一节申请。
            </li>
          </ul>
        </ProseSection>

        <ProseSection title="法律依据与你的权利（GDPR / PDPO）">
          <p>
            本站面向全球读者，因此同时遵循香港《个人资料（私隐）条例》（<strong>PDPO</strong>）
            与欧盟《通用数据保护条例》（<strong>GDPR</strong>）的最低要求：明示用途、最小化收集、
            限期保留、可撤回同意。
          </p>
          <p className="mt-1.5">
            我们处理的仅是上文列出的匿名化运行数据，<strong>不处理姓名、邮箱、精确位置等个人身份信息</strong>
            （除非你主动在反馈里留下联系方式）。你可以：查询我们持有什么、要求更正、要求删除、
            以及随时撤回可选分析的同意 —— 在你的浏览器中清除本站数据即可撤回
            （本地键：<code>blueline.consent.analytics</code>）。
          </p>
          <p className="mt-1.5">
            数据控制者：本站目前由个人开发者运营（尚未设立独立法人主体）；联系与请求入口见本页末。
          </p>
        </ProseSection>

        <ProseSection id="delete" title="数据删除申请">
          <p>
            通过右上角「反馈」按钮提交，注明「删除我的访问记录」。为定位记录，请附上任一可核对信息：
          </p>
          <ul className="mt-1.5 list-disc space-y-1.5 pl-5">
            <li>
              你的随机会话号：可在浏览器开发者工具的 localStorage 中查看
              （键名 <code>blueline.analytics.session</code>）；
            </li>
            <li>或你提交反馈的时间与页面地址。</li>
          </ul>
          <p className="mt-1.5">
            我们会在 <strong>7 天内</strong>删除对应记录并回复确认；若你此前选择过「拒绝可选分析」，
            则本就不存在可删除的访问记录。
          </p>
        </ProseSection>

        <ProseSection id="copyright" title="版权与删除请求（24 小时）">
          <p>
            本站是财经新闻数据收集器，只做新闻索引、自写摘要与统计，不转载全文，也不以荐股或价格预测为目的；
            索引与摘要指向原文来源，仅用于信息检索与研究参考，不构成投资建议。事件图片仅使用站内/已授权素材（未授权图片不渲染）。
            如你是权利人，认为站内标题、摘要、图片或链接侵犯你的权利，请发送邮件至
            <a className="text-blue underline" href="mailto:copyright@example.com">copyright@example.com</a>，
            主题注明「版权/删除」。
          </p>
          <p className="mt-1.5">
            请在邮件中给出：作品/权利证明、具体 URL、请求类型（删除/更正/署名）与联系方式。
            我们会在 <strong>24 小时内确认收到</strong>，对明显侵权内容先下架再核验；
            无法确认权属的，会要求补充材料并说明处理进度。处理记录保留 12 个月，仅用于权利请求复核。
          </p>
          <p className="mt-1.5 text-ink2">
            本站不是新闻采编机构；对媒体报道的标题/摘要引用，均附原文跳转与来源署名。若你希望只保留链接，
            也可在邮件中注明，我们会按请求改为纯链接索引。
          </p>
        </ProseSection>

        <ProseSection id="contact" title="联系方式">
          <p>
            站内右上角「反馈」按钮是主要渠道，会直达站长，可留邮箱、微信或 Telegram 等（选填）。
            也可以直接在 example.com 页面内提交反馈。
          </p>
        </ProseSection>
      </div>
    </PageShell>
  )
}
