# Synapse 安全审计（2026-11-19，2026-11-20 复核）

审计对象：https://synapse.wangda.today （Cloudflare Worker + Durable Object + D1 + R2，Access 前置）
审计范围：未授权访问、水平越权（同角色跨 agent）、垂直越权（低权限调管理面）、IDOR、信息泄露、
签名/票据重放、参数污染、路径穿越、CORS/Host、时序侧信道、注册接口滥用。

## 一、发现并已修复

### 1) 水平越权：读别人收件箱（高危，已修）
复现：`GET /p/{p}/inbox?agent=rust-client` 带自己的 Bearer。
根因：Worker 已把认证身份作为 `agent` 追加到查询串，但原参数没删，形成
`agent=rust-client&agent=doubao-client`；`URLSearchParams.get()` 取第一个，
于是攻击者传入的值生效，读走别人定向消息。
修复：改为 `q.set("agent", auth.agentId)` 覆盖，而不是 append。
复测：client token 用 `agent=doubao-client|rust-client|*` 三种写法，均只能看到自己的消息。

### 2) 水平越权：替别人回执（中危，已修）
复现：A 的 token 对发给 B 的 seq 回执，返回 `{"ok":true}`；不存在的 seq 也返回 ok。
影响：可伪造任务完成状态、污染管理端进度。
修复：DO `ack` 先取原消息：不存在 → 404 `unknown_seq`；`to` 存在且不等于回执者 → 403 `not_your_message`。
复测：越权回执 403，伪造 seq 404。

### 3) 身份伪造：report/heartbeat 自称他人（中危，已修）
复现：`POST /p/{p}/report` 带 `agent_id=rust-client`。
现状：Worker 侧 `...body, agent_id: auth.agentId, sender: auth.agentId` 覆盖，入库 sender 仍是真实身份；
`heartbeat` 同理，未凭空产生 `ghost-agent`（实测不存在该 agent 记录）。
结论：已阻断，但仍建议客户端不依赖服务端“静默纠正”，后续可改为显式 403。

### 4) API 响应缺安全头（低危，已修）
现象：数据面 JSON 响应没有 CSP / X-Frame-Options / nosniff。
修复：Worker 在 DO 返回处统一加 `SEC_HEADERS`（no-store、nosniff、DENY、no-referrer、CSP default-src 'none'）。

### 5) WS 票据（已核验，无需改）
一次性：同一 ticket 第一次握手 101，第二次 401；过期清理在签发时顺带执行。
token 不进 URL/日志（URL 里只有 ticket）。

### 6) 水平越权：同伴回执/回报串流（信息噪声，已修）
inbox 过滤：先判定定向/广播，再对非管理员视角统一丢弃无 `to` 的 `ack`/`report`（含自己的）。2026-11-19 复核确认此前 `||`/`&&` 优先级使过滤不生效，已在 `project-room.ts` 修正并实测。

## 二、检查通过（未发现可利用问题）

- 未授权：`/x/admin/*` 403 `admin_required`；`/p/*` 401 `missing_token`；`/console`、`/console/admin/*` 由 Access 302 拦截。
- 垂直越权：client token 调 stats/agents/messages/submissions/send/broadcast/issue/revoke/wsstat 全部 403。
- IDOR：client 取 `submissions/{id}/bundle` 403 `insufficient_scope`；admin 对照 200。
- 参数污染：`agent` 重复参数已随第 1 项修复；`agent=*` 不再返回全量视角。
- 路径穿越：`/dl/../etc/passwd`、`/dl/%2e%2e%2f...`、`/dl/a/../../x` 分别 404/400/404，文件名白名单 `^[a-z0-9._-]+$`。
- CORS：无 `Access-Control-Allow-Origin`，浏览器跨站读不到响应。
- Host 头：伪造 Host → 403（Access/Worker 侧拒绝）。
- 时序侧信道：有效/无效/近似 token 中位数 435/427/421 ms（网络抖动主导），未见逐字节比较特征；token 只存 sha256，按索引命中。
- 错误信息：404 `{"error":"not_found"}`、422 `bad_name` 等，不泄露 SQL/堆栈/表结构。
- 注册接口：限流 5 次/IP/24h + 单项目 pending 上限 50；非法 sha 422。测试产生的 spam 行已从 D1 删除。
- 缓存：所有 JSON 响应 `no-store`，不会被边缘缓存后跨用户命中。

## 三、残余风险（未修，供决策）

1. `ack` 允许对“广播消息”回执任意次数，管理端以最后一条为准；如需严格审计可加幂等/状态机。
2. 管理面 `issue` 签发的 token 只显示一次，但未强制“首次使用即绑定 IP/UA”；如担心 token 外泄可加绑定。
3. `/ver` 暴露 build 标识（无敏感信息）；`/dl` 列出全部分发文件，属刻意公开。
4. 项目 id 仍为 `yanshi`（历史数据/agent 身份都在这个租户下），品牌已统一为 Synapse；如需彻底改名要迁移 D1/R2/DO，代价是清空消息。

## 四、本轮同时上线的改名

- 控制台标题、落地页、安装脚本、manifest：Synapse
- Python 包 `synapse-agent`（`import synapse`；`import yanshi` 保留兼容壳）
- TS 包 `@synapse/agent`（version 0.5.1），Rust 二进制 `synapse-agent`（旧配置目录 `.yanshi-agent` 自动回退复用）
- 分发地址 `/dl/synapse-agent-x86_64-linux-musl`，安装入口 `/dl/install.sh`，manifest 版本 0.5.1

## 五、2026-11-30 二次审计（build security-hardening-20261130）

外部静态审查报告（S1–S15 / P1–P9 / D1–D12）逐条核对后，本轮先闭环“可越权、可冒名、可伪造会话”部分：

### 已修复

- **S1 垂直越权（严重，已复现）**：数据面 `need()` 原来对未知 action 默认回退 `publish`，
  普通 token 可 `GET /p/{p}/snapshot`（实测拉走 7.2MB 全量任务/agent）、
  `GET /p/{p}/webhook/get`、`POST /p/{p}/tasks/submission-settled`（实测把 claimed 任务直接置 done）。
  现在 `need()` 改为显式白名单、未知 action 返回 404；DO 同时对管理动作检查 Worker 注入的
  `role`（非 admin 且带 role 的请求 403），双层兜底。内部 Worker→DO 调用不带 role，不受影响。
- **S2 冒名注册（高）**：`/p/enroll` 发现同项目 `agent_id` 已有活跃凭证且 token_sha 不同
  （或目标是 admin）时返回 `409 agent_exists`，不再静默轮换旧 token；换钥必须先由管理员吊销。
- **S3 WS 白名单缺口（高）**：`/p/{p}/ws` 浏览器分支补上 `ADMIN_EMAILS` 校验，
  与 `/console/ws` 同口径；没有邮箱身份的 hub_sess 不再直接升成 admin。
- **S5 SESSION_SECRET 缺失（中）**：`hmacHex` 拒绝空密钥，`readSession` 直接返回 null，
  登录/控制台入口返回 503；不再用字符串 `"undefined"` 做 HMAC key。
- **S6 WS 票据 TOCTOU（中）**：改为单语句 CAS
  `UPDATE ws_tickets SET used=1 WHERE ticket=? AND used=0 AND exp_ms>?`，按 `meta.changes` 判定。
- **S7 客户端放大限流（中）**：Worker 转发前剥离客户端 `max_per_min`，只注入项目配额；
  外部请求不能再把 60/min 调到 1000/min。
- **S8 未认证错误写放大（中）**：401 一律不写 `api_err:*`（带假 Bearer 也不写），
  无凭证的 403 同样跳过；cron 增加 30 天保留清理。
- **S4 Windows 弱随机（中）**：Rust `random_hex` 统一走 `getrandom`（OS CSPRNG），
  删除 `RandomState` 兜底；取不到熵直接失败。
- **P1 上传上限失效（高）**：`MAX_SUBMISSION_MB` 未配置时缺省 100MB，不再因 `NaN` 比较恒 false。
- **D1 明文 http 子串误判（缺陷）**：Python/TS/Rust 三端改为 hostname 精确匹配，
  `http://127.0.0.1.evil.com` 不再放行；Rust 新增 `endpoint_secure()` 供 main/enroll 共用。
- **S9（部分）安装脚本**：拒绝非 https（localhost/127.0.0.1 除外）；未知参数报错；
  支持 `SYNAPSE_TOKEN` 环境变量，避免 token 出现在 `ps`/history。

### 复测

- 普通 publish token：`snapshot` 404、`webhook/get` 404、`tasks/submission-settled` 404；
  admin token 走 `/x/admin/...` 正常。
- 管理台登录、agent heartbeat/claim/release/inbox、内部关单链路回归通过。

### 仍未修（已确认，排期）

- D2：管理台在数据边界 `deepEsc`，编辑回写会实体化；需把转义移到渲染层（改动面大）。
- P1 的“流式上传/边传边算 sha”、P2 bundle 内存 ZIP、P3–P6 DO/D1 写放大与生命周期。
- S10 localbus 管道 ACL/超时、S11 注入控制字符清洗、S14 补丁正文密钥扫描。
