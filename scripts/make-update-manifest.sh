#!/usr/bin/env bash
# 生成 electron-builder 格式的 latest-linux.yml（供托盘「检查更新」使用）。
# 用法：scripts/make-update-manifest.sh
set -euo pipefail

cd "$(dirname "$0")/.."
cd dist

VERSION=$(grep -m1 '"version"' ../package.json | sed -E 's/.*"version": *"([^"]+)".*/\1/')
F="dsh-shell-${VERSION}-x86_64.AppImage"

[ -f "$F" ] || { echo "找不到 $F，先运行 npm run build:linux" >&2; exit 1; }

SHA=$(openssl dgst -sha512 -binary "$F" | base64 -w0)
SIZE=$(stat -c%s "$F")
DATE=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)

cat > latest-linux.yml <<EOF
version: ${VERSION}
files:
  - url: ${F}
    sha512: ${SHA}
    size: ${SIZE}
path: ${F}
sha512: ${SHA}
releaseDate: '${DATE}'
EOF

echo "已生成 dist/latest-linux.yml（${VERSION}，${SIZE} 字节）"
