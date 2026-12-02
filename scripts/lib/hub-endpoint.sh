#!/usr/bin/env bash
# 统一解析 Hub 公网地址，避免脚本把作者生产域名当成默认值。
#
# 优先级：
#   1. SYNAPSE_ENDPOINT 环境变量（调用方也可先写入变量再调用）
#   2. wrangler 配置里第一条 custom_domain / route 的 pattern
#   3. 失败：要求调用方显式给 --endpoint 或 SYNAPSE_ENDPOINT
#
# 只对“验证/生成公网 URL”的脚本使用；Worker 本身始终用相对路径。
# shellcheck shell=bash

synapse_resolve_endpoint() {
  local root="${1:-}" config="${2:-}" endpoint="${SYNAPSE_ENDPOINT:-}"

  endpoint="${endpoint%/}"
  if [ -n "$endpoint" ]; then
    case "$endpoint" in
      *"<"*|*">"*|*example.com*|*your-hub*)
        echo "✗ SYNAPSE_ENDPOINT 仍是占位符：$endpoint" >&2
        return 1
        ;;
      http://*|https://*) ;;
      *) endpoint="https://$endpoint" ;;
    esac
    printf '%s\n' "$endpoint"
    return 0
  fi

  if [ -z "$root" ]; then
    root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  fi
  if [ -z "$config" ]; then
    config="$root/wrangler.toml"
  fi
  if [ ! -f "$config" ]; then
    echo "✗ 找不到 wrangler 配置：$config" >&2
    return 1
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    echo "✗ 解析 Hub 地址需要 python3；也可直接设置 SYNAPSE_ENDPOINT" >&2
    return 1
  fi

  endpoint="$(python3 - "$config" <<'PY'
import re
import sys
from pathlib import Path

text = Path(sys.argv[1]).read_text(encoding="utf-8")
for line in text.splitlines():
    # 只认未注释的 routes；模板里保留了一行注释示例，不能把它当真实域名。
    line = line.split('#', 1)[0]
    m = re.search(r'pattern\s*=\s*"([^"]+)"', line)
    if not m:
        continue
    pattern = m.group(1).strip()
    if not pattern:
        continue
    # 允许 pattern 带路径；公网地址只取 host。
    pattern = re.sub(r'^https?://', '', pattern).split('/', 1)[0]
    low = pattern.lower()
    if not pattern or '<' in pattern or '>' in pattern:
        continue
    if 'example.com' in low or 'your-hub' in low:
        continue
    print(pattern)
    break
PY
)" || return 1

  if [ -z "$endpoint" ]; then
    echo "✗ 无法从 $config 推导 Hub 地址：没有可用的 custom_domain/route，或仍是占位符。" >&2
    echo "  请设置 SYNAPSE_ENDPOINT=https://你的域名，或在 wrangler 配置里设置 routes[].pattern。" >&2
    return 1
  fi
  printf 'https://%s\n' "$endpoint"
}
