import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PgSyncBridge, createPgBridge } from "../src/pg-sync-bridge";

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL || "").trim();

/**
 * These tests exercise the synchronous bridge mechanics (SharedArrayBuffer +
 * Worker + Bun.SQL + result normalization) against Bun.SQL's in-memory SQLite
 * adapter, which needs no external server. The production PostgreSQL adapter
 * uses the same worker/bridge; an optional integration test runs when
 * TEST_DATABASE_URL is set.
 */
describe("PgSyncBridge (worker + Bun.SQL mechanics)", () => {
  let bridge: PgSyncBridge;

  beforeAll(() => {
    bridge = createPgBridge({
      adapter: "sqlite",
      filename: ":memory:",
      dataCapBytes: 1024 * 1024,
      timeoutMs: 10_000,
      initTimeoutMs: 10_000,
    });
  });

  afterAll(() => {
    bridge.close();
  });

  test("exec runs multi-statement DDL/DML scripts", () => {
    bridge.exec(`
      CREATE TABLE logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        event TEXT NOT NULL,
        outcome TEXT NOT NULL
      );
      CREATE TABLE items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL
      );
      INSERT INTO items (name) VALUES ('seed');
    `);
    const rows = bridge.all("SELECT * FROM items");
    expect(rows).toEqual([{ id: 1, name: "seed" }]);
  });

  test("INSERT with RETURNING id yields generated id and changes", () => {
    const res = bridge.run(
      "INSERT INTO logs (ts, method, path, model) VALUES (?, ?, ?, ?) RETURNING id",
      ["2025-01-01T00:00:00.000Z", "POST", "/v1/messages", "m1"],
    );
    expect(res.changes).toBe(1);
    expect(res.lastInsertRowid).toBe(1);

    const second = bridge.run(
      "INSERT INTO logs (ts, method, path, model) VALUES (?, ?, ?, ?) RETURNING id",
      ["2025-01-01T00:00:01.000Z", "POST", "/v1/messages", "m2"],
    );
    expect(second.lastInsertRowid).toBe(2);
  });

  test("plain INSERT uses Bun.SQL lastInsertRowid metadata (SQLite adapter)", () => {
    const res = bridge.run("INSERT INTO items (name) VALUES (?)", ["plain"]);
    expect(res.changes).toBe(1);
    expect(res.lastInsertRowid).toBe(2);
  });

  test("batch runs statements in one transaction and returns per-statement metadata", () => {
    const results = bridge.batch([
      { sql: "INSERT INTO items (name) VALUES (?)", params: ["batch-a"] },
      { sql: "INSERT INTO items (name) VALUES (?)", params: ["batch-b"] },
    ]);
    expect(results).toHaveLength(2);
    expect(results[0]!.changes).toBe(1);
    expect(results[1]!.changes).toBe(1);
    expect(results[0]!.lastInsertRowid).toBeGreaterThan(0);
    const names = bridge
      .all("SELECT name FROM items WHERE name LIKE 'batch-%' ORDER BY id")
      .map((row) => row.name);
    expect(names).toEqual(["batch-a", "batch-b"]);

    expect(() =>
      bridge.batch([
        { sql: "INSERT INTO items (name) VALUES (?)", params: ["batch-rollback"] },
        { sql: "INSERT INTO missing_table (name) VALUES (?)", params: ["x"] },
      ]),
    ).toThrow();
    expect(
      bridge.all("SELECT name FROM items WHERE name = ?", ["batch-rollback"]),
    ).toEqual([]);
  });

  test("all/get return rows with translated parameters", () => {
    const all = bridge.all(
      "SELECT id, model FROM logs WHERE model = ? OR model = ? ORDER BY id ASC",
      ["m1", "m2"],
    );
    expect(all).toEqual([
      { id: 1, model: "m1" },
      { id: 2, model: "m2" },
    ]);
    const filtered = bridge.all(
      "SELECT id, model FROM logs WHERE id = ? AND path = ?",
      [2, "/v1/messages"],
    );
    expect(filtered).toEqual([{ id: 2, model: "m2" }]);
    expect(bridge.all("SELECT * FROM logs WHERE id = ?", [999])).toEqual([]);
  });

  test("UPDATE and DELETE report affected row counts", () => {
    const updated = bridge.run("UPDATE logs SET model = ? WHERE id = ?", [
      "m2-updated",
      2,
    ]);
    expect(updated.changes).toBe(1);
    expect(typeof updated.lastInsertRowid).toBe("number");
    const all = bridge.all("SELECT model FROM logs WHERE id = ?", [2]);
    expect(all[0]?.model).toBe("m2-updated");

    const removed = bridge.run("DELETE FROM logs WHERE id = ?", [1]);
    expect(removed.changes).toBe(1);
    expect(bridge.all("SELECT id FROM logs ORDER BY id").length).toBe(1);
  });

  test("DELETE ... RETURNING via all() returns deleted rows", () => {
    bridge.run("INSERT INTO items (name) VALUES (?)", ["temp"]);
    const removed = bridge.all(
      "DELETE FROM items WHERE name = ? RETURNING id, name",
      ["temp"],
    );
    expect(removed.length).toBe(1);
    expect((removed[0] as { name: string }).name).toBe("temp");
  });

  test("transaction commits and rolls back through explicit BEGIN/COMMIT streams", () => {
    // Commit path.
    bridge.exec("BEGIN");
    const inserted = bridge.run("INSERT INTO items (name) VALUES (?) RETURNING id", [
      "committed",
    ]);
    bridge.exec("COMMIT");
    expect(inserted.changes).toBe(1);
    expect(
      bridge.all("SELECT id FROM items WHERE name = ?", ["committed"]).length,
    ).toBe(1);

    // Rollback path.
    bridge.exec("BEGIN");
    bridge.run("INSERT INTO items (name) VALUES (?)", ["rolled-back"]);
    bridge.exec("ROLLBACK");
    expect(
      bridge.all("SELECT id FROM items WHERE name = ?", ["rolled-back"]).length,
    ).toBe(0);
  });

  test("SQL errors reject with a clear Error and the bridge stays usable", () => {
    expect(() => bridge.all("SELECT * FROM table_that_does_not_exist")).toThrow(
      /no such table|does not exist/i,
    );
    expect(() => bridge.run("INSERT INTO logs (missing_column) VALUES (?)", [1])).toThrow(
      Error,
    );
    // Still alive after errors.
    const rows = bridge.all("SELECT 1 AS ok");
    expect(rows).toEqual([{ ok: 1 }]);
  });

  test("BigInt values are normalized across the bridge (number when safe, string when not)", () => {
    const rows = bridge.all(
      "SELECT 42 AS small, 9007199254740993 AS big",
    );
    // Safe integer -> number; out-of-range -> decimal string.
    expect(rows).toEqual([{ small: 42, big: "9007199254740993" }]);
    // COUNT(*) is an integer aggregate and comes back as a number.
    const counted = bridge.all("SELECT COUNT(*) AS c FROM items");
    expect(typeof (counted[0] as { c: unknown }).c).toBe("number");
  });

  test("close is idempotent and rejects later calls", () => {
    const temp = createPgBridge({
      adapter: "sqlite",
      filename: ":memory:",
      dataCapBytes: 1024 * 1024,
    });
    expect(temp.all("SELECT 1 AS ok")).toEqual([{ ok: 1 }]);
    temp.close();
    temp.close();
    expect(() => temp.all("SELECT 1")).toThrow(/closed/);
  });
});

test.skipIf(!TEST_DATABASE_URL)(
  "PostgreSQL integration (TEST_DATABASE_URL): bridge translates ? / MAX(0) / RETURNING id",
  () => {
    const bridge = createPgBridge({
      url: TEST_DATABASE_URL,
      adapter: "postgres",
      timeoutMs: 15_000,
      initTimeoutMs: 15_000,
    });
    const table = `pg_bridge_test_${Date.now()}`;
    try {
      bridge.exec(`CREATE TABLE ${table} (id BIGSERIAL PRIMARY KEY, name TEXT, cost DOUBLE PRECISION NOT NULL DEFAULT 0)`);
      const inserted = bridge.run(
        `INSERT INTO ${table} (name, cost) VALUES (?, ?) RETURNING id`,
        ["alpha", 1.5],
      );
      expect(inserted.changes).toBe(1);
      expect(inserted.lastInsertRowid).toBeGreaterThan(0);

      const rows = bridge.all(
        `SELECT id, name, GREATEST(0, cost - ?) AS cost FROM ${table} WHERE name = ?`,
        [0.5, "alpha"],
      );
      expect(rows.length).toBe(1);
      expect((rows[0] as { name: string }).name).toBe("alpha");
      expect(Number((rows[0] as { cost: unknown }).cost)).toBe(1);
      // COUNT(*) int8 comes back as a number after BigInt normalization.
      const counted = bridge.all(`SELECT COUNT(*) AS c FROM ${table}`);
      expect(counted[0]?.c).toBe(1);
    } finally {
      try {
        bridge.exec(`DROP TABLE IF EXISTS ${table}`);
      } catch {
        /* ignore */
      }
      bridge.close();
    }
  },
);
