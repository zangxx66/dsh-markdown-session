# dsh-markdown-session

DSH Web GUI 的会话 Markdown 渲染插件（客户端增强，单包双半边）：

- **用户消息（发送侧）**：接管 `conversation.user.text.node` key=`text` 子槽，用 marked(GFM) 渲染 Markdown，代码块等宽、表格边框/斑马纹、宽表横向滚动。
- **助手消息（接收侧）**：不接管 React 渲染树，保留原生 GFM / 表格 / KaTeX / Shiki；用 DOM 后处理把「显示为字面文本的白名单 HTML」替换成清洗后的真实元素（`<details>`、`<kbd>`、`<table>`…）。
- **XSS 防护**：所有消息内容视为不可信。DOMPurify 强白名单（标签 + 属性 + URI 正则 + `afterSanitizeAttributes` 钩子），没有 sanitizer 时失败关闭。
- **聊天气泡**：用户右对齐（沿用上游 `.userRow` 结构）、助手左对齐；气泡锚在消息根，**流式与历史中间 step 同样有气泡**（不依赖 settled 才有的属性）；浅/深色都使用 DSH 主题变量。
- **排版对齐上游 0.4.1-alpha.1 MarkdownText**：用户消息与输入框 Preview 共用同一组 CSS 选择器（`[data-dsh-md="user"]` / `[data-dsh-md-preview]`）：`strong` 与 h1–h6 字重 500、链接继承文字色 + 1.5px 实线下划线（offset 3px、字重 500）、段落 12px、列表 padding-left 24px / li 4px / 紧凑项间距 4px / 松散列表（li 含 p）12px、嵌套有序列表 decimal → lower-alpha → lower-roman、引用 3px 圆头竖线（`--dsw-alias-markdown-quote-bar` 带 fallback）、行内代码无边框 + `box-decoration-break:clone` + padding 2px 5px、图片 0.5px 细描边、容器启用 `text-spacing-trim: trim-start` 与 `line-break: strict`。标题字号层级与块间距沿用插件既有气泡约束；助手消息仍自动继承上游原生排版。
- **输入框 Markdown 格式工具栏 + Write / Preview**：composer 编辑器上方一行 GitHub 评论框同款格式工具栏（标题/粗体/斜体/行内代码/引用/链接/无序/有序/任务列表，内联 SVG + aria-label + tooltip），右侧是 Write / Preview 分段切换；点击按钮通过宿主 `inputActions.insertText` 在选区/光标处写入 Markdown（包裹、行前缀 toggle、标题循环），Preview 用**与消息渲染完全相同的管线**（marked GFM → DOMPurify 强白名单）把当前草稿渲染成只读预览。两个模式共用同一份草稿（切换往返逐字符不丢、不触发发送、不改草稿）。
- **代码块复制按钮（GitHub 观感）**：只给围栏代码块——用户消息由插件在 `pre` 右上角注入 24×24 图标按钮；助手消息零 DOM 改动，只用作用域 CSS 隐藏上游语言标签与自动换行控件、把上游复制按钮改成 hover / `:focus-visible` 显形的图标（不出现第二个复制按钮）。行内代码没有任何复制入口。剪贴板 API 不可用时回退 `execCommand('copy')`。
- **可逆卸载**：禁用插件后移除样式、根属性、MutationObserver，并把已替换的 HTML 还原成字面文本。

![浅色](https://raw.githubusercontent.com/zangxx66/dsh-markdown-session/master/plugins/dsh-markdown-session/test/artifacts/bubbles-light.png)
![深色](https://raw.githubusercontent.com/zangxx66/dsh-markdown-session/master/plugins/dsh-markdown-session/test/artifacts/bubbles-dark.png)
![输入框格式工具栏（浅色）](https://raw.githubusercontent.com/zangxx66/dsh-markdown-session/master/plugins/dsh-markdown-session/test/artifacts/composer-toolbar-light.png)
![输入框 Preview（浅色）](https://raw.githubusercontent.com/zangxx66/dsh-markdown-session/master/plugins/dsh-markdown-session/test/artifacts/composer-preview-light.png)
![代码复制按钮（浅色）](https://raw.githubusercontent.com/zangxx66/dsh-markdown-session/master/plugins/dsh-markdown-session/test/artifacts/copy-buttons-light.png)
![代码复制按钮（深色）](https://raw.githubusercontent.com/zangxx66/dsh-markdown-session/master/plugins/dsh-markdown-session/test/artifacts/copy-buttons-dark.png)

> 截图来自 `test/fixtures/visual.html` 的**视觉 fixture**：真浏览器渲染，但主题变量是 DSH `ui-theme` 的近似值，用于展示布局与可读性，不是真机像素级截图。截图不随 npm 包发布（`files` 已排除 `test/`），此处走仓库 raw 链接。

## 安装

本包按 DSH 插件规范组织（`package.json` 的 `dsh.bundle.patch` + `dsh.client`、`cordis.patch.yml`、客户端半区 `client.js`、`locale/`、`icon.svg`、`LICENSE`）。

```bash
# 1) 链接进 web profile（本地开发路径）
dsh plugin --profile web add link:/absolute/path/to/plugins/dsh-markdown-session

# 2) 把包名加入 profile 的 bundle 列表：~/.dsh/profiles/web/package.json
#    "dsh": { "profile": { "bundles": [ ..., "dsh-markdown-session" ] } }

# 3) 重启 dsh web（或按 profile 的热重载方式重载）
```

卸载：从 `bundles` 移除并 `dsh plugin --profile web remove dsh-markdown-session`，刷新页面即恢复原样（插件自身也提供完整 dispose 路径）。

## 工作原理

### 用户消息

`ui-conversation` 的工厂槽 `conversation.user.text` 不可覆盖，但它把正文交给 keyed 子槽 `conversation.user.text.node`（key=`text`，priority=100）。本插件用 **priority=90** 注册同 key 渲染器（keyed 槽同 key 不同 priority 合法，最低 priority 渲染），并保留 session 引用等其它 key 的原生渲染。

管线固定为：

```
marked.parse(text, { gfm: true })  →  DOMPurify.sanitize(html, 白名单)  →  dangerouslySetInnerHTML
```

清洗后的字节只来自 `sanitize` 的返回值，之后不再拼接任何 HTML。队列预览（`ellipsis`）在检测到父容器 `text-overflow: ellipsis` 时降级为单行纯文本。

### 助手消息

只处理 `[data-chat-flow-kind="assistant-step"] [data-text-interaction-source]`（该属性只出现在 settled 的最终消息上），MutationObserver 去抖 300ms。

**按相邻文本段整体处理**（不是逐文本节点）：上游 MarkdownText 会把一段 raw HTML 拆成多个相邻 DOM 文本节点（例如 `<details><summary>标题</summary>` 与 `</details>` 之间夹着 md 渲染的 `<strong>`）。逐节点解析会产出空壳 details + 游离 `</summary>`/`</details>`。当前实现：

1. 在同一父节点下把相邻文本节点合并成文本段（兄弟间只允许隔注释）；
2. 段内 HTML 已闭合 → `template.innerHTML`（惰性，不执行脚本）→ `DOMPurify.sanitize` → 用一个 marker + 片段替换整段；
3. 段内 HTML 未闭合 → 向后拼接兄弟文本/元素：元素用 token 占位，清洗成功后把**原 React 节点**接回（保留节点身份与事件），直到标签闭合；遇到受保护元素或到父节点末尾仍不闭合则整段放弃，保持字面显示（宁可字面，不产出错位结构）。

跳过 `pre/code/textarea/script/style/[data-code-block-content]/[data-variant="think"]/.katex/[contenteditable]`；替换后的顶层元素打 `data-dsh-md-html` 标记，扫描时跳过以防回环。每条替换记录 `{ marker, originals, insertedRoots }`，`dispose()` 时逆序把整段原节点（含被拼接的元素）按原顺序插回。

**流式期间不动**；HTML 在消息落定后替换。

### 气泡与表格

全部规则以 `html[data-dsh-md-session="on"]` 作用域注入，禁用即失效：

- 助手气泡锚在 **AssistantMarkdown 根 div**：`[data-chat-flow-kind="assistant-step"] > [data-slot="conversation.chat.node"] > div`（行 → slot 锚点 → 消息根）。该根在流式（`data-streaming`）与历史中间 step 上同样存在，所以气泡不等落定；气泡因此同时包住 reasoning / images 子块。
- 不向 `[data-chat-flow-kind]` 行容器注入任何布局属性（行不是 flex 容器）：用户右对齐来自上游 `.userRow{align-items:flex-end}`，助手左对齐来自 `.body{flex-direction:column}` + 根 div 的 `width:fit-content`。
- **布局稳定化（流式跟随修复）**：气泡的几何（`padding:12px 16px`、`border` 宽度、`width:fit-content`、`max-width`、`box-sizing`、圆角）**恒定**挂在消息根上，与内容状态无关；只有 `background` / `border-color` 由内容条件化。流式内容从「无」到「有正文」时行高只增长内容高度，不再出现 padding/border/折行宽度造成的阶跃 —— 上游 `use-chat-reading` 会把尺寸突变触发的浏览器 scroll anchoring 补偿误判成读者滚动，挂起采样并停掉 `followingTail`，视图就会停在上一条回复。
- **只有存在可见内容才出气泡**：`root div:has(> body > *:not([hidden]):not(:empty))`（含可见 reasoning / 过程包装），并排除 `data-chat-group-part="reasoning"` 分区行。折叠思考、空 body（仅 tool-call）的 step 只有透明的恒定几何、没有可见气泡；流式期间一旦有正文或可见 reasoning 立即显形。
- 不设 `transform`、不给气泡根设 `overflow:hidden`，避免破坏 sticky 代码 banner；`.body` 的 16px gap 与折叠隐藏行为保持不变。
- 颜色取 `--dsw-alias-markdown-code-block`、`--dsw-alias-label-primary` 等主题变量，浅/深色自动适配。
- 表格统一边框 + 斑马纹（用户侧、内嵌 HTML、助手原生表格）；助手表格的边框/内边距**不依赖 settled 标记**，流式期已是真实 `<table>` 就先应用，落定瞬间不再整表增高。
- 宽表 `.md-table-wide` 的「破栏负 margin」在气泡内改为**气泡内横向滚动**（`overflow-x:auto`），不撑破页面宽度。

### 代码块复制按钮（GitHub 观感）

> 2026-12-15 负责人范围修订：**行内代码不再有任何复制入口**（不包裹、不注入按钮、无浮动层、无指针/键盘监听）；只处理围栏代码块，用户与助手同一观感。

- **用户消息（插件自渲染容器）**：`decorateUserCode` 只把每个 `pre` 包进 `display:block;position:relative` 的 `.dsh-md-copy-block`，并追加一个 24×24 的图标 `<button>`（真实 button，Tab 可达，aria-label「复制」）。行内 `code` 完全不动。按钮默认 `opacity:0;pointer-events:none`，`.dsh-md-copy-block:hover` 或 `:has(:focus-visible)` 时才显形；点击后换 ✓（`aria-label` 与视觉隐藏的 `aria-live` 播报「已复制」），1.4s 复位。包裹层会让 `pre` 误中 `.dsh-md-user :first-child/:last-child` 的外边距归零规则，CSS 显式按包裹前语义还原（首块无上 margin、末块无下 margin、中间 8px），所以包裹前后 `getBoundingClientRect` 一致。
- **助手消息（上游 React 树，零 DOM 改动、纯 CSS）**：上游 `CodeToolbar` 的 `[data-code-block-banner]` 里含语言标签、状态、自动换行按钮和复制按钮。作用域 CSS 收紧到上游代码块根 `.md-code-block`，用语义属性做三件事：① 包含 banner 的 sticky 外壳 `.md-code-block > :has(> [data-code-block-banner])` 设为 `display:contents`（不再占一行）；② banner 绝对定位到代码块右上角（`top/right:6px`），隐藏标题区（语言标签/文件名）、状态文本与原「非最后一个」按钮（自动换行控件）；③ 只留最后一个按钮（上游复制按钮），改成 24×24 图标按钮，默认隐藏，代码块根 `.md-code-block:has(> [data-code-block-content]):hover` / `:has(:focus-visible)` 时显形。**不注入第二个复制按钮**，复制行为、✓ 反馈（上游 1s）与剪贴板回退都沿用上游。
- **复制与反馈（用户侧）**：点击读 `pre > code` 的 `textContent`（只去掉 marked 渲染补的一个结尾换行），不含语言标签与按钮文字；`navigator.clipboard.writeText` 成功后按钮换成 ✓ 并播报「已复制」，1.4s 后复位。非安全上下文（例如 `http://192.168.x.x:3080`）没有 `navigator.clipboard`、或 API 被拒绝/同步抛错时，回退到临时 textarea + `document.execCommand('copy')`，并还原原选区/焦点；回退也失败才 `warn` 一次并保持按钮可再用。所有监听、定时器与用户消息里的按钮/包裹层都在 `dispose()` 里逐项移除，用户容器卸载后 DOM 恢复注入前形态。
- **无行内复制**：插件没有任何行内包裹层/浮动层/指针或键盘监听；CSS 不含 `dsh-md-copy-inline`/`dsh-md-copy-layer` 等选择器。助手行内代码没有任何复制按钮；用户行内代码保持原样文本选择与布局。
- **复制图标不遮挡代码文本**：用户消息把滚动视口（pre）右侧收窄 40px（`margin-right:40px`；包裹层补回代码块底色与圆角），按钮悬浮在右侧留白里，横向滚动仍发生在收窄后的 pre 内，长行不会滚到按钮下面；助手消息给 pre 加 `padding-right:40px`（上游默认 `white-space:pre-wrap`，文字在到达按钮前换行）。包裹前后 pre 的 top/height/行高不变，只有右侧留白。E2E 用 Range 文本 rect（先与滚动视口求交）断言按钮与任何可见代码文字不相交，覆盖用户/助手的短块（ssh hostname@ip，窄气泡）与长首行。
- **真实指针/键盘验收**：CDP `Input.dispatchMouseEvent` 悬停代码块 → 移动 ≥20 步（16-28ms/步）到复制图标 → 真实点击复制（用户/助手一致）；`Input.dispatchKeyEvent` 真实 Tab 聚焦复制按钮（`:focus-visible` 显形）→ Enter 复制；另断言悬停助手行内代码不出现任何按钮/浮层。

### XSS 白名单

- `ALLOWED_TAGS`：`a abbr b blockquote br caption code dd del details div dl dt em h1-h6 hr i img ins kbd li mark ol p pre q s samp small span strong sub summary sup table tbody td tfoot th thead tr u ul var wbr`。
- `ALLOWED_ATTR`：`href title alt src open align colspan rowspan scope datetime start reversed value cite dir lang width height`（无 `style`、无事件属性、无 `id/name/class`）。
- `FORBID_TAGS`：script/style/link/meta/base/iframe/object/embed/form/input/button/select/textarea/svg/math/template/noscript/video/audio/... 双保险。
- URI：`ALLOWED_URI_REGEXP` 仅 http(s)/mailto/相对/锚点；`afterSanitizeAttributes` 再校验 `href`、`src`（图片限 http(s)/`data:image` 位图 base64），并给链接补 `rel="noopener noreferrer"`。
- `ALLOW_DATA_ATTR`/`ALLOW_ARIA_ATTR` 关闭；无 sanitizer（或 marked 缺失）时回退为转义纯文本，绝不直出原文。

### 输入框 Markdown 格式工具栏 + Write / Preview

GitHub 评论框同款的编辑体验，落在 composer 上：

- **两个 overlay 槽入口，完全不接管编辑器**：格式工具栏注册进 `conversation.input.overlay`（`id=markdown-format-toolbar`，`order=996`），预览面板同槽（`id=markdown-preview`，`order=997`）；底部 `conversation.input.right` **不再注册**独立切换控件——Write/Preview 分段切换移进工具栏右侧。编辑器是 Lexical 0.49 的 `contenteditable`，本插件**不碰它的 DOM / 属性**，不 `display:none`，不用 `setDraft('')` 回填，也不拦 Enter——键盘/发送逻辑仍归上游。
- **插入只走宿主正规草稿通道**：每个按钮先用 `inputActions.captureInsertion()` 拿 revision 守卫过的选区（detect 坐标），用 `useInput(s => s.draft)` 的草稿文本算出替换计划，再调 `inputActions.insertText(text, span)`（宿主内部是 `$replaceDetectSpanWithText`，一次可撤销的纯文本编辑）。选区包含 `@` 引用卡片时**拒绝格式化**（避免替换掉卡片），只 warn 一次。宿主没有这两个 API（旧版本）时工具栏按钮禁用并 warn 一次。
- **行为**：粗体/斜体/行内代码有选区包裹 `**x**`/`*x*`/`` `x` ``，再次点击取消；无选区插入一对**空标记**（`**|**`、`*|*`、`` `|` ``、`[|](url)`，光标停在标记中间，直接打字即写进标记里），在标记中间再次点击同一按钮删除整对（斜体不会误删粗体的 `**`）；链接有选区生成 `[选区](url)`；引用/无序/有序/任务列表对选区各行加/去前缀（`> `、`- `、`1. `、`- [ ] `，跳过空行，toggle）；标题在当前行 H1 → H2 → H3 → 无 循环。所有操作只在宿主草稿里发生，**不触发发送**。
- **让位不遮挡正文**：工具栏固定**在卡片内容顶部**（不随附件出现下移），按自身实测高度给「卡片流式内容起点」写内联 `padding-top`（有附件时是附件条，没有时是 `[data-input-scroll]` 滚动盒），顺序永远是 **工具栏 → 附件 → 正文**。先快照原始内联值；**Preview 模式保留**让位区给预览切换行，只在卸载 / 结构不可用 / 门禁关闭时逐字节还原；`ResizeObserver` + `window.resize` 跟随卡片尺寸变化（`[data-slot]` 锚点是 `display:contents`，附件容器按「overlay 之后、滚动盒之前的第一个有布局盒子的元素」结构性识别，不依赖构建 hash 类名）。让位带高度（工具栏实测整数高度 + 6px）是 Write 让位 padding 与 Preview 让位区共用的整数真源：Preview 下工具栏已卸载（或旧节点已脱离文档）时沿用上次 Write 实测缓存，绝不重新测量失效节点；Preview 浮动头部高度 = 让位带 − `TOOLBAR_GAP_PX`（= 工具栏整像素高度），与 Write 工具栏等高、底部分隔线对齐，剩余的 6px 仍是下方留白，所以 Write↔Preview 往返时 composer 卡片 top/height 零跳动、顶部栏高度不变。
- **工具栏与卡片圆角贴合**：背景与卡片同色，顶部两角按卡片计算样式的 `border-top-left/right-radius` 动态写入（不硬编码像素），卡片圆角之外不会露出直角背景块；底部一条细分隔线与正文分开。
- **草稿一份，渲染一致**：Preview 只是把同一份 Markdown 过一遍 `renderUserMarkdown`（marked GFM → DOMPurify 强白名单），所以标题/列表/表格/代码块/链接与 `<details>`、`<kbd>` 等白名单 HTML 的表现与消息侧逐条一致。切换往返**逐字符不丢**，也不触发发送。Preview 模式下工具栏隐藏，但**让位 padding 保留**：预览面板只覆盖**正文区**（附件仍然可见），Write/Preview 切换行浮动在面板上方的让位区里（卡片顶部），不占正文高度；面板底部停在编辑器盒子底，不压发送按钮（单行草稿也不会被头部吃光）。Write/Preview 切换随预览面板头部保留——否则回不到 Write。
- **几何靠测量，不压发送按钮**：面板的 `top/height` 由「composer 卡片 → `[data-input-scroll]` 编辑器盒子」的 `getBoundingClientRect` 算出来写成内联样式，因此它只盖住编辑器区域，底部工具行（含发送按钮）始终可点。
- **焦点处理走正规通道**：进入 Preview 时若 `document.activeElement` 在 `[data-composer-input]` 内则 `blur()`；回到 Write / 插入成功后用 `input.for(actx).focus()`（上游 `SessionInput.focus`）把光标还给 Lexical，它会恢复上次的 selection。
- **状态按 `sessionId` 键控**：主会话与侧聊同时挂载时互不影响；store 表有上限（64）并做 LRU 淘汰。当前模式高亮由 `useSyncExternalStore` 驱动（`aria-pressed`），不存在「界面状态与内部状态不一致」的窗口。
- **门禁与降级**：`useAccess('session/prompt')` 为假或会话 `removed` 时整个入口不渲染；`phase !== 'plain'`（提交中）时格式按钮与切换入口禁用；找不到 `[data-composer-card]` / 编辑器盒子测不到尺寸时**零 DOM 静默关闭**，每个失败原因只 `warn` 一次。
- **预览里的链接**不就地导航（否则会把 GUI 换走），而是 `window.open(href, '_blank', 'noopener,noreferrer')`。

## 开发与验证

```bash
npm run check   # 语法检查（client.js / index.js / build / lib）
npm test        # 构建 + node:test（单元 + 真浏览器 E2E）
```

- `test/unit.test.mjs`：GFM 结构、管线顺序、白名单配置、URL 策略、apply/dispose、组件输出、bundle 形态。
- `test/browser.test.mjs`：无头 Chrome（`DSH_CHROME_PATH` 可覆盖路径；找不到时跳过）加载 `test/fixtures/harness.html`，验证 32 条 XSS payload 零执行、**跨文本节点混合 HTML（details+summary+kbd+md 加粗）**替换与逐字还原、**流式态/落定态两种气泡**、**折叠思考/空 body 不出可见气泡但几何恒定**、**可见 reasoning 已显形**、**布局稳定化（无内容→有正文时 padding/border 不变、高度增量仅来自内容）**、气泡对比度（WCAG ≥4.5）、**代码块复制按钮（只装饰 pre、行内无按钮、助手 GitHub CSS 观感、复制内容、反馈时序、不遮挡正文、卸载还原）**、宽表滚动、行容器布局不被注入、工具卡/按钮负向回归，并生成浅/深色气泡与复制按钮截图。
- `test/composer-format.test.mjs`：格式动作纯函数（包裹/取消、链接、行前缀 toggle、标题循环、空行/多行选区、引用卡片保护、坐标换算、执行器失败路径、中英文案）。
- `test/composer-preview.test.mjs`：Write/Preview 的模式状态机（幂等/订阅/LRU/sessionId 键控）、几何测量与失败关闭、焦点动作、格式工具栏渲染（9 按钮 + aria-label/tooltip/内联 SVG + 右侧切换）、让位 padding 的快照与还原、插入/包裹/行前缀/标题/降级、两个槽组件的渲染输出（空态不残留、门禁、静默降级）、`apply` 的槽注册与卸载可逆。用手写 Hook 运行时跑**真实组件函数**。
- `test/copy.test.mjs`：代码块复制按钮的 DOM 桩单测（`test/fixtures/dom-stub.mjs` 极简元素树）——只装饰 `pre`、行内代码零改动、幂等包裹/逐字节还原、复制成功与反馈时序、Promise 拒绝/API 缺失/同步抛错静默降级与 execCommand 回退、助手行内零按钮/零浮层/零监听、卸载还原、GitHub 观感 CSS 断言。
- `test/pointer.test.mjs`：无头 Chrome + CDP 真实交互——`Input.dispatchMouseEvent` 悬停用户/助手代码块后按 ≥20 步、每步 16-28ms 移到复制图标并真实按下/抬起复制；断言行内代码悬停无任何按钮/浮层；`Input.dispatchKeyEvent` 真实 Tab 聚焦复制按钮（`:focus-visible` 显形）+ Enter 复制（用户/助手一致）。
- `test/preview-browser.test.mjs`：无头 Chrome 加载 `test/fixtures/preview.html`（复刻 composer 语义锚点，**跑真实 client.js**：真 marked / 真 DOMPurify / 真组件 / 真 CSS，唯一替身是 React 与宿主草稿通道），逐条断言工具栏几何/键盘可达/插入/包裹/行前缀/标题循环/预览联动/发送/XSS/卸载，并校验 `test/artifacts/composer-toolbar-{light,dark,format,empty,attachments}.png` 与 `composer-preview-{light,dark,empty,short,attachments}.png`（截图是提交进仓库的证据，只在缺图或 `DSH_PREVIEW_SHOTS=1` 时重新生成，避免每次跑测试都改动被跟踪的二进制文件）。
- `node scripts/build.mjs`：把 `vendor/marked.umd.cjs`、`vendor/purify.cjs.js` 与 `lib/markdown-session.cjs` 内联成 classic script `client.js`（浏览器官网只共享 11 个静态模块，loader 不解析 bare 包；只有 `react` 走宿主静态表）。

### 需人工手测的步骤（真机）

1. Write 模式下输入框上方出现格式工具栏（9 个按钮 + 右侧 Write/Preview），正文不被遮挡，发送按钮仍可点。
2. 选中一段文字点 **B**：草稿变成 `**选中**`，工具栏下方正文立即同步；再点一次取消。无选区点 **B**：草稿变成 `****` 且光标停在两对 `**` 中间（直接打字即写进粗体），再点一次 **B** 删除整对标记。
3. 多行选区点列表按钮：每行加前缀；再点一次全部去掉；标题按钮在 H1→H2→H3→无 循环。
4. 给输入框加一张图片/文件附件：顺序应为 **工具栏 → 附件 → 正文**（工具栏固定卡片顶部、不随附件下移），附件不被工具栏压住。
5. 观察工具栏左右上角：应与卡片圆角贴合，**没有**直角深色块；工具栏底部有一条细分隔线。
6. 切到 **Preview**：工具栏隐藏、面板按消息渲染规则展示（GFM + `<details>`/`<kbd>`），切换行在卡片顶部让位区、附件仍可见、正文在下方；预览面板右上仍有 Write/Preview 可切回；发送按钮仍可点。
7. **只输入一行**再切 Preview：正文仍可见（不是只剩头部）；面板底部不越过编辑器盒子、不压发送按钮。
8. Preview 状态下点发送：提交的仍是原始 Markdown（消息气泡里按 Markdown 渲染）。
9. 禁用插件后刷新：工具栏 / 让位 padding / 附件条 padding 全部消失，输入框区域与原生完全一致。
10. 用户消息里的行内代码 hover/点击：没有任何复制按钮或浮层；文本选择与换行与之前一致。
11. 用户消息里的围栏代码块 hover：右上角出现 24×24 复制图标（无语言栏），点击后变 ✓、1.4s 复位；剪贴板内容等于代码原文（不含语言标签）。
12. 助手消息代码块 hover：语言标签、状态、自动换行控件消失、无语言栏高度，只剩右上角一个复制图标；Tab 可聚焦复制按钮（focus-visible 显形），Enter 可复制；点击后出现上游 ✓ 反馈，全程不出现第二个复制按钮。
13. 助手消息里的行内代码 hover/Tab：没有任何复制入口。在非安全上下文（如 `http://192.168.x.x:3080`）验证用户代码块复制：无 `navigator.clipboard` 时走 `execCommand` 回退并成功。

### 已知限制

- 助手侧 HTML 是**后处理**：流式期间仍显示字面文本，落定后替换。跨文本节点合并已覆盖 details/kbd/加粗混排；但若 HTML 块跨到受保护元素（代码块/思考块/KaTeX）或无法在父节点内闭合，整段保持字面显示。
- 极端情况下 React 重新渲染 settled 消息会覆盖后处理结果，下一个观察周期会重新处理。
- 空内容 / 折叠思考 / 仅 tool-call 的 step 保留 26px 透明恒定几何（无可见气泡，但占位）；这是「布局不突变」的代价，用来换掉流式跟随失效。
- 真机验收已完成（0.1.0）：用户侧 Markdown/HTML、助手侧跨节点 HTML、XSS 不弹窗、禁用可逆，以及「后台任务 + 多轮交错 + 长回复」下的流式跟随，均在真实 DSH Web GUI 上目视确认。
- 输入框格式工具栏 / Write / Preview 已完成负责人真机目视验收（0.2.0）。自动化证据是 `test/fixtures/preview.html` 的无头 Chrome 全量用例（25 条断言，含 6 个 Write↔Preview 往返几何一致场景：单行 / 多行 / 长草稿可滚动 / 空预览 / 带附件）+ 十二张截图；「需人工手测的步骤」保留作回归参考。工具栏与预览面板的 `position:absolute` 依赖上游 composer 卡片不裁剪浮层（该锚点本就是上游 popover 的宿主），若真机出现裁剪需改为 portal；让位依赖 `[data-input-scroll]` 仍是编辑器滚动盒、附件容器仍在 overlay 之后与滚动盒之前（上游结构改名会触发「测不到盒子 → 静默关闭」）。
- **无选区插入的是「空标记对」，不是占位文本**：上游 `InputActions` 只提供 `captureInsertion`（读选区）与 `insertText`（替换 revision 守卫过的区间），没有设置选区的 API（`SessionInput.focus()` 只恢复编辑器自己记住的 selection），所以「插入占位并选中占位」这条路走不通；改为插入 `**|**` / `*|*` / `` `|` `` / `[|](url)` 这类空标记对（GitHub 粗体按钮同款体验），光标就位、直接打字即可。代价：无选区插入是**两个撤销步骤**（撤销需按两次），且链接的 `(url)` 需要用户手动替换成真实地址。
- `@` 引用卡片在草稿里占 1 个 detect 字符、在草稿文本里占整段 `clipboardText`；插件在两套坐标间换算，但**跨卡片选区**的行前缀/包裹会被拒绝（否则会替换掉卡片本体），只 warn 一次。
- 代码复制按钮已完成负责人真机目视验收（0.2.0）。自动化证据是 DOM 桩单测 + 无头 Chrome E2E（70 checks）+ CDP 真实指针/键盘路径与 `test/artifacts/copy-buttons-{light,dark}.png`。助手代码块的 GitHub 改造依赖上游语义结构（块根 `.md-code-block` + `data-code-block-banner` 的最后一个 button 是复制按钮 + 块根有 `data-code-block-content` 直接子元素）；上游若调整 toolbar 顺序，最坏情况是复制按钮被隐藏（不会出现两个），届时需同步更新选择器。

## 第三方

| 包 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| [marked](https://github.com/markedjs/marked) | 16.4.2 | MIT | 用户消息 GFM → HTML |
| [DOMPurify](https://github.com/cure53/DOMPurify) | 3.4.17 | Apache-2.0 OR MPL-2.0 | 强白名单清洗 |

两者构建产物内联在 `client.js` 中，原始许可证见 `vendor/marked.LICENSE.md`、`vendor/purify.LICENSE`。

## License

MIT（见 [LICENSE](LICENSE)）。
