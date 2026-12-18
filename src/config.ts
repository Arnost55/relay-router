import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { version } from "../package.json";

const dataDir = process.env.DATA_DIR
  ? process.env.DATA_DIR
  : join(process.cwd(), "data");

mkdirSync(dataDir, { recursive: true });

function generateKey(): string {
  return "sk-router-" + crypto.randomUUID().replace(/-/g, "");
}

const envMasterKey = (process.env.ROUTER_MASTER_KEY || "").trim();
if (!envMasterKey && (process.env.NODE_ENV || "").trim() === "production") {
  throw new Error(
    "ROUTER_MASTER_KEY is required when NODE_ENV=production (refusing to start with an ephemeral key)",
  );
}
const masterKey = envMasterKey || generateKey();

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

/** Hide credentials before a database URL is ever logged. */
function redactDatabaseUrl(raw: string): string {
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.password) url.password = "***";
    return url.toString();
  } catch {
    return "<invalid DATABASE_URL>";
  }
}

const databaseUrl = (process.env.DATABASE_URL || "").trim();

export const config = {
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || "0.0.0.0",
  masterKey,
  generatedMasterKey: !envMasterKey,
  dataDir,
  dbPath: join(dataDir, "router.db"),
  // Optional PostgreSQL datastore. Empty selects the default SQLite file at
  // dbPath. Standard postgres:// (libpq) URLs are accepted by Bun.SQL.
  databaseUrl,
  databaseUrlRedacted: redactDatabaseUrl(databaseUrl),
  commandCodeBase: stripTrailingSlash(
    process.env.COMMANDCODE_BASE_URL || "https://api.commandcode.ai/provider/v1",
  ),
  commandCodeKey: (process.env.COMMANDCODE_API_KEY || "").trim(),
  modelCacheTtlMs: Number(process.env.MODEL_CACHE_TTL_MS || 60_000),
  version,
  // Governance / safety limits
  maxBodyBytes: numEnv("MAX_BODY_BYTES", 10 * 1024 * 1024),
  // Opt-in: overlay a local user's sync profile when an external OIDC
  // relying-party principal has the same (unverified) email address.
  accountSyncEmailMatch:
    ["1", "true", "yes"].includes(
      (process.env.ACCOUNT_SYNC_EMAIL_MATCH || "").trim().toLowerCase(),
    ),
  maxMessages: numEnv("MAX_MESSAGES", 1000),
  upstreamTimeoutMs: numEnv("UPSTREAM_TIMEOUT_MS", 120_000),
  // Maximum residual bytes buffered while waiting for an SSE delimiter.
  maxSseBufferBytes: numEnv("MAX_SSE_BUFFER_BYTES", 16 * 1024 * 1024),
  // Abort a stream when no upstream bytes arrive within this window (0 disables).
  streamIdleTimeoutMs: numEnv("STREAM_IDLE_TIMEOUT_MS", 120_000),
  rateLimitRpm: numEnv("RATE_LIMIT_RPM", 0),
  logRetentionDays: numEnv("LOG_RETENTION_DAYS", 30),
  logMaxRows: numEnv("LOG_MAX_ROWS", 0),
  auditMaxRows: numEnv("AUDIT_MAX_ROWS", 50_000),
  // Resilience & concurrency
  maxConcurrentRequests: numEnv("MAX_CONCURRENT_REQUESTS", 0),
  retryAttempts: numEnv("RETRY_ATTEMPTS", 2),
  retryBaseMs: numEnv("RETRY_BASE_MS", 250),
  breakerFailureThreshold: numEnv("BREAKER_FAILURE_THRESHOLD", 5),
  breakerCooldownMs: numEnv("BREAKER_COOLDOWN_MS", 30_000),
  // Cost & caching
  responseCacheTtlMs: numEnv("RESPONSE_CACHE_TTL_MS", 0),
  responseCacheMaxEntries: numEnv("RESPONSE_CACHE_MAX_ENTRIES", 1000),
  responseCacheMaxBytes: numEnv("RESPONSE_CACHE_MAX_BYTES", 32 * 1024 * 1024),
  metricsToken: (process.env.METRICS_TOKEN || "").trim(),
  // Shared state (multi-instance): empty means per-instance memory
  sharedStateUrl: (process.env.REDIS_URL || process.env.VALKEY_URL || "").trim(),
} as const;

if (config.generatedMasterKey) {
  console.warn(
    "[router] ROUTER_MASTER_KEY not set — generated a temporary key for this run:\n" +
      `[router]   ${config.masterKey}\n` +
      "[router] Set ROUTER_MASTER_KEY in your environment to keep it stable.",
  );
}
