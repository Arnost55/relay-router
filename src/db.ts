import { Database } from "bun:sqlite";
import { config } from "./config";

export const db = new Database(config.dbPath, { create: true });

db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA synchronous = NORMAL;");
db.exec("PRAGMA busy_timeout = 5000;");
// Bounded-but-useful memory/IO settings.
db.exec("PRAGMA cache_size = -16384;"); // 16 MB page cache
db.exec("PRAGMA temp_store = MEMORY;");
db.exec("PRAGMA mmap_size = 67108864;"); // 64 MB
db.exec("PRAGMA journal_size_limit = 67108864;"); // cap WAL at 64 MB
db.exec("PRAGMA wal_autocheckpoint = 1000;");

db.exec(`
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
    revoked_at     TEXT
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
  const columns = db.query(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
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

// Indexes must come after column migrations so older databases don't fail on
// missing columns. Keep only selective indexes (each costs a write per row).
db.exec(`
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
