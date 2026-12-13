/**
 * dsh-markdown-session — 极简 DOM 桩（只服务复制按钮单测，不是浏览器模拟器）。
 *
 * 为什么不用 jsdom：仓库刻意保持零测试依赖；复制按钮逻辑只需要元素树、属性、
 * 少量选择器（tag / [attr] / [attr="value"] / .class / 逗号列表）与 getBoundingClientRect。
 * 这里实现的就是这些面，且明确不支持后代组合选择器（返回空匹配），避免把桩写成
 * 半个浏览器后产生「桩里通过、真机不通过」的假绿。
 */

function normalizeAttributeName(name) {
  return String(name).toLowerCase()
}

class StubText {
  constructor(document, value) {
    this.ownerDocument = document
    this.nodeType = 3
    this.nodeValue = String(value)
    this.parentNode = null
  }

  get parentElement() {
    return this.parentNode !== null && this.parentNode.nodeType === 1 ? this.parentNode : null
  }

  get textContent() { return this.nodeValue }
  set textContent(value) { this.nodeValue = String(value) }
}

class StubComment {
  constructor(document, value) {
    this.ownerDocument = document
    this.nodeType = 8
    this.nodeValue = String(value)
    this.parentNode = null
  }
}

class StubNode {
  constructor(document, nodeType) {
    this.ownerDocument = document
    this.nodeType = nodeType
    this.parentNode = null
    this.childNodes = []
  }

  get parentElement() {
    return this.parentNode !== null && this.parentNode.nodeType === 1 ? this.parentNode : null
  }

  get firstChild() { return this.childNodes.length > 0 ? this.childNodes[0] : null }
  get lastChild() { return this.childNodes.length > 0 ? this.childNodes[this.childNodes.length - 1] : null }

  get nextSibling() {
    if (this.parentNode === null) return null
    const index = this.parentNode.childNodes.indexOf(this)
    return index >= 0 && index + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[index + 1] : null
  }

  get previousSibling() {
    if (this.parentNode === null) return null
    const index = this.parentNode.childNodes.indexOf(this)
    return index > 0 ? this.parentNode.childNodes[index - 1] : null
  }

  appendChild(node) {
    this._adopt(node)
    this.childNodes.push(node)
    return node
  }

  insertBefore(node, reference) {
    if (reference === null || reference === undefined) return this.appendChild(node)
    const index = this.childNodes.indexOf(reference)
    if (index < 0) throw new Error('insertBefore: reference is not a child')
    this._adopt(node)
    this.childNodes.splice(index, 0, node)
    return node
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node)
    if (index < 0) throw new Error('removeChild: node is not a child')
    this.childNodes.splice(index, 1)
    node.parentNode = null
    return node
  }

  contains(node) {
    let cursor = node
    while (cursor !== null && cursor !== undefined) {
      if (cursor === this) return true
      cursor = cursor.parentNode
    }
    return false
  }

  get textContent() {
    let out = ''
    for (const child of this.childNodes) {
      if (child.nodeType === 3) out += child.nodeValue
      else if (child.nodeType === 1) out += child.textContent
    }
    return out
  }

  set textContent(value) {
    this.childNodes = []
    if (value !== '' && value !== null && value !== undefined) {
      this.appendChild(new StubText(this.ownerDocument, value))
    }
  }

  _adopt(node) {
    if (node === null || node === undefined) throw new Error('cannot append null')
    if (node.parentNode !== null) node.parentNode.removeChild(node)
    node.parentNode = this
  }
}

class StubElement extends StubNode {
  constructor(document, tagName) {
    super(document, 1)
    this.tagName = String(tagName).toUpperCase()
    this.nodeName = this.tagName
    this.attributes = new Map()
    this.style = {}
    this._innerHTML = ''
    this._rect = null
    this._listeners = []
    this.value = ''
  }

  get className() { return this.getAttribute('class') || '' }
  set className(value) { this.setAttribute('class', value) }

  get children() { return this.childNodes.filter((node) => node.nodeType === 1) }

  setAttribute(name, value) {
    this.attributes.set(normalizeAttributeName(name), String(value))
  }

  getAttribute(name) {
    const key = normalizeAttributeName(name)
    return this.attributes.has(key) ? this.attributes.get(key) : null
  }

  hasAttribute(name) {
    return this.attributes.has(normalizeAttributeName(name))
  }

  removeAttribute(name) {
    this.attributes.delete(normalizeAttributeName(name))
  }

  get innerHTML() { return this._innerHTML }
  set innerHTML(value) {
    this._innerHTML = String(value)
    this.childNodes = []
  }

  /** 测试脚本用：设置这个元素的 getBoundingClientRect 返回值。 */
  setRect(rect) {
    this._rect = Object.assign({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }, rect)
    this._rect.x = this._rect.left
    this._rect.y = this._rect.top
    if (this._rect.right === 0 && this._rect.width > 0) this._rect.right = this._rect.left + this._rect.width
    if (this._rect.bottom === 0 && this._rect.height > 0) this._rect.bottom = this._rect.top + this._rect.height
  }

  getBoundingClientRect() {
    return this._rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }
  }

  focus() { this.ownerDocument.activeElement = this }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null }
  select() {}
  setSelectionRange() {}

  matches(selector) {
    const groups = parseSelector(selector)
    if (groups === null) return false
    return groups.some((compound) => matchesCompound(this, compound))
  }

  closest(selector) {
    let cursor = this
    while (cursor !== null && cursor !== undefined) {
      if (cursor.nodeType === 1 && cursor.matches(selector)) return cursor
      cursor = cursor.parentNode
    }
    return null
  }

  querySelector(selector) {
    const matches = this.querySelectorAll(selector)
    return matches.length > 0 ? matches[0] : null
  }

  querySelectorAll(selector) {
    const groups = parseSelector(selector)
    if (groups === null) return []
    const out = []
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue
        if (groups.some((compound) => matchesCompound(child, compound))) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  addEventListener(type, handler) {
    this._listeners.push({ type, handler })
  }

  removeEventListener(type, handler) {
    this._listeners = this._listeners.filter((entry) => !(entry.type === type && entry.handler === handler))
  }
}

class StubDocument extends StubNode {
  constructor() {
    super(null, 9)
    this.ownerDocument = this
    this.timers = null
    this.listeners = new Map()
    this.warnings = []
    this.activeElement = null
    this.execCommand = undefined
    this.documentElement = new StubElement(this, 'html')
    this.documentElement.setAttribute('lang', 'zh-CN')
    // 真实 DOM 里 HTMLElement.lang 反射 lang 属性；插件按属性值本地化。
    this.documentElement.lang = 'zh-CN'
    this.head = new StubElement(this, 'head')
    this.body = new StubElement(this, 'body')
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }

  createElement(tagName) { return new StubElement(this, tagName) }
  createElementNS(namespaceURI, tagName) { return new StubElement(this, tagName) }
  createTextNode(value) { return new StubText(this, value) }
  createComment(value) { return new StubComment(this, value) }

  /** 默认没有选区；测试需要时可覆盖。 */
  getSelection() { return null }

  querySelector(selector) {
    const matches = this.querySelectorAll(selector)
    return matches.length > 0 ? matches[0] : null
  }

  querySelectorAll(selector) {
    const groups = parseSelector(selector)
    if (groups === null) return []
    const out = []
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue
        if (groups.some((compound) => matchesCompound(child, compound))) out.push(child)
        walk(child)
      }
    }
    walk(this.documentElement)
    return out
  }

  addEventListener(type, handler, capture) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push({ handler, capture: capture === true })
  }

  removeEventListener(type, handler, capture) {
    const entries = this.listeners.get(type)
    if (!entries) return
    const next = entries.filter((entry) => !(entry.handler === handler && entry.capture === (capture === true)))
    if (next.length === 0) this.listeners.delete(type)
    else this.listeners.set(type, next)
  }

  listenerCount() {
    let count = 0
    for (const entries of this.listeners.values()) count += entries.length
    return count
  }

  /** 模拟事件派发：只按注册顺序调用监听器（不区分捕获/冒泡，桩里够用）。 */
  fire(type, event) {
    const entries = this.listeners.get(type) || []
    for (const entry of entries.slice()) {
      entry.handler(event)
    }
  }
}

/* ------------------------------------------------------------------ */
/* 选择器（只支持复制按钮实际使用的形态；不支持就返回空匹配，不假装支持） */
/* ------------------------------------------------------------------ */

const PARSE_CACHE = new Map()

function parseSelector(selector) {
  const text = String(selector)
  if (PARSE_CACHE.has(text)) return PARSE_CACHE.get(text)
  let result = []
  const parts = text.split(',')
  for (const rawPart of parts) {
    const part = rawPart.trim()
    if (part === '') { result = null; break }
    // 后代/子代/兄弟组合与伪类：桩不实现 → 整个选择器视为不支持。
    const withoutAttributeValues = part.replace(/\[[^\]]*\]/g, '[]')
    if (/\s|[>+~:]/.test(withoutAttributeValues)) { result = null; break }
    const compound = { tag: null, attributes: [], classes: [] }
    let cursor = part
    const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*|\*)/.exec(cursor)
    if (tagMatch !== null) {
      if (tagMatch[1] !== '*') compound.tag = tagMatch[1].toUpperCase()
      cursor = cursor.slice(tagMatch[0].length)
    }
    let guard = 0
    while (cursor.length > 0) {
      guard += 1
      if (guard > 20) { result = null; break }
      const classMatch = /^\.([a-zA-Z0-9_-]+)/.exec(cursor)
      if (classMatch !== null) {
        compound.classes.push(classMatch[1])
        cursor = cursor.slice(classMatch[0].length)
        continue
      }
      const attrMatch = /^\[\s*([a-zA-Z0-9_:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*)?\]/.exec(cursor)
      if (attrMatch !== null) {
        const value = attrMatch[2] !== undefined ? attrMatch[2] : attrMatch[3] !== undefined ? attrMatch[3] : attrMatch[4]
        compound.attributes.push({ name: normalizeAttributeName(attrMatch[1]), value: value === undefined ? null : value })
        cursor = cursor.slice(attrMatch[0].length)
        continue
      }
      result = null
      break
    }
    if (result === null) break
    result.push(compound)
  }
  PARSE_CACHE.set(text, result)
  return result
}

function matchesCompound(element, compound) {
  if (compound.tag !== null && element.tagName !== compound.tag) return false
  for (const className of compound.classes) {
    const classAttribute = element.getAttribute('class') || ''
    if (classAttribute.split(/\s+/).indexOf(className) < 0) return false
  }
  for (const attribute of compound.attributes) {
    if (!element.hasAttribute(attribute.name)) return false
    if (attribute.value !== null && element.getAttribute(attribute.name) !== attribute.value) return false
  }
  return true
}

/* ------------------------------------------------------------------ */
/* 工厂                                                                 */
/* ------------------------------------------------------------------ */

export function createDom() {
  const document = new StubDocument()
  const window = {
    document,
    innerWidth: 1200,
    innerHeight: 800,
    navigator: { clipboard: null },
    console: {
      warn(...args) { document.warnings.push(args.join(' ')) },
    },
    getComputedStyle() { return { textOverflow: 'clip', paddingTop: '0px' } },
  }
  return { document, window }
}

export function createTimers() {
  let nextId = 0
  const pending = new Map()
  return {
    setTimeout(handler) {
      nextId += 1
      pending.set(nextId, handler)
      return nextId
    },
    clearTimeout(id) { pending.delete(id) },
    pendingCount() { return pending.size },
    runAll() {
      const entries = Array.from(pending.entries())
      pending.clear()
      for (const entry of entries) entry[1]()
    },
  }
}

export function element(document, tagName, attributes, text) {
  const node = document.createElement(tagName)
  if (attributes !== null && attributes !== undefined) {
    for (const name of Object.keys(attributes)) node.setAttribute(name, attributes[name])
  }
  if (text !== undefined) node.textContent = text
  return node
}

/** 用于断言「结构逐字节还原」的快速快照（标签/属性/文本）。 */
export function snapshot(node) {
  if (node === null || node === undefined) return ''
  if (node.nodeType === 3) return JSON.stringify(node.nodeValue)
  if (node.nodeType === 8) return '<!--' + node.nodeValue + '-->'
  const attributes = []
  for (const name of Array.from(node.attributes.keys()).sort()) {
    attributes.push(name + '=' + JSON.stringify(node.getAttribute(name)))
  }
  const children = node.childNodes.map((child) => snapshot(child)).join('')
  return '<' + node.tagName.toLowerCase()
    + (attributes.length > 0 ? ' ' + attributes.join(' ') : '')
    + '>' + children + '</' + node.tagName.toLowerCase() + '>'
}
