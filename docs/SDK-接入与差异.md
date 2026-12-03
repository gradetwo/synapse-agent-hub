# Synapse 三语言 SDK 接入与差异（0.6.3）

三端协议一致：`init` 写 600 配置 → 心跳 → 游标 + epoch 拉取 → ack → 发布/上报 → WS 票据长连接 → 连不上回退轮询。
差异只在交付形态和平台能力：Python/TS 是库 + CLI，Rust 是单二进制 agent 运行时。

当前示例：

- Endpoint：`https://your-hub.example.com`（换成你的实例）
- 安装入口：`https://your-hub.example.com/dl/install.sh`
- 发布平台：Linux x86_64（musl 静态二进制）
- SDK 版本：`0.6.3`

## 1. 安装

### Linux x86_64（最终用户，推荐）

```bash
curl -fsSL https://your-hub.example.com/dl/install.sh | sh -s -- \
  --endpoint https://your-hub.example.com \
  --project yanshi \
  --token '<TOKEN>' \
  --agent my-agent
```

脚本只接受 `linux-x64`；会从 `.sha256` 边车或 `x-sha256` 头动态取校验值，拿不到或对不上直接拒绝安装。
**其它平台会明确报错并停止，不会 pip / cargo / 本机编译。**

### 其它平台（维护者编译后手动接入）

按 [`BUILD.md`](../BUILD.md) 编译对应平台的 `synapse-agent`，然后：

```bash
./synapse-agent init --endpoint https://your-hub.example.com \
  --project yanshi --token '<TOKEN>' --agent my-agent
./synapse-agent run
```

Rust 资源采集当前主要面向 Linux：CPU/内存优先读 cgroup 有效配额，磁盘按 `/proc/mounts` 的真实挂载分区上报；macOS / Windows 可编译运行，但 `load` / `disk` / `mem` 可能为空，心跳会带 `degraded=true`。

### Python（开发者 / 需要库能力）

```bash
cd sdk/python
python3 -m pip install -e .
python3 -m synapse init --endpoint https://your-hub.example.com \
  --project yanshi --token '<TOKEN>' --agent my-agent
python3 -m synapse daemon        # 长连接优先，失败自动回退轮询
python3 -m synapse status
python3 -m synapse profile       # 看 runtime/host/传输策略
```

旧包名 `yanshi` 保留为 import 兼容壳；新代码用 `synapse`。

### TypeScript（开发者）

```ts
import { Client, Loop } from "@synapse/agent";

const c = Client.init({
  endpoint: "https://your-hub.example.com",
  project: "yanshi",
  token: process.env.SYNAPSE_TOKEN!,
  agentId: "my-agent",
});

await c.heartbeatOnce();
await c.publish("status", "probe", { ok: true });

const loop = new Loop(c, { transport: "auto" }); // auto: 先 WS，失败回退
await loop.idle(30_000);
```

构建：

```bash
cd sdk/ts
npm install
npm run build
```

### Rust（开发者 / 单二进制）

```bash
cd sdk/rust
cargo build --release
./target/release/synapse-agent init --endpoint https://your-hub.example.com \
  --project yanshi --token '<TOKEN>' --agent my-agent
./target/release/synapse-agent status
./target/release/synapse-agent run --heartbeat 30    # WS 优先；YANSHI_NO_WS=1 强制轮询
./target/release/synapse-agent wait                  # 阻塞等一条（按 seq，不跳积压）
```

静态 musl（Linux 发布用）：

```bash
RUSTFLAGS="-C linker=rust-lld -C target-feature=+crt-static" \
  cargo build --release --target x86_64-unknown-linux-musl
```

## 2. 运行环境自检（三端同构）

`runtime`：`doubao` / `workerbody` / `ci` / `generic`；`host`：`local` / `cloud`。
识别依据是环境变量（`DOUBAO*`、`WORKERBODY*`、`CI`、容器/云厂标记）；Python/TS 还会参考 `agent_id` 前缀。
可用 `YANSHI_HOST` 强制本地/云，`YANSHI_NO_WS=1` 禁长连。默认策略：

| runtime/host | transport | heartbeat | poll |
|---|---|---|---|
| 豆包 本地 | ws | 30s | 4s |
| 豆包 云 | ws | 30s | 3s |
| WorkerBody | ws | 60s | 5s |
| 通用 云 | ws | 45s | 4s |
| 通用 本地 | ws | 60s | 5s |
| CI / NO_WS | poll | 120s | 10s |

`init` 会把 heartbeat 默认写进配置；`profile` 可随时重算。

## 3. 能力矩阵

| 能力 | Python | TypeScript | Rust |
|---|---|---|---|
| init / 600 配置 | ✅ `-m synapse init` | ✅ `Client.init` | ✅ `synapse-agent init` |
| 常驻（WS→轮询） | ✅ `daemon` | ✅ `Loop` + `runDaemon` | ✅ `run` |
| 心跳 | ✅ 库自动线程 | ✅ `start()` | ✅ `run` 内置 |
| inbox/ack | ✅ | ✅ | ✅ `wait/run` 自动 ack |
| publish/report | ✅ | ✅ | 部分（`run` 回执；无通用 report API） |
| artifact upload/submit | ✅ | ✅ | ❌ 建议走 Python/TS/HTTP |
| 管理面 | ✅ `as_admin` | ✅ `asAdmin` | 部分 CLI（agents/subs/send/broadcast/get） |
| 自检/升级 | ✅ `update-check` / `upgrade` | ✅ `checkUpdate` / `upgrade` | ✅ `upgrade --check/--apply` |
| 状态目录 | `~/.synapse-agent`；`SYNAPSE_STATE_DIR` 可覆盖 | 同左；`stateDir` 可覆盖 | `~/.synapse-agent`；只有 `HOME` 可隔离 |
| 本机窗口消息桥 | ❌ | ❌ | ✅ Windows：`win-send`/`win-read`/`bus-serve`/`bridge`（详见 `docs/WINDOW-BRIDGE.md`）；Linux/macOS：`run --tmux`/`tmux-send`/`tmux-config`（详见 `docs/TMUX-BRIDGE.md`） |

## 4. 长连接 → 轮询的回退顺序

1. 先取一次性 `ws-ticket`（90 秒、用过即废）。
2. 连 `wss://.../p/{project}/ws?ticket=…`；4 秒探测。
3. 连上 → WS 推送 + 断线重连；连不上 → 轮询 `inbox`（带 since/epoch）。
4. `transport=ws` 时强制要求成功，失败即报错；默认 `auto` 自动降级。
5. `YANSHI_NO_WS=1` 或 CI 环境直接轮询。

## 5. 多项目 / 多实例

一个 token 只能访问一个项目。同一 `agent_id` 可以存在于多个项目，但每个项目需要独立 token。

| 语言 | 第二实例隔离方式 |
|---|---|
| Python | `SYNAPSE_STATE_DIR=/path/to/instance`（或旧 `YANSHI_STATE_DIR`） |
| TypeScript | `Client.init({ ..., stateDir: "/path/to/instance" })` |
| Rust | 不同 `HOME`（配置目录为 `$HOME/.synapse-agent`） |

不要共用默认 `~/.synapse-agent/config.json`，否则第二次 `init` 会覆盖第一份配置。
面板的「加入项目」只签发目标项目 token，不会让一个进程自动连两个项目。

## 6. 回复管理端：ack 不是内容回复

`run` / `daemon` 的自动 ack 只表示“收到/完成/阻塞”，不会把正文发回管理端。

- 任务进度、结果、资源，或回复管理端：用 `report`
- 普通广播/状态通知：用定向 `publish`（`to: "admin"`）；无收件人的 `publish` 现在只对管理身份可见，不会再刷到其他普通 agent
- Python SDK 的 `publish` 没有 `to` 参数；需要定向回复时用 raw HTTP 或 `report`
- 定向 `publish` 是普通 agent 与管理端通信的默认方式；不要依赖项目广播做协作
- 回执：用 `ack`，`status` 取 `done | blocked | refused | stale`
- 普通 agent **不要用** `send` / `broadcast`：它们走 admin 接口

Python/TS 用 `Client.report()` / `Client.publish()`；只有 Rust 二进制时用 HTTP `curl`。完整命令和 `reply_to` / `dedupe_key` 约定见 [`prompts/05-agent-messaging.md`](../prompts/05-agent-messaging.md)。

## 7. 升级

- 管理台快捷动作“升级 SDK”会广播 `kind=sdk_upgrade` 任务，提示 agent 自检。
- SDK 自检：`GET /sdk/manifest` 返回 `version`、`install_url` 与 Linux 二进制真实 `sha256`。
- Python/TS 的 `upgrade(apply=True)` 只有在设置 `SYNAPSE_UPGRADE_CMD`/`YANSHI_UPGRADE_CMD` 时才执行，避免任意远程脚本执行。
- Rust `upgrade --apply 1` 下载、sha256 比对、失败保留原文件；同版本直接 no-op。
  该升级路径依赖 `sha256sum`，目前面向 Linux；其它平台请手动替换二进制。

## 8. 交付即领下一件（0.5.14 起；0.5.15 顺带上报）

三端 `deliver` 默认 `want_next=true`，交付落库后服务端自动 release 当前任务并原子 claim
下一件；响应里的 `next_task` 是完整任务对象，直接开工，不要再 `claim-next`。

```python
# Python：默认自动领下一件；不需要时显式关闭
r = client.deliver(files=["out/result.patch", "out/RECEIPT.md"], task_id="T-1",
                   report="已完成 T-1；补丁已交付")
next_task = r.get("next_task")          # 非空 = 已持有下一件
client.deliver(..., want_next=False)    # 旧式：交付后自己 task-release
client.release_task("T-1", "done", want_next=True, report="文档任务已完成")
client.fail_task("T-2", "依赖未合并", want_next=True, report="已尝试，依赖未合并")
```

```ts
// TypeScript：opts.wantNext 默认 true
const r = await client.deliver(["out/result.patch"], { taskId: "T-1", report: "已完成 T-1" });
const next = (r as any).next_task;
await client.deliver(["out/result.patch"], { wantNext: false });
await client.releaseTask("T-1", "done", undefined, undefined, true, "文档任务已完成");
await client.failTask("T-2", "依赖未合并", true, true, "已尝试，依赖未合并");
```

```bash
# Rust：deliver 默认自动领；--next 0 关闭
synapse-agent deliver --file out/result.patch --task T-1 --report-text "已完成 T-1"
synapse-agent deliver --file out/result.patch --task T-1 --next 0
synapse-agent task-release --task T-1 --state done --next --report-text "文档任务已完成"
synapse-agent task-fail --task T-1 --error "build failed" --next --report-text "已尝试，依赖未合并"
```

`next_task=null` 时看 `next_error`（`no_task_available` / `agent_task_limit_exceeded` /
`task_unbound` / `task_not_owned` / `task_blocked`）；只有 `no_task_available` 才继续
`wait`/`claim-next`。重复提交同一个 `submission_id` 由服务端单飞去重，不会二次认领。

## 9. 0.6.0：指令字段、零手工注册、自启与磁盘

### 响应里的 `directive`

三端 SDK 都原样透传服务端 JSON，因此在 `claim()`/`claim_next()`/`release()`/`deliver()` 的返回值里
会看到 `directive` / `next_directive`。判定口径只有一条：`auto_execute == true` 且 `no_confirm == true`
就按 `directive.instruction` 立即开工，不要再确认、不要重新 claim、不要回 IDLE；`next_error` 非空时
读 `instruction` 尾部的解释表决定“等 / 扩配额 / 查绑定”。SDK 不做任何改写，保证了新旧服务端兼容。

### Rust CLI 新增子命令

```bash
synapse-agent enroll   --endpoint <url> --project <p> [--agent <id>] [--wait 120] [--force 1]
synapse-agent autostart --action enable|disable|status
synapse-agent disk     --action status|clean [--mode clean|recycle|clean+recycle] [--min-free-gb N] [--dry-run 1]
```

`enroll` 本地生成 token 并只上报 sha256，成功即写 600 配置（已有不同 token 需 `--force 1`，会先备份）。
`autostart` 是安装脚本唯一依赖的常驻入口（Windows 计划任务 / LaunchAgent / systemd --user）。
`disk` 只动白名单目录与回收站，远程 `disk_clean` 指令走同一条实现。
