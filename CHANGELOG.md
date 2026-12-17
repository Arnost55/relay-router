# Changelog

All notable changes to Relay are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow the
`1.0.0` line in `package.json`.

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
