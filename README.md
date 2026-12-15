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

It ships with a dark monochrome dashboard at `/` (vanilla JS, no build step), per-client keys and policies, OIDC and device-flow sign-in, Claude Desktop 3P managed configuration, enterprise policy delivery, durable budgets, online backups, and Prometheus/OTLP observability — with **one runtime dependency** (`hono`) and `bun:sqlite` for storage.

## Why Relay

- **Anthropic-native where it matters.** Claude Desktop and Claude Code get streaming, thinking blocks, beta headers, `count_tokens`, Claude-safe model aliases, and managed-settings delivery without a shim layer.
- **Multi-provider with real fallbacks.** Route across providers with retries, circuit breakers, key pools, model aliases, request-class routing, and optional response caching.
- **Team-ready access control.** Scoped client keys, model allow/deny globs, expiry, RPM, budgets, OIDC group policies, and an access explainer that answers “why is this model denied?”.
- **Central Claude Desktop configuration.** A built-in **3P bootstrap config server** serves gateway settings, models, MCP servers, skills/plugins, and Claude Code settings from one URL — devices only need a minimal bootstrap snippet.
- **Operational by default.** Encryption at rest, durable spend ledger, online SQLite snapshots, write-aware readiness, graceful shutdown, Prometheus metrics, OTLP traces, and hardened Docker/CI.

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

## Highlights

| Area | What you get |
| --- | --- |
| **APIs** | `POST /v1/messages` (stream + non-stream), `count_tokens`, `GET /v1/models`, `POST /v1/chat/completions`. |
| **Providers** | Command Code, Anthropic, OpenAI, OpenRouter, Groq, Ollama, and generic OpenAI-compatible endpoints. Per-provider key pools with quarantine/rotation. |
| **Routing** | Live model discovery, ordered fallback chain, retries with jitter, circuit breakers, per-key/model allow-deny, admin model request map, request-class routing (auxiliary/compaction → cheaper model). |
| **Claude Desktop 3P** | Static key, helper-script, external OIDC (`external-idp`), and interactive device-flow credentials. Base64 setup bundle, managed-profile endpoint, and central `/desktop/bootstrap` config server. |
| **Claude Code** | `GET /managed/settings` delivers enterprise managed MCP servers, skills, plugins, permissions, env, and hooks with ETag/304. |
| **Identity** | OIDC API auth (JWKS, `iss`/`aud` verification, group/email policies), OIDC dashboard login (PKCE), RFC 8628 device flow (8-char user codes, refresh families, reuse detection), hashed client keys. |
| **Policy** | Key model allow/deny globs, expiry, per-key RPM, daily/monthly/total budgets backed by a durable spend ledger, OIDC policies (default-deny), enterprise MCP/skills/plugins policy, access explainer. |
| **Operations** | AES-256-GCM encryption at rest, online `VACUUM INTO` SQLite backups with integrity checks and retention, `/readyz` DB writability check, chunked retention/rollups, graceful SIGTERM drain. |
| **Observability** | Prometheus metrics (client requests vs upstream attempts, inflight, stream errors, duration histograms, cache, breakers), OTLP/HTTP tracing with streaming-aware spans, resumable log SSE. |
| **Dashboard** | Overview onboarding, providers & key pools, clients, catalog visibility, live logs, analytics/spend breakdown, settings, enterprise policy, bootstrap server, access explainer. |
| **Footprint** | Bun runtime, Hono, `bun:sqlite`; no native dependencies, no frontend build. Optional Valkey/Redis for shared catalog + rate-limit state. |

## Quick start

### Bun

```bash
git clone https://github.com/Arnost55/relay-router.git
cd relay-router
bun install

export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)   # optional: encrypt credentials at rest
export COMMANDCODE_API_KEY=sk-…                        # optional: seed the default provider

bun run src/index.ts
```

Open **http://localhost:4000** and sign in with your `ROUTER_MASTER_KEY`.

> If `ROUTER_MASTER_KEY` is unset, Relay generates a temporary key and prints it at startup — set a stable one before connecting clients. Requires **Bun >= 1.2**.

### Docker

```bash
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
docker compose up --build
```

The image persists SQLite under `/data`, runs hardened (read-only root, `cap_drop: ALL`, `no-new-privileges`, tmpfs `/tmp`), exposes port `4000`, and health-checks `/readyz`.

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
| `GET /managed/settings` · `/managed/desktop-profile` | Enterprise policy delivery for Claude Code / Desktop appliers (requires `config_delivery` or admin). |
| `GET /desktop/bootstrap` | Claude Desktop 3P central config server (token or admin credential). |
| `/oauth/*` · `/.well-known/oauth-authorization-server` · `/device` | Interactive device-flow sign-in for Claude Desktop. |
| `GET /health` · `/livez` · `/readyz` · `/metrics` | Liveness, write-aware readiness, Prometheus exposition. |
| `/admin/*` | Dashboard API: providers, models, keys, logs, analytics, policy, bootstrap, backups. |

The complete endpoint table is in **[docs/reference.md → Admin API](docs/reference.md#admin-api)**.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `ROUTER_MASTER_KEY` | generated | Master key for `/v1/*` and dashboard login. Set a stable value in production. |
| `ROUTER_ENCRYPTION_KEY` | — | AES-256-GCM key for provider keys, bootstrap secrets, and OIDC client secret. |
| `COMMANDCODE_API_KEY` | — | Seeds the default Command Code provider when it has no stored key. |
| `PORT` / `HOST` | `4000` / `0.0.0.0` | Listen address. |
| `DATA_DIR` | `./data` | SQLite data directory (`router.db`). |
| `PUBLIC_URL` | request origin | Public origin for OIDC redirects, device-flow links, bootstrap endpoints. |
| `RATE_LIMIT_RPM` | `0` | Global per-key RPM (`0` = unlimited); a key’s own `rpm` wins. |
| `STREAM_IDLE_TIMEOUT_MS` | `120000` | Abort stalled upstream streams (`0` disables). |
| `MAX_SSE_BUFFER_BYTES` | `16777216` | Maximum residual SSE buffer (16 MiB). |
| `LOG_RETENTION_DAYS` | `30` | Prune logs older than N days (`0` keeps all). |
| `BACKUP_RETENTION_COUNT` | `7` | Snapshots kept under `DATA_DIR/backups` (`0` disables pruning). |
| `RESPONSE_CACHE_TTL_MS` | `0` | Exact response-cache TTL (`0` disables caching). |
| `OIDC_ISSUER` · `OIDC_AUDIENCE` | — | Enable OIDC API auth and dashboard SSO. |
| `WEB_SEARCH_PROVIDER` | `auto` | `auto`, `builtin` (DuckDuckGo), `searxng`, `brave`, `tavily`, `custom`, `none`. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | Enable OTLP/HTTP trace export. |

See **[docs/reference.md → Environment](docs/reference.md#environment)** for every variable, including OIDC, retries, breakers, web search, metrics auth, Redis, and proxy/cookie settings.

## Operations

- **Readiness:** `GET /readyz` checks SQLite reads **and** a non-destructive write probe (`BEGIN IMMEDIATE`/`ROLLBACK`) plus `DATA_DIR` writability. Docker health checks poll it.
- **Backups:** `POST /admin/backups` or `bun run scripts/backup.ts --label before-upgrade` creates an integrity-checked online snapshot with retention. Restore steps are documented in the reference.
- **Metrics & traces:** `/metrics` exposes request/attempt, inflight, stream-error, duration, cache, and breaker series. Setting `OTEL_EXPORTER_OTLP_ENDPOINT` exports streaming-aware request and upstream-attempt spans.
- **Security & limits:** client keys are stored hashed and shown once; secrets are encrypted at rest; managed config requires `config_delivery` (or admin), while `/desktop/bootstrap` is token-or-admin only; outbound provider and OIDC fetches reject redirects.
- **Graceful shutdown:** `SIGTERM`/`SIGINT` drains in-flight requests, closes log streams, checkpoints the WAL, and exits within a 10s cap.

## Dashboard

A single dependency-free dashboard at `/` includes:

- **Overview** — request health, top models, discovery errors, and a first-run **Get started** checklist.
- **Providers** — add/test/reorder providers and manage per-provider key pools.
- **Clients** — create/edit/rotate/revoke keys with model globs, expiry, RPM, budgets, and config-delivery capability.
- **Catalog** — per-model visibility, batch show/hide, inline test ping.
- **Logs & Analytics** — resumable live SSE, search/filter/CSV export, volume/latency charts, spend & blocked breakdown by key/policy/model.
- **Settings** — fallback chain, pricing (including cache rates), cache controls, request-class routing, model request map, SSO, sessions, desktop setup bundle.
- **Enterprise** — managed MCP servers, local-MCP restrictions, skills/plugins, Claude Code settings, access explainer, 3P bootstrap server with **Test as device**.

## Documentation

| Document | What it covers |
| --- | --- |
| [docs/getting-started.md](docs/getting-started.md) | Fresh install → provider → catalog → exposure → client key → delivery → first request. |
| [docs/claude-desktop-mdm.md](docs/claude-desktop-mdm.md) | Claude Desktop 3P credential kinds, managed profiles, bootstrap server, enterprise policy, Test connection, rollout checklist. |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Symptom → cause → fix for 401/403/404/402, bootstrap, streams, readiness, backups, OAuth limits. |
| [docs/reference.md](docs/reference.md) | Full API, environment, admin endpoints, Docker, backups, notes, and test instructions. |
| [docs/planned-features.md](docs/planned-features.md) | Implemented roadmap, design decisions, and explicit non-goals. |

## Development

```bash
bun test --parallel=1                  # unit + integration tests (mock upstreams, no network)
bun run typecheck                      # tsc --noEmit for src/
bunx tsc --noEmit -p tsconfig.tests.json
bun scripts/load-test.ts --key="$ROUTER_MASTER_KEY" --model=glm-4.6
```

Tests use a temporary `DATA_DIR` via `bunfig.toml` and never touch your real `data/`. `--parallel=1` keeps suites that share SQLite deterministic. CI runs typecheck, test/scripts typecheck, the full suite, a Docker build, and a hardened-container readiness + graceful-stop smoke test.

## Security notes

- Keep `ROUTER_MASTER_KEY` secret; prefer scoped **client keys** for devices and automation.
- Set `ROUTER_ENCRYPTION_KEY` in production and store it in a secret manager; rotating it makes existing ciphertext unreadable.
- Run behind HTTPS (reverse proxy) and set `PUBLIC_URL`; enable `TRUST_PROXY`/`COOKIE_SECURE` when terminating TLS in front of Relay.
- Treat `DATA_DIR` and generated Desktop setup bundles as sensitive — they can contain live provider or client credentials.
- **Hiding a model is not authorization.** Enforce access with key `allowed_models`/`denied_models` and OIDC policies.
- `config_delivery` is a separate capability: only enable it on keys allowed to read managed policy documents, which may contain MCP secrets.

## Project layout

```text
src/
  index.ts            Bun.serve + Hono wiring, health/readiness, shutdown
  core.ts             routing, dispatch, fallbacks, budgets, logging
  stream.ts           Anthropic/OpenAI streaming translation + SSE pumps
  db.ts / store.ts    SQLite schema, providers, logs, rollups, spend ledger
  keys.ts / auth.ts   client keys, scopes, budgets; OIDC/device authentication
  routes/             v1, openai, admin*, managed, oauth, dashboard
  dashboard.html      dark monochrome dashboard
docs/                 getting started, MDM, troubleshooting, reference, roadmap
scripts/              backup, load test, credential helper
test/                 Bun test suites (mock upstreams)
```

---

<p align="center"><sub>Built with Bun, TypeScript, and Hono · <a href="docs/reference.md">Read the full reference</a> · <a href="docs/planned-features.md">Roadmap</a></sub></p>
