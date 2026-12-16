# Relay documentation

Start with the [project README](../README.md) for the overview and quick start.
The guides below go deeper.

| Document | What it covers |
| --- | --- |
| [README.md](../README.md) | Product overview, architecture, highlights, quick start, dashboard login (local `/login` account), security notes, and docs index. |
| [reference.md](./reference.md) | Full environment/API reference (including `SMTP_*`), admin authentication (master key vs `relay_user_session` vs `rc_session`), admin endpoints, Claude Desktop details, Docker, backups, OIDC Provider internals (TOTP 2FA, password reset), notes, tests. |
| [getting-started.md](./getting-started.md) | First run end to end: install → first administrator via `/register` setup → dashboard sign-in at `/login` → provider → catalog → model exposure → client key → delivery choice → first request → access explainer. |
| [claude-desktop-mdm.md](./claude-desktop-mdm.md) | Claude Desktop 3P managed deployment: credential kinds (static, helper script, OIDC, interactive), MDM profile keys, central Desktop bootstrap server, enterprise policy delivery, Test connection, rollout checklist. |
| [oidc-provider.md](./oidc-provider.md) | Built-in OIDC Provider and local accounts: discovery/JWKS, authorize/consent/token/userinfo, ES256 signing keys, local users/roles/groups, registration policy, invites, waitlist, TOTP 2FA + recovery codes, SMTP password reset, per-user account sync endpoints, admin API, OIDC clients, setup walkthrough, security notes. |
| [account-sync.md](./account-sync.md) | Relay Account Sync — Relay's own per-user sync for local accounts: profile data model/limits (`user_sync_profiles` instructions/memories/auto-capture/connectors/skills/revision), `/account/sync` UI/API, Relay-native `/account-sync/profile` read/write API (`account_sync` scope, conflict handling), automatic memory capture, `relay-personal` marketplace and deterministic zip archive, Claude Desktop `bootstrapOidc` setup, Claude Code delivery/auth, admin API, security, limitations, troubleshooting. |
| [postgres.md](./postgres.md) | Optional PostgreSQL datastore: `DATABASE_URL`, `docker-compose.postgres.yml`, the synchronous worker bridge, limited backups (`pg_dump`), readiness, operational caveats, gated integration test, troubleshooting. |
| [troubleshooting.md](./troubleshooting.md) | Symptom → cause → fix matrix: 401/403/404/402, dashboard login (`/admin/login` 410, first admin, non-admin account, cookie/redirect loops), empty `/v1/models`, Claude Desktop config warnings, bootstrap 401, stream truncation/timeout, `/readyz` 503, backup restore, redirect errors, OAuth rate limits, PostgreSQL connection/backup issues, OIDC Provider errors, account sync/marketplace/bootstrap OIDC, password-reset email, and 2FA. |
| [planned-features.md](./planned-features.md) | Research-backed roadmap with implementation status (Done / Planned / Not planned) and explicit non-goals. |
| [AGENTS.md](../AGENTS.md) · [llms.txt](../llms.txt) | AI/agent guide: repo map, invariants, verification commands, pitfalls; LLM-friendly documentation index. |

## Suggested reading order

- **First install:** [getting-started.md](./getting-started.md) → then
  [Reference → Environment](./reference.md#environment) for tuning.
- **Rolling out to Claude Desktop:** [claude-desktop-mdm.md](./claude-desktop-mdm.md)
  → [troubleshooting.md](./troubleshooting.md) if a device misbehaves.
- **Running PostgreSQL:** [postgres.md](./postgres.md) →
  [Reference → Backups and readiness](./reference.md#backups-and-readiness).
- **Signing in to the dashboard:** local Relay admin at `/login` (or external-IdP
  SSO) → [Reference → Admin authentication](./reference.md#admin-authentication)
  → [troubleshooting → Dashboard login](./troubleshooting.md#dashboard-login).
  The master key is API/bootstrap-only and is not a browser login.
- **Signing users in with local accounts / built-in IdP:** [oidc-provider.md](./oidc-provider.md)
  → [Reference → Built-in OIDC Provider](./reference.md#built-in-oidc-provider).
- **Per-user sync (instructions, memories, connectors, skills):** [account-sync.md](./account-sync.md)
  → [Reference → Account sync](./reference.md#account-sync-per-user-profile-delivery)
  and [Claude Desktop bootstrapOidc](./claude-desktop-mdm.md#per-user-sign-in-and-account-sync-bootstrapoidc).
- **Auditing capabilities:** [planned-features.md](./planned-features.md).
- **Working with an AI coding agent:** [AGENTS.md](../AGENTS.md) (rules and
  invariants), [CLAUDE.md](../CLAUDE.md), and [llms.txt](../llms.txt)
  (machine-friendly docs index).

## Key concepts

- **Gateway credential vs. config delivery.** Client keys authenticate
  inference (`/v1/*`). Reading managed configuration (`/managed/settings`,
  `/managed/desktop-profile`) additionally requires `config_delivery` on the
  key (admin UI: *Allow managed config delivery*), or an admin-scope/OIDC
  admin/master credential. `/desktop/bootstrap` accepts the bootstrap token or
  an admin credential only when `require_token` is true.
- **Exposure vs. authorization.** Claude Desktop model exposure only controls
  which IDs are *listed* (`claude-<tier>--<short-hash>` aliases). Access is
  enforced by key `allowed_models`/`denied_models` and OIDC policies — never by
  hiding models in the Catalog.
- **Model request map.** Admin-defined `alias → catalog/upstream target`
  mappings (`/admin/model-map`); exact catalog IDs win over a map entry, and
  mapped targets still respect hidden flags and key/policy allow/deny.
- **Durable budgets, spend, and backups.** See the README sections
  [Operations](../README.md#operations) and
  [Security notes](../README.md#security-notes), plus the
  [reference](./reference.md) for spend accounting, online backups, and
  readiness checks.
- **Local accounts have real credential recovery.** Local users can enable TOTP
  2FA with one-time recovery codes, and `/forgot-password` sends a hashed,
  single-use, 30-minute reset link over SMTP when `SMTP_HOST` is configured
  (otherwise the endpoint returns `503 email_not_configured`). A password reset
  revokes sessions and OIDC grants but does **not** disable 2FA; a lost device
  with lost recovery codes needs an admin 2FA reset. Relay still performs no
  email verification and sends no other mail. See
  [oidc-provider.md](./oidc-provider.md).
- **Relay Account Sync is hosted by Relay.** Relay is the source of truth for
  each local user's instructions (≤3000 chars), memories (≤100), MCP connectors
  (≤100), and skills (≤50) in `user_sync_profiles`. Clients can read **and
  write** the profile through the Relay-native `/account-sync/profile` API
  (`account_sync` scope + revision conflict handling), and explicit
  `remember ...` / `memory: ...` lines in inference prompts are captured
  automatically when `auto_capture` is enabled. Relay serves the profile through
  Claude Desktop (`bootstrapOidc` + the bootstrap server) and Claude Code (the
  user's Relay provider Bearer token on `/managed/settings`), with skills
  through the Relay-hosted `relay-personal` plugin marketplace (`relay-skills`
  archive). No external sync service is involved; organization policy always
  wins conflicts. See [account-sync.md](./account-sync.md).
- **Datastore and identity are pluggable.** SQLite is the default; set
  `DATABASE_URL` to run on PostgreSQL ([postgres.md](./postgres.md)). The
  built-in OIDC Provider ([oidc-provider.md](./oidc-provider.md)) manages local
  accounts as an IdP for OIDC clients and is separate from the external-IdP
  OIDC relying-party feature (`OIDC_ISSUER` / **Settings → Enterprise SSO**).
