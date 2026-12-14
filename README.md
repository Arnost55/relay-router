# Relay — LLM Router & Gateway

A lightweight LLM router and gateway built with **Bun + TypeScript + Hono**. It speaks the **Anthropic Messages wire format**, so Claude Desktop (and any Anthropic-compatible client) can point at it directly, while it fans out to Command Code, OpenRouter, Groq, local Ollama, or any OpenAI-compatible upstream.

It ships with a **dark monochrome dashboard** at `/` (Space Grotesk + Geist, inline Lucide-style icons, vanilla JS — no frameworks, no build step).

```
Claude Desktop ──▶ /v1/messages ──▶ resolve slug ──┬─▶ claude-*       → Anthropic /messages (SSE passthrough)
                                                   ├─▶ glm/kimi/qwen… → OpenAI /chat/completions (translated to Anthropic SSE)
                                                   └─▶ 429/5xx        → fallback chain
```

## Features

- **Anthropic-compatible API** — `/v1/models`, `/v1/messages`, `/v1/messages/count_tokens`.
- **Wire fidelity** — forwards `anthropic-*` request headers (`anthropic-beta`, `anthropic-version`) verbatim to native upstreams, returns upstream error bodies unchanged, preserves thinking blocks, and reports cache/usage fields.
- **Client keys & scopes** — create hashed per-client keys with model allow-lists, expiry, and revoke; inference/admin scopes; logs are attributed per key.
- **Encryption at rest** — provider API keys are encrypted with AES-256-GCM when `ROUTER_ENCRYPTION_KEY` is set; only masked hints leave the server.
- **Safety rails** — per-key rate limiting, upstream timeouts with client-abort propagation, payload caps, log retention, `/readyz`, and graceful SIGTERM shutdown.
- **Cost & budgets** — per-request cost estimates from an editable price table, per-key budgets (daily/monthly/total) that return `402 billing_error` at the cap.
- **Response cache** — optional exact-match cache for non-streaming requests, tenant-scoped by key, with TTL and manual clear.
- **Request-class routing** — route `x-claude-code-request-class: auxiliary` / `compaction` traffic to a cheaper configured model, respecting key allow-lists.
- **Prometheus metrics** — `/metrics` exposes request/error/cache/fallback/token/cost counters plus per-model, per-provider, and per-status series.
- **OTLP trace export** — optional, no-dependency OTLP/HTTP JSON spans for HTTP requests (method, path, status, request id, principal, policy), linked to inbound W3C `traceparent`; off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- **Resilience** — per-attempt retries with exponential backoff + jitter, per-provider circuit breakers with cooldowns, and an optional global in-flight cap.
- **Provider key pools** — multiple keys per provider, round-robin selection, automatic quarantine of a key that returns 401/403/429.
- **OpenAI-compatible ingress** — `POST /v1/chat/completions` (stream + non-stream) for Cursor and other OpenAI clients.
- **Claude Desktop model exposure** — toggle `claude-*` aliases for all discovered models or a selected (visible) subset, so open-weight models appear in Claude Desktop/Code.
- **Shared state** — optional Valkey/Redis for the model catalog and rate-limit counters (Bun's native Redis client, no extra dependency).
- **Hardening & CI** — security headers, configurable CORS, login throttling, secure cookies, GitHub Actions CI, docker-compose, and a load-test script.
- **Dual-mode routing** — `claude-*` models proxy straight through to the Anthropic `/messages` endpoint; open-weight models (`glm-*`, `kimi-*`, `qwen-*`, `deepseek-*`, …) are translated to OpenAI Chat Completions and streamed back as valid Anthropic SSE.
- **Live auto-discovery** — models are fetched from each enabled provider, normalized to flat slugs (org prefix stripped), cached for 60s, and exposed in Anthropic’s exact schema.
- **Fallback chain** — configurable ordered list; retries the next model when an upstream returns 429 or 5xx.
- **Dashboard** — providers & keys, live catalog with per-model visibility toggles and inline test ping, real-time request logs, stats, fallback editor.
- **Storage** — Bun’s built-in `bun:sqlite` (no native deps). Model catalog cached in memory for 60s.
- **Zero bloat** — one runtime dependency: `hono`.

## Roadmap

See [docs/planned-features.md](docs/planned-features.md) for the research-backed plan: enterprise OIDC/SSO gateway sign-in, helper-script credentials, Claude Desktop model discovery metadata (`anthropic_family_tier`, `is_family_default`), group→model policies, and the tools/MCP boundary.

## Quick start

```bash
bun install
cp .env.example .env          # or set the vars directly
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export COMMANDCODE_API_KEY=sk-…      # your Command Code provider key
bun run src/index.ts
```

Open the dashboard at **http://localhost:4000/** and sign in with your `ROUTER_MASTER_KEY`.

If `ROUTER_MASTER_KEY` is not set, a temporary key is generated and printed at startup (the dashboard shows a warning so you remember to set a stable one).

### Environment

| Variable | Default | Description |
| --- | --- | --- |
| `ROUTER_MASTER_KEY` | generated | Master key for `/v1/*` auth and dashboard login. |
| `COMMANDCODE_API_KEY` | — | Seeds the default Command Code provider only when it has no stored key; dashboard credentials are never overwritten, and `user_…` session tokens are ignored. |
| `PORT` | `4000` | HTTP port. |
| `HOST` | `0.0.0.0` | Bind address. |
| `DATA_DIR` | `./data` | SQLite location (`router.db`). |
| `COMMANDCODE_BASE_URL` | `https://api.commandcode.ai/provider/v1` | Command Code base URL. |
| `MODEL_CACHE_TTL_MS` | `60000` | Catalog cache TTL. |
| `MAX_BODY_BYTES` | `10485760` | Max request body size (10 MB). |
| `MAX_MESSAGES` | `1000` | Max messages per request. |
| `UPSTREAM_TIMEOUT_MS` | `120000` | Upstream connect/first-byte timeout. |
| `RATE_LIMIT_RPM` | `0` | Per-key requests/minute (0 = unlimited). |
| `LOG_RETENTION_DAYS` | `30` | Prune logs older than N days (0 = keep). |
| `LOG_MAX_ROWS` | `0` | Keep at most N log rows (0 = unlimited). |
| `AUDIT_MAX_ROWS` | `50000` | Keep at most N audit rows (0 = unlimited). |
| `RESPONSE_CACHE_TTL_MS` | `0` | Exact response cache TTL (0 = disabled). |
| `RESPONSE_CACHE_MAX_ENTRIES` | `1000` | Max cached responses (LRU-evicted). |
| `RESPONSE_CACHE_MAX_BYTES` | `33554432` | Max bytes held by the response cache (32 MB). |
| `ROUTER_ENCRYPTION_KEY` | — | Enables AES-256-GCM encryption of provider keys at rest. |
| `METRICS_TOKEN` | — | If set, `/metrics` requires `x-metrics-token` or `Authorization: Bearer`. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | OTLP/HTTP collector base URL; enables trace export. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | — | Optional full traces URL override (instead of `<endpoint>/v1/traces`). |
| `OTEL_EXPORTER_OTLP_HEADERS` | — | Comma-separated `key=value` headers for the collector. |
| `OTEL_SERVICE_NAME` | `relay` | `service.name` resource attribute. |
| `OTEL_TRACES_SAMPLE_RATIO` | `1` | Deterministic trace-id sampling ratio (0–1). |
| `MAX_CONCURRENT_REQUESTS` | `0` | Global in-flight cap (0 = unlimited). |
| `RETRY_ATTEMPTS` | `2` | Retries per attempt for pre-stream 429/5xx/network errors. |
| `RETRY_BASE_MS` | `250` | Exponential backoff base (capped at 2s, full jitter). |
| `BREAKER_FAILURE_THRESHOLD` | `5` | Consecutive failures before a provider breaker opens. |
| `BREAKER_COOLDOWN_MS` | `30000` | Breaker open duration before a half-open probe. |
| `REDIS_URL` / `VALKEY_URL` | — | Shared catalog cache + rate-limit counters; empty = in-memory. |
| `CORS_ORIGINS` | — | Comma-separated allowed origins for `/v1/*` (or `*`). |
| `COOKIE_SECURE` / `TRUST_PROXY` | — | `1` sends the session cookie with `Secure`. `TRUST_PROXY=1` also trusts `X-Forwarded-*` for login-throttle/audit IPs and `redirect_uri` origin. |
| `LOGIN_MAX_FAILURES` | `5` | Failed admin logins per IP before blocking. |
| `LOGIN_WINDOW_MS` | `300000` | Login-throttle window. |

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
  -d '{"name":"laptop","scope":"inference","allowed_models":["claude-*","glm-*"],"expires_in_days":30}'
```

The response contains the full `secret` **once**; only its SHA-256 hash and a prefix are stored. Keys can be scoped `inference` (only `/v1/*`) or `admin` (also admin API). `allowed_models` accepts globs (`*`); empty means all models. Optional `budget_usd` + `budget_period` (`daily`/`monthly`/`total`) block requests with `402 billing_error` once spend reaches the cap. Revoke with `DELETE /admin/keys/:id`. Hidden models are never routable, and logs show the calling key name.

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

Claude models proxy to the Anthropic endpoint. Open-weight models emit Anthropic SSE events:

`message_start` → `content_block_start` → `content_block_delta` (`text_delta`, `thinking_delta`, or `input_json_delta`) → `content_block_stop` → `message_delta` → `message_stop`.

For native (Anthropic) upstreams, `anthropic-beta` and `anthropic-version` are forwarded verbatim, so betas like `context-1m` and `interleaved-thinking` reach the upstream. If an upstream returns an error, its status and body are returned to the client unchanged.

### `POST /v1/messages/count_tokens`

Returns token counts so Claude Desktop’s context bar works instead of 404ing. When the resolved model is served by an Anthropic-native provider, the request is proxied to that upstream’s `/messages/count_tokens` for exact numbers; otherwise a local estimate is returned:

```json
{ "input_tokens": 23 }
```

`GET /v1/models` returns the full list by default (Claude sends `limit=1000`). Optional `limit` (1–1000), `after_id`, and `before_id` query parameters paginate the list; `has_more`, `first_id`, and `last_id` describe the returned page.

### Health

- `GET /health` — liveness + version/uptime.
- `GET /livez` — process is up.
- `GET /readyz` — database reachable (`200`, else `503`).
- `GET /metrics` — Prometheus text exposition (open unless `METRICS_TOKEN` is set).
- **OTLP traces** — when `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set, Relay buffers up to 1024 HTTP spans, flushes every 5 s or 64 spans, and POSTs OTLP/HTTP JSON to the collector. Inbound `traceparent` headers are honored; spans carry `http.*`, `relay.request_id`, `enduser.id`, `relay.principal_email`, `relay.auth_scope`, and `relay.policy`. Export failures warn once and never fail requests.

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
| **On → All discovered models** | Every discovered model is listed under a Claude-compatible alias (`glm-4.6` → `claude-glm-4-6`); hidden models are included. |
| **On → Only visible models** | Same aliasing, but only models currently visible in `/v1/models` (use the Catalog toggles to curate the selection). |

Aliases are generated as `claude-<slug>` (IDs already containing `claude`/`anthropic` are unchanged), then **normalized to Anthropic’s model-ID shape** — lowercase `[a-z0-9-]` only, so dots/uppercase/colons become hyphens (`glm-4.6` → `claude-glm-4-6`, `GLM-5.2` → `claude-glm-5-2`). Claude silently drops IDs that don’t match that shape, which is why unnormalized aliases showed up as only a few dozen models. Normalized collisions get a deterministic `-2`, `-3`, … suffix.

Original slugs **remain routable**, responses echo the ID the client asked for, and cost/pricing is still computed against the real model. `POST /admin/settings {"claude_exposure":"off|all|selected"}` controls it programmatically.

**Family tiers:** Settings → *Family tier for aliases* (`claude_alias_tier` = `none|haiku|sonnet|opus`) lets Claude sessions and sub-agents that ask for a tier resolve to a custom model. Real Claude models keep their own detected tier; exactly one model per tier is marked `is_family_default` (a real Claude model wins over an alias).

### Credential helper

For Claude Desktop's **Helper script** credential kind, point `inferenceCredentialHelper` at `scripts/credential-helper.ts`:

```
inferenceCredentialKind: "helper-script"
inferenceCredentialHelper: "<absolute path>/scripts/credential-helper.ts"
inferenceGatewayAuthScheme: "bearer"   # or x-api-key
```

The helper prints a Relay client key from `RELAY_CLIENT_KEY` (or `RELAY_CLIENT_KEY_FILE`); `--json` emits `{"token":"…","headers":{}}`. Exit code is non-zero when no key is configured, so Desktop surfaces the failure. Its stdout must contain only the credential; diagnostics go to stderr.

### Enterprise SSO (OIDC)

Claude Desktop's **OIDC** credential kind sends the IdP token to the gateway as `Authorization: Bearer`. Relay validates it locally — no client secret, no token exchange:

- OIDC discovery (`<issuer>/.well-known/openid-configuration`) and JWKS fetch, cached for 1 h (refetched once on an unknown key).
- Signature verified with WebCrypto (RS256/384/512, ES256/384/512); `iss`, `aud`, `exp`/`nbf` checked with 60 s skew.
- Claims mapped to **group → model policies**; access is **default-deny** (unlike a manually created client key, an SSO principal with no matching policy gets no models).
- `/v1/models` is filtered to the policy's `allowed_models`; disallowed models return `403 permission_error` on `/v1/messages` and `404` on `/v1/models/:id`.

Configure in **Settings → Enterprise SSO** (or env `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_GROUPS_CLAIM`, `OIDC_EMAIL_CLAIM`). Policies are an ordered JSON array, first match wins:

```json
[
  { "name": "eng", "groups": ["eng"], "allowed_models": ["claude-*"], "deny_models": ["claude-opus-*"] },
  { "name": "ops", "groups": ["ops"], "email_domains": ["acme.com"], "allowed_models": ["glm-*", "claude-glm-*"], "budget_usd": 50, "budget_period": "monthly" },
  { "name": "admins", "groups": ["relay-admins"], "allowed_models": ["*"], "admin": true }
]
```

`groups` supports `"*"` as a wildcard; `email_domains` matches the email domain; combine both for AND matching. `deny_models` globs always override `allowed_models`. `admin: true` grants dashboard/admin API access on top of the model list. `budget_usd` + `budget_period` (`monthly` | `daily` | `total`) apply a per-principal spend cap; over-budget requests return `402 billing_error`. The IdP `aud` must include one of the configured audiences (for Desktop, that is the Desktop `clientId`).

**Dashboard sign-in:** set a Client ID (and secret if your IdP requires one) and register `<PUBLIC_URL>/admin/oidc/callback` as an allowed redirect URI. When enabled, the login screen shows **Sign in with SSO**. Relay sends an authorization-code + PKCE (`S256`) request with `state` and `nonce`, exchanges the code server-side, verifies the `id_token` (audience = Client ID, nonce, signature, `iss`/`exp`), and only creates a dashboard session when the account matches a policy with `"admin": true`. OIDC dashboard sessions are per-user (hashed token in `dashboard_sessions`, 8 h expiry, principal/email/groups/policy recorded), revoked on logout, and manageable under **Settings → Dashboard sessions** (`GET /admin/sessions`, `DELETE /admin/sessions/:id`, `DELETE /admin/sessions`). Set `PUBLIC_URL` when running behind a proxy so the redirect URI stays stable.

Auth events (OIDC sign-in success/denied/failure, admin login/logout, device authorize/approve/deny, token issuance/refresh, and revocation) are stored in `audit_events`, exposed at `GET /admin/audit?event=&outcome=&limit=&before=`, and shown under **Settings → Auth audit**. Audit rows carry principal, email, groups, policy, detail, and IP, and are pruned with `LOG_RETENTION_DAYS`.

### Interactive sign-in (device flow)

When Claude Desktop is configured with `inferenceCredentialKind: "interactive"` (no OIDC block), Relay acts as the authorization server (RFC 8628 device flow + RFC 8414 metadata):

- `GET /.well-known/oauth-authorization-server` — advertises `device_authorization_endpoint`, `token_endpoint`, and `revocation_endpoint`.
- `POST /oauth/device_authorization` — returns `device_code`, `user_code`, `verification_uri` (`<PUBLIC_URL>/device`), `verification_uri_complete`, `expires_in` (600 s), and `interval` (5 s).
- Open `/device`, sign in (master key or SSO admin), and approve the code. Approval issues a scoped Relay client key (`sk-relay-…`, 1 h expiry) with the approver's model allow-list; `POST /oauth/token` returns `access_token` + `refresh_token` (30 d).
- `POST /oauth/token` with `grant_type=refresh_token` rotates both tokens and revokes the previous key; `POST /oauth/revoke` revokes an access key or refresh token.
- Pending device requests live in process memory (single-instance), so a restart cancels in-flight logins.

## Claude Desktop deployment guide

See [docs/claude-desktop-mdm.md](docs/claude-desktop-mdm.md) for managed profile
examples for static keys, helper scripts, OIDC, and device-flow sign-in, plus
session/model settings and the MCP boundary.

## Provider key pools

Each provider can have multiple API keys (**Providers → Keys** in the dashboard, or `/admin/providers/:id/keys`). Keys are encrypted at rest, selected round-robin, and a key that returns 401/403/429 is quarantined for 60s and automatically rotated out. Providers without pooled keys fall back to their single configured key.

## Providers

The dashboard manages providers. Any OpenAI-compatible endpoint works.

| Preset | Base URL |
| --- | --- |
| Command Code | `https://api.commandcode.ai/provider/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| Groq | `https://api.groq.com/openai/v1` |
| Ollama (local) | `http://localhost:11434/v1` |
| OpenAI | `https://api.openai.com/v1` |
| Anthropic | `https://api.anthropic.com/v1` |

Models are discovered from `GET <base_url>/models` (Ollama falls back to `/api/tags`). IDs are normalized by stripping any leading `org/` segment, so `z-ai/glm-4.6` becomes `glm-4.6` and resolves back to the full ID at request time.

## Dashboard

- **Overview** — request totals, success rate, average latency, token usage, top models, status mix, discovery errors.
- **Providers & Keys** — add/edit/delete upstreams, toggle enabled, reorder routing priority, **Test connection**, and manage per-provider **key pools** (add/delete, masked hints, cooldown status). Keys are write-only in the UI.
- **Clients** — create/revoke client keys with scope, expiry, model globs, and spend/budget; the secret is shown once.
- **Catalog** — every discovered model, grouped by provider; search, per-group **Show all / Hide all**, per-model visibility toggle, and inline **Test** ping.
- **Logs** — live SSE stream plus server-side search (model/error/key), provider and status filters, "include test traffic", cursor pagination ("Load older"), CSV export, and a detail view with the upstream error body.
- **Analytics** — request/error volume and average latency charts over 24h / 7d / 30d.
- **Settings** — reorderable fallback chain, editable model pricing (USD per 1M tokens), response-cache controls, and request-class routing (auxiliary/compaction → cheap model).
- Mobile-friendly: the sidebar collapses behind a menu toggle below 820px.

### Admin API

All under `/admin`, protected by the session cookie, master key, or an admin-scope client key:

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/logs?q=&status=&provider=&model=&before=&limit=&include_test=1` | Filtered, paginated logs (test pings excluded by default). |
| `GET /admin/logs/:id` | Full log row, including `error_body`. |
| `GET /admin/logs/export.csv` | CSV export honoring the same filters (up to 10k rows). |
| `POST /admin/providers/test` | Probe a saved (`{id}`) or unsaved (`{type,base_url,api_key}`) provider. |
| `GET /admin/providers/health?minutes=60` | Per-provider request count, success rate, avg latency. |
| `POST /admin/providers/reorder` | Persist provider priority (`{ids:[…]}`). |
| `POST /admin/models/visibility/bulk` | Show/hide all models for a provider or a slug list. |
| `GET /admin/stats/timeseries?hours=24` | Hourly request/error/latency/token/cost buckets. |
| `PATCH /admin/keys/:id` | Update a key's budget (`{budget_usd, budget_period}`). |
| `POST /admin/cache/clear` | Clear the exact response cache. |
| `GET/POST /admin/providers/:id/keys` | List or add pooled upstream keys. |
| `DELETE /admin/providers/keys/:keyId` | Delete a pooled upstream key. |

All admin data lives behind `/admin/*` and requires a session cookie (7 days) or the master key header.

## Docker

```bash
docker build -t relay .
docker run -p 4000:4000 \
  -e ROUTER_MASTER_KEY=$(openssl rand -hex 24) \
  -e ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32) \
  -e COMMANDCODE_API_KEY=sk-… \
  -v relay-data:/data \
  relay
```

The image exposes port `4000`, persists SQLite under `/data`, and includes a `/health` healthcheck. A `docker-compose.yml` is included (`docker compose up --build`).

> **On image size:** the runtime is the official `oven/bun` slim image (~90 MB). Bun’s binary is large, so a ~40 MB image is not realistic with a Bun runtime; if you need the smallest possible footprint, swap the runtime stage to `oven/bun:1-distroless`. The app itself adds only `hono` and a few KB of source.

## Project layout

```
src/
  index.ts          Bun.serve + Hono wiring, health/ready/metrics, shutdown
  config.ts         env + generated master key
  db.ts             bun:sqlite schema + lightweight column migrations
  store.ts          providers, settings, logs, stats, timeseries
  keys.ts           client keys, scopes, budgets
  auth.ts           /v1 key auth + dashboard session
  provider-keys.ts  per-provider key pools + rotation/cooldown
  secrets.ts        AES-256-GCM encryption for provider keys
  breaker.ts        per-provider circuit breakers
  concurrency.ts    global in-flight semaphore
  state.ts          optional Valkey/Redis shared state
  middleware.ts     security headers, CORS, login throttle
  catalog.ts        live discovery, slug normalization, 60s cache
  tokens.ts         token estimates
  pricing.ts        model price table + cost computation
  cache.ts          exact-match response cache
  routing.ts        request-class routing
  metrics.ts        Prometheus counters
  translate.ts      Anthropic ⇄ OpenAI request/response translation
  stream.ts         OpenAI SSE → Anthropic SSE + usage-aware passthrough
  core.ts           routing, dispatch, fallback, budgets, cache, logging
  routes/v1.ts      /v1/models, /v1/messages, count_tokens
  routes/openai.ts  /v1/chat/completions (OpenAI ingress)
  openai-translate.ts  OpenAI ⇄ Anthropic helpers
  routes/admin.ts   dashboard JSON API + live log SSE
  routes/dashboard.ts  serves the UI at /
  dashboard.html    dark monochrome dashboard
```

## Notes

- Token counts from `count_tokens` are exact when proxied to an Anthropic-native upstream; for OpenAI-compatible providers they fall back to an estimate (~4 chars/token plus per-message overhead).
- **Documents/PDFs:** on the OpenAI path, text-source documents become text parts and base64 PDFs become OpenAI `file` parts. Providers that don’t support file inputs will return a visible 400 rather than silently dropping the document. Anthropic-native upstreams receive documents untouched.
- **Extended thinking:** reasoning content from open-weight reasoning models (`reasoning_content`) is surfaced as Anthropic `thinking` blocks/`thinking_delta`. On the request side, `thinking` is mapped to `reasoning_effort` only for known reasoning model families; other OpenAI providers get no reasoning hint.
- **Safety rails:** per-key rate limiting returns `429` with `Retry-After`; upstream fetches time out (`UPSTREAM_TIMEOUT_MS`) and abort when the client disconnects; request bodies are capped at `MAX_BODY_BYTES` and message counts at `MAX_MESSAGES`. Logs are pruned on boot and every 6h by `LOG_RETENTION_DAYS` / `LOG_MAX_ROWS`.
- **Cost is estimated**, not billed: `input_tokens`/`output_tokens` are priced with explicit overrides (Settings) or approximate built-in family defaults. Treat the dollar figures as guidance and set your real prices in Settings.
- **Response cache** is off by default (`RESPONSE_CACHE_TTL_MS=0`), applies only to non-streaming requests, and is scoped per client key so tenants never share entries. Streaming responses are not cached.
- **Request-class routing** reads `x-claude-code-request-class` (or `x-request-class`). If a class is mapped in Settings but the target model is hidden or outside the key's allow-list, the request falls back to the originally requested model rather than bypassing policy.
- **Prometheus metrics** are in-process counters since startup (they reset on restart); scrape `/metrics` from your monitoring system and set `METRICS_TOKEN` to require auth.
- **Multi-instance:** with `REDIS_URL`/`VALKEY_URL` set, the model catalog and per-key RPM counters are shared across replicas. Everything else — SQLite logs, budgets/spend, client/provider key tables, response cache, circuit breakers and concurrency slots — is still per-instance; run a single writer or point replicas at a shared database volume, and expect spend/quota accounting to be per-replica.
- **Resilience semantics:** retries apply only before a stream starts (429/5xx/network), with full-jitter backoff; a provider that keeps failing trips its breaker after the threshold, and a half-open probe is allowed after the cooldown. Client aborts (499) are never retried or counted against the breaker.
- **Key pools:** pooled keys are used for both upstream requests and `/models` discovery; a 401/403/429 quarantines that key for 60s. Provider health/cooldown state is in-process, so a restart clears cooldowns.
- **Upstream vs. router auth errors:** the router's own key failure says `invalid x-api-key`. When an *upstream provider* rejects its key (HTTP 401), the router now returns a `502` `authentication_error` naming that provider (trying other fallbacks first) instead of forwarding the provider's `Invalid 'Authorization' header or token.` body, so it isn't confused with your `ROUTER_MASTER_KEY`.
- **Provider `Test connection`** sends a minimal authenticated request (with a bogus model), because some providers — Command Code included — serve `/models` publicly. A bad key now shows as `API key rejected (HTTP 401)` instead of a false OK.
- **Command Code key:** create a Provider API key in Studio → API keys (`https://commandcode.ai/settings/keys`). A CLI login/session token (`user…`) will 401 on `/messages` and `/chat/completions`. `COMMANDCODE_API_KEY` only seeds the default `Command Code` provider when it has no stored key; a credential saved in the dashboard always wins on restart, so startup can never replace it with a stale env value. `user…` tokens are ignored for seeding.
- **Encryption at rest:** set `ROUTER_ENCRYPTION_KEY` (`openssl rand -hex 32`) to encrypt provider keys with AES-256-GCM. Existing plaintext keys keep working and are encrypted on next edit; rotating the key makes old ciphertext unreadable, so update provider keys after a rotation. The key is never logged.
- **Performance:** settings, provider list, pricing, and request-class maps are cached in-process (single-instance; set them via the dashboard/API so the cache invalidates). Response-cache entries are capped by count and bytes, metrics cardinality is capped, and SQLite uses a bounded page cache with selective indexes only.
- **Graceful shutdown:** `SIGTERM`/`SIGINT` stop accepting connections, drain in-flight requests, checkpoint the SQLite WAL, then exit (10s force cap). Bun is PID 1 under Docker, so this works with `docker stop`.
- Provider API keys are stored in the local SQLite database. Treat `data/` as sensitive and mount a private volume in Docker. Client API keys are stored only as SHA-256 hashes plus a prefix.
- Streaming fallback applies only to the initial upstream response (429/5xx before the stream starts); once bytes are flowing a stream cannot be retried mid-flight.

## Tests

```bash
bun test          # unit + integration (mock upstream), no network required
bun run typecheck
```

Tests use `bunfig.toml` to preload `test/setup.ts`, which isolates each run to a temp `DATA_DIR` and forces test credentials, so they never touch your real `data/` or `.env`. CI (`.github/workflows/ci.yml`) runs typecheck, tests, and a Docker image build; `scripts/load-test.ts` provides a concurrency/latency load test.
