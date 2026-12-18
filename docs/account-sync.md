# Relay Account Sync (memories, connectors, skills)

**Relay Account Sync is Relay's own per-user synchronization service** for
local Relay accounts. Relay is the source of truth: profiles are stored on the
Relay server and served by Relay to clients that authenticate with a Relay
account. No Anthropic account, claude.ai API, or external sync service is used.

Each local Relay user gets a **per-user profile**:

- **Instructions** — personal standing instructions (≤3000 characters).
- **Memories** — structured memory entries (≤100, 500 characters each),
  delivered as bullet lines alongside instructions; may be edited manually,
  uploaded by clients, or captured automatically from explicit inference
  prompts.
- **Connectors** — personal MCP servers.
- **Skills** — personal skills, distributed through a Relay-hosted plugin
  marketplace.

## How Relay sync works

1. The built-in OIDC Provider identifies the local Relay user when they sign in.
2. The user (or a client with an `account_sync`-scoped token) stores the sync
   profile on Relay via `/account/sync`, `/admin/users/:id/sync`, or the
   client-authenticated `/account-sync/profile` write API.
3. Relay serves that profile to clients with the user's Relay credential:
   - **Relay native API:** `GET /account-sync/profile` (read) and
     `PUT`/`PATCH`/`DELETE /account-sync/profile`, `POST /account-sync/memories`
     (write, requires the `account_sync` scope) with the Relay provider Bearer
     token.
   - **Claude Desktop:** `/desktop/bootstrap` with `bootstrapOidc` sign-in;
     Relay overlays instructions + memories, connectors, and the personal
     marketplace.
   - **Claude Code:** `/managed/settings` and `/managed/desktop-profile` with
     the Relay provider Bearer token; Relay overlays `claudeMd`,
     `managedMcpServers`, and the personal marketplace.
4. Personal skills are delivered through a Relay-hosted **personal plugin
   marketplace** (`relay-personal`, plugin `relay-skills`) backed by a
   deterministic archive with a SHA-256 address.
5. **Automatic memory capture:** when a local user (or a principal matched to a
   local user by email) makes an inference request through Relay with
   `auto_capture` enabled, explicit memory commands in the latest user message
   are appended to the user's memories. See [Automatic memory
   capture](#automatic-memory-capture).

### Client delivery note

Relay does not use an external sync service; clients only need to understand
their standard managed-config formats. Claude Desktop 3P accepts per-user
configuration from a bootstrap server via `bootstrapOidc`, using
`organizationInstructions`, `managedMcpServers`, and plugin marketplaces.
Claude Code accepts managed settings via its gateway fetch
(`extraKnownMarketplaces`, `enabledPlugins`, `managedMcpServers`, `claudeMd`).
Relay maps its own profile onto those client-side formats.

## Data model and limits

Profiles live in the `user_sync_profiles` table (created automatically on both
SQLite and PostgreSQL; deleted when the local user is deleted):

| Column | Type | Meaning |
| --- | --- | --- |
| `user_id` | TEXT (PK) | Local Relay user ID. |
| `instructions` | TEXT | Personal instructions, default `''`. |
| `connectors` | TEXT (JSON array) | MCP servers, default `[]`. |
| `skills` | TEXT (JSON array) | `{name, description, instructions}`, default `[]`. |
| `memories` | TEXT (JSON array) | Structured memory strings, default `[]`. |
| `auto_capture` | INTEGER (`0`/`1`) | Capture explicit memory commands from inference prompts, default `1` (`true`). |
| `revision` | INTEGER | Monotonic revision for optimistic concurrency; starts at `0`, increments on every save, resets to `0` when the profile is deleted/reset. |
| `updated_at` | TEXT (ISO timestamp) | Last save. |

Validation (all enforced on save; failures return `400` with a code):

| Field | Limit / rule |
| --- | --- |
| `instructions` | String, max **3000** characters, no NUL characters. Delivered to Claude Desktop as `organizationInstructions` and `claudeCodeSettings.claudeMd`; to Claude Code as `claudeMd`. |
| `memories` | Array of strings, max **100** entries, each trimmed non-empty, max **500** characters, no NUL characters, no duplicate entries (case-insensitive), total JSON ≤ **64 KB**. Delivered as `- <memory>` bullet lines after instructions. |
| `auto_capture` | Boolean, default `true`. Controls automatic memory capture from inference prompts. |
| `connectors` | Array, max **100** MCP servers. Same validation as managed MCP servers (`name`, `transport`: `http`/`sse`/`stdio`, plus `url`/`headers` or `command`/`args`/`env`, optional `toolTimeoutSec`, `toolPolicy`, `defaultState`). Disallowed names (`__proto__`, `constructor`, `prototype`) and duplicate names are rejected. Org-managed servers win name conflicts. |
| `skills` | Array, max **50** entries; total JSON ≤ **512 KB**. Each entry has only `name`, `description` (optional, default = name, max **500** chars), `instructions` (required string, max **20,000** chars); no NUL characters. `name` must match `^[a-z0-9][a-z0-9-]{0,63}$` and be unique within the profile. Unknown keys are rejected. |

Input documents accept only `instructions`, `connectors`, `skills`, `memories`,
and `auto_capture`. The HTML form sends `instructions`, `memories_text` (one
memory per line), `auto_capture` (`0`/`1`), `connectors_json`, and `skills_json`
(JSON array strings); the JSON API accepts either those form fields or native
`connectors`/`skills`/`memories` arrays.

**Secrets:** connector `headers`/`env` values are part of your connector
configuration and are stored with the profile. They are never logged, and audit
events record no profile content. Do not put unrelated secrets in
instructions or skills.

## Self-service account UI and API

Sign in as a local Relay account, open `/account`, and choose **Account sync**
(`/account/sync`). The account page shows counts for instructions characters,
memories, connectors, and skills. The form edits:

- **Instructions** — textarea (maxlength 3000).
- **Memories (one per line)** — structured memory entries; also available via
  the automatic capture checkbox.
- **Automatically capture memories from inference prompts** — checkbox mapped
  to `auto_capture`.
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
| `/account/sync` | `POST` | Validate and save the profile. HTML: redirect to `/account/sync?saved=1`; JSON: `{ok:true, profile}`. Invalid input returns `400` (`invalid_instructions`, `invalid_connectors`, `invalid_skills`, `invalid_memories`, `invalid_auto_capture`, `invalid_request`) as JSON or a re-rendered form. |

Audit event for self-service saves: `oidc.account_sync.update` (principal =
user ID, email, IP; **no profile content**).

## Relay-native sync API (client-authenticated)

Clients can read and write the local user's profile directly with a Relay OIDC
Provider **Bearer** token (`Authorization: Bearer <token>`). Reads accept an
access or ID token; **writes require an access token** (ID tokens are front-channel
artifacts and never authorize writes). This makes sync **bidirectional**:
clients upload profile changes, and Relay serves them back through
`/account-sync/profile` and the managed-config delivery surfaces.

| Endpoint | Method | Behavior |
| --- | --- | --- |
| `/account-sync/profile` | `GET` | Returns `{ok:true, profile}` (`user_id`, `instructions`, `connectors`, `skills`, `memories`, `auto_capture`, `revision`, `updated_at`). Sets `ETag: "<revision>"` and `cache-control: no-store`; supports `If-None-Match` (`304`). Any valid provider token for the active local user may read. |
| `/account-sync/profile` | `PUT` | Replace the full profile. Requires an `account_sync` scope in the token (`403 insufficient_scope` otherwise). Optional `expected_revision` (non-negative integer) or `If-Match: "<revision>"` performs optimistic concurrency: mismatch returns `409` with `{ok:false, error:{code:"conflict", message}, current}`. Returns `{ok:true, profile}` and the new `ETag`. |
| `/account-sync/profile` | `PATCH` | Partial update of `instructions`, `connectors`, `skills`, `memories`, `auto_capture` (unknown keys rejected). Same `account_sync` scope and `expected_revision` / `If-Match` conflict handling as `PUT`. |
| `/account-sync/profile` | `DELETE` | Reset the profile to empty (`revision` returns to `0`). Requires `account_sync`. Returns `{ok:true, profile}`. |
| `/account-sync/memories` | `POST` | Append memories: body `{text: "..."}` (single string, ≤500 chars) or `{memories: ["...", ...]}` (≤100 entries). Skips duplicates, empty/invalid entries, and entries beyond the 100 cap; returns `{ok:true, added:[...], profile}`. Requires `account_sync`. |

Conflict semantics (`PUT`/`PATCH`):

- Omit `expected_revision` / `If-Match` for last-write-wins.
- Send `expected_revision` in the JSON body **or** an `If-Match: "<revision>"`
  header (quoted revision, e.g. `If-Match: "2"`); if both are supplied they
  must match. `If-Match: *` is accepted as no expected revision.
- A stale revision returns `409` with the current profile so the client can
  merge and retry.
- Every successful save increments `revision` and changes the `ETag`; clients
  can poll with `If-None-Match` to avoid transferring unchanged profiles.

Example:

```bash
# Read current profile and revision
curl -s http://localhost:4000/account-sync/profile \
  -H "Authorization: Bearer $ACCESS_TOKEN"

# Upload an updated profile with conflict detection
curl -s -X PATCH http://localhost:4000/account-sync/profile \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'If-Match: "1"' -H "content-type: application/json" \
  -d '{
    "memories": ["Prefers concise answers", "Works on Relay"],
    "auto_capture": true
  }'

# Append a single memory (created by a client-side memory tool)
curl -s -X POST http://localhost:4000/account-sync/memories \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "content-type: application/json" \
  -d '{ "text": "Uses Bun for scripts" }'
```

To call the write endpoints, the OIDC client must request the `account_sync`
scope (in addition to `openid`). Tokens without it can still read
`/account-sync/profile`, marketplace, and archive endpoints. Writes are
attributed to the local user resolved from the token; profile content is never
written to audit events or logs.

## Automatic memory capture

> **Experimental (off by default):** All three chat-sync features — explicit
> `"remember ..."` capture, passive `CLAUDE.md`/`MEMORY.md`/`mcp__memory__*`
> tool-action capture, and `relay-memory` / `POST /mcp/memory` delivery and tool
> execution — are experimental and disabled by default (`chat_sync_enabled: false`
> in `GET`/`POST /admin/settings`). Enable them via **Settings → Experimental →
> Chat-based account sync** or `POST /admin/settings` with
> `{"chat_sync_enabled": true}`.

When `chat_sync_enabled` is `true` and a Relay inference request is authenticated as a local Relay user (a Relay
OIDC Provider JWT via `Authorization: Bearer` or `x-api-key`, a device-flow
token or API key linked to a local user, or, when `ACCOUNT_SYNC_EMAIL_MATCH=1`
is set, an external OIDC relying-party principal whose email matches an active
local user), Relay inspects the **latest user message** for explicit memory
commands and appends them to that user's `memories`:

- Recognized anchors (case-insensitive, one per line): `remember that ...`,
  `remember: ...`, `remember - ...`, and `memory: ...` / `relay-memory: ...`
  (including after a conversational/polite prefix such as `"Hey Claude,
  remember that ..."` or `"Can you please remember: ..."`), plus line-anchored
  `remember ...` (excluding questions and interrogatives such as
  `remember what ...?`).
- At most **5** memories are captured per request; the captured text is
  whitespace-normalized, quotes trimmed, must be 3–500 characters, and must not
  end with `?`.
- Duplicates (case-insensitive), NUL-containing text, over-limit entries, and
  entries beyond the 100-memory cap are skipped.
- Capture runs only when the user's `auto_capture` setting is `true` (default).
- Applies to `/v1/messages` (Anthropic) and `/v1/chat/completions` (OpenAI);
  only text content blocks in the latest `role: "user"` message are inspected
  (tool results are ignored for text-command capture).
- **Passive tool-action capture (`/v1/messages`):** when `auto_capture` is
  `true`, Relay also captures structured `mcp__memory__*` knowledge-graph
  mutations and file/memory tool calls targeting `CLAUDE.md` or `MEMORY.md` /
  `/memories/...` (skipping failed `tool_result`s and ignoring
  `mcp__relay-memory__*` calls, which already mutate `user_sync_profiles`
  directly via `/mcp/memory`).
- **Built-in MCP memory endpoint (`POST /mcp/memory`):** when `chat_sync_enabled`
  is `true`, Relay delivers a `relay-memory` MCP server in managed config for
  provider-authenticated users so clients can read/write memories and
  instructions directly (writes require the `account_sync` scope). `POST
  /mcp/memory` accepts Relay provider JWTs (`Authorization: Bearer` or
  `x-api-key`), device-flow tokens/keys bound to a local user (`localUserId`),
  and local-user API keys (plus email-matched OIDC relying-party tokens when
  `ACCOUNT_SYNC_EMAIL_MATCH=1`).
- Capture happens after authentication/rate limiting/body validation and
  before the upstream call (or on streamed/non-streamed tool-use responses);
  failures are ignored and never break inference. Memory content is not logged.
- The capture is deterministic and rule-based: Relay does not make a separate
  model call to "summarize" conversations.

Captured memories are delivered automatically on the next managed-config fetch
(as bullet lines in instructions / `claudeMd` / `organizationInstructions`).
Users can review, edit, or delete them at `/account/sync`, via the write API,
or in the dashboard **Identity → Users → Sync** modal; clear **Automatically
capture...** / set `auto_capture: false` to disable capture.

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

**Authorization:** all `/account-sync/*` endpoints require a valid Relay OIDC
Provider **Bearer** token (access or ID token) for an **active local user**,
whose `aud` matches an **enabled** registered OIDC client. Only the
`Authorization: Bearer` header is accepted (not `x-api-key`). Responses are
`Cache-Control: no-store`; missing or invalid tokens return
`401 {"error":"invalid_token","error_description":"A valid Relay provider bearer token is required"}`.
Write endpoints (`PUT`/`PATCH`/`DELETE /account-sync/profile`,
`POST /account-sync/memories`) require an **access** token whose `scope`
includes `account_sync`; ID tokens and tokens without the scope return `403` with
`www-authenticate: Bearer error="insufficient_scope", scope="account_sync"` and
`{"ok":false,"error":{"code":"insufficient_scope",...}}`. Each user can only
read/write their own profile and fetch their own marketplace/archive.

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
  default is `openid profile email offline_access account_sync` (must be a subset
  of the client's scopes; `openid` is always required, and `account_sync` enables
  profile/memory writes via `/account-sync/*` and `/mcp/memory`).
- **Enabled:** `true` (a disabled client cannot authenticate provider tokens).

Example:

```bash
curl -s -X POST http://localhost:4000/admin/oidc-clients \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{
    "name": "Claude Desktop bootstrap",
    "confidential": false,
    "redirect_uris": ["http://127.0.0.1/callback"],
    "scopes": "openid profile email offline_access account_sync"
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
`openid profile email offline_access account_sync`). Saving with `bootstrap_oidc` keeps any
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
    "scopes": "openid profile email offline_access account_sync"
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
| `instructions` + `memories` | Combined as instructions followed by `\n\n` and `- <memory>` bullet lines (when memories exist). Appended to existing organization **`organizationInstructions`** (existing org text comes first, `\n\n` separator; combined text truncated to 3000 chars) **and** to `claudeCodeSettings.claudeMd`. Org policy remains the prefix and wins priority. |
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
  keys get `403 permission_error`). For these non-provider credentials, if
  `ACCOUNT_SYNC_EMAIL_MATCH=1` is set and the authenticated OIDC relying-party
  principal has an email matching an active local user, Relay overlays that
  user's **instructions/memories and connectors only** (no marketplace, because
  there is no provider Bearer token to put in the marketplace headers). Email
  matching is **off by default** because relying-party email ownership is not
  guaranteed; enable it only when the external IdP verifies emails.
- Overlay details: `claudeMd` gets the combined instructions + memory bullets
  appended; `managedMcpServers`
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
| `/admin/users/:id/sync` | `GET` | `{ok:true, profile}` (`user_id`, `instructions`, `connectors`, `skills`, `memories`, `auto_capture`, `revision`, `updated_at`) or `404 not_found`. |
| `/admin/users/:id/sync` | `PUT` / `PATCH` | Validate and replace (`PUT`) or partially merge (`PATCH`) the profile; body uses `instructions`, `connectors`, `skills`, `memories`, `auto_capture`; returns `{ok:true, profile}`; audit `oidc.user.sync_update`. `400` with `invalid_*` codes on validation failure. |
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
  memories, connectors, skills, or headers. Connector `headers`/`env` are
  sensitive — stored in the profile but never returned by audit or logs.
  Automatic memory capture never logs captured or inspected prompt content.
- **Write scope + conflicts:** the sync write endpoints require the
  `account_sync` OAuth scope in the provider token; read/marketplace endpoints
  only require a valid provider token. `PUT`/`PATCH` support
  `expected_revision` / `If-Match` optimistic concurrency and return `409` with
  the current profile on stale revisions.
- **Limits:** instructions ≤3000 chars; memories ≤100 entries, ≤500 chars each,
  unique, ≤64 KB total; auto_capture boolean; connectors ≤100 (managed-MCP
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

- **Relay-only source of truth.** Relay Account Sync doesn't call external
  account APIs or import external account data; profiles are managed directly on
  Relay.
- **Conversations, projects, and chats are not synced.** Only profile data
  (instructions, memories, MCP connectors, skill definitions) is synced.
- **Automatic memory capture is deterministic and rule-based.** Relay captures
  explicit `remember ...` / `memory: ...` lines from the latest user message,
  supports `POST /mcp/memory` (`relay-memory`) for direct client CRUD, and
  passively captures `mcp__memory__*` / `CLAUDE.md` / `MEMORY.md` tool actions
  on `/v1/messages`; it does not run a background LLM to extract facts from
  conversations. Manual memories, the write API, and `/account/sync` cover the
  rest.
- **Client uploads are API-driven.** Clients (or external sync tools) can push
  profile changes, including skills, through the `account_sync`-scoped write
  API. Relay does not discover or scrape client-local skills/memories on its
  own; use `POST /account-sync/memories` or `PUT`/`PATCH /account-sync/profile`
  to upload them.
- **Connector OAuth sign-ins stay on the device.** Relay delivers MCP server
  definitions (and any configured headers/env); OAuth tokens obtained by Claude
  Desktop/Code remain in the client. Relay does not broker connector OAuth.
- **Enterprise policy wins conflicts** (instructions prefix, MCP server names,
  marketplace/plugin keys). Profile additions are additive only.
- **Provider token lifetime in Claude Code marketplace headers** is the access
  token's lifetime; managed settings must be refetched with a fresh token when
  it expires.
- **External-idp/email-matching path:** disabled by default. With
  `ACCOUNT_SYNC_EMAIL_MATCH=1`, users matched by OIDC email get
  instructions/connectors only (no marketplace) unless they authenticate with a
  Relay provider Bearer token. Email matching uses the relying-party principal's
  `email` claim and an active local user with that email; only enable it when the
  external IdP is trusted to verify email ownership.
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
| Desktop bootstrap sign-in fails at the IdP | Public client not registered with Desktop's loopback redirect, or scopes missing/unsupported (`openid` required). | Register `http://127.0.0.1/callback` (and Desktop's redirect) on a public client; use scopes subset of the client's, e.g. `openid profile email offline_access account_sync`. |
| Desktop receives config but no personal instructions/connectors/skills | Static bootstrap token/admin credential used (no per-user identity); or `bootstrap_oidc` not set; or profile empty. | Use `bootstrap_oidc` and sign Desktop in as the local user; check `/account/sync` profile has content. Static token mode returns global profile only. |
| Org connector/instruction not replaced by user's | Expected: organization policy wins name conflicts and prefixes instructions (combined text truncated at 3000 chars). | Rename the user connector; keep user additions additive. |
| Save fails `instructions must be at most 3000 characters` | Instructions limit exceeded. | Shorten instructions; org instructions may already consume part of the 3000-char Desktop budget. |
| Save fails `invalid_connectors` / `invalid_skills` | MCP validation failed (transport/url/command/headers), >100 connectors, >50 skills, bad skill name regex, duplicate name, unknown key, description >500, instructions >20,000, or >512 KB total. | Fix per the limits table; the error message names the index/field. |
| Skills never appear in Claude Desktop | Desktop version does not auto-install marketplaces, `trustBootstrapDelivery` is false/not accepted, plugin policy disables marketplaces, or ETag not refreshed yet. | Check Desktop's plugin/marketplace settings, `trustBootstrapDelivery: true`, and org policy (`userPluginMarketplacesEnabled`); manually add/enable `relay-skills` from `relay-personal`; wait for Desktop refresh. |
| Skills disappear or 401 in Claude Code marketplace | The Bearer token embedded in `extraKnownMarketplaces["relay-personal"].source.headers` expired, or the provider token lacks access to the client/aud. | Refetch `/managed/settings` with a fresh provider token (expected behavior); re-authenticate Claude Code with the Relay account. |
| Connector shows in profile but not in client | Org policy already has same `name` (org wins), or client rejects URL hygiene (HTTPS/non-loopback). | Use a unique name; use HTTPS MCP URL. |
| `/account/sync` returns `404 provider_disabled` | Built-in OIDC Provider disabled. | `POST /admin/oidc-provider/config {"enabled":true}`. |
| Admin `PUT /admin/users/:id/sync` returns `404 not_found` | Unknown user ID. | Use an ID from `GET /admin/users`. |
| `PUT`/`PATCH`/`POST` `/account-sync/*` returns `403 insufficient_scope` | Token was issued without the `account_sync` scope. | Re-authorize with `scope=... account_sync`, or use `/account/sync` with a local session. |
| `PUT`/`PATCH /account-sync/profile` returns `409 conflict` | `expected_revision` or `If-Match` is stale. | Merge with the returned `current` profile and retry using its `revision`. |
| Memories are not captured from an inference prompt | `chat_sync_enabled` is `false` (default); user's `auto_capture` is `false`; prompt lacks an explicit anchor (`remember ...` / `memory: ...`); prompt used by an API key with no local-user match; quota already at 100 memories; line was a question or >500 chars. | Enable **Settings → Experimental → Chat-based account sync** (`POST /admin/settings` `{"chat_sync_enabled": true}`); enable automatic capture at `/account/sync`; use a Relay provider JWT (`Authorization: Bearer` or `x-api-key`), device-flow token, or local-user API key (or OIDC principal with matching local email when `ACCOUNT_SYNC_EMAIL_MATCH=1`); phrase an explicit memory line. |
| Save fails `invalid_memories` / `invalid_auto_capture` | >100 memories, >500 chars each, empty/duplicate/NUL entry, >64 KB total, or non-boolean `auto_capture`. | Fix per the limits table; the error message names the index/field. |
