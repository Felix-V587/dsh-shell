#!/usr/bin/env bash
# 从源码准备构建环境：装齐三处依赖（根 / Host 运行时 / 备用 profile）。
# 用法：./scripts/bootstrap.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
export ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}"

command -v pnpm >/dev/null 2>&1 || {
  echo "需要 pnpm 12：npm i -g pnpm@12" >&2
  exit 1
}

BUILD_FLAGS=(
  --allow-build=node-pty
  --allow-build=koffi
  --allow-build=esbuild
  --allow-build=protobufjs
  --allow-build=@deepseek-ai/dsh-subprocess-local
  --allow-build=@google/genai
  --allow-build=pnpm
)

echo "==> [1/3] 根依赖（electron + electron-builder）"
# electron-winstaller 只在打 Windows 包时用，但它的构建脚本被 pnpm 拦下会让整条 install 非零退出
pnpm install --allow-build=electron --allow-build=electron-winstaller

# pnpm 报 ERR_PNPM_IGNORED_BUILDS 时退出码非零，但包可能已就位；用二进制存在与否判定
if [ ! -x node_modules/electron/dist/electron ]; then
  echo "     electron 二进制缺失，手动安装"
  node node_modules/electron/install.js
fi
./node_modules/electron/dist/electron --version

echo "==> [2/3] Host 运行时（dsh CLI 全家桶 + 内置 pnpm）"
(cd runtime/host && pnpm install "${BUILD_FLAGS[@]}")
[ -f runtime/host/node_modules/@deepseek-ai/dsh/package.json ] || {
  echo "dsh 运行时未就位" >&2
  exit 1
}

echo "==> [3/3] 备用 profile（dsh-base + dsh-web-app）"
(cd runtime/profile && pnpm install "${BUILD_FLAGS[@]}")
[ -f runtime/profile/node_modules/@deepseek-ai/dsh-base/package.json ] || {
  echo "profile 依赖未就位" >&2
  exit 1
}

echo
echo "依赖就绪。下一步："
echo "  pnpm run build:linux    # 出 dist/dsh-shell-<ver>-x86_64.AppImage"
echo "  pnpm run start:debug    # 开发模式直接跑"
