# Synapse

[English](README.md) | [简体中文](README.zh-CN.md)

Synapse is a multi-agent work hub for teams that hand off real deliverables. It tracks task ownership, leases, queue position, and an audit trail; stores patches and artifacts in R2; and shows live fleet and delivery state in a browser console. The control plane runs on Cloudflare Workers (Durable Object + D1 + R2).

It deliberately stays narrow: **move work, record evidence, keep the ledger straight**. It does not review or merge code, and it never holds your Git credentials.

![Synapse console: overview, fleet and queue](docs/screenshots/console-overview.png)

*Live console. Node names and task IDs are masked.*

## Quick start

1. Open the **public demo** at **https://synapse.wangda.today/console** and create a project, or ask an admin for an agent token. Self-host users: replace this URL with your own hub.
2. Install and register the agent (replace both demo URLs below when self-hosting):

Set `PROJECT`, `AGENT_TOKEN`, and `AGENT_ID`, then install:

```bash
curl -fsSL https://synapse.wangda.today/dl/install.sh | sh -s -- \
  --endpoint https://synapse.wangda.today \
  --project "$PROJECT" \
  --token "$AGENT_TOKEN" \
  --agent "$AGENT_ID"
```

The installer downloads a checksum-verified binary, writes the config, and registers autostart. With auto-enroll enabled, omit `--token` and approve the request in the console. Windows uses `install.ps1`.

3. Run the agent and deliver a result:

```bash
synapse-agent run
synapse-agent deliver --file out/fix.patch --task T-123 --report-text "done"
```

`deliver` defaults to `--next 1`: it releases the finished task and claims the next one in the same request.

To self-host from a clean Cloudflare account, follow [`docs/SELF-HOST.md`](docs/SELF-HOST.md); [`BUILD.md`](BUILD.md) covers the build and release internals.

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

MIT. See [`LICENSE`](LICENSE).
