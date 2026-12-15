# CLAUDE.md — Relay

**Canonical agent guide: [AGENTS.md](./AGENTS.md). Read it before making changes.**

Quick reminders for Claude Code:

- Relay is Bun + TypeScript + Hono, one runtime dependency (`hono`), SQLite by default, optional PostgreSQL via `DATABASE_URL`. Dashboard is one vanilla-JS file (`src/dashboard.html`), no build step.
- Always run tests with `bun test --parallel=1` (suites share one test DB). Typecheck with `bun run typecheck`; scoped test/script typecheck with `bunx tsc --noEmit -p tsconfig.tests.json`.
- Keep all DB access synchronous via `src/db.ts` (`db.query(...).get/all/run`, `db.run`, `db.exec`, `db.transaction`). Write portable SQLite/PostgreSQL SQL (`?` placeholders, `ON CONFLICT`, `RETURNING`; no SQLite-only `INSERT OR REPLACE`, `PRAGMA`, `AUTOINCREMENT`, scalar `MAX(0,…)`). New tables need both dialect schemas.
- Do not weaken auth: `/managed/*` requires admin or a key with `config_delivery: true`; `/desktop/bootstrap` requires bootstrap token or admin (when `require_token`); OIDC Provider requires PKCE S256/exact redirect URIs/token-use separation; never log/return secrets; password change/disable must revoke grants.
- Streaming contract: upstream must send `message_stop` or `finish_reason`/`[DONE]`; clean EOF without a terminator is an error, not success. Enforce buffer cap/idle timeout/backpressure. Outbound provider/OIDC fetches reject redirects.
- Claude Desktop model IDs must contain `claude`/`anthropic` and no competitor brand tokens; use generated `claude-<tier>--<hash>` aliases.
- Docs live in `README.md`, `docs/`; update them for API/env/default changes and validate links.
- Do not commit or push unless asked.

Detailed repo map, invariants, change recipes, and the definition of done: [AGENTS.md](./AGENTS.md).
