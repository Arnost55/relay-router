import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";

import { config } from "../src/config";
import { db } from "../src/db";
import * as store from "../src/store";
import { adminOps, backupCreateErrorStatus } from "../src/routes/admin-ops";
import {
  BackupError,
  checkDatabaseWritable,
  createBackup,
  deleteBackup,
  isValidBackupName,
  listBackups,
  PG_WRITE_PROBE_SQL,
  probePostgresWritable,
} from "../src/backup";

const BACKUP_NAME_RE = /^relay-[0-9TZ-]+-[a-z0-9]+\.sqlite$/;

function cleanupBackups(): void {
  for (const entry of listBackups()) {
    try {
      deleteBackup(entry.file);
    } catch {
      /* ignore */
    }
  }
}

function insertLog(marker: string): number {
  return store.insertLog({
    method: "POST",
    path: "/v1/messages",
    model: marker,
    upstreamModel: marker,
    provider: "prov-backup",
    status: 200,
    ok: true,
    latencyMs: 12,
    stream: false,
    inputTokens: 1,
    outputTokens: 1,
  });
}

describe("online SQLite backups", () => {
  afterEach(() => {
    cleanupBackups();
    delete process.env.BACKUP_RETENTION_COUNT;
  });

  test("createBackup writes a verified consistent snapshot under DATA_DIR/backups", () => {
    const marker = `backup-marker-${crypto.randomUUID()}`;
    const logId = insertLog(marker);

    const meta = createBackup({ label: "unit-test" });
    expect(meta.file).toMatch(BACKUP_NAME_RE);
    expect(meta.path).toBe(`backups/${meta.file}`);
    expect(meta.integrity).toBe("ok");
    expect(meta.label).toBe("unit-test");
    expect(meta.sizeBytes).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(meta.createdAt))).toBe(false);
    // No absolute path leaks through the metadata.
    expect(meta.path.includes(config.dataDir)).toBe(false);
    expect(meta.file.includes(config.dataDir)).toBe(false);

    const fullPath = join(config.dataDir, "backups", meta.file);
    expect(existsSync(fullPath)).toBe(true);

    const snapshot = new Database(fullPath, { readonly: true });
    try {
      const integrity = snapshot.query("PRAGMA integrity_check").get() as {
        integrity_check: string;
      };
      expect(integrity.integrity_check).toBe("ok");
      // The snapshot is a consistent copy of the live database including the
      // row inserted just before the backup.
      const row = snapshot
        .query<{ model: string }, [number]>("SELECT model FROM logs WHERE id = ?")
        .get(logId);
      expect(row?.model).toBe(marker);
    } finally {
      snapshot.close();
    }

    // Backup must not disturb the live database.
    expect(
      db.query<{ model: string }, [number]>("SELECT model FROM logs WHERE id = ?").get(logId)
        ?.model,
    ).toBe(marker);
  });

  test("listBackups returns safe metadata newest-first and deleteBackup removes files", async () => {
    const first = createBackup();
    await Bun.sleep(5);
    const second = createBackup();
    await Bun.sleep(5);
    const third = createBackup();

    const listed = listBackups();
    expect(listed.map((b) => b.file)).toEqual([third.file, second.file, first.file]);
    for (const entry of listed) {
      expect(entry.path).toBe(`backups/${entry.file}`);
      expect(entry.path.startsWith("backups/")).toBe(true);
      expect(entry.sizeBytes).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(entry.createdAt))).toBe(false);
    }

    expect(deleteBackup(second.file)).toBe(true);
    expect(deleteBackup(second.file)).toBe(false);
    expect(existsSync(join(config.dataDir, "backups", second.file))).toBe(false);
    expect(listBackups().map((b) => b.file)).toEqual([third.file, first.file]);
  });

  test("retention keeps BACKUP_RETENTION_COUNT newest snapshots", async () => {
    process.env.BACKUP_RETENTION_COUNT = "2";
    const created = [];
    for (let i = 0; i < 4; i++) {
      created.push(createBackup());
      await Bun.sleep(5);
    }
    const listed = listBackups();
    expect(listed.length).toBe(2);
    expect(listed.map((b) => b.file)).toEqual([created[3]!.file, created[2]!.file]);
    expect(existsSync(join(config.dataDir, "backups", created[0]!.file))).toBe(false);
    expect(existsSync(join(config.dataDir, "backups", created[1]!.file))).toBe(false);
  });

  test("backup names reject path traversal and non-backup files", () => {
    expect(isValidBackupName("relay-2025-01-01T00-00-00-000Z-abc123.sqlite")).toBe(true);
    for (const bad of [
      "",
      ".",
      "..",
      "../router.db",
      "..\\router.db",
      "backups/relay-a.sqlite",
      "sub/relay-a.sqlite",
      "relay-../router.sqlite",
      "relay-a.sqlite.tmp",
      "relay-a.db",
      "router.db",
      "evil.sqlite;drop",
    ]) {
      expect(isValidBackupName(bad)).toBe(false);
    }

    expect(() => deleteBackup("../router.db")).toThrow(BackupError);
    expect(() => deleteBackup("..\\router.db")).toThrow(BackupError);
    expect(() => deleteBackup("not-a-backup.txt")).toThrow(BackupError);
    // The live database is untouched.
    expect(existsSync(config.dbPath)).toBe(true);
  });

  test("checkDatabaseWritable reports ok normally and false when database is read-only", () => {
    const ok = checkDatabaseWritable();
    expect(ok.ok).toBe(true);
    expect(ok.error).toBeUndefined();

    db.exec("PRAGMA query_only = ON");
    try {
      const blocked = checkDatabaseWritable();
      expect(blocked.ok).toBe(false);
      expect(typeof blocked.error).toBe("string");
      expect(blocked.error!.length).toBeGreaterThan(0);
    } finally {
      db.exec("PRAGMA query_only = OFF");
    }

    expect(checkDatabaseWritable().ok).toBe(true);
  });

  test("PostgreSQL write probe uses BEGIN READ WRITE and always rolls back", () => {
    expect(PG_WRITE_PROBE_SQL).toBe("BEGIN READ WRITE");

    const calls: string[] = [];
    const ok = probePostgresWritable((sql) => {
      calls.push(sql);
    });
    expect(ok.ok).toBe(true);
    expect(calls).toEqual(["BEGIN READ WRITE", "ROLLBACK"]);

    // A read-only standby/role rejects BEGIN READ WRITE.
    const failedCalls: string[] = [];
    const failed = probePostgresWritable((sql) => {
      failedCalls.push(sql);
      if (sql === PG_WRITE_PROBE_SQL) {
        throw new Error("cannot execute BEGIN READ WRITE in a read-only transaction");
      }
    });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("read-only");
    expect(failedCalls).toEqual([PG_WRITE_PROBE_SQL]);

    // If ROLLBACK fails after BEGIN succeeded, a best-effort second ROLLBACK
    // is attempted and the probe reports failure without throwing.
    const rollbackCalls: string[] = [];
    const rollbackFailed = probePostgresWritable((sql) => {
      rollbackCalls.push(sql);
      if (sql === "ROLLBACK") throw new Error("rollback failed");
    });
    expect(rollbackFailed.ok).toBe(false);
    expect(rollbackCalls).toEqual([
      PG_WRITE_PROBE_SQL,
      "ROLLBACK",
      "ROLLBACK",
    ]);
  });

  test("unsupported backup errors map to HTTP 501", () => {
    expect(
      backupCreateErrorStatus(new BackupError("unsupported", "not in PG")),
    ).toBe(501);
    expect(
      backupCreateErrorStatus(new BackupError("invalid_label", "bad label")),
    ).toBe(400);
    expect(backupCreateErrorStatus(new Error("boom"))).toBe(500);
  });
});

describe("admin backup API", () => {
  const app = new Hono();
  app.route("/admin", adminOps);
  const auth = () => ({ "x-api-key": config.masterKey });

  afterEach(() => {
    cleanupBackups();
  });

  test("requires admin authentication", async () => {
    expect((await app.request("/admin/backups")).status).toBe(401);
    expect((await app.request("/admin/backups", { method: "POST" })).status).toBe(401);
    expect(
      (await app.request("/admin/backups/relay-x.sqlite", { method: "DELETE" })).status,
    ).toBe(401);
    expect(
      (await app.request("/admin/backups", { headers: { "x-api-key": "wrong" } })).status,
    ).toBe(401);
  });

  test("GET/POST/DELETE round-trip with no absolute paths exposed", async () => {
    const empty = await app.request("/admin/backups", { headers: auth() });
    expect(empty.status).toBe(200);
    const emptyBody = (await empty.json()) as any;
    expect(emptyBody.ok).toBe(true);
    expect(emptyBody.dir).toBe("backups");
    expect(emptyBody.backups).toEqual([]);

    const created = await app.request("/admin/backups", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: "admin-api" }),
    });
    expect(created.status).toBe(200);
    const createdText = await created.text();
    expect(createdText.includes(config.dataDir)).toBe(false);
    const createdBody = JSON.parse(createdText) as any;
    expect(createdBody.ok).toBe(true);
    expect(createdBody.backup.integrity).toBe("ok");
    expect(createdBody.backup.file).toMatch(BACKUP_NAME_RE);
    expect(createdBody.backup.label).toBe("admin-api");

    const createdWithoutBody = await app.request("/admin/backups", {
      method: "POST",
      headers: auth(),
    });
    expect(createdWithoutBody.status).toBe(200);
    const second = (await createdWithoutBody.json()) as any;
    expect(second.ok).toBe(true);
    expect(second.backup.label).toBeUndefined();

    const listed = await app.request("/admin/backups", { headers: auth() });
    const listedBody = (await listed.json()) as any;
    expect(listedBody.backups.length).toBe(2);
    expect(
      listedBody.backups.some((b: any) => b.file === createdBody.backup.file),
    ).toBe(true);

    const removed = await app.request(
      `/admin/backups/${encodeURIComponent(createdBody.backup.file)}`,
      { method: "DELETE", headers: auth() },
    );
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as any).ok).toBe(true);

    const missing = await app.request(
      `/admin/backups/${encodeURIComponent(createdBody.backup.file)}`,
      { method: "DELETE", headers: auth() },
    );
    expect(missing.status).toBe(404);
  });

  test("rejects invalid names and labels", async () => {
    const badDelete = await app.request("/admin/backups/not-a-backup.txt", {
      method: "DELETE",
      headers: auth(),
    });
    expect(badDelete.status).toBe(400);

    const traversal = await app.request("/admin/backups/..%2Frouter.db", {
      method: "DELETE",
      headers: auth(),
    });
    expect(traversal.status).toBe(400);
    expect(existsSync(config.dbPath)).toBe(true);

    const badLabel = await app.request("/admin/backups", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ label: 123 }),
    });
    expect(badLabel.status).toBe(400);

    const badJson = await app.request("/admin/backups", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: "{not json",
    });
    expect(badJson.status).toBe(400);
  });
});
