import { describe, expect, test } from "bun:test";
import {
  POSTGRES_COLUMN_MIGRATIONS,
  POSTGRES_INDEX_SQL,
  POSTGRES_SCHEMA_SQL,
  countPlaceholders,
  stripPragmaStatements,
  translateParams,
  translateSql,
} from "../src/sql-dialect";

describe("translateParams", () => {
  test("converts ? placeholders to $1..$n in order", () => {
    expect(
      translateParams("SELECT * FROM logs WHERE id = ? AND model = ? LIMIT ?"),
    ).toBe("SELECT * FROM logs WHERE id = $1 AND model = $2 LIMIT $3");
    expect(translateParams("SELECT 1")).toBe("SELECT 1");
    expect(
      translateParams(
        "INSERT INTO logs (a, b) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ),
    ).toBe(
      "INSERT INTO logs (a, b) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
  });

  test("ignores ? inside single-quoted string literals", () => {
    expect(
      translateParams(
        "SELECT * FROM logs WHERE error LIKE '%?%' AND model = ? AND path = '?'",
      ),
    ).toBe(
      "SELECT * FROM logs WHERE error LIKE '%?%' AND model = $1 AND path = '?'",
    );
    // SQL escapes a quote by doubling it.
    expect(
      translateParams("SELECT 'it''s ?' AS a, ? AS b FROM logs"),
    ).toBe("SELECT 'it''s ?' AS a, $1 AS b FROM logs");
  });

  test("ignores ? inside double-quoted identifiers and comments", () => {
    expect(translateParams('SELECT "odd?column" FROM t WHERE id = ?')).toBe(
      'SELECT "odd?column" FROM t WHERE id = $1',
    );
    expect(
      translateParams(
        "SELECT * FROM logs -- why? not a param\nWHERE id = ? /* also ? */",
      ),
    ).toBe(
      "SELECT * FROM logs -- why? not a param\nWHERE id = $1 /* also ? */",
    );
  });

  test("countPlaceholders matches real placeholder count", () => {
    expect(countPlaceholders("SELECT '?', \"?\" -- ?\n WHERE a = ? AND b = ?")).toBe(2);
    expect(countPlaceholders("SELECT 1")).toBe(0);
  });
});

describe("translateSql", () => {
  test("rewrites scalar MAX(0, x) to GREATEST(0, x) only", () => {
    expect(
      translateSql(
        "UPDATE log_rollups SET cost_usd = MAX(0, cost_usd - ?) WHERE hour = ?",
      ),
    ).toBe(
      "UPDATE log_rollups SET cost_usd = GREATEST(0, cost_usd - $1) WHERE hour = $2",
    );
    expect(translateSql("UPDATE t SET x = max( 0 , x - ?)", { params: [1] })).toBe(
      "UPDATE t SET x = GREATEST( 0 , x - $1)",
    );
    // Aggregate MAX(...) must stay untouched.
    expect(translateSql("SELECT MAX(id) AS m, MAX(ts) AS t FROM logs")).toBe(
      "SELECT MAX(id) AS m, MAX(ts) AS t FROM logs",
    );
    expect(
      translateSql(
        "SELECT COALESCE(NULLIF(MAX(key_name), ''), NULLIF(MAX(key_id), '')) FROM logs",
      ),
    ).toBe(
      "SELECT COALESCE(NULLIF(MAX(key_name), ''), NULLIF(MAX(key_id), '')) FROM logs",
    );
  });

  test("adds RETURNING id for logs/audit_events INSERT on the run path only", () => {
    const insertLog = `INSERT INTO logs
      (ts, method, path, model)
      VALUES (?, ?, ?, ?)`;
    expect(translateSql(insertLog, { op: "run", params: [1, 2, 3, 4] })).toBe(
      `INSERT INTO logs
      (ts, method, path, model)
      VALUES ($1, $2, $3, $4) RETURNING id`,
    );
    // op "all" (SELECT queries) does not append RETURNING.
    expect(translateSql(insertLog, { op: "all", params: [1, 2, 3, 4] })).toBe(
      `INSERT INTO logs
      (ts, method, path, model)
      VALUES ($1, $2, $3, $4)`,
    );
    // Already has RETURNING: do not double-add.
    expect(
      translateSql("INSERT INTO logs (ts) VALUES (?) RETURNING id", {
        op: "run",
        params: ["x"],
      }),
    ).toBe("INSERT INTO logs (ts) VALUES ($1) RETURNING id");
    // Case-insensitive table match.
    expect(
      translateSql("insert into LOGS (ts) values (?)", {
        op: "run",
        params: ["x"],
      }),
    ).toBe("insert into LOGS (ts) values ($1) RETURNING id");
    // audit_events gets the same treatment.
    expect(
      translateSql(
        "INSERT INTO audit_events (ts, event, outcome) VALUES (?, ?, ?)",
        { op: "run", params: ["t", "e", "success"] },
      ),
    ).toBe(
      "INSERT INTO audit_events (ts, event, outcome) VALUES ($1, $2, $3) RETURNING id",
    );
  });

  test("does not touch other tables or DML", () => {
    expect(
      translateSql(
        "INSERT INTO log_rollups (hour, is_test) VALUES (?, ?) ON CONFLICT(hour) DO UPDATE SET count = count + 1",
        { op: "run", params: ["h", 0] },
      ),
    ).toBe(
      "INSERT INTO log_rollups (hour, is_test) VALUES ($1, $2) ON CONFLICT(hour) DO UPDATE SET count = count + 1",
    );
    expect(
      translateSql(
        "DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE ts < ? LIMIT 5000) RETURNING ts, path",
        { op: "all", params: ["t"] },
      ),
    ).toBe(
      "DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE ts < $1 LIMIT 5000) RETURNING ts, path",
    );
    expect(
      translateSql("DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE ts < ? LIMIT 5000)", {
        op: "run",
        params: ["t"],
      }),
    ).toBe(
      "DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE ts < $1 LIMIT 5000)",
    );
    expect(
      translateSql("UPDATE api_keys SET revoked_at = ? WHERE id = ?", {
        op: "run",
        params: ["t", "id"],
      }),
    ).toBe("UPDATE api_keys SET revoked_at = $1 WHERE id = $2");
  });

  test("throws when placeholder count does not match params", () => {
    expect(() =>
      translateSql("SELECT * FROM logs WHERE id = ? AND model = ?", {
        op: "all",
        params: [1],
      }),
    ).toThrow(/placeholder count/);
  });
});

describe("stripPragmaStatements", () => {
  test("drops PRAGMA statements and keeps other SQL", () => {
    expect(
      stripPragmaStatements(
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
      ),
    ).toBe("");
    expect(
      stripPragmaStatements(
        "PRAGMA busy_timeout = 0;\nBEGIN IMMEDIATE;\nCREATE TABLE t (id TEXT);",
      ),
    ).toBe("BEGIN IMMEDIATE;\nCREATE TABLE t (id TEXT)");
    expect(stripPragmaStatements("CREATE TABLE t (id TEXT);")).toBe(
      "CREATE TABLE t (id TEXT)",
    );
  });
});

describe("PostgreSQL schema", () => {
  test("uses PostgreSQL types and no SQLite-only DDL", () => {
    expect(POSTGRES_SCHEMA_SQL).toContain("BIGSERIAL PRIMARY KEY");
    expect(POSTGRES_SCHEMA_SQL).toContain("DOUBLE PRECISION");
    expect(POSTGRES_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS logs");
    expect(POSTGRES_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS audit_events");
    expect(POSTGRES_SCHEMA_SQL).toContain(
      "PRIMARY KEY (hour, is_test, model, provider, status, ok)",
    );
    expect(POSTGRES_SCHEMA_SQL).toContain("PRIMARY KEY (key_id, bucket)");
    expect(POSTGRES_SCHEMA_SQL).not.toMatch(/AUTOINCREMENT/i);
    expect(POSTGRES_SCHEMA_SQL).not.toMatch(/\bPRAGMA\b/i);
    expect(POSTGRES_SCHEMA_SQL).not.toMatch(/\bREAL\b/);
    // Every SQLite table has a PostgreSQL counterpart.
    for (const table of [
      "providers",
      "settings",
      "api_keys",
      "logs",
      "provider_keys",
      "log_rollups",
      "key_usage_rollups",
      "key_spend_ledger",
      "audit_events",
      "dashboard_sessions",
    ]) {
      expect(POSTGRES_SCHEMA_SQL).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
  });

  test("migrations use ADD COLUMN IF NOT EXISTS and avoid SQLite-only SQL", () => {
    expect(POSTGRES_COLUMN_MIGRATIONS.length).toBeGreaterThan(0);
    for (const ddl of POSTGRES_COLUMN_MIGRATIONS) {
      expect(ddl).toMatch(/^ALTER TABLE \w+ ADD COLUMN IF NOT EXISTS /);
      expect(ddl).not.toMatch(/\bREAL\b|PRAGMA|AUTOINCREMENT/i);
    }
    expect(
      POSTGRES_COLUMN_MIGRATIONS.some((d) => d.includes("logs") && d.includes("cost_usd") && d.includes("DOUBLE PRECISION")),
    ).toBe(true);
  });

  test("index DDL uses IF EXISTS / IF NOT EXISTS", () => {
    expect(POSTGRES_INDEX_SQL).toContain("CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts)");
    expect(POSTGRES_INDEX_SQL).toContain("DROP INDEX IF EXISTS idx_logs_ok");
    expect(POSTGRES_INDEX_SQL).not.toMatch(/PRAGMA/i);
  });
});
