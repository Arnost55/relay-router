# Relay — LLM Router & Gateway

A lightweight LLM router and gateway built with **Bun + TypeScript + Hono**. It speaks the **Anthropic Messages wire format**, so Claude Desktop (and any Anthropic-compatible client) can point at it directly, while it fans out to Command Code, OpenRouter, Groq, local Ollama, or any OpenAI-compatible upstream.

Requires **Bun >= 1.2** (`bun.lock` uses the text lockfile format introduced in Bun 1.2; the Docker image uses `oven/bun:1.4-slim`).

It ships with a **dark monochrome dashboard** at `/` (Space Grotesk + Geist, inline Lucide-style icons, vanilla JS — no frameworks, no build step).

```
Claude Desktop ──▶ /v1/messages ──▶ resolve slug ──┬─▶ anthropic-mode → Anthropic /messages (SSE passthrough)
                                                   ├─▶ open-weight/OpenAI → /chat/completions (translated to Anthropic SSE)
                                                   └─▶ 429/5xx        → fallback chain
```

## Features

- **Anthropic-compatible API** — `/v1/models`, `/v1/messages`, `/v1/messages/count_tokens`.
- **Wire fidelity** — forwards `anthropic-*` request headers (`anthropic-beta`, `anthropic-version`) verbatim to native upstreams, returns non-retryable upstream error bodies unchanged (except a provider-key 401, which is rewritten to `502 authentication_error` — see **Notes**), preserves thinking blocks, and reports cache/usage fields.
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
- **Dual-mode routing** — `claude-*` models proxied to the Anthropic `/messages` endpoint when the provider is `type: "anthropic"`, or when a `commandcode` provider's resolved upstream model ID contains `claude`; all other models (including `claude-*` on `openai`/`ollama` providers) are translated to OpenAI Chat Completions and streamed back as valid Anthropic SSE.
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
| `RETRY_ATTEMPTS` | `2` | Extra retries per upstream attempt for pre-stream 429/5xx/network errors. Total attempts per model = `floor(RETRY_ATTEMPTS) + 1` (default 3). |
| `RETRY_BASE_MS` | `250` | Exponential backoff base (capped at 2s, full jitter). |
| `BREAKER_FAILURE_THRESHOLD` | `5` | Consecutive failures before a provider breaker opens. |
| `BREAKER_COOLDOWN_MS` | `30000` | Breaker open duration before a half-open probe. |
| `REDIS_URL` / `VALKEY_URL` | — | Shared catalog cache + rate-limit counters; empty = in-memory. |
| `CORS_ORIGINS` | — | Comma-separated allowed origins for `/v1/*` (or `*`). |
| `COOKIE_SECURE` / `TRUST_PROXY` | — | `1` sends the session cookie with `Secure`. `TRUST_PROXY=1` also trusts `X-Forwarded-*` for login-throttle/audit IPs and `redirect_uri` origin. |
| `LOGIN_MAX_FAILURES` | `5` | Failed admin logins per IP before blocking. |
| `LOGIN_WINDOW_MS` | `300000` | Login-throttle window. |
| `WEB_SEARCH_PROVIDER` | `auto` | Search backend for Anthropic `web_search` server tools on translated OpenAI upstreams: `auto`, `builtin` (`duckduckgo`), `searxng`, `brave`, `tavily`, `custom`, `none`. `auto` picks `custom` when `WEB_SEARCH_ENDPOINT` is set, else `searxng`, then `brave`, then `tavily`, otherwise `builtin` (keyless DuckDuckGo HTML with Lite fallback). |
| `WEB_SEARCH_ENDPOINT` | — | Custom search endpoint: POST JSON `{query,max_results}`, response array, `{results:[…]}`, or `{web:{results:[…]}}`. |
| `WEB_SEARCH_API_KEY` | — | Bearer token for the custom search endpoint. |
| `SEARXNG_URL` | — | Self-hosted SearXNG base URL (uses `/search?format=json&categories=general`). Also accepted as `WEB_SEARCH_SEARXNG_URL`. |
| `BRAVE_SEARCH_API_KEY` | — | Brave Search API key. |
| `TAVILY_API_KEY` | — | Tavily API key. |
| `WEB_SEARCH_MAX_USES` | `5` | Default `web_search` calls per request when the tool omits `max_uses` (capped at 20). |
| `WEB_SEARCH_BUILTIN_ENDPOINT` / `WEB_SEARCH_BUILTIN_FALLBACK_ENDPOINT` | DuckDuckGo HTML / Lite | Optional overrides for the keyless builtin search endpoint (self-hosting/testing). |
| `OIDC_ISSUER` | — | OIDC issuer URL (without `/.well-known/...`). Enables SSO when set with an audience. |
| `OIDC_AUDIENCE` | — | Allowed token audience(s), comma/space-separated. If unset, defaults to `OIDC_CLIENT_ID`. |
| `OIDC_CLIENT_ID` | — | Client ID used for dashboard SSO authorization-code + PKCE login. |
| `OIDC_CLIENT_SECRET` | — | Optional client secret for the dashboard login token exchange (never required for Desktop's public-client tokens). |
| `OIDC_GROUPS_CLAIM` | `groups` | Token claim holding group names (array or comma-separated string). |
| `OIDC_EMAIL_CLAIM` | `email` | Token claim holding the user's email. |
| `OIDC_SCOPES` | `openid profile email` | Scopes requested by the dashboard SSO login redirect. |
| `PUBLIC_URL` | derived from request | Public origin (e.g. `https://relay.example.com`) used for the OIDC `redirect_uri`, device-flow verification links and discovery metadata. Required for OIDC dashboard login on non-loopback origins. |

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

The response contains the full `secret` **once**; only its SHA-256 hash and a prefix are stored. Keys can be scoped `inference` (only `/v1/*`) or `admin` (also admin API). `allowed_models` accepts globs (`*`); empty means all models. Optional `budget_usd` + `budget_period` (`daily`/`monthly`/`total`) block requests with `402 billing_error` once spend reaches the cap. Revoke with `DELETE /admin/keys/:id`. Hidden models are a **catalog/discovery visibility filter**, not authorization: hiding a model removes it from `/v1/models` and rejects it in normal exposure modes, but it is bypassed when `claude_exposure` is `"all"` (which intentionally exposes every discovered model). Hiding is not a security boundary — enforce access with key `allowed_models` and OIDC policy `allowed_models`/`deny_models`. Logs show the calling key name.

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

- OIDC discovery (`<issuer>/.well-known/openid-configuration`) and JWKS fetch, cached for 1 h (refetched once on an unknown key).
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

**Dashboard sign-in:** set a Client ID (and secret if your IdP requires one) and register `<PUBLIC_URL>/admin/oidc/callback` as an allowed redirect URI. When enabled, the login screen shows **Sign in with SSO**. Relay sends an authorization-code + PKCE (`S256`) request with `state` and `nonce`, exchanges the code server-side, verifies the `id_token` (audience = Client ID, nonce, signature, `iss`/`exp`), and only creates a dashboard session when the account matches a policy with `"admin": true`. OIDC dashboard sessions are per-user (hashed token in `dashboard_sessions`, 8 h expiry, principal/email/groups/policy recorded), revoked on logout, and manageable under **Settings → Dashboard sessions** (`GET /admin/sessions`, `DELETE /admin/sessions/:id`, `DELETE /admin/sessions`). Set `PUBLIC_URL` when running behind a proxy so the redirect URI stays stable.

Auth events (OIDC sign-in success/denied/failure, admin login/logout, device authorize/approve/deny, token issuance/refresh, and revocation) are stored in `audit_events`, exposed at `GET /admin/audit?event=&outcome=&limit=&before=`, and shown under **Settings → Auth audit**. Audit rows carry principal, email, groups, policy, detail, and IP, and are pruned with `LOG_RETENTION_DAYS`.

**Principal identity / migration note:** when a token carries an `oid` claim, the OIDC principal is keyed as `oidc:<oid>` (logs, budgets, and attribution) instead of `oidc:<sub>`; tokens without `sub` are still rejected. Existing budgets/attribution for users whose IdP added `oid` start fresh under the new ID — re-check per-principal budget history after enabling this behavior.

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

## Enterprise policy (MCP, skills, plugins, managed settings)

**Dashboard → Enterprise** centrally stores an org-wide policy for managed MCP servers, local-MCP restrictions, skills/plugin toggles, and advanced Claude Code managed settings. It is delivered through three supported surfaces:

- **Claude Code / Code sessions:** `GET <gateway>/managed/settings` (authenticated like `/v1/*` with master key, client key, or OIDC token; supports `If-None-Match`/ETag and `no-store`) returns `{ settings: {...} }` in the Claude Code managed-settings shape (`managedMcpServers` keyed by name with `type`, `disableLocalMcpServers`, `allowManagedMcpServersOnly`, `disableBundledSkills`, `disableSkillShellExecution`, `skillOverrides`, plus any raw `claudeCodeSettings` such as `permissions`, `env`, `hooks`, `enabledPlugins`, `extraKnownMarketplaces`, `allowedMcpServers`/`deniedMcpServers`). Claude Code sessions using the gateway pull this automatically — no per-device editing.
- **Claude Desktop 3P bootstrap server:** configure **Enterprise → Desktop bootstrap server (3P)** (`GET/POST /admin/bootstrap-config`). Relay serves `GET <gateway>/desktop/bootstrap` — the flat Claude Desktop 3P managed config document (inference/gateway settings, credentials, models, enterprise MCP servers/skills/plugins/Claude Code settings, ETag/304). Each device only needs a minimal local bootstrap snippet (`deploymentMode: "3p"`, `disableDeploymentModeChooser: true`, `bootstrapEnabled: true`, `bootstrapUrl`, `trustBootstrapDelivery: true`, `bootstrapHeaders: {"X-Relay-Bootstrap-Token": "…"}`), which can be deployed once via MDM/script. Desktop fetches and re-applies everything else centrally. The bootstrap token is generated/rotated in the admin API/UI and shown once; the endpoint also accepts normal gateway auth when token auth is disabled. Use HTTPS in production.
- **Desktop setup config bundle (base64):** the same policy's Desktop managed-profile keys (`managedMcpServers` array with `transport`, `disableBundledSkills`, `userPluginMarketplacesEnabled`, `userPluginUploadsEnabled`, `claudeCodeSettings`, and whitelisted Desktop extras like `orgPluginSettings`/`allowedPluginMarketplaces`) are also embedded in every generated **Desktop setup config** bundle (`POST /admin/desktop-config`) and exposed at `GET <gateway>/managed/desktop-profile` for offline/MDM/CLI applier workflows.

Admin API: `GET /admin/bootstrap-config` (safe view, endpoint, minimal local snippet), `POST /admin/bootstrap-config` (save; supports `rotate_token: true`, returns a new token once), `GET /admin/enterprise-policy` (returns `policy`, `derived.claudeCodeSettings`, `derived.desktopProfile`, and the `/managed/settings` endpoint), `POST /admin/enterprise-policy` (validate & save; accepts `{policy}` or the policy object), `DELETE /admin/enterprise-policy` (reset). Policy and bootstrap configs may include MCP `headers`/`env` secrets or a static client key — treat them as sensitive; `/desktop/bootstrap` and `/managed/*` require valid auth (bootstrap token or gateway credential).

## Desktop setup config (base64)

Relay can generate a portable, base64-encoded Claude Desktop setup bundle (a JSON document with `format: "relay-desktop-config"`, `version: 1`, `baseUrl`, `credentialKind`, and a `profile` object containing the Claude Desktop 3p managed-profile keys to merge). A future `npx` applier will decode the bundle and merge `profile` into Claude Desktop's 3p profile; the encode/decode/merge helpers already live in `src/desktop-config.ts` (`encodeDesktopConfig`, `decodeDesktopConfig`, `mergeDesktopProfile`).

Generate one in **Settings → Desktop setup config** (credential kind `interactive` or `static`, model scope all/visible) or via the admin API:

```bash
curl -X POST http://localhost:4000/admin/desktop-config \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"credential_kind":"static","create_key":{"name":"Claude Desktop setup","expires_in_days":30},"models":"visible"}'
```

Response: `{ ok, format, version, base64, config, modelCount, key?, note }`. Options include `base_url` (defaults to `PUBLIC_URL`/request origin), `credential_kind`, `auth_scheme`, `api_key` (must be an active inference-scoped client key; the master key is rejected), `create_key` (mints an inference key, default 30-day expiry, default allow-list = generated model IDs, embeds its secret), `helper_script_path`/`helper_script_args`/`helper_ttl_sec`/`helper_timeout_sec`, `oidc` (`clientId`, `issuer`, optional `scopes`, `bearerTokenType`, `authFlow`, `additionalRedirectReferrerHosts`), and `models` (`"all"`, `"visible"`, or a list of public model IDs). `POST /admin/desktop-config/decode` validates a base64 string and returns the decoded config.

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

- **Overview** — request totals, success rate, average latency, token usage, top models, status mix, discovery errors.
- **Providers & Keys** — add/edit/delete upstreams, toggle enabled, reorder routing priority, **Test connection**, and manage per-provider **key pools** (add/delete, masked hints, cooldown status). Keys are write-only in the UI.
- **Clients** — create/revoke client keys with scope, expiry, model globs, and spend/budget; the secret is shown once.
- **Catalog** — every discovered model, grouped by provider; search, per-group **Show all / Hide all**, per-model visibility toggle, and inline **Test** ping.
- **Logs** — live SSE stream plus server-side search (model/error/key), provider and status filters, "include test traffic", cursor pagination ("Load older"), CSV export, and a detail view with the upstream error body.
- **Analytics** — request/error volume and average latency charts over 24h / 7d / 30d.
- **Settings** — reorderable fallback chain, editable model pricing (USD per 1M tokens), response-cache controls, request-class routing (auxiliary/compaction → cheap model), and **Desktop setup config** (base64 bundle generator).
- **Enterprise** — org-wide managed MCP servers (HTTP/SSE/stdio + tool policies), local-MCP restrictions, skill/plugin controls, advanced Claude Code managed settings, Desktop profile extras, derived preview, the `/managed/settings` endpoint URL, and the **Desktop bootstrap server (3P)** card (credential kind, models, base URL, token rotation, minimal local bootstrap snippet).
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
| `POST /admin/desktop-config` | Generate a base64 Claude Desktop setup bundle (interactive/static/helper/OIDC; optional `create_key`). |
| `POST /admin/desktop-config/decode` | Validate/decode a base64 desktop setup bundle (`{base64}`). |
| `GET /admin/bootstrap-config` | Read Desktop 3P bootstrap config, `/desktop/bootstrap` endpoint, and minimal local bootstrap snippet. |
| `POST /admin/bootstrap-config` | Save bootstrap config (credential kind, models, base URL, token rotation; token returned once). |
| `GET /admin/enterprise-policy` | Read enterprise policy + derived Claude Code/Desktop managed settings + endpoint. |
| `POST /admin/enterprise-policy` | Validate & save enterprise policy (`{policy}` or raw object). |
| `DELETE /admin/enterprise-policy` | Reset enterprise policy to empty. |

All admin data lives behind `/admin/*` and requires a session cookie (7 days) or the master key header.

## Docker

Generate the keys once and reuse them; `ROUTER_MASTER_KEY` must stay stable across restarts (otherwise clients/Claude Desktop configured with the old key get 401s):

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

The image exposes port `4000`, persists SQLite under `/data`, and includes a `/health` healthcheck that honors `PORT`. A `docker-compose.yml` is included (`ROUTER_MASTER_KEY=… docker compose up --build`); compose requires `ROUTER_MASTER_KEY` and fails fast if it is unset instead of starting with a temporary key. Compose passes through the documented environment variables (reading values from your shell or a `.env` file next to `docker-compose.yml`) and gives the container a 20 s stop grace period for graceful shutdown.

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
  server-tools.ts   gateway-side web_search execution + search providers
  desktop-config.ts base64 Claude Desktop setup bundles (encode/decode/merge)
  desktop-bootstrap.ts Desktop 3P bootstrap config storage/validation/token
  enterprise-policy.ts central MCP/skills/plugins/Claude Code policy + derivation
  routes/managed.ts   /managed/settings + /managed/desktop-profile + /desktop/bootstrap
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
- **Server-side tools** — native Anthropic upstreams forward `web_search`, `safeguards` (unknown keys included), `safeguard_results`, tool IDs, and `anthropic-*` headers unchanged. For OpenAI-compatible upstreams, Relay executes `web_search` itself using the configured backend — by default the keyless **builtin** DuckDuckGo HTML provider (with Lite fallback), or `searxng`, `brave`, `tavily`, or a custom endpoint — with domain allow/block filters, `max_uses`, and `usage.server_tool_use`, returning `server_tool_use` + `web_search_tool_result` blocks in both JSON and streaming; `WEB_SEARCH_PROVIDER=none` or a failed backend returns `web_search_tool_result_error`. If a client tool already uses the same name as the synthetic server function (for example a client tool named `web_search`), the server function is exposed to the upstream as `__relay_web_search` (with `_2`, `_3`, … suffixes if still taken) while client tool names stay unchanged; `tool_choice` targeting a duplicated name refers to the client tool. Server-tool responses bypass the response cache, stop retrying/falling back once a search has run (to avoid duplicate side-effectful searches), keep the seeded input-token estimate when upstreams omit `usage`, and cancel in-flight searches when the client disconnects. Replayed assistant history containing `server_tool_use` / `web_search_tool_result` blocks is folded into readable assistant text (server blocks are not replayed as OpenAI `tool_calls`). Other server tools (e.g. `web_fetch`) remain native/remote-MCP only.
- **Safety rails:** per-key rate limiting returns `429` with `Retry-After`; upstream fetches time out (`UPSTREAM_TIMEOUT_MS`) and abort when the client disconnects; request bodies are capped at `MAX_BODY_BYTES` and message counts at `MAX_MESSAGES`. Logs are pruned shortly after boot and every 6h by `LOG_RETENTION_DAYS` / `LOG_MAX_ROWS`.
- **Cost is estimated**, not billed: `input_tokens`/`output_tokens` are priced with explicit overrides (Settings) or approximate built-in family defaults. Treat the dollar figures as guidance and set your real prices in Settings.
- **Budgets are computed from the `logs` table** (`SUM(cost_usd)` per key within the budget period). Because `pruneLogs` deletes old rows per `LOG_RETENTION_DAYS` / `LOG_MAX_ROWS`, pruning history also reduces recorded spend — budgets can reset once their rows are pruned. Keep retention long enough for your budget period if you rely on hard caps.
- **Response cache** is off by default (`RESPONSE_CACHE_TTL_MS=0`), applies only to non-streaming requests, is scoped per client key so tenants never share entries, and is bypassed for requests that include server-side `web_search` tools (they have side effects). Streaming responses are not cached.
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
bun run typecheck # tsc --noEmit; tsconfig includes only src/**/*.ts
```

`bun run typecheck` covers `src/**/*.ts` only (see `tsconfig.json` `include`); it does not typecheck `test/` or `scripts/`.

Tests use `bunfig.toml` to preload `test/setup.ts`, which isolates each run to a temp `DATA_DIR` and forces test credentials, so they never touch your real `data/` or `.env`. CI (`.github/workflows/ci.yml`) runs typecheck, tests, and a Docker image build.

### Load test

`scripts/load-test.ts` sends concurrent non-streaming `POST /v1/messages` requests and prints throughput, latency percentiles (p50/p95/p99), and error summaries:

```bash
bun scripts/load-test.ts --key="$ROUTER_MASTER_KEY" --model=glm-4.6
```

Flags (each also has an env fallback): `--base-url` (`BASE_URL`, default `http://127.0.0.1:4000`), `--key` (`ROUTER_MASTER_KEY`), `--model` (`MODEL`, default `claude-3-5-haiku-20241022`), `--concurrency` (`CONCURRENCY`, default `20`, max `500`), `--duration` (`DURATION_MS`, default `10000`). `--flag=value` and `--flag value` both work.

The default model is only a placeholder: a fresh install seeded from `COMMANDCODE_API_KEY` exposes whatever catalog its provider returns, so an unknown model returns `404` and the script exits non-zero. List slugs with `GET /v1/models` and pass `--model=<slug>`; the script prints a hint when it sees 404s.
