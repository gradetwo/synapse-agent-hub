#!/usr/bin/env bash
# 构建检查并部署 Cloudflare Worker；部署后回读 /ver 校验 sdk/build。
# 用法：
#   scripts/ci/deploy-worker.sh --dry-run
#   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... scripts/ci/deploy-worker.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CONFIG="${WRANGLER_CONFIG:-$ROOT/wrangler.toml}"
# shellcheck source=../lib/hub-endpoint.sh
. "$ROOT/scripts/lib/hub-endpoint.sh"
ENDPOINT="${SYNAPSE_ENDPOINT:-}"
DRY_RUN=0
VERIFY=1
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --no-verify) VERIFY=0 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

[ -f "$CONFIG" ] || { echo "缺少 wrangler 配置：$CONFIG" >&2; exit 1; }
"$ROOT/scripts/ci/check-version.sh"

export WRANGLER_SEND_METRICS=false
OUT="$(mktemp -d "${TMPDIR:-/tmp}/synapse-worker-dry.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

echo "→ wrangler dry-run"
npx -y wrangler@4 deploy --dry-run --config "$CONFIG" --outdir "$OUT"

if [ "$DRY_RUN" = 1 ]; then
  echo "dry-run 完成，未部署"
  exit 0
fi

: "${CLOUDFLARE_API_TOKEN:?缺少 CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?缺少 CLOUDFLARE_ACCOUNT_ID}"
export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID

if [ "$VERIFY" = 1 ]; then
  ENDPOINT="$(SYNAPSE_ENDPOINT="$ENDPOINT" synapse_resolve_endpoint "$ROOT" "$CONFIG")" \
    || { echo "无法确定校验地址；设置 SYNAPSE_ENDPOINT 或在配置里加 routes[].pattern" >&2; exit 1; }
  ENDPOINT="${ENDPOINT%/}"
fi

echo "→ wrangler deploy"
npx -y wrangler@4 deploy --config "$CONFIG"

if [ "$VERIFY" = 1 ]; then
  echo "→ 回读 $ENDPOINT/ver"
  body=""
  for i in 1 2 3 4 5 6; do
    body="$(curl -fsS --max-time 15 "$ENDPOINT/ver" || true)"
    [ -n "$body" ] && break
    echo "第 $i 次 /ver 为空，5 秒后重试"
    sleep 5
  done
  [ -n "$body" ] || { echo "/ver 不可读" >&2; exit 1; }
  printf '%s' "$body" > /tmp/synapse-ver.$$
  python3 - "$ROOT/VERSION" /tmp/synapse-ver.$$ <<'PY'
import json, re, sys
version_path, ver_path = sys.argv[1], sys.argv[2]
text = open(version_path, encoding="utf-8").read()
sdk = re.search(r"^sdk_version=(.+)$", text, re.M).group(1).strip()
build = re.search(r"^build=(.+)$", text, re.M).group(1).strip()
data = json.load(open(ver_path, encoding="utf-8"))
remote_sdk = str(data.get("sdk") or data.get("sdk_version") or "")
remote_build = str(data.get("build") or "")
if remote_sdk != sdk:
    raise SystemExit(f"/ver sdk={remote_sdk!r}，期望 {sdk!r}")
if build and remote_build and remote_build != build:
    raise SystemExit(f"/ver build={remote_build!r}，期望 {build!r}")
print(f"/ver 校验通过：sdk={remote_sdk} build={remote_build or '(未返回)'}")
PY
  rm -f /tmp/synapse-ver.$$
fi

echo "Worker 部署完成"
