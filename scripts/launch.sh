#!/usr/bin/env bash
# dsh-shell 启动器（供 .desktop / 终端使用）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# dsh 的 engines 要求：^24.22.3 || >=26.13.1
# 系统里可能同时存在 Hermes 自带 node（26.8.2，不满足）与 nvm 的版本，
# 这里挑第一个满足要求的，避免 Host 跑在不被支持的运行时上。
pick_node() {
  local path version
  for path in "$HOME"/.config/nvm/versions/node/*/bin/node "$HOME/.local/bin/node" /usr/local/bin/node /usr/bin/node; do
    [ -x "$path" ] || continue
    version="$("$path" -v 2>/dev/null | sed 's/^v//')" || continue
    [ -n "$version" ] || continue
    case "${version%%.*}" in
      26)
        if [ "$(printf '%s\n26.13.1\n' "$version" | sort -V | head -1)" = "26.13.1" ]; then echo "$path"; return 0; fi
        ;;
      24)
        if [ "$(printf '%s\n24.22.3\n' "$version" | sort -V | head -1)" = "24.22.3" ]; then echo "$path"; return 0; fi
        ;;
    esac
  done
  return 1
}

if [ -z "${DSH_SHELL_NODE:-}" ] && ! DSH_SHELL_NODE="$(pick_node)"; then
  echo "dsh-shell: 警告 —— 未找到满足 engines (^24.22.3 || >=26.13.1) 的 node，Host 可能启动失败" >&2
  DSH_SHELL_NODE=""
fi
export DSH_SHELL_NODE
[ -n "$DSH_SHELL_NODE" ] && printf 'dsh-shell: host node -> %s (%s)\n' "$DSH_SHELL_NODE" "$("$DSH_SHELL_NODE" -v)"

# Electron 的 SUID 沙箱在多数发行版上没有正确属主，这里显式关闭沙箱。
# 若要开启：sudo chown root:root node_modules/electron/dist/chrome-sandbox
#            sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
#            然后删掉下面的 --no-sandbox
exec ./node_modules/.bin/electron . --no-sandbox "$@"
