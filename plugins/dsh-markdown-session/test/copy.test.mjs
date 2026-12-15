/**
 * dsh-markdown-session — 代码块复制按钮 DOM 桩单测（GitHub 观感范围修订）。
 *
 * 范围（2026-12-15）：
 *  - 只处理围栏代码块；行内代码没有任何复制入口（不包裹、不注入按钮、无浮层、无监听）；
 *  - 用户消息：.dsh-md-copy-block 包裹 pre + 真实 <button>（24×24 图标按钮，hover/focus 显形）；
 *  - 助手消息：仅 CSS 改造上游 CodeToolbar（隐藏语言栏/换行控件、只留复制图标）——零 DOM 改动；
 *  - 复制原文（不含语言标签/按钮文案）、✓ 反馈 1.4s 复位、剪贴板失败静默降级与 execCommand 回退；
 *  - 卸载逐项还原（包裹层/按钮/监听/定时器）。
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
 * 起一套桩环境并完成 apply。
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

/** 用户消息容器：一个行内代码 + 一个围栏代码块（marked 渲染结构）。 */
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

/** 助手消息行：真实结构的简化（assistant-step > slot > root > markdown），含行内代码与围栏代码块。 */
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
  return { row, markdown, paragraph, inline, pre, blockCode }
}

/* ------------------------------------------------------------------ */
/* 用户消息：只包代码块，行内代码零改动                                   */
/* ------------------------------------------------------------------ */

test('用户消息：只包裹围栏代码块；行内代码不包裹、不注入任何按钮', () => {
  const { session, document } = bootstrap()
  const { root, inline, pre } = buildUserRoot(document)
  const before = snapshot(root)

  assert.equal(session.decorateUserCode(root), 1, '只应装饰 1 个围栏代码块')
  const buttons = root.querySelectorAll('[data-dsh-md-copy]')
  assert.equal(buttons.length, 1, '整条用户消息只应有 1 个代码块复制按钮')
  assert.equal(root.querySelectorAll('[data-dsh-md-copy="block"]').length, 1)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy="inline"], [data-dsh-md-copy="floating"]').length, 0, '不应存在行内/浮动复制按钮')
  assert.equal(root.querySelectorAll('[data-dsh-md-copy-inline], [data-dsh-md-copy-layer]').length, 0, '不应存在行内包裹层/浮动层')

  // 行内 code 完全未被触碰：仍是段落直接子元素，无包裹、无按钮、文本不变。
  assert.equal(inline.parentNode, root.querySelector('p'), '行内代码被包裹了')
  assert.equal(inline.getAttribute('data-dsh-md-copy-inline'), null)
  assert.equal(inline.parentNode.getAttribute('data-dsh-md-copy-inline'), null)
  assert.equal(inline.textContent, 'npm run build')
  assert.equal(inline.nextSibling !== null, false, '行内代码后不应追加按钮')

  // 代码块：pre 被包进 .dsh-md-copy-block，按钮是真实 button（tab 可达）且无可见文字（GitHub 图标按钮）。
  assert.equal(pre.parentNode.getAttribute('data-dsh-md-copy-block'), '1', '代码块未被包裹')
  const button = buttons[0]
  assert.equal(button.tagName, 'BUTTON')
  assert.equal(button.getAttribute('type'), 'button')
  assert.equal(button.getAttribute('aria-label'), '复制')
  assert.equal(button.hasAttribute('tabindex'), false)
  assert.equal(button.textContent, '', '未复制时按钮不应有可见文字（无语言栏/文案）')
  assert.equal(button.querySelector('svg') !== null || button.querySelector('[data-dsh-md-copy-icon]') !== null, true)

  // 文档里没有任何浮动层/额外按钮。
  assert.equal(document.querySelector('[data-dsh-md-copy-layer]'), null)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy]').length, 1)
})

test('用户消息：重复装饰幂等，卸载逐字节还原；再装饰可重新加回', () => {
  const { session, document } = bootstrap()
  const { root } = buildUserRoot(document)
  const before = snapshot(root)

  assert.equal(session.decorateUserCode(root), 1)
  assert.equal(session.decorateUserCode(root), 0, '重复扫描应无新增')
  assert.equal(root.querySelectorAll('[data-dsh-md-copy]').length, 1)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy-block]').length, 1)

  assert.equal(session.undecorateUserCode(root), 1)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy]').length, 0)
  assert.equal(root.querySelectorAll('[data-dsh-md-copy-block]').length, 0)
  assert.equal(snapshot(root), before, '卸载后 DOM 必须逐字节还原')

  assert.equal(session.decorateUserCode(root), 1, '还原后应可再次装饰')
})

/* ------------------------------------------------------------------ */
/* 用户消息：复制成功 / 反馈时序                                          */
/* ------------------------------------------------------------------ */

test('用户消息：点击代码块按钮复制原文（不含语言标签与按钮文案、去掉渲染补的结尾换行）', async () => {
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

test('用户消息：点击后显示 ✓ 已复制反馈并 1.4s 复位；连续点击重置计时器', async () => {
  const { session, document, timers, writes } = bootstrap()
  const { root } = buildUserRoot(document)
  session.decorateUserCode(root)
  const button = root.querySelector('[data-dsh-md-copy="block"]')
  const label = button.querySelector('[data-dsh-md-copy-text]')

  fireClick(document, button)
  await flushMicrotasks()
  assert.deepEqual(writes, ['const x = 1'])
  assert.equal(button.getAttribute('data-copied'), '1', '缺少已复制反馈')
  assert.equal(label.textContent, '已复制')
  assert.equal(label.hasAttribute('hidden'), false)
  assert.equal(button.getAttribute('aria-label'), '已复制')
  assert.equal(timers.pendingCount(), 1)

  fireClick(document, button)
  await flushMicrotasks()
  assert.equal(timers.pendingCount(), 1, '旧计时器应被清掉、不叠加')

  timers.runAll()
  assert.equal(button.hasAttribute('data-copied'), false, '反馈未复位')
  assert.equal(label.hasAttribute('hidden'), true)
  assert.equal(label.textContent, '')
  assert.equal(button.getAttribute('aria-label'), '复制')
})

/* ------------------------------------------------------------------ */
/* 用户消息：失败与降级                                                  */
/* ------------------------------------------------------------------ */

test('复制失败（Promise reject 且回退失败）静默降级：不显示已完成、无未捕获异常、按钮不卡死', async () => {
  const { session, document, timers, window } = bootstrap({
    clipboard: { writeText() { return Promise.reject(new Error('denied')) } },
  })
  const { root } = buildUserRoot(document)
  session.decorateUserCode(root)
  const button = root.querySelector('[data-dsh-md-copy="block"]')

  fireClick(document, button)
  await flushMicrotasks()
  assert.equal(button.hasAttribute('data-copied'), false, '失败时不应显示已复制')
  assert.equal(timers.pendingCount(), 0, '失败时不应留下定时器')
  assert.ok(window.document.warnings.some((message) => message.includes('复制到剪贴板失败')), '缺少一次静默告警')
})

test('剪贴板 API 缺失 / 同步抛错且回退失败：静默降级不抛异常，按钮状态不变', async () => {
  const missing = bootstrap({ clipboard: null })
  const missingRoot = buildUserRoot(missing.document)
  missing.session.decorateUserCode(missingRoot.root)
  const missingButton = missingRoot.root.querySelector('[data-dsh-md-copy="block"]')
  assert.doesNotThrow(() => fireClick(missing.document, missingButton))
  await flushMicrotasks()
  assert.equal(missingButton.hasAttribute('data-copied'), false)
  assert.ok(missing.window.document.warnings.some((message) => message.includes('复制到剪贴板失败')))

  const throwing = bootstrap({
    clipboard: { writeText() { throw new Error('sync boom') } },
  })
  const throwingRoot = buildUserRoot(throwing.document)
  throwing.session.decorateUserCode(throwingRoot.root)
  const throwingButton = throwingRoot.root.querySelector('[data-dsh-md-copy="block"]')
  assert.doesNotThrow(() => fireClick(throwing.document, throwingButton))
  await flushMicrotasks()
  assert.equal(throwingButton.hasAttribute('data-copied'), false)
  assert.equal(throwing.timers.pendingCount(), 0)
})

test('剪贴板 API 缺失时回退 execCommand 成功：复制原文并反馈，临时 textarea 清理', async () => {
  const { session, document, timers } = bootstrap({ clipboard: null })
  const captured = []
  document.execCommand = () => {
    const textarea = document.querySelector('textarea')
    captured.push(textarea === null ? null : textarea.value)
    return true
  }
  const { root } = buildUserRoot(document)
  session.decorateUserCode(root)
  const button = root.querySelector('[data-dsh-md-copy="block"]')

  fireClick(document, button)
  await flushMicrotasks()
  assert.deepEqual(captured, ['const x = 1'], '回退路径复制的不是代码原文')
  assert.equal(button.getAttribute('data-copied'), '1', '回退成功后缺少已复制反馈')
  assert.equal(document.querySelector('textarea'), null, '临时 textarea 未移除')
  assert.equal(timers.pendingCount(), 1)
  timers.runAll()
  assert.equal(button.hasAttribute('data-copied'), false)
})

test('Clipboard API 拒绝时回退 execCommand 成功；回退也失败则静默且按钮不卡死', async () => {
  const denying = bootstrap({
    clipboard: { writeText() { return Promise.reject(new Error('denied')) } },
  })
  denying.document.execCommand = () => true
  const denyingRoot = buildUserRoot(denying.document)
  denying.session.decorateUserCode(denyingRoot.root)
  const denyingButton = denyingRoot.root.querySelector('[data-dsh-md-copy="block"]')
  fireClick(denying.document, denyingButton)
  await flushMicrotasks()
  assert.equal(denyingButton.getAttribute('data-copied'), '1', '被拒后未走 execCommand 回退')
  assert.equal(denying.timers.pendingCount(), 1)

  const failing = bootstrap({ clipboard: null })
  failing.document.execCommand = () => false
  const failingRoot = buildUserRoot(failing.document)
  failing.session.decorateUserCode(failingRoot.root)
  const failingButton = failingRoot.root.querySelector('[data-dsh-md-copy="block"]')
  assert.doesNotThrow(() => fireClick(failing.document, failingButton))
  await flushMicrotasks()
  assert.equal(failingButton.hasAttribute('data-copied'), false)
  assert.equal(failing.timers.pendingCount(), 0, '回退失败时不应留下计时器')
  assert.equal(failing.document.querySelector('textarea'), null, '回退失败后临时 textarea 未移除')
})

/* ------------------------------------------------------------------ */
/* 助手消息：零 DOM 注入、零复制入口（行内）/ 仅 CSS 管代码块按钮         */
/* ------------------------------------------------------------------ */

test('助手消息：行内代码没有任何复制按钮/浮层；悬停、聚焦、方向键、点击都不产生复制行为', () => {
  const { document, writes } = bootstrap()
  const { markdown, inline, pre } = buildAssistantRow(document)
  const before = snapshot(markdown)

  // 没有任何插件注入的按钮或浮层（助手代码块的复制按钮是上游自带的，不在当前夹具里）。
  assert.equal(document.querySelector('[data-dsh-md-copy]'), null, '助手消息不应出现插件注入的复制按钮')
  assert.equal(document.querySelector('[data-dsh-md-copy-layer]'), null, '不应存在 body 浮动层')
  assert.equal(markdown.querySelector('[data-dsh-md-copy]'), null)
  assert.equal(pre.querySelector('[data-dsh-md-copy]'), null)

  // 行内代码上的各种输入事件都不应产生任何复制/显形/结构变化。
  document.fire('pointerover', { target: inline, relatedTarget: null, clientX: 10, clientY: 10 })
  document.fire('pointermove', { target: inline, relatedTarget: null, clientX: 12, clientY: 10 })
  document.fire('pointerout', { target: inline, relatedTarget: document.body })
  document.fire('focusin', { target: inline, relatedTarget: null })
  document.fire('keydown', { target: inline, key: 'Enter' })
  document.fire('keydown', { target: inline, key: 'ArrowRight' })
  document.fire('click', { target: inline, preventDefault() {}, stopPropagation() {} })
  assert.equal(document.querySelector('[data-dsh-md-copy]'), null)
  assert.equal(document.querySelector('[data-dsh-md-copy-layer]'), null)
  assert.equal(document.querySelector('[class*="dsh-md-copy"]'), null, '不应生成任何复制包裹层/浮层')
  assert.equal(snapshot(markdown), before, '助手消息 DOM 被改动')
  assert.deepEqual(writes, [], '助手行内代码不应触发任何剪贴板写入')
})

test('助手消息：只注册用户代码块按钮的 3 个委托监听（无 pointerover/focusin/keydown/pointermove 等行内入口）', () => {
  const { document } = bootstrap()
  const types = Array.from(document.listeners.keys()).sort()
  assert.deepEqual(types, ['click', 'mousedown', 'pointerdown'], '不应安装行内代码的悬停/键盘/指针移动监听')
})

/* ------------------------------------------------------------------ */
/* 卸载                                                                 */
/* ------------------------------------------------------------------ */

test('卸载：监听、定时器、用户消息按钮/包裹层全部移除；之后事件不再产生任何行为', async () => {
  const { session, document, timers, writes, dispose } = bootstrap()
  const { root } = buildUserRoot(document)
  const before = snapshot(root)
  session.decorateUserCode(root)
  const button = root.querySelector('[data-dsh-md-copy="block"]')
  fireClick(document, button)
  await flushMicrotasks()
  assert.equal(writes.length, 1, '点击后应写入一次剪贴板')
  assert.ok(timers.pendingCount() > 0)

  dispose()
  assert.equal(document.querySelector('[data-dsh-md-copy]'), null, '用户消息按钮未移除')
  assert.equal(root.querySelectorAll('[data-dsh-md-copy-block]').length, 0, '包裹层未拆除')
  assert.equal(snapshot(root), before, '用户消息 DOM 未还原')
  assert.equal(document.listenerCount(), 0, '事件监听未全部摘除')
  assert.equal(timers.pendingCount(), 0, '卸载后不应残留计时器')

  // 卸载后点击残留引用：不应写入剪贴板，也不抛异常。
  const writesBefore = writes.length
  assert.doesNotThrow(() => fireClick(document, button))
  await flushMicrotasks()
  assert.equal(writes.length, writesBefore, '卸载后点击不应再写入剪贴板')
})

/* ------------------------------------------------------------------ */
/* 样式约束（GitHub 观感）                                               */
/* ------------------------------------------------------------------ */

test('样式：不存在任何行内复制/浮动层规则；用户代码块按钮 hover/focus 才显形且固定 24×24', () => {
  const { session } = bootstrap()
  const css = session.CSS
  assert.equal(css.includes('dsh-md-copy-inline'), false, '不应残留行内复制样式')
  assert.equal(css.includes('dsh-md-copy-layer'), false, '不应残留浮动层样式')
  assert.equal(css.includes('data-shown'), false, '不应残留行内显形属性规则')
  assert.ok(css.includes('.dsh-md-copy-block:hover>[data-dsh-md-copy]'), '缺少代码块 hover 显形规则')
  assert.ok(css.includes('.dsh-md-copy-block:has(:focus-visible)>[data-dsh-md-copy]'), '缺少代码块键盘聚焦显形规则（:focus-visible）')
  assert.ok(css.includes('[data-dsh-md-copy]{') && css.includes('width:24px;height:24px'), '按钮应为 GitHub 同款 24×24 图标按钮')
  assert.ok(css.includes('.dsh-md-copy-block>pre{margin-right:40px;background:transparent}'), '用户代码块应预留右侧 40px 滚动视口留白')
  assert.ok(css.includes('.md-code-block [data-code-block-content] pre{padding-right:40px}'), '助手代码块应预留右侧 40px 内边距')
  assert.ok(css.includes('[data-dsh-md-copy][data-copied="1"]'), '缺少已复制态样式')
  assert.ok(css.includes('clip-path:inset(50%)'), '已复制文字应视觉隐藏、只留 aria-live 播报')
  assert.equal(css.includes('padding:0 6px'), false, '反馈态不得撑宽按钮')
  assert.equal(/(^|[;{])\s*transform\s*:/.test(css), false, '不得设置 transform')
})

test('样式：助手代码块只用语义属性改成 GitHub 观感（隐藏语言/换行控件、只留复制图标、hover/focus 显形）', () => {
  const { session } = bootstrap()
  const lines = session.CSS.split('\n')
  const bannerRules = lines.filter((line) => line.includes('[data-code-block-banner]'))
  assert.ok(bannerRules.length > 0)
  for (const rule of bannerRules) {
    assert.ok(rule.includes('html[data-dsh-md-session="on"]'), 'banner 规则必须在插件作用域内')
    assert.ok(rule.includes('[data-chat-flow-kind="assistant-step"]'), 'banner 规则只应作用于助手消息')
    assert.ok(rule.includes('.md-code-block'), 'banner 规则应收紧到上游代码块根 .md-code-block')
    assert.equal(/\._[a-zA-Z0-9]{5,}_/.test(rule), false, '不得依赖 CSS module hash 类名')
  }
  const allCss = session.CSS
  // 语言标题区整体隐藏；actions 里非 button 与「非最后一个」的 button（换行）隐藏。
  assert.ok(bannerRules.some((rule) => rule.includes('> :not(:last-child){display:none!important}')), '缺少隐藏语言标签/标题区的规则')
  assert.ok(bannerRules.some((rule) => rule.includes('> :last-child > :not(button){display:none!important}')), '缺少隐藏状态文本的规则')
  assert.ok(bannerRules.some((rule) => rule.includes('> :last-child > button:not(:last-of-type){display:none!important}')), '缺少隐藏自动换行控件的规则')
  // 只留最后一个按钮（上游复制按钮），默认隐藏，hover/focus-within 才显形。
  assert.ok(bannerRules.some((rule) => rule.includes('button:last-of-type') && rule.includes('opacity:0') && rule.includes('pointer-events:none')), '复制按钮默认不应显示')
  assert.ok(bannerRules.some((rule) => rule.includes('[data-code-block-content]') && rule.includes(':hover') && rule.includes('opacity:1')), '缺少代码块 hover 显形规则')
  assert.ok(bannerRules.some((rule) => rule.includes('[data-code-block-content]') && rule.includes(':has(:focus-visible)') && rule.includes('opacity:1')), '缺少代码块键盘聚焦显形规则（:focus-visible）')
  assert.ok(bannerRules.some((rule) => rule.includes('.md-code-block > :has(> [data-code-block-banner]){display:contents!important}')), 'banner 外壳应退出文档流（无语言栏高度），且收紧到 .md-code-block')
  assert.ok(bannerRules.some((rule) => rule.includes('position:absolute!important')), 'banner 应绝对定位到代码块右上角')
  assert.equal(allCss.includes('data-code-block-content'), true)
})
