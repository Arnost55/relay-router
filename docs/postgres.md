# PostgreSQL datastore

Relay uses SQLite by default (`DATA_DIR/router.db`). Setting `DATABASE_URL`
switches the datastore to PostgreSQL without changing any call sites: the same
synchronous data-access code runs against a PostgreSQL schema that Relay
creates and migrates automatically on startup.

This guide covers configuration, Docker Compose, how the synchronous bridge
works, operational differences (backups, readiness, maintenance), testing, and
troubleshooting. For the full environment reference see
[reference.md → Environment](./reference.md#environment).

## Quick start

```bash
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)   # recommended: encrypt stored secrets
export DATABASE_URL='postgres://relay:relay@localhost:5432/relay'

bun run src/index.ts
```

- **No new dependency.** PostgreSQL is reached through Bun's built-in SQL
  client (`Bun.SQL`), so `package.json` stays at `hono` + `bun:sqlite`.
- **Schema is automatic.** On startup Relay applies the PostgreSQL schema
  (`CREATE TABLE IF NOT EXISTS`), idempotent column migrations
  (`ALTER TABLE … ADD COLUMN IF NOT EXISTS`), and indexes. The built-in OIDC
  Provider tables are created the same way.
- **Leave `DATABASE_URL` unset** to keep the default SQLite file at
  `DATA_DIR/router.db`; all SQLite behavior is unchanged.
- Standard `postgres://user:pass@host:5432/db` URLs are accepted, including
  libpq-style parameters such as `?sslmode=require`. URL-encode special
  characters in the password.

Startup prints the active datastore with the password redacted
(`PostgreSQL (postgres://relay:***@host:5432/relay)`).

## Docker Compose

[`docker-compose.postgres.yml`](../docker-compose.postgres.yml) runs PostgreSQL
16 (Alpine) plus a hardened Relay container:

```bash
export ROUTER_MASTER_KEY=$(openssl rand -hex 24)
export ROUTER_ENCRYPTION_KEY=$(openssl rand -hex 32)
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
docker compose -f docker-compose.postgres.yml up --build
```

What the compose file does:

- Starts a `postgres` service with `POSTGRES_USER` / `POSTGRES_PASSWORD` /
  `POSTGRES_DB` (defaults `relay` / **required** / `relay`), a persisted named
  volume (`relay-pgdata`), `no-new-privileges`, JSON-file log rotation, and a
  `pg_isready` health check. Relay waits for `service_healthy`.
- Sets `DATABASE_URL` from `POSTGRES_USER` / `POSTGRES_PASSWORD` /
  `POSTGRES_DB` (`postgres://relay:<password>@postgres:5432/relay`),
  `ROUTER_MASTER_KEY` (required — compose fails fast if unset), and the usual
  Relay tuning variables including `PG_BRIDGE_TIMEOUT_MS`.
- Keeps the relay container hardened: read-only root filesystem, `cap_drop:
  ALL`, `no-new-privileges`, and tmpfs `/tmp` plus `/data`. In PostgreSQL mode
  `/data` holds no database; it exists only because startup still resolves and
  creates `DATA_DIR`.
- Health-checks `GET /readyz` (which probes a PostgreSQL transaction, not just
  the process).

To use an external or managed PostgreSQL instead, omit the `postgres` service
(or run Relay directly) and point `DATABASE_URL` at your server; use
`?sslmode=require` when TLS is required.

## How it works

All existing code is written against the synchronous `bun:sqlite` API
(`query(...).get/all/run`, `run`, `exec`, `transaction`, `close`). `Bun.SQL` is
asynchronous, so when `DATABASE_URL` is set Relay starts a Worker thread that
owns a single `Bun.SQL` connection and exposes it through a synchronous bridge
(`src/pg-sync-bridge.ts`, `src/pg-worker.ts`) over a `SharedArrayBuffer`:

- The main thread posts one request (SQL + params) at a time and blocks with
  `Atomics.wait` until the worker writes the response back. Queries remain
  synchronous like SQLite, so no call site (store, keys, routes, backups,
  OIDC provider) had to be rewritten.
- The worker uses `max: 1` (one connection per process) so explicit
  `BEGIN` / `COMMIT` / `ROLLBACK` sequences issued through the facade always
  run on the same PostgreSQL session. `transaction()` in `src/db.ts` issues
  those statements through the bridge.
- SQL stays SQLite-flavoured in the codebase and is translated per statement
  (`src/sql-dialect.ts`):
  - `?` placeholders become `$1, $2, …` (quoted strings, quoted identifiers,
    and comments are skipped; a placeholder/parameter count mismatch throws).
  - Scalar `MAX(0, x)` becomes `GREATEST(0, x)`; aggregate `MAX(...)` is left
    untouched.
  - `INSERT INTO logs …` / `INSERT INTO audit_events …` on the `run` path gets
    `RETURNING id` when it has none, so the facade can return
    `lastInsertRowid` (`Bun.SQL` reports `null` for PostgreSQL inserts). Other
    tables rely on their own `RETURNING` clauses or report `0`.
  - `PRAGMA …;` statements are stripped in PostgreSQL mode; SQLite PRAGMAs and
    WAL maintenance are skipped entirely.
- Result normalization: safe-range PostgreSQL `int8`/`numeric` values arrive
  from the worker as numbers, larger values as decimal strings, and
  `changes`/`lastInsertRowid` match the SQLite facade shape.
- Schema mapping: `INTEGER` columns (ints, 0/1 flags) stay `INTEGER`, `REAL`
  money/cost columns become `DOUBLE PRECISION`, `AUTOINCREMENT` ids become
  `BIGSERIAL PRIMARY KEY`, and composite primary keys are unchanged. The OIDC
  Provider has its own portable PostgreSQL DDL in `src/oidc-provider-db.ts`.

Startup fails fast if the worker cannot connect or become ready within 30
seconds; the error is surfaced from the connection attempt (for example a bad
password, wrong host, or refused connection).

## Operational differences

### Backups: SQLite-only

The built-in online backup feature uses SQLite `VACUUM INTO` and is not
available in PostgreSQL mode:

- `GET /admin/backups` returns an empty list (`backups: []`).
- `POST /admin/backups` (and `bun run scripts/backup.ts`) returns an error
  explaining that online SQLite backups are unavailable and to use `pg_dump`
  or your database service's managed backup/PITR. Over the admin API this is a
  `501` with:
  `online SQLite backups are not available in PostgreSQL mode; use pg_dump or your database service's managed backup/PITR`.
- `DELETE /admin/backups/:name` returns `404` because no snapshots exist.

Use standard PostgreSQL tooling instead:

```bash
# custom-format dump (recommended)
pg_dump -Fc "$DATABASE_URL" -f relay-$(date +%Y%m%d).dump

# restore into a fresh/empty database (stop Relay or drain writers first)
pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" relay-20250101.dump

# or plain SQL
pg_dump "$DATABASE_URL" > relay.sql
psql "$DATABASE_URL" -f relay.sql
```

Schedule backups with cron or use your provider's managed backups and
point-in-time recovery (PITR). `BACKUP_RETENTION_COUNT` is not used in
PostgreSQL mode.

### Readiness

`GET /readyz` runs `SELECT 1` and then a non-destructive write probe:
`BEGIN` followed by `ROLLBACK`. It returns `200` with
`checks: {database: "ok", writable: "ok"}` when both succeed, or `503` with
`checks` and the PostgreSQL error message. There is no `DATA_DIR` write check
in PostgreSQL mode (the database is the datastore; local files are not).

### Maintenance and shutdown

Periodic maintenance still prunes logs and stale rate-limit buckets, but the
SQLite-only `PRAGMA wal_checkpoint(...)` and `PRAGMA optimize` calls are
skipped. Graceful shutdown drains requests, closes log streams, closes the
bridge/worker connection, and exits within the same 10 s cap; there is no WAL
checkpoint on exit.

### In-process state and multiple instances

PostgreSQL is a shared database, so persistent rows (providers, keys, logs,
spend ledger, accounts, OIDC provider state, device-flow state, sessions) are
visible to every Relay process pointed at the same database. Each Relay process
still has its own single connection and its own in-process state, including:

- model catalog cache (60 s), settings/pricing caches, the 30 s client-key
  resolver cache (invalidated locally on key mutations), and the 5 s spend
  cache;
- response cache, circuit-breaker state, provider key cooldowns, concurrency
  slots;
- built-in OIDC Provider signing-key cache, and per-process OIDC
  login/register/waitlist rate-limit buckets;
- OIDC provider configuration and registration policy are stored in the
  shared `settings` table, so they are read by every process.

`REDIS_URL` / `VALKEY_URL` can share the model catalog and per-key rate-limit
counters across instances, as with SQLite. Everything else in the list above
remains per-instance: for example, revoking a client key takes effect locally
immediately but other processes may still accept the cached key for up to
30 s, and budgets/spend are written to the shared ledger but cached locally for
a few seconds. Run one process per database when strict single-writer
semantics matter, or size connection limits at the PostgreSQL server
accordingly (one connection per Relay process, plus the worker connection is
that one connection).

### Data migration

Relay creates an empty PostgreSQL schema automatically. There is no built-in
SQLite → PostgreSQL data import helper; existing SQLite data is not copied
when you set `DATABASE_URL`. Export/import manually if you need to migrate
existing providers, keys, logs, or OIDC accounts.

### Performance notes

Because the bridge keeps one connection per process and blocks the main thread
while a query runs, database work within a process is serialized. This matches
SQLite's synchronous behavior and is fine for typical gateway workloads, but
it is not a high-throughput connection pool. Keep long-running reporting
queries off the hot path if you push heavy traffic; the `PG_BRIDGE_TIMEOUT_MS`
(default 120000 ms) bounds each statement, and exceeding it terminates the
bridge (restart the process after investigating the query/lock).

## Configuration summary

| Variable | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | — (SQLite) | Standard `postgres://` URL. Unset selects `DATA_DIR/router.db`. |
| `DATA_DIR` | `./data` | Required directory; holds no database in PostgreSQL mode, but startup still creates it. |
| `PG_BRIDGE_TIMEOUT_MS` | `30000` | Per-statement bridge timeout in milliseconds. On timeout the worker is terminated and the bridge attempts one quick reconnect. |
| `TEST_DATABASE_URL` | — | Test-only: enables the optional PostgreSQL integration test. |

## Testing

The default suite exercises the bridge mechanics (worker, `SharedArrayBuffer`,
`Bun.SQL`, result normalization, transaction streams, SQL error recovery,
BigInt normalization, close semantics) against `Bun.SQL`'s in-memory SQLite
adapter, with no external server:

```bash
bun test test/postgres-dialect.test.ts test/pg-sync-bridge.test.ts
```

The live PostgreSQL integration test is **gated** and skipped by default (it
is not run in CI):

```bash
TEST_DATABASE_URL='postgres://relay:relay@localhost:5432/relay_test' \
  bun test test/pg-sync-bridge.test.ts
```

It creates and drops a temporary table and verifies placeholder translation,
`GREATEST`, `RETURNING id`, and `int8` normalization against a real server.
Use a disposable database or a role allowed to create/drop tables.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Startup exits with `database connection failed` / `database worker did not become ready within 30000ms` | `DATABASE_URL` unreachable, wrong host/port/database, bad credentials, missing TLS parameter, or the worker crashed. | Check the URL (redacted in startup output), that PostgreSQL is running and reachable from the container/host, URL-encoded password, and `?sslmode=require` if the server requires TLS. In Compose, use host `postgres` (the service name), not `localhost`. |
| `password authentication failed` / `role "…" does not exist` at startup | Credentials or database name do not match `POSTGRES_*` / your server. | Fix the user/password/database in `DATABASE_URL`; recreate the Compose volume if the Postgres init credentials changed (`docker compose -f docker-compose.postgres.yml down -v` — destroys data). |
| `database query timed out after Nms: …` | A statement exceeded `PG_BRIDGE_TIMEOUT_MS` (lock wait, slow query, overloaded server). The worker is terminated and the bridge attempts to reconnect; if reconnect fails, check the datastore and restart Relay. | Investigate PostgreSQL locks/load; raise `PG_BRIDGE_TIMEOUT_MS` if legitimate; ensure PostgreSQL is reachable. |
| `/readyz` returns `503` with a PostgreSQL error | `SELECT 1` failed (connection lost/server down) or `BEGIN`/`ROLLBACK` failed (read-only server, permission, disk full, connection limit). | Check PostgreSQL logs, disk space, transaction_read_only, and `max_connections`; confirm the Relay role can create tables on startup and write. |
| `POST /admin/backups` returns `501` "online SQLite backups are not available in PostgreSQL mode…" | Expected: the backup feature is SQLite-only. | Use `pg_dump`, a managed backup service, or PITR as shown above. |
| `DATA_DIR is not writable` at startup | `config.ts` creates `DATA_DIR` even when PostgreSQL is selected. | Point `DATA_DIR` at a writable directory (Compose uses tmpfs `/data`) or mount it writable. |
| Data appears missing after switching from SQLite | Starting PostgreSQL creates an empty schema; SQLite rows are not imported. | Restore a PostgreSQL dump or import data manually; keep the SQLite file if you need to fall back. |
| Client key changes take up to 30 s across processes | Key resolution is cached per process for 30 s (local invalidation only). | Mutations take effect immediately on the handling instance; wait up to 30 s or restart other replicas. |
