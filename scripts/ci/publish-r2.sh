#!/usr/bin/env bash
# 把构建好的 dist/ 二进制、校验和、安装脚本和 BUILD.txt 发布到 R2。
# 只做上传，不部署 Worker；部署由 scripts/ci/deploy-worker.sh 负责。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DIST="${DIST:-$ROOT/dist}"
BUCKET="${R2_BUCKET:-agent-artifacts}"
RETRIES="${R2_RETRIES:-4}"
ENDPOINT="${SYNAPSE_ENDPOINT:-}"
CONFIG="${WRANGLER_CONFIG:-$ROOT/wrangler.toml}"
# shellcheck source=../lib/hub-endpoint.sh
. "$ROOT/scripts/lib/hub-endpoint.sh"

: "${CLOUDFLARE_API_TOKEN:?缺少 CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?缺少 CLOUDFLARE_ACCOUNT_ID}"
[ -d "$DIST" ] || { echo "dist 目录不存在：$DIST" >&2; exit 1; }
[ -f "$CONFIG" ] || { echo "缺少 wrangler 配置：$CONFIG" >&2; exit 1; }
ENDPOINT="$(SYNAPSE_ENDPOINT="$ENDPOINT" synapse_resolve_endpoint "$ROOT" "$CONFIG")" \
  || { echo "无法确定 BUILD.txt endpoint；设置 SYNAPSE_ENDPOINT 或在配置里加 routes[].pattern" >&2; exit 1; }
ENDPOINT="${ENDPOINT%/}"

export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
export WRANGLER_SEND_METRICS=false
cd "$ROOT"

build_tag="$(sed -n 's/^build=//p' "$ROOT/VERSION" | head -1 | tr -d '[:space:]')"
sdk_version="$(sed -n 's/^sdk_version=//p' "$ROOT/VERSION" | head -1 | tr -d '[:space:]')"
commit="${GITHUB_SHA:-$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)}"
commit="${commit:0:12}"
now="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

r2_put() {
  local key="$1" file="$2" type="${3:-}"
  [ -f "$file" ] || { echo "待上传文件不存在：$file" >&2; exit 1; }
  local attempt=1
  while [ "$attempt" -le "$RETRIES" ]; do
    if [ -n "$type" ]; then
      if npx -y wrangler@4 r2 object put "$BUCKET/bin/$key" --remote \
           --file="$file" --content-type="$type"; then
        return 0
      fi
    else
      if npx -y wrangler@4 r2 object put "$BUCKET/bin/$key" --remote \
           --file="$file"; then
        return 0
      fi
    fi
    echo "R2 上传失败（${attempt}/${RETRIES}）：$key，$((attempt * 3)) 秒后重试" >&2
    attempt=$((attempt + 1))
    [ "$attempt" -le "$RETRIES" ] && sleep $((attempt * 3))
  done
  echo "R2 上传最终失败：$key" >&2
  exit 1
}

shopt -s nullglob
bins=("$DIST"/synapse-agent-*)
[ "${#bins[@]}" -gt 0 ] || { echo "dist 里没有 synapse-agent-* 产物" >&2; exit 1; }

for f in "${bins[@]}"; do
  case "$f" in *.sha256) continue ;; esac
  name="$(basename "$f")"
  [ -f "$f.sha256" ] || { echo "缺少校验和：$f.sha256" >&2; exit 1; }
  r2_put "$name" "$f"
  r2_put "$name.sha256" "$f.sha256" "text/plain"
  echo "uploaded $name"
done

# 统一校验和清单（只列二进制，不列 .sha256 本身）。
(
  cd "$DIST"
  for f in synapse-agent-*; do
    case "$f" in *.sha256) continue ;; esac
    sha256sum "$f"
  done
) > "$DIST/SHA256SUMS"
r2_put "SHA256SUMS" "$DIST/SHA256SUMS" "text/plain"

printf 'build=%s\ncommit=%s\nsdk_version=%s\nupdated_at=%s\nendpoint=%s\n' \
  "$build_tag" "$commit" "$sdk_version" "$now" "$ENDPOINT" > "$DIST/BUILD.txt"
r2_put "BUILD.txt" "$DIST/BUILD.txt" "text/plain"

for f in scripts/install.sh scripts/install.ps1; do
  [ -f "$ROOT/$f" ] || { echo "缺少安装脚本：$f" >&2; exit 1; }
  r2_put "$(basename "$f")" "$ROOT/$f" "text/plain"
done

echo "R2 发布完成：bucket=$BUCKET build=$build_tag sdk=$sdk_version commit=$commit"
