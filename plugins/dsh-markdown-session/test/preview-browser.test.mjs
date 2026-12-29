/**
 * dsh-markdown-session — composer 格式工具栏 + Write / Preview 真浏览器验收（无头 Chrome）。
 *
 * 跑的是**真实 client.js**（真 marked / 真 DOMPurify / 真组件 / 真 CSS）+ 复刻上游
 * composer 语义锚点的夹具页，唯一的替身是 React（夹具内手写运行时）。
 *
 * 判据映射：
 *   1 工具栏 9 按钮 + 右侧切换 / 键盘可达    → '默认 Write' + '键盘可达' + '几何'
 *   2 GFM + 白名单 HTML 渲染规则一致       → '进入 Preview' + '预览样式同源'
 *   3 插入 / 包裹 / 行前缀 / 标题循环       → '无选区插入' + '标题循环' + '有选区包裹' + '行前缀 toggle'
 *   4 空草稿空态、不残留旧内容             → '空草稿进入 Preview'
 *   5 往返草稿逐字符一致 / 工具栏与让位恢复  → 'Preview → Write'
 *   6 XSS 负向                             → 'XSS 负向'
 *   7 卸载完全可逆                         → '卸载可逆'
 *   9 目视证据（截图）                     → 工具栏浅/深色 + 插入后 + 空态 + Preview 隐藏
 *
 * 找不到 Chrome 时跳过（而不是失败），并打印原因。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = join(ROOT, 'test/.tmp')
const ARTIFACTS = join(ROOT, 'test/artifacts')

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
const SKIP_REASON = CHROME === null ? '未找到 Chrome（设置 DSH_CHROME_PATH 后可跑真浏览器用例）' : false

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
    '--user-data-dir=' + profile,
  ]
}

function freshProfile(name) {
  const profile = join(TMP, 'chrome-preview-' + name + '-' + process.pid)
  rmSync(profile, { recursive: true, force: true })
  mkdirSync(profile, { recursive: true })
  return profile
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

test('composer 格式工具栏真浏览器验收：结构 / 插入 / 包裹 / 行前缀 / 标题 / 预览联动 / XSS / 卸载', { skip: SKIP_REASON }, () => {
  mkdirSync(TMP, { recursive: true })
  const profile = freshProfile('suite')
  const harness = pathToFileURL(join(ROOT, 'test/fixtures/preview.html')).href
  const stdout = execFileSync(CHROME, [
    ...chromeArgs(profile),
    '--virtual-time-budget=20000',
    '--window-size=1100,900',
    '--dump-dom',
    harness,
  ], { encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  rmSync(profile, { recursive: true, force: true })

  const match = stdout.match(/<pre id="e2e-results"[^>]*>([\s\S]*?)<\/pre>/)
  assert.ok(match, '页面没有输出 e2e-results（脚本可能未执行）')
  const payload = decodeHtmlEntities(match[1]).trim()
  let summary
  try {
    summary = JSON.parse(payload)
  } catch (error) {
    assert.fail('e2e-results JSON 解析失败: ' + payload.slice(0, 400))
  }
  const failures = (summary.results || []).filter((item) => !item.ok)
  assert.equal(failures.length, 0, '失败用例:\n' + failures.map((item) => item.name + ' => ' + item.error).join('\n'))
  assert.ok(summary.total >= 15, 'E2E 断言数量异常: ' + summary.total)
  assert.ok(summary.toolbarHeight > 0, '工具栏高度必须可测: ' + summary.toolbarHeight)
  assert.ok(summary.shortPreviewHeight > 0, '单行草稿的预览高度必须可测: ' + summary.shortPreviewHeight)
  assert.ok(summary.shortBodyHeight > 0, '单行草稿的正文高度必须可测: ' + summary.shortBodyHeight)
  assert.ok(summary.previewHeadHeight > 0, 'Preview 浮动头部高度必须可测: ' + summary.previewHeadHeight)
  assert.ok(
    Math.abs(summary.previewHeadHeight - summary.toolbarHeight) <= 0.5,
    'Preview 浮动头部必须与 Write 工具栏等高: head=' + summary.previewHeadHeight + ' toolbar=' + summary.toolbarHeight
  )
  assert.ok(summary.roundTripScenarios >= 6, 'Write↔Preview 几何一致场景必须实际跑过（单行/多行/长草稿/空预览/带附件）: ' + summary.roundTripScenarios)
  process.stdout.write('[composer-toolbar-e2e] checks=' + summary.total + ' theme=' + summary.theme + ' toolbarHeight=' + summary.toolbarHeight
    + ' previewHeadHeight=' + summary.previewHeadHeight
    + ' shortPanel=' + summary.shortPreviewHeight + ' shortBody=' + summary.shortBodyHeight
    + ' attachmentBand=' + summary.attachmentBand + ' attachmentPanelTop=' + summary.attachmentPanelTop
    + ' roundTripScenarios=' + summary.roundTripScenarios + '\n')
})

test('composer 格式工具栏视觉证据：工具栏浅/深色 + 插入后 + 空态 + Preview 隐藏', { skip: SKIP_REASON }, () => {
  mkdirSync(ARTIFACTS, { recursive: true })
  const shots = [
    { name: 'composer-toolbar-light.png', query: '?mode=write&theme=light', theme: 'light' },
    { name: 'composer-toolbar-dark.png', query: '?mode=write&theme=dark', theme: 'dark' },
    { name: 'composer-toolbar-format.png', query: '?mode=write&theme=light&format=1', theme: 'light-format' },
    { name: 'composer-toolbar-empty.png', query: '?mode=write&theme=light&empty=1', theme: 'light-empty' },
    { name: 'composer-toolbar-attachments.png', query: '?mode=write&theme=light&attachments=1', theme: 'light-attachments' },
    { name: 'composer-preview-light.png', query: '?mode=preview&theme=light', theme: 'light' },
    { name: 'composer-preview-short.png', query: '?mode=preview&theme=light&short=1', theme: 'light-short' },
    { name: 'composer-preview-attachments.png', query: '?mode=preview&theme=light&attachments=1', theme: 'light-preview-attachments' },
    { name: 'composer-preview-dark.png', query: '?mode=preview&theme=dark', theme: 'dark' },
    { name: 'composer-preview-empty.png', query: '?mode=preview&theme=light&empty=1', theme: 'light' },
    { name: 'composer-preview-typography-light.png', query: '?mode=preview&theme=light&typography=1', theme: 'light-typography' },
    { name: 'composer-preview-typography-dark.png', query: '?mode=preview&theme=dark&typography=1', theme: 'dark-typography' },
  ]
  // 截图是提交进仓库的证据：默认只在缺图时生成，避免每次跑测试都改动被跟踪的二进制文件。
  // 需要刷新视觉证据时显式 DSH_PREVIEW_SHOTS=1 npm test。
  const regenerate = process.env.DSH_PREVIEW_SHOTS === '1'
  const outputs = []
  for (const shot of shots) {
    const target = join(ARTIFACTS, shot.name)
    if (regenerate || !existsSync(target)) {
      const profile = freshProfile('shot-' + shot.theme + '-' + shot.name.length)
      rmSync(target, { force: true })
      const url = pathToFileURL(join(ROOT, 'test/fixtures/preview.html')).href + shot.query
      execFileSync(CHROME, [
        ...chromeArgs(profile),
        '--virtual-time-budget=6000',
        '--window-size=1100,760',
        '--screenshot=' + target,
        url,
      ], { encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      rmSync(profile, { recursive: true, force: true })
    }
    assert.ok(existsSync(target), '截图未生成: ' + target)
    const buffer = readFileSync(target)
    assert.ok(buffer.length > 10 * 1024, '截图体积异常: ' + buffer.length)
    assert.equal(buffer.readUInt32BE(0), 0x89504e47, '不是 PNG')
    assert.equal(buffer.readUInt32BE(16), 1100, '截图宽度异常')
    assert.ok(buffer.readUInt32BE(20) >= 600, '截图高度异常')
    outputs.push(shot.name + '=' + buffer.length + 'B' + (regenerate ? '(regenerated)' : ''))
  }
  process.stdout.write('[composer-toolbar-visual] ' + outputs.join(' ') + '\n')
})
