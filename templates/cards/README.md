# 社媒卡片模板

一套面向「新闻专题 / 事件历史」的静默图文卡片：纯 HTML + CSS 源文件，配一个零依赖 Node 渲染器，输出可直接发布的 PNG。

> 只整理**已经发生**的事件与可核对的数据。不写预测、荐股、涨跌判断，也不把「值得买 / 会涨 / 抄底」这类卖点文案放进模板。卡片上的每个数字都应该能回到口径与信源。

## 产出尺寸

| 版式 | 尺寸 | 典型用途 |
| --- | --- | --- |
| 竖版 `portrait` | **1080 × 1440** | 小红书、朋友圈、长图 |
| 横版 `landscape` | **1200 × 630** | OG image、微博、公众号分享图 |

三个模板都同时支持两种比例。一次渲染会输出：

```
out/
  cover-1080x1440.png
  cover-1200x630.png
  timeline-1080x1440.png
  timeline-1200x630.png
  stat-1080x1440.png
  stat-1200x630.png
  manifest.json
```

`manifest.json` 记录每张图的模板、版式、尺寸、字节数与 SHA-256，发布前可以据此核对文件。

## 目录

```
templates/cards/
  README.md            本文件
  theme.css            共享主题：品牌色、字体、页眉/页脚、细线
  cover.html           封面：专题名 + 日期 + 一句判断
  timeline.html        事件时间线：3–6 条事件
  stat.html            数据 / 战绩卡：一个大数字 + 说明
  render.mjs           零依赖渲染器（Node 内置能力 + 本机 Chrome headless）
  data.example.json    虚构示例数据，可直接渲染
  out/                 渲染产物（gitignored）
  data.json            本地真实数据（gitignored）
```

模板本身可以直接用浏览器打开检查版式（占位符和循环需要经渲染器注入，直接打开只看到骨架）；`<link rel="stylesheet" href="./theme.css">` 会加载同目录主题。渲染时 `render.mjs` 会把主题内联进临时 HTML，保证截图不受相对路径影响。

## 快速开始

需要：

- Node.js（本仓要求 ≥ 26；渲染器只使用内置模块）
- 本机已安装 Chrome / Chromium / Edge / Brave 之一

不需要 `npm install`。

```bash
# 1. 复制示例数据（不要直接把示例当真实内容发布）
cp templates/cards/data.example.json templates/cards/data.json

# 2. 渲染两张比例 × 三张卡 = 6 张 PNG
node templates/cards/render.mjs

# 也可以显式指定输入/输出，不复制 data.json
node templates/cards/render.mjs \
  --data templates/cards/data.example.json \
  --out /tmp/blueline-cards
```

默认输出到 `templates/cards/out/`。

### 命令行选项

| 选项 | 说明 |
| --- | --- |
| `--data <file>` | 数据文件；默认 `templates/cards/data.json` |
| `--out <dir>` | 输出目录；默认 `templates/cards/out` |
| `--only <ids>` | 只渲染指定卡片，逗号分隔，例如 `cover,timeline` |
| `--format <name>` | `portrait` / `landscape` / `both`，默认 `both` |
| `--chrome <path>` | 指定 Chrome/Chromium 可执行文件 |
| `--keep-html` | 保留渲染用临时 HTML，方便排查版式 |
| `-h`, `--help` | 帮助 |

### 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1` | 数据 / 模板 / 截图校验失败 |
| `2` | **未找到 Chrome/Chromium**，或 `--chrome` / `BL_UI_CHROME` 指向的文件不可执行 |

没有 Chrome 时脚本会打印明确提示（指定路径的方法），并以 `2` 退出，不会静默生成空文件。

### Chrome 查找顺序

1. `--chrome`
2. 环境变量 `BL_UI_CHROME`（与 `scripts/gen-share-cards.mjs` 同一约定）或 `CHROME_PATH`
3. 常见安装位置：macOS 的 Google Chrome / Chromium / Edge / Brave，Linux 的 `google-chrome` / `chromium` 等
4. `PATH` 中的 `google-chrome`、`chromium`、`microsoft-edge`、`brave-browser` 等命令

渲染器用 Chrome 的 headless 模式逐个文件截图，并读取 PNG 的 IHDR 校验实际尺寸必须等于目标尺寸；尺寸不符会报错，不会输出错图。

## 数据格式

根节点：

```json
{
  "brand": {
    "name": "BLUELINE",
    "tagline": "事件时间线 · 公开记录",
    "site": "example.com"
  },
  "cards": [
    {
      "id": "cover",
      "template": "cover",
      "formats": ["portrait", "landscape"],
      "data": { "…": "见下" }
    }
  ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `brand.name` | 是 | 页眉左侧品牌名 |
| `brand.tagline` | 是 | 页脚左侧说明 |
| `brand.site` | 是 | 页脚右侧域名 |
| `cards[].id` | 是 | 小写字母 / 数字 / 连字符；会用于 PNG 文件名 |
| `cards[].template` | 是 | `cover` / `timeline` / `stat` |
| `cards[].formats` | 否 | 默认为 `["portrait", "landscape"]`；可只保留一种 |
| `cards[].data` | 是 | 该模板的字段，见下 |

### 占位符与循环

模板里的数据用 `{{字段名}}` 占位，支持点路径（如 `{{brand.name}}`）：

- 值会自动做 HTML 转义；
- `title` 里的 `\n` 会保留为换行（模板用 `white-space: pre-line`）；
- 必填字段缺失会直接报错；可选字段缺失会按空字符串渲染，并在终端打印 warning；
- 未知占位符同样会打印 warning，方便发现模板笔误。

重复区块用 `data-repeat`：

```html
<ol class="timeline" data-repeat="events">
  <li class="event">
    <span>{{indexPadded}}</span>
    <time>{{date}}</time>
    <h2>{{title}}</h2>
    <p>{{detail}}</p>
  </li>
</ol>
```

- `{{index}}` 从 1 开始，`{{indexPadded}}` 是 `01`、`02` 这样的补零序号；
- 当前实现只展开一层循环；循环项里的字段优先于根字段；
- `timeline.events` 不能为空，且必须是 3–6 条；`stat.breakdown` 不需要时传空数组 `[]`。

### `cover.html`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `kicker` | 是 | 眉题，如「新闻专题 · 事件记录」 |
| `title` | 是 | 主标题；用 `\n` 控制换行 |
| `subtitle` | 否 | 副标题 / 一句导语 |
| `judgement` | 是 | 一句判断，放在竖线引用块里 |
| `date` | 是 | 日期，建议 `YYYY.MM.DD` |
| `issue` | 否 | 页眉右侧的期号，如「专题 07」 |

### `timeline.html`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `kicker` | 是 | 眉题 |
| `title` | 是 | 时间线标题 |
| `lede` | 否 | 一句导语 |
| `range` | 是 | 页眉右侧的起止范围 |
| `events` | 是 | **3–6 条**事件，每条含 `date`、`title`，可选 `detail` |

横版会根据事件数量自动换布局：3 条用单列时间线，4–5 条用两列，6 条用三列。竖版始终是单列。

### `stat.html`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `kicker` | 是 | 眉题 |
| `title` | 是 | 标题 |
| `value` | 是 | 大数字；建议 ≤ 4 个字符（如 `42`、`94%`、`1.2k`） |
| `unit` | 否 | 单位，如「天」「艘」 |
| `caption` | 是 | 数字的说明 |
| `note` | 否 | 口径 / 注释 |
| `source` | 否 | 页眉右侧来源提示，如「示例数据 · 非真实新闻」 |
| `breakdown` | 是 | 0–3 项拆分数据（建议 2–3），每项 `label` + `value`；不需要时传 `[]` |

## 文字长度建议

模板是固定画布，不做自动缩放。超过建议长度可能换行过多或溢出，发布前请先看渲染图。

| 位置 | 建议 |
| --- | --- |
| 封面主标题 | ≤ 24 个汉字（含标点），建议 2–3 行 |
| 封面副标题 | ≤ 40 个汉字 |
| 封面判断 | ≤ 45 个汉字 |
| 时间线标题 | ≤ 24 个汉字 |
| 事件标题 | ≤ 28 个汉字 |
| 事件说明 | ≤ 60 个汉字 |
| 数据卡标题 | ≤ 24 个汉字 |
| 数据卡说明 | ≤ 45 个汉字 |
| 数据卡数字 | ≤ 4 个字符；更长时手动调小 `.stat-value` 字号 |

## 替换品牌色

所有可换肤变量集中在 **`theme.css` 的 `:root`**。改这一处，三个模板一起生效：

```css
:root {
  --accent: #8d2f24;        /* 主色：顶线、kicker、日期、单位 */
  --accent-soft: #f3eae5;   /* 主色浅底（备用） */
  --ink: #17130e;           /* 标题与正文 */
  --paper: #ffffff;         /* 纸张底色 */
  --muted: #6f685c;         /* 次级正文 */
  --faint: #9c9385;         /* 编号 / 脚注 */
  --rule: #ded7ca;          /* 细线 */
  --rule-strong: #b8ad9b;   /* 强分隔线 */
}
```

换主色的例子（深绿）：

```css
:root {
  --accent: #1f4d3a;
  --accent-soft: #e8efe9;
}
```

主色出现的地方很克制：顶部 3px 线、kicker、时间线日期、数据卡单位、引用块竖线。把 `--accent` 换成浅色时，注意它在白底上的对比度；小字部分建议保持较深的颜色。

字体也在 `:root`：

- `--serif`：标题、正文、大数字。默认优先 macOS 的 `Songti SC`，其次 `Noto Serif CJK SC` / `Source Han Serif SC`。
- `--mono`：日期、编号、页眉页脚。默认走系统等宽字体。

Linux 上如果没有中文衬线字体，请安装 `fonts-noto-cjk`（Noto Serif CJK SC）或思源宋体；模板不内置字体。

## 内容边界

- 只写已发生的事件、已公布的数据；不写「将上涨 / 建议买入 / 抄底」等预测或荐股表达。
- 时间线按时间正序；日期格式统一（示例用 `YYYY.MM.DD`）。
- 数据卡必须带口径（`note`）或来源（`source`）；没有口径的数字不要上卡。
- 示例数据中的机构、事件、数字全部为虚构，仅用于演示版式；发布前请整体替换。
- 不把未证实的传闻写成既成事实；需要保留不确定性时，用「据报道 / 公告称」等限定语。

## 自检

```bash
node --check templates/cards/render.mjs

node templates/cards/render.mjs \
  --data templates/cards/data.example.json \
  --out templates/cards/out
```

本机有 Chrome 时会生成 6 张 PNG；可以再用系统工具复核尺寸：

```bash
file templates/cards/out/*.png
# macOS 也可用：sips -g pixelWidth -g pixelHeight templates/cards/out/cover-1080x1440.png
```

## 未做 / 边界

- 没有接进 `npm run`、`dist/` 或服务端；这是一套可独立复制的模板，不参与站点构建。
- 不自动抓取新闻、不自动填 `data.json`；内容由人工整理或由上游脚本生成。
- 不使用外部图片、Web Font 或网络资源；截图过程离线。
- 不做视频、轮播、自动裁切；尺寸与版式按上面两种固定比例设计。
