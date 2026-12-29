/**
 * dsh-markdown-session — composer 格式工具栏 + Write / Preview 真浏览器夹具（无头 Chrome 驱动）。
 *
 * 这里跑的是**真实 client.js**：真 marked、真 DOMPurify、真组件代码、真 CSS。
 * 唯一替身是 React（本文件顶部的手写运行时），因为夹具不引入 React 运行时依赖；
 * 替身只实现组件真正用到的 6 个 Hook 与 createElement → DOM 的落地。
 *
 * 另外替身一枚**宿主草稿通道**（captureInsertion / insertText / setDraft / submit），
 * 语义与 SessionInputShell.InputActions 一致：insertText 替换 revision 守卫过的 span，
 * 光标折叠到插入内容末尾。用它证明「插入只走正规通道、不直接改 contenteditable」。
 *
 * 复刻的上游结构只用语义锚点（data-composer-card / data-composer-overlay /
 * data-input-scroll / data-composer-input）与关键 CSS 几何，不依赖 hash 类名。
 *
 * 两种模式：
 *   ?mode=preview —— 只搭出「Preview 已打开」的视觉状态（截图用，不跑用例）
 *   ?mode=write   —— 只搭出「Write + 工具栏」的视觉状态（截图用，不跑用例）
 *   默认           —— 跑完整用例并把结果写进 <pre id="e2e-results">
 */
function boot() {
  'use strict'

  var SVG_NS = 'http://www.w3.org/2000/svg'
  var SVG_TAGS = { svg: 1, path: 1, text: 1, g: 1, rect: 1, circle: 1, line: 1, polyline: 1 }

  /* ------------------------------------------------------------------ */
  /* 手写 Hook 运行时 → 真 DOM                                            */
  /* ------------------------------------------------------------------ */

  function sameDeps(left, right) {
    if (left === undefined || right === undefined) return false
    if (left.length !== right.length) return false
    for (var index = 0; index < left.length; index++) {
      if (!Object.is(left[index], right[index])) return false
    }
    return true
  }

  function createRuntime() {
    var current = null

    function applyAttribute(el, name, value) {
      if (value === undefined || value === null || value === false) return
      if (name === 'className') {
        el.setAttribute('class', String(value))
        return
      }
      if (value === true) {
        el.setAttribute(name, '')
        if (name === 'disabled') el.disabled = true
        return
      }
      el.setAttribute(name, String(value))
      if (name === 'disabled') el.disabled = true
    }

    function createDomElement(tag) {
      return SVG_TAGS[tag] === 1 ? document.createElementNS(SVG_NS, tag) : document.createElement(tag)
    }

    function toDom(node) {
      if (node === null || node === undefined || node === false) return null
      if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node))
      if (Array.isArray(node)) {
        var fragment = document.createDocumentFragment()
        for (var index = 0; index < node.length; index++) {
          var child = toDom(node[index])
          if (child !== null) fragment.appendChild(child)
        }
        return fragment
      }
      var el = createDomElement(node.type)
      var props = node.props || {}
      for (var name in props) {
        if (name === 'children' || name === 'ref' || name === 'key' || name === 'dangerouslySetInnerHTML') continue
        var value = props[name]
        if (name.slice(0, 2) === 'on' && typeof value === 'function') {
          el.addEventListener(name.slice(2).toLowerCase(), value)
          continue
        }
        if (name === 'style') {
          for (var styleName in value) el.style[styleName] = value[styleName]
          continue
        }
        applyAttribute(el, name, value)
      }
      if (props.ref !== null && props.ref !== undefined && typeof props.ref === 'object') {
        // 记下本轮真正挂载到 DOM 的 ref：flush 结束后未再出现的 ref 要像真实 React
        // 一样把 current 置 null（元素卸载 / 组件返回 null 时）。
        current.renderedRefs.add(props.ref)
        props.ref.current = el
      }
      if (props.dangerouslySetInnerHTML !== null && props.dangerouslySetInnerHTML !== undefined) {
        el.innerHTML = props.dangerouslySetInnerHTML.__html
      } else if (props.children !== undefined) {
        var children = Array.isArray(props.children) ? props.children : [props.children]
        for (var childIndex = 0; childIndex < children.length; childIndex++) {
          var dom = toDom(children[childIndex])
          if (dom !== null) el.appendChild(dom)
        }
      }
      return el
    }

    /** 函数元素递归求值（Hook 游标在同一个 render pass 内连续）。 */
    function renderTree(node) {
      if (node === null || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(renderTree)
      if (typeof node.type === 'function') return renderTree(node.type(node.props))
      return node
    }

    var React = {
      createElement: function (type, props) {
        var out = {}
        if (props !== null && props !== undefined) for (var key in props) out[key] = props[key]
        var children = Array.prototype.slice.call(arguments, 2)
        if (children.length > 0) out.children = children.length === 1 ? children : children
        return { type: type, props: out }
      },
      useRef: function (value) {
        var index = current.cursor++
        if (!current.refs.has(index)) current.refs.set(index, { current: value })
        return current.refs.get(index)
      },
      useState: function (initialValue) {
        var index = current.cursor++
        var hooks = current
        if (!hooks.states.has(index)) {
          hooks.states.set(index, typeof initialValue === 'function' ? initialValue() : initialValue)
        }
        // setState 身份必须跨渲染稳定（与 React 一致），否则把 setState 放进
        // effect deps 的组件会每次渲染都重跑 effect。
        if (!hooks.setters.has(index)) {
          hooks.setters.set(index, function (next) {
            var value = typeof next === 'function' ? next(hooks.states.get(index)) : next
            if (Object.is(value, hooks.states.get(index))) return
            hooks.states.set(index, value)
            hooks.flush()
          })
        }
        return [hooks.states.get(index), hooks.setters.get(index)]
      },
      useMemo: function (factory, deps) {
        var index = current.cursor++
        var stored = current.memos.get(index)
        if (stored !== undefined && sameDeps(stored.deps, deps)) return stored.value
        var value = factory()
        current.memos.set(index, { value: value, deps: deps })
        return value
      },
      useEffect: function (fn, deps) { current.effects.push({ fn: fn, deps: deps }) },
      useLayoutEffect: function (fn, deps) { current.effects.push({ fn: fn, deps: deps }) },
      useSyncExternalStore: function (subscribe, getSnapshot) {
        var index = current.cursor++
        var value = getSnapshot()
        if (!current.stores.has(index)) {
          current.stores.set(index, subscribe)
          current.subscriptions.push({ index: index, subscribe: subscribe })
        }
        return value
      },
    }

    return {
      React: React,
      mount: function (component, props, container) {
        var hooks = {
          cursor: 0,
          states: new Map(),
          setters: new Map(),
          refs: new Map(),
          memos: new Map(),
          stores: new Map(),
          subscriptions: [],
          effects: [],
          previousEffects: [],
          renderedRefs: new Set(),
          attachedRefs: new Set(),
          rendering: false,
          pending: false,
          active: true,
        }

        function runEffects() {
          var nextEffects = hooks.effects
          for (var index = 0; index < nextEffects.length; index++) {
            var next = nextEffects[index]
            var previous = hooks.previousEffects[index]
            if (previous !== undefined && sameDeps(previous.deps, next.deps)) {
              next.cleanup = previous.cleanup
              continue
            }
            if (previous !== undefined && typeof previous.cleanup === 'function') previous.cleanup()
            var cleanup = next.fn()
            next.cleanup = typeof cleanup === 'function' ? cleanup : undefined
          }
          hooks.previousEffects = nextEffects
        }

        function installSubscriptions() {
          if (hooks.subscriptions.length === 0) return
          var pending = hooks.subscriptions
          hooks.subscriptions = []
          for (var index = 0; index < pending.length; index++) {
            var entry = pending[index]
            entry.unsubscribe = entry.subscribe(function () { hooks.flush() })
          }
        }

        hooks.flush = function () {
          if (!hooks.active) return
          if (hooks.rendering) {
            hooks.pending = true
            return
          }
          hooks.rendering = true
          try {
            for (var round = 0; round < 20; round++) {
              hooks.pending = false
              hooks.cursor = 0
              hooks.effects = []
              hooks.renderedRefs = new Set()
              current = hooks
              var tree = renderTree(component(props))
              var dom = toDom(tree)
              // 真实 React 的 ref 生命周期：本轮没有再挂载的旧 ref → current 置 null。
              // 例如 FormatToolbar 在 Preview 模式返回 null，rootRef.current 必须变成 null。
              hooks.attachedRefs.forEach(function (ref) {
                if (!hooks.renderedRefs.has(ref)) ref.current = null
              })
              hooks.attachedRefs = hooks.renderedRefs
              while (container.firstChild !== null) container.removeChild(container.firstChild)
              if (dom !== null) container.appendChild(dom)
              runEffects()
              installSubscriptions()
              if (!hooks.pending) break
            }
          } finally {
            current = null
            hooks.rendering = false
          }
        }

        hooks.flush()
        return {
          flush: hooks.flush,
          unmount: function () {
            hooks.active = false
            hooks.attachedRefs.forEach(function (ref) { ref.current = null })
            hooks.attachedRefs = new Set()
            for (var index = 0; index < hooks.previousEffects.length; index++) {
              var entry = hooks.previousEffects[index]
              if (typeof entry.cleanup === 'function') entry.cleanup()
            }
            for (var sub = 0; sub < hooks.subscriptions.length; sub++) {
              var item = hooks.subscriptions[sub]
              if (typeof item.unsubscribe === 'function') item.unsubscribe()
            }
            while (container.firstChild !== null) container.removeChild(container.firstChild)
          },
        }
      },
    }
  }

  /* ------------------------------------------------------------------ */
  /* 共用的夹具装配                                                       */
  /* ------------------------------------------------------------------ */

  var runtime = createRuntime()
  var card = document.getElementById('composer-card')
  var editor = document.querySelector('[data-input-scroll]')
  var composerInput = document.querySelector('[data-composer-input]')
  var attachmentsRail = document.getElementById('attachments-rail')
  var rightMount = document.getElementById('right-mount')
  var overlayMount = document.getElementById('overlay-mount')
  var sendButton = document.getElementById('send')
  var sendLog = document.getElementById('send-log')
  var sendCount = 0

  sendButton.addEventListener('click', function () {
    sendCount += 1
    sendLog.textContent = 'sent:' + sendCount + ':' + composerInput.textContent
  })

  var inputState = { draft: '', phase: 'plain', occurrences: [] }

  /** 宿主草稿通道替身（语义 = SessionInputShell.InputActions）。 */
  var channel = { draft: '', start: 0, end: 0, rev: 1 }
  var setDraftCalls = []
  var inputActions = {
    captureInsertion: function () {
      return { start: channel.start, end: channel.end, draftRev: channel.rev }
    },
    insertText: function (text, span) {
      if (span.draftRev !== channel.rev) return false
      if (span.start < 0 || span.end > channel.draft.length || span.start > span.end) return false
      channel.draft = channel.draft.slice(0, span.start) + text + channel.draft.slice(span.end)
      channel.rev += 1
      channel.start = span.start + text.length
      channel.end = channel.start
      inputState.draft = channel.draft
      composerInput.textContent = channel.draft
      return true
    },
    setDraft: function (text) {
      setDraftCalls.push(text)
      channel.draft = String(text)
      channel.rev += 1
      inputState.draft = channel.draft
      composerInput.textContent = channel.draft
    },
    submit: function () {
      sendCount += 1
    },
  }

  /** 夹具里的「草稿 + 光标」同步（等价于用户在 input 里打字）。 */
  function syncDraft(text, caret) {
    channel.draft = text
    channel.rev += 1
    channel.start = caret === undefined ? text.length : caret
    channel.end = channel.start
    inputState.draft = text
    composerInput.textContent = text
  }

  function selectRange(start, end) {
    channel.start = start
    channel.end = end === undefined ? start : end
  }

  var focusCalls = 0

  function fakeContext() {
    return {
      sessions: {
        scope: function () {
          return {
            get: function (name) {
              if (name !== 'conversation') return undefined
              return {
                input: {
                  for: function () {
                    return {
                      focus: function () {
                        focusCalls += 1
                        // 上游 Lexical 会在这里恢复上次光标；夹具里把焦点交还编辑器。
                        composerInput.focus()
                      },
                    }
                  },
                },
              }
            },
          }
        },
      },
      slots: {
        inject: function (name, callback) {
          var disposer = callback()
          registrations.push({ name: name })
          return disposer
        },
        register: function (options, component) {
          registrations.push({ name: options.name, options: options, component: component })
          return function () {}
        },
      },
      get: function () { return undefined },
    }
  }

  function standardProps() {
    return {
      sessionId: 'sess-fixture',
      useInput: function (selector) { return typeof selector === 'function' ? selector(inputState) : inputState },
      useSession: function (selector) {
        var session = { removed: false }
        return typeof selector === 'function' ? selector(session) : session
      },
      useAccess: function () { return true },
      inputActions: inputActions,
    }
  }

  /* 真实 client.js：window.__registration 由 preview.html 的 ModuleLoader 桩捕获。 */
  var plugin = window.__registration.factory(function (name) {
    if (name === 'react') return runtime.React
    throw new Error('unexpected require: ' + name)
  })
  var registrations = []
  var disposePlugin = plugin.apply(fakeContext())

  var toolbarEntry = registrations.filter(function (item) {
    return item.component !== undefined && item.options !== undefined && item.options.id === 'markdown-format-toolbar'
  })[0]
  var panelEntry = registrations.filter(function (item) {
    return item.component !== undefined && item.options !== undefined && item.options.id === 'markdown-preview'
  })[0]
  var legacyEntry = registrations.filter(function (item) {
    return item.component !== undefined && item.name === 'conversation.input.right'
  })[0]
  if (toolbarEntry === undefined || panelEntry === undefined) throw new Error('插件没有注册格式工具栏 / 预览面板槽组件')
  if (legacyEntry !== undefined) throw new Error('底部工具行不得再注册独立切换控件')

  var props = standardProps()
  // 两个槽入口在宿主里是同一个 overlay 容器里的两棵子树；夹具各给一个挂载点，
  // 避免两次 flush 互相清空容器（真实宿主由 React 管理同一个父节点）。
  var toolbarMount = document.createElement('div')
  var panelMount = document.createElement('div')
  overlayMount.appendChild(toolbarMount)
  overlayMount.appendChild(panelMount)
  var toolbarView = runtime.mount(toolbarEntry.component, props, toolbarMount)
  var panelView = runtime.mount(panelEntry.component, props, panelMount)

  function flushAll() {
    toolbarView.flush()
    panelView.flush()
  }

  function toolbarNode() {
    return overlayMount.querySelector('[data-dsh-md-toolbar]')
  }

  function previewNode() {
    return overlayMount.querySelector('[data-dsh-md-preview]')
  }

  function toolButton(action) {
    return overlayMount.querySelector('[data-dsh-md-tool="' + action + '"]')
  }

  function modeButton(scope, mode) {
    var root = scope === 'panel' ? previewNode() : toolbarNode()
    if (root === null) return null
    return root.querySelector('[data-dsh-md-mode="' + mode + '"]')
  }

  /** 真实 DOM 点击 + 重渲染（模拟宿主在草稿变化后发布新状态）。 */
  function clickTool(action) {
    var button = toolButton(action)
    if (button === null) throw new Error('找不到格式按钮 ' + action)
    button.click()
    flushAll()
  }

  function rectsOverlap(a, b) {
    return a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5
  }

  var SAMPLE = [
    '# 预览标题',
    '',
    '正文 **粗体** 与 `行内码`',
    '',
    '- 一',
    '- 二',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```js',
    'const a = 1',
    '```',
    '',
    '[链接](https://example.com)',
    '',
    '<details><summary>折叠</summary>正文</details>',
    '',
    '按 <kbd>Enter</kbd> 发送',
  ].join('\n')

  /* 0.4.1-alpha.1 排版样例（截图 + 样式同源断言专用；比 SAMPLE 短，完整落在预览面板内）：
     标题/段落/粗体/链接/嵌套有序列表/松散列表/引用/行内代码/图片各一份。 */
  var TYPOGRAPHY_SAMPLE = [
    '# 标题字重 500',
    '',
    '段落 12px：正文 **粗体 500**、`行内代码` 与 [链接](https://example.com)。',
    '',
    '- 无序项一',
    '  - 嵌套无序',
    '- 无序项二',
    '',
    '1. 有序一',
    '    1. alpha 级',
    '        1. roman 级',
    '2. 有序二',
    '',
    '- 松散项一',
    '',
    '- 松散项二',
    '',
    '> 引用：圆头竖线覆盖文字高度。',
    '',
    '![示例图](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAAAwCAIAAAAZy+Y5AAAAeElEQVR42u3aQQ0AIAwEwVrDFFprAFTwwAVNyiSr4OZ7keuocWECwAIswAIswAIswIAFWIAFWID1FHjMrcIAAwYMGDBgARZgARZgwIABAwYMGLAAC7AAAwYMGDBgwIDVC1helQIswAIswIBNAFiABViABViABfijLrNTmhsfCE8uAAAAAElFTkSuQmCC)',
  ].join('\n')

  /* ------------------------------------------------------------------ */
  /* 截图模式                                                            */
  /* ------------------------------------------------------------------ */

  var query = new URLSearchParams(location.search)

  /** 截图模式：切换附件占位，并把布局同步到工具栏/面板（等价于真实 ResizeObserver 回调）。 */
  function syncLayoutWithAttachments(showAttachments) {
    attachmentsRail.hidden = !showAttachments
    flushAll()
    if (toolbarNode() !== null) {
      var toPreview = modeButton('toolbar', 'preview')
      if (toPreview !== null) toPreview.click()
      flushAll()
      var backToWrite = modeButton('panel', 'write')
      if (backToWrite !== null) backToWrite.click()
      flushAll()
    }
  }

  if (query.get('mode') === 'preview') {
    // 排版样例截图：放宽夹具的正文最大高度，让引用/图片等新样例完整落在面板内（不改变测试模式几何）。
    if (query.get('typography') === '1') document.documentElement.style.setProperty('--dsh-composer-text-max-height', '560px')
    var previewDraft = query.get('empty') === '1' ? '   ' : (query.get('short') === '1' ? '一行**粗体**草稿' : (query.get('typography') === '1' ? TYPOGRAPHY_SAMPLE : SAMPLE))
    syncDraft(previewDraft)
    flushAll()
    if (query.get('attachments') === '1') syncLayoutWithAttachments(true)
    else flushAll()
    var previewButton = modeButton('toolbar', 'preview')
    if (previewButton !== null) previewButton.click()
    flushAll()
    var shot = document.getElementById('e2e-results')
    if (shot !== null) shot.remove()
    return
  }

  if (query.get('mode') === 'write') {
    syncDraft(query.get('empty') === '1' ? '' : SAMPLE)
    flushAll()
    if (query.get('attachments') === '1') syncLayoutWithAttachments(true)
    if (query.get('format') === '1') {
      syncDraft('选中这段文字再加粗')
      selectRange(2, 6)
      flushAll()
      clickTool('bold')
      selectRange(0, channel.draft.length)
      flushAll()
      clickTool('quote')
    }
    var writeShot = document.getElementById('e2e-results')
    if (writeShot !== null) writeShot.remove()
    return
  }

  /* ------------------------------------------------------------------ */
  /* 用例                                                                */
  /* ------------------------------------------------------------------ */

  var results = []
  var observed = {
    toolbarHeight: null,
    previewHeight: null,
    shortPreviewHeight: null,
    shortBodyHeight: null,
    attachmentBand: null,
    attachmentPanelTop: null,
    previewHeadHeight: null,
    roundTripScenarios: 0,
  }
  var output = document.getElementById('e2e-results')

  function record(name, error) {
    if (error === undefined) results.push({ name: name, ok: true })
    else results.push({ name: name, ok: false, error: String((error && error.message) || error) })
  }

  function check(name, fn) {
    try {
      fn()
      record(name)
    } catch (error) {
      record(name, error)
    }
  }

  function assert(condition, message) {
    if (!condition) throw new Error(message || 'assertion failed')
  }

  function assertEqual(actual, expected, message) {
    if (actual !== expected) {
      throw new Error((message || 'not equal') + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual))
    }
  }

  function expectedPadding() {
    var toolbar = toolbarNode()
    // Preview 模式下工具栏不渲染（toolbarNode() === null），但让位带必须与 Write 时
    // 实测的工具栏高度保持一致：用最近一次 Write 实测记录，而不是退回 30px 兜底值。
    var height = toolbar !== null
      ? Math.round(toolbar.getBoundingClientRect().height)
      : (observed.toolbarHeight !== null ? observed.toolbarHeight : 30)
    return (height + 6) + 'px'
  }

  /* ---- 结构 / 视觉 ---- */

  check('默认 Write：工具栏可见、9 个格式按钮、右侧 Write/Preview 高亮正确、无预览节点', function () {
    var node = toolbarNode()
    assert(node !== null, '找不到格式工具栏')
    assertEqual(node.getAttribute('role'), 'toolbar')
    assert(node.getAttribute('aria-label').length > 0, '工具栏必须有 aria-label')
    var tools = overlayMount.querySelectorAll('[data-dsh-md-tool]')
    assertEqual(tools.length, 9, '必须有 9 个格式按钮')
    var expected = ['heading', 'bold', 'italic', 'code', 'quote', 'link', 'unordered', 'ordered', 'task']
    for (var index = 0; index < expected.length; index++) {
      assertEqual(tools[index].getAttribute('data-dsh-md-tool'), expected[index])
      assert(tools[index].getAttribute('aria-label').length > 0, '缺少 aria-label: ' + expected[index])
      assert(tools[index].getAttribute('title').length > 0, '缺少 tooltip: ' + expected[index])
      assertEqual(tools[index].tagName, 'BUTTON', '格式按钮必须是 button')
      assertEqual(tools[index].getAttribute('type'), 'button')
      assertEqual(tools[index].disabled, false, '草稿通道可用时按钮必须可点')
      assert(tools[index].querySelector('svg') !== null, '按钮缺少内联 SVG 图标: ' + expected[index])
    }
    assert(overlayMount.querySelector('[data-dsh-md-tool-sep]') !== null, '缺少竖线分组')
    var write = modeButton('toolbar', 'write')
    var preview = modeButton('toolbar', 'preview')
    assert(write !== null && preview !== null, '缺少 Write / Preview 切换')
    assertEqual(write.textContent, 'Write')
    assertEqual(preview.textContent, 'Preview')
    assertEqual(write.getAttribute('aria-pressed'), 'true', '默认必须高亮 Write')
    assertEqual(preview.getAttribute('aria-pressed'), 'false')
    observed.toolbarHeight = Math.round(node.getBoundingClientRect().height)
    assertEqual(rightMount.childNodes.length, 0, '底部工具行不得再有独立切换控件')
    assertEqual(previewNode(), null, 'Write 模式不得渲染预览节点')
    assertEqual(overlayMount.querySelector('[data-dsh-md-preview]'), null)
  })

  check('键盘可达：按钮可聚焦，且不吞 Enter（不是 tabindex=-1 的假按钮）', function () {
    var button = toolButton('bold')
    assertEqual(button.tabIndex, 0, '格式按钮必须可 Tab 聚焦')
    button.focus()
    assertEqual(document.activeElement, button, '格式按钮必须能获得焦点')
    composerInput.focus()
    var enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    composerInput.dispatchEvent(enter)
    assertEqual(enter.defaultPrevented, false, '插件不得在 document 级拦截 Enter')
    assertEqual(sendCount, 0, '工具栏不得拦截 Enter/发送')
  })

  check('几何：工具栏在编辑器上方、不遮挡正文、不压发送按钮、不越出卡片', function () {
    var node = toolbarNode()
    var toolbarRect = node.getBoundingClientRect()
    var editorRect = editor.getBoundingClientRect()
    var inputRect = composerInput.getBoundingClientRect()
    var sendRect = sendButton.getBoundingClientRect()
    var cardRect = card.getBoundingClientRect()
    assert(toolbarRect.bottom <= inputRect.top + 1, '工具栏不得遮挡正文: ' + toolbarRect.bottom + ' vs ' + inputRect.top)
    assert(toolbarRect.top >= editorRect.top - 1, '工具栏必须贴在编辑器内容顶部: ' + toolbarRect.top + ' vs ' + editorRect.top)
    assertEqual(rectsOverlap(toolbarRect, sendRect), false, '工具栏不得压住发送按钮')
    assert(toolbarRect.left >= cardRect.left - 1 && toolbarRect.right <= cardRect.right + 1, '工具栏不得越出 composer 卡片')
    assertEqual(editor.style.paddingTop, expectedPadding(), '编辑器必须为工具栏让出空间（padding-top）')
    // 缺陷 1：工具栏顶部两角必须与卡片圆角一致（否则卡片圆角外会露出直角深色块）
    var cardStyle = window.getComputedStyle(card)
    var toolbarStyle = window.getComputedStyle(node)
    assert(parseFloat(toolbarStyle.borderTopLeftRadius) > 0, '工具栏左上角必须有圆角（不得是直角）')
    assertEqual(toolbarStyle.borderTopLeftRadius, cardStyle.borderTopLeftRadius, '工具栏左上圆角必须等于卡片圆角')
    assertEqual(toolbarStyle.borderTopRightRadius, cardStyle.borderTopRightRadius, '工具栏右上圆角必须等于卡片圆角')
    assertEqual(composerInput.style.display, '', '不得 display:none 编辑器')
    assertEqual(composerInput.getAttribute('contenteditable'), 'true', '不得改 contenteditable')
    assertEqual(editor.style.top, '', '不得改编辑器定位')
    assertEqual(editor.style.transform, '', '不得改编辑器 transform')
  })

  check('增强形态：草稿内容始终由宿主通道持有（不直接改 contenteditable）', function () {
    syncDraft('固定草稿')
    flushAll()
    assertEqual(composerInput.textContent, '固定草稿')
    assertEqual(inputState.draft, '固定草稿')
    assertEqual(channel.draft, '固定草稿')
    var bold = toolButton('bold')
    assertEqual(bold.disabled, false)
  })

  /* ---- 插入行为（走真实通道） ---- */

  check('无选区插入：粗体/斜体/行内代码/链接写入空标记对（光标在标记中间）', function () {
    syncDraft('')
    selectRange(0, 0)
    flushAll()
    clickTool('bold')
    assertEqual(channel.draft, '****')
    assertEqual(channel.start, 2, '光标必须落在 ** 与 ** 之间，直接打字即写进粗体')
    assertEqual(inputState.draft, '****')
    assertEqual(setDraftCalls.length, 0, '不得用 setDraft 回填')

    syncDraft('')
    selectRange(0, 0)
    flushAll()
    clickTool('italic')
    assertEqual(channel.draft, '**')
    assertEqual(channel.start, 1, '光标必须落在 * 与 * 之间')
    syncDraft('')
    selectRange(0, 0)
    flushAll()
    clickTool('code')
    assertEqual(channel.draft, '``')
    assertEqual(channel.start, 1, '光标必须落在反引号中间')
    syncDraft('')
    selectRange(0, 0)
    flushAll()
    clickTool('link')
    assertEqual(channel.draft, '[](url)')
    assertEqual(channel.start, 1, '链接插入后光标应停在 [ 之后')
  })

  check('空标记对 toggle：再次点击删除整对；斜体不得破坏粗体的 **', function () {
    syncDraft('')
    selectRange(0, 0)
    flushAll()
    clickTool('bold')
    clickTool('bold')
    assertEqual(channel.draft, '', '光标在 **|** 中间再点粗体必须删除整对')
    assertEqual(setDraftCalls.length, 0, '不得用 setDraft 回填')

    syncDraft('')
    selectRange(0, 0)
    flushAll()
    clickTool('italic')
    clickTool('italic')
    assertEqual(channel.draft, '', '光标在 *|* 中间再点斜体必须删除整对')

    syncDraft('')
    selectRange(0, 0)
    flushAll()
    clickTool('code')
    clickTool('code')
    assertEqual(channel.draft, '', '光标在 `|` 中间再点行内代码必须删除整对')

    syncDraft('')
    selectRange(0, 0)
    flushAll()
    clickTool('link')
    clickTool('link')
    assertEqual(channel.draft, '', '光标在 [|](url) 里再点链接必须删除整段链接')

    syncDraft('')
    selectRange(0, 0)
    flushAll()
    clickTool('bold')
    clickTool('italic')
    assertEqual(channel.draft, '******', '斜体必须插入自己的一对 *，不得删除粗体标记')
    assertEqual(channel.draft.slice(0, 2), '**', '粗体开始标记必须保留')
    assertEqual(channel.draft.slice(-2), '**', '粗体结束标记必须保留')
    syncDraft('')
    flushAll()
  })

  check('无选区插入：标题/引用/无序/有序/任务写入对应前缀', function () {
    var cases = [
      { action: 'heading', expected: '# ' },
      { action: 'quote', expected: '> ' },
      { action: 'unordered', expected: '- ' },
      { action: 'ordered', expected: '1. ' },
      { action: 'task', expected: '- [ ] ' },
    ]
    for (var index = 0; index < cases.length; index++) {
      syncDraft('')
      selectRange(0, 0)
      flushAll()
      clickTool(cases[index].action)
      assertEqual(channel.draft, cases[index].expected, cases[index].action + ' 插入结果不对')
    }
  })

  check('标题循环：当前行 H1 → H2 → H3 → 无，其他行不动', function () {
    syncDraft('第一行\n目标行\n第三行')
    selectRange(4, 4)
    flushAll()
    var levels = ['# 目标行', '## 目标行', '### 目标行', '目标行']
    for (var index = 0; index < levels.length; index++) {
      clickTool('heading')
      assertEqual(channel.draft.split('\n')[1], levels[index], '标题循环第 ' + (index + 1) + ' 步不对')
    }
    assertEqual(channel.draft.split('\n')[0], '第一行')
    assertEqual(channel.draft.split('\n')[2], '第三行')
  })

  check('有选区包裹：粗体包裹选区、再次点击取消（toggle）', function () {
    syncDraft('abc def')
    selectRange(0, 3)
    flushAll()
    clickTool('bold')
    assertEqual(channel.draft, '**abc** def')
    selectRange(0, 7)
    flushAll()
    clickTool('bold')
    assertEqual(channel.draft, 'abc def', '再次点击必须取消包裹')
    assertEqual(setDraftCalls.length, 0)
  })

  check('行前缀 toggle：引用/无序/有序/任务对多行选区逐行加/去前缀（跳过空行）', function () {
    var cases = [
      { action: 'quote', expected: '> 甲\n\n> 乙' },
      { action: 'unordered', expected: '- 甲\n\n- 乙' },
      { action: 'ordered', expected: '1. 甲\n\n1. 乙' },
      { action: 'task', expected: '- [ ] 甲\n\n- [ ] 乙' },
    ]
    for (var index = 0; index < cases.length; index++) {
      syncDraft('甲\n\n乙')
      selectRange(0, 4)
      flushAll()
      clickTool(cases[index].action)
      assertEqual(channel.draft, cases[index].expected, cases[index].action + ' 逐行加前缀不对')
      selectRange(0, channel.draft.length)
      flushAll()
      clickTool(cases[index].action)
      assertEqual(channel.draft, '甲\n\n乙', cases[index].action + ' 再次点击必须去掉前缀')
    }
  })

  check('插入不触发发送、不丢草稿；发送内容始终是原始 Markdown', function () {
    var before = sendCount
    syncDraft('**已加粗** 正文')
    selectRange(0, 0)
    flushAll()
    clickTool('italic')
    clickTool('code')
    assertEqual(sendCount, before, '格式操作不得触发发送')
    sendButton.click()
    assertEqual(sendCount, before + 1, '发送按钮必须仍然工作')
    assert(sendLog.textContent.indexOf('**已加粗**') >= 0, '发送内容必须原样保留草稿里的 Markdown')
    assert(sendLog.textContent.indexOf('正文') >= 0, '发送内容不得丢正文')
    assertEqual(sendLog.textContent.indexOf('<strong'), -1, '发送内容不得是渲染后的 HTML')
  })

  check('引用卡片保护：选区包含引用时不写入、不破坏卡片', function () {
    var savedOccurrences = inputState.occurrences
    inputState.occurrences = [{ offset: 3, length: 4, label: 'FILE', source: 'file', ref: 'x' }]
    syncDraft('ab FILE cd')
    selectRange(0, 9)
    flushAll()
    var before = channel.draft
    clickTool('bold')
    assertEqual(channel.draft, before, '含引用卡片的选区不得被替换')
    inputState.occurrences = savedOccurrences
    syncDraft('')
    flushAll()
  })

  /* ---- Write / Preview 联动 ---- */

  check('进入 Preview：工具栏隐藏、让位 padding 保留、面板覆盖「让位区+编辑器」且头部保留切换', function () {
    syncDraft(SAMPLE)
    selectRange(0, 0)
    flushAll()
    composerInput.focus()
    assert(toolbarNode() !== null, '前置：Write 模式工具栏可见')
    var writeToolbarRect = toolbarNode().getBoundingClientRect()
    var writeButton = modeButton('toolbar', 'preview')
    writeButton.click()
    flushAll()

    assertEqual(toolbarNode(), null, 'Preview 模式下工具栏必须隐藏（零 DOM）')
    assertEqual(editor.style.paddingTop, expectedPadding(), 'Preview 模式下必须保留让位 padding（承载切换行）')
    var node = previewNode()
    assert(node !== null, 'Preview 模式必须渲染预览面板')
    assert(node.querySelector('[data-dsh-md-mode="write"]') !== null, '预览面板头部必须保留切回 Write 的入口')
    assertEqual(document.activeElement === composerInput, false, '进入 Preview 必须让编辑器失焦')

    var previewRect = node.getBoundingClientRect()
    observed.previewHeight = previewRect.height
    var editorRect = editor.getBoundingClientRect()
    var inputRect = composerInput.getBoundingClientRect()
    var sendRect = sendButton.getBoundingClientRect()
    var headNode = node.querySelector('[data-dsh-md-preview-head]')
    var headRect = headNode.getBoundingClientRect()
    observed.previewHeadHeight = headRect.height
    assert(Math.abs(previewRect.top - inputRect.top) <= 1.5, '预览顶部必须与正文顶部对齐（附件可见、只盖正文）')
    assert(Math.abs(previewRect.bottom - editorRect.bottom) <= 1.5, '预览底部必须与编辑器盒子底部对齐（不压发送按钮）')
    assertEqual(rectsOverlap(previewRect, sendRect), false, '预览不得压住发送按钮')
    // 头部切换行在面板上方的让位区里：不占正文高度
    assert(headNode.getAttribute('data-dsh-md-preview-head-floating') === '1', '头部必须浮动到让位区')
    // 浮头与 Write 工具栏等高、顶/底边对齐（底部分隔线落在同一位置）；下方仍留 gap 再进正文。
    assert(Math.abs(headRect.height - writeToolbarRect.height) <= 1.5, '浮动头部必须与 Write 工具栏等高: ' + headRect.height + ' vs ' + writeToolbarRect.height)
    assert(Math.abs(headRect.top - writeToolbarRect.top) <= 1.5, '浮动头部顶边必须与 Write 工具栏顶边对齐')
    assert(Math.abs(headRect.bottom - writeToolbarRect.bottom) <= 1.5, '浮动头部底边（分隔线）必须与 Write 工具栏底边对齐: ' + headRect.bottom + ' vs ' + writeToolbarRect.bottom)
    assert(Math.abs((previewRect.top - headRect.bottom) - (inputRect.top - writeToolbarRect.bottom)) <= 1.5, '浮头下方留白必须与 Write 工具栏下方一致')
    assert(Math.abs(headRect.top - editorRect.top) <= 1.5, '浮动头部必须落在让位区（编辑器盒子顶部）')
    assert(headRect.height <= Math.abs(inputRect.top - editorRect.top) + 1.5, '头部高度不得大于让位区')

    var body = node.querySelector('[data-dsh-md-preview-body]')
    assert(body !== null, '缺少预览正文')
    assert(Math.abs(body.getBoundingClientRect().height - previewRect.height) <= 7, '正文应占满面板（头部不占正文高度）')
    var selectors = ['h1', 'ul li', 'table th', 'pre', 'a[href="https://example.com"]', 'details', 'summary', 'kbd', 'code']
    for (var index = 0; index < selectors.length; index++) {
      assert(body.querySelector(selectors[index]) !== null, '预览缺少元素 ' + selectors[index])
    }
  })

  check('单行草稿进入 Preview：让位区承载切换行，body 至少一行可读，不压发送按钮', function () {
    // 前置：回到 Write（上一个用例结束时可能停在 Preview）
    if (toolbarNode() === null) {
      var back = modeButton('panel', 'write')
      assert(back !== null, '前置：缺少切回 Write 的入口')
      back.click()
      flushAll()
    }
    syncDraft('一行**粗体**草稿')
    selectRange(0, 0)
    flushAll()
    modeButton('toolbar', 'preview').click()
    flushAll()
    var node = previewNode()
    assert(node !== null, '单行草稿也必须渲染预览面板')
    var panelRect = node.getBoundingClientRect()
    var headRect = node.querySelector('[data-dsh-md-preview-head]').getBoundingClientRect()
    var bodyRect = node.querySelector('[data-dsh-md-preview-body]').getBoundingClientRect()
    var editorRect = editor.getBoundingClientRect()
    var inputRect = composerInput.getBoundingClientRect()
    var sendRect = sendButton.getBoundingClientRect()
    observed.shortPreviewHeight = panelRect.height
    observed.shortBodyHeight = bodyRect.height
    assert(panelRect.height >= 22, '面板高度必须至少容纳一行正文: panel=' + panelRect.height)
    assert(bodyRect.height >= 20, '正文区域必须可见（不是被头部吃光）: ' + bodyRect.height)
    assert(bodyRect.top >= panelRect.top - 1, '正文必须在面板内、从面板顶部开始')
    assert(headRect.bottom <= panelRect.top + 1, '切换行必须在正文上方（让位区里），不占正文高度')
    assert(Math.abs(panelRect.top - inputRect.top) <= 1.5, '单行草稿面板顶部必须对齐正文顶部')
    assert(Math.abs(panelRect.bottom - editorRect.bottom) <= 1.5, '面板底部不得越过编辑器盒子: ' + panelRect.bottom + ' vs ' + editorRect.bottom)
    assertEqual(rectsOverlap(panelRect, sendRect), false, '面板不得压住发送按钮')
    assert(bodyRect.top + bodyRect.height <= panelRect.bottom + 1, 'body 不得溢出面板')
    assert(node.textContent.indexOf('粗体') >= 0, '单行草稿的预览内容必须可读')
    // 恢复长草稿的 Preview 状态，供后续样式/往返用例使用
    syncDraft(SAMPLE)
    flushAll()
  })

  check('附件占位：工具栏固定在卡片顶部、附件在工具栏下方、正文不被遮挡，Preview 只盖正文', function () {
    // 前置：Write 模式
    if (toolbarNode() === null) {
      var back = modeButton('panel', 'write')
      assert(back !== null, '前置：缺少切回 Write 的入口')
      back.click()
      flushAll()
    }
    syncDraft('一行**粗体**草稿')
    flushAll()
    attachmentsRail.hidden = false
    // 附件出现会改变卡片布局：切一次 Preview 再回来，触发工具栏重新测量（等价于真实 ResizeObserver 回调）
    modeButton('toolbar', 'preview').click()
    flushAll()
    modeButton('panel', 'write').click()
    flushAll()

    var toolbar = toolbarNode()
    assert(toolbar !== null, 'Write 模式工具栏必须可见')
    var toolbarRect = toolbar.getBoundingClientRect()
    var railRect = attachmentsRail.getBoundingClientRect()
    var railPadding = parseFloat(window.getComputedStyle(attachmentsRail).paddingTop)
    var editorRect = editor.getBoundingClientRect()
    var inputRect = composerInput.getBoundingClientRect()
    var sendRect = sendButton.getBoundingClientRect()
    observed.attachmentBand = railPadding
    assert(railPadding >= 30, '附件条必须获得让位 padding: ' + railPadding)
    assert(Math.abs(toolbarRect.top - railRect.top) <= 1.5, '工具栏必须固定在卡片内容顶部（不随附件下移）: ' + toolbarRect.top + ' vs ' + railRect.top)
    assert(toolbarRect.bottom <= railRect.top + railPadding + 1, '工具栏底部不得进入附件内容区')
    assert(Math.abs(railPadding - (2 + toolbarRect.height + 6)) <= 1.5, '附件条让位必须等于工具栏高度 + 间距（含 rail 自身 2px padding）: ' + railPadding)
    assertEqual(editor.style.paddingTop, '', '有附件时让位 padding 必须移到附件条上（滚动盒不再加）')
    assert(railRect.bottom <= editorRect.top + 1, '附件条必须在正文上方: ' + railRect.bottom + ' vs ' + editorRect.top)
    assert(inputRect.top >= railRect.bottom - 1, '正文不得被附件条覆盖')

    // Preview：面板只盖正文，附件仍然可见，切换行回到顶部让位区
    modeButton('toolbar', 'preview').click()
    flushAll()
    var node = previewNode()
    assert(node !== null, 'Preview 模式必须渲染预览面板')
    var panelRect = node.getBoundingClientRect()
    var headRect = node.querySelector('[data-dsh-md-preview-head]').getBoundingClientRect()
    var bodyRect = node.querySelector('[data-dsh-md-preview-body]').getBoundingClientRect()
    var previewInputRect = composerInput.getBoundingClientRect()
    var previewEditorRect = editor.getBoundingClientRect()
    var previewSendRect = sendButton.getBoundingClientRect()
    observed.attachmentPanelTop = panelRect.top
    assert(panelRect.top >= railRect.bottom - 1, '预览面板不得盖住附件: ' + panelRect.top + ' vs ' + railRect.bottom)
    assert(Math.abs(panelRect.top - previewInputRect.top) <= 1.5, '面板顶部必须对齐正文顶部')
    assert(Math.abs(panelRect.bottom - previewEditorRect.bottom) <= 1.5, '面板底部不得越过编辑器盒子')
    assertEqual(rectsOverlap(panelRect, previewSendRect), false, '面板不得压住发送按钮')
    assert(bodyRect.height >= 20, '正文至少保留一行可读: ' + bodyRect.height)
    assert(headRect.bottom <= panelRect.top + 1, '切换行必须在正文上方（让位区里）')
    assert(headRect.top <= railRect.top + 1, '切换行必须在附件上方（卡片顶部让位区）: ' + headRect.top + ' vs ' + railRect.top)

    // 恢复：切回 Write、隐藏附件，并再同步一次让 padding 回到滚动盒
    modeButton('panel', 'write').click()
    flushAll()
    attachmentsRail.hidden = true
    modeButton('toolbar', 'preview').click()
    flushAll()
    modeButton('panel', 'write').click()
    flushAll()
    assertEqual(attachmentsRail.style.paddingTop, '', '隐藏附件后必须按快照还原附件条 padding')
    assertEqual(editor.style.paddingTop, expectedPadding(), '没有附件时让位必须回到滚动盒')
    // 恢复长草稿的 Preview 状态，供后续样式/往返用例使用
    syncDraft(SAMPLE)
    flushAll()
    modeButton('toolbar', 'preview').click()
    flushAll()
  })

  check('预览样式与消息渲染同源（表格边框 / 代码块背景 / 链接下划线 / 0.4.1 typography）', function () {
    var body = previewNode().querySelector('[data-dsh-md-preview-body]')
    var style = window.getComputedStyle(body.querySelector('table'))
    assertEqual(style.borderCollapse, 'collapse', '表格必须 collapse')
    var cell = window.getComputedStyle(body.querySelector('th'))
    assert(parseFloat(cell.borderTopWidth) > 0, '单元格必须有边框')
    var pre = window.getComputedStyle(body.querySelector('pre'))
    assert(pre.backgroundColor !== '' && pre.backgroundColor !== 'rgba(0, 0, 0, 0)', '代码块必须有背景色')
    var link = window.getComputedStyle(body.querySelector('a'))
    assert(link.textDecoration.indexOf('underline') >= 0, '链接必须带下划线')
    // 0.4.1-alpha.1 MarkdownText typography：shared 选择器同时对 Preview 生效。
    assertEqual(link.textDecorationStyle, 'solid', '链接必须为实线下划线')
    assertEqual(link.textDecorationThickness, '1.5px', '链接下划线粗细必须为 1.5px')
    assertEqual(link.textUnderlineOffset, '3px', '链接下划线偏移必须为 3px')
    assertEqual(link.fontWeight, '500', '链接字重必须为 500')
    assertEqual(link.color, window.getComputedStyle(body.querySelector('p')).color, '链接必须继承文字颜色')
    assertEqual(window.getComputedStyle(body.querySelector('strong')).fontWeight, '500', '粗体字重必须为 500')
    assertEqual(window.getComputedStyle(body.querySelector('h1')).fontWeight, '500', '标题字重必须为 500')
    assertEqual(window.getComputedStyle(body.querySelector('p')).marginTop, '12px', '段落间距必须为 12px')
    var code = window.getComputedStyle(body.querySelector(':not(pre) > code'))
    assertEqual(code.display, 'inline', '行内代码必须 display:inline')
    assertEqual(code.borderTopWidth, '0px', '行内代码不得有边框')
    assertEqual(code.paddingTop, '2px', '行内代码 padding-top 必须为 2px')
    assertEqual(code.paddingLeft, '5px', '行内代码 padding-left 必须为 5px')
    assertEqual(code.boxDecorationBreak || code.webkitBoxDecorationBreak, 'clone', '行内代码必须 box-decoration-break:clone')
  })

  check('预览 0.4.1 typography 细节：引用竖线 / 嵌套有序列表 / 松散列表 / 图片描边', function () {
    syncDraft(TYPOGRAPHY_SAMPLE)
    flushAll()
    var body = previewNode().querySelector('[data-dsh-md-preview-body]')
    var quote = body.querySelector('blockquote')
    assert(quote !== null, '排版样例缺少引用块')
    assertEqual(window.getComputedStyle(quote).paddingLeft, '16px', '引用块 padding-left 必须为 16px')
    var bar = window.getComputedStyle(quote, '::before')
    assertEqual(bar.width, '3px', '引用竖线宽度必须为 3px')
    assertEqual(bar.borderTopLeftRadius, '999px', '引用竖线必须为圆头')
    assertEqual(bar.backgroundColor, 'rgb(207, 211, 214)', '引用竖线必须取 --dsw-alias-markdown-quote-bar')
    assertEqual(window.getComputedStyle(body.querySelector('ol ol')).listStyleType, 'lower-alpha', '二级有序列表必须为 lower-alpha')
    assertEqual(window.getComputedStyle(body.querySelector('ol ol ol')).listStyleType, 'lower-roman', '三级有序列表必须为 lower-roman')
    var looseItems = body.querySelectorAll('ul:has(> li > p) > li')
    assertEqual(looseItems.length, 2, '排版样例缺少松散列表')
    assertEqual(window.getComputedStyle(looseItems[1]).marginTop, '12px', '松散列表项间间距必须为 12px')
    var tightItems = body.querySelectorAll(':not(:has(> li > p)) > li')
    assert(tightItems.length >= 2, '排版样例缺少紧凑列表')
    assertEqual(window.getComputedStyle(body.querySelector('ul > li:nth-child(2)')).marginTop, '4px', '紧凑列表项间距必须为 4px')
    var img = window.getComputedStyle(body.querySelector('img'))
    assert(img.boxShadow.indexOf('0.5px') >= 0, '图片必须带 0.5px 细描边：' + img.boxShadow)
    syncDraft(SAMPLE)
    flushAll()
  })

  check('Preview → Write：草稿逐字符一致、焦点回到编辑器、工具栏与让位恢复', function () {
    var before = composerInput.textContent
    var write = modeButton('panel', 'write')
    assert(write !== null, '缺少切回 Write 的入口')
    write.click()
    flushAll()
    assertEqual(previewNode(), null, '回到 Write 后预览节点必须消失')
    assertEqual(channel.draft, before, '草稿必须逐字符一致')
    assertEqual(document.activeElement, composerInput, '回到 Write 必须把焦点交还编辑器')
    assert(focusCalls >= 1, '必须走宿主 input.for(actx).focus() 通道')
    assert(toolbarNode() !== null, '回到 Write 必须恢复工具栏')
    assertEqual(editor.style.paddingTop, expectedPadding(), '回到 Write 必须重新让位')
    assertEqual(sendCount >= 1, true)
  })

  check('Preview 模式下 Enter 不触发发送、也不改变草稿', function () {
    modeButton('toolbar', 'preview').click()
    flushAll()
    var beforeCount = sendCount
    var beforeDraft = channel.draft
    previewNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    assertEqual(sendCount, beforeCount, 'Preview 模式不得额外发送')
    assertEqual(channel.draft, beforeDraft, 'Preview 模式不得改变草稿')
    modeButton('panel', 'write').click()
    flushAll()
  })

  check('XSS 负向：script / 事件属性 / javascript: 链接在预览里被剔除', function () {
    window.__xss = 0
    syncDraft([
      '<script>window.__xss = 1<\/script>',
      '',
      '<img src="x" onerror="window.__xss = 2">',
      '',
      '[点我](javascript:window.__xss=3)',
      '',
      '<iframe src="javascript:window.__xss=4"></iframe>',
      '',
      '<div onclick="window.__xss=5">div</div>',
      '',
      '**安全内容**',
    ].join('\n'))
    flushAll()
    modeButton('toolbar', 'preview').click()
    flushAll()
    var node = previewNode()
    var body = node.querySelector('[data-dsh-md-preview-body]')
    if (body === null) body = node
    assertEqual(body.querySelectorAll('script').length, 0, '预览不得含 script 元素')
    assertEqual(body.querySelectorAll('iframe').length, 0, '预览不得含 iframe')
    assertEqual(overlayMount.querySelectorAll('[onerror],[onclick]').length, 0, '预览不得含事件属性')
    var links = body.querySelectorAll('a')
    for (var index = 0; index < links.length; index++) {
      var href = links[index].getAttribute('href') || ''
      assertEqual(/^javascript:/i.test(href), false, '预览不得含 javascript: 链接: ' + href)
    }
    assertEqual(window.__xss, 0, 'XSS 载荷不得执行')
    assert(body.textContent.indexOf('安全内容') >= 0, '安全内容必须仍然渲染')
    modeButton('panel', 'write').click()
    flushAll()
  })

  check('空草稿进入 Preview：显示空态提示且不残留旧内容', function () {
    syncDraft('**旧内容**')
    flushAll()
    modeButton('toolbar', 'preview').click()
    flushAll()
    assert(previewNode().querySelector('[data-dsh-md-preview-body]') !== null, '前置：先有正文')
    syncDraft('   ')
    flushAll()
    var node = previewNode()
    var empty = node.querySelector('[data-dsh-md-preview-empty]')
    assert(empty !== null, '空草稿必须显示空态提示')
    assert(empty.textContent.length > 0, '空态提示不能为空')
    assertEqual(node.querySelector('[data-dsh-md-preview-body]'), null, '空态不得残留旧正文')
    assertEqual(node.textContent.indexOf('旧内容'), -1, '旧内容不得残留')
    modeButton('panel', 'write').click()
    flushAll()
  })

  /* ---- g-007：Write ↔ Preview 真实浏览器几何一致性回归 ----
     同一草稿下 Write→Preview→Write 往返：
       · 卡片 top/height 不变（≤0.5px）；
       · Preview 浮动头部高度 = Write 工具栏高度 + TOOLBAR_GAP_PX = 让位带整数真源；
       · Preview 正文可视区起点/底部边界与 Write 编辑器可视区一致；
       · 预览正文至少一行高，切换行 / 附件 / 正文互不重叠，发送按钮始终可点；
       · 切回 Write 草稿原样保留。 */
  check('Write ↔ Preview 几何一致：单行 / 多行 / 长草稿（可滚动）/ 空预览 / 带附件 往返后卡片 top/height 不跳动', function () {
    function near(actual, expected, tolerance, message) {
      if (!(Math.abs(actual - expected) <= tolerance)) {
        throw new Error(message + ': expected ' + expected + '±' + tolerance + ', got ' + actual)
      }
    }

    function ensureWrite() {
      if (toolbarNode() === null) {
        var back = modeButton('panel', 'write')
        assert(back !== null, '前置：缺少切回 Write 的入口')
        back.click()
        flushAll()
      }
    }

    function readState() {
      var cardRect = card.getBoundingClientRect()
      var scrollRect = editor.getBoundingClientRect()
      var inputRect = composerInput.getBoundingClientRect()
      var toolbar = toolbarNode()
      var toolbarRect = toolbar === null ? null : toolbar.getBoundingClientRect()
      var preview = previewNode()
      var head = preview === null ? null : preview.querySelector('[data-dsh-md-preview-head]')
      var body = preview === null ? null : preview.querySelector('[data-dsh-md-preview-body]')
      var empty = preview === null ? null : preview.querySelector('[data-dsh-md-preview-empty]')
      return {
        cardTop: cardRect.top,
        cardHeight: cardRect.height,
        scrollTop: scrollRect.top,
        scrollBottom: scrollRect.bottom,
        inputTop: inputRect.top,
        toolbarHeight: toolbarRect === null ? null : toolbarRect.height,
        toolbarTop: toolbarRect === null ? null : toolbarRect.top,
        toolbarBottom: toolbarRect === null ? null : toolbarRect.bottom,
        flowPaddingTop: parseFloat(window.getComputedStyle(attachmentsRail.hidden ? editor : attachmentsRail).paddingTop),
        previewRect: preview === null ? null : preview.getBoundingClientRect(),
        headRect: head === null ? null : head.getBoundingClientRect(),
        bodyRect: body === null ? null : body.getBoundingClientRect(),
        bodyScrollHeight: body === null ? null : body.scrollHeight,
        bodyClientHeight: body === null ? null : body.clientHeight,
        emptyRect: empty === null ? null : empty.getBoundingClientRect(),
        railRect: attachmentsRail.hidden ? null : attachmentsRail.getBoundingClientRect(),
        itemRect: attachmentsRail.hidden ? null : document.getElementById('attachment-item').getBoundingClientRect(),
        sendRect: sendButton.getBoundingClientRect(),
        draft: channel.draft,
        draftText: composerInput.textContent,
      }
    }

    function assertSendClickable(label, state) {
      assertEqual(sendButton.disabled, false, label + ': 发送按钮必须可点（disabled=false）')
      var hit = document.elementFromPoint(
        state.sendRect.left + state.sendRect.width / 2,
        state.sendRect.top + state.sendRect.height / 2
      )
      assert(
        hit === sendButton || (hit !== null && sendButton.contains(hit)),
        label + ': 发送按钮中心必须不被遮挡，实际命中 ' + (hit === null ? 'null' : (hit.getAttribute && hit.getAttribute('data-dsh-md')) || hit.tagName)
      )
      if (state.previewRect !== null) {
        assertEqual(rectsOverlap(state.sendRect, state.previewRect), false, label + ': 预览不得压住发送按钮')
      }
    }

    function assertScenario(label, options) {
      ensureWrite()
      attachmentsRail.hidden = !options.attachments
      syncDraft(options.draft)
      flushAll()
      // 附件出现/隐藏会改变布局：切一次 Preview 再回来，让让位重新按实测测量（等价于真实 ResizeObserver 回调）。
      if (options.attachments) {
        modeButton('toolbar', 'preview').click()
        flushAll()
        modeButton('panel', 'write').click()
        flushAll()
      }
      var write = readState()
      assert(write.toolbarHeight !== null, label + ': Write 模式必须有工具栏')
      assertSendClickable(label + '/write', write)

      modeButton('toolbar', 'preview').click()
      flushAll()
      var preview = readState()
      assert(preview.previewRect !== null, label + ': Preview 模式必须渲染预览面板')
      assertEqual(preview.toolbarHeight, null, label + ': Preview 模式工具栏必须隐藏')

      // ① 往返前后卡片 top/height 一致（差 ≤0.5px，无可观察跳动）
      near(preview.cardTop, write.cardTop, 0.5, label + ': Preview 卡片 top 不得跳动')
      near(preview.cardHeight, write.cardHeight, 0.5, label + ': Preview 卡片 height 不得跳动')
      // ② 浮头与 Write 工具栏等高、底部分隔线对齐；Preview 期间让位 padding 不变
      near(preview.headRect.height, write.toolbarHeight, 0.5, label + ': 浮动头部高度必须等于 Write 工具栏高度')
      near(preview.headRect.top, write.toolbarTop, 0.5, label + ': 浮动头部顶边必须与 Write 工具栏顶边对齐')
      near(preview.headRect.bottom, write.toolbarBottom, 0.5, label + ': 浮动头部底边（分隔线）必须与 Write 工具栏底边对齐')
      near(preview.flowPaddingTop, write.flowPaddingTop, 0.5, label + ': Preview 期间让位 padding 必须保持不变')
      // ③ 预览正文可视区与 Write 编辑器可视区一致
      near(preview.previewRect.top, preview.inputTop, 0.5, label + ': 面板顶必须对齐正文盒顶')
      near(preview.previewRect.top, write.inputTop, 0.5, label + ': Preview 正文起点必须与 Write 正文起点一致')
      near(preview.previewRect.bottom, write.scrollBottom, 0.5, label + ': 面板底必须对齐滚动盒底')
      // ④ 切换行落在让位区里，不占正文高度
      near(
        preview.headRect.top,
        options.attachments ? preview.railRect.top : preview.scrollTop,
        0.5,
        label + ': 切换行顶必须落在让位区顶'
      )
      // 浮头下方留白与 Write 工具栏下方一致（无附件 = TOOLBAR_GAP_PX，有附件含附件条 base padding）
      near(
        preview.previewRect.top - preview.headRect.bottom,
        write.inputTop - write.toolbarBottom,
        0.5,
        label + ': 浮头下方留白必须与 Write 工具栏下方一致'
      )
      assert(preview.headRect.bottom <= preview.previewRect.top + 0.5, label + ': 切换行必须在正文上方，不占正文高度')
      // ⑤ 预览正文至少保留一行高度（空态用空态提示行）
      var visibleBodyHeight = preview.bodyRect !== null ? preview.bodyRect.height : (preview.emptyRect === null ? 0 : preview.emptyRect.height)
      assert(visibleBodyHeight >= 20, label + ': 预览正文可视区至少保留一行高度: ' + visibleBodyHeight)
      // ⑥ 切换行 / 预览正文 / 附件 / 发送按钮互不重叠
      if (preview.bodyRect !== null) {
        assert(preview.bodyRect.top >= preview.previewRect.top - 0.5, label + ': 预览正文不得越出面板顶')
        assert(preview.bodyRect.bottom <= preview.previewRect.bottom + 0.5, label + ': 预览正文不得越出面板底')
        assertEqual(rectsOverlap(preview.headRect, preview.bodyRect), false, label + ': 切换行不得与预览正文重叠')
      }
      assertEqual(rectsOverlap(preview.headRect, preview.previewRect), false, label + ': 切换行不得压进正文面板（应落在让位区）')
      if (options.attachments) {
        assert(preview.railRect !== null && preview.itemRect !== null, label + ': 附件条必须可见')
        assert(preview.headRect.bottom <= preview.itemRect.top + 0.5, label + ': 切换行不得遮挡附件项: ' + preview.headRect.bottom + ' vs ' + preview.itemRect.top)
        assert(preview.previewRect.top >= preview.itemRect.bottom - 0.5, label + ': 预览面板不得盖住附件项: ' + preview.previewRect.top + ' vs ' + preview.itemRect.bottom)
        assertEqual(rectsOverlap(preview.previewRect, preview.railRect), false, label + ': 预览面板不得与附件条重叠')
      } else {
        assertEqual(preview.railRect, null, label + ': 本场景不应显示附件条')
      }
      if (options.expectScroll) {
        assert(preview.bodyRect !== null, label + ': 长草稿必须有预览正文')
        assert(
          preview.bodyScrollHeight > preview.bodyClientHeight + 1,
          label + ': 长草稿预览正文必须可滚动: scrollHeight=' + preview.bodyScrollHeight + ' clientHeight=' + preview.bodyClientHeight
        )
      }
      assertSendClickable(label + '/preview', preview)

      // 切回 Write：几何恢复、草稿原样保留
      var back = modeButton('panel', 'write')
      assert(back !== null, label + ': 缺少切回 Write 入口')
      back.click()
      flushAll()
      var after = readState()
      assertEqual(after.previewRect, null, label + ': 切回 Write 预览面板必须消失')
      assert(after.toolbarHeight !== null, label + ': 切回 Write 必须恢复工具栏')
      near(after.cardTop, write.cardTop, 0.5, label + ': 往返后卡片 top 必须回到原值')
      near(after.cardHeight, write.cardHeight, 0.5, label + ': 往返后卡片 height 必须回到原值')
      near(after.flowPaddingTop, write.flowPaddingTop, 0.5, label + ': 往返后让位 padding 必须回到原值')
      assertEqual(after.draft, options.draft, label + ': 切回 Write 草稿必须原样保留')
      assertEqual(after.draftText, options.draft, label + ': 切回 Write 编辑区文本必须原样保留')
      assertSendClickable(label + '/write-after', after)
      observed.roundTripScenarios += 1
    }

    var longLines = []
    for (var lineIndex = 1; lineIndex <= 40; lineIndex++) {
      longLines.push('第 ' + lineIndex + ' 行：**加粗** 与 `行内码` 的 Markdown 草稿内容')
    }
    var longDraft = longLines.join('\n')

    assertScenario('无附件单行', { draft: '一行**粗体**草稿', attachments: false })
    assertScenario('无附件多行', {
      draft: ['第一行草稿', '', '第二行 **粗体**', '', '- 列表项一', '- 列表项二'].join('\n'),
      attachments: false,
    })
    assertScenario('无附件长草稿（可滚动）', { draft: longDraft, attachments: false, expectScroll: true })
    assertScenario('空预览', { draft: '', attachments: false })
    assertScenario('带附件单行', { draft: '一行**粗体**草稿', attachments: true })
    assertScenario('带附件长草稿（可滚动）', { draft: longDraft, attachments: true, expectScroll: true })

    // 恢复状态：隐藏附件、回到 Write 长草稿，保持后续用例的前置条件与其既有假设一致
    ensureWrite()
    attachmentsRail.hidden = true
    syncDraft(SAMPLE)
    flushAll()
    modeButton('toolbar', 'preview').click()
    flushAll()
    modeButton('panel', 'write').click()
    flushAll()
  })

  check('预览面板只挂在 overlay 槽里（不外泄、不动 React 之外的结构）', function () {
    syncDraft('## 标题')
    flushAll()
    modeButton('toolbar', 'preview').click()
    flushAll()
    var node = previewNode()
    assert(node !== null)
    assertEqual(node.parentElement, panelMount, '预览必须由 overlay 槽的挂载点承载')
    assertEqual(panelMount.parentElement, overlayMount, '预览必须仍在 overlay 槽的容器内')
    assertEqual(node.parentElement.closest('[data-composer-overlay]') !== null, true, '预览必须仍在 composer overlay 锚点内')
    assertEqual(document.querySelectorAll('[data-dsh-md-preview]').length, 1, '整页只能有一个预览节点')
    modeButton('panel', 'write').click()
    flushAll()
  })

  check('模式切换不触发发送、不写回草稿', function () {
    var before = sendCount
    var draft = channel.draft
    modeButton('toolbar', 'preview').click()
    flushAll()
    modeButton('panel', 'write').click()
    flushAll()
    assertEqual(sendCount, before, '切换模式不得触发发送')
    assertEqual(channel.draft, draft, '切换模式不得改变草稿')
    assertEqual(setDraftCalls.length, 0, '任何时刻都不得 setDraft 回填')
  })

  check('卸载可逆：工具栏 / 预览节点 / 让位 padding / 样式 / 根属性全部还原', function () {
    syncDraft('## 标题')
    flushAll()
    assert(toolbarNode() !== null, '前置：工具栏可见')
    var inlineBefore = editor.getAttribute('style') || ''
    assert(inlineBefore.indexOf('padding-top') >= 0, '前置：编辑器已让位')
    toolbarView.unmount()
    panelView.unmount()
    disposePlugin()

    assertEqual(toolbarNode(), null, '工具栏节点必须消失')
    assertEqual(previewNode(), null, '预览节点必须消失')
    assertEqual(document.querySelectorAll('[data-dsh-md-mode-switch]').length, 0, '切换控件必须消失')
    assertEqual(editor.style.paddingTop, '', '编辑器 padding 必须按快照还原')
    assertEqual(composerInput.getAttribute('contenteditable'), 'true', '编辑器 contenteditable 必须保持原样')
    assertEqual(document.documentElement.hasAttribute('data-dsh-md-session'), false, '根属性必须移除')
    assertEqual(document.querySelectorAll('style[data-plugin="dsh-markdown-session"]').length, 0, '注入样式必须移除')
  })

  output.textContent = JSON.stringify({
    total: results.length,
    results: results,
    theme: document.documentElement.getAttribute('data-theme'),
    toolbarHeight: observed.toolbarHeight,
    previewHeight: observed.previewHeight,
    shortPreviewHeight: observed.shortPreviewHeight,
    shortBodyHeight: observed.shortBodyHeight,
    attachmentBand: observed.attachmentBand,
    attachmentPanelTop: observed.attachmentPanelTop,
    previewHeadHeight: observed.previewHeadHeight,
    roundTripScenarios: observed.roundTripScenarios,
  })
  output.removeAttribute('hidden')
}

/* 主题由查询串决定（截图用）；默认浅色。 */
var query = new URLSearchParams(location.search)
var queryTheme = query.get('theme')
if (queryTheme === 'dark' || queryTheme === 'light') document.documentElement.setAttribute('data-theme', queryTheme)

try {
  boot()
} catch (error) {
  var failure = document.getElementById('e2e-results')
  if (failure !== null) {
    failure.textContent = JSON.stringify({ fatal: String((error && error.stack) || error), results: [] })
    failure.removeAttribute('hidden')
  }
  throw error
}
