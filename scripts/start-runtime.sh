#!/usr/bin/env bash
# 启动 dsh web 运行时，端口 0 = 由系统分配。
# 参数透传给 dsh web（例如 --port 0）。
set -euo pipefail

export PNPM_HOME="${PNPM_HOME:-$HOME/.local/share/pnpm}"
export PATH="$PNPM_HOME/bin:$PATH"

exec pnpm \
  --allow-build=koffi \
  --allow-build=node-pty \
  --allow-build=@deepseek-ai/dsh-subprocess-local \
  --allow-build=protobufjs \
  --allow-build=@google/genai \
  dlx @deepseek-ai/dsh web --no-open "$@"
