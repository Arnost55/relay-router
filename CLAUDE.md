# CLAUDE.md — Relay

**Canonical agent guide: [AGENTS.md](./AGENTS.md). Read it before making changes.**

Quick reminders for Claude Code:

- Relay is Bun + TypeScript + Hono, one runtime dependency (`hono`), SQLite by default, optional PostgreSQL via `DATABASE_URL`. Dashboard is one vanilla-JS file (`src/dashboard.html`), no build step.
- Always run tests with `bun test --parallel=1` (suites share one test DB). Typecheck with `bun run typecheck`; scoped test/script typecheck with `bunx tsc --noEmit -p tsconfig.tests.json`.
- Keep all DB access synchronous via `src/db.ts` (`db.query(...).get/all/run`, `db.run`, `db.exec`, `db.transaction`). Write portable SQLite/PostgreSQL SQL (`?` placeholders, `ON CONFLICT`, `RETURNING`; no SQLite-only `INSERT OR REPLACE`, `PRAGMA`, `AUTOINCREMENT`, scalar `MAX(0,…)`). New tables need both dialect schemas.
- Do not weaken auth: `/managed/*` requires admin or a key with `config_delivery: true`; `/desktop/bootstrap` requires bootstrap token or admin (when `require_token`); OIDC Provider requires PKCE S256/exact redirect URIs/token-use separation; never log/return secrets; password change/disable must revoke grants.
- Dashboard browser login is **local `/login` only** (`relay_user_session`, admin role) or external-IdP SSO (`rc_session`). The master key is API/bootstrap/header-only: `/admin/login` returns `410`, no master-key dashboard cookie exists, and `/device` sends unauthenticated users to `/login`. On an empty install, `/register` is first-run setup: the first account becomes the administrator with no invite, waitlist, domain, or email-verification step (`/admin/auth-methods` returns `setup_required`). Do not reintroduce master-key browser login or gate first-run setup behind invite/waitlist policy.
- Password reset & 2FA invariants: reset tokens are hashed, single-use, 30-minute, and the `/forgot-password` response is generic (no account enumeration); a reset revokes sessions/OIDC grants but **keeps 2FA enabled**. TOTP secrets and recovery codes are encrypted/hashed, codes are replay-protected, the login challenge cookie/table is 300 s with 5 attempts, and admin `DELETE /admin/users/:id/2fa` is the recovery path for a lost device. SMTP is env-only (`SMTP_*`); never log tokens, reset URLs, or SMTP passwords. There is no email verification or general email delivery.
- Account sync (`src/account-sync.ts`): keep provider-Bearer validation strict (issuer/signature/expiry, `token_use` `access`/`id`, active local user, `aud` = enabled OIDC client; only `Authorization: Bearer`, never `x-api-key`), enforce profile limits (instructions ≤3000, connectors ≤100 managed-MCP validation, skills ≤50/512 KB, name regex, no prototype keys), keep org policy winning conflicts, keep audit events content-free, keep the marketplace zip deterministic/SHA-addressed, emit `bootstrapOidc` (not static headers) when `bootstrap_oidc` is set, and do not break the static bootstrap-token/admin paths or existing `/managed/*` auth rules.
- Streaming contract: upstream must send `message_stop` or `finish_reason`/`[DONE]`; clean EOF without a terminator is an error, not success. Enforce buffer cap/idle timeout/backpressure. Outbound provider/OIDC fetches reject redirects.
- Claude Desktop model IDs must contain `claude`/`anthropic` and no competitor brand tokens; use generated `claude-<tier>--<hash>` aliases.
- Docs live in `README.md`, `docs/`; update them for API/env/default changes and validate links.
- Do not commit or push unless asked.

Detailed repo map, invariants, change recipes, and the definition of done: [AGENTS.md](./AGENTS.md).
