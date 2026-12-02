#!/usr/bin/env bash
# 从 wrangler.example.toml 生成本地自部署配置；不覆盖作者的 wrangler.toml。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$ROOT/wrangler.example.toml"
OUTPUT="$ROOT/wrangler.selfhost.toml"
DOMAIN=""
D1_ID=""
ADMIN_EMAILS=""
GITHUB_REPO=""
ACCESS_TEAM=""
ACCESS_AUD=""
R2_BUCKET="agent-artifacts"
WORKER_NAME="synapse-agent-hub"
FORCE=0

usage() {
  cat <<'EOF'
用法：scripts/selfhost-init.sh --d1-id <uuid> --admin-email <email> [选项]

必填：
  --d1-id UUID          Cloudflare D1 database_id（npx wrangler d1 create agent_hub）
  --admin-email EMAIL   管理台 Access 白名单，可用逗号分隔多个邮箱

常用：
  --domain DOMAIN       自定义域名（如 hub.yourdomain.com）；不填则用 workers.dev
  --repo OWNER/REPO     GITHUB_REPO，用于 base_sha 远端存在性检查；可留空
  --bucket NAME         R2 bucket，默认 agent-artifacts
  --name NAME           Worker 名称，默认 synapse-agent-hub
  --access-team DOMAIN  Cloudflare Access team domain；与 --access-aud 成对
  --access-aud AUD      Cloudflare Access application AUD
  --output PATH         默认 wrangler.selfhost.toml
  --force               覆盖已存在的输出文件
  -h, --help

生成后：
  WRANGLER_CONFIG=wrangler.selfhost.toml ./scripts/deploy.sh bootstrap --fresh --yes
EOF
}

die() { printf '✗ %s\n' "$*" >&2; exit 1; }
need_arg() {
  [ "$#" -ge 2 ] && [ -n "$2" ] || die "选项 $1 需要参数"
  case "$2" in --*) die "选项 $1 需要参数" ;; esac
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain) need_arg "$1" "${2:-}"; DOMAIN="$2"; shift 2 ;;
    --d1-id) need_arg "$1" "${2:-}"; D1_ID="$2"; shift 2 ;;
    --admin-email) need_arg "$1" "${2:-}"; ADMIN_EMAILS="$2"; shift 2 ;;
    --repo) need_arg "$1" "${2:-}"; GITHUB_REPO="$2"; shift 2 ;;
    --access-team) need_arg "$1" "${2:-}"; ACCESS_TEAM="$2"; shift 2 ;;
    --access-aud) need_arg "$1" "${2:-}"; ACCESS_AUD="$2"; shift 2 ;;
    --bucket) need_arg "$1" "${2:-}"; R2_BUCKET="$2"; shift 2 ;;
    --name) need_arg "$1" "${2:-}"; WORKER_NAME="$2"; shift 2 ;;
    --output) need_arg "$1" "${2:-}"; OUTPUT="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    -h|--help|help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
done

[ -f "$TEMPLATE" ] || die "缺少模板：$TEMPLATE"
[ -n "$D1_ID" ] || die "必须提供 --d1-id"
[ -n "$ADMIN_EMAILS" ] || die "必须提供 --admin-email（未配置时 Access 身份会全部拒绝）"
[ -n "$R2_BUCKET" ] || die "--bucket 不能为空"
[ -n "$WORKER_NAME" ] || die "--name 不能为空"

# 统一去掉域名协议和尾部斜杠，避免生成 https://https://...
DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%/}"
ACCESS_TEAM="${ACCESS_TEAM#http://}"; ACCESS_TEAM="${ACCESS_TEAM#https://}"; ACCESS_TEAM="${ACCESS_TEAM%/}"
if [ -n "$DOMAIN" ] && ! [[ "$DOMAIN" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]]; then
  die "--domain 不是合法主机名：$DOMAIN"
fi
if [ -n "$DOMAIN" ] && [[ "$DOMAIN" == *example.com* || "$DOMAIN" == *your-hub* ]]; then
  die "--domain 仍是占位符：$DOMAIN，请换成真实域名"
fi
if ! [[ "$D1_ID" =~ ^[0-9a-fA-F-]{36}$ ]]; then
  die "--d1-id 应为 D1 UUID（36 位，含短横线）：$D1_ID"
fi
if ! [[ "$R2_BUCKET" =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]]; then
  die "--bucket 只允许小写字母、数字、短横线（3-63）：$R2_BUCKET"
fi
if ! [[ "$WORKER_NAME" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  die "--name 只允许小写字母、数字、短横线：$WORKER_NAME"
fi
if [ -n "$GITHUB_REPO" ] && ! [[ "$GITHUB_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  die "--repo 必须是 owner/repo：$GITHUB_REPO"
fi
IFS=',' read -r -a _emails <<< "$ADMIN_EMAILS"
for _email in "${_emails[@]}"; do
  _email="${_email#"${_email%%[![:space:]]*}"}"
  _email="${_email%"${_email##*[![:space:]]}"}"
  [ -n "$_email" ] || die "--admin-email 不能包含空项"
  [[ "$_email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] \
    || die "--admin-email 不是合法邮箱：$_email"
done
unset _emails _email
if { [ -n "$ACCESS_TEAM" ] && [ -z "$ACCESS_AUD" ]; } || { [ -z "$ACCESS_TEAM" ] && [ -n "$ACCESS_AUD" ]; }; then
  die "--access-team 与 --access-aud 必须同时提供或同时省略"
fi
if [ -n "$ACCESS_TEAM" ] && ! [[ "$ACCESS_TEAM" =~ ^[A-Za-z0-9.-]+$ ]]; then
  die "--access-team 不是合法域名：$ACCESS_TEAM"
fi
if [ -n "$ACCESS_AUD" ] && ! [[ "$ACCESS_AUD" =~ ^[A-Fa-f0-9]{64}$ ]]; then
  die "--access-aud 应为 64 位十六进制 AUD"
fi

if [ -e "$OUTPUT" ] && [ "$FORCE" != 1 ]; then
  die "输出文件已存在：$OUTPUT（确认覆盖请加 --force）"
fi

mkdir -p "$(dirname "$OUTPUT")"
D1_ID="$D1_ID" ADMIN_EMAILS="$ADMIN_EMAILS" GITHUB_REPO="$GITHUB_REPO" \
ACCESS_TEAM="$ACCESS_TEAM" ACCESS_AUD="$ACCESS_AUD" R2_BUCKET="$R2_BUCKET" \
WORKER_NAME="$WORKER_NAME" DOMAIN="$DOMAIN" \
python3 - "$TEMPLATE" "$OUTPUT" <<'PY'
import os
import re
import sys
from pathlib import Path

template, output = Path(sys.argv[1]), Path(sys.argv[2])
text = template.read_text(encoding="utf-8")
values = {
    "__D1_DATABASE_ID__": os.environ["D1_ID"],
    "__ADMIN_EMAILS__": os.environ["ADMIN_EMAILS"],
    "__GITHUB_REPO__": os.environ["GITHUB_REPO"],
    "__CF_ACCESS_TEAM_DOMAIN__": os.environ["ACCESS_TEAM"],
    "__CF_ACCESS_AUD__": os.environ["ACCESS_AUD"],
    "__R2_BUCKET__": os.environ["R2_BUCKET"],
}
for key, value in values.items():
    text = text.replace(key, value)

name = os.environ["WORKER_NAME"]
text = re.sub(r'(?m)^name\s*=\s*"[^"]*"', f'name = "{name}"', text, count=1)

domain = os.environ["DOMAIN"]
if domain:
    route = f'routes = [\n  {{ pattern = "{domain}", custom_domain = true }}\n]'
    old = '# routes = [\n#   { pattern = "hub.yourdomain.com", custom_domain = true }\n# ]'
    if old not in text:
        raise SystemExit("模板里找不到 routes 占位块")
    text = text.replace(old, route, 1)
    text = text.replace("workers_dev = true", "workers_dev = false", 1)

leftovers = sorted(set(re.findall(r'__[A-Z0-9_]+__', text)))
if leftovers:
    raise SystemExit("仍有未替换占位符：" + ", ".join(leftovers))
output.write_text(text, encoding="utf-8")
PY

chmod 600 "$OUTPUT" 2>/dev/null || true
printf '✓ 已生成 %s\n' "$OUTPUT"
if [ -n "$DOMAIN" ]; then
  printf '  endpoint: https://%s\n' "$DOMAIN"
else
  printf '  endpoint: 部署后在 Cloudflare 控制台查看 workers.dev 地址，或设置 SYNAPSE_ENDPOINT\n'
fi
printf '  下一步: WRANGLER_CONFIG=%s ./scripts/deploy.sh bootstrap --fresh --yes\n' "$OUTPUT"
