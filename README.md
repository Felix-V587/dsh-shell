# dsh-shell

DeepSeek Harness 的 Electron 桌面外壳，复刻了官方 Desktop 的**私有 IPC 凭据握手**。

## 它做了什么

官方 Desktop 不用浏览器的「URL token → cookie」流程，而是：

1. 父进程生成 32 字节随机凭据（`randomBytes(32).toString('base64url')`）
2. 子 Host 先报 `starting`，父进程经 **Node IPC** 交付 `{ type: 'desktop-auth', secret }`
3. Host 注册一个只认 `dsh-desktop-session` cookie 的认证提供者，回 `ready`（含 URL）
4. 父进程把凭据写进**内存 session** 的 cookie jar，直接 `loadURL`，无 token、无 303

本项目把这套流程完整实现了一遍，用的是官方发布的
`@deepseek-ai/dsh-host-authentication-desktop` 插件（与官方 Desktop 同一份校验代码）。

## 运行

```bash
# 私有 IPC 模式（默认）
npm start

# 带日志
npm run start:debug

# 回退到浏览器式 token URL
npm run start:token

# 不带 Electron 单独验证 IPC 链路
npm run test:ipc
```

安装应用菜单项：

```bash
npm run install:desktop
```

## 环境变量

| 变量 | 作用 |
|---|---|
| `DSH_SHELL_MODE` | `ipc`（默认）\| `token` \| `auto`（先 ipc，失败退 token） |
| `DSH_SHELL_PROFILE` | profile 目录，默认 `$HOME/.dsh/profiles/web`（含账号与插件市场）；`runtime/profile` 是最小备用集 |
| `DSH_SHELL_VERBOSE=1` | 打印 Host 输出与渲染进程 console |
| `DSH_SHELL_NODE` | 指定运行 Host 的 node 可执行文件 |

## 目录

```
src/main.js            Electron 主进程：spawn Host、IPC 握手、写内存 cookie、窗口/托盘
src/host-launcher.mjs  Host 启动器：复刻官方 desktop-host（只保留认证与 web 启动）
scripts/start-runtime.sh  token 回退模式用的 dsh web 启动脚本
scripts/test-ipc.mjs  无 GUI 的 IPC 链路测试（起 Host → 交付凭据 → curl 首页）
runtime/profile/      最小 web profile：@deepseek-ai/dsh-base + dsh-web-app
build/                图标与 .desktop 文件
```

## 为什么需要 runtime/profile

`dsh` 的运行时按 **profile** 组装：profile 目录下的 `package.json` 声明 bundle 列表，
`cordis.yml` 是空根配置，patch 层在此基础上叠加。项目内这个 profile 只含
`dsh-base`（核心）+ `dsh-web-app`（Web UI），不加载任何第三方插件。

想用你自己的 profile（例如 `~/.dsh/profiles/web` 那套带 dshmarket 的）：

```bash
DSH_SHELL_PROFILE=$HOME/.dsh/profiles/web npm start
```

注意：如果那个 profile 的 `node_modules` 里指向了本地源码树的符号链接，Host 会去加载
未构建的源码包并在启动时失败。用干净的 profile 目录最稳。

## 与官方 Desktop 的差异

| 能力 | 本壳 | 官方 Desktop |
|---|---|---|
| 私有凭据 IPC | ✅ 同一份 npm 插件 | ✅ |
| 凭据不落盘（内存 partition） | ✅ | ✅ |
| 免 token URL / 免 303 | ✅ | ✅ |
| 托盘 + 单实例 + 关闭隐藏 | ✅ | ✅ |
| shared-texture 原生帧合成 | ❌（Linux 无实现） | ✅ 仅 mac/win |
| 内嵌账号视图（platform-session） | ❌ | ✅ |
| 自动更新 | ❌ | ✅ 但无 Linux 渠道 |

## 关于沙箱

启动脚本带了 `--no-sandbox`。原因是 Electron 的 `chrome-sandbox` 需要 `root:root` + `4755`
才能工作，而 npm 安装出来的是当前用户所有。要开启沙箱：

```bash
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
# 然后去掉 scripts/launch.sh 与 package.json 里的 --no-sandbox
```
