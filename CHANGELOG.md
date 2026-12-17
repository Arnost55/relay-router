# Changelog

All notable changes to Relay are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow the
`1.0.0` line in `package.json`.

## [Unreleased]

### Added
- Body-size limits on `/v1/*` (previously only admin, OAuth, and OIDC routes).
- Process-level `unhandledRejection` / `uncaughtException` handlers that log
  instead of letting a stray background promise kill the process.
- `PRAGMA foreign_keys = ON` for SQLite (forward-looking; the schema declares no
  foreign keys yet).
- Lint (Biome), dashboard script syntax check, unit tests for previously
  uncovered modules, and coverage reporting in CI.

### Changed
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

### Removed
- Dead exports: `estimateOutputTokens`, `dbDialect`, `encryptionAvailable`,
  `isEncryptedSecretString`.
