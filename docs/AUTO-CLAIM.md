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
  "next_source": "claimed"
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
