#!/bin/sh
# Synapse agent 安装脚本：识别平台 → 选通道 → 校验 → 写配置（600）→ 自启常驻
#
# 两种接入方式：
#   1) 管理员给 token：install.sh --endpoint URL --project NAME --token TOKEN [--agent ID]
#   2) 完全零手工：不给 --token，脚本本地生成 token 调 `enroll`，
#      项目开了 auto_enroll 就当场签发直接可用；否则等管理员在 /admin 点批准。
#      curl -fsSL $ENDPOINT/dl/install.sh | sh -s -- --endpoint URL --project NAME
set -eu

ENDPOINT=""; PROJECT=""; TOKEN="${SYNAPSE_TOKEN:-}"; AGENT=""; WAIT="120"; AUTOSTART=1
LIBC="${SYNAPSE_LINUX_LIBC:-musl}"
while [ $# -gt 0 ]; do
  case "$1" in
    --endpoint) ENDPOINT="$2"; shift 2;;
    --project)  PROJECT="$2";  shift 2;;
    --token)    TOKEN="$2";    shift 2;;
    --agent)    AGENT="$2";    shift 2;;
    --libc)     LIBC="$2";     shift 2;;
    --wait)     WAIT="$2";     shift 2;;
    --no-autostart) AUTOSTART=0; shift;;
    *) echo "✗ 未知参数：$1"; exit 2;;
  esac
done
[ -n "$ENDPOINT" ] && [ -n "$PROJECT" ] || {
  echo "usage: install.sh --endpoint URL --project NAME [--token TOKEN] [--agent ID] [--libc musl|gnu] [--wait 120] [--no-autostart]"
  echo "       不给 --token 时走自助注册（项目 auto_enroll=1 则当场签发）"; exit 2; }
case "$LIBC" in
  musl|gnu) ;;
  *) echo "✗ --libc 只能是 musl 或 gnu，当前：$LIBC"; exit 2;;
esac
ENDPOINT="${ENDPOINT%/}"
case "$ENDPOINT" in
  https://*) ;;
  http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*) ;;
  *) echo "✗ 只允许 https endpoint（本地调试可用 http://localhost 或 http://127.0.0.1）"; exit 2;;
esac

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in x86_64|amd64) ARCH=x64;; aarch64|arm64) ARCH=arm64;; esac

echo "→ endpoint=$ENDPOINT project=$PROJECT os=$OS arch=$ARCH"

# 发布通道：预编译二进制。Linux 分 musl（静态，默认）与 gnu（受限沙箱 DNS 兜底）；
# macOS 用 darwin 产物（Apple Silicon / Intel）。
# 不在客户端做 pip/cargo 回退：PyPI 版本落后，cargo 又要求本机编译，均不符合统一安装入口。
case "$OS-$ARCH" in
  linux-x64)   BIN="synapse-agent-x86_64-linux-${LIBC}" ;;
  linux-arm64) BIN="synapse-agent-aarch64-linux-${LIBC}" ;;
  darwin-x64)  BIN="synapse-agent-x86_64-apple-darwin" ;;
  darwin-arm64) BIN="synapse-agent-aarch64-apple-darwin" ;;
  *)
    echo "✗ 当前只发布 Linux x64/arm64 与 macOS x64/arm64 预编译包；你的平台是 ${OS}-${ARCH}。"
    echo "  已停止安装，不会自动 pip/cargo，也不会在本机编译。请让管理员提供对应平台安装包。"
    exit 1
    ;;
esac

case "$OS" in
  darwin) echo "→ 通道：预编译二进制（macOS ${ARCH}）" ;;
  *) if [ "$LIBC" = "gnu" ]; then echo "→ 通道：预编译二进制（动态 glibc）"
     else echo "→ 通道：预编译二进制（静态 musl，免 glibc）"; fi ;;
esac
  mkdir -p "${HOME}/.local/bin"
  TMP="$(mktemp)"
  trap 'rm -f "$TMP"' EXIT INT TERM
  curl -fsSL "$ENDPOINT/dl/${BIN}" -o "$TMP" || { echo "✗ 下载失败：$ENDPOINT/dl/${BIN}"; exit 1; }
  # 校验值动态取服务端：先 .sha256 边车，再 /dl 响应头；都拿不到就拒绝安装
  WANT="$(curl -fsSL "$ENDPOINT/dl/${BIN}.sha256" 2>/dev/null | awk '{print $1}' | head -1 || true)"
  if [ -z "$WANT" ]; then
    WANT="$(curl -fsSI "$ENDPOINT/dl/${BIN}" 2>/dev/null | awk 'tolower($1)=="x-sha256:"{print $2}' | tr -d '\r' | head -1 || true)"
  fi
  [ -n "$WANT" ] || { echo "✗ 拿不到 sha256，拒绝安装未校验的二进制"; exit 1; }
  if command -v sha256sum >/dev/null 2>&1; then GOT="$(sha256sum "$TMP" | cut -d' ' -f1)"
  elif command -v shasum >/dev/null 2>&1; then GOT="$(shasum -a 256 "$TMP" | cut -d' ' -f1)"
  else echo "✗ 本机没有 sha256sum/shasum，拒绝安装"; exit 1; fi
  [ "$WANT" = "$GOT" ] || { echo "✗ 校验失败 want=$WANT got=$GOT"; exit 1; }
  echo "  ✓ sha256 校验通过 ($GOT)"
  install -m 755 "$TMP" "${HOME}/.local/bin/synapse-agent"
  # macOS 上二进制来自 R2，可能带隔离属性，会弹"无法验证开发者"
  if [ "$OS" = "darwin" ]; then
    xattr -d com.apple.quarantine "${HOME}/.local/bin/synapse-agent" 2>/dev/null || true
  fi

CFG="${HOME}/.synapse-agent/config.json"
PID_FILE="${HOME}/.synapse-agent/agent.pid"
LOG_FILE="${HOME}/.synapse-agent/agent.log"
BIN="${HOME}/.local/bin/synapse-agent"

# 接入：有 token 直接 init；没有就自助注册（enroll 内部本地生成 token + 落 600 配置）
if [ -n "$TOKEN" ]; then
  "$BIN" init --endpoint "$ENDPOINT" --project "$PROJECT" --token "$TOKEN" ${AGENT:+--agent "$AGENT"}
else
  echo "→ 未提供 token：走自助注册（本地生成 token，项目 auto_enroll=1 时当场签发）"
  set +e
  "$BIN" enroll --endpoint "$ENDPOINT" --project "$PROJECT" ${AGENT:+--agent "$AGENT"} --wait "$WAIT"
  ENROLL_RC=$?
  set -e
  if [ "$ENROLL_RC" -ne 0 ]; then
    echo "✗ 自助注册失败（exit=$ENROLL_RC）。可改用管理员发的 token：--token TOKEN 重跑。"
    exit 1
  fi
fi

[ -f "$CFG" ] || {
  if [ -z "$TOKEN" ]; then
    echo "！还没有配置：申请已提交，等待管理员在 /admin 批准后重跑本脚本（不必再给 token）。"
    exit 1
  fi
  echo "✗ 配置未生成：$CFG"; exit 1; }

stop_nohup() {
  if [ -f "$PID_FILE" ]; then
    OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
      echo "→ 停止旧的后台进程 pid=$OLD_PID"
      kill "$OLD_PID" 2>/dev/null || true
      sleep 1
      if kill -0 "$OLD_PID" 2>/dev/null; then
        kill -9 "$OLD_PID" 2>/dev/null || true
      fi
    fi
    rm -f "$PID_FILE"
  fi
}

rotate_log() {
  if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)" -gt 5242880 ]; then
    mv "$LOG_FILE" "$LOG_FILE.1" 2>/dev/null || true
  fi
}

start_nohup() {
  if ! command -v nohup >/dev/null 2>&1; then
    echo "→ 未找到 nohup；请手动常驻："
    echo "    ${BIN} run"
    return 0
  fi
  : >> "$LOG_FILE"
  chmod 600 "$LOG_FILE" 2>/dev/null || true
  rotate_log
  # 关键：必须脱离当前会话/进程组（setsid），否则安装脚本所在 shell 一退出，
  # 子进程会被一起回收——这就是“明明启动成功、过一会儿却掉线”的根因。
  if command -v setsid >/dev/null 2>&1; then
    setsid sh -c 'echo $$ > "$1"; exec "$2" run' sh "$PID_FILE" "$BIN" \
      >>"$LOG_FILE" 2>&1 </dev/null &
    SPAWNED=$!
    sleep 1
    NEW_PID="$(cat "$PID_FILE" 2>/dev/null || printf '%s' "$SPAWNED")"
  else
    nohup "${BIN}" run >>"$LOG_FILE" 2>&1 </dev/null &
    NEW_PID=$!
  fi
  printf '%s\n' "$NEW_PID" > "$PID_FILE"
  chmod 600 "$PID_FILE" 2>/dev/null || true
  sleep 1
  if kill -0 "$NEW_PID" 2>/dev/null; then
    echo "✓ 已后台启动（pid=$NEW_PID，已脱离当前会话）"
    echo "  日志：$LOG_FILE"
  else
    echo "！后台进程启动后退出，最近日志："
    tail -n 20 "$LOG_FILE" 2>/dev/null || true
    exit 1
  fi
}

# 常驻：统一交给二进制的 autostart（Windows 计划任务 / macOS LaunchAgent / systemd --user），
# 这样三条平台只有一份实现，装完即开机自启 + 崩溃自拉；失败再回退 nohup。
if [ "$AUTOSTART" -eq 1 ]; then
  stop_nohup
  echo "→ 注册开机自启（$(uname -s)）"
  set +e
  AS_OUT="$("$BIN" autostart --action enable 2>&1)"
  AS_RC=$?
  set -e
  # 不依赖固定空格：不同版本的 JSON 美化/紧凑输出都应识别。
  if [ "$AS_RC" -eq 0 ] && printf '%s' "$AS_OUT" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
    echo "✓ 已注册自启并启动（登录即起，崩溃自动重启）"
  else
    echo "！自启注册失败，回退 nohup 后台启动。原因：$(printf '%s' "$AS_OUT" | tr '\n' ' ' | cut -c1-200)"
    start_nohup
  fi
else
  echo "→ 已指定 --no-autostart，只做 nohup 后台启动"
  start_nohup
fi

echo "✓ 完成。配置在 ${CFG}（600），token 只在本地。"
echo "  查看状态：${BIN} status    容量/清理：${BIN} disk --action status"
