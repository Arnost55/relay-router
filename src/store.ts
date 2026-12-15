import { db } from "./db";
import { config } from "./config";
import { decryptSecret, encryptSecret, encryptionEnabled } from "./secrets";
import { invalidateBudgetCache, recordKeySpend } from "./keys";
import { invalidateProviderKeyCache } from "./provider-keys";
import type { Provider, ProviderType, RequestLog } from "./types";

/* Process-local settings cache: avoids a SQLite read + JSON.parse on every
 * request (pricing, routing, hidden models, fallback chain). Single-instance
 * only — external writers to the settings table won't invalidate this. */
const settingsCache = new Map<string, unknown>();

export const PROVIDER_TYPES: ProviderType[] = [
  "commandcode",
  "openai",
  "anthropic",
  "ollama",
];

/* -------------------------------------------------------------------------- */
/* Providers                                                                  */
/* -------------------------------------------------------------------------- */

const PROVIDER_CACHE_MS = 5000;
let providersCache: { at: number; rows: Provider[] } | null = null;

function invalidateProviderCache(): void {
  providersCache = null;
}

export function listProviders(): Provider[] {
  if (providersCache && Date.now() - providersCache.at < PROVIDER_CACHE_MS) {
    return providersCache.rows;
  }
  const rows = db
    .query<Provider, []>(
      "SELECT * FROM providers ORDER BY priority ASC, created_at ASC",
    )
    .all();
  providersCache = { at: Date.now(), rows };
  return rows;
}

export function getProvider(id: string): Provider | null {
  if (providersCache) {
    const cached = providersCache.rows.find((p) => p.id === id);
    if (cached) return cached;
  }
  return (
    db.query<Provider, [string]>("SELECT * FROM providers WHERE id = ?").get(id) ??
    null
  );
}

export interface ProviderInput {
  name?: string;
  type?: ProviderType;
  base_url?: string;
  api_key?: string;
  enabled?: boolean | number;
  priority?: number;
}

export function createProvider(input: ProviderInput): Provider {
  const now = new Date().toISOString();
  const provider: Provider = {
    id: crypto.randomUUID(),
    name: (input.name || "New provider").trim(),
    type: PROVIDER_TYPES.includes(input.type as ProviderType)
      ? (input.type as ProviderType)
      : "openai",
    base_url: (input.base_url || "").trim().replace(/\/+$/, ""),
    api_key: encryptSecret(input.api_key ?? ""),
    enabled: input.enabled === false || input.enabled === 0 ? 0 : 1,
    priority:
      typeof input.priority === "number" ? input.priority : 100,
    created_at: now,
  };
  db.run(
    "INSERT INTO providers (id, name, type, base_url, api_key, enabled, priority, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      provider.id,
      provider.name,
      provider.type,
      provider.base_url,
      provider.api_key,
      provider.enabled,
      provider.priority,
      provider.created_at,
    ],
  );
  invalidateProviderCache();
  return provider;
}

export function updateProvider(id: string, input: ProviderInput): Provider | null {
  const existing = getProvider(id);
  if (!existing) return null;

  const next: Provider = {
    ...existing,
    name: input.name !== undefined ? input.name.trim() : existing.name,
    type:
      input.type !== undefined && PROVIDER_TYPES.includes(input.type)
        ? input.type
        : existing.type,
    base_url:
      input.base_url !== undefined
        ? input.base_url.trim().replace(/\/+$/, "")
        : existing.base_url,
    api_key:
      input.api_key !== undefined
        ? encryptSecret(input.api_key)
        : existing.api_key,
    enabled:
      input.enabled === undefined
        ? existing.enabled
        : input.enabled === false || input.enabled === 0
          ? 0
          : 1,
    priority:
      typeof input.priority === "number" ? input.priority : existing.priority,
  };

  db.run(
    "UPDATE providers SET name = ?, type = ?, base_url = ?, api_key = ?, enabled = ?, priority = ? WHERE id = ?",
    [
      next.name,
      next.type,
      next.base_url,
      next.api_key,
      next.enabled,
      next.priority,
      id,
    ],
  );
  invalidateProviderCache();
  return next;
}

export function deleteProvider(id: string): boolean {
  const remove = db.transaction(() => {
    db.run("DELETE FROM provider_keys WHERE provider_id = ?", [id]);
    return db.run("DELETE FROM providers WHERE id = ?", [id]).changes;
  });
  const changes = remove();
  invalidateProviderCache();
  invalidateProviderKeyCache(id);
  return changes > 0;
}

/** Persist a new provider order (priority = position * 10). */
export function reorderProviders(ids: string[]): void {
  const update = db.transaction(() => {
    ids.forEach((id, index) => {
      db.run("UPDATE providers SET priority = ? WHERE id = ?", [
        (index + 1) * 10,
        id,
      ]);
    });
  });
  update();
  invalidateProviderCache();
}

/**
 * Seed the default Command Code provider from COMMANDCODE_API_KEY.
 *
 * The environment key is only used when the provider has no stored key. A
 * dashboard-managed credential always wins, so restarting the server can never
 * silently replace it with a stale/misconfigured env value. CLI/session tokens
 * (`user_…`) are not Provider API keys and are ignored for seeding.
 */
export function seedDefaultProvider(envKey: string = config.commandCodeKey): void {
  const providers = listProviders();
  const rawEnvKey = (envKey || "").trim();
  const usableEnvKey =
    rawEnvKey && !rawEnvKey.startsWith("user_") ? rawEnvKey : "";

  if (rawEnvKey.startsWith("user_")) {
    console.warn(
      "[router] COMMANDCODE_API_KEY looks like a CLI/session token (user_…), not a Provider API key; ignoring it for provider seeding.",
    );
  }

  if (providers.length === 0) {
    createProvider({
      name: "Command Code",
      type: "commandcode",
      base_url: config.commandCodeBase,
      api_key: usableEnvKey,
      enabled: !!usableEnvKey,
    });
    return;
  }

  const seeded = providers.find(
    (p) => p.type === "commandcode" && p.name === "Command Code",
  );
  if (seeded?.api_key && decryptSecret(seeded.api_key).startsWith("user_")) {
    console.warn(
      "[router] Command Code provider is using a CLI/session token (user_…). Replace it with a Provider API key in the dashboard.",
    );
  }
  if (!seeded || seeded.api_key || !usableEnvKey) return;

  updateProvider(seeded.id, { api_key: usableEnvKey, enabled: true });
  console.log(
    "[router] seeded Command Code provider key from COMMANDCODE_API_KEY (existing dashboard credentials are never overwritten)",
  );
}

/* -------------------------------------------------------------------------- */
/* Settings (JSON key/value)                                                  */
/* -------------------------------------------------------------------------- */

export function getSetting<T>(key: string, fallback: T): T {
  if (settingsCache.has(key)) return settingsCache.get(key) as T;

  const row = db
    .query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?")
    .get(key);
  if (!row) {
    settingsCache.set(key, fallback);
    return fallback;
  }
  try {
    const parsed = JSON.parse(row.value) as T;
    settingsCache.set(key, parsed);
    return parsed;
  } catch {
    settingsCache.set(key, fallback);
    return fallback;
  }
}

export function setSetting(key: string, value: unknown): void {
  db.run(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, JSON.stringify(value)],
  );
  settingsCache.set(key, value);
}

let hiddenModelsSource: string[] | null = null;
let hiddenModelsSet: Set<string> = new Set();

export function getHiddenModels(): Set<string> {
  const list = getSetting<string[]>("hidden_models", []);
  if (list === hiddenModelsSource) return hiddenModelsSet;
  hiddenModelsSource = list;
  hiddenModelsSet = new Set(Array.isArray(list) ? list : []);
  return hiddenModelsSet;
}

export function setHiddenModels(models: string[]): void {
  const list = Array.from(new Set(models));
  setSetting("hidden_models", list);
  hiddenModelsSource = list;
  hiddenModelsSet = new Set(list);
}

export function setModelVisibility(slug: string, visible: boolean): void {
  const hidden = new Set(getHiddenModels());
  if (visible) hidden.delete(slug);
  else hidden.add(slug);
  setHiddenModels([...hidden]);
}

export function setModelsVisibility(slugs: string[], visible: boolean): void {
  const hidden = new Set(getHiddenModels());
  for (const slug of slugs) {
    if (visible) hidden.delete(slug);
    else hidden.add(slug);
  }
  setHiddenModels([...hidden]);
}

export function getFallbackChain(): string[] {
  return getSetting<string[]>("fallback_chain", []);
}

export function setFallbackChain(chain: string[]): void {
  setSetting(
    "fallback_chain",
    Array.from(new Set(chain.map((s) => s.trim()).filter(Boolean))),
  );
}

/* -------------------------------------------------------------------------- */
/* Logs                                                                       */
/* -------------------------------------------------------------------------- */

const AGG_TTL_MS = 5000;
let statsCache: { at: number; includeTest: boolean; value: Stats } | null = null;
let keyUsageCache: { at: number; value: Map<string, KeyUsage> } | null = null;
const timeseriesCache = new Map<string, { at: number; value: TimeseriesPoint[] }>();
const providerHealthCache = new Map<
  string,
  { at: number; value: ProviderHealth[] }
>();

function invalidateAggregates(): void {
  statsCache = null;
  keyUsageCache = null;
  timeseriesCache.clear();
  providerHealthCache.clear();
}

export interface LogInput {
  method: string;
  path: string;
  model: string;
  upstreamModel: string;
  provider: string;
  status: number;
  ok: boolean;
  latencyMs: number;
  stream: boolean;
  inputTokens: number;
  outputTokens: number;
  error?: string | null;
  attempt?: number;
  keyId?: string | null;
  keyName?: string | null;
  errorBody?: string | null;
  costUsd?: number;
  cached?: boolean;
  requestId?: string | null;
  principalSub?: string | null;
  principalEmail?: string | null;
  principalGroups?: string | null;
  policyName?: string | null;
}

const INSERT_LOG_SQL = `INSERT INTO logs
  (ts, method, path, model, upstream_model, provider, status, ok, latency_ms, stream, input_tokens, output_tokens, error, attempt, key_id, key_name, error_body, cost_usd, cached, request_id, principal_sub, principal_email, principal_groups, policy_name)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const UPSERT_LOG_ROLLUP_SQL = `INSERT INTO log_rollups
  (hour, is_test, model, provider, status, ok, count, streamed, latency_sum, input_tokens, output_tokens, cost_usd)
  VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  ON CONFLICT(hour, is_test, model, provider, status, ok) DO UPDATE SET
    count = count + 1,
    streamed = streamed + excluded.streamed,
    latency_sum = latency_sum + excluded.latency_sum,
    input_tokens = input_tokens + excluded.input_tokens,
    output_tokens = output_tokens + excluded.output_tokens,
    cost_usd = cost_usd + excluded.cost_usd`;

const UPSERT_KEY_USAGE_SQL = `INSERT INTO key_usage_rollups
  (key_id, requests, cost_usd, input_tokens, output_tokens)
  VALUES (?, 1, ?, ?, ?)
  ON CONFLICT(key_id) DO UPDATE SET
    requests = requests + 1,
    cost_usd = cost_usd + excluded.cost_usd,
    input_tokens = input_tokens + excluded.input_tokens,
    output_tokens = output_tokens + excluded.output_tokens`;

const insertLogTx = db.transaction(
  (entry: {
    logParams: (string | number | null)[];
    rollupParams: (string | number)[];
    keyParams: (string | number)[] | null;
  }): number => {
    const result = db.run(INSERT_LOG_SQL, entry.logParams);
    db.run(UPSERT_LOG_ROLLUP_SQL, entry.rollupParams);
    if (entry.keyParams) db.run(UPSERT_KEY_USAGE_SQL, entry.keyParams);
    return Number(result.lastInsertRowid);
  },
);

export function insertLog(input: LogInput): number {
  const ts = new Date().toISOString();
  const ok = input.ok ? 1 : 0;
  const latencyMs = Math.max(0, Math.round(input.latencyMs));
  const stream = input.stream ? 1 : 0;
  const inputTokens = Math.max(0, Math.round(input.inputTokens || 0));
  const outputTokens = Math.max(0, Math.round(input.outputTokens || 0));
  const costUsd = input.costUsd ?? 0;
  const keyId = input.keyId ?? null;
  const isTest = input.path === "/admin/test" ? 1 : 0;
  const hour = `${ts.slice(0, 13)}:00:00.000Z`;

  const rowId = insertLogTx({
    logParams: [
      ts,
      input.method,
      input.path,
      input.model,
      input.upstreamModel,
      input.provider,
      input.status,
      ok,
      latencyMs,
      stream,
      inputTokens,
      outputTokens,
      input.error ?? null,
      input.attempt ?? 0,
      keyId,
      input.keyName ?? null,
      input.errorBody ?? null,
      costUsd,
      input.cached ? 1 : 0,
      input.requestId ?? null,
      input.principalSub ?? null,
      input.principalEmail ?? null,
      input.principalGroups ?? null,
      input.policyName ?? null,
    ],
    rollupParams: [
      hour,
      isTest,
      input.model,
      input.provider,
      input.status,
      ok,
      stream,
      latencyMs,
      inputTokens,
      outputTokens,
      costUsd,
    ],
    keyParams: keyId ? [keyId, costUsd, inputTokens, outputTokens] : null,
  });

  recordKeySpend(keyId, costUsd);
  // Rollup tables make these aggregates cheap, so invalidate to keep reads
  // immediately consistent with just-inserted logs.
  invalidateAggregates();
  return rowId;
}

/**
 * Warn at startup when stored provider credentials cannot be decrypted because
 * ROUTER_ENCRYPTION_KEY is missing, or when keys are stored in plaintext.
 * Never logs secret material — only counts.
 */
export function warnAboutSecretEncryption(): void {
  if (encryptionEnabled()) return;
  try {
    const check = (table: string, column: string) =>
      db
        .query<{ c: number }, []>(
          `SELECT COUNT(*) AS c FROM ${table} WHERE ${column} LIKE 'enc:v1:%'`,
        )
        .get()?.c ?? 0;
    const plain = (table: string, column: string) =>
      db
        .query<{ c: number }, []>(
          `SELECT COUNT(*) AS c FROM ${table} WHERE ${column} <> '' AND ${column} NOT LIKE 'enc:v1:%'`,
        )
        .get()?.c ?? 0;

    const encryptedCount =
      check("providers", "api_key") + check("provider_keys", "api_key");
    const plaintextCount =
      plain("providers", "api_key") + plain("provider_keys", "api_key");

    if (encryptedCount > 0) {
      console.warn(
        `[router] ${encryptedCount} encrypted provider credential(s) are stored, but ROUTER_ENCRYPTION_KEY is not set — they cannot be decrypted and requests using them will fail. Set ROUTER_ENCRYPTION_KEY to the key they were encrypted with, or re-enter the credential in the dashboard.`,
      );
    } else if (plaintextCount > 0) {
      console.warn(
        `[router] ${plaintextCount} provider credential(s) are stored in plaintext. Set ROUTER_ENCRYPTION_KEY to encrypt new credentials at rest.`,
      );
    }
  } catch {
    /* startup warning must never block the server */
  }
}

function isoHourOf(iso: string): string {
  return `${iso.slice(0, 13)}:00:00.000Z`;
}

/** Recompute both rollup tables from the logs table (prune / upgrade). */
export function rebuildRollups(): void {
  const rebuild = db.transaction(() => {
    db.run("DELETE FROM log_rollups");
    db.run("DELETE FROM key_usage_rollups");
    db.run(
      `INSERT INTO log_rollups
         (hour, is_test, model, provider, status, ok, count, streamed, latency_sum, input_tokens, output_tokens, cost_usd)
       SELECT substr(ts, 1, 13) || ':00:00.000Z',
              CASE WHEN path = '/admin/test' THEN 1 ELSE 0 END,
              model, provider, status, ok,
              COUNT(*), COALESCE(SUM(stream), 0), COALESCE(SUM(latency_ms), 0),
              COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
              COALESCE(SUM(cost_usd), 0)
       FROM logs
       GROUP BY 1, 2, 3, 4, 5, 6`,
    );
    db.run(
      `INSERT INTO key_usage_rollups (key_id, requests, cost_usd, input_tokens, output_tokens)
       SELECT key_id, COUNT(*), COALESCE(SUM(cost_usd), 0),
              COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0)
       FROM logs
       WHERE key_id IS NOT NULL
       GROUP BY key_id`,
    );
  });
  rebuild();
}

const ROLLUPS_MARKER_KEY = "rollups_v1_initialized";

function ensureRollupsInitialized(): void {
  try {
    const row = db
      .query<{ value: string }, [string]>(
        "SELECT value FROM settings WHERE key = ?",
      )
      .get(ROLLUPS_MARKER_KEY);
    if (row) return;
    const count =
      db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM logs").get()?.c ?? 0;
    if (count > 0) rebuildRollups();
    db.run(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [ROLLUPS_MARKER_KEY, "true"],
    );
  } catch {
    /* never block startup on rollup backfill */
  }
}

function* pruneLogsSteps(): Generator<number, number, void> {
  let deleted = 0;

  if (config.logRetentionDays > 0) {
    const cutoff = new Date(
      Date.now() - config.logRetentionDays * 86_400_000,
    ).toISOString();
    // Delete in bounded chunks to avoid one long write lock.
    for (let guard = 0; guard < 200; guard++) {
      const n = db.run(
        "DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE ts < ? LIMIT 5000)",
        [cutoff],
      ).changes;
      deleted += n;
      if (n > 0) yield deleted;
      if (n < 5000) break;
    }
    try {
      for (let guard = 0; guard < 200; guard++) {
        const n = db.run(
          "DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events WHERE ts < ? LIMIT 5000)",
          [cutoff],
        ).changes;
        if (n > 0) yield deleted;
        if (n < 5000) break;
      }
    } catch {
      /* ignore */
    }
  }

  if (config.logMaxRows > 0) {
    const maxRows = Math.max(1, Math.trunc(config.logMaxRows));
    // Find the newest `maxRows`-th row by id rather than arithmetic on MAX(id):
    // age pruning leaves id gaps, so `MAX(id) - maxRows` over-deletes.
    const cutoff = db
      .query<{ id: number }, [number]>(
        "SELECT id FROM logs ORDER BY id DESC LIMIT 1 OFFSET ?",
      )
      .get(maxRows - 1);
    if (cutoff) {
      for (let guard = 0; guard < 200; guard++) {
        const n = db.run(
          "DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE id < ? LIMIT 5000)",
          [cutoff.id],
        ).changes;
        deleted += n;
        if (n > 0) yield deleted;
        if (n < 5000) break;
      }
    }
  }

  if (config.auditMaxRows > 0) {
    const maxRows = Math.max(1, Math.trunc(config.auditMaxRows));
    const cutoff = db
      .query<{ id: number }, [number]>(
        "SELECT id FROM audit_events ORDER BY id DESC LIMIT 1 OFFSET ?",
      )
      .get(maxRows - 1);
    if (cutoff) {
      db.run("DELETE FROM audit_events WHERE id < ?", [cutoff.id]);
    }
  }

  pruneExpiredDashboardSessions();
  if (deleted > 0) {
    invalidateAggregates();
    rebuildRollups();
    invalidateBudgetCache();
  }
  return deleted;
}

/** Delete old/overflow logs according to LOG_RETENTION_DAYS / LOG_MAX_ROWS. */
export function pruneLogs(): number {
  const steps = pruneLogsSteps();
  let result = steps.next();
  while (!result.done) result = steps.next();
  return result.value;
}

/**
 * Async variant that yields to the event loop between delete chunks so
 * maintenance never stalls request handling on a large prune.
 */
export async function pruneLogsChunked(): Promise<number> {
  const steps = pruneLogsSteps();
  let result = steps.next();
  while (!result.done) {
    await Bun.sleep(0);
    result = steps.next();
  }
  return result.value;
}

/** List views omit the (potentially large) error_body; fetch it via getLog(id). */
const LOG_LIST_COLUMNS =
  "id, ts, method, path, model, upstream_model, provider, status, ok, latency_ms, stream, input_tokens, output_tokens, error, attempt, key_id, key_name, cost_usd, cached, request_id, principal_sub, principal_email, principal_groups, policy_name";

export interface LogQuery {
  limit?: number;
  beforeId?: number;
  model?: string;
  provider?: string;
  /** "ok" | "error" | numeric HTTP status */
  status?: string;
  /** free-text match over model / upstream / error / path */
  q?: string;
  since?: string;
  until?: string;
  includeTest?: boolean;
}

export function queryLogs(options: LogQuery = {}): RequestLog[] {
  const where: string[] = [];
  const params: unknown[] = [];

  if (!options.includeTest) where.push("path <> '/admin/test'");
  if (options.beforeId && options.beforeId > 0) {
    where.push("id < ?");
    params.push(options.beforeId);
  }
  if (options.model) {
    where.push("model = ?");
    params.push(options.model);
  }
  if (options.provider) {
    where.push("provider = ?");
    params.push(options.provider);
  }
  if (options.q) {
    const like = `%${options.q}%`;
    where.push(
      "(model LIKE ? OR upstream_model LIKE ? OR error LIKE ? OR path LIKE ? OR key_name LIKE ?)",
    );
    params.push(like, like, like, like, like);
  }
  if (options.status) {
    if (options.status === "ok") where.push("ok = 1");
    else if (options.status === "error") where.push("ok = 0");
    else if (/^\d+$/.test(options.status)) {
      where.push("status = ?");
      params.push(Number(options.status));
    }
  }
  if (options.since) {
    where.push("ts >= ?");
    params.push(options.since);
  }
  if (options.until) {
    where.push("ts <= ?");
    params.push(options.until);
  }

  const limit = Math.min(Math.max(1, options.limit ?? 100), 2_000);
  const sql = `SELECT ${LOG_LIST_COLUMNS} FROM logs ${
    where.length ? "WHERE " + where.join(" AND ") : ""
  } ORDER BY id DESC LIMIT ?`;
  params.push(limit);

  return db
    .query<RequestLog, any[]>(sql)
    .all(...(params as any[]));
}

export function getLog(id: number): RequestLog | null {
  return (
    db.query<RequestLog, [number]>("SELECT * FROM logs WHERE id = ?").get(id) ??
    null
  );
}

export function logsAfter(id: number, limit = 100): RequestLog[] {
  return db
    .query<RequestLog, [number, number]>(
      `SELECT ${LOG_LIST_COLUMNS} FROM logs WHERE id > ? ORDER BY id ASC LIMIT ?`,
    )
    .all(id, Math.min(Math.max(1, limit), 500));
}

export function maxLogId(): number {
  const row = db
    .query<{ m: number | null }, []>("SELECT MAX(id) AS m FROM logs")
    .get();
  return row?.m ?? 0;
}

export interface Stats {
  total: number;
  success: number;
  failed: number;
  successRate: number;
  avgLatency: number;
  inputTokens: number;
  outputTokens: number;
  streamed: number;
  last24h: number;
  costUsd: number;
  topModels: { model: string; count: number }[];
  recentStatus: { status: number; count: number }[];
}

export function getStats(options: { includeTest?: boolean } = {}): Stats {
  const includeTest = !!options.includeTest;
  if (
    statsCache &&
    statsCache.includeTest === includeTest &&
    Date.now() - statsCache.at < AGG_TTL_MS
  ) {
    return statsCache.value;
  }
  const test = includeTest ? "" : " AND is_test = 0";

  const base = db
    .query<
      {
        total: number;
        success: number;
        latencySum: number | null;
        inputTokens: number | null;
        outputTokens: number | null;
        streamed: number | null;
        costUsd: number | null;
      },
      []
    >(
      `SELECT
         COALESCE(SUM(count), 0) AS total,
         COALESCE(SUM(ok * count), 0) AS success,
         COALESCE(SUM(latency_sum), 0) AS latencySum,
         COALESCE(SUM(input_tokens), 0) AS inputTokens,
         COALESCE(SUM(output_tokens), 0) AS outputTokens,
         COALESCE(SUM(streamed), 0) AS streamed,
         COALESCE(SUM(cost_usd), 0) AS costUsd
       FROM log_rollups WHERE 1=1${test}`,
    )
    .get();

  // last24h is exact: rollup buckets cover full hours after the boundary hour;
  // only the partial boundary hour is read directly from the indexed logs.
  const cutoff = new Date(Date.now() - 86_400_000).toISOString();
  const boundaryEnd = new Date(
    Date.parse(isoHourOf(cutoff)) + 3_600_000,
  ).toISOString();
  const recentRollup =
    db
      .query<{ c: number }, [string]>(
        `SELECT COALESCE(SUM(count), 0) AS c FROM log_rollups WHERE hour >= ?${test}`,
      )
      .get(boundaryEnd)?.c ?? 0;
  const recentBoundary =
    db
      .query<{ c: number }, [string, string]>(
        `SELECT COUNT(*) AS c FROM logs WHERE ts >= ? AND ts < ?${
          includeTest ? "" : " AND path <> '/admin/test'"
        }`,
      )
      .get(cutoff, boundaryEnd)?.c ?? 0;
  const last24h = recentRollup + recentBoundary;

  const topModels = db
    .query<{ model: string; count: number }, [number]>(
      `SELECT model, COALESCE(SUM(count), 0) AS count FROM log_rollups
       WHERE model <> ''${test} GROUP BY model ORDER BY count DESC LIMIT ?`,
    )
    .all(6);

  const recentStatus = db
    .query<{ status: number; count: number }, []>(
      `SELECT status, COALESCE(SUM(count), 0) AS count FROM log_rollups
       WHERE 1=1${test} GROUP BY status ORDER BY count DESC LIMIT 6`,
    )
    .all();

  const total = base?.total ?? 0;
  const success = base?.success ?? 0;
  const latencySum = base?.latencySum ?? 0;

  const result: Stats = {
    total,
    success,
    failed: total - success,
    successRate: total ? success / total : 0,
    avgLatency: total ? Math.round(latencySum / total) : 0,
    inputTokens: base?.inputTokens ?? 0,
    outputTokens: base?.outputTokens ?? 0,
    streamed: base?.streamed ?? 0,
    last24h,
    costUsd: base?.costUsd ?? 0,
    topModels,
    recentStatus,
  };
  statsCache = { at: Date.now(), includeTest, value: result };
  return result;
}

export interface KeyUsage {
  requests: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

/** Aggregate usage per client key, for the Clients dashboard. */
export function getKeyUsageMap(): Map<string, KeyUsage> {
  if (keyUsageCache && Date.now() - keyUsageCache.at < AGG_TTL_MS) {
    return keyUsageCache.value;
  }
  const rows = db
    .query<
      {
        key_id: string | null;
        requests: number;
        costUsd: number | null;
        inputTokens: number | null;
        outputTokens: number | null;
      },
      []
    >(
      `SELECT key_id,
              requests,
              cost_usd AS costUsd,
              input_tokens AS inputTokens,
              output_tokens AS outputTokens
       FROM key_usage_rollups
       WHERE key_id IS NOT NULL`,
    )
    .all();

  const map = new Map<string, KeyUsage>();
  for (const row of rows) {
    if (!row.key_id) continue;
    map.set(row.key_id, {
      requests: row.requests,
      costUsd: row.costUsd ?? 0,
      inputTokens: row.inputTokens ?? 0,
      outputTokens: row.outputTokens ?? 0,
    });
  }
  keyUsageCache = { at: Date.now(), value: map };
  return map;
}

export interface TimeseriesPoint {
  bucket: string;
  requests: number;
  errors: number;
  avgLatency: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export function getTimeseries(hours = 24): TimeseriesPoint[] {
  const window = Math.min(Math.max(1, hours), 24 * 30);
  const cacheKey = String(window);
  const cached = timeseriesCache.get(cacheKey);
  if (cached && Date.now() - cached.at < AGG_TTL_MS) return cached.value;
  const cutoff = new Date(Date.now() - window * 3_600_000).toISOString();
  const boundaryHour = isoHourOf(cutoff);
  const boundaryEnd = new Date(
    Date.parse(boundaryHour) + 3_600_000,
  ).toISOString();

  const rollupRows = db
    .query<
      {
        hour: string;
        requests: number;
        errors: number;
        latencySum: number | null;
        inputTokens: number;
        outputTokens: number;
        costUsd: number;
      },
      [string]
    >(
      `SELECT hour,
              COALESCE(SUM(count), 0) AS requests,
              COALESCE(SUM(CASE WHEN ok = 0 THEN count ELSE 0 END), 0) AS errors,
              COALESCE(SUM(latency_sum), 0) AS latencySum,
              COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(output_tokens), 0) AS outputTokens,
              COALESCE(SUM(cost_usd), 0) AS costUsd
       FROM log_rollups
       WHERE hour >= ? AND is_test = 0
       GROUP BY hour
       ORDER BY hour ASC`,
    )
    .all(boundaryEnd);

  const byBucket = new Map<string, TimeseriesPoint>();
  for (const row of rollupRows) {
    const requests = row.requests;
    if (!requests) continue;
    byBucket.set(row.hour.slice(0, 13), {
      bucket: row.hour.slice(0, 13),
      requests,
      errors: row.errors,
      avgLatency: requests
        ? Math.round((row.latencySum ?? 0) / requests)
        : 0,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      costUsd: row.costUsd ?? 0,
    });
  }

  // Partial boundary hour is read directly from the indexed logs range.
  const boundary = db
    .query<
      {
        requests: number;
        errors: number;
        latencySum: number | null;
        inputTokens: number;
        outputTokens: number;
        costUsd: number;
      },
      [string, string]
    >(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors,
              COALESCE(SUM(latency_ms), 0) AS latencySum,
              COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(output_tokens), 0) AS outputTokens,
              COALESCE(SUM(cost_usd), 0) AS costUsd
       FROM logs
       WHERE ts >= ? AND ts < ? AND path <> '/admin/test'`,
    )
    .get(cutoff, boundaryEnd);
  if (boundary && boundary.requests > 0) {
    const bucket = cutoff.slice(0, 13);
    byBucket.set(bucket, {
      bucket,
      requests: boundary.requests,
      errors: boundary.errors,
      avgLatency: Math.round((boundary.latencySum ?? 0) / boundary.requests),
      inputTokens: boundary.inputTokens,
      outputTokens: boundary.outputTokens,
      costUsd: boundary.costUsd ?? 0,
    });
  }

  const points = [...byBucket.values()].sort((a, b) =>
    a.bucket.localeCompare(b.bucket),
  );
  timeseriesCache.set(cacheKey, { at: Date.now(), value: points });
  return points;
}

export interface ProviderHealth {
  provider: string;
  requests: number;
  success: number;
  successRate: number;
  avgLatency: number;
  lastRequest: string | null;
}

export function getProviderHealth(minutes = 60): ProviderHealth[] {
  const window = Number.isFinite(minutes)
    ? Math.min(Math.max(1, minutes), 24 * 30 * 60)
    : 60;
  const cacheKey = String(window);
  const cached = providerHealthCache.get(cacheKey);
  if (cached && Date.now() - cached.at < AGG_TTL_MS) return cached.value;
  const cutoff = new Date(Date.now() - window * 60_000).toISOString();
  const rows = db
    .query<
      {
        provider: string;
        requests: number;
        success: number;
        avgLatency: number | null;
        lastRequest: string | null;
      },
      [string]
    >(
      `SELECT provider,
              COUNT(*) AS requests,
              COALESCE(SUM(ok), 0) AS success,
              AVG(latency_ms) AS avgLatency,
              MAX(ts) AS lastRequest
       FROM logs
       WHERE ts >= ? AND path <> '/admin/test' AND provider <> ''
       GROUP BY provider
       ORDER BY requests DESC`,
    )
    .all(cutoff);

  const health = rows.map((r) => ({
    provider: r.provider,
    requests: r.requests,
    success: r.success,
    successRate: r.requests ? r.success / r.requests : 0,
    avgLatency: Math.round(r.avgLatency ?? 0),
    lastRequest: r.lastRequest,
  }));
  providerHealthCache.set(cacheKey, { at: Date.now(), value: health });
  return health;
}

export function clearLogs(): void {
  db.run("DELETE FROM logs");
  db.run("DELETE FROM log_rollups");
  db.run("DELETE FROM key_usage_rollups");
  invalidateAggregates();
  invalidateBudgetCache();
}

/* -------------------------------------------------------------------------- */
/* Auth / governance audit events                                             */
/* -------------------------------------------------------------------------- */

export interface AuditInput {
  event: string;
  outcome: "success" | "failure" | "denied";
  principal?: string | null;
  email?: string | null;
  groups?: string[];
  policy?: string | null;
  detail?: string | null;
  ip?: string | null;
}

export interface AuditEvent {
  id: number;
  ts: string;
  event: string;
  outcome: string;
  principal: string | null;
  email: string | null;
  groups: string[];
  policy: string | null;
  detail: string | null;
  ip: string | null;
}

function parseAuditGroups(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function insertAudit(input: AuditInput): void {
  try {
    db.run(
      `INSERT INTO audit_events
         (ts, event, outcome, principal, email, groups, policy, detail, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        new Date().toISOString(),
        input.event.slice(0, 80),
        input.outcome,
        input.principal ?? null,
        input.email ?? null,
        input.groups && input.groups.length
          ? JSON.stringify(input.groups)
          : "[]",
        input.policy ?? null,
        input.detail ? input.detail.slice(0, 500) : null,
        input.ip ?? null,
      ],
    );
  } catch {
    /* audit must never break request handling */
  }
}

export function queryAudit(
  options: {
    limit?: number;
    beforeId?: number;
    event?: string;
    outcome?: string;
  } = {},
): AuditEvent[] {
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 1000)
    : 100;
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (options.beforeId && Number.isFinite(options.beforeId)) {
    clauses.push("id < ?");
    params.push(options.beforeId);
  }
  if (options.event) {
    clauses.push("event = ?");
    params.push(options.event);
  }
  if (options.outcome) {
    clauses.push("outcome = ?");
    params.push(options.outcome);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .query<Record<string, any>, any[]>(
      `SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map((row) => ({
    id: row.id,
    ts: row.ts,
    event: row.event,
    outcome: row.outcome,
    principal: row.principal ?? null,
    email: row.email ?? null,
    groups: parseAuditGroups(row.groups),
    policy: row.policy ?? null,
    detail: row.detail ?? null,
    ip: row.ip ?? null,
  }));
}

export function clearAudit(): void {
  db.run("DELETE FROM audit_events");
}

/* -------------------------------------------------------------------------- */
/* Per-user dashboard sessions (OIDC sign-in)                                 */
/* -------------------------------------------------------------------------- */

export interface DashboardSession {
  id: string;
  principal: string;
  email: string | null;
  groups: string[];
  policy: string | null;
  admin: boolean;
  created_at: string;
  expires_at: string;
}

function sessionHash(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

function randomSessionToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function toDashboardSession(row: Record<string, any>): DashboardSession {
  return {
    id: row.id,
    principal: row.principal,
    email: row.email ?? null,
    groups: parseAuditGroups(row.groups),
    policy: row.policy ?? null,
    admin: !!row.admin,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

export function createDashboardSession(input: {
  principal: string;
  email?: string;
  groups?: string[];
  policy?: string | null;
  admin: boolean;
  ttlMs?: number;
}): { token: string; session: DashboardSession } {
  const id = crypto.randomUUID();
  const token = randomSessionToken();
  const now = new Date();
  const ttl = Math.max(60_000, input.ttlMs ?? 8 * 60 * 60 * 1000);
  const expiresAt = new Date(now.getTime() + ttl).toISOString();
  db.run(
    `INSERT INTO dashboard_sessions
       (id, token_hash, principal, email, groups, policy, admin, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      sessionHash(token),
      input.principal,
      input.email ?? null,
      JSON.stringify(input.groups ?? []),
      input.policy ?? null,
      input.admin ? 1 : 0,
      now.toISOString(),
      expiresAt,
    ],
  );
  return {
    token,
    session: {
      id,
      principal: input.principal,
      email: input.email ?? null,
      groups: input.groups ?? [],
      policy: input.policy ?? null,
      admin: input.admin,
      created_at: now.toISOString(),
      expires_at: expiresAt,
    },
  };
}

export function resolveDashboardSession(token: string): DashboardSession | null {
  if (!token || token.length < 20) return null;
  const row = db
    .query<Record<string, any>, [string]>(
      "SELECT * FROM dashboard_sessions WHERE token_hash = ?",
    )
    .get(sessionHash(token));
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.run("DELETE FROM dashboard_sessions WHERE id = ?", [row.id]);
    return null;
  }
  return toDashboardSession(row);
}

export function listDashboardSessions(): DashboardSession[] {
  db.run("DELETE FROM dashboard_sessions WHERE expires_at <= ?", [
    new Date().toISOString(),
  ]);
  return db
    .query<Record<string, any>, []>(
      "SELECT * FROM dashboard_sessions ORDER BY created_at DESC",
    )
    .all()
    .map(toDashboardSession);
}

export function revokeDashboardSession(id: string): boolean {
  return (
    db.run("DELETE FROM dashboard_sessions WHERE id = ?", [id]).changes > 0
  );
}

export function revokeDashboardSessionByToken(token: string): boolean {
  if (!token || token.length < 20) return false;
  return (
    db.run("DELETE FROM dashboard_sessions WHERE token_hash = ?", [
      sessionHash(token),
    ]).changes > 0
  );
}

export function revokeAllDashboardSessions(): number {
  return db.run("DELETE FROM dashboard_sessions").changes;
}

export function pruneExpiredDashboardSessions(): void {
  try {
    db.run("DELETE FROM dashboard_sessions WHERE expires_at <= ?", [
      new Date().toISOString(),
    ]);
  } catch {
    /* ignore */
  }
}

/* Backfill rollups once when upgrading a database that already has logs. */
ensureRollupsInitialized();
