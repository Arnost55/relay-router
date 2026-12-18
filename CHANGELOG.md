# Changelog

All notable changes to Relay are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow the
`1.0.0` line in `package.json`.

## [0.3.0] - 2026-12-18

### Added
- **Experimental chat-based account sync toggle (`chat_sync_enabled`):** Added a **Settings → Experimental** tab in the dashboard and `chat_sync_enabled` in `/admin/settings` (default `false`) to opt in to chat-based memory capture, passive `CLAUDE.md`/`MEMORY.md` tool-action capture, and the `relay-memory` (`/mcp/memory`) MCP server.

### Fixed
- **Chat-based account sync end-to-end:**
  - Propagated `local_user_id` from device-flow grants into `api_keys` / `resolveApiKey()` so device-flow clients trigger chat capture and can read/write `/mcp/memory`.
  - Added `account_sync` to `DEFAULT_BOOTSTRAP_OIDC_SCOPES` (and dashboard defaults) so `bootstrap_oidc` tokens have write access on `/mcp/memory`.
  - Supported provider JWTs sent via `x-api-key` on `/v1/*` (while keeping `/account-sync/*`, `/desktop/bootstrap`, and `/managed/*` strictly `Authorization: Bearer`-only and preserving `account_sync` write-scope checks on `/mcp/memory`).
  - Prevented `captureToolActionsFromRequestBody` from replaying `mcp__relay-memory__*` calls (avoiding double-application and resurrection of deleted memories), and allowed conversational prefixes before `remember that ...`, `remember: ...`, and `memory: ...`.
- **Command Code `user_…` API keys:** Removed the `user_…` prefix warning/exclusion in `seedDefaultProvider()` so Command Code dashboard/CLI keys (`user_…`) seed and work without warnings.

## [0.2.4] - 2026-12-18

### Added
- **Desktop website & network access policy (`coworkEgressAllowedHosts`):** Added `coworkEgressAllowedHosts` to `DESKTOP_MANAGED_PROFILE_KEYS` and `DESKTOP_STRING_ARRAY_KEYS` (`src/enterprise-policy.ts`, `scripts/apply-desktop-config.mjs`), and added a **Website & network access** (`Chat & Cowork`) control in the Dashboard (**Enterprise → Claude settings**) supporting **Default (not set)**, **Allow all websites (`*`)**, **Disable all websites**, and **Only allow certain websites** (resolving *"Your organization's network settings block this website"*).

## [0.2.3] - 2026-12-18

### Added
- **Remote `/mcp/memory` MCP server:** Added a Streamable HTTP MCP server at `POST /mcp/memory` (`MEMORY_TOOLS`: `memory_add`, `memory_delete`, `memory_list`, `instructions_set`, etc.) authenticated with provider Bearer tokens and `account_sync` write-scope enforcement.
- **Passive tool-action memory capture:** Added passive memory capture for `/v1/messages` deferred to non-error `tool_result` blocks, scanning consecutive user turns after the last assistant `tool_use` with a fast-path check before DB lookup.
- **Graceful shutdown SSE termination:** Added `src/shutdown-stream.ts` (`closeShutdownStreams()`) to emit a terminal `overloaded_error` SSE frame and close active streams cleanly during shutdown, plus cached writable DB probing in `/health` and `/readyz`.
- **Web-search MCP rate limiting & non-RPC support:** Added SHA-256 URL-token rate limiting (`WEB_SEARCH_MCP_RPM`, default 120 RPM) and custom `{ q }` non-RPC handling on `/mcp/web-search`.

### Changed
- **Native web-search connector & enterprise policy:** Migrated Desktop managed web search from the legacy `relay-web-search` HTTP MCP entry to the native built-in `websearch` connector (`Web search`) for Desktop while deriving the HTTP MCP entry for Claude Code `/managed/settings` (`migrateWebSearchEnterpriseConnector` on startup).
- **PostgreSQL sync bridge & auth/device-flow hardening:** Added query/reconnect timeouts and recovery handling in `PgSyncBridge` and `pg-worker`, `revokeDeviceFlowFamiliesForUser`, active local-user checks, periodic cleanup (`CLEANUP_INTERVAL_MS`), `getProviderConfig` memoization, and stricter `/desktop/bootstrap` authorization (`static` credential profiles require a bootstrap token or admin credential).
- **Docs, Docker & UI:** Updated Docker/compose configs, credential helpers, dashboard UI, and docs (`claude-desktop-mdm.md`, `postgres.md`, `reference.md`, `troubleshooting.md`, `planned-features.md`).
- **Package versions:** Bumped `@arnost55/relay-router` and `relay-apply-desktop-config` to `0.2.3`.

### Fixed
- Cancelled `countTokens` response bodies on 3xx redirects or error responses to prevent leaked connections.

## [0.2.1] - 2026-12-17

### Changed
- The Relay-hosted `relay-web-search` MCP server now embeds an auto-generated instance token in its managed URL (`/mcp/web-search/<token>`). The token is stored encrypted with the web-search config and migrated into existing enterprise policy entries on startup; no manual `Authorization` header or API key is required. Direct callers can still authenticate `/mcp/web-search` with any active Relay credential.
- Dashboard and docs now describe automatic MCP authentication instead of manual header setup.

### Fixed
- Claude Desktop failing to connect to `relay-web-search` with HTTP 401 and an OAuth probe because static managed-MCP headers were not sent. The URL token authenticates requests without headers.

## [0.2.0] - 2026-12-17

### Added
- **Web search MCP server:** `POST /mcp/web-search` (Streamable HTTP MCP, stateless) exposes a `web_search` tool backed by the configured search provider, with `allowed_domains`/`blocked_domains` filtering, any active Relay credential auth, per-credential rate limiting, and engagement with existing search caching/limits. Dashboard Web search adds an **Expose as enterprise MCP server** toggle that upserts/removes a managed `relay-web-search` entry in enterprise policy (preserving headers/tool settings), with sync warnings for HTTPS URLs, missing bootstrap config, and missing Authorization headers.
- **Desktop bootstrap polling in setup bundles:** `POST /admin/desktop-config` auto-embeds `bootstrapEnabled`, `bootstrapUrl`, `bootstrapHeaders`/`bootstrapOidc`, and `trustBootstrapDelivery` when a Desktop bootstrap config is saved, and accepts explicit bootstrap polling fields (`bootstrap_*`, `trust_bootstrap_delivery`, `config_recheck_interval_minutes`, `relaunch_enforcement_hours`). The standalone applier validates/merges these keys and both key lists stay in sync.
- Device-flow state (pending authorizations, refresh tokens/families, reuse records, issued-key tracking) is persisted in SQLite/PostgreSQL (`device_flow_*` tables), so sessions survive restarts and instances; rotation/reuse/expiry semantics are unchanged.
- Dashboard settings only reveal relevant fields: Web search provider-specific fields, Claude exposure sub-fields when enabled, and waitlist auto-approve when public waitlist is enabled.
- Body-size limits on `/v1/*` (previously only admin, OAuth, and OIDC routes).
- Process-level `unhandledRejection` / `uncaughtException` handlers that log
  instead of letting a stray background promise kill the process.
- `PRAGMA foreign_keys = ON` for SQLite (forward-looking; the schema declares no
  foreign keys yet).
- Lint (Biome), dashboard script syntax check, unit tests for previously
  uncovered modules, and coverage reporting in CI.

### Changed
- Docs cover Desktop bootstrap polling (`configRecheckIntervalMinutes` default 10), HTTPS/loopback URL requirements for bootstrap responses and managed MCP client URLs, and Authorization header requirements for `relay-web-search`.
- Provider create/update now rejects an unknown `type` with `400` instead of
  casting an arbitrary string.
- Request-class routing only accepts the known classes
  (`auxiliary`, `compaction`, `subagent`, `main`).
- `POST /v1/messages/count_tokens` returns `400 invalid_request_error` for
  malformed JSON instead of a silent `200 {input_tokens: 0}`.

### Fixed
- 500 responses no longer echo the raw internal error message to clients
  (details stay in server logs; the request id is returned for correlation).
- `/metrics` token check and master/key comparisons use one shared
  constant-time comparison helper.
- npm release workflow now publishes the standalone `relay-apply-desktop-config`
  package alongside `@arnost55/relay-router` on every `v*` tag, stamps the
  applier version from the checked-out tag (including `workflow_dispatch` with
  a tag ref), and skips packages whose version is already on npm so re-running
  a release stays green.
- `bun run release <version|patch|minor|major>` bumps `package.json` and
  `scripts/package.json` together; CI runs `bun run check:versions` and fails
  if the two package versions drift apart.
- Bumped both published packages to `0.2.0`.

### Removed
- Dead exports: `estimateOutputTokens`, `dbDialect`, `encryptionAvailable`,
  `isEncryptedSecretString`.
