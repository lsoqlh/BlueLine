import { useEffect, useState } from 'react'
import { useLocation } from 'react-router'
import FeedbackModal from '@/modules/present/components/FeedbackModal'
import PageShell from '@/modules/present/components/PageShell'
import ProseSection from '@/modules/present/components/ProseSection'
import { getConsent, onConsentChange, setConsent } from '@/modules/present/lib/consent'

const email = import.meta.env.VITE_CONTACT_EMAIL?.trim() ?? ''
const contactEmail = /^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(email) && !/@example\.(com|org|net)$/i.test(email) ? email : ''

export default function Legal() {
  const { hash } = useLocation()
  const [showFeedback, setShowFeedback] = useState(false)
  const [consent, setConsentState] = useState(getConsent)

  useEffect(() => onConsentChange(setConsentState), [])
  useEffect(() => {
    if (hash) {
      document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' })
    } else {
      window.scrollTo(0, 0)
    }
  }, [hash])

  return (
    <PageShell title="隐私政策与联系方式" sub="阅读无需注册。你可以选择是否创建账号、填写邮箱或接受访问统计。">
      <div className="mx-auto max-w-3xl">
        <ProseSection title="账号与关注">
          <p>
            未登录时，关注保存在当前浏览器。创建账号后，Blue Line 的服务器会保存账号标识、创建和更新时间、
            关注的专题、提醒与周报偏好，以及你选填的邮箱。使用自选清单时，清单也会同步到服务器。
          </p>
          <p>
            创建账号或修改提醒设置时，浏览器会把凭证提交给服务器。账号表和浏览器的登录记录保存凭证的哈希值，
            用于识别账号。请妥善保管凭证和恢复文件，不要与他人分享。退出登录不会删除服务器上的账号。
          </p>
          <p>
            邮箱可用于找回账号和接收周报。发送邮件时，邮件服务商会处理收件地址和邮件内容。
            提醒记录中也可能包含收件地址。要解除绑定，请在「账号」中清空邮箱并保存设置。
          </p>
        </ProseSection>

        <ProseSection title="可选访问统计">
          <p>
            浏览器会记住你的选择。只有在你同意后，本站才会为访问统计保存随机会话号，
            记录访问时间、页面路径、活跃情况，以及打开专题、点击事件来源和查看预测记录等操作。
          </p>
          <p>
            统计还包括设备类型、语言、时区、来源站点和可获取的国家或地区信息，用来了解各页面的使用情况。
            同一浏览器的多次访问可能关联到同一会话号。
          </p>
          {consent === 'unset' ? (
            <p>你可以在页面下方选择「接受」或「拒绝」。拒绝不影响阅读。</p>
          ) : (
            <div>
              <p role="status">{consent === 'granted' ? '此浏览器已开启访问统计。' : '此浏览器已关闭访问统计。'}</p>
              <button
                type="button"
                className="mt-2 min-h-11 border border-ink px-3 text-sm text-ink hover:bg-paper2"
                onClick={() => setConsent(consent === 'granted' ? 'denied' : 'granted')}
              >
                {consent === 'granted' ? '撤回同意并关闭统计' : '同意并开启统计'}
              </button>
              <p className="mt-2">更改后请刷新其他已打开的本站页面。关闭统计不会删除已保存的记录。</p>
            </div>
          )}
        </ProseSection>

        <ProseSection title="提交反馈时会记录什么">
          <p>
            为处理问题和防止滥用，服务器会记录提交时间、反馈内容、选填的联系方式、提交时的页面地址、
            IP 地址和浏览器标识。相关信息可能随通知发送给网站维护人员。
            请勿在反馈中附上账号凭证、登录链接或其他敏感信息。
          </p>
        </ProseSection>

        <ProseSection title="数据保留期">
          <p>
            服务器在记录访问时会定期尝试清理超过 30 天未活跃的访问会话，以及超过 120 天的每日统计和相应的会话明细。
            上述期限不适用于账号资料、反馈及专题打开、来源点击、预测查看等操作记录，
            这些记录目前没有固定的自动删除期限。
          </p>
        </ProseSection>

        <ProseSection id="delete" title="查询、更正或删除数据">
          <p>
            请通过<a href="#contact">下方联系方式</a>说明希望处理的记录和请求类型。
            可以提供大致时间和页面地址，方便定位记录。如需回复，请留下联系方式。
            清除浏览器数据只会移除本机记录，操作前请先保存账号凭证。
          </p>
        </ProseSection>

        <ProseSection id="copyright" title="版权与内容更正">
          <p>
            Blue Line 整理公开报道的索引和摘要。如果你发现内容有误，或希望更正署名、移除内容或链接，
            请提供相关页面地址、具体问题及原始来源。涉及权利归属时，请说明你与作品的关系。
          </p>
        </ProseSection>

        <ProseSection id="contact" title="联系方式">
          <p>你可以通过站内反馈提交问题、数据请求或版权申请。{contactEmail && (
            <>也可以发送邮件至 <a className="break-all" href={`mailto:${contactEmail}`}>{contactEmail}</a>。</>
          )}</p>
          <button
            type="button"
            className="min-h-11 border border-ink px-3 text-sm text-ink hover:bg-paper2"
            onClick={() => setShowFeedback(true)}
          >
            打开反馈表单
          </button>
          {showFeedback && <FeedbackModal onClose={() => setShowFeedback(false)} />}
        </ProseSection>
      </div>
    </PageShell>
  )
}
