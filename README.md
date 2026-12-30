# Blue Line

**一件事，后来怎样了？** 沿时间线阅读财经新闻，核对报道来源、追踪更正，再看当时的判断后来是否成立。

中文 · [English](README.en.md) · [文档](docs/README.md) · [v0.1.0 公测说明](CHANGELOG.md)

[![CI](https://github.com/lsoqlh/BlueLine/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lsoqlh/BlueLine/actions/workflows/ci.yml)
![Node.js 26+](https://img.shields.io/badge/Node.js-26%2B-2E4A6E)
[![Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-7A5E1C)](LICENSE)

![Blue Line 合成数据演示，从专题总览到时间线和更正记录](docs/assets/demo.gif)

## 两条命令体验

安装 Node.js 26 或更高版本。克隆仓库后，使用 `npm ci` 安装依赖，再运行 `npm run demo`。

```bash
git clone https://github.com/lsoqlh/BlueLine.git
cd BlueLine
npm ci
npm run demo
```

打开终端打印的本机地址。演示使用 **12 个虚构专题、360 条事件、12 条待验证预测与 24 条复盘记录**。依赖安装完成后可以断网运行。演示使用内存数据，无需密钥或账号。按 Ctrl+C 退出。

1. 打开首页第一个专题，比较「最新动态」和「最近重大事件」的日期。
2. 在时间线上选择一段时间，查看其中的事件和更正。也可用方向键移动焦点，按 Enter 选择。
3. 点击演示栏的更正示例，核对本地原文、引文和修改内容。
4. 在「预测记录」里展开一条已复盘记录，分别查看提出预测时的资料和后来的验证信息。

[桌面总览](docs/assets/screenshot-home.png) · [专题时间线](docs/assets/screenshot-story.png) · [手机阅读](docs/assets/screenshot-mobile.png) · [事件与更正](docs/assets/screenshot-event.png)

## 阅读时要留意什么

| 页面 | 可以核对的内容 |
|---|---|
| 专题总览 | 本周事件数、近期活跃专题、最新事件与重大进展。「最近收录」显示可见事件的记录时间。 |
| 专题时间线 | 按时段查看事件分布、重大节点、更正、可用原文和预测到期时间。 |
| 事件详情 | 查看来源名、文章链接、引文及更正。部分历史记录仅有来源名。 |
| 预测记录 | 区分等待验证、已到期待验证、复盘结果及无法核实的情况。历史记录按专题限量返回。 |

系统结合规则与可选的大语言模型处理新闻。自动摘要可能出错，原文也可能失效或需要订阅。[来源说明](docs/04-provenance.md)中的历史覆盖率标明了统计日期。预测仅供研究参考。

## 本地开发

已有数据库请先阅读[升级与回退流程](docs/upgrade-2026-12.md)。首次启动会创建空的 SQLite 数据库。演示数据独立运行，不会写入这个库。

```bash
cp -n server/.env.local.example server/.env
npm run server
```

另开终端运行 `npm run dev`，访问 [127.0.0.1:3000](http://127.0.0.1:3000)。后端默认监听 8787。首次采集还需要配置来源和相应的处理服务。未配置模型时依赖模型的处理会跳过。管理员写入默认关闭。

| 命令 | 用途 |
|---|---|
| `npm run test:demo` | 验证演示数据、页面入口和隔离边界 |
| `npm run test:demo -- --browser` | 使用 Chrome 检查移动端和桌面端阅读路径 |
| `npm run benchmark` | 在内存中测量专题总览查询次数、延迟和响应大小 |
| `npm run build` | 类型检查并构建前端 |
| `npm run ci` | 回归、浏览器、两种产品模式构建及离线检查。还需 SQLite CLI、rsync 和 Chrome。 |

## 系统结构

```mermaid
flowchart TD
  A["News sources"] --> B["Collection and filtering"]
  B --> C["Events in SQLite"]
  C --> D["Topics and timelines"]
  C --> E["Sources and corrections"]
  C --> F["Forecasts and reviews"]
  D --> G["Read API"]
  E --> G
  F --> G
  G --> H["React reader"]
```

事件只存一份。专题和来源通过关联表连接到事件。预测记录会保留作出判断时的资料与后续复盘结果。演示服务器使用相同的阅读界面，数据由内存生成。

[架构](docs/01-architecture.md) · [数据模型](docs/02-data-model.md) · [处理管线](docs/03-pipeline.md) · [预测账本](docs/06-ledger.md) · [公测与后续计划](docs/public-beta.md)

## 参与项目

个人维护，欢迎用中文或英文[提出问题](https://github.com/lsoqlh/BlueLine/issues/new/choose)或[提交改进](CONTRIBUTING.md)。涉及敏感信息请按[私下报告说明](SECURITY.md)联系。

代码采用 [Apache 2.0](LICENSE)。第三方新闻、原始数据库与上游服务的内容另受各自的使用条件约束。当前演示和两份替换后的测试样本使用合成数据。旧提交保留原有历史。
