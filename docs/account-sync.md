# Account sync for Relay local accounts

Relay can store a **per-user profile** for each local Relay account and
deliver it to Claude Desktop and Claude Code as managed configuration:

- **Memories & instructions** — personal standing instructions.
- **Connectors** — personal MCP servers.
- **Skills** — personal Claude skills, distributed through a Relay-hosted
  plugin marketplace.

This is Relay's equivalent of Anthropic account sync for **Relay local
accounts** (the built-in OIDC Provider). It does **not** sign into or emulate
claude.ai and does not import Anthropic account data.

## Research findings: what Anthropic does (and what Relay can do)

- Claude.ai account customizations (connectors, skills, plugins) are saved to
  the Anthropic account. Claude Code in the terminal syncs claude.ai
  skills/plugins when signed in with that same claude.ai account (v2.1.273+),
  with opt-outs `syncClaudeAiSkills` and `syncClaudeAiPlugins`.
- Anthropic's official docs say terminal sync is **disabled** for: Claude apps
  gateway sessions, third-party providers, sessions authenticated only with an
  API key / `ANTHROPIC_AUTH_TOKEN` / `CLAUDE_CODE_OAUTH_TOKEN` / `apiKeyHelper`,
  or when `ANTHROPIC_BASE_URL` points away from Anthropic.
- Claude Desktop 3P does **not** sign into claude.ai for its configuration. Its
  bootstrap server supports per-user configuration via `bootstrapOidc`: a
  separate OIDC IdP public client using PKCE with a loopback redirect, and a
  Bearer token sent on `GET <bootstrapUrl>`. Managed keys include
  `organizationInstructions` (≤3000 chars), `managedMcpServers` (connectors),
  and `allowedPluginMarketplaces` (skills/plugins delivered through a plugin
  marketplace). The official bootstrap schema has **no `skillBundles`**; skills
  are distributed through plugins/marketplaces.

**Conclusion:** Relay cannot hijack or emulate claude.ai's account sync —
Anthropic-side sync only works against Anthropic's own account services and is
explicitly off for gateway / third-party-provider sessions. Relay instead
implements the **equivalent for Relay local accounts**:

1. OIDC Provider login identifies a local Relay user.
2. That user stores a sync profile on Relay (instructions, connectors, skills).
3. Relay overlays the profile onto the managed configuration it already
   delivers: Claude Desktop via `/desktop/bootstrap` (using `bootstrapOidc`),
   and Claude Code via `/managed/settings` (using the Relay provider Bearer
   token).
4. Personal skills are delivered through a Relay-hosted **personal plugin
   marketplace** (`relay-personal`, plugin `relay-skills`) backed by a
   deterministic archive.

## Sources

- [Skills and plugins sync to Claude Code (Claude changelog)](https://claude.com/changelog/claude-code-syncs-skills-and-plugins)
- [Plugin loading reference — sync from claude.ai, sign-in requirements (Claude Code docs)](https://code.claude.com/docs/en/plugins/loading)
- [Connectors, skills, and plugins overview (Claude.ai docs)](https://claude.com/docs/extend/overview)
- [Deploy with a bootstrap server — `bootstrapOidc`, `bootstrapUrl`, per-user config (Claude Desktop docs)](https://claude.com/docs/third-party/claude-desktop/bootstrap)
- [Add managed MCP servers — `managedMcpServers` (Claude Desktop docs)](https://claude.com/docs/third-party/claude-desktop/managed-mcp-servers)
- [Set up a plugin marketplace — `allowedPluginMarketplaces`, `marketplace.json` (Claude Desktop docs)](https://claude.com/docs/third-party/claude-desktop/plugin-marketplaces)
- [Create a marketplace — marketplace/plugin schema (Claude Code docs)](https://code.claude.com/docs/en/plugin-marketplaces)
- [Claude Code settings — managed settings, `extraKnownMarketplaces`, `enabledPlugins` (Claude Code docs)](https://code.claude.com/docs/en/settings)

## Data model and limits

Profiles live in the `user_sync_profiles` table (created automatically on both
SQLite and PostgreSQL; deleted when the local user is deleted):

| Column | Type | Meaning |
| --- | --- | --- |
| `user_id` | TEXT (PK) | Local Relay user ID. |
| `instructions` | TEXT | Memories/instructions, default `''`. |
| `connectors` | TEXT (JSON array) | MCP servers, default `[]`. |
| `skills` | TEXT (JSON array) | `{name, description, instructions}`, default `[]`. |
| `updated_at` | TEXT (ISO timestamp) | Last save. |

Validation (all enforced on save; failures return `400` with a code):

| Field | Limit / rule |
| --- | --- |
| `instructions` | String, max **3000** characters, no NUL characters. Delivered to Claude Desktop as `organizationInstructions` and `claudeCodeSettings.claudeMd`; to Claude Code as `claudeMd`. |
| `connectors` | Array, max **100** MCP servers. Same validation as managed MCP servers (`name`, `transport`: `http`/`sse`/`stdio`, plus `url`/`headers` or `command`/`args`/`env`, optional `toolTimeoutSec`, `toolPolicy`, `defaultState`). Disallowed names (`__proto__`, `constructor`, `prototype`) and duplicate names are rejected. Org-managed servers win name conflicts. |
| `skills` | Array, max **50** entries; total JSON ≤ **512 KB**. Each entry has only `name`, `description` (optional, default = name, max **500** chars), `instructions` (required string, max **20,000** chars); no NUL characters. `name` must match `^[a-z0-9][a-z0-9-]{0,63}$` and be unique within the profile. Unknown keys are rejected. |

Input documents accept only `instructions`, `connectors`, and `skills`. The
HTML form sends `instructions`, `connectors_json`, and `skills_json` (JSON
array strings); the JSON API accepts either those form fields or native
`connectors`/`skills` arrays.

**Secrets:** connector `headers`/`env` values are part of your connector
configuration and are stored with the profile. They are never logged, and audit
events record no profile content. Do not put unrelated secrets in
instructions or skills.

## Self-service account UI and API

Sign in as a local Relay account, open `/account`, and choose **Account sync**
(`/account/sync`). The account page shows counts for memories/instructions,
connectors, and skills. The form edits:

- **Memories & instructions** — textarea (maxlength 3000).
- **Connectors (JSON array)** — MCP server definitions.
- **Skills (JSON array)** — `{ "name", "description", "instructions" }`.

The routes require an active local session (`relay_user_session`); when signed
out, HTML requests redirect to `/login?return_to=/account/sync` and JSON
requests return `401 unauthorized`. The provider must be enabled (otherwise
provider-disabled responses apply).

| Endpoint | Method | Behavior |
| --- | --- | --- |
| `/account` | `GET` | Account page; includes **Account sync** link and profile counts. |
| `/account/sync` | `GET` | HTML edit form, or JSON `{ok:true, profile}` when a JSON request is detected. |
| `/account/sync` | `POST` | Validate and save the profile. HTML: redirect to `/account/sync?saved=1`; JSON: `{ok:true, profile}`. Invalid input returns `400` (`invalid_instructions`, `invalid_connectors`, `invalid_skills`, `invalid_request`) as JSON or a re-rendered form. |

Audit event for self-service saves: `oidc.account_sync.update` (principal =
user ID, email, IP; **no profile content**).

## Relay-hosted personal plugin marketplace

Skills are delivered as a plugin marketplace hosted by Relay itself:

| Endpoint | Method | Behavior |
| --- | --- | --- |
| `/account-sync/marketplace.json` | `GET` | Marketplace catalog named `relay-personal`, owner `{name:"Relay"}`, containing plugin `relay-skills` with an `archive` source `{source:"archive", url:"<origin>/account-sync/plugins/<sha256>.zip", sha256:"<sha256>"}` and per-plugin `installationPreference: "auto_install"`. When the user has no skills, returns the marketplace with `plugins: []`. |
| `/account-sync/plugins/<sha256>.zip` | `GET` | Deterministic zip archive for the user's skills. Path must end in `.zip` with a 64-hex SHA-256; a wrong hash or empty skills returns `404`. |

Archive layout:

```text
.claude-plugin/plugin.json     # {"name":"relay-skills","version":"1.0.0","description":"Personal skills synced from your Relay account"}
skills/<name>/SKILL.md         # YAML front matter: name, JSON-quoted description, then instructions
```

The zip is built deterministically: store method (no compression), fixed DOS
time/date (1980-01-01 00:00:00), UTF-8 filenames, sorted skill names, and
`.claude-plugin/plugin.json` first. The SHA-256 of the archive is therefore
stable for the same skill set and is used both as the file name and the
`sha256` in the marketplace source.

**Authorization:** both endpoints require a valid Relay OIDC Provider **Bearer**
token (access or ID token) for an **active local user**, whose `aud` matches an
**enabled** registered OIDC client. Only the `Authorization: Bearer` header is
accepted (not `x-api-key`). Responses are `Cache-Control: no-store`; missing or
invalid tokens return `401 {"error":"invalid_token","error_description":"A valid Relay provider bearer token is required"}`. Each user can only fetch their own marketplace/archive.

## Claude Desktop delivery (`bootstrap_oidc`)

Claude Desktop 3P does not sign into claude.ai for managed config. To deliver
per-user profiles, enable **bootstrap OIDC**: Desktop signs the user in against
Relay's built-in OIDC Provider and sends the resulting Bearer token to
`GET <bootstrapUrl>`, which lets Relay identify the local user and overlay their
profile.

### 1. Create a public OIDC client in Identity

In **Identity → OIDC clients** (or `POST /admin/oidc-clients`), create a
client for Claude Desktop bootstrap:

- **Confidential:** `false` (public client — Desktop is a native public PKCE
  client; do not issue/use a client secret for bootstrap).
- **Redirect URIs:** include `http://127.0.0.1/callback` (Desktop's loopback
  redirect). Add any other loopback redirect Desktop needs for your build.
- **Scopes:** include `openid` and the claims Desktop needs; the bootstrap
  default is `openid profile email offline_access` (must be a subset of the
  client's scopes; `openid` is always required).
- **Enabled:** `true` (a disabled client cannot authenticate provider tokens).

Example:

```bash
curl -s -X POST http://localhost:4000/admin/oidc-clients \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{
    "name": "Claude Desktop bootstrap",
    "confidential": false,
    "redirect_uris": ["http://127.0.0.1/callback"],
    "scopes": "openid profile email offline_access"
  }'
```

The returned `client.client_id` (for example `relay-…`) is the Bootstrap OIDC
client ID.

### 2. Configure Bootstrap OIDC in the Desktop bootstrap server

In **Dashboard → Enterprise → Desktop bootstrap server (3P)** set **Bootstrap
OIDC client ID** (and optional scopes), or use the admin API:

```bash
curl -s -X POST http://localhost:4000/admin/bootstrap-config \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{
    "credential_kind": "interactive",
    "models": "visible",
    "require_token": true,
    "bootstrap_oidc": { "clientId": "relay-…" }
  }'
```

`bootstrap_oidc` is stored inside `desktop_bootstrap_config` as
`{clientId, scopes?}` (`scopes` defaults to
`openid profile email offline_access`). Saving with `bootstrap_oidc` keeps any
stored static bootstrap token, but the generated minimal local snippet prefers
`bootstrapOidc` and omits static `bootstrapHeaders` when it is set.

### 3. Deploy the minimal local snippet (once per device)

With `bootstrap_oidc` configured, `GET /admin/bootstrap-config` returns a
minimal snippet using `bootstrapOidc`. The issuer is the configured OIDC Provider issuer when set, otherwise the public origin of the
bootstrap endpoint (`new URL(endpoint).origin`), so set `PUBLIC_URL` correctly:

```json
{
  "deploymentMode": "3p",
  "disableDeploymentModeChooser": true,
  "bootstrapEnabled": true,
  "bootstrapUrl": "https://relay.example.com/desktop/bootstrap",
  "bootstrapOidc": {
    "clientId": "relay-…",
    "issuer": "https://relay.example.com",
    "scopes": "openid profile email offline_access"
  },
  "trustBootstrapDelivery": true
}
```

Without `bootstrap_oidc`, the snippet instead carries
`"bootstrapHeaders": { "X-Relay-Bootstrap-Token": "relay-boot-…" }` when
`require_token` is true. The static token/admin path continues to work and
returns the global (org) profile only — **no per-user overlay**.

### 4. What Desktop receives

`GET /desktop/bootstrap` accepts:

- a valid Relay provider Bearer token (access or ID token for an active local
  user, `aud` = enabled client) — **accepted even when `require_token: true`**;
- the static `X-Relay-Bootstrap-Token` header (when configured);
- an admin credential when `require_token: true`.

For a provider-token user, Relay builds the normal desktop config, then
overlays that user's profile:

| Profile field | Overlay |
| --- | --- |
| `instructions` | Appended to existing organization **`organizationInstructions`** (existing org text comes first, `\n\n` separator; combined text truncated to 3000 chars) **and** to `claudeCodeSettings.claudeMd`. Org policy remains the prefix and wins priority. |
| `connectors` | Appended to **`managedMcpServers`** array using the existing desktop MCP entry shape. Servers whose `name` already exists in org policy are skipped (org wins). |
| `skills` | Appends an **`allowedPluginMarketplaces`** entry: `{ "source": "url", "url": "<origin>/account-sync/marketplace.json", "expectedName": "relay-personal", "credentialKind": "inferenceCredential", "installationPreference": "available" }`. The catalog's plugin `relay-skills` carries per-plugin `installationPreference: "auto_install"` and its archive `sha256`; Desktop uses the user's inference credential to fetch the marketplace/zip from Relay. If an entry with `expectedName: "relay-personal"` or the same URL already exists, none is added. |

Response remains the flat managed profile with `ETag`/`If-None-Match` (304) and
`Cache-Control: no-store`; the ETag changes when the user's profile changes.
Bootstrap static-token/admin requests return the global profile only.

> **Note:** Claude Desktop's exact plugin auto-install/refresh behavior depends
> on the Desktop version, `trustBootstrapDelivery`, and Desktop's own polling.
> Relay serves the marketplace, archive, and `sha256`; a client that does not
> auto-install can still install/enable `relay-skills` from the
> `relay-personal` marketplace manually.

## Claude Code delivery

`GET /managed/settings` and `GET /managed/desktop-profile` also overlay the
profile for the authenticated local user:

- **Provider Bearer token** (Relay OIDC Provider access or ID token for an
  active local user) — accepted as the user's **own account credential**;
  no `config_delivery` key flag is needed for this own-account token. The
  profile is overlaid, and when a bearer token is present **and** the user has
  skills:
  - `extraKnownMarketplaces["relay-personal"] = { source: { source: "url", url: "<origin>/account-sync/marketplace.json", headers: { Authorization: "Bearer <token>" } }, autoUpdate: true }` (if not already set by org policy), and
  - `enabledPlugins["relay-skills@relay-personal"] = true` (if not already set).
- **Existing credential rules are unchanged:** master key, admin-scope client
  key, or an inference client key with `config_delivery: true` (plain inference
  keys get `403 permission_error`). For these non-provider credentials, if the
  authenticated OIDC relying-party principal has an email matching an active
  local user, Relay overlays that user's **instructions and connectors only**
  (no marketplace, because there is no provider Bearer token to put in the
  marketplace headers). In that case the profile is keyed by email matching.
- Overlay details: `claudeMd` gets the instructions appended; `managedMcpServers`
  (object keyed by server name) gets connector entries via the Claude Code MCP
  entry shape, skipping names already present (org wins); marketplace entries
  skip existing `relay-personal` / `relay-skills@relay-personal` settings.

Responses keep `ETag`/`If-None-Match` and `no-store`. **Token expiry:** the
provider access token placed in the Claude Code marketplace `Authorization`
header expires with its normal token lifetime; managed settings are refetched
(expected) so a refreshed token replaces it. If the token expires before a
refresh, marketplace fetches fail until settings are fetched again with a fresh
token.

## Admin API

All admin routes require admin authentication. Profile content is never
included in audit details.

| Endpoint | Method | Behavior |
| --- | --- | --- |
| `/admin/users/:id/sync` | `GET` | `{ok:true, profile}` (`user_id`, `instructions`, `connectors`, `skills`, `updated_at`) or `404 not_found`. |
| `/admin/users/:id/sync` | `PUT` / `PATCH` | Validate and replace/save the profile; body uses `instructions`, `connectors`, `skills`; returns `{ok:true, profile}`; audit `oidc.user.sync_update`. `400` with `invalid_*` codes on validation failure. |
| `/admin/users/:id/sync` | `DELETE` | Reset the profile to empty; returns `{ok:true, profile}`; audit `oidc.user.sync_update` with detail `reset`. |

Example:

```bash
curl -s -X PUT http://localhost:4000/admin/users/$USER_ID/sync \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{
    "instructions": "Prefer concise answers and cite Relay docs.",
    "connectors": [
      { "name": "docs", "transport": "http", "url": "https://mcp.example.com/mcp" }
    ],
    "skills": [
      { "name": "release-notes", "description": "Draft release notes", "instructions": "Summarize merged changes..." }
    ]
  }'
```

Deleting a local user cascades and removes their sync profile.

## Security notes

- **Provider bearer validation:** the token must be a well-formed JWT, the
  built-in OIDC Provider must be enabled and have a signing key, the signature,
  issuer (configured issuer or public origin), and expiry must verify,
  `token_use` must be `access` or `id`, `sub` must resolve to an **active**
  local user, and `aud` must match an **enabled** registered OIDC client.
  Tokens are accepted **only** via the `Authorization: Bearer` header (never
  `x-api-key`) and are never logged.
- **Own-data only:** `/account/sync` requires the owning local session (or JSON
  `401`); admin endpoints require admin auth; marketplace and archive endpoints
  serve only the authenticated user's own profile and require the same user's
  provider bearer token. A wrong archive hash (or no skills) returns `404`; the
  `:file` path is validated as `<64 hex>.zip`.
- **No content in audit/logs:** `oidc.account_sync.update` and
  `oidc.user.sync_update` record actor/email/IP only, not instructions,
  connectors, skills, or headers. Connector `headers`/`env` are sensitive —
  stored in the profile but never returned by audit or logs.
- **Limits:** instructions ≤3000 chars; connectors ≤100 (managed-MCP
  validation); skills ≤50, ≤512 KB total, name regex, unique names,
  description ≤500, instructions ≤20k; NUL and prototype-pollution keys
  rejected.
- **Organization policy wins:** existing `organizationInstructions`
  (prefix/truncation), `managedMcpServers` names, `claudeMd`,
  `allowedPluginMarketplaces`, `extraKnownMarketplaces`, and `enabledPlugins`
  entries are never overwritten by a user profile. A user cannot shadow an
  org-managed MCP server name or replace org instructions.
- **Archive determinism:** stored (uncompressed) zip with fixed timestamps,
  sorted entries, and SHA-256-addressed download; `Content-Type: application/zip`,
  `Content-Disposition`-free bytes, `Cache-Control: private, no-store`,
  `X-Content-Type-Options: nosniff`.
- **Static bootstrap token:** when `bootstrap_oidc` is not used, the static
  bootstrap token identifies no user; it returns the global profile only. Use
  `bootstrap_oidc` for per-user sync.

## Limitations and boundaries

- **No claude.ai import/API sync.** Relay does not call Anthropic account APIs,
  does not read claude.ai connectors/skills/plugins/memories, and cannot make
  claude.ai sync work through a gateway.
- **Conversations, projects, and chats are not synced.** Only instructions,
  MCP connectors, and skill definitions.
- **"Memories" are managed instructions.** Relay delivers them as
  `organizationInstructions` / `claudeMd`, not into Anthropic's claude.ai
  memory store. There is no automatic memory extraction or per-conversation
  memory.
- **Skills sync is one-way Relay → client.** Skills created or edited in a
  client (including Claude Code's synced claude.ai skills) are not uploaded to
  Relay. A user's client-created skills stay local.
- **Connector OAuth sign-ins stay on the device.** Relay delivers MCP server
  definitions (and any configured headers/env); OAuth tokens obtained by Claude
  Desktop/Code remain in the client. Relay does not broker connector OAuth.
- **Enterprise policy wins conflicts** (instructions prefix, MCP server names,
  marketplace/plugin keys). Profile additions are additive only.
- **Provider token lifetime in Claude Code marketplace headers** is the access
  token's lifetime; managed settings must be refetched with a fresh token when
  it expires.
- **External-idp/email-matching path:** users matched by OIDC email get
  instructions/connectors only (no marketplace) unless they authenticate with a
  Relay provider Bearer token. Email matching uses the relying-party principal's
  `email` claim and an active local user with that email.
- **Bootstrap static-token mode has no per-user identity** and returns the
  global profile.
- **Claude Desktop plugin behavior depends on the Desktop version and
  `trustBootstrapDelivery`**; Relay provides the marketplace catalog, archive,
  and SHA-256, but cannot force a client to install/refresh immediately.
- **Provider disabled:** when the built-in OIDC Provider is disabled,
  `/account/sync` returns provider-disabled responses and provider bearer
  tokens are rejected (`401` on marketplace/archive, no per-user overlay on
  delivery endpoints).

## Troubleshooting quick table

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `/account-sync/marketplace.json` or `/account-sync/plugins/<hash>.zip` returns `401 {"error":"invalid_token"}` | Missing/invalid/expired provider Bearer token; token sent as `x-api-key`; user disabled/deleted; client disabled; provider disabled; no signing key. | Send `Authorization: Bearer <access_or_id_token>` from a token issued by this Relay provider; enable the OIDC client and provider; re-authenticate. Only Bearer header is accepted. |
| Archive returns `404` after marketplace listed it | Skills changed (hash mismatch), no skills, path not `<64 hex>.zip`, or another user's hash. | Refetch marketplace.json and use the new `sha256`; archives are per-user. |
| `GET /desktop/bootstrap` returns `401` with `bootstrapOidc` | Desktop token rejected (issuer/origin mismatch, disabled client, expired token, inactive user), or `PUBLIC_URL` wrong so issuer in the snippet differs from provider issuer. | Set `PUBLIC_URL` to the public origin; ensure the snippet `bootstrapOidc.issuer` equals the provider issuer; keep the OIDC client enabled and public with redirect `http://127.0.0.1/callback`; re-sign in. |
| Desktop bootstrap sign-in fails at the IdP | Public client not registered with Desktop's loopback redirect, or scopes missing/unsupported (`openid` required). | Register `http://127.0.0.1/callback` (and Desktop's redirect) on a public client; use scopes subset of the client's, e.g. `openid profile email offline_access`. |
| Desktop receives config but no personal instructions/connectors/skills | Static bootstrap token/admin credential used (no per-user identity); or `bootstrap_oidc` not set; or profile empty. | Use `bootstrap_oidc` and sign Desktop in as the local user; check `/account/sync` profile has content. Static token mode returns global profile only. |
| Org connector/instruction not replaced by user's | Expected: organization policy wins name conflicts and prefixes instructions (combined text truncated at 3000 chars). | Rename the user connector; keep user additions additive. |
| Save fails `instructions must be at most 3000 characters` | Instructions limit exceeded. | Shorten instructions; org instructions may already consume part of the 3000-char Desktop budget. |
| Save fails `invalid_connectors` / `invalid_skills` | MCP validation failed (transport/url/command/headers), >100 connectors, >50 skills, bad skill name regex, duplicate name, unknown key, description >500, instructions >20,000, or >512 KB total. | Fix per the limits table; the error message names the index/field. |
| Skills never appear in Claude Desktop | Desktop version does not auto-install marketplaces, `trustBootstrapDelivery` is false/not accepted, plugin policy disables marketplaces, or ETag not refreshed yet. | Check Desktop's plugin/marketplace settings, `trustBootstrapDelivery: true`, and org policy (`userPluginMarketplacesEnabled`); manually add/enable `relay-skills` from `relay-personal`; wait for Desktop refresh. |
| Skills disappear or 401 in Claude Code marketplace | The Bearer token embedded in `extraKnownMarketplaces["relay-personal"].source.headers` expired, or the provider token lacks access to the client/aud. | Refetch `/managed/settings` with a fresh provider token (expected behavior); re-authenticate Claude Code with the Relay account. |
| Connector shows in profile but not in client | Org policy already has same `name` (org wins), or client rejects URL hygiene (HTTPS/non-loopback). | Use a unique name; use HTTPS MCP URL. |
| `/account/sync` returns `404 provider_disabled` | Built-in OIDC Provider disabled. | `POST /admin/oidc-provider/config {"enabled":true}`. |
| Admin `PUT /admin/users/:id/sync` returns `404 not_found` | Unknown user ID. | Use an ID from `GET /admin/users`. |
