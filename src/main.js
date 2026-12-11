'use strict'
/**
 * dsh-shell —— DeepSeek Harness 的 Electron 外壳。
 *
 * 两种启动方式：
 *   ipc    （默认）复刻官方 Desktop 的私有凭据握手：父进程生成 32 字节随机凭据，
 *          经 Node IPC 交给子 Host，凭据只写进内存 session 的 cookie，页面 URL 里没有 token。
 *   token  （回退）拉起 `dsh web`，从输出抓 token URL 直接加载，走浏览器的 303 换 cookie 流程。
 *
 * 环境变量：
 *   DSH_SHELL_MODE=ipc|token|auto   （默认 auto：先 ipc，失败退 token）
 *   DSH_SHELL_PROFILE=<dir>         默认 $HOME/.dsh/profiles/web（含账号与插件），可用 runtime/profile 最小集
 *   DSH_SHELL_VERBOSE=1             把 Host 的输出打到 stdout
 */
const { app, BrowserWindow, shell, dialog, Tray, Menu, nativeImage, session } = require('electron')
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const path = require('node:path')
const fs = require('node:fs')

const ROOT = path.join(__dirname, '..')
const LAUNCHER = path.join(__dirname, 'host-launcher.mjs')
const RUNTIME_SCRIPT = path.join(ROOT, 'scripts', 'start-runtime.sh')
const ICON_PATH = path.join(ROOT, 'build', 'icon.png')
const PARTITION = 'dsh-shell' // 不带 persist: 前缀 = 纯内存分区，退出即销毁
const START_TIMEOUT_MS = 180_000
const TOKEN_URL_PATTERN = /dsh web:\s*(http:\/\/[^\s]+\?token=[^\s]+)/

const MODE = process.env.DSH_SHELL_MODE ?? 'auto'
const PROFILE_DIR = process.env.DSH_SHELL_PROFILE ?? path.join(app.getPath('home'), '.dsh', 'profiles', 'web')

let runtime = null
let mainWindow = null
let tray = null
let quitting = false
let runtimeLog = ''

function log(...args) {
  if (process.env.DSH_SHELL_VERBOSE) console.log('[dsh-shell]', ...args)
}

function appendLog(chunk) {
  runtimeLog = (runtimeLog + chunk.toString()).slice(-20_000)
  if (process.env.DSH_SHELL_VERBOSE) process.stdout.write(chunk)
}

function findNode() {
  const candidates = [
    process.env.DSH_SHELL_NODE,
    path.join(app.getPath('home'), '.local', 'bin', 'node'),
    '/usr/local/bin/node',
    '/usr/bin/node',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate } catch { /* 继续找 */ }
  }
  return 'node'
}

function stopRuntime() {
  if (!runtime || runtime.exitCode !== null) return
  try { runtime.send({ type: 'shutdown' }) } catch { /* 通道可能已断 */ }
  runtime.kill('SIGTERM')
  setTimeout(() => {
    if (runtime && runtime.exitCode === null) runtime.kill('SIGKILL')
  }, 5000).unref()
}

/** 私有 IPC 模式：拿到 { url, secret }，凭据全程不进 URL / argv / stdout / 磁盘。 */
function startIpcRuntime() {
  const secret = randomBytes(32).toString('base64url')
  const node = findNode()
  log('ipc 模式，node =', node, 'profile =', PROFILE_DIR)

  runtime = spawn(node, [LAUNCHER, PROFILE_DIR], {
    cwd: app.getPath('home'),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, DSH_SHELL: '1' },
  })
  runtime.stdout.on('data', appendLog)
  runtime.stderr.on('data', appendLog)

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`Host 启动超时（${START_TIMEOUT_MS / 1000}s）\n\n${runtimeLog}`))
    }, START_TIMEOUT_MS)

    const onMessage = (message) => {
      if (!message || typeof message !== 'object') return
      if (message.type === 'starting') {
        log('← starting，交付凭据')
        runtime.send({ type: 'desktop-auth', secret })
        return
      }
      if (message.type === 'ready') {
        cleanup()
        log('← ready', message.url)
        resolve({ url: message.url, secret })
        return
      }
      if (message.type === 'fatal') {
        cleanup()
        reject(new Error(`Host 启动失败：${message.message}\n\n${runtimeLog}`))
      }
    }
    const onExit = (code, signal) => {
      cleanup()
      reject(new Error(`Host 退出（code=${code} signal=${signal}）\n\n${runtimeLog}`))
    }
    function cleanup() {
      clearTimeout(timer)
      runtime?.off('message', onMessage)
      runtime?.off('exit', onExit)
    }

    runtime.on('message', onMessage)
    runtime.once('exit', onExit)
  })
}

/** token 回退模式：抓 dsh web 打印的一次性 URL。 */
function startTokenRuntime() {
  log('token 模式（回退）')
  runtime = spawn('bash', [RUNTIME_SCRIPT, '--port', '0'], {
    cwd: app.getPath('home'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DSH_SHELL: '1' },
  })

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`运行时启动超时（${START_TIMEOUT_MS / 1000}s）\n\n${runtimeLog}`))
    }, START_TIMEOUT_MS)

    const onData = (buf) => {
      appendLog(buf)
      const match = TOKEN_URL_PATTERN.exec(runtimeLog)
      if (!match) return
      cleanup()
      resolve({ url: match[1], secret: null })
    }
    const onExit = (code, signal) => {
      cleanup()
      reject(new Error(`运行时退出（code=${code} signal=${signal}）\n\n${runtimeLog}`))
    }
    function cleanup() {
      clearTimeout(timer)
      runtime?.stdout?.off('data', onData)
      runtime?.stderr?.off('data', onData)
      runtime?.off('exit', onExit)
    }

    runtime.stdout.on('data', onData)
    runtime.stderr.on('data', onData)
    runtime.once('exit', onExit)
  })
}

async function startRuntime() {
  if (MODE === 'token') return startTokenRuntime()
  if (MODE === 'ipc') return startIpcRuntime()
  try {
    return await startIpcRuntime()
  } catch (error) {
    log('ipc 模式失败，回退 token：', error instanceof Error ? error.message : error)
    stopRuntime()
    await new Promise((r) => setTimeout(r, 800))
    return startTokenRuntime()
  }
}

/** 把私有凭据放进内存 session 的 cookie jar —— 页面 WebSocket 才会自动带上它。 */
async function seedCredential(origin, secret) {
  const ses = session.fromPartition(PARTITION)
  await ses.cookies.set({
    url: origin,
    name: 'dsh-desktop-session',
    value: secret,
    httpOnly: true,
    secure: origin.startsWith('https:'),
    sameSite: 'strict',
  })
  log('凭据已写入内存分区 cookie')
}

function createTray() {
  const icon = nativeImage.createFromPath(ICON_PATH).resize({ width: 22, height: 22 })
  tray = new Tray(icon)
  tray.setToolTip('DeepSeek Harness')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示窗口', click: () => showWindow() },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() },
  ]))
  tray.on('click', () => showWindow())
}

function showWindow() {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function quitApp() {
  quitting = true
  app.quit()
}

async function createWindow(hostUrl) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'DeepSeek Harness',
    icon: ICON_PATH,
    backgroundColor: '#1b1b1f',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.once('ready-to-show', () => mainWindow.show())

  mainWindow.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    mainWindow.hide()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http:') || url.startsWith('https:')) shell.openExternal(url)
    return { action: 'deny' }
  })

  // 调试期：把渲染进程的报错和加载结果打到 stdout
  if (process.env.DSH_SHELL_VERBOSE) {
    mainWindow.webContents.on('console-message', (event, ...args) => {
      const message = typeof args[0] === 'string' ? args[1] : args[0]?.message
      if (message) log('[renderer]', String(message).slice(0, 400))
    })
    mainWindow.webContents.on('did-fail-load', (_event, code, description, url) => {
      log('[fail-load]', code, description, url)
    })
    mainWindow.webContents.on('did-finish-load', async () => {
      try {
        const report = await mainWindow.webContents.executeJavaScript(
          'JSON.stringify({ title: document.title, body: document.body ? document.body.innerText.slice(0, 120) : null, html: document.documentElement.outerHTML.length })',
        )
        log('[renderer-ready]', report)
      } catch (error) {
        log('[renderer-ready] 读取失败', error.message)
      }
    })
  }
  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      if (new URL(url).origin !== new URL(hostUrl).origin) {
        event.preventDefault()
        shell.openExternal(url)
      }
    } catch {
      event.preventDefault()
    }
  })

  await mainWindow.loadURL(hostUrl)
}

async function boot() {
  try {
    const { url, secret } = await startRuntime()
    if (secret) await seedCredential(new URL(url).origin, secret)
    await createWindow(url)
    createTray()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    dialog.showErrorBox('DeepSeek Harness 启动失败', message)
    stopRuntime()
    quitting = true
    app.quit()
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', showWindow)
  app.whenReady().then(boot)

  app.on('window-all-closed', () => {
    stopRuntime()
    if (!quitting) {
      quitting = true
      app.quit()
    }
  })

  app.on('before-quit', () => {
    quitting = true
    stopRuntime()
  })
}
