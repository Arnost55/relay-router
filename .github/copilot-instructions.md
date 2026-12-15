# GitHub Copilot instructions — Relay

Read [AGENTS.md](../AGENTS.md) first. Key rules:

- **Stack:** Bun + TypeScript + Hono, one runtime dependency; dashboard is a single vanilla JS file (`src/dashboard.html`) with no build step.
- **Tests:** always `bun test --parallel=1`; typecheck `bun run typecheck` and `bunx tsc --noEmit -p tsconfig.tests.json`.
- **Database:** all access is synchronous through `src/db.ts`. Support both SQLite (default) and PostgreSQL (`DATABASE_URL`): use `?` placeholders, `ON CONFLICT`, `RETURNING`, portable SQL; avoid SQLite-only `PRAGMA`/`AUTOINCREMENT`/`INSERT OR REPLACE`/scalar `MAX(0,…)`; add both dialect schemas for new tables; keep `db.transaction` callbacks sync.
- **Auth:** never weaken managed-config authorization (`config_delivery`/admin for `/managed/*`, bootstrap token/admin for `/desktop/bootstrap`); OIDC Provider requires PKCE S256, exact redirect URIs, single-use codes, token-use separation, refresh rotation, and grant revocation on password change/disable/delete; never log or return secrets.
- **Streaming:** every SSE stream must end with `message_stop` or `finish_reason`/`[DONE]`; clean EOF without a terminator is an error; enforce buffer cap, idle timeout, and backpressure; outbound provider/OIDC fetches reject redirects.
- **Claude Desktop:** gateway model IDs must contain `claude`/`anthropic` with no competitor brand tokens; generated aliases are `claude-<tier>--<hash>`.
- **Docs:** update `README.md` and relevant `docs/*.md` for behavior/env/API changes and validate links. Full guide: [AGENTS.md](../AGENTS.md).
