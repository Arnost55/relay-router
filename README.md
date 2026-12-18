<p align="center">
  <img src="docs/assets/relay-banner.svg" alt="Relay — LLM Router & Gateway" width="860" />
</p>

<p align="center">
  <a href="https://github.com/Arnost55/relay-router/actions/workflows/ci.yml"><img src="https://github.com/Arnost55/relay-router/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/Bun-%E2%89%A5%201.2-000000?logo=bun&amp;logoColor=white" alt="Bun >= 1.2" /></a>
  <img src="https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript 5" />
  <img src="https://img.shields.io/badge/Hono-4.x-E36002?logo=hono&amp;logoColor=white" alt="Hono 4" />
  <img src="https://img.shields.io/badge/runtime%20deps-1%20(hono)-2ea44f" alt="One runtime dependency" />
  <a href="Dockerfile"><img src="https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&amp;logoColor=white" alt="Docker" /></a>
</p>

<p align="center"><strong>One lightweight gateway for Claude Desktop, Claude Code, and OpenAI-compatible clients.</strong></p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="docs/getting-started.md"><b>Getting started</b></a> ·
  <a href="docs/claude-desktop-mdm.md"><b>Desktop deployment</b></a> ·
  <a href="docs/troubleshooting.md"><b>Troubleshooting</b></a> ·
  <a href="docs/reference.md"><b>Reference</b></a> ·
  <a href="docs/planned-features.md"><b>Roadmap</b></a>
</p>

---

Relay is a self-hosted LLM router and gateway built with **Bun + TypeScript + Hono**. It speaks the **Anthropic Messages wire format** and **OpenAI Chat Completions**, so Claude Desktop, Claude Code, Cursor, and other clients can share one endpoint backed by Command Code, OpenRouter, Groq, Anthropic, local Ollama, or any OpenAI-compatible provider.

It ships with a dark monochrome dashboard at `/` (vanilla JS, no build step) that you open by signing in with a **local Relay account** at `/login` (or external-IdP SSO when configured), per-client keys and policies, OIDC and device-flow sign-in, a built-in OIDC Provider with local accounts, Claude Desktop 3P managed configuration, enterprise policy delivery, durable budgets, online backups, and Prometheus/OTLP observability — with **one runtime dependency** (`hono`), `bun:sqlite` storage by default, and optional PostgreSQL via `DATABASE_URL`.

## Why Relay

- **Anthropic-native where it matters.** Claude Desktop and Claude Code get streaming, thinking blocks, beta headers, `count_tokens`, Claude-safe model aliases, and managed-settings delivery without a shim layer.
- **Multi-provider with real fallbacks.** Route across providers with retries, circuit breakers, key pools, model aliases, request-class routing, and optional response caching.
- **Team-ready access control.** Scoped client keys, model allow/deny globs, expiry, RPM, budgets, OIDC group policies, and an access explainer that answers “why is this model denied?”.
- **Your own identity provider, built in.** An optional **OIDC Provider** with local accounts (users, roles, groups), registration policy, invites, waitlist, and OIDC clients — ES256 discovery/JWKS, mandatory PKCE, rotated refresh tokens, TOTP two-factor with recovery codes, SMTP password reset, and a dashboard **Identity** view. Separate from external-IdP SSO.
- **Central Claude Desktop configuration.** A built-in **3P bootstrap config server** serves gateway settings, models, MCP servers, skills/plugins, and Claude Code settings from one URL — devices only need a minimal bootstrap snippet.
- **SQLite or PostgreSQL.** Runs on `bun:sqlite` by default; setting `DATABASE_URL` switches to PostgreSQL with an auto-created schema and no new dependency. The same synchronous data code and admin API work on both.
- **Operational by default.** Encryption at rest, durable spend ledger, online SQLite snapshots (or `pg_dump`/managed backups on PostgreSQL), write-aware readiness, graceful shutdown, Prometheus metrics, OTLP traces, and hardened Docker/CI.

## Architecture

```text
 Claude Desktop · Claude Code · Cursor / OpenAI clients · OIDC / device flow
                                │
                                ▼
                        ┌──────────────────┐
                        │  Relay  (:4000)  │
                        ├──────────────────┤
                        │  Auth & policy   │  master/client keys · OIDC · device flow
                        │  Routing         │  alias map · fallback chain · retries · breaker
                        │  Translation     │  Anthropic ⇄ OpenAI · streaming SSE · web_search
                        │  Governance      │  exposure · budgets · RPM · enterprise policy
                        └────────┬─────────┘
                                 │
              ┌──────────────────┴───────────────────┐
              ▼                                      ▼
   Anthropic-native providers              OpenAI-compatible providers
   (/messages, SSE passthrough)            (/chat/completions → Anthropic SSE)
   Anthropic · Command Code                Command Code · OpenRouter · Groq
                                           Ollama · OpenAI · any compatible endpoint
```

Storage is SQLite at `DATA_DIR/router.db` by default, or PostgreSQL when `DATABASE_URL` is set. The optional built-in OIDC Provider and its local accounts live in the same datastore.

## Highlights

| Area | What you get |
| --- | --- |
| **APIs** | `POST /v1/messages` (stream + non-stream), `count_tokens`, `GET /v1/models`, `POST /v1/chat/completions`. |
| **Providers** | Command Code, Anthropic, OpenAI, OpenRouter, Groq, Ollama, and generic OpenAI-compatible endpoints. Per-provider key pools with quarantine/rotation. |
| **Routing** | Live model discovery, ordered fallback chain, retries with jitter, circuit breakers, per-key/model allow-deny, admin model request map, request-class routing (auxiliary/compaction → cheaper model). |
| **Claude Desktop 3P** | Static key, helper-script, external OIDC (`external-idp`), and interactive device-flow credentials. Base64 setup bundle, managed-profile endpoint, and central `/desktop/bootstrap` config server. |
| **Claude Code** | `GET /managed/settings` delivers enterprise managed MCP servers, skills, plugins, permissions, env, and hooks with ETag/304. |
| **Account sync** | Per-user memories/instructions (≤3000 chars), MCP connectors (≤100), and personal skills (≤50) for Relay local accounts, delivered to Claude Desktop (`bootstrapOidc`) and Claude Code (provider Bearer token) — skills via the Relay-hosted `relay-personal` plugin marketplace and deterministic zip archive. |
| **Identity** | Built-in OIDC Provider with local accounts (users, roles, groups, invites, waitlist, registration policy, OIDC clients), TOTP two-factor with single-use recovery codes, SMTP password reset (`/forgot-password` → emailed 30-minute single-use link), and per-user account sync (`/account/sync` memories, connectors, skills; Relay-hosted `relay-personal` marketplace); external-IdP OIDC API auth (JWKS, `iss`/`aud` verification, group/email policies), optional external-IdP OIDC dashboard SSO (PKCE), RFC 8628 device flow (8-char user codes, refresh families, reuse detection), hashed client keys. Dashboard browser login is a local admin Relay account at `/login` (not the master key). |
| **Policy** | Key model allow/deny globs, expiry, per-key RPM, daily/monthly/total budgets backed by a durable spend ledger, OIDC policies (default-deny), enterprise MCP/skills/plugins policy, access explainer. |
| **Operations** | AES-256-GCM encryption at rest, online `VACUUM INTO` SQLite backups with integrity checks and retention (use `pg_dump`/managed backups on PostgreSQL), `/readyz` DB writability check, chunked retention/rollups, graceful SIGTERM drain. |
| **Datastore** | `bun:sqlite` at `DATA_DIR/router.db` by default; optional PostgreSQL via `DATABASE_URL` (schema/migrations auto-applied, synchronous bridge over Bun's built-in SQL client, `docker-compose.postgres.yml`). |
| **Observability** | Prometheus metrics (client requests vs upstream attempts, inflight, stream errors, duration histograms, cache, breakers), OTLP/HTTP tracing with streaming-aware spans, resumable log SSE. |
| **Dashboard** | Overview onboarding, providers & key pools, clients, catalog visibility, live logs, analytics/spend breakdown, settings, enterprise policy, bootstrap server (with Bootstrap OIDC client ID/scopes), access explainer, and an **Identity** view (local users/groups/roles including a per-user **Sync** action, invites, waitlist, registration & OIDC settings, OIDC clients). |
| **Footprint** | Bun runtime, Hono, `bun:sqlite` (or PostgreSQL through Bun's built-in SQL client); no native dependencies, no frontend build. Optional Valkey/Redis for shared catalog + rate-limit state. |

## Quick start

You can run Relay without cloning the repo. The gateway is Bun-native, so
run the **server** with **Docker** (no local runtime) or **Bun >= 1.2**.
`npx`/Node can run only the standalone desktop applier CLI, not the server —
see [docs/claude-desktop-mdm.md](docs/claude-desktop-mdm.md).

**Bunx (requires [Bun](https://bun.sh)):**

```bash
bunx @arnost55/relay-router
```

Set `ROUTER_MASTER_KEY`, `DATA_DIR`, and `PORT` as needed (defaults:
`./data`, `4000`). Install Bun with `npm i -g bun` or from https://bun.sh.

**Docker (no clone or local runtime):**

```bash
docker run -d --name relay-router -p 4000:4000 \
  -v relay-data:/data \
  -e ROUTER_MASTER_KEY=$(openssl rand -hex 24) \
  ghcr.io/arnost55/relay-router:latest
```

Open **http://localhost:4000**. SQLite persists under `/data`; the image runs
as the non-root `bun` user, health-checks `/readyz`, and supports a read-only
root filesystem. Add `-e ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)` to
encrypt stored secrets, or pass `DATABASE_URL` for PostgreSQL. From a
checkout, `docker compose up --build` builds this same image (see
[Docker](#docker) below).

The commands below run Relay from source.

### From source (Bun)

```bash
git clone https://github.com/Arnost55/relay-router.git
cd relay-router
bun install

export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)   # optional: encrypt credentials at rest
export COMMANDCODE_API_KEY=sk-…                        # optional: seed the default provider
# export DATABASE_URL=postgres://relay:relay@localhost:5432/relay   # optional: PostgreSQL instead of SQLite

bun run src/index.ts
```

Open **http://localhost:4000**. Dashboard browser login uses a local Relay
account at `/login` (admin role required) — the master key is **API-only** and
is not entered into the dashboard. On a fresh install with no accounts, the
dashboard offers **Set up the first administrator**, which opens `/register`.
The first account becomes the administrator with no invite, waitlist, or email
verification step. Afterwards, normal registration policy applies.

See **[docs/getting-started.md](docs/getting-started.md)** for the full first-run walkthrough (and optional enterprise SSO).

> If `ROUTER_MASTER_KEY` is unset, Relay generates a temporary key and prints it at startup — set a stable one before connecting clients. Requires **Bun >= 1.2**.

### Docker

```bash
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
docker compose up --build
```

The image persists SQLite under `/data`, runs hardened (read-only root, `cap_drop: ALL`, `no-new-privileges`, tmpfs `/tmp`), exposes port `4000`, and health-checks `/readyz`.

To run on PostgreSQL instead:

```bash
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
docker compose -f docker-compose.postgres.yml up --build
```

That starts PostgreSQL 16 with a persisted volume, waits for its health check, and passes `DATABASE_URL` to the hardened Relay container. See **[docs/postgres.md](docs/postgres.md)** for schema auto-creation, backups (`pg_dump`), readiness, and caveats.

### First run

Follow **[docs/getting-started.md](docs/getting-started.md)** for the 5-minute walkthrough: add a provider → discover models → enable Claude Desktop model exposure → create a client key → choose a delivery path → send the first request.

## Connect Claude Desktop

**Simple local setup:** point Claude Desktop’s gateway at `http://localhost:4000` (no `/v1` suffix) with your `ROUTER_MASTER_KEY` or a scoped client key. Relay accepts both:

```text
x-api-key: <key>
Authorization: Bearer <key>
```

**Managed fleet setup:** configure **Enterprise → Desktop bootstrap server (3P)** and give each device a minimal bootstrap snippet once via MDM/script — the rest (gateway URL, credential kind, models, enterprise MCP/skills/plugins, Claude Code settings) is fetched from Relay:

```json
{
  "deploymentMode": "3p",
  "disableDeploymentModeChooser": true,
  "bootstrapEnabled": true,
  "bootstrapUrl": "https://relay.example.com/desktop/bootstrap",
  "bootstrapHeaders": { "X-Relay-Bootstrap-Token": "relay-boot-…" },
  "trustBootstrapDelivery": true
}
```

See **[docs/claude-desktop-mdm.md](docs/claude-desktop-mdm.md)** for all credential kinds, managed-profile keys, base64 setup bundles, OIDC setup, and the rollout checklist.

## API at a glance

| Endpoint | Purpose |
| --- | --- |
| `POST /v1/messages` | Anthropic Messages API — streaming and non-streaming. |
| `POST /v1/messages/count_tokens` | Exact counts for Anthropic-native upstreams; local estimate otherwise. |
| `GET /v1/models` | Discovered catalog in Anthropic schema, filtered by caller policy. |
| `POST /v1/chat/completions` | OpenAI-compatible ingress for Cursor and other OpenAI clients. |
| `GET /managed/settings` · `/managed/desktop-profile` | Enterprise policy delivery + per-user account sync overlay (requires `config_delivery` or admin, or a Relay OIDC Provider Bearer token for the user's own account). |
| `GET /desktop/bootstrap` | Claude Desktop 3P central config server (static bootstrap token or admin credential; a valid provider Bearer token in `bootstrapOidc` mode adds per-user account sync). |
| `/oauth/*` · `/.well-known/oauth-authorization-server` · `/device` | Interactive device-flow sign-in for Claude Desktop (approve while signed in as a local admin Relay account at `/login`, or via enterprise SSO). |
| Built-in OIDC Provider | `/.well-known/openid-configuration` · `/oauth/jwks` · `/oauth/authorize` · `/oauth/authorize/decision` · `/oauth/userinfo` · shared `/oauth/token` · `/login` · `/login/2fa` · `/logout` · `/register` · `/waitlist` · `/account` · `/account/sync` · `/forgot-password` · `/reset-password` · `/account/2fa/*`. |
| Account sync marketplace | `GET /account-sync/marketplace.json` · `GET /account-sync/plugins/<sha256>.zip` (Relay provider Bearer token required). |
| `GET /health` · `/livez` · `/readyz` · `/metrics` | Liveness, write-aware readiness, Prometheus exposition. |
| `/admin/*` | Dashboard API: providers, models, keys, logs, analytics, policy, bootstrap, backups, plus identity/provider management (`/admin/users`, `/admin/users/:id/sync`, `/admin/groups`, `/admin/roles`, `/admin/invites`, `/admin/waitlist`, `/admin/oidc-clients`, `/admin/registration-policy`, `/admin/oidc-provider/config`). |

The complete endpoint table is in **[docs/reference.md → Admin API](docs/reference.md#admin-api)**.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `ROUTER_MASTER_KEY` | generated | API, bootstrap and admin-header key for `/v1/*` and `/admin/*` — **not** a dashboard browser login. Dashboard login uses a local Relay account at `/login` (or enterprise SSO when configured). Set a stable value in production. |
| `ROUTER_ENCRYPTION_KEY` | — | AES-256-GCM key for provider keys, bootstrap secrets, OIDC client secret, and the built-in OIDC Provider signing key. |
| `COMMANDCODE_API_KEY` | — | Seeds the default Command Code provider when it has no stored key. |
| `PORT` / `HOST` | `4000` / `0.0.0.0` | Listen address. |
| `DATA_DIR` | `./data` | SQLite data directory (`router.db`). In PostgreSQL mode it holds no database, but startup still requires it to be creatable. |
| `DATABASE_URL` | — (SQLite) | Optional PostgreSQL URL (`postgres://user:pass@host:5432/relay`, optional `?sslmode=require`). Unset keeps `DATA_DIR/router.db`; schema/migrations are applied automatically on startup. See [docs/postgres.md](docs/postgres.md). |
| `PUBLIC_URL` | request origin | Public origin for OIDC redirects, device-flow links, bootstrap endpoints, and password-reset links. |
| `SMTP_HOST` | — | Set to enable the built-in OIDC Provider's password-reset email (`/forgot-password`). Unset → the page shows a warning and the endpoint returns `503 email_not_configured`. |
| `SMTP_PORT` · `SMTP_TLS` | `587` · `starttls` | SMTP port and TLS mode (`starttls` default, `tls` implicit/usually 465, `none` for dev/test). `SMTP_SECURE=true` is a legacy alias for `SMTP_TLS=tls`. |
| `SMTP_USER` · `SMTP_PASS` · `SMTP_FROM` | — · — · `Relay <no-reply@localhost>` | Optional SMTP AUTH credentials and the envelope/header From address. Also `SMTP_REPLY_TO`, `SMTP_TIMEOUT_MS` (`15000`), `SMTP_REJECT_UNAUTHORIZED` (`true`). |
| `RATE_LIMIT_RPM` | `0` | Global per-key RPM (`0` = unlimited); a key’s own `rpm` wins. |
| `STREAM_IDLE_TIMEOUT_MS` | `120000` | Abort stalled upstream streams (`0` disables). |
| `MAX_SSE_BUFFER_BYTES` | `16777216` | Maximum residual SSE buffer (16 MiB). |
| `LOG_RETENTION_DAYS` | `30` | Prune logs older than N days (`0` keeps all). |
| `BACKUP_RETENTION_COUNT` | `7` | Snapshots kept under `DATA_DIR/backups` (`0` disables pruning). |
| `RESPONSE_CACHE_TTL_MS` | `0` | Exact response-cache TTL (`0` disables caching). |
| `OIDC_ISSUER` · `OIDC_AUDIENCE` | — | Enable external-IdP OIDC API auth and dashboard SSO (relying party — separate from the built-in OIDC Provider). |
| `WEB_SEARCH_PROVIDER` | `auto` | Web search backend for Anthropic `web_search` on OpenAI-compatible upstreams: `auto`, `builtin` (DuckDuckGo), `searxng`, `brave`, `tavily`, `custom`, `none`. Fallback only — configure in **Settings → Pricing & cache → Web search** (`web_search_config`). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | Enable OTLP/HTTP trace export. |

Built-in OIDC Provider settings (issuer, TTLs, registration policy, clients) are stored in the database and managed from the **Identity** view or the admin API — no extra environment variable is required beyond `PUBLIC_URL`, `ROUTER_ENCRYPTION_KEY`, and the proxy/cookie settings. The one exception is password-reset email: set `SMTP_HOST` (plus `SMTP_TLS`/`SMTP_FROM` and credentials as needed) and Relay sends reset links over SMTP with its built-in dependency-free client; leave it unset and only `/forgot-password` is disabled. See **[docs/oidc-provider.md](docs/oidc-provider.md)**.

See **[docs/reference.md → Environment](docs/reference.md#environment)** for every variable, including OIDC, retries, breakers, metrics auth, Redis, proxy/cookie settings, and `PG_BRIDGE_TIMEOUT_MS`. For web search setup (providers, custom endpoint contract, limits), see **[docs/reference.md · Web search (server tool)](docs/reference.md#web-search-server-tool)**.

## Operations

- **Readiness:** `GET /readyz` checks the database answers `SELECT 1` **and** a non-destructive write probe (`BEGIN IMMEDIATE`/`ROLLBACK` + `DATA_DIR` writability on SQLite; `BEGIN`/`ROLLBACK` on PostgreSQL). Docker health checks poll it.
- **Backups:** `POST /admin/backups` or `bun run scripts/backup.ts --label before-upgrade` creates an integrity-checked online SQLite snapshot with retention. On PostgreSQL, `/admin/backups` POST returns an unsupported error with guidance to use `pg_dump`, managed backups, or PITR. Restore steps are documented in the reference and [docs/postgres.md](docs/postgres.md).
- **Metrics & traces:** `/metrics` exposes request/attempt, inflight, stream-error, duration, cache, and breaker series. Setting `OTEL_EXPORTER_OTLP_ENDPOINT` exports streaming-aware request and upstream-attempt spans.
- **Security & limits:** client keys are stored hashed and shown once; secrets are encrypted at rest; managed config requires `config_delivery` (or admin), while `/desktop/bootstrap` is token-or-admin only; outbound provider and OIDC fetches reject redirects. Local accounts use Argon2id passwords and support optional TOTP 2FA (encrypted secret, hashed single-use recovery codes) plus SMTP password reset; there is still no email verification. Invites and admin-created users are the trust boundary.
- **Graceful shutdown:** `SIGTERM`/`SIGINT` drains in-flight requests, closes log streams, checkpoints the SQLite WAL (skipped on PostgreSQL), closes the bridge/connection, and exits within a 10s cap.

## Dashboard

A single dependency-free dashboard at `/` includes:

- **Overview** — request health, top models, discovery errors, and a first-run **Get started** checklist.
- **Providers** — add/test/reorder providers and manage per-provider key pools.
- **Clients** — create/edit/rotate/revoke keys with model globs, expiry, RPM, budgets, and config-delivery capability.
- **Catalog** — per-model visibility, batch show/hide, inline test ping.
- **Logs & Analytics** — resumable live SSE, search/filter/CSV export, volume/latency charts, spend & blocked breakdown by key/policy/model.
- **Settings** — fallback chain, pricing (including cache rates), cache controls, request-class routing, model request map, SSO, sessions, **Experimental** (`Chat-based account sync`), desktop setup bundle.
- **Enterprise** — managed MCP servers, local-MCP restrictions, skills/plugins, Claude Code settings, access explainer, 3P bootstrap server with **Test as device**.
- **Identity** — local users (2FA status/reset and a **Sync** action for per-user account sync), groups, roles, invites, waitlist, registration policy, OIDC provider settings, and OIDC clients, with links to the public login/register/waitlist/forgot-password/account pages. See **[docs/oidc-provider.md](docs/oidc-provider.md)** and **[docs/account-sync.md](docs/account-sync.md)**.

## Documentation

| Document | What it covers |
| --- | --- |
| [docs/getting-started.md](docs/getting-started.md) | Fresh install → provider → catalog → exposure → client key → delivery → first request, with optional PostgreSQL and OIDC Provider pointers. |
| [docs/claude-desktop-mdm.md](docs/claude-desktop-mdm.md) | Claude Desktop 3P credential kinds, managed profiles, bootstrap server, enterprise policy, Test connection, rollout checklist. |
| [docs/oidc-provider.md](docs/oidc-provider.md) | Built-in OIDC Provider: discovery/JWKS, local accounts/roles/groups, registration policy, invites, waitlist, TOTP 2FA and recovery codes, SMTP password reset, account sync endpoints, admin API, clients, setup walkthrough, security. |
| [docs/account-sync.md](docs/account-sync.md) | Relay Account Sync: Relay's own per-user sync service for memories/instructions, connectors, and skills; profile data model/limits, `/account/sync`, Relay-native `/account-sync/profile` API, `relay-personal` marketplace + archive, Claude Desktop `bootstrapOidc`, Claude Code delivery, admin API, security, limitations, troubleshooting. |
| [docs/postgres.md](docs/postgres.md) | PostgreSQL datastore: `DATABASE_URL`, Compose, synchronous bridge, backups with `pg_dump`, readiness, caveats, tests, troubleshooting. |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Symptom → cause → fix for 401/403/404/402, bootstrap, streams, readiness, backups, OAuth limits, PostgreSQL, the OIDC Provider, account sync/marketplace/bootstrap OIDC, SMTP password reset, and 2FA. |
| [docs/reference.md](docs/reference.md) | Full API, environment, admin endpoints, OIDC provider, PostgreSQL, Docker, backups, notes, and test instructions. |
| [docs/planned-features.md](docs/planned-features.md) | Implemented roadmap, design decisions, and explicit non-goals. |
| [AGENTS.md](AGENTS.md) · [CLAUDE.md](CLAUDE.md) · [llms.txt](llms.txt) | AI/agent guide, repo invariants, verification commands, and LLM-friendly docs index. |

## Development

```bash
bun test --parallel=1                  # unit + integration tests (mock upstreams, no network)
bun run typecheck                      # tsc --noEmit for src/
bunx tsc --noEmit -p tsconfig.tests.json
bun scripts/load-test.ts --key="$ROUTER_MASTER_KEY" --model=glm-4.6
```

Tests use a temporary `DATA_DIR` via `bunfig.toml` and never touch your real `data/`. `--parallel=1` keeps suites that share SQLite deterministic. CI runs typecheck, test/scripts typecheck, the full suite, a Docker build, and a hardened-container readiness + graceful-stop smoke test.

**For AI coding agents:** start with [AGENTS.md](AGENTS.md) for repository invariants, verification commands, and common pitfalls; [CLAUDE.md](CLAUDE.md) is the Claude Code entry point and [llms.txt](llms.txt) is a compact documentation index.

The PostgreSQL bridge mechanics are tested in-process against Bun's in-memory SQLite adapter; a live PostgreSQL integration test is **gated** behind `TEST_DATABASE_URL` (skipped by default and not run in CI):

```bash
TEST_DATABASE_URL='postgres://relay:relay@localhost:5432/relay_test' bun test test/pg-sync-bridge.test.ts
```

## Security notes

- Keep `ROUTER_MASTER_KEY` secret; prefer scoped **client keys** for devices and automation.
- **The master key is not a dashboard login.** Browser dashboard login is local Relay-account only (`/login`, admin role required); `GET`/`POST /admin/login` returns `410` and no longer creates a dashboard session. The master key remains valid for `/v1/*`, `/admin/*` API headers, managed config and bootstrap/CLI, but it cannot be exchanged for a browser session.
- Set `ROUTER_ENCRYPTION_KEY` in production and store it in a secret manager; rotating it makes existing ciphertext unreadable.
- Run behind HTTPS (reverse proxy) and set `PUBLIC_URL`; enable `TRUST_PROXY`/`COOKIE_SECURE` when terminating TLS in front of Relay.
- Treat `DATA_DIR` and generated Desktop setup bundles as sensitive — they can contain live provider or client credentials.
- **Hiding a model is not authorization.** Enforce access with key `allowed_models`/`denied_models` and OIDC policies.
- `config_delivery` is a separate capability: only enable it on keys allowed to read managed policy documents, which may contain MCP secrets.
- The built-in **OIDC Provider** stores local accounts with Argon2id passwords and has **no email verification** (`email_verified` is always `false`). It sends email only for password resets — via your SMTP server when `SMTP_HOST` is configured (unset disables `/forgot-password` with `503 email_not_configured`). Local users can enable TOTP two-factor authentication with one-time recovery codes; a password reset does **not** disable 2FA. Default registration is invite-only; invitations, waitlist approvals, and admin-created users are the trust boundary. Run it behind HTTPS with `PUBLIC_URL`, `COOKIE_SECURE`/`TRUST_PROXY`, and `ROUTER_ENCRYPTION_KEY` (encrypts the signing key and TOTP secrets). See [docs/oidc-provider.md → Security notes](docs/oidc-provider.md#security-notes).
- **Account sync:** profiles are validated (instructions ≤3000 chars, connectors ≤100, skills ≤50 / ≤512 KB, prototype keys rejected). On `/account-sync/*`, `/desktop/bootstrap`, and `/managed/*`, provider **Bearer** tokens (never `x-api-key`) must verify issuer/signature/expiry, `token_use` `access`/`id`, an active local user, and `aud` = enabled OIDC client (while `/v1/*` and `/mcp/memory` also accept provider JWTs via `x-api-key` and device-flow keys bound to `localUserId`); `/account/sync` requires the owning local session; marketplace/archive require the same user's token. Connector headers/env and skill text are stored with the profile but never logged or returned in audit events. Organization policy always wins conflicts. See [docs/account-sync.md → Security notes](docs/account-sync.md#security-notes).
- On PostgreSQL, the built-in online backup API is unavailable (SQLite-only); use `pg_dump`, managed backups, or PITR, and treat the database credentials in `DATABASE_URL` as sensitive (logs redact the password).

## Project layout

```text
src/
  index.ts            Bun.serve + Hono wiring, health/readiness, shutdown
  core.ts             routing, dispatch, fallbacks, budgets, logging
  stream.ts           Anthropic/OpenAI streaming translation + SSE pumps
  db.ts / store.ts    datastore facade/schema, providers, logs, rollups, spend ledger
  sql-dialect.ts      SQLite→PostgreSQL SQL translation + PostgreSQL DDL
  pg-sync-bridge.ts / pg-worker.ts  synchronous bridge to Bun.SQL in a worker
  keys.ts / auth.ts   client keys, scopes, budgets; OIDC/device authentication
  oidc-provider*.ts   built-in OIDC Provider (core, DB, crypto, TOTP/2FA, pages)
  smtp.ts             dependency-free SMTP client for password-reset email
  routes/             v1, openai, admin*, managed, oauth, oidc-provider, dashboard
  dashboard.html      dark monochrome dashboard
docs/                 getting started, MDM, OIDC provider, PostgreSQL, troubleshooting, reference, roadmap
scripts/              backup, load test, credential helper
test/                 Bun test suites (mock upstreams; optional gated PostgreSQL test)
```

---

<p align="center"><sub>Built with Bun, TypeScript, and Hono · <a href="docs/reference.md">Read the full reference</a> · <a href="docs/planned-features.md">Roadmap</a></sub></p>
