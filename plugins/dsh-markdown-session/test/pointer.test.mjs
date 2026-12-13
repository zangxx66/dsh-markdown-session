/**
 * dsh-markdown-session — 真实指针路径（CDP）验收。
 *
 * 为什么需要这一层：合成 PointerEvent + button.click() 无法证明「真实鼠标能从代码
 * 中心走到几百 px 外的复制按钮」。这里用 Chrome DevTools Protocol 的
 * Input.dispatchMouseEvent 按真实步长（≥20 步、每步 16-28ms）移动指针，逐步断言
 * 按钮可见，最后真实鼠标按下/抬起完成复制；覆盖「代码后有正文」「行尾代码」
 * 与助手浮动按钮三种布局，并验证助手浮动按钮的键盘入口（Tab 聚焦 + Enter）。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = join(ROOT, 'test/.tmp')

function findChrome() {
  const candidates = [
    process.env.DSH_CHROME_PATH,
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

const CHROME = findChrome()
const SKIP_REASON = CHROME === null ? '未找到 Chrome（设置 DSH_CHROME_PATH 后可跑真实指针用例）' : false

function chromeArgs(profile) {
  return [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--mute-audio',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--remote-debugging-port=0',
    '--window-size=1100,900',
    '--user-data-dir=' + profile,
  ]
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 一次性 HTTP GET（agent:false，避免 keep-alive 连接把测试进程挂住）。 */
function httpJson(port, path) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path, method: 'GET', agent: false }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => {
        try { resolve(JSON.parse(body)) } catch (error) { reject(error) }
      })
    })
    request.on('error', reject)
    request.setTimeout(5000, () => request.destroy(new Error('DevTools HTTP 超时')))
    request.end()
  })
}

function waitForDevTools(child) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('Chrome 未输出 DevTools URL: ' + buffer.slice(-800))), 20000)
    child.stderr.on('data', (chunk) => {
      buffer += chunk.toString()
      const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error('Chrome 提前退出（code=' + code + '）：' + buffer.slice(-800)))
    })
  })
}

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const pending = new Map()
    let nextId = 0
    socket.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(event.data) } catch (error) { return }
      if (!message.id) return
      const waiter = pending.get(message.id)
      if (!waiter) return
      pending.delete(message.id)
      if (message.error) waiter.reject(new Error(waiter.method + ': ' + JSON.stringify(message.error)))
      else waiter.resolve(message.result)
    })
    socket.addEventListener('open', () => {
      resolve({
        send(method, params) {
          return new Promise((res, rej) => {
            nextId += 1
            const id = nextId
            pending.set(id, { resolve: res, reject: rej, method })
            socket.send(JSON.stringify({ id, method, params: params || {} }))
          })
        },
        close() {
          return new Promise((done) => {
            if (socket.readyState === 3) { done(); return }
            let settled = false
            const finish = () => { if (!settled) { settled = true; done() } }
            socket.addEventListener('close', finish)
            try { socket.close() } catch (error) { finish() }
            setTimeout(finish, 1000)
          })
        },
      })
    })
    socket.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')))
  })
}

async function evaluate(client, expression) {
  const result = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (result.exceptionDetails) throw new Error('页面 JS 异常: ' + JSON.stringify(result.exceptionDetails))
  return result.result.value
}

async function mouseMove(client, x, y) {
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 })
}

async function mouseClick(client, x, y) {
  await mouseMove(client, x, y)
  await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
}

const pointerInfo = (key) => 'window.__pointerInfo(' + JSON.stringify(key) + ')'

test('真实鼠标从代码走到复制按钮：全程可见且能真实点到并复制（用户两布局 + 助手浮动层）', { skip: SKIP_REASON }, async () => {
  mkdirSync(TMP, { recursive: true })
  const profile = join(TMP, 'chrome-pointer-' + process.pid)
  rmSync(profile, { recursive: true, force: true })
  mkdirSync(profile, { recursive: true })
  const url = pathToFileURL(join(ROOT, 'test/fixtures/pointer.html')).href
  // detached：失败/结束时可以按进程组清理 Chrome 的 renderer/GPU 子进程；
  // 否则子进程会继承 stderr 管道，node:test 等不到句柄释放而长时间挂起。
  const child = spawn(CHROME, [...chromeArgs(profile), url], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  child.unref()
  let client = null
  try {
    const devtoolsWs = await waitForDevTools(child)
    const port = new URL(devtoolsWs).port
    let page = null
    for (let attempt = 0; attempt < 40 && page === null; attempt++) {
      const targets = await httpJson(port, '/json/list')
      page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl) || null
      if (page === null) await sleep(100)
    }
    assert.ok(page, '找不到可调试的页面目标')
    client = await connectCdp(page.webSocketDebuggerUrl)
    await client.send('Runtime.enable')
    let ready = false
    for (let attempt = 0; attempt < 200 && !ready; attempt++) {
      ready = await evaluate(client, 'window.__ready === true').catch(() => false)
      if (!ready) await sleep(50)
    }
    assert.equal(ready, true, 'fixture 页面未就绪')

    async function runPath(key, expected) {
      const initial = await evaluate(client, pointerInfo(key))
      assert.equal(initial.visible, false, key + '：初始不应显示按钮')
      await mouseMove(client, initial.codeCenter.x, initial.codeCenter.y)
      await sleep(60)
      const hovered = await evaluate(client, pointerInfo(key))
      assert.equal(hovered.visible, true, key + '：悬停代码后按钮未显形')

      const start = initial.codeCenter
      const end = hovered.buttonCenter
      const dx = end.x - start.x
      const dy = end.y - start.y
      const distance = Math.hypot(dx, dy)
      const steps = Math.max(20, Math.ceil(distance / 20))
      for (let step = 1; step <= steps; step++) {
        const ratio = step / steps
        await mouseMove(client, start.x + dx * ratio, start.y + dy * ratio)
        await sleep(16 + (step % 2) * 12)
        const live = await evaluate(client, pointerInfo(key))
        assert.equal(live.visible, true, key + '：真实指针路径第 ' + step + '/' + steps + ' 步按钮已隐藏')
      }

      const atButton = await evaluate(client, pointerInfo(key))
      assert.equal(atButton.visible, true, key + '：到达按钮时不可见')
      assert.equal(atButton.hit, true, key + '：按钮不可命中（elementFromPoint 不是按钮）')
      await mouseClick(client, atButton.buttonCenter.x, atButton.buttonCenter.y)
      await sleep(120)
      const copied = await evaluate(client, pointerInfo(key))
      assert.equal(copied.clipboard[copied.clipboard.length - 1], expected, key + '：真实点击复制的不是代码原文')
      assert.equal(copied.visible, true, key + '：复制反馈期间按钮应保持可见')
      return { distance, steps }
    }

    const midline = await runPath('midline', 'npm run build')
    const lineend = await runPath('lineend', 'dsh-graph')
    const assistant = await runPath('assistant', 'assistant-code')
    assert.ok(midline.distance > 300, '中段行内代码→按钮距离异常（应体现长路径）：' + midline.distance)
    assert.ok(lineend.distance < 80, '行尾代码的按钮没有紧贴代码：' + lineend.distance)

    // 助手浮动按钮的键盘入口：Tab 聚焦 → 显形 → Enter 复制。
    const label = await evaluate(client, 'window.__focusFloating()')
    await sleep(60)
    const focused = await evaluate(client, pointerInfo('assistant'))
    assert.equal(focused.visible, true, '键盘聚焦后浮动按钮未显形')
    assert.equal(focused.tabindex, '0', '浮动按钮必须进入 tab 序')
    assert.ok(String(label).indexOf('assistant-code') >= 0, '键盘入口未定位到行内代码：' + label)
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    })
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    })
    await sleep(150)
    const keyboardCopied = await evaluate(client, pointerInfo('assistant'))
    assert.equal(keyboardCopied.clipboard[keyboardCopied.clipboard.length - 1], 'assistant-code', '键盘 Enter 未完成复制')
    process.stdout.write('[pointer-cdp] midline=' + midline.steps + ' steps/' + Math.round(midline.distance) + 'px'
      + ' lineend=' + lineend.steps + ' steps/' + Math.round(lineend.distance) + 'px'
      + ' assistant=' + assistant.steps + ' steps/' + Math.round(assistant.distance) + 'px\n')
  } finally {
    try { if (client !== null) await client.close() } catch (error) { /* 已关闭 */ }
    try { child.stderr.destroy() } catch (error) { /* 已销毁 */ }
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
      try { child.kill('SIGKILL') } catch (ignored) { /* 已退出 */ }
    }
    await new Promise((done) => {
      let settled = false
      const finish = () => { if (!settled) { settled = true; done() } }
      if (child.exitCode !== null || child.signalCode !== null) { finish(); return }
      child.once('exit', finish)
      setTimeout(finish, 2000)
    })
    rmSync(profile, { recursive: true, force: true })
  }
})
