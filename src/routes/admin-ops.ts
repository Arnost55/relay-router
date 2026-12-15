import { Hono } from "hono";
import { adminAuth } from "../auth";
import {
  BACKUPS_DIR_NAME,
  BackupError,
  backupRetentionCount,
  createBackup,
  deleteBackup,
  isValidBackupName,
  listBackups,
} from "../backup";

/**
 * Admin operational endpoints (online backups). Mounted under /admin and
 * protected by the same admin session / master-key auth as the rest of /admin.
 */
export const adminOps = new Hono();

adminOps.use("*", adminAuth);

adminOps.get("/backups", (c) => {
  return c.json({
    ok: true,
    backups: listBackups(),
    dir: BACKUPS_DIR_NAME,
    retentionCount: backupRetentionCount(),
    // Restore is intentionally manual: never swap the live database from an
    // online process. Stop the server, keep a copy of the current files, then
    // replace router.db with the snapshot and delete router.db-wal/-shm.
    restoreHint:
      "Stop the relay process, copy DATA_DIR/backups/<file> over DATA_DIR/router.db, remove router.db-wal and router.db-shm, then start relay.",
  });
});

adminOps.post("/backups", async (c) => {
  const raw = await c.req.text().catch(() => "");
  let label: string | undefined;
  if (raw.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return c.json({ ok: false, error: { message: "invalid body" } }, 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ ok: false, error: { message: "invalid body" } }, 400);
    }
    const value = (parsed as Record<string, unknown>).label;
    if (value !== undefined && value !== null) {
      if (typeof value !== "string") {
        return c.json(
          { ok: false, error: { message: "label must be a string" } },
          400,
        );
      }
      label = value;
    }
  }
  try {
    const backup = createBackup({ label });
    return c.json({ ok: true, backup });
  } catch (err) {
    if (err instanceof BackupError && err.code === "invalid_label") {
      return c.json({ ok: false, error: { message: err.message } }, 400);
    }
    console.error(
      "[router] backup failed:",
      err instanceof Error ? err.message : err,
    );
    return c.json(
      {
        ok: false,
        error: {
          message: err instanceof Error ? err.message : "backup failed",
        },
      },
      500,
    );
  }
});

adminOps.delete("/backups/:name", (c) => {
  const name = c.req.param("name");
  if (!isValidBackupName(name)) {
    return c.json({ ok: false, error: { message: "invalid backup name" } }, 400);
  }
  try {
    const removed = deleteBackup(name);
    if (!removed) {
      return c.json({ ok: false, error: { message: "backup not found" } }, 404);
    }
    return c.json({ ok: true, deleted: name });
  } catch (err) {
    if (err instanceof BackupError && err.code === "invalid_name") {
      return c.json(
        { ok: false, error: { message: "invalid backup name" } },
        400,
      );
    }
    console.error(
      "[router] backup delete failed:",
      err instanceof Error ? err.message : err,
    );
    return c.json(
      {
        ok: false,
        error: {
          message: err instanceof Error ? err.message : "delete failed",
        },
      },
      500,
    );
  }
});
