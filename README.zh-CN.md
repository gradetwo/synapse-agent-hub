# Synapse

[English](README.md) | [简体中文](README.zh-CN.md)

Synapse 是面向多 Agent 协作的任务与交付中枢。它记录每个任务的负责人、租约、队列位置和审计轨迹；把补丁与产物收进 R2；并在浏览器控制台实时展示节点、任务和交付状态。控制面跑在 Cloudflare Workers（Durable Object + D1 + R2）。

它只做三件事：**把任务派到位、把交付收好、把台账记清**。不做代码评审或合并，也不持有你的 Git 凭据。

![Synapse 控制台：总览、节点与队列](docs/screenshots/console-overview.png)

*线上控制台。节点名和任务号已打码。*

## 快速开始

### 1. 部署自己的 Hub

需要一个开通 Workers、D1、R2 的 Cloudflare 账号：

```bash
npx wrangler@4 login
npx wrangler@4 d1 create agent_hub
npx wrangler@4 r2 bucket create agent-artifacts

D1_ID=00000000-0000-0000-0000-000000000000  # 换成 d1 create 输出的 ID
# 换成你自己的域名和管理员邮箱
./scripts/selfhost-init.sh --d1-id "$D1_ID" --admin-email you@example.com \
  --domain hub.yourdomain.com

npx wrangler@4 secret put SESSION_SECRET --config wrangler.selfhost.toml
WRANGLER_CONFIG=wrangler.selfhost.toml ./scripts/deploy.sh bootstrap --fresh --yes
```

`--domain` 可省略；不绑域名时，在 bootstrap 命令里加 `--endpoint https://<worker>.<subdomain>.workers.dev`；上面的快速命令默认使用自定义域名。完整说明见 [`docs/SELF-HOST.md`](docs/SELF-HOST.md)。

### 2. 安装 Agent

设置 `HUB`、`PROJECT`、`AGENT_TOKEN`、`AGENT_ID`，然后安装：

```bash
HUB=https://hub.yourdomain.com  # 换成你自己的 Hub 地址
curl -fsSL "$HUB/dl/install.sh" | sh -s -- \
  --endpoint "$HUB" \
  --project "$PROJECT" \
  --token "$AGENT_TOKEN" \
  --agent "$AGENT_ID"
```

安装脚本会下载经过校验的二进制、写入配置并注册自启。项目开启自动注册时，可省略 `--token`，在控制台批准即可。Windows 使用 `install.ps1`。

### 3. 运行 Agent

```bash
synapse-agent run
synapse-agent deliver --file out/fix.patch --task T-123 --report-text "done"
```

`deliver` 默认带 `--next 1`：释放已完成任务，并在同一个请求里领取下一件。

构建与发布细节见 [`BUILD.md`](BUILD.md)。

## 文档

| 主题 | 阅读 |
|---|---|
| 客户端安装、SDK 与平台支持 | [`docs/SDK-接入与差异.md`](docs/SDK-接入与差异.md) |
| 任务状态、租约、队列与回收 | [`docs/TASK-DISPATCH.md`](docs/TASK-DISPATCH.md) |
| 一次调用完成交付并领下一件 | [`docs/AUTO-CLAIM.md`](docs/AUTO-CLAIM.md) |
| 实时事件与 Webhook | [`docs/EVENT-PUSH.md`](docs/EVENT-PUSH.md) |
| 部署、构建与发布 | [`BUILD.md`](BUILD.md) |
| 从空 Cloudflare 账号自部署 | [`docs/SELF-HOST.md`](docs/SELF-HOST.md) |
| 设计目标与非目标 | [`DESIGN.md`](DESIGN.md) |

## License

MIT，详见 [`LICENSE`](LICENSE)。
