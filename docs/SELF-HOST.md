# Self-host Synapse

This guide starts from a clean Cloudflare account. The repository's `wrangler.toml` is the maintainer's production instance; do not edit it. Generate a local config instead.

## 0. Prerequisites

- Node.js 18+ and `npx wrangler@4`
- Python 3.9+ (the deploy scripts use it to read the config)
- A Cloudflare account with Workers, D1 and R2 enabled
- A zone only if you want a custom domain; otherwise use `workers.dev`

```bash
npx wrangler@4 login
```

## 1. Create D1 and R2

```bash
npx wrangler@4 d1 create agent_hub
npx wrangler@4 r2 bucket create agent-artifacts
```

Copy the `database_id` printed by `d1 create`. The generated config uses `agent_hub` and `agent-artifacts`; `--bucket` can change the R2 name if needed.

## 2. Generate the local config

```bash
D1_ID=00000000-0000-0000-0000-000000000000   # replace with the UUID printed above
ADMIN_EMAIL=you@example.com
HUB_DOMAIN=hub.yourdomain.com                 # omit --domain to use workers.dev
GITHUB_REPO=your-account/synapse-agent-hub    # may be empty

./scripts/selfhost-init.sh \
  --d1-id "$D1_ID" \
  --admin-email "$ADMIN_EMAIL" \
  --repo "$GITHUB_REPO"
# Add --domain "$HUB_DOMAIN" to bind a custom domain; omit it for workers.dev.
```

- `--domain` is optional. Omit it to use `workers.dev`.
- `--repo` may be empty; then `base_sha` remote checks are disabled.
- `--admin-email` is required because Access identities are denied when `ADMIN_EMAILS` is empty (fail-closed).
- The output is `wrangler.selfhost.toml`, already ignored by Git. It never touches `wrangler.toml`.

The generator validates the D1 UUID, bucket name, Worker name, emails, Access AUD and route domain. It also replaces every placeholder and fails if one remains. `.example.com` domains are rejected as placeholders.

## 3. Set the session secret

```bash
npx wrangler@4 secret put SESSION_SECRET --config wrangler.selfhost.toml
```

Use a long random value, for example `openssl rand -hex 32`.

## 4. Bootstrap

With a custom domain (the script derives the endpoint from `routes[].pattern`):

```bash
WRANGLER_CONFIG=wrangler.selfhost.toml \
  ./scripts/deploy.sh bootstrap --fresh --yes
```

With `workers.dev`, pass the URL explicitly after Wrangler has assigned it:

```bash
WORKERS_URL=https://synapse-agent-hub.your-subdomain.workers.dev
WRANGLER_CONFIG=wrangler.selfhost.toml \
  ./scripts/deploy.sh bootstrap --fresh --yes --endpoint "$WORKERS_URL"
```

The bootstrap creates the schema, sets `SESSION_SECRET`, deploys the Worker and prints a one-time admin token. Open `/console` with that token, or configure Access first.

## 5. Cloudflare Access (optional)

Create a Zero Trust application for the console, then put its team domain and AUD into the local config:

```toml
CF_ACCESS_TEAM_DOMAIN = "your-team.cloudflareaccess.com"
CF_ACCESS_AUD = "your-64-char-aud"
ADMIN_EMAILS = "you@example.com,teammate@example.com"
```

Redeploy after changing vars:

```bash
WRANGLER_CONFIG=wrangler.selfhost.toml \
  ./scripts/deploy.sh release --all --yes
```

Without Access, use the admin token. With Access, `ADMIN_EMAILS` must contain every Access identity that should reach the console; an empty list denies all Access users by design.

## 6. Verify

```bash
HUB=https://hub.yourdomain.com
curl -fsS "$HUB/ver"
curl -fsS "$HUB/sdk/manifest" | head
curl -fsS "$HUB/dl/install.sh" | head -3
```

Agent install:

```bash
curl -fsSL "$HUB/dl/install.sh" | sh -s -- \
  --endpoint "$HUB" \
  --project your-project \
  --token "$AGENT_TOKEN" \
  --agent your-agent
```

## 7. GitHub Actions / CI

`scripts/deploy.sh`, `scripts/ci/*.sh` and the workflows no longer fall back to the maintainer's domain. Resolve order:

1. `SYNAPSE_ENDPOINT`
2. `routes[].pattern` from the selected wrangler config
3. fail with an instruction

For a fork that uses Actions:

- Commit a `wrangler.toml` with your own D1, R2, Access and `ADMIN_EMAILS` values (these are identifiers, not API tokens).
- Set repository variable `SYNAPSE_ENDPOINT` to your public URL.
- Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets.

If your config file has another name, pass `WRANGLER_CONFIG` to the scripts. The workflows currently use the default `wrangler.toml`.

## 8. Upgrade behavior

- Python/TypeScript clients build the manual upgrade command from their current `endpoint` and the manifest's relative `install_url`.
- Rust `upgrade` only accepts manifest URLs under `/dl/`.
- `sdk/rust/install.sh` is a maintainer helper and now requires `YANSHI_BASE` or `SYNAPSE_ENDPOINT`.
- `scripts/tmux-agent-fleet.sh` now requires `--endpoint`/`SYNAPSE_ENDPOINT` and `--project`/`SYNAPSE_PROJECT`.

## What is intentionally still deploy-specific

`wrangler.toml` contains the maintainer's production values. It is not a template. The template is `wrangler.example.toml`; generated configs are local and ignored. This keeps the maintainer's live deployment reproducible without leaking a second copy of the production values into the template.

For build and release details, see [`../BUILD.md`](../BUILD.md).
