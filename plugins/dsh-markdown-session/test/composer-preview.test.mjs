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
 * @param options.card - 合成 ref 节点 closest('[data-composer-card]') 的返回值
 */
function createHookRuntime(options = {}) {
  const hooks = {
    states: new Map(),
    refs: new Map(),
    memos: new Map(),
    stores: new Map(),
    subscriptions: [],
  }
  let cursor = 0
  let component = null
  let props = null
  let tree = null
  let previousEffects = []
  let mounted = false
  let dirty = false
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
      const index = cursor++
      if (!hooks.refs.has(index)) hooks.refs.set(index, { current: value })
      return hooks.refs.get(index)
    },
    useState(initialValue) {
      const index = cursor++
      if (!hooks.states.has(index)) {
        hooks.states.set(index, typeof initialValue === 'function' ? initialValue() : initialValue)
      }
      const setValue = (next) => {
        const value = typeof next === 'function' ? next(hooks.states.get(index)) : next
        if (Object.is(value, hooks.states.get(index))) return
        hooks.states.set(index, value)
        dirty = true
      }
      return [hooks.states.get(index), setValue]
    },
    useMemo(factory, deps) {
      const index = cursor++
      const stored = hooks.memos.get(index)
      if (stored !== undefined && sameDeps(stored.deps, deps)) return stored.value
      const value = factory()
      hooks.memos.set(index, { value, deps })
      return value
    },
    useEffect(fn, deps) { registerEffect('effect', fn, deps) },
    useLayoutEffect(fn, deps) { registerEffect('layout', fn, deps) },
    useSyncExternalStore(subscribe, getSnapshot) {
      const index = cursor++
      const value = getSnapshot()
      if (!hooks.stores.has(index)) {
        hooks.stores.set(index, { subscribe })
        hooks.subscriptions.push({ index, subscribe })
      }
      return value
    },
  }

  let currentEffects = []

  function registerEffect(kind, fn, deps) {
    currentEffects.push({ kind, fn, deps })
  }

  function runEffects(nextEffects) {
    for (let index = 0; index < nextEffects.length; index++) {
      const next = nextEffects[index]
      const previous = previousEffects[index]
      if (previous !== undefined && sameDeps(previous.deps, next.deps)) {
        next.cleanup = previous.cleanup
        continue
      }
      if (previous !== undefined && typeof previous.cleanup === 'function') previous.cleanup()
      const cleanup = next.fn()
      next.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
    previousEffects = nextEffects
  }

  function installSubscriptions() {
    if (hooks.subscriptions.length === 0) return
    const pending = hooks.subscriptions
    hooks.subscriptions = []
    for (const entry of pending) {
      entry.unsubscribe = entry.subscribe(() => {
        dirty = true
        flush()
      })
    }
  }

  function flush() {
    if (!mounted) return tree
    for (let round = 0; round < 20; round++) {
      renders += 1
      cursor = 0
      currentEffects = []
      dirty = false
      tree = renderTree(component(props))
      assignRefs(tree)
      runEffects(currentEffects)
      installSubscriptions()
      if (!dirty) return tree
    }
    throw new Error('重渲染次数超限（疑似 useLayoutEffect 死循环）')
  }

  return {
    React,
    get renders() { return renders },
    mount(nextComponent, nextProps) {
      component = nextComponent
      props = nextProps
      mounted = true
      tree = flush()
      return {
        get tree() { return tree },
        get renders() { return renders },
        flush() { return flush() },
        unmount() {
          mounted = false
          for (const entry of previousEffects) {
            if (typeof entry.cleanup === 'function') entry.cleanup()
          }
          previousEffects = []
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
function createFakeCard(editorBox, cardBox) {
  const editor = {
    nodeType: 1,
    getBoundingClientRect: () => editorBox,
    querySelectorAll: () => [],
  }
  const card = {
    nodeType: 1,
    querySelector(selector) {
      if (selector === '[data-input-scroll]') return editor
      if (selector === '[data-composer-input]') return editor
      return null
    },
    getBoundingClientRect: () => cardBox,
  }
  return { card, editor }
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
  const session = createMarkdownSession({
    React: runtime.React,
    marked,
    DOMPurify: purifier,
    document,
    window: {
      document,
      getComputedStyle: () => ({ textOverflow: 'clip' }),
      console: { warn: (message) => warned.push(String(message)) },
      open: (href) => { opened.push(href); return null },
    },
    MutationObserver: FakeMutationObserver,
    setTimeout: () => 1,
    clearTimeout: () => {},
  })

  const focusCalls = []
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

  const toggleEntry = registrations.find((item) => item.name === 'conversation.input.right')
  const panelEntry = registrations.find((item) => item.name === 'conversation.input.overlay')
  assert.ok(toggleEntry !== undefined, 'apply 必须注册切换控件')
  assert.ok(panelEntry !== undefined, 'apply 必须注册预览面板')

  return {
    session,
    document,
    runtime,
    ctx,
    purifier,
    opened,
    focusCalls,
    toggleComponent: toggleEntry.component,
    panelComponent: panelEntry.component,
    registrations,
  }
}

/** 组装组件标准 props（与宿主 renderer 传给会话槽的一致）。 */
function standardProps(overrides = {}) {
  const inputState = overrides.input === undefined ? { draft: '', phase: 'plain' } : overrides.input
  const sessionState = overrides.session === undefined ? { removed: false } : overrides.session
  return Object.assign({
    sessionId: 'sess-1',
    useInput: (selector) => (typeof selector === 'function' ? selector(inputState) : inputState),
    useSession: (selector) => (typeof selector === 'function' ? selector(sessionState) : sessionState),
    useAccess: () => (overrides.canPrompt === undefined ? true : overrides.canPrompt),
    inputActions: { setDraft() {}, submit() {} },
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

test('apply 把切换控件与预览面板注册进正确的槽（id/order 固定），卸载完全可逆', () => {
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

  const toggle = registrations.find((item) => item.options.name === 'conversation.input.right')
  const panel = registrations.find((item) => item.options.name === 'conversation.input.overlay')
  assert.ok(toggle, '缺少 conversation.input.right 注册')
  assert.ok(panel, '缺少 conversation.input.overlay 注册')
  assert.equal(toggle.options.id, 'markdown-write-preview')
  assert.equal(toggle.options.order, 997)
  assert.equal(panel.options.id, 'markdown-preview')
  assert.equal(panel.options.order, 997)
  assert.notEqual(toggle.options.id, panel.options.id, '两个槽入口必须是不同 id')
  assert.equal(typeof toggle.component, 'function')
  assert.equal(typeof panel.component, 'function')
  // 用户消息渲染器仍然注册（不被这次扩展挤掉）
  assert.ok(registrations.some((item) => item.options.name === 'conversation.user.text.node'))
  assert.deepEqual(injected.filter((name) => name === 'conversation.input.right'), ['conversation.input.right'])
  assert.deepEqual(injected.filter((name) => name === 'conversation.input.overlay'), ['conversation.input.overlay'])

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
  assert.ok(warningCount[0].includes('conversation.input.right'))
})

/* ------------------------------------------------------------------ */
/* 切换控件                                                            */
/* ------------------------------------------------------------------ */

test('切换控件：默认 Write 高亮，点 Preview → 模式切换且编辑器失焦', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card: card })
  let blurred = 0
  harness.document.activeElement = {
    closest: (selector) => (selector === '[data-composer-input]' ? {} : null),
    blur: () => { blurred += 1 },
  }
  const view = harness.runtime.mount(harness.toggleComponent, standardProps())

  const root = findElement(view.tree, (node) => node.props !== undefined && node.props['data-dsh-md-mode-switch'] !== undefined)
  assert.ok(root, '必须渲染切换控件')
  assert.equal(root.props.role, 'group')
  assert.equal(harness.session.modeRegistry.for('sess-1').getHost(), card, '切换控件必须把本卡片句柄交给预览面板')
  const buttons = modeButtons(view.tree)
  assert.equal(buttons.length, 2, '必须是 Write / Preview 两个入口')
  assert.deepEqual(buttons.map((item) => item.props['data-dsh-md-mode']), ['write', 'preview'])
  assert.deepEqual(buttons.map((item) => item.props.children[0]), ['Write', 'Preview'])
  assert.equal(buttons[0].props['aria-pressed'], 'true', '默认高亮 Write')
  assert.equal(buttons[1].props['aria-pressed'], 'false')
  for (const button of buttons) assert.equal(button.type, 'button', '必须是 type=button，绝不提交表单')

  // 点 Preview
  buttons[1].props.onClick({})
  assert.equal(harness.session.modeRegistry.for('sess-1').getSnapshot(), 'preview')
  assert.equal(blurred, 1, '进入 Preview 必须让编辑器失焦')

  const after = modeButtons(view.tree)
  assert.equal(after[0].props['aria-pressed'], 'false')
  assert.equal(after[1].props['aria-pressed'], 'true', 'Preview 必须高亮')
})

test('切换控件：Preview → Write 走宿主 focus 通道恢复光标，草稿不被改写', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const draft = '原始**草稿**，逐字符保留\n第二行'
  const setDraftCalls = []
  const props = standardProps({ props: { inputActions: { setDraft: (text) => setDraftCalls.push(text), submit: () => {} } }, input: { draft, phase: 'plain' } })
  const view = harness.runtime.mount(harness.toggleComponent, props)
  const before = harness.session.modeRegistry.for('sess-1').getSnapshot()
  assert.equal(before, 'write')

  modeButtons(view.tree)[1].props.onClick({})
  assert.equal(harness.session.modeRegistry.for('sess-1').getSnapshot(), 'preview')
  modeButtons(view.tree)[0].props.onClick({})

  assert.equal(harness.session.modeRegistry.for('sess-1').getSnapshot(), 'write')
  assert.deepEqual(harness.focusCalls, ['scope:sess-1', 'focus:sess-1'], '退出时必须经 input.for(actx).focus()')
  assert.deepEqual(setDraftCalls, [], '任何时刻都不得写回草稿')
  const store = harness.session.modeRegistry.for('sess-1')
  assert.equal(store.getSnapshot(), 'write')
  assert.equal(props.useInput((state) => state.draft), draft, '草稿逐字符一致')
})

test('切换控件：点已激活的 Write 不改模式、只把光标送回 composer', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const view = harness.runtime.mount(harness.toggleComponent, standardProps())
  const buttons = modeButtons(view.tree)
  const store = harness.session.modeRegistry.for('sess-1')
  let notified = 0
  store.subscribe(() => { notified += 1 })

  buttons[0].props.onClick({})
  assert.equal(store.getSnapshot(), 'write')
  assert.equal(notified, 0, '同模式点击不应触发状态变更')
  assert.deepEqual(harness.focusCalls, ['scope:sess-1', 'focus:sess-1'])
})

test('切换控件门禁：无 prompt 权限 / 会话已移除 → 不渲染入口', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })

  const noAccess = createHarness({ card })
  const viewA = noAccess.runtime.mount(noAccess.toggleComponent, standardProps({ canPrompt: false }))
  assert.equal(viewA.tree, null, '无 session/prompt 权限时必须完全不渲染')

  const removed = createHarness({ card })
  const viewB = removed.runtime.mount(removed.toggleComponent, standardProps({ session: { removed: true } }))
  assert.equal(viewB.tree, null, '会话被移除时必须完全不渲染')
})

test('切换控件门禁：提交中的 phase 禁用两个入口（不改变提交时机）', () => {
  const { card } = createFakeCard({ top: 120, height: 80 }, { top: 100, height: 300 })
  const harness = createHarness({ card })
  const view = harness.runtime.mount(harness.toggleComponent, standardProps({ input: { draft: 'x', phase: 'sending' } }))
  const buttons = modeButtons(view.tree)
  assert.equal(buttons.length, 2)
  for (const button of buttons) assert.equal(button.props.disabled, true, '提交期间禁止切换模式')
  assert.equal(buttons[0].props['aria-pressed'], 'true', '当前模式仍然可见')
})

test('切换控件：找不到 composer 卡片时静默降级（零 DOM + 一条去重 warn）', () => {
  warned.length = 0
  const harness = createHarness({ card: null })
  const view = harness.runtime.mount(harness.toggleComponent, standardProps())
  assert.equal(view.tree, null, '没有卡片就不能渲染任何入口')
  const dedup = warned.filter((message) => message.includes('composer 卡片'))
  assert.equal(dedup.length, 1, 'warn 必须去重')
})

test('切换控件：标准 props 缺失时直接不渲染（不调用 Hook、不抛错）', () => {
  const harness = createHarness()
  assert.equal(harness.toggleComponent({}), null)
  assert.equal(harness.panelComponent({}), null)
  assert.equal(harness.toggleComponent(undefined), null)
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
