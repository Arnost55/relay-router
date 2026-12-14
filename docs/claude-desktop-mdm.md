# Claude Desktop managed deployment guide

This guide covers rolling out Relay to Claude Desktop through MDM / managed
configuration. It complements [planned-features.md](./planned-features.md).

## Ground rules

- `inferenceGatewayBaseUrl` is the Relay origin **without `/v1`**
  (for example `https://relay.example.com`). Claude Desktop appends
  `/v1/messages` and `/v1/models`.
- Use HTTPS in production. Loopback (`http://127.0.0.1:4000`) is fine for local
  testing only.
- `inferenceGatewayAuthScheme` is `"bearer"` or `"x-api-key"`. Interactive and
  OIDC credential kinds always use Bearer.
- Set `deploymentMode: "3p"` and `disableDeploymentModeChooser: true` so users
  cannot fall back to Anthropic-hosted accounts.
- Enable model exposure in Relay (**Settings → Claude Desktop models**) so
  non-Claude models appear as `claude-*` IDs. Set the alias family tier if
  sub-agents should resolve tier requests to custom models.

## Credential kinds

### 1. Static gateway key

Best for bootstrap, evaluation, or a single shared team key.

```json
{
  "inferenceProvider": "gateway",
  "inferenceGatewayBaseUrl": "https://relay.example.com",
  "inferenceGatewayAuthScheme": "x-api-key",
  "inferenceCredentialKind": "api-key",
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
  "inferenceCredentialHelper": "C:\\Program Files\\Relay\\credential-helper.ts",
  "inferenceCredentialHelperTtlSec": 3600
}
```

Point the helper at `scripts/credential-helper.ts` in this repo (or a packaged
copy). It reads `RELAY_CLIENT_KEY` or `RELAY_CLIENT_KEY_FILE` and can emit the
`{"token":"…","headers":{}}` form with `--json`. `CLAUDE_HELPER_CONTEXT` is set
by Desktop to `interactive`, `mid-session-refresh`, `setup-test`,
`scheduled-task`, or `background`; the helper should exit non-zero when no
credential is available. Diagnostics must go to stderr only.

### 3. Identity-provider sign-in (OIDC)

Users sign in at your IdP. Desktop is a public PKCE client and forwards the
resulting token to Relay as Bearer; Relay validates it and applies group
policies.

```json
{
  "inferenceProvider": "gateway",
  "inferenceGatewayBaseUrl": "https://relay.example.com",
  "inferenceGatewayAuthScheme": "bearer",
  "inferenceCredentialKind": "oidc",
  "inferenceGatewayOidc": "{\"clientId\":\"<desktop-public-client-id>\",\"issuer\":\"https://idp.example.com\",\"scopes\":\"openid profile email offline_access\"}"
}
```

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
  "inferenceGatewayAuthScheme": "bearer",
  "inferenceCredentialKind": "interactive"
}
```

1. Desktop posts to `/oauth/device_authorization` and shows the user code.
2. The user opens `<PUBLIC_URL>/device`, signs in with the master key or SSO
   admin, and approves the code.
3. Desktop polls `/oauth/token` and receives a Relay client key (1 h) plus a
   refresh token (30 d). Refresh rotates and revokes the previous key.
4. Set `PUBLIC_URL` behind a proxy so verification links and discovery metadata
   use the public origin.

Device state is in memory (single instance). Restarting Relay cancels pending
logins; issued keys persist in SQLite until revoked.

## Session and model settings

```json
{
  "inferenceModels": ["claude-sonnet-4-5", "claude-glm-4-6"],
  "inferenceStreamIdleTimeoutSec": 120,
  "inferenceSessionLifetimeSec": 28800,
  "inferenceCredentialHelperTtlSec": 3600
}
```

- `inferenceModels` should list the public IDs returned by `GET /v1/models`
  (the Claude-normalized aliases when exposure is enabled).
- `inferenceStreamIdleTimeoutSec` should be below Relay's
  `UPSTREAM_TIMEOUT_MS` and any proxy idle timeout.
- `inferenceSessionLifetimeSec` controls how long Desktop keeps a session
  before re-authenticating.

## What the gateway cannot do

- **MCP / tools configuration** is not part of the gateway. MCP servers live in
  Claude Desktop's `managedMcpServers`, org plugins, or user extensions. A
  plain custom gateway does not deliver `managed/settings`. Per-MCP-server
  `headersHelper` is separate from the inference credential helper.
- **Server-side tools** such as `web_search` require an upstream that supports
  them. Relay forwards tool definitions and `anthropic-beta` headers verbatim to
  Anthropic-native upstreams; OpenAI-compatible upstreams get translated tool
  definitions and cannot execute Anthropic server-side tools.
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
- [ ] MDM profile deployed with `deploymentMode: "3p"` and
      `disableDeploymentModeChooser: true`.
- [ ] Logs and `/metrics` scraping enabled with `LOG_RETENTION_DAYS` set.
