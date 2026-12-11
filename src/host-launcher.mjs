#!/usr/bin/env node
/**
 * dsh-shell 的 Host 启动器 —— 复刻 `@deepseek-ai/dsh-desktop-host` 的私有认证握手。
 *
 * 与官方 Desktop 的差别仅在于：我们不加载 shared-texture / platform-session /
 * 更新任务这些 Electron 专属插件，只做「启动 web profile + 私有凭据认证」。
 *
 * 用法: node host-launcher.mjs <profileDir> [installAnchor]
 *   profileDir    默认项目内 runtime/profile（最小 web profile: dsh-base + dsh-web-app）
 *   installAnchor 默认本项目的 @deepseek-ai/dsh/package.json
 */
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { loadLayeredEnv, loadProfileDirectory, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const projectDir = process.argv[2] ?? join(HERE, '..', 'runtime', 'profile')
const installAnchor = process.argv[3] ?? join(HERE, '..', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')

function send(message) {
  return new Promise((resolve, reject) => {
    if (!process.connected || typeof process.send !== 'function') return resolve()
    process.send(message, (error) => (error === null ? resolve() : reject(error)))
  })
}

/** 只接受一次、格式正确的 desktop-auth 交付。 */
function receiveSecret() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待 desktop-auth 凭据超时')), 30_000)
    const onMessage = (message) => {
      if (!message || message.type !== 'desktop-auth') return
      clearTimeout(timer)
      process.off('message', onMessage)
      const { secret } = message
      if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(secret)) {
        reject(new Error('凭据格式非法：期望 43 个 base64url 字符'))
        return
      }
      resolve(secret)
    }
    process.on('message', onMessage)
    process.once('disconnect', () => {
      clearTimeout(timer)
      reject(new Error('父进程在交付凭据前断开'))
    })
  })
}

async function main() {
  await send({ type: 'starting', runId: randomUUID() })
  const secret = await receiveSecret()

  const profile = loadProfileDirectory('dsh', projectDir, installAnchor)
  reportSkippedBundles('dsh', profile)

  // 包内 pnpm：插件安装不依赖系统 pnpm（官方 Desktop 同样随包分发 pnpm）
  const pnpmEntry = join(HERE, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
  const packageManager = existsSync(pnpmEntry)
    ? {
        command: process.execPath,
        args: ['--expose-internals', pnpmEntry],
        env: { ELECTRON_RUN_AS_NODE: '1', DSH_DESKTOP_NODE_EXECUTABLE: process.execPath },
      }
    : undefined

  const application = runProfile({
    environment: loadLayeredEnv('dsh', projectDir),
    profile: 'web',
    resolvedProfile: { profile, installAnchor },
    patchFiles: [],
    args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
    ...(packageManager === undefined ? {} : { packageManager }),
  })

  const { ctx, shutdown } = await application

  // 探测：确认当前版本的 connection / webServer 服务形状（调试期保留）
  if (process.env.DSH_SHELL_PROBE) {
    const introspect = (name) => {
      try { return typeof ctx.get(name) } catch (error) { return `throw:${error.message}` }
    }
    console.error('[probe] has connection =', introspect('connection'))
    console.error('[probe] has connection.authentication =', introspect('connection.authentication'))
    console.error('[probe] has webServer =', introspect('webServer'))
    const keys = (o) => (o ? JSON.stringify(Object.getOwnPropertyNames(o).slice(0, 40)) : 'undefined')
    console.error('[probe] connection keys =', keys(ctx.connection))
    console.error('[probe] webServer keys =', keys(ctx.webServer))
  }

  // 私有凭据提供者：只认 dsh-desktop-session，常数时间比较
  await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()

  const admission = ctx.connection.authentication.authenticate({
    headers: { cookie: `dsh-desktop-session=${secret}` },
  })
  if ('rejection' in admission) throw new Error('认证提供者拒绝了启动凭据')

  const url = `${ctx.webServer.protocol}//127.0.0.1:${String(ctx.webServer.port)}/`
  const injections = ctx.webServer.collectIndexInjections(admission.peer)
  await send({ type: 'ready', url, injections })

  process.on('message', (message) => {
    if (message && message.type === 'shutdown') {
      void shutdown.shutdown(0).finally(() => {
        void send({ type: 'shutdown-complete' }).finally(() => process.exit(0))
      })
    }
  })
  process.once('disconnect', () => {
    void shutdown.shutdown(0).finally(() => process.exit(0))
  })
}

main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error('[host-launcher]', message)
  if (process.connected) await send({ type: 'fatal', message }).catch(() => {})
  process.exit(1)
})
