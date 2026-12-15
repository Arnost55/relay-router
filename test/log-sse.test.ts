import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

const store = await import("../src/store");
const { admin, closeLogStreams } = await import("../src/routes/admin");

const app = new Hono();
app.route("/admin", admin);
const auth = { "x-api-key": "test-key" };

function insertLog(model: string, status = 200): number {
  return store.insertLog({
    method: "POST",
    path: "/v1/messages",
    model,
    upstreamModel: model,
    provider: "sse-test",
    status,
    ok: status < 400,
    latencyMs: 1,
    stream: false,
    inputTokens: 0,
    outputTokens: 0,
  });
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${ms}ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

interface SseFrame {
  event: string;
  id?: number;
  retry?: number;
  data: any;
}

class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private queue: SseFrame[] = [];
  private done = false;

  constructor(response: Response) {
    this.reader = response.body!.getReader();
  }

  private extract(): SseFrame[] {
    const frames: SseFrame[] = [];
    while (true) {
      const index = this.buffer.indexOf("\n\n");
      if (index < 0) break;
      const block = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      if (!block.trim()) continue;
      const frame: SseFrame = { event: "", data: null };
      for (const rawLine of block.split("\n")) {
        const line = rawLine.replace(/\r$/, "");
        if (line.startsWith("event:")) frame.event = line.slice(6).trim();
        else if (line.startsWith("id:")) frame.id = Number(line.slice(3).trim());
        else if (line.startsWith("retry:"))
          frame.retry = Number(line.slice(6).trim());
        else if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          try {
            frame.data = JSON.parse(data);
          } catch {
            frame.data = data;
          }
        }
      }
      frames.push(frame);
    }
    return frames;
  }

  async next(timeoutMs = 3000): Promise<SseFrame | null> {
    if (this.queue.length) return this.queue.shift()!;
    if (this.done) return null;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      const result = await withDeadline(this.reader.read(), remaining);
      if (result.done) {
        this.done = true;
        this.queue.push(...this.extract());
        return this.queue.shift() ?? null;
      }
      this.buffer += this.decoder.decode(result.value, { stream: true });
      const frames = this.extract();
      if (frames.length) {
        this.queue.push(...frames);
        return this.queue.shift()!;
      }
    }
  }

  async cancel(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

async function readUntilReady(
  reader: SseReader,
  timeoutMs = 3000,
): Promise<{ ready: SseFrame; logs: SseFrame[] }> {
  const logs: SseFrame[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frame = await reader.next(Math.max(1, deadline - Date.now()));
    if (!frame) break;
    if (frame.event === "ready") return { ready: frame, logs };
    if (frame.event === "log") logs.push(frame);
  }
  throw new Error("did not receive ready frame");
}

async function nextLogFrame(
  reader: SseReader,
  timeoutMs = 4000,
): Promise<SseFrame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frame = await reader.next(Math.max(1, deadline - Date.now()));
    if (!frame) break;
    if (frame.event === "log") return frame;
  }
  throw new Error("did not receive log frame");
}

afterEach(() => {
  closeLogStreams();
});

describe("GET /admin/logs/stream reconnect semantics", () => {
  test("requires admin authentication", async () => {
    const res = await app.request("/admin/logs/stream");
    expect(res.status).toBe(401);
  });

  test("backfills rows missed while disconnected and then streams live events once", async () => {
    const marker = crypto.randomUUID();
    // Ensure a non-zero cursor (a fresh isolated DB starts at id 0).
    insertLog(`cursor-seed-${marker}`);
    const cursor = store.maxLogId();
    const missedIds = [
      insertLog(`missed-1-${marker}`),
      insertLog(`missed-2-${marker}`),
      insertLog(`missed-3-${marker}`),
    ];

    const res = await app.request(`/admin/logs/stream?after=${cursor}`, {
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control") || "").toContain("no-store");

    const reader = new SseReader(res);
    try {
      const { ready, logs } = await readUntilReady(reader);
      expect(ready.retry).toBe(3000);
      expect(ready.data.lastId).toBe(missedIds[missedIds.length - 1]!);
      expect(logs.map((frame) => frame.id)).toEqual(missedIds);
      expect(logs.map((frame) => frame.data.model)).toEqual([
        `missed-1-${marker}`,
        `missed-2-${marker}`,
        `missed-3-${marker}`,
      ]);
      // SSE ids must be present so EventSource can send Last-Event-ID.
      expect(logs.every((frame) => typeof frame.id === "number")).toBe(true);

      const liveId = insertLog(`live-${marker}`);
      const live = await nextLogFrame(reader);
      expect(live.id).toBe(liveId);
      expect(live.data.model).toBe(`live-${marker}`);

      const seen = [...logs.map((frame) => frame.id), live.id];
      expect(new Set(seen).size).toBe(seen.length);
    } finally {
      await reader.cancel();
    }
  });

  test("uses Last-Event-ID when the after query is absent", async () => {
    const cursor = store.maxLogId();
    const marker = crypto.randomUUID();
    const missedIds = [
      insertLog(`header-missed-1-${marker}`),
      insertLog(`header-missed-2-${marker}`),
    ];

    const res = await app.request("/admin/logs/stream", {
      headers: { ...auth, "Last-Event-ID": String(cursor) },
    });
    expect(res.status).toBe(200);
    const reader = new SseReader(res);
    try {
      const { logs } = await readUntilReady(reader);
      expect(logs.map((frame) => frame.id)).toEqual(missedIds);
    } finally {
      await reader.cancel();
    }
  });

  test("prefers a valid after query over Last-Event-ID", async () => {
    const cursor = store.maxLogId();
    const marker = crypto.randomUUID();
    const firstId = insertLog(`query-first-${marker}`);
    const secondId = insertLog(`query-second-${marker}`);

    const res = await app.request(`/admin/logs/stream?after=${cursor}`, {
      // If the header won, only the second row would be replayed.
      headers: { ...auth, "Last-Event-ID": String(firstId) },
    });
    expect(res.status).toBe(200);
    const reader = new SseReader(res);
    try {
      const { logs } = await readUntilReady(reader);
      expect(logs.map((frame) => frame.id)).toEqual([firstId, secondId]);
    } finally {
      await reader.cancel();
    }
  });

  test("ignores invalid cursors safely and falls back to Last-Event-ID", async () => {
    const cursor = store.maxLogId();
    const marker = crypto.randomUUID();
    const missedId = insertLog(`invalid-query-missed-${marker}`);

    const res = await app.request(
      "/admin/logs/stream?after=not-a-number",
      { headers: { ...auth, "Last-Event-ID": String(cursor) } },
    );
    expect(res.status).toBe(200);
    const reader = new SseReader(res);
    try {
      const { logs } = await readUntilReady(reader);
      expect(logs.map((frame) => frame.id)).toEqual([missedId]);
    } finally {
      await reader.cancel();
    }
  });

  test("ignores invalid query and header cursors without crashing", async () => {
    const marker = crypto.randomUUID();
    const before = store.maxLogId();
    insertLog(`ignored-old-${marker}`);

    const res = await app.request(
      "/admin/logs/stream?after=-5",
      { headers: { ...auth, "Last-Event-ID": "garbage" } },
    );
    expect(res.status).toBe(200);
    const reader = new SseReader(res);
    try {
      const { ready, logs } = await readUntilReady(reader);
      expect(logs).toEqual([]);
      expect(ready.data.lastId).toBeGreaterThanOrEqual(before);

      const liveId = insertLog(`ignored-live-${marker}`);
      const live = await nextLogFrame(reader);
      expect(live.id).toBe(liveId);
    } finally {
      await reader.cancel();
    }
  });
});
