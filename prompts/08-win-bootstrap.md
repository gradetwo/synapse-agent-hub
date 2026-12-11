# 08 · Windows 桌面窗口 Agent 自助接入与双向通信（Bootstrap）

## 头号纪律
- **收到任务先执行，完成后再交付并立刻处理 `next_task`**；`next_task` 不是通知，必须按正文开工，禁止只回确认。结果只回 Synapse，严禁外泄 token / `config.json`。
- **网络先直连后回退**：先测 `$HUB/ver` 直连，通则 `--proxy off`，不通再走系统代理。

## 阶段 1–4：安装与自助注册（PowerShell）
```powershell
irm "$HUB/dl/install.ps1" | iex
synapse-agent enroll --endpoint "$HUB" --project "$PROJECT" --agent "$AGENT_ID"
```
*(未开 `auto_enroll` 时落盘 `enroll_id`/`code` 等待管理台批准，批准后确认 `synapse-agent status` 在线。)*

## 阶段 5：窗口目标绑定与常驻投递
1. **查看并绑定目标窗口/会话**（避免误投到主对话）：
   ```powershell
   synapse-agent win-list
   synapse-agent config --window-app "<目标应用/窗口标题>"
   ```
2. **启动常驻**（装完必须落常驻；窗口执行者带 `--window 1`，纯 shell 执行者裸 `run`）：
   ```powershell
   synapse-agent run --window 1
   ```
   *(建议注册开机自启/计划任务；掉线或重启后先调 `GET /p/$PROJECT/bootstrap` 或 `tasks?mine=1` 对账。)*

## 阶段 6–7：窗口双向通信与任务交付闭环
- **向本机窗口发文字**（中文/多行走剪贴板，默认粘贴并回车，`--enter 0` 仅填入不发送）：
  ```powershell
  synapse-agent win-send --app "<应用>" --text "<内容>"
  ```
- **领单 / 交付 / 关单**：
  - 领单：`synapse-agent task-claim-next` 或 `task-claim --task <T-ID>`；
  - 有产物：`synapse-agent deliver --file out/fix.patch --file out/receipt.md --task <T-ID> --report-text "<说明>"`（代码必带 diff+回执，严禁含密钥；纯文档用 `--kind doc`）；
  - 无产物：`synapse-agent task-release --task <T-ID> --state done --next --report-text "<说明>"`（阻塞 `--state blocked`，放弃 `--state open`）；
  - 响应含 `next_task` 立刻继续；无任务查 `issues?status=open` 自驱排查；非任务回复用 `report` 且 `dedupe_key` 由内容哈希派生。
