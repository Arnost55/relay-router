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
    "scopes": "openid profile email offline_access account_sync"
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

> **Built-in OIDC Provider:** Relay also ships an optional OIDC Provider (local
> accounts with users/roles/groups, registration policy, invites, waitlist,
> discovery/JWKS, mandatory PKCE). It is separate from the external-IdP setup
> above and does not change `OIDC_ISSUER` / `OIDC_AUDIENCE` / Settings →
> Enterprise SSO. If you want to use it as the IdP for an `external-idp`
> deployment, register a public client with the Desktop loopback redirect URI
> in **Identity → OIDC clients**; see [oidc-provider.md](./oidc-provider.md).
> The Desktop OIDC configuration described in this guide is unchanged.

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
2. The user signs in with a **Relay admin account at `/login`** (or enterprise
   SSO when configured) and approves the code. Unauthenticated visitors to
   `/device` are redirected to `/login?return_to=<encoded device path>`; the
   master key is API-only and cannot sign in there.
3. Desktop polls `/oauth/token` and receives a Relay client key (1 h) plus a
   refresh token (30 d). Refresh rotates and revokes the previous key; a
   refresh token that is replayed after rotation is treated as compromise and
   revokes the entire refresh family (every access key and refresh token from
   that login). A family expires 30 days after the original login regardless of
   rotations. `POST /oauth/token` is rate-limited per IP (120/min → `429`
   `slow_down` + `retry_after`/`Retry-After`), so a normal 5 s poll is never
   affected.
4. Set `PUBLIC_URL` behind a proxy so verification links and discovery metadata
   use the public origin.

Do not set `inferenceGatewayAuthScheme` for this kind: interactive sign-in
always uses Bearer. Device-flow state (pending authorizations, refresh tokens,
families, reuse records, and issued-key tracking) is persisted in the database
(SQLite or PostgreSQL), so pending logins survive restarts and refresh tokens
keep working until the 30-day family lifetime expires or a token is revoked.
Device-flow issued access keys also persist until revoked.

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

## Central Desktop bootstrap config server (3P)

Claude Desktop's 3P bootstrap surface lets a device hold only a tiny local
bootstrap snippet and fetch the rest of its managed configuration from a
customer-hosted config URL (`bootstrapUrl`). Relay implements that server.

Configure it in **Dashboard → Enterprise → Desktop bootstrap server (3P)** or
via the admin API:

```bash
curl -X POST http://localhost:4000/admin/bootstrap-config \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"credential_kind":"interactive","models":"visible","require_token":true}'
```

`GET /admin/bootstrap-config` returns the safe config view, the endpoint URL
(`<origin>/desktop/bootstrap`), and a minimal local bootstrap snippet. Saving
with `require_token: true` (default) or `rotate_token: true` generates a new
`relay-boot-…` token and returns it **once** in the response (never in GET).

The config also accepts optional **`bootstrap_oidc: { "clientId": "…", "scopes": "…" }`**
for per-user Desktop sign-in (see “Per-user sign-in and account sync” below).
When set, the generated minimal local snippet prefers `bootstrapOidc` and
**omits** static `bootstrapHeaders`.

**Authorization on `GET /desktop/bootstrap`:**

- `require_token: true` (default): the request is accepted with the
  `X-Relay-Bootstrap-Token` header, an admin credential (master key,
  admin-scope client key, or an OIDC principal whose policy has `"admin": true`),
  **or a valid Relay OIDC Provider Bearer access/ID token for an active local
  user** (the `bootstrapOidc` path). An **inference client key is never
  accepted**, even if it has `config_delivery`. If `require_token` is true but no
  token is stored, static-token auth fails (`401`), though a valid provider
  Bearer token still succeeds for its own user.
- `require_token: false`: token-less fetches are allowed for non-static profiles
  (interactive/helper-script/external-idp). **Static credential profiles still
  require the bootstrap token or an admin credential**, so an inference key is
  never exposed anonymously. Only use open mode on a network-isolated listener;
  **Test as device** warns about it.
- The static `X-Relay-Bootstrap-Token` and admin paths always return the
  **global** managed profile with no per-user overlay. A provider Bearer token
  overlays that user's account sync profile (instructions, connectors, skills
  marketplace).

`POST /admin/bootstrap-config/test` (**Test as device**) simulates exactly what
a device receives — same token verification, same config build — without an
HTTP loopback:

```bash
curl -X POST http://localhost:4000/admin/bootstrap-config/test \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"token":"relay-boot-…"}'
```

It returns `{ ok, status, tokenAccepted, profileKeys, modelCount,
credentialKind, baseUrl, warnings }`, or `{ ok: false, status: 401,
tokenAccepted: false, error: "bootstrap token rejected", warnings }` when the
token is missing/wrong. Warnings flag a non-HTTPS or loopback base URL, an
unset `PUBLIC_URL`, `require_token=false`, a missing token while
`require_token=true`, a stale/expired static key, and a profile with zero
models. Omit the body to simulate a token-less device.

Supported credential kinds for the delivered profile:

- `interactive` (recommended): Desktop signs in through Relay's device-flow
  authorization server; no per-device secret.
- `external-idp`: OIDC block (`clientId`, `issuer`, optional `scopes`,
  `bearerTokenType`, `authFlow`, `additionalRedirectReferrerHosts`).
- `helper-script`: helper path/args/TTL/timeout executed on each device.
- `static`: a write-only store of an active inference-scoped Relay client key
  (master key rejected, key encrypted at rest, never returned by admin GET).

### Per-user sign-in and account sync (`bootstrapOidc`)

To deliver **per-user** configuration (personal instructions/connectors/skills)
from Claude Desktop 3P, configure `bootstrap_oidc` on the bootstrap server:

1. In **Identity → OIDC clients**, create a **public** OIDC client
   (`confidential: false`) with redirect URI `http://127.0.0.1/callback` and
   scopes that include `openid profile email offline_access account_sync`.
2. In **Enterprise → Desktop bootstrap server (3P)**, set **Bootstrap OIDC
   client ID** (and optional scopes), or `POST /admin/bootstrap-config` with
   `"bootstrap_oidc": { "clientId": "relay-…" }`.
3. Deploy the generated minimal local snippet — it now carries `bootstrapOidc`
   instead of `bootstrapHeaders`:

```json
{
  "deploymentMode": "3p",
  "disableDeploymentModeChooser": true,
  "bootstrapEnabled": true,
  "bootstrapUrl": "https://relay.example.com/desktop/bootstrap",
  "bootstrapOidc": {
    "clientId": "relay-…",
    "issuer": "https://relay.example.com",
    "scopes": "openid profile email offline_access account_sync"
  },
  "trustBootstrapDelivery": true
}
```

Claude Desktop signs the user in against Relay's built-in OIDC Provider (browser
PKCE) and sends `Authorization: Bearer <token>` to `GET /desktop/bootstrap`.
Relay validates the token (issuer/signature/expiry, `token_use` `access` or `id`,
active local user, `aud` = enabled OIDC client), builds the normal managed
profile, then overlays the user's account sync profile:

- **Instructions** are appended to `organizationInstructions` (organization
  text first, truncated to 3000 chars) and to `claudeCodeSettings.claudeMd`.
- **Connectors** are appended to `managedMcpServers` (organization policy wins
  name conflicts).
- **Skills** add an `allowedPluginMarketplaces` entry for the Relay-hosted
  marketplace `<origin>/account-sync/marketplace.json` (`expectedName:
  "relay-personal"`, `credentialKind: "inferenceCredential"`,
  `installationPreference: "available"`); plugin `relay-skills` carries
  `installationPreference: "auto_install"` and a SHA-256 archive.

The **issuer** in the snippet is the configured OIDC Provider issuer when set, otherwise the public origin derived from the bootstrap
endpoint, so set `PUBLIC_URL` to the public origin (and keep the OIDC client
enabled). Users edit their profile at `/account/sync`. Full guide:
[account-sync.md](./account-sync.md). Static token/admin bootstrap continues to
work and returns the global profile only.

Deploy this minimal local config once per device (MDM/script), with the token
from the create/rotate response:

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

Claude Desktop fetches `GET /desktop/bootstrap` and receives the flat managed
config document (not wrapped): inference provider/gateway settings, credential
kind, Claude-safe `inferenceModels` from the selected scope (`visible`/`all`/
custom list), deployment flags, and the derived enterprise policy (managed MCP
servers, local-MCP restrictions, skills/plugin toggles, Claude Code settings,
Desktop profile extras). The response supports `ETag`/`If-None-Match` (304) and
`Cache-Control: no-store`; updating config/policy/models changes the ETag.
`trustBootstrapDelivery: true` skips Desktop's consent prompt for delivered
settings; without it users must approve config changes. Use HTTPS in
production; `bootstrapHeaders` is remote-disabled and must stay in the local
snippet. The token and any static key in the delivered profile are secrets.
Note: bootstrap-delivered MCP URLs are subject to Desktop's URL hygiene
(HTTPS/non-loopback in packaged builds).

**How Desktop polls and applies changes:**

- Desktop fetches `GET <bootstrapUrl>` at launch, caches the response for up to
  an hour (or `expiresAt` when returned), and re-checks in the background every
  `configRecheckIntervalMinutes` (**default 10**, allowed 2–30) with
  `If-None-Match`; Relay answers `304` when the profile is unchanged.
- The bootstrap response is the **effective configuration**: keys it omits are
  treated as unset rather than inherited from the local profile. Enterprise
  policy changes (including managed MCP servers from the Web search toggle) are
  therefore picked up on the next re-check/launch; most changes still require
  fully quitting and reopening Desktop to apply, and MCP servers load after the
  restart.
- A **locally configured Desktop profile** (the in-app "Configure Third-Party
  Inference" gateway settings with no `bootstrapUrl`) does not poll enterprise
  policy at all. To enable polling, add the minimal bootstrap keys
  (`deploymentMode`, `bootstrapEnabled: true`, `bootstrapUrl`,
  `bootstrapHeaders` or `bootstrapOidc`, `trustBootstrapDelivery`) via MDM or
  the in-app **Import configuration**, then restart Desktop.
- Bootstrap responses drop loopback and non-HTTPS URL-valued keys, including
  `inferenceGatewayBaseUrl` and `managedMcpServers[].url`. Set `PUBLIC_URL` to
  the public **HTTPS** origin (tunnel/reverse proxy) before saving bootstrap and
  Web search settings; `http://localhost` MCP entries are dropped by Desktop.
- Enabling **Expose as enterprise Web search** creates Claude Desktop's built-in
  `server: "websearch"` connector (`provider: "custom"`) pointed at Relay's
  tokenized `/mcp/web-search/<token>` endpoint. Authentication uses that
  auto-generated token, persisted encrypted by Relay; users/admins need no API
  key or `Authorization` header. The legacy `relay-web-search` custom MCP policy
  entry is migrated to the built-in connector on startup, and Claude Code gets
  the derived managed HTTP MCP entry. Direct API callers may still use any active
  Relay credential via `x-api-key` or `Authorization: Bearer` against
  `/mcp/web-search`.

## Enterprise policy (central MCP, skills, plugins, managed settings)

Configure org-wide controls in **Dashboard → Enterprise** or via `GET/POST/DELETE /admin/enterprise-policy`. The policy contains:

- **Managed MCP servers** (`mcp.servers`): name, `transport` (`http`/`sse`/`stdio`), URL + headers or command + args/env, optional `toolTimeoutSec`, `toolPolicy` (`toolName → allow|ask|ask-session|blocked`), `defaultState` (`on`/`off`); plus `disableLocalMcpServers` and `allowManagedMcpServersOnly`.
- **Skills**: `disableBundledSkills`, `disableSkillShellExecution`, `skillOverrides` (`on|name-only|user-invocable-only|off`).
- **Plugins**: Desktop `userPluginMarketplacesEnabled` / `userPluginUploadsEnabled` toggles; advanced plugin/marketplace configuration goes in raw `claudeCodeSettings` / `desktopProfile` JSON.
- **Advanced JSON**: `claudeCodeSettings` (Claude Code managed settings: permissions, env, hooks, enabledPlugins, extraKnownMarketplaces, allowedMcpServers/deniedMcpServers, strictPluginOnlyCustomization, …) and `desktopProfile` (whitelisted Desktop managed-profile keys such as `orgPluginSettings`, `allowedPluginMarketplaces`, `overrideClaudeCodeSettings`, `skillBundles`, `coworkEgressAllowedHosts`, …).
  - **Cowork web egress (`desktopProfile.coworkEgressAllowedHosts`)**: Controls website access in Cowork sessions (resolving *"Your organization's network settings block this website"*). Use `["*"]` to allow all websites, `[]` to disable all websites, or a host allowlist such as `["api.github.com", "*.corp.com"]`.

Delivery:

1. **Claude Code / Code sessions** fetch `GET <gateway>/managed/settings` with their gateway credential. Relay returns `{ settings }` in the Claude Code managed-settings shape (`.mcp.json`-shaped `managedMcpServers` keyed by server name with `type`, toggles, `skillOverrides`, and raw settings). The endpoint supports ETag/`If-None-Match` (304) and `Cache-Control: no-store`; unauthenticated calls return 401. Updates apply to new/refreshed sessions automatically.
2. **Claude Desktop 3P devices** can pull the derived Desktop managed-profile keys (`managedMcpServers` array form with `transport`, `disableBundledSkills`, `userPluginMarketplacesEnabled`, `userPluginUploadsEnabled`, `claudeCodeSettings`, and raw `desktopProfile` overrides) automatically through the **Desktop bootstrap config server**: `GET <gateway>/desktop/bootstrap` returns the flat 3P config document containing inference/gateway settings, models, and the derived enterprise profile (ETag/304, `no-store`). Each device needs only the minimal local bootstrap snippet (URL + `X-Relay-Bootstrap-Token` header or `bootstrapOidc` + `trustBootstrapDelivery: true`) configured in **Enterprise → Desktop bootstrap server (3P)**. The same keys are also embedded in generated **Desktop setup config** bundles (`POST /admin/desktop-config`) and served at `GET <gateway>/managed/desktop-profile` for offline/MDM/CLI applier flows. See “Central Desktop bootstrap config server (3P)” above.

**Managed config delivery is a separate credential capability.** Reading
`/managed/settings` or `/managed/desktop-profile` requires one of:

- the master key,
- an admin-scope client key or an OIDC principal whose policy has
  `"admin": true`,
- an inference client key created or edited with `config_delivery: true`
  (admin UI: **Allow managed config delivery**),
- a **Relay OIDC Provider Bearer token** (access or ID token) for an active
  local user — that is the user's own account credential and needs no
  `config_delivery` key flag. It delivers that user's account sync profile:
  instructions/connectors, and (because a bearer token is available)
  `extraKnownMarketplaces["relay-personal"]` with the token in its marketplace
  headers plus `enabledPlugins["relay-skills@relay-personal"] = true`.

These rules are unchanged for all existing credentials; the provider Bearer
token is an additional own-account path. If an OIDC relying-party credential's
`email` matches an active local user, Relay overlays that user's instructions
and connectors only (no marketplace without a provider token).

A plain inference key gets `403 permission_error`
(`credential is not authorized to read managed configuration`). Enable it on a
key with:

```bash
curl -X PATCH http://localhost:4000/admin/keys/<key-id> \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"config_delivery":true}'
```

`GET /desktop/bootstrap` is stricter: with `require_token: true` it accepts the
bootstrap token or an **admin** credential; an inference key is never accepted
there, with or without `config_delivery`.

**Security:** policy values may contain secrets in MCP `headers`/`env` or `claudeCodeSettings.env`; that is why config delivery is opt-in per key. `/managed/*` requires an allowed credential (401 unauthenticated, 403 without the capability) and admin endpoints require admin auth. Treat generated bundles as secrets.

## Portable base64 setup config and applier

Relay can emit a single base64 string describing a Claude Desktop setup, and a cross-platform applier CLI applies it locally without hand-editing JSON. Generate it from **Settings → Desktop setup config** or `POST /admin/desktop-config` (admin auth):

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
- Optional bootstrap polling fields: `bootstrap_enabled`, `bootstrap_url`, `bootstrap_headers` (header map), `bootstrap_headers_helper`, `bootstrap_oidc` (`clientId`, `issuer` or `authorizationUrl`+`tokenUrl`, `scopes`, `redirectPort`, `redirectHost`, `additionalRedirectReferrerHosts`), `trust_bootstrap_delivery`, `config_recheck_interval_minutes` (2–30), and `relaunch_enforcement_hours` (0–336). When a Desktop bootstrap config is saved on Relay and the request does not supply explicit bootstrap fields, `/admin/desktop-config` automatically embeds the polling keys (`bootstrapEnabled`, `bootstrapUrl`, `bootstrapHeaders` or `bootstrapOidc`, `trustBootstrapDelivery`) from the saved config/token so applying the bundle makes Desktop poll `/desktop/bootstrap`. Pass `bootstrap_enabled: false` to generate a non-polling bundle. The applier validates and merges all of these keys.

The endpoint returns `{ ok, format: "relay-desktop-config", version: 1, base64, config, modelCount, key?, note }`. The decoded JSON has `createdAt`, `baseUrl`, `credentialKind`, `modelCount`, and a `profile` object containing the Claude Desktop 3p managed-profile keys (`inferenceProvider: "gateway"`, `inferenceGatewayBaseUrl`, credential fields, `inferenceModels` entries with `name`/`labelOverride`/`behavesAs`/`maxEffort`/optional `supports1m`, `deploymentMode: "3p"`, `disableDeploymentModeChooser: true`, discovery flags, optional session/stream timeouts, and optional bootstrap polling keys). `POST /admin/desktop-config/decode` validates a base64 bundle.

### Applying a bundle

The applier is a single dependency-free file, `scripts/apply-desktop-config.mjs`
(the `relay-apply-desktop-config` bin; `bun run apply-desktop-config` from a
checkout). It uses only Node built-ins and runs under Node or Bun. You do not
need to clone the repo — run it from npm, or download the release asset:

```bash
# Recommended for real bundles: pass a FILE, not base64 on the command line.
# Large inline arguments hit the OS command-length limit (Windows cmd ~8 KB).
# Save the copied base64 as relay-desktop-bundle.txt, then run one of:
npx relay-apply-desktop-config --from-file relay-desktop-bundle.txt
bunx relay-apply-desktop-config --from-file relay-desktop-bundle.txt

# Or pipe the file via stdin (no length limit):
cat relay-desktop-bundle.txt | npx relay-apply-desktop-config --stdin
# PowerShell: Get-Content -Raw relay-desktop-bundle.txt | npx relay-apply-desktop-config --stdin

# No npx/bunx? use the single-file release asset (v0.1.0+):
curl -fsSL -o apply-desktop-config.mjs \
  https://github.com/Arnost55/relay-router/releases/download/v0.1.0/apply-desktop-config.mjs
node apply-desktop-config.mjs --from-file relay-desktop-bundle.txt

# From a source checkout:
bun scripts/apply-desktop-config.mjs --from-file relay-desktop-bundle.txt

# The inline '<base64-bundle>' argument is for SMALL bundles only:
npx relay-apply-desktop-config '<base64-bundle>'

# Validate target files without writing:
npx relay-apply-desktop-config --dry-run --json --from-file relay-desktop-bundle.txt
```

Prefer `--from-file` (or `--stdin`) for anything beyond a short bundle;
`--from-file` also accepts a raw JSON bundle. Run a downloaded script by path
(`node apply-desktop-config.mjs …`); piping the script itself to `node -` does
not trigger the CLI entry point, so download it to a file first. The unscoped
`relay-router` npm name is an unrelated third-party package — use
`relay-apply-desktop-config` for this tool.

Options: `--bundle <base64>`, `--from-file <path>`, `--stdin`,
`--config-library <dir>`, `--claude-user-data-dir <dir>`, `--profile-id <id>`,
`--name <name>`, `--dry-run`, `--json`, `--help`.

What it does:

1. Decodes and strictly validates the bundle (`format: "relay-desktop-config"`,
   `version: 1`, allowed root fields, whitelisted `profile` keys, valid URLs
   and credential-kind fields). Rejects malformed base64, unknown keys, and
   invalid credentials before touching any file.
2. Resolves the Claude Desktop 3P application-data directory:
   - `--config-library <dir>` uses that directory directly.
   - `CLAUDE_USER_DATA_DIR` (or `--claude-user-data-dir`) uses that directory
     directly (no `-3p` suffix).
   - macOS: `~/Library/Application Support/Claude-3p`
   - Windows: `%LOCALAPPDATA%\Claude-3p`
   - Linux: `$XDG_CONFIG_HOME/Claude-3p` (default `~/.config/Claude-3p`)
3. Merges `profile` into `configLibrary/<profile-id>.json` (default Relay profile
   id `00000000-0000-4000-8000-00000000e1a0`), preserving unrelated keys
   (`managedMcpServers`, `preferences`, …) and removing stale Relay-owned
   credential fields from a previous credential kind.
4. Updates `configLibrary/_meta.json` with the Relay entry (`--name`, default
   `Relay`) and sets `appliedId` to the Relay profile, preserving other saved
   entries and unrelated metadata.
5. Sets `deploymentMode: "3p"` in `<app-data>/claude_desktop_config.json`,
   preserving unrelated keys.
6. Writes atomically with owner-only permissions and never prints the bundle,
   API key, or helper credentials in output (including `--json`).

Fully quit and reopen Claude Desktop after applying. The applier writes local
configuration; a managed MDM/profile policy still takes precedence over local
files, and if `CLAUDE_USER_DATA_DIR` is used the app must be launched with the
same value.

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

- **MCP / tools configuration:** Relay hosts its web-search endpoint at
  `POST <origin>/mcp/web-search` (and the tokenized managed URL
  `/mcp/web-search/<token>`) speaking both MCP JSON-RPC (`web_search` tool) and
  Claude Desktop's built-in Web Search custom-provider protocol (`{"q"}` →
  `{"results":[...]}`), backed by the configured Relay search provider. The Web
  search card's **Expose as enterprise Web search** toggle adds/removes Claude
  Desktop's built-in `server: "websearch"` connector in enterprise policy (and
  derives the matching managed HTTP MCP entry for Claude Code); authentication is
  automatic via the generated URL token (no manual header/API key needed). Other
  MCP servers still live in Claude Desktop's `managedMcpServers`, org plugins,
  or user extensions. A plain custom gateway does not deliver
  `managed/settings`. Per-MCP-server `headersHelper` is separate from the
  inference credential helper.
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
- **Push settings** to 3P Desktop devices: Claude Desktop pulls configuration
  from the bootstrap URL configured locally; Relay serves the central 3P
  bootstrap config at `GET /desktop/bootstrap` (configure it in **Enterprise →
  Desktop bootstrap server (3P)**). The minimal bootstrap snippet itself still
  has to be deployed once per device (MDM/script), and Claude Desktop decides
  when to re-fetch/apply updates. For Claude Code/Code sessions, `/managed/settings`
  is pulled automatically with the gateway credential.

## Rollout checklist

- [ ] Relay reachable over HTTPS with `PUBLIC_URL` set.
- [ ] `ROUTER_MASTER_KEY` and `ROUTER_ENCRYPTION_KEY` stored in a secret manager.
      `ROUTER_ENCRYPTION_KEY` also encrypts settings-backed secrets (bootstrap
      static key, bootstrap token, `OIDC_CLIENT_SECRET`); startup warns when
      stored secrets are plaintext or undecryptable.
- [ ] Claude Desktop model exposure configured and verified via
      `GET /v1/models` with a test key.
- [ ] OIDC issuer/audience/policies configured and tested with a non-admin user
      (expect filtered models) and an admin group (expect dashboard access).
      OIDC endpoints must be HTTPS (loopback HTTP only for dev); outbound
      provider/OIDC fetches reject redirects.
- [ ] Per-group budgets set; verify 402 `billing_error` behavior.
- [ ] Static/helper keys have explicit `allowed_models` globs and expiry.
- [ ] Claude Code / Code keys that must read `/managed/settings` have
      `config_delivery: true` (**Allow managed config delivery**); plain
      inference keys stay at 403.
- [ ] Helper-script deployments: the wrapper (`credential-helper.sh` / `.cmd`)
      is present at the configured path and executable, and `RELAY_CLIENT_KEY`
      or `RELAY_CLIENT_KEY_FILE` is provisioned on every endpoint.
- [ ] MDM profile deployed with `deploymentMode: "3p"` and
      `disableDeploymentModeChooser: true`.
- [ ] Optionally, central 3P bootstrap: **Enterprise → Desktop bootstrap server
      (3P)** configured and the minimal local snippet (`bootstrapUrl`,
      `X-Relay-Bootstrap-Token` header, `trustBootstrapDelivery: true`)
      deployed once per device; verify `GET /desktop/bootstrap` returns the
      expected flat profile and changes ETag when policy/models change. Use
      **Test as device** (`POST /admin/bootstrap-config/test`) with the device
      token and confirm `tokenAccepted: true`, a non-zero `modelCount`, and no
      warnings.
- [ ] Optional per-user sync: public OIDC client with redirect
      `http://127.0.0.1/callback` registered in **Identity → OIDC clients**,
      **Bootstrap OIDC client ID** set in **Enterprise → Desktop bootstrap
      server (3P)**, the `bootstrapOidc` snippet deployed once per device, and
      `/account/sync` verified with a test local user. Org policy (instructions
      prefix, MCP server names, marketplace keys) always wins conflicts.
- [ ] Logs and `/metrics` scraping enabled with `LOG_RETENTION_DAYS` set.
- [ ] Online backups scheduled (`POST /admin/backups` or
      `bun run scripts/backup.ts`) and `BACKUP_RETENTION_COUNT` chosen; verify
      `GET /readyz` returns `200` (it checks DB writability and returns `503`
      when the database or `DATA_DIR` is not writable).

## Environment variables touched by this guide

`ROUTER_MASTER_KEY`, `ROUTER_ENCRYPTION_KEY`, `PUBLIC_URL`, `DATA_DIR`,
`OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`,
`OIDC_GROUPS_CLAIM`, `OIDC_EMAIL_CLAIM`, `OIDC_SCOPES`, `BACKUP_RETENTION_COUNT`,
`STREAM_IDLE_TIMEOUT_MS` (Relay's per-stream idle abort; keep Desktop's
`inferenceStreamIdleTimeoutSec` below it and below any proxy idle timeout), and
`MAX_SSE_BUFFER_BYTES`. Full reference:
[Reference → Environment](./reference.md#environment).
