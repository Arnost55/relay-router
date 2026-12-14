import { afterAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";

const { otelMiddleware, flushOtel, resetOtelForTests } = await import("../src/otel");

const app = new Hono();
app.use("*", otelMiddleware);
app.get("/hello", (c) => {
  c.header("x-request-id", "req-otel-1");
  return c.json({ ok: true });
});
app.get("/boom", () => new Response("nope", { status: 500 }));

const received: any[] = [];
let collector: ReturnType<typeof Bun.serve>;

function configure() {
  collector = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      received.push(body);
      return Response.json({});
    },
  });
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${collector.port}/v1/traces`;
  process.env.OTEL_SERVICE_NAME = "relay-test";
  process.env.OTEL_TRACES_SAMPLE_RATIO = "1";
}

configure();

afterAll(() => {
  delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_SERVICE_NAME;
  delete process.env.OTEL_TRACES_SAMPLE_RATIO;
  resetOtelForTests();
  collector.stop(true);
});

describe("OTLP trace export", () => {
  test("exports a traceparent-linked span with request attributes", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parentSpanId = "00f067aa0ba902b7";
    const res = await app.request("/hello", {
      headers: { traceparent: `00-${traceId}-${parentSpanId}-01` },
    });
    expect(res.status).toBe(200);
    await flushOtel();

    expect(received.length).toBeGreaterThanOrEqual(1);
    const payload = received[received.length - 1];
    const resource = payload.resourceSpans[0].resource;
    const serviceAttr = resource.attributes.find(
      (a: any) => a.key === "service.name",
    );
    expect(serviceAttr.value.stringValue).toBe("relay-test");

    const spans = payload.resourceSpans[0].scopeSpans[0].spans;
    const span = spans.find(
      (s: any) => s.traceId === traceId && s.parentSpanId === parentSpanId,
    );
    expect(span).toBeDefined();
    expect(span.name).toBe("GET /hello");
    expect(span.status.code).toBe(1);
    const attributes = Object.fromEntries(
      span.attributes.map((a: any) => [
        a.key,
        a.value.stringValue ?? a.value.intValue ?? a.value.boolValue,
      ]),
    );
    expect(attributes["url.path"]).toBe("/hello");
    expect(attributes["http.response.status_code"]).toBe("200");
    expect(attributes["relay.request_id"]).toBe("req-otel-1");
  });

  test("marks 5xx spans as errors", async () => {
    const res = await app.request("/boom");
    expect(res.status).toBe(500);
    await flushOtel();
    const payload = received[received.length - 1];
    const spans = payload.resourceSpans[0].scopeSpans[0].spans;
    const span = spans.find((s: any) => s.name === "GET /boom");
    expect(span).toBeDefined();
    expect(span.status.code).toBe(2);
  });

  test("is a no-op when no OTLP endpoint is configured", async () => {
    resetOtelForTests();
    const before = received.length;
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    await app.request("/hello");
    await flushOtel();
    expect(received.length).toBe(before);
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${collector.port}/v1/traces`;
  });
});
