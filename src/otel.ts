import { AsyncLocalStorage } from "node:async_hooks";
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

function redactSensitivePath(path: string): string {
  return path.replace(/(\/mcp\/web-search\/)[^/?#]+/g, "$1:token");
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

interface TraceContext {
  traceId: string;
  spanId: string;
}

const traceContext = new AsyncLocalStorage<TraceContext>();

export interface UpstreamSpanHandle {
  /** Close the child span. Idempotent; no-op when tracing is inactive. */
  end(status: number, ok?: boolean): void;
}

const NOOP_SPAN: UpstreamSpanHandle = { end() {} };

function pushSpan(span: SpanRecord): void {
  if (buffer.length >= MAX_BUFFER) return;
  buffer.push(span);
  ensureTimer();
  if (buffer.length >= FLUSH_THRESHOLD && !flushInFlight) void flushOtel();
}

/**
 * Start a child span for one upstream attempt. Returns a no-op handle when
 * OTel is disabled, the request is unsampled, or no request span is active.
 */
export function startUpstreamSpan(info: {
  provider: string;
  model: string;
}): UpstreamSpanHandle {
  const ctx = traceContext.getStore();
  if (!ctx) return NOOP_SPAN;
  if (!getConfig()) return NOOP_SPAN;
  if (buffer.length >= MAX_BUFFER && !flushInFlight) return NOOP_SPAN;
  const startMs = Date.now();
  const startHr = process.hrtime.bigint();
  const spanId = randomHex(8);
  let ended = false;
  return {
    end(status: number, ok = true) {
      if (ended) return;
      ended = true;
      try {
        const durationNs = process.hrtime.bigint() - startHr;
        const startNs = BigInt(startMs) * 1_000_000n;
        const numericStatus = Number.isFinite(status) ? Math.trunc(status) : 502;
        const attributes = compress([
          attr("relay.upstream.provider", info.provider),
          attr("relay.upstream.model", info.model),
          attr("http.response.status_code", numericStatus),
          attr(
            "relay.upstream.duration_ms",
            Math.max(0, Math.round(Number(durationNs) / 1_000_000)),
          ),
        ]);
        pushSpan({
          traceId: ctx.traceId,
          spanId,
          parentSpanId: ctx.spanId,
          name: "upstream attempt",
          startNs,
          endNs: startNs + durationNs,
          attributes,
          statusCode: ok && numericStatus < 500 ? 1 : 2,
        });
      } catch {
        /* tracing must never break requests */
      }
    },
  };
}

/**
 * Wrap an SSE response so the request span stays open until the stream ends.
 * Handles normal completion, read errors and downstream cancellation exactly
 * once; non-SSE responses are left untouched.
 */
function wrapSseResponse(
  res: Response,
  finish: (streamError: boolean, aborted: boolean, message?: string) => void,
): Response {
  const body = res.body;
  if (
    !body ||
    res.status === 204 ||
    res.status === 205 ||
    res.status === 304
  ) {
    finish(false, false);
    return res;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let recentText = "";
  let sawErrorFrame = false;
  let finalized = false;
  const done = (streamError: boolean, aborted: boolean, message?: string) => {
    if (finalized) return;
    finalized = true;
    finish(streamError || sawErrorFrame, aborted, message);
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: isDone, value } = await reader.read();
        if (isDone) {
          try {
            controller.close();
          } catch {
            /* ignore */
          }
          done(false, false);
          return;
        }
        if (value) {
          controller.enqueue(value);
          // SSE is UTF-8; retain a small tail so error frames split across
          // chunks still mark the request span as failed.
          try {
            recentText = (recentText + decoder.decode(value, { stream: true })).slice(
              -8192,
            );
            if (
              recentText.includes("event: error") &&
              /(^|\n)event: error(\r?\n)/.test(recentText)
            ) {
              sawErrorFrame = true;
            }
          } catch {
            /* ignore decode errors */
          }
        }
      } catch (err) {
        try {
          controller.error(err);
        } catch {
          /* ignore */
        }
        done(true, false, err instanceof Error ? err.message : String(err));
      }
    },
    cancel(reason) {
      try {
        void reader.cancel(reason);
      } catch {
        /* ignore */
      }
      done(false, true);
    },
  });
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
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

  await traceContext.run({ traceId, spanId }, async () => {
    await next();

    try {
      const status = c.res.status;
      const auth = c.get("auth") as ResolvedAuth | undefined;
      const routePath =
        (c.req as unknown as { routePath?: string }).routePath || c.req.path;
      const name = `${c.req.method} ${routePath}`;
      const attributes = compress([
        attr("http.request.method", c.req.method),
        attr("url.path", redactSensitivePath(c.req.path)),
        attr("http.response.status_code", status),
        attr("relay.request_id", c.res.headers.get("x-request-id")),
        attr("enduser.id", auth?.oidc?.sub),
        attr("relay.principal_email", auth?.oidc?.email),
        attr("relay.auth_scope", auth?.scope),
        attr("relay.policy", auth?.oidcPolicy),
      ]);

      const startNs = BigInt(startedAtMs) * 1_000_000n;
      let ended = false;
      const finish = (
        streamError: boolean,
        aborted: boolean,
        message?: string,
      ) => {
        if (ended) return;
        ended = true;
        try {
          const durationNs = process.hrtime.bigint() - startedHr;
          let statusCode = status >= 500 ? 2 : 1;
          if (streamError || aborted) statusCode = 2;
          const finalAttributes = [...attributes];
          if (streamError) {
            const a = attr("relay.stream.error", true);
            if (a) finalAttributes.push(a);
          }
          if (aborted) {
            const a = attr("relay.stream.aborted", true);
            if (a) finalAttributes.push(a);
          }
          if (message) {
            const a = attr("error.message", message);
            if (a) finalAttributes.push(a);
          }
          pushSpan({
            traceId,
            spanId,
            parentSpanId: incoming?.parentSpanId,
            name,
            startNs,
            endNs: startNs + durationNs,
            attributes: finalAttributes,
            statusCode,
          });
        } catch {
          /* tracing must never break requests */
        }
      };

      const contentType = (c.res.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("text/event-stream") && c.res.body) {
        c.res = wrapSseResponse(c.res, finish);
      } else {
        finish(false, false);
      }
    } catch {
      /* tracing must never break requests */
    }
  });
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
