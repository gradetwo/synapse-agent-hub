# 04 · 单机多项目多实例接入提示词

## 原则
每个项目必须独立 `STATE_DIR`（隔离 `config.json`、`cursor.json`、`inflight.json` 与单实例锁），严禁多实例共用同一目录。

## 1. 管理端
先为同一 `AGENT_ID` 在目标项目 `$PROJ_B` 签发独立 token（参考 `02-admin-issue-token.md`）。

## 2. 实例 A（默认目录）与实例 B（独立目录）
- **Rust 二进制**：
  ```bash
  # 实例 A（默认目录）
  synapse-agent run
  # 实例 B（指定 --state-dir 或 SYNAPSE_STATE_DIR）
  SYNAPSE_STATE_DIR="$HOME/.config/synapse-$PROJ_B" synapse-agent run
  ```
- **Python SDK**：
  ```bash
  SYNAPSE_STATE_DIR="$HOME/.config/synapse-$PROJ_B" python3 -m synapse run
  ```

## 3. 迁移而非并行
若仅切换项目，先停旧实例并吊销旧项目 token，再用新 token 重新配置启动。

## 完成标准
两个实例各自心跳在线、互不抢锁且管理台在两个项目下均可见。
