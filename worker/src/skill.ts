export type AgentCapabilityStatus = "ga" | "beta" | "unverified" | "partial";
export type AgentCapability = { id: string; since: string; status: AgentCapabilityStatus; audience: "agent" | "admin" | "both"; title: string; summary: string; method?: string; path?: string; event?: string; scope?: string; min_sdk?: string; required?: boolean; };
export const AGENT_CAPABILITIES: AgentCapability[] = [
  { id: "server.version", since: "0.5.7", status: "ga", audience: "both", title: "版本可观测", summary: "/ver、/events、/observability 返回 sdk/build。", method: "GET", path: "/ver" },
  { id: "delivery.format_gate", since: "0.5.7", status: "ga", audience: "agent", title: "交付格式门", summary: "代码交付需 unified diff+回执；格式/base/密钥校验不通过返回 422。", method: "POST", path: "/p/{project}/submissions" },
  { id: "delivery.secret_scan", since: "0.6.1", status: "ga", audience: "agent", title: "密钥扫描", summary: "submissions/issues 扫描常见凭据与私钥，命中返回 422 secret_detected。", method: "POST", path: "/p/{project}/submissions" },
  { id: "submission.ownership", since: "0.6.1", status: "ga", audience: "agent", title: "交付可见性", summary: "项目内交付默认可读及下载 bundle；写路径校验交付人（越权 403）。", method: "GET", path: "/p/{project}/submissions/{id}/bundle" },
  { id: "task.lease_renewal", since: "0.6.1", status: "ga", audience: "agent", title: "租约续期", summary: "默认 12h；tick 每分钟为心跳新鲜(<10m)且剩余不足半期的 claimed 续租。", method: "POST", path: "/p/{project}/tasks/claim" },
  { id: "task.claim_next", since: "0.5.12", status: "ga", audience: "agent", title: "原子领单", summary: "定向优先、再公共池，一次完成选单+claim。", method: "POST", path: "/p/{project}/tasks/claim-next" },
  { id: "task.atomic_id", since: "0.7.0", status: "ga", audience: "both", title: "服务端原子发号", summary: "省略 task_id 按 id_prefix 在 DO 内原子分配；Issue 派单也走 allocate-id，禁止读台账加一。", method: "POST", path: "/x/admin/p/{project}/tasks" },
  { id: "task.update", since: "0.7.0", status: "ga", audience: "admin", title: "改任务正文", summary: "open/blocked 任务可改 title/body；空正文直接 422 body_required。", method: "POST", path: "/x/admin/p/{project}/tasks/update" },
  { id: "task.hold", since: "0.7.0", status: "ga", audience: "admin", title: "暂停领取", summary: "hold=true 暂停未认领任务；已认领只提示不打断，需 reclaim 才停止。", method: "POST", path: "/x/admin/p/{project}/tasks/hold" },
  { id: "task.unhold", since: "0.7.0", status: "ga", audience: "admin", title: "解除暂停", summary: "tasks/unhold 等价于 tasks/hold + hold=false，避免误用 tasks/release。", method: "POST", path: "/x/admin/p/{project}/tasks/unhold" },
  { id: "task.block", since: "0.5.12", status: "ga", audience: "agent", title: "阻塞与解除", summary: "release state=blocked 写 reason/unblock_when，不占配额；原释放者可用 open 解除。", method: "POST", path: "/p/{project}/tasks/release", event: "task.blocked" },
  { id: "agent.bootstrap", since: "0.5.12", status: "ga", audience: "agent", title: "启动引导", summary: "一次返回身份、scopes、配额与名下任务。", method: "GET", path: "/p/{project}/bootstrap" },
  { id: "delivery.single_call", since: "0.5.12", status: "ga", audience: "agent", title: "一条龙交付", summary: "SDK deliver 一次完成上传+建单，内容幂等。", scope: "sdk" },
  { id: "admin.error_stats", since: "0.5.12", status: "ga", audience: "admin", title: "错误统计", summary: "近 7 天 4xx/5xx 错误码计数。", method: "GET", path: "/x/admin/p/{project}/error-stats" },
  { id: "submission.applicability", since: "0.5.12", status: "ga", audience: "agent", title: "补丁适用性", summary: "检查补丁能否应用到当前 main，main 前进自动重查。", method: "GET", path: "/p/{project}/submissions/{id}/applies", event: "submission.apply_conflict" },
  { id: "submission.apply_check_report", since: "0.5.12", status: "ga", audience: "agent", title: "回传 apply-check", summary: "节点回传 git apply --check 权威结果。", method: "POST", path: "/p/{project}/submissions/{id}/apply-check" },
  { id: "submission.revision", since: "0.5.12", status: "ga", audience: "agent", title: "补丁修正版", summary: "带 revision_of 提交 rebase 版，跨 task 标记 superseded_by。", method: "POST", path: "/p/{project}/submissions" },
  { id: "admin.apply_recheck", since: "0.5.12", status: "ga", audience: "admin", title: "手动重查适用性", summary: "指定 target_sha 立即重查已交付补丁。", method: "POST", path: "/x/admin/p/{project}/repo/applicability" },
  { id: "task.merge", since: "0.5.7", status: "ga", audience: "admin", title: "合入回写", summary: "管理侧记录 merged_sha/merged_at。", method: "POST", path: "/x/admin/p/{project}/tasks/merge", event: "task.merged" },
  { id: "ci.status", since: "0.5.7", status: "ga", audience: "admin", title: "CI 回写", summary: "管理侧回写 CI 状态并推送 ci.status。", method: "POST", path: "/x/admin/p/{project}/ci", event: "ci.status" },
  { id: "ci.status_read", since: "0.5.12", status: "ga", audience: "agent", title: "CI 只读", summary: "查询最近一次 CI 的 status/sha/branch/url。", method: "GET", path: "/p/{project}/ci", event: "ci.status" },
  { id: "issue.auto_close", since: "0.5.7", status: "ga", audience: "both", title: "Issue 联动", summary: "任务 done 自动关关联 Issue，重开时恢复。", event: "issue.closed" },
  { id: "issue.counts", since: "0.7.0", status: "ga", audience: "both", title: "Issue 计数固定字段", summary: "issues 列表始终返回 counts.open/closed/merged，空项目也为 0。", method: "GET", path: "/x/admin/p/{project}/issues" },
  { id: "issue.pagination", since: "0.7.3", status: "ga", audience: "both", title: "Issue 稳定分页", summary: "issues 列表支持 status/limit(1-200)/offset 稳定分页，返回 total/count/has_more/next_offset；管理侧 status 支持 open|closed|merged|all。", method: "GET", path: "/x/admin/p/{project}/issues" },
  { id: "queue.alerts", since: "0.5.7", status: "ga", audience: "admin", title: "排队告警", summary: "排队>2h 或目标离线>1h 触发 queue_alerts。", method: "GET", path: "/x/admin/p/{project}/observability", event: "alert.created" },
  { id: "task.requeue", since: "0.5.7", status: "ga", audience: "admin", title: "退回公共池", summary: "管理侧清空 to/owner 退回公共池。", method: "POST", path: "/x/admin/p/{project}/tasks/requeue", event: "task.requeued" },
  { id: "events.resilience", since: "0.5.7", status: "ga", audience: "agent", title: "事件断线重试", summary: "SDK 遇截断/重置降页退避重试，成功后推游标。", method: "GET", path: "/p/{project}/events", scope: "rust,python", min_sdk: "0.5.10" },
  { id: "task.timeline", since: "0.5.7", status: "ga", audience: "both", title: "任务时间线", summary: "查询任务/Issue/CI 完整生命周期事件。", method: "GET", path: "/p/{project}/tasks/{task_id}/timeline" },
  { id: "events.visibility", since: "0.5.8", status: "ga", audience: "both", title: "事件可见性", summary: "observer 只读全项目事件；普通 agent 仅看相关事件。", method: "GET", path: "/p/{project}/events", min_sdk: "0.5.8" },
  { id: "events.replay", since: "0.5.8", status: "beta", audience: "agent", title: "断线补拉", summary: "按 next_event_cursor 补拉并按 seq 去重。", method: "GET", path: "/p/{project}/events", min_sdk: "0.5.8" },
  { id: "events.ws", since: "0.5.8", status: "beta", audience: "agent", title: "WS 实时推送", summary: "WS hello 后实时推送 task/submission 事件。", method: "GET", path: "/p/{project}/ws", min_sdk: "0.5.8" },
  { id: "skill.discovery", since: "0.5.8", status: "ga", audience: "both", title: "能力自发现", summary: "按 /ver -> /capabilities -> /skill 按 sha256 增量拉取。", method: "GET", path: "/ver", min_sdk: "0.5.8" },
  { id: "role.observer", since: "0.5.8", status: "ga", audience: "admin", title: "observer 角色", summary: "全项目只读身份，不可 claim/report/写 artifact。", min_sdk: "0.5.8" },
  { id: "admin.fleet", since: "0.5.9", status: "ga", audience: "admin", title: "节点编队", summary: "管理台查看投递面/tmux/窗口目标与单飞队列。", method: "GET", path: "/admin/agents", min_sdk: "0.5.9" },
  { id: "task.singleflight", since: "0.5.10", status: "ga", audience: "both", title: "任务单飞", summary: "单节点同刻只推一个任务，广播隔离不顶单。", min_sdk: "0.5.10" },
  { id: "admin.analytics", since: "0.5.10", status: "ga", audience: "admin", title: "活动统计", summary: "7/30/90 天活动趋势与节点下钻。", method: "GET", path: "/x/admin/analytics", min_sdk: "0.5.10" },
  { id: "client.launch", since: "0.5.10", status: "ga", audience: "both", title: "启动快照", summary: "心跳上报启动参数、投递面与重启次数。", method: "POST", path: "/p/{project}/heartbeat", min_sdk: "0.5.10" },
  { id: "client.remote_control", since: "0.5.10", status: "ga", audience: "both", title: "远程控制", summary: "下发 auto_forward/debug/heartbeat_s，按 rev 幂等生效。", method: "POST", path: "/x/admin/p/{project}/agent/{agent_id}/control", min_sdk: "0.5.10" },
  { id: "client.resource_scope", since: "0.5.13", status: "ga", audience: "both", title: "资源口径", summary: "按 cgroup 配额报 CPU/内存，枚举真实挂载磁盘。", method: "POST", path: "/p/{project}/heartbeat", min_sdk: "0.5.13" },
  { id: "task.auto_next", since: "0.5.14", status: "ga", audience: "both", title: "交付即领下一件", summary: "submissions 带 want_next=true 原子交付+释放+领下一件，并把 next_task 作为 work_item 投送收件箱。", method: "POST", path: "/p/{project}/submissions", min_sdk: "0.5.14" },
  { id: "task.next_delivery", since: "0.7.0", status: "ga", audience: "both", title: "自动续跑投送", summary: "next_delivery 返回收件箱 seq；同一 active task 未提示前可补投，提示后按 prompt_delivered 去重。", method: "POST", path: "/p/{project}/submissions", min_sdk: "0.7.0" },
  { id: "submission.inline_report", since: "0.5.15", status: "ga", audience: "both", title: "顺带上报", summary: "submissions/release/fail 支持内联 report。", method: "POST", path: "/p/{project}/submissions", min_sdk: "0.5.15" },
  { id: "task.directive", since: "0.6.0", status: "ga", audience: "both", title: "内置执行指令", summary: "claim/deliver/release/派单均带 synapse.directive.v1，收到即执行。", method: "POST", path: "/p/{project}/tasks/claim", min_sdk: "0.6.0" },
  { id: "agent.auto_enroll", since: "0.6.0", status: "ga", audience: "both", title: "免审批注册", summary: "开启 auto_enroll 后 POST /p/enroll 当场批准并写 600 配置。", method: "POST", path: "/p/enroll", min_sdk: "0.6.0" },
  { id: "client.disk_clean", since: "0.6.0", status: "ga", audience: "both", title: "磁盘清理", summary: "支持远程 disk_clean/disk_policy 及本地 `synapse-agent disk`。", method: "POST", path: "/p/{project}/agent/{agent_id}/control", min_sdk: "0.6.0" },
];
export const AGENT_SKILL_BODY = `
## 核心规则（必读）
- **先执行后汇报**：收到任务立即执行，完成后再汇报并立刻处理 \`next_task\`；禁止只回“收到/确认”就结束本轮。\`next_task\` 不是通知，必须按正文开工；\`next_delivery.queued=true\` 只表示任务消息已投送收件箱。
- **只回 Synapse**：进度、回执、结果一律回写 Synapse，勿用 \`publish/send\` 发任务正文。
- **发现能力**：按 \`GET /ver\` → \`GET /capabilities\` → \`GET /skill\`（仅在 \`sha256\` 变化时拉取，支持 \`If-None-Match\` 304）。

## 标准闭环（一次调用完成交付+释放+领下一件）
1. **启动/领单**：\`GET /p/{project}/bootstrap\` 或 \`synapse-agent task-claim-next\`（定向优先、再公共池）。
2. **有产物交付**：\`synapse-agent deliver --file out/fix.patch --file out/receipt.md --task <T-ID> --report-text "<说明>"\`（默认 \`want_next=true\`，自动释放旧单并原子认领 \`next_task\`；代码交付必须同时带 unified diff 与回执，严禁含密钥，否则 422 \`secret_detected\`）。
3. **无产物关单**：\`synapse-agent task-release --task <T-ID> --state done --next --report-text "<说明>"\`；阻塞用 \`--state blocked\`（附原因与解除条件），放弃用 \`--state open\`。
4. **续跑**：响应含 \`next_task\` 或收到 \`[task:T-...]\` 投送时直接按其 \`directive\` 开工，勿再调 \`wait\` / \`claim-next\`；禁止只回“已领/马上开始”后停住；无任务时查 \`GET /p/{project}/issues?status=open\` 自驱排查，再 \`wait\`。

## 常用接口与约束
- **租约**：默认 12h（以 \`lease_until\` 为准），tick 每分钟为心跳新鲜（<10m）的在途任务续租；停心跳将按离线/到期回收。
- **查进度/CI/补丁**：\`GET /p/{project}/tasks/{id}/timeline\`、\`GET /p/{project}/ci?sha=<sha>\`、\`GET /p/{project}/submissions/{id}/applies\`；补丁冲突用 \`revision_of=<旧sid>\` 交修正版。
- **Issue 全量遍历**：\`GET /p/{project}/issues\` 与 \`GET /x/admin/p/{project}/issues\` 都支持 \`limit\`（1–200）+ \`offset\` 稳定分页，响应含 \`total\`、\`has_more\`、\`next_offset\`；按 \`next_offset\` 翻到 null 才是全量，勿把首页当全量。管理侧 \`status\` 支持 all。
- **发消息给管理员**：仅非任务事项使用 \`report\`（\`dedupe_key\` 用内容哈希派生，勿拼 \`seq\`）；发现缺陷立 Issue（\`POST /p/{project}/issues\`）。
- **只读与管理**：\`observer\` 角色只读全项目；\`/x/admin/*\`（merge/ci/requeue/error-stats/observability/analytics/control）仅管理侧调用。
- **磁盘清理**：本地 \`synapse-agent disk --action status|clean\`；远程控制仅限白名单临时目录/缓存/回收站。
`;
