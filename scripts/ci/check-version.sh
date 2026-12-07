#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VERSION_FILE="$ROOT/VERSION"
WORKER_FILE="$ROOT/worker/src/worker.ts"
CARGO_FILE="$ROOT/sdk/rust/Cargo.toml"
TAG=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --tag) TAG="${2:-}"; shift 2 ;;
    --tag=*) TAG="${1#*=}"; shift ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done
for f in "$VERSION_FILE" "$WORKER_FILE" "$CARGO_FILE"; do
  [ -f "$f" ] || { echo "缺少文件：$f" >&2; exit 1; }
done
VERSION_SDK="$(sed -n 's/^sdk_version=//p' "$VERSION_FILE" | head -1 | tr -d '[:space:]')"
BUILD_TAG="$(sed -n 's/^build=//p' "$VERSION_FILE" | head -1 | tr -d '[:space:]')"
WORKER_SDK="$(sed -n 's/^const SDK_VERSION = "\(.*\)";/\1/p' "$WORKER_FILE" | head -1)"
WORKER_BUILD="$(sed -n 's/^const BUILD_TAG = "\(.*\)";/\1/p' "$WORKER_FILE" | head -1)"
CARGO_VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' "$CARGO_FILE" | head -1)"
echo "VERSION sdk=$VERSION_SDK build=$BUILD_TAG"
echo "worker  sdk=$WORKER_SDK build=$WORKER_BUILD"
echo "cargo   version=$CARGO_VERSION"
fail=0
[ -n "$VERSION_SDK" ] || { echo "VERSION 缺少 sdk_version" >&2; fail=1; }
[ -n "$BUILD_TAG" ] || { echo "VERSION 缺少 build" >&2; fail=1; }
[ "$WORKER_SDK" = "$VERSION_SDK" ] || { echo "worker SDK_VERSION 与 VERSION 不一致" >&2; fail=1; }
[ -n "$WORKER_BUILD" ] || { echo "worker 缺少 BUILD_TAG" >&2; fail=1; }
[ "$WORKER_BUILD" = "$BUILD_TAG" ] || { echo "worker BUILD_TAG 与 VERSION.build 不一致" >&2; fail=1; }
[ "$CARGO_VERSION" = "$VERSION_SDK" ] || { echo "Cargo.toml version 与 VERSION 不一致" >&2; fail=1; }
if [ -n "$TAG" ]; then
  want="v${VERSION_SDK}"
  [ "$TAG" = "$want" ] || { echo "发布 tag=$TAG，但 VERSION.sdk_version=$VERSION_SDK（应打 $want）" >&2; fail=1; }
fi
[ "$fail" = 0 ] || exit 1
echo "版本校验通过${TAG:+：$TAG}"
