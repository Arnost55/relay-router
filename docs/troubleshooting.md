# Troubleshooting

Symptom → cause → fix. Every Relay error body is Anthropic-shaped
(`{ "type": "error", "error": { "type": …, "message": … } }`); the HTTP status
and `error.type` tell you which layer rejected the request. Check the exact
message in **Logs** (`GET /admin/logs/:id` includes `error_body`) before
guessing.

Useful first checks:

```bash
curl -s localhost:4000/readyz          # database readable + writable
curl -s localhost:4000/health          # version / uptime
curl -s localhost:4000/v1/models -H "x-api-key: $KEY"
curl -s -X POST localhost:4000/admin/access/explain \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"key_id":"<key-id>","models":["<model>"]}'
```

## Authentication (401) and upstream auth (502)

| What you see | Cause | Fix |
| --- | --- | --- |
| `401 authentication_error` — `invalid x-api-key` | The presented credential is not the master key, not an active Relay client key, and not a verifiable OIDC JWT. Typically: typo, key revoked (`DELETE /admin/keys/:id`), key expired (`expires_at` in the past), an old secret after **Rotate**, or a key created on another instance. | Re-copy the secret from its create/rotate response (the plaintext is shown once). Check **Clients** for status `revoked`/`expired`. Remember a rotated key's old secret stops working immediately. |
| `401 authentication_error` from `/managed/settings` or `/managed/desktop-profile` | Nothing authenticated: a valid credential is required (master key, admin-scope key, OIDC admin, or an inference key with `config_delivery`). A valid key that merely lacks the capability gets `403`, not `401`. | Send the intended credential; if the key is an inference key, enable **Allow managed config delivery** and retry. |
| `502 authentication_error` naming a provider (message like "provider … rejected its API key") | The **upstream provider** rejected Relay's stored key (HTTP 401). This is deliberately not forwarded as the provider's `Invalid 'Authorization' header…` body so it isn't confused with your own `ROUTER_MASTER_KEY`. | Fix the provider credential in **Providers & Keys → Edit**, or add a pooled key; press **Test connection**. A CLI login/session token (`user…`) for Command Code is not a Provider API key and will fail. |
| `502` / `500` mentioning `redirect` | Provider returned a `3xx` (e.g. base URL is an `http://` URL that redirects to `https://`, or a trailing-path redirect). Relay never follows provider redirects (`redirect: "manual"`) so credentials can't leak to a redirect target. | Set the provider `base_url` to the final canonical URL. Same rule applies to `/models` discovery and `count_tokens`. |
| Startup warning about plaintext secrets or `ROUTER_ENCRYPTION_KEY` | Provider keys, the bootstrap static key, the bootstrap token, or `OIDC_CLIENT_SECRET` are stored without encryption, or encrypted with a key that is no longer set. | Set a stable `ROUTER_ENCRYPTION_KEY` (`openssl rand -hex 32`); re-enter settings-backed secrets if you rotated the key. Warnings never print secret material. |

## Permissions (403)

`403 permission_error` always means "authenticated, but not allowed":

| Message | Layer | Fix |
| --- | --- | --- |
| `this key is not allowed to use model '<model>'` | Key `allowed_models`/`denied_models` | Edit the key (`PATCH /admin/keys/:id`) or the OIDC policy. Deny globs beat allow globs; an empty allow-list on a manual key means all models. A mapped alias can be blocked by either the alias or the target — see the alias/deny notes below. |
| `403 permission_error` on `/v1/messages` for an OIDC user | No matching OIDC policy (default-deny), or the matched policy's `allowed_models` excludes the model / `deny_models` blocks it. | Add or fix the policy in **Settings → Enterprise SSO**; confirm `groups`/`email` claims reach Relay (`OIDC_GROUPS_CLAIM`, `OIDC_EMAIL_CLAIM`). `POST /admin/access/explain` shows `policy.matched`, `defaultDeny`, and per-model `reasons`. |
| `credential is not authorized to read managed configuration` on `/managed/settings` or `/managed/desktop-profile` | The credential lacks config delivery. Master key, admin-scope keys, and OIDC admin principals are allowed; inference keys need `config_delivery: true`. | **Clients → Edit → Allow managed config delivery**, or `PATCH /admin/keys/:id {"config_delivery":true}`, or create the key with `config_delivery: true`. |
| `403 permission_error` from a mapped alias | Model request map alias → target: the key/policy is checked against **both** the requested alias and the mapped target. `allowed_models: ["alias-*"]` does **not** grant access to the target it maps to, and denying the target blocks the alias. | Allow the target (or both), or drop the deny glob. `/admin/access/explain` reports `mappedTo` and the reasons. |

## Not found (404) and empty `/v1/models`

| What you see | Cause | Fix |
| --- | --- | --- |
| `404 not_found_error` — `model '<x>' is not available` | The model is **hidden** (Catalog visibility toggle, or a mapped target is hidden). | Show it in **Catalog** or use a visible model. Hiding is respected in `off`/`selected` exposure, not in `all` exposure. |
| `404 not_found_error` — `no provider available for model '<x>'` / `model not found` | Not discovered yet, typo in the slug, provider disabled, or the model lives behind a disabled provider. | Refresh the catalog (`POST /admin/models/refresh`), copy IDs from `GET /v1/models`, enable the provider. If you are using a **model request map**, confirm the alias spelling — map keys are lowercased and matched case-insensitively, but unused/unknown names pass through unchanged and will 404 as usual. |
| `GET /v1/models` returns an empty `data: []` | All of: no enabled provider / discovery error (Overview shows discovery errors); every model hidden; a key allow/deny combination that matches nothing; or an OIDC principal with **no matching policy** (default-deny exposes zero models). Note Claude Desktop/Code additionally filter to IDs containing `claude`/`anthropic`, so with **exposure Off** you'll see nothing in the client even though `/v1/models` lists native slugs. | Check **Overview** and **Catalog**; `GET /admin/access/explain` for policies; turn on Claude Desktop model exposure (**Settings → Claude Desktop models**) if the client is Claude. |

## Budget (402)

| What you see | Cause | Fix |
| --- | --- | --- |
| `402 billing_error` — `budget exceeded: $X of $Y (period)` | The key (or OIDC policy) is at or over its `budget_usd` cap for the period. | Raise/clear the budget (`PATCH /admin/keys/:id {"budget_usd":0}` disables the cap), or wait for the period to roll over (`daily` = UTC day, `monthly` = UTC month, `total` = all time). Spend is computed from recorded request costs; use `/admin/stats/breakdown?group_by=key` to see where it went. |

## Claude Desktop / managed configuration

| What you see | Cause | Fix |
| --- | --- | --- |
| Claude Desktop warns **“Configuration may need attention”** and drops non-Claude models | Desktop's managed-profile validator rejects gateway model names containing competitor brand tokens (`glm`, `qwen`, `deepseek`, `gpt`, `gemini`, `kimi`, `minimax`, …). Hand-written `claude-<slug>` names (e.g. `claude-glm-4-6`) are rejected; only generated aliases `claude-<tier>--<short-hash>` pass. | Enable exposure in Relay and **copy IDs from `GET /v1/models`** into `inferenceModels` — never hand-write them. Real Claude IDs keep their name. See [Reference → Claude Desktop model IDs](./reference.md#claude-desktop-model-ids). |
| `GET /desktop/bootstrap` returns `401 authentication_error` | With `require_token: true`, the endpoint accepts only the `X-Relay-Bootstrap-Token` header or an **admin** credential (master key, admin-scope client key, OIDC admin). A missing/wrong token, or an **inference** client key (even with `config_delivery`), is rejected. Also `require_token: true` with no stored token → nothing authenticates. | Re-save/rotate the bootstrap config (`POST /admin/bootstrap-config {"rotate_token":true}`) and copy the token shown **once** into `bootstrapHeaders`. Or press **Test as device** (`POST /admin/bootstrap-config/test`) to see whether a given token is accepted and which warnings apply. |
| A device gets an empty `inferenceModels` list | Bootstrap `models` scope (`visible`/`all`/custom) selects nothing: exposure off, all models hidden, or custom IDs that don't exist. | Fix visibility/exposure, or set `models` to `all`; **Test as device** reports `modelCount` and a warning when it is 0. |
| `500 api_error` from `/desktop/bootstrap` | The stored config cannot be built (e.g. `static` key cannot be decrypted after an encryption-key change; `helper-script` path missing; `external-idp` OIDC block missing). | Re-save the config in **Enterprise → Desktop bootstrap server (3P)**; check `ROUTER_ENCRYPTION_KEY`. |
| `/managed/settings` returns `304` and the client "has no settings" | The client sent `If-None-Match` matching the current ETag — that's a cache hit, not an error. | Nothing to fix; the config is unchanged. If you expect a change, check that policy edits were saved. |

## Streaming: truncation, idle timeout, buffer cap

All streams must terminate cleanly. A silent truncation is now an **error**,
not a successful partial response.

| What you see | Cause | Fix |
| --- | --- | --- |
| SSE `event: error` — `upstream stream ended unexpectedly` | The upstream closed the connection without a terminal marker (`message_stop` for Anthropic passthrough; `finish_reason` or `[DONE]` for translated OpenAI streams). The request is logged with `ok = 0`. | This is the upstream's bug or a proxy cutting the connection. Retry; check provider health; raise any proxy read timeout. |
| SSE `event: error` — `idle timeout` | No bytes arrived from the upstream for `STREAM_IDLE_TIMEOUT_MS` (default `120000`, `0` disables). | Increase `STREAM_IDLE_TIMEOUT_MS` for slow reasoning models, or disable with `0`; keep it below your reverse-proxy idle timeout so Relay reports the error instead of a silent proxy cut. |
| SSE `event: error` — `SSE buffer exceeded maximum size of N bytes` | An upstream sent more than `MAX_SSE_BUFFER_BYTES` (default 16 MiB) without an SSE event delimiter; buffering was capped to protect the process. | Investigate the provider; raise `MAX_SSE_BUFFER_BYTES` only if the provider legitimately emits huge single events. |
| Claude Desktop stream stops silently but Relay logs `ok = 1` | Look for a proxy/ingress idle timeout cutting the *client* side after Relay finished. | Set Desktop's `inferenceStreamIdleTimeoutSec` below Relay's `UPSTREAM_TIMEOUT_MS` and your proxy's idle timeout — see [claude-desktop-mdm.md](./claude-desktop-mdm.md). |
| A streaming request returns `200` with an `error` event instead of an HTTP error | Headers were already sent when the failure occurred (mid-stream idle, truncation, buffer cap, upstream error event). | Clients must treat the SSE `error` event as a failure; the request log records `ok = 0` and `/metrics` increments `relay_stream_errors_total{kind=…}`. |

## Readiness (`/readyz` 503)

`GET /readyz` returns `200 {"status":"ready","checks":{"database":"ok","writable":"ok"}}`
only when the database answers `SELECT 1` **and** a write probe succeeds
(`BEGIN IMMEDIATE` + `ROLLBACK`, plus a write-access check on `DATA_DIR`).
`503` carries `checks.database` and `checks.writable`.

| Cause | Fix |
| --- | --- |
| Another process holds a write lock and the probe times out | Make sure only one Relay writer uses the SQLite file; stop a stray process or a second container sharing `DATA_DIR`. |
| Filesystem or volume is read-only / permissions wrong | Mount `DATA_DIR` writable and owned by the runtime user. With `docker-compose.yml` the root FS is read-only and only `/data` (named volume) and `/tmp` are writable — make sure your volume is mounted at `/data`. |
| Disk full / quota exceeded | Free space; SQLite cannot write its WAL/journal. |
| Database corruption | Restore from a snapshot — see the next section. |

Docker's `HEALTHCHECK` (image and compose) polls `/readyz`, so an unwritable
database marks the container unhealthy instead of "healthy but failing every
write".

## Backups and restore

- List: `GET /admin/backups` → `{ backups, dir: "backups", retentionCount, restoreHint }`.
  Each entry is `{ file, path: "backups/<file>", sizeBytes, createdAt }` — no
  absolute paths are exposed.
- Create: `POST /admin/backups` with optional `{"label":"before-upgrade"}`, or
  the CLI `bun run scripts/backup.ts [--label <text>]` (add `--list` to list,
  `--help` for usage). Snapshots are taken online with `VACUUM INTO`, verified
  with `PRAGMA integrity_check`, and written atomically (temp file then rename)
  under `DATA_DIR/backups`. Retention keeps the newest
  `BACKUP_RETENTION_COUNT` snapshots (default `7`; `0` disables pruning).
- Delete: `DELETE /admin/backups/:name` (only names matching the backup
  pattern — path traversal and non-backup files are rejected with `400`).

**Restore is manual** — Relay never swaps the live database from a running
process:

1. Stop the Relay process/container.
2. Keep a copy of the current `DATA_DIR/router.db` (and `-wal`/`-shm`) in case
   you need to go back.
3. Copy `DATA_DIR/backups/<file>` over `DATA_DIR/router.db`.
4. Remove `DATA_DIR/router.db-wal` and `DATA_DIR/router.db-shm`.
5. Start Relay and confirm `GET /readyz` returns `200`.

### PostgreSQL mode

`DATABASE_URL` selects PostgreSQL instead of SQLite; see
[postgres.md](./postgres.md) for the full guide.

| What you see | Cause | Fix |
| --- | --- | --- |
| Startup exits with `database connection failed` or `database worker did not become ready within 30000ms` | PostgreSQL unreachable, wrong host/port/database, bad credentials, missing TLS parameter, or a worker crash. Startup fails fast on connect. | Verify the URL (startup prints it with the password redacted), that PostgreSQL listens and is reachable from the Relay process/container, URL-encode special characters in the password, and add `?sslmode=require` if the server requires TLS. Inside `docker-compose.postgres.yml` the host is the service name `postgres`, not `localhost`. |
| `password authentication failed` / role or database does not exist at startup | Credentials don't match `POSTGRES_USER`/`POSTGRES_PASSWORD`/`POSTGRES_DB` or your server. | Fix `DATABASE_URL`. If you changed the Compose Postgres credentials after the volume was initialized, recreate the volume (`docker compose -f docker-compose.postgres.yml down -v` destroys data) or alter the role in Postgres. |
| `database query timed out after Nms: …` | A statement exceeded `PG_BRIDGE_TIMEOUT_MS` (default 30000 ms), e.g. a lock wait or slow query. The worker is terminated and the bridge attempts one quick reconnect. | Check PostgreSQL locks/load; raise `PG_BRIDGE_TIMEOUT_MS` if the query is legitimately slow; verify PostgreSQL is reachable. |
| `/readyz` returns `503` with a PostgreSQL error | `SELECT 1` failed (connection lost / server down) or the `BEGIN`/`ROLLBACK` write probe failed (read-only server, permissions, disk full, connection limit). | Check PostgreSQL logs, disk space, `transaction_read_only`, and `max_connections`; confirm the Relay role can create tables at startup and write. Note there is no `DATA_DIR` check in PostgreSQL mode. |
| `POST /admin/backups` returns `501` — `online SQLite backups are not available in PostgreSQL mode; use pg_dump or your database service's managed backup/PITR` | Expected: the built-in backup feature is SQLite-only. `GET /admin/backups` lists `[]` and `DELETE` returns `404`. | Use `pg_dump -Fc "$DATABASE_URL" -f relay.dump` and `pg_restore --clean --if-exists -d "$DATABASE_URL" relay.dump` (stop writers first), or plain `pg_dump`/`psql`, or your provider's managed backups/PITR. |
| `DATA_DIR is not writable` at startup (PostgreSQL mode) | `config.ts` creates `DATA_DIR` even though PostgreSQL holds the data. | Point `DATA_DIR` at a writable directory (Compose mounts tmpfs `/data`) or fix permissions. |
| Data is missing after switching from SQLite to PostgreSQL | PostgreSQL starts with an empty auto-created schema; SQLite rows are not imported. | There is no built-in SQLite→PostgreSQL data migration; import manually or restore a PostgreSQL dump. Keep the SQLite file if you need to switch back. |
| Client key rotation/revocation takes up to 30 s on other replicas | Key resolution is cached in-process for 30 s and invalidated only locally. | Wait for the cache TTL, or restart the other replicas; in PostgreSQL mode the database is shared but in-process caches remain per instance. |

## OAuth / device flow

| What you see | Cause | Fix |
| --- | --- | --- |
| `429` `{"error":"slow_down","error_description":"too many token requests","retry_after":N}` + `Retry-After` | `POST /oauth/token` is limited to **120 requests/minute per IP**. Device polling at the RFC 8628 5 s interval is 12/min, so normal clients never hit it. | Honour `retry_after` / `Retry-After`. If you are behind a proxy, set `TRUST_PROXY=1` so Relay keys limits on the real client IP rather than the proxy's. |
| `400 invalid_grant` — `refresh token reuse detected` | A rotated refresh token was replayed. Relay treats the whole refresh family as compromised and **revokes every access key and refresh token** descended from that login. | Sign in again on the device. One device using a stolen/duplicated refresh token invalidates the family for everyone on it — that's intended. |
| `400 invalid_grant` — `OIDC policy no longer grants access` | On refresh, the captured claims no longer match any policy (policy deleted or groups changed). The family is revoked. | Restore the policy or have the user sign in again with current groups. |
| Device login asks to sign in again after a restart | Device-flow state (pending authorizations, refresh tokens, families, reuse records, issued-key tracking) is stored in the database, so restarts keep existing sessions until the 30-day refresh family expires or a token is revoked. Seeing re-login after a restart means Relay started with a different or empty database (`DATA_DIR` for SQLite, `DATABASE_URL` for PostgreSQL), the family was revoked, or the 30-day lifetime actually elapsed. | Point Relay at the same database across restarts; otherwise sign in again. |

## Dashboard login

Browser dashboard login is a **local Relay account** at `/login` (admin role
required) or, when configured, external-IdP SSO. The master key is an API
credential and is **not** a browser login. See
[Reference → Admin authentication](./reference.md#admin-authentication).

| What you see | Cause | Fix |
| --- | --- | --- |
| `GET`/`POST /admin/login` returns `410` with `Dashboard login uses /login with a Relay account; master-key browser login is disabled` | Master-key browser login was removed. The endpoint never creates `rc_session`. | Open `/login?return_to=%2F` instead. Keep using the master key only in headers (`x-api-key: $ROUTER_MASTER_KEY` / `Authorization: Bearer`) for `/v1/*`, `/admin/*` and bootstrap/CLI calls. |
| `/login` rejects every credential (`401 invalid_credentials`) on a fresh install | No local users exist yet — a new install has an empty account table. | Open `/register` (or the dashboard's **Set up the first administrator** button) and create the first account; it becomes the administrator without an invite, waitlist, or email verification. If you prefer automation, the master key can still create a user over the admin API header. |
| Login screen says the account "does not have administrator access" and shows **Sign out and use another account** | You are signed in with a local Relay account whose role lacks `admin: true` (e.g. `member`, the registration default). `/admin/auth-methods` reports `local: {signed_in: true, admin: false}`. | Grant the admin role (`PATCH /admin/users/:id {"role_id":"role_admin"}`, **Identity → Users → Edit**, or set `default_role_id` for future users), confirm `status: active`, then sign out and back in. |
| Local admin gets `401 unauthorized` on `/admin` while the master key header works | The two planes are separate: the browser uses the `relay_user_session` cookie (local admin); the master key is a header credential for API calls and creates no browser session. A stale cookie, a role/status change, or a blocked cookie all look identical. | Confirm the user's role has `admin: true` and `status: active` (`GET /admin/me` shows `principal` for a local admin session), sign in again at `/login`, and clear stale `relay_user_session`/`rc_session` cookies. Check `PUBLIC_URL`, `COOKIE_SECURE` and `TRUST_PROXY` if the cookie is not stored over HTTP. |
| `/admin/me` returns `principal: null` while `authenticated` is `true` | You authenticated with the master key header — there is no browser principal for that credential. | Expected. Use a local admin or SSO session if you need a principal; `masterKeyGenerated: true` means Relay is still running the temporary startup key. |
| Login redirects back to `/login` repeatedly (or the dashboard bounces to login) | The session cookie is not being stored/sent: `COOKIE_SECURE=1` while serving plain HTTP, `PUBLIC_URL`/proxy origin mismatch, a proxy stripping `Set-Cookie`, or cookies blocked. | Serve HTTPS (or unset `COOKIE_SECURE` for local HTTP), set `PUBLIC_URL` to the exact public origin, and set `TRUST_PROXY=1` behind a TLS-terminating proxy. `/admin/auth-methods` is public, so use it to confirm `local.signed_in` after logging in. |
| Dashboard shows the SSO button but SSO login denies the user | External-IdP dashboard SSO creates `rc_session` only for a principal whose OIDC policy has `"admin": true` (default-deny). | Add/fix the policy in **Settings → Enterprise SSO**, or use a local admin account at `/login`. |
| `/device` shows "Sign in to Relay" instead of the approve form | You are not signed in as a local admin (the master key cannot sign in there). | Use **Sign in with Relay account** (or SSO) — unauthenticated visitors are sent to `/login?return_to=<encoded device path>` — then approve the code. |

## Built-in OIDC Provider & local accounts

See [oidc-provider.md](./oidc-provider.md) for the endpoint and admin API
reference. Provider pages/JSON use `{ok:false,error:{code,message}}`; OAuth
token errors use `{error,error_description}`.

| What you see | Cause | Fix |
| --- | --- | --- |
| `GET /.well-known/openid-configuration` or `/oauth/jwks` returns `404` `provider_disabled` | The built-in OIDC Provider is disabled in provider config. | Enable it with `POST /admin/oidc-provider/config {"enabled":true}` (or `{"config":{"enabled":true}}`). Check `GET /admin/oidc-provider/config`. |
| Discovery/JWKS or issuer URLs point at the wrong host | `issuer` is set explicitly, or `PUBLIC_URL` is unset behind a proxy. | Set `PUBLIC_URL` to the public origin and/or `POST /admin/oidc-provider/config {"issuer":null}` or the desired HTTPS issuer. |
| `/oauth/authorize` returns `400` `invalid_request` `redirect_uri is not registered for this client` (or `invalid_client`) | The `redirect_uri` is not an exact string match of a registered URI, or the client is unknown/disabled. | Compare byte-for-byte with `GET /admin/oidc-clients/:id`; update `redirect_uris` with `PATCH /admin/oidc-clients/:id` (or enable the client). Unknown client/unregistered redirect are hard errors and never redirect. |
| Authorize redirects with `error=invalid_request` / `invalid_scope` / `unsupported_response_type` | Missing or malformed PKCE (`code_challenge_method=S256`, `code_challenge` 43–128 chars of `[A-Za-z0-9_-]`); `response_type` not `code`; scope missing `openid`, unsupported, or not allowed for the client. | Use `response_type=code`, S256 PKCE, and a scope subset of the client's scopes that includes `openid`. See [oidc-provider.md](./oidc-provider.md#authorization-code-flow). |
| `POST /oauth/token` → `400 invalid_grant` `PKCE verification failed` | `code_verifier` does not hash to the `code_challenge` sent at authorize (or the wrong verifier is used). | Use the same verifier; challenge = base64url(SHA-256(verifier)) and method `S256`. |
| `POST /oauth/token` → `400 invalid_grant` `redirect_uri mismatch` / `authorization code expired` / `authorization code already used` / `code_verifier is required` | The token request's `redirect_uri` must equal the one used at authorize; codes are single-use and expire after `auth_code_ttl_sec` (default 10 min); PKCE verifier is mandatory. | Retry the flow from `/oauth/authorize` with the same `redirect_uri`, request a fresh code, and send `code_verifier`. |
| `POST /oauth/token` → `401 invalid_client` (`unknown or disabled client`, `invalid client credentials`, `client authentication required`, `public clients must not authenticate with a secret`, `conflicting client identifiers`) | Confidential clients need HTTP Basic or `client_secret` matching the stored hash; public clients must send only `client_id`; Basic `client_id` must match body `client_id`. | Re-copy the secret shown once at create/rotate; for public clients omit `client_secret`; use one client-identification method. Rotate the secret if lost (`POST /admin/oidc-clients/:id/rotate-secret`). |
| `POST /oauth/token` → `400 invalid_grant` `invalid refresh token` / `refresh token reuse detected` / `refresh token expired` | Refresh token unknown, rotated (replayed), or expired (token/family TTL). Replaying a rotated token revokes the whole family. | Start a new authorization flow. If it was replayed, the family is intentionally revoked — sign in again. |
| `POST /oauth/token` → `400 unsupported_grant_type` | `grant_type` is missing/unsupported. The endpoint accepts `authorization_code`, `refresh_token`, and device-flow `device_code`. | Send the correct grant type per flow. |
| `POST /oauth/token` → `429 slow_down` / `retry_after` | Rate limit (120 requests/minute per IP shared with device flow). | Honour `Retry-After`; set `TRUST_PROXY=1` behind a proxy so limits key on the real client IP. |
| `POST /oauth/userinfo` → `401 invalid_token` (`missing access token`, `provider is disabled`, expired/invalid signature/user inactive) | Missing/expired access token, ID token used instead of access token, signing key/JWKS mismatch, or the user was disabled/deleted. | Send `Authorization: Bearer <access_token>` from the token response; re-authenticate if expired or the account is disabled. |
| `/login` returns `429` `rate_limited` | Login limit is 30 attempts/minute per IP (in-process). | Wait for `retry-after`; set `TRUST_PROXY=1` behind a proxy. |
| `/register` returns `403 invite_required` / `registration_closed` / `domain_blocked` / `domain_not_allowed` / `invite_invalid` | Registration mode is `invite_only`/`closed`; domain allow/block lists reject the email; or an invite is expired/used/revoked/bound to another email. | Use a valid invite (`POST /admin/invites`), adjust `POST /admin/registration-policy`, or have the user request a waitlist spot when available. Invites bypass mode/domain restrictions but not duplicate emails. |
| `/register` returns `409 email_taken` | An account already exists for that email. | Sign in instead, reset the password via `/forgot-password` (needs `SMTP_HOST`) or `PATCH /admin/users/:id {"password":"…"}`, or reset 2FA from **Identity → Users** if the user is locked out. |
| `/register` or `/waitlist` returns `202` `status:"pending"` | Mode is `waitlist` (or a public waitlist request is pending) and either `auto_approve_waitlist` is false, or the email domain does not match a non-empty `allowed_email_domains` list. | An admin approves via `PATCH /admin/waitlist/:id {"decision":"approve"}`, which returns an invite token/accept URL to deliver out of band. Invites are not emailed — only password-reset links use SMTP. |
| `/waitlist` returns `403 domain_blocked` | The email domain is in `blocked_email_domains`; blocked domains are rejected for public waitlist signup as well as registration. | Use another email domain or change `blocked_email_domains` in `POST /admin/registration-policy`. |
| `/waitlist` returns `403 waitlist_disabled` | `allow_public_waitlist` is false. | Enable it in `POST /admin/registration-policy {"allow_public_waitlist":true}` or approve users via invites/users directly. |
| Admin API returns `409 last_admin` | The change would delete/disable/demote the last active administrator (user or admin role). | Promote/create another active admin first, then retry. |
| Admin API returns `409 system_role` / `role_in_use` / `409 already_decided` / `not_pending` | Seeded `admin`/`member` roles are protected; a custom role is assigned to users; a waitlist entry was already decided or is not pending. | Pick a custom role and reassign users first; create a new waitlist entry/invite instead of re-deciding. |
| Admin API returns `400 slug_immutable` / `confidential_immutable` | Role slugs cannot be changed via PATCH; client `confidential` cannot be flipped via PATCH. | Create a new role/client, or use `POST /admin/oidc-clients/:id/rotate-secret` to make a client confidential. |
| Tokens fail signature verification after changing `ROUTER_ENCRYPTION_KEY` | Old private signing JWK can no longer be decrypted; Relay generates a new signing key and prepends it to JWKS. Old public keys stay published. | Refresh the client's JWKS cache; previously issued tokens still verify against old public keys, new tokens use the new `kid`. Keep `ROUTER_ENCRYPTION_KEY` stable. |
| Invite link says invalid/expired/already used, and the token was lost | Invite tokens are shown once and stored only as a hash. | Create a new invite (`POST /admin/invites`) or approve the waitlist entry again; revoke the old one if needed. |

## Account sync, personal marketplace, and bootstrap OIDC

See [account-sync.md](./account-sync.md) for the full guide. `401 invalid_token`
is used by the marketplace and archive endpoints; `/account/sync` uses
`{ok:false,error:{code,message}}`.

| What you see | Cause | Fix |
| --- | --- | --- |
| `/account-sync/marketplace.json` or `/account-sync/plugins/<hash>.zip` returns `401` `{"error":"invalid_token"}` | Missing/invalid/expired Bearer token; token sent as `x-api-key`; provider disabled; disabled OIDC client; user disabled/deleted; no provider signing key. | Send `Authorization: Bearer <access_or_id_token>` issued by this Relay provider; enable the provider (`POST /admin/oidc-provider/config {"enabled":true}`) and the OIDC client; re-authenticate. Only the Bearer header is accepted. |
| Archive returns `404` for a hash from the marketplace | Skills changed since the catalog was fetched (hash mismatch), no skills, path not `<64 hex>.zip`, or another user's hash. | Refetch `marketplace.json` and use the current `sha256`; archives are per-user. |
| `/account/sync` returns `404 provider_disabled` or redirects to `/login` | Built-in OIDC Provider disabled, or no local session. | Enable the provider; sign in at `/login` as the local account (HTML redirects with `return_to`, JSON gets `401 unauthorized`). |
| `GET /desktop/bootstrap` returns `401` with a `bootstrapOidc` snippet | Desktop token rejected: issuer mismatch (`PUBLIC_URL` differs from the snippet issuer / provider issuer), client disabled or not public, expired token, inactive user. | Set `PUBLIC_URL` to the public origin; keep `bootstrapOidc.issuer` equal to the provider issuer; enable the public OIDC client with redirect `http://127.0.0.1/callback`; sign in again. |
| Applier writes config but Claude Desktop ignores it | Wrote to the wrong directory (e.g. a custom `CLAUDE_USER_DATA_DIR` mismatch), a managed MDM/profile policy overrides local files, or Desktop wasn't fully restarted. | Run `bun scripts/apply-desktop-config.mjs --dry-run --json <bundle>` to see the exact `profilePath`/`metaPath`; ensure `CLAUDE_USER_DATA_DIR` matches if used; remove conflicting MDM policy; fully quit and reopen Claude Desktop. |
| Applier fails `base64 config...` / `profile contains unknown key` / credential mismatch | Bundle corrupted, wrong format/version, unknown keys, or profile credential settings don't match `credentialKind`. | Regenerate the bundle from **Settings → Desktop setup config** / `POST /admin/desktop-config`; pass the complete base64 string and do not edit the decoded JSON. |
| Desktop bootstrap OIDC sign-in fails at the IdP (redirect/scope error) | Loopback redirect not registered exactly, or requested scopes not allowed by the client (`openid` required). | Register `http://127.0.0.1/callback` (and Desktop's redirect) on the client; set client scopes to include `openid profile email offline_access account_sync` or the configured `bootstrap_oidc.scopes`. |
| Desktop gets config but no personal instructions/connectors/skills | Static bootstrap token/admin credential used (no user identity), `bootstrap_oidc` not configured, or profile empty. | Configure `bootstrap_oidc`, have Desktop sign in as the local user, and save content at `/account/sync`. The static token/admin path returns the global profile only. |
| Enterprise Web Search connector exists in Relay policy but never appears in Claude Desktop | Desktop is running from a local profile without `bootstrapUrl` (in-app gateway config only); it does not poll enterprise policy, and Desktop logs show no `/desktop/bootstrap` fetch. | Configure **Enterprise → Desktop bootstrap server (3P)**, put the minimal bootstrap keys (`bootstrapEnabled`, `bootstrapUrl`, `bootstrapHeaders`/`bootstrapOidc`, `trustBootstrapDelivery`) into the device profile (MDM or **Import configuration**), then restart Desktop. Changes re-check every ~10 minutes and apply after restart. |
| Web Search connector appears in bootstrap response but Desktop drops it | Its URL is loopback or plain HTTP (`http://localhost/...`), or the server entry failed validation. Desktop ignores loopback/non-HTTPS URL-valued keys in bootstrap responses (and Claude Code refuses plain HTTP including localhost). | Set `PUBLIC_URL` to the public HTTPS origin behind a tunnel/reverse proxy, re-save the Web search config/enterprise policy so the URL updates, and restart Desktop; check `main.log` for the dropped-entry reason. |
| Web Search connector shows in Desktop but fails to connect / prompts OAuth, or still appears as a custom MCP | Policy has the old `relay-web-search` HTTP entry, the tokenized `/mcp/web-search/<token>` URL is stale, or Relay was not restarted after upgrading. | Re-save the Web search config (or restart Relay) so Startup migration converts the entry to the built-in `Web search` connector (`server: "websearch"`, `provider: "custom"`, `customUrl: .../mcp/web-search/<token>`). Relay persists the token automatically and no manual Authorization header/API key is needed. |
| User's connector or instruction does not override the org value | Expected: organization policy wins. Existing `organizationInstructions` is prefixed (combined text truncated to 3000 chars), existing `managedMcpServers` names are kept, and existing marketplace/plugin keys are not replaced. | Use a different connector name; treat profile additions as additive. |
| Save fails `instructions must be at most 3000 characters` | Instructions limit exceeded (org instructions may also consume the Desktop 3000-char combined budget). | Shorten instructions. |
| Save fails `invalid_connectors` / `invalid_skills` / `invalid_request` | Managed-MCP validation failed (transport/url/command/headers), >100 connectors, >50 skills, bad skill name regex `^[a-z0-9][a-z0-9-]{0,63}$`, duplicate name, unknown key, description >500, instructions >20,000, or >512 KB total. | Fix the reported field/index per the limits in [account-sync.md](./account-sync.md#data-model-and-limits). |
| Skills never appear in Claude Desktop | Desktop version/plugin policy does not auto-install marketplaces, `trustBootstrapDelivery` not set, org plugin/marketplace controls disable them, or Desktop has not refreshed yet. | Set `trustBootstrapDelivery: true`, check `userPluginMarketplacesEnabled`/plugin policy, open Desktop's plugin/marketplace settings and enable `relay-skills` from `relay-personal`, or wait for refresh. |
| Claude Code marketplace fetch starts failing with `401` | The provider access token embedded in `extraKnownMarketplaces["relay-personal"].source.headers` expired (token lifetime). | Refetch `/managed/settings` with a fresh provider token (expected behavior; managed settings refetch); re-authenticate Claude Code. |
| Claude Code gets instructions/connectors but no marketplace | Authenticated with a non-provider credential matched by OIDC relying-party email (no provider Bearer token), or org policy already defines `relay-personal`. | Authenticate with a Relay provider Bearer token for the local user; marketplace delivery requires that token. If org policy defines it, that definition wins. |
| Admin `PUT /admin/users/:id/sync` returns `404 not_found` | Unknown local user ID. | Use an ID from `GET /admin/users`. |
| `PUT`/`PATCH`/`DELETE /account-sync/profile` or `POST /account-sync/memories` returns `403 insufficient_scope` | The provider token was issued without the `account_sync` scope. | Re-authorize with `scope=... account_sync`, or use `/account/sync` with a local session. |
| `PUT`/`PATCH /account-sync/profile` returns `409 conflict` | `expected_revision` or `If-Match` does not match the current `revision`. | Merge using the returned `current` profile and retry with its `revision`. |
| Inference prompt memories are not captured | `chat_sync_enabled` is `false` (default); `auto_capture` is `false`; no explicit `remember ...` / `memory: ...` line in the latest user message; API key did not resolve to a local user; already at 100 memories; line was a question or >500 chars. | Enable **Settings → Experimental → Chat-based account sync** (`POST /admin/settings {"chat_sync_enabled": true}`); enable automatic capture at `/account/sync`; use a Relay provider JWT (`Authorization: Bearer` or `x-api-key`), device-flow token, or local-user API key (or an external OIDC principal whose email matches an active local user when `ACCOUNT_SYNC_EMAIL_MATCH=1`); phrase an explicit memory line. |
| Save fails `invalid_memories` / `invalid_auto_capture` | >100 memories, >500 chars each, empty/duplicate/NUL entry, >64 KB total, or non-boolean `auto_capture`. | Fix per the limits in [account-sync.md](./account-sync.md#data-model-and-limits). |

## Password reset (SMTP) and two-factor authentication

Password-reset pages/JSON use `{ok:false,error:{code,message}}`; 2FA failures
from `/login/2fa` use the same shape (`401 invalid_code`,
`401 challenge_expired`, `429 rate_limited`).

| What you see | Cause | Fix |
| --- | --- | --- |
| `/forgot-password` shows a warning and `POST` returns `503 email_not_configured` | `SMTP_HOST` is unset (or blank), so email delivery is disabled. | Set `SMTP_HOST` (plus `SMTP_PORT`/`SMTP_TLS`/credentials/`SMTP_FROM`) and restart Relay. SMTP is environment-only — there is no dashboard field. |
| Reset request returns `202` but no email arrives, with the log line “password reset email delivery failed; check SMTP configuration” | SMTP connect/timeout/TLS/AUTH/`RCPT TO` failure, or the address was unknown/disabled (no mail is sent by design). | Confirm `SMTP_HOST`/`SMTP_PORT`/`SMTP_TLS`, that the certificate verifies (`SMTP_REJECT_UNAUTHORIZED=true`), and the AUTH mechanism (PLAIN or LOGIN) matches the server. Check spam and the `SMTP_FROM` domain. Relay never logs credentials or the token. |
| `SMTP … failed (5xx)` / `SMTP server does not advertise AUTH` / `does not support STARTTLS` | The server rejects the sender/recipient, requires auth when `SMTP_USER` is empty, or the TLS mode does not match the port. | Use port 587 + `SMTP_TLS=starttls`, or 465 + `SMTP_TLS=tls`; set `SMTP_USER`/`SMTP_PASS` when the server requires auth; `SMTP_TLS=none` only for local dev. |
| “This reset link is invalid or has expired” (`400 invalid_token`) | The token is over 30 minutes old, already used, belongs to a newer request (older tokens are deleted), the account is disabled, or the URL was truncated by the mail client. | Request a new link and use it once, within 30 minutes. Admin password change/disable also clears outstanding reset tokens. |
| `400 invalid_email` / `400 invalid_password` / `400 password_mismatch` | Malformed email; password outside 8–256 characters; `confirm_password` differs from `password`. | Fix the field. A confirmation mismatch does not consume the token. |
| `429 rate_limited` on `/forgot-password` or `/reset-password` | Per-IP fixed window: 5/min for requests, 10/min for submissions. | Honour `Retry-After`; set `TRUST_PROXY=1` behind a proxy so the limit keys on the real client IP. |
| Reset email links to `localhost`/an internal host | The link uses `PUBLIC_URL`, falling back to the request origin; behind a proxy neither is the public URL. | Set `PUBLIC_URL` to the exact public HTTPS origin (and `TRUST_PROXY=1`). |
| Password reset succeeded but login still asks for a 2FA code | Expected: a reset revokes sessions and OIDC grants but deliberately **keeps 2FA enabled**. | Enter the authenticator code or an unused recovery code. To remove 2FA, disable it from `/account` (password required) or have an admin reset it. |
| 2FA code is rejected (`401 invalid_code`) | Clock skew beyond ±1 30-second step, a code already used (replay is rejected via the monotonic step), a stale/wrong secret (re-enrolled), or the challenge expired/hit five attempts. | Sync the device clock, wait for the next code, start setup again if the secret is wrong, and sign in again after an expired/locked challenge. |
| Recovery code is rejected | It was already used (single-use), mistyped, or replaced when codes were regenerated. | Use another unused code or re-enroll; an admin 2FA reset is the last resort. |
| Lost the 2FA device **and** the recovery codes | Password reset does not bypass 2FA by design. | Admin: **Identity → Users → Reset 2FA** (`DELETE /admin/users/:id/2fa`, audit `oidc.user.2fa_reset`), then the user enrolls again. |
| `/account/2fa/setup` says setup expired | The pending secret was cleared/replaced (restart, another setup attempt, or an encryption-key change). | Start setup again to get a fresh key. |
| Disable/regenerate returns `400 invalid_password` or `400 two_factor_disabled` | Both actions require the account password; regenerating codes requires 2FA to be enabled. | Supply the current password; enable 2FA before regenerating codes. |
| 2FA codes stopped verifying after changing `ROUTER_ENCRYPTION_KEY` | The stored TOTP secret can no longer be decrypted (decrypt returns empty). | An admin resets the user's 2FA, or the user re-enrolls; keep `ROUTER_ENCRYPTION_KEY` stable. |
| `DELETE /admin/users/:id/2fa` returns `404 not_found` | Unknown user ID. | Use the ID from `GET /admin/users`. |

## Still stuck

- **Overview** shows discovery errors, success rate, average latency.
- **Analytics → Spend & blocked breakdown** (`GET /admin/stats/breakdown?hours=24&group_by=key|policy|model`)
  shows which key/policy/model is responsible for cost, errors, and 402/403 blocks.
- **Access explainer** (`POST /admin/access/explain`) answers "why is this model allowed/denied" for a key or OIDC identity.
- **Logs** (`GET /admin/logs/:id`) includes `error_body` from the upstream.
- `/metrics` exposes `relay_client_requests_total`, `relay_upstream_attempts_total`,
  `relay_stream_errors_total`, `relay_inflight_requests`,
  `relay_concurrency_rejected_total`, `relay_request_duration_seconds` and more.
