/**
 * dsh-markdown-session — shared runtime (browser bundle + node tests).
 *
 * 单包双半边里的「浏览器半边逻辑」。本文件被 scripts/build.mjs 拼进 client.js
 * 的模块闭包，同时被 test/*.test.mjs 直接 require 做纯逻辑单测。
 *
 * 设计要点（与 goal g-001 的调研结论一致）：
 *   1. 用户消息：shadow keyed 子槽 `conversation.user.text.node` key='text'
 *      （ui-conversation 注册 priority=100，我们用更低 priority 覆盖；keyed 槽同 key
 *      不同 priority 合法，最低 priority 渲染）。
 *      管线：marked(GFM) → DOMPurify 强白名单 → dangerouslySetInnerHTML。
 *   2. 助手消息：不接管 `conversation.chat.node`。DOM 后处理把「显示为字面文本的
 *      白名单 HTML」替换成清洗后的真实元素；只处理 settled（[data-text-interaction-source]）
 *      的 assistant-step 行，跳过 pre/code/思考块/代码块/KaTeX；替换记录可在卸载时还原。
 *   3. 所有消息内容一律视为不可信：白名单标签 + 白名单属性 + URI 策略 + afterSanitizeAttributes
 *      钩子（链接 rel、图片 src 限 http(s)/data:image）。没有 sanitizer 时一律不插入 HTML。
 *
 * UMD：node 下 module.exports = createMarkdownSession；浏览器 bundle 由 build 用
 * 局部 module 包一层后取出同一工厂。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.DshMarkdownSessionFactory = factory()
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function createMarkdownSessionModule() {
  'use strict'

  var PLUGIN_ID = 'dsh-markdown-session'
  var NS = PLUGIN_ID
  var ROOT_ATTR = 'data-dsh-md-session'
  var MARK_ATTR = 'data-dsh-md-html'
  var TEXT_NODE_SLOT = 'conversation.user.text.node'
  /** ui-conversation 用 100 注册 key='text'；更低 priority 覆盖（最低者渲染）。 */
  var SHADOW_PRIORITY = 90
  var DEBOUNCE_MS = 300
  var ASSISTANT_ROOT_SELECTOR = '[data-chat-flow-kind="assistant-step"] [data-text-interaction-source]'
  var SKIP_SELECTOR = [
    'pre', 'code', 'textarea', 'script', 'style', 'noscript', 'svg', 'math',
    '[data-code-block-content]', '[data-variant="think"]',
    '[' + MARK_ATTR + ']', '[contenteditable="true"]',
    '.katex', '.katex-display',
  ].join(', ')
  var SKIP_TAGS = {
    PRE: 1, CODE: 1, TEXTAREA: 1, SCRIPT: 1, STYLE: 1, NOSCRIPT: 1,
    SVG: 1, MATH: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, TEMPLATE: 1, CANVAS: 1,
  }

  /* ---- 输入框 Markdown 格式工具栏 + Write / Preview（GitHub 评论框同款）---- */
  /** 格式工具栏与预览面板都注册进 composer 卡片内的浮层列表槽。 */
  var PREVIEW_SLOT = 'conversation.input.overlay'
  var PREVIEW_ID = 'markdown-preview'
  var TOOLBAR_ID = 'markdown-format-toolbar'
  var PREVIEW_ORDER = 997
  /** 工具栏 order 与预览面板（997）协调：先挂工具栏，再挂预览面板。 */
  var TOOLBAR_ORDER = 996
  var MODE_WRITE = 'write'
  var MODE_PREVIEW = 'preview'
  /** 上游语义锚点（composer 卡片 / 编辑器滚动盒 / contenteditable 本身）。 */
  var COMPOSER_CARD_SELECTOR = '[data-composer-card]'
  var COMPOSER_BOX_SELECTOR = '[data-input-scroll]'
  var COMPOSER_INPUT_SELECTOR = '[data-composer-input]'
  /** 按 sessionId 保存模式的上限（主会话 / 侧聊 / 切换过的历史会话）。 */
  var MODE_STORE_LIMIT = 64
  /** 工具栏与编辑器正文之间的呼吸间距（px）。 */
  var TOOLBAR_GAP_PX = 6
  /** 量不到工具栏高度时的兜底高度（px，只有布局未完成时才会用到）。 */
  var TOOLBAR_FALLBACK_HEIGHT = 30
  /** 9 个格式动作（顺序与验收判据一致：标题/粗体/斜体/行内代码/引用/链接/无序/有序/任务）。 */
  var TOOL_ACTIONS = ['heading', 'bold', 'italic', 'code', 'quote', 'link', 'unordered', 'ordered', 'task']
  /** 竖线分组：链接组之后是列表组（GitHub 同款）。 */
  var TOOL_SEPARATOR_AFTER = { link: true }

  /* ---- 会话消息代码复制按钮（用户消息真实按钮 + 助手消息 body 浮动层）----
     非侵入原则：
       - 用户消息的内容由插件自己渲染（dangerouslySetInnerHTML），可以在容器内做后处理
         （与既有 decorateUserTables 同款），但只在插件拥有的 DOM 上加包裹/按钮；
       - 助手消息是上游 React 管理的树，只允许 body 浮动层 + 事件委托，绝不包裹/改属性，
         因此这里没有任何「给 code 加 tabindex / class」的写法。 ---- */
  /** 复制按钮（真实 <button>，插件注入）。 */
  var COPY_ATTR = 'data-dsh-md-copy'
  /** 行内代码包裹层（只用于用户消息；绝对定位按钮，不影响行高/折行）。 */
  var COPY_INLINE_ATTR = 'data-dsh-md-copy-inline'
  /** 围栏代码块包裹层（只用于用户消息；按钮压在角落，不撑高代码块）。 */
  var COPY_BLOCK_ATTR = 'data-dsh-md-copy-block'
  /** 助手消息的 body 浮动层。 */
  var COPY_LAYER_ATTR = 'data-dsh-md-copy-layer'
  var COPY_COPIED_ATTR = 'data-copied'
  /** 「已复制」反馈停留时长（ms）。 */
  var COPY_FEEDBACK_MS = 1400
  /** 指针离开代码后延迟隐藏浮动按钮（ms），给「移到按钮上」留时间。 */
  var COPY_HIDE_DELAY_MS = 240
  /** 用户消息行内按钮离代码较远（气泡右内边距），移动过去需要更长一点的时间。 */
  var COPY_INLINE_HIDE_MS = 600
  /** 行内/浮动按钮的基准尺寸（px，与 CSS 一致；用于定位与视口夹取）。 */
  var COPY_BUTTON_WIDTH = 16
  var COPY_BUTTON_HEIGHT = 18
  /** 复制文案（随 <html lang> 本地化）。 */
  var COPY_LABELS = {
    zh: { copy: '复制', copied: '已复制' },
    en: { copy: 'Copy', copied: 'Copied' },
  }
  /** 静态图标（可信常量；只写进插件自己创建的 span，不经过消息 HTML 与 sanitizer）。 */
  var COPY_ICON_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>'
  var CHECK_ICON_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'

  /** 可见文案：Write / Preview 两个词在两种语言下都保持 GitHub 原文，其余提示本地化。 */
  var PREVIEW_COPY = {
    zh: {
      write: 'Write',
      preview: 'Preview',
      group: '编辑模式',
      hintWrite: '切回编写，草稿原文保持不变',
      hintPreview: '预览渲染效果，不改变草稿、不触发发送',
      empty: '还没有可预览的内容：先在 Write 里输入。',
      region: '草稿预览',
      table: 'Markdown 表格',
    },
    en: {
      write: 'Write',
      preview: 'Preview',
      group: 'Editing mode',
      hintWrite: 'Back to writing; the draft stays untouched',
      hintPreview: 'Preview the rendered draft without changing it',
      empty: 'Nothing to preview yet — write something in Write first.',
      region: 'Draft preview',
      table: 'Markdown table',
    },
  }

  /**
   * 格式工具栏文案。
   * 无选区时插入的是「空标记对」（`**|**`），没有占位文本可本地化；
   * 只有链接的 URL 占位（`[|](url)` 里的 `url`）按语义保留。
   */
  var FORMAT_COPY = {
    zh: {
      group: 'Markdown 格式',
      tools: {
        heading: { label: '标题', hint: '标题：当前行在 H1 → H2 → H3 → 无 之间循环' },
        bold: { label: '粗体', hint: '粗体：选中文字加粗；无选区时插入 **|**（光标在标记中间）' },
        italic: { label: '斜体', hint: '斜体：选中文字倾斜；无选区时插入 *|*（光标在标记中间）' },
        code: { label: '行内代码', hint: '行内代码：选中文字用反引号包裹；无选区时插入 `|`' },
        quote: { label: '引用', hint: '引用：对选区各行加“> ”前缀，再次点击取消' },
        link: { label: '链接', hint: '链接：选中文字生成 [文字](url)，无选区时插入 [|](url)' },
        unordered: { label: '无序列表', hint: '无序列表：对选区各行加“- ”前缀，再次点击取消' },
        ordered: { label: '有序列表', hint: '有序列表：对选区各行加“1. ”前缀，再次点击取消' },
        task: { label: '任务列表', hint: '任务列表：对选区各行加“- [ ] ”前缀，再次点击取消' },
      },
      placeholders: { url: 'url' },
      refusedChip: '选区包含引用卡片，已跳过格式化以保护引用内容。',
      refusedChannel: '宿主未提供 insertText 草稿通道，格式工具栏已降级为只读。',
      refusedInsert: '宿主拒绝了这次插入（草稿已变化或正在发送）。',
    },
    en: {
      group: 'Markdown formatting',
      tools: {
        heading: { label: 'Heading', hint: 'Heading: cycles H1 → H2 → H3 → none on the current line' },
        bold: { label: 'Bold', hint: 'Bold: wraps the selection; inserts **|** (caret in the middle) when collapsed' },
        italic: { label: 'Italic', hint: 'Italic: wraps the selection; inserts *|* (caret in the middle) when collapsed' },
        code: { label: 'Inline code', hint: 'Inline code: wraps the selection in backticks; inserts `|` when collapsed' },
        quote: { label: 'Quote', hint: 'Quote: prefixes every selected line with “> ”, click again to remove' },
        link: { label: 'Link', hint: 'Link: [text](url) from the selection, or [|](url) when collapsed' },
        unordered: { label: 'Bulleted list', hint: 'Bulleted list: prefixes every selected line with “- ”, click again to remove' },
        ordered: { label: 'Numbered list', hint: 'Numbered list: prefixes every selected line with “1. ”, click again to remove' },
        task: { label: 'Task list', hint: 'Task list: prefixes every selected line with “- [ ] ”, click again to remove' },
      },
      placeholders: { url: 'url' },
      refusedChip: 'The selection contains a reference chip, so formatting was skipped to protect it.',
      refusedChannel: 'The host exposes no insertText draft channel; the formatting toolbar is read-only.',
      refusedInsert: 'The host refused this insertion (the draft changed or is being sent).',
    },
  }

  /* ------------------------------------------------------------------ */
  /* 白名单与 URL 策略（纯函数）                                          */
  /* ------------------------------------------------------------------ */

  /**
   * 允许出现在消息里的元素（GFM 渲染产物 + 受限内嵌 HTML）。
   * 不含 script/iframe/object/embed/form/input/button/select/textarea/svg/math。
   */
  var ALLOWED_TAGS = [
    'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'dd', 'del', 'details',
    'div', 'dl', 'dt', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img',
    'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'small', 'span',
    'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
    'tr', 'u', 'ul', 'var', 'wbr',
  ]

  /** 允许的属性（全部为展示属性；不含 style、事件属性、id、name、class，避免 CSS 注入与 DOM clobbering）。 */
  var ALLOWED_ATTR = [
    'href', 'title', 'alt', 'src', 'open', 'align', 'colspan', 'rowspan', 'scope',
    'datetime', 'start', 'reversed', 'value', 'cite', 'dir', 'lang', 'width', 'height',
  ]

  /** 显式拒绝（与白名单互为双保险；DOMPurify 默认也会拦其中大部分）。 */
  var FORBID_TAGS = [
    'script', 'style', 'link', 'meta', 'base', 'iframe', 'object', 'embed', 'form',
    'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'svg', 'math',
    'template', 'noscript', 'frame', 'frameset', 'applet', 'audio', 'video', 'source',
    'track', 'canvas', 'map', 'area', 'portal', 'dialog', 'slot', 'animate', 'set',
  ]

  var FORBID_ATTR = [
    'style', 'srcset', 'srcdoc', 'formaction', 'xlink:href', 'xmlns', 'xmlns:xlink',
    'onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'ontoggle', 'onbegin',
    'onend', 'onstart', 'onrepeat', 'background', 'poster', 'ping', 'target', 'id', 'name',
  ]

  /**
   * 只放行 http(s)、mailto、以及相对/锚点 URL（首字符非字母，或「字母开头但随后不是
   * scheme 冒号」）。javascript:/vbscript:/data:(非图片)/file:/blob: 一律不匹配。
   */
  var SAFE_URI_REGEXP = /^(?:(?:https?|mailto):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

  function normalizeUrl(value) {
    return String(value == null ? '' : value)
      .replace(/[\u0000-\u0020\u007f-\u009f\u200b-\u200d\ufeff]/g, '')
  }

  function schemeOf(value) {
    var match = /^([a-z][a-z0-9+.\-]*):/i.exec(normalizeUrl(value))
    return match === null ? '' : match[1].toLowerCase()
  }

  /** href 策略：https?/mailto/相对/锚点。 */
  function isSafeHref(value) {
    var normalized = normalizeUrl(value)
    if (normalized === '') return false
    var scheme = schemeOf(normalized)
    if (scheme === '') return true
    return scheme === 'http' || scheme === 'https' || scheme === 'mailto'
  }

  /** img src 策略：https?/相对/data:image(位图 base64)；data:image/svg+xml 明确拒绝。 */
  function isSafeImageSrc(value) {
    var normalized = normalizeUrl(value)
    if (normalized === '') return false
    var scheme = schemeOf(normalized)
    if (scheme === '') return true
    if (scheme === 'http' || scheme === 'https') return true
    if (scheme === 'data') {
      return /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i.test(normalized)
    }
    return false
  }

  var ALLOWED_TAG_SET = Object.create(null)
  for (var tagIndex = 0; tagIndex < ALLOWED_TAGS.length; tagIndex++) {
    ALLOWED_TAG_SET[ALLOWED_TAGS[tagIndex]] = 1
  }

  var TAG_PROBE = /<\/?([a-z][a-z0-9-]*)(?:\s[^<>]*)?>/gi

  /** 文本里是否出现白名单标签（决定是否值得解析；非白名单标签保持字面文本）。 */
  function hasWhitelistTag(text) {
    if (typeof text !== 'string' || text.indexOf('<') === -1) return false
    TAG_PROBE.lastIndex = 0
    var match
    while ((match = TAG_PROBE.exec(text)) !== null) {
      if (ALLOWED_TAG_SET[match[1].toLowerCase()] === 1) return true
    }
    return false
  }

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function childElements(node) {
    var out = []
    if (node === null || node === undefined || !node.childNodes) return out
    for (var index = 0; index < node.childNodes.length; index++) {
      if (node.childNodes[index].nodeType === 1) out.push(node.childNodes[index])
    }
    return out
  }

  /* ------------------------------------------------------------------ */
  /* Write / Preview 模式状态（纯函数：不碰 DOM、不碰编辑器）              */
  /* ------------------------------------------------------------------ */

  function normalizeMode(value) {
    return value === MODE_PREVIEW ? MODE_PREVIEW : MODE_WRITE
  }

  /**
   * 一个会话一份的编辑模式小 store。
   * 快照是 `'write' | 'preview'` 字符串（稳定原始值，适合 useSyncExternalStore），
   * 另外挂一个「本会话 composer 卡片」句柄供预览面板测量编辑器盒子。
   * @returns {object} getSnapshot/subscribe/setMode/toggle/attachHost/getHost
   */
  function createModeStore() {
    var mode = MODE_WRITE
    var host = null
    var listeners = []

    function notify() {
      var snapshot = listeners.slice()
      for (var index = 0; index < snapshot.length; index++) {
        try { snapshot[index]() } catch (error) { /* 单个订阅者失败不影响其它 */ }
      }
    }

    function getSnapshot() { return mode }

    function subscribe(listener) {
      if (typeof listener !== 'function') return function () {}
      listeners.push(listener)
      var active = true
      return function () {
        if (!active) return
        active = false
        var index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    }

    /** @returns 归一化后的新模式（同模式为幂等，不通知） */
    function setMode(next) {
      var normalized = normalizeMode(next)
      if (normalized === mode) return mode
      mode = normalized
      notify()
      return mode
    }

    function toggle() {
      return setMode(mode === MODE_PREVIEW ? MODE_WRITE : MODE_PREVIEW)
    }

    function attachHost(element) { host = element === undefined ? null : element; return host }
    function getHost() { return host }

    return {
      getSnapshot: getSnapshot,
      subscribe: subscribe,
      setMode: setMode,
      toggle: toggle,
      attachHost: attachHost,
      getHost: getHost,
      get mode() { return mode },
      get listenerCount() { return listeners.length },
    }
  }

  /**
   * 按 sessionId 键控的模式 store 表（主会话与侧聊并挂时互不影响）。
   * 命中时把条目移到 Map 末尾（近似 LRU），超过上限淘汰最久未使用的一条。
   */
  function createModeRegistry() {
    var entries = new Map()

    function keyOf(sessionId) {
      var key = sessionId === null || sessionId === undefined ? '' : String(sessionId)
      return key === '' ? 'session:unknown' : key
    }

    function forSession(sessionId) {
      var key = keyOf(sessionId)
      var existing = entries.get(key)
      if (existing !== undefined) {
        entries.delete(key)
        entries.set(key, existing)
        return existing
      }
      var store = createModeStore()
      entries.set(key, store)
      while (entries.size > MODE_STORE_LIMIT) {
        var oldest = entries.keys().next()
        if (oldest.done === true) break
        entries.delete(oldest.value)
      }
      return store
    }

    return {
      for: forSession,
      get size() { return entries.size },
      clear: function () { entries.clear() },
    }
  }

  /**
   * 测量本 composer 的编辑器盒子（相对 composer 卡片左上角）。
   * 只读：getBoundingClientRect + querySelector，不改任何上游节点。
   * @param card - composer 卡片元素（我们的切换控件通过 closest 拿到）
   * @returns {{ top: number, height: number, editor: Element } | null}
   */
  function measureComposerBox(card) {
    try {
      if (card === null || card === undefined) return null
      if (typeof card.querySelector !== 'function' || typeof card.getBoundingClientRect !== 'function') return null
      var editor = card.querySelector(COMPOSER_BOX_SELECTOR)
      if (editor === null || editor === undefined) editor = card.querySelector(COMPOSER_INPUT_SELECTOR)
      if (editor === null || editor === undefined) return null
      if (typeof editor.getBoundingClientRect !== 'function') return null
      var cardRect = card.getBoundingClientRect()
      var editorRect = editor.getBoundingClientRect()
      if (cardRect === null || cardRect === undefined) return null
      if (editorRect === null || editorRect === undefined) return null
      var top = Math.round(editorRect.top - cardRect.top)
      var height = Math.round(editorRect.height)
      if (!(height > 0) || !(top >= 0)) return null
      return { top: top, height: height, editor: editor }
    } catch (error) {
      return null
    }
  }

  /**
   * 测量 **正文**（contenteditable）相对 composer 卡片的盒子。
   * 它是「编辑器盒子」去掉顶部让位 padding 之后的部分，供预览面板把
   * 「让位区 + 正文区」一起盖住时做坐标换算（见 PreviewPanel）。
   * 只读：getBoundingClientRect + querySelector。
   * @returns {{ top: number, height: number, input: Element } | null}
   */
  function measureComposerContentBox(card) {
    try {
      if (card === null || card === undefined) return null
      if (typeof card.querySelector !== 'function' || typeof card.getBoundingClientRect !== 'function') return null
      var input = card.querySelector(COMPOSER_INPUT_SELECTOR)
      if (input === null || input === undefined) return null
      if (typeof input.getBoundingClientRect !== 'function') return null
      var cardRect = card.getBoundingClientRect()
      var inputRect = input.getBoundingClientRect()
      if (cardRect === null || cardRect === undefined) return null
      if (inputRect === null || inputRect === undefined) return null
      var top = Math.round(inputRect.top - cardRect.top)
      var height = Math.round(inputRect.height)
      if (!(height > 0) || !(top >= 0)) return null
      return { top: top, height: height, input: input }
    } catch (error) {
      return null
    }
  }

  /** 元素自己有没有布局盒子（display:contents 的槽锚点 rect 为零，需要下钻）。 */
  function laidOutBoxOf(element) {
    try {
      if (element === null || element === undefined || typeof element.getBoundingClientRect !== 'function') return null
      var rect = element.getBoundingClientRect()
      if (rect === null || rect === undefined) return null
      var height = Number(rect.height)
      if (!isFinite(height) || height <= 0) return null
      return rect
    } catch (error) {
      return null
    }
  }

  /**
   * 在一个槽锚点里找第一个有布局盒子的后代（`display:contents` 的 `[data-slot]`
   * 包装本身没有尺寸，真正的附件条/附件项是它的子元素）。
   * @param element - 起始元素
   * @param depth - 递归深度上限（防御异常结构）
   * @returns 有非零高度的元素或 null
   */
  function firstLaidOutElement(element, depth) {
    if (laidOutBoxOf(element) !== null) return element
    var level = depth === undefined ? 0 : depth
    if (level >= 4) return null
    var children = element !== null && element !== undefined ? element.children : null
    if (children === null || children === undefined) return null
    for (var index = 0; index < children.length; index++) {
      var found = firstLaidOutElement(children[index], level + 1)
      if (found !== null) return found
    }
    return null
  }

  /**
   * 卡片流式内容的起点：`[data-composer-overlay]` 之后、`[data-input-scroll]` 之前，
   * 第一个真正占位的元素（通常是附件条 `rail`，没有附件时就是编辑器滚动盒本身）。
   * 工具栏固定在它的顶端（= 卡片内容顶部），让位 padding 也加在它身上：
   * 这样附件出现在工具栏**下方**，正文再往下，顺序永远是 工具栏 → 附件 → 正文。
   * 只读结构关系（元素子节点顺序 + display:contents 下钻），不依赖构建 hash 类名。
   * @returns {Element | null} 流式起点元素
   */
  function findComposerFlowStart(card, scroll) {
    try {
      if (card === null || card === undefined) return scroll === undefined ? null : scroll
      var children = card.children
      if (children === null || children === undefined) return scroll === undefined ? null : scroll
      for (var index = 0; index < children.length; index++) {
        var child = children[index]
        if (child === scroll) break
        if (child === null || child === undefined) continue
        // 跳过绝对定位的 overlay 锚点（没有 data 语义时按位置关系也不碍事：它没有布局盒子）
        if (typeof child.getAttribute === 'function' && child.getAttribute('data-composer-overlay') !== null) continue
        var candidate = firstLaidOutElement(child)
        if (candidate !== null) return candidate
      }
      return scroll === undefined ? null : scroll
    } catch (error) {
      return scroll === undefined ? null : scroll
    }
  }

  /** 流式起点元素相对卡片顶部的偏移（px，取整）；量不到返回 null。 */
  function measureFlowTop(card, flow) {
    try {
      if (card === null || card === undefined || flow === null || flow === undefined) return null
      if (typeof card.getBoundingClientRect !== 'function' || typeof flow.getBoundingClientRect !== 'function') return null
      var cardRect = card.getBoundingClientRect()
      var flowRect = flow.getBoundingClientRect()
      if (cardRect === null || cardRect === undefined || flowRect === null || flowRect === undefined) return null
      var top = Math.round(flowRect.top - cardRect.top)
      if (!(top >= 0)) return null
      return top
    } catch (error) {
      return null
    }
  }

  /**
   * 进入 Preview 时把焦点从 contenteditable 上撤下来（只 blur，不改编辑器任何属性）。
   * @param activeElement - 通常是 document.activeElement
   * @returns 是否真的 blur 了编辑器
   */
  function blurActiveComposerInput(activeElement) {
    try {
      if (activeElement === null || activeElement === undefined) return false
      if (typeof activeElement.closest !== 'function') return false
      if (activeElement.closest(COMPOSER_INPUT_SELECTOR) === null) return false
      if (typeof activeElement.blur !== 'function') return false
      activeElement.blur()
      return true
    } catch (error) {
      return false
    }
  }

  /**
   * 编辑器盒子尺寸变化时回调（预览面板要一直贴着它）。
   * @param editor - 被观察元素
   * @param onChange - 变化回调
   * @param ResizeObserverCtor - ResizeObserver 构造器（可缺省）
   * @param targetWindow - 用于 resize 兜底监听的 window（可缺省）
   * @returns 一次性 dispose 函数（逆序摘监听）
   */
  function observeComposerResize(editor, onChange, ResizeObserverCtor, targetWindow) {
    var cleanups = []
    if (typeof onChange !== 'function') return function () {}
    var handler = function () {
      try { onChange() } catch (error) { /* 测量失败保持上一次几何 */ }
    }
    if (typeof ResizeObserverCtor === 'function' && editor !== null && editor !== undefined && typeof editor === 'object') {
      try {
        var observer = new ResizeObserverCtor(handler)
        observer.observe(editor)
        cleanups.push(function () { try { observer.disconnect() } catch (error) { /* 已断开 */ } })
      } catch (error) { /* 不支持时退回 resize 监听 */ }
    }
    if (targetWindow !== null && targetWindow !== undefined && typeof targetWindow.addEventListener === 'function') {
      try {
        targetWindow.addEventListener('resize', handler)
        cleanups.push(function () {
          try { targetWindow.removeEventListener('resize', handler) } catch (error) { /* 已移除 */ }
        })
      } catch (error) { /* 无 window 时忽略 */ }
    }
    return function () {
      for (var index = cleanups.length - 1; index >= 0; index--) {
        try { cleanups[index]() } catch (error) { /* 逐项尽力而为 */ }
      }
      cleanups = []
    }
  }

  /* ------------------------------------------------------------------ */
  /* Markdown 格式动作（纯函数：只算文本，不碰 DOM / 编辑器）             */
  /* ------------------------------------------------------------------ */

  /** 包裹类动作的标记（无选区时插入一对空标记，光标停在中间）。 */
  var WRAP_SPECS = {
    bold: { marker: '**' },
    italic: { marker: '*' },
    code: { marker: '`' },
  }
  var TASK_PREFIX_RE = /^[-*+]\s+\[[ xX]\]\s+/
  var LIST_PREFIX_RE = /^[-*+]\s+/
  var ORDERED_PREFIX_RE = /^\d+[.)]\s+/
  var QUOTE_PREFIX_RE = /^>\s?/
  var HEADING_PREFIX_RE = /^(#{1,6})\s+/

  function repeatChar(char, count) {
    var out = ''
    for (var index = 0; index < count; index++) out += char
    return out
  }

  function clampOffset(value, length) {
    var number = Number(value)
    if (!isFinite(number)) return 0
    if (number < 0) return 0
    if (number > length) return length
    return Math.floor(number)
  }

  /** 光标所在行的行首偏移。 */
  function lineStartOf(text, offset) {
    var at = clampOffset(offset, text.length)
    var index = text.lastIndexOf('\n', at - 1)
    return index < 0 ? 0 : index + 1
  }

  /** 光标所在行的行尾偏移（不含换行符）。 */
  function lineEndOf(text, offset) {
    var at = clampOffset(offset, text.length)
    var index = text.indexOf('\n', at)
    return index < 0 ? text.length : index
  }

  /**
   * 选区覆盖的行区间。选区终点恰好落在下一行行首时，最后一行不计入
   * （与 GitHub 一致：拖到行首不会把下一行也加上前缀）。
   */
  function selectedLineRange(text, start, end) {
    var from = lineStartOf(text, start)
    var to
    if (end > start && end === lineStartOf(text, end) && end > 0 && text.charAt(end - 1) === '\n') {
      to = lineEndOf(text, end - 1)
    } else {
      to = lineEndOf(text, Math.max(start, end))
    }
    return { from: from, to: to }
  }

  /** 选区（草稿坐标系）是否与任何引用卡片相交；空区间落在卡片内部也算。 */
  function rangeIntersectsChip(start, end, occurrences) {
    if (occurrences === null || occurrences === undefined || occurrences.length === 0) return false
    for (var index = 0; index < occurrences.length; index++) {
      var item = occurrences[index]
      if (item === null || item === undefined) continue
      var occStart = Number(item.offset)
      var occLength = Number(item.length)
      if (!isFinite(occStart) || !isFinite(occLength) || occLength <= 0) continue
      var occEnd = occStart + occLength
      if (occEnd > start && occStart < end) return true
      if (start === end && start > occStart && start < occEnd) return true
    }
    return false
  }

  /**
   * 草稿坐标（clipboard 投影）→ detect 坐标。
   * 每个引用卡片在 detect 投影里只占 1 个字符（U+FFFC），因此卡片之后的
   * 偏移要减去累计膨胀量。没有卡片时是恒等映射。
   */
  function clipboardOffsetToDetect(offset, occurrences) {
    var at = Number(offset)
    if (!isFinite(at)) at = 0
    if (occurrences === null || occurrences === undefined || occurrences.length === 0) return at
    var delta = 0
    for (var index = 0; index < occurrences.length; index++) {
      var item = occurrences[index]
      var occStart = Number(item.offset)
      var occLength = Number(item.length)
      if (!isFinite(occStart) || !isFinite(occLength) || occLength <= 0) continue
      if (at <= occStart) return at - delta
      if (at < occStart + occLength) return occStart - delta
      delta += occLength - 1
    }
    return at - delta
  }

  /**
   * detect 坐标 → 草稿坐标（clipboard 投影），是上面的逆映射。
   * 端点落在卡片内部时按卡片边界收敛（选区端点不会切开卡片）。
   */
  function detectOffsetToClipboard(offset, occurrences) {
    var at = Number(offset)
    if (!isFinite(at)) at = 0
    if (occurrences === null || occurrences === undefined || occurrences.length === 0) return at
    var delta = 0
    for (var index = 0; index < occurrences.length; index++) {
      var item = occurrences[index]
      var occStart = Number(item.offset)
      var occLength = Number(item.length)
      if (!isFinite(occStart) || !isFinite(occLength) || occLength <= 0) continue
      var detectStart = occStart - delta
      if (at <= detectStart) return at + delta
      if (at <= detectStart + 1) return occStart + (at - detectStart) * occLength
      delta += occLength - 1
    }
    return at + delta
  }

  /** 取出一行的可去除前缀；返回 { prefixLen } 或 null。 */
  function linePrefixOf(line, action) {
    var match = null
    if (action === 'quote') match = line.match(QUOTE_PREFIX_RE)
    else if (action === 'task') match = line.match(TASK_PREFIX_RE)
    else if (action === 'ordered') match = line.match(ORDERED_PREFIX_RE)
    else if (action === 'unordered') {
      if (TASK_PREFIX_RE.test(line)) return null
      match = line.match(LIST_PREFIX_RE)
    }
    if (match === null) return null
    return { prefixLen: match[0].length }
  }

  function linePrefixFor(action) {
    if (action === 'quote') return '> '
    if (action === 'unordered') return '- '
    if (action === 'ordered') return '1. '
    if (action === 'task') return '- [ ] '
    return ''
  }

  /** 行前缀 toggle：全选行都带前缀 → 全部去掉；否则给缺前缀的非空行补上。 */
  function planLinePrefix(draft, start, end, action) {
    var range = selectedLineRange(draft, start, end)
    var block = draft.slice(range.from, range.to)
    var lines = block.split('\n')
    var collapsed = start === end
    var infos = []
    var index
    for (index = 0; index < lines.length; index++) infos.push(linePrefixOf(lines[index], action))
    var allPrefixed = true
    var anyLine = false
    for (index = 0; index < lines.length; index++) {
      if (!collapsed && lines[index].trim() === '') continue
      anyLine = true
      if (infos[index] === null) allPrefixed = false
    }
    if (!anyLine) allPrefixed = false
    var prefix = linePrefixFor(action)
    var next = []
    for (index = 0; index < lines.length; index++) {
      var line = lines[index]
      var info = infos[index]
      if (allPrefixed) {
        next.push(info === null ? line : line.slice(info.prefixLen))
        continue
      }
      if (!collapsed && line.trim() === '') {
        next.push(line)
        continue
      }
      if (info !== null) {
        next.push(line)
        continue
      }
      next.push(prefix + line)
    }
    var text = next.join('\n')
    if (text === block) return { kind: 'noop', reason: 'unchanged' }
    return { kind: 'replace', start: range.from, end: range.to, text: text }
  }

  /** 标题级别循环：无 → H1 → H2 → H3 → 无（只改当前行的前缀）。 */
  function planHeading(draft, at) {
    var from = lineStartOf(draft, at)
    var to = lineEndOf(draft, at)
    var line = draft.slice(from, to)
    var match = line.match(HEADING_PREFIX_RE)
    var level = match === null ? 0 : match[1].length
    var prefixLen = match === null ? 0 : match[0].length
    var nextLevel = level <= 0 ? 1 : level === 1 ? 2 : level === 2 ? 3 : 0
    var nextPrefix = nextLevel === 0 ? '' : repeatChar('#', nextLevel) + ' '
    return { kind: 'replace', start: from, end: from + prefixLen, text: nextPrefix }
  }

  /** 斜体的单星号不要和粗体的双星号混在一起（否则会把 **x** 判成 *x*）。 */
  function starIsIsolated(draft, marker, from, to) {
    if (marker !== '*') return true
    if (from > 0 && draft.charAt(from - 1) === '*') return false
    if (to < draft.length && draft.charAt(to) === '*') return false
    return true
  }

  /**
   * 光标是否正好落在一对**空标记**里（无选区插入后的位置），用于第二次点击 toggle 掉整对标记。
   *
   * 关键：必须要求「恰好一对」标记（外侧不是同字符），否则斜体 `*` 会把粗体的 `**` 当成一对
   * `*` 删掉——`**|**` 点斜体必须保留粗体标记。
   * @returns {{start:number,end:number}|null} 需要整体删除的区间
   */
  function findEmptyMarkerPair(draft, at, marker) {
    var char = marker.charAt(0)
    var before = draft.slice(0, at)
    var after = draft.slice(at)
    // ① 光标在一对标记中间：**|**
    if (before.slice(-marker.length) === marker && after.slice(0, marker.length) === marker) {
      var openAt = at - marker.length
      var isolatedOpen = openAt <= 0 || draft.charAt(openAt - 1) !== char
      var isolatedClose = after.length <= marker.length || after.charAt(marker.length) !== char
      if (isolatedOpen && isolatedClose) return { start: openAt, end: at + marker.length }
    }
    // ② 光标紧跟在一对空标记之后：****|
    if (before.slice(-(marker.length * 2)) === marker + marker) {
      var pairStart = at - marker.length * 2
      var isolatedStart = pairStart <= 0 || draft.charAt(pairStart - 1) !== char
      var isolatedEnd = after.length === 0 || after.charAt(0) !== char
      if (isolatedStart && isolatedEnd) return { start: pairStart, end: at }
    }
    return null
  }

  /** 包裹类动作：有选区包裹/取消；无选区先用两次 insertText 摆出「空标记对」（光标在中间）。 */
  function planWrap(action, draft, start, end) {
    var spec = WRAP_SPECS[action]
    var marker = spec.marker
    if (end > start) {
      var selected = draft.slice(start, end)
      if (selected.length > marker.length * 2
        && selected.slice(0, marker.length) === marker
        && selected.slice(-marker.length) === marker) {
        return { kind: 'replace', start: start, end: end, text: selected.slice(marker.length, selected.length - marker.length) }
      }
      var before = draft.slice(start - marker.length, start)
      var after = draft.slice(end, end + marker.length)
      if (start >= marker.length && before === marker && after === marker && starIsIsolated(draft, marker, start, end)) {
        return { kind: 'replace', start: start - marker.length, end: end + marker.length, text: selected }
      }
      return { kind: 'replace', start: start, end: end, text: marker + selected + marker }
    }
    var existing = findEmptyMarkerPair(draft, start, marker)
    if (existing !== null) {
      return { kind: 'replace', start: existing.start, end: existing.end, text: '' }
    }
    return { kind: 'affix', start: start, closing: marker, opening: marker }
  }

  /** 链接动作：[选区](url) / [|](url)，无选区插入空链接（光标在 `[` 后），再次点击取消整段链接。 */
  function planLink(draft, start, end, copy) {
    var url = copy.placeholders.url || 'url'
    if (end > start) {
      var selected = draft.slice(start, end)
      var wrapped = selected.match(/^\[([^\]\n]*)\]\(([^()\n]*)\)$/)
      if (wrapped !== null) return { kind: 'replace', start: start, end: end, text: wrapped[1] }
      return { kind: 'replace', start: start, end: end, text: '[' + selected + '](' + url + ')' }
    }
    var before = draft.slice(0, start)
    var after = draft.slice(start)
    var open = before.lastIndexOf('[')
    var close = after.indexOf(')')
    if (open >= 0 && close >= 0) {
      var inner = draft.slice(open + 1, start)
      var between = after.slice(0, close + 1)
      if (/^[^\[\]\n]*$/.test(inner) && /^\]\([^()\n]*\)$/.test(between)) {
        return { kind: 'replace', start: open, end: start + close + 1, text: inner }
      }
    }
    return { kind: 'affix', start: start, closing: '](' + url + ')', opening: '[' }
  }

  /**
   * 规划一次格式动作（纯函数）。
   * @param action - TOOL_ACTIONS 之一
   * @param input - { draft, start, end, occurrences, copy }（start/end 为草稿坐标）
   * @returns {kind:'replace',start,end,text} | {kind:'affix',start,closing,opening} | {kind:'noop'|'refuse',reason}
   */
  function planFormat(action, input) {
    var options = input === null || input === undefined ? {} : input
    var draft = typeof options.draft === 'string' ? options.draft : ''
    var start = clampOffset(options.start, draft.length)
    var end = clampOffset(options.end === undefined ? start : options.end, draft.length)
    if (end < start) {
      var swap = start
      start = end
      end = swap
    }
    var copy = options.copy || FORMAT_COPY.zh
    if (rangeIntersectsChip(start, end, options.occurrences)) return { kind: 'refuse', reason: 'chip' }
    if (action === 'heading') return planHeading(draft, start)
    if (action === 'quote' || action === 'unordered' || action === 'ordered' || action === 'task') {
      return planLinePrefix(draft, start, end, action)
    }
    if (action === 'bold' || action === 'italic' || action === 'code') return planWrap(action, draft, start, end)
    if (action === 'link') return planLink(draft, start, end, copy)
    return { kind: 'noop', reason: 'unknown' }
  }

  /** 读出宿主 revision 守卫过的草稿选区（detect 坐标）。 */
  function captureInsertionSpan(actions) {
    if (actions === null || actions === undefined || typeof actions.captureInsertion !== 'function') return null
    try {
      var span = actions.captureInsertion()
      if (span === null || span === undefined) return null
      if (typeof span.start !== 'number' || typeof span.end !== 'number' || typeof span.draftRev !== 'number') return null
      return span
    } catch (error) {
      return null
    }
  }

  /**
   * 执行规划：走宿主正规草稿通道（captureInsertion + insertText），
   * 绝不直接改 contenteditable DOM，也不触发发送。
   * @returns 是否真的改到了草稿
   */
  function runFormatPlan(plan, actions, occurrences, warn, captured) {
    if (plan === null || plan === undefined) return false
    if (plan.kind === 'noop') return false
    if (plan.kind === 'refuse') {
      if (typeof warn === 'function') warn('format-refuse-' + String(plan.reason), '选区包含引用卡片，已跳过格式化。')
      return false
    }
    if (actions === null || actions === undefined || typeof actions.insertText !== 'function'
      || typeof actions.captureInsertion !== 'function') {
      if (typeof warn === 'function') warn('format-channel', '宿主未提供 insertText 草稿通道，格式动作已跳过。')
      return false
    }
    var base = captured === null || captured === undefined ? captureInsertionSpan(actions) : captured
    if (base === null) return false
    if (plan.kind === 'replace') {
      var start = clipboardOffsetToDetect(plan.start, occurrences)
      var end = clipboardOffsetToDetect(plan.end, occurrences)
      var applied = false
      try {
        applied = actions.insertText(plan.text, { start: start, end: end, draftRev: base.draftRev })
      } catch (error) {
        applied = false
      }
      if (applied !== true && typeof warn === 'function') warn('format-insert', '宿主拒绝了这次插入（草稿已变化或正在发送）。')
      return applied === true
    }
    // affix：先插入闭合标记（光标停在其后），再在它左侧插入开始标记。
    // 这样插入结束时键盘正好落在一对空标记中间（**|**），可直接继续输入。
    var at = clipboardOffsetToDetect(plan.start, occurrences)
    var first = false
    try {
      first = actions.insertText(plan.closing, { start: at, end: at, draftRev: base.draftRev })
    } catch (error) {
      first = false
    }
    if (first !== true) {
      if (typeof warn === 'function') warn('format-insert', '宿主拒绝了这次插入（草稿已变化或正在发送）。')
      return false
    }
    var next = captureInsertionSpan(actions)
    if (next === null) return false
    var openAt = next.start - plan.closing.length
    if (!(openAt >= 0)) return false
    var done = false
    try {
      done = actions.insertText(plan.opening, { start: openAt, end: openAt, draftRev: next.draftRev })
    } catch (error) {
      done = false
    }
    if (done !== true && typeof warn === 'function') warn('format-insert', '宿主拒绝了这次插入（草稿已变化或正在发送）。')
    return done === true
  }

  var DICTIONARIES = {
    zh: { 'table.region': 'Markdown 表格', 'bubble.assistant': '助手消息' },
    en: { 'table.region': 'Markdown table', 'bubble.assistant': 'Assistant message' },
  }

  /* ------------------------------------------------------------------ */
  /* 会话工厂（每实例一份 marked/DOMPurify/文档绑定）                      */
  /* ------------------------------------------------------------------ */

  /**
   * @param deps 依赖注入：{ React, marked, DOMPurify, document, window, MutationObserver,
   *   setTimeout, clearTimeout }
   * @returns 运行时 API（plugin/apply/renderUserMarkdown/createPatcher/... 与测试入口）
   */
  function createMarkdownSession(deps) {
    var options = deps || {}
    var win = options.window || (typeof window !== 'undefined' ? window : null)
    var doc = options.document || (win !== null && win !== undefined && win.document ? win.document : (typeof document !== 'undefined' ? document : null))
    var React = options.React || null
    var markedModule = options.marked || (win !== null && win !== undefined && win.marked ? win.marked : null)
    var purifier = options.DOMPurify || null
    var MutationObserverCtor = options.MutationObserver || (win !== null && win !== undefined && win.MutationObserver ? win.MutationObserver : null)
    var ResizeObserverCtor = options.ResizeObserver || (win !== null && win !== undefined && win.ResizeObserver ? win.ResizeObserver : (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null))
    var setTimer = options.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null)
    var clearTimer = options.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null)
    var hookInstalled = false
    var renderCache = new Map()
    /** 已注入复制按钮的用户消息容器（插件卸载时逐个还原，不等 React 卸载时序）。 */
    var userCopyRoots = new Set()
    /** 每个浏览器实例一份：按 sessionId 保存 Write/Preview 模式。 */
    var modeRegistry = createModeRegistry()
    /** 静默降级的 warn 去重表（一个失败原因只提示一次）。 */
    var warnings = Object.create(null)

    function warnOnce(key, message) {
      if (warnings[key] === 1) return
      warnings[key] = 1
      try {
        if (win !== null && win !== undefined && win.console && typeof win.console.warn === 'function') {
          win.console.warn('[dsh-markdown-session] ' + message)
        }
      } catch (error) { /* 没有 console 也不抛 */ }
    }

    var sanitizeConfig = Object.freeze({
      ALLOWED_TAGS: ALLOWED_TAGS.slice(),
      ALLOWED_ATTR: ALLOWED_ATTR.slice(),
      FORBID_TAGS: FORBID_TAGS.slice(),
      FORBID_ATTR: FORBID_ATTR.slice(),
      ALLOWED_URI_REGEXP: SAFE_URI_REGEXP,
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      ALLOW_UNKNOWN_PROTOCOLS: false,
      KEEP_CONTENT: true,
      SANITIZE_DOM: true,
      RETURN_TRUSTED_TYPE: false,
    })

    function safeService(ctx, name) {
      if (ctx === null || ctx === undefined) return undefined
      try {
        var direct = ctx[name]
        if (direct) return direct
      } catch (error) { /* cordis 注入门禁：属性访问可能抛错 */ }
      try {
        return typeof ctx.get === 'function' ? ctx.get(name) : undefined
      } catch (error) {
        return undefined
      }
    }

    /* ---------------- sanitize ---------------- */

    function afterSanitizeAttributes(node) {
      if (node === null || node === undefined || node.nodeType !== 1) return
      var nodeTag = String(node.tagName || node.nodeName || '').toLowerCase()
      if (nodeTag === 'a') {
        var href = node.getAttribute('href')
        if (href !== null && href !== undefined && !isSafeHref(href)) node.removeAttribute('href')
        node.setAttribute('rel', 'noopener noreferrer')
      } else if (nodeTag === 'img') {
        var src = node.getAttribute('src')
        if (src !== null && src !== undefined && !isSafeImageSrc(src)) node.removeAttribute('src')
        if (node.getAttribute('src') === null) node.setAttribute('alt', node.getAttribute('alt') || 'image')
      }
    }

    function ensureHook() {
      if (hookInstalled || purifier === null || purifier === undefined || typeof purifier.addHook !== 'function') return
      purifier.addHook('afterSanitizeAttributes', afterSanitizeAttributes)
      hookInstalled = true
    }

    function removeHook() {
      if (!hookInstalled) return
      hookInstalled = false
      try {
        if (purifier !== null && purifier !== undefined && typeof purifier.removeHook === 'function') {
          purifier.removeHook('afterSanitizeAttributes')
        }
      } catch (error) { /* 卸载尽力而为 */ }
    }

    function sanitizeHtml(html) {
      if (purifier === null || purifier === undefined || typeof purifier.sanitize !== 'function') return ''
      ensureHook()
      var clean = purifier.sanitize(String(html == null ? '' : html), sanitizeConfig)
      return typeof clean === 'string' ? clean : ''
    }

    /* ---------------- 用户消息：marked → sanitize ---------------- */

    var MARKED_OPTIONS = { gfm: true, breaks: true, async: false }

    function renderUserMarkdown(text) {
      var source = String(text == null ? '' : text)
      if (source.trim() === '') return ''
      var cached = renderCache.get(source)
      if (cached !== undefined) return cached
      var html = ''
      if (markedModule !== null && markedModule !== undefined && typeof markedModule.parse === 'function') {
        try {
          var rendered = markedModule.parse(source, MARKED_OPTIONS)
          if (typeof rendered === 'string') html = sanitizeHtml(rendered)
        } catch (error) {
          html = ''
        }
      }
      if (html === '') {
        // 没有 marked / 没有 sanitizer / 解析失败：回退为转义纯文本，绝不直出原文。
        html = escapeHtml(source).replace(/\r?\n/g, '<br>')
      }
      if (renderCache.size >= 200) renderCache.clear()
      renderCache.set(source, html)
      return html
    }

    /* ---------------- 助手消息：字面 HTML 后处理 ---------------- */

    var VOID_TAGS = {
      BR: 1, IMG: 1, HR: 1, WBR: 1, INPUT: 1, META: 1, LINK: 1, SOURCE: 1,
      AREA: 1, BASE: 1, COL: 1, EMBED: 1, PARAM: 1, TRACK: 1,
    }
    var HTML_TOKEN_RE = /<!--[\s\S]*?-->|<\s*\/\s*([a-z][a-z0-9-]*)\s*>|<\s*([a-z][a-z0-9-]*)(?:\s[^<>]*?)?\/?>/gi

    /**
     * 字面 HTML 是否「闭合完整」（标签栈为空）。
     * 不平衡说明一个 HTML 块被上游 MarkdownText 拆到了后续兄弟节点：例如
     * `<details><summary>标题</summary>` 在一个文本节点、`</details>` 在若干文本节点/元素之后。
     * 只有先跨节点拼接成完整 HTML，才能避免「空壳 details + 游离 </details>」的错位结构。
     * @param text - 字面 HTML 文本
     * @returns 是否所有打开标签都已闭合
     */
    function isBalancedHtml(text) {
      var stack = []
      var source = String(text == null ? '' : text)
      HTML_TOKEN_RE.lastIndex = 0
      var match
      while ((match = HTML_TOKEN_RE.exec(source)) !== null) {
        if (match[0].slice(0, 4) === '<!--') continue
        if (match[1] !== undefined) {
          var close = match[1].toLowerCase()
          if (stack.length > 0 && stack[stack.length - 1] === close) stack.pop()
          // 游离闭合标签不产生结构，忽略（若不完整会在拼接后重新评估）。
          continue
        }
        var tag = match[2].toLowerCase()
        if (VOID_TAGS[tag.toUpperCase()] === 1 || /\/\s*>$/.test(match[0])) continue
        stack.push(tag)
      }
      return stack.length === 0
    }

    /** 受保护元素：不进入文本段、也不能被跨节点拼接吸收。 */
    function isSkippedElement(node) {
      if (node === null || node === undefined || node.nodeType !== 1) return false
      if (node.hasAttribute && node.hasAttribute(MARK_ATTR)) return true
      if (SKIP_TAGS[String(node.tagName || '').toUpperCase()] === 1) return true
      var matches = node.matches || node.msMatchesSelector
      if (typeof matches !== 'function') return false
      try { return matches.call(node, SKIP_SELECTOR) === true } catch (error) { return false }
    }

    /** fragment 内是否包含某个文本 token。 */
    function fragmentHasToken(fragment, token) {
      if (fragment === null || fragment === undefined) return false
      var stack = [fragment]
      while (stack.length > 0) {
        var node = stack.pop()
        if (node === null || node === undefined) continue
        if (node.nodeType === 3) {
          if (String(node.nodeValue || '').indexOf(token) >= 0) return true
          continue
        }
        var children = node.childNodes
        if (!children) continue
        for (var index = 0; index < children.length; index++) stack.push(children[index])
      }
      return false
    }

    /**
     * 把 token 文本替换成真实元素（跨元素边界拼接时使用）。
     * 移动的是上游 React 已渲染的节点本身，因此节点身份与事件委托保持不变。
     */
    function stitchElement(fragment, token, element) {
      if (fragment === null || fragment === undefined) return false
      var stack = [fragment]
      while (stack.length > 0) {
        var node = stack.pop()
        if (node === null || node === undefined) continue
        if (node.nodeType === 3) {
          var value = String(node.nodeValue || '')
          var index = value.indexOf(token)
          if (index < 0) continue
          var parent = node.parentNode
          if (parent === null || parent === undefined) continue
          var after = node.splitText(index)
          after.splitText(token.length)
          parent.replaceChild(element, after)
          return true
        }
        var children = node.childNodes
        if (!children) continue
        for (var childIndex = 0; childIndex < children.length; childIndex++) stack.push(children[childIndex])
      }
      return false
    }

    /**
     * 按父节点收集「相邻文本节点」文本段（兄弟间只允许隔注释，不隔元素）。
     * 上游把一段 raw HTML 拆成多个相邻 DOM 文本节点时，只有合并后才有完整结构。
     * @param root - 扫描根（assistant Markdown 文本根）
     * @returns [{ parent, nodes }]，nodes 为文档顺序的相邻文本节点
     */
    function collectTextSegments(root) {
      var out = []
      if (root === null || root === undefined || root.nodeType !== 1) return out
      var stack = [root]
      while (stack.length > 0) {
        var element = stack.pop()
        if (element === null || element === undefined || element.nodeType !== 1) continue
        if (isSkippedElement(element)) continue
        var children = element.childNodes
        var run = []
        var descendants = []
        var runHasTag = false
        var flush = function () {
          if (run.length > 0 && runHasTag) out.push({ parent: element, nodes: run })
          run = []
          runHasTag = false
        }
        for (var index = 0; index < children.length; index++) {
          var child = children[index]
          if (child.nodeType === 3) {
            run.push(child)
            if (!runHasTag && hasWhitelistTag(child.nodeValue)) runHasTag = true
            continue
          }
          if (child.nodeType === 8) continue // 注释透明：不切断文本段，也不进入段
          flush()
          if (child.nodeType === 1) descendants.push(child)
        }
        flush()
        for (var descendantIndex = descendants.length - 1; descendantIndex >= 0; descendantIndex--) {
          stack.push(descendants[descendantIndex])
        }
      }
      return out
    }

    /**
     * 创建一个「字面 HTML → 真实元素」的后处理器。
     * 以「相邻文本段」为单位：段内若 HTML 不平衡（被上游拆到后续兄弟节点），
     * 向后拼接兄弟文本/元素（元素用 token 占位，成功后把原节点接回），
     * 直到标签闭合；无法闭合则整段放弃（宁可字面显示，不产出错位结构）。
     * 没有 sanitizer 时拒绝工作（绝不插入未清洗 HTML）。
     */
    function createPatcher(patcherOptions) {
      var sanitize = (patcherOptions && patcherOptions.sanitize) || sanitizeHtml
      var records = []
      var stats = { scanned: 0, replaced: 0, restored: 0 }
      var tokenPrefix = '[[dsh-md-slot:' + Math.random().toString(36).slice(2, 10) + ':'

      function available() {
        return doc !== null && doc !== undefined && typeof sanitize === 'function' && typeof doc.createElement === 'function'
      }

      function replaceSegment(segment) {
        var parent = segment.parent
        var nodes = segment.nodes
        if (parent === null || parent === undefined || nodes.length === 0) return false
        var text = ''
        for (var index = 0; index < nodes.length; index++) {
          var node = nodes[index]
          if (node.nodeType !== 3 || node.parentNode !== parent) return false
          text += String(node.nodeValue == null ? '' : node.nodeValue)
        }
        if (!hasWhitelistTag(text)) return false

        var html = text
        var consumed = []
        var extras = []
        var balanced = isBalancedHtml(html)
        var cursor = nodes[nodes.length - 1].nextSibling
        var guard = 0
        while (!balanced && cursor !== null && cursor !== undefined && guard < 2000) {
          guard += 1
          if (cursor.nodeType === 3) {
            html += String(cursor.nodeValue == null ? '' : cursor.nodeValue)
            consumed.push(cursor)
          } else if (cursor.nodeType === 8) {
            // 注释透明：不参与文本，也不切断跨节点拼接
          } else if (cursor.nodeType === 1) {
            if (isSkippedElement(cursor)) return false // 跨到受保护元素：整段放弃，保持字面
            var token = tokenPrefix + extras.length + ']]'
            html += token
            extras.push({ token: token, element: cursor })
            consumed.push(cursor)
          } else {
            return false
          }
          balanced = isBalancedHtml(html)
          cursor = cursor.nextSibling
        }
        if (!balanced) return false // 无法完整解析：宁可字面显示

        var clean
        try {
          clean = sanitize(html)
        } catch (error) {
          return false
        }
        if (typeof clean !== 'string' || clean === '') return false
        var host = doc.createElement('template')
        host.innerHTML = clean
        var fragment = host.content
        if (fragment === null || fragment === undefined) return false
        if (childElements(fragment).length === 0) return false

        // token 预检先于任何 DOM 改动：清洗后 token 丢失就放弃整段。
        for (var extraIndex = 0; extraIndex < extras.length; extraIndex++) {
          if (!fragmentHasToken(fragment, extras[extraIndex].token)) return false
        }
        for (var stitchIndex = 0; stitchIndex < extras.length; stitchIndex++) {
          if (!stitchElement(fragment, extras[stitchIndex].token, extras[stitchIndex].element)) return false
        }

        var originals = nodes.concat(consumed)
        var marker = doc.createComment('dsh-md-session:html')
        var insertedRoots = []
        for (var fragmentIndex = 0; fragmentIndex < fragment.childNodes.length; fragmentIndex++) {
          insertedRoots.push(fragment.childNodes[fragmentIndex])
        }
        try {
          parent.insertBefore(marker, nodes[0])
          parent.insertBefore(fragment, nodes[0])
        } catch (error) {
          try { if (marker.parentNode === parent) parent.removeChild(marker) } catch (ignored) { /* 已移除 */ }
          return false
        }
        for (var removeIndex = 0; removeIndex < originals.length; removeIndex++) {
          var original = originals[removeIndex]
          try { if (original.parentNode === parent) parent.removeChild(original) } catch (ignored) { /* 已移动 */ }
        }
        var moved = []
        for (var movedIndex = 0; movedIndex < extras.length; movedIndex++) moved.push(extras[movedIndex].element)
        for (var markIndex = 0; markIndex < insertedRoots.length; markIndex++) {
          var rootNode = insertedRoots[markIndex]
          if (rootNode.nodeType === 1 && moved.indexOf(rootNode) === -1 && rootNode.setAttribute) {
            rootNode.setAttribute(MARK_ATTR, '1')
          }
        }
        records.push({ marker: marker, originals: originals, insertedRoots: insertedRoots })
        stats.replaced += 1
        return true
      }

      function scan(root) {
        if (!available()) return 0
        var segments = collectTextSegments(root)
        stats.scanned += segments.length
        var count = 0
        for (var index = 0; index < segments.length; index++) {
          if (replaceSegment(segments[index])) count += 1
        }
        return count
      }

      function dispose() {
        for (var index = records.length - 1; index >= 0; index--) {
          var record = records[index]
          var parent = record.marker.parentNode
          if (parent === null || parent === undefined) continue
          for (var item = 0; item < record.originals.length; item++) {
            try { if (record.originals[item].parentNode) record.originals[item].parentNode.removeChild(record.originals[item]) } catch (ignored) { /* 已移除 */ }
          }
          for (var rootIndex = 0; rootIndex < record.insertedRoots.length; rootIndex++) {
            try { if (record.insertedRoots[rootIndex].parentNode === parent) parent.removeChild(record.insertedRoots[rootIndex]) } catch (ignored) { /* 已移除 */ }
          }
          for (var restoreIndex = 0; restoreIndex < record.originals.length; restoreIndex++) {
            try { parent.insertBefore(record.originals[restoreIndex], record.marker) } catch (ignored) { /* 位置已失效 */ }
          }
          try { parent.removeChild(record.marker) } catch (ignored) { /* 已移除 */ }
          stats.restored += 1
        }
        records = []
      }

      return {
        scan: scan,
        dispose: dispose,
        get stats() { return { scanned: stats.scanned, replaced: stats.replaced, restored: stats.restored } },
        get recordCount() { return records.length },
        available: available,
      }
    }

    /* ---------------- 用户消息 React 组件 ---------------- */

    function detectPreviewMode(element) {
      if (element === null || element === undefined || win === null || win === undefined || typeof win.getComputedStyle !== 'function') return false
      try {
        // 槽锚点是 display:contents 的 span，真正的 ellipsis 容器在更上层；
        // text-overflow 不继承，所以要逐级向上找（最多 6 层，避免全树遍历）。
        var ancestor = element.parentElement
        for (var depth = 0; depth < 6 && ancestor !== null && ancestor !== undefined; depth++) {
          var style = win.getComputedStyle(ancestor)
          if (style !== null && style !== undefined && style.textOverflow === 'ellipsis') return true
          ancestor = ancestor.parentElement
        }
        return false
      } catch (error) {
        return false
      }
    }

    function decorateUserTables(element, labels) {
      if (element === null || element === undefined || typeof element.querySelectorAll !== 'function' || doc === null) return
      var tables = element.querySelectorAll('table')
      for (var index = 0; index < tables.length; index++) {
        var table = tables[index]
        var parent = table.parentElement
        if (parent === null || parent === undefined) continue
        if (parent.getAttribute && parent.getAttribute('data-dsh-md-table') === '1') continue
        var wrapper = doc.createElement('div')
        wrapper.setAttribute('data-dsh-md-table', '1')
        wrapper.setAttribute('class', 'dsh-md-table-scroll')
        wrapper.setAttribute('tabindex', '0')
        wrapper.setAttribute('role', 'region')
        wrapper.setAttribute('aria-label', labels.table)
        parent.insertBefore(wrapper, table)
        wrapper.appendChild(table)
      }
    }

    /* ---------------- 会话消息代码复制：用户消息的真实按钮 ---------------- */

    /** 当前会话语言下的复制文案。 */
    function resolveCopyLabels() {
      return COPY_LABELS[resolveDocumentLang()] || COPY_LABELS.en
    }

    /**
     * 创建一个复制按钮（真实 <button>，自然进入 tab 序）。
     * 图标、「已复制」文案都由插件自己维护；任何用户内容都不会进入这里。
     * @param kind - 'inline' | 'block' | 'floating'（写进 data-dsh-md-copy，事件委托据此判定）
     */
    function createCopyButton(kind, labels) {
      var button = doc.createElement('button')
      button.setAttribute('type', 'button')
      button.setAttribute(COPY_ATTR, kind)
      button.setAttribute('aria-label', labels.copy)
      button.setAttribute('title', labels.copy)
      var icon = doc.createElement('span')
      icon.setAttribute('data-dsh-md-copy-icon', '')
      icon.setAttribute('aria-hidden', 'true')
      icon.innerHTML = COPY_ICON_SVG
      var check = doc.createElement('span')
      check.setAttribute('data-dsh-md-copy-check', '')
      check.setAttribute('aria-hidden', 'true')
      check.innerHTML = CHECK_ICON_SVG
      var text = doc.createElement('span')
      text.setAttribute('data-dsh-md-copy-text', '')
      text.setAttribute('aria-live', 'polite')
      text.setAttribute('hidden', '')
      button.appendChild(icon)
      button.appendChild(check)
      button.appendChild(text)
      return button
    }

    /** 围栏代码块的剪贴板文本：只去掉 marked 渲染时补的那一个结尾换行。 */
    function codeBlockCopyText(code) {
      var text = String(code == null || code.textContent == null ? '' : code.textContent)
      if (text.charAt(text.length - 1) === '\n') text = text.slice(0, -1)
      return text
    }

    /** 代码所属的气泡：用户消息 [data-message-bubble]，助手消息是 slot 下的消息根 div。 */
    function codeBubbleOf(code) {
      if (code === null || code === undefined) return null
      var userBubble = closestOf(code, '[data-message-bubble]')
      if (userBubble !== null) return userBubble
      var slot = closestOf(code, '[data-slot="conversation.chat.node"]')
      if (slot !== null && slot.firstElementChild) return slot.firstElementChild
      return null
    }

    /** 行内代码之后、同一气泡内的下一个可见内容（文字首字符或元素）的矩形；没有则 null。 */
    function isInjectedCopyNode(node) {
      if (node === null || node === undefined || node.nodeType !== 1) return false
      if (node.getAttribute) {
        if (node.getAttribute(COPY_ATTR) !== null) return true
        if (node.getAttribute(COPY_INLINE_ATTR) !== null) return true
        if (node.getAttribute(COPY_BLOCK_ATTR) !== null) return true
      }
      if (typeof node.closest === 'function') {
        try {
          if (node.closest('[' + COPY_ATTR + '], [' + COPY_INLINE_ATTR + '], [' + COPY_BLOCK_ATTR + ']') !== null) return true
        } catch (error) { /* 选择器不支持时按非注入处理 */ }
      }
      return false
    }

    /** 行内代码之后、同一气泡内的下一个可见内容（文字首字符或元素）的矩形；没有则 null。 */
    function nextInlineContentRect(code) {
      if (doc === null || doc === undefined || typeof doc.createRange !== 'function') return null
      var limit = closestOf(code, '[data-chat-flow-kind]')
      var node = code
      var guard = 0
      while (node !== null && node !== undefined && node !== limit && guard < 200) {
        guard += 1
        var next = node.nextSibling
        while (next !== null && next !== undefined) {
          if (next.nodeType === 3 && /\S/.test(String(next.nodeValue == null ? '' : next.nodeValue))) {
            try {
              var index = String(next.nodeValue).search(/\S/)
              var range = doc.createRange()
              range.setStart(next, index)
              range.setEnd(next, index + 1)
              var charRect = range.getBoundingClientRect()
              if (charRect !== null && charRect !== undefined && Number(charRect.width) > 0) return charRect
            } catch (error) { return null }
          } else if (next.nodeType === 1) {
            // 插件自己追加的包裹层/复制按钮不是「后随正文」，不能把按钮挤到气泡右边距。
            if (isInjectedCopyNode(next)) { next = next.nextSibling; continue }
            if (String(next.tagName || '').toUpperCase() === 'BR') return null
            if (typeof next.getBoundingClientRect === 'function') {
              var elementRect = next.getBoundingClientRect()
              if (elementRect !== null && elementRect !== undefined && Number(elementRect.width) > 0) return elementRect
            }
          }
          next = next.nextSibling
        }
        node = node.parentNode
      }
      return null
    }

    /**
     * 行内代码复制按钮的落点（视口坐标）。
     * 优先紧贴代码右侧；若同一行后面紧跟正文（会压字），或代码右侧已没有空间，
     * 就把按钮放进气泡右内边距里（与代码同一行高，绝不盖住正文）。
     * @returns {null | { left, right, top, anchor: 'left'|'right' }}
     */
    function inlineCopyAnchor(code, width, height, clampToViewport) {
      if (code === null || code === undefined || typeof code.getBoundingClientRect !== 'function') return null
      var rect = code.getBoundingClientRect()
      if (!(Number(rect.width) > 0) || !(Number(rect.height) > 0)) return null
      var gap = 3
      var left = Number(rect.right) + gap
      var top = Number(rect.top) + (Number(rect.height) - height) / 2
      var anchor = 'left'
      var bubble = codeBubbleOf(code)
      if (bubble !== null && typeof bubble.getBoundingClientRect === 'function') {
        var bubbleRect = bubble.getBoundingClientRect()
        if (Number(bubbleRect.width) > 0) {
          var paddingRight = 16
          try {
            if (win !== null && win !== undefined && typeof win.getComputedStyle === 'function') {
              var parsed = parseFloat(win.getComputedStyle(bubble).paddingRight)
              if (isFinite(parsed)) paddingRight = parsed
            }
          } catch (error) { /* 取不到就按 16px */ }
          var contentRight = Number(bubbleRect.right) - paddingRight
          var follower = nextInlineContentRect(code)
          var sameLine = follower !== null
            && Number(follower.bottom) > Number(rect.top) + 1
            && Number(follower.top) < Number(rect.bottom) - 1
          var fitsAfterCode = left + width <= contentRight - 1
          if (sameLine || !fitsAfterCode) {
            // 放进右内边距：按钮右缘贴气泡内容区右缘，宽度朝气泡内生长。
            left = Number(bubbleRect.right) - width
            anchor = 'right'
          }
        }
      }
      var viewWidth = 0
      try { viewWidth = Number(win !== null && win !== undefined ? win.innerWidth : 0) || 0 } catch (error) { viewWidth = 0 }
      if (left < 2) left = 2
      var viewHeight = 0
      try { viewHeight = Number(win !== null && win !== undefined ? win.innerHeight : 0) || 0 } catch (error) { viewHeight = 0 }
      // 用户消息按钮是相对代码的绝对定位：跟着代码走，**不能**按视口夹取。
      // 否则代码行靠近视口底边时，按钮会被拽到上一行（实测偏 17px，压住正文）。
      // 助手浮动层是 position:fixed，才需要夹取在视口内。
      if (clampToViewport === true) {
        if (viewWidth > 0 && left + width > viewWidth - 2) left = viewWidth - width - 2
        if (viewHeight > 0 && top + height > viewHeight - 2) top = viewHeight - height - 2
        if (top < 2) top = 2
      }
      return { left: Math.round(left), top: Math.round(top), right: Math.round(left) + width, anchor: anchor }
    }

    /**
     * 按测量结果定位用户消息里的行内复制按钮（绝对定位，不改变行高/布局）。
     * 每次 hover / focusin / resize 都重新量一次，气泡宽度变化后仍贴在正确位置。
     */
    function positionInlineButton(button) {
      if (button === null || button === undefined || button.nodeType !== 1) return false
      var wrapper = button.parentNode
      if (wrapper === null || wrapper === undefined || typeof wrapper.querySelector !== 'function') return false
      var code = wrapper.querySelector('code')
      if (code === null || code === undefined) return false
      if (typeof wrapper.getBoundingClientRect !== 'function') return false
      var wrapperRect = wrapper.getBoundingClientRect()
      if (!(Number(wrapperRect.width) > 0) && !(Number(wrapperRect.height) > 0)) return false
      var anchor = inlineCopyAnchor(code, COPY_BUTTON_WIDTH, COPY_BUTTON_HEIGHT)
      if (anchor === null) return false
      try {
        button.style.top = (anchor.top - Number(wrapperRect.top)) + 'px'
        button.style.bottom = 'auto'
        button.style.margin = '0'
        if (anchor.anchor === 'right') {
          button.style.left = 'auto'
          button.style.right = (Number(wrapperRect.right) - anchor.right) + 'px'
        } else {
          button.style.right = 'auto'
          button.style.left = (anchor.left - Number(wrapperRect.left)) + 'px'
        }
        button.setAttribute('data-dsh-md-copy-positioned', '1')
        return true
      } catch (error) {
        return false
      }
    }

    /** resize 后重新贴一次所有用户消息行内按钮（气泡宽度可能变了）。 */
    function positionAllInlineButtons() {
      if (doc === null || doc === undefined || typeof doc.querySelectorAll !== 'function') return
      var wrappers
      try { wrappers = doc.querySelectorAll('[' + COPY_INLINE_ATTR + ']') } catch (error) { return }
      for (var index = 0; index < wrappers.length; index++) {
        var wrapper = wrappers[index]
        if (wrapper === null || wrapper === undefined || typeof wrapper.querySelector !== 'function') continue
        var button = wrapper.querySelector('[' + COPY_ATTR + ']')
        if (button !== null && button !== undefined) positionInlineButton(button)
      }
    }

    /**
     * 给用户消息（插件自渲染容器）里的围栏代码块与行内代码加复制按钮。
     * - 只动插件自己拥有的 DOM（dangerouslySetInnerHTML 的内容），不碰上游节点；
     * - 幂等：已包裹的 pre/code 直接跳过，重复调用不会套娃；
     * - 包裹层只有 position:relative，按钮绝对定位 → 不改变行高与折行。
     * @returns 本次新装饰的数量
     */
    function decorateUserCode(root) {
      if (root === null || root === undefined || doc === null || doc === undefined) return 0
      if (typeof root.querySelectorAll !== 'function') return 0
      userCopyRoots.add(root)
      var labels = resolveCopyLabels()
      var count = 0
      var nodes
      try { nodes = root.querySelectorAll('pre, code') } catch (error) { return 0 }
      for (var index = 0; index < nodes.length; index++) {
        var node = nodes[index]
        if (node === null || node === undefined || node.nodeType !== 1) continue
        var parent = node.parentNode
        if (parent === null || parent === undefined || parent.nodeType !== 1) continue
        var tag = String(node.tagName || '').toUpperCase()
        if (tag === 'PRE') {
          if (parent.getAttribute && parent.getAttribute(COPY_BLOCK_ATTR) === '1') continue
          var block = doc.createElement('div')
          block.setAttribute(COPY_BLOCK_ATTR, '1')
          block.setAttribute('class', 'dsh-md-copy-block')
          parent.insertBefore(block, node)
          block.appendChild(node)
          block.appendChild(createCopyButton('block', labels))
          count += 1
          continue
        }
        if (tag !== 'CODE') continue
        // 围栏代码块里的 code 由块级按钮负责；不要再套行内按钮。
        if (typeof node.closest === 'function' && node.closest('pre') !== null) continue
        if (parent.getAttribute && parent.getAttribute(COPY_INLINE_ATTR) === '1') continue
        var inline = doc.createElement('span')
        inline.setAttribute(COPY_INLINE_ATTR, '1')
        inline.setAttribute('class', 'dsh-md-copy-inline')
        parent.insertBefore(inline, node)
        inline.appendChild(node)
        var inlineButton = createCopyButton('inline', labels)
        inline.appendChild(inlineButton)
        positionInlineButton(inlineButton)
        count += 1
      }
      return count
    }

    /**
     * 还原 decorateUserCode 的全部改动：拆掉包裹层、删除按钮，把原始节点放回原位。
     * 幂等；容器已被 React 移除时也是安全 no-op。
     * @returns 拆掉的包裹层数量
     */
    function undecorateUserCode(root) {
      if (root === null || root === undefined || typeof root.querySelectorAll !== 'function') return 0
      userCopyRoots.delete(root)
      var wrappers
      try { wrappers = root.querySelectorAll('[' + COPY_INLINE_ATTR + '], [' + COPY_BLOCK_ATTR + ']') } catch (error) { return 0 }
      var removed = 0
      for (var index = wrappers.length - 1; index >= 0; index--) {
        var wrapper = wrappers[index]
        var parent = wrapper.parentNode
        if (parent === null || parent === undefined) continue
        while (wrapper.childNodes.length > 0) {
          var child = wrapper.childNodes[0]
          wrapper.removeChild(child)
          var isButton = child.nodeType === 1 && child.getAttribute && child.getAttribute(COPY_ATTR) !== null
          if (!isButton) parent.insertBefore(child, wrapper)
        }
        parent.removeChild(wrapper)
        removed += 1
      }
      // 兜底：清掉任何残留按钮（例如包裹层已被上游重渲染移除、按钮却还在）。
      var strays
      try { strays = root.querySelectorAll('[' + COPY_ATTR + ']') } catch (error) { strays = [] }
      for (var strayIndex = strays.length - 1; strayIndex >= 0; strayIndex--) {
        var button = strays[strayIndex]
        if (button.parentNode !== null && button.parentNode !== undefined) button.parentNode.removeChild(button)
      }
      return removed
    }

    function createUserTextComponent() {
      if (React === null || React === undefined || typeof React.createElement !== 'function') return null
      function MarkdownUserText(props) {
        var node = props !== null && props !== undefined ? props.node : undefined
        var data = node !== null && node !== undefined ? node.data : undefined
        // 上游 PlainUserText 取 data.display ?? data.text；display 由 trim/collapse/
        // sessionReference 等规则产出（例如空白折叠为单个空格），必须优先采用。
        var text = data !== null && data !== undefined && typeof data.display === 'string' && data.display !== ''
          ? data.display
          : (data !== null && data !== undefined && typeof data.text === 'string'
            ? data.text
            : (props !== null && props !== undefined && typeof props.raw === 'string' ? props.raw : ''))
        var html = React.useMemo(function () { return renderUserMarkdown(text) }, [text])
        var containerRef = React.useRef(null)
        var previewState = React.useState(false)
        var preview = previewState[0]
        var setPreview = previewState[1]
        var lang = 'en'
        try {
          var documentLang = doc !== null && doc !== undefined && doc.documentElement ? String(doc.documentElement.lang || '') : ''
          if (documentLang.toLowerCase().indexOf('zh') === 0) lang = 'zh'
        } catch (error) { /* 默认英文标签 */ }
        var labels = { table: lang === 'zh' ? 'Markdown 表格' : 'Markdown table' }

        React.useEffect(function () {
          if (preview) return
          if (detectPreviewMode(containerRef.current)) setPreview(true)
        }, [preview])

        React.useEffect(function () {
          if (preview) return
          decorateUserTables(containerRef.current, labels)
        }, [html, preview])

        // 代码复制按钮：内容由插件自己渲染，可以安全地在容器内包裹；卸载时逐项还原。
        React.useEffect(function () {
          if (preview) return undefined
          var root = containerRef.current
          if (root === null || root === undefined) return undefined
          decorateUserCode(root)
          return function () {
            userCopyRoots.delete(root)
            undecorateUserCode(root)
          }
        }, [html, preview])

        if (preview) {
          return React.createElement('span', {
            className: 'dsh-md-user-preview',
            'data-dsh-md': 'user-preview',
          }, text)
        }
        if (html === '') {
          return React.createElement('span', { 'data-dsh-md': 'user-text' }, text)
        }
        return React.createElement('div', {
          ref: containerRef,
          className: 'dsh-md-user',
          'data-dsh-md': 'user',
          dangerouslySetInnerHTML: { __html: html },
        })
      }
      MarkdownUserText.displayName = 'MarkdownSessionUserText'
      return MarkdownUserText
    }

    var UserTextComponent = createUserTextComponent()

    /* ------------------------------------------------------------------ */
    /* 输入框 Markdown 格式工具栏 + Write / Preview 组件                     */
    /* ------------------------------------------------------------------ */

    /** 会话语言 → 可见文案。 */
    function resolvePreviewCopy() {
      return PREVIEW_COPY[resolveDocumentLang()]
    }

    /** 会话语言 → 格式工具栏文案（含链接 URL 占位）。 */
    function resolveFormatCopy() {
      return FORMAT_COPY[resolveDocumentLang()]
    }

    function resolveDocumentLang() {
      var lang = 'en'
      try {
        var documentLang = doc !== null && doc !== undefined && doc.documentElement ? String(doc.documentElement.lang || '') : ''
        if (documentLang.toLowerCase().indexOf('zh') === 0) lang = 'zh'
      } catch (error) { /* 默认英文 */ }
      return lang
    }

    /** uSES 快照选择器（只在会话槽上使用；缺失时整个入口降级为不渲染）。 */
    function selectDraft(state) {
      return state !== null && state !== undefined && typeof state.draft === 'string' ? state.draft : ''
    }

    function selectPhase(state) {
      return state !== null && state !== undefined && typeof state.phase === 'string' ? state.phase : 'plain'
    }

    function selectRemoved(session) {
      return session !== null && session !== undefined && session.removed === true
    }

    /** 引用卡片列表（坐标换算与保护区用；无卡片时恒为空数组语义）。 */
    function selectOccurrences(state) {
      return state !== null && state !== undefined && Array.isArray(state.occurrences) ? state.occurrences : EMPTY_LIST
    }

    function useModeSnapshot(store) {
      return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }

    /** 内联 padding-top 快照（按元素记一次原始值，卸载/退出 Preview 时逐字节还原）。 */
    var editorPaddingSnapshots = new WeakMap()
    var EMPTY_LIST = []

    function readEditorPadding(element) {
      var existing = editorPaddingSnapshots.get(element)
      if (existing !== undefined) return existing
      var style = element !== null && element !== undefined ? element.style : null
      if (style === null || style === undefined || typeof style.setProperty !== 'function') return null
      var inlineValue = ''
      var inlinePriority = ''
      try {
        inlineValue = typeof style.getPropertyValue === 'function' ? String(style.getPropertyValue('padding-top') || '') : ''
        inlinePriority = typeof style.getPropertyPriority === 'function' ? String(style.getPropertyPriority('padding-top') || '') : ''
      } catch (error) { /* 保守当作没有内联值 */ }
      var usedTop = 0
      try {
        if (win !== null && win !== undefined && typeof win.getComputedStyle === 'function') {
          var computed = win.getComputedStyle(element)
          var parsed = computed === null || computed === undefined ? NaN : parseFloat(computed.paddingTop)
          if (isFinite(parsed)) usedTop = parsed
        }
      } catch (error) { /* 取不到计算值就按 0 算 */ }
      var snapshot = { inlineValue: inlineValue, inlinePriority: inlinePriority, baseTop: usedTop }
      editorPaddingSnapshots.set(element, snapshot)
      return snapshot
    }

    function applyEditorPadding(element, extraPx) {
      var snapshot = readEditorPadding(element)
      if (snapshot === null) return false
      try {
        element.style.setProperty('padding-top', (snapshot.baseTop + extraPx) + 'px')
        return true
      } catch (error) {
        return false
      }
    }

    function restoreEditorPadding(element) {
      if (element === null || element === undefined) return false
      var snapshot = editorPaddingSnapshots.get(element)
      if (snapshot === undefined) return false
      var style = element.style
      if (style === null || style === undefined) return false
      try {
        if (snapshot.inlineValue === '') style.removeProperty('padding-top')
        else style.setProperty('padding-top', snapshot.inlineValue, snapshot.inlinePriority)
        return true
      } catch (error) {
        return false
      }
    }

    /**
     * 读出「我们给编辑器让出的顶部 padding」实际值（px）。
     * 用 current padding-top 减去快照里的原始值：上游自带的 padding 不算让位区。
     * 只读；没有应用过让位（或量不到计算值）时返回 0。
     */
    function appliedEditorPadding(element) {
      if (element === null || element === undefined) return 0
      var computed = 0
      try {
        if (win !== null && win !== undefined && typeof win.getComputedStyle === 'function') {
          var style = win.getComputedStyle(element)
          var parsed = style === null || style === undefined ? NaN : parseFloat(style.paddingTop)
          if (isFinite(parsed)) computed = parsed
        }
      } catch (error) {
        return 0
      }
      var snapshot = editorPaddingSnapshots.get(element)
      if (snapshot === undefined) return 0
      var band = computed - snapshot.baseTop
      return band > 0 ? band : 0
    }

    function measureElementHeight(node) {
      try {
        if (node === null || node === undefined || typeof node.getBoundingClientRect !== 'function') return TOOLBAR_FALLBACK_HEIGHT
        var rect = node.getBoundingClientRect()
        var height = rect === null || rect === undefined ? 0 : Number(rect.height)
        if (!isFinite(height) || height <= 0) return TOOLBAR_FALLBACK_HEIGHT
        return Math.round(height)
      } catch (error) {
        return TOOLBAR_FALLBACK_HEIGHT
      }
    }

    /**
     * 读卡片的上左/上右圆角（工具栏背景要跟卡片圆角贴合，露出直角会像一块深色方块）。
     * 只读计算样式，不硬编码像素值；读不到时按 0px（直角）处理，退化表现与旧版一致。
     * @returns {{ topLeft: string, topRight: string }}
     */
    function readCardCornerRadius(card) {
      var none = { topLeft: '0px', topRight: '0px' }
      try {
        if (card === null || card === undefined) return none
        if (win === null || win === undefined || typeof win.getComputedStyle !== 'function') return none
        var style = win.getComputedStyle(card)
        if (style === null || style === undefined) return none
        function firstToken(value) {
          var text = value === undefined || value === null ? '' : String(value).trim()
          var token = text.split(/\s+/)[0]
          return token === '' ? '0px' : token
        }
        return {
          topLeft: firstToken(style.borderTopLeftRadius),
          topRight: firstToken(style.borderTopRightRadius),
        }
      } catch (error) {
        return none
      }
    }

    /**
     * 生成 composer 的两个槽组件：
     *   ① 格式工具栏（含 Write/Preview 分段切换）—— 注册进 conversation.input.overlay
     *   ② 预览面板（含同一套切换）—— 注册进 conversation.input.overlay
     *
     * 组件只依赖 slot 标准 props（useInput/useAccess/useSession/inputActions/sessionId）。
     * 唯一的上游副作用是「为工具栏让位」的 padding 内联值：写前按快照记录原值，
     * 退出 Write / 卸载时逐字节还原；绝不改 contenteditable 的 DOM 或属性。
     */
    function createComposerPreview(ctx) {
      if (React === null || React === undefined || typeof React.createElement !== 'function') return null
      if (typeof React.useState !== 'function' || typeof React.useRef !== 'function') return null
      if (typeof React.useSyncExternalStore !== 'function' || typeof React.useMemo !== 'function') return null
      var useLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
      if (typeof useLayoutEffect !== 'function') return null

      function standardPropsReady(props) {
        if (props === null || props === undefined) return false
        return typeof props.useInput === 'function'
          && typeof props.useAccess === 'function'
          && typeof props.useSession === 'function'
      }

      function inputChannelReady(actions) {
        return actions !== null && actions !== undefined
          && typeof actions.captureInsertion === 'function'
          && typeof actions.insertText === 'function'
      }

      /** 走宿主正规通道把光标送回 composer（失败则保持现状，不自己 focus DOM）。 */
      function focusComposer(sessionId) {
        try {
          var sessions = safeService(ctx, 'sessions')
          if (sessions === null || sessions === undefined || typeof sessions.scope !== 'function') return false
          var actx = sessions.scope(sessionId)
          if (actx === null || actx === undefined || typeof actx.get !== 'function') return false
          var conversation = actx.get('conversation')
          if (conversation === null || conversation === undefined) return false
          if (!conversation.input || typeof conversation.input.for !== 'function') return false
          var input = conversation.input.for(actx)
          if (input === null || input === undefined || typeof input.focus !== 'function') return false
          input.focus()
          return true
        } catch (error) {
          return false
        }
      }

      function keepComposerFocus(event) {
        try {
          if (event !== null && event !== undefined && typeof event.preventDefault === 'function') event.preventDefault()
        } catch (error) { /* 事件对象异常时忽略 */ }
      }

      /** 预览里的链接不就地导航（否则会把整个 GUI 换走），改为新窗口打开。 */
      function handlePreviewClick(event) {
        try {
          var target = event !== null && event !== undefined ? event.target : null
          if (target === null || target === undefined || typeof target.closest !== 'function') return
          var anchor = target.closest('a[href]')
          if (anchor === null || anchor === undefined) return
          var href = anchor.getAttribute('href')
          if (typeof href !== 'string' || href === '') return
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (win !== null && win !== undefined && typeof win.open === 'function') {
            win.open(href, '_blank', 'noopener,noreferrer')
          }
        } catch (error) { /* 链接打不开时预览保持只读 */ }
      }

      /** 内联 SVG 图标（主题色由 currentColor 继承，深浅色自动适配）。 */
      function renderToolIcon(action) {
        var svgProps = {
          className: 'dsh-md-tool-icon',
          viewBox: '0 0 16 16',
          width: 15,
          height: 15,
          'aria-hidden': 'true',
          focusable: 'false',
        }
        if (action === 'heading' || action === 'bold' || action === 'italic') {
          var glyph = action === 'heading' ? 'H' : action === 'bold' ? 'B' : 'I'
          var textProps = {
            x: 8,
            y: 12.2,
            'text-anchor': 'middle',
            'font-size': 11.5,
            'font-family': 'var(--dsw-font-family,system-ui,sans-serif)',
            'font-weight': action === 'heading' ? 600 : 700,
            fill: 'currentColor',
          }
          if (action === 'italic') textProps['font-style'] = 'italic'
          return React.createElement('svg', svgProps, React.createElement('text', textProps, glyph))
        }
        var paths = []
        if (action === 'code') {
          paths.push('M6.2 3.4 2.4 8l3.8 4.6')
          paths.push('M9.8 3.4 13.6 8l-3.8 4.6')
        } else if (action === 'quote') {
          paths.push('M3.2 5.1c-1 0-1.7.8-1.7 1.9v2.6h3.2V7c0-1.1-.6-1.9-1.5-1.9Z')
          paths.push('M9.9 5.1c-1 0-1.7.8-1.7 1.9v2.6h3.2V7c0-1.1-.6-1.9-1.5-1.9Z')
        } else if (action === 'link') {
          paths.push('M6.4 9.6 9.6 6.4')
          paths.push('M7.1 11.2a2.6 2.6 0 0 1-3.7-3.7l1.6-1.6')
          paths.push('M8.9 4.8a2.6 2.6 0 0 1 3.7 3.7l-1.6 1.6')
        } else if (action === 'unordered') {
          paths.push('M3 4h.01M3 8h.01M3 12h.01')
          paths.push('M6 4h7M6 8h7M6 12h7')
        } else if (action === 'ordered') {
          paths.push('M6 4h7M6 8h7M6 12h7')
          paths.push('M2.2 3.2 3 2.8v3.1M2 12.2h2')
        } else if (action === 'task') {
          paths.push('M2.4 3.4h3v3h-3zM2.4 9.4h3v3h-3z')
          paths.push('M6.8 4.9h6.8M6.8 10.9h6.8')
          paths.push('M3 10.9l.9.9 1.3-1.6')
        }
        for (var index = 0; index < paths.length; index++) {
          var pathProps = { key: 'p' + index, d: paths[index], fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }
          if (action === 'quote') pathProps.fill = 'currentColor'
          if (action === 'quote') delete pathProps.stroke
          if (action === 'unordered' || action === 'ordered') pathProps['stroke-width'] = 1.6
          paths[index] = React.createElement('path', pathProps)
        }
        return React.createElement('svg', svgProps, paths)
      }

      /** 模式切换动作（纯闭包，不调用 Hook，工具栏与预览面板头部共用同一套语义）。 */
      function makeModeSelector(store, sessionId) {
        return function selectMode(next) {
          var current = store.getSnapshot()
          if (next === current) {
            if (next === MODE_WRITE) focusComposer(sessionId)
            return
          }
          if (next === MODE_PREVIEW) {
            blurActiveComposerInput(doc !== null && doc !== undefined ? doc.activeElement : null)
            store.setMode(next)
            return
          }
          store.setMode(next)
          focusComposer(sessionId)
        }
      }

      /**
       * Write / Preview 分段切换的宿主元素（纯渲染函数，不挂 Hook）。
       * Write 模式画在工具栏右侧；Preview 模式画在预览面板头部，保证始终能切回来。
       */
      function renderModeSwitch(mode, locked, copy, selectMode) {
        function renderTab(value, label, hint) {
          var active = mode === value
          return React.createElement('button', {
            key: value,
            type: 'button',
            className: 'dsh-md-mode-tab',
            'data-dsh-md-mode': value,
            'aria-pressed': active ? 'true' : 'false',
            'aria-label': hint,
            title: hint,
            disabled: locked,
            onMouseDown: keepComposerFocus,
            onClick: function () { selectMode(value) },
          }, label)
        }

        return React.createElement('div', {
          className: 'dsh-md-mode-switch',
          'data-dsh-md-mode-switch': '1',
          role: 'group',
          'aria-label': copy.group,
        },
        renderTab(MODE_WRITE, copy.write, copy.hintWrite),
        renderTab(MODE_PREVIEW, copy.preview, copy.hintPreview))
      }

      /**
       * GitHub 风格格式工具栏。
       * - 左侧 9 个格式按钮（内联 SVG + aria-label + title tooltip）；
       * - 右侧 Write/Preview 分段切换；
       * - 定位在编辑器盒子上方，并给 [data-input-scroll] 加上「工具栏高度 + 间距」的
       *   padding-top 让出空间（按快照还原）。
       */
      function FormatToolbar(props) {
        var sessionId = props.sessionId
        var store = modeRegistry.for(sessionId)
        var mode = useModeSnapshot(store)
        var canPrompt = props.useAccess('session/prompt') !== false
        var removed = props.useSession(selectRemoved)
        var phase = props.useInput(selectPhase)
        var draft = props.useInput(selectDraft)
        var occurrences = props.useInput(selectOccurrences)
        var hostState = React.useState('pending')
        var host = hostState[0]
        var setHost = hostState[1]
        var geometryState = React.useState(null)
        var geometry = geometryState[0]
        var setGeometry = geometryState[1]
        var rootRef = React.useRef(null)
        var paddedRef = React.useRef(null)
        /** 最近一次量到的工具栏高度：Preview 模式下工具栏不渲染，用它维持让位区高度稳定。 */
        var toolbarHeightRef = React.useRef(TOOLBAR_FALLBACK_HEIGHT)
        var inputActions = props.inputActions
        var channelReady = inputChannelReady(inputActions)

        // ① 能力探测：找不到 composer 卡片就把整个入口隐掉（零 DOM 残留），只留一条 warn。
        //    组件在 Preview 模式下仍然常驻挂载（只返回 null），因此卡片句柄始终在位，
        //    预览面板随时都能测到编辑器盒子。
        useLayoutEffect(function () {
          var node = rootRef.current
          var card = node !== null && node !== undefined && typeof node.closest === 'function'
            ? node.closest(COMPOSER_CARD_SELECTOR)
            : null
          if (card === null || card === undefined) {
            setHost('missing')
            warnOnce('composer-card', '找不到 composer 卡片（[data-composer-card]），Markdown 格式工具栏已静默关闭。')
            return function () { store.attachHost(null) }
          }
          store.attachHost(card)
          setHost('ready')
          return function () { store.attachHost(null) }
        }, [store, setHost])

        // ② 给「卡片流式内容起点」让位：工具栏固定在卡片内容顶部，让位 padding 加在
        //    流式起点上（有附件时是附件条，没有时是编辑器滚动盒），于是顺序永远是
        //    工具栏 → 附件 → 正文；工具栏 top 不随附件出现而下移。
        //    Preview 模式**保留**让位 padding：预览面板的切换行落在让位区里，
        //    正文才有高度（否则单行草稿时头部会吃掉全部面板高度）。
        //    还原只发生在卸载 / 结构不可用 / 门禁关闭时（见 ③），不随 mode 变化。
        useLayoutEffect(function () {
          if (host !== 'ready' || !canPrompt || removed) {
            if (paddedRef.current !== null) {
              restoreEditorPadding(paddedRef.current)
              paddedRef.current = null
            }
            setGeometry(null)
            return undefined
          }
          if (!channelReady) {
            warnOnce('format-channel', '宿主未提供 insertText 草稿通道，格式工具栏已降级为只读。')
          }
          function sync() {
            var card = store.getHost()
            var box = measureComposerBox(card)
            if (box === null) {
              if (paddedRef.current !== null) {
                restoreEditorPadding(paddedRef.current)
                paddedRef.current = null
              }
              setGeometry(null)
              warnOnce('composer-geometry', '测不到 composer 编辑器盒子，Markdown 格式工具栏已静默关闭。')
              return
            }
            var scroll = typeof card.querySelector === 'function' ? card.querySelector(COMPOSER_BOX_SELECTOR) : null
            if (scroll === null || scroll === undefined) {
              if (paddedRef.current !== null) {
                restoreEditorPadding(paddedRef.current)
                paddedRef.current = null
              }
              setGeometry(null)
              warnOnce('composer-geometry', '找不到编辑器滚动盒（[data-input-scroll]），Markdown 格式工具栏已静默关闭。')
              return
            }
            // 流式起点：overlay 锚点之后、滚动盒之前的第一个有盒子的元素（附件条/滚动盒）。
            // 绝不往 contenteditable 本身写样式：起点只能是滚动盒或它之前的容器。
            var flowStart = findComposerFlowStart(card, scroll)
            if (flowStart === null || flowStart === undefined || flowStart === box.editor) {
              flowStart = scroll
            }
            if (flowStart === card.querySelector(COMPOSER_INPUT_SELECTOR)) {
              if (paddedRef.current !== null) {
                restoreEditorPadding(paddedRef.current)
                paddedRef.current = null
              }
              setGeometry(null)
              warnOnce('composer-geometry', '找不到可让位的容器（[data-input-scroll]），Markdown 格式工具栏已静默关闭。')
              return
            }
            var flowTop = measureFlowTop(card, flowStart)
            if (flowTop === null) {
              if (paddedRef.current !== null) {
                restoreEditorPadding(paddedRef.current)
                paddedRef.current = null
              }
              setGeometry(null)
              warnOnce('composer-geometry', '测不到卡片流式起点，Markdown 格式工具栏已静默关闭。')
              return
            }
            if (paddedRef.current !== null && paddedRef.current !== flowStart) {
              restoreEditorPadding(paddedRef.current)
              paddedRef.current = null
            }
            var node = rootRef.current
            var toolbarHeight = node === null ? toolbarHeightRef.current : measureElementHeight(node)
            if (node !== null) toolbarHeightRef.current = toolbarHeight
            applyEditorPadding(flowStart, toolbarHeight + TOOLBAR_GAP_PX)
            paddedRef.current = flowStart
            // 圆角贴合：让工具栏顶部两角与卡片圆角一致，避免卡片圆角外露出直角背景块。
            var radius = readCardCornerRadius(card)
            var top = flowTop
            setGeometry(function (previous) {
              if (previous !== null && previous !== undefined && previous.top === top
                && previous.radius !== undefined
                && previous.radius.topLeft === radius.topLeft
                && previous.radius.topRight === radius.topRight) return previous
              return { top: top, radius: radius }
            })
          }
          sync()
          var scheduled = null
          function schedule() {
            if (scheduled !== null) return
            if (win !== null && win !== undefined && typeof win.requestAnimationFrame === 'function') {
              scheduled = win.requestAnimationFrame(function () {
                scheduled = null
                try { sync() } catch (error) { /* 测量失败保持上一次几何 */ }
              })
              return
            }
            if (setTimer === null) return
            scheduled = setTimer(function () {
              scheduled = null
              try { sync() } catch (error) { /* 测量失败保持上一次几何 */ }
            }, 0)
          }
          var disposeObservation = observeComposerResize(store.getHost(), schedule, ResizeObserverCtor, win)
          return function () {
            try { disposeObservation() } catch (error) { /* 已释放 */ }
            if (scheduled !== null && win !== null && win !== undefined && typeof win.cancelAnimationFrame === 'function') {
              try { win.cancelAnimationFrame(scheduled) } catch (error) { /* 已取消 */ }
            }
            scheduled = null
            // 不在这里还原 padding：Preview 模式依赖让位区承载切换行。
          }
        }, [host, mode, store, channelReady, canPrompt, removed, setGeometry])

        // ③ 卸载时还原让位 padding（退出 Write / Preview、禁用插件都回到上游原样）。
        useLayoutEffect(function () {
          return function () {
            if (paddedRef.current !== null) {
              restoreEditorPadding(paddedRef.current)
              paddedRef.current = null
            }
          }
        }, [])

        if (host === 'missing') return null
        if (!canPrompt || removed) return null
        if (mode !== MODE_WRITE) return null

        var copy = resolveFormatCopy()
        var previewCopy = resolvePreviewCopy()
        var locked = phase !== 'plain'
        var selectMode = makeModeSelector(store, sessionId)

        function readSelection() {
          var captured = captureInsertionSpan(inputActions)
          if (captured === null) return null
          var list = occurrences === null || occurrences === undefined ? EMPTY_LIST : occurrences
          return {
            captured: captured,
            start: detectOffsetToClipboard(captured.start, list),
            end: detectOffsetToClipboard(captured.end, list),
            occurrences: list,
          }
        }

        function runAction(action) {
          if (locked) return false
          if (!channelReady) {
            warnOnce('format-channel', '宿主未提供 insertText 草稿通道，格式动作已跳过。')
            return false
          }
          var selection = readSelection()
          if (selection === null) {
            warnOnce('format-channel', '读不到草稿选区，格式动作已跳过。')
            return false
          }
          var plan = planFormat(action, {
            draft: draft,
            start: selection.start,
            end: selection.end,
            occurrences: selection.occurrences,
            copy: copy,
          })
          var applied = runFormatPlan(plan, inputActions, selection.occurrences, warnOnce, selection.captured)
          if (applied) focusComposer(sessionId)
          return applied
        }

        function renderTool(action) {
          var meta = copy.tools[action]
          return React.createElement('button', {
            key: action,
            type: 'button',
            className: 'dsh-md-tool',
            'data-dsh-md-tool': action,
            'aria-label': meta.label,
            title: meta.hint,
            disabled: locked || !channelReady,
            onMouseDown: keepComposerFocus,
            onClick: function () { runAction(action) },
          }, renderToolIcon(action))
        }

        var toolNodes = []
        for (var index = 0; index < TOOL_ACTIONS.length; index++) {
          toolNodes.push(renderTool(TOOL_ACTIONS[index]))
          if (TOOL_SEPARATOR_AFTER[TOOL_ACTIONS[index]] === true) {
            toolNodes.push(React.createElement('span', {
              key: 'sep-' + TOOL_ACTIONS[index],
              className: 'dsh-md-tool-sep',
              'data-dsh-md-tool-sep': '1',
              'aria-hidden': 'true',
            }))
          }
        }

        var style = {}
        if (geometry !== null && geometry !== undefined) {
          style.top = geometry.top + 'px'
          // 顶部两角与卡片圆角一致：卡片圆角之外不会露出工具栏的直角背景块。
          if (geometry.radius !== undefined && geometry.radius !== null) {
            style.borderTopLeftRadius = geometry.radius.topLeft
            style.borderTopRightRadius = geometry.radius.topRight
          }
        } else {
          style.visibility = 'hidden'
        }

        return React.createElement('div', {
          ref: rootRef,
          className: 'dsh-md-toolbar',
          'data-dsh-md': 'toolbar',
          'data-dsh-md-toolbar': '1',
          role: 'toolbar',
          'aria-label': copy.group,
          style: style,
        },
        React.createElement('div', {
          key: 'tools',
          className: 'dsh-md-tools',
          'data-dsh-md-tools': '1',
        }, toolNodes),
        React.createElement('div', {
          key: 'modes',
          className: 'dsh-md-toolbar-modes',
          'data-dsh-md-toolbar-modes': '1',
        }, renderModeSwitch(mode, locked, previewCopy, selectMode)))
      }
      FormatToolbar.displayName = 'MarkdownSessionFormatToolbar'

      function PreviewPanel(props) {
        var sessionId = props.sessionId
        var store = modeRegistry.for(sessionId)
        var mode = useModeSnapshot(store)
        var canPrompt = props.useAccess('session/prompt') !== false
        var removed = props.useSession(selectRemoved)
        var draft = props.useInput(selectDraft)
        var sizeState = React.useState(null)
        var geometry = sizeState[0]
        var setGeometry = sizeState[1]
        var bodyRef = React.useRef(null)
        var phase = props.useInput(selectPhase)

        // 只有 Preview 模式才真的跑渲染管线（Write 模式下 html 恒为空，不做无谓解析）。
        var html = React.useMemo(function () {
          return mode === MODE_PREVIEW ? renderUserMarkdown(draft) : ''
        }, [mode, draft])

        /**
         * 预览面板几何：只盖「正文区」（附件保持可见），切换行画在面板上方的让位区里。
         *
         *   top    = 正文盒（[data-composer-input]）的 top（没有附件时 = 滚动盒 top + 让位 padding）
         *   bottom = 编辑器滚动盒的 bottom（底部恰好在编辑器盒子上，不压发送按钮）
         *   band   = 让位区高度（我们写在流式起点上的 padding-top），交给浮动头部使用
         *   stripTop = 让位区顶端相对面板的偏移（负数 → 面板上方）
         *
         * 正文盒可能比可视区高（长草稿可滚动），所以绝不拿正文底去撑面板底。
         * 降级（只有正文盒、没有滚动盒）时 band=0，头部退回面板内的行内布局。
         */
        function measurePreviewGeometry() {
          var host = store.getHost()
          var box = measureComposerBox(host)
          if (box === null) return null
          var scroll = host !== null && host !== undefined && typeof host.querySelector === 'function'
            ? host.querySelector(COMPOSER_BOX_SELECTOR)
            : null
          var content = measureComposerContentBox(host)
          // 让位区在「流式起点」上（有附件时是附件条，没有时是滚动盒）；预览面板只盖正文区，
          // 附件仍然可见；切换行画在让位区里（面板上方的浮动头）。
          var flow = findComposerFlowStart(host, scroll === null || scroll === undefined ? box.editor : scroll)
          var band = flow === null || flow === undefined ? 0 : appliedEditorPadding(flow)
          var flowTop = flow === null || flow === undefined ? null : measureFlowTop(host, flow)
          var top = content === null ? box.top : content.top
          var bottom = box.top + box.height
          if (!(bottom > top)) {
            top = box.top
            bottom = box.top + box.height
          }
          if (top < 0) top = 0
          if (bottom < top) bottom = top
          var height = Math.round(bottom - top)
          if (!(height > 0)) return null
          return {
            top: Math.round(top),
            height: height,
            band: band > 0 ? Math.round(band) : 0,
            stripTop: flowTop === null ? 0 : Math.round(flowTop - top),
            radius: readCardCornerRadius(host),
            editor: box.editor,
          }
        }

        useLayoutEffect(function () {
          if (mode !== MODE_PREVIEW) {
            setGeometry(null)
            return undefined
          }
          var box = measureComposerBox(store.getHost())
          if (box === null) {
            setGeometry(null)
            warnOnce('composer-geometry', '测不到 composer 编辑器盒子，预览面板已静默关闭。')
            return undefined
          }
          setGeometry(measurePreviewGeometry())
          return observeComposerResize(box.editor, function () {
            setGeometry(measurePreviewGeometry())
          }, ResizeObserverCtor, win)
        }, [mode, html, store])

        // 宽表沿用消息侧的滚动容器包装（同一份语义与 aria 标签）。
        useLayoutEffect(function () {
          if (mode !== MODE_PREVIEW) return
          decorateUserTables(bodyRef.current, { table: resolvePreviewCopy().table })
        }, [mode, html])

        if (!canPrompt || removed) return null
        if (mode !== MODE_PREVIEW) return null
        if (geometry === null || geometry === undefined) return null

        var copy = resolvePreviewCopy()
        var locked = phase !== 'plain'
        var selectMode = makeModeSelector(store, sessionId)
        var empty = draft.trim() === ''
        // 让位区（band > 0）里画浮动头部：切换行落在面板上方的让位区，不占正文高度；
        // 降级（band = 0）时退回面板内的行内头部。
        var floating = geometry.band > 0
        var headStyle = floating
          ? {
            top: geometry.stripTop + 'px',
            height: geometry.band + 'px',
            borderTopLeftRadius: geometry.radius === undefined ? '0px' : geometry.radius.topLeft,
            borderTopRightRadius: geometry.radius === undefined ? '0px' : geometry.radius.topRight,
          }
          : undefined
        return React.createElement('div', {
          className: 'dsh-md-preview',
          'data-dsh-md': 'preview',
          'data-dsh-md-preview': '1',
          role: 'region',
          'aria-label': copy.region,
          style: { top: geometry.top + 'px', height: geometry.height + 'px' },
          onClick: handlePreviewClick,
        },
        // 工具栏在 Preview 里隐藏，但 Write/Preview 切换必须还在（否则回不到 Write）：
        // 切回入口跟随预览面板头部。
        React.createElement('div', {
          key: 'head',
          className: 'dsh-md-preview-head',
          'data-dsh-md-preview-head': '1',
          'data-dsh-md-preview-head-floating': floating ? '1' : undefined,
          style: headStyle,
        }, renderModeSwitch(mode, locked, copy, selectMode)),
        empty
          ? React.createElement('div', {
            key: 'empty',
            className: 'dsh-md-preview-empty',
            'data-dsh-md-preview-empty': '1',
          }, copy.empty)
          : React.createElement('div', {
            key: 'body',
            ref: bodyRef,
            className: 'dsh-md-preview-body',
            'data-dsh-md-preview-body': '1',
            dangerouslySetInnerHTML: { __html: html },
          }))
      }
      PreviewPanel.displayName = 'MarkdownSessionPreviewPanel'

      /** 外层只管「标准 props 是否齐备」——不调用任何 Hook，因此可以提前返回。 */
      function ToolbarSeat(props) {
        if (!standardPropsReady(props)) return null
        return React.createElement(FormatToolbar, props)
      }
      ToolbarSeat.displayName = 'MarkdownSessionFormatToolbarSeat'

      function PanelSeat(props) {
        if (!standardPropsReady(props)) return null
        return React.createElement(PreviewPanel, props)
      }
      PanelSeat.displayName = 'MarkdownSessionPreviewPanelSeat'

      return {
        toolbar: ToolbarSeat,
        panel: PanelSeat,
        focusComposer: focusComposer,
        resolveFormatCopy: resolveFormatCopy,
      }
    }

    /**
     * 往一个 composer 槽注册入口。槽未声明 / 注册失败 → 静默降级（不抛、只 warn 一次）。
     * @returns 注册 disposer 或 null
     */
    function installComposerSlot(ctx, name, id, order, component) {
      if (component === null || component === undefined) return null
      if (ctx === null || ctx === undefined || !ctx.slots) return null
      if (typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') return null
      try {
        var disposer = ctx.slots.inject(name, function () {
          return ctx.slots.register({ name: name, id: id, order: order }, component)
        })
        return typeof disposer === 'function' ? disposer : null
      } catch (error) {
        // 两个槽入口属于同一项能力：同一次失败只提示一条（去重键共用）。
        warnOnce('composer-slot', '输入框扩展槽（' + name + '）注册失败，格式工具栏 / Write·Preview 已静默关闭。')
        return null
      }
    }

    /* ---------------- 助手 DOM 后处理安装 ---------------- */

    function installAssistantProcessor() {
      if (doc === null || doc === undefined) return null
      var patcher = createPatcher({})
      var timer = null
      var stopped = false

      function run() {
        if (stopped) return
        if (typeof doc.querySelectorAll !== 'function') return
        var roots
        try {
          roots = doc.querySelectorAll(ASSISTANT_ROOT_SELECTOR)
        } catch (error) {
          return
        }
        for (var index = 0; index < roots.length; index++) {
          try { patcher.scan(roots[index]) } catch (error) { /* 单条消息失败不影响其它消息 */ }
        }
      }

      function schedule() {
        if (stopped || setTimer === null) return
        if (timer !== null) return
        timer = setTimer(function () {
          timer = null
          try { run() } catch (error) { /* 异步回调不抛出 */ }
        }, DEBOUNCE_MS)
      }

      var observer = null
      if (MutationObserverCtor !== null && typeof MutationObserverCtor === 'function') {
        try {
          observer = new MutationObserverCtor(schedule)
          observer.observe(doc.body || doc.documentElement, {
            childList: true,
            subtree: true,
            characterData: true,
          })
        } catch (error) {
          observer = null
        }
      }
      run()

      return {
        scanNow: run,
        dispose: function () {
          stopped = true
          if (timer !== null && clearTimer !== null) clearTimer(timer)
          timer = null
          try { if (observer !== null) observer.disconnect() } catch (error) { /* 已断开 */ }
          patcher.dispose()
          removeHook()
        },
        patcher: patcher,
      }
    }

    /* ---------------- 会话消息代码复制：助手消息浮动层 + 统一事件委托 ---------------- */

    function elementOf(node) {
      if (node === null || node === undefined) return null
      if (node.nodeType === 1) return node
      if (node.nodeType === 3) return node.parentNode !== null && node.parentNode !== undefined && node.parentNode.nodeType === 1 ? node.parentNode : null
      return null
    }

    function closestOf(node, selector) {
      var element = elementOf(node)
      if (element === null || typeof element.closest !== 'function') return null
      try { return element.closest(selector) } catch (error) { return null }
    }

    /**
     * 装一套「代码复制」能力：
     *   ① 用户消息：decorateUserCode 注入的真实按钮（本管理器统一处理点击/反馈/卸载）；
     *   ② 助手消息：body 浮动层 + 事件委托，只在行内代码上出现；代码块保持上游自带按钮。
     * 浮层与所有监听都登记在返回的 dispose 里，卸载后 DOM 与监听全部消失。
     */
    function installCodeCopy() {
      if (doc === null || doc === undefined || typeof doc.addEventListener !== 'function') return null
      var host = doc.body || doc.documentElement
      if (host === null || host === undefined || typeof host.appendChild !== 'function') return null
      var labels = resolveCopyLabels()
      var layer = doc.createElement('div')
      layer.setAttribute(COPY_LAYER_ATTR, '1')
      layer.setAttribute('aria-hidden', 'true')
      layer.setAttribute('data-visible', '0')
      var floatingButton = createCopyButton('floating', labels)
      // 助手行内代码本身不可聚焦（零侵入），浮动按钮作为唯一键盘入口进入 tab 序：
      // 聚焦时定位到当前/视口内第一段，方向键切换目标，Enter/Space 复制。
      floatingButton.setAttribute('tabindex', '0')
      layer.appendChild(floatingButton)
      try { host.appendChild(layer) } catch (error) { return null }

      var active = null
      var hideTimer = null
      /** 用户消息行内按钮是绝对定位在气泡内边距里的：指针离开代码后还要能移到按钮上，
          所以显形由 JS 的延迟隐藏控制（纯 CSS :hover 在指针离开代码时会立刻失形）。 */
      var hoveredInlineButton = null
      var inlineHideTimer = null
      /** 代码→按钮的指针走廊：指针在两者包围盒内移动时保持按钮可见。 */
      var inlineCorridor = null
      var floatingCorridor = null
      /** 键盘聚焦浮动按钮时播报/定位用的当前代码片段。 */
      var floatingSnippet = ''
      var destroyed = false
      var feedbackTimers = new Map()
      var listeners = []

      function clearHideTimer() {
        if (hideTimer !== null && clearTimer !== null) clearTimer(hideTimer)
        hideTimer = null
      }

      function clearInlineHideTimer() {
        if (inlineHideTimer !== null && clearTimer !== null) clearTimer(inlineHideTimer)
        inlineHideTimer = null
      }

      function corridorBetween(first, second, padding) {
        if (first === null || first === undefined || second === null || second === undefined) return null
        if (!(Number(first.width) >= 0) || !(Number(second.width) >= 0)) return null
        return {
          left: Math.min(Number(first.left), Number(second.left)) - padding,
          right: Math.max(Number(first.right), Number(second.right)) + padding,
          top: Math.min(Number(first.top), Number(second.top)) - padding,
          bottom: Math.max(Number(first.bottom), Number(second.bottom)) + padding,
        }
      }

      function withinCorridor(corridor, x, y) {
        return corridor !== null
          && x >= corridor.left && x <= corridor.right
          && y >= corridor.top && y <= corridor.bottom
      }

      function hide() {
        clearHideTimer()
        active = null
        floatingCorridor = null
        if (layer.getAttribute('data-visible') === '0') return
        layer.setAttribute('data-visible', '0')
        layer.setAttribute('aria-hidden', 'true')
      }

      function scheduleHide() {
        if (destroyed || hideTimer !== null) return
        if (setTimer === null) { hide(); return }
        hideTimer = setTimer(function () {
          hideTimer = null
          if (!destroyed) hide()
        }, COPY_HIDE_DELAY_MS)
      }

      function hideInlineButton() {
        if (hoveredInlineButton !== null) hoveredInlineButton.removeAttribute('data-shown')
        hoveredInlineButton = null
        inlineCorridor = null
      }

      function showInlineButton(button) {
        if (button === null || button === undefined) return
        clearInlineHideTimer()
        if (hoveredInlineButton !== null && hoveredInlineButton !== button) hoveredInlineButton.removeAttribute('data-shown')
        hoveredInlineButton = button
        button.setAttribute('data-shown', '1')
        // 记录「代码 → 按钮」走廊，真实鼠标沿路径移动时保持可见（否则按钮在几百 px
        // 外、160-400ms 就隐藏，指针永远移不到）。
        try {
          var wrapper = button.parentNode
          var code = wrapper !== null && wrapper !== undefined && typeof wrapper.querySelector === 'function' ? wrapper.querySelector('code') : null
          if (code !== null && code !== undefined && typeof button.getBoundingClientRect === 'function') {
            inlineCorridor = corridorBetween(code.getBoundingClientRect(), button.getBoundingClientRect(), 16)
          }
        } catch (error) { inlineCorridor = null }
      }

      function scheduleInlineHide() {
        if (destroyed || hoveredInlineButton === null || inlineHideTimer !== null) return
        if (setTimer === null) { hideInlineButton(); return }
        inlineHideTimer = setTimer(function () {
          inlineHideTimer = null
          if (!destroyed) hideInlineButton()
        }, COPY_INLINE_HIDE_MS)
      }

      function inLayer(node) {
        if (layer === null || node === null || node === undefined) return false
        if (node === layer || node === floatingButton) return true
        if (typeof node.nodeType !== 'number') return false
        return typeof layer.contains === 'function' && layer.contains(node)
      }

      /** 这条 code 是否属于「助手消息正文」：排除代码块、思考块、预览、用户消息与编辑区。 */
      function isAssistantInlineCode(code) {
        var node = code
        while (node !== null && node !== undefined) {
          if (node.nodeType === 1) {
            var tag = String(node.tagName || '').toUpperCase()
            if (tag === 'PRE') return false
            if (node.getAttribute) {
              if (node.getAttribute('data-dsh-md') === 'preview') return false
              if (node.getAttribute('data-dsh-md') === 'user') return false
              if (node.getAttribute('contenteditable') === 'true') return false
              if (node.getAttribute('data-variant') === 'think') return false
              if (node.getAttribute('data-chat-group-part') === 'reasoning') return false
              if (node.getAttribute('data-code-block-content') !== null) return false
              if (node.getAttribute(COPY_INLINE_ATTR) === '1' || node.getAttribute(COPY_BLOCK_ATTR) === '1') return false
            }
          }
          node = node.parentNode
        }
        return closestOf(code, '[data-chat-flow-kind="assistant-step"]') !== null
      }

      function resolveInlineCode(node) {
        var code = closestOf(node, 'code')
        if (code === null) return null
        if (!isAssistantInlineCode(code)) return null
        return code
      }

      /** 助手消息里所有可复制的行内代码（键盘入口按需收集，不缓存 DOM 引用）。 */
      function collectAssistantInlineCodes() {
        if (doc === null || doc === undefined || typeof doc.querySelectorAll !== 'function') return []
        var candidates
        // 用简单选择器收集全部 code 再过滤：避免依赖后代组合选择器（DOM 桩/旧宿主都能跑），
        // 也避免每次按键都构造复杂选择器。
        try { candidates = doc.querySelectorAll('code') } catch (error) { return [] }
        var out = []
        for (var index = 0; index < candidates.length; index++) {
          var code = candidates[index]
          if (code !== null && code !== undefined && isAssistantInlineCode(code)) out.push(code)
        }
        return out
      }

      /** Tab 聚焦浮动按钮时的目标：优先当前/视口内第一段，否则全文档第一段。 */
      function pickFocusTarget() {
        var codes = collectAssistantInlineCodes()
        if (codes.length === 0) return null
        if (active !== null && codes.indexOf(active) >= 0) return active
        var viewHeight = 0
        try { viewHeight = Number(win !== null && win !== undefined ? win.innerHeight : 0) || 0 } catch (error) { viewHeight = 0 }
        if (viewHeight > 0) {
          for (var index = 0; index < codes.length; index++) {
            try {
              var rect = codes[index].getBoundingClientRect()
              if (Number(rect.bottom) > 0 && Number(rect.top) < viewHeight) return codes[index]
            } catch (error) { /* 跳过测量失败的节点 */ }
          }
        }
        return codes[0]
      }

      /** 键盘方向键在助手行内代码之间循环（不改变焦点，只移动浮动按钮）。 */
      function cycleFloatingTarget(step) {
        var codes = collectAssistantInlineCodes()
        if (codes.length === 0) { hide(); return }
        var index = active === null ? -1 : codes.indexOf(active)
        var next = index < 0 ? 0 : (index + step + codes.length) % codes.length
        show(codes[next])
      }

      function show(code) {
        clearHideTimer()
        active = code
        floatingSnippet = String(code == null || code.textContent == null ? '' : code.textContent).replace(/\s+/g, ' ').trim().slice(0, 40)
        var anchor = inlineCopyAnchor(code, COPY_BUTTON_WIDTH, COPY_BUTTON_HEIGHT, true)
        if (anchor === null) {
          hide()
          return
        }
        var viewWidth = 0
        try {
          viewWidth = Number(win !== null && win !== undefined ? win.innerWidth : 0) || 0
        } catch (error) { /* 量不到视口就只做相对定位 */ }
        layer.style.top = anchor.top + 'px'
        if (anchor.anchor === 'right' && viewWidth > 0) {
          layer.style.left = 'auto'
          layer.style.right = (viewWidth - anchor.right) + 'px'
        } else {
          layer.style.right = 'auto'
          layer.style.left = anchor.left + 'px'
        }
        layer.setAttribute('data-visible', '1')
        layer.setAttribute('aria-hidden', 'false')
        updateFloatingLabel(labels.copy)
        try {
          floatingCorridor = corridorBetween(code.getBoundingClientRect(), layer.getBoundingClientRect(), 16)
        } catch (error) { floatingCorridor = null }
      }

      /** 浮动按钮的 aria-label：带上当前代码片段，键盘用户知道会复制哪一段。 */
      function updateFloatingLabel(prefix) {
        var suffix = floatingSnippet === '' ? '' : ('：' + floatingSnippet)
        floatingButton.setAttribute('aria-label', prefix + suffix)
        floatingButton.setAttribute('title', prefix + suffix)
      }

      function resetCopyButton(button) {
        if (button === null || button === undefined) return
        button.removeAttribute(COPY_COPIED_ATTR)
        if (button === floatingButton) updateFloatingLabel(labels.copy)
        else button.setAttribute('aria-label', labels.copy)
        var text = typeof button.querySelector === 'function' ? button.querySelector('[data-dsh-md-copy-text]') : null
        if (text !== null && text !== undefined) {
          text.textContent = ''
          text.setAttribute('hidden', '')
        }
      }

      function flashCopied(button) {
        if (destroyed || button === null || button === undefined) return
        var previous = feedbackTimers.get(button)
        if (previous !== undefined) {
          if (clearTimer !== null) clearTimer(previous)
          feedbackTimers.delete(button)
        }
        if (setTimer === null) return // 没有定时器就不进入「已复制」态，避免状态卡死
        button.setAttribute(COPY_COPIED_ATTR, '1')
        if (button === floatingButton) updateFloatingLabel(labels.copied)
        else button.setAttribute('aria-label', labels.copied)
        var text = typeof button.querySelector === 'function' ? button.querySelector('[data-dsh-md-copy-text]') : null
        if (text !== null && text !== undefined) {
          text.textContent = labels.copied
          text.removeAttribute('hidden')
        }
        var timer = setTimer(function () {
          feedbackTimers.delete(button)
          if (!destroyed) resetCopyButton(button)
        }, COPY_FEEDBACK_MS)
        feedbackTimers.set(button, timer)
      }

      /** 从按钮反推要复制的原文：用户消息读插件包裹层，浮动层读当前悬停的 code。 */
      function buttonCopyText(button) {
        var kind = button.getAttribute(COPY_ATTR)
        if (kind === 'floating') {
          if (active === null || active === undefined) return null
          return String(active.textContent == null ? '' : active.textContent)
        }
        var holder = button.parentNode
        if (holder === null || holder === undefined || typeof holder.querySelector !== 'function') return null
        var code = holder.querySelector('code')
        if (code === null) {
          if (kind !== 'block') return null
          code = holder.querySelector('pre')
        }
        if (code === null) return null
        if (kind === 'block') return codeBlockCopyText(code)
        return String(code.textContent == null ? '' : code.textContent)
      }

      /**
       * 旧版回退：非安全上下文（例如 http://192.168.x.x:3080）里 navigator.clipboard
       * 可能不存在。用临时 textarea + execCommand('copy') 选中所选文本复制，
       * 完成后移除 textarea 并还原原选区/焦点。失败返回 false（上层静默降级）。
       */
      function legacyCopyText(text) {
        if (doc === null || doc === undefined || typeof doc.execCommand !== 'function') return false
        var host = doc.body || doc.documentElement
        if (host === null || host === undefined || typeof host.appendChild !== 'function') return false
        if (typeof doc.createElement !== 'function') return false
        var textarea = doc.createElement('textarea')
        try {
          textarea.value = text
          textarea.setAttribute('readonly', '')
          textarea.setAttribute('aria-hidden', 'true')
          textarea.style.position = 'fixed'
          textarea.style.top = '-1000px'
          textarea.style.left = '-1000px'
          textarea.style.opacity = '0'
        } catch (error) {
          return false
        }
        var savedRanges = null
        var previousActive = null
        try {
          var selection = typeof doc.getSelection === 'function' ? doc.getSelection() : null
          if (selection !== null && selection !== undefined && selection.rangeCount > 0) {
            savedRanges = []
            for (var rangeIndex = 0; rangeIndex < selection.rangeCount; rangeIndex++) {
              savedRanges.push(selection.getRangeAt(rangeIndex).cloneRange())
            }
          }
        } catch (error) { savedRanges = null }
        try { previousActive = doc.activeElement } catch (error) { previousActive = null }
        try { host.appendChild(textarea) } catch (error) { return false }
        var copied = false
        try {
          if (typeof textarea.focus === 'function') textarea.focus()
          if (typeof textarea.select === 'function') textarea.select()
          if (typeof textarea.setSelectionRange === 'function') {
            try { textarea.setSelectionRange(0, String(text).length) } catch (error) { /* 部分输入类型不支持 */ }
          }
          copied = doc.execCommand('copy') === true
        } catch (error) {
          copied = false
        }
        try {
          if (textarea.parentNode !== null && textarea.parentNode !== undefined) textarea.parentNode.removeChild(textarea)
        } catch (error) { /* 已移除 */ }
        try {
          if (savedRanges !== null && typeof doc.getSelection === 'function') {
            var current = doc.getSelection()
            if (current !== null && current !== undefined) {
              current.removeAllRanges()
              for (var restoreIndex = 0; restoreIndex < savedRanges.length; restoreIndex++) current.addRange(savedRanges[restoreIndex])
            }
          }
        } catch (error) { /* 选区还原失败不影响复制结果 */ }
        try {
          if (previousActive !== null && previousActive !== undefined && previousActive !== textarea && typeof previousActive.focus === 'function') {
            previousActive.focus()
          }
        } catch (error) { /* 焦点还原失败不影响复制结果 */ }
        return copied
      }

      /** 优先 Clipboard API；不可用/被拒时回退 execCommand；都失败才算降级。 */
      function writeClipboard(text) {
        var clipboard = null
        try {
          var navigatorRef = win !== null && win !== undefined ? win.navigator : null
          clipboard = navigatorRef !== null && navigatorRef !== undefined ? navigatorRef.clipboard : null
        } catch (error) { clipboard = null }
        if (clipboard !== null && clipboard !== undefined && typeof clipboard.writeText === 'function') {
          var result = null
          var failed = false
          try { result = clipboard.writeText(text) } catch (error) { failed = true }
          if (failed) return Promise.resolve(legacyCopyText(text))
          if (result !== null && result !== undefined && typeof result.then === 'function') {
            return result.then(function () { return true }, function () { return legacyCopyText(text) })
          }
          // 同步实现（少数 polyfill）没抛错就按成功处理。
          return Promise.resolve(true)
        }
        return Promise.resolve(legacyCopyText(text))
      }

      function copyButton(button) {
        var text = buttonCopyText(button)
        if (text === null) return
        var pending = writeClipboard(text)
        pending.then(function (ok) {
          if (ok === true) flashCopied(button)
          else warnOnce('copy-write', '复制到剪贴板失败（已静默降级）。')
        }, function () {
          warnOnce('copy-write', '复制到剪贴板失败（已静默降级）。')
        })
      }

      function closestCopyButton(node) {
        return closestOf(node, '[' + COPY_ATTR + ']')
      }

      function onPointerOver(event) {
        if (destroyed || event === null || event === undefined) return
        if (inLayer(event.target)) { clearHideTimer(); return }
        // 用户消息的行内按钮：先按当前气泡几何重新贴一次，再用 data-shown 显形。
        // 按钮位于气泡右内边距（不在代码元素上方），不能依赖 :hover 的祖先关系，
        // 否则指针一离开代码按钮就消失、根本移不过去。
        var userWrapper = closestOf(event.target, '[' + COPY_INLINE_ATTR + ']')
        if (userWrapper !== null) {
          var userButton = typeof userWrapper.querySelector === 'function' ? userWrapper.querySelector('[' + COPY_ATTR + ']') : null
          if (userButton !== null && userButton !== undefined) {
            positionInlineButton(userButton)
            showInlineButton(userButton)
          }
          return
        }
        var code = resolveInlineCode(event.target)
        if (code !== null) {
          if (code !== active) show(code)
          return
        }
        if (active !== null) scheduleHide()
      }

      function onPointerOut(event) {
        if (destroyed || event === null || event === undefined) return
        var related = event.relatedTarget
        // 用户消息行内按钮：指针离开代码/包裹层后延迟隐藏；移到按钮上则保持。
        var leftWrapper = closestOf(event.target, '[' + COPY_INLINE_ATTR + ']')
        if (leftWrapper !== null) {
          var leftButton = typeof leftWrapper.querySelector === 'function' ? leftWrapper.querySelector('[' + COPY_ATTR + ']') : null
          if (leftButton !== null && leftButton !== undefined) {
            if (related !== null && related !== undefined && (related === leftButton || (typeof leftButton.contains === 'function' && leftButton.contains(elementOf(related))))) return
            scheduleInlineHide()
          }
          return
        }
        var leftInlineButton = closestOf(event.target, '[' + COPY_ATTR + ']')
        if (leftInlineButton !== null && leftInlineButton.getAttribute(COPY_ATTR) === 'inline') {
          if (related !== null && related !== undefined && closestOf(related, '[' + COPY_INLINE_ATTR + ']') === leftInlineButton.parentNode) return
          scheduleInlineHide()
          return
        }
        if (inLayer(event.target)) {
          if (related === null || related === undefined || !inLayer(related)) scheduleHide()
          return
        }
        if (active === null) return
        if (inLayer(related)) { clearHideTimer(); return }
        var code = resolveInlineCode(event.target)
        if (code === null) return
        if (related !== null && related !== undefined && typeof code.contains === 'function' && code.contains(related)) return
        scheduleHide()
      }

      function onPointerMove(event) {
        if (destroyed || event === null || event === undefined) return
        var x = Number(event.clientX)
        var y = Number(event.clientY)
        if (!isFinite(x) || !isFinite(y)) return
        // 指针在「代码 → 按钮」走廊内移动时保持可见：真实鼠标要穿过后随正文/空白，
        // 仅靠一个几百 ms 的隐藏延迟永远走不到按钮（评审 CDP 实测 560ms 路径）。
        if (hoveredInlineButton !== null) {
          if (withinCorridor(inlineCorridor, x, y)) clearInlineHideTimer()
          else scheduleInlineHide()
        }
        if (active !== null) {
          if (withinCorridor(floatingCorridor, x, y)) clearHideTimer()
          else scheduleHide()
        }
      }

      function onFocusIn(event) {
        if (destroyed || event === null || event === undefined) return
        if (event.target === floatingButton) {
          // 键盘入口：Tab 到浮动按钮时自动定位到当前/视口内第一段助手行内代码，
          // 方向键可继续切换，Enter/Space 复制（按钮原生行为）。
          var target = pickFocusTarget()
          if (target !== null) show(target)
          else hide()
          return
        }
        if (inLayer(event.target)) { clearHideTimer(); return }
        // 用户消息按钮被键盘聚焦：重新贴位置（气泡宽度可能已随窗口变化）。
        var focusedButton = closestOf(event.target, '[' + COPY_ATTR + ']')
        if (focusedButton !== null && focusedButton.getAttribute(COPY_ATTR) === 'inline' && focusedButton.parentNode) {
          positionInlineButton(focusedButton)
          return
        }
        var userWrapper = closestOf(event.target, '[' + COPY_INLINE_ATTR + ']')
        if (userWrapper !== null) {
          var userButton = typeof userWrapper.querySelector === 'function' ? userWrapper.querySelector('[' + COPY_ATTR + ']') : null
          if (userButton !== null && userButton !== undefined) positionInlineButton(userButton)
          return
        }
        var code = resolveInlineCode(event.target)
        if (code !== null) show(code)
      }

      function onFocusOut(event) {
        if (destroyed || event === null || event === undefined) return
        if (event.target === floatingButton) {
          if (event.relatedTarget === null || event.relatedTarget === undefined || !inLayer(event.relatedTarget)) scheduleHide()
          return
        }
        if (active === null) return
        if (inLayer(event.relatedTarget)) { clearHideTimer(); return }
        scheduleHide()
      }

      function onKeyDown(event) {
        if (destroyed || event === null || event === undefined) return
        if (event.target === floatingButton) {
          if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
            cycleFloatingTarget(1)
            if (typeof event.preventDefault === 'function') event.preventDefault()
            return
          }
          if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
            cycleFloatingTarget(-1)
            if (typeof event.preventDefault === 'function') event.preventDefault()
            return
          }
        }
        if (event.key === 'Escape' || event.key === 'Esc') {
          hide()
          if (event.target === floatingButton && typeof floatingButton.blur === 'function') floatingButton.blur()
        }
      }

      function onScroll() {
        if (destroyed) return
        if (active !== null) hide()
        hideInlineButton()
      }

      function onResize() {
        if (destroyed) return
        if (active !== null) hide()
        hideInlineButton()
        positionAllInlineButtons()
      }

      function onPressStart(event) {
        if (destroyed || event === null || event === undefined) return
        var button = closestCopyButton(event.target)
        if (button === null) return
        // 不让点击复制按钮触发文本选中/焦点转移；按钮本身仍可用 Enter/Space 激活。
        if (typeof event.preventDefault === 'function') event.preventDefault()
      }

      function onClick(event) {
        if (destroyed || event === null || event === undefined) return
        var button = closestCopyButton(event.target)
        if (button === null) return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
        copyButton(button)
      }

      function listen(type, handler, capture) {
        try {
          doc.addEventListener(type, handler, capture === true)
          listeners.push({ type: type, handler: handler, capture: capture === true })
        } catch (error) { /* 不支持该事件就不注册 */ }
      }

      listen('pointerover', onPointerOver, true)
      listen('pointerout', onPointerOut, true)
      listen('pointermove', onPointerMove, true)
      listen('focusin', onFocusIn, true)
      listen('focusout', onFocusOut, true)
      listen('keydown', onKeyDown, false)
      listen('scroll', onScroll, true)
      listen('resize', onResize, false)
      listen('pointerdown', onPressStart, true)
      listen('mousedown', onPressStart, true)
      listen('click', onClick, true)

      return {
        layer: layer,
        button: floatingButton,
        dispose: function () {
          if (destroyed) return
          destroyed = true
          clearHideTimer()
          if (inlineHideTimer !== null && clearTimer !== null) clearTimer(inlineHideTimer)
          inlineHideTimer = null
          hideInlineButton()
          floatingCorridor = null
          floatingSnippet = ''
          feedbackTimers.forEach(function (timer) {
            if (clearTimer !== null) clearTimer(timer)
          })
          feedbackTimers.clear()
          active = null
          for (var index = 0; index < listeners.length; index++) {
            var entry = listeners[index]
            try { doc.removeEventListener(entry.type, entry.handler, entry.capture) } catch (error) { /* 已移除 */ }
          }
          listeners = []
          try { if (layer.parentNode !== null && layer.parentNode !== undefined) layer.parentNode.removeChild(layer) } catch (error) { /* 已移除 */ }
          // 插件卸载时不等 React 卸载时序：主动拆掉用户消息里已注入的按钮。
          var roots = Array.from(userCopyRoots)
          for (var rootIndex = 0; rootIndex < roots.length; rootIndex++) {
            try { undecorateUserCode(roots[rootIndex]) } catch (error) { /* 单条消息失败不影响其它 */ }
          }
          userCopyRoots.clear()
        },
      }
    }

    /* ---------------- 插件生命周期 ---------------- */

    function apply(ctx) {
      var disposers = []
      var disposed = false

      function addDisposer(disposer) {
        if (typeof disposer === 'function') disposers.push(disposer)
      }

      function dispose() {
        if (disposed) return
        disposed = true
        while (disposers.length > 0) {
          var disposer = disposers.pop()
          try { disposer() } catch (error) { /* 卸载逐项尽力而为 */ }
        }
      }

      if (ctx === null || ctx === undefined || !ctx.slots) return dispose

      if (doc !== null && doc !== undefined && doc.documentElement) {
        try { doc.documentElement.setAttribute(ROOT_ATTR, 'on') } catch (error) { /* 无 DOM 时忽略 */ }
        addDisposer(function () {
          try { doc.documentElement.removeAttribute(ROOT_ATTR) } catch (error) { /* 已移除 */ }
        })
      }

      if (doc !== null && doc !== undefined && doc.head) {
        var styleElement = doc.createElement('style')
        styleElement.setAttribute('data-plugin', PLUGIN_ID)
        styleElement.textContent = CSS
        try { doc.head.appendChild(styleElement) } catch (error) { styleElement = null }
        if (styleElement !== null) {
          addDisposer(function () {
            try { if (styleElement.parentNode !== null) styleElement.parentNode.removeChild(styleElement) } catch (error) { /* 已移除 */ }
          })
        }
      }

      var locale = safeService(ctx, 'locale')
      if (locale !== null && locale !== undefined && typeof locale.register === 'function') {
        try {
          var localeDisposer = locale.register(NS, DICTIONARIES)
          addDisposer(localeDisposer)
        } catch (error) { /* 字典注册失败不影响渲染 */ }
      }

      if (UserTextComponent !== null && typeof ctx.slots.inject === 'function' && typeof ctx.slots.register === 'function') {
        try {
          var slotDisposer = ctx.slots.inject(TEXT_NODE_SLOT, function () {
            return ctx.slots.register({
              name: TEXT_NODE_SLOT,
              key: 'text',
              priority: SHADOW_PRIORITY,
            }, UserTextComponent)
          })
          addDisposer(slotDisposer)
        } catch (error) {
          // 槽未声明或被别的插件占用：静默降级为原生纯文本，不拖垮整页。
          if (win !== null && win !== undefined && win.console && typeof win.console.warn === 'function') {
            win.console.warn('[dsh-markdown-session] 用户消息渲染器注册失败，已降级为纯文本：', error)
          }
        }
      }

      var processor = installAssistantProcessor()
      if (processor !== null) addDisposer(processor.dispose)

      // 代码复制：用户消息按钮由组件注入后委托到这里处理；助手消息走 body 浮动层。
      var codeCopy = installCodeCopy()
      if (codeCopy !== null) addDisposer(codeCopy.dispose)

      // 输入框扩展：格式工具栏 + 预览面板都走 overlay 槽（切换入口在工具栏右侧，
      // 底部工具行不再有独立控件）；关闭时两个组件都返回 null。
      var composerPreview = createComposerPreview(ctx)
      if (composerPreview !== null) {
        addDisposer(installComposerSlot(ctx, PREVIEW_SLOT, TOOLBAR_ID, TOOLBAR_ORDER, composerPreview.toolbar))
        addDisposer(installComposerSlot(ctx, PREVIEW_SLOT, PREVIEW_ID, PREVIEW_ORDER, composerPreview.panel))
      }

      if (typeof ctx.effect === 'function') {
        try {
          ctx.effect(function () { return dispose }, 'dsh-markdown-session: lifecycle')
        } catch (error) { /* 旧宿主没有 effect：手动 dispose 仍可用 */ }
      }

      return dispose
    }

    var plugin = {
      name: PLUGIN_ID,
      inject: ['slots'],
      apply: apply,
    }

    var api = {
      plugin: plugin,
      apply: apply,
      NS: NS,
      ROOT_ATTR: ROOT_ATTR,
      MARK_ATTR: MARK_ATTR,
      SHADOW_PRIORITY: SHADOW_PRIORITY,
      TEXT_NODE_SLOT: TEXT_NODE_SLOT,
      ASSISTANT_ROOT_SELECTOR: ASSISTANT_ROOT_SELECTOR,
      SKIP_SELECTOR: SKIP_SELECTOR,
      PREVIEW_SLOT: PREVIEW_SLOT,
      PREVIEW_ID: PREVIEW_ID,
      TOOLBAR_ID: TOOLBAR_ID,
      PREVIEW_ORDER: PREVIEW_ORDER,
      TOOLBAR_ORDER: TOOLBAR_ORDER,
      TOOLBAR_GAP_PX: TOOLBAR_GAP_PX,
      TOOLBAR_FALLBACK_HEIGHT: TOOLBAR_FALLBACK_HEIGHT,
      TOOL_ACTIONS: TOOL_ACTIONS,
      TOOL_SEPARATOR_AFTER: TOOL_SEPARATOR_AFTER,
      MODE_WRITE: MODE_WRITE,
      MODE_PREVIEW: MODE_PREVIEW,
      COMPOSER_CARD_SELECTOR: COMPOSER_CARD_SELECTOR,
      COMPOSER_BOX_SELECTOR: COMPOSER_BOX_SELECTOR,
      COMPOSER_INPUT_SELECTOR: COMPOSER_INPUT_SELECTOR,
      PREVIEW_COPY: PREVIEW_COPY,
      FORMAT_COPY: FORMAT_COPY,
      MODE_STORE_LIMIT: MODE_STORE_LIMIT,
      CSS: CSS,
      DICTIONARIES: DICTIONARIES,
      renderUserMarkdown: renderUserMarkdown,
      sanitizeHtml: sanitizeHtml,
      createModeStore: createModeStore,
      createModeRegistry: createModeRegistry,
      measureComposerBox: measureComposerBox,
      measureComposerContentBox: measureComposerContentBox,
      blurActiveComposerInput: blurActiveComposerInput,
      observeComposerResize: observeComposerResize,
      resolvePreviewCopy: resolvePreviewCopy,
      resolveFormatCopy: resolveFormatCopy,
      planFormat: planFormat,
      planHeading: planHeading,
      planLinePrefix: planLinePrefix,
      planWrap: planWrap,
      planLink: planLink,
      runFormatPlan: runFormatPlan,
      captureInsertionSpan: captureInsertionSpan,
      rangeIntersectsChip: rangeIntersectsChip,
      clipboardOffsetToDetect: clipboardOffsetToDetect,
      detectOffsetToClipboard: detectOffsetToClipboard,
      lineStartOf: lineStartOf,
      lineEndOf: lineEndOf,
      selectedLineRange: selectedLineRange,
      modeRegistry: modeRegistry,
      createPatcher: createPatcher,
      collectTextSegments: collectTextSegments,
      isBalancedHtml: isBalancedHtml,
      hasWhitelistTag: hasWhitelistTag,
      isSafeHref: isSafeHref,
      isSafeImageSrc: isSafeImageSrc,
      normalizeUrl: normalizeUrl,
      escapeHtml: escapeHtml,
      createUserTextComponent: function () { return UserTextComponent },
      decorateUserTables: decorateUserTables,
      decorateUserCode: decorateUserCode,
      undecorateUserCode: undecorateUserCode,
      codeBlockCopyText: codeBlockCopyText,
      nextInlineContentRect: nextInlineContentRect,
      COPY_ATTR: COPY_ATTR,
      COPY_INLINE_ATTR: COPY_INLINE_ATTR,
      COPY_BLOCK_ATTR: COPY_BLOCK_ATTR,
      COPY_LAYER_ATTR: COPY_LAYER_ATTR,
      COPY_FEEDBACK_MS: COPY_FEEDBACK_MS,
      COPY_LABELS: COPY_LABELS,
      detectPreviewMode: detectPreviewMode,
      clearCache: function () { renderCache.clear() },
      __internals: {
        ALLOWED_TAGS: ALLOWED_TAGS,
        ALLOWED_ATTR: ALLOWED_ATTR,
        FORBID_TAGS: FORBID_TAGS,
        FORBID_ATTR: FORBID_ATTR,
        SANITIZE_CONFIG: sanitizeConfig,
        SAFE_URI_REGEXP: SAFE_URI_REGEXP,
      },
    }

    // 仅测试入口；宿主不消费（同 dsh-graph 的 __test 约定）。
    plugin.__test = api
    return api
  }

  /* ------------------------------------------------------------------ */
  /* 样式（随 apply 注入，卸载时移除；全部以 html[data-dsh-md-session] 作用域） */
  /* ------------------------------------------------------------------ */

  var CSS = [
    /* ---- 用户气泡：markdown 容器覆盖气泡的 pre-wrap ---- */
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble]{white-space:normal}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"]{white-space:normal;overflow-wrap:anywhere;min-width:0;max-width:100%;font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-label-primary)}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] :first-child{margin-top:0}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] :last-child{margin-bottom:0}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] p{margin:6px 0}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] :is(h1,h2,h3,h4,h5,h6){margin:12px 0 6px;line-height:1.35;font-weight:600}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] h1{font-size:1.3em}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] h2{font-size:1.18em}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] h3{font-size:1.08em}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] :is(h4,h5,h6){font-size:1em}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] :is(ul,ol){margin:6px 0;padding-left:20px}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] li{margin:2px 0}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] li>p{margin:2px 0}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] a{color:var(--dsw-alias-link);text-decoration:underline;text-decoration-style:dotted;text-underline-offset:3px}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] hr{border:none;border-top:.5px solid var(--dsw-alias-border-l2);margin:12px 0}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] blockquote{margin:8px 0;padding-left:10px;border-left:2px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] img{max-width:100%;height:auto;border-radius:var(--dsw-radius-sm,4px)}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] :not(pre)>code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);background:var(--dsw-alias-markdown-inline-code);border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,4px);padding:0 5px;font-size:.875em}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] pre{margin:8px 0;padding:10px 12px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-markdown-code-block);overflow-x:auto;max-width:100%}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] pre code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:.875em;background:none;border:none;padding:0;white-space:pre}',
    /* ---- 代码复制按钮（用户消息真实按钮 / 助手消息浮动层） ----
       用户消息：包裹层只加 position:relative（行内包裹仍为 inline），按钮绝对定位，
       因此不改变行内代码行高、不改变代码块高度与折行；按钮只在 hover / 键盘聚焦
       （:focus-within）时显形，并带 user-select:none，不进入文本选择。
       助手消息：body 浮动层 position:fixed，落定在行内代码右侧，不进入消息 DOM。 ---- */
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md="user"] .dsh-md-copy-inline{position:relative;display:inline}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md="user"] .dsh-md-copy-block{position:relative;display:block}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md="user"] .dsh-md-copy-inline>[data-dsh-md-copy]{position:absolute;left:calc(100% + 2px);top:0;bottom:0;margin:auto 0}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md="user"] .dsh-md-copy-block>[data-dsh-md-copy]{position:absolute;top:4px;right:6px}',
    /* 包裹层会让 pre 从「容器直接子元素」变成「包裹层第一个/最后一个子元素」，
       从而误中 .dsh-md-user 的 :first-child/:last-child 外边距归零规则。
       这里按「包裹前」的语义显式还原：中间 8px、首块无上边距、末块无下边距。 */
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] .dsh-md-copy-block>pre{margin-top:8px;margin-bottom:8px}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] .dsh-md-copy-block:first-child>pre{margin-top:0}',
    'html[' + ROOT_ATTR + '="on"] [data-message-bubble] [data-dsh-md="user"] .dsh-md-copy-block:last-child>pre{margin-bottom:0}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy]{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:3px;height:18px;min-width:16px;padding:0;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,4px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer;appearance:none;opacity:0;pointer-events:none;user-select:none;-webkit-user-select:none;transition:color .12s ease,background-color .12s ease,border-color .12s ease}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy] svg{display:block;flex:0 0 auto}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy] [data-dsh-md-copy-icon]{display:block}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy] [data-dsh-md-copy-check]{display:none}',
    /* 「已复制」只换图标：文字放进视觉隐藏的 aria-live 区（供读屏播报），
       按钮始终保持 16×18，避免反馈态撑宽后压住后随正文。 */
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy] [data-dsh-md-copy-text]{position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md="user"] .dsh-md-copy-inline:hover>[data-dsh-md-copy], html[' + ROOT_ATTR + '="on"] [data-dsh-md="user"] .dsh-md-copy-inline:focus-within>[data-dsh-md-copy], html[' + ROOT_ATTR + '="on"] [data-dsh-md="user"] .dsh-md-copy-block:hover>[data-dsh-md-copy], html[' + ROOT_ATTR + '="on"] [data-dsh-md="user"] .dsh-md-copy-block:focus-within>[data-dsh-md-copy]{opacity:1;pointer-events:auto}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy][data-shown="1"]{opacity:1;pointer-events:auto}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy]:hover, html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy]:focus-visible{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l1)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy]:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy][data-copied="1"]{opacity:1;pointer-events:auto;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border-color:var(--dsw-alias-border-l2)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy][data-copied="1"] [data-dsh-md-copy-icon]{display:none}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy][data-copied="1"] [data-dsh-md-copy-check]{display:block}',
    /* 助手消息浮动层：固定定位，hover/focus 才显形；按钮自带底色与阴影，压在正文之上也可读。 */
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy-layer]{position:fixed;z-index:80;display:flex;align-items:center;margin:0;padding:0;border:0;line-height:0;opacity:0;pointer-events:none;transition:opacity .12s ease}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy-layer][data-visible="1"]{opacity:1;pointer-events:auto}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy-layer]:focus-within{opacity:1;pointer-events:auto}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-copy-layer] [data-dsh-md-copy]{opacity:1;pointer-events:auto;box-shadow:0 2px 8px rgba(0,0,0,.16)}',
    '.dsh-md-user-preview{display:inline;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}',
    '.dsh-md-table-scroll{max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;margin:8px 0}',
    '.dsh-md-table-scroll:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
    /* ---- 表格：边框 + 斑马纹（用户侧、内嵌 HTML、输入框预览） ---- */
    'html[' + ROOT_ATTR + '="on"] :is([data-dsh-md="user"],[' + MARK_ATTR + '],[data-dsh-md="preview"]) table{border-collapse:collapse;width:max-content;min-width:100%;margin:0}',
    'html[' + ROOT_ATTR + '="on"] :is([data-dsh-md="user"],[' + MARK_ATTR + '],[data-dsh-md="preview"]) :is(th,td){border:1px solid var(--dsw-alias-border-l2);padding:6px 10px;text-align:left;vertical-align:top;font:inherit}',
    'html[' + ROOT_ATTR + '="on"] :is([data-dsh-md="user"],[' + MARK_ATTR + '],[data-dsh-md="preview"]) th{background:var(--dsw-alias-interactive-bg-hover);font-weight:600}',
    'html[' + ROOT_ATTR + '="on"] :is([data-dsh-md="user"],[' + MARK_ATTR + '],[data-dsh-md="preview"]) tbody tr:nth-child(even){background:var(--dsw-alias-interactive-bg-hover)}',
    'html[' + ROOT_ATTR + '="on"] :is([data-dsh-md="user"],[' + MARK_ATTR + '],[data-dsh-md="preview"]) caption{caption-side:bottom;padding-top:4px;color:var(--dsw-alias-label-tertiary);font-size:.9em}',
    /* ---- 助手原生 Markdown 表格：气泡内也做边框 + 斑马纹（判据 9）。
       选择器不依赖 settled 标记：原生表格在流式期已是真实 <table>，若边框/内边距只在落定
       瞬间追加，落定那一刻行高会整表突增（多行表格可达上百 px），同样是「内容状态驱动的
       行高突变」，会让上游 keepAboveClosing / scroll anchoring 的补偿路径偏掉。 ---- */
    'html[' + ROOT_ATTR + '="on"] [data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"]) > [data-slot="conversation.chat.node"] > div table{border-collapse:collapse}',
    'html[' + ROOT_ATTR + '="on"] [data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"]) > [data-slot="conversation.chat.node"] > div :is(th,td){border:1px solid var(--dsw-alias-border-l2);padding:8px 12px}',
    'html[' + ROOT_ATTR + '="on"] [data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"]) > [data-slot="conversation.chat.node"] > div th{background:var(--dsw-alias-interactive-bg-hover);font-weight:600}',
    'html[' + ROOT_ATTR + '="on"] [data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"]) > [data-slot="conversation.chat.node"] > div tbody tr:nth-child(even){background:var(--dsw-alias-interactive-bg-hover)}',
    /* ---- 白名单内嵌 HTML 的外观 ---- */
    'html[' + ROOT_ATTR + '="on"] [' + MARK_ATTR + ']:is(div,details,table,ul,ol,dl,blockquote,pre,hr,figure){margin:8px 0}',
    'html[' + ROOT_ATTR + '="on"] [' + MARK_ATTR + '] :is(details,summary){margin:0}',
    'html[' + ROOT_ATTR + '="on"] details[' + MARK_ATTR + ']{border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px);padding:6px 10px;background:var(--dsw-alias-bg-base)}',
    'html[' + ROOT_ATTR + '="on"] details[' + MARK_ATTR + '] summary{cursor:pointer;font-weight:600;padding:2px 0}',
    'html[' + ROOT_ATTR + '="on"] kbd[' + MARK_ATTR + ']{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);border:.5px solid var(--dsw-alias-border-l2);border-bottom-width:2px;border-radius:var(--dsw-radius-sm,4px);padding:0 4px;font-size:.875em;background:var(--dsw-alias-markdown-inline-code)}',
    'html[' + ROOT_ATTR + '="on"] mark[' + MARK_ATTR + ']{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 28%,transparent);color:inherit;border-radius:2px;padding:0 2px}',
    'html[' + ROOT_ATTR + '="on"] [' + MARK_ATTR + '] a{color:var(--dsw-alias-link)}',
    'html[' + ROOT_ATTR + '="on"] [' + MARK_ATTR + '] img{max-width:100%;height:auto}',
    /* ---- 输入框 Markdown 格式工具栏 + Write / Preview（增强型：只加控件与浮层） ----
       两个 overlay 槽入口：
         ① markdown-format-toolbar → 工具栏（9 个格式按钮 + 右侧 Write/Preview 分段切换）
         ② markdown-preview        → 预览浮层（关闭时组件返回 null，零 DOM）
       工具栏绝对定位在编辑器盒子上方；编辑器为它让出的空间由 JS 按测量结果写
       [data-input-scroll] 的 padding-top（并保存/还原原始内联值），不碰
       contenteditable 的 DOM 与属性。浮层几何（top/height）同样由测量得出，
       因此它只盖住编辑器、绝不盖住底部工具行（发送按钮始终可点）。
       这里只给外观与兜底；--dsw-* 变量与消息侧共用，浅/深色自动适配。 ---- */
    /* 背景与卡片同色 + 顶部两角由 JS 按卡片计算圆角动态写入（见 FormatToolbar），
       这样卡片圆角之外不会露出直角背景块；底部一条细分隔线把工具栏和正文分开。 */
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-toolbar]{position:absolute;left:0;right:0;z-index:1;box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:26px;padding:3px 12px;overflow:hidden;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-specific-input-major);color:var(--dsw-alias-label-secondary);white-space:nowrap}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-tools]{display:flex;align-items:center;gap:1px;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-tools]::-webkit-scrollbar{display:none}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-tool]{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:26px;height:24px;min-width:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;line-height:1;cursor:pointer;appearance:none}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-tool]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-tool]:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-tool]:disabled{opacity:.45;cursor:default}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-tool]:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-tool-icon]{display:block;pointer-events:none}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-tool-sep]{flex:0 0 auto;width:1px;height:16px;margin:0 5px;background:var(--dsw-alias-border-l2)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-toolbar-modes]{display:flex;align-items:center;flex:0 0 auto}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-mode-switch]{display:inline-flex;align-items:center;gap:2px;box-sizing:border-box;height:24px;padding:2px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);flex:0 0 auto}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-mode-switch] [data-dsh-md-mode]{box-sizing:border-box;height:20px;min-width:0;padding:0 8px;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:20px;white-space:nowrap;cursor:pointer;appearance:none}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-mode-switch] [data-dsh-md-mode]:hover:not([aria-pressed="true"]):not(:disabled){color:var(--dsw-alias-label-primary)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-mode-switch] [data-dsh-md-mode][aria-pressed="true"]{background:var(--dsw-specific-input-major);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.12)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-mode-switch] [data-dsh-md-mode]:disabled{opacity:.5;cursor:default}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-mode-switch] [data-dsh-md-mode]:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview]{position:absolute;left:0;right:0;z-index:2;box-sizing:border-box;display:flex;flex-direction:column;overflow:visible;padding:0 14px 6px;white-space:normal;overflow-wrap:anywhere;background:var(--dsw-specific-input-major);color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px))}',
    /* 行内头部（降级路径：没有让位区时） */
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview-head]{display:flex;align-items:center;justify-content:flex-end;flex:0 0 auto;padding:2px 0 4px}',
    /* 浮动头部（正常路径）：落在面板上方的让位区里，不占正文高度；附件在它下方、面板之外。 */
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview-head][data-dsh-md-preview-head-floating]{position:absolute;left:0;right:0;z-index:3;box-sizing:border-box;padding:0 12px;overflow:visible;background:var(--dsw-specific-input-major);border-bottom:1px solid var(--dsw-alias-border-l1)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview-body]{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] > :first-child{margin-top:0}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] > :last-child{margin-bottom:0}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] p{margin:6px 0}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] :is(h1,h2,h3,h4,h5,h6){margin:12px 0 6px;line-height:1.35;font-weight:600}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] h1{font-size:1.3em}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] h2{font-size:1.18em}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] h3{font-size:1.08em}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] :is(h4,h5,h6){font-size:1em}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] :is(ul,ol){margin:6px 0;padding-left:20px}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] li{margin:2px 0}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] li>p{margin:2px 0}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] a{color:var(--dsw-alias-link);text-decoration:underline;text-decoration-style:dotted;text-underline-offset:3px}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] hr{border:none;border-top:.5px solid var(--dsw-alias-border-l2);margin:12px 0}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] blockquote{margin:8px 0;padding-left:10px;border-left:2px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] img{max-width:100%;height:auto;border-radius:var(--dsw-radius-sm,4px)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] :not(pre)>code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);background:var(--dsw-alias-markdown-inline-code);border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,4px);padding:0 5px;font-size:.875em}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] pre{margin:8px 0;padding:10px 12px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-markdown-code-block);overflow-x:auto;max-width:100%}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] pre code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:.875em;background:none;border:none;padding:0;white-space:pre}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] details{border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px);padding:2px 10px;margin:8px 0}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] summary{cursor:pointer;font-weight:600}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] kbd{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);border:.5px solid var(--dsw-alias-border-l2);border-bottom-width:2px;border-radius:var(--dsw-radius-sm,4px);padding:0 4px;font-size:.875em;background:var(--dsw-alias-markdown-inline-code)}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview] mark{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 28%,transparent);color:inherit;border-radius:2px;padding:0 2px}',
    'html[' + ROOT_ATTR + '="on"] [data-dsh-md-preview-empty]{color:var(--dsw-alias-label-tertiary);font-style:italic}',
    /* ---- 助手气泡：消息级外壳，锚在 AssistantMarkdown 根 div。
       ChatNodeSeat 行 div（[data-chat-flow-kind]）→ slot 锚 [data-slot="conversation.chat.node"]
       （display:contents）→ AssistantNodeView/AssistantMarkdown 唯一根 div。
       该根 div 在流式（data-streaming）与历史中间 step 上同样存在，因此气泡不再依赖
       「settled 才置位」的 [data-text-interaction-source]；后处理仍只看 settled。

       【布局稳定化（流式跟随修复）】规则拆成两条：
       ①「几何恒定」—— box-sizing / width / max-width / padding / border 宽度 / 圆角
         永远挂在非 reasoning 分区的 assistant-step 消息根上，与内容状态无关；
       ②「视觉条件化」—— 只有 background / border-color 由 :has() 判定。
       为什么必须拆：流式期间「无内容 → 有正文」会让原先单条 :has() 规则整条启停，
       气泡的 padding(12px 16px) + border(1px) + width:fit-content(86% 上限) 同时出现，
       行高（含折行宽度变化）产生阶跃。上游 use-chat-viewport/use-chat-reading 把
       非读者原因的 scrollTop 变化（浏览器 scroll anchoring 对尺寸突变的补偿）判成
       movedByReader，于是挂起 500ms 采样、期间 onResize 直接 return（不再跟随），
       500ms 后 sample() 以 nearBottom(|floor-top| <= 25px) 重算即 followingTail=false。
       几何恒定后突变消失，跟随意图不再被误判掉。
       条件改为「body 里有任意可见内容」（含可见 reasoning / 过程包装；不再排除
       data-turn-process-inline），全部 hidden/空（空 step、仅 tool-call、仅折叠 thinking）
       时只有透明的恒定几何、没有可见气泡；reasoning 分区行照旧排除。
       （不嵌套 :has：CSS 规范禁止 :has() 出现在 :has() 参数内，Chrome 会整条判定非法。） ---- */
    'html[' + ROOT_ATTR + '="on"] [data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"]) > [data-slot="conversation.chat.node"] > div{box-sizing:border-box;align-self:flex-start;width:fit-content;max-width:min(calc(var(--dsh-chat-content-width,748px) * 0.86),100%);padding:12px 16px;border:1px solid transparent;border-radius:var(--dsw-radius-xl,20px);color:var(--dsw-alias-label-primary)}',
    'html[' + ROOT_ATTR + '="on"] [data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"]) > [data-slot="conversation.chat.node"] > div:has(> div > *:not([hidden]):not(:empty)){background:var(--dsw-alias-markdown-code-block);border-color:var(--dsw-alias-border-l1)}',
    /* 宽表破栏依赖 100cqw 与内容列宽；气泡内改为气泡内滚动（判据 9），流式/落定都生效。 */
    'html[' + ROOT_ATTR + '="on"] [data-chat-flow-kind="assistant-step"] > [data-slot="conversation.chat.node"] > div .md-table-wide{width:100%!important;max-width:100%!important;overflow-x:auto!important;margin-left:0!important;padding-left:0!important}',
  ].join('\n')

  return createMarkdownSession
}))
