/**
 * Synchronous bridge to Bun.SQL running in a Worker thread.
 *
 * The router (store.ts / keys.ts / routes / tests) is written against the
 * synchronous bun:sqlite API. PostgreSQL is only reachable asynchronously via
 * Bun.SQL, so when DATABASE_URL selects PostgreSQL the main thread hands each
 * request to a dedicated Worker over a SharedArrayBuffer and blocks with
 * Atomics.wait until the worker writes the response back. The worker keeps a
 * single connection (`max: 1`) so BEGIN/COMMIT/ROLLBACK sequences issued by
 * the synchronous facade always execute on the same PostgreSQL session.
 */
import { stripPragmaStatements, translateSql } from "./sql-dialect";

const HEADER_BYTES = 64;
const H_STATE = 0;
const H_REQ_LEN = 1;
const H_RESP_LEN = 2;
const H_ERROR = 3;
const H_READY = 4;
const H_CLOSED = 5;
const STATE_IDLE = 0;
const STATE_REQUEST = 1;
const STATE_RESPONSE = 2;
const STATE_CLOSE = 3;
const READY_OK = 1;

const DEFAULT_DATA_CAP_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_QUERY_TIMEOUT_MS = 30_000;
const RECONNECT_INIT_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 2_000;

export interface PgBridgeOptions {
  /** PostgreSQL connection URL (postgres://user:pass@host:5432/db). */
  url?: string;
  /**
   * Adapter used by the worker. Production uses "postgres"; tests exercise the
   * same worker/bridge mechanics against Bun.SQL's in-memory SQLite adapter.
   */
  adapter?: "postgres" | "sqlite";
  /** SQLite adapter filename (used only when adapter === "sqlite"). */
  filename?: string;
  /** Connection pool size; must stay 1 so explicit transactions share a session. */
  max?: number;
  dataCapBytes?: number;
  /** Per-query timeout in milliseconds (default PG_BRIDGE_TIMEOUT_MS or 30s). */
  timeoutMs?: number;
  /** Startup/connection handshake timeout in milliseconds (default 30s). */
  initTimeoutMs?: number;
}

export interface PgRunResult {
  changes: number;
  lastInsertRowid: number;
}

interface WorkerResponse {
  ok?: boolean;
  rows?: Record<string, unknown>[];
  count?: number;
  affectedRows?: number;
  lastInsertRowid?: number | string | null;
  error?: { message?: string; code?: string; name?: string };
}

export class PgSyncBridge {
  readonly adapter: "postgres" | "sqlite";

  private readonly sab: SharedArrayBuffer;
  private readonly ctrl: Int32Array;
  private readonly data: Uint8Array;
  private readonly dataCap: number;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private readonly timeoutMs: number;
  private readonly options: PgBridgeOptions;
  private worker: Worker;
  private closed = false;
  private fatalError: Error | null = null;
  private workerError: Error | null = null;

  constructor(options: PgBridgeOptions = {}) {
    const adapter = options.adapter ?? "postgres";
    if (adapter === "postgres" && !options.url) {
      throw new Error("PgSyncBridge requires a url for the postgres adapter");
    }
    this.adapter = adapter;
    this.options = options;

    const dataCap = Math.max(
      1024,
      Math.trunc(options.dataCapBytes ?? DEFAULT_DATA_CAP_BYTES),
    );
    this.dataCap = dataCap;
    this.sab = new SharedArrayBuffer(HEADER_BYTES + dataCap);
    this.ctrl = new Int32Array(this.sab, 0, HEADER_BYTES / 4);
    this.data = new Uint8Array(this.sab, HEADER_BYTES);

    const envTimeout = Number((process.env.PG_BRIDGE_TIMEOUT_MS ?? "").trim());
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0
        ? envTimeout
        : DEFAULT_QUERY_TIMEOUT_MS);

    this.worker = this.createWorker(
      options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS,
    );
  }

  private createWorker(initTimeout: number): Worker {
    const options = this.options;
    const adapter = this.adapter;
    this.workerError = null;
    this.fatalError = null;
    Atomics.store(this.ctrl, H_STATE, STATE_IDLE);
    Atomics.store(this.ctrl, H_REQ_LEN, 0);
    Atomics.store(this.ctrl, H_RESP_LEN, 0);
    Atomics.store(this.ctrl, H_ERROR, 0);
    Atomics.store(this.ctrl, H_READY, 0);
    Atomics.store(this.ctrl, H_CLOSED, 0);

    const worker = new Worker(new URL("./pg-worker.ts", import.meta.url).href, {
      type: "module",
    });
    worker.onerror = (event: ErrorEvent) => {
      this.workerError = new Error(
        event?.message || "database worker crashed unexpectedly",
      );
    };

    worker.postMessage({
      type: "init",
      sab: this.sab,
      url: options.url ?? "",
      adapter,
      filename: options.filename ?? "",
      max: options.max ?? 1,
      bigint: true,
    });

    Atomics.wait(this.ctrl, H_READY, 0, initTimeout);
    if (Atomics.load(this.ctrl, H_READY) !== READY_OK) {
      const timedOut = Atomics.load(this.ctrl, H_READY) === 0;
      let message = timedOut
        ? `database worker did not become ready within ${initTimeout}ms`
        : "database connection failed";
      const len = Atomics.load(this.ctrl, H_RESP_LEN);
      if (len > 0) {
        try {
          const parsed = JSON.parse(
            this.decoder.decode(this.data.slice(0, len)),
          ) as WorkerResponse;
          if (parsed?.error?.message) {
            message = timedOut
              ? `${message}: ${parsed.error.message}`
              : parsed.error.message;
          }
        } catch {
          /* ignore unreadable init response */
        }
      }
      const workerError = this.workerError as Error | null;
      if (workerError) message = `${message} (${workerError.message})`;
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
      throw new Error(message);
    }
    return worker;
  }

  private fail(error: Error): void {
    if (!this.fatalError) this.fatalError = error;
    try {
      Atomics.store(this.ctrl, H_STATE, STATE_IDLE);
      Atomics.notify(this.ctrl, H_STATE);
    } catch {
      /* ignore */
    }
    try {
      this.worker.terminate();
    } catch {
      /* ignore */
    }
    if (this.closed) return;
    // Reconnect once quickly so a single timed-out query does not poison the
    // bridge for the rest of the process lifetime.
    try {
      const initTimeout = Math.min(
        this.options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS,
        RECONNECT_INIT_TIMEOUT_MS,
      );
      this.worker = this.createWorker(initTimeout);
    } catch (restartError) {
      this.fatalError =
        restartError instanceof Error
          ? new Error(`${error.message}; reconnect failed: ${restartError.message}`)
          : error;
    }
  }

  private send(request: Record<string, unknown>): WorkerResponse {
    if (this.closed) throw new Error("database connection is closed");
    if (this.fatalError) throw this.fatalError;
    if (this.workerError) {
      this.fail(this.workerError);
      throw this.workerError;
    }

    const bytes = this.encoder.encode(JSON.stringify(request));
    if (bytes.length > this.dataCap) {
      throw new Error(
        `SQL request (${bytes.length} bytes) exceeds shared bridge buffer (${this.dataCap} bytes)`,
      );
    }
    this.data.set(bytes, 0);
    Atomics.store(this.ctrl, H_REQ_LEN, bytes.length);
    Atomics.store(this.ctrl, H_RESP_LEN, 0);
    Atomics.store(this.ctrl, H_ERROR, 0);
    Atomics.store(this.ctrl, H_STATE, STATE_REQUEST);
    Atomics.notify(this.ctrl, H_STATE);

    const deadline = Date.now() + this.timeoutMs;
    while (Atomics.load(this.ctrl, H_STATE) !== STATE_RESPONSE) {
      if (this.workerError) {
        this.fail(this.workerError);
        throw this.workerError;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const err = new Error(
          `database query timed out after ${this.timeoutMs}ms: ${String(request.sql).slice(0, 200)}`,
        );
        this.fail(err);
        throw err;
      }
      Atomics.wait(this.ctrl, H_STATE, STATE_REQUEST, remaining);
    }

    const len = Atomics.load(this.ctrl, H_RESP_LEN);
    const errorFlag = Atomics.load(this.ctrl, H_ERROR);
    const text = len > 0 ? this.decoder.decode(this.data.slice(0, len)) : "";
    // Release the worker before parsing/throwing so it can take the next request.
    Atomics.store(this.ctrl, H_STATE, STATE_IDLE);
    Atomics.notify(this.ctrl, H_STATE);

    let parsed: WorkerResponse | null = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as WorkerResponse;
      } catch {
        throw new Error("invalid response from database worker");
      }
    }
    if (errorFlag || !parsed || parsed.ok === false) {
      const info = parsed?.error ?? {};
      const err = new Error(String(info.message ?? "database query failed"));
      if (info.code) (err as { code?: string }).code = info.code;
      if (info.name) err.name = info.name;
      throw err;
    }
    return parsed;
  }

  private translate(sql: string, op: "all" | "run", params: unknown[]): string {
    if (this.adapter === "sqlite") return sql;
    return translateSql(sql, { op, params });
  }

  /** Run a SELECT / RETURNING statement and return every row. */
  all(sql: string, params: unknown[] = []): Record<string, unknown>[] {
    const translated = this.translate(sql, "all", params);
    const res = this.send({ op: "all", sql: translated, params });
    return Array.isArray(res.rows) ? res.rows : [];
  }

  /** Execute a batch of statements in one transaction/worker round-trip. */
  batch(
    statements: { sql: string; params?: unknown[] }[],
  ): PgRunResult[] {
    const translated = statements.map((statement) => ({
      op: "run" as const,
      sql: this.translate(statement.sql, "run", statement.params ?? []),
      params: statement.params ?? [],
    }));
    const res = this.send({ op: "batch", sql: "", statements: translated });
    const results = Array.isArray(res.rows)
      ? (res.rows as Record<string, unknown>[])
      : [];
    return results.map((entry) => {
      const rows = Array.isArray(entry.rows)
        ? (entry.rows as Record<string, unknown>[])
        : [];
      const first = rows[0];
      const returnedId =
        first && typeof first === "object" && "id" in first
          ? Number(first.id)
          : Number.NaN;
      const metaId =
        entry.lastInsertRowid !== null && entry.lastInsertRowid !== undefined
          ? Number(entry.lastInsertRowid)
          : Number.NaN;
      const lastInsertRowid = Number.isFinite(returnedId)
        ? returnedId
        : Number.isFinite(metaId)
          ? metaId
          : 0;
      const changes = Number(entry.affectedRows ?? entry.count ?? 0);
      return {
        changes: Number.isFinite(changes) ? changes : 0,
        lastInsertRowid,
      };
    });
  }

  /** Run a DML statement and return bun:sqlite-compatible changes/last id. */
  run(sql: string, params: unknown[] = []): PgRunResult {
    const translated = this.translate(sql, "run", params);
    const res = this.send({ op: "run", sql: translated, params });
    const first = Array.isArray(res.rows)
      ? (res.rows[0] as Record<string, unknown> | undefined)
      : undefined;
    const returnedId =
      first && typeof first === "object" && "id" in first
        ? Number(first.id)
        : Number.NaN;
    const metaId =
      res.lastInsertRowid !== null && res.lastInsertRowid !== undefined
        ? Number(res.lastInsertRowid)
        : Number.NaN;
    const lastInsertRowid = Number.isFinite(returnedId)
      ? returnedId
      : Number.isFinite(metaId)
        ? metaId
        : 0;
    const changes = Number(res.affectedRows ?? res.count ?? 0);
    return {
      changes: Number.isFinite(changes) ? changes : 0,
      lastInsertRowid,
    };
  }

  /** Execute a SQL script (possibly multi-statement). PRAGMAs are skipped in PG mode. */
  exec(sql: string): void {
    const text =
      this.adapter === "postgres" ? stripPragmaStatements(sql) : sql;
    if (!text.trim()) return;
    this.send({ op: "exec", sql: text });
  }

  /** Close the worker and its database connection. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const worker = this.worker;
    if (!this.fatalError && !this.workerError) {
      try {
        Atomics.store(this.ctrl, H_STATE, STATE_CLOSE);
        Atomics.notify(this.ctrl, H_STATE);
        Atomics.wait(this.ctrl, H_CLOSED, 0, CLOSE_TIMEOUT_MS);
      } catch {
        /* ignore */
      }
    }
    try {
      worker.terminate();
    } catch {
      /* ignore */
    }
  }
}

export function createPgBridge(options: PgBridgeOptions = {}): PgSyncBridge {
  return new PgSyncBridge(options);
}
