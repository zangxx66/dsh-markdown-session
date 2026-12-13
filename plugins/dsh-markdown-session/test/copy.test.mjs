/**
 * dsh-markdown-session — 代码复制按钮 DOM 桩单测。
 *
 * 覆盖（判据 1/2/3/5/6/7）：
 *  - 用户消息：行内代码 / 围栏代码块的按钮创建、包裹幂等、卸载逐字节还原
 *  - 复制成功：剪贴板内容 == 原文（代码块不含语言标签与按钮文案）、「已复制」反馈按时复位
 *  - 复制失败 / 剪贴板 API 缺失 / 同步抛错：静默降级、不卡死、无未捕获异常
 *  - 助手消息：body 浮动层只在行内代码上出现，复制后上游节点结构与属性完全不变
 *  - 代码块（助手消息）不注入任何按钮
 *  - 卸载：浮层、事件监听、用户消息按钮全部移除；移除后事件不再产生任何 DOM
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createDom, createTimers, element, snapshot } from './fixtures/dom-stub.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const createMarkdownSession = require(join(ROOT, 'lib/markdown-session.cjs'))

/* ------------------------------------------------------------------ */
/* 替身                                                                 */
/* ------------------------------------------------------------------ */

function createFakePurifier() {
  return {
    addHook() {},
    removeHook() {},
    sanitize(html) { return String(html) },
  }
}

function createFakeReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: Object.assign({}, props, { children }) }
    },
    useMemo(factory) { return factory() },
    useRef(value) { return { current: value } },
    useState(value) { return [value, () => {}] },
    useEffect() {},
    useLayoutEffect() {},
  }
}

function createFakeObserver() {
  const observers = []
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this) }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  return { FakeMutationObserver, observers }
}

function createFakeContext() {
  const registrations = []
  return {
    registrations,
    slots: {
      inject(name, callback) {
        callback()
        return () => {}
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => { registrations.pop() }
      },
    },
    effect(callback) {
      const disposer = callback()
      return () => { if (typeof disposer === 'function') disposer() }
    },
    get() { return undefined },
  }
}

/**
 * 起一套桩环境并完成 apply（浮动层在 apply 时注入 body）。
 * @param {object} options - clipboard：自定义 navigator.clipboard（undefined=默认成功替身，null=API 缺失）
 */
function bootstrap(options = {}) {
  const { document, window } = createDom()
  const timers = createTimers()
  const writes = []
  if (options.clipboard !== undefined) {
    window.navigator.clipboard = options.clipboard
  } else {
    window.navigator.clipboard = {
      writeText(text) { writes.push(text); return Promise.resolve() },
    }
  }
  const session = createMarkdownSession({
    React: createFakeReact(),
    marked: null,
    DOMPurify: createFakePurifier(),
    document,
    window,
    MutationObserver: createFakeObserver().FakeMutationObserver,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  const ctx = createFakeContext()
  const dispose = session.apply(ctx)
  return { session, document, window, timers, writes, ctx, dispose }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

function fireClick(document, target) {
  document.fire('click', {
    type: 'click',
    target,
    preventDefault() {},
    stopPropagation() {},
  })
}

function buildUserRoot(document) {
  const root = element(document, 'div', { 'data-dsh-md': 'user', class: 'dsh-md-user' })
  const paragraph = element(document, 'p')
  paragraph.appendChild(document.createTextNode('运行 '))
  const inline = element(document, 'code', null, 'npm run build')
  paragraph.appendChild(inline)
  const pre = element(document, 'pre')
  const blockCode = element(document, 'code', { class: 'language-js' }, 'const x = 1\n')
  pre.appendChild(blockCode)
  root.appendChild(paragraph)
  root.appendChild(pre)
  return { root, paragraph, inline, pre, blockCode }
}

function buildAssistantRow(document) {
  const row = element(document, 'div', { 'data-chat-flow-kind': 'assistant-step' })
  const markdown = element(document, 'div', { 'data-text-interaction-source': '' })
  const paragraph = element(document, 'p')
  const inline = element(document, 'code', null, 'npm install dsh-graph')
  paragraph.appendChild(inline)
  const pre = element(document, 'pre')
  const blockCode = element(document, 'code', null, 'const y = 2\n')
  pre.appendChild(blockCode)
  markdown.appendChild(paragraph)
  markdown.appendChild(pre)
  row.appendChild(markdown)
  document.body.appendChild(row)
  inline.setRect({ left: 100, top: 50, width: 130, height: 18 })
  return { row, markdown, paragraph, inline, pre, blockCode }
}

function layerOf(document) {
  return document.querySelector('[data-dsh-md-copy-layer]')
}

/* ------------------------------------------------------------------ */
/* 用户消息：按钮创建 / 幂等 / 还原                                      */
/* ------------------------------------------------------------------ */

test('用户消息：行内代码与围栏代码块都注入按钮，重复扫描幂等，卸载逐字节还原', () => {
  const { session, document } = bootstrap()
  const { root, inline, pre } = buildUserRoot(document)
  const before = snapshot(root)

  assert.equal(session.decorateUserCode(root), 2, '应装饰 1 个行内代码 + 1 个代码块')
  const inlineButtons = root.querySelectorAll('[data-dsh-md-copy="inline"]')
  const blockButtons = root.querySelectorAll('[data-dsh-md-copy="block"]')
  assert.equal(inlineButtons.length, 1)
  assert.equal(blockButtons.length, 1)
  assert.equal(inline.parentNode.getAttribute('data-dsh-md-copy-inline'), '1', '行内代码未被包裹')
  assert.equal(pre.parentNode.getAttribute('data-dsh-md-copy-block'), '1', '代码块未被包裹')
  assert.equal(root.querySelectorAll('[data-dsh-md-copy]').length, 2)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy-inline]').length, 1)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy-block]').length, 1)

  // 按钮是真实 button（键盘可达），无 tabindex=-1；文案已本地化。
  for (const button of inlineButtons.concat(blockButtons)) {
    assert.equal(button.tagName, 'BUTTON')
    assert.equal(button.getAttribute('type'), 'button')
    assert.equal(button.getAttribute('aria-label'), '复制')
    assert.equal(button.hasAttribute('tabindex'), false)
    assert.equal(button.textContent, '', '未复制时按钮里不应有可见文字')
  }

  // 幂等：再次装饰不新增任何包裹层/按钮。
  assert.equal(session.decorateUserCode(root), 0, '重复扫描应无新增')
  assert.equal(root.querySelectorAll('[data-dsh-md-copy]').length, 2)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy-inline]').length, 1)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy-block]').length, 1)

  assert.equal(session.undecorateUserCode(root), 2)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy]').length, 0)
  assert.equal(snapshot(root), before, '卸载后 DOM 必须逐字节还原')
})

test('用户消息：按钮不会进入代码文本（复制原文不含按钮文案）', () => {
  const { session, document } = bootstrap()
  const { root, inline, code } = (() => {
    const built = buildUserRoot(document)
    return { root: built.root, inline: built.inline, code: built.blockCode }
  })()
  session.decorateUserCode(root)
  assert.equal(inline.textContent, 'npm run build')
  assert.equal(code.textContent, 'const x = 1\n')
  // 包裹层里紧邻的按钮文本为空；代码元素自身不含按钮。
  assert.equal(inline.querySelectorAll('[data-dsh-md-copy]').length, 0)
  assert.equal(code.querySelectorAll('[data-dsh-md-copy]').length, 0)
})

/* ------------------------------------------------------------------ */
/* 用户消息：复制成功 / 反馈时序                                          */
/* ------------------------------------------------------------------ */

test('用户消息：点击行内代码按钮复制原文，并短暂显示「已复制」后复位', async () => {
  const { session, document, timers, writes } = bootstrap()
  const { root } = buildUserRoot(document)
  session.decorateUserCode(root)
  const button = root.querySelector('[data-dsh-md-copy="inline"]')

  fireClick(document, button)
  await flushMicrotasks()

  assert.deepEqual(writes, ['npm run build'], '剪贴板内容必须是行内代码原文')
  assert.equal(button.getAttribute('data-copied'), '1', '缺少已复制反馈')
  const label = button.querySelector('[data-dsh-md-copy-text]')
  assert.equal(label.textContent, '已复制')
  assert.equal(label.hasAttribute('hidden'), false)
  assert.equal(button.getAttribute('aria-label'), '已复制')
  assert.equal(timers.pendingCount(), 1, '反馈计时器应只有一个')

  timers.runAll()
  assert.equal(button.hasAttribute('data-copied'), false, '反馈未复位')
  assert.equal(label.hasAttribute('hidden'), true)
  assert.equal(label.textContent, '')
  assert.equal(button.getAttribute('aria-label'), '复制')
})

test('用户消息：代码块复制原文（不含语言标签与按钮文案、去掉渲染补的结尾换行）', async () => {
  const { session, document, writes } = bootstrap()
  const { root } = buildUserRoot(document)
  session.decorateUserCode(root)
  const button = root.querySelector('[data-dsh-md-copy="block"]')

  fireClick(document, button)
  await flushMicrotasks()
  assert.deepEqual(writes, ['const x = 1'], '代码块剪贴板内容必须等于原文')

  const text = session.codeBlockCopyText({ textContent: 'a\nb\n' })
  assert.equal(text, 'a\nb')
  assert.equal(session.codeBlockCopyText({ textContent: '末行无换行' }), '末行无换行')
  assert.equal(session.codeBlockCopyText({ textContent: '' }), '')
})

test('用户消息：连续点击重置反馈计时器，不叠加多个定时器', async () => {
  const { session, document, timers, writes } = bootstrap()
  const { root } = buildUserRoot(document)
  session.decorateUserCode(root)
  const button = root.querySelector('[data-dsh-md-copy="inline"]')

  fireClick(document, button)
  await flushMicrotasks()
  fireClick(document, button)
  await flushMicrotasks()
  assert.deepEqual(writes, ['npm run build', 'npm run build'])
  assert.equal(timers.pendingCount(), 1, '旧计时器应被清掉')
  timers.runAll()
  assert.equal(button.hasAttribute('data-copied'), false)
})

test('用户消息：hover 显形后指针能移到远处按钮上，离开后才延迟隐藏', () => {
  const { session, document, timers } = bootstrap()
  const { root, inline } = buildUserRoot(document)
  session.decorateUserCode(root)
  const button = root.querySelector('[data-dsh-md-copy="inline"]')

  document.fire('pointerover', { target: inline, relatedTarget: null })
  assert.equal(button.getAttribute('data-shown'), '1', '悬停代码后按钮未显形')

  // 按钮在气泡右内边距里（可能离代码很远），指针离开代码移动到按钮上不能立即消失。
  document.fire('pointerout', { target: inline, relatedTarget: button })
  assert.equal(button.getAttribute('data-shown'), '1', '指针移到按钮上时按钮消失了')

  document.fire('pointerout', { target: button, relatedTarget: document.body })
  assert.equal(timers.pendingCount(), 1, '离开按钮后应只安排一个延迟隐藏')
  timers.runAll()
  assert.equal(button.hasAttribute('data-shown'), false, '离开后按钮未隐藏')
})

/* ------------------------------------------------------------------ */
/* 用户消息：失败与降级                                                  */
/* ------------------------------------------------------------------ */

test('复制失败（Promise reject）静默降级：不显示已完成、无未捕获异常、按钮不卡死', async () => {
  const { session, document, timers, window } = bootstrap({
    clipboard: { writeText() { return Promise.reject(new Error('denied')) } },
  })
  const { root } = buildUserRoot(document)
  session.decorateUserCode(root)
  const button = root.querySelector('[data-dsh-md-copy="inline"]')

  fireClick(document, button)
  await flushMicrotasks()
  assert.equal(button.hasAttribute('data-copied'), false, '失败时不应显示已复制')
  assert.equal(timers.pendingCount(), 0, '失败时不应留下定时器')
  assert.ok(window.document.warnings.some((message) => message.includes('复制到剪贴板失败')), '缺少一次静默告警')
})

test('剪贴板 API 缺失 / 同步抛错：静默降级不抛异常，按钮状态不变', () => {
  const missing = bootstrap({ clipboard: null })
  const missingRoot = buildUserRoot(missing.document)
  missing.session.decorateUserCode(missingRoot.root)
  const missingButton = missingRoot.root.querySelector('[data-dsh-md-copy="inline"]')
  assert.doesNotThrow(() => fireClick(missing.document, missingButton))
  assert.equal(missingButton.hasAttribute('data-copied'), false)
  assert.ok(missing.window.document.warnings.some((message) => message.includes('剪贴板 API 不可用')))

  const throwing = bootstrap({
    clipboard: { writeText() { throw new Error('sync boom') } },
  })
  const throwingRoot = buildUserRoot(throwing.document)
  throwing.session.decorateUserCode(throwingRoot.root)
  const throwingButton = throwingRoot.root.querySelector('[data-dsh-md-copy="inline"]')
  assert.doesNotThrow(() => fireClick(throwing.document, throwingButton))
  assert.equal(throwingButton.hasAttribute('data-copied'), false)
  assert.equal(throwing.timers.pendingCount(), 0)
})

/* ------------------------------------------------------------------ */
/* 助手消息：浮动层 + 事件委托                                           */
/* ------------------------------------------------------------------ */

test('助手消息：行内代码显示浮动复制按钮，复制原文且不改动上游节点结构/属性', async () => {
  const { document, timers, writes } = bootstrap()
  const { markdown, inline } = buildAssistantRow(document)
  const layer = layerOf(document)
  const before = snapshot(markdown)

  document.fire('pointerover', { target: inline, relatedTarget: null })
  assert.equal(layer.getAttribute('data-visible'), '1', '悬停行内代码后浮动按钮未显形')
  assert.equal(layer.style.left, '233px', '浮动按钮应贴在代码右侧')
  assert.equal(layer.style.top, '50px', '浮动按钮应与代码垂直居中')
  assert.equal(layer.getAttribute('aria-hidden'), 'false')

  const floatingButton = layer.querySelector('[data-dsh-md-copy="floating"]')
  assert.equal(floatingButton.getAttribute('tabindex'), '-1', '浮动按钮不应进入 tab 序')

  fireClick(document, floatingButton)
  await flushMicrotasks()
  assert.deepEqual(writes, ['npm install dsh-graph'])
  assert.equal(floatingButton.getAttribute('data-copied'), '1')

  // 关键：上游 React 管理的树完全没变（无包裹、无属性注入、无按钮）。
  assert.equal(snapshot(markdown), before, '助手消息 DOM 被改写')
  assert.equal(markdown.querySelectorAll('[data-dsh-md-copy]').length, 0)
  assert.equal(inline.parentNode.tagName, 'P')

  document.fire('pointerout', { target: inline, relatedTarget: document.body })
  timers.runAll()
  assert.equal(layer.getAttribute('data-visible'), '0', '离开代码后浮动按钮未隐藏')
})

test('助手消息：代码块不出浮动按钮，保留上游自带复制入口', () => {
  const { document } = bootstrap()
  const { markdown, pre, blockCode } = buildAssistantRow(document)
  const layer = layerOf(document)

  document.fire('pointerover', { target: blockCode, relatedTarget: null })
  assert.equal(layer.getAttribute('data-visible'), '0', '助手代码块不应出现浮动按钮')
  assert.equal(pre.querySelectorAll('[data-dsh-md-copy]').length, 0, '不得向代码块注入按钮')
  assert.equal(markdown.querySelectorAll('[data-dsh-md-copy]').length, 0)
})

test('助手消息：思考块 / 非助手行里的行内代码不出浮动按钮', () => {
  const { document } = bootstrap()
  const layer = layerOf(document)
  const row = element(document, 'div', { 'data-chat-flow-kind': 'assistant-step', 'data-chat-group-part': 'reasoning' })
  const think = element(document, 'div', { 'data-variant': 'think' })
  const code = element(document, 'code', null, 'reasoning code')
  think.appendChild(code)
  row.appendChild(think)
  document.body.appendChild(row)
  code.setRect({ left: 10, top: 10, width: 90, height: 18 })

  document.fire('pointerover', { target: code, relatedTarget: null })
  assert.equal(layer.getAttribute('data-visible'), '0')

  const outside = element(document, 'code', null, 'outside')
  document.body.appendChild(outside)
  outside.setRect({ left: 10, top: 10, width: 50, height: 18 })
  document.fire('pointerover', { target: outside, relatedTarget: null })
  assert.equal(layer.getAttribute('data-visible'), '0')
})

test('助手消息：键盘 focusin 也能显形浮动按钮，Escape 收起', () => {
  const { document } = bootstrap()
  const { inline } = buildAssistantRow(document)
  const layer = layerOf(document)

  document.fire('focusin', { target: inline, relatedTarget: null })
  assert.equal(layer.getAttribute('data-visible'), '1', 'focusin 未显形')
  document.fire('keydown', { key: 'Escape', target: inline })
  assert.equal(layer.getAttribute('data-visible'), '0', 'Escape 未收起')
})

test('失败降级同样适用于助手消息的浮动按钮', async () => {
  const { document, timers } = bootstrap({
    clipboard: { writeText() { return Promise.reject(new Error('denied')) } },
  })
  const { inline } = buildAssistantRow(document)
  const layer = layerOf(document)
  document.fire('pointerover', { target: inline, relatedTarget: null })
  const floatingButton = layer.querySelector('[data-dsh-md-copy="floating"]')
  fireClick(document, floatingButton)
  await flushMicrotasks()
  assert.equal(floatingButton.hasAttribute('data-copied'), false)
  assert.equal(timers.pendingCount(), 0)
})

/* ------------------------------------------------------------------ */
/* 卸载                                                                 */
/* ------------------------------------------------------------------ */

test('卸载：body 浮层、事件监听、用户消息按钮全部移除，事件不再产生 DOM', async () => {
  const { session, document, timers, dispose } = bootstrap()
  const { root } = buildUserRoot(document)
  const before = snapshot(root)
  session.decorateUserCode(root)
  // 注册到 session 的 root 才会在 dispose 时被还原（组件路径与这里一致）。
  const { inline } = buildAssistantRow(document)
  document.fire('pointerover', { target: inline, relatedTarget: null })
  const floatingButton = layerOf(document).querySelector('[data-dsh-md-copy="floating"]')
  fireClick(document, floatingButton)
  await flushMicrotasks()
  assert.ok(timers.pendingCount() > 0)

  dispose()
  assert.equal(layerOf(document), null, '浮动层未移除')
  assert.equal(root.querySelectorAll('[data-dsh-md-copy]').length, 0, '用户消息按钮未移除')
  assert.equal(snapshot(root), before, '用户消息 DOM 未还原')
  assert.equal(document.listenerCount(), 0, '事件监听未全部摘除')
  assert.equal(timers.pendingCount(), 0, '卸载后不应残留计时器')

  assert.doesNotThrow(() => document.fire('pointerover', { target: inline, relatedTarget: null }))
  assert.equal(layerOf(document), null)
})

/* ------------------------------------------------------------------ */
/* 样式约束                                                             */
/* ------------------------------------------------------------------ */

test('样式：hover / focus-within 显形、浮动层 fixed、按钮不参与文本选择、无 transform', () => {
  const { session } = bootstrap()
  const css = session.CSS
  assert.ok(css.includes('.dsh-md-copy-inline:focus-within>[data-dsh-md-copy]'), '缺少键盘聚焦显形规则')
  assert.ok(css.includes('.dsh-md-copy-block:focus-within>[data-dsh-md-copy]'), '代码块缺少键盘聚焦显形规则')
  assert.ok(css.includes('.dsh-md-copy-inline:hover>[data-dsh-md-copy]'), '缺少悬停显形规则')
  assert.ok(css.includes('[data-dsh-md-copy-layer]{position:fixed'), '浮动层必须 fixed 定位')
  assert.ok(css.includes('user-select:none'), '按钮必须不参与文本选择')
  assert.ok(css.includes('[data-dsh-md-copy][data-copied="1"]'), '缺少已复制态样式')
  assert.equal(/(^|[;{])\s*transform\s*:/.test(css), false, '不得设置 transform')
})
