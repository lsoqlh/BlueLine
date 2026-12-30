import { useEffect } from 'react'
import { Link } from 'react-router'
import PageShell from '@/modules/present/components/PageShell'
import ProseSection from '@/modules/present/components/ProseSection'

export default function Methodology() {
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [])

  return (
    <PageShell title="方法论文档" sub="新闻怎样变成事件，来源能查到哪一步，预测怎样验证">
      <div className="max-w-3xl">
        <section aria-labelledby="methodology-quick" className="mb-2 border border-rule bg-paper2/50 px-4 py-4 sm:px-5">
          <h2 id="methodology-quick" className="font-serif text-[19px] font-bold leading-snug tracking-wide text-ink">
            先用一分钟看
          </h2>
          <ul className="mt-2 max-w-[68ch] list-disc space-y-1.5 pl-5 text-[15px] leading-[1.7] text-ink">
            <li>Blue Line 按日期把公开报道和公告整理成专题时间线。事件数量受检索范围和收录延迟影响。</li>
            <li>来源名称可以帮助查找报道。要核实具体说法，请打开原文，核对日期、数字和上下文。</li>
            <li>AI 参与整理和预测。预测到期后由规则或模型核对，也可能因证据不足而无法验证。</li>
          </ul>
        </section>

        <ProseSection title="一条事件怎样形成">
          <p>
            资料来自新闻聚合服务、财经媒体、官方机构和交易所的公开报道、公告与日历。
            系统借助大语言模型从报道中提取标题、日期、摘要、地点和涉及的机构，再关联到相关专题。
          </p>
          <p>
            系统比较日期、标题、关键数字等信息，合并可能重复的报道并汇集来源。
            同一事件可能被拆开，不同阶段的进展也可能被误合并。多家媒体转述同一消息时，来源数量不能说明有多少独立证据。
          </p>
          <p>
            摘要尽量保留原文支持的事实，模型仍可能误读。发现错误时，请
            <Link to="/privacy#contact">提交事件链接和原文出处</Link>，便于核查。
          </p>
        </ProseSection>

        <ProseSection title="五个追溯级别（L1–L5）">
          <p>
            以下数字来自 <strong>2026 年 12 月 9 日</strong> 的历史快照，共 <strong>37,319 条事件</strong>。
            它们反映当时的资料完整程度，不代表今天的覆盖率或报道的准确率。
          </p>
          <ul className="list-disc space-y-1.5 pl-5">
            <li><strong>L1 来源名称</strong> 95.6% 的事件至少关联一个来源。</li>
            <li><strong>L2 原文链接</strong> 85.1% 的事件至少有一条原文地址。链接可能失效、跳转或需要订阅。</li>
            <li>
              <strong>L3 入库时间和引文</strong> 当时所有事件都有入库时间，仅 6 条（约 0.02%）保存了原文引句。
              单凭链接无法还原采集时的原文。
            </li>
            <li><strong>L4 勘误记录</strong> 当时有 3 条勘误记录，无法据此判断所有修改是否都已留痕。</li>
            <li><strong>L5 后续验证</strong> 部分专题另有预测与验证记录。这一项单独统计。</li>
          </ul>
        </ProseSection>

        <ProseSection title="历史和地域覆盖的局限">
          <p>
            在同一份历史快照中，2025 年及以前的事件只有 1,805 条，约占 4.8%。有地点坐标的事件占 10.3%。
            早期时间线较短、地图上某地记录较少，都可能是资料不足造成的。
          </p>
        </ProseSection>

        <ProseSection title="预测怎样验证">
          <p>
            AI 根据专题时间线提出可能的后续事件，记录预计日期或观察期，并尽量注明参考资料、核对来源和证伪条件。
            <Link to="/forecast">预测记录</Link>中的「待验证」表示尚无结果。
          </p>
          <p>
            到期后，系统先用规则核对日历、公告等可用资料。能直接判定的由程序处理。
            需要理解文字条件或规则无法判定的，交给大语言模型结合可用资料和后续报道评估。
            有些记录需要等待资料更新。
          </p>
          <p>
            结果分为命中、部分命中、未命中和无法验证。缺少报道本身不足以判为未命中。
            资料不足或到期后长期未处理的记录，都可能标为「无法验证」。
          </p>
          <p>
            复核时，请区分生成预测时参考的报道与后续验证时实际引用的事件。旧记录有时缺少引用。
            即使引用了真实资料，模型也可能误判，重复评估的结果可能不同。预测及验证记录仅供参考，不构成投资建议。
          </p>
        </ProseSection>
      </div>
    </PageShell>
  )
}
