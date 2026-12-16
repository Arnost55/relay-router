# GitHub Copilot instructions — Relay

Read [AGENTS.md](../AGENTS.md) first. Key rules:

- **Stack:** Bun + TypeScript + Hono, one runtime dependency; dashboard is a single vanilla JS file (`src/dashboard.html`) with no build step.
- **Tests:** always `bun test --parallel=1`; typecheck `bun run typecheck` and `bunx tsc --noEmit -p tsconfig.tests.json`.
- **Database:** all access is synchronous through `src/db.ts`. Support both SQLite (default) and PostgreSQL (`DATABASE_URL`): use `?` placeholders, `ON CONFLICT`, `RETURNING`, portable SQL; avoid SQLite-only `PRAGMA`/`AUTOINCREMENT`/`INSERT OR REPLACE`/scalar `MAX(0,…)`; add both dialect schemas for new tables; keep `db.transaction` callbacks sync.
- **Auth:** never weaken managed-config authorization (`config_delivery`/admin for `/managed/*`, bootstrap token/admin for `/desktop/bootstrap`); OIDC Provider requires PKCE S256, exact redirect URIs, single-use codes, token-use separation, refresh rotation, and grant revocation on password change/disable/delete; never log or return secrets.
- **Dashboard login:** local Relay account at `/login` only (`relay_user_session`, admin role) or external-IdP SSO (`rc_session`). The master key is API/bootstrap/header-only — `/admin/login` returns `410` and must never create a browser session; do not reintroduce master-key browser login. On an empty install, `/register` is first-run setup and creates the first administrator with no invite, waitlist, domain, or email-verification requirements.
- **Password reset & 2FA:** reset tokens are hashed, single-use, 30-minute; `/forgot-password` returns a generic `202` (no account enumeration) and `503 email_not_configured` without `SMTP_*`; a reset revokes sessions/OIDC grants but keeps 2FA. TOTP secrets are encrypted at rest, recovery codes hashed/single-use, codes replay-protected, the login challenge is 300 s/5 attempts, and only admins can reset a lost device (`DELETE /admin/users/:id/2fa`). Never log reset links/tokens or SMTP credentials. There is no email verification or general email delivery.
- **Streaming:** every SSE stream must end with `message_stop` or `finish_reason`/`[DONE]`; clean EOF without a terminator is an error; enforce buffer cap, idle timeout, and backpressure; outbound provider/OIDC fetches reject redirects.
- **Claude Desktop:** gateway model IDs must contain `claude`/`anthropic` with no competitor brand tokens; generated aliases are `claude-<tier>--<hash>`.
- **Docs:** update `README.md` and relevant `docs/*.md` for behavior/env/API changes and validate links. Full guide: [AGENTS.md](../AGENTS.md).
