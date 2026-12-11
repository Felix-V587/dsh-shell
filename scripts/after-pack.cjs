'use strict'
/**
 * electron-builder afterPack：把 Host 运行时（launcher + dsh 全家桶）完整复制到
 * <appOutDir>/resources/host。
 *
 * 之所以不用 extraResources：pnpm 的 node_modules 里含符号链接，electron-builder 的
 * 内置复制会跳过 .pnpm 下的实体，导致 host 只有几百 KB。
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

exports.default = async function afterPack(context) {
  const source = path.join(__dirname, '..', 'runtime', 'host')
  const target = path.join(context.appOutDir, 'resources', 'host')

  fs.rmSync(target, { recursive: true, force: true })
  fs.cpSync(source, target, { recursive: true, verbatimSymlinks: true, dereference: false })

  const launcher = path.join(target, 'host-launcher.mjs')
  const anchor = path.join(target, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  if (!fs.existsSync(launcher)) throw new Error(`afterPack: launcher 缺失 ${launcher}`)
  if (!fs.existsSync(anchor)) throw new Error(`afterPack: dsh 锚点缺失 ${anchor}`)

  // profile：优先打包机上的真实 profile（含第三方插件），否则用项目内最小 profile。
  // 它是"模板"，首次启动/版本漂移时会被复制到 ~/.dsh/profiles/web。
  const fullProfile = process.env.DSH_SHELL_PROFILE_SOURCE
    || path.join(os.homedir(), '.dsh', 'profiles', 'web')
  const minimalProfile = path.join(__dirname, '..', 'runtime', 'profile')
  const profileSource = fs.existsSync(path.join(fullProfile, 'package.json')) ? fullProfile : minimalProfile

  const profileTarget = path.join(context.appOutDir, 'resources', 'profile')
  fs.rmSync(profileTarget, { recursive: true, force: true })
  fs.cpSync(profileSource, profileTarget, {
    recursive: true,
    verbatimSymlinks: true,
    dereference: false,
    // 打包时跳过备份/日志类残留，避免把构建机的临时文件带进安装包
    filter: (src) => !/\.(bak-|log$|tmp$)/.test(path.basename(src)),
  })
  if (!fs.existsSync(path.join(profileTarget, 'package.json'))) {
    throw new Error(`afterPack: profile 缺失 ${profileTarget}`)
  }

  // 版本戳：运行时启动时与用户 profile 比对，版本漂移则备份并重铺
  const dshVersion = JSON.parse(fs.readFileSync(
    path.join(target, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version
  fs.writeFileSync(path.join(profileTarget, '.profile-stamp.json'), `${JSON.stringify({
    dshVersion,
    kind: profileSource === minimalProfile ? 'minimal' : 'full',
    source: profileSource,
    createdAt: new Date().toISOString(),
  }, null, 2)}\n`)

  console.log(`  • profile copied  ${profileTarget}  (kind=${profileSource === minimalProfile ? 'minimal' : 'full'}, dsh ${dshVersion})`)
}
