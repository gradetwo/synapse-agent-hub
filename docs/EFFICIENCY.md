# 调度、重试与效率观测（0057）

本批在 0056 客户端事件通道之上补齐三项运维闭环：优先级/公平调度、任务失败重试与死信、端到端可观测性。所有新增能力都向后兼容：旧客户端不传 `priority` / `deadline_at` / `max_attempts` 时按默认值运行。

## 1. 优先级与公平调度

任务新增字段：

| 字段 | 说明 |
|---|---|
| `priority` | `0..3`，0=P0 最高，3=P3 最低；缺省 2 |
| `deadline_at` | epoch ms 或 ISO 时间；逾期任务自动按 P0 排序，并计入 SLA 违约 |
| `effective_priority` | 服务端按排队时长计算的有效优先级，越小越先下发 |

排序规则（定向任务的 `queued` 队列）：

1. 有效优先级：基础优先级每排队 30 分钟提升一级，最低到 P0，避免低优先级饿死；
2. 截止时间更早的优先；
3. 同优先级按创建时间 FIFO。

`deadline_at` 在 10 分钟内到期时至少提升到 P1；已逾期直接按 P0 排序。排队期间不会提前注入任务，仍由 `promoteQueue` 在并发槽释放时按上述顺序补位。

创建任务时可直接传：

```json
{
  "task_id": "T-0057",
  "title": "fix parser",
  "body": "...",
  "to": "agent-a",
  "priority": 0,
  "deadline_at": "2026-11-25T12:00:00+08:00",
  "max_attempts": 3
}
```

管理台“任务”卡片新增优先级、截止时间、最多尝试三个输入；任务表的 P0/P1 徽标、截止时间和“退避 Ns”都直接来自服务端记录。

## 2. 失败重试与死信

执行节点在 `claimed` 状态下上报失败：

```http
POST /p/{project}/tasks/fail
Authorization: Bearer <agent token>
Content-Type: application/json

{"task_id":"T-0057","error":"parser crash at line 42","retryable":true}
```

服务端行为：

- `attempts` 加 1；未达到 `max_attempts` 时进入 `open + queued + next_retry_at`，按 15s 起指数退避（封顶 5 分钟）自动重新参与优先级队列；
- 达到上限或 `retryable:false` 时进入 `state=failed`、`dead_letter=true`，不再自动派发；
- 失败会立即释放并发槽位，队列里的其它任务先补位；失败任务在退避结束前不会被 `promoteQueue` 提前下发；
- 有未取走交付的任务拒绝失败上报，避免把已交付的工作当成失败；
- 管理端 `POST /x/admin/p/{project}/tasks/retry`（body `{task_id, reason}`）可手动重试死信/阻塞任务：清零本轮 `attempts`，累加 `manual_retries`，重新入优先级队列。

新增事件：`task.failed`、`task.retry_scheduled`、`task.retried`、`task.dead_lettered`。事件只通知，不进入任务队列；真正的工作正文仍是带 `work_item:true` 的 `task.dispatched` / `task.retried`。

SDK：

- Python：`client.fail_task(task_id, error, retryable=True)`
- TypeScript：`client.failTask(taskId, error, retryable = true)`
- Rust CLI：`task-fail --task <id> --error <text> [--retryable false]`（省略 `--task` 时使用 `active_task.json`）

成功上报失败后，SDK/CLI 会清掉本地 active task，避免 dispatcher 继续把下一条任务挡住。

## 3. 端到端可观测性

### API

```http
GET /x/admin/p/{project}/observability?window_ms=86400000
```

返回：

- `summary`：活跃/WIP、队列深度、退避中、公共池、窗口完成数、失败数、死信数、SLA 违约数、等待 P50/P95、周期 P50/P95、失败率、每小时吞吐；
- `lanes`：每个节点的在线状态、并发上限、在途数、队列数、退避数、最老等待、等待 P95、利用率、窗口完成/失败/死信；
- `recent_dead`：最近的死信任务、失败原因和尝试次数；
- `queue_alerts`：排队超过 2 小时或目标离线超过 1 小时的任务，带 `reason` / `age_ms` / `to_alive`，最多 20 条；
- `server_version`：`{sdk, build}`，用于区分 manifest 版本与实际 worker；
- `health`：`ok` / `warn` / `bad` 及原因（死信、最老排队超过 2 小时、排队任务超时/目标离线、等待 P95 超过 30 分钟）。

单任务时间线：

```http
GET /x/admin/p/{project}/tasks/timeline?task_id=T-0057
```

合并热窗口消息、D1 归档消息、交付记录、任务字段里程碑和关联 issue 生命周期，返回 `task.created → task.queued → task.dispatched → task.claimed → task.failed/task.retry_scheduled → task.retried → task.merged → task.done`，以及 `issue.created/issue.dispatched/issue.closed` 的完整链路；实际消息和字段记录会自动去重。

### 管理台

“任务 / 效率观测”页新增：

- 六项 KPI：队列深度、最老等待、周期 P95、吞吐、失败率、死信/SLA；
- 节点队列 lane：并发、排队、退避、最老等待、等待 P95、窗口完成/失败；
- 死信列表：点击直接打开任务时间线并重试；
- “最老排队 / 离线目标”面板：超过 2 小时或目标离线超过 1 小时的排队任务，可打开时间线或“退回公共池”；
- 任务行新增“时间线”按钮；死信/失败任务额外显示“重试”；已 done/released 任务可回写“合入”；
- 时间线合并关联 issue 的创建/关闭/重开/合并事件，查一单不用再翻 Issue 页。

### 指标口径

- **等待**：`created_at → notified_at`；当前仍在排队的任务按 `now - created_at` 计入；
- **周期**：`created_at → closed_at`，仅统计窗口内 `done` 的任务；
- **失败率**：窗口内 `failed_window / (done_window + failed_window)`；
- **吞吐**：窗口内完成数 / 窗口小时数；
- **利用率**：节点在途任务数 / 该节点的并发上限。

## 4. 兼容与边界

- 旧任务记录没有 `priority`、`attempts`、`max_attempts` 时分别按 2、0、3 读取；
- 旧版客户端仍可 claim/release；只有调用 `tasks/fail` 才进入新重试状态；
- 交付被拒后的 `reopen_on_reject` 与自动重试是两条独立路径：前者是验收驳回，后者是执行失败，不会互相覆盖；
- 手动重试会保留 `last_error` 作为审计记录，但清零 `attempts`，避免死信永远无法恢复。


## 5. 0.5.7 S1–S7 补充

合入/CI 回写、交付内容门、release 后 issue 补关、版本可观测、排队告警/退回公共池、SDK 断流重试与 issue 时间线联动，详见 `docs/IMPROVE-20261125.md`。

## 6. 0.5.14 交付即领下一件

旧闭环每个任务要发三次状态变更：`submissions`（交付）→ `tasks/release`（关单）→
`tasks/claim-next`（领下一件），中间任何一步失败都会让节点停在“已交付但没领新单”的空档。

0.5.14 把后两步合并进 `submissions` 的响应：

- 交付成功落库后自动 release 当前任务；
- 同一个 DO 内原子 claim 下一件，排除刚释放的任务；
- 响应直接带 `next_task`（完整正文）+ `claim_id` + `claim_expires_at`。

对 agent 来说，单任务的手工 API 调用从 **3 次降到 1 次**；正常连续干活时，节点不需要在
`release` 与 `claim-next` 之间插入 `wait`，空档从“两次 RTT + 调度轮询”降到 0。
`tasks/release` 和 `tasks/fail` 也支持 `want_next`，无产物任务与失败重试走同一套闭环。

护栏：`want_next` 默认 false（旧客户端不变）；`claim-next` 单飞，已有在手任务时返回原任务，
重复提交不会领第二件；空池/配额满/任务不归本人时返回 `next_error`，不硬派。

0.5.15 再把 `report` 合进同一调用：`submissions`/`tasks/release`/`tasks/fail` 的 `report` 字段（或 Rust
`--report-text`）会在交付/释放/失败上报成功后由服务端内部写成 report 事件，失败不回滚主操作。
带产物的任务从 `report + submissions + release/claim` 三次调用压成 **一次 `deliver`**；失败上报也支持 `task-fail --report-text`；
无产物任务用 `task-release --next --report-text` 一次完成。report 写入失败只在
`report_error` 里说明，不影响交付/释放结果。
