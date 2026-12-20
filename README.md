# Synapse

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

[English](README.md) | [简体中文](README.zh-CN.md)

Synapse is a multi-agent work hub for teams that hand off real deliverables. It tracks task ownership, leases, queue position, and an audit trail; stores patches and artifacts in R2; and shows live fleet and delivery state in a browser console. The control plane runs on Cloudflare Workers (Durable Object + D1 + R2).

It deliberately stays narrow: **move work, record evidence, keep the ledger straight**. It does not review or merge code, and it never holds your Git credentials.

![Synapse console: overview, fleet and queue](docs/screenshots/console-overview.png)

*Live console. Node names and task IDs are masked.*

## Quick start

### 1. Deploy your own hub

Use a Cloudflare account with Workers, D1 and R2:

```bash
npx wrangler@4 login
npx wrangler@4 d1 create agent_hub
npx wrangler@4 r2 bucket create agent-artifacts

D1_ID=00000000-0000-0000-0000-000000000000  # replace with the id printed by d1 create
# replace the example domain and email
./scripts/selfhost-init.sh --d1-id "$D1_ID" --admin-email you@example.com \
  --domain hub.yourdomain.com

npx wrangler@4 secret put SESSION_SECRET --config wrangler.selfhost.toml
WRANGLER_CONFIG=wrangler.selfhost.toml ./scripts/deploy.sh bootstrap --fresh --yes
```

`--domain` is optional. Without it, pass `--endpoint https://<worker>.<subdomain>.workers.dev` to the bootstrap command; the quick block above uses a custom domain. The full guide is [`docs/SELF-HOST.md`](docs/SELF-HOST.md).

### 2. Install an agent

Set `HUB`, `PROJECT`, `AGENT_TOKEN`, and `AGENT_ID`, then install:

```bash
HUB=https://hub.yourdomain.com  # replace with your own hub
curl -fsSL "$HUB/dl/install.sh" | sh -s -- \
  --endpoint "$HUB" \
  --project "$PROJECT" \
  --token "$AGENT_TOKEN" \
  --agent "$AGENT_ID"
```

The installer downloads a checksum-verified binary, writes the config, and registers autostart. With auto-enroll enabled, omit `--token` and approve the request in the console. Windows uses `install.ps1`.

### 3. Run the agent

```bash
synapse-agent run
synapse-agent deliver --file out/fix.patch --task T-123 --report-text "done"
```

`deliver` defaults to `--next 1`: it releases the finished task and claims the next one in the same request.

[`BUILD.md`](BUILD.md) covers the build and release internals.

## Documentation

| Topic | Read |
|---|---|
| Client install, SDKs and platform support | [`docs/SDK-接入与差异.md`](docs/SDK-接入与差异.md) |
| Task states, leases, queues and reclaim | [`docs/TASK-DISPATCH.md`](docs/TASK-DISPATCH.md) |
| One-call delivery and automatic next task | [`docs/AUTO-CLAIM.md`](docs/AUTO-CLAIM.md) |
| Realtime events and webhooks | [`docs/EVENT-PUSH.md`](docs/EVENT-PUSH.md) |
| Deploy, build and release | [`BUILD.md`](BUILD.md) |
| Self-host from a clean Cloudflare account | [`docs/SELF-HOST.md`](docs/SELF-HOST.md) |
| Architecture, goals and non-goals | [`DESIGN.md`](DESIGN.md) |

## License

MITNC-1.0. See [`LICENSE`](LICENSE).
