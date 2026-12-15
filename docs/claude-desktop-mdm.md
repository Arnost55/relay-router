# Claude Desktop managed deployment guide

This guide covers rolling out Relay to Claude Desktop through MDM / managed
configuration. It complements [planned-features.md](./planned-features.md).

## Ground rules

- `inferenceGatewayBaseUrl` is the Relay origin **without `/v1`**
  (for example `https://relay.example.com`). Claude Desktop appends
  `/v1/messages` and `/v1/models`.
- Use HTTPS in production. Loopback (`http://127.0.0.1:4000`) is fine for local
  testing only.
- `inferenceGatewayAuthScheme` (`"bearer"` default, or `"x-api-key"`) applies
  to `static` and `helper-script`. Interactive and external-idp credential
  kinds always send Bearer.
- Set `deploymentMode: "3p"` and `disableDeploymentModeChooser: true` so users
  cannot fall back to Anthropic-hosted accounts.
- Enable model exposure in Relay (**Settings → Claude Desktop models**) so
  non-Claude models appear as `claude-<tier>--<hash>` IDs. Set the alias family
  tier if sub-agents should resolve tier requests to custom models.

Valid `inferenceCredentialKind` values for the `gateway` provider in Claude
Desktop 19.x: `static`, `helper-script`, `interactive`, `external-idp`
(`vendor-profile` and `workforce` belong to other providers). Older names such
as `api-key` and `oidc` are not accepted.

## Credential kinds

### 1. Static gateway key

Best for bootstrap, evaluation, or a single shared team key.

```json
{
  "inferenceProvider": "gateway",
  "inferenceGatewayBaseUrl": "https://relay.example.com",
  "inferenceGatewayAuthScheme": "x-api-key",
  "inferenceCredentialKind": "static",
  "inferenceGatewayApiKey": "sk-relay-…"
}
```

Create the key in **Dashboard → Clients** with the narrowest `allowed_models`
and budget that work. A static key is **not** suitable as the long-term
enterprise credential: it is shared and cannot be revoked per user without
rotating everyone.

### 2. Helper script

The helper runs on the endpoint and prints a Relay client key.

```json
{
  "inferenceProvider": "gateway",
  "inferenceGatewayBaseUrl": "https://relay.example.com",
  "inferenceGatewayAuthScheme": "bearer",
  "inferenceCredentialKind": "helper-script",
  "inferenceCredentialHelper": "C:\\Program Files\\Relay\\scripts\\credential-helper.cmd",
  "inferenceCredentialHelperArgs": ["--json"],
  "inferenceCredentialHelperTtlSec": 3600,
  "inferenceCredentialHelperTimeoutSec": 60
}
```

Optional keys: `inferenceCredentialHelperWindows` overrides the path on
Windows, `inferenceCredentialHelperArgs` passes argv entries to the helper,
and `inferenceCredentialHelperTimeoutSec` bounds each helper run (60 s default).

Point `inferenceCredentialHelper` at the executable wrapper next to
`scripts/credential-helper.ts` (or a packaged copy):

- macOS/Linux: `scripts/credential-helper.sh` — POSIX sh wrapper that runs
  `exec bun "<dir>/credential-helper.ts" "$@"` (`chmod +x` after copying).
- Windows: `scripts/credential-helper.cmd` — batch wrapper that runs
  `bun "%~dp0credential-helper.ts" %*`.
- If your managed profile supports arguments, pass them via
  `inferenceCredentialHelperArgs` (for example `["--json"]`).

Do not point it at the bare `.ts` file: Desktop spawns the path directly, so it
is not executable on macOS/Linux and cannot be spawned on Windows.

**Output contract:** the helper must print only the credential to stdout — a
bare token or JSON `{"token":"…","headers":{}}` (headers is an optional object
of string values). Any extra stdout lines or non-JSON noise fail parsing; write
diagnostics to stderr and exit non-zero on failure. The `.cmd` + `--json` form
is verified against Claude Desktop 19.9903.1 on Windows.

**Provision the credential on the endpoint.** The helper reads the Relay client
key from `RELAY_CLIENT_KEY` or from a file path in `RELAY_CLIENT_KEY_FILE`
(first non-empty wins). Set one of them in the endpoint environment via your
MDM profile, launchd/systemd unit, or machine/system environment variables. If
neither is set, the helper writes an error to stderr, prints nothing to stdout,
and exits non-zero so Desktop surfaces the failure. `--json` emits the
`{"token":"…","headers":{}}` form; stdout must contain only the credential and
diagnostics must go to stderr only. `CLAUDE_HELPER_CONTEXT` is set by Desktop to
`interactive`, `mid-session-refresh`, `setup-test`, `scheduled-task`, or
`background`.

### 3. Identity-provider sign-in (OIDC)

Users sign in at your IdP. Desktop is a public PKCE client and forwards the
resulting token to Relay as Bearer; Relay validates it and applies group
policies.

```json
{
  "inferenceProvider": "gateway",
  "inferenceGatewayBaseUrl": "https://relay.example.com",
  "inferenceCredentialKind": "external-idp",
  "inferenceIdpOidc": {
    "clientId": "<desktop-public-client-id>",
    "issuer": "https://idp.example.com",
    "scopes": "openid profile email offline_access"
  },
  "inferenceIdpAuthFlow": "browser"
}
```

`inferenceIdpOidc` accepts `clientId`, `issuer` (or explicit
`authorizationUrl` + `tokenUrl`), optional `scopes`, `bearerTokenType`
(`"id_token"` default or `"access_token"`), and
`additionalRedirectReferrerHosts`. Claude Desktop requires **HTTPS** for the
IdP issuer/authorization/token endpoints — loopback `http://127.0.0.1:…` IdPs
are rejected with `inferenceGatewayOidc / inferenceIdpOidc endpoints must be
https`, even though the Relay dashboard's own SSO login accepts loopback HTTP
for local testing. The legacy `inferenceCredentialKind: "interactive"` +
`inferenceGatewayOidc` shape is read as `external-idp` for backwards
compatibility, but `external-idp` + `inferenceIdpOidc` is the current form.

Relay requirements:

1. **Settings → Enterprise SSO**: set Issuer URL and Audience (include the
   Desktop public client ID), and groups/email claims.
2. Add policies mapping IdP groups or email domains to model globs, plus
   optional `budget_usd` / `budget_period`. No matching policy = no models.
3. In the IdP, register Desktop's loopback redirect
   (`http://127.0.0.1:<redirectPort>/callback`) for the public client, and make
   sure the `groups` claim is emitted in the token.

Relay validates signature (JWKS), `iss`, `aud`, `exp`/`nbf`; it does not accept
tokens from other issuers or audiences. `bearerTokenType` can be `id_token`
(default) or `access_token`; both are validated the same way, with the expected
audience set to the Desktop client ID.

Supported IdPs: Microsoft Entra ID, Okta, Keycloak. Google Workspace is not
usable for the Desktop public-client flow because its token endpoint requires a
client secret.

### 4. Interactive sign-in (gateway as authorization server)

When `inferenceCredentialKind` is `"interactive"` and no OIDC block is set,
Desktop runs RFC 8628 against Relay:

```json
{
  "inferenceProvider": "gateway",
  "inferenceGatewayBaseUrl": "https://relay.example.com",
  "inferenceCredentialKind": "interactive"
}
```

1. Desktop fetches `/.well-known/oauth-authorization-server` from the gateway
   origin, posts to `/oauth/device_authorization`, and opens the system browser
   at `<PUBLIC_URL>/device?user_code=…`.
2. The user signs in with the master key or an SSO admin session and approves
   the code.
3. Desktop polls `/oauth/token` and receives a Relay client key (1 h) plus a
   refresh token (30 d). Refresh rotates and revokes the previous key.
4. Set `PUBLIC_URL` behind a proxy so verification links and discovery metadata
   use the public origin.

Do not set `inferenceGatewayAuthScheme` for this kind: interactive sign-in
always uses Bearer. Device state is in memory (single instance). Restarting
Relay cancels pending logins; issued keys persist in SQLite until revoked.

## Session and model settings

```json
{
  "inferenceModels": ["claude-sonnet-4-5", "claude-sonnet--539581ed"],
  "inferenceStreamIdleTimeoutSec": 120,
  "inferenceSessionLifetimeSec": 28800,
  "inferenceCredentialHelperTtlSec": 3600
}
```

- `inferenceModels` should list the public IDs returned by `GET /v1/models`
  (the Claude-normalized aliases when exposure is enabled, e.g.
  `claude-sonnet--539581ed` for `glm-4.6`).
- Claude Desktop's managed-profile validator rejects gateway model names that
  contain competitor brand tokens (`glm`, `qwen`, `deepseek`, `gpt`, `gemini`,
  `kimi`, `minimax`, …), so aliases are generated as
  `claude-<tier>--<short-hash>` without the brand. Always copy IDs from
  `GET /v1/models` rather than hand-writing `claude-<slug>` names.
- `inferenceStreamIdleTimeoutSec` should be below Relay's
  `UPSTREAM_TIMEOUT_MS` and any proxy idle timeout.
- `inferenceSessionLifetimeSec` controls how long Desktop keeps a session
  before re-authenticating.

## Enterprise policy (central MCP, skills, plugins, managed settings)

Configure org-wide controls in **Dashboard → Enterprise** or via `GET/POST/DELETE /admin/enterprise-policy`. The policy contains:

- **Managed MCP servers** (`mcp.servers`): name, `transport` (`http`/`sse`/`stdio`), URL + headers or command + args/env, optional `toolTimeoutSec`, `toolPolicy` (`toolName → allow|ask|ask-session|blocked`), `defaultState` (`on`/`off`); plus `disableLocalMcpServers` and `allowManagedMcpServersOnly`.
- **Skills**: `disableBundledSkills`, `disableSkillShellExecution`, `skillOverrides` (`on|name-only|user-invocable-only|off`).
- **Plugins**: Desktop `userPluginMarketplacesEnabled` / `userPluginUploadsEnabled` toggles; advanced plugin/marketplace configuration goes in raw `claudeCodeSettings` / `desktopProfile` JSON.
- **Advanced JSON**: `claudeCodeSettings` (Claude Code managed settings: permissions, env, hooks, enabledPlugins, extraKnownMarketplaces, allowedMcpServers/deniedMcpServers, strictPluginOnlyCustomization, …) and `desktopProfile` (whitelisted Desktop managed-profile keys such as `orgPluginSettings`, `allowedPluginMarketplaces`, `overrideClaudeCodeSettings`, `skillBundles`, …).

Delivery:

1. **Claude Code / Code sessions** fetch `GET <gateway>/managed/settings` with their gateway credential (master key, Relay client key, or OIDC token). Relay returns `{ settings }` in the Claude Code managed-settings shape (`.mcp.json`-shaped `managedMcpServers` keyed by server name with `type`, toggles, `skillOverrides`, and raw settings). The endpoint supports ETag/`If-None-Match` (304) and `Cache-Control: no-store`; unauthenticated calls return 401. Updates apply to new/refreshed sessions automatically.
2. **Claude Desktop Chat/Cowork** cannot be pushed remotely by a self-hosted gateway: Claude Desktop's `bootstrapUrl` is restricted to Anthropic hosts (`api.anthropic.com`, `api.claude.ai`, staging). Instead, the derived Desktop managed-profile keys (`managedMcpServers` array form with `transport`, `disableBundledSkills`, `userPluginMarketplacesEnabled`, `userPluginUploadsEnabled`, `claudeCodeSettings`, and raw `desktopProfile` overrides) are embedded automatically into every generated **Desktop setup config** bundle (`POST /admin/desktop-config`) and served at `GET <gateway>/managed/desktop-profile` (gateway auth, ETag/304) so a future `npx` applier/MDM script can pull and merge them on each device.

**Security:** policy values may contain secrets in MCP `headers`/`env` or `claudeCodeSettings.env`; `/managed/*` requires valid gateway authentication and admin endpoints require admin auth. Treat generated bundles as secrets.

## Portable base64 setup config (future npx applier)

Relay can emit a single base64 string describing a Claude Desktop setup so a future `npx` CLI/applier can apply it to an endpoint without hand-editing JSON. Generate it from **Settings → Desktop setup config** or `POST /admin/desktop-config` (admin auth):

```json
{
  "credential_kind": "static",
  "create_key": { "name": "Claude Desktop setup", "expires_in_days": 30 },
  "models": "visible"
}
```

- `credential_kind`: `static` | `helper-script` | `interactive` | `external-idp` (inferred when omitted: `oidc` → external-idp, helper path → helper-script, `api_key`/`create_key` → static, else interactive).
- `base_url`: gateway origin without `/v1` (defaults to `PUBLIC_URL`/request origin).
- `api_key`: an existing active **inference-scoped** Relay client key (the master key is rejected). `create_key`: mints a new inference-scoped key (default 30-day expiry; `allowed_models` defaults to the generated public model IDs; optional `budget_usd`/`budget_period`) and embeds its secret. Both cannot be combined.
- `helper_script_path`, `helper_script_args`, `helper_ttl_sec`, `helper_timeout_sec`; `oidc` (`clientId`, `issuer`, `scopes`, `bearerTokenType`, `authFlow`, `additionalRedirectReferrerHosts`); `auth_scheme` (`bearer` default or `x-api-key`); `models` (`"all"`, `"visible"`, or a list of public model IDs).

The endpoint returns `{ ok, format: "relay-desktop-config", version: 1, base64, config, modelCount, key?, note }`. The decoded JSON has `createdAt`, `baseUrl`, `credentialKind`, `modelCount`, and a `profile` object containing the Claude Desktop 3p managed-profile keys (`inferenceProvider: "gateway"`, `inferenceGatewayBaseUrl`, credential fields, `inferenceModels` entries with `name`/`labelOverride`/`behavesAs`/`maxEffort`/optional `supports1m`, `deploymentMode: "3p"`, `disableDeploymentModeChooser: true`, discovery flags, optional session/stream timeouts). `POST /admin/desktop-config/decode` validates a base64 bundle.

Future `npx` applier contract: decode the base64 as UTF-8 JSON, validate `format`/`version` and the whitelisted `profile` keys (the `decodeDesktopConfig` + `mergeDesktopProfile` helpers in `src/desktop-config.ts` define the exact schema and merge behavior), then merge `profile` into Claude Desktop's 3p config profile while preserving unrelated keys (`managedMcpServers`, `preferences`, …) and removing stale credential fields from a previous credential kind.

**Security:** base64 is encoding, not encryption. Bundles containing `create_key`/`api_key` hold a live client key — handle like a secret, avoid logging the string, and revoke the key in **Clients** if it leaks.

## Test connection behavior

The dashboard's **Test connection** button (provider add/edit form) and
`POST /admin/providers/test` run the same probe against a saved provider or
unsaved form values:

1. **Model list first.** Relay calls the provider's `GET {base_url}/models`
   (Ollama falls back to `/api/tags`) to count models. Most providers —
   Command Code included — serve `/models` publicly, so a successful list does
   **not** prove the key works.
2. **Real inference probe.** Relay then sends a minimal authenticated inference
   request with a bogus model (`__router_auth_probe__`, `max_tokens: 1`, one
   `"ping"` message): `POST {base_url}/messages` for `anthropic` and
   `commandcode` providers (adding `anthropic-version: 2023-06-01` if absent),
   `POST {base_url}/chat/completions` for OpenAI-compatible providers. `ollama`
   providers and providers with no configured key skip this step. The request
   times out after 8 seconds.
3. **Verdict.** HTTP 401 from the probe fails with
   `API key rejected (HTTP 401)` (optionally followed by a truncated upstream
   message); HTTP 403 fails with `provider rejected the request (HTTP 403)`.
   Any other status — 400/404 included — means the key was accepted and only
   the fake model was rejected, so the probe reports `ok: true`.

The result is `{ ok, modelCount, error?, latencyMs }`; stored keys are never
returned or echoed (provider listings expose only `has_key` / `key_hint`).
When probing a **saved** provider, `base_url` is authoritative: passing a
different `base_url` is rejected with
`base_url cannot be changed when testing a saved provider`, so a stored
credential is never sent to a caller-chosen URL. A non-empty `api_key` in the
request is used for the probe; otherwise a saved provider's stored key is
used.

## What the gateway cannot do

- **MCP / tools configuration** is not part of the gateway. MCP servers live in
  Claude Desktop's `managedMcpServers`, org plugins, or user extensions. A
  plain custom gateway does not deliver `managed/settings`. Per-MCP-server
  `headersHelper` is separate from the inference credential helper.
- **Server-side tools** such as `web_search`: native Anthropic upstreams execute
  them unchanged (server tool definitions, `safeguards`, `safeguard_results`,
  and `anthropic-beta` headers pass through). For OpenAI-compatible upstreams,
  Relay executes `web_search` itself:
  - `WEB_SEARCH_PROVIDER=auto` (default) selects `custom` when
    `WEB_SEARCH_ENDPOINT` is set, else `searxng` when `SEARXNG_URL` is set, else
    `brave` (`BRAVE_SEARCH_API_KEY`), else `tavily` (`TAVILY_API_KEY`), else the
    keyless **builtin** DuckDuckGo HTML provider (with Lite fallback). Explicit
    values: `builtin`/`duckduckgo`, `searxng`, `brave`, `tavily`, `custom`,
    `none`.
  - Results are emitted as `server_tool_use` / `web_search_tool_result` blocks
    with domain allow/block filtering, `max_uses`, and `usage.server_tool_use`;
    `none` or a failed backend returns `web_search_tool_result_error`.
  - Other server tools (e.g. `web_fetch`, code execution) and server-side
    `safeguards` execution on translated upstreams still require an
    Anthropic-native upstream or a remote MCP connector.
- **Push settings** to clients: use MDM or the Claude Admin Console; Relay
  cannot push desktop configuration.

## Rollout checklist

- [ ] Relay reachable over HTTPS with `PUBLIC_URL` set.
- [ ] `ROUTER_MASTER_KEY` and `ROUTER_ENCRYPTION_KEY` stored in a secret manager.
- [ ] Claude Desktop model exposure configured and verified via
      `GET /v1/models` with a test key.
- [ ] OIDC issuer/audience/policies configured and tested with a non-admin user
      (expect filtered models) and an admin group (expect dashboard access).
- [ ] Per-group budgets set; verify 402 `billing_error` behavior.
- [ ] Static/helper keys have explicit `allowed_models` globs and expiry.
- [ ] Helper-script deployments: the wrapper (`credential-helper.sh` / `.cmd`)
      is present at the configured path and executable, and `RELAY_CLIENT_KEY`
      or `RELAY_CLIENT_KEY_FILE` is provisioned on every endpoint.
- [ ] MDM profile deployed with `deploymentMode: "3p"` and
      `disableDeploymentModeChooser: true`.
- [ ] Logs and `/metrics` scraping enabled with `LOG_RETENTION_DAYS` set.
