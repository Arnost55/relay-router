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

const MAX_SERIES = 256;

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

  return lines.join("\n") + "\n";
}
