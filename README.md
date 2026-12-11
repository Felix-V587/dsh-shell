# dsh-shell

DeepSeek Harness 的 Linux 桌面外壳：复刻官方 Desktop 的**私有 IPC 凭据握手**，并把
dsh 运行时（node、pnpm、CLI、profile）全部冻结进包内 —— 目标机不需要装 node、不需要装 dsh。

只面向 Linux；Windows / macOS 有官方 Desktop 构建。

## 架构（与官方 Desktop 对齐）

```
AppImage（只读）                          用户目录（可写，首次创建）
├─ Electron + 内置 node 24.22.3          ├─ ~/.dsh/sessions        会话
├─ resources/host       dsh CLI 全家桶    ├─ ~/.dsh/storages        工作区
│   └─ node_modules/pnpm  插件安装用       ├─ ~/.dsh/.credentials   凭据
├─ resources/profile    完整 web profile   ├─ ~/.dsh/settings.yaml
│   └─ 首次启动复制到用户目录              └─ ~/.config/dsh-shell    桌面设置
```

官方 Windows 的取舍与此完全一致（`apps/desktop/src/main.ts`）：

```ts
const nodeBin = join(process.resourcesPath, 'runtime', 'bin')                        // 自带 node
const pnpm    = join(process.resourcesPath, 'runtime', 'primary-runtime', ...)        // 自带 pnpm
const dsh     = join(app.getAppPath(), 'dsh')                                         // profile 在 app 内
```

## 私有 IPC 凭据握手

1. 父进程生成 32 字节随机凭据（`randomBytes(32).toString('base64url')`）
2. 子 Host 先报 `starting`，父进程经 **Node IPC** 交付 `{ type: 'desktop-auth', secret }`
3. Host 注册只认 `dsh-desktop-session` cookie 的认证提供者，回 `ready`（含 URL）
4. 父进程把凭据写进**内存 session** 的 cookie jar，直接 `loadURL`，无 token、无 303

用的是官方发布的 `@deepseek-ai/dsh-host-authentication-desktop`（与官方 Desktop 同一份校验代码）。

## profile 的对齐规则

`~/.dsh/profiles/web` 与包内模板按版本戳（`.profile-stamp.json`）对齐：

| 情况 | 行为 |
|---|---|
| 用户没有 profile | 从包内复制（任意机器解压即用） |
| 有 profile 但没有戳（旧环境） | 只补写戳，不动内容 |
| 戳里的 `dshVersion` 与包内不同 | 备份为 `web.bak-<时间戳>`，重铺包内版本 |

之所以必须对齐：壳依赖 `connection.authentication`、`profile-boot` 这些内部 API，
运行时与 bundle 版本错配会直接启动失败。

## 从源码构建

```bash
git clone https://github.com/Felix-V587/dsh-shell.git
cd dsh-shell
./scripts/bootstrap.sh     # 装齐三处依赖：根 / runtime/host / runtime/profile
pnpm run build:linux       # 出 dist/dsh-shell-<ver>-x86_64.AppImage
```

`bootstrap.sh` 默认走 npmmirror 拉 Electron 与 electron-builder 的二进制，可用
`ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` 覆盖。

构建时 `afterPack` 默认取 `$HOME/.dsh/profiles/web` 作为 profile 模板；该目录不存在则退回
`runtime/profile`（最小集，只有 `dsh-base` + `dsh-web-app`，缺账号与插件市场）。

## 构建与运行

```bash
npm run build:linux   # 出 AppImage（约 460 MB）
npm run build:dir     # 只出免安装目录，调试用
npm start             # 开发模式（读用户 profile）
npm run start:debug   # 开发模式 + Host/渲染进程日志
npm run test:ipc      # 不开 GUI 验证 IPC 链路
```

`afterPack` 会：
1. 复制 `runtime/host` → `resources/host`（electron-builder 内置复制会跳过 pnpm 的 `.pnpm`）
2. 复制完整 profile → `resources/profile`，写 `.profile-stamp.json`
   - 源可用 `DSH_SHELL_PROFILE_SOURCE` 指定，默认 `$HOME/.dsh/profiles/web`，缺失时退 `runtime/profile`（最小集）

## 更新通道

托盘菜单 →「检查更新」。实现是最简版：

1. `GET <feed>/latest-linux.yml`（electron-builder 的默认产物格式）
2. 比对 `version:` 与 `app.getVersion()`
3. 有新版本 → 下载 `path:` 指向的 AppImage 到「下载」目录，提示替换

```bash
export DSH_SHELL_UPDATE_FEED=https://example.com/dsh-shell
```

不做差分、不做自动替换 —— 与"运行时和壳必须同版本"的约束匹配。

## 环境变量

| 变量 | 作用 |
|---|---|
| `DSH_SHELL_MODE` | `ipc`（默认）\| `token` \| `auto`（先 ipc，失败退 token） |
| `DSH_SHELL_PROFILE` | 指定 profile 目录（指定后跳过版本对齐逻辑） |
| `DSH_SHELL_UPDATE_FEED` | 更新源根 URL |
| `DSH_SHELL_VERBOSE=1` | 打印 Host 输出与渲染进程 console |
| `DSH_SHELL_NODE` | 指定运行 Host 的 node（仅开发模式） |

## 已知限制

| 项 | 说明 |
|---|---|
| shared-texture 原生帧合成 | Linux 无实现（官方只有 darwin/win32），不补 |
| 内嵌账号视图 | 未实现；账号操作会交给系统浏览器 |
| `dsh-better-sidebar` 插件 | 与 dsh 0.2.3-alpha.4 不兼容：它 import `@deepseek-ai/dsh-session/surface`，该导出在 0.2.2 有、0.2.3-alpha 被移除。启动日志会出现一条 warning，不影响核心功能 |
| 沙箱 | AppImage 内 `chrome-sandbox` 非 root:root 4755，启动带 `--no-sandbox` |
| 首次启动耗时 | 要把 1.1 GB profile 复制到用户目录，十几秒到几十秒 |

## 沙箱

`--no-sandbox` 的原因与开启方式：

```bash
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
# 然后去掉 scripts/launch.sh 与 package.json 里的 --no-sandbox
```
