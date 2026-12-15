# Planned features

Research-backed roadmap for Relay. Status values: **Done**, **Planned**, **Research complete**, **Not planned**.

Scope decisions:
- Relay is the product. We implement Anthropic's documented third-party gateway contract; we do **not** reverse-engineer proprietary auth flows or rebrand Claude/Claude Code.
- The Gateway panel only controls **inference credentials**. General tools/MCP are a separate Claude Desktop layer (see §3).

## Implementation status

- **Done:** E1 helper script · E2 OIDC SSO (API tokens + dashboard PKCE login + immutable `oid` preference) · E3 interactive device flow · E4 model discovery metadata · E5 group → model policies (allow/deny/budgets) · E6 per-user keys/sessions/attribution · E7 MDM guide + Test connection behavior · E8 central enterprise policy (managed MCP servers, skills, plugins, Claude Code settings via `/managed/settings`, **3P Desktop bootstrap config server `/desktop/bootstrap`**, + Desktop profile bundles) · E9 portable base64 desktop setup config · T1 tool pass-through · T2 server-side tools (native pass-through + gateway-side `web_search` with builtin DuckDuckGo/SearXNG/Brave/Tavily/custom providers + Auto-mode safeguards contract) · O1, O2, O3 (logs + audit + metrics + OTLP traces), O4, O5 · D1–D6 · T3 boundary doc.
- **Usage:** [README](../README.md) · **Deployment profiles:** [claude-desktop-mdm.md](./claude-desktop-mdm.md).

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

**Implemented (Steps 2–3):** `src/oidc.ts` (discovery + JWKS cache, RS/ES signature verification via WebCrypto, `iss`/`aud`/`exp`/`nbf`/`nonce`, group/email extraction), `src/policies.ts` (ordered group/domain policies, default-deny sentinel), Bearer-JWT auth on `/v1/*`, `/v1/models` allow-list filtering, Settings → Enterprise SSO UI, audit fields on auth (`oidc.sub`/`email`/`groups`). Dashboard login via `src/oidc-login.ts`: authorization code + PKCE S256, state/nonce with 10-min TTL, server-side code exchange, ID-token verification (audience = clientId), admin-policy gate, "Sign in with SSO" button gated by `/admin/auth-methods`. Per-user Relay key materialization lives in E6 and gateway-as-authorization-server for `interactive` in E3. The verifier derives the principal subject from `oid` when present, falling back to `sub`; the dashboard login label/fallback uses the same derived subject.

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

**Implemented (Step 4):** RFC 8414 metadata at `/.well-known/oauth-authorization-server`; RFC 8628 `POST /oauth/device_authorization` with hashed device codes, human user codes, 10-min TTL, 5 s interval; `/device` verification page (master key or OIDC admin sign-in, approve/deny); `POST /oauth/token` supporting device-code and refresh-token grants with rotation; `POST /oauth/revoke`; approval issues a scoped **Relay client key** (`sk-relay-…`, 1 h expiry, inference scope) with the approver's policy allow-list, and refresh rotates/revokes the underlying key. Device state is process-local (single-instance); multi-instance parity would need shared state (Valkey/Redis).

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

**Implemented:** device-flow approval mints a scoped Relay key per user (1 h, refresh rotation, bulk revoke via `POST /admin/oauth/revoke-all`); OIDC API principals re-resolve their group policy on every request (group changes take effect immediately), are attributed in logs as `key_id=oidc:<subject>` (the derived `oid`/`sub` subject) / `key_name=<email>` plus `principal_sub`/`principal_email`/`principal_groups`/`policy_name`, and can have per-policy budgets. Dashboard OIDC login now creates a per-user server-side session (8 h TTL, hashed token, stored with principal/email/groups/policy), revocable via `DELETE /admin/sessions/:id`, `DELETE /admin/sessions`, or logout; the shared master-derived cookie remains only for master-key login.

### E7 — MDM / bootstrap deployment guidance
**Status:** Done · **Complexity:** small (docs)

- Document managed keys: `inferenceProvider: gateway`, base URL **without `/v1`** (HTTPS or loopback), credential kind, auth scheme, OIDC JSON string, `inferenceModels`, `inferenceStreamIdleTimeoutSec`, `inferenceSessionLifetimeSec`.
- `deploymentMode: 3p` + `disableDeploymentModeChooser: true` to prevent fallback.
- Static gateway key is MDM/bootstrap only (Admin Console cannot store secrets).
- Document the “Test connection” behavior (real inference probe, may call `/v1/models` first). **Done** — see “Test connection behavior” in [docs/claude-desktop-mdm.md](./claude-desktop-mdm.md).

**Implemented:** [docs/claude-desktop-mdm.md](./claude-desktop-mdm.md) covers static key, helper-script, OIDC, and interactive profiles, base-URL rules, `deploymentMode: "3p"`, the central 3P bootstrap config server (`/desktop/bootstrap` + minimal per-device snippet), session/model settings, IdP/policy setup, MCP/tools boundaries, a rollout checklist, and Relay's provider “Test connection” probe behavior.

### E9 — Portable base64 desktop setup config
**Status:** Done (npx applier package intentionally later) · **Complexity:** small/medium

- Generate a portable base64 bundle from **Settings → Desktop setup config** or `POST /admin/desktop-config`; `POST /admin/desktop-config/decode` validates one.
- Supports credential kinds `static` (existing inference client key or `create_key` minting), `helper-script`, `interactive`, and `external-idp`; `models` selection (`all`/`visible`/list); optional base URL override; model entries built from `/v1/models` with Claude-safe IDs, `behavesAs` tier mapping, and `supports1m`.
- Bundle format `relay-desktop-config` v1 contains `baseUrl`, `credentialKind`, `modelCount`, and a strictly whitelisted `profile` for Claude Desktop's 3p managed profile. `src/desktop-config.ts` exports `encodeDesktopConfig`, `decodeDesktopConfig`, and `mergeDesktopProfile` (preserves unrelated keys, clears stale credential fields) for the future `npx` CLI applier. Base64 is not encryption; bundles with keys are secrets.

### E8 — Managed settings / MCP / skills delivery
**Status:** Done via supported 3P gateway surfaces · **Complexity:** large

- Central org-wide policy in Relay (`src/enterprise-policy.ts`, Dashboard → Enterprise, `GET/POST/DELETE /admin/enterprise-policy`) controls managed MCP servers (http/sse/stdio, headers/env, toolPolicy, defaultState, timeout), local-MCP restrictions (`disableLocalMcpServers`, `allowManagedMcpServersOnly`), skills (`disableBundledSkills`, `disableSkillShellExecution`, `skillOverrides`), plugin toggles (`userPluginMarketplacesEnabled`, `userPluginUploadsEnabled`), raw Claude Code managed settings (`permissions`, `env`, `hooks`, `enabledPlugins`, `extraKnownMarketplaces`, allowed/denied MCP servers, …), and whitelisted Desktop profile extras (`orgPluginSettings`, `allowedPluginMarketplaces`, `overrideClaudeCodeSettings`, etc.).
- **Claude Code / Code sessions:** `GET <gateway>/managed/settings` (gateway auth, ETag/304, `no-store`) returns `{settings}` in the Claude Code managed-settings shape (`.mcp.json`-shaped `managedMcpServers` keyed by name with `type`), so sessions pull central policy automatically.
- **Claude Desktop 3P bootstrap config server:** Dashboard → Enterprise → **Desktop bootstrap server (3P)** (`GET/POST /admin/bootstrap-config`, `src/desktop-bootstrap.ts`) stores the delivered profile config (credential kind `interactive`/`external-idp`/`helper-script`/`static`, model scope, base URL, timeouts, write-only static key, rotate-once `relay-boot-…` token) and serves `GET <gateway>/desktop/bootstrap` — the flat 3P managed config document (inference/gateway settings, models, deployment flags, and derived enterprise policy: `managedMcpServers`, skills/plugins, `claudeCodeSettings`, Desktop overrides). Supports ETag/304, `no-store`, bootstrap-token or gateway auth. Devices only need a minimal local bootstrap snippet (`deploymentMode: "3p"`, `disableDeploymentModeChooser`, `bootstrapEnabled`, `bootstrapUrl`, `bootstrapHeaders`, `trustBootstrapDelivery: true`), deployed once via MDM/script; Desktop re-fetches and applies centrally.
- **Bundles/offline:** the same derived Desktop managed-profile keys are also embedded in generated Desktop setup bundles (`/admin/desktop-config`) and served at `GET <gateway>/managed/desktop-profile` for MDM/CLI/offline applier flows.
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
- Per-MCP-server `headersHelper` is separate from the inference credential helper.
- Document this clearly so operators don't expect gateway-side MCP configuration.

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
| O5 | Session revocation | Done | Dashboard sessions (master and OIDC) are server-side, hashed, expiring, listed at `GET /admin/sessions`, and revocable individually, in bulk, or on logout; `POST /admin/oauth/revoke-all` revokes every device-flow key and refresh token. |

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
