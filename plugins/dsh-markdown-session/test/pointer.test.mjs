/**
 * dsh-markdown-session — 代码块复制 · 真实鼠标/键盘（CDP）验收。
 *
 * 2026-12-15 范围修订后只验证围栏代码块：
 *   - 用户消息（插件包裹的 .dsh-md-copy-block）与助手消息（上游 CodeToolbar 改造成 GitHub 观感）
 *     都只 hover 显形右上角一个复制图标；
 *   - `Input.dispatchMouseEvent` 悬停代码块后按 ≥20 步、每步 16-28ms 移到图标并真实按下/抬起复制；
 *   - 助手行内代码悬停不出现任何按钮/浮层；`Input.dispatchKeyEvent` 真实 Tab 聚焦复制按钮
 *     （`:focus-visible` 显形）+ Enter 复制，用户/助手一致。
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

async function pressEnter(client) {
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  })
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  })
}

test('真实鼠标：代码块 hover 显形复制图标 → 真实点击复制（用户与助手一致）；行内代码无复制入口', { skip: SKIP_REASON }, async () => {
  mkdirSync(TMP, { recursive: true })
  const profile = join(TMP, 'chrome-pointer-' + process.pid)
  rmSync(profile, { recursive: true, force: true })
  mkdirSync(profile, { recursive: true })
  const url = pathToFileURL(join(ROOT, 'test/fixtures/pointer.html')).href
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

    async function runBlock(key) {
      const initial = await evaluate(client, pointerInfo(key))
      assert.equal(initial.visible, false, key + '：初始不应显示复制图标')
      await mouseMove(client, initial.codeCenter.x, initial.codeCenter.y)
      await sleep(220)
      const hovered = await evaluate(client, pointerInfo(key))
      assert.equal(hovered.visible, true, key + '：悬停代码块后复制图标未显形')
      assert.equal(hovered.pointerEvents, 'auto', key + '：显形后按钮应可点击')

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
        assert.equal(live.visible, true, key + '：真实指针路径第 ' + step + '/' + steps + ' 步复制图标已隐藏')
      }

      const atButton = await evaluate(client, pointerInfo(key))
      assert.equal(atButton.visible, true, key + '：到达按钮时不可见')
      assert.equal(atButton.hit, true, key + '：按钮不可命中（elementFromPoint 不是按钮）')
      await mouseClick(client, atButton.buttonCenter.x, atButton.buttonCenter.y)
      await sleep(150)
      const copied = await evaluate(client, pointerInfo(key))
      const last = copied.clipboard[copied.clipboard.length - 1]
      assert.equal(last, 'const x = 1', key + '：真实点击复制的不是代码原文')
      assert.equal(copied.visible, true, key + '：复制反馈期间按钮应保持可见')

      await mouseMove(client, 5, 5)
      // 用户消息的 ✓ 反馈要停留 1.4s，反馈结束后才隐藏；轮询等待而非固定 sleep。
      let hidden = false
      for (let attempt = 0; attempt < 30; attempt++) {
        await sleep(100)
        const away = await evaluate(client, pointerInfo(key))
        if (!away.visible) { hidden = true; break }
      }
      assert.equal(hidden, true, key + '：指针离开代码块后复制图标未隐藏（反馈结束后）')
      return { distance, steps }
    }

    const userResult = await runBlock('user')
    const assistantResult = await runBlock('assistant')

    // 行内代码没有任何复制入口/浮层；悬停也会不产生插件按钮。
    const inlineBefore = await evaluate(client, 'window.__inlineInfo()')
    assert.equal(inlineBefore.pluginButtons, 1, '插件只应注入用户代码块的 1 个按钮')
    assert.equal(inlineBefore.layers, 0, '不应存在 body 浮动层')
    assert.equal(inlineBefore.inlineButtons, 0, '助手行内代码不应有复制按钮')
    await mouseMove(client, inlineBefore.inlineCenter.x, inlineBefore.inlineCenter.y)
    await sleep(220)
    const inlineAfter = await evaluate(client, 'window.__inlineInfo()')
    assert.equal(inlineAfter.pluginButtons, 1, '悬停行内代码不应出现复制按钮')
    assert.equal(inlineAfter.layers, 0, '悬停行内代码不应出现浮层')
    assert.equal(inlineAfter.inlineButtons, 0)
    assert.deepEqual(inlineAfter.clipboard, inlineBefore.clipboard, '悬停行内代码不应触发复制')

    // 键盘：真实 Tab 键聚焦复制按钮（:focus-visible 显形）→ Enter 复制（用户与助手都可用）。
    await evaluate(client, 'window.__blurActive()')
    async function pressTab() {
      await client.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9,
      })
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9,
      })
    }
    let active = await evaluate(client, 'window.__activeInfo()')
    if (active.key === null) {
      await pressTab()
      await sleep(180)
      active = await evaluate(client, 'window.__activeInfo()')
    }
    for (const key of ['user', 'assistant']) {
      let attempts = 0
      while (active.key !== key && attempts < 6) {
        await pressTab()
        await sleep(150)
        active = await evaluate(client, 'window.__activeInfo()')
        attempts += 1
      }
      assert.equal(active.key, key, 'Tab 未聚焦到 ' + key + ' 的复制按钮：' + JSON.stringify(active))
      assert.equal(active.opacity, '1', key + '：键盘聚焦后复制图标未显形（:focus-visible）')
      const before = await evaluate(client, pointerInfo(key))
      const beforeClicks = await evaluate(client, 'window.__copyClicks.length')
      await pressEnter(client)
      await sleep(200)
      const entered = await evaluate(client, pointerInfo(key))
      const afterClicks = await evaluate(client, 'window.__copyClicks.length')
      assert.equal(afterClicks, beforeClicks + 1, key + '：Enter 未触发按钮 click（clicks=' + afterClicks + ' active=' + JSON.stringify(await evaluate(client, 'window.__activeInfo()')) + '）')
      assert.equal(entered.clipboard.length, before.clipboard.length + 1, key + '：Enter 未触发复制')
      assert.equal(entered.clipboard[entered.clipboard.length - 1], 'const x = 1', key + '：Enter 复制内容不正确')
    }

    process.stdout.write('[pointer-cdp] user-block=' + userResult.steps + ' steps/' + Math.round(userResult.distance) + 'px'
      + ' assistant-block=' + assistantResult.steps + ' steps/' + Math.round(assistantResult.distance) + 'px'
      + ' inline-copy=absent keyboard-enter=ok\n')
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
