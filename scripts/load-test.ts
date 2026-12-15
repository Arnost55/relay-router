interface Options {
  baseUrl: string;
  apiKey: string;
  model: string;
  concurrency: number;
  durationMs: number;
}

const DEFAULTS = {
  baseUrl: "http://127.0.0.1:4000",
  model: "claude-3-5-haiku-20241022",
  concurrency: 20,
  durationMs: 10_000,
};

function intFlag(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function parseArgs(argv: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) continue;
    const body = token.slice(2);
    const eq = body.indexOf("=");
    if (eq !== -1) {
      out.set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out.set(body, next);
      i++;
    }
  }
  return out;
}

export function resolveOptions(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Options {
  const flags = parseArgs(argv);
  const flag = (name: string): string | undefined => {
    const direct = flags.get(name);
    if (direct !== undefined) return direct;
    const envName =
      name === "base-url"
        ? "BASE_URL"
        : name === "key"
          ? "ROUTER_MASTER_KEY"
          : name === "model"
            ? "MODEL"
            : name === "concurrency"
              ? "CONCURRENCY"
              : "DURATION_MS";
    return env[envName];
  };

  return {
    baseUrl: (flag("base-url") ?? DEFAULTS.baseUrl).replace(/\/+$/, ""),
    apiKey: (flag("key") ?? "").trim(),
    model: (flag("model") ?? DEFAULTS.model).trim(),
    concurrency: Math.min(
      intFlag(flag("concurrency"), DEFAULTS.concurrency),
      500,
    ),
    durationMs: intFlag(flag("duration"), DEFAULTS.durationMs),
  };
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)]!;
}

function ms(value: number): string {
  return `${value.toFixed(1)}ms`;
}

function truncate(value: string, max = 120): string {
  const single = value.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

async function main(): Promise<void> {
  const options = resolveOptions(process.argv.slice(2));
  if (!options.apiKey) {
    console.error(
      "missing master key: pass --key=<ROUTER_MASTER_KEY> or set ROUTER_MASTER_KEY",
    );
    process.exit(2);
  }

  const endpoint = `${options.baseUrl}/v1/messages`;
  const payload = JSON.stringify({
    model: options.model,
    max_tokens: 16,
    stream: false,
    messages: [{ role: "user", content: "Reply with the single word: pong" }],
  });

  console.log("relay load test");
  console.log(`  endpoint      ${endpoint}`);
  console.log(`  model         ${options.model}`);
  console.log(`  concurrency   ${options.concurrency}`);
  console.log(`  duration      ${options.durationMs}ms`);
  console.log("");

  const latencies: number[] = [];
  const errors = new Map<string, number>();
  let success = 0;
  let failed = 0;
  const deadline = Date.now() + options.durationMs;

  const recordError = (label: string): void => {
    errors.set(label, (errors.get(label) ?? 0) + 1);
  };

  const worker = async (): Promise<void> => {
    while (Date.now() < deadline) {
      const startedAt = performance.now();
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": options.apiKey,
            authorization: `Bearer ${options.apiKey}`,
          },
          body: payload,
        });
        const body = await response.text();
        const elapsed = performance.now() - startedAt;
        if (response.ok) {
          success++;
          latencies.push(elapsed);
        } else {
          failed++;
          recordError(`HTTP ${response.status}: ${truncate(body)}`);
        }
      } catch (err) {
        failed++;
        recordError(`network: ${truncate(err instanceof Error ? err.message : String(err))}`);
      }
    }
  };

  const wallStart = performance.now();
  await Promise.all(
    Array.from({ length: options.concurrency }, () => worker()),
  );
  const wallMs = performance.now() - wallStart;

  const total = success + failed;
  const sorted = [...latencies].sort((a, b) => a - b);
  const mean =
    sorted.length === 0
      ? 0
      : sorted.reduce((sum, value) => sum + value, 0) / sorted.length;

  console.log("summary");
  console.log(`  requests      ${total}`);
  console.log(`  success       ${success}`);
  console.log(`  errors        ${failed}`);
  console.log(`  error rate    ${((failed / Math.max(total, 1)) * 100).toFixed(2)}%`);
  console.log(`  wall time     ${(wallMs / 1000).toFixed(2)}s`);
  console.log(`  throughput    ${(total / (wallMs / 1000)).toFixed(2)} req/s`);
  console.log(`  latency mean  ${ms(mean)}`);
  console.log(`  latency p50   ${ms(percentile(sorted, 50))}`);
  console.log(`  latency p95   ${ms(percentile(sorted, 95))}`);
  console.log(`  latency p99   ${ms(percentile(sorted, 99))}`);
  console.log(`  latency max   ${ms(sorted[sorted.length - 1] ?? 0)}`);

  if (errors.size > 0) {
    console.log("");
    console.log("errors");
    const top = [...errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    for (const [label, count] of top) {
      console.log(`  ${count}x ${label}`);
    }
    if ([...errors.keys()].some((label) => label.startsWith("HTTP 404"))) {
      console.log("");
      console.log(
        "hint: HTTP 404 usually means the model does not exist on this install. " +
          "List available slugs with GET /v1/models and pass --model=<slug> " +
          "(or set MODEL). Flags: --base-url, --key, --model, --concurrency, --duration.",
      );
    }
  }

  process.exit(failed > 0 ? 1 : 0);
}

if (import.meta.main) {
  await main();
}
