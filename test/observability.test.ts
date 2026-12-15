import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";

const { getCatalog, invalidateCatalog } = await import("../src/catalog");
const { config } = await import("../src/config");
const { executeMessages } = await import("../src/core");
const store = await import("../src/store");
const metrics = await import("../src/metrics");
const { tryAcquire, release, resetConcurrency } = await import(
  "../src/concurrency"
);
const { otelMiddleware, flushOtel, resetOtelForTests } = await import(
  "../src/otel"
);

const encoder = new TextEncoder();

const MODELS = [
  "obs-primary-claude",
  "obs-fallback-claude",
  "obs-trunc-claude",
  "obs-normal-claude",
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

function sseResponse(chunks: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

let server: ReturnType<typeof Bun.serve>;
let providerId = "";
const originalFallback = store.getFallbackChain();

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: MODELS.map((id) => ({ id, name: id })),
        });
      }
      if (url.pathname === "/v1/messages") {
        const body = (await req.json().catch(() => ({}))) as any;
        const model = String(body?.model ?? "");
        if (model.includes("primary")) {
          return new Response(
            JSON.stringify({ error: { message: "primary exploded" } }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (model.includes("trunc")) {
          return sseResponse([MESSAGE_START + TEXT_DELTA]);
        }
        if (body?.stream) {
          return sseResponse([MESSAGE_START + TEXT_DELTA + MESSAGE_TAIL]);
        }
        return Response.json({
          id: "msg_mock",
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const provider = store.createProvider({
    name: "Observability Mock",
    type: "commandcode",
    base_url: `http://127.0.0.1:${server.port}/v1`,
    api_key: "mock-key",
    enabled: true,
  });
  providerId = provider.id;
  store.setFallbackChain(["obs-fallback-claude"]);
  invalidateCatalog();
  await getCatalog(true);
});

afterAll(() => {
  try {
    store.deleteProvider(providerId);
  } catch {
    /* ignore */
  }
  store.setFallbackChain(originalFallback);
  invalidateCatalog();
  try {
    server.stop(true);
  } catch {
    /* ignore */
  }
});

beforeEach(() => {
  metrics.resetMetrics();
});

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function collectSpans(payloads: any[]): any[] {
  const spans: any[] = [];
  for (const payload of payloads) {
    for (const resource of payload?.resourceSpans ?? []) {
      for (const scope of resource?.scopeSpans ?? []) {
        spans.push(...(scope?.spans ?? []));
      }
    }
  }
  return spans;
}

function attrMap(span: any): Record<string, unknown> {
  return Object.fromEntries(
    (span?.attributes ?? []).map((a: any) => [
      a.key,
      a.value.stringValue ?? a.value.intValue ?? a.value.boolValue,
    ]),
  );
}

describe("request-level Prometheus metrics", () => {
  test("renders valid Prometheus text with HELP/TYPE, labels and histograms", () => {
    metrics.incInflight();
    metrics.incInflight();
    metrics.decInflight();
    metrics.recordClientRequest({
      model: "glm-4.6",
      status: 200,
      stream: false,
      durationSeconds: 0.123,
    });
    metrics.recordClientRequest({
      model: 'bad"model\nname',
      status: 502,
      stream: true,
      durationSeconds: 2,
    });
    metrics.recordUpstreamAttempt({
      provider: "Mock",
      model: "upstream-x",
      status: 200,
    });
    metrics.recordConcurrencyRejected();
    metrics.recordStreamError("truncated");
    metrics.addStreamBytes("outbound", 123);

    const text = metrics.renderMetrics();

    expect(text).toContain(
      'relay_client_requests_total{model="glm-4.6",status="200"} 1',
    );
    expect(text).toContain(
      'relay_client_requests_total{model="bad\\"model name",status="502"} 1',
    );
    expect(text).toContain(
      'relay_upstream_attempts_total{provider="Mock",model="upstream-x",status="200"} 1',
    );
    expect(text).toContain("relay_inflight_requests 1");
    expect(text).toContain("relay_concurrency_rejected_total 1");
    expect(text).toContain('relay_stream_errors_total{kind="truncated"} 1');
    expect(text).toContain(
      'relay_stream_bytes_total{direction="outbound"} 123',
    );
    expect(text).toContain(
      'relay_request_duration_seconds_count{model="glm-4.6",stream="false"} 1',
    );
    expect(text).toContain(
      'relay_request_duration_seconds_bucket{model="glm-4.6",stream="false",le="+Inf"} 1',
    );
    expect(text).toContain("# TYPE relay_request_duration_seconds histogram");
    expect(text).toContain("# TYPE relay_cache_entries gauge");
    expect(text).toContain("# TYPE relay_circuit_breaker_state gauge");

    // Every non-comment line must be a valid Prometheus sample.
    for (const line of text.split("\n")) {
      if (!line) continue;
      if (line.startsWith("#")) {
        expect(line).toMatch(/^# (HELP|TYPE) [a-zA-Z_:][a-zA-Z0-9_:]*/);
        continue;
      }
      expect(line).toMatch(
        /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{.*\})? -?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i,
      );
    }
  });

  test("counts one client request while recording every upstream attempt", async () => {
    const previousRetryAttempts = config.retryAttempts;
    Object.assign(config, { retryAttempts: 1 });
    let res: Response;
    try {
      res = await executeMessages(
        {
          model: "obs-primary-claude",
          max_tokens: 8,
          messages: [{ role: "user", content: "hi" }],
        },
        { path: "/v1/messages", requestId: `obs-fallback-${crypto.randomUUID()}` },
      );
    } finally {
      Object.assign(config, { retryAttempts: previousRetryAttempts });
    }
    expect(res.status).toBe(200);

    const text = metrics.renderMetrics();
    expect(text).toContain(
      'relay_client_requests_total{model="obs-primary-claude",status="200"} 1',
    );
    expect(
      (text.match(/relay_client_requests_total\{/g) ?? []).length,
    ).toBe(1);
    // retryAttempts=1 means two tries of the primary, then one fallback.
    expect(text).toContain(
      'relay_upstream_attempts_total{provider="Observability Mock",model="obs-primary-claude",status="500"} 2',
    );
    expect(text).toContain(
      'relay_upstream_attempts_total{provider="Observability Mock",model="obs-fallback-claude",status="200"} 1',
    );
    expect(text).toContain("relay_inflight_requests 0");
  });

  test("records concurrency rejections and never leaks the inflight gauge", async () => {
    const previousLimit = config.maxConcurrentRequests;
    Object.assign(config, { maxConcurrentRequests: 1 });
    expect(tryAcquire()).toBe(true);
    try {
      const res = await executeMessages(
        {
          model: "blocked-model",
          messages: [{ role: "user", content: "hi" }],
        },
        { path: "/v1/messages" },
      );
      expect(res.status).toBe(429);
      const text = metrics.renderMetrics();
      expect(text).toContain("relay_concurrency_rejected_total 1");
      expect(text).toContain(
        'relay_client_requests_total{model="blocked-model",status="429"} 1',
      );
      expect(text).toContain("relay_inflight_requests 0");
    } finally {
      release();
      resetConcurrency();
      Object.assign(config, { maxConcurrentRequests: previousLimit });
    }
  });

  test("records stream errors and releases inflight when a stream truncates", async () => {
    const res = await executeMessages(
      {
        model: "obs-trunc-claude",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
      { path: "/v1/messages", requestId: `obs-trunc-${crypto.randomUUID()}` },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("event: error");

    await waitFor(
      () => metrics.renderMetrics().includes('relay_stream_errors_total{kind="upstream"} 1'),
      "stream error metric",
    );
    const rendered = metrics.renderMetrics();
    expect(rendered).toContain(
      'relay_client_requests_total{model="obs-trunc-claude",status="502"} 1',
    );
    expect(rendered).toContain('relay_stream_errors_total{kind="upstream"} 1');
    expect(rendered).toContain('relay_stream_bytes_total{direction="outbound"}');
    expect(rendered).toContain("relay_inflight_requests 0");
  });
});

describe("streaming-aware OTel spans", () => {
  test("keeps the request span open until the SSE body finishes and emits attempt child spans", async () => {
    const received: any[] = [];
    const collector = Bun.serve({
      port: 0,
      async fetch(req) {
        received.push(await req.json());
        return Response.json({});
      },
    });
    const previous = {
      traces: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
      endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      ratio: process.env.OTEL_TRACES_SAMPLE_RATIO,
      service: process.env.OTEL_SERVICE_NAME,
    };
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${collector.port}/v1/traces`;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.OTEL_TRACES_SAMPLE_RATIO = "1";
    process.env.OTEL_SERVICE_NAME = "relay-observability-test";
    resetOtelForTests();

    const app = new Hono();
    app.use("*", otelMiddleware);
    app.post("/stream", async (c) => {
      const body = (await c.req.json()) as any;
      return executeMessages(body, { path: "/stream" });
    });

    try {
      const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
      const parentSpanId = "00f067aa0ba902b7";
      const res = await app.request("/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          traceparent: `00-${traceId}-${parentSpanId}-01`,
        },
        body: JSON.stringify({
          model: "obs-normal-claude",
          max_tokens: 16,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(res.status).toBe(200);

      // While the stream is open only the (already completed) upstream child
      // span may be exported; the request span must still be pending.
      await flushOtel();
      expect(
        collectSpans(received).some((span) => span.name === "POST /stream"),
      ).toBe(false);

      const text = await res.text();
      expect(text).toContain("event: message_stop");
      await flushOtel();

      const spans = collectSpans(received);
      const requestSpan = spans.find(
        (span) =>
          span.traceId === traceId &&
          span.parentSpanId === parentSpanId &&
          span.name === "POST /stream",
      );
      expect(requestSpan).toBeDefined();
      expect(requestSpan.status.code).toBe(1);
      const child = spans.find(
        (span) =>
          span.parentSpanId === requestSpan.spanId &&
          span.name === "upstream attempt",
      );
      expect(child).toBeDefined();
      const childAttrs = attrMap(child);
      expect(childAttrs["relay.upstream.provider"]).toBe("Observability Mock");
      expect(childAttrs["relay.upstream.model"]).toBe("obs-normal-claude");
      expect(childAttrs["relay.upstream.duration_ms"]).toBeDefined();

      // A truncated stream emits an SSE error frame; the request span must be
      // exported as failed with the stream error attribute.
      resetOtelForTests();
      const errorTraceId = "5bf92f3577b34da6a3ce929d0e0e4737";
      const errorRes = await app.request("/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          traceparent: `00-${errorTraceId}-${parentSpanId}-01`,
        },
        body: JSON.stringify({
          model: "obs-trunc-claude",
          max_tokens: 16,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(errorRes.status).toBe(200);
      await errorRes.text();
      await flushOtel();

      const errorSpan = collectSpans(received).find(
        (span) =>
          span.traceId === errorTraceId &&
          span.name === "POST /stream" &&
          span.parentSpanId === parentSpanId,
      );
      expect(errorSpan).toBeDefined();
      expect(errorSpan.status.code).toBe(2);
      expect(attrMap(errorSpan)["relay.stream.error"]).toBe(true);
    } finally {
      resetOtelForTests();
      if (previous.traces === undefined) {
        delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
      } else {
        process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = previous.traces;
      }
      if (previous.endpoint === undefined) {
        delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      } else {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous.endpoint;
      }
      if (previous.ratio === undefined) {
        delete process.env.OTEL_TRACES_SAMPLE_RATIO;
      } else {
        process.env.OTEL_TRACES_SAMPLE_RATIO = previous.ratio;
      }
      if (previous.service === undefined) {
        delete process.env.OTEL_SERVICE_NAME;
      } else {
        process.env.OTEL_SERVICE_NAME = previous.service;
      }
      collector.stop(true);
    }
  });
});
