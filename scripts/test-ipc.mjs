#!/usr/bin/env node
/**
 * 在没有 Electron 的情况下验证私有 IPC 链路：
 * spawn host-launcher → 收 starting → 发 desktop-auth → 收 ready → 用凭据 curl 首页。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const LAUNCHER = join(HERE, '..', 'src', 'host-launcher.mjs')
const secret = randomBytes(32).toString('base64url')

console.log('[test] secret 长度 =', secret.length)
const child = spawn(process.execPath, [LAUNCHER], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
child.stdout.on('data', (b) => process.stdout.write(`[host:out] ${b}`))
child.stderr.on('data', (b) => process.stderr.write(`[host:err] ${b}`))
child.on('exit', (code) => console.log(`[test] host 退出 code=${code}`))

let done = false
const timer = setTimeout(() => { console.log('[test] 超时 180s'); child.kill('SIGTERM'); process.exit(2) }, 180_000)

child.on('message', (message) => {
  console.log('[test] ←', JSON.stringify({ ...message, injections: message.injections ? `[${message.injections.length}]` : undefined }).slice(0, 200))
  if (message.type === 'starting') {
    console.log('[test] → desktop-auth')
    child.send({ type: 'desktop-auth', secret })
    return
  }
  if (message.type === 'ready') {
    done = true
    clearTimeout(timer)
    const { url } = message
    console.log('[test] ready url =', url)
    // 带私有 cookie 请求首页（不走 token URL）
    fetch(url, { headers: { cookie: `dsh-desktop-session=${secret}` } })
      .then(async (res) => {
        const body = await res.text()
        console.log(`[test] GET / → HTTP ${res.status}, ${body.length} B`)
        console.log('[test] 首 80 字符:', JSON.stringify(body.slice(0, 80)))
        console.log(res.status === 200 ? '[test] ✅ 私有凭据直连成功（无 303、无 token URL）' : '[test] ❌ 认证未通过')
        child.send({ type: 'shutdown' })
        setTimeout(() => { child.kill('SIGTERM'); process.exit(res.status === 200 ? 0 : 1) }, 3000)
      })
      .catch((error) => { console.error('[test] fetch 失败', error); child.kill('SIGTERM'); process.exit(1) })
  }
  if (message.type === 'fatal') { clearTimeout(timer); console.error('[test] ❌ host fatal:', message.message) }
})

process.on('exit', () => { if (!done) console.log('[test] 未拿到 ready 就退出了') })
