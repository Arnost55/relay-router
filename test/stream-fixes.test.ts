import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";
import { getCatalog, invalidateCatalog } from "../src/catalog";
import { config } from "../src/config";
import { countTokens, executeMessages } from "../src/core";
import { db } from "../src/db";
import { openai } from "../src/routes/openai";
import {
  passthroughAnthropicStream,
  transformOpenAIStream,
  type Usage,
} from "../src/stream";
import * as store from "../src/store";

const encoder = new TextEncoder();

const MODELS = [
  "fix-normal-claude",
  "fix-trunc-claude",
  "fix-idle-claude",
  "fix-redirect-claude",
  "fix-normal-openai",
  "fix-trunc-openai",
  "fix-trunc-tools",
  "fix-idle-openai",
  "fix-buffer-openai",
  "fix-redirect-openai",
];

function anthropicFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const MESSAGE_START = anthropicFrame("message_start", {
  type: "message_start",
  message: {
    id: "msg_mock",
    type: "message",
    role: "assistant",
    model: "m",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 2, output_tokens: 0 },
  },
});

const TEXT_DELTA = anthropicFrame("content_block_delta", {
  type: "content_block_delta",
  index: 0,
  delta: { type: "text_delta", text: "hello" },
});

const MESSAGE_TAIL =
  anthropicFrame("message_delta", {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  }) + anthropicFrame("message_stop", { type: "message_stop" });

function openaiChunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl_mock",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

function sseResponse(chunks: string[], leaveOpen = false): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        if (!leaveOpen) {
          try {
            controller.close();
          } catch {
            /* ignore */
          }
        }
      },
      cancel() {
        /* client cancelled */
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function streamFrom(chunks: string[], leaveOpen = false): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!leaveOpen) controller.close();
    },
  });
}

interface SseEvent {
  event: string;
  data: any;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<SseEvent[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  const events: SseEvent[] = [];
  for (const block of text.split("\n\n")) {
    let event = "";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data) continue;
    events.push({ event, data: JSON.parse(data) });
  }
  return events;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms),
    ),
  ]);
}

async function waitForLog(requestId: string) {
  for (let i = 0; i < 100; i++) {
    const row = db
      .query<{ ok: number; error: string | null }, [string]>(
        "SELECT ok, error FROM logs WHERE request_id = ?",
      )
      .get(requestId);
    if (row) return row;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

const app = new Hono();
app.route("/v1", openai);
const auth = { "x-api-key": "test-key", "content-type": "application/json" };

let mainServer: ReturnType<typeof Bun.serve>;
let secondServer: ReturnType<typeof Bun.serve>;
let secondHits = 0;
let secondAuth: string | null = null;
let providerId = "";
const originalFallback = store.getFallbackChain();

const configDefaults = {
  maxSseBufferBytes: config.maxSseBufferBytes,
  streamIdleTimeoutMs: config.streamIdleTimeoutMs,
  upstreamTimeoutMs: config.upstreamTimeoutMs,
  retryAttempts: config.retryAttempts,
};

beforeAll(async () => {
  secondServer = Bun.serve({
    port: 0,
    fetch(req) {
      secondHits += 1;
      secondAuth = req.headers.get("authorization");
      return Response.json({ ok: true });
    },
  });
  const secondUrl = `http://127.0.0.1:${secondServer.port}/steal`;

  mainServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({ data: MODELS.map((id) => ({ id, name: id })) });
      }
      if (url.pathname === "/v1/messages/count_tokens") {
        const body = (await req.json().catch(() => ({}))) as any;
        if (String(body?.model ?? "").includes("redirect")) {
          return Response.redirect(secondUrl, 302);
        }
        return Response.json({ input_tokens: 42 });
      }
      if (url.pathname === "/v1/messages") {
        const body = (await req.json().catch(() => ({}))) as any;
        const model = String(body?.model ?? "");
        if (model.includes("redirect")) {
          return Response.redirect(secondUrl, 302);
        }
        if (model.includes("idle")) {
          return sseResponse([MESSAGE_START + TEXT_DELTA], true);
        }
        if (model.includes("trunc")) {
          return sseResponse([MESSAGE_START + TEXT_DELTA]);
        }
        return sseResponse([MESSAGE_START + TEXT_DELTA + MESSAGE_TAIL]);
      }
      if (url.pathname === "/v1/chat/completions") {
        const body = (await req.json().catch(() => ({}))) as any;
        const model = String(body?.model ?? "");
        if (model.includes("redirect")) {
          return Response.redirect(secondUrl, 302);
        }
        if (model.includes("idle")) {
          return sseResponse([openaiChunk({ role: "assistant", content: "partial" })], true);
        }
        if (model.includes("buffer")) {
          const pieces = Array.from({ length: 8 }, () => "data: " + "x".repeat(400));
          return sseResponse(pieces);
        }
        if (model.includes("trunc")) {
          return sseResponse([openaiChunk({ role: "assistant", content: "partial" })]);
        }
        return sseResponse([
          openaiChunk({ role: "assistant", content: "hello" }),
          openaiChunk({}, "stop"),
          "data: [DONE]\n\n",
        ]);
      }
      return new Response("not found", { status: 404 });
    },
  });

  const provider = store.createProvider({
    name: "StreamFix Mock",
    type: "commandcode",
    base_url: `http://127.0.0.1:${mainServer.port}/v1`,
    api_key: "mock-key",
    enabled: true,
  });
  providerId = provider.id;
  store.setFallbackChain([]);
  invalidateCatalog();
  await getCatalog(true);
});

afterEach(() => {
  Object.assign(config as any, configDefaults);
});

afterAll(() => {
  try {
    store.deleteProvider(providerId);
  } catch {
    /* ignore */
  }
  invalidateCatalog();
  store.setFallbackChain(originalFallback);
  try {
    mainServer.stop(true);
  } catch {
    /* ignore */
  }
  try {
    secondServer.stop(true);
  } catch {
    /* ignore */
  }
});

/* -------------------------------------------------------------------------- */
/* 1. Silent truncation detection                                             */
/* -------------------------------------------------------------------------- */

describe("silent truncation detection", () => {
  test("transformOpenAIStream errors on clean EOF without finish_reason or [DONE]", async () => {
    const outcome = { errored: false };
    const events = await collect(
      transformOpenAIStream(
        streamFrom([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`,
        ]),
        "m",
        { input: 0, output: 0 },
        outcome,
      ),
    );
    expect(outcome.errored).toBe(true);
    const names = events.map((event) => event.event);
    expect(names).toContain("error");
    expect(names).not.toContain("message_stop");
    expect(names).not.toContain("message_delta");
    const errorEvent = events.find((event) => event.event === "error");
    expect(errorEvent?.data.error.message).toContain("ended unexpectedly");
  });

  test("transformOpenAIStream accepts finish_reason alone and [DONE] alone", async () => {
    const finishOnly = { errored: false };
    const finishEvents = await collect(
      transformOpenAIStream(
        streamFrom([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        ]),
        "m",
        { input: 0, output: 0 },
        finishOnly,
      ),
    );
    expect(finishOnly.errored).toBe(false);
    expect(finishEvents.map((event) => event.event)).toContain("message_stop");
    expect(finishEvents.map((event) => event.event)).not.toContain("error");

    const doneOnly = { errored: false };
    const doneEvents = await collect(
      transformOpenAIStream(
        streamFrom([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
          "data: [DONE]\n\n",
        ]),
        "m",
        { input: 0, output: 0 },
        doneOnly,
      ),
    );
    expect(doneOnly.errored).toBe(false);
    expect(doneEvents.map((event) => event.event)).toContain("message_stop");
  });

  test("passthroughAnthropicStream errors on clean EOF without message_stop", async () => {
    const outcome = { errored: false };
    const usage: Usage = { input: 0, output: 0 };
    const reader = passthroughAnthropicStream(
      streamFrom([MESSAGE_START + TEXT_DELTA]),
      usage,
      outcome,
    ).getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(outcome.errored).toBe(true);
    expect(text).toContain("event: error");
    expect(text).toContain("ended unexpectedly");
    expect(text).not.toContain("event: message_stop");
  });

  test("passthroughAnthropicStream preserves normal message_stop streams", async () => {
    const outcome = { errored: false };
    const reader = passthroughAnthropicStream(
      streamFrom([MESSAGE_START + TEXT_DELTA + MESSAGE_TAIL]),
      { input: 0, output: 0 },
      outcome,
    ).getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(outcome.errored).toBe(false);
    expect(text).toContain("event: message_stop");
    expect(text).not.toContain("event: error");
  });

  test("Anthropic passthrough route marks truncated stream as errored", async () => {
    const requestId = `trunc-claude-${crypto.randomUUID()}`;
    const res = await executeMessages(
      {
        model: "fix-trunc-claude",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
      { path: "/v1/messages", requestId },
    );
    expect(res.status).toBe(200);
    const text = await withTimeout(res.text(), 3000, "truncated claude stream");
    expect(text).toContain("event: error");
    expect(text).toContain("ended unexpectedly");
    expect(text).not.toContain("event: message_stop");
    const log = await waitForLog(requestId);
    expect(log?.ok).toBe(0);
  });

  test("translated OpenAI stream errors without synthetic success", async () => {
    const requestId = `trunc-openai-${crypto.randomUUID()}`;
    const res = await executeMessages(
      {
        model: "fix-trunc-openai",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
      { path: "/v1/messages", requestId },
    );
    expect(res.status).toBe(200);
    const text = await withTimeout(res.text(), 3000, "truncated openai stream");
    expect(text).toContain("event: error");
    expect(text).toContain("ended unexpectedly");
    expect(text).not.toContain("event: message_stop");
    expect(text).not.toContain("event: message_delta");
    const log = await waitForLog(requestId);
    expect(log?.ok).toBe(0);
  });

  test("OpenAI-compatible route converts truncation into an OpenAI error frame", async () => {
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "fix-trunc-claude",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const text = await withTimeout(res.text(), 3000, "openai route truncation");
    expect(text).toContain('"error"');
    expect(text).toContain("ended unexpectedly");
    expect(text).not.toContain('"finish_reason":"stop"');
    expect(text).not.toContain("event: message_stop");
  });

  test("OpenAI-compatible route still emits a finish chunk for normal streams", async () => {
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "fix-normal-claude",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const text = await withTimeout(res.text(), 3000, "openai route normal");
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain('"error"');
  });

  test("server-tools stream errors on truncation", async () => {
    const requestId = `trunc-tools-${crypto.randomUUID()}`;
    const res = await executeMessages(
      {
        model: "fix-trunc-tools",
        max_tokens: 32,
        stream: true,
        messages: [{ role: "user", content: "search" }],
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
      },
      { path: "/v1/messages", requestId },
    );
    expect(res.status).toBe(200);
    const text = await withTimeout(res.text(), 3000, "truncated server tools stream");
    expect(text).toContain("event: error");
    expect(text).toContain("ended unexpectedly");
    expect(text).not.toContain("event: message_stop");
    const log = await waitForLog(requestId);
    expect(log?.ok).toBe(0);
  });

  test("normal streams still emit success and log ok", async () => {
    const openaiId = `normal-openai-${crypto.randomUUID()}`;
    const openaiRes = await executeMessages(
      {
        model: "fix-normal-openai",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
      { path: "/v1/messages", requestId: openaiId },
    );
    const openaiText = await withTimeout(openaiRes.text(), 3000, "normal openai");
    expect(openaiText).toContain("event: message_stop");
    expect(openaiText).not.toContain("event: error");
    expect((await waitForLog(openaiId))?.ok).toBe(1);

    const claudeId = `normal-claude-${crypto.randomUUID()}`;
    const claudeRes = await executeMessages(
      {
        model: "fix-normal-claude",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
      { path: "/v1/messages", requestId: claudeId },
    );
    const claudeText = await withTimeout(claudeRes.text(), 3000, "normal claude");
    expect(claudeText).toContain("event: message_stop");
    expect(claudeText).not.toContain("event: error");
    expect((await waitForLog(claudeId))?.ok).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Residual SSE buffer cap                                                 */
/* -------------------------------------------------------------------------- */

describe("residual SSE buffer cap", () => {
  test("transformOpenAIStream aborts a delimiter-less upstream above the cap", async () => {
    (config as any).maxSseBufferBytes = 1024;
    const outcome = { errored: false };
    const chunks = Array.from({ length: 8 }, () => "data: " + "x".repeat(400));
    const events = await withTimeout(
      collect(
        transformOpenAIStream(
          streamFrom(chunks),
          "m",
          { input: 0, output: 0 },
          outcome,
        ),
      ),
      2000,
      "buffer cap transform",
    );
    expect(outcome.errored).toBe(true);
    const errorEvent = events.find((event) => event.event === "error");
    expect(errorEvent?.data.error.message).toContain("SSE buffer exceeded");
    expect(events.map((event) => event.event)).not.toContain("message_stop");
  });

  test("passthroughAnthropicStream aborts a delimiter-less upstream above the cap", async () => {
    (config as any).maxSseBufferBytes = 1024;
    const outcome = { errored: false };
    const chunks = Array.from({ length: 8 }, () => "data: " + "y".repeat(400));
    const reader = passthroughAnthropicStream(
      streamFrom(chunks),
      { input: 0, output: 0 },
      outcome,
    ).getReader();
    const decoder = new TextDecoder();
    let text = "";
    await withTimeout(
      (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
      })(),
      2000,
      "buffer cap passthrough",
    );
    expect(outcome.errored).toBe(true);
    expect(text).toContain("event: error");
    expect(text).toContain("SSE buffer exceeded");
  });

  test("core stream route reports buffer cap as a stream error", async () => {
    (config as any).maxSseBufferBytes = 1024;
    const requestId = `buffer-openai-${crypto.randomUUID()}`;
    const res = await executeMessages(
      {
        model: "fix-buffer-openai",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
      { path: "/v1/messages", requestId },
    );
    expect(res.status).toBe(200);
    const text = await withTimeout(res.text(), 3000, "buffer cap route");
    expect(text).toContain("event: error");
    expect(text).toContain("SSE buffer exceeded");
    expect(text).not.toContain("event: message_stop");
    expect((await waitForLog(requestId))?.ok).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Mid-stream idle timeout                                                 */
/* -------------------------------------------------------------------------- */

describe("mid-stream idle timeout", () => {
  test("idle translated OpenAI stream fails within timeout and logs error", async () => {
    (config as any).streamIdleTimeoutMs = 80;
    const requestId = `idle-openai-${crypto.randomUUID()}`;
    const res = await executeMessages(
      {
        model: "fix-idle-openai",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
      { path: "/v1/messages", requestId },
    );
    expect(res.status).toBe(200);
    const text = await withTimeout(res.text(), 2000, "idle openai stream");
    expect(text).toContain("event: error");
    expect(text).toContain("idle timeout");
    expect(text).not.toContain("event: message_stop");
    const log = await waitForLog(requestId);
    expect(log?.ok).toBe(0);
  });

  test("idle Anthropic passthrough stream fails within timeout and logs error", async () => {
    (config as any).streamIdleTimeoutMs = 80;
    const requestId = `idle-claude-${crypto.randomUUID()}`;
    const res = await executeMessages(
      {
        model: "fix-idle-claude",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
      { path: "/v1/messages", requestId },
    );
    expect(res.status).toBe(200);
    const text = await withTimeout(res.text(), 2000, "idle claude stream");
    expect(text).toContain("event: error");
    expect(text).toContain("idle timeout");
    expect(text).not.toContain("event: message_stop");
    const log = await waitForLog(requestId);
    expect(log?.ok).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Outbound redirect hardening                                             */
/* -------------------------------------------------------------------------- */

describe("outbound redirect hardening", () => {
  test("inference fetch does not follow a 3xx or leak credentials", async () => {
    secondHits = 0;
    secondAuth = null;
    const requestId = `redirect-openai-${crypto.randomUUID()}`;
    const res = await executeMessages(
      {
        model: "fix-redirect-openai",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      },
      { path: "/v1/messages", requestId },
    );
    expect(res.status).toBe(502);
    const json = (await res.json()) as any;
    expect(json.error.message).toMatch(/redirect|302/i);
    expect(secondHits).toBe(0);
    expect(secondAuth).toBeNull();
    expect((await waitForLog(requestId))?.ok).toBe(0);
  });

  test("count_tokens does not follow a redirect or leak credentials", async () => {
    secondHits = 0;
    secondAuth = null;
    const tokens = await countTokens({
      model: "fix-redirect-claude",
      messages: [{ role: "user", content: "hello world" }],
    });
    expect(typeof tokens).toBe("number");
    expect(Number.isFinite(tokens)).toBe(true);
    expect(secondHits).toBe(0);
    expect(secondAuth).toBeNull();
  });
});
