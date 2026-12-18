# Planned features

Research-backed roadmap for Relay. Status values: **Done**, **Planned**, **Research complete**, **Not planned**.

Scope decisions:
- Relay is the product. We implement Anthropic's documented third-party gateway contract; we do **not** reverse-engineer proprietary auth flows or rebrand Claude/Claude Code.
- The Gateway panel only controls **inference credentials**. General tools/MCP are a separate Claude Desktop layer (see §3).

## Implementation status

- **Done:** E1 helper script · E2 OIDC SSO (API tokens + external-IdP dashboard SSO PKCE login + immutable `oid` preference) · E3 interactive device flow · E4 model discovery metadata · E5 group → model policies (allow/deny/budgets) · E6 per-user keys/sessions/attribution · E7 MDM guide + Test connection behavior · E8 central enterprise policy (managed MCP servers, skills, plugins, Claude Code settings via `/managed/settings`, **3P Desktop bootstrap config server `/desktop/bootstrap`**, + Desktop profile bundles) · E9 portable base64 desktop setup config · T1 tool pass-through · T2 server-side tools (native pass-through + gateway-side `web_search` with builtin DuckDuckGo/SearXNG/Brave/Tavily/custom providers + Auto-mode safeguards contract) · O1, O2, O3 (logs + audit + metrics + OTLP traces), O4, O5 · D1–D6 · T3 boundary doc.
- **Done (hardening, operations & onboarding — see §7):** config-delivery capability for managed config · OAuth token-endpoint rate limits + refresh-family reuse revocation · outbound redirect/HTTPS hardening · settings-backed secret-at-rest warnings · stream correctness (idle timeout, SSE buffer cap, truncation-as-error) · key lifecycle (allowed/denied models, expiry, per-key RPM, PATCH, rotate, config delivery) · onboarding readiness (`/admin/onboarding`) · model request map (`/admin/model-map`) · access explainer (`/admin/access/explain`) · bootstrap test-as-device (`/admin/bootstrap-config/test`) · spend/blocked breakdown (`/admin/stats/breakdown`) · online backups + `/readyz` writability (`/admin/backups`, `scripts/backup.ts`) · incremental rollups · observability (client vs upstream metrics, streaming OTel spans, resumable log SSE) · durable spend ledger + cache-token pricing.
- **Done (datastore & identity — see §8):** optional PostgreSQL datastore (`DATABASE_URL`, automatic schema/migrations, synchronous worker bridge over Bun's built-in SQL client, `docker-compose.postgres.yml`, `pg_dump` backup guidance, gated live integration test) · built-in OIDC Provider and local accounts (discovery/JWKS, ES256 signing keys, authorization-code + mandatory PKCE, rotating refresh families with reuse detection, users/roles/groups, invites, waitlist, registration policy, OIDC clients, admin API, Identity dashboard view) · TOTP two-factor authentication with single-use recovery codes · SMTP password reset with hashed 30-minute single-use tokens · per-user account sync (memories/instructions, MCP connectors, personal skills via Relay-hosted `relay-personal` marketplace; Claude Desktop `bootstrapOidc` and Claude Code provider-token delivery).
- **Browser login (current):** dashboard browser login is a **local Relay account at `/login` only** (admin role, `relay_user_session`), plus optional external-IdP dashboard SSO (`rc_session`). On an empty install, `/register` is the first-run setup and creates the first account as administrator with no invite, waitlist, domain, or email-verification step; the dashboard links directly to it (`setup_required`). Master-key browser login was **removed**: `GET`/`POST /admin/login` returns `410`, and the master key remains an API/bootstrap/admin-header credential.
- **Usage:** [README](../README.md) · **Deployment profiles:** [claude-desktop-mdm.md](./claude-desktop-mdm.md) · **First run:** [getting-started.md](./getting-started.md) · **OIDC Provider:** [oidc-provider.md](./oidc-provider.md) · **Account sync:** [account-sync.md](./account-sync.md) · **PostgreSQL:** [postgres.md](./postgres.md) · **Troubleshooting:** [troubleshooting.md](./troubleshooting.md).

---

## 1. Enterprise gateway authentication (Claude Desktop 3P)

Claude Desktop's Gateway settings map to these managed config keys:

| UI | Key | Status |
| --- | --- | --- |
| Inference provider = Gateway | `inferenceProvider: gateway` | Done (server side) |
| Credential kind | `inferenceCredentialKind` | Done (static, helper, external-idp, interactive) |
| Gateway base URL (no `/v1`) | `inferenceGatewayBaseUrl` | Done (documented) |
| Gateway API key | `inferenceGatewayApiKey` | Done |
| Gateway auth scheme (`bearer` / `x-api-key`) | `inferenceGatewayAuthScheme` | Done |

### E1 — Helper-script credential support
**Status:** Done · **Complexity:** small

- Accept the token printed by an `inferenceCredentialHelper` as a Bearer credential.
- Contract Desktop uses: executable path + optional args; exit 0; stdout is a bare token or `{"token":"…","headers":{…}}`; diagnostics on stderr only.
- Env context: `CLAUDE_HELPER_CONTEXT` (`interactive`, `mid-session-refresh`, `setup-test`, `scheduled-task`, `background`); TTL (`inferenceCredentialHelperTtlSec`, default 3600); timeout (default 60 s, 20 s on refresh).
- Gateway work: accept the produced token (and optionally allow-listed helper headers) the same way as a client key. No browser flow required.
- Not for MCP: each MCP server has its own `headersHelper`.

### E2 — Identity-provider sign-in (OIDC) SSO
**Status:** Done · **Complexity:** medium

- Desktop is a **public PKCE client** (no client secret) using loopback redirect (`http://127.0.0.1:<port>/callback`).
- Config uses `inferenceCredentialKind: "external-idp"` with `inferenceIdpOidc` (`clientId`, `issuer` without `/.well-known/...`, optional explicit authorize/token URLs, `scopes` default `openid profile email offline_access`, `bearerTokenType` `id_token` default or `access_token`, `resource`, `redirectPort`, `redirectHost`). The legacy `inferenceGatewayOidc` key and `"interactive"` + OIDC combination are deprecated aliases read as `external-idp`. Desktop requires HTTPS IdP endpoints (loopback HTTP is rejected).
- Gateway must:
  - validate JWT signature via JWKS, `iss`, and **`aud`** (without `aud` it accepts any token in the tenant);
  - key users on an immutable claim — the verifier prefers the Entra `oid` claim when present and falls back to `sub` (never email), and OIDC API principals (`id`, logs/`key_id=oidc:<subject>`, `principal_sub`, policy budgets) key on that derived subject;
  - read groups from the forwarded token (Desktop passes claims verbatim), map groups → model allow-lists;
  - mint a Relay session/client key (expiring, revocable) and enforce model access server-side.
- Google Workspace is **not usable** as the IdP here (token endpoint requires a client secret and Desktop sends none). Entra ID, Okta, Keycloak are supported targets.
- Default-deny for IdP-derived keys: an empty group/allow-list must not mean "all models" (unlike manually created keys).

**Implemented (Steps 2–3):** `src/oidc.ts` (discovery + JWKS cache, RS/ES signature verification via WebCrypto, `iss`/`aud`/`exp`/`nbf`/`nonce`, group/email extraction), `src/policies.ts` (ordered group/domain policies, default-deny sentinel), Bearer-JWT auth on `/v1/*`, `/v1/models` allow-list filtering, Settings → Enterprise SSO UI, audit fields on auth (`oidc.sub`/`email`/`groups`). External-IdP dashboard SSO via `src/oidc-login.ts`: authorization code + PKCE S256, state/nonce with 10-min TTL, server-side code exchange, ID-token verification (audience = clientId), admin-policy gate, "Sign in with SSO" button gated by `/admin/auth-methods`, and an `rc_session` cookie. That SSO path is separate from the dashboard's local-account login at `/login` (`relay_user_session`); the master key is API-only and cannot create either session. Per-user Relay key materialization lives in E6 and gateway-as-authorization-server for `interactive` in E3. The verifier derives the principal subject from `oid` when present, falling back to `sub`; the dashboard login label/fallback uses the same derived subject.

**Migration note (oid principal keying):** principals whose token carries an `oid` claim now key as `oidc:<oid>` instead of `oidc:<sub>` (API auth, logs/`key_id`, `principal_sub`, policy budgets, dashboards). Existing budgets/attribution for those users start fresh under the new ID. Tokens without `sub` remain rejected.

### E3 — Interactive sign-in (gateway as authorization server)
**Status:** Done (core) · **Complexity:** large

- When `inferenceCredentialKind: interactive` is set **without** an OIDC block, Desktop expects the gateway itself to be the authorization server.
- Required surface:
  - `GET /.well-known/oauth-authorization-server` (RFC 8414) advertising `device_authorization_endpoint`, `token_endpoint`, grants;
  - `POST /oauth/device_authorization` (RFC 8628): `device_code`, `user_code`, `verification_uri(_complete)`, `expires_in`, `interval`;
  - `/device` verification page + approve/deny, then IdP sign-in;
  - `POST /oauth/token` (device_code + refresh_token), optional `revocation_endpoint`;
  - session bearer (short TTL) and login/logout.
- No client ID/secret from Desktop; no unattended/service-token flow (CI must use static keys or workload identity).

**Implemented (Step 4):** RFC 8414 metadata at `/.well-known/oauth-authorization-server`; RFC 8628 `POST /oauth/device_authorization` with hashed device codes, human user codes, 10-min TTL, 5 s interval; `/device` verification page (approve/deny while signed in as a local admin Relay account via `/login` or an enterprise SSO admin; unauthenticated visitors are sent to `/login?return_to=<encoded device path>`, and the master key cannot sign in there); `POST /oauth/token` supporting device-code and refresh-token grants with rotation; `POST /oauth/revoke`; approval issues a scoped **Relay client key** (`sk-relay-…`, 1 h expiry, inference scope) with the approver's policy allow-list, and refresh rotates/revokes the underlying key. Device state is process-local (single-instance); multi-instance parity would need shared state (Valkey/Redis).

**Hardening:** `POST /oauth/device_authorization` is limited to 30 requests/min per IP and `POST /oauth/token` to 120/min per IP (a normal device polls at 12/min), returning `429` with `error: "slow_down"` + `retry_after` and a `Retry-After` header; failed token attempts are audit-sampled to at most one `oauth.token` failure row per IP per minute so unauthenticated traffic cannot amplify audit writes (successful issuance and revocation are always audited). Refresh tokens belong to a **family** (one login → every rotation): replaying an already-rotated refresh token is treated as compromise and revokes every access key and refresh token in that family (`invalid_grant`, "refresh token reuse detected"); revoking a refresh token or an access token also revokes the family's keys; and a family expires 30 days after the original login no matter how often it rotates. OIDC-derived grants re-resolve their policy on every refresh and are revoked when no policy matches.

### E4 — Model discovery metadata for Claude Desktop
**Status:** Done · **Complexity:** small

Claude filters to IDs containing `claude`/`anthropic` and reads:
`id`, `display_name`, `description`, `anthropic_family_tier`, `is_family_default`, `supports_1m` (or `max_input_tokens ≥ 1,000,000`).

- Added `anthropic_family_tier` + `is_family_default` for exposed aliases, driven by the `claude_alias_tier` setting (`none|haiku|sonnet|opus`); real Claude models keep their detected tier and win the family default per tier.
- Keep aliases `[a-z0-9-]` (done), native slugs routable (done), and collisions suffixed `-2`, `-3` (done).
- Claude Code discovery: `GET /v1/models?limit=1000`, ~3 s timeout, **redirects are failures**. Ensure no redirects and fast responses.
- `created_at` is not documented as read; keep it (harmless) but do not rely on it.
- `max_input_tokens` is only meaningful at the ≥1M threshold; arbitrary values are ignored by the client.

### E5 — Group → model policies (server-enforced)
**Status:** Done (core) · **Complexity:** medium

- Ordered policies matching `groups` and/or `email_domain`; each carries `available_models`, denied models, and env/feature flags.
- Enforce in `/v1/messages` (denied model → `403 permission_error`) and filter `/v1/models`, not just the UI.
- Empty allow-list denies (for SSO-derived principals); explicit deny globs win over allow.
- Record `principal_sub`, `email`, `groups` hash, `policy_id`, `key_id` in logs/audit.

**Implemented:** ordered first-match policies with `groups` (including `*`), `email_domains`, `allowed_models` globs, `deny_models` globs (override allows), `budget_usd`/`budget_period`, and `admin`; no match denies all; `/v1/models` filters by the policy allow/deny lists, `/v1/messages` returns `403 permission_error` for denied models, and fallback-chain attempts respect deny globs. Request log rows now persist `principal_sub`, `principal_email`, `principal_groups`, and `policy_name` for OIDC principals.

### E6 — Per-user keys and attribution from SSO
**Status:** Done · **Complexity:** medium

- On OIDC login, materialize a scoped Relay key (`sk-relay-*`) with expiry ≤ session TTL and `allowed_models` from the matched policy.
- Rotate/revoke on logout or group change (re-check at refresh).
- Keep prompt content out of logs; configurable retention.

**Implemented:** device-flow approval mints a scoped Relay key per user (1 h, refresh rotation, bulk revoke via `POST /admin/oauth/revoke-all`); OIDC API principals re-resolve their group policy on every request (group changes take effect immediately), are attributed in logs as `key_id=oidc:<subject>` (the derived `oid`/`sub` subject) / `key_name=<email>` plus `principal_sub`/`principal_email`/`principal_groups`/`policy_name`, and can have per-policy budgets. External-IdP dashboard SSO creates a per-user server-side session (8 h TTL, hashed token, stored with principal/email/groups/policy, `rc_session` cookie), revocable via `DELETE /admin/sessions/:id`, `DELETE /admin/sessions`, or logout. Browser dashboard login for local accounts uses the separate `relay_user_session` cookie created at `/login`; there is no master-derived dashboard cookie, and `/admin/login` returns `410` (master-key browser login removed).

### E7 — MDM / bootstrap deployment guidance
**Status:** Done · **Complexity:** small (docs)

- Document managed keys: `inferenceProvider: gateway`, base URL **without `/v1`** (HTTPS or loopback), credential kind, auth scheme, OIDC JSON string, `inferenceModels`, `inferenceStreamIdleTimeoutSec`, `inferenceSessionLifetimeSec`.
- `deploymentMode: 3p` + `disableDeploymentModeChooser: true` to prevent fallback.
- Static gateway key is MDM/bootstrap only (Admin Console cannot store secrets).
- Document the “Test connection” behavior (real inference probe, may call `/v1/models` first). **Done** — see “Test connection behavior” in [docs/claude-desktop-mdm.md](./claude-desktop-mdm.md).

**Implemented:** [docs/claude-desktop-mdm.md](./claude-desktop-mdm.md) covers static key, helper-script, OIDC, and interactive profiles, base-URL rules, `deploymentMode: "3p"`, the central 3P bootstrap config server (`/desktop/bootstrap` + minimal per-device snippet), session/model settings, IdP/policy setup, MCP/tools boundaries, a rollout checklist, and Relay's provider “Test connection” probe behavior.

### E9 — Portable base64 desktop setup config
**Status:** Done (bundle generation, validation, and local applier CLI) · **Complexity:** small/medium

- Generate a portable base64 bundle from **Settings → Desktop setup config** or `POST /admin/desktop-config`; `POST /admin/desktop-config/decode` validates one.
- Supports credential kinds `static` (existing inference client key or `create_key` minting), `helper-script`, `interactive`, and `external-idp`; `models` selection (`all`/`visible`/list); optional base URL override; model entries built from `/v1/models` with Claude-safe IDs, `behavesAs` tier mapping, and `supports1m`.
- Bundle format `relay-desktop-config` v1 contains `baseUrl`, `credentialKind`, `modelCount`, and a strictly whitelisted `profile` for Claude Desktop's 3p managed profile. `src/desktop-config.ts` exports `encodeDesktopConfig`, `decodeDesktopConfig`, and `mergeDesktopProfile` (preserves unrelated keys, clears stale credential fields).
- **Applier CLI:** `scripts/apply-desktop-config.mjs` (exposed as `relay-apply-desktop-config`/`relay-router` bin and `bun run apply-desktop-config`) decodes and validates a bundle, resolves Claude Desktop's `Claude-3p` user-data/configLibrary path (with `CLAUDE_USER_DATA_DIR`/explicit overrides), merges the profile into `configLibrary/<profile-id>.json` preserving unrelated keys, updates `_meta.json` (`appliedId` + entries), and sets `deploymentMode: "3p"` in `claude_desktop_config.json`. Supports `--from-file`, `--stdin`, `--dry-run`, `--json`, `--name`; writes atomically with owner-only permissions and never prints the bundle or secrets. Base64 is not encryption; bundles with keys are secrets.

### E8 — Managed settings / MCP / skills delivery
**Status:** Done via supported 3P gateway surfaces · **Complexity:** large

- Central org-wide policy in Relay (`src/enterprise-policy.ts`, Dashboard → Enterprise, `GET/POST/DELETE /admin/enterprise-policy`) controls managed MCP servers (http/sse/stdio, headers/env, toolPolicy, defaultState, timeout), local-MCP restrictions (`disableLocalMcpServers`, `allowManagedMcpServersOnly`), skills (`disableBundledSkills`, `disableSkillShellExecution`, `skillOverrides`), plugin toggles (`userPluginMarketplacesEnabled`, `userPluginUploadsEnabled`), raw Claude Code managed settings (`permissions`, `env`, `hooks`, `enabledPlugins`, `extraKnownMarketplaces`, allowed/denied MCP servers, …), and whitelisted Desktop profile extras (`orgPluginSettings`, `allowedPluginMarketplaces`, `overrideClaudeCodeSettings`, etc.).
- **Claude Code / Code sessions:** `GET <gateway>/managed/settings` (ETag/304, `no-store`) returns `{settings}` in the Claude Code managed-settings shape (`.mcp.json`-shaped `managedMcpServers` keyed by name with `type`), so sessions pull central policy automatically. Managed config delivery is an explicit credential capability: the master key, admin-scope client keys and OIDC admin principals are always allowed; an inference client key must be created or patched with `config_delivery: true` (admin UI *Allow managed config delivery*), otherwise `/managed/settings` and `/managed/desktop-profile` return `403 permission_error` ("credential is not authorized to read managed configuration"). This keeps a shared inference key from exfiltrating the org policy (which may embed MCP headers/env and `claudeCodeSettings.env` secrets).
- **Claude Desktop 3P bootstrap config server:** Dashboard → Enterprise → **Desktop bootstrap server (3P)** (`GET/POST /admin/bootstrap-config`, `src/desktop-bootstrap.ts`) stores the delivered profile config (credential kind `interactive`/`external-idp`/`helper-script`/`static`, model scope, base URL, timeouts, write-only static key, rotate-once `relay-boot-…` token) and serves `GET <gateway>/desktop/bootstrap` — the flat 3P managed config document (inference/gateway settings, models, deployment flags, and derived enterprise policy: `managedMcpServers`, skills/plugins, `claudeCodeSettings`, Desktop overrides). Supports ETag/304, `no-store`. Authorization: with `require_token: true` (default) the `X-Relay-Bootstrap-Token` header **or** an admin credential (master key, admin-scope client key, OIDC admin) is accepted — an inference client key is never accepted, even with `config_delivery`; with `require_token: false` the endpoint is open. `POST /admin/bootstrap-config/test` (**Test as device**) simulates a device fetch (token verification, profile build) and returns `{ok, status, tokenAccepted, profileKeys, modelCount, credentialKind, baseUrl, warnings}` without an HTTP loopback. Devices only need a minimal local bootstrap snippet (`deploymentMode: "3p"`, `disableDeploymentModeChooser`, `bootstrapEnabled`, `bootstrapUrl`, `bootstrapHeaders`, `trustBootstrapDelivery: true`), deployed once via MDM/script; Desktop re-fetches and applies centrally.
- **Bundles/offline:** the same derived Desktop managed-profile keys are also embedded in generated Desktop setup bundles (`/admin/desktop-config`) and served at `GET <gateway>/managed/desktop-profile` for MDM/CLI/offline applier flows (same config-delivery capability check as `/managed/settings`).
- **Boundary:** the minimal local bootstrap snippet still has to be placed on each device once (Relay cannot lift Desktop's local config-file/A2A boundary), and bootstrap-delivered MCP URLs follow Desktop's URL hygiene rules (HTTPS/non-loopback in packaged builds).

---

## 2. Tools and MCP in gateway mode

Reality check: **the Gateway panel does not define tools/MCP**. The gateway only sees inference traffic.

### T1 — Tool-use pass-through
**Status:** Done · **Complexity:** small

- Forward `tools`, `tool_choice`, `strict`, `defer_loading`, `tool_reference`, and `anthropic-beta` verbatim.
- Tool search (`tool-search-tool-2025-10-19`) is on by default on gateway deployments; the client retries without it on 400/422. **Any other status (e.g. 403) breaks the conversation** until `toolSearchEnabled: false`.
- Never rewrite `tool_use` IDs (Auto-mode verdicts depend on them).

**Verified:** integration test confirms native pass-through forwards `tools` (including `strict`, `defer_loading`, `tool_reference`), `tool_choice` (including `disable_parallel_tool_use`), and all `anthropic-*` headers (including `anthropic-beta`) byte-for-byte. OpenAI-translated upstreams keep tool-call IDs unchanged through `translate.ts`/`stream.ts`.

### T2 — Server-side tools
**Status:** Done · **Complexity:** medium

- `web_search` is a server-side tool: native Anthropic upstreams receive it unchanged and execute it themselves.
- Web Fetch is client-side and can be replaced by an MCP server via `replacesBuiltinTools`.
- If Auto-mode server checks are enabled: accept `safeguards` (unknown keys included), return `safeguard_results`, pass `anthropic-beta: dangerous-tool-use-2026-09-03`, keep IDs unchanged (native Anthropic upstream contract; see below for the translated-upstream boundary).

**Implemented:** native Anthropic pass-through forwards server-side tool entries, `safeguards` (including unknown nested keys), `anthropic-*` beta headers, response `safeguard_results`, and server/client tool IDs byte-for-byte. OpenAI-compatible upstreams get gateway-side `web_search` execution in `src/server-tools.ts`: `web_search*` tool definitions are converted to synthetic OpenAI function tools, the model's calls are intercepted, searches run through a configurable backend (`WEB_SEARCH_PROVIDER=auto|builtin|duckduckgo|searxng|brave|tavily|custom|none`; auto precedence: `custom` endpoint → `searxng` → `brave` → `tavily` → keyless **builtin** DuckDuckGo HTML with Lite fallback; `SEARXNG_URL`, `BRAVE_SEARCH_API_KEY`, `TAVILY_API_KEY`, `WEB_SEARCH_ENDPOINT`/`WEB_SEARCH_API_KEY`, builtin endpoint overrides; default max uses 5 / cap 20), domain allow/block filters are enforced (trailing-dot hosts normalized; only `http(s)` result URLs accepted), and the response/SSE stream emits Anthropic `server_tool_use` + `web_search_tool_result` blocks with `srvtoolu_*` IDs, `usage.server_tool_use` counters, and accumulated token usage. Both non-streaming and streaming loops are supported, `max_uses` is enforced (`max_uses_exceeded`), missing backends return a `web_search_tool_result_error` (`unavailable`) so the model can still answer, and client tools/IDs are preserved. Client/server tool-name collisions allocate a unique server function name (`__relay_<name>` plus numeric suffix when still taken); upstream SSE/JSON error objects are surfaced as errors (no `message_stop` on stream errors); server-tool state persists across retries/fallback attempts, while an attempt that already executed a search is not retried or failed over (avoiding duplicate searches); server-tool responses bypass the response cache; omitted upstream `usage` preserves the seeded estimate; request aborts cancel in-flight searches; replayed `server_tool_use`/`web_search_tool_result` history is folded into assistant text; and thinking is ordered before server tool blocks in JSON and suppressed after server blocks in streams. Other server tools (e.g. `web_fetch`, code execution) are still stripped for translated upstreams; server-side safeguards execution (not just forwarding) requires a native Anthropic upstream or a remote MCP connector.

### T3 — MCP configuration boundary
**Status:** Done (documented) · **Complexity:** n/a

- MCP servers are configured in Claude Desktop (`managedMcpServers`: `http`/`sse`/`stdio`, `toolPolicy` allow/ask/blocked), org plugins, or user extensions.
- Relay hosts a dual-protocol web-search endpoint (`/mcp/web-search`, MCP JSON-RPC + Claude Desktop built-in Web Search custom provider) backed by its configured search provider; the web-search **Expose as enterprise Web search** toggle syncs Claude Desktop's built-in `server: "websearch"` connector (custom provider, auto tokenized URL) and derives a managed HTTP MCP entry for Claude Code.
- Per-MCP-server `headersHelper` is separate from the inference credential helper.
- Document this clearly so operators don't expect arbitrary gateway-side MCP configuration beyond Relay's hosted web-search MCP.

---

## 3. Model discovery & client compatibility

| ID | Item | Status | Notes |
| --- | --- | --- | --- |
| D1 | Claude-only ID filtering | Done | Normalize aliases to lowercase `[a-z0-9-]`; IDs contain `claude`. |
| D2 | `anthropic_family_tier` / `is_family_default` | Done | Configurable alias tier; real Claude models win defaults. |
| D3 | `supports_1m` / `max_input_tokens ≥ 1e6` | Done | Emitted from discovery. |
| D4 | Discovery timeout / no redirects | Done | Keep `/v1/models` fast and non-redirecting. |
| D5 | `display_name` / `description` | Done | Passed through from discovery. |
| D6 | `/v1/models` pagination params | Done | Optional `limit` (≤1000), `after_id`, `before_id`; no params returns the full list; `has_more`/`first_id`/`last_id` reflect the page. |

---

## 4. Enterprise operations

| ID | Item | Status | Notes |
| --- | --- | --- | --- |
| O1 | Group → model enforcement | Done | Server-side in `/v1/models` and `/v1/messages` (see E5). |
| O2 | Per-user spend / budgets | Done | Key budgets + OIDC policy `budget_usd`/`budget_period`; over-budget returns `402 billing_error`. |
| O3 | Audit / telemetry | Done | Request logs persist `key_id=oidc:<subject>` (derived `oid`/`sub`), `key_name`, `principal_sub`, `principal_email`, `principal_groups`, `policy_name`; `/metrics`; audit table (`audit_events`, `/admin/audit`, Settings → Auth audit); optional OTLP/HTTP JSON trace export (`src/otel.ts`) with W3C `traceparent`, 5 s / 64-span batching, 1024-span cap, deterministic sampling, and principal/policy span attributes. |
| O4 | OIDC login audit | Done | `audit_events` records OIDC sign-in success/denied/failure, admin login/logout, device authorize/approve/deny, token issuance/refresh, and revocation with principal, email, groups, policy, detail, and IP. |
| O5 | Session revocation | Done | External-IdP dashboard SSO sessions (`rc_session`) are server-side, hashed, expiring, listed at `GET /admin/sessions`, and revocable individually, in bulk, or on logout; local dashboard logins (`relay_user_session`) are revoked by `/logout` and by password/status changes; `POST /admin/oauth/revoke-all` revokes every device-flow key and refresh token. Master-key browser sessions no longer exist (master-key login removed; `/admin/login` returns `410`). |

---

## 5. Explicit non-goals

- Reverse-engineering Claude Desktop/Claude Code binaries, auth internals, or protection mechanisms.
- Rebranding or cloning Claude/Claude Code (“Open Claude”); Relay stays our product name and UI.
- Treating a gateway sticky token as proof of client identity (Desktop signs in without a client ID; `User-Agent` is not identity).
- Multi-tenant OIDC in one instance (Anthropic's gateway supports one issuer per instance; we should match or document a different model deliberately).

---

## 6. Research notes (condensed)

### Credential kinds
| Kind | Who authenticates | Gateway requirement |
| --- | --- | --- |
| Static API key | Shared secret | Accept `x-api-key`/Bearer. |
| Helper script | Local executable | Accept printed token; honor TTL/refresh context. |
| Interactive sign-in (no OIDC) | Gateway as AS | RFC 8414 metadata + RFC 8628 device flow + `/device` + token/refresh. |
| Identity provider sign-in (OIDC) | External IdP | Public PKCE client; validate JWKS/iss/**aud**; map claims/groups → models. |

### Key facts
- Base URL must not include `/v1`; Desktop appends `/v1/messages` and `/v1/models`.
- Static/helper use the auth scheme; interactive/OIDC always Bearer.
- OIDC tokens are forwarded verbatim; claims (e.g. `groups`) must be enabled at the IdP.
- Google Workspace cannot be the IdP for the Desktop PKCE flow (needs client secret).
- Claude Code discovery reads `id`, `display_name`, `description`; keeps IDs containing `claude`/`anthropic`; 3 s timeout; redirects fail.
- Desktop discovery additionally reads `anthropic_family_tier`, `is_family_default`, `supports_1m`/`max_input_tokens`.
- Gateway must forward upstream error bodies unchanged (compaction/retry depends on the wording).
- Test connection performs a real inference probe (and may call `/v1/models` first).
- MCP is client/managed-config side; no gateway-level general tool registry.

### Sources
- Claude Desktop 3P gateway: https://claude.com/docs/third-party/claude-desktop/gateway
- Desktop configuration reference: https://claude.com/docs/third-party/claude-desktop/configuration
- Credential helper: https://claude.com/docs/third-party/claude-desktop/credential-helper
- Configuration changelog: https://claude.com/docs/third-party/claude-desktop/configuration-changelog
- Models / effort: https://claude.com/docs/third-party/claude-desktop/models
- Admin Console: https://claude.com/docs/third-party/claude-desktop/admin-console
- Extensions / MCP: https://claude.com/docs/third-party/claude-desktop/extensions
- Web tools: https://claude.com/docs/third-party/claude-desktop/web-tools
- Telemetry: https://claude.com/docs/third-party/claude-desktop/telemetry
- LLM gateway protocol (Claude Code): https://code.claude.com/docs/en/llm-gateway-protocol
- Claude apps gateway: https://code.claude.com/docs/en/claude-apps-gateway
- Claude apps gateway config (OIDC, policies, MCP): https://code.claude.com/docs/en/claude-apps-gateway-config
- RFC 8252 (native apps), RFC 7636 (PKCE), RFC 8628 (device flow), RFC 8414 (AS metadata)
- Community, tested against the app: https://agentgateway.dev/docs/standalone/latest/integrations/llm/clients/claude-desktop/

---

## 7. Hardening, operations & onboarding (implemented)

Everything in this section is implemented in `src/` and exercised by the test
suite (`bun test --parallel=1`; shared SQLite means the suites run serially).
Coverage is broad but not exhaustive: the dashboard HTML, server wiring in
`src/index.ts`, and the PostgreSQL worker are checked indirectly rather than by
dedicated unit tests.
§1–§4 are the research-driven features; this section records the follow-up
security, correctness, and operability work.

### Security & behavior hardening — Done

- **Managed config delivery is an explicit capability.** `api_keys.config_delivery`
  (admin UI *Allow managed config delivery*; `POST /admin/keys`
  `config_delivery`/`configDelivery`; `PATCH /admin/keys/:id`) gates
  `/managed/settings` and `/managed/desktop-profile`. Master key, admin-scope
  client keys, and OIDC admin principals are always allowed; an inference key
  without the flag gets `403 permission_error`
  (`credential is not authorized to read managed configuration`).
  `GET /desktop/bootstrap` accepts the bootstrap token, or an admin credential
  only when `require_token` is true — an inference key is never accepted there.
  Rationale: the policy document can embed secrets and org security settings, so
  a chat key must not be able to fetch it.
- **OAuth token endpoint hardening.** Per-IP rate limits
  (`/oauth/device_authorization` 30/min, `/oauth/token` 120/min →
  `429 {"error":"slow_down", "retry_after":N}` + `Retry-After`),
  failure-audit sampling (at most one `oauth.token` failure row per IP per
  minute), refresh-token reuse detection that revokes the whole family and its
  linked access keys, family-wide revocation on refresh/access revocation, and
  the absolute 30-day family lifetime (see §E3).
- **Outbound fetch hardening.** Provider discovery (`/models`, Ollama
  `/api/tags`), inference dispatches, `count_tokens`, OIDC discovery/token/JWKS
  fetches, and OIDC login exchange all use `redirect: "manual"` — a `3xx` is an
  error, never a hop, so credentials can't leak to a redirect target. OIDC
  endpoints must be HTTPS (`must use https`); loopback HTTP is allowed for
  local dev. Provider URLs are validated.
- **Secret-at-rest diagnostics.** Startup (`store.warnAboutSecretEncryption`)
  reports plaintext provider credentials **and** settings-backed secrets
  (`desktop_bootstrap_config.api_key_encrypted`,
  `desktop_bootstrap_config.token_encrypted`, `oidc_config.clientSecret`) and
  warns when encrypted values cannot be decrypted because
  `ROUTER_ENCRYPTION_KEY` is missing. Only counts and setting names are logged —
  never secret material.
- **Key resolution cache.** Client key prefix lookups are cached for 30 s with
  local invalidation on create/update/revoke/rotate/config-delivery changes, so
  the hot path avoids a DB read per request while cross-instance revocations
  still apply within the TTL.
- **Stream correctness.** `STREAM_IDLE_TIMEOUT_MS` (default `120000`, `0`
  disables) aborts a stream whose upstream goes idle; `MAX_SSE_BUFFER_BYTES`
  (default 16 MiB) caps the residual SSE buffer; and a clean EOF without
  `message_stop` / `finish_reason` / `[DONE]` is now an error (`upstream stream
  ended unexpectedly`) instead of a silent truncated success. All SSE paths
  (OpenAI-translated, Anthropic passthrough, server-tools, OpenAI ingress)
  enforce the buffer cap and backpressure, emit a protocol `error` frame, and
  mark the request log `ok = 0`. `/metrics` counts `relay_stream_errors_total`.

### Key lifecycle — Done

- `POST /admin/keys` accepts `allowed_models`, `denied_models`, `expires_at`/
  `expiresAt` (or `expires_in_days`), `budget_usd`/`budget_period`, `rpm`, and
  `config_delivery` (snake_case or camelCase).
- `PATCH /admin/keys/:id` validates and applies partial updates (name, model
  allow/deny globs, expiry, config delivery, budget, rpm) for non-revoked keys,
  and refreshes the resolver/budget caches immediately.
- `POST /admin/keys/:id/rotate` replaces the secret and returns it **once**; the
  old secret stops working immediately (cache invalidated). The **Clients** UI
  has Edit and Rotate actions.
- Per-key `rpm`: `0` falls back to the global `RATE_LIMIT_RPM`; a positive value
  overrides it. Exceeding either returns `429 rate_limit_error` with
  `Retry-After`.
- Durable budgets: `key_spend_ledger` (buckets `total`, `daily:YYYY-MM-DD`,
  `monthly:YYYY-MM`) is updated inside the same transaction as the request log
  insert, and `checkBudget` reads it instead of summing `logs` — so pruning or
  clearing logs no longer resets recorded spend. `backfillKeySpendLedger()`
  seeds the table once from existing logs (idempotent marker), with a `force`
  path for repair.
- Cache-token pricing: `pricing.computeCost` accepts a usage object with
  `cacheRead`/`cacheCreation` (or raw Anthropic
  `cache_read_input_tokens`/`cache_creation_input_tokens`). Cache reads/writes
  default to **0.1×** and **1.25×** the input rate
  (`CACHE_READ_INPUT_MULTIPLIER`, `CACHE_WRITE_INPUT_MULTIPLIER`), with
  per-model overrides `cacheReadUsdPerMtok` / `cacheWriteUsdPerMtok`
  (`cache_read_usd_per_mtok` / `cache_write_usd_per_mtok` also accepted).
  Cache tokens are priced additively (never double-counted as input).

### Onboarding, discovery & access tooling — Done

- **Onboarding readiness:** `GET /admin/onboarding` returns `ready`,
  `completed`/`total`, `requiredCompleted`/`requiredTotal`, the six `steps`
  (`provider`, `models`, `client_key`, `claude_exposure`, `desktop_delivery`
  [optional], `first_request`) with `done`/`detail`/`target`, and supporting
  counts for providers, catalog, keys, exposure, desktop delivery, and
  first-request. The dashboard Overview renders it as the **Get started** card.
- **Model request map:** `GET/POST /admin/model-map` (settings key
  `model_request_map`) stores up to 2000 admin-defined `alias → target`
  entries. Aliases are lowercased and matched case-insensitively; both sides are
  validated (`[A-Za-z0-9._:/@-]+`, reserved keys rejected). At request time an
  exact catalog ID (or upstream ID) wins over a map entry; mapped targets still
  respect the hidden flags, key allow/deny globs, and OIDC policy, and are
  rejected with 404/403 accordingly. The response echoes the requested model;
  logs record `model` (requested) and `upstream_model` (target); pricing uses
  the target. Unmapped names pass through unchanged. Settings card: **Model
  request map**.
- **Access explainer:** `POST /admin/access/explain` with either `key_id` or
  OIDC `email`/`groups`, plus `model`/`models`, returns `identity`, `key`
  metadata or status, the matched `policy` (or `defaultDeny` with
  `reason: "no_matching_policy"`), and per-model `verdicts` (`allowed`,
  `status`, `visible`, `hidden`, `reasons`, `mappedTo`). It shares enforcement
  helpers so explanations match `/v1/models` and `/v1/messages`. Enterprise
  card: **Access explainer**.
- **Bootstrap test-as-device:** `POST /admin/bootstrap-config/test` with an
  optional `{token}` simulates `GET /desktop/bootstrap` (same token check and
  profile build) and returns `{ok, status, tokenAccepted, profileKeys,
  modelCount, credentialKind, baseUrl, warnings}` — plus warnings for non-HTTPS
  or loopback base URLs, missing `PUBLIC_URL`, `require_token=false`, missing
  token, inactive/expiring static keys, and zero models. Enterprise button:
  **Test as device**.
- **Spend/blocked breakdown:** `GET /admin/stats/breakdown?hours=…&group_by=key|policy|model`
  (hours 1–720, default 24; default group `model`; max 100 rows) returns rows
  with `requests`, `errors`, `cost_usd`, `total_tokens`, `blocked_402`,
  `blocked_403`, `success_rate`, plus `blocked: {budget, policy}` totals.
  Admin self-test rows (`/admin/test`) are excluded. Analytics card: **Spend &
  blocked breakdown**.

### Operations: backups, readiness, maintenance — Done

- **Online backups:** `GET /admin/backups`, `POST /admin/backups`
  (optional `{label}`), `DELETE /admin/backups/:name`, and the CLI
  `bun run scripts/backup.ts [--label <text>] [--list]`. Snapshots are taken
  with `VACUUM INTO` (consistent while the server runs), walk a temp file,
  verify `PRAGMA integrity_check`, then rename into `DATA_DIR/backups` with
  restricted permissions. Names are strictly validated (no traversal, only
  `relay-*.sqlite`), metadata never exposes absolute paths, and retention keeps
  the newest `BACKUP_RETENTION_COUNT` (default `7`; `0` disables pruning).
  Restore is intentionally manual (stop process, copy snapshot over
  `router.db`, delete `-wal`/`-shm`, start) and the API returns the hint.
- **Readiness:** `/readyz` checks the database answers `SELECT 1` **and** a
  non-destructive write probe (`BEGIN IMMEDIATE` + `ROLLBACK` with a fast-fail
  busy timeout, plus a write-access check on `DATA_DIR`), returning `503` with
  `checks: {database, writable}` when unwritable. The Docker image and compose
  healthchecks now poll `/readyz` instead of `/health`.
- **Container hardening & CI:** compose runs with a read-only root filesystem,
  `tmpfs: /tmp`, `no-new-privileges`, `cap_drop: ALL`, JSON-file log rotation
  (`max-size 10m`, `max-file 3`), and the existing 20 s stop grace period. CI
  builds the image, runs a container smoke test under those restrictions
  (waits for `/readyz`, then `docker stop` and asserts exit code 0), and
  typechecks the backup/perf tests and scripts via `tsconfig.tests.json`. The
  test command is `bun test --parallel=1` (suites share one SQLite database).
- **Incremental rollups:** normal maintenance (`pruneLogsChunked` every 6 h,
  plus the deferred initial run) deletes logs in chunks and subtracts the
  deleted rows from `log_rollups` / `key_usage_rollups` inside the same
  transaction, so rollups stay consistent without a full rebuild; the audit cap
  is chunked as well. `rebuildRollups()` remains only for upgrades/repair
  (marker-guarded one-time backfill).

### Observability — Done

- **Metrics:** `relay_client_requests_total{model,status}` counts client
  requests, while `relay_upstream_attempts_total{provider,model,status}` counts
  every upstream attempt (retries and fallbacks included);
  `relay_inflight_requests`, `relay_concurrency_rejected_total`,
  `relay_stream_errors_total{kind}`, `relay_stream_bytes_total{direction}`,
  `relay_request_duration_seconds` (histogram, `model` + `stream` labels),
  cache gauges, and circuit-breaker state/failure gauges.
- **Traces:** the OTel request span stays open until a streaming response body
  finishes, and each upstream attempt gets a child span
  (`upstream attempt`, with `relay.upstream.provider`, `relay.upstream.model`,
  `relay.upstream.duration_ms`). A truncated/failed stream exports the request
  span as failed with `relay.stream.error=true`.
- **Logs SSE:** `GET /admin/logs/stream` supports an `after` query cursor and
  the standard `Last-Event-ID` header (`after` wins when both are valid;
  invalid cursors are ignored rather than wedging the stream), backfills missed
  rows (up to a 500-row batch) before going live, sends `id:` on every `log`
  frame, and emits a `ready` frame with `retry: 3000` so `EventSource`
  reconnects promptly. The dashboard reconnects losslessly, supports keyboard
  log-detail navigation, and gives charts accessible summaries.

### Explicitly still deferred

- **Applier distribution (done):** the standalone desktop applier is published
  to npm as
  [`relay-apply-desktop-config`](https://www.npmjs.com/package/relay-apply-desktop-config)
  (`npx` / `bunx relay-apply-desktop-config`) and attached as a single-file
  `apply-desktop-config.mjs` asset to the
  [v0.1.0 GitHub release](https://github.com/Arnost55/relay-router/releases/tag/v0.1.0);
  from a checkout it remains `bun scripts/apply-desktop-config.mjs`. The
  unscoped `relay-router` npm name is an unrelated third-party package — do not
  use it for the applier or the gateway.
- **Multi-tenant OIDC in one instance:** unchanged non-goal (one issuer per
  instance, as in §5).
- **Shared model catalog and rate-limit counters:** the model catalog and
  per-key rate-limit counters can be shared via Redis/Valkey. Device-flow state
  is stored in the shared database (`device_flow_*` tables).
- **Multi-instance budgets/spend/billing:** the SQLite spend ledger and budgets
  are per-instance; there is no cross-replica ledger or billing-grade invoice.
  PostgreSQL shares the ledger/table rows, but spend/budget and key caches are
  still process-local for a few seconds, and there is no billing-grade invoice.

---

## 8. Implemented: PostgreSQL datastore & built-in OIDC Provider

Both features were added after the §1–§7 roadmap items. Detailed guides:
[postgres.md](./postgres.md) and [oidc-provider.md](./oidc-provider.md).

### PostgreSQL datastore — Done

- **Selection:** `DATABASE_URL` switches from SQLite (`DATA_DIR/router.db`,
  unchanged default) to PostgreSQL (`postgres://user:pass@host:5432/relay`,
  libpq parameters like `?sslmode=require` accepted). Startup logs the active
  datastore with the password redacted.
- **No new dependency, no call-site rewrite:** the codebase stays on the
  synchronous `bun:sqlite`-shaped facade (`src/db.ts`). In PostgreSQL mode a
  `SharedArrayBuffer`/`Atomics` bridge (`src/pg-sync-bridge.ts`) drives a Worker
  thread (`src/pg-worker.ts`) that owns Bun's built-in `Bun.SQL` client with
  one connection (`max: 1`), so explicit `BEGIN`/`COMMIT`/`ROLLBACK`
  transactions share a session and queries remain synchronous.
- **Automatic schema + migrations:** `src/sql-dialect.ts` holds PostgreSQL DDL
  mirroring the SQLite schema (`BIGSERIAL` ids, `DOUBLE PRECISION` for
  money/cost, same composite keys, indexes), idempotent
  `ADD COLUMN IF NOT EXISTS` migrations, and portable OIDC Provider tables.
  On startup Relay applies schema, migrations, and indexes.
- **SQL translation:** `?` → `$1, $2, …` (respecting strings/identifiers/
  comments, validating placeholder counts), scalar `MAX(0, x)` →
  `GREATEST(0, x)`, `RETURNING id` appended for `logs`/`audit_events` inserts
  on the `run` path so `lastInsertRowid` matches SQLite, PRAGMAs stripped and
  SQLite WAL/optimize maintenance skipped. BigInt results normalize to numbers
  in the safe range and decimal strings above it.
- **Operations:** `/readyz` uses `SELECT 1` and a `BEGIN`/`ROLLBACK` write probe
  (no `DATA_DIR` check); `docker-compose.postgres.yml` runs PostgreSQL 16 with
  a persisted volume plus the hardened read-only Relay container. Online
  `/admin/backups` is SQLite-only — POST returns the unsupported error with
  `pg_dump`/managed-backup/PITR guidance, GET lists `[]`, DELETE returns `404`.
  Each process has one connection and process-local caches/state (catalog,
  settings/pricing/key/spend caches, response cache, breakers, cooldowns,
  OIDC key cache, in-process rate-limit buckets); persistent
  rows are shared.
- **Tests:** `test/postgres-dialect.test.ts` (translator/schema) and
  `test/pg-sync-bridge.test.ts` (bridge mechanics against Bun.SQL's in-memory
  SQLite adapter; optional live PostgreSQL test gated by `TEST_DATABASE_URL`,
  skipped by default and not run in CI).

### Built-in OIDC Provider & local accounts — Done

- **Provider surface:** discovery `/.well-known/openid-configuration`, JWKS at
  `/oauth/jwks` and `/.well-known/jwks.json`, `/oauth/authorize` + consent
  `POST /oauth/authorize/decision`, `/oauth/token` (authorization_code and
  refresh_token grants, sharing the endpoint with the RFC 8628 device flow),
  `/oauth/revoke`, `/oauth/userinfo`, local pages `/login`, `/logout`,
  `/register`, `/waitlist`, `/account`.
- **Tokens and crypto:** ES256 (ECDSA P-256) signing keys auto-generated on
  first use and persisted in `oidc_provider_keys` (private JWK encrypted with
  `ROUTER_ENCRYPTION_KEY` when set); multi-key public JWKS; scopes `openid
  profile email groups offline_access`; claims `sub`, `email`,
  `email_verified` (always false), `name`, `preferred_username`, `groups`,
  `roles`. Mandatory PKCE `S256`; confidential clients authenticate via HTTP
  Basic or `client_secret_post`, public clients have no secret; authorization
  codes are single-use and bound to client + redirect URI + PKCE (10 min
  default); refresh tokens rotate in families and replay revokes the family
  (30-day family/token defaults); consent requests are 10-minute single-use and
  session/user bound.
- **Local accounts:** `users` with Argon2id passwords (`Bun.password`), unique
  email, optional username/display name, `active`/`disabled` status; `roles`
  with seeded `admin`/`member` and custom slugs/permissions; `groups` and
  memberships. That `relay_user_session` cookie **is** the browser dashboard
  login for a local admin (sign in at `/login`); it is separate from the
  master key (API/bootstrap/header-only — `/admin/login` returns `410`) and from
  the external-IdP dashboard SSO `rc_session` cookie. Sessions are hashed,
  expiring (8 h default), cookie HttpOnly/SameSite=Lax, and invalidated on
  password/status changes.
- **Registration controls:** default mode `invite_only`, also `open`,
  `waitlist`, `closed`; allowed/blocked email domain lists; default role/groups;
  public waitlist toggle with optional auto-approve; invite links (hashed,
  shown-once token, optional email binding, expiry, `max_uses`, role/group
  overrides, bypass mode/domain restrictions but not duplicate email);
  per-IP fixed-window limits (login 30/min, register 10/min, waitlist 30/min).
  No email verification: invites/waitlist approvals and admin-created users are
  the trust boundary; password-reset email is the only outbound mail (see the
  next subsection).
- **Admin API + dashboard:** `/admin/oidc-provider/config`,
  `/admin/registration-policy`, `/admin/users` (+ `/:id`), `/admin/groups`,
  `/admin/roles`, `/admin/invites`, `/admin/waitlist`,
  `/admin/oidc-clients` (+ `/:id`, `/:id/rotate-secret`) with validation and
  safety rules (last-admin protection `409 last_admin`, seeded roles protected
  `409 system_role`, hashes never returned, client secrets/invite tokens shown
  once). Dashboard **Identity** view exposes OIDC Provider, Registration
  restrictions, Users, Groups, Roles, Invites, Waitlist, and OIDC clients
  cards plus links to
  the public pages.
- **Naming / coexistence:** this is the **OP** side (Relay issues tokens for
  local users). The existing OIDC **relying party** (`OIDC_ISSUER`, … for
  external IdPs and dashboard SSO) is unchanged and separate; both can coexist.
- **Tests:** `test/oidc-provider.test.ts` covers discovery/JWKS, provider
  disable, roles/groups/users/invites/waitlist/clients admin flows, registration
  modes/domains/invites/waitlist/auto-approve, login/sessions/admin
  authorization/open-redirect and rate limits, authorization-code + PKCE +
  refresh + userinfo, confidential/public client auth, error cases, consent
  denial, revoke, and sign-out. `test/password-reset-2fa.test.ts` covers the
  features below.

### Local account security: SMTP password reset & TOTP 2FA — Done

- **SMTP password reset:** `GET/POST /forgot-password` and
  `GET/POST /reset-password` with a built-in, dependency-free SMTP client
  (`src/smtp.ts`: `node:net`/`node:tls`, STARTTLS/implicit TLS/plain, AUTH
  PLAIN/LOGIN, header-injection guards). Configuration is environment-only:
  `SMTP_HOST` (enables), `SMTP_PORT`, `SMTP_TLS` (`starttls` default / `tls` /
  `none`), legacy `SMTP_SECURE`, `SMTP_USER`/`SMTP_PASS`, `SMTP_FROM`,
  `SMTP_REPLY_TO`, `SMTP_TIMEOUT_MS`, `SMTP_REJECT_UNAUTHORIZED`.
  `/forgot-password` is limited to 5/min per IP, returns `400 invalid_email`,
  `503 email_not_configured` when SMTP is unset, and an otherwise generic `202`
  for unknown, disabled, and existing accounts (no account enumeration). Reset
  tokens (`relay-reset-…`) are stored only as SHA-256 hashes, expire after 30
  minutes, are single-use (atomic consume before the write), and never appear in
  logs or audit rows. A successful reset revokes sessions and OIDC
  refresh/codes/requests, deletes remaining reset tokens, and **preserves 2FA**.
  `/reset-password` is limited to 10/min per IP and validates an optional
  confirmation field. Admin password change/disable clears reset tokens; user
  deletion cascades reset tokens, recovery codes, and 2FA challenges.
- **TOTP two-factor authentication:** enrollment from `/account/2fa/setup`
  (authenticator app, base32 secret + `otpauth://` URI, no QR asset), 6-digit
  confirmation, and ten one-time recovery codes shown once and stored hashed.
  Secrets are encrypted at rest (`encryptSecret`). Login with 2FA enabled
  creates a hashed `two_factor_challenges` row plus a short-lived HttpOnly
  `relay_2fa_challenge` cookie (300 s, max 5 attempts) and issues the session
  only after a valid TOTP (±1 step, replay-prevented by the monotonic
  `totp_last_used_step`) or an unused recovery code. Disable and regenerate
  require the account password. `DELETE /admin/users/:id/2fa` resets 2FA,
  recovery codes, and challenges (audit `oidc.user.2fa_reset`); user views
  expose only `two_factor_enabled`. Audit events: `oidc.2fa.enable`,
  `oidc.2fa.disable`, `oidc.2fa.recovery_codes`, and `oidc.login` with detail
  `2fa`. Tables `password_reset_tokens`, `user_recovery_codes`, and
  `two_factor_challenges` plus TOTP columns on `users` are created/migrated on
  both SQLite and PostgreSQL. Dashboard **Identity → Users** shows 2FA status
  with a Reset 2FA action; the provider card links to `/forgot-password` and
  notes that SMTP is configured by environment variables.
- **Tests:** `test/password-reset-2fa.test.ts` exercises TOTP/recovery helpers,
  SMTP transport against a **fake in-process SMTP server** (AUTH PLAIN/LOGIN,
  injection rejection, unconfigured behavior), the full emailed single-use reset
  flow with revocation and no-token-in-audit assertions, generic/disabled
  responses, invalid/expired tokens, rate limits, reset-preserves-2FA, admin
  password changes clearing tokens, encrypted enrollment, replay/lockout,
  single-use recovery codes, password-gated disable/regenerate, and admin 2FA
  reset. There is no live SMTP-provider test.

### Per-user account sync, personal marketplace & bootstrap OIDC — Done

- **Scope boundary:** Relay Account Sync is Relay's own per-user sync service
  for local Relay accounts (Relay is the source of truth; no Anthropic account
  or claude.ai API is involved). Profiles are stored on Relay and served through
  Relay's native `/account-sync/profile`, `/desktop/bootstrap` (`bootstrapOidc`),
  `/managed/settings`, and the Relay-hosted marketplace. See
  [account-sync.md](./account-sync.md).
- **Profile storage and limits:** `user_sync_profiles` (SQLite + PostgreSQL;
  `user_id` PK, `instructions`, `connectors` JSON, `skills` JSON, `memories`
  JSON, `auto_capture` integer, `revision` integer, `updated_at`; cascaded on
  user delete). Limits: instructions ≤3000 chars; memories ≤100 entries × ≤500
  chars, unique, ≤64 KB total; auto_capture boolean; connectors ≤100 with
  managed-MCP validation and duplicate name rejection; skills ≤50,
  name `^[a-z0-9][a-z0-9-]{0,63}$`, unique, description ≤500, instructions
  ≤20,000, total ≤512 KB; NUL and prototype-pollution keys rejected.
- **Self-service and admin:** `/account` → **Account sync** → `GET/POST
  /account/sync` (HTML form with instructions, memories, auto-capture,
  connectors JSON, skills JSON; JSON API accepts native arrays or form fields)
  requiring the local session; JSON `{ok:true, profile}`; audit
  `oidc.account_sync.update` (no content). Admin `GET/PUT/PATCH/DELETE
  /admin/users/:id/sync` (`PATCH` merges omitted fields); audit
  `oidc.user.sync_update` (no content).
- **Bidirectional client sync:** new `account_sync` OIDC scope; provider-token
  `PUT`/`PATCH`/`DELETE /account-sync/profile` and `POST
  /account-sync/memories`; writes require `account_sync` (`403
  insufficient_scope` otherwise); `PUT`/`PATCH` support `expected_revision` and
  quoted `If-Match: "<revision>"` optimistic concurrency (`409 conflict` returns
  `current`); every save increments `revision`; `GET` returns `ETag` and
  supports `If-None-Match`.
- **Automatic memory capture & chat-based account sync (experimental, off by default):**
  gated by `chat_sync_enabled` (default `false`, toggled in **Settings → Experimental**),
  which controls prompt capture, passive tool-action capture on `/v1/messages`, and
  `relay-memory` (`/mcp/memory`). When enabled, `/v1/messages` and
  `/v1/chat/completions` requests resolved to a local user inspect the latest user
  message for explicit `remember ...` / `memory: ...` lines (max 5 per request) and
  append them when `auto_capture` is true; duplicates/invalid/over-limit entries are
  skipped; memories are delivered as bullet lines in instructions/`claudeMd`/
  `organizationInstructions`. Rule-based only (no background LLM extraction),
  ignores assistant/tool content, never logs content, failures never break
  inference.
- **Relay-hosted personal marketplace:** `GET /account-sync/marketplace.json`
  (`relay-personal`, plugin `relay-skills`, `archive` source with `sha256` and
  per-plugin `installationPreference: "auto_install"`) and
  `GET /account-sync/plugins/<sha256>.zip` (deterministic store-method zip with
  `.claude-plugin/plugin.json` + `skills/<name>/SKILL.md`, sorted names, fixed
  timestamps). Both require a valid Relay OIDC Provider Bearer access/ID token
  for an active local user whose `aud` matches an enabled OIDC client;
  `no-store`; invalid token `401`; wrong hash/no skills `404`.
- **Claude Desktop delivery:** optional `bootstrap_oidc: {clientId, scopes?}`
  in `desktop_bootstrap_config` (default scopes
  `openid profile email offline_access account_sync`); minimal snippet emits `bootstrapOidc`
  with `issuer` = public origin and omits static `bootstrapHeaders`. Register a
  public OIDC client in Identity with redirect `http://127.0.0.1/callback`.
  `/desktop/bootstrap` accepts a provider Bearer token even with
  `require_token: true` and overlays `organizationInstructions` (org prefix,
  truncated 3000) + `claudeCodeSettings.claudeMd`, `managedMcpServers` (org wins
  names), and `allowedPluginMarketplaces` (`relay-personal` entry). Static
  bootstrap token/admin path still works and returns the global profile only.
- **Claude Code delivery:** `/managed/settings` and `/managed/desktop-profile`
  accept a valid provider Bearer token as the user's own credential (no
  `config_delivery` needed) and overlay `claudeMd`, `managedMcpServers` (org
  wins), and with a bearer token `extraKnownMarketplaces["relay-personal"]`
  (`source: {source:"url", url:<origin>/account-sync/marketplace.json,
  headers:{Authorization:"Bearer <token>"}}`, `autoUpdate: true`) +
  `enabledPlugins["relay-skills@relay-personal"] = true`. Existing master/admin/
  client-key/OIDC-relying-party rules are unchanged; email-matched
  relying-party principals overlay instructions/connectors only.
- **Boundaries:** no claude.ai import/API sync; no conversations/projects/chats
  sync; automatic memory capture is explicit-command-based (no background LLM
  fact extraction); client uploads of profile/skills/memories are API-driven
  (`account_sync` scope), not client-local scraping; connector OAuth sign-ins
  stay on the device; org policy always wins conflicts; provider token in the
  Claude Code marketplace header expires with token lifetime (managed settings
  refetch expected); bootstrap static-token mode has no per-user identity;
  Desktop plugin auto-install depends on Desktop version and
  `trustBootstrapDelivery`.
- **Tests:** `test/account-sync.test.ts` covers profile validation/limits,
  self-service UI/JSON, admin sync API, marketplace/archive auth and
  determinism, Desktop/Claude Code overlays, org-policy precedence,
  provider-bearer validation (including `aud`/active user/enabled client),
  bidirectional PUT/PATCH/DELETE/conflict/scope behavior, memory append, and
  automatic inference capture; desktop bootstrap tests cover `bootstrap_oidc`
  config and minimal snippet.

### Remaining boundaries (explicit)

- No email verification and no **general** email delivery (no invitations,
  notifications, or verification mail); `email_verified` is always `false`.
  Password-reset email over SMTP **is** implemented.
- No WebAuthn/passkeys, SMS, or push-based second factors; 2FA is TOTP +
  recovery codes only.
- No SAML or SCIM; OIDC only.
- No admin signing-key rotation API (keys auto-generate; JWKS is multi-key).
- PostgreSQL live integration test is optional/gated, not in CI; no SQLite →
  PostgreSQL data migration helper; PostgreSQL backups are external
  (`pg_dump`/managed/PITR).
- Multi-instance OIDC signing-key cache and rate-limit buckets remain per
  process; device-flow state is stored in the shared database.
