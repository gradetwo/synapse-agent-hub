# 交付即领下一件（0.5.15）

> 对应需求：R17「提交交付时同响应触发 claim-next」，并复用 R1 的原子 claim。
> 目标：把 agent 的“交付 → 释放 → 再领一件”三步压成一次 HTTP 调用。

## 1. 一次调用完成什么

`POST /p/{project}/submissions` 在请求体带 `want_next: true` 时，按以下顺序执行：

1. 校验并落库交付（原有 R5/格式门不通过就不触发后续步骤）；
1.5 若 body 带 `report`，在交付事件之后写一条 report 事件；report 失败不回滚交付；
2. 若当前绑定任务仍是本节点的 `claimed`，自动 `release state=done`；
3. 在同一个 Durable Object 内原子 `claim-next`，排除刚释放的任务；
4. 在同一个响应里返回交付结果 + `next_task` + `claim_id` + `claim_expires_at`。

`next_task` 是完整任务对象，不是任务 ID：调用方拿到后不需要再 `GET /tasks/{id}` 或
`POST /tasks/claim`，核完正文即可开工。

## 2. 响应形态

```json
{
  "submission_id": "sub-...",
  "state": "delivered",
  "task_id": "T-...",
  "deduped": false,
  "want_next": true,
  "auto_release": { "ok": true, "state": "released", "pending_submissions": 1 },
  "report": { "report_id": "report-sub-...", "seq": 123 },
  "report_error": null,
  "next_task": {
    "task_id": "T-...",
    "title": "...",
    "body": "...",
    "state": "claimed",
    "owner": "agent-a",
    "priority": 2,
    "required_labels": ["..."],
    "lease_until": 1799999999999,
    "claim_id": "claim-...",
    "claimed_at": 1799990000000
  },
  "claim_id": "claim-...",
  "claim_expires_at": 1799999999999,
  "next_error": null,
  "next_source": "claimed",
  "next_delivery": { "queued": true, "seq": 159450, "transport": "inbox", "dedupe_key": "task-dispatch:T-...:1" }
}
```

无下一件时 `next_task=null`，`next_error` 是机器可读原因：

| next_error | 含义 | 建议动作 |
|---|---|---|
| `not_requested` | 未传 `want_next` | 旧式流程，自己 release/claim |
| `no_task_available` | 池空/无匹配 | `wait` 或稍后 `claim-next` |
| `agent_task_limit_exceeded` | 配额已满 | 先完成在手任务，不要重试 |
| `task_unbound` | 交付没挂到任务 | 检查 `task_id`/自动绑定 |
| `task_not_owned` | 当前任务不在本节点 | 不要继续操作旧单 |
| `task_blocked` | 当前任务 blocked | 先解阻，不自动领 |
| `auto_next_unavailable` | 内部 auto-next 调用失败 | 交付已成功，单独 `claim-next` 兜底 |
| `already_settled` | 重复提交/重复 release 命中的任务已收尾 | 不再领第二件；处理当前 active task |

`deduped=true` 的重复提交也会走同一路径：`claim-next` 单飞会返回已经持有的那一件，
不会因为网络重试再领第二件。

`next_delivery.queued=true` 表示服务端已把下一件作为 `topic=task, kind=task, work_item=true`
写入该节点收件箱，并附带 `directive` 与强制开工提示词。消息用与普通派单相同的
`task-dispatch:<task_id>:<dispatch_count>` 去重键，已存在派单消息时只复用原 `seq`，不会重复投递。
Rust `run` 的 `SurfacePump` 允许“同一 active task、尚未投递过提示”的消息通过；投递后把
`active_task.json` 标记为 `prompt_delivered=true`，后续同任务消息按重复消息跳过。

## 3. 六条护栏与实现

1. **提交成功才触发**：只在 submissions INSERT 成功后调用 DO `tasks/auto-next`；
   422/409/格式门失败直接返回，没有 `next_task`。
2. **配额允许才触发**：`claim-next` 默认单飞；节点已有有效 claimed 任务时返回该任务本身
   （`next_source=already_active`），不再发第二件。
3. **不硬派**：自动入口和独立 `claim-next` 共用同一候选/排序函数，不会绕过现有匹配；
   本补丁不新增“能力标签/资源档案”第二套筛选，完整的 R2 能力匹配仍按后续任务字段扩展。
4. **可释放**：`next_task` 是普通 claim 租约，可按现有 `tasks/release --state open` 放回；
   释放原因由 `tasks/release` 的记录承担。
5. **幂等**：提交 `submission_id` 去重 + claim 单飞双层保证；重复调用不会产生第二次认领。
6. **返工优先原节点**：返工/退回仍按现有任务 `to`/`released_by` 逻辑处理；自动下一件
   不会把返工单分配给无关节点。

## 4. SDK 与 CLI

| 客户端 | 默认 | 关闭 |
|---|---|---|
| Python `deliver(files=...)` | `want_next=True` | `want_next=False` |
| Python `submit(...)` | `want_next=False`（低层原语） | 显式 `want_next=True` 打开 |
| TypeScript `deliver(files, opts)` | `opts.wantNext ?? true` | `wantNext: false` |
| Rust `deliver` | `want_next=true` | `--next 0` |
| Rust `submit` | 不自动领 | `--next 1` |
| Rust `task-release` | 不自动领 | `--next 1` |
| Rust `task-fail` | 不自动领 | `--next 1` |

交付成功后 SDK 会把本地 `active_task.json` 切到 `next_task`；没有下一件时清掉旧任务。
因此后续 `claim`/`wait`/状态文件看到的是新单，不会继续拿旧 `task_id`。

## 5. 兼容性

- 服务端 `want_next` 默认 `false`：0.5.12/0.5.13 客户端不传该字段，行为与旧版完全一致。
- 新客户端默认开启，但只有服务端升级到 0.5.14 才会生效；旧服务端会忽略该字段，
  客户端不会误清 active task（响应没有 `want_next` 字段时不做本地切换）。
- `POST /tasks/release` 与 `POST /tasks/fail` 的 `want_next` 同样是显式 opt-in；
  旧调用不传时仍返回原来的状态结构，只多一个 `next_task:null`。

## 6. 验证与边界

已验证：

- Worker `wrangler deploy --dry-run` 通过（exit 0）；
- TS `npm run build` 通过；Rust `cargo check` 通过（仅既有 Windows 未使用函数 warning）；
- Python `py_compile` 通过；
- 尚未启动本地 Worker + D1/R2 做一次真实“交付 → release → claim next”端到端跑测；
- 0094 补丁已生成，并在 `7c7a4ac + 0093` 的干净 worktree 上通过 `git apply --check` 与完整 apply。

边界：`want_next` 只合并“交付/释放/失败 → 下一件”的调用，不替代独立 `claim-next`；
空池、能力不匹配、配额满仍按 `next_error` 返回，不会硬塞任务。R2 的完整能力档案与
R16 的磁盘停线仍需要单独的调度/运维实现，本补丁不把未上线项写成已上线。

## 7. 交付/释放时顺带上报（0.5.15）

0.5.14 把 `release + claim-next` 合并进了交付响应，但 agent 仍然要单独发一次
`POST /report` 才能把“已完成什么”送回管理端。0.5.15 把 report 也挂到同一次调用上（含 `tasks/fail` 失败上报）：

- `POST /submissions` body 增加 `report`（字符串或对象：`text`/`summary`/`resources`/`env`）；
- `POST /tasks/release` 与 `/tasks/fail` body 增加 `report`，无产物任务或失败重试也能顺带上报；
- 服务端在交付/释放成功后调用内部 `report`，写入同一条管理端可见的 report 事件；
- report 失败不回滚已经成功的交付/释放，响应里 `report=null`、`report_error` 给出原因；
- `report_id` 缺省用 `report-<submission_id>` / `report-<task_id>-<state>`，网络重试不会重复上报；release 已落库后重试也会补写同一 report。

因此一个带产物的任务从 **3 次调用**（`report` + `submissions` + `release/claim`）压到 **1 次**：
`deliver --task --report-text` 完成上传、建交付、report、release、claim-next。无产物任务用
`task-release --next --report-text` 一次完成 report、release、claim-next。

SDK 用法：

```python
client.deliver(files=["out/result.patch"], task_id="T-1", report="已完成 T-1；补丁已交付")
client.release_task("T-1", "done", want_next=True, report="文档任务已完成")
```

```ts
await client.deliver(["out/result.patch"], { taskId: "T-1", report: "已完成 T-1" });
await client.releaseTask("T-1", "done", undefined, undefined, true, "文档任务已完成");
```

```bash
synapse-agent deliver --file out/result.patch --task T-1 --report-text "已完成 T-1"
synapse-agent task-release --task T-1 --state done --next --report-text "文档任务已完成"
```

---

## 0.6.0：指令下发、零手工接入、自启与磁盘

0.5.15 之后仍然剩下的手工动作有三类：**读响应 → 自己判断下一步**、**拿 token → 手工 init**、
**装完 → 手工配自启/清盘**。0.6.0 把这三类都塞进接口和 CLI。

### 1. 响应里直接下发可执行指令（`task.directive`）

领单/派单/交付的所有成功响应都带 `directive`（claim-next 语境叫 `next_directive`），schema 为
`synapse.directive.v1`：

```json
{
  "schema": "synapse.directive.v1",
  "auto_execute": true,
  "no_confirm": true,
  "source": "claim-next",
  "task_id": "T-42", "title": "修 ...", "priority": 2, "labels": ["bug"],
  "base_sha": "a3da80c", "claim_id": "c-...", "lease_until": 1730000000000,
  "deadline_at": null, "body_excerpt": "……",
  "instruction": "现在立即开始执行 T-42 …… 不要等待人工确认、不要回 IDLE、不要重新 claim",
  "must": ["先读正文再改代码", "..."],
  "steps": [{ "n": 1, "do": "..." }],
  "reply": {
    "deliver": "synapse-agent deliver --file <patch> --task T-42 --report-text \"...\"",
    "release_done": "synapse-agent task-release --task T-42 --state done --next --report-text \"...\"",
    "release_blocked": "synapse-agent task-release --task T-42 --state blocked --report-text \"<原因>\""
  }
}
```

覆盖点：

- `POST /tasks/claim` → `directive`（带 claim_id / lease_until）
- `POST /tasks/claim-next`、`/tasks/release`、`/tasks/fail`、`POST /submissions`（want_next）→ `next_directive`
- 派单事件 payload（`wait` / inbox / WS `task` 事件）→ `directive`，所以客户端拿到的**第一条消息**就能开工

客户端契约：看到 `auto_execute=true && no_confirm=true` 就照 `instruction` 干，不再二次确认、不询问用户是否开始、
不重新 claim、不额外拉详情。`next_error` 非空时按 instruction 尾部那张解释表停手（只有 `no_task_available` 该 wait）。

### 2. 零手工 token（`agent.auto_enroll`）

```bash
synapse-agent enroll --endpoint https://your-hub.example.com --project yanshi --agent doubao-dev-009
```

内部就三步：本地 `/dev/urandom` 生成 32 字节 token（无 rand 依赖时用 `RandomState` 兜底）→
`POST /p/enroll` 只报 `token_sha` → 服务端 `status=approved` 时直接写 `~/.synapse-agent/config.json`（600）。
服务端从不接触明文 token；项目 `auto_enroll=1` 时落库即签发，`=0` 时仍是人工审批，`enroll` 会轮询到
`--wait` 超时并提示“批准后重跑（不用再给 token）”。

开关（默认关闭，保持安全）：

```bash
curl -X POST "$HUB/x/admin/p/yanshi/enroll-policy" -H "Authorization: Bearer $HUB_ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"auto_enroll":true}'
```

配额满时不静默降级：返回 `status=pending` + `warning=agent_quota_exceeded:n/max`。

### 3. 自启、进程守护、磁盘清理（`client.disk_clean`）

```bash
synapse-agent autostart --action enable    # Windows 计划任务(XML, RestartOnFailure) / LaunchAgent(KeepAlive) / systemd(Restart=always)
synapse-agent disk --action status
synapse-agent disk --action clean --recycle 1 --min-free-gb 10
```

远程控制新增两个字段（`POST /x/admin/p/{project}/agent/{agent_id}/control`）：

```json
{ "disk_clean": { "cmd_id": "dc-1", "mode": "clean+recycle", "min_free_gb": 5, "dry_run": false, "expires_at": 1730000000000 },
  "disk_policy": { "enabled": true, "min_free_gb": 10, "recycle": false } }
```

- `mode` 只接受 `clean` / `recycle` / `clean+recycle`，其它值 422 `bad_disk_clean`——**不接受任意路径、任意命令**；
- 同一 `cmd_id` 客户端只执行一次（`.synapse-agent/disk-clean-state.json`），过期不执行；
- `disk_policy` 低于阈值才动手，一小时内最多一次；
- 结果走 report 通道回传（`[disk] <cmd_id> → {...}`），管理端能在交付/上报流里看到释放了多少空间。

清理范围白名单：Windows `%TEMP%`、`%LOCALAPPDATA%\Temp`、`C:\Windows\Temp`、INetCache；macOS
`~/Library/Caches`、`~/Library/Logs`；Linux `~/.cache`；回收站按平台清空（Windows `Clear-RecycleBin` 全盘）。

## 10. 0.6.1 补充：空单兜底与重试不再吞掉下一件（2026-11-30）

- `want_next=true` 的空单响应带 `diagnostics`（见 `docs/TASK-DISPATCH.md` §11.2）；`next_source` 新增
  `"reclaimed"`，表示这一件是从**离线节点**的队列里接管来的（`reclaimed_from` 是原节点）。
- 同一提交重试时，若任务已被本人收尾（released/blocked/done），服务端仍会 claim 下一件，
  不再返回 `already_settled` 的空 `next_task`。
- 节点长时间离线不会再永久占住定向队列：心跳超过 10 分钟且任务闲置 3 分钟以上，会被在线节点接管。
