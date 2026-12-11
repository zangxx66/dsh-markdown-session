/**
 * dsh-markdown-session — composer Write / Preview 真浏览器夹具（无头 Chrome 驱动）。
 *
 * 这里跑的是**真实 client.js**：真 marked、真 DOMPurify、真组件代码、真 CSS。
 * 唯一替身是 React（本文件顶部的手写运行时），因为夹具不引入 React 运行时依赖；
 * 替身只实现组件真正用到的 6 个 Hook 与 createElement → DOM 的落地。
 *
 * 复刻的上游结构只用语义锚点（data-composer-card / data-composer-overlay /
 * data-input-scroll / data-composer-input）与关键 CSS 几何，不依赖 hash 类名。
 *
 * 两种模式：
 *   ?mode=preview —— 只搭出「Preview 已打开」的视觉状态（截图用，不跑用例）
 *   默认           —— 跑完整用例并把结果写进 <pre id="e2e-results">
 */
function boot() {
  'use strict'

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
      if (value === true) {
        el.setAttribute(name, '')
        if (name === 'disabled') el.disabled = true
        return
      }
      el.setAttribute(name, String(value))
      if (name === 'disabled') el.disabled = true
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
      var el = document.createElement(node.type)
      var props = node.props || {}
      for (var name in props) {
        if (name === 'children' || name === 'ref' || name === 'dangerouslySetInnerHTML') continue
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
      if (props.ref !== null && props.ref !== undefined && typeof props.ref === 'object') props.ref.current = el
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
        return [hooks.states.get(index), function (next) {
          var value = typeof next === 'function' ? next(hooks.states.get(index)) : next
          if (Object.is(value, hooks.states.get(index))) return
          hooks.states.set(index, value)
          hooks.flush()
        }]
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
          refs: new Map(),
          memos: new Map(),
          stores: new Map(),
          subscriptions: [],
          effects: [],
          previousEffects: [],
          rendering: false,
          pending: false,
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
              current = hooks
              var tree = renderTree(component(props))
              var dom = toDom(tree)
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
  var rightMount = document.getElementById('right-mount')
  var overlayMount = document.getElementById('overlay-mount')
  var sendButton = document.getElementById('send')
  var sendLog = document.getElementById('send-log')
  var sendCount = 0

  sendButton.addEventListener('click', function () {
    sendCount += 1
    sendLog.textContent = 'sent:' + sendCount + ':' + composerInput.textContent
  })

  var inputState = { draft: '', phase: 'plain' }

  function syncDraft(text) {
    inputState.draft = text
    composerInput.textContent = text
  }

  var focusCalls = 0

  function fakeContext(registrations) {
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
      inputActions: { setDraft: function () {}, submit: function () { sendCount += 1 } },
    }
  }

  /* 真实 client.js：window.__registration 由 preview.html 的 ModuleLoader 桩捕获。 */
  /* client.js 的 factory 返回的就是 cordis 插件对象（name / inject / apply）。 */
  var plugin = window.__registration.factory(function (name) {
    if (name === 'react') return runtime.React
    throw new Error('unexpected require: ' + name)
  })
  var registrations = []
  var disposePlugin = plugin.apply(fakeContext(registrations))

  var toggleEntry = registrations.filter(function (item) { return item.component !== undefined && item.name === 'conversation.input.right' })[0]
  var panelEntry = registrations.filter(function (item) { return item.component !== undefined && item.name === 'conversation.input.overlay' })[0]
  if (toggleEntry === undefined || panelEntry === undefined) throw new Error('插件没有注册 Write/Preview 槽组件')

  var toggleView = runtime.mount(toggleEntry.component, standardProps(), rightMount)
  var panelView = runtime.mount(panelEntry.component, standardProps(), overlayMount)

  function switchOf(mode) {
    return rightMount.querySelector('[data-dsh-md-mode="' + mode + '"]')
  }

  function previewNode() {
    return overlayMount.querySelector('[data-dsh-md-preview]')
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

  /* ------------------------------------------------------------------ */
  /* 截图模式                                                            */
  /* ------------------------------------------------------------------ */

  if (location.search.indexOf('mode=preview') >= 0) {
    syncDraft(SAMPLE)
    if (location.search.indexOf('empty=1') >= 0) syncDraft('   ')
    panelView.flush()
    toggleView.flush()
    switchOf('preview').click()
    var shot = document.getElementById('e2e-results')
    if (shot !== null) shot.remove()
    return
  }

  /* ------------------------------------------------------------------ */
  /* 用例                                                                */
  /* ------------------------------------------------------------------ */

  var results = []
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

  check('默认 Write：切换入口可见、Write 高亮、没有预览节点', function () {
    assert(rightMount.querySelector('[data-dsh-md-mode-switch]') !== null, '找不到切换控件')
    var write = switchOf('write')
    var preview = switchOf('preview')
    assert(write !== null && preview !== null, '缺少 Write / Preview 入口')
    assertEqual(write.textContent, 'Write')
    assertEqual(preview.textContent, 'Preview')
    assertEqual(write.getAttribute('aria-pressed'), 'true', '默认应高亮 Write')
    assertEqual(preview.getAttribute('aria-pressed'), 'false')
    assertEqual(previewNode(), null, 'Write 模式不得渲染任何预览节点')
    assertEqual(overlayMount.childNodes.length, 0, 'Write 模式 overlay 槽必须是空容器')
    assertEqual(write.tagName, 'BUTTON', '切换入口必须是 button')
    assertEqual(write.getAttribute('type'), 'button', 'type 必须是 button，绝不提交表单')
  })

  check('增强形态：不改编辑器 DOM / 样式（只读增强）', function () {
    assertEqual(editor.style.top, '', '不得改编辑器样式')
    assertEqual(editor.style.height, '', '不得改编辑器样式')
    assertEqual(composerInput.style.display, '', '不得 display:none 编辑器')
    assertEqual(composerInput.getAttribute('contenteditable'), 'true', '不得改 contenteditable')
    assertEqual(composerInput.getAttribute('data-composer-input'), '', '编辑器语义锚点必须保持')
  })

  check('进入 Preview：草稿渲染 + 面板精确覆盖编辑器盒子，不压发送按钮', function () {
    syncDraft(SAMPLE)
    panelView.flush()
    composerInput.focus()
    assertEqual(document.activeElement, composerInput, '前置：焦点在编辑器')
    switchOf('preview').click()

    var node = previewNode()
    assert(node !== null, '进入 Preview 后必须出现预览面板')
    assertEqual(switchOf('preview').getAttribute('aria-pressed'), 'true', 'Preview 必须高亮')
    assertEqual(switchOf('write').getAttribute('aria-pressed'), 'false')
    assert(document.activeElement !== composerInput, '进入 Preview 必须让编辑器失焦')

    var previewRect = node.getBoundingClientRect()
    var editorRect = editor.getBoundingClientRect()
    var sendRect = sendButton.getBoundingClientRect()
    assert(Math.abs(previewRect.top - editorRect.top) <= 1.5, '预览顶部必须与编辑器顶部对齐: ' + previewRect.top + ' vs ' + editorRect.top)
    assert(Math.abs(previewRect.height - editorRect.height) <= 1.5, '预览高度必须等于编辑器盒子: ' + previewRect.height + ' vs ' + editorRect.height)
    assert(previewRect.bottom <= sendRect.top + 1, '预览不得压住发送按钮')
    assertEqual(rectsOverlap(previewRect, sendRect), false, '预览与发送按钮不得相交')

    var body = node.querySelector('[data-dsh-md-preview-body]')
    assert(body !== null, '缺少预览正文')
    var selectors = ['h1', 'ul li', 'table th', 'pre', 'a[href="https://example.com"]', 'details', 'summary', 'kbd', 'code']
    for (var index = 0; index < selectors.length; index++) {
      assert(body.querySelector(selectors[index]) !== null, '预览缺少元素 ' + selectors[index])
    }
    assert(body.textContent.indexOf('预览标题') >= 0, '预览缺少标题文本')
  })

  check('预览样式与消息渲染同源（表格边框 / 代码块背景 / 链接下划线）', function () {
    var body = previewNode().querySelector('[data-dsh-md-preview-body]')
    var style = window.getComputedStyle(body.querySelector('table'))
    assertEqual(style.borderCollapse, 'collapse', '表格必须 collapse')
    var cell = window.getComputedStyle(body.querySelector('th'))
    assert(parseFloat(cell.borderTopWidth) > 0, '单元格必须有边框: ' + cell.borderTopWidth)
    var pre = window.getComputedStyle(body.querySelector('pre'))
    assert(pre.backgroundColor !== '' && pre.backgroundColor !== 'rgba(0, 0, 0, 0)', '代码块必须有背景色: ' + pre.backgroundColor)
    var link = window.getComputedStyle(body.querySelector('a'))
    assert(link.textDecoration.indexOf('underline') >= 0, '链接必须带下划线: ' + link.textDecoration)
  })

  check('Preview → Write：草稿逐字符一致、焦点回到编辑器、预览节点消失', function () {
    var before = composerInput.textContent
    switchOf('write').click()
    assertEqual(previewNode(), null, '回到 Write 后预览节点必须消失')
    assertEqual(overlayMount.childNodes.length, 0, 'overlay 槽必须清空')
    assertEqual(composerInput.textContent, before, '草稿必须逐字符一致')
    assertEqual(inputState.draft, before, '草稿状态必须逐字符一致')
    assertEqual(document.activeElement, composerInput, '回到 Write 必须把焦点交还编辑器')
    assert(focusCalls >= 1, '必须走宿主 input.for(actx).focus() 通道')
    assertEqual(sendCount, 0, '切换模式不得触发发送')
  })

  check('Write 模式可继续输入；发送提交原始 Markdown 文本', function () {
    composerInput.focus()
    composerInput.textContent = inputState.draft + '\n新加的一行'
    syncDraft(composerInput.textContent)
    panelView.flush()
    toggleView.flush()
    sendButton.click()
    assertEqual(sendCount, 1, '发送按钮必须工作')
    assert(sendLog.textContent.indexOf('新加的一行') >= 0, '提交内容必须是原始 Markdown 文本')
    assertEqual(sendLog.textContent.indexOf('<h1'), -1, '提交内容不得是渲染后的 HTML')
  })

  check('Preview 模式下 Enter 不触发发送、也不改变草稿', function () {
    switchOf('preview').click()
    var before = inputState.draft
    previewNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    assertEqual(sendCount, 1, 'Preview 模式不得额外发送')
    assertEqual(inputState.draft, before, 'Preview 模式不得改变草稿')
    switchOf('write').click()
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
    panelView.flush()
    switchOf('preview').click()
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
    switchOf('write').click()
  })

  check('空草稿进入 Preview：显示空态提示且不残留旧内容', function () {
    syncDraft('**旧内容**')
    panelView.flush()
    switchOf('preview').click()
    assert(previewNode().querySelector('[data-dsh-md-preview-body]') !== null, '前置：先有正文')
    syncDraft('   ')
    panelView.flush()
    var node = previewNode()
    var empty = node.querySelector('[data-dsh-md-preview-empty]')
    assert(empty !== null, '空草稿必须显示空态提示')
    assert(empty.textContent.length > 0, '空态提示不能为空')
    assertEqual(node.querySelector('[data-dsh-md-preview-body]'), null, '空态不得残留旧正文')
    assertEqual(node.textContent.indexOf('旧内容'), -1, '旧内容不得残留')
    switchOf('write').click()
  })

  check('预览面板只挂在 overlay 槽里（不外泄、不动 React 之外的结构）', function () {
    syncDraft('## 标题')
    panelView.flush()
    switchOf('preview').click()
    var node = previewNode()
    assert(node !== null)
    assertEqual(node.parentElement, overlayMount, '预览必须由 overlay 槽挂载')
    assertEqual(node.parentElement.closest('[data-composer-overlay]') !== null, true, '预览必须仍在 composer overlay 锚点内')
    assertEqual(document.querySelectorAll('[data-dsh-md-preview]').length, 1, '整页只能有一个预览节点')
    switchOf('write').click()
  })

  check('卸载可逆：切换入口 / 预览节点 / 样式 / 根属性全部消失', function () {
    syncDraft('## 标题')
    panelView.flush()
    switchOf('preview').click()
    assert(previewNode() !== null, '前置：预览已打开')
    toggleView.unmount()
    panelView.unmount()
    disposePlugin()

    assertEqual(document.querySelectorAll('[data-dsh-md-mode-switch]').length, 0, '切换入口必须消失')
    assertEqual(document.querySelectorAll('[data-dsh-md-preview]').length, 0, '预览节点必须消失')
    assertEqual(document.documentElement.hasAttribute('data-dsh-md-session'), false, '根属性必须移除')
    assertEqual(document.querySelectorAll('style[data-plugin="dsh-markdown-session"]').length, 0, '注入样式必须移除')
    assertEqual(editor.style.top, '', '编辑器样式不得被改写')
    assertEqual(composerInput.getAttribute('contenteditable'), 'true', '编辑器 contenteditable 必须保持原样')
  })

  output.textContent = JSON.stringify({
    total: results.length,
    results: results,
    theme: document.documentElement.getAttribute('data-theme'),
    previewHeight: previewNode() === null ? null : previewNode().getBoundingClientRect().height,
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
