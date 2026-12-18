/**
 * Database worker thread backing the synchronous PgSyncBridge.
 *
 * Receives requests over a SharedArrayBuffer (see pg-sync-bridge.ts) and runs
 * them against Bun.SQL asynchronously. One connection (`max: 1`) is used in
 * PostgreSQL mode so explicit BEGIN/COMMIT/ROLLBACK issued by the main thread
 * always share the same session.
 */
import { SQL } from "bun";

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
const READY_FAILED = 2;

interface InitMessage {
  type: "init";
  sab: SharedArrayBuffer;
  url?: string;
  adapter?: "postgres" | "sqlite";
  filename?: string;
  max?: number;
  bigint?: boolean;
}

interface BatchStatement {
  op: "all" | "run" | "exec";
  sql: string;
  params?: unknown[];
}

interface RequestMessage {
  op: "all" | "run" | "exec" | "batch";
  sql: string;
  params?: unknown[];
  statements?: BatchStatement[];
}

interface ErrorPayload {
  message: string;
  code?: string;
  name?: string;
}

/**
 * JSON replacer: PostgreSQL int8/numeric values may arrive as BigInt (with
 * `bigint: true`) or strings. BigInts in the safe integer range become plain
 * numbers (COUNT, ids, int aggregates); larger ones stay strings.
 */
function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") {
    if (
      value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return Number(value);
    }
    return value.toString();
  }
  return value;
}

function errorPayload(err: unknown): ErrorPayload {
  if (err && typeof err === "object") {
    const e = err as {
      message?: unknown;
      code?: unknown;
      errno?: unknown;
      name?: unknown;
    };
    const code = e.code ?? e.errno;
    return {
      message: typeof e.message === "string" ? e.message : String(err),
      ...(typeof code === "string" && code ? { code } : {}),
      ...(typeof e.name === "string" && e.name ? { name: e.name } : {}),
    };
  }
  return { message: String(err) };
}

function toFiniteNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizeRowId(value: unknown): number | string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (typeof value === "number" || typeof value === "string") return value;
  return String(value);
}

async function execute(
  db: SQL,
  req: RequestMessage,
): Promise<Record<string, unknown>> {
  if (req.op === "batch") {
    const results: Record<string, unknown>[] = [];
    await db.unsafe("BEGIN");
    try {
      for (const statement of req.statements ?? []) {
        results.push(
          await execute(db, {
            op: statement.op,
            sql: statement.sql,
            params: statement.params ?? [],
          }),
        );
      }
      await db.unsafe("COMMIT");
    } catch (err) {
      try {
        await db.unsafe("ROLLBACK");
      } catch {
        /* ignore rollback failure, rethrow original */
      }
      throw err;
    }
    return { ok: true, rows: results };
  }
  if (req.op === "exec") {
    // No values => multi-statement simple query is allowed.
    const res = await db.unsafe(req.sql);
    const meta = res as unknown as {
      count?: unknown;
      affectedRows?: unknown;
      lastInsertRowid?: unknown;
    };
    return {
      ok: true,
      rows: [],
      count: toFiniteNumber(meta?.count),
      affectedRows: toFiniteNumber(meta?.affectedRows),
      lastInsertRowid: normalizeRowId(meta?.lastInsertRowid),
    };
  }

  const params = Array.isArray(req.params) ? req.params : [];
  const res: unknown =
    params.length > 0 ? await db.unsafe(req.sql, params) : await db.unsafe(req.sql);
  const rows = Array.isArray(res) ? Array.from(res as unknown[]) : [];
  const meta = res as {
    count?: unknown;
    affectedRows?: unknown;
    lastInsertRowid?: unknown;
  };
  const count = toFiniteNumber(meta?.count ?? rows.length);
  const affectedRows = toFiniteNumber(
    meta?.affectedRows ?? (req.op === "run" ? count : 0),
  );
  return {
    ok: true,
    rows,
    count,
    affectedRows,
    lastInsertRowid: normalizeRowId(meta?.lastInsertRowid),
  };
}

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
};

scope.onmessage = (event: MessageEvent) => {
  const msg = event.data as InitMessage | undefined;
  if (!msg || msg.type !== "init") return;
  void runWorker(msg);
};

async function runWorker(msg: InitMessage): Promise<void> {
  const sab = msg.sab;
  const ctrl = new Int32Array(sab, 0, HEADER_BYTES / 4);
  const data = new Uint8Array(sab, HEADER_BYTES);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let sql: SQL | null = null;

  const writeResponse = (resp: unknown): void => {
    let bytes = encoder.encode(JSON.stringify(resp, jsonReplacer));
    if (bytes.length > data.length) {
      // Never overflow the shared buffer: report an error instead.
      bytes = encoder.encode(
        JSON.stringify({
          ok: false,
          error: {
            message: `database response (${bytes.length} bytes) exceeds shared bridge buffer (${data.length} bytes)`,
          },
        }),
      );
    }
    data.set(bytes, 0);
    Atomics.store(ctrl, H_RESP_LEN, bytes.length);
    const ok = (resp as { ok?: boolean } | null)?.ok !== false;
    Atomics.store(ctrl, H_ERROR, ok ? 0 : 1);
  };

  try {
    const adapter = msg.adapter ?? "postgres";
    if (adapter === "sqlite") {
      // bigint matches the PostgreSQL adapter's normalization path so the
      // bridge tests exercise BigInt -> number/string conversion too.
      sql = new SQL({
        adapter: "sqlite",
        filename: msg.filename || ":memory:",
        bigint: msg.bigint ?? true,
      });
    } else {
      sql = new SQL({
        url: msg.url ?? "",
        max: msg.max ?? 1,
        bigint: msg.bigint ?? true,
      });
    }
    // Force the connection open so startup fails fast with a useful error.
    await sql.unsafe("SELECT 1");
  } catch (err) {
    writeResponse({ ok: false, error: errorPayload(err) });
    Atomics.store(ctrl, H_READY, READY_FAILED);
    Atomics.notify(ctrl, H_READY);
    try {
      await sql?.close();
    } catch {
      /* ignore */
    }
    return;
  }

  Atomics.store(ctrl, H_READY, READY_OK);
  Atomics.notify(ctrl, H_READY);

  const db = sql;
  try {
    while (true) {
      let state = Atomics.load(ctrl, H_STATE);
      while (state === STATE_IDLE) {
        Atomics.wait(ctrl, H_STATE, STATE_IDLE);
        state = Atomics.load(ctrl, H_STATE);
      }
      if (state === STATE_CLOSE) break;
      if (state !== STATE_REQUEST) {
        // Defensive: unexpected state; yield instead of spinning.
        await Bun.sleep(0);
        continue;
      }

      const reqLen = Atomics.load(ctrl, H_REQ_LEN);
      const text = decoder.decode(data.slice(0, reqLen));
      let resp: unknown;
      try {
        const req = JSON.parse(text) as RequestMessage;
        resp = await execute(db, req);
      } catch (err) {
        resp = { ok: false, error: errorPayload(err) };
      }

      writeResponse(resp);
      Atomics.store(ctrl, H_STATE, STATE_RESPONSE);
      Atomics.notify(ctrl, H_STATE);

      // Wait until the main thread consumes the response (state -> idle).
      while (Atomics.load(ctrl, H_STATE) === STATE_RESPONSE) {
        Atomics.wait(ctrl, H_STATE, STATE_RESPONSE);
      }
      if (Atomics.load(ctrl, H_STATE) === STATE_CLOSE) break;
    }
  } finally {
    try {
      await db.close();
    } catch {
      /* ignore */
    }
    Atomics.store(ctrl, H_CLOSED, 1);
    Atomics.notify(ctrl, H_CLOSED);
  }
}
