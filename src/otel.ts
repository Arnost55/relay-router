import type { MiddlewareHandler } from "hono";
import { config } from "./config";
import type { ResolvedAuth } from "./keys";

interface OtelConfig {
  tracesUrl: string;
  serviceName: string;
  headers: Record<string, string>;
  sampleRatio: number;
}

interface OtelAttribute {
  key: string;
  value: Record<string, unknown>;
}

interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startNs: bigint;
  endNs: bigint;
  attributes: OtelAttribute[];
  statusCode: number;
}

const MAX_BUFFER = 1024;
const FLUSH_THRESHOLD = 64;
const FLUSH_INTERVAL_MS = 5000;

let buffer: SpanRecord[] = [];
let timer: ReturnType<typeof setInterval> | null = null;
let flushInFlight: Promise<void> | null = null;
let warned = false;

function envTrim(name: string): string {
  return (process.env[name] || "").trim();
}

let otelConfigKey: string | null = null;
let otelConfigCached: OtelConfig | null = null;

function getConfig(): OtelConfig | null {
  const endpoint = envTrim("OTEL_EXPORTER_OTLP_ENDPOINT");
  const tracesEndpoint = envTrim("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT");
  const rawHeaders = envTrim("OTEL_EXPORTER_OTLP_HEADERS");
  const ratioEnv = envTrim("OTEL_TRACES_SAMPLE_RATIO");
  const serviceEnv = envTrim("OTEL_SERVICE_NAME");
  const key = [endpoint, tracesEndpoint, rawHeaders, ratioEnv, serviceEnv].join(
    "\u0000",
  );
  if (key === otelConfigKey) return otelConfigCached;

  let value: OtelConfig | null = null;
  if (endpoint || tracesEndpoint) {
    const tracesUrl =
      tracesEndpoint || `${endpoint.replace(/\/+$/, "")}/v1/traces`;
    const headers: Record<string, string> = {};
    if (rawHeaders) {
      for (const pair of rawHeaders.split(",")) {
        const index = pair.indexOf("=");
        if (index > 0) {
          headers[pair.slice(0, index).trim()] = decodeURIComponent(
            pair.slice(index + 1).trim(),
          );
        }
      }
    }
    const ratioRaw = Number(ratioEnv || "1");
    const sampleRatio = Number.isFinite(ratioRaw)
      ? Math.min(Math.max(ratioRaw, 0), 1)
      : 1;
    value = {
      tracesUrl,
      serviceName: serviceEnv || "relay",
      headers,
      sampleRatio,
    };
  }
  otelConfigKey = key;
  otelConfigCached = value;
  return value;
}

function randomHex(bytes: number): string {
  const array = new Uint8Array(bytes);
  crypto.getRandomValues(array);
  let out = "";
  for (const byte of array) out += byte.toString(16).padStart(2, "0");
  return out;
}

function parseTraceparent(
  value: string,
): { traceId: string; parentSpanId: string } | null {
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(value.trim());
  if (!match) return null;
  const traceId = match[1]!.toLowerCase();
  const parentSpanId = match[2]!.toLowerCase();
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return null;
  return { traceId, parentSpanId };
}

function isSampled(traceId: string, ratio: number): boolean {
  if (ratio >= 1) return true;
  if (ratio <= 0) return false;
  const value = parseInt(traceId.slice(0, 8), 16) / 0xffffffff;
  return value < ratio;
}

function attr(
  key: string,
  value: string | number | boolean | undefined | null,
): OtelAttribute | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    return { key, value: { intValue: String(Math.trunc(value)) } };
  }
  if (typeof value === "boolean") {
    return { key, value: { boolValue: value } };
  }
  return { key, value: { stringValue: String(value).slice(0, 512) } };
}

function compress(attrs: (OtelAttribute | null)[]): OtelAttribute[] {
  return attrs.filter((item): item is OtelAttribute => item !== null);
}

function ensureTimer(): void {
  if (timer) return;
  timer = setInterval(() => {
    void flushOtel();
  }, FLUSH_INTERVAL_MS);
  (timer as { unref?: () => void }).unref?.();
}

export const otelMiddleware: MiddlewareHandler = async (c, next) => {
  const cfg = getConfig();
  if (!cfg) return next();
  // Buffer full and no flush in flight: skip id allocation/tracing entirely.
  if (buffer.length >= MAX_BUFFER && !flushInFlight) return next();

  const incoming = parseTraceparent(c.req.header("traceparent") || "");
  const traceId = incoming?.traceId ?? randomHex(16);
  if (!isSampled(traceId, cfg.sampleRatio)) return next();

  const spanId = randomHex(8);
  const startedAtMs = Date.now();
  const startedHr = process.hrtime.bigint();
  await next();

  try {
    const durationNs = process.hrtime.bigint() - startedHr;
    const startNs = BigInt(startedAtMs) * 1_000_000n;
    const status = c.res.status;
    const auth = c.get("auth") as ResolvedAuth | undefined;
    const routePath =
      (c.req as unknown as { routePath?: string }).routePath || c.req.path;
    const name = `${c.req.method} ${routePath}`;
    const attributes = compress([
      attr("http.request.method", c.req.method),
      attr("url.path", c.req.path),
      attr("http.response.status_code", status),
      attr("relay.request_id", c.res.headers.get("x-request-id")),
      attr("enduser.id", auth?.oidc?.sub),
      attr("relay.principal_email", auth?.oidc?.email),
      attr("relay.auth_scope", auth?.scope),
      attr("relay.policy", auth?.oidcPolicy),
    ]);

    if (buffer.length >= MAX_BUFFER) return;
    buffer.push({
      traceId,
      spanId,
      parentSpanId: incoming?.parentSpanId,
      name,
      startNs,
      endNs: startNs + durationNs,
      attributes,
      statusCode: status >= 500 ? 2 : 1,
    });
    ensureTimer();
    if (buffer.length >= FLUSH_THRESHOLD && !flushInFlight) void flushOtel();
  } catch {
    /* tracing must never break requests */
  }
};

function serializeSpan(span: SpanRecord) {
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: 2,
    startTimeUnixNano: span.startNs.toString(),
    endTimeUnixNano: span.endNs.toString(),
    attributes: span.attributes,
    status: { code: span.statusCode },
  };
}

export async function flushOtel(): Promise<void> {
  const cfg = getConfig();
  if (!cfg || buffer.length === 0) return;
  if (flushInFlight) {
    await flushInFlight;
    if (buffer.length === 0) return;
  }

  const spans = buffer;
  buffer = [];
  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: compress([
            attr("service.name", cfg.serviceName),
            attr("service.version", config.version),
          ]),
        },
        scopeSpans: [
          {
            scope: { name: "relay", version: config.version },
            spans: spans.map(serializeSpan),
          },
        ],
      },
    ],
  };

  const run = (async () => {
    try {
      const response = await fetch(cfg.tracesUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...cfg.headers,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok && !warned) {
        warned = true;
        console.warn(`[otel] trace export failed: HTTP ${response.status}`);
      }
    } catch {
      if (!warned) {
        warned = true;
        console.warn("[otel] trace export failed: collector unreachable");
      }
    }
  })();

  flushInFlight = run;
  try {
    await run;
  } finally {
    if (flushInFlight === run) flushInFlight = null;
  }
}

export async function shutdownOtel(): Promise<void> {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  await flushOtel();
}

export function resetOtelForTests(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  buffer = [];
  flushInFlight = null;
  warned = false;
}
