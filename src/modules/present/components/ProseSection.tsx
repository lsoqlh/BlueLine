import type { ReactNode } from 'react'

/** 合规/文档类静态页的章节块：宋体小标题 + 正文，记录栏线分隔。
 * 供「关于 / 方法论文档 / 隐私政策」等页面复用，保持统一的纸墨排版。 */
export default function ProseSection({
  id,
  title,
  children,
  level = 2,
}: {
  id?: string
  title: string
  children: ReactNode
  level?: 2 | 3
}) {
  const Heading = level === 3 ? 'h3' : 'h2'
  return (
    <section id={id} className="scroll-mt-4 border-b border-rule py-5 first:pt-0">
      <Heading className="font-serif text-base !text-[19px] font-bold leading-snug tracking-wide text-ink">{title}</Heading>
      <div className="mt-2.5 max-w-[68ch] space-y-3 text-[15px] leading-[1.7] text-ink2 [&_a]:text-blue [&_a]:underline [&_a]:underline-offset-2 [&_strong]:font-semibold [&_strong]:text-ink">
        {children}
      </div>
    </section>
  )
}
