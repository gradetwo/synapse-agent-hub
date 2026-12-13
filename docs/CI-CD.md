# GitHub Actions 自动发布与部署

仓库现在有三条工作流：

| 工作流 | 触发 | 做什么 |
| --- | --- | --- |
| `ci.yml` | PR / push main（按路径） | Worker dry-run、Rust 测试、脚本语法检查 |
| `deploy-worker.yml` | push main 且改到 Worker/管理台/配置 | `wrangler deploy` 并回读 `/ver` |
| `release.yml` | push `v*` tag 或手动选中 tag | 构建 7 个平台 → 上传 R2 → 部署 Worker → 校验 `/dl`、`/sdk/manifest` → 建 GitHub Release |

旧的 `.github/workflows/release-macos.yml` 已由统一的 `release.yml` 取代，避免 tag 同时触发两条发布、重复写 R2。

## 一次性配置

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 配置：

### Secrets

| 名称 | 说明 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token，至少包含：Account / Workers Scripts:Edit、Workers R2 Storage:Edit、Workers Routes:Edit（自定义域名）、Zone / Zone:Read；如果要在 CI 跑 D1 migration，再加 D1:Edit |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账号 ID |

`SESSION_SECRET`、`GITHUB_TOKEN` 等 Worker 运行时 secret 不放进 GitHub Actions；它们是 Worker 的 secret，继续用 `wrangler secret put` 维护，自动部署不会覆盖。

### Variables（可选）

| 名称 | 默认 |
| --- | --- |
| `SYNAPSE_ENDPOINT` | 必填，或从 `routes[].pattern` 自动推导；不再回退生产域名 |
| `R2_BUCKET` | `agent-artifacts` |

### Environment

`deploy-worker.yml` 和 `release.yml` 的发布 job 使用 `environment: production`。如果希望上线前人工审批，在 **Settings → Environments → production** 加 Required reviewers；不加则 push 后自动执行。

### 部署后 Durable Object 的延迟切换（0149 起记录）

Cloudflare 自 2026-10-30 起对 Durable Object 代码更新默认延迟：活跃对象最多继续跑旧代码 **300 秒**，之后重置并采用新代码。因此：

- `/ver` 变成新 `build` 只证明 Worker 已是新代码，**不代表 DO 已切换**；
- 改了 `worker/src/project-room.ts` 的行为后，等 ≥5 分钟再验收该接口；
- 本轮 0148 的台账分页就出现了“部署后 4 分钟仍是 37MB 旧响应、第 6 分钟才生效”的现象。

### 凭据缺失时的行为（0148 起）

`deploy-worker.yml` 不再因缺少 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 直接失败（过去每次 push 都在 `Require deployment secrets` 步骤红灯，版本一致性校验根本没跑）：

- 凭据齐全：照旧 `check-version.sh` → `deploy-worker.sh` → 回读 `/ver`。
- 凭据缺失：`check-version.sh` 仍执行；`Deploy and verify` 跳过；步骤写 `::warning::` 注释，工作流结论为成功。
- 因此绿灯只代表“版本一致性通过 + 部署被跳过”，**不代表已上线**；看 `Deployment summary` 或 `/ver` 的 build 确认。

### Cloudflare token 权限

自定义域名部署需要 zone 级权限，只有 Account 级 Workers 权限时会出现 `workers routes` 相关 403。建议单独建一个 CI token，不要复用个人全局 token。

## 版本与发版流程

版本有三个事实源，必须同步：

- `VERSION` 的 `sdk_version`
- `worker/src/worker.ts` 的 `SDK_VERSION`
- `sdk/rust/Cargo.toml` 的 `version`

`scripts/ci/check-version.sh` 会同时校验，发版时还会校验 tag 必须等于 `v<sdk_version>`。

发版：

```bash
# 1. 改三处版本号，跑本地检查
./scripts/ci/check-version.sh

# 2. 提交并推送 main；deploy-worker 会自动部署 Worker
git add VERSION worker/src/worker.ts sdk/rust/Cargo.toml
git commit -m "bump sdk to 0.6.2"
git push origin main

# 3. 打 tag 触发全平台发布
git tag v0.6.2
git push origin v0.6.2
```

`release.yml` 会：

1. 在 `ubuntu-22.04` 构建 Linux x64/arm64 的 musl + gnu 四套；arm64 用 `cross`；
2. 在 `windows-2022` 原生构建 Windows x64 MSVC；
3. 在 `macos-14` / `macos-15-intel` 构建 macOS arm64/x64，strip 后重新 ad-hoc 签名；
4. 把 `dist/synapse-agent-*`、`.sha256`、`SHA256SUMS`、`install.sh`、`install.ps1`、`BUILD.txt` 上传到 R2 的 `bin/`；
5. 部署 Worker；
6. 校验 `/ver`、`/sdk/manifest` 和每个 `/dl/<name>` 的 SHA256；
7. 创建 GitHub Release 并附上所有二进制和校验和。

如果 `macos-15-intel` 在账号的 runner 列表里不可用，把 `release.yml` 里该矩阵项的 runner 改成 `macos-13` 即可；其余逻辑不变。

## 手动触发

- **只部署 Worker**：Actions → `deploy-worker` → Run workflow，选 `main`。
- **重发某个版本**：Actions → `release` → Run workflow，选对应 tag（不能选分支；`guard` job 会拒绝）。
- **只重建某个平台**：本地用 `scripts/ci/build-binary.sh <target>`，或临时在 `release.yml` 的 matrix 里加 `include`；CI 默认全量发布。

## 迁移

自动发布**不会**执行 D1 migration。`worker/schema.sql` 或 `worker/migrations/*.sql` 变更时，仍按手动流程执行：

```bash
npx wrangler d1 execute agent_hub --remote --file worker/migrations/<migration>.sql
```

迁移应先于 Worker 部署执行，且只执行一次；不要把 migration 直接塞进 `release.yml`，否则重跑 tag 会重复执行。

## 回滚

1. **Worker**：Cloudflare Dashboard 的 Workers 版本回滚，或
   `npx wrangler rollback <version-id>`；也可以 checkout 上一个 tag 后手动 `./scripts/ci/deploy-worker.sh`。
2. **客户端二进制**：重新上传上一个 tag 的 `dist/*` 到 R2；`/sdk/manifest` 会按 R2 对象实时生成，不需要重新部署 Worker。
3. **GitHub Release**：`gh release delete <tag>` 或在网页删除；tag 本身是否保留由你决定。

## 安全边界

- `wrangler.toml` 现在纳入版本控制，只包含非 secret 的路由、D1/R2 名称/ID、Access 配置和普通 vars；`SESSION_SECRET`、`GITHUB_TOKEN` 不在其中。
- 工作流不在日志里打印 token；`wrangler` 通过环境变量读取 `CLOUDFLARE_API_TOKEN`。
- `release.yml` 的 build job 只有 `contents: read`；只有 publish job 有 `contents: write`。
- 建议给 `production` environment 加保护规则，并要求 `CLOUDFLARE_API_TOKEN` 只具备本仓库需要的最小权限。
