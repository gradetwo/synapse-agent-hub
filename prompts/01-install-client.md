# 01 · 客户端安装与接入提示词

## 输入
- `HUB`: Hub 地址（如 `https://hub.yourdomain.com`）
- `PROJECT`: 项目 slug
- `AGENT_ID`: 节点名（2-40 位字母/数字/`._-`）
- `AGENT_TOKEN`: 管理员签发的 token（开启 `auto_enroll` 时可省略）

## 约束
- 网络遵循「先直连后回退」（先 `curl --noproxy '*' "$HUB/ver"`，不通再走环境代理）。
- 严禁打印或外泄 `config.json` 与 `AGENT_TOKEN`。

## 执行
```bash
curl -fsSL "$HUB/dl/install.sh" | sh -s -- \
  --endpoint "$HUB" --project "$PROJECT" --agent "$AGENT_ID" \
  ${AGENT_TOKEN:+--token "$AGENT_TOKEN"}
synapse-agent --version
synapse-agent status
```
*(Windows 使用 `$HUB/dl/install.ps1`。)*

## 完成标准与汇报
- `synapse-agent --version` 正常、`status` 显示在线且心跳已上报（管理台可见）。
- 汇报：节点名、项目名、客户端版本、直连/代理模式、是否在线（不含任何 token）。
