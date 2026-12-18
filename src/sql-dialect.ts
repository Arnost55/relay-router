/**
 * SQLite -> PostgreSQL dialect helpers (pure, no I/O).
 *
 * The whole codebase talks to the database with SQLite-flavoured SQL via the
 * synchronous `db` facade. When `DATABASE_URL` selects PostgreSQL, statements
 * pass through these helpers before reaching Bun.SQL so call sites stay
 * unchanged:
 *   - `?` positional placeholders become `$1, $2, ...`
 *   - scalar `MAX(0, x)` becomes `GREATEST(0, x)` (aggregate `MAX(id)` is
 *     left untouched)
 *   - `INSERT INTO logs/audit_events ...` (run path, no RETURNING) gets
 *     `RETURNING id` so the facade can surface `lastInsertRowid` (Bun.SQL
 *     PostgreSQL reports `lastInsertRowid: null`)
 *
 * This module also holds the PostgreSQL schema/migration DDL used by db.ts.
 */

export type SqlOp = "all" | "run" | "exec";

export interface TranslateSqlOptions {
  op?: SqlOp;
  params?: readonly unknown[];
}

/**
 * Scan SQL text, ignoring `?` inside single-quoted string literals (with
 * `''` escapes), double-quoted identifiers (with `""` escapes), `--` line
 * comments and block comments. Calls `replacement` for each real placeholder.
 */
function rewritePlaceholders(
  sql: string,
  replacement: ((oneBasedIndex: number) => string) | null,
): { sql: string; count: number } {
  let out = "";
  let count = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'") {
      const start = i;
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += sql.slice(start, i);
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const start = i;
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? sql.length : nl + 1;
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const start = i;
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "?") {
      count++;
      out += replacement ? replacement(count) : "?";
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return { sql: out, count };
}

/** Convert SQLite `?` placeholders to PostgreSQL `$1, $2, ...`. */
export function translateParams(sql: string): string {
  return rewritePlaceholders(sql, (n) => `$${n}`).sql;
}

/** Count real `?` placeholders (ignoring quoted text and comments). */
export function countPlaceholders(sql: string): number {
  return rewritePlaceholders(sql, null).count;
}

/** Scalar SQLite `MAX(0, x)` -> PostgreSQL `GREATEST(0, x)`. */
function rewriteMaxZero(sql: string): string {
  // Only the scalar two-argument form starting with literal 0; aggregate
  // `MAX(id)` / `MAX(ts)` and `MAX(key_name)` are untouched.
  return sql.replace(/\bMAX(\s*\(\s*0\s*,)/gi, "GREATEST$1");
}

const INSERT_ID_TABLE_RE =
  /^\s*INSERT\s+INTO\s+(?:public\s*\.\s*)?"?(?:logs|audit_events)"?(?=[\s(])/i;
const RETURNING_RE = /\bRETURNING\b/i;

/**
 * Translate one SQLite statement for PostgreSQL.
 *
 * `op: "run"` appends `RETURNING id` to INSERTs into `logs` / `audit_events`
 * when the statement does not already return rows. `op: "all"` (SELECT /
 * RETURNING queries) and plain DDL are only placeholder/MAX rewritten.
 */
export function translateSql(sql: string, options: TranslateSqlOptions = {}): string {
  if (options.params !== undefined) {
    const placeholders = countPlaceholders(sql);
    if (placeholders !== options.params.length) {
      throw new Error(
        `SQL placeholder count (${placeholders}) does not match parameter count (${options.params.length})`,
      );
    }
  }
  let out = translateParams(sql);
  out = rewriteMaxZero(out);
  if (
    options.op === "run" &&
    INSERT_ID_TABLE_RE.test(out) &&
    !RETURNING_RE.test(out)
  ) {
    out = `${out.trimEnd()} RETURNING id`;
  }
  return out;
}

/**
 * Remove SQLite-only `PRAGMA ...;` statements from an exec batch. PostgreSQL
 * has no PRAGMAs; schema/index DDL does not contain any. Returns "" when only
 * PRAGMA statements were present (caller should treat as a no-op).
 */
export function stripPragmaStatements(sql: string): string {
  const kept: string[] = [];
  for (const part of sql.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (/^PRAGMA\b/i.test(trimmed)) continue;
    kept.push(trimmed);
  }
  return kept.join(";\n");
}

/* -------------------------------------------------------------------------- */
/* PostgreSQL schema DDL                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Fresh PostgreSQL schema. Mirrors src/db.ts column-for-column:
 *   INTEGER          -> INTEGER (ints, flags, booleans stored as 0/1)
 *   REAL             -> DOUBLE PRECISION (cost/budget/spend)
 *   TEXT             -> TEXT
 *   AUTOINCREMENT id -> BIGSERIAL PRIMARY KEY
 *   composite PKs    -> PRIMARY KEY (...) as before
 */
export const POSTGRES_SCHEMA_SQL = `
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
    budget_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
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
    id             BIGSERIAL PRIMARY KEY,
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
    cost_usd       DOUBLE PRECISION NOT NULL DEFAULT 0,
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
    cost_usd      DOUBLE PRECISION NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, is_test, model, provider, status, ok)
  );

  CREATE TABLE IF NOT EXISTS key_usage_rollups (
    key_id        TEXT PRIMARY KEY,
    requests      INTEGER NOT NULL DEFAULT 0,
    cost_usd      DOUBLE PRECISION NOT NULL DEFAULT 0,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS key_spend_ledger (
    key_id     TEXT NOT NULL,
    bucket     TEXT NOT NULL,
    spent_usd  DOUBLE PRECISION NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (key_id, bucket)
  );

  CREATE TABLE IF NOT EXISTS audit_events (
    id        BIGSERIAL PRIMARY KEY,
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
`;

/**
 * Column migrations for databases created by an older release. PostgreSQL
 * supports `ADD COLUMN IF NOT EXISTS`; mirrors the SQLite ensureColumn list.
 */
export const POSTGRES_COLUMN_MIGRATIONS: readonly string[] = [
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS key_id TEXT",
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS key_name TEXT",
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS error_body TEXT",
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0",
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS cached INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS request_id TEXT",
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS principal_sub TEXT",
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS principal_email TEXT",
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS principal_groups TEXT",
  "ALTER TABLE logs ADD COLUMN IF NOT EXISTS policy_name TEXT",
  "ALTER TABLE providers ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 100",
  "ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS denied_models TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS budget_usd DOUBLE PRECISION NOT NULL DEFAULT 0",
  "ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS budget_period TEXT NOT NULL DEFAULT 'monthly'",
  "ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS config_delivery INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS rpm INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS local_user_id TEXT",
];

/** Same selective index set as the SQLite path (all valid PostgreSQL DDL). */
export const POSTGRES_INDEX_SQL = `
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
`;
