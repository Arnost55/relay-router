# Getting started

A first-run walkthrough for Relay: install, connect a provider, expose models
to Claude clients, create a client key, pick a delivery method, and send the
first request. For the full reference (dashboard, admin API, env vars) see
[README](../README.md); for managed deployment see
[claude-desktop-mdm.md](./claude-desktop-mdm.md); for symptoms and fixes see
[troubleshooting.md](./troubleshooting.md).

The dashboard's **Overview → Get started** card tracks the same steps
(`GET /admin/onboarding`), so you can follow along there instead of by curl.

## Prerequisites

- **Bun >= 1.2** (`bun.lock` uses the text lockfile format introduced in 1.2;
  the Docker image uses `oven/bun:1.4-slim`). Docker is optional.
- One upstream provider API key (Command Code, OpenRouter, Groq, Anthropic,
  OpenAI-compatible, or a local Ollama endpoint).
- A stable `ROUTER_MASTER_KEY`. If you leave it unset, Relay generates a
  temporary key and prints it at startup — fine for a smoke test, but clients
  configured with it stop working on restart.
- **Optional:** a PostgreSQL server if you prefer it over the default SQLite
  file — set `DATABASE_URL` and Relay creates the schema on startup (see
  [postgres.md](./postgres.md)).
- **Optional:** the built-in OIDC Provider is enabled by default for local
  accounts; configuring clients/registration is covered in step 9 and
  [oidc-provider.md](./oidc-provider.md).
- **Optional:** an SMTP server if you want self-service password reset. Set
  `SMTP_HOST` (and usually `SMTP_PORT`, `SMTP_TLS`, `SMTP_USER`/`SMTP_PASS`,
  `SMTP_FROM`); without it `/forgot-password` returns
  `503 email_not_configured`. Relay sends no email verification or other mail.

## 1. Install and start

Run Relay without cloning, or from a checkout. The gateway is Bun-native; use
**Docker** (no local runtime) or **Bun >= 1.2**. `npx`/Node can run only the
standalone desktop applier CLI, not the server — see
[claude-desktop-mdm.md](./claude-desktop-mdm.md#applying-a-bundle).

**No clone — Docker (recommended for servers):**

```bash
docker run -d --name relay-router -p 4000:4000 \
  -v relay-data:/data \
  -e ROUTER_MASTER_KEY=$(openssl rand -hex 24) \
  ghcr.io/arnost55/relay-router:latest
```

The multi-arch image (amd64/arm64) runs as the non-root `bun` user, persists
SQLite under `/data`, and health-checks `/readyz`. Add
`-e ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)` and `-e DATABASE_URL=...`
as needed. From a checkout, the Compose commands below build locally.

**No clone — Bunx (requires [Bun](https://bun.sh)):**

```bash
bunx @arnost55/relay-router
```

The commands below run Relay from source.

```bash
bun install
cp .env.example .env          # or export the vars directly
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)   # recommended: encrypts stored secrets
export COMMANDCODE_API_KEY=sk-…   # optional: seeds the default Command Code provider once
# export DATABASE_URL=postgres://relay:relay@localhost:5432/relay   # optional: use PostgreSQL instead of SQLite
bun run src/index.ts
```

Or with Docker:

```bash
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)
docker compose up --build
```

For PostgreSQL, use the bundled compose file instead (PostgreSQL 16 with a
persisted volume; Relay waits for its health check and receives
`DATABASE_URL`):

```bash
docker compose -f docker-compose.postgres.yml up --build
```

See [postgres.md](./postgres.md) for the full PostgreSQL guide, backups
(`pg_dump` / managed backup / PITR), readiness, and caveats.

Open **http://localhost:4000/**. Dashboard browser login uses a local Relay
account at `/login` (admin role required) — **not** `ROUTER_MASTER_KEY`, which
is API/bootstrap-only. On a fresh install there are no accounts, so the
dashboard shows **Set up the first administrator**, which opens `/register`.
That first account is created as the administrator directly: no invite,
waitlist, or email verification is required. Later registrations follow the
configured registration policy (default `invite_only`).

If enterprise SSO is configured (`OIDC_ISSUER`/`OIDC_AUDIENCE` + client ID),
the login screen also offers **Sign in with SSO**. The master key is never
entered into the dashboard — `GET`/`POST /admin/login` returns `410 Gone` by
design.

Verify the process is healthy with `GET /livez` and ready to serve traffic
with `GET /readyz` (checks the database is readable **and** writable; `503`
when not).

Environment that matters for a first run:

| Variable | Purpose |
| --- | --- |
| `ROUTER_MASTER_KEY` | API/bootstrap/admin-header key for `/v1/*` and `/admin/*`. **Not** a dashboard browser login — the dashboard signs in a local Relay account at `/login`. |
| `ROUTER_ENCRYPTION_KEY` | AES-256-GCM at-rest encryption for provider keys, the bootstrap static key, the bootstrap token, and the OIDC client secret. |
| `COMMANDCODE_API_KEY` | Seeds the default `Command Code` provider only when it has no stored key. |
| `DATA_DIR` | SQLite location (`router.db`, plus `backups/`). Default `./data`. In PostgreSQL mode it holds no database, but startup still creates it. |
| `DATABASE_URL` | Optional PostgreSQL URL (`postgres://user:pass@host:5432/relay`, optional `?sslmode=require`). Unset uses SQLite. See [postgres.md](./postgres.md). |
| `PORT` / `HOST` | Listen address. Defaults `4000` / `0.0.0.0`. |
| `PUBLIC_URL` | Public origin (e.g. `https://relay.example.com`). Required behind a proxy for OIDC redirect URIs, device verification links, discovery metadata, password-reset links, and device bootstrap profiles. |
| `SMTP_HOST` / `SMTP_*` | Optional SMTP for the built-in OIDC Provider's password-reset email. Unset disables `/forgot-password` with `503 email_not_configured`. See [oidc-provider.md](./oidc-provider.md#password-reset-via-smtp). |

Full list: [Reference → Environment](./reference.md#environment).

## 2. Connect a provider

**Dashboard → Providers & Keys → Add provider**: pick a preset
(`commandcode`, `openai`, `anthropic`, `ollama`), paste the base URL and API
key, save, enable it, then press **Test connection**.

The test is a real probe, not just `/models`:

1. `GET {base_url}/models` (Ollama falls back to `/api/tags`) counts models.
2. A minimal authenticated inference request with a bogus model
   (`__router_auth_probe__`) is sent to `/messages` (Anthropic/Command Code) or
   `/chat/completions` (OpenAI-compatible).
3. HTTP 401 → `API key rejected (HTTP 401)`, HTTP 403 → `provider rejected the
   request (HTTP 403)`; any other status (400/404 included) means the key was
   accepted and the probe reports `ok: true`.

Outbound discovery and inference never follow redirects: a `3xx` from the
provider is an error, not a hop, so credentials are not leaked to a redirect
target. Use the provider's canonical base URL.

## 3. Discover the catalog

**Dashboard → Catalog** lists every model discovered from enabled providers.
Slugs are normalized (any leading `org/` segment is stripped, so
`z-ai/glm-4.6` becomes `glm-4.6`). Use **Refresh** (`POST /admin/models/refresh`)
after changing providers or credentials.

Per-model visibility toggles hide a model from `/v1/models` and reject it in
exposure modes that respect visibility. Hiding is **not** an authorization
boundary — enforce access with key `allowed_models`/`denied_models` and OIDC
policies (see [Access explainer](#8-verify-with-the-access-explainer)).

## 4. Choose what Claude clients see

Claude Desktop and Claude Code only list model IDs containing `claude` or
`anthropic`, so open-weight slugs need an alias. In
**Settings → Claude Desktop models** pick an exposure mode:

| Mode | Behavior |
| --- | --- |
| **Off** | Native flat slugs (`glm-4.6`, `gpt-4o`, …). Claude clients won't list non-Claude models. |
| **On → All discovered models** | Every discovered model is listed as a brand-free `claude-<tier>--<short-hash>` alias. |
| **On → Only visible models** | Same aliasing, but only for models currently visible in the Catalog. |

Optional: **Family tier for aliases** (`claude_alias_tier` =
`none|haiku|sonnet|opus`) marks one model per tier as `is_family_default` so
Claude sessions and sub-agents that ask for a tier resolve to your custom
model. Real Claude models keep their own detected tier and win the family
default.

Copy the IDs you plan to use from `GET /v1/models` rather than typing them:
see [troubleshooting → Claude Desktop](./troubleshooting.md) for why
hand-written `claude-<slug>` names get dropped by Desktop.

## 5. Create a client key

Share scoped keys instead of the master key. **Dashboard → Clients → Create
key** (`POST /admin/keys`):

```bash
curl -X POST http://localhost:4000/admin/keys \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{
    "name": "laptop",
    "scope": "inference",
    "allowed_models": ["claude-*"],
    "denied_models": ["claude-opus-*"],
    "budget_usd": 25,
    "budget_period": "monthly",
    "rpm": 60,
    "config_delivery": true,
    "expires_at": "2027-01-31T00:00:00Z"
  }'
```

The response contains `secret` (`sk-relay-…`) **once**; only its SHA-256 hash
and a prefix are stored. Field notes:

- `scope`: `inference` (only `/v1/*`) or `admin` (also `/admin/*`).
- `allowed_models` / `denied_models`: globs (`*`). An empty allow-list means
  **all** models for a manually created key; deny globs always win.
- `budget_usd` + `budget_period` (`daily`/`monthly`/`total`): over-budget
  requests return `402 billing_error`.
- `rpm`: per-key requests/minute; `0` falls back to the global `RATE_LIMIT_RPM`.
- `expires_at` / `expiresAt` (or `expires_in_days`): expiry timestamp.
- `config_delivery`: allows this key to read gateway-managed configuration
  (`/managed/settings`, `/managed/desktop-profile`). See step 6.

Snake_case and camelCase names are both accepted. Edit later with
`PATCH /admin/keys/:id` (**Clients → Edit**), or rotate the secret with
`POST /admin/keys/:id/rotate` (**Clients → Rotate**) — the new secret is
returned once and the old one stops working immediately.

## 6. Choose a delivery method

Relay can hand managed configuration to devices in several ways. They are not
exclusive.

| Delivery | Endpoint / UI | Use it when |
| --- | --- | --- |
| **Static managed profile** | MDM JSON (see [claude-desktop-mdm.md](./claude-desktop-mdm.md)) | You want a one-shot per-device config and a shared key. |
| **Portable setup bundle** | `POST /admin/desktop-config` — **Settings → Desktop setup config** | You want a base64 bundle applied with `npx relay-apply-desktop-config`, `bunx relay-apply-desktop-config`, or `bun scripts/apply-desktop-config.mjs`. |
| **Desktop 3P bootstrap server** | `GET /desktop/bootstrap` — **Enterprise → Desktop bootstrap server (3P)** | You want devices to hold only a tiny local snippet and re-fetch config, models, and enterprise policy centrally. |
| **Claude Code / Code managed settings** | `GET /managed/settings` (+ `GET /managed/desktop-profile`) | You want Claude Code sessions to pull org policy automatically with their gateway credential. |

### Managed config delivery is a separate capability

`/managed/settings` and `/managed/desktop-profile` require a credential
allowed to read managed configuration. That is one of:

- the master key,
- an admin-scope client key or an OIDC principal whose policy has
  `"admin": true`,
- an inference client key created or edited with `config_delivery: true`
  (admin UI: **Allow managed config delivery**).

A plain inference key gets `403 permission_error`
(`credential is not authorized to read managed configuration`). Turn the
capability on per key with:

```bash
curl -X POST http://localhost:4000/admin/keys \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"name":"claude-code","scope":"inference","config_delivery":true}'

# or flip it on an existing key
curl -X PATCH http://localhost:4000/admin/keys/<key-id> \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"config_delivery":true}'
```

**Why:** managed config can contain secrets (MCP `headers`/`env`,
`claudeCodeSettings.env`) and the org's security policy. Splitting it from
inference means a stolen or shared chat key cannot exfiltrate the policy
document. `/desktop/bootstrap` is stricter still: with `require_token: true`
it accepts the `X-Relay-Bootstrap-Token` header or an **admin** credential —
an inference key is never accepted, even with `config_delivery`.

### Desktop bootstrap server in one line

**Enterprise → Desktop bootstrap server (3P)** → save credential kind, models,
base URL → the token is returned once → paste the minimal local snippet
(`bootstrapUrl`, `X-Relay-Bootstrap-Token`, `trustBootstrapDelivery: true`)
into devices once via MDM/script. Press **Test as device**
(`POST /admin/bootstrap-config/test`) to simulate exactly what a device will
receive (token check, profile key list, model count, credential kind, base
URL, warnings). Desktop fetches at launch and re-checks every ~10 minutes
(`configRecheckIntervalMinutes`, default 10); most changes apply after a
restart. Bootstrap responses and managed MCP client URLs must be HTTPS and
non-loopback — set `PUBLIC_URL` to your public HTTPS origin before saving.

**Interactive device-flow sign-in** (`/device`) is approved in a browser by a
signed-in **local admin Relay account** (or enterprise SSO). Unauthenticated
visitors are redirected to `/login?return_to=<encoded device path>`; the master
key cannot sign in on the device page.

## 7. Send the first request

List the models the key can see, then call `/v1/messages`:

```bash
export RELAY_KEY=sk-relay-…

curl http://localhost:4000/v1/models -H "x-api-key: $RELAY_KEY"

curl http://localhost:4000/v1/messages \
  -H "x-api-key: $RELAY_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "glm-4.6",
    "max_tokens": 256,
    "stream": true,
    "messages": [{ "role": "user", "content": "Hello" }]
  }'
```

Both `x-api-key` and `Authorization: Bearer` are accepted. A successful
request appears in **Logs** (`GET /admin/logs`) and marks the last onboarding
step done. If the request fails, see
[troubleshooting.md](./troubleshooting.md) — the status code tells you which
layer rejected it.

## 8. Verify with the Access explainer

When a model is unexpectedly allowed or denied, **Enterprise → Access
explainer** (`POST /admin/access/explain`) answers why without guesswork. Pass
either a `key_id` or an OIDC identity (`email` / `groups`), plus `model` or
`models`:

```bash
curl -X POST http://localhost:4000/admin/access/explain \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"key_id":"<key-id>","models":["glm-4.6","claude-opus-4-6"]}'
```

The response returns `identity`, `key` (found/status/active/allowed/denied),
`policy` (matched/index/name/admin/allowed/denied/budget/defaultDeny/reason)
and per-model `verdicts` with `allowed`, `status`, `visible`, `hidden`,
`reasons` (e.g. `not_in_allowed_models`, `denied_by_deny_list`, `key_revoked`,
`key_expired`, `key_not_found`), and `mappedTo` when a request-map alias
applies. It uses the same policy and visibility helpers as request
enforcement, so the explanation matches `/v1/models` and `/v1/messages`
behavior.

## 9. Optional: local accounts and the built-in OIDC Provider

Relay also ships a built-in **OIDC Provider** (with local users, roles, groups,
invites, a waitlist, and registration policy) for signing users in to OIDC
clients. It is enabled by default and configured from the dashboard **Identity**
view or the admin API; no environment variable is required beyond `PUBLIC_URL`
and `ROUTER_ENCRYPTION_KEY`.

Quick check that discovery responds:

```bash
curl -s http://localhost:4000/.well-known/openid-configuration | head -c 300
```

Full walkthrough (client creation, registration policy, invites/waitlist,
PKCE token flow, security notes): [oidc-provider.md](./oidc-provider.md).

### Optional: password reset and 2FA for local accounts

**Password reset (SMTP).** Export `SMTP_HOST` plus the port/TLS/credentials and
a real `SMTP_FROM`, restart Relay, then open `/forgot-password`, submit a local
user's address, and confirm the email arrives and its link opens
`/reset-password`. The link is valid for 30 minutes and works once. Without
`SMTP_HOST` the page shows a warning and the endpoint returns
`503 email_not_configured`. (No email verification is performed, and invites are
still delivered out of band.)

**Two-factor authentication.** Sign in at `/login`, open `/account`, choose
**Set up two-factor authentication**, add the displayed base32 key or
`otpauth://` URI to an authenticator app, and enter the 6-digit code. Relay
shows ten one-time recovery codes — store them, they are not shown again. The
next password login redirects to `/login/2fa`; a 6-digit code or an unused
recovery code completes sign-in. A password reset does **not** disable 2FA, and
losing both the device and the recovery codes requires an admin reset
(`DELETE /admin/users/<id>/2fa`, **Identity → Users → Reset 2FA**). Details:
[oidc-provider.md](./oidc-provider.md#two-factor-authentication-totp).

> This is separate from the external-IdP **relying party** feature
> (**Settings → Enterprise SSO**, `OIDC_ISSUER`/`OIDC_AUDIENCE`) used for
> Claude Desktop `external-idp` and dashboard SSO.

### Optional: per-user account sync (memories, connectors, skills)

With local accounts enabled, each user can store a personal profile at
`/account` → **Account sync** (`/account/sync`): instructions (≤3000 chars),
memories (≤100, with explicit automatic capture), MCP connectors (≤100), and
personal skills (≤50). Clients can also read/write the profile via the
`account_sync`-scoped API. Relay delivers
the profile to Claude Desktop (configure **Bootstrap OIDC** with a public OIDC
client and `bootstrapOidc` in the Desktop bootstrap server) and to Claude Code
(`GET /managed/settings` with the user's Relay provider Bearer token). Skills
are distributed through the Relay-hosted `relay-personal` plugin marketplace.
Organization policy always wins conflicts. Full guide:
[account-sync.md](./account-sync.md).

## Optional hardening before real traffic

- Set `ROUTER_ENCRYPTION_KEY`; startup warns when stored secrets are plaintext
  or encrypted with a key that is no longer present.
- Set `COOKIE_SECURE=1` and `TRUST_PROXY=1` behind HTTPS.
- Set `PUBLIC_URL` to your public origin.
- Keep retention long enough for your budget period (`LOG_RETENTION_DAYS`,
  `LOG_MAX_ROWS`).
- Schedule backups (`POST /admin/backups` or `bun run scripts/backup.ts`) —
  see [Reference → Backups and readiness](./reference.md#backups-and-readiness).
  On PostgreSQL these SQLite snapshots are unavailable; use `pg_dump` or
  managed backups/PITR (see [postgres.md](./postgres.md#backups-sqlite-only)).
- If you use the built-in OIDC Provider, keep registration `invite_only` until
  you intend otherwise, review the registration policy, and remember there is
  no email verification. Configure `SMTP_*` only if you want self-service
  password reset (use TLS and a real `SMTP_FROM`; reset mail is the only email
  Relay sends), and consider enabling TOTP 2FA for admin accounts
  (see [oidc-provider.md](./oidc-provider.md#security-notes)).

## Where to next

- [README](../README.md) — full API, env vars, dashboard and admin API.
- [docs/claude-desktop-mdm.md](./claude-desktop-mdm.md) — Claude Desktop / MDM rollout.
- [docs/oidc-provider.md](./oidc-provider.md) — built-in OIDC Provider, local accounts, registration policy, clients.
- [docs/account-sync.md](./account-sync.md) — per-user account sync: memories/instructions, connectors, skills marketplace, Claude Desktop `bootstrapOidc`, Claude Code delivery.
- [docs/postgres.md](./postgres.md) — running Relay on PostgreSQL.
- [docs/troubleshooting.md](./troubleshooting.md) — status code and symptom matrix, including password reset and 2FA.
- [docs/planned-features.md](./planned-features.md) — implementation status.
