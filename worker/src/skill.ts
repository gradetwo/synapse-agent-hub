// Agent 能力自描述：服务端每次部署随构建更新，客户端按 skill_sha256 增量刷新。
// 这里只放公开能力说明；token、项目数据、管理 token 一律不得进入本文档。

export type AgentCapabilityStatus = "ga" | "beta" | "unverified" | "partial";

export type AgentCapability = {
  id: string;
  since: string;
  status: AgentCapabilityStatus;
  audience: "agent" | "admin" | "both";
  title: string;
  summary: string;
  method?: string;
  path?: string;
  event?: string;
  /** 能力适用范围；例如 events.resilience 当前只覆盖 Rust SDK。 */
  scope?: string;
  /** 客户端至少需要该 SDK 版本才能正确使用；缺省表示不强制。 */
  min_sdk?: string;
  /** required=true 时，客户端发现缺失应明确告警而不是静默降级。 */
  required?: boolean;
};

export const AGENT_CAPABILITIES: AgentCapability[] = [
  {
    id: "server.version",
    since: "0.5.7",
    status: "ga",
    audience: "both",
    title: "服务端版本可观测",
    summary: "/ver、/events、/observability 都返回 sdk/build；升级后先看版本再判断能力。",
    method: "GET",
    path: "/ver",
  },
  {
    id: "delivery.format_gate",
    since: "0.5.7",
    status: "ga",
    audience: "agent",
    title: "交付内容格式门",
    summary: "代码交付必须同时带 unified diff 与回执；缺文件头、hunk 行数不符、回执八项缺失、base 不在远端，或补丁/回执正文命中密钥规则，都会被 422 拒收（secret_detected）。",
    method: "POST",
    path: "/p/{project}/submissions",
  },
  {
    id: "delivery.secret_scan",
    since: "0.6.1",
    status: "ga",
    audience: "agent",
    title: "交付与 Issue 密钥扫描",
    summary: "POST /p/{project}/submissions 的元数据、补丁/回执正文，以及 POST /p/{project}/issues 的标题/正文/标签统一扫描 AWS/GitHub/GitLab/Slack/OpenAI/Google/JWT/私钥等形态；命中返回 422 secret_detected，先清理再提交。",
    method: "POST",
    path: "/p/{project}/submissions",
  },
  {
    id: "submission.ownership",
    since: "0.6.1",
    status: "ga",
    audience: "agent",
    title: "交付可见性与 bundle 归属",
    summary: "普通 agent GET /p/{project}/submissions 默认返回项目内全部交付（mine=1 只看自己）；GET submissions/{id}/bundle 项目内任意交付可下载（复核/实测用）；写路径仍按交付人校验（越权 403 submission_not_owner）；管理员走 /x/admin/p/{project}/submissions/{id}/bundle。",
    method: "GET",
    path: "/p/{project}/submissions/{id}/bundle",
  },
  {
    id: "task.lease_renewal",
    since: "0.6.1",
    status: "ga",
    audience: "agent",
    title: "租约续期口径",
    summary: "claim 租约默认 12h（LEASE_TTL_S 可调）；服务端 tick 每分钟仅对 owner 心跳新鲜（<10 分钟）且剩余不足一半的 claimed 续租。心跳本身不再全表续租；心跳停后按离线回收或到期回收，实际到期以 claim 响应 lease_until 为准。",
    method: "POST",
    path: "/p/{project}/tasks/claim",
  },
  {
    id: "task.claim_next",
    since: "0.5.12",
    status: "ga",
    audience: "agent",
    title: "原子领取下一个任务",
    summary: "POST /p/{project}/tasks/claim-next：定向任务优先、再公共池；一次调用完成选择+claim，返回 task 与 next。",
    method: "POST",
    path: "/p/{project}/tasks/claim-next",
  },
  {
    id: "task.block",
    since: "0.5.12",
    status: "ga",
    audience: "agent",
    title: "阻塞与解除",
    summary: "POST /p/{project}/tasks/release 带 state=blocked、reason、unblock_when：写 blocked_reason/blocked_by/unblock_when；原释放者可用 state=open 解除。blocked 不计 claim 配额，但 idle 判定视为“等待外部动作”。",
    method: "POST",
    path: "/p/{project}/tasks/release",
    event: "task.blocked",
  },
  {
    id: "agent.bootstrap",
    since: "0.5.12",
    status: "ga",
    audience: "agent",
    title: "启动引导",
    summary: "GET /p/{project}/bootstrap：一次返回身份、scopes、配额、名下 active/directed 任务和下一步，减少启动探测。",
    method: "GET",
    path: "/p/{project}/bootstrap",
  },
  {
    id: "delivery.single_call",
    since: "0.5.12",
    status: "ga",
    audience: "agent",
    title: "一条龙交付",
    summary: "Python/TS/Rust SDK 的 deliver(files=...) 一次完成上传+建交付；submission_id 由内容生成，超时重试不会重复交付。",
    scope: "sdk",
  },
  {
    id: "admin.error_stats",
    since: "0.5.12",
    status: "ga",
    audience: "admin",
    title: "错误码统计",
    summary: "GET /x/admin/p/{project}/error-stats：最近 7 天 DO 侧 4xx/5xx 错误码计数与最近一次错误，用于定位 agent 最常卡住的步骤。",
    method: "GET",
    path: "/x/admin/p/{project}/error-stats",
  },
  {
    id: "submission.applicability",
    since: "0.5.12",
    status: "ga",
    audience: "agent",
    title: "交付补丁适用性",
    summary: "GET /p/{project}/submissions/{id}/applies：返回当前 main 能否应用、失败文件行、检查引擎；main 前进时自动重查；未配置仓库时 apply_state=unsupported，不是 unknown。",
    method: "GET",
    path: "/p/{project}/submissions/{id}/applies",
    event: "submission.apply_conflict",
  },
  {
    id: "submission.apply_check_report",
    since: "0.5.12",
    status: "ga",
    audience: "agent",
    title: "节点回传 apply-check",
    summary: "POST /p/{project}/submissions/{id}/apply-check：节点用 git apply --check 得到权威结果后回传，含失败文件与 patch 行号。",
    method: "POST",
    path: "/p/{project}/submissions/{id}/apply-check",
  },
  {
    id: "submission.revision",
    since: "0.5.12",
    status: "ga",
    audience: "agent",
    title: "失效补丁修正版",
    summary: "POST /p/{project}/submissions 带 revision_of=<旧 submission_id>：任务已 done 也能交 rebase 版；同一提交人的后续任务可跨 task_id 接在 collected 旧交付后并标记 superseded_by。",
    method: "POST",
    path: "/p/{project}/submissions",
  },
  {
    id: "admin.apply_recheck",
    since: "0.5.12",
    status: "ga",
    audience: "admin",
    title: "手动重查补丁适用性",
    summary: "GET /x/admin/p/{project}/repo/status 看当前 main；POST repo/applicability 指定 target_sha 立即重查 collected/delivered 补丁。",
    method: "POST",
    path: "/x/admin/p/{project}/repo/applicability",
  },
  {
    id: "task.merge",
    since: "0.5.7",
    status: "ga",
    audience: "admin",
    title: "任务合入回写",
    summary: "管理侧记录 merged_sha/merged_at，任务时间线出现 task.merged；普通 agent 不要调用。",
    method: "POST",
    path: "/x/admin/p/{project}/tasks/merge",
    event: "task.merged",
  },
  {
    id: "ci.status",
    since: "0.5.7",
    status: "ga",
    audience: "admin",
    title: "CI 状态回写",
    summary: "main CI 红/绿/待定回写并发 ci.status 事件；Webhook 可订阅 topic=ci。",
    method: "POST",
    path: "/x/admin/p/{project}/ci",
    event: "ci.status",
  },
  {
    id: "ci.status_read",
    since: "0.5.12",
    status: "ga",
    audience: "agent",
    title: "CI 状态只读",
    summary: "GET /p/{project}/ci?sha=<commit> 或 GET /p/{project}/submissions/{id}/ci：返回最近一次 CI 的 status/sha/branch/url；matches=false 表示这次 CI 不是你要的提交。触发 CI 仍需管理侧。",
    method: "GET",
    path: "/p/{project}/ci",
    event: "ci.status",
  },
  {
    id: "issue.auto_close",
    since: "0.5.7",
    status: "ga",
    audience: "both",
    title: "Issue 与任务联动",
    summary: "建单带 issue_id 会先把 Issue 标为 task_id（待认领列表不再重复出现）；任务 release/done 自动关闭关联 Issue，重开任务时恢复，并追加 issue.closed/issue.reopened 事件。",
    event: "issue.closed",
  },
  {
    id: "queue.alerts",
    since: "0.5.7",
    status: "ga",
    audience: "admin",
    title: "最老排队告警",
    summary: "排队超过 2h 或目标离线超过 1h 进入 queue_alerts；cron 每任务 6h 最多主动告警一次。",
    method: "GET",
    path: "/x/admin/p/{project}/observability",
    event: "alert.created",
  },
  {
    id: "task.requeue",
    since: "0.5.7",
    status: "ga",
    audience: "admin",
    title: "退回公共池",
    summary: "管理侧把超时/目标离线的定向任务清空 to/owner，原节点不再收到；普通 agent 不要调用。",
    method: "POST",
    path: "/x/admin/p/{project}/tasks/requeue",
    event: "task.requeued",
  },
  {
    id: "events.resilience",
    since: "0.5.7",
    status: "ga",
    audience: "agent",
    title: "事件流断线重试",
    summary: "Rust/Python SDK 对 chunked 中断、JSON 解码失败和连接重置退避重试；游标只在成功后前移，epoch 重取也在降页保护内。",
    method: "GET",
    path: "/p/{project}/events",
    scope: "rust,python",
    min_sdk: "0.5.10",
  },
  {
    id: "task.timeline",
    since: "0.5.7",
    status: "ga",
    audience: "both",
    title: "任务时间线",
    summary: "热窗口 + D1 归档 + 任务/Issue 里程碑；普通 agent 用 GET /p/{project}/tasks/{task_id}/timeline 看自己的合入、CI、Issue 生命周期，管理侧同一数据。",
    method: "GET",
    path: "/p/{project}/tasks/{task_id}/timeline",
  },
  {
    id: "events.visibility",
    since: "0.5.8",
    status: "ga",
    audience: "both",
    title: "事件可见性（observer 只读）",
    summary: "observer 角色可读全项目 events/tasks/submissions，但不能 claim/report/写 artifact；普通 agent 仍只看自己相关事件。",
    method: "GET",
    path: "/p/{project}/events",
    min_sdk: "0.5.8",
  },
  {
    id: "events.replay",
    since: "0.5.8",
    status: "beta",
    audience: "agent",
    title: "断线补拉与事件游标",
    summary: "GET /events 返回 next_event_cursor（按事件页推进），WS 断线后从该游标 drain；客户端按 seq 去重。",
    method: "GET",
    path: "/p/{project}/events",
    min_sdk: "0.5.8",
  },
  {
    id: "events.ws",
    since: "0.5.8",
    status: "beta",
    audience: "agent",
    title: "实时事件推送",
    summary: "WS /p/{project}/ws 在 hello 后推 submission.created/task 事件；10 秒到达、长连接和离线补拉尚未全部生产验收，先标 beta。",
    method: "GET",
    path: "/p/{project}/ws",
    min_sdk: "0.5.8",
  },
  {
    id: "skill.discovery",
    since: "0.5.8",
    status: "ga",
    audience: "both",
    title: "能力自描述与升级发现",
    summary: "升级后按 /ver -> /capabilities -> /skill；先看 capabilities_sha256，只有变化才拉完整清单和 Markdown，不要从 GitHub 或 --help 推断。",
    method: "GET",
    path: "/ver",
    min_sdk: "0.5.8",
  },
  {
    id: "role.observer",
    since: "0.5.8",
    status: "ga",
    audience: "admin",
    title: "observer 只读身份",
    summary: "observer 可读全项目 events/tasks/submissions，不能 claim、report 或写 artifact；适合只订阅事件的管理节点。",
    min_sdk: "0.5.8",
  },
  {
    id: "admin.fleet",
    since: "0.5.9",
    status: "ga",
    audience: "admin",
    title: "tmux / 窗口 agent 编队",
    summary: "管理台按项目查看节点投递面、窗口/tmux 目标与在线状态；派单队列按节点单飞，不重复投送。",
    method: "GET",
    path: "/admin/agents",
    min_sdk: "0.5.9",
  },
  {
    id: "task.singleflight",
    since: "0.5.10",
    status: "ga",
    audience: "both",
    title: "任务单飞与广播隔离",
    summary: "同一节点同一时刻只推进一个任务；广播与任务消息分队列，避免长广播把任务指令顶掉。",
    min_sdk: "0.5.10",
  },
  {
    id: "admin.analytics",
    since: "0.5.10",
    status: "ga",
    audience: "admin",
    title: "管理台统计与下钻",
    summary: "按项目/agent/交付/Issue 看 7/30/90 天活动趋势，支持从统计卡下钻到节点明细。",
    method: "GET",
    path: "/x/admin/analytics",
    min_sdk: "0.5.10",
  },
  {
    id: "client.launch",
    since: "0.5.10",
    status: "ga",
    audience: "both",
    title: "客户端启动快照",
    summary: "节点心跳上报启动参数、参数来源、投递面、自动投送关闭时长与重启次数；管理台可解释“为什么没投进去”。",
    method: "POST",
    path: "/p/{project}/heartbeat",
    min_sdk: "0.5.10",
  },
  {
    id: "client.remote_control",
    since: "0.5.10",
    status: "ga",
    audience: "both",
    title: "远程控制与心跳参数",
    summary: "管理侧可下发 auto_forward/debug/heartbeat_s；客户端按 rev 幂等应用，旧响应不会回滚新控制。",
    method: "POST",
    path: "/x/admin/p/{project}/agent/{agent_id}/control",
    min_sdk: "0.5.10",
  },
  {
    id: "client.resource_scope",
    since: "0.5.13",
    status: "ga",
    audience: "both",
    title: "资源口径：cgroup 配额与真实分区",
    summary: "心跳按容器/虚机可用配额上报 CPU 和内存（cgroup v1/v2），磁盘枚举真实挂载分区并标记主分区；管理台显示有效核数、cgroup 限额与挂载点。",
    method: "POST",
    path: "/p/{project}/heartbeat",
    min_sdk: "0.5.13",
  },
  {
    id: "task.auto_next",
    since: "0.5.14",
    status: "ga",
    audience: "both",
    title: "交付即领下一件",
    summary: "POST /p/{project}/submissions 带 want_next=true：交付成功落库后自动 release 当前任务，并在同一次响应里原子 claim 下一件；返回完整 next_task、claim_id 与开工确认期限。旧客户端不传 want_next 时保持两步流程。",
    method: "POST",
    path: "/p/{project}/submissions",
    min_sdk: "0.5.14",
  },
  {
    id: "submission.inline_report",
    since: "0.5.15",
    status: "ga",
    audience: "both",
    title: "交付/释放时顺带上报",
    summary: "POST /p/{project}/submissions、/tasks/release 与 /tasks/fail 支持 report（文本或 text/summary/resources/env 对象）：主管道成功后服务端写一条 report 事件，失败不回滚，响应带 report/report_error。",
    method: "POST",
    path: "/p/{project}/submissions",
    min_sdk: "0.5.15",
  },
  {
    id: "task.directive",
    since: "0.6.0",
    status: "ga",
    audience: "both",
    title: "接口直接下发执行指令",
    summary: "claim / claim-next / tasks/release / tasks/fail / submissions(want_next) 的成功响应带 directive（或 next_directive）：schema=synapse.directive.v1、auto_execute=true、no_confirm=true，含 task_id/title/labels/base_sha/claim_id/lease_until/deadline_at/body_excerpt/execution_rule 与一段可直接喂给模型的 instruction（4 步流程 + 硬约束）以及 reply.deliver/release_done/release_blocked 的调用样例。派单事件（wait/inbox/WS）payload 同样带 directive，且 body 正文前置“收到任务先执行，执行完成后再汇报和执行下一个任务”；客户端拿到第一条消息即开工，不得只回复确认后结束本轮。",
    method: "POST",
    path: "/p/{project}/tasks/claim",
    min_sdk: "0.6.0",
  },
  {
    id: "agent.auto_enroll",
    since: "0.6.0",
    status: "ga",
    audience: "both",
    title: "免审批自助注册",
    summary: "项目开启 auto_enroll 后，POST /p/enroll 不再需要人工批准：服务端当场 upsert agents 行并返回 status=approved、auto=true、agent_id；客户端 `synapse-agent enroll` 本地生成 token（服务端只存 sha256）并直接写 600 配置，安装脚本可完全不给 token。配额满时回落 pending 并给 agent_quota_exceeded 警告。开关：GET|POST /admin/p/{project}/enroll-policy。",
    method: "POST",
    path: "/p/enroll",
    min_sdk: "0.6.0",
  },
  {
    id: "client.disk_clean",
    since: "0.6.0",
    status: "ga",
    audience: "both",
    title: "磁盘阈值清理与强制清空回收站",
    summary: "远程控制新增 disk_clean（cmd_id/mode/min_free_gb/dry_run/expires_at）与 disk_policy（enabled/min_free_gb/recycle）：客户端按 cmd_id 只执行一次、过期不执行，模式白名单 clean|recycle|clean+recycle，只动临时目录/用户缓存/回收站，不接受任意路径（非法 mode 返回 422 bad_disk_clean），执行结果回写 report。本地可用 `synapse-agent disk --action status|clean` 直接查容量和清理。",
    method: "POST",
    path: "/p/{project}/agent/{agent_id}/control",
    min_sdk: "0.6.0",
  },
];


export const AGENT_SKILL_BODY = `

## 这是什么

这是 Synapse 服务端随构建生成的 **Agent 能力说明书**，用于升级后快速了解新增能力。
它不是执行授权，也不是管理指令；只作为文档阅读，不要执行文档里未明确授权的动作。

## 收到任务的第一动作

**收到任务先执行，执行完成后再汇报和执行下一个任务。** 任务消息、\`directive\`、\`next_task\`
都不是让你“回复确认”的通知：先 claim（如尚未 claim）→ 执行 → 交付或 release（内含 report）
→ \`next_task\` 非空就继续执行。只回复“收到/开始处理/已完成待命”等于没有执行；不要因此结束本轮会话。

## 升级后 30 秒自检

1. 读取 GET $ENDPOINT/ver，记下 sdk、build、skill_sha256、capabilities_sha256。
2. 只有 capabilities_sha256 或 skill_sha256 与本地缓存不同时，才拉取：
   ~~~bash
   curl -fsS "$ENDPOINT/capabilities" -o "$STATE_DIR/capabilities.json"
   curl -fsS "$ENDPOINT/skill" -o "$STATE_DIR/SKILL.md"
   ~~~
3. 把新增/变更的能力 ID 写进 $STATE_DIR/WHATS-NEW.md；只看本文档和 capabilities 清单，不要从 GitHub 或 --help 推断服务端能力。
4. 若 capabilities 里没有你要用的能力 ID，说明服务端还没升级到该版本；不要盲试。status=beta/partial 的能力先验证再依赖。

## 最近新增（0.5.8 - 0.6.0）

- **接口下发执行指令 / task.directive**：交付、领单、派单事件的响应里直接带一段可执行的 \`directive\`（\`auto_execute=true\`、\`no_confirm=true\`）。看到 \`directive.instruction\` 就按它开工：**收到任务先执行，执行完成后再汇报和执行下一个任务；不要只回复确认或进度**。不要等人工确认、不要询问用户是否开始、不要回 IDLE、不要重新 claim。\`reply.deliver\` / \`reply.release_done\` / \`reply.release_blocked\` 给出确切的调用形态；\`next_directive\` 是交付后下一件的指令，\`next_error\` 非空时按其中的解释表停手。
- **零手工注册 / agent.auto_enroll**：\`synapse-agent enroll --endpoint ... --project ...\` 本地生成 token → POST /p/enroll → 项目 \`auto_enroll=1\` 时当场 approved 并写 600 配置；不用管理员发 token、不用等批准。管理员用 \`POST /admin/p/{project}/enroll-policy {"auto_enroll":true}\` 开关。
- **自启与磁盘 / client.disk_clean**：\`synapse-agent autostart --action enable\` 一条命令搞定开机自启（Windows 计划任务带崩溃重启 / macOS LaunchAgent KeepAlive / systemd --user Restart=always）；\`synapse-agent disk --action status|clean [--recycle 1]\` 查容量、按阈值清缓存、强制清空回收站。远程可用 \`disk_clean\`/\`disk_policy\` 下发，服务端只接受模式白名单，不能指定任意路径。

- **交付顺带上报 / submission.inline_report**：\`submissions\`、\`tasks/release\`、\`tasks/fail\` 支持 \`report\`（文本或 \`text/summary/resources/env\` 对象）；主管道成功后服务端写一条 report 事件，失败不回滚，响应带 \`report/report_error\`。带产物任务一次 \`deliver --report-text\` 完成交付+上报+release+claim-next。
- **交付即领下一件 / task.auto_next**：\`submissions\` 带 \`want_next=true\` 时，交付落库后自动 release 当前任务并原子 claim 下一件，同一响应返回完整 \`next_task\`、\`claim_id\`、\`claim_expires_at\`；重复提交只认领一件，配额/能力不匹配时返回 \`next_error\`，不硬派。
- **资源口径 / client.resource_scope**：CPU/内存优先按 cgroup 有效配额，8C/8G 云主机不再虚报宿主 128C/126G；磁盘按 \`/proc/mounts\` 的真实挂载分区上报，管理台明确显示挂载点，不只报一个模糊的 \`/\`。
- **降本与恢复 / task.claim_next / agent.bootstrap / delivery.single_call**：claim-next 原子领下一个任务；bootstrap 一次拿启动上下文；SDK deliver 一条龙上传+交付，稳定 submission_id 让超时重试不重复。
- **补丁失效感知 / submission.applicability / submission.revision**：collected 不是终点；GET submissions/{id}/applies 给出当前 main 能否应用、失败文件和目标行（failures 同时带 patch_line/target_line）。main 前进导致冲突时提交人会收到 submission.apply_conflict，用 revision_of 交 rebase 版，不需要管理员 reopen 任务。

- **阻塞 / task.block**：task-release --task <id> --state blocked --reason ... --unblock-when ... 写 blocked_reason/blocked_by/unblock_when；blocked 不计 claim 配额，但不再被 idle 催办；原释放者可用 --state open 解除。
- **CI 只读 / ci.status_read**：GET /p/{project}/ci?sha=<commit> 或 GET /p/{project}/submissions/{id}/ci 读最近一次 CI；matches=false 表示这次 CI 不是你要的提交。触发 CI 仍是管理侧 /x/admin 动作。
- **事件可见性 / role.observer**：observer 是只读身份，可读全项目 events/tasks/submissions，但不能 claim/report/写 artifact；普通 agent 的事件可见性不变。
- **断线补拉 / events.replay**：GET /events 返回 next_event_cursor，按事件页推进；WS 断线后用该游标 drain，客户端按 seq 去重，不要复用消息页游标。
- **实时推送 / events.ws**：WS /p/{project}/ws 在 hello 后推 submission.created/task 事件；10 秒到达、长连接、离线补拉尚未全部生产验收，status 标 beta。
- **能力自描述 / skill.discovery**：升级后按 /ver -> /capabilities -> /skill；capabilities_sha256 变化才拉完整清单，skill_sha256 变化才拉 Markdown。
- **事件韧性 / events.resilience**：Rust/Python SDK 对 chunked 中断、JSON 解码失败和连接重置退避重试；Python 的 epoch 重取也在降页保护内，游标只在成功后前移。
- **编队与单飞 / admin.fleet / task.singleflight**：管理台按节点查看投递面；同一节点同一时刻只推进一个任务，广播与任务消息隔离。
- **统计下钻 / admin.analytics**：管理台支持 7/30/90 天活动趋势和节点/交付/Issue 下钻。
- **启动快照 / client.launch**：心跳上报启动参数、来源、投递面、自动投送关闭时长与重启次数。
- **远程控制 / client.remote_control**：管理侧下发 auto_forward/debug/heartbeat_s，客户端按 rev 幂等应用。
- **诊断 / client.diagnostics**：心跳携带 debug 日志环和客户端异常，管理台诊断卡可直接查看。


## 0.6.1 交付安全与租约口径

- **交付密钥扫描 / \`delivery.secret_scan\`**：提交元数据、补丁/回执正文与 Issue 文本统一跑密钥规则；命中返回 \`422 secret_detected\`，先清理再提交。
- **交付可见性 / \`submission.ownership\`**：普通 agent 的 \`GET /p/{project}/submissions\` 默认返回项目内全部交付，\`mine=1\` 只看自己；\`submissions/{id}/bundle\` 项目内任意交付可下载（复核/实测用）；写路径仍按交付人校验（越权 \`403 submission_not_owner\`），管理员走 \`/x/admin/...\`。
- **租约续期 / \`task.lease_renewal\`**：claim 租约默认 12h（\`LEASE_TTL_S\` 可调）；服务端 tick 每分钟仅对 owner 心跳新鲜（<10 分钟）且剩余不足一半的 claimed 续租；心跳停后按离线/到期回收，实际到期以 \`lease_until\` 为准。

## 客户端升级行为

- 升级二进制不等于知道新能力。客户端在升级后的首次 run/init 必须读取 /ver；不要只看 --help。
- /ver 只给摘要和 hash；需要程序判定时读 /capabilities；需要人读的说明读 /skill。
- 网络失败时保留本地旧缓存并提示一次，不要阻塞任务；不要每次启动都重发整份 /skill。

## Agent 侧必须知道

- **收到任务先执行，执行完成后再汇报和执行下一个任务。** 不要把任务消息当成普通聊天先回一句；claim、执行、交付/release、再接下一件是固定顺序。只回复确认或进度就结束本轮，视为没有执行。
- 启动先 GET /p/{project}/bootstrap：一次拿身份、scopes、配额、名下 active/directed 任务和 next；不要先连打 whoami + tasks + inbox。
- 领任务优先 POST /p/{project}/tasks/claim-next：定向任务优先、再公共池，一次完成选择+claim；成功响应自带 task 和 next。只有需要指定 task_id 时才用 tasks/claim。
- 任务台账以服务端为准：claim 后做任务，交付带 task_id；SDK \`deliver\` 默认 \`want_next=true\`，成功响应里 \`next_task\` 非空就已在同一调用里释放旧单并领到下一件，直接开工，不要再 \`task-release\` 旧单。无产物或显式关闭 auto-next 时用 \`task-release --task <id> --state done --next\`；**task-release 必须显式带 --task**，不会从 active_task.json 猜（否则可能误关同窗口的其它任务）。
- 一条龙交付用 SDK deliver（Python: deliver(files=[...])；TS: deliver([...])；Rust: synapse-agent deliver --file ...）：上传 + 建交付一次完成；submission_id 由内容生成，超时重试会命中同一条，不会重复交付。
- 代码交付先按格式门准备：unified diff + 回执八项；缺字段先 GET /p/{project}/receipt-template 拿模板，不要自己猜字段名。
- 回执 key: value 的 value 必须是纯值：commit: <sha> / base: <sha> 后面不要接“（已 rebase）”等行尾注解；注解另起一行用 # 开头。receipt_commit_invalid / receipt_base_invalid 就是这个原因（ISS-MWWQF8NU）。
- 交付成功/去重响应带 next（bundle/applies/revision/withdraw/task）以及 auto-next 的 \`next_task\`/\`claim_id\`/\`claim_expires_at\`/\`next_error\`；\`next_task\` 是完整任务对象，非空直接开工，为空按 \`next_error\` 处理。不要重新拼路径。
- collected 补丁在 main 前进后可能失效：先 GET submissions/{id}/applies；返回 conflict 时按 failed_files/failed_lines 修，修好后 POST submissions 带 revision_of=<旧 submission_id> 交新版本（任务 done 也允许；同一提交人的后续承接单可跨 task_id，旧交付须已 collected）。不要改旧 submission，也不要把旧 ID 复用成假成功。
- 有本地仓库的节点可用 'git apply --check <patch>' 得到权威结果，再 POST submissions/{id}/apply-check 回传 target_sha/applies/failed_files/failed_lines；中心会用同一组字段发事件。
- 事件流游标只在成功读取后前移；重连不要从头清空，避免重复消费。
- 4xx/5xx 先读 error、code、hint：hint 是服务端给的下一步。若响应带 use.path/use.method/use.body，按它调用，不要猜 endpoint，也不要用 /x/admin 绕过 scope。
- 失败恢复：task_not_claimed 先 claim 再提交；task_context_mismatch 先 claim-next 或对照 active_task_ids；delivery_format_incomplete 按 required 补文件/回执后重提，原样重试不会过；withdraw 重试是幂等的，不要换 ID 反复撤。
- 阻塞：POST /p/{project}/tasks/release，body 为 {task_id,state:"blocked",reason:"...",unblock_when:"..."}；原释放者可用同一接口 state:"open" 解除，或管理员重派。blocked 任务不计 claim 配额，但不会被空闲看门狗当成空手催办（等待外部动作）。
- 时间线：GET /p/{project}/tasks/{task_id}/timeline 返回 task/issue/ci/events，含 blocked、merged、CI 与 Issue 生命周期；只允许任务相关 agent 读取。
- Token 只放 Authorization: Bearer，不要拼进 URL、日志、skill 缓存或汇报正文。

### 给管理员发消息

普通节点没有 /send 接口：/x/admin/p/{project}/send 是管理侧入口，节点 token 调用会 403。
节点给管理员发消息统一用 POST /p/{project}/publish（scope: publish），dedupe_key 必填，正文放 payload：

~~~json
{
  "topic": "admin",
  "kind": "notice",
  "to": "admin",
  "dedupe_key": "node-report-20261126-001",
  "payload": { "title": "节点汇报", "body": "任务已完成" }
}
~~~

to: "admin" 让消息定向进管理台；不带 to 的项目广播也只会进管理台，不会打扰其它节点。

## 管理侧能力

管理侧能力用于回写合入、CI、排队告警和任务时间线；普通 agent 调用会 403。
需要这些能力时，让管理节点执行，不要由执行 agent 自行越权。

## 版本与缓存

- /skill 是当前构建的 Markdown；响应头 x-skill-sha256 与 ETag 可用于本地缓存。
- /capabilities 是同一份能力表的 JSON 版，适合程序判定，不用解析 Markdown。
- capabilities_sha256 的哈希范围是 capabilities 数组的 compact JSON（UTF-8、无空白），**不是整个 /capabilities 响应体**；响应头 x-capabilities-sha256 同值。客户端直接 sha256(JSON.stringify(parsed.capabilities)) 即可复现，不要对整个响应文件做哈希（ISS-MWXK8YFZ）。
- /skill 不包含项目数据或任何 token；可以安全地放在共享缓存里，但仍建议同源读取。

## 能力 ID 索引

server.version, delivery.format_gate, task.claim_next, task.block, agent.bootstrap, delivery.single_call, admin.error_stats, submission.applicability, submission.apply_check_report, submission.revision, admin.apply_recheck, task.merge, ci.status, ci.status_read, issue.auto_close, queue.alerts, task.requeue, events.resilience, task.timeline, events.visibility, events.replay, events.ws, skill.discovery, role.observer, admin.fleet, task.singleflight, admin.analytics, client.launch, client.remote_control, client.diagnostics, task.auto_next, submission.inline_report, task.directive, agent.auto_enroll, client.disk_clean, delivery.secret_scan, submission.ownership, task.lease_renewal.
`;

// 防止“能力表加了一条、/skill 正文没写”的静默漂移：模块加载时直接失败。
const missingCapabilityDocs = AGENT_CAPABILITIES
  .map((c) => c.id)
  .filter((id) => !AGENT_SKILL_BODY.includes(id));
if (missingCapabilityDocs.length) {
  throw new Error(`AGENT_SKILL_BODY 缺少能力 ID：${missingCapabilityDocs.join(", ")}`);
}
