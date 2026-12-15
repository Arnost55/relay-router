import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { getCatalog, invalidateCatalog } from "../src/catalog";
import { db } from "../src/db";
import { setClaudeExposure, getClaudeExposure } from "../src/model-exposure";
import {
  CACHE_READ_INPUT_MULTIPLIER,
  CACHE_WRITE_INPUT_MULTIPLIER,
  cacheRatesFor,
  computeCost,
  getPriceOverrides,
  setPriceOverrides,
  type ModelPrice,
} from "../src/pricing";
import { openai } from "../src/routes/openai";
import { v1 } from "../src/routes/v1";
import { resetBreakers } from "../src/breaker";
import * as store from "../src/store";

const app = new Hono();
app.route("/v1", v1);
app.route("/v1", openai);

const auth = { "x-api-key": "test-key", "content-type": "application/json" };
const encoder = new TextEncoder();

let server: ReturnType<typeof Bun.serve>;
let provider: ReturnType<typeof store.createProvider>;
const originalPrices = { ...getPriceOverrides() };
const originalExposure = getClaudeExposure();

const JSON_MODEL = "acme/claude-cachecost-json";
const STREAM_MODEL = "acme/claude-cachecost-stream";

function anthropicFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function cacheStreamResponse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => controller.enqueue(encoder.encode(text));
      send(
        anthropicFrame("message_start", {
          type: "message_start",
          message: {
            id: "msg_cache",
            type: "message",
            role: "assistant",
            model: STREAM_MODEL,
            content: [],
            usage: {
              input_tokens: 1000,
              output_tokens: 0,
              cache_read_input_tokens: 2000,
              cache_creation_input_tokens: 1000,
            },
          },
        }),
      );
      send(
        anthropicFrame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "cached" },
        }),
      );
      send(
        anthropicFrame("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 500 },
        }),
      );
      send(anthropicFrame("message_stop", { type: "message_stop" }));
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  });
}

beforeAll(async () => {
  setClaudeExposure("off");
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [JSON_MODEL, STREAM_MODEL].map((id) => ({ id, name: id })),
        });
      }
      if (url.pathname === "/v1/messages") {
        const body = (await req.json().catch(() => ({}))) as any;
        if (body.stream) return cacheStreamResponse();
        return Response.json({
          id: "msg_cache_json",
          type: "message",
          role: "assistant",
          model: JSON_MODEL,
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 1000,
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  provider = store.createProvider({
    name: "PricingCacheMock",
    type: "commandcode",
    base_url: `http://127.0.0.1:${server.port}/v1`,
    api_key: "mock-key",
    enabled: true,
  });
  invalidateCatalog();
  await getCatalog(true);
});

afterEach(() => {
  setPriceOverrides(originalPrices);
  resetBreakers();
});

afterAll(() => {
  try {
    store.deleteProvider(provider.id);
  } catch {
    /* ignore */
  }
  invalidateCatalog();
  try {
    server.stop(true);
  } catch {
    /* ignore */
  }
  setPriceOverrides(originalPrices);
  setClaudeExposure(originalExposure);
});

describe("cache-token pricing model", () => {
  test("defaults cache read/write rates to 10% / 125% of input", () => {
    const price: ModelPrice = { input: 3, output: 15 };
    const rates = cacheRatesFor(price);
    expect(rates.read).toBeCloseTo(3 * CACHE_READ_INPUT_MULTIPLIER, 12);
    expect(rates.write).toBeCloseTo(3 * CACHE_WRITE_INPUT_MULTIPLIER, 12);

    // 1M each: input 3 + output 15 + read 0.3 + write 3.75.
    const cost = computeCost(
      "claude-sonnet-cache-test",
      {
        input: 1_000_000,
        output: 1_000_000,
        cacheRead: 1_000_000,
        cacheCreation: 1_000_000,
      },
      {},
    );
    expect(cost).toBeCloseTo(3 + 15 + 0.3 + 3.75, 10);
  });

  test("accepts raw Anthropic usage field names and positional arguments", () => {
    const overrides: Record<string, ModelPrice> = {
      "unit-cache-model": { input: 3, output: 15 },
    };
    const fromRaw = computeCost(
      "unit-cache-model",
      {
        input_tokens: 2_000_000,
        output_tokens: 1_000_000,
        cache_read_input_tokens: 1_000_000,
        cache_creation_input_tokens: 1_000_000,
      },
      overrides,
    );
    expect(fromRaw).toBeCloseTo(6 + 15 + 0.3 + 3.75, 10);

    const positional = computeCost(
      "unit-cache-model",
      2_000_000,
      1_000_000,
      overrides,
      1_000_000,
      1_000_000,
    );
    expect(positional).toBeCloseTo(fromRaw, 10);
  });

  test("explicit cache rates override the input-rate estimates", () => {
    const overrides: Record<string, ModelPrice> = {
      "explicit-cache-model": {
        input: 4,
        output: 20,
        cacheReadUsdPerMtok: 0.5,
        cacheWriteUsdPerMtok: 2,
      },
    };
    const cost = computeCost(
      "explicit-cache-model",
      {
        input: 1_000_000,
        output: 1_000_000,
        cacheRead: 1_000_000,
        cacheCreation: 1_000_000,
      },
      overrides,
    );
    expect(cost).toBeCloseTo(4 + 20 + 0.5 + 2, 10);
  });

  test("setPriceOverrides persists cache fields and accepts snake_case aliases", () => {
    try {
      const saved = setPriceOverrides({
        "Cache-Priced-Model": {
          input: 2,
          output: 8,
          cache_read_usd_per_mtok: 0.2,
          cache_write_usd_per_mtok: 1.5,
        },
      });
      expect(saved["cache-priced-model"]).toEqual({
        input: 2,
        output: 8,
        cacheReadUsdPerMtok: 0.2,
        cacheWriteUsdPerMtok: 1.5,
      });
      expect(getPriceOverrides()["cache-priced-model"].cacheReadUsdPerMtok).toBe(
        0.2,
      );
      expect(getPriceOverrides()["cache-priced-model"].cacheWriteUsdPerMtok).toBe(
        1.5,
      );

      // Legacy {input, output} entries remain valid and use default estimates.
      const legacy = setPriceOverrides({
        "legacy-model": { input: 1, output: 2 },
      });
      expect(legacy["legacy-model"]).toEqual({ input: 1, output: 2 });
      expect(
        computeCost(
          "legacy-model",
          { input: 0, output: 0, cacheRead: 1_000_000, cacheCreation: 1_000_000 },
          legacy,
        ),
      ).toBeCloseTo(0.1 + 1.25, 10);
    } finally {
      setPriceOverrides(originalPrices);
    }
  });

  test("non-stream and stream logs include cache-token costs", async () => {
    // input 3, output 15; default cache read 0.3, cache write 3.75 per Mtok.
    setPriceOverrides({
      "claude-cachecost-json": { input: 3, output: 15 },
      "claude-cachecost-stream": { input: 3, output: 15 },
    });
    const expected = (1000 / 1e6) * 3 + (500 / 1e6) * 15 +
      (2000 / 1e6) * 0.3 + (1000 / 1e6) * 3.75;

    const jsonRequestId = `cache-json-${crypto.randomUUID()}`;
    const jsonRes = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...auth, "x-request-id": jsonRequestId },
      body: JSON.stringify({
        model: JSON_MODEL,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(jsonRes.status).toBe(200);
    await jsonRes.text();
    const jsonLog = db
      .query<{ cost_usd: number; input_tokens: number; output_tokens: number }, [string]>(
        "SELECT cost_usd, input_tokens, output_tokens FROM logs WHERE request_id = ?",
      )
      .get(jsonRequestId);
    expect(jsonLog).not.toBeNull();
    expect(jsonLog!.input_tokens).toBe(1000);
    expect(jsonLog!.output_tokens).toBe(500);
    expect(jsonLog!.cost_usd).toBeCloseTo(expected, 10);

    const streamRequestId = `cache-stream-${crypto.randomUUID()}`;
    const streamRes = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...auth, "x-request-id": streamRequestId },
      body: JSON.stringify({
        model: STREAM_MODEL,
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(streamRes.status).toBe(200);
    const text = await streamRes.text();
    expect(text).toContain("message_stop");
    // Stream finalization writes the log asynchronously after the last chunk.
    let streamLog:
      | { cost_usd: number; input_tokens: number; output_tokens: number }
      | null = null;
    for (let i = 0; i < 50; i++) {
      streamLog =
        db
          .query<
            { cost_usd: number; input_tokens: number; output_tokens: number },
            [string]
          >(
            "SELECT cost_usd, input_tokens, output_tokens FROM logs WHERE request_id = ?",
          )
          .get(streamRequestId) ?? null;
      if (streamLog) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(streamLog).not.toBeNull();
    expect(streamLog!.input_tokens).toBe(1000);
    expect(streamLog!.output_tokens).toBe(500);
    expect(streamLog!.cost_usd).toBeCloseTo(expected, 10);
  });
});
