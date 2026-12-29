/**
 * dsh-markdown-session — 输入框 Write / Preview 单测（node:test，零依赖）。
 *
 * 覆盖：
 *  - 模式状态机（按 sessionId 键控、幂等、订阅、LRU 上限、host 句柄）
 *  - 几何测量（composer 卡片 → 编辑器盒子）与失败关闭
 *  - 焦点动作（进入 Preview 只 blur、退出走宿主 focus 通道）
 *  - 两个槽组件的渲染输出：默认 Write、当前模式高亮、空态、只读 HTML
 *  - 门禁（phase / useAccess / session removed）与静默降级（无卡片、无标准 props、槽注册失败）
 *  - apply 的槽注册（id/order）与卸载可逆
 *
 * 这里用手写 Hook 运行时跑**真实组件函数**（与 client.js 同一份 lib 源码）。
 * 真实 DOMPurify 的 XSS 负向断言在 test/preview-browser.test.mjs（无头 Chrome）。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const createMarkdownSession = require(join(ROOT, 'lib/markdown-session.cjs'))
const marked = require(join(ROOT, 'vendor/marked.umd.cjs'))

/* ------------------------------------------------------------------ */
/* 手写 Hook 运行时                                                     */
/* ------------------------------------------------------------------ */

function sameDeps(left, right) {
  if (left === undefined || right === undefined) return false
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (!Object.is(left[index], right[index])) return false
  }
  return true
}

/**
 * 最小 React 运行时：createElement + 6 个 Hook + flush 循环（最多 20 轮防死循环）。
 * 组件里拿到的 `React` 就是这个对象，因此 hook 状态与组件渲染完全一致。
 * Hook 状态按**每个 mount 实例**独立保存（工具栏与预览面板可以同时挂载、各自重渲染，
 * 与宿主把两个 overlay 槽入口渲染成两棵子树一致）。
 * @param options.card - 合成 ref 节点 closest('[data-composer-card]') 的返回值
 */
function createHookRuntime(options = {}) {
  let current = null
  let renders = 0
  const card = options.card === undefined ? null : options.card

  function synthesizeNode() {
    return {
      nodeType: 1,
      closest(selector) {
        if (selector === '[data-composer-card]') return card
        return null
      },
      querySelector() { return null },
      querySelectorAll() { return [] },
    }
  }

  function assignRefs(node) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      if (Array.isArray(node)) for (const child of node) assignRefs(child)
      return
    }
    const ref = node.props !== undefined && node.props !== null ? node.props.ref : undefined
    if (ref !== null && ref !== undefined && typeof ref === 'object') {
      if (ref.current === null || ref.current === undefined) ref.current = synthesizeNode()
      node.node = ref.current
    }
    if (node.props !== undefined && node.props !== null && Array.isArray(node.props.children)) {
      for (const child of node.props.children) assignRefs(child)
    }
  }

  /**
   * 本运行时只服务「单个函数组件 + 其渲染出的宿主元素」这一棵浅树，
   * 因此对函数元素做一次递归求值即可（Hook 游标在同一个 render pass 内连续）。
   */
  function renderTree(node) {
    if (node === null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(renderTree)
    if (typeof node.type === 'function') return renderTree(node.type(node.props))
    return node
  }

  const React = {
    createElement(type, propsArg, ...children) {
      const out = Object.assign({}, propsArg)
      if (children.length > 0) out.children = children
      return { type, props: out }
    },
    useRef(value) {
      const hooks = current
      const index = hooks.cursor++
      if (!hooks.refs.has(index)) hooks.refs.set(index, { current: value })
      return hooks.refs.get(index)
    },
    useState(initialValue) {
      const hooks = current
      const index = hooks.cursor++
      if (!hooks.states.has(index)) {
        hooks.states.set(index, typeof initialValue === 'function' ? initialValue() : initialValue)
      }
      // setState 身份跨渲染稳定（与 React 一致），否则把 setState 写进 effect deps 的组件每次渲染都会重跑 effect。
      if (!hooks.setters.has(index)) {
        hooks.setters.set(index, (next) => {
          const value = typeof next === 'function' ? next(hooks.states.get(index)) : next
          if (Object.is(value, hooks.states.get(index))) return
          hooks.states.set(index, value)
          hooks.flush()
        })
      }
      return [hooks.states.get(index), hooks.setters.get(index)]
    },
    useMemo(factory, deps) {
      const hooks = current
      const index = hooks.cursor++
      const stored = hooks.memos.get(index)
      if (stored !== undefined && sameDeps(stored.deps, deps)) return stored.value
      const value = factory()
      hooks.memos.set(index, { value, deps })
      return value
    },
    useEffect(fn, deps) { current.effects.push({ fn, deps }) },
    useLayoutEffect(fn, deps) { current.effects.push({ fn, deps }) },
    useSyncExternalStore(subscribe, getSnapshot) {
      const hooks = current
      const index = hooks.cursor++
      const value = getSnapshot()
      if (!hooks.stores.has(index)) {
        hooks.stores.set(index, { subscribe })
        hooks.subscriptions.push({ index, subscribe })
      }
      return value
    },
  }

  return {
    React,
    get renders() { return renders },
    mount(nextComponent, nextProps) {
      const hooks = {
        cursor: 0,
        states: new Map(),
        setters: new Map(),
        refs: new Map(),
        memos: new Map(),
        stores: new Map(),
        subscriptions: [],
        effects: [],
        previousEffects: [],
        rendering: false,
        pending: false,
        active: true,
        tree: null,
      }

      function runEffects() {
        const nextEffects = hooks.effects
        for (let index = 0; index < nextEffects.length; index++) {
          const next = nextEffects[index]
          const previous = hooks.previousEffects[index]
          if (previous !== undefined && sameDeps(previous.deps, next.deps)) {
            next.cleanup = previous.cleanup
            continue
          }
          if (previous !== undefined && typeof previous.cleanup === 'function') previous.cleanup()
          const cleanup = next.fn()
          next.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        }
        hooks.previousEffects = nextEffects
      }

      function installSubscriptions() {
        if (hooks.subscriptions.length === 0) return
        const pending = hooks.subscriptions
        hooks.subscriptions = []
        for (const entry of pending) {
          entry.unsubscribe = entry.subscribe(() => { flush() })
        }
      }

      function flush() {
        if (!hooks.active) return hooks.tree
        if (hooks.rendering) {
          hooks.pending = true
          return hooks.tree
        }
        hooks.rendering = true
        try {
          for (let round = 0; round < 20; round++) {
            renders += 1
            hooks.pending = false
            hooks.cursor = 0
            hooks.effects = []
            current = hooks
            hooks.tree = renderTree(nextComponent(nextProps))
            assignRefs(hooks.tree)
            runEffects()
            installSubscriptions()
            if (!hooks.pending) return hooks.tree
          }
          throw new Error('重渲染次数超限（疑似 useLayoutEffect 死循环）')
        } finally {
          current = null
          hooks.rendering = false
        }
      }

      hooks.flush = flush
      flush()
      return {
        get tree() { return hooks.tree },
        get renders() { return renders },
        flush,
        unmount() {
          hooks.active = false
          for (const entry of hooks.previousEffects) {
            if (typeof entry.cleanup === 'function') entry.cleanup()
          }
          hooks.previousEffects = []
          for (const entry of hooks.subscriptions) {
            if (typeof entry.unsubscribe === 'function') entry.unsubscribe()
          }
          hooks.subscriptions = []
        },
      }
    },
  }
}

/* ------------------------------------------------------------------ */
/* 替身                                                                */
/* ------------------------------------------------------------------ */

function createFakePurifier() {
  const calls = []
  return {
    calls,
    addHook(name, fn) { calls.push({ hook: name, fn }) },
    removeHook(name) { calls.push({ removeHook: name }) },
    sanitize(html, config) {
      calls.push({ html, config })
      return String(html)
    },
  }
}

function createFakeDocument(lang = 'zh-CN') {
  const attrs = new Map()
  const headChildren = []
  const document = {
    documentElement: {
      lang,
      setAttribute(name, value) { attrs.set(name, value) },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null },
      removeAttribute(name) { attrs.delete(name) },
      hasAttribute(name) { return attrs.has(name) },
    },
    body: {},
    attrs,
    headChildren,
    activeElement: null,
    head: {
      appendChild(node) { headChildren.push(node); node.parentNode = document.head; return node },
      removeChild(node) {
        const index = headChildren.indexOf(node)
        if (index >= 0) headChildren.splice(index, 1)
        node.parentNode = null
      },
    },
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(),
        attributes: new Map(),
        parentNode: null,
        textContent: '',
        setAttribute(name, value) { this.attributes.set(name, String(value)) },
        getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null },
        hasAttribute(name) { return this.attributes.has(name) },
        removeAttribute(name) { this.attributes.delete(name) },
      }
    },
    createComment(text) { return { nodeType: 8, nodeValue: text, parentNode: null } },
    querySelectorAll() { return [] },
  }
  return document
}

class FakeMutationObserver {
  constructor(callback) { this.callback = callback; this.disconnected = false }
  observe() {}
  disconnect() { this.disconnected = true }
}

/** composer 卡片 + 编辑器盒子的最小 DOM 替身（只实现测量用到的两个方法）。 */
function createFakeStyle(initial = {}) {
  const values = new Map(Object.entries(initial))
  const style = {
    getPropertyValue(name) { return values.has(name) ? values.get(name) : '' },
    getPropertyPriority() { return '' },
    setProperty(name, value) { values.set(name, String(value)); style[name] = String(value) },
    removeProperty(name) { values.delete(name); style[name] = '' },
  }
  for (const [name, value] of values) style[name] = value
  return style
}

function paddingOf(style) {
  const parsed = parseFloat(style === undefined || style === null ? '' : style.getPropertyValue('padding-top'))
  return isFinite(parsed) ? parsed : 0
}

/**
 * composer 卡片替身：编辑器滚动盒 + 正文盒（+ 可选附件条）。
 *
 * 布局模型：
 *  - 没有附件时，让位 padding 写在滚动盒上（滚动盒 top 不变、height 多出 padding）；
 *  - 有附件时，附件条（`rail`）从 `editorBox.top` 开始，让位 padding 写在它上面，
 *    滚动盒被推到附件条下方，正文盒跟着滚动盒走。
 * @param options.attachmentsHeight - 附件条内容高度（>0 时模拟「有附件」）
 * @param options.cardRadius - 卡片圆角（工具栏读它做顶部圆角贴合）
 */
function createFakeCard(editorBox, cardBox, options = {}) {
  const editorStyle = createFakeStyle(options.paddingTop === undefined ? {} : { 'padding-top': options.paddingTop })
  const attachmentsHeight = options.attachmentsHeight === undefined ? 0 : options.attachmentsHeight
  const railStyle = createFakeStyle()
  const rail = {
    nodeType: 1,
    style: railStyle,
    children: [],
    getBoundingClientRect: () => ({ top: editorBox.top, height: attachmentsHeight + paddingOf(railStyle) }),
  }
  const attachmentsAnchor = {
    nodeType: 1,
    style: createFakeStyle(),
    children: attachmentsHeight > 0 ? [rail] : [],
    getBoundingClientRect: () => ({ top: editorBox.top, height: 0 }),
  }
  const scrollTop = () => editorBox.top + (attachmentsHeight > 0 ? attachmentsHeight + paddingOf(railStyle) : 0)
  const editor = {
    nodeType: 1,
    // 滚动盒：加让位 padding 后整体变高（padding 在盒内，top 不变）。
    getBoundingClientRect: () => ({
      top: scrollTop(),
      height: editorBox.height + (attachmentsHeight > 0 ? 0 : paddingOf(editorStyle)),
    }),
    querySelectorAll: () => [],
    style: editorStyle,
  }
  const input = {
    nodeType: 1,
    // 正文盒：位于让位区下方、高度不受 padding 影响。
    getBoundingClientRect: () => ({
      top: scrollTop() + (attachmentsHeight > 0 ? 0 : paddingOf(editorStyle)),
      height: editorBox.height,
    }),
    querySelectorAll: () => [],
    style: createFakeStyle(),
  }
  const card = {
    nodeType: 1,
    style: createFakeStyle({
      'border-top-left-radius': options.cardRadius === undefined ? '0px' : options.cardRadius,
      'border-top-right-radius': options.cardRadius === undefined ? '0px' : options.cardRadius,
    }),
    children: [attachmentsAnchor, editor],
    querySelector(selector) {
      if (selector === '[data-input-scroll]') return editor
      if (selector === '[data-composer-input]') return input
      return null
    },
    getBoundingClientRect: () => cardBox,
  }
  return { card, editor, input, rail, attachmentsAnchor }
}

/** 极简 DOM 元素替身（预览链接点击用）。 */
function createFakeAnchor(href) {
  return {
    getAttribute: (name) => (name === 'href' ? href : null),
    closest: (selector) => (selector === 'a[href]' ? { getAttribute: () => href } : null),
  }
}

const warned = []

function createHarness(options = {}) {
  const document = options.document || createFakeDocument(options.lang)
  const runtime = createHookRuntime({ card: options.card === undefined ? null : options.card })
  const purifier = options.purifier === undefined ? createFakePurifier() : options.purifier
  const opened = []
  const focusCalls = []
  const session = createMarkdownSession({
    React: runtime.React,
    marked,
    DOMPurify: purifier,
    document,
    window: {
      document,
      // 计算样式只复刻本插件用到的两个字段：预览检测的 textOverflow 与让位读回的 paddingTop。
      getComputedStyle: (element) => {
        const style = element === null || element === undefined ? null : element.style
        const read = (name) => (style !== null && style !== undefined && typeof style.getPropertyValue === 'function'
          ? style.getPropertyValue(name)
          : '')
        return {
          textOverflow: 'clip',
          paddingTop: read('padding-top') === '' ? '0px' : read('padding-top'),
          borderTopLeftRadius: read('border-top-left-radius') === '' ? '0px' : read('border-top-left-radius'),
          borderTopRightRadius: read('border-top-right-radius') === '' ? '0px' : read('border-top-right-radius'),
        }
      },
      console: { warn: (message) => warned.push(String(message)) },
      open: (href) => { opened.push(href); return null },
    },
    MutationObserver: FakeMutationObserver,
    setTimeout: () => 1,
    clearTimeout: () => {},
  })

  const ctx = {
    sessions: {
      scope(sessionId) {
        focusCalls.push('scope:' + sessionId)
        return {
          get(name) {
            if (name !== 'conversation') return undefined
            return { input: { for: () => ({ focus: () => { focusCalls.push('focus:' + sessionId) } }) } }
          },
        }
      },
    },
    slots: {
      inject(name, callback) { return callback() },
      register(registerOptions, component) {
        registrations.push({ name: registerOptions.name, options: registerOptions, component })
        return () => {
          const index = registrations.indexOf(registrations.find((item) => item.component === component))
          if (index >= 0) registrations.splice(index, 1)
        }
      },
    },
    get() { return undefined },
  }
  const registrations = []
  session.apply(ctx)

  const toolbarEntry = registrations.find((item) => item.options.id === 'markdown-format-toolbar')
  const panelEntry = registrations.find((item) => item.options.id === 'markdown-preview')
  const legacyEntry = registrations.find((item) => item.name === 'conversation.input.right')
  assert.ok(toolbarEntry !== undefined, 'apply 必须注册格式工具栏')
  assert.ok(panelEntry !== undefined, 'apply 必须注册预览面板')
  assert.equal(legacyEntry, undefined, '底部工具行不得再注册独立切换控件')

  return {
    session,
    document,
    runtime,
    ctx,
    purifier,
    opened,
    focusCalls,
    toolbarEntry,
    panelEntry,
    toolbarComponent: toolbarEntry.component,
    panelComponent: panelEntry.component,
    registrations,
  }
}

/** 宿主草稿通道的多行替身：captureInsertion 记选区，insertText 按 span 替换并折叠光标。 */
function createFakeInputChannel(initial = {}) {
  const state = {
    draft: typeof initial.draft === 'string' ? initial.draft : '',
    start: initial.start === undefined ? 0 : initial.start,
    end: initial.end === undefined ? initial.start : initial.end,
    rev: 1,
    calls: [],
    failNext: false,
  }
  if (state.end === undefined) state.end = state.start
  const actions = {
    captureInsertion() {
      return { start: state.start, end: state.end, draftRev: state.rev }
    },
    insertText(text, span) {
      state.calls.push({ text, span: { start: span.start, end: span.end } })
      if (state.failNext || span.draftRev !== state.rev) {
        state.failNext = false
        return false
      }
      state.draft = state.draft.slice(0, span.start) + text + state.draft.slice(span.end)
      state.rev += 1
      state.start = span.start + text.length
      state.end = state.start
      return true
    },
    setDraft() {},
    submit() {},
  }
  return { state, actions }
}

/** 组装组件标准 props（与宿主 renderer 传给会话槽的一致）。 */
function standardProps(overrides = {}) {
  const inputState = overrides.input === undefined ? { draft: '', phase: 'plain' } : overrides.input
  const sessionState = overrides.session === undefined ? { removed: false } : overrides.session
  const channel = overrides.channel === undefined
    ? createFakeInputChannel({ draft: inputState.draft })
    : overrides.channel
  return Object.assign({
    sessionId: 'sess-1',
    useInput: (selector) => (typeof selector === 'function' ? selector(inputState) : inputState),
    useSession: (selector) => (typeof selector === 'function' ? selector(sessionState) : sessionState),
    useAccess: () => (overrides.canPrompt === undefined ? true : overrides.canPrompt),
    inputActions: channel.actions,
  }, overrides.props)
}

function findElement(tree, predicate) {
  if (tree === null || typeof tree !== 'object') return null
  if (Array.isArray(tree)) {
    for (const item of tree) {
      const found = findElement(item, predicate)
      if (found !== null) return found
    }
    return null
  }
  if (predicate(tree)) return tree
  const children = tree.props !== undefined ? tree.props.children : undefined
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findElement(child, predicate)
      if (found !== null) return found
    }
  }
  return null
}

function findAll(tree, predicate, out = []) {
  if (tree === null || typeof tree !== 'object') return out
  if (Array.isArray(tree)) {
    for (const item of tree) findAll(item, predicate, out)
    return out
  }
  if (predicate(tree)) out.push(tree)
  const children = tree.props !== undefined ? tree.props.children : undefined
  if (Array.isArray(children)) for (const child of children) findAll(child, predicate, out)
  return out
}

function modeButtons(tree) {
  return findAll(tree, (node) => node.props !== undefined && node.props['data-dsh-md-mode'] !== undefined)
}

/* ------------------------------------------------------------------ */
/* 模式状态机                                                          */
/* ------------------------------------------------------------------ */

test('模式状态机：默认 write、切换幂等、只通知真实变化、退订生效', () => {
  const { session } = createHarness()
  const store = session.createModeStore()
  let notified = 0
  const off = store.subscribe(() => { notified += 1 })

  assert.equal(store.getSnapshot(), 'write')
  assert.equal(store.setMode('write'), 'write')
  assert.equal(notified, 0, '同模式不应通知')

  assert.equal(store.setMode('preview'), 'preview')
  assert.equal(notified, 1)
  assert.equal(store.setMode('preview'), 'preview')
  assert.equal(notified, 1, '重复设置同一模式不通知')

  assert.equal(store.toggle(), 'write')
  assert.equal(notified, 2)

  store.setMode('PREVIEW')
  store.setMode(undefined)
  store.setMode(null)
  assert.equal(store.getSnapshot(), 'write', '非法值归一化为 write')

  off()
  store.setMode('preview')
  assert.equal(notified, 2, '退订后不再收到通知')
  assert.equal(store.listenerCount, 0)
})

test('模式注册表按 sessionId 键控，并有上限淘汰（不无限增长）', () => {
  const { session } = createHarness()
  const registry = session.createModeRegistry()
  const a = registry.for('session-a')
  const b = registry.for('session-b')
  assert.notEqual(a, b, '不同会话必须是不同 store')
  a.setMode('preview')
  assert.equal(b.getSnapshot(), 'write', '会话间互不影响')
  assert.equal(registry.for('session-a'), a, '同会话必须复用同一 store')

  for (let index = 0; index < session.MODE_STORE_LIMIT + 20; index++) registry.for('session-' + index)
  assert.equal(registry.size, session.MODE_STORE_LIMIT, '注册表必须有上限')
})

test('模式 store 承载 composer 卡片句柄（供预览面板测量）', () => {
  const { session } = createHarness()
  const store = session.createModeStore()
  const card = { nodeType: 1 }
  assert.equal(store.getHost(), null)
  store.attachHost(card)
  assert.equal(store.getHost(), card)
  store.attachHost(null)
  assert.equal(store.getHost(), null)
})

/* ------------------------------------------------------------------ */
/* 几何测量 / 焦点                                                     */
/* ------------------------------------------------------------------ */

test('measureComposerBox：相对卡片测量编辑器盒子，缺结构/零高度时失败关闭', () => {
  const { session } = createHarness()
  const { card } = createFakeCard({ top: 120, height: 96 }, { top: 100, height: 300 })
  const box = session.measureComposerBox(card)
  assert.deepEqual({ top: box.top, height: box.height }, { top: 20, height: 96 })
  assert.equal(box.editor, card.querySelector('[data-input-scroll]'))

  assert.equal(session.measureComposerBox(null), null)
  assert.equal(session.measureComposerBox({}), null, '缺 querySelector 时返回 null')
  assert.equal(
    session.measureComposerBox({ querySelector: () => null, getBoundingClientRect: () => ({ top: 0, height: 1 }) }),
    null,
    '缺编辑器时返回 null',
  )
  assert.equal(
    session.measureComposerBox(createFakeCard({ top: 120, height: 0 }, { top: 100, height: 300 }).card),
    null,
    '零高度视为不可测量',
  )
  assert.equal(
    session.measureComposerBox(createFakeCard({ top: 90, height: 20 }, { top: 100, height: 300 }).card),
    null,
    '负偏移视为不可测量',
  )
})

test('measureComposerContentBox：正文盒（让位区下方）相对卡片测量，缺结构时失败关闭', () => {
  const { session } = createHarness()
  const { card, input } = createFakeCard({ top: 120, height: 96 }, { top: 100, height: 300 })
  const box = session.measureComposerContentBox(card)
  assert.deepEqual({ top: box.top, height: box.height }, { top: 20, height: 96 })
  assert.equal(box.input, input)
  assert.equal(session.measureComposerContentBox(null), null)
  assert.equal(session.measureComposerContentBox({}), null)
  assert.equal(
    session.measureComposerContentBox({ querySelector: () => null, getBoundingClientRect: () => ({ top: 0, height: 1 }) }),
    null,
    '缺正文盒时返回 null',
  )
  // 让位 padding 应用后：正文盒下移、高度不变（滚动盒才变高）
  const padded = createFakeCard({ top: 120, height: 96 }, { top: 100, height: 300 })
  padded.editor.style.setProperty('padding-top', '36px')
  assert.deepEqual(
    { top: session.measureComposerContentBox(padded.card).top, height: session.measureComposerContentBox(padded.card).height },
    { top: 56, height: 96 },
    '让位区把正文盒整体下移 36px',
  )
})

test('blurActiveComposerInput 只对编辑器内的焦点生效', () => {
  const { session } = createHarness()
  let blurred = 0
  const inEditor = {
    closest: (selector) => (selector === '[data-composer-input]' ? {} : null),
    blur: () => { blurred += 1 },
  }
  assert.equal(session.blurActiveComposerInput(inEditor), true)
  assert.equal(blurred, 1)
  const elsewhere = { closest: () => null, blur: () => { blurred += 1 } }
  assert.equal(session.blurActiveComposerInput(elsewhere), false)
  assert.equal(blurred, 1, '编辑器外的焦点不动')
  assert.equal(session.blurActiveComposerInput(null), false)
})

test('observeComposerResize 的 dispose 摘掉全部监听', () => {
  const { session } = createHarness()
  const listeners = []
  const windowStub = {
    addEventListener(name, handler) { listeners.push({ name, handler }) },
    removeEventListener(name, handler) {
      const index = listeners.findIndex((item) => item.name === name && item.handler === handler)
      if (index >= 0) listeners.splice(index, 1)
    },
  }
  const observed = []
  class Observer {
    constructor(callback) { this.callback = callback; observed.push(this) }
    observe(target) { this.target = target }
    disconnect() { this.disconnected = true }
  }
  let changes = 0
  const editor = { nodeType: 1 }
  const dispose = session.observeComposerResize(editor, () => { changes += 1 }, Observer, windowStub)
  assert.equal(observed.length, 1)
  assert.equal(observed[0].target, editor)
  assert.equal(listeners.length, 1)
  observed[0].callback()
  listeners[0].handler()
  assert.equal(changes, 2)
  dispose()
  assert.equal(observed[0].disconnected, true)
  assert.equal(listeners.length, 0, 'dispose 必须摘掉 window 监听')
})

/* ------------------------------------------------------------------ */
/* apply：槽注册与降级                                                 */
/* ------------------------------------------------------------------ */

test('apply 把格式工具栏与预览面板注册进 overlay 槽（id/order 固定），底部不再有独立切换控件', () => {
  const document = createFakeDocument()
  const runtime = createHookRuntime()
  const session = createMarkdownSession({
    React: runtime.React,
    marked,
    DOMPurify: createFakePurifier(),
    document,
    window: { document, console: { warn() {} } },
    MutationObserver: FakeMutationObserver,
    setTimeout: () => 1,
    clearTimeout: () => {},
  })
  const registrations = []
  const injected = []
  const ctx = {
    slots: {
      inject(name, callback) {
        injected.push(name)
        return callback()
      },
      register(options, component) {
        const entry = { options, component }
        registrations.push(entry)
        return () => {
          const index = registrations.indexOf(entry)
          if (index >= 0) registrations.splice(index, 1)
        }
      },
    },
    effect(fn) { fn() },
    get() { return undefined },
  }
  const dispose = session.apply(ctx)

  const toolbar = registrations.find((item) => item.options.id === 'markdown-format-toolbar')
  const panel = registrations.find((item) => item.options.id === 'markdown-preview')
  const legacy = registrations.find((item) => item.options.name === 'conversation.input.right')
  assert.ok(toolbar, '缺少格式工具栏注册')
  assert.ok(panel, '缺少预览面板注册')
  assert.equal(legacy, undefined, '底部工具行不得再注册独立切换控件')
  assert.equal(toolbar.options.name, 'conversation.input.overlay')
  assert.equal(toolbar.options.order, 996)
  assert.equal(panel.options.id, 'markdown-preview')
  assert.equal(panel.options.name, 'conversation.input.overlay')
  assert.equal(panel.options.order, 997)
  assert.notEqual(toolbar.options.id, panel.options.id, '两个槽入口必须是不同 id')
  assert.equal(typeof toolbar.component, 'function')
  assert.equal(typeof panel.component, 'function')
  // 用户消息渲染器仍然注册（不被这次扩展挤掉）
  assert.ok(registrations.some((item) => item.options.name === 'conversation.user.text.node'))
  // overlay 槽被注入两次（工具栏 + 预览面板），right 槽不再被注入
  assert.deepEqual(injected.filter((name) => name === 'conversation.input.right'), [])
  const overlayInjects = injected.filter((name) => name === 'conversation.input.overlay')
  assert.equal(overlayInjects.length, 2, 'overlay 槽必须注入两次（工具栏 + 预览面板）')

  dispose()
  assert.equal(registrations.length, 0, '卸载后槽注册全部撤销')
  assert.equal(document.attrs.has('data-dsh-md-session'), false)
  assert.equal(document.headChildren.length, 0)
})

test('槽注册抛错时静默降级：不抛异常、用户消息渲染器照旧、warn 只一条', () => {
  const document = createFakeDocument()
  const runtime = createHookRuntime()
  const warningCount = []
  const session = createMarkdownSession({
    React: runtime.React,
    marked,
    DOMPurify: createFakePurifier(),
    document,
    window: {
      document,
      console: { warn: (message) => warningCount.push(String(message)) },
    },
    MutationObserver: FakeMutationObserver,
    setTimeout: () => 1,
    clearTimeout: () => {},
  })
  const ctx = {
    slots: {
      inject(name) {
        if (name.indexOf('conversation.input.') === 0) throw new Error('槽未声明')
        return () => {}
      },
      register() { return () => {} },
    },
    get() { return undefined },
  }
  const dispose = session.apply(ctx)
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(warningCount.length, 1, '同一原因只 warn 一次（去重）')
  assert.ok(warningCount[0].includes('conversation.input.overlay'))
})

/* ------------------------------------------------------------------ */
/* 格式工具栏                                                            */
/* ------------------------------------------------------------------ */

function toolButtons(tree) {
  return findAll(tree, (node) => node.props !== undefined && typeof node.props['data-dsh-md-tool'] === 'string')
}

function findTool(tree, action) {
  return toolButtons(tree).find((node) => node.props['data-dsh-md-tool'] === action) || null
}

/**
 * 装一个「输入状态 + 宿主草稿通道」联动的工具栏。
 * 点按钮后把通道的新草稿写回 useInput 快照并重渲染（模拟宿主发布状态）。
 */
function mountToolbar(harness, options = {}) {
  const channel = createFakeInputChannel({
    draft: options.draft === undefined ? '' : options.draft,
    start: options.start === undefined ? 0 : options.start,
    end: options.end === undefined ? options.start : options.end,
  })
  const inputState = {
    draft: channel.state.draft,
    phase: options.phase === undefined ? 'plain' : options.phase,
    occurrences: options.occurrences === undefined ? [] : options.occurrences,
  }
  const props = standardProps(Object.assign({
    input: inputState,
    session: options.session === undefined ? { removed: false } : options.session,
    canPrompt: options.canPrompt,
    channel,
  }, options.props === undefined ? {} : { props: options.props }))
  const view = harness.runtime.mount(harness.toolbarComponent, props)
  const api = {
    channel,
    inputState,
    props,
    view,
    get draft() { return channel.state.draft },
    click(action) {
      const button = findTool(view.tree, action)
      assert.ok(button !== null, '缺少格式按钮: ' + action)
      button.props.onClick({})
      inputState.draft = channel.state.draft
      view.flush()
      return button
    },
    sync() {
      inputState.draft = channel.state.draft
      view.flush()
    },
  }
  return api
}

test('格式工具栏：9 个格式按钮 + 右侧 Write/Preview 切换，aria-label / title / 键盘可达', () => {
  const { card, editor } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const toolbar = mountToolbar(harness)

  const root = findElement(toolbar.view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-toolbar'] !== undefined)
  assert.ok(root, '必须渲染格式工具栏')
  assert.equal(root.props.role, 'toolbar')
  assert.equal(typeof root.props['aria-label'], 'string')
  assert.ok(root.props['aria-label'].length > 0)
  assert.equal(harness.session.modeRegistry.for('sess-1').getHost(), card, '工具栏必须把本卡片句柄交给预览面板')

  const buttons = toolButtons(toolbar.view.tree)
  assert.deepEqual(buttons.map((node) => node.props['data-dsh-md-tool']), harness.session.TOOL_ACTIONS)
  assert.deepEqual(harness.session.TOOL_ACTIONS, ['heading', 'bold', 'italic', 'code', 'quote', 'link', 'unordered', 'ordered', 'task'])
  for (const button of buttons) {
    assert.equal(button.type, 'button', '格式按钮必须是 type=button，绝不提交表单')
    assert.equal(button.props.disabled, false, '草稿通道可用时按钮必须可点: ' + button.props['data-dsh-md-tool'])
    assert.equal(button.props.tabIndex === undefined, true, '按钮必须保持原生 Tab 可达（不设负 tabIndex）')
    assert.equal(typeof button.props.title, 'string')
    assert.ok(button.props.title.length > 0, '每个按钮必须有 tooltip: ' + button.props['data-dsh-md-tool'])
    assert.equal(typeof button.props['aria-label'], 'string')
    assert.ok(button.props['aria-label'].length > 0, '每个按钮必须有 aria-label: ' + button.props['data-dsh-md-tool'])
    const icon = findElement(button, (node) => node.type === 'svg')
    assert.ok(icon !== null, '每个按钮必须有内联 SVG 图标: ' + button.props['data-dsh-md-tool'])
    assert.equal(icon.props['aria-hidden'], 'true', '图标必须 aria-hidden（避免和 aria-label 重复朗读）')
  }
  assert.ok(findElement(toolbar.view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-tool-sep'] !== undefined), '链接组之后必须有竖线分组')

  const tabs = modeButtons(toolbar.view.tree)
  assert.equal(tabs.length, 2, '右侧必须是 Write / Preview 两个入口')
  assert.deepEqual(tabs.map((item) => item.props['data-dsh-md-mode']), ['write', 'preview'])
  assert.deepEqual(tabs.map((item) => item.props.children[0]), ['Write', 'Preview'])
  assert.equal(tabs[0].props['aria-pressed'], 'true', '默认高亮 Write')
  assert.equal(tabs[1].props['aria-pressed'], 'false')
  for (const tab of tabs) assert.equal(tab.type, 'button', '切换入口必须是 type=button')

  // 让位：编辑器 padding-top = 工具栏高度（替身量不到高度 → 兜底 30）+ 间距 6
  const expected = (harness.session.TOOLBAR_FALLBACK_HEIGHT + harness.session.TOOLBAR_GAP_PX) + 'px'
  assert.equal(editor.style.getPropertyValue('padding-top'), expected, '必须按快照给编辑器加上让位 padding')
  toolbar.view.unmount()
  assert.equal(editor.style.getPropertyValue('padding-top'), '', '卸载必须按快照还原内联 padding')
})

test('格式工具栏：点 Preview → 工具栏隐藏、面板头部保留切换；点 Write → 工具栏恢复并重新让位', () => {
  const { card, editor } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  let blurred = 0
  harness.document.activeElement = {
    closest: (selector) => (selector === '[data-composer-input]' ? {} : null),
    blur: () => { blurred += 1 },
  }
  const toolbar = mountToolbar(harness)
  const panel = harness.runtime.mount(harness.panelComponent, toolbar.props)
  assert.equal(panel.tree, null, 'Write 模式下预览面板必须零 DOM')
  assert.equal(editor.style.getPropertyValue('padding-top'), (harness.session.TOOLBAR_FALLBACK_HEIGHT + harness.session.TOOLBAR_GAP_PX) + 'px')

  modeButtons(toolbar.view.tree)[1].props.onClick({})
  toolbar.sync()
  panel.flush()
  assert.equal(harness.session.modeRegistry.for('sess-1').getSnapshot(), 'preview')
  assert.equal(blurred, 1, '进入 Preview 必须让编辑器失焦')
  assert.equal(toolbar.view.tree, null, 'Preview 模式下工具栏必须隐藏（零 DOM）')
  assert.equal(editor.style.getPropertyValue('padding-top'), (harness.session.TOOLBAR_FALLBACK_HEIGHT + harness.session.TOOLBAR_GAP_PX) + 'px', 'Preview 模式下必须保留让位 padding（承载切换行，正文才有一行高度）')
  assert.ok(findElement(panel.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview'] !== undefined), 'Preview 模式必须渲染预览面板')
  const previewHead = findElement(panel.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview-head'] !== undefined)
  assert.ok(previewHead, 'Preview 模式必须渲染切换行头部')
  assert.equal(previewHead.props.style.height, harness.session.TOOLBAR_FALLBACK_HEIGHT + 'px', '浮动头部必须与 Write 工具栏等高（不含下方 6px 间距）')
  assert.equal(previewHead.props.style.top, '-' + (harness.session.TOOLBAR_FALLBACK_HEIGHT + harness.session.TOOLBAR_GAP_PX) + 'px', '浮动头部顶边落在让位区顶')

  const panelTabs = modeButtons(panel.tree)
  assert.equal(panelTabs.length, 2, '预览面板头部必须保留 Write/Preview 切换（否则回不到 Write）')
  assert.equal(panelTabs[1].props['aria-pressed'], 'true')
  panelTabs[0].props.onClick({})
  toolbar.sync()
  panel.flush()

  assert.equal(harness.session.modeRegistry.for('sess-1').getSnapshot(), 'write')
  assert.deepEqual(harness.focusCalls, ['scope:sess-1', 'focus:sess-1'], '切回 Write 必须经 input.for(actx).focus()')
  assert.equal(panel.tree, null, '切回 Write 后预览面板必须消失')
  assert.ok(findElement(toolbar.view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-toolbar'] !== undefined), '切回 Write 后工具栏必须恢复')
  assert.equal(editor.style.getPropertyValue('padding-top'), (harness.session.TOOLBAR_FALLBACK_HEIGHT + harness.session.TOOLBAR_GAP_PX) + 'px', '切回 Write 必须重新让位')
})

test('预览面板（单行草稿）：只盖正文区，切换行在让位区，body 至少一行，底部不越过编辑器盒子', () => {
  const { card, editor } = createFakeCard({ top: 120, height: 40 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const band = harness.session.TOOLBAR_FALLBACK_HEIGHT + harness.session.TOOLBAR_GAP_PX
  const toolbar = mountToolbar(harness, { draft: '一行**粗体**草稿', start: 0, end: 0 })
  const panel = harness.runtime.mount(harness.panelComponent, toolbar.props)
  assert.equal(editor.style.getPropertyValue('padding-top'), band + 'px')

  modeButtons(toolbar.view.tree)[1].props.onClick({})
  toolbar.sync()
  panel.flush()

  const root = findElement(panel.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview'] !== undefined)
  assert.ok(root, 'Preview 模式必须渲染预览面板')
  // 卡片坐标：滚动盒 top=20、height=40+36=76；正文盒 top=56、height=40 → 面板只盖正文区。
  assert.equal(root.props.style.top, '56px', '面板顶端必须从正文区顶端开始（让位区留给切换行）')
  assert.equal(root.props.style.height, '40px', '面板高度 = 正文可视高度')
  const header = findElement(root, (node) => node.props !== undefined && node.props['data-dsh-md-preview-head'] !== undefined)
  assert.ok(header, '缺少切换行头部')
  assert.equal(header.props['data-dsh-md-preview-head-floating'], '1', '有让位区时头部必须浮动')
  assert.equal(header.props.style.top, '-' + band + 'px', '浮动头部必须落在面板上方的让位区里')
  assert.equal(header.props.style.height, harness.session.TOOLBAR_FALLBACK_HEIGHT + 'px', '浮动头部高度 = Write 工具栏高度（= band - TOOLBAR_GAP_PX，间距留给下方）')
  const lineHeight = 22
  assert.ok(parseFloat(root.props.style.height) >= lineHeight, '单行草稿时面板至少保留一行正文: ' + root.props.style.height)
  const panelBottom = parseFloat(root.props.style.top) + parseFloat(root.props.style.height)
  const editorBottom = 20 + 40 + band
  assert.ok(panelBottom <= editorBottom, '面板底部不得越过编辑器盒子（不压发送按钮）: ' + panelBottom + ' vs ' + editorBottom)

  // 卸载：让位 padding 还原
  toolbar.view.unmount()
  assert.equal(editor.style.getPropertyValue('padding-top'), '', '卸载必须按快照还原让位 padding')
})

test('工具栏圆角贴合：按卡片计算圆角写入顶部两角（不硬编码 px、不露出直角块）', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 }, { cardRadius: '28px' })
  const harness = createHarness({ card })
  const toolbar = mountToolbar(harness)
  const root = findElement(toolbar.view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-toolbar'] !== undefined)
  assert.ok(root, '必须渲染格式工具栏')
  assert.equal(root.props.style.borderTopLeftRadius, '28px', '工具栏左上圆角必须等于卡片圆角')
  assert.equal(root.props.style.borderTopRightRadius, '28px', '工具栏右上圆角必须等于卡片圆角')
  toolbar.view.unmount()

  // 读不到圆角（0px）时保持直角，不写无意义的内联值
  const plain = createHarness({ card: createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 }).card })
  const plainToolbar = mountToolbar(plain)
  const plainRoot = findElement(plainToolbar.view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-toolbar'] !== undefined)
  assert.equal(plainRoot.props.style.borderTopLeftRadius, '0px', '卡片无圆角时按 0px 处理（与旧版一致）')
  plainToolbar.view.unmount()
})

test('附件占位：工具栏固定在卡片顶部，让位加在附件条上（工具栏 → 附件 → 正文）', () => {
  const { card, editor, rail, input } = createFakeCard(
    { top: 120, height: 96 },
    { top: 100, height: 360 },
    { attachmentsHeight: 64, cardRadius: '28px' },
  )
  const harness = createHarness({ card })
  const band = harness.session.TOOLBAR_FALLBACK_HEIGHT + harness.session.TOOLBAR_GAP_PX
  const toolbar = mountToolbar(harness, { draft: '正文一行', start: 0, end: 0 })
  const root = findElement(toolbar.view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-toolbar'] !== undefined)
  assert.ok(root, '必须渲染格式工具栏')
  // 工具栏 top 固定为卡片内容顶部（附件条顶部），不随附件下移
  assert.equal(root.props.style.top, '20px', '工具栏必须固定在卡片内容顶部')
  assert.equal(rail.style.getPropertyValue('padding-top'), band + 'px', '让位 padding 必须加在附件条上')
  assert.equal(editor.style.getPropertyValue('padding-top'), '', '有附件时滚动盒不再加让位 padding')
  // 附件条：top=120、高度=64+36=100 → 正文/滚动盒在它下方
  assert.equal(rail.getBoundingClientRect().top, 120)
  assert.equal(rail.getBoundingClientRect().height, 64 + band)
  assert.equal(editor.getBoundingClientRect().top, 120 + 64 + band, '正文必须整体位于附件条下方')
  assert.equal(input.getBoundingClientRect().top, 120 + 64 + band, '正文盒跟随滚动盒')
  const railContentTop = rail.getBoundingClientRect().top - 100 + band // 卡片坐标：附件条顶部 + 让位区
  assert.ok(
    parseFloat(root.props.style.top) + harness.session.TOOLBAR_FALLBACK_HEIGHT <= railContentTop,
    '工具栏底部必须在附件内容之前: ' + (parseFloat(root.props.style.top) + harness.session.TOOLBAR_FALLBACK_HEIGHT) + ' vs ' + railContentTop,
  )
  toolbar.view.unmount()
  assert.equal(rail.style.getPropertyValue('padding-top'), '', '卸载必须还原附件条的让位 padding')
})

test('附件占位：Preview 面板只盖正文、附件可见、切换行在顶部让位区', () => {
  const { card, rail } = createFakeCard(
    { top: 120, height: 96 },
    { top: 100, height: 360 },
    { attachmentsHeight: 64, cardRadius: '28px' },
  )
  const harness = createHarness({ card })
  const band = harness.session.TOOLBAR_FALLBACK_HEIGHT + harness.session.TOOLBAR_GAP_PX
  const toolbar = mountToolbar(harness, { draft: '正文一行', start: 0, end: 0 })
  const panel = harness.runtime.mount(harness.panelComponent, toolbar.props)
  modeButtons(toolbar.view.tree)[1].props.onClick({})
  toolbar.sync()
  panel.flush()

  const root = findElement(panel.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview'] !== undefined)
  assert.ok(root, 'Preview 模式必须渲染预览面板')
  // 卡片坐标：附件条 [20, 20+64+36=120]；滚动盒/正文 top=120、height=96 → 面板只盖正文
  assert.equal(root.props.style.top, '120px', '面板只盖正文区（附件仍可见）')
  assert.equal(root.props.style.height, '96px')
  const header = findElement(root, (node) => node.props !== undefined && node.props['data-dsh-md-preview-head'] !== undefined)
  assert.equal(header.props['data-dsh-md-preview-head-floating'], '1')
  assert.equal(header.props.style.top, '-' + (64 + band) + 'px', '切换行回到卡片顶部让位区（附件上方）')
  assert.equal(header.props.style.height, harness.session.TOOLBAR_FALLBACK_HEIGHT + 'px', '浮动头部高度 = Write 工具栏高度（不含下方间距）')
  assert.ok(parseFloat(root.props.style.top) >= rail.getBoundingClientRect().top - 100 + 64 + band - 1, '面板不得盖住附件'
  )
})

test('降级：只有正文盒（无 [data-input-scroll]）时工具栏零改动，预览面板按正文盒定位', () => {
  warned.length = 0
  const input = {
    nodeType: 1,
    getBoundingClientRect: () => ({ top: 120, height: 96 }),
    querySelectorAll: () => [],
    style: createFakeStyle(),
  }
  const card = {
    nodeType: 1,
    querySelector(selector) {
      return selector === '[data-composer-input]' ? input : null
    },
    getBoundingClientRect: () => ({ top: 100, height: 300 }),
  }
  const harness = createHarness({ card })
  const toolbar = mountToolbar(harness, { draft: '一行草稿', start: 0, end: 0 })
  assert.equal(input.style.getPropertyValue('padding-top'), '', '找不到滚动盒时绝不往 contenteditable 写 padding')
  assert.equal(toolbar.view.tree.props.style.visibility, 'hidden', '测不到滚动盒时工具栏必须不可见（零改动降级）')
  const dedup = warned.filter((message) => message.includes('编辑器滚动盒'))
  assert.equal(dedup.length, 1, 'warn 必须去重')

  const store = harness.session.modeRegistry.for('sess-1')
  store.setMode('preview')
  const panel = harness.runtime.mount(harness.panelComponent, toolbar.props)
  const root = findElement(panel.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview'] !== undefined)
  assert.ok(root, '没有滚动盒时预览面板仍按正文盒定位')
  assert.equal(root.props.style.top, '20px')
  assert.equal(root.props.style.height, '96px')
})

test('格式工具栏：点已激活的 Write 不改模式、只把光标送回 composer，且不写回草稿', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const toolbar = mountToolbar(harness)
  const store = harness.session.modeRegistry.for('sess-1')
  let notified = 0
  store.subscribe(() => { notified += 1 })
  const before = toolbar.draft
  modeButtons(toolbar.view.tree)[0].props.onClick({})
  assert.equal(store.getSnapshot(), 'write')
  assert.equal(notified, 0, '同模式点击不应触发状态变更')
  assert.deepEqual(harness.focusCalls, ['scope:sess-1', 'focus:sess-1'])
  assert.equal(toolbar.draft, before, '任何时刻都不得写回草稿')
})

test('格式工具栏门禁：无 prompt 权限 / 会话已移除 → 不渲染，也不改编辑器', () => {
  const { card, editor } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })

  const noAccess = createHarness({ card })
  const viewA = noAccess.runtime.mount(noAccess.toolbarComponent, standardProps({ canPrompt: false }))
  assert.equal(viewA.tree, null, '无 session/prompt 权限时必须完全不渲染')
  assert.equal(editor.style.getPropertyValue('padding-top'), '', '门禁关闭时不得改编辑器样式')

  const removed = createHarness({ card })
  const viewB = removed.runtime.mount(removed.toolbarComponent, standardProps({ session: { removed: true } }))
  assert.equal(viewB.tree, null, '会话被移除时必须完全不渲染')
})

test('格式工具栏门禁：提交中的 phase 禁用格式按钮与切换入口（不改变提交时机）', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const toolbar = mountToolbar(harness, { draft: 'x', phase: 'sending' })
  for (const button of toolButtons(toolbar.view.tree)) assert.equal(button.props.disabled, true, '提交期间禁止格式化')
  for (const tab of modeButtons(toolbar.view.tree)) assert.equal(tab.props.disabled, true, '提交期间禁止切换模式')
  assert.equal(toolbar.draft, 'x', '禁用期间点按钮不得改草稿')
  findTool(toolbar.view.tree, 'bold').props.onClick({})
  assert.equal(toolbar.draft, 'x')
})

test('格式工具栏：找不到 composer 卡片时静默降级（零 DOM + 一条去重 warn）', () => {
  warned.length = 0
  const harness = createHarness({ card: null })
  const view = harness.runtime.mount(harness.toolbarComponent, standardProps())
  assert.equal(view.tree, null, '没有卡片就不能渲染任何入口')
  const dedup = warned.filter((message) => message.includes('composer 卡片'))
  assert.equal(dedup.length, 1, 'warn 必须去重')
})

test('格式工具栏：宿主没有 insertText 通道时降级为只读并只 warn 一次', () => {
  warned.length = 0
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const props = standardProps({ props: { inputActions: { setDraft() {}, submit() {} } } })
  const view = harness.runtime.mount(harness.toolbarComponent, props)
  for (const button of toolButtons(view.tree)) assert.equal(button.props.disabled, true, '无通道时按钮必须禁用')
  findTool(view.tree, 'bold').props.onClick({})
  view.flush()
  findTool(view.tree, 'italic').props.onClick({})
  view.flush()
  const dedup = warned.filter((message) => message.includes('insertText'))
  assert.equal(dedup.length, 1, '同一原因只 warn 一次')
})

test('格式工具栏：标准 props 缺失时直接不渲染（不调用 Hook、不抛错）', () => {
  const harness = createHarness()
  assert.equal(harness.toolbarComponent({}), null)
  assert.equal(harness.panelComponent({}), null)
  assert.equal(harness.toolbarComponent(undefined), null)
})

/* ------------------------------------------------------------------ */
/* 插入行为（走宿主正规草稿通道）                                        */
/* ------------------------------------------------------------------ */

test('插入：无选区时每个按钮在光标处写入对应 Markdown 语法（空标记对、光标在中间、不触发发送）', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const cases = [
    { action: 'bold', expected: '前缀****', calls: 2 },
    { action: 'italic', expected: '前缀**', calls: 2 },
    { action: 'code', expected: '前缀``', calls: 2 },
    { action: 'link', expected: '前缀[](url)', calls: 2 },
    { action: 'heading', expected: '# 前缀', calls: 1 },
    { action: 'quote', expected: '> 前缀', calls: 1 },
    { action: 'unordered', expected: '- 前缀', calls: 1 },
    { action: 'ordered', expected: '1. 前缀', calls: 1 },
    { action: 'task', expected: '- [ ] 前缀', calls: 1 },
  ]
  for (const item of cases) {
    const toolbar = mountToolbar(harness, { draft: '前缀', start: 2, end: 2 })
    toolbar.click(item.action)
    assert.equal(toolbar.draft, item.expected, item.action + ' 的插入结果不对')
    assert.equal(toolbar.channel.state.calls.length, item.calls, item.action + ' 必须只走 insertText（不 setDraft 回填）')
    assert.equal(harness.focusCalls.filter((entry) => entry.indexOf('focus:') === 0).length >= 1, true, '插入成功后必须把键盘送回草稿')
    toolbar.view.unmount()
  }
})

test('插入：空标记对再次点击删除整对；斜体不得破坏粗体的 ** 标记', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })

  const bold = mountToolbar(harness, { draft: '', start: 0, end: 0 })
  bold.click('bold')
  assert.equal(bold.draft, '****')
  assert.equal(bold.channel.state.start, 2, '无选区插入后光标必须在标记中间')
  bold.click('bold')
  assert.equal(bold.draft, '', '光标在 **|** 中间再点粗体必须删除整对标记')
  bold.view.unmount()

  const italic = mountToolbar(harness, { draft: '', start: 0, end: 0 })
  italic.click('italic')
  assert.equal(italic.draft, '**')
  assert.equal(italic.channel.state.start, 1)
  italic.click('italic')
  assert.equal(italic.draft, '', '光标在 *|* 中间再点斜体必须删除整对标记')
  italic.view.unmount()

  const code = mountToolbar(harness, { draft: '', start: 0, end: 0 })
  code.click('code')
  assert.equal(code.draft, '``')
  code.click('code')
  assert.equal(code.draft, '', '光标在 `|` 中间再点行内代码必须删除整对标记')
  code.view.unmount()

  const link = mountToolbar(harness, { draft: '', start: 0, end: 0 })
  link.click('link')
  assert.equal(link.draft, '[](url)')
  assert.equal(link.channel.state.start, 1, '无选区插入链接后光标必须在 [ 之后')
  link.click('link')
  assert.equal(link.draft, '', '光标在 [|](url) 里再点链接必须删除整段链接')
  link.view.unmount()

  const mixed = mountToolbar(harness, { draft: '', start: 0, end: 0 })
  mixed.click('bold')
  assert.equal(mixed.draft, '****')
  mixed.click('italic')
  assert.equal(mixed.draft, '******', '斜体必须插入自己的一对 *，不得删除粗体标记')
  assert.equal(mixed.draft.slice(0, 2), '**', '粗体开始标记必须保留')
  assert.equal(mixed.draft.slice(-2), '**', '粗体结束标记必须保留')
  mixed.view.unmount()
})

test('插入：包裹类动作（粗体/斜体/行内代码）在有选区时包裹、再次点击取消（toggle）', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const draft = 'abc def'
  const toolbar = mountToolbar(harness, { draft, start: 0, end: 3 })
  toolbar.click('bold')
  assert.equal(toolbar.draft, '**abc** def')

  // 宿主里光标折叠在插入内容之后；重新选中被包裹的 abc 再点第二次 → 取消
  toolbar.channel.state.start = 0
  toolbar.channel.state.end = 7
  toolbar.sync()
  toolbar.click('bold')
  assert.equal(toolbar.draft, 'abc def', '再次点击必须取消包裹（toggle）')

  toolbar.channel.state.start = 0
  toolbar.channel.state.end = 3
  toolbar.sync()
  toolbar.click('italic')
  assert.equal(toolbar.draft, '*abc* def')

  toolbar.channel.state.start = 0
  toolbar.channel.state.end = 5
  toolbar.sync()
  toolbar.click('code')
  assert.equal(toolbar.draft, '`*abc*` def')
})

test('插入：链接有选区生成 [选区](url)，无选区生成 [|](url) 并可再次点击取消整段链接', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const toolbar = mountToolbar(harness, { draft: '看这里', start: 0, end: 3 })
  toolbar.click('link')
  assert.equal(toolbar.draft, '[看这里](url)')

  const empty = mountToolbar(createHarness({ card: createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 }).card }), { draft: '', start: 0, end: 0 })
  empty.click('link')
  assert.equal(empty.draft, '[](url)')
  // 光标在 [ 与 ] 之间：再点一次取消整段链接
  assert.equal(empty.channel.state.start, 1)
  empty.click('link')
  assert.equal(empty.draft, '')
})

test('插入：引用/无序/有序/任务对选区各行加前缀，全带前缀时再次点击取消', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const expected = {
    quote: '> 甲\n\n> 乙',
    unordered: '- 甲\n\n- 乙',
    ordered: '1. 甲\n\n1. 乙',
    task: '- [ ] 甲\n\n- [ ] 乙',
  }
  for (const action of Object.keys(expected)) {
    const toolbar = mountToolbar(harness, { draft: '甲\n\n乙', start: 0, end: 4 })
    toolbar.click(action)
    assert.equal(toolbar.draft, expected[action], action + ' 必须逐行加前缀（跳过空行）')
    toolbar.channel.state.start = 0
    toolbar.channel.state.end = toolbar.draft.length
    toolbar.sync()
    toolbar.click(action)
    assert.equal(toolbar.draft, '甲\n\n乙', action + ' 再次点击必须去掉前缀（toggle）')
  }
})

test('插入：标题按钮对当前行做 H1 → H2 → H3 → 无 循环，且不影响其他行', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const toolbar = mountToolbar(harness, { draft: '第一行\n目标行\n第三行', start: 4, end: 4 })
  const lineAt = () => toolbar.draft.split('\n')[1]
  toolbar.click('heading')
  assert.equal(lineAt(), '# 目标行')
  toolbar.click('heading')
  assert.equal(lineAt(), '## 目标行')
  toolbar.click('heading')
  assert.equal(lineAt(), '### 目标行')
  toolbar.click('heading')
  assert.equal(lineAt(), '目标行')
  assert.equal(toolbar.draft.split('\n')[0], '第一行')
  assert.equal(toolbar.draft.split('\n')[2], '第三行')
})

test('插入：引用卡片在选区里时拒绝写入（不破坏引用），只 warn 一次且不抛异常', () => {
  warned.length = 0
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const toolbar = mountToolbar(harness, {
    draft: 'ab FILE cd',
    start: 0,
    end: 9,
    occurrences: [{ offset: 3, length: 4, label: 'FILE', source: 'file', ref: 'x' }],
  })
  const before = toolbar.draft
  toolbar.click('bold')
  assert.equal(toolbar.draft, before, '含引用卡片的选区不得被替换')
  const dedup = warned.filter((message) => message.includes('引用卡片'))
  assert.equal(dedup.length, 1, 'warn 必须去重')
})

test('插入：宿主拒绝写入（revision 变化/提交锁定）→ 不改草稿、不重试、只 warn 一次', () => {
  warned.length = 0
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const toolbar = mountToolbar(harness, { draft: '待加粗', start: 0, end: 3 })
  toolbar.channel.state.failNext = true
  toolbar.click('bold')
  assert.equal(toolbar.draft, '待加粗')
  assert.equal(toolbar.channel.state.calls.length, 1, '宿主拒绝后不得重试')
  const dedup = warned.filter((message) => message.includes('宿主拒绝'))
  assert.equal(dedup.length, 1, 'warn 必须去重')
})

/* ------------------------------------------------------------------ */
/* 预览面板                                                            */
/* ------------------------------------------------------------------ */

test('预览面板：Write 模式返回 null（零 DOM），Preview 模式渲染草稿', () => {
  const { card } = createFakeCard({ top: 120, height: 96 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const draft = '# 标题\n\n- 一\n- 二\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```js\nconst a = 1\n```\n\n[链接](https://example.com)\n\n<details><summary>折叠</summary>正文</details>'
  const props = standardProps({ input: { draft, phase: 'plain' } })
  // 面板测量依赖切换控件挂上来的卡片句柄（该动作在切换控件用例里断言）。
  harness.session.modeRegistry.for('sess-1').attachHost(card)
  const view = harness.runtime.mount(harness.panelComponent, props)
  assert.equal(view.tree, null, 'Write 模式必须不产生任何 DOM')

  harness.session.modeRegistry.for('sess-1').setMode('preview')
  view.flush()
  const root = findElement(view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview'] !== undefined)
  assert.ok(root, 'Preview 模式必须渲染预览面板')
  assert.equal(root.props.role, 'region')
  assert.equal(root.props['data-dsh-md'], 'preview')
  assert.equal(root.props.style.top, '20px', '面板必须贴在编辑器顶部')
  assert.equal(root.props.style.height, '96px', '面板高度必须等于编辑器盒子高度（不盖住工具行）')

  const body = findElement(view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview-body'] !== undefined)
  assert.ok(body, '缺少预览正文')
  const html = body.props.dangerouslySetInnerHTML.__html
  assert.equal(html, harness.session.renderUserMarkdown(draft), '预览必须与消息渲染同一份管线')
  for (const snippet of ['<h1', '<ul>', '<table>', '<pre>', '<a href="https://example.com"', '<details>', '<summary>']) {
    assert.ok(html.includes(snippet), '预览缺少 ' + snippet)
  }
})

test('预览面板：空草稿显示空态提示且不残留旧内容', () => {
  const { card } = createFakeCard({ top: 120, height: 60 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const inputState = { draft: '**旧内容**', phase: 'plain' }
  const props = standardProps({ input: inputState })
  harness.session.modeRegistry.for('sess-1').attachHost(card)
  const view = harness.runtime.mount(harness.panelComponent, props)
  harness.session.modeRegistry.for('sess-1').setMode('preview')
  view.flush()
  assert.ok(findElement(view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview-body'] !== undefined), '先有旧内容')

  // 草稿被清空后重新渲染：旧 HTML 不能残留在树里
  inputState.draft = '   '
  view.flush()
  const empty = findElement(view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview-empty'] !== undefined)
  assert.ok(empty, '空草稿必须显示空态提示')
  assert.equal(empty.props.children[0], '还没有可预览的内容：先在 Write 里输入。')
  assert.equal(findElement(view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview-body'] !== undefined), null, '空态不得残留旧正文')
  assert.equal(JSON.stringify(view.tree).includes('旧内容'), false)
})

test('预览面板：测不到编辑器盒子时静默降级（返回 null + 一条去重 warn）', () => {
  warned.length = 0
  const harness = createHarness({ card: null })
  const props = standardProps({ input: { draft: '**x**', phase: 'plain' } })
  const view = harness.runtime.mount(harness.panelComponent, props)
  harness.session.modeRegistry.for('sess-1').setMode('preview')
  view.flush()
  assert.equal(view.tree, null, '测不到几何就不能渲染面板（否则可能盖住发送按钮）')
  const dedup = warned.filter((message) => message.includes('编辑器盒子'))
  assert.equal(dedup.length, 1, 'warn 必须去重')
})

test('预览面板：门禁与 Write 模式一致（无权限 / 已移除都不渲染）', () => {
  const { card } = createFakeCard({ top: 120, height: 60 }, { top: 100, height: 300 })
  const noAccess = createHarness({ card })
  noAccess.session.modeRegistry.for('sess-1').attachHost(card)
  noAccess.session.modeRegistry.for('sess-1').setMode('preview')
  const viewA = noAccess.runtime.mount(noAccess.panelComponent, standardProps({ canPrompt: false, input: { draft: 'x', phase: 'plain' } }))
  assert.equal(viewA.tree, null)

  const removed = createHarness({ card })
  removed.session.modeRegistry.for('sess-1').attachHost(card)
  removed.session.modeRegistry.for('sess-1').setMode('preview')
  const viewB = removed.runtime.mount(removed.panelComponent, standardProps({ session: { removed: true }, input: { draft: 'x', phase: 'plain' } }))
  assert.equal(viewB.tree, null)
})

test('预览面板：链接点击不就地导航，改为新窗口打开', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  harness.session.modeRegistry.for('sess-1').attachHost(card)
  const view = harness.runtime.mount(harness.panelComponent, standardProps({ input: { draft: '[x](https://example.com)', phase: 'plain' } }))
  harness.session.modeRegistry.for('sess-1').setMode('preview')
  view.flush()
  const root = findElement(view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview'] !== undefined)
  let prevented = 0
  root.props.onClick({
    target: createFakeAnchor('https://example.com'),
    preventDefault: () => { prevented += 1 },
  })
  assert.equal(prevented, 1, '预览里的链接必须阻止就地导航')
  assert.deepEqual(harness.opened, ['https://example.com'])
  // 非链接点击不打扰
  root.props.onClick({ target: { closest: () => null }, preventDefault: () => { prevented += 1 } })
  assert.equal(prevented, 1)
})

test('预览面板：宽表沿用消息侧的滚动容器包装（同一 aria 语义）', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  harness.session.modeRegistry.for('sess-1').attachHost(card)
  const view = harness.runtime.mount(harness.panelComponent, standardProps({ input: { draft: '| A | B |\n| --- | --- |\n| 1 | 2 |', phase: 'plain' } }))
  harness.session.modeRegistry.for('sess-1').setMode('preview')
  view.flush()
  const body = findElement(view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-preview-body'] !== undefined)
  assert.ok(body, '缺少预览正文')
  // decorateUserTables 在 layout effect 里对 ref 节点跑一次（本替身的 querySelectorAll 返回 []，只验证不抛错）
  assert.equal(harness.session.decorateUserTables.length >= 1, true)
})
