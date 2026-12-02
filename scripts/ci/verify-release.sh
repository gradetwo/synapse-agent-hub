#!/usr/bin/env bash
# 发布后回读线上：/ver、/sdk/manifest、每个 /dl 文件及 .sha256 必须与本地 dist 一致。
# 用法：SYNAPSE_ENDPOINT=https://... scripts/ci/verify-release.sh [dist]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DIST="${1:-$ROOT/dist}"
CONFIG="${WRANGLER_CONFIG:-$ROOT/wrangler.toml}"
# shellcheck source=../lib/hub-endpoint.sh
. "$ROOT/scripts/lib/hub-endpoint.sh"
ENDPOINT="${SYNAPSE_ENDPOINT:-}"
ENDPOINT="$(SYNAPSE_ENDPOINT="$ENDPOINT" synapse_resolve_endpoint "$ROOT" "$CONFIG")" \
  || { echo "无法确定校验地址；设置 SYNAPSE_ENDPOINT 或在配置里加 routes[].pattern" >&2; exit 1; }
ENDPOINT="${ENDPOINT%/}"
[ -d "$DIST" ] || { echo "dist 不存在：$DIST" >&2; exit 1; }

sdk="$(sed -n 's/^sdk_version=//p' "$ROOT/VERSION" | head -1 | tr -d '[:space:]')"
build="$(sed -n 's/^build=//p' "$ROOT/VERSION" | head -1 | tr -d '[:space:]')"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/synapse-verify.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

fetch() {
  local url="$1" out="$2" i
  for i in 1 2 3 4 5 6; do
    if curl -fsS --max-time 20 "$url" -o "$out"; then return 0; fi
    echo "拉取失败（$i/6）：$url，5 秒后重试" >&2
    sleep 5
  done
  return 1
}

fetch "$ENDPOINT/ver" "$tmp/ver.json" || { echo "/ver 不可读" >&2; exit 1; }
fetch "$ENDPOINT/sdk/manifest" "$tmp/manifest.json" || { echo "/sdk/manifest 不可读" >&2; exit 1; }
fetch "$ENDPOINT/dl/BUILD.txt" "$tmp/BUILD.txt" || { echo "/dl/BUILD.txt 不可读" >&2; exit 1; }
fetch "$ENDPOINT/dl/install.sh" "$tmp/install.sh" || { echo "/dl/install.sh 不可读" >&2; exit 1; }

python3 - "$DIST" "$tmp" "$sdk" "$build" <<'PY'
import hashlib, json, os, sys
from pathlib import Path

dist, tmp, want_sdk, want_build = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4]
ver = json.loads((tmp / "ver.json").read_text())
manifest = json.loads((tmp / "manifest.json").read_text())
build_txt = (tmp / "BUILD.txt").read_text()
errors = []

if str(ver.get("sdk")) != want_sdk:
    errors.append(f"/ver sdk={ver.get('sdk')!r}, want {want_sdk!r}")
if want_build and ver.get("build") and str(ver.get("build")) != want_build:
    errors.append(f"/ver build={ver.get('build')!r}, want {want_build!r}")
if str(manifest.get("version")) != want_sdk:
    errors.append(f"manifest version={manifest.get('version')!r}, want {want_sdk!r}")

by_url = {str(b.get("url", "")).rsplit("/", 1)[-1]: b for b in manifest.get("binaries", [])}
for f in sorted(dist.glob("synapse-agent-*")):
    if f.name.endswith(".sha256"):
        continue
    name = f.name
    data = f.read_bytes()
    local = hashlib.sha256(data).hexdigest()
    b = by_url.get(name)
    if not b:
        errors.append(f"manifest 未列出 {name}")
        continue
    if str(b.get("sha256", "")).lower() != local:
        errors.append(f"manifest sha 不一致 {name}: {b.get('sha256')} != {local}")

if "commit=" in build_txt:
    print("BUILD.txt:", " ".join(build_txt.strip().splitlines()))
print(f"manifest binaries={len(by_url)}; local dist files={len([p for p in dist.glob('synapse-agent-*') if not p.name.endswith('.sha256')])}")
if errors:
    print("\n".join("ERROR: " + e for e in errors), file=sys.stderr)
    raise SystemExit(1)
print(f"线上校验通过：sdk={want_sdk} build={ver.get('build')}")
PY

# 逐个回读 .sha256，防止 manifest 是缓存而对象还没替换。
for f in "$DIST"/synapse-agent-*; do
  case "$f" in *.sha256) continue ;; esac
  name="$(basename "$f")"
  fetch "$ENDPOINT/dl/$name.sha256" "$tmp/$name.sha256" || { echo "缺少 $name.sha256" >&2; exit 1; }
  local_sha="$(sha256sum "$f" | awk '{print $1}')"
  remote_sha="$(awk '{print $1}' "$tmp/$name.sha256" | head -1)"
  [ "$local_sha" = "$remote_sha" ] || { echo "$name.sha256 不一致：$remote_sha != $local_sha" >&2; exit 1; }
  code="$(curl -sS -o /dev/null -w '%{http_code}' -I "$ENDPOINT/dl/$name" || true)"
  [ "$code" = "200" ] || { echo "/dl/$name 返回 $code" >&2; exit 1; }
done

echo "全部二进制可下载且 sha256 一致"
