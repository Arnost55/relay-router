import { breakerSnapshot } from "./breaker";
import { cacheStats } from "./cache";
import { sharedStateStatus } from "./state";

interface Totals {
  requests: number;
  errors: number;
  cacheHits: number;
  fallbacks: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

interface Pair {
  requests: number;
  errors: number;
}

const totals: Totals = {
  requests: 0,
  errors: 0,
  cacheHits: 0,
  fallbacks: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
};

const byModel = new Map<string, Pair>();
const byProvider = new Map<string, Pair>();
const byStatus = new Map<string, number>();

export interface RequestMetric {
  model: string;
  provider: string;
  status: number;
  ok: boolean;
  input: number;
  output: number;
  cost: number;
  cached?: boolean;
  fallback?: boolean;
}

export interface ClientRequestMetric {
  model: string;
  status: number;
  stream: boolean;
  /** Elapsed wall time for the request in seconds. */
  durationSeconds: number;
}

export interface UpstreamAttemptMetric {
  provider: string;
  model: string;
  status: number;
}

const MAX_SERIES = 256;

/* -------------------------------------------------------------------------- */
/* Capped-cardinality labels and storage                                      */
/* -------------------------------------------------------------------------- */

const MAX_LABEL_VALUE_LENGTH = 100;
const MAX_MODEL_VALUES = 500;
const MAX_PROVIDER_VALUES = 200;
const MAX_KIND_VALUES = 50;
const MAX_NEW_SERIES = 4000;

const modelValues = new Set<string>();
const providerValues = new Set<string>();
const kindValues = new Set<string>();

/** Normalize a label value: strip control chars, trim, truncate, fallback. */
function cleanLabel(raw: unknown, fallback = "unknown"): string {
  let value =
    typeof raw === "string"
      ? raw
      : raw === undefined || raw === null
        ? ""
        : String(raw);
  // Control characters are never useful in Prometheus labels.
  value = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!value) return fallback;
  if (value.length > MAX_LABEL_VALUE_LENGTH) {
    value = value.slice(0, MAX_LABEL_VALUE_LENGTH);
  }
  return value;
}

/** Cap the number of distinct values seen for a label dimension. */
function boundedLabel(
  seen: Set<string>,
  raw: unknown,
  max: number,
  fallback = "other",
): string {
  const value = cleanLabel(raw);
  if (seen.has(value)) return value;
  if (seen.size >= max) return fallback;
  seen.add(value);
  return value;
}

function statusLabel(status: unknown): string {
  const numeric = Number(status);
  if (!Number.isFinite(numeric)) return "0";
  return String(Math.trunc(numeric));
}

interface ClientRequestSeries {
  model: string;
  status: string;
  count: number;
}

interface UpstreamAttemptSeries {
  provider: string;
  model: string;
  status: string;
  count: number;
}

interface HistogramSeries {
  model: string;
  stream: string;
  counts: number[];
  sum: number;
  count: number;
}

const MAX_DURATION_BUCKETS = [
  0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
];

const clientRequests = new Map<string, ClientRequestSeries>();
const upstreamAttempts = new Map<string, UpstreamAttemptSeries>();
const streamErrors = new Map<string, number>();
const streamBytes = new Map<string, number>();
const durationHistograms = new Map<string, HistogramSeries>();

let inflightRequests = 0;
let concurrencyRejected = 0;

/* -------------------------------------------------------------------------- */
/* Existing aggregate metrics (kept for backwards compatibility)              */
/* -------------------------------------------------------------------------- */

function bump(map: Map<string, Pair>, rawKey: string, ok: boolean): void {
  let key = rawKey;
  if (!map.has(key) && map.size >= MAX_SERIES) key = "other";
  const entry = map.get(key) ?? { requests: 0, errors: 0 };
  entry.requests += 1;
  if (!ok) entry.errors += 1;
  map.set(key, entry);
}

export function recordRequest(metric: RequestMetric): void {
  totals.requests += 1;
  if (!metric.ok) totals.errors += 1;
  if (metric.cached) totals.cacheHits += 1;
  if (metric.fallback) totals.fallbacks += 1;
  totals.inputTokens += Math.max(0, metric.input || 0);
  totals.outputTokens += Math.max(0, metric.output || 0);
  totals.costUsd += Math.max(0, metric.cost || 0);

  bump(byModel, metric.model || "unknown", metric.ok);
  bump(byProvider, metric.provider || "unknown", metric.ok);
  let status = String(metric.status || 0);
  if (!byStatus.has(status) && byStatus.size >= 64) status = "other";
  byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
}

/* -------------------------------------------------------------------------- */
/* Request-level metrics (client requests vs upstream attempts)               */
/* -------------------------------------------------------------------------- */

/** Counted exactly once per client request (never per retry/fallback). */
export function recordClientRequest(metric: ClientRequestMetric): void {
  const model = boundedLabel(modelValues, metric.model, MAX_MODEL_VALUES);
  const status = statusLabel(metric.status);
  let key = `${model}\u0000${status}`;
  let entry = clientRequests.get(key);
  if (!entry && clientRequests.size >= MAX_NEW_SERIES) {
    key = `other\u0000${status}`;
    entry = clientRequests.get(key);
  }
  if (!entry) {
    entry = { model, status, count: 0 };
    clientRequests.set(key, entry);
  }
  entry.count += 1;

  const stream = metric.stream ? "true" : "false";
  let histKey = `${model}\u0000${stream}`;
  let hist = durationHistograms.get(histKey);
  if (!hist && durationHistograms.size >= MAX_NEW_SERIES) {
    histKey = `other\u0000${stream}`;
    hist = durationHistograms.get(histKey);
  }
  if (!hist) {
    hist = {
      model: histKey.startsWith("other\u0000") ? "other" : model,
      stream,
      counts: new Array(MAX_DURATION_BUCKETS.length).fill(0),
      sum: 0,
      count: 0,
    };
    durationHistograms.set(histKey, hist);
  }
  const seconds =
    Number.isFinite(metric.durationSeconds) && metric.durationSeconds > 0
      ? metric.durationSeconds
      : 0;
  for (let i = 0; i < MAX_DURATION_BUCKETS.length; i++) {
    if (seconds <= MAX_DURATION_BUCKETS[i]!) hist.counts[i] = (hist.counts[i] ?? 0) + 1;
  }
  hist.sum += seconds;
  hist.count += 1;
}

/** Counted once per upstream attempt (retries and fallback attempts included). */
export function recordUpstreamAttempt(metric: UpstreamAttemptMetric): void {
  const provider = boundedLabel(
    providerValues,
    metric.provider,
    MAX_PROVIDER_VALUES,
  );
  const model = boundedLabel(modelValues, metric.model, MAX_MODEL_VALUES);
  const status = statusLabel(metric.status);
  let key = `${provider}\u0000${model}\u0000${status}`;
  let entry = upstreamAttempts.get(key);
  if (!entry && upstreamAttempts.size >= MAX_NEW_SERIES) {
    key = `other\u0000other\u0000${status}`;
    entry = upstreamAttempts.get(key);
  }
  if (!entry) {
    entry = { provider, model, status, count: 0 };
    upstreamAttempts.set(key, entry);
  }
  entry.count += 1;
}

export function incInflight(): void {
  inflightRequests += 1;
}

export function decInflight(): void {
  if (inflightRequests > 0) inflightRequests -= 1;
}

export function recordConcurrencyRejected(): void {
  concurrencyRejected += 1;
}

export function recordStreamError(kind: string): void {
  const labelValue = boundedLabel(kindValues, kind, MAX_KIND_VALUES);
  streamErrors.set(labelValue, (streamErrors.get(labelValue) ?? 0) + 1);
}

export function addStreamBytes(direction: string, bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return;
  const labelValue = cleanLabel(direction, "outbound");
  streamBytes.set(labelValue, (streamBytes.get(labelValue) ?? 0) + bytes);
}

export function resetMetrics(): void {
  totals.requests = 0;
  totals.errors = 0;
  totals.cacheHits = 0;
  totals.fallbacks = 0;
  totals.inputTokens = 0;
  totals.outputTokens = 0;
  totals.costUsd = 0;
  byModel.clear();
  byProvider.clear();
  byStatus.clear();
  clientRequests.clear();
  upstreamAttempts.clear();
  streamErrors.clear();
  streamBytes.clear();
  durationHistograms.clear();
  modelValues.clear();
  providerValues.clear();
  kindValues.clear();
  inflightRequests = 0;
  concurrencyRejected = 0;
}

function label(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export function renderMetrics(): string {
  const lines: string[] = [];
  const metric = (name: string, help: string, type: string, value: number) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
    lines.push(`${name} ${value}`);
  };

  metric("router_requests_total", "Total routed requests.", "counter", totals.requests);
  metric("router_errors_total", "Total failed requests.", "counter", totals.errors);
  metric("router_cache_hits_total", "Total response-cache hits.", "counter", totals.cacheHits);
  metric("router_fallbacks_total", "Requests that used a fallback attempt.", "counter", totals.fallbacks);
  metric("router_input_tokens_total", "Total input tokens.", "counter", totals.inputTokens);
  metric("router_output_tokens_total", "Total output tokens.", "counter", totals.outputTokens);
  metric("router_cost_usd_total", "Estimated total cost (USD).", "counter", totals.costUsd);

  lines.push("# HELP router_model_requests_total Requests per model.");
  lines.push("# TYPE router_model_requests_total counter");
  for (const [model, entry] of byModel) {
    lines.push(`router_model_requests_total{model="${label(model)}"} ${entry.requests}`);
  }
  lines.push("# HELP router_model_errors_total Errors per model.");
  lines.push("# TYPE router_model_errors_total counter");
  for (const [model, entry] of byModel) {
    lines.push(`router_model_errors_total{model="${label(model)}"} ${entry.errors}`);
  }
  lines.push("# HELP router_provider_requests_total Requests per provider.");
  lines.push("# TYPE router_provider_requests_total counter");
  for (const [provider, entry] of byProvider) {
    lines.push(`router_provider_requests_total{provider="${label(provider)}"} ${entry.requests}`);
  }
  lines.push("# HELP router_status_total Responses by HTTP status.");
  lines.push("# TYPE router_status_total counter");
  for (const [status, count] of byStatus) {
    lines.push(`router_status_total{status="${label(status)}"} ${count}`);
  }

  /* New request-level metrics ------------------------------------------------ */

  lines.push("# HELP relay_client_requests_total Client requests by requested model and final status.");
  lines.push("# TYPE relay_client_requests_total counter");
  for (const entry of clientRequests.values()) {
    lines.push(
      `relay_client_requests_total{model="${label(entry.model)}",status="${label(entry.status)}"} ${entry.count}`,
    );
  }

  lines.push("# HELP relay_upstream_attempts_total Upstream attempts by provider, model and status.");
  lines.push("# TYPE relay_upstream_attempts_total counter");
  for (const entry of upstreamAttempts.values()) {
    lines.push(
      `relay_upstream_attempts_total{provider="${label(entry.provider)}",model="${label(entry.model)}",status="${label(entry.status)}"} ${entry.count}`,
    );
  }

  metric(
    "relay_inflight_requests",
    "Current in-flight client requests.",
    "gauge",
    inflightRequests,
  );
  metric(
    "relay_concurrency_rejected_total",
    "Requests rejected because the concurrency limit was reached.",
    "counter",
    concurrencyRejected,
  );

  lines.push("# HELP relay_stream_errors_total Stream failures by kind.");
  lines.push("# TYPE relay_stream_errors_total counter");
  for (const [kind, count] of streamErrors) {
    lines.push(`relay_stream_errors_total{kind="${label(kind)}"} ${count}`);
  }

  lines.push("# HELP relay_stream_bytes_total Bytes streamed to clients.");
  lines.push("# TYPE relay_stream_bytes_total counter");
  for (const [direction, bytes] of streamBytes) {
    lines.push(
      `relay_stream_bytes_total{direction="${label(direction)}"} ${bytes}`,
    );
  }

  lines.push("# HELP relay_request_duration_seconds Client request duration in seconds.");
  lines.push("# TYPE relay_request_duration_seconds histogram");
  for (const entry of durationHistograms.values()) {
    const base = `model="${label(entry.model)}",stream="${label(entry.stream)}"`;
    for (let i = 0; i < MAX_DURATION_BUCKETS.length; i++) {
      lines.push(
        `relay_request_duration_seconds_bucket{${base},le="${MAX_DURATION_BUCKETS[i]}"} ${entry.counts[i] ?? 0}`,
      );
    }
    lines.push(
      `relay_request_duration_seconds_bucket{${base},le="+Inf"} ${entry.count}`,
    );
    lines.push(`relay_request_duration_seconds_sum{${base}} ${entry.sum}`);
    lines.push(`relay_request_duration_seconds_count{${base}} ${entry.count}`);
  }

  /* Cache and circuit-breaker snapshots ------------------------------------- */

  let cache = { size: 0, bytes: 0 };
  try {
    cache = cacheStats();
  } catch {
    /* cache stats are best-effort */
  }
  metric(
    "relay_cache_entries",
    "Current number of response-cache entries.",
    "gauge",
    cache.size,
  );
  metric(
    "relay_cache_bytes",
    "Current response-cache size in bytes.",
    "gauge",
    cache.bytes,
  );

  lines.push("# HELP relay_circuit_breaker_state Provider circuit breaker state (0=closed, 1=half-open, 2=open).");
  lines.push("# TYPE relay_circuit_breaker_state gauge");
  lines.push("# HELP relay_circuit_breaker_failures Provider circuit breaker failure count.");
  lines.push("# TYPE relay_circuit_breaker_failures gauge");
  let breakers: ReturnType<typeof breakerSnapshot> = [];
  try {
    breakers = breakerSnapshot();
  } catch {
    /* breaker snapshot is best-effort */
  }
  for (const breaker of breakers) {
    const state =
      breaker.state === "closed" ? 0 : breaker.state === "half-open" ? 1 : 2;
    const provider = label(cleanLabel(breaker.id, "unknown"));
    lines.push(`relay_circuit_breaker_state{provider="${provider}"} ${state}`);
    lines.push(
      `relay_circuit_breaker_failures{provider="${provider}"} ${breaker.failures}`,
    );
  }

  try {
    const state = sharedStateStatus();
    lines.push("# HELP relay_shared_state_degraded Shared state fallback/degradation flag (0=ok, 1=degraded).");
    lines.push("# TYPE relay_shared_state_degraded gauge");
    lines.push(
      `relay_shared_state_degraded{backend="${state.backend}"} ${state.degraded ? 1 : 0}`,
    );
  } catch {
    /* state snapshot is best-effort */
  }

  return lines.join("\n") + "\n";
}
