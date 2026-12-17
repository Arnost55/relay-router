# AGENTS.md — Guide for AI coding agents

Relay is a self-hosted **LLM router & gateway** built with **Bun + TypeScript + Hono**. It exposes Anthropic Messages (`/v1/messages`), OpenAI Chat Completions (`/v1/chat/completions`), Claude Desktop 3P managed configuration/bootstrap, OIDC relying-party auth, a built-in OIDC Provider for local accounts, enterprise policy delivery, a single-file dashboard, and SQLite/PostgreSQL persistence.

This file is the canonical guide for agents working in this repository. Read it before changing code. Human-facing docs start at [README.md](README.md) and [docs/README.md](docs/README.md).

## First steps

```bash
bun install
bun run typecheck                                  # src/**/*.ts
bunx tsc --noEmit -p tsconfig.tests.json           # scoped tests + scripts
bun test --parallel=1                              # full suite (always use --parallel=1)
```

Requirements: **Bun >= 1.2** (Docker image uses `oven/bun:1.4-slim`; local dev verified on 1.4.x). Only runtime dependency is `hono`. Do not add frameworks, a dashboard build step, or new runtime dependencies without a strong reason.

## Repository map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Bun.serve + Hono wiring, route mounting, `/health`, `/livez`, `/readyz`, `/metrics`, maintenance, graceful shutdown. |
| `src/config.ts` | Environment parsing; `DATABASE_URL`, `ROUTER_MASTER_KEY`, limits, timeouts, shared-state URL. |
| `src/db.ts` | Synchronous `db` facade: native `bun:sqlite` by default, or PostgreSQL via `PgSyncBridge` when `DATABASE_URL` is set. Schema/migrations/indexes for both dialects. |
| `src/sql-dialect.ts` · `src/pg-sync-bridge.ts` · `src/pg-worker.ts` | PostgreSQL SQL translation, PG schema/migrations, synchronous worker bridge using `Bun.SQL` (`max: 1`). |
| `src/store.ts` | Providers, settings cache, logs, rollups, spend ledger, audit events, dashboard sessions, backup/secret-encryption warnings. |
| `src/keys.ts` · `src/auth.ts` | Hashed client keys (allow/deny/rpm/budget/config_delivery), master/OIDC auth, admin auth, local-admin cookie check. |
| `src/core.ts` · `src/stream.ts` · `src/translate.ts` · `src/openai-translate.ts` | Request routing/fallback/retries/cache/logging, SSE transforms and passthrough, Anthropic ⇄ OpenAI translation. |
| `src/catalog.ts` · `src/pricing.ts` · `src/limits.ts` · `src/concurrency.ts` · `src/breaker.ts` · `src/state.ts` | Discovery, cost estimates, rate limits, in-flight cap, circuit breakers, optional Redis/Valkey state. |
| `src/oidc.ts` · `src/oidc-login.ts` · `src/routes/oauth.ts` · `src/device-flow.ts` | OIDC **relying-party** verification/dashboard SSO, device-flow authorization server, shared `/oauth/token` & `/oauth/revoke`. |
| `src/oidc-provider.ts` · `src/oidc-provider-db.ts` · `src/oidc-provider-crypto.ts` · `src/oidc-provider-pages.ts` · `src/routes/oidc-provider.ts` · `src/routes/admin-oidc.ts` | Built-in **OIDC Provider** (local users, groups, roles, invites, waitlist, registration policy, clients, discovery/JWKS, authorize/token/userinfo, login/register/account pages, password reset, account sync UI/API, admin API). |
| `src/account-sync.ts` | Per-user **account sync** for Relay local accounts: `user_sync_profiles` validation/persistence (instructions, connectors, skills), deterministic plugin zip, Relay-hosted `relay-personal` marketplace, provider-Bearer user resolution, Desktop/Claude Code delivery overlays. |
| `src/oidc-provider-2fa.ts` | TOTP (RFC 6238) + recovery-code helpers: base32, `otpauth` URI, ±1-step verification with replay steps, SHA-256 recovery-code hashing, challenge/cookie constants (`relay_2fa_challenge`, 300 s, 5 attempts). No external dependency. |
| `src/smtp.ts` | Dependency-free SMTP client (`node:net`/`node:tls`) for password-reset email: STARTTLS/implicit TLS/plain, AUTH PLAIN/LOGIN, header-injection guards. Env read at call time; never logs credentials. |
| `src/routes/v1.ts` · `src/routes/openai.ts` | Public inference APIs. |
| `src/routes/admin*.ts` | Admin APIs: providers/models/keys/logs/settings + auth metadata (`admin.ts`: `/admin/login` → `410`, `/admin/auth-methods`, `/admin/me`), model map/access explainer (`admin-access.ts`), onboarding/breakdown (`admin-insights.ts`), backups (`admin-ops.ts`), identity (`admin-oidc.ts`). |
| `src/routes/managed.ts` · `src/desktop-config.ts` · `src/desktop-bootstrap.ts` · `src/enterprise-policy.ts` | Claude Code `/managed/settings`, Desktop profile, 3P bootstrap config server, base64 setup bundles, enterprise policy. |
| `src/routes/dashboard.ts` · `src/dashboard.html` | Single-file dashboard SPA (vanilla JS/CSS, inline, no build). |
| `scripts/backup.ts` · `scripts/load-test.ts` · `scripts/credential-helper.*` · `scripts/apply-desktop-config.mjs` | Backup CLI, load tester, Desktop helper-script wrappers, Claude Desktop 3P setup bundle applier (configLibrary merge + `_meta.json` + `deploymentMode: "3p"`). |
| `test/` | Bun tests with mock upstream servers; `test/setup.ts` preloads isolated test config. |

Human docs: [README](README.md), [getting started](docs/getting-started.md), [Claude Desktop MDM](docs/claude-desktop-mdm.md), [OIDC Provider](docs/oidc-provider.md), [account sync](docs/account-sync.md), [PostgreSQL](docs/postgres.md), [troubleshooting](docs/troubleshooting.md), [full reference](docs/reference.md), [roadmap](docs/planned-features.md).

## Verification commands

| Task | Command |
| --- | --- |
| Full tests | `bun test --parallel=1` |
| Targeted tests | `bun test --parallel=1 test/<file>.test.ts` |
| Account sync + bootstrap OIDC tests | `bun test --parallel=1 test/account-sync.test.ts test/desktop-bootstrap.test.ts` |
| Source typecheck | `bun run typecheck` (`tsconfig.json` includes only `src/**/*.ts`) |
| Scoped test/script typecheck | `bunx tsc --noEmit -p tsconfig.tests.json` (backup/perf/PG tests and `scripts/backup.ts`) |
| Dashboard syntax check | extract `<script>` block(s) from `src/dashboard.html` and run `new Function(src)` |
| Load test | `bun scripts/load-test.ts --key="$ROUTER_MASTER_KEY" --model=<slug>` |
| Docs internal links | verify relative `.md` links and `#anchors` resolve |
| Optional live PostgreSQL test | `TEST_DATABASE_URL=postgres://… bun test --parallel=1 test/pg-sync-bridge.test.ts` |

### Test environment invariants

- `bunfig.toml` preloads `test/setup.ts`, which creates a temp `DATA_DIR`, sets `ROUTER_MASTER_KEY=test-key`, `ROUTER_ENCRYPTION_KEY=integration-encryption-key`, `MODEL_CACHE_TTL_MS=1`, disables cache/rate limit, and clears provider env keys.
- Tests share one SQLite DB within a run. **Always run with `--parallel=1`**; parallel files can delete each other's providers/settings/logs.
- Admin requests in tests normally use `{ "x-api-key": "test-key" }` (master = `config.masterKey`). Route tests can mount sub-routers directly (e.g. `app.route("/admin", adminOidc)`) or use shared helpers.
- Tests must clean up DB rows and settings they create, and restore global config/state (`config` fields, settings, caches, model maps, policies, hidden models, pricing, fallback chain).
- `tsconfig.tests.json` is deliberately minimal (pre-existing type errors exist in some older test files). If you add a test that must be typechecked, add it there only if it typechecks cleanly.

## Critical invariants

### 1. Database compatibility (SQLite + PostgreSQL)

- **All data access is synchronous** through `import { db } from "./db"`: `db.query(sql).get/all/run(...)`, `db.run(sql, params?)`, `db.exec(sql)`, `db.transaction(fn)`, `db.close()`. Never make store/key/query functions `async`; the PostgreSQL support uses a synchronous worker bridge (`src/pg-sync-bridge.ts`).
- SQLite is the default. `DATABASE_URL` switches to PostgreSQL and runs the PostgreSQL schema/migrations in `src/sql-dialect.ts`. Keep everything working on both:
  - Use `?` placeholders (translated to `$1…` in PG). Do not write `$1` inline.
  - Use portable `ON CONFLICT (...) DO UPDATE/DO NOTHING`, `RETURNING`, `COALESCE`, standard `CASE`, `substr`, `||`.
  - Avoid SQLite-only constructs: `INSERT OR REPLACE`, `INSERT OR IGNORE`, scalar `MAX(0, …)` (use `GREATEST` in PG or a portable expression), `PRAGMA` in shared paths, `AUTOINCREMENT` (use TEXT UUID PKs for new tables, or add corresponding PG `BIGSERIAL` DDL).
  - New tables need **both** SQLite and PostgreSQL DDL (add to `src/db.ts` + `src/sql-dialect.ts`, or branch on `(db as any).dialect === "postgres"` in module-specific schema init like `src/oidc-provider-db.ts`). Add indexes in both dialect blocks.
  - `db.transaction(fn)` callbacks must be synchronous and non-nested (no `await`, no Promises).
  - Guard SQLite-only operations (WAL checkpoints, `PRAGMA`, `VACUUM INTO`) behind `db.dialect === "sqlite"`. PostgreSQL backups are external (`pg_dump`/PITR); `POST /admin/backups` returns `501 unsupported`.
  - `checkDatabaseWritable()` uses SQLite `BEGIN IMMEDIATE` or PostgreSQL `BEGIN READ WRITE` + rollback.
- **Log writes** (`insertLog`) must atomically insert the log, update `log_rollups`/`key_usage_rollups`, and update `key_spend_ledger` (`total`, `daily:YYYY-MM-DD`, `monthly:YYYY-MM`) in one transaction. Budgets read the durable ledger, so **pruning/clearing logs must not reset spend**.
- Rollups are maintained incrementally during insert/prune (no full rebuild on normal maintenance); `rebuildRollups()` is only for migration/repair.
- In-process caches: settings cache, providers cache (5 s), key prefix cache (30 s TTL, local invalidation), budget cache (5 s), pricing/glob caches. Invalidate on local mutations; remember multi-instance processes do not share these caches. `settingsCache` does not poll external DB writes.

### 2. Auth, scopes, and secrets

- `auth.ts` resolves master key (`ROUTER_MASTER_KEY`), Relay client keys, OIDC **relying-party** JWTs, dashboard sessions (`rc_session`, external-IdP SSO only), and also local provider admin sessions (`relay_user_session` where role has `admin=1`).
- **Dashboard browser login is local `/login` only; master key is API/bootstrap/header-only and `/admin/login` returns 410. `rc_session` is external-IdP SSO; local admin uses `relay_user_session`. Do not reintroduce master-key browser login.** Concretely: `admin.all("/login")` must keep returning `410` without setting a cookie; `/admin/auth-methods` reports `{oidc, setup_required, local: {signed_in, admin, email}}`; `/admin/me` reports the local user as `principal` for a valid local admin session; `/device` sends unauthenticated visitors to `/login?return_to=<encoded device path>`. The master key stays valid for `/v1/*`, `/admin/*` headers, managed config, and bootstrap/CLI.
- **First-run admin:** while `dbm.countUsers() === 0`, `/register` is the setup flow and the first account is created with `role_id = ROLE_ADMIN_ID`, bypassing invite/waitlist/domain policy (Relay has no email verification). Do not add an invite/waitlist gate to first-run setup; once any user exists, normal registration policy applies. The dashboard and login pages must link to it and `/admin/auth-methods` must expose `setup_required`.
- Client keys: secret shown once, stored SHA-256 hash + prefix; scopes `inference` (default) / `admin`; optional `allowed_models` + `denied_models` globs (deny wins), expiry, per-key `rpm`, budgets (`daily`/`monthly`/`total`), and `config_delivery`.
- **Managed config authorization:** `/managed/settings` and `/managed/desktop-profile` require master/admin-scope/OIDC-admin or an inference key with `config_delivery: true`; plain inference keys get `403 permission_error`. `/desktop/bootstrap` accepts the bootstrap token or an admin credential only when `require_token` is true — never an inference key. Do not relax these checks.
- `/oauth/token` is shared: device-flow grants (`urn:ietf:params:oauth:grant-type:device_code`), device refresh tokens, and built-in Provider `authorization_code` / OIDC `refresh_token` grant dispatch. Preserve device-flow behavior/tests.
- Device flow: hashed codes/tokens, refresh rotation, family reuse detection, absolute family lifetime; in-process state (single instance).
- Built-in OIDC Provider:
  - PKCE `S256` mandatory, exact registered `redirect_uri` match, consent bound to session user, single-use hashed codes, ES256 JWTs (`token_use` separates ID/access tokens), configured `issuer` used for discovery, minting, and userinfo.
  - Public vs confidential clients; confidential secrets hashed and shown once; Basic or `client_secret_post`.
  - Refresh rotation; reuse revokes the family; `family_expires_at` caps lifetime.
  - Local users use Argon2id (`Bun.password`); sessions are hashed in `user_sessions`; cookie `relay_user_session` is HttpOnly/SameSite=Lax/Secure-aware.
  - Password change, disable, or delete must revoke user sessions, refresh tokens, authorization codes, and pending authorization requests. Admin password change/disable also deletes the user's password-reset tokens; user deletion cascades reset tokens, recovery codes, and 2FA challenges.
  - **Password reset (SMTP):** `/forgot-password` + `/reset-password` are the only email surface. Config comes from env (`SMTP_HOST` enables; `SMTP_PORT`, `SMTP_TLS` `starttls|tls|none`, legacy `SMTP_SECURE`, `SMTP_USER`/`SMTP_PASS`, `SMTP_FROM`, `SMTP_REPLY_TO`, `SMTP_TIMEOUT_MS`, `SMTP_REJECT_UNAUTHORIZED`) and uses the dependency-free `src/smtp.ts`. Reset tokens look like `relay-reset-…`, are stored only as `hashToken(...)`, expire after 30 minutes, and are consumed atomically (`used_at` guarded UPDATE) before the password is written. `/forgot-password` is rate-limited 5/min per IP, returns `400 invalid_email`, `503 email_not_configured` when SMTP is unset, and an otherwise **generic `202`** for unknown/disabled/existing users (never reveal account existence; no token or URL in audit/logs). A successful reset revokes sessions and OIDC refresh/codes/requests, deletes reset tokens, and **preserves 2FA**. Never log tokens, reset URLs, or SMTP passwords; SMTP failures are logged sanitized ("check SMTP configuration").
  - **TOTP 2FA:** enroll from `/account/2fa/setup` (pending secret encrypted via `encryptSecret`), verify a 6-digit code (±1 step, 30 s), then enable and show 10 recovery codes once. Store the TOTP secret encrypted at rest and recovery codes as hashes (`sha256("relay-recovery:<normalized>")`), never plaintext. Login with 2FA must not issue a session until the second factor succeeds: create a hashed `two_factor_challenges` row and a short-lived HttpOnly `relay_2fa_challenge` cookie (300 s, max 5 attempts), then accept a TOTP step only once via the monotonic `users.totp_last_used_step` update, or consume a single-use recovery code. Disable/regenerate require the account password. Admin `DELETE /admin/users/:id/2fa` resets 2FA, recovery codes, and challenges (audit `oidc.user.2fa_reset`); user views expose only `two_factor_enabled` (never secrets/codes). Password reset does not bypass or disable 2FA — a lost device with lost recovery codes needs an admin reset.
  - Registration policy (`settings` key `registration_policy`): default `invite_only`; modes `open`/`invite_only`/`waitlist`/`closed`; domain allow/block lists; default role/groups; public waitlist + auto-approve (auto-approve only when allowlist empty/matching; blocked domains always rejected). Invites bypass mode/domain restrictions by design and consume `max_uses`; duplicates are `409 email_taken`.
  - Admin safety: last active admin protected (`409 last_admin`), seeded roles protected, role slugs immutable, confidential client flag not flipped via PATCH, no hashes/passwords/secrets in API responses or audit details. No email verification and no general email delivery; password-reset email via SMTP is the only mail Relay sends, and `email_verified` stays `false`.
  - OIDC **relying party** (`OIDC_ISSUER` etc., external IdP) is separate from the built-in **OIDC Provider** (local accounts). Keep naming clear.
- Secrets: use `encryptSecret`/`decryptSecret` (AES-256-GCM when `ROUTER_ENCRYPTION_KEY` is set; plaintext fallback otherwise). Decrypt failures return `""`, never ciphertext as a credential. Warn about stored secrets via `warnAboutSecretEncryption`/`secretEncryptionStatus` using counts/names only. Never log or return secrets, passwords, invite tokens, client secrets, bootstrap tokens, password hashes, TOTP secrets, or recovery codes.
- Invites, refresh tokens, auth codes, client secrets, bootstrap tokens, password-reset tokens, recovery codes, 2FA challenge tokens, and sessions are stored hashed and plaintext is returned once. Static bootstrap keys/providers/OIDC client secrets/signing private JWK (and TOTP secrets) are encrypted at rest when encryption is configured.
- Outbound provider/OIDC fetches use `redirect: "manual"` and reject 3xx (credentials must never follow redirects). OIDC endpoints must be HTTPS (loopback HTTP only for dev/test).

### 2a. Account sync (per-user profile delivery)

- **Storage/validation:** `user_sync_profiles` (`user_id` PK, `instructions`, `connectors`, `skills`, `memories`, `auto_capture`, `revision`, `updated_at`) exists on both SQLite and PostgreSQL and is cascaded on user delete; `ensureUserSyncProfileColumns()` migrates older rows on both dialects. Enforce the limits in `src/account-sync.ts`: instructions ≤3000 chars; memories ≤100 entries × ≤500 chars, unique, ≤64 KB total; `auto_capture` boolean; connectors ≤100, same validation as managed MCP (`validateDesktopMcpServers`), duplicate/disallowed names rejected, org wins name conflicts; skills ≤50, unique `name` matching `^[a-z0-9][a-z0-9-]{0,63}$`, description ≤500, instructions ≤20k, total ≤512 KB; reject unknown keys, NUL characters, and `__proto__`/`constructor`/`prototype`. Every `saveUserSyncProfile` increments `revision`; `expectedRevision` mismatch throws `SyncProfileError("conflict", ..., 409, current)`.
- **Bidirectional API + auto memory capture:** `GET/PUT/PATCH/DELETE /account-sync/profile` and `POST /account-sync/memories` require a provider Bearer token; writes also require an **access** token with `account_sync` scope (`resolveProviderBearerUser(...).canWrite`; ID tokens are read-only). `PUT`/`PATCH` accept `expected_revision` or quoted `If-Match`; `GET` returns `ETag`/supports `If-None-Match`. Local-user inference flows (`/v1/messages`, `/v1/chat/completions`) call `captureMemoriesFromRequestBody(auth.localUserId, body)` after rate limiting when `auth.localUserId` is set (provider token or, only when `ACCOUNT_SYNC_EMAIL_MATCH=1`, an email-matched external OIDC principal), capturing explicit `remember ...`/`memory: ...` lines when `auto_capture` is true; never log memory/prompt content and never let capture break inference. Memories are composed into instructions via `composeSyncInstructions` and delivered alongside instructions (`claudeMd`/`organizationInstructions`).
- **Provider bearer auth:** `resolveProviderBearerUser` must validate the Relay OIDC Provider JWT (issuer/signature/expiry), `token_use` `access` or `id`, active local user (`sub`), and `aud` matching an **enabled** registered OIDC client; the provider must be enabled and have a signing key. ID tokens are **read-only** for account sync: `canWrite` requires `token_use === "access"` plus the `account_sync` scope. Local admin from a provider token comes **only** from the local Relay role (`view.admin`) and only for access tokens — relying-party OIDC `admin: true` policies must not elevate local accounts. Accept **only** `Authorization: Bearer` (never `x-api-key`); return null on any failure and never log the token. Do not reuse this resolution for syntax-invalid/disabled clients.
- **Ownership and audit:** `/account/sync` requires the owning local session (`relay_user_session`); `/admin/users/:id/sync` requires admin auth; marketplace/archive and `/account-sync/profile` endpoints serve only the authenticated user's own profile. Audit `oidc.account_sync.update` / `oidc.user.sync_update` record actor/email/IP only — never instructions, memories, connectors, headers/env, skills, or tokens. Deleting a user removes the profile.
- **Marketplace/archive:** `GET /account-sync/marketplace.json` returns `relay-personal` / plugin `relay-skills` with an `archive` source (`sha256`, per-plugin `installationPreference: "auto_install"`); `GET /account-sync/plugins/<sha256>.zip` serves a deterministic store-method zip (fixed DOS timestamps, sorted entries, `.claude-plugin/plugin.json` + `skills/<name>/SKILL.md`, UTF-8). Both require a valid provider bearer token; `no-store`; non-`<64 hex>.zip`/wrong hash/no skills → `404`. Keep the zip deterministic so the hash/URL is stable.
- **Delivery overlays:** `/desktop/bootstrap` accepts a valid provider bearer token even when `require_token: true` and overlays the user's profile after `buildDesktopConfig`: combined instructions + memory bullets (`composeSyncInstructions`) append to `organizationInstructions` (org existing text first, `\n\n`, combine truncated to 3000) and `claudeCodeSettings.claudeMd`; connectors append to `managedMcpServers` (org names win); skills append one `allowedPluginMarketplaces` entry (`relay-personal`, `expectedName`, `credentialKind: "inferenceCredential"`, `installationPreference: "available"`). `/managed/settings` and `/managed/desktop-profile` accept provider bearer tokens as the user's own credential (no `config_delivery` needed for it) and overlay `claudeMd`/`managedMcpServers`; with a bearer token also add `extraKnownMarketplaces["relay-personal"]` (`source: {source:"url", url:<origin>/account-sync/marketplace.json, headers:{Authorization:"Bearer <token>"}}`, `autoUpdate: true`) and `enabledPlugins["relay-skills@relay-personal"] = true`. Non-provider/OIDC-relying-party email matching overlays instructions/memories/connectors only (no marketplace), but is **opt-in** via `ACCOUNT_SYNC_EMAIL_MATCH=1` and off by default. With `require_token: false`, `/desktop/bootstrap` may be token-less for non-static profiles; static credential profiles still require the bootstrap token or an admin credential.
- **Organization policy always wins** on conflicts (instructions prefix/truncation, MCP server names, marketplace/plugin keys). Existing auth rules for `/managed/*` (`config_delivery`/admin/OIDC admin) and `/desktop/bootstrap` remain unchanged; **never break the static bootstrap token/admin path** (it returns the global profile only, no per-user overlay).
- **`bootstrap_oidc`:** optional `{clientId, scopes?}` in `desktop_bootstrap_config` (default scopes `openid profile email offline_access`). When set, `buildMinimalLocalConfig` emits `bootstrapOidc` with `issuer` = endpoint origin and omits static `bootstrapHeaders`. Public OIDC client in Identity with redirect `http://127.0.0.1/callback`; keep the static token stored for backward compatibility.

### 3. Streaming & HTTP contracts

- SSE streams must terminate cleanly: Anthropic passthrough requires `message_stop`; translated OpenAI requires `finish_reason` or `[DONE]`; OpenAI ingress requires `message_stop` or upstream error. **Clean EOF without a terminal marker is an error** (SSE `error` event, no synthetic `message_stop`/finish; log `ok=0`, increment stream-error metrics).
- Enforce `MAX_SSE_BUFFER_BYTES` residual buffer cap, `STREAM_IDLE_TIMEOUT_MS` upstream idle timeout (reset on received bytes, not client backpressure waits), pull-based backpressure, and client-abort propagation across all SSE pumps (`src/stream.ts`, `src/core.ts`, `src/routes/openai.ts`, server-tools paths).
- Logs: try-level failures are attributed per attempt; client request vs upstream attempt metrics are distinct. Budget check returns `402 billing_error`; policy/key denials `403 permission_error`; hidden/unknown model `404`.
- Request limits (`MAX_BODY_BYTES`, `MAX_MESSAGES`), rate limits (per-key RPM fallback to global), concurrency cap, retry-backoff only before stream starts, circuit breaker, key pools quarantine. Do not change error shapes clients rely on.

### 4. Claude Desktop compatibility

- Gateway/Desktop model IDs must contain `claude`/`anthropic` and **must not** contain competitor brand tokens (`glm`, `qwen`, `deepseek`, `gpt`, `gemini`, `kimi`, `minimax`, …). Generated aliases are `claude-<tier>--<8hex>`; real Claude IDs unchanged; original slugs remain routable; response echoes requested ID. `claude-*` globs continue matching.
- 3P bootstrap config response is the **flat** managed config object (not wrapped), ETag/304 + `no-store`. Local snippet uses `bootstrapEnabled`, `bootstrapUrl`, `trustBootstrapDelivery`, plus either `bootstrapHeaders` (`X-Relay-Bootstrap-Token`) or (when `bootstrap_oidc` is configured) `bootstrapOidc: {clientId, issuer, scopes}` with `issuer` = endpoint origin and no static header.
- `/managed/settings` shape is Claude Code `.mcp.json`-style keyed by server name; Desktop `/managed/desktop-profile` uses array form. Enterprise policy derivation lives in `enterprise-policy.ts`; don't duplicate.
- Gateway type `anthropic` / `commandcode` with upstream ID containing `claude` → native `/messages` passthrough; everything else translated to OpenAI chat completions.

### 5. Dashboard (`src/dashboard.html`)

- Single HTML file, vanilla JS/CSS, no bundler/imports/CDN. Keep it self-contained and style-consistent (dark monochrome, system/Geist/Space Grotesk, inline SVG icons).
- Preserve existing helpers/patterns: `api`, `withBusy`, `toast`, `confirmDialog`, `esc`, `showSecret`, existing view routing (`setView`), focus traps/aria labels/live regions.
- Escape all API/user data before inserting HTML; never put secrets into persistent state/localStorage; show one-time secrets only in ephemeral callouts.
- After edits, extract `<script>` blocks and parse with `new Function`; check element IDs/actions referenced exist. No dashboard unit test suite currently exists (backend contract tests cover APIs).

### 6. Docs

- Keep docs in sync with behavior: `README.md` (landing), `docs/reference.md` (full env/API/admin), `docs/getting-started.md`, `docs/claude-desktop-mdm.md`, `docs/oidc-provider.md` (local accounts, TOTP 2FA, SMTP password reset, account sync endpoints), `docs/account-sync.md` (per-user sync, marketplace, `bootstrapOidc`), `docs/postgres.md`, `docs/troubleshooting.md`, `docs/planned-features.md`, `docs/README.md` (index).
- Update docs for changed API shapes/error codes/env vars/defaults. Fix internal `#anchors` and relative paths; validate links.
- Do not claim unsupported behavior (e.g., no email verification, no general email delivery beyond SMTP password reset, no SQLite→PostgreSQL importer, SQLite-only backups, no live PostgreSQL CI unless added). SMTP tests use a fake in-process server — do not claim a live provider test.

## Common change recipes

- **Add an admin endpoint:** add/handle route in the right `src/routes/admin*.ts` router (mounted in `src/index.ts`), reuse `adminAuth`, return `{ok:false,error:{code,message}}` or existing error shape, audit mutations where appropriate, add route tests, add dashboard card/action if user-facing.
- **Add a DB column/table:** update SQLite schema + `ensureColumn` migration in `src/db.ts`; add matching PG column/table + `ALTER TABLE … ADD COLUMN IF NOT EXISTS` in `src/sql-dialect.ts` (or module DDL branch); use TEXT/PG-safe types; update queries/keys/store; add tests under SQLite and keep SQL portable.
- **Add a client key/access rule:** change validation + storage in `keys.ts`/`db.ts`, surface in admin API (`routes/admin.ts`) and dashboard Clients, enforce at request path (`auth.ts`/`core.ts`/`routes/v1.ts`), add denial tests.
- **Touch streaming:** update all pumps (Anthropic passthrough, OpenAI translation, OpenAI ingress, server-tools) consistently; add truncation/idle/buffer/backpressure tests (`test/stream-fixes.test.ts`, `test/stream.test.ts`).
- **Touch OIDC Provider:** update `oidc-provider-db.ts` schema/queries (including `password_reset_tokens`, `user_recovery_codes`, `two_factor_challenges`, `user_sync_profiles`, and the TOTP user columns on both dialects), `oidc-provider.ts` grants/JWTs/sessions, `oidc-provider-2fa.ts` TOTP/recovery helpers, `smtp.ts` for mail transport, `oidc-provider-pages.ts` for login/2FA/forgot/reset/account/account-sync pages, `routes/oidc-provider.ts` public/HTML handlers, `routes/admin-oidc.ts` admin API (including 2FA reset and account sync), `dashboard.html` Identity view, and `test/oidc-provider.test.ts` + `test/password-reset-2fa.test.ts` + `test/account-sync.test.ts`. Keep provider issuer/JWKS/userinfo/token consistent.
- **Touch account sync:** update validation/overlays/marketplace in `src/account-sync.ts`; keep `user_sync_profiles` DDL on both dialects and cascade on user delete; routes in `routes/oidc-provider.ts` (`/account/sync`, `/account-sync/*`) and `routes/admin-oidc.ts` (`/admin/users/:id/sync`); delivery overlays in `routes/managed.ts`; `bootstrap_oidc` in `desktop-bootstrap.ts`; dashboard Enterprise bootstrap card / Identity Users Sync action; docs in `docs/account-sync.md` + `reference.md`/`oidc-provider.md`/`claude-desktop-mdm.md`/`troubleshooting.md`; tests in `test/account-sync.test.ts` and `test/desktop-bootstrap.test.ts`. Preserve provider-bearer auth rules, org policy priority, deterministic zip/SHA, and the static bootstrap token/admin paths.
- **Touch web search:** runtime config is the `web_search_config` settings row (`getWebSearchConfig`/`saveWebSearchConfig`/`webSearchPublicInfo` in `src/server-tools.ts`), exposed at `GET`/`POST /admin/settings` (`web_search` view / `web_search_config` patch) and in the dashboard **Settings → Pricing & cache → Web search** card. Env vars (`WEB_SEARCH_*`, `SEARXNG_URL`, `BRAVE_SEARCH_API_KEY`, `TAVILY_API_KEY`) are fallback only, used when the corresponding stored field is empty; do not read `process.env` directly in provider/fetch code. Secrets (`apiKey`, `braveApiKey`, `tavilyApiKey`) are stored via `encryptSecret` and must be registered in `KNOWN_SETTINGS_SECRET_PATHS` in `src/store.ts`; API responses expose only `has*` booleans. Validate in `saveWebSearchConfig` (provider enum, `maxUses` 1–20, `cacheTtlMs` 0–86400000) and call `resetWebSearchCache()` on save.
- **PostgreSQL changes:** run `bun test --parallel=1 test/postgres-dialect.test.ts test/pg-sync-bridge.test.ts test/backup-readyz.test.ts`. Live PG is gated on `TEST_DATABASE_URL`.

## Definition of done

- [ ] Behavior implemented with minimal scope; existing contracts preserved.
- [ ] `bun run typecheck` and `bunx tsc --noEmit -p tsconfig.tests.json` pass (or updated test typecheck scope if applicable).
- [ ] `bun test --parallel=1` passes; new/updated tests cover changed behavior and denial paths.
- [ ] Dashboard script parses if `src/dashboard.html` changed; inputs labelled, errors surfaced, secrets one-time.
- [ ] No secrets logged/returned; SQL remains SQLite+PostgreSQL portable; SQLite-specific operations guarded.
- [ ] Docs updated (README/reference/guides/troubleshooting/planned-features) and links/anchors valid.
- [ ] Do not commit/push unless the user asks; if committing, follow the repository/user commit conventions.
