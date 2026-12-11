import { Link } from 'react-router'
import PageShell from '@/modules/present/components/PageShell'

/** 404 页：统一页面外壳 + 基本页面语义 + 直达恢复入口。
 *
 * 旧实现（`not-found`）是裸 `<div>`：无 `main`/`h1`/`nav`/`footer`，document.title 停在
 * 默认品牌句，主行动写死 `to="/terminal/hk"`（已停用的旧信息架构，虽然最终会重定向到 `/`）。
 * 现在：
 * · 外壳复用 PageShell（`<main id="main-content">` + `<h1>页面不存在</h1>` + 页头/页脚 +
 * `document.title = '页面不存在 · Blue Line'`）；
 * · 主行动直接回 `/`（专题总览），不再依赖旧终端重定向；次级入口是 `/today`。
 * 机检：`scripts/check-web-review.mjs` 的 （源码契约）+ 浏览器回归的
 * `main=1 / h1=1 / 独立标题 / 主行动 href="/"`。 */
export default function NotFound() {
  return (
    <PageShell title="页面不存在" sub="链接可能已失效，或地址输入有误">
      <div data-notfound className="mx-auto max-w-xl px-2 py-10 text-center">
        <p className="font-mono text-5xl font-semibold tracking-widest text-ink" aria-hidden="true">
          404
        </p>
        <p className="mt-4 text-[14px] leading-6 text-ink2">
          页面不存在或已被移除；链接也可能已失效，或地址拼写有误。
        </p>
        <div className="mt-6 flex flex-col items-center justify-center gap-2 sm:flex-row">
          <Link
            to="/"
            data-notfound-primary
            className="inline-flex min-h-11 items-center justify-center border border-ink bg-ink px-5 text-[13px] font-semibold text-paper transition hover:bg-ink/85"
          >
            返回专题总览
          </Link>
          <Link
            to="/today"
            className="inline-flex min-h-11 items-center justify-center border border-rule px-5 text-[13px] text-ink transition hover:border-ink2 hover:bg-paper2"
          >
            去「今日」看看
          </Link>
        </div>
      </div>
    </PageShell>
  )
}
