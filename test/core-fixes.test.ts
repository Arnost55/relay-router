import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";
import { breakerSnapshot, resetBreakers } from "../src/breaker";
import { cacheClear } from "../src/cache";
import { getCatalog, invalidateCatalog } from "../src/catalog";
import { config } from "../src/config";
import { countTokens } from "../src/core";
import { db } from "../src/db";
import { createApiKey, revokeApiKey } from "../src/keys";
import {
  aliasFor,
  getClaudeExposure,
  setClaudeExposure,
} from "../src/model-exposure";
import { openaiToAnthropicRequest } from "../src/openai-translate";
import { openai } from "../src/routes/openai";
import { v1 } from "../src/routes/v1";
import { resetState } from "../src/state";
import * as store from "../src/store";
import {
  passthroughAnthropicStream,
  transformOpenAIStream,
  type Usage,
} from "../src/stream";

const MODELS = [
  "acme/corefix-primary",
  "acme/corefix-fallback",
  "acme/corefix-hidden",
  "acme/corefix-rate429",
  "acme/corefix-over529",
  "acme/corefix-unauth",
  "acme/corefix-claude-count",
  "acme/corefix-slow-claude",
  "acme/corefix-slow-openai",
  "acme/corefix-cancel-claude",
  "acme/corefix-crlf-claude",
];

const encoder = new TextEncoder();

const app = new Hono();
app.route("/v1", v1);
app.route("/v1", openai);

const auth = { "x-api-key": "test-key", "content-type": "application/json" };

let server: ReturnType<typeof Bun.serve>;
let provider: ReturnType<typeof store.createProvider>;

const originalHidden = store.getHiddenModels();
const originalFallback = store.getFallbackChain();
const originalExposure = getClaudeExposure();
const configDefaults = {
  upstreamTimeoutMs: config.upstreamTimeoutMs,
  retryAttempts: config.retryAttempts,
  retryBaseMs: config.retryBaseMs,
  rateLimitRpm: config.rateLimitRpm,
  responseCacheTtlMs: config.responseCacheTtlMs,
  breakerFailureThreshold: config.breakerFailureThreshold,
};

function anthropicFrame(event: string, data: unknown, crlf = false): string {
  const nl = crlf ? "\r\n" : "\n";
  return `event: ${event}${nl}data: ${JSON.stringify(data)}${nl}${nl}`;
}

function textDelta(text: string, crlf = false): string {
  return anthropicFrame(
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    crlf,
  );
}

function streamingResponse(
  steps: { delayMs: number; text: string }[],
  leaveOpen = false,
): Response {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          /* stream was cancelled */
        }
      };
      let index = 0;
      const run = () => {
        if (index >= steps.length) {
          if (!leaveOpen) {
            try {
              controller.close();
            } catch {
              /* ignore */
            }
          }
          return;
        }
        const step = steps[index++]!;
        if (step.delayMs > 0) {
          timer = setTimeout(() => {
            send(step.text);
            run();
          }, step.delayMs);
        } else {
          send(step.text);
          run();
        }
      };
      run();
    },
    cancel() {
      if (timer) clearTimeout(timer);
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  });
}

function messageStart(model: string, crlf = false): string {
  return anthropicFrame(
    "message_start",
    {
      type: "message_start",
      message: {
        id: "msg_mock",
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    },
    crlf,
  );
}

function blockStart(crlf = false): string {
  return anthropicFrame(
    "content_block_start",
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    crlf,
  );
}

function anthropicTail(text: string, crlf = false): string {
  return (
    textDelta(text, crlf) +
    anthropicFrame("content_block_stop", { type: "content_block_stop", index: 0 }, crlf) +
    anthropicFrame(
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      },
      crlf,
    ) +
    anthropicFrame("message_stop", { type: "message_stop" }, crlf)
  );
}

function anthropicStreamResponse(model: string): Response {
  const start = messageStart(model) + blockStart();
  if (model.includes("crlf")) {
    return streamingResponse(
      [
        {
          delayMs: 0,
          text: messageStart(model, true) + blockStart(true) + textDelta("crlf-hello", true),
        },
      ],
      true,
    );
  }
  if (model.includes("slow-claude")) {
    return streamingResponse([
      { delayMs: 0, text: start + textDelta("slow-a") },
      { delayMs: 250, text: anthropicTail("slow-b") },
    ]);
  }
  if (model.includes("cancel-claude")) {
    return streamingResponse([
      { delayMs: 0, text: start + textDelta("partial") },
      { delayMs: 2_000, text: anthropicTail("late") },
    ]);
  }
  return streamingResponse([
    { delayMs: 0, text: start + anthropicTail("stream-ok") },
  ]);
}

function openAIStreamResponse(model: string): Response {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl_mock",
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  if (model.includes("slow-openai")) {
    return streamingResponse([
      { delayMs: 0, text: chunk({ role: "assistant", content: "openai-a" }) },
      {
        delayMs: 250,
        text: chunk({ content: "openai-b" }) + chunk({}, "stop") + "data: [DONE]\n\n",
      },
    ]);
  }
  return streamingResponse([
    {
      delayMs: 0,
      text:
        chunk({ role: "assistant", content: "openai-stream" }) +
        chunk({}, "stop") +
        "data: [DONE]\n\n",
    },
  ]);
}

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({ data: MODELS.map((id) => ({ id, name: id })) });
      }
      if (url.pathname === "/v1/messages/count_tokens") {
        return Response.json({ input_tokens: 42 });
      }
      if (url.pathname === "/v1/messages" || url.pathname === "/v1/chat/completions") {
        const isAnthropic = url.pathname.endsWith("/messages");
        let body: any = {};
        try {
          body = await req.json();
        } catch {
          /* ignore */
        }
        const model = String(body?.model ?? "");
        if (model.includes("rate429")) {
          return Response.json(
            {
              type: "error",
              error: { type: "rate_limit_error", message: "too many requests" },
            },
            { status: 429 },
          );
        }
        if (model.includes("over529")) {
          return Response.json(
            {
              type: "error",
              error: { type: "overloaded_error", message: "overloaded" },
            },
            { status: 529 },
          );
        }
        if (model.includes("unauth")) {
          return Response.json(
            {
              type: "error",
              error: { type: "authentication_error", message: "bad key" },
            },
            { status: 401 },
          );
        }
        if (isAnthropic) {
          if (body.stream) return anthropicStreamResponse(model);
          return Response.json({
            id: "msg_mock",
            type: "message",
            role: "assistant",
            model,
            content: [{ type: "text", text: `anthropic-ok:${model}` }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 1 },
          });
        }
        if (body.stream) return openAIStreamResponse(model);
        return Response.json({
          id: "chatcmpl_mock",
          object: "chat.completion",
          created: 0,
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `openai-ok:${model}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  provider = store.createProvider({
    name: "CoreFix Mock",
    type: "commandcode",
    base_url: `http://127.0.0.1:${server.port}/v1`,
    api_key: "mock-key",
    enabled: true,
  });
  invalidateCatalog();
  await getCatalog(true);
});

afterEach(() => {
  Object.assign(config as any, configDefaults);
  store.setHiddenModels([...originalHidden]);
  store.setFallbackChain(originalFallback);
  setClaudeExposure(originalExposure);
  resetBreakers();
  cacheClear();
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
  store.setHiddenModels([...originalHidden]);
  store.setFallbackChain(originalFallback);
  setClaudeExposure(originalExposure);
});

function streamFrom(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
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

describe("streaming abort timer", () => {
  test("long streams survive past UPSTREAM_TIMEOUT_MS in both upstream modes", async () => {
    (config as any).upstreamTimeoutMs = 80;

    const anthropicRes = await app.request("/v1/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "corefix-slow-claude",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(anthropicRes.status).toBe(200);
    const anthropicText = await anthropicRes.text();
    expect(anthropicText).toContain("slow-b");

    const openaiRes = await app.request("/v1/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "corefix-slow-openai",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(openaiRes.status).toBe(200);
    const openaiText = await openaiRes.text();
    expect(openaiText).toContain("openai-b");
  });

  test("client cancellation finalizes the stream log exactly once", async () => {
    const requestId = `corefix-cancel-${crypto.randomUUID()}`;
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { ...auth, "x-request-id": requestId },
      body: JSON.stringify({
        model: "corefix-cancel-claude",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const row = db
      .query<{ c: number }, [string]>(
        "SELECT COUNT(*) AS c FROM logs WHERE request_id = ?",
      )
      .get(requestId)!;
    expect(row.c).toBe(1);
  });
});

describe("CRLF-framed SSE", () => {
  test("transformOpenAIStream emits CRLF frames incrementally", async () => {
    const crlfFrame = `data: ${JSON.stringify({
      choices: [{ delta: { content: "crlf-unit" } }],
    })}\r\n\r\n`;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(crlfFrame));
      },
    });
    const stream = transformOpenAIStream(upstream, "m", { input: 0, output: 0 });
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("crlf-unit")) {
      const result = await withTimeout(reader.read(), 300, "CRLF chunk");
      if (result.done) break;
      text += decoder.decode(result.value, { stream: true });
    }
    expect(text).toContain("crlf-unit");
    await reader.cancel();
  });

  test("openai route parses CRLF-framed Anthropic SSE incrementally", async () => {
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "corefix-crlf-claude",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("crlf-hello")) {
      const result = await withTimeout(reader.read(), 300, "OpenAI CRLF chunk");
      if (result.done) break;
      text += decoder.decode(result.value, { stream: true });
    }
    expect(text).toContain("crlf-hello");
    await reader.cancel();
  });

  test("passthroughAnthropicStream sniffs usage from CRLF frames", async () => {
    const startFrame = `event: message_start\r\ndata: ${JSON.stringify({
      type: "message_start",
      message: { usage: { input_tokens: 7, output_tokens: 3 } },
    })}\r\n\r\n`;
    const deltaFrame = `event: content_block_delta\r\ndata: ${JSON.stringify({
      type: "content_block_delta",
      delta: { type: "text_delta", text: "hi" },
    })}\r\n\r\n`;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(startFrame + deltaFrame));
        controller.close();
      },
    });
    const usage: Usage = { input: 0, output: 0 };
    const stream = passthroughAnthropicStream(upstream, usage);
    const reader = stream.getReader();
    let bytes = 0;
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      bytes += result.value?.length ?? 0;
    }
    expect(bytes).toBeGreaterThan(0);
    expect(usage.input).toBe(7);
    expect(usage.output).toBe(3);
  });
});

describe("parallel tool calls without index", () => {
  test("allocates a new buffer when the tool call id changes", async () => {
    const stream = transformOpenAIStream(
      streamFrom([
        frame({
          choices: [
            {
              delta: {
                tool_calls: [
                  { id: "call_a", function: { name: "fn_a", arguments: '{"a"' } },
                ],
              },
            },
          ],
        }),
        frame({
          choices: [
            { delta: { tool_calls: [{ function: { arguments: ":1}" } }] } },
          ],
        }),
        frame({
          choices: [
            {
              delta: {
                tool_calls: [
                  { id: "call_b", function: { name: "fn_b", arguments: "{}" } },
                ],
              },
            },
          ],
        }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
        "data: [DONE]\n\n",
      ]),
      "m",
      { input: 0, output: 0 },
    );
    const events = await collect(stream);
    const starts = events.filter(
      (e) =>
        e.event === "content_block_start" &&
        e.data.content_block.type === "tool_use",
    );
    expect(starts).toHaveLength(2);
    expect(starts.map((e) => e.data.content_block.name)).toEqual(["fn_a", "fn_b"]);
    const argsByIndex = new Map<number, string>();
    for (const event of events) {
      if (
        event.event === "content_block_delta" &&
        event.data.delta.type === "input_json_delta"
      ) {
        const index = event.data.index as number;
        argsByIndex.set(
          index,
          (argsByIndex.get(index) ?? "") + event.data.delta.partial_json,
        );
      }
    }
    expect(argsByIndex.get(starts[0]!.data.index)).toBe('{"a":1}');
    expect(argsByIndex.get(starts[1]!.data.index)).toBe("{}");
  });
});

describe("openai translation", () => {
  test("defaults max_tokens only when neither field is present", () => {
    const base = { model: "m", messages: [{ role: "user", content: "hi" }] };
    expect(openaiToAnthropicRequest(base).max_tokens).toBe(4096);
    expect(
      openaiToAnthropicRequest({ ...base, max_completion_tokens: 123 }).max_tokens,
    ).toBe(123);
    expect(
      openaiToAnthropicRequest({
        ...base,
        max_tokens: 55,
        max_completion_tokens: 123,
      }).max_tokens,
    ).toBe(55);
  });

  test("filters empty text blocks and drops empty assistant prefills", () => {
    const out = openaiToAnthropicRequest({
      model: "m",
      messages: [
        { role: "user", content: "" },
        { role: "assistant", content: "" },
        {
          role: "user",
          content: [
            { type: "text", text: "" },
            { type: "text", text: "kept" },
          ],
        },
      ],
    });
    expect(out.messages.map((m: any) => m.role)).toEqual(["user", "user"]);
    for (const message of out.messages) {
      for (const block of message.content) {
        if (block.type === "text") expect(block.text.length).toBeGreaterThan(0);
      }
    }
    expect(out.messages[1].content).toEqual([{ type: "text", text: "kept" }]);
  });
});

describe("openai route rate limiting and request ids", () => {
  test("enforces the per-key rate limit in OpenAI error shape", async () => {
    resetState();
    (config as any).rateLimitRpm = 1;
    const created = createApiKey({
      name: "CoreFix rate limit",
      allowedModels: ["corefix-*"],
    });
    try {
      const headers = { "x-api-key": created.secret, "content-type": "application/json" };
      const body = JSON.stringify({
        model: "corefix-primary",
        messages: [{ role: "user", content: "hi" }],
      });
      const first = await app.request("/v1/chat/completions", {
        method: "POST",
        headers,
        body,
      });
      expect(first.status).toBe(200);

      const second = await app.request("/v1/chat/completions", {
        method: "POST",
        headers,
        body,
      });
      expect(second.status).toBe(429);
      expect(second.headers.get("retry-after")).toBeTruthy();
      const json = (await second.json()) as any;
      expect(json.error.type).toBe("rate_limit_error");
      expect(json.error.code).toBe("rate_limit_error");
      expect(json.error.message).toBeTruthy();
    } finally {
      revokeApiKey(created.key.id);
    }
  });

  test("propagates request id into the log", async () => {
    const requestId = `corefix-oai-${crypto.randomUUID()}`;
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { ...auth, "x-request-id": requestId },
      body: JSON.stringify({
        model: "corefix-primary",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const row = db
      .query<{ c: number }, [string]>(
        "SELECT COUNT(*) AS c FROM logs WHERE request_id = ?",
      )
      .get(requestId)!;
    expect(row.c).toBe(1);
  });
});

describe("hidden models, fallback, and upstream statuses", () => {
  test("a hidden alias primary is not masked by the fallback chain", async () => {
    setClaudeExposure("selected");
    store.setModelVisibility("corefix-hidden", false);
    store.setFallbackChain(["corefix-fallback"]);
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: aliasFor("corefix-hidden"),
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(404);
    const json = (await res.json()) as any;
    expect(json.error.type).toBe("not_found_error");
  });

  test("allowed primaries that fail upstream still fall back", async () => {
    (config as any).retryAttempts = 0;
    store.setFallbackChain(["corefix-fallback"]);
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "corefix-rate429",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.content[0].text).toContain("corefix-fallback");
  });

  test("429 and 529 are preserved when no fallback remains", async () => {
    (config as any).retryAttempts = 0;
    (config as any).retryBaseMs = 0;

    const r429 = await app.request("/v1/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "corefix-rate429",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(r429.status).toBe(429);
    expect(((await r429.json()) as any).error.type).toBe("rate_limit_error");

    const r529 = await app.request("/v1/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "corefix-over529",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(r529.status).toBe(529);
    expect(((await r529.json()) as any).error.type).toBe("overloaded_error");
  });

  test("provider 401 records a breaker failure", async () => {
    resetBreakers();
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "corefix-unauth",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(502);
    const snapshot = breakerSnapshot().find((entry) => entry.id === provider.id);
    expect(snapshot?.failures).toBeGreaterThanOrEqual(1);
  });

  test("countTokens does not proxy hidden models", async () => {
    setClaudeExposure("selected");
    const visible = await countTokens({
      model: "corefix-claude-count",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(visible).toBe(42);
    store.setModelVisibility("corefix-claude-count", false);
    const hidden = await countTokens({
      model: "corefix-claude-count",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(hidden).not.toBe(42);
  });
});

describe("response cache key", () => {
  test("includes thinking, top_k, metadata, and forwarded headers", async () => {
    (config as any).responseCacheTtlMs = 60_000;
    cacheClear();
    const call = (extra: Record<string, unknown>, headers: Record<string, string> = {}) =>
      app.request("/v1/messages", {
        method: "POST",
        headers: { ...auth, ...headers },
        body: JSON.stringify({
          model: "corefix-primary",
          max_tokens: 16,
          messages: [{ role: "user", content: "cache thinking" }],
          ...extra,
        }),
      });

    const first = await call({});
    expect(first.status).toBe(200);
    expect(first.headers.get("x-router-cache")).toBeNull();

    const thinking = await call({ thinking: { type: "enabled", budget_tokens: 1024 } });
    expect(thinking.status).toBe(200);
    expect(thinking.headers.get("x-router-cache")).toBeNull();

    const thinkingAgain = await call({
      thinking: { type: "enabled", budget_tokens: 1024 },
    });
    expect(thinkingAgain.headers.get("x-router-cache")).toBe("hit");

    const withHeader = await call({}, { "anthropic-beta": "cache-key-test" });
    expect(withHeader.headers.get("x-router-cache")).toBeNull();

    const withTopK = await call({ top_k: 5 });
    expect(withTopK.headers.get("x-router-cache")).toBeNull();

    const withMetadata = await call({ metadata: { user_id: "u1" } });
    expect(withMetadata.headers.get("x-router-cache")).toBeNull();
  });
});
