import { Database } from "bun:sqlite";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { config } from "./config";
import { db } from "./db";

/**
 * Online SQLite backup / restore helpers.
 *
 * Backups are consistent snapshots taken with `VACUUM INTO` while the server
 * keeps running (SQLite reads the source inside a single read transaction).
 * Note: like every other bun:sqlite call in this codebase these functions are
 * synchronous and block the event loop for the duration of the copy; for a
 * multi-hundred-MB database prefer triggering a backup during a quiet window
 * (or from scripts/backup.ts with the server stopped).
 *
 * Restore is intentionally manual (stop the process, replace router.db with the
 * snapshot, remove stale -wal/-shm files, start again). The admin API only
 * creates, lists and deletes snapshots.
 */

export const BACKUPS_DIR_NAME = "backups";
export const DEFAULT_BACKUP_RETENTION_COUNT = 7;

const BACKUP_FILE_RE = /^relay-[A-Za-z0-9._-]+\.sqlite$/;

export class BackupError extends Error {
  readonly code:
    | "invalid_name"
    | "invalid_label"
    | "create_failed"
    | "unsupported";
  constructor(code: BackupError["code"], message: string) {
    super(message);
    this.name = "BackupError";
    this.code = code;
  }
}

export interface BackupMetadata {
  /** Basename inside DATA_DIR/backups (never an absolute path). */
  file: string;
  /** API-friendly relative path (`backups/<file>`). */
  path: string;
  sizeBytes: number;
  createdAt: string;
  integrity: "ok";
  label?: string;
}

export interface BackupOptions {
  label?: string;
}

function backupsDir(): string {
  return join(config.dataDir, BACKUPS_DIR_NAME);
}

function ensureBackupsDir(): string {
  const dir = backupsDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort (e.g. Windows / non-POSIX mounts) */
  }
  return dir;
}

/** Number of snapshots to keep; 0 (or negative) disables automatic pruning. */
export function backupRetentionCount(): number {
  const raw = (process.env.BACKUP_RETENTION_COUNT ?? "").trim();
  if (raw === "") return DEFAULT_BACKUP_RETENTION_COUNT;
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_BACKUP_RETENTION_COUNT;
  return Math.max(0, Math.trunc(value));
}

/** Strict validation: a backup name must be a plain basename of our pattern. */
export function isValidBackupName(name: string): boolean {
  if (typeof name !== "string" || !name) return false;
  if (name !== basename(name)) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("..")) {
    return false;
  }
  return BACKUP_FILE_RE.test(name);
}

function resolveBackupPath(name: string): string {
  if (!isValidBackupName(name)) {
    throw new BackupError("invalid_name", "invalid backup name");
  }
  const dir = resolve(backupsDir());
  const target = resolve(join(dir, name));
  if (dirname(target) !== dir) {
    throw new BackupError("invalid_name", "invalid backup name");
  }
  return target;
}

function sanitizeTimestamp(iso: string): string {
  // 2025-01-02T03:04:05.678Z -> 2025-01-02T03-04-05-678Z
  return iso.replace(/[:.]/g, "-");
}

function verifySnapshot(path: string): void {
  let handle: Database | null = null;
  try {
    handle = new Database(path, { readonly: true });
    // quick_check catches structural corruption with a much smaller scan than
    // the full integrity_check on large snapshots.
    const rows = handle.query("PRAGMA quick_check").all() as {
      quick_check?: string;
    }[];
    const status = rows[0]?.quick_check ?? "";
    if (String(status).toLowerCase() !== "ok") {
      throw new BackupError(
        "create_failed",
        `backup failed quick_check: ${String(status).slice(0, 200)}`,
      );
    }
  } finally {
    try {
      handle?.close();
    } catch {
      /* ignore */
    }
  }
}

export interface BackupListEntry {
  file: string;
  path: string;
  sizeBytes: number;
  createdAt: string;
}

/** Safe metadata for every snapshot, newest first. Never exposes DATA_DIR. */
export function listBackups(): BackupListEntry[] {
  // PostgreSQL snapshots are managed outside the app (pg_dump / PITR).
  if (db.dialect === "postgres") return [];
  const dir = backupsDir();
  if (!existsSync(dir)) return [];
  const entries: BackupListEntry[] = [];
  for (const name of readdirSync(dir)) {
    if (!isValidBackupName(name)) continue;
    try {
      const stat = lstatSync(join(dir, name));
      // Never follow symlinks out of the backups directory.
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      entries.push({
        file: name,
        path: `${BACKUPS_DIR_NAME}/${name}`,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString(),
      });
    } catch {
      /* racing delete: skip */
    }
  }
  // File names embed a fixed-width ISO timestamp, so name order is creation
  // order even when mtimes collide at filesystem timestamp resolution.
  entries.sort((a, b) => b.file.localeCompare(a.file));
  return entries;
}

/**
 * Delete one snapshot. Invalid names (traversal, wrong extension, nested path)
 * throw BackupError("invalid_name"); a missing file returns false.
 */
export function deleteBackup(name: string): boolean {
  const target = resolveBackupPath(name);
  // Online backup files do not exist in PostgreSQL mode.
  if (db.dialect === "postgres") return false;
  if (!existsSync(target)) return false;
  try {
    unlinkSync(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

function pruneOldBackups(keep: number): void {
  if (keep <= 0) return;
  const entries = listBackups();
  for (const entry of entries.slice(keep)) {
    try {
      deleteBackup(entry.file);
    } catch {
      /* best effort retention */
    }
  }
}

/**
 * Create a consistent online snapshot under DATA_DIR/backups.
 * Writes to a temp name, verifies `PRAGMA integrity_check`, then renames into
 * place so a partial/unsafe file is never listed as a backup.
 */
export function createBackup(options: BackupOptions = {}): BackupMetadata {
  let label: string | undefined;
  if (options.label !== undefined) {
    if (typeof options.label !== "string" || options.label.length > 120) {
      throw new BackupError("invalid_label", "label must be a short string");
    }
    const trimmed = options.label.trim();
    if (trimmed) label = trimmed;
  }

  if (db.dialect === "postgres") {
    throw new BackupError(
      "unsupported",
      "online SQLite backups are not available in PostgreSQL mode; use pg_dump or your database service's managed backup/PITR",
    );
  }

  const dir = ensureBackupsDir();
  const createdAt = new Date().toISOString();
  const stamp = sanitizeTimestamp(createdAt);
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 10);
  const file = `relay-${stamp}-${random}.sqlite`;
  if (!isValidBackupName(file)) {
    throw new BackupError("create_failed", "generated invalid backup name");
  }
  const finalPath = join(dir, file);
  const tempPath = join(dir, `.${file}.tmp`);
  if (existsSync(finalPath)) {
    throw new BackupError("create_failed", "backup destination already exists");
  }
  try {
    if (existsSync(tempPath)) unlinkSync(tempPath);
  } catch {
    /* ignore */
  }

  try {
    // VACUUM INTO writes a compacted, transactionally consistent copy.
    db.exec(`VACUUM INTO '${tempPath.replace(/'/g, "''")}'`);
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      /* best effort */
    }
    verifySnapshot(tempPath);
    renameSync(tempPath, finalPath);
    try {
      chmodSync(finalPath, 0o600);
    } catch {
      /* best effort */
    }
  } catch (err) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      /* ignore */
    }
    if (err instanceof BackupError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new BackupError("create_failed", `backup failed: ${message}`);
  }

  pruneOldBackups(backupRetentionCount());

  const sizeBytes = statSync(finalPath).size;
  return {
    file,
    path: `${BACKUPS_DIR_NAME}/${file}`,
    sizeBytes,
    createdAt,
    integrity: "ok",
    ...(label ? { label } : {}),
  };
}

export interface WritableCheck {
  ok: boolean;
  error?: string;
}

/**
 * PostgreSQL write probe: `BEGIN READ WRITE` fails on a read-only standby or
 * a read-only role, unlike plain `BEGIN` which succeeds on standbys. The
 * transaction is always rolled back so no data is written.
 */
export const PG_WRITE_PROBE_SQL = "BEGIN READ WRITE";

export function probePostgresWritable(
  exec: (sql: string) => void,
): WritableCheck {
  let inTransaction = false;
  try {
    exec(PG_WRITE_PROBE_SQL);
    inTransaction = true;
    exec("ROLLBACK");
    inTransaction = false;
    return { ok: true };
  } catch (err) {
    if (inTransaction) {
      try {
        exec("ROLLBACK");
      } catch {
        /* ignore */
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Readiness probe: can we take a write lock (not busy / not read-only) and is
 * DATA_DIR writable? Uses BEGIN IMMEDIATE + ROLLBACK so no data is changed.
 */
export function checkDatabaseWritable(): WritableCheck {
  if (db.dialect === "postgres") {
    // PostgreSQL probe: a read-write transaction (BEGIN READ WRITE + ROLLBACK)
    // verifies the connection accepts writes without modifying data. No local
    // DATA_DIR or SQLite PRAGMAs are involved.
    return probePostgresWritable((sql) => db.exec(sql));
  }
  let inTransaction = false;
  // Probe must fail fast: the connection-wide busy_timeout (5s) would otherwise
  // block the event loop behind a concurrent writer.
  let previousBusyTimeout = "5000";
  try {
    const row = db
      .query<{ timeout: number }, []>("PRAGMA busy_timeout")
      .get();
    if (row && Number.isFinite(row.timeout)) {
      previousBusyTimeout = String(row.timeout);
    }
    db.exec("PRAGMA busy_timeout = 0");
  } catch {
    /* keep the existing timeout */
  }
  try {
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    db.exec("ROLLBACK");
    inTransaction = false;
  } catch (err) {
    if (inTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
    }
    try {
      db.exec(`PRAGMA busy_timeout = ${Number(previousBusyTimeout) || 5000}`);
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    db.exec(
      `PRAGMA busy_timeout = ${Number(previousBusyTimeout) || 5000}`,
    );
  } catch {
    /* ignore */
  }
  try {
    accessSync(config.dataDir, fsConstants.W_OK);
  } catch (err) {
    return {
      ok: false,
      error: `DATA_DIR is not writable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true };
}
