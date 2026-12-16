# Built-in OIDC Provider & local accounts

Relay includes a built-in **OpenID Connect Provider** (Relay acting as an
authorization server / IdP) backed by local user accounts, roles, groups,
invites, a waitlist, and registration policy. OIDC clients such as internal
apps, CLIs, or OAuth/OIDC libraries can sign users in with Relay and obtain
ES256-signed ID tokens, access tokens, and rotating refresh tokens.

> **Two separate OIDC roles.** Relay also supports an **OIDC relying party**
> feature (`OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_CLIENT_ID`, … for validating
> tokens from an *external* IdP on `/v1/*` and for dashboard SSO). That is
> independent of the built-in provider. The terminology used in this document:
>
> | Term | What it is | Where it is configured |
> | --- | --- | --- |
> | **OIDC relying party (RP)** | Relay validates tokens issued by an external IdP (Claude Desktop `external-idp`, API clients, dashboard SSO). | `OIDC_*` env vars or **Settings → Enterprise SSO** (`GET/POST /admin/settings` with `oidc_config` / `oidc_policies`). |
> | **OIDC Provider (OP)** | Relay issues tokens for local accounts and manages local users/groups/roles/invites/waitlist. | **Identity** view or `/admin/oidc-provider/*`, `/admin/registration-policy`, `/admin/users`, `/admin/groups`, `/admin/roles`, `/admin/invites`, `/admin/waitlist`, `/admin/oidc-clients`. |
>
> Both can coexist. Configuring the relying party does not enable or change the
> provider, and vice versa. (See [reference.md → Enterprise SSO (OIDC)](./reference.md#enterprise-sso-oidc)
> for the relying-party feature.)

The provider is **enabled by default** with `issuer: null`, which means the
issuer and discovered endpoint URLs fall back to `PUBLIC_URL` (or the request
origin when `PUBLIC_URL` is unset). Disable it with
`POST /admin/oidc-provider/config {"enabled":false}` if you do not want the
public endpoints.

Per-user account sync (memories/instructions, connectors, skills) is built on
the provider: see [account-sync.md](./account-sync.md).

## Overview

- **Protocol:** OpenID Connect 1.0 authorization-code flow with mandatory PKCE
  (`S256`), refresh-token rotation with reuse detection, userinfo, and JWKS.
- **Signing:** ES256 (ECDSA P-256, WebCrypto). Keys are generated on first use
  and persisted in `oidc_provider_keys` with the private JWK encrypted at rest
  when `ROUTER_ENCRYPTION_KEY` is set.
- **Local accounts:** users authenticate with email (or username) and an
  Argon2id-hashed password via `Bun.password`. Relay performs **no email
  verification** (`email_verified` is always `false`) and sends no general
  email; the one mail it does send is a password-reset link over your SMTP
  server when `SMTP_HOST` is configured.
- **Two-factor authentication (optional, TOTP):** users enroll an authenticator
  app from `/account` (manual base32 secret + `otpauth://` URI — no QR asset),
  confirm a 6-digit code, and receive ten one-time recovery codes. The TOTP
  secret is encrypted at rest, recovery codes are stored hashed and single-use,
  and password login issues a session only after the code challenge succeeds.
- **Password reset (optional, SMTP):** `/forgot-password` emails a
  `relay-reset-…` link valid for 30 minutes and usable once. The response is
  intentionally generic so it cannot be used to enumerate accounts, and a
  successful reset revokes sessions and OIDC grants but keeps 2FA enabled.
- **Authorization model:** seeded system roles `admin` and `member`; users may
  belong to groups (emitted in tokens/userinfo). A user whose role has
  `admin: true` and `status: active` can sign in to the dashboard at `/login`
  and use the admin API through the local session cookie — the master key is not
  a dashboard login.
- **Registration controls:** default mode is `invite_only`, with optional
  domain allow/block lists, public waitlist, auto-approve waitlist, and
  single-use or multi-use invite links.
- **New tables (auto-created for SQLite and PostgreSQL):** `roles`, `users`,
  `groups`, `user_groups`, `invites`, `waitlist_entries`, `oidc_clients`,
  `oidc_authorization_requests`, `oidc_authorization_codes`,
  `oidc_refresh_tokens`, `user_sessions`, `oidc_provider_keys`,
  `password_reset_tokens`, `user_recovery_codes`, `two_factor_challenges`,
  `user_sync_profiles` (per-user account sync profile).
  Existing databases add TOTP columns to `users` (`totp_secret`,
  `totp_pending_secret`, `totp_enabled`, `totp_last_used_step`,
  `totp_enabled_at`) through an idempotent migration. Provider config and
  registration policy live in the `settings` table under
  `oidc_provider_config` and `registration_policy`.

## Public endpoints

All provider routes are mounted at the site root (`src/routes/oidc-provider.ts`
and the shared token endpoint in `src/routes/oauth.ts`).

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/.well-known/openid-configuration` | `GET` | OIDC discovery document (issuer, endpoint URLs, supported scopes/claims/grant types, `code_challenge_methods_supported: ["S256"]`). |
| `/oauth/jwks`, `/.well-known/jwks.json` | `GET` | JSON Web Key Set: **all** stored signing keys' public JWKs (`use: "sig"`, `alg: "ES256"`), cached for 300 s. Both paths return the same document. |
| `/oauth/authorize` | `GET` | Authorization endpoint. Validates the request, requires an existing local session (redirects to `/login?return_to=…` otherwise), and renders the consent page. |
| `/oauth/authorize/decision` | `POST` | Consent decision (`request_id`, `decision`: `allow`/`approve` or `deny`; form or JSON). Allows → redirect with `code` + `state`; denies → redirect with `error=access_denied` + `state`. |
| `/oauth/token` | `POST` | Shared token endpoint. Handles `authorization_code` and provider `refresh_token` grants, and also the existing device-flow `device_code` and device refresh grants. |
| `/oauth/revoke` | `POST` | RFC 7009-style revocation; in addition to device-flow tokens it revokes a provider refresh token's whole family (always returns `200`). |
| `/oauth/userinfo` | `GET` / `POST` | Returns claims for a valid provider access token (`Authorization: Bearer`, or form/JSON `access_token` on `POST`). |
| `/login` | `GET` / `POST` | Local login page / handler (`email`, `username`, or `identifier` plus `password`; JSON when requested with JSON `Content-Type`/`Accept`, otherwise form + redirect). When the account has 2FA enabled, a correct password returns `{"status":"2fa_required"}` (JSON) or redirects to `/login/2fa` without issuing a session. |
| `/login/2fa` | `GET` / `POST` | Second-factor page / handler. Requires the short-lived `relay_2fa_challenge` cookie; accepts `code`, `totp`, or `recovery_code`. A valid TOTP (or unused recovery code) creates the session and redirects to the stored `return_to`/`/account`; invalid codes return `401 invalid_code`, an expired/consumed challenge `401 challenge_expired`, and rate limiting `429`. The fifth failed attempt deletes the challenge and cookie. |
| `/forgot-password` | `GET` / `POST` | Password-reset request page / handler. Rate-limited 5/min per IP. `400 invalid_email`; `503 email_not_configured` when `SMTP_HOST` is unset; otherwise always a generic `202` ("If an account exists…") whether the account is unknown, disabled, or exists. |
| `/reset-password` | `GET` / `POST` | Reset-link page / handler. `GET` validates the `token` query and shows the form (`password` 8–256, `confirm_password`); an invalid/expired/used token renders `400`. `POST` re-validates, rejects a mismatched confirmation (`400 password_mismatch`), atomically consumes the token, updates the password, revokes sessions and OIDC grants, and preserves 2FA. Rate-limited 10/min per IP. |
| `/logout` | `POST` | Destroys the local session and clears `relay_user_session`; redirects to `/login` (or JSON `{ok:true}`). |
| `/register` | `GET` / `POST` | Registration page / handler with optional invite token (`invite` query or `invite_token`). |
| `/waitlist` | `POST` | Public waitlist request (`email`, optional `name`/`reason`); available only when `allow_public_waitlist` is true. |
| `/account` | `GET` | Account page (or JSON `{ok:true,user}`); requires a local session. Shows 2FA status with enable/disable/regenerate actions and an **Account sync** section (profile counts + link); JSON `user` exposes only `two_factor_enabled`. |
| `/account/sync` | `GET` / `POST` | Per-user **account sync** page/handler (instructions, memories, auto-capture, connectors, skills); requires a local session. `GET` renders the form or returns JSON `{ok:true, profile}`; `POST` validates and saves the profile (HTML redirect `?saved=1`, JSON `{ok:true, profile}`; `400 invalid_*`). Provider must be enabled. See [account-sync.md](./account-sync.md). |
| `/account-sync/profile` | `GET` / `PUT` / `PATCH` / `DELETE` | Relay-native sync API for the local user identified by the provider Bearer token. `GET` accepts an access or ID token and returns `{ok:true, profile}` with `ETag`/`no-store`. Writes require an **access token** with the `account_sync` scope (`403 insufficient_scope` otherwise), support `expected_revision`/`If-Match` conflict detection (`409` with `current`), and bump `revision`. `PATCH` merges fields; `DELETE` resets the profile. |
| `/account-sync/memories` | `POST` | Append memories (`{text}` or `{memories:[...]}`) for the provider-token user; requires an access token with `account_sync`; skips duplicates/invalid/over-limit entries; returns `{ok:true, added, profile}`. |
| `/account-sync/marketplace.json` | `GET` | Relay-hosted personal plugin marketplace `relay-personal` (plugin `relay-skills`, `archive` source + `sha256`, per-plugin `auto_install`) for the authenticated local user. Requires a valid Relay provider **Bearer** access/ID token (`aud` = enabled OIDC client, active user); `401 invalid_token` otherwise; `no-store`. |
| `/account-sync/plugins/<sha256>.zip` | `GET` | Deterministic plugin archive containing `.claude-plugin/plugin.json` and `skills/<name>/SKILL.md` for that user. Same bearer auth as the marketplace; path must be `<64 hex>.zip`; wrong hash/no skills → `404`; `private, no-store`. |
| `/account/2fa/setup` | `GET` / `POST` | Enroll 2FA. `GET` generates a pending TOTP secret (stored encrypted) and renders the manual key + `otpauth://` URI; `POST` verifies the `code` (6 digits) and enables 2FA, returning the ten recovery codes once. `409 already_enabled` if already on; `400 setup_expired` when the pending secret is gone. |
| `/account/2fa/disable` | `POST` | Disable 2FA. Requires `password`; clears the TOTP secret, recovery codes, and pending challenges. `400 invalid_password` on a wrong password. |
| `/account/2fa/recovery-codes` | `POST` | Regenerate the ten recovery codes (shown once, previous codes invalidated). Requires `password` and enabled 2FA (`400 two_factor_disabled` otherwise). |

Provider pages are server-rendered standalone pages. When the provider is
disabled, discovery/JWKS return `404` with
`{"ok":false,"error":{"code":"provider_disabled","message":"OpenID Connect provider is disabled"}}`
(HTML pages return an error page with the same status), authorization returns
`404`, provider token grants (`authorization_code`/`refresh_token`) return
`400 invalid_request` ("provider is disabled"), and userinfo returns
`401 invalid_token`. Device-flow grants on the shared token endpoint are
unaffected.

### Discovery document

The issuer is the configured `issuer` (trailing slash stripped) or, when unset,
the public origin derived from `PUBLIC_URL`/the request. Discovery advertises:

```json
{
  "issuer": "https://relay.example.com",
  "authorization_endpoint": "https://relay.example.com/oauth/authorize",
  "token_endpoint": "https://relay.example.com/oauth/token",
  "userinfo_endpoint": "https://relay.example.com/oauth/userinfo",
  "jwks_uri": "https://relay.example.com/oauth/jwks",
  "revocation_endpoint": "https://relay.example.com/oauth/revoke",
  "response_types_supported": ["code"],
  "subject_types_supported": ["public"],
  "id_token_signing_alg_values_supported": ["ES256"],
  "scopes_supported": ["openid", "profile", "email", "groups", "offline_access", "account_sync"],
  "token_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post", "none"],
  "claims_supported": ["sub", "email", "email_verified", "name", "preferred_username", "groups", "roles"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "request_parameter_supported": false
}
```

Set `issuer` explicitly if the public origin differs from what clients should
see, and always set `PUBLIC_URL` behind a reverse proxy.

### Scopes and claims

Supported scopes: `openid profile email groups offline_access account_sync`.
`openid` is required for every authorize request and every client's scope list
must include it. `account_sync` is required to write the local user's account
sync profile (`PUT`/`PATCH`/`DELETE /account-sync/profile`,
`POST /account-sync/memories`); read/marketplace endpoints accept any valid
provider token.

ID tokens, access tokens, and `/oauth/userinfo` carry:

| Claim | Value |
| --- | --- |
| `sub` | Local user ID (stable; keyed on the user row, not email). |
| `email` | User email. |
| `email_verified` | Always `false` (no verification is performed). |
| `name` | `display_name`, falling back to `username` or `email`. |
| `preferred_username` | Username, falling back to email. |
| `groups` | Names of the user's groups. |
| `roles` | Array containing the user's role slug (`admin` or `member`, or a custom role slug). |

JWT headers carry `alg: "ES256"`, `typ: "JWT"`, and `kid`. Token payloads add
`iss`, `aud` (the client ID), `iat`, `exp`, `scope`, and `token_use`
(`"id"` or `"access"`); ID tokens also carry `auth_time` and, when supplied on
the authorization request, `nonce`. `/oauth/userinfo` validates the JWT
signature, `exp`, issuer, and that `token_use` is `"access"`, then also
requires the user to still exist and be active.

## OIDC clients

Manage clients under **Identity → OIDC clients** or `/admin/oidc-clients`.

- **Client IDs:** auto-generated as `relay-<24 hex chars>` or supplied
  (`3–64` chars of `[A-Za-z0-9._-]`).
- **Redirect URIs:** exact string match; 1–20 `http(s)` URLs with a hostname,
  no credentials, no fragment. `post_logout_redirect_uris` (0–20, same rules)
  are stored for the client and shown in the admin view.
- **Scopes:** default all supported scopes; validated to be supported and to
  include `openid`.
- **Confidential vs. public:**
  - **Confidential** (default): a random client secret is returned **once** at
    creation (or on `POST /admin/oidc-clients/:id/rotate-secret`); only its
    SHA-256 hash and `has_secret: true` are stored/returned afterward.
    Confidential clients authenticate at the token endpoint with HTTP Basic
    (`client_secret_basic`) or `client_id` + `client_secret` form fields
    (`client_secret_post`). Supplying `client_id` in both Basic auth and the
    body with different values is rejected (`invalid_client`).
  - **Public**: no secret; must not send a `client_secret` (sending one is
    rejected). Token requests identify the client with `client_id` only
    (`token_endpoint_auth_methods_supported: "none"`).
- `confidential` cannot be changed through `PATCH`; rotating the secret makes
  a client confidential.
- Disabled clients (`enabled: false`) are rejected at authorize
  (`invalid_client`) and at the token endpoint (`invalid_client`).

### Authorization code flow

1. Client generates PKCE `code_verifier` and
   `code_challenge = base64url(sha256(code_verifier))` and redirects the user's
   browser to `/oauth/authorize` with `client_id`, `redirect_uri`,
   `response_type=code`, `scope`, `state`, optional `nonce`, `code_challenge`,
   and `code_challenge_method=S256`.
2. Relay validates the client and exact `redirect_uri`. Unknown client or
   unregistered redirect URI is a hard `400` (never a redirect). After that,
   validation failures redirect to the registered URI with `error`,
   `error_description`, and `state`.
3. **PKCE is mandatory:** `code_challenge` must be 43–128 characters of
   `[A-Za-z0-9_-]` and `code_challenge_method` must be `S256`; otherwise the
   error redirect is `invalid_request`. `response_type` must be `code`
   (`unsupported_response_type`); scopes must include `openid`, be supported,
   and be allowed for the client (`invalid_scope`).
4. If there is no local session, the browser is redirected to
   `/login?return_to=<original authorize path + query>`. After login the user
   sees the consent page showing client name, client ID, scopes, and account
   email.
5. `POST /oauth/authorize/decision` requires the same user session as the
   stored authorization request (`403 forbidden` otherwise), the request must
   not be expired (10-minute TTL), and `decision` is `allow` or `deny`
   (`approve` is accepted as an alias for `allow`). Deny deletes the request
   and redirects with `error=access_denied`.
6. Allow mints a one-time authorization code (`10` minutes by default) bound
   to `client_id`, `redirect_uri`, `user_id`, `scope`, `nonce`, and the PKCE
   challenge, and redirects to the redirect URI with `code` and `state`.
7. Token exchange at `POST /oauth/token` with
   `grant_type=authorization_code`, `code`, `redirect_uri`, and
   `code_verifier` (plus client authentication for confidential clients).
   Checks: provider enabled, client authenticity, code exists/not used/not
   expired, code was issued to this client, `redirect_uri` matches the one
   used at authorize, PKCE `S256` verifies, the user is still active, and the
   code is consumed atomically (single-use). Errors are `invalid_grant` /
   `invalid_request` / `invalid_client` as appropriate.
8. Success returns:

```json
{
  "access_token": "…",
  "token_type": "Bearer",
  "expires_in": 3600,
  "id_token": "…",
  "refresh_token": "…",
  "scope": "openid profile email"
}
```

### Refresh tokens

- Issued with every code exchange when the flow succeeds, stored hashed
  (`oidc_refresh_tokens.token_hash`), grouped into a `family_id`, and bound to
  the client, user, and scope.
- `POST /oauth/token` with `grant_type=refresh_token` checks the provider
  refresh token, authenticates the client, verifies client ownership, and
  rotates: the presented refresh token is revoked and a new refresh token in
  the same family is issued along with a fresh access token.
- **Reuse detection:** presenting an already-revoked/rotated refresh token
  revokes the entire family and returns `400 invalid_grant`
  ("refresh token reuse detected"). A disabled/deleted user also revokes the
  family.
- Defaults: access token 1 h, ID token 1 h, refresh token 30 d, refresh
  family lifetime 30 d, authorization code 10 min, local session 8 h. All are
  configurable in provider config (`*_ttl_sec` fields).
- `POST /oauth/revoke` with a provider refresh token revokes its whole family.

### Signing keys and JWKS

- First use generates an ES256 (P-256) keypair with a deterministic `kid`
  (first 16 hex chars of `sha256(x.y)`). The private JWK is stored as
  `private_jwk_encrypted` in `oidc_provider_keys` (AES-256-GCM via
  `ROUTER_ENCRYPTION_KEY` when set; plaintext when the key is unset, matching
  other settings-backed secrets).
- The public JWKS publishes **every** stored ES256 key with `use: "sig"` and
  `alg: "ES256"`. Tokens carry the signing key's `kid`; verification tries the
  matching key and falls back to all keys, so a multi-key JWKS supports
  rotation/rollover for clients that refresh the JWKS.
- Signing uses the newest loadable ES256 key (rows ordered newest first). If
  the encrypted private key cannot be decrypted (for example
  `ROUTER_ENCRYPTION_KEY` changed), a new signing key is generated and
  prepended to the JWKS; previously issued tokens remain verifiable through
  the old public keys, and new tokens are signed with the new key.
- There is currently **no admin endpoint/UI to generate or rotate signing
  keys**; generation is automatic. Public JWKS responses are sent with
  `cache-control: public, max-age=300`.

## Local accounts, roles, and groups

- **Users** (`users`): unique normalized lowercase email, optional username
  (defaults to the email local part, limited to `[A-Za-z0-9._-]`, max 64),
  optional `display_name` (max 120), Argon2id password hash, `role_id`,
  `status` (`active` or `disabled`), timestamps, `last_login_at`.
- **Roles** (`roles`): `id`, immutable unique `slug`, `name`, `description`,
  `admin` flag, `permissions` string array. Two roles are seeded automatically:
  `admin` (slug `admin`, `admin: true`, permissions `["*"]`) and `member`
  (slug `member`, `admin: false`, permissions `[]`).
- **Groups** (`groups`, membership in `user_groups`): unique `name`,
  `description`, membership managed with `member_ids`; group names are emitted
  in the `groups` claim and in `/oauth/userinfo`.
- **Admin access:** `src/auth.ts` accepts the local session cookie
  `relay_user_session` for `/admin` when the user's role has `admin: true` and
  the user is active. That local session **is** the browser dashboard login:
  a local admin signs in at `/login` and the dashboard opens. The separate
  `rc_session` cookie is created only by external-IdP OIDC **dashboard SSO**
  (`/admin/oidc/login`), and the master key is an API/bootstrap credential that
  is never exchanged for a browser session (`/admin/login` returns `410`). Any
  one of those credentials, plus the master key header or an admin-scope client
  key, satisfies admin auth. Demoting/disabling a user takes effect on the next
  request because the session resolves the user and role from the database;
  changing a password or setting status to `disabled` also deletes that user's
  `user_sessions` rows.
- **Passwords:** minimum 8, maximum 256 characters, hashed with
  `Bun.password.hash(..., { algorithm: "argon2id" })`.
- **Sessions:** opaque random token in an HttpOnly, `SameSite=Lax`, `path=/`
  cookie (`relay_user_session`), stored hashed (SHA-256) in `user_sessions`
  with IP/user-agent metadata and TTL `session_ttl_sec` (default 28800 s).
  `Secure` is set when `COOKIE_SECURE=1` or a trusted proxy indicates HTTPS
  (`TRUST_PROXY`). `POST /logout` deletes the session and clears the cookie.
- **Login:** accepts email or username in `email`, `username`, or
  `identifier` plus `password`. Unknown user or bad password →
  `401 invalid_credentials`; disabled account → `403 account_disabled`;
  missing email/password → `400 invalid_request`. JSON requests get JSON
  responses; browser requests get form pages and redirects to `return_to` or
  `/account`. `return_to` is restricted to same-origin relative paths
  (leading `/`, not `//`, no backslash/control characters) by
  `safeReturnTo` to prevent open redirects.
- **No email verification:** Relay does not verify addresses and sends no
  general email. `email_verified` is always `false` in tokens/userinfo. The one
  exception is the opt-in password-reset email described below. Treat
  invitation issuance and admin user creation as the trust boundary: do not
  enable `open` registration on a public Relay unless you intend anyone with
  an email address to have an account (with the default role/group settings).

### Two-factor authentication (TOTP)

Enrollment is self-service from `/account` (users can also call the JSON
endpoints):

1. `GET /account/2fa/setup` generates a fresh 160-bit secret, stores it
   encrypted (`totp_pending_secret`) and returns/renders the base32 key plus an
   `otpauth://totp/Relay:<email>?secret=…&issuer=Relay&algorithm=SHA1&digits=6&period=30`
   URI. There is no QR image asset — users paste the key or URI into their
   authenticator app.
2. `POST /account/2fa/setup` with the 6-digit `code` verifies it, promotes the
   pending secret to `totp_secret` (encrypted via `encryptSecret`), sets
   `totp_enabled = 1` and `totp_last_used_step`, and returns ten recovery codes
   (`XXXX-XXXX-XXXX-XXXX`) **once**. Only their SHA-256 hashes are stored in
   `user_recovery_codes`.
3. `POST /account/2fa/disable` requires the account password, then clears the
   TOTP secret, recovery codes, and outstanding challenges.
4. `POST /account/2fa/recovery-codes` requires the account password and enabled
   2FA, and replaces the ten recovery codes (old ones stop working immediately).

Login with 2FA enabled: the password check creates a `two_factor_challenges`
row (hashed token, `return_to`, IP/user-agent, 300 s TTL, `attempts` counter)
and sets the HttpOnly, `SameSite=Lax`, `path=/` cookie `relay_2fa_challenge`
with a 300 s `Max-Age`; no session cookie is issued yet. `POST /login/2fa`
accepts a 6-digit TOTP within ±1 30-second step or a recovery code. A TOTP code
is accepted at most once: the matching counter step must be greater than
`users.totp_last_used_step`, updated atomically (this rejects replayed codes). A
recovery code is consumed atomically and is single-use. After success the
challenge row and cookie are deleted, a normal session is created, and the
login is audited as `oidc.login` with detail `2fa`. Failures increment
`attempts`; the fifth failure deletes the challenge and cookie, and
`/login/2fa` is additionally limited to 30 requests/min per IP. Challenges also
expire after 300 s.

Admins can reset a user's 2FA with `DELETE /admin/users/:id/2fa` (clears the
secret, recovery codes, and challenges; audit `oidc.user.2fa_reset`). This is
the recovery path when both the device and the recovery codes are lost —
password reset deliberately does not bypass 2FA.

### Password reset via SMTP

Email delivery is disabled unless `SMTP_HOST` is set. Configuration is
environment-only (never in the dashboard):

| Variable | Default | Meaning |
| --- | --- | --- |
| `SMTP_HOST` | — | SMTP server hostname. Setting it enables password-reset email; unset makes `/forgot-password` return `503 email_not_configured`. |
| `SMTP_PORT` | `587` (`starttls`/`none`) or `465` (`tls`) | SMTP port (1–65535; invalid values fall back to the default). |
| `SMTP_TLS` | `starttls` | `starttls` (upgrade with STARTTLS), `tls` (implicit TLS), or `none` (plaintext — dev/test only). |
| `SMTP_SECURE` | — | Legacy alias: `true`/`1` implies `SMTP_TLS=tls` when `SMTP_TLS` is unset. |
| `SMTP_USER` / `SMTP_PASS` | — | Optional AUTH credentials. When `SMTP_USER` is set, the client requires AUTH PLAIN or LOGIN from the server's EHLO advertisement. |
| `SMTP_FROM` | `Relay <no-reply@localhost>` | Envelope/header From address (name + address allowed). Use a real, deliverable address in production. |
| `SMTP_REPLY_TO` | — | Optional Reply-To mailbox (validated for header injection). |
| `SMTP_TIMEOUT_MS` | `15000` | Connect/STARTTLS/socket timeout (clamped 1 s–120 s). |
| `SMTP_REJECT_UNAUTHORIZED` | `true` | TLS certificate verification. Set `false` only for a self-signed dev server. |

The client is built into Relay (`src/smtp.ts`, `node:net`/`node:tls`) — no new
package dependency. It supports AUTH PLAIN and AUTH LOGIN, STARTTLS or implicit
TLS, validates mailbox/header values against injection, sends `text/plain`
base64 bodies, and never logs or returns credentials. **Use TLS and a real
`SMTP_FROM` address in production**; `SMTP_TLS=none` and
`SMTP_REJECT_UNAUTHORIZED=false` are for local testing only.

Flow:

1. `GET /forgot-password` renders the request form (or a warning when SMTP is
   unconfigured).
2. `POST /forgot-password` (`email`) is rate-limited 5/min per IP. Invalid
   syntax → `400 invalid_email`; SMTP unset → `503 email_not_configured`. For a
   valid address it always returns the same generic `202` message ("If an
   account exists for that email, a password reset link has been sent"), whether
   the account is unknown, disabled, or active — this avoids account
   enumeration. Only active accounts get a token and an email.
3. The token is `relay-reset-<random>` (shown only in the email), stored as a
   SHA-256 hash in `password_reset_tokens`, valid for 30 minutes, and any older
   unused token for the user is deleted first.
4. The link is `<PUBLIC_URL or request origin>/reset-password?token=…`. `GET`
   rejects invalid/expired/used tokens with `400`. `POST` accepts `token`,
   `password` (8–256), and optional `confirm_password`/`confirm` (when sent, a
   mismatch is `400 password_mismatch`). The token is consumed atomically
   *before* the password is written, so a race cannot apply half a reset.
5. Success updates the password hash, deletes the user's sessions, revokes all
   OIDC refresh tokens / authorization codes / pending authorization requests,
   deletes the remaining reset tokens, and audits
   `oidc.password_reset.complete`. **2FA stays enabled** — the next login still
   requires the second factor.
6. SMTP failures are audited as `oidc.password_reset.request` with detail
   `delivery_failed`, the user's outstanding token is deleted, and only a
   sanitized warning ("check SMTP configuration") is logged. Responses stay
   generic.

Admin-initiated password changes (`PATCH /admin/users/:id {"password":…}`) and
disabling a user delete that user's password-reset tokens; deleting a user
cascades reset tokens, recovery codes, and 2FA challenges.

## Registration policy

**First-run exception:** while the `users` table is empty, `/register` is the
setup flow. The first account is created in the `admin` role and bypasses
invite, waitlist, domain, and email-verification requirements. The dashboard
shows **Set up the first administrator** (`GET /admin/auth-methods` reports
`setup_required: true`) and the login page links to the setup form. This applies
only once; after any account exists, the policy below governs registration.

The registration policy is stored in `settings` (`registration_policy`) and
returned/updated by `GET/POST /admin/registration-policy`. Defaults:

| Field | Default | Meaning |
| --- | --- | --- |
| `mode` | `invite_only` | One of `open`, `invite_only`, `waitlist`, `closed`. |
| `allowed_email_domains` | `[]` | If non-empty, self-registration email domain must be in the list. |
| `blocked_email_domains` | `[]` | Email domains always rejected for self-registration. |
| `default_role_id` | `null` | Role assigned on self-registration, invite without role, waitlist approval, and auto-approval. `null` falls back to the seeded `member` role. |
| `default_group_ids` | `[]` | Groups assigned on self-registration, waitlist approval, and auto-approval. Invites use their own `group_ids` instead. |
| `allow_public_waitlist` | `true` | Enables `POST /waitlist` and shows the waitlist option on pages. |
| `auto_approve_waitlist` | `false` | When true, new waitlist entries are approved immediately and an invite is issued inline — only when `allowed_email_domains` is empty or the email domain matches; blocked domains are always rejected. |

Modes (evaluated in this order for a registration without an invite):

1. `closed` → `403 registration_closed`.
2. Email domain in `blocked_email_domains` → `403 domain_blocked`.
3. `allowed_email_domains` non-empty and domain not present →
   `403 domain_not_allowed` (includes `waitlist_available` in JSON).
4. `invite_only` → `403 invite_required` ("Registration requires an invite").
5. `waitlist` → creates or reuses a `pending` waitlist entry and responds
   `202` `{ok:true, status:"pending", message}`. With `auto_approve_waitlist`
   true **and** `allowed_email_domains` empty or matching the email domain, an
   invite is created immediately and the response is `201` with
   `{ok:true, status:"approved", invite_token, accept_url, message}`; otherwise
   the entry stays pending (`202`).
6. `open` → creates an active user with the policy default role/groups, starts
   a local session, and returns `201 {ok:true, status:"active", user}` (or
   redirects to `return_to`/`/account` for browser form posts).

Errors during registration are `{ok:false,error:{code,message}}` for JSON and
the rendered register page with the error message for HTML:
`invalid_email`, `invalid_password`, `invalid_username`,
`invalid_display_name`, `email_taken` (409), `registration_closed`,
`domain_blocked`, `domain_not_allowed`, `invite_required`, `invite_invalid`
(403), `rate_limited` (429). Duplicate registration in `open` mode returns
`409 email_taken`.

### Invites

Invites are created by admins (`POST /admin/invites`) or from waitlist
approval. Properties:

- Token looks like `relay-invite-<random>` and is **shown once** at creation;
  only its SHA-256 hash is stored. Accept URL is
  `<PUBLIC_URL>/register?invite=<token>`.
- Optional **email binding**: if `email` is set on the invite, registration
  must use the same email, otherwise `403 invite_invalid`.
- `expires_in_days` defaults to 7 (admin API accepts integers 1–365);
  `max_uses` defaults to 1 (admin API accepts 1–100). `used_count` increments
  atomically when registration succeeds; a failed user creation releases the
  use.
- `role_id` and `group_ids` set the new user's role/groups. If `role_id` is
  null/absent or no longer valid, the policy's default role is used; groups
  come from the invite (empty means no groups, not the policy defaults).
- Invites **bypass registration mode and domain allow/block restrictions**,
  but not the duplicate-email check. An expired, revoked, exhausted, or
  email-mismatched token is `403 invite_invalid`.
- Invite status in admin views: `active`, `revoked`, `expired`, `exhausted`.
  `DELETE /admin/invites/:id` revokes it.

### Waitlist

- `POST /waitlist` requires `allow_public_waitlist: true` (otherwise
  `403 waitlist_disabled`), validates email, **rejects `blocked_email_domains`
  with `403 domain_blocked`**, accepts optional `name` (≤120) and `reason`
  (≤1000), and is idempotent per email: a new entry returns `202 pending`; an
  existing entry returns `202` with "already on the waitlist"/"already
  decided". With `auto_approve_waitlist: true` (and `allowed_email_domains`
  empty or matching) a pending entry is approved inline (invite with policy
  default role/groups, 7-day expiry, 1 use) and returns `201` with
  `invite_token` and `accept_url`; otherwise it stays pending. Blocked domains
  are always rejected and cannot be auto-approved.
- Admin approval (`PATCH /admin/waitlist/:id {"decision":"approve"}`) issues a
  7-day, single-use invite bound to the waitlist email, using the submitted
  `role_id`/`group_ids` or the policy defaults, and returns `{entry, invite,
  token, accept_url, invite_url}`. Rejection is final (`decision":"reject"`).
  Decided entries cannot be decided again (`409 already_decided`); only pending
  entries can be deleted (`DELETE`, else `409 not_pending`).
- In `waitlist` mode, registration does not create a user until the user
  follows the invite link from approval (or auto-approval).

### Rate limits

Fixed-window per-IP limits (in-process, per Relay instance; `TRUST_PROXY=1`
makes the IP come from forwarded headers when behind a proxy):

| Route | Limit per IP per minute |
| --- | --- |
| `POST /login` | 30 |
| `POST /login/2fa` | 30 |
| `POST /forgot-password` | 5 |
| `POST /reset-password` | 10 |
| `POST /register` | 10 |
| `POST /waitlist` | 30 |
| `POST /oauth/token` (shared with device flow) | 120 |
| `POST /oauth/device_authorization` (device flow) | 30 |

Over-limit responses use HTTP `429`, a `Retry-After` header, and (for JSON)
`{ok:false,error:{code:"rate_limited",message}}`; provider-token/device token
over-limit uses the OAuth shape `{error:"slow_down", error_description,
retry_after}`.

## Provider configuration

`GET/POST /admin/oidc-provider/config` reads/updates
`settings.oidc_provider_config`. Defaults:

| Field | Default | Notes |
| --- | --- | --- |
| `version` | `1` | Schema version marker. |
| `enabled` | `true` | When false, public provider endpoints return 404 / disabled errors. |
| `issuer` | `null` | Explicit issuer URL (`http(s)`, no credentials, no trailing slash) or `null` to use `PUBLIC_URL`/request origin. |
| `id_token_ttl_sec` | `3600` | ID token lifetime. |
| `access_token_ttl_sec` | `3600` | Access token lifetime. |
| `refresh_token_ttl_sec` | `2592000` | Refresh token lifetime (30 d). |
| `refresh_family_lifetime_sec` | `2592000` | Absolute family lifetime (30 d). |
| `auth_code_ttl_sec` | `600` | Authorization code lifetime (10 min). |
| `session_ttl_sec` | `28800` | Local login session lifetime (8 h). |

`POST` accepts `{"config":{…}}` or a raw object and applies a partial update;
integer TTL fields must be integers between 1 and 315,360,000. Validation
errors return `400` `{ok:false,error:{code:"invalid_config",message}}`.

## Admin API

All endpoints are mounted under `/admin` and require admin authentication
(local `relay_user_session` with an admin role — the browser dashboard login;
an external-IdP dashboard SSO `rc_session`; the master key header; an
admin-scope client key; or an OIDC-admin relying-party principal). Responses are
`{ok:true,…}` on success and `{ok:false,error:{code,message}}` with an HTTP
status on failure. Admin mutations are audit-logged (`oidc.*` events).

### Per-user account sync

Local users can store a personal sync profile (instructions up to 3000 chars,
memories up to 100 × 500 chars, `auto_capture`, MCP connectors up to 100,
skills up to 50 / 512 KB total) under `user_sync_profiles`, edited at
`/account/sync`, `/admin/users/:id/sync`, or the client-authenticated
`/account-sync/profile` write API (`account_sync` scope, optimistic concurrency
via `revision`/`If-Match`). Explicit `remember ...` / `memory: ...` lines in
inference prompts are captured automatically when `auto_capture` is enabled.
Relay delivers the profile to Claude Desktop (bootstrap OIDC,
`organizationInstructions` including memory bullets, `managedMcpServers`,
`allowedPluginMarketplaces`) and Claude Code (`/managed/settings` `claudeMd`,
`managedMcpServers`, `extraKnownMarketplaces`, `enabledPlugins`). Full guide:
[account-sync.md](./account-sync.md).

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/users/:id/sync` | Read the user's sync profile: `{ok:true, profile}` (`user_id`, `instructions`, `connectors`, `skills`, `memories`, `auto_capture`, `revision`, `updated_at`); `404 not_found` for unknown user. |
| `PUT /admin/users/:id/sync` · `PATCH /admin/users/:id/sync` | Validate and replace (`PUT`) or partially merge (`PATCH`) the profile (`instructions`, `connectors`, `skills`, `memories`, `auto_capture`); `{ok:true, profile}`; audit `oidc.user.sync_update` (no content). `400 invalid_*`. |
| `DELETE /admin/users/:id/sync` | Reset the profile to empty; `{ok:true, profile}`; audit `oidc.user.sync_update` detail `reset`. |

Profile content (instructions, memories, connector headers/env, skill text) is
never returned in audit events or logs; automatic memory capture never logs
prompt or memory content. Deleting a user cascades and removes their profile.

### Provider config and registration policy

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/oidc-provider/config` | Returns `{ok:true, config}`. |
| `POST /admin/oidc-provider/config` | Partial update (`enabled`, `issuer`, TTL fields); accepts `{config}` or raw object; returns `{ok:true, config}`. |
| `GET /admin/registration-policy` | Returns `{ok:true, policy}`. |
| `POST /admin/registration-policy` | Partial update (`mode`, domain lists, default role/groups, waitlist toggles); accepts `{policy}` or raw object; returns `{ok:true, policy}`. |

### Users

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/users` | `{ok:true, users: UserView[]}`. |
| `POST /admin/users` | Create local user. Body: `email`, `password`, optional `username`, `display_name`, `role_id` (defaults to member), `group_ids`, `status` (`active` default). Returns `201 {ok:true, user}`. Errors include `invalid_email`, `invalid_password`, `invalid_username`, `invalid_display_name`, `email_taken` (409), `invalid_role`, `invalid_group`, `invalid_status`. |
| `GET /admin/users/:id` | `{ok:true, user}` or `404 not_found`. |
| `PATCH /admin/users/:id` | Partial update of `email`, `username`, `display_name`, `role_id`, `status`, `password`, `group_ids`. Changing password or setting `status != active` deletes the user's sessions, revokes OIDC grants, and clears password-reset tokens. Removing/disabling the last active admin returns `409 last_admin`. Duplicate email returns `409 email_taken`. |
| `DELETE /admin/users/:id/2fa` | Reset a user's two-factor authentication: clears the TOTP secret, recovery codes, and outstanding login challenges (audit `oidc.user.2fa_reset`). Returns `{ok:true, user}` with `two_factor_enabled: false`; `404 not_found` for an unknown user. |
| `DELETE /admin/users/:id` | Delete the user and cascade memberships, sessions, OIDC grants, password-reset tokens, recovery codes, and 2FA challenges; `409 last_admin` when it is the last active admin. |

`UserView`: `id`, `email`, `username`, `display_name`, `role_id`,
`role_slug`, `role_name`, `admin`, `status`, `created_at`, `updated_at`,
`last_login_at`, `group_ids`, `groups` (group names), `two_factor_enabled`.
Password hashes, TOTP secrets, and recovery codes are never returned.

### Roles

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/roles` | `{ok:true, roles: Role[]}`. |
| `POST /admin/roles` | Create role: `slug` (`[a-z0-9][a-z0-9_-]{0,49}`), `name`, optional `description` (≤500), `admin` boolean, `permissions` array of non-empty strings (≤200, each ≤120). Returns `201 {ok:true, role}`; `409 role_exists`. |
| `PATCH /admin/roles/:id` | Update `name`, `description`, `admin`, `permissions`. Slug is immutable (`400 slug_immutable`). The seeded `admin` role must remain an admin (`409 system_role`). Changes that would remove admin capability from the last active administrator return `409 last_admin`. |
| `DELETE /admin/roles/:id` | Delete a custom role; seeded `admin` and `member` roles are protected (`409 system_role`), roles assigned to users return `409 role_in_use`. |

`Role`: `id`, `slug`, `name`, `description`, `admin`, `permissions[]`,
`created_at`.

### Groups

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/groups` | `{ok:true, groups: Group[]}`. |
| `POST /admin/groups` | Create group: `name`, optional `description` (≤500). Returns `201 {ok:true, group}`; `409 group_exists`. |
| `PATCH /admin/groups/:id` | Update `name`, `description`, and/or replace members with `member_ids` (array of existing user IDs). Returns `{ok:true, group}`. |
| `DELETE /admin/groups/:id` | Delete the group and its memberships. |

`Group`: `id`, `name`, `description`, `created_at`, `member_count`,
`member_ids`.

### Invites

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/invites` | `{ok:true, invites: InviteView[]}` (no token or hash). |
| `POST /admin/invites` | Create invite. Body: optional `email`, `role_id`, `group_ids`, `expires_in_days` (1–365, default 7), `max_uses` (1–100, default 1). Returns `201 {ok:true, invite, token, accept_url, invite_url}` — token shown once. |
| `DELETE /admin/invites/:id` | Revoke an invite; returns `{ok:true, invite}` (status `revoked`). |

`InviteView`: `id`, `email`, `role_id`, `group_ids`, `created_by`,
`expires_at`, `max_uses`, `used_count`, `revoked_at`, `created_at`, `status`
(`active`/`revoked`/`expired`/`exhausted`).

### Waitlist

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/waitlist?status=pending\|approved\|rejected` | `{ok:true, entries: WaitlistEntry[]}`; invalid status is `400 invalid_status`. |
| `PATCH /admin/waitlist/:id` | `{decision:"approve"\|"reject", role_id?, group_ids?}`. Approve issues an invite and returns `{ok:true, entry, invite, token, accept_url, invite_url}`; reject returns `{ok:true, entry}`. `409 already_decided` for non-pending entries; `400 invalid_decision`. |
| `DELETE /admin/waitlist/:id` | Remove a **pending** entry; `409 not_pending` otherwise. |

`WaitlistEntry`: `id`, `email`, `name`, `reason`, `status`,
`invite_id`, `created_at`, `decided_at`, `decided_by`.

### OIDC clients

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/oidc-clients` | `{ok:true, clients: OidcClientView[]}`. |
| `GET /admin/oidc-clients/:id` | `{ok:true, client}`. |
| `POST /admin/oidc-clients` | Create client: `name`, optional `client_id`, `redirect_uris` (required, 1–20), `post_logout_redirect_uris`, `scopes` (string or array; default all supported, must include `openid`), `confidential` (default `true`), `enabled` (default `true`). Returns `201 {ok:true, client, client_secret?}` — the secret is present **once** for confidential clients. `409 client_exists` for duplicate IDs. |
| `PATCH /admin/oidc-clients/:id` | Update `name`, `redirect_uris`, `post_logout_redirect_uris`, `scopes`, `enabled`. Changing `confidential` is rejected (`400 confidential_immutable`); rotate the secret instead. |
| `POST /admin/oidc-clients/:id/rotate-secret` | Generate a new client secret (returned once), store its hash, and mark the client confidential. Returns `{ok:true, client, client_secret}`. |
| `DELETE /admin/oidc-clients/:id` | Delete the client. |

`OidcClientView`: `id`, `client_id`, `name`, `confidential`, `has_secret`,
`redirect_uris`, `post_logout_redirect_uris`, `scopes`, `enabled`,
`created_at`, `updated_at`. Secret hashes are never returned.

### Safety rules

- **Last administrator protection:** deleting/disabling/demoting the last
  active user in an admin-capable role returns `409 last_admin` (also enforced
  when demoting the admin role itself).
- **System roles:** seeded `admin` and `member` roles cannot be deleted; the
  seeded `admin` role cannot be demoted via `PATCH`.
- **Secrets are one-time and hashed:** invite tokens, OIDC client secrets,
  authorization codes, refresh tokens, local session tokens, device-flow codes,
  password-reset tokens, one-time recovery codes, and 2FA challenge tokens are
  stored as SHA-256 hashes and plaintext values are returned only at issuance.
  Client views expose `has_secret`, never the hash; user views expose only
  `two_factor_enabled`.
- **Validation:** emails normalized/validated, passwords 8–256 chars,
  usernames `[A-Za-z0-9._-]`, role slugs/bounds, group membership references,
  redirect URIs (http/https, hostname, no credentials/fragment, ≤2048 chars),
  scopes limited to the supported set and required `openid`, TTL fields
  positive bounded integers.

## Dashboard

The dashboard exposes the local account system and provider under **Identity**.
The view includes cards for **OIDC Provider** (enable/issuer/TTLs + discovery
links, a link to the public `/forgot-password` page, and a note that password-reset
email requires `SMTP_HOST` in the environment), **Registration restrictions**,
**Users** (2FA status per user plus a **Reset 2FA** action and a **Sync** action for the per-user account sync profile), **Groups**, **Roles**,
**Invites**, **Waitlist**, and **OIDC clients**, plus links to the public
`/login`, `/register`, `/waitlist`, `/forgot-password`, and `/account` pages. All
cards call the admin endpoints above; the admin API is the contract if a card
does not surface a field.

## Setup walkthrough

1. **Set the public origin and secrets.** Set `PUBLIC_URL` to the HTTPS origin
   clients will use, set `ROUTER_ENCRYPTION_KEY` so the provider signing key,
   TOTP secrets, and other secrets are encrypted at rest, and behind a proxy set
   `TRUST_PROXY=1` (and `COOKIE_SECURE=1` when serving HTTPS). Restart Relay.

   To enable password-reset email, also set the SMTP variables (env only — there
   is nothing to configure in the dashboard):

   ```bash
   export SMTP_HOST=smtp.example.com
   export SMTP_PORT=587
   export SMTP_TLS=starttls          # or tls (implicit, usually 465) / none (dev only)
   export SMTP_USER=relay
   export SMTP_PASS=…                 # AUTH PLAIN or LOGIN; omit for an open relay
   export SMTP_FROM='Relay <no-reply@example.com>'
   # export SMTP_REPLY_TO=support@example.com
   ```

   Use a real, deliverable `SMTP_FROM` address and keep TLS verification on
   (`SMTP_REJECT_UNAUTHORIZED` defaults to `true`). Without `SMTP_HOST`,
   `/forgot-password` shows a warning and returns `503 email_not_configured`;
   every other provider feature keeps working.
2. **Confirm discovery.** The provider is enabled by default:

   ```bash
   curl -s "$PUBLIC_URL/.well-known/openid-configuration" | head -c 400
   ```

   If you need a different issuer or shorter/longer TTLs:

   ```bash
   curl -X POST http://localhost:4000/admin/oidc-provider/config \
     -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
     -d '{"enabled":true,"issuer":null}'
   ```

3. **Create an OIDC client.**

   ```bash
   curl -X POST http://localhost:4000/admin/oidc-clients \
     -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
     -d '{
       "name": "Example App",
       "redirect_uris": ["https://app.example.com/callback"],
       "confidential": true
     }'
   ```

   Copy `client.client_id` and `client_secret` from the response — the secret
   is shown once. For a browser SPA / native app that cannot keep a secret,
   pass `"confidential": false` and use the returned `client_id` only.

4. **Decide who can sign in.** On a fresh install with zero users, open
   `/register` (or the dashboard's **Set up the first administrator** button)
   and create the first account. It becomes the administrator with no invite,
   waitlist, or email-verification step. After that, the default policy is
   `invite_only`; create users from the admin API/dashboard or issue an invite:

   ```bash
   # invite a member (only needed after the first administrator exists)
   curl -X POST http://localhost:4000/admin/invites \
     -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
     -d '{"email":"dev@example.com","role_id":"role_member","expires_in_days":7,"max_uses":1}'
   ```

   Send the returned `accept_url` to the user out of band — Relay does not email
   invitations (password-reset mail is the only email it sends). To change
   modes/domains/default role/groups:

   ```bash
   curl -X POST http://localhost:4000/admin/registration-policy \
     -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
     -d '{"mode":"waitlist","allowed_email_domains":["example.com"],"allow_public_waitlist":true,"auto_approve_waitlist":false}'
   ```

   Approve a pending waitlist request (returns an invite token/accept URL):

   ```bash
   curl -X PATCH http://localhost:4000/admin/waitlist/<entry-id> \
     -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
     -d '{"decision":"approve"}'
   ```

   **Optional — add a second factor.** Sign in as the user at `/login`, open
   `/account`, choose **Set up two-factor authentication**, add the displayed
   key/URI to an authenticator app, and enter the 6-digit code. Relay shows ten
   recovery codes once; store them. Test the reset path from `/forgot-password`
   (watch for the email) and, if you enabled 2FA, confirm login now redirects to
   `/login/2fa`. If a user loses both the device and the codes, an admin resets
   2FA with `DELETE /admin/users/<user-id>/2fa` (**Identity → Users → Reset
   2FA**).

5. **Test the authorization-code + PKCE flow.** Generate a verifier/challenge,
   open the authorize URL in a browser, sign in with the local user, and
   approve the consent page:

   ```bash
   VERIFIER=$(openssl rand -hex 32)   # 64 chars, valid code_verifier
   CHALLENGE=$(printf %s "$VERIFIER" | openssl dgst -sha256 -binary \
     | openssl base64 | tr '+/' '-_' | tr -d '=')

   echo "$PUBLIC_URL/oauth/authorize?response_type=code&client_id=$CLIENT_ID&redirect_uri=$REDIRECT_URI&scope=openid%20profile%20email&state=test-state&nonce=test-nonce&code_challenge=$CHALLENGE&code_challenge_method=S256"
   ```

   After approving, the redirect contains `code`. Exchange it:

   ```bash
   curl -s -X POST "$PUBLIC_URL/oauth/token" \
     -u "$CLIENT_ID:$CLIENT_SECRET" \
     -d grant_type=authorization_code \
     --data-urlencode "code=$CODE" \
     --data-urlencode "redirect_uri=$REDIRECT_URI" \
     --data-urlencode "code_verifier=$VERIFIER"
   ```

   Call userinfo with the returned access token:

   ```bash
   curl -s "$PUBLIC_URL/oauth/userinfo" -H "Authorization: Bearer $ACCESS_TOKEN"
   ```

   A public client omits `-u` and sends `-d client_id="$CLIENT_ID"` instead.

## Security notes

- **HTTPS and public origin.** Run Relay behind TLS, set `PUBLIC_URL`, and
  set `COOKIE_SECURE=1` / `TRUST_PROXY=1` behind a proxy. Set an explicit
  `issuer` if clients must see a canonical URL different from the request
  origin; discovery, token minting, and the `iss` claim use it. The issuer must
  be an origin only: HTTPS (HTTP allowed only for loopback dev hosts), with no
  path/query/fragment/credentials.
- **Session and credential revocation.** Admin logout clears both the dashboard
  session and the local `relay_user_session` cookie; provider `/logout` also
  revokes a dashboard session. Changing a user's password (including via
  `/reset-password`), disabling them, or deleting them deletes their local
  sessions and revokes outstanding OIDC refresh tokens, authorization codes, and
  pending authorization requests; admin password change/disable also clears
  password-reset tokens, and deletion cascades reset tokens, recovery codes, and
  2FA challenges.
- **Encryption key.** Set `ROUTER_ENCRYPTION_KEY` so the provider signing key
  (private JWK) and TOTP secrets are encrypted at rest. Changing it makes old
  private JWKs unreadable and causes a new signing key to be generated; JWKS
  keeps the old public keys so previously issued tokens still validate, but
  clients should refresh JWKS. An encrypted TOTP secret that can no longer be
  decrypted cannot be verified — affected users must re-enroll (or an admin
  resets their 2FA). Client secrets/invite tokens/reset tokens/recovery codes
  are stored hashed regardless.
- **No email verification; password-reset mail only.** Relay never verifies
  addresses (`email_verified: false`) and sends no general email. The only
  outbound mail is the opt-in password-reset link over SMTP; without
  `SMTP_HOST` the endpoint returns `503 email_not_configured`. Invites, waitlist
  approvals, and admin-created users are the trust boundary; the `open`
  registration mode and public waitlist allow anyone with an email address to
  self-register (or request access) according to policy. If you need verified
  external identity or enterprise SSO, use an external IdP with the
  relying-party feature instead of local accounts.
- **Password-reset safety.** `/forgot-password` always returns the same generic
  `202` message for unknown, disabled, and existing accounts (no enumeration),
  and is rate-limited 5/min per IP; `/reset-password` is limited to 10/min per
  IP. Reset tokens are 30-minute, single-use, stored only as hashes, and are
  consumed atomically before the password is written. Reset links/tokens and
  SMTP credentials are never written to logs or audit rows; SMTP failures log a
  sanitized warning. A reset revokes sessions and OIDC grants and **does not
  disable 2FA**. Reset links use `PUBLIC_URL` (or the request origin) — set it
  behind a proxy so the link points at the public hostname.
- **Two-factor safety.** TOTP is RFC 6238 (SHA-1, 6 digits, 30-second period)
  with a ±1-step window, and the monotonic `totp_last_used_step` update rejects
  replayed codes. Recovery codes are hashed, single-use, and replaced as a set
  when regenerated. The login challenge is a hashed DB row plus a short-lived
  HttpOnly cookie (300 s, 5 attempts); no session exists until the second factor
  succeeds. Disable and regenerate require the account password. Admins can
  reset a user's 2FA; password reset cannot, so a lost device plus lost recovery
  codes requires the admin reset. `/account` and all user views expose only
  `two_factor_enabled`, never secrets or codes.
- **Account sync safety.** Provider Bearer tokens used by
  `/account-sync/marketplace.json`, `/account-sync/plugins/:file`,
  `/desktop/bootstrap`, and `/managed/*` per-user overlays must verify
  issuer/signature/expiry, have `token_use` `access` or `id`, resolve `sub` to
  an **active** local user, and use `aud` matching an **enabled** OIDC client.
  Only the `Authorization: Bearer` header is accepted (never `x-api-key`);
  tokens are never logged. `/account/sync` requires the owning local session
  and admin sync routes require admin auth; sync write endpoints additionally
  require the token's `scope` to include `account_sync` (`403
  insufficient_scope`) and support `expected_revision`/`If-Match` optimistic
  concurrency (`409 conflict` with the current profile). Audit events record no
  profile content; connector headers/env, memory/prompt content, and skill text
  are never logged. Limits are enforced (instructions ≤3000, memories
  ≤100 × 500 / ≤64 KB, connectors ≤100 with managed-MCP validation, skills ≤50 /
  ≤512 KB with name regex and unique names), prototype-pollution keys are
  rejected, archive paths are validated as `<64 hex>.zip`, and organization
  policy always wins name/key conflicts. See
  [account-sync.md](./account-sync.md#security-notes).
- **Redirect safety.** Authorization requests require an exact registered
  `redirect_uri`; invalid client/redirect pairs never redirect (hard 400).
  Error redirects only go to the registered URI. Post-login/logout `return_to`
  accepts only same-origin relative paths. Redirect URIs cannot contain
  fragments or embedded credentials.
- **CSRF/session handling.** The local session cookie is HttpOnly,
  `SameSite=Lax`, and sent only to Relay. Consent decisions require an active
  session belonging to the same user as the stored authorization request, and
  requests expire after 10 minutes. The login/register/account forms are
  server-rendered; provider pages contain no third-party scripts and no
  `localStorage` tokens.
- **Headers.** The global middleware applies Relay's security headers to
  provider pages too: `Content-Security-Policy` (`default-src 'self'`, inline
  script/style allowed, `connect-src 'self'`, `frame-ancestors 'none'`,
  `base-uri 'self'`), `X-Frame-Options: DENY`, `X-Content-Type-Options:
  nosniff`, `Referrer-Policy: no-referrer`, and `Permissions-Policy`.
- **PKCE mandatory; secrets single-use.** All clients must use `S256` PKCE;
  authorization codes are single-use and short-lived; refresh tokens rotate on
  every use and replaying a rotated token revokes the family.
- **Local admin cookie vs. master key.** Browser dashboard login is a local
  Relay account at `/login` (`relay_user_session`); a local `admin`-role user
  therefore gets both the dashboard and admin API rights. The master key is a
  separate **API/bootstrap** credential — send it as a header, never as a
  browser login (`/admin/login` returns `410`) — and `rc_session` exists only
  for external-IdP dashboard SSO. If an admin is unexpectedly denied, check
  `role.admin`, `status`, and whether the session was invalidated by a
  password/status change (re-login at `/login`).
- **Provider vs. relying party.** Relying-party settings (`OIDC_*` /
  `/admin/settings` `oidc_config` and `oidc_policies`) continue to govern
  external-IdP tokens for `/v1/*` and dashboard SSO; the built-in provider does
  not alter those settings. A device configured with `external-idp` can point
  at Relay's provider as its IdP (register a client with the device's redirect
  URI and use the same discovery/JWKS/PKCE rules), but this is an ordinary
  OIDC client relationship; the existing Desktop OIDC configuration is
  unchanged.
- **Multi-instance caveat.** Provider config, users, clients, codes, refresh
  tokens, and sessions are in the shared database, but the signing-key cache
  and login/register/waitlist rate-limit buckets are per process. If you run
  multiple Relay instances against one database, rate limits apply per
  instance and a new signing key generated concurrently on first use could
  race; initialize the provider on one instance first.
