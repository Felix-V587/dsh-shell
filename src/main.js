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
const RUNTIME_SCRIPT = path.join(ROOT, 'scripts', 'start-runtime.sh')
const ICON_PATH = path.join(ROOT, 'build', 'icon.png')
const TRAY_ICON_PATH = path.join(ROOT, 'build', 'tray-32.png')
const PARTITION = 'dsh-shell' // 不带 persist: 前缀 = 纯内存分区，退出即销毁
const START_TIMEOUT_MS = 180_000
const TOKEN_URL_PATTERN = /dsh web:\s*(http:\/\/[^\s]+\?token=[^\s]+)/

// 打包后 Host 运行时在 resources/host（extraResources），未打包时用项目内 runtime/host。
// 打包后不再依赖系统 node：用 Electron 自带的 node（ELECTRON_RUN_AS_NODE）。
const PACKAGED = app.isPackaged
const HOST_DIR = PACKAGED ? path.join(process.resourcesPath, 'host') : path.join(ROOT, 'runtime', 'host')
const LAUNCHER = path.join(HOST_DIR, 'host-launcher.mjs')
const HOST_ANCHOR = path.join(HOST_DIR, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')


const MODE = process.env.DSH_SHELL_MODE ?? 'auto'
const USER_PROFILE_DIR = path.join(app.getPath('home'), '.dsh', 'profiles', 'web')
const PROFILE_DIR = process.env.DSH_SHELL_PROFILE ?? USER_PROFILE_DIR

let runtime = null
let mainWindow = null
let tray = null
let quitting = false
let restarting = false
let profileWatcher = null
let watchTimer = null
let hostOrigin = ''
let runtimeLog = ''

function log(...args) {
  if (process.env.DSH_SHELL_VERBOSE) console.log('[dsh-shell]', ...args)
}

let hostLogFile = ''

function appendLog(chunk) {
  const text = chunk.toString()
  runtimeLog = (runtimeLog + text).slice(-20_000)
  // 从桌面启动时没有终端，日志必须落盘，否则崩溃/卡住后无从诊断
  try {
    if (!hostLogFile) {
      const dir = path.join(app.getPath('userData'), 'logs')
      fs.mkdirSync(dir, { recursive: true })
      hostLogFile = path.join(dir, `host-${new Date().toISOString().slice(0, 10)}.log`)
    }
    fs.appendFileSync(hostLogFile, text)
  } catch { /* 写不进去就算了，不影响启动 */ }
  if (process.env.DSH_SHELL_VERBOSE) process.stdout.write(text)
}

function findNode() {
  // 打包后进程本身是 Electron，以 ELECTRON_RUN_AS_NODE 方式复用它的 node，
  // 这样不需要用户机器上装 node（Electron 44.11.5 内置 v24.22.3，满足 dsh engines）。
  if (PACKAGED) return process.execPath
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

/**
 * 确保 profile 存在：优先用户自己的 profile；打包版首次运行且用户没有 profile 时，
 * 把包内的备用 profile（dsh-base + dsh-web-app）复制过去，让应用至少能启动。
 */
function readProfileStamp(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, '.profile-stamp.json'), 'utf8')) } catch { return null }
}

function copyProfile(from, to, reason) {
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true })
    log(`profile 已铺设（${reason}）`, to)
  } catch (error) {
    log('profile 铺设失败：', error.message)
  }
}

/**
 * 让 ~/.dsh/profiles/web 与包内模板对齐：
 *   - 不存在 → 从包内复制（任意机器解压即用）
 *   - 存在但没有版本戳（旧环境）→ 只补写戳，不动内容
 *   - 存在且运行时版本漂移 → 备份后重铺（壳与 bundle 必须同版本）
 */
function ensureProfile(dir) {
  if (process.env.DSH_SHELL_PROFILE) return dir
  if (!PACKAGED) return dir

  const bundled = path.join(process.resourcesPath, 'profile')
  if (!fs.existsSync(path.join(bundled, 'package.json'))) return dir

  if (!fs.existsSync(path.join(dir, 'package.json'))) {
    copyProfile(bundled, dir, '首次初始化')
    return dir
  }

  const bundledStamp = readProfileStamp(bundled)
  const userStamp = readProfileStamp(dir)
  const target = bundledStamp?.dshVersion
  const current = userStamp?.dshVersion

  if (!userStamp) {
    try { fs.writeFileSync(path.join(dir, '.profile-stamp.json'), `${JSON.stringify(bundledStamp ?? {}, null, 2)}\n`) } catch { /* 只读就算了 */ }
    return dir
  }

  if (target && current !== target) {
    const backup = `${dir}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
    try {
      fs.renameSync(dir, backup)
      log(`运行时版本 ${current ?? '未知'} → ${target}，旧 profile 已备份`, backup)
      copyProfile(bundled, dir, '版本对齐')
    } catch (error) {
      log('profile 版本对齐失败，保留现有 profile：', error.message)
    }
  }
  return dir
}

/**
 * 插件管理器（dshmarket）会 spawn `dsh`，而 dsh 的 shim 需要 PATH 上有 node。
 * 打包版没有独立 node，这里用 Electron 自己做一层 node 包装，连同包内 `.bin` 一起加进 PATH。
 */
function toolPathPrefix() {
  const dir = path.join(app.getPath('userData'), 'bin')
  const shim = path.join(dir, 'node')
  const script = `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "${process.execPath}" "$@"\n`
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(shim, script, { mode: 0o755 })
    return [dir, path.join(HOST_DIR, 'node_modules', '.bin')].join(':')
  } catch (error) {
    log('node shim 写入失败：', error.message)
    return ''
  }
}

function stopRuntime() {
  const child = runtime // 必须捕获局部引用：模块级 runtime 会被下一次 spawn 覆盖
  if (!child || child.exitCode !== null) {
    runtime = null
    return
  }
  try { child.send({ type: 'shutdown' }) } catch { /* 通道可能已断 */ }
  child.kill('SIGTERM')
  setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL')
  }, 5000).unref()
}

/**
 * 停止 Host 并等它真正退出。重启时必须用它：旧进程还持有 profile 的锁/端口，
 * 直接 spawn 新进程会互相踩，表现为「点了重启后一直停在加载页」。
 */
function stopRuntimeAndWait(timeoutMs = 12_000) {
  const child = runtime
  if (!child || child.exitCode !== null) {
    runtime = null
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(graceTimer)
      clearTimeout(hardTimer)
      if (runtime === child) runtime = null
      resolve()
    }
    const graceTimer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
      setTimeout(finish, 600)
    }, timeoutMs / 2)
    const hardTimer = setTimeout(finish, timeoutMs)
    child.once('exit', finish)
    try { child.send({ type: 'shutdown' }) } catch { /* 通道可能已断 */ }
    child.kill('SIGTERM')
  })
}

/** 私有 IPC 模式：拿到 { url, secret }，凭据全程不进 URL / argv / stdout / 磁盘。 */
function startIpcRuntime(profileDir) {
  const secret = randomBytes(32).toString('base64url')
  const node = findNode()
  log('ipc 模式，node =', node, 'host =', HOST_DIR, 'profile =', profileDir)

  runtime = spawn(node, [LAUNCHER, profileDir, HOST_ANCHOR], {
    cwd: app.getPath('home'),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      DSH_SHELL: '1',
      ...(PACKAGED ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      PATH: [toolPathPrefix(), process.env.PATH].filter(Boolean).join(':'),
    },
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

async function startRuntime(profileDir) {
  if (MODE === 'token') return startTokenRuntime()
  if (MODE === 'ipc') return startIpcRuntime(profileDir)
  try {
    return await startIpcRuntime(profileDir)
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

/** 比较 x.y.z，返回 a 是否比 b 新。 */
function versionGreater(a, b) {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0
    const y = Number.isFinite(pb[i]) ? pb[i] : 0
    if (x !== y) return x > y
  }
  return false
}

/**
 * 最简更新通道：读 <feed>/latest-linux.yml 比较版本，有新版本就下载到「下载」目录。
 * feed 由 DSH_SHELL_UPDATE_FEED 指定（可以是本地目录的 file:// 或静态站点）。
 */
async function checkForUpdates() {
  const feed = (process.env.DSH_SHELL_UPDATE_FEED ?? '').replace(/\/$/, '')
  if (feed === '') {
    await dialog.showMessageBox({
      type: 'info',
      message: '未配置更新源',
      detail: '设置环境变量 DSH_SHELL_UPDATE_FEED 指向最新的 latest-linux.yml 所在目录，例如\nhttps://example.com/dsh-shell',
    })
    return
  }
  try {
    const manifest = await fetch(`${feed}/latest-linux.yml`, { cache: 'no-store' })
    if (!manifest.ok) throw new Error(`读取 latest-linux.yml 失败：HTTP ${manifest.status}`)
    const text = await manifest.text()
    const version = /^version:\s*(\S+)/m.exec(text)?.[1]
    const file = /^path:\s*(\S+)/m.exec(text)?.[1]
    if (!version) throw new Error('latest-linux.yml 缺少 version 字段')

    if (!versionGreater(version, app.getVersion())) {
      await dialog.showMessageBox({
        type: 'info',
        message: '已是最新版本',
        detail: `当前 ${app.getVersion()}，更新源 ${version}`,
      })
      return
    }

    const choice = await dialog.showMessageBox({
      type: 'info',
      buttons: ['下载', '稍后'],
      defaultId: 0,
      cancelId: 1,
      message: `发现新版本 ${version}`,
      detail: `当前 ${app.getVersion()} → ${version}`,
    })
    if (choice.response !== 0) return

    const name = file ?? `dsh-shell-${version}-x86_64.AppImage`
    const target = path.join(app.getPath('downloads'), path.basename(name))
    const download = await fetch(`${feed}/${name}`)
    if (!download.ok) throw new Error(`下载失败：HTTP ${download.status}`)
    fs.writeFileSync(target, Buffer.from(await download.arrayBuffer()))

    await dialog.showMessageBox({
      type: 'info',
      message: '新版本已下载',
      detail: `保存到 ${target}\n关闭当前窗口后替换旧 AppImage 即可。`,
    })
    shell.showItemInFolder(target)
  } catch (error) {
    await dialog.showMessageBox({
      type: 'error',
      message: '检查更新失败',
      detail: error instanceof Error ? error.message : String(error),
    })
  }
}

/** 重启 Host：插件变更后必须换进程，旧 secret 的 cookie 也要清掉。 */
async function restartHost() {
  if (restarting) return
  restarting = true
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return
    await mainWindow.loadURL(loadingPageUrl())
    setWindowMessage('正在重启 Host…')
    await stopRuntimeAndWait()
    await new Promise((resolve) => setTimeout(resolve, 300))

    const ses = session.fromPartition(PARTITION)
    await ses.clearStorageData({ storages: ['cookies'] }).catch(() => {})

    const profileDir = ensureProfile(PROFILE_DIR)
    const { url, secret } = await startRuntime(profileDir)
    if (secret) await seedCredential(new URL(url).origin, secret)
    hostOrigin = new URL(url).origin
    await mainWindow.loadURL(url)
  } catch (error) {
    await dialog.showMessageBox({
      type: 'error',
      message: '重启 Host 失败',
      detail: error instanceof Error ? error.message : String(error),
    })
  } finally {
    restarting = false
  }
}

/** 监听 profile 的 package.json：插件安装/更新会改它，变了就提示重启。 */
function watchProfile(dir) {
  const file = path.join(dir, 'package.json')
  try {
    profileWatcher = fs.watch(file, { persistent: false }, () => {
      if (restarting || quitting) return
      clearTimeout(watchTimer)
      watchTimer = setTimeout(async () => {
        if (restarting || quitting) return
        const choice = await dialog.showMessageBox({
          type: 'question',
          buttons: ['重启 Host', '稍后'],
          defaultId: 0,
          cancelId: 1,
          message: '插件配置已变更',
          detail: 'profile 的 package.json 发生了变化，需要重启 Host 才会生效。',
        })
        if (choice.response === 0) void restartHost()
      }, 2000)
    })
    profileWatcher.on('error', () => {})
  } catch (error) {
    log('profile 监听失败：', error.message)
  }
}

function createTray() {
  const icon = nativeImage.createFromPath(TRAY_ICON_PATH)
  tray = new Tray(icon)
  tray.setToolTip('DeepSeek Harness')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示窗口', click: () => showWindow() },
    { type: 'separator' },
    { label: '重启 Host', click: () => void restartHost() },
    { label: '检查更新', click: () => void checkForUpdates() },
    { label: '打开数据目录', click: () => shell.openPath(app.getPath('home') + '/.dsh') },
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

const LOADING_HTML = `<!doctype html><meta charset="utf-8"><style>
  :root{color-scheme:dark}
  html,body{height:100%}
  body{margin:0;display:flex;flex-direction:column;align-items:center;justify-content:center;
       background:#1b1b1f;color:#e6e6e6;font:13px/1.6 system-ui,"Noto Sans CJK SC",sans-serif;user-select:none}
  .title{font-size:16px;font-weight:600;letter-spacing:.3px;margin-bottom:8px}
  .msg{color:#9a9aa0;font-size:12px;min-height:19px}
  .bar{margin-top:18px;width:240px;height:3px;border-radius:2px;background:#2c2c31;overflow:hidden}
  .bar i{display:block;height:100%;width:38%;border-radius:2px;background:#4d6bfe;
         animation:slide 1.4s ease-in-out infinite}
  @keyframes slide{from{transform:translateX(-100%)}to{transform:translateX(260%)}}
</style>
<div class="title">DeepSeek Harness</div>
<div class="msg" id="msg">正在启动…</div>
<div class="bar"><i></i></div>`

function loadingPageUrl() {
  return `data:text/html;charset=utf-8,${encodeURIComponent(LOADING_HTML)}`
}

/** 窗口内加载态：窗口已显示，只改这一行文字。 */
function setWindowMessage(text) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents
    .executeJavaScript(`(() => { const el = document.getElementById('msg'); if (el) el.textContent = ${JSON.stringify(text)} })()`)
    .catch(() => {})
}

async function createWindow() {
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
      if (hostOrigin && new URL(url).origin !== hostOrigin) {
        event.preventDefault()
        shell.openExternal(url)
      }
    } catch {
      event.preventDefault()
    }
  })

  // 窗口立即可见，内容先放加载页；Host ready 后再换成真实 UI
  await mainWindow.loadURL(loadingPageUrl())
}

async function boot() {
  try {
    await createWindow()                       // 立刻显示窗口，内容是加载页
    setWindowMessage('正在启动运行时…')
    const profileDir = ensureProfile(PROFILE_DIR)
    const { url, secret } = await startRuntime(profileDir)
    setWindowMessage('正在加载界面…')
    if (secret) await seedCredential(new URL(url).origin, secret)
    hostOrigin = new URL(url).origin
    await mainWindow.loadURL(url)              // 用真实 UI 替换加载页
    createTray()
    watchProfile(profileDir)

    // 测试钩子：DSH_SHELL_RESTART_AFTER=<毫秒> 启动后自动触发一次「重启 Host」
    const restartAfter = Number(process.env.DSH_SHELL_RESTART_AFTER)
    if (Number.isFinite(restartAfter) && restartAfter > 0) {
      setTimeout(() => {
        log('[test] 触发 restartHost')
        void restartHost()
      }, restartAfter)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    dialog.showErrorBox('DeepSeek Harness 启动失败', message)
    stopRuntime()
    quitting = true
    app.quit()
  }
}

/** 清理指向已死进程的 SingletonLock —— 否则上次崩溃会让之后的启动静默退出。 */
function clearStaleSingletonLock() {
  const dir = app.getPath('userData')
  let pid
  try {
    const target = fs.readlinkSync(path.join(dir, 'SingletonLock')) // 形如 loong-PC-12345
    pid = Number(target.slice(target.lastIndexOf('-') + 1))
  } catch {
    return
  }
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, 0) // 存活：让它继续持有锁
  } catch {
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      try { fs.rmSync(path.join(dir, name), { force: true }) } catch { /* 忽略 */ }
    }
    log('已清理残留 SingletonLock（原 PID 已不存在）', pid)
  }
}

clearStaleSingletonLock()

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
