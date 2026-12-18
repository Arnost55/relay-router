import { Database } from "bun:sqlite";
import { config } from "./config";
import { createPgBridge } from "./pg-sync-bridge";
import {
  POSTGRES_COLUMN_MIGRATIONS,
  POSTGRES_INDEX_SQL,
  POSTGRES_SCHEMA_SQL,
} from "./sql-dialect";

/**
 * Datastore facade.
 *
 * Default (no DATABASE_URL): a real bun:sqlite `Database` instance (all
 * PRAGMAs/schema/migrations below are unchanged). Its synchronous methods —
 * query().get()/all()/run(), run(), exec(), transaction(), close() — already
 * match the facade, so call sites keep using bun:sqlite directly.
 *
 * DATABASE_URL set: PostgreSQL via Bun.SQL in a Worker thread, exposed through
 * the same synchronous API by PgSyncBridge. SQL is translated from the
 * SQLite-style statements used across the codebase (see sql-dialect.ts).
 */

export type DbDialect = "sqlite" | "postgres";

export interface DbRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface DbStatement<T = unknown, P extends unknown[] = unknown[]> {
  get(...params: P): T | null;
  all(...params: P): T[];
  run(...params: P): DbRunResult;
}

export interface DbBatchStatement {
  sql: string;
  params?: unknown[];
}

export interface DbFacade {
  readonly dialect: DbDialect;
  query<T = any, P extends unknown[] = any[]>(sql: string): DbStatement<T, P>;
  run(sql: string, params?: unknown[]): DbRunResult;
  exec(sql: string): void;
  batch(statements: DbBatchStatement[]): DbRunResult[];
  transaction<Args extends unknown[], R>(
    fn: (...args: Args) => R,
  ): (...args: Args) => R;
  close(): void;
}

/* -------------------------------------------------------------------------- */
/* SQLite (default, unchanged behavior)                                       */
/* -------------------------------------------------------------------------- */

function createSqliteDb(dbPath: string): DbFacade {
  const sqlite = new Database(dbPath, { create: true });

  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  // Enforce declared FK constraints (schema currently declares none, so this is
  // forward-looking for new tables; it does not change existing behavior).
  sqlite.exec("PRAGMA foreign_keys = ON;");
  // Bounded-but-useful memory/IO settings.
  sqlite.exec("PRAGMA cache_size = -16384;"); // 16 MB page cache
  sqlite.exec("PRAGMA temp_store = MEMORY;");
  sqlite.exec("PRAGMA mmap_size = 67108864;"); // 64 MB
  sqlite.exec("PRAGMA journal_size_limit = 67108864;"); // cap WAL at 64 MB
  sqlite.exec("PRAGMA wal_autocheckpoint = 1000;");

  sqlite.exec(`
  CREATE TABLE IF NOT EXISTS providers (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    type        TEXT NOT NULL,
    base_url    TEXT NOT NULL,
    api_key     TEXT NOT NULL DEFAULT '',
    enabled     INTEGER NOT NULL DEFAULT 1,
    priority    INTEGER NOT NULL DEFAULT 100,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS api_keys (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    prefix         TEXT NOT NULL,
    hash           TEXT NOT NULL,
    scope          TEXT NOT NULL DEFAULT 'inference',
    allowed_models TEXT NOT NULL DEFAULT '[]',
    denied_models  TEXT NOT NULL DEFAULT '[]',
    budget_usd     REAL NOT NULL DEFAULT 0,
    budget_period  TEXT NOT NULL DEFAULT 'monthly',
    config_delivery INTEGER NOT NULL DEFAULT 0,
    rpm            INTEGER NOT NULL DEFAULT 0,
    expires_at     TEXT,
    created_at     TEXT NOT NULL,
    last_used_at   TEXT,
    revoked_at     TEXT,
    local_user_id  TEXT
  );

  CREATE TABLE IF NOT EXISTS logs (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    ts             TEXT NOT NULL,
    method         TEXT NOT NULL,
    path           TEXT NOT NULL,
    model          TEXT NOT NULL DEFAULT '',
    upstream_model TEXT NOT NULL DEFAULT '',
    provider       TEXT NOT NULL DEFAULT '',
    status         INTEGER NOT NULL DEFAULT 0,
    ok             INTEGER NOT NULL DEFAULT 0,
    latency_ms     INTEGER NOT NULL DEFAULT 0,
    stream         INTEGER NOT NULL DEFAULT 0,
    input_tokens   INTEGER NOT NULL DEFAULT 0,
    output_tokens  INTEGER NOT NULL DEFAULT 0,
    error          TEXT,
    attempt        INTEGER NOT NULL DEFAULT 0,
    key_id         TEXT,
    key_name       TEXT,
    error_body     TEXT,
    cost_usd       REAL NOT NULL DEFAULT 0,
    cached         INTEGER NOT NULL DEFAULT 0,
    request_id     TEXT,
    principal_sub    TEXT,
    principal_email  TEXT,
    principal_groups TEXT,
    policy_name      TEXT
  );

  CREATE TABLE IF NOT EXISTS provider_keys (
    id             TEXT PRIMARY KEY,
    provider_id    TEXT NOT NULL,
    label          TEXT NOT NULL,
    api_key        TEXT NOT NULL,
    enabled        INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL,
    last_used_at   TEXT,
    cooldown_until TEXT
  );

  CREATE TABLE IF NOT EXISTS log_rollups (
    hour          TEXT NOT NULL,
    is_test       INTEGER NOT NULL DEFAULT 0,
    model         TEXT NOT NULL DEFAULT '',
    provider      TEXT NOT NULL DEFAULT '',
    status        INTEGER NOT NULL DEFAULT 0,
    ok            INTEGER NOT NULL DEFAULT 0,
    count         INTEGER NOT NULL DEFAULT 0,
    streamed      INTEGER NOT NULL DEFAULT 0,
    latency_sum   INTEGER NOT NULL DEFAULT 0,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd      REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, is_test, model, provider, status, ok)
  );

  CREATE TABLE IF NOT EXISTS key_usage_rollups (
    key_id        TEXT PRIMARY KEY,
    requests      INTEGER NOT NULL DEFAULT 0,
    cost_usd      REAL NOT NULL DEFAULT 0,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS key_spend_ledger (
    key_id     TEXT NOT NULL,
    bucket     TEXT NOT NULL,
    spent_usd  REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (key_id, bucket)
  );

  CREATE TABLE IF NOT EXISTS audit_events (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    ts        TEXT NOT NULL,
    event     TEXT NOT NULL,
    outcome   TEXT NOT NULL,
    principal TEXT,
    email     TEXT,
    groups    TEXT NOT NULL DEFAULT '[]',
    policy    TEXT,
    detail    TEXT,
    ip        TEXT
  );

  CREATE TABLE IF NOT EXISTS dashboard_sessions (
    id         TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    principal  TEXT NOT NULL,
    email      TEXT,
    groups     TEXT NOT NULL DEFAULT '[]',
    policy     TEXT,
    admin      INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

`);

  /** Add a column to an existing table if a prior schema didn't have it. */
  function ensureColumn(table: string, column: string, ddl: string): void {
    const columns = sqlite.query(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    if (!columns.some((c) => c.name === column)) {
      sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  }

  ensureColumn("logs", "key_id", "key_id TEXT");
  ensureColumn("logs", "key_name", "key_name TEXT");
  ensureColumn("logs", "error_body", "error_body TEXT");
  ensureColumn("logs", "cost_usd", "cost_usd REAL NOT NULL DEFAULT 0");
  ensureColumn("logs", "cached", "cached INTEGER NOT NULL DEFAULT 0");
  ensureColumn("logs", "request_id", "request_id TEXT");
  ensureColumn("logs", "principal_sub", "principal_sub TEXT");
  ensureColumn("logs", "principal_email", "principal_email TEXT");
  ensureColumn("logs", "principal_groups", "principal_groups TEXT");
  ensureColumn("logs", "policy_name", "policy_name TEXT");
  ensureColumn(
    "providers",
    "priority",
    "priority INTEGER NOT NULL DEFAULT 100",
  );
  ensureColumn(
    "api_keys",
    "denied_models",
    "denied_models TEXT NOT NULL DEFAULT '[]'",
  );
  ensureColumn("api_keys", "budget_usd", "budget_usd REAL NOT NULL DEFAULT 0");
  ensureColumn(
    "api_keys",
    "budget_period",
    "budget_period TEXT NOT NULL DEFAULT 'monthly'",
  );
  ensureColumn(
    "api_keys",
    "config_delivery",
    "config_delivery INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn("api_keys", "rpm", "rpm INTEGER NOT NULL DEFAULT 0");
  ensureColumn("api_keys", "local_user_id", "local_user_id TEXT");

  // Indexes must come after column migrations so older databases don't fail on
  // missing columns. Keep only selective indexes (each costs a write per row).
  sqlite.exec(`
  DROP INDEX IF EXISTS idx_logs_id;
  DROP INDEX IF EXISTS idx_logs_ok;
  DROP INDEX IF EXISTS idx_logs_status;
  DROP INDEX IF EXISTS idx_logs_key;
  DROP INDEX IF EXISTS idx_logs_provider;
  CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts);
  CREATE INDEX IF NOT EXISTS idx_logs_model ON logs(model);
  CREATE INDEX IF NOT EXISTS idx_logs_key_ts ON logs(key_id, ts);
  CREATE INDEX IF NOT EXISTS idx_logs_provider_ts ON logs(provider, ts);
  CREATE INDEX IF NOT EXISTS idx_keys_prefix ON api_keys(prefix);
  CREATE INDEX IF NOT EXISTS idx_provider_keys_provider ON provider_keys(provider_id);
  CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts);
  DROP INDEX IF EXISTS idx_audit_event_ts;
  CREATE INDEX IF NOT EXISTS idx_audit_event_id ON audit_events(event, id);
  DROP INDEX IF EXISTS idx_sessions_token;
  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON dashboard_sessions(expires_at);
`);

  // Native bun:sqlite already matches the facade API; only `dialect` is added
  // so callers (backup/index) can branch without touching the hot path.
  Object.defineProperty(sqlite, "dialect", {
    value: "sqlite" satisfies DbDialect,
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(sqlite, "batch", {
    value: (statements: DbBatchStatement[]): DbRunResult[] => {
      const runAll = sqlite.transaction(() =>
        statements.map((statement) => {
          const result = sqlite.run(statement.sql, (statement.params ?? []) as any[]);
          return {
            changes: Number(result.changes ?? 0),
            lastInsertRowid: result.lastInsertRowid as number | bigint,
          };
        }),
      );
      return runAll();
    },
    enumerable: false,
    configurable: true,
  });
  return sqlite as unknown as DbFacade;
}

/* -------------------------------------------------------------------------- */
/* PostgreSQL (DATABASE_URL set)                                              */
/* -------------------------------------------------------------------------- */

function createPostgresDb(databaseUrl: string): DbFacade {
  const bridge = createPgBridge({ url: databaseUrl, adapter: "postgres" });
  try {
    // No SQLite PRAGMAs in PostgreSQL mode; schema + idempotent migrations.
    bridge.exec(POSTGRES_SCHEMA_SQL);
    for (const migration of POSTGRES_COLUMN_MIGRATIONS) {
      bridge.exec(migration);
    }
    bridge.exec(POSTGRES_INDEX_SQL);
  } catch (err) {
    bridge.close();
    throw err;
  }

  const query = <T = any, P extends unknown[] = any[]>(
    sql: string,
  ): DbStatement<T, P> => ({
    get: (...params: P): T | null => {
      const rows = bridge.all(sql, params as unknown[]);
      return (rows[0] as T | undefined) ?? null;
    },
    all: (...params: P): T[] => bridge.all(sql, params as unknown[]) as T[],
    run: (...params: P): DbRunResult => bridge.run(sql, params as unknown[]),
  });

  return {
    dialect: "postgres",
    query,
    run: (sql: string, params: unknown[] = []): DbRunResult =>
      bridge.run(sql, params),
    exec: (sql: string): void => bridge.exec(sql),
    batch: (statements: DbBatchStatement[]): DbRunResult[] => bridge.batch(statements),
    transaction<Args extends unknown[], R>(
      fn: (...args: Args) => R,
    ): (...args: Args) => R {
      return (...args: Args): R => {
        bridge.exec("BEGIN");
        try {
          const result = fn(...args);
          bridge.exec("COMMIT");
          return result;
        } catch (err) {
          try {
            bridge.exec("ROLLBACK");
          } catch {
            /* ignore rollback failure, rethrow original error */
          }
          throw err;
        }
      };
    },
    close: (): void => bridge.close(),
  };
}

export const db: DbFacade = config.databaseUrl
  ? createPostgresDb(config.databaseUrl)
  : createSqliteDb(config.dbPath);

