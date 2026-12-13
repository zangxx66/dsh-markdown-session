/**
 * dsh-markdown-session — Markdown 格式动作纯函数单测（node:test，零依赖）。
 *
 * 这些用例只跑 lib/markdown-session.cjs 里的纯逻辑：
 *  - 规划（planFormat）：包裹/取消、链接、行前缀 toggle、标题循环、空行/多行选区
 *  - 坐标换算：草稿坐标（clipboard 投影）↔ detect 坐标（引用卡片占 1 个字符）
 *  - 执行（runFormatPlan）：只走 captureInsertion + insertText，失败静默降级
 *
 * 组件渲染与 DOM 几何在 test/composer-preview.test.mjs；真浏览器在
 * test/preview-browser.test.mjs（无头 Chrome）。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const createMarkdownSession = require(join(ROOT, 'lib/markdown-session.cjs'))

const session = createMarkdownSession({ React: null })
const ZH = session.FORMAT_COPY.zh
const EN = session.FORMAT_COPY.en

function plan(action, draft, start, end, extra = {}) {
  return session.planFormat(action, Object.assign({
    draft,
    start,
    end: end === undefined ? start : end,
    copy: ZH,
  }, extra))
}

function replaceOf(result) {
  assert.equal(result.kind, 'replace', JSON.stringify(result))
  return { start: result.start, end: result.end, text: result.text }
}

/* ------------------------------------------------------------------ */
/* 规划：包裹类                                                         */
/* ------------------------------------------------------------------ */

test('规划·粗体/斜体/行内代码：无选区插入空标记对（affix 两段，光标在中间），有选区包裹', () => {
  assert.deepEqual(plan('bold', 'ab', 2), { kind: 'affix', start: 2, closing: '**', opening: '**' })
  assert.deepEqual(plan('italic', 'ab', 1), { kind: 'affix', start: 1, closing: '*', opening: '*' })
  assert.deepEqual(plan('code', 'ab', 1), { kind: 'affix', start: 1, closing: '`', opening: '`' })
  assert.deepEqual(replaceOf(plan('bold', 'abc', 0, 3)), { start: 0, end: 3, text: '**abc**' })
  assert.deepEqual(replaceOf(plan('italic', 'abc', 0, 3)), { start: 0, end: 3, text: '*abc*' })
  assert.deepEqual(replaceOf(plan('code', 'abc', 0, 3)), { start: 0, end: 3, text: '`abc`' })
})

test('规划·包裹类：选区自身带标记 → 取消；选区两侧带标记 → 取消', () => {
  assert.deepEqual(replaceOf(plan('bold', '**abc**', 0, 7)), { start: 0, end: 7, text: 'abc' })
  assert.deepEqual(replaceOf(plan('bold', '**abc**', 2, 5)), { start: 0, end: 7, text: 'abc' })
  assert.deepEqual(replaceOf(plan('italic', '*abc*', 0, 5)), { start: 0, end: 5, text: 'abc' })
  assert.deepEqual(replaceOf(plan('code', '`abc`', 1, 4)), { start: 0, end: 5, text: 'abc' })
})

test('规划·斜体不误判粗体的双星号（**x** 选区点斜体应当加斜体而不是拆粗体）', () => {
  assert.deepEqual(replaceOf(plan('italic', '**abc**', 2, 5)), { start: 2, end: 5, text: '*abc*' })
})

test('规划·空标记对再次点击：删除整对标记（光标在中间或整对之后都识别）', () => {
  // 无选区插入后的位置：**|**
  assert.deepEqual(replaceOf(plan('bold', '****', 2)), { start: 0, end: 4, text: '' })
  assert.deepEqual(replaceOf(plan('italic', '**', 1)), { start: 0, end: 2, text: '' })
  assert.deepEqual(replaceOf(plan('code', '``', 1)), { start: 0, end: 2, text: '' })
  // 光标在整对之后：****|
  assert.deepEqual(replaceOf(plan('bold', '****', 4)), { start: 0, end: 4, text: '' })
  // 行内其它内容不受影响
  assert.deepEqual(replaceOf(plan('bold', '甲 **** 乙', 4)), { start: 2, end: 6, text: '' })
})

test('规划·空标记对保护：斜体不得把粗体的 ** 误判成一对 * 删掉', () => {
  // **|** 点斜体：必须走 affix（插入一对新的 *），而不是删除粗体标记
  const italic = plan('italic', '****', 2)
  assert.equal(italic.kind, 'affix')
  assert.deepEqual(italic, { kind: 'affix', start: 2, closing: '*', opening: '*' })
  // 光标在整对之后也不得把粗体误判成斜体空对
  assert.equal(plan('italic', '****', 4).kind, 'affix')
  // 真正的 *|* 仍然可以取消
  assert.deepEqual(replaceOf(plan('italic', '**', 1)), { start: 0, end: 2, text: '' })
})

/* ------------------------------------------------------------------ */
/* 规划：链接                                                           */
/* ------------------------------------------------------------------ */

test('规划·链接：选区包裹 / 已是链接则取消 / 无选区占位并识别取消', () => {
  assert.deepEqual(replaceOf(plan('link', '看这里', 0, 3)), { start: 0, end: 3, text: '[看这里](url)' })
  assert.deepEqual(replaceOf(plan('link', '[看这里](https://x.y)', 0, 18)), { start: 0, end: 18, text: '看这里' })
  assert.deepEqual(plan('link', '', 0), { kind: 'affix', start: 0, closing: '](url)', opening: '[' })
  assert.deepEqual(replaceOf(plan('link', '[](url)', 1)), { start: 0, end: 7, text: '' })
  assert.deepEqual(replaceOf(plan('link', '[文本](url)', 3)), { start: 0, end: 9, text: '文本' })
})

/* ------------------------------------------------------------------ */
/* 规划：行前缀 toggle                                                  */
/* ------------------------------------------------------------------ */

test('规划·行前缀：引用/无序/有序/任务逐行加前缀，跳过空行，再点一次全部去掉', () => {
  const cases = [
    { action: 'quote', prefix: '> ' },
    { action: 'unordered', prefix: '- ' },
    { action: 'ordered', prefix: '1. ' },
    { action: 'task', prefix: '- [ ] ' },
  ]
  for (const item of cases) {
    const draft = '甲\n\n乙'
    const added = replaceOf(plan(item.action, draft, 0, 4))
    assert.equal(added.text, item.prefix + '甲\n\n' + item.prefix + '乙', item.action + ' 必须跳过空行')
    const removed = replaceOf(plan(item.action, added.text, 0, added.text.length))
    assert.equal(removed.text, draft, item.action + ' 再次触发必须去掉前缀')
  }
})

test('规划·行前缀：混合前缀时只补缺的行，不重复加', () => {
  const result = replaceOf(plan('unordered', '- 甲\n乙', 0, 6))
  assert.equal(result.text, '- 甲\n- 乙')
})

test('规划·行前缀：选区终点恰好落在下一行行首时不把下一行算进去', () => {
  const draft = '甲\n乙\n丙'
  const result = replaceOf(plan('quote', draft, 0, 2)) // 选区 = "甲\n"（终点在第二行行首）
  assert.deepEqual(result, { start: 0, end: 1, text: '> 甲' })
})

test('规划·行前缀：光标在空行（无选区）时仍可插入前缀，方便直接开始列表', () => {
  assert.deepEqual(replaceOf(plan('unordered', '', 0)), { start: 0, end: 0, text: '- ' })
  assert.deepEqual(replaceOf(plan('task', '甲\n', 2)), { start: 2, end: 2, text: '- [ ] ' })
})

/* ------------------------------------------------------------------ */
/* 规划：标题                                                           */
/* ------------------------------------------------------------------ */

test('规划·标题：当前行 H1 → H2 → H3 → 无 循环，H4 以上归零，不影响其他行', () => {
  const draft = '甲\n目标\n丙'
  const at = 2
  const h1 = replaceOf(plan('heading', draft, at))
  assert.deepEqual(h1, { start: 2, end: 2, text: '# ' })
  const h2 = replaceOf(plan('heading', '# 目标\n', 0))
  assert.deepEqual(h2, { start: 0, end: 2, text: '## ' })
  const h3 = replaceOf(plan('heading', '## 目标\n', 0))
  assert.deepEqual(h3, { start: 0, end: 3, text: '### ' })
  const none = replaceOf(plan('heading', '### 目标\n', 0))
  assert.deepEqual(none, { start: 0, end: 4, text: '' })
  const reset = replaceOf(plan('heading', '##### 目标', 0))
  assert.deepEqual(reset, { start: 0, end: 6, text: '' })
})

/* ------------------------------------------------------------------ */
/* 规划：引用卡片保护                                                    */
/* ------------------------------------------------------------------ */

test('规划：选区含引用卡片时拒绝写入（replace/affix 都不许），也不动卡片', () => {
  const occurrences = [{ offset: 3, length: 4, label: 'F', source: 'file', ref: 'x' }]
  assert.equal(session.planFormat('bold', { draft: 'ab FILE cd', start: 0, end: 9, occurrences, copy: ZH }).kind, 'refuse')
  assert.equal(session.planFormat('bold', { draft: 'ab FILE cd', start: 4, end: 6, occurrences, copy: ZH }).kind, 'refuse')
  assert.equal(session.planFormat('bold', { draft: 'ab FILE cd', start: 3, end: 3, occurrences, copy: ZH }).kind, 'affix')
})

/* ------------------------------------------------------------------ */
/* 坐标换算                                                             */
/* ------------------------------------------------------------------ */

test('坐标换算：引用卡片在 detect 投影里占 1 个字符，双向映射互逆', () => {
  const occurrences = [
    { offset: 2, length: 4, label: 'A', source: 'file', ref: 'a' },
    { offset: 10, length: 3, label: 'B', source: 'file', ref: 'b' },
  ]
  // 草稿坐标 → detect 坐标（卡片之后减去累计膨胀量）
  assert.equal(session.clipboardOffsetToDetect(0, occurrences), 0)
  assert.equal(session.clipboardOffsetToDetect(2, occurrences), 2)
  assert.equal(session.clipboardOffsetToDetect(5, occurrences), 2) // 卡片内部收敛到卡片起点
  assert.equal(session.clipboardOffsetToDetect(6, occurrences), 3)
  assert.equal(session.clipboardOffsetToDetect(13, occurrences), 8)
  // detect 坐标 → 草稿坐标
  assert.equal(session.detectOffsetToClipboard(2, occurrences), 2)
  assert.equal(session.detectOffsetToClipboard(3, occurrences), 6)
  assert.equal(session.detectOffsetToClipboard(8, occurrences), 13)
  // 无卡片时是恒等映射
  assert.equal(session.clipboardOffsetToDetect(7, null), 7)
  assert.equal(session.detectOffsetToClipboard(7, []), 7)
})

test('坐标换算：以卡片边界为端点的选区仍可格式化卡片之外的内容', () => {
  const occurrences = [{ offset: 3, length: 4, label: 'F', source: 'file', ref: 'x' }]
  const result = plan('bold', 'ab FILE cd', 7, 9, { occurrences })
  assert.equal(result.kind, 'replace')
  assert.equal(session.rangeIntersectsChip(result.start, result.end, occurrences), false)
})

/* ------------------------------------------------------------------ */
/* 执行：只走宿主正规草稿通道                                            */
/* ------------------------------------------------------------------ */

/** 与宿主 SessionInputShell 同语义的替身（insertText 替换 span、光标折叠到插入末尾）。 */
function createActions(initial) {
  const state = {
    draft: initial.draft || '',
    start: initial.start === undefined ? 0 : initial.start,
    end: initial.end === undefined ? initial.start : initial.end,
    rev: 1,
    calls: [],
    failAt: initial.failAt === undefined ? -1 : initial.failAt,
    frozen: initial.frozen === true,
  }
  const actions = {
    captureInsertion() {
      return { start: state.start, end: state.end, draftRev: state.rev }
    },
    insertText(text, span) {
      state.calls.push({ text, span: { start: span.start, end: span.end } })
      if (state.frozen) return false
      if (state.calls.length - 1 === state.failAt) return false
      if (span.draftRev !== state.rev) return false
      state.draft = state.draft.slice(0, span.start) + text + state.draft.slice(span.end)
      state.rev += 1
      state.start = span.start + text.length
      state.end = state.start
      return true
    },
    setDraft() { state.calls.push({ setDraft: true }) },
    submit() { state.calls.push({ submit: true }) },
  }
  return { state, actions }
}

test('执行·replace：按 detect 坐标替换，一次 insertText 完成，绝不 setDraft / submit', () => {
  const { state, actions } = createActions({ draft: 'abc def', start: 0, end: 3 })
  const planned = plan('bold', state.draft, 0, 3)
  const warnings = []
  const applied = session.runFormatPlan(planned, actions, [], (key, message) => warnings.push(key))
  assert.equal(applied, true)
  assert.equal(state.draft, '**abc** def')
  assert.deepEqual(state.calls, [{ text: '**abc**', span: { start: 0, end: 3 } }])
  assert.equal(warnings.length, 0)
})

test('执行·affix：先插闭合标记再插开始标记，两次 insertText 后光标停在空标记中间', () => {
  const { state, actions } = createActions({ draft: 'ab', start: 2, end: 2 })
  const planned = plan('bold', state.draft, 2)
  const warnings = []
  assert.equal(session.runFormatPlan(planned, actions, [], (key, message) => warnings.push(key)), true)
  assert.equal(state.draft, 'ab****')
  assert.deepEqual(state.calls.map((call) => call.span), [{ start: 2, end: 2 }, { start: 2, end: 2 }])
  assert.equal(state.calls[0].text, '**')
  assert.equal(state.calls[1].text, '**')
  // 光标在一对空标记中间（用户直接打字即可写进粗体）
  assert.equal(state.start, 'ab**'.length)
  assert.equal(warnings.length, 0)
})

test('执行·affix：有引用卡片时 detect 坐标仍然正确（卡片之外的插入）', () => {
  const occurrences = [{ offset: 3, length: 4, label: 'F', source: 'file', ref: 'x' }]
  const { state, actions } = createActions({ draft: 'ab FILE', start: 7, end: 7 })
  const planned = plan('bold', state.draft, 7, 7, { occurrences })
  assert.equal(session.runFormatPlan(planned, actions, occurrences, () => {}), true)
  // detect 坐标：'ab ' + 卡片(1) = 4 → 两次插入都在 4（宿主侧再映射回草稿坐标）
  assert.deepEqual(state.calls.map((call) => call.span), [{ start: 4, end: 4 }, { start: 4, end: 4 }])
})

test('执行：宿主拒绝（frozen / revision 变化）→ 返回 false、不重试、warn 一次', () => {
  const frozen = createActions({ draft: 'abc', start: 0, end: 3, frozen: true })
  const warnings = []
  assert.equal(session.runFormatPlan(plan('bold', 'abc', 0, 3), frozen.actions, [], (key) => warnings.push(key)), false)
  assert.equal(frozen.state.calls.length, 1, '拒绝后不得重试')
  assert.deepEqual(warnings, ['format-insert'])

  const rejected = createActions({ draft: 'abc', start: 0, end: 3 })
  rejected.state.failAt = 0
  const warnings2 = []
  assert.equal(session.runFormatPlan(plan('bold', 'abc', 0, 3), rejected.actions, [], (key) => warnings2.push(key)), false)
  assert.deepEqual(warnings2, ['format-insert'])
  assert.equal(rejected.state.calls.length, 1, '拒绝后不得重试')
})

test('执行：通道缺失 → 返回 false 且只 warn；noop 不产生任何调用', () => {
  const warnings = []
  assert.equal(session.runFormatPlan(plan('bold', '', 0), { setDraft() {} }, [], (key) => warnings.push(key)), false)
  assert.deepEqual(warnings, ['format-channel'])

  const { state, actions } = createActions({ draft: 'abc', start: 0, end: 0 })
  const warnings2 = []
  assert.equal(session.runFormatPlan({ kind: 'noop' }, actions, [], (key) => warnings2.push(key)), false)
  assert.equal(state.calls.length, 0)
  assert.deepEqual(warnings2, [])
})

test('执行：拒绝含引用的选区 → 不调用 insertText，warn 一次', () => {
  const { state, actions } = createActions({ draft: 'ab FILE', start: 0, end: 7 })
  const occurrences = [{ offset: 3, length: 4, label: 'F', source: 'file', ref: 'x' }]
  const warnings = []
  const planned = plan('bold', state.draft, 0, 7, { occurrences })
  assert.equal(session.runFormatPlan(planned, actions, occurrences, (key) => warnings.push(key)), false)
  assert.equal(state.calls.length, 0)
  assert.deepEqual(warnings, ['format-refuse-chip'])
})

test('执行：captureInsertion 不可用（旧宿主）时静默失败', () => {
  const warnings = []
  const actions = { insertText() { return true } }
  assert.equal(session.runFormatPlan(plan('bold', 'a', 0), actions, [], (key) => warnings.push(key)), false)
  assert.equal(session.captureInsertionSpan(actions), null)
  assert.equal(session.captureInsertionSpan(null), null)
})

/* ------------------------------------------------------------------ */
/* 文案                                                                 */
/* ------------------------------------------------------------------ */

test('文案：中英文案齐全（9 个按钮），无选区不再有占位文案（链接只保留 url），resolveFormatCopy 跟随 document.lang', () => {
  for (const copy of [ZH, EN]) {
    assert.equal(typeof copy.group, 'string')
    for (const action of session.TOOL_ACTIONS) {
      assert.equal(typeof copy.tools[action].label, 'string', action + ' 缺少 label')
      assert.equal(typeof copy.tools[action].hint, 'string', action + ' 缺少 hint')
      assert.ok(copy.tools[action].label.length > 0)
      assert.ok(copy.tools[action].hint.length > 0)
    }
    // 无选区插入的是空标记对，没有可本地化的占位文案；链接只保留 URL 占位。
    assert.equal(typeof copy.placeholders.url, 'string')
    assert.ok(copy.placeholders.url.length > 0)
    for (const key of ['bold', 'italic', 'code', 'link']) {
      assert.equal(copy.placeholders[key], undefined, '无选区已改为空标记，不应再保留占位文案 ' + key)
    }
  }
  const zhSession = createMarkdownSession({ React: null, document: { documentElement: { lang: 'zh-CN' } } })
  assert.equal(zhSession.resolveFormatCopy().tools.bold.label, '粗体')
  const enSession = createMarkdownSession({ React: null, document: { documentElement: { lang: 'en-US' } } })
  assert.equal(enSession.resolveFormatCopy().tools.bold.label, 'Bold')
})

test('文案：空标记插入与语言无关（英文环境同样插入空标记对）', () => {
  const english = createMarkdownSession({ React: null, document: { documentElement: { lang: 'en' } } })
  const planned = english.planFormat('bold', { draft: '', start: 0, end: 0, copy: english.resolveFormatCopy() })
  assert.deepEqual(planned, { kind: 'affix', start: 0, closing: '**', opening: '**' })
  const link = english.planFormat('link', { draft: '', start: 0, end: 0, copy: english.resolveFormatCopy() })
  assert.deepEqual(link, { kind: 'affix', start: 0, closing: '](url)', opening: '[' })
})
