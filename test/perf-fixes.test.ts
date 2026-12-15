import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { db } from "../src/db";
import * as store from "../src/store";
import {
  createApiKey,
  checkBudget,
  invalidateBudgetCache,
  revokeApiKey,
} from "../src/keys";
import { config } from "../src/config";
import {
  resetWebSearchCache,
  executeWebSearch,
  type WebSearchToolConfig,
} from "../src/server-tools";
import {
  MAX_STREAM_BYTES,
  transformOpenAIStream,
  passthroughAnthropicStream,
  type Usage,
} from "../src/stream";
import { cacheClear, cacheGet, cacheSet, cacheStats } from "../src/cache";
import { buildPublicIdMap } from "../src/model-exposure";
import type { CatalogModel } from "../src/types";
import { admin, closeLogStreams, activeLogStreamCount } from "../src/routes/admin";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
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

/* -------------------------------------------------------------------------- */
/* H1 - stream backpressure                                                   */
/* -------------------------------------------------------------------------- */

describe("stream backpressure", () => {
  test("transformOpenAIStream does not read unboundedly ahead of a slow consumer", async () => {
    let pulls = 0;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 60) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: "x".repeat(256) } }],
              })}\n\n`,
            ),
          );
        } else {
          controller.close();
        }
      },
    });
    const usage: Usage = { input: 0, output: 0 };
    const out = transformOpenAIStream(upstream, "m", usage);

    await sleep(30);
    // Even though 60 chunks are available, only the first read happened.
    expect(pulls).toBeLessThan(5);

    const reader = out.getReader();
    let chunks = 0;
    while (true) {
      const { done } = await reader.read();
      if (done) break;
      chunks += 1;
    }
    expect(pulls).toBe(61);
    expect(chunks).toBeGreaterThan(10);
  });

  test("cancelling resolves a pending backpressure wait and cancels upstream", async () => {
    let upstreamCancelled = false;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "hello" } }] })}\n\n`,
          ),
        );
      },
      cancel() {
        upstreamCancelled = true;
      },
    });
    const out = transformOpenAIStream(upstream, "m", { input: 0, output: 0 });
    await sleep(10);
    const reader = out.getReader();
    await withDeadline(reader.cancel(), 500, "cancel backpressured stream");
    expect(upstreamCancelled).toBe(true);
    expect(activeLogStreamCount()).toBeGreaterThanOrEqual(0);
  });

  test("passthrough enforces the per-stream byte cap and marks outcome errored", async () => {
    const outcome = { errored: false };
    const block = new Uint8Array(1024 * 1024);
    block.fill(0x61);
    let sent = 0;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent * block.byteLength > MAX_STREAM_BYTES + block.byteLength) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(block);
      },
    });
    const usage: Usage = { input: 0, output: 0 };
    const reader = passthroughAnthropicStream(upstream, usage, outcome).getReader();
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value?.byteLength ?? 0;
      }
    } catch {
      /* errored stream is expected once capped */
    }
    expect(outcome.errored).toBe(true);
    expect(total).toBeLessThanOrEqual(MAX_STREAM_BYTES + 4096);
  });

  test("transform byte cap emits a terminal error event", async () => {
    const outcome = { errored: false };
    const big = "x".repeat(1024 * 1024);
    let sent = 0;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= Math.ceil(MAX_STREAM_BYTES / (1024 * 1024)) + 2) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: big } }] })}\n\n`,
          ),
        );
      },
    });
    const reader = transformOpenAIStream(
      upstream,
      "m",
      { input: 0, output: 0 },
      outcome,
    ).getReader();
    let sawError = false;
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes("event: error")) {
        sawError = true;
        break;
      }
      if (buffer.length > 64_000) buffer = buffer.slice(-1024);
    }
    await reader.cancel().catch(() => {});
    expect(sawError).toBe(true);
    expect(outcome.errored).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* M6 - SSE CRLF split across chunks                                          */
/* -------------------------------------------------------------------------- */

describe("SSE chunk normalization", () => {
  test("transformOpenAIStream handles CRLF split between two chunks", async () => {
    const payload = JSON.stringify({ choices: [{ delta: { content: "split-crlf" } }] });
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${payload}\r`));
        controller.enqueue(encoder.encode(`\n\r\n`));
        controller.enqueue(encoder.encode(`data: [DONE]\r\n\r\n`));
        controller.close();
      },
    });
    const reader = transformOpenAIStream(upstream, "m", {
      input: 0,
      output: 0,
    }).getReader();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain("split-crlf");
    expect(text).toContain("message_stop");
  });

  test("passthroughAnthropicStream sniffs usage across split CRLF frames", async () => {
    const start = `event: message_start\r\ndata: ${JSON.stringify({
      type: "message_start",
      message: { usage: { input_tokens: 11, output_tokens: 4 } },
    })}\r\n\r\n`;
    const cut = start.indexOf("\r\n");
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split between CR and LF.
        controller.enqueue(encoder.encode(start.slice(0, cut + 1)));
        controller.enqueue(encoder.encode(start.slice(cut + 1)));
        controller.close();
      },
    });
    const usage: Usage = { input: 0, output: 0 };
    const reader = passthroughAnthropicStream(upstream, usage).getReader();
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
    expect(usage.input).toBe(11);
    expect(usage.output).toBe(4);
  });
});

/* -------------------------------------------------------------------------- */
/* H2 - rollups equal direct log aggregation                                  */
/* -------------------------------------------------------------------------- */

function insertSampleLog(overrides: Partial<Parameters<typeof store.insertLog>[0]>) {
  return store.insertLog({
    method: "POST",
    path: "/v1/messages",
    model: "model-a",
    upstreamModel: "upstream-a",
    provider: "prov-a",
    status: 200,
    ok: true,
    latencyMs: 100,
    stream: false,
    inputTokens: 10,
    outputTokens: 5,
    keyId: null,
    costUsd: 0,
    ...overrides,
  });
}

function baselineStats(includeTest: boolean) {
  const test = includeTest ? "" : " AND path <> '/admin/test'";
  const base = db
    .query<
      {
        total: number;
        success: number;
        avgLatency: number | null;
        inputTokens: number | null;
        outputTokens: number | null;
        streamed: number | null;
        costUsd: number | null;
      },
      []
    >(
      `SELECT COUNT(*) AS total, COALESCE(SUM(ok),0) AS success, AVG(latency_ms) AS avgLatency,
              COALESCE(SUM(input_tokens),0) AS inputTokens, COALESCE(SUM(output_tokens),0) AS outputTokens,
              COALESCE(SUM(stream),0) AS streamed, COALESCE(SUM(cost_usd),0) AS costUsd
       FROM logs WHERE 1=1${test}`,
    )
    .get()!;
  const last24h =
    db
      .query<{ c: number }, [string]>(
        `SELECT COUNT(*) AS c FROM logs WHERE ts >= ?${test}`,
      )
      .get(new Date(Date.now() - 86_400_000).toISOString())?.c ?? 0;
  const topModels = db
    .query<{ model: string; count: number }, [number]>(
      `SELECT model, COUNT(*) AS count FROM logs WHERE model <> ''${test} GROUP BY model ORDER BY count DESC LIMIT ?`,
    )
    .all(6);
  const recentStatus = db
    .query<{ status: number; count: number }, []>(
      `SELECT status, COUNT(*) AS count FROM logs WHERE 1=1${test} GROUP BY status ORDER BY count DESC LIMIT 6`,
    )
    .all();
  const total = base?.total ?? 0;
  const success = base?.success ?? 0;
  return {
    total,
    success,
    failed: total - success,
    successRate: total ? success / total : 0,
    avgLatency: Math.round(base?.avgLatency ?? 0),
    inputTokens: base?.inputTokens ?? 0,
    outputTokens: base?.outputTokens ?? 0,
    streamed: base?.streamed ?? 0,
    last24h,
    costUsd: base?.costUsd ?? 0,
    topModels,
    recentStatus,
  };
}

function dumpRollups() {
  const logRollups = db
    .query<Record<string, any>, []>(
      `SELECT hour, is_test, model, provider, status, ok, count, streamed,
              latency_sum, input_tokens, output_tokens, cost_usd
       FROM log_rollups
       ORDER BY hour, is_test, model, provider, status, ok`,
    )
    .all();
  const keyRollups = db
    .query<Record<string, any>, []>(
      `SELECT key_id, requests, cost_usd, input_tokens, output_tokens
       FROM key_usage_rollups ORDER BY key_id`,
    )
    .all();
  return { logRollups, keyRollups };
}

function expectRollupsEqual(
  actual: ReturnType<typeof dumpRollups>,
  expected: ReturnType<typeof dumpRollups>,
) {
  expect(actual.logRollups.length).toBe(expected.logRollups.length);
  for (let i = 0; i < expected.logRollups.length; i++) {
    const a = actual.logRollups[i]!;
    const e = expected.logRollups[i]!;
    expect({
      hour: a.hour,
      is_test: a.is_test,
      model: a.model,
      provider: a.provider,
      status: a.status,
      ok: a.ok,
      count: a.count,
      streamed: a.streamed,
      latency_sum: a.latency_sum,
      input_tokens: a.input_tokens,
      output_tokens: a.output_tokens,
    }).toEqual({
      hour: e.hour,
      is_test: e.is_test,
      model: e.model,
      provider: e.provider,
      status: e.status,
      ok: e.ok,
      count: e.count,
      streamed: e.streamed,
      latency_sum: e.latency_sum,
      input_tokens: e.input_tokens,
      output_tokens: e.output_tokens,
    });
    expect(a.cost_usd).toBeCloseTo(e.cost_usd, 9);
  }
  expect(actual.keyRollups.length).toBe(expected.keyRollups.length);
  for (let i = 0; i < expected.keyRollups.length; i++) {
    const a = actual.keyRollups[i]!;
    const e = expected.keyRollups[i]!;
    expect({
      key_id: a.key_id,
      requests: a.requests,
      input_tokens: a.input_tokens,
      output_tokens: a.output_tokens,
    }).toEqual({
      key_id: e.key_id,
      requests: e.requests,
      input_tokens: e.input_tokens,
      output_tokens: e.output_tokens,
    });
    expect(a.cost_usd).toBeCloseTo(e.cost_usd, 9);
  }
}

describe("log rollups", () => {
  beforeEach(() => {
    store.clearLogs();
    invalidateBudgetCache();
  });

  test("getStats / getTimeseries / getKeyUsageMap match direct log aggregation", () => {
    // Distinct counts for deterministic ordering.
    insertSampleLog({ model: "m1", status: 200, ok: true, latencyMs: 100, inputTokens: 10, outputTokens: 3, costUsd: 0.01, keyId: "k1" });
    insertSampleLog({ model: "m1", status: 200, ok: true, latencyMs: 300, inputTokens: 20, outputTokens: 5, costUsd: 0.02, keyId: "k1", stream: true });
    insertSampleLog({ model: "m1", status: 500, ok: false, latencyMs: 50, inputTokens: 1, outputTokens: 0, costUsd: 0, keyId: "k1" });
    insertSampleLog({ model: "m2", provider: "prov-b", status: 400, ok: false, latencyMs: 20, inputTokens: 2, outputTokens: 0, costUsd: 0.005, keyId: "k2" });
    insertSampleLog({ model: "m2", provider: "prov-b", status: 200, ok: true, latencyMs: 10, inputTokens: 4, outputTokens: 1, costUsd: 0.001 });
    // Test traffic must be excluded unless requested.
    insertSampleLog({ path: "/admin/test", model: "m1", status: 200, ok: true, latencyMs: 999, inputTokens: 99, outputTokens: 99, costUsd: 9, keyId: "ktest" });

    for (const includeTest of [false, true]) {
      const expected = baselineStats(includeTest);
      const actual = store.getStats({ includeTest });
      expect(actual.total).toBe(expected.total);
      expect(actual.success).toBe(expected.success);
      expect(actual.failed).toBe(expected.failed);
      expect(actual.successRate).toBeCloseTo(expected.successRate, 10);
      expect(actual.avgLatency).toBe(expected.avgLatency);
      expect(actual.inputTokens).toBe(expected.inputTokens);
      expect(actual.outputTokens).toBe(expected.outputTokens);
      expect(actual.streamed).toBe(expected.streamed);
      expect(actual.last24h).toBe(expected.last24h);
      expect(actual.costUsd).toBeCloseTo(expected.costUsd, 10);
      expect(actual.topModels).toEqual(expected.topModels);
      expect(actual.recentStatus).toEqual(expected.recentStatus);
    }

    const keyUsage = store.getKeyUsageMap();
    const k1 = keyUsage.get("k1")!;
    expect(k1.requests).toBe(3);
    expect(k1.costUsd).toBeCloseTo(0.03, 10);
    expect(k1.inputTokens).toBe(31);
    expect(k1.outputTokens).toBe(8);
    const k2 = keyUsage.get("k2")!;
    expect(k2.requests).toBe(1);
    expect(k2.costUsd).toBeCloseTo(0.005, 10);
    expect(k2.inputTokens).toBe(2);
    expect(k2.outputTokens).toBe(0);

    const points = store.getTimeseries(24);
    const bucket = new Date().toISOString().slice(0, 13);
    const point = points.find((p) => p.bucket === bucket)!;
    // 5 non-test logs; errors: status 500 and 400 => 2; latency sum 480 => 96
    expect(point.bucket).toBe(bucket);
    expect(point.requests).toBe(5);
    expect(point.errors).toBe(2);
    expect(point.avgLatency).toBe(96);
    expect(point.inputTokens).toBe(37);
    expect(point.outputTokens).toBe(9);
    expect(point.costUsd).toBeCloseTo(0.036, 10);
  });

  test("clearLogs clears logs, rollups and key usage", () => {
    insertSampleLog({ keyId: "k1", costUsd: 1 });
    expect(store.getStats().total).toBe(1);
    store.clearLogs();
    expect(store.getStats().total).toBe(0);
    expect(store.getTimeseries(24)).toEqual([]);
    expect(store.getKeyUsageMap().size).toBe(0);
    const rollupCount = db
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM log_rollups")
      .get()?.c;
    expect(rollupCount).toBe(0);
    const keyRollupCount = db
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM key_usage_rollups")
      .get()?.c;
    expect(keyRollupCount).toBe(0);
  });

  test("pruneLogs rebuilds rollups so stats reflect remaining logs", () => {
    const oldId = insertSampleLog({ model: "old-model", costUsd: 5, keyId: "old-key" });
    insertSampleLog({ model: "new-model", costUsd: 1, keyId: "new-key" });
    // Make the first log older than retention and rebuild rollups to include it.
    db.run("UPDATE logs SET ts = ? WHERE id = ?", [
      new Date(Date.now() - 10 * 86_400_000).toISOString(),
      oldId,
    ]);
    store.rebuildRollups();
    expect(store.getKeyUsageMap().get("old-key")?.requests).toBe(1);

    const original = {
      logRetentionDays: config.logRetentionDays,
      logMaxRows: config.logMaxRows,
      auditMaxRows: config.auditMaxRows,
    };
    try {
      Object.assign(config, { logRetentionDays: 1, logMaxRows: 0 });
      const deleted = store.pruneLogs();
      expect(deleted).toBe(1);
      const stats = store.getStats();
      expect(stats.total).toBe(1);
      expect(stats.topModels).toEqual([{ model: "new-model", count: 1 }]);
      expect(store.getKeyUsageMap().has("old-key")).toBe(false);
      expect(store.getKeyUsageMap().get("new-key")?.requests).toBe(1);
    } finally {
      Object.assign(config, original);
    }
  });

  test("incremental prune over multiple chunks matches a fresh rebuild exactly", () => {
    // 5000 old logs (one full delete chunk) + 200 recent logs.
    const oldIds: number[] = [];
    for (let i = 0; i < 5200; i++) {
      const old = i < 5000;
      const id = insertSampleLog({
        model: `m${i % 7}`,
        provider: `p${i % 3}`,
        status: i % 5 === 0 ? 500 : 200,
        ok: i % 5 !== 0,
        latencyMs: i % 100,
        inputTokens: i % 13,
        outputTokens: i % 7,
        costUsd: (i % 11) * 0.01,
        keyId: i % 4 === 0 ? null : `k${i % 5}`,
        stream: i % 2 === 0,
        path: i % 17 === 0 ? "/admin/test" : "/v1/messages",
      });
      if (old) oldIds.push(id);
    }
    const lastOldId = oldIds[oldIds.length - 1]!;
    db.run("UPDATE logs SET ts = ? WHERE id <= ?", [
      new Date(Date.now() - 10 * 86_400_000).toISOString(),
      lastOldId,
    ]);
    // Backdating rows bypasses insertLog, so bring the rollups in line first
    // (this also simulates an upgraded database whose rollups are consistent).
    store.rebuildRollups();
    expect(store.getKeyUsageMap().size).toBeGreaterThan(0);

    const original = {
      logRetentionDays: config.logRetentionDays,
      logMaxRows: config.logMaxRows,
      auditMaxRows: config.auditMaxRows,
    };
    try {
      Object.assign(config, {
        logRetentionDays: 1,
        logMaxRows: 0,
        auditMaxRows: 0,
      });
      expect(store.pruneLogs()).toBe(5000);

      const incremental = dumpRollups();
      // Baseline: recompute from remaining logs.
      store.rebuildRollups();
      const rebuilt = dumpRollups();
      expectRollupsEqual(incremental, rebuilt);

      // Stats agree with direct log aggregation too (test-path logs excluded).
      const stats = store.getStats();
      expect(stats.total).toBe(baselineStats(false).total);
      expect(
        db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM logs").get()?.c,
      ).toBe(200);
    } finally {
      Object.assign(config, original);
    }
  });

  test("audit row cap prunes in bounded chunks and keeps the newest events", async () => {
    db.run("DELETE FROM audit_events");
    const seed = db.transaction(() => {
      for (let i = 0; i < 12_000; i++) {
        db.run(
          "INSERT INTO audit_events (ts, event, outcome) VALUES (?, ?, ?)",
          [new Date().toISOString(), `evt-${i}`, "success"],
        );
      }
    });
    seed();
    const minKept = db
      .query<{ id: number }, []>("SELECT MAX(id) AS id FROM audit_events")
      .get()!.id;

    const original = {
      logRetentionDays: config.logRetentionDays,
      logMaxRows: config.logMaxRows,
      auditMaxRows: config.auditMaxRows,
    };
    try {
      Object.assign(config, {
        logRetentionDays: 0,
        logMaxRows: 0,
        auditMaxRows: 1000,
      });
      await store.pruneLogsChunked();
      const count = db
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM audit_events")
        .get()!.c;
      expect(count).toBe(1000);
      const bounds = db
        .query<{ minId: number; maxId: number }, []>(
          "SELECT MIN(id) AS minId, MAX(id) AS maxId FROM audit_events",
        )
        .get()!;
      expect(bounds.maxId).toBe(minKept);
      expect(bounds.minId).toBe(minKept - 999);
    } finally {
      Object.assign(config, original);
      db.run("DELETE FROM audit_events");
    }
  });

  test("pruneLogs row cap keeps rollups consistent with remaining rows", () => {
    insertSampleLog({ model: "cap-a", costUsd: 1, keyId: "cap-key" });
    insertSampleLog({ model: "cap-b", costUsd: 2, keyId: "cap-key" });
    insertSampleLog({ model: "cap-c", costUsd: 3, keyId: "cap-key" });
    const original = {
      logRetentionDays: config.logRetentionDays,
      logMaxRows: config.logMaxRows,
      auditMaxRows: config.auditMaxRows,
    };
    try {
      Object.assign(config, { logRetentionDays: 0, logMaxRows: 1 });
      expect(store.pruneLogs()).toBe(2);
      const stats = store.getStats();
      expect(stats.total).toBe(1);
      expect(stats.topModels).toEqual([{ model: "cap-c", count: 1 }]);
      expect(store.getKeyUsageMap().get("cap-key")).toEqual({
        requests: 1,
        costUsd: 3,
        inputTokens: 10,
        outputTokens: 5,
      });
    } finally {
      Object.assign(config, original);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* H3 - budget spend cache                                                    */
/* -------------------------------------------------------------------------- */

describe("budget spend cache", () => {
  beforeEach(() => {
    store.clearLogs();
    invalidateBudgetCache();
  });

  test("updates incrementally on insertLog and survives clearLogs (durable ledger)", () => {
    const created = createApiKey({
      name: "perf budget",
      budgetUsd: 1,
      budgetPeriod: "total",
    });
    try {
      const auth = {
        id: created.key.id,
        name: created.key.name,
        scope: "inference" as const,
        allowedModels: [],
        isMaster: false,
        budgetUsd: 1,
        budgetPeriod: "total",
        configDelivery: false,
      };
      expect(checkBudget(auth)?.spent).toBe(0);
      insertSampleLog({ keyId: created.key.id, costUsd: 0.6 });
      expect(checkBudget(auth)?.spent).toBeCloseTo(0.6, 10);
      expect(checkBudget(auth)?.over).toBe(false);

      // Second check hits the cache; insertLog must still update it.
      expect(checkBudget(auth)?.spent).toBeCloseTo(0.6, 10);
      insertSampleLog({ keyId: created.key.id, costUsd: 0.6 });
      const over = checkBudget(auth)!;
      expect(over.spent).toBeCloseTo(1.2, 10);
      expect(over.over).toBe(true);

      store.clearLogs();
      const durable = checkBudget(auth)!;
      expect(durable.spent).toBeCloseTo(1.2, 10);
      expect(durable.over).toBe(true);
    } finally {
      revokeApiKey(created.key.id);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* M1 - web search result cache                                               */
/* -------------------------------------------------------------------------- */

describe("web search cache", () => {
  const ENV_KEYS = [
    "WEB_SEARCH_PROVIDER",
    "WEB_SEARCH_ENDPOINT",
    "WEB_SEARCH_API_KEY",
    "WEB_SEARCH_CACHE_TTL_MS",
  ];
  const saved: Record<string, string | undefined> = {};
  let server: ReturnType<typeof Bun.serve>;
  let requests = 0;
  let failNext = false;

  beforeAll(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        requests += 1;
        const body = (await req.json()) as { query?: string };
        if (failNext) return new Response("boom", { status: 500 });
        return Response.json({
          results: [
            {
              title: `Result for ${body.query}`,
              url: "https://example.com/result",
            },
          ],
        });
      },
    });
  });

  afterAll(() => {
    server.stop(true);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    resetWebSearchCache();
  });

  beforeEach(() => {
    resetWebSearchCache();
    requests = 0;
    failNext = false;
    process.env.WEB_SEARCH_PROVIDER = "custom";
    process.env.WEB_SEARCH_ENDPOINT = `http://127.0.0.1:${server.port}/search`;
    process.env.WEB_SEARCH_API_KEY = "k";
    delete process.env.WEB_SEARCH_CACHE_TTL_MS;
  });

  const config: WebSearchToolConfig = {
    name: "web_search",
    type: "web_search_20250305",
    maxUses: 5,
  };

  test("serves repeated queries from cache and misses on different queries", async () => {
    const first = await executeWebSearch("cache query", config);
    const second = await executeWebSearch("  cache   query ", config);
    expect(requests).toBe(1);
    expect(second.results).toEqual(first.results);

    await executeWebSearch("another query", config);
    expect(requests).toBe(2);

    resetWebSearchCache();
    await executeWebSearch("cache query", config);
    expect(requests).toBe(3);
  });

  test("does not cache transient provider errors", async () => {
    failNext = true;
    expect((await executeWebSearch("errors", config)).error).toBe("unavailable");
    expect((await executeWebSearch("errors", config)).error).toBe("unavailable");
    expect(requests).toBe(2);

    failNext = false;
    const ok = await executeWebSearch("errors", config);
    expect(ok.error).toBeUndefined();
    expect(requests).toBe(3);
    await executeWebSearch("errors", config);
    expect(requests).toBe(3);
  });

  test("WEB_SEARCH_CACHE_TTL_MS=0 disables the cache", async () => {
    process.env.WEB_SEARCH_CACHE_TTL_MS = "0";
    await executeWebSearch("no cache", config);
    await executeWebSearch("no cache", config);
    expect(requests).toBe(2);
  });
});

/* -------------------------------------------------------------------------- */
/* M2/M3 - memoized model maps and raw cache serialization                    */
/* -------------------------------------------------------------------------- */

describe("memoized model maps", () => {
  test("buildPublicIdMap reuses the map for identical models arrays and modes", () => {
    const models: CatalogModel[] = [
      {
        slug: "glm-4.6",
        upstreamId: "z-ai/glm-4.6",
        providerId: "p",
        providerName: "P",
        displayName: "GLM",
        createdAt: "2024-01-01T00:00:00.000Z",
      },
    ];
    expect(buildPublicIdMap(models, "all")).toBe(buildPublicIdMap(models, "all"));
    expect(buildPublicIdMap(models, "all")).not.toBe(
      buildPublicIdMap(models, "selected"),
    );
    expect(buildPublicIdMap([...models], "all")).not.toBe(
      buildPublicIdMap(models, "all"),
    );
  });
});

describe("response cache stores serialized JSON", () => {
  test("cacheGet returns the pre-serialized body and tracks bytes", () => {
    cacheClear();
    const originalTtl = config.responseCacheTtlMs;
    try {
      Object.assign(config, { responseCacheTtlMs: 60_000 });
      cacheSet("k", { a: 1 });
      expect(cacheGet("k")).toBe('{"a":1}');
      expect(cacheStats().size).toBe(1);
      expect(cacheStats().bytes).toBe(7);
      cacheClear();
      expect(cacheGet("k")).toBeNull();
      expect(cacheStats().bytes).toBe(0);
    } finally {
      Object.assign(config, { responseCacheTtlMs: originalTtl });
      cacheClear();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* M7 - shared log stream poller                                              */
/* -------------------------------------------------------------------------- */

describe("shared log stream poller", () => {
  const app = new Hono();
  app.route("/admin", admin);
  const auth = { "x-api-key": "test-key" };

  afterEach(() => {
    closeLogStreams();
  });

  test("two concurrent log streams both receive a new log from one poller", async () => {
    const startId = store.maxLogId();
    const resA = await app.request(`/admin/logs/stream?after=${startId}`, {
      headers: auth,
    });
    const resB = await app.request(`/admin/logs/stream?after=${startId}`, {
      headers: auth,
    });
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resA.headers.get("cache-control") || "").toContain("no-store");
    expect(activeLogStreamCount()).toBe(2);

    const readerA = resA.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const readerB = resB.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    // Consume the initial ready frames.
    await withDeadline(readerA.read(), 1000, "ready A");
    await withDeadline(readerB.read(), 1000, "ready B");

    const marker = `stream-marker-${crypto.randomUUID()}`;
    insertSampleLog({ model: marker });

    async function readUntil(
      reader: ReadableStreamDefaultReader<Uint8Array>,
      needle: string,
    ): Promise<boolean> {
      let text = "";
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const result = await withDeadline(reader.read(), 4000, "log chunk");
        if (result.done) return text.includes(needle);
        text += decoder.decode(result.value, { stream: true });
        if (text.includes(needle)) return true;
      }
      return false;
    }

    const [gotA, gotB] = await Promise.all([
      readUntil(readerA, marker),
      readUntil(readerB, marker),
    ]);
    expect(gotA).toBe(true);
    expect(gotB).toBe(true);

    closeLogStreams();
    expect(activeLogStreamCount()).toBe(0);
    await readerA.cancel().catch(() => {});
    await readerB.cancel().catch(() => {});
  });
});
