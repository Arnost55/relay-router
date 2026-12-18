# Relay — Detailed Reference

This document is the full reference for Relay: environment variables, API behavior, Claude Desktop deployment details, admin endpoints, Docker, backups, and operational notes.

- **Overview & quick start:** [README.md](../README.md)
- **First-run walkthrough:** [getting-started.md](./getting-started.md)
- **Docs index:** [README.md](./README.md)
- **Claude Desktop deployment:** [claude-desktop-mdm.md](./claude-desktop-mdm.md)
- **Built-in OIDC Provider & local accounts:** [oidc-provider.md](./oidc-provider.md)
- **PostgreSQL datastore:** [postgres.md](./postgres.md)
- **Troubleshooting:** [troubleshooting.md](./troubleshooting.md)
- **Roadmap:** [planned-features.md](./planned-features.md)

A lightweight LLM router and gateway built with **Bun + TypeScript + Hono**. It speaks the **Anthropic Messages wire format**, so Claude Desktop (and any Anthropic-compatible client) can point at it directly, while it fans out to Command Code, OpenRouter, Groq, local Ollama, or any OpenAI-compatible upstream.

Requires **Bun >= 1.2** (`bun.lock` uses the text lockfile format introduced in Bun 1.2; the Docker image uses `oven/bun:1.4-slim`).

It ships with a **dark monochrome dashboard** at `/` (Space Grotesk + Geist, inline Lucide-style icons, vanilla JS — no frameworks, no build step).

> **Start here:** new to Relay? Follow [getting-started.md](./getting-started.md) for the first-run walkthrough (install → provider → catalog → exposure → clients → delivery → first request). The [docs index](./README.md) links the managed-deployment guide ([claude-desktop-mdm.md](./claude-desktop-mdm.md)), the troubleshooting matrix ([troubleshooting.md](./troubleshooting.md)), and the [roadmap](./planned-features.md).

```
Claude Desktop ──▶ /v1/messages ──▶ resolve slug ──┬─▶ anthropic-mode → Anthropic /messages (SSE passthrough)
                                                   ├─▶ open-weight/OpenAI → /chat/completions (translated to Anthropic SSE)
                                                   └─▶ 429/5xx        → fallback chain
```

## Features

- **Anthropic-compatible API** — `/v1/models`, `/v1/messages`, `/v1/messages/count_tokens`.
- **Wire fidelity** — forwards `anthropic-*` request headers (`anthropic-beta`, `anthropic-version`) verbatim to native upstreams, returns non-retryable upstream error bodies unchanged (except a provider-key 401, which is rewritten to `502 authentication_error` — see **Notes**), preserves thinking blocks, and reports cache/usage fields.
- **Client keys & scopes** — create hashed per-client keys with model allow **and deny** globs, expiry, per-key RPM, budgets, and an explicit managed-config delivery capability; `PATCH` to edit, `POST …/rotate` to roll the secret once (old secret dies immediately); inference/admin scopes; logs are attributed per key.
- **Managed config delivery capability** — `/managed/settings` and `/managed/desktop-profile` require `config_delivery` on the key (admin UI *Allow managed config delivery*) or an admin/OIDC-admin/master credential; plain inference keys get `403 permission_error`. `/desktop/bootstrap` accepts the bootstrap token or an admin credential; a `require_token: false` open mode allows token-less fetches only for non-static profiles. An inference key never works there.
- **Encryption at rest** — provider API keys, the bootstrap static key, the bootstrap token, and the OIDC client secret are encrypted with AES-256-GCM when `ROUTER_ENCRYPTION_KEY` is set; only masked hints leave the server. Startup reports plaintext/undecryptable stored secrets (counts and setting names only, never values).
- **Safety rails** — per-key (or global `RATE_LIMIT_RPM`) rate limiting, upstream timeouts with client-abort propagation, stream idle timeout (`STREAM_IDLE_TIMEOUT_MS`) and SSE buffer cap (`MAX_SSE_BUFFER_BYTES`), payload caps, log retention, `/readyz` (database readable **and** writable), and graceful SIGTERM shutdown.
- **Stream correctness** — a clean upstream EOF without `message_stop` / `finish_reason` / `[DONE]` is an **error** (no silent truncated success); every SSE path enforces the buffer cap and backpressure and marks failed streams `ok = 0` in logs and metrics.
- **Cost & budgets** — per-request cost estimates from an editable price table including cache read/write token pricing (default 0.1× / 1.25× input, per-model overridable); per-key budgets (daily/monthly/total) that return `402 billing_error` at the cap, backed by a durable spend ledger that survives log pruning/clearing.
- **Prometheus metrics** — `/metrics` exposes client requests vs. upstream attempts, inflight/concurrency-rejected, stream errors/bytes, a request-duration histogram, cache gauges, and per-model, per-provider, and per-status series.
- **OTLP trace export** — optional, no-dependency OTLP/HTTP JSON spans for HTTP requests (method, path, status, request id, principal, policy), linked to inbound W3C `traceparent`; the request span stays open until a streaming response finishes and each upstream attempt is a child span; off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- **First-run onboarding** — `GET /admin/onboarding` computes readiness steps (provider, models, client key, Claude exposure, Desktop delivery, first successful request) and the dashboard Overview renders them as **Get started**.
- **Model request map** — admin-defined `alias → catalog/upstream target` mappings (`GET/POST /admin/model-map`) so clients can ask for a stable name; exact catalog IDs still win and mapped targets still respect hidden flags and key/policy allow-deny.
- **Access explainer** — `POST /admin/access/explain` answers "why is this model allowed/denied" for a client key or OIDC email/groups, with per-model verdicts, reasons, and matched policy/default-deny.
- **Backups & readiness** — online `VACUUM INTO` snapshots via `GET/POST/DELETE /admin/backups` and `scripts/backup.ts` (integrity-checked, retention via `BACKUP_RETENTION_COUNT`), manual restore guidance, and a `/readyz` probe that verifies DB writability. Snapshots are SQLite-only; on PostgreSQL use `pg_dump`/managed backups/PITR (see [postgres.md](./postgres.md)).
- **PostgreSQL datastore (optional)** — setting `DATABASE_URL` selects PostgreSQL instead of `DATA_DIR/router.db`; schema, column migrations, and indexes are applied automatically on startup, using Bun's built-in SQL client through a synchronous worker bridge (`src/pg-sync-bridge.ts`, `src/pg-worker.ts`, `src/sql-dialect.ts`) so existing synchronous data code is unchanged and no new package dependency is added. `docker-compose.postgres.yml` runs PostgreSQL 16 plus a hardened Relay container. See [postgres.md](./postgres.md).
- **Built-in OIDC Provider & local accounts** — Relay can act as an OpenID Connect Provider for local accounts (users, roles, groups, invites, waitlist, registration policy, OIDC clients): discovery at `/.well-known/openid-configuration`, JWKS at `/oauth/jwks` and `/.well-known/jwks.json`, authorization-code + mandatory PKCE S256 at `/oauth/authorize` (+ consent decision), shared `/oauth/token`, `/oauth/userinfo`, `/login`/`/logout`/`/register`/`/waitlist`/`/account`, ES256 signing keys, rotating refresh tokens with reuse detection, optional TOTP two-factor with one-time recovery codes, SMTP password reset (`/forgot-password` + `/reset-password`), and admin APIs under `/admin/users|groups|roles|invites|waitlist|oidc-clients|registration-policy|oidc-provider/config` (including `DELETE /admin/users/:id/2fa`). Separate from the external-IdP relying-party feature. See [oidc-provider.md](./oidc-provider.md).
- **Resilience** — per-attempt retries with exponential backoff + jitter, per-provider circuit breakers with cooldowns, and an optional global in-flight cap.
- **Provider key pools** — multiple keys per provider, round-robin selection, automatic quarantine of a key that returns 401/403/429.
- **OpenAI-compatible ingress** — `POST /v1/chat/completions` (stream + non-stream) for Cursor and other OpenAI clients.
- **Claude Desktop model exposure** — toggle `claude-*` aliases for all discovered models or a selected (visible) subset, so open-weight models appear in Claude Desktop/Code.
- **Response cache** — optional exact-match cache for non-streaming requests, tenant-scoped by key, with TTL and manual clear.
- **Request-class routing** — route `x-claude-code-request-class: auxiliary` / `compaction` traffic to a cheaper configured model, respecting key allow-lists.
- **Shared state** — optional Valkey/Redis for the model catalog and rate-limit counters (Bun's native Redis client, no extra dependency).
- **Hardening & CI** — security headers, configurable CORS, login throttling, secure cookies, GitHub Actions CI, docker-compose, and a load-test script.
- **Dual-mode routing** — `claude-*` models proxied to the Anthropic `/messages` endpoint when the provider is `type: "anthropic"`, or when a `commandcode` provider's resolved upstream model ID contains `claude`; all other models (including `claude-*` on `openai`/`ollama` providers) are translated to OpenAI Chat Completions and streamed back as valid Anthropic SSE.
- **Live auto-discovery** — models are fetched from each enabled provider, normalized to flat slugs (org prefix stripped), cached for 60s, and exposed in Anthropic’s exact schema.
- **Fallback chain** — configurable ordered list; retries the next model when an upstream returns 429 or 5xx.
- **Dashboard** — providers & keys, live catalog with per-model visibility toggles and inline test ping, real-time request logs, stats, fallback editor.
- **Storage** — Bun’s built-in `bun:sqlite` by default (no native deps), or optional PostgreSQL via `DATABASE_URL` through Bun’s built-in SQL client (still no new dependency). Model catalog cached in memory for 60s. See [postgres.md](./postgres.md).
- **Zero bloat** — one runtime dependency: `hono`.

## Roadmap

See [planned-features.md](./planned-features.md) for the research-backed plan and implementation status: enterprise OIDC/SSO gateway sign-in, helper-script credentials, Claude Desktop model discovery metadata (`anthropic_family_tier`, `is_family_default`), group→model policies, the tools/MCP boundary, and §7 for the implemented hardening/operations work (config-delivery capability, key lifecycle, onboarding, model map, access explainer, backups/readiness, observability, durable spend ledger, cache-token pricing).

## Quick start

```bash
bun install
cp .env.example .env          # or set the vars directly
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export COMMANDCODE_API_KEY=sk-…      # your Command Code provider key
bun run src/index.ts
```

Open the dashboard at **http://localhost:4000/**. Browser dashboard login uses a
local Relay account at `/login` (admin role required) — the master key is
**API/bootstrap only** and is not a dashboard login (`GET`/`POST /admin/login`
returns `410`). Fresh installs have no local users: the dashboard offers
**Set up the first administrator**, which opens `/register`. That first account
is created in the `admin` role with no invite, waitlist, or email verification
step; subsequent registrations follow the configured policy. Then sign in at
`/login?return_to=%2F`. See [Admin authentication](#admin-authentication)
below for the full credential model.

If `ROUTER_MASTER_KEY` is not set, a temporary key is generated and printed at startup (the dashboard shows a warning so you remember to set a stable one).

For the full first-run walkthrough (provider → catalog → model exposure → client key → delivery choice → first request) see [getting-started.md](./getting-started.md).

### Environment

| Variable | Default | Description |
| --- | --- | --- |
| `ROUTER_MASTER_KEY` | generated (non-production) | API, bootstrap and admin-header key for `/v1/*` and `/admin/*` — sent as `x-api-key`/`Authorization: Bearer`. Required when `NODE_ENV=production` (startup fails instead of rotating an ephemeral key). **Not** a dashboard browser login: the dashboard uses a local Relay account at `/login` (or external-IdP SSO), and `/admin/login` is disabled (`410`). |
| `COMMANDCODE_API_KEY` | — | Seeds the default Command Code provider only when it has no stored key; dashboard credentials are never overwritten. |
| `PORT` | `4000` | HTTP port. |
| `HOST` | `0.0.0.0` | Bind address. |
| `DATA_DIR` | `./data` | SQLite location (`router.db`, plus `backups/`). Still created at startup in PostgreSQL mode, though it holds no database then. |
| `DATABASE_URL` | — (SQLite) | Optional PostgreSQL URL (`postgres://user:pass@host:5432/relay`, libpq parameters such as `?sslmode=require` accepted). When set, Relay uses PostgreSQL instead of SQLite; schema/migrations/indexes are applied automatically on startup, `POST /admin/backups` is unavailable (use `pg_dump`/managed backup/PITR), `/readyz` probes `SELECT 1` + `BEGIN`/`ROLLBACK`, and SQLite PRAGMA/WAL maintenance is skipped. Password is redacted in startup logs. See [postgres.md](./postgres.md). |
| `PG_BRIDGE_TIMEOUT_MS` | `30000` | Per-statement timeout for the synchronous PostgreSQL bridge worker. On timeout the worker is terminated and the bridge attempts one quick reconnect. |
| `COMMANDCODE_BASE_URL` | `https://api.commandcode.ai/provider/v1` | Command Code base URL. |
| `MODEL_CACHE_TTL_MS` | `60000` | Catalog cache TTL. |
| `MAX_BODY_BYTES` | `10485760` | Max request body size (10 MB). |
| `MAX_MESSAGES` | `1000` | Max messages per request. |
| `UPSTREAM_TIMEOUT_MS` | `120000` | Upstream connect/first-byte timeout. |
| `STREAM_IDLE_TIMEOUT_MS` | `120000` | Abort a streaming response when no upstream bytes arrive within this window (`0` disables). Emits an SSE `error` event (`idle timeout`) and marks the log `ok = 0`. |
| `MAX_SSE_BUFFER_BYTES` | `16777216` | Residual SSE buffer ceiling (16 MiB) before a stream is aborted (`SSE buffer exceeded maximum size of N bytes`). |
| `RATE_LIMIT_RPM` | `0` | Global requests/minute per key (`0` = unlimited). A key with its own `rpm` uses that instead. |
| `LOG_RETENTION_DAYS` | `30` | Prune logs older than N days (0 = keep). |
| `LOG_MAX_ROWS` | `0` | Keep at most N log rows (0 = unlimited). |
| `AUDIT_MAX_ROWS` | `50000` | Keep at most N audit rows (0 = unlimited). |
| `BACKUP_RETENTION_COUNT` | `7` | Online snapshots kept under `DATA_DIR/backups` (`0` = keep all; pruning disabled). |
| `RESPONSE_CACHE_TTL_MS` | `0` | Exact response cache TTL (0 = disabled). |
| `RESPONSE_CACHE_MAX_ENTRIES` | `1000` | Max cached responses (LRU-evicted). |
| `RESPONSE_CACHE_MAX_BYTES` | `33554432` | Max bytes held by the response cache (32 MB). |
| `ROUTER_ENCRYPTION_KEY` | — | Enables AES-256-GCM encryption at rest for provider keys, settings-backed secrets (bootstrap static key, bootstrap token, `OIDC_CLIENT_SECRET`), and the built-in OIDC Provider signing key's private JWK (`oidc_provider_keys.private_jwk_encrypted`). Changing it makes old private signing JWKs unreadable (a new signing key is generated; old public keys remain in JWKS). Startup warns about plaintext/undecryptable stored secrets by count and setting name only. |
| `METRICS_TOKEN` | — | If set, `/metrics` requires `x-metrics-token` or `Authorization: Bearer`. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | OTLP/HTTP collector base URL; enables trace export. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | — | Optional full traces URL override (instead of `<endpoint>/v1/traces`). |
| `OTEL_EXPORTER_OTLP_HEADERS` | — | Comma-separated `key=value` headers for the collector. |
| `OTEL_SERVICE_NAME` | `relay` | `service.name` resource attribute. |
| `OTEL_TRACES_SAMPLE_RATIO` | `1` | Deterministic trace-id sampling ratio (0–1). |
| `MAX_CONCURRENT_REQUESTS` | `0` | Global in-flight cap (0 = unlimited). |
| `RETRY_ATTEMPTS` | `2` | Extra retries per upstream attempt for pre-stream 429/5xx/network errors. Total attempts per model = `floor(RETRY_ATTEMPTS) + 1` (default 3). |
| `RETRY_BASE_MS` | `250` | Exponential backoff base (capped at 2s, full jitter). |
| `BREAKER_FAILURE_THRESHOLD` | `5` | Consecutive failures before a provider breaker opens. |
| `BREAKER_COOLDOWN_MS` | `30000` | Breaker open duration before a half-open probe. |
| `REDIS_URL` / `VALKEY_URL` | — | Shared catalog cache + rate-limit counters; empty = in-memory. |
| `CORS_ORIGINS` | — | Comma-separated allowed origins for `/v1/*` (or `*`). |
| `COOKIE_SECURE` / `TRUST_PROXY` | — | `1` sends the session cookie with `Secure`. `TRUST_PROXY=1` also trusts `X-Forwarded-*` for login-throttle/audit IPs and `redirect_uri` origin. |
| `LOGIN_MAX_FAILURES` | `5` | Failed admin logins per IP before blocking. |
| `LOGIN_WINDOW_MS` | `300000` | Login-throttle window. |
| `WEB_SEARCH_PROVIDER` | `auto` | Search backend for Anthropic `web_search` server tools that Relay executes locally (only when routing to an OpenAI-compatible upstream; native Anthropic upstreams execute `web_search` themselves). `auto`, `builtin` (`duckduckgo`), `searxng`, `brave`, `tavily`, `custom`, `none`. `auto` picks `custom` when `WEB_SEARCH_ENDPOINT` is set, else `searxng`, then `brave`, then `tavily`, otherwise `builtin` (keyless DuckDuckGo HTML with Lite fallback). |
| `WEB_SEARCH_ENDPOINT` | �?" | Custom search endpoint (used when provider is `custom`, or selected by `auto`). POST body: `{"query":"�?�","max_results":5}`. Response: a JSON array of result objects, or `{ "results": [...] }`, or `{ "web": { "results": [...] } }`. Each result may include `title`/`name`, `url`/`link`/`href`, `snippet`/`description`/`content`, `page_age`/`age`/`published`/`date`. |
| `WEB_SEARCH_API_KEY` | �?" | Optional Bearer token sent as `Authorization: Bearer <key>` to the custom search endpoint. |
| `SEARXNG_URL` | �?" | Self-hosted SearXNG base URL (Relay calls `/search?q=�?�&format=json&categories=general`). Also accepted as `WEB_SEARCH_SEARXNG_URL`. |
| `BRAVE_SEARCH_API_KEY` | �?" | Brave Search API key (`X-Subscription-Token`). |
| `TAVILY_API_KEY` | �?" | Tavily API key (Bearer). |
| `WEB_SEARCH_MAX_USES` | `5` | Default `web_search` tool calls per request when the Anthropic tool omits `max_uses` (clamped to 1�?"20). |
| `WEB_SEARCH_CACHE_TTL_MS` | `300000` | Cache successful search results for this many ms (`0` disables). Transient provider errors are not cached. |
| `WEB_SEARCH_BUILTIN_ENDPOINT` / `WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT` | DuckDuckGo HTML / Lite | Optional overrides for the keyless builtin search endpoints (self-hosting/testing). |
| `OIDC_ISSUER` | — | OIDC issuer URL (without `/.well-known/...`) for the **relying-party** feature. Enables external-IdP SSO when set with an audience; separate from the built-in OIDC Provider. Discovery and JWKS fetches reject redirects, and OIDC endpoints (authorization/token/userinfo) must be HTTPS — loopback `http://127.0.0.1` is allowed for local dev. |
| `OIDC_AUDIENCE` | — | Allowed token audience(s), comma/space-separated. If unset, defaults to `OIDC_CLIENT_ID`. |
| `OIDC_CLIENT_ID` | — | Client ID used for external-IdP **dashboard SSO** authorization-code + PKCE login (`rc_session`). Local dashboard login does not use it. |
| `OIDC_CLIENT_SECRET` | — | Optional client secret for the external-IdP dashboard SSO token exchange (never required for Desktop's public-client tokens). |
| `OIDC_GROUPS_CLAIM` | `groups` | Token claim holding group names (array or comma-separated string). |
| `OIDC_EMAIL_CLAIM` | `email` | Token claim holding the user's email. |
| `OIDC_SCOPES` | `openid profile email` | Scopes requested by the dashboard SSO login redirect. |
| `PUBLIC_URL` | derived from request | Public origin (e.g. `https://relay.example.com`) used for the OIDC `redirect_uri`, device-flow verification links, discovery metadata, password-reset links, and the built-in OIDC Provider's default issuer/accept URLs. Required for external-IdP dashboard SSO and device-flow sign-in on non-loopback origins. |
| `SMTP_HOST` | — | SMTP hostname that enables the built-in OIDC Provider's password-reset email. Unset → `/forgot-password` renders a warning and `POST` returns `503 email_not_configured`; nothing else changes. Read at call time. |
| `SMTP_PORT` | `587` (`starttls`/`none`) or `465` (`tls`) | SMTP port (1–65535; invalid values fall back to the default). |
| `SMTP_TLS` | `starttls` | `starttls` (default, upgrades with STARTTLS), `tls` (implicit TLS), or `none` (plaintext; dev/test only). |
| `SMTP_SECURE` | — | Legacy alias: `true`/`1` implies `SMTP_TLS=tls` when `SMTP_TLS` is unset. |
| `SMTP_USER` / `SMTP_PASS` | — | Optional SMTP AUTH credentials (AUTH PLAIN or AUTH LOGIN). Credentials are never logged or put in error messages. |
| `SMTP_FROM` | `Relay <no-reply@localhost>` | From address/header for reset mail. Use a real, deliverable mailbox in production. |
| `SMTP_REPLY_TO` | — | Optional Reply-To mailbox (header-injection validated). |
| `SMTP_TIMEOUT_MS` | `15000` | SMTP connect/STARTTLS/socket timeout, clamped to 1000–120000 ms. |
| `SMTP_REJECT_UNAUTHORIZED` | `true` | TLS certificate verification for SMTP. Set `false` only for a self-signed dev server. |

Built-in OIDC Provider settings are **not** environment variables: provider
config (`enabled`, `issuer`, token/code/session TTLs), registration policy,
users, groups, roles, invites, waitlist, and OIDC clients live in the database
and are managed through the **Identity** view or `/admin/oidc-provider/config`,
`/admin/registration-policy`, `/admin/users`, `/admin/groups`, `/admin/roles`,
`/admin/invites`, `/admin/waitlist`, and `/admin/oidc-clients`. Defaults:
provider enabled with `issuer: null` (falls back to `PUBLIC_URL`/request
origin), ID/access tokens 3600 s, refresh token and family 2592000 s (30 d),
authorization code 600 s, local session 28800 s; registration mode
`invite_only`. The exception is password-reset email: it is configured only by
the `SMTP_*` environment variables above (there is no dashboard field for SMTP).
See [oidc-provider.md](./oidc-provider.md).

## Connect Claude Desktop

Claude Desktop talks to Anthropic’s API shape. Set a custom base URL / API key (via your client’s gateway config, e.g. `ANTHROPIC_BASE_URL`) to:

```
Base URL:  http://localhost:4000
API key:   <ROUTER_MASTER_KEY>
```

Both header styles are accepted on `/v1/*`:

```
x-api-key: <ROUTER_MASTER_KEY>
Authorization: Bearer <ROUTER_MASTER_KEY>
```

## Client keys

Instead of sharing the master key, create scoped client keys in the dashboard (**Clients**) or via the admin API:

```bash
curl -X POST http://localhost:4000/admin/keys \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{
    "name": "laptop",
    "scope": "inference",
    "allowed_models": ["claude-*", "glm-*"],
    "denied_models": ["claude-opus-*"],
    "rpm": 60,
    "budget_usd": 25,
    "budget_period": "monthly",
    "config_delivery": false,
    "expires_in_days": 30
  }'
```

The response contains the full `secret` **once**; only its SHA-256 hash and a prefix are stored. Both snake_case and camelCase field names are accepted. Keys can be scoped `inference` (only `/v1/*`) or `admin` (also admin API). Fields:

- `allowed_models` / `denied_models`: globs (`*`); empty `allowed_models` means all models, and `denied_models` always wins over the allow-list.
- `expires_at` / `expiresAt` (ISO timestamp or `null`) or `expires_in_days`.
- `rpm`: per-key requests/minute (`0` falls back to the global `RATE_LIMIT_RPM`). Over the limit returns `429 rate_limit_error` with `Retry-After`.
- `budget_usd` + `budget_period` (`daily`/`monthly`/`total`): block requests with `402 billing_error` once spend reaches the cap.
- `config_delivery`: lets the key read gateway-managed configuration — see below.

**Managed config delivery is a separate capability.** `/managed/settings` and `/managed/desktop-profile` accept the master key, an admin-scope key, an OIDC principal with `"admin": true`, or an inference key with `config_delivery: true` (admin UI: **Allow managed config delivery**). A plain inference key gets `403 permission_error` (`credential is not authorized to read managed configuration`). The policy document can carry secrets (MCP `headers`/`env`, `claudeCodeSettings.env`), so a chat key should not be able to fetch it. `/desktop/bootstrap` is stricter still: token or admin credential only.

**Lifecycle:** edit any subset of fields with `PATCH /admin/keys/:id` (budget, model globs, expiry, `rpm`, `config_delivery`, name) — changes apply immediately. `POST /admin/keys/:id/rotate` replaces the secret and returns the new one once; the old secret stops working immediately. Revoke with `DELETE /admin/keys/:id`. Secret resolution is cached for 30 s with local invalidation on every key mutation, so a rotation/revocation is effective at once on this instance and within 30 s for a key row changed directly in SQL.

Hidden models are a **catalog/discovery visibility filter**, not authorization: hiding a model removes it from `/v1/models` and rejects it in normal exposure modes, but it is bypassed when `claude_exposure` is `"all"` (which intentionally exposes every discovered model). Hiding is not a security boundary — enforce access with key `allowed_models`/`denied_models` and OIDC policy `allowed_models`/`deny_models`. Logs show the calling key name.

### Model request map

Admins can map a client-facing name to a catalog slug or upstream model ID without touching keys (`GET/POST /admin/model-map`, up to 2000 entries; **Settings → Model request map**):

```bash
curl -X POST http://localhost:4000/admin/model-map \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"map":{"fast-model":"claude-haiku-4-5"}}'
```

Aliases are lowercased and matched case-insensitively. An exact catalog ID (or upstream ID) always wins over a map entry; a mapped target still respects hidden flags and the key/policy allow-deny lists (a mapped hidden target is `404`, a target blocked by the key is `403`), and unknown names pass through unchanged. Responses echo the requested model; logs record `model` (requested) and `upstream_model` (target); cost is priced against the target.

### Access explainer

`POST /admin/access/explain` (**Enterprise → Access explainer**) explains effective model access using the same enforcement helpers as `/v1/models` and `/v1/messages`:

```bash
curl -X POST http://localhost:4000/admin/access/explain \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"key_id":"<id>","models":["claude-sonnet-4-6","glm-4.6"]}'
# or: {"email":"dev@acme.test","groups":["eng"],"model":"claude-sonnet-4-6"}
```

Response: `{ ok, identity, key, policy, verdicts }`. `identity.kind` is `key` or `oidc`; `key` reports `found`/`status`/`allowedModels`/`deniedModels`/`configDelivery`/`budget…`; `policy` reports `matched`, `index`, `name`, `admin`, `allowedModels`, `deniedModels`, `budgetUsd`, `budgetPeriod`, `defaultDeny`, and `reason` (`no_matching_policy` on default-deny). Each verdict has `model`, `allowed`, `status` (200/401/403/404), `visible`, `hidden`, `reasons` (e.g. `not_in_allowed_models`, `denied_by_deny_list`, `key_revoked`, `key_expired`, `key_not_found`), and `mappedTo`/`resolvedModel` when a request-map alias applies.

## API

### `GET /v1/models`

Returns the Anthropic list schema with flat slugs:

```json
{
  "data": [
    { "id": "glm-4.6", "display_name": "GLM 4.6", "created_at": "2024-01-01T00:00:00.000Z", "type": "model" }
  ],
  "has_more": false,
  "first_id": "glm-4.6",
  "last_id": "glm-4.6"
}
```

### `POST /v1/messages`

Standard Anthropic Messages request. Streaming and non-streaming both work:

```bash
curl http://localhost:4000/v1/messages \
  -H "x-api-key: $ROUTER_MASTER_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "glm-4.6",
    "max_tokens": 256,
    "stream": true,
    "messages": [{ "role": "user", "content": "Hello" }]
  }'
```

Claude models route to the Anthropic endpoint when the provider is `type: "anthropic"` or a `commandcode` provider whose upstream model ID contains `claude`; other models (including `claude-*` on `openai`/`ollama` providers) emit Anthropic SSE events:

`message_start` → `content_block_start` → `content_block_delta` (`text_delta`, `thinking_delta`, or `input_json_delta`) → `content_block_stop` → `message_delta` → `message_stop`.

For native (Anthropic) upstreams, `anthropic-beta` and `anthropic-version` are forwarded verbatim, so betas like `context-1m` and `interleaved-thinking` reach the upstream. If an upstream returns a non-retryable error, its status and body are returned to the client unchanged — except HTTP 401 from a provider's own key, which Relay rewrites to `502 authentication_error` after trying fallbacks (see **Notes → Upstream vs. router auth errors**).

### `POST /v1/messages/count_tokens`

Returns token counts so Claude Desktop’s context bar works instead of 404ing. When the resolved model is served by an Anthropic-native provider (`type: "anthropic"`, or a `commandcode` provider whose upstream model ID contains `claude`), the request is proxied to that upstream’s `/messages/count_tokens` for exact numbers; otherwise a local estimate is returned:

```json
{ "input_tokens": 23 }
```

`GET /v1/models` returns the full list by default (Claude sends `limit=1000`). Optional `limit` (1–1000), `after_id`, and `before_id` query parameters paginate the list; `has_more`, `first_id`, and `last_id` describe the returned page.

### Health

- `GET /health` — liveness + version/uptime.
- `GET /livez` — process is up.
- `GET /readyz` — database readable **and** writable: answers `200` with `checks: {database: "ok", writable: "ok"}` after `SELECT 1` plus a non-destructive write probe (`BEGIN IMMEDIATE` + `ROLLBACK` and a write check on `DATA_DIR` on SQLite; on PostgreSQL `BEGIN` + `ROLLBACK` only, no `DATA_DIR` check); returns `503` with `checks` and `error` when the database is unreachable, locked, read-only, or `DATA_DIR` is not writable. Docker's `HEALTHCHECK` polls `/readyz`.
- `GET /metrics` — Prometheus text exposition (open unless `METRICS_TOKEN` is set).
- **OTLP traces** — when `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set, Relay buffers up to 1024 HTTP spans, flushes every 5 s or 64 spans, and POSTs OTLP/HTTP JSON to the collector. Inbound `traceparent` headers are honored; spans carry `http.*`, `relay.request_id`, `enduser.id`, `relay.principal_email`, `relay.auth_scope`, and `relay.policy`. A streaming request's span stays open until the SSE body finishes (a truncated stream exports it failed with `relay.stream.error=true`), and each upstream attempt is a child span (`upstream attempt`, with `relay.upstream.provider`, `relay.upstream.model`, `relay.upstream.duration_ms`). Export failures warn once and never fail requests.

```json
{ "status": "ok", "version": "1.0.0", "uptime": 42 }
```

## OpenAI-compatible API

`POST /v1/chat/completions` accepts OpenAI Chat Completions payloads (messages, tools, tool_choice, images) and routes them through the same catalog. Non-streaming returns a normal `chat.completion`; `stream: true` returns OpenAI SSE chunks (`data: {...}` … `data: [DONE]`). Auth is the same `x-api-key`/`Bearer` key. Mounted automatically in `src/index.ts`.

## Claude Desktop model IDs

Claude Desktop/Code only lists models whose ID contains `claude` or `anthropic`. Open-weight slugs like `glm-4.6` are therefore invisible. **Settings → Claude Desktop models** adds an exposure mode:

| Mode | Behavior |
| --- | --- |
| **Off** | Native flat slugs (`glm-4.6`, `gpt-4o`, …). |
| **On → All discovered models** | Every discovered model is listed under a brand-free Claude-compatible alias (`glm-4.6` → `claude-sonnet--539581ed`); hidden models are included. |
| **On → Only visible models** | Same aliasing, but only models currently visible in `/v1/models` (use the Catalog toggles to curate the selection). |

**Why the alias looks like `claude-<tier>--<short-hash>`:** Claude Desktop’s managed-profile validator only accepts gateway model routes that look like Anthropic models, and rejects any model name containing a competitor brand token (`glm`, `qwen`, `deepseek`, `gpt`, `gemini`, `kimi`, `minimax`, …). Older `claude-<slug>` aliases such as `claude-glm-4-6` were therefore dropped from the Desktop model list with a “Configuration may need attention” warning.

Real Claude/anthropic model IDs that contain no brand token (e.g. `claude-sonnet-4-6`, `claude-3-5-sonnet`, `anthropic-claude`) stay unchanged (normalized to Anthropic’s `[a-z0-9-]` shape). Every other model — and any slug carrying a brand token — gets a deterministic alias of the form `claude-<tier>--<hash>`: the tier is inferred from the slug (`haiku` for haiku/flash/lite/mini/nano, `opus` for opus/pro/max/ultra/reasoning, otherwise `sonnet`) and the token is the first 8 hex chars of `sha256(slug)` (rehashed with a salt in the rare case the hash would contain a brand token such as `abab`). Examples: `glm-4.6` → `claude-sonnet--539581ed`, `deepseek-v4-flash` → `claude-haiku--f61ff5cf`, `Kimi-K3.1-Pro` → `claude-opus--e9915925`. Real-Claude collisions get a deterministic `-2`, `-3`, … suffix.

Because aliases still start with `claude-`, existing `claude-*` allow-list globs keep matching. Original slugs **remain routable**, responses echo the ID the client asked for, and cost/pricing is still computed against the real model. `POST /admin/settings {"claude_exposure":"off|all|selected"}` controls it programmatically.

**Family tiers:** Settings → *Family tier for aliases* (`claude_alias_tier` = `none|haiku|sonnet|opus`) lets Claude sessions and sub-agents that ask for a tier resolve to a custom model. Real Claude models keep their own detected tier; exactly one model per tier is marked `is_family_default` (a real Claude model wins over an alias).

### Credential helper

For Claude Desktop's **Helper script** credential kind, point `inferenceCredentialHelper` at the executable wrapper (recommended), or invoke Bun explicitly. Desktop spawns the path directly, so a bare `.ts` file is not executable on macOS/Linux and cannot be spawned on Windows:

```json
{
  "inferenceCredentialKind": "helper-script",
  "inferenceCredentialHelper": "/opt/relay/scripts/credential-helper.sh",
  "inferenceGatewayAuthScheme": "bearer"
}
```

- macOS/Linux: `scripts/credential-helper.sh` (POSIX sh wrapper that runs `exec bun "<dir>/credential-helper.ts" "$@"`; ensure `chmod +x`).
- Windows: `C:\\Program Files\\Relay\\scripts\\credential-helper.cmd` (batch wrapper using `bun "%~dp0credential-helper.ts" %*`).
- Alternative if your profile supports arguments: use `args: ["/path/to/scripts/credential-helper.ts"]` on the helper command. `inferenceGatewayAuthScheme` (`"bearer"` default, or `"x-api-key"`) applies to `static` and `helper-script`; `inferenceCredentialHelperArgs`, `inferenceCredentialHelperTtlSec` and `inferenceCredentialHelperTimeoutSec` are also supported. The helper's stdout must be a bare token or `{"token":"…","headers":{}}`; anything else fails parsing.

**Provision the credential on the endpoint:** the helper reads the Relay client key from `RELAY_CLIENT_KEY` (or from a file path in `RELAY_CLIENT_KEY_FILE`). Set one of them in the endpoint environment via MDM/profile, launchd/systemd environment, or machine variables; without one it prints an error to stderr, emits nothing on stdout, and exits non-zero so Desktop surfaces the failure. `--json` emits `{"token":"…","headers":{}}`; stdout must contain only the credential; diagnostics go to stderr.

### Enterprise SSO (OIDC)

Claude Desktop's **`external-idp`** credential kind sends the IdP token to the gateway as `Authorization: Bearer`. In the managed profile use `"inferenceCredentialKind": "external-idp"` with `"inferenceIdpOidc": {"clientId": "...", "issuer": "https://idp.example.com", "scopes": "openid profile email"}` (the older `inferenceGatewayOidc` key is a deprecated alias); Desktop requires HTTPS IdP endpoints. Relay validates the token locally — no client secret, no token exchange:

- OIDC discovery (`<issuer>/.well-known/openid-configuration`) and JWKS fetch, cached for 1 h (refetched once on an unknown key). Fetches reject redirects (`redirect: "manual"`), and the discovered authorization/token/userinfo endpoints must be HTTPS — loopback `http://127.0.0.1` is accepted for local dev/test IdPs.
- Signature verified with WebCrypto (`RS256`/`RS384`/`RS512`, `ES256`/`ES384`/`ES512`); `iss`, `aud` checked, `exp` checked with 5 s skew and `nbf` with 60 s skew.
- Claims mapped to **group → model policies**; access is **default-deny** (unlike a manually created client key, an SSO principal with no matching policy gets no models).
- `/v1/models` is filtered to the policy's `allowed_models`; disallowed models return `403 permission_error` on `/v1/messages` and `404` on `/v1/models/:id`.

Configure in **Settings → Enterprise SSO** (or env `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_GROUPS_CLAIM`, `OIDC_EMAIL_CLAIM`). Policies are an ordered JSON array, first match wins:

```json
[
  { "name": "eng", "groups": ["eng"], "allowed_models": ["claude-*"], "deny_models": ["claude-opus-*"] },
  { "name": "ops", "groups": ["ops"], "email_domains": ["acme.com"], "allowed_models": ["glm-*", "claude-*"], "budget_usd": 50, "budget_period": "monthly" },
  { "name": "admins", "groups": ["relay-admins"], "allowed_models": ["*"], "admin": true }
]
```

`groups` supports `"*"` as a wildcard; `email_domains` matches the email domain; combine both for AND matching. `deny_models` globs always override `allowed_models`. `admin: true` grants dashboard/admin API access on top of the model list. `budget_usd` + `budget_period` (`monthly` | `daily` | `total`) apply a per-principal spend cap; over-budget requests return `402 billing_error`. The IdP `aud` must include one of the configured audiences (for Desktop, that is the Desktop `clientId`).

**Dashboard SSO sign-in (external IdP):** set a Client ID (and secret if your IdP requires one) and register `<PUBLIC_URL>/admin/oidc/callback` as an allowed redirect URI. When enabled, the login screen shows **Sign in with SSO** next to **Sign in with Relay account**. Relay sends an authorization-code + PKCE (`S256`) request with `state` and `nonce`, exchanges the code server-side, verifies the `id_token` (audience = Client ID, nonce, signature, `iss`/`exp`), and only creates a dashboard session when the account matches a policy with `"admin": true`. OIDC dashboard sessions are per-user (hashed token in `dashboard_sessions`, 8 h expiry, principal/email/groups/policy recorded), revoked on logout, and manageable under **Settings → Dashboard sessions** (`GET /admin/sessions`, `DELETE /admin/sessions/:id`, `DELETE /admin/sessions`). Set `PUBLIC_URL` when running behind a proxy so the redirect URI stays stable.

Auth events (OIDC sign-in success/denied/failure, admin login/logout, device authorize/approve/deny, token issuance/refresh, and revocation) are stored in `audit_events`, exposed at `GET /admin/audit?event=&outcome=&limit=&before=`, and shown under **Settings → Auth audit**. Audit rows carry principal, email, groups, policy, detail, and IP, and are pruned with `LOG_RETENTION_DAYS`.

**Principal identity / migration note:** when a token carries an `oid` claim, the OIDC principal is keyed as `oidc:<oid>` (logs, budgets, and attribution) instead of `oidc:<sub>`; tokens without `sub` are still rejected. Existing budgets/attribution for users whose IdP added `oid` start fresh under the new ID — re-check per-principal budget history after enabling this behavior.

### Interactive sign-in (device flow)

When Claude Desktop is configured with `inferenceCredentialKind: "interactive"` (no OIDC block), Relay acts as the authorization server (RFC 8628 device flow + RFC 8414 metadata):

- `GET /.well-known/oauth-authorization-server` — advertises `device_authorization_endpoint`, `token_endpoint`, and `revocation_endpoint`.
- `POST /oauth/device_authorization` — returns `device_code`, `user_code`, `verification_uri` (`<PUBLIC_URL>/device`), `verification_uri_complete`, `expires_in` (600 s), and `interval` (5 s).
- Open `/device` and approve or deny the code while signed in as a **local admin Relay account** (or enterprise SSO). Unauthenticated visitors are redirected to `/login?return_to=<encoded device path>`; the master key is API-only and cannot sign in on the device page. After approve/deny the page attempts to close the browser tab automatically and shows a **Close tab** fallback if the browser blocks programmatic closing. Approval issues a scoped Relay client key (`sk-relay-…`, 1 h expiry) with the approver's model allow-list; local-account approvals also bind `localUserId` to the device grant and issued API key for account sync and `/mcp/memory`. `POST /oauth/token` returns `access_token` + `refresh_token` (30 d).
- `POST /oauth/token` with `grant_type=refresh_token` rotates both tokens and revokes the previous key; `POST /oauth/revoke` revokes an access key or refresh token (and the refresh family it belongs to). Refresh tokens belong to a **family** per login: replaying a rotated token is treated as compromise and revokes every access key and refresh token in that family (`invalid_grant`, "refresh token reuse detected"), and a family expires 30 days after the original login regardless of rotations.
- Rate limits: `POST /oauth/device_authorization` 30/min per IP, `POST /oauth/token` 120/min per IP → `429` with `{"error":"slow_down","error_description":"too many token requests","retry_after":N}` and a `Retry-After` header. Failed token attempts are audit-sampled to at most one `oauth.token` failure row per IP per minute (issuance/revocation are always audited).
- Device-flow state (pending authorizations, refresh tokens, refresh families, consumed-refresh records, and issued-key tracking) is persisted in the database (SQLite or PostgreSQL), so restarts and other instances keep sessions alive. Clients only need to sign in again when the 30-day refresh family expires or a token is revoked.

## Built-in OIDC Provider

Relay's built-in **OIDC Provider** turns it into an OpenID Connect authorization
server backed by local accounts. The full guide is
[oidc-provider.md](./oidc-provider.md). This section summarizes the endpoints,
configuration, storage, admin API, and security rules covered by the code.

> **Naming:** this provider is **not** the relying-party feature above. The
> relying party (`OIDC_ISSUER`, `OIDC_AUDIENCE`, … / **Settings → Enterprise
> SSO**, `/admin/settings` `oidc_config` / `oidc_policies`) validates tokens
> from an *external* IdP for `/v1/*` and dashboard SSO. The provider issues
> tokens for *local* users and has its own config, clients, and admin API. Both
> can coexist.

### Public endpoints

| Endpoint | Method | Behavior |
| --- | --- | --- |
| `/.well-known/openid-configuration` | `GET` | Discovery document: issuer, authorization/token/userinfo/jwks/revocation URLs, `response_types_supported: ["code"]`, `id_token_signing_alg_values_supported: ["ES256"]`, scopes, claims, `grant_types_supported: ["authorization_code","refresh_token"]`, auth methods `client_secret_basic`/`client_secret_post`/`none`, PKCE `S256` only. |
| `/oauth/jwks` · `/.well-known/jwks.json` | `GET` | All stored ES256 public JWKs; `cache-control: public, max-age=300`. |
| `/oauth/authorize` | `GET` | Validates `client_id`/registered `redirect_uri` (hard `400` on mismatch), `response_type=code`, scopes (`openid` required, supported, client-allowed), mandatory PKCE (`code_challenge` 43–128 `[A-Za-z0-9_-]`, method `S256`); requires a local session (else redirects to `/login?return_to=…`); renders consent. Post-validation failures redirect to the registered URI with `error`, `error_description`, `state`. |
| `/oauth/authorize/decision` | `POST` | `request_id` + `decision` (`allow`/`approve` or `deny`; form or JSON). Requires the same user's local session; stored request expires after 10 min. Allow redirects with single-use `code` + `state`; deny redirects with `error=access_denied` + `state`. |
| `/oauth/token` | `POST` | Shared with device flow (120/min per IP). Provider grants: `authorization_code` (client auth, code bound to client + `redirect_uri` + PKCE, single-use atomic consumption, 10-min TTL) and `refresh_token` (rotation in a family, replay revokes the family). Device `device_code` and device refresh grants continue to work. Returns `access_token`, `token_type`, `expires_in`, `id_token`, `refresh_token`, `scope`. |
| `/oauth/revoke` | `POST` | In addition to device-flow tokens, revokes a provider refresh token's whole family. |
| `/oauth/userinfo` | `GET`/`POST` | Bearer access token (or form/JSON `access_token` on `POST`) → `sub`, `email`, `email_verified: false`, `name`, `preferred_username`, `groups`, `roles`. Validates signature/exp/issuer/`token_use=access`, an enabled client `aud`, and an active user. |
| `/login` | `GET`/`POST` | Local login page/handler; accepts `email`, `username`, or `identifier` + `password`; JSON or form; sets HttpOnly `relay_user_session` cookie; redirects to `return_to` (same-origin relative paths only) or `/account`. 30/min per IP. With 2FA enabled, returns `2fa_required`/redirects to `/login/2fa` instead of issuing a session. |
| `/login/2fa` | `GET`/`POST` | Second-factor page/handler bound to the short-lived `relay_2fa_challenge` cookie (300 s, 5 attempts); accepts a 6-digit TOTP or a recovery code, then creates the session. `401 invalid_code`/`challenge_expired`, `429 rate_limited` (30/min per IP). |
| `/forgot-password` | `GET`/`POST` | Password-reset request page/handler; 5/min per IP; `400 invalid_email`, `503 email_not_configured` when SMTP is unset, otherwise a generic `202` for unknown/disabled/existing accounts. |
| `/reset-password` | `GET`/`POST` | Reset-link page/handler; 30-minute single-use hashed token; password 8–256 with optional confirmation; invalid/expired/used token `400 invalid_token`; success revokes sessions + OIDC grants, clears reset tokens, and keeps 2FA. 10/min per IP. |
| `/logout` | `POST` | Destroys the local session, clears the cookie, redirects to `/login` (or JSON). |
| `/register` | `GET`/`POST` | Registration page/handler; optional `invite` query/`invite_token`; enforces registration mode, domain lists, invite rules; rate-limited 10/min per IP. |
| `/waitlist` | `POST` | Public waitlist request (`email`, optional `name`, `reason`); only when `allow_public_waitlist`; rejects `blocked_email_domains` (`403 domain_blocked`); 30/min per IP; returns `202` pending (or `201` with an invite if auto-approved and the domain is allowed/allowlist is empty). |
| `/account` | `GET` | Account page (or JSON `{ok:true,user}`), requires a local session. JSON exposes only `two_factor_enabled`; the HTML page hosts 2FA setup/disable/regenerate actions. |
| `/account/2fa/setup` | `GET`/`POST` | `GET` starts enrollment (encrypted pending secret + base32 key + `otpauth://` URI); `POST {code}` enables 2FA and returns ten recovery codes once. `409 already_enabled`, `400 setup_expired`/`invalid_code`. |
| `/account/2fa/disable` | `POST` | Disable 2FA; requires `password` (clears secret, recovery codes, challenges). |
| `/account/2fa/recovery-codes` | `POST` | Regenerate the ten recovery codes (shown once; old codes invalidated); requires `password` and enabled 2FA. |
| `/account/sync` | `GET`/`POST` | Relay Account Sync profile (instructions, memories, auto-capture, connectors, skills); requires the local session (JSON `401` or `/login` redirect). `GET` HTML/JSON, `POST` validates and saves (`400 invalid_*`, JSON `{ok:true, profile}`, audit `oidc.account_sync.update` with no content). Provider-disabled rules apply. |
| `/account-sync/profile` | `GET`/`PUT`/`PATCH`/`DELETE` | Relay-native sync API: requires a valid Relay OIDC Provider Bearer token for an active local user. `GET` accepts an access or ID token and returns `{ok:true, profile}` with `ETag`/`cache-control: no-store` (`304` on `If-None-Match`). `PUT`/`PATCH`/`DELETE` require an **access token** with the `account_sync` scope (`403 insufficient_scope`); `PUT`/`PATCH` accept `expected_revision` or `If-Match` and return `409 conflict` with `current` when stale; saves bump `revision`. `401 invalid_token` otherwise. |
| `/account-sync/memories` | `POST` | Append memories for the provider-token local user: `{text}` or `{memories:[...]}`; requires an access token with the `account_sync` scope (`403 insufficient_scope`); skips duplicates, invalid/over-limit entries, and entries past the 100 cap; returns `{ok:true, added, profile}`; `no-store`. |
| `/account-sync/marketplace.json` | `GET` | Relay-hosted personal marketplace `relay-personal` (plugin `relay-skills`, `archive` source with `sha256` + `installationPreference: "auto_install"`) built from the authenticated user's skills. Requires a valid provider **Bearer** access/ID token (`aud` = enabled OIDC client, active local user); `401 invalid_token` otherwise; `no-store`; empty plugins when no skills. |
| `/account-sync/plugins/<sha256>.zip` | `GET` | Deterministic (store-method, fixed timestamps, sorted) plugin archive with `.claude-plugin/plugin.json` + `skills/<name>/SKILL.md`; per-user, `<64 hex>.zip` path validated, wrong hash/no skills `404`; `Content-Type: application/zip`, `private, no-store`, `nosniff`. |

When the provider is disabled (`POST /admin/oidc-provider/config
{"enabled":false}`), discovery/JWKS return `404` with `provider_disabled`,
authorize returns `404`, provider token grants (`authorization_code` /
`refresh_token`) return `400 invalid_request` ("provider is disabled"), and
userinfo returns `401 invalid_token`. Device-flow grants on the shared token
endpoint are unaffected.

### Scopes, claims, keys, and tokens

- **Scopes:** `openid profile email groups offline_access account_sync`; `openid` required. `account_sync` is required for `/account-sync/*` write endpoints.
- **Claims:** `sub` (user ID), `email`, `email_verified` (always `false`),
  `name`, `preferred_username`, `groups`, `roles` (array of role slug).
  Token payloads add `iss`, `aud` (client ID), `iat`, `exp`, `scope`,
  `token_use` (`id`/`access`); ID tokens add `auth_time` and optional `nonce`.
- **Signing keys:** ES256 (ECDSA P-256) via WebCrypto; auto-generated on first
  use, `kid = sha256(x.y)` first 16 hex chars, private JWK encrypted with
  `ROUTER_ENCRYPTION_KEY` when set. JWKS publishes every stored ES256 key, and
  verification accepts the matching `kid` (falling back to all keys). No admin
  rotate endpoint exists; changing the encryption key generates a new signing
  key while old public keys stay published.
- **Token lifetimes (defaults, configurable):** ID token 3600 s, access token
  3600 s, refresh token 2592000 s, refresh family 2592000 s, authorization
  code 600 s, local session 28800 s.
- **PKCE:** mandatory `S256` for all clients. **Client auth:** confidential
  clients default, using HTTP Basic or `client_secret_post` (secret stored as
  SHA-256 hash, returned once); public clients send `client_id` only and must
  not send a secret.
- **Refresh rotation:** every refresh rotates; replay of a rotated token
  revokes the whole family (`invalid_grant`, reuse detected); disabled/deleted
  users revoke their family; `POST /oauth/revoke` revokes the family.

### Local accounts, roles, groups, registration, invites, waitlist

- **Tables:** `users` (unique lowercase email, optional username/display name,
  Argon2id password hash via `Bun.password`, `role_id`, `status`
  `active|disabled`, `last_login_at`, TOTP columns `totp_secret`,
  `totp_pending_secret`, `totp_enabled`, `totp_last_used_step`,
  `totp_enabled_at`), `roles` (unique `slug`, `name`, `description`, `admin`
  flag, `permissions[]`; seeded `admin` with `permissions: ["*"]` and `member`),
  `groups` and `user_groups` (group names emitted in the `groups` claim),
  `invites`, `waitlist_entries`, `oidc_clients`, `oidc_authorization_requests`,
  `oidc_authorization_codes`, `oidc_refresh_tokens`, `user_sessions`,
  `oidc_provider_keys`, `password_reset_tokens`, `user_recovery_codes`,
  `two_factor_challenges`, `user_sync_profiles` (`user_id` PK, `instructions`,
  `connectors` JSON, `skills` JSON, `memories` JSON, `auto_capture`,
  `revision`, `updated_at`; cascaded on user delete).
  Provider config and registration policy are stored in
  `settings` (`oidc_provider_config`, `registration_policy`). Tables and the TOTP
  column migration are created automatically on both SQLite and PostgreSQL.
- **Passwords:** 8–256 characters, Argon2id. **No email verification**;
  `email_verified` is always `false`. The only email Relay sends is the opt-in
  SMTP password-reset link.
- **Two-factor (TOTP):** optional per user; enrollment from `/account/2fa/setup`
  (pending secret encrypted via `encryptSecret`), 6-digit confirmation, ten
  recovery codes shown once (SHA-256 hashes stored). Login challenges use a
  hashed `two_factor_challenges` row plus the `relay_2fa_challenge` cookie
  (300 s, 5 attempts); TOTP is ±1 step with replay prevention via the monotonic
  `totp_last_used_step`, recovery codes are single-use, and `/account` user
  views expose only `two_factor_enabled`. Disable/regenerate require the
  password; admin reset is `DELETE /admin/users/:id/2fa`.
- **Password reset:** `password_reset_tokens` stores `relay-reset-…` tokens as
  SHA-256 hashes (`token_hash`) with `expires_at` (30 min), `used_at`, and IP.
  A successful reset atomically consumes the token, updates the password hash,
  deletes the user's sessions, revokes OIDC refresh tokens/codes/requests,
  clears remaining reset tokens, and **keeps 2FA enabled**. Admin password
  change/disable clears reset tokens; user deletion cascades them.
- **Sessions:** hashed opaque token in `relay_user_session` (HttpOnly,
  SameSite=Lax, path `/`, `Secure` when `COOKIE_SECURE`/trusted proxy HTTPS),
  TTL `session_ttl_sec`; changing a password or disabling a user deletes the
  user's sessions; roles/status are re-read per request. `relay_user_session` is
  the **only** browser dashboard login (local admin account): it powers `/login`
  and the dashboard. `rc_session` is a separate cookie created only by
  external-IdP OIDC dashboard SSO (`/admin/oidc/login`); the master key never
  creates either cookie.
- **Admin authorization:** a user whose role has `admin: true` and status
  `active` can authenticate to `/admin` (including the dashboard browser) with
  `relay_user_session` — in addition to an external-IdP `rc_session` from
  dashboard SSO, the master key header, an admin-scope client key, and OIDC
  relying-party admin principals. The master key remains valid as an API header;
  it is not a browser login.
- **Provider config defaults:** `enabled: true`; `issuer: null` (uses
  `PUBLIC_URL`/request origin; explicit issuer must be an HTTPS origin, HTTP
  only for loopback dev hosts, no path/query/fragment/credentials); TTLs above.
  `POST /admin/oidc-provider/config` does partial updates. Token minting,
  discovery, and userinfo all use the configured issuer.
- **First-run exception:** while there are zero local users, `/register` creates
  the first account in the seeded `admin` role and bypasses invite, waitlist,
  domain, and email-verification requirements. The dashboard shows **Set up the
  first administrator** (`GET /admin/auth-methods` → `setup_required: true`).
  Once any account exists, the policy below applies.
- **Registration policy defaults:** `mode: "invite_only"` (modes `open`,
  `invite_only`, `waitlist`, `closed`), empty `allowed_email_domains` and
  `blocked_email_domains`, `default_role_id: null` (falls back to `member`),
  empty `default_group_ids`, `allow_public_waitlist: true`,
  `auto_approve_waitlist: false`.
- **Order of checks without an invite:** `closed` → blocked domain → allowed
  domain list (if non-empty) → `invite_only` → `waitlist` (202 pending, or 201
  with an auto-approved invite) → `open` (creates active user with defaults and
  signs in). Error codes: `registration_closed`, `domain_blocked`,
  `domain_not_allowed`, `invite_required`, `email_taken` (409), `invalid_*`,
  `rate_limited` (429).
- **Invites:** token `relay-invite-…` shown once (hash stored), optional email
  binding, default 7-day expiry (admin API 1–365 days), default `max_uses: 1`
  (1–100), role/group overrides (absent role falls back to policy default
  role; groups come from the invite). **Invites bypass mode and domain
  restrictions**, not the duplicate-email check. Status `active`/`revoked`/
  `expired`/`exhausted`.
- **Waitlist:** public endpoint gated by `allow_public_waitlist`, idempotent
  per email, rejects `blocked_email_domains` (`403 domain_blocked`). Optional
  auto-approval issues a 7-day single-use invite with policy default
  role/groups only when `allowed_email_domains` is empty or matches; otherwise
  stays pending. Admin approval issues an invite for the waitlisted email
  (optional `role_id`/`group_ids` override); rejection is final; only pending
  entries can be deleted.
- **Rate limits (fixed window per IP per minute, in-process):** `POST /login`
  30, `POST /login/2fa` 30, `POST /forgot-password` 5, `POST /reset-password` 10,
  `POST /register` 10, `POST /waitlist` 30, `POST /oauth/token` 120
  (shared with device flow), `POST /oauth/device_authorization` 30.

### Admin API (identity/provider)

All under `/admin`, requiring admin auth; responses `{ok:true,…}` or
`{ok:false,error:{code,message}}`; admin mutations are audited (`oidc.*`).

| Endpoint | Purpose |
| --- | --- |
| `GET/POST /admin/oidc-provider/config` | Read/partial-update `{config}`: `enabled`, `issuer` (`null` or http(s) URL), `id_token_ttl_sec`, `access_token_ttl_sec`, `refresh_token_ttl_sec`, `refresh_family_lifetime_sec`, `auth_code_ttl_sec`, `session_ttl_sec`. `400 invalid_config` on validation errors. |
| `GET/POST /admin/registration-policy` | Read/partial-update `{policy}`: `mode`, `allowed_email_domains`, `blocked_email_domains`, `default_role_id`, `default_group_ids`, `allow_public_waitlist`, `auto_approve_waitlist`. `400 invalid_policy`. |
| `GET /admin/users` · `POST /admin/users` | List `{users}` or create (`email`, `password`, optional `username`, `display_name`, `role_id`, `group_ids`, `status`); `201 {user}`. Errors `invalid_*`, `email_taken` (409). |
| `GET/PATCH/DELETE /admin/users/:id` | Read `{user}`, partial update (`email`, `username`, `display_name`, `role_id`, `status`, `password`, `group_ids`), or delete. Password/status changes also revoke grants and clear reset tokens; deletion cascades sessions, grants, reset tokens, recovery codes, 2FA challenges, and the sync profile. Last active admin protected (`409 last_admin`). Hash/secrets never returned. |
| `GET/PUT/PATCH/DELETE /admin/users/:id/sync` | Per-user account sync profile: read `{ok:true, profile}`, save (`instructions`, `connectors`, `skills`; audit `oidc.user.sync_update` with no content), or reset to empty; `404 not_found`, `400 invalid_instructions`/`invalid_connectors`/`invalid_skills`/`invalid_request`. |
| `DELETE /admin/users/:id/2fa` | Reset a user's TOTP 2FA, recovery codes, and challenges (audit `oidc.user.2fa_reset`); returns `{ok:true, user}` with `two_factor_enabled: false`. |
| `GET/POST /admin/roles` · `PATCH/DELETE /admin/roles/:id` | List/create (`slug`, `name`, `description`, `admin`, `permissions`) and update/delete. Slug immutable (`400 slug_immutable`), seeded `admin`/`member` protected (`409 system_role`), `409 role_in_use`, last-admin protection (`409 last_admin`), `409 role_exists`. |
| `GET/POST /admin/groups` · `PATCH/DELETE /admin/groups/:id` | List/create (`name`, `description`) and update/delete; `PATCH` accepts `member_ids` array of existing user IDs; `409 group_exists`. |
| `GET/POST /admin/invites` · `DELETE /admin/invites/:id` | List `{invites}` (no token/hash), create (`email?`, `role_id?`, `group_ids?`, `expires_in_days?`, `max_uses?`) → `201 {invite, token, accept_url, invite_url}` token shown once, revoke (`{invite}`). |
| `GET /admin/waitlist?status=` · `PATCH/DELETE /admin/waitlist/:id` | List entries (optional `pending`/`approved`/`rejected`); `PATCH {decision:"approve"\|"reject", role_id?, group_ids?}` (approve returns `{entry, invite, token, accept_url, invite_url}`; `409 already_decided`, `400 invalid_decision`); `DELETE` only pending (`409 not_pending`). |
| `GET/POST /admin/oidc-clients` · `GET/PATCH/DELETE /admin/oidc-clients/:id` | List/create/read/update/delete clients. Create: `name`, `redirect_uris` (1–20 exact http(s) URLs, no credentials/fragment), optional `client_id` (`3–64` `[A-Za-z0-9._-]`; auto `relay-<hex>`), `post_logout_redirect_uris`, `scopes` (supported, must include `openid`), `confidential` (default true), `enabled` (default true) → `201 {client, client_secret?}` (secret once). `PATCH` cannot change `confidential` (`400 confidential_immutable`). Views expose `has_secret`, never hashes. |
| `POST /admin/oidc-clients/:id/rotate-secret` | Issue a new client secret (returned once), store its hash, mark client confidential. |

### Safety and security summary

- Last active administrator cannot be deleted, disabled, or demoted
  (`409 last_admin`); seeded `admin`/`member` roles cannot be deleted and the
  admin role cannot lose `admin`.
- Invite tokens, client secrets, authorization codes, refresh tokens, local
  session tokens, device codes, password-reset tokens, recovery codes, and 2FA
  challenge tokens are stored hashed; plaintext is returned only once at
  issuance. Provider JWKS exposes public JWKs only; user views expose only
  `two_factor_enabled`, never TOTP secrets or recovery codes.
- Password reset is generic by design (no account enumeration), rate-limited
  (5/min request, 10/min submit), single-use and 30-minute, and revokes sessions
  and OIDC grants while preserving 2FA. SMTP is env-only; failures are logged
  sanitized, and reset tokens/URLs never reach logs or audit rows.
- Redirect URIs are exact-match and must be http(s) with a hostname, no
  credentials, no fragment; unknown clients/unregistered redirects never
  redirect. `return_to` only allows same-origin relative paths.
- Authorization requests are 10-minute single-use and bound to the user
  session; codes are single-use and bound to client + redirect URI + PKCE;
  refresh replay revokes the family.
- Account sync profiles are validated strictly (instructions ≤3000 chars,
  connectors ≤100 with managed-MCP validation, skills ≤50 / ≤512 KB, name
  regex, unique names, prototype-pollution keys rejected). Provider bearer
  tokens used for per-user delivery/marketplace must pass issuer/signature/
  expiry, `token_use` `access` or `id`, active local user, and `aud` = enabled
  client; only the `Authorization: Bearer` header is accepted (never
  `x-api-key`). Profile content, connector headers/env, skill text, and tokens
  are never logged or included in audit events; organization policy wins
  name/key conflicts. See [account-sync.md](./account-sync.md#security-notes).
- Run behind HTTPS with `PUBLIC_URL`, `COOKIE_SECURE`/`TRUST_PROXY`, and
  `ROUTER_ENCRYPTION_KEY`. There is **no email verification**; the only email is
  the opt-in SMTP password-reset link (`503 email_not_configured` without
  `SMTP_HOST`). Invites, waitlist approvals, and admin-created users are the
  trust boundary.
- Global security headers (CSP, `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy`) and CORS middleware
  apply to provider pages too; provider pages have no third-party scripts or
  `localStorage` tokens.

## Claude Desktop deployment guide

See [claude-desktop-mdm.md](./claude-desktop-mdm.md) for managed profile
examples for static keys, helper scripts, OIDC, and device-flow sign-in, plus
session/model settings and the MCP boundary. The central bootstrap server,
config-delivery capability, Test as device, and rollout checklist are covered
there; see [getting-started.md](./getting-started.md) for a first run
and [troubleshooting.md](./troubleshooting.md) for 401/403/404/402,
bootstrap, stream, readiness, and backup symptoms.

## Enterprise policy (MCP, skills, plugins, managed settings)

**Dashboard → Enterprise** centrally stores an org-wide policy for managed MCP servers, local-MCP restrictions, skills/plugin toggles, and advanced Claude Code managed settings. It is delivered through three supported surfaces:

- **Claude Code / Code sessions:** `GET <gateway>/managed/settings` returns `{ settings: {...} }` in the Claude Code managed-settings shape (`managedMcpServers` keyed by name with `type`, `disableLocalMcpServers`, `allowManagedMcpServersOnly`, `disableBundledSkills`, `disableSkillShellExecution`, `skillOverrides`, plus any raw `claudeCodeSettings` such as `permissions`, `env`, `hooks`, `enabledPlugins`, `extraKnownMarketplaces`, `allowedMcpServers`/`deniedMcpServers`). Supports `If-None-Match`/ETag and `no-store`. **Auth:** master key, admin-scope key, OIDC admin policy, or an inference key with `config_delivery: true`; a plain inference key gets `403 permission_error`. Claude Code sessions using such a key pull this automatically — no per-device editing.
- **Claude Desktop 3P bootstrap server:** configure **Enterprise → Desktop bootstrap server (3P)** (`GET/POST /admin/bootstrap-config`). Relay serves `GET <gateway>/desktop/bootstrap` — the flat Claude Desktop 3P managed config document (inference/gateway settings, credentials, models, enterprise MCP servers/skills/plugins/Claude Code settings, ETag/304). Each device only needs a minimal local bootstrap snippet (`deploymentMode: "3p"`, `disableDeploymentModeChooser: true`, `bootstrapEnabled: true`, `bootstrapUrl`, `trustBootstrapDelivery: true`, `bootstrapHeaders: {"X-Relay-Bootstrap-Token": "…"}`), which can be deployed once via MDM/script. Desktop fetches and re-applies everything else centrally. **Auth:** with `require_token: true` (default) the bootstrap token or an admin credential (master key / admin-scope key / OIDC admin) is accepted — never an inference key; `require_token: false` leaves the endpoint open. The token is generated/rotated in the admin API/UI and shown once. `POST /admin/bootstrap-config/test` (**Test as device**) simulates a device fetch and returns `{ok, status, tokenAccepted, profileKeys, modelCount, credentialKind, baseUrl, warnings}`. Use HTTPS in production.
- **Desktop setup config bundle (base64):** the same policy's Desktop managed-profile keys (`managedMcpServers` array with `transport`, `disableBundledSkills`, `userPluginMarketplacesEnabled`, `userPluginUploadsEnabled`, `claudeCodeSettings`, and whitelisted Desktop extras like `orgPluginSettings`/`allowedPluginMarketplaces`) are also embedded in every generated **Desktop setup config** bundle (`POST /admin/desktop-config`) and exposed at `GET <gateway>/managed/desktop-profile` for offline/MDM/CLI applier workflows (same config-delivery capability check as `/managed/settings`). The local applier CLI is `scripts/apply-desktop-config.mjs` (see [claude-desktop-mdm.md](./claude-desktop-mdm.md#portable-base64-setup-config-and-applier)).

Admin API: `GET /admin/bootstrap-config` (safe view, endpoint, minimal local snippet), `POST /admin/bootstrap-config` (save; supports `rotate_token: true`, returns a new token once), `POST /admin/bootstrap-config/test` (test as device), `GET /admin/enterprise-policy` (returns `policy`, `derived.claudeCodeSettings`, `derived.desktopProfile`, and the `/managed/settings` endpoint), `POST /admin/enterprise-policy` (validate & save; accepts `{policy}` or the policy object), `DELETE /admin/enterprise-policy` (reset). Policy and bootstrap configs may include MCP `headers`/`env` secrets or a static client key — treat them as sensitive; `/desktop/bootstrap` and `/managed/*` require valid auth as described above.

## Account sync (per-user profile delivery)

Relay local accounts (built-in OIDC Provider) can store a personal sync profile
in `user_sync_profiles`: **instructions** (≤3000 chars), **memories** (≤100,
≤500 chars each, ≤64 KB total), **`auto_capture`** (boolean), **connectors**
(MCP servers, ≤100, same validation as managed MCP, org wins name conflicts),
and **skills** (≤50, name `^[a-z0-9][a-z0-9-]{0,63}$`, unique, description
≤500, instructions ≤20k, total ≤512 KB), with a monotonic **`revision`** for
optimistic concurrency. Full guide: [account-sync.md](./account-sync.md).

- **Self-service:** `/account` → **Account sync** → `GET/POST /account/sync`
  (HTML form with instructions, memories, auto-capture, connectors JSON, skills
  JSON; JSON API also supported) requiring a local session. JSON returns
  `{ok:true, profile}` and saves increment `revision`. Audit
  `oidc.account_sync.update` (no content).
- **Client write API (bidirectional sync):** `GET/PUT/PATCH/DELETE
  /account-sync/profile` and `POST /account-sync/memories` with a provider
  Bearer token for the active local user. Writes require the `account_sync`
  scope (`403 insufficient_scope`); `PUT`/`PATCH` support `expected_revision`
  or quoted `If-Match: "<rev>"` and return `409 conflict` with `current` on
  stale revisions; `GET` supports `If-None-Match`/`ETag`. Uploaded memories
  skip duplicates and cap at 100 entries.
- **Automatic memory capture & chat-based account sync (experimental, off by default):**
  gated behind `chat_sync_enabled` (default `false` in `GET`/`POST /admin/settings`,
  toggled in **Settings → Experimental → Chat-based account sync**), which controls
  prompt capture, passive tool-action capture on `/v1/messages`, and `relay-memory`
  (`/mcp/memory`). When enabled, inference requests via `/v1/messages` or
  `/v1/chat/completions` authenticated as a local user — via a Relay provider JWT
  (`Authorization: Bearer` or `x-api-key`), a device-flow key bound to `localUserId`,
  a local-user API key, or a relying-party principal matched by email when
  `ACCOUNT_SYNC_EMAIL_MATCH=1` — inspect the latest user message for explicit
  `remember ...` / `memory: ...` lines (max 5/request) and append them to
  `memories` when `auto_capture` is true. Rule-based, ignores assistant/tool
  content, never logs memory/prompt content, and never breaks inference on failure.
- **Admin:** `GET/PUT/PATCH/DELETE /admin/users/:id/sync`; `PATCH` merges
  omitted fields; audit `oidc.user.sync_update` (no content). Unknown user →
  `404 not_found`.
- **Marketplace/archive:** `GET /account-sync/marketplace.json` (`relay-personal`,
  plugin `relay-skills`, `archive` source with `sha256` and per-plugin
  `auto_install`) and `GET /account-sync/plugins/<sha256>.zip` (deterministic
  zip: `.claude-plugin/plugin.json` + `skills/<name>/SKILL.md`). Both require a
  valid Relay **OIDC Provider Bearer** access or ID token for an active local
  user whose `aud` is an enabled registered OIDC client; `no-store`; wrong hash
  → `404`.
- **No new environment variables.**

### Delivery overlays and auth (existing auth behavior unchanged)

The existing authentication rules for `/managed/settings`, `/managed/desktop-profile`,
and `/desktop/bootstrap` are unchanged. The only addition is that a valid
**provider bearer token** is accepted as the user's own account credential and
triggers a per-user overlay:

| Surface | Provider bearer token (active local user) | Existing credentials (master/admin/client key/`config_delivery`, OIDC relying party) | Static bootstrap token/admin |
| --- | --- | --- | --- |
| `GET /desktop/bootstrap` | Accepted **even with `require_token: true`**; overlays that user's profile onto the built config. | Admin credential accepted; inference keys are never accepted. With `require_token: false`, non-static profiles also allow token-less fetches; static profiles still require token/admin auth. | Accepted with `X-Relay-Bootstrap-Token`; returns **global profile only** (no per-user overlay). |
| `GET /managed/settings` | Accepted without `config_delivery` (own-account token); overlays instructions (`claudeMd`), connectors (`managedMcpServers`, org wins), and — because a bearer token is present — `extraKnownMarketplaces["relay-personal"] = {source:{source:"url", url:"<origin>/account-sync/marketplace.json", headers:{Authorization:"Bearer <token>"}}, autoUpdate:true}` + `enabledPlugins["relay-skills@relay-personal"] = true`. | Unchanged: master/admin/OIDC-admin or inference key with `config_delivery: true` (else `403 permission_error`). If `ACCOUNT_SYNC_EMAIL_MATCH=1` and an OIDC relying-party principal's `email` matches an active local user, instructions/connectors are overlaid only (**no marketplace**); email matching is off by default. | n/a |
| `GET /managed/desktop-profile` | Same as `/managed/settings` (desktop profile overlay: `organizationInstructions`, `managedMcpServers` array, `allowedPluginMarketplaces`). | Same as `/managed/settings`; when `ACCOUNT_SYNC_EMAIL_MATCH=1`, email-matched users get instructions/connectors only. | n/a |

Desktop overlay details: instructions and memories combine as instructions
followed by `- <memory>` bullet lines, then append to existing
`organizationInstructions` (org text first, `\n\n`, truncated to 3000) and to
`claudeCodeSettings.claudeMd`; connectors append to `managedMcpServers` in the
existing desktop entry shape (org names win); skills append
`allowedPluginMarketplaces` entry
`{source:"url", url:"<origin>/account-sync/marketplace.json", expectedName:"relay-personal", credentialKind:"inferenceCredential", installationPreference:"available"}`
(if not already present).

### `bootstrap_oidc` (Claude Desktop per-user sign-in)

`desktop_bootstrap_config` (setting key `desktop_bootstrap_config`, admin
`GET/POST /admin/bootstrap-config`) now supports optional
`bootstrap_oidc: { clientId, scopes? }` (`scopes` defaults to
`openid profile email offline_access account_sync`; unknown keys rejected; `clientId` ≤256
chars). It is stored alongside the rest of the bootstrap config (the static
`relay-boot-…` token is still stored encrypted when `require_token` is true).

- When `bootstrap_oidc` is set, `buildMinimalLocalConfig` emits
  `bootstrapOidc: { clientId, issuer, scopes }` with `issuer` = configured OIDC Provider issuer when set, otherwise `new URL(endpoint).origin`
  (the public origin) and **omits** static `bootstrapHeaders`.
- Register a **public** OIDC client in Identity → OIDC clients with redirect
  `http://127.0.0.1/callback` and scopes including the bootstrap scopes
  (default `openid profile email offline_access account_sync`).
- Desktop signs in at the Relay OIDC Provider (browser PKCE flow) and sends
  `Authorization: Bearer <token>` to `GET /desktop/bootstrap`, which overlays
  that user's profile. Full walkthrough:
  [account-sync.md](./account-sync.md#claude-desktop-delivery-bootstrap_oidc).

## Desktop setup config (base64)

Relay can generate a portable, base64-encoded Claude Desktop setup bundle (a JSON document with `format: "relay-desktop-config"`, `version: 1`, `baseUrl`, `credentialKind`, and a `profile` object containing the Claude Desktop 3p managed-profile keys to merge). Apply it with `npx relay-apply-desktop-config '<base64>'`, `bunx relay-apply-desktop-config '<base64>'`, or `bun scripts/apply-desktop-config.mjs '<base64>'` from a checkout: it validates the bundle, merges `profile` into Claude Desktop's `Claude-3p/configLibrary/<profile-id>.json` preserving unrelated keys and clearing stale Relay credential fields, updates `_meta.json` (`appliedId`/entries), and sets `deploymentMode: "3p"` in `claude_desktop_config.json`. Use `--dry-run`, `--json`, `--from-file`, `--stdin`, `--config-library`, or `--claude-user-data-dir` as needed. The encode/decode/merge helpers remain in `src/desktop-config.ts` (`encodeDesktopConfig`, `decodeDesktopConfig`, `mergeDesktopProfile`); full guide: [claude-desktop-mdm.md](./claude-desktop-mdm.md#portable-base64-setup-config-and-applier).

Generate one in **Settings → Desktop setup config** (credential kind `interactive` or `static`, model scope all/visible) or via the admin API:

```bash
curl -X POST http://localhost:4000/admin/desktop-config \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"credential_kind":"static","create_key":{"name":"Claude Desktop setup","expires_in_days":30},"models":"visible"}'
```

Response: `{ ok, format, version, base64, config, modelCount, key?, note }`. Options include `base_url` (defaults to `PUBLIC_URL`/request origin), `credential_kind`, `auth_scheme`, `api_key` (must be an active inference-scoped client key; the master key is rejected), `create_key` (mints an inference key, default 30-day expiry, default allow-list = generated model IDs, embeds its secret), `helper_script_path`/`helper_script_args`/`helper_ttl_sec`/`helper_timeout_sec`, `oidc` (`clientId`, `issuer`, optional `scopes`, `bearerTokenType`, `authFlow`, `additionalRedirectReferrerHosts`), `models` (`"all"`, `"visible"`, or a list of public model IDs), and optional bootstrap polling keys (`bootstrap_enabled`, `bootstrap_url`, `bootstrap_headers`, `bootstrap_headers_helper`, `bootstrap_oidc`, `trust_bootstrap_delivery`, `config_recheck_interval_minutes`, `relaunch_enforcement_hours`). When a Desktop bootstrap server config exists on Relay and no explicit bootstrap fields are supplied, the generated bundle automatically includes the polling keys (bootstrap URL + headers/OIDC from the saved config) so the applied profile polls `/desktop/bootstrap`. `POST /admin/desktop-config/decode` validates a base64 string and returns the decoded config.

**Security:** base64 is encoding, not encryption. A bundle with `create_key` or `api_key` contains a live Relay client key — treat the string like a secret, avoid pasting it into logs, and revoke the key from **Clients** if it leaks. When applying a bundle, only the whitelisted `profile` keys are merged; unrelated existing keys (e.g. `managedMcpServers`, `preferences`) are preserved, and stale credential fields from a previous kind are removed.

## Provider key pools

Each provider can have multiple API keys (**Providers → Keys** in the dashboard, or `/admin/providers/:id/keys`). Keys are encrypted at rest, selected round-robin, and a key that returns 401/403/429 is quarantined for 60s and automatically rotated out. Providers without pooled keys fall back to their single configured key.

## Providers

The dashboard manages providers. Any OpenAI-compatible endpoint works.

| Preset | Provider `type` | Base URL |
| --- | --- | --- |
| Command Code | `commandcode` | `https://api.commandcode.ai/provider/v1` |
| OpenRouter | `openai` | `https://openrouter.ai/api/v1` |
| Groq | `openai` | `https://api.groq.com/openai/v1` |
| Ollama (local) | `ollama` | `http://localhost:11434/v1` |
| OpenAI | `openai` | `https://api.openai.com/v1` |
| Anthropic | `anthropic` | `https://api.anthropic.com/v1` |

The dashboard provider **Type** selector only offers `commandcode`, `openai`, `anthropic`, and `ollama`; OpenRouter, Groq, and any other OpenAI-compatible endpoint use type `openai` with the base URL shown above. `anthropic` selects Anthropic-native `/messages` routing; `ollama` additionally falls back to `/api/tags` for discovery.

Models are discovered from `GET <base_url>/models` (Ollama falls back to `/api/tags`). IDs are normalized by stripping any leading `org/` segment, so `z-ai/glm-4.6` becomes `glm-4.6` and resolves back to the full ID at request time.

## Dashboard

Sign in at `/login` with a local Relay admin account (or **Sign in with SSO**
when external-IdP dashboard SSO is configured). The master key is not a
dashboard login — see [Admin authentication](#admin-authentication).

- **Overview** — request totals, success rate, average latency, token usage, top models, status mix, discovery errors, and the **Get started** onboarding checklist (`GET /admin/onboarding`: provider, models, client key, Claude exposure, optional Desktop delivery, first successful request).
- **Providers & Keys** — add/edit/delete upstreams, toggle enabled, reorder routing priority, **Test connection**, and manage per-provider **key pools** (add/delete, masked hints, cooldown status). Keys are write-only in the UI.
- **Clients** — create/edit/rotate/revoke client keys with scope, expiry, model allow/deny globs, per-key RPM, spend/budget, and **Allow managed config delivery** (`config_delivery`); the secret is shown once (again after a rotate).
- **Catalog** — every discovered model, grouped by provider; search, per-group **Show all / Hide all**, per-model visibility toggle, and inline **Test** ping.
- **Logs** — live SSE stream (resumable: `after` / `Last-Event-ID` backfill, `ready` frame with a retry hint so reconnects are lossless) plus server-side search (model/error/key), provider and status filters, "include test traffic", cursor pagination ("Load older"), CSV export, keyboard-navigable detail view with the upstream error body.
- **Analytics** — request/error volume and average latency charts over 24h / 7d / 30d (with accessible chart summaries), plus **Spend & blocked breakdown** (`GET /admin/stats/breakdown?hours=24&group_by=key|policy|model`).
- **Settings** — reorderable fallback chain, editable model pricing (USD per 1M tokens, cache read/write tokens priced at 0.1× / 1.25× input by default), response-cache controls, request-class routing (auxiliary/compaction → cheap model), **Model request map** (`/admin/model-map`), **Web search** (provider backend + **Expose as enterprise Web search** toggle syncing Claude Desktop's built-in Web Search connector and `/mcp/web-search` endpoint), **Experimental** (**Chat-based account sync** / `chat_sync_enabled`), and **Desktop setup config** (base64 bundle generator).
- **Enterprise** — org-wide managed MCP servers (HTTP/SSE/stdio + tool policies), local-MCP restrictions, skill/plugin controls, advanced Claude Code managed settings, Desktop profile extras, derived preview, the `/managed/settings` endpoint URL, the **Access explainer** (`POST /admin/access/explain`), and the **Desktop bootstrap server (3P)** card (credential kind, models, base URL, token rotation, **Bootstrap OIDC client ID/scopes**, minimal local bootstrap snippet, **Test as device**).
- Mobile-friendly: the sidebar collapses behind a menu toggle below 820px.

### Admin authentication

There are two distinct planes:

- **Browser dashboard** — a **local Relay account** signed in at `/login`
  (`relay_user_session`, HttpOnly cookie; the role must have `admin: true`).
  When external-IdP SSO is configured, the login screen also offers **Sign in
  with SSO** (`/admin/oidc/login` → `rc_session`, admin policy required).
- **API / automation** — the master key sent as a header (`x-api-key:
  $ROUTER_MASTER_KEY` or `Authorization: Bearer`) on `/v1/*` and `/admin/*`, plus
  managed config, `/desktop/bootstrap`, and bootstrap/CLI scripts. Admin-scope
  client keys and OIDC relying-party admin principals work too.

**The master key is not a browser login.** `GET`/`POST /admin/login` is disabled:
it returns `410` with
`{"error":{"message":"Dashboard login uses /login with a Relay account; master-key browser login is disabled"}}`
and creates no session or cookie. On a fresh install (zero users), open
`/register` (or the dashboard's **Set up the first administrator** button): the
first account is created as the administrator and bypasses invite, waitlist,
domain, and email-verification requirements. Afterwards `/register` follows the
registration policy. Then sign in at `/login?return_to=%2F`.

| Endpoint | Behavior |
| --- | --- |
| `GET`/`POST /admin/login` | `410 Gone` (message above). Creates no `rc_session`/`relay_user_session` cookie. |
| `GET /admin/auth-methods` | Public (no session needed): `{"oidc": <bool>, "setup_required": <bool>, "local": {"signed_in": <bool>, "admin": <bool>, "email": <string\|null>}}`. `setup_required` is `true` while there are zero local users; `oidc` is `true` only when external-IdP dashboard SSO is configured; `local` reflects the current `relay_user_session`. |
| `GET /admin/me` | Admin auth required. Returns `{ok, authenticated, version, masterKeyGenerated, principal}`. For a local admin session `principal` is `{email, principal: <local user id>, groups, policy: null}`; for an external-IdP SSO session it is `{email, principal, groups, policy}`; with only a master-key header `principal` is `null`. |
| `POST /admin/logout` | Revokes the `rc_session` dashboard session and any `relay_user_session`, and clears both cookies. |

The dashboard login screen shows **Sign in with Relay account**
(`/login?return_to=%2F`) and, when configured, **Sign in with SSO**. A signed-in
local account without the admin role sees an error explaining it lacks
administrator access, plus a **Sign out and use another account** button. For
symptoms (401s, redirect loops, missing cookies) see
[troubleshooting.md](./troubleshooting.md#dashboard-login).

### Admin API

All under `/admin`, protected by a local `relay_user_session` (admin role), an
external-IdP `rc_session` from dashboard SSO, the master key header, or an
admin-scope client key:

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/onboarding` | First-run readiness: `ready`, step list with `done`/`detail`/`target`, provider/catalog/key/exposure/delivery counts. |
| `GET /admin/logs?q=&status=&provider=&model=&before=&limit=&include_test=1` | Filtered, paginated logs (test pings excluded by default). |
| `GET /admin/logs/:id` | Full log row, including `error_body`. |
| `GET /admin/logs/export.csv` | CSV export honoring the same filters (up to 10k rows). |
| `GET /admin/logs/stream?after=<id>` | Live log SSE; `after` or `Last-Event-ID` resumes without gaps (backfills up to 500 missed rows, then streams), each `log` frame carries an `id`, and a `ready` frame advertises `retry: 3000`. |
| `POST /admin/providers/test` | Probe a saved (`{id}`) or unsaved (`{type,base_url,api_key}`) provider. |
| `GET /admin/providers/health?minutes=60` | Per-provider request count, success rate, avg latency. |
| `POST /admin/providers/reorder` | Persist provider priority (`{ids:[…]}`). |
| `POST /admin/models/visibility/bulk` | Show/hide all models for a provider or a slug list. |
| `GET /admin/stats/timeseries?hours=24` | Hourly request/error/latency/token/cost buckets. |
| `GET /admin/stats/breakdown?hours=24&group_by=key\|policy\|model` | Cost/token/request/error rows per key, policy, or model (hours 1–720) plus `blocked: {budget, policy}` totals for 402/403. |
| `GET /admin/model-map` / `POST /admin/model-map` | Read or replace the alias → catalog/upstream target map (`{map:{…}}` or a raw object). |
| `POST /admin/access/explain` | Explain model access for `key_id` or OIDC `email`/`groups` and `model`/`models`: identity, key status, matched policy/default-deny, per-model verdicts and reasons. |
| `GET /admin/keys` / `POST /admin/keys` | List keys with usage, or create one (`allowed_models`, `denied_models`, `expires_at`/`expires_in_days`, `budget_usd`/`budget_period`, `rpm`, `config_delivery`); secret returned once. |
| `PATCH /admin/keys/:id` | Partial update of any key field (validated; cache invalidated). |
| `POST /admin/keys/:id/rotate` | Replace the key's secret and return the new secret once; the old secret stops working immediately. |
| `DELETE /admin/keys/:id` | Revoke a key. |
| `POST /admin/cache/clear` | Clear the exact response cache. |
| `GET/POST /admin/providers/:id/keys` | List or add pooled upstream keys. |
| `DELETE /admin/providers/keys/:keyId` | Delete a pooled upstream key. |
| `POST /admin/desktop-config` | Generate a base64 Claude Desktop setup bundle (interactive/static/helper/OIDC; optional `create_key`; auto-includes bootstrap polling keys when a bootstrap config is saved). |
| `POST /admin/desktop-config/decode` | Validate/decode a base64 desktop setup bundle (`{base64}`). |
| `GET /admin/bootstrap-config` | Read Desktop 3P bootstrap config, `/desktop/bootstrap` endpoint, and minimal local bootstrap snippet. |
| `POST /admin/bootstrap-config` | Save bootstrap config (credential kind, models, base URL, token rotation; token returned once). |
| `POST /admin/bootstrap-config/test` | Test as device: optional `{token}`; runs the same token check + profile build as `GET /desktop/bootstrap` and returns `{ok, status, tokenAccepted, profileKeys, modelCount, credentialKind, baseUrl, warnings}`. |
| `GET /admin/backups` | List snapshots (`{backups, dir, retentionCount, restoreHint}`), newest first; no absolute paths. Returns `backups: []` on PostgreSQL. |
| `POST /admin/backups` | Create an online `VACUUM INTO` snapshot (optional `{label}`); integrity-checked and retention-pruned. On PostgreSQL returns an unsupported error with `pg_dump`/managed-backup/PITR guidance. |
| `DELETE /admin/backups/:name` | Delete one snapshot by file name (validated; `400` on traversal/invalid names, `404` if missing). |
| `GET /admin/enterprise-policy` | Read enterprise policy + derived Claude Code/Desktop managed settings + endpoint. |
| `POST /admin/enterprise-policy` | Validate & save enterprise policy (`{policy}` or raw object). |
| `DELETE /admin/enterprise-policy` | Reset enterprise policy to empty. |
| `GET/POST /admin/oidc-provider/config` | Read or partially update built-in OIDC Provider config (`enabled`, `issuer`, token/code/session TTLs). |
| `GET/POST /admin/registration-policy` | Read or partially update registration policy (`mode`, domain allow/block lists, default role/groups, waitlist toggles). |
| `GET /admin/users` · `POST /admin/users` | List or create local accounts (`email`, `password`, optional `username`, `display_name`, `role_id`, `group_ids`, `status`). |
| `GET/PATCH/DELETE /admin/users/:id` | Read, update (including password/role/groups/status), or delete a local account; last active admin protected (`409 last_admin`). |
| `GET/PUT/PATCH/DELETE /admin/users/:id/sync` | Read, save (`instructions`, `connectors`, `skills`; audit `oidc.user.sync_update`, no content), or reset the user's account sync profile; `404 not_found`, `400 invalid_*`. |
| `GET/POST /admin/roles` · `PATCH/DELETE /admin/roles/:id` | List/create/update/delete roles; system roles protected, slug immutable, role in use / exists conflicts. |
| `GET/POST /admin/groups` · `PATCH/DELETE /admin/groups/:id` | List/create/update/delete groups; `PATCH` replaces membership with `member_ids`. |
| `GET/POST /admin/invites` · `DELETE /admin/invites/:id` | List invites, create one (token returned once with `accept_url`), or revoke one. |
| `GET /admin/waitlist?status=` · `PATCH/DELETE /admin/waitlist/:id` | List waitlist entries; approve (issues an invite) or reject; delete pending entries. |
| `GET/POST /admin/oidc-clients` · `GET/PATCH/DELETE /admin/oidc-clients/:id` | List/create/read/update/delete OIDC clients (secret returned once at create; `confidential` immutable via PATCH). |
| `POST /admin/oidc-clients/:id/rotate-secret` | Issue a new client secret (returned once) and mark the client confidential. |

All admin data lives behind `/admin/*` and requires a local `relay_user_session` cookie for an active admin-role local user (this is the browser dashboard login), an external-IdP dashboard-SSO session cookie (`rc_session`, 7 days, only when relying-party SSO is configured), the master key header, or an admin-scope/OIDC-admin credential. The master key is API/bootstrap/header-only; `/admin/login` returns `410` and never issues a session.

## Docker

Generate the keys once and reuse them; `ROUTER_MASTER_KEY` must stay stable across restarts (otherwise clients/Claude Desktop configured with the old key get 401s):

Prebuilt multi-arch image (no clone or local build):

```bash
docker run -d --name relay-router -p 4000:4000 \
  -v relay-data:/data \
  -e ROUTER_MASTER_KEY="$ROUTER_MASTER_KEY" \
  ghcr.io/arnost55/relay-router:latest
```

To build from source instead:

```bash
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)   # optional, enables encryption at rest
docker build -t relay .
docker run -p 4000:4000 \
  -e ROUTER_MASTER_KEY="$ROUTER_MASTER_KEY" \
  -e ROUTER_ENCRYPTION_KEY="$ROUTER_ENCRYPTION_KEY" \
  -e COMMANDCODE_API_KEY=sk-… \
  -v relay-data:/data \
  relay
```

The image exposes port `4000`, persists SQLite under `/data`, and includes a `/readyz` healthcheck that honors `PORT` (the probe verifies the database is readable and writable, not just that the process is up). A `docker-compose.yml` is included (`ROUTER_MASTER_KEY=… docker compose up --build`); compose requires `ROUTER_MASTER_KEY` and fails fast if it is unset instead of starting with a temporary key. Compose passes through the documented environment variables (reading values from your shell or a `.env` file next to `docker-compose.yml`), gives the container a 20 s stop grace period for graceful shutdown, and hardens the runtime: read-only root filesystem, `tmpfs: /tmp`, `no-new-privileges`, `cap_drop: ALL`, and JSON-file log rotation (`max-size 10m`, `max-file 3`). Mount the named volume at `/data` (the only writable path besides `/tmp`) or `/readyz` will return `503`.

### PostgreSQL Compose

`docker-compose.postgres.yml` runs PostgreSQL 16 (Alpine) plus Relay:

```bash
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)
docker compose -f docker-compose.postgres.yml up --build
```

- `postgres` service: `POSTGRES_USER`/`POSTGRES_PASSWORD`/`POSTGRES_DB` (defaults
  `relay` / **required** / `relay`), named volume `relay-pgdata` at
  `/var/lib/postgresql/data`, `pg_isready` health check, `no-new-privileges`,
  log rotation.
- `relay` service: `depends_on: postgres: service_healthy`, receives
  `DATABASE_URL` built from the `POSTGRES_*` values (override by setting
  `DATABASE_URL` directly if needed) and the documented tuning variables,
  including `PG_BRIDGE_TIMEOUT_MS`, keeps the hardened runtime (read-only root,
  `cap_drop: ALL`, `no-new-privileges`), and mounts tmpfs `/tmp` and `/data`
  (no database on disk; `/data` only satisfies startup's `DATA_DIR` creation).
  Its health check polls `/readyz` (PostgreSQL `BEGIN`/`ROLLBACK` probe).

See [postgres.md](./postgres.md) for the full PostgreSQL guide, backups with
`pg_dump`, and caveats.

CI builds the image and smoke-tests a container under those same restrictions — it polls `/readyz` until ready, then `docker stop`s it and asserts exit code `0` (graceful shutdown).

> **On image size:** the runtime is the official `oven/bun` slim image (~90 MB). Bun’s binary is large, so a ~40 MB image is not realistic with a Bun runtime; if you need the smallest possible footprint, swap the runtime stage to `oven/bun:1-distroless`. The app itself adds only `hono` and a few KB of source.

## Backups and readiness

Relay can take consistent **online** SQLite snapshots while it keeps serving
traffic, and its readiness probe verifies the database is writable.

### Snapshots

```bash
# via the admin API
curl -X POST http://localhost:4000/admin/backups \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"label":"before-upgrade"}'
curl http://localhost:4000/admin/backups -H "x-api-key: $ROUTER_MASTER_KEY"
curl -X DELETE http://localhost:4000/admin/backups/<file> -H "x-api-key: $ROUTER_MASTER_KEY"

# via the CLI (same snapshot logic; safe while the server runs)
bun run scripts/backup.ts --label before-upgrade
bun run scripts/backup.ts --list
```

`scripts/backup.ts` prints JSON (`{ ok, backup }` or `{ ok, backups }`), exits
non-zero on failure, and supports `--label <text>`, `--list`, and `--help`.
Both paths call `src/backup.ts`:

- `VACUUM INTO` writes a compacted, transactionally consistent copy to a temp
  file under `DATA_DIR/backups`, which is verified with
  `PRAGMA integrity_check` before being renamed into place (a partial file is
  never listed). Snapshot files are named `relay-<timestamp>-<rand>.sqlite`
  with restricted permissions; metadata returned by the API never exposes
  absolute paths.
- **Retention:** the newest `BACKUP_RETENTION_COUNT` snapshots are kept after
  each create (default `7`; `0` disables automatic pruning). Delete old
  snapshots explicitly with `DELETE /admin/backups/:name` or your own tooling.
- Note: like the rest of the bun:sqlite calls in this codebase, backups are
  synchronous — for a very large database prefer a quiet window or run
  `scripts/backup.ts` with the server stopped.
- **Restore is manual** (the API never swaps the live database): stop Relay,
  keep a copy of the current `router.db` (+ `-wal`/`-shm`), copy
  `DATA_DIR/backups/<file>` over `DATA_DIR/router.db`, remove
  `router.db-wal` and `router.db-shm`, then start Relay and confirm
  `GET /readyz` is `200`. The API returns this hint as `restoreHint`.

### Readiness

`GET /readyz` returns `200` only when the database answers `SELECT 1` **and**
a non-destructive write probe succeeds (`BEGIN IMMEDIATE` + `ROLLBACK` with a
fast-fail busy timeout, plus a write-access check on `DATA_DIR`); otherwise it
returns `503` with `checks: {database, writable}` and an `error`. Docker's
`HEALTHCHECK` (image and compose) and the CI smoke test poll `/readyz`.

### PostgreSQL mode

When `DATABASE_URL` is set, online SQLite backups are unavailable:

- `GET /admin/backups` returns `backups: []`.
- `POST /admin/backups` (and `bun run scripts/backup.ts`) fails with
  `online SQLite backups are not available in PostgreSQL mode; use pg_dump or
  your database service's managed backup/PITR` (HTTP `501` through the admin
  API). `DELETE /admin/backups/:name` returns `404`.
- Use `pg_dump`/`pg_restore` (or plain `pg_dump`/`psql`), managed backups, or
  PITR. Stop or drain writers before a restore and confirm `/readyz` returns
  `200` afterward.
- `/readyz` probes `SELECT 1` and a writable transaction (`BEGIN` +
  `ROLLBACK`) without a `DATA_DIR` check (there is no local database file;
  startup still creates `DATA_DIR`).
- Periodic maintenance skips `PRAGMA wal_checkpoint(PASSIVE)` /
  `PRAGMA optimize`; graceful shutdown skips `PRAGMA wal_checkpoint(TRUNCATE)`.
- Each Relay process uses one PostgreSQL connection (`max: 1`) behind the
  synchronous worker bridge. Persistent data is shared across processes that
  point at the same database, but in-process caches and state (catalog,
  settings/pricing/key resolver/spend caches, response cache, breakers,
  provider cooldowns, OIDC signing-key cache, in-process rate-limit buckets) remain per instance. `REDIS_URL`/`VALKEY_URL`
  still share only the model catalog and per-key rate-limit counters.
- Schema, idempotent column migrations, and indexes are applied automatically
  at startup. There is no built-in SQLite → PostgreSQL data import.
- Full guide, including the worker bridge, SQL translation, performance notes,
  and gated integration test: [postgres.md](./postgres.md).

## Project layout

```
src/
  index.ts          Bun.serve + Hono wiring, health/ready/metrics, shutdown
  config.ts         env + generated master key
  db.ts             datastore facade: SQLite schema/migrations or PostgreSQL bridge
  sql-dialect.ts    SQLite→PostgreSQL SQL translation + PostgreSQL schema DDL
  pg-sync-bridge.ts synchronous worker bridge (SharedArrayBuffer + Atomics) to Bun.SQL
  pg-worker.ts      Bun.SQL worker with a single PostgreSQL connection
  store.ts          providers, settings, logs, stats, timeseries
  keys.ts           client keys, scopes, budgets
  auth.ts           /v1 key auth + dashboard/local-user admin session
  provider-keys.ts  per-provider key pools + rotation/cooldown
  secrets.ts        AES-256-GCM encryption for provider keys and stored secrets
  oidc-provider.ts  built-in OIDC Provider core (keys, JWTs, sessions, grants)
  oidc-provider-db.ts   provider schema, config, users/groups/roles/clients/invites/waitlist
  oidc-provider-crypto.ts  base64url, Argon2id passwords, ES256 JWT sign/verify
  oidc-provider-2fa.ts     TOTP (RFC 6238) verification, base32, recovery codes, challenge constants
  oidc-provider-pages.ts   login/2FA/forgot/reset/register/consent/account/error pages
  smtp.ts           dependency-free SMTP client for password-reset email
  breaker.ts        per-provider circuit breakers
  concurrency.ts    global in-flight semaphore
  state.ts          optional Valkey/Redis shared state
  middleware.ts     security headers, CORS, login throttle
  catalog.ts        live discovery, slug normalization, 60s cache
  tokens.ts         token estimates
  pricing.ts        model price table + cost computation (incl. cache read/write token rates)
  cache.ts          exact-match response cache
  routing.ts        request-class routing
  metrics.ts        Prometheus counters + histograms
  backup.ts         online SQLite snapshots (VACUUM INTO), retention, DB writability probe
  model-map.ts      admin-defined alias → model request map
  onboarding.ts     first-run readiness computation
  translate.ts      Anthropic ⇄ OpenAI request/response translation
  server-tools.ts   gateway-side web_search execution + search providers
  desktop-config.ts base64 Claude Desktop setup bundles (encode/decode/merge)
  desktop-bootstrap.ts Desktop 3P bootstrap config storage/validation/token
  enterprise-policy.ts central MCP/skills/plugins/Claude Code policy + derivation
  web-search-mcp.ts   web-search MCP server constants + enterprise-policy sync
  routes/managed.ts   /managed/settings + /managed/desktop-profile + /desktop/bootstrap
  routes/mcp.ts       /mcp/web-search MCP endpoint (web_search tool) + built-in Web Search custom-provider endpoint + /mcp/memory MCP endpoint (relay-memory)
  stream.ts         OpenAI SSE → Anthropic SSE + usage-aware passthrough
  core.ts           routing, dispatch, fallback, budgets, cache, logging
  routes/v1.ts      /v1/models, /v1/messages, count_tokens
  routes/openai.ts  /v1/chat/completions (OpenAI ingress)
  openai-translate.ts  OpenAI ⇄ Anthropic helpers
  routes/oauth.ts   device flow + shared token/refresh/revoke (provider grants), /device page
  routes/oidc-provider.ts   discovery, JWKS, authorize/consent, login/logout/account, register/waitlist, userinfo
  routes/admin-oidc.ts      /admin/users|groups|roles|invites|waitlist|oidc-clients|registration-policy|oidc-provider/config
  routes/admin.ts   dashboard JSON API + live log SSE + keys + bootstrap config
  routes/admin-access.ts    /admin/model-map + /admin/access/explain
  routes/admin-insights.ts  /admin/onboarding + /admin/stats/breakdown
  routes/admin-ops.ts       /admin/backups
  routes/dashboard.ts  serves the UI at /
  dashboard.html    dark monochrome dashboard
```

## Web search (server tool)

Relay supports Anthropic `web_search` / `web_search_*` server tools in `/v1/messages` requests.

- **Native Anthropic upstreams** (`provider.type: "anthropic"`, or a `commandcode` provider whose upstream model resolves to a Claude model): the tool is forwarded upstream and executed by the provider. The `WEB_SEARCH_*` settings below do **not** apply.
- **OpenAI-compatible upstreams**: Relay executes the search itself, then continues the model loop with `server_tool_use` + `web_search_tool_result` blocks (streaming and non-streaming). Results are not cached in the response cache; retries/fallbacks stop once a search has run.

### Setup

**Dashboard (preferred): Settings → Pricing & cache → Web search.** Pick the provider, fill the URL/keys, set max uses and cache TTL, and press **Save web search**. Changes apply immediately (no restart). Secrets are stored encrypted at rest (when `ROUTER_ENCRYPTION_KEY` is set) and never returned by the API — only `hasApiKey` / `hasBraveApiKey` / `hasTavilyApiKey` booleans are exposed; leaving a secret field blank keeps the existing value. Toggling **Expose as enterprise Web search** reveals the Relay endpoint and registers/removes Claude Desktop's built-in **Web search** connector (plus the derived managed HTTP MCP entry for Claude Code) in enterprise policy; see [Web search endpoint and enterprise connector](#web-search-endpoint-and-enterprise-connector).

**Admin API:** `POST /admin/settings` with `web_search_config` (partial object; fields: `provider`, `endpoint`, `apiKey`, `searxngUrl`, `braveApiKey`, `tavilyApiKey`, `maxUses`, `cacheTtlMs`, `builtinEndpoint`, `builtinFallbackEndpoint`, `mcpEnabled`). `GET /admin/settings` returns the current `web_search` view (no secret values) plus `mcpServerName`, `enterpriseConnectorName` and `mcpServerUrl`; setting `mcpEnabled` to a boolean syncs the managed Web Search connector.

**Environment variables** remain supported as fallback: a stored setting wins when present, otherwise the env var is used. Dashboard/API changes apply immediately, no restart needed.

| Mode | Settings / env | Notes |
| --- | --- | --- |
| Default (keyless) | Provider `auto` (default) | Uses DuckDuckGo HTML, with Lite fallback. No API key. |
| Self-hosted SearXNG | Provider `searxng` (or `auto`) + `SEARXNG_URL=https://searxng.example.com` | Relay calls `GET <SEARXNG_URL>/search?q=...&format=json&categories=general`. `WEB_SEARCH_SEARXNG_URL` is also accepted. |
| Brave Search | Provider `brave` (or `auto`) + `BRAVE_SEARCH_API_KEY=...` | Calls Brave web search API. |
| Tavily | Provider `tavily` (or `auto`) + `TAVILY_API_KEY=...` | Calls Tavily search API. |
| Custom endpoint | Provider `custom` (or `auto`) + `WEB_SEARCH_ENDPOINT=https://...` | See contract below. Optional `WEB_SEARCH_API_KEY` is sent as `Authorization: Bearer <key>`. |
| Disabled | Provider `none` | Requests return a `web_search_tool_result_error` (`unavailable`). |

`auto` precedence: `custom` (`WEB_SEARCH_ENDPOINT` set) > `searxng` (`SEARXNG_URL` set) > `brave` > `tavily` > `builtin`.

Tuning (also in the card and in `web_search_config`):

- `maxUses` / `WEB_SEARCH_MAX_USES` (default `5`, max `20`) — default per-request tool-call limit when the Anthropic tool omits `max_uses`.
- `cacheTtlMs` / `WEB_SEARCH_CACHE_TTL_MS` (default `300000`) — caches successful search results; set `0` to disable. Provider errors are not cached.
- `builtinEndpoint` / `builtinFallbackEndpoint` (or `WEB_SEARCH_BUILTIN_ENDPOINT` / `WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT`) — override the built-in DuckDuckGo endpoints (self-hosting/testing).

### Custom endpoint contract

When `WEB_SEARCH_PROVIDER=custom` (or `auto` selects it), Relay POSTs:

```json
{ "query": "latest bun release", "max_results": 5 }
```

Headers: `content-type: application/json`, plus `Authorization: Bearer <WEB_SEARCH_API_KEY>` when configured.

The endpoint must return JSON in one of these shapes:

- `[{ "title": "...", "url": "https://...", "snippet": "...", "page_age": "..." }, ...]`
- `{ "results": [ ...same items... ] }`
- `{ "web": { "results": [ ...same items... ] } }`

Accepted field aliases: `title`/`name`, `url`/`link`/`href`, `snippet`/`description`/`content`/`text`, `page_age`/`age`/`published`/`date`/`published_date`. Invalid/empty URLs are dropped; results are deduped by URL.

### Behavior and limits

- Domain filters: Anthropic tool `allowed_domains` / `blocked_domains` are enforced by Relay (blocked wins).
- Query validation: empty queries return `invalid_input`; queries longer than 2000 chars return `query_too_long`.
- Provider failures/rate limits surface as `web_search_tool_result_error` codes (`unavailable`, `too_many_requests`, `max_uses_exceeded`).
- Search requests time out after 15 seconds. Outbound search fetches do not follow redirects.

### Web search endpoint and enterprise connector

When web search is enabled, Relay hosts one tokenized endpoint at `POST <origin>/mcp/web-search` / `<origin>/mcp/web-search/<token>` that speaks two protocols:

- **MCP Streamable HTTP** (JSON-RPC): one `web_search` tool (`query`, optional `allowed_domains` / `blocked_domains`), backed by the configured search provider and domain filtering. Implements `initialize`, `notifications/initialized` (HTTP 202), `ping`, `tools/list`, `tools/call`; GET/DELETE return `405` (no SSE stream or server-initiated requests). Tool errors return MCP results with `isError: true`; unknown tools/methods return JSON-RPC errors.
- **Claude Desktop built-in Web Search custom provider:** a JSON body `{"q":"<query>"}` (no `jsonrpc`) returns `{"results":[{"title","url","snippet"}]}` from the configured provider, max 10 results, snippets truncated to 600 characters. Errors return non-2xx JSON (`400` invalid/too long, `429` rate limit, `502` unavailable). This is what Claude Desktop's native `server: "websearch"`, `provider: "custom"` connector calls.

Authentication uses any active Relay credential via `x-api-key` or `Authorization: Bearer`, or the auto-generated managed-instance token embedded in the URL path `<origin>/mcp/web-search/<token>` (`401` + `WWW-Authenticate: Bearer` otherwise); calls are rate-limited per credential. Managed URL-token requests default to 120 requests/minute per token (`WEB_SEARCH_MCP_RPM` overrides); the token is redacted from OTel `url.path` spans.

Enabling **Expose as enterprise Web search** in the Web search card (or `web_search_config.mcpEnabled: true`) upserts a built-in Web Search connector named `Web search` in enterprise policy (`{"name":"Web search","server":"websearch","provider":"custom","customUrl":"<origin>/mcp/web-search/<token>","toolPolicy":{"web_search":"allow"},"defaultState":"on"}`), delivered through `/managed/settings`, `/managed/desktop-profile`, and `/desktop/bootstrap` to managed users. Claude Desktop receives the native built-in Web Search connector (not a generic custom MCP server); Claude Code receives the derived managed HTTP MCP entry from the same policy item. The token is generated and stored encrypted automatically; no manual API key or `Authorization` header is needed. Startup migration converts legacy `relay-web-search` MCP entries to this built-in connector, preserves non-credential headers/tool settings/timeout/state, and strips stored `Authorization`/`x-api-key` headers. Disabling removes the managed connector. Delivery caveats for Claude Desktop: a locally configured Desktop profile (interactive/static gateway settings) does **not** poll enterprise policy; it must either include `bootstrapUrl` pointing at `/desktop/bootstrap` (configure **Enterprise → Desktop bootstrap server (3P)** and apply the minimal local config) or be re-applied from a freshly generated Desktop setup bundle after policy changes. Managed connector URLs must be **HTTPS** (Claude Code refuses plain HTTP, including localhost), so set `PUBLIC_URL` to the HTTPS origin. Enabling requires a provider other than `none`; the URL must satisfy enterprise-policy URL rules (HTTPS, or HTTP only for loopback hosts — but managed clients require HTTPS).

## Notes

- Token counts from `count_tokens` are exact when proxied to an Anthropic-native upstream; for OpenAI-compatible providers they fall back to an estimate (~4 chars/token plus per-message overhead).
- **Documents/PDFs:** on the OpenAI path, text-source documents become text parts and base64 PDFs become OpenAI `file` parts. Providers that don’t support file inputs will return a visible 400 rather than silently dropping the document. Anthropic-native upstreams receive documents untouched.
- **Extended thinking:** reasoning content from open-weight reasoning models (`reasoning_content`) is surfaced as Anthropic `thinking` blocks/`thinking_delta`. On the request side, `thinking` is mapped to `reasoning_effort` only for known reasoning model families; other OpenAI providers get no reasoning hint.
- **Server-side tools** — native Anthropic upstreams forward `web_search`, `safeguards` (unknown keys included), `safeguard_results`, tool IDs, and `anthropic-*` headers unchanged. For OpenAI-compatible upstreams, Relay executes `web_search` itself using the configured backend — by default the keyless **builtin** DuckDuckGo HTML provider (with Lite fallback), or `searxng`, `brave`, `tavily`, or a custom endpoint — with domain allow/block filters, `max_uses`, and `usage.server_tool_use`, returning `server_tool_use` + `web_search_tool_result` blocks in both JSON and streaming; `WEB_SEARCH_PROVIDER=none` or a failed backend returns `web_search_tool_result_error`. If a client tool already uses the same name as the synthetic server function (for example a client tool named `web_search`), the server function is exposed to the upstream as `__relay_web_search` (with `_2`, `_3`, … suffixes if still taken) while client tool names stay unchanged; `tool_choice` targeting a duplicated name refers to the client tool. Server-tool responses bypass the response cache, stop retrying/falling back once a search has run (to avoid duplicate side-effectful searches), keep the seeded input-token estimate when upstreams omit `usage`, and cancel in-flight searches when the client disconnects. Replayed assistant history containing `server_tool_use` / `web_search_tool_result` blocks is folded into readable assistant text (server blocks are not replayed as OpenAI `tool_calls`). Other server tools (e.g. `web_fetch`) remain native/remote-MCP only.
- **Safety rails:** rate limiting uses a key's own `rpm` when set and falls back to the global `RATE_LIMIT_RPM`, returning `429 rate_limit_error` with `Retry-After`; upstream fetches time out (`UPSTREAM_TIMEOUT_MS`) and abort when the client disconnects; streams abort after `STREAM_IDLE_TIMEOUT_MS` of upstream silence and are capped at `MAX_SSE_BUFFER_BYTES` of residual buffer; request bodies are capped at `MAX_BODY_BYTES` and message counts at `MAX_MESSAGES`. Logs are pruned shortly after boot and every 6h by `LOG_RETENTION_DAYS` / `LOG_MAX_ROWS` in chunks that also subtract the deleted rows from the `log_rollups` / `key_usage_rollups` tables (rollups stay consistent without a full rebuild; `rebuildRollups()` is only for upgrades/repair). The audit table is capped by `AUDIT_MAX_ROWS` in chunks too.
- **Stream termination is a contract:** an upstream stream must end with `message_stop` (Anthropic passthrough) or `finish_reason`/`[DONE]` (translated OpenAI). A clean EOF without a terminal marker, an idle timeout, or an over-cap buffer is reported as an SSE `error` event (`upstream stream ended unexpectedly` / `idle timeout` / `SSE buffer exceeded maximum size of N bytes`) with no synthetic `message_stop`, the request is logged `ok = 0`, and `relay_stream_errors_total` is incremented. Because headers are already sent, the HTTP status stays `200` — clients must treat the SSE `error` event as a failure. All SSE paths (Anthropic passthrough, OpenAI translation, server-tools, OpenAI ingress) enforce the buffer cap and backpressure.
- **Outbound fetches never follow redirects:** provider discovery (`/models`, Ollama `/api/tags`), inference dispatch, `count_tokens`, OIDC discovery/JWKS/token, and the dashboard OIDC exchange use `redirect: "manual"`. A `3xx` is an error (e.g. `HTTP 302 redirect from <url> is not allowed`, `upstream returned redirect HTTP 302; redirects are not followed`), so credentials are never forwarded to a redirect target. OIDC authorization/token/userinfo endpoints must be HTTPS (loopback HTTP allowed for dev/test IdPs).
- **Cost is estimated**, not billed: `input_tokens`/`output_tokens` are priced with explicit overrides (Settings) or approximate built-in family defaults. Cache tokens are priced additively — `cache_read_input_tokens` at **0.1×** and `cache_creation_input_tokens` at **1.25×** the input rate by default, overridable per model with `cacheReadUsdPerMtok` / `cacheWriteUsdPerMtok` (`cache_read_usd_per_mtok` / `cache_write_usd_per_mtok` also accepted). Treat the dollar figures as guidance and set your real prices in Settings.
- **Budgets are durable:** spend is recorded in a `key_spend_ledger` table (UTC buckets `total`, `daily:YYYY-MM-DD`, `monthly:YYYY-MM`) inside the same transaction as the request log insert, and `checkBudget` reads the ledger rather than summing `logs`. Pruning or clearing logs therefore no longer resets recorded spend, and cache-token costs are included at insert time. Existing logs are backfilled into the ledger once on upgrade (marker-guarded, idempotent). Over-budget requests return `402 billing_error` with the spent/budget amounts.
- **Response cache** is off by default (`RESPONSE_CACHE_TTL_MS=0`), applies only to non-streaming requests, is scoped per client key so tenants never share entries, and is bypassed for requests that include server-side `web_search` tools (they have side effects). Streaming responses are not cached.
- **Request-class routing** reads `x-claude-code-request-class` (or `x-request-class`). If a class is mapped in Settings but the target model is hidden or outside the key's allow-list, the request falls back to the originally requested model rather than bypassing policy.
- **Prometheus metrics** are in-process counters/gauge snapshots since startup (they reset on restart): `relay_client_requests_total{model,status}` (one per client request) vs `relay_upstream_attempts_total{provider,model,status}` (every retry and fallback attempt), `relay_inflight_requests`, `relay_concurrency_rejected_total`, `relay_stream_errors_total{kind}`, `relay_stream_bytes_total{direction}`, `relay_request_duration_seconds` (histogram with `model` and `stream` labels), `relay_cache_entries`, `relay_cache_bytes`, and `relay_circuit_breaker_state` / `relay_circuit_breaker_failures`. Scrape `/metrics` from your monitoring system and set `METRICS_TOKEN` to require auth.
- **Multi-instance:** with `REDIS_URL`/`VALKEY_URL` set, the model catalog and per-key RPM counters are shared across replicas. With SQLite, everything else — logs, budgets/spend, client/provider key tables, response cache, circuit breakers and concurrency slots — is per-instance on the local file; run a single writer or point replicas at a shared database volume, and expect spend/quota accounting to be per-replica. With PostgreSQL (`DATABASE_URL`) persistent tables (providers, keys, logs, spend ledger, local accounts, OIDC provider state, device-flow state, sessions) are shared, but in-process caches and state remain per instance (catalog/settings/pricing/key resolver/spend caches, response cache, breakers, provider cooldowns, OIDC signing-key cache, in-process rate-limit buckets), so key changes can take up to 30 s to propagate to other replicas and quotas are cached briefly per process. Each Relay process holds one PostgreSQL connection (`max: 1`) through the synchronous bridge; see [postgres.md](./postgres.md).
- **Resilience semantics:** retries apply only before a stream starts (429/5xx/network), with full-jitter backoff; a provider that keeps failing trips its breaker after the threshold, and a half-open probe is allowed after the cooldown. Client aborts (499) are never retried or counted against the breaker.
- **Key pools:** pooled keys are used for both upstream requests and `/models` discovery; a 401/403/429 quarantines that key for 60s. Provider health/cooldown state is in-process, so a restart clears cooldowns.
- **Upstream vs. router auth errors:** the router's own key failure says `invalid x-api-key`. When an *upstream provider* rejects its key (HTTP 401), the router now returns a `502` `authentication_error` naming that provider (trying other fallbacks first) instead of forwarding the provider's `Invalid 'Authorization' header or token.` body, so it isn't confused with your `ROUTER_MASTER_KEY`.
- **Provider `Test connection`** sends a minimal authenticated request (with a bogus model), because some providers — Command Code included — serve `/models` publicly. A bad key now shows as `API key rejected (HTTP 401)` instead of a false OK.
- **Command Code key:** create a Provider API key in Studio → API keys (`https://commandcode.ai/settings/keys`). A CLI login/session token (`user…`) will 401 on `/messages` and `/chat/completions`. `COMMANDCODE_API_KEY` only seeds the default `Command Code` provider when it has no stored key; a credential saved in the dashboard always wins on restart, so startup can never replace it with a stale env value.
- **Encryption at rest:** set `ROUTER_ENCRYPTION_KEY` (`openssl rand -hex 32`) to encrypt provider keys, settings-backed secrets (bootstrap static key, bootstrap token, `OIDC_CLIENT_SECRET`), and the built-in OIDC Provider signing key's private JWK (`oidc_provider_keys.private_jwk_encrypted`) with AES-256-GCM. Existing plaintext keys keep working and are encrypted on next edit; rotating the key makes old ciphertext unreadable, so update those credentials after a rotation. For the OIDC Provider signing key, an undecryptable private JWK causes a new signing key to be generated (old public keys stay in JWKS so previously issued tokens still verify). Startup (`store.warnAboutSecretEncryption`) reports plaintext provider credentials and settings secrets by **count and setting name only** — it never logs secret values — and warns when stored ciphertext cannot be decrypted because the key is missing.
- **Performance and caches:** settings, provider list, pricing, and request-class maps are cached in-process (set them via the dashboard/API so the cache invalidates). Client-key resolution is cached by secret prefix for 30 s and invalidated locally on every key create/update/revoke/rotate; budget spend is cached for 5 s and updated incrementally as requests are logged. Response-cache entries are capped by count and bytes, metrics cardinality is capped, and SQLite uses a bounded page cache with selective indexes only. Rollups (`log_rollups`, `key_usage_rollups`) are maintained incrementally by inserts and pruning, so stats/timeseries queries stay cheap.
- **Graceful shutdown:** `SIGTERM`/`SIGINT` stop accepting connections, drain in-flight requests, checkpoint the SQLite WAL (skipped on PostgreSQL), close the database/bridge, then exit (10s force cap). Bun is PID 1 under Docker, so this works with `docker stop`.
- Provider API keys are stored in the local SQLite database (or PostgreSQL when `DATABASE_URL` is set). Treat `data/` / database dumps as sensitive and mount a private volume in Docker. Client API keys are stored only as SHA-256 hashes plus a prefix.
- **Built-in OIDC Provider storage and secrets:** local accounts (Argon2id password hashes, encrypted TOTP secrets), roles, groups, invites (token hashes), waitlist, OIDC clients (secret hashes), authorization requests/codes, refresh-token families, local sessions (token hashes), ES256 signing keys, password-reset tokens (hashes), recovery codes (hashes), and 2FA login challenges (token hashes) are stored in the same database (`roles`, `users`, `groups`, `user_groups`, `invites`, `waitlist_entries`, `oidc_clients`, `oidc_authorization_requests`, `oidc_authorization_codes`, `oidc_refresh_tokens`, `user_sessions`, `oidc_provider_keys`, `password_reset_tokens`, `user_recovery_codes`, `two_factor_challenges`). Provider config and registration policy are in `settings`. There is no email verification (`email_verified` is always `false`); password-reset email is the only mail Relay sends, and invite/waitlist/reset tokens are shown once. See [oidc-provider.md](./oidc-provider.md).
- Streaming fallback applies only to the initial upstream response (429/5xx before the stream starts); once bytes are flowing a stream cannot be retried mid-flight.

## Tests

```bash
bun test --parallel=1   # unit + integration (mock upstream), no network required
bun run typecheck       # tsc --noEmit; tsconfig includes only src/**/*.ts
bunx tsc --noEmit -p tsconfig.tests.json   # backup/perf tests + scripts
```

Tests run with `--parallel=1` because the suites share one SQLite database
(see `package.json` `test` script and CI). `bun run typecheck` covers
`src/**/*.ts` only (see `tsconfig.json` `include`); it does not typecheck
`test/` or `scripts/` — `tsconfig.tests.json` covers the backup/perf suites and
scripts.

Tests use `bunfig.toml` to preload `test/setup.ts`, which isolates each run to a temp `DATA_DIR` and forces test credentials, so they never touch your real `data/` or `.env`. CI (`.github/workflows/ci.yml`) runs typecheck, the tests/scripts typecheck, `bun test --parallel=1`, a Docker image build, and a container smoke test that waits for `/readyz` and verifies a graceful `docker stop` (exit code 0) under the hardened runtime flags.

Password reset and 2FA are covered by `test/password-reset-2fa.test.ts`: TOTP/recovery helpers, SMTP transport against a **fake in-process SMTP server** (AUTH PLAIN/LOGIN, header-injection rejection, unconfigured behavior), the full forgot → email → single-use reset flow (including audit rows never containing the token), generic responses for unknown/disabled accounts, expired/invalid tokens, rate limits, admin password change clearing reset tokens, encrypted-secret enrollment, login replay/attempt lockout, recovery-code consumption, password-gated disable/regenerate, and admin 2FA reset. These tests do not contact a real SMTP provider.

**PostgreSQL tests are gated.** `test/postgres-dialect.test.ts` covers the SQL
translator and schema DDL without a database, and `test/pg-sync-bridge.test.ts`
exercises the worker/bridge against `Bun.SQL`'s in-memory SQLite adapter. The
live PostgreSQL integration test in that file is skipped by default and not
run in CI; enable it explicitly against a disposable database:

```bash
TEST_DATABASE_URL='postgres://relay:relay@localhost:5432/relay_test' \
  bun test test/pg-sync-bridge.test.ts
```

### Load test

`scripts/load-test.ts` sends concurrent non-streaming `POST /v1/messages` requests and prints throughput, latency percentiles (p50/p95/p99), and error summaries:

```bash
bun scripts/load-test.ts --key="$ROUTER_MASTER_KEY" --model=glm-4.6
```

Flags (each also has an env fallback): `--base-url` (`BASE_URL`, default `http://127.0.0.1:4000`), `--key` (`ROUTER_MASTER_KEY`), `--model` (`MODEL`, default `claude-3-5-haiku-20241022`), `--concurrency` (`CONCURRENCY`, default `20`, max `500`), `--duration` (`DURATION_MS`, default `10000`). `--flag=value` and `--flag value` both work.

The default model is only a placeholder: a fresh install seeded from `COMMANDCODE_API_KEY` exposes whatever catalog its provider returns, so an unknown model returns `404` and the script exits non-zero. List slugs with `GET /v1/models` and pass `--model=<slug>`; the script prints a hint when it sees 404s.
