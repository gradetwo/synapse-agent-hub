#!/usr/bin/env bash
# 在 GitHub Actions runner（或同构本机）上构建单个发布目标，产出 dist/<artifact> + .sha256。
# 用法：scripts/ci/build-binary.sh <linux-x64|linux-arm64|linux-x64-gnu|linux-arm64-gnu|win-x64|macos-arm64|macos-x64>
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUST_DIR="$ROOT/sdk/rust"
DIST="$ROOT/dist"
export PATH="$HOME/.cargo/bin:$PATH"
TARGET="${1:-}"
[ -n "$TARGET" ] || { echo "用法：$0 <target>" >&2; exit 2; }

artifact_for() {
  case "$1" in
    linux-x64)    echo "synapse-agent-x86_64-linux-musl" ;;
    linux-arm64)  echo "synapse-agent-aarch64-linux-musl" ;;
    linux-x64-gnu) echo "synapse-agent-x86_64-linux-gnu" ;;
    linux-arm64-gnu) echo "synapse-agent-aarch64-linux-gnu" ;;
    win-x64)      echo "synapse-agent-x86_64-windows-msvc.exe" ;;
    macos-arm64)  echo "synapse-agent-aarch64-apple-darwin" ;;
    macos-x64)    echo "synapse-agent-x86_64-apple-darwin" ;;
    *) return 1 ;;
  esac
}

triple_for() {
  case "$1" in
    linux-x64)    echo "x86_64-unknown-linux-musl" ;;
    linux-arm64)  echo "aarch64-unknown-linux-musl" ;;
    linux-x64-gnu) echo "x86_64-unknown-linux-gnu" ;;
    linux-arm64-gnu) echo "aarch64-unknown-linux-gnu" ;;
    win-x64)      echo "x86_64-pc-windows-msvc" ;;
    macos-arm64)  echo "aarch64-apple-darwin" ;;
    macos-x64)    echo "x86_64-apple-darwin" ;;
    *) return 1 ;;
  esac
}

NAME="$(artifact_for "$TARGET")" || { echo "未知目标：$TARGET" >&2; exit 2; }
TRIPLE="$(triple_for "$TARGET")"
HOST="$(uname -s)"
case "$HOST" in
  Darwin) HOST_KIND="macos" ;;
  Linux)  HOST_KIND="linux" ;;
  MINGW*|MSYS*|CYGWIN*) HOST_KIND="windows" ;;
  *) echo "不支持的构建主机：$HOST" >&2; exit 1 ;;
esac

case "$TARGET" in
  macos-*) [ "$HOST_KIND" = "macos" ] || { echo "$TARGET 只能在 macOS runner 上构建" >&2; exit 1; } ;;
  win-x64) [ "$HOST_KIND" = "windows" ] || { echo "win-x64 使用 windows-latest 原生构建；当前主机 $HOST" >&2; exit 1; } ;;
  *) [ "$HOST_KIND" = "linux" ] || { echo "$TARGET 使用 ubuntu runner 构建；当前主机 $HOST" >&2; exit 1; } ;;
esac

cd "$RUST_DIR"
# GitHub Actions 的 dtolnay/rust-toolchain 已经装了 target；本机如果只装了 cargo
# 没有 rustup，就直接用已安装的 target 构建。
if command -v rustup >/dev/null 2>&1; then
  rustup target add "$TRIPLE" >/dev/null
fi
case "$TARGET" in
  linux-x64)
    # 与 scripts/deploy.sh 的静态 musl 口径一致。
    env RUSTFLAGS="-C linker=rust-lld -C target-feature=+crt-static" \
      cargo build --release --locked --target "$TRIPLE"
    ;;
  linux-arm64|linux-arm64-gnu)
    command -v cross >/dev/null 2>&1 || {
      echo "缺少 cross；先执行 cargo install cross --locked" >&2; exit 1;
    }
    cross build --release --locked --target "$TRIPLE"
    ;;
  *)
    cargo build --release --locked --target "$TRIPLE"
    ;;
esac

BIN="$RUST_DIR/target/$TRIPLE/release/synapse-agent"
[ "$TARGET" = "win-x64" ] && BIN="$BIN.exe"
[ -f "$BIN" ] || { echo "构建完成但找不到产物：$BIN" >&2; exit 1; }

mkdir -p "$DIST"
cp -f "$BIN" "$DIST/$NAME"
chmod 755 "$DIST/$NAME" 2>/dev/null || true

if [ "$HOST_KIND" = "macos" ]; then
  strip -x "$DIST/$NAME"
  # strip 会破坏 ad-hoc 签名；arm64 无有效签名会被内核杀掉。
  codesign --force --sign - --timestamp=none "$DIST/$NAME"
  codesign --verify --strict "$DIST/$NAME"
fi

if command -v sha256sum >/dev/null 2>&1; then
  SHA="$(sha256sum "$DIST/$NAME" | awk '{print $1}')"
else
  SHA="$(shasum -a 256 "$DIST/$NAME" | awk '{print $1}')"
fi
printf '%s  %s\n' "$SHA" "$NAME" > "$DIST/$NAME.sha256"

echo "built $NAME"
echo "sha256 $SHA"
echo "size $(du -h "$DIST/$NAME" | awk '{print $1}')"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "name=$NAME"
    echo "sha256=$SHA"
    echo "target=$TARGET"
    echo "triple=$TRIPLE"
  } >> "$GITHUB_OUTPUT"
fi
