/**
 * CLI helper: create an online SQLite snapshot of the relay database.
 *
 * Usage:
 *   bun run scripts/backup.ts [--label <text>]
 *   bun run scripts/backup.ts --list
 *
 * Snapshots live in DATA_DIR/backups (retention controlled by
 * BACKUP_RETENTION_COUNT, default 7). Safe to run while the server is up.
 */
import {
  BackupError,
  backupRetentionCount,
  createBackup,
  listBackups,
} from "../src/backup";

function main(argv: string[]): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      [
        "Usage: bun run scripts/backup.ts [--label <text>] [--list]",
        "",
        "  --label <text>  Optional label recorded in the command output",
        "  --list          List existing snapshots as JSON",
        "",
        `Retention: BACKUP_RETENTION_COUNT (currently ${backupRetentionCount()})`,
      ].join("\n"),
    );
    return 0;
  }

  if (argv.includes("--list")) {
    console.log(JSON.stringify({ ok: true, backups: listBackups() }, null, 2));
    return 0;
  }

  let label: string | undefined;
  const labelIndex = argv.indexOf("--label");
  if (labelIndex !== -1) {
    label = argv[labelIndex + 1];
    if (label === undefined) {
      console.error("--label requires a value");
      return 2;
    }
  }

  try {
    const backup = createBackup({ label });
    console.log(JSON.stringify({ ok: true, backup }, null, 2));
    return 0;
  } catch (err) {
    const message =
      err instanceof BackupError || err instanceof Error
        ? err.message
        : String(err);
    console.error(JSON.stringify({ ok: false, error: message }));
    return 1;
  }
}

process.exit(main(process.argv.slice(2)));
